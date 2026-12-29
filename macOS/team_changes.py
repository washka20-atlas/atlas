"""Per-screen changes and replay. The camera, secrets and active prototype are never shared."""
import copy
import json
import math
import re
from pathlib import PurePosixPath

import projects
import variants
from team_store import (PREFIX, board_url, by_event, digest, layout_key, local, may_edit,
                        now, packed, remember_version, require, room,
                        save_local, save_package, screen_anchor, store_event, text, uid)

FIELDS = ('name','pages','themes','kits','css')
RESOLVABLE = ('positions','primary','fields','notes')
STALE = 'Конфликт устарел. Обновите проект.'
INVALID = 'Некорректное решение конфликта.'


def path_for(board, path=''):
    if board.startswith('disk:'):
        return '/'+board[5:]
    if board=='board:atlas-desktop-workspace':
        return '/index.html?workspace=1'
    if path and not board.startswith(PREFIX) and not board.startswith('board:'):
        return path
    return board_url(board)


def snapshot(db, root, board, path=''):
    return projects.current(db, root, board, path_for(board,path))


def screen_states(pkg):
    return {key:{'screen':{**s,'id':key},'html':pkg['files'][s['file']]}
            for key,s in projects.screen_index(pkg).items()}


def delta(old,new,keys=None):
    changes={}
    for k in (keys if keys is not None else old.keys()|new.keys()):
        if old.get(k)!=new.get(k):
            changes[k]=[digest(old.get(k)),new.get(k)]
    return changes


def patch(old,new):
    a=screen_states(old)
    b=screen_states(new)
    files={i['screen']['file'] for i in [*a.values(),*b.values()]}
    resources={k for k in (old['files'].keys()|new['files'].keys())-files if not k.lower().endswith(('.htm','.html'))}
    assets=delta(old['files'],new['files'],resources) if resources else {}
    return {'screens':delta(a,b),'assets':assets,'fields':delta(old,new,FIELDS),
            'order':list(b) if list(a)!=list(b) else []}


def revision_key(board,section,key):
    return 'edit:'+board+':'+digest([section,key])


def enqueue(store,db,board,event,section,keys):
    # A fresh edit ID distinguishes undo followed by the same value from a replay.
    event['edit_id']=uid()
    for key in keys:
        slot=revision_key(board,section,key)
        pending=local(db,slot,{}).get('pending')
        if pending:event.setdefault('supersedes',{})[key]=pending
        save_local(db,slot,{'edit':event['edit_id']})
    store.queue(db,board,event)


def superseded(db,board,section,event):
    # A subsequent manual edit supersedes an offline choice about that exact pair.
    result=set()
    tags=event.get('supersedes',{})
    require(isinstance(tags,dict),INVALID)
    for key,pair in tags.items():
        require(isinstance(pair,str) and re.fullmatch('[a-f0-9]{64}',pair),INVALID)
        marker=local(db,revision_key(board,section,key),{})
        if pair in (marker.get('pending'),marker.get('resolved')):result.add(key)
    return result


def after_package(store,db,board,before,after,*,replacement=None,writer=None):
    if not board.startswith(PREFIX):
        return
    may_edit(db,board)
    require(before is not None and after.get('key')==board,'Неизвестный общий проект.')
    projects.checked_snapshot(dict(package=after,title=after.get('name'),layout={},notes={},comments=[]))
    updates=patch(before,after)
    if any(updates.values()):
        event={'kind':'replace' if replacement else 'patch','changes':updates}
        if replacement:
            event['replacement']=replacement
            event['source_version']=projects.visual_key(before,projects.screen_index(before)[replacement])
            if writer:event['writer']=writer
        enqueue(store,db,board,event,'fields',updates['fields'])


def split_conflict(items,files,key,left,right,*,keep_local=False):
    winner,other=(left,right) if keep_local else sorted((left,right),key=digest)
    name=key+'-conflict-'+digest(other)[:12]
    base=PurePosixPath(other['screen']['file'])
    new_path=str(base.with_name(base.stem+'-'+digest(other)[:12]+base.suffix))
    require(new_path not in files or files[new_path]==other['html'],'Конфликт имён ресурсов.')
    items[key]=winner
    items[name]={'html':other['html'],'screen':{**other['screen'],'id':name,'file':new_path,
        'variantOf':key,'title':str(other['screen'].get('title') or key)+' · Параллельная версия'}}
    return name


