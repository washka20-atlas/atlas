"""An explicitly enabled route to one pinned Atlas endpoint, never a generic proxy."""
import json
import os
from pathlib import Path
import re
import secrets
import select
import subprocess
import threading
import time
import weakref
from urllib.parse import urlsplit

from direct import Direct, transport_binary
from gateways import Gateways, NODES
from team_store import local, require, save_local

DISABLED = 'Пробный обмен через интернет выключен на этом Mac.'
UNAVAILABLE = 'Для пробной связи нужен комплект Атласа с модулем интернет-соединения.'
FAILED = 'Не удалось открыть пробное соединение. Проверьте сеть и повторите попытку.'


def port(value):
    require(type(value) is int and 1 <= value <= 65535, FAILED)
    return value


class Link:
    def __init__(self, binary, config):
        self.active=''
        self.path=None
        self.failed_relay=''
        self.relay=config.get('relay','auto')
        self.process = subprocess.Popen([transport_binary(binary)], stdin=subprocess.PIPE, stdout=subprocess.PIPE,
                                        stderr=subprocess.DEVNULL, env={'PATH': '/usr/bin:/bin'})
        self.close = weakref.finalize(self, self._stop, self.process)
        try:
            self.process.stdin.write(json.dumps(config).encode() + b'\n')
            self.process.stdin.flush()
            require(select.select([self.process.stdout], [], [], 16)[0], FAILED)
            info = json.loads(self.process.stdout.readline(1024))
            require(isinstance(info, dict), FAILED)
            if config['mode'] == 'host':
                self.id = info.get('id')
                require(isinstance(self.id, str) and re.fullmatch('[a-f0-9]{64}', self.id), FAILED)
                self.port = port(info.get('port')) if config['test'] else None
            else:
                self.port = port(info.get('port'))
            if not config['test'] or config['mode']=='guest':
                threading.Thread(target=Link._watch,args=(weakref.ref(self),self.process.stdout),
                                 name='atlas-relay-status',daemon=True).start()
        except (OSError, ValueError, TypeError):
            self.close()
            raise ValueError(FAILED) from None

    @staticmethod
    def _watch(ref,output):
        try:
            while line:=output.readline(1024):
                state=json.loads(line)
                link=ref()
                if not link or not isinstance(state,dict):return
                if 'path' in state:
                    link.path=(time.monotonic(),state['path'])
                elif 'active' in state:
                    active=state.get('active')
                    link.active=active if isinstance(active,str) and active in NODES else ''
                del link
        except (OSError,ValueError):
            link=ref()
            if link:link.active=''

    def select_relay(self,name):
        if self.relay==name or not self.alive():return
        self.process.stdin.write(json.dumps(dict(relay=name)).encode()+b'\n')
        self.process.stdin.flush()
        self.relay=name

    def alive(self):
        return self.process.poll() is None

    @staticmethod
    def _stop(process):
        try:
            process.stdin.close()
        except OSError:
            pass
        try:
            process.wait(timeout=3)
        except subprocess.TimeoutExpired:
            process.kill()
            process.wait()
        process.stdout.close()


