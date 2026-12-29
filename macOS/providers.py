"""Текстовые ответы от подключений, выбранных владельцем этого Mac."""
import http.client
import io
import json
import os
from pathlib import Path
import re
import signal
import socket
import ssl
import stat
import subprocess
import sys
import tempfile
import threading
import time
from urllib.parse import quote, urlsplit

import certifi


KINDS = {
    "openai": "OpenAI и совместимые API",
    "anthropic": "Anthropic Messages",
    "ollama": "Ollama на этом компьютере",
    "codex": "Codex CLI по подписке",
    "claude": "Claude Code по подписке",
}
_DEFAULTS = {
    "openai": "https://api.openai.com/v1",
    "anthropic": "https://api.anthropic.com/v1",
    "ollama": "http://127.0.0.1:11434",
}
_LOCAL = {"localhost", "127.0.0.1", "::1"}
_LIMIT = 2 * 1024 * 1024
_MODEL = re.compile(r"[a-zA-Z0-9][a-zA-Z0-9._:/+-]{0,159}")
_TIMEOUT = "Время ожидания истекло. Проверьте состояние запроса перед повтором."
_CANCELLED = "Запрос отменён."
_BAD_REPLY = "Сервис вернул неподдерживаемый ответ."


class _Failure(ValueError):
    pass


def _require(ok, reason):
    if not ok:
        raise _Failure(reason)


def _endpoint(kind, raw):
    url = raw or _DEFAULTS[kind]
    _require(len(url) < 1024 and all(32 < ord(c) < 127 and c not in "?#@\\%" for c in url),
             "Адрес не должен содержать секретов, параметров и фрагментов.")
    try:
        parts = urlsplit(url)
        host = parts.hostname
        port = parts.port
    except ValueError:
        raise _Failure("Некорректный адрес сервиса.") from None
    expected_host = "[::1]" if host == "::1" else host
    _require(host and parts.netloc.lower() == (f"{expected_host}:{port}" if port else expected_host)
             and port != 0 and
             (host == "::1" or re.fullmatch(r"[a-zA-Z0-9.-]+", host)) and
             re.fullmatch(r"[/a-zA-Z0-9._~-]*", parts.path) and ".." not in parts.path,
             "Некорректный адрес сервиса.")
    _require(parts.scheme == "https" or (parts.scheme == "http" and host in _LOCAL),
             "Для внешнего сервиса нужен HTTPS.")
    _require(kind != "ollama" or host in _LOCAL, "Для Ollama выберите адрес на этом компьютере.")
    prefix = parts.path.rstrip("/") or ("/api" if kind == "ollama" else "/v1")
    return f"{parts.scheme}://{parts.netloc}{prefix}"


def validate(config):
    _require(isinstance(config, dict) and isinstance(config.get("kind"), str) and config["kind"] in KINDS,
             "Неизвестный тип подключения.")
    kind = config["kind"]
    timeout = config.get("timeout", 120)
    _require(type(timeout) is int and 1 <= timeout <= 300, "Время ожидания от 1 до 300 секунд.")
    _require(all(isinstance(config.get(key, ""), str) for key in ("url", "path", "model")),
             "Проверьте параметры подключения.")
    model = config.get("model", "")
    _require(not model or _MODEL.fullmatch(model), "Проверьте идентификатор модели.")
    _require(kind != "ollama" or not model.lower().endswith((":cloud", "-cloud")),
             "Для этого подключения нужна локальная модель Ollama.")
    result = {**config, "timeout": timeout, "model": model}
    if kind in _DEFAULTS:
        result["url"] = _endpoint(kind, config.get("url", ""))
    else:
        path = config.get("path", "")
        _require(not path or (path.startswith("/") and "\0" not in path and Path(path).name == kind),
                 f"Укажите полный путь к программе {kind}.")
    return result


def _remaining(deadline, cancel):
    _require(not cancel.is_set(), _CANCELLED)
    remaining = deadline - time.monotonic()
    _require(remaining > 0, _TIMEOUT)
    return remaining


