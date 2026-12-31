"""Real Swift and WebKit channel. No OS file chooser, window activation or shared profile."""
from importlib import import_module
from pathlib import Path
import hashlib
import json
import shutil
import os
import subprocess
import sys
import tempfile

smoke=import_module('macos-smoke')
services=import_module('services-smoke')
contents=Path(sys.argv[1]).resolve(strict=True)/'Contents'
demo=Path(sys.argv[2]).resolve(strict=True)
source=Path(__file__).with_suffix('.swift').read_text()

with tempfile.TemporaryDirectory(prefix='atlas-native-sdk-') as tmp:
    scratch=Path(tmp).resolve()
    env=services.environment(contents,scratch)
    if os.environ.get('ATLAS_SHOTS'):
        out=Path(os.environ['ATLAS_SHOTS']).resolve()
        out.mkdir(parents=True,exist_ok=True)
        env['ATLAS_SHOTS']=str(out)
    sample=scratch/'project'/'dist'
    sample.mkdir(parents=True)
    for name in ('dev.export.atlasplugin','dev.export.mcp.json'):
        shutil.copyfile(demo/name,sample/name)
    raw=(demo/'dev.export.atlasplugin').read_bytes()
    old=hashlib.sha256(raw).hexdigest()
    for tag,payload in (('broken',raw.replace(b'atlasExecute',b'unknownMethod')),('rebuilt',raw+b'\n')):
        assert payload!=raw
        (scratch/(tag+'.atlasplugin')).write_bytes(payload)
        desc=(demo/'dev.export.mcp.json').read_text()
        (scratch/(tag+'.mcp.json')).write_text(desc.replace(old,hashlib.sha256(payload).hexdigest()))
    assets=contents/'Resources/ROOT'
    binary=smoke.build_probe(scratch,assets,source)
    with smoke.host(contents,scratch,env) as origin:
        smoke.request(origin,'/api/intro',{'rev':0,'value':{'version':1,'done':True}})
        smoke.request(origin,'/api/team',dict(action='profile',name='Тест',language='ru',reduce='always'))
        key='test-workspace'
        pkg=dict(schema=1,key=key,name='Test',screens=[dict(id='first',title='Title',file='first.html',width=650,height=600)],files={'first.html':'<p>Preview</p>'})
        item=dict(id=key,title='Test',time=1,count=1,kind='board',package=pkg)
        smoke.request(origin,'/api/items?id='+key,dict(rev=0,value=item))
        example=json.loads((demo.parent.parent/'example/board.json').read_text())['package']
        for screen in example['screens']:
            screen.update(width=650,height=600)
        smoke.request(origin,'/api/items?id=demo',dict(rev=0,value=dict(
            id='demo',title='SDK',time=2,count=len(example['screens']),kind='board',package=example)))
        result=subprocess.run([binary,origin,demo,scratch],cwd=scratch,env=env,timeout=100)
        result.check_returncode()
        current=json.loads(smoke.request(origin,'/api/items?id=demo'))['value']['package']['files']
        assert current['originals/order.note']=='Готово' and 'Готово' in current['order-preview.html']
        assert current['originals/address.note']==example['files']['originals/address.note']
        print('PASS persisted original and updated preview, second original untouched')
