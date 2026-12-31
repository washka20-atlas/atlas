"""Exercise the actual minimal shell with one throwaway profile and no personal data."""
import argparse
from contextlib import closing
import os
from pathlib import Path
import runpy
import sqlite3
import subprocess
import tempfile

CHECKS = Path(__file__).parent.resolve()
build_probe = runpy.run_path(str(CHECKS/'macos-smoke.py'))['build_probe']
args = argparse.ArgumentParser()
args.add_argument('app',type=Path)
group = args.add_mutually_exclusive_group(required=True)
group.add_argument('--live',action='store_true')
group.add_argument('--packages',type=Path)
options = args.parse_args()
app = options.app.resolve(strict=True)
source = (CHECKS/'manager-first-run.swift').read_text()
feed = source.split('@main @MainActor')[0]
with tempfile.TemporaryDirectory(prefix='atlas-clean-window-') as name:
    root = Path(name).resolve()
    home, state = root/'home',root/'profile'
    home.mkdir(mode=0o700)
    env = dict(HOME=str(home),CFFIXED_USER_HOME=str(home),ATLAS_STATE_DIR=str(state),
               ATLAS_TESTING='1',PATH='/usr/bin:/bin:/usr/sbin:/sbin',TMPDIR=str(root)+'/',LANG='ru_RU.UTF-8')
    launch = '\n'+feed+(CHECKS/'minimal-window.swift').read_text()
    binary = build_probe(root,app/'Contents/Resources/ROOT',launch)
    package = str(options.packages.resolve(strict=True)) if options.packages else '-'
    subprocess.run([binary,'live' if options.live else 'local',package,app.parent],
                   check=True,env=env,cwd=root,timeout=215)
    with closing(sqlite3.connect((state/'library.sqlite3').as_uri()+'?mode=ro',uri=True)) as db:
        assert db.execute("SELECT COUNT(*) FROM records WHERE space='items' AND json_extract(CAST(body AS TEXT),'$.kind')='board'").fetchone()==(1,)
    with closing(sqlite3.connect((state/'Plugins.sqlite3').as_uri()+'?mode=ro',uri=True)) as db:
        assert db.execute('SELECT (SELECT count(*) FROM packages)+(SELECT count(*) FROM workspace_packages)').fetchone()==(0,)
    print('PASS board retained, zero installed plugins')
