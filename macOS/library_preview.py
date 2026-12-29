"""Metadata and selected static screens for the local library. Never read a path outside the package."""
from html.parser import HTMLParser
import json
from pathlib import PurePosixPath
import re
from urllib.parse import unquote

SCREEN_FIELDS=('id','file','title','width','height','page','flow','section','variantOf')
COVER_LIMIT=3
SEARCH_LIMIT=8
LARGE_RECORD=1 << 20
CSS_REFS=re.compile(r"""@import\s+(?:url\(\s*)?["']([^"']+)["']|url\(\s*["']?([^"')]+)""",re.I)


def relative(source,ref):
    if not ref or re.match(r'^(?:[a-z][\w+.-]*:|//|#)',ref,re.I):return ''
    parts=[] if ref.startswith('/') else source.split('/')[:-1]
    for part in unquote(re.split('[?#]',ref,1)[0]).split('/'):
        if part in ('','.'):continue
        if part=='..':
            if not parts:return ''
            parts.pop()
        else:parts.append(part)
    return '/'.join(parts)


class References(HTMLParser):
    def __init__(self,path,styles,assets):
        super().__init__()
        self.path=path
        self.styles=styles
        self.assets=assets
        self.in_style=False

    def css(self,text):
        for sheet,asset in CSS_REFS.findall(text):
            path=relative(self.path,(sheet or asset).strip())
            if path:(self.styles if sheet else self.assets).add(path)

    def handle_starttag(self,tag,attributes):
        if tag in ('script','iframe','object','embed','base','portal'):return
        attrs=dict(attributes)
        if tag=='style':self.in_style=True
        if attrs.get('style'):self.css(attrs['style'])
        for name in ('src','href','poster','xlink:href'):
            path=relative(self.path,attrs.get(name))
            if not path:continue
            if tag=='link' and 'stylesheet' in (attrs.get('rel') or '').lower().split():self.styles.add(path)
            else:self.assets.add(path)

    def handle_data(self,data):
        if self.in_style:self.css(data)

    def handle_endtag(self,tag):
        if tag=='style':self.in_style=False


def screen_id(value):
    if not value or type(value) not in (str,int,float):return ''
    return str(int(value) if type(value) is float and value.is_integer() else value).strip()


def screen_rows(screens,load):
    rows=[{k:s[k] for k in SCREEN_FIELDS if type(s.get(k)) in (str,int,float)} for s in screens]
    for row in rows:row['id']=screen_id(row.get('id'))
    missing={s['file']:s for s in rows if not s.get('id')}
    if missing:
        from bridge import Snapshot
        for path,html in load(missing):
            doc=Snapshot(html)
            item=missing[path]
            item['id']=screen_id(doc.meta.get('id')) or PurePosixPath(path).stem.strip()
            item['title']=item.get('title') or doc.title or item['id']
    return rows


def preview_package(pkg,ids,load=None):
    """Keep requested HTML and the resource closure used by the static renderer."""
    if load is None:
        def load(paths):
            return ((p,pkg['files'][p]) for p in paths if p in pkg['files'])
    index={s['id']:s for s in screen_rows(pkg['screens'],load)}
    if len(index)!=len(pkg['screens']) or '' in index:raise ValueError('Некорректный или повторяющийся ID экрана.')
    if not ids or any(not isinstance(sid,str) or sid not in index for sid in ids):
        raise ValueError('Экран больше не найден.')
    screens=[index[sid] for sid in ids]
    files=dict(load({s['file'] for s in screens}))
    documents={s['file'] for s in index.values()}
    css=[p for p in pkg['css'] if isinstance(p,str) and p not in documents] if isinstance(pkg.get('css'),list) else []
    styles,assets=set(css),set()
    result=dict(screens=screens,files=files,css=css,view={})
    view=pkg.get('view') if isinstance(pkg.get('view'),dict) else {}
    for name in ('theme','kit'):
        active=view.get(name)
        choices=pkg.get(name+'s')
        if not isinstance(active,str) or not isinstance(choices,dict):continue
        sheet=choices.get(active)
        if isinstance(sheet,str) and sheet and sheet not in documents:
            result['view'][name]=active
            result[name+'s']={active:sheet}
            styles.add(sheet)
    for path,html in files.items():
        parser=References(path,styles,assets)
        parser.feed(html)
        parser.close()
    while styles:
        pending=styles-files.keys()-documents
        styles.clear()
        for path,source in load(pending):
            files[path]=source
            References(path,styles,assets).css(source)
    files.update((p,v) for p,v in load(assets-files.keys()-documents) if v.startswith('data:'))
    return result


