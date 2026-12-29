"""Measure bundled Atlas hosts in an isolated headless WebKit. No installation or real profile."""
import argparse
import ctypes
from contextlib import closing, contextmanager
import http.client
import json
import math
import os
from pathlib import Path
import platform
import plistlib
import re
import selectors
import shutil
import signal
import socket
import sqlite3
import subprocess
import sys
import tempfile
import time

ROOT = Path(__file__).resolve().parents[1]
PHASE = 'setup'


def require(condition):
    if not condition:
        raise RuntimeError('invalid observation')


def synthetic(db, sizes):
    db.execute('CREATE TABLE records(space TEXT,k TEXT,rev INTEGER,body BLOB,PRIMARY KEY(space,k))')
    for board, size in enumerate(sizes, 1):
        key = f'perf-{board}'
        files, screens = {}, []
        for i in range(size):
            sid = f's{i}'
            name = sid + '.html'
            screens.append(dict(id=sid, file=name, title=sid, width=760, height=520))
            rows = ''.join(f'<li>Отправление {n} <button>Далее</button></li>' for n in range(10 if size < 20 else 120))
            files[name] = f'<h1>Проверить адрес</h1><label>Адрес<input></label><ol>{rows}</ol>'
        data = dict(id=key, title=key, kind='board', count=size, time=board,
                    package=dict(schema=1, key=key, name=key, screens=screens, files=files))
        db.execute('INSERT INTO records VALUES (?,?,1,?)', ('items', key, json.dumps(data).encode()))


def prepare(target, args):
    with closing(sqlite3.connect(target)) as dst, dst:
        if args.synthetic:
            synthetic(dst, [int(n) for n in args.synthetic.split(',')])
        else:
            src = args.db
            require(src.is_file() and not src.is_symlink() and src.stat().st_nlink == 1)
            require(not any(Path(str(src) + suffix).exists() for suffix in ('-wal','-journal')))
            with closing(sqlite3.connect(src.resolve().as_uri() + '?mode=ro&immutable=1', uri=True)) as db:
                db.execute('PRAGMA trusted_schema=OFF')
                require(db.execute("SELECT name FROM sqlite_master WHERE type!='index'").fetchall() == [('records',)])
                require([c[1] for c in db.execute('PRAGMA table_info(records)')] == ['space','k','rev','body'])
                require(not db.execute("SELECT 1 FROM records WHERE space NOT IN ('items','layouts','library-meta') OR space IS NULL").fetchone())
                # Recreate the table so the copy contains no free pages or auxiliary schema.
                dst.execute('CREATE TABLE records(space TEXT,k TEXT,rev INTEGER,body BLOB,PRIMARY KEY(space,k))')
                for space,key,rev,body in db.execute('SELECT space,k,rev,body FROM records'):
                    require(isinstance(key,str) and isinstance(rev,int))
                    raw = body.encode() if isinstance(body,str) else body
                    require(isinstance(raw,bytes))
                    if space != 'layouts':
                        require(re.fullmatch('perf-[0-9]+',key))
                    if space == 'items':
                        value = json.loads(raw)
                        require(value['id']==key and value['kind']=='board' and value['package']['screens'])
                    dst.execute('INSERT INTO records VALUES(?,?,?,?)',(space,key,rev,raw))
        ids = [row[0] for row in dst.execute("SELECT k FROM records WHERE space='items' ORDER BY k")]
        require(ids)
        return sorted(ids,key=lambda key:int(key.split('-')[1]))


def read_line(process, wait):
    with selectors.DefaultSelector() as selector:
        selector.register(process.stdout,selectors.EVENT_READ)
        require(selector.select(wait))
        raw=process.stdout.readline(2**20)
    require(raw.endswith(b'\n'))
    return raw


