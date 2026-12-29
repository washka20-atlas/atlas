'use strict';

// The only moving pointer is a peer's real position. Helpers stay attached to their task target.
window.createCanvasActivity=function(ui,{layer,options,tool,open,thread,previewChange,followChange}){
  const {raw,button,current}=ui,scope=window.atlasScope,t=window.atlasLanguage.t;
  const roster=el('div','live-roster'),dock=el('div','live-dock');
  options.querySelector('.live-history').before(roster);
  layer.append(dock);
  const preview=el('section','live-preview'),screen=el('div','live-render'),top=el('div','live-preview-title');
  const pause=button('Пауза просмотра',()=>{
    paused=!paused;
    pause.textContent=paused?'Продолжить просмотр':'Пауза просмотра';
    pause.setAttribute('aria-pressed',String(paused));
    ++token;clearTimeout(timer);
    if(!paused)poll(token);
  });
  const title=el('strong');
  top.append(title,pause,tool('x','Скрыть черновик',()=>{dismissed=watching;clear();}));
  preview.append(top,screen);preview.hidden=true;layer.append(preview);
  const cursors=new Map();
  let state,canvas=false,table=new Map(),following='',dismissed='',rosterStamp='',dockStamp='';
  let watching='',token=0,timer,frame,revision=0,paused=false;
  const job=id=>state.jobs.find(j=>j.id===id);
  const available=()=>!window.atlasPagePaused&&scope.services.discussions&&canvas&&!document.hidden&&!playerId&&scope.available(state?.room||state);
  const active=()=>scope.services.ask?state?.activity||[]:[];
  const valid=a=>a&&a.anchor?.id&&table.get(a.anchor.id)?.version===a.anchor.version;
  const liveFor=id=>active().find(a=>a.job===id&&valid(a));
  const color=id=>state.models.map(m=>m.id).sort().indexOf(id)%2===0?'ember':'iris';
  function badge(name,kind){
    const b=raw(Array.from(name||'A')[0].toUpperCase(),'span','live-avatar '+kind);
    if(kind==='ember'||kind==='iris')b.replaceChildren(scope.icon('sparkles'));
    return b;
  }
  function showRoster(){
    const room=state.room;
    const ids=active().map(a=>job(a.job)?.model);
    const helpers=(scope.services.ask?state.models:[]).slice().sort((a,b)=>Number(ids.includes(b.id))-Number(ids.includes(a.id)));
    const key=JSON.stringify([scope.services.team,helpers,room?.peer_name,room?.peer,room?.state,!!room?.presence,ids,following,document.documentElement.lang]);
    if(key===rosterStamp)return;
    const entries=[];
    if(scope.services.team&&room?.peer&&room.state==='active'){
      const name=room.peer_name&&room.peer_name!=='Этот Mac'?room.peer_name:t('Коллега');
      const b=button('',()=>ui.open('status',{id:current()}));
      b.title=name+' · '+t('Общий проект');b.setAttribute('aria-label',b.title);
      b.append(badge(name,'peer'));b.classList.toggle('is-present',!!room.presence);entries.push(b);
    }
    for(const m of helpers.slice(0,2)){
      const b=button('',()=>{
        const a=active().find(item=>job(item.job)?.model===m.id);
        if(a)return follow(a.job);
        if(!m.actions.length||state.room?.role==='viewer')return ui.preferences('helpers');
        if(thread())return open({id:thread(),model:m.id});
        return ui.ask({model:m.id,anchor:ui.selection().id?{id:ui.selection().id}:null,text:''});
      });
      const busy=ids.includes(m.id);
      b.title=(busy?t('Следить')+' · ':'')+m.name+' · '+t(m.remote?'На Mac коллеги':'Этот Mac');
      b.setAttribute('aria-label',b.title);b.classList.toggle('is-working',busy);
      b.append(badge(m.name,color(m.id)));entries.push(b);
    }
    if(helpers.length>2){
      const more=button('+'+(helpers.length-2),()=>ui.preferences('helpers'));
      more.setAttribute('aria-label','Помощники');entries.push(more);
    }
    rosterStamp=key;roster.replaceChildren(...entries);
  }
  function markers(){
    const keep=new Set(),offsets=new Map();
    if(available())for(const item of active()){
      const a=item.anchor,s=records.get(a?.id);
      if(!s?.area||s.page!==activePage||!valid(item))continue;
      const n=offsets.get(s.id)||0;
      offsets.set(s.id,n+1);
      const marker=cursors.get(item.job)||el('div','live-agent');
      marker.className='live-agent '+color(job(item.job)?.model)+(a.point?' at-target':'');
      const x=a.point?.x??.04,y=a.point?.y??0;
      // Split labels only when both sides fit a name, its pointer and an inset.
      const split=Math.min(x,1-x)*s.w*camera.k>=184;
      const left=split?n%2===0:x>.5;
      marker.classList.toggle('to-left',left);marker.classList.toggle('to-top',y>.5);
      marker.style.left=(x*100)+'%';marker.style.top=(y*100)+'%';
      marker.style.setProperty('--room',(left?x:1-x)*s.w+'px');
      marker.style.setProperty('--shift',(split?Math.floor(n/2):n)*28+'px');
      if(!marker.firstChild)marker.append(raw(item.label));
      if(marker.parentNode!==s.area)s.area.append(marker);
      cursors.set(item.job,marker);keep.add(item.job);
    }
    for(const [id,m] of cursors)if(!keep.has(id)){m.remove();cursors.delete(id);}
  }
  async function follow(id){
    if(following===id){following='';dismissed=id;sync();followChange();return;}
    const j=job(id),a=liveFor(id);
    if(!a)return ui.job(id);
    ui.mode('canvas');
    following=id;dismissed='';
    if(j.thread&&thread()!==j.thread)await open({id:j.thread});
    if(!liveFor(id)||following!==id)return;
    focusCard(a.anchor.id);
    previewChange(true);sync();followChange();
  }
  function list(target,jobs){
    const buttons=[];
    for(const j of jobs){
      const line=el('div','live-job');
      const show=button('',()=>ui.job(j.id),'live-job-detail');
      const text=el('span');
      text.append(raw(j.label,'strong'),el('small','',j.step));
      show.append(badge(j.label,color(j.model)),text);
      show.title=t('Задание')+' · '+j.label;line.append(show);
      if(liveFor(j.id)){
        const track=tool('map-pin',following===j.id?'Перестать следить':'Следить',()=>follow(j.id));
        track.setAttribute('aria-pressed',String(following===j.id));line.append(track);
      }
      if(!j.finished&&j.state!=='cancelling'&&(j.actor===state.actor||j.executor===state.actor)){
        const stop=tool('x','Отменить задание',async()=>{
          await ui.call('cancel',{board:current(),id:j.id});await ui.updateBoard();
        });
        stop.setAttribute('aria-label',t('Отменить задание')+' · '+j.label);line.append(stop);
      }
      buttons.push(line);
    }
    target.replaceChildren(...buttons);target.hidden=!buttons.length;
  }
  function clear(){
    ++token;clearTimeout(timer);
    watching='';revision=0;paused=false;frame=null;
    screen.replaceChildren();pause.textContent='Пауза просмотра';pause.setAttribute('aria-pressed','false');
    if(!preview.hidden){preview.hidden=true;previewChange(false);}
  }
  function scale(){
    if(!frame)return;
    const k=Math.min(screen.clientWidth/Number(frame.width),screen.clientHeight/Number(frame.height));
    frame.style.transform='scale('+k+')';
  }
  new ResizeObserver(scale).observe(screen);
  function paintDraft(a,result){
    const s=records.get(a.anchor.id);
    if(!s||!result.html)return;
    // Parse in an inert template so even incomplete markup cannot initiate a navigation or fetch.
    const inert=el('template');
    inert.innerHTML=result.html.replace(/^```(?:html)?\s*/i,'').replace(/```\s*$/,'');
    inert.content.querySelectorAll('script,base,iframe,frame,object,embed,portal,link,meta,template').forEach(n=>n.remove());
    if(!inert.content.childElementCount)return;
    if(!frame){
      frame=el('iframe');frame.setAttribute('sandbox','');frame.referrerPolicy='no-referrer';
      frame.title='Черновик без скриптов';frame.tabIndex=-1;
      frame.width=s.width;frame.height=s.height;
      screen.replaceChildren(frame);
      screen.style.aspectRatio=s.width+'/'+s.height;
      title.textContent=a.placement==='inplace'?'Черновик':'Вариант B · Черновик';
      title.title=a.label;
      preview.hidden=false;scale();previewChange(true);
    }
    frame.srcdoc='<!doctype html><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="'+policy+'">'+inert.innerHTML;
  }
  async function poll(epoch){
    const a=liveFor(watching);
    if(!a||paused||!available()||epoch!==token)return;
    try{
      const payload=await ui.call('live',{board:current(),job:watching,after:revision});
      if(epoch!==token||paused||!available()||!liveFor(watching))return;
      if(payload.revision>revision){
        revision=payload.revision;
        if(payload.html)paintDraft(a,payload);
      }else if(!payload.revision&&revision){clear();return;}
    }catch{
      if(epoch===token)clear();
      return;
    }
    if(epoch===token&&!paused)timer=setTimeout(()=>poll(epoch),560);
  }
  function sync(){
    if(!state)return;
    if(following&&!active().some(a=>a.job===following))following='';
    showRoster();markers();
    const jobs=available()?state.jobs.filter(j=>!j.finished&&(!thread()||j.thread!==thread())&&liveFor(j.id)):[];
    const key=JSON.stringify([jobs,following,document.documentElement.lang]);
    if(key!==dockStamp){dockStamp=key;list(dock,jobs);}
    const eligible=a=>valid(a)&&a.task==='variant'&&a.local&&a.job!==dismissed&&
      (following?following===a.job:thread()&&job(a.job)?.thread===thread());
    // Reordering progress messages must not replace a running preview.
    const wanted=available()&&(active().find(a=>a.job===watching&&eligible(a))||active().find(eligible));
    const next=wanted?wanted.job:'';
    if(next===watching)return;
    clear();
    if(next){watching=next;poll(token);}
  }
  function suspend(value){
    roster.hidden=value;
    if(value){
      ++token;clearTimeout(timer);
      for(const marker of cursors.values())marker.remove();
      cursors.clear();
    }else{
      const before=watching;
      sync();
      if(before&&before===watching&&!paused){clearTimeout(timer);poll(++token);}
    }
  }
  function mode(value){
    canvas=value;
    if(!value){following='';dismissed='';}
    sync();
  }
  document.addEventListener('visibilitychange',sync);
  addEventListener('pagehide',clear);
  return {suspend,mode,list,badge,color,sync,screenIds:()=>active().map(a=>a.anchor?.id).filter(Boolean),
    ballots(next){table=next;sync();},update(next){state=next;sync();},following:()=>following,
    reset(){following='';dismissed='';clear();},hasPreview:()=>!preview.hidden};
};
