"""Opt-in local diagnostic journal. Never format exceptions or record request payloads."""
import json
import os
from pathlib import Path
import platform
import re
import sqlite3
import sys
import time
from contextlib import closing
from datetime import datetime, timezone

LIMIT = 400


def release_version():
    root=Path(sys.executable).resolve().parent.parent/'Resources' if getattr(sys,'frozen',False) else Path(__file__).parent
    try:
        version=json.loads((root/'ReleaseNotes.json').read_bytes())['version']
        if isinstance(version,str) and re.fullmatch(r'\d{1,6}\.\d{1,6}\.\d{1,6}',version):return version
    except (OSError,ValueError,TypeError,KeyError):
        return 'dev'
    return 'dev'


VERSION = release_version()
AREAS = frozenset('app ui api storage network relay sync canvas assistant updates mcp'.split())
STATES = frozenset('info done progress failed retry paused'.split())
CODES = frozenset('''
    network offline interrupted timeout http permission forbidden unauthorized revoked pin tls
    handshake protocol invalid invalid_request invalid_url unavailable storage_full too_large
    exception exit cancelled cancelled_by_user ok unknown conflict lease rate_limited readOnly
    not_found wrong_host invalid_code wrong_type failed disabled paused snapshot_pending
    disk_full readonly access io missing connection closed check launch malformed transfer apply install epoch
    TypeError ReferenceError RangeError SyntaxError Error AbortError QuotaExceededError
'''.split())
ACTIONS = frozenset('''
    debug start stop launch exit read write load save render open close update error crash status
    bridge tool request pull push connect transfer apply validate receive send handshake sync pair
    discovery relay_scan relay_select relay_switch resolve health measure setup_plan internet_start
    internet_stop internet_reconnect direct_start direct_stop server_check share peek join accept
    reject revoke dashboard settings state profile message thread ask retry preview job answer tasks
    model_check model_probe model_save model_remove claude_login auto permission rules repo_save
    invite lock unlock variant review project items backups backup restore export import intro
    recent views layouts notes library-meta drafts preferences tools import_workspace workspace
    get_review_context read_board_screen create_screen_variant edit_screen_variant mark_comment_ready
    get_browser_url list_screens read_screen put_screen graph get_view show_screen export_html
    library_list library_read library_append library_variant library_create library_rename
    unhandledrejection download notification navigate check install window subprocess watch
    list select pause fetch stream reconnect delivery replay resume snapshot append merge
'''.split())
NUMBERS = frozenset('seq after offset total attempt status bytes latest received sent elapsed_ms ping loss errno line column http_status part parts count'.split())
NODES = ('eu','use','usw','ap','auto')
MODULES = frozenset('''
    team_sync team_store transport pull_cache team_executor team_jobs team_changes team_settings
    team_tokens collaboration providers backups reviews variants projects mcp library_mcp
    team_tools threads direct internet_link gateways relay_monitor host live_activity onboarding
    bridge sandbox_changes catalog atlas_debug macOS
'''.split())
CLIENTS = frozenset('''
    index.html library.html library.js atlas-host.js atlas-review.js team.js connect.js workspace.js
    preferences.js navigation.js activity.js live.js chat.js chat-feed.js board-nav.js locale.js
    setup.js setup-lesson.js setup-art.js mentions.js library-feed.js model-picker.js tasks.js hub.js
    updates.js diagnostics.js atlas-debug.js main.swift Updates.swift
'''.split())


def choice(value, options, fallback):
    return value if type(value) is str and value in options else fallback


def safe_frames(exc):
    frames=[]
    for _ in range(3):
        if exc is None:
            break
        tb=exc.__traceback__
        while tb:
            code=tb.tb_frame.f_code
            source=Path(code.co_filename).stem
            if source in MODULES and re.fullmatch(r'[A-Za-z_][A-Za-z_0-9]{0,62}',code.co_name):
                frames.append(f'{source}.{code.co_name}:{tb.tb_lineno}')
            tb=tb.tb_next
        exc=exc.__cause__
    return frames[-10:]


def diagnosis(exc):
    if type(exc).__name__=='_Failure':
        label=str(exc)
        for prefix,kind in (
                ('Сервис не принял ключ','unauthorized'),('Сервис запретил','forbidden'),
                ('Достигнут лимит','rate_limited'),('Время ожидания','timeout'),
                ('Программа не подтвердила вход','unauthorized'),('Claude Code не видит вход','unauthorized'),
                ('Запрос отменён','cancelled'),('Программа не смогла связаться','network'),
                ('macOS запретила','permission'),('Не найден','missing'),
                ('Сервис отклонил запрос','http'),('Программа завершилась','exit'),
                ('Не удалось проверить защищённое соединение','tls')):
            if label.startswith(prefix):return kind
    code=getattr(exc,'code',None)
    if type(code) is str and code in CODES:return code
    if isinstance(exc,TimeoutError):return 'timeout'
    if isinstance(exc,PermissionError):return 'permission'
    if isinstance(exc,FileNotFoundError):return 'missing'
    if isinstance(exc,ConnectionError):return 'network'
    if isinstance(exc,sqlite3.Error):return 'io'
    if isinstance(exc,OSError):return 'disk_full' if exc.errno==28 else 'io'
    if isinstance(exc,(ValueError,TypeError,KeyError)):return 'invalid'
    return 'exception'