def merge_map(db,board,dest,changes,conflicts,section,replaced=()):
    for key,(old,value) in changes.items():
        prev=dest.get(key)
        if section in RESOLVABLE and key not in replaced and digest(prev)==old:
            marker=local(db,revision_key(board,section,key),{})
            if marker.get('pending'):
                # The displayed provisional value can be the first of several offline edits.
                prior=issue_for(by_event(db,board,marker['event']),section,key)
                if prior['theirs']==prev:prev=prior['ours']
        if digest(prev)!=old and prev!=value and key not in replaced:
            conflicts.append({'section':section,'key':key,'ours':prev,'theirs':value})
            # Keep both candidates in the version history. Both devices display the same provisional choice.
            if digest(prev)<digest(value):value=prev
        if value is None:dest.pop(key,None)
        else:dest[key]=value


def conflict(db,board,who,details,identifier=None):
    store_event(db,board,dict(kind='conflict',actor=who,name='Атлас',id=identifier or uid(),at=now(),
                              text='Совпали изменения. Сравните сохранённые версии.',details=details))


def target_revision(pkg,issue):
    section,key=issue['section'],issue['key']
    if section=='fields':return digest([section,key])
    rows=projects.screen_index(pkg)
    if key not in rows:return None
    ids={key}
    if section=='primary':
        ids.update(s for s in (issue['ours'],issue['theirs']) if s is not None)
        if any(s not in rows or projects.family(rows,s)!=key for s in ids):return None
    return digest([(s,rows[s],projects.visual_key(pkg,rows[s])) for s in sorted(ids)])


def track_incoming(db,board,actor,section,keys,current,revision,issues,version=None):
    if revision is not None:
        require(isinstance(revision,str) and re.fullmatch('[0-9a-f]{32}',revision),INVALID)
    identifier=uid()
    by_key={i['key']:i for i in issues if i['section']==section}
    pkg=variants.record(db,'items',board)['package'] if by_key else None
    for key in keys:
        slot=revision_key(board,section,key)
        state={'edit':revision}
        issue=by_key.get(key)
        if issue:
            previous=local(db,slot,{})
            own=previous.get('edit')
            if own and revision:
                # The two Macs see opposite sides and assign different local feed IDs.
                versions=sorted([(own,digest(issue['ours'])),(revision,digest(issue['theirs']))])
                state=dict(edit=own,event=identifier)
                issue.update(pair=digest([section,key,versions]),expected=digest(current.get(key)),
                             target=target_revision(pkg,issue))
                state['pending']=issue['pair']
            else:issue['stale']=True
        save_local(db,slot,state)
    if issues:
        details={'items':issues}
        if version:details['version']=version
        conflict(db,board,actor,details,identifier)
        return 'blocked'
    return 'applied'


def replacement_checkpoint(db,board,actor,event,current,prior):
    """Only locally verified revisions can later be restored from a peer's proposal."""
    from team_settings import invalidate_votes
    changes=event['changes']
    sid=text(event['replacement'],512)
    require(set(changes['screens'])=={sid} and not any(changes[k] for k in ('fields','order','assets')),INVALID)
    base,incoming=changes['screens'][sid]
    require(incoming and incoming['screen']['id']==sid and isinstance(incoming['html'],str),INVALID)
    source=text(event['source_version'],64)
    same_base=digest(current.get(sid))==base
    if same_base:
        require(sid in current and incoming['screen']==current[sid]['screen'],INVALID)
        variants.check_inplace(prior['package'],current[sid]['screen'])
        same_base=source==projects.visual_key(prior['package'],current[sid]['screen'])
    author=room(db,board)['peer_name'] or 'Коллега'
    if 'writer' in event:
        writer=text(event['writer'],32)
        row=db.execute("""SELECT label,request FROM team_jobs WHERE board=? AND id=? AND screen=?
                          AND task='variant' AND executor=? AND state IN ('running','cancelling') AND output=''""",
                       (board,writer,sid,actor)).fetchone()
        require(row,INVALID)
        author,rid=row
        question=by_event(db,board,rid)
        require(question.get('placement')=='inplace' and question['anchor']['version']==source
                and digest({'screen':incoming['screen'],'html':question['context']['screens'][0]['html']})==base,INVALID)
    # A cancellation request can cross a committed result in transit. Only the executor
    # confirms cancellation. A concurrent local edit still goes through split_conflict.
    invalidate_votes(db,board,sid)
    if not same_base:
        return dict(conflicted=True,author=author)
    vid=projects.save_version(db,board,'До изменения на месте','inplace',prior,author=author)
    return dict(checkpoint=vid,before=remember_version(db,board,prior))


