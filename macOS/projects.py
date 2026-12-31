"""Atomic project snapshots, review decisions and portable Atlas archives."""
import hashlib
import json
import math
import re
import time
from datetime import datetime, timezone
from pathlib import PurePosixPath
from uuid import uuid4

if __package__:
    from . import reviews, variants, edit_history
else:
    import reviews, variants, edit_history

FORMAT='atlas-project'
def initialize(db):
    db.execute('CREATE TABLE IF NOT EXISTS project_versions(board TEXT,id TEXT,title TEXT,kind TEXT,created TEXT,payload BLOB,PRIMARY KEY(board,id))')
    # The 0.3 host and its MCP bridge still write six-column version records.
    db.execute('CREATE TABLE IF NOT EXISTS project_authors(board TEXT,id TEXT,author TEXT NOT NULL,PRIMARY KEY(board,id))')
    db.execute("""CREATE TRIGGER IF NOT EXISTS clear_version_author AFTER DELETE ON project_versions
                  BEGIN DELETE FROM project_authors WHERE board=OLD.board AND id=OLD.id; END""")
def stamp():
    return datetime.now(timezone.utc).isoformat()
def packed(value):
    return json.dumps(value,ensure_ascii=False,separators=(',',':'),allow_nan=False).encode()
def signature(value):
    return hashlib.sha256(json.dumps(value,sort_keys=True,ensure_ascii=False,separators=(',',':')).encode()).hexdigest()
def screen_index(pkg):
    import bridge
    result={}
    for s in pkg['screens']:
        file=s['file']
        if file not in pkg['files']:raise KeyError(file)
        sid=s.get('id') or bridge.Snapshot(pkg['files'][file]).meta.get('id') or PurePosixPath(file).stem
        if not isinstance(sid,str) or not sid or sid in result:raise ValueError('Некорректный или повторяющийся ID экрана.')
        result[sid]=s
    return result
def visual_key(pkg,screen):
    from urllib.parse import unquote
    import posixpath
    files=pkg['files'];used={}
    # A recursive closure keeps the entire file map alive until cyclic GC runs.
    pending=[screen['file'],*pkg.get('css',[])]
    for field,key in [('kits','kit'),('themes','theme')]:
        path=pkg.get(field,{}).get(pkg.get('view',{}).get(key))
        if path:pending.append(path)
    while pending:
        path=pending.pop()
        if path not in files or path in used:continue
        source=files[path];used[path]=variants.digest(source)
        if path.lower().endswith(('.htm','.html','.css')):
            refs=re.findall(r'''(?:\b(?:href|src|poster)\s*=\s*["']|url\(\s*["']?|@import\s+["'])([^"')\s<>]+)''',source,re.I)
            for ref in refs:
                if ref.startswith('#') or ':' in ref or ref.startswith('//'):continue
                rel=unquote(ref.split('?')[0].split('#')[0])
                pending.append(posixpath.normpath(rel.lstrip('/') if rel.startswith('/') else posixpath.join(posixpath.dirname(path),rel)))
    return signature([used,screen.get('width'),screen.get('height')])
def current(db,root,board,path):
    pkg,key=variants.run(db,root,board,path,{'action':'package'})
    layout=variants.record(db,'layouts',key) or pkg.get('view') or {}
    title=(variants.record(db,'library-meta',board) or {}).get('title') or pkg.get('name') or 'Мой проект'
    prefix='['+packed(board).decode()+','
    notes={json.loads(k)[1]:json.loads(v)['text'] for k,v in db.execute("SELECT k,body FROM records WHERE space='notes' AND substr(k,1,length(?))=?",(prefix,prefix))}
    return {'title':title,'package':pkg,'layout':layout,'notes':notes,'comments':reviews.context(db,board)['comments']}
def versions(db,board):
    rows=[dict(zip(('id','title','kind','created','author'),r)) for r in db.execute(
        """SELECT id,title,kind,created,coalesce(author,'') FROM project_versions
           LEFT JOIN project_authors USING(board,id) WHERE board=? ORDER BY created DESC,id""",(board,))]
    if edit_history.exists(db):
        rows.extend(dict(id=vid,title='До правки · '+screen,kind='backup',created=created,author='MCP')
                    for vid,screen,created in db.execute('SELECT id,screen,created FROM project_edits WHERE board=?',(board,)))
        rows.sort(key=lambda r:(r['created'],r['id']),reverse=True)
    return rows

def purge_edits(db,board):
    edit_history.purge(db,board)

def save_edit(db,board,snap,screen,html):
    return edit_history.save(db,board,str(uuid4()),stamp(),snap,screen,variants.digest(html))