def client_frames(value):
    if not isinstance(value,list):return []
    frames=[]
    for frame in value[:10]:
        if not isinstance(frame,str) or len(frame)>96:continue
        name,sep,position=frame.partition(':')
        if sep and name in CLIENTS and re.fullmatch(r'[0-9]{1,6}(:[0-9]{1,6})?',position):
            frames.append(frame)
    return frames


def event(area,action,state,fields,exc=None):
    item=dict(at=int(time.time()*1000),area=choice(area,AREAS,'app'),
              action=choice(action,ACTIONS,'request'),state=choice(state,STATES,'failed'))
    for key in NUMBERS:
        n=fields.get(key)
        if type(n) is int and 0<=n<2**53:item[key]=n
    code=choice(fields.get('code'),CODES,None)
    if exc is not None:
        code=code or diagnosis(exc)
        err=getattr(exc,'errno',None)
        if type(err) is int and 0<err<65536:item['errno']=err
        item['exception']=next((cls.__name__ for cls in type(exc).__mro__
                                if cls.__module__ in ('builtins','sqlite3','ssl','http.client','transport','providers')
                                and cls not in (Exception,BaseException,object)),'Exception')
    if code:item['code']=code
    trace=safe_frames(exc) if exc is not None else client_frames(fields.get('trace'))
    if trace:item['trace']=trace
    relay=choice(fields.get('relay'),NODES,None)
    if relay:item['relay']=relay
    return item


class DebugLog:
    def __init__(self,folder):
        self.path=Path(folder)/'diagnostics.sqlite3'
        self.available=True

    def _connect(self,create=False):
        if create:
            fd=os.open(self.path,os.O_CREAT|os.O_WRONLY|os.O_NOFOLLOW,0o600)
            os.close(fd)
        if self.path.is_symlink():raise ValueError('Недоступная папка диагностики.')
        return sqlite3.connect(self.path.resolve().as_uri()+'?mode=rw',uri=True,timeout=.4)

    def set(self,enabled):
        if type(enabled) is not bool:raise ValueError('Выберите режим отладки.')
        with closing(self._connect(create=True)) as db,db:
            db.execute('CREATE TABLE IF NOT EXISTS events (id INTEGER PRIMARY KEY, entry TEXT NOT NULL)')
            db.execute('PRAGMA user_version='+str(int(enabled)))
        if enabled:self.record('app','debug','info')

    def record(self,area,action,state='failed',exc=None,**fields):
        try:
            if not self.available or not self.path.is_file():return
            with closing(self._connect()) as db,db:
                db.execute('BEGIN IMMEDIATE')
                if db.execute('PRAGMA user_version').fetchone()[0]!=1:return
                item=event(area,action,state,fields,exc)
                row=db.execute('INSERT INTO events(entry) VALUES(?)',(json.dumps(item,separators=(',',':')),))
                db.execute('DELETE FROM events WHERE id<=?',(row.lastrowid-LIMIT,))
        except (sqlite3.Error,OSError,ValueError):
            # Diagnostics must not replace the error that the original caller is handling.
            return

    def snapshot(self,clear=False):
        result=dict(enabled=False,version=VERSION,events=[])
        if not self.path.exists():return result
        with closing(self._connect()) as db,db:
            if clear:db.execute('DELETE FROM events')
            result['enabled']=db.execute('PRAGMA user_version').fetchone()[0]==1
            if not clear:
                result['events']=[dict(json.loads(body),id=i) for i,body in db.execute(
                    'SELECT id,entry FROM events ORDER BY id DESC LIMIT ?',(LIMIT,))][::-1]
        return result

    def command(self,args):
        action=args.get('action')
        if action=='debug_event':
            self.record(choice(args.get('area'),('app','ui','updates','canvas','network'),'ui'),
                        args.get('operation'),code=args.get('code'),trace=args.get('trace'),
                        status=args.get('status'),line=args.get('line'))
            return {'ok':True}
        if action=='debug_set':self.set(args.get('enabled'))
        if action not in ('debug_set','debug_status','debug_clear','debug_report'):
            raise ValueError('Неизвестная команда диагностики.')
        result=self.snapshot(action=='debug_clear')
        if action=='debug_report':result.update(report(result['events']))
        return result


def report(rows):
    version=platform.mac_ver()[0]
    system='macOS '+version if re.fullmatch(r'[0-9.]{1,16}',version) else sys.platform
    cpu=choice(platform.machine(),('arm64','x86_64','aarch64'),'other')
    heading=f'Atlas {VERSION} | {system} | {cpu}'
    def line(e):
        utc=datetime.fromtimestamp(e['at']/1000,timezone.utc).isoformat(timespec='milliseconds')
        fields=' '.join(f'{k}={v}' for k,v in e.items() if k in NUMBERS or k in ('code','relay','exception'))
        parts=[f"{utc} #{e['id']} {e['area']}.{e['action']} {e['state']} {fields}".rstrip()]
        if e.get('trace'):parts.append('  '+' > '.join(e['trace']))
        return '\n'.join(parts)
    text='\n'.join([heading+' | UTC',*map(line,rows)])
    # The GitHub draft travels in a URL. Never include log lines, traces or identifiers.
    recent=next((r for r in reversed(rows) if r['state'] in ('failed','retry','paused')),None)
    problem=None
    body=heading
    if recent:
        problem=dict(area=choice(recent.get('area'),AREAS,'app'),
                     action=choice(recent.get('action'),ACTIONS,'request'),
                     code=choice(recent.get('code'),CODES,'unknown'))
        body+='\n{area}.{action} · {code}'.format(**problem)
    return dict(report=text,issue=body,problem=problem)
