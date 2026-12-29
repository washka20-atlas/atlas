"""Парная проверка протокола с временными устройствами и локальным бинарником."""

import base64
import json
import os
from pathlib import Path
import secrets
import socket
import subprocess
import sys
import tempfile
import threading
import time
import unittest
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "macOS"))

from direct import Direct, addresses
from transport import (
    Relay, RelayError, combine, device, invite_link, pack, pack_presence,
    parse_invite, unpack, unpack_presence, words,
)


class TransportTests(unittest.TestCase):
    def setUp(self):
        self.alice, self.bob = secrets.token_bytes(32), secrets.token_bytes(32)
        self.owner, self.member = device(self.alice), device(self.bob)
        self.project, self.invite = secrets.token_hex(16), secrets.token_hex(16)
        self.token, self.other = secrets.token_hex(32), secrets.token_hex(32)

    def serve(self):
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        server = Direct(Path(directory.name), Path(os.environ["ATLAS_RELAY_BINARY"]), "127.0.0.1", 0)
        self.addCleanup(server.stop)
        details = server.start()
        self.assertEqual(len(details["pin"]), 64)
        return server, details

    def test_personal_workspace_defers_certificate_library(self):
        subprocess.run([sys.executable, "-B", "-I", "-c",
                        "import sys; sys.path[:0]=['macOS','.']; import collaboration; "
                        "assert 'cryptography.x509' not in sys.modules"],
                       cwd=Path(__file__).resolve().parents[1], check=True, timeout=15)

    def test_two_profiles_with_pinned_tls(self):
        server, details = self.serve()
        code = server.pair()
        wrong = Relay(details["url"], self.other, "1" * 64)
        with self.assertRaises(RelayError) as error:
            wrong.call("pair", device=self.member, code=code)
        self.assertEqual(error.exception.code, "pin")
        with self.assertRaises(RelayError):
            with wrong.stream(self.project):
                self.fail("Принят неверный отпечаток")
        owner = Relay(token=self.token, **details)
        owner.call("pair", device=self.owner, code=code)
        owner.call("create", project=self.project)
        owner.call("invite", project=self.project, role="editor", invite=self.invite)
        link = invite_link(**details, project=self.project, invite=self.invite, owner=self.owner, role="editor")
        entry = parse_invite(link)
        editor = Relay(entry["url"], self.other, entry["pin"])
        reply = editor.call("join", project=entry["project"], invite=entry["invite"], device=self.member)
        self.assertEqual(reply, {"owner": self.owner, "role": "editor"})
        pending = owner.call("status", project=self.project)
        a = words(self.project, self.invite, self.owner, pending["pending"])
        b = words(entry["project"], entry["invite"], reply["owner"], self.member)
        self.assertEqual(a, b)
        self.assertEqual(len(a.split()), 4)
        with self.assertRaises(RelayError) as error:
            editor.call("pull", project=self.project, after=0)
        self.assertEqual(error.exception.status, 403)
        owner.call("accept", project=self.project, device=self.member)
        event = {"message": "Сохраняем обе версии", "position": [3, 5]}
        part, = pack(self.alice, self.member, self.project, 1, event)
        with editor.stream(self.project) as channel:
            with self.assertRaises(TimeoutError):
                channel.recv(timeout=0.01)
            sent = owner.call("push", project=self.project, epoch=1, **part)
            self.assertEqual(sent, {"seq": 1})
            frame = json.loads(channel.recv(timeout=3))
            self.assertEqual(frame["type"], "event")
            result = combine([unpack(self.bob, self.owner, self.project, 1, frame)])
            self.assertEqual(result, event)
            body = pack_presence(self.alice, self.member, self.project, 1, {"x": 20, "y": 45})
            owner.call("presence", project=self.project, epoch=1, body=body)
            cursor = json.loads(channel.recv(timeout=3))
            self.assertEqual(unpack_presence(self.bob, self.owner, self.project, 1, cursor["body"]), {"x": 20, "y": 45})
        server.stop()
        with self.assertRaises(RelayError):
            editor.call("status", project=self.project)
        self.assertEqual(server.start(), details)
        self.assertEqual(owner.call("push", project=self.project, epoch=1, **part), sent)
        events = editor.call("pull", project=self.project, after=0)["events"]
        self.assertEqual(len(events), 1)
        self.assertEqual(combine([unpack(self.bob, self.owner, self.project, 1, events[0])]), event)
        owner.call("revoke", project=self.project, device=self.member)
        with self.assertRaises(RelayError):
            editor.call("pull", project=self.project, after=0)

    def test_loopback_multipart_and_resume(self):
        binary = Path(os.environ["ATLAS_RELAY_BINARY"]).resolve()
        with tempfile.TemporaryDirectory() as directory:
            with socket.socket() as test:
                test.bind(("127.0.0.1", 0))
                address = f"127.0.0.1:{test.getsockname()[1]}"
            url = "http://" + address
            env = {"ATLAS_LISTEN": address, "ATLAS_DATA_DIR": directory, "ATLAS_PUBLIC_URL": url}
            with subprocess.Popen([binary, "serve"], env=env) as child:
                try:
                    until = time.monotonic() + 5
                    while not (Path(directory) / "control.sock").exists():
                        self.assertIsNone(child.poll())
                        self.assertLess(time.monotonic(), until)
                        time.sleep(0.01)
                    paired = json.loads(subprocess.check_output([binary, "pair"], env=env, timeout=4))
                    owner, guest = Relay(url, self.token), Relay(url, self.other)
                    owner.call("pair", device=self.owner, code=paired["code"])
                    owner.call("create", project=self.project)
                    owner.call("invite", project=self.project, role="editor", invite=self.invite)
                    guest.call("join", project=self.project, invite=self.invite, device=self.member)
                    owner.call("accept", project=self.project, device=self.member)
                    event = {"html": "аб" * 900_000}
                    packets = pack(self.alice, self.member, self.project, 1, event)
                    with guest.stream(self.project) as channel:
                        for packet in packets:
                            owner.call("push", project=self.project, epoch=1, **packet)
                        self.assertEqual(json.loads(channel.recv(timeout=3)), {"type": "changed"})
                    parts, after = [], 0
                    for _ in packets:
                        page = guest.call("pull", project=self.project, after=after)
                        self.assertEqual(len(page["events"]), 1)
                        item = page["events"][0]
                        after = item["seq"]
                        parts.append(unpack(self.bob, self.owner, self.project, item["epoch"], item))
                    self.assertEqual(len(parts), 2)
                    self.assertEqual(combine(parts), event)
                    lock = {"project": self.project, "epoch": 1, "target": secrets.token_hex(16),
                            "lease": secrets.token_hex(16)}
                    guest.call("lock", **lock)
                    part, = pack(self.bob, self.owner, self.project, 1, {"complete": True})
                    ack = guest.call("push", **lock, **part)
                    guest.call("unlock", **lock)
                    self.assertEqual(guest.call("push", **lock, **part), ack)
                finally:
                    child.terminate()
                    child.wait(timeout=5)

    def test_multipart_authentication(self):
        event = {"data": "Пример" * 300_000}
        packets = pack(self.alice, self.member, self.project, 3, event)
        self.assertGreater(len(packets), 1)
        self.assertTrue(all(len(item["body"]) <= 4 << 20 for item in packets))
        received = [dict(p, device=self.owner) for p in packets]
        parts = [unpack(self.bob, self.owner, self.project, 3, p) for p in received]
        self.assertEqual(combine(parts[::-1]), event)
        own = [unpack(self.alice, self.member, self.project, 3, p) for p in received]
        self.assertEqual(parts, own)
        for group in (parts[:-1], [parts[0], parts[0]], [parts[0], dict(parts[1], data=b"x")], []):
            with self.assertRaises(ValueError):
                combine(group)
        first = received[0]
        body = bytearray(base64.b64decode(first["body"]))
        body[-1] ^= 1
        for changes in ({"op": self.invite}, {"device": self.member}, {"body": "!!"},
                        {"body": base64.b64encode(body).decode()}, {"epoch": 2}):
            with self.assertRaises(ValueError):
                unpack(self.bob, self.owner, self.project, 3, dict(first, **changes))
        with self.assertRaises(ValueError):
            unpack(self.bob, self.owner, self.invite, 3, first)
        with self.assertRaises(ValueError):
            unpack(self.bob, self.owner, self.project, 4, first)
        with self.assertRaises(ValueError):
            unpack(secrets.token_bytes(32), self.owner, self.project, 3, first)


    def test_progress_preserves_block_boundaries_and_detects_interruption(self):
        from io import BytesIO
        from transport import _blocks, _response, TRANSFER_BLOCK

        data = {"text": "р" * (TRANSFER_BLOCK + 3)}
        body = json.dumps(data, ensure_ascii=False).encode()
        writes = []
        chunks = list(_blocks(body, lambda n, size: writes.append((n, size))))
        self.assertEqual(b"".join(chunks), body)
        self.assertTrue(all(0 < len(chunk) <= TRANSFER_BLOCK for chunk in chunks))
        self.assertEqual(writes[-1], (len(body), len(body)))
        for length in (len(body), None):
            reader = BytesIO(body)
            reader.length, reader.status = length, 200
            reads = []
            self.assertEqual(_response(reader, lambda n, size: reads.append((n, size))), data)
            self.assertEqual(reads[0], (TRANSFER_BLOCK, length))
            self.assertEqual(reads[-1], (len(body), length))
        reader = BytesIO(body[:-4])
        reader.length, reader.status = len(body), 200
        with self.assertRaises(RelayError) as caught:
            _response(reader, lambda *_: None)
        self.assertEqual(caught.exception.code, "interrupted")

    def test_record_prefix_is_bound_to_the_same_encrypted_body(self):
        import hashlib
        from io import BytesIO
        from pull_cache import Download, initialize, saved
        from team_store import Store

        with tempfile.TemporaryDirectory() as home:
            store=Store(Path(home)/'test.db')
            info=dict(board='local',project=self.project,epoch=3,cursor=7)
            with store.db() as db:
                initialize(db)
                db.execute("""INSERT INTO team_rooms(board,project,epoch,cursor,state,owner,role,server)
                    VALUES('local',?,3,7,'receiving',?,'editor','test')""",(self.project,self.owner))
                download=Download(store,db,info)
            packet,=pack(self.alice,self.member,self.project,3,dict(html='x'*600_000))
            raw=packet['body'].encode()
            key=f"1 3 8 {packet['op']} {self.owner} {len(raw)} {hashlib.sha256(raw).hexdigest()}"
            def response(header,body,expected):
                reply=BytesIO(body)
                reply.length,reply.status=expected,200
                reply.getheader=lambda field:header if field=='X-Atlas-Record' else None
                return reply
            offset=123456
            with self.assertRaises(RelayError) as caught:
                download.read(response(key+' 0 8',raw[:offset],len(raw)),None)
            self.assertEqual(caught.exception.code,'interrupted')
            download.checkpoint()
            with store.db(False) as db:
                self.assertEqual(saved('local',db)['offset'],offset)
                download=Download(store,db,info)
            self.assertEqual(download.request(),f'{key} {offset}')
            header=download.request()+' 9'
            rest=raw[offset:]
            for bad in (header.replace('1 3 8','1 4 8'),header.replace('1 3 8','1 3 9'),
                        header.replace(packet['op'],self.invite),header.replace(self.owner,self.member),
                        key+' 1 9',key+f' {offset} 6',header+' 1'):
                with self.assertRaises(RelayError) as caught:
                    download.read(response(bad,rest,len(rest)),None)
                self.assertEqual(caught.exception.code,'protocol')
            with self.assertRaises(RelayError):
                download.read(response(header,rest,len(rest)+1),None)
            with self.assertRaises(RelayError):
                download.read(response(header,rest[:-1]+(b'A' if rest[-1:]!=b'A' else b'B'),len(rest)),None)
            with store.db(False) as db:download=Download(store,db,info)
            reads=[]
            result=download.read(response(header,rest,len(rest)),lambda n,total:reads.append((n,total)))
            self.assertGreater(reads[0][0],offset)
            self.assertEqual(reads[-1],(len(raw),len(raw)))
            self.assertEqual(result['latest'],9)
            self.assertEqual(result['events'][0]['body'],packet['body'])
            with store.db(False) as db:download=Download(store,db,info)
            page=json.dumps(result).encode()
            relay=Relay("http://127.0.0.1:8417",self.token)
            with patch.object(relay,'_connection') as connection:
                connection.return_value.getresponse.return_value=response(None,page,len(page))
                legacy=relay.call('pull',project=self.project,after=7,download=download)
                self.assertEqual(legacy,result)
                self.assertEqual(download.request(),'1')
            with store.db(False) as db:self.assertIsNone(saved('local',db))
            with self.assertRaises(RelayError):
                download.read(response(key+' 0 8',raw[:offset],len(raw)),None)
            download.checkpoint()
            with store.db() as db:
                db.execute('UPDATE team_downloads SET updated=0')
                initialize(db)
                self.assertIsNone(saved('local',db))
                self.assertIsNone(db.execute('SELECT 1 FROM team_downloads').fetchone())

    def test_links_and_fingerprints(self):
        values = dict(url="https://relay.example", project=self.project, invite=self.invite,
                      owner=self.owner, role="editor", pin="")
        raw = invite_link(**values)
        self.assertTrue(raw.startswith("atlas://invite#"))
        self.assertEqual(parse_invite(" " + raw + "\n"), values)
        args = [self.project, self.invite, self.owner, self.member]
        original = words(*args)
        for index in range(4):
            updated = list(args)
            updated[index] = secrets.token_hex(len(updated[index]) // 2)
            self.assertNotEqual(words(*updated), original)
        for link in ("", "atlas://invite#e30", raw + "?x=1", raw + "#test", raw.replace("atlas:", "https:"),
                     raw.replace("invite", "accept"), "atlas://invite#" + "a" * 2048):
            with self.assertRaises(ValueError):
                parse_invite(link)
        for change in ({"project": "abc"}, {"invite": 12}, {"role": "owner"}, {"pin": "x"},
                       {"url": "http://example.org"}, {"url": "https://a:b@example.org"}):
            with self.assertRaises(ValueError):
                invite_link(**{**values, **change})
        self.assertEqual(Relay("HTTPS://EXAMPLE.ORG/", self.token).url, "https://example.org")
        for host in ("https://@example.org", "https://example.org?x",
                     "http://192.168.10.1", "http://localhost", "https://host:0", "https://[::1]wrong:44",
                     "file:///tmp", "https://example.org#foo", "https://example.org\n", "https://example.org/path"):
            with self.subTest(host=host):
                with self.assertRaises(RelayError):
                    Relay(host, self.token)
        with self.assertRaises(ValueError):
            Relay(values["url"], self.token + "\r\nEvil: true")
        with self.assertRaises(ValueError):
            Relay("http://127.0.0.1:8417", self.token, self.other)

    def test_internet_links_require_a_pin_and_local_route(self):
        url='iroh://'+self.owner+':44000'
        args=dict(url=url, project=self.project, invite=self.invite,owner=self.owner,role='editor',pin=self.token)
        self.assertEqual(parse_invite(invite_link(**args)),args)
        for changes in ({'url':'iroh://example.org:443'},{'url':url+'/x'},{'url':url+'#'},{'pin':''},
                        {'url':'iroh://'+self.owner},{'url':'iroh://'+self.owner+':65536'}):
            with self.assertRaises(ValueError):invite_link(**{**args,**changes})
        with self.assertRaises(RelayError):Relay(url,self.other,self.token)
        with self.assertRaises(RelayError):Relay('https://example.org',self.other,forward_port=9000)
        with self.assertRaises(RelayError):Relay(url,self.other,self.token,forward_port=-1)

    def test_presence_is_short_lived_and_separate(self):
        details = self.alice, self.member, self.project, 1
        data = {"x": 1, "y": 2}
        with patch("transport.time.time", return_value=100):
            body = pack_presence(*details, data)
            self.assertEqual(unpack_presence(self.bob, self.owner, self.project, 1, body), data)
            with self.assertRaises(ValueError):
                unpack_presence(self.bob, self.owner, self.project, 2, body)
            with self.assertRaises(ValueError):
                unpack_presence(self.alice, self.member, self.project, 1, body)
            with self.assertRaises(ValueError):
                unpack(self.bob, self.owner, self.project, 1, {"device": self.owner, "op": self.invite, "body": body})
            part, = pack(*details, data)
            with self.assertRaises(ValueError):
                unpack_presence(self.bob, self.owner, self.project, 1, part["body"])
        with patch("transport.time.time", return_value=160):
            with self.assertRaises(ValueError):
                unpack_presence(self.bob, self.owner, self.project, 1, body)
        for invalid in ({"large": "1" * 5000}, [], {"x": float("nan")}):
            with self.assertRaises(ValueError):
                pack_presence(*details, invalid)
        with self.assertRaises(ValueError):
            pack(self.alice, self.owner, self.project, 1, data)

    def test_only_selected_local_addresses(self):
        sample = (
            "lo0: flags=8049<UP,LOOPBACK,RUNNING>\n\tinet 127.0.0.1 netmask 0xff000000\n"
            "en0: flags=8863<UP,RUNNING>\n\tinet 192.168.1.20 netmask 0xffffff00\n"
            "\tinet6 fd00::4 prefixlen 64\n\tinet6 fe80::1%en0 prefixlen 64\n\tinet 203.0.113.1\n"
            "en1: flags=8022<BROADCAST>\n\tinet 10.1.2.3 netmask 0xffffff00\n"
        )
        with patch("direct.subprocess.run") as run:
            run.return_value.stdout = sample
            self.assertEqual(addresses(), ["192.168.1.20", "fd00::4"])
        for host in ("0.0.0.0", "::", "example.net", "8.8.8.8", "10.1.2.3:90", "fe80::1%en0"):
            with self.assertRaises(ValueError):
                Direct(Path("."), Path("unused"), host, 10000)
        with tempfile.TemporaryDirectory() as directory:
            app = Direct(Path(directory), Path("unused"), "127.0.0.1", 0)
            with self.assertRaises(ValueError):
                app.pair()
            self.assertEqual(list(Path(directory).iterdir()), [])

    def test_timed_out_presence_does_not_poison_next_push(self):
        class Stall(BaseHTTPRequestHandler):
            def log_message(self, *_):pass

            def do_POST(self):
                self.rfile.read(int(self.headers['Content-Length']))
                if self.path=='/v1/presence':
                    time.sleep(.5)
                    return
                self.send_response(200)
                self.send_header('Content-Length','9')
                self.end_headers()
                self.wfile.write(b'{"seq":1}')

        with ThreadingHTTPServer(('127.0.0.1',0),Stall) as httpd:
            worker=threading.Thread(target=httpd.serve_forever,kwargs={'poll_interval':.02})
            worker.start()
            try:
                relay=Relay(f'http://127.0.0.1:{httpd.server_port}',self.token)
                relay.delivery_reports=True
                args=dict(project=self.project,epoch=1,body=base64.b64encode(os.urandom(128)).decode())
                with patch('transport.TIMEOUT',.15),relay.sending():
                    with self.assertRaises(RelayError) as err:
                        relay.call('presence',delivery=True,**args)
                    self.assertEqual(err.exception.code,'timeout')
                    self.assertEqual(relay.call('push',op='a'*32,**args),{'seq':1})
            finally:
                httpd.shutdown()
                worker.join()

    def test_no_redirect_or_error_echo(self):
        seen = []

        class Fake(BaseHTTPRequestHandler):
            protocol_version = "HTTP/1.1"

            def log_message(self, *_):
                return

            def answer(self):
                seen.append(self.path)
                self.rfile.read(int(self.headers.get("Content-Length", 0)))
                if self.path.startswith("/v1/stream") or self.path == "/v1/me":
                    self.send_response(307)
                    self.send_header("Location", "/leak")
                    self.send_header("Content-Length", "0")
                    self.end_headers()
                elif self.path == "/v1/pull":
                    self.send_response(200)
                    self.send_header("Content-Length", str(8 << 20))
                    self.end_headers()
                else:
                    if self.path == "/v1/create":
                        self.send_response(200)
                        raw = b'{"ok":false,"ok":true}'
                    else:
                        self.send_response(403)
                        data = {"error": "forbidden", "message": self.headers.get("Authorization")}
                        raw = json.dumps(data).encode()
                    self.send_header("Content-Type", "application/json")
                    self.send_header("Content-Length", str(len(raw)))
                    self.end_headers()
                    self.wfile.write(raw)

            do_GET = do_POST = answer

        with ThreadingHTTPServer(("127.0.0.1", 0), Fake) as httpd:
            thread = threading.Thread(target=httpd.serve_forever, kwargs={"poll_interval": 0.02})
            thread.start()
            try:
                relay = Relay(f"http://127.0.0.1:{httpd.server_port}", self.token)
                with self.assertRaises(RelayError) as redirect:
                    relay.call("me")
                self.assertEqual(redirect.exception.code, "redirect")
                with self.assertRaises(RelayError):
                    with relay.stream(self.project):
                        self.fail("Переход по перенаправлению")
                with self.assertRaises(RelayError) as huge:
                    relay.call("pull", project=self.project, after=0)
                self.assertEqual(huge.exception.code, "too_large")
                with self.assertRaises(RelayError) as malformed:
                    relay.call("create", project=self.project)
                self.assertEqual(malformed.exception.code, "protocol")
                with self.assertRaises(RelayError):
                    relay.call("invite", project=self.project, invite=self.invite, role="editor", data="private")
                self.assertNotIn("/v1/invite", seen)
                with self.assertRaises(RelayError) as denied:
                    relay.call("status", project=self.project)
                self.assertNotIn(self.token, str(denied.exception))
                self.assertEqual(denied.exception.status, 403)
                self.assertNotIn("/leak", seen)
            finally:
                httpd.shutdown()
                thread.join(timeout=3)

    def test_crashed_parent_releases_port(self):
        program = """
import json, os, sys
from pathlib import Path
sys.path.insert(0,sys.argv[1])
from direct import Direct
host = Direct(Path(sys.argv[2]), Path(os.environ["ATLAS_RELAY_BINARY"]), "127.0.0.1", 0)
print(json.dumps(host.start()), flush=True)
os._exit(0)
"""
        with tempfile.TemporaryDirectory() as directory:
            module = Path(__file__).resolve().parents[1] / "macOS"
            result = subprocess.run(
                [sys.executable, "-B", "-c", program, module, directory], capture_output=True,
                timeout=15, check=True, env={"ATLAS_RELAY_BINARY": os.environ["ATLAS_RELAY_BINARY"]},
            )
            url = json.loads(result.stdout)["url"]
            port = int(url.rsplit(":", 1)[1])
            until = time.monotonic() + 5
            while time.monotonic() < until:
                with socket.socket() as sock:
                    sock.settimeout(0.1)
                    if sock.connect_ex(("127.0.0.1", port)) != 0:
                        return
                time.sleep(0.02)
            self.fail("Остался слушающий процесс после аварии владельца")


if __name__ == "__main__":
    unittest.main()
