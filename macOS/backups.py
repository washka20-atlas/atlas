"""Local copies of personal library items. Only the portable project format leaves SQLite."""
import hashlib
import json
import os
import re
import sqlite3
import stat
import threading
import time
import unicodedata
from contextlib import contextmanager
from pathlib import Path
from urllib.parse import quote
from uuid import uuid4

if __package__:
    from . import projects, sandbox_changes, variants
else:
    import projects, sandbox_changes, variants

SETTINGS = 'project-backups'
REVISIONS = 'project-backup-revisions'
DEFAULTS = dict(enabled=False, interval=15, limit=10, beforeAI=True)
INTERVALS = (5, 15, 30, 60)
LIMITS = (5, 10, 20)
MAX_FILE = 63 * 1024 * 1024
MAX_BYTES = 256 * 1024 * 1024
MAX_FILES = 200
PATTERN = re.compile(r'(\d{19})-([a-f0-9]{24})-(auto|manual|before)-([a-f0-9]{64})-(.*)\.atlas\.json')
ERROR = 'Не все копии сохранены. Проверьте свободное место и доступ к папке Backups.'
SENSITIVE = 'Пропущен проект с возможными секретами. Проверьте файлы, заметки и комментарии.'
TOO_LARGE = 'Для резервной копии проект с историей должен занимать не больше 63 МБ.'
DAMAGED = 'Копия недоступна или повреждена. Исходный проект не изменён.'
QUOTA = 'Достигнут общий лимит копий. Для новой копии не хватает места. Последние копии других проектов сохранены.'


# The local MCP also opens pre-collaboration libraries under the system Python.
def has_table(db, name):
    return db.execute("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?", (name,)).fetchone() is not None


def local(db, key):
    row = db.execute('SELECT body FROM team_local WHERE k=?', (key,)).fetchone()
    return json.loads(row[0]) if row else {}


def save_local(db, key, value):
    db.execute('INSERT OR REPLACE INTO team_local VALUES(?,?)', (key, projects.packed(value)))


def now():
    return int(time.time() * 1000)


def settings(db):
    return {**DEFAULTS, 'revision':0, 'checked':None, 'error':'', **local(db, SETTINGS)}


def validate(obj):
    if (set(obj) - {'revision'} != set(DEFAULTS) | {'action'} or type(obj.get('revision',0)) is not int
            or type(obj['enabled']) is not bool
            or type(obj['beforeAI']) is not bool
            or type(obj['interval']) is not int or obj['interval'] not in INTERVALS
            or type(obj['limit']) is not int or obj['limit'] not in LIMITS):
        raise ValueError('Проверьте параметры резервных копий.')
    return {key: obj[key] for key in DEFAULTS}


def eligible(db, board):
    if not board or board.startswith(('shared-', 'disk:')) or board == 'board:atlas-desktop-workspace':
        return False
    if has_table(db, 'team_rooms') and db.execute('SELECT 1 FROM team_rooms WHERE board=?', (board,)).fetchone():
        return False
    mark = variants.record(db, 'library-meta', board) or {}
    return not (mark.get('purged') or mark.get('trashed')) and db.execute(
        "SELECT 1 FROM records WHERE space='items' AND k=?", (board,)).fetchone() is not None


def revisions(db):
    """Compare small revision counters once per interval, never load every project's HTML."""
    items = {key: [rev, message] for key, rev, message in db.execute(
        """SELECT k,rev,(SELECT seq FROM team_feed WHERE board=records.k AND kind='message'
                         ORDER BY seq DESC LIMIT 1) FROM records WHERE space='items'""")}
    prefix = 'atlas-library-view:/index.html:'
    for space, key, rev in db.execute(
            "SELECT space,k,rev FROM records WHERE space IN ('library-meta','layouts','notes') ORDER BY space,k"):
        if space == 'notes':
            board = json.loads(key)[0]
        elif space == 'layouts':
            if not key.startswith(prefix):
                continue
            board = key[len(prefix):].split(':view:', 1)[0]
        else:
            board = key
        if board in items:
            items[board].append((space, key, rev))
    for board, rid, rev in db.execute(
            "SELECT board,id,json_extract(CAST(body AS TEXT),'$.revision') FROM review_comments ORDER BY id"):
        if board in items:
            items[board].append((rid, rev))
    for board, count, last in db.execute('SELECT board,count(*),max(rowid) FROM project_versions GROUP BY board'):
        if board in items:
            items[board].append((count, last))
    return {key: projects.signature(values) for key, values in items.items()}


