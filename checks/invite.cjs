const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const {randomUUID} = require('node:crypto');
const pw = require(process.env.ATLAS_PLAYWRIGHT || 'playwright');
const engine=process.env.ATLAS_ENGINE||'chromium';
const {services,client}=require('./clients.cjs');

async function project(client) {
  const id=randomUUID(),title='Тестовый проект',pkg={schema:1,key:id,name:title,
    pages:['Первый шаг','Проверка'],screens:[{id:'one',file:'one.html',title:'Карточка',page:'Первый шаг'},
      {id:'two',file:'two.html',title:'Статус',page:'Проверка'}],
    files:{'one.html':'<title>Карточка</title><p>Черновик</p>','two.html':'<title>Статус</title><h1>Проверка</h1>'}};
  await client.api('items?id='+id,{rev:0,value:{id,title,package:pkg,kind:'board',count:2,time:Date.now()}});
  return id;
}
const button=(scope,name)=>scope.getByRole('button',{name,exact:true});
const dialog=page=>page.locator('#atlasConnect');
const preference=page=>page.locator('#atlasPreferences');
const words=page=>dialog(page).locator('.ac-words strong');
async function enter(page) {
  await page.locator('#hub-files summary').click();
  await page.locator('#teamJoin').click();
  await dialog(page).waitFor();
}
async function readLink(page) {
  const modal=dialog(page);
  await button(modal,'Скопировать ссылку').click();
  await modal.getByText(/Ссылка скопирована/).waitFor();
  const link=await page.evaluate(()=>window.copiedLink);
  assert.ok(link.startsWith('atlas://invite#'));
  return link;
}
async function preview(page,link) {
  const modal=dialog(page);
  await modal.getByLabel('Ссылка из сообщения').evaluate((input,value)=>{
    input.value=value;
    input.dispatchEvent(new InputEvent('input',{bubbles:true,inputType:'insertFromPaste'}));
  },link);
  const next=button(modal,'Подключиться и сверить');
  await next.waitFor();
  assert.ok(await next.isDisabled());
  assert.equal(await modal.getByText(/127\.0\.0\.1:/).count(),1);
  assert.ok(!(await modal.innerText()).includes(link));
}
async function join(page){
  const modal=dialog(page);
  await modal.getByLabel('Я сверил адрес сервера с владельцем').check();
  await button(modal,'Подключиться и сверить').click();
}
async function shot(page,label){
  if(process.env.ATLAS_SHOTS)await page.screenshot({path:path.join(process.env.ATLAS_SHOTS,engine+'-invite-'+label+'.png')});
}
(async()=>{
  const temp=await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(),'atlas-invite-')));
  let relay,a,b,browser;
  try{
    relay=await services(temp);await relay.start();
    a=await client(path.join(temp,'left'));b=await client(path.join(temp,'right'));
    const id=await project(a),url=a.origin+'/index.html?item='+id;
    const errors=[],actions=[];
    browser=await pw[engine].launch({headless:true,executablePath:process.env.ATLAS_EXECUTABLE||undefined});
    const options={locale:'ru-RU',reducedMotion:'reduce',viewport:{width:1280,height:840}};
    const owner=await browser.newPage({...options,colorScheme:'dark'}),guest=await browser.newPage({...options,colorScheme:'light',viewport:{width:390,height:844}});
    for(const page of [owner,guest]){
      page.on('pageerror',error=>errors.push(error.message));
      await page.addInitScript(()=>Object.defineProperty(navigator,'clipboard',{value:{writeText:async text=>{window.copiedLink=text;}}}));
    }
    guest.on('request',req=>{if(req.url()===b.origin+'/api/team'&&req.method()==='POST')actions.push(req.postDataJSON().action);});
    await owner.goto(url);await owner.locator('.card').first().waitFor();
    await require('./clients.cjs').configuredLibrary(b.origin);
    await guest.goto(b.origin+'/library.html');
    const left=dialog(owner),right=dialog(guest),settings=preference(owner);
    await owner.locator('#teamInvite').click();
    await button(left,'Настроить сервер').click();
    await settings.getByLabel('Одноразовый код владельца').fill(relay.pair());
    await button(settings,'Привязать сервер').click();
    await settings.getByText('Сервер привязан к этому Mac').waitFor();
    await button(settings,'Пригласить коллегу').click();
    await left.getByText('Проверить состав').click();
    assert.equal(await left.getByRole('listitem').count(),2);
    await left.getByLabel('Роль',{exact:true}).selectOption('viewer');
    await shot(owner,'copy');
    await button(left,'Создать ссылку').click();
    const original=await readLink(owner);
    const item=(await a.team('settings',{board:id})).projects.find(p=>p.source===id);
    assert.ok(item&&item.board!==id);
    const board=item.board;
    await enter(guest);
    await right.getByLabel('Ссылка из сообщения').fill('atlas://invalid');
    await button(right,'Проверить приглашение').click();
    await right.getByRole('alert').waitFor();
    await preview(guest,original);
    assert.equal(actions.includes('join'),false);
    assert.equal((await a.team('state',{board})).room.pending,'');
    await join(guest);await words(guest).first().waitFor();
    await owner.bringToFront();await words(owner).first().waitFor();
    assert.ok(await button(left,'Разрешить доступ').isDisabled());
    assert.equal((await b.api('items')).length,0);
    await button(left,'Отклонить запрос').click();
    await button(left,'Создать новую ссылку').waitFor();
    await guest.bringToFront();await right.getByText('Приглашение закрыто').waitFor();
    assert.equal((await b.api('items')).length,0);
    await button(right,'Другая ссылка').click();
    await owner.bringToFront();await button(left,'Создать новую ссылку').click();
    await left.getByLabel('Роль',{exact:true}).selectOption('editor');
    await button(left,'Обновить ссылку').click();const link=await readLink(owner);
    assert.ok(link!==original);
    await guest.bringToFront();
    const beforeJoin=actions.filter(name=>name==='join').length;
    await guest.goto(b.origin+'/index.html?library#invite='+encodeURIComponent(link));
    await button(right,'Подключиться и сверить').waitFor();
    assert.equal(new URL(guest.url()).hash,'');
    assert.equal(actions.filter(name=>name==='join').length,beforeJoin);
    await join(guest);await words(guest).first().waitFor();
    const peerWords=await words(guest).allTextContents();
    assert.equal(peerWords.length,4);
    await guest.evaluate(()=>window.atlasLanguage.set('en'));
    assert.ok(JSON.stringify(await words(guest).allTextContents())===JSON.stringify(peerWords));
    await guest.evaluate(()=>window.atlasLanguage.set('ru'));
    await owner.bringToFront();await words(owner).first().waitFor();
    await button(left,'Закрыть').click();await left.waitFor({state:'hidden'});
    await owner.locator('#teamInvite').click();
    await button(left,'Открыть общую копию').click();
    await words(owner).first().waitFor();
    assert.ok(JSON.stringify(await words(owner).allTextContents())===JSON.stringify(peerWords));
    await owner.evaluate(()=>window.atlasLanguage.set('en'));
    await left.getByLabel('We compared all four words and they match').waitFor();
    assert.ok(JSON.stringify(await words(owner).allTextContents())===JSON.stringify(peerWords));
    await owner.evaluate(()=>window.atlasLanguage.set('ru'));
    await left.getByLabel('Мы сверили все четыре слова, они совпали').check();
    await button(left,'Разрешить доступ').click();
    await left.getByText('Служба на связи').waitFor();
    await guest.bringToFront();await right.getByText('Служба на связи').waitFor();
    assert.equal((await b.api('items')).length,1);
    assert.equal((await b.api('items'))[0].id,board);
    assert.equal((await a.api('items?id='+id)).value.id,id);
    await shot(guest,'online');
    await button(left,'Участники и доступ').evaluate(b=>b.dataset.stable='true');
    await relay.stop();
    await b.team('message',{board,text:'Проверка очереди'});
    await right.getByText('Нет связи со службой').waitFor();
    await right.locator('.ac-row').filter({hasText:'Изменений в очереди'}).getByText('1',{exact:true}).waitFor();
    await shot(guest,'offline');
    await owner.bringToFront();
    await left.getByText('Нет связи со службой').waitFor();
    assert.equal(await button(left,'Участники и доступ').getAttribute('data-stable'),'true');
    await guest.bringToFront();
    await relay.start();await right.getByText('Служба на связи').waitFor();
    await right.getByText(/Очередь пуста/).waitFor();
    await owner.bringToFront();
    await owner.waitForFunction(async id=>(await window.atlasHost.api('team',{action:'state',board:id})).feed.some(e=>e.text==='Проверка очереди'),board);
    assert.equal((await a.team('state',{board})).feed.filter(e=>e.text==='Проверка очереди').length,1);
    await left.getByText('Служба на связи').waitFor();
    assert.equal(await button(left,'Участники и доступ').getAttribute('data-stable'),'true');
    await button(left,'Участники и доступ').click();
    try{
      await button(settings,'Отозвать доступ').waitFor({timeout:7500});
    }catch(error){
      await shot(owner,'access-failed');
      console.error(errors,await owner.locator('dialog[open]').evaluateAll(list=>list.map(d=>[d.id,d.querySelector('h2')?.textContent])));
      throw error;
    }
    await button(settings,'Отозвать доступ').click();
    await button(settings.locator('.ap-question'),'Отозвать доступ').click();
    await settings.locator('.ap-status').filter({hasText:'Доступ отозван'}).waitFor();
    await guest.bringToFront();await right.getByText('Доступ отозван').waitFor();
    await button(right,'Закрыть').click();
    await enter(guest);await preview(guest,link);await join(guest);
    await right.getByRole('alert').waitFor();
    assert.equal((await b.team('state',{board})).room.state,'revoked');
    await owner.bringToFront();await button(settings,'Напрямую между Mac').click();
    const address=settings.getByLabel('Сетевой адрес этого Mac');
    assert.equal(await address.inputValue(),'127.0.0.1');
    await button(settings,'Запустить прямую связь').click();
    await settings.getByText('Прямая связь запущена').waitFor();
    const direct=(await a.team('settings',{board})).direct;
    assert.equal(direct.running,true);
    await button(settings,'Закрыть').click();
    await owner.locator('#teamInvite').click();
    await left.getByLabel('Служба проекта',{exact:true}).selectOption(direct.url);
    await left.getByText('Прямая связь между Mac. Оба устройства должны быть в сети.').waitFor();
    await button(left,'Создать ссылку').click();
    const directLink=await readLink(owner);
    await guest.bringToFront();await button(right,'Другая ссылка').click();
    await preview(guest,directLink);await join(guest);await words(guest).first().waitFor();
    const directWords=await words(guest).allTextContents();
    await owner.bringToFront();await words(owner).first().waitFor();
    assert.ok(JSON.stringify(await words(owner).allTextContents())===JSON.stringify(directWords));
    await left.getByLabel('Мы сверили все четыре слова, они совпали').check();
    await button(left,'Разрешить доступ').click();
    await left.getByText('Служба на связи').waitFor();
    await guest.bringToFront();await right.getByText('Служба на связи').waitFor();
    await right.getByText('Прямая связь',{exact:true}).waitFor();
    await owner.bringToFront();await button(left,'Участники и доступ').click();
    await button(settings,'Напрямую между Mac').click();
    await button(settings,'Остановить').click();await button(settings,'Остановить связь').click();
    await settings.getByText('Прямая связь остановлена').waitFor();
    assert.equal((await a.team('settings',{board})).direct.running,false);
    await guest.bringToFront();await right.getByText('Нет связи со службой').waitFor();
    await owner.bringToFront();await button(settings,'Запустить прямую связь').click();
    await settings.getByText('Прямая связь запущена').waitFor();
    await guest.bringToFront();await right.getByText('Служба на связи').waitFor();
    const projectLink=right.getByRole('link',{name:'Открыть общий проект'});
    await projectLink.click();
    await guest.locator('.card[data-id="one"]').waitFor();
    assert.notEqual(new URL(guest.url()).searchParams.get('item'),board);
    const sharedURL=guest.url().split('#')[0];
    await guest.goto(sharedURL+'#frame=two');
    await guest.waitForFunction(()=>window.atlasCanvas.selection().id==='two');
    assert.equal(await guest.evaluate(()=>window.atlasCanvas.selection().page),'Проверка');
    const pair=['two','one'];
    await guest.goto(sharedURL+'#compare='+encodeURIComponent(JSON.stringify(pair)));
    await guest.locator('#compareView[open]').waitFor();
    assert.deepEqual(await guest.locator('#comparePanes select').evaluateAll(nodes=>nodes.map(n=>n.value)),pair);
    await guest.keyboard.press('Escape');
    await guest.locator('#compareView').waitFor({state:'hidden'});
    assert.equal(await guest.evaluate(()=>window.atlasCanvas.selection().id),'two');
    assert.deepEqual(errors,[]);
    console.log('PASS',engine,'две библиотеки, сервер, проверка домена, отказ, новая ссылка, четыре слова, повторный вход, очередь, отзыв, прямой запуск');
  }finally{
    await browser?.close();await a?.stop();await b?.stop();await relay?.stop();
    await fs.rm(temp,{recursive:true,force:true});
  }
})().catch(error=>{
  console.error(String(error.stack).replace(/atlas:\/\/invite#[\w-]+|#invite=[^\s"']+|\b[\da-f]{32,64}\b/g,'<скрыто>'));
  process.exitCode=1;
});
