'use strict';

window.atlasConnect = (() => {
  const enabled=()=>!window.atlasPagePaused&&window.atlasServices?.team!==false;
  const internet=window.atlasPreferences.internet;
  const {isCloudflare,cloudNotice}=internet;
  const endpoint=url=>isCloudflare(url)?literal('Cloudflare'):internet.isInternet(url)?internet.name(url):literal(new URL(url).host);
  const roles={owner:'Владелец',editor:'Редактор',viewer:'Наблюдатель'};
  const api=(action,fields={})=>window.atlasHost.api('team',{action,...fields});
  const refresh=()=>window.dispatchEvent(new Event('atlas-dashboard-refresh'));
  const boardPath=id=>'/index.html?item='+encodeURIComponent(id);
  const el=(tag,cls='',text)=>{
    const node=document.createElement(tag);
    if(cls)node.className=cls;
    if(text!==undefined)node.textContent=text;
    return node;
  };
  function group(cls,...children){
    const box=el('div',cls);box.append(...children);return box;
  }
  function literal(value){
    const node=value instanceof Node?value:el('span','',value);
    node.setAttribute('data-no-i18n','');return node;
  }
  const note=text=>el('p','ac-note',text);
  const notice=text=>el('p','ac-notice',text);
  const hint=text=>el('p','ac-warning',text);
  const blobHelp='Первая загрузка через iroh-blobs с автоматической докачкой (эксперимент). Откройте Атлас 0.4.8 или новее на обоих Mac. Общая локальная сеть и свой сервер не нужны. Лимит снимка — 128 МиБ, последующей правки одного экрана — 64 МиБ.';
  function item(label,value,help){
    const copy=group('ac-copy',el('strong','',label));
    if(help)copy.append(note(help));
    const control=value instanceof Node?value:el('span','',value);
    const line=el(control.matches('select,input')?'label':'div','ac-row');
    if(line.tagName==='LABEL')control.setAttribute('aria-label',label);
    line.append(copy,control);return line;
  }
  function checkbox(text){
    const field=el('input');field.type='checkbox';
    const label=el('label','ac-check');label.append(field,el('span','',text));
    return {field,label};
  }
  const picker=options=>{
    const control=el('select');
    for(const [key,text] of options)control.add(new Option(text,key));
    return control;
  };
  const button=(label,fn,cls='')=>{
    const control=el('button',cls,label);control.type='button';
    control.onclick=()=>perform(fn);return control;
  };
  const primary=(label,fn)=>button(label,fn,'ac-primary');
  const dialog=el('dialog','atlas-connect'),heading=el('h2'),content=group('ac-content');
  const footer=group('ac-actions'),status=el('p','ac-message');
  const close=button('Закрыть',()=>dialog.close(),'ac-close');
  heading.id='ac-heading';heading.tabIndex=-1;
  dialog.dataset.atlasRequires='team';
  dialog.id='atlasConnect';dialog.setAttribute('aria-labelledby',heading.id);
  dialog.append(group('ac-top',heading,close),content,status,footer);
  let current=null,pollTimer=0,busy=false;
  const safeError=text=>/:\/\/|\b[\da-f]{32,}\b/i.test(text)?'Не удалось подтвердить связь со службой.':text;
  function message(text='',error=false){
    status.setAttribute('role',error?'alert':'status');
    status.classList.toggle('ac-error',error);
    status.textContent=error?safeError(text):text;
  }
  function reset(){
    clearTimeout(pollTimer);current=null;
    content.replaceChildren();footer.replaceChildren();message();
  }
  dialog.oncancel=e=>{if(busy)e.preventDefault();};
  dialog.onclose=()=>{
    if(dialog.open)return;
    const {afterSetup,roomState}=current||{};
    reset();
    if(afterSetup&&['active','pending','invited','receiving'].includes(roomState))afterSetup();
  };
  async function perform(action){
    if(busy||!enabled())return;
    const source=document.activeElement;
    try{
      message();
      const result=action();
      if(!result?.then)return;
      busy=true;close.disabled=true;
      dialog.setAttribute('aria-busy','true');content.inert=footer.inert=true;
      await result;
    }catch(error){
      const reason=error.message||'Не удалось выполнить действие. Повторите попытку.';
      message(reason.includes('atlas://')?'Проверьте ссылку приглашения Атласа.':reason,true);
    }finally{
      busy=false;close.disabled=false;dialog.removeAttribute('aria-busy');
      content.inert=footer.inert=false;
      if(dialog.open){
        if(source?.isConnected&&!source.hidden&&dialog.contains(source))source.focus({preventScroll:true});
        else heading.focus({preventScroll:true});
      }
    }
  }
  function screen(title,...children){
    heading.textContent=title;content.replaceChildren(...children);content.scrollTop=0;
    footer.replaceChildren();message();
  }
  function settings(tab){
    const {board,path}=current;
    dialog.close();window.atlasPreferences.open(tab,board,{path});
  }
  function projectName(ctx){
    return ctx.data.projects.find(p=>p.board===ctx.board)?.title||ctx.title||
      (window.currentCatalogKey?.()===ctx.board?window.displayBoardName?.():'');
  }
  function projectLink(ctx,label='Открыть общий проект'){
    const a=el('a','ac-primary',label);a.href=boardPath(ctx.board);return a;
  }
  function projectPicker(ctx){
    const projects=ctx.data.projects;
    screen('Выберите проект',note('Приглашение открывает доступ только к выбранному проекту.'));
    if(!projects.length){content.append(note('Откройте или создайте проект в библиотеке.'));return;}
    for(const p of projects){
      const control=button('',()=>begin(ctx.action,p.board,{path:p.path}),'ac-project');
      control.append(literal(p.title),literal(note(window.atlasScope.kind(p))));
      control.disabled=!window.atlasScope.available(p);content.append(control);
    }
  }
  async function begin(action,board,context){
    reset();
    const localPath=board?.startsWith('disk:')?'/'+board.slice(5):boardPath(board);
    const ctx={action,board,path:context.path||localPath,service:context.server,link:'',roomKey:'',afterSetup:context.afterSetup};
    current=ctx;
    screen('Совместная работа',note('Загружаем настройки проекта…'));
    if(!dialog.isConnected)document.body.append(dialog);
    if(!dialog.open)dialog.showModal();
    heading.focus({preventScroll:true});
    try{
      ctx.data=await api('settings',{board});
      if(action==='join')return context.link?previewInvitation(ctx,context.link):enterInvitation(ctx);
      if(!board){projectPicker(ctx);return;}
      if(ctx.data.room){
        if(action==='share'&&ctx.data.room.state==='inviting'&&ctx.data.room.role==='owner')return shareScreen(ctx);
        await track(ctx);return;
      }
      if(action==='share')return await shareScreen(ctx);
      screen('На этом Mac',item('Проект',literal(projectName(ctx)||'—')),
        note('Для этого проекта обмен выключен. Коллега получит доступ к отдельной общей копии после подтверждения устройства.'));
      footer.append(primary('Пригласить коллегу',()=>shareScreen(ctx)));
    }catch(error){
      screen('Совместная работа',note('Не удалось загрузить сведения о проекте.'));
      footer.append(primary('Повторить',()=>begin(action,board,context)));
      throw error;
    }
  }
  async function composition(ctx){
    const currentProject=action=>window.atlasHost.api('project',{action,board_id:ctx.board,path:ctx.path});
    const [snapshot,versions]=await Promise.all([currentProject('current'),currentProject('list')]);
    const pkg=snapshot.package,rows=pkg.screens;
    const pages=new Set([...(Array.isArray(pkg.pages)?pkg.pages:[]),...rows.map(s=>s.page).filter(Boolean)]);
    return {title:snapshot.title,pages:Math.max(1,pages.size),screens:rows.map(s=>s.title||s.id||s.file),
      comments:snapshot.comments.length,notes:Object.keys(snapshot.notes).length,versions:versions.length};
  }
  async function shareScreen(ctx){
    clearTimeout(pollTimer);
    ctx.generation=(ctx.generation||0)+1;
    const info=ctx.data.room,owner=info?.role==='owner';
    const trial=ctx.data.internet?.available&&(!info||internet.isInternet(info.server));
    const cloud=ctx.data.cloudflare?.available&&ctx.data.cloudflare.can_host&&(!info||isCloudflare(info.server));
    const servers=ctx.data.servers.filter(s=>s.owner&&!s.cloudflare&&!isCloudflare(s.url)&&!s.internet&&!internet.isInternet(s.url)&&(!info||s.url===info.server)&&
      (!s.direct||ctx.data.direct.running&&ctx.data.direct.url===s.url));
    const copies=ctx.data.projects.filter(p=>p.source===ctx.board&&p.role==='owner');
    screen('Пригласить коллегу');
    for(const copy of copies){
      const existing=button('Открыть общую копию',()=>begin('devices',copy.board,{path:copy.path}));
      const label=el('strong','','Общая копия уже есть');
      content.append(group('ac-existing',group('ac-copy',label,literal(window.atlasScope.label(copy))),existing));
    }
    if(!servers.length&&!trial&&!cloud){
      if(isCloudflare(info?.server)){
        content.append(note('Создайте новую ссылку на Mac владельца с настроенным Cloudflare.'));return;
      }
      if(internet.isInternet(info?.server)){
        content.append(note('Для пробной связи нужен комплект Атласа с модулем интернет-соединения.'));return;
      }
      content.append(el('h3','','Выберите способ обмена'),note('Личный проект останется на этом Mac. Для приглашения нужен подключённый сервер или прямая связь.'),
        item('Свой сервер',button('Настроить сервер',()=>settings('servers')),'Копия обновится, даже если вы работаете в разное время.'),
        item('Напрямую между Mac',button('Настроить связь',()=>settings('direct')),'Оба устройства должны быть доступны в частной сети.'));
      footer.append(button('У меня есть приглашение',()=>begin('join','',{afterSetup:ctx.afterSetup})));return;
    }
    const selected=await composition(ctx);ctx.title=selected.title;
    content.append(el('h3','',owner?'Обновить ссылку для коллеги':'Отправьте коллеге одноразовую ссылку'),
      note(owner?'Предыдущая ссылка на эту копию станет недействительна.':'Создадим общую копию. Исходный проект останется на этом Mac и продолжит открываться отдельно.'));
    const details=el('details','ac-details'),screenList=el('ol');
    for(const name of selected.screens)screenList.append(literal(el('li','',name)));
    details.append(el('summary','','Проверить состав'),item('Страниц',selected.pages),item('Экранов',selected.screens.length),screenList);
    const comments=checkbox('Включить комментарии'),notes=checkbox('Включить сохранённые заметки'),history=checkbox('Включить историю версий');
    const target=ctx.data.projects.find(p=>p.board===ctx.board)||{board:ctx.board,title:selected.title};
    content.append(item('Проект',literal(window.atlasScope.label(target))),details);
    if(!owner){
      for(const [control,count] of [[comments,selected.comments],[notes,selected.notes],[history,selected.versions]]){
        if(count){control.label.append(el('small','',count));details.append(control.label);}
      }
      details.append(note('Экраны, их ресурсы и раскладка войдут в копию.'));
      if(selected.comments||selected.notes||selected.versions)details.append(note('Отметьте дополнительные материалы, если они нужны коллеге.'));
    }
    const role=picker([['editor',roles.editor],['viewer',roles.viewer]]);
    role.value=info?.peer_role||'editor';
    const permission=note('');
    role.onchange=()=>{permission.textContent=role.value==='viewer'?'Только просмотр общей копии.':'Можно обсуждать и создавать варианты. Доступ к коду и запуск помощников настраиваются отдельно.';};
    role.onchange();
    const server=picker(servers.map(s=>[s.url,new URL(s.url).host]));
    for(const option of server.options)literal(option);
    if(trial)server.add(new Option(cloud?'iroh · Пробный режим':internet.label,'internet',true,true),0);
    if(cloud)server.add(new Option('Cloudflare','cloudflare',true,true),0);
    if(trial&&internet.isInternet(ctx.service))server.value='internet';
    if(servers.some(s=>s.url===ctx.service))server.value=ctx.service;
    const mode=group('ac-mode');
    const blobs=checkbox('Ускорить первую загрузку');
    const help=note(blobHelp);
    help.id='ac-blob-help';blobs.field.setAttribute('aria-describedby',help.id);
    const lifetime=notice('Ссылка действует 15 минут и предназначена для одного Mac. Вы откроете доступ только после сверки четырёх слов.');
    const share=primary(owner?'Обновить ссылку':'Создать ссылку',async()=>{
      const url=server.value==='internet'?ctx.data.internet?.url:server.value;
      if(!url||share.hidden)return;
      message('Готовим приглашение…');
      const result=await api('share',{board:ctx.board,path:ctx.path,server:url,role:role.value,
        ...(url==='cloudflare'?{consent:true}:{}),
        ...(!info&&server.value==='internet'&&internet.isInternet(url)&&blobs.field.checked?{blobs:true}:{}),
        include_comments:comments.field.checked,include_notes:notes.field.checked,include_history:history.field.checked});
      ctx.link=result.link;ctx.board=result.board;ctx.path=result.path;
      ctx.roomKey='';refresh();await track(ctx);
    });
    const start=primary('Разрешить связь через iroh',async()=>{
      if(server.value!=='internet'||start.hidden)return;
      message('Запускаем пробную связь…');
      const result=await api('internet_start',{consent:true,host:true});
      ctx.data=await api('settings',{board:ctx.board});
      if(!result.url||ctx.data.internet?.url!==result.url||!ctx.data.internet.running)throw Error('Не удалось запустить канал. Проверьте настройки связи.');
      refresh();server.onchange();message('Канал запущен. Проверьте состав и роль перед созданием ссылки.');
    });
    server.onchange=()=>{
      const online=server.value==='internet',state=ctx.data.internet;
      const running=state?.running&&state.enabled&&state.url;
      share.hidden=lifetime.hidden=online&&!running;start.hidden=!share.hidden;
      mode.replaceChildren();message();
      if(!online){
        blobs.field.checked=false;
        const direct=servers.find(s=>s.url===server.value)?.direct;
        if(server.value!=='cloudflare'){
          mode.append(note(direct?'Прямая связь между Mac. Оба устройства должны быть в сети.':'Обмен через подключённую службу.'));
          return;
        }
        mode.append(note(cloudNotice));
        if(!ctx.data.cloudflare.enabled)mode.append(note('При создании ссылки Атлас включит связь через Cloudflare на этом Mac.'));
      }else{
        if(running)mode.append(item('ID владельца',literal(internet.ownerId(state.url))),note('Пробная связь через iroh разрешена. Оба Mac должны быть в сети.'));
        else mode.append(internet.notice());
        if(!info)mode.append(group('ac-blob-option',blobs.label,help));
        else if(info.blobs)mode.append(note(blobHelp));
      }
      if(!owner){
        const routes=group('ac-routes');
        if(!servers.some(s=>!s.direct))routes.append(button('Настроить сервер',()=>settings('servers')));
        if(!servers.some(s=>s.direct))routes.append(button('Частная сеть',()=>settings('direct')));
        if(routes.childElementCount)mode.append(routes);
      }
    };
    server.onchange();
    content.append(item('Служба проекта',server),mode,item('Роль',role),permission,lifetime);
    footer.append(button('Отмена',()=>dialog.close()),start,share);
  }
  function enterInvitation(ctx){
    const label=el('label','ac-field','Ссылка из сообщения');
    const input=literal(el('input'));input.type='password';input.autocomplete='off';input.maxLength=2048;
    input.placeholder='atlas://invite#…';input.spellcheck=false;label.append(input);
    screen('Войти по приглашению',el('h3','','Вставьте ссылку от владельца'),note('Атлас сначала проверит формат ссылки на этом Mac. До вашего подтверждения соединения с сервером не будет.'),label);
    const next=primary('Проверить приглашение',()=>previewInvitation(ctx,input.value.trim()));
    // Pasting a complete invitation only parses it locally. Joining still requires consent.
    input.oninput=e=>{
      if(e.inputType==='insertFromPaste'&&/^atlas:\/\/invite#[^\s]+$/.test(input.value.trim()))next.click();
    };
    input.onkeydown=e=>{if(e.key==='Enter'){e.preventDefault();next.click();}};
    footer.append(button('Отмена',()=>dialog.close()),next);
  }
  async function previewInvitation(ctx,link){
    let info;
    try{info=await api('peek',{link});}
    catch(error){enterInvitation(ctx);throw error;}
    const cloud=isCloudflare(info.url),trial=internet.isInternet(info.url),known=ctx.data.servers.some(s=>s.url===info.url);
    if(cloud&&!ctx.data.cloudflare?.available){
      screen('Войти по приглашению',hint('Для связи через Cloudflare обновите Атлас и включите плагин «Командная работа».'));
      footer.append(button('Другая ссылка',()=>enterInvitation(ctx)));return;
    }
    if(trial&&!ctx.data.internet?.available){
      screen('Войти по приглашению',hint('Для пробной связи нужен комплект Атласа с модулем интернет-соединения.'));
      footer.append(button('Другая ссылка',()=>enterInvitation(ctx)));return;
    }
    const confirmation=cloud?null:checkbox(trial?'Я согласен на пробную связь через iroh':'Я сверил адрес сервера с владельцем');
    screen('Войти по приглашению',el('h3','',cloud?'Подключиться через Cloudflare?':trial?'Проверьте приглашение через интернет':'Проверьте адрес и роль'),
      trial?item('ID владельца',literal(internet.ownerId(info.url))):item('Сервер проекта',endpoint(info.url)),
      item('Ваша роль',roles[info.role]),
      note('Название и содержимое проекта появятся после подтверждения вашего Mac владельцем. Доступ к другим проектам останется прежним.'));
    if(cloud){
      content.append(notice(cloudNotice));
      if(!ctx.data.cloudflare.enabled)content.append(note('При подключении Атлас включит связь через Cloudflare на этом Mac.'));
    }else if(trial){
      if(info.blobs)content.append(notice(blobHelp));
      content.append(internet.notice());
    }
    else content.append(hint(known?'Убедитесь, что владелец прислал приглашение именно на этот сервер.':'Первое подключение к этому серверу. Сверьте домен с владельцем по другому каналу.'));
    if(confirmation)content.append(confirmation.label);
    const join=primary(cloud?'Подключиться':trial?'Разрешить и подключиться':'Подключиться и сверить',async()=>{
      if(confirmation&&!confirmation.field.checked)return;
      message('Отправляем запрос владельцу…');
      let result;
      try{result=await api('join',cloud||trial?{link,consent:true}:{link});}
      catch(error){
        if(confirmation){confirmation.field.checked=false;join.disabled=true;}
        if(!cloud)content.append(hint('Если ссылка уже использована, отозвана или истекла, запросите новую у владельца.'));
        throw error;
      }
      ctx.board=result.board;ctx.path=boardPath(result.board);refresh();
      await track(ctx);
    });
    if(confirmation){
      join.disabled=true;
      confirmation.field.onchange=()=>{join.disabled=!confirmation.field.checked;};
    }
    footer.append(button('Другая ссылка',()=>enterInvitation(ctx)),button('Отклонить',()=>dialog.close()),join);
  }
  function linkField(ctx){
    const label=el('label','ac-field','Одноразовая ссылка');
    const input=literal(el('input'));input.readOnly=true;input.type='password';input.value=ctx.link;input.autocomplete='off';
    label.append(input);
    const copy=primary('Скопировать ссылку',async()=>{
      try{await navigator.clipboard.writeText(ctx.link);message('Ссылка скопирована. Отправьте её только приглашённому коллеге.');}
      catch{
        input.type='text';requestAnimationFrame(()=>{if(input.isConnected){input.focus();input.select();}});
        message('Скопируйте выделенную ссылку сочетанием ⌘C.');
      }
    });
    content.append(label);footer.append(copy);
  }
  function confirmationScreen(ctx,room){
    const owner=room.role==='owner';
    const words=room.words.split(/\s+/).filter(Boolean);
    if(words.length!==4)throw Error('Не удалось получить четыре слова. Обновите состояние устройства.');
    screen(owner?'Подтвердите новый Mac':'Сверьте устройства',el('h3','','Сверьте четыре слова с коллегой'),
      note('Сравните слова по телефону или при личной встрече. Если они отличаются, отклоните запрос.'),
      literal(group('ac-words',...words.map(text=>el('strong','',text)))),
      item('Служба проекта',endpoint(room.server)),
      item(owner?'Роль коллеги':'Ваша роль',roles[owner?room.peer_role:room.role]));
    if(owner){
      content.append(item('Общий проект',literal(projectName(ctx)||'—')),
        notice('После подтверждения вы откроете коллеге доступ к общей копии. Личные папки, секреты и разрешения на запуск помощников останутся на этом Mac.'));
      const check=checkbox('Мы сверили все четыре слова, они совпали');
      content.append(check.label);
      const accept=primary('Разрешить доступ',async()=>{
        if(!check.field.checked)return;
        message('Подтверждаем устройство…');
        await api('accept',{board:ctx.board,device:room.pending,words:room.words});
        refresh();await track(ctx);
      });
      accept.disabled=true;
      check.field.onchange=()=>{accept.disabled=!check.field.checked;};
      footer.append(button('Отклонить запрос',()=>cancelInvitation(ctx),'ac-danger'),accept);
    }else{
      content.append(notice('Ждём подтверждения владельца. При несовпадении слов попросите его отклонить запрос.'));
      footer.append(button('Сверить позже',()=>dialog.close()));
    }
  }
  async function cancelInvitation(ctx){
    await api('reject',{board:ctx.board});ctx.link='';refresh();await track(ctx);
  }
  function byteSize(bytes){
    const {lang,t}=window.atlasLanguage;
    const unit=bytes>=1024*1024?1024*1024:bytes>=1024?1024:1;
    const suffix=unit===1?(lang==='en'?'B':'Б'):t(unit===1024?'КиБ':'МиБ');
    return (Math.floor(bytes*100/unit)/100).toLocaleString(lang)+' '+suffix;
  }
  function progressSize(bytes,total){
    if(!total)return byteSize(bytes);
    const of=window.atlasLanguage.lang==='en'?' of ':' из ';
    return byteSize(bytes)+of+byteSize(total);
  }
  const percent=(bytes,total)=>Math.min(100,Math.floor(bytes*100/total))+'%';
  function blobProgress(bytes,total){
    return (total?percent(bytes,total)+' · ':'')+progressSize(bytes,total);
  }
  function routeLabel(route){
    return window.atlasLanguage.t(route==='direct'?'Напрямую':route==='relay'?'Через шлюз iroh':'Маршрут неизвестен');
  }
  function transferLabel(room){
    const p=room?.progress;
    if(!p)return '';
    const t=window.atlasLanguage.t;
    if(p.blobs)return t('Получаем сжатую копию')+' · '+blobProgress(p.bytes,p.total);
    const label=p.direction==='push'?t('Отправляем изменения'):
      p.seq?t('Получаем изменение')+' '+p.seq+(p.latest?' / '+p.latest:''):t('Получаем изменения');
    const size=n=>Math.ceil(n/1024);
    return label+' · '+size(p.bytes)+(p.total?' / '+size(p.total):'')+' '+t('КиБ');
  }
  function checkpoint(room){
    const p=room.progress||room.saved,t=window.atlasLanguage.t;
    const info=[];
    const saved=p?.blobs&&!room.progress?p.bytes:p?.offset;
    if(saved)info.push(t('Сохранено для докачки')+' · '+(p.blobs?blobProgress(saved,room.progress?0:p.total):Math.floor(saved/1024)+' '+t('КиБ')));
    if(room.issue==='paused')info.push(t('Повтор остановлен после трёх ошибок. Откройте диагностику или повторите вручную.'));
    return info.join(' · ');
  }
  const deliverySteps={
    local:['Сохранены на этом Mac','Служба ещё не подтвердила приём.'],
    accepted:['Приняты службой','Подтверждения со второго Mac пока нет.'],
    applied:['Применены на втором Mac','Это не означает, что коллега уже видел правки.'],
    blocked:['Есть неприменённые правки','Второй Mac сообщил, что применил не все изменения.']
  };
  function delivery(room){
    const state=room.delivery?.state;
    return Object.hasOwn(deliverySteps,state)?deliverySteps[state]:room.queued?deliverySteps.local:null;
  }
  function peerProgress(peer){
    const p=peer?.progress;
    if(!['receiving','paused'].includes(peer?.state)||!Number.isSafeInteger(p?.bytes)||p.bytes<0)return null;
    if(!Number.isSafeInteger(p.total)||p.total<0||p.total>0&&p.bytes>p.total)return null;
    return p;
  }
  function syncLabel(room){
    if(room?.state!=='active')return '';
    const t=window.atlasLanguage.t,peer=room.peerStatus;
    if(room.delivery?.state==='blocked'||room.delivery?.state==='local')return t(delivery(room)[0]);
    if(peer?.state==='paused')return t('Пауза у коллеги');
    if(peer?.state==='receiving'){
      const p=peerProgress(peer);
      if(p?.blobs===true&&p.total)return t('Копия у коллеги')+' · '+percent(p.bytes,p.total);
      return t('Коллега получает данные');
    }
    return room.delivery?t(delivery(room)?.[0]||''):'';
  }
  function deliveryRow(room){
    const step=delivery(room);
    const queue=room.queued?group('ac-queue',el('span','','Изменений в очереди (пакеты)'),el('b','',room.queued)):note('Очередь пуста');
    const title=step?.[0]||(room.delivery?.state==='idle'?'Нет новых правок':'Нет данных о доставке');
    const status=group('ac-delivery-state',el('span','',title));
    const row=group('ac-row ac-delivery',group('ac-copy',el('strong','','Ваши правки'),queue),status);
    status.setAttribute('role','status');
    if(step)status.append(note(step[1]));
    if(room.delivery?.state==='blocked')status.firstChild.classList.add('ac-warning');
    return row;
  }
  function peerRow(ctx){
    const state=el('span'),size=note(''),meter=el('progress','ac-progress');
    const row=group('ac-peer',group('ac-row',el('strong','','Второй Mac'),state),size,meter);
    state.setAttribute('role','status');
    ctx.peer={row,state,size,meter};
    return row;
  }
  function updatePeer(ctx,room){
    if(!ctx.peer?.row.isConnected||room.state!=='active')return;
    const peer=room.peerStatus,p=peerProgress(peer),t=window.atlasLanguage.t;
    const {state,size,meter}=ctx.peer;
    const status=peer?.state==='online'?'На связи':peer?.state==='receiving'?'Получает данные':
      peer?.state==='paused'?'Загрузка на паузе':'Нет свежих данных';
    if(state.textContent!==t(status))state.textContent=t(status);
    const active=!!peer&&['online','receiving','paused'].includes(peer.state);
    ctx.map.classList.toggle('ac-present',active&&room.connection==='online');
    size.hidden=!p;
    meter.hidden=p?.blobs!==true||!p.total;
    if(!p){size.textContent='';meter.removeAttribute('value');return;}
    const amount=p.blobs===true?blobProgress(p.bytes,p.total):progressSize(p.bytes,p.total);
    const text=t(p.blobs===true?'Сжатая копия':'Текущий пакет')+' · '+amount;
    if(size.textContent!==text)size.textContent=text;
    if(!meter.hidden){
      meter.setAttribute('aria-label',t('Загрузка копии на втором Mac'));
      meter.setAttribute('aria-valuetext',text);
      if(meter.max!==p.total)meter.max=p.total;
      if(meter.value!==p.bytes||!meter.hasAttribute('value'))meter.value=p.bytes;
    }
  }
  function connectionMap(ctx,room){
    const trial=internet.isInternet(room.server);
    const local=el('span','','Этот Mac'),host=trial?literal(internet.ownerId(room.server)):endpoint(room.server);
    const peer=room.peer_name&&room.peer_name!=='Этот Mac'?literal(room.peer_name):el('span','','Второй Mac');
    const direct=ctx.data.servers.some(s=>s.url===room.server&&s.direct);
    function point(type,name,description){
      const icon=el('i','ac-icon ac-'+type);icon.setAttribute('aria-hidden','true');
      return group('ac-point',icon,name,note(description));
    }
    const map=group('ac-route',point('screen',local,roles[room.role]),
      point('server',host,trial||isCloudflare(room.server)?'Через интернет':direct?'Прямая связь':'Служба проекта'),
      point('screen',peer,roles[room.peer_role]||'Участник'));
    map.classList.toggle('ac-connected',room.connection==='online');
    if(room.presence)map.lastElementChild.append(note('Курсор на доске'));
    ctx.map=map;
    return map;
  }
  function networkStatus(ctx,room){
    if(!internet.isInternet(room.server)||!['active','receiving','pending','invited'].includes(room.state))return;
    const net=room.network;
    const progress=room.progress;
    // У iroh-blobs свой канал. Замеры фонового обмена не относятся к этой загрузке.
    const path=progress?.blobs?null:net?.path;
    const route=progress?.route??path?.route;
    const rtt=progress?.rtt_ms??path?.rtt_ms;
    const rx=progress?.rx_bps??path?.rx_bps,tx=progress?.tx_bps??path?.tx_bps;
    if(!ctx.network){
      const routeLine=el('strong'),speed=el('span'),retry=note('Атлас периодически повторяет попытку прямого соединения.');
      const details=el('details','ac-details'),local=el('span'),peer=el('span');
      details.append(el('summary','','Сеть и NAT'),item('Этот Mac',local),item('Второй Mac',peer));
      ctx.network={box:group('ac-network',group('ac-metrics',routeLine,speed),retry,details),routeLine,speed,retry,local,peer};
    }
    const {box,routeLine,speed,retry,local,peer}=ctx.network;
    ctx.network.room=room;
    if(!box.isConnected)content.append(box);
    box.hidden=!net&&!progress?.route&&!Number.isFinite(rx);
    if(box.hidden)return;
    const t=window.atlasLanguage.t;
    const rate=value=>byteSize(value)+(window.atlasLanguage.lang==='en'?'/s':'/с');
    const inactive=room.download_paused||room.issue==='disabled'||['offline','error'].includes(room.connection);
    routeLine.parentElement.hidden=!!inactive;
    content.querySelector('.ac-route')?.classList.toggle('ac-direct',!inactive&&route==='direct');
    const rates=[];
    if(Number.isFinite(rx))rates.push(t('Приём')+' '+rate(rx));
    if(Number.isFinite(tx))rates.push(t('Отправка')+' '+rate(tx));
    routeLine.textContent=routeLabel(route)+(Number.isFinite(rtt)?' · '+rtt+' '+t('мс'):'');
    speed.textContent=rates.join(' · ');
    retry.hidden=route!=='relay'||inactive;
    const key=JSON.stringify([net?.local,net?.peer]);
    if(ctx.network.key!==key){
      const {natSummary}=window.atlasDiagnosticViews;
      local.replaceChildren(natSummary(net?.local,el));
      peer.replaceChildren(natSummary(net?.peer,el));
      ctx.network.key=key;
    }
  }
  window.addEventListener('atlas-language',()=>{
    if(current?.network?.box.isConnected)networkStatus(current,current.network.room);
  });
  function downloadControls(ctx){
    async function change(action){
      clearTimeout(pollTimer);
      ctx.generation++;
      try{
        await api(action,{board:ctx.board});
      }catch(error){
        await track(ctx);
        throw error;
      }
      if(action==='download_cancel'){
        reset();dialog.close();refresh();
        return;
      }
      refresh();await track(ctx);
    }
    const toggle=button('',()=>change(ctx.transfer.paused?'download_resume':'download_pause'));
    const cancel=button('Отменить загрузку',()=>confirming(true),'ac-danger');
    const keep=button('Назад',()=>confirming(false));
    const remove=button('Удалить фрагменты',()=>change('download_cancel'),'ac-danger');
    const actions=group('ac-download',toggle,cancel);
    const warning=hint('Фрагменты этой загрузки на Mac будут удалены. Права доступа у владельца не изменятся. Чтобы получить копию заново, понадобится новое приглашение.');
    warning.id='ac-cancel-download';
    for(const control of [keep,remove])control.setAttribute('aria-describedby',warning.id);
    const question=group('ac-download',warning,keep,remove);
    question.hidden=true;
    function confirming(show){
      question.hidden=!show;actions.hidden=show;
      (show?keep:cancel).focus();
    }
    return {box:group('',actions,question),toggle};
  }
  function receivingScreen(ctx,room){
    const trial=internet.isInternet(room.server)||isCloudflare(room.server);
    const blob=room.progress?.blobs?room.progress:room.saved?.blobs?room.saved:null;
    const fast=!!(room.blobs||blob);
    if(!ctx.transfer?.progress.isConnected){
      const title=el('h3'),count=el('span'),progress=el('progress','ac-progress'),warning=hint(''),help=notice(''),saved=note('');
      const channel=note('iroh-blobs'),controls=downloadControls(ctx);
      warning.setAttribute('role','alert');
      title.setAttribute('aria-live','polite');
      screen('Подключение проекта',title,note('Владелец подтвердил доступ. После загрузки проект появится в библиотеке.'),
        item('Получено пакетов',count),channel,progress,saved,controls.box,warning,help);
      if(trial)footer.append(button('Через интернет',()=>settings('internet')));
      ctx.transfer={title,count,progress,warning,help,saved,channel,controls};
    }
    const {title,count,progress,warning,help}=ctx.transfer;
    const {received=0,total=0}=room.transfer||{};
    const packets=total?received+' из '+total:received?String(received):'Ждём первый пакет…';
    const manual=!!room.download_paused;
    const active=manual||fast&&!room.progress?.blobs?null:room.progress;
    const paused=!manual&&!active&&['offline','error'].includes(room.connection);
    const resume=paused&&['network','interrupted','timeout'].includes(room.issue);
    function update(node,text){
      if(node.textContent!==window.atlasLanguage.t(text))node.textContent=text;
      node.hidden=!text;
    }
    const label=active?transferLabel(room):'';
    ctx.transfer.paused=manual;
    ctx.transfer.controls.box.hidden=room.role==='owner';
    update(ctx.transfer.controls.toggle,manual?'Возобновить загрузку':'Приостановить');
    const failure=room.connection==='offline'?'Нет связи':'Ошибка обмена';
    update(title,label||(manual?'Загрузка на паузе':paused?failure:'Получаем общую копию…'));
    update(count,packets);
    count.parentElement.hidden=fast||!total&&!!(manual||paused||active||room.saved);
    ctx.transfer.channel.hidden=!fast;
    update(ctx.transfer.saved,checkpoint(room));
    progress.setAttribute('aria-label',window.atlasLanguage.t(fast?'Загрузка сжатой копии':'Получено пакетов'));
    progress.hidden=fast?!blob:!total&&!active;
    progress.setAttribute('aria-valuetext',label||(fast?checkpoint(room):window.atlasLanguage.t(packets)));
    if(blob?.total){
      progress.max=blob.total;progress.value=blob.bytes;
    }else if(fast||active&&!active.total)progress.removeAttribute('value');
    else if(total||active){
      progress.max=active?.total||total;progress.value=active?.bytes||received;
    }
    if(!paused&&status.classList.contains('ac-error'))message();
    update(warning,paused?safeError(room.error||'Нет связи со службой'):'');
    let advice='';
    if(manual)advice='Загрузка продолжится только после возобновления. Вернуться к ней можно через «Входящие».';
    else if(trial&&room.issue==='disabled')advice='Чтобы продолжить, разрешите связь в разделе «Через интернет».';
    else if(resume)advice=trial?
      'Проверьте, что Атлас открыт на обоих Mac. Когда связь восстановится, передача продолжится автоматически. Новая ссылка не нужна.':
      'Когда связь восстановится, передача продолжится автоматически. Новая ссылка не нужна.';
    else if(!paused&&trial)advice='Оставьте Атлас открытым на обоих Mac. Это окно можно закрыть.';
    update(help,advice);
  }
  function reconnectAction(ctx,room){
    if(!['active','pending','receiving'].includes(room.state))return;
    if(!ctx.diagnostics?.isConnected){
      ctx.diagnostics=button('Диагностика',()=>settings('diagnostics'));
      footer.append(ctx.diagnostics);
    }
    ctx.diagnostics.hidden=window.atlasServices?.diagnostics===false||!['error','offline'].includes(room.connection);
    if(room.issue!=='paused'&&(room.role==='owner'||!internet.isInternet(room.server))){
      if(ctx.retry)ctx.retry.hidden=true;
      return;
    }
    if(!ctx.retry?.isConnected){
      if(room.state==='pending'){
        ctx.networkSettings=button('Через интернет',()=>settings('internet'));
        footer.append(ctx.networkSettings);
      }
      ctx.retry=button('Переподключиться',async()=>{
        if(ctx.retry.hidden)return;
        message('Повторяем подключение…');
        await api('internet_reconnect',{board:ctx.board});
        ctx.warning='';message();await track(ctx);
      },room.state==='active'?'':'ac-primary');
      footer.insertBefore(ctx.retry,footer.querySelector('.ac-primary'));
    }
    if(ctx.networkSettings?.isConnected)ctx.networkSettings.hidden=room.issue!=='disabled';
    ctx.retry.hidden=!!room.download_paused||room.can_reconnect!==true;
    const label=window.atlasLanguage.t(room.issue==='paused'?'Повторить':'Переподключиться');
    if(ctx.retry.textContent!==label)ctx.retry.textContent=label;
  }
  function statusScreen(ctx,room){
    const stopping=['denied','revoked'].includes(room.state);
    const owner=room.role==='owner',name=projectName(ctx);
    if(!room.pending&&room.state==='invited'&&owner){
      screen('Приглашение',el('h3','','Ждём подключения коллеги'),
        note('Четыре слова появятся здесь, когда коллега подтвердит подключение. Если закроете окно, откройте «Входящие» и выберите «Подтвердите новый Mac».'),
        item('Общая копия',literal(name||'—'),'Исходный проект остался на этом Mac.'),
        item('Роль коллеги',roles[room.peer_role]),item('Служба проекта',endpoint(room.server)));
      if(room.blobs)content.append(note(blobHelp));
      footer.append(button('Отменить приглашение',()=>cancelInvitation(ctx),'ac-danger'));
      if(ctx.link)linkField(ctx);
      else footer.append(primary('Обновить ссылку',()=>shareScreen(ctx)));
      return;
    }
    ctx.link='';
    if(stopping){
      screen(room.state==='revoked'?'Доступ отозван':'Приглашение закрыто',
        note(room.state==='revoked'?'Обмен остановлен. Уже полученные копии остались на устройствах.':'Приглашение отклонено или истекло. Попросите владельца создать новую ссылку.'));
      if(!owner&&room.state==='denied')footer.append(primary('Другая ссылка',()=>begin('join','',{afterSetup:ctx.afterSetup})));
      return;
    }
    if(room.words&&(room.pending||room.state==='pending')){confirmationScreen(ctx,room);return;}
    if(room.state==='inviting'){
      screen('Приглашение отменено',note('Доступ по прежней ссылке закрыт. Общая копия сохранена.'));
      footer.append(primary('Создать новую ссылку',()=>shareScreen(ctx)));return;
    }
    if(room.state==='receiving')return receivingScreen(ctx,room);
    if(room.state!=='active'){
      screen('Подключение проекта',notice('Ждём подтверждения устройства…'));
      return;
    }
    const connected=room.connection==='online'||!!room.progress;
    const state={online:'Служба на связи',offline:'Нет связи со службой',waiting:'Подключение…',error:'Ошибка обмена'};
    const rows=[el('h3','',transferLabel(room)||state[room.connection]||'Проверяем соединение'),
      item('Общая копия',literal(name||'—')),connectionMap(ctx,room),
      deliveryRow(room),peerRow(ctx)];
    // A live status refresh can arrive between pointerdown and click on the footer.
    const reuse=ctx.activeFooter?.parentNode===footer;
    if(reuse)content.replaceChildren(...rows);
    else screen('Обмен данными',...rows);
    const trial=internet.isInternet(room.server);
    const result=room.blobResult;
    if(result){
      const t=window.atlasLanguage.t;
      const summary=[t(owner?'Получено на втором Mac':'Получено')+' · '+byteSize(result.total),t('До сжатия')+' · '+byteSize(result.original)];
      if(result.resumed)summary.push(t('Сохранено до обрыва')+' · '+byteSize(result.resumed));
      const codec=result.codec==='zstd-v1'?'Zstandard':'zlib';
      content.append(item('Первая загрузка','iroh-blobs · '+routeLabel(result.route),summary.join(' · ')+' · '+codec));
    }
    const saved=checkpoint(room);
    if(saved)content.append(note(saved));
    if(!connected){
      if(room.error)content.append(hint(safeError(room.error)));
      if(room.issue!=='paused')content.append(note(trial?'Для обмена откройте Атлас на обоих Mac и разрешите пробную связь.':'Изменения хранятся на этом Mac. После восстановления связи обмен продолжится автоматически.'));
    }
    if(reuse)return;
    if(owner)footer.append(button('Участники и доступ',()=>settings('devices')));
    if(trial||isCloudflare(room.server))footer.append(button('Через интернет',()=>settings('internet')));
    else footer.append(button('Проверить связь',async()=>{
      message('Проверяем связь…');
      const result=await api('server_check',{url:room.server});
      if(!result.ok)throw Error('Не удалось подтвердить связь со службой.');
      message('Служба ответила за '+Math.round(result.ms)+' мс.');
    }));
    if(ctx.afterSetup)footer.append(primary('Продолжить',()=>dialog.close()));
    else if(window.currentCatalogKey?.()!==ctx.board)footer.append(projectLink(ctx));
    ctx.activeFooter=footer.firstElementChild;
  }
  async function track(ctx){
    if(!ctx||current!==ctx)return;
    if(!enabled()){ctx.pendingTrack=true;return;}
    ctx.pendingTrack=false;
    clearTimeout(pollTimer);
    const serial=ctx.generation=(ctx.generation||0)+1;
    const active=()=>enabled()&&dialog.open&&current===ctx&&serial===ctx.generation;
    try{
      const {room}=await api('state',{board:ctx.board});
      if(!active())return;
      if(room?.state==='cancelled'){reset();dialog.close();refresh();return;}
      if(!room)throw Error('Нет сведений о соединении с этим проектом.');
      // Обрыв связи не должен сбрасывать сверку слов или заменять кнопку под указателем.
      const live=['receiving','active'].includes(room.state);
      const key=JSON.stringify([room.state,room.role,room.peer_role,room.server,room.pending,room.words,
        room.blobs,room.download_paused,live&&[room.connection,room.issue,room.error,room.transfer,room.progress,room.saved,room.blobResult,
          room.queued,room.delivery?.state,room.peer_name,!!room.presence,window.atlasLanguage.lang]]);
      const focused=document.activeElement;
      if(key!==ctx.roomKey){
        if(ctx.roomState!==room.state){
          const settings=await api('settings',{board:ctx.board});
          if(!active())return;
          ctx.data=settings;ctx.roomState=room.state;refresh();
        }
        statusScreen(ctx,room);
        ctx.roomKey=key;ctx.warning='';
      }
      updatePeer(ctx,room);
      networkStatus(ctx,room);
      reconnectAction(ctx,room);
      const warning=!live&&['offline','error'].includes(room.connection)?room.error||'Повторяем подключение…':'';
      if(warning!==ctx.warning){
        ctx.warning=warning;message(warning,!!warning);
      }
      if(!busy&&focused&&!dialog.contains(document.activeElement)&&(!focused.isConnected||focused.hidden))heading.focus({preventScroll:true});
    }finally{
      if(active()&&!['denied','revoked','inviting'].includes(ctx.roomState)){
        function next(){
          if(!active())return;
          if(busy||document.hidden){pollTimer=setTimeout(next,1200);return;}
          track(ctx).catch(error=>{if(current===ctx&&dialog.open)message(error.message,true);});
        }
        pollTimer=setTimeout(next,1200);
      }
    }
  }
  let suspended=false;
  function reconcile(){
    if(!current)return;
    if(!enabled()){
      ++current.generation;clearTimeout(pollTimer);suspended=true;
    }else if(suspended){
      suspended=false;
      if(dialog.open&&(current.pendingTrack||current.roomState)&&current.board)track(current).catch(report);
    }else if(current.diagnostics&&window.atlasServices?.diagnostics===false)current.diagnostics.hidden=true;
  }
  addEventListener('atlas-services-changed',reconcile);
  addEventListener('atlas-page-paused',reconcile);
  return {transferLabel,syncLabel,open:(action,board='',context={})=>perform(()=>begin(action,board,context))};
})();
