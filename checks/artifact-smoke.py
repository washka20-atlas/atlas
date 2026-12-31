"""Exercise the actual macOS WebKit plug-in and a signed upgrade on temporary profiles."""
import hashlib
from contextlib import closing
import json
import os
from pathlib import Path
import shutil
import sqlite3
import subprocess
import sys
import tempfile

root=Path(__file__).resolve().parents[1]
contents=Path(sys.argv[1]).resolve()/'Contents'
out=Path(sys.argv[2]).resolve()
out.mkdir(parents=True,exist_ok=True)
binary=out/'ArtifactSmoke'
sources=[root/'macOS'/f'{name}.swift' for name in ('Plugins','PluginBridge','PluginManager','PluginUpdates','WorkspacePlugins','Artifacts')]
subprocess.run(['xcrun','swiftc','-swift-version','5','-module-cache-path',out/'modules',*sources,
                Path(__file__).with_suffix('.swift'),'-o',binary],check=True,timeout=160)
package=contents/'Resources/atlas.artifacts.atlasplugin'
assert package.is_file()
def probe(bin_dir,update=False):
    with tempfile.TemporaryDirectory() as work:
        state=Path(work).resolve()
        source=state/'Example'
        (source/'assets').mkdir(parents=True)
        (source/'index.html').write_text('<link rel="stylesheet" href="assets/style.css"><input><script src="assets/show.js"></script>')
        (source/'assets/style.css').write_text('body{color:rgb(12,34,56)}')
        (source/'assets/show.js').write_text("document.body.dataset.loaded='yes'")
        (source/'assets/logo.svg').write_text('<svg xmlns="http://www.w3.org/2000/svg"></svg>')
        db=sqlite3.connect(state/'library.sqlite3')
        db.execute('CREATE TABLE records(space TEXT,k TEXT,rev INTEGER,body BLOB,PRIMARY KEY(space,k))')
        value=dict(kind='artifact',title='Исходник',package=dict(screens=[dict(file='old.html',id='old')],files={'old.html':'<p>2024</p>'}))
        db.execute("INSERT INTO records VALUES('items','old',7,?)",(json.dumps(value).encode(),))
        db.commit()
        env=dict(os.environ,ATLAS_TESTING='1',ATLAS_STATE_DIR=str(state),HOME=work,CFFIXED_USER_HOME=work)
        if update:
            # The isolated update fixture intentionally contains only the Rust binary.
            subprocess.run([contents/'MacOS/atlas-host','preflight',state/'library.sqlite3'],check=True,env=env)
            from publish import write_release
            write_release(candidate,state/'Release',catalog_key,plugin_key)
        subprocess.run([binary,state,bin_dir,*(["--update"] if update else [])],env=env,check=True,timeout=100)
        copy=state/'Upgrade-0.5.0/library.sqlite3'
        assert copy.is_file()
        with closing(sqlite3.connect(copy.as_uri()+'?mode=ro',uri=True)) as saved:
            assert saved.execute("SELECT k,rev FROM records WHERE space='items'").fetchall()==[('old',7)]
        for f in source.rglob('*'):
            if f.is_file():assert f.read_bytes()==(state/'Export'/f.relative_to(source)).read_bytes()
        rows=[json.loads(r[0]) for r in db.execute("SELECT body FROM records WHERE space='items'")]
        expected=['artifact','artifact']
        if (bin_dir.parent/'Resources/atlas.canvas.atlasplugin').is_file():expected.append('board')
        assert sorted(row['kind'] for row in rows)==expected
        db.close()

probe(contents/'MacOS')
if '--update' in sys.argv:
    from nacl.signing import SigningKey
    publisher=root.parent/'atlas-catalog'
    sys.path.insert(0,str(publisher))
    from publish import fixture_cards,build
    catalog_key,plugin_key=SigningKey.generate(),SigningKey.generate()
    target=out/'update-target'
    env=dict(os.environ,CARGO_TARGET_DIR=str(target),ATLAS_ARTIFACTS_HASH=hashlib.sha256(package.read_bytes()).hexdigest(),
             ATLAS_CATALOG_PUBLIC_KEY=bytes(catalog_key.verify_key).hex(),ATLAS_PLUGIN_PUBLIC_KEY=bytes(plugin_key.verify_key).hex())
    subprocess.run(['cargo','build','--release','--offline','--locked','--manifest-path',root/'core/Cargo.toml'],env=env,check=True,timeout=240)
    fixture=out/'test-app'
    (fixture/'Resources').mkdir(exist_ok=True,parents=True)
    (fixture/'MacOS').mkdir(exist_ok=True)
    shutil.copy2(target/'release/atlas-core',fixture/'MacOS/atlas-core')
    shutil.copy2(package,fixture/'Resources'/package.name)
    release=json.loads(package.read_bytes())
    version,patch=release['manifest']['version'].rsplit('.',1)
    release['manifest']['version']=version+'.'+str(int(patch)+1)
    release['js']+="\n;document.body.dataset.release='updated'"
    sample=out/package.name
    sample.write_text(json.dumps(release))
    candidate=build(fixture_cards(publisher/'fixtures/project.json'),[sample],1)
    probe(fixture/'MacOS',True)
