"""Receipt and liveness are independent. All peers and encrypted traffic stay on loopback."""
import json
import os
from pathlib import Path
import signal
import sys
import tempfile
import time
from types import SimpleNamespace
import unittest
from unittest.mock import patch
from urllib.parse import quote

from checks import test_exchange as exchange

sys.path.insert(0,str(exchange.ROOT/'macOS'))
import collaboration
import delivery
import team_store
import transport
sys.path.pop(0)


@unittest.skipUnless(os.environ.get('ATLAS_RELAY_BINARY'), 'Requires isolated atlas-sync')
class Pair(unittest.TestCase):
    setUp = exchange.Exchange.setUp
    start = exchange.Exchange.start
    stop = exchange.Exchange.stop
    wait = exchange.Exchange.wait
    share = exchange.Exchange.share

    def state(self, client):
        return client.call('state',board=self.board)['room']

    def arrived(self, client, state):
        return self.wait(client,lambda s:s['room']['delivery']['state']==state)['room']

    def test_guest_return_after_service_restart_and_no_cursor(self):
        self.share()
        self.arrived(self.a,'applied')
        self.b.close()
        self.stop()
        self.a.call('message',board=self.board,text='Только один раз')
        saved=self.arrived(self.a,'local')
        self.assertGreater(saved['queued'],0)
        self.a.close()
        self.start()
        self.a.open()
        accepted=self.arrived(self.a,'accepted')
        self.assertIsNone(accepted['peerStatus'])
        self.assertIsNone(accepted.get('presence'))
        self.a.close()
        self.b.open()
        self.wait(self.b,lambda s:any(e.get('text')=='Только один раз' for e in s['feed']))
        self.b.close()
        self.a.open()
        self.arrived(self.a,'accepted')
        self.b.open()
        applied=self.arrived(self.a,'applied')
        self.assertEqual(applied['peerStatus'],{'state':'online'})
        self.assertIsNone(applied.get('presence'))
        self.assertEqual(sum(m.get('text')=='Только один раз' for m in self.b.call('state',board=self.board)['feed']),1)
        self.b.call('message',board=self.board,text='Обратная правка')
        self.arrived(self.b,'applied')
        self.assertNotIn(b'atlas-delivery-v1',(Path(self.env['ATLAS_DATA_DIR'])/'atlas.db').read_bytes())

    def test_viewer_confirms_without_edit_rights_and_expires(self):
        self.share('viewer')
        self.arrived(self.a,'applied')
        self.a.call('message',board=self.board,text='Передано наблюдателю')
        active=self.arrived(self.a,'applied')
        self.assertEqual(active['peerStatus'],{'state':'online'})
        self.assertIsNone(active.get('presence'))
        self.b.close()
        missing=exchange.eventually(lambda:self.state(self.a),lambda r:r['peerStatus'] is None,timeout=delivery.TTL+6)
        self.assertEqual(missing['delivery']['state'],'applied')
        self.assertEqual(missing['connection'],'online')

    def test_suspended_guest_catches_up_after_transport_restart(self):
        self.share()
        self.arrived(self.a,'applied')
        route='items?id='+self.board
        before=self.b.api(route)
        active=self.b.proc
        active.send_signal(signal.SIGSTOP)
        try:
            self.stop()
            self.wait(self.a,lambda s:s['room']['connection']!='online')
            item=self.a.api(route)
            item['value']['package']['files']['two.html']='<h1>Вариант B</h1>'
            self.a.api(route,item)
            self.arrived(self.a,'local')
            self.start()
            self.arrived(self.a,'accepted')
        finally:
            if active.poll() is None:active.send_signal(signal.SIGCONT)
        self.arrived(self.a,'applied')
        self.b.close()
        self.b.open()
        self.wait(self.b,lambda s:s['room']['connection']=='online')
        after=self.b.api(route)
        self.assertEqual(after['rev'],before['rev']+1)
        self.assertEqual(after['value']['package']['files'],item['value']['package']['files'])

    def test_new_kind_is_kept_reported_and_does_not_block_known_edits(self):
        self.share()
        self.arrived(self.a,'applied')
        self.b.close()
        with patch.dict(os.environ,ATLAS_TESTING='1'):
            store=team_store.Store(self.b.path/'library.sqlite3')
            with store.db() as db:
                store.queue(db,self.board,dict(kind='future-test-kind',text='unavailable'))
                operation=team_store.local(db,'delivery-out:'+self.board)['op']
        self.b.open()
        self.arrived(self.b,'blocked')
        self.a.close()
        stored=team_store.Store(self.a.path/'library.sqlite3')
        with stored.db(False) as db:
            rejected=db.execute('SELECT body FROM team_rejected WHERE board=?',(self.board,)).fetchall()
            self.assertEqual([json.loads(r[0])['op'] for r in rejected],[operation])
        self.a.open()
        self.b.call('message',board=self.board,text='После неизвестного события')
        self.arrived(self.b,'applied')
        self.assertEqual(sum(m.get('text')=='После неизвестного события'
                             for m in self.a.call('state',board=self.board)['feed']),1)
        with stored.db(False) as db:
            self.assertEqual(db.execute('SELECT count(*) FROM team_rejected WHERE board=?',(self.board,)).fetchone()[0],1)

    def test_conflicting_notes_are_preserved_without_a_false_success(self):
        self.share(include_notes=True)
        self.arrived(self.a,'applied')
        route='notes?id='+quote(json.dumps([self.board,'one']))
        self.stop()
        for client,body in ((self.a,'Вариант A'),(self.b,'Вариант B')):
            client.api(route,dict(rev=0,value=dict(writer=body,seq=1,text=body)))
            self.arrived(client,'local')
        self.start()
        for client in (self.a,self.b):
            self.arrived(client,'blocked')
            events=client.call('state',board=self.board)['feed']
            issues=[item for e in events if e['kind']=='conflict' for item in e['details']['items']]
            self.assertEqual(len(issues),1)
            self.assertEqual({issues[0]['ours'],issues[0]['theirs']},{'Вариант A','Вариант B'})


