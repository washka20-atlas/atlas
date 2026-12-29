// Delayed catalogs must not overwrite the user's current endpoint, selection, or credential.
const assert=require('node:assert/strict');
const fs=require('node:fs/promises');
const http=require('node:http');
const os=require('node:os');
const {once}=require('node:events');
const path=require('node:path');
const {client,configuredLibrary}=require('./clients.cjs');
const pw=require(process.env.ATLAS_PLAYWRIGHT||'playwright');
const engine=process.env.ATLAS_ENGINE||'chromium';

async function run(){
  const temp=await fs.mkdtemp(path.join(process.env.ATLAS_CHECK_DIR||os.tmpdir(),'atlas-picker-'));
  let browser,app,release,started,refreshing,resume,refreshCount=0;
  const waiting=new Promise(done=>{refreshing=done;});
  const pause=new Promise(done=>{resume=done;});
  const slow=new Promise(done=>{started=done;});
  const block=new Promise(done=>{release=done;});
  const requests=[],errors=[];
  const provider=http.createServer(async(req,res)=>{
    requests.push({method:req.method,url:req.url,secret:!!req.headers.authorization});
    if(req.method==='POST'){
      let body='';
      for await(const part of req)body+=part;
      const data=JSON.parse(body);
      requests.at(-1).model=data.model;
      requests.at(-1).messages=data.messages;
      res.writeHead(200,{'Content-Type':'application/json'});
      res.end(JSON.stringify({choices:[{message:{content:'Private test reply'}}]}));
      return;
    }
    if(req.url==='/restored/models'&&requests.filter(r=>r.url==='/restored/models').length===3){
      res.writeHead(503);res.end();return;
    }
    if(req.url==='/old/models'){started();await block;}
    if(req.url==='/new/models'&&!req.headers.authorization){
      refreshCount++;
      if(refreshCount===2){refreshing();await pause;}
      if(refreshCount===3){res.writeHead(503);res.end();return;}
    }
    res.writeHead(200,{'Content-Type':'application/json'});
    const ids=req.url==='/old/models'?['stale']:req.url==='/empty/models'?[]:['chat/one','chat/two','chat/two','bad id'];
    res.end(JSON.stringify({data:ids.map(id=>({id}))}));
  });
  try{
    provider.listen(0,'127.0.0.1');await once(provider,'listening');
    const base='http://127.0.0.1:'+provider.address().port;
    app=await client(temp);
    await configuredLibrary(app.origin);
    browser=await pw[engine].launch({headless:true,executablePath:process.env.ATLAS_EXECUTABLE||undefined});
    const page=await browser.newPage({locale:'ru-RU',viewport:{width:1180,height:730},colorScheme:'dark'});
    page.setDefaultTimeout(7500);page.on('pageerror',err=>errors.push(err.message));
    await page.goto(app.origin+'/library.html');
    await page.locator('#hub-tools').getByRole('button',{name:'Помощники'}).click();
    const modal=page.locator('#atlasPreferences');
    await modal.getByRole('button',{name:'Добавить помощника',exact:true}).click();
    await modal.getByRole('button',{name:/Внешний API/}).click();
    const input=name=>modal.getByLabel(name,{exact:true});
    const address=input('Адрес сервиса'),model=modal.getByRole('combobox',{name:'Модель',exact:true}),secret=input('Секретный ключ на этом Mac');
    await input('Имя в обсуждениях').fill('Локальный редактор');
    const refresh=modal.getByRole('button',{name:'Обновить список'});
    assert.deepEqual(requests,[]);
    await address.fill(base+'/old');
    await refresh.click();
    await slow;
    await address.fill(base+'/new');await refresh.click();
    await modal.getByText('Доступно моделей: 2',{exact:true}).waitFor();
    await model.selectOption('chat/two');
    release();
    await refresh.click();
    await waiting;
    await model.selectOption('chat/one');resume();
    await modal.getByText('Доступно моделей: 2',{exact:true}).waitFor();
    assert.equal(await model.inputValue(),'chat/one');
    await refresh.click();
    await modal.locator('.ap-model-status.ap-problem').waitFor();
    assert.equal(await model.inputValue(),'chat/one');
    assert.deepEqual(await model.locator('option').evaluateAll(rows=>rows.map(r=>r.value)),['','chat/one','chat/two']);
    await secret.fill('temporary-key');await refresh.click();
    await model.selectOption('chat/one');
    await address.fill(base+'/empty');await refresh.click();
    await modal.getByText('Сервис не вернул список моделей.',{exact:true}).waitFor();
    assert.equal(await secret.inputValue(),'');
    assert.equal(await model.inputValue(),'');
    assert.ok(await model.isDisabled());
    await address.fill(base+'/restored');await refresh.click();
    await model.selectOption('chat/two');
    const check=modal.getByRole('button',{name:'Проверить подключение',exact:true});
    const confirm=modal.locator('.ap-question');
    await check.click();
    await confirm.getByText('chat/two',{exact:true}).waitFor();
    await confirm.getByRole('button',{name:'Отмена',exact:true}).click();
    assert.ok(requests.every(e=>e.method==='GET'));
    await check.click();
    await page.setViewportSize({width:390,height:844});
    const shot=async n=>{
      if(process.env.ATLAS_SHOTS)await page.screenshot({path:path.join(process.env.ATLAS_SHOTS,engine+'-'+n+'.png'),animations:'disabled'});
    };
    await shot('confirm');
    assert.ok(await modal.evaluate(el=>el.scrollWidth===el.clientWidth));
    await confirm.getByRole('button',{name:'Отправить тест'}).click();
    await modal.getByText('Модель ответила. Подключение работает.',{exact:true}).waitFor();
    assert.ok(!(await modal.innerText()).includes('Private test reply'));
    const probes=requests.filter(r=>r.method==='POST');
    assert.deepEqual(probes,[{method:'POST',url:'/restored/chat/completions',secret:false,model:'chat/two',
      messages:[{role:'user',content:'Reply with OK only.'}]}]);
    await shot('response');
    await refresh.click();
    assert.equal(await modal.locator('.ap-status').innerText(),'');
    await modal.getByText('Доступно моделей: 2',{exact:true}).waitFor();
    await page.setViewportSize({width:1180,height:730});
    await refresh.click();
    await modal.getByRole('button',{name:'Указать вручную'}).click();
    await modal.getByRole('textbox',{name:'Модель',exact:true}).fill('manual-b');
    await check.click();
    await confirm.getByText('manual-b',{exact:true}).waitFor();
    await confirm.getByRole('button',{name:'Отправить тест'}).click();
    await modal.getByText('Модель ответила. Подключение работает.',{exact:true}).waitFor();
    await modal.getByRole('button',{name:'К списку',exact:true}).click();
    assert.equal(await modal.locator('.ap-status').innerText(),'');
    assert.equal(await model.inputValue(),'chat/two');
    assert.deepEqual(requests.filter(e=>e.method==='POST').map(e=>e.model),['chat/two','manual-b']);
    await model.selectOption('chat/one');
    assert.equal(await modal.locator('.ap-status').innerText(),'');
    await model.selectOption('chat/two');
    await modal.getByRole('button',{name:'Добавить помощника',exact:true}).click();
    await modal.getByText('Подключение сохранено',{exact:true}).waitFor();
    const saved=(await app.team('settings')).models;
    assert.equal(saved.length,1);assert.equal(saved[0].model,'chat/two');assert.equal(saved[0].url,base+'/restored');
    assert.equal(saved[0].has_secret,false);
    assert.ok(requests.filter(e=>e.method==='GET').every(e=>e.url.endsWith('/models')));
    assert.ok(requests.some(r=>r.secret&&r.url==='/new/models'));
    assert.ok(!requests.some(r=>r.secret&&r.url!=='/new/models'));
    const checks=[];
    await page.route('**/api/team',async route=>{
      const body=route.request().postDataJSON();
      if(body.action==='model_check'&&body.config.kind==='claude')
        return route.fulfill({json:{ok:true,models:['default','sonnet'],source:'aliases'}});
      if(body.action==='claude_login'){
        checks.push(body);
        return route.fulfill({json:{loggedIn:checks.length===2}});
      }
      return route.continue();
    });
    await modal.getByRole('button',{name:'Добавить помощника',exact:true}).click();
    await input('Программа на этом Mac').selectOption('claude');
    const login=modal.getByRole('button',{name:'Проверить вход в Claude Code',exact:true});
    await login.waitFor();assert.equal(checks.length,0);
    await login.click();
    await modal.getByText(/Выполните claude auth login/).waitFor();
    await shot('claude-login');
    await login.click();
    await modal.getByText(/Claude Code подтвердил вход/).waitFor();
    assert.equal(checks.length,2);
    assert.deepEqual(checks[0].config,{kind:'claude',path:''});
    assert.equal(requests.filter(e=>e.method==='POST').length,2);
    await page.evaluate(()=>window.atlasLanguage.set('en'));
    await modal.getByRole('button',{name:'Check Claude Code sign-in'}).waitFor();
    assert.deepEqual(errors,[]);
    console.log('PASS',engine,'model list, delayed response, refresh, key isolation, empty catalog and recovery');
  }finally{
    release();resume();
    await browser?.close();
    await app?.stop();
    provider.closeAllConnections();provider.close();
    await fs.rm(temp,{recursive:true,force:true});
  }
}
run().catch(error=>{console.error(error);process.exitCode=1;});