def file_reader(db,space,key):
    path='$.files' if space=='drafts' else '$.package.files'
    def read(paths):
        if not paths:return ()
        return db.execute("""SELECT f.key,f.value FROM records r,json_each(CAST(r.body AS TEXT),?) f
            WHERE r.space=? AND r.k=? AND f.key IN (SELECT value FROM json_each(?))""",
            (path,space,key,json.dumps(list(paths))))
    return read


def visual_package(db,rowid):
    """Keep JSON1 reads per file so a single emoji cannot widen the entire board."""
    row=db.execute("SELECT space FROM records WHERE rowid=? AND length(body)>=?",(rowid,LARGE_RECORD)).fetchone()
    if not row:return None
    base='$' if row[0]=='drafts' else '$.package'
    fields=('screens','css','themes','kits','view')
    paths=[base+'.'+field for field in fields]
    raw=db.execute("SELECT json_extract(CAST(body AS TEXT),?,?,?,?,?) FROM records WHERE rowid=?",
                   (*paths,rowid)).fetchone()[0]
    package={key:value for key,value in zip(fields,json.loads(raw)) if value is not None}
    files={}
    for key,value,kind in db.execute("""SELECT f.key,f.value,f.type FROM records r,json_each(CAST(r.body AS TEXT),?) f
                                   WHERE r.rowid=?""",(base+'.files',rowid)):
        if not isinstance(key,str) or kind!='text':return None
        files[key]=value
    return dict(package,files=files)


def library_index(db):
    rows=db.execute("""SELECT i.space,i.k,i.rev,json_extract(CAST(i.body AS TEXT),
        '$.kind','$.title','$.time','$.package.screens'),d.k,d.rev,json_extract(CAST(d.body AS TEXT),'$.screens')
        FROM records i LEFT JOIN records d ON i.space='items' AND d.space='drafts'
        AND d.k='atlas-library-view:/index.html:'||i.k||':draft'
        WHERE i.space IN ('items','team-items')""")
    result=[]
    for space,key,rev,raw,draft,draft_rev,stored in rows:
        kind,title,time,screens=json.loads(raw)
        if stored:
            screens=json.loads(stored)
            if len(screens)!=1:kind='board'
        load=file_reader(db,'drafts',draft) if stored else file_reader(db,space,key)
        item=dict(id=key,kind=kind,title=title,time=time,count=len(screens),rev=rev,
                  preview=dict(screens=screen_rows(screens,load)))
        if stored:item.update(draftKey=draft,draftRev=draft_rev)
        result.append(item)
    return result


def library_view(db,space,key,query):
    view=query['view'][0]
    if view=='index' and space=='items' and not key:return library_index(db)
    if view=='index' and space=='drafts' and not key:
        return [r[0] for r in db.execute("""SELECT k FROM records WHERE space='drafts'
            AND k GLOB 'atlas-library-view:/index.html:disk:*:draft'""")]
    if not key:raise ValueError('Выберите проект.')
    base='$' if space=='drafts' else '$.package'
    fields=('key','name','screens','css','themes','kits','view.theme','view.kit')
    paths=[base+'.'+field for field in fields]
    row=db.execute("""SELECT rev,json_extract(CAST(body AS TEXT),?,?,?,?,?,?,?,?)
                      FROM records WHERE space=? AND k=?""",(*paths,space,key)).fetchone()
    if not row:
        if view=='index':return dict(rev=0,value=None)
        raise ValueError('Проект не найден.')
    pkg=dict(zip(fields,json.loads(row[1])))
    load=file_reader(db,space,key)
    if view=='index' and space=='drafts':
        return dict(rev=row[0],value=dict(key=pkg['key'],name=pkg['name'],screens=screen_rows(pkg['screens'],load)))
    ids=query.get('screen',[])
    if view=='preview' and 1<=len(ids)<=COVER_LIMIT:
        pkg['view']=dict(theme=pkg['view.theme'],kit=pkg['view.kit'])
        return preview_package(pkg,ids,load)
    if view=='search' and 1<=len(ids)<=SEARCH_LIMIT:
        term=query['q'][0].casefold()
        screens=screen_rows(pkg['screens'],load)
        paths={s['file'] for s in screens if s['id'] in ids}
        return {p:html for p,html in load(paths) if term in html.casefold()}
    raise ValueError('Некорректная выборка библиотеки.')
