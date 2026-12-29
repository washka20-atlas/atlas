"""Protect the 0.4.x library and its external files before the first 0.5 write."""
from contextlib import ExitStack, closing
import fcntl
import hashlib
import json
import os
from pathlib import Path
import shutil
import sqlite3
import stat
import tempfile

SNAPSHOT = 'Upgrade-0.5.0'
MANIFEST = 'manifest.json'
FOLDERS = ('Local', 'Backups', 'Transfers', 'Proposals', 'Direct', 'Internet')
DATABASE = 'library.sqlite3'
CHANGED = 'Во время копирования профиль изменился. Закройте другие экземпляры Атласа и повторите.'
INVALID = 'Повреждён снимок профиля 0.4.x. Оригинал оставлен на месте.'


def _regular(path):
    meta = path.lstat()
    if not stat.S_ISREG(meta.st_mode) or meta.st_nlink != 1:
        raise ValueError(f'Для снимка нужен обычный файл без ссылок: {path.name}.')
    return meta


def _sync(directory):
    fd = os.open(directory, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
    try:
        os.fsync(fd)
    finally:
        os.close(fd)


def _lock(stack, path, *, create=False):
    mode = os.O_RDWR | os.O_CREAT if create else os.O_RDONLY
    fd = os.open(path, mode | os.O_NOFOLLOW | os.O_NONBLOCK, 0o600)
    stack.callback(os.close, fd)
    if not os.path.samestat(_regular(path), os.fstat(fd)):
        raise ValueError(CHANGED)
    fcntl.flock(fd, (fcntl.LOCK_EX if create else fcntl.LOCK_SH) | fcntl.LOCK_NB)
    return fd


def _stage(stack, profile, lock):
    # A killed process cannot clean its temporary directory. Reclaim only its exact inode.
    prefix = '.' + SNAPSHOT + '-'
    def identity(folder):
        info = folder.lstat()
        return os.fsencode(f'{folder.name}:{info.st_dev}:{info.st_ino}')

    previous = os.read(lock, 256)
    if previous:
        for folder in profile.glob(prefix + '*'):
            if identity(folder) == previous and stat.S_ISDIR(folder.lstat().st_mode):
                shutil.rmtree(folder)
    stage = Path(stack.enter_context(tempfile.TemporaryDirectory(dir=profile, prefix=prefix)))
    os.ftruncate(lock, 0)
    os.lseek(lock, 0, os.SEEK_SET)
    identifier = identity(stage)
    if os.write(lock, identifier) != len(identifier):
        raise OSError('Не удалось записать состояние перехода.')
    os.fsync(lock)
    return stage


def _inventory(folders):
    entries = {}
    def visit(path, key):
        meta = path.lstat()
        directory = stat.S_ISDIR(meta.st_mode)
        if not directory:
            _regular(path)
        entries[key] = (path, directory, meta.st_dev, meta.st_ino, meta.st_size, meta.st_mtime_ns, meta.st_ctime_ns)
        if directory:
            for child in path.iterdir():
                if child.name == '.atlas.lock' or (key in ('Direct','Internet') and child.name == 'control.sock'):
                    continue
                visit(child, key + '/' + child.name)

    for name, folder in folders.items():
        if folder.is_symlink() or folder.exists():
            visit(folder, name)
    return entries


def _digest(path):
    with path.open('rb') as file:
        return hashlib.file_digest(file, 'sha256').hexdigest()


def _copy(entries, destination):
    files = {}
    for key, (path, directory, device, inode, *_) in entries.items():
        target = destination / key
        if directory:
            target.mkdir(mode=0o700)
            files[key] = None
            continue
        digest = hashlib.sha256()
        fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
        with os.fdopen(fd, 'rb') as source, target.open('xb') as output:
            info = os.fstat(fd)
            if (info.st_dev, info.st_ino) != (device, inode):
                raise ValueError(CHANGED)
            os.fchmod(output.fileno(), 0o600)
            while chunk := source.read(1024 * 1024):
                digest.update(chunk)
                output.write(chunk)
            output.flush()
            os.fsync(output.fileno())
        files[key] = digest.hexdigest()
        if _digest(target) != files[key]:
            raise ValueError(INVALID)
    for key in reversed(files):
        if files[key] is None:
            _sync(destination / key)
    return files


def _backup_database(stack, database, target):
    _regular(database)
    # Reserve the writer on a different connection. backup() cannot read its own write transaction.
    writer = stack.enter_context(closing(sqlite3.connect(database.as_uri() + '?mode=rw', uri=True, timeout=0)))
    writer.execute('BEGIN IMMEDIATE')
    target.touch(mode=0o600, exist_ok=False)
    with closing(sqlite3.connect(database.as_uri() + '?mode=ro', uri=True)) as reader, \
            closing(sqlite3.connect(target)) as backup:
        reader.backup(backup)
        if backup.execute('PRAGMA integrity_check').fetchall() != [('ok',)]:
            raise ValueError(INVALID)
    with target.open('rb') as file:
        os.fsync(file.fileno())
    return _digest(target)


def _manifest(snapshot):
    path = snapshot / MANIFEST
    if not stat.S_ISDIR(snapshot.lstat().st_mode):
        raise ValueError(INVALID)
    _regular(path)
    data = json.loads(path.read_bytes())
    if not isinstance(data, dict) or data.get('schema') != 1 or not isinstance(data.get('files'), dict):
        raise ValueError(INVALID)
    files = data['files']
    if DATABASE in files:
        _regular(snapshot / DATABASE)
    return files


def legacy_workspace(database):
    standard = (Path.home() / 'Library/Application Support/AtlasCanvas').resolve()
    legacy = Path.home() / 'ArtifactCanvas/workspace'
    if database.parent == standard and (legacy / 'screens.json').is_file():
        return legacy


def protect(database):
    return ensure_snapshot(database, workspace=legacy_workspace(database))


def ensure_snapshot(database: Path, *, workspace: Path | None = None) -> Path | None:
    """Publish once. An empty manifest marks a new profile before its library is created."""
    database = database.absolute()
    if database.name != DATABASE:
        raise ValueError('Неверный путь к библиотеке Атласа.')
    profile = database.parent
    profile.mkdir(mode=0o700, parents=True, exist_ok=True)
    snapshot = profile / SNAPSHOT
    if snapshot.is_symlink() or snapshot.exists():
        return snapshot if _manifest(snapshot) else None
    folders = {name: profile / name for name in FOLDERS}
    if workspace is not None:
        if profile.resolve().is_relative_to(workspace.resolve()) or not workspace.is_dir():
            raise ValueError('Не удалось проверить рабочую папку Атласа.')
        folders['workspace'] = workspace
    with ExitStack() as stack:
        lock = _lock(stack, profile / ('.' + SNAPSHOT + '.lock'), create=True)
        if snapshot.is_symlink() or snapshot.exists():
            return snapshot if _manifest(snapshot) else None
        stage = _stage(stack, profile, lock)
        files = {}
        if database.is_symlink() or database.exists():
            files[DATABASE] = _backup_database(stack, database, stage / DATABASE)
        entries = _inventory(folders)
        for key in ('Direct/atlas.db','Internet/atlas.db'):
            if key in entries:
                _lock(stack, profile / key)
        for folder in (profile / 'Local/workspace', workspace):
            if folder and (folder / '.atlas.lock').exists():
                _lock(stack, folder / '.atlas.lock')
        files.update(_copy(entries, stage))
        if _inventory(folders) != entries:
            raise ValueError(CHANGED)
        with (stage / MANIFEST).open('xb') as manifest:
            os.fchmod(manifest.fileno(), 0o600)
            manifest.write(json.dumps(dict(schema=1, files=files), sort_keys=True).encode())
            manifest.flush()
            os.fsync(manifest.fileno())
        _sync(stage)
        os.rename(stage, snapshot)
        _sync(profile)
    return snapshot if files else None


def restore_snapshot(snapshot: Path, destination: Path) -> None:
    """Extract into a separate directory. Never replace an active or newer profile."""
    files = _manifest(snapshot)
    if not files or destination.is_symlink() or (destination.exists() and any(destination.iterdir())):
        raise ValueError('Для восстановления нужен снимок и отдельная пустая папка.')
    if destination.resolve().is_relative_to(snapshot.resolve()):
        raise ValueError('Выберите папку за пределами снимка.')
    contents = {p.name: p for p in snapshot.iterdir() if p.name != MANIFEST}
    with tempfile.TemporaryDirectory(dir=destination.parent, prefix='.atlas-restore-') as name:
        stage = Path(name)
        if _copy(_inventory(contents), stage) != files:
            raise ValueError(INVALID)
        _sync(stage)
        os.rename(stage, destination)
        _sync(destination.parent)
