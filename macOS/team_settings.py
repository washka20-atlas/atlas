"""Local preferences. No model credentials or folder names are sent to a peer."""
import re
import os
import threading
from pathlib import Path
from urllib.parse import urlsplit

import direct
import providers
import sandbox_changes
from team_store import (PREFIX, SETTINGS, board_id, by_event, digest, local, may_edit, require, room,
                        save_local, text, uid)

DEFAULT_PROFILE = dict(name='Этот Mac', show_cursor=True, hide_notifications=True,
                       quiet_start='',quiet_end='',reduce='system',labels='auto',
                       comment_style='atlas',comment_position='bottom',show_resolved=True)
LIMITS = dict(initiator='self',reply='ask', variant='ask', external='ask', read='ask', write='ask',
              daily_runs=20, api_limit=0, expiry=60, attachments=False, neighbors=False)
ACTIONS={'settings','profile','permission','model_check','model_probe','claude_login','model_save','model_remove',
         'rules','repo_save','auto'}


def profile(db):
    return {**DEFAULT_PROFILE,**local(db,'profile',{})}


def integer(value,minimum,maximum):
    require(type(value) is int and minimum<=value<=maximum,
            f'Укажите целое число от {minimum} до {maximum}.')
    return value


def policy(db,board,model):
    return {**LIMITS,**local(db,'permit:'+board,{}).get(model,{})}


def capabilities(rules):
    return ([k for k in ('reply','variant','read','write') if rules.get(k,'deny')!='deny'] +
            [k for k in ('neighbors','attachments') if rules.get(k)])


def public_models(db,board):
    models=local(db,'models',{})
    grants=local(db,'permit:'+board,{})
    return [{'id':m,'name':config['name'],'model':config['model'],'actions':capabilities(rules)}
            for m,config in models.items() if (rules:=grants.get(m)) and rules.get('initiator')=='team' and rules.get('reply')!='deny']


def challenge(store,info):
    return digest([store.inplace_nonce,info['board'],info['peer'],info['epoch']])[:32]


def supports_inplace(store,db,board):
    info=room(db,board)
    if not info:
        return not board.startswith(PREFIX) and board!='board:atlas-desktop-workspace'
    return bool(info['state']=='active' and info['role']!='viewer' and info['peer_role']!='viewer'
                and local(db,'inplace:'+board,{}).get('echo')==challenge(store,info))


def require_inplace(store,db,board):
    require(supports_inplace(store,db,board),
            'Для изменения на месте обновите Атлас на обоих Mac и дождитесь подключения.')


def advertise(store,db,board):
    info=room(db,board)
    if info and info['state']=='active' and info['role']!='viewer' and info['peer_role']!='viewer':
        peer=local(db,'inplace:'+board,{})
        models=public_models(db,board) if getattr(store,'assistants',True) else []
        store.queue(db,board,dict(kind='models',name=profile(db)['name'],models=models,
                                  inplace=True,challenge=challenge(store,info),echo=peer.get('challenge','')))


def accept_capabilities(store,db,board,event):
    # The peer must explicitly echo this launch's challenge. Old stored models are insufficient.
    key='inplace:'+board
    previous=local(db,key,{})
    token=event.get('challenge')
    if event.get('inplace') is not True or not isinstance(token,str) or not re.fullmatch('[a-f0-9]{32}',token):
        save_local(db,key,{})
        return
    echo=event.get('echo')
    save_local(db,key,dict(challenge=token,echo=echo if echo==challenge(store,room(db,board)) else ''))
    if token!=previous.get('challenge'):
        advertise(store,db,board)


def revoke_grants(store,db,identifier):
    for (key,) in db.execute("SELECT k FROM team_local WHERE k LIKE 'permit:%'").fetchall():
        allowed=local(db,key,{})
        if identifier in allowed:
            del allowed[identifier]
            save_local(db,key,allowed)
            advertise(store,db,key[len('permit:'):])


def validate_rules(data):
    rules={k:data.get(k,base) for k,base in SETTINGS.items()}
    require(all(v in ('owner','both','any') for v in rules.values()),'Неверное правило согласования.')
    return rules


def invalidate_votes(db,board,screen=None):
    if screen:
        for part in ('accepted','approved','votes:accept','votes:develop'):
            save_local(db,('votes:'+board+':'+part[6:] if part.startswith('votes:') else part+':'+board)+':'+screen,{})
        return
    for part in ('accepted','approved','votes:accept','votes:develop'):
        prefix=('votes:'+board+':'+part[6:] if part.startswith('votes:') else part+':'+board)+':'
        db.execute('DELETE FROM team_local WHERE substr(k,1,length(?))=?',(prefix,prefix))


