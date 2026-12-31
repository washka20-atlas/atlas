"""Metadata and selected static screens for the local library. Never read a path outside the package."""
from html.parser import HTMLParser
from collections.abc import Mapping
import codecs
import msgspec
from pathlib import PurePosixPath
import re
from urllib.parse import unquote

SCREEN_FIELDS=('id','file','title','width','height','page','flow','section','variantOf','plugin','original')
COVER_LIMIT=3
SEARCH_LIMIT=8
LARGE_RECORD=1 << 20
CSS_REFS=re.compile(r"""@import\s+(?:url\(\s*)?["']([^"']+)["']|url\(\s*["']?([^"')]+)""",re.I)


def relative(source,ref):
    if not ref or re.match(r'^(?:[a-z][\w+.-]*:|//|#)',ref,re.I):return ''
    parts=[] if ref.startswith('/') else source.split('/')[:-1]
    for part in unquote(re.split('[?#]',ref,maxsplit=1)[0]).split('/'):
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


def validate_blob(blob):
    # Raw validates structure without decoding every string. Check UTF-8 before any bytes go on the wire.
    msgspec.json.decode(blob.read(),type=msgspec.Raw)
    blob.seek(0)
    decoder=codecs.getincrementaldecoder('utf-8')()
    while block:=blob.read(256 << 10):
        if b'\0' in block:raise ValueError('Некорректный JSON.')
        decoder.decode(block)
    decoder.decode(b'',final=True)


class _Header(msgspec.Struct):
    kind: object = None
    title: object = None
    time: object = None


class _Package(msgspec.Struct):
    screens: list
    files: dict[str, msgspec.Raw]
    key: object = None
    name: object = None
    css: object = None
    themes: object = None
    kits: object = None
    view: object = None


class _Item(_Header, kw_only=True):
    package: _Package


class _Files(Mapping):
    """Keep offsets into one UTF-8 snapshot, never a decoded copy of every HTML file."""
    def __init__(self,entries):
        self.entries=entries

    def __iter__(self):
        return iter(self.entries)

    def __len__(self):
        return len(self.entries)

    def __contains__(self,path):
        return path in self.entries

    def __getitem__(self,path):
        return msgspec.json.decode(self.entries[path],type=str)


def read_record(db,rowid,kind):
    with db.blobopen('records','body',rowid,readonly=True) as blob:
        return msgspec.json.decode(blob.read(),type=kind)


def item_header(db,rowid):
    header=read_record(db,rowid,_Header)
    return header.kind,header.title


def package_view(pkg):
    return dict(screens=pkg.screens,files=_Files(pkg.files),css=pkg.css or [],
                themes=pkg.themes or {},kits=pkg.kits or {},view=pkg.view or {},
                key=pkg.key,name=pkg.name)


def read_package(db,rowid,draft=False):
    pkg=read_record(db,rowid,_Package) if draft else read_record(db,rowid,_Item).package
    return package_view(pkg)


def visual_package(db,rowid):
    row=db.execute("SELECT space FROM records WHERE rowid=? AND length(body)>=?",(rowid,LARGE_RECORD)).fetchone()
    return read_package(db,rowid,row[0]=='drafts') if row else None


def library_index(db):
    rows=db.execute("""SELECT i.rowid,i.k,i.rev,d.rowid,d.k,d.rev
        FROM records i LEFT JOIN records d ON i.space='items' AND d.space='drafts'
        AND d.k='atlas-library-view:/index.html:'||i.k||':draft'
        WHERE i.space IN ('items','team-items')""")
    result=[]
    for rowid,key,rev,draft_id,draft,draft_rev in rows:
        meta=read_record(db,rowid,_Header if draft_id is not None else _Item)
        pkg=read_package(db,draft_id,True) if draft_id is not None else package_view(meta.package)
        kind='board' if draft_id is not None and len(pkg['screens'])!=1 else meta.kind
        screens=screen_rows(pkg['screens'],lambda paths: selected_files(pkg,paths))
        item=dict(id=key,kind=kind,title=meta.title,time=meta.time,count=len(screens),rev=rev,
                  preview=dict(screens=screens))
        if draft_id is not None:item.update(draftKey=draft,draftRev=draft_rev)
        result.append(item)
        del meta,pkg
    return result


def selected_files(pkg,paths):
    files=pkg['files']
    return ((p,files[p]) for p in paths if p in files)


def library_view(db,space,key,query):
    view=query['view'][0]
    if view=='index' and space=='items' and not key:return library_index(db)
    if view=='index' and space=='drafts' and not key:
        return [r[0] for r in db.execute("""SELECT k FROM records WHERE space='drafts'
            AND k GLOB 'atlas-library-view:/index.html:disk:*:draft'""")]
    if not key:raise ValueError('Выберите проект.')
    row=db.execute('SELECT rev,rowid FROM records WHERE space=? AND k=?',(space,key)).fetchone()
    if not row:
        if view=='index':return dict(rev=0,value=None)
        raise ValueError('Проект не найден.')
    pkg=read_package(db,row[1],space=='drafts')
    def load(paths):
        return selected_files(pkg,paths)
    if view=='index' and space=='drafts':
        return dict(rev=row[0],value=dict(key=pkg.get('key'),name=pkg.get('name'),screens=screen_rows(pkg['screens'],load)))
    ids=query.get('screen',[])
    if view=='preview' and 1<=len(ids)<=COVER_LIMIT:
        return preview_package(pkg,ids)
    if view=='search' and 1<=len(ids)<=SEARCH_LIMIT:
        term=query['q'][0].casefold()
        screens=screen_rows(pkg['screens'],load)
        paths={s['file'] for s in screens if s['id'] in ids}
        return {p:html for p,html in load(paths) if term in html.casefold()}
    raise ValueError('Некорректная выборка библиотеки.')
