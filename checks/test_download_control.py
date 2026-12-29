"""Control the first download on a loopback guest without stopping its other rooms."""
import base64
from contextlib import contextmanager
import hashlib
import http.client
import os
from pathlib import Path
import random
import signal
import sys
import tempfile
import threading
from types import SimpleNamespace
import unittest
from unittest.mock import patch
from urllib.error import HTTPError

from checks.test_exchange import Client, ROOT, eventually

sys.path.insert(0, str(ROOT / 'macOS'))
import blob_transfer
import collaboration
import team_sync
import variants
sys.path.pop(0)


@unittest.skipUnless(os.environ.get('ATLAS_INTERNET_BINARY'), 'Requires loopback iroh')
class DownloadControl(unittest.TestCase):
    def setUp(self):
        sys.path.insert(0, str(ROOT / 'macOS'))
        self.addCleanup(sys.path.remove, str(ROOT / 'macOS'))
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        home = Path(tmp.name).resolve()
        self.owner = Client(home / 'owner')
        self.addCleanup(self.owner.close)
        self.source = self.owner.board()
        self.url = self.owner.call('internet_start', host=True, consent=True)['url']
        port = self.owner.call('settings')['internet']['test_port']
        env = patch.dict(os.environ, ATLAS_TESTING='1', ATLAS_INTERNET_TEST_PORT=str(port))
        env.start()
        self.addCleanup(env.stop)
        guest = home / 'guest'
        guest.mkdir()
        self.profile = SimpleNamespace(root=guest, database=guest / 'library.db')
        self.team = collaboration.Team(self.profile)
        self.addCleanup(self.close_guest)

    def close_guest(self):
        self.team.close()
        for worker in list(self.team.sync.threads.values()):
            worker.join(timeout=5)
            self.assertFalse(worker.is_alive())

    def restart(self):
        self.close_guest()
        self.team = collaboration.Team(self.profile)

    def call(self, action, **args):
        return self.team.command(dict(action=action, **args))

    def room(self, board):
        return self.call('state', board=board, before=1)['room']

    def invite(self, *, blobs=False):
        offer = self.owner.call('share', board=self.source, server=self.url, role='editor', blobs=blobs)
        board = offer['board']
        request = self.call('join', link=offer['link'], consent=True)
        pending = eventually(lambda: self.owner.call('state', board=board)['room']['pending'], bool)
        self.owner.call('accept', board=board, device=pending, words=request['words'])
        return board

    def online(self, board):
        return eventually(lambda: self.room(board), lambda r: r['state']=='active' and r['connection']=='online')

    def source_html(self, text):
        row = self.owner.api('items?id='+self.source)
        row['value']['package']['files']['one.html'] = text
        self.owner.api('items?id='+self.source, row)

    def assert_paused(self, board):
        room = eventually(lambda: self.room(board), lambda r: r['connection']=='waiting' and r.get('saved'))
        self.assertEqual(room['state'], 'receiving')
        self.assertIs(room['download_paused'], True)
        saved = room['saved']
        self.assertGreater(saved['bytes'], 0)
        self.assertEqual(saved['offset'], saved['bytes'])
        self.assertLess(saved['bytes'], saved['total'])
        with self.team.store.db(False) as db:
            self.assertTrue(variants.record(db, 'items', board) is None)
        return saved['offset']

    def assert_html(self, board, html):
        with self.team.store.db(False) as db:
            actual = variants.record(db, 'items', board)['package']['files']['one.html']
            self.assertEqual(hashlib.sha256(actual.encode()).digest(), hashlib.sha256(html.encode()).digest())

    @contextmanager
    def pause_record(self, seq):
        offsets = []
        blocked, release = threading.Event(), threading.Event()
        original = http.client.HTTPResponse.read1

        def slow_read(response, n):
            record = response.getheader('X-Atlas-Record')
            if record and record.split()[2] == str(seq):
                total, offset = int(record.split()[5]), int(record.split()[-2])
                if response.length == total - offset:
                    offsets.append(offset)
                if total - response.length >= 700_000 and not blocked.is_set():
                    blocked.set()
                    release.wait(5)
            return original(response, n)

        with patch.object(http.client.HTTPResponse, 'read1', slow_read):
            board = self.invite()
            try:
                self.assertTrue(blocked.wait(15))
                self.assertIs(self.room(board)['download_paused'], False)
                self.call('download_pause', board=board)
            finally:
                release.set()
            yield board, self.assert_paused(board), offsets

    def test_v1_pause_restart_resume(self):
        html = '<p>' + 'a' * (4 << 20) + '</p>'
        self.source_html(html)
        with self.pause_record(1) as (board, saved, offsets):
            self.restart()
            self.assertEqual(self.assert_paused(board), saved)
            # The guest can pause part one before the owner's final part is acknowledged.
            owner = eventually(lambda:self.owner.call('state',board=board,before=1)['room'],
                               lambda r:(r.get('peerStatus') or {}).get('state')=='paused' and
                               r['peerStatus'].get('progress',{}).get('bytes')==saved and
                               r['delivery']['state']=='accepted',timeout=18)
            self.assertFalse(owner['peerStatus']['progress']['blobs'])
            self.call('download_resume', board=board)
            completed = self.online(board)
        self.assertEqual(offsets, [0, saved])
        self.assertNotIn('saved', completed)
        self.assert_html(board, html)

    def assert_discarded(self, board, state):
        room = eventually(lambda: self.room(board), lambda r: r['state'] == state)
        self.assertNotIn('saved', room)
        self.assertNotIn('blobResult', room)
        dashboard = self.call('dashboard')
        for key in ('inbox', 'projects', 'rooms'):
            self.assertNotIn(board, [item.get('board') for item in dashboard[key]])
        with self.team.store.db(False) as db:
            self.assertTrue(variants.record(db, 'items', board) is None)
            self.assertFalse(db.execute('SELECT 1 FROM team_parts WHERE board=?', (board,)).fetchone())
            self.assertFalse(db.execute('SELECT 1 FROM team_downloads WHERE board=?', (board,)).fetchone())
            self.assertFalse(db.execute('SELECT 1 FROM team_local WHERE k=?', ('blob-in:'+board,)).fetchone())
        self.assertFalse(any((self.profile.root / 'Transfers' / board).glob('*')))

    def assert_cancelled_after_restart(self, board):
        self.assert_discarded(board, 'cancelled')
        self.assertEqual(self.owner.call('state', board=board)['room']['state'], 'active')
        self.restart()
        self.assert_discarded(board, 'cancelled')
        self.assertNotIn(board, self.team.sync.threads)
        with self.assertRaises(ValueError):
            self.call('download_resume', board=board)

    def delivered(self, board, text):
        self.owner.call('message', board=board, text=text)
        eventually(lambda: self.call('state', board=board)['feed'],
                   lambda rows: any(row.get('text') == text for row in rows))

    def test_v1_cancel_second_record_keeps_live_sibling(self):
        old = self.invite()
        self.online(old)
        route = self.team.sync.internet.guests[self.url]
        self.source_html('<p>' + 'a' * (7 << 20) + '</p>')
        with self.pause_record(2) as (board, saved, offsets):
            self.assertEqual(self.room(board)['transfer']['received'], 1)
            self.delivered(old, 'while paused')
            self.source_html('<p>replacement</p>')
            new = self.invite()
            self.online(new)
            self.assert_html(new, '<p>replacement</p>')
            self.assertEqual(self.assert_paused(board), saved)
            self.call('download_cancel', board=board)
            self.delivered(old, 'after cancellation')
            self.assertIs(self.team.sync.internet.guests[self.url], route)
            self.assert_cancelled_after_restart(board)
            self.online(old)
            self.online(new)
            self.delivered(new, 'after restart')
            self.assertEqual(offsets, [0])
        self.assert_html(new, '<p>replacement</p>')
        self.assert_discarded(board, 'cancelled')
        self.delivered(old, 'after new invitation')

    def test_pause_before_first_byte_and_protect_installed_board(self):
        sync = self.team.sync
        pull = sync.pull
        blocked, release = threading.Event(), threading.Event()

        def wait_before_pull(*args, **kwargs):
            blocked.set()
            release.wait(5)
            return pull(*args, **kwargs)

        with patch.object(sync, 'pull', wait_before_pull):
            board = self.invite()
            try:
                self.assertTrue(blocked.wait(15))
                self.call('download_pause', board=board)
            finally:
                release.set()
        for action in ('download_pause', 'download_resume', 'download_cancel'):
            with self.assertRaises(HTTPError):
                self.owner.call(action, board=board)
        paused = self.room(board)
        self.assertIs(paused['download_paused'], True)
        self.assertEqual(paused['connection'], 'waiting')
        self.assertNotIn('saved', paused)
        self.call('download_resume', board=board)
        self.online(board)
        for action in ('download_pause', 'download_resume', 'download_cancel'):
            with self.assertRaises(ValueError):
                self.call(action, board=board)
        self.assert_html(board, self.owner.api('items?id='+self.source)['value']['package']['files']['one.html'])
        self.delivered(board, 'still active')

    def test_old_client_finished_paused_copy(self):
        board=self.invite()
        self.online(board)
        with self.team.store.db() as db:
            db.execute("UPDATE team_rooms SET stage='download-paused' WHERE board=?",(board,))
        self.restart()
        self.online(board)
        self.delivered(board,'after older version')

    def control_blob(self, action):
        text = base64.b64encode(random.Random(49).randbytes(4 << 20)).decode('ascii')
        html = '<pre>' + text + '</pre>'
        self.source_html(html)
        blocked, release = threading.Event(), threading.Event()
        read_event = blob_transfer.read_event

        def slow_event(child, timeout):
            event = read_event(child, timeout)
            if (child.args[-1] == 'blob-fetch' and event.get('bytes') and not event.get('done')
                    and not blocked.is_set()):
                # Stop only this test's receiver. The real pause/cancel command must terminate it.
                child.send_signal(signal.SIGSTOP)
                try:
                    blocked.set()
                    release.wait(14)
                finally:
                    child.send_signal(signal.SIGCONT)
            return event

        with patch.object(blob_transfer, 'read_event', slow_event):
            board = self.invite(blobs=True)
            try:
                self.assertTrue(blocked.wait(15))
                if action=='download_pause':
                    eventually(lambda:self.room(board)['network']['peer'],bool,timeout=12)
                    self.assertEqual(self.room(board)['state'],'receiving')
                parts = list((self.profile.root / 'Transfers' / board).glob('.*.part'))
                self.assertEqual(len(parts), 1)
                self.assertGreater(parts[0].stat().st_size, 0)
                self.assertLess(parts[0].stat().st_size, self.room(board)['progress']['total'])
                self.call(action, board=board)
            finally:
                release.set()
        return board, html

    def test_blob_pause_restart_resume(self):
        board, html = self.control_blob('download_pause')
        saved = self.assert_paused(board)
        self.restart()
        self.assertEqual(self.assert_paused(board), saved)
        owner = eventually(lambda:self.owner.call('state',board=board,before=1)['room'],
                           lambda r:(r.get('peerStatus') or {}).get('state')=='paused' and
                           r['peerStatus'].get('progress',{}).get('bytes')==saved,timeout=18)
        self.assertTrue(owner['peerStatus']['progress']['blobs'])
        self.assertEqual(owner['delivery']['state'],'accepted')
        self.call('download_resume', board=board)
        completed = self.online(board)
        resumed = completed['blobResult']['resumed']
        self.assertGreater(resumed, 0)
        self.assertLessEqual(resumed, saved)
        self.assertNotIn('saved', completed)
        eventually(lambda:self.owner.call('state',board=board,before=1)['room']['delivery']['state'],
                   lambda state:state=='applied')
        self.assert_html(board, html)

    def test_blob_cancel_during_fetch(self):
        board, _ = self.control_blob('download_cancel')
        self.assertNotIn(self.url,self.team.sync.internet.guests)
        self.assert_cancelled_after_restart(board)

    def test_v1_revoke_while_paused(self):
        self.source_html('<p>' + 'a' * (4 << 20) + '</p>')
        with patch.object(team_sync, 'PAUSED_STATUS_INTERVAL', .1), self.pause_record(1) as (board, _, offsets):
            self.owner.call('revoke', board=board)
            self.assert_discarded(board, 'revoked')
            self.assertEqual(offsets, [0])
        with self.assertRaises(ValueError):
            self.call('download_resume', board=board)

    def test_blob_revoke_while_paused(self):
        with patch.object(team_sync, 'PAUSED_STATUS_INTERVAL', .1):
            board, _ = self.control_blob('download_pause')
            self.assert_paused(board)
            self.owner.call('revoke', board=board)
            self.assert_discarded(board, 'revoked')
        with self.assertRaises(ValueError):
            self.call('download_resume', board=board)


if __name__ == '__main__':
    unittest.main()
