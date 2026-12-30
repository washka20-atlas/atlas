'use strict';
// A writer and a second assistant run on separate isolated profiles, over a real local relay.
const assert=require('node:assert/strict');
const fs=require('node:fs/promises');
const http=require('node:http');
const {createHash,randomUUID}=require('node:crypto');
const {once}=require('node:events');
const path=require('node:path');
const os=require('node:os');
const {client,configuredLibrary,services}=require('./clients.cjs');
const pw=require(process.env.ATLAS_PLAYWRIGHT||'playwright');
const engine=process.env.ATLAS_ENGINE||'chromium';
const button=(root,name)=>root.getByRole('button',{name,exact:true});
const shot=async(p,id)=>{
  if(!process.env.ATLAS_SHOTS)return;
  await p.evaluate(()=>document.fonts.ready);
  await p.screenshot({path:path.join(process.env.ATLAS_SHOTS,engine+'-'+id+'.png'),animations:'disabled'});
};
const pause=ms=>new Promise(resolve=>setTimeout(resolve,ms));
async function until(user,board,ready){
  const limit=Date.now()+14000;
  while(Date.now()<limit){
    const state=await user.team('state',{board});
    if(ready(state))return state;
    await pause(125);
  }
  throw Error('Нет изменений в общем проекте');
}
const base=`<!doctype html><meta charset="utf-8"><style>
  *{box-sizing:border-box}body{margin:0;color:#142e33;background:#fbfaf7;font:15px system-ui}
  header{height:248px;position:relative;background:#214742;color:white;overflow:hidden}
  svg{position:absolute;width:100%;height:100%}header strong{position:absolute;left:22px;top:22px;font-size:21px}
  h1{font-size:35px;position:absolute;left:21px;bottom:15px;margin:0;letter-spacing:-.05em}
  main{padding:21px}small{color:#35695f;background:#e6eeea;padding:6px 9px;border-radius:8px}
  h2{margin:26px 0 7px;font-size:20px}p{margin:0;color:#476567;font-size:14px;line-height:1.55}
  section{margin-top:22px;display:grid;grid-template-columns:repeat(3,1fr);gap:10px}
  section span{padding:12px;border:1px solid #dfe4e1;border-radius:9px}section span:first-child{background:#e5efeb;border-color:#629a90}
  footer{position:fixed;bottom:0;left:0;right:0;border-top:1px solid #d9e3de;padding:19px 21px;display:flex;align-items:center;gap:15px}
  footer strong{font-size:20px}button{flex:1;background:#17423b;color:white;border:0;border-radius:12px;font:550 16px system-ui;height:52px}
  </style><header><svg viewBox="0 0 390 248" preserveAspectRatio="xMidYMid slice">
    <defs><linearGradient id="sky" x2="0" y2="1"><stop stop-color="#418995"/><stop offset=".62" stop-color="#f0d7ae"/><stop offset="1" stop-color="#bc816b"/></linearGradient></defs>
    <path d="M0 0h390v248H0z" fill="url(#sky)"/><circle fill="#ffefc2" cx="285" cy="94" r="44"/>
    <path fill="#75989a" d="M0 147l120-73 49 12 35 40 56-23 61 47 69-69v167H0"/>
    <path fill="#3c7576" d="M0 72l68 45 45 2 110 64 42-11 110-96 15 20v152H0"/>
    <path fill="#1e5553" d="M0 112l140 62 100 8L390 129v119H0"/>
    <path fill="#a5beb3" d="M0 181h295l-126 18 143 7-307 30 55-29z"/>
    <path fill="#153d3b" d="M0 158l105 40 90 2-54 9 112 3-99 22 161-30 75-38v82H0"/>
  </svg><strong>nord.</strong><h1>Лофотены</h1></header>
  <main><small>7 дней</small> &nbsp; <small>Норвегия</small><h2>Путешествие к фьордам</h2>
  <p>Прогулки вдоль скал, рыбацкие деревни и ночёвка в доме на берегу.</p>
  <section><span>12 июл</span><span>19 июл</span><span>26 июл</span></section></main>`;
