"""Verify the two Mac installers, then sign their Sparkle feeds using the release Mac's Keychain."""
import argparse
from hashlib import sha256
from base64 import b64decode
from contextlib import contextmanager
from email.utils import formatdate
import json
from pathlib import Path
import plistlib
import re
import subprocess
import tempfile
import tarfile
from xml.etree import ElementTree as ET

ROOT = Path(__file__).resolve().parents[1]
APP = ROOT / 'macOS'
ACCOUNT = 'local.artifactcanvas.Atlas.release'
REPOSITORY = 'https://github.com/washka20-atlas/atlas'
RELEASES = REPOSITORY + '/releases'
# Older Atlas versions compare the signed DMG URL byte for byte.
ENCLOSURE_BASE = 'https://github.com/washka20/atlas/releases'
ARCHS = ('arm64', 'x86_64')
SPARKLE = 'http://www.andymatuschak.org/xml-namespaces/sparkle'
ATLAS = 'https://github.com/washka20/atlas'
ET.register_namespace('sparkle', SPARKLE)
ET.register_namespace('atlas', ATLAS)


def require(ok, reason):
    if not ok:
        raise ValueError(reason)


def release():
    data = json.loads((APP / 'ReleaseNotes.json').read_text())
    info = plistlib.loads((APP / 'Info.plist').read_bytes())
    version = data['version']
    require(re.fullmatch(r'[0-9]{1,6}\.[0-9]{1,6}\.[0-9]{1,6}', version) and
            version == info['CFBundleShortVersionString'] and str(data['build']) == info['CFBundleVersion'],
            'Version or build number mismatch')
    for lang in ('en', 'ru'):
        lines = data[lang]
        require(isinstance(lines, list) and lines and all(isinstance(s, str) and s.strip() for s in lines)
                and len('\n'.join(lines)) < 11000, 'Missing or oversized release notes')
    return data, info


def filename(version, arch):
    require(arch in ARCHS, 'Unsupported CPU')
    return f'Atlas-{version}-macOS-{arch}.dmg'


def appcast(data, info, arch, size, signature, published):
    require(len(b64decode(signature, validate=True)) == 64 and size > 0, 'Invalid archive signature or size')
    version = data['version']
    base = f'{ENCLOSURE_BASE}/download/v{version}'
    rss = ET.Element('rss', version='2.0')
    channel = ET.SubElement(rss,'channel')
    ET.SubElement(channel,'title').text = 'Atlas for macOS'
    ET.SubElement(channel, f'{{{SPARKLE}}}bundleIdentifier').text = info['CFBundleIdentifier']
    item = ET.SubElement(channel,'item')
    ET.SubElement(item,'title').text = f'Atlas {version}'
    ET.SubElement(item,'pubDate').text = formatdate(published, usegmt=True)
    ET.SubElement(item,'link').text = f'{RELEASES}/tag/v{version}'
    for key, value in (('version',str(data['build'])), ('shortVersionString',version),
                       ('minimumSystemVersion', info['LSMinimumSystemVersion'])):
        ET.SubElement(item, f'{{{SPARKLE}}}{key}').text = value
    english = ET.SubElement(item,'description',{f'{{{SPARKLE}}}format':'plain-text'})
    english.text = '\n'.join('• ' + line for line in data['en'])
    ET.SubElement(item,f'{{{ATLAS}}}notesRU').text = '\n'.join(data['ru'])
    ET.SubElement(item,'enclosure', {
        'url':base + '/' + filename(version,arch), 'length':str(size), 'type':'application/octet-stream',
        f'{{{SPARKLE}}}edSignature':signature,
    })
    ET.indent(rss)
    return ET.tostring(rss,encoding='utf-8',xml_declaration=True) + b'\n'