def update_profile(db,args):
    config=profile(db)
    if 'name' in args:config['name']=text(args['name'],80)
    for k in ('show_cursor','hide_notifications','show_resolved'):
        if k in args:
            require(type(args[k]) is bool,'Выберите значение переключателя.')
            config[k]=args[k]
    for k in ('quiet_start','quiet_end'):
        if k in args:
            require(args[k]=='' or re.fullmatch(r'(?:[01]\d|2[0-3]):[0-5]\d',args[k]),'Проверьте время.')
            config[k]=args[k]
    for k,values in [('language',('system','ru','en')),('reduce',('system','always','never')),('labels',('auto','all','selected')),
                     ('comment_style',('atlas','warm')),('comment_position',('top','edge','bottom'))]:
        if k in args:
            require(args[k] in values,'Проверьте настройки интерфейса.')
            config[k]=args[k]
    save_local(db,'profile',config)


def model_action(team,action,args,stop=None):
    store=team.store
    source=args.get('config')
    require(isinstance(source,dict),'Нужно подключение.')
    config=providers.validate({key:source[key] for key in ('name','kind','model','url','timeout','path') if key in source})
    config['name']=text(config.get('name') or providers.KINDS[config['kind']],80)
    config['id']=source.get('id') or uid()
    identifier=config['id']
    with store.db(False) as db:
        prev=local(db,'models',{}).get(identifier)
        require(not source.get('id') or prev,'Подключение не найдено.')
    secret=text(args.get('secret',''),8192,True)
    same=prev and all(prev.get(k)==config.get(k) for k in ('kind','url','path'))
    if same and not secret and prev.get('encrypted'):
        secret=store.vault.open(prev['encrypted'])
    if action=='model_check':return providers.check(config,secret,stop)
    require(config.get('model'),'Укажите модель.')
    if config['kind'] in ('openai','anthropic') and urlsplit(config['url']).hostname not in ('127.0.0.1','::1','localhost'):
        require(secret,'Введите ключ для этого адреса.')
    if action=='model_probe':
        require(args.get('confirm') is True,'Подтвердите отправку тестового запроса.')
        # This local check never includes a board, chat history or the assistant's reply.
        config['timeout']=min(config['timeout'],45)
        providers.ask(config,secret,'Reply with OK only.',stop or threading.Event(),lambda _:None)
        return {'ok':True}
    if secret:config['encrypted']=store.vault.seal(secret)
    with store.db() as db:
        models=local(db,'models',{})
        require(models.get(identifier)==prev,'Подключение изменилось в другом окне.')
        models[identifier]=config
        save_local(db,'models',models)
        if prev and prev!=config:
            team.jobs.access_changed(db,model=identifier)
            if not same or prev['model']!=config['model']:revoke_grants(store,db,identifier)
    store.notify()
    return {'ok':True,'id':identifier}


def permission_version(board,info,config,grant):
    participants=[info[k] for k in ('role','state','owner','peer','peer_role')] if info else []
    return digest([board,participants,config,grant])


def change_permissions(store,db,board,args):
    model=text(args['model'],64)
    config=local(db,'models',{}).get(model)
    require(config,'Подключение удалено.')
    if 'expected' in args:
        version=permission_version(board,room(db,board),config,policy(db,board,model))
        require(args['expected']==version,'Права изменились в другом окне. Откройте настройки заново и проверьте их.')
    current=local(db,'permit:'+board,{})
    raw={**LIMITS,**args['policy']}
    require(raw['initiator'] in ('team','self'),'Выберите инициатора.')
    allowed={'initiator':raw['initiator']}
    for k in ('reply','variant','external','read','write'):
        require(raw[k] in ('deny','ask','allow'),'Проверьте разрешения.')
        allowed[k]=raw[k]
    for k in ('neighbors','attachments'):
        require(type(raw[k]) is bool,'Проверьте параметры контекста.')
        allowed[k]=raw[k]
    allowed.update(daily_runs=integer(raw['daily_runs'],1,500),expiry=integer(raw['expiry'],1,1440),
                   api_limit=integer(raw['api_limit'],0,1000000000))
    current[model]=allowed
    save_local(db,'permit:'+board,current)
    advertise(store,db,board)


def repository(db,board,args):
    root=text(args.get('root',''),4096,True)
    paths=args.get('paths',[])
    require(isinstance(paths,list) and len(paths)<=12 and all(isinstance(p,str) for p in paths),
            'Выберите до 12 файлов.')
    if root:
        path=Path(root).expanduser()
        require(path.is_absolute() and path.is_dir() and not path.is_symlink(),
                'Нужна существующая папка проекта на этом Mac.')
        root=str(path.resolve())
        require(root not in ('/',str(Path.home())),'Выберите отдельную папку проекта.')
        if paths:sandbox_changes.context(root,paths)
    else:require(not paths,'Сначала укажите папку проекта.')
    save_local(db,'repo:'+board,dict(root=root,paths=paths,mcp=args.get('mcp') is True,cli=args.get('cli') is True))


def remote_models(db,board):
    return local(db,'remote-models:'+board,[])


