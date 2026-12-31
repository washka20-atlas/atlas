// Two similar copies, a different last project, and distinct pending executions.
const assert=require('node:assert/strict');
const fs=require('node:fs/promises');
const http=require('node:http');
const os=require('node:os');
const path=require('node:path');
const {randomUUID}=require('node:crypto');
const {once}=require('node:events');
const {services,client,configuredLibrary}=require('./clients.cjs');
const pw=require('./browser.cjs');
const engine=process.env.ATLAS_ENGINE||'chromium';

async function waitForRoom(user,board,ready){
  const limit=Date.now()+15000;
  while(Date.now()<limit){
    const state=await user.team('state',{board});
    if(ready(state))return state;
    await user.team('watch',{rev:state.rev});
  }
  throw Error('Нет изменений в общем проекте');
}

async function project(user,name,labels){
  const id=randomUUID();
  const order=name==='Оформление заказа';
  const screens=labels.map((title,i)=>({id:'step'+i,title,file:(order?'shipping-':'auth-')+i+'.html',
    width:552,height:338,...(i?{variantOf:'step0'}:{})}));
  const files=Object.fromEntries(screens.map((s,i)=>[s.file,`<!doctype html><meta charset="utf-8">
  <style>body{padding:18px 26px;background:#fcfcfc;font:16px/1.45 system-ui;color:#192132}
  strong{color:${order?'#006c5f':'#2d53b8'}}h1{font-size:27px;letter-spacing:-.7px}article{padding:16px 18px;background:#f0f3f8;border-radius:12px;display:grid;gap:4px}
  small{color:#5d687c;font-size:14px}button{background:${order?'#006c5f':'#2d53b8'};display:block;font:600 16px system-ui;color:white;border:0;border-radius:9px;padding:12px 20px;margin-top:20px;margin-left:auto}</style>
  <strong>${name}</strong><h1>${order?'Способ доставки':'Вход без кода'}</h1>
  <article>${order?'Курьером · 320 ₽<small>25 декабря, с 11 до 16 часов</small>':'Личное устройство<small>На этом Mac можно входить без кода 30 дней</small>'}</article>
  <button>${order?(i?'Перейти к оплате':'Дальше'):(i?'Запомнить этот Mac':'Продолжить')}</button>`]));
  await user.api('items?id='+id,{rev:0,value:{id,title:name,count:2,kind:'board',time:Date.now(),
    package:{key:id,schema:1,name,screens,files}}});
  return id;
}
const question='Проверь переход от доставки к оплате';
const text='После выбора курьера идём к оплате. Стоит ли написать это прямо на кнопке?';
async function fixture(a,b,service,url){
  await configuredLibrary(a.origin);
  await a.team('profile',{name:'Никита',language:'ru'});
  await b.team('profile',{name:'Лена',language:'ru'});
  const personal=await project(a,'Личный кабинет',['Запомнить устройство','Вход на 30 дней']);
  const order=await project(a,'Оформление заказа',['Выбор доставки','Переход к оплате']);
  const pair=JSON.parse(service.pair());await a.team('pair',pair);
  const {board,link}=await a.team('share',{board:order,role:'editor',server:pair.url});
  const pending=await b.team('join',{link});
  const info=await waitForRoom(a,board,s=>s.room.pending);
  await a.team('accept',{board,device:info.room.pending,words:pending.words});
  await waitForRoom(b,board,s=>s.room.state==='active');
  await a.team('message',{board:personal,text:'Нужно ли пояснить, на сколько дней сохраняется вход?',anchor:{id:'step0'}});
  const {id:thread}=await b.team('message',{board,text,anchor:{id:'step1',ids:['step0','step1']}});
  await waitForRoom(a,board,s=>s.feed.some(e=>e.id===thread));
  const models=[];
  for(const name of ['Аналитик','Редактор']){
    const m=await a.team('model_save',{config:{kind:'openai',model:name==='Аналитик'?'internal-review':'editor',name,url}});
    models.push(m.id);
  }
  const {id:request}=await a.team('ask',{board,models,text:question,thread,mode:'both',anchor:{id:'step1',ids:['step0','step1']}});
  await a.team('ask',{board:personal,models:[models[1]],text:'Хорошо ли видно срок входа без кода?',mode:'single',anchor:{id:'step0'}});
  return {board,order,personal,request,thread,models};
}

