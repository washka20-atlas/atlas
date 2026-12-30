const assert=require('node:assert/strict');
const fs=require('node:fs/promises');
const http=require('node:http');
const {randomUUID}=require('node:crypto');
const {once}=require('node:events');
const path=require('node:path');
const os=require('node:os');
const {client,configuredLibrary,services}=require('./clients.cjs');
const pw=require(process.env.ATLAS_PLAYWRIGHT||'playwright');
const engine=process.env.ATLAS_ENGINE||'chromium';
const button=(root,name)=>root.getByRole('button',{name,exact:true});
// A closed dialog stays in the DOM until the browser delivers its close event.
const question=page=>page.getByRole('dialog',{name:'Спросить ИИ'}).and(page.locator('dialog[open]'));

async function until(user,board,ready){
  const limit=Date.now()+15000;
  while(Date.now()<limit){
    const state=await user.team('state',{board});
    if(ready(state))return state;
    await user.team('watch',{rev:state.rev});
  }
  throw Error('Нет изменений в общем проекте');
}

async function fixture(a,b,relay,url){
  await configuredLibrary(a.origin);
  await a.team('profile',{name:'Никита',language:'ru'});
  await b.team('profile',{name:'Лена',language:'ru'});
  const id=randomUUID(),title='Маршрут';
  const screens=[{id:'one',title:'Дата поездки',file:'one.html',width:390,height:570}];
  const files={'one.html':'<h1>Маршрут</h1><button>Выбрать дату</button>'};
  await a.api('items?id='+id,{rev:0,value:{id,title,kind:'board',count:1,time:Date.now(),
    package:{key:id,schema:1,name:title,screens,files}}});
  const pair=JSON.parse(relay.pair());await a.team('pair',pair);
  const {board,link}=await a.team('share',{board:id,role:'editor',server:pair.url});
  const pending=await b.team('join',{link});
  const {room}=await until(a,board,s=>s.room.pending);
  await a.team('accept',{board,device:room.pending,words:pending.words});
  await until(b,board,s=>s.room.state==='active');
  for(const [user,name,model] of [[a,'Редактор','edit'],[a,'Узкий экран','narrow'],[a,'Дизайнер','here'],
                                [b,'Дизайнер','peer'],[a,'Без прав','blocked']]){
    const {id}=await user.team('model_save',{config:{kind:'openai',name,model,url}});
    const right=model==='blocked'?'deny':'allow';
    await user.team('permission',{board,model:id,policy:{initiator:'team',reply:right,variant:right}});
  }
  await until(a,board,s=>s.models.some(m=>m.remote));
  return board;
}

async function shortcuts(page,area,input){
  const menu=page.getByRole('listbox',{name:'Кого упомянуть'});
  await input.fill('Пример lena@Редактор');
  assert.equal(await menu.count(),0);
  await input.fill('Пример lena@Редактор и');
  await button(area,'Выберите помощника').click();
  await menu.getByRole('option',{name:/Лена/}).click();
  assert.equal((await input.inputValue()).trim(),'Пример lena@Редактор и @Лена');
  await input.press('Enter');
  const message=page.getByRole('article').filter({hasText:'Пример lena@Редактор и @Лена'});
  await button(message,'Обсудить').click();
  await button(page,'К общему чату').waitFor();
  await input.fill('К кому обратиться @');
  await menu.getByRole('option',{name:/Без прав/,disabled:true}).waitFor();
  await input.press('Escape');
  await menu.waitFor({state:'hidden'});
  assert.equal(await input.inputValue(),'К кому обратиться @');
  await input.fill('Дайте мнение @Редактор ');
  await button(area,'Выберите помощника').click();
  await menu.getByRole('option',{name:/Узкий экран/}).click();
  assert.equal((await input.inputValue()).trim(),'Дайте мнение @Редактор @Узкий экран');
  await input.fill('Проверь @Диз');
  const remote=menu.getByRole('option',{name:/Дизайнер.*peer/});
  await remote.waitFor();
  await remote.click();
  const original=await input.inputValue();
  const confirmation=page.getByRole('dialog',{name:'Что получит помощник'});
  await button(area,'Ответить').click();
  await confirmation.getByText(/Дизайнер.*peer.*На Mac коллеги/).waitFor();
  await button(confirmation,'Отмена').click();
  await confirmation.waitFor({state:'hidden'});
  assert.equal(await input.inputValue(),original);
  await button(area,'Ещё').click();
  const ask=question(page);
  await ask.getByRole('checkbox',{name:/Дизайнер.*peer/,checked:true}).waitFor();
  await button(ask,'Закрыть').click();
  await input.fill('Проверь @Дизайнер по метке');
  await input.press('Enter');
  await ask.getByRole('alert').waitFor();
  assert.equal(await ask.getByLabel('Вопрос или задание').inputValue(),'Проверь @Дизайнер по метке');
  assert.deepEqual(await ask.locator('input:checked').evaluateAll(nodes=>nodes.map(n=>n.parentElement.textContent)),[]);
  assert.ok(await button(ask,'Проверить запрос').isDisabled());
  await button(ask,'Закрыть').click();
}

