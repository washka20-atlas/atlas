import json
import pathlib
import tempfile
import shutil
import subprocess
import sys
import os
app=pathlib.Path(__file__).resolve().parent
with tempfile.TemporaryDirectory() as tmp:
    root=pathlib.Path(tmp)/'workspace'
    root.mkdir()
    (root/'screens.json').write_text(json.dumps({'screens':[{'id':'home','file':'home.html'}]}))
    (root/'home.html').write_text('<title>Старт</title><a data-proto-goto="home">Старт</a>')
    proc=subprocess.Popen([sys.executable,str(app/'mcp.py'),str(root)],stdin=subprocess.PIPE,stdout=subprocess.PIPE,text=True,env={**os.environ,'PYTHONDONTWRITEBYTECODE':'1','HOME':tmp,'ATLAS_STATE_DIR':tmp})
    counter=0
    def send(method,params=None):
        global counter
        counter+=1
        proc.stdin.write(json.dumps({'jsonrpc':'2.0','id':counter,'method':method,'params':params or {}})+'\n');proc.stdin.flush()
        result=json.loads(proc.stdout.readline())
        assert result['id']==counter and 'error' not in result, result
        return result['result']
    def call(tool_name,**arguments):
        r=send('tools/call',{'name':tool_name,'arguments':arguments})
        return r if r.get('isError') else json.loads(r['content'][0]['text'])
    assert send('initialize',{'protocolVersion':'2025-11-25'})['serverInfo']['name']=='atlas'
    names={t['name'] for t in send('tools/list')['tools']}
    assert {'get_review_context','get_browser_url'} <= names
    assert len(call('list_screens'))==1
    assert len(call('graph')['edges'])==1
    cr=call('put_screen',id='check',html='<button data-proto-goto="home">ok</button>',title='Перепроверка')
    assert cr['id']=='check'
    current=call('read_screen',id='check');assert current['sha256']==cr['sha256']
    assert call('put_screen',id='check',html='stale',expected_sha256='bad')['isError']
    changed=call('put_screen',id='check',html='<p>Обновлено</p>',expected_sha256=current['sha256'])
    assert changed['sha256']!=current['sha256']
    assert 'show_screen' not in names and call('show_screen',mode='play',id='check')['isError']
    assert not (root/'canvas-command.json').exists()
    assert call('get_browser_url')['isError']
    assert len(call('list_screens'))==2
    (root/'canvas-view.json').write_text('{"selected":"check"}')
    assert call('get_view')['selected']=='check'
    packed=pathlib.Path(call('export_html',name='Проверка')['path'])
    assert packed.is_file() and 'Обновлено' in packed.read_text()
    assert not call('graph')['errors']
    proc.stdin.close();proc.wait(timeout=3)
    print('PASS core MCP tools, desktop URL discovery registration and optimistic conflicts')
