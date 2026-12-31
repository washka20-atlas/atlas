"""Verify service isolation against a built macOS bundle and disposable profiles."""
import argparse
from contextlib import closing, contextmanager
import hashlib
import http.client
import json
import os
from pathlib import Path
import re
import selectors
import shutil
import socket
import sqlite3
import subprocess
import tempfile
import time

ROOT = Path(__file__).resolve().parents[1]
PANELS = ('artifacts', 'canvas', 'library')
SECTIONS = ('projects', 'inbox', 'screens', 'boards')
OTHERS = ('tools', 'tasks', 'backups', 'lessons', 'assistants', 'diagnostics', 'team', 'notifications')
SERVICES = ('discussions', *OTHERS)
BOARD = 'service-smoke'
POINT = {'x': .2, 'y': .3}


def require(ok, message):
    if not ok:
        raise AssertionError(message)


def api(origin, path, body=None, *, status=200, token=None):
    headers = {'Content-Type': 'application/json', 'X-Atlas-Client': '1'}
    if token:
        headers['Authorization'] = 'Bearer ' + token
    else:
        headers['Origin'] = origin
    with closing(http.client.HTTPConnection(origin[7:], timeout=12)) as conn:
        conn.request('POST' if body is not None else 'GET', path,
                     None if body is None else json.dumps(body), headers)
        res = conn.getresponse()
        raw = res.read()
        require(res.status == status, f'{path} {(body or {}).get("action")}: HTTP {res.status}, expected {status}')
    if path.startswith('/index.html'):
        return raw
    result = json.loads(raw)
    if status != 200:
        require('выключен' in result['error'].lower(), f'{path} denied for the wrong reason')
    return result


def team(origin, action, *, denied=False, **args):
    return api(origin, '/api/team', dict(action=action, **args), status=400 if denied else 200)


def environment(contents, scratch):
    state, home = scratch / 'state', scratch / 'home'
    state.mkdir()
    home.mkdir()
    return dict(ATLAS_TESTING='1', ATLAS_STATE_DIR=str(state),
                ATLAS_INTERNET_BINARY=str(contents / 'MacOS/atlas-internet'),
                ATLAS_RELAY_BINARY=str(contents / 'MacOS/atlas-sync'),
                HOME=str(home), CFFIXED_USER_HOME=str(home), TMPDIR=str(scratch) + '/',
                PATH='/usr/bin:/bin:/usr/sbin:/sbin', LANG='en_US.UTF-8')


