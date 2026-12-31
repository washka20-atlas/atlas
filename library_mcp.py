"""Local Atlas library operations for the stdio server."""
import json
import os
import plistlib
import re
import subprocess
import sqlite3
import time
import sys
from contextlib import closing
from pathlib import Path
from urllib.parse import quote

import bridge
from macOS import migration, projects, reviews, variants

TEXT = {'type': 'string'}
SIZE = {'type': 'integer', 'minimum': 100, 'maximum': 8192}
FIELDS = {k: TEXT for k in ('id', 'title', 'flow', 'section', 'html', 'workspace_file')}
FIELDS.update(width=SIZE, height=SIZE)
SCREENS = {'type': 'array', 'minItems': 1, 'items': {
    'type': 'object', 'properties': FIELDS, 'required': ['id'],
    'additionalProperties': False, 'oneOf': [{'required': ['html']}, {'required': ['workspace_file']}]
}}
ACTIONS = {'read_board_screen': 'read', 'create_screen_variant': 'create', 'edit_screen_variant': 'edit'}
LINKED = (*ACTIONS, 'get_review_context', 'mark_comment_ready')
INPLACE = ('library_edit', 'library_undo')
WRITES = (*INPLACE, 'library_create', 'library_append', 'library_rename', 'library_variant',
          'create_screen_variant', 'edit_screen_variant', 'mark_comment_ready')


def specs(spec):
    edit = {'board_id': TEXT, 'revision': TEXT}
    return [
        spec('library_list', 'Find local saved Atlas boards by title, including unlinked boards. Returns IDs, paths and revisions.', {'query': TEXT}),
        spec('library_read', 'Inspect a library board by explicit ID, including comments, selection and screen hashes. Pass screen_id for just that screen with HTML.', {'board_id': TEXT, 'screen_id': TEXT}, ['board_id']),
        spec('library_create', 'Create one local board from standalone HTML screens. Supply html or a relative .html workspace_file per screen. Combine path with get_browser_url origin.', {'title': TEXT, 'screens': SCREENS}, ['title', 'screens']),
        spec('library_append', 'Append new standalone screens to an explicit library board in order. Never replaces existing IDs. Get revision via library_read.', {**edit, 'screens': SCREENS}, [*edit, 'screens']),
        spec('library_rename', 'Change the library display title. Requires revision from library_read.', {**edit, 'title': TEXT}, [*edit, 'title']),
        spec('library_edit', 'Edit the original HTML of a personal screen in place. Read board revision and screen hash via library_read first. A conflict requires human review. For a separate copy use library_variant only on request.',
             {**edit, 'screen_id': TEXT, 'expected_sha256': {'type': 'string', 'pattern': '^[0-9a-f]{64}$'}, 'html': TEXT},
             [*edit, 'screen_id', 'expected_sha256', 'html']),
        spec('library_undo', 'Undo one in-place edit of a personal HTML screen. Requires the backup_id returned by library_edit and the current revision and hash. Refuses subsequent changes to this screen.',
             {**edit, 'screen_id': TEXT, 'expected_sha256': {'type': 'string', 'pattern': '^[0-9a-f]{64}$'}, 'backup_id': TEXT},
             [*edit, 'screen_id', 'expected_sha256', 'backup_id']),
        spec('library_variant', 'Create a copy next to the source by ID or edit only an existing variant. Read fresh revision and expected_sha256 via library_read.', {**edit, 'screen_id': TEXT, 'expected_sha256': TEXT, 'action': {'type': 'string', 'enum': ['create', 'edit']}, 'html': TEXT}, [*edit, 'screen_id', 'action', 'expected_sha256'])
    ]


def shared(db, bid):
    if bid.startswith('shared-'):
        return True
    if not db.execute("SELECT 1 FROM sqlite_master WHERE type='table' AND name='team_rooms'").fetchone():
        return False
    return bool(db.execute('SELECT 1 FROM team_rooms WHERE board=?', (bid,)).fetchone())


