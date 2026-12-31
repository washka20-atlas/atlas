#!/usr/bin/env python3
"""Local stdio MCP for one Atlas workspace. No listeners, window control or application launch."""
import hashlib
import json
import re
import sys
import os
import select
import subprocess
import time
import fcntl
from pathlib import Path
import bridge
import library_mcp
import mcp_sdk
import desktop_link

ROOT=bridge.HERE/'workspace'
TEXT={'type':'string'}
def spec(name,description,props=None,required=()):
    return {'name':name,'description':description,'inputSchema':{'type':'object','properties':props or {},'required':list(required),'additionalProperties':False}}
TOOLS=library_mcp.specs(spec)+[
    spec('read_board_screen','Read HTML and SHA of a screen on the explicitly linked board.',{k:TEXT for k in ('board_id','screen_id')},['board_id','screen_id']),
    spec('create_screen_variant','Create an independent variant next to the source on the linked board. Optional html supplies the revised design.',{k:TEXT for k in ('board_id','screen_id','expected_sha256','html')},['board_id','screen_id','expected_sha256']),
    spec('edit_screen_variant','Update only a variant on the linked board using its current hash.',{k:TEXT for k in ('board_id','screen_id','expected_sha256','html')},['board_id','screen_id','expected_sha256','html']),
    spec('mark_comment_ready','Mark an open comment on the linked board as ready for human review. Use board_id, note_id and revision from get_review_context. Supply variant_id to select the exact proposed screen and expected_sha256 from read_board_screen.',{k:TEXT for k in ('board_id','note_id','revision','variant_id','expected_sha256','summary')},['board_id','note_id','revision']),
    spec('get_review_context','Read the explicitly linked Atlas board and its element comments, even after the app closes. Optional board_id must match the linked board. File editing tools operate only on the configured workspace.',{'board_id':TEXT}),
    spec('get_browser_url','Get the local URLs of the Atlas library, examples and the local workspace. Only when Atlas is already running. Never starts the app.'),
    spec('list_screens','List screen IDs, files, titles, flows and sections.'),
    spec('read_screen','Read a snapshot and its sha256 for an update.',{'id':TEXT},['id']),
    spec('put_screen','Create a snapshot or replace its HTML. Updating requires the sha256 from read_screen. Optional title, flow, section and url update its metadata.',{k:TEXT for k in ('id','html','title','flow','section','url','expected_sha256')},['id','html']),
    spec('graph','Return directed transitions from data-proto-goto and any validation errors.'),
    spec('get_view','Read the last selection, camera, prototype, theme and positions saved by the connected browser.'),
    spec('export_html','Write a portable HTML next to the board in exports/.',{'name':TEXT},['name'])
]
for definition in TOOLS:
    if definition['name'] in library_mcp.WRITES:
        definition['inputSchema']['properties']['operation_id'] = {
            'type':'string', 'pattern':r'^[A-Za-z0-9._-]{1,128}$',
            'description':'Use a unique ID per write. Reuse it only to retry the same request.'}

def sha(text):return hashlib.sha256(text.encode()).hexdigest()
def validate(name,args):
    spec_=next((t for t in TOOLS if t['name']==name),None)
    if not spec_:raise ValueError('Unknown tool')
    mcp_sdk.validate(spec_['inputSchema'],args)
    if args.get('board_id','').startswith('shared-'):raise ValueError("Используйте доступ на срок задания.")


def available():
    database = library_mcp.library_path()
    try:
        mcp_sdk.require_mode(database.parent)
        flags = library_mcp.check_tools(database, None)
    except mcp_sdk.Failure:
        return []
    hidden = () if flags.get('discussions', True) else ('get_review_context', 'mark_comment_ready')
    if library_mcp.pre_sdk():
        hidden += library_mcp.INPLACE
    tools = [item for item in TOOLS if item['name'] not in hidden]
    for package in mcp_sdk.packages(database):
        tools.extend(spec for _, _, spec in mcp_sdk.descriptions(package) if spec)
    return tools


