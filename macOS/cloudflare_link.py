"""A Cloudflare rendezvous for one pair. The owner runs a private Atlas relay.
The worker sees framed TLS traffic only. No listener or dial target comes from a peer.
"""
import hashlib
import hmac
import http.client
import json
import logging
import os
from pathlib import Path
import re
import socket
import stat
import struct
import threading
import time
from urllib.parse import urlsplit

from nacl.exceptions import BadSignatureError
from nacl.signing import VerifyKey
from websockets.exceptions import InvalidStatus, WebSocketException
from websockets.sync.client import connect

from direct import Direct
import transport
from team_store import local, save_local, require

SCHEME = 'atlas-cf://'
ENDPOINT = 'wss://atlas-pair-relay.duo-3fc4495a.workers.dev/v2/relay'
DISABLED = 'Связь через Cloudflare выключена.'
UNAVAILABLE = 'Не удалось подключиться через Cloudflare. Оставьте Атлас открытым на обоих Mac.'
HEADER = struct.Struct('!BI')
OPEN, DATA, FIN = 1, 2, 3
MAX_STREAMS = 12


def _endpoint():
    if os.environ.get('ATLAS_TESTING') != '1' or os.environ.get('ATLAS_CF_TEST_LIVE') == '1':
        return ENDPOINT
    url = os.environ.get('ATLAS_CF_TEST_URL', '')
    if re.fullmatch(r'ws://127\.0\.0\.1:[1-9]\d{0,4}/v2/relay', url):
        return url
    return ''


def _credential():
    if os.environ.get('ATLAS_TESTING') == '1':
        if os.environ.get('ATLAS_CF_TEST_OWNER') != '1':
            return os.environ.get('ATLAS_CF_TEST_SECRET', '') if _endpoint().startswith('ws:') else ''
    # Provisioned only on the owner's Mac. Never embed this credential in a build or project.
    path = Path.home() / 'Library/Application Support/Atlas Worker/atlas-pair-relay.json'
    try:
        for entry, check in ((path.parent, stat.S_ISDIR), (path, stat.S_ISREG)):
            info = entry.lstat()
            if not check(info.st_mode) or info.st_uid != os.getuid() or info.st_mode & 0o077:
                return ''
        if info.st_size > 512:
            return ''
        key = json.loads(path.read_bytes()).get('ATLAS_RELAY_SECRET')
        return key if isinstance(key, str) and re.fullmatch('[a-f0-9]{64}', key) else ''
    except (OSError, ValueError, AttributeError):
        return ''


def _ticket(secret, room, role, generation):
    body = f'v2.{room}.{role}.{generation}'
    return body + '.' + hmac.digest(secret.encode(), body.encode(), 'sha256').hex()


def _notice(ticket):
    _, room, _, generation, _ = ticket.split('.')
    return f'atlas/worker/revoke/v2/{room}/{generation}'.encode()


def _verified_refusal(ticket, owner, response):
    if not owner or response.status_code != 410:
        return False
    try:
        signature = response.headers.get('X-Atlas-Revocation', '')
        VerifyKey(transport._hex(owner, 64)).verify(_notice(ticket), transport._hex(signature, 128))
        return True
    except (ValueError, KeyError, BadSignatureError):
        return False


def _close(sock):
    try:
        sock.shutdown(socket.SHUT_RDWR)
    except OSError:
        pass
    sock.close()


