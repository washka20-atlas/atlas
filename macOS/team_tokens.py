"""Short-lived explicit grants to one external tool, one board and one immutable selection."""
import hashlib
import json
import re
import secrets
import sys
from pathlib import Path

import variants
from team_changes import action_anchor
from team_store import by_event, local, may_edit, now, require, text, uid
from team_jobs import FINAL, context_for, get_job


def token_id(raw):
    return hashlib.sha256(raw.encode()).hexdigest()


def issue(jobs,db,action,board,args):
    may_edit(db,board)
    if action=='tool_revoke':
        current=get_job(db,board,text(args['id'],32))
        require(current['task']=='tool' and current['actor']==jobs.store.actor(db,board),'Только владелец задания.')
        db.execute('DELETE FROM team_keys WHERE board=? AND job=?',(board,current['id']))
        if current['state'] not in FINAL:jobs.cancel(db,current)
        return {'ok':True}
    kind=args.get('channel')
    require(kind in ('cli','mcp') and local(db,'repo:'+board,{}).get(kind) is True,
            'Сначала разрешите этот инструмент в настройках проекта.')
    anchor=action_anchor(db,jobs.team.root,board,args.get('anchor'))
    duration=args.get('minutes',30)
    require(type(duration) is int and 1<=duration<=1440,'Укажите срок от 1 минуты до суток.')
    title=text(args['text'],2000)
    thread=text(args.get('thread') or '',64,True)
    require(not thread or jobs.team.enabled('discussions'),'Обсуждения выключены на этом Mac.')
    if thread:require(by_event(db,board,thread)['kind']=='message','Неверное обсуждение.')
    context=context_for(db,jobs.team.root,board,thread,anchor,discussions=jobs.team.enabled('discussions'))
    label=kind.upper()
    token=secrets.token_hex(32)
    raw=uid()
    access=kind+(':variant' if args.get('propose') is True else '')
    expires=now()+duration*60000
    event=jobs.store.event(db,board,'ask',task='tool',mode='single',text=title,
                           targets=[],context=context,anchor=anchor,thread=thread,job=raw,label=label)
    actor=event['actor']
    db.execute("""INSERT INTO team_jobs(board,id,request,actor,executor,model,label,task,phase,screen,
               title,state,step,updated,expires) VALUES(?,?,?,?,?,?,?,'tool','initial',?,?,'queued',?,?,?)""",
               (board,raw,event['id'],actor,actor,kind,label,anchor.get('id',''),title,'Ожидает подключения',now(),expires))
    db.execute('INSERT INTO team_keys VALUES(?,?,?,?,?)',(token_id(token),board,raw,expires,access))
    if getattr(sys,'frozen',False):
        launcher=[sys.executable,'tools']
    else:
        launcher=[sys.executable,'-I',str(Path(__file__).resolve().parents[1]/'team_tools.py')]
    return {'token':token,'id':raw,'expires':expires,'launcher':launcher}


def handle(team,header,params):
    from team_executor import variant
    match=re.fullmatch(r'Bearer ([a-f0-9]{64})',header)
    require(match,'Нужен токен задания.')
    action=params.get('action')
    fields={'context':set(),'claim':set(),'progress':{'text'},'complete':{'text'},'cancel':{'text'},
            'propose':{'html','screen_id','expected_sha256'}}
    require(action in fields and params.keys()==fields[action]|{'action'},'Неверные поля команды.')
    with team.store.db() as db:
        item=db.execute('SELECT * FROM team_keys WHERE hash=?',(token_id(match.group(1)),)).fetchone()
        require(item and item['expires']>now(),'Доступ к заданию закрыт или истёк.')
        board=item['board']
        may_edit(db,board)
        require(local(db,'repo:'+board,{}).get(item['access'].split(':')[0]) is True,'Инструмент отключён.')
        job=get_job(db,board,item['job'])
        require(job['state'] not in FINAL and job['executor']==team.store.actor(db,board),'Задание недоступно.')
        request=by_event(db,board,job['request'])
        result={'ok':True}
        if action=='context':
            context=request['context']
            if not team.enabled('discussions'):context={**context,'comments':[],'messages':[]}
            return dict(id=job['id'],task=request['text'],expires=item['expires'],anchor=request['anchor'],
                        can_propose=item['access'].endswith(':variant'),**context)
        if action=='claim':
            require(job['state']=='queued','Задание уже занято.')
            team.jobs.status(db,job,'running','Исполнитель начал работу')
        elif action=='propose':
            require(item['access'].endswith(':variant') and job['state']=='running','Нет доступа к созданию варианта.')
            require(not job['output'],'Вариант уже предложен.')
            screen=text(params['screen_id'],160)
            source=next((s for s in request['context']['screens'] if s['id']==screen),None)
            require(source and source['sha256']==params['expected_sha256'],'Экран вне разрешённой версии.')
            body=params['html']
            require(isinstance(body,str) and body.strip() and len(body.encode())<=8<<20,'Нужен HTML до 8 МиБ.')
            result=variant(team,db,board,request,source,body,job)
            team.jobs.status(db,job,'running','Вариант на проверке',json.dumps(result))
        else:
            require(action=='cancel' or job['state']=='running','Сначала возьмите задание.')
            state={'cancel':'cancelled','progress':'running','complete':'completed'}[action]
            note=text(params['text'],4000)
            team.jobs.status(db,job,state,note)
            if state in FINAL:
                db.execute('DELETE FROM team_keys WHERE board=? AND job=?',(board,job['id']))
                if state=='completed':
                    team.store.event(db,board,'answer',text=note,job=job['id'],model=job['model'],
                                     request=job['request'],thread=request['thread'],anchor=request['anchor'],label=job['label'])
    team.store.notify()
    return result
