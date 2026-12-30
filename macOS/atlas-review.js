/* Element comments in the desktop app and its local browser view. */
(() => {
  const button = byId('bridgeAction');
  const query = new URLSearchParams(location.search);
  if (!button || (query.has('library') && !query.get('item'))) return;
  let discussionsEnabled=window.atlasServices?.discussions!==false,toolsEnabled=window.atlasServices?.tools!==false;
  if(!toolsEnabled)button.hidden=byId('bridgeMenu').hidden=true;

  let board = '', selected = '', notes = [], picking = false, draft = null, serial = 0;
  let activeRequest = 0, discussion = false, hintID;
  const trigger = el('button','action','Комментарии');
  trigger.id = 'reviewButton';
  if(discussionsEnabled)byId('add').before(trigger);
  const panel = el('dialog'), editor = el('dialog');
  panel.className = editor.className = 'review-dialog';
  panel.innerHTML = '<h2>Комментарии</h2><div class="review-list"></div><footer><button type="button">Закрыть</button><button class="action primary" type="button">Добавить комментарий</button></footer>';
  editor.innerHTML = '<form><h2>Комментарий к элементу</h2><p></p><label>Что поправить?<textarea required maxlength="4000" rows="4"></textarea></label><small role="alert"></small><footer><button type="button">Отмена</button><button class="action primary" type="submit">Сохранить комментарий</button></footer></form>';
  panel.dataset.atlasRequires=editor.dataset.atlasRequires='discussions';
  document.body.append(panel,editor);
  for (const [i, dialog] of [panel,editor].entries()) {
    const heading=dialog.querySelector('h2');
    heading.id='review-title-'+i;dialog.setAttribute('aria-labelledby',heading.id);
  }
  const input = editor.querySelector('textarea');
  editor.querySelector('p').translate=false;
  const list = panel.querySelector('.review-list');

  async function api(id, body) {
    if(window.atlasPagePaused||(['bind','unbind','select_screen'].includes(body?.action)?!toolsEnabled:body&&!discussionsEnabled))
      throw Error('Плагин выключен на этом Mac.');
    const headers = {'X-Atlas-Client':'1'};
    const options = {headers,cache:'no-store'};
    if(body){headers['Content-Type']='application/json';options.method='POST';options.body=JSON.stringify(body);}
    const res=await fetch('/api/review?id='+encodeURIComponent(id)+'&path='+encodeURIComponent(location.pathname+location.search),options);
    const value=await res.json();
    if(!res.ok)throw Error(value.error||'Не удалось сохранить комментарий.');
    return value;
  }
  const info = () => ({id:currentCatalogKey(),title:displayBoardName(),path:location.pathname+location.search,screen_id:activeId||''});
  function bridgeLabel(){
    if(!toolsEnabled)return;
    if(currentCatalogKey()?.startsWith('shared-')){
      button.hidden=true;byId('bridgeMenu').hidden=true;return;
    }
    const bound=selected===currentCatalogKey() && !!selected;
    const caption=bound?'Снять выбор в MCP':'Выбрать для MCP';
    byId('bridgeText').textContent=caption;
    const link=byId('bridgeMenu');link.hidden=false;link.textContent=caption;link.onclick=()=>button.click();
    button.title=link.title=bound?'Снять выбор для проверки. Комментарии и доступ к библиотеке сохранятся.':
      'Выбрать этот холст, экран и комментарии для проверки в локальном клиенте MCP.';
    button.setAttribute('aria-pressed',String(bound));
  }
  // Sibling layers follow the same camera but cannot be clipped or covered by an iframe.
  function markerLayer(s){
    if(!s.markers?.isConnected){
      s.markers=el('div','board-markers');world.append(s.markers);
    }
    const layer=s.markers;
    layer.dataset.screen=s.id;layer.dataset.page=s.page;layer.hidden=s.page!==activePage;
    Object.assign(layer.style,{left:s.x+'px',top:(s.y+HEAD)+'px',width:s.w+'px',height:(s.h-HEAD)+'px'});
    return layer;
  }
  const threads=el('div','review-threads'),prefs=el('div','review-options');
  const resolved=el('button'),configure=el('button','','Оформление веток');
  const create=el('button','action primary','Добавить комментарий');
  const legacy=panel.querySelector('button.primary');
  legacy.hidden=!toolsEnabled;
  legacy.className='review-legacy';legacy.textContent='Замечание для MCP';
  const extra=el('details','review-extra'),summary=el('summary','','Ещё');
  extra.append(summary,configure,legacy);
  extra.addEventListener('keydown',e=>{
    if(e.key==='Escape'&&extra.open){e.preventDefault();e.stopPropagation();extra.open=false;summary.focus();}
  });
  panel.addEventListener('close',()=>{extra.open=false;});
  prefs.append(resolved,extra);
  list.before(prefs,threads);panel.querySelector('footer').append(create);
  create.onclick=()=>{panel.close();discussPoint();};
  let view,stamp='';
  function caption(){
    const total=notes.length+(view?.pins.length||0);
    trigger.setAttribute('aria-label',picking?'Отменить выбор':'Комментарии');
    trigger.title=picking?'Отменить выбор':'Комментарии';
    trigger.replaceChildren(window.atlasScope?.icon('messages-square')||toolIcon('panel-left'),el('span','',trigger.title));
    if(total&&!picking)trigger.append(el('small','',total));
  }
  function discussions(state,pin,settings){
    const next=JSON.stringify([state.board,state.profile.show_resolved,state.pins,state.closedNotes,pin.disabled]);
    if(stamp===next)return;
    stamp=next;
    view={pins:state.pins,closed:new Set(state.closedNotes),visible:state.profile.show_resolved!==false};
    create.disabled=legacy.disabled=pin.disabled;
    configure.onclick=()=>{panel.close();settings();};
    resolved.onclick=guarded(async()=>{
      await window.atlasHost.api('team',{action:'profile',show_resolved:!view.visible});
    });
    syncThreads();
  }
  function syncThreads(){
    caption();
    const visible=view?.visible!==false;
    const points=view?.pins||[];
    let done=points.filter(p=>p.closed).length;
    notes.forEach((note,i)=>{
      const closed=view?.closed.has(note.id)||note.status==='done';
      if(closed)done++;
      const pin=world.querySelector('.review-pin[data-note="'+CSS.escape(note.id)+'"]');
      if(pin){pin.hidden=closed&&!visible;pin.classList.toggle('is-closed',!!closed);}
      const row=list.children[i];
      if(row)row.hidden=closed&&!visible;
    });
    resolved.hidden=done===0;
    resolved.textContent=window.atlasLanguage.t(visible?'Скрыть решённые':'Показать решённые')+' · '+done;
    resolved.setAttribute('aria-pressed',String(visible));
    list.hidden=!notes.length&&points.length>0;
    threads.replaceChildren();
    for(const [i,p] of points.entries()){
      if(p.closed&&!visible)continue;
      const s=records.get(p.anchor.id);
      const b=el('button','review-entry');
      const detail=el('span');
      detail.append(rawNode('strong','',p.name),rawNode('span','',p.text),rawNode('small','',s?.title||p.anchor.id));
      b.append(el('b','',p.closed?'✓':String(i+1)),detail);
      b.classList.toggle('is-closed',p.closed);
      b.onclick=guarded(async()=>{
        panel.close();
        if(s)focusCard(s.id);
        await window.atlasCollab.openPin({id:p.id});
      });
      threads.append(b);
    }
    if(!visible&&done&&done===notes.length+points.length)threads.append(el('p','','Все ветки решены'));
  }
  function apply(result) {
    if(result.board_id!==currentCatalogKey())return;
    ++activeRequest;selected=result.selected?.id||'';
    if(!discussionsEnabled){bridgeLabel();return;}
    notes=result.comments;
    bridgeLabel();
    caption();
    document.querySelectorAll('.review-pin').forEach(n=>n.remove());
    list.replaceChildren();
    if(!notes.length)list.append(el('p','','Нажмите «Добавить комментарий» и выберите место на холсте.'));
    notes.forEach((note,i)=>{
      const s=records.get(note.screen_id);
      const status={open:'В работе',review:'На проверке',done:'Принято'}[note.status||'open'];
      const row=el('section','review-row');
      row.append(el('small','review-status',status),rawNode('strong','',(i+1)+'. '+(s?.title||note.screen_title)+' · '+note.label),rawNode('span','',note.text));
      const actions=el('div','review-actions'),show=el('button','','Показать элемент');
      actions.append(show);row.append(actions);list.append(row);
      show.onclick=guarded(async()=>{panel.close();await reveal(s,note);});
      const discuss=()=>window.atlasCollab.openPin({note,number:i+1});
      if(s&&window.atlasCollab?.openPin){
        const thread=el('button','','Обсудить на холсте');
        thread.onclick=guarded(async()=>{panel.close();focusCard(s.id);await discuss();});
        actions.append(thread);
      }
      row.onclick=e=>{if(!e.target.closest('button,form,label,textarea,details'))show.click();};
      if(s && note.anchor_changed)row.append(el('small','','Исходный экран изменился с момента замечания.'));
      if(s && note.screen_title!==s.title)row.append(el('small','','Раньше: '+note.screen_title));
      if(!s)row.append(el('p','','Исходный экран удалён'));
      if(note.reason)row.append(el('p','','На доработку: '+note.reason));
      const comparisonReturn={label:'К замечанию',back:()=>{panel.showModal();show.focus();refresh(true);}};
      const proposal=note.proposal;
      if(proposal){
        const state=note.proposal_state;
        if(proposal.summary)row.append(el('p','','Ответ помощника · '+proposal.summary));
        const details=el('p','','Предложено: ');
        details.append(rawNode('span','',note.current_target_title||proposal.title));
        if(state==='missing')details.append(' · экран удалён');
        if(state==='changed')details.append(note.status==='done'?' · изменён после принятия':' · изменён после передачи');
        details.append(' · '+proposal.sha256.slice(0,8));row.append(details);
        const compare=el('button','','Сравнить правку');actions.append(compare);
        compare.onclick=guarded(async()=>{
          const snap=await projectAction('version',{version_id:proposal.version_id});
          const original=note.anchor_version?await projectAction('version',{version_id:note.anchor_version}):snap;
          panel.close();openCompare({pkg:original.package,notes:original.notes,id:proposal.source_id,caption:'Исходный к замечанию',locked:true,anchor:note},{pkg:snap.package,notes:snap.notes,id:proposal.target_id,caption:'Предложенная правка',locked:true,anchor:note},comparisonReturn);
        });
        if(state==='changed' && records.has(proposal.target_id)){
          const later=el('button','',note.status==='done'?'Принятое и текущее':'Переданное и текущее');actions.append(later);
          later.onclick=guarded(async()=>{const [snap,current]=await Promise.all([projectAction('version',{version_id:proposal.version_id}),projectAction('current')]);
            panel.close();openCompare({pkg:snap.package,notes:snap.notes,id:proposal.target_id,caption:note.status==='done'?'Принято':'Передано',locked:true},{pkg:current.package,notes:current.notes,id:proposal.target_id,caption:'Сейчас',locked:true},comparisonReturn);
          });
        }
      }else if(note.status==='open')row.append(el('small','','После правки помощник сможет предложить вариант на проверку.'));
      if(note.decisions?.length){
        const log=el('details','review-log'),head=el('summary','','Решения по замечанию');log.append(head);
        for(const d of note.decisions){
          const verb={accepted:'Принято',returned:'Возвращено',submitted:'Передано на проверку'}[d.action]||d.action;
          const entry=el('p');
          entry.append(window.atlasLanguage.date(d.at,'time'),' · ',verb,' · ',d.title?rawNode('span','',d.title):'экран');
          if(d.reason)entry.append(rawNode('span','',' · '+d.reason));
          log.append(entry);
        }
        const history=el('button','','Версии всего проекта');
        history.onclick=guarded(async()=>{panel.close();await showVersions(comparisonReturn.back);});
        log.append(history);row.append(log);
      }
      if(window.atlasServices?.tasks!==false&&note.status==='review'){
        const accept=el('button','','Принять'),revise=el('button','','Вернуть в работу');
        accept.disabled=['changed','missing'].includes(note.proposal_state);
        const decide=async(status,reason='')=>{await api(currentCatalogKey(),{...info(),action:'decide',note_id:note.id,revision:note.revision,status,reason});await refresh();};
        accept.onclick=guarded(()=>decide('done'));actions.append(accept,revise);
        revise.onclick=()=>{
          if(row.querySelector('form'))return;
          const form=el('form'),label=el('label','','Что ещё поправить?'),field=el('textarea'),send=el('button','action primary','Отправить на доработку');
          field.required=true;field.maxLength=4000;label.append(field);form.append(label,send);row.append(form);field.focus();
          form.onsubmit=guarded(async e=>{e.preventDefault();e.stopPropagation();if(field.value.trim())await decide('open',field.value.trim());});
        };
      }
      if(!s)return;
      const pin=el('button','review-pin',String(i+1));
      pin.type='button';pin.dataset.note=note.id;pin.title=note.label+' · '+note.text;
      pin.setAttribute('aria-label','Комментарий '+(i+1)+'. '+pin.title);
      pin.style.left=(note.x*100)+'%';pin.style.top=(note.y*100)+'%';
      pin.onclick=guarded(e=>{
        e.stopPropagation();
        if(window.atlasCollab?.openPin)return discuss();
        openList();show.focus();
      });
      markerLayer(s).append(pin);
    });
    syncThreads();
  }
  function mode(value,share=false){
    if(discussion&&!value&&toastCycle===hintID)byId('toast').hidden=true;
    picking=value;discussion=value&&share;serial++;
    byId('discussionPin')?.setAttribute('aria-pressed',String(discussion));
    document.body.classList.toggle('review-picking',value);
    trigger.setAttribute('aria-pressed',String(value));
    caption();
  }
  function discussPoint(){
    mode(!discussion,true);
    if(picking){
      tell('Нажмите на элемент, чтобы обсудить его в чате. Esc — отменить.');
      hintID=toastCycle;
    }
  }
  async function refresh(onlyChanges=false){
    if(window.atlasPagePaused||!discussionsEnabled&&!toolsEnabled||!data||!currentCatalogKey())return;
    const id=currentCatalogKey(),request=++activeRequest;
    if(board!==id){mode(false);editor.close();panel.close();notes=[];board=id;}
    try {const result=await api(id);if(request===activeRequest && (onlyChanges!==true || selected!==(result.selected?.id||'') || JSON.stringify(notes)!==JSON.stringify(result.comments)))apply(result);}
    catch(err){if(request===activeRequest)report(err);}
  }
  function openList(){
    panel.showModal();refresh();
  }
  trigger.onclick=()=>picking?mode(false):openList();
  panel.querySelector('footer button').onclick=()=>panel.close();
  legacy.onclick=()=>{panel.close();mode(true);tell('Нажмите на элемент внутри экрана. Esc — отменить.');};
  button.onclick=guarded(async()=>{
    if(!toolsEnabled||window.atlasPagePaused)return;
    const current=info(),disconnect=selected===current.id;
    button.disabled=true;
    try{
      apply(await api(current.id,{...current,action:disconnect?'unbind':'bind'}));
      tell(disconnect?'Выбор снят. Комментарии и доступ к библиотеке сохранены.':'Этот холст выбран для проверки через MCP.');
    }finally{button.disabled=false;}
  });
  document.addEventListener('keydown',e=>{if(picking && e.key==='Escape'){mode(false);trigger.focus();}});
  editor.querySelector('button[type=button]').onclick=()=>editor.close();
  editor.onclose=()=>{draft=null;};
  editor.querySelector('form').onsubmit=async e=>{
    e.preventDefault();
    if(!draft||!input.value.trim()||editor.querySelector('[type=submit]').disabled)return;
    const submit=editor.querySelector('[type=submit]');
    submit.disabled=true;
    try {
      const result=await api(draft.id,{...draft,action:'comment',text:input.value.trim()});
      editor.close();apply(result);tell('Комментарий сохранён');
    }catch(err){editor.querySelector('[role=alert]').textContent=err.message;}
    finally{submit.disabled=false;}
  };

  // These helpers also run inside the opaque-origin live frame.
  function reviewLabel(n){
    const title=n.getAttribute('aria-label')||n.getAttribute('placeholder')||n.getAttribute('alt');
    const heading=n.matches('html,body,main,section,article,form,div')&&n.querySelector('h1,h2,h3');
    const text=n.matches('input,textarea,select')?'':heading?.textContent||
      n.ownerSVGElement?.querySelector('title,text')?.textContent||n.innerText||n.textContent;
    return (title||text||n.localName).replace(/\s+/g,' ').trim().slice(0,160)||n.localName;
  }
  function locate(doc,x,y){
    let target=doc.elementFromPoint(x,y);
    if(!target)return null;
    target=target.closest('button,a,input,select,textarea,[role=button]')||target;
    const path=[];
    for(let n=target;n;n=n.parentElement){
      const id=n.id?'#'+CSS.escape(n.id):'';
      if(id && doc.querySelectorAll(id).length===1){path.unshift(id);break;}
      const tag=CSS.escape(n.localName);
      let index=1;
      for(let prev=n.previousElementSibling;prev;prev=prev.previousElementSibling)if(prev.localName===n.localName)index++;
      path.unshift(tag+':nth-of-type('+index+')');
    }
    return {selector:path.join(' > '),label:reviewLabel(target)};
  }
  function flash(doc,selector,label){
    let target=doc.querySelector(selector);
    // A structural selector can point to a different sibling after a revision.
    if(target && selector.endsWith(')') && selector.includes(':nth-of-type')){
      const match=n=>reviewLabel(n)===label||n.textContent.replace(/\s+/g,' ').trim().slice(0,160)===label;
      if(!match(target) || !target.getClientRects().length){
        const matches=Array.from(doc.getElementsByTagName(target.localName)).filter(n=>match(n) && n.getClientRects().length);
        target=matches.length===1?matches[0]:null;
      }
    }
    if(!target?.getClientRects().length)return false;
    target.scrollIntoView({block:'center',inline:'nearest',behavior:'instant'});
    target.animate([{outline:'4px solid #5b7df8',outlineOffset:'3px'},{outline:'4px solid #5b7df8',outlineOffset:'3px',offset:.8},{outline:'4px solid transparent',outlineOffset:'3px'}],{duration:2300});
    return true;
  }
  async function reveal(s,note){
    if(window.atlasHost){await window.atlasHost.syncBoard(true);s=records.get(note.screen_id);}
    if(!s){tell('Экран удалён с холста.');return;}
    focusCard(s.id);
    if(note.live && !s.live)runInline(s);
    // Focus may mount a virtualized frame on the next observer tick.
    const until=performance.now()+2400;
    while(!s.live && document.visibilityState==='visible' && (!s.frame?.contentDocument?.body || !s.frame.contentDocument.URL.startsWith('about:srcdoc')) && performance.now()<until)
      await new Promise(resolve=>setTimeout(resolve,30));
    const found=s.live?await queryLive(s.live,{atlasReview:'find',selector:note.selector,label:note.label}):
      s.frame?.contentDocument && flash(s.frame.contentDocument,note.selector,note.label);
    if(!found)tell('Элемент не найден в текущей версии экрана.',6500);
  }
  function liveListener(locate,flash){
    window.addEventListener('message',e=>{
      if(e.source!==parent)return;
      const msg=e.data;
      if(msg?.atlasReview!=='pick' && msg?.atlasReview!=='find')return;
      const anchor=msg.atlasReview==='pick'?locate(document,msg.x,msg.y):flash(document,msg.selector,msg.label);
      parent.postMessage({atlasReview:'anchor',nonce:msg.nonce,anchor},'*');
    });
  }
  function queryLive(frame,message){
    const nonce=crypto.randomUUID();
    return new Promise((ok,fail)=>{
      const finish=()=>{clearTimeout(timer);frame.removeEventListener('load',send);window.removeEventListener('message',receive);};
      const receive=e=>{
        if(e.source!==frame.contentWindow||e.data?.atlasReview!=='anchor'||e.data.nonce!==nonce)return;
        finish();ok(e.data.anchor);
      };
      const timer=setTimeout(()=>{finish();fail(Error('Кадр ещё загружается. Попробуйте снова.'));},2200);
      window.addEventListener('message',receive);
      const send=()=>frame.contentWindow?.postMessage({...message,nonce},'*');
      frame.addEventListener('load',send,{once:true});send();
    });
  }
  stage.addEventListener('click',async e=>{
    if(!discussionsEnabled||window.atlasPagePaused)return;
    if(!picking||!e.target.closest('.viewport'))return;
    e.stopImmediatePropagation();e.preventDefault();
    const s=records.get(e.target.closest('.card').dataset.id),frame=s.live||s.frame;
    if(!frame){focusCard(s.id);tell('Экран приближен. Нажмите на нужный элемент.');return;}
    const r=frame.getBoundingClientRect(),x=Math.max(0,Math.min(1,(e.clientX-r.left)/r.width)),y=Math.max(0,Math.min(1,(e.clientY-r.top)/r.height));
    const request=++serial, context=info(), html=data.files[s.file];
    try{
      const anchor=s.live?await queryLive(frame,{atlasReview:'pick',x:x*s.width,y:y*s.height}):locate(frame.contentDocument,x*s.width,y*s.height);
      if(!anchor || typeof anchor.selector!=='string' || typeof anchor.label!=='string')throw Error('Элемент не найден. Попробуйте ещё раз.');
      const hash=await crypto.subtle.digest('SHA-256',new TextEncoder().encode(html));
      if(request!==serial||context.id!==currentCatalogKey())return;
      const sha256=Array.from(new Uint8Array(hash),b=>b.toString(16).padStart(2,'0')).join('');
      let chat;
      if(discussion){
        const ids=selectionIds.includes(s.id)&&selectionIds.length<=32?selectionIds:[s.id];
        chat=await window.atlasHost.api('team',{action:'anchor',board:context.id,expected_sha256:sha256,
          anchor:{id:s.id,ids,selector:anchor.selector,label:anchor.label.slice(0,512)}});
        if(request!==serial||context.id!==currentCatalogKey())return;
        chat.point={x,y};
      }
      mode(false);selectCard(s.id,true,chat?.ids);
      if(chat)return await window.atlasCollab.openPin({anchor:chat});
      draft={...context,screen_id:s.id,screen_title:s.title,file:s.file,live:!!s.live,x,y,selector:anchor.selector,label:anchor.label,sha256};
      editor.querySelector('p').textContent=s.title+' · '+anchor.label;
      editor.querySelector('[role=alert]').textContent='';input.value='';editor.showModal();input.focus();
    }catch(err){report(err);}
  },true);
  let selectionQueue=Promise.resolve();
  function selection(){
    if(!toolsEnabled)return;
    const current=info();
    if(current.id && current.id===selected)
      selectionQueue=selectionQueue.catch(()=>{}).then(()=>api(current.id,{...current,action:'select_screen'})).catch(report);
  }
  window.atlasReview={markerLayer,discussions,refresh,bridgeLabel,selection,discussPoint,openList,cancelPick:()=>{if(picking)mode(false);},find:(frame,n)=>queryLive(frame,{atlasReview:'find',selector:n.selector,label:n.label}),liveScript:';(()=>{'+reviewLabel.toString()+';('+liveListener.toString()+')('+locate.toString()+','+flash.toString()+');})();'};
  let timer,activeFeatures;
  function reconcile(){
    const key=[window.atlasServices?.discussions,window.atlasServices?.tasks,window.atlasServices?.tools,window.atlasPagePaused].join(',');
    if(key===activeFeatures)return;
    activeFeatures=key;
    ++activeRequest;
    discussionsEnabled=window.atlasServices?.discussions!==false;
    toolsEnabled=window.atlasServices?.tools!==false;
    const visible=discussionsEnabled&&!window.atlasPagePaused;
    if(!visible){
      if(picking)mode(false);
      trigger.remove();stamp='';
      world.querySelectorAll('.review-pin').forEach(n=>n.remove());
    }else if(!trigger.isConnected)byId('add').before(trigger);
    legacy.hidden=!toolsEnabled;
    if(!toolsEnabled)button.hidden=byId('bridgeMenu').hidden=true;
    else bridgeLabel();
    clearInterval(timer);
    if(visible)timer=setInterval(()=>{if(panel.open&&!panel.querySelector('form')&&!document.hidden)refresh(true);},1500);
    if(!window.atlasPagePaused&&!panel.querySelector('form'))refresh();
  }
  addEventListener('atlas-services-changed',reconcile);
  addEventListener('atlas-page-paused',reconcile);
  window.addEventListener('focus',()=>{if(!panel.querySelector('form'))refresh(true);});
  document.addEventListener('visibilitychange',()=>{if(!document.hidden && !panel.querySelector('form'))refresh(true);});
  reconcile();
})();