def github_notes(data):
    version = data['version']
    main = f'{REPOSITORY}/blob/v{version}'
    text = '\n'.join('- ' + item for item in data['en'])
    files = '\n'.join(f'| {name} | [{filename(version,arch)}]({RELEASES}/download/v{version}/{filename(version,arch)}) |'
                      for name,arch in zip(('Apple silicon', 'Intel'), ARCHS))
    return f"""## What’s new

{text}

## Install Atlas

| Mac | Disk image |
|---|---|
{files}

Requires macOS 14 or later. In Atlas 0.2.0 or later, choose **Atlas → Check for Updates…** to review and install this version. For a manual update, quit Atlas, back up your library, replace your existing app with the copy from the disk image and eject the image before launching.

Atlas verifies the signed update feed and disk image with Sparkle. These Mac builds are ad hoc signed and have no Apple notarization. Gatekeeper may block the first launch. Keep system security enabled. [Installation and backup]({main}/docs/macos.md)

Update both Macs before approving development together. The Linux relay is optional. [First run]({main}/docs/first-run.md) · [Pair two Macs]({main}/docs/collaboration.md) · [Linux install]({main}/docs/linux.md)
"""


@contextmanager
def mount(image):
    with tempfile.TemporaryDirectory(prefix='atlas-image-') as name:
        subprocess.run(['hdiutil','attach','-nobrowse','-readonly','-mountpoint',name,image],check=True)
        try:
            yield Path(name) / 'Атлас.app'
        finally:
            subprocess.run(['diskutil','eject',name],check=True)


def verify_downloads(contents, folder, version, arch):
    resources = contents/'Resources'
    require(not (resources/'ROOT').exists() and not list(resources.glob('*.atlasplugin')),
            'The minimal app contains workspace assets')
    require({p.name for p in (contents/'MacOS').iterdir()} == {'Atlas','atlas-core'}, 'Unexpected executables')
    require({p.name for p in (contents/'Frameworks').iterdir()} == {'Sparkle.framework'}, 'Unexpected runtime')
    keys = [line.split('=',1)[1] for line in (APP/'publisher-keys.txt').read_text().splitlines()]
    binary = (contents/'MacOS/atlas-core').read_bytes()
    require(len(set(keys))==2 and all(re.fullmatch('[a-f0-9]{64}',k) and k.encode() in binary for k in keys),
            'Unexpected publisher keys')
    manifest = json.loads((resources/'Components.json').read_bytes())
    require(set(manifest)=={'desktop','team'}, 'Incomplete component metadata')
    for kind, asset in manifest.items():
        name=f'Atlas-{kind}-{version}-macOS-{arch}.tar.gz'
        path=folder/name
        require(asset['file']==name and path.is_file() and not path.is_symlink() and
                path.stat().st_size==asset['size'] and sha256(path.read_bytes()).hexdigest()==asset['sha256'],
                'Missing or changed component '+name)
        if kind=='desktop':
            with tarfile.open(path,'r:gz') as archive:
                files=[ROOT/'index.html',ROOT/'examples/live.html',ROOT/'library.js',
                       *[p for p in (ROOT/'ui').iterdir() if p.suffix in ('.js','.css','.ttf','.png')]]
                for file in files:
                    require(archive.extractfile('Resources/ROOT/'+file.relative_to(ROOT).as_posix()).read()==file.read_bytes(),
                            'Outdated asset '+file.name)
                for file in ('atlas-host.js','atlas-review.js','atlas-review.css'):
                    require(archive.extractfile('MacOS/_internal/'+file).read()==(APP/file).read_bytes(),
                            'Outdated asset '+file)