const original=base+'<footer><button>Выбрать дату</button></footer>';
const price=base+'<footer><div><strong>84 900 ₽</strong><p>за человека</p></div><button>К датам</button></footer>';
async function fixture(a,b,relay,url){
  await Promise.all([configuredLibrary(a.origin),configuredLibrary(b.origin)]);
  await a.team('profile',{name:'Никита',language:'ru'});
  await b.team('profile',{name:'Лена',language:'ru'});
  const id=randomUUID(),title='Nord · Поездки';
  const screens=[{id:'one',title:'Маршрут',file:'one.html',width:390,height:610}];
  await a.api('items?id='+id,{rev:0,value:{id,title,kind:'board',count:1,time:Date.now(),
    package:{key:id,schema:1,name:title,screens,files:{'one.html':original}}}});
  const pair=JSON.parse(relay.pair());await a.team('pair',pair);
  const {board,link}=await a.team('share',{board:id,role:'editor',server:pair.url});
  const pending=await b.team('join',{link});
  const {room}=await until(a,board,s=>s.room.pending);
  await a.team('accept',{board,device:room.pending,words:pending.words});
  await until(b,board,s=>s.room.state==='active');
  await a.team('rules',{board,accept:'both',develop:'both'});
  for(const [user,name,model] of [[a,'Дизайнер','writer'],[b,'Критик','reader']]){
    const {id}=await user.team('model_save',{config:{kind:'openai',name,model,url}});
    await user.team('permission',{board,model:id,policy:{initiator:'team',reply:'allow',variant:'allow'}});
  }
  for(const u of [a,b])await until(u,board,s=>s.models.length===2&&s.rules.accept==='both');
  return {board,id};
}
async function place(p){
  await p.locator('#stage').focus();
  await p.keyboard.press('c');
  const frame=p.locator('.card[data-id=one] .viewport iframe').first();
  await frame.waitFor();
  const r=await frame.boundingBox();
  await p.mouse.click(r.x+r.width*.73,r.y+r.height*.922);
  await p.locator('.live-thread').waitFor();
}
async function submit(p,prompt,mode='beside'){
  const card=p.locator('.live-thread');
  await card.locator('textarea').fill(prompt);
  if(mode==='reply'){
    await button(card,'Сделать вариант').waitFor();
    await shot(p,'direct-live');
    await button(card,'Ответить').click();
    assert.equal(await p.getByRole('dialog').count(),0);
    return;
  }
  const dialog=p.locator('.at-ask');
  if(mode==='inplace'){
    await button(card,'Ещё').click();
    await dialog.getByLabel('Действие',{exact:true}).selectOption(mode);
  }else{
    assert.equal(await card.locator('select.live-placement').inputValue(),'beside');
    await card.locator('.live-submit').click();
  }
  await dialog.waitFor();
  assert.equal(await dialog.getByLabel('Действие',{exact:true}).inputValue(),mode==='beside'?'variant':mode);
  await button(dialog,'Проверить запрос').click();
  await button(dialog,mode==='inplace'?'Изменить на месте':'Отправить запрос').click();
  await dialog.waitFor({state:'hidden'});
  assert.equal(await p.locator('body').getAttribute('data-mode'),'canvas');
}
async function checkThread(p){
  await p.waitForFunction(()=>{
    const thread=document.querySelector('.live-thread'),box=thread.getBoundingClientRect();
    const top=document.querySelector('#stage').getBoundingClientRect().top;
    const bottom=document.querySelector('#stage .controls').getBoundingClientRect().top;
    const accessible=node=>{
      const r=node.getBoundingClientRect();
      return node.contains(document.elementFromPoint(r.x+r.width/2,r.y+r.height/2));
    };
    const feed=thread.querySelector('.live-feed');
    return box.top>=top&&box.bottom<bottom&&box.left>=0&&box.right<=innerWidth&&
      thread.scrollWidth<=thread.clientWidth&&feed.clientHeight>0&&feed.scrollHeight-feed.scrollTop-feed.clientHeight<2&&
      accessible(thread.querySelector('.live-submit'))&&accessible(thread.querySelector('.live-head .live-actions>button:last-child'));
  });
}
async function reviewNote(p,user,id){
  const path='/index.html?item='+id;
  await user.team('profile',{comment_position:'edge',show_resolved:false});
  const review=await user.api('review',{action:'comment',id,path,title:'Nord · Поездки',screen_id:'one',
    file:'one.html',screen_title:'Маршрут',selector:'h1',label:'Лофотены · '+('Маршрут').repeat(15),x:.2,y:.32,
    sha256:createHash('sha256').update(original).digest('hex'),text:'Уточнить название маршрута'});
  const note=review.comments[0].id;
  const thread=async()=>(await user.team('state',{board:id})).noteThreads[note];
  await p.goto(user.origin+path);
  const card=p.locator('.live-thread');
  await p.locator('.review-pin').click();
  await card.getByText('Уточнить название маршрута').waitFor();
  assert.equal(await thread(),undefined);
  await card.locator('textarea').fill('Вернусь к названию');
  await button(card,'Завершить обсуждение').click();
  await button(card,'Возобновить обсуждение').waitFor();
  await p.locator('.review-pin').waitFor({state:'hidden'});
  const value=await user.team('thread',{board:id,id:await thread()});
  assert.ok(value.closed);
  assert.deepEqual(value.replies.map(r=>r.resolution),['closed']);
  await button(card,'Возобновить обсуждение').click();
  await card.locator('textarea').waitFor();
  assert.equal(await card.locator('textarea').inputValue(),'Вернусь к названию');
  await button(card,'Закрыть окно').click();
  await p.locator('.review-pin').waitFor();
  const root=await thread();
  for(let i=1;i<=41;i++)await user.team('message',{board:id,thread:root,text:'Ответ '+i});
  await p.locator('.review-pin').click();
  await card.getByText('Ответ 41',{exact:true}).waitFor();
  await checkThread(p);
  await shot(p,'history');
  await user.team('message',{board:id,thread:root,text:'Последний ответ'});
  await card.getByText('Последний ответ').waitFor();
  await button(card,'Показать предыдущие').click();
  await card.getByText('Ответ 1',{exact:true}).waitFor();
}
async function scenario(p,q,a,b,board,control){
  for(const [page,user] of [[p,a],[q,b]]){
    await page.goto(user.origin+'/index.html?item='+board);
    await page.locator('.live-roster .live-avatar.peer').waitFor();
    await page.locator('#navtoggle[aria-expanded=true]').click();
    await page.locator('#fit').click();
    await page.waitForFunction(()=>!document.getElementById('world').getAnimations().length);
  }
  await q.bringToFront();await place(q);
  const own=p.locator('.live-thread'),other=q.locator('.live-thread');
  const firstText='Сколько стоит поездка? Покажем цену за человека у кнопки?';
  await other.locator('textarea').fill(firstText);
  await q.keyboard.press('Escape');
  await other.waitFor({state:'hidden'});
  await place(q);
  assert.equal(await other.locator('textarea').inputValue(),firstText);
  await other.locator('.live-submit').click();
  await other.getByText(/^Сколько стоит/).waitFor();
  await other.locator('textarea').fill('Вернусь к этому вопросу');
  await button(other,'Перенести ветку влево').click();
  await button(other,'Перенести ветку вправо').waitFor();
  await checkThread(q);
  assert.ok((await other.boundingBox()).x<100);
  await shot(q,'left');
  await button(other,'Закрыть окно').click();
  await other.waitFor({state:'hidden'});
  await q.locator('.ws-point').first().click();
  assert.equal(await other.locator('textarea').inputValue(),'Вернусь к этому вопросу');
  await other.locator('textarea').fill('');
  await p.bringToFront();
  const pin=p.locator('.board-markers[data-screen=one] .ws-point');
  const transform=()=>p.locator('#world').evaluate(n=>n.style.transform);
  const initialCamera=await transform();
  await pin.click();
  await own.getByText(/^Сколько стоит/).waitFor();
  await button(own,'Упомянуть участника').click();
  await p.getByRole('listbox',{name:'Кого упомянуть'}).waitFor();
  await p.keyboard.press('Escape');
  await p.getByRole('listbox',{name:'Кого упомянуть'}).waitFor({state:'hidden'});
  await own.locator('textarea').waitFor();
  await button(own,'Упомянуть участника').click();
  await p.getByRole('option',{name:/Оба.*Два помощника/}).click();
  assert.match(await own.locator('textarea').inputValue(),/@Дизайнер.*@Критик|@Критик.*@Дизайнер/);
  await button(own,'Запустить двоих').waitFor();
  await own.locator('textarea').fill('@Лена, да, так проще сравнить даты.');
  await p.keyboard.press('Enter');
  await own.getByText('@Лена',{exact:true}).waitFor();
  await checkThread(p);
  await shot(p,'reply');
  const prompt='@Дизайнер добавь цену рядом с кнопкой. @Критик проверь узкий экран.';
  await own.locator('textarea').fill(prompt);
  await button(own,'Запустить двоих').waitFor();
  await checkThread(p);
  await shot(p,'thread');
  await submit(p,prompt);
  await own.locator('.live-job').nth(1).waitFor();
  await p.locator('.live-preview iframe').waitFor();
  await p.locator('.live-agent span').nth(1).waitFor();
  await p.locator('#mode-jobs .ws-number').filter({hasText:/^1$/}).waitFor();
  await p.locator('#world.draft-focus .draft-source[data-id=one]').waitFor();
  assert.equal(await p.locator('.live-preview iframe').getAttribute('sandbox'),'');
  assert.equal(await p.locator('.live-preview iframe').count(),1);
  assert.ok(!(await p.locator('.live-preview iframe').getAttribute('srcdoc')).includes('private analysis'));
  assert.equal(await p.locator('.card').count(),1);
  const remote=await until(b,board,s=>s.activity.length===2);
  assert.ok(remote.activity.every(item=>item.anchor.point));
  const remoteWriter=remote.activity.find(a=>!a.local);
  assert.deepEqual(await b.team('live',{board,job:remoteWriter.job,after:0}),{revision:0,chars:0});
  assert.equal(remote.pins.length,1);
  assert.equal(await q.locator('.live-preview iframe').count(),0);
  await p.waitForFunction(()=>!document.getElementById('world').getAnimations().length);
  const labels=await p.locator('.live-agent span').evaluateAll(nodes=>nodes.map(node=>{
    const view=node.closest('.viewport').getBoundingClientRect(),r=node.getBoundingClientRect();
    return {x:r.x,y:r.y,right:r.right,bottom:r.bottom,
      space:Math.min(r.left-view.left,view.right-r.right,r.top-view.top,view.bottom-r.bottom)};
  }));
  assert.equal(labels.length,2);
  assert.ok(labels.every(r=>r.space>=3),JSON.stringify(labels));
  const [first,second]=labels;
  assert.ok(first.right<=second.x||second.right<=first.x||first.bottom<=second.y||second.bottom<=first.y);
  await p.frameLocator('.live-preview iframe').getByRole('button',{name:'К датам'}).waitFor();
  await shot(p,'working');
  await button(own,'Закрыть окно').click();
  assert.equal(await pin.getAttribute('aria-expanded'),'false');
  assert.equal(await transform(),initialCamera);
  assert.equal(await p.locator('.live-preview iframe').count(),0);
  await p.locator('#world:not(.draft-focus)').waitFor({state:'attached'});
  await pin.click();
  await p.locator('.live-preview iframe').waitFor();
  for(const [width,height] of [[540,730],[390,700],[1440,910]]){
    await p.setViewportSize({width,height});
    await p.waitForFunction(()=>{
      const view=document.querySelector('.live-preview');
      const panel=view.getBoundingClientRect(),frame=view.querySelector('iframe').getBoundingClientRect();
      return frame.width>0&&frame.height>0&&frame.top>=panel.top&&frame.bottom<=panel.bottom&&
        frame.left>=panel.left&&frame.right<=panel.right;
    });
    if(width===540)await shot(p,'draft-narrow');
  }
  await p.mouse.move(260,300);
  await p.mouse.wheel(0,20);
  await p.locator('#world:not(.draft-focus)').waitFor({state:'attached'});
  await button(p,'Пауза просмотра').click();
  await button(p,'Продолжить просмотр').click();
  await own.getByRole('button',{name:'Следить'}).first().click();
  await own.getByRole('button',{name:'Перестать следить'}).waitFor();
  control.finish();
  await own.getByText('Вариант готов').waitFor();
  await own.getByText('На узком экране кнопка помещается.').waitFor();
  await p.locator('.live-preview iframe').waitFor({state:'detached'});
  await own.locator('.ws-choice').nth(1).waitFor();
  await p.locator('.card[data-id=one-v2]').waitFor();
  await shot(p,'choice');
  await button(own,'Сравнить варианты').click();
  await p.locator('#compareView[open]').waitFor();
  await p.locator('#closeCompare').click();
  await own.locator('.ws-choice').last().click();
  await q.bringToFront();
  await other.locator('.ws-choice').first().click();
  await other.getByText('Голоса разделились').waitFor();
  await q.locator('#mode-jobs').click();
  const queue=q.locator('#atlasTasks');
  const row=queue.locator('.aq-request');
  await row.getByText('Голоса разделились').waitFor();
  assert.equal(await row.count(),1);
  assert.equal(await row.locator('.aq-status').count(),2);
  await queue.getByText('На узком экране кнопка помещается.').waitFor();
  await queue.locator('.ws-choice[data-choice="one-v2"]:enabled').click();
  await row.getByText('Принят B').waitFor();
  await queue.getByText('Вариант утверждён').waitFor();
  await button(queue,'Сравнить на холсте').waitFor();
  await queue.locator('.aq-screen').nth(1).waitFor();
  await shot(q,'task-approved');
  await q.locator('#mode-canvas').click();
  await q.locator('.ws-point').first().click();
  await other.getByText('Принято вдвоём · B').waitFor();
  await q.locator('.card.live-approved[data-live-pair=B]').waitFor();
  await shot(q,'approved');
  await other.locator('textarea').fill('После согласования оставим эту цену');
  await b.team('profile',{comment_style:'warm',show_resolved:false});
  await q.locator('html[data-comment-style=warm]').waitFor();
  await checkThread(q);
  await shot(q,'warm');
  await button(other,'Завершить обсуждение').click();
  await other.locator('.live-status').waitFor();
  await q.locator('.ws-point').waitFor({state:'hidden'});
  await button(other,'Возобновить обсуждение').waitFor();
  await shot(q,'resolved');
  await p.bringToFront();
  await own.locator('.live-status').waitFor();
  await own.locator(':scope > .live-action').click();
  await own.locator('textarea').waitFor();
  await q.bringToFront();
  await other.locator('textarea').waitFor();
  await q.locator('.ws-point').waitFor();
  assert.equal(await other.locator('textarea').inputValue(),'После согласования оставим эту цену');
  await p.bringToFront();
  await submit(p,'Что теперь @Дизайнер посоветуешь?','reply');
  await own.getByText('Оставил бы кнопку внизу.').waitFor();
  const {feed}=await a.team('state',{board});
  assert.equal(feed.filter(e=>e.kind==='message'&&!e.thread).length,1);
  assert.ok(feed.filter(e=>['ask','answer','proposal'].includes(e.kind)).every(e=>e.thread===remote.pins[0].id));
  await button(own,'Закрыть окно').click();
  await pin.click();
  await own.getByText('Оставил бы кнопку внизу.').waitFor();
  await p.setViewportSize({width:540,height:730});
  await checkThread(p);
  await shot(p,'narrow');
  await p.setViewportSize({width:320,height:500});
  await checkThread(p);
  await button(own,'Перенести ветку вверх').click();
  await button(own,'Перенести ветку вниз').waitFor();
  await checkThread(p);
  await shot(p,'small');
  await p.setViewportSize({width:568,height:360});
  await checkThread(p);
  await shot(p,'short');
  await p.setViewportSize({width:1440,height:910});
  await button(own,'Закрыть окно').click();
  await p.locator('#fit').click();await p.waitForFunction(()=>!document.getElementById('world').getAnimations().length);
  await place(p);
  await submit(p,'@Дизайнер обнови цену на текущем экране','inplace');
  await own.getByText('Экран обновлён').waitFor();
  await button(own,'Закрыть окно').click();
  await p.reload();
  await p.locator('.ws-point.is-past').last().click();
  await own.getByText('Обсуждение прошлой версии').waitFor();
  await button(own,'До и после').click();
  await p.locator('#compareView[open]').waitFor();
  await p.frameLocator('#comparePanes iframe').first().getByRole('button',{name:'Выбрать дату'}).waitFor();
  await p.frameLocator('#comparePanes iframe').last().getByRole('button',{name:'К датам'}).waitFor();
  await shot(p,'before-after');
  await p.locator('#closeCompare').click();
  await button(own,'Открыть в диалогах').click();
  await button(p.locator('.at-feed'),'Вернуть исходный').click();
  await button(p.locator('.team-dialog[open]'),'Вернуть исходный').click();
  await p.getByText('Исходный экран восстановлен.',{exact:true}).waitFor();
  const result=await a.api('items?id='+board);
  assert.equal(result.value.package.screens.length,2);
  assert.equal(result.value.package.files['one.html'],original);
  assert.equal((await a.api('backups')).enabled,false);
  const versions=await a.api('project',{action:'list',board_id:board,path:'/index.html?item='+board});
  assert.ok(versions.some(v=>v.kind==='inplace'&&v.author==='Дизайнер'));
  for(const mode of ['jobs','canvas','chat']){
    if(mode!=='jobs'){
      await p.goto(a.origin+'/index.html?item='+board);
      await p.locator('#mode-canvas').waitFor();
    }
    await p.locator('#mode-'+mode).click();
    if(mode==='jobs'){
      await p.locator('.aq-request').first().click();
      await p.waitForFunction(()=>{
        const frame=document.querySelector('.aq-cover iframe');
        if(!frame||!frame.style.transform)return false;
        const r=frame.getBoundingClientRect(),box=frame.parentElement.getBoundingClientRect();
        return r.height>0&&r.top>=box.top-1&&r.bottom<=box.bottom+1&&r.left>=box.left-1&&r.right<=box.right+1;
      });
    }
    await button(p,'К проектам').click();
    await p.getByRole('heading',{name:'Проекты',exact:true}).waitFor();
    assert.equal(new URLSearchParams(new URL(p.url()).hash.slice(1)).get('section'),'home');
  }
}
(async()=>{
  const temp=await fs.realpath(await fs.mkdtemp(path.join(process.env.ATLAS_CHECK_DIR||os.tmpdir(),'atlas-board-')));
  let relay,a,b,browser,p,q;
  const errors=[],calls=[];
  let finish;
  const gate=new Promise(resolve=>{finish=resolve;});
  const provider=http.createServer(async(req,res)=>{
    let body='';
    for await(const part of req)body+=part;
    const {messages,stream,model}=JSON.parse(body);
    calls.push(model);
    if(stream){
      res.writeHead(200,{'Content-Type':'text/event-stream'});
      const send=delta=>res.write('data: '+JSON.stringify({choices:[{index:0,delta}]})+'\n\n');
      send({reasoning_content:'private analysis'});
      send({content:price.slice(0,-9)});
      await gate;
      send({content:price.slice(-9)});
      res.end('data: {"choices":[{"index":0,"delta":{},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n');
    }else{
      if(model==='reader')await gate;
      res.writeHead(200,{'Content-Type':'application/json'});
      const content=model==='reader'?'На узком экране кнопка помещается.':'Оставил бы кнопку внизу.';
      res.end(JSON.stringify({choices:[{message:{content}}]}));
    }
  });
  let board,id;
  try{
    provider.listen(0,'127.0.0.1');await once(provider,'listening');
    relay=await services(temp);await relay.start();
    a=await client(path.join(temp,'a'));b=await client(path.join(temp,'b'));
    ({board,id}=await fixture(a,b,relay,'http://127.0.0.1:'+provider.address().port+'/v1'));
    browser=await pw[engine].launch({headless:true,executablePath:process.env.ATLAS_EXECUTABLE||undefined});
    const options={locale:'ru-RU',viewport:{width:1440,height:910},reducedMotion:'reduce'};
    p=await browser.newPage({...options,colorScheme:'dark'});
    q=await browser.newPage({...options,colorScheme:'light'});
    for(const page of [p,q]){
      page.setDefaultTimeout(12800);
      page.on('pageerror',e=>errors.push(e.message));
    }
    await scenario(p,q,a,b,board,{finish});
    await reviewNote(p,a,id);
    assert.equal(calls.length,4);
    await button(p.locator('.live-thread'),'Закрыть окно').click();
    const previous=await a.team('state',{board:id});
    const writer=previous.models.find(m=>m.model==='writer');
    await a.team('permission',{board:id,model:writer.id,policy:{reply:'allow',variant:'allow'}});
    if(await p.locator('#navtoggle').getAttribute('aria-expanded')==='true')await p.locator('#navtoggle').click();
    await p.locator('#fit').click();
    await p.waitForFunction(()=>!document.getElementById('world').getAnimations().length);
    await place(p);
    const card=p.locator('.live-thread');
    await card.getByRole('textbox',{name:'Комментарий',exact:true}).fill('@Дизайнер Достаточно ли заметна цена?');
    await button(card,'Ответить').waitFor();
    await p.setViewportSize({width:320,height:500});
    const choice=button(card,'Сделать вариант');
    await choice.waitFor();
    assert.ok(await card.evaluate(node=>node.scrollWidth<=node.clientWidth+1));
    await shot(p,'quick-small');
    await choice.click();
    await card.getByText('Вариант готов',{exact:true}).waitFor();
    const after=await a.team('state',{board:id});
    const request=after.feed.find(e=>e.kind==='ask');
    assert.equal(request.task,'variant');
    assert.equal(request.placement,'beside');
    assert.equal(after.jobs.length,previous.jobs.length+1);
    assert.equal(after.pins.length,previous.pins.length+1);
    assert.equal(after.feed.filter(e=>e.kind==='message'&&e.id===request.thread).length,1);
    assert.equal(after.feed.filter(e=>e.kind==='ask'&&e.thread===request.thread).length,1);
    assert.equal((await a.api('items?id='+id)).value.package.files['one.html'],original);
    await card.getByRole('textbox').fill('@Дизайнер Another idea?');
    await p.evaluate(()=>window.atlasLanguage.set('en'));
    await button(card,'Reply').waitFor();
    await button(card,'Create variant').waitFor();
    await button(card,'More').waitFor();
    await card.getByText('This Mac',{exact:true}).waitFor();
    await p.waitForFunction(()=>[...document.querySelectorAll('.live-thread .at-helper button')].every(b=>{
      const r=b.getBoundingClientRect();
      return b.contains(document.elementFromPoint(r.x+r.width/2,r.y+r.height/2));
    }));
    await shot(p,'quick-en');
    assert.deepEqual(errors,[]);
    assert.equal(calls.length,5);
    console.log('PASS',engine,'thread, drafts, review note, remote reader and writer, isolated preview, joint vote, in-place recovery and project return');
  }catch(err){
    if(p)await shot(p,'live-failed').catch(()=>{});
    if(q)await shot(q,'live-failed-peer').catch(()=>{});
    if(board)console.error(errors,calls,(await a.team('state',{board})).jobs.map(j=>[j.label,j.state,j.step]));
    throw err;
  }finally{
    finish();await browser?.close();
    await Promise.all([a?.stop(),b?.stop()]);
    await relay?.stop();provider.close();
    await fs.rm(temp,{recursive:true,force:true});
  }
})().catch(err=>{console.error(err);process.exitCode=1;});
