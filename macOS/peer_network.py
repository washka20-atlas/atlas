"""Ephemeral iroh link statistics. A guest measures the connection used by its own room."""
import json
import threading
import time
import weakref

import transport
import delivery
from gateways import public_report

PERIOD = 5
KIND = 'atlas-path-v1'


def path_report(value):
    if not isinstance(value,dict) or value.get('route') not in ('direct','relay'):return None
    if not all(type(value.get(k)) is int and 0<=value[k]<=2**53-1 for k in ('rx_bps','tx_bps')):return None
    rtt=value.get('rtt_ms')
    if rtt is not None and (type(rtt) is not int or not 0<=rtt<=60000):return None
    return dict(route=value['route'],rtt_ms=rtt,rx_bps=value['rx_bps'],tx_bps=value['tx_bps'])


class Network:
    def __init__(self,internet,reports=None):
        self.reports=reports
        self.internet=internet
        self.links=weakref.WeakValueDictionary()
        self.samples={}

    def clear(self,board):
        self.links.pop(board,None)
        self.samples.pop(board,None)

    def connected(self,board,client):
        self.clear(board)
        if client.guest:self.links[board]=client.guest

    def current(self,board):
        link=self.links.get(board)
        sample=link.path if link and link.alive() else None
        if sample and time.monotonic()-sample[0]<8:return path_report(sample[1])

    def summary(self,info):
        board=info['board']
        owner=info['role']=='owner'
        sample=self.samples.get(board)
        peer=path=None
        if self.internet.enabled:
            if sample and time.monotonic()-sample[0]<3*PERIOD:
                _,peer,path=sample
            if not owner:path=self.current(board)
        return dict(local=self.internet.gateways.nat,peer=peer,path=path)

    def receive(self,info,report):
        if not info['server'].startswith('iroh://') or info['state'] not in ('active','receiving'):return
        path=None
        if info['role']=='owner':
            path=path_report(report.get('path'))
            if path:
                path['rx_bps'],path['tx_bps']=path['tx_bps'],path['rx_bps']
        self.samples[info['board']]=(time.monotonic(),public_report(report.get('nat')),path)

    def send(self,info,client,seed):
        board=info['board']
        if info['role']=='owner':
            # Reply only to a peer that has explicitly advertised support on this stream.
            sample=self.samples.get(board)
            if not sample or time.monotonic()-sample[0]>=3*PERIOD:return
        elif not client.path_reports:return
        report=dict(kind=KIND,nat=self.internet.gateways.nat)
        if client.guest:report['path']=self.current(board)
        project=info['project']
        body=transport.pack_presence(seed,info['peer'],project,info['epoch'],report)
        client.call('presence',project=project,epoch=info['epoch'],body=body)

    def during_download(self,info,seed,stream,done,dirty):
        # A long first pull owns the journal cursor. Only process ephemeral telemetry here.
        if done.wait(1):return
        while not done.is_set():
            try:
                message=json.loads(stream.recv(timeout=.3))
                if message.get('type')!='presence':
                    dirty.set()
                elif message.get('device')==info['peer']:
                    payload=transport.unpack_presence(seed,info['peer'],info['project'],info['epoch'],message['body'])
                    if payload.get('kind')==KIND:self.receive(info,payload)
                    elif self.reports and payload.get('kind')==delivery.KIND:self.reports.receive(info,payload)
            except TimeoutError:continue
            except transport.RelayError:return
            except (ValueError,TypeError,KeyError,AttributeError):continue

    def pull(self,info,client,seed,stream,read):
        board,project=info['board'],info['project']
        if info['state']!='receiving' or not (client.path_reports or getattr(client,'delivery_reports',False)):
            return read(board,client,project)
        done,dirty=threading.Event(),threading.Event()
        observer=threading.Thread(target=self.during_download,args=(info,seed,stream,done,dirty),
                                  name='atlas-transfer-status',daemon=True)
        observer.start()
        try:read(board,client,project)
        finally:
            done.set()
            observer.join()
        if dirty.is_set():read(board,client,project)
