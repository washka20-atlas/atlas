"""Подписанные пакеты Атласа, приглашения и соединения с узлом доставки."""

import base64
from contextlib import closing, contextmanager
from datetime import datetime, timezone
import hashlib
import hmac
import http.client
from ipaddress import ip_address
import json
import logging
import re
import secrets
import socket
import ssl
import struct
import threading
import time
from urllib.parse import urlsplit

import certifi
import zstandard
from nacl.bindings import crypto_sign_BYTES
from nacl.exceptions import CryptoError
from nacl.public import Box
from nacl.signing import SigningKey, VerifyKey
from websockets.exceptions import ConnectionClosed, InvalidMessage, InvalidStatus, WebSocketException
from websockets.sync.client import connect

MAX_BODY = 4 << 20
MAX_JSON = MAX_BODY + (8 << 10)
MAX_EVENT = 64 << 20
MAX_SNAPSHOT = 128 << 20
ZSTD = 'zstd-v1'
MAX_PRESENCE = 4 << 10
DELIVERY_HEADER = "X-Atlas-Delivery-Reports"
PRESENCE_SECONDS = 15
TIMEOUT = 10
# The iroh helper may take 12s to open a stream before the TLS handshake.
INTERNET_TIMEOUT = 20
TRANSFER_BLOCK = 32 << 10
CHUNK = MAX_BODY * 3 // 4 - 256
PART = struct.Struct("!16sHH")
STAMP = struct.Struct("!Q")
SALT = 16
LINK = "atlas://invite#"
ROLES = {"editor", "viewer"}
FIELDS = {
    "pair": "code device", "me": "", "create": "project", "invite": "project invite role",
    "join": "project invite device", "status": "project", "accept": "project device",
    "reject": "project", "revoke": "project device", "push": "project epoch op body",
    "pull": "project after", "lock": "project target lease epoch",
    "unlock": "project target lease epoch", "presence": "project epoch body",
}
WORDS = """
абрикос автобус айва аквариум алмаз альбом ананас апельсин арбуз арка арфа астра атлас аэропорт афиша акула
бабочка бакен балкон барабан барс бархат башня берег берёза билет блокнот бобёр букет бумага буря бусина
ваза вагон валун варежка василёк велосипед венок ветер весло вишня водопад воздух волна ворота вулкан вьюга
газета галстук гараж гитара глина гнездо гора город горох гроза груша гриб гусь гвоздика глобус гамак
дверь двор дворец дерево десерт диван дождь дом дорога дракон дуб дыня дятел дельфин диск доска
ёж ель енот жаворонок жемчуг жираф жук звезда зеркало зима зонт зубр заяц замок зебра зерно
игла икра искра иней ирис йогурт камень карман карта каштан кит ключ книга колесо колокол компас
корабль корзина космос кран краска крыло кубик кукла куртка куст кухня лампа ласточка лев лёд лес
лимон лиса лист лодка ложка лошадь луг луна лыжи маяк малина мандарин маска машина мёд медведь
мелодия метро молоко море мост мяч небо носорог ночь облако огонь огурец озеро окно олень орех
остров очки пакет пальма парк парус песок печь пианино письмо планета поезд поле полка порт птица
пчела радуга река робот роза ручей рыба рюкзак сад самолёт сахар свеча свет север сердце сирень
скала скрипка слон снег собака сова солнце сосна спорт стакан стол стул сумка сыр танец театр
тетрадь тигр торт трава трамвай труба туфли туча тыква утка утро факел флаг фонарь фонтан фрукт
хлеб холм цветок часы чай чайник чашка черника шар шарф шишка шляпа шоколад щётка экран яблоко
якорь ягода яхта ящик арена банан белка бочка вилка груда дюна змея кедр лента мак нитка
""".split()


def _hex(value, size=32):
    if not isinstance(value, str) or len(value) != size or not re.fullmatch("[0-9a-f]+", value):
        raise ValueError("Неверный идентификатор.")
    return bytes.fromhex(value)


def _positive(value):
    return type(value) is int and 0 < value < 1 << 64


def _encode(obj):
    if not isinstance(obj, dict):
        raise ValueError("Нужен объект.")
    try:
        return json.dumps(obj, ensure_ascii=False, separators=(",", ":"), allow_nan=False).encode()
    except (ValueError, TypeError, RecursionError):
        raise ValueError("Не удалось подготовить данные.") from None


