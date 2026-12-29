"""A running host must apply only verified choices, without changing its address."""
from http.server import ThreadingHTTPServer
import http.client
import json
import os
from pathlib import Path
import sqlite3
import subprocess
import sys
import tempfile
import threading
import unittest
from unittest.mock import patch
from urllib.error import HTTPError
from urllib.request import Request, urlopen

from checks.test_exchange import Client, ROOT, eventually
from checks.test_jobs import Model


class Workers(unittest.TestCase):
    def setUp(self):
        sys.path.insert(0,str(ROOT/'macOS'))
        self.addCleanup(sys.path.remove,str(ROOT/'macOS'))
        import backups, collaboration, host
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        env = patch.dict(os.environ, ATLAS_TESTING='1', ATLAS_TEST_SERVICES='{}')
        env.start()
        self.addCleanup(env.stop)
        server = self.server = host.LoopbackServer(('127.0.0.1',0),host.Handler)
        self.addCleanup(server.server_close)
        server.root = server.state = Path(temp.name).resolve()
        server.database = server.root/'library.sqlite3'
        server.services = host.service_flags(server)
        team = self.team = server.team = collaboration.Team(server)
        self.addCleanup(team.close)
        server.backups = backups.Backups(team.store,server.root)
        self.addCleanup(lambda:server.backups and server.backups.close())
        threading.Thread(target=server.serve_forever,args=(.05,),daemon=True).start()
        self.addCleanup(server.shutdown)
        self.c = Client.__new__(Client)
        self.c.origin = f'http://127.0.0.1:{server.server_port}'

    def apply(self,**flags):
        os.environ['ATLAS_TEST_SERVICES'] = json.dumps(flags)
        return self.c.api('services', {})['services']

    def test_twenty_cycles_no_stale_workers(self):
        import backups
        self.c.api('backups',dict(backups.DEFAULTS,action='configure',enabled=True))
        self.c.call('debug_set',enabled=True)
        board='shared-'+'a'*32
        with self.team.store.db() as db:
            db.execute("INSERT INTO team_rooms(board,project,server,owner,role,state) VALUES(?,?,?,?,?,?)",
                       (board,'a'*32,'http://127.0.0.1:1','owner','owner','inviting'))
            db.execute("INSERT INTO team_outbox(board,op,data) VALUES(?,?,?)",(board,'pending',b'original'))
        self.team.sync.wake(board)
        for _ in range(20):
            sync, jobs, copies=self.team.sync, self.team.jobs, self.server.backups
            self.assertTrue(sync.threads[board].is_alive() and jobs.thread.is_alive() and copies.worker.is_alive())
            self.apply(assistants=False)
            self.assertFalse(jobs.thread.is_alive())
            self.assertIs(sync,self.team.sync)
            self.assertIs(copies,self.server.backups)
            self.apply(assistants=False,backups=False,team=False,diagnostics=False)
            self.assertFalse(sync.threads[board].is_alive() or copies.worker.is_alive())
            self.assertFalse(self.team.store.stopping.is_set() or self.team.store.debug.available)
            with self.assertRaises(HTTPError):self.c.api('backups')
            self.assertTrue(all(self.apply().values()))
            self.assertTrue(self.c.api('backups')['enabled'])
            self.assertTrue(self.c.call('debug_status')['enabled'])
        with self.team.store.db(False) as db:
            self.assertEqual([tuple(r) for r in db.execute('SELECT op,data FROM team_outbox')],[('pending',b'original')])

    def test_untrusted_or_unavailable_registry_fails_closed(self):
        import host
        self.server.canvas_core=Path('/unused')
        with patch.object(host,'plugin_request',return_value={'services':{'team':1},'handlers':{}}):
            with self.assertRaises(HTTPError) as error:self.c.api('services',{})
            self.assertEqual(error.exception.code,503)
        self.assertFalse(any(self.team.services.values()))
        with self.assertRaises(HTTPError):self.c.call('message',board='ignored',text='denied')
        with self.assertRaises(HTTPError):self.c.api('backups')
        del self.server.canvas_core
        self.assertTrue(all(self.apply().values()))

    def test_locked_keychain_cannot_undo_a_revocation(self):
        from team_store import save_local
        board='shared-'+'c'*32
        with self.team.store.db() as db:
            db.execute("""INSERT INTO team_rooms(board,project,server,owner,peer,role,peer_role,state)
                          VALUES(?,?,'http://127.0.0.1:1','owner','peer','owner','editor','active')""",
                       (board,board[7:]))
            save_local(db,'models',{'model':dict(name='Demo',model='local')})
            save_local(db,'permit:'+board,{'model':dict(initiator='team',reply='allow')})
        previous=self.team.jobs.thread
        with patch.object(self.team.store.vault,'seed',side_effect=ValueError('keychain locked')) as seed:
            self.assertFalse(self.apply(assistants=False)['assistants'])
            self.assertTrue(seed.called)
            self.assertFalse(previous.is_alive())
            self.assertEqual(self.server.services,self.team.services)
            with self.assertRaisesRegex(HTTPError,'выключен'):self.c.call('model_check')
            self.assertTrue(self.apply()['assistants'])
        self.assertTrue(self.team.jobs.thread.is_alive())
        self.assertIsNot(self.team.jobs.thread,previous)

    def test_failed_start_does_not_leave_ghost_permissions_or_duplicate_workers(self):
        from team_jobs import Jobs
        self.apply(assistants=False)
        with patch.object(Jobs,'start',side_effect=RuntimeError('cannot start')):
            with self.assertRaises(HTTPError):self.apply()
        self.assertFalse(self.c.api('services')['services']['assistants'])
        self.assertFalse(self.team.enabled('assistants'))
        self.assertFalse(self.team.store.assistants)
        with self.assertRaisesRegex(HTTPError,'выключен'):self.c.call('model_check')
        self.assertTrue(self.apply()['assistants'])
        started=self.team.jobs.thread
        self.assertTrue(started.is_alive())
        self.assertTrue(self.apply()['assistants'])
        self.assertIs(started,self.team.jobs.thread)
        self.team.jobs.close()
        started.join(2)
        self.assertFalse(started.is_alive())
        self.assertTrue(self.apply()['assistants'])
        self.assertIsNot(started,self.team.jobs.thread)
        self.assertTrue(self.team.jobs.thread.is_alive())

    def test_retry_after_sync_or_backup_initialization_fails(self):
        for key,method in [('team','team_sync.Sync.start'),('backups','backups.Backups.start')]:
            if key=='backups':
                import backups
                self.c.api('backups',dict(backups.DEFAULTS,action='configure',enabled=True))
            self.apply(**{key:False})
            with patch(method,side_effect=RuntimeError('cannot start')):
                with self.assertRaises(HTTPError):self.apply()
            self.assertFalse(self.team.enabled(key))
            self.assertFalse(self.c.api('services')['services'][key])
            self.assertTrue(self.apply()[key])
            if key=='backups':self.assertTrue(self.server.backups.worker.is_alive())
            else:self.assertFalse(self.team.sync.stopping)

    def test_interruption_report_retries_atomically_without_restarting_jobs(self):
        import transport
        board='shared-'+'d'*32
        store=self.team.store
        worker=self.team.jobs.thread
        with store.db() as db:
            owner=transport.device(store.vault.seed(db))
            peer=transport.device(os.urandom(32))
            db.execute("""INSERT INTO team_rooms(board,project,server,owner,peer,role,peer_role,state)
                          VALUES(?,?,'http://127.0.0.1:1',?,?,'owner','editor','active')""",
                       (board,board[7:],owner,peer))
            db.execute("""INSERT INTO team_jobs(board,id,request,actor,executor,task,state,phase,label)
                          VALUES(?,?,?,?,?,'code','running','initial','Demo')""",
                       (board,'a'*32,'b'*32,owner,owner))
        def result():
            with store.db(False) as db:
                return tuple(db.execute("""SELECT state,grant,
                    (SELECT count(*) FROM team_feed WHERE kind='job'),
                    (SELECT count(*) FROM team_outbox) FROM team_jobs WHERE board=?""",(board,)).fetchone())
        with patch.object(store,'queue',side_effect=ValueError('keychain locked')):
            self.apply(tools=False)
            self.assertEqual(result(),('interrupted','',0,0))
        with self.server.runtime_lock:
            with patch.object(store,'queue',side_effect=sqlite3.OperationalError('busy')):
                with self.assertRaises(sqlite3.OperationalError):
                    self.team.jobs.report_interrupted()
            self.assertTrue(self.team.jobs.unreported)
            self.assertEqual(result(),('interrupted','',0,0))
            before=store.serial
            self.server.report_retry_at=0
        eventually(result,lambda state:state==('interrupted','reported',1,1))
        self.assertGreater(store.serial,before)
        for _ in range(2):
            self.apply(tools=False)
            self.assertEqual(result(),('interrupted','reported',1,1))
            self.assertIs(worker,self.team.jobs.thread)


