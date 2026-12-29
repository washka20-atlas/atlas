"""Real-time #5 regression on isolated iroh and atlas-sync. About two minutes."""
import os
from pathlib import Path
import sys
import time
import unittest
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from checks import test_download_control as fixture
from checks.test_exchange import eventually
from team_changes import after_package
from team_store import save_package
import transport
import variants

RATE = 50 << 10


class SlowLink(fixture.DownloadControl):
    def test_slow_transfer(self):
        html = '<p>' + 'a' * (9 << 18) + '</p>'
        self.source_html(html)
        original = transport.Relay.call
        measured = []

        def owner_room():
            return self.owner.call('state', board=board, before=1)['room']

        def limited(client, action, *, progress=None, download=None, **args):
            if not progress or (action == 'pull' and (not download or download.after != 0)):
                return original(client, action, progress=progress, download=download, **args)
            started = time.monotonic()
            offset = download.offset if download else 0
            observed = None

            def pace(size, total):
                nonlocal observed
                progress(size, total)
                if size <= offset or total < 2 << 20:
                    return
                time.sleep(max(0, started + (size - offset) / RATE - time.monotonic()))
                elapsed = time.monotonic() - started
                if elapsed >= 32 and observed is None:
                    room = self.room(board)
                    peer = owner_room().get('peerStatus') or {}
                    observed = (room['connection'], room.get('progress', {}).get('direction'), room['issue'],
                                room['delivery']['state'], peer)
                    print(f'{action} at 32s {observed}', flush=True)
                if size == total:
                    measured.append((action, observed, offset, total, elapsed))
                    print(f'{action} offset={offset} total={total} transferred={total-offset} '
                          f'in {elapsed:.2f}s ({(total-offset)/elapsed/1024:.1f} KiB/s)', flush=True)

            return original(client, action, progress=pace, download=download, **args)

        with self.pause_record(1) as (board, saved, offsets):
            self.restart()
            self.assertEqual(self.assert_paused(board), saved)
            with patch.object(transport.Relay, 'call', limited):
                self.call('download_resume', board=board)
                eventually(lambda: self.room(board),
                           lambda r: r['state'] == 'active' and r['connection'] == 'online' and not r['queued'], timeout=95)
                self.assertEqual(offsets, [0, saved])
                self.assert_html(board, html)
                eventually(lambda: owner_room()['delivery']['state'], lambda s: s == 'applied', timeout=20)
                changed = html.replace('a', 'b')
                store = self.team.store
                with store.db() as db:
                    before = variants.record(db, 'items', board)['package']
                    after = dict(before, files={**before['files'], 'one.html': changed})
                    save_package(db, board, after)
                    after_package(store, db, board, before, after)
                store.notify()
                eventually(lambda: self.room(board), lambda r: not r['queued'] and r['connection'] == 'online', timeout=95)
                eventually(lambda: self.room(board)['delivery']['state'], lambda s: s == 'applied', timeout=20)
                eventually(lambda: owner_room()['cursor'], lambda seq: seq == self.room(board)['cursor'] and seq > 1)
                self.assertTrue(self.owner.api('items?id=' + board)['value']['package']['files']['one.html'] == changed)
        self.assertEqual([x[0] for x in measured], ['pull', 'push'])
        for action, state, offset, total, elapsed in measured:
            self.assertEqual(state[:4], ('transferring', action, '', 'idle' if action == 'pull' else 'local'))
            self.assertGreater(elapsed, 30)
            self.assertEqual(offset, saved if action == 'pull' else 0)
            self.assertGreaterEqual(total, 3 << 20)
            if action == 'pull':
                self.assertEqual(state[4].get('state'), 'receiving')
                remote = state[4]['progress']
                self.assertTrue(saved < remote['bytes'] < total)
                self.assertEqual(remote['total'], total)
                self.assertIs(remote['blobs'], False)
            else:
                self.assertEqual(state[4].get('state'), 'online')


if __name__ == '__main__':
    if not all(os.environ.get(key) for key in ('ATLAS_RELAY_BINARY','ATLAS_INTERNET_BINARY')):
        raise SystemExit('Set ATLAS_RELAY_BINARY and ATLAS_INTERNET_BINARY')
    os.environ['ATLAS_TESTING'] = '1'
    unittest.main(defaultTest='SlowLink.test_slow_transfer')