def apply_patch(store,db,root,board,actor,event):
    changes=event['changes']
    revision=event.get('edit_id')
    replaced=superseded(db,board,'fields',event)
    replacement=event if event['kind']=='replace' else None
    prior=snapshot(db,root,board)
    pkg=copy.deepcopy(prior['package'])
    current=screen_states(pkg)
    files=pkg['files']
    conflicts=[]
    require(set(changes)=={'fields','screens','assets','order'} and
            set(changes['fields'])<=set(FIELDS),'Некорректная правка проекта.')
    require(isinstance(changes['order'],list) and all(isinstance(s,str) for s in changes['order']),
            'Неверный порядок экранов.')
    local_change={}
    if replacement:
        local_change=replacement_checkpoint(db,board,actor,replacement,current,prior)
        proposed_id=replacement['replacement']
        pair=[proposed_id]
    merge_map(db,board,pkg,changes['fields'],conflicts,'fields',replaced)
    merge_map(db,board,files,changes['assets'],conflicts,'assets')
    for key,(base,incoming) in changes['screens'].items():
        text(key,512)
        current_item=current.get(key)
        if incoming is not None:
            require(incoming['screen'].get('id')==key and isinstance(incoming['html'],str),'Неверный экран.')
        if incoming==current_item:
            continue
        stale_assets=local_change.get('conflicted') and digest(current_item)==base
        if stale_assets or digest(current_item)!=base:
            if current_item and incoming:
                other=split_conflict(current,files,key,current_item,incoming,keep_local=stale_assets)
                if stale_assets:
                    # Only this peer can see that the stylesheet changed concurrently. The writer
                    # has already committed the new HTML. Reconcile just this pair, using its base.
                    pair_changes={key:[digest(incoming),current[key]],other:[digest(None),current[other]]}
                    correction=dict(fields={},assets={},order=[],screens=pair_changes)
                    enqueue(store,db,board,dict(kind='patch',changes=correction,split=[key,other]),'fields',())
                if replacement:
                    proposed_id=key if current[key]==incoming else other
                    pair=[other if proposed_id==key else key,proposed_id]
                conflicts.append(dict(section='screens',key=key,other=other))
            else:
                conflicts.append(dict(section='removed',key=key))
                if incoming:current[key]=incoming
            continue
        if incoming is None:current.pop(key,None)
        else:current[key]=incoming
    if 'split' in event:
        split=event['split']
        require(not replacement and isinstance(split,list) and len(split)==2 and
                all(isinstance(sid,str) for sid in split) and set(split)==set(changes['screens']),INVALID)
        key,other=split
        require(key!=other and key in current and other in current and
                current[other]['screen'].get('variantOf')==key,INVALID)
        conflicts.append(dict(section='screens',key=key,other=other))
    ids=changes['order'] or list(current)
    ordered=list(dict.fromkeys([s for s in ids if s in current]+sorted(set(current)-set(ids))))
    pkg['screens']=[current[i]['screen'] for i in ordered]
    taken={}
    for i in ordered:
        s=current[i]
        file=s['screen']['file']
        if file in taken and taken[file]!=s['html']:
            raise ValueError('Несколько редакций претендуют на один файл.')
        files[file]=taken[file]=s['html']
    author=local_change.pop('author',None)
    vid=projects.save_version(db,board,'До объединения изменений','conflict',prior,author=author) if conflicts else None
    save_package(db,board,pkg)
    if replacement and 'writer' in replacement:
        a=screen_anchor(pkg,{'id':proposed_id,'ids':pair})
        a['snapshot']=remember_version(db,board,{**prior,'package':pkg})
        local_change['anchor']=a
        db.execute('UPDATE team_jobs SET output=? WHERE board=? AND id=?',
                   (json.dumps(local_change),board,replacement['writer']))
    return track_incoming(db,board,actor,'fields',changes['fields'],pkg,revision,conflicts,vid)


