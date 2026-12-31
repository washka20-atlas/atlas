"""Source and variants of screens in the local Atlas library."""
import fcntl
import hashlib
import json
import time
from pathlib import Path
from urllib.parse import urlsplit, parse_qs, unquote

def digest(html):
    return hashlib.sha256(html.encode()).hexdigest()

def storage_space(space,key):
    # Older personal-library clients only know 'items' and must never mutate peer data.
    return 'team-items' if space=='items' and key.startswith('shared-') else space

def draft_owner(key,package_key):
    """Match the viewer's board identity, including a new edit of the disk seed."""
    suffix=':'+package_key+':draft'
    if key.startswith('atlas-v1:/') and key.endswith(suffix):
        path=unquote(key[len('atlas-v1:/'):-len(suffix)])
        if path in ('index.html','examples/live.html') or path.startswith(('artifacts/','exports/')):
            return 'disk:'+path
    if key.startswith('atlas-library-view:/index.html:') and key.endswith(':draft'):
        return key[len('atlas-library-view:/index.html:'):-len(':draft')]
    return 'board:'+package_key


def item_revision(db,board):
    row=db.execute('SELECT rowid,rev FROM records WHERE space=? AND k=?',
                   (storage_space('items',board),board)).fetchone()
    return tuple(row) if row else None

def record(db,space,key):
    space=storage_space(space,key)
    row=db.execute('SELECT body FROM records WHERE space=? AND k=?',(space,key)).fetchone()
    return json.loads(row[0]) if row else None

def write(db,space,key,value):
    space=storage_space(space,key)
    db.execute('INSERT INTO records(space,k,rev,body) VALUES(?,?,1,?) ON CONFLICT(space,k) DO UPDATE SET rev=rev+1,body=excluded.body',
               (space,key,json.dumps(value,ensure_ascii=False).encode()))

def check_inplace(pkg,src,html=None):
    path=src['file']
    if src.get('plugin') or src.get('original'):
        raise ValueError('У этого элемента есть отдельный оригинал. Откройте его в подходящем редакторе.')
    if (sum(s['file']==path for s in pkg['screens'])!=1 or
            any(r['screen']['file']==path for r in pkg.get('removedScreens',[]))):
        raise ValueError('Этот файл используется несколькими экранами. Создайте вариант рядом.')
    if html==pkg['files'][path]:raise ValueError('Изменений в HTML нет.')


def change(pkg,args,*,inplace=False):
    import bridge
    sid=args['screen_id']
    screens=pkg['screens'];files=pkg['files']
    def ident(screen):
        return screen.get('id') or bridge.Snapshot(files[screen['file']]).meta.get('id') or Path(screen['file']).stem
    ids={ident(s) for s in screens}
    ids.update(r['screen']['id'] for r in pkg.get('removedScreens',[]))
    src=next((s for s in screens if ident(s)==sid),None)
    if src is None:raise ValueError('Экран не найден.')
    path=Path(src['file']);old=files[src['file']]
    result={'screen':src,'id':sid,'sha256':digest(old)}
    if args['action']=='read':return {**result,'html':old}
    if args.get('expected_sha256')!=digest(old):raise ValueError('Экран изменился. Откройте свежую версию.')
    html=args.get('html',old)
    if not isinstance(html,str) or not html.strip():raise ValueError('Нужен HTML экрана.')
    if args['action']=='edit':
        if not inplace and not src.get('variantOf'):raise ValueError('Для редактирования выберите вариант экрана.')
        if inplace:
            check_inplace(pkg,src,html)
            src['id']=sid
            pkg['demo']=False
        files[str(path)]=html
        return {**result,'sha256':digest(html)}
    if args['action']!='create':raise ValueError('Неизвестное действие.')
    i=2
    while True:
        newid=f'{sid}-v{i}';file=str(path.with_name(f'{path.stem}-v{i}{path.suffix}'))
        if newid not in ids and file not in files:break
        i+=1
    title=src.get('title') or bridge.Snapshot(old).title or sid
    copy={**src,'id':newid,'file':file,'title':f'{title} · Вариант {i}','variantOf':sid}
    screens.insert(screens.index(src)+1,copy);files[file]=html
    pkg['demo']=False
    return {'screen':copy,'id':newid,'sha256':digest(html)}

