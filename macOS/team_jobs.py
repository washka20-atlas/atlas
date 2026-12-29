"""Persisted, owner-scoped work, with separate proposals and two explicit votes for an answer."""
import hashlib
import json
import re
import secrets
import sqlite3
import threading
import time
from urllib.parse import urlsplit

import live_activity
import providers
import projects
import sandbox_changes
import team_settings
import transport
import variants
from library_preview import preview_package
from team_changes import action_anchor, after_package, path_for, snapshot
from team_store import (PREFIX, board_id, by_event, digest, feed, get_version, local, may_edit, now,
                        packed, require, room, save_local, text, thread_closed, uid)

FINAL={'completed','declined','failed','cancelled','expired','interrupted'}
STEPS={'queued','permission','running','waiting','review','reserved','ready'}|FINAL
MODES={'single':1,'both':2,'consensus':2}
DASHBOARD_HISTORY=100
BOARD_HISTORY=200
DECISION_BATCH=300


def inplace(request):
    return request.get('task')=='variant' and request.get('placement')=='inplace'


def check_writer(store,db,board,sid,exclude=''):
    require(board!='board:atlas-desktop-workspace',
            'В рабочей папке можно создать только вариант рядом.')
    team_settings.require_inplace(store,db,board)
    busy=db.execute("""SELECT 1 FROM team_jobs j JOIN team_feed f
            ON j.board=f.board AND j.request=f.id AND f.kind='ask'
            WHERE j.board=? AND j.screen=? AND j.task='variant' AND j.id!=? AND j.expires>?
              AND j.state NOT IN (SELECT value FROM json_each(?))
              AND json_extract(CAST(f.body AS TEXT),'$.placement')='inplace' LIMIT 1""",
            (board,sid,exclude,now(),json.dumps(sorted(FINAL)))).fetchone()
    require(not busy,'Этот экран уже меняет другой помощник.')


def job_id(request,model,phase):
    return digest([request,model,phase])[:32]


def jobs(db,board,request):
    return [dict(row) for row in db.execute('SELECT * FROM team_jobs WHERE board=? AND request=?',(board,request))]


def get_job(db,board,identifier):
    row=db.execute('SELECT * FROM team_jobs WHERE board=? AND id=?',(board,identifier)).fetchone()
    require(row,'Задание не найдено.')
    return dict(row)


JOB_FIELDS=('id','request','board','actor','executor','model','label','state','step',
            'task','phase','updated','screen','title')
# A completed review can also be a disagreement. Only the verified event means consensus.
JOB_LIST=f"""SELECT {','.join('j.'+k for k in JOB_FIELDS)},j.expires,
    json_extract(CAST(a.body AS TEXT),'$.thread','$.anchor.title','$.reviewOf') AS origin, EXISTS(
    SELECT 1 FROM team_feed f WHERE f.board=j.board AND f.kind='consensus'
    AND json_extract(CAST(f.body AS TEXT),'$.request')=j.request) AS consensus
    FROM wanted w JOIN team_jobs j ON j.board=w.board AND j.request=w.request
    LEFT JOIN team_feed a ON a.board=w.board AND a.id=w.request AND a.kind='ask'
    ORDER BY j.updated DESC,j.rowid"""


def proposed_screens(db,board,requests):
    """Read only the published screen revisions, not the current board or draft HTML."""
    rows=db.execute("""SELECT j.request,j.screen,json_extract(CAST(f.body AS TEXT),
                     '$.anchor.id','$.anchor.title','$.anchor.version','$.anchor.ids','$.placement','$.anchor.snapshot')
        FROM team_feed f JOIN team_jobs j ON j.board=f.board AND j.executor=f.actor
          AND j.id=json_extract(CAST(f.body AS TEXT),'$.job')
          AND j.request=json_extract(CAST(f.body AS TEXT),'$.request')
        WHERE f.board=? AND f.kind='proposal' AND j.task='variant'
          AND json_extract(CAST(f.body AS TEXT),'$.request') IN (SELECT value FROM json_each(?))
        ORDER BY f.seq""",(board,json.dumps(list(requests))))
    result={}
    for rid,source,body in rows:
        sid,title,version,ids,placement,revision=json.loads(body)
        if not sid or not version:continue
        if placement=='inplace':
            if sid!=source:continue
        elif ids!=[source,sid] or sid==source:continue
        result.setdefault(rid,{})[sid]=dict(id=sid,title=title,version=version,snapshot=revision)
    return result


def decision_state(frames,ballots):
    # A vote belongs to the exact visual revision that the assistants reviewed.
    votes=[ballots.get(sid) for sid,version in frames
           if sid in ballots and ballots[sid]['version']==version]
    accepted={vote['id'] for vote in votes if vote['accepted']}
    if accepted:
        if len(accepted)==1 and len(frames)==2:
            return 'accepted_a' if frames[0][0] in accepted else 'accepted_b'
        return 'accepted'
    mine=any(v['mine'] for v in votes)
    peer=any(v['peer'] for v in votes)
    if mine and peer:return 'split'
    if mine:return 'waiting'
    return 'turn' if peer else 'open'


def display(job):
    item={k:job[k] for k in JOB_FIELDS}
    if (item['task']=='variant' and item['state'] in ('waiting','cancelling')
            and job['expires'] is not None and job['expires']<=now()):
        item.update(state='expired',step='Истёк срок запроса.')
    return dict(item,finished=item['state'] in FINAL,source=item['label']+' · '+item['step'],action='job')


