"""Local relay choices. Only the four production nodes in the bundled iroh are probed."""
import http.client
import json
import re
import ssl
import statistics
import subprocess
import threading
import time
from pathlib import Path

import certifi
from direct import transport_binary

from team_store import local, require, save_local

NODES={'eu':'euc1-1','use':'use1-1','usw':'usw1-1','ap':'aps1-1'}
SAMPLES=10
INTERVAL=300
RETRY=45
COOLDOWN=10
PENALTY_MS=1000


def blank(name):
    return dict(id=name,ping=None,loss=None,https=None,udp=None,sent=0,received=0)


def public_report(value):
    """Only these five non-address fields may leave this Mac."""
    flags=('udp4','udp6','public4','public6')
    if not isinstance(value,dict) or not all(type(value.get(k)) is bool for k in flags):return None
    if value.get('mapping') not in ('stable','varies','unknown'):return None
    return {k:value[k] for k in (*flags,'mapping')}


def udp_probe(binary,stop):
    # A separate endpoint neither publishes an address nor requests a port mapping.
    with subprocess.Popen([transport_binary(binary),'net-check'],stdin=subprocess.PIPE,stdout=subprocess.PIPE,
                          stderr=subprocess.DEVNULL,env={'PATH':'/usr/bin:/bin'}) as child:
        try:
            child.stdin.write(b'{"test":false}\n')
            child.stdin.close()
            deadline=time.monotonic()+15
            while child.poll() is None:
                if stop.wait(.1) or time.monotonic()>=deadline:return {}
            if child.returncode:return {}
            report=json.loads(child.stdout.read(1024))
            return report if isinstance(report,dict) else {}
        except ValueError:
            return {}
        finally:
            if child.poll() is None:child.kill()


def parse_echo(output):
    counts=re.findall(r'(\d+) packets transmitted, (\d+) (?:packets )?received',output)
    times=[float(value) for value in re.findall(r'\btime[=<]([\d.]+)\s*ms',output)]
    if not counts or len(counts)>2:return {}
    sent=received=0
    for total,ok in counts:
        if not 0<=int(ok)<=int(total)<=SAMPLES or not int(total):return {}
        sent+=int(total)
        received+=int(ok)
    result=dict(sent=sent,received=received)
    if times and received:
        result.update(loss=round(100*(sent-received)/sent),ping=round(statistics.median(times)))
    return result


def probe(name,stop):
    result=blank(name)
    if stop.is_set():return result
    host=NODES[name]+'.relay.n0.iroh.link'
    client=http.client.HTTPSConnection(host,timeout=4,context=ssl.create_default_context(cafile=certifi.where()))
    try:
        start=time.monotonic()
        client.request('GET','/ping')
        reply=client.getresponse()
        if 200<=reply.status<300:result['https']=round((time.monotonic()-start)*1000)
    except (OSError,http.client.HTTPException):
        result['https']=None
    finally:
        client.close()
    if stop.is_set() or not Path('/sbin/ping').is_file():return result
    output=''
    for _ in range(2):
        if stop.is_set():break
        output+=echo(host,stop)+'\n'
        result.update(parse_echo(output))
        if not result['loss']:break
    return result


def echo(host,stop):
    args=['/sbin/ping','-n','-c',str(SAMPLES),'-i','0.25','-W','1000','-t','5',host]
    try:
        with subprocess.Popen(args,stdin=subprocess.DEVNULL,stdout=subprocess.PIPE,stderr=subprocess.DEVNULL,
                              env={'LC_ALL':'C'}) as proc:
            end=time.monotonic()+5.5
            while proc.poll() is None:
                if stop.wait(.12) or time.monotonic()>=end:
                    proc.kill()
                    break
            return proc.communicate()[0].decode('ascii','replace')
    except OSError:
        # A local ICMP restriction isn't proof that an HTTPS relay dropped every packet.
        return ''


def score(row):
    if row.get('udp') is not None:return row['udp']
    latency=row['ping']
    if latency is None:return row['https']
    return latency+PENALTY_MS*row['loss']/100


def winner(rows,current=''):
    reachable=[row for row in rows if row['https'] is not None]
    candidates=[row for row in reachable if row.get('udp') is not None] or reachable
    available={row['id']:score(row) for row in candidates}
    if not available:return ''
    best=min(available,key=available.get)
    if current in available and available[current]-available[best]<max(10,available[current]*.15):
        return current
    return best