_DRAFT_LIMIT = 128 * 1024
_DRAFT_INTERVAL = .25
_STREAM_TYPES = {"text/event-stream", "application/x-ndjson", "application/ndjson"}
_HIDDEN = re.compile(r"<\s*/?\s*(?:think|thinking|reasoning|analysis)\b", re.I)


def _events(response, sse, deadline, cancel):
    """Bound the entire wire response, including metadata and discarded provider fields."""
    left = _LIMIT
    pending = bytearray()
    while True:
        _remaining(deadline, cancel)
        line = response.readline(left + 1)
        if not line:
            if pending:
                yield pending
            break
        left -= len(line)
        _require(left >= 0, "Ответ сервиса слишком большой.")
        line = line.rstrip(b"\r\n")
        if not sse:
            if line.strip():
                yield line
        elif not line:
            if pending:
                yield pending
                pending = bytearray()
        elif line.startswith(b"data:"):
            if pending:
                pending.extend(b"\n")
            pending.extend(line[5:].lstrip(b" "))


def _visible_fragment(source, secret):
    """Only HTML in the public text channel can reach the transient preview."""
    if secret:
        _require(secret not in source, "Ответ содержит ключ подключения.")
        # A secret can cross chunk boundaries. Delay only the matching suffix.
        start = source.find(secret[0], max(0, len(source) - len(secret) + 1))
        while start >= 0:
            if secret.startswith(source[start:]):
                source = source[:start]
                break
            start = source.find(secret[0], start + 1)
    _require("\0" not in source and not _HIDDEN.search(source), _BAD_REPLY)
    source = source.lstrip()
    if source.startswith("```"):
        source = source.partition("\n")[2].removesuffix("```").lstrip()
    if re.match(r"^<(?:!doctype\b|[a-z][\w-]*(?:\s|/?>))", source, re.I):
        return source[:_DRAFT_LIMIT]
    return ""


def _openai_chunk(chunk, state):
    choices = chunk["choices"]
    if not choices and chunk.get("usage"):
        return ""
    _require(isinstance(choices, list) and len(choices) == 1, _BAD_REPLY)
    choice = choices[0]
    _require(choice.get("index", 0) == 0 and not state["stop"], _BAD_REPLY)
    delta = choice.get("delta") or {}
    _require(not (delta.get("tool_calls") or delta.get("function_call") or delta.get("refusal")), _BAD_REPLY)
    _require(choice.get("finish_reason") in (None, "stop"), _BAD_REPLY)
    state["stop"] = choice.get("finish_reason") == "stop"
    return delta.get("content") or ""


def _anthropic_chunk(chunk, state):
    event = chunk["type"]
    if event == "message_start":
        state["usage"].update(chunk["message"].get("usage") or {})
    elif event == "content_block_start":
        block = chunk["content_block"]
        _require(block["type"] not in ("tool_use", "server_tool_use"), _BAD_REPLY)
        if block["type"] == "text":
            state["text_index"] = chunk["index"]
            prefix = "\n" if state["has_text"] else ""
            state["has_text"] = True
            return prefix + block.get("text", "")
    elif event == "content_block_delta":
        delta = chunk["delta"]
        if delta["type"] == "text_delta" and chunk["index"] == state["text_index"]:
            return delta["text"]
    elif event == "content_block_stop":
        state["text_index"] = None
    elif event == "message_delta":
        _require(chunk["delta"].get("stop_reason") in ("end_turn", "stop_sequence"), _BAD_REPLY)
        state["stop"] = True
    elif event == "message_stop":
        _require(state["stop"], _BAD_REPLY)
        state["done"] = True
    return ""