const btn=(root,name)=>root.getByRole('button',{name,exact:typeof name==='string'});
async function shot(page,name){
  if(process.env.ATLAS_SHOTS)await page.screenshot({path:path.join(process.env.ATLAS_SHOTS,engine+'-'+name+'.png'),animations:'disabled'});
}
const composer=page=>page.locator('.at-composer');
const draft='Сформулируй вопрос для встречи. Только по переписке, без макета.';

async function preview(page,expected){
  const dialog=page.getByRole('dialog',{name:'Спросить ИИ'});
  await btn(dialog,'Проверить запрос').click();
  await btn(dialog,'Отправить запрос').waitFor();
  assert.equal(await dialog.locator('pre').textContent(),'');
  await dialog.getByText('Полный контекст',{exact:true}).click();
  await dialog.locator('pre').filter({hasText:'"screens"'}).waitFor();
  const context=JSON.parse(await dialog.locator('pre').textContent());
  assert.deepEqual(context.screens.map(s=>s.id),expected);
  if(!expected.length)assert.ok(!JSON.stringify(context).includes('<!doctype html>'));
  await btn(dialog,'Закрыть').click();
  await dialog.waitFor({state:'hidden'});
}

async function attachments(page,a,{board}){
  await page.goto(a.origin+'/index.html?item='+board);
  await page.locator('.navscreen[data-id="step1"]').click();
  await btn(page,'Диалоги').click();
  const area=composer(page);
  await btn(area,'Отвязать экран').click();
  await btn(page,'Прикрепить B').click();
  await btn(page,'Холст').click();
  await page.locator('.navscreen[data-id="step0"]').click();
  await btn(page,'Диалоги').click();
  await page.reload();
  await area.getByRole('textbox').fill(draft);
  await btn(area,'Спросить ИИ').click();await preview(page,['step1']);
  await btn(area,'Отвязать экран').click();
  await btn(area,'Спросить ИИ').click();
  await preview(page,[]);
  await btn(page,'Холст').click();
  await btn(page,'Диалоги').click();
  assert.equal(await area.getByRole('textbox').inputValue(),draft);
  await btn(area,'Спросить ИИ').click();
  await preview(page,[]);
  await area.getByRole('textbox').fill('@Аналитик '+draft);
  await area.getByRole('textbox').press('Enter');
  await preview(page,[]);
  await area.getByRole('textbox').fill(draft);
  await btn(area,/Прикрепить/).click();
  await btn(area,'Спросить ИИ').click();
  await preview(page,['step0']);
  await btn(area,'Отвязать экран').click();
  await page.reload();
  await area.getByRole('textbox').waitFor();
  assert.equal(await area.getByRole('textbox').inputValue(),draft);
  await btn(area,'Спросить ИИ').click();
  await preview(page,[]);
}

async function previous(page,name){
  await btn(page,'К проектам').waitFor();
  await page.locator('.ws-menu summary').click();
  await btn(page,name).click();
}

