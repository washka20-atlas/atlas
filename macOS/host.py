#!/usr/bin/env python3
"""Loopback transport for the Atlas desktop window and local browsers."""
import backups, reviews, projects
import argparse
import hashlib
import json
import migration
import os
import re
import sqlite3
import sys
import shutil
import signal
import socketserver
import subprocess
import threading
import time
import uuid
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import parse_qs, unquote, urlencode, urlsplit
from library_preview import LARGE_RECORD, item_header, read_package, validate_blob, library_view

MAX_BODY = 64 * 1024 * 1024
STREAMED = object()
BLOCK = 256 << 10
MIME = {'.html':'text/html; charset=utf-8','.ttf':'font/ttf','.js':'text/javascript; charset=utf-8','.css':'text/css; charset=utf-8'}
class Problem(Exception):
    def __init__(self,status,reason): self.status,self.reason=status,reason


SERVICES={'discussions','tasks','assistants','backups','notifications','tools','lessons','diagnostics','team'}
HANDLERS={'canvas','library','artifacts'}
SECTIONS={'sections','projects','inbox','screens','boards'}


def checked_flags(flags, names):
    if names == HANDLERS and isinstance(flags,dict) and set(flags)==HANDLERS | SECTIONS:
        names=HANDLERS | SECTIONS
    if not isinstance(flags,dict) or set(flags)!=names or any(type(v)!=bool for v in flags.values()):
        raise Problem(503,'Не удалось проверить службы Атласа.')
    return flags


def packaged_core():
    return Path(os.environ.get('ATLAS_TRUSTED_CORE') or Path(sys.executable).with_name('atlas-core'))


def service_flags(server):
    if getattr(server,'canvas_core',None):
        return checked_flags(plugin_request(server,'services'),SERVICES)
    if not getattr(sys,'frozen',False) and os.environ.get('ATLAS_TESTING')=='1' and 'ATLAS_TEST_SERVICES' in os.environ:
        flags=json.loads(os.environ['ATLAS_TEST_SERVICES'])
        if not isinstance(flags,dict) or not flags.keys()<=SERVICES or any(type(v)!=bool for v in flags.values()):
            raise ValueError('Некорректные настройки тестового профиля.')
        return dict.fromkeys(SERVICES,True)|flags
    return {}


def plugin_request(server, action):
    try:
        result = subprocess.run([server.canvas_core, server.database, 'plugins'],
                                input=json.dumps({'action':action}).encode(),
                                capture_output=True, check=True, timeout=8)
        return json.loads(result.stdout)
    except (OSError, ValueError, subprocess.SubprocessError) as error:
        raise Problem(503,'Не удалось проверить плагины Атласа.') from error


def registry_stamp(server):
    stamps=[]
    for filename in ('Plugins.sqlite3','Plugins.test.sqlite3'):
        try:
            meta=(server.state/filename).stat()
            stamps.append((meta.st_ino,meta.st_mtime_ns,meta.st_size))
        except FileNotFoundError:stamps.append(None)
    return stamps


def plugin_version(server, name):
    # Browser windows piggyback on normal library reads. Recheck trust only when the registry changed.
    stamps=registry_stamp(server)
    cache=name+'_version'
    previous,version=getattr(server,cache,(None,''))
    if stamps!=previous:
        result=plugin_request(server,name+'Status')
        version=result['hash'] if result['enabled'] else 'disabled'
        setattr(server,cache,(stamps,version))
    return version


def canvas_unavailable():
    return """<!doctype html><html lang="ru"><meta charset="utf-8"><title>Canvas · Атлас</title>
    <style>:root{color-scheme:light dark}body{max-width:440px;margin:18vh auto;padding:24px;
    font:15px/1.5 system-ui}button,a{font:inherit;margin-right:15px}button{padding:6px 12px}</style>
    <h1>Холст недоступен</h1><p>Чтобы открыть эту доску, включите Canvas в меню «Плагины».
    Документ сохранён в библиотеке.</p><button id="open">Повторить</button>
    <a href="/library.html">В библиотеку</a><script>
    const bridge=window.webkit?.messageHandlers?.atlasCanvas,button=document.getElementById('open');
    if(bridge)button.textContent='Подключить Canvas…';
    button.onclick=()=>bridge?bridge.postMessage('enable'):location.reload();
    </script></html>""".encode()


def library_unavailable():
    return """<!doctype html><html lang="ru"><meta charset="utf-8"><title>Библиотека · Атлас</title>
    <style>:root{color-scheme:light dark}body{max-width:440px;margin:18vh auto;padding:24px;
    font:15px/1.5 system-ui}button{font:inherit;margin-right:12px;padding:6px 12px}</style>
    <h1>Библиотека отключена</h1><p>Чтобы увидеть проекты, включите «Библиотеку» в меню «Плагины».
    Прямые ссылки на документы по-прежнему работают.</p>
    <button id="open">Повторить</button><button id="file" hidden>Открыть файл…</button>
    <script src="/atlas-host.js"></script><script src="/ui/navigation.js"></script>
    <script src="/ui/library-host.js"></script></html>""".encode()


def artifact_unavailable():
    return """<!doctype html><html lang="ru"><meta charset="utf-8"><title>Артефакты · Атлас</title>
    <style>:root{color-scheme:light dark}body{max-width:440px;margin:18vh auto;padding:24px;
    font:15px/1.5 system-ui}button{font:inherit;margin-right:12px;padding:6px 12px}</style>
    <h1>Артефакты отключены</h1><p>Для просмотра HTML включите «Артефакты» в меню «Плагины».</p>
    <button id="open" onclick="location.reload()">Повторить</button>
    <a href="/library.html">В библиотеку</a></html>""".encode()


def resume_canvas(server):
    # Never follow a saved URL. Rebuild a local link from an active personal board ID.
    fallback='/index.html?workspace=1'
    with server.team.store.db(False) as db:
        recent=db.execute("SELECT body FROM records WHERE space='preferences' AND k='recent'").fetchone()
        if not recent:return fallback
        key=json.loads(recent[0]).get('id')
        if (not isinstance(key,str) or not key or len(key)>4096 or
                key.startswith(('disk:', 'shared-')) or key=='board:atlas-desktop-workspace'):
            return fallback
        row=db.execute("""SELECT i.rowid,m.body FROM records i
            LEFT JOIN records m ON m.space='library-meta' AND m.k=i.k
            WHERE i.space='items' AND i.k=?""",(key,)).fetchone()
        if not row:return fallback
        meta=json.loads(row[1]) if row[1] else {}
        if meta.get('trashed') or meta.get('purged') or item_header(db,row[0])[0]!='board':
            return fallback
        return '/index.html?'+urlencode({'item':key})