class Reports(unittest.TestCase):
    def setUp(self):
        folder=tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        env=patch.dict(os.environ,ATLAS_TESTING='1')
        env.start()
        self.addCleanup(env.stop)
        sys.path.insert(0,str(exchange.ROOT/'macOS'))
        self.addCleanup(sys.path.pop,0)
        root=Path(folder.name)
        self.team=collaboration.Team(SimpleNamespace(root=root,database=root/'library.sqlite3',services={'assistants':False}))
        self.addCleanup(self.team.close)
        self.store=self.team.store
        self.reports=self.team.sync.reports
        self.board='shared-'+'a'*32
        self.seed=os.urandom(32)
        with self.store.db() as db:
            self.me=transport.device(self.store.vault.seed(db))
            db.execute("INSERT INTO team_rooms(board,project,server,owner,peer,role,peer_role,state) "
                       "VALUES(?,?,?,?,?,'owner','editor','active')",
                       (self.board,'a'*32,'http://127.0.0.1:3100',self.me,transport.device(self.seed)))
            self.info=team_store.room(db,self.board)

    def test_no_invented_ack_for_wrong_scope_id_sequence_or_expiry(self):
        info=self.info
        key='delivery-out:'+self.board
        with self.store.db() as db:
            self.store.queue(db,self.board,dict(kind='message',text='private'))
            op=team_store.local(db,key)['op']
            self.store.queue(db,self.board,dict(kind='models'))
            delivery.accepted(db,info,op,9)
            self.assertEqual(self.reports.delivery(db,info)['state'],'accepted')
        receipt=dict(op=op,seq=9,state='applied')
        for change in (dict(seq=10),dict(op='e'*32),dict(seq=True),dict(state='other')):
            self.reports.receive(info,dict(state='online',receipt={**receipt,**change}))
        for change in (dict(peer='f'*64),dict(project='c'*32),dict(epoch=2)):
            self.reports.receive(dict(info,**change),dict(state='online',receipt=receipt))
        with self.store.db(False) as db:
            self.assertEqual(self.reports.delivery(db,info)['state'],'accepted')
        self.reports.receive(info,dict(state='online',receipt=receipt))
        serial=self.store.serial
        self.reports.receive(info,dict(state='online',receipt=receipt))
        self.assertEqual(self.store.serial,serial)
        with patch.object(delivery.time,'monotonic',return_value=time.monotonic()+delivery.TTL+1):
            self.reports.expire(self.board)
            self.assertIsNone(self.reports.peer(info))
        self.assertGreater(self.store.serial,serial)
        with self.store.db() as db:
            self.assertEqual(self.reports.delivery(db,info)['state'],'applied')
            self.store.queue(db,self.board,dict(kind='message',text='next'))
        self.reports.receive(info,dict(state='online',receipt=receipt))
        with self.store.db(False) as db:
            self.assertEqual(self.reports.delivery(db,info)['state'],'local')

    def test_no_progress_or_untrusted_fields_leak(self):
        for p in (None,{},dict(bytes=True,total=10),dict(bytes=3,total=1),dict(bytes=0,total=0),
                  dict(bytes=-1,total=2),dict(bytes=1,total=1<<65),dict(bytes=1,total=9,blobs=1)):
            self.reports.receive(self.info,dict(state='receiving',progress=p,name='private',x=1,y=5))
            self.assertEqual(self.reports.peer(self.info),{'state':'receiving'})
        self.reports.receive(self.info,dict(state='receiving',progress=dict(bytes=10,total=20,blobs=True,title='secret')))
        self.assertEqual(self.reports.peer(self.info)['progress'],dict(bytes=10,total=20,blobs=True))
        self.assertEqual(self.store.points,{})

    def test_unknown_packet_survives_and_partial_delivery_is_never_applied(self):
        info=self.info
        data=transport.pack(self.seed,self.me,info['project'],info['epoch'],dict(kind='future-extension',text='x'*transport.CHUNK))
        self.assertGreater(len(data),1)
        key='delivery-in:'+self.board
        for seq,part in enumerate(data,1):
            packet=dict(part,device=info['peer'],seq=seq,epoch=info['epoch'])
            with self.store.db() as db:
                self.team.sync.replay(db,team_store.room(db,self.board),packet)
                if seq<len(data):self.assertIsNone(team_store.local(db,key))
        with self.store.db(False) as db:
            status=team_store.local(db,key)
            self.assertEqual((status['state'],status['seq'],status['op']),('blocked',seq,packet['op']))
            raw=db.execute('SELECT body FROM team_rejected WHERE board=? AND seq=?',(self.board,seq)).fetchone()
            self.assertEqual(json.loads(raw[0]),packet)
            self.assertEqual(db.execute('SELECT count(*) FROM team_parts WHERE board=?',(self.board,)).fetchone()[0],len(data)-1)
            self.assertEqual(team_store.room(db,self.board)['cursor'],seq)
        self.assertTrue(delivery.valid_receipt(status))

    def test_uncommitted_and_uninstalled_changes_do_not_get_receipts(self):
        board,info=self.board,self.info
        part=dict(device=info['peer'],op='a'*32,seq=1)
        with self.store.db() as db:delivery.incoming(db,info,part,'installing')
        class Client:
            delivery_reports=True
            def call(_,action,**kw):
                self.assertEqual(action,'presence')
                self.assertIs(kw['delivery'],True)
        with self.store.db(False) as db:seed=self.store.vault.seed(db)
        def report():return self.reports.send(info,Client(),seed)
        self.assertNotIn('receipt',report())
        with self.assertRaises(RuntimeError):
            with self.store.db() as db:
                delivery.installed(db,info)
                self.assertNotIn('receipt',report())
                raise RuntimeError('interrupted')
        self.assertNotIn('receipt',report())
        with self.store.db() as db:delivery.installed(db,info)
        self.assertEqual(report()['receipt'],{'state':'applied','op':part['op'],'seq':1})
        self.assertIsNone(self.reports.send(info,SimpleNamespace(delivery_reports=False),seed))
