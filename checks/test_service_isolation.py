"""Independent feature switches on a disposable Mac, without any paid service."""
import json
import os
from pathlib import Path
import subprocess
import tempfile
import threading
import unittest
from unittest.mock import patch
from urllib.error import HTTPError

from checks.test_exchange import Client, eventually
from checks.test_jobs import Model
from http.server import ThreadingHTTPServer


class ServiceIsolation(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name).resolve()
        env = patch.dict(os.environ, ATLAS_TESTING='1', ATLAS_STATE_DIR=temp.name)
        env.start()
        self.addCleanup(env.stop)
        for key in ('ATLAS_TEST_BUNDLE','ATLAS_TEST_SERVICES','ATLAS_CORE_BINARY'):
            os.environ.pop(key, None)
        self.c = Client(self.root)
        self.addCleanup(self.c.close)
        self.board = self.c.board()

    def restart(self, **flags):
        self.c.close()
        os.environ['ATLAS_TEST_SERVICES'] = json.dumps(flags)
        self.c.open()

    def test_paid_response_after_restart_and_independent_permissions(self):
        server = ThreadingHTTPServer(('127.0.0.1',0),Model)
        server.calls = []
        server.blocked, server.release = threading.Event(), threading.Event()
        threading.Thread(target=server.serve_forever,daemon=True).start()
        self.addCleanup(server.server_close)
        self.addCleanup(server.shutdown)
        self.addCleanup(server.release.set)
        api = self.c.call
        model = api('model_save',config=dict(kind='openai',name='Isolated',model='local',
                    url=f'http://127.0.0.1:{server.server_port}/v1'))['id']
        api('permission',board=self.board,model=model,policy={'reply':'allow','variant':'deny'})
        api('ask',board=self.board,text='Draft',anchor={'id':'one'},models=[model])
        self.assertTrue(server.blocked.wait(5))
        first = api('state',board=self.board)['jobs'][0]
        self.assertEqual(api('dashboard')['jobs'][0]['id'],first['id'])
        self.restart(assistants=False)
        server.release.set()
        for action in ['state','dashboard']:
            job = api(action,board=self.board)['jobs'][0]
            self.assertEqual((job['id'],job['state']),(first['id'],'interrupted'))
        result = api('result',board=self.board,id=first['id'])
        self.assertIsNone(result['output'])
        for action in ('model_probe','setup_plan','model_check','ask','approve','retry','auto','claude_login'):
            with self.assertRaisesRegex(HTTPError,'выключен'):
                api(action,board=self.board,id=first['id'],confirm=True)
        self.restart(assistants=True)
        settings = api('settings',board=self.board)
        self.assertEqual(settings['permissions'][model]['variant'],'deny')
        self.assertEqual(api('dashboard')['jobs'][0]['state'],'interrupted')
        with self.assertRaisesRegex(HTTPError,'расходы'):
            api('retry',board=self.board,id=first['id'])
        self.assertEqual(len(server.calls),1)
        api('retry',board=self.board,id=first['id'],confirm=True)
        jobs = eventually(lambda:api('dashboard')['jobs'],lambda rows:any(j['state']=='completed' for j in rows))
        self.assertEqual({j['state'] for j in jobs},{'interrupted','completed'})
        self.assertEqual(len(server.calls),2)
        self.restart(assistants=False)
        success = next(j for j in jobs if j['state']=='completed')
        self.assertEqual(api('result',id=success['id'],board=self.board)['output']['text'],'Вариант local')
        self.assertEqual(len(server.calls),2)

    def test_desktop_tools_cannot_read_after_local_opt_out(self):
        import library_mcp
        import mcp
        with patch.object(library_mcp,'installed_core',return_value=self.root/'atlas-core'), \
                patch.object(subprocess,'run') as command:
            command.return_value.stdout=b'{"tools":false}'
            for action in ('list_screens','library_list','get_browser_url'):
                with self.assertRaisesRegex(ValueError,'выключены'):
                    mcp.tool(action,{})
            command.return_value.stdout=b'{"tools":true,"discussions":false}'
            with self.assertRaisesRegex(ValueError,'Обсуждения'):
                library_mcp.call(self.root,'get_review_context',{'board_id':self.board})
            command.return_value.stdout=b'{"tools":"yes"}'
            with self.assertRaisesRegex(ValueError,'выключены'):
                mcp.tool('library_list',{})

    def test_hidden_discussions_stay_out_of_provider_and_tool_input(self):
        api=self.c.call
        board=self.board
        secret='Эта ветка доступна только локально'
        root=api('message',board=board,text=secret)['id']
        model=api('model_save',config=dict(kind='openai',name='Test',model='test',url='http://127.0.0.1:8123/v1'))['id']
        api('repo_save',board=board,root='',paths=[],cli=True,mcp=False)
        grant=api('tool_issue',board=board,anchor={'id':'one'},channel='cli',text='Read')
        self.restart(discussions=False)
        args=dict(board=board,anchor={'id':'one'},models=[model],text='Read')
        preview=api('preview',**args)
        self.assertEqual(preview['context']['messages'],[])
        self.assertFalse(preview['context'].get('comments'))
        with self.assertRaisesRegex(HTTPError,'Обсуждения'):
            api('preview',thread=root,**args)
        with self.assertRaisesRegex(HTTPError,'Обсуждения'):
            api('tool_issue',thread=root,channel='cli',**args)
        from urllib.request import Request, urlopen
        for token in (grant,api('tool_issue',channel='cli',**args)):
            req=Request(self.c.origin+'/api/tools',data=b'{"action":"context"}',
                        headers={'Content-Type':'application/json','X-Atlas-Client':'1','Authorization':'Bearer '+token['token']})
            with urlopen(req,timeout=5) as response:
                context=json.load(response)
            self.assertEqual(context['messages'],[])
            self.assertFalse(context['comments'])
        self.restart(tools=False)
        with self.assertRaisesRegex(HTTPError,'Инструменты'):
            api('preview',task='code',**args)

    def test_first_mcp_write_preserves_the_original_profile(self):
        import library_mcp
        import mcp
        self.c.close()
        home=self.root/'before-start'
        workspace=home/'Local/workspace'
        (workspace/'screens').mkdir(parents=True)
        (workspace/'screens.json').write_text('{"screens":[]}')
        with patch.dict(os.environ, ATLAS_STATE_DIR=str(home)), patch.object(mcp,'ROOT',workspace), \
                patch.object(library_mcp,'installed_core',return_value=None):
            mcp.tool('put_screen',{'id':'one','title':'First','html':'<h1>One</h1>'})
        saved=home/'Upgrade-0.5.0/Local/workspace/screens.json'
        self.assertEqual(json.loads(saved.read_bytes()),{'screens':[]})
        self.assertEqual(json.loads((workspace/'screens.json').read_bytes())['screens'][0]['id'],'one')

    def test_pin_revisions_without_tasks_and_hidden_activity(self):
        self.c.call('message',board=self.board,text='Ветка')
        self.restart(team=False,discussions=True,tasks=False)
        self.assertEqual(set(self.c.call('ballots',board=self.board,ids=['one'])[0]),{'id','version'})
        for action in ('decision','task_detail'):
            with self.assertRaisesRegex(HTTPError,'выключен'):
                self.c.call(action,board=self.board)
        self.restart(team=False,discussions=False,tasks=False)
        with self.assertRaisesRegex(HTTPError,'выключен'):
            self.c.call('ballots',board=self.board,ids=['one'])
        self.assertEqual(self.c.call('state',board=self.board)['feed'],[])
        self.assertEqual(self.c.call('dashboard')['activity'],[])