def layout_changed(store,db,board,before,after):
    for field in ('positions','primary'):
        changed=delta(before.get(field,{}),after.get(field,{}))
        if not changed:continue
        may_edit(db,board)
        if field=='primary':
            require(local(db,'rules:'+board,{}).get('accept','any')=='any',
                    'Для этого проекта нужно согласование. Используйте «Обсудить».')
        enqueue(store,db,board,dict(kind='layout',field=field,values=changed),field,changed)


def record_change(store,db,space,key,before,after):
    if space=='items' and key.startswith(PREFIX):
        before_pkg=before and before.get('package')
        after_package(store,db,key,before_pkg,after['package'])
    if space=='layouts' and key.startswith('atlas-library-view:/index.html:'+PREFIX):
        board=key.split(':view:')[-1]
        if key==layout_key(board):
            layout_changed(store,db,board,before or {},after)
    if space=='notes':
        board,sid=json.loads(key)
        if board.startswith(PREFIX):
            info=may_edit(db,board)
            if info['share_notes'] and (before or {}).get('text')!=after['text']:
                event=dict(kind='note',screen=sid,base=digest((before or {}).get('text')),text=after['text'])
                enqueue(store,db,board,event,'notes',[sid])
    if space=='library-meta' and key.startswith(PREFIX) and (before or {}).get('title')!=after.get('title'):
        store.queue(db,key,dict(kind='rename',title=text(after.get('title'),160)))


def apply_layout(db,board,actor,event):
    field=event['field']
    require(field in ('positions','primary'),'Неверное поле раскладки.')
    if field=='primary':
        if local(db,'rules:'+board,{}).get('accept','any')!='any':
            conflict(db,board,actor,dict(items=[dict(section='primary',key=key,theirs=value,blocked=True)
                                                 for key,(_,value) in event['values'].items()]))
            return 'blocked'
    updates=event['values']
    for sid,(_,v) in updates.items():
        text(sid,512)
        if v is None:continue
        if field=='positions':
            require(isinstance(v,dict) and set(v)=={'x','y'} and
                    all(type(i) in (float,int) and math.isfinite(i) for i in v.values()),'Неверные координаты.')
        else:text(v,512)
    key=layout_key(board)
    layout=variants.record(db,'layouts',key) or {}
    conflicts=[]
    merge_map(db,board,layout.setdefault(field,{}),updates,conflicts,field,superseded(db,board,field,event))
    variants.write(db,'layouts',key,layout)
    return track_incoming(db,board,actor,field,updates,layout[field],event.get('edit_id'),conflicts)


