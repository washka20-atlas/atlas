"""Signed release feeds against a temporary core and disposable profiles, without a network."""
import hashlib
from contextlib import closing
import io
import json
import os
from pathlib import Path
import shutil
import sqlite3
import subprocess
import sys
import tarfile
import tempfile
import time
import unittest

try:
    from nacl.signing import SigningKey
except ImportError:
    SigningKey = None

ROOT = Path(__file__).resolve().parents[1]
ART = 'atlas.artifacts'
CANVAS = 'atlas.canvas'
LIBRARY = 'atlas.library'
SECOND = 'atlas.selection'
SERVICES = ('discussions', 'tasks', 'assistants', 'backups', 'notifications',
            'tools', 'lessons', 'diagnostics', 'team')


def package(name, version, js=None, css='', **changes):
    key = name.removeprefix('atlas.')
    if key in SERVICES:
        panel, permission = 'service', key + '.use'
        commands = []
    else:
        panel, permission = {ART:('document','document.read'), CANVAS:('canvas','canvas.control'),
                             LIBRARY:('library','library.read'), SECOND:('selection','selection.read')}[name]
        commands = [dict(id=name + '.open', title='Open')]
    if js is None:
        js = '' if key in SERVICES else 'void 0'
    manifest = dict(id=name, name=name, api=1, dataVersion=1, version=version, dependencies=[],
                    panel=panel, commands=commands,
                    permissions=[permission])
    manifest.update(changes)
    return json.dumps(dict(manifest=manifest, js=js, css=css)).encode()


@unittest.skipUnless(sys.platform == 'darwin' and shutil.which('cargo') and SigningKey,
                     'Requires macOS, Cargo and PyNaCl')