def tool(name,args):
    database = library_mcp.library_path()
    def authorize():
        mcp_sdk.require_mode(database.parent)
        library_mcp.check_tools(database,name)
    authorize()
    if name in library_mcp.INPLACE and library_mcp.pre_sdk():
        raise mcp_sdk.Failure('unavailable', 'Правка оригинала требует Атлас 0.5.4.', 'Обновите Атлас.')
    if name == 'show_screen':
        raise mcp_sdk.Failure('manual', 'MCP не управляет фокусом и воспроизведением.',
                              'Передайте пользователю ссылку из get_browser_url, если Атлас уже открыт.')
    if not any(t['name'] == name for t in TOOLS):
        return mcp_sdk.invoke(database,name,args)
    validate(name,args)
    if name.startswith('library_') or name in library_mcp.LINKED:
        return library_mcp.call(ROOT,name,args)
    if name in ('put_screen','export_html'):
        from macOS import migration
        if ROOT in (database.parent/'Local/workspace',migration.legacy_workspace(database)):
            migration.protect(database)
    if name=='get_browser_url':
        origin = desktop_link.running_origin(database.parent)
        if not origin:
            raise mcp_sdk.Failure('unavailable', 'Приложение Атлас закрыто.',
                                  'Используйте library_list и library_read без запуска приложения.')
        return desktop_link.urls(origin)
    with (ROOT/'.atlas.lock').open('a') as lock:
        fcntl.flock(lock,fcntl.LOCK_EX if name in ('put_screen','export_html') else fcntl.LOCK_SH)
        authorize()
        m=bridge.read(ROOT/'screens.json')
        if isinstance(m,list):m={'screens':m}
        rows=bridge.screens(ROOT,m)
        sid=args.get('id');s=next((x for x in rows if x['id']==sid),None)
        if name=='list_screens':return [{k:v for k,v in x.items() if k!='targets'} for x in rows]
        if name=='graph':return {'edges':[{'from':x['id'],'to':t} for x in rows for t in x['targets']],'errors':bridge.issues(ROOT,m,rows)}
        if name=='get_view':
            path=ROOT/'canvas-view.json'
            return bridge.read(path) if path.exists() else {'status':'no_view_saved'}
        if name=='read_screen':
            if not s:raise ValueError('Unknown screen')
            html=bridge.safe(ROOT,s['file']).read_text(encoding='utf-8-sig')
            return {'screen':s,'html':html,'sha256':sha(html)}
        if name=='export_html':
            stem=args['name']
            if not re.fullmatch(r'[\w .-]{1,100}',stem) or stem in ('.','..'):raise ValueError('Invalid file name')
            errors=bridge.issues(ROOT,m,rows)
            if errors:raise ValueError(str(errors))
            destination=ROOT.parent/'exports'/(stem+'.html')
            bridge.pack(bridge.bundle(ROOT,m,rows),destination,before_write=authorize)
            return {'path':str(destination)}
        if name!='put_screen':raise ValueError('Неизвестная команда.')
        if not sid or not re.fullmatch(r'[\w.-]+',sid) or sid in ('.','..'):raise ValueError('Invalid screen ID')
        html=args['html']
        if not html.strip():raise ValueError('Empty HTML')
        rel=s['file'] if s else 'screens/'+sid+'.html'
        path=bridge.safe(ROOT,rel)
        if s:
            if args.get('expected_sha256')!=sha(path.read_text(encoding='utf-8-sig')):raise ValueError('Source changed or expected_sha256 missing. Read the screen again.')
        elif path.exists() or 'expected_sha256' in args:raise ValueError('File exists or target changed.')
        entry=next((x for x in m['screens'] if x['file']==rel),None)
        if entry is None:
            entry={k:v for k,v in (s or {}).items() if k!='targets'}
            entry.update(id=sid,file=rel);m['screens'].append(entry)
        for k in ('title','flow','section','url'):
            if k in args:entry[k]=args[k]
        authorize()
        bridge.atomic(path,html);bridge.dump(ROOT/'screens.json',m)
        return {'id':sid,'file':rel,'sha256':sha(html)}
def report_failure(name,exc):
    from macOS.atlas_debug import DebugLog
    state=Path(os.environ.get('ATLAS_STATE_DIR',Path.home()/'Library/Application Support/AtlasCanvas'))
    DebugLog(state).record('mcp',name,exc=exc)


def failure(name, err):
    report_failure(name, err)
    if isinstance(err, mcp_sdk.Failure):
        code, message, step = err.code, str(err), err.step
    elif any(marker in str(err) for marker in ('изменил', 'changed', 'обновите версию')):
        code, message = 'stale', str(err)
        step = 'Прочитайте данные заново и согласуйте конфликт с пользователем до записи.'
    elif isinstance(err, (OSError, subprocess.SubprocessError)):
        code, message = 'unavailable', 'Не подтверждён результат операции.'
        step = 'Проверьте состояние цели. Для повтора записи используйте прежний operation_id.'
    else:
        code, message, step = 'invalid', str(err), 'Сверьте параметры со схемой инструмента.'
    data = dict(code=code, message=message, next=step)
    return dict(isError=True, content=[dict(type='text', text=json.dumps(data, ensure_ascii=False))])


def respond(msg):
    method=msg.get('method');rid=msg.get('id')
    if rid is None:return
    if method=='initialize':
        requested=msg.get('params',{}).get('protocolVersion')
        version=requested if requested in ('2024-11-05','2025-03-26','2025-06-18','2025-11-25') else '2025-11-25'
        result={'protocolVersion':version,'capabilities':{'tools':{'listChanged':True}},'serverInfo':{'name':'atlas','version':'1.2'}}
    elif method=='tools/list':
        try:
            result = {'tools': available()}
        except (ValueError, OSError, TypeError, KeyError) as err:
            report_failure('tools', err)
            return dict(jsonrpc='2.0', id=rid, error=dict(code=-32603, message='Не удалось проверить пакеты Атласа.'))
    elif method=='ping':result={}
    elif method=='tools/call':
        p = msg.get('params')
        name = p.get('name') if isinstance(p,dict) else None
        try:
            if not isinstance(name, str) or not name:
                raise ValueError('Запрос не содержит имя инструмента.')
            value=tool(name,p.get('arguments',{}))
            result={'content':[{'type':'text','text':json.dumps(value,ensure_ascii=False)}]}
            if not any(t['name'] == name for t in TOOLS):
                result['structuredContent'] = value
        except (ValueError,OSError,KeyError,TypeError,subprocess.SubprocessError) as err:
            result=failure(name,err)
    else:return {'jsonrpc':'2.0','id':rid,'error':{'code':-32601,'message':'Method not found'}}
    return {'jsonrpc':'2.0','id':rid,'result':result}


