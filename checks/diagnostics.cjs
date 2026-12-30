const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const pw = require(process.env.ATLAS_PLAYWRIGHT || 'playwright');
const {client,configuredLibrary} = require('./clients.cjs');

const engine=process.env.ATLAS_ENGINE||'chromium';
const button=(scope,name)=>scope.getByRole('button',{name,exact:true});
const privateValue='do-not-include';
const modal=page=>page.locator('#atlasPreferences');
const nav=(page,name)=>button(modal(page).getByRole('navigation'),name).click();
const language=(page,lang)=>page.evaluate(value=>window.atlasLanguage.set(value),lang);
async function shot(page,label){
  if(process.env.ATLAS_SHOTS)await page.screenshot({
    path:path.join(process.env.ATLAS_SHOTS,engine+'-diagnostics-'+label+'.png'),animations:'disabled'
  });
}

async function narrow(page,label){
  await page.emulateMedia({colorScheme:'dark'});
  await page.locator('html[data-atlas-color=dark]').waitFor();
  for(const width of [320,390]){
    await page.setViewportSize({width,height:844});
    assert.ok(await modal(page).evaluate(n=>[n,...n.querySelectorAll('form,pre')].every(el=>el.scrollWidth<=el.clientWidth)),label+' '+width);
  }
  await shot(page,label+'-narrow');
  await page.setViewportSize({width:1280,height:840});
  await page.emulateMedia({colorScheme:'light'});
}

async function relays(page,host){
  const panel=modal(page),radio=name=>panel.getByRole('radio',{name,exact:true});
  await nav(page,'Через интернет');
  await panel.getByText('62 мс').waitFor();
  assert.equal(await panel.getByRole('radio').count(),5);
  assert.ok(await radio('Автоматически').isChecked());
  const cells=name=>panel.getByRole('row').filter({hasText:name}).getByRole('cell').allTextContents();
  assert.deepEqual(await cells('Европа'),['—','62 мс','0%','180 мс']);
  assert.deepEqual(await cells('Восток США'),['168 мс','125 мс','20%','360 мс']);
  assert.deepEqual(await cells('Запад США'),['245 мс','—','—','180 мс']);
  assert.deepEqual(await cells('Азия и Океания'),['—','—','—','Нет ответа']);
  await panel.getByText('Лучший по замерам · Восток США').waitFor();
  await panel.getByText('Стабильный',{exact:true}).waitFor();
  await panel.getByText('Подключение пока не подтверждено').waitFor();
  await shot(page,'relays');
  const scan=button(panel,'Проверить сейчас');
  await scan.click();
  await panel.locator('form:not([inert])').waitFor();
  // В изолированном режиме iroh не подключается к публичному шлюзу.
  await page.evaluate(()=>{
    const api=window.atlasHost.api;
    window.atlasHost.api=async(route,args,signal)=>{
      const state=await api(route,args,signal);
      if(route==='team'&&args?.action?.startsWith('relay_'))state.active=state.choice==='auto'?['eu','use']:['eu'];
      return state;
    };
  });
  await radio('Европа').check();
  const warning=panel.getByText(/Шлюз не ответил по UDP/);
  await warning.waitFor();
  const west=radio('Запад США');
  await west.focus();
  await west.press('Space');
  await panel.getByText('Запрошен · Запад США').waitFor();
  await panel.getByText('Подключено · Европа').waitFor();
  assert.ok(await warning.isHidden());
  assert.equal((await host.team('relay_status')).choice,'usw');
  assert.ok(await west.evaluate(n=>document.activeElement===n));
  await narrow(page,'relays');
  await language(page,'en');
  await button(panel,'Check now').waitFor();
  assert.equal((await cells('US West'))[3],'180 ms');
  assert.doesNotMatch(await panel.innerText(),/[А-Яа-яЁё]/);
  await shot(page,'relays-en');
  await language(page,'ru');
  await nav(page,'Мой профиль');
  await panel.getByLabel('Имя в обсуждениях').waitFor();
  await nav(page,'Через интернет');
  await panel.getByText('Запрошен · Запад США').waitFor();
  assert.ok(await west.isChecked());
  await radio('Автоматически').check();
  await panel.getByText('Лучший по замерам · Восток США').waitFor();
  await panel.getByText('Подключено · Европа · Восток США').waitFor();
  assert.equal((await host.team('relay_status')).choice,'auto');
  const port=panel.getByRole('switch',{name:'Автопроброс UDP-порта'});
  assert.equal(await port.isChecked(),false);
  await port.click();
  await panel.getByText(/открыть UDP-порт для входящих соединений/).waitFor();
  await button(panel,'Отмена').click();
  assert.equal(await port.isChecked(),false);
  assert.equal((await host.team('relay_status')).portmap,false);
  await port.click();
  await button(panel,'Разрешить проброс порта').click();
  await panel.locator('form:not([inert])').waitFor();
  assert.ok(await port.isChecked());
  assert.equal((await host.team('relay_status')).portmap,true);
  const pending=panel.getByText('Изменение вступит в силу после перезапуска Атласа.');
  await pending.waitFor();
  await shot(page,'portmap');
  await port.click();
  await panel.locator('form:not([inert])').waitFor();
  assert.equal((await host.team('relay_status')).portmap,false);
  assert.ok(await pending.isHidden());
}