async function journey(page,a,{personal,board,thread,request}){
  await page.goto(a.origin+'/index.html?item='+personal);
  await page.locator('#atlasBar').waitFor();
  await btn(page,'К проектам').click();
  const nav=page.getByRole('navigation',{name:'Рабочее пространство'});
  const tasks=page.locator('#atlasTasks');
  const stream=page.locator('#hub-stream');
  await btn(page,'Общие').click();
  await page.locator('#libresults .libcard').getByText('Оформление заказа',{exact:true}).waitFor();
  await btn(nav,'Диалоги').click();
  await stream.getByRole('combobox',{name:'Проект',exact:true}).waitFor();
  assert.equal(new URL(page.url()).searchParams.has('item'),false);
  assert.equal(await composer(page).count(),0);
  await btn(stream,/После выбора курьера/).waitFor();
  assert.ok((await a.team('dashboard')).inbox.some(e=>e.unread&&e.id===thread));
  await shot(page,'dialogues');
  await btn(nav,'Задачи').click();
  await btn(stream,'К проектам').waitFor();
  const order=btn(tasks,/Проверь переход/);
  await order.waitFor();
  assert.equal(await tasks.locator('.aq-request').count(),2);
  assert.equal(await tasks.locator('.aq-request[aria-pressed=true]').count(),0);
  assert.equal(await btn(nav,'Задачи').locator('small').textContent(),'2');
  await order.click();
  await tasks.getByRole('heading',{name:question}).waitFor();
  assert.equal(await btn(page,'Пригласить').count(),0);
  await tasks.frameLocator('.aq-pair iframe').nth(1).getByRole('button',{name:'Перейти к оплате'}).waitFor();
  await shot(page,'selected');
  await btn(tasks,/Открыть на холсте/).click();
  await page.waitForFunction(()=>window.atlasCanvas?.selection().id==='step1');
  assert.equal(new URL(page.url()).searchParams.get('item'),board);
  await previous(page,'К задаче');
  await tasks.getByRole('heading',{name:question}).waitFor();
  assert.equal(await order.getAttribute('aria-pressed'),'true');
  await btn(nav,'Входящие').click();
  await btn(stream,/После выбора курьера/).click();
  await page.locator('.at-message.at-found[data-event="'+thread+'"]').waitFor();
  await composer(page).getByRole('textbox').fill('Вернусь к этому вопросу');
  await btn(page,'Задачи').click();
  await tasks.getByRole('heading',{name:question}).waitFor();
  assert.equal(await tasks.locator('.aq-request').count(),1);
  assert.ok((await order.getAttribute('data-request')).includes(request));
  await btn(tasks,/Открыть на холсте/).click();
  await page.waitForFunction(()=>window.atlasCanvas?.selection().id==='step1');
  await previous(page,'К задаче');
  await tasks.getByRole('heading',{name:question}).waitFor();
  await page.goForward();
  await page.locator('body[data-mode="canvas"]').waitFor();
  await page.goBack();
  await tasks.getByRole('heading',{name:question}).waitFor();
  await previous(page,'К диалогу');
  await composer(page).getByRole('textbox').waitFor();
  assert.equal(await composer(page).getByRole('textbox').inputValue(),'Вернусь к этому вопросу');
  await previous(page,'Ко входящим');
  await page.getByRole('heading',{name:'Входящие'}).waitFor();
  await stream.locator('.hub-line').first().waitFor();
  const current=await a.team('dashboard');
  assert.ok(!current.inbox.some(entry=>entry.unread));
  assert.equal(current.inbox.filter(entry=>entry.action==='job').length,3);
  assert.equal(await btn(nav,'Диалоги').locator('small').count(),0);
  await shot(page,'read');
}