async function direct(page,area,input,user,board,calls){
  const events=[];
  page.on('request',req=>{
    if(new URL(req.url()).pathname!=='/api/team')return;
    const body=req.postDataJSON();
    if(['message','ask','preview'].includes(body.action))events.push(body);
  });
  const reply=button(area,'Ответить'),variant=button(area,'Сделать вариант');
  await input.fill('@Без прав Что думаешь?');
  await area.getByText('Нет доступа к помощнику.',{exact:true}).waitFor();
  assert.ok(await reply.isDisabled()&&await variant.isDisabled());
  await input.fill('@Редактор ');
  await variant.waitFor();
  assert.ok(await reply.isDisabled()&&await variant.isDisabled());
  await input.fill('@Редактор Сделай вариант или предложи ответ');
  await input.press('Enter');
  assert.ok(await reply.evaluate(b=>document.activeElement===b));
  assert.deepEqual(events,[]);
  if(process.env.ATLAS_SHOTS)await page.screenshot({path:path.join(process.env.ATLAS_SHOTS,engine+'-direct-chat.png')});
  await reply.evaluate(b=>{b.click();b.click();});
  const state=await until(user,board,s=>s.jobs.length===3&&s.jobs.every(j=>j.state==='completed'));
  assert.deepEqual(events.map(e=>e.action),['preview','ask']);
  assert.ok(events[1].version);
  assert.equal(events[1].confirmed,false);
  assert.equal(events[1].task,'reply');
  assert.equal(state.feed.filter(e=>e.kind==='message'&&!e.thread).length,1);
  assert.ok(state.feed.filter(e=>e.kind==='ask').every(e=>e.thread===state.feed.find(e=>e.kind==='message').id));
  assert.equal(calls.length,3);
  assert.equal(await input.inputValue(),'');
  const model=state.models.find(m=>m.model==='edit').id;
  await user.team('permission',{board,model,policy:{reply:'ask',variant:'ask'}});
  const text='@Редактор Сколько шагов осталось?';
  await input.fill(text);
  await reply.click();
  const confirmation=page.getByRole('dialog',{name:'Что получит помощник'});
  await confirmation.getByText('Дата поездки',{exact:true}).waitFor();
  await confirmation.getByText('Полный контекст',{exact:true}).click();
  await confirmation.locator('pre').filter({hasText:'"screens"'}).waitFor();
  assert.equal(calls.length,3);
  assert.equal((await user.team('state',{board})).jobs.length,3);
  if(process.env.ATLAS_SHOTS)await page.screenshot({path:path.join(process.env.ATLAS_SHOTS,engine+'-confirm-once.png')});
  await page.keyboard.press('Escape');
  await confirmation.waitFor({state:'hidden'});
  assert.equal(await input.inputValue(),text);
  await reply.click();
  await confirmation.waitFor();
  await user.team('message',{board,thread:events[1].thread,text:'Появилось новое условие.'});
  await button(confirmation,'Отправить один раз').click();
  await area.getByRole('alert').filter({hasText:'Контекст изменился'}).waitFor();
  assert.equal(await input.inputValue(),text);
  assert.equal(calls.length,3);
  await reply.click();
  await button(confirmation,'Отправить один раз').click();
  await until(user,board,s=>s.jobs.length===4&&s.jobs.every(j=>j.state==='completed'));
  assert.equal(calls.length,4);
  assert.equal(await input.inputValue(),'');
  assert.deepEqual(events.map(e=>e.action),['preview','ask','preview','preview','ask','preview','ask']);
  assert.equal(events.at(-1).confirmed,true);
  assert.notEqual(events.at(-1).version,events.at(-3).version);
}

