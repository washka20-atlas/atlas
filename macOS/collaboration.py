"""Local API used by the desktop window and the trusted library page."""
import json
import re
import sqlite3
import threading
import time

import download_control
import projects
import live_activity
import team_settings
import threads
from onboarding import SetupAdvisor
import transport
import variants
from library_preview import item_header, visual_package
from team_changes import (action_anchor, apply_resolution, conflict_status, path_for, resolve,
                          select_primary, snapshot)
from team_store import (PREFIX, SETTINGS, Store, board_id, board_url, by_event, check_event, digest,
                        get_version, local, may_edit, now, packed, pins, remember_version, require,
                        room, save_local, store_event, text, thread_closed, uid)
from team_sync import Sync

ACTIVITY_LIMIT=500
FEED_PAGE=200
REPLIES=('message','clarification')
NOTICES=('conflict','decision','vote','answer','consensus','proposal')
TASK_EVENTS=('ask','job','answer','consensus','proposal','summary','agree','vote','decision','auto','status','review-request','cancel')
SERVICE_ACTIONS={
    'team':{'relay_status','relay_scan','relay_select','relay_portmap','pair','internet_start','internet_stop','cloudflare_set',
            'internet_reconnect','direct_start','direct_stop','server_check','share','peek','join','accept',
            'reject','revoke','presence'}|set(download_control.ACTIONS),
    'discussions':{'thread','message','auto','clarify'},
    'tasks':{'rules','decision','auto'},
    'assistants':{'model_save','model_check','model_probe','model_remove','claude_login','permission',
                  'ask','preview','approve','retry','auto','setup_plan'},
    'tools':{'tool_issue','tool_revoke','repo_save'},
    'lessons':{'setup_plan'},
}


def activity_cutoff(db):
    row=db.execute('SELECT seq FROM team_feed ORDER BY seq DESC LIMIT 1 OFFSET ?',(ACTIVITY_LIMIT,)).fetchone()
    return row[0] if row else 0


def title_of(db,board):
    meta=variants.record(db,'library-meta',board) or {}
    if meta.get('purged') or meta.get('trashed'):return None
    data=db.execute("SELECT json_extract(cast(body as text),'$.title') FROM records WHERE space IN ('items','team-items') AND k=?",(board,)).fetchone()
    return meta.get('title') or (data[0] if data else board.removeprefix('disk:'))


def validate_point(value):
    require(isinstance(value,dict) and set(value)=={'x','y'} and
            all(type(n) in (float,int) and 0<=n<=1 for n in value.values()),
            'Некорректная позиция метки.')
    return value


def validate_anchor(anchor):
    if not anchor:return
    require(isinstance(anchor,dict),'Неверная ссылка.')
    for field in ('id','title','label','version'):text(anchor[field],1024)
    require(isinstance(anchor.get('ids'),list) and 1<=len(anchor['ids'])<=32,'Выделите экран.')
    for sid in anchor['ids']:text(sid,512)
    text(anchor.get('selector',''),8192,True)
    if 'point' in anchor:validate_point(anchor['point'])


def note_threads(db,board):
    rows=db.execute("""SELECT json_extract(CAST(body AS TEXT),'$.note'),id
        FROM team_feed WHERE board=? AND kind='message'
          AND json_type(CAST(body AS TEXT),'$.note')='text'
          AND coalesce(json_extract(CAST(body AS TEXT),'$.thread'),'')=''
        ORDER BY seq""",(board,))
    return dict(rows)


def note_anchor(db,root,board,identifier):
    _,note=projects.get_comment(db,board,text(identifier,64))
    source=dict(id=note['screen_id'],label=note['label'],selector=note['selector'])
    anchor=action_anchor(db,root,board,source,note['sha256'])
    require(not note.get('anchor_visual') or note['anchor_visual']==anchor['version'],
            'Экран изменился, укажите элемент на актуальной версии.')
    anchor['point']=validate_point(dict(x=note['x'],y=note['y']))
    return note,anchor


