'use strict';

/**
 * @param {HTMLTextAreaElement} input
 * @param {() => {models: object[], room?: object}} state
 * @param {Function} raw
 * @param {Function} connect
 * @returns {{open: Function, close: Function, read: Function, destroy: Function}}
 */
window.bindAtlasMentions=function(input,state,raw,connect){
  const events=new AbortController(),menu=el('div','at-suggestions');
  menu.id='at-mentions-'+crypto.randomUUID();
  menu.setAttribute('role','listbox');menu.setAttribute('aria-label','Кого упомянуть');
  input.setAttribute('aria-autocomplete','list');
  let active,from,to,inserting=false;

  function candidates(){
    const {room,models}=state(),counts=new Map();
    const rows=(window.atlasScope.services.ask?models:[]).map(m=>({...m,disabled:!m.actions.includes('reply')&&!m.actions.includes('variant')}));
    if(window.atlasScope.services.team&&room?.peer&&room.state==='active'){
      const name=room.peer_name;
      rows.push({peer:true,name:name&&name!=='Этот Mac'?name:window.atlasLanguage.t('Коллега')});
    }
    for(const row of rows){
      row.key=row.name.toLowerCase();counts.set(row.key,1+(counts.get(row.key)||0));
      row.alias=row.peer?'@':row.model.toLowerCase();
      const token=row.key+'#'+row.alias;counts.set(token,1+(counts.get(token)||0));
    }
    for(const row of rows){
      row.duplicate=counts.get(row.key)>1;
      if(!row.peer&&(counts.get(row.key+'#'+row.alias)>1||!/^[a-z0-9._:/+-]{1,48}$/.test(row.alias)))row.alias='#'+row.id.slice(0,8);
      row.token='@'+row.name+(row.duplicate?' ['+row.alias+']':'');
    }
    const pair=rows.filter(r=>r.id&&!r.disabled);
    if(pair.length===2&&!counts.has('оба')&&!counts.has('both')){
      rows.push({pair,name:window.atlasLanguage.t('Оба'),key:'оба',token:pair.map(r=>r.token).join(' ')});
    }
    return rows;
  }

  function read(value=input.value,matched){
    const targets=new Set();
    if(!value.includes('@'))return {text:value,targets:[]};
    const rows=candidates().sort((a,b)=>b.key.length-a.key.length);
    let ambiguous=false,start=0,last=0,prose='';
    for(const m of value.matchAll(/(?:^|[\s([{«"‘“,;:])@/gu)){
      const at=m.index+m[0].length-1;
      if(at<last)continue;
      const tail=value.slice(at+1,at+218).toLowerCase();
      const key=rows.find(r=>{
        const k=r.pair&&tail.startsWith('both')?'both':r.key;
        return tail.startsWith(k)&&!/\p{L}|\p{N}|_/u.test(tail[k.length]||'');
      });
      if(!key)continue;
      const name=key.pair&&tail.startsWith('both')?'both':key.key;
      const suffix=tail.slice(name.length).match(/^ \[([^\]\n]+)\]/u);
      let row=key;
      if(suffix){
        const matches=rows.filter(r=>r.key===key.key&&r.alias===suffix[1]);
        if(matches.length!==1){ambiguous=true;continue;}
        row=matches[0];
      }else if(row.duplicate){ambiguous=true;continue;}
      const end=at+1+name.length+(suffix?.[0].length||0);
      matched?.(at,end,row);
      if(row.peer)continue;
      for(const helper of row.pair||[row])targets.add(helper.id);
      prose+=value.slice(last,at);
      last=end;
      if(!at)start=last;
    }
    const text=targets.size===1?value.slice(start).trim():value.trim();
    return {text:(prose+value.slice(last)).trim()?text:'',targets:[...targets],ambiguous};
  }

  function close(){
    if(!menu.isConnected)return;
    menu.remove();menu.replaceChildren();active=null;
    input.removeAttribute('aria-controls');input.removeAttribute('aria-activedescendant');
    window.removeEventListener('resize',position);
  }
  function mark(option){
    active?.setAttribute('aria-selected','false');active=option;
    if(!active)return;
    active.setAttribute('aria-selected','true');input.setAttribute('aria-activedescendant',active.id);
    active.scrollIntoView({block:'nearest'});
  }
  function choose(row){
    if(input.disabled||row.disabled||!menu.isConnected)return;
    const space=from&&!/\s/.test(input.value[from-1])&&input.value[from]!=='@'?' ':'';
    input.setRangeText(space+row.token+' ',from,to,'end');
    close();input.focus();inserting=true;
    input.dispatchEvent(new Event('input',{bubbles:true}));inserting=false;
  }
  function option(row,i){
    const node=el('div','at-option');node.id=menu.id+'-'+i;
    node.setAttribute('role','option');node.setAttribute('aria-disabled',String(!!row.disabled));
    const label=row.pair?'Два помощника':row.peer?'Коллега':row.disabled?'Нет доступа':row.remote?'На Mac коллеги':row.external?'Внешний сервис':'Этот Mac';
    const name=raw(row.name,'strong');
    if(row.model&&row.name!==row.model)name.append(raw(' · '+row.model,'small'));
    if(row.duplicate&&row.alias.startsWith('#'))name.append(raw(' '+row.alias,'small'));
    const avatar=raw(row.pair?'2':Array.from(row.name)[0].toUpperCase(),'span','at-avatar');
    if(row.peer)avatar.classList.add('at-other');
    else if(row.remote)avatar.classList.add('at-peer-model');
    avatar.setAttribute('aria-hidden','true');
    node.append(avatar,name,el('small','',label));
    if(!row.disabled)node.onclick=()=>choose(row);
    return node;
  }
  function position(){
    const box=input.getBoundingClientRect(),width=Math.min(356,innerWidth-24),above=box.top>innerHeight-box.bottom;
    if(!box.width||input.disabled)return close();
    menu.style.width=width+'px';
    menu.style.left=Math.max(12,Math.min(box.left,innerWidth-width-12))+'px';
    menu.style.top=above?'auto':box.bottom+6+'px';
    menu.style.bottom=above?innerHeight-box.top+6+'px':'auto';
    menu.style.maxHeight=Math.min(370,(above?box.top:innerHeight-box.bottom)-18)+'px';
  }
  function show(manual=false){
    close();
    if(window.atlasPagePaused||!window.atlasScope.services.discussions||input.disabled||!input.isConnected)return;
    const caret=input.selectionStart,part=input.value.slice(0,caret);
    const match=part.match(/(?:^|[\s([{«"‘“,;:])@([^@\n]{0,90})$/u);
    if(!manual&&!match)return;
    const term=manual&&part.endsWith(' ')?'':match?.[1].toLowerCase()||'',all=candidates();
    if(!all.length&&manual)return connect();
    const matched=all.filter(r=>r.key.startsWith(term)||(r.pair&&'both'.startsWith(term)));
    const rows=manual&&!matched.length?all:matched;
    if(!rows.length)return;
    from=match&&matched.length&&(term||part.endsWith('@'))?caret-match[1].length-1:caret;to=input.selectionEnd;
    input.focus({preventScroll:true});
    menu.append(el('div','at-suggest-label','Кого упомянуть'),...rows.map(option));
    document.body.append(menu);input.setAttribute('aria-controls',menu.id);
    window.addEventListener('resize',position);position();mark(menu.querySelector('[aria-disabled=false]'));
  }
  function keydown(e){
    if(!menu.isConnected||e.isComposing)return;
    if(e.shiftKey)return close();
    const move=e.key==='ArrowDown'||e.key==='ArrowUp';
    if(!move&&!['Escape','Enter','Tab'].includes(e.key))return close();
    e.preventDefault();e.stopImmediatePropagation();
    if(e.key==='Escape'||!active)return close();
    if(!move)return active.click();
    const options=[...menu.querySelectorAll('[aria-disabled=false]')];
    mark(options[(options.indexOf(active)+(e.key==='ArrowDown'?1:-1)+options.length)%options.length]);
  }

  menu.onmousedown=e=>e.preventDefault();
  input.addEventListener('input',e=>{if(!inserting&&!e.isComposing)show();},{signal:events.signal});
  input.addEventListener('keydown',keydown,{signal:events.signal,capture:true});
  input.addEventListener('blur',close,{signal:events.signal});
  return {open:()=>show(true),read,close,destroy(){close();events.abort();input.removeAttribute('aria-autocomplete');}};
};

/** Действия для одного явно указанного помощника и одного прикреплённого экрана. */
window.createAtlasMentionActions=function(ui,input,picker,{source,more,sent,settled}){
  const {button,raw,dialog}=ui,t=window.atlasLanguage.t;
  const node=el('div','at-helper'),line=el('div','at-helper-actions'),info=el('div','at-helper-info');
  const reply=button('Ответить',()=>choose('reply'),'at-helper-choice');
  const variant=button('Сделать вариант',()=>choose('variant'),'at-helper-choice');
  const other=button('Ещё',more),mention=button('@',picker.open);
  mention.setAttribute('aria-label','Выберите помощника');
  const error=el('small','at-problem');error.setAttribute('role','alert');error.hidden=true;
  const recipient=raw('','strong'),where=raw(''),context=el('span');
  info.append(recipient,where,context);
  line.append(mention,reply,variant,other);node.append(info,line,error);node.hidden=true;
  let busy=false,revision=0;
  function selection(){
    if(!window.atlasScope.services.ask||!input.value.includes('@'))return;
    const {targets,ambiguous,text}=picker.read(),scope=source();
    if(ambiguous||targets.length!==1||!scope?.anchor?.id||(scope.anchor.ids?.length||1)!==1)return;
    const {models=[],room}=ui.state()||{},model=models.find(m=>m.id===targets[0]);
    if(model)return {model,room:room?.peer,board:ui.current(),scope,text,original:input.value,language:document.documentElement.lang};
  }
  function refresh(){
    const picked=selection();
    node.hidden=!picked;
    if(!picked){error.hidden=true;return false;}
    const {model,text}=picked,allowed=model.actions.includes('reply');
    const name=model.name===model.model?model.name:model.name+' · '+model.model;
    const route=t(model.remote?'На Mac коллеги':model.external?'Внешний сервис':'Этот Mac');
    recipient.textContent=name;recipient.title=name;
    where.textContent=route+(ui.state().room?' · '+window.atlasScope.kind({board:picked.board,...ui.state().room}):'');
    context.textContent=allowed?t('Текст, экран, обсуждение и решения проекта'):t('Нет доступа к помощнику.');
    variant.title=t(model.actions.includes('variant')?'Вариант появится рядом. Исходный экран сохранится.':'Нет доступа к созданию варианта.');
    mention.disabled=other.disabled=busy;
    reply.disabled=busy||!text||!allowed;
    variant.disabled=reply.disabled||!model.actions.includes('variant');
    return true;
  }
  function confirmOnce({model,text},task,context,connection){
    const modal=dialog('Что получит помощник','at-once','assistants tasks discussions');
    const summary=el('div','at-brief'),details=el('details','at-source'),full=raw('','pre');
    details.append(el('summary','','Полный контекст'),full);
    details.ontoggle=()=>{full.textContent=details.open?JSON.stringify(context,null,2):'';};
    summary.append(raw(context.screens.map(s=>s.title).join(' · '),'strong'),
      el('small','','Сообщений: '+context.messages.length),el('small','','Решений: '+context.decisions.length),
      el('small','','Комментариев: '+(context.comments?.length||0)),details);
    modal.append(raw(recipient.textContent+' · '+where.textContent,'strong'));
    if(connection?.url)modal.append(raw(new URL(connection.url).origin,'code'));
    modal.append(raw(text,'p'),
      el('p','',task==='variant'?'Вариант появится рядом. Исходный экран сохранится.':'Получить ответ'),summary);
    if(ui.state().room)modal.append(el('small','','Вопрос и его материалы увидит коллега в общем проекте.'));
    modal.append(el('small','',model.remote||model.external?'Возможны расходы за один вызов.':'Один вызов выбранного помощника.'));
    const actions=el('div','at-row');
    actions.append(button('Отмена',()=>modal.close()),button('Отправить один раз',()=>modal.close('send'),'at-primary'));
    modal.append(actions);modal.showModal();
    return new Promise(resolve=>modal.addEventListener('close',()=>resolve(modal.returnValue==='send'),{once:true}));
  }
  async function choose(task){
    const picked=selection();
    if(busy||!picked?.text||!picked.model.actions.includes(task))return;
    const {board,scope,model,text,language,original}=picked;
    const props={...scope,board,text,language,mode:'single',models:[model.id],task,neighbors:false};
    if(task==='variant')props.placement='beside';
    const snapshot=JSON.stringify(picked),generation=revision;
    const current=()=>generation===revision&&input.getClientRects().length&&!window.atlasPagePaused&&JSON.stringify(selection())===snapshot;
    busy=true;error.hidden=true;refresh();
    try{
      const preview=await ui.call('preview',props);
      const settings=model.remote?null:await ui.call('settings',{board});
      if(!current())return;
      const target=preview.targets[0],policy=settings?.permissions[model.id];
      if(!preview.version||preview.targets.length!==1||preview.context.screens.length!==1||
          preview.context.screens[0].id!==scope.anchor.id||['id','name','model','remote','external'].some(k=>target[k]!==model[k]))
        throw Error('Контекст изменился. Откройте его заново.');
      if(!model.remote&&(!policy||policy.reply==='deny'||policy[task]==='deny'||model.external&&policy.external==='deny'))
        throw Error('Нет доступа к помощнику.');
      const consent=model.remote||model.external||policy.reply!=='allow'||policy[task]!=='allow';
      if(consent&&!await confirmOnce(picked,task,preview.context,settings?.models.find(m=>m.id===model.id))){
        input.focus({preventScroll:true});return;
      }
      if(!current())return;
      // Без разового согласия сервер сам проверяет постоянные права на эту версию.
      const result=await ui.call('ask',{...props,confirmed:consent,version:preview.version});
      await sent(result,original,props);
    }catch(err){
      if(!current())return report(err);
      error.textContent=err.message;error.hidden=false;
    }finally{busy=false;settled();}
  }
  input.addEventListener('input',()=>{revision++;error.hidden=true;});
  return {node,refresh,busy:()=>busy,focus(){if(reply.disabled)input.focus();else reply.focus();}};
};