class Internet:
    """Identity and consent are local. Peers never choose the listener or the destination port."""
    def __init__(self, store, *, active=True):
        self.store = store
        self.binary = os.environ.get('ATLAS_INTERNET_BINARY')
        self.relay = os.environ.get('ATLAS_RELAY_BINARY')
        self.test = os.environ.get('ATLAS_TESTING') == '1'
        self.available = bool(self.binary and self.relay and all(
            Path(p).is_absolute() and os.access(p, os.X_OK) for p in (self.binary, self.relay)))
        self.lock = threading.RLock()
        self.service = self.host = None
        self.guests = {}
        self.retired = weakref.WeakKeyDictionary()
        self.last_reset = {}
        with store.db(False) as db:
            self.enabled = active and local(db, 'internet-enabled', False) is True
            self.url = local(db, 'internet-url', '')
        self.gateways=Gateways(self)
        if active:self.gateways.start()

    def links(self):
        # Retired routes can still hold a sibling stream or an active lease.
        return (self.host,*self.guests.copy().values(),*self.retired.keys())

    def active_relays(self):
        return sorted({link.active for link in self.links() if link and link.alive() and link.active})

    def apply_relay(self):
        with self.lock:
            if not self.enabled or self.store.stopping.is_set():return
            name=self.gateways.pool
            for link in self.links():
                if not link:continue
                # A successful local probe cannot confirm the route to this particular peer.
                if self.gateways.choice=='auto' and link.failed_relay==name:continue
                link.failed_relay=''
                try:link.select_relay(name)
                except (OSError,ValueError) as exc:
                    self.store.debug.record('relay','relay_switch',exc=exc,relay=name)

    def settings(self):
        running = bool(self.host and self.host.alive())
        result = dict(available=self.available, enabled=self.enabled, hosting=bool(self.url), portmap=self.gateways.portmap,
                      url=self.url, running=running)
        if self.test and running:
            result['test_port'] = self.host.port
        return result

    def enable(self):
        require(self.available, UNAVAILABLE)
        with self.lock:
            self._set(True)
            self.gateways.start()

    def _set(self, enabled):
        with self.store.db() as db:
            save_local(db, 'internet-enabled', enabled)
        self.enabled = enabled
        self.store.notify()

    def serve(self):
        with self.lock:
            require(self.enabled and not self.store.stopping.is_set(), DISABLED)
            require(self.available, UNAVAILABLE)
            with self.store.db() as db:
                encrypted = local(db, 'internet-secret')
                if not encrypted:
                    require(not self.url, 'Не найден ключ устройства. Восстановите доступ.')
                    encrypted = self.store.vault.seal(secrets.token_hex(32))
                    save_local(db, 'internet-secret', encrypted)
                secret = self.store.vault.open(encrypted)
            if self.host and not self.host.alive():
                self.host.close()
                self.host = None
            if not self.service:
                self.service = Direct(self.store.path.parent / 'Internet', Path(self.relay),
                                      '127.0.0.1', urlsplit(self.url).port if self.url else 0)
            try:
                local_server = self.service.start()
                number = port(urlsplit(local_server['url']).port)
                if not self.host:
                    self.host = self.new_link(mode='host',secret=secret,port=number)
                url = f'iroh://{self.host.id}:{number}'
                require(not self.url or url == self.url, 'Адрес этого Mac изменился. Проверьте данные подключения.')
                if not self.url:
                    with self.store.db() as db:
                        save_local(db, 'internet-url', url)
                    self.url = url
                return dict(url=url, pin=local_server['pin'])
            except (OSError, ValueError):
                self._stop_host()
                raise

    def new_link(self,*,recovering=False,**params):
        target=self.gateways.pool
        failed=target if recovering and self.gateways.choice=='auto' else ''
        link=Link(self.binary,dict(test=self.test,relay='auto' if failed else target,
                                  portmap=self.use_portmap,**params))
        link.failed_relay=failed
        return link

    @property
    def use_portmap(self):
        return not self.test and self.gateways.startup_portmap and self.gateways.portmap

    def route(self, url):
        with self.lock:
            require(self.enabled and not self.store.stopping.is_set(), DISABLED)
            require(self.available, UNAVAILABLE)
            if url == self.url:
                if not self.host or not self.host.alive():
                    self.serve()
                return port(urlsplit(self.url).port), None
            current = self.guests.get(url)
            if not current or not current.alive():
                if current:
                    current.close()
                target = urlsplit(url)
                config = dict(mode='guest', peer=target.hostname)
                if self.test:
                    config['test_port'] = port(int(os.environ.get('ATLAS_INTERNET_TEST_PORT', '0')))
                self.guests[url] = self.new_link(recovering=current is None and url in self.last_reset,**config)
            return self.guests[url].port, self.guests[url]

    def renew(self, url, expected, manual=False):
        # Do not tear down another board's live stream or an outstanding lease.
        # The next dial creates one route for all new users of the same endpoint.
        with self.lock:
            if not self.enabled or not expected or self.guests.get(url) is not expected:
                return False
            now = time.monotonic()
            if now - self.last_reset.get(url, float('-inf')) < (3 if manual else 30):
                return False
            self.last_reset[url] = now
            self.retired[self.guests.pop(url)] = url
            return True

    def forget(self, url):
        with self.lock:
            self.last_reset.pop(url, None)
            for link, owner in list(self.retired.items()):
                if owner == url:
                    link.close()
                    self.retired.pop(link, None)
            guest = self.guests.pop(url, None)
            if guest:
                guest.close()

    def _stop_host(self):
        if self.host:
            self.host.close()
            self.host = None
        if self.service:
            self.service.stop()
            self.service = None

    def close(self, pause=False):
        with self.lock:
            if pause:
                self._set(False)
            self.gateways.close()
            for url in set(self.guests).union(self.retired.values()):
                self.forget(url)
            self._stop_host()