class Team:
    PROVIDER_ACTIONS=('setup_plan','model_probe','model_check','claude_login')

    def __init__(self,host,store=None):
        from team_jobs import Jobs
        self.root=host.root
        self.store=store or Store(host.database)
        self._provider_lock=threading.Lock()
        self._providers={}
        self.configure(getattr(host,'services',{}).copy())
        self.store.inplace_nonce=uid()
        self.setup=SetupAdvisor(self.store) if self.enabled('lessons') else None
        self._ballot_lock=threading.Lock()
        self._ballot_keys={}
        self._warming=None
        self._project_headers={}
        self.sync=Sync(self)
        self.rules=team_settings.validate_rules
        self.jobs=Jobs(self)
        if self.enabled('team'):
            self.jobs.report_interrupted()
            self.sync.start()
        else:self.sync.stopped.set()
        if self.store.assistants:self.jobs.start()

    def enabled(self,name):
        return self.services.get(name,True)

    def configure(self,flags):
        self.services=flags
        self.hidden_events=(() if self.enabled('tasks') else TASK_EVENTS)+(() if self.enabled('discussions') else REPLIES)
        self.store.debug.available=self.enabled('diagnostics')
        self.store.assistants=self.enabled('tasks') and self.enabled('assistants')

    def busy(self,disable):
        with self._provider_lock:
            if any(names & disable for names in self._providers.values()):return True
        with self.store.db(False) as db:return next(self.jobs.affected(db,disable),None) is not None

    def configured(self,flags):
        return (self.services==flags and self.store.assistants==self.jobs.running
                and self.enabled('team')!=self.sync.stopped.is_set()
                and not (self.enabled('team') and self.jobs.unreported))

    def advertise_models(self):
        try:
            with self.store.db() as db:
                for board, in db.execute("SELECT board FROM team_rooms WHERE state='active'"):
                    if team_settings.public_models(db,board) and not self.sync.trashed(db,board):
                        team_settings.advertise(self.store,db,board)
        except (ValueError,OSError,sqlite3.Error):
            # The next status exchange re-announces capabilities after a vault failure.
            self.sync.announced.clear()

    def reconfigure(self,flags):
        from team_jobs import Jobs
        previous=self.services
        disabled={name for name,on in flags.items() if not on and self.enabled(name)}
        online=self.enabled('team')
        running=self.store.assistants
        with self._provider_lock:
            self.configure(flags)
            for stop,names in self._providers.items():
                if names & disabled:stop.set()
            if not self.enabled('lessons'):self.setup=None
            elif not self.setup or 'assistants' in disabled:self.setup=SetupAdvisor(self.store)
            try:
                # The worker's final write and revocation share one database boundary.
                with self.store.db() as db:self.jobs.interrupt(db,disabled)
            finally:
                if not self.store.assistants:
                    self.jobs.close()
                    if self.jobs.thread and self.jobs.thread.is_alive():self.jobs.thread.join()
                if not self.enabled('team') and not self.sync.stopped.is_set():
                    self.store.inplace_nonce=uid()
                    self.sync.close()
                    with self.store.changed:self.store.points.clear()
            if self.store.assistants and not self.jobs.running:
                try:
                    self.jobs=Jobs(self,recover=False)
                    self.jobs.start()
                except Exception:
                    failed={k:False for k in ('tasks','assistants') if not previous.get(k,True)}
                    self.configure(flags|(failed or {'assistants':False}))
                    self.jobs.close()
                    if self.jobs.thread and self.jobs.thread.is_alive():self.jobs.thread.join()
                    raise
            if self.enabled('team') and self.sync.stopped.is_set():
                try:
                    portmap=self.sync.internet.gateways.startup_portmap
                    self.sync=Sync(self)
                    self.sync.internet.gateways.startup_portmap=portmap
                    self.sync.start()
                except Exception:
                    self.configure(self.services|{'team':False})
                    self.sync.close()
                    raise
        if self.enabled('team'):
            self.jobs.report_interrupted()
            if online and running!=self.store.assistants:self.advertise_models()

    def close(self):
        self.store.stopping.set()
        with self._provider_lock:
            for stop in self._providers:stop.set()
        self.jobs.close()
        self.sync.close()

    def error(self,source,error):
        self.store.debug.record('assistant',source,exc=error)
        latest=(source,type(error).__name__)
        if getattr(self,'last_error',None)!=latest:
            self.last_error=latest
            self.store.notify()

    def purge(self,db,board):
        info=room(db,board)
        if info and info['state'] in ('active','confirming','invited') and info['role']=='owner':
            raise ValueError('Перед удалением отзовите доступ участника или приглашение.')
        self.sync.discard(board,db)
        for name in ('team_parts','team_rejected','team_outbox','team_seen','team_feed','team_reads','team_snapshots',
                     'team_auto','team_jobs','team_keys','team_rooms'):
            db.execute(f'DELETE FROM {name} WHERE board=?',(board,))
        for key in ('permit:','repo:','rules:','remote-models:','inplace:','source:','thread-reads:','blobs:',
                    'delivery-in:','delivery-out:'):
            db.execute('DELETE FROM team_local WHERE k=?',(key+board,))
        self.sync.blobs.clear(db,board)
        team_settings.invalidate_votes(db,board)
        prefix='edit:'+board+':'
        db.execute('DELETE FROM team_local WHERE substr(k,1,length(?))=?',(prefix,prefix))

    def room_info(self,db,board,info=None):
        if info is None:info=room(db,board)
        if not info:return None
        result={k:info[k] for k in ('server','role','peer_role','owner','peer','peer_name','state','pending','cursor')}
        result['delivery']=self.sync.reports.delivery(db,info)
        result['peerStatus']=None
        if not self.enabled('team'):
            queued=db.execute('SELECT count(*) FROM team_outbox WHERE board=?',(board,)).fetchone()[0]
            return dict(result,connection='offline',error='',issue='disabled',queued=queued,can_reconnect=False)
        fast=local(db,'blobs:'+board,False)
        if fast:
            result['blobs']=True
            if installed:=local(db,'blob-result:'+board):result['blobResult']=installed
            elif info['state']=='receiving' and (saved:=self.sync.blobs.saved(db,board)):result['saved']=saved
        if info['invite'] and (info['pending'] or info['state']=='pending'):
            member=info['pending'] if info['role']=='owner' else self.store.actor(db,board)
            result['words']=transport.words(info['project'],self.store.vault.open(info['invite']),info['owner'],member,fast)
        result['queued']=info['queued'] if 'queued' in info else db.execute(
            'SELECT count(*) FROM team_outbox WHERE board=?',(board,)).fetchone()[0]
        result['connection'],result['error'],issue=self.sync.connection(board)
        result['peerStatus']=self.sync.reports.peer(info)
        if info['server'].startswith('iroh://'):
            result['network']=self.sync.network.summary(info)
        if info['state']=='receiving':
            result['download_paused']=info['stage']==download_control.PAUSED
        if result.get('download_paused') or info['state']=='cancelled':
            result.update(connection='waiting',error='')
            issue=''
            if saved:=self.sync.saved(board,db):result['saved']=saved
        elif info['server'].startswith('atlas-cf://') and not self.sync.cloudflare.enabled:
            result.update(connection='offline',error='Связь через Cloudflare выключена.')
            issue='disabled'
        elif info['server'].startswith('iroh://') and not self.sync.internet.enabled:
            result.update(connection='offline',error='Пробный обмен через интернет выключен на этом Mac.')
            issue='disabled'
        elif progress:=self.sync.transferring(board):
            result.update(connection='transferring',error='',progress=progress)
            issue=''
        elif saved:=self.sync.saved(board,db):
            result['saved']=saved
        result.update(issue=issue,can_reconnect=self.sync.can_reconnect(info,issue))
        if info['state']=='receiving':
            # Only committed pieces of this snapshot count, not the position in the relay journal.
            parts=db.execute("""SELECT count(*),max(count) FROM team_parts WHERE board=?
                                GROUP BY group_id LIMIT 1""",(board,)).fetchone()
            result['transfer']=dict(received=parts[0],total=parts[1]) if parts else dict(received=0,total=0)
        present=self.store.points.get(board)
        if present and time.monotonic()-present[0]<10:result['presence']=present[1]
        return result

    def projects(self,db):
        rows=db.execute("""SELECT r.k,r.rowid,
            x.role,x.peer_name,x.state,m.body,s.body,r.rev
            FROM records r LEFT JOIN team_rooms x ON x.board=r.k
            LEFT JOIN records m ON m.space='library-meta' AND m.k=r.k
            LEFT JOIN team_local s ON s.k='source:'||r.k
            WHERE r.space IN ('items','team-items')""")
        # Reuse only the two fields embedded in large documents. Access and metadata stay live.
        previous=self._project_headers
        headers={}
        result=[]
        for bid,rowid,role,peer,state,metadata,source,revision in rows:
            meta=json.loads(metadata) if metadata else {}
            if meta.get('trashed') or meta.get('purged'):continue
            key=(bid,rowid,revision)
            header=previous.get(key)
            if header is None:
                header=item_header(db,rowid)
            headers[key]=header
            kind,title=header
            if kind!='board':continue
            result.append(dict(board=bid,source=json.loads(source) if source else '',title=meta.get('title') or title,
                               path=board_url(bid),role=role,peer_name=peer or '',state=state,rev=revision))
        self._project_headers=headers
        return result

    def activity(self,db,label,actor,inbox):
        rows=db.execute("""SELECT f.board,f.seq,f.id,f.kind,f.at,f.actor,coalesce(r.seq,0),t.body,
                json_extract(CAST(f.body AS TEXT),'$.text','$.title','$.name','$.thread',
                             '$.anchor.id','$.anchor.title','$.anchor.label','$.anchor.selector')
            FROM team_feed f LEFT JOIN team_reads r ON r.board=f.board
            LEFT JOIN team_local t ON t.k='thread-reads:'||f.board
            ORDER BY f.seq DESC LIMIT ?""",(ACTIVITY_LIMIT,))
        activity=[]
        reads={}
        cutoff=None
        for bid,seq,mid,kind,at,author,read,markers,fields in rows:
            if kind in self.hidden_events:continue
            project=label(bid)
            if not project:continue
            message,title,name,thread,screen,screen_title,element,selector=json.loads(fields)
            title=message or title
            if not title:continue
            if not isinstance(thread,str) or len(thread)>64:thread=''
            if markers and kind in REPLIES:
                if cutoff is None:cutoff=activity_cutoff(db)
                if bid not in reads:reads[bid]={k:v for k,v in json.loads(markers).items() if v>cutoff}
                read=max(read,reads[bid].get(thread or mid,0))
            fresh=seq>read and (kind in REPLIES or kind in NOTICES) and author!=actor(bid)
            card=dict(board=bid,title=title[:175],source=project+' · '+name,id=mid,seq=seq,
                      thread=thread,screen=screen or '',screen_title=screen_title or '',
                      element=element or '',selector=selector or '',action='message',kind=kind,at=at,
                      unread=fresh and kind in REPLIES)
            activity.append(card)
            if fresh:inbox.append(card)
        return activity

    def dashboard(self,db):
        who=team_settings.profile(db)
        cards=self.projects(db)
        labels={r['board']:r['title'] for r in cards if r['state'] not in ('revoked','denied')}
        inbox=[]
        rooms=[]
        shared=set()
        for row in db.execute("""SELECT r.*,(SELECT count(*) FROM team_outbox o WHERE o.board=r.board) queued
                                 FROM team_rooms r"""):
            board=row['board']
            shared.add(board)
            if not self.enabled('team'):continue
            if row['state'] in ('revoked','denied','cancelled') or self.sync.trashed(db,board):continue
            info=self.room_info(db,board,dict(row))
            rooms.append(dict(info,board=board))
            if info['pending'] or info['state'] in ('pending','receiving'):
                title=('Подтвердите новый Mac' if info['pending'] else
                       'Загрузка на паузе' if info.get('download_paused') else
                       'Получаем общую копию…' if info['state']=='receiving' else 'Ждём подтверждения')
                source=('Cloudflare' if info['server'].startswith('atlas-cf://') else
                        'Через интернет' if info['server'].startswith('iroh://') else info['server'])
                inbox.append(dict(board=board,title=title,source=labels.get(board) or source,
                                  action='devices',thread='',unread=False))
        actors={}
        def actor(board):
            # The device has one shared identity and a separate personal library identity.
            key=board in shared
            if key not in actors:actors[key]=self.store.actor(db,board)
            return actors[key]
        def label(board):
            if board not in labels and not board.startswith(PREFIX):labels[board]=title_of(db,board)
            return labels.get(board)
        job_list,requests=self.jobs.dashboard(db,actor) if self.enabled('tasks') else ([],[])
        for request in requests:request['unread']=False
        for job in job_list:job['project']=label(job['board']) or ''
        activity=self.activity(db,label,actor,inbox)
        waiting=sum(r['queued'] for r in rooms)
        online=sum(r['connection']=='online' for r in rooms)
        status='Личная библиотека'
        if rooms:
            status=f'В очереди: {waiting}' if waiting else f'На связи: {online} из {len(rooms)}'
        return dict(projects=cards,inbox=requests+inbox,jobs=job_list,activity=activity,rooms=rooms,
                    profile=who,status=status,rev=self.store.serial)

    def state(self,db,args):
        board=board_id(args)
        info=self.room_info(db,board)
        if board.startswith(PREFIX):require(info,'Проект не найден.')
        actor=self.store.actor(db,board)
        before=args.get('before') or 2**63-1
        limit=FEED_PAGE
        # A task or a pin may point far beyond the current page. Seek instead of replaying every page.
        if args.get('event'):
            row=db.execute('SELECT seq FROM team_feed WHERE board=? AND id=?',(board,text(args['event'],64))).fetchone()
            if not row:return dict(board=board,feed=[])
            before=row[0]+1
            limit=1
        # A page can contain hundreds of large requests. Drop their HTML before materializing the list.
        rows=db.execute("""SELECT seq,CASE WHEN kind='ask' THEN json_remove(CAST(body AS TEXT),'$.context')
                                           ELSE body END FROM team_feed
                           WHERE board=? AND seq<? AND seq>=? AND kind NOT IN (SELECT value FROM json_each(?))
                           ORDER BY seq DESC LIMIT ?""",
                        (board,before,before-1 if args.get('event') else 0,json.dumps(self.hidden_events),limit+1))
        entries=[dict(json.loads(body),seq=seq) for seq,body in rows]
        more=len(entries)>limit
        if more:entries.pop()
        entries.reverse()
        conflict_status(db,board,entries)
        if args.get('event'):return dict(board=board,feed=entries)
        repo=local(db,'repo:'+board,{})
        notes={} if args.get('before') or not self.enabled('discussions') else note_threads(db,board)
        return dict(board=board,room=info,profile=team_settings.profile(db),actor=actor,feed=entries,
                    inplace=team_settings.supports_inplace(self.store,db,board),
                    pins=[] if args.get('before') or not self.enabled('discussions') else pins(db,board),
                    activity=[] if args.get('before') or not self.enabled('tasks') else live_activity.activity(self.jobs,db,board,actor),
                    noteThreads=notes,closedNotes=[nid for nid,mid in notes.items() if thread_closed(db,board,mid)],
                    repository=dict(configured=bool(repo.get('root')),files=len(repo.get('paths',[]))),
                    rules=local(db,'rules:'+board,SETTINGS),jobs=self.jobs.list(db,board) if self.enabled('tasks') else [],
                    models=self.jobs.choices(db,board) if self.store.assistants else [],rev=self.store.serial,more=more)

    def read(self,db,board,args):
        thread=text(args.get('thread') or '',64,True)
        seen,latest=db.execute("""SELECT coalesce((SELECT seq FROM team_reads WHERE board=?),0),
                                  coalesce(max(seq),0) FROM team_feed WHERE board=?""",(board,board)).fetchone()
        upto=min(latest,int(args['seq']))
        if upto<=seen:return {'ok':True}
        key='thread-reads:'+board
        markers=local(db,key,{})
        cutoff=max(seen,activity_cutoff(db)) if thread or markers else seen
        if thread:
            row=db.execute("""SELECT seq FROM team_feed WHERE board=? AND seq<=? AND seq>?
                AND kind IN ('message','clarification') AND (id=? OR json_extract(CAST(body AS TEXT),'$.thread')=?)
                ORDER BY seq DESC LIMIT 1""",(board,upto,max(cutoff,markers.get(thread,0)),thread,thread)).fetchone()
            if not row:return {'ok':True}
            markers[thread]=row[0]
        else:
            cutoff=max(cutoff,upto)
            db.execute('INSERT OR REPLACE INTO team_reads VALUES(?,?)',(board,upto))
        if markers:
            # Only the recent activity window can be unread. A board read covers all earlier replies.
            markers={tid:seq for tid,seq in markers.items() if seq>cutoff}
            if markers:save_local(db,key,markers)
            else:db.execute('DELETE FROM team_local WHERE k=?',(key,))
        self.store.notify()
        return {'ok':True}

    def discussion(self,db,board,args):
        detached=args.get('detached') is True
        source={} if detached else args.get('anchor') or {}
        require(isinstance(source,dict),'Неверная ссылка на элемент.')
        thread=text(args.get('thread') or '',64,True)
        if thread:
            question=by_event(db,board,thread)
            require(question['kind']=='message','Неверное обсуждение.')
            if args.get('action')=='message' and not detached and not args.get('note'):
                if not source or source==question.get('anchor'):
                    return question['anchor'],thread,None
        note=None
        if args.get('note'):
            note,original=note_anchor(db,self.root,board,args['note'])
            existing=note_threads(db,board).get(note['id'],'')
            require(not thread or thread==existing,'Неверное обсуждение.')
            thread=existing
            require(not source or source.get('id')==original['id'],'Неверная ссылка на элемент.')
            source={} if detached else {**original,'ids':source.get('ids') or original['ids']}
            note=dict(note=note['id'],anchor=original,text=note['text'])
        anchor=action_anchor(db,self.root,board,source)
        if 'point' in source:
            require(anchor['version']==source.get('version'),'Экран изменился, укажите элемент на актуальной версии.')
            anchor['point']=validate_point(source['point'])
        return anchor,thread,note

    def note_root(self,db,board,note):
        # Both devices may open the same legacy note offline before their first sync.
        identifier=digest([board,'review',note['note']])[:32]
        return self.store.event(db,board,'message',event_id=identifier,thread='',generated=True,**note)['id']

    def message(self,db,board,args):
        may_edit(db,board)
        anchor,thread,note=self.discussion(db,board,args)
        if note and not thread:thread=self.note_root(db,board,note)
        if note and 'text' not in args:return dict(id=thread,thread=thread)
        item=self.store.event(db,board,'message',text=text(args['text'],16000),anchor=anchor,thread=thread)
        self.jobs.schedule(db,board,item)
        return dict(id=item['id'],thread=thread or item['id'])

    def _warm_versions(self,board,entry):
        versions,pkg,rows=entry
        try:
            for sid,screen in rows.items():
                if self.store.stopping.is_set():break
                with self._ballot_lock:
                    if self._ballot_keys.get(board,(None,None))[1] is not versions:return
                    if sid in versions:continue
                key=projects.visual_key(pkg,screen)
                with self._ballot_lock:
                    versions[sid]=key
        finally:
            with self._ballot_lock:
                self._warming=None

    def _screen_versions(self,db,board,ids):
        # Only library records have a reliable revision for every resource.
        revision=None
        if not board.startswith('disk:') and board!='board:atlas-desktop-workspace':
            revision=variants.item_revision(db,board)
            if revision and not board.startswith(PREFIX):
                draft=db.execute("SELECT rowid,rev FROM records WHERE space='drafts' AND k=?",
                                 ('atlas-library-view:/index.html:'+board+':draft',)).fetchone()
                if draft:revision+=tuple(draft)
        wanted={sid for sid in ids if isinstance(sid,str)}
        if revision is None:
            pkg=variants.run(db,self.root,board,path_for(board),{'action':'package'})[0]
            rows=projects.screen_index(pkg)
            return {sid:projects.visual_key(pkg,rows[sid]) for sid in wanted if sid in rows}
        marker=variants.record(db,'library-meta',board) or {}
        if marker.get('purged') or marker.get('trashed'):raise ValueError('Холст находится в корзине.')
        with self._ballot_lock:
            cached=self._ballot_keys.get(board)
            versions=cached[1] if cached and cached[0]==revision else {}
            missing=wanted-versions.keys()
            if not missing:return versions
            if self._warming and self._warming[0] is versions:
                _,pkg,rows=self._warming
            else:
                pkg=visual_package(db,revision[-2])
                if pkg is None:pkg=variants.run(db,self.root,board,path_for(board),{'action':'package'})[0]
                rows=projects.screen_index(pkg)
            for sid in missing:
                if sid in rows:versions[sid]=projects.visual_key(pkg,rows[sid])
            if len(rows)>512:return versions
            self._ballot_keys[board]=(revision,versions)
            if len(self._ballot_keys)>4:self._ballot_keys.pop(next(iter(self._ballot_keys)))
            # One transient package at most. Other boards retain only computed hashes.
            if self._warming is None and len(versions)<len(rows):
                self._warming=(versions,pkg,rows)
                threading.Thread(target=self._warm_versions,args=(board,self._warming),daemon=True).start()
            return versions

    def ballots(self,db,board,ids):
        require(isinstance(ids,list) and 1<=len(ids)<=32,'Выделите экран.')
        versions=self._screen_versions(db,board,ids)
        actor=self.store.actor(db,board)
        rules=local(db,'rules:'+board,SETTINGS)
        result=[]
        for sid in ids:
            if not isinstance(sid,str) or sid not in versions:continue
            version=versions[sid]
            saved=local(db,'votes:'+board+':accept:'+sid,{})
            valid=saved.get('rules')==rules and saved.get('version')==version
            voters=saved.get('people',[]) if valid else []
            result.append(dict(id=sid,version=version,mine=actor in voters,
                               peer=any(v!=actor for v in voters),
                               accepted=local(db,'accepted:'+board+':'+sid)==version))
        return result

    def withdraw(self,db,board,sid,actor,stamp):
        key='votes:'+board+':accept:'+sid
        votes=local(db,key,{})
        if votes.get('version')!=stamp or actor not in votes.get('people',[]):return False
        votes['people'].remove(actor)
        previous=votes.get('support',{}).pop(actor,'')
        # With one sufficient vote, unrelated support can survive a withdrawal.
        if votes['rules']['accept']=='any' and (room(db,board) or {}).get('peer'):
            votes.setdefault('withdrawn',{})[actor]=previous
        if local(db,'accepted:'+board+':'+sid)==stamp:
            team_settings.invalidate_votes(db,board,sid)
            if votes['people'] and votes['rules']['accept']=='any':
                save_local(db,'accepted:'+board+':'+sid,stamp)
        # Keep the other person's choice, never the old development consent.
        save_local(db,key,votes)
        return True

    def initial_ballots(self,db,info,pkg):
        # Before the first pairing, only the owner can have cast a ballot.
        board=info['board']
        rules=local(db,'rules:'+board,SETTINGS)
        active=[]
        for sid,screen in projects.screen_index(pkg).items():
            def current(kind):
                votes=local(db,'votes:'+board+':'+kind+':'+sid,{})
                if (votes.get('rules')==rules and info['owner'] in votes.get('people',[]) and
                        votes.get('version')==projects.visual_key(pkg,screen)):
                    return votes
            chosen=current('accept')
            if chosen:
                active.append(dict(id=sid,version=chosen['version'],turn=chosen.get('order',[1])[0],
                                   ballot=chosen.get('support',{}).get(info['owner'],''),
                                   develop=bool(current('develop'))))
        return active

    def install_ballots(self,db,info,pkg,active):
        rows=projects.screen_index(pkg)
        require(isinstance(active,list) and len(active)<=len(rows),'Неверный список решений.')
        for item in active:
            sid=text(item['id'],512)
            require(sid in rows and item.get('version')==projects.visual_key(pkg,rows[sid]),
                    'Экран изменился. Откройте свежий вариант.')
            ballot=item.get('ballot','')
            require(isinstance(ballot,str) and (not ballot or re.fullmatch('[0-9a-f]{32}',ballot)),
                    'Неверный список решений.')
            accepted=self.vote(db,info['board'],item,'accept',info['owner'],item.get('turn'),rows,ballot)
            if accepted and item.get('develop') is True:
                self.vote(db,info['board'],item,'develop',info['owner'])

    def vote(self,db,board,anchor,field,actor,turn=None,initial_rows=None,ballot=None):
        rules=local(db,'rules:'+board,SETTINGS)
        rule=rules[field]
        info=room(db,board)
        if rule=='owner' and info:require(actor==info['owner'],'Решение принимает владелец.')
        count=2 if rule=='both' else 1
        order=None
        if field=='accept':
            rows=initial_rows or projects.screen_index(snapshot(db,self.root,board)['package'])
            family=projects.family(rows,anchor['id'])
            group={sid:local(db,'votes:'+board+':accept:'+sid,{}) for sid in rows
                   if projects.family(rows,sid)==family}
            if rule=='any':
                # Concurrent choices need the same winner on both devices, even with skewed clocks.
                if turn is None:
                    turn=max((v.get('order',[0])[0] for v in group.values()),default=0)+1
                require(type(turn) is int and 0<turn<2**53,'Неверный номер решения.')
                order=[turn,int(bool(info and actor==info['owner']))]
                if any(v.get('order',[])>order and sid!=anchor['id'] for sid,v in group.items()):
                    return None
            for sid,prior in group.items():
                if sid==anchor['id'] or not prior.get('version'):continue
                if count==1:team_settings.invalidate_votes(db,board,sid)
                else:self.withdraw(db,board,sid,actor,prior['version'])
        vote_key='votes:'+board+':'+field+':'+anchor['id']
        votes=local(db,vote_key,{})
        stamp=anchor['version']
        if votes.get('version')!=stamp or votes.get('rules')!=rules:
            votes=dict(version=stamp,rules=rules,people=[])
        if order:votes['order']=max(order,votes.get('order',[]))
        if actor not in votes['people']:
            if field=='accept':votes.setdefault('support',{})[actor]=ballot
            votes['people'].append(actor)
        save_local(db,vote_key,votes)
        if len(votes['people'])<count:return False
        if field=='accept':
            if initial_rows is None:
                author=None
                if count==2:author='Оба участника'
                elif info and actor==info['peer']:author=info['peer_name'] or 'Коллега'
                select_primary(db,self.root,board,anchor,author=author)
            save_local(db,'accepted:'+board+':'+anchor['id'],stamp)
        else:save_local(db,'approved:'+board+':'+anchor['id'],stamp)
        return True

    def approval(self,db,board,sid):
        chosen=local(db,'votes:'+board+':accept:'+sid,{})
        # Older libraries have no vote IDs. A withdrawal still ends their original cycle.
        return dict(support={who:chosen.get('support',{}).get(who,'') for who in chosen.get('people',[])},
                    withdrawn=chosen.get('withdrawn',{}))

    def current_approval(self,db,board,anchor,event):
        if local(db,'accepted:'+board+':'+anchor['id'])!=anchor['version']:return False
        current=self.approval(db,board,anchor['id'])
        claimed=event.get('approval')
        if not isinstance(claimed,dict) or claimed.get('withdrawn')!=current['withdrawn']:return False
        # An extra confirming voter under "any" is harmless. A withdrawal never is.
        support=claimed.get('support')
        count=2 if event['rules']['accept']=='both' else 1
        return (isinstance(support,dict) and len(support)>=count and
                all(who in current['support'] and current['support'][who]==token for who,token in support.items()))

    def decision(self,db,board,args):
        may_edit(db,board)
        decision=args['decision']
        require(decision in ('accept','develop','return','record','withdraw'),'Выберите решение.')
        if decision=='record':
            return self.store.event(db,board,'decision',text=text(args['text'],4000),anchor={},decision='record')
        anchor=action_anchor(db,self.root,board,args.get('anchor'))
        require(anchor and anchor['version']==args.get('version'),'Экран изменился. Откройте свежий вариант.')
        if decision=='withdraw':
            require(self.withdraw(db,board,anchor['id'],self.store.actor(db,board),anchor['version']),
                    'Голос уже отозван или относится к другой версии.')
            return self.store.event(db,board,'decision',decision='withdraw',text='Голос отозван',anchor=anchor)
        if decision=='return':
            team_settings.invalidate_votes(db,board,anchor['id'])
            return self.store.event(db,board,'decision',text=text(args['text'],4000),
                                    anchor=anchor,decision='return')
        if decision=='develop':
            require(local(db,'accepted:'+board+':'+anchor['id'])==anchor['version'],'Сначала утвердите эту редакцию.')
        actor=self.store.actor(db,board)
        event_id=uid()
        ok=self.vote(db,board,anchor,decision,actor,ballot=event_id)
        label='Выбран вариант' if decision=='accept' else 'Передача в разработку одобрена'
        chosen=local(db,'votes:'+board+':'+decision+':'+anchor['id'])
        approval=self.approval(db,board,anchor['id']) if decision=='develop' else None
        item=self.store.event(db,board,'vote',event_id=event_id,approval=approval,
                              text=(label if ok else 'Ждём второй голос')+' · '+anchor['title'],
                              decision=decision,anchor=anchor,rules=chosen['rules'],turn=chosen.get('order',[None])[0])
        return dict(approved=ok,id=item['id'])

    def remote(self,db,info,event):
        board=info['board']
        kind=event['kind']
        outcome='applied'
        actor=info['peer']
        if kind=='models':
            models=event['models']
            require(isinstance(models,list) and len(models)<=50,'Неверный список подключений.')
            safe=[]
            for item in models:
                require(re.fullmatch('[a-f0-9]{32}',item['id']),'Неверная модель.')
                safe.append(dict(id=item['id'],name=text(item['name'],80),model=text(item['model'],160),
                                 actions=[a for a in ('reply','variant','read','write','neighbors','attachments')
                                          if a in item.get('actions',[])]))
            team_settings.accept_capabilities(self.store,db,board,event)
            save_local(db,'remote-models:'+board,safe)
            db.execute('UPDATE team_rooms SET peer_name=? WHERE board=?',(text(event['name'],80),board))
            return
        check_event(event)
        require(actor==event['actor'],'Подмена автора.')
        if kind=='ask' and event.get('placement')=='inplace':
            # 0.3 rejects this wire mode before it can create a job.
            require(event.get('task')=='variant' and event.get('mode')=='inplace','Неверный тип задания.')
            event={**event,'mode':'single'}
        if db.execute('SELECT 1 FROM team_feed WHERE board=? AND id=?',(board,event['id'])).fetchone():return
        require(kind in ('message','clarification','rules','vote','decision','auto','job','ask','review-request',
                          'proposal','answer','consensus','agree','cancel','status','summary'),
                'Неизвестный тип сообщения.')
        text(event.get('text',''),128000,True)
        anchor=event.get('anchor',{})
        validate_anchor(anchor)
        if kind=='proposal' and event.get('placement')=='inplace':
            row=db.execute("""SELECT output FROM team_jobs WHERE board=? AND id=? AND executor=?
                           AND request=? AND task='variant' AND screen=? AND output!=''""",
                           (board,event['job'],actor,event['request'],anchor['id'])).fetchone()
            require(row,'Неизвестное задание.')
            change=json.loads(row[0])
            if change.get('conflicted'):
                event.pop('before',None)
                event.pop('checkpoint',None)
                event.update(placement='beside',text='Совпали изменения. Сравните сохранённые версии.')
            else:
                require(change['anchor']['version']==anchor['version'],'Неверная ссылка.')
            event.update(change)
        elif anchor:
            snap=snapshot(db,self.root,board)
            if projects.signature(snap['package'])==anchor.get('snapshot'):
                remember_version(db,board,snap)
        if kind=='job' and event.get('state')=='completed':
            row=db.execute("""SELECT output FROM team_jobs WHERE board=? AND id=? AND executor=?
                           AND request=? AND task='variant' AND output!=''""",
                           (board,event['job'],actor,event['request'])).fetchone()
            if row and json.loads(row[0]).get('conflicted'):
                event['text']='Совпали изменения. Сравните сохранённые версии.'
        if kind=='message' and 'resolution' in event:
            threads.validate(db,board,event)
        if kind=='message' and 'note' in event:
            note_id=text(event['note'],64)
            _,note=projects.get_comment(db,board,note_id)
            require(not event.get('thread') and event['id']==digest([board,'review',note_id])[:32]
                    and note['screen_id']==anchor.get('id') and event['text']==note['text']
                    and anchor.get('selector')==note['selector']
                    and anchor.get('point')=={'x':note['x'],'y':note['y']},'Неверное обсуждение.')
        if kind=='clarification':
            text(event['text'],4000)
            require(db.execute('SELECT 1 FROM team_jobs WHERE board=? AND id=? AND request=?',
                               (board,event['job'],event['request'])).fetchone(),'Задание не найдено.')
        if kind=='rules':
            require(actor==info['owner'],'Правила меняет владелец.')
            team_settings.invalidate_votes(db,board)
            save_local(db,'rules:'+board,self.rules(event['rules']))
        if kind=='vote':
            field=event.get('decision')
            require(field in ('accept','develop'),'Неверный голос.')
            if event.get('rules')==local(db,'rules:'+board,SETTINGS):
                fresh=action_anchor(db,self.root,board,anchor)
                if field=='develop' and not self.current_approval(db,board,anchor,event):
                    event['text']='Голос относится к прежней версии.'
                    outcome='blocked'
                elif fresh['version']==anchor['version']:
                    if self.vote(db,board,anchor,field,actor,event.get('turn'),ballot=event['id']) is None:
                        event['text']='Сохранён другой вариант.'
                        outcome='blocked'
                else:
                    event['text']='Голос относится к прежней версии.'
                    outcome='blocked'
            else:outcome='blocked'
        if kind=='decision' and event.get('decision')=='withdraw':
            require(anchor,'Неверная ссылка.')
            self.withdraw(db,board,anchor['id'],actor,anchor['version'])
        if kind=='decision' and event.get('decision')=='return':
            team_settings.invalidate_votes(db,board,anchor['id'])
        if kind=='decision' and event.get('decision')=='resolve':
            outcome=apply_resolution(db,self.root,board,event)
        store_event(db,board,event)
        db.execute('UPDATE team_rooms SET peer_name=? WHERE board=?',(event['name'],board))
        if kind=='message' and not event.get('generated') and 'resolution' not in event:
            self.jobs.schedule(db,board,event)
        if kind not in ('message','clarification','decision','vote','auto','rules'):
            self.jobs.received(db,info,event)
        return outcome

    def command(self,args):
        action=args.get('action')
        require(isinstance(action,str),'Нужна команда.')
        for name,actions in SERVICE_ACTIONS.items():
            if action in actions:require(self.enabled(name),'Плагин выключен на этом Mac.')
        if action in self.jobs.ACTIONS:require(self.enabled('tasks'),'Задачи выключены на этом Mac.')
        if action.startswith('debug_'):require(self.enabled('diagnostics'),'Диагностика выключена на этом Mac.')
        if action.startswith('debug_'):return self.store.debug.command(args)
        if action in ('relay_status','relay_scan','relay_select','relay_portmap'):return self.sync.internet.gateways.command(args)
        if action in self.PROVIDER_ACTIONS:
            names={'assistants','lessons'} if action=='setup_plan' else {'assistants'}
            stop=threading.Event()
            with self._provider_lock:
                require(all(self.enabled(name) for name in names),'Плагин выключен на этом Mac.')
                self._providers[stop]=names
                advisor=self.setup
            try:
                result=(advisor.plan(args,stop) if action=='setup_plan' else team_settings.handle(self,action,args,stop))
                require(not stop.is_set(),'Плагин выключен на этом Mac.')
                return result
            finally:
                with self._provider_lock:self._providers.pop(stop,None)
        if action in team_settings.ACTIONS:return team_settings.handle(self,action,args)
        if action=='watch':return self.store.wait(args.get('rev'),args.get('board'),args.get('pointer',0))
        if action=='pair':return self.sync.pair(args['url'],args['code'])
        if action=='internet_start':return self.sync.run_internet(args)
        if action=='internet_stop':return self.sync.stop_internet()
        if action=='cloudflare_set':return self.sync.set_cloudflare(args)
        if action=='internet_reconnect':return self.sync.reconnect(board_id(args))
        if action=='direct_start':return self.sync.run_direct(args)
        if action=='direct_stop':
            if self.sync.direct:self.sync.direct.stop()
            self.sync.direct=None
            return {'ok':True}
        if action=='server_check':return self.sync.server_check(args['url'])
        if action in download_control.ACTIONS:return self.sync.downloads.change(action,args)
        if action=='share':return self.sync.share(args)
        if action=='peek':
            item=transport.parse_invite(args['link'])
            return {k:item[k] for k in ('url','owner','role','project','blobs') if k in item}
        if action=='join':return self.sync.join(args['link'],args.get('consent'))
        if action in ('accept','reject','revoke'):return self.sync.control(action,args)
        if action=='dashboard':
            with self.store.db(False) as db:return self.dashboard(db)
        if action=='state':
            with self.store.db(False) as db:return self.state(db,args)
        if action=='ballots':
            with self.store.db(False) as db:
                if not self.enabled('tasks'):
                    require(self.enabled('discussions'),'Обсуждения и задачи выключены на этом Mac.')
                    ids=args.get('ids')
                    require(isinstance(ids,list) and 1<=len(ids)<=32,'Выделите экран.')
                    versions=self._screen_versions(db,board_id(args),ids)
                    return [dict(id=sid,version=versions[sid]) for sid in ids if isinstance(sid,str) and sid in versions]
                return self.ballots(db,board_id(args),args.get('ids'))
        if action=='thread':return threads.command(self,args)
        if action in self.jobs.ACTIONS:return self.jobs.command(action,args)
        board=board_id(args)
        with self.store.db() as db:
            if action=='read':return self.read(db,board,args)
            if action=='presence':
                info=room(db,board)
                if info and info['state']=='active' and team_settings.profile(db)['show_cursor']:
                    p=args['point']
                    require(isinstance(p,dict) and all(type(p.get(k)) in (int,float) and abs(p[k])<=100000000 for k in ('x','y')),
                            'Неверная позиция курсора.')
                    point=dict(x=p['x'],y=p['y'],page=text(p.get('page',''),160,True),name=team_settings.profile(db)['name'])
                    with self.store.changed:
                        self.sync.outgoing[board]=(time.monotonic(),point)
                        self.store.changed.notify_all()
                return {'ok':True}
            if action=='previous':
                prev=get_version(db,board,text(args['version'],64))
                return prev
            if action=='anchor':
                return action_anchor(db,self.root,board,args['anchor'],args.get('expected_sha256'))
            if action=='message':result=self.message(db,board,args)
            elif action=='decision':result=self.decision(db,board,args)
            elif action=='resolve':result=resolve(self,db,board,args)
            else:raise ValueError('Неизвестная команда.')
        self.store.notify()
        return result