def standalone_artifact(server, item):
    if not item or item.startswith('shared-'):return False
    with server.team.store.db(False) as db:
        if item.startswith('disk:'):
            draft=db.execute("""SELECT json_array_length(CAST(body AS TEXT),'$.screens')
                FROM records WHERE space='drafts' AND k=?""",('atlas-library-view:/index.html:'+item+':draft',)).fetchone()
            if draft and draft[0]!=1:return False
            catalog=server.catalog_path.read_text().removeprefix('globalThis.atlasDiskCatalog=').strip().removesuffix(';')
            return any(row['id']==item and row['kind']=='artifact' for row in json.loads(catalog))
        row=db.execute("""SELECT i.rowid,d.rowid FROM records i
            LEFT JOIN records d ON d.space='drafts' AND d.k='atlas-library-view:/index.html:'||i.k||':draft'
            WHERE i.space='items' AND i.k=?""",(item,)).fetchone()
        if not row or item_header(db,row[0])[0]!='artifact':return False
        pkg=read_package(db,row[1],True) if row[1] is not None else read_package(db,row[0])
        return len(pkg.get('screens',[]))==1

def encoded(value):
    return json.dumps(value,ensure_ascii=False,separators=(',',':')).encode()

def valid_package(pkg):
    if not isinstance(pkg,dict) or pkg.get('schema')!=1 or not isinstance(pkg.get('files'),dict) or not isinstance(pkg.get('screens'),list):
        raise Problem(400,'Некорректный формат холста.')
    if not all(isinstance(v,str) for v in pkg['files'].values()) or not all(isinstance(s,dict) and isinstance(s.get('file'),str) and s['file'] in pkg['files'] for s in pkg['screens']):
        raise Problem(400,'Не найдены исходники экранов.')

def open_db(service):
    db=sqlite3.connect(service.database,timeout=8)
    db.row_factory=sqlite3.Row
    return db

class LoopbackServer(ThreadingHTTPServer):
    # The listener is always numeric loopback. Reverse DNS may block app launch offline.
    def server_bind(self):
        socketserver.TCPServer.server_bind(self)
        self.server_name,self.server_port=self.server_address[:2]
        self.runtime_lock=threading.Condition()
        self.runtime_revision=0
        self.handler_cache=(None,None)
        self.backups=None
        self.next_registry_check=0
        self.report_retry_at=0

    def service_actions(self):
        # A committed removal still takes effect if the manager closes before sending its POST.
        now=time.monotonic()
        if now<self.next_registry_check:return
        self.next_registry_check=now+1
        if not self.runtime_lock.acquire(False):return
        try:
            if getattr(self,'canvas_core',None):self.runtime()
            if self.team.enabled('team') and self.team.jobs.unreported:
                # Retry only the terminal notice, never the paid operation.
                if now>=self.report_retry_at:
                    self.report_retry_at=now+30
                    self.team.jobs.report_interrupted()
            else:self.report_retry_at=0
        except (Problem,OSError,ValueError,RuntimeError,sqlite3.Error) as exc:
            self.team.store.debug.record('app','plugins',exc=exc)
        finally:self.runtime_lock.release()

    def runtime(self,apply=False,since=None):
        with self.runtime_lock:
            if since is not None:
                self.runtime_lock.wait_for(lambda:self.runtime_revision!=since or self.team.store.stopping.is_set(),10)
            saved,handlers=self.handler_cache
            managed=getattr(self,'canvas_core',None)
            try:
                stamps=registry_stamp(self) if managed else None
                if managed and (apply or stamps!=saved):
                    runtime=plugin_request(self,'runtime')
                    if not isinstance(runtime,dict):raise Problem(503,'Не удалось проверить службы Атласа.')
                    flags=checked_flags(runtime.get('services'),SERVICES)
                    handlers=checked_flags(runtime.get('handlers'),HANDLERS)
                    apply=True
                elif not managed:
                    flags=service_flags(self) if apply else self.services
                    handlers=dict.fromkeys(HANDLERS,True)
            except (Problem,OSError):
                self.handler_cache=(None,None)
                try:self.apply_services(dict.fromkeys(SERVICES,False))
                finally:
                    self.runtime_revision+=1
                    self.runtime_lock.notify_all()
                raise
            if apply:
                self.handler_cache=(None,None)
                try:
                    self.apply_services(flags)
                    self.handler_cache=stamps,handlers
                finally:
                    self.runtime_revision+=1
                    self.runtime_lock.notify_all()
            result=dict(services=self.services or dict.fromkeys(SERVICES,True),handlers=handlers)
            if since is not None:result['revision']=self.runtime_revision
            return result

    def apply_services(self,flags):
        copies=flags.get('backups',True)
        if (self.services==flags and self.team.configured(flags)
                and bool(self.backups)==copies and not (self.backups and self.backups.closing.is_set())):return
        try:
            try:self.team.reconfigure(flags)
            finally:
                if self.backups and (not copies or self.backups.closing.is_set()):
                    self.backups.close()
                    self.backups=None
                if copies and not self.backups:
                    try:self.backups=backups.Backups(self.team.store,self.root)
                    except Exception:
                        self.team.configure(self.team.services|{'backups':False})
                        raise
        finally:
            self.services=self.team.services
            self.team.store.notify()