class PluginUpdates(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        target = tempfile.TemporaryDirectory()
        cls.addClassCleanup(target.cleanup)
        cls.publisher = SigningKey.generate()
        cls.catalog = SigningKey.generate()
        cls.target = Path(target.name)
        cls.minimal = cls.build(cls.target / 'minimal')
        names = [ART, CANVAS, LIBRARY] + ['atlas.' + key for key in SERVICES]
        cls.binary = cls.build(cls.target / 'fixture', {n: package(n, '0.1.0') for n in names})

    @classmethod
    def build(cls, destination, bundles=None, core=ROOT / 'core'):
        env = {k: v for k, v in os.environ.items() if not (k.startswith('ATLAS_') and k.endswith('_HASH'))}
        env.update(CARGO_TARGET_DIR=str(cls.target),
                   ATLAS_CATALOG_PUBLIC_KEY=bytes(cls.catalog.verify_key).hex(),
                   ATLAS_PLUGIN_PUBLIC_KEY=bytes(cls.publisher.verify_key).hex())
        for name, data in (bundles or {}).items():
            env['ATLAS_' + name.removeprefix('atlas.').upper() + '_HASH'] = hashlib.sha256(data).hexdigest()
        subprocess.run(['cargo', 'build', '--offline', '--locked', '--quiet',
                        '--manifest-path', core / 'Cargo.toml'], check=True, timeout=240, env=env)
        destination.mkdir(exist_ok=True)
        return Path(shutil.copy2(cls.target / 'debug/atlas-core', destination))

    def setUp(self):
        profile = tempfile.TemporaryDirectory()
        self.addCleanup(profile.cleanup)
        self.root = Path(profile.name)
        self.stage = self.root / 'PluginDownloads'
        self.stage.mkdir()
        self.sequence = 0

    def call(self, action, *, deny=False, **args):
        process = subprocess.run([self.binary, self.root / 'library.sqlite3', 'plugins'],
                                 input=json.dumps(dict(action=action, **args)), text=True,
                                 timeout=15, capture_output=True)
        if deny:
            self.assertNotEqual(process.returncode, 0, action)
            self.assertEqual(process.stdout, '')
            self.assertIn('Error:', process.stderr)
            return
        self.assertEqual(process.returncode, 0, process.stderr)
        return json.loads(process.stdout)

    def release(self, version, name=ART, channel='stable', **changes):
        data = package(name, version, **changes)
        manifest = json.loads(data)['manifest']
        digest = hashlib.sha256(data).hexdigest()
        (self.stage / (digest + '.atlasplugin')).write_bytes(data)
        (self.stage / (digest + '.atlasplugin.sig')).write_bytes(self.publisher.sign(data).signature)
        return dict(manifest=manifest, sha256=digest, channel=channel, size=len(data), minApp='0.5.0')

    def index(self, *releases, revoked=(), deny=False, **changes):
        self.sequence += 1
        index = dict(schema=1, sequence=self.sequence, expires=int(time.time()) + 3600,
                     packages=releases, revoked=revoked)
        index.update(changes)
        data = json.dumps(index).encode()
        (self.stage / 'index.json').write_bytes(data)
        (self.stage / 'index.json.sig').write_bytes(self.catalog.sign(data).signature)
        return self.call('refreshIndex', deny=deny)

    def update(self, *releases, deny=False, **options):
        approved = {r['manifest']['id']: r['sha256'] for r in releases}
        self.call('update', approved=approved, deny=deny, **options)

    def installed(self, release, enabled=False):
        items = self.call('catalog')['plugins']
        self.assertEqual(len(items), 1)
        self.assertTrue(items[0]['installed'])
        self.assertEqual(items[0]['hash'], release['sha256'])
        self.assertEqual(items[0]['enabled'], enabled)

    def test_minimal_registry_requires_explicit_install_and_enable(self):
        self.binary = self.minimal
        self.assertEqual(self.call('catalog')['plugins'], [])
        self.assertFalse(any(self.call('services').values()))
        self.assertFalse(any(self.call('handlers').values()))
        self.call('plan', ids=[ART], deny=True)
        first = self.release('1.0.0')
        service = self.release('1.0.0', 'atlas.tasks')
        self.index(first, service)
        self.call('checkPackage', hash=first['sha256'])
        self.update(first, enable=[ART, 'atlas.tasks'], deny=True)
        self.update(first, service, enable=[ART, ART], deny=True)
        self.update(first, service, enable=[CANVAS], deny=True)
        self.assertEqual(self.call('catalog')['plugins'], [])
        self.update(first, service, enable=[ART])
        self.assertTrue(self.call('handlers')['artifacts'])
        self.assertFalse(self.call('services')['tasks'])
        self.assertEqual(list(self.stage.glob('*.atlasplugin*')), [])
        self.call('rememberArtifact', document='keep-until-confirmed')
        self.call('disable', id=ART)
        second = self.release('1.0.1')
        patch = self.release('1.0.1', 'atlas.tasks')
        self.index(second, patch)
        self.update(second, patch, enable=['atlas.tasks'])
        self.assertFalse(self.call('handlers')['artifacts'])
        self.assertTrue(self.call('services')['tasks'])
        self.call('removeAll', confirm='wrong', erase=True, deny=True)
        self.call('removeAll', confirm='all', deny=True)
        self.assertTrue(self.call('services')['tasks'])
        self.call('removeAll', confirm='all', erase=False)
        self.assertFalse(any(self.call('services').values()))
        self.assertEqual(self.call('catalog')['feed']['rollback'], [])
        self.assertEqual(self.call('catalog')['plugins'], [])
        self.assertEqual(self.call('catalog')['retained'], [ART])
        self.assertEqual(len(self.call('catalog')['feed']['releases']), 2)
        self.call('rollback', id=ART, deny=True)
        self.call('enable', ids=[ART], approved={ART: second['sha256']}, deny=True)
        self.update(second, deny=True)
        self.update(self.release('1.0.1'))
        self.installed(second)
        self.call('removeAll', confirm='all', erase=True)
        self.assertEqual(self.call('catalog')['retained'], [])
        self.assertNotIn(b'keep-until-confirmed', (self.root / 'Plugins.sqlite3').read_bytes())

    def test_upgrade_v050_preserves_registry_and_never_reimports_unsigned_packages(self):
        old = self.root / 'v050'
        archive = subprocess.check_output(['git', 'archive', 'v0.5.0', 'core', 'macOS/BundledPlugins'], cwd=ROOT)
        with tarfile.open(fileobj=io.BytesIO(archive)) as files:
            files.extractall(old, filter='data')
        resources = old / 'Resources'
        (old / 'macOS/BundledPlugins').rename(resources)
        bundles = {p.stem: p.read_bytes() for p in resources.glob('*.atlasplugin')}
        self.assertEqual(len(bundles), 12)
        legacy = self.build(old / 'MacOS', bundles, old / 'core')
        self.binary = legacy
        initial = self.call('catalog')['plugins']
        self.assertEqual(len(initial), 12)
        self.binary = self.minimal
        self.assertEqual(self.call('catalog')['plugins'], initial)
        self.binary = legacy
        self.call('disable', id='atlas.team')
        self.call('disable', id=CANVAS)
        self.call('remove', id='atlas.backups')
        self.call('remove', id=LIBRARY)
        patch = self.release('0.1.1')
        self.index(patch)
        self.update(patch)
        before = self.call('runtime')
        self.binary = self.minimal
        self.assertEqual(self.call('runtime'), before)
        self.assertEqual(self.call('artifactPanel')['hash'], patch['sha256'])
        items = self.call('catalog')
        self.assertEqual(items['errors'], [])
        self.assertEqual(items['feed']['rollback'], [ART])
        self.assertEqual({p['manifest']['id'] for p in items['plugins']}, set(bundles) - {LIBRARY, 'atlas.backups'})
        self.call('rollback', id=ART)
        self.assertEqual(self.call('artifactPanel')['hash'], hashlib.sha256(bundles[ART]).hexdigest())
        local = self.root / 'PluginCatalog'
        local.mkdir()
        (local / 'local.atlasplugin').write_bytes(bundles[LIBRARY])
        self.call('plan', ids=[LIBRARY], deny=True)
        self.call('remove', id=ART)
        self.assertFalse(list(self.stage.glob('*.atlasplugin*')))
        self.call('rollback', id=ART, deny=True)
        self.call('artifactPanel', deny=True)
        self.assertFalse(self.call('handlers')['artifacts'])
        self.assertTrue((local / 'local.atlasplugin').exists())
        changed = bundles['atlas.tasks'] + b' '
        with closing(sqlite3.connect(self.root / 'Plugins.sqlite3')) as db, db:
            db.execute("UPDATE packages SET package=? WHERE id='atlas.tasks'", (changed,))
            db.execute("UPDATE builtins SET hash=? WHERE id='atlas.tasks'", (hashlib.sha256(changed).hexdigest(),))
        self.assertFalse(self.call('services')['tasks'])
        self.assertEqual(self.index(revoked=[hashlib.sha256(bundles['atlas.tools']).hexdigest()]), ['atlas.tools'])
        self.assertFalse(self.call('services')['tools'])
        self.call('removeAll', confirm='all', erase=True)
        self.assertEqual(self.call('catalog')['plugins'], [])
        self.assertFalse(any(self.call('services').values()))
        self.assertFalse(any(self.call('handlers').values()))
        self.binary = legacy
        self.assertFalse(any(p['installed'] for p in self.call('catalog')['plugins']))

    def test_remove_purges_only_owned_downloads_backups_and_confirmed_state(self):
        self.binary = self.minimal
        docs = self.root / 'library.sqlite3'
        docs.write_bytes(b'leave documents untouched')
        first, second = self.release('1.0.0', js='UNIQUE_OLD_CODE'), self.release('1.0.1', js='UNIQUE_NEW_CODE')
        self.index(first)
        self.update(first, enable=[ART])
        self.call('rememberArtifact', document='keep-or-erase')
        self.index(second)
        self.update(second)
        self.release('1.0.0', js='UNIQUE_OLD_CODE')
        (self.stage / (first['sha256'] + '.atlasplugin')).unlink()
        (self.stage / (second['sha256'] + '.atlasplugin')).write_bytes(b'partial')
        older = self.release('0.9.9')
        other = self.release('1.0.0', CANVAS)
        original = self.stage / 'personal.atlasplugin'
        original.write_bytes(package(ART, '0.9.9'))
        link = self.stage / ('0' * 64 + '.atlasplugin')
        link.symlink_to(docs)
        self.call('remove', id=ART, erase=True, deny=True)
        self.call('remove', id=ART, erase=True, confirm=CANVAS, deny=True)
        self.assertEqual(self.call('artifactPanel')['last'], 'keep-or-erase')
        self.assertEqual(self.call('catalog')['feed']['rollback'], [ART])
        self.call('remove', id=ART)
        cat = self.call('catalog')
        self.assertEqual(cat['retained'], [ART])
        self.assertEqual(cat['feed']['rollback'], [])
        self.assertFalse((self.stage / (first['sha256'] + '.atlasplugin.sig')).exists())
        self.assertFalse((self.stage / (second['sha256'] + '.atlasplugin')).exists())
        for suffix in ('.atlasplugin', '.atlasplugin.sig'):
            self.assertFalse((self.stage / (older['sha256'] + suffix)).exists())
            self.assertTrue((self.stage / (other['sha256'] + suffix)).exists())
        registry = self.root / 'Plugins.sqlite3'
        for code in (b'UNIQUE_OLD_CODE', b'UNIQUE_NEW_CODE'):
            self.assertNotIn(code, registry.read_bytes())
        self.update(self.release('1.0.1', js='UNIQUE_NEW_CODE'), enable=[ART])
        self.assertEqual(self.call('artifactPanel')['last'], 'keep-or-erase')
        self.call('remove', id=ART, erase=True, confirm=ART)
        self.assertEqual(self.call('catalog')['retained'], [])
        self.assertNotIn(b'keep-or-erase', registry.read_bytes())
        self.assertEqual(docs.read_bytes(), b'leave documents untouched')
        self.assertTrue(link.is_symlink())
        self.assertTrue(original.exists())

    def test_interrupted_download_cleanup_stays_in_staging(self):
        self.binary = self.minimal
        sha = '1' * 64
        packet = self.stage / (sha + '.atlasplugin')
        packet.write_bytes(b'')
        self.call('discardDownloads', hashes=[sha, '../bad'], deny=True)
        self.assertTrue(packet.exists())
        self.call('discardDownloads', hashes=[sha])
        self.assertFalse(packet.exists())
        self.call('discardDownloads', hashes=[sha])
        outside = self.root / 'personal'
        self.stage.rename(outside)
        self.stage.symlink_to(outside, target_is_directory=True)
        packet.write_bytes(b'preserve this file')
        self.call('discardDownloads', hashes=[sha], deny=True)
        self.call('removeAll', confirm='all', erase=True)
        self.assertEqual(packet.read_bytes(), b'preserve this file')

    def test_remove_all_does_not_follow_registry_links_to_user_database(self):
        self.binary = self.minimal
        docs = self.root / 'library.sqlite3'
        with closing(sqlite3.connect(docs)) as db, db:
            db.execute('CREATE TABLE documents(title TEXT)')
        original = docs.read_bytes()
        registry = self.root / 'Plugins.sqlite3'
        for link in (os.link, os.symlink):
            link(docs, registry)
            self.call('removeAll', confirm='all', erase=True, deny=True)
            self.assertEqual(docs.read_bytes(), original)
            registry.unlink()

    def test_service_lifecycle_keeps_independent_choices_and_handler_contract(self):
        resources = self.root / 'Resources'
        resources.mkdir()
        (self.root / 'MacOS').mkdir()
        self.binary = Path(shutil.copy2(self.binary, self.root / 'MacOS'))
        self.assertEqual(self.call('services'), dict.fromkeys(SERVICES, False))
        for key in SERVICES:
            name = 'atlas.' + key
            (resources / (name + '.atlasplugin')).write_bytes(package(name, '0.1.0'))
        active = dict.fromkeys(SERVICES, True)
        self.assertEqual(self.call('services'), active)
        self.assertEqual(self.call('handlers'), dict(canvas=False, artifacts=False, library=False))
        self.call('disable', id='atlas.tasks')
        self.call('remove', id='atlas.team')
        self.assertEqual(self.call('services'), dict(active, tasks=False, team=False))
        self.assertEqual(self.call('runtime'), {
            'services':dict(active, tasks=False, team=False),
            'handlers':dict(canvas=False,library=False,artifacts=False),
        })
        plans = self.call('plan', ids=['atlas.team'])
        self.assertFalse(plans[0]['installed'])
        self.call('enable', ids=['atlas.team'], approved={'atlas.team':plans[0]['hash']})
        self.assertEqual(self.call('services'), dict(active, tasks=False))
        upgrade = self.release('0.2.0', 'atlas.tasks')
        self.index(upgrade)
        self.update(upgrade)
        self.assertEqual(self.call('services'), dict(active, tasks=False))
        self.call('enable', ids=['atlas.tasks'], approved={'atlas.tasks':upgrade['sha256']})
        self.assertEqual(self.call('services'), active)
        self.call('rollback', id='atlas.tasks')
        self.assertEqual(self.call('services'), active)
        self.update(self.release('0.2.0', 'atlas.tasks'))
        self.assertEqual(self.index(revoked=[upgrade['sha256']]), ['atlas.tasks'])
        self.assertEqual(self.call('services'), active)
        self.index(revoked=[plans[0]['hash']])
        self.assertEqual(self.call('services'), dict(active, team=False))
        self.call('disableAll')
        self.assertEqual(self.call('services'), dict.fromkeys(SERVICES, False))

    def test_service_rejects_code_unverified_packages_and_escalation(self):
        for changes in (dict(js='void 0'), dict(css='body{}'), dict(permissions=['team.use']),
                        dict(panel='selection', permissions=['selection.read'], js='void 0'),
                        dict(dependencies=['atlas.team']),
                        dict(commands=[dict(id='atlas.tasks.open', title='Open')])):
            release = self.release('1.0.0', 'atlas.tasks', **changes)
            self.index(release)
            self.call('checkPackage', hash=release['sha256'], deny=True)
            self.update(release, deny=True)
        candidate = self.release('0.2.0', 'atlas.tasks')
        fake = self.release('0.1.0', SECOND, dependencies=['atlas.tasks'])
        self.index(candidate, fake)
        self.update(fake, deny=True)
        self.update(candidate)
        self.assertFalse(self.call('services')['tasks'])
        self.call('enable', ids=['atlas.tasks'], approved={'atlas.tasks':candidate['sha256']})
        self.assertTrue(self.call('services')['tasks'])
        with closing(sqlite3.connect(self.root / 'Plugins.sqlite3')) as db, db:
            db.execute("UPDATE packages SET signature=x'' WHERE id='atlas.tasks'")
        self.assertEqual(self.call('services'), dict.fromkeys(SERVICES, False))

    def test_signed_upgrade_disabled_retry_and_rollback(self):
        initial, second = self.release('1.0.0'), self.release('1.0.1')
        self.index(initial)
        self.assertEqual(self.call('checkPackage', hash=initial['sha256'])['manifest'], initial['manifest'])
        self.update(initial)
        self.installed(initial)
        self.call('enable', ids=[ART], approved={ART: initial['sha256']})
        self.assertEqual(self.call('artifactPanel')['hash'], initial['sha256'])
        self.call('disable', id=ART)
        self.index(second)
        self.update(second)
        self.installed(second)
        self.call('artifactPanel', deny=True)
        self.update(second, deny=True)
        self.assertEqual(self.call('catalog')['feed']['rollback'], [ART])
        self.call('rollback', id=ART)
        self.installed(initial)
        self.assertEqual(self.call('catalog')['feed']['rollback'], [])

    def test_batch_failure_rolls_back_first_package_and_its_backup(self):
        initial = self.release('1.0.0')
        self.index(initial)
        self.update(initial)
        second, other = self.release('1.1.0'), self.release('1.0.0', SECOND)
        self.index(second, other)
        self.call('checkPackage', hash=second['sha256'])
        self.call('checkPackage', hash=other['sha256'])
        (self.stage / (other['sha256'] + '.atlasplugin.sig')).write_bytes(bytes(64))
        self.update(second, other, deny=True)
        self.installed(initial)
        self.assertEqual(self.call('catalog')['feed']['rollback'], [])

    def test_revocation_is_durable_and_restores_safe_version(self):
        initial, second = self.release('1.0.0'), self.release('1.0.1')
        self.index(initial)
        self.update(initial)
        self.index(second)
        self.update(second)
        self.assertEqual(self.index(second, revoked=[second['sha256']]), [ART])
        self.installed(initial)
        self.index(second)
        self.update(second, deny=True)
        self.assertEqual(self.index(revoked=[initial['sha256']]), [ART])
        self.assertEqual(self.call('catalog')['plugins'], [])

    def test_index_signature_expiry_and_monotonic_sequence(self):
        release = self.release('1.0.0')
        self.index(release)
        index = self.stage / 'index.json'
        index.write_bytes(index.read_bytes() + b' ')
        self.call('refreshIndex', deny=True)
        self.index(release, expires=1, deny=True)
        self.index(release, sequence=1, expires=int(time.time()) + 7200, deny=True)
        self.index(release, sequence=4)
        self.index(release, sequence=3, deny=True)
        self.assertEqual(self.call('catalog')['feed']['releases'][0]['release'], release)

    def test_signed_size_and_compatibility_and_package_substitution(self):
        release = self.release('1.0.0')
        key = release['sha256']
        for changed in [dict(size=release['size'] + 1), dict(minApp='90.0.0'),
                        dict(manifest=dict(release['manifest'], api=9))]:
            self.index(dict(release, **changed))
            self.call('checkPackage', hash=key, deny=True)
            self.update(release, deny=True)
        self.index(release)
        package = self.stage / (key + '.atlasplugin')
        modified = package.read_bytes().replace(b'void 0', b'void 1')
        package.write_bytes(modified)
        (self.stage / (key + '.atlasplugin.sig')).write_bytes(self.publisher.sign(modified).signature)
        self.call('checkPackage', hash=key, deny=True)
        self.update(release, deny=True)
        self.assertEqual(self.call('catalog')['plugins'], [])

    def test_beta_requires_explicit_opt_in(self):
        stable, beta = self.release('1.0.0'), self.release('1.2.0', channel='beta')
        self.index(stable, beta)
        self.assertEqual(self.call('catalog')['feed']['releases'][0]['release'], stable)
        self.update(beta, deny=True)
        self.call('channel', beta=True)
        self.assertEqual(self.call('catalog')['feed']['releases'][0]['release'], beta)
        self.update(beta)
        self.call('channel', beta=False)
        self.assertFalse(self.call('catalog')['feed']['beta'])
        self.installed(beta)
        self.update(stable, deny=True)

    def test_library_preset_is_atomic_and_keeps_viewers_installed(self):
        packages = [self.release('1.0.0',name) for name in (LIBRARY,CANVAS,ART)]
        self.index(*packages)
        self.update(*packages)
        viewers = {r['manifest']['id']:r['sha256'] for r in packages[1:]}
        self.call('enable',ids=list(viewers),approved=viewers)
        self.call('enable',ids=[LIBRARY],approved={},only=True,deny=True)
        self.call('enable',ids=[],approved={},only=True,deny=True)
        self.assertEqual(self.call('handlers'),dict(canvas=True,artifacts=True,library=False))
        self.call('enable',ids=[LIBRARY],approved={LIBRARY:packages[0]['sha256']},only=True)
        self.call('enable',ids=[LIBRARY],approved={},only=True)
        self.assertEqual(self.call('handlers'),dict(canvas=False,artifacts=False,library=True))
        installed = {p['manifest']['id']:p['hash'] for p in self.call('catalog')['plugins']
                     if p['installed'] and not p['enabled']}
        self.assertEqual(installed,viewers)

    def test_library_can_be_disabled_removed_and_updated_without_the_viewers(self):
        resources = self.root / 'Resources'
        resources.mkdir()
        (self.root / 'MacOS').mkdir()
        self.binary = Path(shutil.copy2(self.binary, self.root / 'MacOS'))
        self.assertEqual(self.call('handlers'), dict(canvas=False, artifacts=False, library=False))
        for name in (CANVAS, ART, LIBRARY):
            (resources / (name + '.atlasplugin')).write_bytes(package(name, '0.1.0'))
        self.assertEqual(self.call('handlers'), dict(canvas=True, artifacts=True, library=True))
        panel = self.call('libraryPanel')
        self.assertEqual(set(panel), {'hash', 'js', 'css'})
        active = dict(available=True, enabled=True, hash=panel['hash'])
        self.assertEqual(self.call('libraryStatus'),active)
        self.call('remove', id=LIBRARY)
        self.assertEqual(self.call('handlers'),dict(canvas=True, artifacts=True, library=False))
        self.assertEqual(self.call('libraryStatus'), dict(active, enabled=False))
        self.call('libraryPanel',deny=True)
        self.call('enable', ids=[LIBRARY], approved={LIBRARY:panel['hash']})
        self.call('disable', id=CANVAS)
        self.call('remove', id=ART)
        self.assertEqual(self.call('handlers'), dict(canvas=False, artifacts=False, library=True))
        self.assertEqual(self.call('libraryPanel'),panel)
        self.call('disable',id=LIBRARY)
        patch = self.release('0.1.1',LIBRARY)
        self.index(patch)
        self.update(patch)
        self.assertEqual(self.call('libraryStatus'),dict(active,enabled=False,hash=patch['sha256']))
        self.call('libraryPanel',deny=True)
        self.call('enable',ids=[LIBRARY],approved={LIBRARY:patch['sha256']})
        self.assertEqual(self.call('libraryPanel')['hash'],patch['sha256'])
        self.call('rollback',id=LIBRARY)
        self.assertEqual(self.call('libraryPanel'),panel)
        self.update(self.release('0.1.1', LIBRARY))
        self.assertEqual(self.index(revoked=[patch['sha256']]),[LIBRARY])
        self.assertEqual(self.call('libraryPanel'),panel)
        self.index(revoked=[panel['hash']])
        self.assertEqual(self.call('libraryStatus'),dict(available=False,enabled=False,hash=None))
        self.assertEqual(self.call('handlers'),dict(canvas=False, artifacts=False, library=False))
        self.call('libraryPanel',deny=True)

    def test_library_rights_and_handlers_fail_closed(self):
        for change in (dict(permissions=['library.read','document.read']),dict(panel='canvas'),
                       dict(dependencies=[CANVAS]),dict(commands=[dict(id='atlas.canvas.open',title='Open')])):
            release = self.release('1.0.0',LIBRARY,**change)
            self.index(release)
            self.update(release,deny=True)
        fake = self.release('1.0.0',SECOND,commands=[dict(id='atlas.library.open',title='Open')])
        self.index(fake)
        self.update(fake,deny=True)
        valid = [self.release('1.0.0',name) for name in (CANVAS,LIBRARY)]
        self.index(*valid)
        self.update(*valid)
        self.call('enable',ids=[LIBRARY,CANVAS],approved={r['manifest']['id']:r['sha256'] for r in valid})
        self.call('prepare',id=LIBRARY,document='local',screen='a',revision=1,
                  request='req',command='atlas.library.open',deny=True)
        with closing(sqlite3.connect(self.root / 'Plugins.sqlite3')) as db, db:
            db.execute("UPDATE packages SET signature=x'' WHERE id=?", (LIBRARY,))
        self.assertEqual(self.call('handlers'),dict(canvas=True,artifacts=False,library=False))
        self.call('libraryPanel',deny=True)
        self.assertEqual(self.call('canvasPanel')['hash'],valid[0]['sha256'])

    def test_canvas_and_artifacts_have_independent_lifecycles(self):
        resources = self.root / 'Resources'
        resources.mkdir()
        (self.root / 'MacOS').mkdir()
        self.binary = Path(shutil.copy2(self.binary, self.root / 'MacOS'))
        (resources / (ART + '.atlasplugin')).write_bytes(package(ART, '0.1.0'))
        initial = self.call('artifactPanel')
        self.call('disable', id=ART)
        (resources / (CANVAS + '.atlasplugin')).write_bytes(package(CANVAS, '0.1.0'))
        canvas = self.call('canvasPanel')
        active = dict(available=True, enabled=True, hash=canvas['hash'])
        self.assertEqual(self.call('canvasStatus'), active)
        self.call('artifactPanel', deny=True)
        self.call('enable', ids=[ART], approved={ART:initial['hash']})
        self.call('disable', id=CANVAS)
        self.assertEqual(self.call('canvasStatus'), dict(active, enabled=False))
        self.call('canvasPanel', deny=True)
        self.call('remove', id=CANVAS)
        self.assertEqual(self.call('canvasStatus'), dict(active, enabled=False))
        self.call('canvasPanel', deny=True)
        self.assertEqual(self.call('artifactPanel'), initial)
        local = self.root / 'PluginCatalog'
        local.mkdir()
        (local / 'copy.atlasplugin').write_bytes(package(CANVAS,'0.1.0'))
        self.call('enable', ids=[CANVAS], approved={CANVAS:canvas['hash']})
        self.assertEqual(self.call('canvasPanel'), canvas)
        patch = self.release('0.1.1', CANVAS)
        self.index(patch)
        self.update(patch)
        self.assertEqual(self.call('canvasStatus'), dict(active, hash=patch['sha256']))
        self.call('rollback', id=CANVAS)
        self.assertEqual(self.call('canvasPanel'), canvas)
        self.update(self.release('0.1.1', CANVAS))
        self.assertEqual(self.index(revoked=[patch['sha256']]), [CANVAS])
        self.assertEqual(self.call('canvasPanel'), canvas)
        self.assertEqual(self.index(revoked=[canvas['hash']]), [CANVAS])
        self.assertEqual(self.call('canvasStatus'), dict(available=False, enabled=False, hash=None))
        self.call('canvasPanel', deny=True)
        self.assertEqual(self.call('artifactPanel'), initial)

    def test_canvas_cannot_impersonate_selection_or_load_unsigned_bytes(self):
        for change in (dict(permissions=['selection.read'], panel='selection'),
                       dict(permissions=['canvas.control','selection.read']),
                       dict(dependencies=[ART]), dict(commands=[dict(id='other.command',title='Open')])):
            release = self.release('1.0.0', CANVAS, **change)
            self.index(release)
            self.update(release, deny=True)
        valid = self.release('1.0.0', CANVAS)
        self.index(valid)
        self.update(valid)
        self.call('enable',ids=[CANVAS],approved={CANVAS:valid['sha256']})
        self.call('prepare',id=CANVAS,document='local',screen='a',revision=1,
                  request='req',command='atlas.canvas.open',deny=True)
        with closing(sqlite3.connect(self.root / 'Plugins.sqlite3')) as db, db:
            db.execute("UPDATE packages SET signature=x'' WHERE id=?", (CANVAS,))
        self.assertEqual(self.call('canvasStatus'), dict(available=False,enabled=False,hash=None))
        self.call('canvasPanel',deny=True)