def info(db, bid):
    if shared(db, bid) or bid.startswith('disk:') or bid == 'board:atlas-desktop-workspace':
        return None
    row = db.execute("""SELECT i.rev,coalesce(m.rev,0),m.body,
        json_extract(cast(i.body as text),'$.title'),json_extract(cast(i.body as text),'$.count')
        FROM records i LEFT JOIN records m ON m.space='library-meta' AND i.k=m.k
        WHERE i.space='items' AND i.k=?""", (bid,)).fetchone()
    if not row:
        return None
    rev, meta_rev, body, title, count = row
    meta = json.loads(body) if body else {}
    if meta.get('trashed') or meta.get('purged'):
        return None
    draft = db.execute("SELECT rev FROM records WHERE space='drafts' AND k=?",
                       ('atlas-library-view:/index.html:' + bid + ':draft',)).fetchone()
    revision = f'{rev}.{meta_rev}' + (f'.{draft[0]}' if draft else '')
    return {'board_id': bid, 'title': meta.get('title') or title, 'count': count,
            'revision': revision, 'path': '/index.html?item=' + quote(bid, safe='')}


def prepare(root, screens):
    if not isinstance(screens, list) or not screens:
        raise ValueError('Нужен список экранов.')
    result = []
    for s in screens:
        if not isinstance(s, dict) or set(s) - FIELDS.keys() or ('html' in s) == ('workspace_file' in s):
            raise ValueError('Для каждого экрана нужен один источник HTML.')
        for key, value in s.items():
            if key in ('width', 'height'):
                if type(value) is not int or not 100 <= value <= 8192:
                    raise ValueError('Размер экрана вне диапазона 100–8192.')
            elif not isinstance(value, str):
                raise ValueError('Ожидается текстовое поле ' + key)
        sid = s.get('id', '')
        if not re.fullmatch(r'[\w-][\w.-]{0,159}', sid) or sid in ('__proto__', 'constructor', 'prototype'):
            raise ValueError('Некорректный ID экрана.')
        if 'workspace_file' in s:
            path = bridge.safe(root, s['workspace_file'])
            if path.suffix.lower() not in ('.html', '.htm') or not path.is_file():
                raise ValueError('Нужен файл HTML внутри рабочей папки.')
            html = path.read_text(encoding='utf-8-sig')
        else:
            html = s['html']
        if not html.strip():
            raise ValueError('Пустой экран ' + sid)
        screen = {k: v for k, v in s.items() if k not in ('html', 'workspace_file')}
        screen.update(file=sid + '.html', title=s.get('title') or bridge.Snapshot(html).title or sid)
        result.append((screen, html))
    return result


def append(snap, batch):
    pkg = snap['package']
    ids = set(projects.screen_index(pkg))
    ids.update(r['screen']['id'] for r in pkg.get('removedScreens', []))
    for screen, html in batch:
        if screen['id'] in ids or screen['file'] in pkg['files']:
            raise ValueError('Экран уже существует: ' + screen['id'])
        ids.add(screen['id'])
        pkg['screens'].append(screen)
        pkg['files'][screen['file']] = html
    projects.checked_snapshot(snap)


def inspect(db, root, board, args):
    bid, path = board['board_id'], board['path']
    if 'screen_id' in args:
        data = variants.run(db, root, bid, path, {'action': 'read', 'screen_id': args['screen_id']})
        screen = data['screen']
        if board['revision'].count('.') == 1 and screen.get('id') == args['screen_id']:
            data['sdk_selection'] = dict(document=bid, screen=screen['id'], title=screen.get('title', screen['file']),
                                         revision=int(board['revision'].split('.')[0]))
        return {**board, **data}
    snap = projects.current(db, root, bid, path)
    pkg = snap['package']
    board['screens'] = [{**s, 'id': sid, 'sha256': variants.digest(pkg['files'][s['file']])}
                        for sid, s in projects.screen_index(pkg).items()]
    board.update(selected=snap['layout'].get('selected'), comments=snap['comments'], notes=snap['notes'])
    if board['comments']:
        projects.annotate(db, root, board, path)
    return board


