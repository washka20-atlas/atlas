// Use only the bundled registry and a new loopback library. No page overrides or external requests.
const assert=require('node:assert/strict');
const fs=require('node:fs/promises');
const os=require('node:os');
const path=require('node:path');
const {execFileSync}=require('node:child_process');
const {client,configuredLibrary,services:loopback}=require('./clients.cjs');
const pw=require(process.env.ATLAS_PLAYWRIGHT||'playwright');
const engine=process.env.ATLAS_ENGINE||'webkit';
const button=(node,name)=>node.getByRole('button',{name,exact:true});
const services=['discussions','tasks','assistants','backups','notifications','tools','lessons','diagnostics','team'];

// The host has already committed or read the transaction; only delivery to WebKit is delayed.
async function holdResponse(page,url,match){
  let accept,release;
  const ready=new Promise(resolve=>{accept=resolve;});
  const gate=new Promise(resolve=>{release=resolve;});
  const handler=async route=>{
    if(!match(route.request()))return route.continue();
    const response=await route.fetch();
    accept(response.status());await gate;
    await route.fulfill({response});
  };
  await page.route(url,handler);
  return {
    async ready(){
      let timeout;
      try{
        const deadline=new Promise((_,reject)=>{timeout=setTimeout(()=>reject(Error('Не получен ответ '+url)),10000);});
        assert.equal(await Promise.race([ready,deadline]),200);
      }finally{clearTimeout(timeout);}
    },
    async release(){release();await page.unroute(url,handler);}
  };
}