def prior_html(db,board,args):
    screen=args['screen_id']
    prev=edit_history.load(db,board,args['backup_id'],screen=screen,expected=args['expected_sha256'])
    pkg=prev['package']
    return pkg['files'][screen_index(pkg)[screen]['file']]

def version(db,board,vid):
    row=db.execute('SELECT payload FROM project_versions WHERE board=? AND id=?',(board,vid)).fetchone()
    if row is None:return edit_history.load(db,board,vid)
    return json.loads(row[0])
def insert_version(db,board,vid,name,kind,created,snap,author=''):
    if not isinstance(author,str) or len(author)>160:raise ValueError('Некорректный автор версии.')
    db.execute('INSERT INTO project_versions VALUES(?,?,?,?,?,?)',(board,vid,name,kind,created,packed(snap)))
    if author:
        db.execute('INSERT INTO project_authors VALUES(?,?,?)',(board,vid,author))
    return vid
def save_version(db,board,name,kind,snap,author=None):
    if author is None:
        row=None
        if db.execute("SELECT 1 FROM sqlite_master WHERE name='team_local'").fetchone():
            row=db.execute("SELECT body FROM team_local WHERE k='profile'").fetchone()
        author=json.loads(row[0]).get('name') if row else None
        author=author or 'Этот Mac'
    # A CLI may open a library before the desktop app has run its additive migration.
    if not db.execute("SELECT 1 FROM sqlite_master WHERE name='project_authors'").fetchone():initialize(db)
    return insert_version(db,board,str(uuid4()),name,kind,stamp(),snap,author)
def get_comment(db,board,nid):
    for rid,raw in db.execute('SELECT id,body FROM review_comments WHERE board=?',(board,)):
        n=json.loads(raw)
        if n['id']==nid:return rid,n
    raise ValueError('Замечание не найдено.')
def family(rows,sid):
    seen=set()
    while rows.get(sid,{}).get('variantOf') and sid not in seen:
        seen.add(sid);sid=rows[sid]['variantOf']
    return sid
def anchor(db,root,path,board,nid):
    rid,n=get_comment(db,board,nid);snap=current(db,root,board,path)
    pkg=snap['package'];s=screen_index(pkg).get(n['screen_id'])
    if not s or variants.digest(pkg['files'][s['file']])!=n['sha256']:
        raise ValueError('Экран изменился, укажите элемент на актуальной версии.')
    n['anchor_version']=save_version(db,board,'К замечанию · '+n['screen_title'],'anchor',snap)
    n['anchor_visual']=visual_key(pkg,s)
    db.execute('UPDATE review_comments SET body=? WHERE id=?',(packed(n),rid))
def submit(db,root,path,args):
    board=args['board_id'];rid,n=get_comment(db,board,args['note_id'])
    snap=current(db,root,board,path);pkg=snap['package'];rows=screen_index(pkg);sid=n['screen_id'];tid=args.get('variant_id')
    if sid not in rows:raise ValueError('Исходный экран удалён.')
    choices=[i for i in rows if i!=sid and family(rows,i)==family(rows,sid)]
    if not tid and len(choices)>1:raise ValueError('Укажите variant_id предложенного варианта.')
    tid=tid or (choices[0] if choices else sid)
    if tid not in rows or family(rows,tid)!=family(rows,sid):raise ValueError('Вариант принадлежит другому экрану.')
    target=rows[tid];sha=variants.digest(pkg['files'][target['file']])
    if args.get('expected_sha256',sha)!=sha:raise ValueError('HTML варианта изменился. Прочитайте экран ещё раз.')
    previous=n.get('proposal') or {}
    if n.get('status')=='done' and previous.get('target_id')==tid and previous.get('visual')==visual_key(pkg,target):
        raise ValueError('Эта редакция уже принята.')
    n=reviews.transition(db,board,n['id'],args['revision'],'review')
    name=target.get('title',tid);vid=save_version(db,board,'На проверку · '+name,'review',snap)
    n['proposal']={'summary':reviews.text(args,'summary',4000,False),'version_id':vid,'source_id':sid,'target_id':tid,'title':name,'sha256':sha,'visual':visual_key(pkg,target)}
    n.setdefault('decisions',[]).append({'action':'submitted','at':stamp(),**n['proposal']})
    db.execute('UPDATE review_comments SET body=? WHERE id=?',(packed(n),rid))
    return n
