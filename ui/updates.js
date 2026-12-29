'use strict';

// The native updater owns release discovery, validation and installation.
// Web content can only send a fixed action, never a URL, executable or payload.
(() => {
  const native=window.webkit?.messageHandlers?.atlasUpdates;
  if(window!==window.top||typeof native?.postMessage!=='function')return;

  const errors={
    offline:'Нет связи с GitHub. Проверьте подключение и повторите попытку.',
    invalid:'Не удалось подтвердить данные выпуска. Попробуйте проверить обновления позже.',
    busy:'Обновление уже запущено в другом окне.',
    readOnly:'Перенесите Атлас в папку «Программы» и откройте его оттуда.',
    unavailable:'Обновление из приложения недоступно. Откройте выпуск на GitHub.'
  };
  const t=label=>window.atlasLanguage.t(label);
  function node(tag,cls='',text){
    const n=document.createElement(tag);
    if(cls)n.className=cls;
    if(text!==undefined)n.textContent=text;
    return n;
  }
  function button(cls,text,action){
    const b=node('button',cls,text);
    b.type='button';b.onclick=action;return b;
  }
  function mark(name){
    const n=document.createElementNS('http://www.w3.org/2000/svg','svg');
    n.setAttribute('viewBox','0 0 24 24');n.setAttribute('aria-hidden','true');
    const path=document.createElementNS(n.namespaceURI,'path');
    path.setAttribute('d',{
      up:'M21 12a9 9 0 1 1-3-6.7M12 16V8m-4 4 4-4 4 4',
      done:'M4 12l5 5L20 6',
      link:'M7 17 18 6M8 6h10v10',
      close:'m6 6 12 12M6 18 18 6'
    }[name]);
    n.append(path);return n;
  }

  const betaRisk='В бета-версиях возможны сбои. Перед установкой сохраните копии важных проектов.';
  let state={version:'',automatic:true,betaEnabled:false},seenBuild='';
  const views=new Set();
  // Decode the icon ahead of the first dialog paint, including after a theme change.
  const logo=new Image(53,53);
  logo.className='au-logo';logo.alt='';logo.decoding='sync';
  function paintIcon(){
    const tone=document.documentElement.dataset.atlasColor==='dark'?'dark':'light';
    logo.src='/ui/atlas-'+tone+'.png';
  }
  paintIcon();
  new MutationObserver(paintIcon).observe(document.documentElement,{attributes:true,attributeFilter:['data-atlas-color']});
  const badge=button('au-button','',open);
  badge.id='atlasUpdateButton';badge.hidden=true;
  badge.dataset.noI18n='';
  badge.setAttribute('aria-haspopup','dialog');
  function mountBadge(){
    const area=document.querySelector('#library .libbar,#atlasBar .ws-options');
    if(!area)return false;
    area.insertBefore(badge,area.querySelector('.libappearance,.ws-theme'));
    return true;
  }
  if(!mountBadge()){
    // The hub loads dynamically. The project creates its toolbar after DOMContentLoaded.
    const watch=new MutationObserver(()=>{if(mountBadge())watch.disconnect();});
    watch.observe(document.body,{childList:true});
  }
  function send(command){
    try{native.postMessage(command);}
    catch{
      state={...state,error:'unavailable',checking:false,installing:false};
      paint();
    }
  }
  function start(action){
    if(state.installing||state.checking||action==='install'&&!state.available)return;
    state={...state,checking:action==='check',installing:action==='install',error:''};
    paint();
    send(action);
  }
  function paint(){
    const {available,latest,previousVersion,build,version,beta}=state;
    badge.hidden=!available&&(!previousVersion||seenBuild===String(build));
    if(badge.hidden){
      badge.replaceChildren();badge.removeAttribute('aria-label');badge.removeAttribute('title');
      delete badge.dataset.kind;
    }else{
      const label=!available?t('Что нового'):beta?t('Бета'):window.atlasLanguage.lang==='en'?'Update':'Обновить';
      badge.dataset.kind=beta?'beta':available?'update':'news';
      badge.toggleAttribute('data-extended',!!available&&latest.length>10);
      badge.title=label+' '+(available?latest:version);
      badge.setAttribute('aria-label',badge.title);
      badge.replaceChildren(mark(available?'up':'done'),node('span','au-caption',label));
      if(available)badge.append(node('span','au-number',latest));
    }
    for(const render of views)render();
  }
  function receive(event){
    const next=event.detail;
    if(!next||typeof next.version!=='string')return;
    // При отключении бета-версий нативное приложение возвращает сохранённый стабильный выпуск.
    const sameBuild=next.version===state.version&&next.build===state.build;
    const betaEnabled=next.betaEnabled===true,beta=next.beta===true;
    const allowed=!beta||betaEnabled;
    const available=!!(allowed&&next.available&&next.latest);
    const keep=sameBuild&&state.available&&(!state.betaEnabled||betaEnabled);
    if(keep&&!available&&(!state.beta||next.checking||next.installing)){
      state={...next,betaEnabled,available:true,latest:state.latest,beta:state.beta,notes:state.notes};
    }else{
      const cached=keep&&state.latest===next.latest&&state.beta===beta;
      state={...next,betaEnabled,available,beta:available&&beta,latest:available?next.latest:'',
        notes:allowed?next.notes||(cached?state.notes:''):''};
    }
    paint();
  }

  function renderNotes(container,text){
    const lines=text.split(/\n+/).map(s=>s.trim()).filter(Boolean);
    if(!lines.length||!lines.every(line=>line.startsWith('• '))){
      container.textContent=text;
      return;
    }
    const list=node('ul');
    for(const line of lines)list.append(node('li','',line.slice(2)));
    container.replaceChildren(list);
  }
  function preferenceSwitch(root,label,description,on,off){
    const control=node('input'),row=node('label','ap-row'),copy=node('div','ap-copy');
    const help=node('small','',description);
    help.id='au-'+on+'-help';
    control.type='checkbox';control.dataset.instant='';
    control.setAttribute('role','switch');
    control.setAttribute('aria-label',label);
    control.setAttribute('aria-describedby',help.id);
    control.onchange=()=>send(control.checked?on:off);
    copy.append(node('strong','',label),help);
    row.append(copy,control);root.append(row);
    return control;
  }
  function details(content,actions,signal,inPreferences=false){
    const root=node('div','au-view');
    const top=node('div','au-top'),info=node('div','au-info');
    const heading=node(inPreferences?'h3':'h2','au-heading');
    const versions=node('div','au-versions');
    info.append(heading,versions);top.append(logo,info);
    const check=button('au-check','Проверить обновления',()=>start('check'));
    const checked=node('div','au-last');
    const controls=node('div','au-controls');
    const plugins=button('au-plugins','',()=>send('plugins'));
    plugins.dataset.noI18n='';
    controls.append(checked,plugins,check);
    const error=node('p','au-error');error.setAttribute('role','alert');
    const release=button('au-release','Выпуск на GitHub',()=>send('release'));
    release.append(mark('link'));
    const notesHeading=node('div','au-subheading');
    notesHeading.append(node('h3','','Что нового'),release);
    const notes=node('div','au-notes');notes.dataset.noI18n='';
    const install=button('au-install ap-primary','',()=>start('install'));
    const restart=node('p','au-restart','Для завершения установки Атлас перезапустится.');
    const footer=node('div','au-footer');
    footer.append(restart,install);
    actions.append(footer);

    let automatic,betaEnabled,warning;
    root.append(top);
    if(inPreferences){
      automatic=preferenceSwitch(root,'Автоматическая проверка',
        'Раз в 12 часов Атлас проверяет новые версии на GitHub. Установку запускаете вы.','enable','disable');
      betaEnabled=preferenceSwitch(root,'Получать бета-версии',betaRisk,'betaOn','betaOff');
      root.append(controls);
    }else{
      heading.id='au-heading';heading.tabIndex=-1;
      const close=button('au-close','',()=>content.closest('dialog').close());
      close.setAttribute('aria-label','Закрыть');close.append(mark('close'));top.append(close);
      warning=node('p','au-beta-warning',betaRisk);
      root.append(warning);
    }
    root.append(error,notesHeading,notes);
    if(!inPreferences)root.append(controls);
    content.append(root);
    const status=node('span','au-live');
    status.setAttribute('role','status');
    checked.append(status);
    let shownUpdate='',shownNotes;
    function render(){
      const {automatic:enabled,version,previousVersion,available,latest,lastChecked,checking,installing,build,beta}=state;
      const ready=!!version;
      const betaError=state.betaEnabled&&state.betaError;
      const updated=!available&&!!previousVersion;
      if(updated)shownUpdate=String(build);
      const message=!ready?'Получаем сведения о версии…':
        beta?'Доступна бета-версия':available?'Доступно обновление':updated?'Атлас обновлён':
        lastChecked&&!state.error&&!betaError&&!checking?'Установлена актуальная версия':'Атлас';
      heading.textContent=message;
      versions.replaceChildren();
      if(ready){
        if(!available&&!updated)versions.append(node('b','',version));
        else versions.append(node('span','',available?version:previousVersion),' → ',node('b','',available?latest:version));
        versions.title=String(build);
      }
      check.disabled=!!(checking||installing);
      plugins.textContent=window.atlasLanguage.lang==='en'?'Plugins…':'Плагины…';
      check.textContent=checking?'Проверяем обновления…':'Проверить обновления';
      if(inPreferences){
        automatic.disabled=betaEnabled.disabled=!ready||check.disabled;
        automatic.checked=!!enabled;betaEnabled.checked=state.betaEnabled;
      }else warning.hidden=!beta;
      status.replaceChildren();
      if(lastChecked)status.append(node('span','','Последняя проверка'),' ',window.atlasLanguage.date(lastChecked,'time'));
      check.setAttribute('aria-busy',String(!!checking));
      error.hidden=!state.error&&!betaError;
      error.textContent=errors[state.error]||(betaError?'Не удалось проверить бета-версии. Стабильные версии проверены.':'');
      const text=state.notes||t('Описание выпуска пока недоступно.');
      if(shownNotes!==text){renderNotes(notes,text);shownNotes=text;}
      notes.hidden=notesHeading.hidden=!ready;
      install.disabled=!ready||!!(checking||installing)||['readOnly','invalid','unavailable'].includes(state.error);
      install.textContent=installing?'Установка…':beta?'Установить бета-версию…':'Перейти к установке';
      footer.hidden=!available;
    }
    views.add(render);render();
    signal.addEventListener('abort',()=>{
      views.delete(render);
      if(shownUpdate&&shownUpdate===String(state.build)&&seenBuild!==shownUpdate&&!state.available){
        seenBuild=shownUpdate;
        paint();send('seen');
      }
    },{once:true});
  }
  // A native menu command can arrive while a clean profile is still loading.
  let preparing=!!window.createAtlasSetup&&!document.getElementById('atlasSetup'),pendingOpen=false;
  window.addEventListener('atlas-setup-change',()=>{
    preparing=false;
    if(pendingOpen){pendingOpen=false;open();}
  },{once:true});
  function open(){
    if(document.querySelector('dialog[open]'))return;
    if(preparing){pendingOpen=true;return;}
    const modal=node('dialog','au-dialog');
    modal.id='atlasUpdateDialog';modal.setAttribute('aria-labelledby','au-heading');
    const content=node('div','au-content'),actions=node('div','au-actions');
    const events=new AbortController();
    modal.append(content,actions);
    details(content,actions,events.signal);
    modal.onclose=()=>{events.abort();modal.remove();};
    document.body.append(modal);modal.showModal();
    modal.querySelector('.au-heading').focus({preventScroll:true});
    send('state');
  }
  window.atlasUpdates=Object.freeze({
    preferences(form,actions,signal){
      details(form,actions,signal,true);
      send('state');
    }
  });
  window.addEventListener('atlas-update',receive);
  window.addEventListener('atlas-update-open',open);
  window.addEventListener('atlas-language',()=>{
    paint();
    // The language bridge receives its message immediately after this event.
    queueMicrotask(()=>send('state'));
  });
  window.addEventListener('pageshow',e=>{if(e.persisted)send('state');});
  send('state');
})();
