"""State of the last local change and short-lived reports from its recipient."""
import re
import time

import download_control
import transport
from team_store import local, room, save_local

KIND = 'atlas-delivery-v1'
PERIOD = 5
TTL = 3 * PERIOD


def same_pair(info, value):
    return isinstance(value,dict) and all(value.get(k) == info[k] for k in ('project','epoch','peer'))


def accepted(db, info, op, seq):
    key = 'delivery-out:' + info['board']
    last = local(db, key)
    if same_pair(info, last) and last['op'] == op and last['state'] == 'local':
        save_local(db, key, dict(last, state='accepted', seq=seq))


def incoming(db, info, packet, state):
    # The journal cursor also advances on partial and rejected packets.
    if packet.get('device') != info['peer'] or not packet.get('op'):
        return
    save_local(db, 'delivery-in:' + info['board'], dict(project=info['project'], epoch=info['epoch'],
               peer=info['peer'], op=packet['op'], seq=packet['seq'], state=state))


def installed(db, info):
    key = 'delivery-in:' + info['board']
    last = local(db, key)
    if same_pair(info, last) and last['state'] == 'installing':
        save_local(db, key, dict(last, state='applied'))


def valid_progress(value):
    if not isinstance(value,dict):
        return None
    size, total, blobs = value.get('bytes'), value.get('total'), value.get('blobs',False)
    if type(size) is int and type(total) is int and type(blobs) is bool and 0 <= size <= total <= 2**53-1 and total:
        return dict(bytes=size, total=total, blobs=blobs)


def valid_receipt(value):
    return (isinstance(value,dict) and value.get('state') in ('applied','blocked')
            and isinstance(value.get('op'),str) and re.fullmatch('[a-f0-9]{32}',value['op'])
            and type(value.get('seq')) is int and 0 < value['seq'] < 1<<63)


class Reports:
    def __init__(self, sync):
        self.sync = sync
        self.store = sync.store
        self.samples = {}

    def delivery(self, db, info):
        last = local(db, 'delivery-out:' + info['board'])
        if info['state'] != 'active' or not same_pair(info, last):
            return dict(state='idle')
        # A 0.4.x recipient already acknowledges the exact installed blob by hash.
        if last.get('blob') and last.get('seq') and last['blob'] == local(db, 'blob-ack:'+info['board']):
            return dict(state='applied')
        return dict(state=last['state'])

    def clear(self, board):
        if self.samples.pop(board,None):
            self.store.notify()

    def expire(self, board):
        sample = self.samples.get(board)
        if sample and time.monotonic() - sample[0] >= TTL:
            self.clear(board)

    def peer(self, info):
        sample = self.samples.get(info['board'])
        if (sample and info['state'] in ('active','receiving') and same_pair(info,sample[1])
                and time.monotonic() - sample[0] < TTL):
            return sample[2]

    def receive(self, info, report):
        state = report.get('state')
        if state not in ('online','receiving','paused') or info['state'] not in ('active','receiving'):
            return
        status = dict(state=state)
        if state in ('receiving','paused') and (progress := valid_progress(report.get('progress'))):
            status['progress'] = progress
        board = info['board']
        previous = self.peer(info)
        self.samples[board] = (time.monotonic(), info, status)
        if status != previous:
            self.store.notify()

        receipt = report.get('receipt')
        if not valid_receipt(receipt):
            return
        key = 'delivery-out:' + board
        def matches(db):
            sent = local(db, key)
            if (same_pair(info, sent) and sent['state']=='accepted' and sent['op']==receipt['op']
                    and sent.get('seq')==receipt['seq']):
                return sent
        with self.store.db(False) as db:
            if not matches(db):
                return
        with self.store.db() as db:
            current = room(db, board)
            if current and current['state']=='active' and same_pair(info,current) and (sent := matches(db)):
                save_local(db, key, dict(sent, state=receipt['state']))
                self.store.notify()

    def send(self, info, client, seed, previous=None):
        if not getattr(client,'delivery_reports',False):return
        board = info['board']
        with self.store.db(False) as db:
            current = room(db, board)
            if not same_pair(info,current) or current['state'] not in ('receiving','active') or self.sync.trashed(db,board):
                return
            last = local(db,'delivery-in:'+board)
            paused=download_control.paused(current)
            if paused:
                progress = self.sync.saved(board,db) or self.sync.blobs.saved(db,board)
            else:
                progress = self.sync.transferring(board)
        report = dict(kind=KIND, state='online')
        if current['state']=='receiving' or (progress and progress.get('direction')=='pull'):
            report['state'] = 'paused' if paused else 'receiving'
            if progress and progress.get('direction')=='pull' and (sample := valid_progress(progress)):
                report['progress'] = sample
        if current['state']=='active' and same_pair(current,last) and valid_receipt(last):
            report['receipt'] = {k:last[k] for k in ('op','seq','state')}
        if previous==report:return
        body = transport.pack_presence(seed,current['peer'],current['project'],current['epoch'],report)
        try:
            client.call('presence',delivery=True,project=current['project'],epoch=current['epoch'],body=body)
        except transport.RelayError:
            # The next heartbeat repeats the receipt. A missed report must not stop sync.
            return
        return report