class Handler(BaseHTTPRequestHandler):
    def setup(self):
        super().setup()
        self.connection.settimeout(20)
    def log_message(self,*args): pass
    def reply(self,status,body,mime='application/json; charset=utf-8',*,blob=None):
        self.send_response(status)
        for name in ('canvas','library'):
            header='X-Atlas-'+name.title()
            version=self.headers.get(header)
            if version and getattr(self.server,'canvas_core',None):
                try:current=plugin_version(self.server,name)
                except (Problem,OSError):current='disabled'
                if current!=version:self.send_header(header,'changed')
        self.send_header('Content-Type',mime)
        self.send_header('Content-Length',str(len(body)+(len(blob)+1 if blob is not None else 0)))
        self.send_header('Cache-Control','no-store')
        self.send_header('X-Content-Type-Options','nosniff')
        self.send_header('Referrer-Policy','no-referrer')
        if mime.startswith('text/html'):
            self.send_header('Content-Security-Policy',"frame-ancestors 'none'")
            self.send_header('X-Frame-Options','DENY')
        try:
            self.end_headers()
            if self.command=='HEAD':return
            self.wfile.write(body)
            if blob is not None:
                while block:=blob.read(BLOCK):self.wfile.write(block)
                self.wfile.write(b'}')
        except (OSError,sqlite3.Error):
            # Headers are already committed. A second JSON response would corrupt the first.
            self.close_connection=True
    def failure(self,path,obj,status,reason,exc):
        command=path.removeprefix('/api/').split('/')[0]
        area={'tools':'mcp','team':'api','project':'canvas','review':'canvas','variant':'canvas',
              'items':'storage','layouts':'storage','backups':'storage','workspace':'storage','drafts':'storage'}.get(command,'api')
        if command=='team' and isinstance(obj,dict):
            command=obj.get('action')
            if isinstance(command,str) and command.startswith(('model_','claude_','ask','job','auto')):
                area='assistant'
            if isinstance(command,str) and command.startswith(('relay_','internet_','direct_','join','pair','share')):
                area='network'
        self.server.team.store.debug.record(area,command,exc=exc.__cause__ or exc,status=status)
        self.reply(status,encoded({'error':reason}))

    def handle_request(self):
        path,obj='',None
        try:
            expected=f'127.0.0.1:{self.server.server_port}'
            if self.headers.get('Host')!=expected:raise Problem(403,'Недопустимый адрес.')
            url=urlsplit(self.path); path=unquote(url.path); q=parse_qs(url.query)
            if path.startswith('/api/'):
                origin=self.headers.get('Origin')
                if self.headers.get('X-Atlas-Client')!='1' or (origin is not None and origin!='http://'+expected):
                    raise Problem(403,'Запрос принимается только от Атласа.')
                obj=None
                if self.command=='POST':
                    if self.headers.get_content_type()!='application/json':raise Problem(415,'Требуется JSON.')
                    length=int(self.headers.get('Content-Length','0'))
                    limit=128 << 20 if path in ('/api/items','/api/drafts') else MAX_BODY
                    if not 0<length<=limit:raise Problem(413,'Неподходящий размер запроса.')
                    raw=self.rfile.read(length)
                    # Navigating away can close the upload after a valid prefix.
                    if len(raw)!=length:
                        self.close_connection=True
                        return
                    obj=json.loads(raw)
                    del raw
                    if not isinstance(obj,dict):raise Problem(400,'Требуется объект JSON.')
                if path=='/api/services':
                    if self.command=='POST' and obj!={}:raise Problem(400,'Состояние служб задаёт локальный реестр.')
                    since=None
                    if self.command=='GET' and 'since' in q:
                        if len(q['since'])!=1 or not re.fullmatch(r'-1|[0-9]{1,16}',q['since'][0]):
                            raise Problem(400,'Некорректная версия реестра.')
                        since=int(q['since'][0])
                    result=self.server.runtime(self.command=='POST',since)
                elif path=='/api/services/check':
                    if self.command!='POST':raise Problem(405,'Используйте POST.')
                    if (set(obj)!={'disable'} or not isinstance(obj['disable'],list)
                            or any(not isinstance(k,str) or k not in SERVICES for k in obj['disable'])):
                        raise Problem(400,'Укажите отключаемые службы.')
                    if self.server.team.busy(set(obj['disable'])):
                        raise Problem(409,'Помощник ещё работает. Дождитесь ответа или отмените запрос в задачах.')
                    result={}
                elif path=='/api/team' and obj and obj.get('action')=='watch':
                    result=self.api(path,q,obj)
                    with self.server.runtime_lock:
                        if self.server.services:result['services']=self.server.services
                elif (path in ('/api/notes','/api/review','/api/tools','/api/intro','/api/backups')
                      or path=='/api/team' and obj and obj.get('action') not in self.server.team.PROVIDER_ACTIONS):
                    with self.server.runtime_lock:
                        self.server.runtime()
                        result=self.api(path,q,obj)
                else:
                    if path=='/api/team':self.server.runtime()
                    result=self.api(path,q,obj)
                if self.command=='POST' and path in ('/api/variant','/api/review','/api/project','/api/items','/api/layouts','/api/notes','/api/library-meta'):
                    self.server.team.store.notify()
                if result is not STREAMED:self.reply(200,encoded(result))
            elif self.command in ('GET','HEAD'):
                # HTML endpoints serve the Atlas viewer. A 204 keeps a running prototype intact.
                if self.headers.get('Sec-Fetch-Dest') in ('frame','iframe') and (path=='/' or Path(path).suffix.lower() in ('.html','.htm')):
                    self.reply(204,b'')
                    return
                if path=='/index.html' and q=={'resume':['canvas']}:
                    target=resume_canvas(self.server)
                    self.send_response(302)
                    self.send_header('Location',target)
                    self.send_header('Cache-Control','no-store')
                    self.send_header('Content-Length','0')
                    self.end_headers()
                    return
                body,mime=self.asset(path,q);self.reply(200,body,mime)
            else:raise Problem(405,'Метод не поддерживается.')
        except Problem as ex:self.failure(path,obj,ex.status,ex.reason,ex)
        except (ValueError,TypeError,KeyError) as ex:self.failure(path,obj,400,'Некорректный запрос.',ex)
        except (BrokenPipeError,ConnectionResetError):pass
        except (OSError,sqlite3.Error) as ex:
            self.failure(path,obj,500,'Не удалось прочитать или сохранить локальные данные.',ex)
        except Exception as ex:
            self.failure(path,obj,500,'Внутренняя ошибка Атласа.',ex)
    do_GET=do_POST=do_HEAD=handle_request

    def asset(self,path,q):
        root=self.server.root
        if path=='/':path='/library.html'
        if path=='/library-data.js':return self.server.catalog_path.read_bytes(),MIME['.js']
        if path in ('/atlas-review.js','/atlas-review.css'):
            return Path(__file__).with_name(path[1:]).read_bytes(),MIME[Path(path).suffix]
        if path=='/atlas-host.js':
            return Path(__file__).with_name('atlas-host.js').read_bytes(),MIME['.js']
        if re.fullmatch(r'/ui/[a-z][a-z0-9-]*\.(?:js|css|png|ttf)',path):
            asset=self.server.assets/path[1:]
            if not asset.is_file() or asset.resolve()!=asset:raise Problem(404,'Файл интерфейса не найден.')
            return asset.read_bytes(),'image/png' if asset.suffix=='.png' else MIME[asset.suffix]
        static={'/library.html','/library.js','/library-data.js','/library.css','/index.html','/examples/live.html'}
        file=(self.server.assets if path in static else root)/path.lstrip('/')
        if file.resolve()!=file or not file.is_file():raise Problem(404,'Файл не найден.')
        if path in static and not (path=='/examples/live.html' and getattr(self.server,'canvas_core',None)):
            raw=file.read_bytes()
        elif path=='/examples/live.html' or (path.startswith(('/exports/','/artifacts/')) and file.suffix.lower() in ('.html','.htm')):
            # Treat user documents as data. Only the installed viewer executes on this origin.
            match=self.server.catalog.SEED.search(file.read_text(encoding='utf-8-sig'))
            if not match:raise Problem(404,'Откройте артефакт из библиотеки.')
            pkg=json.loads(match[1]);valid_package(pkg)
            template=(self.server.assets/'index.html').read_text()
            raw=self.server.catalog.SEED.sub(lambda _:'<script id="seed" type="application/json">'+encoded(pkg).decode().replace('<','\\u003c')+'</script>',template,count=1).encode()
            raw=raw.replace(b'id="libraryHome" href="library.html"',b'id="libraryHome" href="/library.html"')
        else:raise Problem(404,'Файл не найден.')
        if file.suffix=='.html' and b'<script id="runtime">' in raw:
            if self.server.services:
                flags=encoded(self.server.services)
                raw=raw.replace(b'<head>',b'<head><script data-atlas-desktop>window.atlasServices=Object.freeze('+flags+b')</script>',1)
            params=parse_qs(urlsplit(self.path).query,keep_blank_values=True)
            library=path=='/index.html' and 'library' in params and not params.get('item',[''])[0]
            managed=getattr(self.server,'canvas_core',None)
            canvas=managed and not library
            if managed:
                try:handlers=plugin_request(self.server,'handlers')
                except Problem:handlers={}
                if library:
                    enabled=handlers.get('library') is True
                    if not (enabled or handlers.get('sections') or any(self.server.services.get(name) for name in ('discussions','tasks'))):
                        return library_unavailable(),MIME['.html']
                    raw=raw.replace(b'<head>',b'<head><script data-atlas-desktop>window.atlasLibraryEnabled='+encoded(enabled)+b'</script>',1)
                    raw=raw.replace(b'<script id="runtime">',b'<script data-atlas-desktop src="/ui/library-host.js"></script><script id="runtime">',1)
                elif path=='/index.html' and standalone_artifact(self.server,params.get('item',[''])[0]):
                    if not handlers.get('artifacts'):return artifact_unavailable(),MIME['.html']
                    canvas=False
                elif not handlers.get('canvas'):
                    return canvas_unavailable(),MIME['.html']
            raw=raw.replace(b'<script id="runtime">',b'<script id="atlas-host-client" src="/atlas-host.js"></script><script src="/atlas-review.js" defer></script><link rel="stylesheet" href="/atlas-review.css"><script id="runtime">',1)
            extra=[]
            # A different free loopback port gets a new browser storage origin.
            from team_store import local
            with self.server.team.store.db(False) as db:
                profile=local(db,'profile',{})
                language=profile.get('language')
                if profile.get('reduce') in ('always','never'):
                    extra.append(f'<script data-atlas-desktop>document.documentElement.dataset.atlasReduce="{profile["reduce"]}"</script>')
            if language in ('system','ru','en'):
                extra.append(f'<script data-atlas-desktop>window.atlasLanguage.set("{language}")</script>')
            styles=('team.css','preferences.css','diagnostics.css','connect.css','workspace.css','tasks.css')
            scripts=('navigation.js','model-picker.js','diagnostics.js','extensions.js','preferences.js','connect.js','team.js','tasks.js')
            if canvas:scripts=('canvas-host.js',*scripts)
            if library:
                styles+=('setup.css',)
                scripts=('setup-art.js','setup-lesson.js','setup.js',*scripts,'library-feed.js')
            else:
                styles+=('live.css','board-nav.css')
                scripts+=('board-nav.js','workspace.js','activity.js','live.js','mentions.js','chat-feed.js','chat.js')
            if managed:
                styles+=('plugin-host.css',)
                if library:
                    # The inline runtime can load library.js before deferred scripts have run.
                    extra.append('<script data-atlas-desktop src="/ui/plugin-host.js"></script>')
                else:scripts=('plugin-host.js',*scripts)
            for name in styles+('updates.css',)+scripts+('updates.js',):
                if not (self.server.assets/'ui'/name).is_file():continue
                if name.endswith('.css'):
                    extra.append(f'<link data-atlas-desktop rel="stylesheet" href="/ui/{name}">')
                else:extra.append(f'<script data-atlas-desktop defer src="/ui/{name}"></script>')
            raw=raw.replace(b'<script id="runtime">',''.join(extra).encode()+b'<script id="runtime">',1)
        return raw,MIME[file.suffix]

    def api(self,path,q,obj):
        method=self.command;workspace=self.server.root/'workspace'
        team=self.server.team
        feature={'/api/backups':'backups','/api/intro':'lessons','/api/tools':'tools','/api/notes':'discussions'}.get(path)
        if path=='/api/review' and method=='POST':
            if obj.get('action')=='comment':feature='discussions'
            elif obj.get('action')=='decide':feature='tasks'
        if feature and not team.enabled(feature):raise Problem(403,'Плагин выключен на этом Mac.')
        if path in ('/api/handlers','/api/library','/api/canvas') and method=='GET' and getattr(self.server,'canvas_core',None):
            name=path.split('/')[-1]
            if name=='handlers':return plugin_request(self.server,name)
            # Only the bundled first-party code may run in the browser's page world.
            # Independently downloaded versions use WKContentWorld in the Mac app.
            code=plugin_request(self.server,name+'Panel')
            if getattr(sys,'frozen',False) and os.environ.get('ATLAS_COMPONENT_PROFILE'):
                expected=json.loads((self.server.assets.parent/'BrowserPins.json').read_bytes()).get(name,[])
            else:
                package=self.server.canvas_core.parent.parent/f'Resources/atlas.{name}.atlasplugin'
                expected=[hashlib.sha256(package.read_bytes()).hexdigest()] if package.is_file() and not package.is_symlink() and package.stat().st_size<=4*1024*1024 else []
            if not isinstance(expected,list) or code['hash'] not in expected:
                raise Problem(409,'Откройте обновлённый плагин в приложении Атлас.')
            return code
        if path=='/api/backups':
            if method not in ('GET','POST'):raise Problem(405,'Используйте POST.')
            try:return self.server.backups.command(obj)
            except ValueError as exc:raise Problem(400,str(exc)) from exc
        if path=='/api/intro':
            if method not in ('GET','POST'):raise Problem(405,'Используйте POST.')
            from onboarding import progress
            try:result=progress(team.store,obj)
            except ValueError as exc:raise Problem(400,str(exc)) from exc
            if result is None:raise Problem(409,'Настройка изменилась в другом окне. Откройте её заново.')
            return result
        if path=='/api/team':
            if method!='POST':raise Problem(405,'Используйте POST.')
            try:return team.command(obj)
            except ValueError as exc:raise Problem(400,str(exc)) from exc
        if path=='/api/tools':
            if method!='POST' or self.headers.get('Origin') or not team.enabled('tasks'):
                raise Problem(403,'Нужен локальный инструмент и включённые задачи.')
            from team_tokens import handle
            try:return handle(team,self.headers.get('Authorization',''),obj)
            except ValueError as exc:raise Problem(403,str(exc)) from exc
        if path=='/api/recent':
            db=open_db(self.server)
            try:
                if method=='GET':
                    row=db.execute("SELECT body FROM records WHERE space='preferences' AND k='recent'").fetchone()
                    return json.loads(row[0]) if row else {}
                if method=='POST' and isinstance(obj.get('id'),str) and isinstance(obj.get('path'),str) and obj['path'].startswith('/') and not obj['path'].startswith('//'):
                    with db:db.execute("INSERT OR REPLACE INTO records VALUES('preferences','recent',1,?)",(encoded(obj),))
                    return {}
                raise Problem(400,'Некорректный адрес холста.')
            finally:db.close()
        if path=='/api/status' and method=='GET':return {'app':'local.artifactcanvas.Atlas'}
        if path=='/api/workspace' and method=='GET':
            # Avoid repacking assets on every poll. Command and view have separate lifetimes.
            with self.server.workspace_lock:
                files=[p for p in workspace.rglob('*') if p.is_file() and p.resolve()==p and (p.suffix.lower() in self.server.bridge.EXT or p.name=='screens.json') and not any(x.startswith('.') or x=='node_modules' for x in p.relative_to(workspace).parts)]
                stamp=hashlib.sha256(str(sorted((str(p),p.stat().st_mtime_ns,p.stat().st_size) for p in files)).encode()).hexdigest()
                command=workspace/'canvas-command.json'
                ret={'stamp':stamp,'command':json.loads(command.read_text()) if command.is_file() else None}
                if q.get('since',[''])[0]!=stamp:
                    m=self.server.bridge.read(workspace/'screens.json')
                    if isinstance(m,list):m={'screens':m}
                    pkg=self.server.bridge.bundle(workspace,m,self.server.bridge.screens(workspace,m))
                    pkg.update(key='atlas-desktop-workspace',demo=False)
                    ret['package']=pkg
                return ret
        if path=='/api/workspace/view' and method=='POST':
            if not isinstance(obj.get('positions'),dict):raise Problem(400,'Некорректная раскладка.')
            self.server.bridge.dump(workspace/'canvas-view.json',obj);return {}
        if path=='/api/workspace/import' and method=='POST':
            import fcntl
            material=set(obj)=={'material'}
            files=obj.get('files');page=obj.get('page')
            if not material and (not isinstance(files,dict) or not files):raise Problem(400,'Нужны HTML-файлы.')
            if page is not None and (not isinstance(page,str) or not page.strip() or len(page)>160):
                raise Problem(400,'Некорректная страница.')
            with self.server.workspace_lock, (workspace/'.atlas.lock').open('a') as lock:
                fcntl.flock(lock,fcntl.LOCK_EX)
                dest=self.server.bridge.safe(workspace,'incoming');dest.mkdir(exist_ok=True)
                m=self.server.bridge.read(workspace/'screens.json')
                manifest={'screens':m} if isinstance(m,list) else m
                rows=self.server.bridge.screens(workspace,manifest)
                if material:
                    import materials
                    if getattr(self.server,'canvas_core',None) and not plugin_request(self.server,'handlers').get('canvas'):
                        raise Problem(403,'Плагин холста выключен.')
                    return materials.replace(self.server.bridge,workspace,rows,obj['material'],Problem)
                pages=manifest.get('pages') or []
                default=pages[0] if pages else 'Страница 1'
                if page and page!=default and page not in pages and not any(s.get('page')==page for s in rows):
                    raise Problem(409,'Страница изменилась. Выберите страницу заново.')
                ids={s['id'] for s in rows}
                ids.update(r['screen']['id'] for r in manifest.get('removedScreens',[]))
                incoming=[];registered=[]
                for name,html in files.items():
                    if Path(name).name!=name or name.startswith('.') or Path(name).suffix.lower() not in ('.html','.htm') or not isinstance(html,str):
                        raise Problem(400,'Нужны HTML-файлы без пути.')
                    p=self.server.bridge.safe(dest,name)
                    meta=self.server.bridge.Snapshot(html).meta
                    sid=meta.get('id') or p.stem
                    if p.exists() or sid in ids:raise Problem(409,'Экран уже существует: '+sid)
                    ids.add(sid);incoming.append((p,html))
                    if page and page!=default and not meta.get('page'):
                        registered.append({'file':p.relative_to(workspace).as_posix(),'page':page})
                added=[]
                try:
                    for p,html in incoming:self.server.bridge.atomic(p,html);added.append(p)
                    if registered:
                        manifest['screens'].extend(registered)
                        self.server.bridge.dump(workspace/'screens.json',manifest)
                except OSError:
                    for p in added:p.unlink(missing_ok=True)
                    raise
            return {}
        if path=='/api/project' and method=='POST':
            db=open_db(self.server)
            try:
                with db:
                    db.execute('BEGIN' if obj.get('action') in ('list','version','diff','current','export') else 'BEGIN IMMEDIATE')
                    try:
                        result=projects.command(db,self.server.root,obj)
                        bid=obj.get('board_id','')
                        if obj.get('action')=='save' and bid.startswith('shared-'):
                            from team_store import public_snapshot,room
                            info=room(db,bid)
                            if info and info['share_history']:
                                snap=projects.version(db,bid,result['id'])
                                team.store.queue(db,bid,{'kind':'version','title':obj['title'],
                                    'snapshot':public_snapshot(snap,info['share_notes'],True)})
                        return result
                    except (ValueError,TypeError,KeyError) as err:raise Problem(400,str(err)) from err
            finally:db.close()
        if path=='/api/variant' and method=='POST':
            import variants
            db=open_db(self.server)
            try:
                with self.server.workspace_lock, db:
                    db.execute('BEGIN IMMEDIATE')
                    try:
                        from team_changes import after_package
                        bid=obj['board_id']
                        previous=variants.record(db,'items',bid) if bid.startswith('shared-') else None
                        result=variants.run(db,self.server.root,bid,obj['path'],obj)
                        if previous and obj.get('action') not in ('package','read'):
                            after_package(team.store,db,bid,previous['package'],variants.record(db,'items',bid)['package'])
                        return result
                    except ValueError as err:raise Problem(409,str(err)) from err
            finally:db.close()
        if path=='/api/review':
            db=open_db(self.server)
            try:
                if method=='GET':
                    db.execute('BEGIN')
                    result=reviews.context(db,q.get('id',[None])[0])
                    if not team.enabled('discussions'):result['comments']=[]
                    if result['comments'] and q.get('path'):
                        projects.annotate(db,self.server.root,result,q['path'][0])
                    return result
                if method=='POST':
                    with db:
                        db.execute('BEGIN IMMEDIATE')
                        if obj['id'].startswith('shared-') and obj.get('action') not in ('comment','select_screen','unbind'):
                            raise Problem(403,'На общей доске используйте обсуждения и доступ на срок задания.')
                        if obj.get('action')=='decide':
                            try:projects.decide(db,self.server.root,obj)
                            except ValueError as err:raise Problem(409,str(err)) from err
                            return reviews.context(db,obj['id'])
                        result=reviews.save(db,obj)
                        if obj.get('action')=='comment':
                            try:projects.anchor(db,self.server.root,obj['path'],obj['id'],result['comments'][-1]['id'])
                            except ValueError as err:raise Problem(409,str(err)) from err
                            notes=reviews.context(db,obj['id'])
                            if obj['id'].startswith('shared-'):
                                team.store.queue(db,obj['id'],{'kind':'comment','note':notes['comments'][-1]})
                            return notes
                        return result
                raise Problem(405,'Метод не поддерживается.')
            finally:db.close()
        space=path.removeprefix('/api/')
        if space not in ('items','drafts','layouts','library-meta','notes'):raise Problem(404,'Нет такого ресурса.')
        key=q.get('id',[''])[0]
        if len(key)>4096:raise Problem(400,'Слишком длинный идентификатор.')
        if space=='notes':
            ids=json.loads(key)
            if not isinstance(ids,list) or len(ids)!=2 or not all(isinstance(part,str) and part for part in ids):
                raise Problem(400,'Неизвестный блокнот.')
            key=encoded(ids).decode()
        import variants
        storage=variants.storage_space(space,key)
        db=open_db(self.server)
        try:
            if method=='GET':
                if space in ('items','drafts') and 'view' in q:
                    db.execute('BEGIN')
                    return library_view(db,storage,key,q)
                if space in ('items','library-meta') and not key:
                    return [json.loads(r['body']) for r in db.execute('SELECT body FROM records WHERE space IN (?,?)',(space, 'team-items' if space=='items' else space))]
                if space in ('items','drafts') and key and hasattr(db,'blobopen'):
                    # Pin the revision and the body to the same WAL snapshot.
                    db.execute('BEGIN')
                    row=db.execute("""SELECT rowid,rev,typeof(body)='blob' AND length(body)>=?
                                      FROM records WHERE space=? AND k=?""",(LARGE_RECORD,storage,key)).fetchone()
                    if 'since' in q and str(row[1] if row else 0)==q['since'][0]:return {'unchanged':True}
                    if row and row[2]:
                        with db.blobopen('records','body',row[0],readonly=True) as blob:
                            validate_blob(blob)
                            blob.seek(0)
                            self.reply(200,b'{"rev":'+encoded(row[1])+b',"value":',blob=blob)
                        return STREAMED
                elif 'since' in q:
                    stamp=db.execute('SELECT rev FROM records WHERE space=? AND k=?',(storage,key)).fetchone()
                    if str(stamp[0] if stamp else 0)==q['since'][0]:return {'unchanged':True}
                row=db.execute('SELECT rev,body FROM records WHERE space=? AND k=?',(storage,key)).fetchone()
                return {'rev':row['rev'],'value':json.loads(row['body'])} if row else {'rev':0,'value':None}
            if method!='POST' or not key:raise Problem(405,'Метод не поддерживается.')
            with db:
                db.execute('BEGIN IMMEDIATE')
                if space=='items' and not key.startswith('shared-') and db.execute(
                        'SELECT 1 FROM team_rooms WHERE board=?',(key,)).fetchone():
                    raise Problem(403,'Общий проект нельзя изменить как личный.')
                row=db.execute('SELECT rev,body FROM records WHERE space=? AND k=?',(storage,key)).fetchone()
                rev=row['rev'] if row else 0
                if space=='notes':
                    marker=db.execute("SELECT body FROM records WHERE space='library-meta' AND k=?",(ids[0],)).fetchone()
                    if marker and json.loads(marker['body']).get('purged'):raise Problem(410,'Холст удалён.')
                    value=obj.get('value')
                    if (not isinstance(value,dict) or not isinstance(value.get('text'),str)
                        or not isinstance(value.get('writer'),str) or not 1<=len(value['writer'])<=64
                        or type(value.get('seq'))!=int or value['seq']<1 or type(obj.get('rev'))!=int):
                        raise Problem(400,'Некорректная заметка.')
                    old=json.loads(row['body']) if row else None
                    same=bool(old and old['writer']==value['writer'])
                    if same and old['seq']>=value['seq']:return {'rev':rev,'value':old}
                    if obj['rev']!=rev and not same:
                        return {'conflict':True,'rev':rev,'value':old}
                    value={k:value[k] for k in ('text','writer','seq')}
                elif space=='library-meta':
                    old=json.loads(row['body']) if row else {'id':key}
                    if 'expectedRev' in obj and (type(obj['expectedRev']) is not int or obj['expectedRev']!=rev):
                        raise Problem(409,'Проект изменился в другом окне.')
                    if set(obj) in ({'purge','ticket'},{'purge','ticket','snapshot'}) and obj['purge'] is True:
                        if old.get('purged'):return {'rev':rev}
                        if not old.get('trashed') or old.get('ticket')!=obj['ticket']:
                            raise Problem(409,'Элемент в корзине изменился. Обновите список.')
                        if 'snapshot' in obj:
                            def revision(area,name):
                                record=db.execute('SELECT rev FROM records WHERE space=? AND k=?',(area,name)).fetchone()
                                return record[0] if record else 0
                            if obj['snapshot']!=dict(rev=revision(variants.storage_space('items',key),key),
                                    draftRev=revision('drafts','atlas-library-view:/index.html:'+key+':draft')):
                                raise Problem(409,'Документ изменился. Проверьте его перед удалением.')
                        if getattr(self.server,'canvas_core',None):
                            handler='artifacts' if standalone_artifact(self.server,key) else 'canvas'
                            if not plugin_request(self.server,'handlers').get(handler):
                                raise Problem(403,'Обработчик документа отключён.')
                        team.purge(db,key)
                        # Files and the built-in viewer remain on disk. Discard library-owned data.
                        removed=db.execute("DELETE FROM records WHERE space IN ('items','team-items') AND k=?",(key,)).rowcount
                        reviews.forget(db,key)
                        db.execute('DELETE FROM project_versions WHERE board=?',(key,))
                        projects.purge_edits(db,key)
                        note_prefix='['+encoded(key).decode()+','
                        db.execute("DELETE FROM records WHERE space='notes' AND substr(k,1,length(?))=?",(note_prefix,note_prefix))
                        prefix='atlas-library-view:/index.html:'+key+':'
                        for state in db.execute("SELECT space,k FROM records WHERE space IN ('drafts','layouts')").fetchall():
                            k=state['k']
                            if k==prefix+'draft' or k.startswith(prefix+'view:'):
                                db.execute('DELETE FROM records WHERE space=? AND k=?',(state['space'],k))
                        if key.startswith(('board:','disk:')):
                            drafts=db.execute("""SELECT k,json_extract(CAST(body AS TEXT),'$.key') FROM records
                                    WHERE space='drafts' AND k LIKE 'atlas-v1:/%:draft'""").fetchall()
                            for draft,pkg in drafts:
                                if not isinstance(pkg,str) or not pkg:continue
                                owner=variants.draft_owner(draft,pkg)
                                # Older versions filed an edited example under board:<seed> without an item.
                                alias=(not removed and key=='board:'+pkg and owner in ('disk:index.html','disk:examples/live.html')
                                       and not variants.record(db,'library-meta',owner))
                                if owner==key or alias:
                                    db.execute("DELETE FROM records WHERE space='drafts' AND k=?",(draft,))
                                    db.execute("DELETE FROM records WHERE space='layouts' AND k=?",(draft.removesuffix(':draft')+':view:'+pkg,))
                        db.execute("UPDATE records SET body=?,rev=? WHERE space='library-meta' AND k=?",(encoded({'id':key,'purged':True}),rev+1,key))
                        return {'rev':rev+1}
                    if old.get('purged'):raise Problem(410,'Элемент удалён из библиотеки.')
                    if not {'title','trashed'}.intersection(obj) or set(obj)-{'title','trashed','expectedRev','confirmStop'}:
                        raise Problem(400,'Неизвестная настройка карточки.')
                    if 'confirmStop' in obj and (obj['confirmStop']!=key or obj.get('trashed') is not True or 'expectedRev' not in obj):
                        raise Problem(400,'Неизвестная настройка карточки.')
                    value=old
                    if 'title' in obj:
                        title=obj['title']
                        if title is None and 'expectedRev' in obj:
                            value.pop('title',None)
                        elif not isinstance(title,str) or not 1<=len(title.strip())<=160:
                            raise Problem(400,'Введите название длиной до 160 символов.')
                        else:value['title']=title.strip()
                    if 'trashed' in obj:
                        if not isinstance(obj['trashed'],bool):raise Problem(400,'Некорректное состояние корзины.')
                        if obj['trashed'] and not value.get('trashed'):
                            from team_jobs import FINAL
                            if 'confirmStop' not in obj and db.execute("""
                                SELECT 1 FROM team_keys WHERE board=?1
                                UNION ALL SELECT 1 FROM team_auto WHERE board=?1
                                UNION ALL SELECT 1 FROM team_jobs WHERE board=?1 AND executor=?2
                                  AND state NOT IN (SELECT value FROM json_each(?3)) LIMIT 1
                            """,(key,team.store.actor(db,key),json.dumps(sorted(FINAL)))).fetchone():
                                raise Problem(409,'Незавершённые задания на этом Mac будут отменены, а доступ инструментов отозван. Восстановление проекта не вернёт их.')
                            team.jobs.stop_board(db,key)
                            value['ticket']=str(uuid.uuid4())
                        if not obj['trashed']:value.pop('ticket',None)
                        value['trashed']=obj['trashed']
                elif space=='layouts' and key=='atlas-library-prefs':
                    value=json.loads(row['body']) if row else {}
                    for field,setting in obj.items():
                        if field in ('privacy','resume','inbox','recent','work','summary','compact'):
                            valid=type(setting) is bool
                        elif field=='sort': valid=setting in ('time','name','unread')
                        elif field=='mode': valid=setting in ('rows','grid')
                        elif field=='recentScreens':
                            valid=isinstance(setting,list) and len(setting)<=8 and all(
                                isinstance(item,dict) and set(item)=={'board','screen','time'} and
                                type(item['time']) is int and 0<item['time']<8640000000000000 and
                                all(isinstance(item[k],str) and 0<len(item[k])<=4096 for k in ('board','screen'))
                                for item in setting)
                            if valid:
                                visits=sorted(setting+value.get(field,[]),key=lambda visit:visit['time'],reverse=True)
                                latest={}
                                for visit in visits:
                                    latest.setdefault((visit['board'],visit['screen']),visit)
                                setting=list(latest.values())[:8]
                        elif field=='pinned':
                            valid=isinstance(setting,list) and len(setting)<=1024 and all(isinstance(k,str) and 0<len(k)<=4096 for k in setting)
                        elif field=='covers':
                            valid=isinstance(setting,dict) and len(setting)<=1024 and all(
                                0<len(k)<=4096 and isinstance(v,str) and 0<len(v)<=4096 for k,v in setting.items())
                        else: valid=False
                        if not valid:raise Problem(400,'Некорректный запрос.')
                        value[field]=setting
                elif space=='layouts':
                    value=json.loads(row['body']) if row else {}
                    for prop in ('kit','theme','showLinks','camera','selected','flow'):
                        if prop in obj:value[prop]=obj[prop]
                    if 'primary' in obj:
                        primary=value.setdefault('primary',{})
                        for family,sid in obj['primary'].items():
                            if sid is None:primary.pop(family,None)
                            elif isinstance(sid,str):primary[family]=sid
                            else:raise Problem(400,'Некорректный вариант.')
                    positions=value.setdefault('positions',{})
                    for sid,pt in obj.get('positions',{}).items():
                        if pt is None:positions.pop(sid,None)
                        elif isinstance(pt,dict) and all(isinstance(pt.get(a),(int,float)) for a in ('x','y')):positions[sid]=pt
                        else:raise Problem(400,'Некорректные координаты.')
                else:
                    if obj.get('rev')!=rev:raise Problem(409,'Этот холст изменён в другом окне. Скачайте свою копию перед обновлением.')
                    value=obj['value']
                    if space=='items':
                        if not isinstance(value,dict) or value.get('id')!=key or value.get('kind') not in ('board','artifact') or not isinstance(value.get('title'),str):raise Problem(400,'Некорректная запись.')
                        valid_package(value.get('package'))
                    else:valid_package(value)
                    catalog_id=key if space=='items' else variants.draft_owner(key,str(value.get('key','')))
                    marker=db.execute("SELECT body FROM records WHERE space='library-meta' AND k=?",(catalog_id,)).fetchone()
                    if marker and json.loads(marker['body']).get('purged'):raise Problem(410,'Элемент уже удалён.')
                if 'shared-' in key:
                    from team_changes import record_change
                    try:record_change(team.store,db,space,key,json.loads(row['body']) if row else None,value)
                    except ValueError as err:raise Problem(409,str(err)) from err
                db.execute('INSERT OR REPLACE INTO records(space,k,rev,body) VALUES(?,?,?,?)',(storage,key,rev+1,encoded(value)))
                return {'rev':rev+1,'value':value} if space=='notes' else {'rev':rev+1}
        finally:db.close()

