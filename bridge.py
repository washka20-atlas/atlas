#!/usr/bin/env python3
"""File bridge for Atlas. No runtime dependencies, TCP listeners or cloud services."""
import argparse
import base64
import contextlib
import fcntl
import json
import mimetypes
import os
import re
import sys
import tempfile
import uuid
from html.parser import HTMLParser
from pathlib import Path

HERE = Path(__file__).resolve().parent
EXT = {'.html','.htm','.js','.mjs','.css','.png','.jpg','.jpeg','.gif','.webp','.svg','.avif','.ico','.woff','.woff2','.otf','.ttf'}
MARK = '<script id="seed" type="application/json">'
def atomic(path, content):
    path.parent.mkdir(parents=True, exist_ok=True)
    fd, filename = tempfile.mkstemp(dir=path.parent, prefix='.atlas-')
    try:
        with os.fdopen(fd, 'w', encoding='utf-8') as stream:
            stream.write(content)
            stream.flush()
            os.fsync(stream.fileno())
        os.replace(filename, path)
    finally:
        if os.path.exists(filename):
            os.unlink(filename)
def dump(path, obj):
    atomic(path, json.dumps(obj, ensure_ascii=False, indent=2)+'\n')
def read(path):
    return json.loads(path.read_text(encoding='utf-8'))
def safe(root, rel):
    if not isinstance(rel,str) or not rel or Path(rel).is_absolute() or '..' in Path(rel).parts or '\\' in rel:
        raise ValueError(f'Некорректный путь: {rel}')
    path=root.joinpath(rel)
    if path.resolve()!=path:
        raise ValueError(f'Ссылки за пределы пакета не поддерживаются: {rel}')
    return path
class Snapshot(HTMLParser):
    def __init__(self, source):
        super().__init__()
        self.targets=[]
        self.meta={}
        self.title=''
        self.in_title=False
        self.feed(source)
    def handle_starttag(self,tag,attrs):
        attrs=dict(attrs)
        if 'data-proto-goto' in attrs:
            self.targets.append((attrs['data-proto-goto'] or '').strip())
        if tag=='meta' and (attrs.get('name') or '').startswith('artifact-'):
            self.meta[attrs['name'][9:]]=attrs.get('content') or ''
        if tag=='title':
            self.in_title=True
    def handle_endtag(self,tag):
        if tag=='title': self.in_title=False
    def handle_data(self,value):
        if self.in_title:self.title+=value

def screens(root, manifest):
    entries=list(manifest['screens'])
    known={item['file'] for item in entries}
    known.update(r['screen']['file'] for r in manifest.get('removedScreens',[]))
    for path in sorted((root/'incoming').glob('*')):
        rel=path.relative_to(root).as_posix()
        if path.suffix.lower() in {'.html','.htm'} and rel not in known:
            entries.append({'file':rel})
    out=[]
    for item in entries:
        path=safe(root,item['file'])
        doc=Snapshot(path.read_text(encoding='utf-8-sig'))
        meta={**doc.meta,**item}
        sid=str(meta.get('id') or path.stem).strip()
        out.append({**meta,'id':sid,'title':meta.get('title') or doc.title or sid,'targets':doc.targets})
    return out

def issues(root,manifest,rows):
    errors=[]
    ids=set()
    for s in rows:
        if not s['id'] or s['id'] in ids:errors.append('Пустой или повторный ID: '+s['id'])
        ids.add(s['id'])
    for s in rows:
        errors.extend(s['id']+' → '+t for t in s['targets'] if t not in ids)
    for css in list(manifest.get('css',[]))+list(manifest.get('kits',{}).values())+list(manifest.get('themes',{}).values()):
        if not safe(root,css).is_file():errors.append('Нет CSS: '+css)
    return errors

def bundle(root,manifest,rows):
    files={}
    for path in sorted(root.rglob('*')):
        rel=path.relative_to(root)
        if any(part.startswith('.') or part=='node_modules' for part in rel.parts):continue
        if not path.is_file() or path.suffix.lower() not in EXT:continue
        safe(root,rel.as_posix())
        if path.suffix.lower() in {'.html','.htm','.js','.mjs','.css'}: value=path.read_text(encoding='utf-8-sig')
        else:
            mime=mimetypes.guess_type(path.name)[0] or 'application/octet-stream'
            value='data:'+mime+';base64,'+base64.b64encode(path.read_bytes()).decode('ascii')
        files[rel.as_posix()]=value
    viewfile=root/'canvas-view.json'
    return {**manifest,'schema':1,'key':str(uuid.uuid4()),'files':files,'screens':[{k:v for k,v in row.items() if k!='targets'} for row in rows],'view':read(viewfile) if viewfile.exists() else {}}