def execute(db, root, name, args, batch, *, personal_backups=True):
    if name == 'library_list':
        query = args.get('query', '').casefold()
        rows = (info(db, k) for k, in db.execute("SELECT k FROM records WHERE space='items' ORDER BY k"))
        return [r for r in rows if r and query in r['title'].casefold()]
    if name == 'library_create':
        title = reviews.text(args, 'title', 160)
        snap = {'title': title, 'package': {'schema': 1, 'screens': [], 'files': {}},
                'layout': {}, 'comments': [], 'notes': {}}
        append(snap, batch)
        return info(db, projects.restore(db, root, snap, [], title)['id'])
    bid = args['board_id']
    board = info(db, bid)
    if not board:
        raise ValueError('Нет такого активного холста в библиотеке.')
    if name == 'library_read':
        return inspect(db, root, board, args)
    if args['revision'] != board['revision']:
        raise ValueError('Холст изменился. Обновите данные через library_read.')
    snap = projects.current(db, root, bid, board['path'])
    snap['title'] = board['title']
    if name in INPLACE:
        screen = projects.screen_index(snap['package']).get(args['screen_id'])
        if not screen or Path(screen['file']).suffix.lower() not in ('.html', '.htm'):
            raise ValueError('Выберите существующий HTML-экран личной доски.')
        if variants.digest(snap['package']['files'][screen['file']]) != args['expected_sha256']:
            raise ValueError('Экран изменился. Обновите данные через library_read.')
        if name == 'library_undo':
            args = dict(args, html=projects.prior_html(db, bid, args))
        if not args['html'].strip():
            raise ValueError('Нужен HTML экрана.')
        variants.check_inplace(snap['package'], screen, args['html'])
    from macOS import backups
    if personal_backups:backups.before_ai(db, root, bid)
    if name in INPLACE:
        backup = projects.save_edit(db, bid, snap, args['screen_id'], args['html'])
    else:
        backup = projects.save_version(db, bid, 'Перед изменением · ' + board['title'][:130], 'backup', snap, author='MCP')
    extra = {}
    if name in INPLACE:
        extra = variants.run(db, root, bid, board['path'], {**args, 'action': 'edit'}, inplace=True)
    elif name == 'library_rename':
        meta = variants.record(db, 'library-meta', bid) or {'id': bid}
        meta['title'] = reviews.text(args, 'title', 160)
        variants.write(db, 'library-meta', bid, meta)
    elif name == 'library_append':
        append(snap, batch)
        item = variants.record(db, 'items', bid)
        item.update(package=snap['package'], kind='board', count=len(snap['package']['screens']), time=int(time.time()*1000))
        variants.write(db, 'items', bid, item)
    elif name == 'library_variant':
        if args['action'] not in ('edit', 'create') or (args['action'] == 'edit' and 'html' not in args):
            raise ValueError('Укажите create или edit с новым HTML.')
        extra = variants.run(db, root, bid, board['path'], args)
    return {**info(db, bid), **extra, 'backup_id': backup}


def linked(db, root, name, args, journal=None, *, personal_backups=True):
    if name == 'get_review_context':
        if not db.execute("SELECT 1 FROM sqlite_master WHERE name='review_selection'").fetchone():
            return {'selected': None, 'board_id': args.get('board_id'), 'comments': []}
        result = reviews.context(db)
        if result.get('board_id') and shared(db, result['board_id']):
            raise ValueError('Используйте доступ на срок задания.')
        if args.get('board_id') and args['board_id'] != result['board_id']:
            raise ValueError('Этот холст не подключён к MCP.')
        if result.get('selected') and result['comments']:
            projects.annotate(db, root, result, result['selected']['path'])
        return result

    bid = args['board_id']
    if shared(db, bid):
        raise ValueError('Используйте доступ на срок задания.')
    bound = db.execute('SELECT board,body FROM review_selection WHERE slot=1').fetchone()
    if not bound or bound[0] != bid:
        raise ValueError('Выбран другой холст.')
    path = json.loads(bound[1])['path']
    if name == 'mark_comment_ready':
        return projects.submit(db, root, path, args)
    if personal_backups and name != 'read_board_screen' and not (journal and journal.get('result')):
        from macOS import backups
        backups.before_ai(db, root, bid)
    if name == 'edit_screen_variant' and not (journal and journal.get('result')):
        old = projects.current(db, root, bid, path)
        projects.save_version(db, bid, 'Перед правкой · ' + args['screen_id'], 'backup', old, author='MCP')
    return variants.run(db, root, bid, path, {**args, 'action': ACTIONS[name]}, journal=journal)


