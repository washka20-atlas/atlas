"""Cross-version delivery through the real loopback relay and disposable profiles."""
import json
import os
from pathlib import Path
import shutil
import sqlite3
import subprocess
import sys
import tempfile
import unittest
from contextlib import closing
from unittest.mock import patch
from urllib.error import HTTPError

from checks import test_exchange as exchange


def old_client(destination):
    # The host refreshes library-data.js on startup. Never run it in the old checkout.
    for source in (exchange.ROOT.parent / 'Atlas-0.4.9', exchange.ROOT):
        if not source.is_dir() or not shutil.which('git'):
            continue
        tag = 'refs/tags/v0.4.9'
        if subprocess.run(['git', 'rev-parse', '--verify', tag], cwd=source, capture_output=True).returncode:
            continue
        archive = subprocess.check_output(
            ['git', 'archive', '--format=tar', tag, 'macOS', 'workspace', 'index.html',
             'library.html', 'library.js', 'catalog.py', 'bridge.py'], cwd=source)
        destination.mkdir()
        subprocess.run(['tar', '-xf', '-', '-C', destination], input=archive, check=True)
        return destination
    raise unittest.SkipTest('Tag v0.4.9 unavailable for compatibility testing')


class Profile(exchange.Client):
    def __init__(self, path, source):
        self.source = source
        super().__init__(path)

    def open(self, **flags):
        env = {k: v for k, v in os.environ.items() if not k.startswith('ATLAS_') and k != 'PYTHONPATH'}
        self.path.mkdir(exist_ok=True)
        env.update(HOME=str(self.path), ATLAS_STATE_DIR=str(self.path), ATLAS_TESTING='1')
        if flags:
            env['ATLAS_TEST_SERVICES'] = json.dumps(flags)
        self.proc = subprocess.Popen(
            [sys.executable, '-B', self.source / 'macOS/host.py', '--root', self.source,
             '--state', self.path, '--port', '0'], cwd=self.source,
            stdin=subprocess.PIPE, stdout=subprocess.PIPE, text=True, env=env)
        self.origin = self.proc.stdout.readline().strip()
        if not self.origin.startswith('http://127.0.0.1:'):
            self.close()
            raise RuntimeError('Test host did not start')

    def restart(self, **flags):
        self.close()
        self.open(**flags)

    def rows(self, sql, *params):
        uri = (self.path / 'library.sqlite3').as_uri() + '?mode=ro'
        with closing(sqlite3.connect(uri, uri=True)) as db:
            return db.execute(sql, params).fetchall()


