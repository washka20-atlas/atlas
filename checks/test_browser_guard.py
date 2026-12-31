"""Verify every direct test entry without starting a browser or a server."""
from pathlib import Path
import os
import subprocess
import sys
import unittest

CHECKS = Path(__file__).parent.resolve()
GATE = CHECKS / 'browser.cjs'


class BrowserGuard(unittest.TestCase):
    def test_browser_launchers_share_the_guard(self):
        for folder in (CHECKS, CHECKS.parent / 'macOS'):
            for path in folder.glob('*.cjs'):
                if path == GATE:
                    continue
                text = path.read_text()
                self.assertNotIn('ATLAS_PLAYWRIGHT', text, path)
                if '.launch(' in text or '.launchServer(' in text:
                    self.assertIn('browser.cjs', text, path)

    def test_guard_runs_before_loading_playwright(self):
        # Substitute a harmless built-in module, so even a regression cannot start WebKit.
        env = dict(os.environ, ATLAS_PLAYWRIGHT='node:path', CODEX_SANDBOX='seatbelt')
        result = subprocess.run(['node', '-e', "require('./browser.cjs').basename('/')"],
                                cwd=CHECKS, env=env, text=True, capture_output=True, timeout=10)
        if sys.platform == 'darwin':
            self.assertNotEqual(result.returncode, 0)
            self.assertIn('Seatbelt', result.stderr)
        else:
            self.assertEqual(result.returncode, 0, result.stderr)