def settings(team,db,board,thread):
    info=team.room_info(db,board)
    models=local(db,'models',{}) if team.enabled('assistants') else {}
    permissions={m:policy(db,board,m) for m in models}
    servers=[dict(url=r['url'],owner=bool(r['owner']),internet=r['url'].startswith('iroh://'),
                  cloudflare=r['url'].startswith('atlas-cf://'),
                  direct=bool(r['pin']) and not r['url'].startswith(('iroh://','atlas-cf://'))) for r in
             db.execute('SELECT url,owner,pin FROM team_servers')]
    return dict(profile=profile(db),servers=servers,room=info,projects=team.projects(db),
                internet=team.sync.internet.settings(),
                cloudflare=team.sync.cloudflare.settings(),
                direct={**local(db,'direct',{}),'running':team.sync.direct is not None,'addresses':
                        [] if not team.enabled('team') else ['127.0.0.1'] if os.environ.get('ATLAS_TESTING')=='1' else direct.addresses()},
                models=[{**{k:v for k,v in m.items() if k!='encrypted'},'has_secret':bool(m.get('encrypted'))}
                        for m in models.values()],permissions=permissions,
                permissionVersions={m:permission_version(board,info,c,permissions[m]) for m,c in models.items()},
                repo=local(db,'repo:'+board,{'root':'','paths':[],'mcp':False,'cli':False}),
                rules=local(db,'rules:'+board,SETTINGS),
                auto=local(db,'auto:'+board+':'+thread,dict(enabled=False,mode='single',models=[],delay=10,limit=3)),
                remoteModels=remote_models(db,board) if team.enabled('team') and team.store.assistants else [])


def handle(team,action,args,stop=None):
    store=team.store
    if action=='claude_login':
        cfg=args.get('config')
        require(isinstance(cfg,dict) and cfg.get('kind')=='claude','Неизвестный тип подключения.')
        return {'loggedIn':providers.claude_login({'kind':'claude','path':cfg.get('path','')},stop)}
    if action in ('model_save','model_check','model_probe'):
        return model_action(team,action,args,stop)
    with store.db(action!='settings') as db:
        if action=='settings':return settings(team,db,args.get('board',''),args.get('thread') or '')
        if action=='profile':update_profile(db,args)
        elif action=='model_remove':
            mid=text(args.get('model'),64)
            models=local(db,'models',{})
            require(mid in models,'Модель не найдена.')
            team.jobs.access_changed(db,model=mid)
            del models[mid]
            save_local(db,'models',models)
            revoke_grants(store,db,mid)
        else:
            board=board_id(args)
            info=may_edit(db,board)
            if action=='permission':
                previous=policy(db,board,args['model'])
                change_permissions(store,db,board,args)
                if previous!=policy(db,board,args['model']):team.jobs.access_changed(db,board,args['model'])
            if action=='repo_save':
                previous=local(db,'repo:'+board,{})
                repository(db,board,args)
                current=local(db,'repo:'+board,{})
                if any(previous.get(k)!=current.get(k) for k in ('root','paths')):
                    team.jobs.access_changed(db,board,code=True)
                for channel in ('cli','mcp'):
                    if previous.get(channel) and not current.get(channel):
                        for row in db.execute("""SELECT j.* FROM team_jobs j JOIN team_keys k
                                ON j.board=k.board AND j.id=k.job WHERE j.board=? AND j.model=?""",(board,channel)).fetchall():
                            team.jobs.cancel(db,dict(row))
                            db.execute('DELETE FROM team_keys WHERE board=? AND job=?',(board,row['id']))
            if action=='rules':
                require(not info or info['role']=='owner','Правила меняет владелец.')
                new=validate_rules(args)
                require(info or 'both' not in new.values(),'Сначала пригласите коллегу.')
                current=local(db,'rules:'+board,SETTINGS)
                if new!=current:
                    invalidate_votes(db,board)
                    save_local(db,'rules:'+board,new)
                    team.store.event(db,board,'rules',rules=new,text='Обновлены правила проекта.')
            if action=='auto':
                thread=text(args.get('thread'),64)
                item=by_event(db,board,thread)
                require(item['kind']=='message','Нужно выбрать обсуждение.')
                cfg=dict(enabled=args['enabled'] is True,language='en' if args.get('language')=='en' else 'ru',
                         mode=args.get('mode','single'),models=args.get('models',[]),
                         delay=integer(args.get('delay',10),5,300),limit=integer(args.get('limit',3),1,10))
                if cfg['enabled']:
                    team.jobs.validate_models(db,board,cfg['mode'],cfg['models'])
                save_local(db,'auto:'+board+':'+thread,cfg)
                db.execute('DELETE FROM team_auto WHERE board=? AND thread=?',(board,thread))
                store.event(db,board,'auto',thread=thread,enabled=cfg['enabled'],
                            text='Автоучастие включено' if cfg['enabled'] else 'Автоучастие выключено')
    store.notify()
    return {'ok':True}
