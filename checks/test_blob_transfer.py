"""Real loopback transfer between two disposable profiles, interrupted at the guest."""
import base64
import hashlib
import os
from pathlib import Path
import random
import tempfile
import unittest
from unittest.mock import patch
from urllib.error import HTTPError

from checks.test_exchange import Client, eventually


def interrupted_helper(root):
    # Forward the original stdin without inspecting or recording invitation secrets.
    proxy = root / 'cut-internet'
    proxy.write_text('''#!/usr/bin/env python3
import json, os, subprocess, sys, time
from pathlib import Path

binary = ''' + repr(os.environ['ATLAS_INTERNET_BINARY']) + '''
args = [binary, *sys.argv[1:]]
if args[1:] != ['blob-fetch']:
    os.execv(binary, args)
root = Path(__file__).parent
if (root / 'cut').exists():
    sys.exit(1)
with subprocess.Popen(args, stdout=subprocess.PIPE) as child:
    for line in child.stdout:
        event = json.loads(line)
        if event.get('bytes', 0) > 0 and not event.get('done'):
            child.kill()
            child.wait()
            (root / 'cut').touch()
            # Hold EOF until the test observes the real progress in the room.
            sys.stdout.buffer.write(line)
            sys.stdout.buffer.flush()
            deadline = time.monotonic() + 15
            while not (root / 'release').exists() and time.monotonic() < deadline:
                time.sleep(.02)
            sys.exit(1)
        sys.stdout.buffer.write(line)
        sys.stdout.buffer.flush()
    sys.exit(child.wait())
''')
    proxy.chmod(0o700)
    return str(proxy)


