"""Repository for device-local preferences, signed project events and the durable outbox."""
import base64
import hashlib
import json
import os
import re
import secrets
import sqlite3
import sys
import threading
import time
from contextlib import closing, contextmanager
from pathlib import Path
from urllib.parse import quote

from nacl.exceptions import CryptoError
from nacl.secret import SecretBox

from atlas_debug import DebugLog
import projects
import pull_cache
import reviews
import transport
import variants

PREFIX = 'shared-'
ROOM_ID = re.compile('shared-[a-f0-9]{32}')
MAX_EVENT = 64 * 1024 * 1024
SETTINGS = {'accept':'any','develop':'any'}
packed = projects.packed
digest = projects.signature


def require(ok, message):
    if not ok:
        raise ValueError(message)


def text(value, maximum=4096, optional=False):
    require(isinstance(value, str) and len(value)<=maximum and (optional or value.strip()),
            'Проверьте длину и формат текста.')
    return value.strip()


def uid():
    return secrets.token_hex(16)


def board_url(board):
    return '/index.html?item='+quote(board, safe='')


def layout_key(board):
    return 'atlas-library-view:/index.html:'+board+':view:'+board


def board_id(args):
    value=text(args.get('board'))
    require(not value.startswith(PREFIX) or ROOM_ID.fullmatch(value),'Неверный проект.')
    return value


def now():
    return int(time.time()*1000)


def initialize(db):
    # executescript commits any pending transaction. Acquire the writer inside the script.
    if db.in_transaction:
        raise RuntimeError('Подготовка библиотеки требует отдельного соединения.')
    db.execute('PRAGMA journal_mode=WAL')
    db.executescript("""
    BEGIN IMMEDIATE;
    CREATE TABLE IF NOT EXISTS records(space TEXT,k TEXT,rev INTEGER,body BLOB,PRIMARY KEY(space,k));
    CREATE TABLE IF NOT EXISTS team_local(k TEXT PRIMARY KEY, body BLOB NOT NULL);
    CREATE TABLE IF NOT EXISTS team_servers(
        url TEXT PRIMARY KEY,pin TEXT NOT NULL,token BLOB NOT NULL,owner INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS team_rooms(
        board TEXT PRIMARY KEY, project TEXT UNIQUE NOT NULL, server TEXT NOT NULL,
        owner TEXT NOT NULL, peer TEXT DEFAULT '', role TEXT NOT NULL, peer_role TEXT DEFAULT '',
        state TEXT NOT NULL, epoch INTEGER DEFAULT 1, cursor INTEGER DEFAULT 0,
        invite BLOB, pending TEXT DEFAULT '', peer_name TEXT DEFAULT '',
        share_notes INTEGER DEFAULT 0, share_history INTEGER DEFAULT 0,
        share_comments INTEGER DEFAULT 0, stage TEXT DEFAULT '');
    CREATE TABLE IF NOT EXISTS team_outbox(
        seq INTEGER PRIMARY KEY, board TEXT NOT NULL, op TEXT UNIQUE NOT NULL, data BLOB NOT NULL);
    CREATE INDEX IF NOT EXISTS outbox_room ON team_outbox(board,seq);
    CREATE TABLE IF NOT EXISTS team_rejected(board TEXT,seq INTEGER,body BLOB,PRIMARY KEY(board,seq));
    CREATE TABLE IF NOT EXISTS team_parts(
        board TEXT NOT NULL, group_id TEXT NOT NULL, idx INTEGER NOT NULL, count INTEGER NOT NULL,
        data BLOB NOT NULL,PRIMARY KEY(board,group_id,idx));
    CREATE TABLE IF NOT EXISTS team_seen(
        board TEXT NOT NULL, op TEXT NOT NULL, PRIMARY KEY(board,op));
    CREATE TABLE IF NOT EXISTS team_feed(
        seq INTEGER PRIMARY KEY, board TEXT NOT NULL, id TEXT NOT NULL, actor TEXT NOT NULL,
        kind TEXT NOT NULL, at INTEGER NOT NULL, body BLOB NOT NULL, UNIQUE(board,id));
    CREATE INDEX IF NOT EXISTS feed_room ON team_feed(board,seq);
    CREATE INDEX IF NOT EXISTS feed_thread ON team_feed(board,json_extract(CAST(body AS TEXT),'$.thread'),seq);
    CREATE INDEX IF NOT EXISTS note_roots ON team_feed(board,seq)
        WHERE kind='message' AND json_type(CAST(body AS TEXT),'$.note')='text'
        AND COALESCE(json_extract(CAST(body AS TEXT),'$.thread'),'')='';
    CREATE INDEX IF NOT EXISTS pin_messages ON team_feed(board,seq)
        WHERE kind='message' AND json_type(CAST(body AS TEXT),'$.anchor.point')='object'
        AND COALESCE(json_extract(CAST(body AS TEXT),'$.thread'),'')='';
    CREATE TABLE IF NOT EXISTS team_reads(board TEXT PRIMARY KEY, seq INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS team_snapshots(
        board TEXT NOT NULL, version TEXT NOT NULL, body BLOB NOT NULL, PRIMARY KEY(board,version));
    CREATE TABLE IF NOT EXISTS team_jobs(
        board TEXT,id TEXT,request TEXT,actor TEXT,executor TEXT,model TEXT,label TEXT,
        task TEXT,phase TEXT,screen TEXT,title TEXT,state TEXT,step TEXT,updated INTEGER,
        output TEXT DEFAULT '',grant TEXT DEFAULT '',expires INTEGER, PRIMARY KEY(board,id));
    CREATE INDEX IF NOT EXISTS job_request ON team_jobs(board,request);
    CREATE INDEX IF NOT EXISTS job_consensus ON team_feed(board,
        json_extract(CAST(body AS TEXT),'$.request')) WHERE kind='consensus';
    CREATE TABLE IF NOT EXISTS team_usage(model TEXT,day TEXT,runs INTEGER,chars INTEGER,
        PRIMARY KEY(model,day));
    CREATE TABLE IF NOT EXISTS team_auto(board TEXT,thread TEXT,due INTEGER,item TEXT,PRIMARY KEY(board,thread));
    CREATE TABLE IF NOT EXISTS team_keys(hash TEXT PRIMARY KEY,board TEXT,job TEXT,expires INTEGER,access TEXT);
    """)
    reviews.initialize(db)
    projects.initialize(db)
    pull_cache.initialize(db)


