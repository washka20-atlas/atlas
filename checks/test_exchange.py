"""Two isolated profiles, real relay, no network outside loopback."""
import json
import os
import socket
import subprocess
import sys
import tempfile
import time
import unittest
import urllib.error
import urllib.request
from urllib.parse import quote
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
HEADER = {'Content-Type':'application/json','X-Atlas-Client':'1'}


def eventually(read, predicate, timeout=15):
    until = time.monotonic() + timeout
    while True:
        value = read()
        if predicate(value):
            return value
        if time.monotonic() > until:
            raise AssertionError('Не дождались состояния: ' + str(value)[:350])
        time.sleep(0.08)


class Client:
    def __init__(self, path):
        self.path = path
        self.open()

    def open(self):
        env = dict(os.environ, ATLAS_TESTING='1', ATLAS_STATE_DIR=str(self.path))
        bundle=env.get('ATLAS_TEST_BUNDLE')
        contents=Path(bundle)/'Contents' if bundle else None
        command=[contents/'MacOS/atlas-host','--root',contents/'Resources/ROOT'] if contents else [
            sys.executable,'-B',ROOT/'macOS/host.py','--root',ROOT]
        self.proc = subprocess.Popen([*command,'--state',self.path,'--port','0'],
            stdin=subprocess.PIPE,stdout=subprocess.PIPE,text=True,env=env)
        self.origin = self.proc.stdout.readline().strip()
        assert self.origin.startswith('http://127.0.0.1:')

    def close(self):
        if self.proc.poll() is None:
            self.proc.stdin.close()
            try:
                self.proc.wait(timeout=10)
            except subprocess.TimeoutExpired:
                self.proc.terminate()
                self.proc.wait()
        self.proc.stdout.close()

    def api(self, route, data=None):
        req = urllib.request.Request(self.origin+'/api/'+route,
            None if data is None else json.dumps(data).encode(),headers=HEADER)
        try:
            with urllib.request.urlopen(req,timeout=12) as res:
                return json.load(res)
        except urllib.error.HTTPError as error:
            with error:
                error.msg=json.load(error).get('error',error.msg)
            raise

    def call(self, action, **args):
        return self.api('team',dict(action=action,**args))

    def board(self, name='Мастер'):
        bid = 'project-1'
        files = {'one.html':'<title>Карточка</title><p>Только для друзей</p>',
                 'two.html':'<title>Обзор</title><p>Обзор</p>'}
        screens = [{'id':k[:-5], 'title':k,'file':k} for k in files]
        value = dict(id=bid,title=name,count=2,time=1,kind='board',
                     package=dict(key=bid,name=name,schema=1,files=files,screens=screens))
        self.api('items?id='+bid, dict(rev=0,value=value))
        return bid