async function repeatReplies(page,a,{board,thread,request},calls){
  const area=composer(page),input=area.getByRole('textbox');
  const topic=a.origin+'/index.html?item='+board+'#mode=chat&thread='+thread+'&event='+thread;
  await page.goto(a.origin+'/library.html');
  await page.getByRole('heading',{name:'Проекты',exact:true}).waitFor();
  await page.goto(topic);
  await page.locator('.at-message.at-found').waitFor();
  await input.fill('');
  await btn(area,'Отвязать экран').click();
  await btn(page,'Прикрепить B').click();
  await btn(page,'К общему чату').click();
  await page.locator('.at-message[data-event="'+thread+'"]').getByRole('button',{name:'Обсудить'}).click();
  await input.fill('Отвечу обычным сообщением');
  await btn(area,'Спросить ИИ').click();await preview(page,['step1']);
  await btn(area,'Отвязать экран').click();
  for(const entry of ['Отвечу обычным сообщением','Ещё одно сообщение без макета']){
    await input.fill(entry);
    await input.press('Enter');
    await page.locator('.at-copy').getByText(entry,{exact:true}).waitFor();
    assert.equal((await a.team('state',{board})).feed.find(e=>e.text===entry).anchor.id,undefined);
  }
  await input.fill('Не переносить в другой вопрос');
  await btn(page,'Задачи').click();
  await btn(page,'Новый вопрос').click();
  const ask=page.getByRole('dialog',{name:'Спросить ИИ'});
  assert.equal(await ask.getByLabel('Вопрос или задание').inputValue(),'');
  await btn(ask,'Закрыть').click();
  await previous(page,'К диалогу');
  assert.equal(await input.inputValue(),'Не переносить в другой вопрос');
  await input.fill('@Аналитик Подведи итог без макета');
  await input.press('Enter');
  await btn(ask,'Проверить запрос').click();
  await ask.getByText('Экранов: 0',{exact:true}).waitFor();
  await btn(ask,'Отправить запрос').click();
  await ask.waitFor({state:'hidden'});
  await page.locator('body[data-mode="chat"]').waitFor();
  const state=await waitForRoom(a,board,s=>s.jobs.some(j=>j.request!==request&&j.state==='completed'));
  const last=state.feed.find(e=>e.text==='Подведи итог без макета');
  assert.equal(last.thread,thread);
  assert.equal(calls.length,1);
  assert.ok(!JSON.stringify(calls).includes('<!doctype html>'));
  assert.ok(!JSON.stringify(calls).includes('Не переносить в другой вопрос'));
  await page.locator('.at-message[data-kind="answer"]').last().waitFor();
  assert.equal(await input.inputValue(),'');
  await input.fill('Какая формулировка понятнее?');
  await btn(area,'Спросить ИИ').click();
  await btn(ask,'Проверить запрос').click();await btn(ask,'Отправить запрос').click();
  await ask.waitFor({state:'hidden'});
  await page.locator('body[data-mode="chat"]').waitFor();
  assert.equal(await input.inputValue(),'');
}

async function oldThread(page,a,{personal}){
  await page.goto(a.origin+'/library.html');
  const {id:root}=await a.team('message',{board:personal,text:'Старое обсуждение',anchor:{id:'step1'}});
  const ask=(await a.team('state',{board:personal})).feed.find(e=>e.kind==='ask');
  for(let n=0;n<611;n++)await a.team('message',{board:personal,text:'Событие '+n});
  const jump=await a.team('state',{board:personal,event:ask.id});
  assert.equal(jump.feed.length,1);assert.equal(jump.feed[0].id,ask.id);
  assert.equal(jump.feed[0].context,undefined);
  await page.goto(a.origin+'/library.html');
  await btn(page.getByRole('navigation',{name:'Рабочее пространство'}),'Задачи').click();
  const tasks=page.locator('#atlasTasks');
  await btn(tasks,/Хорошо ли видно срок входа/).click();
  // Resuming a window can refresh the board while navigation is waiting for its first page.
  await page.addInitScript(target=>{
    if(window!==window.top||new URLSearchParams(location.hash.slice(1)).get('event')!==target)return;
    const fetch=window.fetch.bind(window);
    window.boardReads=0;
    window.fetch=async (url,options)=>{
      const result=await fetch(url,options);
      if(url!=='/api/team'||!options?.body)return result;
      const body=JSON.parse(options.body);
      if(body.action!=='state'||body.event)return result;
      if(++window.boardReads===1){
        await result.clone().text();
        document.dispatchEvent(new Event('visibilitychange'));
      }else await new Promise(resolve=>setTimeout(resolve,200));
      return result;
    };
  },ask.id);
  await btn(tasks,'Обсудить').click();
  await page.locator('.at-found[data-event="'+ask.id+'"]').waitFor();
  assert.ok(await page.evaluate(()=>window.boardReads>=2));
  assert.ok(await page.locator('.at-message').count()<=201);
  await page.goto(a.origin+'/index.html?item='+personal+'#mode=chat&thread='+root+'&event='+root);
  await page.locator('.at-found').getByText('Старое обсуждение',{exact:true}).waitFor();
  await page.reload();
  await page.locator('.at-found').getByText('Старое обсуждение',{exact:true}).waitFor();
  const area=composer(page);
  await area.getByRole('textbox').fill('Без вложений');
  assert.equal(await btn(area,'Отвязать экран').count(),0);
  await btn(area,'Спросить ИИ').click();
  await preview(page,[]);
}

