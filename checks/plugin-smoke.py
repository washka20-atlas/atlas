"""Run the built SDK panel against a disposable, offline native profile."""
import json
import os
import sqlite3
import subprocess
import sys
import tempfile
from pathlib import Path

root = Path(__file__).resolve().parents[1]
bin_dir = Path(sys.argv[1]).resolve()/'Contents/MacOS'
package = Path(sys.argv[2]).resolve()
out = Path(sys.argv[3]).resolve()
out.mkdir(parents=True,exist_ok=True)
with tempfile.TemporaryDirectory() as work:
    profile = Path(work).resolve()
    env = dict(os.environ, ATLAS_TESTING='1', ATLAS_STATE_DIR=str(profile), HOME=work, CFFIXED_USER_HOME=work)
    folder = profile/'PluginCatalog'
    folder.mkdir()
    raw = package.read_bytes()
    target = folder/'atlas.selection.atlasplugin'
    target.write_bytes(raw)
    db = profile/'library.sqlite3'
    library = sqlite3.connect(db)
    library.execute('CREATE TABLE records(space TEXT,k TEXT,rev INTEGER,body BLOB,PRIMARY KEY(space,k))')
    board = dict(title='Заказ',kind='board',package=dict(
        screens=[dict(id='a',file='a.html',title='Счёт и доставка')],files={'a.html':'private HTML'}))
    library.execute("INSERT INTO records VALUES('items','local',7,?)",(json.dumps(board).encode(),))
    library.commit()
    def call(action,denied=False,test=True,**args):
        data = json.dumps(dict(action=action,**args)).encode()
        proc = subprocess.run([bin_dir/'atlas-core',db,'plugins'],input=data,env=env if test else {},
                              capture_output=True,timeout=12)
        if denied:
            assert proc.returncode and not proc.stdout,action
            return
        assert proc.returncode==0,proc.stderr.decode()
        response = json.loads(proc.stdout)
        if action=='catalog':
            response['plugins']=[p for p in response['plugins'] if p['manifest']['panel']=='selection']
        return response
    assert not call('catalog', test=False)['plugins']
    if str(profile).startswith('/private/'):
        alias=Path(str(db).removeprefix('/private'))
        assert alias.samefile(db)
        alternate=json.loads(subprocess.check_output([bin_dir/'atlas-core',alias,'plugins'],
                            input=b'{"action":"catalog"}',env=env,timeout=12))
        assert alternate['sandbox']
        assert any(p['manifest']['id']=='atlas.selection' for p in alternate['plugins'])
    plugin = call('catalog')['plugins'][0]
    assert not plugin['installed']
    pid = plugin['manifest']['id']
    base=dict(id=pid,document='local',screen='a',revision=7,request='req1',command='atlas.selection.inspect')
    call('prepare',denied=True,**base)
    call('enable',ids=[pid],approved={pid:'wrong'},denied=True)
    extra = folder/'extra.atlasplugin'
    extra.write_bytes(raw)
    duplicates = call('catalog')
    assert duplicates['errors'] and not duplicates['plugins']
    candidate = json.loads(raw)
    def replace(**changes):
        extra.write_text(json.dumps({**candidate,'manifest':{**candidate['manifest'],'id':'test.other',**changes}}))
    replace(permissions=['document.read'])
    assert call('catalog')['errors']
    replace(dependencies=['test.other'])
    call('plan',ids=['test.other'],denied=True)
    replace()
    call('plan',ids=[pid,'test.other'],denied=True)
    replace(commands=[],dependencies=[pid])
    plan=call('plan',ids=['test.other'])
    assert [p['manifest']['id'] for p in plan]==[pid,'test.other']
    approved={p['manifest']['id']:p['hash'] for p in plan}
    version=candidate['manifest']['version'].split('.')
    version[-1]=str(int(version[-1])+1)
    replace(commands=[],dependencies=[pid],version='.'.join(version))
    call('enable',ids=['test.other'],approved=approved,denied=True)
    assert not any(p['installed'] for p in call('catalog')['plugins'])
    extra.unlink()
    print("PASS duplicate IDs, denied permissions, cycles, command conflict and atomic consent")
    subprocess.run(['xcrun','swiftc','-swift-version','5','-module-cache-path',str(out/'modules'),
                    root/'macOS/Plugins.swift',root/'macOS/PluginManager.swift',root/'macOS/Artifacts.swift',
                    root/'macOS/PluginUpdates.swift',root/'macOS/PluginBridge.swift',root/'macOS/WorkspacePlugins.swift',root/'checks/plugin-smoke.swift',
                    '-o',out/'PluginSmoke'],check=True,timeout=180)
    subprocess.run([out/'PluginSmoke',bin_dir,out],env=env,check=True,timeout=70)
    p=call('catalog')['plugins'][0]
    assert p['installed'] and not p['enabled'] and p['hasData']
    call('enable',ids=[pid],approved={pid:p['hash']})
    data=call('prepare',**base)
    assert 'private HTML' not in str(data['event'])
    reply=dict(type='result',request='req1',selection=data['event']['selection'])
    assert p['hash'] == plugin['hash']
    assert call('prepare',preview=True,**base) is None
    for fields in (dict(id='other.id'),dict(api=2),dict(dependencies=['other.id']),dict(commands=[])):
        target.write_text(json.dumps({**candidate,'manifest':{**candidate['manifest'],**fields}}))
        call('prepare',preview=True,denied=True,**base)
    target.write_bytes(raw + b'\n')
    preview = call('prepare',preview=True,**base)['preview']
    assert preview['installed'] == p['hash'] and preview['hash'] != p['hash']
    target.write_bytes(raw + b' ')
    call('complete',reply=reply,preview=preview,denied=True,**base)
    assert call('catalog')['plugins'][0]['hash']==p['hash']
    target.write_bytes(raw)
    call('complete',reply={**reply,'request':'wrong'},denied=True,**base)
    call('complete',reply={**reply,'html':'not allowed'},denied=True,**base)
    call('prepare',denied=True,**{**base,'command':'atlas.library.write'})
    library.execute('CREATE TABLE team_rooms(board TEXT)')
    library.execute("INSERT INTO team_rooms VALUES('local')")
    library.commit()
    call('prepare',denied=True,**base)
    library.execute('DELETE FROM team_rooms')
    library.execute('UPDATE records SET rev=8')
    library.commit()
    library.close()
    call('complete',reply=reply,denied=True,**base)
    call('prepare',denied=True,**base)
    call('disableAll')
    call('remove',id=pid)
    p=call('catalog')['plugins'][0]
    assert not p['installed'] and p['hasData']
    target.unlink()
    assert call('catalog')['retained']==[pid]
    call('erase',id=pid,confirm='other',denied=True)
    call('erase',id=pid,confirm=pid)
    assert not call('catalog')['retained']
    target.write_bytes(raw)
    assert not call('catalog')['plugins'][0]['hasData']
    assert not call('catalog',test=False)['plugins']
    print("PASS unsigned profile isolation, stale replies, separate deletion, denied permissions")

    # Build a separate release-mode core with a throwaway publisher. No private key leaves the test.
    from nacl.signing import SigningKey
    key = SigningKey.generate()
    build = out/'signed-test'
    subprocess.run(['cargo','build','--release','--locked','--manifest-path',root/'core/Cargo.toml'],
                   env=dict(os.environ,CARGO_TARGET_DIR=str(build),ATLAS_PLUGIN_PUBLIC_KEY=bytes(key.verify_key).hex()),
                   check=True,timeout=240)
    bin_dir = build/'release'
    assert not call('catalog')['sandbox'] and not call('catalog')['plugins']
    target.with_suffix('.atlasplugin.sig').write_bytes(key.sign(raw).signature)
    signed = call('catalog')['plugins'][0]
    assert signed['hash']==p['hash'] and not signed['installed']
    target.write_bytes(raw+b' ')
    assert not call('catalog')['plugins']
    target.write_bytes(raw)
    call('enable',ids=[pid],approved={pid:signed['hash']})
    call('prepare',denied=True,preview=True,**{**base,'revision':8})
    assert call('prepare',**{**base,'revision':8})['event']['selection']['revision']==8
    print('PASS signed release profile, tampered package rejected, test flag ignored')