class _Pair:
    """One WSS session. An ended session can never deliver bytes into the next one."""

    def __init__(self, ws, service):
        self.ws = ws
        self.service = service
        self.streams = {}
        self.lock = threading.RLock()
        self.opening = threading.Lock()
        self.closed = False
        self.counter = 0

    def close(self):
        with self.lock:
            self.closed = True
            active, self.streams = self.streams, {}
        for sock in active.values():
            _close(sock)

    def send(self, op, number, data=b''):
        try:
            self.ws.send(HEADER.pack(op, number) + data)
        except (OSError, WebSocketException, TimeoutError) as exc:
            raise ConnectionError(UNAVAILABLE) from exc

    def attach(self, number, sock, announce=False):
        with self.lock:
            if self.closed or number in self.streams or len(self.streams) >= MAX_STREAMS:
                _close(sock)
                raise ConnectionError(UNAVAILABLE)
            self.streams[number] = sock
        try:
            if announce:
                self.send(OPEN, number)
            threading.Thread(target=self.pump, args=(number, sock), daemon=True, name='atlas-cf-stream').start()
        except BaseException:
            self.remove(number)
            raise

    def remove(self, number):
        with self.lock:
            sock = self.streams.pop(number, None)
        if sock:
            _close(sock)
        return sock is not None

    def pump(self, number, sock):
        try:
            while data := sock.recv(65536 - HEADER.size):
                self.send(DATA, number, data)
        except OSError:
            pass
        finally:
            if self.remove(number):
                try:
                    self.send(FIN, number)
                except OSError:
                    pass

    def dial(self, timeout):
        client, local_end = socket.socketpair()
        try:
            client.settimeout(timeout)
            # The peer rejects reordered OPEN frames, including concurrent push and pull.
            with self.opening:
                self.counter += 1
                self.attach(self.counter, local_end, announce=True)
            return client
        except BaseException:
            client.close()
            raise

    def receive(self, frame):
        if not isinstance(frame, bytes) or len(frame) < HEADER.size:
            raise ConnectionError(UNAVAILABLE)
        op, number = HEADER.unpack_from(frame)
        data = frame[HEADER.size:]
        if not number or (op != DATA and data):
            raise ConnectionError(UNAVAILABLE)
        if op == OPEN and self.service is not None and number > self.counter:
            self.counter = number
            # This is the private TLS service launched for THIS room, never a public port.
            self.attach(number, self.service.open_stream())
        elif op == FIN:
            self.remove(number)
        elif op == DATA and data:
            with self.lock:
                sock = self.streams.get(number)
            if sock is not None:
                try:
                    sock.sendall(data)
                except OSError:
                    self.remove(number)
        else:
            raise ConnectionError(UNAVAILABLE)


class Route:
    def __init__(self, endpoint, ticket, service, notify, owner=None):
        self.endpoint = endpoint
        self.ticket = ticket
        self.service = service
        self.owner = owner
        self.revoked = False
        self.notify = notify
        self.stop = threading.Event()
        self.available = threading.Event()
        self.pair = None
        self.ws = None
        self.thread = threading.Thread(target=self.run, name='atlas-cf-route', daemon=True)
        self.thread.start()

    def run(self):
        wait = .4
        host = urlsplit(self.endpoint)
        secure = host.scheme == 'wss'
        while not self.stop.is_set():
            try:
                # A pre-connected socket forbids redirects with a bearer ticket.
                # Leave room for another attempt within the invite dialog's wait budget.
                with socket.create_connection((host.hostname, host.port or 443), timeout=4) as raw:
                    raw.settimeout(None)
                    with connect(self.endpoint, sock=raw, proxy=None, compression=None, max_size=65536,
                                 ssl=transport._tls(host.hostname, '') if secure else None,
                                 additional_headers={'Authorization': 'Bearer ' + self.ticket},
                                 open_timeout=4, close_timeout=1, ping_interval=15, ping_timeout=20,
                                 logger=logging.Logger('atlas.worker', level=logging.CRITICAL + 1)) as ws:
                        self.ws = ws
                        if self.stop.is_set():
                            return
                        if self.service:
                            if ws.recv(timeout=10) != 'host-ready':
                                raise ConnectionError(UNAVAILABLE)
                            self.available.set()
                            self.notify()
                        if ws.recv(timeout=None if self.service else 10) != 'ready':
                            raise ConnectionError(UNAVAILABLE)
                        pair = self.pair = _Pair(ws, self.service)
                        self.available.set()
                        self.notify()
                        wait = .4
                        while not self.stop.is_set():
                            frame = ws.recv()
                            if frame == 'left':
                                break
                            pair.receive(frame)
            except InvalidStatus as error:
                if _verified_refusal(self.ticket, self.owner, error.response):
                    self.revoked = True
                    return
            except (OSError, ValueError, WebSocketException):
                pass
            finally:
                if self.revoked:
                    self.available.set()
                else:
                    self.available.clear()
                self.ws = None
                if self.pair:
                    self.pair.close()
                    self.pair = None
                self.notify()
            if not self.stop.wait(wait):
                wait = min(8, wait * 1.7)

    def dial(self, timeout):
        if self.stop.is_set() or not self.available.wait(min(8, timeout)):
            raise ConnectionError(UNAVAILABLE)
        if self.revoked:
            raise transport.RelayError('revoked', 403)
        pair = self.pair
        if not pair or self.stop.is_set():
            raise ConnectionError(UNAVAILABLE)
        return pair.dial(timeout)

    def close(self):
        self.stop.set()
        self.available.set()
        pair = self.pair
        if pair:
            pair.close()
        ws = self.ws
        if ws:
            try:
                ws.close()
            except (OSError, WebSocketException):
                pass