@unittest.skipUnless(os.environ.get('ATLAS_INTERNET_BINARY'), 'Requires loopback iroh')
class BlobTransfer(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name).resolve()
        self.owner = Client(self.root / 'owner')
        self.addCleanup(self.owner.close)
        self.source = self.owner.board()
        self.url = self.owner.call('internet_start', host=True, consent=True)['url']
        port = self.owner.call('settings')['internet']['test_port']
        env = patch.dict(os.environ, ATLAS_INTERNET_TEST_PORT=str(port))
        env.start()
        self.addCleanup(env.stop)

    def connect(self, role='editor', **options):
        invite = self.owner.call('share', board=self.source, server=self.url, role=role, **options)
        self.board = invite['board']
        opted_in = options.get('blobs', False)
        with patch.dict(os.environ, ATLAS_INTERNET_BINARY=interrupted_helper(self.root)):
            self.guest = Client(self.root / 'guest')
        self.addCleanup(self.guest.close)
        self.addCleanup((self.root / 'release').touch)
        self.assertIs(self.guest.call('peek', link=invite['link']).get('blobs', False), opted_in)
        with self.assertRaises(HTTPError):
            self.guest.call('join', link=invite['link'])
        self.assertFalse(self.guest.call('settings')['internet']['enabled'])
        joined = self.guest.call('join', link=invite['link'], consent=True)
        self.assertEqual(joined['board'], self.board)
        pending = eventually(lambda: self.owner.call('state', board=self.board)['room']['pending'], bool)
        with self.assertRaises(HTTPError):
            self.owner.call('accept',board=self.board,device=pending,words='not the same words')
        self.assertIsNone(self.guest.api('items?id='+self.board)['value'])
        self.owner.call('accept', board=self.board, device=pending, words=joined['words'])

    def room(self):
        return self.guest.call('state', board=self.board, before=1)['room']

    def online(self):
        return eventually(self.room, lambda r: r['state']=='active' and r['connection']=='online', timeout=30)

    def test_existing_invitation_keeps_legacy_transport(self):
        self.connect()
        room = self.online()
        self.assertFalse(room.get('blobs'))
        self.assertNotIn('blobResult', room)
        self.assertFalse((self.root / 'cut').exists())
        self.assertEqual(self.guest.api('items?id='+self.board)['rev'], 1)

    def test_viewer_can_receive_and_ack_but_cannot_edit(self):
        self.connect(role='viewer',blobs=True)
        self.assertEqual(self.online()['role'],'viewer')
        result=eventually(lambda:self.owner.call('state',board=self.board)['room'].get('blobResult'),bool)
        self.assertEqual(result['total'],self.room()['blobResult']['total'])
        with self.assertRaises(HTTPError):
            self.guest.call('message',board=self.board,text='not allowed')
        self.assertFalse(any(self.owner.path.rglob(self.board+'/snapshot')))

    def large_html(self, *, random_bytes, size=0):
        # Non-repeating text prevents compression into a single progress block.
        random_text = base64.b64encode(random.Random(48).randbytes(random_bytes)).decode('ascii')
        prefix = '<title>Large</title><pre>' + random_text
        suffix = '</pre>'
        html = prefix + 'x' * max(0, size - len(prefix) - len(suffix)) + suffix
        row = self.owner.api('items?id='+self.source)
        row['value']['package']['files']['one.html'] = html
        self.owner.api('items?id='+self.source, row)
        return hashlib.sha256(html.encode()).digest()

    def interrupted_download(self):
        self.connect(blobs=True, include_history=False)
        partial = eventually(self.room, lambda r: r.get('progress', {}).get('blobs')
                             and r['progress']['bytes'] > 0, timeout=30)
        progress = partial['progress']
        self.assertTrue(partial['blobs'])
        self.assertEqual(partial['state'], 'receiving')
        self.assertEqual(progress['direction'], 'pull')
        self.assertIn(progress['route'], ('direct','relay','unknown'))
        self.assertEqual(progress['offset'], 0)
        self.assertLess(progress['bytes'], progress['total'])
        self.assertTrue((self.root / 'cut').exists())
        parts = list(self.guest.path.rglob('.*.part'))
        self.assertEqual(len(parts), 1)
        received = parts[0].stat().st_size
        self.assertGreaterEqual(received, progress['bytes'])
        self.assertLess(received, progress['total'])
        (self.root / 'release').touch()
        paused = eventually(self.room, lambda r: r.get('saved', {}).get('bytes', 0) > 0)
        self.assertEqual(paused['cursor'], partial['cursor'])
        self.assertEqual(paused['state'], 'receiving')
        self.assertTrue(self.guest.api('items?id='+self.board)['value'] is None,
                        'Incomplete transfer installed a board')
        self.guest.close()
        self.assertEqual(parts[0].stat().st_size, received)
        return progress['total'], parts[0], received

    def test_revoke_during_interrupted_download(self):
        self.large_html(random_bytes=3 << 20)
        total, part, _ = self.interrupted_download()
        self.assertGreater(total, 1 << 20)
        snapshots = list(self.owner.path.rglob(self.board + '/snapshot'))
        self.assertEqual(len(snapshots), 1)
        self.assertEqual(snapshots[0].stat().st_size, total)
        self.owner.call('revoke', board=self.board)
        self.assertFalse(snapshots[0].exists())
        self.assertNotIn('blobResult', self.owner.call('state', board=self.board)['room'])
        self.assertTrue(part.exists())

        self.guest.open()
        room = eventually(self.room, lambda r: r['state'] == 'revoked')
        self.assertNotIn('blobResult', room)
        self.assertNotIn('saved', room)
        self.assertFalse(any(self.guest.path.rglob('.*.part')))
        self.assertFalse((part.parent / 'snapshot').exists())
        self.assertTrue(self.guest.api('items?id='+self.board)['value'] is None,
                        'Revoked transfer installed a board')

    def test_resume_large_html_after_guest_restart(self):
        personal = dict(board_id=self.source, path='/index.html?item='+self.source)
        self.owner.api('project', dict(personal, action='save', title='Private history'))
        self.assertEqual(len(self.owner.api('project', dict(personal, action='list'))), 1)
        expected = self.large_html(random_bytes=6 << 20, size=70 << 20)
        total, part, received = self.interrupted_download()
        self.guest.open()
        room = self.online()
        self.assertTrue(room['blobs'])
        self.assertNotIn('saved', room)
        result = room['blobResult']
        self.assertEqual(result['codec'],'zstd-v1')
        self.assertEqual(result['total'], total)
        self.assertGreaterEqual(result['original'], 70 << 20)
        self.assertLess(result['total'], result['original'])
        self.assertIn(result['route'], ('direct','relay','unknown'))
        self.assertGreater(result['resumed'], 0)
        self.assertLessEqual(result['resumed'], received)
        print('PASS 70 MiB, snapshot={original} wire={total} resumed={resumed} route={route}'.format(**result))
        confirmed = eventually(lambda: self.owner.call('state', board=self.board, before=1)['room']
                               .get('blobResult'), bool)
        for field in ('total', 'original', 'route', 'resumed', 'codec'):
            self.assertEqual(confirmed[field], result[field], field)
        self.assertFalse(part.exists())
        copy = self.guest.api('items?id='+self.board)
        self.assertEqual(copy['rev'], 1)
        html = copy['value']['package']['files']['one.html']
        self.assertEqual(len(html), 70 << 20)
        self.assertEqual(hashlib.sha256(html.encode()).digest(), expected)
        del copy, html
        history = self.guest.api('project', dict(action='list', board_id=self.board,
                                                 path='/index.html?item='+self.board))
        self.assertEqual(len(history), 0)
        for sender, receiver, text in [(self.owner,self.guest,'after resume'),(self.guest,self.owner,'confirmed')]:
            sender.call('message', board=self.board, text=text)
            matches = eventually(lambda: [e for e in receiver.call('state',board=self.board)['feed']
                                          if e.get('text')==text], bool)
            self.assertEqual(len(matches), 1)
        self.assertIs(self.guest.api('items?id='+self.board+'&since=1').get('unchanged'), True)


if __name__ == '__main__':
    unittest.main()