async function journal(page,host){
  const panel=modal(page),search=panel.getByRole('searchbox');
  await search.fill('отладка');
  await search.press('Enter');
  const enabled=panel.getByRole('switch',{name:'Режим отладки'});
  await enabled.waitFor();
  assert.equal((await host.team('debug_status')).enabled,false);
  assert.ok(await button(panel,'Скачать отчёт').isDisabled());
  await shot(page,'disabled');
  await emptyReport(page);
  const fail=route=>route.request().postDataJSON().action==='debug_set'?route.abort():route.continue();
  await page.route('**/api/team',fail);
  await enabled.press('Space');
  await panel.getByRole('alert').waitFor();
  assert.ok(!(await enabled.isChecked()));
  await page.unroute('**/api/team',fail);
  await enabled.check();
  await panel.getByText('Режим отладки включён').waitFor();
  assert.equal((await host.team('debug_status')).enabled,true);
  await host.team('debug_event',{area:'ui',operation:'render',code:'TypeError',status:500,
    trace:['workspace.js:12:34','/Users/'+privateValue+'/workspace.js:33'],message:privateValue,html:'<img>'});
  await panel.getByText('Неверный тип данных.').waitFor();
  const summary=panel.locator('summary').filter({hasText:'Неверный тип данных.'});
  await summary.press('Enter');
  const trace=panel.locator('pre').filter({hasText:'workspace.js:12:34'});
  await trace.waitFor();
  assert.match(await trace.innerText(),/status=500/);
  assert.ok(!(await panel.innerText()).includes(privateValue));
  await shot(page,'journal');
  const filter=panel.getByLabel('Фильтр журнала');
  await filter.selectOption('errors');
  assert.ok(await panel.getByText('Режим отладки включён').isHidden());
  assert.ok(await trace.isVisible());
  await narrow(page,'journal');
  await language(page,'en');
  await panel.getByRole('switch',{name:'Debug mode'}).waitFor();
  assert.doesNotMatch(await panel.innerText(),/[А-Яа-яЁё]/);
  await shot(page,'journal-en');
  await language(page,'ru');
  await enabled.uncheck();
  await panel.locator('form:not([inert])').waitFor();
  assert.equal((await host.team('debug_status')).enabled,false);
  assert.ok(await trace.isVisible());
  await reports(page,host);
  await button(panel,'Очистить журнал').click();
  await button(panel,'Отмена').click();
  assert.ok(await trace.isVisible());
  await button(panel,'Очистить журнал').click();
  await button(panel.locator('.ap-question'),'Очистить журнал').click();
  await panel.getByText('Журнал очищен').waitFor();
  assert.deepEqual((await host.team('debug_status')).events,[]);
  assert.ok(await button(panel,'Скачать отчёт').isDisabled());
  await page.keyboard.press('Escape');
  await panel.waitFor({state:'hidden'});
}