@contextmanager
def worker(args,env,cwd):
    child=subprocess.Popen(args,cwd=cwd,env=env,stdin=subprocess.PIPE,stdout=subprocess.PIPE,
                           stderr=subprocess.DEVNULL,start_new_session=True)
    try:
        yield child
    finally:
        try:
            child.stdin.close()
        except BrokenPipeError:
            pass
        try:
            child.wait(timeout=15)
        except subprocess.TimeoutExpired:
            child.terminate()
            try:
                child.wait(timeout=5)
            except subprocess.TimeoutExpired:
                child.kill()
                child.wait()
        child.stdout.close()
        if sys.exc_info()[0] is None:
            require(child.returncode==0)


def post(origin,path,body):
    with closing(http.client.HTTPConnection(origin[7:],timeout=15)) as conn:
        conn.request('POST','/api/'+path,json.dumps(body),
                     {'Content-Type':'application/json','X-Atlas-Client':'1','Origin':origin})
        res=conn.getresponse()
        require(res.status==200)
        return json.loads(res.read())


def stats(values):
    if not values:
        return None
    samples=sorted(values)
    def pct(q):
        return round(samples[math.ceil(q*len(samples))-1],2)
    return dict(n=len(samples),p50_ms=pct(.5),p95_ms=pct(.95),max_ms=pct(1))


def summarize(samples):
    result={}
    for name,group in samples.items():
        durations=group['frames']
        frames=stats(durations)
        if frames:
            frames['over_33ms_pct']=round(100*sum(n>1000/30 for n in durations)/len(durations),2)
        result[name]=dict(stable=stats(group['times']),frames=frames)
    return result


def webkit_dir():
    env=dict(os.environ)
    if 'PLAYWRIGHT_BROWSERS_PATH' not in env and (ROOT.parent/'pw-browsers').is_dir():
        env['PLAYWRIGHT_BROWSERS_PATH']=str(ROOT.parent/'pw-browsers')
    exe=subprocess.check_output(['node','-p',"require(process.env.ATLAS_PLAYWRIGHT || 'playwright').webkit.executablePath()"],
                                cwd=ROOT,env=env,text=True,stderr=subprocess.DEVNULL,timeout=12)
    path=Path(exe.strip()).resolve(strict=True)
    require(path.name=='pw_run.sh' and (path.parent/'Playwright.app').is_dir())
    return path.parent


def web_processes(directory):
    # WebKit's XPC processes are launched by launchd. Match only executable paths
    # inside this run's private clone, then verify every PID before reading counters.
    matches=subprocess.run(['/usr/bin/pgrep','-f','^'+re.escape(str(directory))+'/'],
                           stdout=subprocess.PIPE,stderr=subprocess.DEVNULL,text=True,timeout=5)
    require(matches.returncode in (0,1))
    found={}
    for pid in map(int,matches.stdout.split()):
        buf=ctypes.create_string_buffer(4096)
        if LIB.proc_pidpath(pid,buf,len(buf))<=0:
            continue
        exe=Path(os.fsdecode(buf.value))
        if directory not in exe.parents:
            continue
        for role in ('Playwright','WebContent','Networking','GPU'):
            if role in exe.name:
                found[pid]=role
                break
    return found


def memory(directory,host):
    require(host.poll() is None)
    roles=web_processes(directory)
    roles[host.pid]='Host'
    groups={}
    for pid,role in roles.items():
        # macOS sys/resource.h, rusage_info_v0: 16-byte UUID then ten uint64_t.
        usage=(ctypes.c_uint64*12)()
        if LIB.proc_pid_rusage(pid,0,ctypes.byref(usage)) != 0:
            continue
        item=groups.setdefault(role,dict(processes=0,footprint_mib=0,rss_mib=0))
        item['processes']+=1
        item['footprint_mib']+=usage[9]/2**20
        item['rss_mib']+=usage[8]/2**20
    for item in groups.values():
        for key in ('footprint_mib','rss_mib'):
            item[key]=round(item[key],2)
    require({'Host','Playwright','WebContent'}<=groups.keys())
    return groups


def clone_engine(scratch):
    src=webkit_dir()
    destination=scratch/'engine'
    clone=subprocess.run(['/bin/cp','-cR',src,destination],stderr=subprocess.DEVNULL)
    if clone.returncode:
        require(not destination.exists())
        shutil.copytree(src,destination,symlinks=True)
    return destination


