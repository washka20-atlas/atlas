"""Measure only an isolated --safe-mode shell, never a user's running process."""
import os
from pathlib import Path
import re
import subprocess
import sys
import tempfile
import time

binary = Path(sys.argv[1]).resolve() / 'Contents/MacOS/Atlas'
with tempfile.TemporaryDirectory() as home:
    state = Path(home).resolve() / 'state'
    state.mkdir()
    env = dict(os.environ, HOME=home, CFFIXED_USER_HOME=home, ATLAS_STATE_DIR=str(state), ATLAS_TESTING='1')
    app = subprocess.Popen([binary, '--safe-mode'], env=env, cwd=home, stdin=subprocess.DEVNULL)
    try:
        start = time.monotonic()
        for second in (5, 60, 120, 180, 240, 300):
            time.sleep(max(0, start + second - time.monotonic()))
            if app.poll() is not None:
                raise RuntimeError('Окно восстановления завершилось раньше времени')
            rss = int(subprocess.check_output(['ps','-p',str(app.pid),'-o','rss='])) / 1024
            children = subprocess.run(['pgrep','-P',str(app.pid)],capture_output=True,check=False)
            if children.returncode != 1 or any((state/key).exists() for key in ('library.sqlite3','address.json','Local')):
                raise RuntimeError('Автономная оболочка запустила дочерний процесс или создала библиотеку')
            summary = subprocess.check_output(['vmmap','-summary',str(app.pid)],text=True,timeout=12)
            # Use the same physical footprint as earlier #9 measurements. RSS also includes shared mappings.
            value, unit = re.search(r'(?m)^Physical footprint:\s+([\d.]+)([KMG])',summary).groups()
            footprint = float(value) * {'K':1/1024, 'M':1, 'G':1024}[unit]
            print(f'{second}s footprint {footprint:.1f} MiB, RSS {rss:.1f} MiB, no children, no library',flush=True)
        if footprint > 100:
            raise RuntimeError('Потребление памяти через пять минут превысило 100 МиБ')
    finally:
        if app.poll() is None:
            app.terminate()
            app.wait(timeout=10)