def _streamed(kind, response, secret, deadline, cancel, on_html):
    output = io.StringIO()
    state = dict(done=False, stop=False, usage={}, text_index=None, has_text=False)
    next_preview = 0
    for raw in _events(response, kind != "ollama", deadline, cancel):
        if kind == "openai" and raw.strip() == b"[DONE]":
            _require(state["stop"], _BAD_REPLY)
            state["done"] = True
            break
        chunk = json.loads(raw)
        _require(isinstance(chunk, dict) and "error" not in chunk, _BAD_REPLY)
        if isinstance(chunk.get("usage"), dict):
            state["usage"].update(chunk["usage"])
        if kind == "openai":
            part = _openai_chunk(chunk, state)
        elif kind == "anthropic":
            part = _anthropic_chunk(chunk, state)
        else:
            msg = chunk.get("message", {})
            _require(not msg.get("tool_calls") and not msg.get("function_call"), _BAD_REPLY)
            _require(chunk.get("done_reason") in (None, "stop"), _BAD_REPLY)
            part = msg.get("content", "")
            if chunk.get("done") is True:
                state["done"] = True
                state["usage"] = chunk
        _require(isinstance(part, str), _BAD_REPLY)
        output.write(part)
        if part and time.monotonic() >= next_preview:
            preview = _visible_fragment(output.getvalue(), secret)
            if preview:
                _remaining(deadline, cancel)
                on_html(preview, output.tell())
            if preview or output.tell() > 256:
                next_preview = time.monotonic() + _DRAFT_INTERVAL
        if state["done"]:
            break
    _require(state["done"], _BAD_REPLY)
    body = output.getvalue()
    _require(not _HIDDEN.search(body), _BAD_REPLY)
    return _answer(body, state["usage"], secret)


def _http(cfg, secret, prompt, deadline, cancel, cursor="", on_html=None):
    kind = cfg["kind"]
    parts = urlsplit(cfg["url"])
    model = cfg["model"]
    headers = {"Accept": "application/json", "Content-Type": "application/json"}
    if kind != "ollama":
        _require(not secret or (isinstance(secret, str) and re.fullmatch(r"[!-~]{1,8192}", secret)),
                 "Проверьте ключ подключения.")
        _require(secret or parts.hostname in _LOCAL, "Укажите ключ API.")
        if kind == "anthropic":
            headers["anthropic-version"] = "2023-06-01"
            if secret:
                headers["x-api-key"] = secret
        elif secret:
            headers["Authorization"] = "Bearer " + secret
    timeout = _remaining(deadline, cancel)
    if parts.scheme == "https":
        ctx = ssl.create_default_context(cafile=certifi.where())
        conn = http.client.HTTPSConnection(parts.hostname, parts.port, timeout=timeout, context=ctx)
    else:
        host = "127.0.0.1" if parts.hostname == "localhost" else parts.hostname
        conn = http.client.HTTPConnection(host, parts.port, timeout=timeout)
    payload = None
    route = "/tags" if kind == "ollama" else "/models"
    if cursor:
        route += "?after_id=" + quote(cursor, safe="")
    if prompt is not None:
        body = {"model": model, "messages": [{"role": "user", "content": prompt}], "stream": on_html is not None}
        if on_html is not None:
            headers["Accept"] = ("application/x-ndjson" if kind == "ollama" else "text/event-stream") + ", application/json"
        if kind == "anthropic":
            body["max_tokens"] = 4096
        payload = json.dumps(body, ensure_ascii=False).encode()
        route = {"ollama": "/chat", "anthropic": "/messages", "openai": "/chat/completions"}[kind]

    # Закрываем соединение при отмене, в том числе во время медленного чтения.
    finished = threading.Event()
    outcome = []
    connected = None

    def send():
        nonlocal connected
        try:
            conn.connect()
            # HTTP/1.0 may detach conn.sock while the response is still blocked on a read.
            connected = conn.sock
            _remaining(deadline, cancel)
            conn.request("GET" if payload is None else "POST", parts.path + route, payload, headers)
            with conn.getresponse() as response:
                code = response.status
                _require(not 300 <= code < 400, "Перенаправление запрещено. Укажите конечный адрес API.")
                if code == 401:
                    raise _Failure("Сервис не принял ключ API. Проверьте его в настройках помощника.")
                if code == 403:
                    raise _Failure("Сервис запретил запрос. Проверьте права ключа и доступ к модели.")
                if code == 429:
                    raise _Failure("Достигнут лимит запросов сервиса. Проверьте баланс и повторите позже.")
                _require(200 <= code < 300, f"Сервис отклонил запрос (HTTP {code}).")
                if on_html is not None and response.headers.get_content_type() in _STREAM_TYPES:
                    outcome.append(_streamed(kind, response, secret, deadline, cancel, on_html))
                    return
                raw = response.read(_LIMIT + 1)
            _require(len(raw) <= _LIMIT, "Ответ сервиса слишком большой.")
            decoded = json.loads(raw)
            _require(isinstance(decoded, dict), _BAD_REPLY)
            if on_html is not None:
                decoded = _parse(kind, decoded, secret)
                _require(not _HIDDEN.search(decoded["text"]), _BAD_REPLY)
            outcome.append(decoded)
        except _Failure as error:
            # Holding the exception retains the worker stack, potentially including a full prompt.
            outcome.append(str(error))
        except ssl.SSLError:
            outcome.append("Не удалось проверить защищённое соединение с сервисом.")
        except TimeoutError:
            outcome.append(_TIMEOUT)
        except (ValueError, RecursionError, AttributeError, KeyError, TypeError, IndexError, OverflowError):
            outcome.append(_BAD_REPLY)
        except (OSError, http.client.HTTPException):
            outcome.append("Сервис недоступен. Проверьте адрес и состояние запроса.")
        finally:
            conn.close()
            finished.set()

    threading.Thread(target=send, daemon=True).start()
    try:
        while not finished.wait(0.1):
            _remaining(deadline, cancel)
        _remaining(deadline, cancel)
    except _Failure:
        sock = connected or conn.sock
        if sock:
            try:
                sock.shutdown(socket.SHUT_RDWR)
            except OSError:
                pass
        raise
    _require(outcome, _BAD_REPLY)
    if isinstance(outcome[0], str):
        raise _Failure(outcome[0])
    _require(isinstance(outcome[0], dict), _BAD_REPLY)
    return outcome[0]