def update_pages(manifest,rows,args):
    action=args['action'];old=args.get('from');page=args.get('page')
    if not isinstance(page,str) or not page.strip() or len(page)>160:
        raise ValueError('Введите название страницы до 160 символов.')
    page=page.strip()
    names=manifest.get('pages') or []
    if not isinstance(names,list) or not all(isinstance(p,str) and p.strip() for p in names):
        raise ValueError('Некорректный список страниц.')
    names=list(dict.fromkeys(p.strip() for p in names))
    default=names[0] if names else 'Страница 1'
    def page_of(row):
        return str(row.get('page') or '').strip() or default
    names.extend(p for p in map(page_of,rows) if p not in names)
    if not names:names.append(default)
    move=action=='move-screen'
    if old not in names or move and page not in names:
        raise ValueError('Список страниц изменился. Откройте меню заново.')
    if not move and page in names:raise ValueError('Страница с таким названием уже есть.')
    if action=='add-page':
        names.append(page)
    else:
        matches=[(i,r) for i,r in enumerate(rows) if page_of(r)==old and
                 (not move or (r['id']==args.get('screen_id') and r['file']==args.get('file')))]
        if move and len(matches)!=1:raise ValueError('Экран перемещён или удалён.')
        if not move:
            names[names.index(old)]=page
            for entry in manifest.get('removedScreens',[]):
                if page_of(entry['screen'])==old:entry['screen']['page']=page
        screens=manifest['screens']
        original_count=len(screens)
        for index,row in matches:
            if index<original_count:screens[index]['page']=page
            else:screens.append({'file':row['file'],'page':page})
    manifest['pages']=names
    return {'page':page}

