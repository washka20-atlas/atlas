'use strict';
(()=>{
  const native=window.webkit?.messageHandlers?.atlasLibrary;
  const file=document.querySelector('button#file');
  if(file){
    const button=document.getElementById('open');
    if(native){
      button.textContent='Подключить Библиотеку…';
      file.hidden=false;
      file.onclick=()=>native.postMessage('openFile');
    }
    button.onclick=()=>native?native.postMessage('enable'):location.reload();
    const hash=new URLSearchParams(location.hash.slice(1));
    if(hash.has('target')||hash.has('project')){
      const notice=document.querySelector('p');
      window.atlasHost.api('team',{action:'dashboard'}).then(({projects})=>{
        const target=window.atlasScope.projectLink(hash,projects);
        if(target)location.replace(target);
        else notice.textContent='Нет доступа к проекту на этом Mac.';
      }).catch(error=>{notice.textContent=error.message;});
    }
    return;
  }
  window.mountAtlasLibrary=async(hub,onFilter)=>{
    const panel=document.createElement('div');
    panel.id='atlasLibraryPanel';
    hub.querySelector('.libtools').before(panel);
    const send=(name,data)=>document.dispatchEvent(new CustomEvent('atlas-library-'+name,{detail:JSON.stringify(data)}));
    const language=()=>window.atlasLanguage.lang==='en'?'en':'ru';
    let filter='all',reply,last;
    document.addEventListener('atlas-library-command',event=>{
      if(typeof event.detail!=='string'||event.detail.length>128)return;
      let command;
      try{command=JSON.parse(event.detail);}catch{return;}
      if(command?.type==='ready'){window.atlasPluginHost.ready();return;}
      if(window.atlasPagePaused)return;
      if(command?.type==='filter'&&['all','board','artifact'].includes(command.kind)){
        filter=command.kind;onFilter();
      }
    });
    document.addEventListener('atlas-library-results',event=>{
      if(!reply||typeof event.detail!=='string'||event.detail.length>8000000)return;
      let ids;
      try{ids=JSON.parse(event.detail);}catch{return;}
      if(Array.isArray(ids)&&ids.length<=50000)reply=ids;
    });
    await window.atlasPluginHost.register({
      stop(){reply=last=null;},
      ready(resumed){
        if(last)send('state',{...last,language:language()});
        if(resumed||document.getElementById('libresults')?.childElementCount)window.dispatchEvent(new Event('atlas-library-reload'));
      }
    });
    return {
      get active(){return document.documentElement.dataset.libraryPlugin==='ready';},
      get filter(){return filter;},
      state(data){last={type:'library.changed',language:language(),filter,...data};send('state',last);},
      select(rows,kind,query,sort){
        reply=[];
        try{send('query',{rows,kind,query,sort,language:language()});return reply;}
        finally{reply=null;}
      }
    };
  };
})();
