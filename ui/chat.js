'use strict';
window.createTeamChat=function (root,ui) {
  const {call,button,current,raw,dialog,selectTab,preferences}=ui;
  const panel=byId('teamPanel'),{services}=window.atlasScope;
  const board=()=>current();
  const api=(action,body={})=>call(action,{board:board(),...body});
  const stack=(...nodes)=>{const div=el('div','at-vstack');div.append(...nodes);return div;};
  const row=(...nodes)=>{const div=el('div','at-row');div.append(...nodes);return div;};
  const hint=message=>el('p','at-hint',message);
  const pill=(name,fn)=>button(name,fn,'at-line');
  const primary=(name,fn)=>button(name,fn,'at-primary');
  const settings=(tab,thread='')=>preferences(tab,{},thread);
  const scroller=el('div','at-feed'),composer=el('form','at-composer'),locationRow=el('div','at-location');
  const message=el('textarea'),controls=el('div','at-input'),threadBar=el('div','at-threadbar');
  const status=el('div','at-live'),actions=el('div','at-actions');
  const filters=el('div','at-filters');
  const send=primary('↑',()=>composer.requestSubmit());
  const audience=raw('','small','at-audience');
  const editable=()=>!['viewer'].includes(state.room?.role)&&!['revoked','denied'].includes(state.room?.state);
  const anchorInfo=()=>{
    const s=ui.selection();
    return s.id?{id:s.id,ids:s.ids?.length?s.ids:[s.id],label:s.element?.label||s.title,selector:s.element?.selector||''}:null;
  };
  let thread='',tab='chat',cached='',anchor,waiting=false,focusAt='',before=[],state={feed:[],jobs:[],models:[]};
  let viewBoard=board(),lastRead=0,moreBefore=true,detached=false,attached=false,earlierTarget;
  let filter='all',mainFilter='all',savedFilter='',suspended;
  function time(at) {return new Date(at).toLocaleTimeString(document.documentElement.lang,{hour:'2-digit',minute:'2-digit'});}
  function label(name,input){
    const l=el('label','at-field',name);input.setAttribute('aria-label',name);l.append(input);return l;
  }
  function select(options,value) {
    const input=el('select');
    for(const [key,title] of Object.entries(options))input.add(new Option(title,key,false,key===value));
    return input;
  }
  function fail(node,err){node.hidden=false;node.textContent=err.message||String(err);}
  function warn(){const n=el('p','at-problem');n.hidden=true;n.setAttribute('role','alert');return n;}
  function draftKey(){return 'atlas-draft:'+viewBoard+':'+thread;}
  function storeDraft(){
    try{
      if(message.value||detached||attached)sessionStorage.setItem(draftKey(),JSON.stringify({text:message.value,anchor,detached,attached}));
      else sessionStorage.removeItem(draftKey());
    }catch{tell('Черновик доступен до закрытия окна.');}
  }
  function restore(){
    let saved;
    try{saved=JSON.parse(sessionStorage.getItem(draftKey())||'null');}catch{saved=null;}
    message.value=saved?.text||'';message.style.height='';
    if(message.value)message.style.height=Math.min(135,message.scrollHeight)+'px';
    detached=!!saved?.detached;attached=!!saved?.attached;
    const root=thread&&(state.feed.find(e=>e.id===thread)||before.find(e=>e.id===thread));
    attach(saved?saved.anchor:thread?root?.anchor:anchorInfo());
  }
  function openThread(id,focus=true) {
    picker.close();
    if(focus&&id!==thread)ui.beforeThread(id);
    if(id!==thread){
      earlierTarget=null;
      if(!thread)mainFilter=filter;
      filter=id?'all':mainFilter;
    }
    storeDraft();thread=id||'';cached='';lastRead=0;restore();render(true);
    if(focus)message.focus();
    window.dispatchEvent(new CustomEvent('atlas-thread',{detail:thread}));
  }
  function chooseAttachment(value){
    detached=!value;attached=!!value;attach(value);storeDraft();message.focus();
  }
  function attach(a) {
    anchor=a?.id?a:null;
    locationRow.replaceChildren();
    if(a?.id) {
      const show=pill('',()=>showAnchor(a));
      const screen=a.title||records.get(a.id)?.title||a.id;
      const target=a.label&&(!a.selector||!/^[a-z]{1,14}$/.test(a.label))?a.label:screen;
      const name=a.ids?.length>1?a.ids.map(id=>records.get(id)?.title||id).join(' · '):target;
      show.title=name;show.append(raw(name));
      const drop=button('×',()=>chooseAttachment(null),'at-x');
      drop.setAttribute('aria-label','Отвязать экран');
      locationRow.append(show,drop);
    }else{
      if(detached)locationRow.append(el('small','at-hint','Без экрана'));
      const selected=anchorInfo();
      if(selected)locationRow.append(pill('Прикрепить выделение',()=>chooseAttachment(selected)));
    }
    locationRow.hidden=!locationRow.childElementCount;
    updateSend();
  }
  function selection(){
    if(!detached&&!attached&&!message.value&&!thread)attach(anchorInfo());
    else if(!anchor)attach(null);
  }
  async function showAnchor(a) {
    ui.mode('canvas');
    if(a.snapshot&&a.version){
      const actual=await api('anchor',{anchor:{id:a.id}}).catch(()=>null);
      if(actual?.version!==a.version){
        const snap=await api('previous',{version:a.snapshot});
        if(records.has(a.id)){
          openCompare({pkg:snap.package,id:a.id,caption:'Из обсуждения',locked:true,notes:snap.notes},
                      {pkg:data,id:a.id,caption:'Сейчас',locked:true});
        }else{
          openCompare({pkg:snap.package,id:a.id,caption:'Сохранённая версия',locked:true,notes:snap.notes},
                      {pkg:snap.package,id:a.id,caption:'Экран удалён',locked:true,notes:snap.notes});
        }
        return;
      }
    }
    if(!window.atlasCanvas.focus(a.id,a.selector))tell('Элемент не найден в этой версии экрана.');
    if(innerWidth<830&&!panel.hidden)byId('teamToggle').click();
  }
  const bindMentions=input=>window.bindAtlasMentions(input,()=>state,raw,()=>{if(services.ask)settings('helpers');});
  const picker=bindMentions(message);
  const askDraft=()=>askDialog('reply',{...picker.read(),draft:message.value});
  const helper=window.createAtlasMentionActions(ui,message,picker,{
    source:()=>editable()&&!waiting&&{anchor,thread},
    more:askDraft,settled:updateSend,
    async sent(result,original,props){
      if(board()!==props.board||thread!==props.thread)return;
      if(message.value===original){clearDraft();selection();}
      if(filter==='people')filter='all';
      focusAt=result.id;
      await ui.updateBoard();
      if(board()===props.board&&thread===props.thread)message.focus({preventScroll:true});
    }
  });
  const checkpoint='Экран изменится на месте. Атлас сохранит исходник в истории, даже если автокопии выключены.';
  function updateSend(){
    actions.hidden=helper.refresh();
    send.disabled=waiting||helper.busy()||!editable()||!message.value.trim();
  }
  function clearDraft(){
    message.value='';message.style.height='';attached=detached=false;storeDraft();updateSend();
  }
  async function submit(e){
    e.preventDefault();if(waiting||helper.busy()||!message.value.trim()||!editable())return;
    if(!helper.node.hidden)return helper.focus();
    const value=message.value,key=draftKey();
    const picked=picker.read();
    if(services.ask&&(picked.ambiguous||picked.targets.length))return askDialog('reply',{...picked,draft:value});
    waiting=true;send.disabled=true;
    try{
      const answer=await api('message',{text:value,thread,anchor,detached:!anchor});
      if(key!==draftKey())return;
      if(message.value===value)clearDraft();
      if(filter==='assistants')filter='all';
      focusAt=answer.id;
      await ui.updateBoard();selection();message.focus();
    }catch(err){tell(err.message);message.focus();}
    finally{waiting=false;updateSend();}
  }
  let applyComposer;
  function renderComposer(){
    message.placeholder='Написать команде…';message.rows=1;message.maxLength=16000;
    message.setAttribute('aria-label','Сообщение команде');send.setAttribute('aria-label','Отправить сообщение');
    message.oninput=()=>{message.style.height='auto';message.style.height=Math.min(135,message.scrollHeight)+'px';storeDraft();updateSend();};
    message.onkeydown=e=>{
      if(e.key==='Enter'&&!e.shiftKey&&!e.isComposing){e.preventDefault();composer.requestSubmit();}
    };
    composer.onsubmit=submit;
    const ask=pill('Спросить ИИ',askDraft);
    const choose=button('•••',more,'at-more');choose.setAttribute('aria-label','Действия обсуждения');
    const mention=button('@',picker.open,'at-mention');
    mention.setAttribute('aria-label','Выберите помощника');
    actions.append(mention,ask,audience,choose,send);
    controls.append(message);composer.append(locationRow,controls,actions,helper.node);
    status.setAttribute('aria-live','polite');scroller.setAttribute('aria-label','История обсуждения');
    scroller.setAttribute('role','region');
    filters.setAttribute('role','group');filters.setAttribute('aria-label','Фильтр сообщений');
    for(const [key,name] of Object.entries({all:'Все',people:'Люди',assistants:'Помощники'})){

      const option=button(name,()=>{savedFilter='';if(filter!==key){filter=key;render(true);}});
      option.value=key;filters.append(option);
    }
    root.append(threadBar,filters,scroller,status,composer);
    applyComposer=()=>{
      mention.hidden=ask.hidden=!services.ask;
      choose.hidden=!services.tasks;
      filters.lastElementChild.hidden=!services.tasks;
      if(!services.tasks&&filter==='assistants'){savedFilter=filter;filter='all';}
      else if(services.tasks&&savedFilter){filter=savedFilter;savedFilter='';}
      composer.hidden=filters.hidden=!services.discussions||tab==='jobs';
    };
    applyComposer();restore();
  }
  function more() {
    const modal=dialog('Действия обсуждения','','discussions tasks'),list=el('div','at-vstack');
    function option(name,fn,key='tasks'){
      list.append(window.atlasScope.serviceControl(key,pill(name,()=>{modal.close();return fn();})));
    }
    if(anchor){
      option('Предложить вариант экрана',()=>askDialog('variant',{...picker.read(),draft:message.value}),'ask');
      option('Выбрать или вернуть вариант',()=>decisionDialog(anchor));
    }
    option('Записать решение',()=>decisionDialog(null));
    option('Выдать доступ на одно задание',()=>toolDialog(),'tools');
    option('Подключить помощника',()=>settings('helpers'),'ask');
    option('Права на этом Mac',()=>settings('access'),'ask');
    if(thread)option('Автоучастие в обсуждении',()=>settings('auto',thread),'ask');
    modal.append(list);modal.showModal();
  }
  function resolveConflict(event,issue) {
    const modal=dialog('Сравнение изменений','','team');
    modal.append(raw(issue.key,'h3'));
    for(const [field,title] of [['ours','Моя версия'],['theirs','Версия коллеги']]){
      if(!(field in issue))continue;
      const value=issue[field];
      modal.append(el('h3','',title),raw(typeof value==='string'?value:JSON.stringify(value,null,2),'pre'));
      modal.append(pill('Использовать',async()=>{
        await api('resolve',{id:event.id,field,section:issue.section,key:issue.key});modal.close();await ui.updateBoard();
      }));
    }
    modal.showModal();
  }
  function jobNode(job){
    const b=button('',()=>jobDialog(job.id),'at-job');
    b.dataset.event=job.id;
    b.append(raw(job.title,'strong'),raw(job.label+' · '+time(job.updated),'small'),el('span','',job.step));
    if(!job.finished)b.classList.add('at-current');
    return b;
  }
  async function jobDialog(id,retry=false){
    const source=board();
    const {job,output,published,question,materials,local_files,local_root,endpoint,model_name,mode,initiator,steps,stamp,placement,anchor:target,thread:origin}=await api('result',{id});
    if(source!==board())return;
    const inplace=placement==='inplace';
    const canRetry=editable()&&job.executor===state.actor&&job.finished&&job.state!=='completed'&&job.task!=='tool';
    const repeat=()=>askDialog(job.task,{targets:[job.model],text:question,anchor:target,thread:origin,placement,
      retryMaterials:!!(materials?.attachment||materials?.neighbors)});
    if(services.ask&&retry&&canRetry)return repeat();
    const modal=dialog('Задание','','tasks'),stacked=el('div','at-vstack'),problem=warn();
    stacked.append(raw(job.label,'h3'),raw(question,'p'),el('p','at-hint',job.step));
    if(initiator)stacked.append(row(hint('Инициатор'),initiator==='Этот Mac'?hint(job.actor===state.actor?'Вы':'Коллега'):raw(initiator)));
    if(mode==='consensus'&&job.state==='permission')stacked.append(hint('Разрешение действует на все этапы этого ответа, до трёх вызовов на одну модель.'));
    if(job.screen)stacked.append(pill('Показать экран',()=>{modal.close();return showAnchor(target||{id:job.screen});}));
    if(model_name)stacked.append(raw(model_name,'strong'));
    if(job.executor===state.actor&&endpoint)stacked.append(raw(endpoint,'code'));
    if(materials){
      const details=el('details','at-source'),source=raw('','pre');
      details.append(el('summary','','Контекст задания'),source);
      details.ontoggle=()=>{source.textContent=details.open?JSON.stringify(materials,null,2):'';};
      stacked.append(details);
    }
    if(local_files?.length)stacked.append(hint('Код доступен только на этом Mac'),raw([local_root,...local_files].join('\n'),'pre'));
    const log=el('ol','at-log');
    for(const item of steps){
      const step=el('li');
      step.append(raw(time(item.at),'small'),item.kind==='clarification'?raw(item.name+' · '+item.text):el('span','',item.text));log.append(step);
    }
    stacked.append(log);
    if(output?.diff){
      const download=el('a','at-line','Сохранить изменения .diff');
      download.href=URL.createObjectURL(new Blob([output.diff],{type:'text/plain'}));download.download='atlas-'+job.id+'.diff';
      modal.addEventListener('close',()=>URL.revokeObjectURL(download.href));stacked.append(raw(output.diff,'pre'),download);
    }else if(published?.kind==='proposal'){
      stacked.append(hint(published.text));
      if(published.placement==='inplace')stacked.append(ui.inplaceActions(published,modal));
      else if(published.anchor?.ids?.length===2){
        stacked.append(pill('Сравнить варианты',()=>{
          modal.close();if(!window.atlasCanvas.compare(...published.anchor.ids))tell('Один из вариантов больше недоступен.');
        }));
      }
    }else if(published?.kind==='agree'&&published.approved)stacked.append(hint('Подтвердил итог'));
    else if(output?.unapplied||output?.text||published?.text)stacked.append(raw(output?.unapplied||output?.text||published.text,'p'));
    const controls=el('div','at-actions');
    function action(name,fn){
      controls.append(pill(name,async()=>{
        const args=fn==='approve'?{id,stamp,...(inplace?{placement}:{})}:{id};
        try{await api(fn,args);modal.close();await ui.updateBoard();}catch(e){fail(problem,e);}
      }));
    }
    if(job.executor===state.actor&&job.state==='permission'){
      if(inplace)stacked.append(hint(checkpoint));
      action('Отклонить','decline');
      if(stamp){
        action(inplace?'Разрешить правку на месте':mode==='consensus'?'Разрешить этот запрос':'Разрешить один раз','approve');
        window.atlasScope.serviceControl(job.task==='tool'?'tools':'ask',controls.lastElementChild);
      }
    }else if(!job.finished){
      if(job.state!=='cancelling'&&(job.executor===state.actor||job.actor===state.actor))action('Отменить задание','cancel');
      if(job.task==='tool'&&job.actor===state.actor)action('Отозвать доступ','tool_revoke');
    }else if(canRetry){
      controls.append(window.atlasScope.serviceControl('ask',pill('Повторить запрос',()=>{modal.close();repeat();})));
    }
    if(editable()&&!job.finished){
      const extra=el('details','at-source'),field=el('textarea');
      field.rows=3;field.maxLength=4000;
      const submit=pill('Сохранить уточнение',async()=>{
        try{
          const answer=await api('clarify',{id,text:field.value});
          if(filter==='assistants')filter='all';
          focusAt=answer.id;modal.close();await ui.updateBoard();
          if(ui.mode()==='jobs')ui.mode('chat');else selectTab('chat');
        }catch(e){fail(problem,e);}
      });
      extra.append(el('summary','','Добавить уточнение'),stack(hint('Команда увидит его в чате и истории задания. Текущий запрос останется прежним.'),
        label('Уточнение к заданию',field),submit));
      stacked.append(window.atlasScope.serviceControl('discussions',extra));
    }
    stacked.append(problem,controls);modal.append(stacked);modal.showModal();
  }
  async function decisionDialog(a){
    const version=a?await api('anchor',{anchor:a}):null;
    const view=dialog('Решение команды','','tasks');
    if(a?.version&&version.version!==a.version){
      view.append(hint('Редакция изменилась. Сначала сравните с вариантом из обсуждения.'),pill('Сравнить',()=>{view.close();return showAnchor(a);}));
      view.showModal();return;
    }
    if(a)view.append(raw(version.title,'h3'),raw(version.version.slice(0,12),'code'));
    const input=el('textarea');input.rows=3;input.maxLength=4000;
    const feedback=warn(),buttons=el('div','at-actions');
    function add(label,name){
      buttons.append(pill(label,async()=>{
        try{
          const answer=await api('decision',{decision:name,anchor:version,version:version?.version,text:input.value});
          if(name==='develop'&&answer.approved){view.close();return askDialog('code',{anchor:version,text:input.value});}
          view.close();await ui.updateBoard();
          if(answer.approved===false)tell('Ваш голос сохранён. Ждём второго участника.');
        }catch(e){fail(feedback,e);}
      }));
    }
    if(a){
      view.append(hint(state.rules.accept==='both'?'Для выбора варианта нужны два голоса.':'Права определяют правила проекта.'));
      add('Утвердить вариант','accept');add('Вернуть с пояснением','return');if(services.ask&&services.tools)add('Реализовать…','develop');
    }else add('Сохранить решение','record');
    view.append(label('Пояснение',input),feedback,buttons);view.showModal();
  }
  function askDialog(task='reply',event=null) {
    if(!services.ask)return;
    const view=dialog('Спросить ИИ','at-ask','assistants tasks'),models=state.models||[];
    // An empty composer attachment is intentional, even if a canvas selection remains.
    const ownSource=event&&Object.hasOwn(event,'anchor');
    let a=ownSource?event.anchor?.id?event.anchor:null:anchor;
    const sourceKey=draftKey(),sourceBoard=board();
    const sourceThread=event?.thread??thread;
    if(!models.length){
      view.append(hint('Подключите программу на Mac, внешний API или локальную модель.'),
                  primary('Подключить помощника',()=>{view.close();settings('helpers');}));
      view.showModal();return;
    }
    const input=el('textarea');input.rows=3;input.required=true;
    input.value=event?.text??(ownSource?'':message.value);
    const original=input.value,sourceDraft=event?event.draft:message.value;
    input.maxLength=12000;
    const pair=task==='reply'&&a?.id&&(a.ids?.length||1)===1?ui.pair(a.id):null;
    const include=el('input');include.type='checkbox';
    const compare=label('Включить обе версии',include);
    compare.hidden=!pair;
    if(pair)compare.append(raw(pair.map(id=>records.get(id)?.title||id).join(' · '),'small'));
    const type=select(task==='code'?{code:'Подготовить изменение кода'}:
      {reply:'Только ответ',variant:'Вариант рядом',inplace:'Изменить на месте'},event?.placement==='inplace'?'inplace':task);
    const singleScreen=a?.id&&(a.ids?.length||1)===1;
    const savedCopy=singleScreen&&records.get(a.id)?.plugin;
    if(savedCopy&&task!=='code')type.value='reply';
    for(const option of type.options){
      if(option.value==='variant')option.disabled=!singleScreen||!!savedCopy;
      if(option.value==='inplace')option.disabled=!singleScreen||!!savedCopy||!state.inplace;
    }
    const requested=event?.targets?.length?event.targets:event?.model?[event.model]:[];
    const invalid=event?.ambiguous||requested.some(id=>!models.some(m=>m.id===id));
    const first=models.find(m=>task==='code'||m.actions.includes(task));
    let order=invalid?[]:requested.length?[...requested]:first?[first.id]:[];
    const mode=select({single:'Один помощник',both:'Два мнения',review:'Правка и мнение',consensus:'Общий ответ'},
      event?.mode||(order.length>1?'both':'single'));
    const picks=el('div','at-picks'),problem=warn(),preview=el('details','at-source');
    const choices=[];
    for(const m of models){
      const check=el('input');check.type='checkbox';
      const role=el('small','at-role');
      const title=raw(m.name===m.model?m.name:m.name+' · '+m.model,'strong'),name=stack(title,hint(m.remote?'На Mac коллеги':m.external?'Внешний сервис':'Этот Mac'),role);
      const line=el('label');line.append(check,name);picks.append(line);choices.push({check,m,role});
    }
    const swap=pill('Поменять роли',()=>{order.reverse();reset();options();});
    const summary=el('div','at-brief'),version=raw('','pre');
    preview.append(el('summary','','Полный контекст'),version);
    const extras=el('details','at-source at-extras'),neighbors=el('input'),file=el('input'),limits=hint('');
    neighbors.type='checkbox';file.type='file';file.accept='.txt,.md,.csv,.json';
    const clearFile=pill('Убрать файл',()=>{file.value='';reset();options();});
    extras.append(el('summary','','Добавить материалы'),label('Включать соседние экраны',neighbors),
      label('Текстовый файл до 64 КБ',file),clearFile,limits);
    const selected=()=>order.map(id=>models.find(m=>m.id===id));
    const isVariant=()=>type.value==='variant'||type.value==='inplace';
    const writerRole=()=>type.value==='inplace'?'Меняет экран':'Создаёт вариант';
    const notice=hint(checkpoint);notice.classList.add('at-checkpoint');
    const updateTarget=pill('Выбрать текущую версию экрана',()=>{
      a={id:a.id,ids:[a.id]};reset();
      noticeTarget.hidden=false;input.focus();
    });
    const noticeTarget=hint('К вопросу прикреплён весь текущий экран. Исходная метка осталась в истории.');
    updateTarget.hidden=noticeTarget.hidden=true;
    const cost=hint('');
    const trigger=primary('Проверить запрос',run);
    let revision=0;
    function reset(){
      revision++;
      summary.hidden=true;preview.hidden=true;preview.ontoggle=null;version.textContent='';trigger.textContent='Проверить запрос';
      updateTarget.hidden=problem.hidden=true;delete trigger.dataset.confirm;
    }
    function options(){
      const picked=selected(),review=mode.value==='review',needs=mode.value==='single'?1:2;
      trigger.disabled=picked.length!==needs||type.selectedOptions[0].disabled;
      for(const {check,m,role} of choices){
        const index=order.indexOf(m.id);
        check.checked=index>=0;
        const writer=isVariant()&&(!review||index===0);
        const blocked=task!=='code'&&(review&&index<0?!m.actions.some(key=>key==='reply'||key==='variant'):
          !m.actions.includes(writer?'variant':'reply'));
        check.disabled=!check.checked&&(blocked||(needs===2&&picked.length>=needs));
        if(check.checked&&blocked)trigger.disabled=true;
        role.textContent=blocked?'Нет доступа':!check.checked||!review?'':writer?writerRole():'Даёт мнение';
        role.hidden=!role.textContent;role.classList.toggle('at-blocked',blocked);
      }
      swap.hidden=!review||picked.length!==2;
      compare.hidden=!pair||type.value!=='reply';
      notice.hidden=type.value!=='inplace';
      const allowed=key=>picked.length&&picked.every(m=>m.actions.includes(key));
      neighbors.disabled=!a?.id||!allowed('neighbors');
      if(neighbors.disabled)neighbors.checked=false;
      file.disabled=!allowed('attachments');
      if(file.disabled)file.value='';
      clearFile.hidden=!file.files.length;
      limits.textContent=file.disabled||!allowed('neighbors')?
        'Дополнительные материалы доступны с разрешения владельца каждого помощника. Настройте их в разделе «Контекст и лимиты».':
        'Файл останется в истории проекта. Не добавляйте ключи и личные данные.';
      cost.textContent=trigger.disabled?(picked.length!==needs?(needs===2?'Выберите двух помощников.':'Выберите помощника.'):
        'Это действие недоступно. Проверьте экран и права помощников.'):
        review&&type.value==='variant'?'Два вызова. Один помощник создаёт вариант рядом, второй оценивает исходный экран.':
        review?'Два вызова. Один помощник меняет экран, второй даёт мнение по исходнику.':
        type.value==='variant'&&mode.value==='both'?'Два вызова. Рядом появятся два варианта. Исходный экран сохранится.':
        mode.value==='consensus'?'До 5 вызовов. Два мнения, общий черновик и два подтверждения.':
        mode.value==='both'?'Два независимых вызова с одинаковым контекстом.':'Один вызов выбранного помощника.';
    }
    function showPreview(context){
      summary.replaceChildren(el('strong','','Что получат помощники'));
      if(type.value==='inplace')summary.append(hint(checkpoint));
      if(mode.value==='review')for(const [i,m] of selected().entries()){
        summary.append(row(hint(i?'Даёт мнение':writerRole()),raw(m.name,'strong')));
      }
      summary.append(row(hint('Экранов: '+context.screens.length),hint('Сообщений: '+context.messages.length),
                     hint('Решений: '+context.decisions.length),hint('Комментариев: '+(context.comments?.length||0))));
      if(context.screens.length)summary.append(raw(context.screens.map(s=>s.title).join(' · '),'p'));
      if(context.attachment)summary.append(raw(context.attachment.name,'strong'));
      if(state.room)summary.append(hint('Вопрос и его материалы увидит коллега в общем проекте.'));
      if(type.value==='code')summary.append(hint('Проверка прав и выбор исходников останутся на Mac исполнителя.'));
      preview.open=false;summary.hidden=false;preview.hidden=false;
      preview.ontoggle=()=>{version.textContent=preview.open?JSON.stringify(context,null,2):'';};
    }
    view.addEventListener('input',reset);
    // WebKit can deliver the textarea's blur change after the preview click.
    view.addEventListener('change',e=>{if(e.target!==input)reset();});
    mode.onchange=()=>{
      if(mode.value==='single')order=order.slice(0,1);
      else if(choices.length===2&&order.length===1)order=[...new Set([...order,...models.map(m=>m.id)])];
      options();
    };
    for(const {check,m} of choices)check.onchange=()=>{
      order=order.filter(id=>id!==m.id);
      if(check.checked)order=mode.value==='single'?[m.id]:[...order,m.id];
      options();
    };
    file.onchange=options;
    type.onchange=()=>{
      mode.disabled=type.value==='code';
      mode.querySelector('[value=consensus]').disabled=type.value!=='reply';
      mode.querySelector('[value=review]').disabled=!isVariant();
      const both=mode.querySelector('[value=both]');
      both.disabled=type.value==='inplace';both.textContent=isVariant()?'Два варианта':'Два мнения';
      if(isVariant()&&mode.value!=='single')mode.value='review';
      if(!isVariant()&&mode.value==='review')mode.value='both';
      if(mode.disabled)mode.value='single';
      mode.onchange();
    };
    type.onchange();reset();
    if(invalid)fail(problem,Error('Проверьте, кому адресован вопрос. Выберите помощника из списка.'));
    async function run(){
      const generation=revision;
      const props={mode:mode.value==='review'?'both':mode.value,models:[...order],neighbors:neighbors.checked,
        task:isVariant()?'variant':type.value,text:input.value,anchor:include.checked&&!compare.hidden?{...a,ids:pair}:a,detached:!a,
        thread:sourceThread,language:document.documentElement.lang};
      if(isVariant())props.placement=type.value==='inplace'?'inplace':'beside';
      if(mode.value==='review')props.reviewer=true;
      if(event?.root===true)props.root=true;
      if(event?.note&&!sourceThread)props.note=event.note;
      try{
        problem.hidden=true;
        if(!input.value.trim()){input.focus();throw Error('Добавьте вопрос или опишите правку.');}
        const chosen=file.files[0];
        if(chosen){
          if(chosen.size>65536)throw Error('Выберите текстовый файл UTF-8 до 64 КБ.');
          let body;
          try{body=new TextDecoder('utf-8',{fatal:true}).decode(await chosen.arrayBuffer());}
          catch{throw Error('Выберите текстовый файл UTF-8 до 64 КБ.');}
          props.attachment={name:chosen.name,text:body};
        }
        if(generation!==revision||!view.open)return;
        if(sourceBoard!==board()||!editable())throw Error('Проект больше недоступен.');
        if(!trigger.dataset.confirm){
          const p=await api('preview',props);
          if(generation!==revision||!view.open)return;
          extras.open=false;showPreview(p.context);trigger.dataset.confirm=p.version;
          trigger.textContent=type.value==='inplace'?'Изменить на месте':'Отправить запрос';
          trigger.scrollIntoView({block:'nearest'});view.scrollTop+=24;
          return;
        }
        const result=await api('ask',{...props,confirmed:true,version:trigger.dataset.confirm});
        if(sourceDraft&&sourceKey===draftKey()&&sourceDraft===message.value&&original===input.value){
          clearDraft();selection();
        }
        if(filter==='people')filter='all';
        if(view.open)view.close();else view.remove();
        await ui.updateBoard();
        if(sourceBoard!==board()||!services.ask||window.atlasPagePaused)return;
        if(event?.onSent)return await event.onSent(result);
        if(sourceThread&&(ui.mode()==='chat'||ui.drawer()==='chat')){
          if(thread!==sourceThread)openThread(sourceThread);
          else {focusAt=result.id;render(true);message.focus();}
        }else if(ui.mode()==='canvas'&&!panel.hidden)selectTab('jobs');
        else {ui.focusRequest(result.id);ui.mode('jobs');}
      }catch(err){
        if(!view.open)return report(err);
        reset();fail(problem,err);
        updateTarget.hidden=!(a?.point&&sourceThread&&singleScreen&&err.message==='Экран изменился, укажите элемент на актуальной версии.');
      }
    }
    if(event?.retryMaterials)view.append(hint('Повторно выберите материалы и проверьте запрос.'));
    if(savedCopy)view.append(hint('Для изменения оригинала нужен его редактор.'));
    else if(singleScreen&&state.room&&!state.inplace)view.append(hint('Для изменения на месте обновите Атлас на обоих Mac и дождитесь подключения.'));
    if(a)view.append(raw((a.ids?.length?a.ids:[a.id]).map(id=>records.get(id)?.title||a.title||a.label||id).join(' · '),'h3'));
    else view.append(hint('Без экрана'));
    view.append(label('Вопрос или задание',input),row(label('Действие',type),label('Формат',mode)),
       compare,noticeTarget,notice,picks,swap,cost,extras,summary,preview,problem,updateTarget,trigger);
    view.showModal();input.focus();
  }
  function toolDialog(){
    const view=dialog('Доступ на одно задание','','tasks tools'),a=anchor;
    view.append(a?.id?raw(a.label||a.title||a.id,'h3'):hint('Без экрана'));
    const text=el('textarea');text.rows=3;
    const channel=select({mcp:'MCP',cli:'CLI'},'mcp');
    const duration=select({15:'15 минут',30:'30 минут',60:'1 час'},'30');
    const permission=el('input');permission.type='checkbox';
    const warning=warn(),issue=primary('Выдать доступ',async()=>{
      try{
        const data=await api('tool_issue',{channel:channel.value,minutes:Number(duration.value),text:text.value,
                                      thread,anchor:a,propose:permission.checked});
        issue.remove();
        const key=raw(data.token,'code','at-secret');
        const [executable,...args]=data.launcher;
        const quote=word=>"'"+word.replaceAll("'","'\\''")+"'";
        const command=channel.value==='mcp'?JSON.stringify({command:executable,args:[...args,'mcp']},null,2):
                      [...data.launcher.map(quote),'context'].join(' ');
        view.append(hint('Сохраните токен в защищённом окружении ATLAS_TASK_TOKEN. Он показывается один раз.'),
                    key,pill('Скопировать токен',()=>ui.copy(data.token)),
                    hint(channel.value==='mcp'?'Команда и аргументы для клиента MCP':'Команда чтения контекста'),
                    raw(command,'pre'),pill('Скопировать команду',()=>ui.copy(command)));
      }catch(err){fail(warning,err);}
    });
    view.append(label('Задание',text),row(label('Канал',channel),label('Срок',duration)),
      label('Разрешить отдельный вариант',permission),hint('Исполнитель увидит только выбранные экраны и контекст обсуждения.'),
      pill('Права инструментов',()=>{view.close();settings('repository');}),warning,issue);
    view.showModal();
  }
  async function earlierPage(){
    const first=(before[0]||state.feed[0])?.seq;
    if(!first)return;
    const older=await api('state',{before:first});
    if(viewBoard!==older.board||(before[0]||state.feed[0])?.seq!==first)return;
    before=older.feed.concat(before);moreBefore=older.more;
  }
  function markRead(){
    if(suspended?.tab===tab)return;
    const latest=state.feed.at(-1)?.seq;
    if(window.atlasPagePaused||!services.discussions||!latest||lastRead>=latest||filter!=='all'||document.hidden||panel.hidden||tab!=='chat'||!scroller.clientHeight)return;
    if(scroller.scrollHeight-scroller.clientHeight-scroller.scrollTop>45)return;
    const key=draftKey();
    lastRead=latest;api('read',{seq:latest,thread}).catch(err=>{
      if(key===draftKey()&&lastRead===latest)lastRead=0;
      report(err);
    });
  }
  const entry=id=>[...scroller.children].find(n=>n.dataset.event===id);
  function render(force=false) {
    if(window.atlasPagePaused||panel.hidden||tab==='element'||tab==='jobs'&&!services.tasks||!services.discussions&&tab==='chat')return;
    const next=JSON.stringify([tab,thread,filter,state.feed.at(-1)?.seq,state.jobs.map(j=>[j.updated,j.state]),state.room?.state,state.room?.role,state.models]);
    if(!force&&cached===next)return;
    const last=state.feed.at(-1);
    const previous=force?0:scroller.scrollTop;
    const wasBottom=force||scroller.scrollHeight-previous<=scroller.clientHeight+30;
    const active=document.activeElement;
    const focused=!force&&scroller.contains(active)&&active.closest('.at-message')?.dataset.event;
    const found=!force&&scroller.querySelector('.at-found')?.dataset.event;
    cached=next;threadBar.replaceChildren();scroller.replaceChildren();status.replaceChildren();
    const jobs=tab==='jobs';
    composer.hidden=filters.hidden=jobs;
    if(jobs){
      threadBar.append(el('strong','','История заданий'));
      if(services.assistants)threadBar.append(pill('Права',()=>settings('access')));
      for(const [title,items] of [['В работе',state.jobs.filter(j=>!j.finished)],['История',state.jobs.filter(j=>j.finished)]]){
        if(!items.length)continue;
        scroller.append(el('h3','',title));for(const job of items)scroller.append(jobNode(job));
      }
      if(!state.jobs.length)scroller.append(hint(services.ask?'Отправьте вопрос помощнику из чата. Здесь появятся этапы и результат.':'Заданий пока нет'));
    }else{
      const shared=!!state.room;
      message.placeholder=shared?'Написать команде…':'Личная заметка…';
      message.setAttribute('aria-label',shared?'Сообщение команде':'Личная заметка');
      audience.textContent=shared?window.atlasScope.kind({board:viewBoard,...state.room}):window.atlasLanguage.t('Только вы');
      audience.title=audience.textContent;
      threadBar.append(thread?pill('К общему чату',()=>openThread('')):el('strong','','Чат проекта'));
      if(thread&&services.ask)threadBar.append(pill('Автоучастие',()=>settings('auto',thread)));
      if(!thread&&services.tasks)threadBar.append(pill('Решение',()=>decisionDialog(anchorInfo())));
      for(const option of filters.children)option.setAttribute('aria-pressed',String(option.value===filter));
      const events=before.concat(state.feed);
      if(earlierTarget&&events.some(e=>e.id===earlierTarget.id))earlierTarget=null;
      const history=state.more&&moreBefore&&pill('Показать предыдущие',async()=>{
        const prior=scroller.scrollHeight-scroller.scrollTop;
        await earlierPage();render(true);
        scroller.scrollTop=scroller.scrollHeight-prior;
      });
      const allowed=editable();
      const count=window.renderAtlasChatFeed(scroller,ui,{state,events,thread,filter,earlierTarget,history,allowed,
        showAnchor,resolveConflict,jobDialog});
      if(!count&&filter!=='all')scroller.append(hint(filter==='people'?'Сообщений участников пока нет.':'Заданий и ответов помощников пока нет.'));
      else if(!count)scroller.append(el('h3','',shared?'Обсудите проект':'Оставьте заметку'),
        hint(shared?'Выберите экран, чтобы привязать сообщение. Enter отправляет его команде, Shift + Enter добавляет строку.':
          'Заметки видны только вам. Выберите экран или напишите без привязки.'));
      const working=state.jobs.find(j=>!j.finished&&(!thread||j.thread===thread));
      if(working&&filter!=='people')status.append(jobNode(working));
      for(const action of threadBar.querySelectorAll('button'))if(!thread||action!==threadBar.firstChild)action.disabled=!allowed;
      for(const control of composer.querySelectorAll('textarea,button'))control.disabled=!allowed;
      updateSend();
      if(!allowed)status.append(hint('Эта доска доступна только для чтения.'));
    }
    if(focused){
      const buttons=entry(focused)?.querySelectorAll('button')||[];
      [...buttons].find(b=>window.atlasLanguage.t(b.textContent)===active.textContent)?.focus({preventScroll:true});
    }
    if(found&&!focusAt)entry(found)?.classList.add('at-found');
    const target=focusAt&&entry(focusAt);
    if(target){target.scrollIntoView({block:'center'});target.classList.add('at-found');focusAt='';}
    else if(suspended?.tab===tab&&suspended.thread===thread&&suspended.viewBoard===viewBoard)
      restorePosition(suspended);
    else if(wasBottom)scroller.scrollTop=scroller.scrollHeight;
    else scroller.scrollTop=previous;
    if(last&&!jobs)requestAnimationFrame(markRead);
  }
  let feedHeight=0;
  new ResizeObserver(()=>{
    // Ballots and the draft can grow after the latest message has been positioned.
    const height=scroller.clientHeight;
    if(height&&height<feedHeight&&scroller.scrollHeight-scroller.scrollTop<=feedHeight+1)scroller.scrollTop=scroller.scrollHeight;
    feedHeight=height;
  }).observe(scroller);
  scroller.addEventListener('scroll',markRead,{passive:true});
  addEventListener('atlas-language',()=>{picker.close();cached='';render();});
  function restorePosition(saved){
    scroller.scrollTop=saved.top;
    if(saved.typing)message.focus({preventScroll:true});
  }
  renderComposer();
  return {
    suspend(){suspended={...this.position(),tab,thread,viewBoard};},
    servicesChanged(){
      picker.close();applyComposer();
      cached='';render();
    },
    selection,bindMentions,decision:decisionDialog,ask:event=>askDialog(['beside','inplace'].includes(event?.placement)?'variant':'reply',event),job:jobDialog,thread:openThread,
    position:()=>({top:scroller.scrollTop,filter,typing:document.activeElement===message,
      event:scroller.querySelector('.at-found')?.dataset.event}),
    async restore(id,saved){
      if(id!==thread)openThread(id||'',false);
      if(saved?.event)await this.locate(saved.event);
      if(saved){
        if(saved.filter!==filter&&[...filters.children].some(b=>b.value===saved.filter)){filter=saved.filter;render(true);}
        restorePosition(saved);
      }
    },
    askSelection:()=>askDialog('reply',{anchor:anchorInfo(),text:''}),
    attachScreen:id=>chooseAttachment({id,ids:[id],label:records.get(id)?.title||id}),
    update(next){
      if(board()!==viewBoard){viewBoard=board();before=[];earlierTarget=null;moreBefore=true;lastRead=0;thread='';mainFilter=filter='all';restore();}
      if(before.length&&next.feed.length&&state.feed.length){
        before.push(...state.feed.filter(item=>item.seq<next.feed[0].seq&&item.seq>before.at(-1).seq));
      }
      if(state.room?.role!==next.room?.role||state.room?.state!==next.room?.state)picker.close();
      state=next;render();
      // Restore both the cached view and the first fresh page after a disabled / empty feed.
      if(suspended&&(suspended.tab==='jobs'?services.tasks:services.discussions))suspended=null;
    },
    async locate(id){
      if(!id)return;
      if(tab==='jobs')return jobDialog(id);
      const events=before.concat(state.feed);
      let event=events.find(e=>e.id===id);
      if(!event&&state.more){
        const prior=draftKey();
        const old=await api('state',{event:id});
        if(prior!==draftKey()||viewBoard!==old.board)return;
        event=old.feed.find(e=>e.id===id);
      }
      if(!event){tell('Сообщение больше недоступно.');return;}
      if(thread&&event.id!==thread&&event.thread!==thread)openThread(event.thread||'',false);
      earlierTarget=events.includes(event)?null:event;
      const grouped=event.reviewOf&&events.find(e=>e.id===event.reviewOf);
      const joint=['summary','agree'].includes(event.kind)&&events.find(e=>e.kind==='consensus'&&e.request===event.request);
      focusAt=grouped?.id||joint?.id||id;
      if(!entry(focusAt))filter='all';
      render(true);
    },
    tab(value){picker.close();tab=value;render(true);},
    discuss(ask){if(ask)askDialog('reply',{anchor:anchorInfo(),text:''});else chooseAttachment(anchorInfo());}
  };
};
window.atlasCollab?.mount();