def run_write(database, request, *, personal_backups=True):
    """The same 0.4 handlers own mutation, backup and operation receipt."""
    import mcp
    name, args = request['name'], request['args']
    workspace = Path(request['workspace'])
    if name not in WRITES or not workspace.is_absolute() or 'operation_id' in args:
        raise ValueError('Недоступная операция с библиотекой.')
    mcp.validate(name, args)
    op = request.get('operation_id')
    if op is not None and (not isinstance(op, str) or not re.fullmatch(r'[A-Za-z0-9._-]{1,128}', op)):
        raise ValueError('Неверный идентификатор операции.')
    try:
        migration.protect(database)
        uri = database.resolve().as_uri() + '?mode=rw'
        with closing(sqlite3.connect(uri, uri=True)) as db, db:
            db.execute('BEGIN IMMEDIATE')
            bid = args.get('board_id')
            if bid and shared(db, bid):
                raise ValueError('Используйте доступ на срок задания.')
            protected=getattr(sys, 'frozen', False) or has_registry(database)
            if protected:
                import mcp_sdk
                mcp_sdk.require_mode(database.parent)
                check_tools(database, name)
            journal = None
            if op:
                fingerprint = projects.signature(request)
                db.execute('CREATE TABLE IF NOT EXISTS legacy_operations(id TEXT PRIMARY KEY, digest TEXT, result BLOB)')
                row = db.execute('SELECT digest,result FROM legacy_operations WHERE id=?', (op,)).fetchone()
                if row:
                    if row[0] != fingerprint:
                        raise ValueError('Идентификатор уже использован для другой операции.')
                    return json.loads(row[1])
                db.execute('CREATE TABLE IF NOT EXISTS legacy_file_intents(id TEXT PRIMARY KEY, digest TEXT, result BLOB)')
                intent = db.execute('SELECT digest,result FROM legacy_file_intents WHERE id=?', (op,)).fetchone()
                if intent and intent[0] != fingerprint:
                    raise ValueError('Идентификатор уже использован для другой операции.')
                if bid == 'board:atlas-desktop-workspace' and name in ('create_screen_variant','edit_screen_variant'):
                    journal = dict(id=op, digest=fingerprint, result=json.loads(intent[1]) if intent else None)
            if name in LINKED:
                result = linked(db, workspace.parent, name, args, journal, personal_backups=personal_backups)
            else:
                batch = prepare(workspace, args['screens']) if 'screens' in args else None
                result = execute(db, workspace.parent, name, args, batch, personal_backups=personal_backups)
            if op:
                if journal:
                    if not db.in_transaction:
                        db.execute('BEGIN IMMEDIATE')
                    db.execute('DELETE FROM legacy_file_intents WHERE id=?', (op,))
                    row = db.execute('SELECT digest,result FROM legacy_operations WHERE id=?', (op,)).fetchone()
                    if row and row[0] == fingerprint:
                        return json.loads(row[1])
                db.execute('INSERT INTO legacy_operations VALUES (?,?,?)', (op, fingerprint, projects.packed(result)))
            if protected and name in INPLACE:
                # Backups and large edits can outlive a permission. Raising here rolls back the edit and its history.
                mcp_sdk.require_mode(database.parent)
                check_tools(database,name)
            return result
    except sqlite3.Error as err:
        raise ValueError('Ошибка локальной библиотеки Атласа: ' + str(err)) from err


def installed_core():
    if getattr(sys, 'frozen', False):
        core = Path(os.environ.get('ATLAS_TRUSTED_CORE') or Path(sys.executable).with_name('atlas-core'))
        if not core.is_file() or core.is_symlink() or not os.access(core, os.X_OK):
            raise ValueError('Встроенное ядро Атласа недоступно.')
        return core
    from desktop_link import installed_app
    app = installed_app((Path.home() / 'Applications', Path('/Applications')))
    if not app:
        return None
    core = app / 'Contents/MacOS/atlas-core'
    if core.is_file() and not core.is_symlink() and os.access(core, os.X_OK):
        return core
    version = plistlib.loads((app / 'Contents/Info.plist').read_bytes()).get('CFBundleShortVersionString', '')
    if not core.exists() and not core.is_symlink() and re.fullmatch(r'0\.[0-4]\.\d+', version):
        return None
    raise ValueError('Встроенное ядро Атласа недоступно.')