@contextmanager
def directory(db, create=False):
    base = db.execute('PRAGMA database_list').fetchone()[2]
    if not base:
        raise ValueError(ERROR)
    folder = Path(base).parent / 'Backups'
    if create:
        folder.mkdir(mode=0o700, exist_ok=True)
    try:
        fd = os.open(folder, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
    except FileNotFoundError:
        if create:
            raise
        yield None
        return
    try:
        info = os.fstat(fd)
        if info.st_uid != os.getuid() or info.st_mode & 0o077:
            raise ValueError(ERROR)
        yield fd
    finally:
        os.close(fd)


def entries(fd):
    found = []
    if fd is None:
        return found
    for name in os.listdir(fd):
        match = PATTERN.fullmatch(name)
        if not match:
            continue
        try:
            info = os.stat(name, dir_fd=fd, follow_symlinks=False)
        except FileNotFoundError:
            continue
        if not stat.S_ISREG(info.st_mode) or info.st_nlink != 1 or info.st_uid != os.getuid():
            continue
        stamp, group, kind, digest, title = match.groups()
        found.append(dict(name=name, id=stamp+'-'+digest, group=group, kind=kind, digest=digest,
                          title=unicodedata.normalize('NFC', title), at=int(stamp)//1_000_000, size=info.st_size))
    return sorted(found, key=lambda row: row['id'], reverse=True)


def obsolete(copies, limit):
    """Reserve each project's latest copy before allocating space to older revisions."""
    kept = {}
    older = []
    total = 0
    for row in copies:
        if row['group'] in kept:
            older.append(row)
        else:
            kept[row['group']] = 1
            total += row['size']
    used = len(kept)
    if used > MAX_FILES or total > MAX_BYTES:
        raise ValueError(QUOTA)
    discard = []
    for row in older:
        group = row['group']
        if kept[group] >= limit or used >= MAX_FILES or total + row['size'] > MAX_BYTES:
            discard.append(row['name'])
        else:
            total += row['size']
            used += 1
            kept[group] += 1
    return discard


def write_archive(fd, group, archive, kind, limit):
    # All writers hold the library write transaction, so an earlier partial file is abandoned.
    for candidate in os.listdir(fd):
        if re.fullmatch(r'\.atlas-writing-[a-f0-9]{32}\.tmp', candidate):
            os.unlink(candidate, dir_fd=fd)
    name = '.atlas-writing-' + uuid4().hex + '.tmp'
    digest = hashlib.sha256()
    size = 0
    stream = os.open(name, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o600, dir_fd=fd)
    try:
        with os.fdopen(stream, 'wb') as out:
            encoder = json.JSONEncoder(ensure_ascii=False, separators=(',', ':'), allow_nan=False)
            for block in encoder.iterencode(archive):
                raw = block.encode()
                size += len(raw)
                if size > MAX_FILE:
                    raise ValueError(TOO_LARGE)
                digest.update(raw)
                out.write(raw)
            out.flush()
            os.fsync(out.fileno())
        copies = entries(fd)
        latest = next((c for c in copies if c['group'] == group), None)
        if kind == 'auto' and latest and latest['size'] == size and latest['digest'] == digest.hexdigest():
            return False, latest['id']
        discard = obsolete([{'group':group, 'size':size}, *copies], limit)
        stamp = max(time.time_ns(), int(copies[0]['id'][:19]) + 1 if copies else 0)
        title = re.sub(r'[/\\:\x00-\x1f]', '-', archive['project']['title'])
        title = unicodedata.normalize('NFD', title).encode()[:108].decode('utf-8', 'ignore')
        target = f'{stamp}-{group}-{kind}-{digest.hexdigest()}-{title}.atlas.json'
        os.replace(name, target, src_dir_fd=fd, dst_dir_fd=fd)
        for expired in discard:
            os.unlink(expired, dir_fd=fd)
        return True, f'{stamp}-{digest.hexdigest()}'
    finally:
        try:
            os.unlink(name, dir_fd=fd)
        except FileNotFoundError:
            pass


def check_private(value):
    if isinstance(value, dict):
        for key, child in value.items():
            if sandbox_changes._PRIVATE.search(key) or sandbox_changes._KEY.search(key):
                raise ValueError(SENSITIVE)
            check_private(child)
    elif isinstance(value, list):
        for child in value:
            check_private(child)
    elif isinstance(value, str) and sandbox_changes._KEY.search(value):
        raise ValueError(SENSITIVE)


def snapshot(db, root, board):
    if not eligible(db, board):
        return None
    path = '/index.html?item=' + quote(board, safe='')
    archive = projects.command(db, root, dict(action='export', board_id=board, path=path))
    if archive['project']['package'].get('demo'):
        return None
    archive['kind'] = db.execute(
        "SELECT json_extract(CAST(body AS TEXT),'$.kind') FROM records WHERE space='items' AND k=?", (board,)
    ).fetchone()[0] or 'board'
    messages = projects.backup_threads(db, board)
    if messages:
        archive['threads'] = messages
    check_private(archive)
    return archive


def save(db, board, archive, kind):
    with directory(db, create=True) as fd:
        return write_archive(fd, projects.signature(board)[:24], archive, kind, settings(db)['limit'])


def before_ai(db, root, board):
    """Called under the same write transaction as the proposed change."""
    if not has_table(db, 'team_local'):
        return
    config = settings(db)
    if not (config['enabled'] and config['beforeAI']):
        return
    try:
        archive = snapshot(db, root, board)
        if archive:
            save(db, board, archive, 'before')
    except (OSError, sqlite3.Error, ValueError, KeyError, TypeError) as exc:
        if str(exc)==QUOTA:
            raise ValueError('Недостаточно места для копии перед правкой. Изменения не применены.') from exc
        raise ValueError('Не удалось создать копию перед правкой. Изменения не применены.') from exc


def restore(db, root, identifier):
    try:
        with directory(db) as fd:
            entry = next((row for row in entries(fd) if row['id'] == identifier), None)
            if not entry or not 0 < entry['size'] <= MAX_FILE:
                raise ValueError(DAMAGED)
            src = os.open(entry['name'], os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK, dir_fd=fd)
            with os.fdopen(src, 'rb') as handle:
                info = os.fstat(src)
                if not stat.S_ISREG(info.st_mode) or info.st_nlink != 1 or info.st_size != entry['size']:
                    raise ValueError(DAMAGED)
                raw = handle.read(entry['size'] + 1)
        if hashlib.sha256(raw).hexdigest() != entry['digest']:
            raise ValueError(DAMAGED)
        archive = json.loads(raw)
        kind = archive.pop('kind', 'board')
        messages = archive.pop('threads', [])
        if kind not in ('board', 'artifact') or not isinstance(messages, list):
            raise ValueError(DAMAGED)
        if kind == 'artifact' and len(archive['project']['package']['screens']) != 1:
            raise ValueError(DAMAGED)
        result = projects.command(db, root, dict(action='import', archive=archive))
        if kind == 'artifact':
            row = variants.record(db, 'items', result['id'])
            variants.write(db, 'items', result['id'], {**row, 'kind':'artifact'})
        if messages:
            projects.restore_threads(db, result['id'], messages)
        return result
    except (ValueError, KeyError, TypeError, OSError, AttributeError, IndexError, RecursionError) as exc:
        raise ValueError(DAMAGED) from exc


class Backups:
    def __init__(self, store, root):
        self.store, self.root = store, root
        self.lock = threading.Lock()
        self.wake = threading.Event()
        self.closing = threading.Event()
        self.worker = None
        with store.db(False) as db:
            self.seen = local(db, REVISIONS)
            if settings(db)['enabled']:
                self.start()

    def start(self):
        if not self.worker:
            self.worker = threading.Thread(target=self.loop, daemon=True, name='atlas-backups')
            self.worker.start()
        self.wake.set()

    def close(self):
        self.closing.set()
        self.wake.set()
        worker = self.worker
        if worker:
            worker.join()
        with self.lock:
            self.seen.clear()

    def loop(self):
        while not self.closing.is_set():
            self.wake.clear()
            delay = None
            try:
                with self.lock:
                    with self.store.db(False) as db:
                        cfg = settings(db)
                    if not cfg['enabled']:
                        self.worker = None
                        return
                    period = cfg['interval']*60
                    delay = ((cfg['checked'] or 0) - now()) / 1000 + period
                    if not 0 < delay <= period:
                        self.run('auto')
                        delay = period
            except sqlite3.Error as exc:
                self.store.debug.record('storage','backup',exc=exc)
                delay = DEFAULTS['interval']*60
            if not self.closing.is_set():
                self.wake.wait(delay)

    def run(self, kind):
        with self.store.db(False) as db:
            revisions_by_board = revisions(db)
            try:
                with directory(db) as fd:
                    available = {row['group']:row['id'] for row in reversed(entries(fd)) if row['size']}
            except (OSError, ValueError):
                available = {}
        updated = {}
        made = 0
        error = ''
        for board, rev in revisions_by_board.items():
            if self.closing.is_set():
                break
            current = available.get(projects.signature(board)[:24])
            if kind == 'auto' and current and self.seen.get(board) == [rev, current]:
                updated[board] = [rev, current]
                continue
            try:
                with self.store.db(False) as db:
                    archive = snapshot(db, self.root, board)
                if archive:
                    with self.store.db() as db:
                        if eligible(db, board):
                            created, identifier = save(db, board, archive, kind)
                            made += int(created)
                            updated[board] = [rev, identifier]
            except (OSError, ValueError, TypeError, KeyError, sqlite3.Error, RecursionError) as exc:
                self.store.debug.record('storage','backup',exc=exc)
                if error != QUOTA:
                    error = str(exc) if str(exc) in (SENSITIVE, TOO_LARGE, QUOTA) else ERROR
            finally:
                archive = None
        self.seen = updated
        with self.store.db() as db:
            save_local(db, SETTINGS, {**settings(db), 'checked':now(), 'error':error})
            save_local(db, REVISIONS, updated)
        return made

    def summary(self):
        with self.store.db(False) as db:
            result = settings(db)
            try:
                with directory(db) as fd:
                    saved = entries(fd)
            except (OSError, ValueError):
                saved = []
                result['error'] = ERROR
        copies = [{k:row[k] for k in ('id', 'title', 'size', 'at', 'kind')} for row in saved]
        return dict(result, copies=copies, count=len(saved), bytes=sum(r['size'] for r in saved),
                    latest=saved[0]['at'] if saved else None)

    def command(self, obj):
        if obj is None:
            return self.summary()
        with self.lock:
            if self.closing.is_set():
                raise ValueError('Служба копий завершается.')
            action = obj.get('action')
            if action == 'configure':
                params = validate(obj)
                with self.store.db() as db:
                    old = settings(db)
                    if obj.get('revision', old['revision']) != old['revision']:
                        raise ValueError('Копирование настроено в другом окне. Проверьте текущие значения.')
                    save_local(db, SETTINGS, {**old, **params, 'revision':old['revision'] + 1})
                if params['enabled']:
                    if not old['enabled']:
                        self.seen.clear()
                        self.run('auto')
                    self.start()
                elif self.worker:
                    self.wake.set()
            elif action == 'run' and len(obj)==1:
                made = self.run('manual')
                return dict(self.summary(), created=made)
            elif action == 'restore' and set(obj)=={'action','id'} and isinstance(obj['id'],str):
                with self.store.db() as db:
                    result = restore(db, self.root, obj['id'])
                    self.store.notify()
                return result
            else:
                raise ValueError('Неизвестная команда резервного копирования.')
            return self.summary()