def run(args,output,scratch,save):
    global PHASE
    contents=args.app.resolve(strict=True)/'Contents'
    plist=plistlib.loads((contents/'Info.plist').read_bytes())
    version=plist['CFBundleShortVersionString']
    require(re.fullmatch(r'0\.(4|5)\.[0-9]+',version))
    require(platform.system()=='Darwin' and platform.machine()=='arm64')
    output.update(version=version,build=int(plist['CFBundleVersion']),cycles=args.cycles,
                  toggle=args.toggle,requested_seconds=args.duration_seconds,
                  scope='Headless WebKit; packaged loopback host, not Swift windows or hardware presentation',
                  timing='DOM click to two ready rAFs after relevant animation; frames over 33.33 ms',
                  memory='macOS proc_pid_rusage v0; sampled by role. XPC executable paths in private WebKit clone only; excludes Node, Swift, short-lived core calls, drivers and system services')
    state=scratch/'state'
    state.mkdir()
    database=state/'library.sqlite3'
    PHASE='records'
    ids=prepare(database,args)
    PHASE='browser-clone'
    engine=clone_engine(scratch)
    host_bin=contents/'MacOS/atlas-host'
    core=contents/'MacOS/atlas-core'
    command=[core,database,'legacy-host'] if core.is_file() else [host_bin]
    command.extend(['--root',contents/'Resources/ROOT','--state',state,'--port','0'])
    env=dict(HOME=str(scratch),CFFIXED_USER_HOME=str(scratch),TMPDIR=str(scratch)+'/',
             PATH='/usr/bin:/bin:/usr/sbin:/sbin',LANG='en_US.UTF-8',ATLAS_TESTING='1',ATLAS_STATE_DIR=str(state))
    node_env=dict(env)
    if os.environ.get('ATLAS_PLAYWRIGHT'):
        node_env['ATLAS_PLAYWRIGHT']=os.environ['ATLAS_PLAYWRIGHT']
    PHASE='host'
    with worker(command,env,scratch) as host:
        origin=read_line(host,40).decode().strip()
        require(re.fullmatch(r'http://127\.0\.0\.1:[1-9]\d{0,4}',origin))
        require(json.loads((state/'address.json').read_text())['origin']==origin)
        post(origin,'intro',dict(rev=0,value=dict(version=1,done=True)))
        post(origin,'team',dict(action='profile',name='Test',language='ru',reduce='never'))
        with worker([shutil.which('node'),Path(__file__).with_suffix('.cjs').resolve()],node_env,scratch) as node:
            def ask(stage,**fields):
                global PHASE
                PHASE=stage
                node.stdin.write(json.dumps(dict(stage=stage,**fields)).encode()+b'\n')
                node.stdin.flush()
                answer=json.loads(read_line(node,40))
                if not answer.get('ok'):
                    output['failure']={k:answer[k] for k in ('probe','reason','failed','blocked','errors','crash','flags','types') if k in answer}
                    raise RuntimeError('Browser check failed')
                output['blocked_requests']=answer['blocked']
                output['page_errors']=answer['errors']
                require(not answer['errors'])
                return answer

            def registry(action,**fields):
                return json.loads(subprocess.check_output([core,database,'plugins'],cwd=scratch,env=env,
                    input=json.dumps(dict(action=action,**fields)).encode(),stderr=subprocess.DEVNULL,timeout=15))

            output['engine']=ask('start',origin=origin,executable=str(engine/'pw_run.sh'))['engine']
            if args.toggle:
                PHASE='toggle-setup'
                target='atlas.'+args.toggle
                plan=registry('plan',ids=[target])
                require(len(plan)==1 and plan[0]['enabled'])
                approved={target:plan[0]['hash']}
            start=time.monotonic()
            for ordinal,key in enumerate(ids):
                board=dict(id=key,measurements=[],completed=0)
                output['boards'].append(board)
                samples={}

                def record(stage,**fields):
                    observed=ask(stage,**fields)
                    for name,values in observed.get('samples',{}).items():
                        group=samples.setdefault(name,dict(times=[],frames=[]))
                        for part in group:
                            group[part].extend(values[part])
                    return observed['state']

                def snapshot(label):
                    global PHASE
                    current=record('inspect')
                    PHASE='footprint'
                    sample=dict(phase=label,cycle=board['completed'],elapsed_s=round(time.monotonic()-start,2),
                                state=current,memory=memory(engine,host))
                    board['measurements'].append(sample)
                    board['metrics']=summarize(samples)
                    save()

                ask('load',id=key,plugin=core.is_file())
                time.sleep(args.idle_seconds)
                snapshot('before')
                for cycle in range(args.cycles):
                    for step in ('select','pan','chat','jobs','open','close','canvas'):
                        record(step,idx=cycle)
                    if args.toggle:
                        for enable in (False,True):
                            record('preToggle',idx='on' if enable else 'off')
                            PHASE='registry'
                            if enable: registry('enable',ids=[target],approved=approved)
                            else: registry('disable',id=target)
                            flags=post(origin,'services',{})
                            require(flags['handlers' if args.toggle=='canvas' else 'services'][args.toggle] is enable)
                            record('on' if enable else 'off',idx=args.toggle)
                            if not enable:
                                snapshot('off')
                    board['completed']=cycle+1
                    snapshot('active')
                    deadline=start+args.duration_seconds*(ordinal+(cycle+1)/args.cycles)/len(ids)
                    while (remaining:=deadline-time.monotonic())>0:
                        time.sleep(min(60,remaining))
                        snapshot('quiet')
                time.sleep(args.idle_seconds)
                snapshot('idle')
                board['metrics']=summarize(samples)
                save()
    PHASE='cleanup-host'
    with socket.socket() as sock:
        sock.settimeout(1)
        require(sock.connect_ex(('127.0.0.1',int(origin.rsplit(':',1)[1])))!=0)
    PHASE='cleanup-webkit'
    for attempt in range(300):
        remaining=web_processes(engine)
        if not remaining:
            break
        time.sleep(.1)
    else:
        output['remaining']=sorted(remaining.values())
        raise RuntimeError('WebKit still running')
    output['cleanup_wait_s']=round(attempt*.1,1)
    output['cleanup']=True


