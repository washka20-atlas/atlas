'use strict';
window.atlasCollab=(()=>{
  const host=window.atlasHost,{services}=window.atlasScope;
  const call=(action,args={},signal)=>host.api('team',{action,...args},signal);
  const favicon=el('link');favicon.rel='icon';favicon.type='image/png';
  function paintIcon(){
    favicon.href='/ui/atlas-'+(document.documentElement.dataset.atlasColor==='dark'?'dark':'light')+'.png';
  }
  paintIcon();document.head.append(favicon);
  new MutationObserver(paintIcon).observe(document.documentElement,{attributes:true,attributeFilter:['data-atlas-color']});
  const qs=new URLSearchParams(location.search);
  const onHub=qs.has('library')&&!qs.get('item');
  const current=()=>onHub?'':currentCatalogKey();
  function raw(value,tag='span',cls='') {
    const n=el(tag,cls,value);
    n.dataset.noI18n='';n.translate=false;return n;
  }
  function button(label,fn,cls='') {
    const b=el('button',cls,label);b.type='button';
    b.onclick=guarded(async e=>{
      if(b.getAttribute('aria-busy')==='true')return;
      b.setAttribute('aria-busy','true');
      try{await fn(e);}finally{b.removeAttribute('aria-busy');}
    });
    return b;
  }
  function dialog(title,cls='',requires='') {
    const modal=el('dialog','team-dialog '+cls),head=el('div','at-row');
    if(requires)modal.dataset.atlasRequires=requires;
    const heading=el('h2','',title);
    heading.id='team-dialog-'+crypto.randomUUID();
    modal.setAttribute('aria-labelledby',heading.id);
    const close=button('×',()=>modal.close(),'at-x');close.setAttribute('aria-label','Закрыть');
    head.append(heading,close);modal.append(head);document.body.append(modal);
    modal.onclose=()=>modal.remove();
    return modal;
  }
  const linkPath=id=>id.startsWith('disk:')?'/'+id.slice(5):
    id==='board:atlas-desktop-workspace'?'/index.html?workspace=1':'/index.html?item='+encodeURIComponent(id);
  const context=(item={})=>{
    const id=item.metaId||item.id||current();
    const path=item.path||item.href||((id===current())?location.pathname+location.search:linkPath(id));
    return {board:id,path:new URL(path,location.href).pathname+new URL(path,location.href).search};
  };
  function preferences(tab,item={},thread='') {
    const c=context(item);
    const threadTitle=thread&&roomState?.board===c.board?roomState.feed.find(e=>e.id===thread)?.text:'';
    return window.atlasPreferences.open(tab,c.board,{path:c.path,thread,threadTitle});
  }
  async function project(row) {
    const {board,path}=context(row);
    const snap=await host.api('project',{action:'current',board_id:board,path});
    const history=await host.api('project',{action:'list',board_id:board,path});
    const {room,feed,repository}=await call('state',{board});
    const modal=dialog('Обзор проекта','at-project'),body=el('div','at-project-grid');
    const stack=el('div','at-vstack'),side=el('div','at-vstack');
    const title=raw(snap.title,'h3','at-project-title');
    const full=el('a','at-primary','Открыть холст');full.href=path;
    stack.append(title,el('small','',room?'Общий проект':'На этом Mac'),full);
    const pages=new Map();
    for(const s of snap.package.screens) {
      const group=s.page||s.flow||'Экраны';
      if(!pages.has(group)){
        const folder=el('details','at-section'),caption=(group==='Экраны'||group==='Без сценария'?el('summary','',group):raw(group,'summary'));folder.open=!pages.size;
        folder.append(caption);pages.set(group,folder);stack.append(folder);
      }
      const a=raw(s.title||s.id||s.file,'a','at-open-screen');
      a.href=path+'#frame='+encodeURIComponent(s.id);pages.get(group).append(a);
    }
    const configure=(text,tab)=>button(text,()=>{modal.close();preferences(tab,row);},'at-line');
    if(services.team||services.tools||services.tasks||services.assistants)side.append(el('h3','','Работа с проектом'));
    const gate=window.atlasScope.serviceControl;
    side.append(gate('team',button('Пригласить коллегу',()=>{modal.close();open('share',row);},'at-line')),
      gate('tools',configure('Репозиторий и инструменты','repository')),
      gate('tools',el('small','',repository.configured?'Исходников на этом Mac: '+repository.files:'Исходники на этом Mac не выбраны.')),
      gate('tasks',configure('Правила решений','decisions')),gate('assistants',configure('Права помощников','access')));
    const last=feed.filter(e=>['decision','vote','proposal'].includes(e.kind)).at(-1);
    if(services.tasks&&last)side.append(el('h3','','Последнее решение'),last.kind==='decision'?raw(last.text,'p'):el('p','',last.text));
    side.append(el('h3','','История версий'));
    const versions=history.filter(v=>v.kind!=='anchor');
    for(const item of versions.slice(0,8)){
      const make=['review','accepted','backup','conflict','inplace'].includes(item.kind)?el:rawNode;
      const a=make('a','at-open-screen',item.title);
      a.href=path+'#history='+encodeURIComponent(item.id);
      a.append(window.atlasLanguage.date(item.created,'time'));
      if(item.author)a.append(['Этот Mac','Коллега'].includes(item.author)?el('small','',item.author):raw(item.author,'small'));
      side.append(a);
    }
    if(!versions.length)side.append(el('p','at-hint','Здесь появятся сохранённые версии.'));
    body.append(stack,side);modal.append(body);modal.showModal();
  }
  async function open(action,item={}) {
    if(action==='event'){
      if(item.action==='devices')return open('devices',{id:item.board});
      if(!item.board)throw Error('Выберите проект.');
      if(item.action==='job'&&item.grouped)return openRequest(item.board,item.request);
      return navigate(item.board,item.action==='job'?'jobs':'chat',item.id,null,item.thread||(item.kind==='message'?item.id:''));
    }
    const ctx=context(item);
    if(['share','join','devices','status'].includes(action)){
      if(!services.team)return;
      return window.atlasConnect.open(action,ctx.board,{...ctx,link:item.link,server:item.server});
    }
    if(action==='project')return project(item);
    return preferences(action==='settings'?'appearance':action,item);
  }
  let workspace,overview,watching,dead=false,lastProfile='',seen=false,revision=0;
  let boardServices,refreshPending=false;
  const paused=()=>dead||window.atlasPagePaused;
  const mentioned=new Set();
  function profile(settings) {
    const s=JSON.stringify(settings);
    if(s===lastProfile)return;
    lastProfile=s;
    window.dispatchEvent(new CustomEvent('atlas-preferences',{detail:settings}));
  }
  function notify(box) {
    const p=box.profile;
    const time=new Date(),clock=String(time.getHours()).padStart(2,'0')+':'+String(time.getMinutes()).padStart(2,'0');
    const a=p.quiet_start,b=p.quiet_end,quiet=a&&b&&(a<b?clock>=a&&clock<b:clock>=a||clock<b);
    const watching=new Set(box.inbox.map(item=>item.id));
    for(const id of mentioned)if(!watching.has(id))mentioned.delete(id);
    for(const item of box.inbox) {
      if(!item.id||!item.board.startsWith('shared-')||mentioned.has(item.id))continue;
      mentioned.add(item.id);
      if(seen&&!quiet&&document.hidden){
        const payload={id:item.id,projectID:item.board};
        if(p.hide_notifications===false&&item.kind==='message'&&!/atlas:\/\/invite/i.test(item.title)){
          payload.preview=Array.from(item.title.replace(/\s+/gu,' ').trim()).slice(0,120).join('');
        }
        window.webkit?.messageHandlers?.atlasNotification?.postMessage(payload);
      }
    }
    seen=true;
  }
  let pendingOverview;
  async function dashboard(force=true) {
    clearTimeout(pendingOverview);
    if(paused())return overview;
    const generation=revision;
    const box=await call('dashboard');
    if(generation!==revision||paused())return overview;
    const changed=overview && JSON.stringify(overview.projects)!==JSON.stringify(box.projects);
    const hash=JSON.stringify([box.profile,box.jobs,box.inbox,box.activity,box.projects,box.status,box.rooms?.map(r=>r.progress)]);
    overview=box;
    profile(box.profile);if(services.notifications&&services.team)notify(box);
    if(force||hash!==dashboard.last) {
      dashboard.last=hash;
      workspace?.update(roomState,box);
      window.dispatchEvent(new CustomEvent('atlas-dashboard',{detail:box}));
    }
    if(changed&&onHub)window.dispatchEvent(new Event('atlas-library-reload'));
    return box;
  }
  // WebKit cancels a pending click if a refresh replaces the text node under the pointer.
  function setText(node,value) {
    if(node.textContent===(node.translate?window.atlasLanguage.t(value):value))return;
    if(node.firstChild)node.firstChild.data=value;
    else node.append(value);
  }
  let panel,main,drawer,openTab='chat',roomState,chat,localKeyName,positionTimer;
  let inspector,unread,peer,presence='',lastMouse=0;
  const tabNames={chat:'Чат',jobs:'Задачи',element:'Свойства'};
  const tabEnabled=key=>key==='chat'?services.discussions:key==='jobs'?services.tasks:key==='element';
  const firstTab=()=>Object.keys(tabNames).find(tabEnabled);
  openTab=firstTab();
  const tabs=new Map();
  function renderInspector() {
    if(!inspector||inspector.hidden)return;
    const selected=window.atlasCanvas.selection();
    const control=button(selected.inspecting?'Отменить выбор':'Выбрать элемент',()=>window.atlasCanvas.inspect(),'at-primary');
    const title=raw(selected.title||'','h3'),titlebar=el('div','at-row');
    titlebar.append(title,control);
    const sheet=el('div','at-vstack');
    sheet.append(titlebar);
    if(!selected.id)sheet.append(el('p','at-hint','Выберите кадр или укажите элемент на холсте.'));
    else {
      const tree=window.atlasCanvas.inspectTree(selected.id);
      const outline=el('div','at-tree');outline.setAttribute('aria-label','Элементы экрана');
      const target=selected.element;
      for(const row of tree){
        const b=button('',()=>window.atlasCanvas.focus(selected.id,row.selector));
        b.append(raw(row.label||row.selector));b.title=row.selector;
        b.setAttribute('aria-pressed',String(target?.selector===row.selector));
        b.style.paddingInlineStart=(10+Math.min(7,row.depth)*12)+'px';outline.append(b);
      }
      if(tree.length)sheet.append(outline);
      if(target){
        const dl=el('dl','at-properties'),css=target.css;
        const values=[['Размер',css.width+' × '+css.height],['Шрифт',css['font-family']],
          ['Кегль',css['font-size']],['Начертание',css['font-weight']],['Внутри',css.padding],
          ['Снаружи',css.margin],['Цвет',css.color],['Фон',css['background-color']]];
        for(const [label,value] of values)if(value)dl.append(el('dt','',label),raw(value,'dd'));
        const details=el('details','at-source');details.open=true;
        const code=target.html+'\n\n'+target.selector+' {\n'+Object.entries(css).map(([k,v])=>'  '+k+': '+v+';').join('\n')+'\n}';
        details.append(el('summary','','Код элемента'),raw(code,'pre'),button('Скопировать код',()=>copy(code),'at-line'));
        sheet.append(el('h3','','Свойства'),dl,details);
      }
      const tools=el('div','at-row');
      if(services.discussions)tools.append(button('Обсудить',()=>discuss(false),'at-line'));
      if(services.ask)tools.append(button('Спросить ИИ',()=>discuss(true),'at-primary'));
      if(tools.children.length)sheet.append(tools);
    }
    const outline=inspector.querySelector('.at-tree');
    const scroll=outline?.scrollTop||0;
    const focused=outline?.contains(document.activeElement)?document.activeElement.title:null;
    inspector.replaceChildren(sheet);
    const tree=inspector.querySelector('.at-tree');
    if(tree){
      tree.scrollTop=scroll;
      if(focused)[...tree.children].find(n=>n.title===focused)?.focus({preventScroll:true});
    }
  }
  async function copy(value) {
    await navigator.clipboard.writeText(value);tell('Скопировано');
  }
  function frameLink(id) {
    const board=current();
    if(!services.team||!board.startsWith('shared-'))return '';
    const target=new URLSearchParams({board,frame:id});
    const selected=window.atlasCanvas.selection();
    if(selected.id===id&&selected.element?.selector)target.set('element',selected.element.selector);
    return 'atlas://frame#'+target;
  }
  function selectTab(key,active=true) {
    if(!tabs.has(key)||!tabEnabled(key))return;
    openTab=key;
    for(const [name,b] of tabs)b.setAttribute('aria-selected',String(name===key));
    inspector.hidden=key!=='element';
    main.hidden=key==='element';
    if(key==='element')renderInspector();else chat?.tab(key);
    if(active)tabs.get(key)?.focus({preventScroll:true});
  }
  function toggle(open,tab=openTab) {
    if(!panel)return;
    if(!tabEnabled(tab))tab=firstTab();
    panel.hidden=!open;
    drawer.setAttribute('aria-expanded',String(open));
    if(open){
      selectTab(tab);
      if(!motionPreference.matches)panel.animate([{transform:'translateX(12px)',opacity:.5},{transform:'none',opacity:1}],{duration:170,easing:'cubic-bezier(.16,1,.3,1)'});
      if(innerWidth<1010&&!byId('side').hidden)setNav(false);
    }else drawer.focus();
    try {sessionStorage.setItem(localKeyName,open?tab:'');}catch{}
  }
  function discuss(ask){
    if(ask&&!services.discussions){if(services.ask)chat.askSelection();return;}
    if(!services.discussions||ask&&!services.ask)return;
    toggle(true,'chat');
    chat?.discuss(ask);
  }
  function updatePeer(info) {
    const value=info?.presence;
    const mark=JSON.stringify(value);
    if(mark!==presence){
      presence=mark;
      if(value)setText(peer.lastChild,String(value.name||'').slice(0,80));
    }
    if(!value||value.page!==window.atlasCanvas.selection().page||
       !Number.isFinite(value.x)||!Number.isFinite(value.y)){peer.hidden=true;return;}
    peer.hidden=false;
    peer.style.transform='translate('+value.x+'px,'+value.y+'px) scale('+(1/camera.k)+')';
    clearTimeout(positionTimer);positionTimer=setTimeout(()=>{peer.hidden=true;},10000);
  }
  let latestRead;
  function updateBoard(){
    const read={};
    latestRead=read;
    read.done=loadState(read);
    return read.done;
  }
  async function loadState(read){
    if(!panel||!current()||paused())return;
    const board=current(),generation=revision;
    const result=await call('state',{board});
    if(generation!==revision||paused())return;
    if(current()!==board)return;
    // Navigation must wait for the state actually rendered, including a concurrent refresh.
    if(read!==latestRead)return latestRead.done;
    const info=result.room;
    if(services.team&&info&&!document.hidden){
      await host.syncBoard(true);
      if(generation!==revision||paused())return;
      await host.sharedChoices();
      if(generation!==revision||paused())return;
      if(current()!==board)return;
      if(read!==latestRead)return latestRead.done;
    }
    if(!watching&&roomState&&roomState.feed.at(-1)?.seq!==result.feed.at(-1)?.seq)dashboard(false).catch(report);
    roomState=result;
    const count=window.atlasScope.count(result.jobs);
    if(services.tasks)setText(tabs.get('jobs'),tabNames.jobs+(count?'  '+count:''));
    const label=byId('teamServer');
    if(info){
      label.hidden=!services.team;
      const transfer=window.atlasConnect?.transferLabel(info);
      const sync=window.atlasConnect?.syncLabel(info);
      const title=transfer||(info.state==='revoked'?'Доступ отозван':info.issue==='paused'?'Передача приостановлена':info.error?'Нет связи':info.state!=='active'?'Подключение':
        info.delivery?.state==='blocked'||info.delivery?.state==='local'?sync:info.queued?'В очереди: '+info.queued:info.connection==='online'?sync||'Служба на связи':'Соединяемся…');
      label.classList.toggle('at-transfer',!!transfer);
      setText(label,title);
      const route=window.atlasPreferences.internet;
      label.title=transfer||info.error||sync||(route.isInternet(info.server)?window.atlasLanguage.t('Через интернет')+' · '+route.ownerId(info.server):info.server);
      label.classList.toggle('at-alert',!transfer&&(!!info.error||info.delivery?.state==='blocked'));
      if(services.team)updatePeer(info);
      const viewer=info.role==='viewer'||info.state==='revoked';
      document.body.classList.toggle('team-readonly',viewer);
      if(viewer&&!transfer&&!info.error&&!sync)setText(label,info.state==='revoked'?'Доступ отозван':'Только просмотр');
      for(const id of ['add','addPage','removeScreen','reflow'])if(byId(id))byId(id).disabled=viewer;
      byId('bridgeAction').hidden=true;
    }
    unread.hidden=!panel.hidden||!overview?.inbox.some(e=>e.board===board&&e.unread);
    chat?.update(result);
    workspace?.update(result,overview);
  }
  function resizePanel(grip){
    const resize=width=>{
      const w=Math.min(innerWidth*.52,Math.max(330,width));
      panel.style.setProperty('--at-w',w+'px');
      grip.setAttribute('aria-valuenow',String(Math.round(w)));
      try{localStorage.setItem('atlas-pane-width',String(w));}catch{}
    };
    const saved=Number(localStorage.getItem('atlas-pane-width'));
    if(saved)resize(saved);
    grip.onpointerdown=e=>{
      if(innerWidth<800)return;
      e.preventDefault();grip.setPointerCapture(e.pointerId);
      grip.onpointermove=event=>resize(innerWidth-event.clientX);
      grip.onpointerup=grip.onpointercancel=()=>{grip.onpointermove=null;};
    };
    grip.onkeydown=e=>{
      if(e.key==='ArrowLeft'||e.key==='ArrowRight'){
        e.preventDefault();resize(panel.offsetWidth+(e.key==='ArrowLeft'?20:-20));
      }
    };
  }
  function mount() {
    if(panel||onHub||standaloneArtifact||!current()||!stage.isConnected||!window.createTeamChat)return;
    const invite=button('Пригласить',()=>open('share',{id:current()}),'action');
    invite.id='teamInvite';
    const settings=button('',()=>preferences('appearance'),'iconbtn');
    settings.id='teamSettings';settings.title='Настройки';settings.setAttribute('aria-label','Настройки');
    settings.append(toolIcon('sliders-horizontal'));
    drawer=button(tabNames[openTab],()=>toggle(panel.hidden),'action');
    drawer.id='teamToggle';drawer.setAttribute('aria-controls','teamPanel');drawer.setAttribute('aria-expanded','false');
    unread=el('i','at-unread');unread.hidden=true;drawer.append(unread);
    const label=button('',()=>open('status',{id:current()}),'at-status');
    label.id='teamServer';label.hidden=true;
    byId('add').before(label,invite,drawer);
    document.querySelector('body>header .menu').after(settings);
    const menu=document.querySelector('body>header .dropdown');
    const shortcut=button('Пригласить коллегу',()=>open('share',{id:current()}));
    const prefs=button('Настройки Атласа',()=>preferences('appearance'));
    menu.prepend(shortcut,prefs);shortcut.hidden=!services.team;
    panel=el('section','team-panel');panel.id='teamPanel';panel.hidden=true;
    panel.setAttribute('aria-label',services.discussions?'Обсуждения и свойства':tabNames[openTab]);
    const top=el('div','at-tabs'),grip=el('div','at-resize');
    grip.tabIndex=0;grip.setAttribute('role','separator');grip.setAttribute('aria-label','Ширина панели');
    grip.setAttribute('aria-orientation','vertical');grip.setAttribute('aria-valuemin','330');
    top.setAttribute('role','tablist');
    for(const [key,name] of Object.entries(tabNames)){
      const tab=button(name,()=>selectTab(key));tab.setAttribute('role','tab');tab.id='at-'+key;
      tabs.set(key,tab);top.append(tab);tab.hidden=!tabEnabled(key);
    }
    const exit=button('×',()=>toggle(false),'at-x');exit.setAttribute('aria-label','Закрыть панель');
    top.append(exit);main=el('div','at-content');inspector=el('div','at-inspector');
    panel.append(grip,top,main,inspector);stage.after(panel);resizePanel(grip);
    peer=el('span','at-peer');peer.hidden=true;peer.append(raw('','span'));if(services.team)world.append(peer);
    localKeyName='atlas-team-pane:'+current();
    const hash=new URLSearchParams(location.hash.slice(1));
    chat=window.createTeamChat(main,controls);
    const initial=hash.get('panel')||sessionStorage.getItem(localKeyName);
    if(tabEnabled(initial))toggle(true,initial);
    workspace=window.createAtlasWorkspace(controls);
    workspace.mode(workspace.initial?.mode||hash.get('mode')||'canvas',workspace.initial);
    if(hash.has('history'))showVersions().then(()=>{
      const id=hash.get('history');
      if(!id||id==='1')return;
      const row=[...byId('versionList').children].find(item=>item.dataset.versionId===id);
      if(!row){tell('Версия не найдена.');return;}
      row.classList.add('at-found');row.scrollIntoView({block:'center'});
      row.querySelector('button').focus({preventScroll:true});
    }).catch(report);
    let suspendedTab='',pointerEnabled=false;
    const point=e=>{
      if(paused()||!services.team||!roomState?.profile.show_cursor||roomState?.room?.state!=='active'||performance.now()-lastMouse<100||
        e.target.closest('.live-layer,.controls,.selection-tools'))return;
      lastMouse=performance.now();
      const bounds=stage.getBoundingClientRect();
      call('presence',{board:current(),point:{x:(e.clientX-bounds.left-camera.x)/camera.k,
            y:(e.clientY-bounds.top-camera.y)/camera.k,page:window.atlasCanvas.selection().page}}).catch(report);
    };
    boardServices=()=>{
      const active=services.team&&!paused();
      if(active!==pointerEnabled){
        pointerEnabled=active;
        if(active)stage.addEventListener('pointermove',point);else stage.removeEventListener('pointermove',point);
      }
      if(!active){clearTimeout(positionTimer);peer.hidden=true;peer.remove();presence='';}
      else if(!peer.isConnected)world.append(peer);
      shortcut.hidden=!services.team;
      invite.hidden=!services.team||!!roomState?.room&&roomState.room.role!=='owner';
      label.hidden=!services.team||!roomState?.room;
      for(const [key,tab] of tabs)tab.hidden=!tabEnabled(key);
      panel.setAttribute('aria-label',services.discussions?'Обсуждения и свойства':tabNames[firstTab()]);
      if(!tabEnabled(openTab)){
        if(!panel.hidden)chat.suspend();
        if(!panel.hidden&&workspace.mode()==='canvas'){
          suspendedTab=openTab;controls.showPanel('');
        }
        openTab=firstTab();
      }else if(!panel.hidden&&openTab==='element')renderInspector();
      if(suspendedTab&&tabEnabled(suspendedTab)){
        if(panel.hidden&&workspace.mode()==='canvas')controls.showPanel(suspendedTab);
        suspendedTab='';
      }
      setText(drawer,tabNames[firstTab()]);
      chat.servicesChanged();
      workspace.servicesChanged();
    };
    boardServices();
    updateBoard().then(async()=>{
      if(workspace.initial)return workspace.restore(workspace.initial);
      if(hash.has('thread')&&workspace.mode()==='chat')chat.thread(hash.get('thread'),false);
      if(hash.has('request')&&workspace.mode()==='jobs')workspace.focusRequest(hash.get('request'));
      else return workspace.locate(hash.get('event'));
    }).catch(report);
  }
  function openDeepLink() {
    const hash=new URLSearchParams(location.hash.slice(1));
    if(hash.has('invite')&&services.team){
      history.replaceState(null,'',location.pathname+location.search);
      open('join',{link:hash.get('invite')});
    }else if(hash.has('target')||hash.has('project')){
      const target=window.atlasScope.projectLink(hash,overview?.projects);
      history.replaceState(null,'',location.pathname+location.search);
      if(target)goToScene(target).catch(report);
      else tell('Нет доступа к проекту на этом Mac.');
    }
  }
  async function watch() {
    if(watching||paused()||!services.team&&!services.ask)return;
    const controller=watching=new AbortController(),{signal}=controller;
    let rev=0,pointer=0,notified=false;
    while(!signal.aborted){
      try{
        const board=current();
        const result=await call('watch',{rev,board,pointer},signal);
        if(signal.aborted)return;
        if(board!==current()){pointer=0;rev=0;continue;}
        if(services.team&&result.pointer!==undefined&&result.pointer!==pointer&&peer){
          pointer=result.pointer;updatePeer(result);
        }
        if(result.rev!==rev){
          rev=result.rev;
          if(!document.hidden&&workspace?.mode()==='canvas'&&panel.hidden){
            // Keep the active task live without transferring the whole library on each job step.
            clearTimeout(pendingOverview);
            pendingOverview=setTimeout(()=>dashboard(false).catch(report),750);
          }else await dashboard(false);
          if(!signal.aborted&&!onHub&&!document.hidden)await updateBoard();
        }
        notified=false;
      }catch(error){
        if(signal.aborted)return;
        if(!notified&&!dead){tell('Нет связи с приложением Атласа. Повторяем подключение…');notified=true;}
        await new Promise(resolve=>{
          const finish=()=>{clearTimeout(timer);signal.removeEventListener('abort',finish);resolve();};
          const timer=setTimeout(finish,2000);
          signal.addEventListener('abort',finish,{once:true});
        });
      }
    }
  }
  const featureKey=()=>[services.team,services.discussions,services.tasks,services.assistants,services.tools,paused()].join(',');
  let features=featureKey();
  function reconcile(){
    if(!services.notifications||!services.team){seen=false;mentioned.clear();}
    const next=featureKey();
    if(features===next)return;
    features=next;
    ++revision;clearTimeout(pendingOverview);
    if(paused()||!services.team&&!services.ask){
      watching?.abort();watching=null;
    }
    boardServices?.();
    if(paused()||refreshPending)return;
    refreshPending=true;
    queueMicrotask(()=>{
      refreshPending=false;
      if(paused())return;
      watch();
      Promise.all([dashboard(false),updateBoard()]).catch(report);
    });
  }
  function assertAccess(board){
    const p=overview?.projects.find(p=>p.board===board);
    if(!board||(p&&!window.atlasScope.available(p))||
       (board.startsWith('shared-')&&!p&&board!==current())||
       (board===current()&&roomState?.room&&!window.atlasScope.available(roomState.room))){
      throw Error('Проект больше недоступен.');
    }
  }
  function openRequest(board,id){
    assertAccess(board);
    if(!services.tasks)return;
    if(board===current()){
      workspace.mode('jobs');
      return workspace.focusRequest(id);
    }
    const hash=new URLSearchParams({mode:'jobs',request:id});
    if(!onHub)saveView(true);
    return goToScene(linkPath(board)+'#'+hash,Promise.all([saveQueue,writeQueue]));
  }
  async function navigate(board,mode,event='',anchor=null,thread=''){
    assertAccess(board);
    if(mode==='chat'&&!services.discussions||mode==='jobs'&&!services.tasks)return;
    if(board===current()){
      workspace.mode(mode);
      if(mode==='chat'&&thread)chat.thread(thread,false);
      if(mode==='canvas'&&anchor?.id&&!window.atlasCanvas.focus(anchor.id,anchor.selector))tell('Элемент не найден в этой версии экрана.');
      return workspace.locate(event);
    }
    const hash=new URLSearchParams({mode});
    if(event)hash.set('event',event);
    if(thread)hash.set('thread',thread);
    if(anchor?.id){
      hash.set('frame',anchor.id);
      if(anchor.selector)hash.set('element',anchor.selector);
    }
    if(!onHub)saveView(true);
    await goToScene(linkPath(board)+'#'+hash,Promise.all([saveQueue,writeQueue]));
  }
  async function reveal(id){
    if(!services.discussions)return;
    if(panel.hidden||openTab!=='chat')toggle(true,'chat');
    await updateBoard();
    return chat.locate(id);
  }
  function inplaceActions(proposal,modal){
    const board=current(),a=proposal.anchor,bar=el('div','at-actions live-undo');
    const before=proposal.before,after=a?.snapshot;
    if(!before||!after){
      bar.append(el('small','at-hint','Эта редакция недоступна на данном Mac.'));
      return bar;
    }
    const compare=button('До и после',async()=>{
      const [old,next]=await Promise.all([before,after].map(version=>call('previous',{board,version})));
      if(board!==current()||!bar.isConnected)return;
      modal?.close();
      const t=window.atlasLanguage.t;
      const previous=t('До')+' · '+t('Исходный');
      const updated=t('После')+' · '+(proposal.label||t('Изменить на месте'));
      openCompare({pkg:old.package,notes:old.notes,id:a.id,caption:previous,locked:true},
        {pkg:next.package,notes:next.notes,id:a.id,caption:updated,locked:true},
        {label:workspace.mode()==='chat'?'К диалогу':workspace.mode()==='jobs'?'К задаче':'На холст'});
    },'at-link live-action');
    compare.prepend(window.atlasScope.icon('git-compare-arrows'));bar.append(compare);
    if(roomState?.room?.role==='viewer'||!window.atlasScope.available(roomState?.room||roomState))return bar;
    const restore=button('Вернуть исходный',async()=>{
      const confirm=dialog('Вернуть исходный экран?'),error=el('small','at-problem');
      confirm.append(raw(a.title||a.id,'strong'),el('p','','Вернётся только этот экран. Текущая версия останется в истории.'));
      const proceed=button('Вернуть исходный',async()=>{
        try{
          await call('restore_inplace',{board,id:proposal.id});
          confirm.close();modal?.close();restore.disabled=true;
          await host.syncBoard(true);await updateBoard();
          tell('Исходный экран восстановлен.');
        }catch(e){error.textContent=e.message;proceed.disabled=true;}
      },'at-primary');
      confirm.append(error,proceed);confirm.showModal();
    },'at-link live-action');
    restore.classList.add('live-restore');
    restore.disabled=roomState.feed.some(e=>e.restored===proposal.id);
    bar.append(restore);return bar;
  }
  const controls={call,open,preferences,current,button,dialog,raw,selectTab,copy,updateBoard,dashboard,navigate,openRequest,inplaceActions,
    focusRequest:id=>workspace.focusRequest(id),pair:id=>workspace?.pair(id),icon:name=>workspace.icon(name),mode:key=>workspace?.mode(key),ask:event=>chat.ask(event),job:id=>chat.job(id),decision:a=>chat.decision(a),
    thread:(id,focus)=>chat.thread(id,focus),bindMentions:input=>chat.bindMentions(input),locate:id=>chat.locate(id),
    askSelection:()=>chat.askSelection(),attachScreen:id=>chat.attachScreen(id),
    chatPosition:()=>chat.position(),restoreChat:(id,saved)=>chat.restore(id,saved),
    beforeThread:id=>workspace?.changeThread(id),
    drawer:()=>panel.hidden?'':openTab,
    showPanel:key=>{
      if(!tabEnabled(key))key='';
      panel.hidden=!key;
      drawer.setAttribute('aria-expanded',String(!!key));
      if(key)selectTab(key,false);
    },
    state:()=>roomState,selection:()=>window.atlasCanvas.selection()};
  if(onHub)addEventListener('hashchange',openDeepLink);
  addEventListener('atlas-dashboard-refresh',()=>dashboard().catch(report));
  addEventListener('atlas-selection',()=>{
    if(!panel){if(window.createTeamChat)mount();return;}
    if(services.team&&peer&&!peer.isConnected&&!paused())world.append(peer);
    if(!panel.hidden&&openTab==='element')renderInspector();
    if(services.discussions)chat.selection();workspace?.selection();
  });
  addEventListener('atlas-discuss',e=>discuss(e.detail?.ask));
  addEventListener('atlas-services-changed',reconcile);
  addEventListener('atlas-page-paused',reconcile);
  addEventListener('pagehide',()=>{dead=true;reconcile();});
  addEventListener('pageshow',()=>{if(dead){dead=false;reconcile();}else watch();});
  document.addEventListener('visibilitychange',()=>{
    if(!document.hidden)Promise.all([dashboard(),updateBoard()]).catch(report);
  });
  document.addEventListener('DOMContentLoaded',()=>{
    if(onHub)dashboard().then(()=>{
      // On first load the wizard previews an invitation and resumes setup after the device check.
      if(!services.lessons||!window.createAtlasSetup||!new URLSearchParams(location.hash.slice(1)).has('invite'))openDeepLink();
    }).catch(report);
    else {mount();dashboard().catch(report);}
    watch();
  });
  function chooseVariant(id){
    if(!current()?.startsWith('shared-'))return false;
    if(!services.tasks){tell('Включите плагин «Задачи», чтобы сохранить решение.');return true;}
    if(!chat||!roomState?.room||roomState.room.role==='viewer'||roomState.room.state==='revoked')tell('Эта доска доступна только для чтения.');
    else chat.decision({id}).catch(report);
    return true;
  }
  const createQueue=(container,create)=>window.createAtlasTasks(container,{...controls,icon:window.atlasScope.icon,create});
  return {open,dashboard,frameLink,mount,chooseVariant,reveal,openPin:args=>workspace?.openPin?.(args),canvasWidth:()=>workspace?.canvasWidth?.(),createQueue,overview:()=>overview};
})();