@unittest.skipUnless(os.environ.get('ATLAS_CORE_BINARY'), 'Requires a bundled core with service packages')
class HotServices(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.state = Path(temp.name).resolve()
        self.env = dict(os.environ, ATLAS_STATE_DIR=str(self.state), ATLAS_TESTING='1')
        self.app = Client(self.state)
        self.addCleanup(self.app.close)
        self.board = self.app.board()

    def registry(self, action, **args):
        command = [self.env['ATLAS_CORE_BINARY'], self.state/'library.sqlite3', 'plugins']
        return json.loads(subprocess.check_output(command, input=json.dumps(dict(action=action, **args)).encode(),
                                                  timeout=8, env=self.env))

    def toggle(self, name, enabled):
        package = 'atlas.'+name
        if enabled:
            plan = self.registry('plan', ids=[package])
            self.registry('enable', ids=[package], approved={package:plan[0]['hash']})
        else:
            self.registry('disable', id=package)
        state = self.app.api('services', {})
        group = 'services' if name in state['services'] else 'handlers'
        self.assertIs(state[group][name], enabled)
        self.assertEqual(self.app.api('services'), state)
        return state

    def test_external_registry_change_wakes_pending_get_and_gates_commands(self):
        key='atlas.discussions'
        before=self.app.api('services?since=-1')
        self.assertTrue(before['services']['discussions'])
        conn=http.client.HTTPConnection(self.app.origin.removeprefix('http://'),timeout=5)
        try:
            conn.request('GET','/api/services?since='+str(before['revision']),headers={'X-Atlas-Client':'1'})
            self.registry('disable',id=key)
            response=conn.getresponse()
            self.assertEqual(response.status,200)
            changed=json.load(response)
        finally:
            conn.close()
        self.assertGreater(changed['revision'],before['revision'])
        self.assertFalse(changed['services']['discussions'])
        with self.assertRaisesRegex(HTTPError,'выключен'):
            self.app.call('message',board=self.board,text='Blocked')
        plan=self.registry('plan',ids=[key])
        self.registry('enable',ids=[key],approved={key:plan[0]['hash']})
        mid=self.app.call('message',board=self.board,text='Once')['id']
        self.assertEqual([r['id'] for r in self.app.call('state',board=self.board)['feed']],[mid])
        after=self.app.api('services?since=-1')
        self.assertGreater(after['revision'],changed['revision'])
        self.assertTrue(after['services']['discussions'])

    def test_unchanged_get_does_not_write_registry_or_change_revision(self):
        def stamps():
            return {p.name:p.stat().st_mtime_ns for p in self.state.glob('Plugins*.sqlite3')}
        before=self.app.api('services?since=-1')
        files=stamps()
        self.assertTrue(files)
        for _ in range(5):
            self.assertEqual(self.app.api('services'),{k:before[k] for k in ('services','handlers')})
            self.assertEqual(self.app.api('services?since=-1'),before)
            self.assertEqual(stamps(),files)

    def test_hot_registry_and_watch(self):
        before = self.app.api('services')
        self.assertEqual(before, self.registry('runtime'))
        self.assertEqual(len(before['services']), 9)
        self.assertTrue(all(before['services'].values()))
        pid, address = self.app.proc.pid, self.app.origin
        for action, args in [('services', {'services':{'team':False}}), ('services/check', {'disable':['bogus']})]:
            with self.assertRaises(HTTPError) as error:
                self.app.api(action, args)
            self.assertEqual(error.exception.code, 400)
        for key in before['services']:
            self.assertEqual(self.app.api('services/check', {'disable':[key]}), {})
            rev = self.app.call('dashboard')['rev']
            state = self.toggle(key, False)
            self.assertEqual(self.app.call('watch', rev=rev)['services'], state['services'])
            self.assertEqual([k for k, v in state['services'].items() if not v], [key])
            self.assertEqual(self.app.api('services', {}), state)
            self.assertEqual(self.toggle(key, True), before)
            self.assertIsNone(self.app.proc.poll())
            self.assertEqual((self.app.proc.pid, self.app.origin), (pid, address))
        self.registry('disable', id='atlas.canvas')
        self.assertFalse(self.app.api('services')['handlers']['canvas'])
        self.assertEqual(self.toggle('canvas', True), before)

    @unittest.skipUnless(os.environ.get('ATLAS_RELAY_BINARY'), 'Requires loopback atlas-sync')
    def test_connected_room_pauses_without_duplicate_writes(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        owner = Client(Path(temp.name).resolve())
        self.addCleanup(owner.close)
        url = owner.call('direct_start',host='127.0.0.1',port=0)['url']
        invite = owner.call('share', board=owner.board(), role='editor', server=url)
        board = invite['board']
        entry = self.app.call('join', link=invite['link'])
        pending = eventually(lambda:owner.call('state',board=board)['room']['pending'], bool)
        owner.call('accept',board=board,device=pending,words=entry['words'])
        def room():
            return self.app.call('state',board=board)['room']
        eventually(room,lambda r:r['state']=='active' and r['connection']=='online')
        self.toggle('team',False)
        self.assertEqual(room()['issue'],'disabled')
        mid = self.app.call('message',board=board,text='Queued once')['id']
        self.assertGreater(room()['queued'],0)
        self.assertNotIn(mid,[event['id'] for event in owner.call('state',board=board)['feed']])
        self.toggle('team',True)
        eventually(room,lambda r:not r['queued'] and r['delivery']['state']=='applied',timeout=25)
        self.assertEqual([event['id'] for event in owner.call('state',board=board)['feed']].count(mid),1)
        self.app.call('repo_save',board=board,root='',paths=[],mcp=False,cli=True)
        for service in ('tools','team'):
            self.assertEqual(self.app.api('services/check',{'disable':[service]}),{})
            grant=self.app.call('tool_issue',board=board,channel='cli',anchor={'id':'one'},text='Local')
            request=Request(self.app.origin+'/api/tools',data=b'{"action":"claim"}',headers={
                'Content-Type':'application/json','Authorization':'Bearer '+grant['token'],'X-Atlas-Client':'1'})
            with urlopen(request,timeout=5) as reply:self.assertEqual(reply.status,200)
            def peer_states():
                return [r['state'] for r in owner.call('state',board=board)['feed']
                        if r['kind']=='job' and r['job']==grant['id']]
            eventually(peer_states,lambda states:'running' in states)
            self.toggle(service,False)
            if service!='team':eventually(peer_states,lambda states:'interrupted' in states)
            self.toggle(service,True)
            states=eventually(peer_states,lambda states:'interrupted' in states)
            self.assertEqual(states.count('interrupted'),1)

    def test_late_answer_after_disable_and_reenable(self):
        server = ThreadingHTTPServer(('127.0.0.1', 0), Model)
        server.calls = []
        server.blocked, server.release = threading.Event(), threading.Event()
        threading.Thread(target=server.serve_forever, daemon=True).start()
        self.addCleanup(server.server_close)
        self.addCleanup(server.shutdown)
        self.addCleanup(server.release.set)
        api = self.app.call
        model = api('model_save', config=dict(kind='openai', name='Test', model='local',
                    url=f'http://127.0.0.1:{server.server_port}/v1'))['id']
        api('permission', board=self.board, model=model, policy={'reply':'allow'})
        api('ask', board=self.board, text='First', anchor={'id':'one'}, models=[model])
        self.assertTrue(server.blocked.wait(5))
        first = api('dashboard')['jobs'][0]['id']
        with self.assertRaises(HTTPError) as error:
            self.app.api('services/check', {'disable':['assistants']})
        self.assertEqual(error.exception.code, 409)
        self.assertEqual(self.app.api('services/check', {'disable':['backups']}), {})
        self.toggle('backups', False)
        self.assertEqual(api('dashboard')['jobs'][0]['state'], 'running')
        self.toggle('assistants', False)
        self.assertEqual(api('dashboard')['jobs'][0]['state'], 'interrupted')
        with self.assertRaises(HTTPError):
            api('ask', board=self.board, text='Blocked', anchor={'id':'one'}, models=[model])
        self.toggle('assistants', True)
        server.release.set()
        api('ask', board=self.board, text='Next', anchor={'id':'one'}, models=[model])
        rows = eventually(lambda:api('dashboard')['jobs'],lambda arr:any(r['state']=='completed' for r in arr))
        self.assertEqual(len(rows),2)
        self.assertEqual(len(server.calls),2)
        old = api('result', board=self.board, id=first)
        self.assertEqual(old['job']['state'], 'interrupted')
        self.assertIsNone(old['output'])