def _answer(text, usage, secret=""):
    _require(isinstance(text, str) and text.strip() and "\0" not in text, "Не получен текстовый ответ.")
    _require(len(text.encode()) <= _LIMIT, "Ответ слишком большой.")
    if secret:
        _require(secret not in text, "Ответ содержит ключ подключения.")
    counts = {}
    if isinstance(usage, dict):
        for key, names in (("input_tokens", ("input_tokens", "prompt_tokens", "prompt_eval_count")),
                           ("output_tokens", ("output_tokens", "completion_tokens", "eval_count"))):
            value = next((usage[k] for k in names if k in usage), None)
            if type(value) is int and 0 <= value <= 10**10:
                counts[key] = value
    return {"text": text, "usage": counts}


def _parse(kind, response, secret):
    _require("error" not in response, "Сервис не смог выполнить запрос.")
    if kind == "anthropic":
        _require(response.get("stop_reason") not in ("tool_use", "max_tokens", "refusal"), _BAD_REPLY)
        text = "\n".join(b["text"] for b in response["content"] if b["type"] == "text")
        return _answer(text, response.get("usage"), secret)
    if kind == "ollama":
        _require(response.get("done") is True and response.get("done_reason") != "length", _BAD_REPLY)
        message = response["message"]
        usage = response
    else:
        choice = response["choices"][0]
        _require(choice.get("finish_reason") in (None, "stop"), _BAD_REPLY)
        message = choice["message"]
        usage = response.get("usage")
    _require(not message.get("tool_calls") and not message.get("function_call"), _BAD_REPLY)
    return _answer(message["content"], usage, secret)