class Profile:
    def __init__(self, contents, scratch):
        self.contents = contents
        self.scratch = scratch
        self.env = environment(contents, scratch)
        self.state = scratch / 'state'
        self.database = self.state / 'library.sqlite3'
        self.core = contents / 'MacOS/atlas-core'

    def command(self, name, data):
        result = subprocess.run([self.core, self.database, name], input=json.dumps(data).encode(),
                                env=self.env, cwd=self.scratch, check=True, capture_output=True, timeout=15)
        return json.loads(result.stdout)

    def plugins(self, action, **args):
        return self.command('plugins', dict(action=action, **args))

    def verify(self, disabled=(), removed=()):
        expected = {key: key not in disabled for key in SERVICES}
        require(self.plugins('services') == expected, f'Unexpected service set with {disabled} off')
        require(self.plugins('handlers') == dict.fromkeys((*PANELS, *SECTIONS, 'sections'), True), 'Panel state changed')
        catalog = self.plugins('catalog')
        require(not catalog['errors'], catalog['errors'])
        found = {row['manifest']['id']: row for row in catalog['plugins']}
        require(set(found) == {'atlas.' + key for key in (*PANELS, *SERVICES, *SECTIONS)}, 'Expected 16 packages')
        for key in SECTIONS:
            row = found['atlas.' + key]
            manifest = row['manifest']
            require(manifest['panel'] == 'section' and manifest['permissions'] == ['library.read']
                    and not manifest['commands'] and not manifest['dependencies'], f'Bad section: {key}')
            require(row['enabled'] and row['installed'], f'Disabled section: {key}')
        for key in SERVICES:
            row = found['atlas.' + key]
            manifest = row['manifest']
            require(manifest['panel'] == 'service' and manifest['permissions'] == [key + '.use']
                    and not manifest['commands'] and not manifest['dependencies'], f'Bad rights: {key}')
            require(row['enabled'] == expected[key] and row['installed'] == (key not in removed),
                    f'Wrong installation state: {key}')
        return expected

    def enable(self, keys):
        ids = ['atlas.' + k for k in keys]
        plan = self.plugins('plan', ids=ids)
        approved = {row['manifest']['id']: row['hash'] for row in plan}
        require(sorted(approved) == sorted(ids), 'Unexpected dependency')
        self.plugins('enable', ids=ids, approved=approved)

    @contextmanager
    def host(self, flags):
        args = [self.core, self.database, 'legacy-host', '--root', self.contents / 'Resources/ROOT',
                '--state', self.state, '--port', '0']
        # A unique process group lets us detect even reparented helpers without inspecting other users.
        with subprocess.Popen(args, cwd=self.scratch, env=self.env, start_new_session=True,
                              stdin=subprocess.PIPE, stdout=subprocess.PIPE) as child:
            try:
                with selectors.DefaultSelector() as selector:
                    selector.register(child.stdout, selectors.EVENT_READ)
                    require(selector.select(30), 'Host startup timed out')
                    origin = os.read(child.stdout.fileno(), 512).decode().strip()
                require(re.fullmatch(r'http://127\.0\.0\.1:[0-9]{1,5}', origin), 'Unexpected host address')
                require(json.loads((self.state / 'address.json').read_text())['origin'] == origin, 'Wrong profile')
                page = api(origin, '/index.html?library')
                data = re.search(rb'window\.atlasServices=Object\.freeze\((\{[^}]*\})\)', page)
                require(data and json.loads(data[1]) == flags, 'Host did not apply registry state')
                yield origin
            finally:
                child.stdin.close()
                try:
                    require(child.wait(timeout=12) == 0, 'Host failed on shutdown')
                except subprocess.TimeoutExpired:
                    child.kill()
                    child.wait()
                    raise
        for _ in range(40):
            try:
                os.killpg(child.pid, 0)
            except ProcessLookupError:
                break
            time.sleep(.05)
        else:
            raise AssertionError('The test process group still has a live helper')
        with socket.socket() as sock:
            sock.settimeout(1)
            require(sock.connect_ex(('127.0.0.1', int(origin.rsplit(':', 1)[1]))) != 0, 'Listener still open')

    def legacy(self, denied):
        data = dict(name='library_rename', args=dict(board_id=BOARD, revision='1.0', title='После обновления'),
                    workspace=str(self.state / 'Local/workspace'), operation_id='rename-once')
        result = self.command('legacy-write', data)
        if denied:
            require('выключены' in result.get('error', '') and 'result' not in result, 'Writer ignored disabled Tools')
        else:
            require('result' in result and self.command('legacy-write', data) == result, 'Non-idempotent writer')

    def check_rows(self, expected):
        with closing(sqlite3.connect(self.database.as_uri() + '?mode=ro', uri=True)) as db:
            ids = [row[0] for row in db.execute(
                "SELECT id FROM team_feed WHERE board=? AND kind='message' ORDER BY seq", (BOARD,))]
        require(ids == expected, 'Unexpected message count or delivery order')


def tool_context(origin, grant, denied=False):
    data = api(origin, '/api/tools', {'action': 'context'}, token=grant['token'], status=403 if denied else 200)
    if not denied:
        require(data['id'] == grant['id'] and data['screens'][0]['id'] == 'price', 'Original grant lost')


def seed(origin):
    package = dict(schema=1, key=BOARD, name='Заказ', files={'price.html': '<p>Цена</p>'},
                   screens=[dict(id='price', file='price.html', title='Цена')])
    api(origin, '/api/items?id=' + BOARD, dict(rev=0, value=dict(
        id=BOARD, title='Заказ', kind='board', count=1, time=1, package=package)))
    anchor = team(origin, 'anchor', board=BOARD, anchor={'id': 'price'})
    msg = team(origin, 'message', board=BOARD, text='Уточнить цену', anchor={**anchor, 'point': POINT})
    answer = team(origin, 'message', board=BOARD, text='Проверяю', thread=msg['id'])
    team(origin, 'repo_save', board=BOARD, root='', paths=[], cli=True, mcp=True)
    grant = team(origin, 'tool_issue', board=BOARD, anchor={'id': 'price'}, channel='cli', text='Проверить цену')
    tool_context(origin, grant)
    return [msg['id'], answer['id']], grant


def check_thread(origin, ids):
    thread = team(origin, 'thread', board=BOARD, id=ids[0])
    root = thread['root']
    require(root['id'] == ids[0] and root['anchor']['id'] == 'price' and root['anchor']['point'] == POINT,
            'Discussion lost its anchor')
    require([row['id'] for row in thread['replies']] == ids[1:], 'Lost or duplicated reply')
    pins = team(origin, 'state', board=BOARD)['pins']
    require([p['id'] for p in pins] == ids[:1], 'Lost or duplicated pin')