def model_for(db,identifier):
    model=local(db,'models',{}).get(identifier)
    require(model,'Исполнитель отключён.')
    return model


def cloud(config):
    return config['kind'] in ('codex','claude') or urlsplit(config.get('url','')).hostname not in ('127.0.0.1','localhost','::1')


def attachment(value):
    require(isinstance(value,dict) and set(value)=={'name','text'},'Проверьте вложение.')
    name=text(value['name'],160)
    body=value['text']
    require(not re.search(r'[/\\\x00-\x1f]',name) and name.lower().endswith(('.txt','.md','.csv','.json'))
            and isinstance(body,str) and body.strip() and '\0' not in body and len(body.encode('utf-8'))<=65536,
            'Выберите текстовый файл UTF-8 до 64 КБ.')
    return dict(name=name,text=body)


def context_for(db,root,board,thread,anchor,paths='',neighbors=False,file=None,*,replace=False,initial=None,discussions=True):
    if not discussions:
        require(not thread,'Обсуждения выключены на этом Mac.')
        initial=[]
    history=initial if initial is not None else db.execute("""SELECT json_extract(CAST(body AS TEXT),'$.text') FROM team_feed
              WHERE board=? AND kind IN ('message','clarification','ask','answer','consensus')
              AND (id=? OR coalesce(json_extract(CAST(body AS TEXT),'$.thread'),'')=?)
              ORDER BY seq DESC LIMIT 25""",(board,thread,thread))
    decisions=db.execute("""SELECT json_extract(CAST(body AS TEXT),'$.text') FROM team_feed
              WHERE board=? AND kind IN ('decision','vote') ORDER BY seq DESC LIMIT 20""",(board,))
    result=dict(messages=[v[:2500] for v, in history if v][::-1],
                decisions=[v[:1500] for v, in decisions if v][::-1],screens=[])
    if anchor:
        snap=snapshot(db,root,board,paths)
        rows=projects.screen_index(snap['package'])
        ids=list(anchor['ids'])
        if replace:variants.check_inplace(snap['package'],rows[anchor['id']])
        if neighbors:
            ordered=list(rows)
            for sid in anchor['ids']:
                i=ordered.index(sid)
                for other in ordered[max(i-1,0):i+2]:
                    if other not in ids and rows[other].get('page')==rows[sid].get('page'):
                        ids.append(other)
            result['neighbors']=ids[len(anchor['ids']):]
        for sid in ids:
            screen=rows[sid]
            source=snap['package']['files'][screen['file']]
            result['screens'].append(dict(id=sid,title=screen.get('title',sid),html=source,
                                          sha256=variants.digest(source),version=projects.visual_key(snap['package'],screen)))
        if discussions:
            result['comments']=[{'label':item['label'],'text':item['text']} for item in snap['comments']
                                if item.get('screen_id') in ids][-20:]
    if file is not None:result['attachment']=attachment(file)
    require(len(packed(result))<2<<20,'Слишком много данных для запроса. Выберите меньше экранов.')
    return result