def main():
    parser=argparse.ArgumentParser()
    parser.add_argument('--root',required=True,type=Path);parser.add_argument('--state',required=True,type=Path);parser.add_argument('--port',type=int,default=4410)
    args=parser.parse_args();os.umask(0o077)
    root=args.root.resolve();state=args.state.resolve();state.mkdir(parents=True,exist_ok=True)
    assets=root
    frozen=getattr(sys,'frozen',False)
    if frozen and os.environ.get('ATLAS_COMPONENT_PROFILE'):
        from types import SimpleNamespace
        flags=plugin_request(SimpleNamespace(database=state/'library.sqlite3',canvas_core=packaged_core()),'runtime')
        handlers=checked_flags(flags['handlers'],HANDLERS)
        if not (handlers['library'] or handlers.get('sections') or handlers['canvas'] or any(checked_flags(flags['services'],SERVICES).values())):
            raise SystemExit('Откройте плагин в Атласе, чтобы начать работу.')
    if not frozen:sys.path.insert(0,str(root))
    import bridge,catalog
    migration.protect(state/'library.sqlite3')
    if frozen:
        legacy=Path.home()/'ArtifactCanvas'
        standard_state=(Path.home()/'Library/Application Support/AtlasCanvas').resolve()
        if state==standard_state and (legacy/'workspace/screens.json').is_file():
            root=legacy.resolve()
        else:
            root=state/'Local'
            root.mkdir(exist_ok=True)
            for name in ('workspace','examples'):
                if not (root/name).exists():
                    shutil.copytree(assets/name,root/name)
            for name in ('index.html','library.html','library.js'):
                if not (root/name).exists():shutil.copyfile(assets/name,root/name)
    catalog_path=(state if frozen else root)/'library-data.js'
    for p in ('index.html','library.html','library.js','workspace/screens.json'):
        if not (root/p).is_file():raise SystemExit('Отсутствует '+str(root/p))
    catalog.refresh(root,catalog_path)
    import collaboration
    from team_store import Store
    store=Store(state/'library.sqlite3')
    try:server=LoopbackServer(('127.0.0.1',args.port),Handler)
    except OSError as err:
        import errno
        if err.errno!=errno.EADDRINUSE:raise
        server=LoopbackServer(('127.0.0.1',0),Handler)
    server.assets=assets;server.catalog_path=catalog_path;server.state=state
    if frozen:
        server.canvas_core=packaged_core()
    elif not frozen and os.environ.get('ATLAS_TESTING')=='1' and os.environ.get('ATLAS_CORE_BINARY'):
        server.canvas_core=Path(os.environ['ATLAS_CORE_BINARY']).resolve(strict=True)
    server.root=root;server.database=state/'library.sqlite3';server.bridge=bridge;server.catalog=catalog;server.workspace_lock=threading.Lock()
    server.services=service_flags(server)
    server.team=collaboration.Team(server,store)
    journal=server.team.store.debug
    journal.record('app','start','info')
    previous_hook=threading.excepthook
    def thread_failure(args):
        journal.record('app','error',exc=args.exc_value)
        previous_hook(args)
    threading.excepthook=thread_failure
    server.backups=backups.Backups(server.team.store,root) if server.team.enabled('backups') else None
    origin=f'http://127.0.0.1:{server.server_port}'
    bridge.dump(state/'address.json',{'origin':origin,'library':origin+'/library.html'})
    print(origin,flush=True)
    def supervise():
        while os.read(0, 4096):
            continue
        server.shutdown()
    def shutdown(*_):
        threading.Thread(target=server.shutdown,daemon=True).start()
    signal.signal(signal.SIGTERM, shutdown)
    signal.signal(signal.SIGINT, shutdown)
    threading.Thread(target=supervise,daemon=True).start()
    try:server.serve_forever(poll_interval=.15)
    finally:
        with server.runtime_lock:
            if server.backups:server.backups.close()
            server.team.close()
            server.runtime_lock.notify_all()
        server.server_close()
        threading.excepthook=previous_hook
        journal.record('app','stop','info')
