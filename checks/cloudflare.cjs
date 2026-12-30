// Run from the Atlas checkout. The default Worker is in-memory and loopback only.
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const {randomBytes,randomUUID} = require('node:crypto');
const os = require('node:os');
const path = require('node:path');
const pw = require(process.env.ATLAS_PLAYWRIGHT||'playwright');
const {client,configuredLibrary} = require('./clients.cjs');
const {waitForRoom} = require('./journey.cjs');

const live=process.env.ATLAS_CF_TEST_LIVE==='1';
const engine=process.env.ATLAS_ENGINE||'webkit';
const button=(scope,name)=>scope.getByRole('button',{name,exact:true});
const connect=page=>page.locator('#atlasConnect');
const settings=page=>page.locator('#atlasPreferences');
const words=page=>connect(page).locator('.ac-words strong');
const cloud=page=>settings(page).getByRole('switch',{name:'Связь через Cloudflare'});
async function shot(page,name){
  if(process.env.ATLAS_SHOTS)await page.screenshot({path:path.join(process.env.ATLAS_SHOTS,engine+'-cloudflare-'+name+'.png'),animations:'disabled'});
}
function redact(text){
  return String(text).replace(/atlas:\/\/invite#[\w-]+|atlas-cf:\/\/[\w:.-]+|v2\.[a-z0-9.]+|[a-f0-9]{32,}/gi,'<скрыто>');
}
async function clean(page){
  const copy=await page.locator('dialog[open]').allInnerTexts();
  assert.ok(copy.every(s=>s===redact(s)),'В окне не должно быть внутренних адресов и кодов');
}
async function test(){
  const temp=await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(),'atlas-cloud-ui-')));
  let relay,owner,guest,browser;
  const errors=[],actions=[];
  const controls=['share','join','cloudflare_set','internet_start'];
  async function open(who,suffix,small){
    const page=await browser.newPage({locale:'ru-RU',reducedMotion:'reduce',colorScheme:small?'light':'dark',
      viewport:small?{width:390,height:844}:{width:1280,height:840}});
    page.on('pageerror',err=>errors.push(redact(err.message)));
    page.on('request',req=>{
      if(req.method()!=='POST'||req.url()!==who.origin+'/api/team')return;
      const {action,server,consent,enabled,blobs}=req.postDataJSON();
      if(controls.includes(action))actions.push({action,server,consent,enabled,blobs});
    });
    await page.addInitScript(()=>Object.defineProperty(navigator,'clipboard',{value:{writeText:async text=>{window.copiedLink=text;}}}));
    await page.goto(who.origin+suffix);
    return page;
  }
  try{
    delete process.env.ATLAS_RELAY_SECRET;
    delete process.env.ATLAS_CF_TEST_SECRET;
    delete process.env.ATLAS_CF_TEST_URL;
    delete process.env.ATLAS_CF_TEST_OWNER;
    if(live)process.env.ATLAS_CF_TEST_OWNER='1';
    else{
      const {localRelay}=await import('../../atlas-plugins/cloudflare-worker/dev.mjs');
      const secret=randomBytes(32).toString('hex');
      relay=localRelay(secret);
      process.env.ATLAS_CF_TEST_URL='ws://'+(await relay.ready).host+'/v2/relay';
      process.env.ATLAS_CF_TEST_SECRET=secret;
    }
    owner=await client(path.join(temp,'owner'));
    delete process.env.ATLAS_CF_TEST_OWNER;
    delete process.env.ATLAS_CF_TEST_SECRET;
    guest=await client(path.join(temp,'guest'));
    const a=await owner.team('settings'),b=await guest.team('settings');
    assert.ok(a.cloudflare.can_host&&!a.cloudflare.enabled);
    assert.ok(b.cloudflare.available&&!b.cloudflare.can_host&&!b.cloudflare.enabled);
    const id=randomUUID(),title='Обмен исправлениями на двух Mac';
    const pkg={schema:1,key:id,name:title,files:{'home.html':'<title>Заказ</title><p>Только тестовые данные</p>'},
      screens:[{id:'home',file:'home.html',title:'Доставка заказа'}]};
    await owner.api('items?id='+id,{rev:0,value:{id,title,package:pkg,kind:'board',count:1,time:Date.now()}});
    await configuredLibrary(owner.origin);
    await configuredLibrary(guest.origin);
    browser=await pw[engine].launch({headless:true,executablePath:process.env.ATLAS_EXECUTABLE||undefined});
    const left=await open(owner,'/index.html?item='+id,false);
    const right=await open(guest,'/library.html',true);
    await left.bringToFront();
    await left.locator('#teamInvite').click();
    const host=connect(left),peer=connect(right);
    const route=host.getByLabel('Служба проекта',{exact:true});
    await button(host,'Создать ссылку').waitFor();
    assert.equal(await route.inputValue(),'cloudflare');
    await clean(left);
    await shot(left,'owner');
    if(a.internet.available){
      await route.selectOption('internet');
      await host.getByText(/Публичные узлы iroh/).waitFor();
      await route.selectOption('cloudflare');
      assert.ok(await button(host,'Разрешить связь через iroh').isHidden());
      assert.ok(await host.getByRole('checkbox',{name:'Ускорить первую загрузку'}).isHidden());
    }
    assert.deepEqual(actions,[]);
    await button(host,'Создать ссылку').click();
    await button(host,'Скопировать ссылку').click();
    await host.getByText(/Ссылка скопирована/).waitFor();
    const link=await left.evaluate(()=>window.copiedLink);
    assert.ok(link.startsWith('atlas://invite#'));
    assert.equal(actions[0].action,'share');
    assert.ok(actions[0].server==='cloudflare'&&actions[0].consent&&!actions[0].blobs);
    await clean(left);
    const board=(await owner.team('settings',{board:id})).projects.find(p=>p.source===id).board;
    await right.bringToFront();
    await right.goto(guest.origin+'/index.html?library#invite='+encodeURIComponent(link));
    await button(peer,'Подключиться').waitFor();
    await clean(right);
    assert.equal(new URL(right.url()).hash,'');
    assert.equal(actions.length,1);
    assert.ok(!(await guest.team('settings')).cloudflare.enabled);
    await right.evaluate(()=>window.atlasLanguage.set('en'));
    await button(peer,'Connect').waitFor();
    assert.doesNotMatch(await peer.innerText(),/[А-Яа-яЁё]/);
    await shot(right,'guest-en');
    await right.evaluate(()=>window.atlasLanguage.set('ru'));
    await button(peer,'Подключиться').waitFor();
    await shot(right,'guest');
    await button(peer,'Подключиться').click();
    await peer.locator('.ac-words strong, .ac-message[role="alert"]').first().waitFor();
    const error=peer.getByRole('alert');
    if(await error.count())throw new Error(redact(await error.innerText()));
    assert.ok(actions[1].action==='join'&&actions[1].consent);
    assert.equal((await guest.api('items')).length,0);
    const proof=await words(right).allTextContents();
    assert.equal(proof.length,4);
    await left.bringToFront();
    await words(left).first().waitFor();
    assert.ok(JSON.stringify(await words(left).allTextContents())===JSON.stringify(proof));
    assert.ok(await button(host,'Разрешить доступ').isDisabled());
    await host.getByLabel('Мы сверили все четыре слова, они совпали').check();
    await button(host,'Разрешить доступ').click();
    await host.getByText('Служба на связи').waitFor();
    await right.bringToFront();
    await peer.getByText('Служба на связи').waitFor();
    await clean(right);
    assert.equal((await guest.api('items'))[0].id,board);
    assert.ok(await button(peer,'Проверить связь').isHidden());
    await shot(right,'active');
    await button(peer,'Через интернет').click();
    await cloud(right).waitFor();
    assert.ok(await cloud(right).isChecked());
    await shot(right,'settings');
    await cloud(right).click();
    await settings(right).getByText(/Связь через Cloudflare выключена/).waitFor();
    assert.ok(!(await cloud(right).isChecked()));
    assert.ok(!(await guest.team('settings')).cloudflare.enabled);
    const queued=await guest.team('message',{board,text:'Проверка очереди Cloudflare'});
    assert.ok(queued.id);
    await cloud(right).click();
    await settings(right).getByText('Связь через Cloudflare включена').waitFor();
    assert.ok(await cloud(right).isChecked());
    assert.ok((await guest.team('settings')).cloudflare.enabled);
    await left.bringToFront();
    const delivered=await waitForRoom(owner,board,state=>state.feed.some(row=>row.id===queued.id));
    assert.deepEqual(delivered.feed.filter(row=>row.id===queued.id).map(row=>row.text),['Проверка очереди Cloudflare']);
    assert.ok(!actions.some(e=>e.action==='internet_start'));
    assert.deepEqual(actions.filter(e=>e.action==='cloudflare_set').map(e=>e.enabled),[false,true]);
    assert.deepEqual(errors,[]);
    console.log('PASS',live?'Workers':'workerd',engine,'две библиотеки, согласие, проверка слов, получение копии, отключение, очередь и возврат');
  }finally{
    await browser?.close();
    await guest?.stop();
    await owner?.stop();
    await relay?.dispose();
    await fs.rm(temp,{recursive:true,force:true});
  }
}

test().catch(error=>{console.error(redact(error.stack));process.exitCode=1;});
