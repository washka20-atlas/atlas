'use strict';

// The example uses its own model. Nothing here enters the library, a shared feed or a provider.
window.createAtlasLesson=function({app,esc,ico,brand,t,state,go,changeTheme,persist,finishLesson}) {
function reportSample(version,mode='',flag=false){
 const a=version===0;
 const name=a?'Продолжить':'Скачать PDF';
 const hit=mode==='intro-target',target=hit?'button':'span';
 const call=hit?' type="button" data-lesson="place" aria-label="Поставить метку на кнопку Скачать PDF"':'';
 return `<div class="r-sheet" data-ver="${version}">
  <div class="r-top">${ico('activity',18)}<b>Пульс</b><span>/</span> Отчёты</div>
  <div class="r-content">
  <div class="r-title">Экспорт отчёта</div>
  <div class="r-doc"><span class="r-paper"><b>PDF</b><i></i><i></i><i></i></span>
   <div><strong>Сводка за неделю</strong><small>7 страниц · 1,4 МБ</small></div>
  </div>
  <div class="r-foot"><span>Отмена</span><${target} class="r-action ${mode}" ${call}>${name}${flag?'<i class="r-anchor" aria-label="Метка 1">1</i>':''}</${target}></div>
  </div></div>`
}

const lessonProject={
 pair:['Продолжить','Скачать PDF'],
 ask:'После нажатия сразу скачается отчёт. Какую подпись на кнопке оставим?',
 prompt:'Какая кнопка лучше объясняет, что файл скачается сразу?',
 opinions:['«Продолжить» в A похоже на переход к следующему шагу. Человек может не ожидать загрузки.','В B указаны и действие, и формат файла. До нажатия понятно, что скачается PDF.'],
 joint:'Предлагаем B. «Скачать PDF» сразу объясняет результат нажатия.'
};
const lessonPath=['intro','compare','aim','mark','discussion','analyze','choose','result'];
const guideInfo={
 intro:['Холст','Помогите Лене выбрать кнопку','Лена прислала два макета. Кнопка в обоих сразу скачивает отчёт. Сравните их в Атласе и решите, какая подпись понятнее.'],
 compare:['Холст','Изменилась только подпись','Лена заменила «Продолжить» на «Скачать PDF». Поставьте метку, чтобы привязать комментарий прямо к кнопке.'],
 aim:['Холст','Нажмите «Скачать PDF» в макете B','Так вы укажете Лене точное место. В учебном проекте файл не скачается.'],
 mark:['Холст','Объясните, что заметили','К метке можно прикрепить комментарий. Напишите свой или оставьте предложенный текст.'],
 discussion:['Диалоги','Попросите ИИ сравнить версии','Метка привела вас в диалог с Леной. Помощники получат ваш комментарий и оба макета. В уроке ответы бесплатны и подготовлены заранее.'],
 analyze:['Задачи','Как помощники сверяют ответы','Сначала каждый отвечает сам. Затем оба проверяют одну и ту же формулировку.'],
 choose:['Решение','Какой вариант оставите?','Какая подпись яснее говорит, что файл скачается сразу? Решение за вами. Код не изменится.'],
 result:['Решение','Ваш выбор сохранён','']
};
const pathGroup={intro:0,compare:1,aim:1,mark:1,discussion:2,analyze:3,choose:4,result:4};
function firstSession(){
 return {scene:'intro',note:t('Теперь сразу понятно, какой файл я получу.'),team:state.goal!=='solo',sample:true,started:0,choice:-1,checked:false};
}
let practiceTimer;
function isQuiet(){return state.noMotion||matchMedia('(prefers-reduced-motion: reduce)').matches}
const trBtn=(id,label,c='',param='')=>`<button type="button" class="${c}" data-lesson="${id}" ${param}>${label}</button>`;
const trMain=(id,label,glyph='arrow-right')=>trBtn(id,label+ico(glyph,17),'t-go');
const letter=v=>v?'B':'A';
function sceneTitle(scene,group){
 const parts=guideInfo[scene];
 const r=state.exercise,team=r.team;
 let title=parts[1],desc=parts[2];
 if(scene==='analyze'&&r.checked){
  title='У помощников есть общий ответ';desc='Оба подтвердили одну рекомендацию. Теперь последнее слово за вами.'
 }
 if(scene==='result'){
   const conflict=team&&r.choice===0;
   title=conflict?'Вы выбрали разные версии':team?'Вы с Леной выбрали B':'Вы выбрали '+letter(r.choice);
   desc=conflict?'Вы за A, Лена за B. У команды пока нет решения. Можно изменить голос или оставить вопрос открытым.':
    team?'В этом примере нужны два одинаковых голоса. Оба за B, поэтому решение принято.':
    'Это личный проект. Достаточно вашего голоса. Подпись «'+lessonProject.pair[r.choice]+'» сохранена в примере.';
 }
 return `<div class="t-copy"><span class="t-kicker">${ico(['panels-top-left','map-pin','messages-square','rows-2','check-check'][group],16)}${parts[0]} <span>·</span> ${group+1} из 5</span><h1 tabindex="-1">${title}</h1><p>${desc}</p></div>`
}
function demoCard(v,mode='',flag=false){
 const r=state.exercise,l=letter(v);
 const selected=r.choice===v&&r.scene==='result';
 return `<div class="demoCard ${v?'vB':'vA'} ${selected?'selected':''}" data-carry="frame-${l}"><div class="t-cap"><b>${l}</b> ${v?'Новый вариант':'Исходный вариант'}${flag?`<span class="t-registered">${ico('map-pin',13)} Метка 1</span>`:''}${selected?`<span class="t-registered">${ico('check',14)} Ваш выбор</span>`:''}</div><div class="example">${reportSample(v,mode,flag)}</div></div>`
}
function lessonAction(){
 const r=state.exercise,scene=r.scene;
 if(scene==='intro')return trMain('compare',ico('columns-2',17)+'Сравнить A и B');
 if(scene==='compare')return trBtn('aim',ico('map-pin',18)+'Поставить метку','t-go pulse');
 if(scene==='aim')return trBtn('compare','Отменить','t-secondary');
 if(scene==='analyze'&&r.checked)return trMain('choose','Перейти к выбору');
 if(scene==='result'){
  const conflict=r.team&&r.choice===0;
  return trBtn('choose','Изменить выбор','t-secondary')+trMain('finish',conflict?'Оставить открытым и завершить':'Завершить урок')
 }
 return ''
}
function notePanel(){
 return `<section class="t-panel t-note" data-carry="panel">
 <div class="t-note-tag">${ico('map-pin',16)} Метка 1 · Версия B</div>
 <label for="intro-note">Что написать Лене?</label>
 <textarea rows="3" maxlength="400" data-no-i18n id="intro-note" autocomplete="off" placeholder="${esc(t('Например, почему новая подпись понятнее?'))}">${esc(state.exercise.note)}</textarea>
 <div class="t-error" role="alert"></div>
 <div class="t-note-actions">${trBtn('aim','Назад','t-secondary')}${trBtn('post','Оставить комментарий '+ico('arrow-up',16),'t-go')}</div>
 </section>`
}
function tChat(){
 return `<section class="t-panel t-thread" data-carry="panel"><div class="t-note-tag">${ico('messages-square',17)} Диалоги · Экспорт отчёта</div>
 <div class="t-post"><span class="t-face">Л</span><div><b>Лена</b><p>${lessonProject.ask}</p></div></div>
 <div class="t-post"><span class="t-face you" data-no-i18n>${esc(Array.from(state.identity||t('Вы'))[0])}</span><div><b>Вы</b> <small>Метка 1 · B</small><p data-no-i18n>${esc(state.exercise.note)}</p></div></div>
 <div class="t-question"><b>Вопрос для GPT и Claude</b><p>${lessonProject.prompt}</p>
 <div class="t-note-actions">${trBtn('ask','Спросить двух ИИ '+ico('sparkles',16),'t-go')}<small>Учебные ответы<br>без отправки данных</small></div></div></section>`;
}
function tReview(){
 const people=['GPT','Claude'];
 return `<section class="t-panel t-models" data-carry="panel"><div class="t-note-tag">${ico('rows-2',16)} Задачи · Учебный разбор</div>
 <div class="t-responses">${people.map((p,i)=>`<div class="t-answer" data-model="${i}"><strong><i>${ico(i?'sparkles':'aperture',17)}</i> ${p} <span></span></strong><p></p></div>`).join('')}</div>
 <div class="t-verdict" role="status"><strong></strong><p></p></div></section>`
}
function showLesson(){

 state.exercise ||= firstSession();
 if(!lessonPath.includes(state.exercise.scene))state.exercise=firstSession();
 if(!app.querySelector('.lesson')){
  app.innerHTML=`<div class="lesson"><div class="t-header">
    <div>${brand()}<i></i><span>Учебный проект</span></div>
    <div class="t-road" aria-label="Ход обучения">${['Сравнение','Метка','Диалоги','Задачи','Решение'].map((name,i)=>`<span data-idx="${i}" title="${name}">${name}</span>`).join('')}<i></i></div>
    <div>${trBtn('setup','К настройкам','t-return')}${trBtn('skin',ico(document.documentElement.dataset.atlasColor==='dark'?'sun':'moon',17),'icon','aria-label="Сменить тему"')}</div>
   </div><div class="t-view"><section class="t-live" aria-live="polite"></section><div class="t-scene"></div><div class="t-actions"></div></div>
   <div class="t-status">${trBtn('prev',ico('arrow-left',15)+'Назад','t-secondary')}<span>${ico('flask-conical',15)} Пульс · Учебные данные</span>${trBtn('reset',ico('rotate-ccw',14)+'Сначала','t-secondary')}</div></div>`
 }
 drawLesson();
}
function lessonSwap(scene){
 clearTimeout(practiceTimer);
 state.exercise.scene=scene;persist();drawLesson();
}
function drawLesson(){
 clearTimeout(practiceTimer);
 const r=state.exercise,s=r.scene,g=pathGroup[s],hero=app.querySelector('.lesson');
 if(!hero)return;
 hero.querySelectorAll('.demoPointer').forEach(e=>e.remove());
 const isMoving=!isQuiet(),oldRects=new Map();
 if(isMoving)for(const e of hero.querySelectorAll('[data-carry]'))oldRects.set(e.dataset.carry,e.getBoundingClientRect());
 const actionStart=hero.querySelector('.t-actions .pulse')?.getBoundingClientRect();
 const mobile=matchMedia('(max-width:740px)').matches;
 hero.dataset.phase=s;
 const view=hero.querySelector('.t-view'),scene=hero.querySelector('.t-scene'),live=hero.querySelector('.t-live'),actions=hero.querySelector('.t-actions');
 hero.querySelector('.t-road').style.setProperty('--pos',g);
 for(const seg of hero.querySelectorAll('[data-idx]')){
  seg.classList.toggle('filled',Number(seg.dataset.idx)<=g);
  if(+seg.dataset.idx===g)seg.setAttribute('aria-current','step');else seg.removeAttribute('aria-current');
 }
 hero.querySelector('[data-lesson=prev]').disabled=s==='intro';
 live.innerHTML=sceneTitle(s,g);
 const pair=['compare','aim','choose','result'].includes(s);
 if(s==='intro')scene.innerHTML=`<div class="t-stack"><div class="backSheet"><b>B</b></div>${demoCard(0)}</div>`;
 else if(pair)scene.innerHTML=[0,1].map(v=>`<div class="t-side">${demoCard(v,s==='aim'&&v===1?'intro-target':s==='compare'?'diff':'',false)}
  ${s==='choose'?trBtn('select:'+v,'Выбрать '+letter(v),'t-vote'):''}
  ${s==='result'?`<div class="personal">${r.choice===v?'<span>Вы</span>':''}${r.team&&v===1?'<span>Лена</span>':''}</div>`:''}</div>`).join('');
 else if(s==='analyze')scene.innerHTML=tReview();
 else scene.innerHTML=demoCard(1,'',true)+(s==='mark'?notePanel():tChat());
 actions.innerHTML=lessonAction();
 if(s==='aim'){
  const dot=scene.querySelector('.intro-target');dot.setAttribute('aria-describedby','hit-text');live.querySelector('p').id='hit-text';
  if(isMoving&&actionStart){
   const b=dot.getBoundingClientRect(),cursor=document.createElement('span');
   cursor.className='demoPointer';cursor.setAttribute('aria-hidden','true');cursor.innerHTML=ico('mouse-pointer-2',25);
   const targetX=b.right-12,targetY=b.top+b.height*.63;
   cursor.style.left=targetX+'px';cursor.style.top=targetY+'px';hero.append(cursor);
   const mover=cursor.animate([
    {transform:`translate(${actionStart.right-24-targetX}px,${actionStart.top+16-targetY}px)`,opacity:0},
    {opacity:1,offset:.12},
    {transform:'translate(0,0)',opacity:1,offset:.65},
    {transform:'scale(.83)',opacity:1,offset:.76},
    {transform:'scale(1)',opacity:0}
   ],{duration:1060,easing:'cubic-bezier(.22,.62,.34,1)'});
   mover.onfinish=()=>cursor.remove();
  }
 }
 if(s==='analyze'){if(!r.started)r.started=Date.now();runAnalysis()}
 view.scrollTop=0;
 const h=live.querySelector('h1');
 h.focus({preventScroll:true});
 if(s==='mark'){
  const field=scene.querySelector('textarea');field.focus({preventScroll:true});field.select();
 }
 if(isMoving){
  for(const node of scene.querySelectorAll('[data-carry]')){
   const after=node.getBoundingClientRect(),before=oldRects.get(node.dataset.carry);
   if(before&&Math.abs(before.left-after.left)<1&&Math.abs(before.top-after.top)<1)continue;
   const frames=before&&after.width&&after.height&&before.width&&!mobile?
    [{transform:`translate(${before.left-after.left}px,${before.top-after.top}px) scale(${before.width/after.width},${before.height/after.height})`},{transform:'none'}]:
    [{opacity:.08,transform:'translateY(12px) scale(.978)'},{opacity:1,transform:'none'}];
   node.animate(frames,{duration:before?430:350,easing:'cubic-bezier(.17,.8,.24,1)'});
  }
  live.firstElementChild.animate([{transform:'translateY(7px)',opacity:.15},{transform:'translateY(0)',opacity:1}],{duration:270,easing:'ease-out'});
 }
}
function runAnalysis(){
 let previous=-1;
 const tick=()=>{
  const r=state.exercise;
  if(!app.open||state.page!=='learn'||r.scene!=='analyze')return;
  const age=Math.max(0,Date.now()-r.started);
  const phase=r.checked||isQuiet()?4:[650,1250,1970,2650].filter(d=>d<=age).length;
  if(previous!==phase){
   previous=phase;
   for(const e of app.querySelectorAll('[data-model]')){
    const i=+e.dataset.model,ready=phase>i,approved=phase>i+2;
    e.classList.toggle('complete',ready);
    e.querySelector('strong span').textContent=approved?'Согласен ✓':ready?'Ответ готов':'Сравнивает…';
    e.querySelector('p').textContent=ready?lessonProject.opinions[i]:'Читает обе версии и комментарий…';
   }
   const final=app.querySelector('.t-verdict');
   final.querySelector('strong').textContent=['Два независимых мнения','Два независимых мнения','Сверка формулировки','Один из двух подтвердил','Общий ответ · 2 из 2'][phase];
   final.querySelector('p').textContent=phase>1?lessonProject.joint:'После сравнения помощники проверят общий ответ.';
   final.classList.toggle('ready',phase===4);
   if(phase===4){
    r.checked=true;persist();
    app.querySelector('.t-live').innerHTML=sceneTitle('analyze',3);
    app.querySelector('.t-actions').innerHTML=lessonAction();
    return;
   }
  }
  practiceTimer=setTimeout(tick,100)
 };tick()
}
function lessonClick(key){
 const [a,v]=key.split(':'),r=state.exercise;
 if(a==='skin'){
  changeTheme(document.documentElement.dataset.atlasColor==='dark'?'light':'dark');
  app.querySelector('[data-lesson=skin]').innerHTML=ico(document.documentElement.dataset.atlasColor==='dark'?'sun':'moon',17);return
 }
 if(a==='setup'){go('recap');return}
 if(a==='reset'){if(r.scene!=='intro'&&r.note!==firstSession().note&&!confirm(t('Начать этот урок заново? Ваш учебный комментарий будет заменён примером.')))return;state.exercise=firstSession();lessonSwap('intro');return}
 if(a==='prev'){
   const next=lessonPath.indexOf(r.scene)-1;
   if(next>=0)lessonSwap(lessonPath[next]);return;
 }
 if(a==='compare'||a==='aim'||a==='choose')lessonSwap(a);
 if(a==='place')lessonSwap('mark');
 if(a==='post'){
   const field=app.querySelector('#intro-note');
   if(!field.value.trim()){app.querySelector('.t-error').textContent=t('Напишите комментарий к кнопке.');field.focus();return}
   r.note=field.value.trim();r.sample=false;lessonSwap('discussion')
 }
 if(a==='ask'){r.started=Date.now();r.checked=false;lessonSwap('analyze')}
 if(a==='select'){r.choice=Number(v);lessonSwap('result')}
 if(a==='finish'&&r.choice!==-1){
  finishLesson(r)
 }
}
app.addEventListener('click',e=>{
 if(state.page!=='learn')return;
 const target=e.target.closest('[data-lesson]');
 if(target){lessonClick(target.dataset.lesson);return}
 const example=e.target.closest('.example');
 if(!example)return;
 const s=state.exercise.scene;
 const nextAction=({intro:'compare',compare:'aim',aim:'place',mark:'post',discussion:'ask',choose:example.closest('.vA')?'select:0':'select:1'})[s];
 if(!nextAction)return;
 const focus=app.querySelector('[data-lesson="'+nextAction+'"]');
 focus.focus({preventScroll:true});focus.scrollIntoView({block:'nearest'});
 if(!isQuiet())focus.animate([{transform:'scale(1)'},{transform:'scale(1.055)'},{transform:'scale(1)'}],{duration:380,easing:'ease-in-out'});

});
app.addEventListener('input',e=>{if(e.target.id==='intro-note'&&state.page==='learn'){state.exercise.note=e.target.value;state.exercise.sample=false;persist();app.querySelector('.t-error').textContent=''}});
app.addEventListener('keydown',e=>{
 if(state.page!=='learn'||e.isComposing)return;
 if(e.key==='Escape'&&['mark','aim'].includes(state.exercise.scene)){e.preventDefault();e.stopPropagation();lessonClick('prev')}
 if(e.target.id==='intro-note'&&e.key==='Enter'&&(e.ctrlKey||e.metaKey)){e.preventDefault();lessonClick('post')}
});

function result(saved){
 const label=lessonProject.pair[saved.choice],pending=saved.team&&!saved.choice;
 return `<section class="summaryLesson">
    <div class="t-note-tag">${ico('map-pin',16)} Метка 1 · Версия B</div>
    <div class="t-post"><span class="t-face">Л</span><div><b>Лена</b><p>${lessonProject.ask}</p></div></div>
    <div class="t-post"><span class="t-face you" data-no-i18n>${esc(Array.from(state.identity||t('Вы'))[0])}</span><div><b>Вы</b><p data-no-i18n>${esc(saved.note)}</p></div></div>
    <details><summary>Два независимых мнения</summary>
     <div class="t-question"><b>GPT</b><p>${lessonProject.opinions[0]}</p></div>
     <div class="t-question"><b>Claude</b><p>${lessonProject.opinions[1]}</p></div>
    </details>
    <div class="t-verdict ready"><strong>Общий ответ · 2 из 2</strong><p>${lessonProject.joint}</p></div>
    <div class="row"><span>Ваш выбор</span><strong>${letter(saved.choice)} · ${label}</strong></div>
    ${saved.team?'<div class="row"><span>Лена</span><strong>B · Скачать PDF</strong></div>':''}
    <p>${pending?'Голоса разошлись. Вопрос остаётся открытым.':'Решение принято.'}</p>
  </section>`;
}
return {show:showLesson,result,reset(){state.exercise=firstSession()},pause(){clearTimeout(practiceTimer)},
 resume(){
  clearTimeout(practiceTimer);
  if(state.page==='learn'&&state.exercise?.scene==='analyze'&&!state.exercise.checked)runAnalysis();
 }};
};