async function emptyReport(page){
  const panel=modal(page),prepare=button(panel,'Сообщить об ошибке');
  const subject=panel.getByRole('textbox',{name:'Что произошло?'});
  const open=button(panel,'Открыть черновик на GitHub');
  await prepare.click();
  await subject.waitFor();
  assert.ok(await subject.evaluate(n=>document.activeElement===n));
  assert.ok(await open.isDisabled());
  const phrase='При переключении зависает окно';
  await subject.fill(phrase);
  await shot(page,'empty-draft');
  await narrow(page,'empty-draft');
  await button(panel,'К журналу').click();
  await prepare.click();
  assert.equal(await subject.inputValue(),phrase);
  for(const unsafe of ['/Users/'+privateValue+'/project.html','name@example.test','token='+privateValue]){
    await subject.fill(unsafe);
    await open.click();
    await panel.getByRole('alert').waitFor();
    assert.ok(await subject.evaluate(n=>document.activeElement===n));
  }
  assert.deepEqual(await page.evaluate(()=>window.issues),[]);
  await subject.fill(phrase);
  await open.click();
  const [draft]=await page.evaluate(()=>window.issues.splice(0));
  assert.equal(draft.title,'[Атлас] '+phrase);
  assert.match(draft.body,/^Atlas [^\n]+$/);
  await subject.fill(phrase+' + тест & повтор');
  await page.evaluate(()=>{
    const handlers=window.webkit.messageHandlers,handler=handlers.atlasIssue;
    delete handlers.atlasIssue;
    const click=HTMLAnchorElement.prototype.click;
    HTMLAnchorElement.prototype.click=function(){
      window.issueLink=this.href;
      handlers.atlasIssue=handler;
      HTMLAnchorElement.prototype.click=click;
    };
  });
  await open.click();
  const url=new URL(await page.evaluate(()=>window.issueLink));
  assert.equal(url.origin+url.pathname,'https://github.com/washka20-atlas/atlas/issues/new');
  assert.deepEqual(Object.fromEntries(url.searchParams),{
    template:'bug-macos.md',title:'[Атлас] '+phrase+' + тест & повтор',body:draft.body,
  });
  const metadata=draft.body+'\napi.library-meta · timeout';
  await panel.locator('pre:visible').evaluate((node,body)=>{node.textContent=body;},metadata);
  await open.click();
  assert.deepEqual(await page.evaluate(()=>window.issues.splice(0)),[
    {title:'[Атлас] '+phrase+' + тест & повтор',body:metadata},
  ]);
  await subject.fill('');
  await page.keyboard.press('Escape');
  await prepare.waitFor();
}

async function reports(page,host){
  const panel=modal(page),filter=panel.getByLabel('Фильтр журнала');
  const trace=panel.locator('pre').filter({hasText:'workspace.js:12:34'});
  const {report,issue}=await host.team('debug_report');
  assert.ok(!report.includes(privateValue)&&!issue.includes(privateValue));
  await button(panel,'Скопировать отчёт').click();
  await panel.getByText('Отчёт скопирован').waitFor();
  assert.equal(await page.evaluate(()=>window.copied),report);
  const received=page.waitForEvent('download');
  await button(panel,'Скачать отчёт').click();
  const download=await received;
  assert.equal(download.suggestedFilename(),'Atlas-diagnostics.txt');
  assert.equal(await fs.readFile(await download.path(),'utf8'),report);
  await button(panel,'Сообщить об ошибке').click();
  await panel.getByText('После публикации запись увидят все.').waitFor();
  assert.equal(await panel.locator('pre:visible').textContent(),issue);
  assert.deepEqual(await page.evaluate(()=>window.issues),[]);
  await shot(page,'preview');
  await page.keyboard.press('Escape');
  await trace.waitFor();
  assert.equal(await filter.inputValue(),'errors');
  assert.deepEqual(await page.evaluate(()=>window.issues),[]);
  await button(panel,'Сообщить об ошибке').click();
  await button(panel,'Открыть черновик на GitHub').click();
  assert.deepEqual(await page.evaluate(()=>window.issues),[{title:'[Интерфейс] Отрисовка. Неверный тип данных.',body:issue}]);
  await narrow(page,'preview');
  await button(panel,'К журналу').click();
  assert.ok(await trace.isVisible());
}