def room(db, board):
    row=db.execute('SELECT * FROM team_rooms WHERE board=?',(board,)).fetchone()
    return dict(row) if row else None


def local(db, key, default=None):
    row=db.execute('SELECT body FROM team_local WHERE k=?',(key,)).fetchone()
    return json.loads(row[0]) if row else default


def save_local(db, key, data):
    db.execute('INSERT OR REPLACE INTO team_local VALUES(?,?)',(key,packed(data)))


def may_edit(db, board):
    mark=variants.record(db,'library-meta',board) or {}
    require(not mark.get('trashed') and not mark.get('purged'),'Проект в корзине.')
    info=room(db,board)
    if board.startswith(PREFIX) or info:
        require(info and info['state'] in ('active','inviting','invited') and
                info['role'] in ('owner','editor'),'Нет права менять этот проект.')
    return info


def feed(db, board, limit=200, before=0):
    data=db.execute('SELECT seq,body FROM team_feed WHERE board=? AND seq<? ORDER BY seq DESC LIMIT ?',
                    (board,before or 2**63-1,limit))
    return list(reversed([{**json.loads(raw),'seq':seq} for seq,raw in data]))


def by_event(db, board, identifier):
    row=db.execute('SELECT body FROM team_feed WHERE board=? AND id=?',(board,identifier)).fetchone()
    require(row is not None, 'Сообщение отсутствует в проекте.')
    return json.loads(row[0])