if __name__=='__main__':
    if len(sys.argv)==3 and sys.argv[1]=='preflight':
        os.umask(0o077)
        migration.protect(Path(sys.argv[2]))
    elif len(sys.argv)==4 and sys.argv[1]=='recover-profile':
        os.umask(0o077)
        source=Path(sys.argv[2]).resolve()
        destination=Path(sys.argv[3])
        if destination.resolve().is_relative_to(source):
            raise SystemExit('Выберите папку за пределами действующей библиотеки.')
        migration.restore_snapshot(source/migration.SNAPSHOT,destination)
    elif len(sys.argv)==3 and sys.argv[1]=='legacy-write':
        if not getattr(sys,'frozen',False):sys.path.insert(0,str(Path(__file__).resolve().parents[1]))
        import library_mcp
        os.umask(0o077)
        try:
            request=json.loads(sys.stdin.buffer.read(MAX_BODY+1))
            database=Path(sys.argv[2])
            flags={}
            if getattr(sys,'frozen',False):
                from types import SimpleNamespace
                flags=service_flags(SimpleNamespace(database=database,canvas_core=packaged_core()))
                if not flags['tools']:raise ValueError('Инструменты выключены на этом Mac.')
                if request.get('name')=='mark_comment_ready' and not flags['discussions']:
                    raise ValueError('Обсуждения выключены на этом Mac.')
            result=library_mcp.run_write(database,request,personal_backups=flags.get('backups',True))
            response={'result':result}
        except (ValueError,OSError,sqlite3.Error,KeyError,TypeError) as err:
            response={'error':str(err)}
        sys.stdout.buffer.write(encoded(response))
    elif sys.argv[1:2] in (['mcp'], ['mcp-worker'], ['mcp-execute']):
        if not getattr(sys,'frozen',False):sys.path.insert(0,str(Path(__file__).resolve().parents[1]))
        os.umask(0o077)
        if sys.argv[1] == 'mcp-execute':
            import mcp_runtime
            mcp_runtime.execute()
        else:
            import mcp
            (mcp.worker if sys.argv[1] == 'mcp-worker' else mcp.main)(sys.argv[2:])
    elif sys.argv[1:2]==['tools']:
        if not getattr(sys,'frozen',False):sys.path.insert(0,str(Path(__file__).resolve().parents[1]))
        import team_tools
        team_tools.main(sys.argv[2:])
    else:
        main()