def receive_edit(store,db,root,board,actor,e):
    """Return a receipt state, or None for a non-edit event."""
    kind=e['kind']
    if kind in ('patch','replace'):
        require(('replacement' in e)==(kind=='replace'),INVALID)
        return apply_patch(store,db,root,board,actor,e)
    elif kind=='layout':
        return apply_layout(db,board,actor,e)
    elif kind=='note':
        info=room(db,board)
        require(info['share_notes'],'Обмен заметками выключен.')
        sid=text(e['screen'],512)
        k=packed([board,sid]).decode()
        old=variants.record(db,'notes',k) or {}
        body=e['text']
        require(isinstance(body,str) and len(body)<=2000000,'Некорректная заметка.')
        conflicts=[]
        if digest(old.get('text'))!=e['base'] and old.get('text')!=body and sid not in superseded(db,board,'notes',e):
            conflicts.append(dict(section='notes',key=sid,ours=old.get('text'),theirs=body))
        else:
            variants.write(db,'notes',k,dict(text=body,writer=actor,seq=old.get('seq',0)+1))
        return track_incoming(db,board,actor,'notes',[sid],{sid:old.get('text')},e.get('edit_id'),conflicts)
    elif kind=='rename':
        meta=variants.record(db,'library-meta',board) or {'id':board}
        variants.write(db,'library-meta',board,{**meta,'title':text(e['title'],160)})
    elif kind=='version':
        snap=e['snapshot']
        projects.checked_snapshot(snap)
        projects.save_version(db,board,text(e['title'],160),'named',snap,
                              author=room(db,board)['peer_name'] or 'Коллега')
    elif kind=='comment':
        snap=snapshot(db,root,board)
        note=e['note']
        projects.checked_snapshot({**snap,'comments':[note]})
        if not any(n.get('id')==note['id'] for n in snap['comments']):
            note=dict(note,board_id=board,status='open',revision=0)
            for name in ['proposal','decisions','anchor_version']:note.pop(name,None)
            note['anchor_version']=projects.save_version(db,board,'К замечанию','anchor',snap)
            db.execute('INSERT INTO review_comments(board,body) VALUES(?,?)',(board,packed(note)))
    else:return None
    return 'applied'


def issue_for(event,section,key):
    require(event.get('kind')=='conflict' and section in RESOLVABLE,INVALID)
    issue=next((i for i in event['details']['items'] if (i['section'],i['key'])==(section,key)),None)
    require(issue and 'ours' in issue and 'theirs' in issue and not issue.get('blocked'),INVALID)
    return issue


def current_issue(db,board,event,issue,package=None):
    slot=revision_key(board,issue['section'],issue['key'])
    if local(db,slot,{}).get('event')!=event['id'] or not issue.get('target'):return False
    if issue['section']=='primary' and db.execute("""SELECT 1 FROM team_feed
        WHERE board=? AND kind='rules' AND seq>(SELECT seq FROM team_feed WHERE board=? AND id=?) LIMIT 1""",
        (board,board,event['id'])).fetchone():return False
    package=package or variants.record(db,'items',board)['package']
    return issue['target']==target_revision(package,issue)


def conflict_status(db,board,events):
    info=room(db,board)
    can_choose=info and info['state']=='active' and info['role'] in ('owner','editor')
    package=None
    for event in events:
        if event['kind']!='conflict':continue
        for issue in event['details']['items']:
            section=issue['section']
            if section not in RESOLVABLE or issue.get('resolved'):continue
            if not can_choose or section=='primary' and local(db,'rules:'+board,{}).get('accept','any')!='any':
                issue['blocked']=True
            if not issue.get('blocked'):
                if package is None:package=variants.record(db,'items',board)['package']
                if not current_issue(db,board,event,issue,package):issue['stale']=True


def apply_choice(db,board,snap,issue,value,actor):
    section,key=issue['section'],issue['key']
    if section=='notes':
        require(isinstance(value,str) and len(value)<=2000000,'Некорректная заметка.')
        note=packed([board,key]).decode()
        old=variants.record(db,'notes',note) or {}
        variants.write(db,'notes',note,dict(text=value,writer=actor,seq=old.get('seq',0)+1))
        return
    fields=section=='fields'
    dest=snap['package'] if fields else snap['layout'].setdefault(section,{})
    if value is None:dest.pop(key,None)
    else:dest[key]=value
    if fields:
        require(key in FIELDS and 'name' in dest,INVALID)
        if key=='pages' and value is not None:
            require(isinstance(value,list) and all(text(s,160) for s in value),'Некорректный список страниц.')
        save_package(db,board,dest)
    else:
        projects.checked_snapshot(snap)
        variants.write(db,'layouts',layout_key(board),snap['layout'])


