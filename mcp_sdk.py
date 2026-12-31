"""Only signed-off background commands of the current Atlas profile are MCP tools."""
import json
import re

import desktop_link
import library_mcp
import mcp_runtime

ERRORS = ['denied', 'stale', 'unavailable', 'failed']
SELECTION = {
    'document': {'type': 'string', 'minLength': 1, 'maxLength': 256},
    'screen': {'type': 'string', 'minLength': 1, 'maxLength': 256},
    'revision': {'type': 'integer', 'minimum': 0, 'maximum': 2**53-1},
    'title': {'type': 'string', 'maxLength': 512},
}
OUTPUT = {'type': 'object', 'properties': {'text': {'type': 'string', 'maxLength': mcp_runtime.MAX_TEXT}},
          'additionalProperties': False, 'required': ['text']}
ACTION = dict(input='selection', result='text', errors=ERRORS, permissions=['selection.read'],
              effect='read', background=True)


class Failure(ValueError):
    def __init__(self, code, message, step):
        super().__init__(message)
        self.code = code
        self.step = step


def mode(state):
    config = state/'mcp.json'
    if not config.exists() and not config.is_symlink():
        return 'on-demand'
    if config.is_file() and not config.is_symlink() and config.stat().st_size <= 1024:
        value = json.loads(config.read_bytes())
        if isinstance(value, dict) and set(value) == {'mode'} and value['mode'] in ('always', 'on-demand', 'app-only'):
            return value['mode']
    raise Failure('denied', 'Неизвестный режим MCP.', 'Проверьте настройки MCP в Атласе.')


def require_mode(state):
    if mode(state) == 'app-only' and not desktop_link.running_origin(state):
        raise Failure('unavailable', 'MCP разрешён только при открытом Атласе.',
                      'Откройте Атлас или измените режим запуска в настройках.')


def validate(schema, value):
    """Subset used by the local tool declarations, with exact integer and object checks."""
    kind = schema['type']
    if kind == 'object':
        if (not isinstance(value, dict) or set(value) - schema['properties'].keys()
                or not set(schema['required']) <= value.keys()
                or ('oneOf' in schema and sum(set(c['required']) <= value.keys() for c in schema['oneOf']) != 1)):
            raise ValueError('Проверьте набор полей команды.')
        for key, item in value.items():
            validate(schema['properties'][key], item)
    elif kind == 'array':
        if not isinstance(value, list) or len(value) < schema['minItems']:
            raise ValueError('Нужен непустой список экранов.')
        for item in value:
            validate(schema['items'], item)
    elif kind == 'integer':
        if type(value) is not int or not schema['minimum'] <= value <= schema['maximum']:
            raise ValueError('Число вне допустимого диапазона.')
    elif kind == 'string':
        if (not isinstance(value, str) or len(value) < schema.get('minLength', 0)
                or ('maxLength' in schema and len(value.encode('utf-16-le')) > schema['maxLength']*2)
                or ('pattern' in schema and not re.fullmatch(schema['pattern'], value))
                or ('enum' in schema and value not in schema['enum'])):
            raise ValueError('Недопустимое текстовое поле.')
    else:
        raise ValueError('Неизвестный тип данных.')


def descriptions(package):
    descriptor, manifest = package['descriptor'], package['manifest']
    if (descriptor['api'] != 1 or descriptor['sha256'] != package['sha256']
            or not re.fullmatch('[a-f0-9]{64}', package['sha256'])
            or descriptor['id'] != manifest['id'] or package['id'] != manifest['id']
            or manifest['panel'] != 'selection' or manifest['permissions'] != ACTION['permissions']):
        return
    commands = {entry['id']: entry['title'] for entry in manifest['commands']}
    for action in descriptor['actions']:
        name = action['command']
        if name not in commands or name.rpartition('.')[0] != package['id']:
            continue
        if not action['background']:
            yield name, action.get('reason'), None
            continue
        places = action['places']
        if (action['background'] is not True or action != dict(ACTION, command=name, places=places)
                or not isinstance(places, list) or not places or set(places) - {'selection', 'palette'}
                or len(set(places)) != len(places)):
            continue
        yield name, None, dict(name=name, description=commands[name] + '. Pass sdk_selection from library_read.',
                               inputSchema=dict(type='object', properties=SELECTION, required=list(SELECTION),
                                                additionalProperties=False), outputSchema=OUTPUT,
                               annotations=dict(readOnlyHint=True, openWorldHint=False))


def packages(database):
    if library_mcp.installed_core() is None or library_mcp.pre_sdk():
        return []
    return library_mcp.plugin_request(database, 'extensions', mcp=True)


def inspect(database, args):
    try:
        actual = library_mcp.plugin_request(database, 'inspect', document=args['document'],
                                            screen=args['screen'], revision=args['revision'])
    except ValueError as err:
        raise Failure('stale', 'Экран изменился или доступ к нему закрыт.', 'Повторите library_read.') from err
    if actual != args:
        raise Failure('stale', 'Выделение изменилось.', 'Повторите library_read.')


def invoke(database, name, args):
    for package in packages(database):
        for command, reason, spec in descriptions(package):
            if name != command:
                continue
            if reason:
                raise Failure('manual', reason, 'Выполните действие вручную в Атласе.')
            validate(spec['inputSchema'], args)
            if args['document'].startswith(('shared-', 'disk:')) or args['document'] == 'board:atlas-desktop-workspace':
                raise ValueError('Выберите экран личной доски.')
            return execute(database, package, name, args)
    raise Failure('unavailable', 'Команда отсутствует или выключена.',
                  'Проверьте список инструментов и разрешения пакета.')


def execute(database, package, name, args):
    def source():
        payload = library_mcp.plugin_request(database, 'extension', mcp=True,
                                              id=package['id'], sha256=package['sha256'])
        if any(payload.get(k) != v for k, v in package.items()):
            raise Failure('stale', 'Версия пакета изменилась.', 'Обновите список инструментов.')
        return payload['js']

    inspect(database, args)
    js = source()
    generation = registry_stamp(database.parent)
    try:
        text = mcp_runtime.run(js, name, args)
    except ValueError as err:
        raise Failure('failed', str(err), 'Проверьте обработчик и лимиты команды.') from err
    require_mode(database.parent)
    library_mcp.check_tools(database, name)
    source()
    inspect(database, args)
    if generation != registry_stamp(database.parent):
        raise Failure('stale', 'Во время вызова изменились пакеты или настройки.', 'Обновите список инструментов.')
    value = {'text': text}
    validate(OUTPUT, value)
    return value


def registry_stamp(state):
    result = []
    for name in ('mcp.json','Plugins.sqlite3','Plugins.test.sqlite3'):
        try:
            stat = (state/name).stat()
            result.append((stat.st_ino, stat.st_mtime_ns))
        except FileNotFoundError:
            result.append(None)
    return result