def _object(raw):
    def unique(items):
        data = dict(items)
        if len(data) != len(items):
            raise ValueError
        return data

    try:
        data = json.loads(raw.decode("utf-8"), object_pairs_hook=unique)
        _encode(data)
        return data
    except (ValueError, RecursionError):
        raise ValueError("Повреждённый объект.") from None


def _key(seed):
    if not isinstance(seed, bytes) or len(seed) != 32:
        raise ValueError("Неверный ключ устройства.")
    return SigningKey(seed)


def device(seed: bytes) -> str:
    return bytes(_key(seed).verify_key).hex()


def words(project, invite, owner, member, blobs=False) -> str:
    data = _hex(project) + _hex(invite) + _hex(owner, 64) + _hex(member, 64)
    purpose = b"atlas/words/blobs/1" if blobs else b"atlas/words/1"
    code = hashlib.sha256(purpose + data).digest()
    return " ".join(WORDS[i] for i in code[:4])


def _box(key, peer):
    try:
        other = VerifyKey(_hex(peer, 64))
        own = key.to_curve25519_private_key()
        remote = other.to_curve25519_public_key()
        if own.public_key == remote:
            raise ValueError("Для связи нужно другое устройство.")
        return Box(own, remote)
    except CryptoError:
        raise ValueError("Неверный ключ участника.") from None


def _context(project, epoch, sender, recipient, op):
    if not _positive(epoch):
        raise ValueError("Неверная эпоха проекта.")
    purpose = b"atlas/presence/1" if op is None else b"atlas/event/1" + _hex(op)
    return purpose + _hex(project) + STAMP.pack(epoch) + _hex(sender, 64) + _hex(recipient, 64)


def _seal(key, peer, project, epoch, op, data):
    context = _context(project, epoch, bytes(key.verify_key).hex(), peer, op)
    ciphertext = bytes(_box(key, peer).encrypt(data))
    signature = key.sign(context + ciphertext).signature
    return base64.b64encode(signature + ciphertext).decode("ascii")


def _open(seed, peer, project, epoch, op, sender, body):
    me = device(seed)
    if sender not in (me, peer) or not isinstance(body, str) or not body:
        raise ValueError("Неизвестный отправитель или пустой пакет.")
    if len(body) > (MAX_PRESENCE if op is None else MAX_BODY):
        raise ValueError("Превышен размер пакета.")
    context = _context(project, epoch, sender, peer if sender == me else me, op)
    try:
        sealed = base64.b64decode(body, validate=True)
        if base64.b64encode(sealed).decode("ascii") != body:
            raise ValueError
        signature, ciphertext = sealed[:crypto_sign_BYTES], sealed[crypto_sign_BYTES:]
        VerifyKey(_hex(sender, 64)).verify(context + ciphertext, signature)
        return _box(_key(seed), peer).decrypt(ciphertext)
    except (CryptoError, ValueError):
        raise ValueError("Не удалось проверить подпись или расшифровать пакет.") from None


def pack(seed: bytes, peer: str, project: str, epoch: int, event: dict, *, cloud=False) -> list[dict]:
    raw_event = _encode(event)
    if len(raw_event) > (MAX_SNAPSHOT if cloud else MAX_EVENT):
        raise ValueError("Изменение больше 128 МиБ." if cloud else "Изменение больше 64 МиБ.")
    if cloud and len(raw_event) >= 65536:
        compressed = zstandard.ZstdCompressor(level=3).compress(raw_event)
        if len(compressed) < len(raw_event):
            raw_event = compressed
    data = secrets.token_bytes(SALT) + raw_event
    group = hashlib.sha256(data).digest()[:16]
    count = (len(data) + CHUNK - 1) // CHUNK
    key, packets = _key(seed), []
    for index in range(count):
        op = secrets.token_hex(16)
        raw = PART.pack(group, index, count) + data[index * CHUNK:(index + 1) * CHUNK]
        packets.append({"op": op, "body": _seal(key, peer, project, epoch, op, raw)})
    return packets


def _valid_part(index, count, data, cloud=False):
    if type(index) is not int or type(count) is not int or not 0 <= index < count:
        return False
    if not isinstance(data, bytes) or not 0 < len(data) <= CHUNK:
        return False
    size = index * CHUNK + len(data)
    limit = (MAX_SNAPSHOT if cloud else MAX_EVENT) + SALT
    return (size <= limit and (count - 1) * CHUNK < limit
            and (index == count - 1 or len(data) == CHUNK))


