"""Opt-in initial snapshot for two Atlas Macs. Only the sealed manifest travels through the v1 journal."""
import hashlib
import json
import os
from pathlib import Path
import re
import secrets
import select
import socket
import stat
import subprocess
import tempfile
import threading
import time
import zlib
import zstandard

from nacl.exceptions import CryptoError
from nacl.secret import SecretBox

import transport
from team_store import ROOM_ID, local, packed, require, save_local

BLOCK = 256 << 10
MAX_FILE = 132 << 20
WINDOW_LOG = 26
ERROR = 'Не удалось проверить снимок проекта.'
LIMIT = 'Копия проекта превышает 128 МиБ. Выберите меньше версий.'
ROUTES = ('direct', 'relay', 'unknown')
KEYS = ('blob-out:', 'blob-in:', 'blob-result:', 'blob-receipt:', 'blob-ack:')


def check_offer(obj, test):
    fields = {'kind', 'id', 'hash', 'digest', 'client', 'key', 'size', 'original'}
    if obj.get('codec') == transport.ZSTD:fields.add('codec')
    if test:
        fields.add('port')
        require(type(obj.get('port')) is int and 0 < obj['port'] <= 65535, ERROR)
    require(set(obj) == fields and obj['kind'] == 'blob-snapshot', ERROR)
    for name in ('id', 'hash', 'digest', 'client', 'key'):
        require(isinstance(obj[name], str) and re.fullmatch('[0-9a-f]{64}', obj[name]), ERROR)
    require(type(obj['size']) is int and 0 < obj['size'] <= MAX_FILE and
            type(obj['original']) is int and 0 < obj['original'] <= transport.MAX_SNAPSHOT, LIMIT)


def compressed_chunks(raw, zstd):
    if zstd:
        # One history window across encrypted chunks. Resume offsets still refer to ciphertext.
        params=zstandard.ZstdCompressionParameters.from_level(10, window_log=WINDOW_LOG,
                                                               enable_ldm=True, write_content_size=True)
        encoder=zstandard.ZstdCompressor(compression_params=params)
        yield from encoder.read_to_iter(raw, size=len(raw), read_size=BLOCK, write_size=BLOCK)
    else:
        for pos in range(0,len(raw),BLOCK):
            yield zlib.compress(raw[pos:pos+BLOCK],3)


def write_snapshot(file, raw, key, zstd=False):
    """Limit scratch buffers even for incompressible resources."""
    require(0 < len(raw) <= transport.MAX_SNAPSHOT, LIMIT)
    cipher = SecretBox(bytes.fromhex(key))
    digest = hashlib.sha256()
    for data in compressed_chunks(raw,zstd):
        chunk = cipher.encrypt(data)
        frame = len(chunk).to_bytes(4, 'big') + chunk
        file.write(frame)
        digest.update(frame)
    return digest.hexdigest()


def read_snapshot(path, ticket):
    # Check the entire ciphertext against the signed manifest before decoding any frame.
    cipher = SecretBox(bytes.fromhex(ticket['key']))
    zstd = ticket.get('codec') == transport.ZSTD
    require(0 < ticket['original'] <= transport.MAX_SNAPSHOT and 0 < ticket['size'] <= MAX_FILE, LIMIT)
    raw = bytearray()
    with os.fdopen(os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK), 'rb') as file:
        meta = os.fstat(file.fileno())
        require(stat.S_ISREG(meta.st_mode) and meta.st_size == ticket['size'] and meta.st_nlink == 1, ERROR)
        require(hashlib.file_digest(file, 'sha256').hexdigest() == ticket['digest'], ERROR)
        file.seek(0)
        try:
            while file.tell()<meta.st_size:
                length = int.from_bytes(file.read(4), 'big')
                require(0 < length < BLOCK + 4096, ERROR)
                data=cipher.decrypt(file.read(length))
                if zstd:
                    require(0<len(data)<=BLOCK,ERROR)
                    raw.extend(data)
                    continue
                expected = min(BLOCK, ticket['original'] - len(raw))
                require(expected>0,ERROR)
                decoder = zlib.decompressobj()
                plain = decoder.decompress(data, expected + 1)
                require(len(plain) == expected and decoder.eof and not decoder.unused_data, ERROR)
                raw.extend(plain)
            if zstd:
                header=zstandard.get_frame_parameters(raw)
                require(header.content_size==ticket['original'] and header.window_size<=1<<WINDOW_LOG
                        and not header.dict_id, ERROR)
                raw=zstandard.ZstdDecompressor().decompress(raw,max_output_size=ticket['original'],
                                                           allow_extra_data=False)
            require(len(raw)==ticket['original'],ERROR)
        except (CryptoError, zlib.error, zstandard.ZstdError, TypeError) as error:
            raise ValueError(ERROR) from error
        require(not file.read(1), ERROR)
    result = transport._object(raw)
    require(result.get('kind') == 'snapshot', ERROR)
    return result