class Cloudflare:
    def __init__(self, store, active):
        self.store = store
        self.lock = threading.RLock()
        self.services = {}
        self.routes = {}
        self.revocations = set()
        self.endpoint = _endpoint()
        self.binary = os.environ.get('ATLAS_RELAY_BINARY')
        with store.db(False) as db:
            self.enabled = active and local(db, 'cf-enabled', False) is True

    @property
    def available(self):
        # A running desktop host can acquire the signed team component at any time.
        return bool(self.endpoint and self.binary and os.path.isabs(self.binary) and os.access(self.binary, os.X_OK))

    def settings(self):
        return dict(available=self.available, can_host=self.available and bool(_credential()), enabled=self.enabled)

    def enable(self):
        require(self.available, 'Сначала установите модуль командной работы.')
        with self.lock:
            if not self.enabled:
                with self.store.db() as db:
                    save_local(db, 'cf-enabled', True)
                self.enabled = True
        self.store.notify()

    def mark_revoked(self, db, info):
        if info['role'] != 'owner' or not info['server'].startswith(SCHEME):
            return
        encrypted = local(db, 'cf:'+info['server'])
        self._queue_revocation(db, encrypted)

    def _queue_revocation(self, db, encrypted):
        ticket = self.store.vault.open(encrypted)
        signature = transport._key(self.store.vault.seed(db)).sign(_notice(ticket)).signature.hex()
        save_local(db, 'cf-revoke:'+ticket.split('.')[3], [encrypted, signature])

    def flush_revocations(self):
        if not self.enabled:
            return
        with self.store.db(False) as db:
            pending = [row[0] for row in db.execute("SELECT k FROM team_local WHERE k GLOB 'cf-revoke:*'")]
        for key in pending:
            with self.lock:
                if key in self.revocations:
                    continue
                self.revocations.add(key)
            threading.Thread(target=self._revoke, args=(key,), daemon=True, name='atlas-cf-revoke').start()

    def _revoke(self, key):
        target = urlsplit(self.endpoint)
        try:
            while self.enabled and not self.store.stopping.is_set():
                with self.store.db(False) as db:
                    data = local(db, key)
                if not data:
                    return
                ticket = self.store.vault.open(data[0])
                if target.scheme == 'wss':
                    conn = http.client.HTTPSConnection(target.hostname, timeout=8,
                        context=transport._tls(target.hostname, ''))
                else:
                    conn = http.client.HTTPConnection(target.hostname, target.port, timeout=8)
                try:
                    conn.request('POST','/v2/revoke',headers={'Authorization':'Bearer '+ticket,
                                                           'X-Atlas-Revocation':data[1]})
                    with conn.getresponse() as response:
                        if response.status == 200 and json.loads(response.read(256)).get('ok') is True:
                            with self.store.db() as db:
                                db.execute('DELETE FROM team_local WHERE k=?',(key,))
                            return
                except (OSError, ValueError, AttributeError, http.client.HTTPException):
                    pass
                finally:
                    conn.close()
                self.store.stopping.wait(10)
        finally:
            with self.lock:
                self.revocations.discard(key)

    def close(self, disable=False):
        with self.lock:
            if disable:
                with self.store.db() as db:
                    save_local(db, 'cf-enabled', False)
            self.enabled = False
            for route in self.routes.values():
                route.close()
            self.routes.clear()
            for service in self.services.values():
                service.stop()
            self.services.clear()
        self.store.notify()

    def forget(self, url):
        with self.lock:
            route = self.routes.pop(url, None)
            if route:
                route.close()
            service = self.services.pop(url, None)
            if service:
                service.stop()

    def _service(self, room, port):
        root = self.store.path.parent / 'Cloudflare'
        root.mkdir(mode=0o700, exist_ok=True)
        info = root.lstat()
        require(stat.S_ISDIR(info.st_mode) and info.st_uid == os.getuid() and not info.st_mode & 0o077,
                'Проверьте доступ к локальному журналу Cloudflare.')
        return Direct(root / room, Path(self.binary), '127.0.0.1', port)

    def prepare(self, project, invite, existing):
        key = _credential()
        require(bool(key), 'Для создания ссылки нужен настроенный Worker на Mac владельца.')
        self.enable()
        generation = hashlib.sha256(invite.encode()).hexdigest()[:32]
        with self.lock:
            require(self.enabled and not self.store.stopping.is_set(), DISABLED)
            if existing:
                self.forget(existing)
            service = self._service(project, urlsplit(existing).port if existing else 0)
            target = service.start()
            url = f'{SCHEME}{project}:{urlsplit(target["url"]).port}'
            try:
                require(not existing or existing == url, 'Изменился адрес службы.')
                with self.store.db() as db:
                    old = local(db, 'cf:'+url)
                    if old:
                        self._queue_revocation(db, old)
                    save_local(db, 'cf:'+url, self.store.vault.seal(_ticket(key, project, 'a', generation)))
                self.services[url] = service
                self.flush_revocations()
                return url, target['pin'], _ticket(key, project, 'b', generation)
            except BaseException:
                service.stop()
                raise

    def route(self, url, pin):
        with self.lock:
            require(self.enabled and self.available and not self.store.stopping.is_set(), DISABLED)
            route = self.routes.get(url)
            if route and (route.revoked or route.thread.is_alive()):
                if route.service:
                    require(route.service.start()['pin'] == pin, 'Изменился сертификат службы Cloudflare.')
                return route
            with self.store.db(False) as db:
                ticket = self.store.vault.open(local(db, 'cf:'+url, ''))
                row = db.execute('SELECT owner FROM team_rooms WHERE server=?',(url,)).fetchone()
            target = urlsplit(url)
            service = self.services.get(url)
            if ticket.startswith('v2.'+target.hostname+'.a.'):
                if not service:
                    service = self._service(target.hostname, target.port)
                    self.services[url] = service
                require(service.start()['pin'] == pin, 'Изменился сертификат службы Cloudflare.')
            else:
                require(not service and ticket.startswith('v2.'+target.hostname+'.b.'), 'Ошибка приглашения Cloudflare.')
            route = Route(self.endpoint, ticket, service, self.store.notify, row[0] if row and not service else None)
            self.routes[url] = route
            return route

    def guest(self, data):
        url = data['url']
        self.enable()
        with self.lock:
            with self.store.db(False) as db:
                existing = db.execute('SELECT owner,pin FROM team_servers WHERE url=?', (url,)).fetchone()
                require(not existing or (not existing['owner'] and existing['pin']==data['pin']),
                        'Ссылка не соответствует службе проекта.')
            return Route(self.endpoint, data['ticket'], None, self.store.notify, data['owner'])

    def adopt(self, url, candidate):
        with self.lock:
            require(self.enabled and not self.store.stopping.is_set(), DISABLED)
            self.forget(url)
            self.routes[url] = candidate
