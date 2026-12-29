"""Interrupt one uninstalled incoming copy, never the shared connection or its other rooms."""
from contextlib import contextmanager
import threading

import pull_cache
import variants
from team_store import board_id, room, require, uid

ACTIONS = ('download_pause', 'download_resume', 'download_cancel')
PAUSED = 'download-paused'


class Interrupted(Exception):
    pass


def paused(info):
    return info['state']=='receiving' and info.get('stage')==PAUSED


def unchanged(before, now):
    return (now and now['state'] in ('receiving','active') and not paused(now)
            and all(before[k] == now[k] for k in ('project','epoch','peer','stage','cursor')))


class Controls:
    def __init__(self, sync):
        self.sync = sync
        self.store = sync.store
        self.lock = threading.Lock()
        self.requests = {}

    @contextmanager
    def watch(self, info, request):
        board = info['board']
        with self.lock:
            if self.sync.stopping:raise Interrupted()
            if info['state']=='receiving':
                with self.store.db(False) as db:
                    if not unchanged(info, room(db, board)):raise Interrupted()
            self.requests[board] = request
        try:
            yield
        finally:
            with self.lock:self.requests.pop(board, None)
            if request.stopped:raise Interrupted()

    def change(self, action, args):
        board = board_id(args)
        with self.lock:
            with self.store.db() as db:
                info = room(db, board)
                require(info and info['state']=='receiving' and info['role'] in ('editor','viewer')
                        and info['peer']==info['owner'] and not self.sync.trashed(db,board)
                        and not variants.record(db,'items',board),'Загрузка уже завершена или недоступна.')
                if action == 'download_cancel':
                    db.execute("UPDATE team_rooms SET state='cancelled',stage='',invite=NULL WHERE board=?",(board,))
                    for table in ('team_parts','team_seen'):
                        db.execute('DELETE FROM '+table+' WHERE board=?',(board,))
                    pull_cache.discard(board,db)
                    self.sync.blobs.clear(db,board)
                    db.execute("DELETE FROM team_local WHERE k=?",('blobs:'+board,))
                else:
                    paused = info['stage'] == PAUSED
                    require(paused == (action=='download_resume'),'Состояние загрузки изменилось.')
                    stage = uid() if paused else PAUSED
                    db.execute("UPDATE team_rooms SET stage=? WHERE board=?",(stage,board))
            if action != 'download_resume':
                current = self.requests.get(board)
                if current:current.interrupt()
                self.sync.blobs.stop(board)
            self.sync.set_status(board,'waiting','')
            self.sync.network.clear(board)
        if action == 'download_resume':
            self.sync.wake(board)
        elif action == 'download_cancel':
            self.sync.release_guest(info['server'])
        self.store.notify()
        return {'ok':True}
