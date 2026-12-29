'use strict';

/**
 * @param {HTMLElement} feed
 * @param {object} ui
 * @param {object} options
 * @returns {number}
 */
window.renderAtlasChatFeed=function(feed,ui,options){
  const {state,events,thread,filter,earlierTarget,history,allowed,showAnchor,resolveConflict,jobDialog}=options;
  const {button,raw,icon,dialog,current}=ui,{services}=window.atlasScope;
  const hint=text=>el('p','at-hint',text);
  const pill=(text,action)=>button(text,action,'at-line');
  const clock=at=>window.atlasLanguage.date(at,'clock');
  const people=new Set(['message','clarification','vote','decision']);
  const assistants=new Set(['ask','answer','summary','agree','consensus','proposal','job']);
  const all=earlierTarget?[earlierTarget,...events]:events;
  const requests=new Map(all.filter(e=>e.kind==='ask').map(e=>[e.id,e]));
  const jobs=new Map(state.jobs.map(j=>[j.id,j]));
  const groups=new Map();
  function task(id){
    const parent=requests.get(id)?.reviewOf;
    const key=requests.has(parent)?parent:id;
    if(!groups.has(key))groups.set(key,{request:requests.get(key),jobs:[],answers:[],last:key});
    return groups.get(key);
  }
  for(const event of all){
    if(!event.request)continue;
    const group=task(event.request);
    if(event.kind==='answer')group.answers.push(event);
    if(event.kind==='consensus')group.agreed=true;
    if(['answer','proposal','consensus','summary'].includes(event.kind))group.last=event.id;
    // The job list is bounded independently of chat history.
    if(event.kind==='job'&&!jobs.has(event.job)&&['failed','interrupted','declined','expired','cancelled','completed'].includes(event.state)){
      jobs.set(event.job,{...event,id:event.job,step:event.text,updated:event.at,executor:event.actor,finished:true});
    }
  }
  for(const job of jobs.values())task(job.request).jobs.push(job);

  function nameOf(event){
    if(event.name&&event.name!=='Этот Mac')return event.name;
    return window.atlasLanguage.t(event.actor===state.actor?'Вы':'Коллега');
  }
  function article(kind,id){
    const node=el('article','at-message');
    node.dataset.kind=kind;node.dataset.event=id;return node;
  }
  function linkToScreen(event){
    const a=event.anchor;
    const target=button('',()=>showAnchor(a),'at-anchor');
    const index=state.pins.findIndex(e=>e.id===(event.thread||event.id)&&e.anchor.id===a.id);
    target.append(icon('map-pin'));
    if(a.point||index>=0){
      target.classList.add('at-pin-target');
      target.append(el('span','',index<0?'Метка':'Метка '+(index+1)),'·',raw(a.title||a.id));
    }else{
      const label=a.selector&&!/^[a-z]{1,14}$/.test(a.label)?a.label:a.title;
      target.append(raw(label||a.label||a.id));
    }
    target.title=a.label||a.title||a.id;
    return target;
  }
  function compare(a){
    if(!window.atlasCanvas.compare(...a.ids))tell('Один из вариантов больше недоступен.');
  }
  function taskState(group){
    const {jobs,request}=group;
    const pending=jobs.find(j=>!j.finished);
    const failed=jobs.find(j=>j.state!=='completed');
    const state=el('span','at-task-state');
    if(pending){
      state.append(jobs.some(j=>j.state==='permission')?el('span','','Ждём подтверждения'):
        el('span','',pending.phase==='initial'?'В работе':'Согласование'));
    }else if(failed){
      const partial=request.task==='reply'&&group.answers.length===1&&request.targets?.length===2;
      if(failed.state!=='cancelled'){state.classList.add('at-failed');state.append(icon('triangle-alert'));}
      state.append(el('span','',partial?'1 ответ из 2':failed.state==='cancelled'?'Отменено':
        failed.state==='failed'?'Ошибка помощника':'Не завершено'));
    }else if(request.mode==='consensus'&&!group.agreed&&!jobs.some(j=>j.consensus)){
      state.append(el('span','',jobs.length?'Нет согласия':'Запрошен общий ответ'));
    }else if(jobs.length||group.answers.length||group.agreed){
      state.classList.add('at-success');state.append(icon('check'),el('span','','Готово'));
    }else state.append(el('span','','История'));
    return state;
  }
  function taskCard(event,group){
    const card=article('ask',event.id);
    const author=raw('· '+nameOf(event),'small');
    author.title=nameOf(event);
    const head=el('div','at-task-title'),foot=el('div','at-task-foot');
    head.append(icon('sparkles'),el('strong','',event.task==='tool'?'Задание':'Задание ИИ'),author,taskState(group));
    const a=event.anchor;
    if(a?.ids?.length===2){
      const names=a.ids.map(id=>id===a.id?a.title||id:records.get(id)?.title||id).join(' · ');
      const pair=button('',()=>compare(a),'at-compare');
      pair.setAttribute('aria-label','Сравнить варианты');pair.title='Сравнить варианты';
      pair.append(icon('git-compare-arrows'));
      const target=button('',()=>showAnchor(a),'at-anchor');
      target.title=names;target.append(raw(names));foot.append(pair,target);
    }else foot.append(a?.id?linkToScreen(event):el('small','','Без экрана'));
    const open=button('Открыть задачу',()=>ui.openRequest(current(),event.reviewOf||event.id),'at-link');
    open.append(icon('arrow-up-right'));foot.append(open);
    card.append(head,raw(event.text,'p'),foot);
    return card;
  }
  function assistant(item,event,group){
    const targets=group.request?.targets||[];
    const model=state.models.find(m=>m.id===event.model);
    const alt=model?.kind==='claude'||(model?.kind!=='codex'&&targets.findIndex(t=>t.id===event.model)===1);
    const avatar=el('span','at-avatar at-system'+(alt?' at-secondary':''));
    avatar.append(icon(alt?'sparkles':'terminal'));
    const label=event.label||model?.name;
    const head=el('div','at-row');
    head.append(label?raw(label,'strong'):el('strong','','Помощник'));
    if(targets.filter(t=>t.name===label).length>1&&event.model)head.append(raw(event.model.slice(0,6),'small'));
    head.append(el('small','at-ai','ИИ'),clock(event.updated||event.at));
    const body=el('div','at-copy');
    body.append(head);item.classList.add('at-assistant');item.append(avatar,body);
    return body;
  }
  function problem(job,group){
    const item=article('job',job.id),body=assistant(item,job,group);
    const error=['failed','interrupted','expired'].includes(job.state);
    const box=el('div',error?'at-failure':'at-stopped'),actions=el('div','at-actions');
    if(error){
      const title=el('strong');
      title.append(icon('triangle-alert'),el('span','','Ошибка помощника'));box.append(title);
    }
    box.append(el('p','',job.step));
    if(group.answers.some(a=>a.model!==job.model))box.append(el('p','','Ответ другого помощника сохранён.'));
    if(services.ask&&allowed&&job.executor===state.actor&&job.task!=='tool'&&job.model){
      actions.append(pill('Повторить запрос',()=>jobDialog(job.id,true)));
      if(error)actions.append(button('Настроить помощника',()=>window.atlasPreferences.open('model',current(),{editModel:job.model}),'at-link'));
    }else actions.append(button('Показать задание',()=>jobDialog(job.id),'at-link'));
    box.append(actions);body.append(box);return item;
  }
  function post(item,event){
    const body=el('div','at-copy'),head=el('div','at-row');
    const human=people.has(event.kind),who=human?nameOf(event):event.label||window.atlasLanguage.t('Атлас');
    const avatar=raw(Array.from(who)[0]?.toUpperCase()||'A','span','at-avatar');
    avatar.setAttribute('aria-hidden','true');
    if(!human)avatar.classList.add('at-system');
    else if(event.actor!==state.actor)avatar.classList.add('at-other');
    head.append(raw(who,'strong'));
    if(human&&event.actor===state.actor&&event.name&&event.name!=='Этот Mac')head.append(el('small','','вы'));
    head.append(clock(event.at));
    body.append(head);item.append(avatar,body);return body;
  }
  function quickActions(item,event){
    const actions=el('div','at-quick');
    if(!thread)actions.append(button('Обсудить',()=>ui.thread(event.thread||event.id),'at-link'));
    if(services.ask&&allowed&&!event.resolution)actions.append(button('Спросить ИИ',()=>ui.ask({
      anchor:event.anchor,thread:event.thread||event.id,text:event.text
    }),'at-link'));
    if(actions.children.length)item.append(actions);
  }
  function eventNode(event,group){
    if(event.kind==='ask')return taskCard(event,group);
    const item=article(event.kind,event.id);
    let body;
    if(event.kind==='consensus'){
      body=el('div','at-copy');
      const head=el('div','at-row');
      head.append(icon('git-merge'),el('strong','','Общий ответ ИИ'),clock(event.at));body.append(head);item.append(body);
    }else body=assistants.has(event.kind)?assistant(item,event,group):post(item,event);
    const repeatsTarget=group?.request?.anchor?.id&&group.request.anchor.id===event.anchor?.id&&
      ['answer','agree','summary','consensus'].includes(event.kind);
    if(event.kind==='clarification')body.append(hint('Уточнение к заданию'));
    if(event.kind==='summary'){
      const checks=state.jobs.filter(j=>j.request===event.request&&j.phase==='check');
      body.append(hint(checks.some(j=>!j.finished)?'Проект общего ответа. Ждём двух подтверждений.':
        'Общий ответ пока не согласован. Доступны отдельные мнения.'));
    }
    if(event.kind==='consensus')body.append(hint('Обе модели согласны'));
    if(event.kind==='agree'&&!event.approved)body.append(hint('Есть возражение'));
    if(event.kind==='proposal')body.append(hint(event.placement==='inplace'?'Экран изменён · Исходник в истории':'Предложение · Исходник сохранён'));
    if(event.kind==='vote')body.append(hint('Решение участника'));
    if(event.text){
      const resolution=event.resolution&&['Обсуждение завершено','Обсуждение возобновлено'].includes(event.text);
      body.append(resolution||['vote','auto','rules','proposal','rejected','conflict'].includes(event.kind)?el('p','',event.text):raw(event.text,'p'));
    }
    if(event.anchor?.id&&!repeatsTarget)body.append(linkToScreen(event));
    const tools=el('div','at-actions');
    appendActions(tools,item,event,group,repeatsTarget);
    if(tools.children.length)body.append(tools);
    return item;
  }
  function appendActions(tools,item,event,group,repeatsTarget){
    if(event.kind==='clarification')tools.append(button('Показать задание',()=>jobDialog(event.job),'at-link'));
    if(event.kind==='message')quickActions(item,event);
    if(services.ask&&event.kind==='answer'&&allowed){
      const {answers,request}=group;
      if(request?.mode==='both'&&answers.length===2&&answers.at(-1)===event){
        const merge=button('Собрать общий ответ',()=>ui.ask({mode:'consensus',text:request.text,
          anchor:request.anchor,targets:request.targets.map(t=>t.id),thread:request.thread||''}),'at-link at-merge');
        merge.prepend(icon('git-merge'));tools.append(merge);
      }
    }
    if(event.kind==='consensus')tools.append(button('Показать два мнения',async()=>{
      const {answers}=await ui.call('opinions',{board:current(),id:event.request});
      const modal=dialog('Два мнения');
      for(const a of answers)modal.append(raw(a.label,'h3'),raw(a.text,'p'));
      modal.showModal();
    },'at-link'));
    if(event.anchor?.ids?.length===2&&!repeatsTarget)tools.append(pill('Сравнить варианты',()=>compare(event.anchor)));
    if(event.kind==='proposal'&&event.placement==='inplace')tools.append(ui.inplaceActions(event));
    if(services.tasks&&event.anchor?.id&&allowed&&['proposal','vote','decision'].includes(event.kind)){
      tools.append(pill('Решение',()=>ui.decision(event.anchor)));
    }
    if(event.kind==='conflict'){
      for(const issue of event.details?.items||[]){
        if(issue.other)tools.append(pill('Сравнить версии',()=>window.atlasCanvas.compare(issue.key,issue.other)));
        else if(issue.resolved)tools.append(hint('Конфликт разрешён.'));
        else if(issue.stale)tools.append(hint('Конфликт устарел. Обновите проект.'));
        else if(issue.blocked)tools.append(hint('Выберите вариант через решение команды.'));
        else if(allowed&&['positions','notes','primary','fields'].includes(issue.section)){
          tools.append(pill('Разобрать конфликт',()=>resolveConflict(event,issue)));
        }
      }
    }
  }
  let count=0;
  function show(event){
    if(!services.tasks&&(assistants.has(event.kind)||['vote','decision','clarification'].includes(event.kind)))return;
    if(filter==='people'&&!people.has(event.kind)||filter==='assistants'&&!assistants.has(event.kind))return;
    if(event.kind==='cancel'||requests.has(event.reviewOf))return;
    const group=task(event.kind==='ask'?event.id:event.request);
    if(event.kind==='job'){
      const job=jobs.get(event.job);
      if(group.request||!job?.finished||job.state==='completed'||job.state!==event.state||thread&&job.thread!==thread)return;
      feed.append(problem(job,group));count++;return;
    }
    if(thread&&event.id!==thread&&event.thread!==thread)return;
    if(group.agreed&&event.kind==='summary'||event.kind==='agree'&&event.approved)return;
    feed.append(eventNode(event,group));count++;
    if(group.last===event.id&&group.request){
      for(const job of group.jobs)if(job.finished&&job.state!=='completed')feed.append(problem(job,group));
    }
  }
  if(earlierTarget){
    show(earlierTarget);
    if(count){feed.prepend(hint('Из истории обсуждения'));feed.append(hint('Последние сообщения'));}
  }
  if(history)feed.append(history);
  for(const event of events)show(event);
  return count;
};