def unique(pairs):
    value = dict(pairs)
    if len(value) != len(pairs):
        raise ValueError('Повтор поля JSON.')
    return value


def request(line):
    try:
        msg = json.loads(line, object_pairs_hook=unique)
        if (not isinstance(msg, dict) or msg.get('jsonrpc', '2.0') != '2.0'
                or not isinstance(msg.get('method'), str) or not isinstance(msg.get('params', {}), dict)):
            raise ValueError('Неверный запрос.')
        return respond(msg)
    except (ValueError, TypeError, AttributeError, RecursionError) as exc:
        report_failure('request', exc)
        return dict(jsonrpc='2.0', id=None, error=dict(code=-32700, message='Invalid JSON-RPC request'))


def worker(argv):
    global ROOT
    ROOT = Path(argv[0]).resolve()
    for line in sys.stdin.buffer:
        print(json.dumps(request(line)), flush=True)


IDLE_SECONDS = 60
POLL_SECONDS = 2


def lines(stream):
    """Yield ticks even when stdio is idle. Handle multiple messages in one read."""
    buf = bytearray()
    while True:
        if not select.select([stream], [], [], POLL_SECONDS)[0]:
            yield None
            continue
        chunk = os.read(stream.fileno(), 65536)
        if not chunk:
            if buf:
                yield bytes(buf)
            return
        buf.extend(chunk)
        while (end := buf.find(b'\n')) >= 0:
            yield bytes(buf[:end])
            del buf[:end+1]


class Session:
    """The client owns stdio. Only the request processor has an idle lifetime."""
    def __init__(self):
        self.state = library_mcp.library_path().parent
        self.process = None
        self.last = time.monotonic()
        self.stamp = None
        self.tools = None
        self.initialized = False
        self.refresh()

    def start(self):
        if self.process is None or self.process.poll() is not None:
            args = ([sys.executable, 'mcp-worker'] if getattr(sys, 'frozen', False)
                    else [sys.executable, '-B', str(Path(__file__).resolve()), '--worker'])
            self.process = subprocess.Popen([*args, str(ROOT)], stdin=subprocess.PIPE, stdout=subprocess.PIPE)

    def close(self):
        if self.process:
            self.process.stdin.close()
            self.process.wait()
            self.process.stdout.close()
            self.process = None

    def refresh(self):
        try:
            mode = mcp_sdk.mode(self.state)
            if self.stamp != mcp_sdk.registry_stamp(self.state) or mode == 'app-only':
                current = available()
                if self.initialized and current != self.tools:
                    print(json.dumps(dict(jsonrpc='2.0', method='notifications/tools/list_changed')), flush=True)
                self.tools = current
                self.stamp = mcp_sdk.registry_stamp(self.state)
            if not self.tools or (mode == 'on-demand' and time.monotonic() - self.last >= IDLE_SECONDS):
                self.close()
            elif mode in ('always', 'app-only'):
                self.start()
        except (ValueError, OSError, TypeError, KeyError) as exc:
            self.close()
            report_failure('tools', exc)

    def handle(self, line):
        if line is None:
            self.refresh()
            return
        try:
            msg = json.loads(line, object_pairs_hook=unique)
        except (ValueError, RecursionError):
            return request(line)
        if isinstance(msg,dict) and msg.get('method') == 'notifications/initialized':
            self.initialized = True
        if not isinstance(msg,dict) or msg.get('method') != 'tools/call':
            return request(line)
        self.last = time.monotonic()
        try:
            mcp_sdk.require_mode(self.state)
            self.start()
            self.process.stdin.write(line+b'\n')
            self.process.stdin.flush()
            return json.loads(self.process.stdout.readline())
        except (ValueError, OSError) as exc:
            self.close()
            return dict(jsonrpc='2.0', id=msg.get('id'), result=failure('tool', exc))


def main(argv):
    global ROOT
    if argv:
        ROOT = Path(argv[0]).expanduser().resolve()
    session = Session()
    try:
        for line in lines(sys.stdin.buffer):
            response = session.handle(line)
            if response:
                print(json.dumps(response,ensure_ascii=False),flush=True)
    finally:
        session.close()


if __name__=='__main__':
    if sys.argv[1:2] == ['--worker']:
        worker(sys.argv[2:])
    else:
        main(sys.argv[1:])
