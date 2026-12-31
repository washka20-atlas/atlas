"""Exercise the minimal macOS distribution using only local archives and an isolated profile."""
import argparse
from contextlib import closing
from hashlib import sha256
from importlib import import_module
import json
import os
from pathlib import Path
import plistlib
import runpy
import shutil
import sqlite3
import subprocess
import tarfile
import tempfile

smoke = import_module('services-smoke')
require = smoke.require
tree = runpy.run_path(str(smoke.ROOT / 'macOS/components.py'))['tree']
BOARD = 'minimal-install'
HTML = '<p>Сохранить после удаления плагинов</p>'
ITEM = dict(id=BOARD, title='Черновик', kind='board', count=1, time=1,
            package=dict(schema=1, key=BOARD, name='Черновик', files={'a.html': HTML},
                         screens=[dict(id='a', file='a.html', title='Экран')]))


def core(profile, *args, denied=False):
    child = subprocess.run([profile.core, profile.database, *args], env=profile.env, cwd=profile.scratch,
                           stdin=subprocess.DEVNULL, capture_output=True, timeout=90)
    if denied:
        require(child.returncode > 0 and not child.stdout, f'Expected refusal: {args}')
    else:
        require(child.returncode == 0, f'{args}: {child.stderr.decode(errors="replace")}')
    return child.stdout


def deny_host(profile, root):
    core(profile, 'legacy-host', '--root', root, '--state', profile.state, '--port', '0', denied=True)


def check_bundle(profile, app):
    subprocess.run(['/usr/bin/codesign', '--verify', '--deep', '--strict', app], check=True,
                   cwd=profile.scratch, env=profile.env, timeout=45)
    contents = app / 'Contents'
    require({p.name for p in (contents / 'MacOS').iterdir()} == {'Atlas', 'atlas-core'},
            'Unexpected binaries in the minimal app')
    require({p.name for p in (contents / 'Frameworks').iterdir()} == {'Sparkle.framework'},
            'Unexpected embedded frameworks')
    forbidden = {'ROOT', 'Python', 'Python.framework', '_internal', 'AtlasPluginDevelopment',
                 'atlas-host', 'atlas-internet', 'atlas-sync'}
    for path in contents.rglob('*'):
        require(path.name not in forbidden and not path.name.endswith(('.atlasplugin', '.atlasplugin.sig', '.tar.gz')),
                f'Optional payload in app: {path.relative_to(app)}')
    for path in (contents / 'Resources').rglob('*'):
        require(path.suffix not in {'.html', '.js', '.py', '.pyc', '.so', '.zip'}, f'Workspace payload: {path.name}')
    version = plistlib.loads((contents / 'Info.plist').read_bytes())['CFBundleShortVersionString']
    home = os.fsencode(str(Path.home()) + '/')
    require(home not in (contents/'MacOS/atlas-core').read_bytes(), 'Local build path in core')
    manifest = json.loads((contents / 'Resources/Components.json').read_bytes())
    require(set(manifest) == {'desktop', 'team'}, 'Incomplete component manifest')
    for kind, entry in manifest.items():
        name = entry['file']
        require(name in {f'Atlas-{kind}-{version}-macOS-{arch}.tar.gz' for arch in ('arm64', 'x86_64')},
                f'Unexpected archive name: {name}')
        path = app.parent / name
        require(not path.is_symlink() and path.is_file() and path.stat().st_size == entry['size']
                and sha256(path.read_bytes()).hexdigest() == entry['sha256'], f'Bad archive: {name}')
        with tarfile.open(path, 'r:gz') as archive:
            for entry in archive:
                require(not any((entry.uid,entry.gid,entry.uname,entry.gname)), 'Local archive owner')
                if entry.isfile():
                    require(home not in archive.extractfile(entry).read(), 'Local build path in component')
    return manifest


def empty(profile):
    catalog = profile.plugins('catalog')
    require(not catalog['sandbox'] and not catalog['plugins'] and not catalog['errors']
            and not catalog['feed']['rollback'] and not catalog['retained'], 'Unexpected registry entries')
    runtime = profile.plugins('runtime')
    handlers = set(smoke.PANELS)
    if 'sections' in runtime['handlers']:
        handlers.update({'sections','projects','inbox','screens','boards'})
    require(runtime == dict(handlers=dict.fromkeys(handlers, False),
            services=dict.fromkeys(smoke.SERVICES, False)), 'Unexpected active plugin')
    require(json.loads(core(profile, 'components', 'status')) == [], 'Components are still installed')


def install(profile, app, manifest, kind):
    entry = manifest[kind]
    core(profile, 'components', 'install', kind, app.parent / entry['file'])
    path = Path(os.fsdecode(core(profile, 'components', 'path', kind)).strip())
    require(path == profile.state / 'Components' / (kind + '-' + entry['sha256'])
            and tree(path) == entry['tree'], f'Unexpected {kind} installation')
    if kind == 'desktop':
        # Profile.host reads ROOT from the component and still runs the signed app's core.
        profile.contents = path
    return path


