'use strict';
// A registered document keeps its own controls and drafts. The host remains the authority for every operation.
(()=>{
  const names=['discussions','tasks','assistants','backups','notifications','tools','lessons','diagnostics','team'];
  window.atlasPagePaused=false;
  window.atlasSetPagePaused=paused=>{
    if(typeof paused!=='boolean')return false;
    if(window.atlasPagePaused===paused)return true;
    window.atlasPagePaused=paused;
    dispatchEvent(new CustomEvent('atlas-page-paused',{detail:paused}));
    return true;
  };
  window.atlasApplyServices=flags=>{
    if(!flags||Object.keys(flags).length!==names.length||!names.every(k=>Object.hasOwn(flags,k)&&typeof flags[k]==='boolean'))return false;
    if(names.every(k=>window.atlasServices?.[k]===flags[k]))return true;
    window.atlasServices=Object.freeze({...flags});
    dispatchEvent(new CustomEvent('atlas-services-changed',{detail:window.atlasServices}));
    return true;
  };

  // close() exits the top layer without discarding the form. Suppress only the matching close event.
  const held=new Map(),closing=new WeakMap();
  document.addEventListener('close',event=>{
    const count=closing.get(event.target);
    if(!count)return;
    closing.set(event.target,count-1);event.stopImmediatePropagation();
  },true);
  function dialogs(){
    const available=node=>node.dataset.atlasRequires.split(' ').every(k=>window.atlasServices?.[k]!==false);
    for(const node of document.querySelectorAll('dialog[open][data-atlas-requires]')){
      if(available(node))continue;
      held.set(node,{focus:node.contains(document.activeElement)?document.activeElement:null,top:node.scrollTop});
      closing.set(node,(closing.get(node)||0)+1);
      node.close();
    }
    for(const [node,saved] of held){
      if(!node.isConnected){held.delete(node);continue;}
      if(!available(node)||window.atlasPagePaused)continue;
      held.delete(node);
      if(!node.open){
        node.showModal();node.scrollTop=saved.top;
        saved.focus?.focus({preventScroll:true});
        node.dispatchEvent(new Event('atlas-resumed'));
      }
    }
  }
  addEventListener('atlas-services-changed',dialogs);
  addEventListener('atlas-page-paused',dialogs);
})();
window.atlasDiagnostics=(()=>{
  const enabled=()=>!window.atlasPagePaused&&window.atlasServices?.diagnostics!==false;
  let last='',lastAt=0;
  function capture(area,operation,error,code){
    if(!enabled())return;
    const stack=String(error?.stack||'').slice(0,6000);
    const trace=[];
    for(const frame of stack.split('\n')){
      const match=frame.match(/\/([a-z-]+\.(?:js|html))(?:[?#].*)?:(\d{1,6}):(\d{1,6})\)?$/);
      if(match)trace.push(match.slice(1).join(':'));
      if(trace.length===10)break;
    }
    const kind=code||(['TypeError','RangeError','SyntaxError','ReferenceError','QuotaExceededError'].includes(error?.name)?error.name:'exception');
    const key=[area,operation,kind,trace[0]].join('.');
    if(key===last&&performance.now()-lastAt<1500)return;
    last=key;lastAt=performance.now();
    const body=JSON.stringify({action:'debug_event',area,operation,code:kind,trace});
    // A diagnostic failure must not recursively trigger another host request.
    void fetch('/api/team',{method:'POST',headers:{'X-Atlas-Client':'1','Content-Type':'application/json'},body}).catch(()=>{});
  }
  addEventListener('error',e=>{
    if(e.error)capture('ui','error',e.error);
    else if(e.target instanceof HTMLScriptElement||e.target instanceof HTMLLinkElement)capture('ui','load',null,'unavailable');
  },true);
  addEventListener('unhandledrejection',e=>{
    if(e.reason?.name!=='AbortError')capture('ui','unhandledrejection',e.reason);
  });
  let prior='';
  addEventListener('atlas-update',e=>{
    const code=e.detail?.error||(e.detail?.betaError?'network':'');
    if(code&&code!==prior)capture('updates',e.detail?.installing?'install':'check',null,
      ['network','offline','readOnly','invalid','unavailable','cancelled'].includes(code)?code:'exception');
    prior=code;
  });
  function openIssue(title,body){
    if(!enabled())return;
    if(typeof title!=='string'||title.length>140||!title.trim()||
       /[@<>/\\\p{Cc}\p{Cf}]|(?:gh[pousr]_|github_pat_|sk-|Bearer\s)\S{8}|(?:token|secret|password|api[_-]?key)\s*[=:]|\b(?:\d{1,3}\.){3}\d{1,3}\b/iu.test(title))throw new RangeError();
    if(typeof body!=='string'||body.length>256||
       !/^Atlas (?:dev|\d+\.\d+\.\d+) \| (?:macOS [\d.]+|[a-z0-9]+) \| [a-z0-9_]+(?:\n[a-z]+\.[a-z_-]+ · [a-zA-Z_]+)?$/.test(body)||
       navigator.userActivation?.isActive===false)throw Error('Не удалось открыть GitHub.');
    const native=window.webkit?.messageHandlers?.atlasIssue;
    if(native){native.postMessage({title,body});return;}
    const link=document.createElement('a'),url=new URL('https://github.com/washka20-atlas/atlas/issues/new');
    url.search=new URLSearchParams({template:'bug-macos.md',title,body});
    link.href=url.href;
    link.rel='noopener noreferrer';link.target='_blank';link.click();
  }
  return {capture,openIssue};
})();
window.atlasHost=(()=>{
  const revisions=new Map(), layouts=new Map(), layoutReads=new Map(), query=new URLSearchParams(location.search);
  const workspace=location.pathname==='/index.html'&&query.has('workspace');
  let stamp='',lastCommand='',reading=false;
  const dependencies={
    team:'relay_status relay_scan relay_select relay_portmap pair internet_start internet_stop internet_reconnect cloudflare_set direct_start direct_stop server_check share peek join accept reject revoke presence download_pause download_resume download_cancel',
    discussions:'thread message auto clarify',
    tasks:'rules decision auto live restore_inplace task_detail task_decisions ask preview clarify opinions approve decline cancel retry result tool_issue tool_revoke',
    assistants:'model_save model_check model_probe model_remove claude_login permission ask preview approve retry auto setup_plan',
    tools:'tool_issue tool_revoke repo_save',
    lessons:'setup_plan'
  };
  const features=new Map();
  for(const [service,actions] of Object.entries(dependencies)){
    for(const action of actions.split(' '))features.set(action,[...(features.get(action)||[]),service]);
  }
  // Only a read may be cancelled: a successful mutation can already be durable while its response is in transit.
  const reads=new Set(['relay_status','debug_status','debug_report','model_check','claude_login','server_check','peek',
    'live','task_detail','task_decisions','opinions','result','preview']);
  const inFlight=new Set(),commands=new Set();
  window.atlasFlushCommands=async ids=>{
    const affected=Array.isArray(ids)?new Set(ids):null;
    const owner=query.has('library')&&!query.get('item')?'atlas.library':
      document.body?.classList.contains('artifact-view')?'atlas.artifacts':'atlas.canvas';
    const relevant=c=>!affected||affected.has(owner)||c.keys.some(k=>affected.has('atlas.'+k));
    if(!Array.from(commands).some(relevant))return true;
    let timer;
    const deadline=new Promise(resolve=>{timer=setTimeout(()=>resolve(false),1500);});
    try{
      while(true){
        const pending=Array.from(commands).filter(relevant);
        if(!pending.length)return true;
        if(!await Promise.race([Promise.allSettled(pending.map(c=>c.done)),deadline]))return false;
      }
    }finally{clearTimeout(timer);}
  };
  const disabled=keys=>keys.some(k=>window.atlasServices?.[k]===false);
  function invalidate(){
    for(const request of inFlight){
      if(disabled(request.keys)||window.atlasPagePaused)request.abort();
    }
  }
  addEventListener('atlas-services-changed',invalidate);
  addEventListener('atlas-page-paused',invalidate);
  async function api(path,body,signal){
    const action=body?.action;
    const keys=path==='team'?(action?.startsWith('debug_')?['diagnostics']:features.get(action)):
      path==='intro'?['lessons']:path==='backups'?['backups']:path==='tools'?['tools']:null;
    if(!keys)return send(path,body,signal);
    if(disabled(keys)||window.atlasPagePaused)throw Error('Плагин выключен на этом Mac.');
    const read=body===undefined||reads.has(action)||action==='thread'&&!body.resolution;
    if(!read){
      signal?.throwIfAborted();
      const command={keys,done:send(path,body)};
      commands.add(command);
      try{return await command.done;}
      finally{commands.delete(command);}
    }
    const controller=new AbortController(),abort=()=>controller.abort();
    const request={keys,abort};
    if(signal?.aborted)abort();
    signal?.addEventListener('abort',abort,{once:true});
    inFlight.add(request);
    try{
      const data=await send(path,body,controller.signal);
      controller.signal.throwIfAborted();
      return data;
    }finally{
      inFlight.delete(request);
      signal?.removeEventListener('abort',abort);
    }
  }
  async function send(path,body,signal){
    const options={cache:'no-store',signal,headers:{'X-Atlas-Client':'1'}};
    const canvas=window.atlasBrowserCanvas;
    if(canvas)options.headers['X-Atlas-Canvas']=canvas.hash;
    const library=window.atlasBrowserLibrary;
    if(library)options.headers['X-Atlas-Library']=library.hash;
    if(body!==undefined){options.method='POST';options.headers['Content-Type']='application/json';options.body=JSON.stringify(body);}
    let res,result;
    try{
      res=await fetch('/api/'+path,options);
      if(canvas && res.headers.get('X-Atlas-Canvas')==='changed')canvas.stop();
      if(library && res.headers.get('X-Atlas-Library')==='changed')library.stop();
      result=await res.json();
    }
    catch(error){
      if(error.name!=='AbortError'&&!body?.action?.startsWith('debug_'))
        window.atlasDiagnostics.capture('network','bridge',error,res?'protocol':'network');
      throw error;
    }
    if(res.status===404 && path==='recent')return {};
    if(res.status===404 && path==='project')throw Error('Для работы с версиями и полным проектом заново запустите обновлённый Атлас.');
    if(!res.ok)throw Error(result.error||'Локальный Атлас недоступен.');
    if(path==='services'&&body!==undefined)window.atlasApplyPlugins?.(result);
    return result;
  }
  const route=(space,id)=>space+'?id='+encodeURIComponent(id);
  async function get(space,id){
    const path=route(space,id),r=await api(path);
    if(deferred?.key!==path)revisions.set(path,r.rev);
    return r.value;
  }
  async function put(space,id,value){
    const path=route(space,id);
    if(!revisions.has(path))await get(space,id);
    if(deferred?.key===path)throw Error(conflict);
    const r=await api(path,{value,rev:revisions.get(path)});
    revisions.set(path,r.rev);
  }
  async function entry(method,arg){
    if(method==='getAll')return api('items');
    if(method==='get')return (await get('items',arg))??undefined;
    return put('items',arg.id,arg);
  }
  async function getLayout(key){
    const r=await api(route('layouts',key)),v=r.value||{};
    layoutReads.set(key,r.rev);layouts.set(key,structuredClone(v));return v;
  }
  function moved(a,b){
    return [...new Set([...Object.keys(a),...Object.keys(b)])].filter(id=>
      a[id]?.x!==b[id]?.x||a[id]?.y!==b[id]?.y);
  }
  async function saveLayout(key,v){
    const prior=layouts.get(key)||{}, patch={};
    for(const prop of ['kit','theme','showLinks','selected','flow'])if(prior[prop]!==v[prop])patch[prop]=v[prop];
    if(JSON.stringify(prior.camera)!==JSON.stringify(v.camera))patch.camera=v.camera;
    for(const key of new Set([...Object.keys(prior.primary||{}),...Object.keys(v.primary||{})]))
      if(prior.primary?.[key]!==v.primary?.[key])(patch.primary??=Object.create(null))[key]=v.primary?.[key]||null;
    const a=prior.positions||{},b=v.positions||{};
    for(const id of moved(a,b))(patch.positions??=Object.create(null))[id]=b[id]||null;
    if(Object.keys(patch).length)await api(route('layouts',key),patch);
    layouts.set(key,structuredClone(v));
    if(workspace&&document.hasFocus())await api('workspace/view',v);
  }
  let generation=0,deferred;
  const conflict='Экран изменился в другом окне. Завершите запуск экрана или закройте сравнение, чтобы получить изменения.';
  addEventListener('atlas-page-paused',()=>{
    generation++;
    if(window.atlasPagePaused&&window.atlasCanvas)for(const s of model)if(s.live)s.live.atlasTouched=true;
  });
  const valid=ticket=>ticket===generation&&!window.atlasPagePaused;
  function sessions(){
    const active=model.filter(s=>s.live);
    for(const pane of comparePanes){
      if(pane.locked||pane.pkg.key!==data.key)continue;
      for(const row of pane.frames.values())active.push(row);
    }
    return active;
  }
  function waiting(key){
    return deferred?.key===key&&deferred.base===data&&sessions().some(s=>deferred.ids.has(s.id));
  }
  function acceptPackage(key,next,saved){
    const parsed=normalize(next);
    if(data){
      const rows=new Map(parsed.map(s=>[s.id,s])),ids=new Set();
      for(const old of sessions()){
        const match=rows.get(old.id);
        // A fresh MCP variant can return to preview. Never auto-run its replacement HTML.
        const freshVariant=old.card&&old.variantOf&&old.variantOf===match?.variantOf&&
          !old.notebook&&old.id!==playerId&&!old.live.atlasTouched;
        // Keep this condition aligned with loadBoard's live-frame reuse rule.
        if(saved!==undefined||data.key!==next.key||!match||old.file!==match.file||old.width!==match.width||
           old.height!==match.height||!freshVariant&&data.files[old.file]!==next.files[match.file])ids.add(old.id);
      }
      if(ids.size){
        deferred={key,base:data,ids};
        tell(conflict);
        return false;
      }
    }
    const old=playerId,history=historyIds.slice(),origin=routeOrigin;
    loadBoard(next,parsed,saved);
    if(old&&records.has(old)){
      routeOrigin=origin;
      historyIds=history.filter(id=>records.has(id));showPlayer(old);
    }
    deferred=null;
    return true;
  }
  async function readWorkspace(force=false,afterWrite=false){
    const ticket=generation;
    if(!workspace||!valid(ticket)||(!force&&!afterWrite&&document.hidden)||waiting('workspace'))return;
    if(reading){
      if(!afterWrite)return reading;
      await reading;
      if(valid(ticket))return readWorkspace(force,true);
      return;
    }
    reading=(async()=>{
      const answer=await api('workspace?since='+encodeURIComponent(force?'':stamp));
      if(!valid(ticket))return;
      if(answer.package){
        const p=answer.package;
        if(!acceptPackage('workspace',p,force?(p.view||{}):undefined))return;
        stamp=answer.stamp;
        if(force){layouts.set(localKey+':view:'+p.key,p.view||{});resumeView(p.view);}
        connectionUi();
      }else deferred=null;
      if(!valid(ticket))return;
      const c=answer.command;
      if(c&&c.nonce!==lastCommand){
        lastCommand=c.nonce;
        if(c.action==='focus'&&records.has(c.id)){closePlayer(false);focusCard(c.id);}
        if(c.action==='play'&&records.has(c.id))openPlayer(c.id);
        if(c.action==='fit'){closePlayer(false);fit();}
      }
    })();
    try{await reading;}finally{reading=false;}
  }
  async function syncBoard(force=false){
    const ticket=generation;
    if(!valid(ticket)||!data||(!force&&document.hidden))return;
    if(workspace)return readWorkspace(false,force);
    await saveQueue;
    if(!valid(ticket))return;
    const base=data, item=query.get('item'), isItem=item && !!window.atlasSaveLibraryDraft;
    const key=route(isItem?'items':'drafts',isItem?item:localKey+':draft');
    if(waiting(key))return;
    const rev=revisions.get(key)||0;
    const r=await api(key+'&since='+rev);
    if(!valid(ticket)||r.unchanged||!r.value||data!==base||(revisions.get(key)||0)!==rev)return;
    const next=isItem?r.value.package:r.value;
    if(acceptPackage(key,next))revisions.set(key,r.rev);
  }
  async function createVariant(s){
    await saveQueue;
    const bytes=await crypto.subtle.digest('SHA-256',new TextEncoder().encode(data.files[s.file]));
    const hash=Array.from(new Uint8Array(bytes),n=>n.toString(16).padStart(2,'0')).join('');
    const result=await api('variant',{action:'create',board_id:currentCatalogKey(),path:location.pathname+location.search,screen_id:s.id,expected_sha256:hash});
    await syncBoard();
    return result.id;
  }
  function sharedPositions(prior,incoming){
    if(!prior)return;
    const changed=moved(prior.positions||{},incoming);
    if(!changed.length)return;
    view=Object.fromEntries(Object.entries(incoming).filter(([,p])=>Number.isFinite(p?.x)&&Number.isFinite(p?.y)));
    relayout();
    for(const screen of model)place(screen);
    prior.positions=structuredClone(view);
    // Undo must keep remote moves intact, including a return to automatic layout.
    let newer=view;
    for(let i=moveHistory.length-1;i>=0;i--){
      const saved=moveHistory[i].positions;
      for(const id of changed){
        if(Object.hasOwn(view,id))Object.defineProperty(saved,id,{value:{...view[id]},enumerable:true,writable:true,configurable:true});
        else delete saved[id];
      }
      if(moved(saved,newer).length)newer=saved;
      else moveHistory.splice(i,1);
    }
    byId('undoLayout').disabled=!moveHistory.length;
    schedule();
  }
  let readingLayout=false;
  async function sharedChoices(){
    if(window.atlasPagePaused||window.atlasServices?.team===false||!data||document.hidden||readingLayout||!currentCatalogKey())return;
    const ticket=generation,key=localKey+':view:'+data.key;
    readingLayout=true;
    try{
      const pending=saveQueue;
      await pending;
      if(!valid(ticket))return;
      const before=JSON.stringify(primary),r=await api(route('layouts',key)+'&since='+(layoutReads.get(key)||0));
      if(!valid(ticket)||window.atlasServices?.team===false||r.unchanged || key!==localKey+':view:'+data.key || JSON.stringify(primary)!==before)return;
      if(dragging||pending!==saveQueue)return;
      if(currentCatalogKey().startsWith('shared-'))sharedPositions(layouts.get(key),r.value?.positions||{});
      const incoming=r.value?.primary||{};
      if(JSON.stringify(primary)!==JSON.stringify(incoming)){
        primary=Object.assign(Object.create(null),incoming);
        const old=layouts.get(key);if(old)old.primary={...primary};
        variantLabels();for(const pane of comparePanes)pane.go(pane.id,false);
      }
      layoutReads.set(key,r.rev);
    }finally{readingLayout=false;}
  }
  let sharedTimer;
  function scheduleShared(){
    const active=!window.atlasPagePaused&&window.atlasServices?.team!==false&&(!query.has('library')||query.get('item'));
    if(active&&!sharedTimer)sharedTimer=setInterval(()=>sharedChoices().catch(report),1900);
    if(!active&&sharedTimer){clearInterval(sharedTimer);sharedTimer=null;}
  }
  addEventListener('atlas-services-changed',scheduleShared);
  addEventListener('atlas-page-paused',scheduleShared);
  scheduleShared();
  async function importWorkspace(list,folder){
    if(folder)throw Error('Для другой коллекции создайте холст в библиотеке.');
    const files=Object.create(null);
    for(const f of list)if(/\.html?$/i.test(f.name)){
      if(Object.hasOwn(files,f.name))throw Error('Повторяющееся имя файла: '+f.name);files[f.name]=await f.text();
    }
    await api('workspace/import',{files,page:window.atlasCanvas?.selection().page});await readWorkspace(false,true);
  }
  function pluginTarget() {
    const item=query.get('item'),screen=window.atlasCanvas?.selection()?.id;
    const revision=item&&revisions.get(route('items',item));
    if(!item||!screen||!revision||item!==currentCatalogKey())return null;
    return {document:item,screen,revision};
  }
  return {api,remember:v=>api('recent',v),entry,get,put,getLayout,saveLayout,workspace,readWorkspace,importWorkspace,syncBoard,sharedChoices,createVariant,pluginTarget};
})();