def decide(db,root,args):
    board=args['id'];rid,n=get_comment(db,board,args['note_id']);status=args.get('status')
    if status not in ('done','open'):raise ValueError('Неверное решение.')
    reason=str(args.get('reason') or '').strip()
    if status=='open' and not reason:raise ValueError('Напишите, что ещё нужно поправить.')
    if len(reason)>4000:raise ValueError('Пояснение слишком длинное.')
    proposal=n.get('proposal',{})
    if status=='done' and proposal:
        pkg,_=variants.run(db,root,board,args['path'],{'action':'package'})
        target=screen_index(pkg).get(proposal['target_id'])
        if not target or visual_key(pkg,target)!=proposal['visual']:raise ValueError('Предложенный вариант изменился. Верните замечание в работу для повторной проверки.')
    n=reviews.transition(db,board,n['id'],args['revision'],status)
    n.setdefault('decisions',[]).append({'action':'accepted' if status=='done' else 'returned','reason':reason,'at':stamp(),**proposal})
    n['reason']=reason
    db.execute('UPDATE review_comments SET body=? WHERE id=?',(packed(n),rid))
    if status=='done' and proposal:
        save_version(db,board,'Принято · '+proposal['title'],'accepted',current(db,root,board,args['path']))
def annotate(db,root,result,path):
    pkg,_=variants.run(db,root,result['board_id'],path,{'action':'package'})
    rows=screen_index(pkg);keys={}
    for n in result['comments']:
        s=rows.get(n['screen_id'])
        n['current_screen_title']=s.get('title',n['screen_id']) if s else None
        if s and n.get('anchor_visual') and n['screen_id'] not in keys:keys[n['screen_id']]=visual_key(pkg,s)
        n['anchor_changed']=bool(s and n.get('anchor_visual') and keys[n['screen_id']]!=n['anchor_visual'])
        prop=n.get('proposal')
        if not prop:continue
        tid=prop['target_id'];t=rows.get(tid)
        if t and tid not in keys:keys[tid]=visual_key(pkg,t)
        n['proposal_state']='missing' if not t else 'current' if keys[tid]==prop['visual'] else 'changed'
        n['current_target_title']=t.get('title',tid) if t else None
def diff(old,new):
    a=screen_index(old['package']);b=screen_index(new['package'])
    def desc(sid,rows):return {'id':sid,'title':rows[sid].get('title',sid),'variantOf':rows[sid].get('variantOf')}
    changed=[]
    for sid in a.keys() & b.keys():
        if a[sid]!=b[sid] or visual_key(old['package'],a[sid])!=visual_key(new['package'],b[sid]):changed.append(desc(sid,b))
    ao={x['id']:x for x in old['comments']};bo={x['id']:x for x in new['comments']}
    decisions=[]
    for key,note in bo.items():
        prev=ao.get(key,{})
        old_log=prev.get('decisions',[]);log=note.get('decisions',[]);shared=0
        while shared<min(len(old_log),len(log)) and old_log[shared]==log[shared]:shared+=1
        for event in log[shared:]:
            decisions.append({'text':note['text'],'action':event['action'],'target':event.get('title',''),'reason':event.get('reason',''),'at':event.get('at','')})
        if not log and (not prev or prev.get('status')!=note.get('status')):
            decisions.append({'text':note['text'],'status':note.get('status','open'),'reason':note.get('reason','')})
    old_main=old['layout'].get('primary',{});new_main=new['layout'].get('primary',{})
    selection=[{'family':sid,'from':old_main.get(sid,sid),'to':new_main.get(sid,sid)} for sid in sorted(old_main.keys()|new_main.keys()) if old_main.get(sid,sid)!=new_main.get(sid,sid)]
    return {'added':[desc(i,b) for i in b if i not in a],'removed':[desc(i,a) for i in a if i not in b],'changed':sorted(changed,key=lambda r:r['id']),'decisions':decisions,'primary_changed':bool(selection),'selection':selection}

