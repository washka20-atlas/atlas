"""Two disposable Atlas profiles, a real private relay and the Workers runtime.

The full network scenario is opt-in. The default tests never use the public Worker.
"""
from contextlib import contextmanager
import base64
import hashlib
import json
import os
from pathlib import Path
import secrets
import subprocess
import sys
import tempfile
import time
import unittest
from unittest.mock import patch
from urllib.error import HTTPError

from checks.test_exchange import Client, ROOT, eventually

WORKER = ROOT.parent / 'atlas-plugins/cloudflare-worker'
LIVE = os.environ.get('ATLAS_CF_TEST_LIVE') == '1'
LOCAL = (WORKER / 'node_modules/miniflare').is_dir()


@contextmanager
def worker():
    if LIVE:
        yield dict(ATLAS_CF_TEST_OWNER='1')
        return
    key = secrets.token_hex(32)
    process = subprocess.Popen(['node', 'dev.mjs'], cwd=WORKER, stdout=subprocess.PIPE,
                               env=dict(PATH=os.environ['PATH'], PORT='0', ATLAS_RELAY_SECRET=key),
                               text=True)
    try:
        url = json.loads(process.stdout.readline())['url'].replace('/v1/', '/v2/')
        with patch.dict(os.environ, ATLAS_CF_TEST_URL=url):
            yield dict(ATLAS_CF_TEST_SECRET=key)
    finally:
        process.stdout.close()
        process.terminate()
        try:
            process.wait(6)
        except subprocess.TimeoutExpired:
            process.kill()
            process.wait()


class Contract(unittest.TestCase):
    def setUp(self):
        sys.path.insert(0, str(ROOT / 'macOS'))
        self.addCleanup(sys.path.pop, 0)
        import transport
        self.t = transport

    def test_only_guest_ticket_for_this_request(self):
        import cloudflare_link
        project, invitation = secrets.token_hex(16), secrets.token_hex(16)
        url = f'atlas-cf://{project}:40001'
        owner, pin = secrets.token_hex(32), secrets.token_hex(32)
        generation = cloudflare_link.hashlib.sha256(invitation.encode()).hexdigest()[:32]
        def ticket(role):
            return cloudflare_link._ticket(secrets.token_hex(32), project, role, generation)
        link = self.t.invite_link(url, project, invitation, owner, 'editor', pin, ticket=ticket('b'))
        self.assertEqual(self.t.parse_invite(link)['url'], url)
        for bad in (None, '', ticket('a'), ticket('b') + '?'):
            with self.assertRaises(ValueError):
                self.t.invite_link(url, project, invitation, owner, 'editor', pin, ticket=bad)
        with self.assertRaises(ValueError):
            self.t.invite_link(url, project, secrets.token_hex(16), owner, 'editor', pin, ticket=ticket('b'))
        with self.assertRaises(ValueError):
            self.t.invite_link('https://example.com', project, invitation, owner, 'editor', ticket=ticket('b'))
        with self.assertRaises(ValueError):
            self.t.Relay(url, owner, pin)

    def test_signed_compression_is_route_specific(self):
        a,b = os.urandom(32),os.urandom(32)
        project = secrets.token_hex(16)
        event = dict(kind='snapshot', html='<p>Общий экран</p>' * 13000)
        packets = self.t.pack(a, self.t.device(b), project, 1, event, cloud=True)
        self.assertLess(len(packets[0]['body']), 2000)
        parts = [self.t.unpack(b, self.t.device(a), project, 1, dict(rec,device=self.t.device(a)), cloud=True)
                 for rec in packets]
        self.assertEqual(self.t.combine(parts, cloud=True), event)
        with self.assertRaises(ValueError):
            self.t.combine(parts)

    def test_worker_cannot_revoke_a_different_room(self):
        import cloudflare_link as cf
        from types import SimpleNamespace
        key = self.t._key(os.urandom(32))
        owner = bytes(key.verify_key).hex()
        room, generation = secrets.token_hex(16), secrets.token_hex(16)
        ticket = cf._ticket(secrets.token_hex(32),room,'b',generation)
        proof = key.sign(cf._notice(ticket)).signature.hex()
        response = SimpleNamespace(status_code=410, headers={'X-Atlas-Revocation':proof})
        self.assertTrue(cf._verified_refusal(ticket,owner,response))
        self.assertFalse(cf._verified_refusal(ticket.replace(room,secrets.token_hex(16)),owner,response))
        self.assertFalse(cf._verified_refusal(ticket.replace(generation,secrets.token_hex(16)),owner,response))
        self.assertFalse(cf._verified_refusal(ticket,secrets.token_hex(32),response))
        response.status_code = 403
        self.assertFalse(cf._verified_refusal(ticket,owner,response))