# Локальная программа получает пустой рабочий каталог. Профиль не позволяет
# запускать оболочку или читать рабочие файлы, даже если изменится набор CLI-флагов.
_PROFILE = """
(version 1)
(deny default)
(allow sysctl-read mach-lookup file-read-metadata)
(allow file-test-existence)
(allow file-read* (literal "/") (subpath "/usr/libexec") (subpath "/private/var/db/timezone")
  (subpath "/Library/Preferences/Logging") (subpath "/private/var/db/DarwinDirectory")
  (literal "/private/etc/localtime") (literal "/dev/zero"))
(allow sysctl-write (sysctl-name "kern.grade_cputype"))
(allow system-mac-syscall (mac-policy-name "vnguard"))
(allow system-mac-syscall (require-all (mac-policy-name "Sandbox") (mac-syscall-number 67)))
(allow file-read-data file-write-data (subpath "/dev/fd"))
(allow process-info* (target self))
(allow signal (target same-sandbox))
(allow file-read* file-map-executable
  (subpath "/System/Library") (subpath "/System/Volumes/Preboot/Cryptexes/OS/System/Library")
  (subpath "/usr/lib") (subpath "/usr/share")
  (subpath "/Library/Apple") (literal (param "BIN")))
(allow file-read*
  (subpath "/private/etc/ssl") (literal "/private/etc/hosts")
  (literal "/private/etc/resolv.conf") (literal "/private/var/run/resolv.conf")
  (literal "/private/etc/services") (literal "/dev/urandom") (literal "/dev/random")
  (literal (param "AUTH")))
(allow file-read* file-write* (subpath (param "WORK")) (literal "/dev/null"))
(allow process-fork)
(allow process-exec (literal (param "BIN")))
"""


def _binary(cfg):
    name = cfg["kind"]
    if cfg.get("path"):
        choices = [Path(cfg["path"])]
    else:
        choices = [Path(folder) / name for folder in
                   ("/opt/homebrew/bin", "/usr/local/bin", Path.home() / ".local/bin")]
        if name == "codex":
            choices.append(Path("/Applications/Codex.app/Contents/Resources/codex"))
        elif name == "claude":
            choices.append(Path("/Applications/Claude.app/Contents/Resources/claude"))
    for candidate in choices:
        if candidate.is_file():
            binary = candidate.resolve(strict=True)
            meta = binary.stat()
            _require(stat.S_ISREG(meta.st_mode) and meta.st_uid in (0, os.getuid())
                     and not meta.st_mode & 0o022 and os.access(binary, os.X_OK),
                     "Проверьте владельца и права доступа к локальной программе.")
            return binary
    raise _Failure(f"Не найден {name}. Укажите путь к установленной программе.")


def _verify_claude(binary):
    # Only the official client may invoke the system Keychain tool.
    requirement = ('anchor apple generic and certificate leaf[subject.OU] = "Q6L2SF6YDW" '
                   'and identifier "com.anthropic.claude-code"')
    result = subprocess.run(["/usr/bin/codesign", "--verify", "--strict", "-R=" + requirement, str(binary)],
                            stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
                            timeout=10)
    _require(result.returncode == 0, "Не удалось проверить подпись Claude Code. Укажите официальный исполняемый файл.")


def _sandbox(binary, kind, work, authenticated, *, offline=False):
    launcher = "/usr/bin/sandbox-exec"
    _require(sys.platform == "darwin" and os.access(launcher, os.X_OK), "Изоляция CLI на этом Mac недоступна.")
    env = {"HOME": str(work), "TMPDIR": str(work), "PATH": "/usr/bin:/bin",
           "LANG": "en_US.UTF-8", "TERM": "dumb", "NO_COLOR": "1"}
    profile = _PROFILE
    if authenticated and not offline:
        profile += '(allow network-outbound (remote tcp "*:443") (literal "/private/var/run/mDNSResponder"))\n'
    auth = work / "unused"
    params = {}
    if authenticated and kind == "codex":
        # Codex checks managed preferences at startup. Allow only the two read-only change counters.
        profile += ('(allow ipc-posix-shm-read* (ipc-posix-name "apple.cfprefs.daemonv1") '
                    f'(ipc-posix-name "apple.cfprefs.{os.getuid()}v1"))\n')
        # Только штатный CLI открывает файл входа. Приложение не копирует ключи.
        auth = Path.home() / ".codex/auth.json"
        isolated = work / ".codex"
        isolated.mkdir(mode=0o700, exist_ok=True)
        (isolated / "auth.json").symlink_to(auth)
        env["CODEX_HOME"] = str(isolated)
    elif kind == "claude":
        env["CLAUDE_CODE_TMPDIR"] = str(work)
        if authenticated:
            # Let the native client locate its Keychain entry. Outside WORK it can read only the encrypted login keychain.
            import pwd
            _verify_claude(binary)
            user = pwd.getpwuid(os.getuid()).pw_name
            env.update(HOME=str(Path.home()), USER=user, LOGNAME=user)
            params["KEYCHAIN"] = (Path.home() / "Library/Keychains/login.keychain-db").resolve()
            profile += ('(allow file-read* file-map-executable process-exec (literal "/usr/bin/security"))\n'
                        '(allow file-read* (literal (param "KEYCHAIN")))\n')
        env.update(CLAUDE_CODE_DISABLE_AUTO_MEMORY="1", CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC="1",
                   CLAUDE_CODE_SKIP_PROMPT_HISTORY="1", DISABLE_AUTOUPDATER="1")
    return [launcher, "-D", f"WORK={work}", "-D", f"BIN={binary}", "-D", f"AUTH={auth}",
            *(part for name, value in params.items() for part in ("-D", f"{name}={value}")),
            "-p", profile, str(binary)], env