def pack(package,destination,*,before_write=None):
    template=(HERE/'index.html').read_text(encoding='utf-8')
    start=template.index(MARK)+len(MARK)
    end=template.index('</script>', start)
    example=destination==HERE/'examples'/'live.html'
    if example and destination.is_file():
        from catalog import SEED
        previous=SEED.search(destination.read_text(encoding='utf-8'))
        if previous:package={**package,'key':json.loads(previous[1])['key']}
    # The viewer opens the shared layout without private navigation or live sessions.
    package={**package,'view':{k:v for k,v in (package.get('view') or {}).items() if k in ('positions','primary','theme','kit','showLinks')}}
    if package.get('removedScreens'):
        package=dict(package)
        visible={s['file'] for s in package['screens']}
        excluded={r['screen']['file'] for r in package.pop('removedScreens')}-visible
        package['files']={k:v for k,v in package['files'].items() if k not in excluded}
    seed=json.dumps(package,ensure_ascii=False,separators=(',',':')).replace('<','\\u003c')
    document=template[:start]+seed+template[end:]
    if example or destination.is_relative_to(HERE/'exports'):
        href=os.path.relpath(HERE/'library.html',destination.parent)
        document=document.replace('id="libraryHome" data-library="library.html"',f'id="libraryHome" data-library="{href}"',1)
    else:
        document=re.sub(r'<button id="libraryHome"[^>]*>Библиотека</button>','',document,count=1)
    if before_write:before_write()
    atomic(destination,document)
    if destination.is_relative_to(HERE/'exports'):
        from catalog import refresh
        refresh(HERE)

def execute(args):
    root=args.project.expanduser().resolve()
    cfg=root/'screens.json'
    if args.cmd=='browser':
        from desktop_link import browser_url
        return browser_url()
    if args.cmd=='init':
        root.mkdir(parents=True,exist_ok=True)
        with cfg.open('x',encoding='utf-8') as f:json.dump({'name':args.name,'screens':[]},f,ensure_ascii=False,indent=2)
        return {'project':str(root)}
    manifest=read(cfg)
    if isinstance(manifest,list):manifest={'name':root.name,'screens':manifest}
    rows=screens(root,manifest)
    if args.cmd=='add':
        path=args.html.expanduser().resolve(strict=True)
        if path.suffix.lower() not in ('.html','.htm'):raise ValueError('Нужен HTML-файл')
        text=path.read_text(encoding='utf-8-sig')
        doc=Snapshot(text)
        sid=args.id or doc.meta.get('id') or path.stem
        if not re.fullmatch(r'[\w.-]+',sid) or sid in {'.','..'}:raise ValueError('Нужен ID из букв, цифр, точки, дефиса или подчёркивания')
        if any(s['id']==sid for s in rows) or any(r['screen']['id']==sid for r in manifest.get('removedScreens',[])):raise ValueError('ID уже существует. Отредактируйте зарегистрированный файл.')
        rel=path.relative_to(root).as_posix() if root in path.parents else 'screens/'+sid+path.suffix.lower()
        destination=safe(root,rel)
        if destination!=path:
            if destination.exists():raise ValueError('Файл назначения уже существует')
            atomic(destination,text)
        entry={'id':sid,'file':rel,'title':args.title or doc.meta.get('title') or doc.title or sid,'flow':args.flow or doc.meta.get('flow') or 'Без сценария','section':args.section or doc.meta.get('section') or ''}
        page=args.page or doc.meta.get('page')
        if page:entry['page']=page
        manifest['screens'].append(entry);dump(cfg,manifest);return entry
    if args.cmd=='list':return [{k:v for k,v in s.items() if k!='targets'} for s in rows]
    if args.cmd=='links':return [{'from':s['id'],'to':t} for s in rows for t in s['targets']]
    if args.cmd=='status':
        path=root/'canvas-view.json';return {'project':str(root),'screens':len(rows),'view':read(path) if path.exists() else None}
    if args.cmd in ('focus','play','fit'):
        if args.cmd!='fit' and not any(s['id']==args.id for s in rows):raise ValueError('Неизвестный экран: '+args.id)
        command={'action':args.cmd,'id':getattr(args,'id',None),'nonce':str(uuid.uuid4())}
        dump(root/'canvas-command.json',command);return command
    errors=issues(root,manifest,rows)
    if args.cmd=='check':
        print(json.dumps({'screens':len(rows),'links':sum(len(s['targets']) for s in rows),'errors':errors},ensure_ascii=False));return 1 if errors else 0
    if errors:raise ValueError('Невозможно упаковать доску: '+', '.join(errors))
    dest=args.output.expanduser().resolve()
    if root in dest.parents:raise ValueError('Экспортируйте HTML за пределы папки исходных экранов')
    pack(bundle(root,manifest,rows),dest)
    return {'output':str(dest),'screens':len(rows)}
def main():
    parser=argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--project',type=Path,default=HERE/'workspace')
    sub=parser.add_subparsers(dest='cmd',required=True)
    sub.add_parser('browser')
    sub.add_parser('init').add_argument('--name',default='Мои экраны')
    add=sub.add_parser('add');add.add_argument('html',type=Path)
    for flag in ('id','title','flow','section','page'):add.add_argument('--'+flag)
    for name in ('check','list','links','status','fit'):sub.add_parser(name)
    for name in ('focus','play'):sub.add_parser(name).add_argument('id')
    sub.add_parser('pack').add_argument('output',type=Path)
    args=parser.parse_args()
    with contextlib.ExitStack() as stack:
        if args.cmd=='add':
            lock=stack.enter_context((args.project/'.atlas.lock').open('a'))
            fcntl.flock(lock,fcntl.LOCK_EX)
        result=execute(args)
    if isinstance(result,int):return result
    print(json.dumps(result,ensure_ascii=False,indent=2));return 0
if __name__=='__main__':
    try:sys.exit(main())
    except (OSError,ValueError,TypeError,KeyError) as err:
        print(str(err),file=sys.stderr);sys.exit(1)