def checked_snapshot(snap):
    if not isinstance(snap,dict) or not isinstance(snap.get('title'),str) or not snap['title'].strip():raise ValueError('Отсутствует название проекта.')
    p=snap.get('package')
    if not isinstance(p,dict) or p.get('schema')!=1 or not isinstance(p.get('screens'),list) or not isinstance(p.get('files'),dict):raise ValueError('Неверный формат экранов.')
    if not all(isinstance(k,str) and k and not k.startswith('/') and chr(92) not in k and all(x not in ('','.','..') for x in k.split('/')) and isinstance(v,str) for k,v in p['files'].items()):raise ValueError('Некорректные ресурсы.')
    for screen in p['screens']:
        if not isinstance(screen,dict) or not isinstance(screen.get('file'),str) or screen['file'] not in p['files']:raise ValueError('Отсутствует HTML экрана.')
    for k in ('kits','themes'):
        if not isinstance(p.get(k,{}),dict) or any(v not in p['files'] for v in p.get(k,{}).values()):raise ValueError('Отсутствует ресурс оформления.')
    if not isinstance(p.get('css',[]),list) or any(v not in p['files'] for v in p.get('css',[])):raise ValueError('Отсутствует таблица стилей.')
    screen_index(p)
    layout=snap.get('layout')
    if not isinstance(layout,dict) or not isinstance(layout.get('positions',{}),dict) or not isinstance(layout.get('primary',{}),dict):raise ValueError('Некорректная раскладка.')
    for pt in layout.get('positions',{}).values():
        if not isinstance(pt,dict) or not all(type(pt.get(a)) in (int,float) and math.isfinite(pt[a]) for a in ('x','y')):raise ValueError('Некорректная позиция.')
    if not isinstance(snap.get('notes'),dict) or not all(isinstance(v,str) for v in snap['notes'].values()):raise ValueError('Некорректные заметки.')
    if not isinstance(snap.get('comments'),list):raise ValueError('Некорректные замечания.')
    ids=set()
    for n in snap['comments']:
        if not isinstance(n,dict) or not all(isinstance(n.get(k),str) for k in ('id','screen_id','text','selector','label','file','sha256','screen_title')) or n['id'] in ids or n.get('status','open') not in ('open','review','done'):
            raise ValueError('Некорректное замечание.')
        if not all(type(n.get(k)) in (float,int) and 0<=n[k]<=1 for k in ('x','y')) or type(n.get('revision',0))!=int:raise ValueError('Некорректная метка.')
        ids.add(n['id'])

def backup_threads(db,board):
    """Only human conversation is part of a private backup. Never copy jobs or their input."""
    if not db.execute("SELECT 1 FROM sqlite_master WHERE name='team_feed'").fetchone():return []
    items=[]
    for raw, in db.execute("SELECT body FROM team_feed WHERE board=? AND kind='message' ORDER BY seq",(board,)):
        event=json.loads(raw)
        item={key:event[key] for key in ('id','name','at','text','thread','note','resolution') if key in event}
        a=event.get('anchor') or {}
        item['anchor']={key:a[key] for key in ('id','ids','label','title','selector','version','point') if key in a}
        items.append(item)
    return items

def restore_threads(db,board,items):
    """Restore plain messages in a fresh local project, without queueing or invoking assistants."""
    if not items:return
    from collaboration import validate_anchor
    from team_store import check_event,local,require,store_event,text
    require(isinstance(items,list),'Неверное обсуждение.')
    actor=local(db,'local-id')
    roots=set()
    for item in items:
        require(isinstance(item,dict) and set(item)<={'id','name','at','text','thread','note','resolution','anchor'},
                'Неверное обсуждение.')
        event=dict(item,kind='message',actor=actor)
        check_event(event)
        text(event['text'],16000)
        validate_anchor(event['anchor'])
        thread=text(event.get('thread',''),64,True)
        require(not thread or thread in roots,'Неверное обсуждение.')
        if 'resolution' in event:
            require(thread and event['resolution'] in ('open','closed'),'Неизвестный статус обсуждения.')
        if 'note' in event:text(event['note'],64)
        if not thread:roots.add(event['id'])
        store_event(db,board,event)

def compact(archive):
    # Revisions usually share fonts, images, styles and unchanged HTML.
    blobs={}
    def intern(snap):
        pkg=snap['package'];refs={}
        for path,body in pkg['files'].items():
            digest=variants.digest(body);blobs[digest]=body;refs[path]=digest
        pkg['files']=refs
    intern(archive['project'])
    history=[]
    for entry in archive['versions']:
        # Keep older portable archives identical when no author was recorded.
        if not entry.get('author'):entry.pop('author',None)
        intern(entry['snapshot'])
        history.append(entry)
    archive.update(schema=2,blobs=blobs,versions=history)
    return archive

def unpack(archive):
    if not isinstance(archive,dict) or archive.get('format')!=FORMAT or archive.get('schema') not in (1,2):raise ValueError('Неподдерживаемый формат проекта Атласа.')
    if not isinstance(archive.get('versions'),list) or not isinstance(archive.get('project'),dict):raise ValueError('Повреждён файл проекта.')
    if archive['schema']==2:
        blobs=archive.get('blobs')
        if not isinstance(blobs,dict) or any(not isinstance(v,str) or variants.digest(v)!=k for k,v in blobs.items()):raise ValueError('Контрольная сумма ресурса не совпала.')
        for snap in [archive['project']]+[h['snapshot'] for h in archive['versions']]:
            refs=snap['package']['files']
            if not isinstance(refs,dict) or any(not isinstance(k,str) or k not in blobs for k in refs.values()):raise ValueError('В архиве отсутствуют ресурсы.')
            snap['package']['files']={path:blobs[key] for path,key in refs.items()}
    return archive

