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
