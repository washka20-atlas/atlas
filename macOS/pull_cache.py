"""A bounded checkpoint of the encrypted body, before signature verification."""
import hashlib
import re
import socket
import time

import transport

PAGE_BYTES = 512 << 10
MAX_RECORDS = 8
MAX_AGE = 24 * 60 * 60
CHECKPOINT_SECONDS = 3
HEADER = re.compile(r'1 ([1-9][0-9]{0,19}) ([1-9][0-9]{0,19}) ([0-9a-f]{32}) ([0-9a-f]{64}) '
                    r'([1-9][0-9]{0,6}) ([0-9a-f]{64}) (0|[1-9][0-9]{0,6}) ([1-9][0-9]{0,19})')


def initialize(db):
    db.execute("""CREATE TABLE IF NOT EXISTS team_downloads(
        board TEXT PRIMARY KEY,project TEXT,epoch INTEGER,after INTEGER,
        record TEXT,latest INTEGER,total INTEGER,body BLOB,updated INTEGER)""")
    db.execute("""DELETE FROM team_downloads WHERE updated<? OR NOT EXISTS(
        SELECT 1 FROM team_rooms r WHERE r.board=team_downloads.board AND r.project=team_downloads.project
        AND r.state IN ('active','receiving') AND r.epoch=team_downloads.epoch AND r.cursor=team_downloads.after)""",
        (time.time()-MAX_AGE,))


def discard(board,db):
    db.execute('DELETE FROM team_downloads WHERE board=?',(board,))


def saved(board,db):
    row=db.execute("""SELECT after,latest,total,length(body) FROM team_downloads JOIN team_rooms
                      USING(board,project,epoch) WHERE board=? AND updated>=? AND after=cursor
                      AND state IN ('active','receiving')""",(board,time.time()-MAX_AGE)).fetchone()
    if row:
        after,latest,total,size=row
        return dict(direction='pull',after=after,seq=after+1,latest=latest,bytes=size,offset=size,total=total)


class Download:
    def __init__(self,store,db,info):
        self.store=store
        self.stopped=False
        self.sock=None
        self.board,self.project,self.epoch,self.after=(info[k] for k in ('board','project','epoch','cursor'))
        self.key=''
        self.raw=bytearray()
        self.offset=0
        self.total=self.latest=None
        self.last_save=time.monotonic()
        row=db.execute("""SELECT record,latest,total,body FROM team_downloads WHERE board=? AND project=?
            AND epoch=? AND after=? AND updated>=? AND length(body) BETWEEN 1 AND ?""",
            (self.board,self.project,self.epoch,self.after,time.time()-MAX_AGE,transport.MAX_BODY-1)).fetchone()
        if row:
            key,latest,total,body=row
            match=HEADER.fullmatch(f'{key} {len(body)} {latest}')
            if (match and int(match[1])==self.epoch and int(match[2])==self.after+1<=latest
                    and int(match[5])==total and max(PAGE_BYTES,len(body))<total<=transport.MAX_BODY):
                self.key,self.latest,self.total=key,latest,total
                self.raw.extend(body)
                self.offset=len(body)

    def attach(self,sock):
        self.sock=sock
        if self.stopped:self.interrupt()

    def interrupt(self):
        self.stopped=True
        if self.sock is not None:
            try:self.sock.shutdown(socket.SHUT_RDWR)
            except OSError:pass

    def request(self):
        return f'{self.key} {self.offset}' if self.offset else '1'

    def reset(self):
        with self.store.db() as db:discard(self.board,db)
        self.key=''
        self.raw.clear()
        self.offset=0
        self.total=self.latest=None

    def checkpoint(self):
        size=len(self.raw)
        if not self.key or not self.offset<size<self.total:return
        with self.store.db() as db:
            db.execute("""INSERT OR REPLACE INTO team_downloads
                SELECT board,project,epoch,cursor,?,?,?,?,? FROM team_rooms
                WHERE board=? AND project=? AND epoch=? AND cursor=? AND state IN ('active','receiving')""",
                (self.key,self.latest,self.total,self.raw,time.time(),self.board,self.project,self.epoch,self.after))
            db.execute("""DELETE FROM team_downloads WHERE updated<? OR board IN (
                SELECT board FROM team_downloads ORDER BY updated DESC LIMIT -1 OFFSET ?)""",
                (time.time()-MAX_AGE,MAX_RECORDS))
        self.offset=size
        self.last_save=time.monotonic()

    def read(self,response,progress):
        header=response.getheader('X-Atlas-Record')
        match=HEADER.fullmatch(header)
        if not match or response.status!=200 or response.getheader('Content-Encoding'):
            raise transport.RelayError('protocol')
        epoch,seq,op,device,total,digest,offset,latest=match.groups()
        epoch,seq,total,offset,latest=map(int,(epoch,seq,total,offset,latest))
        key=header.rsplit(' ',2)[0]
        if (epoch!=self.epoch or seq!=self.after+1 or not seq<=latest<1<<63
                or not PAGE_BYTES<total<=transport.MAX_BODY or total%4
                or offset!=self.offset or offset!=len(self.raw) or response.length!=total-offset
                or self.key and (key!=self.key or latest<self.latest)):
            raise transport.RelayError('protocol')
        self.key,self.total,self.latest=key,total,latest
        while len(self.raw)<total:
            if self.stopped:raise transport.RelayError('interrupted')
            block=response.read1(min(transport.TRANSFER_BLOCK,total-len(self.raw)))
            if not block:raise transport.RelayError('interrupted')
            if not re.fullmatch(rb'[A-Za-z0-9+/=]+',block):
                raise transport.RelayError('protocol')
            self.raw.extend(block)
            if len(self.raw)-self.offset>=PAGE_BYTES and time.monotonic()-self.last_save>=CHECKPOINT_SECONDS:
                self.checkpoint()
            if progress:progress(len(self.raw),total)
        if hashlib.sha256(self.raw).hexdigest()!=digest:
            raise transport.RelayError('protocol')
        event=dict(epoch=epoch,seq=seq,op=op,device=device,body=self.raw.decode('ascii'))
        return dict(events=[event],latest=latest)
