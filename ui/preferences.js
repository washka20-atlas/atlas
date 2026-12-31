'use strict';

window.atlasPreferences = (() => {
  const services=window.atlasScope.services;
  const extensions=window.atlasExtensions;
  const tabs = {
    ...extensions?.tabs,
    profile: 'Мой профиль', appearance: 'Вид и управление', diagnostics: 'Диагностика',
    ...(typeof window.webkit?.messageHandlers?.atlasUpdates?.postMessage==='function'?{updates:'Обновления'}:{}),
    helpers: 'Мои помощники', model: 'Добавление модели',
    access: 'Права на этом Mac', limits: 'Контекст и лимиты', notifications: 'Уведомления и данные',
    internet: 'Через интернет', servers: 'Служба обмена', direct: 'Напрямую между Mac', devices: 'Приглашение и устройства',
    decisions: 'Правила решений', auto: 'Автоучастие в ветке', repository: 'Репозиторий и инструменты'
  };
  const dependencies={
    diagnostics:'diagnostics',helpers:'assistants',model:'assistants',access:'assistants',limits:'assistants',
    internet:'team',servers:'team',direct:'team',devices:'team',decisions:'tasks',repository:'tools'
  };
  const enabled=key=>key==='auto'?services.ask&&services.discussions:services[dependencies[key]]!==false;
  function refreshTitles(){
    tabs.notifications=services.notifications?'Уведомления и данные':services.backups?'Резервные копии':'Данные проекта';
  }
  refreshTitles();
  const sections = [
    ['Этот Mac',['profile','appearance','plugins','local','commands','layout','notifications','updates','diagnostics']],
    ['Помощники',['helpers','access','limits']],
    ['Связь',['internet','servers','direct']],
    ['Проект',['devices','decisions','auto','repository']]
  ].filter(([,keys])=>keys.some(key=>tabs[key]));
  const keywords = {
    plugins:'Наборы, MCP, установка, поделиться', local:'Загрузить с диска, пакет, разработка',
    layout:'Панели, редактор, плотность',commands:'Поиск, сочетания клавиш, экспорт',
    profile:'Имя в обсуждениях, курсор',
    appearance:'Тема, язык, движение, подписи кадров, колесо мыши, масштаб',
    notifications:'Тихие часы, экспорт, история версий, резервные копии, автокопии, восстановление',
    helpers:'Добавить помощника, модель, подключение, ключ API, Codex, Claude, Ollama',
    access:'Права помощника, доступ, ответы, файлы, внешняя модель, варианты, правки',
    limits:'Вложения, экраны, срок ожидания, запуски',
    diagnostics:'Сообщить об ошибке, режим отладки, отладка, журнал, логи, ошибки, отчёт, GitHub',
    internet:'Cloudflare, iroh, шлюзы, пинг, потери пакетов, HTTPS, UDP, NAT, автопроброс порта', servers:'Свой сервер, Linux, Docker, код владельца',
    direct:'Частная сеть, порт', devices:'Пригласить коллегу, отозвать доступ',
    decisions:'Утверждение, согласование, разработка', auto:'Автоответы в обсуждении, диалоги',
    repository:'Папка проекта, исходники, MCP, CLI'
  };
  const t=value=>window.atlasLanguage?.t(value)??value;
  const projectTabs = new Set(['access', 'limits', 'devices', 'decisions', 'auto', 'repository']);
  const modelKinds = {codex:'Codex CLI', claude:'Claude Code', openai:'OpenAI и совместимые API', anthropic:'Anthropic', ollama:'Ollama'};
  const roles = {owner:'Владелец', editor:'Редактор', viewer:'Наблюдатель'};
  const node = (tag, cls, text) => {
    const n = document.createElement(tag);
    if (cls) n.className = cls;
    if (text !== undefined) n.textContent = text;
    return n;
  };
  function literal(control){
    control.setAttribute('data-no-i18n','');
    return control;
  }
  function group(cls, ...children) {
    const box = node('div', cls);
    box.append(...children);
    return box;
  }
  function button(text, action, cls='') {
    const b = node('button', cls, text);
    b.type = 'button';
    b.onclick = () => execute(action);
    return b;
  }
  function input(value='', type='text', props={}) {
    return Object.assign(node('input'), {type, value, autocomplete:'off'}, props);
  }
  function choice(options, value) {
    const control = node('select');
    for (const [key,label] of Object.entries(options)) control.add(new Option(label,key));
    if (value !== undefined) control.value = value;
    return control;
  }
  function toggle(value) {
    const control = input('1','checkbox',{checked:!!value});
    control.setAttribute('role','switch');
    return control;
  }
  function field(name, control, hint) {
    const label = node('label','ap-field');
    label.append(node('span','',name),control);
    if (hint) label.append(node('small','',hint));
    control.setAttribute('aria-label',name);
    return label;
  }
  function row(name, control, hint, raw=false) {
    const copy = group('ap-copy',node('strong','',name));
    if(raw)literal(copy.firstElementChild);
    if(hint instanceof Node)copy.append(hint);
    else if (hint) copy.append(node('small','',hint));
    const box = node(control.matches('input,select,textarea')?'label':'div','ap-row');
    if (box.tagName==='LABEL') control.setAttribute('aria-label',name);
    box.append(copy,control);
    return box;
  }
  const note = text => node('p','ap-note',text);
  const title = text => node('h3','ap-section',text);
  const primary = (label,run) => button(label,run,'ap-primary');
  const dialog = node('dialog','atlas-preferences');
  dialog.id='atlasPreferences';
  dialog.setAttribute('aria-labelledby','ap-heading');
  const rail = node('nav','ap-rail');
  rail.setAttribute('aria-label','Разделы настроек');
  const search=input('','search',{placeholder:'Поиск настроек'});
  search.setAttribute('aria-label','Поиск настроек');
  const results=group('ap-results'), empty=note('Ничего не найдено');
  empty.setAttribute('role','status');
  rail.append(search,results);
  const heading = node('h2','', 'Настройки');
  heading.id='ap-heading';heading.tabIndex=-1;
  const compact = choice({});
  compact.setAttribute('aria-label','Раздел настроек');
  const form = node('form','ap-content'), actions=group('ap-actions'), status=node('p','ap-status');
  const feedback=group('ap-question'), footer=group('ap-footer',status,actions,feedback);
  feedback.hidden=true;
  const close=button('Закрыть',()=>leave(()=>dialog.close()),'ap-close');
  const top=group('ap-top',heading,compact,close);
  const inactive=note('Плагин выключен на этом Mac.');
  inactive.hidden=true;inactive.classList.add('ap-content');inactive.setAttribute('role','status');
  const body=group('ap-pane',top,inactive,form,footer);
  const shortcuts=new Map(),links=group('ap-shortcuts');
  if(extensions){
    dialog.classList.add('ap-workspace');
    const bar=group('ap-bar',node('b','','Атлас'),node('span','','Настройки'),heading,close);
    close.textContent=document.body.classList.contains('library')||new URLSearchParams(location.search).has('library')?'← К проектам':'← К холсту';
    for(const [key,label] of [['profile','Общие'],['appearance','Оформление'],['plugins','Плагины'],['internet','Связь'],
        ['updates','Обновления'],['notifications','Данные и права']]){
      if(!tabs[key])continue;
      const link=button(label,()=>navigate(key));
      shortcuts.set(key,link);links.append(link);
    }
    top.prepend(node('strong','ap-name','Настройки'));
    heading.className='ap-path-heading';
    top.append(links);
    dialog.prepend(bar);
  }
  const railButtons=new Map();
  let tab, board, context, data, modelId, editing, busy=false, dirty=false, focusTarget;
  let cancelQuestion=null;
  const show = (message='', error=false) => {
    if(error)for(const field of form.querySelectorAll('input[type=password]')){
      if(field.value)message=message.replaceAll(field.value,'••••');
    }
    status.setAttribute('role',error?'alert':'status');
    status.classList.toggle('ap-error',error);
    status.textContent=message;
  };
  const api=(action,fields={},signal)=>window.atlasHost.api('team',{action,board,...fields},signal);
  const settings=()=>api('settings',context.thread ? {thread:context.thread} : {});
  const project=()=>data.projects?.find(p=>p.board===board);
  const boardName=()=>project()?window.atlasScope.label(project()):t('Текущий проект');
  const refresh=()=>window.dispatchEvent(new Event('atlas-dashboard-refresh'));
  async function execute(job) {
    if(busy||window.atlasPagePaused&&!extensions)return;
    try {
      const result=job();
      if(!result?.then)return;
      if(!dialog.open){await result;return;}
      busy=true;dialog.setAttribute('aria-busy','true');
      const focus=document.activeElement;
      if(focus?.matches('button'))focus.disabled=true;
      form.inert=rail.inert=links.inert=true;actions.inert=true;compact.disabled=true;
      try{await result;}
      finally{
        busy=false;dialog.removeAttribute('aria-busy');
        form.inert=rail.inert=links.inert=false;actions.inert=false;compact.disabled=false;
        if(focus?.matches('button'))focus.disabled=false;
        if(dialog.open){
          if(focusTarget?.isConnected)focusTarget.focus();
          else if(focus?.isConnected&&dialog.contains(focus))focus.focus({preventScroll:true});
          else heading.focus({preventScroll:true});
        }
        focusTarget=null;
      }
    }catch(error){if(error.name!=='AbortError')show(error.message||'Не удалось выполнить действие. Повторите попытку.',true);}
  }
  function question(message, label, job, cls='ap-danger') {
    const previous=document.activeElement;
    const dismiss=()=>{
      cancelQuestion=null;feedback.hidden=true;feedback.replaceChildren();
      form.inert=rail.inert=links.inert=false;actions.hidden=false;compact.disabled=false;
      if(previous?.isConnected)previous.focus();
    };
    const cancel=button('Отмена',dismiss),copy=message instanceof Node?message:node('p','',message);
    copy.id='ap-confirmation';cancel.setAttribute('aria-describedby',copy.id);
    feedback.replaceChildren(copy,cancel,button(label,()=>{dismiss();return job();},cls));
    cancelQuestion=dismiss;feedback.hidden=false;
    form.inert=rail.inert=links.inert=true;actions.hidden=true;compact.disabled=true;cancel.focus();
  }
  function leave(job) {
    if(cancelQuestion){cancelQuestion();return;}
    if(!dirty)return job();
    question('Изменения в этом разделе ещё не сохранены. Отменить их?', 'Не сохранять',()=>{dirty=false;return job();});
  }
  function navigate(next, model=null) {
    if(!enabled(next))return;
    return leave(()=>{editing=model;tab=next;heading.focus({preventScroll:true});return display();});
  }
  function toTeam(action){
    if(!window.atlasCollab)throw Error('Совместная работа сейчас недоступна.');
    if(action==='share'&&!window.atlasScope.available(project()))return navigate('devices');
    let server;
    if(tab==='internet')server=data.cloudflare?.can_host?'cloudflare':data.internet?.url;
    if(tab==='direct')server=data.direct.url;
    if(tab==='servers')server=context.server||data.servers.find(s=>s.owner&&externalServer(s))?.url;
    const item={id:board,path:project()?.path||context.path,server};
    return leave(()=>{dialog.close();window.atlasCollab.open(action,action==='join'?undefined:item);});
  }
  function invite(primaryAction=false){
    if(project()){
      const target=literal(node('span','',boardName()));
      const label=group('ap-invite-target',node('small','','Проект'),target);
      window.addEventListener('atlas-language',()=>{target.textContent=boardName();},{signal:pageEvents.signal});
      actions.append(label);
    }
    if(data.room&&(data.room.role!=='owner'||!['inviting','invited'].includes(data.room.state))){
      return button('Участники и доступ',()=>navigate('devices'));
    }
    return button('Пригласить коллегу',()=>toTeam('share'),primaryAction?'ap-primary':'');
  }
  function submit(label, job, ...extra) {
    const save=node('button','ap-primary',label);save.type='submit';save.setAttribute('form',form.id);
    actions.append(...extra,save);
    form.onsubmit=e=>{e.preventDefault();execute(job);};
  }
  function preview(describe) {
    const output=node('p','ap-preview');
    output.setAttribute('role','status');
    const update=()=>{output.textContent=describe();};
    form.addEventListener('input',update,{signal:pageEvents.signal});
    update();form.append(output);
  }
  function valid(control,message){
    control.setCustomValidity(message);
    if(message){focusTarget=control;control.reportValidity();return false;}
    return true;
  }
  let pageEvents=new AbortController();
  form.id='ap-form';
  form.addEventListener('input',event=>{
    event.target.setCustomValidity?.('');
    if(!event.target.hasAttribute('data-instant')){dirty=true;show();}
  });
  form.addEventListener('submit',e=>e.preventDefault());
  compact.onchange=()=>{
    const next=compact.value;compact.value=activeTab();execute(()=>navigate(next));
  };
  const activeTab=()=>tab==='model'?'helpers':tab;
  const compactOptions=new Map();
  for (const [label,keys] of sections){
    const section=node('section'), options=node('optgroup');
    section.append(node('h3','',label));
    for(const key of keys){
      if(!tabs[key])continue;
      const control=button(tabs[key],()=>navigate(key));
      railButtons.set(key,control);
      section.append(control);
      const option=new Option(tabs[key],key);options.append(option);compactOptions.set(key,option);
    }
    results.append(section);compact.append(options);
  }
  results.append(empty);
  const normalize=value=>value.toLowerCase().replaceAll('ё','е');
  function filterSections(){
    const query=normalize(search.value.trim()), words=query.split(/\s+/);
    rail.classList.toggle('ap-searching',!!query);
    let found=false;
    sections.forEach(([label,keys],index)=>{
      let visible=false;
      compact.children[index].label=t(label);
      for(const key of keys){
        const control=railButtons.get(key);
        if(!control)continue;
        const text=normalize([label,tabs[key],keywords[key],key==='helpers'&&tabs.model].filter(Boolean).map(t).join(' '));
        const active=enabled(key);
        const option=compactOptions.get(key);
        option.hidden=option.disabled=!active;
        if(key==='notifications'){
          if(control.textContent!==t(tabs[key]))control.textContent=tabs[key];
          if(option.textContent!==t(tabs[key]))option.textContent=tabs[key];
        }
        control.hidden=!active||!words.every(word=>text.includes(word));
        if(!control.hidden)visible=found=true;
      }
      results.children[index].hidden=!visible;
      compact.children[index].hidden=!keys.some(key=>tabs[key]&&enabled(key));
    });
    empty.hidden=found;
  }
  search.oninput=filterSections;
  search.onkeydown=event=>{
    if(event.isComposing||!search.value)return;
    if(event.key==='Escape'){
      event.preventDefault();event.stopPropagation();search.value='';filterSections();
    }else if(event.key==='Enter'){
      event.preventDefault();results.querySelector('button:not([hidden])')?.click();
    }
  };
  dialog.append(rail,body);
  dialog.oncancel=e=>{e.preventDefault();execute(()=>leave(()=>dialog.close()));};
  dialog.onclose=()=>{
    if(dialog.open)return;
    pageEvents.abort();form.onsubmit=null;form.replaceChildren();actions.replaceChildren();feedback.replaceChildren();
    data=context=editing=cancelQuestion=focusTarget=null;
    search.value=board=modelId='';dirty=false;show();
    feedback.hidden=true;actions.hidden=false;form.inert=rail.inert=links.inert=compact.disabled=false;
  };
  async function load(message='') {
    show('Загружаем настройки…');
    try{
      const state=await settings();
      if(!dialog.open)return;
      data=state;
      if(tab==='model'&&context.editModel&&!editing){
        editing=data.models.find(m=>m.id===context.editModel);
        if(!editing)tab='helpers';
      }
      if(board&&!project()&&(board.startsWith('disk:')||board.startsWith('board:'))){
        const name=window.currentCatalogKey?.()===board&&window.displayBoardName?.();
        data.projects.push({board,title:name||board.slice(board.indexOf(':')+1),path:context.path,role:null});
      }
    }
    catch(error){
      pageEvents.abort();form.onsubmit=null;
      data=null;
      form.replaceChildren(note('Не удалось получить настройки этого Mac.'));
      actions.replaceChildren(primary('Повторить',()=>load()));
      throw error;
    }
    render();show(message);
    window.dispatchEvent(new CustomEvent('atlas-preferences',{detail:data.profile}));
  }
  async function save(action, payload, message='Изменения сохранены', next=tab) {
    show('Сохраняем…');
    const result=await api(action,payload);
    dirty=false;tab=next;editing=null;
    if(action==='model_save')modelId=result.id;
    if(action==='model_remove')modelId='';
    if(action==='pair')context.server=result.url||payload.url;
    refresh();
    await load(message);
  }
  function targetPicker(label,picker,cls,hint=''){
    const line=row(label,picker,hint);
    line.classList.add(cls);
    const selected=literal(node('span','',picker.selectedOptions[0]?.text));
    selected.setAttribute('aria-hidden','true');
    line.append(group('ap-selected',picker,selected));
    window.addEventListener('atlas-language',()=>{selected.textContent=picker.selectedOptions[0]?.text;},{signal:pageEvents.signal});
    form.append(line);
  }
  function selectProject(){
    const projects=data.projects||[];
    if(!projects.length&&!board){
      form.append(note('Откройте или создайте проект в библиотеке. Его настройки появятся здесь.'),
        primary('К проектам',()=>leave(()=>{dialog.close();return window.atlasScope.section('home');})));
      return false;
    }
    const picker=choice({'':'Выберите проект'}),groups=new Map();
    const choices=projects.map(p=>{
      const kind=!window.atlasScope.available(p)?'Доступ отозван':p.role?'Общие':'Личные';
      if(!groups.has(kind)){
        const category=node('optgroup');
        groups.set(kind,category);picker.append(category);
      }
      const option=literal(new Option('',p.board));
      groups.get(kind).append(option);
      return {p,option};
    });
    const labelProjects=()=>{
      picker.options[0].text=t('Выберите проект');
      for(const [name,category] of groups)category.label=t(name);
      for(const {p,option} of choices)option.text=window.atlasScope.label(p);
      picker.value=project()?board:'';
    };
    labelProjects();
    window.addEventListener('atlas-language',labelProjects,{signal:pageEvents.signal});
    picker.setAttribute('data-instant','');
    picker.onchange=()=>{
      const next=picker.value;picker.value=project()?board:'';
      execute(()=>leave(async()=>{
        board=next;context={path:project()?.path};await load();
        focusTarget=form.querySelector('.ap-project select');
      }));
    };
    targetPicker('Проект',picker,'ap-project',roles[project()?.role]||'');
    if(tab==='devices'&&data.room)return true;
    if(board&&!project())form.append(note('Проект недоступен. Выберите другой проект.'));
    return !!project();
  }
  function diagnosticView(name){
    window.atlasDiagnosticViews[name]({form,actions,node,group,title,note,button,choice,toggle,row,
      question,execute,api,show,signal:pageEvents.signal,focus:control=>{focusTarget=control;}});
  }
  function updateControls(){
    const available=enabled(tab);
    for(const [key,link] of shortcuts){
      link.hidden=!enabled(key);
      link.setAttribute('aria-current',key===tab?'page':'false');
    }
    inactive.hidden=available;
    form.hidden=footer.hidden=!available;
    if(!available&&cancelQuestion)cancelQuestion();
    if(tab==='notifications')heading.textContent=tabs.notifications;
    for(const node of body.querySelectorAll('[data-setting-service]')){
      const key=node.dataset.settingService;
      node.hidden=key==='empty'?services.notifications||services.backups:!services[key];
    }
  }
  const metadataKey=()=>[services.assistants,services.team,services.tools,services.tasks].join(',');
  let metadata=metadataKey(),changeId=0;
  function changed(){
    const next=metadataKey(),refresh=next!==metadata;
    metadata=next;
    refreshTitles();
    if(!dialog.open)return;
    filterSections();updateControls();
    // Refresh server metadata for the next pane, never replace a form being edited.
    if(!refresh||window.atlasPagePaused||!data)return;
    const current=pageEvents,ticket=++changeId;
    settings().then(value=>{
      if(dialog.open&&ticket===changeId&&current===pageEvents&&!current.signal.aborted)data=value;
    }).catch(()=>{});
  }
  addEventListener('atlas-services-changed',changed);
  function gated(key,...nodes){
    for(const element of nodes)element.dataset.settingService=key;
    return nodes;
  }
  function display(){
    if(!data&&tab!=='diagnostics'&&tab!=='updates'&&!extensions?.tabs[tab])return load();
    render();
  }
  function render(){
    pageEvents.abort();pageEvents=new AbortController();
    search.value='';filterSections();updateControls();
    window.addEventListener('atlas-language',filterSections,{signal:pageEvents.signal});
    compact.value=activeTab();
    for(const [key,control] of railButtons)control.setAttribute('aria-current',activeTab()===key?'page':'false');
    railButtons.get(activeTab())?.scrollIntoView({block:'nearest'});
    heading.textContent=tab==='model'&&editing?'Настроить помощника':tabs[tab];
    form.replaceChildren();actions.replaceChildren();form.onsubmit=null;form.scrollTop=0;show();dirty=false;
    if(tab==='updates')window.atlasUpdates.preferences(form,actions,pageEvents.signal,()=>navigate('plugins'));
    if(extensions&&(extensions.tabs[tab]||tab==='updates')){
      extensions.render({tab,form,node,row,group,button,choice,input,toggle,title,note,field,primary,literal,question,execute,
        show,navigate,signal:pageEvents.signal,focus:target=>{focusTarget=target;}});
      return;
    }
    if(tab==='updates')return;
    if(!data&&tab!=='diagnostics'){actions.append(primary('Повторить',()=>load()));return;}
    if(projectTabs.has(tab)&&!selectProject()){
      if(tab==='auto'&&!board&&data.projects?.length)auto();
      return;
    }
    if(projectTabs.has(tab)&&tab!=='devices'&&data.room&&
       (data.room.role==='viewer'||!['active','invited','inviting'].includes(data.room.state))){
      form.append(note(data.room.role==='viewer'?'Для изменения настроек нужен доступ редактора. Обратитесь к владельцу проекта.':'Сначала проверьте доступ к проекту в разделе «Приглашение и устройства».'));
      if(services.team)actions.append(button('Приглашение и устройства',()=>navigate('devices')));return;
    }
    const screens={profile,appearance,diagnostics:()=>diagnosticView('journal'),
      helpers,model:modelForm,access:policy,limits:policy,notifications,internet,servers,direct,devices,decisions,auto,repository};
    screens[tab]();updateControls();
  }
  function open(section='profile',id='',details={}){
    if(dialog.open&&(extensions?.tabs[section]||section==='updates'&&tabs.updates))return execute(()=>navigate(section));
    return execute(()=>leave(()=>{
      tab=Object.hasOwn(tabs,section)&&enabled(section)?section:'profile';board=id||'';context=details||{};modelId='';editing=null;
      // Apply current permissions before the first paint, even if settings load slowly.
      filterSections();updateControls();compact.value=activeTab();
      if(!dialog.isConnected)document.body.append(dialog);
      heading.textContent=tabs[tab];
      if(!dialog.open){dispatchEvent(new Event('atlas-settings-open'));dialog.showModal();}
      heading.focus({preventScroll:true});
      if(tab==='updates'||extensions?.tabs[tab])return display();
      return load();
    }));
  }
  function profile(){
    const name=input(data.profile.name||'','text',{maxLength:80,required:true});
    const cursor=toggle(data.profile.show_cursor);
    form.append(...gated('team',note('Участники увидят это имя в обсуждениях и рядом с вашим курсором.')),
      title('Этот Mac'),field('Имя в обсуждениях',name),
      ...gated('team',row('Показывать мой курсор',cursor,'У каждого участника остаются свой масштаб и выбор кадров.')));
    submit('Сохранить профиль',()=>{
      if(valid(name,name.value.trim()?'':'Введите имя.'))return save('profile',{name:name.value.trim(),...(services.team?{show_cursor:cursor.checked}:{})},'Профиль сохранён');
    });
  }
  function appearance(){
    const theme=choice({system:'Авто',light:'Светлая',dark:'Тёмная'});
    window.atlasAppearance.bind(theme);
    const options=group('ap-tiles');
    options.setAttribute('role','group');options.setAttribute('aria-label','Тема интерфейса');
    for(const mode of theme.options){
      const tile=button('',()=>{
        theme.value=mode.value;theme.dispatchEvent(new Event('change'));show('Тема применена');
      },'ap-tile');
      const sample=group('ap-sample',node('i'),node('i'),node('i'));
      sample.dataset.mode=mode.value;sample.setAttribute('aria-hidden','true');
      tile.append(sample,node('span','',mode.text));options.append(tile);
    }
    const mark=mode=>Array.from(options.children).forEach(tile=>tile.setAttribute('aria-pressed',String(tile.firstElementChild.dataset.mode===mode)));
    mark(theme.value);
    window.addEventListener('atlas-appearance',event=>mark(event.detail),{signal:pageEvents.signal});
    const language=choice({system:'Как в системе',ru:'Русский',en:'English'},window.atlasLanguage?.mode||'system');
    language.setAttribute('data-atlas-language','');language.disabled=!window.atlasLanguage;
    const reduce=choice({system:'Как в macOS',always:'Всегда',never:'Никогда'},data.profile.reduce||'system');
    const labels=choice({auto:'По масштабу',all:'Все',selected:'Только выбранные'},data.profile.labels||'auto');
    const comment_style=choice({atlas:'Атлас',warm:'Тёплый · Claude'},data.profile.comment_style||'atlas');
    const comment_position=choice({bottom:'На нижней панели',top:'Вверху',edge:'Справа на холсте'},data.profile.comment_position||'bottom');
    const show_resolved=toggle(data.profile.show_resolved!==false);
    for(const [key,control] of Object.entries({language,reduce,labels,comment_style,comment_position,show_resolved})){
      control.setAttribute('data-instant','');
      const apply=value=>{
        if(control.type==='checkbox')control.checked=value;
        else control.value=value;
        if(key==='language')window.atlasLanguage.set(value);
        data.profile[key]=value;
        window.dispatchEvent(new CustomEvent('atlas-preferences',{detail:data.profile}));
      };
      control.onchange=()=>execute(async()=>{
        const previous=key==='language'?window.atlasLanguage.mode:data.profile[key];
        const next=control.type==='checkbox'?control.checked:control.value;
        apply(next);show('Сохраняем…');
        try{await api('profile',{[key]:next});}
        catch(error){apply(previous);throw error;}
        show('Изменения сохранены');
        if(next===previous)return;
        const undo=button('Отменить',async()=>{
          if(!control.isConnected||data.profile[key]!==next)return;
          await api('profile',{[key]:previous});
          apply(previous);
          show('Изменение отменено');
          control.focus({preventScroll:true});
        });
        status.append(' ',undo);
      });
    }
    const wheel=document.getElementById('wheelZoom');
    const mode=choice({pan:'Сдвиг холста',zoom:'Масштабирование'},wheel.checked?'zoom':'pan');
    mode.setAttribute('data-instant','');
    mode.onchange=()=>{wheel.checked=mode.value==='zoom';wheel.dispatchEvent(new Event('change'));show('Режим колеса изменён');};
    form.append(note('Изменения применяются сразу. Тема «Авто» следует за macOS. Оформление импортированных экранов сохраняется.'),
      options,row('Язык интерфейса',language,language.disabled?'Переключение языка недоступно в этой версии.':''),
      row('Уменьшить движение',reduce,'При включении переход к найденному кадру происходит сразу.'),
      row('Подписи кадров',labels),...gated('discussions',title('Комментарии на холсте'),
      row('Оформление веток',comment_style),row('Кнопка комментария',comment_position),
      row('Показывать решённые ветки',show_resolved,'Влияет только на ваш вид холста.')),
      title('Навигация по холсту'),
      row('Колесо мыши',mode,'В режиме сдвига Ctrl + колесо меняет масштаб.'),
      note('Два пальца двигают холст. Щипок меняет масштаб у указателя. Esc возвращает управление из прототипа.'));
  }
  function backups(){
    const signal=pageEvents.signal, groupTitle=title('Резервные копии');
    const enabled=toggle(false), before=toggle(false);
    const interval=choice({5:'5 минут',15:'15 минут',30:'30 минут',60:'1 час'});
    const limit=choice({5:'5',10:'10',20:'20'});
    const details=group('ap-backup-options',
      row('Интервал',interval),row('Хранить копий',limit,'На каждый личный проект.'),
      row('Перед изменениями от ИИ',before,'Для личных проектов. При правке на месте исходник всегда остаётся в истории.'));
    const list=group('ap-backup-list'), latest=node('span'), info=node('small'), error=note('');
    error.classList.add('ap-error');error.setAttribute('role','alert');
    latest.setAttribute('role','status');list.id='ap-backup-list';
    const all=button('',()=>{list.hidden=!list.hidden;all.setAttribute('aria-expanded',String(!list.hidden));},'ap-backup-link');
    all.setAttribute('aria-controls',list.id);all.setAttribute('aria-expanded','false');
    details.hidden=list.hidden=true;
    const manual=button('Создать сейчас',async()=>{
      show('Создаём копии…');
      const result=await request({action:'run'});
      if(!signal.aborted)show(result.error|| (result.created?'Копии созданы':'Нет личных проектов для копирования.'),!!result.error);
    });
    const controls=[enabled,interval,limit,before];
    for(const c of controls){
      c.disabled=true;c.dataset.instant='';
      c.onchange=()=>execute(async()=>{
        const payload={action:'configure',revision:current.revision,enabled:enabled.checked,interval:+interval.value,limit:+limit.value,beforeAI:before.checked};
        show('Сохраняем…');
        try {
          const result=await request(payload);
          if(!signal.aborted)show(result.error||'Изменения сохранены',!!result.error);
        } catch(e) {
          if(!signal.aborted){renderState();await request();}
          throw e;
        }
      });
    }
    const meta=group('ap-backup-meta',latest,info);
    const panel=group('ap-backups',group('ap-list-heading',groupTitle,manual),
      row('Создавать автоматически',enabled,'При включении — первая копия, затем только при изменениях.'),
      details,group('ap-backup-summary',meta,all),error,list,
      note('На этом Mac сохраняются экраны личных проектов, версии, заметки, метки и переписка людей.'),
      note('Не входят общие проекты, примеры, рабочая папка, ответы ИИ, задания, служебные запросы и права доступа.'),
      note('До 256 МБ и 200 копий суммарно. Выключение автокопий не удаляет прежние.'));
    form.append(...gated('backups',panel));
    let current,requestId=0;
    const time=at=>new Date(at).toLocaleString(document.documentElement.lang,{dateStyle:'medium',timeStyle:'short'});
    function restore(copy){
      const warning=group('ap-confirm-grant',literal(node('strong','',copy.title)),
        note('Открыть копию как отдельный личный проект? Исходный проект останется без изменений.'));
      if(dirty)warning.append(note('Несохранённые настройки уведомлений будут отменены.'));
      question(warning,'Восстановить копию',async()=>{
        const result=await window.atlasHost.api('backups',{action:'restore',id:copy.id});
        if(signal.aborted)return;
        dirty=false;dialog.close();refresh();
        await goToScene(result.path,Promise.all([saveQueue,writeQueue]));
      },'ap-primary');
    }
    function renderState(){
      if(!current)return;
      const s=current;
      for(const c of controls)c.disabled=false;
      enabled.checked=s.enabled;interval.value=s.interval;limit.value=s.limit;before.checked=s.beforeAI;
      details.hidden=!s.enabled;
      all.textContent=t('Все копии')+' ('+s.count+')';all.disabled=!s.count;
      if(!s.count){list.hidden=true;all.setAttribute('aria-expanded','false');}
      const empty=s.enabled&&s.checked&&!s.error?'Пока нет сохранённых личных проектов для копирования.':'Пока нет копий';
      latest.textContent=s.latest?t('Последняя копия')+' · '+time(s.latest):t(empty);
      const [unit,divisor]=s.bytes<1024?['byte',1]:s.bytes<1048576?['kilobyte',1024]:['megabyte',1048576];
      info.textContent=s.bytes?new Intl.NumberFormat(document.documentElement.lang,{style:'unit',unit,maximumFractionDigits:1}).format(s.bytes/divisor):'';
      error.textContent=s.error||'';
      const kinds={auto:'Автоматически',manual:'Вручную',before:'Перед изменениями от ИИ'};
      list.replaceChildren(...s.copies.map(copy=>row(copy.title,button('Восстановить',()=>restore(copy)),
        node('small','',time(copy.at)+' · '+t(kinds[copy.kind])),true)));
    }
    async function request(payload){
      const ticket=++requestId;
      const result=await window.atlasHost.api('backups',payload,signal);
      if(!signal.aborted&&ticket===requestId){current=result;renderState();}
      return result;
    }
    let available=false;
    const reconcile=()=>{
      const active=services.backups&&!window.atlasPagePaused;
      if(available===active)return;
      available=active;
      const serial=++requestId;
      if(active)request().catch(e=>{
        if(!signal.aborted&&requestId===serial+1&&e.name!=='AbortError')error.textContent=e.message;
      });
    };
    addEventListener('atlas-services-changed',reconcile,{signal});
    addEventListener('atlas-page-paused',reconcile,{signal});
    reconcile();
    window.addEventListener('atlas-language',renderState,{signal});
  }
  function notifications(){
    backups();
    const offset=form.childElementCount;
    notificationOptions();
    gated('notifications',...Array.from(form.children).slice(offset),...actions.children);
    if(board&&window.currentCatalogKey?.()===board){
      const openBoardControl=id=>leave(()=>{dialog.close();document.getElementById(id).click();});
      form.append(title('Данные проекта'),
        row('Копия для показа',button('Скачать HTML',()=>openBoardControl('export')),'Только экраны и их ресурсы.'),
        row('Полный проект',button('Скачать проект',()=>openBoardControl('exportProject')),'Включает версии, заметки и комментарии.'),
        row('Предыдущие версии',button('История проекта',()=>openBoardControl('openVersions'))));
    }else form.append(...gated('empty',note('Откройте или создайте проект в библиотеке.')));
  }
  function notificationOptions(){
    const p=data.profile,hide=toggle(p.hide_notifications);
    const start=input(p.quiet_start||'','time'),end=input(p.quiet_end||'','time');
    form.append(title('Уведомления'),note('Настройки действуют на этом Mac.'),
      row('Скрывать текст уведомлений',hide,'Оставлять сообщение о событии без содержимого обсуждения.'),
      title('Тихие часы'),group('ap-grid',field('Начало',start),field('Окончание',end)),
      note('Оставьте оба поля пустыми, чтобы отключить тихие часы.'));
    submit('Сохранить уведомления',()=>{
      if(!services.notifications)return;
      if(!start.value!==!end.value||start.value&&start.value===end.value){
        const invalid=!start.value?start:end;
        valid(invalid,'Укажите начало и окончание тихих часов или очистите оба поля.');return;
      }
      return save('profile',{hide_notifications:hide.checked,quiet_start:start.value,quiet_end:end.value},'Уведомления сохранены');
    });
    for(const el of [start,end])el.oninput=()=>{start.setCustomValidity('');end.setCustomValidity('');};
  }
  function modelLabel(item){
    const same=data.models.filter(m=>m.name===item.name);
    if(same.length===1)return item.name;
    const matches=same.filter(m=>m.model===item.model&&m.kind===item.kind);
    const suffix=matches.length>1?' #'+(matches.indexOf(item)+1):'';
    return [item.name,t(modelKinds[item.kind]),item.model].join(' · ')+suffix;
  }
  function helpers(){
    form.append(note('Подключения и ключи остаются на вашем Mac. Права помощника задаются отдельно для каждого проекта.'),
      group('ap-list-heading',title('На этом Mac'),primary('Добавить помощника',()=>navigate('model'))));
    if(!data.models.length)form.append(note('Добавьте локальную программу, внешний API или модель Ollama.'));
    for(const m of data.models){
      const edit=button('Настроить',()=>navigate('model',m));
      edit.setAttribute('aria-label','Настроить помощника «'+modelLabel(m)+'»');
      const hint=node('small','',modelKinds[m.kind]);
      if(m.model)hint.append(' · ',literal(node('span','',m.model)));
      const access=button('Права',()=>{modelId=m.id;navigate('access');});
      access.setAttribute('aria-label','Права помощника «'+modelLabel(m)+'»');
      form.append(row(m.name,group('ap-helper-actions',access,edit),hint,true));
    }
    if(data.remoteModels?.length){
      form.append(title('Участники проекта'));
      for(const m of data.remoteModels)form.append(row(m.name,node('small','','Права задаёт владелец'),literal(node('small','',m.model)),true));
    }
  }
  function modelForm(){
    const m=editing||{},kind=m.kind||context.setupKind||'codex';
    const types={program:['codex','claude'],api:['openai','anthropic'],local:['ollama']};
    const labels={program:['Программа / CLI','Вход по подписке'],api:['Внешний API','Ключ API'],local:['Локальная модель','Сервис на этом Mac']};
    const defaults={openai:'https://api.openai.com/v1',anthropic:'https://api.anthropic.com/v1',ollama:'http://127.0.0.1:11434'};
    const tiles=group('ap-tiles'),details=group('ap-grid'),provider=choice({});
    const name=input(m.name||'','text',{maxLength:80,required:true});
    const url=input(m.url||'','url',{maxLength:1024}),path=input(m.path||'');
    const secret=literal(input('','password',{autocomplete:'new-password'}));
    const timeout=input(m.timeout||120,'number',{required:true,min:1,max:300});
    const models=window.createAtlasModelPicker({saved:m,provider,address:url,secret,path,signal:pageEvents.signal,clearProbe:()=>show()});
    const explanation=note('');
    const login=button('Проверить вход в Claude Code',async()=>{
      show('Проверяем вход на этом Mac…');
      const result=await api('claude_login',{config:{kind:'claude',path:path.value.trim()}});
      if(result.loggedIn)show('Claude Code подтвердил вход. Теперь можно проверить ответ модели.');
      else show('Claude Code не видит вход на этом Mac. Выполните claude auth login в Терминале и проверьте вход снова.',true);
    });
    function showProvider(reset){
      const k=provider.value,cli=types.program.includes(k),local=k==='ollama';
      if(reset){secret.value='';url.value='';path.value='';dirty=true;show();}
      if(!url.value&&!cli)url.value=defaults[k];
      details.replaceChildren(field('Имя в обсуждениях',name),field(cli?'Программа на этом Mac':'Поставщик',provider));
      if(cli){
        details.append(field('Путь к программе',path,'Оставьте пустым для автоматического поиска.'));
        explanation.textContent='Войдите в программу на этом Mac. Список обновляется без отправки вопросов.';
      }else{
        details.append(field(local?'Адрес локального сервиса':'Адрес сервиса',url));
        if(!local)details.append(field('Секретный ключ на этом Mac',secret));
        explanation.textContent=local?'Атлас показывает только локальные модели Ollama.':'Проверьте адрес перед вводом ключа. Список моделей загружается без отправки вопросов.';
      }
      details.append(models.box,field('Время ожидания, с',timeout));
      if(k==='claude'){
        explanation.textContent='Вход проверяет Claude Code на этом Mac без запроса к модели. Атлас не получает токен.';
        details.append(group('ap-model-tools',login));
      }
      models.prepare();
    }
    function selectType(type,reset){
      Array.from(tiles.children).forEach(b=>b.setAttribute('aria-pressed',String(b.dataset.type===type)));
      provider.replaceChildren(...types[type].map(k=>new Option(modelKinds[k],k)));
      if(!reset)provider.value=kind;
      provider.disabled=type==='local';
      showProvider(reset);
    }
    for(const [type,[label,subtitle]] of Object.entries(labels)){
      const tile=button('',()=>{if(!types[type].includes(provider.value))selectType(type,true);},'ap-tile');
      tile.dataset.type=type;tile.append(node('strong','',label),node('small','',subtitle));tiles.append(tile);
    }
    selectType(Object.keys(types).find(key=>types[key].includes(kind))||'program',false);
    provider.onchange=()=>showProvider(true);
    function request(){
      const k=provider.value,cli=types.program.includes(k),cloud=types.api.includes(k);
      const config={name:name.value.trim(),kind:k,model:models.value(),url:cli?'':url.value.trim(),path:cli?path.value.trim():'',timeout:timeout.valueAsNumber};
      if(m.id)config.id=m.id;
      const changed=cloud&&m.has_secret&&(m.kind!==k||m.url!==config.url);
      if(!valid(secret,changed&&!secret.value?'Для другого адреса введите новый ключ.':''))return null;
      if(!cli&&!url.reportValidity()||!timeout.reportValidity())return null;
      return cloud&&secret.value?{config,secret:secret.value}:{config};
    }
    const check=button('Проверить подключение',()=>{
      const payload=request();
      if(!payload)return;
      if(models.loading())throw Error('Загружаем модели…');
      if(!payload.config.model){models.focus();throw Error('Выберите модель из списка.');}
      show();
      const confirmation=group('ap-probe',literal(node('strong','',payload.config.model)),
        node('p','','Отправить один короткий запрос без данных проекта? Он может расходовать лимит подписки или баланс API.'));
      question(confirmation,'Отправить тест',async()=>{
        show('Ждём ответ модели…');
        await api('model_probe',{...payload,confirm:true});
        show('Модель ответила. Подключение работает.');
      },'ap-primary');
    });
    form.addEventListener('input',()=>show(),{signal:pageEvents.signal});
    form.append(tiles,details,explanation);
    if(m.id)form.append(note('При смене модели или адреса ранее выданные права этого подключения сбрасываются во всех проектах.'));
    if(m.id)form.append(button('Удалить помощника',()=>question('Удалить «'+m.name+'» с этого Mac? Для новых запросов потребуется другое подключение.','Удалить помощника',()=>save('model_remove',{model:m.id},'Помощник удалён','helpers')),'ap-danger'));
    submit(m.id?'Сохранить помощника':'Добавить помощника',()=>{
      if(!valid(name,name.value.trim()?'':'Введите имя помощника.'))return;
      if(!models.value()){models.focus();throw Error('Выберите модель из списка.');}
      const payload=request();
      if(payload)return save('model_save',payload,'Подключение сохранено','helpers');
    },button('К помощникам',()=>navigate('helpers')),check);
  }
  function policy(){
    if(!data.models.length){
      form.append(note('Сначала добавьте помощника на этом Mac.'));
      actions.append(primary('Добавить помощника',()=>navigate('model')));return;
    }
    const m=data.models.find(item=>item.id===modelId)||data.models[0];
    modelId=m.id;
    const picker=choice(Object.fromEntries(data.models.map(item=>[item.id,modelLabel(item)])),m.id);
    for(const option of picker.options)literal(option);
    picker.setAttribute('data-instant','');
    picker.onchange=()=>{
      const next=picker.value;picker.value=m.id;
      execute(()=>leave(()=>{modelId=next;render();form.querySelector('.ap-assistant select').focus();}));
    };
    targetPicker('Помощник',picker,'ap-assistant');
    const grant=data.permissions?.[m.id]||{},expected=data.permissionVersions[m.id];
    const access=tab==='access';
    const pending=access?permissionFields(grant):limitFields(grant);
    async function apply(changes){
      const latest=await settings();
      const missing=!board.startsWith('disk:')&&!board.startsWith('board:')&&!latest.projects.some(p=>p.board===board);
      if(missing||latest.room?.role!==data.room?.role||latest.room?.state!==data.room?.state||
          latest.room?.peer!==data.room?.peer){
        data=latest;render();
        throw Error('Доступ к проекту изменился. Откройте настройки заново.');
      }
      const connection=latest.models.find(item=>item.id===m.id);
      if(!connection||['name','model','kind','url','path'].some(k=>m[k]!==connection[k]))throw Error('Подключение изменилось в другом окне. Откройте настройки заново.');
      const before=latest.permissions?.[m.id]||{};
      if(Object.keys(changes).some(k=>before[k]!==grant[k]))throw Error('Права изменились в другом окне. Откройте настройки заново и проверьте их.');
      return save('permission',{model:m.id,expected,policy:{...before,...changes}},'Сохранено для «'+modelLabel(m)+'»');
    }
    submit(access?'Сохранить права':'Сохранить лимиты',()=>{
      const changes=pending();
      if(!access)return apply(changes);
      const details=group('ap-confirm-grant',literal(node('strong','',boardName()+' · '+modelLabel(m))),permissionSummary(changes));
      question(details,'Подтвердить права',()=>apply(changes),'ap-primary');
    },button(access?'Контекст и лимиты':'Права на этом Mac',()=>navigate(access?'limits':'access')));
  }
  function permissionSummary(policy){
    const names={reply:'Ответы',variant:'Варианты',external:'Передача внешней модели',read:'Чтение файлов',write:'Правки в копии'};
    const levels={ask:'С подтверждением',allow:'Без подтверждения',deny:'Запрещено'};
    const who=policy.reply==='deny'?'Ответы запрещены. Помощник не сможет выполнять запросы.':
      !data.room?'В личном проекте помощника можете запускать только вы.':
      policy.initiator==='team'?'Запросить помощь сможете вы и редактор проекта.':'Запросить помощь сможете только вы.';
    const summary=group('ap-summary',node('strong','',who));
    for(const [level,label] of Object.entries(levels)){
      const keys=Object.keys(names).filter(key=>policy[key]===level);
      if(!keys.length)continue;
      const line=node('p');
      line.append(node('span','',label),' · ');
      for(const [i,key] of keys.entries()){
        if(i)line.append(' · ');
        line.append(node('span','',names[key]));
      }
      summary.append(line);
    }
    return summary;
  }
  function permissionFields(grant){
    const output=group('ap-preview ap-rights');
    output.setAttribute('role','status');
    const initiator=choice({self:'Только я',team:'Я и редактор проекта'},grant.initiator||'self');
    form.append(output);
    if(data.room)form.append(row('Кто может запросить этого помощника',initiator));
    const labels={reply:'Отвечать по материалам проекта',variant:'Создавать вариант на доске',external:'Передавать контекст внешней модели',read:'Читать выбранные файлы',write:'Подготовить правки в отдельной копии'};
    const levels={deny:'Запретить',ask:'Спросить меня',allow:'Разрешить'};
    const box=group('ap-matrix',group('ap-matrix-row',node('small','','Действие'),...Object.values(levels).map(x=>node('small','',x))));
    const inputs={};
    for(const [key,label] of Object.entries(labels)){
      const line=group('ap-matrix-row',node('span','',label));
      line.setAttribute('role','radiogroup');line.setAttribute('aria-label',label);
      inputs[key]=[];
      for(const [id,text] of Object.entries(levels)){
        const control=input(id,'radio',{name:key,checked:(grant[key]||'deny')===id});
        control.setAttribute('aria-label',text);
        const item=node('label');item.append(control,node('small','',text));line.append(item);inputs[key].push(control);
      }
      box.append(line);
    }
    form.append(box);
    const current=()=>({initiator:initiator.value,...Object.fromEntries(Object.entries(inputs).map(([k,list])=>[k,list.find(n=>n.checked)?.value||'deny']))});
    const update=()=>output.replaceChildren(
      node('small','',dirty?'После подтверждения':'Сейчас'),permissionSummary(current()));
    form.addEventListener('input',update,{signal:pageEvents.signal});
    update();
    form.append(note('Лимиты и ограничения папки продолжают действовать.'));
    return current;
  }
  function limitFields(grant){
    const neighbors=toggle(grant.neighbors),attachments=toggle(grant.attachments);
    const daily=input(grant.daily_runs??20,'number',{required:true,min:1,max:500});
    const amount=input(grant.api_limit??0,'number',{required:true,min:0,max:1000000000});
    const expiry=input(grant.expiry??60,'number',{required:true,min:1,max:1440});
    form.append(title('Материалы запроса'),row('Включать соседние экраны',neighbors),
      row('Разрешить вложения',attachments,'Для внешнего сервиса также действуют права на передачу данных.'),
      title('Лимиты и ожидание'),row('Запусков в сутки',daily,'От 1 до 500.'),
      row('Символов в сутки для API',amount,'0 снимает ограничение по объёму. Стоимость определяет поставщик.'),
      row('Срок ожидания, мин',expiry,'От 1 минуты до суток.'));
    preview(()=>daily.value&&expiry.value?'После '+daily.value+' запусков до следующего дня действует ограничение. Просроченный запрос не запускается.':'Укажите предел запусков и срок ожидания.');
    return ()=>({neighbors:neighbors.checked,attachments:attachments.checked,daily_runs:daily.valueAsNumber,api_limit:amount.valueAsNumber,expiry:expiry.valueAsNumber});
  }
  function decisions(){
    const rules=data.rules||{},opts={any:'Любой редактор',both:'Оба участника',owner:'Владелец проекта'};
    const owner=!data.room||data.room.role==='owner';
    const accept=choice(opts,rules.accept||'any'),develop=choice(opts,rules.develop||'any');
    if(!data.room){
      for(const select of [accept,develop])select.querySelector('[value=both]').disabled=true;
      form.append(note('Чтобы требовать согласия двух участников, сначала пригласите коллегу.'));
    }
    accept.disabled=develop.disabled=!owner;
    form.append(title('Решения участников'),row('Сделать вариант основным',accept),
      row('Передать в разработку',develop,'Для начала работы потребуется отдельное поручение.'),
      row('Менять правила проекта',node('span','','Владелец проекта')));
    preview(()=>{
      const votes={any:'любой редактор',both:'оба участника вместе',owner:'владелец проекта'};
      return 'Кто утверждает предложенную версию — '+votes[accept.value]+'. Кто разрешает разработку — '+votes[develop.value]+'. Доступ к коду определяет владелец рабочего Mac.';
    });
    if(!owner){form.append(note('Попросите владельца проекта изменить правила.'));return;}
    submit('Сохранить правила',()=>save('rules',{accept:accept.value,develop:develop.value},'Правила проекта сохранены'));
  }
  function repository(){
    const repo=data.repo||{},root=input(repo.root||'');
    const paths=node('textarea');paths.rows=4;paths.value=(repo.paths||[]).join('\n');
    const mcp=toggle(repo.mcp),cli=toggle(repo.cli);
    form.append(note('Папка и доступ к ней настраиваются отдельно на каждом Mac.'),
      title('Исходники на этом Mac'),field('Полный путь к папке проекта',root),
      field('Разрешённые пути',paths,'Укажите до 12 файлов относительно папки проекта. Каждый путь с новой строки.'),
      title('Инструменты помощников'),row('MCP',mcp,'Локальное подключение к материалам проекта.'),row('Локальные команды Атласа',cli));
    const selected=()=>[...new Set(paths.value.split(/\r?\n/).map(s=>s.trim()).filter(Boolean))];
    preview(()=>root.value.trim()?'Пути в этом проекте — '+selected().length+'. Для чтения и подготовки правок всё равно нужны права помощника. Правки сохраняются в отдельной копии.':'Укажите рабочую папку, чтобы помощник мог запрашивать доступ к исходникам.');
    submit('Сохранить подключение',()=>save('repo_save',{root:root.value.trim(),paths:selected(),mcp:mcp.checked,cli:cli.checked},'Доступ к исходникам сохранён'),
      button('Права помощника',()=>navigate('access')));
  }
  function auto(){
    if(!context.thread||!board){
      form.append(note('Откройте диалог и выберите «Автоучастие». Помощники будут отвечать только в выбранном обсуждении.'),
        primary('Открыть диалоги',()=>leave(()=>{dialog.close();return window.atlasScope.discuss(board);})));
      return;
    }
    const stored=data.auto||{},models=[...data.models,...(data.remoteModels||[])];
    if(context.threadTitle)form.append(group('ap-thread',node('small','','Обсуждение проекта'),
      literal(node('p','',context.threadTitle))));
    if(!models.length&&!stored.enabled){
      form.append(note('Для автоучастия нужен подключённый помощник.'));
      actions.append(primary('Добавить помощника',()=>navigate('model')));return;
    }
    const enabled=toggle(stored.enabled),mode=choice({single:'Один помощник',both:'Два мнения',consensus:'Общий ответ'},stored.mode||'single');
    const delay=input(stored.delay??10,'number',{required:true,min:5,max:300});
    const limit=input(stored.limit??3,'number',{required:true,min:1,max:10});
    const members=models.map(m=>({m,box:input(m.id,'checkbox',{checked:stored.models?.includes(m.id)??false})}));
    const list=group('ap-members',...members.map(({m,box})=>row(m.name,box,literal(node('small','',m.model)),true)));
    form.append(row('Автоучастие',enabled,'Новые сообщения людей в этой ветке могут запускать помощников.'),
      row('Формат',mode),title('Участники'),list,title('Когда остановиться'),
      row('Пауза после сообщения, с',delay,'От 5 до 300 секунд.'),row('Предел запусков в ветке',limit,'От 1 до 10.'));
    const selected=()=>members.filter(item=>item.box.checked);
    const count=()=>mode.value==='single'?1:2;
    const update=()=>{
      for(const field of [mode,limit,delay,...members.map(x=>x.box)])field.disabled=!enabled.checked;
    };
    enabled.onchange=update;update();
    preview(()=>{
      if(!enabled.checked)return 'Помощник будет отвечать только по явному запросу.';
      if(selected().length!==count())return count()===1?'Выберите одного помощника.':'Выберите двух помощников.';
      return 'После паузы '+delay.value+' с запрос получат '+selected().map(x=>x.m.name).join(' и ')+'. Возможны расходы по тарифу поставщика. Права и лимиты каждого Mac сохраняются.';
    });
    submit('Сохранить автоучастие',()=>{
      if(enabled.checked&&selected().length!==count())throw Error(count()===1?'Выберите одного помощника.':'Выберите двух помощников.');
      return save('auto',{thread:context.thread,language:document.documentElement.lang,enabled:enabled.checked,mode:mode.value,models:selected().map(x=>x.m.id),delay:delay.valueAsNumber,limit:limit.valueAsNumber},'Правила для этой ветки сохранены');
    });
  }
  const internetLabel='Через интернет · Пробный режим';
  const isInternet=url=>typeof url==='string'&&url.startsWith('iroh://');
  const isCloudflare=url=>typeof url==='string'&&url.startsWith('atlas-cf://');
  const externalServer=s=>!s.direct&&!s.internet&&!s.cloudflare&&!isInternet(s.url)&&!isCloudflare(s.url);
  const cloudNotice='Изменения передаются через Cloudflare в зашифрованном виде. Оставьте Атлас открытым на обоих Mac. После обрыва обмен продолжится автоматически.';
  function routeLabel(url){
    if(isCloudflare(url))return 'Cloudflare';
    return isInternet(url)?window.atlasLanguage.t('Через интернет')+' · '+ownerId(url):url;
  }
  function ownerId(url){
    const id=new URL(url).hostname;
    return id.slice(0,8)+'…'+id.slice(-4);
  }
  function internetName(url){
    const name=node('span','ap-internet-name');
    name.append(node('span','','Через интернет'),' · ',literal(node('span','',ownerId(url))));
    return name;
  }
  function internetNotice(label=internetLabel){
    return group('ap-internet-notice',node('strong','',label),
      note('Оба Mac должны быть в сети. Статический IP и настройка портов не нужны.'),
      note('Публичные узлы iroh видят сетевые адреса, время и объём передачи. Иногда они пересылают зашифрованные данные. Содержимое остаётся закрытым.'),
      note('Атлас возобновляет связь при открытии, пока вы не остановите её в настройках. Для постоянной работы подключите свой сервер.'));
  }
  function internet(){
    const state=data.internet,cloud=data.cloudflare;
    if(cloud?.available){
      const active=toggle(cloud.enabled);
      active.dataset.instant='';
      active.onchange=()=>{
        const enabled=active.checked;
        execute(async()=>{
          try{
            await save('cloudflare_set',{enabled,consent:true},
              enabled?'Связь через Cloudflare включена':'Связь через Cloudflare выключена. Правки сохранены на этом Mac.');
          }catch(error){active.checked=cloud.enabled;throw error;}
        });
      };
      form.append(row('Связь через Cloudflare',active,cloudNotice));
      if(!state?.available){
        actions.append(button('Войти по приглашению',()=>toTeam('join')));
        if(cloud.can_host)actions.append(invite(true));
        return;
      }
      if(state.enabled)form.append(title('iroh · Пробный режим'));
    }
    if(!state?.available){
      form.append(title('Пробный режим недоступен'),note('Для пробной связи нужен комплект Атласа с модулем интернет-соединения.'));
      actions.append(button('Служба обмена',()=>navigate('servers')),button('Напрямую между Mac',()=>navigate('direct')));return;
    }
    const guests=data.servers.filter(s=>s.internet&&!s.owner);
    const start=host=>save('internet_start',{consent:true,host},'Пробная связь через интернет разрешена');
    if(state.enabled)diagnosticView('relays');
    else form.append(internetNotice(cloud?.available?'iroh · Пробный режим':internetLabel));
    form.append(title('На этом Mac'),row('Пробная связь',node('span','',state.enabled?'Разрешена':'Выключена')));
    if(!state.enabled&&state.portmap){
      const port=toggle(true);
      port.dataset.instant='';
      port.onchange=()=>{
        port.checked=true;
        execute(()=>save('relay_portmap',{enabled:false}));
      };
      form.append(row('Автопроброс UDP-порта',port,
        'Позволяет Атласу запросить открытие порта на роутере. Применяется после перезапуска приложения.'));
    }
    if(state.url)form.append(row('Свой канал',literal(node('span','',ownerId(state.url))),state.running?'Канал запущен':'Канал остановлен'));
    if(guests.length){
      form.append(title('Каналы по приглашению'));
      for(const guest of guests)form.append(row('ID владельца',literal(node('span','',ownerId(guest.url)))));
    }
    if(state.enabled){
      actions.append(button('Остановить связь через интернет',()=>question(
        'Остановить все подключения iroh на этом Mac? Обмен через свой сервер и частную сеть продолжится.',
        'Остановить подключения',()=>save('internet_stop',{},'Пробная связь остановлена')),'ap-danger'));
    }else if(guests.length&&!state.hosting){
      actions.append(primary('Разрешить и возобновить связь',()=>start(false)));
    }else if(!state.hosting){
      actions.append(button('Войти по приглашению',()=>toTeam('join')));
    }
    if(state.running&&state.enabled){
      actions.append(invite(true));
    }else if(state.enabled&&!state.hosting){
      actions.append(primary('Создать свой канал',()=>start(true)));
    }else if(!guests.length||state.enabled||state.hosting){
      actions.append(primary(state.hosting?'Разрешить и запустить свой канал':'Разрешить связь через iroh',()=>start(true)));
    }
    if(state.enabled)form.append(internetNotice());
    form.append(title('Другие способы подключения'),
      row('Для постоянной работы',button('Свой сервер',()=>navigate('servers'))),
      row('В частной сети',button('Напрямую между Mac',()=>navigate('direct'))));
  }
  function devices(){
    const room=data.room;
    if(!room){
      form.append(title('Личный проект'),note('Проект хранится на этом Mac. При приглашении проверьте роль участника, способ обмена и состав общей копии.'));
      if(data.internet?.available)form.append(row(internetLabel,button('Подробнее',()=>navigate('internet'))));
      form.append(
        row('Через сервер',button('Служба обмена',()=>navigate('servers')),'Участники могут работать в разное время.'),
        row('Прямая связь',button('Напрямую между Mac',()=>navigate('direct')),'Нужен доступный маршрут между двумя компьютерами.'));
      actions.append(button('Войти по приглашению',()=>toTeam('join')),primary('Пригласить коллегу',()=>toTeam('share')));return;
    }
    const states={active:'Доступ подтверждён',inviting:'Нужно приглашение',invited:'Приглашение создано',pending:'Ожидается подтверждение',confirming:'Проверка устройства',receiving:'Получаем проект',revoked:'Доступ отозван',denied:'Приглашение отклонено'};
    const owner=room.role==='owner',peer=room.peer_name&&room.peer_name!=='Этот Mac'?room.peer_name:'Второй Mac';
    const route=isInternet(room.server)?internetName(room.server):literal(node('small','',routeLabel(room.server)));
    form.append(row('Обмен',node('span','',states[room.state]||'Проверьте состояние устройства'),route),
      title('Участники и устройства'),
      row(data.profile.name||'Этот Mac',node('span','',roles[room.role]||'Участник'),'Этот Mac',!!data.profile.name));
    if(room.peer||room.pending)form.append(row(peer,node('span','',roles[room.peer_role]||'Участник'),null,peer!=='Второй Mac'));
    if(Number.isSafeInteger(room.queued))form.append(row('Изменений в очереди',node('span','',room.queued)));
    if(room.state==='active'&&owner){
      form.append(note('После отзыва устройство не получит новые данные. Уже скачанные копии останутся у участника.'));
      actions.append(button('Отозвать доступ',()=>question('Отозвать доступ участника «'+peer+'» к проекту «'+boardName()+'»? Для повторного подключения потребуется новое приглашение.','Отозвать доступ',()=>save('revoke',{},'Доступ отозван')),'ap-danger'));
    }else if(room.state==='inviting'&&owner){
      actions.append(primary('Создать приглашение',()=>toTeam('share')));
    }else if(room.pending||['invited','pending','confirming'].includes(room.state)){
      form.append(note('Сверьте с коллегой четыре слова по другому каналу. Подтверждайте устройство только при полном совпадении.'));
      if(owner)actions.append(button('Отменить приглашение',()=>question('Отменить приглашение в «'+boardName()+'»? Для входа потребуется новая ссылка.','Отменить приглашение',()=>save('reject',{},'Приглашение отменено')),'ap-danger'));
      if(room.pending||room.state==='pending')actions.append(primary('Проверить устройство',()=>toTeam('devices')));
      else if(room.state==='invited')actions.append(primary('Обновить приглашение',()=>toTeam('share')));
    }
    actions.append(button('Обновить',()=>load()));
  }
  function direct(){
    const d=data.direct||{},addresses=d.addresses||[];
    form.append(note('Для прямой связи оба Mac должны быть доступны в одной частной сети. До подключения изменения остаются в локальной очереди.'));
    if(d.running){
      form.append(title('На этом Mac'),row('Служба запущена',literal(node('span','',d.host+(d.port?' · '+d.port:'')))),
        note('Остановка приостановит прямую связь по всем проектам, использующим эту службу.'));
      actions.append(button('Остановить',()=>question('Остановить прямую связь на этом Mac? Обмен продолжится после повторного запуска.','Остановить связь',()=>save('direct_stop',{},'Прямая связь остановлена')),'ap-danger'),
        invite(true));
    }else if(!addresses.length){
      form.append(title('Нет доступного сетевого адреса'),note('Подключите Mac к частной сети и обновите список адресов.'));
      actions.append(button('Служба обмена',()=>navigate('servers')),primary('Обновить адреса',()=>load()));
    }else{
      const host=literal(choice(Object.fromEntries(addresses.map(a=>[a,a])),addresses.includes(d.host)?d.host:addresses[0]));
      const port=input(d.port||0,'number',{min:0,max:65535,required:true});
      form.append(row('Сетевой адрес этого Mac',host),row('Порт',port,'Оставьте 0 для автоматического выбора.'),
        note('После запуска можно пригласить участника в выбранный проект. Доступ подтверждается отдельно.'));
      submit('Запустить прямую связь',()=>save('direct_start',{host:host.value,port:port.valueAsNumber},'Прямая связь запущена'));
    }
  }
  function origin(value){
    const raw=value.trim();
    let url;
    try{url=new URL(raw.includes('://')?raw:'https://'+raw);}
    catch{throw Error('Проверьте адрес сервера.');}
    const loopback=url.protocol==='http:'&&['127.0.0.1','[::1]'].includes(url.hostname);
    if((url.protocol!=='https:'&&!loopback)||url.username||url.password||url.search||url.hash||url.pathname!=='/')throw Error('Введите HTTPS-адрес сервера без пути, параметров и пароля.');
    return url.origin;
  }
  function installGuide(){
    const guide=node('details','ap-guide'),domain=input('','text',{placeholder:'atlas.example.org',maxLength:253});
    const method=choice({docker:'Docker Compose',native:'Без Docker · systemd'},'docker');
    const proxy=toggle(false),code=literal(node('pre','ap-code'));
    for(const c of [domain,method,proxy])c.setAttribute('data-instant','');
    const copy=button('Скопировать команды',async()=>{
      try{await navigator.clipboard.writeText(code.textContent);show('Команды скопированы');}
      catch{const selection=window.getSelection();selection.selectAllChildren(code);show('Команды выделены. Нажмите ⌘C, чтобы скопировать их.');}
    });
    function update(){
      const host=domain.value.trim().toLowerCase();
      const ok=host.includes('.')&&host.split('.').every(p=>/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(p));
      code.hidden=copy.hidden=!ok;
      code.textContent=ok?['make doctor','make install MODE='+method.value+' DOMAIN='+host+(proxy.checked?' PROXY=external':''),'make status','make pair'].join('\n'):'';
      domain.setAttribute('aria-invalid',String(!!host&&!ok));
      message.textContent=ok?'Выполните эти команды в каталоге проверенного выпуска на Linux.':'Укажите домен сервера без протокола и порта.';
    }
    const message=note('');
    guide.addEventListener('input',update);update();
    guide.append(node('summary','','Установить свой сервер на Linux'),group('ap-grid',field('Домен сервера',domain),field('Способ установки',method)),
      row('Уже есть HTTPS-прокси',proxy),message,code,copy,
      note('Оба способа поддерживают make status, make logs, make restart, make stop, make start, make backup, make update и make rollback. Инструкция по восстановлению входит в комплект сервера.'));
    return guide;
  }
  function servers(){
    async function check(url,output){
      show('Проверяем связь…');
      const result=await api('server_check',{url});
      if(!result.ok)throw Error('Служба не ответила. Проверьте адрес и повторите попытку.');
      output.textContent='Служба ответила'+(Number.isFinite(result.ms)?' за '+Math.round(result.ms)+' мс':'');
      show('Связь проверена');
    }
    form.append(note('Владелец подключает свой сервер один раз. Для входа в проект коллега использует приглашение.'));
    for(const server of (data.servers||[]).filter(externalServer)){
      const message=note('');
      form.append(row(server.url,button('Проверить связь',()=>check(server.url,message)),server.owner?'Сервер владельца':'Подключён по приглашению',true),message);
    }
    const address=input('','text',{placeholder:'https://atlas.example.org',required:true,maxLength:512});
    const secret=literal(input('','password',{autocomplete:'new-password',required:true,maxLength:4096}));
    const result=note('');
    function parseCode(raw){
      if(!raw.trim().startsWith('{'))return false;
      let json;
      try{json=JSON.parse(raw);}catch{throw Error('Вставьте весь ответ команды make pair.');}
      if(typeof json.code!=='string'||!json.code.trim()||typeof json.url!=='string')throw Error('В ответе make pair нужны адрес и код владельца.');
      address.value=origin(json.url);secret.value=json.code;dirty=true;result.textContent='';
      show('Проверьте адрес сервера перед привязкой.');
      return true;
    }
    for(const field of [address,secret]){
      field.onpaste=e=>{
        const text=e.clipboardData?.getData('text')||'';
        if(!text.trim().startsWith('{'))return;
        e.preventDefault();execute(()=>parseCode(text));
      };
      field.oninput=()=>{
        result.textContent='';
        if(field.value.trimStart().startsWith('{')){
          const text=field.value;field.value='';
          execute(()=>parseCode(text));
        }
      };
    }
    form.append(installGuide(),title('Привязать сервер к этому Mac'),field('Адрес службы',address),
      field('Одноразовый код владельца',secret,'Вставьте код или весь ответ make pair. Код действует 10 минут.'),
      result,
      note('Сверьте адрес с доменом своего сервера. Для подключения не нужны пароль от Linux и ключ SSH.'));
    submit('Привязать сервер',()=>{
      const url=origin(address.value);
      if(!valid(secret,secret.value.trim()?'':'Введите код владельца.'))return;
      return save('pair',{url,code:secret.value.trim()},'Сервер привязан к этому Mac');
    },button('Войти по приглашению',()=>toTeam('join')),invite());
  }
  return {open,internet:{label:internetLabel,isInternet,isCloudflare,routeLabel,cloudNotice,ownerId,name:internetName,notice:internetNotice}};
})();