def apply_resolution(db,root,board,decision):
    section,key=decision['section'],text(decision['key'],512)
    require(section in RESOLVABLE,INVALID)
    info=may_edit(db,board)
    require(info and info['state']=='active','Нет права менять этот проект.')
    if section=='primary':
        require(local(db,'rules:'+board,{}).get('accept','any')=='any',
                'Для этого проекта нужно согласование. Используйте «Обсудить».')
    if section=='notes':require(info['share_notes'],'Обмен заметками выключен.')
    slot=revision_key(board,section,key)
    marker=local(db,slot,{})
    require(marker.get('event'),STALE)
    event=by_event(db,board,marker['event'])
    issue=issue_for(event,section,key)
    require(current_issue(db,board,event,issue) and issue['pair']==decision['pair']
            and issue['target']==decision['target'],STALE)
    side=next((s for s in ('ours','theirs') if digest(issue[s])==decision['selected']),None)
    require(side,INVALID)
    snap=snapshot(db,root,board)
    current=(snap['package'] if section=='fields' else snap['notes'] if section=='notes'
             else snap['layout'].get(section,{})).get(key)
    require(digest(current)==issue['expected'],STALE)
    actor=decision['actor']
    if issue.get('resolved'):
        require(issue['decider']!=actor,STALE)
        if issue['resolved']!=side:
            # Opposite concurrent choices form a new pair. Neither silently wins.
            fresh=dict(section=section,key=key,ours=current,theirs=issue[side])
            return track_incoming(db,board,actor,section,[key],{key:current},decision['id'],[fresh])
        return 'applied'
    version=projects.save_version(db,board,'До разрешения конфликта','conflict',snap)
    apply_choice(db,board,snap,issue,issue[side],actor)
    issue.update(resolved=side,decider=actor,version=version,expected=decision['selected'])
    db.execute('UPDATE team_feed SET body=? WHERE board=? AND id=?',(packed(event),board,event['id']))
    save_local(db,slot,{'edit':decision['id'],'event':event['id'],'resolved':issue['pair']})
    return 'applied'


def resolve(team,db,board,args):
    require(set(args)=={'action','board','id','key','section','field'} and args['field'] in ('ours','theirs'),INVALID)
    may_edit(db,board)
    event=by_event(db,board,text(args['id'],32))
    issue=issue_for(event,args['section'],text(args['key'],512))
    require(not issue.get('resolved'),'Этот конфликт уже разрешён.')
    require(current_issue(db,board,event,issue),STALE)
    decision=team.store.event(db,board,'decision',decision='resolve',text='Конфликт разрешён.',
                              section=issue['section'],key=issue['key'],pair=issue['pair'],
                              target=issue['target'],selected=digest(issue[args['field']]))
    apply_resolution(db,team.root,board,decision)
    return {'ok':True,'id':decision['id']}


def action_anchor(db,root,board,data,expected_sha256=None):
    if not data:return {}
    snap=snapshot(db,root,board)
    anchor=screen_anchor(snap['package'],data)
    if expected_sha256 is not None:
        pkg=snap['package']
        target=projects.screen_index(pkg)[anchor['id']]
        require(variants.digest(pkg['files'][target['file']])==expected_sha256,
                'Экран изменился, укажите элемент на актуальной версии.')
    anchor['snapshot']=remember_version(db,board,snap)
    return anchor


def select_primary(db,root,board,anchor,author=None):
    snap=snapshot(db,root,board)
    rows=projects.screen_index(snap['package'])
    sid=anchor['id']
    require(sid in rows and projects.visual_key(snap['package'],rows[sid])==anchor['version'],
            'Версия изменилась. Сначала сравните с актуальным вариантом.')
    parent=projects.family(rows,sid)
    key=variants.run(db,root,board,path_for(board),{'action':'package'})[1]
    layout=snap['layout']
    layout.setdefault('primary',{})[parent]=sid
    if board.startswith(PREFIX):save_local(db,revision_key(board,'primary',parent),{'edit':uid()})
    variants.write(db,'layouts',key,layout)
    projects.save_version(db,board,'Принято · '+str(rows[sid].get('title',sid))[:128],
                          'accepted',{**snap,'layout':layout},author=author)
