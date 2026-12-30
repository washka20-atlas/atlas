"""Large local boards use the same JSON and visual keys as the ordinary reader."""
from contextlib import closing
import http.client
import json
import os
from pathlib import Path
import sqlite3
import sys
import tempfile
import threading
import unittest
from unittest.mock import patch
from urllib.parse import quote

from checks.test_exchange import ROOT, eventually

sys.path.insert(0,str(ROOT/'macOS'))
import collaboration
import host
import projects
import variants
sys.path.pop(0)


class LargeRecords(unittest.TestCase):
    def setUp(self):
        sys.path.insert(0,str(ROOT/'macOS'))
        self.addCleanup(sys.path.remove,str(ROOT/'macOS'))
        temp=tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        env=patch.dict(os.environ, ATLAS_TESTING='1')
        env.start()
        self.addCleanup(env.stop)
        server=self.server=host.LoopbackServer(('127.0.0.1',0),host.Handler)
        self.addCleanup(server.server_close)
        server.root=server.state=Path(temp.name).resolve()
        server.database=server.root/'library.sqlite3'
        server.services={'assistants':False,'team':False}
        server.team=collaboration.Team(server)
        self.addCleanup(server.team.close)
        threading.Thread(target=server.serve_forever,args=(.05,),daemon=True).start()
        self.addCleanup(server.shutdown)
        self.store=server.team.store
        self.board='local +&?тест'
        self.path='/api/items?id='+quote(self.board,safe='')
        self.draft='atlas-library-view:/index.html:'+self.board+':draft'
        files={'карта 📦/a.b.html':'<img src="../img%20a.png"><h1>Пункт выдачи 🚀</h1>',
               'note.html':'<title>Заметка</title><textarea data-atlas-note>Черновик</textarea>',
               'img a.png':'data:image/png;base64,ABCD','css/styles.css':'@import "nested.css";',
               'css/nested.css':'h1 {color:red}','night.css':'body {color:white}',
               'kit.css':'p {color:green}', 'old.html':'<p>deleted</p>', 'long.js':'x'*(2<<20)}
        self.pkg=dict(key=self.board,files=files,css=['css/styles.css'],view={'theme':'night','kit':'base'},
                      themes={'night':'night.css'},kits={'base':'kit.css'},
                      screens=[{'file':'карта 📦/a.b.html','id':'pay','width':413,'height':742},
                               {'file':'note.html'}], removedScreens=[{'id':'gone','file':'old.html'}])
        self.item=dict(kind='board',title='Тест',package=self.pkg)
        self.write('items',self.board,self.item)

    def write(self,space,key,value):
        with self.store.db() as db:variants.write(db,space,key,value)

    def test_large_reads_do_not_materialize_json_in_sqlite(self):
        # JSON1 retains several full inputs for the lifetime of a single query.
        original=host.open_db
        scans=[]
        def watch(server):
            db=original(server)
            db.set_trace_callback(lambda s: scans.append(s[:35]) if 'cast(body as text)' in s.lower() or 'cast(i.body as text)' in s.lower() else None)
            return db
        with patch.object(host,'open_db',watch):
            index=json.loads(self.get('/api/items?view=index')[2])
            self.assertEqual(index[0]['title'],self.item['title'])
            self.assertEqual(index[0]['preview']['screens'][1]['id'],'note')
            preview=json.loads(self.get(self.path+'&view=preview&screen=pay')[2])
            self.assertNotIn('long.js',preview['files'])
            self.assertEqual(preview['files']['img a.png'],self.pkg['files']['img a.png'])
            self.assertEqual(self.get(self.path)[0],200)
        self.assertEqual(scans,[])

    def get(self,path,**headers):
        with closing(http.client.HTTPConnection(*self.server.server_address,timeout=8)) as c:
            c.request('GET',path,headers={'X-Atlas-Client':'1',**headers})
            r=c.getresponse()
            body=r.read()
            self.assertEqual(len(body),int(r.getheader('Content-Length')))
            return r.status,r.headers,body

    def test_streams_json_without_round_trip_and_preserves_headers(self):
        # Header detection uses a fake binary. The running server must already know its flags.
        self.server.handler_cache=(host.registry_stamp(self.server),dict.fromkeys(host.HANDLERS,True))
        self.server.canvas_core='unused'
        self.write('drafts',self.draft,self.pkg)
        shared='shared-'+'a'*32
        self.write('items',shared,self.item)
        def guarded(raw,*args,**kwargs):
            self.assertLess(len(raw),1<<20)
            return parse(raw,*args,**kwargs)
        parse=json.loads
        for path,value in [(self.path,self.item),('/api/drafts?id='+quote(self.draft),self.pkg),
                           ('/api/items?id='+shared,self.item)]:
            with patch.object(host,'plugin_version',return_value='new'),patch.object(json,'loads',side_effect=guarded):
                status,headers,raw=self.get(path,**{'X-Atlas-Canvas':'old','X-Atlas-Library':'old'})
            self.assertEqual(status,200)
            self.assertEqual(headers['X-Atlas-Canvas'],'changed')
            self.assertEqual(headers['X-Atlas-Library'],'changed')
            self.assertEqual(headers['Cache-Control'],'no-store')
            self.assertEqual(json.loads(raw),{'rev':1,'value':value})
            self.assertEqual(json.loads(self.get(path+'&since=1')[2]),{'unchanged':True})
            self.assertEqual(self.get(path,Origin='https://example.invalid')[0],403)
        self.assertEqual(self.get(self.path,**{'X-Atlas-Client':'0'})[0],403)
        prefix=b'{"bad":"' + b'x'*(2<<20)
        for invalid in (prefix,prefix+b'\xff"}',prefix+b'"}\x00{}'):
            with self.store.db() as db:
                db.execute("UPDATE records SET body=? WHERE space='items' AND k=?",(invalid,self.board))
            self.assertEqual(self.get(self.path)[0],400)

    def test_visual_keys_use_exact_files_and_latest_draft(self):
        def check(package):
            expected={sid:projects.visual_key(package,s) for sid,s in projects.screen_index(package).items()}
            with patch.object(variants,'run',side_effect=AssertionError('decoded the full package')):
                values=self.server.team.command(dict(action='ballots',board=self.board,ids=['pay','note','gone']))
            self.assertEqual({v['id']:v['version'] for v in values},expected)
            return expected['pay']
        version=check(self.pkg)
        for file in ('css/nested.css','night.css','kit.css','img a.png','карта 📦/a.b.html'):
            self.pkg['files'][file]+='1'
            self.write('drafts',self.draft,self.pkg)
            changed=check(self.pkg)
            self.assertNotEqual(version,changed)
            version=changed
        self.pkg['files']['note.html']+='☀️🫶'*120000
        self.write('drafts',self.draft,self.pkg)
        self.assertEqual(check(self.pkg),version)
        self.pkg['screens'][1]['id']='pay'
        self.write('drafts',self.draft,self.pkg)
        with self.assertRaisesRegex(ValueError,'повторяющийся'):
            self.server.team.command(dict(action='ballots',board=self.board,ids=['pay']))
        self.write('library-meta',self.board,{'trashed':True})
        with self.assertRaisesRegex(ValueError,'корзине'):
            self.server.team.command(dict(action='ballots',board=self.board,ids=['pay']))

    def test_concurrent_replacement_and_disconnect_release_wal(self):
        self.pkg['files']['long.js']='x'*(8<<20)
        self.write('items',self.board,self.item)
        for abort in (False,True):
            with closing(http.client.HTTPConnection(*self.server.server_address,timeout=10)) as c:
                c.request('GET',self.path,headers={'X-Atlas-Client':'1'})
                r=c.getresponse()
                self.assertEqual(r.status,200)
                self.write('items',self.board,dict(self.item,title='New'))
                if abort:
                    r.close()
                else:
                    self.assertEqual(json.loads(r.read()),{'rev':2,'value':self.item})
            with closing(sqlite3.connect(self.server.database,timeout=.1)) as db:
                eventually(lambda:db.execute('PRAGMA wal_checkpoint(TRUNCATE)').fetchone(),lambda row:row==(0,0,0))
        self.assertEqual(json.loads(self.get(self.path)[2])['rev'],4)