def pin_rows(db, board, before=2**63-1):
    return db.execute("""SELECT id,seq,body FROM team_feed WHERE board=? AND seq<? AND kind='message'
                       AND json_type(CAST(body AS TEXT),'$.anchor.point')='object'
                       AND COALESCE(json_extract(CAST(body AS TEXT),'$.thread'),'')='' ORDER BY seq""",(board,before))


def thread_closed(db, board, identifier):
    row=db.execute("""SELECT json_extract(CAST(body AS TEXT),'$.resolution')
                      FROM team_feed WHERE board=? AND json_extract(CAST(body AS TEXT),'$.thread')=?
                      AND kind='message' ORDER BY seq DESC LIMIT 1""",(board,identifier)).fetchone()
    return bool(row and row[0]=='closed')


def pins(db, board):
    # Markers are part of the canvas even when the discussion has scrolled out of the recent feed.
    result=[]
    for mid,seq,body in pin_rows(db,board):
        event=json.loads(body)
        if event.get('note'):continue  # The original review already has its own marker.
        anchor=event['anchor']
        result.append(dict(id=mid,seq=seq,name=event['name'],text=event['text'][:200],
                           closed=thread_closed(db,board,mid),
                           anchor={key:anchor[key] for key in ('id','point','version')}))
    return result


def store_event(db, board, event):
    db.execute('INSERT INTO team_feed(board,id,actor,kind,at,body) VALUES(?,?,?,?,?,?)',
               (board,event['id'],event['actor'],event['kind'],event['at'],packed(event)))


def check_event(event):
    require(isinstance(event,dict) and re.fullmatch('[0-9a-f]{32}',text(event.get('id'),32))
            and type(event.get('at')) is int and 0<=event['at']<10**14,
            'Повреждено сообщение.')
    text(event.get('kind'),40)
    text(event.get('name'),80)
    text(event.get('actor'),64)


def screen_anchor(pkg, source):
    if not source:
        return {}
    require(isinstance(source,dict),'Неверная ссылка на элемент.')
    rows=projects.screen_index(pkg)
    ids=source.get('ids') or [source.get('id')]
    require(isinstance(ids,list) and 1<=len(ids)<=32 and all(i in rows for i in ids),
            'Выбранный экран больше не существует.')
    chosen=source.get('id') if source.get('id') in ids else ids[0]
    target=rows[chosen]
    return dict(id=chosen,ids=ids,selector=text(source.get('selector',''),8192,True),
                label=text(source.get('label',''),512,True) or target.get('title',chosen),
                title=target.get('title',chosen),version=projects.visual_key(pkg,target))


def remember_version(db, board, snap):
    version=digest(snap['package'])
    db.execute('INSERT OR IGNORE INTO team_snapshots VALUES(?,?,?)',(board,version,packed(snap)))
    return version


def get_version(db, board, version):
    row=db.execute('SELECT body FROM team_snapshots WHERE board=? AND version=?',(board,version)).fetchone()
    require(row is not None,'Эта редакция недоступна на данном Mac.')
    return json.loads(row[0])


def public_snapshot(snapshot, share_notes, share_comments, share_history=True):
    pkg={k:v for k,v in snapshot['package'].items() if k not in ('view','removedScreens','draft','directory','key')}
    files={s['file'] for s in pkg['screens']}
    pkg['files']={k:v for k,v in pkg['files'].items() if k in files or not k.lower().endswith(('.htm','.html'))}
    layout={k:v for k,v in snapshot['layout'].items() if k in ('positions','primary')}
    comments=snapshot['comments'] if share_comments else []
    if not share_history:
        # A new room must not point at private review versions that were never copied.
        comments=[projects.without_history(n) for n in comments]
    return {'title':snapshot['title'],'package':pkg,'layout':layout,'comments':comments,
            'notes':snapshot['notes'] if share_notes else {}}


