"""Reproduce a live helper with a stalled transport, never contacting the public network."""
import http.client
import os
from pathlib import Path
import ssl
import sys
import tempfile
import threading
import time
from types import SimpleNamespace
import unittest
from unittest.mock import patch

from checks.test_exchange import Client, ROOT, eventually

sys.path.insert(0,str(ROOT/'macOS'))
import collaboration
import reviews
import transport
import variants
sys.path.pop(0)


class FailureTests(unittest.TestCase):
    def test_disconnect_is_not_a_certificate_failure(self):
        for exc in (ssl.SSLEOFError(),ssl.SSLZeroReturnError(),http.client.IncompleteRead(b'')):
            self.assertEqual(transport._failure(exc).code,'interrupted')
        self.assertEqual(transport._failure(ssl.SSLCertVerificationError()).code,'tls')
        self.assertEqual(transport._failure(transport.RelayError('pin')).code,'pin')
        self.assertEqual(transport._failure(TimeoutError()).code,'timeout')
        self.assertEqual(transport._failure(ssl.SSLError()).code,'handshake')
        self.assertEqual(transport._failure(ValueError()).code,'protocol')
        reply=transport.InvalidMessage('invalid response')
        self.assertEqual(transport._failure(reply).code,'protocol')
        reply.__cause__=EOFError()
        self.assertEqual(transport._failure(reply).code,'interrupted')

    def test_incomplete_response_does_not_weaken_validation(self):
        truncated=SimpleNamespace(status=200,length=12,read=lambda _: b'{}')
        with self.assertRaises(transport.RelayError) as error:transport._response(truncated)
        self.assertEqual(error.exception.code,'interrupted')
        malformed=SimpleNamespace(status=200,length=1,read=lambda _: b'{')
        with self.assertRaises(transport.RelayError) as error:transport._response(malformed)
        self.assertEqual(error.exception.code,'protocol')


