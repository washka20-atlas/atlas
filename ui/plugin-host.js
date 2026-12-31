'use strict';

// The host owns the document. Only the controls belong to the replaceable package.
(()=>{
  const bridge=window.webkit?.messageHandlers;
  const native=!!bridge?.atlasCanvas;
  const dataset=document.documentElement.dataset;
  const kind=document.querySelector('script[src="/ui/library-host.js"]')?'library':
    document.querySelector('script[src="/ui/canvas-host.js"]')?'canvas':'artifacts';
  const name=kind+'Plugin',client=kind==='canvas'?'atlasBrowserCanvas':'atlasBrowserLibrary';
  const ru=()=>window.atlasLanguage?.lang!=='en';
  let gate,focus,control,starting,request=0,stale=false,read=0,watch,retry;
  let enabled=kind!=='library'||window.atlasLibraryEnabled!==false,handlers;
  const independent=()=>kind==='library'&&(typeof handlers?.sections==='boolean'||!!window.atlasExtensions||
    (handlers===undefined&&window.atlasLibraryEnabled===false));
  function showGate(error){
    if(!gate){
      focus=document.activeElement;
      gate=document.createElement('dialog');
      gate.id='atlasPaused';
      gate.dataset.atlasDesktop='';
      gate.setAttribute('aria-labelledby','atlasPausedTitle');
      gate.setAttribute('aria-describedby','atlasPausedDetail');
      const heading=document.createElement('h2'),detail=document.createElement('p'),button=document.createElement('button');
      heading.id='atlasPausedTitle';detail.id='atlasPausedDetail';
      button.type='button';button.className='primary';
      button.onclick=()=>{
        if(window.atlasExtensions)dispatchEvent(new Event('atlas-plugins-open'));
        else if(native)bridge[kind==='library'?'atlasLibrary':'atlasCanvas'].postMessage('plugins');
        else observe();
      };
      gate.addEventListener('cancel',e=>e.preventDefault());
      gate.addEventListener('keydown',e=>e.stopPropagation());
      gate.append(heading,detail,button);
      document.body.append(gate);
    }
    const label=kind==='canvas'?'Canvas':kind==='library'?(ru()?'Библиотека':'Library'):(ru()?'Артефакты':'Artifacts');
    gate.querySelector('h2').textContent=error?(ru()?'Не удалось подключить плагин':'Could not start plugin'):
      (ru()?'Плагин «'+label+'» выключен':label+' is off');
    gate.querySelector('p').textContent=error|| (ru()?'Окно и введённые данные сохранены. Включите плагин, чтобы продолжить.':'Your window and input are kept. Enable the plugin to continue.');
    gate.querySelector('button').textContent=native?(ru()?'Открыть плагины':'Open Plugins'):(ru()?'Проверить снова':'Check again');
    if(!gate.open&&(!window.atlasExtensions||!document.querySelector('#atlasPreferences[open]')))gate.showModal();
  }
  document.addEventListener('close',event=>{
    if(event.target.id==='atlasPreferences'&&gate&&!gate.open&&!event.target.open)gate.showModal();
  },true);
  addEventListener('atlas-settings-open',()=>gate?.close());
  function resume(){
    if(gate){gate.close();gate.remove();gate=null;}
    window.atlasSetPagePaused(false);
    if(focus?.isConnected&&(!window.atlasExtensions||!document.querySelector('#atlasPreferences[open]')))focus.focus({preventScroll:true});
    focus=null;
  }
  function dispose(){
    ++request;
    starting?.cancel();
    starting=null;
    control?.stop();
    if(native)window.dispatchEvent(new Event('atlas-plugin-dispose'));
    else{
      delete window[client];
      window.atlasDispose?.();
      delete window.atlasDispose;delete window.atlasReceive;
      document.getElementById('atlasPluginStyle')?.remove();
    }
    dataset[name]='stopped';
  }
  function ready(){
    if(!enabled||!control||!starting)return;
    const wasPaused=window.atlasPagePaused;
    dataset[name]='ready';
    starting.finish();
    starting=null;
    resume();
    control.ready(wasPaused);
  }
  function mount(){
    if(starting)return starting.promise;
    if(!control||!enabled||dataset[name]==='ready')return Promise.resolve(true);
    const stamp=++request;
    let done,timer;
    const promise=new Promise(resolve=>{done=resolve;});
    starting={promise,finish(){clearTimeout(timer);done(true);},cancel(){clearTimeout(timer);done(false);}};
    dataset[name]='loading';
    function fail(error){
      if(stamp!==request)return;
      dispose();
      dataset[name]='failed';
      window.atlasSetPagePaused(true);
      showGate(error.message);
    }
    timer=setTimeout(()=>fail(Error(ru()?'Проверьте плагин и повторите попытку.':'Check the plugin and try again.')),10000);
    if(native)bridge[kind==='library'?'atlasLibrary':'atlasCanvas'].postMessage('mount');
    else window.atlasHost.api(kind).then(({hash,css,js})=>{
      if(stamp!==request||!enabled)return;
      const style=document.createElement('style');style.id='atlasPluginStyle';style.dataset.atlasDesktop='';
      style.textContent=css;document.head.append(style);
      window[client]={hash,stop(){if(!stale&&stamp===request){stale=true;observe();}}};
      const script=document.createElement('script');script.textContent=js;document.head.append(script);script.remove();
    }).catch(fail);
    return promise;
  }
  window.atlasPluginHost={
    ready,
    register(hooks){
      control=hooks;
      if(enabled)return mount();
      if(independent())return Promise.resolve(true);
      return new Promise(resolve=>{hooks.resume=resolve;});
    }
  };
  window.atlasApplyPlugins=async(snapshot,changed=[])=>{
    if(!snapshot?.handlers||!['canvas','library','artifacts'].every(k=>typeof snapshot.handlers[k]==='boolean'))return false;
    ++read;
    const next=snapshot.handlers[kind],previous=handlers;
    handlers=snapshot.handlers;
    const replace=stale||changed.includes('atlas.'+kind)&&enabled&&next;
    stale=false;
    if(!next||replace){
      if(enabled||replace){
        enabled=false;
        if(!independent())window.atlasSetPagePaused(true);
        dispose();
        if(!next&&!independent())showGate();
      }
    }
    window.atlasScope?.applySections(handlers);
    if(!window.atlasApplyServices(snapshot.services))return false;
    if(!next){
      if(independent()){
        if(window.atlasPagePaused)resume();
        if(control?.resume){control.resume(true);delete control.resume;}
        if(previous?.library!==false)dispatchEvent(new Event('atlas-library-reload'));
      }else if(!window.atlasPagePaused){
        window.atlasSetPagePaused(true);showGate();
      }
      return true;
    }
    enabled=true;
    if(kind==='artifacts')resume();
    if(control&&dataset[name]!=='ready'){
      const loaded=await mount();
      if(loaded&&control.resume){control.resume(true);delete control.resume;}
      return loaded;
    }
    if(kind==='library'&&previous&&(previous.canvas!==handlers.canvas||previous.artifacts!==handlers.artifacts))
      dispatchEvent(new Event('atlas-library-reload'));
    return true;
  };

  // AppKit updates native windows. Browsers wait for a registry change on the existing local host.
  function disconnect(){
    clearTimeout(retry);
    watch?.abort();
    ++read;
  }
  async function observe(){
    disconnect();
    if(native||document.hidden)return;
    watch=new AbortController();
    const {signal}=watch;
    let revision=-1;
    try{
      while(!signal.aborted){
        const ticket=++read;
        const response=await fetch('/api/services?since='+revision,{signal,cache:'no-store',headers:{'X-Atlas-Client':'1'}});
        if(!response.ok)throw Error('services');
        const snapshot=await response.json();
        if(!Number.isSafeInteger(snapshot.revision))throw Error('revision');
        if(ticket!==read){revision=-1;continue;}
        revision=snapshot.revision;
        await window.atlasApplyPlugins(snapshot);
      }
    }catch(error){
      if(signal.aborted)return;
      window.atlasDiagnostics?.capture('ui','plugins',error);
      retry=setTimeout(observe,3000);
    }
  }
  window.addEventListener('pagehide',()=>{
    disconnect();
    if(control)dispose();
  });
  window.addEventListener('pageshow',e=>{
    if(e.persisted&&native&&control)void mount();
    observe();
  });
  if(!native)document.addEventListener('visibilitychange',observe);
  window.addEventListener('atlas-language',()=>{if(gate)showGate();});
})();
