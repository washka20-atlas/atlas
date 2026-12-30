'use strict';

window.createAtlasLive=function(ui,{options,tool,editable,drawVotes,refreshBallots}){
  const {button,raw,current}=ui,{icon}=window.atlasScope,t=window.atlasLanguage.t;
  const layer=el('div','live-layer'),connector=svg('svg'),path=svg('path');
  connector.setAttribute('aria-hidden','true');connector.append(path);
  layer.append(connector);stage.append(layer);
  for(const name of ['pointerdown','click','wheel','gesturestart','gesturechange']){
    layer.addEventListener(name,e=>e.stopPropagation());
  }
  let state,card,canvas=false,paintID,opening=0;
  const tools=stage.querySelector('.controls'),selection=byId('selectionTools');
  const narrowWidth=710;
  const thread=()=>card?.id||'';
  const api=(action,body={})=>ui.call(action,{board:current(),...body});
  const activity=window.createCanvasActivity(ui,{layer,options,tool,open,thread,previewChange,followChange:()=>card&&jobs(card)});
  const resize=new ResizeObserver(entries=>{
    if(card&&entries.some(e=>e.target===stage))card.fitInput?.();
    if(card&&entries.some(e=>e.target===card.feed)){
      const feed=card.feed;
      card.width=feed.clientWidth;card.height=feed.clientHeight;
      if(card.follow)feed.scrollTop=feed.scrollHeight;
    }
    layout();
  });
  const moves=new MutationObserver(layout);
  const action=(title,fn)=>button(title,fn,'live-action');
  function marker(c){
    const s=records.get(c.anchor.id);
    if(!s?.area?.isConnected)return null;
    const markers=window.atlasReview.markerLayer(s);
    if(c.marker){
      if(c.marker.parentNode!==markers)markers.append(c.marker);
      return c.marker;
    }
    return markers.querySelector(c.note?'.review-pin[data-note="'+CSS.escape(c.note.id)+'"]':'.ws-point[data-id="'+CSS.escape(c.id)+'"]');
  }
  function position(c,r,y){
    const narrow=r.width<narrowWidth;
    const side=c.panel.classList.contains('flipped');
    const label=narrow?side?'Перенести ветку вниз':'Перенести ветку вверх':side?'Перенести ветку вправо':'Перенести ветку влево';
    if(c.flip.title!==t(label)){
      c.flip.title=label;c.flip.setAttribute('aria-label',label);
    }
    const bar=selection.hidden?tools:selection;
    const bottom=Math.ceil(r.bottom-bar.getBoundingClientRect().top)+9;
    const edge=stage.querySelector('.board-edge:not([hidden])')?.getBoundingClientRect();
    const inset=edge&&edge.left<c.panel.getBoundingClientRect().right?Math.ceil(edge.bottom-r.top)+9:9;
    c.panel.style.setProperty('--live-bottom',bottom+'px');
    c.panel.style.setProperty('--live-inset',inset+'px');
    const height=c.panel.offsetHeight;
    const center=y??(r.height-bottom)/2+r.top;
    const top=Math.max(inset,Math.min(center-r.top-height/2,r.height-height-bottom));
    c.panel.style.setProperty('--live-top',Math.round(top)+'px');
  }
  function layout(){
    if(!card||paintID||!canvas||document.hidden||window.atlasPagePaused||!window.atlasScope.services.discussions)return;
    paintID=requestAnimationFrame(()=>{
      paintID=0;
      if(!card)return;
      const a=card.anchor,s=records.get(a.id),r=stage.getBoundingClientRect();
      path.removeAttribute('d');
      const anchored=a.point&&s?.page===activePage&&s.area?.isConnected&&!card.screens.length&&!activity.hasPreview()&&!card.historical;
      if(!anchored){card.locate.hidden=true;position(card,r);return;}
      const box=s.area.getBoundingClientRect();
      const rect=marker(card)?.getBoundingClientRect();
      const x=rect?.width?rect.left+rect.width/2:box.left+a.point.x*box.width;
      const y=rect?.height?rect.top+rect.height/2:box.top+a.point.y*box.height;
      position(card,r,y);
      const p=card.panel.getBoundingClientRect();
      const outside=x<r.left||x>r.right||y<r.top||y>r.bottom;
      const covered=x>=p.left&&x<=p.right&&y>=p.top&&y<=p.bottom;
      card.locate.hidden=!outside&&!covered;
      if(cameraFlight)layout();
      if(outside||covered||r.width<narrowWidth||card.closed&&!rect?.width)return;
      const beside=x<p.left||x>p.right;
      const startX=beside&&rect?.width?(x<p.left?rect.right:rect.left):x;
      const endX=beside?(x<p.left?p.left:p.right):Math.min(p.right-24,Math.max(p.left+24,x));
      const endY=beside?Math.max(p.top+26,Math.min(p.bottom-24,y)):(y<p.top?p.top:p.bottom);
      const mid=(endX+startX)/2-r.left;
      path.setAttribute('d',['M',startX-r.left,y-r.top,'C',mid,y-r.top,mid,endY-r.top,endX-r.left,endY-r.top].join(' '));
    });
  }
  function previewChange(active){
    layer.classList.toggle('has-preview',activity.hasPreview());
    if(active&&card&&!card.moved)makeRoom();
    if(!activity.hasPreview()){
      if(card&&!card.screens.length&&restoreCamera(card))makeRoom();
      const release=()=>{if(!activity.hasPreview())window.atlasCanvas.previewTarget('');};
      if(cameraFlight)cameraFlight.finished.then(release,release);
      else release();
    }
    layout();
  }
  function canvasWidth(){
    const total=stage.clientWidth;
    if(!card||!canvas||playerId||total<narrowWidth)return total;
    const reserve=card.panel.offsetWidth+44+(activity.hasPreview()?layer.querySelector('.live-preview').offsetWidth+20:0);
    return total-reserve>=230?total-reserve:total;
  }
  function makeRoom(pair){
    if(!card||!canvas||playerId||stage.clientWidth<narrowWidth)return;
    const items=(pair||[card.anchor.id]).map(id=>records.get(id)).filter(s=>s&&s.page===activePage);
    if(!items.length)return;
    const space=canvasWidth();
    if(space===stage.clientWidth)return;
    const offset=!activity.hasPreview()&&card.panel.classList.contains('flipped')?stage.clientWidth-space:0;
    const left=Math.min(...items.map(s=>s.x)),right=Math.max(...items.map(s=>s.x+s.w));
    const top=Math.min(...items.map(s=>s.y)),bottom=Math.max(...items.map(s=>s.y+s.h));
    if(!pair&&!activity.hasPreview()&&left*camera.k+camera.x>=offset+16&&right*camera.k+camera.x<offset+space&&top*camera.k+camera.y>=6&&bottom*camera.k+camera.y<stage.clientHeight-64)return;
    const draft=activity.hasPreview()?layer.querySelector('.live-render'):null;
    const match=draft&&items.length===1?Math.min(draft.clientWidth/items[0].w,draft.clientHeight/(items[0].h-HEAD)):1.6;
    const k=Math.max(.00005,Math.min(1.6,match,(space-30)/(right-left),(stage.clientHeight-98)/(bottom-top)));
    if(draft)window.atlasCanvas.previewTarget(items[0].id);
    if(!card.framed)card.view={...camera};
    camera={k,x:offset+(space-(right-left)*k)/2-left*k,y:(stage.clientHeight-58-(bottom-top)*k)/2-top*k};
    card.framed={...camera,page:activePage};
    paint(true);layout();
  }
  function restoreCamera(c){
    const view=c.framed;
    if(!view||c.moved||view.page!==activePage||view.k!==camera.k||view.x!==camera.x||view.y!==camera.y)return false;
    camera=c.view;c.framed=null;paint(canvas);return true;
  }
  function takeControl(){
    if(!card)return;
    card.moved=true;window.atlasCanvas.previewTarget('');
  }
  for(const event of ['pointerdown','wheel','gesturestart']){
    stage.addEventListener(event,e=>{if(!layer.contains(e.target))takeControl();},{passive:true});
  }
  addEventListener('atlas-selection',()=>{
    if(card&&activeId&&activeId!==card.anchor.id&&activity.hasPreview())takeControl();
  });
  function close(focus=false){
    opening++;
    if(!card)return;
    const old=card;
    const mark=old.id&&marker(old);
    if(mark)mark.setAttribute('aria-expanded','false');
    old.picker?.destroy();
    clearPair();old.panel.remove();old.marker?.remove();
    moves.disconnect();resize.disconnect();path.removeAttribute('d');
    layer.classList.remove('has-thread');
    card=null;
    restoreCamera(old);
    activity.reset();activity.sync();
    if(focus){
      const origin=mark||old.origin;
      (origin?.getClientRects().length&&origin!==document.body?origin:byId('discussionPin')).focus({preventScroll:true});
    }
  }
  function mode(value){
    canvas=value;
    if(!canvas)close();
    activity.mode(value);
  }
  function composer(c){
    const form=el('form','live-composer'),body=el('div','live-compose');
    const input=el('textarea'),controls=el('div','live-actions');
    const error=el('small','live-error');
    error.setAttribute('role','alert');error.hidden=true;
    input.rows=1;input.maxLength=16000;
    input.setAttribute('aria-label','Комментарий');
    const mention=button('@',()=>c.picker.open(),'live-mention');
    mention.setAttribute('aria-label','Упомянуть участника');
    const ask=action('Спросить ИИ',()=>askNow());
    ask.prepend(icon('sparkles'));
    const placement=el('select','live-placement');
    placement.setAttribute('aria-label','Действие помощника');
    for(const [key,name] of [['beside','Вариант рядом'],['inplace','Изменить на месте'],['reply','Только ответ']]){
      if(key!=='inplace'||current()!=='board:atlas-desktop-workspace'){
        const option=new Option(name,key);
        option.disabled=key==='inplace'&&!state.inplace;
        placement.add(option);
      }
    }
    const send=el('button','live-submit');send.type='submit';
    const label=el('span'),arrow=toolIcon('arrow-left');
    send.append(label,arrow);
    const advice=el('small','live-info','Сохраним версию для отката перед правкой.');
    advice.hidden=true;
    placement.onchange=()=>{advice.hidden=placement.hidden||placement.value!=='inplace';};
    controls.append(mention,ask,placement,send);
    body.append(input,controls);
    form.append(body,advice,error);c.panel.append(form);
    c.picker=ui.bindMentions(input);c.form=form;c.input=input;c.placement=placement;
    const direct=window.createAtlasMentionActions(ui,input,c.picker,{
      source:()=>card===c&&!c.sending&&!c.resolving&&!c.closed&&editable()&&{
        anchor:c.anchor,thread:c.id,root:!c.id&&!c.note,note:!c.id?c.note?.id:undefined
      },
      more:()=>askNow(null,'reply'),settled:()=>{if(card===c)refresh();},
      async sent(result,original){await submitted(result,original);await ui.updateBoard();}
    });
    c.helper=direct;
    body.append(direct.node);
    const draftKey=()=>'atlas-pin-draft:'+JSON.stringify([current(),c.id||c.note?.id||[c.anchor.id,c.anchor.selector,c.anchor.version]]);
    let key=draftKey();
    c.bind=id=>{
      if(!id||c.id===id)return;
      c.id=id;
      try{sessionStorage.removeItem(key);}catch{}
      key=draftKey();refresh();
    };
    try{input.value=sessionStorage.getItem(key)||'';}catch{}
    c.fitInput=()=>{
      input.style.height='auto';
      input.style.height=input.scrollHeight+'px';
      if(controls.hidden&&document.activeElement===input)c.panel.scrollTop=c.panel.scrollHeight;
    };
    function refresh(){
      const pick=c.picker.read();
      const helper=window.atlasScope.services.ask&&!!(pick.targets.length||pick.ambiguous);
      controls.hidden=direct.refresh();
      c.fitInput();
      mention.hidden=!window.atlasScope.services.ask&&!(window.atlasScope.services.team&&state.room?.peer);
      input.placeholder=c.id||c.note?'Ответить в ветке…':'Написать комментарий…';
      const title=helper?(pick.targets.length>1?'Запустить двоих':'Проверить запрос'):c.id||c.note?'Ответить':'Оставить комментарий';
      send.setAttribute('aria-label',title);send.title=title;
      label.textContent=title;ask.hidden=helper||!window.atlasScope.services.ask;
      label.hidden=placement.hidden=!helper||controls.hidden;arrow.toggleAttribute('hidden',helper);
      placement.onchange();
      send.disabled=!!c.sending||!input.value.trim();
      error.hidden=true;
      try{
        if(input.value)sessionStorage.setItem(key,input.value);
        else sessionStorage.removeItem(key);
      }catch{error.textContent='Черновик доступен до закрытия окна.';error.hidden=false;}
    }
    input.oninput=c.refresh=refresh;
    input.onkeydown=e=>{
      if(!e.defaultPrevented&&e.key==='Enter'&&!e.shiftKey&&!e.isComposing){
        e.preventDefault();form.requestSubmit();
      }
    };
    async function submitted(result,original){
      if(card!==c){
        try{if(sessionStorage.getItem(key)===original)sessionStorage.removeItem(key);}catch{}
        return;
      }
      if(original===input.value)input.value='';
      c.bind(result.thread||c.id||result.id);
      refresh();
      c.marker?.remove();c.marker=null;
      await read(c);
      if(card===c){activity.sync();input.focus({preventScroll:true});}
    }
    function askNow(model,action=placement.value){
      if(card!==c||c.sending||direct.busy()||c.resolving||c.closed||!editable())return;
      const pick=c.picker.read(),original=input.value;
      const targets=model?[model]:pick.targets;
      const text=pick.text||(!original.trim()?(c.note?.text||c.first?.text||''):'');
      return ui.ask({...pick,targets,model:targets.length===1?targets[0]:undefined,text,
        anchor:c.anchor,thread:c.id,placement:action,root:!c.id&&!c.note,
        note:!c.id?c.note?.id:undefined,onSent:result=>submitted(result,original)});
    }
    c.ask=askNow;
    form.onsubmit=async e=>{
      e.preventDefault();
      const original=input.value;
      if(c.sending||direct.busy()||c.resolving||c.closed||!original.trim()||!editable())return;
      if(!direct.node.hidden)return direct.focus();
      const pick=c.picker.read();
      if(pick.targets.length||pick.ambiguous)return askNow();
      c.sending=true;send.disabled=true;
      try{
        const result=await api('message',{text:original,thread:c.id,anchor:c.anchor,note:!c.id?c.note?.id:undefined});
        await submitted(result,original);
        await ui.updateBoard();
      }catch(err){error.textContent=err.message;error.hidden=false;}
      finally{c.sending=false;send.disabled=!input.value.trim();}
    };
    refresh();
  }
  function message(item){
    if(item.resolution)return el('small','live-status',item.resolution==='closed'?'Обсуждение завершено':'Обсуждение возобновлено');
    const bot=['answer','proposal','summary','agree','consensus'].includes(item.kind);
    const mine=item.actor===state.actor;
    const author=mine?state.profile.name:item.name;
    const name=bot?(item.label||t('Атлас')):author&&author!=='Этот Mac'?author:t(mine?'Вы':'Коллега');
    const row=el('article','live-message'),body=el('div'),line=el('div','live-byline');
    row.dataset.event=item.id;
    const kind=bot?activity.color(item.model):mine?'me':'peer';
    const person=raw(name,'strong',kind);person.title=name;
    line.append(person);
    if(bot)line.append(el('small','live-ai','ИИ'));
    else if(mine&&name!==t('Вы'))line.append(el('small','','вы'));
    line.append(window.atlasLanguage.date(item.at,'clock'));body.append(line);
    if(window.atlasScope.services.tasks&&item.kind==='ask'&&!item.isRoot){
      const task=action('Открыть задачу',()=>ui.openRequest(current(),item.id));
      line.append(task);
    }
    if(item.kind==='consensus')body.append(el('strong','live-success','Обе модели согласны'));
    if(item.kind==='proposal'){
      body.append(el('p','',item.conflicted?'Совпали изменения. Сравните сохранённые версии.':
        item.placement==='inplace'?'Экран обновлён':'Вариант готов'));
      if(item.anchor?.ids?.length===2&&card.replies.some(r=>r.id!==item.id&&r.kind==='proposal'&&r.request===item.request)){
        line.append(action('Сравнить',()=>outcome(card,item)));
      }
    }
    else if(item.text){
      const p=raw('','p');
      let offset=0;
      if(!bot&&item.text.includes('@'))card.picker.read(item.text,(start,end,row)=>{
        const kind=row.peer?'peer':row.pair?'both':activity.color(row.id);
        p.append(item.text.slice(offset,start),raw(item.text.slice(start,end),'span','live-tag '+kind));
        offset=end;
      });
      p.append(item.text.slice(offset));body.append(p);
    }
    row.append(activity.badge(mine&&!bot?state.profile.name:name,kind),body);
    return row;
  }
  function clearPair(){
    for(const node of world.querySelectorAll('[data-live-pair]')){
      delete node.dataset.livePair;node.classList.remove('live-approved');
      node.querySelector('.live-letter')?.remove();
    }
  }
  function showPair(c,table){
    let approved='';
    for(const [i,s] of c.screens.entries()){
      const node=records.get(s.id)?.card,r=table.get(s.id);
      if(!node||!r)continue;
      const letter=i?'B':'A';
      const accepted=r.accepted&&(!s.version||s.version===r.version);
      if(accepted)approved=letter;
      node.dataset.livePair=letter;
      node.classList.toggle('live-approved',!!accepted);
      const old=node.querySelector('.live-letter');
      const badge=old||el('span','live-letter');
      badge.textContent=letter+(accepted?' · '+t('Основной'):'');
      if(!old)node.querySelector('.variant-label').after(badge);
    }
    if(!approved){c.expanded='';return;}
    if(c.expanded===approved)return;
    const label=state.rules.accept==='both'?'Принято вдвоём ·':'Утверждено ·';
    const result=el('strong','live-success',t(label)+' '+approved);
    result.prepend(icon('check-check'));
    const controls=[result];
    if(editable()&&!(state.rules.accept==='owner'&&state.room?.role==='editor')){
      controls.push(action('Изменить голос',()=>{
        c.expanded=approved;
        drawVotes(c.vote,c.screens,table);
        c.vote.querySelector('.ws-choice:not(:disabled)')?.focus();
      }));
    }
    c.vote.replaceChildren(...controls);
  }
  function outcome(c,proposal){
    if(proposal?.id===c.proposal?.id)return;
    clearPair();c.expanded='';c.proposal=proposal;
    c.choice.replaceChildren();c.vote.replaceChildren();c.screens=[];c.undo=null;
    c.choice.hidden=c.vote.hidden=true;
    if(!proposal)return;
    const a=proposal.anchor,ids=a.ids;
    if(proposal.placement==='inplace'){
      c.choice.append(ui.inplaceActions(proposal));
      c.undo=c.choice.querySelector('.live-restore');
    }else{
      const view=action('Сравнить варианты',()=>{
        if(!window.atlasCanvas.compare(...ids))tell('Один из вариантов больше недоступен.');
      });
      view.prepend(icon('git-compare-arrows'));c.choice.append(view);
      c.screens=ids.map(id=>({id,title:records.get(id)?.title||id,version:id===a.id?a.version:c.first.anchor.version}));
      if(!c.moved)makeRoom(ids);
    }
    c.choice.hidden=false;
    refreshBallots(true);
  }
  function actions(c){
    const canEdit=editable();
    c.toggle.hidden=(!c.id&&!c.note)||!canEdit||c.closed;
    c.jump.hidden=!c.id;
    c.form.hidden=!canEdit||c.closed;
    if(c.form.hidden)c.picker.close();
    c.reopen.hidden=!canEdit||!c.closed;
    const n=c.closed?'✓':String(c.note?c.index:state.pins.findIndex(p=>p.id===c.id)+1||c.index);
    if(n!==c.number.textContent)c.number.textContent=n;
  }
  function render(c,earlier=false){
    const list=c.feed,old=list.scrollHeight,scroll=list.scrollTop;
    const change=!!c.closed!==c.panel.classList.contains('closed')&&c.panel.contains(document.activeElement);
    const nodes=[];
    if(c.more)nodes.push(action('Показать предыдущие',()=>read(c,true)));
    if(c.first)nodes.push(message(c.first));
    for(const reply of c.replies){
      if(!reply.isRoot&&!reply.reviewOf)nodes.push(message(reply));
    }
    list.replaceChildren(...nodes);list.hidden=!nodes.length;
    c.panel.classList.toggle('closed',!!c.closed);
    actions(c);
    const proposal=c.replies.findLast(r=>r.kind==='proposal'&&r.anchor?.id&&(r.placement==='inplace'||r.anchor.ids?.length===2));
    outcome(c,proposal);
    jobs(c);layout();
    if(earlier){c.follow=false;list.scrollTop=scroll+list.scrollHeight-old;list.focus({preventScroll:true});}
    else list.scrollTop=c.follow?list.scrollHeight:scroll;
    if(change)focus(c);
  }
  function jobs(c){
    const running=c.id?state.jobs.filter(j=>j.thread===c.id&&!j.finished):[];
    const key=JSON.stringify([running,activity.following()]);
    if(key===c.jobsKey)return;
    c.jobsKey=key;activity.list(c.jobs,running);
    c.toggle.disabled=!!running.length;
    c.panel.classList.toggle('working',!!running.length);
  }
  async function read(c,earlier=false,loaded=null){
    const seq=++c.seq;
    const result=loaded||await api('thread',{id:c.id,before:earlier?c.replies[0]?.seq:undefined});
    if(c!==card||seq!==c.seq)return;
    c.first=result.root;
    c.closed=result.closed;
    if(earlier){c.replies.unshift(...result.replies);c.more=result.more;}
    else if(c.replies.length&&c.replies[0].seq<result.replies[0]?.seq){
      const first=result.replies[0].seq;
      c.replies=c.replies.filter(r=>r.seq<first).concat(result.replies);
    }else{c.replies=result.replies;c.more=result.more;}
    c.last=state.feed.at(-1)?.seq||0;
    render(c,earlier);
    const seen=c.replies.at(-1)?.seq||c.first.seq;
    if(!document.hidden&&seen>c.seen){
      c.seen=seen;api('read',{thread:c.id,seq:seen}).catch(report);
    }
  }
  async function toggle(c){
    if(c!==card||!editable()||c.sending||c.helper.busy()||c.resolving)return;
    const board=current(),resolution=c.closed?'open':'closed';
    c.resolving=true;
    try{
      if(!c.id&&c.note){
        const result=await api('message',{note:c.note.id,anchor:c.anchor});
        if(c!==card||board!==current()||!editable())return;
        c.bind(result.thread);
      }
      await api('thread',{id:c.id,resolution});
      if(c!==card||board!==current())return;
      await read(c);
      if(c!==card||board!==current())return;
      focus(c);
      await ui.updateBoard();
    }finally{c.resolving=false;}
  }
  function focus(c,model){
    if(!c.form.hidden&&model)return c.ask(model);
    const control=c.form.hidden?(c.reopen.hidden?c.dismiss:c.reopen):c.input;
    control.focus({preventScroll:true});
  }
  function header(c){
    const {panel,anchor,note}=c;
    const head=el('div','live-head'),line=el('div','live-actions');
    c.number=el('span','live-number');
    c.toggle=tool('check','Завершить обсуждение',()=>toggle(c));
    c.toggle.classList.add('live-resolve');
    c.toggle.append(el('span','','Завершить'));
    c.jump=tool('messages-square','Открыть в диалогах',()=>ui.navigate(current(),'chat',c.id,null,c.id));
    c.dismiss=tool('x','Закрыть окно',()=>close(true));
    c.flip=button('',()=>{panel.classList.toggle('flipped');layout();},'ws-tool live-flip');
    c.flip.append(toolIcon('arrow-left'));
    function locate(){
      c.moved=false;
      if(!focusCard(anchor.id)||c!==card)return;
      if(stage.clientWidth>=narrowWidth||!anchor.point||c.historical)return makeRoom();
      const above=anchor.point.y>.5,s=records.get(anchor.id);
      panel.classList.toggle('flipped',above);
      const r=stage.getBoundingClientRect(),p=panel.getBoundingClientRect();
      const y=above?(p.bottom+tools.getBoundingClientRect().top)/2:(p.top+r.top)/2;
      camera.y=y-r.top-(s.y+HEAD+anchor.point.y*(s.h-HEAD))*camera.k;
      paint(true);layout();
    }
    const target=button('',locate,'live-target');
    const caption=anchor.label||anchor.title||anchor.id;
    target.title=caption;target.append(raw(caption));
    c.locate=action('Показать место на холсте',locate);
    c.locate.hidden=true;c.locate.prepend(icon('map-pin'));
    line.append(c.number,target,c.jump,c.flip,c.toggle,c.dismiss);
    c.old=el('small','live-past','Обсуждение прошлой версии');c.old.hidden=true;
    head.append(line,c.locate,c.old);
    if(note)head.append(action('Исходное замечание',()=>window.atlasReview.openList()));
    return head;
  }
  async function open({id='',anchor,note,number,model}){
    if(!canvas||!state||!window.atlasScope.available(state.room||state))return;
    const turn=++opening,board=current();
    if(note)id=state.noteThreads?.[note.id]||'';
    if(id&&id===thread())return focus(card,model);
    const result=id?await api('thread',{id}):null;
    if(result)anchor=result.root.anchor;
    else if(note){
      anchor=await api('anchor',{anchor:{id:note.screen_id,label:note.label,selector:note.selector},expected_sha256:note.sha256});
      anchor.point={x:note.x,y:note.y};
    }
    if(!canvas||turn!==opening||board!==current()||!anchor?.id)return;
    close();
    if(ui.drawer())ui.showPanel('');
    const panel=el('section','live-thread');
    panel.setAttribute('aria-label','Обсуждение на холсте');
    const c=card={id,note,index:number||state.pins.length+1,anchor,panel,seq:0,seen:0,origin:document.activeElement,replies:[],screens:[]};
    c.feed=el('div','live-feed');c.feed.setAttribute('role','log');c.feed.tabIndex=0;c.follow=true;
    c.feed.onscroll=()=>{
      const feed=c.feed;
      if(feed.clientWidth===c.width&&feed.clientHeight===c.height)c.follow=feed.scrollHeight-feed.scrollTop-feed.clientHeight<32;
    };
    c.jobs=el('div','live-jobs');c.jobs.hidden=true;
    c.choice=el('div','live-actions live-choice');c.choice.hidden=true;
    c.vote=el('div','ws-vote');c.vote.hidden=true;
    c.reopen=action('Возобновить обсуждение',()=>toggle(c));
    const results=el('div','live-results');
    results.append(c.jobs,c.choice,c.vote);
    layer.classList.add('has-thread');
    panel.append(header(c),c.feed,results,c.reopen);layer.append(panel);
    if(!id&&!note&&anchor.point){
      c.marker=el('span','ws-point live-pending',String(c.index));
      c.marker.style.left=anchor.point.x*100+'%';c.marker.style.top=anchor.point.y*100+'%';
      marker(c);
    }
    composer(c);
    if(result)await read(c,false,result);
    else{
      if(note)c.first={...note,kind:'message',name:t('Комментарий'),at:Date.parse(note.created_at),anchor};
      render(c);
    }
    if(c!==card)return;
    activity.sync();refreshBallots(true);
    moves.observe(world,{attributes:true,attributeFilter:['style']});
    for(const node of [stage,panel,c.feed,tools,selection])resize.observe(node);
    makeRoom(c.screens.length?c.screens.map(s=>s.id):null);
    focus(c,model);
    layout();
    if(!motionPreference.matches)panel.animate([{opacity:.25},{opacity:1}],{duration:145,easing:'ease-out'});
  }
  function update(next){
    const changed=state?.board!==next.board;
    const modelsChanged=JSON.stringify(state?.models)!==JSON.stringify(next?.models);
    state=next;
    if(changed||!window.atlasScope.available(state.room||state))close();
    activity.update(state);
    const c=card;
    if(!c||!canvas)return;
    if(modelsChanged)c.refresh();
    jobs(c);
    const inplace=c.placement.querySelector('[value=inplace]');
    if(inplace)inplace.disabled=!state.inplace;
    if(!c.id&&c.note)c.bind(state.noteThreads?.[c.note.id]);
    const latest=state.feed.at(-1)?.seq||0;
    if(c.id&&c.last!==latest){
      const last=c.last||0;c.last=latest;
      if(!c.first||last<state.feed[0]?.seq||state.feed.some(e=>e.seq>last&&(e.id===c.id||e.thread===c.id)))read(c).catch(report);
    }
    actions(c);
    layout();
  }
  function ballots(table){
    activity.ballots(table);
    const c=card;
    if(!c)return;
    c.historical=table.get(c.anchor.id)?.version!==c.anchor.version;
    c.old.hidden=!c.historical;
    layout();
    if(window.atlasScope.services.tasks&&c.screens.length){drawVotes(c.vote,c.screens,table);showPair(c,table);}
    if(c.undo){
      const a=c.proposal.anchor;
      c.undo.disabled=!editable()||table.get(a.id)?.version!==a.version;
    }
  }
  document.addEventListener('keydown',e=>{
    if(layer.hidden||!card||e.key!=='Escape'||e.defaultPrevented||document.querySelector('dialog[open],.at-suggestions'))return;
    e.preventDefault();close(true);
  },true);
  addEventListener('atlas-language',()=>{
    if(!card)return;
    card.jobsKey='';card.refresh();render(card);refreshBallots(true);
  });
  addEventListener('pagehide',()=>close());
  document.addEventListener('visibilitychange',layout);
  function suspend(value,isCanvas){
    const wasHidden=layer.hidden;
    layer.hidden=value;
    canvas=isCanvas&&!value;
    if(value){
      ++opening;card?.picker?.close();
      if(paintID)cancelAnimationFrame(paintID);
      paintID=0;
    }else{
      if(wasHidden)activity.mode(canvas);
      if(card){
        card.picker?.close();card.refresh();
        if(!window.atlasScope.services.tasks)card.vote.hidden=true;
        layout();
      }
    }
    if(wasHidden!==value)activity.suspend(value);
  }
  return {suspend,open,close,thread,mode,update,ballots,canvasWidth,screenIds:()=>[...activity.screenIds(),...(card?[card.anchor.id,...card.screens.map(s=>s.id)]:[])]};
};