class Gateways:
    def __init__(self,internet):
        self.internet=internet
        self.store=internet.store
        self.lock=threading.RLock()
        self.timer=None
        self.stop=threading.Event()
        self.rows=[blank(name) for name in NODES]
        self.nat=None
        self.measured=0
        self.last=0
        self.checking=False
        with self.store.db(False) as db:
            choice=local(db,'relay-choice','auto')
            self.portmap=local(db,'relay-portmap',False) is True
        self.startup_portmap=self.portmap
        self.choice=choice if choice in NODES else 'auto'
        self.target=self.choice if self.choice!='auto' else ''

    @property
    def pool(self):
        if self.choice!='auto':return self.choice
        live=[r['id'] for r in self.rows if r['https'] is not None and r.get('udp') is not None]
        return live if len(live)>=2 else 'auto'

    def schedule(self,seconds):
        if self.timer:self.timer.cancel()
        self.timer=threading.Timer(seconds,self.start)
        self.timer.daemon=True
        self.timer.start()

    def start(self):
        with self.lock:
            if not self.internet.enabled or not self.internet.available or self.checking or self.store.stopping.is_set():return
            if self.last and time.monotonic()-self.last<COOLDOWN:return
            if self.timer:self.timer.cancel()
            self.last=time.monotonic()
            self.checking=True
            self.stop=threading.Event()
            run=threading.Thread(target=self.measure,args=(self.stop,),name='atlas-relays',daemon=True)
            run.start()

    def close(self):
        with self.lock:
            self.stop.set()
            if self.timer:self.timer.cancel()
            self.timer=None
            self.last=0
            self.checking=False
            self.nat=None
            self.rows=[blank(name) for name in NODES]
            self.measured=0
            if self.choice=='auto':self.target=''

    def measure(self,stop):
        if self.internet.test:
            report=dict(udp4=True,udp6=False,public4=True,public6=False,mapping='stable',relays={'use':168,'usw':245})
            rows=[dict(id=name,ping=ping,loss=loss,https=ms,sent=10 if ping else 0,received=10-loss//10 if ping else 0)
                  for name,ping,loss,ms in [('eu',62,0,180),('use',125,20,360),('usw',None,None,180),('ap',None,None,None)]]
        else:
            samples={}
            def one(name):
                try:samples[name]=probe(name,stop)
                except (OSError,ValueError,RuntimeError) as error:
                    self.store.debug.record('relay','relay_scan',exc=error,relay=name)
            workers=[threading.Thread(target=one,args=(n,),daemon=True) for n in NODES]
            for w in workers:w.start()
            end=time.monotonic()+16
            try:report=udp_probe(self.internet.binary,stop)
            except OSError:report={}
            for w in workers:w.join(max(0,end-time.monotonic()))
            rows=[samples.get(n,blank(n)) for n in NODES]
        nat=public_report(report)
        probes=report.get('relays') if nat else None
        for row in rows:
            value=probes.get(row['id']) if isinstance(probes,dict) else None
            row['udp']=value if type(value) is int and 0<=value<=60000 else None
        with self.lock:
            if stop.is_set() or not self.internet.enabled:return
            self.rows=rows
            self.nat=nat
            self.measured=int(time.time()*1000)
            self.checking=False
            best=winner(rows,self.target)
            if self.choice=='auto':self.target=best
            self.schedule(INTERVAL if best else RETRY)
        for row in rows:
            self.store.debug.record('relay','relay_scan','done' if row['https'] is not None else 'failed',
                                    relay=row['id'],ping=row['ping'],loss=row['loss'],elapsed_ms=row['https'])
        self.internet.apply_relay()

    def command(self,args):
        action=args['action']
        if action!='relay_status' and not (action=='relay_portmap' and args.get('enabled') is False):
            require(self.internet.enabled and self.internet.available,'Пробный обмен через интернет выключен на этом Mac.')
        if action=='relay_select':
            mode=args.get('choice')
            require(isinstance(mode,str) and (mode=='auto' or mode in NODES),'Выберите шлюз из списка.')
            with self.lock:
                with self.store.db() as db:save_local(db,'relay-choice',mode)
                self.choice=mode
                self.target=winner(self.rows) if mode=='auto' else mode
            self.store.debug.record('relay','relay_select','info',relay=mode)
            self.internet.apply_relay()
        elif action=='relay_scan':
            self.start()
        elif action=='relay_portmap':
            enabled=args.get('enabled')
            require(type(enabled) is bool and (not enabled or args.get('consent') is True),
                    'Подтвердите автоматический проброс порта на этом Mac.')
            with self.lock:
                with self.store.db() as db:save_local(db,'relay-portmap',enabled)
                self.portmap=enabled
        with self.lock:
            return dict(enabled=self.internet.enabled,checking=self.checking,measured=self.measured,
                        choice=self.choice,target=self.target,active=self.internet.active_relays(),relays=self.rows,
                        portmap=self.portmap,portmap_pending=self.portmap!=self.startup_portmap,nat=self.nat)