def unpack(seed: bytes, peer: str, project: str, epoch: int, part: dict, *, cloud=False) -> dict:
    if not isinstance(part, dict) or not _positive(part.get("epoch", epoch)) or part.get("epoch", epoch) != epoch:
        raise ValueError("Эпоха пакета не совпадает.")
    _hex(part.get("op"))
    raw = _open(seed, peer, project, epoch, part["op"], part.get("device"), part.get("body"))
    if len(raw) <= PART.size:
        raise ValueError("Пустая часть пакета.")
    group, index, count = PART.unpack_from(raw)
    data = raw[PART.size:]
    if not _valid_part(index, count, data, cloud):
        raise ValueError("Неверный номер или длина части.")
    return {"group": group.hex(), "index": index, "count": count, "data": data}


def combine(parts: list[dict], *, cloud=False) -> dict:
    if not isinstance(parts, list) or not parts or not all(isinstance(p, dict) for p in parts):
        raise ValueError("Нет частей изменения.")
    group = _hex(parts[0].get("group"))
    ordered = {}
    for part in parts:
        index, count, data = part.get("index"), part.get("count"), part.get("data")
        if (not _valid_part(index, count, data, cloud) or part.get("group") != group.hex()
                or count != len(parts) or index in ordered):
            raise ValueError("Не хватает частей изменения или найдены дубли.")
        ordered[index] = data
    raw = b"".join(ordered[index] for index in range(len(parts)))
    if hashlib.sha256(raw).digest()[:16] != group:
        raise ValueError("Повреждённое изменение.")
    payload = raw[SALT:]
    # Only signed Worker events may contain a bounded Zstandard frame instead of JSON.
    if cloud and payload.startswith(b'\x28\xb5\x2f\xfd'):
        try:
            frame = zstandard.get_frame_parameters(payload)
            if not (0 < frame.content_size <= MAX_SNAPSHOT and frame.window_size <= MAX_SNAPSHOT):
                raise ValueError("Недопустимый размер события.")
            payload = zstandard.ZstdDecompressor().decompress(payload, max_output_size=MAX_SNAPSHOT,
                                                             allow_extra_data=False)
        except zstandard.ZstdError as exc:
            raise ValueError("Повреждено сжатое изменение.") from exc
    return _object(payload)


def pack_presence(seed, peer, project, epoch, payload: dict) -> str:
    raw = STAMP.pack(int(time.time())) + _encode(payload)
    if len(raw) > MAX_PRESENCE:
        raise ValueError("Слишком большой пакет присутствия.")
    body = _seal(_key(seed), peer, project, epoch, None, raw)
    if len(body) > MAX_PRESENCE:
        raise ValueError("Слишком большой пакет присутствия.")
    return body


class ExpiredPresence(ValueError):
    pass


def unpack_presence(seed, peer, project, epoch, body: str) -> dict:
    raw = _open(seed, peer, project, epoch, None, peer, body)
    if len(raw) <= STAMP.size or abs(time.time() - STAMP.unpack_from(raw)[0]) > PRESENCE_SECONDS:
        raise ExpiredPresence("Устаревшее присутствие.")
    return _object(raw[STAMP.size:])


ERRORS = {
    "invalid_request": "Проверьте параметры запроса.",
    "unauthorized": "Устройство не авторизовано.",
    "forbidden": "Доступ закрыт. Проверьте приглашение или права устройства.",
    "invalid_code": "Код привязки недействителен.",
    "conflict": "Состояние изменилось. Обновите проект.",
    "epoch": "Изменились ключи проекта.",
    "lease": "Цель занята или истекла бронь.",
    "snapshot_pending": "Ожидается первый снимок от владельца.",
    "wrong_host": "Адрес не совпадает с настройками службы.",
    "too_large": "Превышен размер пакета.",
    "rate_limited": "Слишком много запросов. Повторите позже.",
    "storage_full": "Журнал заполнен. Обратитесь к владельцу службы.",
    "unavailable": "Служба временно недоступна.",
    "invalid_url": "Укажите адрес HTTPS без пути, пароля и параметров.",
    "network": "Не удалось связаться со службой.",
    "timeout": "Служба не ответила вовремя.",
    "interrupted": "Соединение прервалось во время передачи данных.",
    "handshake": "Не удалось установить защищённое соединение.",
    "tls": "Не удалось проверить сертификат службы.",
    "pin": "Отпечаток сертификата не совпадает. Сверьте его с владельцем.",
    "redirect": "Служба попыталась перенаправить запрос. Проверьте адрес.",
    "protocol": "Не удалось проверить ответ службы.",
}