def verify_bundle(app, data, info, arch, tools, folder=None):
    subprocess.run(['codesign','--verify','--deep','--strict',app],check=True)
    contents = app / 'Contents'
    actual = plistlib.loads((contents/'Info.plist').read_bytes())
    require(actual.get('SUFeedURL') == f'{RELEASES}/latest/download/atlas-{arch}.xml', 'Incorrect feed')
    for key in ('CFBundleIdentifier','CFBundleVersion','CFBundleShortVersionString','SUPublicEDKey',
                'LSMinimumSystemVersion','SURequireSignedFeed','SURequireFeedBundleIdentifier','SUVerifyUpdateBeforeExtraction'):
        require(actual.get(key) == info[key], 'Unexpected ' + key)
    require(json.loads((contents/'Resources/ReleaseNotes.json').read_text()) == data, 'Release notes differ')
    minimal = tuple(map(int,data['version'].split('.'))) >= (0,5,1)
    for binary in (('Atlas','atlas-core') if minimal else ('Atlas','atlas-core','atlas-host','atlas-sync','atlas-internet')):
        subprocess.run(['xcrun','lipo',contents/'MacOS'/binary,'-verify_arch',arch],check=True)
    framework = Path('Sparkle.framework/Sparkle')
    require((contents/'Frameworks'/framework).read_bytes() == (tools/framework).read_bytes(), 'Unexpected framework')
    assets = contents/'Resources/ROOT'
    require(not (contents/'Resources/AtlasPluginDevelopment').exists(), 'Development plugins enabled')
    if minimal:
        verify_downloads(contents,folder,data['version'],arch)
        return
    if tuple(map(int,actual['CFBundleShortVersionString'].split('.'))) >= (0,5,0):
        require((contents/'Resources/atlas.artifacts.atlasplugin').is_file(), 'Missing offline viewer')
        require((contents/'Resources/atlas.canvas.atlasplugin').is_file(), 'Missing canvas')
        require((contents/'Resources/atlas.library.atlasplugin').is_file(), 'Missing library')
        with tempfile.TemporaryDirectory() as test:
            request=[contents/'MacOS/atlas-core',Path(test)/'library.sqlite3','plugins']
            result=json.loads(subprocess.check_output(request,input=b'{"action":"catalog"}',timeout=10))
            require(result['feed']['configured'] and not result['sandbox'], 'Missing publisher keys')
            require(any(p['manifest']['id']=='atlas.artifacts' and p['enabled'] for p in result['plugins']),
                    'Offline viewer is not trusted')
            require(any(p['manifest']['id']=='atlas.canvas' and p['enabled'] for p in result['plugins']),
                    'Canvas is not trusted')
            require(any(p['manifest']['id']=='atlas.library' and p['enabled'] for p in result['plugins']),
                    'Library is not trusted')
    for file in [ROOT/'index.html',ROOT/'examples/live.html',ROOT/'library.js',
                 *[p for p in (ROOT/'ui').iterdir() if p.suffix in ('.js','.css','.ttf','.png')]]:
        require(file.read_bytes() == (assets/file.relative_to(ROOT)).read_bytes(), 'Outdated asset ' + file.name)


def prepare(folder):
    data, info = release()
    published = int(subprocess.check_output(['git','log','-1','--format=%ct'],cwd=ROOT))
    with tempfile.TemporaryDirectory(prefix='atlas-release-') as name:
        tools = Path(name)
        subprocess.run([APP/'sparkle.sh',tools],check=True)
        for arch in ARCHS:
            image = folder / filename(data['version'],arch)
            require(image.is_file() and not image.is_symlink(),'Missing ' + image.name)
            subprocess.run(['hdiutil','verify',image],check=True,stdout=subprocess.DEVNULL)
            subprocess.run(['codesign','--verify',image],check=True)
            with mount(image) as app:
                verify_bundle(app,data,info,arch,tools,folder)
        key = subprocess.check_output([tools/'bin/generate_keys','--account',ACCOUNT,'-p'],text=True).strip()
        require(key == info['SUPublicEDKey'],'The Keychain account does not match the application')
        sign = [tools/'bin/sign_update','--account',ACCOUNT]
        for arch in ARCHS:
            image = folder / filename(data['version'],arch)
            signature = subprocess.check_output([*sign,'-p',image],text=True).strip()
            subprocess.run([*sign,'--verify',image,signature],check=True)
            feed = tools / f'atlas-{arch}.xml'
            feed.write_bytes(appcast(data,info,arch,image.stat().st_size,signature,published))
            subprocess.run([*sign,feed],check=True)
            subprocess.run([*sign,'--verify',feed],check=True)
            (folder/feed.name).write_bytes(feed.read_bytes())
        (folder/'release.md').write_text(github_notes(data))


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('folder',type=Path,help='Directory containing the verified arm64 and x86_64 images')
    prepare(parser.parse_args().folder.resolve(strict=True))
