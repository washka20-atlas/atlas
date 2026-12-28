"""Только локальные HTTP-ответы, одноразовые программы и синтетические исходники."""
import io
import json
import os
from pathlib import Path
import sys
import tempfile
import threading
import time
import unittest
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "macOS"))
import providers
import sandbox_changes


def ask(config, prompt="тест", secret="", cancel=None, step=None):
    return providers.ask(config, secret, prompt, cancel or threading.Event(), step or (lambda text: None))


class Handler(BaseHTTPRequestHandler):
    def log_message(self, *_):
        pass

    def do_GET(self):
        self.server.calls.append((self.path, self.headers, None))
        self.reply({"models": [{"name": "local"}]} if self.path == "/api/tags"
                   else {"data": [{"id": "test"}]})

    def do_POST(self):
        data = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
        self.server.calls.append((self.path, self.headers, data))
        self.server.received.set()
        if data["model"] == "slow":
            self.server.wait.wait(3)
        if data["model"] == "redirect":
            self.send_response(307)
            self.send_header("Location", "/unauthorized")
            self.end_headers()
        elif data["model"] == "error":
            self.reply({"error": self.headers.get("Authorization")}, 401)
        elif data["model"] == "malformed":
            self.reply({"choices": [None]})
        elif data["model"] == "tools":
            self.reply({"choices": [{"message": {"content": "не публиковать", "tool_calls": [{}]}}]})
        elif self.path == "/api/chat":
            self.reply({"message": {"content": "ответ", "thinking": "скрыто"}, "done": True,
                        "prompt_eval_count": 8, "eval_count": 5})
        elif self.path == "/v1/messages":
            self.reply({"content": [{"type": "thinking", "thinking": "скрыто"},
                                    {"type": "text", "text": "ответ"}],
                        "usage": {"input_tokens": 8, "output_tokens": 5}})
        else:
            self.reply({"choices": [{"message": {"content": "ответ"}}], "usage": {
                "prompt_tokens": 8, "completion_tokens": 5, "extra": "скрыто"}})

    def reply(self, body, status=200):
        self.send_response(status)
        self.end_headers()
        try:
            self.wfile.write(json.dumps(body).encode())
        except OSError:
            pass


