"""Exercise permissions, the two-vote protocol, changes and local tool boundaries."""
import hashlib
from http.server import BaseHTTPRequestHandler,ThreadingHTTPServer
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import threading
import unittest
from urllib.error import HTTPError

from checks.test_exchange import Client, eventually, ROOT


class Model(BaseHTTPRequestHandler):
    def log_message(self,*args):pass

    def do_POST(self):
        req=json.loads(self.rfile.read(int(self.headers['Content-Length'])))
        task=req['messages'][0]['content']
        self.server.calls.append(req)
        if hasattr(self.server,'blocked'):
            self.server.blocked.set()
            self.server.release.wait(6)
        reply='Вариант '+req['model']
        if 'ATLAS_PROPOSE_HTML' in task:reply='<h1>Отдельный результат</h1>'
        if 'ATLAS_DRAFT' in task:reply='Показать оба адреса.'
        if 'ATLAS_REVIEW' in task:
            reply='APPROVE' if not (self.server.disagree and req['model']=='second') else 'Нет точных данных.'
        if 'ATLAS_CODE' in task:reply=json.dumps({'files':{'panel.js':'export const setting = 2;'}})
        body=json.dumps({'choices':[{'message':{'content':reply}}]}).encode()
        self.send_response(200)
        self.send_header('Content-Type','application/json')
        self.send_header('Content-Length',str(len(body)))
        self.end_headers()
        try:self.wfile.write(body)
        except (BrokenPipeError,ConnectionResetError):pass


