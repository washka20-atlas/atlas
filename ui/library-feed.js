'use strict';

/** The library reads the overview only. A project opens after a conversation or an explicit action. */
window.createAtlasFeed=function(root,ui){
  const {button,icon,open,home}=ui;
  const nav=window.atlasScope;
  const toolbar=el('div','feed-tools'),body=el('div','feed-rows');
  const tasks=el('section');tasks.id='atlasTasks';tasks.hidden=true;
  let queue;
  let page='',scope='',box,projects=[],taskVisible=false;
  const title=entry=>rawNode('strong','',entry.title);
  const projectOf=id=>projects.find(p=>p.board===id);
  function recipients(){
    const choices=box.projects.filter(nav.available);
    const known=new Set(box.projects.map(p=>p.board));
    const used=new Set([scope,...box.activity.map(e=>e.board),...box.jobs.map(e=>e.board)]);
    for(const entry of ui.boards(used)){
      if(!known.has(entry.board)&&!entry.board.startsWith('shared-'))choices.push(entry);
    }
    return choices;
  }
  function conversation(entry,heading,detail,unread){
    const row=button('',()=>open('event',entry),'hub-line conversation-row');
    const card=projectOf(entry.board),copy=el('span','hub-copy');
    const label=card?nav.label(card):entry.source;
    const mark=rawNode('span','hub-letter',Array.from(card?.title||entry.source||'·')[0]);
    mark.style.setProperty('--tone',ui.tone(entry.board));
    mark.setAttribute('aria-hidden','true');
    const top=el('span','feed-meta');
    top.append(rawNode('span','',label));
    if(unread)top.append(el('span','feed-unread','Новое сообщение'));
    copy.append(top,heading);
    if(detail)copy.append(detail);
    const end=el('span','feed-end');
    if(entry.at)end.append(window.atlasLanguage.date(entry.at,'clock'));
    end.append(icon('next'));
    row.dataset.focus=entry.board+'|'+(entry.id||'');
    row.append(mark,copy,end);
    return row;
  }
  function chats(){
    const ordered=new Map(),seen=new Set();
    for(const entry of box.activity){
      if(!['message','ask','answer','consensus','clarification'].includes(entry.kind))continue;
      if(scope&&scope!==entry.board||!projectOf(entry.board))continue;
      const key=entry.board+'|'+(entry.thread||(entry.kind==='message'?entry.id:''));
      const row=ordered.get(key);
      if(!row)ordered.set(key,{entry,unread:entry.unread,root:entry});
      else{
        if(entry.id===row.entry.thread)row.root=entry;
        row.unread||=entry.unread;
      }
      seen.add(entry.board);
    }
    const rows=[...ordered.values()].sort((a,b)=>Number(b.unread)-Number(a.unread));
    for(const {entry,root,unread} of rows){
      const detail=rawNode('small','',entry===root?entry.source:entry.title);
      body.append(conversation(entry,title(root),detail,unread));
    }
    if(!rows.length)body.append(el('p','hub-quiet','Здесь появятся обсуждения и ответы помощников.'));
    const fresh=projects.filter(p=>!seen.has(p.board)&&(!scope||p.board===scope));
    if(fresh.length)body.append(el('h2','','Начать обсуждение'));
    for(const p of fresh)body.append(conversation({board:p.board,action:'message'},
      rawNode('strong','',p.title),el('small','',p.role?'Написать команде':'Оставить заметку')));
    if(!projects.length)body.append(button('Создать проект',home,'primary'));
    if(!projects.length&&nav.services.team)body.append(button('Войти по приглашению',()=>open('join')));
  }
  function inbox(){
    const incoming=box.inbox.filter(entry=>!scope||entry.board===scope);
    const messages=incoming.filter(e=>e.unread);
    const rest=incoming.filter(e=>!e.unread&&e.action!=='job');
    const waiting=new Map();
    for(const item of incoming.filter(e=>e.action==='job')){
      const key=nav.questionKey(item);
      if(!waiting.has(key))waiting.set(key,[]);
      waiting.get(key).push(item);
    }
    if(!incoming.length)body.append(el('p','hub-quiet','Вы всё просмотрели. Здесь появятся сообщения и запросы доступа.'));
    function group(name,list){
      if(!list.length)return;
      const h=el('h2','feed-heading',name);
      h.append(el('small','hub-count',String(list.length)));body.append(h);
    }
    group('Сообщения',messages);
    for(const item of messages)body.append(conversation(item,title(item),rawNode('small','',item.source),true));
    group('Запросы разрешений',incoming.filter(e=>e.action==='job'));
    for(const jobs of waiting.values()){
      const detail=el('small','');
      detail.append(rawNode('span','',jobs.map(j=>j.label).join(' · ')));
      const entry={...jobs[0],request:jobs[0].reviewOf||jobs[0].request,grouped:true};
      const button=conversation(entry,title(entry),detail);
      const review=el('span','feed-review',jobs.length===2?'Проверить 2 запроса':'Проверить запрос');
      button.querySelector('.feed-end').prepend(review);body.append(button);
    }
    group('Другие события',rest);
    for(const event of rest)body.append(conversation(event,ui.eventTitle(event),rawNode('small','',event.source)));
  }
  function hide(){
    if(taskVisible)queue.hide();
    taskVisible=false;tasks.hidden=true;page='';body.replaceChildren();
  }
  function show(id,overview,filter,restore){
    if(!overview.profile)return;
    const changed=id!==page||filter!==scope||restore||root.firstChild!==toolbar;
    if(!changed&&box===overview)return;
    const oldFocus=document.activeElement?.closest('[data-focus]')?.dataset.focus;
    const next=restore?.focus||oldFocus;
    if(changed)hide();
    page=id;box=overview;scope=filter;
    projects=recipients();
    if(root.firstChild!==toolbar)root.replaceChildren(toolbar,body,tasks);
    const invalid=scope&&!projectOf(scope);
    const picker=nav.picker(projects,invalid?'':scope,board=>ui.navigate(page,board));
    if(invalid)picker.selectedIndex=-1;
    const replacing=toolbar.contains(document.activeElement);
    const back=button('К проектам',()=>nav.section('home'),'feed-back');
    back.prepend(toolIcon('arrow-left'));
    toolbar.replaceChildren(back,picker);
    if(replacing)picker.focus({preventScroll:true});
    body.hidden=page==='work'&&!invalid;tasks.hidden=!body.hidden;
    body.replaceChildren();
    if(invalid){
      if(taskVisible)queue.hide();
      taskVisible=false;
      body.append(el('p','hub-quiet','Проект больше недоступен.'),button('Все проекты',()=>ui.navigate(page)));
    }else if(page==='work'){
      queue??=window.atlasCollab.createQueue(tasks,home);
      queue.update(null,{...overview,projects:[...projects,...overview.projects.filter(p=>!nav.available(p))]});
      if(!taskVisible)queue.show({...restore?.tasks,scope});
      taskVisible=true;
    }else if(page==='chat')chats();
    else inbox();
    if(next){
      const target=[...body.children].find(r=>r.dataset.focus===next);
      (target||picker).focus({preventScroll:true});
    }
  }
  function capture(){
    const focus=document.activeElement?.closest('[data-focus]')?.dataset.focus;
    return {focus,tasks:taskVisible?queue.capture():null};
  }
  return {show,hide,capture,suspend:value=>queue?.suspend(value),source:()=>taskVisible&&queue.chosen()?'task':page};
};