@unittest.skipUnless((LIVE or LOCAL) and os.environ.get('ATLAS_RELAY_BINARY'), 'Requires optional Cloudflare Worker and atlas-sync')
class Pair(unittest.TestCase):
    def setUp(self):
        self.home = Path(self.enterContext(tempfile.TemporaryDirectory()))
        self.enterContext(patch.dict(os.environ, ATLAS_TESTING='1', ATLAS_CF_TEST_SECRET='', ATLAS_CF_TEST_OWNER=''))
        self.auth = self.enterContext(worker())
        with patch.dict(os.environ, self.auth):
            self.a = Client(self.home/'owner')
        self.addCleanup(self.a.close)
        self.b = Client(self.home/'editor')
        self.addCleanup(self.b.close)
        self.a.call('profile', name='Владелец')
        self.b.call('profile', name='Коллега')
        self.original = self.a.board()
        self.assertTrue(self.a.call('settings')['cloudflare']['can_host'])
        self.assertFalse(self.b.call('settings')['cloudflare']['can_host'])

    def wait(self, who, cond, timeout=30):
        return eventually(lambda:who.call('state',board=self.board),cond,timeout=timeout)

    def share(self, role='editor', renew=False):
        args = dict(server='cloudflare', board=self.original, role=role)
        with self.assertRaises(HTTPError):
            self.a.call('share',**args)
        result = self.a.call('share',consent=True,**args)
        self.board = result['board']
        if renew:
            old=result
            result=self.a.call('share',consent=True,server='cloudflare',board=self.board,role=role)
            self.assertNotEqual(old['link'],result['link'])
        view=self.b.call('peek',link=result['link'])
        self.assertNotIn('ticket',view)
        self.assertTrue(view['url'].startswith('atlas-cf://'))
        with self.assertRaises(HTTPError):
            self.b.call('join',link=result['link'])
        self.assertFalse(self.b.call('settings')['cloudflare']['enabled'])
        joined=self.b.call('join',link=result['link'],consent=True)
        self.assertEqual(self.b.api('items'),[])
        room=self.wait(self.a,lambda s:bool(s['room']['pending']))['room']
        self.assertEqual(joined['words'],room['words'])
        with self.assertRaises(HTTPError):
            self.a.call('accept',board=self.board,device=room['pending'],words='неверные слова')
        self.assertEqual(self.b.api('items'),[])
        self.a.call('accept',board=self.board,device=room['pending'],words=room['words'])
        self.wait(self.b,lambda s:s['room']['state']=='active',timeout=150)
        self.assertFalse(self.a.call('settings')['internet']['enabled'])
        self.assertFalse(self.b.call('settings')['internet']['enabled'])

    def test_editor(self):
        self.share()
        self.assertIn('Только для друзей',self.b.api('items')[0]['package']['files']['one.html'])
        msg=self.a.call('message',board=self.board,anchor={'id':'one'},text='Уже видно?')
        self.wait(self.b,lambda s:any(e['id']==msg['id'] for e in s['feed']))
        reply=self.b.call('message',board=self.board,thread=msg['id'],text='Да')
        self.wait(self.a,lambda s:any(e['id']==reply['id'] for e in s['feed']))
        self.b.call('cloudflare_set',enabled=False)
        self.wait(self.b,lambda s:s['room']['issue']=='disabled')
        later=self.b.call('message',board=self.board,text='После подключения')
        self.assertTrue(self.b.call('state',board=self.board)['room']['queued'])
        self.b.call('cloudflare_set',enabled=True,consent=True)
        self.wait(self.a,lambda s:any(e['id']==later['id'] for e in s['feed']))
        self.a.close()
        self.b.close()
        with patch.dict(os.environ,self.auth):
            self.a.open()
        self.b.open()
        self.wait(self.b,lambda s:s['room']['connection']=='online')
        after=self.b.call('message',board=self.board,text='После перезапуска')
        got=self.wait(self.a,lambda s:any(e['id']==after['id'] for e in s['feed']))
        self.assertEqual(sum(e['id']==later['id'] for e in got['feed']),1)

    def test_viewer_revoke(self):
        self.share('viewer',renew=True)
        with self.assertRaises(HTTPError):
            self.b.call('message',board=self.board,text='Нельзя')
        self.a.call('revoke',board=self.board)
        self.wait(self.b,lambda s:s['room']['state']=='revoked')
        with self.assertRaises(HTTPError):
            self.b.call('message',board=self.board,text='После отзыва')

    def test_offline_revocation(self):
        self.share()
        self.b.close()
        self.a.call('revoke',board=self.board)
        self.b.open()
        self.wait(self.b,lambda s:s['room']['state']=='revoked')
        with self.assertRaises(HTTPError):
            self.b.call('message',board=self.board,text='После отзыва вне сети')

    def test_large_html(self):
        record=self.a.api('items?id='+self.original)
        size=70 << 20
        prefix='<title>Large</title><pre>'+base64.b64encode(os.urandom(6 << 20)).decode()
        html=prefix+'x'*(size-len(prefix)-6)+'</pre>'
        digest=hashlib.sha256(html.encode()).digest()
        record['value']['package']['files']['one.html']=html
        self.a.api('items?id='+self.original,record)
        del record,html,prefix
        self.share()
        copy=self.b.api('items?id='+self.board)['value']['package']['files']['one.html']
        self.assertEqual(len(copy),size)
        self.assertEqual(hashlib.sha256(copy.encode()).digest(),digest)
        print('PASS 70 MiB HTML: same SHA-256 after signed snapshot delivery',flush=True)

    def test_reject(self):
        result=self.a.call('share',board=self.original,server='cloudflare',consent=True)
        self.board=result['board']
        self.b.call('join',link=result['link'],consent=True)
        self.wait(self.a,lambda s:bool(s['room']['pending']))
        self.a.call('reject',board=self.board)
        self.wait(self.b,lambda s:s['room']['state']=='denied')
        self.assertEqual(self.b.api('items'),[])
        renewed=self.a.call('share',board=self.board,server='cloudflare',consent=True)
        self.b.call('join',link=renewed['link'],consent=True)
        with self.assertRaises(HTTPError):
            self.b.call('join',link=result['link'],consent=True)
        room=self.wait(self.a,lambda s:bool(s['room']['pending']))['room']
        self.a.call('accept',board=self.board,device=room['pending'],words=room['words'])
        self.wait(self.b,lambda s:s['room']['state']=='active')