def install_snapshot(db, board, snap, *, cloud=False):
    projects.checked_snapshot(snap)
    require(not variants.record(db,'items',board),'Локальная копия уже существует.')
    pkg=dict(snap['package'],schema=1,key=board,demo=False,name=snap['title'])
    pkg.pop('view',None)
    save_package(db,board,pkg,cloud=cloud)
    variants.write(db,'layouts',layout_key(board),{k:v for k,v in snap['layout'].items()
                                                 if k in ('positions','primary')})
    for note in snap['comments']:
        db.execute('INSERT INTO review_comments(board,body) VALUES(?,?)',
                   (board,packed(dict(note,board_id=board))))
    for sid,body in snap['notes'].items():
        variants.write(db,'notes',packed([board,sid]).decode(),dict(writer='initial',seq=1,text=body))


def save_package(db, board, pkg, *, cloud=False):
    require(pkg.get('key')==board,'Недопустимый ключ проекта.')
    size=len(packed(pkg))
    require(size<=transport.MAX_SNAPSHOT,'Копия проекта превышает 128 МиБ. Выберите меньше версий.')
    require(size<=MAX_EVENT or local(db,'blobs:'+board) is True or cloud
            or (room(db,board) or {}).get('server','').startswith('atlas-cf://'),
            'Для этого проекта нужна ускоренная передача в Атласе 0.4.8.')
    projects.checked_snapshot(dict(package=pkg,title=pkg['name'],layout={},notes={},comments=[]))
    variants.write(db,'items',board,dict(id=board,kind='board',title=pkg['name'],
                                         package=pkg,count=len(pkg['screens']),time=now()))


class Vault:
    """Only sealed values are written to the library. macOS owns the wrapping key."""
    def __init__(self,database):
        self.database=database
        self.state=database.parent
        self.lock=threading.Lock()
        self._box=None
        self._seed=None

    def _allow_new_key(self,create):
        error='Не найден прежний ключ устройства. Восстановите доступ к Связке ключей.'
        require(create,error)
        with closing(sqlite3.connect(self.database.absolute().as_uri()+'?mode=ro',uri=True)) as db:
            sealed=db.execute("""SELECT EXISTS(SELECT 1 FROM team_servers)
                    OR EXISTS(SELECT 1 FROM team_rooms WHERE length(invite)>0)
                    OR EXISTS(SELECT 1 FROM team_local WHERE k IN ('identity','internet-secret')
                              OR k GLOB 'blob-in:*' OR k GLOB 'blob-out:*')""").fetchone()[0]
            require(not sealed and not any(m.get('encrypted') for m in local(db,'models',{}).values()),error)

    def _master(self,create):
        default=Path.home()/'Library/Application Support/AtlasCanvas'
        if os.environ.get('ATLAS_TESTING')=='1' and self.state!=default.resolve():
            file=self.state/'fixture.key'
            if not file.exists():
                self._allow_new_key(create)
                with file.open('xb') as f:
                    os.fchmod(f.fileno(),0o600)
                    f.write(secrets.token_bytes(32))
            return file.read_bytes()
        require(sys.platform=='darwin','Совместная работа требует Связку ключей macOS.')
        try:
            from keyring.backends.macOS import Keyring
            ring=Keyring()
            account=hashlib.sha256(str(self.state).encode()).hexdigest()
            value=ring.get_password('local.artifactcanvas.Atlas',account)
            if value is None:
                self._allow_new_key(create)
                value=secrets.token_hex(32)
                ring.set_password('local.artifactcanvas.Atlas',account,value)
            return bytes.fromhex(value)
        except Exception as exc:
            raise ValueError('Не удалось открыть Связку ключей. Разрешите Атласу доступ на своём Mac.') from exc

    def _get(self,create=False):
        with self.lock:
            if self._box is None:
                self._box=SecretBox(self._master(create))
            return self._box

    def seal(self,secret):
        return base64.b64encode(self._get(create=True).encrypt(secret.encode())).decode()

    def open(self,token):
        try:return self._get().decrypt(base64.b64decode(token,validate=True)).decode()
        except (CryptoError, TypeError, UnicodeError) as exc:
            raise ValueError('Секрет недоступен. Проверьте Связку ключей.') from exc

    def seed(self,db):
        if self._seed is not None:return self._seed
        value=local(db,'identity')
        if not value:
            require(not db.execute('SELECT 1 FROM team_servers LIMIT 1').fetchone(),
                    'Не найден ключ устройства. Восстановите доступ.')
            value=self.seal(secrets.token_hex(32))
            save_local(db,'identity',value)
        seed=bytes.fromhex(self.open(value))
        return seed

    def restore(self,db):
        value=local(db,'identity')
        if value:self._seed=bytes.fromhex(self.open(value))


