"""Прямая связь на выбранном локальном интерфейсе до закрытия приложения."""

import atexit
from datetime import datetime, timedelta, timezone
from ipaddress import ip_address, ip_network
import json
import os
from pathlib import Path
import re
import socket
import stat
import subprocess
import tempfile
import threading
import time

PRIVATE = tuple(map(ip_network, ("10.0.0.0/8", "172.16.0.0/12", "192.168.0.0/16", "fc00::/7")))
START_TIMEOUT = 8
STOP_TIMEOUT = 12


def transport_binary(binary):
    """Revalidate downloaded helpers before launching them, including after a hot install."""
    database=os.environ.get('ATLAS_COMPONENT_PROFILE')
    if not database:
        return binary
    result=subprocess.run([os.environ['ATLAS_TRUSTED_CORE'], database, 'components', 'path', 'team'],
                          stdin=subprocess.DEVNULL, capture_output=True, timeout=15)
    if result.returncode or Path(binary) not in (Path(os.fsdecode(result.stdout).rstrip('\n')) / name
                                                for name in ('atlas-sync','atlas-internet')):
        raise OSError('Компонент связи повреждён. Скачайте его заново в разделе «Плагины».')
    return binary


def _private(address):
    return getattr(address, "scope_id", None) is None and any(address in network for network in PRIVATE)


def addresses() -> list[str]:
    """Доступные частные адреса Mac без пробных соединений с внешними узлами."""
    try:
        text = subprocess.run(
            ["/sbin/ifconfig", "-a"], capture_output=True, check=True, timeout=3,
            encoding="ascii", errors="replace", env={"LC_ALL": "C"},
        ).stdout
    except (OSError, subprocess.SubprocessError):
        return []
    found = set()
    active = False
    for line in text.splitlines():
        if line and not line.startswith((" ", "\t")):
            active = bool(re.search(r"\bUP\b", line)) and "LOOPBACK" not in line
        if not active:
            continue
        match = re.match(r"\s+inet6?\s+(\S+)", line)
        if match:
            try:
                address = ip_address(match[1])
            except ValueError:
                continue
            if _private(address):
                found.add(str(address))
    return sorted(found, key=lambda value: (":" in value, value))


def _identity(ip):
    from cryptography import x509
    from cryptography.hazmat.primitives import hashes, serialization
    from cryptography.hazmat.primitives.asymmetric import ec
    from cryptography.x509.oid import NameOID

    now = datetime.now(timezone.utc)
    subject = x509.Name([x509.NameAttribute(NameOID.COMMON_NAME, "Atlas")])
    key = ec.generate_private_key(ec.SECP256R1())
    cert = (x509.CertificateBuilder().subject_name(subject).issuer_name(subject)
            .public_key(key.public_key()).serial_number(x509.random_serial_number())
            .not_valid_before(now - timedelta(minutes=5)).not_valid_after(now + timedelta(days=365))
            .add_extension(x509.SubjectAlternativeName([x509.IPAddress(ip)]), critical=False)
            .add_extension(x509.BasicConstraints(ca=False, path_length=None), critical=True)
            .sign(key, hashes.SHA256()))
    return cert.public_bytes(serialization.Encoding.PEM) + key.private_bytes(
        serialization.Encoding.PEM, serialization.PrivateFormat.PKCS8, serialization.NoEncryption()
    )


def _certificate(root, ip):
    from cryptography import x509
    from cryptography.hazmat.primitives import hashes

    path = root / f"tls-{ip.packed.hex()}.pem"
    if not path.exists():
        with tempfile.NamedTemporaryFile(dir=root) as tmp:
            tmp.write(_identity(ip))
            tmp.flush()
            os.fsync(tmp.fileno())
            os.link(tmp.name, path)
    info = path.lstat()
    if not stat.S_ISREG(info.st_mode) or info.st_uid != os.getuid() or info.st_mode & 0o077:
        raise ValueError("Сертификат прямой связи должен быть доступен только владельцу.")
    try:
        cert = x509.load_pem_x509_certificate(path.read_bytes())
    except ValueError:
        raise ValueError("Повреждён сертификат прямой связи.") from None
    if cert.not_valid_after_utc <= datetime.now(timezone.utc):
        raise ValueError("Истёк сертификат прямой связи. Нужна повторная привязка.")
    return path, cert.fingerprint(hashes.SHA256()).hex()