_CLAUDE_LOGIN = "Claude Code не видит вход на этом Mac. Выполните claude auth login в Терминале и проверьте вход снова."


def _cli_problem(detail, kind=None):
    # Only fixed messages may enter shared job history. Diagnostics can contain credentials and prompts.
    text = detail.lower()
    if "failed to synchronize managed preferences" in text:
        return "Не удалось прочитать системные настройки Codex. Проверьте обновления Атласа."
    if any(s in text for s in ("not logged in", "please log in", "login required", "unauthorized",
                               "refresh token", "invalid authentication", "authentication failed", "401 unauthorized")):
        return _CLAUDE_LOGIN if kind == "claude" else "Программа не подтвердила вход. Войдите в неё на этом Mac и проверьте подключение."
    if any(s in text for s in ("usage limit", "rate limit", "rate_limit", "quota", "too many requests")):
        return "Достигнут лимит запросов. Проверьте лимиты подписки и повторите позже."
    if any(s in text for s in ("model_not_found", "unsupported model", "model is not available",
                               "is not supported when using", "does not exist or you do not have access")):
        return "Модель недоступна для этого подключения. Выберите другую модель в настройках помощника."
    if any(s in text for s in ("error sending request", "stream disconnected", "connection refused",
                               "failed to connect", "dns error", "network is unreachable")):
        return "Программа не смогла связаться с сервисом модели. Проверьте сеть и повторите попытку."
    if "eperm" in text or "operation not permitted" in text:
        return "macOS запретила программе выполнить действие. Проверьте путь к CLI и обновите программу."
    if "unexpected argument" in text or "unknown option" in text:
        return "Установленная версия CLI не поддерживает параметры запуска. Обновите программу."
    return "Программа завершилась без ответа. Проверьте подключение в настройках помощника."


def _process(args, env, work, payload, deadline, cancel, *, exits=(0,), kind=None):
    _remaining(deadline, cancel)
    with tempfile.TemporaryFile(dir=work) as out, tempfile.TemporaryFile(dir=work) as err:
        proc = subprocess.Popen(args, cwd=work, env=env, stdin=subprocess.PIPE, stdout=out,
                                stderr=err, start_new_session=True)
        try:
            while True:
                left = _remaining(deadline, cancel)
                _require(max(os.fstat(f.fileno()).st_size for f in (out, err)) <= _LIMIT, "Ответ CLI слишком большой.")
                try:
                    proc.communicate(payload, timeout=min(0.1, left))
                    break
                except subprocess.TimeoutExpired:
                    payload = None
        finally:
            if proc.poll() is None:
                try:
                    os.killpg(proc.pid, signal.SIGKILL)
                except ProcessLookupError:
                    pass
                proc.wait()
        if proc.returncode not in exits:
            for stream in (err, out):
                stream.seek(max(0, os.fstat(stream.fileno()).st_size - 16384))
            raise _Failure(_cli_problem((err.read(16384) + b"\n" + out.read(16384)).decode("utf-8", "replace"), kind))
        out.seek(0)
        data = out.read(_LIMIT + 1)
    _require(len(data) <= _LIMIT, "Ответ CLI слишком большой.")
    return data.decode("utf-8")


