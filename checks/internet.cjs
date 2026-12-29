const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const {randomUUID} = require('node:crypto');
const pw = require(process.env.ATLAS_PLAYWRIGHT || 'playwright');
const {client,configuredLibrary} = require('./clients.cjs');

const engine=process.env.ATLAS_ENGINE||'chromium';
const button=(scope,name)=>scope.getByRole('button',{name,exact:true});
const connect=page=>page.locator('#atlasConnect');
const prefs=page=>page.locator('#atlasPreferences');
const words=page=>connect(page).locator('.ac-words strong');
const settings=(who,board='')=>who.team('settings',{board});
const nav=(page,name)=>button(prefs(page).getByRole('navigation'),name).click();
const stage=label=>console.log('[internet]',label);

function reportFailure(error){
  console.error(String(error.stack).replace(/atlas:\/\/invite#[\w-]+|\b[\da-f]{32,64}\b/g,'<скрыто>'));
  process.exitCode=1;
}

async function shot(page,label){
  if(!process.env.ATLAS_SHOTS)return;
  stage('Снимок '+label);
  // У фоновой вкладки WebKit переход может оставаться на паузе.
  await page.screenshot({path:path.join(process.env.ATLAS_SHOTS,engine+'-internet-'+label+'.png'),animations:'disabled'});
}
async function createProject(who,extra=''){
  const id=randomUUID(),title=extra?'HTML Transfer':'Проверка соединения';
  const pkg={name:title,key:id,schema:1,files:{'home.html':'<title>Пример</title><h1>Проверка связи</h1>'+extra},
    screens:[{id:'home',file:'home.html',title:'Пример'}]};
  await who.api('items?id='+id,{rev:0,value:{id,title,package:pkg,count:1,kind:'board',time:Date.now()}});
  return id;
}
async function preview(guest,link,blobs=false){
  await guest.locator('#hub-files summary').click();
  await guest.locator('#teamJoin').click();
  const panel=connect(guest);
  await panel.getByLabel('Ссылка из сообщения').fill(link);
  await button(panel,'Проверить приглашение').click();
  await panel.getByText('Проверьте приглашение через интернет').waitFor();
  await panel.getByText(/Публичные узлы iroh/).waitFor();
  assert.equal(await panel.getByText(/iroh-blobs/).count(),blobs?1:0);
  assert.ok(await button(panel,'Разрешить и подключиться').isDisabled());
  assert.doesNotMatch(await panel.innerText(),/iroh:\/\/|atlas:\/\/|[a-f0-9]{64}/);
}
async function stopThroughSettings(page){
  const panel=prefs(page);
  await button(panel,'Остановить связь через интернет').click();
  await button(panel.locator('.ap-question'),'Остановить подключения').click();
  await panel.getByText('Пробная связь остановлена',{exact:true}).waitFor();
}

// Замедляем только отображение настоящей комнаты. Локальный обмен завершается независимо от окна.
async function replay(page,board){
  await page.evaluate(board=>{
    const host=window.atlasHost,api=host.api;
    window.reconnects=[];
    window.showConnection=patch=>{
      if(!patch){host.api=api;return;}
      host.api=async(path,args,signal)=>{
        if(path==='team'&&args?.action==='internet_reconnect'){
          window.reconnects.push(args);
          Object.assign(patch,{connection:'waiting',issue:'',error:'',can_reconnect:false});
          return {ok:true};
        }
        const data=await api(path,args,signal);
        if(path==='team'&&args?.action==='state'&&args.board===board&&
           (patch.state!=='receiving'||data.room.state==='active'))Object.assign(data.room,patch);
        return data;
      };
    };
  },board);
  return patch=>page.evaluate(patch=>window.showConnection(patch),patch);
}
async function transfer(guest,board,show){
  const panel=connect(guest),retry=button(panel,'Переподключиться');
  const progress=panel.getByRole('progressbar',{name:'Получено пакетов'});
  const copy={state:'receiving',connection:'online',issue:'',error:'',can_reconnect:false};
  await panel.getByText('Ждём первый пакет…').waitFor();
  await panel.getByText(/Владелец подтвердил доступ/).waitFor();
  assert.ok(await progress.isHidden()&&await retry.isHidden());
  assert.doesNotMatch(await panel.innerText(),/%|из 0|iroh:\/\/|atlas:\/\/|[a-f0-9]{64}/);
  await shot(guest,'waiting');
  const progressState={...copy,connection:'transferring',progress:{direction:'pull',bytes:131072,total:524288}};
  await show(progressState);
  await panel.getByText('Получаем изменения · 128 / 512 КиБ',{exact:true}).waitFor();
  assert.equal(await progress.getAttribute('value'),'131072');
  assert.equal(await progress.getAttribute('max'),'524288');
  assert.ok(await retry.isHidden());
  await shot(guest,'progress');
  const part={direction:'pull',seq:5,after:4,latest:17,offset:1048576,bytes:1310720,total:4194304};
  await show({...copy,connection:'transferring',progress:part});
  await panel.getByText('Получаем изменение 5 / 17 · 1280 / 4096 КиБ',{exact:true}).waitFor();
  await panel.getByText('Сохранено для докачки · 1024 КиБ',{exact:true}).waitFor();
  await shot(guest,'resume');
  await show({...copy,connection:'error',issue:'paused',can_reconnect:true,error:'Не удалось проверить пакет.'});
  await button(panel,'Повторить').waitFor();
  await button(panel,'Диагностика').waitFor();
  await panel.getByText(/Повтор остановлен/).waitFor();
  await shot(guest,'paused');
  await show({...copy,transfer:{received:2,total:9}});
  await panel.getByText('2 из 9',{exact:true}).waitFor();
  assert.equal(await progress.getAttribute('value'),'2');
  assert.equal(await progress.getAttribute('max'),'9');
  await shot(guest,'receiving');
  const interrupted={...copy,connection:'offline',issue:'interrupted',can_reconnect:true,
    error:'Соединение прервалось во время передачи данных.'};
  await show({...interrupted,transfer:{received:2,total:9}});
  await retry.waitFor();
  await panel.getByText(/продолжится автоматически/).waitFor();
  await panel.getByText(/Новая ссылка не нужна/).waitFor();
  await shot(guest,'interrupted');
  await guest.evaluate(()=>window.atlasLanguage.set('en'));
  await button(panel,'Reconnect').waitFor();
  await panel.getByText('2 of 9',{exact:true}).waitFor();
  assert.equal(await panel.getByRole('progressbar',{name:'Packets received'}).getAttribute('aria-valuetext'),'2 of 9');
  assert.doesNotMatch(await panel.innerText(),/[А-Яа-яЁё]|iroh:\/\/|atlas:\/\/|[a-f0-9]{64}/);
  await shot(guest,'interrupted-en');
  await guest.evaluate(()=>window.atlasLanguage.set('ru'));
  await retry.focus();
  await show({...interrupted,transfer:{received:3,total:9}});
  await panel.getByText('3 из 9',{exact:true}).waitFor();
  assert.ok(await retry.evaluate(node=>node===document.activeElement));
  assert.deepEqual(await guest.evaluate(()=>window.reconnects),[]);
  await retry.press('Enter');
  await retry.waitFor({state:'hidden'});
  assert.deepEqual(await guest.evaluate(()=>window.reconnects),[{action:'internet_reconnect',board}]);
  assert.equal(await progress.getAttribute('value'),'3');
  await show({...copy,connection:'offline',issue:'tls',transfer:{received:3,total:9},
    error:'Не удалось установить защищённое соединение.'});
  await panel.getByText('Не удалось установить защищённое соединение.').waitFor();
  assert.ok(await retry.isHidden());
  await show({...copy,connection:'offline',issue:'disabled',transfer:{received:3,total:9},
    error:'Пробный обмен через интернет выключен на этом Mac.'});
  await panel.getByText('Пробный обмен через интернет выключен на этом Mac.').waitFor();
  assert.ok(await retry.isHidden()&&await button(panel,'Через интернет').isVisible());
  assert.doesNotMatch(await panel.innerText(),/автоматически/);
  await show({state:'active',connection:'transferring',progress:{direction:'push',bytes:131072,total:524288},issue:'',error:'',can_reconnect:false});
  await panel.getByText('Отправляем изменения · 128 / 512 КиБ',{exact:true}).waitFor();
  assert.ok(await retry.isHidden());
  await show(null);
  await panel.getByText('Служба на связи').waitFor();
  assert.ok(await progress.isHidden()&&await retry.isHidden());
}

async function blobTransfer(a,b,open,actions,direct){
  const payload='<!--'+'x'.repeat(1024*1024)+'-->';
  const id=await createProject(a,payload);
  const owner=await open(a,'/index.html?item='+id),left=connect(owner);
  await owner.locator('#teamInvite').click();
  const speed=left.getByRole('checkbox',{name:'Ускорить первую загрузку'});
  const server=left.getByLabel('Служба проекта',{exact:true});
  await speed.check();
  await server.selectOption(direct);
  assert.ok(await speed.isHidden());
  await server.selectOption('internet');
  assert.equal(await speed.isChecked(),false);
  await speed.check();
  await left.getByText(/0\.4\.8/).waitFor();
  await shot(owner,'blob-invite');
  await button(left,'Создать ссылку').click();
  await button(left,'Скопировать ссылку').click();
  await left.getByText(/Ссылка скопирована/).waitFor();
  assert.equal(actions.at(-1).blobs,true);
  const board=(await settings(a)).projects.find(p=>p.source===id).board;
  assert.equal((await settings(a,board)).room.blobs,true);
  const guest=await open(b,'/library.html',true),right=connect(guest);
  await preview(guest,await owner.evaluate(()=>window.copiedLink),true);
  await right.getByText(/Первая загрузка через iroh-blobs.*128 МиБ.*64 МиБ/).waitFor();
  await shot(guest,'blob-preview');
  await right.getByLabel('Я согласен на пробную связь через iroh').check();
  await button(right,'Разрешить и подключиться').click();
  await words(guest).first().waitFor();
  const show=await replay(guest,board);
  const progress={direction:'pull',blobs:true,total:1048576,bytes:262144,offset:131072,route:'relay'};
  await show({state:'receiving',connection:'transferring',progress});
  await owner.bringToFront();
  await words(owner).first().waitFor();
  assert.ok(JSON.stringify(await words(owner).allTextContents())===JSON.stringify(await words(guest).allTextContents()));
  await left.getByLabel('Мы сверили все четыре слова, они совпали').check();
  await button(left,'Разрешить доступ').click();
  await left.getByText('Служба на связи').waitFor();
  await guest.bringToFront();
  const meter=right.getByRole('progressbar',{name:'Загрузка сжатой копии'});
  await meter.waitFor();
  assert.equal(await meter.getAttribute('value'),String(progress.bytes));
  assert.equal(await meter.getAttribute('max'),String(progress.total));
  assert.equal(await meter.getAttribute('aria-valuetext'),'Получаем сжатую копию · 25% · 256 КиБ из 1 МиБ');
  const almost=await guest.evaluate(()=>{
    const total=70*1024*1024;
    return window.atlasConnect.transferLabel({progress:{blobs:true,bytes:total-1,total}});
  });
  assert.match(almost,/99% · 69,99 МиБ из 70 МиБ/);
  assert.doesNotMatch(await right.innerText(),/Получено пакетов|Ждём первый пакет|Получаем изменение/);
  await right.getByText(/Через шлюз iroh/).waitFor();
  await shot(guest,'blob-progress');
  await show({state:'receiving',connection:'offline',issue:'interrupted',progress:null,saved:{...progress,bytes:progress.offset,offset:0}});
  await right.getByText(/продолжится автоматически/).waitFor();
  assert.equal(await meter.getAttribute('value'),String(progress.offset));
  await right.getByText('Сохранено для докачки · 12% · 128 КиБ из 1 МиБ',{exact:true}).waitFor();
  await shot(guest,'blob-resume');
  await show(null);
  await right.getByText('Первая загрузка',{exact:true}).waitFor();
  const {blobResult}= (await settings(b,board)).room;
  assert.ok(blobResult.total>0&&blobResult.original>=payload.length);
  assert.match(blobResult.route,/^(direct|relay|unknown)$/);
  assert.match(await right.innerText(),/Получено · [\d,]+ КиБ · До сжатия · 1 МиБ/);
  const accepted=(await b.api('items?id='+board)).value;
  assert.ok(accepted.package.files['home.html'].endsWith(payload));
  await guest.evaluate(()=>window.atlasLanguage.set('en'));
  await right.getByText('Initial download',{exact:true}).waitFor();
  await right.getByText(/Received · [\d.]+ KiB · Before compression · 1 MiB/).waitFor();
  assert.doesNotMatch(await right.innerText(),/[А-Яа-яЁё]|iroh:\/\/|atlas:\/\/|[a-f0-9]{64}/);
  await shot(guest,'blob-complete-en');
  await guest.close();await owner.close();
}

(async()=>{
  assert.ok(process.env.ATLAS_INTERNET_BINARY,'Для теста укажите ATLAS_INTERNET_BINARY');
  const temp=await fs.realpath(await fs.mkdtemp(path.join(process.env.ATLAS_CHECK_DIR||os.tmpdir(),'atlas-internet-')));
  const errors=[],actions=[],guestDir=path.join(temp,'guest');
  let a,b,browser;
  async function open(who,route,narrow=false){
    const page=await browser.newPage({locale:'ru-RU',colorScheme:who===a?'dark':'light',reducedMotion:'reduce',
      viewport:narrow?{width:390,height:844}:{width:1280,height:840}});
    page.on('pageerror',error=>errors.push(error.message));
    page.on('request',req=>{
      if(req.method()!=='POST'||req.url()!==who.origin+'/api/team')return;
      const {action,host,consent,...rest}=req.postDataJSON();
      if(['internet_start','internet_stop','join','share'].includes(action))actions.push({action,host,consent,...('blobs' in rest?{blobs:rest.blobs}:{})});
    });
    await page.addInitScript(()=>Object.defineProperty(navigator,'clipboard',{value:{writeText:async text=>{window.copiedLink=text;}}}));
    await page.goto(who.origin+route);
    return page;
  }
  try{
    stage('Запуск владельца и проверка согласия');
    a=await client(path.join(temp,'owner'));
    await configuredLibrary(a.origin);
    const id=await createProject(a);
    browser=await pw[engine].launch({headless:true,executablePath:process.env.ATLAS_EXECUTABLE||undefined});
    const owner=await open(a,'/index.html?item='+id);
    const left=connect(owner);
    await owner.locator('#teamInvite').click();
    await left.getByText(/Публичные узлы iroh/).waitFor();
    assert.equal(await left.getByLabel('Служба проекта',{exact:true}).inputValue(),'internet');
    assert.equal((await settings(a)).internet.enabled,false);
    assert.ok(await button(left,'Создать ссылку').isHidden());
    await shot(owner,'owner');
    await owner.evaluate(()=>window.atlasLanguage.set('en'));
    await button(left,'Allow iroh connections').waitFor();
    await left.getByText(/Public iroh nodes/).waitFor();
    await shot(owner,'owner-en');
    await owner.evaluate(()=>window.atlasLanguage.set('ru'));
    await button(left,'Отмена').click();
    assert.deepEqual(actions,[]);
    stage('Запуск локального канала');
    await owner.locator('#teamInvite').click();
    await button(left,'Разрешить связь через iroh').click();
    await button(left,'Создать ссылку').waitFor();
    assert.deepEqual(actions,[{action:'internet_start',consent:true,host:true}]);
    const channel=(await settings(a)).internet;
    assert.ok(channel.running&&channel.enabled&&Number.isInteger(channel.test_port));
    assert.match(channel.url,/^iroh:\/\/[a-f0-9]{64}:\d+$/);
    assert.doesNotMatch(await left.innerText(),/iroh:\/\/|[a-f0-9]{64}/);
    process.env.ATLAS_INTERNET_TEST_PORT=String(channel.test_port);
    stage('Создание и копирование приглашения');
    assert.equal(await left.getByRole('checkbox',{name:'Ускорить первую загрузку'}).isChecked(),false);
    await button(left,'Создать ссылку').click();
    await left.getByText(/Четыре слова появятся здесь/).waitFor();
    assert.ok(!('blobs' in actions.at(-1)));
    await left.getByText(/«Входящие»/).waitFor();
    assert.equal(await words(owner).count(),0);
    await shot(owner,'invited');
    await button(left,'Скопировать ссылку').click();
    await left.getByText(/Ссылка скопирована/).waitFor();
    const link=await owner.evaluate(()=>window.copiedLink);
    assert.ok(link?.startsWith('atlas://invite#'));
    const board=(await settings(a)).projects.find(p=>p.source===id).board;
    stage('Запуск гостя и открытие библиотеки');
    b=await client(guestDir);
    await configuredLibrary(b.origin);
    let guest=await open(b,'/library.html',true);
    stage('Предпросмотр приглашения без подключения');
    await preview(guest,link);
    await shot(guest,'guest');
    await guest.evaluate(()=>window.atlasLanguage.set('en'));
    await button(connect(guest),'Allow and connect').waitFor();
    await connect(guest).getByText(/Public iroh nodes/).waitFor();
    await shot(guest,'guest-en');
    await guest.evaluate(()=>window.atlasLanguage.set('ru'));
    await button(connect(guest),'Отклонить').click();
    assert.equal((await settings(b)).internet.enabled,false);
    assert.equal((await settings(b)).servers.length,0);
    assert.equal((await settings(a,board)).room.pending,'');
    stage('Повторный вход и сверка четырёх слов');
    await preview(guest,link);
    await connect(guest).getByLabel('Я согласен на пробную связь через iroh').check();
    assert.deepEqual(actions.map(e=>e.action),['internet_start','share']);
    await button(connect(guest),'Разрешить и подключиться').click();
    await words(guest).first().waitFor();
    assert.equal(actions.at(-1).consent,true);
    assert.equal((await settings(b)).internet.hosting,false);
    assert.equal((await b.api('items')).length,0);
    const guestWords=await words(guest).allTextContents();
    assert.equal(guestWords.length,4);
    const show=await replay(guest,board);
    await show({connection:'offline',issue:'timeout',error:'Служба не ответила вовремя.',can_reconnect:true});
    const retry=button(connect(guest),'Переподключиться');
    await retry.waitFor();
    assert.ok(JSON.stringify(await words(guest).allTextContents())===JSON.stringify(guestWords));
    await show(null);await retry.waitFor({state:'hidden'});
    await owner.bringToFront();await words(owner).first().waitFor();
    assert.ok(JSON.stringify(await words(owner).allTextContents())===JSON.stringify(guestWords));
    stage('Возврат к запросу через «Входящие»');
    await button(left,'Закрыть').click();await left.waitFor({state:'hidden'});
    await button(owner,'К проектам').click();
    await button(owner.getByRole('navigation',{name:'Рабочее пространство'}),'Входящие').click();
    await owner.locator('#hub-stream').getByRole('button',{name:/Подтвердите новый Mac/}).click();
    await words(owner).first().waitFor();
    assert.ok(JSON.stringify(await words(owner).allTextContents())===JSON.stringify(guestWords));
    assert.ok(await button(left,'Разрешить доступ').isDisabled());
    const check=left.getByLabel('Мы сверили все четыре слова, они совпали');
    await check.check();await check.focus();
    const ownerView=await replay(owner,board);
    await ownerView({connection:'offline',issue:'network',error:'Не удалось связаться со службой.'});
    await left.getByText('Не удалось связаться со службой.').waitFor();
    assert.ok(await check.isChecked()&&await check.evaluate(node=>node===document.activeElement));
    assert.ok(await button(left,'Переподключиться').isHidden());
    await ownerView(null);
    await left.getByRole('alert').waitFor({state:'hidden'});
    await show({state:'receiving',connection:'online',transfer:{received:0,total:0}});
    await button(left,'Разрешить доступ').click();
    await left.getByText('Служба на связи').waitFor();
    stage('Пакеты общей копии, обрыв и ручное восстановление');
    await guest.bringToFront();await transfer(guest,board,show);
    await show({connection:'offline',issue:'network',error:'Не удалось связаться со службой.',can_reconnect:true});
    await retry.waitFor();
    await show(null);await connect(guest).getByText('Служба на связи').waitFor();
    assert.ok(await retry.isHidden());
    assert.deepEqual(actions.map(e=>e.action),['internet_start','share','join']);
    assert.equal((await b.api('items'))[0].id,board);
    await button(connect(guest),'Через интернет').click();
    await prefs(guest).getByText('Каналы по приглашению').waitFor();
    await shot(guest,'guest-settings');
    stage('Остановка канала и отправка сообщения без связи');
    await button(prefs(guest),'Остановить связь через интернет').click();
    await button(prefs(guest).locator('.ap-question'),'Отмена').click();
    assert.equal((await settings(b)).internet.enabled,true);
    await stopThroughSettings(guest);
    assert.equal((await settings(b)).internet.enabled,false);
    await guest.goto(b.origin+'/index.html?item='+board+'#panel=chat');
    const composer=guest.getByLabel('Сообщение команде');
    await composer.fill('Проверка отложенной доставки');
    await composer.press('Enter');
    await guest.locator('#teamPanel').getByText('Проверка отложенной доставки',{exact:true}).waitFor();
    assert.ok((await settings(b,board)).room.queued>0);
    stage('Перезапуск гостя и доставка очереди');
    await guest.close();await b.stop();b=null;
    b=await client(guestDir);
    guest=await open(b,'/index.html?item='+board);
    await guest.locator('#teamSettings').click();
    await nav(guest,'Через интернет');
    assert.equal((await settings(b)).internet.enabled,false);
    await button(prefs(guest),'Разрешить и возобновить связь').click();
    await prefs(guest).getByText('Пробная связь через интернет разрешена').waitFor();
    assert.deepEqual(actions.at(-1),{action:'internet_start',host:false,consent:true});
    await owner.bringToFront();
    await left.getByRole('link',{name:'Открыть общий проект'}).click();
    await owner.locator('#teamToggle').click();
    await owner.locator('#teamPanel').getByText('Проверка отложенной доставки',{exact:true}).waitFor();
    assert.equal((await a.team('state',{board})).feed.filter(e=>e.text==='Проверка отложенной доставки').length,1);
    stage('Проверка независимой остановки каналов');
    await owner.locator('#teamSettings').click();
    await nav(owner,'Служба обмена');
    assert.doesNotMatch(await prefs(owner).innerText(),/iroh:\/\/|[a-f0-9]{64}/);
    await nav(owner,'Напрямую между Mac');
    assert.equal(await prefs(owner).getByLabel('Сетевой адрес этого Mac').inputValue(),'127.0.0.1');
    await button(prefs(owner),'Запустить прямую связь').click();
    await prefs(owner).getByText('Прямая связь запущена').waitFor();
    stage('Ускоренная первая загрузка HTML через iroh-blobs');
    await blobTransfer(a,b,open,actions,(await settings(a)).direct.url);
    await owner.bringToFront();
    await nav(owner,'Через интернет');
    await stopThroughSettings(owner);
    const final=await settings(a);
    assert.ok(!final.internet.enabled&&!final.internet.running&&final.direct.running);
    assert.deepEqual(errors,[]);
  }catch(error){
    reportFailure(error);
    return;
  }finally{
    stage('Закрытие браузера и временных профилей');
    await browser?.close();await b?.stop();await a?.stop();
    await fs.rm(temp,{recursive:true,force:true});
  }
  console.log('PASS',engine,'явное согласие, обычное приглашение, четыре слова, очередь, iroh-blobs и независимая остановка iroh');
})().catch(reportFailure);