class Direct:
    def __init__(self, root: Path, binary: Path, host: str, port: int):
        if not isinstance(host, str) or "%" in host:
            raise ValueError("Выберите локальный адрес.")
        try:
            self._ip = ip_address(host)
        except ValueError:
            raise ValueError("Выберите локальный адрес.") from None
        if not (self._ip.is_loopback or _private(self._ip)):
            raise ValueError("Подходит только адрес частной сети.")
        if type(port) is not int or not 0 <= port <= 65535:
            raise ValueError("Неверный порт прямого соединения.")
        self._root = Path(root).absolute()
        self._binary = Path(binary).absolute()
        self._port = port
        self._lock = threading.RLock()
        self._process = None

    def _listen(self):
        family = socket.AF_INET if self._ip.version == 4 else socket.AF_INET6
        with socket.socket(family) as sock:
            sock.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
            sock.bind((str(self._ip), self._port))
            self._port = sock.getsockname()[1]
        host = str(self._ip) if self._ip.version == 4 else f"[{self._ip}]"
        return f"{host}:{self._port}"

    def _command(self, name):
        return subprocess.run(
            [transport_binary(self._binary), name], stdin=subprocess.DEVNULL, capture_output=True,
            env=self._env, timeout=4, cwd=self._root,
        )

    def start(self) -> dict:
        with self._lock:
            if self._process is not None:
                if self._process.poll() is None:
                    return dict(self._endpoint)
                self.stop()
            try:
                self._root.mkdir(mode=0o700, parents=True, exist_ok=True)
                info = self._root.lstat()
                if not stat.S_ISDIR(info.st_mode) or info.st_uid != os.getuid() or info.st_mode & 0o077:
                    raise ValueError("Для прямой связи нужен закрытый каталог с правами 0700.")
                listen = self._listen()
                cert, pin = _certificate(self._root, self._ip)
                self._endpoint = {"url": "https://" + listen, "pin": pin}
                self._env = {
                    "ATLAS_DATA_DIR": str(self._root), "ATLAS_LISTEN": listen,
                    "ATLAS_PUBLIC_URL": self._endpoint["url"], "ATLAS_WATCH_STDIN": "1",
                    "ATLAS_TLS_CERT": str(cert), "ATLAS_TLS_KEY": str(cert),
                }
                self._process = subprocess.Popen(
                    [transport_binary(self._binary), "serve"], stdin=subprocess.PIPE, stdout=subprocess.DEVNULL,
                    stderr=subprocess.DEVNULL, env=self._env, cwd=self._root,
                )
                atexit.register(self.stop)
                until = time.monotonic() + START_TIMEOUT
                while self._process.poll() is None and time.monotonic() < until:
                    if self._command("healthcheck").returncode == 0 and self._process.poll() is None:
                        return dict(self._endpoint)
                    time.sleep(0.05)
            except (OSError, subprocess.SubprocessError):
                self.stop()
                raise ValueError("Не удалось запустить прямую связь. Проверьте адрес, порт и установку.") from None
            self.stop()
            raise ValueError("Прямая связь не готова. Проверьте адрес и порт.")

    def open_stream(self):
        """Only the live, local Atlas service may be reached from the Worker."""
        with self._lock:
            if not self._ip.is_loopback or self._process is None or self._process.poll() is not None:
                raise ConnectionError('Локальная служба недоступна.')
            sock = socket.create_connection((str(self._ip), self._port), timeout=5)
            if self._process.poll() is not None:
                sock.close()
                raise ConnectionError('Локальная служба остановлена.')
            sock.settimeout(None)
            return sock

    def pair(self) -> str:
        with self._lock:
            if self._process is None or self._process.poll() is not None:
                raise ValueError("Сначала запустите прямую связь.")
            try:
                response = self._command("pair")
                if response.returncode != 0:
                    raise ValueError
                data = json.loads(response.stdout)
                if (data["url"] != self._endpoint["url"] or data["expires"] <= time.time()
                        or not re.fullmatch("[0-9a-f]{64}", data["code"])):
                    raise ValueError
                return data["code"]
            except (OSError, ValueError, KeyError, TypeError, subprocess.SubprocessError):
                raise ValueError("Код не выдан. Проверьте, не привязан ли владелец.") from None

    def stop(self):
        with self._lock:
            process = self._process
            if process is None:
                return
            atexit.unregister(self.stop)
            process.stdin.close()
            try:
                process.wait(timeout=STOP_TIMEOUT)
            except subprocess.TimeoutExpired:
                process.kill()
                process.wait()
            self._process = None