class Store:
    def __init__(self, path):
        self.path=path
        self.debug=DebugLog(path.parent)
        self.vault=Vault(path)
        self.changed=threading.Condition()
        self.serial=1
        self.points={}
        self._write=threading.local()
        self.stopping=threading.Event()
        with closing(sqlite3.connect(path,timeout=12)) as db, db:
            initialize(db)
            if not local(db,'local-id'):
                save_local(db,'local-id',secrets.token_hex(32))

    @contextmanager
    def db(self,write=True):
        db=sqlite3.connect(self.path,timeout=12)
        db.row_factory=sqlite3.Row
        try:
            with db:
                db.execute('BEGIN IMMEDIATE' if write else 'BEGIN')
                if write:self._write.pending=False
                yield db
            if write and self._write.pending:
                del self._write.pending
                self.notify()
        finally:
            if write and hasattr(self._write,'pending'):del self._write.pending
            db.close()

    def notify(self):
        # A woken reader must see committed state, including in WAL mode.
        if hasattr(self._write,'pending'):
            self._write.pending=True
            return
        with self.changed:
            self.serial+=1
            self.changed.notify_all()

    def point(self, board, value=None):
        with self.changed:
            if value is None:self.points.pop(board,None)
            else:self.points[board]=(time.monotonic(),value)
            self.changed.notify_all()

    def wait(self,after,board=None,seen=0):
        shared=isinstance(board,str) and ROOM_ID.fullmatch(board)
        def cursor():
            return self.points.get(board,(0,None)) if shared else (0,None)
        with self.changed:
            self.changed.wait_for(lambda:self.serial!=after or self.stopping.is_set() or
                                  (shared and cursor()[0]!=seen),12)
            result={'rev':self.serial}
            if shared:
                at,value=cursor()
                result.update(pointer=at,presence=value if time.monotonic()-at<10 else None)
            return result

    def actor(self, db, board):
        return transport.device(self.vault.seed(db)) if room(db,board) else local(db,'local-id')

    def queue(self, db, board, event):
        info=may_edit(db,board)
        if not info or not info['peer'] or info['state']!='active':
            return
        # A 0.3 executor must reject this mode even if it was downgraded after the handshake.
        if event.get('kind')=='ask' and event.get('task')=='variant' and event.get('placement')=='inplace':
            event={**event,'mode':'inplace'}
        packets=transport.pack(self.vault.seed(db),info['peer'],info['project'],info['epoch'],event,
                               cloud=info['server'].startswith('atlas-cf://'))
        db.executemany('INSERT INTO team_outbox(board,op,data) VALUES(?,?,?)',
                       [(board,p['op'],p['body']) for p in packets])
        if event.get('kind')!='models':
            # A multi-part edit is sent only when its final packet is accepted.
            save_local(db,'delivery-out:'+board,dict(peer=info['peer'],epoch=info['epoch'],project=info['project'],
                op=packets[-1]['op'],state='local',blob=event.get('hash') if event.get('kind')=='blob-snapshot' else None))

    def event(self,db,board,kind,*,event_id=None,**payload):
        may_edit(db,board)
        event=dict(payload,id=event_id or uid(),kind=kind,name=local(db,'profile',{}).get('name','Этот Mac'),
                   at=now(),actor=self.actor(db,board))
        check_event(event)
        store_event(db,board,event)
        self.queue(db,board,event)
        return event
