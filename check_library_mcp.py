"""Exercise the actual stdio protocol against a temporary library only."""
import json
import os
import sqlite3
import subprocess
import sys
import tempfile
from pathlib import Path
from macOS import projects, reviews, variants


def verify(tmp):
    folder = tmp / 'workspace'
    folder.mkdir()
    (folder / 'ok.html').write_text('<title>Вкладка</title>')
    (folder / 'bad.html').symlink_to(tmp / 'private.html')
    (tmp / 'private.html').write_text('private')
    db = sqlite3.connect(tmp / 'library.sqlite3')
    db.execute('CREATE TABLE records(space TEXT,k TEXT,rev INTEGER,body BLOB,PRIMARY KEY(space,k))')
    projects.initialize(db)
    reviews.initialize(db)
    db.commit()
    with subprocess.Popen([sys.executable, '-B', str(Path(__file__).with_name('mcp.py')), str(folder)],
                          stdin=subprocess.PIPE, stdout=subprocess.PIPE, text=True,
                          env={**os.environ, 'ATLAS_STATE_DIR': str(tmp), 'HOME': str(tmp)}) as p:
        def call(name, fail=False, **args):
            req = {'id': 8, 'method': 'tools/call', 'params': {'name': name, 'arguments': args}}
            p.stdin.write(json.dumps(req) + '\n')
            p.stdin.flush()
            r = json.loads(p.stdout.readline())['result']
            assert bool(r.get('isError')) == fail, (name, r)
            return r if fail else json.loads(r['content'][0]['text'])
        try:
            assert not call('library_list')
            a = call('library_create', title='Макет', screens=[{'id': 'one', 'html': '<b>1</b>'}])
            bid = a['board_id']
            def mutate(name, rev=a['revision'], **args):
                return call('library_' + name, board_id=bid, revision=rev, **args)
            second = {'id': 'two', 'workspace_file': 'ok.html', 'width': 390}
            for invalid in [second, {'id': 'one', 'html': 'replace'}, {'id': 'e', 'html': ' '},
                            {'id': 'e', 'workspace_file': '../private.html'}, {'id': 'e', 'workspace_file': 'bad.html'},
                            {'id': 'e', 'html': 'e', 'height': False}]:
                mutate('append', screens=[second, invalid], fail=True)
            assert not projects.versions(db, bid)
            assert call('library_read', board_id=bid)['count'] == 1
            b = mutate('append', screens=[second])
            mutate('rename', title='Устарело', fail=True)
            c = mutate('rename', b['revision'], title='Мобильный')
            assert c['title'] == 'Мобильный'
            assert [x['board_id'] for x in call('library_list', query='МОБИЛЬНЫЙ')] == [bid]
            read = call('library_read', board_id=bid, screen_id='two')
            assert read['screen']['width'] == 390 and read['screen']['title'] == 'Вкладка'
            mutate('variant', c['revision'], action='create', expected_sha256='wrong', screen_id='two', fail=True)
            mutate('variant', c['revision'], action='edit', expected_sha256=read['sha256'], screen_id='two', html='bad', fail=True)
            v = mutate('variant', c['revision'], action='create', expected_sha256=read['sha256'], screen_id='two')
            mutate('variant', v['revision'], action='edit', expected_sha256=v['sha256'], screen_id=v['id'], html='ok')
            assert call('library_read', board_id=bid, screen_id=v['id'])['html'] == 'ok'
            assert call('library_read', board_id=bid, screen_id='two')['html'] == read['html']
            assert len(projects.versions(db, bid)) == 4
            assert len(projects.version(db, bid, b['backup_id'])['package']['screens']) == 1
            assert call('get_review_context')['board_id'] is None
            before = call('library_read', board_id=bid, screen_id='two')
            assert before['sdk_selection'] == dict(document=bid, screen='two', title='Вкладка',
                                                  revision=int(before['revision'].split('.')[0]))
            edit = dict(board_id=bid, screen_id='two', expected_sha256=before['sha256'],
                        revision=before['revision'], html='<b>Human</b>', operation_id='original-edit')
            changed = call('library_edit', **edit)
            assert call('library_edit', **edit) == changed
            assert projects.version(db, bid, changed['backup_id'])['package']['files']['two.html'] == before['html']
            assert projects.versions(db, bid)[0]['author'] == 'MCP'
            stale = dict(edit, html='AI', operation_id='late-edit')
            for revision in [before['revision'], changed['revision']]:
                conflict = call('library_edit', fail=True, **dict(stale, revision=revision))
                assert json.loads(conflict['content'][0]['text'])['code'] == 'stale'
            assert len(projects.versions(db, bid)) == 5
            assert call('library_read', board_id=bid, screen_id='two')['html'] == edit['html']
            db.execute('CREATE TABLE team_rooms(board TEXT,role TEXT)')
            db.execute('INSERT INTO team_rooms VALUES (?,?)', (bid, 'viewer'))
            db.commit()
            assert not call('library_list')
            call('library_edit', fail=True, **dict(stale, revision=changed['revision'], expected_sha256=changed['sha256']))
            call('library_read', fail=True, board_id=bid)
            assert len(projects.versions(db, bid)) == 5
            db.execute('DELETE FROM team_rooms')
            variants.write(db, 'library-meta', bid, {'id': bid, 'trashed': True})
            db.commit()
            assert not call('library_list')
            call('library_read', board_id=bid, fail=True)
        finally:
            p.stdin.close()
            db.close()


with tempfile.TemporaryDirectory() as tmp:
    verify(Path(tmp))
    print('Atlas MCP · OK')
