"""Replace only the readable text of an active local material under the workspace lock."""
import hashlib
import html
import re


def replace(bridge, workspace, rows, material, problem):
    if not isinstance(material, dict) or set(material) != {'id', 'text', 'sha256'}:
        raise problem(400, 'Нужны материал и версия исходной копии.')
    identifier, text = material['id'], material['text']
    if (not isinstance(identifier, str) or not re.fullmatch(r'material-[0-9a-f]{32}', identifier)
            or not isinstance(text, str) or '\x00' in text or len(text.encode()) > 8 * 1024 * 1024):
        raise problem(400, 'Неверный формат материала.')
    file = f'incoming/{identifier}.html'
    row = next((r for r in rows if r['id'] == identifier and r['file'] == file), None)
    if not row or not row.get('material'):
        raise problem(409, 'Материал больше не доступен на холсте.')
    path = bridge.safe(workspace, file)
    original = path.read_text(encoding='utf-8-sig')
    if hashlib.sha256(original.encode()).hexdigest() != material['sha256']:
        raise problem(409, 'Копия изменилась. Сравните версии ещё раз.')
    start, end = '<article data-atlas-material="">', '</article>'
    before, marker, rest = original.partition(start)
    if not marker or end not in rest:
        raise problem(409, 'Не удалось прочитать сохранённый материал.')
    bridge.atomic(path, before + marker + html.escape(text, quote=False) + end + rest.split(end, 1)[1])
    return {}
