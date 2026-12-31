"""Pass the plugin-dev atlas-core binary and the SDK's dist/host.js."""
import hashlib
import json
import plistlib
import os
import shutil
import sqlite3
import subprocess
import sys
import tempfile
from pathlib import Path

root = Path(__file__).resolve().parents[1]
core, host = (Path(arg).resolve(strict=True) for arg in sys.argv[1:])
assert core.name == 'atlas-core'

with tempfile.TemporaryDirectory() as work:
    temp = Path(work).resolve()
    profile, sdk = temp / 'state', temp / 'sdk'
    packages = profile / 'PluginCatalog'
    packages.mkdir(parents=True)
    sdk.mkdir()
    shutil.copyfile(host, sdk / 'host.js')
    grants = {
        'atlas.selection': {'handle': ['atlas.selection.inspect'], 'emit': ['atlas.selection.changed']},
        'dev.bookmarks': {'invoke': ['atlas.selection.inspect'], 'on': ['atlas.selection.changed']},
    }
    (sdk / 'grants.json').write_text(json.dumps(grants))
    env = dict(os.environ, ATLAS_TESTING='1', ATLAS_STATE_DIR=str(profile),
               ATLAS_PLUGIN_SDK=str(sdk), HOME=work, CFFIXED_USER_HOME=work)
    db = profile / 'library.sqlite3'
    library = sqlite3.connect(db)
    library.execute('CREATE TABLE records(space TEXT,k TEXT,rev INTEGER,body BLOB,PRIMARY KEY(space,k))')
    board = dict(title='Документ', kind='board', package=dict(
        screens=[dict(id='a', file='a.html', title='Заказ')], files={'a.html': 'private'}))
    library.execute("INSERT INTO records VALUES('items','local',7,?)", (json.dumps(board).encode(),))
    library.commit()
    library.close()

    def package(name, command, activate):
        manifest = dict(id=name, name=name, panel='selection', permissions=['selection.read'],
                        api=1, dataVersion=1, version='1.0.0', dependencies=[],
                        commands=[dict(id=command, title=command)])
        js = """
          let selected
          window.atlasReceive = message => {
            if (message.type === 'selection.changed') selected = message.selection
            else {
              document.querySelector('#panel').append(document.createElement('p'))
              return {type:'result',request:message.request,selection:selected}
            }
          }
          window.atlasDispose = () => {}
          window.atlasActivate = async client => {
            window.client = client
        """ + activate + """
            window.ready = true
          }
        """
        (packages / (name + '.atlasplugin')).write_text(json.dumps(dict(manifest=manifest, js=js, css='')))

    package('atlas.selection', 'atlas.selection.inspect', """
        await client.handle('atlas.selection.inspect', async (value, signal) => {
          if (value === 'wait') {
            signal.addEventListener('abort', () => { window.cancelled = true })
            await new Promise(resolve => { window.finish = resolve })
          }
          if (value === 'large') return 'я'.repeat(32768)
          return selected
        })
    """)
    package('dev.bookmarks', 'dev.bookmarks.show', """
        window.events = []
        window.unsubscribe = await client.on('atlas.selection.changed', value => window.events.push(value))
    """)

    def run(action, testing='1', **args):
        return json.loads(subprocess.check_output(
            [core, db, 'plugins'], env=dict(env, ATLAS_TESTING=testing),
            input=json.dumps(dict(action=action, **args)).encode(), timeout=12))

    production = run('catalog', testing='0')
    assert not production['sandbox'] and not any(p['manifest']['id'] in grants for p in production['plugins'])
    catalog = run('catalog')
    assert catalog['sandbox']
    approved = {p['manifest']['id']: p['hash'] for p in catalog['plugins'] if p['manifest']['id'] in grants}
    assert approved.keys() == grants.keys()
    run('enable', ids=list(approved), approved=approved)
    sources = [root / 'macOS' / (file + '.swift') for file in
               ['Plugins', 'PluginBridge', 'PluginManager', 'Artifacts', 'PluginUpdates', 'WorkspacePlugins']]
    app = temp / 'PluginInteraction.app' / 'Contents'
    binary = app / 'MacOS' / 'PluginInteraction'
    binary.parent.mkdir(parents=True)
    (app / 'Resources').mkdir()
    shutil.copyfile(host, app / 'Resources' / 'AtlasPluginHost.js')
    (app / 'Info.plist').write_bytes(plistlib.dumps(dict(CFBundleExecutable=binary.name,
        CFBundleIdentifier='local.atlas.BridgeTest', CFBundlePackageType='APPL', LSUIElement=True)))
    subprocess.run(['xcrun', '--sdk', 'macosx', 'swiftc', '-swift-version', '5',
                    '-module-cache-path', temp / 'modules', *sources, Path(__file__).with_suffix('.swift'),
                    '-o', binary], check=True, timeout=180)
    subprocess.run([binary, core.parent], env=env, check=True, timeout=90)

    # The same two panels must work outside plugin-dev, using only approved local descriptions.
    with sqlite3.connect(db) as connection:
        connection.execute("UPDATE records SET rev=7")
    for old_id, rights in grants.items():
        name = old_id.replace('atlas.selection', 'dev.selection')
        raw = (packages / (old_id + '.atlasplugin')).read_bytes().replace(b'atlas.selection', b'dev.selection')
        source = temp / (name + '.atlasplugin')
        source.write_bytes(raw)
        command = json.loads(raw)['manifest']['commands'][0]['id']
        metadata = dict(api=1, id=name, sha256=hashlib.sha256(raw).hexdigest(),
                        actions=[dict(command=command, input='selection', result='selection', permissions=['selection.read'],
                                      errors=['denied','stale','unavailable','failed'], effect='read', background=False,
                                      reason='Открыть панель', places=['panel'])])
        sidecar = source.with_suffix('.mcp.json')
        for denied in [{'invoke':['atlas.library.open']}, {'emit':['dev.other.changed']}, {'handle':[name+'.not-declared']}]:
            sidecar.write_text(json.dumps(dict(metadata, grants=denied)))
            try:
                run('localPreview', testing='0', path=str(source))
            except subprocess.CalledProcessError:
                continue
            raise AssertionError('Приняты лишние разрешения')
        sidecar.write_text(json.dumps(dict(metadata, grants=rights)).replace('atlas.selection', 'dev.selection'))
        trial = run('localPreview', testing='0', path=str(source))
        run('localInstall', testing='0', path=str(source), approval=trial['approval'])
    (sdk / 'host.js').write_text('throw Error("Подмена хоста")')
    (sdk / 'grants.json').write_text('{}')
    subprocess.run([binary, core.parent], env=dict(env, ATLAS_TESTING='0'), check=True, timeout=120)