class RelayError(ValueError):
    def __init__(self, code, status=0):
        self.code = code if code in ERRORS else "protocol"
        self.status = status
        super().__init__(ERRORS[self.code])


def _origin(url, pin):
    try:
        if (not isinstance(url, str) or not url.isascii() or len(url) > 512
                or re.search(r"[\x00-\x20\x7f\\#?%@]", url)):
            raise ValueError
        parts = urlsplit(url)
        host = parts.hostname
        if not host or parts.path not in ("", "/") or parts.netloc.endswith(":") or parts.port == 0:
            raise ValueError
        if parts.scheme == "atlas-cf":
            _hex(pin, 64)
            _hex(host)
            if not parts.port or url != f"atlas-cf://{host}:{parts.port}":
                raise ValueError
            return url
        if parts.scheme == "iroh":
            _hex(pin, 64)
            _hex(host, 64)
            if not parts.port or url != f"iroh://{host}:{parts.port}":
                raise ValueError
            return url
        try:
            address = ip_address(host)
        except ValueError:
            address = None
            if len(host) > 253 or not all(re.fullmatch(r"[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?", label)
                                          for label in host.split(".")):
                raise ValueError
        if parts.scheme != "https":
            if parts.scheme != "http" or not address or not address.is_loopback or pin:
                raise ValueError
        if pin != "":
            _hex(pin, 64)
            if not address:
                raise ValueError
        authority = f"[{host}]" if ":" in host else host
        if parts.port:
            authority += f":{parts.port}"
        if authority != parts.netloc.lower():
            raise ValueError
        return f"{parts.scheme}://{authority}"
    except ValueError:
        raise RelayError("invalid_url") from None


def _invitation(url, project, invite, owner, role, pin, blobs=False, ticket=None):
    _hex(project)
    _hex(invite)
    _hex(owner, 64)
    if not isinstance(role, str) or role not in ROLES:
        raise ValueError("Неизвестная роль в приглашении.")
    fields = {"url": _origin(url, pin), "project": project, "invite": invite,
              "owner": owner, "role": role, "pin": pin}
    if fields['url'].startswith('atlas-cf://'):
        generation = hashlib.sha256(invite.encode()).hexdigest()[:32]
        if (urlsplit(url).hostname != project or not isinstance(ticket, str)
                or not re.fullmatch(r'v2\.' + project + r'\.b\.' + generation + r'\.[a-f0-9]{64}', ticket)):
            raise ValueError("Неверное приглашение Cloudflare.")
        fields['ticket'] = ticket
    elif ticket is not None:
        raise ValueError("Неверный канал приглашения.")
    if type(blobs) is not bool or (blobs and not url.startswith("iroh://")):
        raise ValueError("Для ускоренной передачи выберите связь через интернет.")
    if blobs:
        fields["blobs"] = True
    return fields


def invite_link(url, project, invite, owner, role, pin="", blobs=False, ticket=None) -> str:
    fields = _invitation(url, project, invite, owner, role, pin, blobs, ticket)
    return LINK + base64.urlsafe_b64encode(_encode(fields)).rstrip(b"=").decode("ascii")


def parse_invite(link) -> dict:
    try:
        if not isinstance(link, str) or len(link) > 2048:
            raise ValueError
        link = link.strip()
        encoded = link.removeprefix(LINK)
        if encoded == link or not re.fullmatch(r"[A-Za-z0-9_-]+", encoded):
            raise ValueError
        raw = base64.urlsafe_b64decode(encoded + "=" * (-len(encoded) % 4))
        if base64.urlsafe_b64encode(raw).rstrip(b"=").decode("ascii") != encoded:
            raise ValueError
        return _invitation(**_object(raw))
    except (ValueError, TypeError):
        raise ValueError("Проверьте ссылку приглашения Атласа.") from None