def check_components(profile, app, manifest):
    archive = app.parent / manifest['desktop']['file']
    old = profile.state / 'Components' / ('desktop-' + 'f'*64)
    old.parent.mkdir(mode=0o700,exist_ok=True)
    old.mkdir()
    (old/'previous').write_bytes(b'old working version')
    core(profile,'components','prune','desktop')
    require((old/'previous').is_file(), 'Offline upgrade removed the working component')
    bad = profile.scratch / 'changed.tar.gz'
    shutil.copyfile(archive, bad)
    with bad.open('r+b') as out:
        # Change only the gzip timestamp, leaving a usable archive with the wrong digest.
        out.seek(4)
        stamp = out.read(1)[0]
        out.seek(4)
        out.write(bytes([stamp ^ 1]))
    link = profile.scratch / 'linked.tar.gz'
    link.symlink_to(archive)
    for source in (bad, link):
        core(profile, 'components', 'install', 'desktop', source, denied=True)
    empty(profile)
    desktop = install(profile, app, manifest, 'desktop')
    core(profile,'components','prune','desktop')
    require((old/'previous').read_bytes()==b'old working version', 'Upgrade lost its rollback component')
    team = install(profile, app, manifest, 'team')
    require(all(os.access(team / file, os.X_OK) for file in ('atlas-sync', 'atlas-internet')), 'Missing team tools')
    require(json.loads(core(profile, 'components', 'status')) == ['desktop', 'team'], 'Wrong installation set')
    deny_host(profile, desktop / 'Resources/ROOT')
    require(not profile.database.exists() and not (profile.state / 'Local').exists(),
            'Host initialized a workspace without consent')
    print('PASS minimal app, empty profile, archive verification, installed desktop and team, startup gate')


def upgrade(profile):
    # Recreate 0.5.0 registry rows without touching the old app or a user profile.
    bundles = list((smoke.ROOT / 'macOS/BundledPlugins').glob('*.atlasplugin'))
    require(len(bundles) == 12, 'Missing 0.5.0 fixtures')
    with closing(sqlite3.connect(profile.state / 'Plugins.sqlite3')) as db, db:
        db.execute('UPDATE release_state SET seeded=1')
        for file in bundles:
            data = file.read_bytes()
            db.execute('INSERT INTO builtins VALUES(?,?)', (file.stem, sha256(data).hexdigest()))
            if file.stem != 'atlas.team':
                db.execute("INSERT INTO packages VALUES(?,?,x'',?)",
                           (file.stem, data, file.stem not in ('atlas.canvas', 'atlas.tasks')))
    catalog = profile.plugins('catalog')
    sections = {'atlas.projects','atlas.inbox','atlas.screens','atlas.boards'}
    require(not catalog['errors'] and {p['manifest']['id'] for p in catalog['plugins'] if p['installed']}
            == ({p.stem for p in bundles} - {'atlas.team'}) | sections, 'Legacy installation choices changed')
    require(profile.plugins('handlers') == dict(canvas=False, artifacts=True, library=True,
            sections=True,projects=True,inbox=True,screens=True,boards=True),
            'Handler state changed during upgrade')
    profile.plugins('disable',id='atlas.inbox')
    profile.plugins('remove',id='atlas.boards')
    profile.plugins('disable',id='atlas.library')
    flags=profile.plugins('handlers')
    require(flags['sections'] and flags['projects'] and flags['screens'] and
            not (flags['inbox'] or flags['library'] or flags['boards']), 'Section dependencies leaked')
    profile.enable(['library'])
    require(not profile.plugins('handlers')['inbox'] and not profile.plugins('handlers')['boards'],
            'Re-enabling Library reinstated removed sections')
    require(profile.plugins('services') == {s: s not in ('tasks', 'team') for s in smoke.SERVICES},
            'Service state changed during upgrade')


def reject_changes(profile, app, manifest):
    root = profile.contents / 'Resources/ROOT'
    deny_host(profile, profile.scratch)
    page = root / 'library.html'
    original = page.read_bytes()
    page.write_bytes(original + b' ')
    core(profile, 'components', 'path', 'desktop', denied=True)
    require(json.loads(core(profile, 'components', 'status')) == ['team'], 'Modified tree accepted')
    deny_host(profile, root)
    other = profile.scratch / 'outside.html'
    other.write_bytes(original)
    page.unlink()
    page.symlink_to(other)
    deny_host(profile, root)
    install(profile, app, manifest, 'desktop')
    require(other.read_bytes() == original and not page.is_symlink(), 'Repair followed an external link')
    core(profile, 'components', 'prune', 'desktop')
    require(json.loads(core(profile, 'components', 'status')) == ['desktop'], 'Team was not removed')
    print('PASS 0.5.0 registry, rejected foreign ROOT and modified trees, repaired desktop, pruned team')