class StreamTests(unittest.TestCase):
    def stream(self, kind, events, secret="", cancel=None):
        def wire(record):
            item = record if isinstance(record, str) else json.dumps(record, ensure_ascii=False)
            return (item + "\n") if kind == "ollama" else ("data: " + item + "\r\n\r\n")
        data = "".join(map(wire, events)).encode()
        self.seen = []
        return providers._streamed(kind, io.BytesIO(data), secret, time.monotonic() + 2,
                                   cancel or threading.Event(), lambda value, n: self.seen.append(value))

    def test_only_visible_text_reaches_preview_and_final(self):
        full = "<main>Привет</main>"
        for kind, stream in [
            ("openai", [
                {"choices":[{"index":0,"delta":{"reasoning_content":"private"}}]},
                {"choices":[{"delta":{"content":full}}]},
                {"choices":[{"delta":{},"finish_reason":"stop"}]},
                {"choices":[],"usage":{"prompt_tokens":2,"completion_tokens":4}},
                "[DONE]"]),
            ("anthropic", [
                {"type":"message_start","message":{"usage":{"input_tokens":2}}},
                {"type":"content_block_start","index":0,"content_block":{"type":"thinking"}},
                {"type":"content_block_delta","index":0,"delta":{"type":"thinking_delta","thinking":"private"}},
                {"type":"content_block_stop","index":0},
                {"type":"content_block_start","index":1,"content_block":{"type":"text","text":""}},
                {"type":"content_block_delta","index":1,"delta":{"type":"text_delta","text":full}},
                {"type":"content_block_stop","index":1},
                {"type":"message_delta","delta":{"stop_reason":"end_turn"},"usage":{"output_tokens":4}},
                {"type":"message_stop"}]),
            ("ollama", [
                {"message":{"thinking":"private","content":""},"done":False},
                {"message":{"content":full},"done":False},
                {"message":{"content":""},"done":True,"prompt_eval_count":2,"eval_count":4}]),
        ]:
            with self.subTest(kind=kind):
                result = self.stream(kind, stream)
                self.assertEqual(self.seen, [full])
                self.assertEqual(result, {"text":full,"usage":{"input_tokens":2,"output_tokens":4}})

    def test_incomplete_stream_tool_calls_hidden_content_and_secret(self):
        def delta(**fields):
            return {"choices":[{"delta":fields}]}
        for stream in [[delta(content="<p>partial")], [delta(content="<p>partial"), "[DONE]"],
                       [delta(content="<think>private</think>"), "[DONE]"],
                       [delta(tool_calls=[{}]), "[DONE]"], [delta(content="<p>abc"), delta(content="def"), "[DONE]"],
                       [{"choices":[{"delta":{"content":"<p>cut"},"finish_reason":"length"}]}, "[DONE]"]]:
            with self.subTest(stream=stream):
                with self.assertRaises(ValueError):
                    self.stream("openai", stream, "abcdef")
                self.assertFalse(any("private" in value or "abc" in value for value in self.seen))

    def test_stream_cancel_and_byte_budget(self):
        stopped = threading.Event()
        stopped.set()
        with self.assertRaisesRegex(ValueError, "отменён"):
            self.stream("ollama", [], cancel=stopped)
        with patch.object(providers, "_LIMIT", 40), self.assertRaisesRegex(ValueError, "слишком большой"):
            self.stream("ollama", [{"message":{"content":"x" * 100},"done":True}])
        sample = "<article>" + "x" * providers._DRAFT_LIMIT
        self.assertEqual(len(providers._visible_fragment(sample, "")), providers._DRAFT_LIMIT)


class HTTPTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        with patch("socket.getfqdn", return_value="localhost"):
            cls.server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        cls.server.received = threading.Event()
        cls.server.wait = threading.Event()
        cls.base = f"http://127.0.0.1:{cls.server.server_port}"
        threading.Thread(target=cls.server.serve_forever, daemon=True).start()

    @classmethod
    def tearDownClass(cls):
        cls.server.wait.set()
        cls.server.shutdown()
        cls.server.server_close()

    def setUp(self):
        self.server.calls = []
        self.server.received.clear()
        self.server.wait.clear()
        self.cfg = {"kind": "openai", "url": self.base, "model": "demo", "timeout": 3}

    def tearDown(self):
        self.server.wait.set()

    def test_discovery_validates_provider_catalogs_without_prompts(self):
        def read(kind, **response):
            with patch.object(providers, "_http", return_value=response) as http:
                catalog = providers.check(dict(self.cfg, kind=kind), "secret")
                self.assertIsNone(http.call_args.args[2])
                return catalog["models"]
        self.assertEqual(read("ollama", models=[{"name":"a:cloud"},{"name":"a-cloud"},
                      {"name":"ok:1"},{"name":"ok:1"},{"name":"bad","remote_host":"https://example.test"}]), ["ok:1"])
        self.assertEqual(read("openai", data=[{"id":"a"},{"id":"a"},{"id":"<img>"},{"id":"secret-v2"}]), ["a"])
        self.assertEqual(read("anthropic", data=[{"id":"name-2"},{"id":"name-1"}]), ["name-2","name-1"])

    def test_api_adapters(self):
        for kind, route in (("openai", "/v1/chat/completions"), ("anthropic", "/v1/messages"),
                            ("ollama", "/api/chat")):
            with self.subTest(kind=kind):
                cfg = dict(self.cfg, kind=kind)
                key = "test-only" if kind != "ollama" else ""
                models = providers.check(cfg, key)
                self.assertEqual(models["models"], ["local"] if kind == "ollama" else ["test"])
                self.assertIsNone(self.server.calls[-1][2])
                answer = ask(cfg, "не команда", key)
                self.assertEqual(answer, {"text": "ответ", "usage": {"input_tokens": 8, "output_tokens": 5}})
                path, headers, body = self.server.calls[-1]
                self.assertEqual(path, route)
                self.assertFalse(body["stream"])
                self.assertNotIn("tools", body)
                self.assertEqual(body["messages"], [{"role": "user", "content": "не команда"}])
                if kind == "anthropic":
                    self.assertEqual(headers["x-api-key"], key)
                    self.assertTrue(headers["anthropic-version"])
                elif kind == "openai":
                    self.assertEqual(headers["Authorization"], "Bearer " + key)
                else:
                    self.assertNotIn("Authorization", headers)

    def test_endpoint_rules(self):
        for url in ("http://example.org", "http://127.0.0.1.example.org", "http://127.0.0.1@evil.test",
                    "https://key@atlas.local", "file:///etc/hosts", "http://localhost:0", "https://host?q=123",
                    "http://localhost:80#data", "https://invalid:abc", "https://a\\@b"):
            with self.subTest(url=url), self.assertRaises(ValueError):
                providers.validate(dict(self.cfg, url=url))
        for values in ({"timeout": 301}, {"timeout": True}, {"kind": "other"}, {"model": "--danger"},
                       {"kind": "ollama", "url": "https://api.ollama.com"},
                       {"kind": "ollama", "model": "demo:cloud"}):
            with self.assertRaises(ValueError):
                providers.validate({**self.cfg, **values})
        with self.assertRaises(ValueError):
            ask(self.cfg, secret="bad\ninjection")
        self.assertEqual(self.server.calls, [])

    def test_no_retry_or_diagnostics_leak(self):
        for model in ("redirect", "error", "malformed", "tools"):
            count = len(self.server.calls)
            with self.assertRaises(ValueError) as error:
                ask(dict(self.cfg, model=model), secret="private-key-for-test")
            self.assertNotIn("private-key-for-test", str(error.exception))
            self.assertEqual(len(self.server.calls), count + 1)

    def test_rejected_request_releases_its_preview_without_waiting_for_cycle_collection(self):
        import gc
        import weakref
        def fail():
            def preview(html, count):
                self.fail('HTTP error text must never be shown in a preview')
            ref = weakref.ref(preview)
            try:
                providers.ask(dict(self.cfg, model='error'), '', 'x'*65536,
                              threading.Event(), lambda message: None, on_html=preview)
            except ValueError:
                return ref
            self.fail('Unexpected success')
        enabled = gc.isenabled()
        gc.disable()
        try:
            ref = fail()
            deadline = time.monotonic() + 1
            while ref() and time.monotonic() < deadline:
                time.sleep(.01)
            self.assertIsNone(ref())
        finally:
            if enabled:
                gc.enable()

    def test_cancel_before_and_during_send(self):
        cancel = threading.Event()
        with self.assertRaisesRegex(ValueError, "отменён"):
            ask(self.cfg, cancel=cancel, step=lambda _: cancel.set())
        self.assertFalse(self.server.calls)
        cancel.clear()
        waiter = threading.Thread(target=lambda: (self.server.received.wait(2), cancel.set()))
        waiter.start()
        start = time.monotonic()
        with self.assertRaisesRegex(ValueError, "отменён"):
            ask(dict(self.cfg, model="slow"), cancel=cancel)
        waiter.join()
        self.assertLess(time.monotonic() - start, 2)
        self.assertEqual(len(self.server.calls), 1)


