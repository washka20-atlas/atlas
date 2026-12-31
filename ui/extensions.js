'use strict';

(()=>{
  const native=window.webkit?.messageHandlers?.atlasPlugins;
  if(window!==window.top||location.pathname!=='/index.html'||typeof native?.postMessage!=='function')return;
  const tabs={plugins:'Плагины',local:'Локальные',commands:'Команды',layout:'Рабочее пространство'};
  const sectionPackages=['projects','inbox','boards','screens'];
  let presets=[
    ['Командная работа',['library','canvas','artifacts','discussions','tasks','notifications','team'],sectionPackages],
    ['Дизайн',['library','canvas','artifacts'],['projects','boards','screens']],
    ['Личное',['library','tasks'],['projects']],
    ['Без плагинов',[],[]]
  ];
  function presetIds([,keys,parts]){
    const names=plugins.some(p=>p.panel==='section')?[...keys,...parts]:keys;
    return names.map(key=>'atlas.'+key);
  }
  const descriptions={
    'atlas.library':'Недавние экраны, закреплённые проекты и корзина.',
    'atlas.projects':'Находите проекты и документы в библиотеке.',
    'atlas.boards':'Работайте со списком холстов.',
    'atlas.screens':'Просматривайте все экраны в одной галерее.',
    'atlas.inbox':'Следите за упоминаниями и ответами коллег.',
    'atlas.canvas':'Сравнивайте экраны и оставляйте комментарии.',
    'atlas.artifacts':'Открывайте HTML-файлы отдельно от досок.',
    'atlas.tasks':'Ведите задачи и отмечайте выполненное.',
    'atlas.discussions':'Обсуждайте работу в диалогах и на холсте.',
    'atlas.team':'Синхронизируйте правки с коллегами.',
    'atlas.tools':'Доступ ИИ к выбранным файлам через MCP.',
    'atlas.notifications':'Получайте уведомления об изменениях.',
    'atlas.assistants':'Подключайте модели для работы над проектом.',
    'atlas.backups':'Сохраняйте резервные копии проектов.',
    'atlas.diagnostics':'Проверяйте журнал ошибок на этом Mac.',
    'atlas.lessons':'Знакомьтесь с возможностями холста.'
  };
  const sections=window.atlasScope.sections;
  const defaultOrder=sections.map(([key])=>key);
  const knownOrder=order=>Array.isArray(order)&&order.length===defaultOrder.length&&
    defaultOrder.every(id=>order.includes(id));
  const keyOf=({id,command})=>id+':'+command;
  let plugins=[],retained=[],layout={},mcpMode='',historyMiB,generation=0,pending=false,view;
  const active=()=>plugins.filter(p=>p.enabled);
  const actions=()=>active().flatMap(p=>(p.actions||[]).map(a=>({...a,id:p.id,name:p.name,extension:p.editor?.extension})));
  const selected=()=>document.body.dataset.mode==='canvas'&&!!window.atlasHost.pluginTarget();
  const allowed=a=>a.places.includes('editor')||selected();
  function placement(){
    return {side:layout.side==='right'?'right':'left',density:layout.density==='dense'?'dense':'regular',
      order:knownOrder(layout.order)?layout.order:defaultOrder};
  }
  function apply(state){
    if(!Array.isArray(state?.plugins))throw Error('Не удалось получить список плагинов.');
    plugins=state.plugins;
    if(state.presets)presets=[...state.presets,['Без плагинов',[],[]]];
    retained=(state.retained||[]).filter(id=>!plugins.some(p=>p.id===id&&p.installed));
    if(plugins.some(p=>p.panel==='section')){
      const keys=[...sectionPackages,'artifacts','library'];
      window.atlasScope.applySections(Object.fromEntries(keys.map(key=>[key,plugins.some(p=>p.id==='atlas.'+key&&p.enabled)])));
    }
    layout=state.layout||{};
    mcpMode=state.mcpMode;historyMiB=state.historyMiB;
    const {side,density}=placement();
    document.documentElement.dataset.panelSide=side;
    document.documentElement.dataset.panelDensity=density;
    dispatchEvent(new Event('atlas-layout'));
  }
  function arrange(root){
    const controls=[...root.querySelectorAll('[data-nav]')];
    const sorted=placement().order.map(id=>controls.find(c=>c.dataset.nav===id)).filter(Boolean);
    if(sorted.some((node,i)=>node!==controls[i]))controls[0].before(...sorted);
  }
  async function refresh(){
    if(pending)return;
    const ticket=++generation;
    try{
      const state=await native.postMessage({action:'list'});
      if(ticket!==generation)return;
      if(state.error)throw Error(state.error);
      apply(state);
      view?.refresh();
    }catch(error){
      if(ticket===generation){
        plugins=[];
        dispatchEvent(new Event('atlas-layout'));
        view?.failure(error);
      }
    }
  }
  function parseSet(code){
    let value;
    try{value=JSON.parse(code);}catch{throw Error('Вставьте код набора целиком.');}
    const {plugins:ids,layout:panel}=value||{};
    if(value?.version!==1||!Array.isArray(ids)||ids.length>256||new Set(ids).size!==ids.length||
      !ids.every(id=>typeof id==='string'&&/^[a-zA-Z0-9._-]{1,128}$/.test(id))||
      !knownOrder(panel?.order)||!['left','right'].includes(panel.side)||!['regular','dense'].includes(panel.density))
      throw Error('Неверный формат набора.');
    return {ids,layout:{side:panel.side,density:panel.density,order:panel.order}};
  }
  function render(ui){
    const {tab,form,node,row,group,button,choice,input,toggle,title,note,field,primary,literal,question,execute,
      show,navigate,signal,focus}=ui;
    const root=group('ap-extensions');
    form.append(root);
    const buttons=(...list)=>group('ap-extension-buttons',...list);
    const raw=text=>literal(node('span','',text));
    const find=id=>plugins.find(p=>p.id===id);
    const names=ids=>ids.map(id=>find(id)?.name||id).join(' · ');
    const back=()=>button('Назад',()=>{show();draw();});
    let screen='',current='',query='',output;
    function instant(control){
      control.dataset.instant='';
      return control;
    }
    function select(label,values,value,change){
      const picker=instant(choice(values,value));
      picker.onchange=()=>{
        const next=picker.value;
        picker.value=value;
        execute(()=>change(next));
      };
      return row(label,picker);
    }
    function failure(error){
      show(error.message||'Не удалось получить список плагинов.',true);
      if(!root.childElementCount)root.append(button('Повторить',refresh));
    }
    async function send(action,fields={},key=''){
      if(pending)return;
      pending=true;++generation;
      show('Подождите…');
      try{
        const state=await native.postMessage({action,...fields});
        if(state?.error)throw Error(state.error);
        apply(state);
        if(signal.aborted)return;
        show(state.notice||'');
        if(state.preview){preview(state.preview);return;}
        if(state.output!=null){
          if(!output?.isConnected){
            output=literal(node('textarea'));
            output.readOnly=true;
            root.prepend(field('Результат',output));
          }
          output.value=state.output;
          focus(output);return;
        }
        draw(action==='layout'||action==='run'?screen:'',key);
      }finally{pending=false;}
    }
    function preview(item){
      screen='preview';
      root.replaceChildren(title('Проверка плагина'),raw(item.name+' · '+item.version),note(item.id),
        title('Запрошенные права'),...item.permissions.map(raw),buttons(back(),primary('Установить',()=>send('install',{token:item.token}))));
      if(!item.permissions.length)root.querySelector('.ap-extension-buttons').before(note('Дополнительные права не нужны.'));
    }
    function share(){
      const code=literal(node('textarea'));
      code.readOnly=true;
      code.value=JSON.stringify({version:1,plugins:active().map(p=>p.id),layout:placement()});
      root.append(title('Поделиться набором'),note('Передаются только список включённых плагинов и расположение панелей.'),
        field('Код набора',code),buttons(back(),primary('Скопировать',async()=>{
          try{await navigator.clipboard.writeText(code.value);show('Код скопирован');}
          catch{code.select();focus(code);show('Нажмите ⌘C, чтобы скопировать код.');}
        })));
    }
    function receive(){
      const code=instant(literal(node('textarea')));
      code.maxLength=65536;
      root.append(title('Получить набор'),field('Код набора',code),
        buttons(back(),primary('Проверить состав',()=>review(parseSet(code.value)))));
    }
    function review(set){
      screen='review';
      const missing=set.ids.filter(id=>!find(id));
      const install=set.ids.map(find).filter(p=>p&&!p.installed);
      const disable=active().filter(p=>!set.ids.includes(p.id)).map(p=>p.id);
      const apply=primary('Применить набор',()=>send('preset',set));
      show();
      root.replaceChildren(title('Состав набора'),raw(names(set.ids)||'—'));
      if(disable.length)root.append(title('Будут выключены'),raw(names(disable)));
      if(set.layout){
        root.append(title('Панель разделов'),note(set.layout.side==='left'?'Слева':'Справа'),
          note(set.layout.order.map(id=>sections.find(([key])=>key===id)[1]).join(' · ')));
      }
      if(install.length){
        root.append(title('Установка и запрошенные права'));
        for(const p of install)root.append(note(p.name+' · '+p.version),raw(p.permissions.join(' · ')||'—'));
      }
      if(missing.length){
        root.append(title('Сначала установите плагины'),raw(names(missing)));
        apply.disabled=true;
      }
      root.append(note('Документы и ранее выданные права сохранятся.'),buttons(back(),apply));
    }
    function sets(){
      root.append(title('Сменить набор'),note('Выберите состав для всех проектов на этом Mac.'));
      for(const preset of presets){
        const [label]=preset,ids=presetIds(preset);
        const use=button('Выбрать',()=>review({ids}));use.setAttribute('aria-label',label);
        root.append(row(label,use,raw(names(ids)||'—')));
      }
      root.append(back());
    }
    function plugin(item){
      const {id,name,version,enabled,installed,permissions=[],local,update,canRollback}=item;
      const more=button('',()=>{current=current===id?'':id;draw('',id);},'ap-plugin-more');
      more.setAttribute('aria-label',(current===id?'Скрыть':'Подробнее')+' · '+name);
      more.append(window.atlasScope.icon('chevron-down'));
      more.setAttribute('aria-expanded',String(current===id));
      const control=instant(toggle(enabled));
      control.setAttribute('aria-label',name);
      control.onchange=()=>{
        control.checked=enabled;
        if(enabled&&item.busy){
          const disable=disposition=>send('set',{id,enabled:false,disposition},id);
          const options=buttons(button('Назад',()=>draw()),primary('Завершить и выключить',()=>disable('finish')));
          if(item.cancellable)options.append(button('Отменить операцию и выключить',()=>disable('cancel'),'ap-danger'));
          screen='busy';
          root.replaceChildren(title('Операция ещё выполняется'),raw(name),options);
          return;
        }
        execute(()=>send('set',{id,enabled:!enabled},id));
      };
      const install=()=>question(group('ap-confirm-grant',raw(name+' · '+(update||version)),note('Запрошенные права'),
        raw((item.updatePermissions||permissions).join(' · ')||'—')),installed?'Обновить':'Установить',
        ()=>send('update',{id},id),'ap-primary');
      const action=tab==='updates'?update?button('Обновить',install):note('Нет обновлений'):
        installed?control:button('Установить',install);
      const info=[id,version,update?'→ '+update:''].filter(Boolean).join(' · ');
      const line=row(name,buttons(more,action),tab==='updates'?raw(info):descriptions[id]||raw(info),true);
      line.dataset.plugin=id;
      const icon=window.atlasScope.icon(local?'terminal':id==='atlas.library'?'folder-open':id==='atlas.tasks'?'rows-2':
        id==='atlas.discussions'?'messages-square':id==='atlas.team'?'users':id==='atlas.canvas'?'panel-top':'file');
      line.prepend(icon);
      root.append(line);
      if(current!==id)return;
      const controls=buttons();
      if(local&&installed)controls.append(button('Перезагрузить',()=>send('reload',{id},id)));
      if(canRollback)controls.append(button('Вернуть предыдущую версию',()=>send('rollback',{id},id)));
      if(installed)controls.append(button('Удалить',()=>question('Удалить плагин «'+name+'»? Документы сохранятся.',
        'Удалить',()=>send('remove',{id})),'ap-danger'));
      root.append(group('ap-extension-detail',raw(info),note('Запрошенные права'),raw(permissions.join(' · ')||'—'),controls));
    }
    function list(){
      if(tab==='local'){
        root.append(row('Папка или пакет .atlasplugin',primary('Загрузить с диска',()=>send('choose')),
          'Перед установкой проверьте запрошенные права.'),
          note('Папка обновляется после пересборки, пока Атлас открыт и права не меняются. Отдельный файл обновляйте вручную.'));
        const local=plugins.filter(p=>p.local);
        if(!local.length)root.append(note('Пока нет локальных плагинов.'));
        local.forEach(plugin);return;
      }
      if(tab==='updates'){
        root.append(row('Установленные плагины',button('Проверить версии',()=>send('check'))));
        plugins.filter(p=>p.installed).forEach(plugin);return;
      }
      const preset=presets.find(p=>{
        const ids=presetIds(p);
        return ids.length===active().length&&ids.every(id=>find(id)?.enabled);
      });
      const overview=row(preset?.[0]||'Свой набор',button('Сменить набор',()=>draw('sets')),
        'Включено '+active().length+' из '+plugins.length);
      overview.classList.add('ap-extension-overview');
      overview.prepend(window.atlasScope.icon('panel-top'));
      root.append(overview);
      root.append(buttons(button('Поделиться набором',()=>draw('share')),button('Получить набор',()=>draw('receive')),
        button('Загрузить с диска',()=>navigate('local'))));
      for(const enabled of [true,false]){
        const entries=plugins.filter(p=>p.enabled===enabled);
        if(!entries.length)continue;
        const heading=title(enabled?'Включены':'Доступны');heading.append(node('small','', ' '+entries.length));root.append(heading);
        for(const p of entries){
          plugin(p);
          if(p.id==='atlas.tools'&&p.installed&&mcpMode)root.append(select('Запуск MCP',
            {'on-demand':'По запросу','always':'Всегда в фоне','app-only':'Только при открытом Атласе'},mcpMode,mode=>send('mcp',{mode})));
          if(p.id==='atlas.tools'&&p.installed&&historyMiB)root.append(select('Место для истории правок',
            {64:'64 МиБ',256:'256 МиБ',512:'512 МиБ',1024:'1 ГиБ',2048:'2 ГиБ'},historyMiB,max=>send('history',{maxMiB:Number(max)})));
        }
      }
      if(retained.length)root.append(title('Настройки удалённых плагинов'));
      for(const id of retained){
        const erase=()=>question(group('ap-confirm-grant',raw(id),note('Настройки будут удалены безвозвратно. Документы сохранятся.')),
          'Удалить данные',()=>send('erase',{id}));
        root.append(row(id,button('Удалить данные…',erase,'ap-danger'),'',true));
      }
    }
    function editors(){
      const groups=new Map();
      for(const a of actions().filter(a=>a.extension&&a.places.includes('editor'))){
        const ext=a.extension.replace(/^\./,'');
        if(!groups.has(ext))groups.set(ext,[]);
        groups.get(ext).push(a);
      }
      return groups;
    }
    function customize(){
      const {side,density,order}=placement();
      const save=patch=>send('layout',{layout:patch});
      root.append(note('Эти настройки действуют во всех проектах на этом Mac.'),
        select('Панель разделов',{left:'Слева',right:'Справа'},side,value=>save({side:value})),
        select('Интервалы',{regular:'Обычные',dense:'Компактные'},density,value=>save({density:value})),title('Порядок разделов'));
      order.forEach((id,index)=>{
        const label=sections.find(([key])=>key===id)[1];
        function move(step){
          const next=[...order];
          next.splice(index,1);
          next.splice(index+step,0,id);
          return save({order:next});
        }
        const up=button('↑',()=>move(-1)),down=button('↓',()=>move(1));
        up.disabled=index===0;down.disabled=index===order.length-1;
        up.setAttribute('aria-label','Выше · '+label);down.setAttribute('aria-label','Ниже · '+label);
        root.append(row(label,buttons(up,down)));
      });
      for(const [ext,items] of editors()){
        const values=Object.fromEntries(items.map(a=>[a.id,a.name]));
        const current=items.find(a=>a.id===layout.editors?.[ext])||items[0];
        root.append(select(window.atlasLanguage.t('Редактор для')+' .'+ext,values,current.id,id=>save({editors:{...layout.editors,[ext]:id}})));
      }
    }
    const run=a=>send('run',{id:a.id,command:a.command});
    function commands(){
      const filter=instant(input(query,'search',{placeholder:'Поиск команд'}));
      filter.setAttribute('aria-label','Поиск команд');
      const results=group('ap-command-list');
      root.append(filter,results);
      function search(){
        query=filter.value;
        results.replaceChildren();
        const matches=a=>(a.name+' '+a.title+' '+a.command+' '+(a.extension||'')).toLowerCase().includes(query.trim().toLowerCase());
        for(const [ext,items] of editors()){
          if(!items.some(matches))continue;
          const preferred=items.find(a=>a.id===layout.editors?.[ext])||items[0];
          results.append(row('Открыть с помощью',primary('Открыть .'+ext,()=>run(preferred)),raw(preferred.name)));
        }
        for(const action of actions().filter(matches)){
          const key=keyOf(action);
          const command=button(action.title,()=>run(action));
          literal(command);command.disabled=!allowed(action);
          const selectKey=instant(choice({'':'Без сочетания',...Object.fromEntries(Array.from('ABCDEFGHIJKLMNOPQRSTUVWXYZ',c=>['Alt+Shift+'+c,'⌥ ⇧ '+c]))},layout.shortcuts?.[key]||''));
          selectKey.setAttribute('aria-label','Сочетание клавиш · '+action.title);
          selectKey.onchange=()=>{
            const shortcuts={...layout.shortcuts},value=selectKey.value;
            selectKey.value=shortcuts[key]||'';
            if(value&&Object.values(shortcuts).includes(value)){
              show('Сочетание занято. Выберите другое.',true);return;
            }
            if(value)shortcuts[key]=value;
            else delete shortcuts[key];
            execute(()=>send('layout',{layout:{shortcuts}}));
          };
          const hint=command.disabled?'Выберите экран на холсте.':action.places.includes('editor')?'Открыть один раз':'';
          results.append(row(action.name,buttons(command,selectKey),hint,true));
        }
        if(!results.childElementCount)results.append(note('Нет доступных команд.'));
      }
      filter.oninput=search;search();
    }
    function draw(next='',key=''){
      screen=next;
      const scroll=form.scrollTop;
      root.replaceChildren();
      ({sets,share,receive}[screen]||{commands,layout:customize}[tab]||list)();
      form.scrollTop=screen?0:scroll;
      if(key){
        const line=[...root.querySelectorAll('[data-plugin]')].find(n=>n.dataset.plugin===key);
        line?.querySelector('button')?.focus({preventScroll:true});
        focus(line?.querySelector('button'));
      }
    }
    view={failure,show,refresh(){
      if(!screen&&!root.querySelector('input[type=search]:focus')&&!output?.isConnected)draw();
    }};
    signal.addEventListener('abort',()=>{view=null;},{once:true});
    refresh();
  }
  function open(section){
    if(document.querySelector('dialog[open]:not(#atlasPreferences,#atlasPaused)'))return;
    return window.atlasPreferences.open(section,document.body.classList.contains('library')?'':window.currentCatalogKey?.());
  }
  addEventListener('atlas-plugins-open',()=>open('plugins'));
  addEventListener('atlas-plugins-changed',refresh);
  addEventListener('keydown',async event=>{
    if(event.defaultPrevented||event.repeat||event.isComposing||document.querySelector('dialog[open]')||
       event.target.closest?.('input,textarea,select,[contenteditable=true]'))return;
    if(event.metaKey&&event.shiftKey&&event.code==='KeyP'){
      event.preventDefault();open('commands');return;
    }
    if(!event.altKey||!event.shiftKey||event.metaKey||event.ctrlKey||!/^Key[A-Z]$/.test(event.code))return;
    const shortcut='Alt+Shift+'+event.code.slice(3);
    const action=actions().find(a=>allowed(a)&&layout.shortcuts?.[keyOf(a)]===shortcut);
    if(!action||pending)return;
    event.preventDefault();
    pending=true;++generation;
    try{
      const state=await native.postMessage({action:'run',id:action.id,command:action.command});
      if(state.error)throw Error(state.error);
      apply(state);
      if(state.output!=null)await showResult(state.output);
    }catch(error){await showResult(error.message,true);}
    finally{pending=false;}
  });
  async function showResult(message,error=false){
    pending=false;
    await open('commands');
    view?.show(message,error);
  }
  const lookup=id=>plugins.find(p=>p.id===id);
  function editor(id){
    return actions().find(a=>a.id===id&&a.places.includes('editor')&&a.extension);
  }
  async function editElement(screen,id){
    const command=editor(id)?.command;
    if(!command||pending)throw Error('Редактор недоступен.');
    pending=true;++generation;
    try{
      const state=await native.postMessage({action:'editElement',id,command,screen});
      if(!state.opened)throw Error(state.error||'Редактор недоступен.');
    }finally{pending=false;}
  }
  const maxBytes=8*1024*1024;
  function textBytes(text){
    if(typeof text!=='string'||text.length>maxBytes||text.includes('\0'))throw Error('Нужен текст UTF-8 до 8 МиБ.');
    const bytes=new TextEncoder().encode(text);
    if(bytes.length>maxBytes)throw Error('Нужен текст UTF-8 до 8 МиБ.');
    return bytes;
  }
  function decode(raw){
    if(typeof raw!=='string'||raw.length>maxBytes*3)throw Error('Нужен текст UTF-8 до 8 МиБ.');
    if(!/^data:/i.test(raw))return raw;
    const prefix=/^data:text\/(?:plain|markdown)(?:;charset=utf-8)?(;base64)?,/i.exec(raw);
    if(!prefix)throw Error('Нужен текст UTF-8 до 8 МиБ.');
    const content=raw.slice(prefix[0].length);
    if(!prefix[1])return decodeURIComponent(content);
    const binary=atob(content);
    if(binary.length>maxBytes)throw Error('Нужен текст UTF-8 до 8 МиБ.');
    const bytes=new Uint8Array(binary.length);
    for(let i=0;i<bytes.length;i++)bytes[i]=binary.charCodeAt(i);
    return new TextDecoder('utf-8',{fatal:true,ignoreBOM:true}).decode(bytes);
  }
  function encode(text,previous){
    const bytes=textBytes(text);
    if(!/^data:/i.test(previous)&&!/^data:/i.test(text))return text;
    let binary='';
    for(let i=0;i<bytes.length;i+=8192)binary+=String.fromCharCode(...bytes.subarray(i,i+8192));
    return 'data:text/plain;base64,'+btoa(binary);
  }
  const opened=new Map();
  function pluginDocument(screen,id){
    const target=window.atlasHost.pluginTarget(),item=records.get(screen),name=item?.original;
    const extension=editor(id)?.extension;
    if(!target||target.screen!==screen||!Number.isSafeInteger(target.revision)||target.document.startsWith('shared-')||
       window.atlasPagePaused||!window.atlasSaveLibraryDraft||document.body.classList.contains('team-readonly')||
       !extension||item?.plugin!==id||!canPath(name)||!name.endsWith('.'+extension)||!Object.hasOwn(data.files,name)||
       model.some(s=>s.file===name||s!==item&&(s.original===name||s.file===item.file))||
       data.removedScreens?.some(({screen:s})=>s.original===name||s.file===name||s.file===item.file))
      throw Error('Выберите объект на личной доске с подходящим редактором.');
    const text=decode(data.files[name]);
    textBytes(text);
    opened.set(id,{screen,name,file:item.file,document:target.document,revision:target.revision});
    return {name,text,revision:target.revision};
  }
  async function savePluginDocument(screen,id,beforeText,newText,revision){
    const saved=opened.get(id);
    const changed=()=>Error('Объект изменился. Откройте свежую версию.');
    if(!saved||saved.screen!==screen||revision!==saved.revision)throw changed();
    await window.atlasHost.syncBoard(true);
    function verify(){
      const target=window.atlasHost.pluginTarget(),item=records.get(screen);
      if(!target||target.document!==saved.document||target.screen!==screen||target.revision!==revision||
         item?.plugin!==id||item.original!==saved.name||item.file!==saved.file||!editor(id)||window.atlasPagePaused||
         document.body.classList.contains('team-readonly')||decode(data.files[saved.name])!==beforeText)throw changed();
    }
    verify();
    const value=encode(newText,data.files[saved.name]);
    const preview=document.implementation.createHTMLDocument(records.get(screen).title);
    const text=preview.createElement('article');
    text.style.whiteSpace='pre-wrap';text.textContent=newText;preview.body.append(text);
    await projectAction('save',{title:'До правки оригинала'});
    verify();
    const next={...data,files:{...data.files,[saved.name]:value,[saved.file]:'<!doctype html>\n'+preview.documentElement.outerHTML}};
    const parsed=normalize(next);
    await window.atlasSaveLibraryDraft(next);
    loadBoard(next,parsed);saveView();
    opened.delete(id);
    return true;
  }
  if(window.atlasCanvas)Object.assign(window.atlasCanvas,{pluginDocument,savePluginDocument});
  async function installMissing(ids){
    if(pending||!ids.length||ids.map(lookup).some(p=>!p?.trusted&&!(p?.installed&&p.local)))
      throw Error('Обновите список плагинов.');
    pending=true;++generation;
    try{
      const state=await native.postMessage({action:'installMissing',ids});
      if(state.error)throw Error(state.error);
      apply(state);
      if(ids.some(id=>!lookup(id)?.enabled))throw Error('Не удалось подключить плагин.');
    }finally{pending=false;}
  }
  window.atlasExtensions={tabs,render,arrange,lookup,installMissing,editor,editElement,canSelect:()=>selected()&&actions().some(a=>a.places.includes('selection'))};
  refresh();
})();