@unittest.skipUnless(os.environ.get('ATLAS_RELAY_BINARY'), 'Requires the isolated test relay')
class Compatibility(unittest.TestCase):
    start = exchange.Exchange.start
    stop = exchange.Exchange.stop
    wait = exchange.Exchange.wait
    share = exchange.Exchange.share

    def connect(self, current_owner):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        home = Path(temp.name).resolve()
        old = old_client(home / '0.4.9')
        current = home / '0.5.0'
        current.mkdir()
        for filename in ('index.html', 'library.html', 'library.js', 'catalog.py', 'bridge.py'):
            shutil.copyfile(exchange.ROOT / filename, current / filename)
        shutil.copytree(exchange.ROOT / 'workspace', current / 'workspace')
        shutil.copytree(exchange.ROOT / 'macOS', current / 'macOS', ignore=shutil.ignore_patterns('__pycache__'))
        roots = iter([current, old] if current_owner else [old, current])
        with patch.object(exchange, 'Client', side_effect=lambda path: Profile(path, next(roots))):
            exchange.Exchange.setUp(self)
        self.new, self.old = (self.a, self.b) if current_owner else (self.b, self.a)
        self.share()
        self.route = 'items?id=' + self.board
        self.settle()

    def settle(self):
        def synced(states):
            return (all(s['inplace'] and s['room']['connection'] == 'online' and not s['room']['queued']
                        for s in states) and states[0]['room']['cursor'] == states[1]['room']['cursor'])
        exchange.eventually(lambda: [p.call('state', board=self.board) for p in (self.a, self.b)], synced)

    def edit(self, profile, marker, filename='one.html'):
        item = profile.api(self.route)
        item['value']['package']['files'][filename] += marker
        profile.api(self.route, item)

    def files(self, profile):
        return profile.api(self.route)['value']['package']['files']

    def reconcile(self, current_owner):
        self.connect(current_owner)
        before = self.old.api(self.route)
        self.new.restart(team=False)
        room = self.new.call('state', board=self.board)['room']
        self.assertEqual((room['connection'], room['issue'], room['queued']), ('offline', 'disabled', 0))
        self.assertFalse(self.new.call('dashboard')['rooms'])
        self.edit(self.new, 'Offline-05')
        outbox = 'SELECT op FROM team_outbox WHERE board=? ORDER BY seq'
        pending = self.new.rows(outbox, self.board)
        self.assertEqual(len(pending), 1)
        self.new.restart(team=False)
        self.assertEqual(self.new.rows(outbox, self.board), pending)
        self.assertEqual(self.new.call('state', board=self.board)['room']['queued'], 1)
        self.assertTrue(self.files(self.new)['one.html'].endswith('Offline-05'))
        self.assertEqual(self.old.api(self.route), before)
        self.new.restart()
        self.settle()
        self.assertEqual(self.new.rows(outbox, self.board), [])
        status = self.new.call('state',board=self.board)['room']
        self.assertEqual(status['delivery'],{'state':'accepted'})
        self.assertIsNone(status['peerStatus'])
        self.assertIsNone(self.old.call('state',board=self.board)['room'].get('presence'))
        self.assertEqual(self.old.rows('SELECT op FROM team_seen WHERE board=? AND op=?',
                                       self.board, pending[0][0]), pending)
        self.assertEqual(self.old.api(self.route)['rev'], before['rev'] + 1)
        self.assertEqual(self.files(self.old), self.files(self.new))
        self.edit(self.old, 'Reply-049')
        exchange.eventually(lambda: self.files(self.new)['one.html'], lambda body: body.endswith('Reply-049'))
        self.settle()
        self.new.restart()
        self.settle()
        self.assertEqual(self.old.api(self.route)['rev'], before['rev'] + 2)
        for profile in (self.new, self.old):
            self.assertTrue(self.files(profile)['one.html'].endswith('Offline-05Reply-049'))
            self.assertFalse(profile.rows('SELECT seq FROM team_rejected WHERE board=?', self.board))

    def test_owner_05_editor_049(self):
        self.reconcile(current_owner=True)

    def test_owner_049_editor_05(self):
        self.reconcile(current_owner=False)

    def test_concurrent_edits_preserve_both_versions(self):
        self.connect(current_owner=True)
        self.new.restart(team=False)
        self.edit(self.new, 'Owner-05')
        self.edit(self.old, 'Editor-049')
        self.wait(self.old, lambda state: not state['room']['queued'])
        self.assertTrue(self.files(self.new)['one.html'].endswith('Owner-05'))
        self.new.restart()
        self.settle()
        files = self.files(self.old)
        self.assertEqual(self.files(self.new), files)
        self.assertEqual(len(files), 3)
        for marker in ('Owner-05', 'Editor-049'):
            self.assertEqual(sum(body.endswith(marker) for body in files.values()), 1)

    def test_disabling_discussions_preserves_incoming_messages(self):
        self.connect(current_owner=False)
        self.new.restart(discussions=False)
        self.settle()
        decision = self.old.call('decision', board=self.board, decision='record', text='Оставить макет')['id']
        self.wait(self.new, lambda s: any(e['id'] == decision for e in s['feed']))
        anchor = self.old.call('anchor', board=self.board, anchor={'id': 'one'})
        msg = self.old.call('message', board=self.board, text='Проверить цену',
                            anchor={**anchor, 'point': {'x': .2, 'y': .3}})['id']
        later = self.old.call('decision', board=self.board, decision='record', text='Макет согласован')['id']
        self.edit(self.old, 'Independent-049', 'two.html')
        exchange.eventually(lambda: self.files(self.new)['two.html'], lambda body: body.endswith('Independent-049'))
        self.settle()
        saved = self.new.rows("SELECT body FROM team_feed WHERE board=? AND kind='message' AND id=?", self.board, msg)
        self.assertEqual([json.loads(body)['text'] for body, in saved], ['Проверить цену'])
        hidden = self.new.call('state', board=self.board)
        self.assertFalse(hidden['pins'])
        self.assertNotIn(msg, [event['id'] for event in hidden['feed']])
        self.assertIn(later, [event['id'] for event in hidden['feed']])
        visible = self.new.call('state', board=self.board, event=decision)['feed']
        self.assertEqual([event['id'] for event in visible], [decision])
        self.assertEqual(self.new.call('state', board=self.board, event=msg)['feed'], [])
        dashboard = self.new.call('dashboard')
        for area in ('inbox', 'activity'):
            self.assertNotIn(msg, [row.get('id') for row in dashboard[area]])
        with self.assertRaises(HTTPError) as error:
            self.new.call('message', board=self.board, text='Служба отключена')
        self.assertIn(error.exception.code, (400, 403))
        self.new.restart()
        self.settle()
        state = self.new.call('state', board=self.board)
        self.assertEqual([e['text'] for e in state['feed'] if e['id'] == msg], ['Проверить цену'])
        restored = self.new.call('state', board=self.board, event=msg)['feed']
        self.assertEqual([event['id'] for event in restored], [msg])
        self.assertEqual([pin['id'] for pin in state['pins']], [msg])
        reply = self.new.call('message', board=self.board, thread=msg, text='Проверено')['id']
        self.wait(self.old, lambda s: any(e['id'] == reply for e in s['feed']))
        self.settle()
        feed = self.old.call('state', board=self.board)['feed']
        self.assertEqual([(e['thread'], e['text']) for e in feed if e['id'] == reply], [(msg, 'Проверено')])
        followup = self.old.call('message', board=self.board, thread=msg, text='Спасибо')['id']
        received = self.wait(self.new, lambda s: any(e['id'] == followup for e in s['feed']))
        self.assertEqual([e['id'] for e in received['feed'] if e['kind'] == 'message'], [msg, reply, followup])
