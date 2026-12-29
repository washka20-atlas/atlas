// Check cold starts in one disposable profile. Hot changes are covered by hot-services.
const assert=require('node:assert/strict');
const fs=require('node:fs/promises');
const http=require('node:http');
const {once}=require('node:events');
const {randomUUID}=require('node:crypto');
const path=require('node:path');
const os=require('node:os');
const {client}=require('./clients.cjs');
const {waitForRoom}=require('./journey.cjs');
const pw=require(process.env.ATLAS_PLAYWRIGHT||'playwright');
const engine=process.env.ATLAS_ENGINE||'chromium';
const button=(node,name)=>node.getByRole('button',{name,exact:true});
const off={team:false,discussions:false,tasks:false,assistants:false,notifications:false,backups:false,tools:false,lessons:false,diagnostics:false};

async function run(){
  const root=await fs.mkdtemp(path.join(process.env.ATLAS_CHECK_DIR||os.tmpdir(),'atlas-services-'));
  const board=randomUUID(),answer='Сохранённый ответ о доставке';
  const errors=[],actions=[],calls=[];
  let browser,host,page;
  const provider=http.createServer(async(req,res)=>{
    calls.push(req.method);
    for await(const body of req)void body;
    res.writeHead(200,{'Content-Type':'application/json'});
    res.end(JSON.stringify(req.method==='GET'?{data:[{id:'one'}]}:{choices:[{message:{content:answer}}]}));
  });
  async function restart(flags){
    await page?.close();
    await host?.stop();
    delete process.env.ATLAS_CORE_BINARY;
    process.env.ATLAS_TEST_SERVICES=JSON.stringify(flags);
    host=await client(root);
    page=await browser.newPage({locale:'ru-RU',viewport:{width:1250,height:840},reducedMotion:'reduce'});
    page.setDefaultTimeout(11000);
    page.on('pageerror',err=>errors.push(err.stack||err.message));
    page.on('request',req=>{
      const url=new URL(req.url());
      if(url.origin!==host.origin||!url.pathname.startsWith('/api/'))return;
      actions.push(url.pathname==='/api/team'?req.postDataJSON().action:url.pathname);
    });
    page.on('response',r=>{if(r.status()>=400&&r.url().includes('/api/'))errors.push(r.status()+' '+new URL(r.url()).pathname);});
    await page.route(/^https?:\/\/(?!127\.0\.0\.1:)/,r=>{errors.push('Внешний запрос');return r.abort();});
    actions.length=0;
  }
  async function openBoard(hash=''){
    await page.goto(host.origin+'/index.html?item='+board+hash);
    await page.locator('#mode-canvas').waitFor();
    await page.locator('.navscreen[data-id="delivery"]').click();
    await page.waitForFunction(()=>window.atlasCollab.overview()?.profile);
  }
  async function shot(label){
    if(process.env.ATLAS_SHOTS)await page.screenshot({path:path.join(process.env.ATLAS_SHOTS,engine+'-'+label+'.png'),animations:'disabled'});
  }
  try{
    provider.listen(0,'127.0.0.1');await once(provider,'listening');
    browser=await pw[engine].launch({headless:true,executablePath:process.env.ATLAS_EXECUTABLE||undefined});
    await restart({...off,assistants:true,tasks:true,discussions:true});
    const title='Проверка доставки';
    const pkg={name:title,key:board,schema:1,files:{'screen.html':'<h1>Пункт выдачи</h1>'},
      screens:[{id:'delivery',file:'screen.html',title:'Пункт выдачи',width:550,height:360}]};
    await host.api('items?id='+board,{rev:0,value:{id:board,title,kind:'board',package:pkg,count:1,time:Date.now()}});
    const {id:model}=await host.team('model_save',{config:{kind:'openai',model:'one',name:'Аналитик',url:'http://127.0.0.1:'+provider.address().port+'/v1'}});
    await host.team('permission',{board,model,policy:{variant:'deny',reply:'allow'}});
    await openBoard();
    await page.locator('#teamSettings').click();
    const settings=page.locator('#atlasPreferences');
    await button(settings,'Мои помощники').click();
    await button(settings,'Настроить помощника «Аналитик»').click();
    await button(settings,'Обновить список').waitFor();
    assert.deepEqual(calls,[]);
    assert.ok(!actions.includes('model_check'));
    await button(settings,'Обновить список').click();
    await settings.getByText('Доступно моделей: 1',{exact:true}).waitFor();
    await button(settings,'Закрыть').click();
    await host.team('ask',{board,text:'Проверь доставку',mode:'single',models:[model],anchor:{id:'delivery'}});
    await waitForRoom(host,board,s=>s.jobs.some(j=>j.state==='completed'));
    assert.deepEqual(calls,['GET','POST']);

    await restart({...off,discussions:true});
    await openBoard('#mode=jobs');
    assert.equal(await page.locator('#mode-jobs,#reviewButton').count(),1);
    assert.ok(await page.locator('#teamInvite').isHidden());
    await page.locator('#mode-chat').click();
    const compose=page.locator('.at-composer'),message=compose.getByRole('textbox');
    await message.fill('Уточнить адрес выдачи');await message.press('Enter');
    const feed=page.locator('.at-feed');
    await feed.getByText('Уточнить адрес выдачи',{exact:true}).waitFor();
    await button(feed,'Обсудить').click();
    await button(page,'К общему чату').waitFor();
    await message.fill('Адрес уточнили');await message.press('Enter');
    await feed.getByText('Адрес уточнили',{exact:true}).waitFor();
    assert.ok(await button(compose,'Спросить ИИ').isHidden());
    const state=await host.team('state',{board});
    const note=state.feed.find(e=>e.text==='Уточнить адрес выдачи');
    assert.ok(note.anchor.version&&note.anchor.id==='delivery');
    assert.equal(state.feed.find(e=>e.text==='Адрес уточнили').thread,note.id);
    assert.equal(actions.filter(a=>a==='message').length,2);
    await shot('local-thread');

    await restart(off);
    await page.goto(host.origin+'/index.html?library#section=work');
    await page.locator('#libnew').waitFor();
    assert.equal(await page.locator('#hub-nav [data-nav=work],#hub-nav [data-nav=chat],#hub-nav [data-nav=inbox],[data-setup]').count(),0);
    const prefs=page.locator('#atlasPreferences');
    const unavailable=['Диагностика','Мои помощники','Через интернет','Репозиторий и инструменты','Уведомления и данные'];
    let release;
    const gate=new Promise(resolve=>{release=resolve;});
    const delay=async route=>{
      if(route.request().postDataJSON().action==='settings')await gate;
      await route.continue();
    };
    await page.route('**/api/team',delay);
    try{
      await Promise.all([page.waitForRequest(r=>r.url().endsWith('/api/team')&&r.postDataJSON().action==='settings'),
        button(page,'Настройки').click()]);
      await prefs.waitFor();
      assert.deepEqual(await prefs.evaluate((root,names)=>[...root.querySelectorAll('button')]
        .filter(b=>b.getClientRects().length&&names.includes(b.textContent.trim())).map(b=>b.textContent),unavailable),[]);
    }finally{release();await page.unroute('**/api/team',delay);}
    await prefs.locator('#ap-form [data-atlas-language]').waitFor();
    for(const name of unavailable)assert.ok(await button(prefs,name).isHidden());
    await button(prefs,'Закрыть').click();
    await openBoard('#panel=chat&mode=chat');
    assert.equal(await page.locator('#mode-chat,#mode-jobs,#reviewButton,#discussionPin,.live-layer').count(),0);
    assert.ok(await page.locator('#bridgeAction').isHidden());
    await page.keyboard.press('1');await page.keyboard.press('3');await page.keyboard.press('c');
    assert.equal(await page.locator('body').getAttribute('data-mode'),'canvas');
    await shot('canvas-only');
    await page.locator('.menu summary').click();
    const download=page.waitForEvent('download');await page.locator('#export').click();
    const html=await fs.readFile(await (await download).path(),'utf8');
    assert.doesNotMatch(html,/<script[^>]+data-atlas-desktop|window\.atlasServices\s*=|src="\/atlas-host\.js"/);
    assert.equal(await page.evaluate(()=>window.atlasServices.team),false);
    assert.deepEqual(actions.filter(a=>['watch','live','presence','ballots','/api/intro','/api/backups','/api/notes','/api/review','debug_event'].includes(a)),[]);

    await restart({...off,tasks:true,notifications:true});
    await openBoard();
    await page.locator('#mode-jobs').click();
    const tasks=page.locator('#atlasTasks');
    await tasks.getByText(answer,{exact:true}).first().waitFor();
    for(const name of ['Новый вопрос','Обсудить','Выбрать проекты для разбора'])assert.ok(await button(tasks,name).isHidden());
    await shot('task-history');
    await page.locator('#teamSettings').click();
    const toggles=page.locator('#atlasPreferences');
    await button(toggles,'Уведомления и данные').click();
    await button(toggles,'Сохранить уведомления').waitFor();
    assert.ok(!actions.includes('/api/backups'));

    await restart({...off,discussions:true,tasks:true,assistants:true,backups:true});
    await openBoard();
    await page.locator('#mode-chat').click();
    const restored=page.locator('.at-feed').locator('.at-message').filter({hasText:'Уточнить адрес выдачи'}).first();
    await button(restored,'Обсудить').click();
    await page.locator('.at-feed').getByText('Адрес уточнили',{exact:true}).waitFor();
    assert.equal((await host.team('settings',{board})).permissions[model].variant,'deny');
    await page.locator('#teamSettings').click();
    const options=page.locator('#atlasPreferences');
    await button(options,'Резервные копии').click();
    await options.locator('.ap-backups').waitFor();
    assert.ok(await button(options,'Сохранить уведомления').isHidden());
    assert.deepEqual(calls,['GET','POST']);
    assert.deepEqual(errors,[]);
    console.log('PASS',engine,'личная ветка и ответ, история без исполнителя, явный запрос, сохранённый запрет, службы и экспорт');
  }finally{
    await browser?.close();await host?.stop();provider.closeAllConnections();provider.close();
    await fs.rm(root,{recursive:true,force:true});
  }
}
run().catch(error=>{console.error(error);process.exitCode=1;});