_SCRIPT = """
import json, os, sys, time
args = sys.argv[1:]
if '--help' in args:
    print('--json --ephemeral --ignore-user-config --ignore-rules --skip-git-repo-check --sandbox '
          '--print --output-format --safe-mode --no-session-persistence --tools --disallowedTools '
          '--strict-mcp-config --mcp-config --disable-slash-commands --permission-mode')
    sys.exit(0)
assert os.getcwd() == os.environ['HOME']
assert 'OPENAI_API_KEY' not in os.environ
message = sys.stdin.read()
if message == 'wait':
    time.sleep(20)
if message == 'preferences':
    print('thread/start failed: Failed to synchronize managed preferences. hidden@example.test',file=sys.stderr)
    sys.exit(1)
if message == 'missing':
    print(json.dumps({'type':'error','message':'Not logged in: private diagnostics'}))
    sys.exit(1)
if message == 'error':
    print('hidden stderr',file=sys.stderr)
    sys.exit(1)
assert message not in args
if 'exec' in args:
    assert 'features.shell_tool=false' in args and 'read-only' in args and args[-1] == '-'
    print(json.dumps({'type':'item.completed','item':{'type':'reasoning','text':'hidden'}}))
    print(json.dumps({'type':'item.completed','item':{'type':'agent_message','text':message}}))
    print(json.dumps({'type':'turn.completed','usage':{'input_tokens':2}}))
else:
    assert args[args.index('--tools')+1] == '' and 'mcp__*' in args and '--safe-mode' in args
    assert args[args.index('--max-turns')+1] == '1'
    print(json.dumps({'subtype':'success','result':message,'usage':{'input_tokens':2}}))
"""