def check_disabled(origin, key, ids, grant):
    team(origin, 'thread', board=BOARD, id=ids[0], denied=True)
    team(origin, 'message', board=BOARD, thread=ids[0], text='Не записывать', denied=True)
    state = team(origin, 'state', board=BOARD)
    require(not state['pins'] and not any(e['kind'] == 'message' for e in state['feed']), 'Messages still visible')
    if key == 'tools':
        tool_context(origin, grant, denied=True)
        team(origin, 'repo_save', board=BOARD, root='', paths=[], cli=False, mcp=False, denied=True)
    elif key == 'backups':
        api(origin, '/api/backups', status=403)
    elif key == 'lessons':
        api(origin, '/api/intro', status=403)
    elif key == 'assistants':
        team(origin, 'model_save', config=dict(kind='openai', name='Local', model='test',
                                               url='http://127.0.0.1:8000/v1'), denied=True)
    elif key == 'diagnostics':
        team(origin, 'debug_status', denied=True)
    elif key == 'team':
        team(origin, 'relay_status', denied=True)
        require(not team(origin, 'settings')['internet']['running'], 'Unexpected network helper')
    elif key == 'tasks':
        team(origin, 'decision', board=BOARD, decision='record', text='Не записывать', denied=True)
    # Notifications have no public write endpoint. Their bridge flag is verified at startup.


def smoke(profile):
    with profile.host(profile.verify()) as origin:
        ids, grant = seed(origin)
        check_thread(origin, ids)
    for cycle in range(20):
        key = OTHERS[cycle % len(OTHERS)]
        disabled = ['discussions', key]
        removed = ['discussions'] if cycle == 0 else []
        for name in disabled:
            profile.plugins('remove' if name in removed else 'disable', id='atlas.' + name)
        with profile.host(profile.verify(disabled, removed)) as origin:
            check_disabled(origin, key, ids, grant)
        profile.check_rows(ids)
        if key == 'tools':
            profile.legacy(denied=True)
        profile.enable(disabled)
        with profile.host(profile.verify()) as origin:
            check_thread(origin, ids)
            tool_context(origin, grant)
            reply = team(origin, 'message', board=BOARD, thread=ids[0], text=f'Проверка {cycle + 1}')
            ids.append(reply['id'])
            check_thread(origin, ids)
            if key == 'team':
                team(origin, 'internet_start', host=True, consent=True)
                require(team(origin, 'settings')['internet'].get('test_port'), 'Missing loopback network helper')
                team(origin, 'internet_stop')
        profile.check_rows(ids)
        print(f'PASS cycle {cycle+1}/20: discussions + {key}, clean exit', flush=True)
    profile.legacy(denied=False)
    print('PASS 20 cycles, one pin, 21 replies, no duplicate writes, preserved tool grant, clean process groups')


def upgrade(profile):
    # Build a successor registry with updated package pins next to copies of the
    # real bundle's packages. Never mutate or re-sign the supplied application.
    profile.plugins('disable', id='atlas.tools')
    profile.plugins('remove', id='atlas.discussions')
    disabled = ['tools', 'discussions']
    profile.verify(disabled, ['discussions'])
    staged = profile.scratch / 'upgrade'
    resources = staged / 'Resources'
    resources.mkdir(parents=True)
    target = staged / 'build'
    env = dict(os.environ, CARGO_TARGET_DIR=str(target))
    changed = {}
    for key in (*PANELS, *SERVICES, *SECTIONS):
        name = f'atlas.{key}.atlasplugin'
        raw = (profile.contents / 'Resources' / name).read_bytes()
        if key in disabled:
            data = json.loads(raw)
            version, patch = data['manifest']['version'].rsplit('.', 1)
            data['manifest']['version'] = version + '.' + str(int(patch) + 1)
            raw = json.dumps(data, ensure_ascii=False).encode()
            changed['atlas.' + key] = hashlib.sha256(raw).hexdigest()
        (resources / name).write_bytes(raw)
        env[f'ATLAS_{key.upper()}_HASH'] = hashlib.sha256(raw).hexdigest()
    args = ['cargo', 'build', '--locked', '--offline', '--quiet', '--manifest-path', ROOT / 'core/Cargo.toml']
    if profile.plugins('catalog')['sandbox']:
        args += ['--features', 'plugin-dev']
    subprocess.run(args, cwd=ROOT, env=env, check=True, timeout=180)
    profile.core = staged / 'MacOS/atlas-core'
    profile.core.parent.mkdir()
    shutil.copy2(target / 'debug/atlas-core', profile.core)
    profile.verify(disabled, ['discussions'])
    plan = profile.plugins('plan', ids=list(changed))
    require({row['manifest']['id']: row['hash'] for row in plan} == changed, 'Updated packages not loaded')
    profile.enable(disabled)
    profile.verify()
    print('PASS changed bundle pins preserve disabled Tools and removed Discussions, then restore both')


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('app', type=Path)
    parser.add_argument('--upgrade', action='store_true', help='Build a temporary next core using cached dependencies')
    options = parser.parse_args()
    with tempfile.TemporaryDirectory(prefix='atlas-services-') as name:
        profile = Profile(options.app.resolve(strict=True) / 'Contents', Path(name).resolve())
        smoke(profile)
        if options.upgrade:
            upgrade(profile)