class Jobs(unittest.TestCase):
    def setUp(self):
        tmp=tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root=Path(tmp.name)
        self.client=Client(self.root/'home')
        self.addCleanup(self.client.close)
        self.board=self.client.board()
        self.api=self.client.call
        self.service=ThreadingHTTPServer(('127.0.0.1',0),Model)
        self.service.calls=[]
        self.service.disagree=False
        threading.Thread(target=self.service.serve_forever,daemon=True).start()
        self.addCleanup(self.service.server_close)
        self.addCleanup(self.service.shutdown)
        self.models=[]
        for name in ('first','second'):
            model=self.api('model_save',config=dict(name=name,kind='openai',model=name,
                 url='http://127.0.0.1:'+str(self.service.server_port)+'/v1'))['id']
            self.models.append(model)
            self.permit(model)

    def permit(self,model,**extra):
        policy={'reply':'allow','external':'ask','variant':'allow','read':'allow','write':'allow'}
        self.api('permission',board=self.board,model=model,policy={**policy,**extra})

    def state(self):
        return self.api('state',board=self.board)

    def ask(self,task='reply',both=False):
        return self.api('ask',board=self.board,text='Проверить форму',task=task,anchor={'id':'one'},
                        mode='consensus' if both else 'single',models=self.models if both else self.models[:1])

    def wait(self,condition):
        return eventually(self.state,condition)

    def test_connection_probe_sends_only_one_fixed_message_after_consent(self):
        cfg=self.api('settings',board=self.board)['models'][0]
        self.api('message',board=self.board,text='Private discussion')
        before=self.state()
        for bad in (False,1,'yes'):
            with self.assertRaisesRegex(HTTPError,'Подтвердите'):
                self.api('model_probe',config=cfg,confirm=bad)
        self.assertEqual(self.service.calls,[])
        result=self.api('model_probe',board=self.board,config=cfg,text='Private prompt',confirm=True)
        self.assertEqual(result,{'ok':True})
        req,=self.service.calls
        self.assertEqual(req['model'],cfg['model'])
        self.assertEqual(req['messages'],[{'role':'user','content':'Reply with OK only.'}])
        after=self.state()
        self.assertEqual(after['feed'],before['feed'])
        self.assertEqual(after['jobs'],[])
        self.assertEqual(self.api('settings',board=self.board)['models'][0],cfg)

    def test_stale_limits_cannot_restore_revoked_grants_or_follow_another_model(self):
        model=self.models[0]
        def snapshot():
            state=self.api('settings',board=self.board)
            return dict(board=self.board,model=model,expected=state['permissionVersions'][model],
                        policy={**state['permissions'][model],'daily_runs':3})
        self.permit(model,external='allow')
        old=snapshot()
        self.permit(model,external='deny')
        with self.assertRaisesRegex(HTTPError,'в другом окне'):
            self.api('permission',**old)
        self.assertEqual(snapshot()['policy']['external'],'deny')
        old=snapshot()
        config=self.api('settings',board=self.board)['models'][0]
        self.assertEqual(config['id'],model)
        self.api('model_save',config={**config,'model':'another'})
        with self.assertRaisesRegex(HTTPError,'в другом окне'):
            self.api('permission',**old)
        self.assertEqual(snapshot()['policy']['reply'],'ask')
        self.api('permission',**snapshot())
        self.assertEqual(self.api('settings',board=self.board)['permissions'][model]['daily_runs'],3)

    def test_requires_two_independent_confirmations(self):
        self.ask(both=True)
        s=self.wait(lambda s:any(e['kind']=='consensus' for e in s['feed']))
        votes=[e for e in s['feed'] if e['kind']=='agree']
        self.assertEqual(len(votes),2)
        self.assertEqual(len(set(v['model'] for v in votes)),2)
        self.assertEqual(len(set(v['revision'] for v in votes)),1)
        self.assertEqual(len(self.service.calls),5)
        self.assertEqual(len([v for v in s['feed'] if v['kind']=='answer']),2)

    def test_preview_scopes_consent_to_one_joint_answer(self):
        for model in self.models:self.permit(model,reply='ask')
        opts=dict(board=self.board,anchor={'id':'one'},models=self.models,text='Check address',mode='consensus')
        preview=self.api('preview',**opts)
        with self.assertRaises(HTTPError):self.api('ask',confirmed=True,**opts)
        with self.assertRaises(HTTPError):
            self.api('ask',confirmed=True,version=preview['version'],**{**opts,'text':'Changed'})
        self.api('ask',confirmed=True,version=preview['version'],**opts)
        self.wait(lambda s:any(e['kind']=='consensus' for e in s['feed']))
        self.assertEqual(len(self.service.calls),5)
        self.ask()
        self.wait(lambda s:any(j['state']=='permission' for j in s['jobs']))
        self.assertEqual(len(self.service.calls),5)

    def test_neighbors_attachments_and_revocation(self):
        opts=dict(board=self.board,anchor={'id':'one'},models=self.models,text='Check address',mode='both')
        preview=self.api('preview',**opts)
        self.assertEqual([s['id'] for s in preview['context']['screens']],['one'])
        file={'name':'brief.md','text':'  ## Project\n2026\n'}
        self.permit(self.models[0],neighbors=True,attachments=True)
        for option in ({'neighbors':True},{'attachment':file}):
            with self.assertRaises(HTTPError):self.api('preview',**opts,**option)
        self.permit(self.models[1],neighbors=True,attachments=True,reply='ask')
        for bad in ({'name':'../private.md','text':'hi'},{'name':'x.json','text':'я'*35000},
                    {'name':'x.txt','text':'a\x00b'},{'name':'.env','text':'no'}):
            with self.assertRaises(HTTPError):self.api('preview',**opts,attachment=bad)
        opts.update(neighbors=True,attachment=file)
        preview=self.api('preview',**opts)
        self.assertEqual(preview['context']['neighbors'],['two'])
        self.assertEqual(preview['context']['attachment'],file)
        self.assertEqual(self.service.calls,[])
        with self.assertRaises(HTTPError):
            self.api('ask',version=preview['version'],**{**opts,'attachment':{**file,'text':'Changed'}})
        self.api('ask',version=preview['version'],**opts)
        self.wait(lambda s:len(s['jobs'])==2 and {j['state'] for j in s['jobs']}=={'permission','completed'})
        self.permit(self.models[1],neighbors=True,attachments=False)
        self.wait(lambda s:any(j['state']=='declined' for j in s['jobs']))
        self.assertEqual(len(self.service.calls),1)
        self.assertIn('brief.md',self.service.calls[0]['messages'][0]['content'])

    def test_auto_participation_is_scoped_and_limited(self):
        send=lambda **kw:self.api('message',board=self.board,text='Can we revise this?',**kw)['id']
        first=send()
        opts=dict(board=self.board,thread=first,models=self.models[:1],limit=1,delay=5,language='en')
        self.api('auto',enabled=True,**opts)
        send()
        send(thread=first)
        send(thread=first)
        self.wait(lambda s:any(j['state']=='completed' for j in s['jobs']))
        self.assertEqual(len(self.service.calls),1)
        self.assertIn('Reply in English.',self.service.calls[0]['messages'][0]['content'])
        self.assertFalse(self.api('settings',board=self.board,thread=first)['auto']['enabled'])
        self.api('auto',enabled=True,**opts)
        send(thread=first)
        self.api('auto',enabled=False,**opts)
        self.assertEqual(len(self.service.calls),1)

    def test_disagree(self):
        self.service.disagree=True
        self.ask(both=True)
        s=self.wait(lambda s:len(s['jobs'])==5 and all(j['finished'] for j in s['jobs']))
        self.assertFalse(any(e['kind']=='consensus' for e in s['feed']))
        self.assertTrue(any(e['kind']=='agree' and e['approved'] is False for e in s['feed']))

    def test_limits_and_permission(self):
        self.permit(self.models[0],reply='ask',daily_runs=1)
        self.ask()
        j=self.wait(lambda s:s['jobs'][0]['state']=='permission')['jobs'][0]
        self.assertEqual(self.service.calls,[])
        self.api('approve',board=self.board,id=j['id'],stamp=self.api('result',board=self.board,id=j['id'])['stamp'])
        self.wait(lambda s:s['jobs'][0]['state']=='completed')
        self.ask()
        j=self.wait(lambda s:s['jobs'][0]['state']=='permission')['jobs'][0]
        self.api('approve',board=self.board,id=j['id'],stamp=self.api('result',board=self.board,id=j['id'])['stamp'])
        self.wait(lambda s:s['jobs'][0]['state']=='failed')
        self.assertEqual(len(self.service.calls),1)

    def test_late_permission_and_new_preview_cannot_redirect(self):
        target=self.models[0]
        self.permit(target,reply='ask')
        opts=dict(board=self.board,anchor={'id':'one'},models=[target],text='Check this')
        preview=self.api('preview',**opts)
        self.api('ask',**opts)
        job=self.wait(lambda s:s['jobs'][0]['state']=='permission')['jobs'][0]
        details=self.api('result',board=self.board,id=job['id'])
        self.api('model_save',config=dict(id=target,name='first',kind='openai',model='new-endpoint',
                 url='http://127.0.0.1:'+str(self.service.server_port)+'/v1'))
        with self.assertRaises(HTTPError):self.api('ask',**opts,version=preview['version'],confirmed=True)
        with self.assertRaises(HTTPError):self.api('approve',board=self.board,id=job['id'],stamp=details['stamp'])
        self.assertEqual(self.service.calls,[])

    def test_permissions_do_not_block_other_projects_or_tasks(self):
        self.permit(self.models[0],reply='ask')
        for _ in range(25):self.ask()
        self.wait(lambda s:len(s['jobs'])==25 and all(j['state']=='permission' for j in s['jobs']))
        self.api('ask',board=self.board,models=self.models[1:],text='Allowed')
        self.wait(lambda s:any(j['state']=='completed' for j in s['jobs']))
        marker='library-meta?id='+self.board
        rev=self.client.api(marker)['rev']
        with self.assertRaises(HTTPError) as rejected:
            self.client.api(marker,{'trashed':True})
        self.assertEqual(rejected.exception.code,409)
        self.assertEqual(sum(j['state']=='permission' for j in self.state()['jobs']),25)
        with self.assertRaises(HTTPError):
            self.client.api(marker,dict(trashed=True,expectedRev=rev,confirmStop='different'))
        self.client.api(marker,dict(trashed=True,expectedRev=rev,confirmStop=self.board))
        self.assertTrue(all(j['finished'] for j in self.state()['jobs']))
        with self.assertRaises(HTTPError) as stale:
            self.client.api(marker,dict(trashed=False,expectedRev=rev))
        self.assertEqual(stale.exception.code,409)
        self.assertTrue(self.client.api(marker)['value']['trashed'])
        self.client.api(marker,{'trashed':False})
        self.api('ask',board=self.board,models=self.models[1:],text='Available again')
        self.wait(lambda s:sum(j['state']=='completed' for j in s['jobs'])==2)
        self.assertEqual(len(self.service.calls),2)

    def test_note_is_part_of_task_history_without_another_model_call(self):
        self.permit(self.models[0],reply='ask')
        self.ask()
        j=self.wait(lambda s:s['jobs'][0]['state']=='permission')['jobs'][0]
        self.api('clarify',board=self.board,id=j['id'],text='Review the error state too.')
        detail=self.api('result',board=self.board,id=j['id'])
        self.assertEqual(detail['steps'][-1]['kind'],'clarification')
        self.assertEqual(detail['steps'][-1]['text'],'Review the error state too.')
        self.assertEqual(len(self.state()['jobs']),1)
        self.assertEqual(self.service.calls,[])

    def test_in_flight_revocation_stops_without_an_answer(self):
        for action in ('permission','model_remove'):
            self.service.blocked=threading.Event()
            self.service.release=threading.Event()
            request=self.ask()['id']
            self.assertTrue(self.service.blocked.wait(5))
            try:
                if action=='permission':self.permit(self.models[0],reply='deny')
                else:self.api('model_remove',model=self.models[0])
                job=next(j for j in self.state()['jobs'] if j['request']==request)
                self.assertEqual(job['state'],'cancelled')
                self.assertFalse(any(e['kind']=='answer' and e.get('request')==request for e in self.state()['feed']))
            finally:self.service.release.set()
            if action=='permission':self.permit(self.models[0])

    def test_variant_rechecks_size_and_styles(self):
        self.api('repo_save',board=self.board,root='',paths=[],cli=True)
        for key in ('width','css'):
            ticket=self.api('tool_issue',board=self.board,anchor={'id':'one'},channel='cli',text='Update',propose=True)
            def run(args,data=''):
                return subprocess.run([*ticket['launcher'],*args],input=data,text=True,capture_output=True,env={**os.environ,
                    'ATLAS_STATE_DIR':str(self.client.path),'ATLAS_TASK_TOKEN':ticket['token']})
            source=json.loads(run(['context']).stdout)['screens'][0]
            self.assertEqual(run(['claim']).returncode,0)
            item=self.client.api('items?id='+self.board)
            pkg=item['value']['package']
            if key=='width':pkg['screens'][0]['width']=980
            else:
                pkg['css']=['theme.css']
                pkg['files']['theme.css']='body{color:navy}'
            self.client.api('items?id='+self.board,item)
            result=run(['propose','--screen-id','one','--expected-sha256',source['sha256']],'<h1>New</h1>')
            self.assertNotEqual(result.returncode,0)
            self.assertEqual(len(self.client.api('items?id='+self.board)['value']['package']['screens']),2)

    def test_old_opinions_available_outside_feed(self):
        request=self.ask(both=True)['id']
        self.wait(lambda s:any(e['kind']=='consensus' for e in s['feed']))
        for i in range(201):self.api('message',board=self.board,text='Status '+str(i))
        self.assertFalse(any(e['kind']=='answer' for e in self.state()['feed']))
        items=self.api('opinions',board=self.board,id=request)['answers']
        self.assertEqual({i['model'] for i in items},set(self.models))

    def test_variant_and_separate_code_copy(self):
        self.ask('variant')
        s=self.wait(lambda s:any(e['kind']=='proposal' for e in s['feed']))
        state=self.client.api('items?id='+self.board)['value']['package']
        self.assertEqual(len(state['screens']),3)
        self.assertIn('Только для друзей',state['files']['one.html'])
        repo=self.root/'source';repo.mkdir()
        (repo/'panel.js').write_text('export const setting = 1;')
        self.api('repo_save',board=self.board,root=str(repo),paths=['panel.js'])
        with self.assertRaises(HTTPError):self.ask('code')
        a=self.api('anchor',board=self.board,anchor={'id':'one'})
        for step in ('accept','develop'):
            self.api('decision',decision=step,board=self.board,anchor=a,version=a['version'])
        self.ask('code')
        job=self.wait(lambda s:any(j['task']=='code' and j['finished'] for j in s['jobs']))['jobs'][0]
        self.assertEqual(job['state'],'completed')
        out=self.api('result',board=self.board,id=job['id'])['output']
        self.assertIn('+export const setting = 2;',out['diff'])
        self.assertEqual((repo/'panel.js').read_text(),'export const setting = 1;')

    def test_cli_is_scoped_and_expires_on_completion(self):
        self.api('repo_save',board=self.board,root='',paths=[],cli=True)
        ticket=self.api('tool_issue',board=self.board,anchor={'id':'one'},channel='cli',text='Уточнить',propose=True)
        def run(*args,body='',success=True):
            cmd=[*ticket['launcher'],*args]
            r=subprocess.run(cmd,input=body,text=True,capture_output=True,env={**os.environ,
                    'ATLAS_STATE_DIR':str(self.client.path),'ATLAS_TASK_TOKEN':ticket['token']})
            self.assertEqual(r.returncode==0,success,r.stderr)
            return r.stdout
        ctx=json.loads(run('context'))
        self.assertEqual([s['id'] for s in ctx['screens']],['one'])
        run('claim')
        run('progress',body='Изучаю макет')
        for sid,ok in [('two',False),('one',True),('one',False)]:
            run('propose','--screen-id',sid,'--expected-sha256',ctx['screens'][0]['sha256'],
                body='<h1>Исправлено</h1>',success=ok)
        run('complete',body='Готово')
        run('context',success=False)
        self.assertEqual(len(self.client.api('items')[0]['package']['screens']),3)


class Lease(unittest.TestCase):
    def test_renewal_and_lost_lease(self):
        from unittest.mock import Mock,patch
        sys.path.insert(0,str(ROOT/'macOS'))
        import team_executor as ex
        for fail in (True,False):
            signal=threading.Event()
            def renewed(*args,**kwargs):
                signal.set()
                if fail:raise ex.transport.RelayError('wrong_lease')
            def waiting(*args):
                self.assertTrue(signal.wait(3))
                return 'done'
            endpoint=Mock()
            endpoint.call.side_effect=renewed
            with patch.object(ex.providers,'ask',waiting):
                result=ex.ask_with_lease((endpoint,{}),None,None,None,None,None,interval=.01)
            self.assertEqual(result,('done',fail))
            self.assertEqual(endpoint.call.call_count,1 if fail else 2)


if __name__=='__main__':unittest.main()
