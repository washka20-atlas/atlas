'use strict';
window.createAtlasWorkspace=function(ui){
  const {button,raw,current}=ui;
  const scope=window.atlasScope,{icon,services}=scope;
  function tool(name,label,fn){
    const b=button('',fn,'ws-tool');
    b.title=label;b.setAttribute('aria-label',label);b.append(icon(name));return b;
  }
  const panel=byId('teamPanel'),side=byId('side'),header=document.querySelector('body>header');
  const bar=el('div'),home=byId('libraryHome'),nav=el('nav','ws-nav'),options=el('div','ws-options');
  const rail=el('section','ws-side'),versions=el('section','ws-side'),jobs=el('section');
  bar.id='atlasBar';rail.id='discussionRail';versions.id='discussionVersions';jobs.id='atlasTasks';
  rail.hidden=versions.hidden=jobs.hidden=true;
  panel.before(rail);panel.after(versions,jobs);
  let tasks,live,resumeMode='';
  panel.querySelector('.at-composer .at-actions .at-line')?.prepend(icon('sparkles'));
  let page='',canvasDrawer='',state,box;
  const modes={chat:'Диалоги',canvas:'Холст',jobs:'Задачи'};
  const shortcuts=Object.keys(modes);
  const enabled=key=>key==='chat'?services.discussions:key==='jobs'?services.tasks:key==='canvas';
  const modeButtons=new Map();
  const modeIcons={chat:'messages-square',canvas:'panel-top',jobs:'rows-2'};
  nav.setAttribute('aria-label','Разделы проекта');
  Object.entries(modes).forEach(([key,label])=>{
    const b=button('',()=>mode(key));
    b.id='mode-'+key;b.setAttribute('aria-keyshortcuts',String(shortcuts.indexOf(key)+1));
    b.append(icon(modeIcons[key]),el('span','',label));modeButtons.set(key,b);
  });
  const num=el('small','ws-number','0');num.hidden=true;num.setAttribute('aria-hidden','true');
  byIdInNav('jobs')?.append(num);
  function byIdInNav(name){return modeButtons.get(name);}
  const origin=el('div','ws-origin'),menu=el('details','ws-menu'),toggle=el('summary');
  toggle.append(toolIcon('panel-left'));
  toggle.setAttribute('aria-label','Меню рабочего пространства');
  toggle.title='Меню рабочего пространства';
  const choices=el('nav');
  choices.setAttribute('aria-label','Рабочее пространство');
  const links=new Map();
  function mountSections(){
    for(const [id,label] of scope.sections){
      if(!scope.sectionEnabled(id)){links.get(id)?.remove();links.delete(id);continue;}
      if(links.has(id))continue;
      const symbols={folder:'folder-open',inbox:'inbox',chat:'messages-square',work:'rows-2',screens:'panel-top'};
      const b=button(label,()=>{menu.open=false;return scope.section(id==='folder'?'home':id);});
      b.dataset.nav=id;b.prepend(icon(symbols[id]));
      choices.insertBefore(b,links.get('helpers')||null);links.set(id,b);
    }
    window.atlasExtensions?.arrange(choices);
  }
  mountSections();
  addEventListener('atlas-sections',mountSections);
  if(window.atlasExtensions){
    const arrange=()=>window.atlasExtensions.arrange(choices);
    addEventListener('atlas-layout',arrange);arrange();
  }
  for(const [id,label] of [['helpers','Помощники'],['commands','Команды'],['appearance','Настройки']]){
    if(id==='commands'&&!window.atlasExtensions)continue;

    const b=button(label,()=>{menu.open=false;toggle.focus();return ui.preferences(id);});
    b.prepend(id==='helpers'?icon('sparkles'):id==='commands'?icon('search'):toolIcon('sliders-horizontal'));choices.append(b);links.set(id,b);
  }
  const sync=button('Обмен данными',()=>{menu.open=false;toggle.focus();return ui.open('status',{id:current()});});
  sync.prepend(icon('users'));sync.hidden=true;
  choices.append(sync);
  menu.append(toggle,choices);
  document.addEventListener('click',e=>{if(menu.open&&!menu.contains(e.target))menu.open=false;});
  document.addEventListener('keydown',e=>{
    if(menu.open&&e.key==='Escape'){e.preventDefault();menu.open=false;toggle.focus();}
  },true);
  home.setAttribute('aria-label','Библиотека');home.title='К проектам';
  home.replaceChildren(el('i','ws-brand'));
  const back=button('',()=>scope.section('home'),'ws-back');
  back.append(toolIcon('arrow-left'),el('span','','К проектам'));
  const previous=button('',()=>{menu.open=false;return scope.back();});
  const previousLabel=el('span');
  previous.append(toolIcon('arrow-left'),previousLabel);choices.prepend(previous);
  origin.append(home,back,menu);
  function refreshBack(){
    previous.hidden=!scope.previous()||scope.previous()==='home';
    previousLabel.textContent=scope.backLabel();
  }
  const theme=el('label','ws-tool ws-theme'),picker=header.querySelector('select[data-atlas-appearance]');
  picker.parentNode.remove();
  window.atlasAppearance.bind(picker);
  theme.title='Тема интерфейса';theme.append(icon('moon'),icon('sun'),picker);
  const profile=byId('teamSettings');
  profile.className='ws-profile';profile.replaceChildren(raw('','span','ws-avatar'),raw(''),icon('chevron-down'));
  const invite=byId('teamInvite');
  invite.replaceChildren(icon('users'),el('span','','Пригласить'));invite.setAttribute('aria-label','Пригласить');
  invite.hidden=!services.team;
  options.append(byId('teamServer'),theme,invite,profile);
  const versionsButton=tool('history','История версий',()=>showVersions());
  versionsButton.classList.add('live-history');
  theme.before(versionsButton);
  bar.append(origin,nav,options);header.before(bar);
  const tools=stage.querySelector('.controls');
  if(window.atlasExtensions){
    const commands=tool('terminal','Команды выделения',()=>ui.preferences('commands'));
    const update=()=>{commands.hidden=!window.atlasExtensions.canSelect();};
    addEventListener('atlas-layout',update);addEventListener('atlas-selection',update);
    tools.append(commands);update();
  }
  const pin=tool('message-plus','Добавить комментарий',()=>window.atlasReview.discussPoint());
  pin.id='discussionPin';pin.setAttribute('aria-pressed','false');
  const ask=button('',()=>ui.askSelection(),'ws-ask');
  ask.append(icon('sparkles'),el('span','','Спросить ИИ'));ask.setAttribute('aria-label','Спросить ИИ о выделении');
  const divider=el('i','divider');
  function capabilities(){
    mountSections();
    for(const [id,b] of links)b.hidden=id==='helpers'?!services.assistants:!scope.sectionEnabled(id);
    sync.hidden=!services.team||!state?.room;
    for(const [key,b] of modeButtons){
      if(!enabled(key))b.remove();
      else if(!b.isConnected){
        const next=shortcuts.slice(shortcuts.indexOf(key)+1).map(byIdInNav).find(node=>node.parentNode===nav);
        nav.insertBefore(b,next||null);
      }
    }
    if(services.tasks&&!tasks)tasks=window.createAtlasTasks(jobs,{...ui,icon,ballots});
    if(services.discussions){
      if(!pin.isConnected)tools.prepend(pin,divider);
      live??=window.createAtlasLive(ui,{options,tool,editable,drawVotes,refreshBallots});
    }else{
      pin.remove();divider.remove();delete pin.dataset.position;
    }
    if(services.ask&&!ask.isConnected)tools.append(ask);
    if(!services.ask)ask.remove();
  }
  capabilities();
  pin.setAttribute('aria-keyshortcuts','C');
  pin.title='Добавить комментарий · C';
  const boards=window.createBoardNav(ui,{bar,origin,nav,header,live:{close:()=>live?.close()},pin,divider,tools,mode});

  function mode(name,restored,changing=false){
    if(!name)return page;
    if(!enabled(name))name='canvas';
    if(!changing)resumeMode='';
    if(page===name&&!restored)return;
    if(page&&!restored&&!changing)scope.push({mode:name});
    const canvas=name==='canvas',chat=name==='chat';
    if(page==='canvas'||!page){
      canvasDrawer=ui.drawer();
      if(!canvas){
        const {clientWidth,clientHeight}=stage;
        stage.style.setProperty('--ws-w',clientWidth+'px');
        stage.style.setProperty('--ws-h',clientHeight+'px');
        window.atlasReview?.cancelPick();
      }
    }
    if(page==='jobs'&&!changing){tasks.hide();taskVote=null;taskScreens=[];}
    if(page==='chat'&&!chat&&!changing)releaseVersions();
    document.body.dataset.discussion='';
    page=name;
    document.body.dataset.mode=name;
    if(window.atlasExtensions)dispatchEvent(new Event('atlas-layout'));
    boards.mode(name);
    for(const key of Object.keys(modes))byIdInNav(key).setAttribute('aria-pressed',String(key===name));
    side.inert=stage.inert=!canvas;
    rail.hidden=versions.hidden=!chat;jobs.hidden=name!=='jobs';
    ui.showPanel(chat?'chat':canvas?canvasDrawer:'');
    if(name==='jobs'&&!changing)tasks.show(restored?.tasks);
    refreshBack();
    if(services.discussions)live?.mode(canvas);
    if(!canvas&&!changing)ui.dashboard(false).catch(report);
    if(canvas)schedule(true);
    if(!changing&&canvas){
      requestAnimationFrame(()=>{if(page==='canvas')window.atlasCanvas.previews?.(true);});
    }else if(!changing)window.atlasCanvas.previews?.(false);
    selection();
    if(!changing&&!restored&&!motionPreference.matches){
      const target=canvas?header:chat?panel:jobs;
      target.animate([{opacity:.55,translate:'0 4px'},{opacity:1,translate:'0 0'}],{duration:165,easing:'cubic-bezier(.2,.8,.2,1)'});
    }
  }
  document.addEventListener('keydown',e=>{
    if(e.defaultPrevented||e.isComposing||e.repeat||e.altKey||e.shiftKey||playerId||
       e.target.closest('input,textarea,select,[contenteditable=true],dialog')||document.querySelector('dialog[open]'))return;
    if(e.metaKey||e.ctrlKey){
      if(e.code==='KeyK'&&page==='canvas'){
        e.preventDefault();boards.choose();
      }else if(services.discussions&&e.key.toLowerCase()==='k'){
        e.preventDefault();mode('chat');search.hidden=false;drawer('rail');search.focus();search.select();
      }
      return;
    }
    if(services.discussions&&page==='canvas'&&e.code==='KeyC'&&!pin.disabled){
      e.preventDefault();pin.click();return;
    }
    if(['1','2','3'].includes(e.key)){
      const key=shortcuts[Number(e.key)-1];
      if(!enabled(key))return;
      e.preventDefault();mode(key);
      byIdInNav(page).focus();
    }
  });
  async function locate(id){
    if(!id)return;
    if(page==='jobs')return tasks.locate(id);
    const a=state?.feed.find(e=>e.id===id)?.anchor;
    if(page==='chat'&&a?.id&&records.has(a.id))selectCard(a.id,false,a.ids.filter(key=>records.has(key)));
    if(services.discussions)return ui.locate(id);
  }
  function update(next,overview){
    box=overview;state=next;
    if(services.tasks)tasks?.update(state,box);
    if(!state)return;
    const name=state.profile.name==='Этот Mac'?window.atlasLanguage.t('Вы'):state.profile.name;
    profile.firstChild.textContent=Array.from(name||'A')[0].toUpperCase();
    profile.children[1].textContent=name;
    const count=scope.count(state.jobs);
    if(num.textContent!==String(count))num.firstChild.data=String(count);
    num.hidden=!count;
    pin.disabled=ask.disabled=!editable();
    sync.hidden=!services.team||!state.room;
    invite.hidden=!services.team||!!state.room&&state.room.role!=='owner';
    boards.update(box,state);
    invite.title=window.atlasLanguage.t('Пригласить')+' · '+scope.label({board:current(),title:visibleBoardName(),...state.room});
    if(services.discussions)live?.update(state);
    selection();
  }
  function editable(){
    return state&&(!state.room||['owner','editor'].includes(state.room.role)&&['active','inviting','invited'].includes(state.room.state));
  }

  let lastScreen,saveRecent;
  function rememberSelection(){
    if(!activeId||!current()||activeId===lastScreen?.screen&&current()===lastScreen.board)return;
    const last={board:current(),screen:activeId,time:Date.now()};
    lastScreen=last;
    try{
      const k='atlas-recent-screens',old=JSON.parse(localStorage.getItem(k)||'[]');
      localStorage.setItem(k,JSON.stringify([last,...old.filter(i=>i.board!==last.board||i.screen!==last.screen)].slice(0,8)));
    }catch{}
    clearTimeout(saveRecent);
    saveRecent=setTimeout(()=>window.atlasHost.api('layouts?id=atlas-library-prefs',{recentScreens:[last]}).catch(report),350);
  }
  const row=(...nodes)=>{const n=el('div','ws-row');n.append(...nodes);return n;};
  const head=(...nodes)=>{const n=row(...nodes);n.classList.add('ws-head');return n;};
  const railTitle=el('h2','','Обсуждения'),search=el('input','ws-search');
  const projects=el('div','ws-list'),people=el('div','ws-people'),filters=el('div','ws-filter');
  const searchToggle=tool('search','Найти обсуждение',()=>{
    search.hidden=!search.hidden;
    if(search.hidden){search.value='';showProjects();}
    else search.focus();
  });
  search.hidden=true;search.type='search';search.placeholder='Поиск по обсуждениям';
  search.setAttribute('aria-label',search.placeholder);
  search.oninput=()=>showProjects();
  search.onkeydown=e=>{
    if(e.key==='Escape'){e.preventDefault();search.value='';search.hidden=true;searchToggle.focus();showProjects();}
  };
  let all=false;
  for(const [key,label] of [[false,'Недавние'],[true,'Все']]){
    const b=button(label,()=>{all=key;showProjects();});filters.append(b);
  }
  const closeRail=tool('x','Закрыть обсуждения',()=>drawer(''));
  const closeVersions=tool('x','Закрыть версии',()=>drawer(''));
  rail.append(head(railTitle,row(searchToggle,closeRail)),search,filters,projects,people);
  const title=raw('','h2'),file=raw('','span','ws-detail'),crumb=raw('','span'),description=el('div','ws-caption');
  description.append(row(icon('folder-open'),crumb,file),title);
  const section=el('div','ws-section');
  const left=tool('messages-square','Обсуждения',()=>drawer('rail'));
  const right=tool('panel-right','Показать версии',()=>drawer('versions'));
  right.append(el('span','','Версии'));
  const history=tool('history','История версий',()=>showVersions());
  const canvas=tool('panel-top','Открыть холст',()=>mode('canvas'));
  left.classList.add('ws-small-left');right.classList.add('ws-small-right');
  closeRail.classList.add('ws-small-left');closeVersions.classList.add('ws-small-right');
  section.append(left,description,history,canvas,right);
  panel.prepend(section);
  function drawer(key){
    const from=document.body.dataset.discussion;
    document.body.dataset.discussion=key;
    syncVersions();
    if(key==='rail')closeRail.focus();
    else if(key==='versions')closeVersions.focus();
    else if(from)(from==='rail'?left:right).focus();
  }
  document.addEventListener('keydown',e=>{
    if(e.key==='Escape'&&document.body.dataset.discussion&&!document.querySelector('dialog[open]')){
      e.preventDefault();drawer('');
    }
  },true);
  function showProjects(){
    if(!state)return;
    const source=new Map((box?.projects||[]).map(x=>[x.board,x.title]));
    source.set(current(),visibleBoardName());
    const list=new Map([[current(),null]]);
    for(const entry of box?.activity||[]){
      if(!services.tasks&&!['message','conflict'].includes(entry.kind))continue;
      if(!['message','ask','consensus','answer','decision','conflict'].includes(entry.kind))continue;
      if(!list.get(entry.board)&&source.has(entry.board))list.set(entry.board,entry);
    }
    const query=search.value.trim().toLowerCase();
    if(all||query)for(const id of source.keys())if(!list.has(id))list.set(id,null);
    [...filters.children].forEach((b,i)=>b.setAttribute('aria-pressed',String(i===Number(all))));
    const unread=new Set(box?.inbox.filter(i=>i.unread).map(i=>i.board));
    const links=[];
    for(const [id,entry] of list){
      const name=source.get(id);
      const project=box?.projects.find(p=>p.board===id);
      if(project&&!scope.available(project))continue;
      if(query&&!(name+' '+(entry?.title||'')).toLowerCase().includes(query))continue;
      const link=button('',()=>{drawer('');if(id===current())ui.thread('');else return ui.navigate(id,'chat');},'ws-project');
      link.setAttribute('aria-pressed',String(id===current()&&!thread));
      const first=row(icon('message-square'),raw(name,'strong'));
      if(entry)first.append(window.atlasLanguage.date(entry.at,'clock'));
      const place=scope.kind(project||{board:id});
      link.title=name+' · '+place;
      link.append(first,raw(place,'small','ws-place'),entry?raw(entry.title,'span'):el('span','',id===current()?'Обсуждение проекта':'Начать обсуждение'));
      if(unread.has(id))link.append(el('small','','Есть новые сообщения'));
      links.push(link);
    }
    if(query){
      for(const entry of box?.activity||[]){
        if(entry.kind!=='message'||!source.has(entry.board)||!entry.title.toLowerCase().includes(query))continue;
        const b=button('',()=>{drawer('');return ui.navigate(entry.board,'chat',entry.id,null,entry.thread||entry.id);},'ws-project');
        b.append(row(icon('map-pin'),raw(source.get(entry.board),'strong')),raw(entry.title));links.push(b);
      }
    }
    if(!links.length)links.push(el('p','ws-muted','Ничего не найдено'));
    projects.replaceChildren(...links);
  }
  function showPeople(){
    const room=state.room;
    const nodes=[el('h3','','Участники')];
    const add=(name,remote)=>{
      const b=button('',()=>remote?ui.open('status',{id:current()}):ui.preferences('profile'),'ws-person');
      const label=name&&name!=='Этот Mac'?name:window.atlasLanguage.t(remote?'Коллега':'Вы');
      b.append(raw(Array.from(label)[0].toUpperCase(),'span','ws-avatar'+(remote?' ws-other':'')),raw(label,'strong'));
      if(!remote&&name!=='Этот Mac')b.append(el('small','','вы'));
      if(remote&&room.state==='active'&&room.presence)b.append(el('i','ws-present'));
      nodes.push(b);
    };
    add(state.profile.name,false);
    if(services.team&&(room?.peer||room?.peer_name))add(room.peer_name,true);
    else if(services.team)nodes.push(button('Пригласить коллегу',()=>ui.open('share',{id:current()}),'ws-person ws-link'));
    if(!services.ask){people.replaceChildren(...nodes);return;}
    const helpers=tool('plus','Подключить помощника',()=>ui.preferences('helpers'));
    nodes.push(head(el('h3','','Помощники'),helpers));
    for(const m of state.models){
      const b=button('',()=>ui.ask({model:m.id}),'ws-person');
      b.append(icon('sparkles'),raw(m.name,'strong'),el('small','',m.remote?'На Mac коллеги':'Этот Mac'));
      b.title=m.model;b.disabled=!editable();nodes.push(b);
    }
    if(!state.models.length)nodes.push(button('Подключить помощника',()=>ui.preferences('helpers'),'ws-person ws-link'));
    people.replaceChildren(...nodes);
  }

  let thread='',selected=[],show='both',lastScreens=[],lastPeople='',lastList='';
  const cards=el('div','ws-cards'),split=el('div','ws-filter'),vote=el('div','ws-vote');
  const compare=tool('git-compare-arrows','Сравнить варианты',()=>{
    if(!window.atlasCanvas.compare(...selected))tell('Один из вариантов больше недоступен.');
  });
  const titleRow=head(el('h2','','Версии'),row(split,compare,closeVersions));
  for(const [key,label] of [['both','Обе'],['A','A'],['B','B']]){
    const b=button(label,()=>{show=key;filterCards();});
    b.setAttribute('aria-label',key==='both'?'Показать обе версии':'Показать только '+key);
    b.dataset.key=key;split.append(b);
  }
  versions.append(titleRow,cards,vote);
  const resize=new ResizeObserver(scope.fitPreview);
  function filterCards(){
    split.hidden=compare.hidden=selected.length!==2;
    if(split.hidden)show='both';
    for(const b of split.children)b.setAttribute('aria-pressed',String(b.dataset.key===show));
    for(const c of cards.children)c.hidden=show!=='both'&&c.dataset.key!==show;
  }
  function chooseScreen(index){
    const modal=ui.dialog('Выберите экран'),list=el('div','ws-choices'),input=el('input','ws-search');
    input.type='search';input.placeholder='Найти экран';input.setAttribute('aria-label',input.placeholder);
    function populate(){
      const entries=[];
      for(const s of model){
        if(!matchesScreen(s,input.value.toLocaleLowerCase().trim())||s.id===selected[1-index])continue;
        const b=button('',()=>{
          const ids=[...selected];ids[index]=s.id;
          modal.close();selectCard(s.id,true,ids);
        },'at-line');
        b.setAttribute('aria-pressed',String(s.id===selected[index]));
        b.append(raw(s.title,'strong'),raw(s.file,'small'));entries.push(b);
      }
      list.replaceChildren(...(entries.length?entries:[el('p','','Ничего не найдено')]));
    }
    input.oninput=populate;populate();modal.append(input,list);modal.showModal();input.focus();
  }
  const compactVersions=matchMedia('(max-width:1190px)');
  function releaseVersions(){
    resize.disconnect();cards.replaceChildren();lastScreens=[];
  }
  function syncVersions(){
    if(page!=='chat'||(compactVersions.matches&&document.body.dataset.discussion!=='versions')){
      if(cards.childElementCount)releaseVersions();
      return;
    }
    const screens=selected.map(id=>records.get(id)).filter(Boolean);
    if(!cards.childElementCount||screens.length!==lastScreens.length||screens.some((s,i)=>s!==lastScreens[i])){
      renderScreens(screens);lastScreens=screens;
    }
  }
  compactVersions.addEventListener('change',()=>drawer(''));
  function renderScreens(screens){
    resize.disconnect();cards.replaceChildren();
    for(const [index,s] of screens.entries()){
      const letter=index?'B':'A';
      const card=el('div','ws-card'),label=button('',()=>chooseScreen(index),'ws-file');
      label.append(el('b','',letter),raw(s.title),icon('chevron-down'));label.title=s.title;
      label.setAttribute('aria-label',window.atlasLanguage.t('Сменить экран')+' '+letter+' · '+s.title);
      const attach=button('',()=>{ui.attachScreen(s.id);drawer('');panel.querySelector('textarea').focus();},'ws-attach');
      attach.append(icon('plus'),el('span','','Прикрепить '+letter));attach.disabled=!editable();
      const expand=tool('maximize-2',window.atlasLanguage.t('Показать экран')+' '+letter+' · '+s.title,()=>{mode('canvas');window.atlasCanvas.focus(s.id);});
      const media=button('',()=>expand.click(),'ws-preview');
      media.setAttribute('aria-label',expand.title);media.tabIndex=-1;
      const frame=el('iframe');frame.setAttribute('sandbox','');frame.setAttribute('aria-hidden','true');
      frame.tabIndex=-1;frame.width=s.width;frame.height=s.height;
      scope.frameLoading(media,frame,screenDocument({...s}));
      media.style.aspectRatio=s.width+'/'+s.height;
      media.append(frame);resize.observe(media);
      card.append(head(label,attach,expand),media);card.dataset.key=letter;
      cards.append(card);
    }
    if(screens.length===1&&model.length>1)cards.append(button('Добавить для сравнения',()=>chooseScreen(1),'ws-add'));
    if(!screens.length)cards.append(el('p','ws-muted','Добавьте экраны на холст, чтобы сравнить версии.'));
    filterCards();
  }


  let taskVote,taskScreens=[],request=0,stamp='',lastDom;
  function ballots(target,screens){
    taskVote=target;taskScreens=screens;target.classList.add('ws-vote');
    if(state)refreshBallots(true);
  }
  function drawVotes(target,screens,table){
    const focus=target.contains(document.activeElement)?document.activeElement.dataset.choice:null;
    const displayed=data;
    const owner=state.rules.accept==='owner'&&state.room?.role==='editor';
    const rows=screens.map(s=>table.get(s.id));
    const valid=(r,i)=>r&&(!screens[i].version||screens[i].version===r.version);
    const chosen=rows.findIndex((r,i)=>valid(r,i)&&r.accepted);
    const mine=rows.findIndex((r,i)=>valid(r,i)&&r.mine);
    const peer=rows.findIndex((r,i)=>valid(r,i)&&r.peer);
    const rule=owner?'Решает владелец':state.rules.accept==='both'?'Нужны два голоса':'Достаточно одного голоса';
    const status=chosen>=0?'Вариант утверждён':mine>=0&&peer>=0&&mine!==peer?'Голоса разделились':
      mine>=0?'Ждём коллегу':peer>=0?'Ваш ход':rule;
    const heading=el('small','',status);
    if(chosen>=0)heading.className='ws-approved';
    const controls=row();
    for(const [index,s] of screens.entries()){
      const r=rows[index],canChoose=valid(r,index);
      const b=button('',async()=>{
        for(const other of controls.children)other.disabled=true;
        try{
          await saveQueue;
          await window.atlasHost.syncBoard(true);
          if(displayed!==data)throw Error('Экран изменился. Откройте свежий вариант.');
          await ui.call('decision',{board:current(),decision:r.mine?'withdraw':'accept',anchor:{id:s.id},version:r.version,text:''});
          await window.atlasHost.sharedChoices();
          await ui.updateBoard();
        }finally{refreshBallots(true);}
      },'ws-choice');
      b.dataset.choice=s.id;
      b.disabled=!editable()||owner||!canChoose;
      b.setAttribute('aria-pressed',String(!!(canChoose&&r.mine)));
      const label=canChoose?r.mine?'Отозвать голос':'Выбрать вариант':'Редакция изменилась';
      b.title=label;
      const name=s.title||s.id;
      const action=canChoose&&!r.mine?'Голосовать за':label;
      const letter=String.fromCharCode(65+index);
      b.setAttribute('aria-label',window.atlasLanguage.t(action)+' '+letter+' · '+name);
      const text=raw(name);
      const line=row(el('b','',letter),text);
      if(canChoose&&(r.accepted||r.mine))line.prepend(icon(r.accepted?'check-check':'check'));
      b.append(line);
      if(!canChoose||r.mine||r.peer)b.append(el('small','',!canChoose?label:r.mine?label:'Голос коллеги'));
      controls.append(b);
    }
    target.hidden=!screens.length;
    if(target===vote&&page==='canvas'){
      const key=JSON.stringify(screens.map(s=>s.id));
      const wasOpen=target.dataset.screens===key&&target.querySelector('[aria-expanded=true]');
      const required=editable()&&!owner&&chosen<0&&(peer>=0||screens.length>1);
      const toggle=button('',()=>expand(controls.hidden),'board-vote');
      toggle.append(icon('check-check'),el('strong','','Решение команды'),heading,icon('chevron-down'));
      function expand(value){
        controls.hidden=!value;
        toggle.setAttribute('aria-expanded',String(value));
      }
      expand(!!(required||wasOpen||focus));
      target.dataset.screens=key;
      target.replaceChildren(toggle,controls);
    }else target.replaceChildren(head(el('strong','','Ваш голос'),heading),controls);
    if(focus)[...controls.children].find(n=>n.dataset.choice===focus)?.focus({preventScroll:true});
  }
  function drawPins(points,table){
    const existing=new Map([...world.querySelectorAll('.ws-point:not(.live-pending)')].map(n=>[n.dataset.id,n]));
    const columns=new Map();
    for(const [i,event] of points.entries()){
      const a=event.anchor,s=records.get(a.id);
      if(!s||!table.has(a.id))continue;
      const historical=table.get(a.id).version!==a.version;
      const key=JSON.stringify([a.id,historical?'past':[a.point.x,a.point.y]]);
      const offset=columns.get(key)||0;columns.set(key,offset+1);
      const marker=existing.get(event.id)||button('',e=>{
        e.stopPropagation();return live.open({id:event.id});
      },'ws-point');
      existing.delete(event.id);
      marker.classList.toggle('is-closed',!!event.closed);
      marker.classList.toggle('is-past',historical);
      marker.hidden=event.closed&&state.profile.show_resolved===false;
      marker.textContent=event.closed?'✓':state.profile.comment_style==='warm'?Array.from(event.name)[0]:String(i+1);
      marker.setAttribute('aria-expanded',String(live.thread()===event.id));
      marker.dataset.id=event.id;
      marker.title=(event.closed?window.atlasLanguage.t('Обсуждение завершено')+' · ':'')+event.name+' · '+event.text.slice(0,200);
      if(historical)marker.title=window.atlasLanguage.t('Обсуждение прошлой версии')+' · '+marker.title;
      marker.setAttribute('aria-label',window.atlasLanguage.t('Комментарий')+' '+(i+1)+'. '+marker.title);
      const x=historical?0:100*a.point.x,y=historical?0:100*a.point.y;
      const shift=(historical?8:0)+(x>50?-1:1)*30*offset;
      marker.style.left='calc('+x+'% + '+shift+'px * var(--read-scale,1))';
      marker.style.top=historical?'calc(38px * var(--read-scale,1))':y+'%';
      marker.onpointerdown=e=>e.stopPropagation();
      const layer=window.atlasReview.markerLayer(s);
      if(marker.parentNode!==layer)layer.append(marker);
    }
    for(const n of existing.values())n.remove();
  }
  async function refreshBallots(force=false){
    if(window.atlasPagePaused||!state||!current()||!services.discussions&&!services.tasks)return;
    if(taskVote&&!taskVote.isConnected){taskVote=null;taskScreens=[];}
    const points=services.discussions?state.pins:[];
    const screens=selected.map(id=>records.get(id)).filter(Boolean);
    const ids=[...new Set([...(services.tasks?selected:[]),...(services.tasks?taskScreens.map(s=>s.id):[]),
      ...points.map(e=>e.anchor.id),...(services.discussions?live?.screenIds()||[]:[])])];
    const change=state.feed.findLast(e=>['vote','decision','rules'].includes(e.kind));
    const key=JSON.stringify([page,current(),ids,state.profile.comment_style,state.profile.show_resolved,points.map(e=>[e.id,e.closed]),change?.id,state.rules,state.room?.role,state.room?.state]);
    if(!force&&key===stamp&&lastDom===data)return;
    const run=++request;
    lastDom=data;stamp=key;
    if(!ids.length){vote.hidden=true;drawPins([],new Map());return;}
    const board=current();
    try{
      const table=new Map();
      for(let i=0;i<ids.length;i+=32){
        const result=await ui.call('ballots',{board,ids:ids.slice(i,i+32)});
        if(run!==request||board!==current())return;
        for(const item of result)table.set(item.id,item);
      }
      if(services.tasks)drawVotes(vote,screens,table);
      if(services.tasks&&taskVote)drawVotes(taskVote,taskScreens,table);
      drawPins(points,table);
      if(services.discussions)live?.ballots(table);
    }catch(error){
      if(run!==request)return;
      stamp='';vote.hidden=true;
      if(taskVote)taskVote.hidden=true;
      if(board===current()&&points.length)report(error);
    }
  }
  function chooseIds(){
    const s=ui.selection();
    if(s.ids.length===2)return s.ids;
    const recent=state?.feed.findLast(e=>e.anchor?.id&&records.has(e.anchor.id))?.anchor;
    const id=s.id||recent?.id||pageScreens[0]?.id;
    if(!id)return [];
    if(recent?.ids?.length===2&&recent.ids.includes(id)&&recent.ids.every(k=>records.has(k)))return recent.ids;
    const root=family(id);
    const other=root===id?model.find(m=>m.id!==id&&family(m.id)===id)?.id:root;
    if(!records.has(other))return [id];
    return id===root?[id,other]:[other,id];
  }
  function selection(){
    rememberSelection();
    if(!state||!page)return;
    const ids=chooseIds();
    const screens=ids.map(id=>records.get(id)).filter(Boolean);
    const changed=ids.length!==selected.length||ids.some((id,i)=>id!==selected[i]);
    if(changed)show='both';
    selected=ids;
    if(page==='chat'){
      const active=thread?state.feed.find(e=>e.id===thread):null;
      title.textContent=active?.text||visibleBoardName();title.title=title.textContent;
      crumb.textContent=thread?visibleBoardName():window.atlasLanguage.t('Обсуждение проекта');
      file.textContent=scope.kind({board:current(),...state.room});
      syncVersions();
      for(const b of cards.querySelectorAll('.ws-attach'))b.disabled=!editable();
      const listKey=JSON.stringify([current(),thread,box?.projects,box?.activity[0]?.id,box?.inbox.map(i=>i.id)]);
      if(listKey!==lastList){lastList=listKey;showProjects();}
      const peopleKey=JSON.stringify([state.profile.name,state.models,state.room?.state,state.room?.role,state.room?.peer_name,!!state.room?.presence]);
      if(peopleKey!==lastPeople){lastPeople=peopleKey;showPeople();}
      if(vote.parentNode!==versions)versions.append(vote);
    }else if(services.tasks&&page==='canvas'&&!panel.contains(vote))panel.querySelector('.at-composer')?.before(vote);
    if(changed)vote.hidden=true;
    refreshBallots(changed);
  }
  addEventListener('atlas-language',()=>{
    lastPeople=lastList='';
    if(state)update(state,box);
  });
  addEventListener('atlas-thread',e=>{
    thread=e.detail;
    const a=state?.feed.find(ev=>ev.id===thread)?.anchor;
    if(a?.id&&records.has(a.id))selectCard(a.id,false,a.ids.filter(id=>records.has(id)));
    selection();
  });
  function capture(){
    const s=ui.selection();
    return {mode:page,thread,search:search.value,all,top:page==='chat'?projects.scrollTop:0,show,
      tasks:page==='jobs'?tasks.capture():null,chat:page==='chat'?ui.chatPosition():null,
      canvas:{page:activePage,id:s.id,ids:s.ids,camera:{x:camera.x,y:camera.y,k:camera.k}}};
  }
  async function restore(saved){
    if(!saved){
      const params=new URLSearchParams(location.hash.slice(1));
      saved={mode:params.get('mode')||'canvas',thread:params.get('thread')||'',
        event:params.get('event'),request:params.get('request')};
    }
    mode(saved.mode,saved);
    search.value=saved.search||'';search.hidden=!search.value;all=!!saved.all;
    if(page==='chat'){
      await ui.restoreChat(saved.thread,saved.chat);
      show=saved.show||'both';filterCards();showProjects();projects.scrollTop=saved.top||0;
    }
    if(page==='jobs'&&saved.request)tasks.focusRequest(saved.request);
    else if(saved.event)await locate(saved.event);
    if(saved.mode==='canvas'&&saved.canvas){
      const s=saved.canvas;
      if(s.page!==activePage&&pages.includes(s.page))switchPage(s.page);
      if(!s.id||records.has(s.id)){
        selectCard(s.id,false,s.ids.filter(id=>records.has(id)));
        if(validCamera(s.camera)){camera={...s.camera};paint();}
      }else tell('Элемент не найден в этой версии экрана.');
    }
    refreshBack();
  }
  const initial=scope.bind({capture,restore,source:()=>page==='chat'?'conversation':page==='jobs'?(tasks.chosen()?'task':'work'):'canvas'});
  function changeThread(id){
    if(page!=='chat')return;
    scope.push(id?{mode:'chat',thread:id}:{mode:'chat'});
    refreshBack();
  }
  function servicesChanged(){
    ++request;stamp='';lastPeople=lastList='';
    capabilities();
    if(!services.tasks)vote.hidden=true;
    if(!services.discussions)drawPins([],new Map());
    if(!enabled(page)){resumeMode=page;mode('canvas',null,true);}
    else if(resumeMode&&enabled(resumeMode)){mode(resumeMode,null,true);resumeMode='';}
    live?.suspend(!services.discussions||window.atlasPagePaused,page==='canvas');
    tasks?.suspend(!services.tasks||window.atlasPagePaused);
    if(state&&!window.atlasPagePaused){
      boards.update(box,state);
      if(services.discussions)live?.update(state);
      selection();
    }
  }
  return {initial,restore,mode,update,selection,locate,icon,changeThread,servicesChanged,
    openPin:args=>services.discussions&&live?.open(args),canvasWidth:()=>services.discussions&&live?.canvasWidth(),
    focusRequest:id=>services.tasks&&tasks?.focusRequest(id),pair:id=>selected.length===2&&selected.includes(id)?[...selected]:null};
};
