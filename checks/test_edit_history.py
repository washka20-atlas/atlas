"""Personal HTML changes, compact history, archives and safe rollback."""
from pathlib import Path
import sqlite3
import tempfile
import unittest
from unittest.mock import patch

import library_mcp
from macOS import projects, reviews, variants


class Edits(unittest.TestCase):
    def setUp(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.root = Path(folder.name).resolve()
        self.database = self.root/'library.sqlite3'
        self.db = sqlite3.connect(self.database)
        self.addCleanup(self.db.close)
        self.db.execute('CREATE TABLE records(space TEXT,k TEXT,rev INTEGER,body BLOB,PRIMARY KEY(space,k))')
        projects.initialize(self.db)
        reviews.initialize(self.db)
        self.db.commit()
        self.board = self.write('library_create', title='Макет',
                                screens=[dict(id='one', html='first'), dict(id='two', html='untouched')])
        self.bid = self.board['board_id']
        self.target = dict(board_id=self.bid, path=self.board['path'])

    def write(self, name, **args):
        return library_mcp.run_write(self.database, dict(name=name, args=args, workspace=str(self.root)))

    def current(self):
        return projects.command(self.db, self.root, dict(self.target, action='current'))

    def edit(self, before, html, **fields):
        board = library_mcp.info(self.db, self.bid)
        args = dict(board_id=self.bid, screen_id='one', revision=board['revision'],
                    expected_sha256=variants.digest(before))
        if html is None:
            return self.write('library_undo', **args, **fields)
        return self.write('library_edit', **args, html=html, **fields)

    def test_revocation_before_commit_rolls_back_both_edit_and_history(self):
        with patch.object(library_mcp,'has_registry',return_value=True), \
                patch.object(library_mcp,'check_tools',side_effect=[{}, ValueError('Доступ отозван')]):
            with self.assertRaisesRegex(ValueError, 'отозван'):
                self.edit('first','forbidden')
        self.assertEqual(self.current()['package']['files']['one.html'],'first')
        self.assertEqual(projects.versions(self.db,self.bid),[])

    def test_external_reader_matches_legacy_writer_only_for_old_installations(self):
        with self.db:
            variants.write(self.db,'drafts','atlas-library-view:/index.html:'+self.bid+':draft',{'title':'draft'})
        with patch.object(library_mcp,'library_path',return_value=self.database), \
                patch.object(library_mcp,'check_tools',return_value={}):
            for old,parts in ((True,2),(False,3)):
                with patch.object(library_mcp,'pre_sdk',return_value=old):
                    board=library_mcp.call(self.root,'library_list',{})[0]
                    self.assertEqual(len(board['revision'].split('.')),parts)

    def test_comparison_restore_and_old_archives(self):
        old = self.current()
        with self.db:
            named = projects.save_version(self.db, self.bid, 'Ручная', 'named', old)
        original = self.db.execute('SELECT payload FROM project_versions WHERE id=?', (named,)).fetchone()[0]
        changed = self.edit('first', 'second')
        self.assertEqual(self.current()['package']['files']['one.html'], 'second')
        version = dict(self.target, version_id=changed['backup_id'])
        diff = projects.command(self.db, self.root, dict(version, action='diff'))
        self.assertEqual([x['id'] for x in diff['changed']], ['one'])
        restored = projects.command(self.db, self.root, dict(version, action='restore'))
        self.assertEqual(variants.record(self.db, 'items', restored['id'])['package'], dict(
            old['package'], key=restored['id'], name=restored['title']))
        archive = projects.command(self.db, self.root, dict(self.target, action='export'))
        copied = projects.command(self.db, self.root, dict(action='import', archive=archive))
        self.assertEqual(projects.version(self.db, copied['id'], changed['backup_id']), old)
        self.assertEqual(self.db.execute('SELECT payload FROM project_versions WHERE board=? AND id=?',
                                         (self.bid, named)).fetchone()[0], original)
        self.assertEqual(self.current()['package']['files']['one.html'], 'second')

    def test_backup_cannot_replace_another_screen_or_later_human_change(self):
        changed = self.edit('first', 'second')
        bid = changed['backup_id']
        with self.assertRaises(ValueError):
            self.write('library_undo', board_id=self.bid, screen_id='two', revision=changed['revision'],
                       expected_sha256=variants.digest('untouched'), backup_id=bid)
        row = variants.record(self.db, 'items', self.bid)
        row['package']['files']['one.html'] = 'Human'
        with self.db:
            variants.write(self.db, 'items', self.bid, row)
        with self.assertRaisesRegex(ValueError, 'изменил'):
            self.edit('Human', None, backup_id=bid)
        self.assertEqual(self.current()['package']['files']['one.html'], 'Human')
        self.assertEqual(len(projects.versions(self.db, self.bid)), 1)

    def test_draft_revision_and_artifact_kind(self):
        row = variants.record(self.db, 'items', self.bid)
        with self.db:
            variants.write(self.db, 'items', self.bid, dict(row, kind='artifact'))
        result = self.edit('first', 'changed')
        self.assertEqual(variants.record(self.db, 'items', self.bid)['kind'], 'artifact')
        self.edit('changed', None, backup_id=result['backup_id'])
        self.assertEqual(self.current()['package']['files']['one.html'], 'first')
        draft = 'atlas-library-view:/index.html:' + self.bid + ':draft'
        with self.db:
            variants.write(self.db, 'drafts', draft, row['package'])
        changed = self.edit('first', 'in draft')
        self.assertEqual(self.current()['package']['files']['one.html'], 'in draft')
        self.assertEqual(variants.record(self.db, 'items', self.bid)['package']['files']['one.html'], 'first')
        self.edit('in draft', None, backup_id=changed['backup_id'])
        self.assertEqual(self.current()['package']['files']['one.html'], 'first')

    def test_retention_and_damaged_snapshot(self):
        (self.root/'history.json').write_text('{"maxVersions":2}')
        with self.db:
            named = projects.save_version(self.db, self.bid, 'Моя', 'named', self.current())
        first = self.edit('first', 'second')
        second = self.edit('second', 'third')
        third = self.edit('third', 'fourth')
        self.assertEqual({v['id'] for v in projects.versions(self.db, self.bid)},
                         {named, second['backup_id'], third['backup_id']})
        with self.assertRaises(ValueError):
            projects.version(self.db, self.bid, first['backup_id'])
        self.assertEqual(projects.version(self.db, self.bid, second['backup_id'])['package']['files']['one.html'], 'second')
        with self.db:
            self.db.execute("UPDATE project_edit_blocks SET content=x'00' WHERE board=?", (self.bid,))
        with self.assertRaises(ValueError):
            self.edit('fourth', None, backup_id=third['backup_id'])
        self.assertEqual(self.current()['package']['files']['one.html'], 'fourth')
        with self.db:
            projects.purge_edits(self.db, self.bid)
        self.assertEqual([v['id'] for v in projects.versions(self.db, self.bid)], [named])
        self.assertEqual(self.db.execute('SELECT count(*) FROM project_edit_blocks').fetchone()[0], 0)

    def test_reuse_large_files_and_space_limit(self):
        from macOS import edit_history
        sample = (Path(__file__).resolve().parents[1]/'examples/live.html').read_text()
        self.edit('first', sample)
        self.edit(sample, sample + '1')
        first = edit_history.usage(self.db, self.bid)
        self.edit(sample + '1', sample + '2')
        second = edit_history.usage(self.db, self.bid)
        self.assertLess(second-first, len(sample.encode())//4)
        print(f'История · исходник {len(sample.encode())} Б, первый снимок {first} Б, прирост {second-first} Б')
        with patch.object(edit_history, 'limits', return_value=(100, 1)):
            latest = self.edit(sample + '2', 'new')
        self.assertEqual(len(projects.versions(self.db, self.bid)), 1)
        self.assertEqual(projects.version(self.db, self.bid, latest['backup_id'])['package']['files']['one.html'], sample+'2')
        self.assertEqual(self.current()['package']['files']['one.html'], 'new')