async function withoutSettings(page){
  const panel=modal(page);
  await page.route('**/api/team',route=>route.request().postDataJSON().action==='settings'?route.abort():route.continue());
  await button(page,'Настройки').click();
  await panel.getByText('Не удалось получить настройки этого Mac.').waitFor();
  await nav(page,'Диагностика');
  await panel.getByText('Журнал пуст. Сообщить об ошибке можно и без записей.').waitFor();
  assert.ok(await panel.getByRole('switch',{name:'Режим отладки'}).isEnabled());
  await language(page,'en');
  await button(panel,'Report a bug').click();
  await panel.getByRole('textbox',{name:'What happened?'}).waitFor();
  await button(panel,'Open draft on GitHub').waitFor();
  assert.doesNotMatch(await panel.innerText(),/[А-Яа-яЁё]/);
  await page.keyboard.press('Escape');
  await button(panel,'Report a bug').waitFor();
  await page.keyboard.press('Escape');
  await panel.waitFor({state:'hidden'});
}

(async()=>{
  const temp=await fs.mkdtemp(path.join(process.env.ATLAS_CHECK_DIR||os.tmpdir(),'atlas-diagnostics-'));
  let host,browser;
  try{
    host=await client(temp);
    await configuredLibrary(host.origin);
    if(process.env.ATLAS_INTERNET_BINARY)await host.team('internet_start',{consent:true,host:false});
    browser=await pw[engine].launch({headless:true,executablePath:process.env.ATLAS_EXECUTABLE||undefined});
    const page=await browser.newPage({locale:'ru-RU',colorScheme:'light',reducedMotion:'reduce',viewport:{width:1280,height:840}});
    const errors=[],commands=[];
    page.on('pageerror',error=>errors.push(error.message));
    page.on('request',req=>{
      if(req.method()==='POST'&&req.url()===host.origin+'/api/team')commands.push(req.postDataJSON().action);
    });
    await page.route(/^https?:\/\/(?!127\.0\.0\.1:)/,route=>{errors.push('Внешний запрос');return route.abort();});
    await page.addInitScript(()=>{
      window.issues=[];
      window.webkit={messageHandlers:{atlasIssue:{postMessage:text=>window.issues.push(text)}}};
      Object.defineProperty(navigator,'clipboard',{value:{
        write:async([item])=>{window.copied=await (await item.getType('text/plain')).text();},
        writeText:async text=>{window.copied=text;}
      }});
    });
    await page.goto(host.origin+'/library.html');
    await button(page,'Настройки').click();
    if(process.env.ATLAS_INTERNET_BINARY)await relays(page,host);
    else console.log('SKIP шлюзы без ATLAS_INTERNET_BINARY');
    const previous=commands.length;
    await journal(page,host);
    if(process.env.ATLAS_INTERNET_BINARY){
      assert.ok(commands.includes('relay_scan'));
      await host.team('relay_portmap',{enabled:true,consent:true});
      await host.team('internet_stop');
      await page.goto('about:blank');
      await host.stop();
      host=await client(temp);
      await page.goto(host.origin+'/library.html');
      await button(page,'Настройки').click();
      await nav(page,'Через интернет');
      await modal(page).getByText('Выключена').waitFor();
      assert.ok(await button(modal(page),'Проверить сейчас').isHidden());
      const port=modal(page).getByRole('switch',{name:'Автопроброс UDP-порта'});
      await port.waitFor();
      assert.ok(await port.isChecked());
      await shot(page,'offline-portmap');
      await port.click();
      await port.waitFor({state:'hidden'});
      const {internet}=await host.team('settings');
      assert.equal(internet.enabled,false);
      assert.equal(internet.portmap,false);
      assert.ok(commands.slice(previous).includes('relay_portmap'));
      assert.ok(!commands.slice(previous).some(action=>['relay_scan','internet_start'].includes(action)));
      await page.keyboard.press('Escape');
      await modal(page).waitFor({state:'hidden'});
    }
    await withoutSettings(page);
    assert.ok(!commands.slice(previous).includes('relay_status'));
    assert.deepEqual(errors,[]);
    console.log('PASS',engine,'диагностика, очистка, копирование, выгрузка, черновик GitHub и язык');
  }finally{
    await browser?.close();
    await host?.stop();
    await fs.rm(temp,{recursive:true,force:true});
  }
})().catch(error=>{console.error(error);process.exitCode=1;});