class Exchange(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        home = Path(self.temp.name)
        self.a, self.b = Client(home/'left'), Client(home/'right')
        self.addCleanup(self.a.close)
        self.addCleanup(self.b.close)
        self.left = self.a.board()
        with socket.socket() as sock:
            sock.bind(('127.0.0.1',0))
            address = '127.0.0.1:'+str(sock.getsockname()[1])
        self.url = 'http://'+address
        directory = home/'server'
        directory.mkdir(mode=0o700)
        self.env = dict(os.environ,ATLAS_LISTEN=address,ATLAS_PUBLIC_URL=self.url,ATLAS_DATA_DIR=str(directory))
        self.binary = os.environ['ATLAS_RELAY_BINARY']
        self.addCleanup(self.stop)
        self.start()
        self.a.call('profile',name='Никита')
        self.b.call('profile',name='Максим')
        pair = json.loads(subprocess.check_output([self.binary,'pair'],env=self.env))
        self.a.call('pair',url=self.url,code=pair['code'])

    def start(self):
        self.relay = subprocess.Popen([self.binary,'serve'],env=self.env)
        eventually(lambda:subprocess.run([self.binary,'healthcheck'],env=self.env,capture_output=True).returncode,
                   lambda rc:rc==0)

    def stop(self):
        if self.relay.poll() is None:
            self.relay.terminate()
            self.relay.wait(timeout=6)

    def wait(self, who, cond):
        return eventually(lambda:who.call('state',board=self.board),cond)

    def share(self, role='editor', before_join=None, **options):
        result=self.a.call('share', board=self.left,path='/index.html?item='+self.left,server=self.url,role=role,**options)
        self.board = result['board']
        if before_join:before_join()
        pending=self.b.call('join',link=result['link'])
        self.assertNotEqual(self.board,self.left)
        self.assertEqual(self.board,pending['board'])
        self.assertEqual(self.b.api('items'),[])
        room=self.wait(self.a,lambda s:bool(s['room'].get('pending')))['room']
        self.assertEqual(room['words'],pending['words'])
        with self.assertRaises(urllib.error.HTTPError):
            self.a.call('accept',board=self.board,device=room['pending'],words='подмена')
        self.a.call('accept',board=self.board,device=room['pending'],words=room['words'])
        self.wait(self.b,lambda s:s['room']['state']=='active')
        self.assertEqual(len(self.b.api('items')),1)
        self.assertIn('Только для друзей',self.b.api('items')[0]['package']['files']['one.html'])
        return result

    def test_cursor_on_a_separate_channel(self):
        self.share()
        # A fresh connection exchanges capabilities on the durable channel. Wait for both
        # acknowledgements before asserting that cursor movement alone does not bump rev.
        def ready(pair):
            return (all(s['inplace'] and s['room']['connection']=='online' and not s['room']['queued']
                        for s in pair) and pair[0]['room']['cursor']==pair[1]['room']['cursor'])
        _,other=eventually(lambda:[p.call('state',board=self.board) for p in (self.a,self.b)],ready)
        self.a.call('presence',board=self.board,point={'x':27,'y':31,'page':'First'})
        result=self.b.call('watch',board=self.board,rev=other['rev'],pointer=0)
        if not result.get('presence'):
            result=self.b.call('watch',board=self.board,rev=result['rev'],pointer=0)
        self.assertEqual(result['presence'],{'x':27,'y':31,'page':'First','name':'Никита'})
        self.a.call('presence',board=self.board,point={'x':101,'y':39,'page':'First'})
        again=self.b.call('watch',board=self.board,rev=result['rev'],pointer=result['pointer'])
        self.assertEqual(again['rev'],result['rev'])
        self.assertEqual(again['presence']['x'],101)
        self.assertNotEqual(again['pointer'],result['pointer'])
        self.assertEqual(self.b.call('state',board=self.board)['feed'],other['feed'])
        self.assertIsNone(self.b.call('watch',board='shared-'+'0'*32,rev=0)['presence'])

    def test_model_opt_in_while_waiting_for_guest(self):
        offer=self.a.call('share',board=self.left,server=self.url,role='editor')
        self.board=offer['board']
        spec=dict(kind='openai',name='Local reviewer',model='sample',url='http://127.0.0.1:8000/v1')
        provider=self.a.call('model_save',config=spec)
        self.a.call('permission',board=self.board,model=provider['id'],policy={'reply':'ask','initiator':'team'})
        reply=self.b.call('join',link=offer['link'])
        pending=self.wait(self.a,lambda s:bool(s['room']['pending']))['room']['pending']
        self.a.call('accept',board=self.board,device=pending,words=reply['words'])
        guest=self.wait(self.b,lambda s:len(s['models'])==1)
        self.assertTrue(guest['models'][0]['remote'])
        self.assertNotIn('url',guest['models'][0])
        self.a.call('model_remove',model=provider['id'])
        self.wait(self.b,lambda s:not s['models'])

    def test_local_trash_pauses_only_this_copy(self):
        self.share()
        ready = self.wait(self.b,lambda s:s['inplace'] and not s['room']['queued'])
        self.b.api('library-meta?id='+self.board,{'trashed':True})
        self.assertNotIn(self.board,[r['board'] for r in self.b.call('dashboard')['rooms']])
        paused = self.wait(self.b,lambda s:s['room']['connection']=='waiting')['room']
        self.assertEqual(paused['error'],'')
        self.assertEqual(ready['room']['peer'],paused['peer'])
        self.a.call('message',board=self.board,text='После паузы')
        self.wait(self.a,lambda s:not s['room']['queued'])
        self.assertEqual(self.b.call('state',board=self.board)['room']['cursor'],paused['cursor'])
        self.b.api('library-meta?id='+self.board,{'trashed':False})
        result=self.wait(self.b,lambda s:any(e.get('text')=='После паузы' for e in s['feed']))
        self.assertEqual(result['room']['state'],'active')
        self.assertEqual(sum(e.get('text')=='После паузы' for e in result['feed']),1)

    def test_delivery_offline_and_revocation(self):
        invitation=self.share()
        self.a.call('message',board=self.board,text='Это приватный вопрос',anchor={'id':'one','label':'Карточка'})
        self.wait(self.b,lambda s:any(e.get('text')=='Это приватный вопрос' for e in s['feed']))
        self.stop()
        self.b.call('message',board=self.board,text='Ответ без сети')
        self.assertGreater(self.b.call('state',board=self.board)['room']['queued'],0)
        self.b.close()
        self.start()
        self.a.close()
        self.b.open()
        self.wait(self.b,lambda s:s['room']['queued']==0)
        self.b.close()
        self.a.open()
        items=self.wait(self.a,lambda s:any(e.get('text')=='Ответ без сети' for e in s['feed']))['feed']
        self.assertEqual(sum(e.get('text')=='Ответ без сети' for e in items),1)
        self.assertNotIn('приватный вопрос'.encode(),(Path(self.env['ATLAS_DATA_DIR'])/'atlas.db').read_bytes())
        self.b.open()
        self.a.call('revoke',board=self.board)
        self.wait(self.b,lambda s:s['room']['state']=='revoked')
        with self.assertRaises(urllib.error.HTTPError):
            self.b.call('message',board=self.board,text='После отзыва')
        with self.assertRaises(urllib.error.HTTPError):
            self.b.call('join',link=invitation['link'])

    def test_viewer_cannot_edit_or_use_old_bridge(self):
        self.share('viewer')
        with self.assertRaises(urllib.error.HTTPError):
            self.b.call('message',board=self.board,text='Подмена')
        source=self.b.api('items?id='+self.board)
        with self.assertRaises(urllib.error.HTTPError):
            self.b.api('items?id='+self.board,source)
        with self.assertRaises(urllib.error.HTTPError):
            self.b.api('review',{'action':'bind','id':self.board,'path':'/index.html?item='+self.board,'title':'Подмена'})
        with self.assertRaises(urllib.error.HTTPError):
            self.b.call('resolve',board=self.board,id='a'*32,section='positions',key='one',field='ours')

    def test_concurrent_edits(self):
        self.share()
        self.stop()
        for who,suffix,extra in [(self.a,'A',''),(self.b,'B','p')]:
            data=who.api('items?id='+self.board)
            data['value']['package']['files']['one.html']+=suffix
            if extra:data['value']['package']['files']['two.html']+=extra
            who.api('items?id='+self.board,data)
        self.start()
        def merged(who):
            p=who.api('items?id='+self.board)['value']['package']
            return sorted(p['files'].values())
        for client in (self.a,self.b):
            values=eventually(lambda:merged(client),lambda rows:len(rows)>=3 and any(s.endswith('p') for s in rows))
            for suffix in ('A','B'):
                self.assertTrue(any(v.endswith(suffix) for v in values))
        self.assertEqual(merged(self.a),merged(self.b))



    def layout(self):
        return 'layouts?id='+quote('atlas-library-view:/index.html:'+self.board+':view:'+self.board)

    def issue(self, client, section, key='one', skip=None, resolved=False):
        def find():
            state=client.call('state',board=self.board)
            for event in reversed(state['feed']):
                if event['kind']!='conflict' or event['id']==skip:continue
                for item in event['details']['items']:
                    if (item['section'],item['key'])==(section,key) and bool(item.get('resolved'))==resolved:
                        return event['id'],item
        return eventually(find,bool)

    def choose(self,client,pair,side,**extra):
        identifier,issue=pair
        return client.call('resolve',board=self.board,id=identifier,section=issue['section'],
                           key=issue['key'],field=side,**extra)

    def test_conflicts_converge_without_overwriting_local_camera(self):
        self.share(include_notes=True)
        layout=self.layout()
        note='notes?id='+quote(json.dumps([self.board,'one']))
        route='items?id='+self.board
        self.stop()
        for who,x,name in ((self.a,10,'Автор'),(self.b,20,'Редактор')):
            who.api(layout,{'positions':{'one':{'x':x,'y':0}},'camera':{'x':x+5,'y':10,'k':2}})
            who.api(note,dict(rev=0,value=dict(writer=name,seq=1,text='  '+name+'\n')))
            data=who.api(route)
            data['value']['package']['name']=data['value']['title']=name
            who.api(route,data)
        self.start()
        for section,key,side in [('positions','one','ours'),('notes','one','theirs'),('fields','name','ours')]:
            ours=self.issue(self.a,section,key)
            theirs=self.issue(self.b,section,key)
            self.assertEqual(ours[1]['ours'],theirs[1]['theirs'])
            with self.assertRaises(urllib.error.HTTPError):self.choose(self.a,ours,side,value='подмена')
            self.assertTrue(self.choose(self.a,ours,side)['ok'])
            self.assertEqual(self.issue(self.b,section,key,resolved=True)[0],theirs[0])
            with self.assertRaises(urllib.error.HTTPError):self.choose(self.a,ours,side)
            with self.assertRaises(urllib.error.HTTPError):self.choose(self.b,theirs,side)
        for client,personal in ((self.a,15),(self.b,25)):
            view=client.api(layout)['value']
            self.assertEqual(view['positions']['one'],{'x':10,'y':0})
            self.assertEqual(view['camera']['x'],personal)
            self.assertEqual(client.api(note)['value']['text'],'  Редактор\n')
            self.assertEqual(client.api(route)['value']['package']['name'],'Автор')
            query=dict(board_id=self.board,path='/index.html?item='+self.board)
            history=client.api('project',dict(action='list',**query))
            copies=[h for h in history if h['title']=='До разрешения конфликта']
            self.assertEqual(len(copies),3)
            restored=client.api('project',dict(action='restore',version_id=copies[0]['id'],**query))
            self.assertNotEqual(restored['id'],self.board)
            self.assertEqual(client.api(route)['value']['package']['name'],'Автор')

    def test_stale_conflict_and_simultaneous_resolutions(self):
        self.share()
        layout=self.layout()
        self.stop()
        for who,x in ((self.a,10),(self.b,20)):
            who.api(layout,{'positions':{'one':{'x':x,'y':10},'two':{'x':x,'y':15}}})
        self.start()
        ours=self.issue(self.a,'positions')
        theirs=self.issue(self.b,'positions')
        stale=self.issue(self.a,'positions','two')
        self.stop()
        self.a.api(layout,{'positions':{'two':{'x':55,'y':12}}})
        with self.assertRaises(urllib.error.HTTPError):self.choose(self.a,stale,'theirs')
        self.assertEqual(self.a.api(layout)['value']['positions']['two']['x'],55)
        self.choose(self.a,ours,'ours')
        self.choose(self.b,theirs,'ours')
        self.start()
        fresh=self.issue(self.a,'positions',skip=ours[0])
        other=self.issue(self.b,'positions',skip=theirs[0])
        self.assertNotEqual(fresh[0],ours[0])
        with self.assertRaises(urllib.error.HTTPError):self.choose(self.a,ours,'theirs')
        self.choose(self.a,fresh,'theirs')
        self.wait(self.b,lambda state:any(e['id']==other[0] and e['details']['items'][0].get('resolved') for e in state['feed']))
        for client in (self.a,self.b):
            self.assertEqual(client.api(layout)['value']['positions']['one'],{'x':20,'y':10})

    def add_alternative(self):
        item=self.a.api('items?id='+self.left)
        pkg=item['value']['package']
        pkg['screens'].append({'id':'other','file':'other.html','variantOf':'one'})
        pkg['files']['other.html']='<p>Вариант</p>'
        self.a.api('items?id='+self.left,item)

    def primary_conflict(self):
        self.add_alternative()
        self.share()
        self.stop()
        self.a.api(self.layout(),{'primary':{'one':'one'}})
        self.b.api(self.layout(),{'primary':{'one':'other'}})
        self.start()
        ours=self.issue(self.a,'primary')
        theirs=self.issue(self.b,'primary')
        return ours,theirs

    def test_primary_conflict_obeys_current_rules(self):
        ours,theirs=self.primary_conflict()
        self.a.call('rules',board=self.board,accept='both',develop='both')
        self.wait(self.b,lambda state:state['rules']['accept']=='both')
        for who,pair in ((self.a,ours),(self.b,theirs)):
            with self.assertRaises(urllib.error.HTTPError):self.choose(who,pair,'theirs')
            self.assertTrue(self.issue(who,'primary')[1]['blocked'])

    def test_primary_conflict_checks_both_candidate_revisions(self):
        ours,theirs=self.primary_conflict()
        item=self.a.api('items?id='+self.board)
        item['value']['package']['files']['other.html']='<p>Другая редакция</p>'
        self.a.api('items?id='+self.board,item)
        eventually(lambda:self.issue(self.b,'primary')[1],lambda value:value.get('stale'))
        for who,pair in ((self.a,ours),(self.b,theirs)):
            self.assertTrue(self.issue(who,'primary')[1]['stale'])
            with self.assertRaises(urllib.error.HTTPError):self.choose(who,pair,'ours')

    def test_primary_choice_reaches_peer(self):
        ours,theirs=self.primary_conflict()
        self.choose(self.b,theirs,'ours')
        self.assertEqual(self.issue(self.a,'primary',resolved=True)[0],ours[0])
        for who in (self.a,self.b):
            self.assertEqual(who.api(self.layout())['value']['primary']['one'],'other')

    def test_multiple_offline_moves_keep_the_latest_candidates(self):
        from macOS.projects import signature
        self.share()
        layout=self.layout()
        first,peer,last=sorted(({'x':x,'y':1} for x in (11,22,33)),key=signature)
        cursor=self.b.call('state',board=self.board)['room']['cursor']
        self.stop()
        for who,point in ((self.a,first),(self.a,last),(self.b,peer)):
            who.api(layout,{'positions':{'one':point}})
        self.start()
        for who in (self.a,self.b):
            self.wait(who,lambda state:state['room']['cursor']>=cursor+3)
        ours=self.issue(self.a,'positions')
        theirs=self.issue(self.b,'positions')
        self.assertEqual((ours[1]['ours'],ours[1]['theirs']),(last,peer))
        self.assertEqual((theirs[1]['ours'],theirs[1]['theirs']),(peer,last))
        self.assertFalse(theirs[1].get('stale'))
        self.choose(self.b,theirs,'theirs')
        self.issue(self.a,'positions',resolved=True)
        for who in (self.a,self.b):self.assertEqual(who.api(layout)['value']['positions']['one'],last)

    def test_position_reset_and_stale_peer_choice(self):
        self.share()
        layout=self.layout()
        point={'x':40,'y':70}
        self.a.api(layout,{'positions':{'one':point,'two':point}})
        eventually(lambda:self.b.api(layout)['value'],lambda v:v.get('positions',{}).get('one')==point)
        self.stop()
        self.a.api(layout,{'positions':{'one':None,'two':{'x':20,'y':10}}})
        self.b.api(layout,{'positions':{'one':{'x':10,'y':11},'two':{'x':50,'y':90}}})
        self.start()
        reset=self.issue(self.b,'positions')
        other=self.issue(self.b,'positions','two')
        self.issue(self.a,'positions','two')
        self.choose(self.b,reset,'theirs')
        self.issue(self.a,'positions',resolved=True)
        for who in (self.a,self.b):
            self.assertNotIn('one',who.api(layout)['value']['positions'])
        before=self.a.call('state',board=self.board)['room']['cursor']
        self.stop()
        newer={'x':99,'y':7}
        self.a.api(layout,{'positions':{'two':newer}})
        applied=self.b.api(layout)['value']['positions']['two']
        self.choose(self.b,other,'theirs' if applied==other[1]['ours'] else 'ours')
        self.start()
        for who in (self.a,self.b):
            state=self.wait(who,lambda s:s['room']['cursor']>=before+2)
            active=[i for e in state['feed'] if e['kind']=='conflict' for i in e['details']['items']
                    if not i.get('stale') and not i.get('resolved')]
            self.assertEqual(active,[])
            self.assertEqual(who.api(layout)['value']['positions']['two'],newer)
        self.assertEqual(self.a.api(layout)['value']['positions']['two'],newer)

    def test_two_owners_choose_consensus_and_limit_access(self):
        from checks.test_jobs import Model
        from http.server import ThreadingHTTPServer
        import threading
        self.share()
        names=[]
        fixtures=[]
        for i,client in enumerate((self.a,self.b)):
            service=ThreadingHTTPServer(('127.0.0.1',0),Model)
            service.calls=[]
            service.disagree=False
            fixtures.append(service)
            threading.Thread(target=service.serve_forever,daemon=True).start()
            self.addCleanup(service.server_close)
            self.addCleanup(service.shutdown)
            name=('first','second')[i]
            mid=client.call('model_save',config=dict(name=name,kind='openai',model=name,
                  url='http://127.0.0.1:'+str(service.server_port)+'/v1'))['id']
            names.append(mid)
            client.call('permission',board=self.board,model=mid,policy={'reply':'allow'})
        with self.assertRaises(urllib.error.HTTPError):
            self.a.call('ask',board=self.board,models=names,text='Проверить',mode='both')
        self.b.call('permission',board=self.board,model=names[1],policy={'reply':'allow','initiator':'team'})
        self.wait(self.a,lambda s:len(s['models'])==2)
        self.a.call('ask',board=self.board,models=names,text='Проверить',mode='consensus',anchor={'id':'one'})
        for client in (self.a,self.b):
            state=self.wait(client,lambda s:any(e['kind']=='consensus' for e in s['feed']))
            self.assertEqual(len([e for e in state['feed'] if e['kind']=='agree']),2)
        self.assertEqual([len(s.calls) for s in fixtures],[3,2])

    def vote_on(self,who,sid,action='accept'):
        anchor=who.call('anchor',board=self.board,anchor={'id':sid})
        return who.call('decision',decision=action,board=self.board,anchor=anchor,version=anchor['version'],text='')

    def ballots(self,who):
        return who.call('ballots',board=self.board,ids=['one','other'])

    def test_initial_owner_vote_reaches_new_member(self):
        self.add_alternative()
        def waiting():
            self.a.call('rules',board=self.board,accept='both',develop='both')
            self.assertFalse(self.vote_on(self.a,'other')['approved'])
        self.share(before_join=waiting)
        self.assertTrue(self.ballots(self.b)[1]['peer'])
        self.assertTrue(self.vote_on(self.b,'other')['approved'])
        eventually(lambda:self.ballots(self.a),lambda rows:rows[1]['accepted'])

    def test_single_vote_rule_and_variant_switch(self):
        self.add_alternative()
        self.share(before_join=lambda:self.vote_on(self.a,'one'))
        self.assertTrue(self.ballots(self.b)[0]['accepted'])
        self.vote_on(self.b,'one')
        eventually(lambda:self.ballots(self.a),lambda rows:rows[0]['peer'])
        self.vote_on(self.a,'one','withdraw')
        eventually(lambda:self.ballots(self.b),lambda rows:not rows[0]['peer'])
        self.assertTrue(self.ballots(self.a)[0]['accepted'])
        self.assertTrue(self.ballots(self.b)[0]['accepted'])
        self.vote_on(self.a,'other')
        eventually(lambda:self.ballots(self.b),lambda rows:rows[1]['accepted'])
        for who in (self.a,self.b):
            self.assertEqual([r['accepted'] for r in self.ballots(who)],[False,True])
            with self.assertRaises(urllib.error.HTTPError):
                self.vote_on(who,'one','develop')

    def test_offline_votes_converge(self):
        self.add_alternative()
        self.share()
        self.stop()
        self.vote_on(self.a,'one')
        self.vote_on(self.b,'other')
        self.start()
        for who in (self.a,self.b):
            self.wait(who,lambda state:sum(e['kind']=='vote' for e in state['feed'])==2)
            self.assertEqual([r['accepted'] for r in self.ballots(who)],[True,False])
        self.vote_on(self.b,'other')
        eventually(lambda:self.ballots(self.a),lambda rows:rows[1]['accepted'])
        for who in (self.a,self.b):
            self.assertEqual(who.api(self.layout())['value']['primary']['one'],'other')

    def test_canvas_pins_outlive_chat_page(self):
        def place(sid):
            anchor=self.a.call('anchor',board=self.left,anchor={'id':sid})
            return self.a.call('message',board=self.left,text='Here',anchor={**anchor,'point':dict(x=.1,y=.2)})['id']
        first=place('one')
        self.a.call('message',board=self.left,text='Same pin',thread=first)
        second=place('two')
        for _ in range(201):
            self.a.call('message',board=self.left,text='Discussion')
        state=self.a.call('state',board=self.left)
        self.assertNotIn(first,[e['id'] for e in state['feed']])
        self.assertEqual([p['id'] for p in state['pins']],[first,second])

    def test_initial_pins_outlive_chat_page(self):
        marked=[]
        def place(sid):
            anchor=self.a.call('anchor',board=self.board,anchor={'id':sid})
            msg=self.a.call('message',board=self.board,text='Note '*80,anchor={**anchor,'point':dict(x=.3,y=.4)})
            marked.append(msg['id'])
        def waiting():
            place('one')
            self.a.call('message',board=self.board,text='Reply',thread=marked[0])
            for _ in range(201):
                self.a.call('message',board=self.board,text='Discussion')
            place('two')
        self.share(before_join=waiting)
        recent=self.b.call('state',board=self.board)
        self.assertEqual([p['id'] for p in recent['pins']],marked)
        older=self.b.call('state',board=self.board,before=recent['feed'][0]['seq'])
        self.assertEqual([m['id'] for m in older['feed']],marked[:1])
        self.assertEqual(older['feed'][0]['text'],('Note '*80).strip())
        self.assertEqual(recent['feed'][-1]['id'],marked[1])

    def delayed_development_vote(self,rule):
        self.share()
        self.a.call('rules',board=self.board,accept=rule,develop='both')
        self.wait(self.b,lambda s:s['rules']['develop']=='both')
        self.vote_on(self.a,'one')
        eventually(lambda:self.ballots(self.b),lambda votes:votes[0]['peer'])
        self.vote_on(self.b,'one')
        eventually(lambda:self.ballots(self.a),lambda votes:votes[0]['peer'])
        self.stop()
        self.assertFalse(self.vote_on(self.a,'one','develop')['approved'])
        self.vote_on(self.b,'one','withdraw')
        self.assertTrue(self.vote_on(self.b,'one')['approved'])
        self.start()
        self.wait(self.a,lambda s:sum(e.get('decision')=='accept' for e in s['feed'])==3)
        self.wait(self.b,lambda s:any(e.get('decision')=='develop' for e in s['feed']))
        self.assertFalse(self.vote_on(self.b,'one','develop')['approved'])
        self.wait(self.a,lambda s:sum(e.get('decision')=='develop' for e in s['feed'])==2)
        self.assertTrue(self.vote_on(self.a,'one','develop')['approved'])

    def test_delayed_development_after_reapproval(self):
        self.delayed_development_vote('both')

    def test_delayed_development_with_one_sufficient_vote(self):
        self.delayed_development_vote('any')

    def test_delayed_development_when_original_voter_stays(self):
        self.share()
        self.a.call('rules',board=self.board,accept='any',develop='both')
        self.vote_on(self.a,'one')
        eventually(lambda:self.ballots(self.b),lambda votes:votes[0]['accepted'])
        self.stop()
        self.assertFalse(self.vote_on(self.a,'one','develop')['approved'])
        self.vote_on(self.b,'one')
        self.vote_on(self.b,'one','withdraw')
        self.start()
        self.wait(self.a,lambda s:any(e.get('decision')=='withdraw' for e in s['feed']))
        self.wait(self.b,lambda s:any(e.get('decision')=='develop' for e in s['feed']))
        self.assertFalse(self.vote_on(self.b,'one','develop')['approved'])
        self.wait(self.a,lambda s:sum(e.get('decision')=='develop' for e in s['feed'])==2)
        self.assertTrue(self.vote_on(self.a,'one','develop')['approved'])

    def test_initial_development_vote_and_extra_support(self):
        def waiting():
            self.a.call('rules',board=self.board,accept='any',develop='both')
            self.vote_on(self.a,'one')
            self.vote_on(self.a,'one','withdraw')
            self.vote_on(self.a,'one')
            self.assertFalse(self.vote_on(self.a,'one','develop')['approved'])
        self.share(before_join=waiting)
        self.assertTrue(self.vote_on(self.b,'one','develop')['approved'])
        self.wait(self.a,lambda s:sum(e.get('decision')=='develop' for e in s['feed'])==2)
        self.vote_on(self.a,'two')
        self.wait(self.b,lambda s:any(e.get('anchor',{}).get('id')=='two' for e in s['feed']))
        self.stop()
        self.assertFalse(self.vote_on(self.a,'two','develop')['approved'])
        self.vote_on(self.b,'two')
        self.start()
        self.wait(self.b,lambda s:sum(e.get('decision')=='develop' for e in s['feed'])==3)
        self.assertTrue(self.vote_on(self.b,'two','develop')['approved'])

    def test_comments_without_private_history_restore_on_both_macs(self):
        import hashlib
        target='/index.html?item='+self.left
        source=self.a.api('items?id='+self.left)['value']['package']['files']['one.html']
        comment=dict(action='comment',id=self.left,path=target,title='Мастер',screen_id='one',screen_title='Карточка',
                     file='one.html',selector='p',label='Абзац',sha256=hashlib.sha256(source.encode()).hexdigest(),
                     x=.2,y=.3,text='Проверить цену')
        self.a.api('review',comment)
        personal=dict(board_id=self.left,path=target)
        self.assertIn('anchor_version',self.a.api('project',dict(action='current',**personal))['comments'][0])
        self.share(include_comments=True,include_history=False)
        project=dict(board_id=self.board,path='/index.html?item='+self.board)
        for who in (self.a,self.b):
            current=who.api('project',dict(project,action='current'))
            self.assertNotIn('anchor_version',current['comments'][0])
            self.assertEqual(who.api('project',dict(project,action='list')),[])
            vid=who.api('project',dict(project,action='save',title='Общая версия'))['id']
            result=who.api('project',dict(project,action='restore',version_id=vid))
            restored=who.api('project',dict(board_id=result['id'],path=result['path'],action='current'))
            self.assertEqual(restored['comments'][0]['text'],'Проверить цену')
        self.assertIn('anchor_version',self.a.api('project',dict(action='current',**personal))['comments'][0])

    def test_pins_and_version_votes(self):
        self.share()
        a=self.a.call('anchor',board=self.board,anchor={'id':'one'})
        with self.assertRaises(urllib.error.HTTPError):
            self.a.call('anchor',board=self.board,anchor={'id':'one'},expected_sha256='0'*64)
        pos=dict(x=0.25,y=0.75)
        for point in ({'x':-1,'y':0},{'x':True,'y':0},{'y':0.1}):
            with self.assertRaises(urllib.error.HTTPError):
                self.a.call('message',board=self.board,text='x',anchor={**a,'point':point})
        with self.assertRaises(urllib.error.HTTPError):
            self.a.call('message',board=self.board,text='x',anchor={**a,'point':pos,'version':'old'})
        msg=self.a.call('message',board=self.board,text='Remark',anchor={**a,'point':pos})
        feed=self.wait(self.b,lambda s:any(e['id']==msg['id'] for e in s['feed']))['feed']
        self.assertEqual(next(e['anchor']['point'] for e in feed if e['id']==msg['id']),pos)
        self.a.call('rules',board=self.board,accept='both',develop='both')
        self.wait(self.b,lambda s:s['rules']['accept']=='both')
        def choose(who,action):
            return who.call('decision',decision=action,board=self.board,anchor=a,version=a['version'],text='')
        def ballot(who):
            return who.call('ballots',board=self.board,ids=['one'])[0]
        self.assertFalse(choose(self.a,'accept')['approved'])
        eventually(lambda:ballot(self.b),lambda r:r['peer'] and not r['mine'])
        with self.assertRaises(urllib.error.HTTPError):
            choose(self.b,'withdraw')
        self.assertTrue(choose(self.b,'accept')['approved'])
        eventually(lambda:ballot(self.a),lambda r:r['accepted'])
        self.assertFalse(choose(self.a,'develop')['approved'])
        self.wait(self.b,lambda s:any(e.get('decision')=='develop' for e in s['feed']))
        choose(self.b,'withdraw')
        eventually(lambda:ballot(self.a),lambda r:r['mine'] and not r['peer'] and not r['accepted'])
        with self.assertRaises(urllib.error.HTTPError):
            choose(self.a,'develop')
        self.assertTrue(choose(self.b,'accept')['approved'])
        eventually(lambda:ballot(self.a),lambda r:r['accepted'])
        self.assertFalse(choose(self.b,'develop')['approved'])
        self.wait(self.a,lambda s:sum(e.get('decision')=='develop' for e in s['feed'])==2)
        self.assertTrue(choose(self.a,'develop')['approved'])

    def test_two_votes_and_return_reset_permissions(self):
        self.share()
        a=self.a.call('anchor',board=self.board,anchor={'id':'one'})
        def decide(client,kind):
            return client.call('decision',decision=kind,board=self.board,anchor=a,version=a['version'],text='Доработать')
        self.assertTrue(decide(self.a,'accept')['approved'])
        self.assertTrue(decide(self.a,'develop')['approved'])
        self.a.call('rules',board=self.board,accept='both',develop='both')
        self.wait(self.b,lambda s:s['rules']['accept']=='both')
        with self.assertRaises(urllib.error.HTTPError):decide(self.a,'develop')
        self.assertFalse(decide(self.a,'accept')['approved'])
        self.wait(self.b,lambda s:len([e for e in s['feed'] if e['kind']=='vote'])>=3)
        self.assertTrue(decide(self.b,'accept')['approved'])
        self.wait(self.a,lambda s:len([e for e in s['feed'] if e['kind']=='vote'])>=4)
        self.assertFalse(decide(self.a,'develop')['approved'])
        decide(self.a,'return')
        with self.assertRaises(urllib.error.HTTPError):decide(self.a,'develop')

    def test_local_view_and_notebook_boundaries(self):
        result=self.a.call('share',board=self.left,path='/index.html?item='+self.left,server=self.url,
                           role='editor',include_notes=True)
        self.board=result['board']
        pending=self.b.call('join',link=result['link'])
        info=self.wait(self.a,lambda s:bool(s['room']['pending']))['room']
        self.a.call('accept',board=self.board,device=info['pending'],words=pending['words'])
        self.wait(self.b,lambda s:s['room']['state']=='active')
        import sqlite3
        from contextlib import closing
        from urllib.parse import quote
        with closing(sqlite3.connect(self.a.path/'library.sqlite3')) as db:
            self.assertEqual(db.execute("SELECT COUNT(*) FROM records WHERE space='items' AND k=?",(self.board,)).fetchone()[0],0)
        note='notes?id='+quote(json.dumps([self.board,'one']))
        value='  Первая строка\n  '
        self.a.api(note,dict(rev=0,value=dict(writer='owner',seq=1,text=value)))
        eventually(lambda:self.b.api(note),lambda s:s['value'] and s['value']['text']==value)
        layout='layouts?id='+quote('atlas-library-view:/index.html:'+self.board+':view:'+self.board)
        self.a.api(layout,{'positions':{'one':{'x':53,'y':98}},'camera':{'k':0.8,'x':50,'y':60}})
        peer=eventually(lambda:self.b.api(layout)['value'],lambda v:v.get('positions',{}).get('one',{}).get('x')==53)
        self.assertNotIn('camera',peer)


if __name__=='__main__':
    unittest.main()