async function review(page,area,input,a,b,board,calls){
  await input.fill('По срокам @Узкий эк');
  await page.getByRole('option',{name:/Узкий экран/}).waitFor();
  await input.press('Enter');
  assert.equal((await input.inputValue()).trim(),'По срокам @Узкий экран');
  await input.pressSequentially('и @Редактор, что думаете?');
  const text=await input.inputValue();
  const ask=question(page);
  await input.press('Enter');
  await ask.getByRole('checkbox',{name:/Редактор/,checked:true}).waitFor();
  assert.equal(await ask.getByLabel('Формат').inputValue(),'both');
  assert.equal(await ask.getByLabel('Действие').inputValue(),'reply');
  await ask.getByLabel('Действие').selectOption('inplace');
  assert.equal(await ask.getByLabel('Формат').inputValue(),'review');
  await ask.getByText(/даже если автокопии выключены/).waitFor();
  await button(ask,'Проверить запрос').click();
  await button(ask,'Изменить на месте').waitFor();
  await button(ask,'Поменять роли').click();
  await button(ask,'Проверить запрос').waitFor();
  await ask.getByRole('checkbox',{name:/Редактор.*Меняет экран/,checked:true}).waitFor();
  if(process.env.ATLAS_SHOTS)await page.screenshot({path:path.join(process.env.ATLAS_SHOTS,engine+'-roles.png')});
  const inspected=await a.team('state',{board});
  assert.equal(inspected.jobs.length,0);
  assert.equal(calls.length,0);
  await button(ask,'Закрыть').click();
  assert.equal(await input.inputValue(),text);
  await button(area,'Спросить ИИ').click();
  await button(ask,'Проверить запрос').click();
  await button(ask,'Отправить запрос').click();
  await ask.waitFor({state:'hidden'});
  const feed=page.getByRole('region',{name:'Обсуждения и свойства'});
  for(const model of ['narrow','edit'])await feed.getByText('Ответ '+model,{exact:true}).waitFor();
  await button(page,'К общему чату').waitFor();
  assert.equal(await input.inputValue(),'');
  assert.deepEqual(calls.sort(),['edit','narrow']);
  const peer=await until(b,board,s=>s.feed.filter(e=>e.kind==='answer').length===2);
  const root=peer.feed.find(e=>e.kind==='message');
  const request=peer.feed.find(e=>e.kind==='ask');
  assert.equal(request.thread,root.id);
  assert.equal(request.anchor.id,'one');
  assert.deepEqual(request.targets.map(t=>t.name),['Узкий экран','Редактор']);
  assert.ok(peer.feed.filter(e=>e.kind==='answer').every(e=>e.thread===root.id));
}

(async()=>{
  const temp=await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(),'atlas-mentions-')));
  let relay,a,b,browser;
  const calls=[],errors=[];
  const provider=http.createServer(async(req,res)=>{
    let body='';
    for await(const chunk of req)body+=chunk;
    const {model}=JSON.parse(body);
    calls.push(model);
    res.writeHead(200,{'Content-Type':'application/json'});
    res.end(JSON.stringify({choices:[{message:{content:'Ответ '+model}}]}));
  });
  try {
    provider.listen(0,'127.0.0.1');await once(provider,'listening');
    relay=await services(temp);await relay.start();
    a=await client(path.join(temp,'a'));b=await client(path.join(temp,'b'));
    const board=await fixture(a,b,relay,'http://127.0.0.1:'+provider.address().port+'/v1');
    browser=await pw[engine].launch({headless:true,executablePath:process.env.ATLAS_EXECUTABLE||undefined});
    const page=await browser.newPage({locale:'ru-RU',colorScheme:'dark',reducedMotion:'reduce'});
    page.on('pageerror',err=>errors.push(err.message));
    await page.goto(a.origin+'/index.html?item='+board);
    await page.locator('.navscreen[data-id="one"]').click();
    await button(page,'Диалоги').click();
    const area=page.locator('.at-composer'),input=area.getByRole('textbox');
    await shortcuts(page,area,input);
    await review(page,area,input,a,b,board,calls);
    await direct(page,area,input,a,board,calls);
    await page.evaluate(()=>window.atlasLanguage.set('en'));
    await page.setViewportSize({width:560,height:670});
    const draft='@Редактор What else should we discuss?';
    await input.fill(draft);
    await button(area,'Reply').waitFor();
    await button(area,'More').waitFor();
    await area.getByText('Text, screen, discussion and project decisions',{exact:true}).waitFor();
    await button(area,'Create variant').click();
    const confirmation=page.getByRole('dialog',{name:'What the assistant will receive'});
    await confirmation.getByText(/The variant will appear alongside the original/).waitFor();
    await button(confirmation,'Send once').waitFor();
    await button(confirmation,'Cancel').click();
    await confirmation.waitFor({state:'hidden'});
    assert.equal(await input.inputValue(),draft);
    assert.equal(calls.length,4);
    await input.fill('Choose @');
    const menu=page.getByRole('listbox',{name:'Mention someone'});
    await menu.waitFor();
    const active=await input.getAttribute('aria-activedescendant');
    assert.ok(active);
    await page.setViewportSize({width:520,height:630});
    await page.evaluate(()=>new Promise(resolve=>requestAnimationFrame(resolve)));
    assert.equal(await input.getAttribute('aria-activedescendant'),active);
    const rect=await menu.boundingBox();
    assert.ok(rect.x>=0&&rect.y>=0&&rect.x+rect.width<=520&&rect.y+rect.height<=630);
    if(process.env.ATLAS_SHOTS)await page.screenshot({path:path.join(process.env.ATLAS_SHOTS,engine+'-mentions.png')});
    await input.press('ArrowDown');await input.press('Enter');
    await menu.waitFor({state:'hidden'});
    assert.deepEqual(errors,[]);
    console.log('PASS',engine,'mentions, team member, model selection, roles, preview and thread replies');
  }finally{
    await browser?.close();
    await Promise.all([a?.stop(),b?.stop()]);
    await relay?.stop();
    provider.close();
    await fs.rm(temp,{recursive:true,force:true});
  }
})().catch(err=>{console.error(err);process.exitCode=1;});