@unittest.skipUnless(os.environ.get('ATLAS_INTERNET_BINARY'),'Requires the isolated iroh helper')
class Recovery(unittest.TestCase):
    def setUp(self):
        sys.path.insert(0,str(ROOT/'macOS'))
        self.addCleanup(sys.path.remove,str(ROOT/'macOS'))
        tmp=tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        home=Path(tmp.name)
        self.owner=Client(home/'owner')
        self.addCleanup(self.owner.close)
        self.source=self.owner.board()
        self.url=self.owner.call('internet_start',host=True,consent=True)['url']
        port=self.owner.call('settings')['internet']['test_port']
        env=patch.dict(os.environ,ATLAS_TESTING='1',ATLAS_INTERNET_TEST_PORT=str(port))
        env.start()
        self.addCleanup(env.stop)
        guest=home/'guest'
        guest.mkdir()
        self.team=collaboration.Team(SimpleNamespace(root=guest,database=guest/'library.db'))
        self.addCleanup(self.shutdown)
        with self.team.store.db() as db:
            db.execute('CREATE TABLE records(space TEXT,k TEXT,rev INTEGER,body BLOB,PRIMARY KEY(space,k))')
            reviews.initialize(db)

    def shutdown(self):
        self.team.close()
        for worker in list(self.team.sync.threads.values()):
            worker.join(timeout=5)
            self.assertFalse(worker.is_alive())

    def call(self,action,**kw):
        return self.team.command(dict(action=action,**kw))

    def status(self,board):
        return self.call('state',board=board,before=1)['room']

    def invite(self):
        offer=self.owner.call('share',board=self.source,server=self.url,role='editor')
        request=self.call('join',link=offer['link'],consent=True)
        board=offer['board']
        pending=eventually(lambda:self.owner.call('state',board=board)['room']['pending'],bool)
        self.owner.call('accept',board=board,device=pending,words=request['words'])
        return board

    def online(self,board):
        return eventually(lambda:self.status(board),lambda s:s['state']=='active' and s['connection']=='online')

    def delivered_once(self,board,text):
        # The relay can acknowledge a push before the owner processes its notification.
        events=eventually(lambda:self.owner.call('state',board=board)['feed'],
                          lambda rows:any(e.get('text')==text for e in rows))
        self.assertEqual(sum(e.get('text')==text for e in events),1)

    def test_unreachable_auto_relay_does_not_block_status_and_queue(self):
        board=self.invite()
        self.online(board)
        sync=self.team.sync
        sync.store.debug.set(True)
        net=sync.internet
        eventually(lambda:self.call('relay_status'),lambda r:r['target']=='use' and not r['checking'])
        net.apply_relay()
        original=net.guests[self.url]
        self.assertEqual(original.relay,['use','usw'])
        initial=eventually(lambda:self.status(board),lambda s:not s['queued'])['cursor']
        connections=transport.Relay._connection
        receive=transport._Incoming.recv
        blocked=[]
        queued=threading.Event()
        def connection(client):
            conn=connections(client)
            send=conn.request
            def request(method,path,*args,**kwargs):
                if path=='/v1/status' and client.guest:
                    # The automatic probe still ranks the unreachable route first.
                    net.apply_relay()
                    if client.guest.relay==['use','usw']:
                        blocked.append(client._port)
                        raise TimeoutError()
                    if not queued.wait(5):raise TimeoutError()
                return send(method,path,*args,**kwargs)
            conn.request=request
            return conn
        def changed(stream,timeout=None):
            if not blocked:return '{"type":"changed"}'
            return receive(stream,timeout)
        with patch.object(transport.Relay,'_connection',connection), patch.object(transport._Incoming,'recv',changed):
            eventually(lambda:self.status(board),lambda s:s['issue']=='timeout',timeout=4)
            self.call('message',board=board,text='Queued while offline')
            self.owner.call('message',board=board,text='New remote edit')
            queued.set()
            state=eventually(lambda:self.status(board),lambda s:s['connection']=='online' and
                             s['cursor']>initial and not s['queued'],timeout=6)
            self.assertEqual(state['state'],'active')
            self.delivered_once(board,'Queued while offline')
            rows=self.call('state',board=board)['feed']
            self.assertEqual(sum(r.get('text')=='New remote edit' for r in rows),1)
            self.assertIsNot(net.guests[self.url],original)
            self.assertEqual(blocked,[original.port])
            self.assertEqual(net.guests[self.url].relay,'auto')
            self.assertEqual(self.call('relay_status')['choice'],'auto')
            errors=[e for e in sync.store.debug.snapshot()['events'] if e.get('code')=='timeout']
            self.assertTrue(errors)
            self.assertTrue(all(e['action']=='status' and 'seq' not in e for e in errors),errors)
            self.call('relay_select',choice='usw')
            self.assertEqual(net.guests[self.url].relay,'usw')

    def test_successful_pending_status_stops_route_replacement(self):
        offer=self.owner.call('share',board=self.source,server=self.url,role='editor')
        original=transport.Relay.call
        net=self.team.sync.internet
        attempts=[]
        def once(client,action,**args):
            if action=='status' and client.guest:
                attempts.append(client._port)
                if len(attempts)==1:
                    error=transport.RelayError('timeout')
                    error.sync_action='status'
                    raise error
            return original(client,action,**args)
        with patch.object(transport.Relay,'call',once),patch.object(net,'renew',wraps=net.renew) as renew:
            self.call('join',link=offer['link'],consent=True)
            eventually(lambda:len(attempts),lambda count:count>=3)
            self.assertEqual(self.status(offer['board'])['state'],'pending')
            self.assertEqual(renew.call_count,1)

    def test_renew_respects_explicit_region_and_rate_limit(self):
        board=self.invite()
        self.online(board)
        net=self.team.sync.internet
        self.call('relay_select',choice='eu')
        first=net.guests[self.url]
        self.assertTrue(net.renew(self.url,first))
        _,replacement=net.route(self.url)
        self.assertIsNot(first,replacement)
        self.assertEqual(replacement.relay,'eu')
        self.assertFalse(net.renew(self.url,replacement))
        self.assertTrue(first.alive())
        self.assertEqual(self.status(board)['connection'],'online')

    def test_certificate_error_keeps_route_and_disables_reconnect(self):
        board=self.invite()
        self.online(board)
        initial=self.team.sync.internet.guests[self.url]
        original=transport.Relay.call
        blocked=[]
        def pin(client,action,**args):
            if action=='push':
                blocked.append(client._port)
                raise transport.RelayError('pin')
            return original(client,action,**args)
        with patch.object(transport.Relay,'call',pin):
            self.call('message',board=board,text='Wait for a verified connection')
            state=eventually(lambda:self.status(board),lambda s:s['issue']=='pin' and len(blocked)>=3)
            self.assertFalse(state['can_reconnect'])
            self.assertTrue(state['queued'])
            with self.assertRaises(ValueError):self.call('internet_reconnect',board=board)
            self.assertIs(self.team.sync.internet.guests[self.url],initial)

    def test_transfer_replaces_stale_error_and_clears_after_interruption(self):
        board=self.invite()
        self.online(board)
        sync=self.team.sync
        status=('offline','Служба не ответила вовремя.','timeout')
        def interrupted(action,progress,**_):
            progress(32768,524288)
            room=self.status(board)
            self.assertEqual(room['connection'],'transferring')
            self.assertEqual(room['progress'],dict(direction=action,bytes=32768,total=524288))
            self.assertFalse(room['can_reconnect'] or room['error'] or room['issue'])
            raise transport.RelayError('interrupted')
        import team_sync
        with patch.object(sync,'connection',return_value=status),patch.object(team_sync,'PROGRESS_DELAY',0):
            for action in ('push','pull'):
                with self.assertRaises(transport.RelayError):
                    sync.transfer(board,SimpleNamespace(call=interrupted),action)
                self.assertNotIn('progress',self.status(board))
                self.assertEqual(self.status(board)['issue'],'timeout')

    def test_resume_partial_snapshot_with_live_sibling(self):
        other=self.invite()
        self.online(other)
        lease=self.team.sync.client(self.url)
        initial=self.team.sync.internet.guests[self.url]
        row=self.owner.api('items?id='+self.source)
        html='<p>'+('a'*(7<<20))+'</p>'
        row['value']['package']['files']['one.html']=html
        self.owner.api('items?id='+self.source,dict(rev=row['rev'],value=row['value']))
        # Status works on every attempt. Only the next page of this new board is stuck.
        requests=[]
        original=transport.Relay.call
        def pull(client,action,**args):
            if action=='pull' and args['project']!=other.removeprefix('shared-'):
                requests.append((client._port,args['after']))
                if client._port==initial.port and args['after']>0:
                    raise transport._failure(ssl.SSLEOFError())
            return original(client,action,**args)
        with patch.object(transport.Relay,'call',pull):
            board=self.invite()
            state=eventually(lambda:self.status(board),lambda s:s['connection']=='offline')
            self.assertEqual(state['state'],'receiving')
            self.assertEqual(state['cursor'],1)
            self.assertEqual(state['issue'],'interrupted')
            self.assertEqual(state['transfer'],dict(received=1,total=3))
            self.online(board)
        current=self.team.sync.internet.guests[self.url]
        self.assertIsNot(current,initial)
        self.call('relay_select',choice='usw')
        self.assertEqual((current.relay,initial.relay),('usw','usw'))
        self.assertGreaterEqual(sum(p==initial.port and offset==1 for p,offset in requests),2)
        self.assertIn((current.port,1),requests)
        # The owner may not have queued the snapshot when the guest first polls.
        # Once the first part was committed, no subsequent pull can start at zero.
        offsets=[offset for _,offset in requests]
        self.assertTrue(all(offset>=1 for offset in offsets[offsets.index(1):]))
        self.assertTrue(initial.alive())
        self.assertFalse(lease.call('me')['owner'])
        self.assertEqual(self.status(other)['connection'],'online')
        with self.team.store.db(False) as db:
            self.assertEqual(variants.record(db,'items',board)['package']['files']['one.html'],html)
            self.assertEqual(db.execute('SELECT count(*) FROM team_parts WHERE board=?',(board,)).fetchone()[0],0)
        self.call('internet_stop')
        self.assertFalse(current.alive() or initial.alive())
        self.assertFalse(self.status(board)['can_reconnect'])
        with self.assertRaises(ValueError):self.call('internet_reconnect',board=board)

    def test_interrupted_record_survives_restart(self):
        row=self.owner.api('items?id='+self.source)
        html='<p>'+('a'*(4<<20))+'</p>'
        row['value']['package']['files']['one.html']=html
        self.owner.api('items?id='+self.source,dict(rev=row['rev'],value=row['value']))
        original=http.client.HTTPResponse.read1
        offsets=[]
        def interrupt(response,n):
            record=response.getheader('X-Atlas-Record')
            if record and record.split()[2]=='1':
                offset,remaining=int(record.split()[-2]),response.length
                total=int(record.split()[5])
                if total-offset==remaining:offsets.append(offset)
                if total-remaining>=700_000 and len(offsets)==1:
                    self.team.store.stopping.set()
                    raise ssl.SSLEOFError()
            return original(response,n)
        with patch.object(http.client.HTTPResponse,'read1',interrupt):
            board=self.invite()
            interrupted=eventually(lambda:self.status(board),lambda s:s.get('saved'))
            saved=interrupted['saved']
            self.assertEqual((interrupted['cursor'],saved['seq'],saved['after']),(0,1,0))
            self.assertGreaterEqual(saved['offset'],700_000)
            self.assertEqual(saved['bytes'],saved['offset'])
            guest=self.team.root
            self.shutdown()
            self.team=collaboration.Team(SimpleNamespace(root=guest,database=guest/'library.db'))
            self.online(board)
        self.assertEqual(offsets,[0,saved['offset']])
        self.assertNotIn('saved',self.status(board))
        with self.team.store.db(False) as db:
            self.assertEqual(variants.record(db,'items',board)['package']['files']['one.html'],html)

    def test_bad_record_does_not_skip_an_active_edit_or_clear_queue(self):
        board=self.invite()
        self.online(board)
        eventually(lambda:self.status(board),lambda s:not s['queued'])
        original=transport.Relay.call
        failures=[]
        def malformed(client,action,**args):
            if action=='push':
                failures.append(args['op'])
                raise transport.RelayError('protocol')
            return original(client,action,**args)
        with patch.object(transport.Relay,'call',malformed):
            self.call('message',board=board,text='После ручного повтора')
            failed=eventually(lambda:self.status(board),lambda s:s['issue']=='paused')
            self.assertTrue(failed['queued'] and failed['can_reconnect'])
            self.assertEqual(len(set(failures)),1)
        with self.team.store.db() as db:
            info=collaboration.room(db,board)
            part=transport.pack(self.team.store.vault.seed(db),info['peer'],info['project'],info['epoch'],
                                dict(kind='message',text='x'*600_000))[0]
            body=part['body']
            part.update(seq=info['cursor']+1,epoch=info['epoch'],device=self.team.store.actor(db,board),
                        body=('B' if body[0]=='A' else 'A')+body[1:])
            with self.assertRaises(transport.RelayError):
                self.team.sync.replay(db,info,part,record=True)
            self.assertEqual(collaboration.room(db,board)['cursor'],info['cursor'])
            self.assertFalse(db.execute('SELECT 1 FROM team_rejected WHERE board=?',(board,)).fetchone())
        self.call('internet_reconnect',board=board)
        self.delivered_once(board,'После ручного повтора')

    def test_failed_install_waits_for_manual_retry(self):
        sync=self.team.sync
        with patch.object(sync,'install',side_effect=ValueError('Ошибка снимка')) as install:
            board=self.invite()
            failed=eventually(lambda:self.status(board),lambda s:s['issue']=='paused')
            self.assertEqual(failed['connection'],'error')
            self.assertTrue(failed['can_reconnect'])
            self.assertEqual(failed['cursor'],0)
            self.assertEqual(failed['state'],'receiving')
            attempts=install.call_count
            self.assertGreaterEqual(attempts,2)
            self.team.store.notify()
            time.sleep(1)
            self.assertEqual(install.call_count,attempts)
        self.assertTrue(self.call('internet_reconnect',board=board)['ok'])
        self.online(board)

    def test_access_revocation_interrupts_pause_without_repeating_install(self):
        sync=self.team.sync
        with patch('team_sync.PAUSED_STATUS_INTERVAL',.1),patch.object(sync,'install',side_effect=ValueError('Ошибка снимка')) as install:
            board=self.invite()
            eventually(lambda:self.status(board),lambda s:s['issue']=='paused')
            before=install.call_count
            self.owner.call('revoke',board=board)
            eventually(lambda:self.status(board),lambda s:s['state']=='revoked')
            self.assertEqual(install.call_count,before)
            self.assertFalse(self.status(board)['can_reconnect'])

    def test_repeated_slow_push_on_active_board(self):
        board=self.invite()
        self.online(board)
        eventually(lambda:self.status(board),lambda s:not s['queued'])
        initial=self.team.sync.internet.guests[self.url]
        original=transport.Relay.call
        timeouts=[]
        def send(client,action,**args):
            if client._port==initial.port and action=='push':
                timeouts.append(args['op'])
                raise transport._failure(TimeoutError())
            return original(client,action,**args)
        # Each failed push outlasts the quick, successful subscription and empty pull.
        clock=SimpleNamespace(monotonic=lambda:time.monotonic()+21*len(timeouts))
        with patch('team_sync.time',clock),patch.object(transport.Relay,'call',send):
            self.call('message',board=board,text='Slow upload')
            eventually(lambda:self.status(board),lambda s:not s['queued'] and s['connection']=='online')
        self.assertGreaterEqual(len(timeouts),2)
        self.assertEqual(len(set(timeouts)),1)
        self.assertIsNot(self.team.sync.internet.guests[self.url],initial)
        self.delivered_once(board,'Slow upload')
        process=initial.process
        del initial
        eventually(process.poll,lambda result:result is not None,timeout=5)

    def test_revoke_first_connection(self):
        board=self.invite()
        self.online(board)
        self.owner.call('revoke',board=board)
        eventually(lambda:self.status(board),lambda s:s['state']=='revoked')
        with self.assertRaises(ValueError):self.call('internet_reconnect',board=board)

    def test_manual_reconnect_does_not_rejoin_or_replay(self):
        board=self.invite()
        self.online(board)
        with self.assertRaises(ValueError):self.call('internet_reconnect',board=board)
        initial=self.team.sync.internet.guests[self.url]
        original=transport.Relay.call
        def send(client,action,**args):
            if client._port==initial.port and action=='push':
                original(client,action,**args)
                raise transport._failure(TimeoutError())
            return original(client,action,**args)
        eventually(lambda:self.status(board),lambda s:s['queued']==0)
        with patch.object(transport.Relay,'call',send):
            self.call('message',board=board,text='One delivery')
            state=eventually(lambda:self.status(board),lambda s:s.get('can_reconnect'),timeout=5)
            self.assertEqual(state['issue'],'timeout')
            self.assertTrue(self.call('internet_reconnect',board=board)['ok'])
            with self.assertRaises(ValueError):self.call('internet_reconnect',board=board)
            eventually(lambda:self.status(board),lambda s:s['connection']=='online' and not s['queued'])
        self.assertIsNot(self.team.sync.internet.guests[self.url],initial)
        self.delivered_once(board,'One delivery')
        self.owner.call('revoke',board=board)
        eventually(lambda:self.status(board),lambda s:s['state']=='revoked')
        with self.assertRaises(ValueError):self.call('internet_reconnect',board=board)

if __name__=='__main__':
    unittest.main()