def without_history(note):
    current={k:v for k,v in note.items() if k not in ('anchor_version','decisions','proposal','reason')}
    if current.get('status')=='review':current['status']='open'
    return current

def restore(db,root,snap,history,title,*,shared=False):
    checked_snapshot(snap)
    if not isinstance(history,list):raise ValueError('Некорректная история.')
    ids=set()
    for v in history:
        if not isinstance(v,dict) or not all(isinstance(v.get(k),str) and v[k] for k in ('id','title','created','kind')) or v['id'] in ids:raise ValueError('Некорректная версия.')
        checked_snapshot(v['snapshot']);ids.add(v['id'])
    for entry in [snap]+[h['snapshot'] for h in history]:
        for n in entry['comments']:
            refs=[n.get('anchor_version')]
            for proposal in [n.get('proposal')]+list(n.get('decisions',[])):
                if proposal:
                    if not isinstance(proposal,dict):raise ValueError('Некорректное решение.')
                    refs.append(proposal.get('version_id'))
            if any(ref and ref not in ids for ref in refs):
                if not shared:raise ValueError('В архиве отсутствует версия, на которую ссылается замечание.')
                # Older rooms could contain comments with links to the owner's unshared history.
                sanitized=without_history(n)
                n.clear();n.update(sanitized)
    existing=set()
    for key,body in db.execute("SELECT k,body FROM records WHERE space='items'"):
        mark=variants.record(db,'library-meta',key) or {}
        if not mark.get('purged'):existing.add(mark.get('title') or json.loads(body)['title'])
    catalog_file=root/'library-data.js'
    if catalog_file.is_file():
        for r in json.loads(catalog_file.read_text().split('=',1)[1].strip().rstrip(';')):
            mark=variants.record(db,'library-meta',r['id']) or {}
            if not mark.get('purged'):existing.add(mark.get('title') or r['title'])
    base=title;i=1
    while title in existing:i+=1;title=f'{base} ({i})'
    bid=str(uuid4());p={**snap['package'],'key':bid,'name':title,'demo':False,'view':snap['layout']}
    variants.write(db,'items',bid,{'id':bid,'title':title,'package':p,'time':int(time.time()*1000),'count':len(p['screens']),'kind':'board'})
    lk='atlas-library-view:/index.html:'+bid+':view:'+bid
    variants.write(db,'layouts',lk,snap['layout'])
    for n in snap['comments']:
        db.execute('INSERT INTO review_comments(board,body) VALUES(?,?)',(bid,packed({**n,'board_id':bid})))
    for sid,text in snap['notes'].items():
        variants.write(db,'notes',packed([bid,sid]).decode(),{'writer':'import','seq':1,'text':text})
    for v in history:
        insert_version(db,bid,v['id'],v['title'],v['kind'],v['created'],v['snapshot'],v.get('author',''))
    return {'id':bid,'title':title,'path':'/index.html?item='+bid}
def command(db,root,obj):
    action=obj.get('action')
    if action=='import':
        bundle=unpack(obj.get('archive',{}))
        return restore(db,root,bundle['project'],bundle['versions'],bundle['project']['title'])
    board=reviews.text(obj,'board_id',4096);path=reviews.text(obj,'path',4096)
    if action=='list':return versions(db,board)
    if action=='version':return version(db,board,reviews.text(obj,'version_id',128))
    snap=current(db,root,board,path)
    if action=='current':return snap
    if action=='save':return {'id':save_version(db,board,reviews.text(obj,'title',160),'named',snap)}
    if action=='diff':return diff(version(db,board,obj['version_id']),snap)
    history=versions(db,board)
    if action=='restore':
        v=next((v for v in history if v['id']==obj.get('version_id')),None)
        if not v:raise ValueError('Версия не найдена.')
        past=version(db,board,v['id']);history=[h for h in history if h['created']<=v['created']]
        return restore(db,root,past,[{**h,'snapshot':version(db,board,h['id'])} for h in history],past['title']+' · '+v['title'],shared=board.startswith('shared-'))
    if action=='export':return compact({'format':FORMAT,'project':snap,'versions':({**v,'snapshot':version(db,board,v['id'])} for v in history)})
    raise ValueError('Неизвестная команда проекта.')