def library_path():
    state = Path(os.environ.get('ATLAS_STATE_DIR', Path.home() / 'Library/Application Support/AtlasCanvas'))
    return state.resolve() / 'library.sqlite3'


def plugin_request(database, action, **args):
    core = installed_core()
    if core is None:
        raise ValueError('Ядро Атласа недоступно.')
    try:
        result = subprocess.run([core, database, 'plugins'], input=projects.packed(dict(action=action, **args)),
                                capture_output=True, check=True, timeout=8)
        return json.loads(result.stdout)
    except (ValueError, OSError, subprocess.SubprocessError) as error:
        raise ValueError('Не удалось проверить доступ к инструментам Атласа.') from error


def has_registry(database):
    return any(path.exists() or path.is_symlink() for path in
               (database.parent/'Plugins.sqlite3', database.parent/'Plugins.test.sqlite3'))


def pre_sdk():
    """An installed 0.4 or early 0.5 desktop does not know extension or in-place commands."""
    if getattr(sys, 'frozen', False):
        return False
    from desktop_link import installed_app
    app = installed_app((Path.home() / 'Applications', Path('/Applications')))
    if not app:
        return False
    version = plistlib.loads((app / 'Contents/Info.plist').read_bytes())['CFBundleShortVersionString']
    return bool(re.fullmatch(r'0\.(?:[0-4]\.\d+|5\.[0-3])', version))


def check_tools(database, name):
    from mcp_sdk import Failure
    if installed_core() is None:
        desktop = Path.home()/'Library/Application Support/AtlasCanvas'
        if has_registry(database) or (sys.platform == 'darwin' and database.parent == desktop.resolve() and not pre_sdk()):
            raise Failure('denied', 'Недоступно ядро для проверки прав.', 'Проверьте установку Атласа.')
        return {}
    flags = plugin_request(database, 'services')
    if not isinstance(flags, dict) or flags.get('tools') is not True:
        raise Failure('denied', 'Инструменты выключены на этом Mac.', 'Включите пакет atlas.tools в настройках.')
    if name in ('get_review_context', 'mark_comment_ready') and flags.get('discussions') is not True:
        raise Failure('denied', 'Обсуждения выключены на этом Mac.', 'Включите пакет atlas.discussions.')
    return flags


def call(workspace, name, args):
    database = library_path()
    if name not in WRITES:flags=check_tools(database,name)
    if not database.is_file():
        if name == 'library_list':
            return []
        if name == 'get_review_context':
            return {'selected': None, 'board_id': args.get('board_id'), 'comments': []}
        raise ValueError('Сначала откройте Атлас для создания библиотеки.')
    if name in WRITES:
        request = dict(workspace=str(workspace), name=name, args=args.copy())
        if 'operation_id' in args:
            request['operation_id'] = request['args'].pop('operation_id')
        core = installed_core()
        if core is None:
            check_tools(database, name)
            return run_write(database, request)
        process = subprocess.run([core, database, 'legacy-write'], input=projects.packed(request),
                                 capture_output=True, timeout=60)
        if process.returncode:
            raise ValueError('Ядро не подтвердило запись. Проверьте состояние библиотеки.')
        response = json.loads(process.stdout)
        if 'error' in response:
            raise ValueError(response['error'])
        return response['result']

    try:
        with closing(sqlite3.connect(database.as_uri() + '?mode=ro', uri=True)) as db, db:
            db.execute('BEGIN')
            if name in LINKED:
                return linked(db, workspace.parent, name, args)
            result=execute(db, workspace.parent, name, args, None)
            if name in ('library_list','library_read') and pre_sdk():
                # The installed legacy writer accepts only the item and metadata revisions.
                for board in result if isinstance(result,list) else [result]:
                    if 'revision' in board:
                        board['revision']='.'.join(board['revision'].split('.')[:2])
            if name=='library_read' and 'comments' in result and not flags.get('discussions',True):
                result.update(comments=[],notes={})
            return result
    except sqlite3.Error as err:
        raise ValueError('Ошибка локальной библиотеки Атласа: ' + str(err)) from err
