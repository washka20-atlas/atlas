"""MCP v1, only disposable profiles. Never run or focus the desktop application."""
import json
import os
import plistlib
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest
from unittest.mock import patch

import library_mcp
import mcp

COMMAND = 'dev.sample.export'
HASH = 'a' * 64
SELECTION = dict(document='abc', screen='one', title='Кнопка', revision=1)
ACTION = dict(command=COMMAND, input='selection', result='text',
              errors=['denied', 'stale', 'unavailable', 'failed'], permissions=['selection.read'],
              effect='read', background=True, places=['selection', 'palette'])
PACKAGE = dict(id='dev.sample', sha256=HASH, descriptor=dict(api=1, id='dev.sample', sha256=HASH,
               actions=[ACTION]), manifest=dict(id='dev.sample', panel='selection',
               permissions=['selection.read'], commands=[dict(id=COMMAND, title='Экспорт')]))
SOURCE = """window.atlasExecute = (command,input) => {
 if (typeof process !== 'undefined' || typeof require !== 'undefined' || typeof fetch !== 'undefined'
     || typeof document !== 'undefined' || typeof $ !== 'undefined' || typeof ObjC !== 'undefined')
     throw Error('host exposed');
 return command + ' ' + input.title;
};"""


class Background(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name).resolve()
        for setting in (patch.dict(os.environ, HOME=str(self.root), ATLAS_STATE_DIR=str(self.root)),
                        patch.object(mcp, 'ROOT', self.root),
                        patch.object(library_mcp, 'installed_core', return_value=self.root/'atlas-core'),
                        patch.object(library_mcp, 'plugin_request', self.core)):
            setting.start()
            self.addCleanup(setting.stop)
        self.enabled = self.active = True
        self.source = SOURCE

    def core(self, database, action, **args):
        self.assertEqual(database, self.root/'library.sqlite3')
        if action == 'services':
            return dict(tools=self.enabled, discussions=False)
        if action == 'inspect':
            self.assertEqual(args, {k: v for k, v in SELECTION.items() if k != 'title'})
            return SELECTION
        self.assertTrue(args['mcp'])
        if action == 'extensions':
            return [PACKAGE] if self.active else []
        self.assertEqual(action, 'extension')
        self.assertEqual((args['id'], args['sha256']), (PACKAGE['id'], HASH))
        return dict(PACKAGE, js=self.source, css='')

    def request(self, name=None, **args):
        message = dict(jsonrpc='2.0', id=2, method='tools/list')
        if name:
            message.update(method='tools/call', params=dict(name=name, arguments=args))
        return mcp.respond(message)['result']

    def tools(self):
        return {t['name']: t for t in self.request()['tools']}

    def denied(self, name, code, **args):
        result = self.request(name, **args)
        self.assertTrue(result['isError'])
        error = json.loads(result['content'][0]['text'])
        self.assertEqual(error['code'], code, result)
        self.assertTrue(error['next'])

    def test_revoked_while_waiting_for_workspace_lock(self):
        (self.root/'screens.json').write_text('{"screens":[]}')
        def revoke(*args):
            self.enabled=False
        with patch.object(mcp.fcntl,'flock',side_effect=revoke):
            self.denied('put_screen','denied',id='one',html='<p>forbidden</p>')
        self.assertFalse((self.root/'screens/one.html').exists())

    def test_hot_unload_and_permission_revocation(self):
        tools = self.tools()
        self.assertIn(COMMAND, tools)
        self.assertNotIn('show_screen', tools)
        self.assertNotIn('get_review_context', tools)
        self.assertNotIn('mark_comment_ready', tools)
        self.active = False
        self.assertNotIn(COMMAND, self.tools())
        self.denied(COMMAND, 'unavailable', **SELECTION)
        self.active = True
        self.assertEqual(self.tools(), tools)
        self.enabled = False
        self.assertEqual(self.tools(), {})
        self.denied(COMMAND, 'denied', **SELECTION)
        self.denied('library_create', 'denied', title='Board', screens=[dict(id='id', html='x')])
        self.assertFalse((self.root/'library.sqlite3').exists())

    def test_no_ui_even_for_stale_clients(self):
        with patch.object(subprocess, 'run', side_effect=AssertionError('unexpected process')):
            self.denied('show_screen', 'manual', mode='fit')
            self.denied('get_browser_url', 'unavailable')
            (self.root/'mcp.json').write_text('{"mode":"app-only"}')
            self.assertEqual(self.tools(), {})
            self.denied('library_list', 'unavailable')
            self.assertFalse((self.root/'canvas-command.json').exists())

    def test_strict_contract(self):
        for args in [dict(SELECTION, revision=True), dict(SELECTION, screen=''), dict(SELECTION, extra=True),
                     dict(SELECTION, revision=2**53), dict(SELECTION, document='shared-x')]:
            self.denied(COMMAND, 'invalid', **args)
        self.denied(COMMAND, 'stale', **dict(SELECTION, title='другое'))
        for invalid in [dict(background=False, reason='Нужно окно'), dict(permissions=['document.write']),
                        dict(effect='write'), dict(errors=[]), dict(input='document'), dict(result='html')]:
            with patch.dict(ACTION, invalid):
                self.assertNotIn(COMMAND, self.tools())

    @unittest.skipUnless(sys.platform == 'darwin', 'JavaScriptCore')
    def test_isolated_sdk_executor(self):
        result = self.request(COMMAND, **SELECTION)
        self.assertEqual(result['structuredContent'], dict(text=COMMAND + ' Кнопка'))
        for source in ['() => ({text:"secret"})', '() => "a".repeat(65537)', '() => {throw Error("x")}']:
            self.source = 'window.atlasExecute=' + source
            self.denied(COMMAND, 'failed', **SELECTION)

    @unittest.skipUnless(sys.platform == 'darwin', 'JavaScriptCore')
    def test_timeout_and_late_result(self):
        self.source = 'window.atlasExecute=()=>{while(true){}}'
        self.denied(COMMAND, 'failed', **SELECTION)
        with patch('mcp_runtime.run', side_effect=self.revoke):
            self.denied(COMMAND, 'denied', **SELECTION)

    def revoke(self, *args):
        self.enabled = False
        return 'stale'

    def test_idle_process_and_modes(self):
        with patch.dict(os.environ, HOME=str(self.root)), patch.object(mcp, 'IDLE_SECONDS', 0):
            session = mcp.Session()
            self.addCleanup(session.close)
            self.assertIsNone(session.process)
            request = b'{"id":1,"method":"tools/call","params":{"name":"library_list"}}'
            session.handle(request)
            child = session.process
            self.assertIsNone(child.poll())
            session.refresh()
            self.assertIsNotNone(child.poll())
            config = self.root/'mcp.json'
            config.write_text('{"mode":"always"}')
            session.refresh()
            warm = session.process
            session.refresh()
            self.assertIsNone(warm.poll())
            config.write_text('{"mode":"app-only"}')
            session.refresh()
            self.assertIsNotNone(warm.poll())
            self.assertTrue(session.handle(request)['result']['isError'])
            self.assertIsNone(session.process)
            with patch('desktop_link.running_origin', return_value='http://127.0.0.1:8080'):
                session.refresh()
                self.assertIsNone(session.process.poll())
            session.refresh()
            self.assertIsNone(session.process)

    def test_refuse_registry_without_core_and_preserve_legacy(self):
        app = self.root/'Applications/Atlas.app/Contents'
        (app/'MacOS').mkdir(parents=True)
        (app/'MacOS/Atlas').touch()
        (app/'Info.plist').write_bytes(plistlib.dumps(dict(CFBundleIdentifier='local.artifactcanvas.Atlas',
                                                          CFBundleExecutable='Atlas', CFBundleShortVersionString='0.4.9')))
        with patch.object(library_mcp, 'installed_core', return_value=None):
            tools = self.tools()
            self.assertIn('library_read', tools)
            self.assertNotIn('library_edit', tools)
            self.assertNotIn('library_undo', tools)
            self.denied('library_edit', 'unavailable')
            (self.root/'Plugins.sqlite3').touch()
            self.assertEqual(self.tools(), {})
            self.denied('library_list', 'denied')

    def test_mid_flight_reload(self):
        with patch('mcp_runtime.run', side_effect=lambda *args: (self.root/'Plugins.sqlite3').write_text('new')):
            self.denied(COMMAND, 'stale', **SELECTION)
