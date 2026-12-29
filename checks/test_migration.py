"""A failed upgrade must leave one usable, private copy of the pre-upgrade profile."""
from contextlib import closing
import errno
import fcntl
import json
import os
from pathlib import Path
import sqlite3
import subprocess
import sys
import tempfile
from types import SimpleNamespace
import unittest
from unittest.mock import Mock, patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / 'macOS'))
import migration
import team_store
sys.path.pop(0)


class ProfileUpgrade(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name).resolve()
        self.profile = self.root / 'profile'
        self.profile.mkdir()
        self.database = self.profile / 'library.sqlite3'
        self.snapshot = self.profile / 'Upgrade-0.5.0'
        self.restore = self.root / 'restored'

    def old_library(self):
        db = sqlite3.connect(self.database, timeout=0)
        self.addCleanup(db.close)
        team_store.initialize(db)
        db.execute("INSERT INTO team_rooms(board,project,server,owner,peer,role,state,cursor) "
                   "VALUES('B','project-1','iroh://test','device-1','device-2','editor','active',34)")
        db.execute("INSERT INTO team_feed VALUES(1,'B','event-1','device-1','message',500,?)",
                   (b'{"text":"old"}',))
        db.execute("INSERT INTO team_outbox VALUES(1,'B','pending-1',?)", (b'\x00\xfe\xff',))
        db.commit()
        self.assertGreater(Path(str(self.database)+'-wal').stat().st_size, 0)
        return db

    def test_wal_and_external_files_restored_together_without_overwriting_new_data(self):
        db = self.old_library()
        files = ['Local/workspace/a.html', 'Backups/old.zip', 'Transfers/B/.download.part',
                 'Direct/tls-7f.pem', 'Internet/atlas.db', 'Proposals/change/a.html']
        for name in files + ['Direct/control.sock', 'address.json']:
            path = self.profile / name
            path.parent.mkdir(parents=True, exist_ok=True)
            path.write_bytes(name.encode())
        legacy = self.root / 'external' / 'workspace'
        legacy.mkdir(parents=True)
        (legacy / 'screens.json').write_bytes(b'{}')
        snapshot = migration.ensure_snapshot(self.database, workspace=legacy)
        self.assertEqual(snapshot, self.snapshot)
        self.assertEqual(snapshot.stat().st_mode & 0o777, 0o700)
        db.execute("INSERT INTO team_outbox VALUES(2,'B','pending-2',?)", (b'new',))
        db.commit()
        (legacy / 'screens.json').write_bytes(b'updated')
        self.assertEqual(migration.ensure_snapshot(self.database, workspace=legacy), snapshot)
        with self.assertRaises((ValueError, FileExistsError)):
            migration.restore_snapshot(snapshot, self.profile)
        self.assertEqual(db.execute('SELECT count(*) FROM team_outbox').fetchone()[0], 2)
        self.restore.mkdir()
        migration.restore_snapshot(snapshot, self.restore)
        with closing(sqlite3.connect(self.restore / 'library.sqlite3')) as old:
            self.assertEqual(old.execute('SELECT board,project,owner,peer,role,cursor FROM team_rooms').fetchall(),
                             [('B','project-1','device-1','device-2','editor',34)])
            self.assertEqual(old.execute('SELECT id,actor FROM team_feed').fetchall(), [('event-1','device-1')])
            self.assertEqual(old.execute('SELECT op,data FROM team_outbox').fetchall(), [('pending-1',b'\x00\xfe\xff')])
        self.assertEqual((self.restore / 'workspace/screens.json').read_bytes(), b'{}')
        self.assertFalse((self.restore / 'address.json').exists())
        self.assertFalse((self.restore / 'Direct/control.sock').exists())
        for name in files:
            path = self.restore / name
            self.assertEqual(path.read_bytes(), name.encode())
            self.assertEqual(path.stat().st_mode & 0o777, 0o600)

    def test_new_profile_has_a_marker_and_does_not_snapshot_later_data(self):
        self.assertIsNone(migration.ensure_snapshot(self.database))
        self.old_library()
        self.assertIsNone(migration.ensure_snapshot(self.database))
        self.assertFalse((self.snapshot / self.database.name).exists())
        self.assertEqual(json.loads((self.snapshot / 'manifest.json').read_bytes())['files'], {})
        with self.assertRaises(ValueError):
            migration.restore_snapshot(self.snapshot, self.restore)

    def test_full_disk_leaves_no_visible_snapshot(self):
        db = self.old_library()
        with patch.object(migration.os, 'fsync', side_effect=[None, OSError(errno.ENOSPC, 'full')]):
            with self.assertRaises(OSError):
                migration.ensure_snapshot(self.database)
        self.assertFalse(self.snapshot.exists())
        self.assertEqual(db.execute('SELECT count(*) FROM team_outbox').fetchone()[0], 1)
        self.assertEqual(migration.ensure_snapshot(self.database), self.snapshot)

    def test_crash_and_retry_before_and_after_publish_through_host(self):
        self.old_library()
        host = Path(migration.__file__).with_name('host.py')
        script = """
import os, runpy, sys
from pathlib import Path
sys.path.insert(0, str(Path(sys.argv[1]).parent))
when = sys.argv.pop()
publish = os.rename
def interrupt(src, dst):
    if Path(dst).name == 'Upgrade-0.5.0':
        if when == 'after':
            publish(src, dst)
        os._exit(19)
    return publish(src, dst)
os.rename = interrupt
sys.argv = sys.argv[1:]
runpy.run_path(sys.argv[0], run_name='__main__')
"""
        args = [str(host), 'preflight', str(self.database)]
        for when in ('before', 'after'):
            result = subprocess.run([sys.executable, '-B', '-c', script, *args, when], timeout=15)
            self.assertEqual(result.returncode, 19)
            self.assertEqual(self.snapshot.exists(), when == 'after')
        subprocess.run([sys.executable, '-B', *args], check=True, timeout=15)
        self.assertEqual(list(self.profile.glob('.Upgrade-0.5.0-*')), [])
        migration.restore_snapshot(self.snapshot, self.restore)
        with closing(sqlite3.connect(self.restore / 'library.sqlite3')) as db:
            self.assertEqual(db.execute('SELECT count(*) FROM team_outbox').fetchone()[0], 1)

    def test_refuses_concurrent_writers_and_running_relay(self):
        db = self.old_library()
        db.execute('BEGIN IMMEDIATE')
        with self.assertRaises(sqlite3.OperationalError):
            migration.ensure_snapshot(self.database)
        db.rollback()
        path = self.profile / 'Internet/atlas.db'
        path.parent.mkdir()
        with path.open('wb') as running:
            fcntl.flock(running, fcntl.LOCK_EX)
            with self.assertRaises(BlockingIOError):
                migration.ensure_snapshot(self.database)
        self.assertFalse(self.snapshot.exists())
        self.assertEqual(migration.ensure_snapshot(self.database), self.snapshot)

    def test_symlink_and_corrupt_snapshot_fail_closed(self):
        self.old_library()
        folder = self.profile / 'Transfers'
        folder.mkdir()
        link = folder / 'file'
        link.symlink_to(self.database)
        with self.assertRaises(ValueError):
            migration.ensure_snapshot(self.database)
        self.assertFalse(self.snapshot.exists())
        link.unlink()
        migration.ensure_snapshot(self.database)
        (self.snapshot / self.database.name).write_bytes(b'broken')
        with self.assertRaises(ValueError):
            migration.restore_snapshot(self.snapshot, self.restore)
        self.assertFalse(self.restore.exists())
        (self.snapshot / 'manifest.json').write_bytes(b'{}')
        with self.assertRaises(ValueError):
            migration.ensure_snapshot(self.database)

    def test_workspace_lock_and_edits_outside_the_library_abort_the_upgrade(self):
        self.old_library()
        workspace = self.root / 'workspace'
        workspace.mkdir()
        screen = workspace / 'a.html'
        screen.write_text('old')
        with (workspace / '.atlas.lock').open('wb') as lock:
            fcntl.flock(lock, fcntl.LOCK_EX)
            with self.assertRaises(BlockingIOError):
                migration.ensure_snapshot(self.database, workspace=workspace)
        copy = migration._copy
        def changed(entries, target):
            files = copy(entries, target)
            screen.write_text('new content')
            return files
        with patch.object(migration, '_copy', changed), self.assertRaises(ValueError):
            migration.ensure_snapshot(self.database, workspace=workspace)
        self.assertFalse(self.snapshot.exists())
        migration.ensure_snapshot(self.database, workspace=workspace)
        self.assertEqual((self.snapshot / 'workspace/a.html').read_text(), 'new content')

    def test_device_identity_survives_without_generating_a_replacement_key(self):
        with patch.dict(os.environ, ATLAS_TESTING='1'):
            store = team_store.Store(self.database)
            with store.db() as db:
                seed = store.vault.seed(db)
            key = self.profile / 'fixture.key'
            original = key.read_bytes()
            key.unlink()
            migration.ensure_snapshot(self.database)
            with self.assertRaises(ValueError):
                team_store.Store(self.database).vault.seal('other')
            self.assertFalse(key.exists())
            self.assertFalse((self.snapshot / key.name).exists())
            key.write_bytes(original)
            restored = team_store.Store(self.database)
            with restored.db(False) as db:
                self.assertEqual(restored.vault.seed(db), seed)

    def test_keychain_denial_or_missing_key_never_replaces_sealed_secrets(self):
        store = team_store.Store(self.database)
        ring = Mock()
        fake = SimpleNamespace(Keyring=lambda: ring)
        with patch.dict(os.environ, ATLAS_TESTING='0'), patch.object(sys, 'platform', 'darwin'), \
                patch.dict(sys.modules, {'keyring.backends.macOS': fake}):
            ring.get_password.return_value = None
            with store.db() as db:
                team_store.save_local(db, 'models', {'local': {'encrypted': 'sealed'}})
            migration.ensure_snapshot(self.database)
            ring.get_password.assert_not_called()
            for error in (None, PermissionError()):
                ring.get_password.side_effect = error
                with self.assertRaises(ValueError):
                    store.vault.seal('new-secret')
            ring.set_password.assert_not_called()
            with store.db() as db:
                team_store.save_local(db, 'models', {})
            ring.get_password.side_effect = None
            with self.assertRaises(ValueError):
                store.vault.open('old-secret')
            ring.set_password.assert_not_called()
            self.assertEqual(store.vault.open(store.vault.seal('new-secret')), 'new-secret')
            ring.set_password.assert_called_once()
