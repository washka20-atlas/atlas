"""Exercise the actual production registry in a disposable, offline profile."""
import hashlib
import json
from pathlib import Path
import subprocess
import sys
import tempfile

def main(core):
    with tempfile.TemporaryDirectory() as folder:
        state = Path(folder)
        db = state / 'library.sqlite3'
        source = state / 'dev.demo.atlasplugin'
        descriptor = source.with_suffix('.mcp.json')
        manifest = dict(id='dev.demo', name='Проверка', api=1, dataVersion=1,
                        version='1.0.0', panel='selection', dependencies=[],
                        permissions=['selection.read'], commands=[dict(id='dev.demo.export', title='Экспорт')])
        def build(js):
            raw = json.dumps(dict(manifest=manifest, js=js, css='')).encode()
            source.write_bytes(raw)
            sha = hashlib.sha256(raw).hexdigest()
            action = dict(command='dev.demo.export', input='selection', result='text',
                          errors=['denied','stale','unavailable','failed'], permissions=['selection.read'],
                          effect='read', background=True, places=['selection','palette'])
            descriptor.write_text(json.dumps(dict(api=1, id=manifest['id'], sha256=sha, actions=[action])))
            return sha

        def invoke(action, /, fail=False, **fields):
            result = subprocess.run([core, db, 'plugins'], capture_output=True,
                                    input=json.dumps(dict(action=action, **fields)).encode(), timeout=6)
            assert bool(result.returncode) == fail, (action, result.returncode, result.stderr)
            if not fail:
                return json.loads(result.stdout)

        key = manifest['id']
        old = build('window.atlasExecute = (id, x) => x.title')
        trial = invoke('localPreview', path=str(source))
        assert not invoke('extensions')
        first = trial['approval']
        descriptor.write_text(descriptor.read_text().replace('"background": true','"background": false'))
        invoke('localInstall', path=str(source), approval=first, fail=True)
        assert not invoke('extensions')
        build('window.atlasExecute = (id, x) => x.title')
        invoke('localInstall', path=str(source), approval=first)
        assert invoke('extensions')[0]['sha256'] == old
        invoke('extension', id=key, sha256=old, mcp=True, fail=True)
        latest = build('window.atlasExecute = (id, x) => x.screen')
        invoke('localInstall', path=str(source), approval=first, fail=True)
        assert invoke('extension', id=key, sha256=old)['js'].endswith('x.title')
        trial = invoke('localPreview', path=str(source))
        invoke('localInstall', path=str(source), approval=trial['approval'])
        invoke('extension', id=key, sha256=old, fail=True)
        assert invoke('extension', id=key, sha256=latest)['js'].endswith('x.screen')
        invoke('rollback', id=key)
        assert invoke('extensions')[0]['sha256'] == old
        invoke('disable', id=key)
        assert invoke('extensions') == []
        invoke('extension', id=key, sha256=old, fail=True)
        invoke('enable', ids=[key], approved={key:old})
        invoke('remove', id=key)
        assert not invoke('extensions')
        manifest['id'] = 'atlas.tools'
        build('window.unsafe = true')
        invoke('localPreview', path=str(source), fail=True)
        print('OK · локальная установка, подмена, права MCP, замена, откат, отключение, повтор, удаление')

if __name__ == '__main__':
    main(sys.argv[1])
