'use strict';

// First run belongs to the desktop library, never to an exported board.
window.createAtlasSetup=function(options){
const services=window.atlasScope.services;
const invited=/[#&](invite|target|project)=/.test(location.hash);
let invitation=new URLSearchParams(location.hash.slice(1)).get('invite');
if(invitation)history.replaceState(null,'',location.pathname+location.search);
if(!services.team)invitation=null;
const app=document.createElement('dialog');
app.id='atlasSetup';app.dataset.atlasRequires='lessons';
app.setAttribute('aria-label','Настройка Атласа');
document.body.append(app);
const t=s=>window.atlasLanguage?.t(s)??s;
const team=(action,args={})=>window.atlasHost.api('team',{action,...args});
const notify=()=>window.dispatchEvent(new Event('atlas-setup-change'));
const dark=()=>document.documentElement.dataset.atlasColor==='dark';
const glyphs={
 'activity':"<path d=\"M22 12h-2.48a2 2 0 0 0-1.93 1.46l-2.35 8.36a.25.25 0 0 1-.48 0L9.24 2.18a.25.25 0 0 0-.48 0l-2.35 8.36A2 2 0 0 1 4.49 12H2\" />",
 'aperture':"<circle cx=\"12\" cy=\"12\" r=\"10\" />\n  <path d=\"m14.31 8 5.74 9.94\" />\n  <path d=\"M9.69 8h11.48\" />\n  <path d=\"m7.38 12 5.74-9.94\" />\n  <path d=\"M9.69 16 3.95 6.06\" />\n  <path d=\"M14.31 16H2.83\" />\n  <path d=\"m16.62 12-5.74 9.94\" />",
 'arrow-left':"<path d=\"m12 19-7-7 7-7\" />\n  <path d=\"M19 12H5\" />",
 'arrow-right':"<path d=\"M5 12h14\" />\n  <path d=\"m12 5 7 7-7 7\" />",
 'arrow-up':"<path d=\"m5 12 7-7 7 7\" />\n  <path d=\"M12 19V5\" />",
 'arrow-up-right':"<path d=\"M7 7h10v10\" />\n  <path d=\"M7 17 17 7\" />",
 'box':"<path d=\"M21 8a2 2 0 0 0-1-1.73l-7-4a2 2 0 0 0-2 0l-7 4A2 2 0 0 0 3 8v8a2 2 0 0 0 1 1.73l7 4a2 2 0 0 0 2 0l7-4A2 2 0 0 0 21 16Z\" />\n  <path d=\"m3.3 7 8.7 5 8.7-5\" />\n  <path d=\"M12 22V12\" />",
 'check':"<path d=\"M20 6 9 17l-5-5\" />",
 'check-check':"<path d=\"M18 6 7 17l-5-5\" />\n  <path d=\"m22 10-7.5 7.5L13 16\" />",
 'circle-check':"<circle cx=\"12\" cy=\"12\" r=\"10\" />\n  <path d=\"m9 12 2 2 4-4\" />",
 'circle-help':"<circle cx=\"12\" cy=\"12\" r=\"10\" />\n  <path d=\"M9.09 9a3 3 0 0 1 5.83 1c0 2-3 3-3 3\" />\n  <path d=\"M12 17h.01\" />",
 'circle-play':"<circle cx=\"12\" cy=\"12\" r=\"10\" />\n  <polygon points=\"10 8 16 12 10 16 10 8\" />",
 'columns-2':"<rect width=\"18\" height=\"18\" x=\"3\" y=\"3\" rx=\"2\" />\n  <path d=\"M12 3v18\" />",
 'file-code-2':"<path d=\"M4 22h14a2 2 0 0 0 2-2V7l-5-5H6a2 2 0 0 0-2 2v4\" />\n  <path d=\"M14 2v4a2 2 0 0 0 2 2h4\" />\n  <path d=\"m5 12-3 3 3 3\" />\n  <path d=\"m9 18 3-3-3-3\" />",
 'flask-conical':"<path d=\"M14 2v6a2 2 0 0 0 .245.96l5.51 10.08A2 2 0 0 1 18 22H6a2 2 0 0 1-1.755-2.96l5.51-10.08A2 2 0 0 0 10 8V2\" />\n  <path d=\"M6.453 15h11.094\" />\n  <path d=\"M8.5 2h7\" />",
 'globe':"<circle cx=\"12\" cy=\"12\" r=\"10\" />\n  <path d=\"M12 2a14.5 14.5 0 0 0 0 20 14.5 14.5 0 0 0 0-20\" />\n  <path d=\"M2 12h20\" />",
 'laptop':"<path d=\"M20 16V7a2 2 0 0 0-2-2H6a2 2 0 0 0-2 2v9m16 0H4m16 0 1.28 2.55a1 1 0 0 1-.9 1.45H3.62a1 1 0 0 1-.9-1.45L4 16\" />",
 'link-2':"<path d=\"M9 17H7A5 5 0 0 1 7 7h2\" />\n  <path d=\"M15 7h2a5 5 0 1 1 0 10h-2\" />\n  <line x1=\"8\" x2=\"16\" y1=\"12\" y2=\"12\" />",
 'map-pin':"<path d=\"M20 10c0 4.993-5.539 10.193-7.399 11.799a1 1 0 0 1-1.202 0C9.539 20.193 4 14.993 4 10a8 8 0 0 1 16 0\" />\n  <circle cx=\"12\" cy=\"10\" r=\"3\" />",
 'messages-square':"<path d=\"M14 9a2 2 0 0 1-2 2H6l-4 4V4a2 2 0 0 1 2-2h8a2 2 0 0 1 2 2z\" />\n  <path d=\"M18 9h2a2 2 0 0 1 2 2v11l-4-4h-6a2 2 0 0 1-2-2v-1\" />",
 'message-square':"<path d=\"M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z\" />",
 'monitor':"<rect width=\"20\" height=\"14\" x=\"2\" y=\"3\" rx=\"2\" />\n  <line x1=\"8\" x2=\"16\" y1=\"21\" y2=\"21\" />\n  <line x1=\"12\" x2=\"12\" y1=\"17\" y2=\"21\" />",
 'moon':"<path d=\"M12 3a6 6 0 0 0 9 9 9 9 0 1 1-9-9Z\" />",
 'mouse-pointer-2':"<path d=\"M4.037 4.688a.495.495 0 0 1 .651-.651l16 6.5a.5.5 0 0 1-.063.947l-6.124 1.58a2 2 0 0 0-1.438 1.435l-1.579 6.126a.5.5 0 0 1-.947.063z\" />",
 'panels-top-left':"<rect width=\"18\" height=\"18\" x=\"3\" y=\"3\" rx=\"2\" />\n  <path d=\"M3 9h18\" />\n  <path d=\"M9 21V9\" />",
 'pen-line':"<path d=\"M12 20h9\" />\n  <path d=\"M16.376 3.622a1 1 0 0 1 3.002 3.002L7.368 18.635a2 2 0 0 1-.855.506l-2.872.838a.5.5 0 0 1-.62-.62l.838-2.872a2 2 0 0 1 .506-.854z\" />",
 'radio':"<path d=\"M4.9 19.1C1 15.2 1 8.8 4.9 4.9\" />\n  <path d=\"M7.8 16.2c-2.3-2.3-2.3-6.1 0-8.5\" />\n  <circle cx=\"12\" cy=\"12\" r=\"2\" />\n  <path d=\"M16.2 7.8c2.3 2.3 2.3 6.1 0 8.5\" />\n  <path d=\"M19.1 4.9C23 8.8 23 15.1 19.1 19\" />",
 'rotate-ccw':"<path d=\"M3 12a9 9 0 1 0 9-9 9.75 9.75 0 0 0-6.74 2.74L3 8\" />\n  <path d=\"M3 3v5h5\" />",
 'rows-2':"<rect width=\"18\" height=\"18\" x=\"3\" y=\"3\" rx=\"2\" />\n  <path d=\"M3 12h18\" />",
 'shield-check':"<path d=\"M20 13c0 5-3.5 7.5-7.66 8.95a1 1 0 0 1-.67-.01C7.5 20.5 4 18 4 13V6a1 1 0 0 1 1-1c2 0 4.5-1.2 6.24-2.72a1.17 1.17 0 0 1 1.52 0C14.51 3.81 17 5 19 5a1 1 0 0 1 1 1z\" />\n  <path d=\"m9 12 2 2 4-4\" />",
 'sparkles':"<path d=\"M9.937 15.5A2 2 0 0 0 8.5 14.063l-6.135-1.582a.5.5 0 0 1 0-.962L8.5 9.936A2 2 0 0 0 9.937 8.5l1.582-6.135a.5.5 0 0 1 .963 0L14.063 8.5A2 2 0 0 0 15.5 9.937l6.135 1.581a.5.5 0 0 1 0 .964L15.5 14.063a2 2 0 0 0-1.437 1.437l-1.582 6.135a.5.5 0 0 1-.963 0z\" />\n  <path d=\"M20 3v4\" />\n  <path d=\"M22 5h-4\" />\n  <path d=\"M4 17v2\" />\n  <path d=\"M5 18H3\" />",
 'sun':"<circle cx=\"12\" cy=\"12\" r=\"4\" />\n  <path d=\"M12 2v2\" />\n  <path d=\"M12 20v2\" />\n  <path d=\"m4.93 4.93 1.41 1.41\" />\n  <path d=\"m17.66 17.66 1.41 1.41\" />\n  <path d=\"M2 12h2\" />\n  <path d=\"M20 12h2\" />\n  <path d=\"m6.34 17.66-1.41 1.41\" />\n  <path d=\"m19.07 4.93-1.41 1.41\" />",
 'terminal':"<polyline points=\"4 17 10 11 4 5\" />\n  <line x1=\"12\" x2=\"20\" y1=\"19\" y2=\"19\" />",
 'users':"<path d=\"M16 21v-2a4 4 0 0 0-4-4H6a4 4 0 0 0-4 4v2\" />\n  <circle cx=\"9\" cy=\"7\" r=\"4\" />\n  <path d=\"M22 21v-2a4 4 0 0 0-3-3.87\" />\n  <path d=\"M16 3.13a4 4 0 0 1 0 7.75\" />"
};
const esc=s=>String(s??'').replace(/[<>"&']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
const ico=(n,s=18)=>`<svg width="${s}" height="${s}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${glyphs[n]}</svg>`;
const btn=(a,t,c='',extra='')=>`<button type="button" class="${c}" data-step="${a}" ${extra}>${t}</button>`;
const icon=(a,n,t)=>btn(a,ico(n,17),'icon',`aria-label="${t}" title="${t}"`);
const next=(label='Продолжить',a='next')=>btn(a,label+ico('arrow-right',18),'primary');
const names={solo:'На этом Mac',team:'Пригласить коллегу',join:'По приглашению'};
const routes={internet:'Через интернет',private:'Частная сеть',relay:'Свой сервер'};
const types={later:'Пока без ИИ',cli:'Приложение на Mac',local:'Локальная модель',api:'Через API'};

const themes={auto:'Авто',light:'Светлая',dark:'Тёмная'};
const state={goal:'solo',page:'goal',route:'private',helper:'later',done:false,noMotion:false,identity:'',optin:false};
const lesson=window.createAtlasLesson({app,esc,ico,brand,t,state,go,changeTheme,persist,finishLesson});
let prefs,problem='',busy=false,existing=!!options.existing,ready,draft='',plan,request,preview,modelId='',projectId='';
let revision=0,writing,queued,failed,last='';
let languageWrite=Promise.resolve();
const themeSelect=document.createElement('select');
for(const key of ['system','light','dark'])themeSelect.add(new Option(key,key));
function readTheme(){
 window.atlasAppearance.bind(themeSelect);
 state.theme=themeSelect.value==='system'?'auto':themeSelect.value;
}
function changeTheme(mode){
 themeSelect.value=mode==='auto'?'system':mode;
 themeSelect.dispatchEvent(new Event('change'));
 state.theme=mode;
}

// Whitelist what is safe to resume. Never save a token, a wish or a model response.
function snapshot(){
 const page=({external:'advisor',review:'advisor',advice:'advisor',result:'finish'})[state.page]||state.page;
 const value={version:1,goal:state.goal,route:state.route,helper:state.helper,page,done:state.done};
 if(state.exercise){
  const {scene,note,team,choice}=state.exercise;
  value.lesson={scene,note,team,choice};
 }
 if(state.result)value.result=state.result;
 return value;
}
function warn(){
 if(!failed||!app.open||app.querySelector('.introFailure'))return;
 const alert=document.createElement('div');
 alert.className='introFailure';alert.setAttribute('role','alert');
 alert.innerHTML=`<span>Ход настройки не сохранён. Проверьте последнюю копию на этом Mac.</span>${btn('reload','Загрузить с диска','assist')}`;
 app.append(alert);
}
async function flush(){
 try{
  while(queued){
   const value=queued;
   queued=null;
   await languageWrite;
   const response=await window.atlasHost.api('intro',{value,rev:revision});
   revision=response.rev;
  }
 }catch{failed=true;warn()}
 finally{writing=null}
}
function persist(){
 if(failed)return warn();
 const value=snapshot(),key=JSON.stringify(value);
 if(key===last)return;
 last=key;queued=value;
 writing||=flush();
}
async function settings(){
 prefs=await team('settings');
 if(!prefs.models.some(m=>m.id===modelId))modelId=prefs.models[0]?.id||'';
 readTheme();
}
async function restore(){
 const [{value,rev}]=await Promise.all([window.atlasHost.api('intro'),settings()]);
 revision=rev;failed=false;last='';queued=null;
 Object.assign(state,{page:value?.page||'goal',goal:value?.goal||'solo',route:value?.route||(prefs.cloudflare?.can_host?'internet':'private'),
  helper:value?.helper||'later',done:value?.done??existing,identity:prefs.profile.name==='Этот Mac'?'':prefs.profile.name,
  noMotion:prefs.profile.reduce==='always',optin:false,result:value?.result,exercise:null});
 if(!services.team)state.goal='solo';
 if(!services.assistants){
  if(['helpers','advisor','review','external','advice'].includes(state.page))state.page='goal';
  state.helper='later';
 }
 if(value?.lesson){
  lesson.reset();
  Object.assign(state.exercise,value.lesson,{sample:false});
  if(state.exercise.scene==='analyze')state.exercise.started=Date.now();
 }
 if(state.page==='finish'&&!state.result)state.page='goal';
 return value;
}
function fail(message){
 problem=message;
 let issue=app.querySelector('.issue');
 if(!issue){
  issue=document.createElement('div');issue.className='issue';issue.setAttribute('role','alert');
  (app.querySelector('.pane')||app).append(issue);
 }
 if(issue){issue.textContent=message;issue.scrollIntoView({block:'nearest'})}
}
function choice(key,val,title,desc,symbol){
 const on=state[key]===val;
 return btn(key+':'+val,`<i>${ico(symbol,21)}</i><span><strong>${title}</strong><small>${desc}</small></span><em>${on?ico('check',13):''}</em>`,'choice'+(on?' chosen':''),`aria-pressed="${on}"`)
}
function check(k,t,s=''){
 return `<label class="check"><input type="checkbox" data-bool="${k}" ${state[k]?'checked':''}><span>${t}${s?`<small>${s}</small>`:''}</span></label>`
}
const heading=(h,t='')=>`<h1 tabindex="-1">${h}</h1>${t?`<p class="lead">${t}</p>`:''}`;
const note=(s,icon='circle-help')=>`<div class="note">${ico(icon,16)}<span>${s}</span></div>`;
const row=(k,v)=>`<div class="row"><span>${k}</span><strong>${esc(v)}</strong></div>`;
function profile(){
 return `<label class="inputlabel">Как вас называть?<input maxlength="80" autocomplete="off" id="intro-name" value="${esc(state.identity)}" placeholder="Например, Никита"><small>${state.goal==='solo'?'Можно оставить пустым. Имя понадобится, если вы поделитесь проектом.':'Это имя коллега увидит в обсуждениях и рядом с курсором.'}</small></label>`;
}
function appearance(){
 return `<div class="appearance"><strong>Оформление</strong>${Object.entries(themes).map(([v,n])=>btn('theme:'+v,ico({auto:'monitor',light:'sun',dark:'moon'}[v],15)+n,state.theme===v?'on':'',`aria-pressed="${state.theme===v}"`)).join('')}</div>`
}
const controls=(n='Продолжить',a='next')=>`<div class="issue" role="alert">${esc(problem)}</div><div class="intro-controls">${btn('back',ico('arrow-left',16)+'Назад','plain')}${next(n,a)}</div>`;
function brand(){
 return `<div class="brand"><svg width="35" height="32" viewBox="0 0 38 34" fill="none" stroke="currentColor" stroke-width="2.6" stroke-linejoin="round" stroke-linecap="round" aria-hidden="true"><path d="M2 25 13 6l6 10L25 6l11 19-11-3-6 7-6-7-11 3Zm11-3 6-6 6 6M13 6v16M25 6v16"/></svg>Атлас</div>`;
}
function poster(step){
 const copy=['advisor','external'].includes(state.page)?['Расскажите,<br>как вы работаете.','Помощник предложит настройки. Последнее слово за вами.']:step===0?['От макета<br>до решения.','Проверьте две версии интерфейса, обсудите разницу и выберите, что пойдёт в код.']:step===2?['Второе<br>мнение.','Спросите одного помощника или сравните два ответа на один вопрос. Вы решаете, что им показать.']:state.goal==='solo'?['Ваше место<br>для проб.','Откройте HTML, попробуйте другой вариант и сохраните решение. Всё это можно делать без сети.']:state.goal==='team'?['Одна доска<br>на двоих.','Поделитесь только нужным проектом. У каждого останутся свои настройки и подключения.']:['Вместе<br>на доске.','Сверьте приглашение с коллегой, чтобы открыть общую копию на этом Mac.'];
 return `<div class="poster"><canvas aria-hidden="true"></canvas>${brand()}<div class="statement"><h2>${copy[0]}</h2><p>${copy[1]}</p></div></div>`
}
function steps(n){
 const titles=['Пространство','Настройка',...(services.assistants?['Помощники']:[]),'Практика'];
 if(!services.assistants&&n===3)n--;
 return `<div class="progressbar" aria-label="Шаг ${n+1} из ${titles.length}">${titles.map((t,i)=>`<span class="${i<n?'past':n===i?'now':''}" ${n===i?'aria-current="step"':''}><b>${i<n?ico('check',13):i+1}</b><span>${t}</span></span>`).join('<i></i>')}</div>`
}
function goal(){
 return heading('Как будете работать?','Начните с того, что нужно сейчас. Позже можно сменить режим или подключить коллегу.')+
 `<div class="choices">${choice('goal','solo','На этом Mac','Личные проекты без сервера и аккаунта.','laptop')}
 ${services.team?choice('goal','team','Пригласить коллегу','Создать общий проект и работать вдвоём.','users'):''}
 ${services.team?choice('goal','join','У меня есть приглашение','Открыть проект по ссылке от коллеги.','link-2'):''}</div>
 <div class="startActions">${next('Настроить вручную')}${services.assistants&&services.team?btn('advisor',ico('sparkles',17)+'Настроить с ИИ','assist'):''}</div>
 <p class="fine">${ico('circle-play',15)} В конце попробуем Атлас на учебном проекте.</p>`
}
const samples=['Работаю один, без сети и без ИИ','Мы в разных странах и часто работаем в разное время','Коллега прислал ссылку на проект'];

const literal=value=>`<span data-no-i18n>${esc(value)}</span>`;
function picker(id,title,items,selected){
 return `<label class="line">${title}<select id="${id}" data-no-i18n>${items.map(([id,text])=>`<option value="${esc(id)}" ${id===selected?'selected':''}>${esc(text)}</option>`).join('')}</select></label>`;
}
function advisor(){
 return heading('Что вам нужно от Атласа?','Опишите задачу своими словами или выберите пример. Проверьте предложение перед применением.')+
 `<label class="inputlabel">Ваша задача<textarea maxlength="1200" rows="3" id="wish" data-no-i18n placeholder="${esc(t('Например, нас двое, хотим работать из разных стран без своего сервера…'))}">${esc(draft)}</textarea></label>
 <div class="suggestions">${samples.map((s,i)=>btn('sample:'+i,s)).join('')}</div>
 <div class="aidetails"><strong>${ico('sparkles',15)} Помощник настройки</strong>
 <p>Понадобится только описание задачи. Не указывайте пароли, ключи или ссылки.</p>
 ${prefs.models.length?picker('intro-model','Подключение',prefs.models.map(m=>[m.id,m.name+' · '+m.model]),modelId):''}
 ${btn('add',ico('link-2',15)+'Подключить помощника','plain')}</div>
 ${prefs.models.length?btn('external',ico('arrow-up-right',15)+'Через свой ИИ','plain edit')+controls('Проверить запрос','prepare'):controls('Через свой ИИ','external')}`;
}
const promptText='Подбери режим Атласа по моей задаче. Если нужно, уточни, есть ли приглашение, работаем ли одновременно и есть ли свой сервер. Верни только JSON с полями goal (solo — один на Mac, team — приглашу коллегу, join — есть приглашение), route (internet — проба без сервера, private — одна частная сеть, relay — свой сервер Linux), helper (later — пока без ИИ, cli — подписка, api — по API, local — Ollama), theme (auto, light или dark). По умолчанию helper=later и theme=auto. Не запрашивай ключи или ссылки. Моя задача: ';
const promptEn='Choose Atlas settings for my workflow. Return only JSON containing goal (solo for one Mac, team to invite someone, join to accept an invitation), route (internet for a trial without a server, private for a single private network, relay for my own Linux server), helper (later for no assistant, cli for a subscription, api for API access, local for Ollama), theme (auto, light or dark). Default to helper=later and theme=auto. Do not request links or secrets. My task: ';
const promptBody=()=>(window.atlasLanguage.lang==='en'?promptEn:promptText)+draft.trim();
function external(){
 return heading('Через свой ИИ','Скопируйте запрос в привычный чат, получите JSON и вставьте его сюда. Мы покажем настройки до применения.')+
 `<div class="aidetails"><strong>${ico('message-square')} Ваш запрос</strong><p>${literal(draft)}</p><details><summary>Посмотреть полный текст</summary><p>${literal(promptBody())}</p></details>
 ${btn('copy',ico('file-code-2',15)+'Скопировать запрос','assist')}</div>
 <label class="inputlabel">Ответ помощника<textarea id="intro-json" maxlength="2048" rows="3" placeholder="Вставьте ответ в формате JSON"></textarea></label>
 ${controls('Проверить ответ','parse')}`;
}
async function copy(){
 try{
  await navigator.clipboard.writeText(promptBody());
  app.querySelector('[data-step=copy]').textContent=t('Скопировано');
 }catch{
  const details=app.querySelector('details');
  details.open=true;
  const r=document.createRange(),selection=getSelection();
  r.selectNodeContents(details.querySelector('p'));selection.removeAllRanges();selection.addRange(r);
  fail('Скопируйте выделенный текст с помощью ⌘C.');
 }
}
function review(){
 return heading('Проверьте запрос','Помощник получит эту задачу и правила выбора настроек. Проекты, переписка и приглашения в запрос не входят.')+
 `<div class="proposal"><h3>${ico('sparkles')} ${literal(preview.name)}</h3>
 <p>${literal(preview.text)}</p>
 <div class="row"><span>Модель</span><strong>${literal(preview.model)}</strong></div>
 <div class="row"><span>Получатель</span><strong>${literal(preview.destination)}</strong></div></div>`+
 note(preview.external?'Запрос уйдёт во внешний сервис. Возможны расходы по вашему тарифу.':'Запрос получит локальный сервис на этом Mac.','shield-check')+
 controls('Отправить один запрос','confirm');
}
function validatePlan(value){
 const allowed={goal:names,route:routes,helper:types,theme:themes};
 if(!value||typeof value!=='object'||!Object.hasOwn(value,'goal')||Object.entries(value).some(([k,v])=>!Object.hasOwn(allowed,k)||typeof v!=='string'||!Object.hasOwn(allowed[k],v))){
  return fail('Неизвестный параметр. Проверьте ответ. Разрешены только режим, связь, помощник и тема.');
 }
 plan={goal:value.goal,route:value.route||'private',helper:value.helper||'later',theme:value.theme||state.theme};
 go('advice');
}
function parse(){
 let value;
 try{value=JSON.parse(app.querySelector('#intro-json').value.trim().replace(/^\x60{3}(?:json)?/i,'').replace(/\x60{3}$/,''))}
 catch{return fail('Нужен JSON. Попросите помощника вернуть только объект.')}
 validatePlan(value);
}
function advice(){
 const rationale={
  private:'Оба Mac в одной сети или связаны через VPN.',
  relay:'Можно работать в разное время. Нужен Linux-сервер.',
  internet:'Оба онлайн. Без статического IP и настройки роутера.'
 };
 return heading('Проверьте предложение',plan.goal==='team'?rationale[plan.route]:plan.goal==='solo'?'Личные проекты без сервера и аккаунта.':'Открыть проект по ссылке от коллеги.')+
 `<div class="proposal"><h3>${ico('sparkles',18)} Рекомендация ИИ</h3>
 ${row('Работа',names[plan.goal])}${plan.goal==='team'?row('Связь',routes[plan.route]):''}${row('Помощники',types[plan.helper])}${row('Оформление',themes[plan.theme])}</div>
 ${note('ИИ не выдаёт права и не включает сеть. Вы подтвердите подключения отдельно.','shield-check')}
 ${btn('edit','Изменить вручную','plain edit')}${controls('Принять план','accept')}`;
}
function safePrompt(){
 if(!draft.trim())return fail('Опишите задачу или выберите один из примеров.');
 if(/atlas:|:\/\/|(?:sk-|gh[pousr]_|github_pat_)[a-z0-9]|(?:password|пароль|api.?key|token|ключ)\s*[:=]|bearer\s+\S|-----BEGIN .*PRIVATE/i.test(draft)){
  return fail('Уберите ссылки, ключи и пароли. Достаточно описать, как вы работаете.');
 }
 return true;
}
async function prepare(){
 if(!safePrompt())return;
 request={model:modelId,text:draft.trim(),language:window.atlasLanguage.lang};
 preview=await team('setup_plan',request);
 go('review');
}
async function confirmRequest(){
 const confirm=preview.confirm;
 preview=null;
 try{
  const response=await team('setup_plan',{...request,confirm});
  validatePlan(response.plan);
 }catch(error){go('advisor');throw error}
}

const motion=()=>check('noMotion','Уменьшить движение','Сократить анимации при переключении экранов.');
function service(){
 if(state.route==='internet'&&prefs.cloudflare?.can_host)return 'cloudflare';
 if(state.route==='internet')return prefs.internet?.running&&prefs.internet.url;
 if(state.route==='private')return prefs.direct.running&&prefs.direct.url;
 return prefs.servers.find(s=>s.owner&&!s.direct&&!s.internet&&!s.cloudflare&&!window.atlasPreferences.internet.isCloudflare(s.url))?.url;
}
function teamControls(label,action){
 return `<div class="issue" role="alert">${esc(problem)}</div><div class="intro-controls">
 ${btn('back',ico('arrow-left',16)+'Назад','plain')}
 ${btn('defer',state.page==='connect'&&service()&&state.goal==='team'?'Продолжить':'Подключить позже','plain')}
 ${next(label,action)}</div>`;
}
function configure(){
 if(state.goal==='solo')return heading('Ваше пространство','Проекты будут храниться на этом Mac. Если позже решите поработать вдвоём, можно поделиться отдельной копией.')+profile()+appearance()+
 motion()+note('Интернет не нужен. Вы сможете открывать свои HTML-файлы и сравнивать версии без регистрации.','laptop')+controls();
 if(state.goal==='join')return heading('Войти по приглашению','Вставьте ссылку от коллеги на следующем шаге. Сверьте четыре слова по телефону. Если слова не совпадут, отклоните приглашение.')+
 profile()+note('Приглашение открывает только один проект. Роль назначает владелец.','link-2')+teamControls('Вставить приглашение','join');
 const projects=prefs.projects.filter(p=>!p.role);
 if(!projects.some(p=>p.board===projectId))projectId=projects[0]?.board||'';
 const ready=!!service();
 const share=projects.length?picker('intro-project','Личный проект',projects.map(p=>[p.board,p.title]),projectId)+
 note('Выберите права коллеги перед созданием ссылки. Он получит отдельную общую копию.','shield-check'):
 note('После урока создайте проект и выберите «Пригласить коллегу». Там можно будет дать право просмотра или редактирования.','users');
 const setupLabel=state.route==='relay'?'Привязать сервер':state.route==='private'?'Настроить сеть':'Разрешить связь';
 return heading('Как связать два Mac?','Выберите, когда вы будете в сети. Проекты, которыми вы не делитесь, останутся личными.')+
 `<div class="choices">${prefs.cloudflare?.can_host
  ?choice('route','internet','Через Cloudflare','Оба Mac в сети. Проект передаётся в зашифрованном виде.','globe')
  :choice('route','internet','Через интернет · пробный режим','Оба онлайн. Без статического IP и настройки роутера.','globe')}
 ${choice('route','relay','Через свой сервер','Можно работать в разное время. Нужен Linux-сервер.','box')}
 ${choice('route','private','В частной сети','Оба Mac в одной сети или связаны через VPN.','radio')}</div>

 ${service()==='cloudflare'?`<div class="tokenBox">${share}</div>`:
 ready?`<div class="tokenBox"><div class="pairTitle">${ico('circle-check')} Канал настроен</div>${share}${btn('service','Управление связью','plain')}</div>`:
 state.route==='internet'?check('optin','Разрешить связь через публичные узлы iroh','Узлы видят адреса, время и объём передачи. Данные шифруются. Атлас будет восстанавливать связь при запуске, пока вы не отключите её в настройках.'):
 state.route==='relay'?note('Нужны адрес и одноразовый код владельца. Как их получить, покажем на следующем шаге.','terminal'):
 note('Атлас использует только выбранную сеть. Оба приложения должны быть открыты.','radio')}
 ${profile()}${ready&&!projects.length?controls():teamControls(ready?'Состав и права':setupLabel,ready?'share':'configure')}`;
}
const helperKind=m=>({codex:'cli',claude:'cli',ollama:'local',openai:'api',anthropic:'api'})[m.kind];
function helpers(){
 const kind=state.helper;
 const connected=prefs.models.find(m=>helperKind(m)===kind);
 const info={
  cli:'Войдите в программу на этом Mac. Атлас использует ваш сеанс.',
  local:'Запустите Ollama на Mac и установите модель. Адрес службы можно проверить в настройках.',
  api:'Проверьте адрес сервиса и введите ключ в форме подключения. Атлас загрузит список моделей.'
 };
 const configs=kind==='later'?note('Обучение пройдёт на готовых ответах. Для работы без ИИ ничего устанавливать не нужно.','circle-play'):
 `<div class="tokenBox"><small>${connected?literal(connected.name+' · '+connected.model):info[kind]}</small>
 ${connected?btn('add',ico('link-2',16)+'Добавить подключение','assist'):''}</div>`;
 return heading('Добавить помощника?','Это необязательно. Можно подключить его позже в настройках проекта.')+
 `<div class="helpergrid">${[['later','Пока без ИИ','Продолжить сразу','arrow-right'],['cli','По подписке','Codex или Claude Code','terminal'],['api','По ключу API','Внешний сервис','globe'],['local','Локально','Ollama на этом Mac','laptop']].map(([v,n,s,i])=>choice('helper',v,n,s,i)).join('')}</div>
 ${configs}
 ${prefs.models.length?`<div class="line"><small>Подключено на этом Mac</small>${btn('models',ico('sparkles',15)+String(prefs.models.length)+' · Управление','plain')}</div>`:''}
 ${kind==='later'?'':note('Доступ к файлам и запросы от коллеги разрешаются отдельно для каждого проекта.','shield-check')}
 ${kind==='later'||connected?controls('Проверить настройки'):teamControls('Добавить подключение','add')}`;
}
function recap(){
 const rows=[['goal','Режим',names[state.goal]],['connect','Профиль',state.identity||'Этот Mac']];
 if(state.goal==='team')rows.push(['connect','Канал',service()==='cloudflare'?'Cloudflare':service()?routes[state.route]:'Подключить позже']);
 if(services.assistants)rows.push(['helpers','Помощники',prefs.models.length?String(prefs.models.length):'Пока без ИИ']);
 return heading('Всё верно?','Проверьте выбор перед практикой. Настройки сохранятся на этом Mac.')+
 `<div class="recap">${rows.map(([k,label,value])=>btn('change:'+k,`<span>${label}</span><b ${label==='Профиль'&&state.identity?'data-no-i18n':''}>${esc(value)}</b>${ico('pen-line',15)}`,'change',`title="${t('Изменить')} · ${t(label)}"`)).join('')}</div>
 ${appearance()}${state.goal==='solo'?'':motion()}
 ${note('В учебном проекте вы поможете Лене выбрать подпись для кнопки. Попробуете сравнение, метки и разбор с двумя ИИ. Свои файлы не нужны.','circle-play')}
 ${controls(state.exercise?'Вернуться к уроку':'Сохранить и попробовать','begin')}`;
}
function finishLesson(r){
 state.result={note:r.note,choice:r.choice,team:r.team};
 state.done=true;state.exercise=null;
 go('finish');notify();
}
function finish(){
 return `<i class="graduated">${ico('check',28)}</i>`+
 heading('Можно начинать.','В «Диалогах» найдите обсуждение, в «Задачах» откройте нужный экран. Кнопка слева вверху вернёт к вопросу. Учебное решение осталось в «Пульсе».')+
 `<div class="recap">${row('Рабочее пространство',names[state.goal])}${row('Ваш выбор',state.result.choice?'B · Скачать PDF':'A · Продолжить')}${row('Помощники',prefs.models.length||'Пока без ИИ')}</div>
 ${state.goal==='team'?note('В личном проекте выберите «Пригласить коллегу». Сверьте состав копии, роль и четыре слова.','users'):''}
 <div class="intro-controls">${btn('result','Посмотреть решение','plain')}${next('Открыть проекты','home')}</div>
 <div class="startActions">${btn('create','Создать проект','assist')}${btn('import','Открыть папку','assist')}</div>`;
}
function result(){
 return heading('Пульс · Экспорт отчёта','Ваш комментарий к кнопке B и решение из последнего урока.')+
 lesson.result(state.result)+
 `<div class="intro-controls">${btn('repeat',ico('rotate-ccw',16)+'Пройти ещё раз','plain')}${next('Открыть проекты','home')}</div>`;
}

const scenes={goal,advisor,external,review,advice,connect:configure,helpers,recap,finish,result};
let canvasTimer;
function draw(){
 const node=app.querySelector('.poster canvas');if(!node)return;
 const box=node.getBoundingClientRect();if(!box.width)return;
 const pixel=Math.min(2,window.devicePixelRatio||1);
 node.width=Math.round(pixel*box.width);node.height=Math.round(pixel*box.height);
 window.drawAtlasIntro(node,{dark:dark(),goal:['advisor','external'].includes(state.page)?'ai':state.goal});
}

function paint(focus){
 if(!app.open)return;
 lesson.pause();
 if(!focus)app.scrollTop=0;
 app.classList.toggle('still',state.noMotion);
 const {page}=state;
 if(page==='learn'){
  lesson.show();warn();return;
 }
 const final=page==='finish'||page==='result',k=({connect:1,helpers:2,recap:3})[page]||0;
 const top=`<div class="sideTop">
 <select data-atlas-language aria-label="Язык интерфейса">
 <option value="system">Как в системе</option><option value="ru" data-no-i18n>Русский</option><option value="en">English</option></select>
 <div>${state.done&&!final?btn('home','В проекты','plain'):''}${icon('cycle',dark()?'sun':'moon','Сменить тему')}</div></div>`;
 const scroll=focus?(app.querySelector('.formBox')?.scrollTop||0):0;
 app.innerHTML=`<div class="outer">${poster(k)}<div class="formBox">${top}<div class="formBody">${final?'':steps(k)}<section class="pane ${focus?'':'enter'}">${scenes[page]()}<div class="introStatus" role="status"></div></section></div><div class="footSpace"></div></div></div>`;
 app.querySelector('[data-atlas-language]').value=window.atlasLanguage.mode;
 draw();warn();
 app.querySelector('.formBox').scrollTop=scroll;
 const origin=focus&&[...app.querySelectorAll('[data-step]')].find(x=>x.dataset.step===focus);
 (origin||app.querySelector('h1'))?.focus({preventScroll:true});
}
function go(page){
 if(page==='helpers'&&!services.assistants)page='recap';
 state.page=page;problem='';
 if(page!=='review'){request=null;preview=null}
 if(page==='learn'&&!state.exercise)lesson.reset();
 paint();persist();
}
function back(){
 const previous={advisor:'goal',external:'advisor',review:'advisor',advice:'advisor',connect:'goal',helpers:'connect',recap:services.assistants?'helpers':'connect',learn:'recap',result:'finish'};
 if(previous[state.page])go(previous[state.page]);
}
async function saveProfile(){
 const change={};
 const name=state.identity||'Этот Mac';
 if(prefs.profile.name!==name)change.name=name;
 if(state.noMotion!==(prefs.profile.reduce==='always'))change.reduce=state.noMotion?'always':'system';
 if(!Object.keys(change).length)return;
 await team('profile',change);
 Object.assign(prefs.profile,change);
 window.dispatchEvent(new CustomEvent('atlas-preferences',{detail:prefs.profile}));
}
async function configureService(){
 if(state.route!=='internet')return servicePanel();
 if(!state.optin)return fail('Разрешите пробную связь или выберите «Подключить позже».');
 await team('internet_start',{consent:true,host:true});
 state.optin=false;await settings();paint();
}
function servicePanel(){
 return window.atlasPreferences.open(({internet:'internet',private:'direct',relay:'servers'})[state.route]);
}
async function close(action){
 if(!state.done)return;
 await writing;
 if(failed)return warn();
 lesson.pause();app.close();app.replaceChildren();
 draft='';preview=null;request=null;plan=null;state.optin=false;
 notify();options.home?.();
 if(action==='create')options.create?.();
 if(action==='import')options.importFolder?.();
}
function afterSetup(){
 if(app.open&&state.page==='connect')go('helpers');
}
async function handle(action){
 const [a,v]=action.split(':');
 if(a==='goal'||a==='route'||a==='helper'){
  if(state[a]!==v)state.optin=false;
  state[a]=v;problem='';paint(action);persist();return;
 }
 if(a==='back')return back();
 if(a==='cycle'||a==='theme'){changeTheme(v||(dark()?'light':'dark'));paint(action);return}
 if(a==='advisor')return go('advisor');
 if(a==='sample'){
  draft=t(samples[Number(v)]);const input=app.querySelector('#wish');
  input.value=draft;input.focus();problem='';app.querySelector('.issue').textContent='';return;
 }
 if(a==='external'){if(safePrompt())go('external');return}
 if(a==='copy')return copy();
 if(a==='parse')return parse();
 if(a==='prepare')return prepare();
 if(a==='confirm')return confirmRequest();
 if(a==='edit'||a==='change')return go(v||'goal');
 if(a==='accept'){
  Object.assign(state,{goal:plan.goal,route:plan.route,helper:plan.helper,optin:false});
  changeTheme(plan.theme);return go('connect');
 }
 if(a==='add')return window.atlasPreferences.open('model','',{setupKind:({local:'ollama',api:'openai'})[state.helper]||'codex'});
 if(a==='models')return window.atlasPreferences.open('helpers');
 if(a==='service')return servicePanel();
 if(a==='configure')return configureService();
 if(a==='join'||a==='share'){
  await saveProfile();
  // Connecting may leave a device awaiting approval. Continue setup without claiming access.

  if(a==='join')return window.atlasConnect.open('join','',{afterSetup});
  const project=prefs.projects.find(p=>p.board===projectId&&!p.role);
  if(!project||!service())return fail('Сначала подключите канал и выберите личный проект.');
  return window.atlasConnect.open('share',project.board,{path:project.path,server:service(),afterSetup});
 }
 if(a==='next'||a==='defer'){
  if(state.page==='connect'){
   state.optin=false;await saveProfile();
  }
  if(a==='defer'&&state.page==='helpers')state.helper='later';
  return go(({goal:'connect',connect:'helpers',helpers:'recap'})[state.page]);
 }
 if(a==='begin'){
  await saveProfile();
  if(state.exercise)state.exercise.team=state.goal!=='solo';
  return go('learn');
 }
 if(a==='repeat'){lesson.reset();return go('learn')}
 if(a==='result')return go('result');
 if(['home','create','import'].includes(a))return close(a);
 if(a==='reload'){
  await restore();paint();
 }
}
async function run(action,trigger){
 if(busy)return;
 busy=true;app.setAttribute('aria-busy','true');
 trigger?.setAttribute('aria-disabled','true');
 const status=app.querySelector('.introStatus');
 if(action==='confirm'&&status)status.textContent=t('Помощник подбирает настройки…');
 try{await handle(action)}
 catch(error){fail(error.message)}
 finally{
  trigger?.removeAttribute('aria-disabled');
  busy=false;app.removeAttribute('aria-busy');if(status)status.textContent='';
 }
}
app.addEventListener('keydown',e=>e.stopPropagation());
app.addEventListener('cancel',e=>{
 e.preventDefault();
 if(busy)return;
 if(state.done)run('home');
 else back();
});
app.addEventListener('click',e=>{
 const button=e.target.closest('button[data-step]');
 if(button)run(button.dataset.step,button);
});
app.addEventListener('input',e=>{
 const el=e.target;
 if(el.id==='intro-name')state.identity=el.value.trim();
 if(el.id==='wish')draft=el.value;
 if(el.dataset.bool){
  state[el.dataset.bool]=el.checked;
  app.classList.toggle('still',state.noMotion);
 }
 const issue=app.querySelector('.issue');
 if(issue)issue.textContent='';
});
app.addEventListener('change',e=>{
 const el=e.target;
 if(el.id==='intro-model')modelId=el.value;
 if(el.id==='intro-project')projectId=el.value;
 if(el.matches('[data-atlas-language]')){
  const language=el.value;
  // A slow first save must not overwrite a later choice when the window reopens.
  languageWrite=languageWrite.then(()=>team('profile',{language})).catch(error=>fail(error.message));
  window.atlasLanguage.set(language);
  if(state.exercise?.sample)state.exercise.note=t('Теперь сразу понятно, какой файл я получу.');
  if(state.page==='review')go('advisor');
  else if(['advisor','external','recap'].includes(state.page))paint('external');
 }
});
document.addEventListener('close',async e=>{
 if(window.atlasPagePaused||!services.lessons||!app.open||!['atlasPreferences','atlasConnect'].includes(e.target.id))return;
 try{
  const before=prefs;
  await settings();
  if(!app.open||document.querySelector('#atlasPreferences[open],#atlasConnect[open]'))return;
  const added=prefs.models.find(m=>!before.models.some(old=>old.id===m.id));
  if(added){
   modelId=added.id;
   if(state.page==='helpers'){state.helper=helperKind(added);persist();}
  }
  if(before.profile.name!==prefs.profile.name)state.identity=prefs.profile.name;
  if(before.profile.reduce!==prefs.profile.reduce)state.noMotion=prefs.profile.reduce==='always';
  paint(added?'next':state.page==='connect'?'defer':'add');
 }catch(error){fail(error.message)}
},true);
window.addEventListener('resize',()=>{
 if(!app.open||window.atlasPagePaused)return;
 clearTimeout(canvasTimer);canvasTimer=setTimeout(draw,90);
});
function reconcile(){
 if(!services.lessons||window.atlasPagePaused){
  clearTimeout(canvasTimer);lesson.pause();return;
 }
 if(!app.open)return;
 if(state.page==='learn'){lesson.resume();return;}
 for(const control of app.querySelectorAll('[data-step]')){
  const step=control.dataset.step;
  if(['goal:team','goal:join','join','share','configure'].includes(step))control.hidden=!services.team;
  if(['add','models','advisor','change:helpers'].includes(step))control.hidden=!services.assistants;
 }
}
addEventListener('atlas-services-changed',reconcile);
addEventListener('atlas-page-paused',reconcile);
new MutationObserver(()=>{if(app.open)draw()}).observe(document.documentElement,{attributes:true,attributeFilter:['data-atlas-color']});

function present(){
 if(!services.lessons||window.atlasPagePaused)return;
 if(!app.open)app.showModal();
 paint();
}
async function boot(){
 try{
  const value=await restore();
  if(!services.lessons||window.atlasPagePaused)return;
  let migrated=false;
  try{migrated=JSON.parse(localStorage.getItem('atlas-intro-v1'))?.done===true}catch{}
  if(!value&&migrated)state.done=true;
  if(invitation){
   if(!state.done){
    state.goal='join';state.page='connect';present();persist();
   }
   await window.atlasConnect.open('join','',{link:invitation,afterSetup:state.done?null:afterSetup});
   invitation=null;
  }else if(!state.done&&!invited&&!location.hash&&!document.querySelector('dialog[open]'))present();
  notify();
 }catch{
  if(services.lessons&&!window.atlasPagePaused&&(!!invitation||!existing&&!invited)&&!document.querySelector('dialog[open]')){
   app.showModal();
   app.innerHTML=`<div class="introFailure" role="alert">Не удалось загрузить настройки этого Mac. ${btn('reload','Повторить','assist')}</div>`;
  }
 }
}
function start({hasProjects}={}){
 if(!ready){
  existing=hasProjects??existing;
  ready=boot();
 }
 return ready;
}
async function open(mode){
 if(!services.lessons||window.atlasPagePaused)return;
 await start();
 if(app.open)return;
 await writing;
 await restore();
 if(mode==='result'&&state.result)state.page='result';
 else if(mode==='learn'||mode==='lesson'){
  if(!state.exercise)lesson.reset();
  state.page='learn';
 }else state.page='goal';
 present();
}
if(typeof options.existing==='boolean')start();
return {start,open,hasResult:()=>!!state.result,completed:()=>state.done};
};