if __name__=='__main__':
    parser=argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--app',type=Path,required=True)
    source=parser.add_mutually_exclusive_group(required=True)
    source.add_argument('--db',type=Path)
    source.add_argument('--synthetic',help='Comma-separated screen counts, e.g. 8,72')
    parser.add_argument('--output',type=Path,required=True)
    parser.add_argument('--cycles',type=int,default=20)
    parser.add_argument('--idle-seconds',type=float,default=5)
    parser.add_argument('--duration-seconds',type=int,default=0,help='Total scheduled time across all boards; 28800 = 8 hours')
    parser.add_argument('--toggle',choices=['canvas','discussions'])
    args=parser.parse_args()
    require(0<args.cycles<=1000 and 0<=args.idle_seconds<=3600 and 0<=args.duration_seconds<=86400)
    if args.synthetic:
        require(all(0<int(n)<=1000 for n in args.synthetic.split(',')))
    os.umask(0o077)
    LIB=ctypes.CDLL('/usr/lib/libproc.dylib')
    signal.signal(signal.SIGTERM,lambda *_:sys.exit(1))
    args.output.parent.mkdir(exist_ok=True,parents=True)
    args.output.touch(exist_ok=False)
    output=dict(complete=False,cleanup=False,boards=[])
    def save():
        with tempfile.NamedTemporaryFile('w',delete=False,dir=args.output.parent) as tmp:
            json.dump(output,tmp,indent=2)
        os.replace(tmp.name,args.output)
    try:
        with tempfile.TemporaryDirectory(prefix='atlas-perf-') as directory:
            run(args,output,Path(directory).resolve(),save)
        output['complete']=True
        save()
        print('PASS isolated WebKit performance and cleanup')
    except Exception:
        output['failed_stage']=PHASE
        save()
        sys.exit('Failed at '+PHASE)