class CLITests(unittest.TestCase):
    def setUp(self):
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.temp = Path(directory.name).resolve()
        for kind in ("codex", "claude"):
            binary = self.temp / kind
            binary.write_text("#!" + sys.executable + "\n" + _SCRIPT)
            binary.chmod(0o700)
        self.cfg = {"kind": "codex", "path": str(self.temp / "codex"), "model": "demo", "timeout": 3}

    def synthetic(self, path, kind, work, authenticated):
        self.assertEqual(path, self.temp / kind)
        return [str(path)], {"HOME": str(work), "PATH": "/usr/bin:/bin", "PYTHONUTF8": "1"}

    def test_both_cli_formats(self):
        with patch.object(providers, "_sandbox", self.synthetic), patch.dict(os.environ, {"OPENAI_API_KEY": "test"}):
            for kind in ("codex", "claude"):
                cfg = dict(self.cfg, kind=kind, path=str(self.temp / kind))
                self.assertTrue(providers.check(cfg, "")["ok"])
                answer = ask(cfg, "ответ с кавычками '$HOME' && exit 5")
                self.assertEqual(answer, {"text": "ответ с кавычками '$HOME' && exit 5",
                                          "usage": {"input_tokens": 2}})

    def test_picker_reads_only_public_model_names_from_local_catalog(self):
        folder = self.temp / ".codex"
        folder.mkdir()
        (folder / "models_cache.json").write_text(json.dumps({
            "identity":"not for the UI","models":[
                {"slug":"atlas-a","visibility":"list","base_instructions":"private"},
                {"slug":"internal","visibility":"hide"},{"slug":"unlisted"},
                {"slug":"atlas-b","visibility":"list"},{"slug":"<tag>","visibility":"list"}]}))
        with patch.object(providers, "_sandbox", self.synthetic), patch.object(Path, "home", return_value=self.temp):
            listing=providers.check(dict(self.cfg, model=""), "")
        self.assertEqual(listing['models'], ["atlas-a","atlas-b"])
        self.assertNotIn("private",json.dumps(listing))
        self.assertNotIn("identity",json.dumps(listing))

    def test_claude_uses_the_native_home_without_granting_home_file_access(self):
        work=self.temp/'work'
        work.mkdir()
        with patch.object(providers.sys, "platform", "darwin"), patch.object(os, "access", return_value=True), \
             patch.object(providers, "_verify_claude") as verify:
            for authenticated in (False, True):
                args, env = providers._sandbox(self.temp/'claude', 'claude', work, authenticated)
                self.assertEqual(env["CLAUDE_CODE_TMPDIR"],str(work))
                self.assertEqual(env["HOME"],str(Path.home() if authenticated else work))
                self.assertNotIn("CLAUDE_CONFIG_DIR",env)
                self.assertNotIn("CLAUDE_CODE_OAUTH_TOKEN",env)
                self.assertNotIn(str(Path.home()),args[args.index("-p")+1])
                self.assertEqual("/usr/bin/security" in args[args.index("-p")+1],authenticated)
                # security reads the login keychain file itself, so the client needs this one path and nothing else in home.
                keychain=(Path.home()/"Library/Keychains/login.keychain-db").resolve()
                self.assertEqual(f"KEYCHAIN={keychain}" in args,authenticated)
                rules=[line for line in args[args.index("-p")+1].splitlines() if "KEYCHAIN" in line]
                self.assertEqual(rules,['(allow file-read* (literal (param "KEYCHAIN")))'] if authenticated else [])

            verify.assert_called_once_with(self.temp/'claude')
            self.assertEqual(env["USER"],env["LOGNAME"])
            args,_=providers._sandbox(self.temp/'claude','claude',work,True,offline=True)
            offline_profile=args[args.index("-p")+1]
            self.assertNotIn("network-outbound",offline_profile)
            self.assertIn(f"KEYCHAIN={keychain}",args)
            self.assertEqual([line for line in offline_profile.splitlines() if "KEYCHAIN" in line],rules)

    def test_claude_status_is_local_and_excludes_identity(self):
        config=dict(kind="claude",path=str(self.temp/'claude'))
        status={"email":"not-for-ui@example.invalid","authMethod":"claude.ai"}
        with patch.object(providers, "_sandbox", return_value=(["claude"],{})) as sandbox, \
             patch.object(providers, "_process") as request:
            for value in (True,False):
                request.return_value=json.dumps(dict(status,loggedIn=value))
                self.assertIs(providers.claude_login(config),value)
                self.assertEqual(request.call_args.args[0],["claude","--safe-mode","auth","status","--json"])
                self.assertTrue(sandbox.call_args.kwargs["offline"])
            request.return_value=json.dumps(dict(status,loggedIn="true"))
            with self.assertRaisesRegex(ValueError,"claude auth status"):
                providers.claude_login(config)
        with patch.object(providers.subprocess,"run") as verify:
            verify.return_value.returncode=1
            with self.assertRaisesRegex(ValueError,"подпись"):
                providers._verify_claude(self.temp/'claude')
        self.assertIn("claude auth login",providers._cli_problem("Not logged in", "claude"))

    def test_codex_preference_counters_are_read_only_and_scoped(self):
        with patch.object(providers.sys, "platform", "darwin"), patch.object(os, "access", return_value=True), \
             patch.object(Path, "home", return_value=self.temp), patch.object(providers, "_verify_claude"):
            def profile(kind, signed):
                args, _ = providers._sandbox(self.temp / kind, kind, self.temp, signed)
                return args[args.index("-p")+1]
            self.assertNotIn("apple.cfprefs", profile("claude", True))
            self.assertNotIn("apple.cfprefs", profile("codex", False))
            signed = profile("codex", True)
            self.assertNotIn("KEYCHAIN", signed)
            rule = next(line for line in signed.splitlines() if "apple.cfprefs" in line)
            self.assertTrue(rule.startswith("(allow ipc-posix-shm-read* "))
            self.assertIn(f'"apple.cfprefs.{os.getuid()}v1"', rule)
            self.assertIn('"apple.cfprefs.daemonv1"', rule)
            self.assertNotIn("write", rule)
            self.assertNotIn("name-prefix", rule)

    def test_cli_reports_a_fixed_reason_without_private_output(self):
        with patch.object(providers, "_sandbox", self.synthetic):
            for message, reason in (("preferences", "системные настройки Codex"), ("missing", "подтвердила вход")):
                with self.assertRaisesRegex(ValueError, reason) as error:
                    ask(self.cfg, message)
                self.assertNotRegex(str(error.exception), "hidden|private|@")
        for cause, reason in (("usage limit", "лимит"), ("model_not_found", "Модель"),
                              ("stream disconnected", "сеть"), ("unexpected argument", "версия CLI")):
            self.assertIn(reason, providers._cli_problem(cause))

    def test_cli_fails_closed(self):
        with patch.object(providers.sys, "platform", "unsupported"), patch.object(providers.subprocess, "Popen") as popen:
            with self.assertRaisesRegex(ValueError, "Изоляция"):
                ask(self.cfg)
            popen.assert_not_called()
        (self.temp / "codex").chmod(0o777)
        with self.assertRaisesRegex(ValueError, "права"):
            providers.check(self.cfg, "")

    def test_cli_timeout_and_error(self):
        with patch.object(providers, "_sandbox", self.synthetic):
            with self.assertRaisesRegex(ValueError, "истекло"):
                ask(dict(self.cfg, timeout=1), "wait")
            with self.assertRaises(ValueError) as error:
                ask(self.cfg, "error")
            self.assertNotIn("hidden stderr", str(error.exception))