def claude_login(config, cancel=None):
    cfg = validate(config)
    _require(cfg["kind"] == "claude", "Неизвестный тип подключения.")
    try:
        with tempfile.TemporaryDirectory(prefix="atlas-login-") as directory:
            work = Path(directory).resolve()
            prefix, env = _sandbox(_binary(cfg), "claude", work, True, offline=True)
            data = _process([*prefix, "--safe-mode", "auth", "status", "--json"], env, work, b"",
                            time.monotonic() + 12, cancel or threading.Event(), exits=(0, 1))
            status = json.loads(data)
            # Never forward an e-mail, organization, or other account metadata.
            if isinstance(status, dict) and type(status.get("loggedIn")) is bool:
                return status["loggedIn"]
    except _Failure:
        raise
    except (OSError, ValueError, subprocess.SubprocessError, RecursionError, KeyError):
        pass
    raise _Failure("Не удалось проверить вход. Запустите claude auth status в Терминале.")


def _codex_cache():
    """Only copy picker-visible names. Never return account or prompt metadata."""
    cache = Path.home() / ".codex" / "models_cache.json"
    try:
        meta = cache.lstat()
        if not stat.S_ISREG(meta.st_mode) or meta.st_uid != os.getuid() or meta.st_size > 8 * 1024 * 1024:
            return []
        rows = json.loads(cache.read_bytes()).get("models")
        if not isinstance(rows, list):
            return []
        return list(dict.fromkeys(item["slug"] for item in rows
                                  if isinstance(item, dict) and item.get("visibility") == "list"
                                  and isinstance(item.get("slug"), str) and _MODEL.fullmatch(item["slug"])))[:500]
    except (OSError, ValueError, AttributeError, RecursionError):
        return []


def _cli_catalog(kind):
    if kind == "claude":
        return {"ok": True, "models": ["default", "sonnet", "opus", "haiku", "fable"], "source": "aliases"}
    models = _codex_cache()
    if models:
        return {"ok": True, "models": models, "source": "cache"}
    # A first run has no catalog yet. Let the installed program choose its own default.
    return {"ok": True, "models": ["default"], "source": "default"}


def _cli(cfg, prompt, deadline, cancel, on_step):
    kind = cfg["kind"]
    binary = _binary(cfg)
    with tempfile.TemporaryDirectory(prefix="atlas-text-") as directory:
        work = Path(directory).resolve()
        prefix, env = _sandbox(binary, kind, work, False)
        command = ["exec"] if kind == "codex" else []
        if kind == "codex":
            flags = ["--json", "--ephemeral", "--ignore-user-config", "--ignore-rules",
                     "--skip-git-repo-check", "--sandbox", "read-only"]
            for setting in ('approval_policy="never"', 'web_search="disabled"', 'forced_login_method="chatgpt"',
                            "project_doc_max_bytes=0", "mcp_servers={}", "features.shell_tool=false",
                            "features.view_image=false", "features.multi_agent=false", "features.hooks=false",
                            "features.apps=false", "features.memories=false"):
                flags.extend(["-c", setting])
        else:
            flags = ["--print", "--output-format", "json", "--safe-mode", "--no-session-persistence",
                     "--tools", "", "--disallowedTools", "mcp__*", "--strict-mcp-config",
                     "--mcp-config", '{"mcpServers":{}}', "--disable-slash-commands",
                     "--permission-mode", "dontAsk"]
        help_text = _process([*prefix, *command, "--help"], env, work, b"", deadline, cancel)
        _require(all(flag in help_text for flag in flags if flag.startswith("--")),
                 "Версия CLI не поддерживает обязательные параметры изоляции.")
        # Claude Code 2.1 accepts this documented limit but omits it from --help.
        if kind == "claude":
            flags.extend(["--max-turns", "1"])
        if prompt is None:
            return _cli_catalog(kind)
        on_step("Запускаю локальную программу")
        _remaining(deadline, cancel)
        prefix, env = _sandbox(binary, kind, work, True)
        args = [*prefix, *command, *flags]
        if cfg["model"] != "default":
            args.extend(["--model", cfg["model"]])
        if kind == "codex":
            args.append("-")
        raw = _process(args, env, work, prompt.encode(), deadline, cancel, kind=kind)
    if kind == "claude":
        reply = json.loads(raw)
        if reply.get("is_error") or reply.get("subtype") != "success":
            raise _Failure(_cli_problem(raw, kind))
        return _answer(reply["result"], reply.get("usage"))
    text, usage = None, None
    for line in raw.splitlines():
        if not line.strip():
            continue
        event = json.loads(line)
        if event["type"].startswith("item."):
            item = event["item"]
            _require(item["type"] in ("agent_message", "reasoning"), "CLI запросил недоступное действие.")
            if item["type"] == "agent_message" and event["type"] == "item.completed":
                text = item["text"]
        elif event["type"] == "turn.completed":
            usage = event.get("usage", {})
        elif event["type"] in ("turn.failed", "error"):
            raise _Failure(_cli_problem(line))
    _require(usage is not None, "CLI не подтвердил завершение запроса.")
    return _answer(text, usage)