def fetch_local(profile, packages, names, enable=()):
    stage = profile.state / 'PluginDownloads'
    stage.mkdir(exist_ok=True)
    for name in ('index.json', 'index.json.sig'):
        shutil.copyfile(packages / name, stage / name)
    profile.plugins('refreshIndex')
    offers = profile.plugins('catalog')['feed']['releases']
    approved = {r['release']['manifest']['id']: r['release']['sha256']
                for r in offers if r['compatible'] and r['release']['manifest']['id'] in names}
    require(set(approved) == set(names), 'Missing compatible signed release')
    for name, digest in approved.items():
        for suffix in ('.atlasplugin', '.atlasplugin.sig'):
            shutil.copyfile(packages / (digest + suffix), stage / (digest + suffix))
        require(profile.plugins('checkPackage', hash=digest)['manifest']['id'] == name, 'Wrong package')
    profile.plugins('update', approved=approved, enable=list(enable))
    require(not list(stage.glob('*.atlasplugin*')), 'Staging files remained after installation')
    return approved


def check_library(profile, origin, flags):
    runtime = smoke.api(origin, '/api/services', {})
    require(runtime == profile.plugins('runtime') and runtime['services'] == flags, 'Host and registry diverged')
    page = smoke.api(origin, '/index.html?library')
    require(b'id="runtime"' in page and b'/ui/library-host.js' in page, 'Library returned a fallback page')
    require(smoke.api(origin, '/api/items?id=' + BOARD)['value'] == ITEM, 'Saved document changed')
    smoke.api(origin, '/api/backups', status=200 if flags['backups'] else 403)


def remove_all(profile):
    profile.plugins('removeAll', confirm='all', erase=True)
    deny_host(profile, profile.contents / 'Resources/ROOT')
    core(profile, 'components', 'prune')
    empty(profile)
    require(not any((profile.state / 'Components').iterdir()), 'Component files remain after removal')
    docs = [json.loads(line) for line in core(profile, 'list').splitlines()]
    doc = next(d for d in docs if d['id'] == BOARD)
    require(core(profile, 'screen', BOARD, str(doc['revision']), 'a') == HTML.encode(), 'Lost document bytes')


def check(app, packages):
    with tempfile.TemporaryDirectory(prefix='atlas-minimal-') as scratch:
        profile = smoke.Profile(app / 'Contents', Path(scratch).resolve())
        manifest = check_bundle(profile, app)
        empty(profile)
        check_components(profile, app, manifest)
        upgrade(profile)
        reject_changes(profile, app, manifest)
        flags = {s: s not in ('tasks', 'team') for s in smoke.SERVICES}
        with profile.host(flags) as origin:
            smoke.api(origin, '/api/items?id=' + BOARD, dict(rev=0, value=ITEM))
            check_library(profile, origin, flags)
            profile.enable(['tasks'])
            flags['tasks'] = True
            check_library(profile, origin, flags)
        with profile.host(flags) as origin:
            check_library(profile, origin, flags)
        if packages:
            before = profile.plugins('artifactPanel')['hash']
            updated = fetch_local(profile, packages, ['atlas.artifacts'])
            require(profile.plugins('artifactPanel')['hash'] == updated['atlas.artifacts'], 'Update not active')
            profile.plugins('rollback', id='atlas.artifacts')
            require(profile.plugins('artifactPanel')['hash'] == before, 'Legacy rollback failed')
        remove_all(profile)
        print('PASS verified ROOT, live service activation, library restart and intact screen after full removal')
        if packages:
            fetch_local(profile, packages, ['atlas.selection'], ['atlas.selection'])
            install(profile, app, manifest, 'desktop')
            deny_host(profile, profile.contents / 'Resources/ROOT')
            profile.plugins('remove', id='atlas.selection')
            approved = fetch_local(profile, packages, ['atlas.library'], ['atlas.library'])
            panel = profile.plugins('libraryPanel')
            require(panel['hash'] == approved['atlas.library'] and panel['js'], 'Library code was not loaded')
            flags = dict.fromkeys(smoke.SERVICES, False)
            with profile.host(flags) as origin:
                check_library(profile, origin, flags)
                fetch_local(profile, packages, ['atlas.tasks', 'atlas.canvas'], ['atlas.tasks'])
                flags['tasks'] = True
                check_library(profile, origin, flags)
                require(not profile.plugins('handlers')['canvas'], 'Unapproved Canvas was enabled')
            remove_all(profile)
            print('PASS signed packages, rollback, Library-only reinstall, retained document and second removal')


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('app', type=Path)
    parser.add_argument('--packages', type=Path, help='Local directory containing a signed release index and packages')
    options = parser.parse_args()
    check(options.app.resolve(strict=True), options.packages.resolve(strict=True) if options.packages else None)
