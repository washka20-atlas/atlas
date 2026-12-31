"""Real core, personal library and SDK export while the desktop host is closed."""
import json
import os
from pathlib import Path
import sqlite3
import subprocess
import sys
import tempfile

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from macOS import projects, reviews


def verify(core, package, state):
    database = state/'library.sqlite3'
    with sqlite3.connect(database) as db:
        db.execute('CREATE TABLE records(space TEXT,k TEXT,rev INTEGER,body BLOB,PRIMARY KEY(space,k))')
        projects.initialize(db)
        reviews.initialize(db)
    db.close()
    env = dict(os.environ, ATLAS_STATE_DIR=str(state))

    def plugins(action, **fields):
        raw = subprocess.check_output([core, database, 'plugins'], env=env,
                                      input=json.dumps(dict(action=action, **fields)).encode(), timeout=10)
        return json.loads(raw)

    preview = plugins('localPreview', path=str(package))
    plugins('localInstall', path=str(package), approval=preview['approval'])
    assert plugins('services')['tools']
    with subprocess.Popen([core, database, 'mcp', state], env=env, stdin=subprocess.PIPE, stdout=subprocess.PIPE,
                          text=True) as proc:
        def request(method, **params):
            proc.stdin.write(json.dumps(dict(jsonrpc='2.0', method=method, id=1, params=params))+'\n')
            proc.stdin.flush()
            return json.loads(proc.stdout.readline())['result']

        def call(name, error=None, **args):
            result = request('tools/call', name=name, arguments=args)
            data = json.loads(result['content'][0]['text'])
            if error:
                assert result['isError'] and data['code'] == error and data['next'], result
            else:
                assert not result.get('isError'), result
            return data

        def tools():
            return [tool['name'] for tool in request('tools/list')['tools']]

        try:
            assert request('initialize')['capabilities']['tools']['listChanged']
            assert tools().count('dev.export.save') == 1
            board = call('library_create', title='Заказы', screens=[dict(id='one', title='Корзина', html='first')])
            target = dict(board_id=board['board_id'], screen_id='one')
            old = call('library_read', **target)
            data = old['sdk_selection']
            assert json.loads(call('dev.export.save', **data)['text']) == data
            edit = dict(target, expected_sha256=old['sha256'], revision=old['revision'], html='second')
            new = call('library_edit', **edit)
            call('library_edit', 'stale', **dict(edit, html='late'))
            call('dev.export.save', 'stale', **data)
            assert call('library_read', **target)['html'] == 'second'
            undo = call('library_undo', **target, backup_id=new['backup_id'], revision=new['revision'],
                        expected_sha256=new['sha256'])
            assert call('library_read', **target)['html'] == 'first'
            new = call('library_undo', **target, backup_id=undo['backup_id'], revision=undo['revision'],
                       expected_sha256=undo['sha256'])
            plugins('disable', id='dev.export')
            assert 'dev.export.save' not in tools()
            call('dev.export.save', 'unavailable', **data)
            plugins('enable', ids=['dev.export'], approved={'dev.export': preview['sha256']})
            assert tools().count('dev.export.save') == 1
            plugins('disable', id='atlas.tools')
            assert not tools()
            call('library_edit', 'denied', **dict(target, expected_sha256=new['sha256'],
                                                 revision=new['revision'], html='denied'))
            plugins('remove', id='atlas.tools')
            assert not tools()
            assert plugins('extensions')[0]['id'] == 'dev.export'
            assert not (state/'address.json').exists()
            assert not (state/'canvas-command.json').exists()
            with sqlite3.connect(database) as db:
                row = db.execute("SELECT rev,body FROM records WHERE space='items' AND k=?", (target['board_id'],)).fetchone()
                assert json.loads(row[1])['package']['files']['one.html'] == 'second'
                assert len(projects.versions(db, target['board_id'])) == 3
            db.close()
        finally:
            proc.stdin.close()
            assert proc.wait(timeout=10) == 0


if __name__ == '__main__':
    with tempfile.TemporaryDirectory() as folder:
        verify(Path(sys.argv[1]).resolve(), Path(sys.argv[2]).resolve(), Path(folder).resolve())
    print('OK · MCP, экспорт SDK, конфликт записи, отзыв прав и удаление atlas.tools без окна')