class Jobs:
    ACTIONS={'live','restore_inplace','task_detail','task_decisions','ask','preview','clarify','opinions','approve','decline','cancel','retry','result','tool_issue','tool_revoke'}
    def __init__(self,team,*,recover=True):
        self.team=team
        self.store=team.store
        self.pending={}
        self.drafts={}
        self.request_frames={}
        self.lock=threading.Lock()
        self.stopped=threading.Event()
        self.thread=None
        self.unreported=False
        if not recover:return
        with self.store.db() as db:
            db.execute("""UPDATE team_jobs SET state='interrupted',step='Запуск прерван. Проверьте результат перед повтором.'
                        WHERE state IN ('running','reserved') AND executor IN (SELECT json_extract(body,'$') FROM team_local
                        WHERE k='local-id')""")
            db.execute("""UPDATE team_jobs SET state='interrupted',step='Запуск прерван. Проверьте результат перед повтором.'
                        WHERE state IN ('running','reserved') AND board IN (SELECT board FROM team_rooms r WHERE r.peer!=team_jobs.executor)""")

    @property
    def running(self):
        return bool(self.thread and self.thread.is_alive() and not self.stopped.is_set())

    def report_interrupted(self):
        self.unreported=True
        retry=False
        with self.store.db() as db:
            restored=db.execute("""SELECT j.* FROM team_jobs j JOIN team_rooms r ON r.board=j.board
                WHERE j.state='interrupted' AND j.grant!='reported' AND r.state='active' AND r.peer!=j.executor""").fetchall()
            for row in restored:
                job=dict(row)
                db.execute('SAVEPOINT interruption')
                try:
                    self.status(db,job,'interrupted',job['step'])
                    db.execute("UPDATE team_jobs SET grant='reported' WHERE board=? AND id=?",(job['board'],job['id']))
                    self.store.notify()
                except (ValueError,OSError):
                    # A locked vault can fail after the local feed insert. Retry the whole event.
                    db.execute('ROLLBACK TO interruption')
                    retry=True
                finally:db.execute('RELEASE interruption')
        self.unreported=retry

    def start(self):
        self.thread=threading.Thread(target=self.worker,daemon=True,name='atlas-jobs')
        self.thread.start()

    def close(self):
        self.stopped.set()
        with self.lock:
            for stop in self.pending.values():stop.set()
            self.drafts.clear()
        with self.store.changed:self.store.changed.notify_all()

    def affected(self,db,disabled):
        if not disabled.intersection({'assistants','tasks','tools','team','discussions'}):return
        for row in db.execute("""SELECT j.* FROM team_jobs j LEFT JOIN team_rooms r ON r.board=j.board
                WHERE j.state IN ('running','reserved') AND (r.peer IS NULL OR r.peer!=j.executor)"""):
            if ('tasks' in disabled or 'assistants' in disabled and row['task']!='tool'
                    or 'tools' in disabled and row['task'] in ('code','tool')
                    or 'team' in disabled and row['board'].startswith(PREFIX)):
                yield row
            elif 'discussions' in disabled:
                request=by_event(db,row['board'],row['request'])
                if request.get('thread') or any(request['context'].get(k) for k in ('comments','messages')):
                    yield row

    def interrupt(self,db,disabled):
        for row in list(self.affected(db,disabled)):
            with self.lock:
                if stop:=self.pending.get(row['id']):stop.set()
                self.drafts.pop((row['board'],row['id']),None)
            db.execute("""UPDATE team_jobs SET state='interrupted',step=?,updated=?
                          WHERE board=? AND id=?""",('Плагин выключен. Проверьте результат перед повтором.',
                                                     now(),row['board'],row['id']))

    def choices(self,db,board):
        mine=[dict(id=m['id'],name=m['name'],model=m['model'],kind=m['kind'],remote=False,
                   external=cloud(m),actions=team_settings.capabilities(team_settings.policy(db,board,m['id'])))
              for m in local(db,'models',{}).values()]
        if not self.team.enabled('team'):return mine
        return mine+[{**m,'remote':True} for m in team_settings.remote_models(db,board)]

    def validate_models(self,db,board,mode,models):
        require(mode in MODES and isinstance(models,list) and len(models)==MODES[mode]
                and all(isinstance(m,str) for m in models) and len(set(models))==len(models),
                'Выберите нужное количество разных помощников.')
        choices=self.choices(db,board)
        options={m['id']:m for m in choices}
        require(all(sum(c['id']==m for c in choices)==1 for m in models),'Приглашённый помощник недоступен.')
        return [options[mid] for mid in models]

    def list(self,db,board=None):
        scope='j.board=:board' if board is not None else """NOT EXISTS(
            SELECT 1 FROM records r WHERE r.k=j.board AND r.space='library-meta' AND
            (json_extract(CAST(r.body AS TEXT),'$.purged')=1 OR json_extract(CAST(r.body AS TEXT),'$.trashed')=1))
            AND NOT EXISTS(SELECT 1 FROM team_rooms r WHERE r.board=j.board AND r.state IN ('revoked','denied'))"""
        # Bound history before expanding each selected question to all its participants and phases.
        finished="""(j.state IN final OR (j.task='variant' AND j.state IN ('waiting','cancelling')
                     AND j.expires IS NOT NULL AND j.expires<=:at))"""
        wanted=f"""WITH final AS (SELECT value FROM json_each(:final)), wanted AS (
            SELECT j.board,j.request FROM team_jobs j WHERE {scope} AND NOT {finished}
            UNION
            SELECT * FROM (SELECT j.board,j.request FROM team_jobs j WHERE {scope} AND {finished}
                           ORDER BY j.updated DESC,j.rowid LIMIT :history)) """
        rows=db.execute(wanted+JOB_LIST,dict(board=board,final=json.dumps(sorted(FINAL)),at=now(),
                                             history=BOARD_HISTORY if board is not None else DASHBOARD_HISTORY))
        items=[]
        for row in rows:
            thread,title,review=json.loads(row['origin']) if row['origin'] else ('','',None)
            if not isinstance(thread,str) or len(thread)>64:thread=''
            item=dict(display(row),consensus=bool(row['consensus']),thread=thread,screen_title=title or '')
            if review:item['reviewOf']=review
            items.append(item)
        return items

    def dashboard(self,db,actor=None):
        items=self.list(db)
        for item in items:
            board=item['board']
            item['remote']=item['executor']!=(actor(board) if actor else self.store.actor(db,board))
        return items,[i for i in items if i['state']=='permission' and not i['remote']]

    def _frames(self,db,board,requests):
        # Ask events are immutable. Cache identifiers and versions only, never prompts or HTML.
        with self.lock:
            frames={rid:self.request_frames[board,rid] for rid in requests if (board,rid) in self.request_frames}
        missing=requests-frames.keys()
        if not missing:return frames
        rows=db.execute("""SELECT f.id,json_extract(CAST(f.body AS TEXT),'$.anchor.ids','$.anchor.id','$.reviewOf'),
                (SELECT json_group_array(json_extract(s.value,'$.id','$.version'))
                   FROM json_each(CAST(f.body AS TEXT),'$.context.screens') s WHERE s.type='object')
            FROM team_feed f WHERE f.board=? AND f.kind='ask' AND f.id IN (SELECT value FROM json_each(?))
              AND EXISTS(SELECT 1 FROM team_jobs WHERE board=f.board AND request=f.id)""",
            (board,json.dumps(list(missing))))
        for rid,selection,screens in rows:
            ids,first,review=json.loads(selection)
            frames[rid]=(review or rid,{sid:version for sid,version in json.loads(screens) if sid in (ids or [first]) and version})
        with self.lock:
            for rid in missing:
                if rid not in frames:
                    frames[rid]=(rid,{})
                    continue
                self.request_frames[board,rid]=frames[rid]
                if len(self.request_frames)>DECISION_BATCH:self.request_frames.pop(next(iter(self.request_frames)))
        return frames

    def _board_decisions(self,db,board,requests):
        # No snapshots to load for projects without a human vote. A range uses team_local's key index.
        marked=set()
        for prefix in ('votes:'+board+':accept','accepted:'+board):
            for key,body in db.execute('SELECT k,body FROM team_local WHERE k>=? AND k<?',(prefix+':',prefix+';')):
                saved=json.loads(body)
                if saved and (isinstance(saved,str) or saved.get('people')):
                    marked.add(key[len(prefix)+1:])
        if not marked:return {rid:'open' for rid in requests}
        origins=self._frames(db,board,requests)
        # A proposal can arrive after the question was cached. A replacement supersedes the old revision.
        published=proposed_screens(db,board,{parent for parent,_ in origins.values()})
        frames={}
        for rid,(parent,original) in origins.items():
            revisions=original | {sid:s['version'] for sid,s in published.get(parent,{}).items()}
            frames[rid]=list(revisions.items())
        ids=list({sid for group in frames.values() for sid,_ in group if sid in marked})
        ballots={}
        for i in range(0,len(ids),32):
            for vote in self.team.ballots(db,board,ids[i:i+32]):ballots[vote['id']]=vote
        return {rid:decision_state(group,ballots) for rid,group in frames.items()}

    def decisions(self,db,requests):
        require(isinstance(requests,list) and len(requests)<=DECISION_BATCH,'Неверный запрос.')
        boards={}
        for item in requests:
            require(isinstance(item,dict),'Неверный запрос.')
            boards.setdefault(board_id(item),set()).add(text(item.get('request'),32))
        result=[]
        for board,ids in boards.items():
            try:
                status=self._board_decisions(db,board,ids)
            except (OSError,ValueError):
                # An unavailable external project must not hide decisions from the others.
                status={rid:'unavailable' for rid in ids}
            result.extend(dict(board=board,request=rid,status=value) for rid,value in status.items())
        return result

    def submit(self,db,board,args,automatic=False):
        info=may_edit(db,board)
        mode=args.get('mode','single')
        models=self.validate_models(db,board,mode,args['models'])
        task=args.get('task','reply')
        require(task in ('reply','variant','code'),'Неверный тип задания.')
        if task=='code':require(self.team.enabled('tools'),'Инструменты выключены на этом Mac.')
        require(task=='reply' or mode!='consensus','Согласование доступно для вопроса.')
        discussions=self.team.enabled('discussions')
        require(discussions or not (args.get('thread') or args.get('note')),'Обсуждения выключены на этом Mac.')
        anchor,thread,note=self.team.discussion(db,board,args)
        root=discussions and args.get('root') is True and not thread and not note
        placement=args.get('placement','beside')
        reviewer=args.get('reviewer') is True
        require(placement=='beside' or (task=='variant' and placement=='inplace'),'Неверный тип задания.')
        require(not reviewer or (task=='variant' and mode=='both'),'Неверный тип задания.')
        if task!='reply':require(anchor and len(anchor['ids'])==1,'Выберите один экран.')
        if placement=='inplace':
            require(not automatic and (mode=='single' or reviewer),'Изменять экран может только один помощник.')
            require(not (args.get('anchor') or {}).get('version') or args['anchor']['version']==anchor['version'],
                    'Экран изменился, укажите элемент на актуальной версии.')
            check_writer(self.store,db,board,anchor['id'])
        if task=='code':
            require(local(db,'approved:'+board+':'+anchor['id'])==anchor['version'],
                    'Сначала согласуйте передачу этой редакции в разработку.')
        extra=args.get('neighbors') is True
        file=args.get('attachment')
        require(not extra or (anchor and all('neighbors' in m['actions'] for m in models)),
                'Выберите экран и разрешите соседние экраны для всех выбранных помощников.')
        require(file is None or all('attachments' in m['actions'] for m in models),
                'Вложения должны быть разрешены для всех выбранных помощников.')
        # A new pin has no prior thread. Never substitute recent unrelated board conversations.
        initial=[] if root else [(note['text'],)] if note and not thread else None
        context=context_for(db,self.team.root,board,thread,anchor,neighbors=extra,file=file,
                            replace=placement=='inplace',initial=initial,discussions=discussions)
        me=self.store.actor(db,board)
        targets=[dict(id=m['id'],name=m['name'],executor=info['peer'] if m['remote'] else me) for m in models]
        raw=text(args.get('text'),12000)
        # Replacing a connection under the same name must invalidate an open preview.
        settings=[(m if m['remote'] else [model_for(db,m['id']),team_settings.policy(db,board,m['id'])])
                  for m in models]
        language='en' if args.get('language')=='en' else 'ru'
        revision=digest([task,mode,raw,targets,thread,anchor,context,settings,language,placement,reviewer,root,note])
        if args.get('action')=='preview':
            return dict(context=context,anchor=anchor,targets=models,version=revision,placement=placement,thread=thread)
        confirmed=args.get('confirmed') is True and not automatic
        if placement=='inplace':
            require(confirmed and args.get('version')==revision,'Подтвердите изменение на месте после проверки запроса.')
        if reviewer:require(confirmed and args.get('version')==revision,'Контекст изменился. Откройте его заново.')
        if args.get('version') or args.get('confirmed') or file is not None or extra:
            require(args.get('version')==revision,'Контекст изменился. Откройте его заново.')
        if note and not thread:thread=self.team.note_root(db,board,note)
        if root:
            thread=self.store.event(db,board,'message',text=raw,anchor=anchor,thread='',generated=True)['id']
        common=dict(thread=thread,anchor=anchor,text=raw,context=context,automatic=automatic,language=language)
        fields=dict(placement=placement) if task=='variant' else {}
        if root:fields['isRoot']=True
        if reviewer:fields['reviewer']=True
        selected=targets[:1] if reviewer else targets
        request=self.store.event(db,board,'ask',task=task,mode='single' if reviewer else mode,
                                 targets=selected,**common,**fields)
        self.create(db,board,request,'initial',selected,confirmed=confirmed)
        result=dict(ok=True,id=request['id'],thread=thread)
        if reviewer:
            review=self.store.event(db,board,'ask',task='reply',mode='single',targets=targets[1:],
                                    reviewOf=request['id'],**common)
            self.create(db,board,review,'initial',targets[1:],confirmed=confirmed)
            result['review']=review['id']
        return result

    def create(self,db,board,request,phase,targets,confirmed=False):
        me=self.store.actor(db,board)
        for target in targets:
            mid=target['id']
            identifier=job_id(request['id'],mid,phase)
            if db.execute('SELECT 1 FROM team_jobs WHERE board=? AND id=?',(board,identifier)).fetchone():continue
            local_job=me==target['executor']
            state,step=('queued','В очереди') if local_job else ('waiting','Ждём Mac исполнителя')
            if local_job and request['actor']!=me and mid not in {m['id'] for m in team_settings.public_models(db,board)}:
                state,step='declined','Нет доступа к помощнику.'
            scope=request['anchor'].get('id','')
            policy=team_settings.policy(db,board,mid)
            expires=request['at']+policy['expiry']*60000
            db.execute("""INSERT INTO team_jobs(board,id,request,actor,executor,model,label,task,phase,screen,
                        title,state,step,updated,expires) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)""",
                       (board,identifier,request['id'],request['actor'],target['executor'],mid,target['name'],
                        request['task'],phase,scope,request['text'][:160],state,step,now(),expires))
            if local_job:
                job=get_job(db,board,identifier)
                if state=='declined':
                    self.status(db,job,state,step)
                elif confirmed and request['actor']==me and request['task']!='code':
                    self.grant(db,job)
                elif phase!='initial':
                    # A review may reuse only this model's consent to this particular request.
                    previous=get_job(db,board,job_id(request['id'],mid,'initial'))
                    if previous['grant']:
                        db.execute('UPDATE team_jobs SET grant=? WHERE board=? AND id=?',
                                   (previous['grant'],board,identifier))

    def status(self,db,job,state,step,output=None):
        require(state in STEPS,'Неизвестный шаг.')
        at=now()
        db.execute("""UPDATE team_jobs SET state=?,step=?,updated=?,output=COALESCE(?,output)
                      WHERE board=? AND id=?""",
                   (state,step,at,output,job['board'],job['id']))
        self.store.event(db,job['board'],'job',request=job['request'],job=job['id'],phase=job['phase'],
                         label=job['label'],state=state,text=step)
        job.update(state=state,step=step,updated=at)

    def schedule(self,db,board,message):
        if not self.store.assistants or not self.team.enabled('discussions'):return
        thread=message.get('thread') or message['id']
        config=local(db,'auto:'+board+':'+thread,{})
        if config.get('enabled') and config['limit']>0:
            due=now()+config['delay']*1000
            db.execute('INSERT OR REPLACE INTO team_auto VALUES(?,?,?,?)',(board,thread,due,message['id']))

    def auto(self,db):
        for board,thread,_,item in db.execute('SELECT * FROM team_auto WHERE due<=?',(now(),)).fetchall():
            if room(db,board) and self.team.sync.connection(board)[0]!='online':continue
            db.execute('DELETE FROM team_auto WHERE board=? AND thread=?',(board,thread))
            key='auto:'+board+':'+thread
            config=local(db,key,{})
            if not config.get('enabled') or config['limit']<=0 or thread_closed(db,board,thread):continue
            try:
                message=by_event(db,board,item)
                self.submit(db,board,dict(task='reply',text=message['text'],thread=thread,
                            anchor=message.get('anchor'),models=config['models'],mode=config['mode'],
                            language=config.get('language','ru')),True)
                config['limit']-=1
                config['enabled']=config['limit']>0
                save_local(db,key,config)
            except ValueError:
                save_local(db,key,{**config,'enabled':False})
            self.store.notify()

    def detail(self,db,board,request,previews):
        """One question and its public outcomes, independent of the number of execution phases."""
        mark=variants.record(db,'library-meta',board) or {}
        info=room(db,board)
        require(not (mark.get('trashed') or mark.get('purged') or info and info['state'] in ('revoked','denied')),
                'Проект больше недоступен.')
        req=by_event(db,board,request)
        if req.get('reviewOf'):
            request=req['reviewOf']
            req=by_event(db,board,request)
        questions=[request]
        if req.get('reviewer'):
            review=db.execute("""SELECT id FROM team_feed WHERE board=? AND kind='ask'
                AND json_extract(CAST(body AS TEXT),'$.reviewOf')=? LIMIT 1""",(board,request)).fetchone()
            if review:questions.append(review[0])
        anchor=req.get('anchor') or {}
        screens=req.get('context',{}).get('screens',[])[:2]
        voting={s['id']:dict(id=s['id'],title=s.get('title'),version=s['version']) for s in screens
                if s.get('version') and s['id'] in anchor.get('ids',[])}
        published=proposed_screens(db,board,[request]).get(request,{}) if req.get('task')=='variant' else {}
        voting.update(published)
        replaced=anchor.get('id') in published
        package=None
        if previews and len(published)==1 and (replaced or len(screens)==1):
            # Preview only the published revisions. A later board edit must not appear here.
            revision=next(iter(published.values()))['snapshot']
            try:
                snap=get_version(db,board,revision)['package']
                index=projects.screen_index(snap)
                if all(sid in index and projects.visual_key(snap,index[sid])==v['version'] for sid,v in voting.items()):
                    package=preview_package(snap,list(voting))
            except ValueError:
                pass  # The receiving Mac may only have the original revision.
        if previews and not package and not replaced and screens and anchor.get('snapshot'):
            try:
                snap=get_version(db,board,anchor['snapshot'])
                package=preview_package(snap['package'],[s['id'] for s in screens])
                by_id=projects.screen_index(package)
                if any(package['files'][by_id[s['id']]['file']]!=s['html'] for s in screens):package=None
            except ValueError:
                # A peer may not have this snapshot. Only the original request is a valid fallback.
                package=None
        if package or replaced or not previews:
            screens=[{k:s[k] for k in ('id','title','version') if k in s} for s in screens]
        rows=db.execute("""SELECT kind,json_extract(CAST(body AS TEXT),'$.text','$.model','$.approved')
            FROM team_feed WHERE board=? AND kind IN ('answer','summary','agree')
            AND json_extract(CAST(body AS TEXT),'$.request') IN (SELECT value FROM json_each(?))
            ORDER BY seq""",(board,json.dumps(questions)))
        outputs={'answer':[],'summary':[],'agree':[]}
        for kind,body in rows:
            content,model,approved=json.loads(body)
            outputs[kind].append(dict(text=content,model=model,approved=bool(approved)))
        proposal=db.execute("""SELECT body FROM team_feed WHERE board=? AND kind='proposal'
            AND json_extract(CAST(body AS TEXT),'$.request')=? AND json_extract(CAST(body AS TEXT),'$.placement')='inplace'
            ORDER BY seq DESC LIMIT 1""",(board,request)).fetchone() if inplace(req) else None
        return dict(question=req.get('text',''),mode=req.get('mode'),task=req.get('task'),thread=req.get('thread',''),
                    proposal=json.loads(proposal[0]) if proposal else None,
                    anchor=anchor,screens=screens,voting=list(voting.values()),package=package,answers=outputs['answer'],
                    draft=outputs['summary'][-1] if outputs['summary'] else None,reviews=outputs['agree'])

    def command(self,action,args):
        if action=='live':
            with self.store.db(False) as db:
                return live_activity.poll(self,db,board_id(args),text(args.get('job'),64),args.get('after',0))
        if action=='restore_inplace':
            from team_executor import restore_inplace
            return restore_inplace(self,board_id(args),text(args.get('id'),64))
        if action=='task_detail':
            with self.store.db(False) as db:
                return self.detail(db,board_id(args),text(args['id'],64),args.get('previews') is True)
        if action=='task_decisions':
            with self.store.db(False) as db:return self.decisions(db,args.get('requests'))
        board=board_id(args)
        with self.store.db() as db:
            if action=='opinions':
                from team_executor import results
                req=by_event(db,board,text(args['id'],32))
                require(req['kind']=='ask' and req.get('mode') in ('both','consensus'),'Неверный запрос.')
                return {'answers':results(db,board,req['id'],'answer')}
            if action in ('preview','ask'):
                result=self.submit(db,board,args)
            elif action in ('tool_issue','tool_revoke'):
                from team_tokens import issue
                result=issue(self,db,action,board,args)
            else:
                job=get_job(db,board,text(args['id'],64))
                own=job['executor']==self.store.actor(db,board)
                if action=='clarify':
                    req=by_event(db,board,job['request'])
                    note=self.store.event(db,board,'clarification',job=job['id'],request=job['request'],
                        text=text(args.get('text'),4000),thread=req.get('thread',''),anchor=req.get('anchor',{}))
                    self.store.notify()
                    return dict(ok=True,id=note['id'])
                if action=='result':
                    req=by_event(db,board,job['request'])
                    repo=local(db,'repo:'+board,{}) if own and job['task']=='code' else {}
                    model=local(db,'models',{}).get(job['model'],{}) if own else {}
                    stamp=None
                    if own and job['state']=='permission':
                        try:stamp=self.permission(db,job)[1]
                        except ValueError:pass
                    steps=[json.loads(row[0]) for row in db.execute("""SELECT body FROM team_feed
                        WHERE board=? AND kind IN ('job','clarification') AND json_extract(CAST(body AS TEXT),'$.job')=? ORDER BY seq""",
                        (board,job['id']))]
                    shared=db.execute("""SELECT body FROM team_feed WHERE board=?
                          AND kind IN ('answer','summary','proposal','agree') AND json_extract(CAST(body AS TEXT),'$.job')=?
                          ORDER BY seq DESC LIMIT 1""",(board,job['id'])).fetchone()
                    return dict(job=display(job),steps=steps,stamp=stamp,published=json.loads(shared[0]) if shared else None,output=json.loads(job['output']) if own and job['output'] else None,
                                question=req.get('text',''),thread=req.get('thread',''),mode=req.get('mode'),initiator=req.get('name'),materials=req.get('context',{}),local_files=repo.get('paths',[]),
                                endpoint=model.get('url') or model.get('kind'),model_name=model.get('model'),
                                anchor=req.get('anchor'),local_root=repo.get('root'),expires=job['expires'],
                                placement=req.get('placement','beside'),reviewOf=req.get('reviewOf'))
                require(own or (action=='cancel' and job['actor']==self.store.actor(db,board)),
                        'Задание выполняется на другом Mac.')
                if action=='retry':
                    require(args.get('confirm') is True,'Подтвердите новый запрос и возможные расходы.')
                    require(job['task']!='tool','Создайте новое задание для внешнего инструмента.')
                    require(job['state'] in ('expired','cancelled','failed','interrupted','declined'),'Задание ещё активно.')
                    request=by_event(db,board,job['request'])
                    require(not inplace(request),'Подтвердите изменение на месте после проверки запроса.')
                    require(not any(k in request['context'] for k in ('attachment','neighbors')),
                            'Повторно выберите материалы и проверьте запрос.')
                    result=self.submit(db,board,dict(request,models=[job['model']],mode='single',reviewer=False))
                elif action=='cancel':
                    require(job['state'] not in FINAL,'Задание уже завершено.')
                    if own:self.cancel(db,job)
                    elif job['state']!='cancelling':
                        db.execute("UPDATE team_jobs SET state='cancelling',step='Запрошена отмена.',updated=? WHERE board=? AND id=?",
                                   (now(),board,job['id']))
                        self.store.event(db,board,'cancel',job=job['id'],request=job['request'],text='Запрошена отмена.')
                    result={'ok':True}
                else:
                    require(job['state']=='permission','Запрос уже обработан.')
                    if action=='approve':
                        if inplace(by_event(db,board,job['request'])):
                            require(args.get('placement')=='inplace','Подтвердите изменение на месте после проверки запроса.')
                            check_writer(self.store,db,board,job['screen'],job['id'])
                        require(job['expires']>now(),'Истёк срок запроса.')
                        require(args.get('stamp')==self.permission(db,job)[1],
                                'Настройки изменились. Откройте задание заново.')
                        self.grant(db,job)
                        self.status(db,job,'queued','Разрешено владельцем')
                    else:self.status(db,job,'declined','Владелец отклонил запрос')
                    result={'ok':True}
        if action!='preview':self.store.notify()
        return result

    def cancel(self,db,job,reason='Отменено'):
        with self.lock:
            if job['id'] in self.pending:self.pending[job['id']].set()
            self.drafts.pop((job['board'],job['id']),None)
        self.status(db,job,'cancelled',reason)

    def access_changed(self,db,board=None,model=None,code=False):
        rows=db.execute("""SELECT * FROM team_jobs WHERE state IN ('running','reserved')
            AND (? IS NULL OR board=?) AND (? IS NULL OR model=?) AND (?=0 OR task='code')""",
            (board,board,model,model,int(code))).fetchall()
        for row in rows:
            if row['executor']==self.store.actor(db,row['board']):
                self.cancel(db,dict(row),'Настройки изменились. Запрос остановлен. Уже отправленный вызов может быть платным.')

    def stop_board(self,db,board,report=True):
        actor=self.store.actor(db,board)
        rows=db.execute("""SELECT * FROM team_jobs WHERE board=?
                          AND state IN ('queued','permission','running','waiting','reserved','ready','review','cancelling')""",(board,))
        for row in rows.fetchall():
            job=dict(row)
            if job['executor']==actor:
                with self.lock:
                    if job['id'] in self.pending:self.pending[job['id']].set()
                    self.drafts.pop((board,job['id']),None)
                if report:
                    self.status(db,job,'cancelled','Отменено')
                    continue
            if not report:
                db.execute("UPDATE team_jobs SET state='cancelled',step='Отменено',updated=? WHERE board=? AND id=?",
                           (now(),board,job['id']))
        db.execute('DELETE FROM team_keys WHERE board=?',(board,))
        db.execute('DELETE FROM team_auto WHERE board=?',(board,))

    def permission(self,db,job):
        board=job['board']
        if job['task']=='code':require(self.team.enabled('tools'),'Инструменты выключены на этом Mac.')
        may_edit(db,board)
        cfg=model_for(db,job['model'])
        policy=team_settings.policy(db,board,job['model'])
        if job['actor']!=self.store.actor(db,board):
            require(policy['initiator']=='team','Запуск с другого Mac запрещён.')
        request=by_event(db,board,job['request'])
        context=request['context']
        require('neighbors' not in context or policy['neighbors'],'Включение соседних экранов запрещено.')
        require('attachment' not in context or policy['attachments'],'Вложения запрещены владельцем.')
        needed=['reply']
        if cloud(cfg):needed.append('external')
        if job['task']=='variant':needed.append('variant')
        repo={}
        if job['task']=='code':
            needed.extend(['read','write'])
            repo=local(db,'repo:'+board,{})
            require(repo.get('paths'),'Владелец должен выбрать исходники.')
        require(all(policy[k]!='deny' for k in needed),'Запрещено настройками владельца.')
        stamp=digest([policy,cfg,repo,job['request']])
        if inplace(request):
            team_settings.require_inplace(self.store,db,board)
            # A normal variant grant, including "always", may never replace a source.
            stamp=digest([stamp,'inplace',job['executor'],team_settings.permission_version(
                board,room(db,board),cfg,policy)])
            return job['grant']==stamp,stamp
        return (all(policy[k]=='allow' for k in needed) or job['grant']==stamp),stamp

    def grant(self,db,job):
        _,stamp=self.permission(db,job)
        db.execute('UPDATE team_jobs SET grant=? WHERE board=? AND id=?',(stamp,job['board'],job['id']))

    def expire_waits(self,db):
        # A peer can be offline past our deadline. Wake the UI once, keeping the wire state
        # intact so an already committed result can still pass the normal revision checks.
        changed=db.execute("""UPDATE team_jobs SET updated=expires
            WHERE task='variant' AND state IN ('waiting','cancelling') AND updated<expires
            AND expires<=? AND EXISTS (SELECT 1 FROM team_rooms r
              WHERE r.board=team_jobs.board AND r.peer=team_jobs.executor)""",(now(),))
        if changed.rowcount:self.store.notify()

    def worker(self):
        while not self.stopped.is_set():
            serial=self.store.serial
            try:
                with self.store.db() as db:
                    if self.stopped.is_set():return
                    if self.team.enabled('discussions'):self.auto(db)
                    self.expire_waits(db)
                    expired=db.execute('SELECT j.* FROM team_keys k JOIN team_jobs j ON j.board=k.board AND j.id=k.job WHERE k.expires<=?',(now(),)).fetchall()
                    for row in expired:
                        if row['state'] not in FINAL:
                            try:may_edit(db,row['board'])
                            except ValueError:self.stop_board(db,row['board'],False)
                            else:self.status(db,dict(row),'expired','Истёк срок запроса.')
                        db.execute('DELETE FROM team_keys WHERE board=? AND job=?',(row['board'],row['id']))
                    if expired:self.store.notify()
                    waiting=db.execute("""SELECT j.* FROM team_jobs j LEFT JOIN team_rooms r ON j.board=r.board
                        WHERE j.state IN ('permission','queued','waiting') AND j.task!='tool'
                        AND (r.board IS NULL OR (r.peer!=j.executor AND r.state IN ('active','invited')))
                        ORDER BY j.updated""").fetchall()
                    for row in waiting:self.consider(db,dict(row))
            except (ValueError,sqlite3.Error,OSError) as exc:
                self.team.error('jobs',exc)
            with self.store.changed:
                self.store.changed.wait_for(lambda:self.stopped.is_set() or self.store.serial!=serial,1.0)

    def consider(self,db,job):
        if self.stopped.is_set() or not self.store.assistants:return
        if job['task']=='code' and not self.team.enabled('tools'):return
        # A peer's cancellation may still be waiting for the first pull after restart.
        if job['actor']!=job['executor'] and (not self.team.enabled('team')
                or self.team.sync.connection(job['board'])[0]!='online'):return
        if not self.team.enabled('discussions'):
            request=by_event(db,job['board'],job['request'])
            if request.get('thread') or any(request['context'].get(k) for k in ('comments','messages')):return
        try:may_edit(db,job['board'])
        except ValueError:
            self.stop_board(db,job['board'],False)
            self.store.notify()
            return
        if job['expires']<=now():
            self.status(db,job,'expired','Истёк срок запроса.')
            self.store.notify()
            return
        # The peer may have queued the request while this app was restarting.
        if (job['task']=='variant' and not team_settings.supports_inplace(self.store,db,job['board'])
                and inplace(by_event(db,job['board'],job['request']))):
            return
        try:
            allowed,_=self.permission(db,job)
            if job['state']=='permission':return
            if not allowed:
                self.status(db,job,'permission','Нужно разрешение владельца.')
                self.store.notify()
                return
            if job['task']=='code':
                busy=db.execute("""SELECT 1 FROM team_jobs WHERE board=? AND task='code'
                          AND screen=? AND state IN ('running','reserved')""",(job['board'],job['screen'])).fetchone()
                if busy:return
                info=room(db,job['board'])
                if info and self.team.sync.status.get(job['board'],('',))[0]!='online':return
            with self.lock:
                if self.stopped.is_set() or job['id'] in self.pending or len(self.pending)>=4:return
                stop=threading.Event()
                self.pending[job['id']]=stop
            db.execute("UPDATE team_jobs SET state='reserved' WHERE board=? AND id=?",(job['board'],job['id']))
            threading.Thread(target=self.run,args=(job,stop),daemon=True,name='atlas-model').start()
        except ValueError as exc:
            self.status(db,job,'declined',str(exc))
            self.store.notify()

    def run(self,job,stop):
        from team_executor import execute
        try:execute(self,job,stop)
        finally:
            with self.lock:
                self.pending.pop(job['id'],None)
                self.drafts.pop((job['board'],job['id']),None)
            self.store.notify()

    def received(self,db,info,event):
        from team_executor import receive
        receive(self,db,info,event)