class _PinnedTLS(ssl.SSLContext):
    """Проверяем сертификат на том же сокете до отправки заголовков HTTP и WebSocket."""

    def wrap_socket(self, *args, **kwargs):
        from cryptography import x509

        secured = super().wrap_socket(*args, **kwargs)
        try:
            raw = secured.getpeercert(binary_form=True)
            if not hmac.compare_digest(hashlib.sha256(raw).digest(), self.pin):
                raise RelayError("pin")
            cert = x509.load_der_x509_certificate(raw)
            names = cert.extensions.get_extension_for_class(x509.SubjectAlternativeName)
            now = datetime.now(timezone.utc)
            if (self.address not in names.value.get_values_for_type(x509.IPAddress)
                    or not cert.not_valid_before_utc <= now <= cert.not_valid_after_utc):
                raise RelayError("tls")
            return secured
        except (ValueError, x509.ExtensionNotFound) as err:
            secured.close()
            if isinstance(err, RelayError):
                raise
            raise RelayError("tls") from None


def _tls(host, pin):
    if pin:
        context = _PinnedTLS(ssl.PROTOCOL_TLS_CLIENT)
        context.pin = _hex(pin, 64)
        context.address = ip_address(host)
        # В прямом режиме доверяем только указанному сертификату, проверка идёт в wrap_socket.
        context.check_hostname = False
        context.verify_mode = ssl.CERT_NONE
    else:
        context = ssl.SSLContext(ssl.PROTOCOL_TLS_CLIENT)
        context.load_verify_locations(cafile=certifi.where())
    context.minimum_version = ssl.TLSVersion.TLSv1_2
    return context


def _failure(exc):
    if isinstance(exc, RelayError):
        return exc
    if isinstance(exc, InvalidStatus):
        status = exc.response.status_code
        return RelayError({401: "unauthorized", 403: "forbidden", 429: "rate_limited"}.get(status, "protocol"), status)
    if isinstance(exc, InvalidMessage) and isinstance(exc.__cause__, EOFError):
        return RelayError("interrupted")
    if isinstance(exc, (ssl.SSLEOFError, ssl.SSLZeroReturnError, http.client.IncompleteRead,
                        http.client.RemoteDisconnected, ConnectionClosed)):
        return RelayError("interrupted")
    if isinstance(exc, ssl.SSLCertVerificationError):
        return RelayError("tls")
    if isinstance(exc, ssl.SSLError):
        return RelayError("handshake")
    if isinstance(exc, TimeoutError):
        return RelayError("timeout")
    if isinstance(exc, OSError):
        return RelayError("network")
    return RelayError("protocol")


def _check_request(action, data):
    if not isinstance(action, str) or action not in FIELDS:
        raise RelayError("invalid_request")
    expected = set(FIELDS[action].split())
    if action == "push" and "target" in data:
        expected.update(("target", "lease"))
    if data.keys() != expected:
        raise RelayError("invalid_request")
    for key in expected.intersection(("project", "invite", "target", "lease", "op", "device", "code")):
        _hex(data[key], 64 if key in {"device", "code"} else 32)
    if "epoch" in data and not _positive(data["epoch"]):
        raise RelayError("invalid_request")
    if "after" in data and not _position(data["after"]):
        raise RelayError("invalid_request")
    if action == "invite" and data["role"] not in ("editor", "viewer"):
        raise RelayError("invalid_request")
    if "body" in data:
        size = MAX_PRESENCE if action == "presence" else MAX_BODY
        if not isinstance(data["body"], str) or len(data["body"]) > size:
            raise RelayError("too_large")
        if len(base64.b64decode(data["body"], validate=True)) <= crypto_sign_BYTES + Box.NONCE_SIZE:
            raise RelayError("invalid_request")


def _position(value):
    return type(value) is int and 0 <= value < 1 << 64


def _blocks(body, progress):
    # A single sendall timeout covers the whole buffer, even while the socket makes progress.
    view = memoryview(body)
    for start in range(0, len(view), TRANSFER_BLOCK):
        end = min(start + TRANSFER_BLOCK, len(view))
        yield view[start:end]
        if progress:
            progress(end, len(view))


