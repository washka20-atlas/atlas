'use strict';
window.atlasDiagnostics=(()=>{
  let last='',lastAt=0;
  function capture(area,operation,error,code){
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
  function openIssue(body){
    if(typeof body!=='string'||body.length>1500||!body.startsWith('## Steps to reproduce\n')||
       navigator.userActivation?.isActive===false)throw Error('Не удалось открыть GitHub.');
    const native=window.webkit?.messageHandlers?.atlasIssue;
    if(native){native.postMessage(body);return;}
    const link=document.createElement('a'),url=new URL('https://github.com/washka20/atlas/issues/new');
    url.searchParams.set('body',body);link.href=url.href;
    link.rel='noopener noreferrer';link.target='_blank';link.click();
  }
  return {capture,openIssue};
})();
window.atlasHost=(()=>{
  const revisions=new Map(), layouts=new Map(), layoutReads=new Map(), query=new URLSearchParams(location.search);
  const workspace=location.pathname==='/index.html'&&query.has('workspace');
  let stamp='',lastCommand='',reading=false;
  async function api(path,body,signal){
    const options={cache:'no-store',signal,headers:{'X-Atlas-Client':'1'}};
    if(body!==undefined){options.method='POST';options.headers['Content-Type']='application/json';options.body=JSON.stringify(body);}
    let res,result;
    try{res=await fetch('/api/'+path,options);result=await res.json();}
    catch(error){
      if(error.name!=='AbortError'&&!body?.action?.startsWith('debug_'))
        window.atlasDiagnostics.capture('network','bridge',error,res?'protocol':'network');
      throw error;
    }
    if(res.status===404 && path==='recent')return {};
    if(res.status===404 && path==='project')throw Error('Для работы с версиями и полным проектом заново запустите обновлённый Атлас.');
    if(!res.ok)throw Error(result.error||'Локальный Атлас недоступен.');return result;
  }
  const route=(space,id)=>space+'?id='+encodeURIComponent(id);
  async function get(space,id){
    const path=route(space,id),r=await api(path);
    revisions.set(path,r.rev);
    return r.value;
  }
  async function put(space,id,value){
    const path=route(space,id);
    if(!revisions.has(path))await get(space,id);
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
  async function readWorkspace(force=false,afterWrite=false){
    if(!workspace||(!force&&!afterWrite&&document.hidden))return;
    if(reading){
      if(!afterWrite)return reading;
      await reading;
      return readWorkspace(force,true);
    }
    reading=(async()=>{
      const answer=await api('workspace?since='+encodeURIComponent(force?'':stamp));
      if(answer.package){
        const p=answer.package, old=playerId, history=historyIds.slice();
        loadBoard(p,normalize(p),force?(p.view||{}):undefined);stamp=answer.stamp;
        if(force){layouts.set(localKey+':view:'+p.key,p.view||{});resumeView(p.view);}
        else if(records.has(old)){historyIds=history.filter(id=>records.has(id));showPlayer(old);}
        connectionUi();
      }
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
    if(!data || (!force && document.hidden))return;
    if(workspace)return readWorkspace(false,force);
    await saveQueue;
    const base=data, item=query.get('item'), isItem=item && !item.startsWith('disk:');
    const key=route(isItem?'items':'drafts',isItem?item:localKey+':draft');
    const rev=revisions.get(key)||0;
    const r=await api(key+'&since='+rev);
    if(r.unchanged || !r.value || data!==base || (revisions.get(key)||0)!==rev)return;
    const next=isItem?r.value.package:r.value;
    loadBoard(next,normalize(next));revisions.set(key,r.rev);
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
    if(!data || document.hidden || readingLayout || !currentCatalogKey())return;
    const key=localKey+':view:'+data.key;
    readingLayout=true;
    try{
      const pending=saveQueue;
      await pending;
      const before=JSON.stringify(primary),r=await api(route('layouts',key)+'&since='+(layoutReads.get(key)||0));
      if(r.unchanged || key!==localKey+':view:'+data.key || JSON.stringify(primary)!==before)return;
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
  setInterval(()=>sharedChoices().catch(report),1900);
  async function importWorkspace(list,folder){
    if(folder)throw Error('Для другой коллекции создайте холст в библиотеке.');
    const files=Object.create(null);
    for(const f of list)if(/\.html?$/i.test(f.name)){
      if(Object.hasOwn(files,f.name))throw Error('Повторяющееся имя файла: '+f.name);files[f.name]=await f.text();
    }
    await api('workspace/import',{files,page:window.atlasCanvas?.selection().page});await readWorkspace(false,true);
  }
  return {api,remember:v=>api('recent',v),entry,get,put,getLayout,saveLayout,workspace,readWorkspace,importWorkspace,syncBoard,sharedChoices,createVariant};
})();
