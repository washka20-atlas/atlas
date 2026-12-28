"""Visible running tasks and bounded previews, kept outside the event/transport path."""
import json
from urllib.parse import unquote

import projects
import team_settings
import variants
from team_changes import path_for
from team_store import PREFIX, digest, local, may_edit, now, require, room

DRAFT_CHARS = 128 * 1024
MAX_RUNNING = 32


def _visible(db, board):
    meta = variants.record(db, 'library-meta', board) or {}
    if meta.get('purged') or meta.get('trashed'):
        return False
    info = room(db, board)
    if info or board.startswith(PREFIX):
        return info and info['state'] in ('active', 'inviting', 'invited')
    return True


def activity(jobs, db, board, actor, identifier=None):
    """Match the pinned revision in the original ask even when the feed page has moved on."""
    rows = db.execute("""SELECT j.id,j.request,j.label,j.task,j.state,j.step,j.phase,j.executor,j.screen,
               json_extract(CAST(a.body AS TEXT),'$.anchor','$.placement') FROM team_jobs j
           JOIN team_feed a ON a.board=j.board AND a.id=j.request AND a.kind='ask'
           WHERE j.board=? AND j.state='running' AND j.screen!='' AND j.expires>?
             AND (? IS NULL OR j.id=?) ORDER BY j.updated DESC LIMIT ?""",
                      (board, now(), identifier, identifier, MAX_RUNNING)).fetchall()
    if not rows or not _visible(db, board):
        return []
    try:
        pkg = variants.run(db, jobs.team.root, board, path_for(board), {'action':'package'})[0]
        screens = projects.screen_index(pkg)
    except (OSError, ValueError, KeyError):
        # A detached external folder has no reliable position at which to show a cursor.
        return []
    visible = []
    versions = {}
    for job, request, label, task, state, step, phase, executor, sid, raw in rows:
        a, placement = json.loads(raw)
        if not a or a.get('id') != sid or sid not in screens or sid not in a.get('ids', []):
            continue
        if placement == 'inplace':
            try:
                variants.check_inplace(pkg, screens[sid])
            except ValueError:
                continue
        if sid not in versions:
            versions[sid] = projects.visual_key(pkg, screens[sid])
        if a.get('version') != versions[sid]:
            continue
        anchor = {k:a[k] for k in ('id','ids','version','point','selector') if k in a}
        visible.append(dict(job=job, request=request, label=label, task=task, state=state,
                            step=step, phase=phase, local=actor == executor, anchor=anchor,placement=placement))
    return visible


def scope(db, job):
    """Fingerprint the already-authorized immutable request, not the original HTML."""
    board = job['board']
    info = may_edit(db, board)
    config = local(db, 'models', {}).get(job['model'])
    require(config, 'Исполнитель отключён.')
    policy = team_settings.policy(db, board, job['model'])
    return digest([team_settings.permission_version(board, info, config, policy),
                   job['request'], job['grant'], job['executor'], job['screen']])


def _revision(db, root, board):
    """Reuse a successful match until the source record changes."""
    if board == 'board:atlas-desktop-workspace':
        # External files can change outside our database.
        return None
    if board.startswith('disk:'):
        import bridge
        path = unquote(board[5:])
        metadata = bridge.safe(root, path).stat()
        prefix = 'atlas-v1:/' + path
        drafts = db.execute("""SELECT rowid,rev FROM records WHERE space='drafts'
                              AND k>=? AND k<? ORDER BY k""", (prefix+':',prefix+';'))
        return (metadata.st_ino, metadata.st_size, metadata.st_mtime_ns, tuple(map(tuple,drafts)))
    return variants.item_revision(db, board)


def publish(jobs, job, stop, html, chars):
    """A single latest value per local worker. Never wake the dashboard on individual chunks."""
    with jobs.lock:
        if stop.is_set() or jobs.stopped.is_set() or jobs.pending.get(job['id']) is not stop:
            return
        key = job['board'], job['id']
        previous = jobs.drafts.get(key)
        revision = previous['revision'] + 1 if previous else 1
        jobs.drafts[key] = dict(revision=revision, html=html[:DRAFT_CHARS], chars=chars,
                                scope=job['preview_scope'], replace=job.get('preview_replace',False),
                                checked=previous and previous['checked'])


def poll(jobs, db, board, identifier, after):
    empty = {'revision':0, 'chars':0}
    require(type(after) is int and after >= 0, 'Неверный запрос.')
    key = board, identifier
    with jobs.lock:
        entry = jobs.drafts.get(key)
        stop = jobs.pending.get(identifier)
    if not entry or not stop or stop.is_set() or jobs.stopped.is_set():
        return empty
    row = db.execute("""SELECT board,request,executor,model,grant,screen FROM team_jobs
                        WHERE board=? AND id=? AND task='variant' AND state='running' AND expires>?""",
                     (*key,now())).fetchone()
    if not row or row['executor'] != jobs.store.actor(db, board):
        return empty
    try:
        if entry['replace'] and not team_settings.supports_inplace(jobs.store,db,board):
            return empty
        if scope(db,row) != entry['scope']:
            return empty
        version = _revision(db, jobs.team.root, board)
        if version is None or version != entry['checked']:
            if not activity(jobs, db, board, row['executor'], identifier):
                return empty
    except (OSError,ValueError):
        return empty
    with jobs.lock:
        if stop.is_set() or jobs.pending.get(identifier) is not stop or jobs.stopped.is_set():
            return empty
        latest = jobs.drafts.get(key)
        if not latest or latest['scope'] != entry['scope']:
            return empty
        latest['checked'] = version
        result = dict(revision=latest['revision'], chars=latest['chars'])
        if latest['revision'] > after:
            result['html'] = latest['html']
        return result