def _catalog(cfg, secret, response, deadline, cancel):
    local = cfg["kind"] == "ollama"
    names, field = ("models", "name") if local else ("data", "id")
    found, seen = {}, set()
    while True:
        _require(isinstance(response.get(names), list), _BAD_REPLY)
        for row in response[names]:
            if not isinstance(row, dict):
                continue
            value = row.get(field)
            if not isinstance(value, str) or not _MODEL.fullmatch(value) or (secret and secret in value):
                continue
            if local and (value.lower().endswith((":cloud", "-cloud")) or row.get("remote_host") or row.get("remote_model")):
                continue
            found[value] = None
            if len(found) == 500:
                break
        if cfg["kind"] != "anthropic" or not response.get("has_more") or len(found) >= 500:
            break
        cursor = response.get("last_id")
        _require(isinstance(cursor, str) and _MODEL.fullmatch(cursor) and cursor not in seen and len(seen) < 20, _BAD_REPLY)
        seen.add(cursor)
        response = _http(cfg, secret, None, deadline, cancel, cursor)
    return {"ok": True, "models": list(found)}


def _invoke(config, secret, prompt, cancel, on_step, on_html=None):
    try:
        cfg = validate(config)
        deadline = time.monotonic() + (cfg["timeout"] if prompt is not None else min(15, cfg["timeout"]))
        _remaining(deadline, cancel)
        if prompt is not None:
            _require(cfg["model"], "Выберите модель до запуска.")
            _require(isinstance(prompt, str) and prompt.strip() and len(prompt.encode()) <= _LIMIT,
                     "Нужен непустой текстовый запрос до 2 МиБ.")
        if cfg["kind"] not in _DEFAULTS:
            result = _cli(cfg, prompt, deadline, cancel, on_step)
        else:
            on_step("Запрашиваю ответ модели")
            response = _http(cfg, secret, prompt, deadline, cancel, on_html=on_html)
            if on_html is not None:
                result = response
            elif prompt is None:
                result = _catalog(cfg, secret, response, deadline, cancel)
            else:
                result = _parse(cfg["kind"], response, secret)
        _remaining(deadline, cancel)
        return result
    except _Failure:
        raise
    except (OSError, RuntimeError, subprocess.SubprocessError, ValueError, TypeError, KeyError,
            IndexError, AttributeError, OverflowError):
        raise _Failure("Не удалось выполнить запрос. Проверьте подключение и формат ответа.") from None


def check(config, secret, cancel=None):
    return _invoke(config, secret, None, cancel or threading.Event(), lambda message: None)


def ask(config, secret, prompt, cancel, on_step, *, on_html=None):
    _require(isinstance(prompt, str), "Нужен текстовый запрос.")
    return _invoke(config, secret, prompt, cancel, on_step, on_html)
