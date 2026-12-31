'use strict';

/** Shared by the library and an explicitly opened project. */
window.atlasScope=(()=>{
  const paths={
  "triangle-alert": '<path d="M10.3 4a2 2 0 0 1 3.4 0l8 14a2 2 0 0 1-1.7 3H4a2 2 0 0 1-1.7-3Z"/><path d="M12 9v4m0 4h.01"/>',
  "git-merge": '<circle cx="6" cy="6" r="3"/><circle cx="18" cy="18" r="3"/><path d="M6 9v12m0-12a9 9 0 0 0 9 9"/>',
  "terminal": '<path d="m4 6 6 6-6 6m8 0h8"/>',
  "arrow-up-right": '<path d="M6 18 18 6M6 6h12v12"/>',
  "file": '<path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8Zm0 0v6h6"/>',
  "message-plus": '<path d="M15 4H4a2 2 0 0 0-2 2v15l5-4h11a2 2 0 0 0 2-2v-5M20 2v6m-3-3h6"/>',
  "more": '<path stroke-width="3" d="M5 12h.01M12 12h.01M19 12h.01"/>',
  "hide": '<path d="m3 3 18 18M10 5q7-1 12 7l-3 4M6 6q-3 2-4 6 6 9 14 6M10 10a3 3 0 0 0 4 4"/>',
  "messages-square": "<path d=\"M14 9a2 2 0 0 1-2 2H6l-4 4V4a2 2 0 0 1 2-2h8a2 2 0 0 1 2 2z\" /><path d=\"M18 9h2a2 2 0 0 1 2 2v11l-4-4h-6a2 2 0 0 1-2-2v-1\" />",
  "panel-top": "<rect width=\"18\" height=\"18\" x=\"3\" y=\"3\" rx=\"2\" /><path d=\"M3 9h18\" />",
  "rows-2": "<rect width=\"18\" height=\"18\" x=\"3\" y=\"3\" rx=\"2\" /><path d=\"M3 12h18\" />",
  "moon": "<path d=\"M12 3a6 6 0 0 0 9 9 9 9 0 1 1-9-9Z\" />",
  "sun": "<circle cx=\"12\" cy=\"12\" r=\"4\" /><path d=\"M12 2v2\" /><path d=\"M12 20v2\" /><path d=\"m4.93 4.93 1.41 1.41\" /><path d=\"m17.66 17.66 1.41 1.41\" /><path d=\"M2 12h2\" /><path d=\"M20 12h2\" /><path d=\"m6.34 17.66-1.41 1.41\" /><path d=\"m19.07 4.93-1.41 1.41\" />",
  "search": "<circle cx=\"11\" cy=\"11\" r=\"8\" /><path d=\"m21 21-4.3-4.3\" />",
  "chevron-down": "<path d=\"m6 9 6 6 6-6\" />",
  "map-pin": "<path d=\"M20 10c0 4.993-5.539 10.193-7.399 11.799a1 1 0 0 1-1.202 0C9.539 20.193 4 14.993 4 10a8 8 0 0 1 16 0\" /><circle cx=\"12\" cy=\"10\" r=\"3\" />",
  "sparkles": "<path d=\"M9.937 15.5A2 2 0 0 0 8.5 14.063l-6.135-1.582a.5.5 0 0 1 0-.962L8.5 9.936A2 2 0 0 0 9.937 8.5l1.582-6.135a.5.5 0 0 1 .963 0L14.063 8.5A2 2 0 0 0 15.5 9.937l6.135 1.581a.5.5 0 0 1 0 .964L15.5 14.063a2 2 0 0 0-1.437 1.437l-1.582 6.135a.5.5 0 0 1-.963 0z\" /><path d=\"M20 3v4\" /><path d=\"M22 5h-4\" /><path d=\"M4 17v2\" /><path d=\"M5 18H3\" />",
  "maximize-2": "<polyline points=\"15 3 21 3 21 9\" /><polyline points=\"9 21 3 21 3 15\" /><line x1=\"21\" x2=\"14\" y1=\"3\" y2=\"10\" /><line x1=\"3\" x2=\"10\" y1=\"21\" y2=\"14\" />",
  "history": "<path d=\"M3 12a9 9 0 1 0 9-9 9.75 9.75 0 0 0-6.74 2.74L3 8\" /><path d=\"M3 3v5h5\" /><path d=\"M12 7v5l4 2\" />",
  "panel-right": "<rect width=\"18\" height=\"18\" x=\"3\" y=\"3\" rx=\"2\" /><path d=\"M15 3v18\" />",
  "check": "<path d=\"M20 6 9 17l-5-5\" />",
  "x": "<path d=\"M18 6 6 18\" /><path d=\"m6 6 12 12\" />",
  "users": "<path d=\"M16 21v-2a4 4 0 0 0-4-4H6a4 4 0 0 0-4 4v2\" /><circle cx=\"9\" cy=\"7\" r=\"4\" /><path d=\"M22 21v-2a4 4 0 0 0-3-3.87\" /><path d=\"M16 3.13a4 4 0 0 1 0 7.75\" />",
  "folder-open": "<path d=\"m6 14 1.5-2.9A2 2 0 0 1 9.24 10H20a2 2 0 0 1 1.94 2.5l-1.54 6a2 2 0 0 1-1.95 1.5H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h3.9a2 2 0 0 1 1.69.9l.81 1.2a2 2 0 0 0 1.67.9H18a2 2 0 0 1 2 2v2\" />",
  "check-check": "<path d=\"M18 6 7 17l-5-5\" /><path d=\"m22 10-7.5 7.5L13 16\" />",
  "message-square": "<path d=\"M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z\" />",
  "git-compare-arrows": "<circle cx=\"5\" cy=\"6\" r=\"3\" /><path d=\"M12 6h5a2 2 0 0 1 2 2v7\" /><path d=\"m15 9-3-3 3-3\" /><circle cx=\"19\" cy=\"18\" r=\"3\" /><path d=\"M12 18H7a2 2 0 0 1-2-2V9\" /><path d=\"m9 15 3 3-3 3\" />",
  "inbox": "<path d=\"M3 13 6 5h12l3 8v7H3z M3 13h5l2 3h4l2-3h5\" />",
  "plus": "<path d=\"M5 12h14\" /><path d=\"M12 5v14\" />"
};
  function icon(name){
    const node=document.createElementNS(svgNS,'svg');
    node.setAttribute('viewBox','0 0 24 24');node.setAttribute('aria-hidden','true');
    node.classList.add('ws-icon');
    node.innerHTML=paths[name];
    return node;
  }

  const t=word=>window.atlasLanguage.t(word);
  const params=new URLSearchParams(location.search);
  const library=params.has('library')&&!params.get('item');
  const services={
    get ask(){return this.tasks&&this.assistants;},
    get inbox(){return parts.inbox??(this.team||this.tasks||this.discussions);}
  };
  for(const name of ['discussions','tasks','assistants','backups','notifications','tools','lessons','diagnostics','team']){
    Object.defineProperty(services,name,{enumerable:true,get:()=>window.atlasServices?.[name]!==false});
  }
  Object.freeze(services);
  const sections=[['folder','Проекты'],['inbox','Входящие'],['chat','Диалоги'],['work','Задачи'],['screens','Все экраны']];
  function serviceControl(key,node){
    node.dataset.atlasControl=key;
    node.hidden=!services[key];
    return node;
  }
  addEventListener('atlas-services-changed',()=>{
    for(const node of document.querySelectorAll('[data-atlas-control]'))node.hidden=!services[node.dataset.atlasControl];
  });
  let parts={};
  function applySections(handlers){
    if(!Object.hasOwn(handlers,'projects'))return;
    const keys=['projects','inbox','screens','boards','artifacts','library'];
    if(keys.some(key=>typeof handlers[key]!=='boolean')||keys.every(key=>parts[key]===handlers[key]))return;
    parts=Object.fromEntries(keys.map(key=>[key,handlers[key]]));
    dispatchEvent(new Event('atlas-sections'));
  }
  function sectionEnabled(id){
    const part=({folder:'projects',home:'projects',screens:'screens',board:'boards',artifact:'artifacts',trash:'library'})[id];
    if(part)return parts[part]!==false;
    return id==='chat'?services.discussions:id==='work'?services.tasks:id==='inbox'?services.inbox:true;
  }
  function available(p){return !!p&&!['revoked','denied'].includes(p.state);}
  function projectLink(hash,projects){
    const url=hash.get('target')||'',parts=new URLSearchParams(url.slice(url.indexOf('#')+1));
    const id=parts.get('board')||hash.get('project'),frame=parts.get('frame');
    if(!/^shared-[0-9a-f]{32}$/.test(id)||!projects?.some(v=>v.board===id&&available(v)))return '';
    const params=new URLSearchParams(frame?{frame}:{panel:'chat'});
    if(frame&&parts.has('element'))params.set('element',parts.get('element'));
    return '/index.html?item='+id+'#'+params;
  }
  function kind(p){
    if(!available(p))return t('Доступ отозван');
    if(!p.role&&!p.board?.startsWith('shared-'))return t('Личный');
    return p.peer_name?t('Общий')+' · '+p.peer_name:t('Общий проект');
  }
  function label(p){return p.title+' · '+kind(p);}
  const questionKey=job=>JSON.stringify([job.board,job.reviewOf||job.request]);
  function count(jobs){
    const questions=new Set();
    for(const job of jobs)if(!job.finished)questions.add(questionKey(job));
    return questions.size;
  }
  function fitPreview(entries){
    for(const entry of entries){
      const frame=entry.target.querySelector('iframe');
      if(!frame)continue;
      const {width,height}=entry.contentRect;
      const k=Math.min(width/Number(frame.width),height/Number(frame.height));
      const x=(width-frame.width*k)/2,y=(height-frame.height*k)/2;
      frame.style.transform='translate('+x+'px,'+y+'px) scale('+k+')';
    }
  }
  function frameLoading(view,frame,doc){
    const waiting=el('span','atlas-preview-wait','Загружаем…');
    waiting.setAttribute('aria-hidden','true');
    view.prepend(waiting);view.setAttribute('aria-busy','true');
    frame.onload=()=>{waiting.remove();view.removeAttribute('aria-busy');frame.onload=null;};
    // An isolated subframe can report a larger layout viewport on a scaled display.
    const width=Number(frame.width),limit=doc.createElement('style');
    limit.textContent='@media(min-width:'+(width+1)+'px){html{max-width:'+width+'px}}';
    doc.head.append(limit);
    frame.srcdoc='<!doctype html>\n'+doc.documentElement.outerHTML;
  }
  function picker(projects,board,change){
    const input=el('select','scope-picker');
    input.setAttribute('aria-label','Проект');
    input.add(new Option(t('Все проекты'),''));
    for(const p of projects)if(available(p)){
      const opt=new Option(label(p),p.board);opt.translate=false;input.add(opt);
    }
    input.value=board;input.title=input.selectedOptions[0]?.text||'';
    input.onchange=()=>change(input.value);
    return input;
  }

  // History holds small view coordinates and ids only. The draft stays with its own conversation.
  const key='atlas-next-view';
  const labels={home:'К проектам',inbox:'Ко входящим',chat:'К диалогам',work:'К задачам',
    screens:'К экранам',conversation:'К диалогу',task:'К задаче',canvas:'К холсту',search:'К поиску'};
  let view,restoring=false;
  const recent=new Map(),limit=64;
  const entry=()=>{
    const saved=recent.get(history.state?.id)||history.state?.atlas;
    if(library?saved?.section:saved?.mode)return saved;
  };
  const previous=()=>history.state?.back||'';
  const backLabel=()=>labels[previous()]||labels.home;
  function checkpoint(){
    if(!view||restoring)return;
    const id=history.state?.id;
    if(!id)return;
    recent.delete(id);
    recent.set(id,view.capture());
    if(recent.size>limit)recent.delete(recent.keys().next().value);
  }
  function depart(url){
    if(!view)return;
    const target=new URL(url,location.href);
    if(target.origin!==location.origin||!target.pathname.endsWith('.html'))return;
    checkpoint();
    // A cross-document navigation can restore its history entry before pagehide storage is visible.
    const record=history.state;
    if(record?.id)history.replaceState({...record,atlas:entry()},'');
    const next={to:target.href,back:view.source(),at:Date.now()};
    try{sessionStorage.setItem(key,JSON.stringify(next));}catch{tell('История переходов временно недоступна.');}
  }
  function bind(controller){
    view=controller;
    let back='';
    try{
      const next=JSON.parse(sessionStorage.getItem(key)||'null');
      sessionStorage.removeItem(key);
      if(next?.to===location.href&&Date.now()-next.at<30000)back=next.back;
    }catch{tell('Не удалось восстановить историю переходов.');}
    if(!history.state?.id)history.replaceState({id:crypto.randomUUID(),back},'');
    history.scrollRestoration='manual';
    addEventListener('popstate',()=>restore());
    addEventListener('pageshow',e=>{if(e.persisted)restore();});
    return entry();
  }
  async function restore(){
    if(!view)return;
    restoring=true;
    try{await view.restore(entry());}
    catch(error){report(error);}
    finally{restoring=false;}
  }
  function push(params){
    if(restoring||!view)return;
    checkpoint();
    // WebKit throttles history writes. Keep the mutable selection outside the history entry.
    try{history.pushState({back:view.source(),id:crypto.randomUUID()},'','#'+new URLSearchParams(params));}
    catch(error){
      if(error.name!=='SecurityError')throw error;
      tell('Переходы слишком частые. Текущий раздел остаётся доступен.');
    }
    queueMicrotask(checkpoint);
  }
  async function back(){
    if(!library&&data)saveView(true);
    await Promise.all([saveQueue,writeQueue]);
    if(previous()&&history.length>1){checkpoint();history.back();return;}
    return section('home');
  }
  function section(id,board=''){
    if(library&&view)return view.section(id,board);
    const hash=new URLSearchParams({section:id});
    if(board)hash.set('scope',board);
    if(!library&&data)saveView(true);
    return goToScene('/index.html?library#'+hash,Promise.all([saveQueue,writeQueue]));
  }
  return {icon,services,serviceControl,sections,sectionEnabled,applySections,kind,label,available,projectLink,picker,questionKey,count,frameLoading,fitPreview,section,discuss:board=>section('chat',board),
    bind,depart,push,checkpoint,previous,backLabel,back};
})();
