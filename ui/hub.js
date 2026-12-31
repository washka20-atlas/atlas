'use strict';

window.createAtlasHub = function (hub) {
  const icons = {
    moon:'M21 13A9 9 0 0 1 11 3a9 9 0 1 0 10 10Z',
    sun:'M17 12a5 5 0 1 1-10 0 5 5 0 1 1 10 0M12 2v2M12 20v2M2 12h2M20 12h2M5 5l1 1M18 18l1 1M5 19l1-1M18 6l1-1',
    chat:'M4 3h12a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H8l-6 4V5a2 2 0 0 1 2-2z M22 8v14l-5-3h-6',
    rows:'M8 5h13M8 12h13M8 19h13 M3 5h.2M3 12h.2M3 19h.2',
    open:'M6 18 18 6 M7 6h11v11',
    pane:'M4 4h16a1 1 0 0 1 1 1v14a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1V5a1 1 0 0 1 1-1zM15 4v16',
    learn:'M3 5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2v11a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z M10 7l5 3.5-5 3.5z M12 18v3M7 21h10',
    laptop:'M4 5h16v12H4z M2 20h20',
    team:'M11 8a4 4 0 1 1-8 0 4 4 0 0 1 8 0 M1 21v-1a6 6 0 0 1 12 0v1 M16 4a4 4 0 0 1 0 8 M17 15a6 6 0 0 1 6 6',
    home:'M3 3h7v7H3z M14 3h7v7h-7z M3 14h7v7H3z M14 14h7v7h-7z',
    inbox:'M3 13 6 5h12l3 8v7H3z M3 13h5l2 3h4l2-3h5',
    work:'M5 3h14a2 2 0 0 1 2 2v14a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2 M7 12l3 3 7-7',
    folder:'M3 6a2 2 0 0 1 2-2h4l2 3h8a2 2 0 0 1 2 2v9a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z M3 10h18',
    file:'M6 3H15l4 4v14H5V3z M14 3v5h5 M9 12h6 M9 16h6',
    trash:'M3 6h18 M9 6V3h6v3 M5 6l1 15h12l1-15 M10 10v7m4-7v7',
    helpers:'M12 2c1 6 4 9 10 10-6 1-9 4-10 10-1-6-4-9-10-10 6-1 9-4 10-10Z',
    settings:'M3 6h6m4 0h8M3 12h12m4 0h2M3 18h3m4 0h11 M9 4v4m10 2v4M6 16v4',
    next:'M9 5l7 7-7 7',close:'M5 5l14 14 M5 19 19 5',join:'M10 14a5 5 0 0 0 7 0l3-3a5 5 0 0 0-7-7l-2 2 M14 10a5 5 0 0 0-7 0l-3 3a5 5 0 0 0 7 7l2-2'
  };
  function icon(id) {
    const out=svg('svg'), path=svg('path');
    out.setAttribute('viewBox','0 0 24 24');out.classList.add('hub-icon');out.setAttribute('aria-hidden','true');
    path.setAttribute('d',icons[id]);out.append(path);return out;
  }
  function button(label,fn,cls='') {
    const b=el('button',cls,label);b.type='button';b.onclick=guarded(fn);return b;
  }
  function link(label,url,cls='') {
    const a=el('a',cls,label);a.href=url;return a;
  }
  function load(key,initial) {
    try{return JSON.parse(localStorage.getItem('atlas-'+key))??initial;}catch{return initial;}
  }
  function remember(key,value) {
    try {localStorage.setItem('atlas-'+key, JSON.stringify(value));} catch {tell('Настройки доступны только в этом окне.');}
  }

  const desktop=!!window.atlasHost;
  const services=window.atlasScope?.services||{team:desktop,discussions:desktop,tasks:desktop,assistants:desktop,inbox:desktop,lessons:desktop};
  const summaryEnabled=()=>services.inbox&&prefs.inbox!==false||services.tasks&&prefs.work!==false;
  const allowedSection=id=>window.atlasScope?.sectionEnabled(id)??!['work','chat','inbox'].includes(id);
  const endpoint='layouts?id=atlas-library-prefs';
  const prefs=load('home-prefs',{}), pinned=new Set(load('pinned',[])),covers=Object.assign(Object.create(null),load('covers',{}));
  let api,last,recent,section='home',active=[],kind='all',team={inbox:[],jobs:[],projects:[],activity:[]};
  let setup,firstLoad=true,layoutWrites=Promise.resolve();
  const key=r=>r.metaId||r.id;
  const pkg=r=>r?.preview||r?.package;
  const shared=r=>key(r).startsWith('shared-');
  const collab=()=>window.atlasCollab;
  const teamPage=(name,row)=>collab()?collab().open(name,row):tell('Откройте Атлас для Mac, чтобы настроить совместную работу.');
  const room=r=>team.rooms?.find(p=>p.board===key(r));
  const isExample=r=>!r.metaId&&r.id.startsWith('disk:examples/');
  const isOwn=r=>!!r.metaId||(!isExample(r)&&r.id!=='disk:index.html'&&(r.id!=='board:atlas-desktop-workspace'||r.count>0));
  const isUnread=r=>team.inbox.some(i=>i.unread&&i.board===key(r));
  const project=r=>team.projects.find(p=>p.board===key(r))||{title:r.title,board:key(r)};
  const repeated=new Set();
  const identity=r=>desktop&&r.kind==='board'&&(shared(r)||repeated.has(r.title))?
    window.atlasScope.kind(project(r)):'';
  let feed,scope='',pendingRestore;
  const style=el('link');style.rel='stylesheet';style.href=new URL('ui/hub.css',libraryURL);document.head.append(style);
  hub.innerHTML=`
    <nav class="hub-rail" aria-label="Рабочее пространство">
      <div class="rail-top">
        <button class="brand hub-brand" aria-label="Атлас, на главную"><span class="mark" aria-hidden="true"></span><span>Атлас</span></button>
        <button id="hub-collapse" aria-label="Свернуть меню" title="Свернуть меню"></button>
      </div>
      <label class="search"><input id="libquery" type="search" aria-label="Поиск по названию" placeholder="Поиск"><kbd>⌘ K</kbd></label>
      <div class="rail-scroll">
        <div id="hub-nav"></div>
        <div id="hub-kinds"></div>
        <section class="hub-pins"><h2>Закреплено</h2><div id="hub-pins"></div></section>
      </div>
      <div id="hub-tools"></div><button id="hub-profile"></button>
    </nav>
    <div class="hub-pane">
      <header class="libbar">
        <button id="hub-drawer" aria-label="Меню рабочего пространства" aria-expanded="false"></button>
        <div id="hub-tabs"><button id="hub-tab-home">Рабочий стол</button><div id="hub-open"></div><button id="hub-search" title="Открыть проект или найти экран" aria-label="Открыть проект или найти экран"></button></div>
        <label class="libappearance"><select data-atlas-appearance aria-label="Тема интерфейса"><option value="system">Авто</option><option value="light">Светлая</option><option value="dark">Тёмная</option></select></label>
        <label class="liblanguage"><select data-atlas-language aria-label="Язык интерфейса"><option value="system">Авто</option><option value="ru" lang="ru" translate="no">Русский</option><option value="en" lang="en" translate="no">English</option></select></label>
        <button id="hub-customize" title="Настроить вид" aria-label="Настроить вид"></button>
        <button id="hub-pane-toggle" aria-controls="hub-summary"></button>
      </header>
      <div class="hub-body">
        <div class="libwrap">
          <section id="hub-home"><h1>Проекты</h1>
            <div class="hub-actions">
              <details id="hub-files"><summary><span>Импорт</span></summary><div id="hub-imports"><button id="libimport">Импорт HTML</button></div></details>
              <button id="libnew" class="primary"><span>Создать холст</span></button>
            </div>
          </section>
          <section id="hub-stream" hidden></section>
          <section id="hub-hits" hidden aria-label="Результаты поиска"></section>
          <section id="hub-catalog">
            <div class="libtools">
              <div class="libtabs" aria-label="Тип элемента"></div>
              <div class="right">
                <select id="hub-sort" aria-label="Сортировка"><option value="time">По изменению</option><option value="name">По названию</option><option value="unread">Сначала непрочитанные</option></select>
                <button id="libview" class="libview"></button>
              </div>
            </div>
            <p id="libstats"></p>
            <div id="libresults"></div>
            <div id="hub-recent"></div>
            <div id="hub-training"></div>
          </section>
        </div>
        <section id="hub-summary" aria-label="Сводка" hidden></section>
      </div>
    </div>
    <input hidden type="file" id="libfiles" accept=".htm,.html" multiple>
    <dialog id="libdialog"><form><h2>Новый холст</h2><label>Название<input name="title" maxlength="160" required autocomplete="off"></label>
      <div class="libactions"><button type="button" class="cancel">Отмена</button><button class="primary">Создать</button></div></form></dialog>`;
  const home=hub.querySelector('#hub-home'), hits=hub.querySelector('#hub-hits'), catalog=hub.querySelector('#hub-catalog');
  const stream=hub.querySelector('#hub-stream'),summary=hub.querySelector('#hub-summary');
  if(desktop)hub.querySelector('.liblanguage').remove();
  const files=hub.querySelector('#hub-files'), rail=hub.querySelector('.hub-rail'),drawer=hub.querySelector('#hub-drawer');
  const sort=hub.querySelector('#hub-sort'),search=hub.querySelector('.search');
  const narrow=matchMedia('(max-width:799px)'),medium=matchMedia('(max-width:1039px)');
  const tabs=new Set();
  try{for(const id of JSON.parse(sessionStorage.getItem('atlas-hub-tabs')||'[]'))tabs.add(id);}catch{}
  const sections=window.atlasScope?.sections||[['folder','Проекты'],['inbox','Входящие'],['chat','Диалоги'],['work','Задачи'],['screens','Все экраны']];
  function matches(row,q){
    return row.title.toLocaleLowerCase().includes(q.trim().toLocaleLowerCase());
  }
  function inScope(row,filterKind){
    if(filterKind==='trash')return row.trashed;
    if(row.trashed)return false;
    if(filterKind==='shared')return shared(row);
    if(filterKind==='personal')return !shared(row);
    return filterKind==='all'||filterKind===row.kind;
  }
  function ordered(rows){
    if(sort.value==='name')return rows.sort((a,b)=>a.title.localeCompare(b.title,document.documentElement.lang));
    if(sort.value==='unread')return rows.sort((a,b)=>Number(isUnread(b))-Number(isUnread(a)));
    return rows;
  }
  function select(rows,filterKind,q){
    if(!api.driver||!api.driver.active)return ordered(rows.filter(row=>inScope(row,filterKind)&&matches(row,q)));
    const ids=api.driver.select(rows.map(row=>({id:row.id,title:row.title,kind:row.kind,trashed:row.trashed,
      shared:shared(row),unread:isUnread(row)})),filterKind,q,sort.value);
    const index=new Map(rows.map(row=>[row.id,row]));
    const selected=[...new Set(ids)].map(id=>index.get(id)).filter(Boolean);
    // The host checks destructive scope independently of the plugin's result.
    if(filterKind!=='trash')return selected.filter(row=>inScope(row,filterKind));
    const type=api.driver.filter;
    return selected.filter(row=>row.trashed&&matches(row,q)&&(type==='all'||type===row.kind));
  }
  let screenVisits=[];
  function recentScreens(){
    const local=load('recent-screens',[]);
    if(!Array.isArray(local))return screenVisits;
    const merged=[...screenVisits,...local.filter(i=>typeof i?.board==='string'&&typeof i.screen==='string'&&Number.isSafeInteger(i.time))];
    const latest=new Map();
    for(const visit of merged.sort((a,b)=>b.time-a.time)){
      const id=JSON.stringify([visit.board,visit.screen]);
      if(!latest.has(id))latest.set(id,visit);
    }
    return [...latest.values()].slice(0,8);
  }
  async function restore(){
    if(!desktop)return;
    try{
      const data=(await window.atlasHost.api(endpoint)).value||{};
      const {pinned:ids,covers:custom,recentScreens:saved=[],...rest}=data;
      screenVisits=saved;
      const merged=recentScreens();
      if(JSON.stringify(saved)!==JSON.stringify(merged))saveSettings({recentScreens:merged});
      screenVisits=merged;
      Object.assign(prefs,rest);
      if(ids){pinned.clear();for(const id of ids)pinned.add(id);}
      if(custom)Object.assign(covers,custom);
    }catch{tell('Не удалось загрузить вид библиотеки.');}
  }
  const unsaved=new Set();
  function saveSettings(fields){
    if(desktop)layoutWrites=layoutWrites.then(async()=>{
      try{
        await window.atlasHost.api(endpoint,fields);
        for(const key of Object.keys(fields))unsaved.delete(key);
      }catch{
        for(const key of Object.keys(fields))unsaved.add(key);
        tell('Не удалось сохранить вид библиотеки.');
      }
    });
  }
  function applyPrefs(fields){
    Object.assign(prefs,fields);
    remember('home-prefs',prefs);saveSettings(fields);
  }
  function saveTabs(){
    try{sessionStorage.setItem('atlas-hub-tabs',JSON.stringify([...tabs]));}catch{}
  }
  function labelRail(){
    for(const node of rail.querySelectorAll('button:not(.hub-brand,#hub-collapse,#hub-profile)')){
      node.title=node.textContent.trim();
    }
  }
  function closeRail() {
    hub.classList.remove('rail-open');drawer.setAttribute('aria-expanded','false');
  }
  function setSummary(show){
    const visible=desktop&&show&&['home','library'].includes(section)&&kind!=='trash'&&!api.query.value.trim()&&summaryEnabled();
    summary.hidden=!visible;
    hub.classList.toggle('has-summary',visible);
    const toggle=byId('hub-pane-toggle');
    toggle.hidden=!desktop||!services.inbox||kind==='trash'||!['home','library'].includes(section)||!!api.query.value.trim();
    const label=visible?'Скрыть сводку':'Показать сводку';
    toggle.title=label;toggle.setAttribute('aria-label',label);
    toggle.setAttribute('aria-expanded',String(visible));
  }
  function layout(){
    const compact=!narrow.matches&&prefs.compact===true;
    hub.classList.toggle('compact-rail',compact);
    const collapse=byId('hub-collapse'),label=compact?'Развернуть меню':'Свернуть меню';
    collapse.title=label;collapse.setAttribute('aria-label',label);collapse.setAttribute('aria-expanded',String(!compact));
    if(narrow.matches||compact)byId('hub-tabs').after(search);
    else byId('hub-collapse').parentElement.after(search);
    closeRail();
    setSummary(!medium.matches&&prefs.summary!==false);
  }
  function enabledRoute(page,filter=kind){
    if(page==='empty')return false;
    if(page==='library')return allowedSection(['board','artifact','trash'].includes(filter)?filter:'home');
    return allowedSection(page);
  }
  function switchTo(page) {
    if(!enabledRoute(page)){
      const first=sections.find(([key])=>allowedSection(key))?.[0];
      const filter=!first&&['board','artifact','trash'].find(allowedSection);
      page=first==='folder'?'home':first||(filter?'library':'empty');
      kind=filter||'all';api.setFilter(kind);
    }
    section=page;
    closeRail();
    try {sessionStorage.setItem('atlas-hub-section',page);}catch{}
    for(const node of hub.querySelectorAll('#hub-nav button')) {
      const current=node.dataset.nav===page||(node.dataset.nav==='folder'&&['home','library'].includes(page)&&['all','personal','shared'].includes(kind));
      if(current)node.setAttribute('aria-current','page');else node.removeAttribute('aria-current');
    }
    const searching=!!api.query.value.trim(),custom=page==='empty'||['inbox','work','chat','screens'].includes(page)&&!searching;
    stream.hidden=!custom;catalog.hidden=custom;
    home.querySelector('.hub-actions').hidden=custom||kind==='trash';
    if(!custom||page==='screens'||page==='empty'){feed?.hide();stream.replaceChildren();}
    home.querySelector('h1').textContent=page==='empty'?'Рабочее пространство':searching?'Результаты поиска':custom?sections.find(([id])=>id===page)[1]:
      ({trash:'Корзина',board:'Холсты',artifact:'Артефакты'})[kind]||'Проекты';
    hub.classList.toggle('catalog-only',kind==='trash'||searching);
    setSummary(!medium.matches&&prefs.summary!==false);
    renderHome();
  }
  function routeData(){
    const hash=new URLSearchParams(location.hash.slice(1));
    const page=hash.get('section');
    return {section:page==='library'||sections.some(([id])=>id===page)?page:'home',
      kind:hash.get('kind')||'all',scope:hash.get('scope')||''};
  }
  function capture(){
    const focus=document.activeElement?.closest('[data-key]')?.dataset.key;
    return {section,scope,q:api.query.value,kind,top:document.body.scrollTop||scrollY,focus,feed:feed?.capture()};
  }
  function restoreRoute(data){
    const saved=data?.section?data:routeData();
    scope=saved.scope||'';pendingRestore=saved;
    api.query.value=saved.q||'';
    api.setFilter(saved.kind||'all');
    section=saved.section||'home';
    api.render();
  }
  function navigate(id,board='') {
    suspendedSection=null;
    const page=id==='folder'?'home':id;
    if(page!==section||scope!==board||api.query.value||!['all','personal','shared'].includes(kind)){
      window.atlasScope?.push(board?{section:page,scope:board}:{section:page});
    }
    api.query.value='';hits.hidden=true;pendingRestore=null;
    scope=board;api.setFilter('all');
    section=page;api.render();
    document.scrollingElement.scrollTop=0;document.body.scrollTop=0;
    const heading=home.querySelector('h1');
    heading.tabIndex=-1;heading.focus({preventScroll:true});
  }
  function menuButton(label,action) {
    const actionButton=button(label,()=>{files.open=false;return action();});
    if(label==='Войти по приглашению')actionButton.id='teamJoin';
    byId('hub-imports').append(actionButton);
  }
  function openMode(row,mode){
    navigate(mode==='jobs'?'work':'chat',key(row));
  }
  function openSection(id){navigate(id);}

  let suspendedSection;
  function refreshNavigation(){
    const nav=byId('hub-nav');
    for(const [id,title] of sections){
      const existing=nav.querySelector('[data-nav="'+id+'"]');
      if(!allowedSection(id)){existing?.remove();continue;}
      if(existing)continue;
      const b=button(title,()=>openSection(id));b.prepend(icon(id==='screens'?'file':id));b.dataset.nav=id;
      const next=sections.slice(sections.findIndex(s=>s[0]===id)+1).map(s=>nav.querySelector('[data-nav="'+s[0]+'"]')).find(Boolean);
      nav.insertBefore(b,next||null);
    }
    window.atlasExtensions?.arrange(nav);
  }
  function reconcile(){
    feed?.suspend(window.atlasPagePaused||!services.tasks);
    if(window.atlasPagePaused){stopScan();return;}
    refreshNavigation();
    for(const node of hub.querySelectorAll('[data-hub-service]'))node.hidden=!services[node.dataset.hubService];
    if(services.lessons&&!firstLoad)initSetup();
    if(suspendedSection&&enabledRoute(suspendedSection.section,suspendedSection.kind)){
      const saved=suspendedSection;suspendedSection=null;
      if(api.query.value===saved.q)restoreRoute(saved);
    }else if(!enabledRoute(section)){
      if(section!=='empty')suspendedSection??=capture();
      switchTo(section);
    }
    labelRail();updateProfile();
    setSummary(!medium.matches&&prefs.summary!==false);
    if(api.query.value)api.render();else renderHome();
  }
  function decorateFilter(b){
    if(b.dataset.filter==='board')b.prepend(icon('home'));
    if(b.dataset.filter==='artifact')b.prepend(toolIcon('scan'));
    if(b.dataset.filter==='trash')b.prepend(icon('trash'));
  }
  function start(controller) {
    api=controller;
    api.query.title='Найти проект, экран, задачу или команду';
    api.query.setAttribute('aria-description',api.query.title);
    hub.querySelector('.hub-brand').onclick=()=>navigate('home');
    const theme=hub.querySelector('.libappearance');theme.title='Тема интерфейса';
    theme.prepend(icon('moon'),icon('sun'));
    const desk=byId('hub-tab-home');
    desk.prepend(icon('home'));desk.onclick=()=>navigate('home');
    const searchButton=byId('hub-search');
    searchButton.append(toolIcon('plus'));
    searchButton.onclick=()=>{api.query.focus();api.query.select();};
    byId('hub-customize').append(toolIcon('sliders-horizontal'));
    byId('hub-customize').onclick=openSettings;
    byId('hub-collapse').append(toolIcon('panel-left'));
    byId('hub-collapse').onclick=()=>{
      if(narrow.matches){closeRail();drawer.focus();return;}
      applyPrefs({compact:!prefs.compact});layout();
    };
    byId('hub-pane-toggle').append(icon('pane'));
    byId('hub-pane-toggle').onclick=()=>{
      if(!summaryEnabled())return openSettings();
      if(!medium.matches)applyPrefs({summary:summary.hidden});
      setSummary(summary.hidden);renderHome();
    };
    files.querySelector('summary').prepend(toolIcon('folder-open'));
    if(prefs.sort)sort.value=prefs.sort;
    sort.onchange=()=>{applyPrefs({sort:sort.value});api.render();};
    refreshNavigation();
    narrow.addEventListener('change',layout);medium.addEventListener('change',layout);layout();
    if(desktop) {
      if(window.atlasExtensions){
        const commands=button('Команды',()=>{closeRail();return teamPage('commands');});
        commands.prepend(icon('rows'));
        byId('hub-tools').append(commands);
        addEventListener('atlas-layout',refreshNavigation);
      }
      for(const [id,name] of [['helpers','Помощники'],['settings','Настройки']]) {
        const b=button(name,()=>{closeRail();return teamPage(id);});b.prepend(icon(id));byId('hub-tools').append(b);
        if(id==='helpers'){b.dataset.hubService='assistants';b.hidden=!services.assistants;}
      }
      menuButton('Войти по приглашению',()=>teamPage('join'));
      byId('teamJoin').dataset.hubService='team';byId('teamJoin').hidden=!services.team;
      addEventListener('atlas-services-changed',reconcile);
      addEventListener('atlas-sections',()=>{
        stopScan();
        reconcile();
        if(!window.atlasPagePaused)api.render();
      });
      addEventListener('atlas-page-paused',reconcile);
      byId('hub-profile').onclick=()=>{closeRail();teamPage('profile');};
    } else byId('hub-profile').hidden=true;
    labelRail();
    drawer.append(toolIcon('panel-left'));
    drawer.onclick=()=>{
      const open=hub.classList.toggle('rail-open');drawer.setAttribute('aria-expanded',String(open));
      if(open)rail.querySelector('.hub-brand').focus();
    };
    document.addEventListener('keydown',e=>{
      if(e.defaultPrevented||e.isComposing||document.querySelector('dialog[open]'))return;
      if((e.metaKey||e.ctrlKey)&&e.key.toLowerCase()==='k') {
        e.preventDefault();closeRail();api.query.focus();api.query.select();
      } else if(e.key==='Escape'){
        if(hub.classList.contains('rail-open')){closeRail();drawer.focus();}
        else if(medium.matches&&!summary.hidden){setSummary(false);byId('hub-pane-toggle').focus();}
        else if(files.open){files.open=false;files.querySelector('summary').focus();}
        else if(api.query.value){api.query.value='';api.render();api.query.focus();}
      }
    });
    api.query.onkeydown=e=>{
      const first=hits.querySelector('button,a')||byId('libresults').querySelector('.libcard[href]');
      if(e.key==='Enter'){e.preventDefault();first?.click();}
      if(e.key==='ArrowDown'&&api.query.value&&first){e.preventDefault();first.focus();}
    };
    hits.onkeydown=e=>{
      const target=e.target.closest('button,a');
      if(!target||!['ArrowUp','ArrowDown'].includes(e.key))return;
      e.preventDefault();
      (e.key==='ArrowUp'?target.previousElementSibling||api.query:target.nextElementSibling||target).focus();
    };
    document.addEventListener('click',e=>{
      if(!files.contains(e.target)||e.target.closest('#hub-imports button'))files.open=false;
      if(medium.matches&&!summary.contains(e.target)&&!byId('hub-pane-toggle').contains(e.target))setSummary(false);
      if(!rail.contains(e.target)&&!drawer.contains(e.target))closeRail();
    });
    if(desktop){
      feed=window.createAtlasFeed(stream,{
        button,icon,eventTitle,open:teamPage,home:()=>api.openForm(null),navigate,
        boards:used=>active.filter(r=>r.kind==='board'&&(isOwn(r)||used.has(key(r)))).map(project),
        tone:board=>tone({id:board})
      });
      const resume=window.atlasScope.bind({capture,restore:restoreRoute,section:navigate,
        source:()=>api.query.value.trim()?'search':feed.source()||(['home','library'].includes(section)?'home':section)});
      team=collab().overview()||team;
      if(resume||new URLSearchParams(location.hash.slice(1)).has('section')){
        pendingRestore=resume?.section?resume:routeData();
        section=pendingRestore.section;scope=pendingRestore.scope||'';
        api.query.value=pendingRestore.q||'';
        api.setFilter(pendingRestore.kind||'all');
      }
    }else{
      const saved=sessionStorage.getItem('atlas-hub-section');
      if(['home','library','screens'].includes(saved))section=saved;
    }
    window.addEventListener('atlas-dashboard',e=>{
      const before=team;team=e.detail;updateProfile();
      if(api.query.value.trim()||sort.value==='unread'||before.profile?.name!==team.profile?.name||
        JSON.stringify(before.inbox)!==JSON.stringify(team.inbox)||
        JSON.stringify(before.rooms?.map(r=>[r.board,r.peer_name]))!==JSON.stringify(team.rooms?.map(r=>[r.board,r.peer_name])))api.render();
      else renderHome();
    });
    window.addEventListener('atlas-library-reload',()=>api.refresh().catch(report));
    window.addEventListener('storage',event=>{
      if(event.key==='atlas-recent-screens')renderHome();
      if(event.key==='atlas-home-prefs'){
        Object.assign(prefs,load('home-prefs',{}));
        if(prefs.sort)sort.value=prefs.sort;
        layout();api.render();
      }else if(event.key==='atlas-pinned'){
        pinned.clear();for(const id of load('pinned',[]))pinned.add(id);
        renderPins();api.render();
      }else if(event.key==='atlas-covers'){
        for(const id of Object.keys(covers))delete covers[id];
        Object.assign(covers,load('covers',{}));api.render();
      }
    });
    if(collab())collab().dashboard().catch(report);
    if(!desktop)window.addEventListener('pagehide',()=>{
      try{sessionStorage.setItem('atlas-hub-position',JSON.stringify({top:document.body.scrollTop||scrollY,q:api.query.value,focus:document.activeElement?.closest('[data-key]')?.dataset.key}));}catch{}
    });
  }
  function updateProfile() {
    if(!desktop)return;
    const name=team.profile?.name,custom=name&&name!=='Этот Mac',profile=byId('hub-profile');
    if(!profile.firstChild||profile.title!==(custom?name:'')){
      const info=el('span','hub-copy');
      info.append(custom?rawNode('strong','',name):el('strong','','Мой профиль'),el('small','','Этот Mac'));
      const avatar=el('span','hub-avatar',custom?Array.from(name)[0]:'A');
      avatar.setAttribute('aria-hidden','true');
      profile.title=custom?name:'';
      profile.replaceChildren(avatar,info,icon('next'));
    }
    for(const id of ['work','inbox','chat']) {
      const nav=hub.querySelector('[data-nav="'+id+'"]');
      if(!nav)continue;
      const count=id==='work'?window.atlasScope.count(team.jobs):id==='chat'?team.inbox.filter(i=>i.unread).length:team.inbox.length;
      const badge=nav.querySelector('small');
      if(!count){
        badge?.remove();nav.removeAttribute('aria-description');
      }else if(badge?.textContent!==String(count)){
        if(badge)badge.firstChild.data=String(count);
        else{
          const next=el('small','hub-count',String(count));
          next.setAttribute('aria-hidden','true');nav.append(next);
        }
        nav.setAttribute('aria-description',String(count));
      }
    }
  }
  function pin(row,restore) {
    const id=key(row),before=pinned.has(id),next=restore??!before;
    if(next===before)throw Error('Проект изменился в другом окне.');
    if(next)pinned.add(id);else pinned.delete(id);
    if(restore===undefined)api.offerUndo(next?'Закреплено':'Откреплено',()=>pin(row,before));
    remember('pinned',[...pinned]);saveSettings({pinned:[...pinned]});
    renderPins();api.render();api.focusActions(id);
  }
  function changeCover(row,screen,expected) {
    const id=key(row),before=covers[id];
    if(expected!==undefined&&before!==expected)throw Error('Проект изменился в другом окне.');
    if(before===screen)return;
    if(screen===undefined)delete covers[id];else covers[id]=screen;
    if(expected===undefined)api.offerUndo('Обложка изменена',()=>changeCover(row,before,screen));
    remember('covers',covers);saveSettings({covers:{...covers}});api.render();api.focusActions(id);
  }
  function renderPins() {
    if(api.driver||!allowedSection('trash'))return;
    const pins=byId('hub-pins');pins.replaceChildren();
    for(const id of pinned) {
      const row=active.find(r=>key(r)===id);if(!row)continue;
      const a=link('',api.href(row));a.title=row.title;a.translate=false;a.setAttribute('aria-label',row.title);
      a.append(letter(row),el('span','hub-name',row.title));pins.append(a);
    }
    if(!pins.children.length)pins.append(el('p','hub-quiet','Закрепляйте проекты через меню «•••».'));
  }
  function openSettings() {
    const dialog=el('dialog','hub-modal'),title=el('h2','','Настроить рабочий стол');
    title.id='hub-pref-title';dialog.setAttribute('aria-labelledby',title.id);dialog.append(title);
    for(const [id,labelText] of [['resume','Продолжить работу'],['inbox','Ждут решения'],['recent','Недавние экраны'],['work','Ход работы ИИ'],['privacy','Скрывать содержание превью']]) {
      if(!allowedSection(id))continue;
      const label=el('label','hub-toggle',labelText),input=el('input');input.type='checkbox';
      input.checked=id==='privacy'?!!prefs.privacy:prefs[id]!==false;
      input.onchange=()=>{
        applyPrefs({[id]:input.checked});
        if(id==='privacy')api.render();
      };
      label.append(input);dialog.append(label);
    }
    dialog.append(button('Готово',()=>dialog.close(),'primary'));
    dialog.onclose=()=>{dialog.remove();api.refresh().catch(report);};hub.append(dialog);dialog.showModal();
  }
  function actions(row,menu,panel) {
    function add(label,fn,service) {
      const row=button(label,()=>{menu.open=false;return fn();});
      if(service){row.dataset.hubService=service;row.hidden=!services[service];}
      panel.append(row);
    }
    if(allowedSection('trash'))add(pinned.has(key(row))?'Открепить':'Закрепить',()=>pin(row));
    if(row.kind!=='board')return;
    if(window.atlasHost) {
      add('О проекте',()=>teamPage('project',row));
      add('Открыть диалоги',()=>openMode(row,'chat'),'discussions');
      add('Задачи проекта',()=>openMode(row,'jobs'),'tasks');
      add('Пригласить…',()=>teamPage('share',row),'team');
    }
    add('Выбрать обложку…',()=>{
      const dlg=el('dialog','hub-modal');dlg.setAttribute('aria-label','Выбор обложки');
      dlg.append(el('h2','','Обложка проекта'));
      for(const screen of pkg(row)?.screens||[]) {
        const b=button(screen.title||screen.id,()=>{dlg.close();changeCover(row,screen.id);},'cover-choice');
        b.translate=false;dlg.append(b);
      }
      dlg.append(button('Закрыть',()=>dlg.close()));dlg.onclose=()=>dlg.remove();hub.append(dlg);dlg.showModal();
    });
  }
  function eventTitle(item) {
    if(item.action==='devices')return el('strong','',item.title);
    if(!['vote','proposal','conflict','rules','auto','rejected'].includes(item.kind))return rawNode('strong','',item.title);
    const [label,...rest]=item.title.split(' · ');
    const title=el('strong','',label);
    if(rest.length)title.append(' · ',rawNode('span','',rest.join(' · ')));
    return title;
  }
  const controlCache=new WeakMap();
  function controlsFor(screen,html){
    if(controlCache.has(screen))return controlCache.get(screen);
    // Detached templates keep scripts, resource loading and form values out of the index.
    const template=document.createElement('template');
    template.innerHTML=html;
    const entries=[];
    for(const n of template.content.querySelectorAll('button,a[href],label,input,select,textarea,[role=button],[role=link]')){
      if(n.closest('[hidden],[aria-hidden=true]')||n.matches('input[type=hidden],input[type=password]'))continue;
      const title=n.getAttribute('aria-label')||n.getAttribute('placeholder')||
        (n.matches('button,a,label,[role]')?[...n.childNodes].filter(c=>c.nodeType===3).map(c=>c.textContent).join(' '):'');
      const name=title.trim().replace(/\s+/g,' ').slice(0,120);
      if(name||n.id)entries.push({name:name||'#'+n.id,id:n.id});
    }
    controlCache.set(screen,entries);return entries;
  }
  function jobScope(item){
    const row=api.byKey().find(r=>key(r)===item.board);
    const target=row&&screens(row).find(s=>s.id===item.screen);
    const owner=window.atlasLanguage.t(item.remote?'На Mac коллеги':'Этот Mac');
    return [row?.title||item.project,target?.title||item.screen,owner].filter(Boolean).join(' · ');
  }
  const searchBatch=8;
  let scanTimer,scanRequest;
  function stopScan(){
    clearTimeout(scanTimer);scanRequest?.abort();
  }
  if(desktop)document.addEventListener('visibilitychange',()=>{if(document.hidden)stopScan();});
  function filter(q,filterKind,rows) {
    stopScan();
    kind=filterKind;const term=q.trim().toLocaleLowerCase();
    repeated.clear();
    const seen=new Set();
    for(const row of rows)if(!row.trashed&&row.kind==='board'){
      if(seen.has(row.title))repeated.add(row.title);
      seen.add(row.title);
    }
    hits.replaceChildren();hits.hidden=true;
    switchTo(section);
    if(!term||kind==='trash')return;
    function hit(label,context,node,command=false) {
      if(hits.children.length>=15)return;
      const detail=command?el:rawNode;
      node.append(label instanceof Node?label:(command?el:rawNode)('strong','',label),detail('small','',context));hits.append(node);
    }
    const commands=[['/создать','Создать холст',()=>api.openForm(null)],['/импорт','Импорт HTML',()=>byId('libfiles').click()]];
    if(allowedSection('folder'))commands.push(['/проекты','Все проекты',()=>navigate('folder')]);
    if(services.tasks)commands.push(['/задачи','Задачи ИИ',()=>openSection('work')]);
    if(services.team)commands.push(['/войти','Войти по приглашению',()=>teamPage('join')]);
    if(desktop)commands.push(['/настройки','Настройки',()=>teamPage('settings')]);
    for(const [code,label,fn] of commands)if(code.startsWith(term)||window.atlasLanguage.t(code).startsWith(term))hit(label,code,button('',fn),true);
    const number=/^(?:#|№)?0*([1-9]\d*)$/.exec(term);
    const matchesText=value=>typeof value==='string'&&value.toLocaleLowerCase().includes(term);
    const pending=[];
    const scoped=rows.filter(r=>inScope(r,kind));
    for(const row of scoped) {
      const pack=pkg(row);
      const frames=row.metaId?pack?.screens:row.index||pack?.screens;
      for(const [index,screen] of (frames||[]).entries()) {
        const label=screen.title||screen.id||screen.file;
        const id=screen.id||screen.file?.split('/').pop().replace(/\.html?$/i,'');
        const ordinal=String(index+1).padStart(2,'0');
        const url=api.href(row)+'#frame='+encodeURIComponent(id);
        const scope=' · '+ordinal+' · '+row.title;
        if((number&&Number(number[1])===index+1)||[label,id,screen.flow,screen.section,screen.page].some(matchesText)){
          hit(label,window.atlasLanguage.t('Экран')+scope,link('',url));
        }else if(!number&&!term.startsWith('/')&&term.length>=2&&row.kind==='board'&&api.available(row)){
          const src=row.index&&!row.metaId?pack?.screens.find(s=>s.id===id):screen;
          const html=pack?.files?.[src?.file];
          if(html||desktop&&!pack?.files&&src)pending.push({row,src,html,url,label,scope});
        }
      }
    }
    if(kind!=='artifact'){
      const matched=new Set(),allowed=new Set(scoped.map(key));
      for(const job of services.tasks?team.jobs||[]:[]){
        if(kind!=='all'&&!allowed.has(job.board))continue;
        const scope=jobScope(job);
        if(![job.title,job.label,job.step,window.atlasLanguage.t(job.step),job.screen,job.id,scope].some(matchesText))continue;
        const label=rawNode('strong','',job.title);
        hit(label,[job.label,window.atlasLanguage.t(job.step),scope].join(' · '),button('',()=>teamPage('event',job)));
        matched.add(job.request);
      }
      for(const item of team.activity||[]) {
        if(desktop&&!services.discussions)continue;
        if(item.kind==='job'||matched.has(item.id)||(kind!=='all'&&!allowed.has(item.board)))continue;
        const label=eventTitle(item);
        const translated=label.translate?window.atlasLanguage.t(label.firstChild?.textContent):'';
        if([item.title,translated,item.element,item.selector].some(matchesText)){
          hit(label,[item.source,item.element].filter(Boolean).join(' · '),button('',()=>teamPage('event',item)));
        }
      }
    }
    hits.hidden=!hits.children.length;
    if(window.atlasPagePaused||!pending.length||hits.children.length>=15||desktop&&document.hidden)return;
    const request=scanRequest=new AbortController();
    let cursor=0;
    async function scan(){
      const until=performance.now()+6;
      while(cursor<pending.length&&hits.children.length<15){
        const item=pending[cursor];
        if(item.html===undefined&&!controlCache.has(item.src)){
          const batch=[];
          for(let i=cursor;i<pending.length&&pending[i].row===item.row&&batch.length<searchBatch;i++){
            if(!controlCache.has(pending[i].src))batch.push(pending[i]);
          }
          try{
            const files=await api.readScreens(item.row,batch.map(e=>e.src),request.signal,term);
            if(request.signal.aborted)return;
            for(const e of batch)e.html=files[e.src.file]||'';
          }catch(error){
            if(request.signal.aborted)return;
            for(const e of batch)e.html='';
            report(error);
          }
        }
        const {src,html,url,label,scope}=pending[cursor++];
        pending[cursor-1]=null;
        if(!controlCache.has(src)&&!html.toLocaleLowerCase().includes(term.replace(/^#/,''))){
          if(performance.now()>=until)break;
          continue;
        }
        for(const target of controlsFor(src,html)){
          if(!matchesText(target.name)&&!matchesText('#'+target.id))continue;
          const hash=target.id?'element='+encodeURIComponent('#'+CSS.escape(target.id)):'control='+encodeURIComponent(target.name);
          hit(target.name,label+scope,link('',url+'&'+hash));break;
        }
        if(performance.now()>=until)break;
      }
      hits.hidden=!hits.children.length;
      if(cursor<pending.length&&hits.children.length<15)scanTimer=setTimeout(run,0);
    }
    const run=()=>scan().catch(report);
    scanTimer=setTimeout(run,75);
  }

  function letter(row){
    const l=rawNode('span','hub-letter',Array.from(row.title)[0]||'•');
    l.style.setProperty('--tone',tone(row));l.setAttribute('aria-hidden','true');
    return l;
  }
  function tone(row){
    let h=0;
    for(const c of key(row))h=(h*31+c.codePointAt(0))%360;
    return h;
  }
  function members(row){
    const peer=shared(row)&&room(row)?.peer_name;
    return peer?[team.profile?.name,peer].filter(Boolean):[];
  }
  function decorate(card,row){
    card.style.setProperty('--tone',tone(row));
    card.title=row.title;
    if(row.trashed)return;
    const label=shared(row)?'Общий проект':'На этом Mac';
    if(desktop&&row.kind==='board'&&isOwn(row)){
      const detail=window.atlasScope.kind(project(row));
      const tag=rawNode('span','hub-access',detail);
      card.querySelector('.libmeta small').prepend(tag,' · ');
      if(identity(row)){
        card.title=row.title+' · '+detail;
        card.setAttribute('aria-label',window.atlasLanguage.t('Открыть')+' '+card.title);
      }
    }
    const status=el('span','hub-kind');
    status.title=label;status.setAttribute('aria-label',label);
    const names=members(row);
    if(names.length){
      status.title=names.join(' · ');
      for(const name of names)status.append(rawNode('span','hub-member',Array.from(name)[0]));
    }else status.append(icon(shared(row)?'team':'laptop'));
    card.append(status);
    if(isUnread(row)){
      const dot=el('i','hub-unread');dot.title='Есть непрочитанные';
      card.querySelector('strong').append(dot);
    }
    if(prefs.privacy)card.querySelector('.libcover').append(letter(row));
  }
  function displayMode(toggle,mode){
    const grid=icon('home'),rows=icon('rows');
    (mode==='grid'?grid:rows).classList.add('current');
    toggle.replaceChildren(grid,rows);
  }
  function renderTabs(){
    const out=byId('hub-open');
    out.replaceChildren();
    for(const id of tabs){
      const row=active.find(r=>key(r)===id);
      if(!row){tabs.delete(id);continue;}
      const tab=el('div','hub-tab'),a=link('',api.href(row));
      a.translate=false;a.title=row.title;
      a.append(letter(row),el('span','hub-name',row.title));
      const close=button('',()=>{
        tabs.delete(id);saveTabs();const focus=tab.nextElementSibling?.querySelector('a')||byId('hub-tab-home');
        tab.remove();focus.focus();
      });
      close.title='Закрыть вкладку';close.setAttribute('aria-label',close.title);close.append(icon('close'));
      tab.append(a,close);out.append(tab);
    }
    saveTabs();
  }
  function titleRow(title,action){
    const h=el('div','hub-title');h.append(el('h2','',title));
    if(action)h.append(action);return h;
  }
  function requests(){
    const groups=new Map();
    for(const job of team.jobs){
      const key=window.atlasScope.questionKey(job);
      if(!groups.has(key))groups.set(key,[]);
      groups.get(key).push(job);
    }
    const items=[];
    for(const jobs of groups.values()){
      const pending=jobs.find(j=>j.state==='permission'&&!j.remote);
      const item=pending||jobs.find(j=>!j.finished)||jobs[0];
      const result=jobs.some(j=>j.consensus)?'Общий ответ ИИ':
        !item.finished?item.step:jobs.find(j=>j.state!=='completed')?.step||
        (jobs.some(j=>j.phase!=='initial')?'Нет согласия':jobs.some(j=>j.reviewOf)?'Правка и мнение':
        jobs.length>1?item.task==='variant'?'Два варианта':'Два ответа':item.step);
      const owners=[...new Set(jobs.map(j=>j.label))].join(' + ');
      items.push({...item,step:result,label:owners,grouped:!pending});
    }
    return items.sort((a,b)=>Number(a.finished)-Number(b.finished));
  }
  function activity(which,full=false) {
    const work=which==='work',result=el('section','hub-feed');
    const items=work?requests():[...team.inbox].sort((a,b)=>Number(!!b.unread)-Number(!!a.unread));
    const shown=full?items:items.slice(0,3);
    if(!full){
      const more=button('',()=>openSection(which));
      more.title=work?'Все задачи':'Все входящие';
      more.setAttribute('aria-label',more.title);more.append(icon('open'));
      const h=titleRow(work?'Задачи':'Входящие',more);
      if(!work&&items.length)h.firstElementChild.append(el('small','hub-count',String(items.length)));
      result.append(h);
    }
    if(!shown.length){
      result.append(el('p','hub-quiet',work?(services.ask?'Нет активных заданий. Попросите помощника изучить экран из чата.':'Нет активных заданий.'):'Здесь появятся приглашения, упоминания и запросы доступа.'));
    }
    for(const item of shown){
      const b=button('',()=>teamPage('event',item),'hub-line');
      const info=el('span','hub-copy');
      if(item.action==='job'){
        const source=el('small');
        source.append(el('span','',item.step),' · ',rawNode('span','',item.label));
        b.append(icon(item.finished?'work':'helpers'));
        const scope=item.grouped?item.project:jobScope(item);
        info.append(eventTitle(item),source,rawNode('small','',scope));
      }else{
        const route=window.atlasPreferences?.internet;
        b.append(icon(item.action==='message'?'chat':'join'));
        info.append(eventTitle(item),rawNode('small','',route?.routeLabel(item.source)??item.source));
      }
      b.append(info);result.append(b);
    }
    return result;
  }
  function screens(row){
    return (!row.metaId&&row.index)||pkg(row)?.screens||[];
  }
  function screenLink(row,screen,time){
    const id=screen.id||screen.file?.split('/').pop().replace(/\.html?$/i,'');
    const a=link('',api.href(row)+'#frame='+encodeURIComponent(id),'hub-screen');
    const title=screen.title||screen.file||id;
    a.title=title+' · '+row.title;
    a.append(icon('file'),rawNode('span','hub-name',title),rawNode('small','hub-name',row.title));
    if(time)a.append(window.atlasLanguage.date(time,'short'));
    return a;
  }
  function allScreens(){
    const out=el('div','hub-screens');
    for(const row of active){
      for(const screen of screens(row))out.append(screenLink(row,screen,row.time));
    }
    if(!out.children.length)out.append(el('p','hub-quiet','Добавьте экран на холст или импортируйте HTML.'));
    return out;
  }
  function recents(){
    const out=byId('hub-recent');
    const state={pins:[],recent:[],resume:null,pages:[],trash:kind==='trash'};
    if(!api.driver)out.replaceChildren();
    const q=api.query.value.trim();
    const resumeHere=last?inScope(last,kind)&&matches(last,q):!q&&!['shared','artifact'].includes(kind);
    const visits=recentScreens();
    if(prefs.resume!==false&&!recent.hidden&&resumeHere){
      const list=pkg(last)?.screens||[];
      const selected=last&&visits.find(item=>item.board===key(last)||item.board===last.id)?.screen;
      const chosen=list.find(s=>s.id===selected)||list.find(s=>s.id===covers[key(last)])||list.at(-1);
      const pair=chosen?.variantOf&&list.find(s=>s.id===chosen.variantOf);
      const compare=pair?api.href(last)+'#compare='+encodeURIComponent(JSON.stringify([pair.id,chosen.id])):undefined;
      if(api.driver)state.resume={title:recent.textContent,href:recent.getAttribute('href'),compare};
      else{
        const box=el('div','hub-resume');box.append(recent);
        if(compare)box.append(link('Сравнить',compare));
        out.append(box);
      }
    }
    const list=api.driver?null:el('div','hub-screens');
    const entry=(row,screen,title)=>({id:screen.id,title,boardTitle:row.title,href:api.href(row)+'#frame='+encodeURIComponent(screen.id)});
    if(!q&&prefs.recent!==false)for(const item of visits){
      const row=active.find(r=>(r.id===item.board||key(r)===item.board)&&inScope(r,kind));
      const screen=row&&screens(row).find(s=>s.id===item.screen);
      if(!screen)continue;
      if(list)list.append(screenLink(row,screen,item.time));
      else state.recent.push(entry(row,screen,screen.title||screen.file||screen.id));
      if((list?.children.length??state.recent.length)===4)break;
    }
    if(list?.children.length)out.append(titleRow('Недавние экраны'),list);
    if(!api.driver)return;
    const byKey=new Map(active.map(row=>[key(row),row]));
    for(const id of pinned){
      const row=byKey.get(id);
      if(row)state.pins.push({id,title:row.title,href:api.href(row)});
    }
    if(q&&!state.trash){
      const term=q.toLocaleLowerCase();
      for(const row of active){
        if(row.kind!=='board'||!inScope(row,kind))continue;
        const seen=new Set();
        for(const screen of screens(row)){
          if(!screen.id||typeof screen.page!=='string'||seen.has(screen.page)||!screen.page.toLocaleLowerCase().includes(term))continue;
          seen.add(screen.page);state.pages.push(entry(row,screen,screen.page));
        }
      }
    }
    api.driver.state(state);
  }
  function renderHome(){
    if(!recent||!api)return;
    if(!stream.hidden){
      if(section==='empty'){
        stream.replaceChildren(el('p','hub-quiet','Выберите разделы для работы.'),
          button('Плагины',()=>teamPage('plugins'),'primary'));
      }else if(section==='screens')stream.replaceChildren(allScreens());
      else feed?.show(section,team,scope,pendingRestore?.feed);
    }
    if(pendingRestore&&(stream.hidden||section==='screens'||team.profile)){
      const back=pendingRestore;pendingRestore=null;
      requestAnimationFrame(()=>{
        const target=back.focus&&[...hub.querySelectorAll('[data-key]')].find(el=>el.dataset.key===back.focus);
        if(target)target.querySelector('a')?.focus({preventScroll:true});
        document.body.scrollTop=Math.max(0,Number(back.top)||0);
      });
    }
    if(summary.hidden)summary.replaceChildren();
    if(desktop&&!summary.hidden){
      summary.replaceChildren();
      if(services.inbox&&prefs.inbox!==false)summary.append(activity('inbox'));
      if(services.tasks&&prefs.work!==false)summary.append(activity('work'));
      const transfer=team.rooms?.find(r=>r.progress);
      const sync=button(window.atlasConnect?.transferLabel(transfer)||team.status||'Личная библиотека',
        ()=>transfer?window.atlasConnect.open('status',transfer.board):teamPage('servers'),'hub-sync');
      if(services.team){sync.prepend(icon('join'));summary.append(sync);}
    }
    const below=!catalog.hidden&&kind!=='trash';
    byId('hub-recent').hidden=!below;
    hub.querySelector('.hub-pins').hidden=!allowedSection('trash');
    if(!allowedSection('trash')){
      if(!api.driver){byId('hub-recent').replaceChildren();byId('hub-pins').replaceChildren();}
    }else if(below||api.driver?.active)recents();
    const tutorial=byId('hub-training');
    tutorial.hidden=!services.lessons||!setup||!below||kind!=='all'||!!api.query.value.trim();
    if(!tutorial.hidden){
      const saved=setup.hasResult();
      const b=button('',()=>setup.open(saved?'result':'learn'));
      if(saved)b.dataset.setup='result';
      b.append(icon('learn'),el('span','','Пульс · Экспорт отчёта'),
        el('small','',saved?'Учебное решение':'Учебный проект'),icon('next'));
      tutorial.replaceChildren(b);
    }
  }
  function initSetup(){
    if(window.atlasPagePaused||!services.lessons||!window.atlasHost||setup||!window.createAtlasSetup)return;
    const existing=active.some(isOwn);
    setup=window.createAtlasSetup({
      existing,open:teamPage,refresh:()=>api.refresh(),home:()=>navigate('home'),
      create:()=>api.openForm(null),importFolder:()=>byId('dir').click(),rows:()=>[...active]
    });
    setup.start({hasProjects:existing});
    for(const [id,title,action] of [['learn','Обучение','learn'],['settings','Настроить заново','setup']]){
      const b=button(title,()=>{closeRail();return setup.open(action);});
      b.prepend(icon(id));b.dataset.setup=action;b.dataset.hubService='lessons';byId('hub-tools').prepend(b);
    }
    labelRail();window.addEventListener('atlas-setup-change',renderHome);
  }
  function ensureSetup(){
    if(window.createAtlasSetup)initSetup();
    else if(desktop)document.addEventListener('DOMContentLoaded',initSetup,{once:true});
  }
  function populate(rows,selection,shortcut){
    active=rows.filter(r=>!r.trashed);recent=shortcut;last=selection;
    if(firstLoad){
      firstLoad=false;ensureSetup();
      if(last){
        try{
          const stamp=key(last)+':'+recent.dataset.time;
          if(stamp!==sessionStorage.getItem('atlas-hub-last')){
            tabs.add(key(last));sessionStorage.setItem('atlas-hub-last',stamp);
          }
        }catch{}
      }
    }
    renderTabs();renderPins();updateProfile();switchTo(section);
    if(desktop)return;
    const saved=sessionStorage.getItem('atlas-hub-position');
    if(saved){
      sessionStorage.removeItem('atlas-hub-position');
      try {
        const back=JSON.parse(saved);
        if(back.q){api.query.value=back.q;api.render();}
        requestAnimationFrame(()=>{
          const target=[...hub.querySelectorAll('[data-key]')].find(el=>el.dataset.key===back.focus);
          if(target)target.querySelector('a')?.focus({preventScroll:true});
          document.body.scrollTop=Math.max(0,Number(back.top)||0);
        });
      } catch {tell('Не удалось восстановить положение в библиотеке.');}
    }
  }
  return {
    start,decorateFilter,populate,actions,filter,select,restore,displayMode,decorate,isUnread,
    showFilter(){suspendedSection=null;section='library';},
    members,identity,pinned:r=>pinned.has(key(r)),cover:r=>covers[key(r)],
    get privateView(){return !!prefs.privacy;},
    get mode(){return prefs.mode;},
    get pending(){return layoutWrites;},
    get unsaved(){return !!unsaved.size;},
    saveMode:mode=>applyPrefs({mode})
  };
};