def _response(response, progress=None):
    status = response.status
    expected = response.length
    if 300 <= status < 400:
        raise RelayError("redirect", status)
    if expected is not None and expected > MAX_JSON:
        raise RelayError("too_large", status)
    if progress:
        raw = bytearray()
        while len(raw) <= MAX_JSON:
            block = response.read1(min(TRANSFER_BLOCK, MAX_JSON + 1 - len(raw)))
            if not block:
                break
            raw.extend(block)
            progress(len(raw), expected)
    else:
        raw = response.read(MAX_JSON + 1)
    if len(raw) > MAX_JSON:
        raise RelayError("too_large", status)
    if expected is not None and len(raw) != expected:
        raise RelayError("interrupted", status)
    try:
        data = _object(raw)
    except ValueError:
        raise RelayError("protocol", status) from None
    if status != 200:
        code = data.get("error")
        raise RelayError(code if isinstance(code, str) else "protocol", status)
    return data


class _Incoming:
    def __init__(self, connection):
        self.connection = connection

    def recv(self, timeout=None):
        try:
            message = self.connection.recv(timeout=timeout)
        except TimeoutError:
            raise
        except (OSError, WebSocketException) as exc:
            raise _failure(exc) from None
        if not isinstance(message, str):
            raise RelayError("protocol")
        return message


class _WorkerConnection(http.client.HTTPSConnection):
    """The guest uses a local socket pair. TCP_NODELAY is invalid on it on macOS."""
    def __init__(self, host, port, *, context, timeout, dial):
        super().__init__(host, port, timeout=timeout, context=context)
        self._dial = dial

    def connect(self):
        with self._dial((self.host, self.port), self.timeout) as raw:
            self.sock = self._context.wrap_socket(raw, server_hostname=self.host)


class Relay:
    def __init__(self, url: str, token: str, pin: str = "", *, forward_port=None, guest=None, worker=None):
        _hex(token, 64)
        self.url = _origin(url, pin)
        self._target = urlsplit(self.url)
        # QUIC routes terminate only at a local Atlas helper. TLS authenticates the
        # owner's certificate before either the HTTP token or the upgrade is sent.
        self._worker = worker
        if self._target.scheme == 'atlas-cf':
            if worker is None or forward_port is not None:
                raise RelayError('invalid_url')
            self._target = urlsplit(f'https://127.0.0.1:{self._target.port}')
        elif worker is not None:
            raise RelayError('invalid_url')
        elif self._target.scheme == 'iroh':
            if type(forward_port) is not int or not 1 <= forward_port <= 65535:
                raise RelayError('invalid_url')
            self._target = urlsplit(f'https://127.0.0.1:{self._target.port}')
        elif forward_port is not None:
            raise RelayError('invalid_url')
        # Existing streams and lease renewals keep their route until their last user exits.
        self.guest = guest
        self.path_reports = False
        self.delivery_reports = False
        self._timeout = INTERNET_TIMEOUT if guest is not None or worker is not None else TIMEOUT
        self._port = forward_port or self._target.port
        self._channel = threading.local()
        self._auth = {"Authorization": f"Bearer {token}"}
        self._ssl = _tls(self._target.hostname, pin) if self._target.scheme == "https" else None

    def _connection(self):
        if self._worker:
            return _WorkerConnection(self._target.hostname, self._port, timeout=self._timeout,
                                     context=self._ssl, dial=self._dial)
        if self._ssl:
            return http.client.HTTPSConnection(self._target.hostname, self._port, timeout=self._timeout, context=self._ssl)
        return http.client.HTTPConnection(self._target.hostname, self._port, timeout=TIMEOUT)

    def _dial(self, address, timeout, source_address=None):
        if not self._worker:
            return socket.create_connection(address, timeout=timeout, source_address=source_address)
        if self._worker.stop.is_set():
            raise ConnectionError('Канал Cloudflare выключен.')
        if self._worker.service:
            sock = self._worker.service.open_stream()
            sock.settimeout(timeout)
            return sock
        return self._worker.dial(timeout)

    @contextmanager
    def sending(self):
        # Reuse the TLS session for this sender only. The durable outbox retries
        # unacknowledged packets if the peer or a proxy closes the idle socket.
        with closing(self._connection()) as session:
            self._channel.session = session
            try:
                yield
            finally:
                del self._channel.session

    def call(self, action: str, *, progress=None, download=None, require_zstd=False, delivery=False, **kwargs) -> dict:
        try:
            _check_request(action, kwargs)
        except RelayError:
            raise
        except ValueError:
            raise RelayError("invalid_request") from None
        body = _encode(kwargs)
        if len(body) > MAX_JSON:
            raise RelayError("too_large")
        session = getattr(self._channel, 'session', None)
        client = session or self._connection()
        client.set_debuglevel(0)
        headers = {**self._auth, "Host": self._target.netloc, "Content-Type": "application/json"}
        if delivery:
            if action != "presence" or not self.delivery_reports:
                raise RelayError('invalid_request')
            headers[DELIVERY_HEADER] = '1'
        if (action == 'join' and self.guest is not None) or (action == 'accept' and require_zstd):
            headers['X-Atlas-Blob-Codecs'] = ZSTD
        try:
            if download is not None:
                if action != "pull" or (kwargs["project"], kwargs["after"]) != (download.project, download.after):
                    raise RelayError("invalid_request")
                headers["X-Atlas-Record"] = download.request()
            if action == "push" and len(body) > TRANSFER_BLOCK:
                headers["Content-Length"] = str(len(body))
                body = _blocks(body, progress)
            client.request("POST", "/v1/" + action, body, headers)
            if download is not None and hasattr(download, 'attach'):
                download.attach(client.sock)
            with client.getresponse() as response:
                if download is not None and response.status == 200 and response.getheader("X-Atlas-Record") is not None:
                    data = download.read(response, progress)
                else:
                    # A v1 relay without resumption returns a complete JSON page.
                    if download is not None and response.status == 200 and download.offset:
                        download.reset()
                    data = _response(response, progress if action == "pull" else None)
                _check_result(action, data, kwargs.get("after", 0))
                if action == 'status':
                    self.path_reports = self.guest is not None and response.getheader('X-Atlas-Path-Reports') == '1'
                    self.delivery_reports = response.getheader(DELIVERY_HEADER) == '1'
                return data
        except (OSError, http.client.HTTPException, ValueError) as exc:
            # A timed-out report must not leave the sender in Request-sent for the next push.
            if session is not None:client.close()
            error = _failure(exc)
            error.sync_action = action
            raise error from None
        finally:
            if session is None:
                client.close()

    @contextmanager
    def stream(self, project):
        _hex(project)
        scheme = "wss" if self._ssl else "ws"
        address = (self._target.hostname, self._port or (443 if self._ssl else 80))
        uri = f"{scheme}://{self._target.netloc}/v1/stream?project={project}"
        sock = None
        try:
            # Переданный сокет запрещает библиотеке следовать перенаправлениям.
            sock = self._dial(address, self._timeout)
            sock.settimeout(None)
            connection = connect(
                uri, sock=sock, ssl=self._ssl, proxy=None, additional_headers={**self._auth, DELIVERY_HEADER:'1'},
                open_timeout=self._timeout, close_timeout=2, compression=None, max_size=32 << 10,
                logger=logging.Logger("atlas.stream", level=logging.CRITICAL + 1),
            )
        except (OSError, ValueError, WebSocketException) as exc:
            if sock is not None:
                sock.close()
            raise _failure(exc) from None
        with connection:
            yield _Incoming(connection)


