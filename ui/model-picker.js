'use strict';

/** A catalog belongs to the exact endpoint and credential currently shown in the editor. */
window.createAtlasModelPicker=({saved,provider,address,secret,path,signal,clearProbe})=>{
  const t=text=>window.atlasLanguage.t(text);
  const box=el('div','ap-model-picker');
  const label=el('label','ap-field'),caption=el('span','','Модель');
  const select=el('select'),manual=el('input');
  select.required=true;select.id='atlasModel';
  select.setAttribute('aria-label','Модель');manual.setAttribute('aria-label','Модель');
  manual.maxLength=160;manual.autocomplete='off';manual.spellcheck=false;manual.hidden=true;manual.disabled=true;
  const status=el('small','ap-model-status'),tools=el('div','ap-model-tools');
  status.id='atlasModelStatus';status.setAttribute('role','status');
  select.setAttribute('aria-describedby',status.id);
  const refresh=el('button','','Обновить список'),alternate=el('button','','Указать вручную');
  refresh.type=alternate.type='button';alternate.hidden=true;
  label.append(caption,select);tools.append(status,alternate,refresh);
  box.append(label,tools);
  let active,previous='';
  const aliases={default:'По умолчанию в программе',sonnet:'Sonnet',opus:'Opus',haiku:'Haiku',fable:'Fable'};
  const cli=()=>['codex','claude'].includes(provider.value);
  const changed=()=>saved.kind!==provider.value||(cli()?saved.path||'':saved.url)!==(cli()?path:address).value.trim();
  const savedKey=()=>saved.has_secret&&!changed();

  function cancel(){

    active?.abort();active=null;
    select.removeAttribute('aria-busy');
  }
  signal.addEventListener('abort',cancel,{once:true});
  function stop(){
    if(!active||!window.atlasPagePaused&&window.atlasServices?.assistants!==false)return;
    cancel();message('Для загрузки моделей нажмите «Обновить список».');
  }
  addEventListener('atlas-page-paused',stop,{signal});
  addEventListener('atlas-services-changed',stop,{signal});
  function message(text,warning=false){
    status.textContent=t(text);status.classList.toggle('ap-problem',warning);
  }
  function option(value,display=value){
    const row=new Option(display,value);
    if(value)row.translate=false;
    select.add(row);
  }
  function placeholder(text){
    select.replaceChildren();option('',t(text));
    if(previous)option(previous,previous+' · '+t('Сохранено'));
    select.value=previous;
    select.disabled=!previous;
  }
  function manualEntry(on){
    label.replaceChildren(caption,on?manual:select);
    manual.hidden=manual.disabled=!on;manual.required=on;
    select.disabled=on||select.options.length<2;
    alternate.textContent=on?'К списку':'Указать вручную';
  }
  function reset(){
    cancel();manualEntry(false);manual.value='';
    alternate.hidden=true;
    previous=changed()?'':saved.model||'';
    secret.setCustomValidity('');
    secret.placeholder=savedKey()?'Ключ сохранён. Оставьте поле пустым':'Секретный ключ';
    placeholder('Выберите модель');
  }
  function ready(){
    if(cli())return true;
    let url;
    try{url=new URL(address.value.trim());}catch{return false;}
    if(!['http:','https:'].includes(url.protocol))return false;
    const local=['127.0.0.1','localhost','[::1]'].includes(url.hostname);
    if(provider.value==='ollama')return local;
    return (local||url.protocol==='https:')&&(local&&!saved.has_secret||savedKey()||!!secret.value.trim());
  }
  function describe(response,count){
    if(response.source==='default')return 'Список появится после входа и запуска Codex. Пока доступен выбор программы.';
    if(response.source==='cache')return 'Модели из локального каталога Codex.';
    if(response.source==='aliases')return 'Имена Claude Code. Доступ зависит от вашей подписки.';
    return 'Доступно моделей: '+count;
  }
  async function load(){
    if(signal.aborted)return;
    cancel();
    if(!ready()){
      const missing=saved.has_secret&&changed()&&!secret.value;
      if(missing){
        secret.setCustomValidity(t('Для другого адреса введите новый ключ.'));secret.reportValidity();
      }
      message(missing?'Для другого адреса введите новый ключ.':
        provider.value==='ollama'?'Укажите адрес Ollama на этом Mac.':'Список загрузится после ввода адреса и ключа API.',true);
      return;
    }
    manualEntry(false);alternate.hidden=true;
    clearProbe();
    const request=new AbortController();active=request;
    select.setAttribute('aria-busy','true');
    message('Загружаем модели…');
    const config={kind:provider.value,url:cli()?'':address.value.trim(),path:cli()?path.value.trim():'',timeout:10};
    if(saved.id)config.id=saved.id;
    const payload={action:'model_check',config};
    if(!cli()&&config.kind!=='ollama'&&secret.value)payload.secret=secret.value;
    try{
      const data=await window.atlasHost.api('team',payload,request.signal);
      if(request.signal.aborted)return;
      const models=data.models||[];
      if(!models.length)throw Error(config.kind==='ollama'?'В Ollama нет установленных локальных моделей.':'Сервис не вернул список моделей.');
      const selected=select.value;
      select.replaceChildren();
      option('',t('Выберите модель'));
      for(const id of models)option(id,data.source==='aliases'||data.source==='default'?t(aliases[id]||id):id);
      if(previous&&!models.includes(previous))option(previous,previous+' · '+t('Сохранено'));
      select.disabled=false;
      select.value=models.includes(selected)||(selected&&selected===previous)?selected:models.length===1?models[0]:'';
      if(select.value!==selected)clearProbe();
      message(previous&&!models.includes(previous)?'Сохранённой модели нет в списке. Проверьте подключение.':describe(data,models.length));
    }catch(error){
      if(request.signal.aborted)return;
      if(!select.value)placeholder('Список недоступен');
      message(error.message||'Не удалось получить список моделей.',true);
      alternate.hidden=provider.value!=='openai'&&provider.value!=='anthropic';
    }finally{
      if(active===request){active=null;select.removeAttribute('aria-busy');}
    }
  }
  function prepare(){
    reset();
    message('Для загрузки моделей нажмите «Обновить список».');
  }
  alternate.onclick=()=>{clearProbe();manualEntry(manual.hidden);(manual.hidden?select:manual).focus();};
  refresh.onclick=load;
  address.oninput=()=>{secret.value='';prepare();};
  path.oninput=secret.oninput=prepare;
  return {box,prepare,loading:()=>!!active,value:()=>manual.hidden?select.value:manual.value.trim(),
    focus:()=>{(manual.hidden?select.disabled?refresh:select:manual).focus();}};
};
