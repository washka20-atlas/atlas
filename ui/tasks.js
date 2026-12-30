'use strict';

/** @param {HTMLElement} container @param {object} ui @returns {object} */
window.createAtlasTasks=function(container,ui){
  const {button,raw,call,current,icon}=ui;
  const nav=window.atlasScope,global=!current();
  let scope='',restoreScroll,selectionLost=false;
  const inScope=job=>!scope||job.board===scope;
  const title=el('div','aq-heading'),filters=el('div','aq-filters'),table=el('div','aq-table');
  const body=el('div','aq-body'),details=el('div','aq-details');
  const action=(text,fn)=>button(text,fn,'aq-action');
  const quiet=text=>el('span','aq-quiet',text);
  const stack=(...nodes)=>{const box=el('div','aq-stack');box.append(...nodes);return box;};
  const line=(...nodes)=>{const box=el('div','aq-line');box.append(...nodes);return box;};
  const active=item=>item.jobs.some(j=>!j.finished);
  const permission=item=>item.jobs.some(j=>j.state==='permission'&&!j.remote);
  const decisionLabels={open:'Нужно решение',turn:'Ваш ход',waiting:'Ждём коллегу',split:'Голоса разделились',
    accepted:'Решено',accepted_a:'Принят A',accepted_b:'Принят B',unavailable:'Статус недоступен'};
  const decisions=new Map();
  const resolved=item=>decisions.get(item.key)?.startsWith('accepted');
  const failedOnly=item=>item.jobs.every(j=>j.state==='failed');
  const undecided=item=>['open','turn','waiting','split'].includes(decisions.get(item.key))&&
    !(failedOnly(item)&&decisions.get(item.key)==='open');
  const groups=[['Все',()=>true],['В работе',active],['Нет решения',undecided],['Решено',resolved],
    ['Нужно разрешение',permission],['Завершены',item=>!active(item)]];
  const phaseNames={initial:'Ответ',draft:'Черновик',check:'Проверка'};
  const modeNames={single:'Один помощник',both:'Два мнения',consensus:'Общий ответ'};
  const costs={single:1,both:2,consensus:5};
  const filterButtons=[];
  let state,box,visible=false,index=0,selection='',items=[],generation=0,renderKey='',detailKey='';
  const names=new Map();
  const projectName=b=>names.get(b)||(b===current()?displayBoardName():b);
  function projectLabel(board){
    const value=projectName(board),entry=box?.projects.find(p=>p.board===board);
    if(!entry||!global&&!entry.role&&![...names].some(([id,title])=>id!==board&&title===value))return value;
    return nav.label({...entry,title:value});
  }
  const here=job=>current()===job.board;
  const editable=room=>!room||['owner','editor'].includes(room.role)&&['active','inviting','invited'].includes(room.state);
  const clock=t=>window.atlasLanguage.date(t,'time');
  const keyOf=nav.questionKey;
  const openJob=job=>here(job)?ui.job(job.id):ui.navigate(job.board,'jobs',job.id);

  function projectMark(board){
    const value=Array.from(board).reduce((sum,ch)=>sum+ch.charCodeAt(0),0)%3;
    const mark=el('span','aq-mark aq-tone-'+value);
    const shared=box?.rooms?.some(room=>room.board===board);
    mark.append(icon(shared?'users':board.startsWith('disk:')?'folder-open':'panel-top'));
    return mark;
  }

  function build(){
    const history=action('История',historyDialog);
    history.prepend(icon('history'));
    const launch=button('Выбрать проекты для разбора',batch,'aq-primary');
    launch.prepend(icon('plus'));
    if(!global){
      const identity=raw('','small','aq-scope');
      title.append(stack(el('h1','','Задачи проекта'),identity));
    }
    const controls=line();
    controls.classList.add('aq-options');
    launch.dataset.batch='';
    if(global)controls.append(history,launch);
    else {
      const ask=button('Задать вопрос',()=>ui.ask({text:'',anchor:null}),'aq-primary');
      ask.dataset.single='';
      const more=el('details','aq-more'),summary=el('summary','','Ещё'),list=el('div','aq-extra');
      launch.className='aq-action';
      list.append(history,launch);more.append(summary,list);
      more.addEventListener('keydown',e=>{
        if(e.key==='Escape'&&more.open){e.preventDefault();e.stopPropagation();more.open=false;summary.focus();}
      });
      more.addEventListener('click',e=>{if(e.target.closest('button'))more.open=false;});
      document.addEventListener('pointerdown',e=>{if(more.open&&!more.contains(e.target))more.open=false;});
      controls.append(action('Все проекты',()=>nav.section('work')),ask,more);
    }
    title.append(controls);
    filters.setAttribute('role','group');filters.setAttribute('aria-label','Фильтр заданий');
    for(const [number,[label]] of groups.entries()){
      const filter=button(label,()=>{
        index=number;selectionLost=false;renderKey='';render(true);table.scrollTop=0;nav.checkpoint();
      });
      const count=el('small');count.setAttribute('aria-hidden','true');
      filter.append(count);filters.append(filter);filterButtons.push(filter);
    }
    const header=el('div','aq-columns aq-head');
    for(const label of ['Вопрос','Помощники','Ход работы','Решение команды'])header.append(el('span','',label));
    header.setAttribute('aria-hidden','true');
    body.setAttribute('role','group');body.setAttribute('aria-label','Запросы по проектам');
    table.append(header,body);container.append(title,filters,table,details);
    container.setAttribute('aria-label','Задачи команды');
    window.addEventListener('storage',e=>{
      if(e.key==='atlas-home-prefs'){detailKey='';render();}
    });
  }

  function collect(){
    names.clear();
    for(const p of box?.projects||[])names.set(p.board,p.title);
    const jobs=new Map(),requests=new Map();
    const denied=new Set(box?.projects?.filter(p=>!nav.available(p)).map(p=>p.board));
    for(const job of box?.jobs||[]){
      if(job.project&&!names.has(job.board))names.set(job.board,job.project);
      if(inScope(job)&&!denied.has(job.board))jobs.set(job.board+'/'+job.id,{...job});
    }
    // A project may have more jobs than the global dashboard shows.
    if(state&&state.board===current()&&!denied.has(state.board)&&!['revoked','denied'].includes(state.room?.state))for(const j of state.jobs){
      jobs.set(j.board+'/'+j.id,{...j,remote:j.executor!==state.actor});
    }
    for(const j of jobs.values()){
      const key=keyOf(j);
      if(!requests.has(key))requests.set(key,{key,board:j.board,request:j.reviewOf||j.request,jobs:[],updated:0});
      const item=requests.get(key);
      item.jobs.push(j);item.updated=Math.max(item.updated,j.updated);
    }
    const stages={initial:0,draft:1,check:2};
    const asks=new Map(state?.feed.filter(event=>event.kind==='ask').map(e=>[e.id,e]));
    for(const item of requests.values()){
      item.jobs.sort((a,b)=>b.updated-a.updated||stages[b.phase]-stages[a.phase]);
      const models=new Map();
      for(const j of item.jobs)if(!models.has(j.model))models.set(j.model,j);
      const origin=here(item)?asks.get(item.request):null;
      item.thread=origin?.thread||item.jobs[0].thread||'';
      const order=item.jobs.some(j=>j.reviewOf)?item.jobs.slice().sort((a,b)=>Number(!!a.reviewOf)-Number(!!b.reviewOf)).map(j=>j.model):
        (origin?.targets||state?.models||[]).map(model=>model.id);
      item.targets=[...models.values()].sort((a,b)=>order.indexOf(a.model)-order.indexOf(b.model)||a.model.localeCompare(b.model));
      for(const j of item.jobs){
        const sameName=item.targets.some(other=>other.model!==j.model&&other.label===j.label&&other.remote===j.remote);
        const currentModel=state?.models?.find(m=>m.id===j.model&&m.name===j.label);
        const distinct=currentModel&&!state.models.some(m=>m.id!==j.model&&m.name===j.label&&m.model===currentModel.model);
        j.caption=sameName?j.label+' · '+(distinct?currentModel.model:j.model.slice(0,6)):j.label;
      }
    }
    return [...requests.values()].sort((a,b)=>b.updated-a.updated);
  }

  let ballotRevision='',ballotTimer,ballotRun=0,suspended=false;
  function refreshDecisions(){
    if(!visible||suspended||!nav.services.tasks||window.atlasPagePaused)return;
    const requests=items.filter(item=>item.jobs.some(job=>job.screen))
      .map(({board,request})=>({board,request}));
    const stamp=JSON.stringify([Math.max(state?.rev||0,box?.rev||0),requests]);
    if(stamp===ballotRevision)return;
    ballotRevision=stamp;
    const run=++ballotRun;
    clearTimeout(ballotTimer);
    if(!requests.length){decisions.clear();return;}
    // Coalesce the board and dashboard notifications for a single change.
    ballotTimer=setTimeout(async()=>{
      let result;
      try{
        result=[];
        for(let i=0;i<requests.length;i+=300){
          if(run!==ballotRun||!visible)return;
          result.push(...await call('task_decisions',{requests:requests.slice(i,i+300)}));
        }
      }
      catch{result=requests.map(r=>({...r,status:'unavailable'}));}
      if(run!==ballotRun||!visible)return;
      if(result.length===decisions.size&&result.every(r=>decisions.get(keyOf(r))===r.status))return;
      decisions.clear();
      for(const row of result)decisions.set(keyOf(row),row.status);
      renderKey='';render();
    },60);
  }

  function summary(item){
    if(item.jobs.some(j=>j.consensus))return 'Общий ответ ИИ';
    if(permission(item))return item.targets.filter(j=>j.state==='permission'&&!j.remote).length===2?'Проверить 2 запроса':'Проверить запрос';
    if(active(item))return item.jobs.some(j=>j.phase!=='initial')?'Согласование':'В работе';
    if(failedOnly(item))return 'Ошибка помощника';
    const failed=item.jobs.find(j=>j.state!=='completed');
    if(failed)return failed.state==='cancelled'?'Отменено':'Не завершено';
    if(item.jobs.some(j=>j.phase!=='initial'))return 'Нет согласия';
    if(item.jobs.some(j=>j.reviewOf))return 'Правка и мнение';
    if(item.jobs[0].task==='variant')return item.targets.length>1?'Два варианта':'Предложение';
    if(item.jobs[0].task==='code')return 'Изменение кода';
    return item.targets.length>1?'Два ответа':'Ответ готов';
  }
  function assistantMark(index){
    const mark=el('span','aq-mini aq-tone-'+(index?2:0));
    mark.append(icon('sparkles'));
    return mark;
  }
  function status(job){
    if(!job)return quiet('—');
    const info=stack(raw(job.caption,'b'));
    if(!['permission','completed'].includes(job.state)||job.remote&&!job.finished)info.append(quiet(job.step));
    const mark=el('i','aq-signal '+(job.state==='completed'?'aq-ok':job.finished?'aq-warn':'aq-busy'));
    if(job.state==='completed')mark.append(icon('check-check'));
    mark.setAttribute('aria-hidden','true');
    const node=line(mark,info);node.classList.add('aq-status');
    return node;
  }
  function row(item,existing){
    const j=item.jobs[0],issue=stack(raw(j.title,'strong'),raw([projectLabel(item.board),j.screen_title].filter(Boolean).join(' · '),'small'));
    const question=line(projectMark(item.board),issue);
    question.classList.add('aq-name');
    const key=item.key;
    const cell=existing||button('',()=>{
      selection=key;selectionLost=false;renderKey='';render();nav.checkpoint();
      if(innerWidth<680)details.scrollIntoView({block:'start'});
    },'aq-columns aq-request');
    cell.dataset.request=item.key;
    cell.setAttribute('aria-pressed',String(item.key===selection));
    const outcome=el('span','aq-outcome',summary(item));
    if(permission(item))outcome.classList.add('aq-pending');
    if(item.jobs.some(job=>job.consensus))outcome.classList.add('aq-agreed');
    const decision=decisions.get(item.key);
    const noDecision=active(item)&&!resolved(item)||failedOnly(item)&&(!decision||decision==='open');
    const label=el('span','aq-open',noDecision?'—':decisionLabels[decision]||(j.screen?'…':'—'));
    if(resolved(item))label.classList.add('aq-agreed');
    label.append(toolIcon('chevron-right'));
    const runners=stack(...item.targets.map(status));
    runners.classList.add('aq-runners');
    // Keep the button under the pointer when the voting status arrives during a click.
    for (const [i,part] of [question,runners,outcome,label].entries()){
      const previous=cell.children[i];
      if(!previous)cell.append(part);
      else if(!previous.isEqualNode(part))previous.replaceWith(part);
    }
    return cell;
  }

  function render(changedFilter=false){
    if(suspended||!nav.services.tasks||window.atlasPagePaused||!visible||(global?!box:!state))return;
    const previous=container.scrollTop;
    const canStart=nav.services.ask&&(!global||targets().size>0);
    title.querySelector('[data-batch]').hidden=!canStart;
    if(!global)title.querySelector('[data-single]').hidden=!canStart||!editable(state.room);
    if(!global){
      const caption=title.querySelector('.aq-scope');
      caption.textContent=nav.label({board:current(),title:visibleBoardName(),...state.room});
      caption.title=caption.textContent;
    }
    const key=JSON.stringify([nav.services.ask,nav.services.discussions,index,selection,state?.jobs,state?.models,box?.jobs,box?.projects,state?.room?.role,state?.room?.state]);
    if(renderKey!==key){
      renderKey=key;items=collect();
      title.querySelector('.aq-primary').classList.toggle('aq-secondary',!!items.length);
      filters.hidden=!items.length;
      title.hidden=!canStart&&!items.length;
      for(const [n,b] of filterButtons.entries()){
        b.setAttribute('aria-pressed',String(index===n));
        b.lastChild.textContent=String(items.filter(groups[n][1]).length);
      }
      const filtered=items.filter(groups[index][1]);
      if((index===2||index===3)&&!decisions.size&&items.some(r=>r.jobs.some(j=>j.screen))){
        // Keep the selected question when reopening a decision filter while the live votes load.
        table.hidden=true;
        generation++;detailKey='';
        details.replaceChildren(quiet('Загружаем задание…'));
        return;
      }
      if(!filtered.some(i=>i.key===selection)){
        if(selection&&!changedFilter)selectionLost=true;
        selection=global||selectionLost?'':filtered[0]?.key||'';
      }
      const focus=document.activeElement?.closest('.aq-request')?.dataset.request;
      table.hidden=!filtered.length;
      const existing=new Map([...body.children].map(node=>[node.dataset.request,node]));
      let before=body.firstElementChild;
      for(const item of filtered){
        const node=row(item,existing.get(item.key));
        if(node!==before)body.insertBefore(node,before);
        before=node.nextElementSibling;
      }
      while(before){const next=before.nextElementSibling;before.remove();before=next;}
      if(focus){
        const next=[...body.children].find(btn=>btn.dataset.request===focus)||body.querySelector('[aria-pressed=true]')||filterButtons[index];
        next.focus({preventScroll:true});
      }
      container.scrollTop=previous;
    }
    const chosen=items.find(r=>r.key===selection);
    const next=JSON.stringify([chosen,!!items.length,!!body.childElementCount,index,selectionLost,state?.room?.role,state?.room?.state,state?.rules,chosen&&projectLabel(chosen.board)]);
    if(next===detailKey)return;
    detailKey=next;generation++;
    if(chosen){
      if(details.dataset.request!==chosen.key)details.replaceChildren(quiet('Загружаем задание…'));
      details.dataset.request=chosen.key;
      const serial=generation;
      selected(chosen,serial).catch(err=>{
        if(serial===generation){
          detailKey='';details.replaceChildren(el('p','at-problem',err.message),action('Повторить',render));
        }
      });
      return;
    }
    details.dataset.request='';resize.disconnect();
    if(selectionLost){
      details.replaceChildren(quiet('Задание недоступно или вышло из фильтра. Выберите другой вопрос.'));
    }else if(!items.length&&!nav.services.ask){
      details.replaceChildren(quiet('Заданий пока нет'));
    }else if(!items.length){
      const start=stack(el('h2','','Заданий пока нет'),
        quiet(canStart?'Задайте вопрос о выбранном экране или запустите разбор нескольких проектов.':
          'Создайте проект и задайте вопрос в диалоге. Здесь появятся задачи и ответы помощников.'));
      if(global&&!canStart)start.append(button('Создать проект',ui.create,'aq-primary'));
      details.replaceChildren(start);
    }else if(body.childElementCount)details.replaceChildren(quiet('Выберите вопрос, чтобы увидеть ответы и экраны.'));
    else details.replaceChildren(quiet('В этой группе нет заданий.'),action('Показать все',()=>filterButtons[0].click()));
  }

  function historyDialog(){
    const modal=ui.dialog('История заданий','aq-modal','tasks'),list=el('div','aq-history');
    const ordered=items.flatMap(item=>item.jobs).sort((a,b)=>b.updated-a.updated);
    for(const job of ordered){
      const b=button('',()=>{modal.close();return openJob(job);},'aq-history-job');
      b.append(raw(job.title,'strong'),raw(projectLabel(job.board)+' · '+job.caption),
        line(quiet(phaseNames[job.phase]),quiet(job.step),clock(job.updated)));
      list.append(b);
    }
    if(!items.length)list.append(quiet('Заданий пока нет'));
    modal.append(list);modal.showModal();
  }

  function participant(job,index){
    const b=button('',()=>openJob(job),'aq-participant');
    b.dataset.job=job.id;
    b.append(assistantMark(index),raw(job.caption,'b'),quiet(job.remote?'На Mac коллеги':'Этот Mac'));
    if(job.state==='permission'&&!job.remote)b.append(el('strong','','Проверить запрос'));
    else if(!job.finished)b.append(el('strong','','Управление заданием'));
    else b.title=window.atlasLanguage.t('Открыть задание');
    b.append(toolIcon('chevron-right'));
    return b;
  }

  function outcome(item,request,answers,draft,reviews){
    const block=el('section','aq-outcome-panel');
    const discuss=action('Обсудить',()=>ui.navigate(item.board,'chat',item.request,null,request.thread||item.thread));
    nav.serviceControl('discussions',discuss);discuss.prepend(icon('messages-square'));
    const trail=line(projectMark(item.board),raw(projectLabel(item.board),'small'));
    if(request.anchor?.title)trail.append(toolIcon('chevron-right'),raw(request.anchor.title,'small'));
    trail.classList.add('aq-trail');
    const head=line(stack(trail,raw(request.question,'h2')),discuss);head.classList.add('aq-task-head');
    const info=line(clock(item.updated));
    if(!permission(item))info.prepend(el('span','',summary(item)));
    if(global)info.append(action('Открыть в проекте',()=>ui.openRequest(item.board,item.request)));
    block.append(head,info);
    if(permission(item))block.append(quiet(item.targets.filter(j=>j.state==='permission'&&!j.remote).length===2?
      'Оба помощника ждут вашего разрешения. Проверьте каждый запрос отдельно.':'Помощник ждёт вашего разрешения на этом Mac.'));
    const participants=el('div','aq-participants');
    for(const [index,job] of item.targets.entries()){
      const answer=answers.find(a=>a.model===job.model),column=stack(participant(job,index));
      if(answer)column.append(raw(answer.text,'p','aq-answer'));
      else if(job.state!=='permission'||job.remote)column.append(quiet(job.step));
      if(job.state==='failed'&&!job.remote&&job.task!=='tool'){
        column.append(nav.serviceControl('assistants',action('Настроить помощника',()=>window.atlasPreferences.open('model',item.board,{editModel:job.model}))));
      }
      const review=reviews.find(r=>r?.model===job.model&&!r.approved);
      if(review){
        const note=stack(el('strong','','Нет согласия'),raw(review.text,'p','aq-answer'));
        note.classList.add('aq-proposal');column.append(note);
      }
      participants.append(column);
    }
    block.append(participants);
    if(draft?.text){
      const agreed=item.jobs.some(j=>j.consensus);
      const conclusion=stack(el('strong','',agreed?'Общий ответ':'Черновик без подтверждения'),raw(draft.text,'p'));
      conclusion.classList.add(agreed?'aq-joint':'aq-proposal');
      block.append(conclusion);
    }
    const actions=line();
    if(here(item)&&editable(state?.room)){
      if(request.mode==='both'&&request.task==='reply'&&answers.length===2){
        const targets=item.targets.map(j=>j.model);
        actions.append(action('Собрать общий ответ',()=>ui.ask({
          mode:'consensus',text:request.question,anchor:request.anchor,targets,thread:item.thread
        })));
      }
      info.append(nav.serviceControl('ask',action('Новый вопрос',()=>ui.ask({text:'',anchor:request.anchor,thread:request.thread||item.thread}))));
    }
    if(actions.childElementCount)block.append(nav.serviceControl('ask',actions));
    return block;
  }

  function showShots(){
    try{return !JSON.parse(localStorage.getItem('atlas-home-prefs')||'{}').privacy;}
    catch{return false;}
  }

  const resize=new ResizeObserver(nav.fitPreview);

  function screenPreview(item,s,index,pkg){
    const card=el('div','aq-screen');
    const label=line(el('b','',index?'B':'A'),raw(s.title||s.id,'strong'));
    const expand=button('',()=>ui.navigate(item.board,'canvas','',{id:s.id}),'aq-expand');
    const caption=window.atlasLanguage.t('Показать экран')+' '+(index?'B':'A')+' · '+(s.title||s.id);
    expand.setAttribute('aria-label',caption);expand.title=caption;
    expand.append(icon('maximize-2'));label.append(expand);
    card.append(label);
    if(!showShots()||!pkg&&!s.html)return card;
    const frame=rawNode('iframe'),view=el('div','aq-cover');
    view.inert=true;frame.setAttribute('sandbox','');frame.tabIndex=-1;
    frame.setAttribute('aria-hidden','true');frame.title=s.title||s.id;
    // A peer may not have this revision yet. Never substitute today's board for a historical answer.
    const saved=pkg?.screens.find(screen=>screen.id===s.id);
    const doc=saved?screenDocument(saved,false,pkg):screenDocument({file:'snapshot.html'},false,{files:{'snapshot.html':s.html}});
    const size=screenSize(saved||{},doc);
    frame.width=size.width;frame.height=size.height;
    view.style.aspectRatio=frame.width+'/'+frame.height;
    nav.frameLoading(view,frame,doc);
    view.append(frame);card.append(view);
    return card;
  }

  function reference(item,request,pkg){
    const anchor=request.anchor||{},voting=request.voting;
    const variants=request.task==='variant'&&request.screens.length===1&&voting.length===2&&
      (!showShots()||voting.every(s=>pkg?.screens.some(row=>row.id===s.id)));
    const screens=variants||request.proposal?voting:request.screens;
    const go=action('Открыть на холсте',()=>ui.navigate(item.board,'canvas','',anchor));
    if(anchor.title){
      go.title=anchor.title;
      go.setAttribute('aria-label',window.atlasLanguage.t('Открыть на холсте')+' · '+anchor.title);
    }
    const heading=line(el('h2','',request.proposal?'После':variants?'Варианты':screens.length?'Экраны в запросе':'Контекст задания'),go);
    const panel=stack(heading);
    panel.classList.add('aq-context');
    if(!screens.length){
      panel.append(quiet('Без выбранного экрана'));
      if(here(item)&&editable(state?.room))panel.append(action('Записать решение',()=>ui.decision(null)));
      return panel;
    }
    const pair=el('div','aq-pair');
    for(const [index,screen] of screens.slice(0,2).entries())pair.append(screenPreview(item,screen,index,pkg));
    panel.append(pair);
    const ids=request.task==='variant'?voting.map(s=>s.id):anchor.ids?.length===2?anchor.ids:[];
    if(here(item))for(let i=1;i<ids.length;i++){
      const id=ids[i];
      const compare=action('Сравнить на холсте',()=>{
        ui.mode('canvas');
        if(!window.atlasCanvas.compare(ids[0],id))tell('Один из вариантов больше недоступен.');
      });
      compare.prepend(icon('git-compare-arrows'));
      if(ids.length===2)heading.children[1].before(compare);
      else{compare.append(raw(' · '+(voting[i]?.title||id)));panel.append(compare);}
    }
    return panel;
  }

  async function selected(item,serial){
    const {answers,draft,package:pkg,reviews,screens,...request}=await call('task_detail',{
      board:item.board,id:item.request,previews:showShots()
    });
    if(serial!==generation)return;
    const left=outcome(item,request,answers,draft,reviews);
    if(request.proposal&&here(item))left.append(ui.inplaceActions(request.proposal));
    const right=reference(item,{...request,screens},pkg);
    const focused=document.activeElement?.dataset.job;
    resize.disconnect();details.replaceChildren(left,right);
    restorePosition();
    for(const view of right.querySelectorAll('.aq-cover'))resize.observe(view);
    if(focused)Array.from(left.querySelectorAll('[data-job]')).find(el=>el.dataset.job===focused)?.focus({preventScroll:true});
    const voting=request.voting;
    if(here(item)&&voting.length){
      const target=el('div','ws-vote');
      right.append(target);ui.ballots(target,voting);
    }
  }

  function targets(){
    const projects=new Map();
    if(current())projects.set(current(),projectName(current()));
    for(const entry of box?.projects||[]){
      const room=box.rooms?.find(room=>room.board===entry.board);
      if(nav.available(entry)&&entry.role!=='viewer'&&editable(room)&&entry.board!==current())projects.set(entry.board,entry.title);
    }
    if(!editable(state?.room))projects.delete(current());
    return projects;
  }

  function selectedAnchor(board,state){
    const s=board===current()?ui.selection():null;
    if(s?.id)return {id:s.id,ids:s.ids?.length?s.ids:[s.id],label:s.element?.label||s.title,selector:s.element?.selector||''};
    const target=state.feed.findLast(e=>e.anchor?.id)?.anchor;
    return target?{id:target.id,ids:target.ids,selector:target.selector,label:target.label}:null;
  }
  function modelName(config){
    const place=window.atlasLanguage.t(config.remote?'На Mac коллеги':config.external?'Внешний сервис':'Этот Mac');
    return [config.name,config.model===config.name?'':config.model,place].filter(Boolean).join(' · ');
  }
  async function prepareBoard(entry,reset,serial){
    const board=entry.board;
    const project=await call('state',{board});
    if(!entry.picker.isConnected||!entry.check.checked||serial!==entry.serial)return;
    const available=project.models.filter(m=>m.actions.includes('reply'));
    entry.anchor=selectedAnchor(board,project);
    entry.picker.replaceChildren();
    if(!editable(project.room))throw Error('Нет права менять этот проект.');
    if(project.room)entry.picker.append(quiet('Вопрос и его материалы увидит коллега в общем проекте.'));
    if(entry.anchor){
      const choice=el('label','aq-check'),input=el('input');input.type='checkbox';input.checked=true;
      choice.append(input,el('span','','Включить экраны'),raw(entry.anchor.label||entry.anchor.id));
      input.onchange=reset;entry.picker.append(choice);entry.include=input;
    }else entry.picker.append(quiet('Без выбранного экрана'));
    if(!available.length){
      entry.picker.append(quiet('Нет доступных помощников для ответа.'),button('Настроить помощников',()=>{
        const modal=entry.picker.closest('dialog');
        modal.close();return ui.preferences('helpers',{id:board});
      },'at-line'));
      return;
    }
    entry.inputs=available.map(m=>{
      const choice=el('label','aq-check'),input=el('input');input.type='checkbox';input.value=m.id;
      choice.append(input,raw(modelName(m)));entry.picker.append(choice);
      input.onchange=()=>{
        if(input.checked&&entry.mode.value==='single'){
          for(const other of entry.inputs)if(input!==other)other.checked=false;
        }
        reset();
      };
      return input;
    });
    selectDefaults(entry);
  }

  function selectedMode(mode){return mode.value==='single'?1:2;}
  function selectDefaults(entry){
    const count=selectedMode(entry.mode);
    const inputs=entry.inputs||[];
    // Keep an explicit assistant choice when switching between two answers and a joint answer.
    const ordered=inputs.filter(i=>i.checked).concat(inputs.filter(i=>!i.checked));
    for(const [k,input] of ordered.entries())input.checked=k<count;
  }
  function materials(data,board,mode){
    const details=el('details','at-source');
    const source=raw('','pre');
    details.append(el('summary','','Полный контекст'),source);
    details.ontoggle=()=>{source.textContent=details.open?JSON.stringify(data.context,null,2):'';};
    const heading=line(raw(projectLabel(board),'strong'),quiet('Максимум вызовов: '+costs[mode]));
    const targets=data.targets.map((m,i)=>{
      const row=line(assistantMark(i),raw(modelName(m)));
      row.classList.add('aq-destination');return row;
    });
    const sizes=line(el('span','','Экранов: '+data.context.screens.length),
      el('span','','Сообщений: '+data.context.messages.length),el('span','','Решений: '+data.context.decisions.length),
      el('span','','Комментариев: '+(data.context.comments?.length||0)));
    const label=el('label','aq-check'),check=el('input');check.type='checkbox';
    label.append(check,el('span','','Разрешаю отправку для проекта'),raw(projectLabel(board)));
    const panel=stack(heading,...targets,sizes),status=el('p');
    if(data.context.screens.length)panel.append(raw(data.context.screens.map(s=>s.title||s.id).join(' · ')));
    panel.append(details,label);
    status.setAttribute('role','status');
    panel.classList.add('aq-request-preview');
    panel.append(status);
    return {panel,check,status};
  }
  async function batch(){
    const modal=ui.dialog('Параллельный разбор','aq-modal aq-batch','tasks assistants');
    const question=el('textarea'),mode=el('select'),editor=el('div','aq-stack');
    question.maxLength=12000;question.rows=3;
    question.setAttribute('aria-label','Вопрос для проектов');
    mode.setAttribute('aria-label','Формат');
    for(const [id,title] of Object.entries(modeNames))mode.add(new Option(title,id));
    const list=el('div','aq-board-list'),preview=el('div','aq-stack');
    const error=el('p','at-problem'),cost=el('p','aq-cost');
    error.setAttribute('role','alert');cost.setAttribute('aria-live','polite');
    let revision=0,prepared=[],entries=[],sent=false;
    const selected=()=>entries.filter(e=>e.check.checked);
    const submit=button('Отправить запросы',confirm,'at-primary');
    const inspect=button('Проверить запросы',review,'at-primary');
    const revise=button('Изменить выбор',()=>{
      reset();question.focus();modal.scrollTop=0;
    },'at-line');
    const retry=button('Повторить проверку',()=>{
      sent=false;revise.disabled=false;retry.hidden=true;reset();return review();
    },'at-line');
    retry.hidden=true;
    const tools=line(revise,submit);
    function reset(){
      revision++;prepared=[];error.textContent='';submit.disabled=true;
      editor.hidden=false;preview.hidden=tools.hidden=true;
      preview.replaceChildren();updateCost();
    }
    function updateCost(){
      const count=selected().length;
      cost.replaceChildren(line(el('span','',modeNames[mode.value]),el('span','','Проектов: '+count),
        el('strong','','Максимум вызовов: '+count*costs[mode.value])));
      cost.append(quiet('Возможны расходы у поставщика. У каждого проекта отдельный контекст.'));
      inspect.disabled=!count||!question.value.trim()||selected().some(e=>e.loading);
    }
    function choose(entry){
      const serial=++entry.serial;
      reset();entry.inputs=[];entry.include=null;entry.anchor=null;
      entry.picker.hidden=!entry.check.checked;
      if(entry.picker.hidden)return;
      entry.loading=true;entry.picker.replaceChildren(quiet('Загружаем…'));updateCost();
      prepareBoard(entry,reset,serial).catch(err=>{
        if(serial===entry.serial)entry.picker.replaceChildren(el('p','at-problem',err.message));
      }).finally(()=>{
        if(serial===entry.serial){entry.loading=false;updateCost();}
      });
    }
    async function review(){
      const stamp=++revision;
      try{
        error.textContent='';
        const requests=selected().map(entry=>{
          const models=entry.inputs.filter(i=>i.checked).map(i=>i.value);
          if(entry.loading||models.length!==selectedMode(mode)){
            const message=window.atlasLanguage.t('Выберите нужное количество разных помощников.');
            throw Error(projectLabel(entry.board)+' · '+message);
          }
          return {board:entry.board,task:'reply',mode:mode.value,text:question.value.trim(),language:document.documentElement.lang,
            models,anchor:entry.include?.checked?entry.anchor:null};
        });
        const rows=await Promise.all(requests.map(async args=>{
          const data=await call('preview',args);
          return {...materials(data,args.board,args.mode),args:{...args,version:data.version,confirmed:true}};
        }));
        if(revision!==stamp||!modal.open)return;
        prepared=rows;
        preview.append(raw(question.value.trim(),'strong'));
        for(const target of rows){
          preview.append(target.panel);
          target.check.onchange=()=>{submit.disabled=!rows.every(t=>t.check.checked);};
        }
        editor.hidden=true;preview.hidden=tools.hidden=false;modal.scrollTop=0;
        rows[0].check.focus({preventScroll:true});
      }catch(err){
        if(revision===stamp)error.textContent=err.message;
      }
    }
    async function confirm(){
      if(sent||!prepared.length||prepared.some(t=>!t.check.checked))return;
      sent=true;submit.disabled=revise.disabled=true;
      const list=prepared.slice();
      for(const row of list){
        row.check.disabled=true;row.status.textContent='Отправляем…';
      }
      await Promise.all(list.map(async row=>{
        try{
          const answer=await call('ask',row.args);
          row.status.textContent='Запрос отправлен';row.status.className='at-success';
          const entry=entries.find(e=>e.board===row.args.board);
          entry.check.checked=false;entry.check.disabled=true;entry.picker.hidden=true;
          entry.check.parentElement.append(quiet('Отправлено'));
          if(current()===row.args.board){index=0;selection=JSON.stringify([row.args.board,answer.id]);}
        }catch(err){
          row.status.textContent=err.message;row.status.className='at-problem';
          // Only a rejected preview is safe to retry. A lost response may have queued the job.
          row.stale=err.message==='Контекст изменился. Откройте его заново.';
        }
      }));
      tools.hidden=true;
      if(selected().length&&list.filter(row=>row.stale).length===selected().length){
        retry.hidden=false;error.textContent='Нужна новая проверка. Успешные запросы не повторятся.';
      }
      await Promise.all([ui.updateBoard(),ui.dashboard()]);
    }

    editor.append(el('strong','','Вопрос для проектов'),question,el('strong','','Формат'),mode,
      quiet('Выберите проекты и помощников. Состав материалов можно проверить до отправки.'),list,inspect);
    question.oninput=reset;
    mode.onchange=()=>{entries.forEach(selectDefaults);reset();};
    modal.append(cost,editor,preview,error,tools,retry);
    reset();modal.showModal();question.focus();
    try{
      // The refresh event also adds disk projects known only to the library.
      await ui.dashboard();
      if(!modal.open)return;
      for(const board of targets().keys()){
        const check=el('input'),label=el('label','aq-check'),picker=el('div','aq-picker');
        check.type='checkbox';check.checked=board===scope;picker.hidden=!check.checked;
        label.append(check,raw(projectLabel(board),'strong'));
        if(board===current())label.append(quiet('Этот проект'));
        const entry={board,mode,check,picker,serial:0};entries.push(entry);
        check.onchange=()=>choose(entry);
        list.append(stack(label,picker));
        if(check.checked)choose(entry);
      }
      if(!entries.length)list.append(quiet('Нет проектов с правом редактирования.'));
      updateCost();
    }catch(err){error.textContent=err.message;}
  }

  function capture(){
    return {index,selection,top:container.scrollTop,list:table.scrollTop,focus:document.activeElement?.dataset.request===selection};
  }
  function restorePosition(){
    if(!restoreScroll)return;
    const saved=restoreScroll;
    table.scrollTop=saved.list||0;container.scrollTop=saved.top||0;
    if(saved.focus)body.querySelector('[aria-pressed=true]')?.focus({preventScroll:true});
    restoreScroll=null;
  }
  build();
  return {
    capture,chosen:()=>selection,
    suspend(value){
      suspended=value;
      if(value){
        clearTimeout(ballotTimer);ballotRun++;ballotRevision='';generation++;
      }else if(visible){
        if(!details.querySelector('.aq-outcome-panel'))detailKey='';
        render();refreshDecisions();
      }
    },
    update(next,overview){state=next;box=overview||box;render();refreshDecisions();},
    show(saved){
      scope=current()||saved?.scope||'';
      if(saved){
        const running=box?.jobs.some(j=>!j.finished&&inScope(j));
        index=saved.index??(running?1:0);
        selection=saved.selection||'';selectionLost=false;restoreScroll=saved;
      }
      visible=true;renderKey=detailKey='';render();refreshDecisions();
      if(!selection)restorePosition();
    },
    focusRequest(id){
      const job=state?.jobs.find(j=>j.request===id);
      index=0;selectionLost=false;selection=keyOf(job||{board:current(),request:id});renderKey='';render();
    },
    hide(){
      visible=false;generation++;resize.disconnect();
      clearTimeout(ballotTimer);ballotRun++;ballotRevision='';decisions.clear();
      details.replaceChildren();details.dataset.request='';body.replaceChildren();
      items=[];renderKey=detailKey='';names.clear();restoreScroll=null;
    },
    async locate(id){
      if(!id)return;
      const match=items.find(item=>item.board===current()&&item.jobs.some(j=>j.id===id));
      if(match){index=0;selectionLost=false;selection=match.key;renderKey='';render();}
      return ui.job(id);
    }
  };
};