async function run(){
  const core=process.env.ATLAS_CORE_BINARY;
  assert.ok(core,'Нужен atlas-core с пакетами служб');
  const root=await fs.realpath(await fs.mkdtemp(path.join(process.env.ATLAS_CHECK_DIR||os.tmpdir(),'atlas-hot-')));
  const state=path.join(root,'state'),errors=[],actions=[];
  const registry=change=>JSON.parse(execFileSync(core,[path.join(state,'library.sqlite3'),'plugins'],{
    input:JSON.stringify(change),env:{...process.env,ATLAS_TESTING:'1',ATLAS_STATE_DIR:state}
  }));
  function enable(keys){
    const ids=keys.map(k=>'atlas.'+k),plan=registry({action:'plan',ids});
    const approved=Object.fromEntries(plan.map(p=>[p.manifest.id,p.hash]));
    registry({action:'enable',ids,approved});
  }
  function disable(keys){
    for(const key of keys)registry({action:'disable',id:'atlas.'+key});
  }
  let host,browser,relay;
  async function open(query){
    const page=await browser.newPage({locale:'ru-RU',viewport:{width:1380,height:840},reducedMotion:'reduce'});
    page.setDefaultTimeout(10000);
    page.on('pageerror',e=>errors.push(e.stack||e.message));
    page.on('request',req=>{
      const url=new URL(req.url());
      if(url.origin===host.origin&&url.pathname.startsWith('/api/')){
        actions.push(url.pathname==='/api/team'?req.postDataJSON().action:url.pathname);
      }
    });
    await page.route(/^https?:\/\/(?!127\.0\.0\.1:)/,r=>{errors.push('Внешний запрос');return r.abort();});
    await page.goto(host.origin+'/index.html?'+query);
    await page.waitForFunction(()=>window.atlasCollab?.overview()?.profile&&window.atlasApplyPlugins);
    return page;
  }
  async function apply(page){
    const result=await page.evaluate(()=>window.atlasHost.api('services',{}));
    await synced(page,result.services);
    return result.services;
  }
  async function synced(page,flags){
    await page.waitForFunction(f=>Object.keys(f).every(k=>window.atlasServices[k]===f[k]),flags);
  }
  async function shot(page,id){
    if(process.env.ATLAS_SHOTS)await page.screenshot({path:path.join(process.env.ATLAS_SHOTS,engine+'-hot-'+id+'.png'),animations:'disabled'});
  }
  try{
    host=await client(root);
    await configuredLibrary(host.origin);
    const id='delivery',title='Доставка',screens=['one','two'].map(key=>({id:key,file:key+'.html',title:key,width:460,height:300}));
    const files={'one.html':'<label>Город<input></label>','two.html':'<h2>Пункт выдачи</h2>'};
    await host.api('items?id='+id,{rev:0,value:{id,title,kind:'board',count:2,time:Date.now(),package:{schema:1,key:id,name:title,files,screens}}});
    disable(services);
    const cold=await host.api('services',{});
    assert.ok(services.every(key=>cold.services[key]===false));
    await assert.rejects(host.api('services',{services:{tasks:true}}));
    browser=await pw[engine].launch({headless:true,executablePath:process.env.ATLAS_EXECUTABLE||undefined});
    const hub=await open('library');
    await hub.locator('#libquery').fill('достав');
    const query=await hub.locator('#libquery').elementHandle();
    assert.equal(await hub.locator('#hub-nav [data-nav=chat]').count(),0);
    const page=await open('item='+id);
    await page.waitForFunction(()=>document.documentElement.dataset.canvasPlugin==='ready');
    assert.equal(await page.locator('#mode-chat,#mode-jobs,#reviewButton,#discussionPin').count(),0);
    assert.ok(!actions.includes('watch'));
    await page.locator('.navscreen[data-id="one"]').click();
    await page.locator('.card[data-id="one"] .run-inline').click();
    const field=page.frameLocator('.card[data-id="one"] .live-frame').getByLabel('Город');
    await field.fill('Петрозаводск');
    const input=await field.elementHandle();
    const geometry=()=>page.evaluate(()=>({x:camera.x,y:camera.y,k:camera.k,ids:window.atlasCanvas.selection().ids}));
    await page.waitForFunction(()=>!cameraFlight);
    const before=await geometry();
    await page.evaluate(()=>{
      window.hotEvents=0;
      addEventListener('atlas-services-changed',()=>window.hotEvents++);
    });
    enable(services);
    const active=await apply(page);
    assert.ok(services.every(key=>active[key]===true));
    await page.locator('#mode-chat').waitFor();
    await page.locator('#mode-jobs').waitFor();
    await page.locator('#reviewButton').waitFor();
    await page.locator('#discussionPin').waitFor();
    await page.locator('#teamInvite').waitFor();
    await apply(page);
    assert.equal(await page.evaluate(()=>window.hotEvents),1);
    await hub.bringToFront();
    await synced(hub,active);
    await hub.locator('#hub-nav [data-nav=chat]').waitFor();
    assert.ok(await query.evaluate(input=>input.isConnected&&input.value==='достав'));
    await hub.locator('#libquery').fill('');
    await hub.locator('#libnew').click();
    const titleField=hub.locator('#libdialog input');
    await titleField.fill('Ещё не сохранено');
    const titleInput=await titleField.elementHandle();
    await page.bringToFront();
    assert.deepEqual(await geometry(),before);
    await page.locator('#mode-chat').click();
    for(let i=0;i<16;i++)await host.team('message',{board:id,text:'Обновление доставки '+i});
    const feed=page.locator('.at-feed');
    await feed.getByText('Обновление доставки 15',{exact:true}).waitFor();
    const composer=page.locator('.at-composer textarea');
    await composer.fill('Черновик обсуждения');
    await composer.evaluate(node=>node.setSelectionRange(2,7));
    const scroll=await feed.evaluate(node=>{node.scrollTop=41;return node.scrollTop;});
    assert.ok(scroll>0);
    const original=await composer.elementHandle();
    const refresh=await holdResponse(page,'**/api/team',req=>req.postDataJSON().action==='state');
    try{
      disable(['discussions']);await apply(page);
      assert.equal(await page.locator('#mode-chat,#discussionPin').count(),0);
      await page.locator('#mode-jobs').waitFor();
      enable(['discussions']);await apply(page);
      await composer.waitFor();
      await refresh.ready();
      assert.ok(await original.evaluate(n=>n.isConnected&&n.value==='Черновик обсуждения'));
      assert.equal(await feed.evaluate(n=>n.scrollTop),scroll);
      assert.deepEqual(await composer.evaluate(n=>[n.selectionStart,n.selectionEnd,document.activeElement===n]),[2,7,true]);
    }finally{await refresh.release();}
    await host.team('message',{board:id,text:'Служба снова доступна'});
    await feed.getByText('Служба снова доступна',{exact:true}).waitFor();
    assert.equal(await feed.evaluate(n=>n.scrollTop),scroll);
    await page.locator('#mode-canvas').click();
    await page.locator('.menu summary').click();
    await page.locator('#bridgeMenu').waitFor();
    disable(['tools']);await apply(page);
    assert.ok(await page.locator('#bridgeMenu').isHidden());
    enable(['tools']);await apply(page);
    await page.locator('#bridgeMenu').waitFor();
    await page.locator('.menu summary').click();
    // Keep an unsubmitted invitation local. The paired test service listens only on 127.0.0.1.
    relay=await loopback(root);await relay.start();
    const pair=JSON.parse(relay.pair());
    assert.equal(new URL(pair.url).hostname,'127.0.0.1');
    await host.team('pair',pair);
    await page.locator('#teamInvite').click();
    const invite=page.locator('#atlasConnect'),role=invite.getByLabel('Роль',{exact:true});
    await invite.getByLabel('Служба проекта',{exact:true}).selectOption(pair.url);
    await role.selectOption('viewer');
    await invite.getByText('Проверить состав',{exact:true}).click();
    const originalRole=await role.elementHandle();
    async function pauseCanvas(){
      disable(['canvas']);await apply(page);
      await page.locator('#atlasPaused').waitFor();
      assert.equal(await page.evaluate(()=>window.atlasPagePaused),true);
      enable(['canvas']);await apply(page);
      await page.waitForFunction(()=>!window.atlasPagePaused&&document.documentElement.dataset.canvasPlugin==='ready');
      await page.locator('#atlasPaused').waitFor({state:'hidden'});
    }
    await pauseCanvas();
    assert.ok(await originalRole.evaluate(n=>n.isConnected&&n.value==='viewer'));
    disable(['team']);await apply(page);
    await invite.waitFor({state:'hidden'});
    assert.ok(await page.locator('#teamInvite').isHidden());
    enable(['team']);await apply(page);
    await invite.waitFor();
    assert.ok(await originalRole.evaluate(n=>n.isConnected&&n.value==='viewer'));
    assert.equal(await invite.getByLabel('Служба проекта',{exact:true}).inputValue(),pair.url);
    assert.ok(await invite.locator('details').evaluate(n=>n.open));
    assert.ok(!actions.includes('share')&&!actions.includes('internet_start'));
    await button(invite,'Отмена').click();
    await invite.waitFor({state:'hidden'});
    await page.locator('#teamSettings').click();
    const prefs=page.locator('#atlasPreferences');
    await button(prefs,'Мои помощники').click();
    await button(prefs,'Добавить помощника').click();
    const name=prefs.getByLabel('Имя в обсуждениях',{exact:true});
    await name.fill('Мой локальный редактор');
    const originalName=await name.elementHandle();
    await pauseCanvas();
    assert.ok(await originalName.evaluate(n=>n.isConnected&&n.value==='Мой локальный редактор'));
    disable(['assistants']);await apply(page);
    assert.ok(await name.isHidden());
    assert.ok(await button(prefs,'Мои помощники').isHidden());
    enable(['assistants']);await apply(page);
    await name.waitFor();
    assert.ok(await originalName.evaluate(n=>n.isConnected&&n.value==='Мой локальный редактор'));
    assert.ok(!actions.includes('model_check'));
    await button(prefs,'Закрыть').click();
    await button(prefs,'Не сохранять').click();
    await page.locator('#teamSettings').click();
    await button(prefs,'Уведомления и данные').click();
    await prefs.getByLabel('Начало',{exact:true}).fill('22:30');
    disable(['backups']);await apply(page);
    assert.ok(await prefs.locator('.ap-backups').isHidden());
    assert.equal(await prefs.getByLabel('Начало',{exact:true}).inputValue(),'22:30');
    disable(['notifications']);enable(['backups']);await apply(page);
    assert.ok(await prefs.getByLabel('Начало',{exact:true}).isHidden());
    await prefs.locator('.ap-backups').waitFor();
    enable(['notifications']);await apply(page);
    assert.equal(await prefs.getByLabel('Начало',{exact:true}).inputValue(),'22:30');
    await button(prefs,'Закрыть').click();await button(prefs,'Не сохранять').click();
    await page.locator('#teamSettings').click();
    await button(prefs,'Диагностика').click();
    await prefs.getByRole('switch',{name:'Режим отладки'}).waitFor();
    disable(['diagnostics']);await apply(page);
    await prefs.getByText('Плагин выключен на этом Mac.',{exact:true}).waitFor();
    const baseline=actions.filter(a=>a==='debug_status').length;
    for(let i=0;i<20;i++){
      disable(['discussions']);await apply(page);
      assert.equal(await page.locator('#mode-chat,#discussionPin,#reviewButton').count(),0);
      enable(['discussions']);await apply(page);
      for(const selector of ['#mode-chat','#discussionPin','#reviewButton','.live-layer'])assert.equal(await page.locator(selector).count(),1);
    }
    assert.equal(actions.filter(a=>a==='debug_status').length,baseline);
    enable(['diagnostics']);await apply(page);
    await prefs.getByRole('switch',{name:'Режим отладки'}).waitFor();
    await button(prefs,'Закрыть').click();
    assert.ok(await input.evaluate(n=>n.isConnected&&n.value==='Петрозаводск'));
    assert.deepEqual(await geometry(),before);
    await shot(page,'canvas');
    await page.locator('#mode-chat').click();
    await page.locator('.at-filters').getByRole('button',{name:'Люди'}).click();
    await host.team('model_save',{config:{kind:'openai',name:'Локальный редактор',url:host.origin+'/v1',model:'test'}});
    await page.locator('.ws-person').filter({hasText:'Локальный редактор'}).waitFor();
    await button(page.locator('.at-composer'),'Спросить ИИ').click();
    const prompt=page.locator('.at-ask textarea').first();
    await prompt.fill('Оставить вопрос без отправки');
    const originalPrompt=await prompt.elementHandle();
    disable(['assistants','team']);await apply(page);
    await prompt.waitFor({state:'hidden'});
    assert.ok(await button(page.locator('.at-composer'),'Спросить ИИ').isHidden());
    assert.ok(await page.locator('#mode-jobs').isVisible());
    enable(['assistants','team']);await apply(page);
    await prompt.waitFor();
    assert.ok(await originalPrompt.evaluate(n=>n.isConnected&&n.value==='Оставить вопрос без отправки'));
    await button(page.locator('.at-ask'),'Закрыть').click();
    assert.ok(!actions.includes('model_check')&&!actions.includes('ask'));
    assert.equal(await page.locator('.at-filters [aria-pressed=true]').textContent(),'Люди');
    disable(['tasks']);await apply(page);
    assert.equal(await page.locator('#mode-jobs').count(),0);
    assert.ok(await button(page.locator('.at-composer'),'Спросить ИИ').isHidden());
    assert.equal(await page.locator('.at-filters [aria-pressed=true]').textContent(),'Люди');
    enable(['tasks']);await apply(page);
    await button(page.locator('.at-composer'),'Спросить ИИ').waitFor();
    assert.equal(await composer.inputValue(),'Черновик обсуждения');
    const sent=await holdResponse(page,'**/api/team',req=>req.postDataJSON().action==='message');
    try{
      await composer.press('Enter');
      await sent.ready();
      assert.equal(await page.evaluate(()=>window.atlasFlushCommands(['atlas.diagnostics'])),true);
      assert.equal(await page.evaluate(()=>window.atlasFlushCommands(['atlas.discussions'])),false);
      disable(['canvas']);await apply(page);
      await page.locator('#atlasPaused').waitFor();
    }finally{await sent.release();}
    await page.waitForFunction(()=>document.querySelector('.at-composer textarea').value==='');
    enable(['canvas']);await apply(page);
    await page.waitForFunction(()=>!window.atlasPagePaused);
    assert.equal(await page.evaluate(()=>window.atlasFlushCommands()),true);
    await page.locator('.at-feed').getByText('Черновик обсуждения',{exact:true}).waitFor();
    assert.equal(actions.filter(a=>a==='message').length,1);
    assert.equal((await host.team('state',{board:id})).feed.filter(e=>e.text==='Черновик обсуждения').length,1);
    await page.locator('#mode-canvas').click();
    const other=await open('item='+id);
    const edit=(file,html)=>other.evaluate(async({file,html})=>{
      const key='items?id=delivery';
      const record=await window.atlasHost.api(key);
      record.value.package.files[file]=html;
      await window.atlasHost.api(key,record);
    },{file,html});
    await page.bringToFront();
    await page.locator('.card[data-id="one"] .expand').click();
    await page.locator('#exit').waitFor();
    const unrelated='<h2>Пункт выдачи №2</h2>';
    await edit('two.html',unrelated);
    await page.evaluate(()=>window.atlasHost.syncBoard(true));
    assert.equal(await page.evaluate(()=>data.files['two.html']),unrelated);
    assert.ok(await input.evaluate(n=>n.isConnected&&n.value==='Петрозаводск'));
    assert.equal(await page.evaluate(()=>playerId),'one');
    const changed='<label>Город<input></label><p>Новая редакция</p>';
    const read=await holdResponse(page,'**/api/items?*',req=>req.method()==='GET'&&new URL(req.url()).searchParams.has('since'));
    try{
      await edit('one.html',changed);
      await page.evaluate(()=>{window.pendingSync=window.atlasHost.syncBoard(true);});
      await read.ready();
      disable(['canvas']);await apply(page);
      await page.locator('#atlasPaused').waitFor();
    }finally{await read.release();}
    await page.evaluate(()=>window.pendingSync);
    assert.equal(await page.evaluate(()=>data.files['one.html']),files['one.html']);
    assert.equal(await page.evaluate(()=>playerId),'one');
    assert.ok(await input.evaluate(n=>n.isConnected&&n.value==='Петрозаводск'));
    enable(['canvas']);await apply(page);
    await page.waitForFunction(()=>!window.atlasPagePaused);
    await page.evaluate(()=>window.atlasHost.syncBoard(true));
    assert.ok(await input.evaluate(n=>n.isConnected&&n.value==='Петрозаводск'));
    assert.equal(await page.evaluate(()=>playerId),'one');
    await assert.rejects(page.evaluate(()=>persistEditedPackage(structuredClone(data))),/Экран изменился в другом окне/);
    assert.equal((await host.api('items?id='+id)).value.package.files['one.html'],changed);
    await page.locator('#exit').click();
    await page.locator('.card[data-id="one"] .end-inline').click();
    await page.evaluate(()=>window.atlasHost.syncBoard(true));
    assert.equal(await page.evaluate(()=>data.files['one.html']),changed);
    await page.evaluate(()=>window.atlasCanvas.compare('one','two'));
    const comparison=page.frameLocator('#comparePanes iframe').first().getByLabel('Город');
    await comparison.fill('Калуга');
    const compared=await comparison.elementHandle();
    await edit('one.html',files['one.html']);
    await page.evaluate(()=>window.atlasHost.syncBoard(true));
    assert.ok(await compared.evaluate(n=>n.isConnected&&n.value==='Калуга'));
    assert.equal(await page.evaluate(()=>data.files['one.html']),changed);
    await page.locator('#closeCompare').click();
    await page.evaluate(()=>window.atlasHost.syncBoard(true));
    assert.equal(await page.evaluate(()=>data.files['one.html']),files['one.html']);
    // Even an untouched variant may have autonomous state when its plugin goes on pause.
    const copy=await page.evaluate(async()=>{
      const id=await window.atlasHost.createVariant(records.get('one'));
      focusCard(id,false,false);
      return {id,file:records.get(id).file};
    });
    const variant=page.locator('.card[data-id="'+copy.id+'"]');
    await variant.locator('.run-inline').click();
    const liveVariant=await variant.frameLocator('iframe.live-frame').getByLabel('Город').elementHandle();
    await pauseCanvas();
    await edit(copy.file,'<p>Новая редакция варианта</p>');
    await page.evaluate(()=>window.atlasHost.syncBoard(true));
    assert.ok(await liveVariant.evaluate(n=>n.isConnected));
    await variant.locator('.end-inline').click();
    await page.waitForFunction(file=>data.files[file]==='<p>Новая редакция варианта</p>',copy.file);
    await edit('two.html','<label>Заметка<textarea data-atlas-note></textarea></label>');
    await page.evaluate(()=>window.atlasHost.syncBoard(true));
    await other.close();
    await page.locator('.navscreen[data-id="two"]').click();
    await page.locator('.card[data-id="two"] .run-inline').click();
    const book=page.frameLocator('.card[data-id="two"] .live-frame'),text=book.getByLabel('Заметка');
    await book.getByText('Сохранено',{exact:true}).waitFor();
    const noteField=await text.elementHandle();
    // The final message from the frame can reach the parent just after its service stops.
    await page.evaluate(()=>{
      function later(event){
        if(event.data?.atlasNote!=='input')return;
        event.stopImmediatePropagation();
        removeEventListener('message',later,true);
        window.lateNote=()=>dispatchEvent(new MessageEvent('message',{source:event.source,data:event.data}));
      }
      addEventListener('message',later,true);
    });
    await text.fill('Изменение перед паузой');
    await page.waitForFunction(()=>!!window.lateNote);
    disable(['discussions']);await apply(page);
    await text.waitFor({state:'hidden'});
    await page.evaluate(()=>window.lateNote());
    enable(['discussions']);await apply(page);
    await text.waitFor();
    await book.getByText('Сохранено',{exact:true}).waitFor();
    assert.ok(await noteField.evaluate(n=>n.isConnected&&n.value==='Изменение перед паузой'));
    assert.equal(await page.evaluate(()=>notebook(records.get('two')).saved),'Изменение перед паузой');
    const workspace=await open('workspace=1');
    const pathToWorkspace=path.join(root,'web','workspace');
    const command=await holdResponse(workspace,'**/api/workspace?*',req=>req.method()==='GET');
    try{
      await fs.writeFile(path.join(pathToWorkspace,'canvas-command.json'),JSON.stringify({nonce:'test-play',action:'play',id:'detail'}));
      await fs.appendFile(path.join(pathToWorkspace,'screens','detail.html'),'<!--hot-update-->');
      await workspace.evaluate(()=>{window.pendingWorkspace=window.atlasHost.readWorkspace();});
      await command.ready();
      disable(['canvas']);await apply(workspace);
      await workspace.locator('#atlasPaused').waitFor();
    }finally{await command.release();}
    await workspace.evaluate(()=>window.pendingWorkspace);
    assert.equal(await workspace.evaluate(()=>!!playerId||data.files['screens/detail.html'].includes('hot-update')),false);
    enable(['canvas']);await apply(workspace);
    await workspace.waitForFunction(()=>!window.atlasPagePaused);
    await workspace.evaluate(()=>window.atlasHost.readWorkspace());
    await workspace.waitForFunction(()=>playerId==='detail'&&data.files['screens/detail.html'].includes('hot-update'));
    await workspace.close();
    await hub.bringToFront();
    await synced(hub,active);
    assert.ok(await titleInput.evaluate(n=>n.isConnected&&n.value==='Ещё не сохранено'));
    await shot(hub,'library');
    await hub.locator('#libdialog .cancel').click();
    await hub.locator('#hub-files summary').click();await hub.locator('#teamJoin').click();
    const link=hub.getByLabel('Ссылка из сообщения');
    await link.fill('Незавершённое приглашение');
    const originalLink=await link.elementHandle();
    disable(['team']);await apply(hub);
    await link.waitFor({state:'hidden'});
    enable(['team']);await apply(hub);
    await link.waitFor();
    assert.ok(await originalLink.evaluate(n=>n.isConnected&&n.value==='Незавершённое приглашение'));
    await button(hub.locator('#atlasConnect'),'Закрыть').click();
    assert.ok(!actions.includes('join')&&!actions.includes('peek'));
    const lesson=hub.locator('#atlasSetup');
    await hub.locator('#hub-tools [data-setup=learn]').click();
    for(const step of ['compare','aim','place'])await lesson.locator('[data-lesson='+step+']').click();
    const note=lesson.locator('#intro-note');
    await note.fill('Оставить подпись с форматом.');
    const savedNote=await note.elementHandle();
    await hub.waitForFunction(async()=> (await window.atlasHost.api('intro')).value?.lesson?.note==='Оставить подпись с форматом.');
    disable(['lessons']);await apply(hub);
    await lesson.waitFor({state:'hidden'});
    assert.ok(await hub.locator('#hub-tools [data-setup=learn]').isHidden());
    enable(['lessons']);await apply(hub);
    await note.waitFor();
    assert.ok(await savedNote.evaluate(n=>n.isConnected&&n.value==='Оставить подпись с форматом.'));
    assert.deepEqual(errors,[]);
    console.log('PASS',engine,'20 циклов реестра, 2 окна, живой HTML, камера, черновик, настройки, одна отправка');
  }finally{
    await browser?.close();await host?.stop();await relay?.stop();
    await fs.rm(root,{recursive:true,force:true});
  }
}
run().catch(error=>{console.error(error);process.exitCode=1;});
