'use strict';

window.atlasDiagnosticViews = (() => {
  const regions={eu:'Европа',use:'Восток США',usw:'Запад США',ap:'Азия и Океания'};
  const refreshMs=3000, scanRefreshMs=600;
  const date=value=>window.atlasLanguage.date(value,'time');

  function watch({api,signal,show},status,paint,error){
    let timer,revision=0,state,saving=false;
    const stop=()=>clearTimeout(timer);
    const enabled=()=>!window.atlasPagePaused&&window.atlasServices?.[status==='relay_status'?'team':'diagnostics']!==false;
    let paused=!enabled();
    function reconcile(){
      if(!enabled()){
        paused=true;++revision;saving=false;stop();
      }else if(paused){
        paused=false;
        if(!document.hidden)request();
      }
    }
    addEventListener('atlas-services-changed',reconcile,{signal});
    addEventListener('atlas-page-paused',reconcile,{signal});
    async function request(action=status,fields){
      if(!enabled()||signal.aborted)return;
      stop();
      const current=++revision;
      saving=action!==status;
      try{
        const next=await api(action,fields,signal);
        if(signal.aborted||current!==revision)return;
        const sameScan=action==='relay_scan'&&!next.checking&&next.measured===state?.measured;
        if(saving||JSON.stringify(next)!==JSON.stringify(state))paint(next);
        state=next;
        error.textContent='';
        if(action==='relay_scan')show(sameScan?'Замеры ещё актуальны. Повторите проверку чуть позже.':'');
        else if(saving)show(action==='debug_clear'?'Журнал очищен':'Изменения сохранены');
      }catch{
        if(signal.aborted||current!==revision)return;
        if(state)paint(state);
        if(saving)show('Не удалось выполнить действие. Повторите попытку.',true);
        else error.textContent='Не удалось обновить данные. Повторяем попытку…';
      }finally{
        if(!signal.aborted&&current===revision){
          saving=false;
          if(enabled()&&!document.hidden)timer=setTimeout(request,state?.checking?scanRefreshMs:refreshMs);
        }
      }
    }
    error.setAttribute('role','alert');error.classList.add('ap-error');
    signal.addEventListener('abort',stop,{once:true});
    document.addEventListener('visibilitychange',()=>{
      if(document.hidden)stop();
      else if(!saving)request();
    },{signal});
    request();
    return request;
  }

  function natSummary(value,node){
    const summary=node('span');
    if(!value){summary.textContent='Данных пока нет';return summary;}
    const versions=(v4,v6)=>v4&&v6?'IPv4 + IPv6':v4?'IPv4':v6?'IPv6':'Нет данных';
    const mapping=value.mapping==='stable'?'Стабильный':value.mapping==='varies'?'Меняется':'Нет данных';
    summary.append('UDP ',node('span','',versions(value.udp4,value.udp6)),' · ',
      node('span','','Внешний адрес'),' ',node('span','',versions(value.public4,value.public6)),' · ',
      node('span','','Порт NAT'),' — ',node('span','',mapping));
    return summary;
  }

  function relays(ui){
    const {node,group,form,button,title,note,execute,question,row,toggle}=ui;
    const section=node('section','ap-relays'),error=note(''),checked=node('small','','Загрузка…');
    const controls=new Map(),table=node('table'),summary=group('ap-relay-status');
    table.setAttribute('aria-label','Шлюзы iroh');
    checked.setAttribute('role','status');summary.setAttribute('role','status');
    function option(id,label){
      const input=node('input'),line=node('label');
      input.type='radio';input.name='relay';input.value=id;input.dataset.instant='';input.disabled=true;
      input.onchange=()=>execute(()=>request('relay_select',{choice:id}));
      line.append(input,node('span','',label));
      controls.set(id,input);
      return line;
    }
    const scan=button('Проверить сейчас',()=>{
      if(scan.getAttribute('aria-disabled')!=='true')return request('relay_scan');
    });
    scan.setAttribute('aria-disabled','true');
    const head=table.createTHead().insertRow();
    for(const text of ['Шлюз','UDP','Пинг','Потери','HTTPS'])head.append(node('th','',text));
    const rows=table.createTBody();
    for(const [id,label] of Object.entries(regions)){
      const row=rows.insertRow(),region=node('th');
      region.scope='row';region.append(option(id,label));row.append(region);
      for(let i=0;i<4;i++)row.insertCell().textContent='—';
    }
    const auto=group('ap-relay-auto',option('auto','Автоматически'),
      node('small','','Атлас может использовать несколько шлюзов. Учитывает ответы UDP и HTTPS, пинг и потери пакетов. Вручную можно выбрать один шлюз.'));
    const warning=note('Шлюз не ответил по UDP. Передача через HTTPS может работать. Попробуйте автоматический выбор.');
    const nat=node('small'),portmap=toggle(false),pending=note('Изменение вступит в силу после перезапуска Атласа.');
    warning.classList.add('ap-udp-warning');
    warning.hidden=pending.hidden=portmap.disabled=true;
    portmap.dataset.instant='';
    portmap.onchange=()=>{
      const enabled=portmap.checked;
      portmap.checked=!enabled;
      const apply=()=>request('relay_portmap',{enabled,consent:true});
      if(!enabled)return execute(apply);
      question('После перезапуска Атлас попросит роутер открыть UDP-порт для входящих соединений из интернета. Это зависит от настроек роутера и не гарантирует прямую связь.',
        'Разрешить проброс порта',apply,'ap-primary');
    };
    section.append(group('ap-list-heading',title('Шлюзы iroh'),checked,scan),auto,summary,warning,table,
      node('small','','Это связь вашего Mac со шлюзом. Данные могут идти к другому участнику напрямую.'),
      row('Сеть этого Mac',nat),row('Автопроброс UDP-порта',portmap,
        'Позволяет Атласу запросить открытие порта на роутере. Применяется после перезапуска приложения.'),pending,error);
    form.append(section);
    const request=watch(ui,'relay_status',state=>{
      renderRelays(state,ui,{scan,checked,summary,rows,controls});
      nat.replaceChildren(natSummary(state.nat,node));
      portmap.disabled=!state.enabled;
      portmap.checked=!!state.portmap;
      pending.hidden=!state.portmap_pending;
      warning.hidden=!state.enabled||!state.measured||state.choice==='auto'||state.relays.find(r=>r.id===state.choice)?.udp!=null;
    },error);
  }

  function renderRelays(state,{node},{scan,checked,summary,rows,controls}){
    const {enabled,choice,target,active,checking,measured,relays}=state;
    const duration=n=>Number.isSafeInteger(n)?n+' мс':'—';
    for(const [id,control] of controls){
      control.disabled=!enabled;
      control.checked=id===choice;
    }
    scan.setAttribute('aria-disabled',String(!enabled||checking));
    checked.replaceChildren(checking?'Проверяем шлюзы…':measured?date(measured):'Замеров пока нет');
    Object.keys(regions).forEach((id,index)=>{
      const relay=relays.find(item=>item.id===id);
      const [,udp,ping,loss,https]=rows.rows[index].cells;
      udp.textContent=duration(relay?.udp);
      ping.textContent=duration(relay?.ping);
      loss.textContent=Number.isSafeInteger(relay?.loss)?relay.loss+'%':'—';
      https.textContent=measured&&relay?.https==null?'Нет ответа':duration(relay?.https);
    });
    const requested=node('span','','Шлюз выбирает iroh');
    if(Object.hasOwn(regions,target))requested.replaceChildren(choice==='auto'?'Лучший по замерам':'Запрошен',' · ',node('strong','',regions[target]));
    const current=node('span','','Подключение пока не подтверждено');
    const connected=Object.keys(regions).filter(id=>active.includes(id));
    if(connected.length){
      current.replaceChildren('Подключено');
      for(const id of connected)current.append(' · ',node('strong','',regions[id]));
    }
    summary.replaceChildren(...(enabled?[requested,current]:['Пробная связь остановлена']));
  }

  const areas={
    app:'Приложение',ui:'Интерфейс',api:'API',storage:'Хранилище',network:'Сеть',relay:'Шлюз',
    sync:'Обмен',canvas:'Доска',assistant:'Помощник',updates:'Обновления',mcp:'MCP'
  };
  const operations={
    debug:'Режим отладки включён',start:'Запуск',stop:'Остановка',launch:'Запуск',read:'Чтение данных',
    write:'Запись данных',load:'Загрузка',save:'Сохранение',render:'Отрисовка',open:'Открытие',
    update:'Обновление',error:'Ошибка',unhandledrejection:'Необработанная ошибка',status:'Проверка состояния',
    bridge:'Связь с приложением',tool:'Вызов инструмента',request:'Запрос',pull:'Получение изменений',
    push:'Отправка изменений',connect:'Подключение',transfer:'Передача данных',apply:'Применение изменений',
    validate:'Проверка данных',relay_scan:'Проверка шлюзов',relay_select:'Выбор шлюза',relay_switch:'Смена шлюза'
  };
  const states={failed:'Ошибка',retry:'Повтор',paused:'Пауза',progress:'В работе',done:'Готово',info:'Событие'};
  const failures=new Set(['failed','retry','paused']);
  const reasons={
    network:'Не удалось связаться со службой.',offline:'Нет подключения к сети.',
    timeout:'Служба не ответила вовремя.',interrupted:'Соединение прервалось во время передачи данных.',
    http:'Сервер вернул ошибку.',permission:'Недостаточно прав для этого действия.',
    forbidden:'Доступ закрыт. Проверьте приглашение или права устройства.',unauthorized:'Устройство не авторизовано.',
    revoked:'Доступ отозван',pin:'Отпечаток сертификата не совпадает. Сверьте его с владельцем.',
    tls:'Не удалось проверить сертификат службы.',handshake:'Не удалось установить защищённое соединение.',
    protocol:'Не удалось проверить ответ службы.',invalid:'Некорректные данные.',invalid_request:'Проверьте параметры запроса.',
    unavailable:'Служба временно недоступна.',storage_full:'Журнал заполнен. Обратитесь к владельцу службы.',
    too_large:'Превышен размер пакета.',exception:'Внутренняя ошибка приложения.',exit:'Процесс завершился с ошибкой.',
    cancelled:'Действие отменено.',conflict:'Состояние изменилось. Обновите проект.',
    install:'Не удалось установить снимок проекта.',apply:'Не удалось применить изменение.',
    disk_full:'Недостаточно места на диске.',io:'Ошибка чтения или записи данных.',missing:'Файл не найден.',
    rate_limited:'Слишком много запросов. Повторите позже.',TypeError:'Неверный тип данных.',
    ReferenceError:'Объект не найден.',SyntaxError:'Синтаксическая ошибка.'
  };
  const numbers=['id','seq','after','offset','total','attempt','status','bytes','latest','received','sent',
    'elapsed_ms','ping','loss','errno','line','column','http_status','part','parts','count'];
  const token=value=>typeof value==='string'&&/^[a-zA-Z][a-zA-Z0-9_-]{0,47}$/.test(value)?value:'';
  const label=(labels,key,fallback)=>Object.hasOwn(labels,key)?labels[key]:fallback;

  function eventRow(event,{node}){
    const row=node('details','ap-event'),summary=node('summary');
    const failed=failures.has(event.state);
    row.classList.toggle('ap-problem',failed);
    const area=label(areas,event.area,'Приложение'),action=label(operations,event.action,token(event.action)||'Запрос');
    const description=node('span','ap-event-copy');
    description.append(node('strong','',area),' · ',node('span','',action));
    const fallback=event.action==='relay_scan'?'Нет ответа':'Подробности в технической записи.';
    const reason=label(reasons,event.code,failed?fallback:'');
    if(reason)description.append(node('small','',reason));
    summary.append(date(event.at),node('span','ap-event-state',label(states,event.state,'Событие')),description);
    const meta=[];
    for(const key of ['area','action','state','code','exception','relay']){
      const value=token(event[key]);
      if(value)meta.push(key+'='+value);
    }
    const values=numbers.filter(key=>Number.isSafeInteger(event[key])).map(key=>key+'='+event[key]);
    const trace=Array.isArray(event.trace)?event.trace.filter(line=>
      typeof line==='string'&&/^[\w.-]{1,96}:\d{1,6}(:\d{1,6})?$/.test(line)):[];
    const detail=[meta.join(' '),values.join(' '),...trace].filter(Boolean).join('\n');
    row.append(summary,node('pre','ap-code',detail));
    return row;
  }

  function journal(ui){
    const {node,form,group,button,title,note,choice,toggle,row,question,execute,focus}=ui;
    const enabled=toggle(false),filter=choice({all:'Все события',errors:'Ошибки и повторы'});
    enabled.dataset.instant=filter.dataset.instant='';
    filter.setAttribute('aria-label','Фильтр журнала');
    const error=note(''),empty=note('Загрузка…'),list=group('ap-events');
    const clear=button('Очистить журнал',()=>question(
      'Удалить все записи диагностики на этом Mac? Это действие нельзя отменить.', 'Очистить журнал',()=>{
        focus(filter);return request('debug_clear');
      }),'ap-danger');
    enabled.disabled=clear.disabled=true;
    const main=group('ap-journal',
      row('Режим отладки',enabled,'Записывать технические события всего приложения на этом Mac. При выключении старые записи сохранятся.'),
      error,group('ap-list-heading',title('Журнал на этом Mac'),filter,clear),empty,list);
    form.append(main);
    const report=reportActions(ui,main),entries=new Map();
    function filterRows(){
      let any=false;
      for(const row of entries.values()){
        row.hidden=filter.value==='errors'&&!row.classList.contains('ap-problem');
        if(!row.hidden)any=true;
      }
      empty.hidden=any;
      empty.textContent=filter.value==='errors'?'Ошибок и повторов нет.':enabled.checked?
        'Событий пока нет. Повторите действие, которое вызвало проблему.':'Журнал пуст. Сообщить об ошибке можно и без записей.';
    }
    filter.onchange=filterRows;
    enabled.onchange=()=>execute(()=>request('debug_set',{enabled:enabled.checked}));
    const request=watch(ui,'debug_status',state=>{
      enabled.checked=state.enabled;enabled.disabled=false;
      clear.disabled=!state.events.length;
      report.forEach(button=>button.disabled=clear.disabled);
      const removed=new Set(entries.keys());
      for(const event of state.events){
        const key=event.id+'-'+event.at;
        if(removed.delete(key))continue;
        const row=eventRow(event,ui);
        entries.set(key,row);list.prepend(row);
      }
      for(const key of removed){entries.get(key).remove();entries.delete(key);}
      filterRows();
    },error);
  }

  function exportButtons({button,node,signal,show},read){
    const full=async()=>(await read()).report;
    const copy=button('Скопировать отчёт',async()=>{
      try{
        // WebKit требует начать запись в буфер до выхода из обработчика клика.
        if(navigator.clipboard.write&&window.ClipboardItem){
          const blob=full().then(report=>new Blob([report],{type:'text/plain'}));
          await navigator.clipboard.write([new ClipboardItem({'text/plain':blob})]);
        }else await navigator.clipboard.writeText(await full());
        show('Отчёт скопирован');
      }catch{show('Не удалось скопировать отчёт. Скачайте его в файл.',true);}
    });
    const download=button('Скачать отчёт',async()=>{
      try{
        const link=node('a');
        link.download='Atlas-diagnostics.txt';
        link.href=URL.createObjectURL(new Blob([await full()],{type:'text/plain;charset=utf-8'}));
        signal.addEventListener('abort',()=>URL.revokeObjectURL(link.href),{once:true});
        link.click();show();
      }catch{show('Не удалось подготовить отчёт. Повторите попытку.',true);}
    });
    return [copy,download];
  }

  function reportActions(ui,main){
    const {node,form,group,title,actions,button,api,signal,show,focus}=ui;
    const subject=node('input'),prefix=node('span'),text=node('pre','ap-code');
    subject.dataset.instant='';
    subject.maxLength=110;
    subject.autocomplete='off';
    subject.setAttribute('aria-label','Что произошло?');
    subject.placeholder='Например, при переключении досок зависает окно';
    const field=node('label','ap-field');
    field.append(node('span','','Что произошло?'),group('ap-issue-title',prefix,subject));
    const preview=group('ap-issue',title('Черновик для GitHub'),field,
      node('strong','','После публикации запись увидят все.'),node('p','',
        'При открытии черновика GitHub получит заголовок и сводку ниже. Публикацию вы подтверждаете на GitHub.'),text);
    preview.hidden=true;form.append(preview);
    const read=()=>api('debug_report',{},signal);
    let scroll=0,edited=false;
    subject.oninput=()=>{
      edited=!!subject.value.trim();
      open.disabled=!edited;show();
    };
    const prepare=button('Сообщить об ошибке',async()=>{
      try{
        const {issue,problem}=await read();
        if(signal.aborted)return;
        if(!issue)throw Error();
        const area=problem?.area==='canvas'?'Canvas':label(areas,problem?.area,'Атлас');
        prefix.textContent='['+window.atlasLanguage.t(area)+']';
        if(!edited)subject.value=[label(operations,problem?.action,''),label(reasons,problem?.code,'')]
          .filter(Boolean).map(window.atlasLanguage.t).join('. ');
        open.disabled=!subject.value.trim();
        text.textContent=issue;
        scroll=form.scrollTop;main.hidden=true;preview.hidden=false;
        actions.replaceChildren(back,open);form.scrollTop=0;show();focus(subject);
      }catch{show('Не удалось подготовить отчёт. Повторите попытку.',true);}
    },'ap-primary');
    const controls=exportButtons(ui,read);
    controls.forEach(button=>button.disabled=true);
    actions.append(...controls,prepare);
    function dismiss(){
      text.textContent='';preview.hidden=true;main.hidden=false;form.scrollTop=scroll;
      actions.replaceChildren(...controls,prepare);show();prepare.focus();
    }
    const back=button('К журналу',dismiss);
    const open=button('Открыть черновик на GitHub',()=>{
      try{window.atlasDiagnostics.openIssue(prefix.textContent+' '+subject.value.trim(),text.textContent);}
      catch(error){
        if(error instanceof RangeError){
          show('Уберите личные данные, ссылки, пути и ключи.',true);subject.focus();
        }else show('Не удалось открыть GitHub.',true);
      }
    },'ap-primary');
    form.closest('dialog').addEventListener('cancel',event=>{
      if(preview.hidden)return;
      event.preventDefault();event.stopImmediatePropagation();dismiss();
    },{capture:true,signal});
    return controls;
  }

  return {relays,journal,natSummary};
})();