def run(db,root,board,path,args,*,inplace=False,journal=None):
    import bridge,catalog
    if inplace and (board=='board:atlas-desktop-workspace' or args.get('action')!='edit'):
        raise ValueError('В рабочей папке можно создать только вариант рядом.')
    marker=record(db,'library-meta',board) or {}
    if marker.get('purged') or marker.get('trashed'):raise ValueError('Холст находится в корзине.')
    loc=urlsplit(path);query=parse_qs(loc.query)
    if loc.path=='/index.html' and query.get('workspace')==['1']:
        if board!='board:atlas-desktop-workspace':raise ValueError('Холст изменился.')
        work=root/'workspace'
        with (work/'.atlas.lock').open('a') as lock:
            fcntl.flock(lock,fcntl.LOCK_EX)
            manifest=bridge.read(work/'screens.json')
            if isinstance(manifest,list):manifest={'screens':manifest}
            pkg=bridge.bundle(work,manifest,bridge.screens(work,manifest))
            if args['action']=='package':
                seed=catalog.SEED.search((root/'index.html').read_text())
                pkg['key']='atlas-desktop-workspace'
                key='atlas-v1:/index.html:'+json.loads(seed[1])['key']+':view:'+pkg['key']
                return pkg,key
            if args['action'] in ('add-page','rename-page','move-screen'):
                result=update_pages(manifest,pkg['screens'],args)
                bridge.dump(work/'screens.json',manifest)
                return result
            if args['action'] in ('remove-screen','restore-screen'):
                sid=args['screen_id'];file=args['file'];rows=pkg['screens'];removed=manifest.setdefault('removedScreens',[])
                if args['action']=='remove-screen':
                    pos=next((i for i,s in enumerate(rows) if s['id']==sid and s['file']==file),None)
                    if pos is None:raise ValueError('Экран уже убран или изменён.')
                    screen={k:v for k,v in rows[pos].items() if k!='targets'}
                    if pos<len(manifest['screens']):manifest['screens'].pop(pos)
                    removed.append({'index':pos,'screen':screen})
                else:
                    entry=next((r for r in removed if r['screen']['id']==sid and r['screen']['file']==file),None)
                    if not entry or file not in pkg['files']:raise ValueError('Не найден удалённый экран или его файл.')
                    if any(s['id']==sid for s in rows):raise ValueError('Экран с таким ID уже есть на холсте.')
                    removed.remove(entry)
                    manifest['screens'].insert(min(entry['index'],len(manifest['screens'])),entry['screen'])
                bridge.dump(work/'screens.json',manifest)
                return {'id':sid}
            pending=journal and journal['result']
            if pending:
                screen=pending['screen']
                file=screen['file']
                if file in pkg['files'] and digest(pkg['files'][file])==pending['sha256']:
                    if any(s['file']==file and s.get('id')==screen['id'] for s in manifest['screens']):
                        return pending
                    if args['action']!='create' or any(s['file']==file or s.get('id')==screen['id']
                                                      for s in manifest['screens']):
                        raise ValueError('Вариант изменился. Проверьте рабочую папку.')
                    # The file landed before the manifest. Recompute the same variant under the lock.
                    pkg['screens']=[s for s in pkg['screens'] if s['file']!=file]
                    del pkg['files'][file]
            res=change(pkg,args)
            if pending and res!=pending:
                raise ValueError('Рабочая папка изменилась во время повтора.')
            if args['action']!='read':
                screen=res['screen'];file=screen['file'];dest=bridge.safe(work,file)
                landed=args['action']=='create' and dest.exists()
                if landed and not pending:raise ValueError('Файл варианта уже существует.')
                if journal and not pending:
                    # A filesystem write cannot roll back with SQLite. Preserve its intended ID and backup first.
                    db.execute('INSERT INTO legacy_file_intents VALUES (?,?,?)',
                               (journal['id'],journal['digest'],json.dumps(res)))
                    db.commit()
                if not landed:bridge.atomic(dest,pkg['files'][file])
                if args['action']=='create':
                    try:
                        entries=manifest['screens'];source=next(s for s in pkg['screens'] if s['id']==screen['variantOf'])
                        pos=next((i+1 for i,s in enumerate(entries) if s['file']==source['file']),len(entries))
                        entries.insert(pos,{k:v for k,v in screen.items() if k!='targets'});bridge.dump(work/'screens.json',manifest)
                    except Exception:
                        if not landed:dest.unlink()
                        raise
            return res
    item=query.get('item',[None])[0]
    if item and item!=board:raise ValueError('Выбран другой холст.')
    row=record(db,'items',item) if item else None
    if row:
        pkg=row['package'];space='items';key=item
        if not item.startswith('shared-'):
            draft_key='atlas-library-view:/index.html:'+item+':draft'
            draft=record(db,'drafts',draft_key)
            if draft:space,key,pkg='drafts',draft_key,draft
    else:
        rel=item.removeprefix('disk:') if item and item.startswith('disk:') else unquote(loc.path.lstrip('/'))
        if item and not item.startswith('disk:'):raise ValueError('Холст не найден.')
        if Path(rel).suffix.lower() not in ('.html','.htm') or not (rel in ('index.html','examples/live.html') or rel.startswith(('examples/screens/','artifacts/','exports/'))):raise ValueError('Неизвестный холст.')
        file=bridge.safe(root,rel);raw=file.read_text(encoding='utf-8-sig');seed=catalog.SEED.search(raw)
        base=json.loads(seed[1]) if seed else catalog.index_file(root,file)['package']
        key=('atlas-library-view:'+loc.path+':'+item if item else 'atlas-v1:'+loc.path+':'+base['key'])+':draft'
        space='drafts';pkg=record(db,space,key) or base
        actual=item or ('board:'+pkg['key'] if pkg['key']!=base['key'] else 'disk:'+rel)
        if board!=actual:raise ValueError('Выбран другой холст.')
    if args['action']=='package':
        layout_key=('atlas-library-view:'+loc.path+':'+item if item else key.removesuffix(':draft'))+':view:'+pkg['key']
        return pkg,layout_key
    res=change(pkg,args,inplace=inplace)
    if args['action']!='read':
        if space=='items':
            row.update(package=pkg,count=len(pkg['screens']),kind=row.get('kind','board') if inplace else 'board',time=int(time.time()*1000))
            write(db,space,key,row)
        else:
            write(db,space,key,pkg)
            if not row and board.startswith('board:'):
                write(db,'items',board,{'id':board,'kind':'board','title':pkg.get('name',board),'package':pkg,'count':len(pkg['screens']),'time':int(time.time()*1000)})
    return res