async function example(page,a){
  const board='disk:examples/live.html';
  const home=a.origin+'/library.html';
  const stream=page.locator('#hub-stream');
  const picker=stream.getByRole('combobox',{name:'Проект',exact:true});
  for(const action of ['Задачи проекта','Открыть диалоги']){
    await page.goto(home);
    await page.locator('summary[aria-label="Действия: Три живых инструмента"]').click();
    await btn(page,action).click();
    assert.equal(await picker.inputValue(),board);
    assert.equal(await stream.getByText('Проект больше недоступен.').count(),0);
    if(action==='Задачи проекта'){
      await stream.getByRole('heading',{name:'Заданий пока нет'}).waitFor();
      await btn(stream,'Выбрать проекты для разбора').click();
      const batch=page.getByRole('dialog',{name:'Параллельный разбор'});
      const selected=batch.getByRole('checkbox',{name:/Три живых инструмента/});
      assert.ok(await selected.isChecked());
      await btn(batch,'Закрыть').click();
    }
  }
  await btn(stream,/Три живых инструмента/).click();
  const input=composer(page).getByRole('textbox');
  await input.fill('Замечание к таймеру');await input.press('Enter');
  await page.locator('.at-copy').getByText('Замечание к таймеру').waitFor();
  await page.goto(home);
  await btn(page.getByRole('navigation',{name:'Рабочее пространство'}),'Диалоги').click();
  await btn(stream,/Замечание к таймеру/).waitFor();
}

async function run(){
  const temp=await fs.realpath(await fs.mkdtemp(path.join(process.env.ATLAS_CHECK_DIR||os.tmpdir(),'atlas-journey-')));
  let relay,a,b,browser;
  const errors=[],calls=[];
  const models=http.createServer(async(req,res)=>{
    let body='';
    for await(const part of req)body+=part;
    calls.push(JSON.parse(body));
    res.writeHead(200,{'Content-Type':'application/json'});
    res.end(JSON.stringify({choices:[{message:{content:'Продолжить к оплате'}}]}));
  });
  try{
    models.listen(0,'127.0.0.1');await once(models,'listening');
    relay=await services(temp);await relay.start();
    a=await client(path.join(temp,'left'));b=await client(path.join(temp,'right'));
    const sample=await fixture(a,b,relay,'http://127.0.0.1:'+models.address().port+'/v1');
    browser=await pw[engine].launch({headless:true,executablePath:process.env.ATLAS_EXECUTABLE||undefined});
    const page=await browser.newPage({locale:'ru-RU',viewport:{width:1280,height:720},colorScheme:'dark'});
    page.setDefaultTimeout(7500);
    page.on('pageerror',e=>errors.push(e.message));
    try{await journey(page,a,sample);}
    catch(error){
      await shot(page,'interrupted');
      console.error('Journey interrupted',await page.evaluate(()=>({
        hash:location.hash,section:document.querySelector('[aria-current=page]')?.textContent,
        mode:document.body.dataset.mode,request:document.querySelector('.aq-details')?.dataset.request,
        state:JSON.stringify(history.state),notice:document.querySelector('#toast')?.textContent
      })),errors);
      throw error;
    }
    await attachments(page,a,sample);
    assert.deepEqual(calls,[]);
    await repeatReplies(page,a,sample,calls);
    await example(page,a);
    await oldThread(page,a,sample);
    assert.deepEqual(errors,[]);
    console.log('PASS journey',engine);
  }finally{
    await browser?.close();
    await Promise.all([a?.stop(),b?.stop(),relay?.stop()]);
    models.close();
    await fs.rm(temp,{recursive:true,force:true});
  }
}
module.exports={fixture,project,waitForRoom};
if(require.main===module)run().catch(e=>{console.error(e);process.exitCode=1;});
