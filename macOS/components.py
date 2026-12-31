"""Build trusted, version-specific downloads outside the minimal Atlas.app."""
from hashlib import sha256
import json
import os
from pathlib import Path
import plistlib
import sys
import tarfile


def tree(root):
    """Same ordered record format as core/src/components.rs."""
    result = sha256()
    for path in sorted(root.rglob('*'), key=lambda p: os.fsencode(p.relative_to(root))):
        name = os.fsencode(path.relative_to(root))
        if path.is_symlink():
            link = path.readlink()
            if link.is_absolute() or not path.resolve(strict=True).is_relative_to(root.resolve()):
                raise ValueError(f'External link in component: {path.name}')
            value = b'L' + os.fsencode(os.readlink(path))
        elif path.is_dir():
            value = b'D'
        elif path.is_file() and path.stat().st_nlink == 1:
            value = (b'X' if path.stat().st_mode & 0o111 else b'F') + sha256(path.read_bytes()).digest()
        else:
            raise ValueError(f'Invalid component entry: {path.name}')
        result.update(name + b'\0' + value + b'\0')
    return result.hexdigest()


def without_owner(info):
    info.uid = info.gid = 0
    info.uname = info.gname = ''
    return info


def release(desktop, team, output, arch):
    info = plistlib.loads(Path(__file__).with_name('Info.plist').read_bytes())
    version = info['CFBundleShortVersionString']
    # Browser pages can run only the exact first-party versions audited with this shell.
    # Keep the original signed releases usable through an app-only upgrade.
    pins = [Path(__file__).with_name(folder) for folder in ('BundledPlugins', 'WorkspaceSDK')]
    names = ('canvas', 'library')
    approved = {name:[sha256((folder/f'atlas.{name}.atlasplugin').read_bytes()).hexdigest()
                      for folder in pins] for name in names}
    (desktop/'Resources/BrowserPins.json').write_text(json.dumps(approved,sort_keys=True))
    manifest = {}
    for kind, root in (('desktop',desktop),('team',team)):
        digest = tree(root)
        file = output / f'Atlas-{kind}-{version}-macOS-{arch}.tar.gz'
        with tarfile.open(file,'w:gz',compresslevel=5) as archive:
            for path in sorted(root.iterdir()):
                archive.add(path,arcname=path.name,filter=without_owner)
        manifest[kind] = dict(file=file.name, sha256=sha256(file.read_bytes()).hexdigest(),
                              tree=digest, size=file.stat().st_size)
    (output/'Components.json').write_text(json.dumps(manifest,sort_keys=True,indent=2)+'\n')


if __name__ == '__main__':
    release(*map(Path,sys.argv[1:4]),sys.argv[4])
