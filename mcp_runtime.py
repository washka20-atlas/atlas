"""One disposable JavaScriptCore global per SDK call, without host objects."""
import ctypes as c
import json
import os
from pathlib import Path
import resource
import subprocess
import sys
import threading
import time

MAX_TEXT = 64 * 1024
MAX_RESIDENT = 256 * 1024 * 1024
MAX_SECONDS = 3
MAX_PACKAGE = 4 * 1024 * 1024
JSC = '/System/Library/Frameworks/JavaScriptCore.framework/JavaScriptCore'


def run(source, command, selection):
    if sys.platform != 'darwin':
        raise ValueError('Для запуска команды требуется JavaScriptCore на Mac.')
    if not isinstance(source, str) or len(source.encode()) > MAX_PACKAGE or '\x00' in source:
        raise ValueError('Неверный код пакета.')
    args = [sys.executable, 'mcp-execute'] if getattr(sys, 'frozen', False) else [
        sys.executable, '-I', '-B', str(Path(__file__).resolve())]
    payload = json.dumps([source, command, selection], ensure_ascii=False).encode()
    try:
        result = subprocess.run(args, input=payload, stdout=subprocess.PIPE,
                                stderr=subprocess.DEVNULL, timeout=MAX_SECONDS, check=True)
        text = json.loads(result.stdout)
    except (OSError, ValueError, subprocess.SubprocessError) as err:
        raise ValueError('Команда не вернула текст в пределах времени и памяти.') from err
    if not isinstance(text, str) or len(text.encode()) > MAX_TEXT:
        raise ValueError('Неверный ответ команды.')
    return text


def _watch_memory():
    # Darwin reports ru_maxrss in bytes and does not reliably enforce RLIMIT_RSS.
    while True:
        if resource.getrusage(resource.RUSAGE_SELF).ru_maxrss > MAX_RESIDENT:
            os._exit(1)
        time.sleep(.02)


def _evaluate(source, command, selection):
    api = c.CDLL(JSC)
    ptr = c.c_void_p

    def bind(name, result, *args):
        method = getattr(api, name)
        method.argtypes, method.restype = args, result
        return method

    context = bind('JSGlobalContextCreate', ptr, ptr)(None)
    string = bind('JSStringCreateWithUTF8CString', ptr, c.c_char_p)
    evaluate = bind('JSEvaluateScript', ptr, ptr, ptr, ptr, ptr, c.c_int, ptr)
    is_text = bind('JSValueIsString', c.c_bool, ptr, ptr)
    as_text = bind('JSValueToStringCopy', ptr, ptr, ptr, ptr)
    length = bind('JSStringGetLength', c.c_size_t, ptr)
    chars = bind('JSStringGetCharactersPtr', ptr, ptr)
    invoke = 'window.atlasExecute(' + json.dumps(command) + ',' + json.dumps(selection) + ')'
    # The child exits immediately, including on an exception or an oversized result.
    for script in ('globalThis.window=globalThis', source, invoke):
        value = evaluate(context, string(script.encode()), None, None, 1, None)
        if not value:
            raise ValueError('Ошибка в команде.')
    if not is_text(context, value):
        raise ValueError('Команда должна вернуть строку.')
    result = as_text(context, value, None)
    if length(result) > MAX_TEXT:
        raise ValueError('Слишком длинный ответ.')
    text = c.string_at(chars(result), length(result)*2).decode('utf-16-le')
    if len(text.encode()) > MAX_TEXT:
        raise ValueError('Слишком длинный ответ.')
    return text


def execute():
    resource.setrlimit(resource.RLIMIT_CORE, (0, 0))
    resource.setrlimit(resource.RLIMIT_CPU, (MAX_SECONDS, MAX_SECONDS))
    threading.Thread(target=_watch_memory, daemon=True).start()
    try:
        payload = json.loads(sys.stdin.buffer.read(MAX_PACKAGE*2 + MAX_TEXT))
        print(json.dumps(_evaluate(*payload)), flush=True)
    except (OSError, TypeError, ValueError):
        raise SystemExit(1)


if __name__ == '__main__':
    execute()