class ProposalTests(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.folder = Path(tmp.name).resolve()
        self.root = self.folder / "src"
        (self.root / "pages").mkdir(parents=True)
        self.file = self.root / "pages/index.html"
        self.file.write_text("before\n")
        (self.root / "site.css").write_text("body {}")
        self.paths = ["pages/index.html", "site.css"]
        self.dest = self.folder / "review"

    def test_compare_files_outside_source(self):
        ctx = sandbox_changes.context(self.root, self.paths)
        self.assertEqual(ctx, sandbox_changes.context(self.root, self.paths[::-1]))
        preview = sandbox_changes.propose(str(self.root), self.paths, ctx["revision"],
                                          {"pages/index.html": "after\n"}, self.dest)
        self.assertEqual(preview["files"], ["pages/index.html"])
        self.assertEqual(self.file.read_text(), "before\n")
        self.assertEqual((self.dest / "original/pages/index.html").read_text(), "before\n")
        self.assertEqual((self.dest / "changed/pages/index.html").read_text(), "after\n")
        self.assertEqual((self.dest / "changed/site.css").read_text(), "body {}")
        self.assertIn("-before\n+after\n", preview["diff"])
        self.assertNotIn(str(self.root), preview["diff"])
        with self.assertRaises(ValueError):
            sandbox_changes.propose(self.root, self.paths, ctx["revision"], {"site.css": "new"}, self.dest)

    def test_deny_links_secrets_and_escapes(self):
        (self.root / "link.css").symlink_to(self.file)
        (self.root / "linked").symlink_to(self.root / "pages")
        (self.root / "hard.css").hardlink_to(self.root / "site.css")
        (self.root / "test.py").write_text("API_KEY='not-a-real-credential'")
        (self.root / "oversize.txt").write_text("x" * 100000)
        for name in ("../outside.txt", str(self.file), "link.css", "linked/index.html", "hard.css",
                     ".env", ".git/config", "test.py", "oversize.txt", "credentials.json"):
            with self.subTest(name=name), self.assertRaises(ValueError) as error:
                sandbox_changes.context(self.root, [name])
            self.assertNotIn(str(self.root), str(error.exception))

    def test_no_unapproved_or_stale_output(self):
        revision = sandbox_changes.context(self.root, self.paths)["revision"]
        for files in ({"../outside.html": "data"}, {"unknown.js": "content"}, {"site.css": "body {}"}):
            with self.assertRaises(ValueError):
                sandbox_changes.propose(self.root, self.paths, revision, files, self.dest)
        with self.assertRaises(ValueError):
            sandbox_changes.propose(self.root, self.paths, revision, {"site.css":"new"}, self.root / "review")
        self.file.write_text("updated")
        with self.assertRaisesRegex(ValueError, "изменились"):
            sandbox_changes.propose(self.root, self.paths, revision, {"site.css": "new"}, self.dest)
        self.assertFalse(self.dest.exists())


if __name__ == "__main__":
    unittest.main()
