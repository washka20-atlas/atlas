"""Device pairing, persisted delivery, WebSocket notifications and resumption."""
import json
import os
import secrets
import sqlite3
import threading
import time
from pathlib import Path
from urllib.parse import urlsplit

import blob_transfer
import delivery
import direct
import cloudflare_link
import download_control
import peer_network
from internet_link import Internet
import projects
import pull_cache
import transport
import team_settings
import variants
from team_changes import snapshot, receive_edit
from team_store import (PREFIX, board_id, board_url, check_event, feed, install_snapshot,
                        local, may_edit, now, packed, pin_rows, public_snapshot, require, room,
                        save_local, store_event, text, uid)

LIVE = ('active','confirming','pending','inviting','invited','receiving')
TRANSIENT = frozenset(('timeout','network','interrupted'))
PROGRESS_DELAY = .35
PROGRESS_INTERVAL = 1.0
PAUSED_STATUS_INTERVAL = 12
MAX_REPEAT_FAILURES = 3


class Sync:
    def __init__(self, team):
        self.team=team
        self.store=team.store
        self.stopped=threading.Event()
        self.vault=self.store.vault
        self.direct=None
        self.internet=Internet(self.store,active=team.enabled('team'))
        self.cloudflare=cloudflare_link.Cloudflare(self.store,active=team.enabled('team'))
        self.blobs=blob_transfer.Transfers(self)
        self.downloads=download_control.Controls(self)
        self.reports=delivery.Reports(self)
        self.network=peer_network.Network(self.internet,self.reports)
        self.threads={}
        self.lock=threading.Lock()
        self.status={}
        self.progress={}
        self.retries=set()
        self.outgoing={}
        self.clients={}
        self.announced=set()

    saved=staticmethod(pull_cache.saved)
    discard=staticmethod(pull_cache.discard)

    @staticmethod
    def trashed(db,board):
        meta=variants.record(db,'library-meta',board) or {}
        return bool(meta.get('trashed') or meta.get('purged'))

    def start(self):
        self.cloudflare.flush_revocations()
        with self.store.db(False) as db:
            boards=[bid for bid,state in db.execute('SELECT board,state FROM team_rooms') if state in LIVE]
        for board in boards:self.wake(board)

    @property
    def stopping(self):
        return self.stopped.is_set() or self.store.stopping.is_set()

    def close(self):
        with self.lock:
            self.stopped.set()
            workers=list(self.threads.values())
        self.store.notify()
        self.internet.enabled=False
        with self.downloads.lock:
            for download in self.downloads.requests.values():download.interrupt()
        if self.direct:
            self.direct.stop()
            self.direct=None
        self.blobs.stop()
        self.cloudflare.close()
        self.internet.close()
        if not self.store.stopping.is_set():
            end=time.monotonic()+1.5
            for worker in workers:worker.join(max(0,end-time.monotonic()))
        self.status.clear()
        self.outgoing.clear()

    def wake(self,board):
        if not self.team.enabled('team'):return
        with self.lock:
            if self.stopping:return
            old=self.threads.get(board)
            if not old or not old.is_alive():
                run=threading.Thread(target=self.worker,args=(board,),daemon=True,name='atlas-sync-room')
                self.threads[board]=run
                run.start()

    def client(self,url,pin=None,create=False,*,candidate=None):
        require(not self.stopping and self.team.enabled('team'),'Команда выключена на этом Mac.')
        with self.store.db(create) as db:
            row=db.execute('SELECT * FROM team_servers WHERE url=?',(url,)).fetchone()
            if row:
                if pin is not None:require(pin==row['pin'],'У службы другой сертификат.')
                token=self.vault.open(row['token'])
                pin=row['pin']
            else:
                require(create,'Сначала подключите сервер.')
                token=secrets.token_hex(32)
                require(url==transport._origin(url,pin or ''),'Используйте точный адрес без пути.')
                self.vault.seed(db)
                db.execute('INSERT INTO team_servers VALUES(?,?,?,0)',(url,pin or '',self.vault.seal(token)))
        if url.startswith(cloudflare_link.SCHEME):
            route=candidate or self.cloudflare.route(url,pin)
            return transport.Relay(url,token,pin,worker=route)
        forwarded=None
        if url.startswith('iroh://'):
            forwarded,guest=self.internet.route(url)
            if guest is not None:
                # The worker owns its client. A lease or another room may still use the old link.
                return transport.Relay(url,token,pin,forward_port=forwarded,guest=guest)
        key=(url,pin)
        client=self.clients.get(key)
        if not client or (forwarded is not None and client._port!=forwarded):
            client=transport.Relay(url,token,pin or '',forward_port=forwarded)
            self.clients[key]=client
        return client

    def pair(self,url,code,pin=''):
        url=transport._origin(text(url,512).rstrip('/'),pin)
        client=self.client(url,pin,True)
        with self.store.db() as db:identity=transport.device(self.vault.seed(db))
        client.call('pair',code=text(code,64),device=identity)
        with self.store.db() as db:
            db.execute('UPDATE team_servers SET owner=1 WHERE url=?',(url,))
        self.store.notify()
        return {'ok':True,'url':url}

    def set_cloudflare(self,args):
        require(type(args.get('enabled')) is bool,'Выберите состояние канала.')
        if args['enabled']:
            require(args.get('consent') is True,'Подтвердите использование Cloudflare.')
            self.cloudflare.enable()
            self.start()
        else:
            self.cloudflare.close(disable=True)
            with self.store.db(False) as db:
                for board, in db.execute("SELECT board FROM team_rooms WHERE server LIKE 'atlas-cf://%'"):
                    self.set_status(board,'offline',cloudflare_link.DISABLED,'disabled')
                    self.store.point(board)
                    self.outgoing.pop(board,None)
        self.store.notify()
        return {'ok':True}

    def run_internet(self,args):
        require(args.get('consent') is True,'Подтвердите использование пробной сети iroh.')
        self.internet.enable()
        result={'ok':True}
        if args.get('host') is True or self.internet.url:
            endpoint=self.internet.serve()
            url=endpoint['url']
            with self.store.db(False) as db:
                saved=db.execute('SELECT owner FROM team_servers WHERE url=?',(url,)).fetchone()
            if saved and saved[0]:
                self.client(url,endpoint['pin']).call('me')
            else:
                self.pair(url,self.internet.service.pair(),endpoint['pin'])
            result['url']=url
        self.start()
        self.store.notify()
        return result

    def stop_internet(self):
        self.internet.close(pause=True)
        self.blobs.stop()
        with self.store.db(False) as db:
            for bid, in db.execute("SELECT board FROM team_rooms WHERE server LIKE 'iroh://%'"):
                self.set_status(bid,'offline','Пробный обмен через интернет выключен на этом Mac.','disabled')
                self.store.point(bid)
                self.outgoing.pop(bid,None)
        self.store.notify()
        return {'ok':True}

    def can_reconnect(self,info,issue):
        if download_control.paused(info):return False
        url=info['server']
        if issue=='paused':
            return (info['state'] in ('receiving','active') and not self.stopping
                    and (not url.startswith('iroh://') or self.internet.enabled))
        return (issue in TRANSIENT and info['role']!='owner' and info['state'] in ('pending','receiving','active')
                and url.startswith('iroh://') and url!=self.internet.url and self.internet.enabled
                and not self.stopping
                and time.monotonic()-self.internet.last_reset.get(url,float('-inf'))>=3)

    def reconnect(self,board):
        # The route is selected from the existing room, never from a caller-supplied address.
        with self.store.db(False) as db:
            info=room(db,board)
        with self.store.changed:
            require(info and self.can_reconnect(info,self.connection(board)[2]),'Канал уже восстанавливается.')
            self.set_status(board,'waiting','')
            self.retries.add(board)
        self.wake(board)
        return {'ok':True}

    def run_direct(self,args):
        require(not self.direct,'Прямой обмен уже работает.')
        binary=os.environ.get('ATLAS_RELAY_BINARY')
        require(binary,'Установите комплект Атласа с модулем прямой связи.')
        host=text(args['host'],96)
        if os.environ.get('ATLAS_TESTING')=='1':
            require(host=='127.0.0.1','В тестовом профиле разрешена только локальная связь.')
        proc=direct.Direct(self.store.path.parent/'Direct',Path(binary),host,args.get('port',0))
        result=proc.start()
        try:
            url=result['url']
            with self.store.db(False) as db:
                saved=db.execute('SELECT owner FROM team_servers WHERE url=?',(url,)).fetchone()
            if saved and saved[0]:
                self.client(url,result['pin']).call('me')
            else:self.pair(url,proc.pair(),result['pin'])
            self.direct=proc
            with self.store.db() as db:
                save_local(db,'direct',dict(host=host,port=urlsplit(url).port,url=url))
            self.start()
            return result
        except Exception:
            proc.stop()
            raise

    def server_check(self,url):
        before=time.monotonic()
        client=self.client(text(url,512).rstrip('/'))
        response=client.call('me')
        with self.store.db(False) as db:
            require(response['device']==transport.device(self.vault.seed(db)),'Другое устройство.')
        return {'ms':round((time.monotonic()-before)*1000),'ok':True}

    def share(self,args):
        original=board_id(args)
        role=args.get('role','editor')
        require(role in transport.ROLES,'Выберите роль участника.')
        server=text(args['server'],512)
        cloud=server=='cloudflare'
        require(not server.startswith(cloudflare_link.SCHEME),'Выберите Cloudflare в окне приглашения.')
        if cloud:require(args.get('consent') is True,'Подтвердите использование Cloudflare.')
        fast=args.get('blobs',False)
        require(type(fast) is bool and (not fast or server.startswith('iroh://')),
                'Для ускоренной передачи выберите связь через интернет.')
        with self.store.db(False) as db:
            if not cloud:
                auth=db.execute('SELECT * FROM team_servers WHERE url=? AND owner=1',(server,)).fetchone()
                require(auth,'Сначала привяжите сервер командой make pair.')
                pin=auth['pin']
            may_edit(db,original)
            info=room(db,original)
            if info:
                same=info['server'].startswith(cloudflare_link.SCHEME) if cloud else info['server']==server
                require(info['role']=='owner' and same and info['state'] in ('inviting','invited'),
                        'Только владелец может обновить ещё не принятое приглашение.')
        project=info['project'] if info else uid()
        board=PREFIX+project
        invite=uid()
        ticket=None
        if cloud:
            server,pin,ticket=self.cloudflare.prepare(project,invite,info['server'] if info else None)
            try:
                if not info:
                    self.pair(server,self.cloudflare.services[server].pair(),pin)
                route=self.cloudflare.route(server,pin)
                require(route.available.wait(10) and not route.stop.is_set(),cloudflare_link.UNAVAILABLE)
            except BaseException:
                self.cloudflare.forget(server)
                raise
        client=self.client(server)
        client.call('create',project=project)
        with self.store.db() as db:
            identity=transport.device(self.vault.seed(db))
            if not info:
                snap=snapshot(db,self.team.root,original,args.get('path',''))
                notes=args.get('include_notes') is True
                comments=args.get('include_comments') is True
                history=args.get('include_history') is True
                filtered=public_snapshot(snap,notes,comments,history)
                if fast:save_local(db,'blobs:'+board,True)
                install_snapshot(db,board,filtered,cloud=cloud)
                save_local(db,'source:'+board,original)
                if history:
                    for item in projects.versions(db,original):
                        prev=projects.version(db,original,item['id'])
                        clean=public_snapshot(prev,notes,comments)
                        projects.insert_version(db,board,item['id'],item['title'],item['kind'],item['created'],
                                                clean,item['author'])
                db.execute("""INSERT INTO team_rooms(board,project,server,owner,role,state,share_notes,
                              share_comments,share_history) VALUES(?,?,?,?,'owner','inviting',?,?,?)""",
                           (board,project,server,identity,notes,comments,history))
            else:
                fast=local(db,'blobs:'+board,False)
            db.execute("UPDATE team_rooms SET invite=?,peer_role=?,pending='',stage='',state='inviting' WHERE board=?",
                       (self.vault.seal(invite),role,board))
        client.call('invite',project=project,invite=invite,role=role)
        with self.store.db() as db:
            db.execute("UPDATE team_rooms SET state='invited' WHERE board=?",(board,))
        self.wake(board)
        self.store.notify()
        return {'link':transport.invite_link(server,project,invite,identity,role,pin,fast,ticket),
                'board':board,'path':board_url(board)}

    def join(self,raw,consent=False):
        data=transport.parse_invite(raw)
        fast=data.get('blobs',False)
        project=data['project']
        board=PREFIX+project
        internet=data['url'].startswith('iroh://')
        cloud=data['url'].startswith(cloudflare_link.SCHEME)
        require(not cloud or consent is True,'Подтвердите использование Cloudflare.')
        require(not internet or consent is True,'Подтвердите использование пробной сети iroh.')
        with self.store.db() as db:
            identity=transport.device(self.vault.seed(db))
            require(identity!=data['owner'],'Ссылка предназначена для другого Mac.')
            existing=room(db,board)
            require(not existing or existing['state'] in ('denied','pending'),'Вы уже подключались к этому проекту.')
        if internet:self.internet.enable()
        candidate=self.cloudflare.guest(data) if cloud else None
        try:
            client=self.client(data['url'],data['pin'],True,candidate=candidate)
            result=client.call('join',project=project,invite=data['invite'],device=identity)
            require(result['owner']==data['owner'] and result['role']==data['role'],'Состав приглашения не совпадает.')
            with self.store.db() as db:
                previous=room(db,board)
                require(not previous or previous['state'] in ('denied','pending'),'Вы уже подключались к этому проекту.')
                if cloud:
                    save_local(db,'cf:'+data['url'],self.vault.seal(data['ticket']))
                db.execute("""INSERT OR REPLACE INTO team_rooms(board,project,server,owner,peer,role,
                           peer_role,invite,state) VALUES(?,?,?,?,?,?,'owner',?,'pending')""",
                           (board,project,data['url'],data['owner'],data['owner'],data['role'],self.vault.seal(data['invite'])))
                save_local(db,'blobs:'+board,fast)
            if candidate:self.cloudflare.adopt(data['url'],candidate)
        except BaseException:
            if candidate:candidate.close()
            if internet:self.release_guest(data['url'])
            raise
        self.wake(board)
        self.store.notify()
        return dict(board=board,words=transport.words(project,data['invite'],data['owner'],identity,fast))

    def release_guest(self,url):
        if not url.startswith(('iroh://',cloudflare_link.SCHEME)):return
        with self.store.db(False) as db:
            active=any(state in LIVE for state, in db.execute('SELECT state FROM team_rooms WHERE server=?',(url,)))
        if not active:
            if url.startswith(cloudflare_link.SCHEME):self.cloudflare.forget(url)
            else:self.internet.forget(url)

    def control(self,action,args):
        board=board_id(args)
        with self.store.db() as db:
            info=room(db,board)
            require(info and info['role']=='owner','Нужны права владельца.')
            params={'project':info['project']}
            if action=='accept':
                peer=info['pending']
                require(peer and info['state'] in ('invited','confirming') and peer==args['device'],
                        'Заявка на доступ изменилась.')
                fast=local(db,'blobs:'+board,False)
                require(transport.words(info['project'],self.vault.open(info['invite']),info['owner'],peer,fast)==args['words'],
                        'Слова не совпали. Отклоните приглашение.')
                params['device']=peer
                # Preflight the snapshot before granting any access.
                if info['state']!='confirming':
                    if fast:self.blobs.prepare(db,board,self.initial(db,info),info['stage']==transport.ZSTD)
                    else:self.initial(db,info)
                if fast and local(db,'blob-out:'+board,{}).get('codec')==transport.ZSTD:
                    params['require_zstd']=True
                db.execute("UPDATE team_rooms SET state='confirming' WHERE board=?",(board,))
            elif action=='revoke':
                require(info['state']=='active' and info['peer'],'Участник не подключён.')
                params['device']=info['peer']
            elif action=='reject':
                require(info['state'] in ('inviting','invited','confirming'),'Приглашение уже закрыто.')
            else:raise ValueError('Неизвестная команда.')
        client=self.client(info['server'])
        try:
            client.call(action,**params)
        except transport.RelayError as exc:
            # A second join from 0.4.8 may have replaced the capabilities during preparation.
            if params.get('require_zstd') and exc.status==409:
                with self.store.db() as db:
                    current=room(db,board)
                    if current and current['state']=='confirming' and current['pending']==params['device']:
                        self.blobs.clear(db,board)
                        db.execute("UPDATE team_rooms SET state='invited',stage='',pending='' WHERE board=?",(board,))
                        self.store.notify()
            raise
        if action=='accept':
            self.status_for(board,client,client.call('status',project=info['project']))
        elif action=='reject':
            if info['state']=='confirming':
                status=client.call('status',project=info['project'])
                if status['member']:
                    require(status['member']==info['pending'],'Участник изменился.')
                    client.call('revoke',project=info['project'],device=info['pending'])
                    self.deactivate(board)
                    return {'ok':True}
            with self.store.db() as db:
                self.blobs.clear(db,board)
                self.cloudflare.mark_revoked(db,info)
                db.execute("UPDATE team_rooms SET state='inviting',invite=NULL,pending='',stage='' WHERE board=?",(board,))
            if info['server'].startswith(cloudflare_link.SCHEME):
                self.cloudflare.forget(info['server'])
                self.cloudflare.flush_revocations()
        else:self.deactivate(board)
        self.store.notify()
        return {'ok':True}

    def initial(self,db,info):
        board=info['board']
        fast=local(db,'blobs:'+board,False)
        large=fast or info['server'].startswith(cloudflare_link.SCHEME)
        limit=transport.MAX_SNAPSHOT if large else transport.MAX_EVENT
        error=blob_transfer.LIMIT if large else 'Проект больше 64 МиБ. Выберите меньше версий.'
        snap=public_snapshot(snapshot(db,self.team.root,board),info['share_notes'],True)
        history=[]
        for v in projects.versions(db,board):
            if info['share_history'] or v['kind']=='anchor':
                version=projects.version(db,board,v['id'])
                history.append(dict(v,snapshot=public_snapshot(version,info['share_notes'],True)))
        recent=feed(db,board)
        older=[]
        size=0
        if recent:
            for _,_,raw in pin_rows(db,board,recent[0]['seq']):
                size+=len(raw)
                require(size<=limit,error)
                older.append(json.loads(raw))
        payload=dict(kind='snapshot',snapshot=snap,history=history,feed=older+recent,
                     name=local(db,'profile',{}).get('name','Этот Mac'),notes=bool(info['share_notes']),
                     rules=local(db,'rules:'+board,{}),ballots=self.team.initial_ballots(db,info,snap['package']))
        require(len(packed(payload))<=limit,error)
        return payload

    def deactivate(self,board,*,expected_invite=None):
        with self.store.db() as db:
            info=room(db,board)
            if not info or info['state'] not in LIVE:return
            if expected_invite is not None and info['invite']!=expected_invite:return
            state='denied' if info['state']=='pending' else 'revoked'
            self.cloudflare.mark_revoked(db,info)
            db.execute("UPDATE team_rooms SET state=?,invite=NULL,pending='' WHERE board=?",(state,board))
            db.execute('DELETE FROM team_parts WHERE board=?',(board,))
            self.discard(board,db)
            self.blobs.clear(db,board)
            save_local(db,'remote-models:'+board,[])
            self.team.jobs.stop_board(db,board,False)
        self.release_guest(info['server'])
        self.cloudflare.flush_revocations()
        self.store.point(board)
        self.outgoing.pop(board,None)
        self.announced.discard(board)
        self.store.notify()

    def announce(self,db,board):
        if board not in self.announced:
            team_settings.advertise(self.store,db,board)
            self.announced.add(board)

    def status_for(self,board,client,r):
        with self.store.db() as db:
            if self.stopping:return False
            info=room(db,board)
            if not info or info['state'] not in LIVE:return False
            require(info['owner']==r['owner'],'Владелец проекта сменился.')
            if r['role']=='pending':
                require(info['state']=='pending','Права изменились.')
                return False
            require(info['role']==r['role'],'Права проекта изменились.')
            if r['epoch']!=info['epoch'] or info['cursor']>r['latest']:
                db.execute("UPDATE team_rooms SET state='revoked',invite=NULL,pending='' WHERE board=?",(board,))
                self.blobs.clear(db,board)
                db.execute('DELETE FROM team_parts WHERE board=?',(board,))
                self.discard(board,db)
                self.team.jobs.stop_board(db,board,False)
                self.store.notify()
                return False
            if info['role']=='owner':
                if r['member'] and info['state']=='confirming':
                    require(r['member']==info['pending'] and info['peer_role']==r['member_role'],'Подтвердите новый Mac.')
                    db.execute("""UPDATE team_rooms SET state='active',peer=?,pending='',invite=NULL,stage=''
                                  WHERE board=?""",(r['member'],board))
                    snapshot_event=self.blobs.publish(db,board) if local(db,'blobs:'+board) else self.initial(db,info)
                    self.store.queue(db,board,snapshot_event)
                    self.announce(db,board)
                    self.store.notify()
                    return True
                if info['state'] in ('inviting','invited','confirming'):
                    require(not r['member'],'Неизвестный участник.')
                    codec=transport.ZSTD if r['pending'] and r.get('pending_zstd') is True else ''
                    if (r['pending'],codec)!=(info['pending'],info['stage']):
                        db.execute('UPDATE team_rooms SET pending=?,stage=? WHERE board=?',(r['pending'],codec,board))
                        self.store.notify()
                    return False
                require(r['member']==info['peer'],'Участник изменился.')
            elif info['state']=='pending':
                require(r['member']==self.store.actor(db,board),'Этот Mac не принят в проект.')
                db.execute("""UPDATE team_rooms SET state='receiving',cursor=?,invite=NULL WHERE board=?""",
                           (r['start'],board))
                self.store.notify()
            if info['state']=='active':self.announce(db,board)
            return True

    def install(self,db,info,event):
        board=info['board']
        require(info['state']=='receiving' and info['peer']==info['owner'],'Повторная инициализация недопустима.')
        snap=event['snapshot']
        install_snapshot(db,board,snap,cloud=info['server'].startswith(cloudflare_link.SCHEME))
        for h in event.get('history',[]):
            projects.checked_snapshot(h['snapshot'])
            projects.insert_version(db,board,text(h['id'],128),text(h['title'],512),text(h['kind'],80),
                                    text(h['created'],80),h['snapshot'],h.get('author',''))
        for item in event.get('feed',[]):
            check_event(item)
            require(item['actor']==info['owner'],'Чужое сообщение в исходной копии.')
            store_event(db,board,item)
        save_local(db,'rules:'+board,self.team.rules(event.get('rules',{})))
        self.team.install_ballots(db,info,snap['package'],event.get('ballots',[]))
        db.execute("""UPDATE team_rooms SET state='active',stage='',peer_name=?,share_notes=? WHERE board=?""",
                   (text(event['name'],80),event.get('notes') is True,board))
        self.announce(db,board)

    def receive(self,db,info,packet,record=False):
        board=info['board']
        n=packet['seq']
        require(type(n) is int and n>0,'Неверный порядковый номер.')
        if n<=info['cursor']:return
        require(n==info['cursor']+1,'Пропущена операция. Нужна повторная синхронизация.')
        if record or packet['device']==info['peer']:
            cloud=info['server'].startswith(cloudflare_link.SCHEME)
            try:part=transport.unpack(self.vault.seed(db),info['peer'],info['project'],info['epoch'],packet,cloud=cloud)
            except ValueError as exc:
                if record:raise transport.RelayError('protocol') from exc
                raise
        if packet['device']==info['peer']:
            op=packet['op']
            if db.execute('INSERT OR IGNORE INTO team_seen VALUES(?,?)',(board,op)).rowcount:
                db.execute('INSERT INTO team_parts VALUES(?,?,?,?,?)',
                           (board,part['group'],part['index'],part['count'],part['data']))
                params=(board,part['group'])
                received=db.execute('SELECT count(*) FROM team_parts WHERE board=? AND group_id=?',params).fetchone()[0]
                if received==part['count']:
                    parts=db.execute('SELECT * FROM team_parts WHERE board=? AND group_id=?',params)
                    try:
                        obj=transport.combine([dict(index=i['idx'],group=i['group_id'],count=i['count'],data=i['data']) for i in parts],cloud=cloud)
                    except ValueError as exc:
                        if record:raise transport.RelayError('protocol') from exc
                        raise
                    if obj['kind']=='blob-snapshot':
                        self.blobs.accept(db,info,obj)
                        state='installing'
                    elif obj['kind']=='snapshot':
                        self.install(db,info,obj)
                        state='applied'
                    else:
                        require(info['state']=='active' and info['peer_role']!='viewer','Нет прав на изменения.')
                        state=receive_edit(self.store,db,self.team.root,board,info['peer'],obj)
                        if state is None:state=self.team.remote(db,info,obj)
                    if state is not None:
                        delivery.incoming(db,info,packet,state)
                    db.execute('DELETE FROM team_parts WHERE board=? AND group_id=?',(board,part['group']))
        else:
            require(packet['device']==self.store.actor(db,board),'Пакет от неизвестного отправителя.')
        db.execute('UPDATE team_rooms SET cursor=? WHERE board=?',(n,board))

    def replay(self,db,info,packet,record=False):
        try:
            db.execute('SAVEPOINT receive_packet')
            self.receive(db,info,packet,record)
        except (ValueError,TypeError,KeyError,AttributeError,IndexError,OverflowError,sqlite3.Error) as exc:
            db.execute('ROLLBACK TO receive_packet')
            if (isinstance(exc,transport.RelayError) or info['state']!='active' or packet.get('seq')!=info['cursor']+1
                    or isinstance(exc,sqlite3.Error) and not isinstance(exc,sqlite3.IntegrityError)):
                exc.sync_after=info['cursor']
                exc.sync_code='install' if info['state']=='receiving' else 'apply'
                raise
            # Keep the original envelope for investigation. A bad edit must not block later messages.
            self.store.debug.record('sync','pull','failed',exc=exc,seq=packet['seq'],after=info['cursor'],code='apply')
            db.execute('INSERT INTO team_rejected(board,seq,body) VALUES(?,?,?)',
                       (info['board'],packet['seq'],packed(packet)))
            delivery.incoming(db,info,packet,'blocked')
            db.execute('UPDATE team_rooms SET cursor=? WHERE board=?',(packet['seq'],info['board']))
            store_event(db,info['board'],dict(kind='rejected',actor=info['peer'],name='Атлас',
                        id=uid(),at=now(),text='Изменение не применено. Сохранены исходный пакет и локальная версия.'))
        finally:
            db.execute('RELEASE receive_packet')

    def transfer(self,board,client,action,**params):
        key=(board,action,object())
        download=params.get('download')
        next_update=time.monotonic()+PROGRESS_DELAY
        last_time=time.monotonic()
        last_size=download.offset if download else 0

        def update(size,total):
            nonlocal next_update,last_size,last_time
            if self.stopping:raise download_control.Interrupted()
            now=time.monotonic()
            if now<next_update or size==total:return
            next_update=now+PROGRESS_INTERVAL
            details=dict(direction=action,bytes=size,total=total)
            if download:
                details.update(seq=download.after+1,after=download.after,offset=download.offset,latest=download.latest)
                if getattr(client,'guest',None):
                    route=self.network.current(board) or {}
                    details.update(rx_bps=int(max(0,size-last_size)/max(.001,now-last_time)),
                                   route=route.get('route','unknown'),rtt_ms=route.get('rtt_ms'))
                    last_size,last_time=size,now
            if key not in self.progress:
                self.store.debug.record('sync',action,'progress',**details)
            with self.store.changed:
                self.progress[key]=details
                self.store.notify()

        try:
            return client.call(action,progress=update,**params)
        finally:
            with self.store.changed:
                if self.progress.pop(key,None):self.store.notify()

    def transferring(self,board):
        with self.store.changed:
            for direction in ('pull','push'):
                for (target,action,*_),details in reversed(self.progress.items()):
                    if target==board and action==direction:return details
            return None

    def deliver(self,board,client,project,done):
        changed=False
        for _ in range(32):
            if done.is_set() or self.stopping:break
            with self.store.db(False) as db:
                info=room(db,board)
                packet=db.execute('SELECT op,data FROM team_outbox WHERE board=? ORDER BY seq LIMIT 1',(board,)).fetchone()
                if packet and self.trashed(db,board):break
            if not packet or not info or info['state']!='active':break
            ack=self.transfer(board,client,'push',project=project,op=packet[0],epoch=info['epoch'],body=packet[1])
            with self.store.db() as db:
                if self.stopping:return
                if db.execute('DELETE FROM team_outbox WHERE board=? AND op=?',(board,packet[0])).rowcount:
                    delivery.accepted(db,info,packet[0],ack['seq'])
            self.store.debug.record('sync','push','done',seq=ack['seq'],total=len(packet[1]))
            changed=True
        if changed:self.store.notify()

    def install_blob(self,info,client,pending,download):
        board=info['board']
        try:
            snapshot,result=self.blobs.fetch(board,pending,download)
            if self.stopping or not self.internet.enabled:return False
            # Membership can change during a long download. Never install on a stale grant.
            if not self.status_for(board,client,client.call('status',project=info['project'])):return False
            with self.store.db() as db:
                current=room(db,board)
                if (not download_control.unchanged(info,current) or current['state']!='receiving' or self.trashed(db,board)
                        or pending!=local(db,'blob-in:'+board) or not self.internet.enabled):return False
                self.install(db,current,snapshot)
                delivery.installed(db,current)
                save_local(db,'blob-result:'+board,result)
                save_local(db,'blob-receipt:'+board,pending['hash'])
                db.execute('DELETE FROM team_local WHERE k=?',('blob-in:'+board,))
            self.blobs.discard(board)
            self.store.notify()
            return True
        except ValueError as exc:
            if not isinstance(exc,transport.RelayError):exc.sync_code='install'
            raise

    def blob_receipt(self,board,client,project):
        with self.store.db(False) as db:
            digest=local(db,'blob-receipt:'+board)
            if not digest:return
            result=local(db,'blob-result:'+board)
            notice=dict(kind='blob-applied',hash=digest,route=result['route'],resumed=result['resumed'])
            info=room(db,board)
            if not info or info['state']!='active':return
            body=transport.pack_presence(self.vault.seed(db),info['peer'],project,info['epoch'],notice)
        client.call('presence',project=project,epoch=info['epoch'],body=body)

    def pull(self,board,client,project):
        while not self.stopping:
            with self.store.db(False) as db:
                info=room(db,board)
                if not info or info['state'] not in ('active','receiving') or self.trashed(db,board):return
                pending=info['state']=='receiving' and local(db,'blob-in:'+board)
                download=pull_cache.Download(self.store,db,info)
            if pending:
                with self.downloads.watch(info,download):
                    if not self.install_blob(info,client,pending,download):return
                self.blob_receipt(board,client,project)
                continue
            try:
                with self.downloads.watch(info,download):
                    response=self.transfer(board,client,'pull',project=project,after=info['cursor'],download=download)
                if not response['events']:
                    if response['latest']!=info['cursor']:raise transport.RelayError('protocol')
                    return
                with self.store.db() as db:
                    current=room(db,board)
                    if self.stopping or not download_control.unchanged(info,current) or self.trashed(db,board):
                        raise download_control.Interrupted()
                    for packet in response['events']:
                        self.replay(db,room(db,board),packet,bool(download.key))
                        if info['state']=='receiving' and local(db,'blob-in:'+board):
                            pending=True
                            break
                    if download.key:self.discard(board,db)
            except download_control.Interrupted:
                download.checkpoint()
                raise
            except transport.RelayError as exc:
                if exc.code in TRANSIENT:download.checkpoint()
                exc.sync_after,exc.sync_offset,exc.sync_total=download.after,download.offset,download.total
                if download.offset and exc.code in ('conflict','invalid_request','protocol','too_large'):
                    download.reset()
                raise
            self.store.notify()
            if pending:continue
            self.store.debug.record('sync','pull','done',after=info['cursor'],seq=response['events'][-1]['seq'],
                                    latest=response['latest'],offset=download.offset,total=download.total)
            if response['events'][-1]['seq']>=response['latest']:return

    def sending(self,board,client,current,seed,done,failures):
        project=current['project']
        updated=0
        report_at=0 if current['server'].startswith('iroh://') else None
        delivery_at=0 if getattr(client,'delivery_reports',False) else None
        sent=None
        try:
            with client.sending():
                while not done.is_set() and not self.stopping:
                    with self.store.changed:
                        wake_at=min((t for t in (report_at,delivery_at) if t is not None),default=None)
                        self.store.changed.wait_for(lambda:done.is_set() or self.stopping or
                            self.store.serial!=updated or board in self.outgoing,
                            timeout=None if wake_at is None else max(0,wake_at-time.monotonic()))
                        if done.is_set() or self.stopping:return
                        serial=self.store.serial
                        cursor=self.outgoing.pop(board,None)
                    changed=serial!=updated
                    if changed:
                        self.deliver(board,client,project,done)
                        updated=serial
                    if delivery_at is not None and (changed or time.monotonic()>=delivery_at) and not done.is_set():
                        due=time.monotonic()>=delivery_at
                        report=self.reports.send(current,client,seed,None if due else sent)
                        if report or due:
                            sent=report
                            delivery_at=time.monotonic()+delivery.PERIOD
                    if cursor and time.monotonic()-cursor[0]<2 and not done.is_set():
                        body=transport.pack_presence(seed,current['peer'],project,current['epoch'],cursor[1])
                        client.call('presence',project=project,epoch=current['epoch'],body=body)
                    if report_at is not None and time.monotonic()>=report_at:
                        if current['state']!='active':
                            with self.store.db(False) as db:current=room(db,board)
                        if current and current['state'] in ('active','receiving') and not download_control.paused(current):
                            try:self.network.send(current,client,seed)
                            except transport.RelayError:pass
                        report_at=time.monotonic()+peer_network.PERIOD
        except download_control.Interrupted:
            return
        except (ValueError,TypeError,KeyError,AttributeError,sqlite3.Error,OSError,IndexError) as error:
            error.sync_action='push'
            failures.append(error)

    def connected(self,board,client,project):
        if self.stopping:return
        # Subscribe before pulling, so no change can fall into the gap.
        with client.stream(project) as stream:
            self.network.connected(board,client)
            self.blobs.serve(board)
            self.blob_receipt(board,client,project)
            with self.store.db(False) as db:
                current=room(db,board)
                if not current or current['state'] not in LIVE or download_control.paused(current):return
                seed=self.vault.seed(db)
            if current['state']=='active':
                self.pull(board,client,project)
            if self.stopping:return
            done,failures=threading.Event(),[]
            sender=threading.Thread(target=self.sending,args=(board,client,current,seed,done,failures),
                                    name='atlas-send',daemon=True)
            sender.start()
            try:
                if current['state']=='receiving':
                    self.network.pull(current,client,seed,stream,self.pull)
                if self.stopping:return
                self.set_status(board,'online','')
                self.listen(board,client,current,seed,stream,failures)
            finally:
                done.set()
                with self.store.changed:self.store.changed.notify_all()
                sender.join()
                failures.clear()

    def listen(self,board,client,current,seed,stream,failures):
        project=current['project']
        next_check=time.monotonic()+12
        pulse=time.monotonic()+delivery.PERIOD
        revision=None
        while not self.stopping:
            self.reports.expire(board)
            if getattr(client,'delivery_reports',False) and time.monotonic()>=pulse:
                # The sender's HTTP session may still be uploading a single slow record.
                if (self.transferring(board) or {}).get('direction')=='push':
                    self.reports.send(current,client,seed)
                pulse=time.monotonic()+delivery.PERIOD
            if revision!=self.store.serial:
                revision=self.store.serial
                with self.store.db(False) as db:
                    if self.trashed(db,board):return
                    if current['state']=='receiving':
                        refreshed=room(db,board)
                        if not refreshed or refreshed['state'] not in LIVE or download_control.paused(refreshed):return
                        current=refreshed
            if failures:raise failures[0]
            try:notification=json.loads(stream.recv(timeout=.6))
            except TimeoutError:notification={}
            if self.stopping:return
            kind=notification.get('type')
            if kind=='presence':
                if notification.get('device')==current['peer']:
                    try:obj=transport.unpack_presence(seed,current['peer'],project,current['epoch'],notification['body'])
                    except transport.ExpiredPresence:continue
                    if obj.get('kind')==peer_network.KIND:
                        self.network.receive(current,obj)
                    elif obj.get('kind')==delivery.KIND:
                        self.reports.receive(current,obj)
                    elif obj.get('kind')=='blob-confirmed':
                        with self.store.db() as db:
                            if obj.get('hash') and local(db,'blob-receipt:'+board)==obj['hash']:
                                db.execute('DELETE FROM team_local WHERE k=?',('blob-receipt:'+board,))
                    elif obj.get('kind')=='blob-applied':
                        with self.store.db() as db:received=self.blobs.receipt(db,board,obj)
                        if received:
                            self.blobs.discard(board)
                            self.store.notify()
                            reply=transport.pack_presence(seed,current['peer'],project,current['epoch'],
                                                          dict(kind='blob-confirmed',hash=obj['hash']))
                            client.call('presence',project=project,epoch=current['epoch'],body=reply)
                    elif 'kind' not in obj:self.store.point(board,obj)
            elif kind=='event':
                with self.store.db() as db:
                    if self.stopping:return
                    info=room(db,board)
                    if not info or info['state'] not in ('active','receiving') or download_control.paused(info):return
                    if info['state']=='receiving' and local(db,'blobs:'+board):
                        next_check=0
                    elif notification.get('seq')==info['cursor']+1:
                        self.replay(db,info,notification)
                        self.store.notify()
                    elif notification.get('seq',0)>info['cursor']+1:next_check=0
            if kind=='changed' or next_check<=time.monotonic():
                if not self.status_for(board,client,client.call('status',project=project)):return
                self.blobs.serve(board)
                self.network.pull(current,client,seed,stream,self.pull)
                if current['role']!='owner' and next_check<=time.monotonic():
                    self.blob_receipt(board,client,project)
                next_check=time.monotonic()+12

    def connection(self,board):
        return self.status.get(board,('waiting','',''))

    def set_status(self,board,mode,message,issue=''):
        value=(mode,message,issue)
        with self.store.changed:
            if issue not in TRANSIENT:self.retries.discard(board)
            if self.connection(board)!=value:
                self.status[board]=value
                self.store.notify()

    def failed(self,board,info,exc,previous,attempt):
        action=getattr(exc,'sync_action','pull')
        issue=getattr(exc,'code','')
        mode='offline' if issue else 'error'
        message=str(exc) if isinstance(exc,ValueError) else 'Не удалось применить изменение. Копия сохранена.'
        # A long-lived stream can fail many committed packets after its initial status.
        after=getattr(exc,'sync_after',info['cursor'] if info else None)
        code=issue or getattr(exc,'sync_code',None)
        failure=(action,after,code,type(exc))
        attempt=attempt+1 if previous==failure else 1
        state='retry' if issue in TRANSIENT else 'failed'
        if (info and info['state'] in ('receiving','active') and attempt>=MAX_REPEAT_FAILURES
                and code in ('protocol','too_large','invalid_request','install','apply')):
            mode='error'
            state=issue='paused'
            message=('Не удалось установить общую копию.' if code=='install'
                     else 'Не удалось проверить пакет.' if code=='protocol' else message)
        self.store.debug.record('sync',action,state,exc=exc,after=after,attempt=attempt,code=code,
                                seq=after+1 if action=='pull' and after is not None else None,
                                offset=getattr(exc,'sync_offset',None),total=getattr(exc,'sync_total',None))
        self.set_status(board,mode,message,issue)
        return failure,attempt

    def check_paused(self,board,info):
        # A corrupt record must never stop membership checks or trigger a new transfer.
        try:
            client=self.client(info['server'])
            self.status_for(board,client,client.call('status',project=info['project']))
            if download_control.paused(info) and getattr(client,'delivery_reports',False):
                with self.store.db(False) as db:seed=self.vault.seed(db)
                self.reports.send(info,client,seed)
        except (ValueError,OSError,sqlite3.Error) as exc:
            self.store.debug.record('sync','status','failed',exc=exc,after=info['cursor'])
            if isinstance(exc,transport.RelayError) and exc.status in (401,403):
                self.deactivate(board)

    def worker(self,board):
        wait=.2
        check_at=0
        failures=0
        previous,attempt=None,0
        client=cursor=None
        while not self.stopping:
            info=None
            try:
                with self.store.db(False) as db:
                    info=room(db,board)
                    if not info or info['state'] not in LIVE:return
                    paused=self.trashed(db,board)
                if paused:
                    self.blobs.stop(board)
                    self.announced.discard(board)
                    self.set_status(board,'waiting','')
                    with self.store.changed:
                        rev=self.store.serial
                        self.store.changed.wait_for(lambda:self.stopping or self.store.serial!=rev,12)
                    continue
                if info['server'].startswith(cloudflare_link.SCHEME) and not self.cloudflare.enabled:
                    self.set_status(board,'offline',cloudflare_link.DISABLED,'disabled')
                    with self.store.changed:
                        self.store.changed.wait_for(lambda:self.stopping or self.cloudflare.enabled,12)
                    continue
                if info['server'].startswith('iroh://') and not self.internet.enabled:
                    self.set_status(board,'offline','Пробный обмен через интернет выключен на этом Mac.','disabled')
                    with self.store.changed:
                        self.store.changed.wait_for(lambda:self.stopping or self.internet.enabled,12)
                    continue
                if info['state']=='inviting':
                    if self.stopped.wait(.5):return
                    continue
                if download_control.paused(info):
                    self.set_status(board,'waiting','')
                    if time.monotonic()>=check_at:
                        self.check_paused(board,info)
                        check_at=time.monotonic()+PAUSED_STATUS_INTERVAL
                    with self.store.changed:
                        self.store.changed.wait(min(1,PAUSED_STATUS_INTERVAL))
                    continue
                check_at=0
                with self.store.changed:
                    manual=board in self.retries
                    self.retries.discard(board)
                    suspended=self.connection(board)[2]=='paused' and not manual
                    if suspended:
                        changed=self.store.changed.wait_for(lambda:self.stopping or
                            self.connection(board)[2]!='paused' or board in self.retries,PAUSED_STATUS_INTERVAL)
                if suspended:
                    if not changed:self.check_paused(board,info)
                    continue
                if manual:previous,attempt=None,0
                # A successful status request alone does not mean that pull or the stream works.
                if manual or cursor!=info['cursor']:
                    failures=0
                    wait=.2
                cursor=info['cursor']
                # A status timeout precedes any download. Don't wait for a second full timeout.
                status_timeout=previous and previous[0]=='status' and previous[2]=='timeout'
                if client and client.guest and (manual or failures>=2 or status_timeout):
                    if self.internet.renew(info['server'],client.guest,manual):
                        failures=0
                client=self.client(info['server'])
                project=info['project']
                ready=self.status_for(board,client,client.call('status',project=project))
                if not ready:
                    failures=0
                    previous,attempt=None,0
                    wait=.2
                    self.set_status(board,'waiting','')
                    if self.stopped.wait(.75):return
                    continue
                try:self.connected(board,client,project)
                finally:
                    self.network.clear(board)
                    self.reports.clear(board)
                previous,attempt=None,0
            except download_control.Interrupted:
                previous,attempt,failures,wait=None,0,0,.2
                continue
            except (ValueError,TypeError,KeyError,AttributeError,sqlite3.Error,OSError,IndexError,OverflowError) as exc:
                if self.stopping:return
                if isinstance(exc,transport.RelayError) and exc.status in (401,403) and info and info['state']!='confirming':
                    self.store.debug.record('sync',getattr(exc,'sync_action','pull'),'failed',exc=exc,after=info['cursor'])
                    self.deactivate(board,expected_invite=info['invite'] if info['state']=='pending' else None)
                    if info['state']=='pending':continue
                    return
                failures=failures+1 if getattr(exc,'code','') in TRANSIENT else 0
                previous,attempt=self.failed(board,info,exc,previous,attempt)
            with self.store.changed:
                self.store.changed.wait_for(lambda:self.stopping or board in self.retries,wait)
            wait=min(10,wait*1.7)