def stop_process(child):
    if child.stdin:
        child.stdin.close()
    try:
        child.wait(timeout=2)
    except subprocess.TimeoutExpired:
        child.kill()
        child.wait()
    child.stdout.close()


def read_event(child, timeout):
    if not select.select([child.stdout], [], [], timeout)[0]:
        raise transport.RelayError('timeout')
    line = child.stdout.readline(1024)
    if not line.endswith(b'\n'):
        raise transport.RelayError('interrupted')
    return transport._object(line)


class Transfers:
    def __init__(self, sync):
        self.sync = sync
        self.store = sync.store
        self.internet = sync.internet
        self.root = self.store.path.parent.resolve() / 'Transfers'
        self.processes = {}
        self.lock = threading.Lock()

    def folder(self, board):
        require(ROOM_ID.fullmatch(board), ERROR)
        for directory in (self.root, self.root / board):
            directory.mkdir(mode=0o700, exist_ok=True)
            meta = directory.lstat()
            require(stat.S_ISDIR(meta.st_mode) and meta.st_uid == os.getuid() and not meta.st_mode & 0o077, ERROR)
        return directory

    def stop(self, board=None):
        with self.lock:
            children = [self.processes.pop(k) for k in list(self.processes) if not board or k == board]
        for child in children:
            if child.args[-1] == 'blob-fetch':
                # The worker owns its output pipe and will reap it.
                if child.poll() is None:child.terminate()
            else:
                stop_process(child)

    def clear(self, db, board):
        for prefix in KEYS:
            db.execute('DELETE FROM team_local WHERE k=?', (prefix+board,))
        self.discard(board)

    def discard(self, board):
        self.stop(board)
        if not ROOM_ID.fullmatch(board) or not self.root.exists():return
        directory = self.folder(board)
        for file in directory.iterdir():
            if file.name == 'snapshot' or re.fullmatch(r'\.[0-9a-f]{64}\.part', file.name):
                file.unlink(missing_ok=True)
        try:directory.rmdir()
        except OSError:pass

    def command(self, name, args):
        command = [self.internet.binary, name]
        data = packed(dict(args, relay=self.internet.gateways.pool, test=self.internet.test,
                           portmap=self.internet.use_portmap)) + b'\n'
        env = {'PATH':'/usr/bin:/bin'}
        if name == 'blob-info':
            try:
                return transport._object(subprocess.check_output(command, input=data, timeout=15, env=env))
            except subprocess.SubprocessError as exc:
                raise ValueError(ERROR) from exc
        child = subprocess.Popen(command, stdin=subprocess.PIPE, stdout=subprocess.PIPE,
                                 stderr=subprocess.DEVNULL, env=env, bufsize=0)
        try:
            child.stdin.write(data)
            if name == 'blob-fetch':child.stdin.close()
        except OSError:
            stop_process(child)
            raise
        return child

    def prepare(self, db, board, event, zstd=False):
        path = self.folder(board) / 'snapshot'
        secret, client, key = (secrets.token_hex(32) for _ in range(3))
        raw = packed(event)
        with tempfile.TemporaryDirectory(dir=path.parent) as stage:
            candidate = Path(stage) / 'snapshot'
            with candidate.open('xb') as file:
                digest = write_snapshot(file, raw, key, zstd)
                file.flush()
                os.fsync(file.fileno())
            meta = self.command('blob-info', dict(path=str(candidate), secret=secret, client=client))
            os.replace(candidate, path)
        ticket = dict(kind='blob-snapshot', id=meta['id'], hash=meta['hash'], key=key, client=client,
                      original=len(raw), size=path.stat().st_size, digest=digest)
        if zstd:ticket['codec']=transport.ZSTD
        if self.internet.test:
            with socket.socket(socket.AF_INET, socket.SOCK_DGRAM) as sock:
                sock.bind(('127.0.0.1', 0))
                ticket['port'] = sock.getsockname()[1]
        check_offer(ticket, self.internet.test)
        save_local(db, 'blob-out:'+board, dict(id=ticket['id'], hash=ticket['hash'], port=ticket.get('port'),
                   original=len(raw), size=ticket['size'], keys=self.store.vault.seal(secret+client),codec=ticket.get('codec','zlib'),
                   pending=self.store.vault.seal(packed(ticket).decode())))

    def publish(self, db, board):
        offer = local(db, 'blob-out:'+board)
        require(offer and offer.get('pending'), ERROR)
        ticket = json.loads(self.store.vault.open(offer.pop('pending')))
        save_local(db, 'blob-out:'+board, offer)
        return ticket

    def accept(self, db, info, ticket):
        board = info['board']
        require(info['state'] == 'receiving' and info['peer'] == info['owner'] and
                info['server'].startswith('iroh://') and local(db, 'blobs:'+board) is True and
                not local(db, 'blob-in:'+board), ERROR)
        check_offer(ticket, self.internet.test)
        save_local(db, 'blob-in:'+board, dict(hash=ticket['hash'], size=ticket['size'],
                   ticket=self.store.vault.seal(packed(ticket).decode())))

    def serve(self, board):
        with self.lock:
            child = self.processes.get(board)
            if child and child.poll() is None:return
            if child:stop_process(self.processes.pop(board))
            with self.store.db(False) as db:
                offer = local(db, 'blob-out:'+board)
                if not offer or offer.get('pending') or self.sync.trashed(db, board):return
            if self.store.stopping.is_set() or not self.internet.enabled:return
            keys = self.store.vault.open(offer['keys'])
            child = self.command('blob-serve', dict(path=str(self.folder(board)/'snapshot'),
                secret=keys[:64], client=keys[64:], test_port=offer['port']))
            self.processes[board] = child
        try:
            ready = read_event(child, 25)
            require(all(ready.get(k) == offer[k] for k in ('id','hash','port')), ERROR)
        except (OSError,ValueError):
            self.stop(board)
            raise

    def saved(self, db, board):
        pending = local(db, 'blob-in:'+board)
        if not pending:return None
        folder = self.folder(board)
        for file in (folder/'snapshot', folder/('.'+pending['hash']+'.part')):
            try:meta = file.lstat()
            except FileNotFoundError:continue
            if stat.S_ISREG(meta.st_mode) and 0 < meta.st_size <= pending['size']:
                return dict(direction='pull', blobs=True, bytes=meta.st_size, offset=meta.st_size,
                            total=pending['size'], route='unknown')
        return None

    def fetch(self, board, pending, request):
        ticket = json.loads(self.store.vault.open(pending['ticket']))
        check_offer(ticket, self.internet.test)
        path = self.folder(board)/'snapshot'
        args = dict(path=str(path), peer=ticket['id'], hash=ticket['hash'], client=ticket['client'],
                    size=ticket['size'], test_port=ticket.get('port'))
        result = dict(total=ticket['size'], original=ticket['original'], resumed=ticket['size'],
                      route='unknown',codec=ticket.get('codec','zlib'))
        if not path.exists():
            with self.lock:
                if request.stopped or self.store.stopping.is_set() or not self.internet.enabled:
                    raise transport.RelayError('interrupted')
                child = self.command('blob-fetch', args)
                self.processes[board] = child
            try:
                last, updated, previous = None, 0, 0
                while True:
                    event = read_event(child, 60)
                    if request.stopped:raise transport.RelayError('interrupted')
                    n, route = event['bytes'], event['route']
                    require(type(n) is int and (last or 0) <= n <= result['total'] and route in ROUTES, ERROR)
                    if last is None:result['resumed'] = n
                    result['route'] = route
                    now=time.monotonic()
                    if last is None or n == result['total'] or now - updated > .4 or last == 0:
                        speed=int((n-previous)/(now-updated)) if updated and now>updated else 0
                        with self.store.changed:
                            self.sync.progress[board,'pull'] = dict(direction='pull', blobs=True, bytes=n, route=route,
                                                               rx_bps=speed,rtt_ms=event.get('rtt_ms'),
                                                               offset=result['resumed'], total=result['total'])
                        self.store.notify()
                        previous,updated = n,now
                    last = n
                    if event.get('done') is True:
                        require(n == result['total'], ERROR)
                        break
            finally:
                with self.lock:self.processes.pop(board, None)
                stop_process(child)
                with self.store.changed:self.sync.progress.pop((board,'pull'), None)
                self.store.notify()
        try:
            snapshot = read_snapshot(path, ticket)
        except ValueError:
            path.unlink(missing_ok=True)
            raise
        return snapshot, result

    def receipt(self, db, board, notice):
        digest = notice.get('hash')
        if not isinstance(digest, str) or not re.fullmatch('[0-9a-f]{64}', digest):return False
        if local(db, 'blob-ack:'+board) == digest:return True
        offer = local(db, 'blob-out:'+board)
        if not offer or 'pending' in offer or digest != offer['hash']:return False
        route, resumed = notice.get('route'), notice.get('resumed')
        if route not in ROUTES or type(resumed) is not int or not 0 <= resumed <= offer['size']:return False
        save_local(db, 'blob-result:'+board, dict(total=offer['size'], original=offer['original'],
                                                resumed=resumed, route=route,codec=offer.get('codec','zlib')))
        save_local(db, 'blob-ack:'+board, digest)
        db.execute('DELETE FROM team_local WHERE k=?', ('blob-out:'+board,))
        return True