def _check_result(action, data, after):
    if action == "me":
        _hex(data.get("device"), 64)
        valid = type(data.get("owner")) is bool
    elif action in {"join", "status"}:
        _hex(data.get("owner"), 64)
        role = data.get("role")
        valid = isinstance(role, str) and role in (ROLES if action == "join" else ROLES | {"owner", "pending"})
        if action == "status" and role != "pending":
            valid = (valid and _positive(data.get("epoch")) and _position(data.get("start"))
                     and _position(data.get("latest")) and data["start"] <= data["latest"])
            for key in ("member", "pending"):
                if data.get(key) != "":
                    _hex(data.get(key), 64)
                    if data.get(key + "_role") not in ("viewer", "editor"):
                        raise RelayError("protocol")
    elif action == "push":
        valid = _positive(data.get("seq"))
    elif action == "pull":
        latest = data.get("latest")
        events = data.get("events")
        if not _position(latest) or not isinstance(events, list) or len(events) > 128:
            raise RelayError("protocol")
        for event in events:
            if (not isinstance(event, dict) or not _positive(event.get("epoch"))
                    or not _positive(event.get("seq")) or not after < event["seq"] <= latest
                    or not isinstance(event.get("body"), str) or len(event["body"]) > MAX_BODY):
                raise RelayError("protocol")
            _hex(event.get("device"), 64)
            _hex(event.get("op"))
            after = event["seq"]
        return
    else:
        valid = data.get("ok") is True
    if not valid:
        raise RelayError("protocol")
