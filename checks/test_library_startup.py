"""The 0.4 writer and the upgrade must never own the same write transaction."""
from contextlib import closing
from pathlib import Path
import plistlib
import sqlite3
from types import SimpleNamespace
import sys
import tempfile
import unittest
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / 'macOS'))
import host
import team_store
import team_changes
sys.path.pop(0)


class LibraryStartup(unittest.TestCase):
    def test_resume_only_an_existing_personal_board_without_trusting_saved_url(self):
        with tempfile.TemporaryDirectory() as root:
            store=team_store.Store(Path(root)/'library.sqlite3')
            server=SimpleNamespace(team=SimpleNamespace(store=store))
            fallback='/index.html?workspace=1'
            self.assertEqual(host.resume_canvas(server),fallback)
            for key,kind,meta in [('a&#b','board',{}),('trashed','board',{'trashed':True}),
                                  ('gone','board',{'purged':True}),('document','artifact',{}),
                                  ('shared-old','board',{}),('missing',None,{})]:
                with self.subTest(key=key):
                    with store.db() as db:
                        recent=host.encoded(dict(id=key,path='/index.html?item=another'))
                        db.execute("INSERT OR REPLACE INTO records VALUES('preferences','recent',1,?)",(recent,))
                        if kind:
                            db.execute("INSERT INTO records VALUES('items',?,1,?)",(key,host.encoded(dict(title=key,kind=kind))))
                            db.execute("INSERT INTO records VALUES('library-meta',?,1,?)",(key,host.encoded(meta)))
                    expected='/index.html?item=a%26%23b' if key=='a&#b' else fallback
                    self.assertEqual(host.resume_canvas(server),expected)

    def test_stdio_retries_write_without_mutating_arguments(self):
        import mcp
        with tempfile.TemporaryDirectory() as root, patch.dict('os.environ', ATLAS_STATE_DIR=root), \
                patch('library_mcp.installed_core', return_value=None), patch.object(mcp, 'ROOT', Path(root)):
            team_store.Store(Path(root) / 'library.sqlite3')
            args = dict(title='Board', screens=[dict(id='a', html='first')], operation_id='create-1')
            first = mcp.tool('library_create', args)
            self.assertEqual(args['operation_id'], 'create-1')
            self.assertEqual(mcp.tool('library_create', args), first)
            with self.assertRaises(ValueError):
                mcp.tool('library_create', {**args, 'title':'different'})
            self.assertEqual(len(mcp.tool('library_list', {})), 1)

    def test_writer_cannot_interleave_during_upgrade_or_leave_partial_schema(self):
        with tempfile.TemporaryDirectory() as root:
            path = Path(root) / 'library.sqlite3'
            with closing(sqlite3.connect(path, timeout=0)) as legacy:
                legacy.execute('PRAGMA journal_mode=WAL')
                legacy.execute('CREATE TABLE records(space TEXT,k TEXT,rev INTEGER,body BLOB,PRIMARY KEY(space,k))')
                legacy.execute("INSERT INTO records VALUES('items','old',7,?)", (b'{}',))
                legacy.commit()

                def interrupted(db):
                    self.assertTrue(db.in_transaction)
                    with self.assertRaisesRegex(sqlite3.OperationalError, 'locked'):
                        legacy.execute('BEGIN IMMEDIATE')
                    raise RuntimeError('interrupted')

                with patch.object(team_store.projects, 'initialize', interrupted):
                    with self.assertRaisesRegex(RuntimeError, 'interrupted'):
                        team_store.Store(path)
                self.assertEqual(legacy.execute("SELECT name FROM sqlite_master WHERE type='table'").fetchall(),
                                 [('records',)])
                legacy.execute('BEGIN IMMEDIATE')
                with closing(sqlite3.connect(path, timeout=0)) as other:
                    with self.assertRaisesRegex(sqlite3.OperationalError, 'locked'):
                        team_store.initialize(other)
                legacy.rollback()
                for _ in range(2):
                    team_store.Store(path)
                    self.assertEqual(legacy.execute('SELECT rev,body FROM records').fetchall(), [(7, b'{}')])
                    self.assertEqual(legacy.execute('SELECT count(*) FROM team_outbox').fetchone(), (0,))

    def test_owner_replays_only_same_request_and_rejects_team_records(self):
        import library_mcp
        with tempfile.TemporaryDirectory() as root:
            path = Path(root) / 'library.sqlite3'
            store = team_store.Store(path)
            call = dict(workspace=root, name='library_create', operation_id='create-1',
                        args=dict(title='Old', screens=[dict(id='a', html='first')]))
            result = library_mcp.run_write(path, call)
            self.assertEqual(library_mcp.run_write(path, call), result)
            with self.assertRaises(ValueError):
                library_mcp.run_write(path, {**call, 'args': {**call['args'], 'title': 'Other'}})
            board = result['board_id']
            rename = dict(workspace=root, name='library_rename', operation_id='rename-1',
                          args=dict(board_id=board, revision=result['revision'], title='Updated'))
            updated = library_mcp.run_write(path, rename)
            self.assertEqual(updated, library_mcp.run_write(path, rename))
            with store.db() as db:
                self.assertEqual(db.execute("SELECT COUNT(*) FROM records WHERE space='items'").fetchone()[0], 1)
                self.assertEqual(db.execute("SELECT COUNT(*) FROM project_versions").fetchone()[0], 1)
                db.execute("""INSERT INTO team_rooms(board,project,server,owner,role,state)
                              VALUES(?,'project','server','owner','viewer','active')""", (board,))
            with self.assertRaises(ValueError):
                library_mcp.run_write(path, {**rename, 'operation_id': 'rename-2',
                                            'args': {**rename['args'], 'revision': updated['revision']}})
            handler = SimpleNamespace(command='POST', server=SimpleNamespace(
                root=path.parent, database=path, team=SimpleNamespace(store=store)))
            with self.assertRaises(host.Problem) as denied:
                host.Handler.api(handler, '/api/items', {'id':[board]}, {})
            self.assertEqual(denied.exception.status, 403)

    def test_failed_write_rolls_back_receipt_and_version(self):
        import library_mcp
        with tempfile.TemporaryDirectory() as root:
            path = Path(root) / 'library.sqlite3'
            store = team_store.Store(path)
            result = library_mcp.run_write(path, dict(workspace=root, name='library_create',
                args=dict(title='Old', screens=[dict(id='a', html='first')])))
            rename = dict(workspace=root, name='library_rename', operation_id='rename-1',
                          args=dict(board_id=result['board_id'], revision=result['revision'], title='Updated'))
            with store.db() as db:
                db.execute("""CREATE TRIGGER reject_update BEFORE INSERT ON records
                              WHEN NEW.space='library-meta' BEGIN SELECT RAISE(ABORT,'failure'); END""")
            with self.assertRaisesRegex(ValueError, 'failure'):
                library_mcp.run_write(path, rename)
            with store.db() as db:
                self.assertEqual(db.execute("SELECT COUNT(*) FROM project_versions").fetchone()[0], 0)
                db.execute('DROP TRIGGER reject_update')
            self.assertEqual(library_mcp.run_write(path, rename)['title'], 'Updated')

    def test_workspace_retry_after_file_written_and_receipt_lost(self):
        import json
        import library_mcp
        from macOS import variants
        with tempfile.TemporaryDirectory() as root:
            folder = Path(root).resolve()
            workspace = folder / 'workspace'
            workspace.mkdir()
            (workspace / 'a.html').write_text('first')
            manifest = workspace / 'screens.json'
            manifest.write_text(json.dumps({'screens':[{'id':'a','file':'a.html'}]}))
            path = folder / 'library.sqlite3'
            store = team_store.Store(path)
            board = 'board:atlas-desktop-workspace'
            with store.db() as db:
                db.execute('INSERT INTO review_selection VALUES(1,?,?)',
                           (board,json.dumps({'path':'/index.html?workspace=1'})))
                db.execute('CREATE TABLE legacy_operations(id TEXT PRIMARY KEY, digest TEXT, result BLOB)')
                db.execute("CREATE TRIGGER reject_receipt BEFORE INSERT ON legacy_operations "
                           "BEGIN SELECT RAISE(ABORT,'no receipt'); END")
            req = dict(workspace=str(workspace),name='create_screen_variant',operation_id='create-v2',
                       args=dict(board_id=board,screen_id='a',expected_sha256=variants.digest('first'),html='second'))
            with self.assertRaisesRegex(ValueError,'no receipt'):
                library_mcp.run_write(path,req)
            self.assertEqual((workspace/'a-v2.html').read_text(),'second')
            with store.db() as db:
                db.execute('DROP TRIGGER reject_receipt')
            with self.assertRaises(ValueError):
                library_mcp.run_write(path,{**req,'args':{**req['args'],'html':'third'}})
            # Simulate interruption between the two atomic file replacements.
            manifest.write_text(json.dumps({'screens':[{'id':'a','file':'a.html'}]}))
            self.assertEqual(library_mcp.run_write(path,req)['id'],'a-v2')
            self.assertEqual(library_mcp.run_write(path,req)['id'],'a-v2')
            self.assertEqual(len(json.loads(manifest.read_text())['screens']),2)
            self.assertFalse((workspace/'a-v3.html').exists())
            req['operation_id']='create-v3'
            with patch('bridge.atomic',side_effect=OSError('full')),self.assertRaises(OSError):
                library_mcp.run_write(path,req)
            self.assertEqual(library_mcp.run_write(path,req)['id'],'a-v3')
            self.assertEqual(len(json.loads(manifest.read_text())['screens']),3)

    def test_installed_core_failure_never_falls_back_to_direct_write(self):
        import library_mcp
        with tempfile.TemporaryDirectory() as root:
            profile = Path(root)
            app = profile / 'Atlas.app'
            core = app / 'Contents/MacOS/atlas-core'
            core.parent.mkdir(parents=True)
            info = app / 'Contents/Info.plist'
            with patch('desktop_link.installed_app', return_value=app), patch.dict('os.environ', ATLAS_STATE_DIR=root):
                info.write_bytes(plistlib.dumps({'CFBundleShortVersionString': '0.4.6'}))
                self.assertIsNone(library_mcp.installed_core())
                info.write_bytes(plistlib.dumps({'CFBundleShortVersionString': '0.5.0'}))
                with self.assertRaises(ValueError):
                    library_mcp.installed_core()
                core.touch(mode=0o700)
                path = profile / 'library.sqlite3'
                store = team_store.Store(path)
                with patch('subprocess.run', return_value=SimpleNamespace(returncode=1)) as run:
                    with self.assertRaises(ValueError):
                        library_mcp.call(profile, 'library_create', dict(title='Fail', screens=[dict(id='a', html='A')]))
                    self.assertEqual(run.call_args.args[0], [core, path.resolve(), 'legacy-write'])
                with store.db(False) as db:
                    self.assertEqual(db.execute('SELECT count(*) FROM records').fetchone()[0], 0)

    def test_old_bridge_rolls_back_outbox_on_document_failure_and_retries_once(self):
        with tempfile.TemporaryDirectory() as root:
            path = Path(root) / 'library.sqlite3'
            store = team_store.Store(path)
            service = SimpleNamespace(root=path.parent, database=path, team=SimpleNamespace(store=store))
            handler = SimpleNamespace(command='POST', server=service)
            board = 'shared-' + '1' * 32
            pkg = dict(schema=1, key=board, name='Board', files={'a.html': 'old'}, screens=[dict(id='a', file='a.html')])
            with store.db() as db:
                team_store.save_package(db, board, pkg)
                db.execute("""INSERT INTO team_rooms(board,project,server,owner,peer,role,state)
                              VALUES(?,'project','server','owner','peer','editor','active')""", (board,))
                db.execute("""CREATE TRIGGER reject_document BEFORE INSERT ON records
                              WHEN NEW.space='team-items' BEGIN SELECT RAISE(ABORT,'interrupted'); END""")
            pkg['files']['a.html'] = 'updated'
            data = dict(rev=1, value=dict(id=board, title='Board', kind='board', package=pkg))
            def write():
                return host.Handler.api(handler, '/api/items', {'id': [board]}, data)
            with patch.object(store.vault, 'seed', return_value=b''), patch.object(
                    team_store.transport, 'pack', return_value=[dict(op='one', body=b'event')]):
                with self.assertRaisesRegex(sqlite3.IntegrityError, 'interrupted'):
                    write()
                with store.db() as db:
                    self.assertEqual(db.execute('SELECT count(*) FROM team_outbox').fetchone()[0], 0)
                    self.assertEqual(db.execute('SELECT rev FROM records').fetchone()[0], 1)
                    db.execute('DROP TRIGGER reject_document')
                self.assertEqual(write(), {'rev': 2})
                with self.assertRaises(host.Problem) as failure:
                    write()
                self.assertEqual(failure.exception.status, 409)
                with store.db(False) as db:
                    self.assertEqual(db.execute('SELECT count(*) FROM team_outbox').fetchone()[0], 1)
                    self.assertEqual(db.execute('SELECT rev FROM records').fetchone()[0], 2)
