"""Run browser checks against disposable libraries, never the active desktop profile."""
from contextlib import contextmanager, ExitStack
import os
from pathlib import Path
import signal
import subprocess
import sys
import tempfile

ROOT = Path(__file__).resolve().parents[1]
ENGINE = os.environ.get('ATLAS_ENGINE', 'chromium')
COMMON = ['setup', 'lesson', 'updates', 'extensions', 'materials', 'missing-plugins', 'tasks', 'journey', 'retention', 'backups', 'thread-mentions', 'diagnostics', 'board-nav', 'live-canvas', 'library-memory', 'model-picker', 'workspace', 'locale', 'hub', 'host-hub', 'preferences', 'invite', 'team', 'conflicts', 'first-use', 'gestures', 'pages', 'page-render', 'notebook', 'motion',
          'screen-removal', 'sample-variant', 'library-home', 'project-flow', 'selective-export', 'service-plugins', 'delivery-status']
if os.environ.get('ATLAS_CORE_BINARY'):
    COMMON.extend(['library-plugin','hot-services'])
if os.environ.get('ATLAS_INTERNET_BINARY'):
    COMMON.append('internet')
CHROMIUM = ['library', 'library-actions', 'inline', 'review', 'check-appearance',
            'check-shared', 'workbench-shell', 'project-edges', 'project-lifecycle', 'scale']


@contextmanager
def host(profile):
    process = subprocess.Popen([sys.executable, '-B', 'macOS/host.py', '--state', str(profile),
                                '--root', str(ROOT), '--port', '0'],
                               cwd=ROOT, env=dict(os.environ,ATLAS_TESTING='1'), stdin=subprocess.PIPE, stdout=subprocess.PIPE, text=True)
    try:
        origin = process.stdout.readline().strip()
        if not origin.startswith('http://127.0.0.1:'):
            raise RuntimeError('Локальный сервер не вернул адрес')
        yield origin
    finally:
        process.stdin.close()
        try:
            process.wait(timeout=10)
        except subprocess.TimeoutExpired:
            process.terminate()
            process.wait()
        process.stdout.close()


def run(case, root):
    name = 'hub' if case == 'host-hub' else case
    script = ROOT / ('macOS' if name.startswith('check-') else 'checks') / (name + '.cjs')
    out = Path(os.environ.get('ATLAS_SHOTS', root)).resolve() / case
    out.mkdir(exist_ok=True, parents=True)
    env = dict(os.environ, ATLAS_TESTING='1', ATLAS_PYTHON=sys.executable, ATLAS_SHOTS=str(out),
               ATLAS_STATE_DIR=str(root/'state'), ATLAS_CHECK_DIR=str(root))
    if case in ('project-flow','project-lifecycle','review'):
        # MCP must see the same installation as the disposable host, never the developer's ~/Applications.
        home=root/'home'
        (home/'Applications').mkdir(parents=True)
        if os.environ.get('ATLAS_CORE_BINARY'):
            core=Path(os.environ['ATLAS_CORE_BINARY']).resolve(strict=True)
            bundle=core.parents[2]
            if bundle.suffix=='.app' and (bundle/'Contents/MacOS/Atlas').is_file():
                (home/'Applications/Атлас.app').symlink_to(bundle,target_is_directory=True)
        env.update(HOME=str(home),CFFIXED_USER_HOME=str(home))
    args = []
    with ExitStack() as stack:
        if case in ('setup', 'lesson', 'updates', 'extensions', 'host-hub', 'motion', 'workbench-shell', 'scale') or case.startswith('project-'):
            state = root / 'state'
            origin = stack.enter_context(host(state))
            if case.startswith('project-'):
                peer = stack.enter_context(host(root / 'second'))
                args = [origin, peer, out] if case == 'project-edges' else [origin, peer, state, out]
            elif case in ('setup','lesson','updates','extensions','host-hub'):
                args = [origin + '/library.html']
            elif case == 'motion':
                args = [origin]
            else:
                args = [origin, out, ENGINE]
        # У теста могут быть собственные процессы локальных служб.
        with subprocess.Popen(['node', script, *args], cwd=ROOT, env=env, start_new_session=True) as process:
            try:
                return process.wait(timeout=160)
            except BaseException:
                if process.poll() is not None:
                    raise
                os.killpg(process.pid, signal.SIGTERM)
                try:
                    process.wait(timeout=5)
                except subprocess.TimeoutExpired:
                    os.killpg(process.pid, signal.SIGKILL)
                raise


if __name__ == '__main__':
    guard = subprocess.run(['node', ROOT / 'checks/browser.cjs'])
    if guard.returncode:
        sys.exit(guard.returncode)
    failed = []
    cases = sys.argv[1:] or (COMMON + (CHROMIUM if ENGINE == 'chromium' else []))
    subprocess.run([sys.executable, '-B', ROOT / 'catalog.py'], check=True)
    for case in cases:
        print(f'>>> {case} ({ENGINE})', flush=True)
        if case not in COMMON + CHROMIUM:
            raise SystemExit('Нет такой проверки')
        with tempfile.TemporaryDirectory(prefix='atlas-check-') as folder:
            try:
                if run(case, Path(folder)):
                    failed.append(case)
            except subprocess.TimeoutExpired as error:
                print(f'{case} ({ENGINE}) не завершился за {error.timeout} с', file=sys.stderr, flush=True)
                failed.append(case)
    print(f'Пройдено {len(cases)-len(failed)} из {len(cases)}. Ошибки: {failed}', flush=True)
    sys.exit(bool(failed))
