'use strict';

/** Keep tabs as board references. Live documents belong only to the active viewer. */
window.createBoardNav=function(ui,{bar,origin,nav,header,live,pin,divider,tools,mode}){
  const {button,raw,current}=ui,{icon,available,kind}=window.atlasScope,t=window.atlasLanguage.t;
  const optionsNode=bar.querySelector('.ws-options'),projectName=byId('projectname');
  const side=byId('side'),toggle=byId('navtoggle');
  const storageKey='atlas-pages:'+current();
  function stored(key,fallback){
    try{return JSON.parse(localStorage.getItem(key))??fallback;}catch{return fallback;}
  }
  function save(key,value){
    try{localStorage.setItem(key,JSON.stringify(value));}catch{tell('Не удалось сохранить настройки интерфейса.');}
  }
  const prefs=stored(storageKey,{});
  const hidden=new Set(Array.isArray(prefs.hidden)?prefs.hidden:[]);
  let projects=[],last='',lastPage='',lastNav;
  const tabs=el('nav','board-tabs'),launcher=button('Доски',choose,'board-trigger');
  launcher.setAttribute('aria-label','Переключить доску');
  origin.querySelector('.ws-back').setAttribute('aria-label','К проектам');
  const boardIcon=icon('folder-open');boardIcon.classList.add('board-narrow');launcher.prepend(boardIcon);
  launcher.append(icon('chevron-down'),el('kbd','','⌘ K'));
  launcher.setAttribute('aria-haspopup','dialog');launcher.setAttribute('aria-keyshortcuts','Meta+K Control+K');
  origin.insertBefore(launcher,origin.querySelector('.ws-back'));
  bar.insertBefore(tabs,nav);
  tabs.setAttribute('aria-label','Открытые доски');
  const add=button('',choose,'board-new');
  add.append(icon('plus'));add.title='Открыть доску';add.setAttribute('aria-label',add.title);
  const recent=stored('atlas-board-tabs',[]);
  let opened=Array.isArray(recent)?recent.filter(id=>typeof id==='string').slice(-8):[];
  if(!opened.includes(current()))opened.push(current());
  function badge(p){
    const tag=raw(Array.from(p.title.trim())[0]?.toLocaleUpperCase()||'·','i','board-tag');
    tag.setAttribute('aria-hidden','true');
    tag.dataset.tone=String(Array.from(p.board).reduce((n,c)=>n+c.charCodeAt(0),0)%5);
    return tag;
  }
  function visit(id){
    if(id===current())return;
    if(!projects.some(p=>p.board===id))throw Error('Проект больше недоступен.');
    return ui.navigate(id,mode()||'canvas');
  }
  function closeTab(id){
    const index=opened.indexOf(id);
    if(index<0)return;
    const target=opened[index+1]||opened[index-1];
    opened.splice(index,1);
    save('atlas-board-tabs',opened);
    if(id===current())return visit(target);
    paintTabs();
    tabs.querySelector('[aria-current=page]')?.focus({preventScroll:true});
  }
  function paintTabs(){
    const items=new Map(projects.map(p=>[p.board,p]));
    opened=opened.filter(id=>items.has(id));
    if(!opened.includes(current()))opened.push(current());
    if(opened.length>8)opened.splice(opened[0]===current()?1:0,opened.length-8);
    save('atlas-board-tabs',opened);
    tabs.replaceChildren();
    for(const id of opened){
      const p=items.get(id);
      if(!p)continue;
      const wrap=el('div','board-tab'),b=button('',()=>visit(id));
      b.title=p.title+' · '+kind(p);
      const label=raw(p.title);
      if(id===current()){
        b.setAttribute('aria-current','page');
        label.classList.add('board-active-title');
      }
      b.append(badge(p),label);wrap.append(b);
      if(opened.length>1){
        const x=button('',()=>closeTab(id),'board-close');
        x.title=t('Закрыть вкладку')+' · '+p.title;x.setAttribute('aria-label',x.title);
        x.append(icon('x'));wrap.append(x);
      }
      tabs.append(wrap);
    }
    tabs.append(add);
    const active=tabs.querySelector('[aria-current=page]');
    showBoardTitle();
    if(active)tabs.scrollLeft=active.parentNode.offsetLeft-(tabs.clientWidth-active.parentNode.offsetWidth)/2;
  }
  const popup=el('dialog','board-popup'),caption=el('strong'),list=el('div','board-list');
  const input=el('input');input.type='search';input.placeholder='Найти доску…';input.setAttribute('aria-label','Найти доску');
  caption.id='boardPrompt';popup.setAttribute('aria-labelledby',caption.id);
  document.body.append(popup);
  popup.addEventListener('click',e=>{
    if(e.target!==popup)return;
    const r=popup.getBoundingClientRect();
    if(e.clientX<r.x||e.clientX>r.right||e.clientY<r.y||e.clientY>r.bottom)popup.close();
  });
  popup.addEventListener('keydown',e=>{
    if(e.isComposing)return;
    if(e.target===input&&e.key==='Enter'){e.preventDefault();list.querySelector('button')?.click();return;}
    if(!['ArrowUp','ArrowDown'].includes(e.key))return;
    e.preventDefault();
    const rows=[...popup.querySelectorAll('input,button:not(:disabled)')];
    const i=rows.indexOf(document.activeElement);
    rows[(i+(e.key==='ArrowDown'?1:-1)+rows.length)%rows.length]?.focus();
  });
  function show(anchor,label,...nodes){
    caption.textContent=label;popup.replaceChildren(caption,...nodes);
    popup.showModal();
    const r=anchor.getBoundingClientRect(),width=popup.offsetWidth;
    popup.style.left=Math.max(8,Math.min(innerWidth-width-8,r.left))+'px';
    popup.style.top=Math.max(8,Math.min(innerHeight-popup.offsetHeight-8,r.bottom+6))+'px';
  }
  function results(){
    const query=input.value.toLocaleLowerCase().trim();
    list.replaceChildren();
    for(const p of projects){
      const detail=kind(p);
      if(![p.title,detail].join(' ').toLocaleLowerCase().includes(query))continue;
      const b=button('',()=>{popup.close();return visit(p.board);});
      const text=el('span');text.append(raw(p.title,'strong'),raw(detail,'small'));b.append(badge(p),text);
      if(p.board===current())b.append(icon('check'));
      list.append(b);
    }
    if(!list.childElementCount)list.append(el('p','','Доски не найдены'));
  }
  function choose(){
    if(popup.open)return;
    input.value='';input.oninput=results;results();
    const library=button('Открыть библиотеку',()=>{popup.close();return window.atlasScope.section('home');},'board-library');
    library.prepend(icon('folder-open'));
    show(launcher,'Переключить доску',input,list,library);
    input.focus();
  }
  const section=side.querySelector('.rail-heading'),pageList=el('nav','board-pages');
  pageList.id='pageList';pageList.setAttribute('aria-label','Страницы');
  const pageTitle=button('',()=>collapse('pages',pageTitle,[pageList]),'board-heading');
  pageTitle.append(el('span','','Страницы'),byId('flowCount'),icon('chevron-down'));
  section.querySelector('h2').replaceWith(pageTitle);section.after(pageList);
  const screens=el('div','rail-heading board-screens'),count=el('small'),search=side.querySelector('.search');
  const screenTitle=button('',()=>collapse('screens',screenTitle,[search,byId('nav')]),'board-heading');
  screenTitle.append(el('h2','','Экраны'),count,icon('chevron-down'));screens.append(screenTitle);
  const find=button('',()=>{
    if(prefs.screens===false)collapse('screens',screenTitle,[search,byId('nav')]);
    search.hidden=false;byId('findScreen').focus();byId('findScreen').select();
  },'board-find');
  find.append(icon('search'));find.title='Найти экран';find.setAttribute('aria-label',find.title);
  screens.append(find);search.before(screens);
  const pagePicker=button('',pageMenu,'board-current');
  pagePicker.setAttribute('aria-haspopup','dialog');pagePicker.setAttribute('aria-label','Выбрать страницу');
  toggle.after(pagePicker);
  toggle.title='Страницы и экраны';toggle.setAttribute('aria-label',toggle.title);
  const collapseSide=button('Свернуть панель',()=>{setNav(false);toggle.focus();},'board-collapse');
  collapseSide.prepend(toolIcon('panel-left'));collapseSide.append(el('kbd','','⌘ \\'));side.append(collapseSide);
  function collapse(key,b,nodes){
    prefs[key]=!prefs[key];save(storageKey,prefs);expand(key,b,nodes);
  }
  function expand(key,b,nodes){
    b.setAttribute('aria-expanded',String(prefs[key]!==false));
    for(const n of nodes)n.hidden=prefs[key]===false;
  }
  prefs.pages??=true;prefs.screens??=true;
  expand('pages',pageTitle,[pageList]);expand('screens',screenTitle,[search,byId('nav')]);
  function remember(){
    prefs.hidden=[...hidden];save(storageKey,prefs);
  }
  function pageMenu(){
    list.replaceChildren();
    for(const name of pages){
      const b=button('',()=>{
        popup.close();
        if(hidden.delete(name)){remember();paintPages();}
        switchPage(name);closeMobileNav();
      });
      b.append(icon(hidden.has(name)?'hide':'file'),raw(name));
      if(name===activePage){b.setAttribute('aria-current','page');b.append(icon('check'));}
      if(hidden.has(name))b.append(el('small','','Показать'));
      list.append(b);
    }
    show(pagePicker,'Все страницы',list);
    list.querySelector('[aria-current]')?.focus();
  }
  function options(anchor,page){
    const rename=button('Переименовать страницу',()=>{popup.close();editPage('rename-page',{page});});
    rename.disabled=byId('addPage').disabled;
    const hide=button('Скрыть страницу',()=>{
      const next=pages.find(n=>n!==page&&!hidden.has(n));
      if(!next)return;
      popup.close();hidden.add(page);remember();
      if(activePage===page)switchPage(next);
      paintPages();pagePicker.focus();
    });
    hide.prepend(icon('hide'));hide.disabled=pages.length-hidden.size<=1;
    const download=button('Скачать страницу в HTML…',()=>{popup.close();chooseHTML('page',null,page);});
    download.disabled=!model.some(s=>s.page===page);
    show(anchor,'Страница',raw(page,'strong'),rename,download,hide,el('small','','Скрывается только у вас. Вернуть можно в списке всех страниц.'));
  }
  function paintPages(){
    if(!pages.length)return;
    for(const p of hidden)if(!pages.includes(p)||p===activePage)hidden.delete(p);
    for(const heading of pageList.children){
      const p=heading.firstElementChild.dataset.page;
      heading.hidden=hidden.has(p);
      heading.firstElementChild.setAttribute('aria-current',p===activePage?'page':'false');
    }
    byId('flowCount').textContent=String(pages.length-hidden.size);
    count.textContent=String(pageScreens.length);
    const value=(pages.indexOf(activePage)+1)+' / '+pages.length;
    pagePicker.replaceChildren(raw(activePage),el('small','',value),icon('chevron-down'));
    if(hidden.size)pagePicker.append(icon('hide'));
    const query=byId('findScreen').value.trim();
    for(const g of byId('nav').querySelectorAll('.page-group')){
      const active=g.dataset.page===activePage;
      g.classList.toggle('board-other',!query&&!active);
      g.firstElementChild.hidden=!query;
    }
  }
  function rebuild(){
    const first=byId('nav').firstElementChild;
    if(first!==lastNav){
      lastNav=first;pageList.replaceChildren();
      for(const row of byId('nav').querySelectorAll('.page-heading')){
        const [page,menu]=row.children,name=page.dataset.page,group=row.parentNode;
        group.dataset.page=name;group.prepend(raw(name,'small','board-search-page'));
        page.prepend(icon('file'));menu.hidden=false;menu.replaceChildren(icon('more'));
        menu.title='Действия со страницей';menu.setAttribute('aria-label',t(menu.title)+' · '+name);
        menu.onclick=()=>options(menu,name);
        pageList.append(row);
      }
    }
    if(lastPage&&lastPage!==activePage){live?.close();window.atlasReview?.cancelPick();}
    lastPage=activePage;
    paintPages();
  }
  byId('findScreen').addEventListener('input',paintPages);
  addEventListener('atlas-page',rebuild);
  addEventListener('keydown',e=>{
    if(mode()==='canvas'&&(e.metaKey||e.ctrlKey)&&e.code==='Backslash'&&!playerId&&!e.isComposing&&
       !e.target.closest('input,textarea,select,[contenteditable=true],dialog')&&!document.querySelector('dialog[open]')){
      e.preventDefault();toggle.click();
    }
  });
  rebuild();

  const edge=el('div','board-edge');
  for(const name of ['pointerdown','wheel','click'])edge.addEventListener(name,e=>e.stopPropagation());
  stage.append(edge);
  function commentSettings(prefs){
    if(!window.atlasScope.services.discussions){edge.hidden=true;return;}
    document.documentElement.dataset.commentStyle=prefs.comment_style||'atlas';
    const position=prefs.comment_position||'bottom';
    if(position===pin.dataset.position)return;
    pin.dataset.position=position;divider.hidden=position!=='bottom';
    edge.hidden=position!=='edge';
    if(position==='top')byId('reviewButton').after(pin);
    else if(position==='edge')edge.append(pin);
    else tools.prepend(pin);
  }
  addEventListener('atlas-preferences',e=>commentSettings(e.detail));
  const wide=matchMedia('(min-width:1120px)');
  function showBoardTitle(){
    const active=tabs.querySelector('.board-active-title');
    if(wide.matches&&active)active.replaceChildren(projectName);
    else if(projectName.parentNode!==header)pagePicker.after(projectName);
  }
  function placeModes(name){
    showBoardTitle();
    if(name==='canvas'&&wide.matches)header.insertBefore(nav,byId('reviewButton')||header.querySelector('.grow'));
    else bar.insertBefore(nav,optionsNode);
  }
  wide.addEventListener('change',()=>placeModes(mode()));
  return {choose,mode:placeModes,update(box,state){
    commentSettings(state.profile);
    if(window.atlasScope.services.discussions)window.atlasReview.discussions(state,pin,()=>ui.preferences('appearance'));
    if(!box)return;
    const next=box.projects.filter(available);
    if(!next.some(p=>p.board===current())&&available(state.room||{}))
      next.unshift({board:current(),title:visibleBoardName(),...state.room});
    const stamp=JSON.stringify([current(),next.map(p=>[p.board,p.title,p.role,p.peer_name]),document.documentElement.lang]);
    if(last===stamp)return;
    last=stamp;projects=next;paintTabs();
    if(popup.open&&input.isConnected)results();
  }};
};
