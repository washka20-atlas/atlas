"""Private MCP checkpoints. Each index can be restored without replaying older edits."""
import hashlib
import json
from pathlib import Path
import zlib

BLOCK = 64 * 1024
MIB = 1024 * 1024
DEFAULT_COUNT = 100
DEFAULT_MIB = 512
DAMAGED = 'Копия повреждена. Текущий документ сохранён.'


def limits(db):
    filename = db.execute('PRAGMA database_list').fetchone()[2]
    path = Path(filename).parent/'history.json'
    settings = {}
    if filename and (path.exists() or path.is_symlink()):
        if path.is_symlink() or not path.is_file() or path.stat().st_size > 1024:
            raise ValueError('Неверный файл настроек истории.')
        settings = json.loads(path.read_bytes())
        if not isinstance(settings, dict) or set(settings) - {'maxVersions', 'maxMiB'}:
            raise ValueError('Проверьте параметры истории.')
    count = settings.get('maxVersions', DEFAULT_COUNT)
    size = settings.get('maxMiB', DEFAULT_MIB)
    if type(count) is not int or not 1 <= count <= 1000 or type(size) is not int or not 16 <= size <= 16384:
        raise ValueError('Укажите от 1 до 1000 версий и от 16 до 16384 МиБ.')
    return count, size*MIB


def exists(db):
    return bool(db.execute("SELECT 1 FROM sqlite_master WHERE type='table' AND name='project_edits'").fetchone())


def usage(db, board):
    return db.execute("""SELECT
        (SELECT coalesce(sum(length(payload)),0) FROM project_edits WHERE board=?1) +
        (SELECT coalesce(sum(length(content)),0) FROM project_edit_blocks WHERE board=?1)""",
        (board,)).fetchone()[0]


def purge(db, board):
    if exists(db):
        db.execute('DELETE FROM project_edits WHERE board=?', (board,))
        db.execute('DELETE FROM project_edit_blocks WHERE board=?', (board,))


def _trim(db, board, count, limit):
    rows = db.execute('SELECT rowid FROM project_edits WHERE board=? ORDER BY rowid DESC', (board,)).fetchall()
    if len(rows) <= count and usage(db, board) <= limit:
        return
    sizes = dict(db.execute('SELECT digest,length(content) FROM project_edit_blocks WHERE board=?', (board,)))
    keep = set()
    for pos, (rowid,) in enumerate(rows):
        if pos >= count:
            break
        raw = db.execute('SELECT payload FROM project_edits WHERE rowid=?', (rowid,)).fetchone()[0]
        blocks = {key for refs in json.loads(raw)['package']['files'].values() for key in refs}
        limit -= len(raw) + sum(sizes[key] for key in blocks - keep)
        if pos and limit < 0:
            break
        keep.update(blocks)
        oldest = rowid
    db.execute('DELETE FROM project_edits WHERE board=? AND rowid<?', (board, oldest))
    db.executemany('DELETE FROM project_edit_blocks WHERE board=? AND digest=?',
                   ((board, key) for key in sizes.keys()-keep))


def _store(db, board, body):
    data = body.encode()
    refs = []
    for offset in range(0, len(data), BLOCK):
        chunk = data[offset:offset+BLOCK]
        key = hashlib.sha256(chunk).hexdigest()
        refs.append(key)
        db.execute("""INSERT INTO project_edit_blocks(board,digest,content) VALUES (?,?,?)
                      ON CONFLICT(board,digest) DO UPDATE SET content=excluded.content
                      WHERE content != excluded.content""", (board, key, zlib.compress(chunk, 1)))
    return refs


def save(db, board, vid, created, snap, screen, after):
    """The caller holds the same transaction for the index, blocks and document."""
    count, size = limits(db)
    db.execute("""CREATE TABLE IF NOT EXISTS project_edits(
        board TEXT,id TEXT,created TEXT,screen TEXT,after_sha TEXT,payload BLOB,digest TEXT,PRIMARY KEY(board,id))""")
    db.execute("""CREATE TABLE IF NOT EXISTS project_edit_blocks(
        board TEXT,digest TEXT,content BLOB,PRIMARY KEY(board,digest)) WITHOUT ROWID""")
    pkg = snap['package']
    files = {path: _store(db, board, body) for path, body in pkg['files'].items()}
    payload = json.dumps(dict(snap, package=dict(pkg, files=files)), ensure_ascii=False,
                         separators=(',', ':'), allow_nan=False).encode()
    db.execute('INSERT INTO project_edits VALUES (?,?,?,?,?,?,?)',
               (board, vid, created, screen, after, payload, hashlib.sha256(payload).hexdigest()))
    _trim(db, board, count, size)
    return vid


def _block(db, board, digest):
    row = db.execute('SELECT content FROM project_edit_blocks WHERE board=? AND digest=?', (board, digest)).fetchone()
    if not row:
        raise ValueError(DAMAGED)
    inflater = zlib.decompressobj()
    try:
        data = inflater.decompress(row[0], BLOCK+1)
    except zlib.error as exc:
        raise ValueError(DAMAGED) from exc
    if len(data) > BLOCK or not inflater.eof or inflater.unused_data or hashlib.sha256(data).hexdigest() != digest:
        raise ValueError(DAMAGED)
    return data


def load(db, board, vid, *, screen=None, expected=None):
    row = exists(db) and db.execute("""SELECT payload,digest,screen,after_sha FROM project_edits
                                       WHERE board=? AND id=?""", (board, vid)).fetchone()
    if not row:
        raise ValueError('Версия не найдена.')
    payload, digest, saved_screen, after = row
    if screen is not None and (saved_screen != screen or expected != after):
        raise ValueError('Экран изменился или выбран другой экран. Сравните версии.')
    if hashlib.sha256(payload).hexdigest() != digest:
        raise ValueError(DAMAGED)
    snap = json.loads(payload)
    files = snap['package']['files']
    for path, refs in files.items():
        files[path] = b''.join(_block(db, board, key) for key in refs).decode()
    return snap
