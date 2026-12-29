// Run via checks/suite.py selective-export. ATLAS_EXPORT_EXAMPLE optionally supplies a local exported board.
const assert=require('node:assert/strict');
const fs=require('node:fs/promises'),os=require('node:os'),path=require('node:path');
const {pathToFileURL}=require('node:url');
const {client,configuredLibrary}=require('./clients.cjs');
const pw=require(process.env.ATLAS_PLAYWRIGHT||'playwright');
const seed=html=>JSON.parse(html.match(/<script id="seed" type="application\/json">(.*?)<\/script>/s)[1]);
const title='План до 1.0';
const fixture={
  schema:1,name:'Доска для команды',key:'export-test',pages:[title,'Служебное','Ещё одна'],
  screens:[
    {id:'plan',file:'one/plan.html',title:'План',page:title,width:768,height:520},
    {id:'architecture',file:'architecture.html',title:'Архитектура',page:title},
    {id:'private',file:'secret.html',title:'Личное',page:'Служебное'},
    {id:'public',file:'other.html',title:'Приложение',page:'Ещё одна'}
  ],
  removedScreens:[{index:4,screen:{id:'gone',file:'gone.html'}}],
  files:{
    'one/plan.html':'<title>План</title><link rel="stylesheet" href="../styles/main.css"><h1>План</h1><label>Ввод<input autofocus></label><button data-proto-goto="architecture">Архитектура</button><img src="../missing.png"><img alt="Лого" srcset="../logo.svg 1x, ../private.png 2x"><script src="../run.js"></script>',
    'architecture.html':'<title>Архитектура</title><button data-proto-goto="plan">К плану</button><button data-proto-goto="private">Выйти</button>',
    'secret.html':'<title>Личное</title>SECRET_HIDDEN','other.html':'<title>Приложение</title>PUBLIC_OTHER',
    'gone.html':'SECRET_REMOVED','unused.css':'/* SECRET_FILE */','run.js':'document.body.dataset.ready="done"',
    'styles/main.css':'/* @import "../unused.css"; url(../private.png) */@import url(nested.css);h1{background-image:url("../img%20a.svg?v=2")}',
    'private.png':'data:image/png;base64,SECRET_PRIVATE',
    'logo.svg':'data:image/svg+xml;base64,PHN2ZyB4bWxucz0iaHR0cDovL3d3dy53My5vcmcvMjAwMC9zdmciIHdpZHRoPSIyMCIgaGVpZ2h0PSIyMCIvPg==',
    'string.png':'data:image/png;base64,SECRET_STRING',
    'styles/nested.css':'h1{color:rgb(24, 58, 97)} h1::after{content:"url(../string.png)"}',
    'img a.svg':'data:image/svg+xml;base64,PHN2Zy8+'
  }
};
const btn=(page,name)=>page.getByRole('button',{name,exact:true});

(async()=>{
  const tmp=await fs.mkdtemp(path.join(os.tmpdir(),'atlas-export-'));
  const engine=process.env.ATLAS_ENGINE||'webkit';
  let host,browser;
  try{
    host=await client(tmp);
    await configuredLibrary(host.origin);
    browser=await pw[engine].launch({headless:true,executablePath:process.env.ATLAS_EXECUTABLE});
    const context=await browser.newContext({locale:'ru-RU',viewport:{width:1280,height:800},reducedMotion:'reduce'});
    const p=await context.newPage(),errors=[];
    const external=[];
    await context.route('https://atlas-export.invalid/**',route=>{
      external.push(route.request().url());return route.abort();
    });
    p.setDefaultTimeout(7500);
    p.on('pageerror',e=>errors.push(e.message));
    async function open(pkg){
      await host.api('items?id='+encodeURIComponent(pkg.key),{rev:0,value:{id:pkg.key,title:pkg.name,kind:'board',count:pkg.screens.length,time:Date.now(),package:pkg}});
      await p.goto(host.origin+'/index.html?item='+encodeURIComponent(pkg.key));
      await p.locator('#pageList .page-heading').first().waitFor();
      if(process.env.ATLAS_CORE_BINARY)await p.waitForFunction(()=>document.documentElement.dataset.canvasPlugin==='ready');
    }
    await open(fixture);
    await p.evaluate(()=>{
      const original=data.files['one/plan.html'];
      try{
        data.files['one/plan.html']=original+'<img src="https://atlas-export.invalid/tracker"><script type="module">import "./local.mjs"</script>';
        const {pkg,warning}=htmlPackage([records.get('plan')],'Проверка');
        if(pkg.files['one/plan.html'].includes('atlas-export.invalid'))throw Error('Включён внешний адрес');
        if(!warning.includes('JavaScript'))throw Error('Нет предупреждения о модуле');
        data.files['one/plan.html']=original+'<script>fetch("./data.json")</script>';
        if(!htmlPackage([records.get('plan')],'Проверка').warning.includes('JavaScript'))throw Error('Нет предупреждения о запросе');
      }finally{data.files['one/plan.html']=original;}
    });
    await p.locator('.navscreen[data-id="plan"]').click({button:'right'});
    const menu=p.getByRole('menu');
    await menu.waitFor();
    if(process.env.ATLAS_SHOTS)await p.screenshot({path:path.join(process.env.ATLAS_SHOTS,'menu.png')});
    await menu.getByRole('menuitem',{name:'Скачать HTML…'}).click();
    const modal=p.locator('#htmlExport');
    await modal.waitFor();
    assert.equal(await modal.locator('#htmlScope').inputValue(),'screen');
    assert.equal(await modal.locator('#htmlName').innerText(),'План');
    assert.match(await modal.locator('#htmlWarning').innerText(),/переходов.*1.*ресурсов.*1/);
    assert.match(await modal.locator('#htmlWarning').innerText(),/srcset/);
    if(process.env.ATLAS_SHOTS)await p.screenshot({path:path.join(process.env.ATLAS_SHOTS,'dialog.png')});
    await p.keyboard.press('Escape');
    await modal.waitFor({state:'hidden'});
    const frame=p.locator('.card[data-id="plan"]');
    await frame.locator('.run-inline').click();
    const field=frame.frameLocator('.live-frame').getByLabel('Ввод');
    await field.fill('SECRET_LIVE');
    const before=await field.elementHandle();
    async function menuFor(id){
      await p.locator('.navscreen[data-id="'+id+'"]').click({button:'right'});
      await menu.getByRole('menuitem',{name:'Скачать HTML…'}).click();
      await modal.waitFor();
    }
    async function pageFor(page){
      await btn(p,'Действия со страницей · '+page).click();
      await btn(p.locator('.board-popup'),'Скачать страницу в HTML…').click();
      await modal.waitFor();
      assert.equal(await modal.locator('#htmlScope').inputValue(),'page');
      assert.equal(await modal.locator('#htmlName').innerText(),page);
    }
    async function fileOf(name,trigger,tab=p){
      const download=tab.waitForEvent('download');
      await trigger.click();
      const f=await download,dest=path.join(tmp,name+'.html');
      await f.saveAs(dest);
      const html=await fs.readFile(dest,'utf8');
      assert.ok(!html.includes('SECRET_'),name+' leaked private data');
      if(name!=='board')assert.ok(!html.includes('PUBLIC_OTHER'));
      return {dest,html};
    }
    async function download(name,ids){
      const {dest,html}=await fileOf(name,btn(modal,'Скачать'));
      await modal.waitFor({state:'hidden'});
      const pkg=seed(html);
      assert.deepEqual(pkg.screens.map(s=>s.id),ids);
      assert.equal(pkg.removedScreens,undefined);
      assert.ok(!html.includes('/atlas-host.js')&&!html.includes('/ui/canvas-host.js'));
      return {dest,pkg};
    }
    const offline=await browser.newContext({locale:'ru-RU',offline:true,viewport:{width:1280,height:800}});
    async function visit(dest){
      const copy=await offline.newPage();
      copy.setDefaultTimeout(7500);
      copy.on('pageerror',e=>errors.push(e.message));
      await copy.goto(pathToFileURL(dest).href);
      return copy;
    }
    async function navigate(dest,ids){
      // Exercise the first click before Chromium has finished compositing the new iframe.
      for(let attempt=0;attempt<(engine==='chromium'?4:1);attempt++){
        const copy=await visit(dest);
        await copy.locator('.card[data-id="'+ids[0]+'"] .expand').click();
        const live=copy.frameLocator('.presented iframe');
        for(const id of [ids[1],ids[0]]){
          await live.locator('[data-proto-goto="'+id+'"]').first().click();
          await copy.locator('.card.presented[data-id="'+id+'"]').waitFor();
        }
        await copy.close();
      }
    }
    await menuFor('plan');
    const one=await download('single',['plan']);
    assert.deepEqual(Object.keys(one.pkg.files).sort(),['img a.svg','logo.svg','one/plan.html','run.js','styles/main.css','styles/nested.css']);
    const copy=await visit(one.dest);
    await copy.locator('.card .run-inline').click();
    const single=copy.frameLocator('.live-frame');
    assert.equal(await single.getByLabel('Ввод').inputValue(),'');
    assert.equal(await btn(single,'Архитектура').isDisabled(),true);
    await copy.close();
    await menuFor('plan');
    await modal.locator('#htmlFormat').selectOption('source');
    const raw=await fileOf('raw',btn(modal,'Скачать'));
    assert.ok(!raw.html.includes('id="runtime"')&&!raw.html.includes('atlasLive'));
    assert.ok(!raw.html.includes('missing.png')&&raw.html.includes('autofocus'));
    const original=await visit(raw.dest);
    await original.locator('body[data-ready=done]').waitFor();
    assert.equal(await original.locator('h1').evaluate(n=>getComputedStyle(n).color),'rgb(24, 58, 97)');
    assert.match(await original.locator('h1').evaluate(n=>getComputedStyle(n).backgroundImage),/data:image/);
    assert.equal(await original.getByAltText('Лого').evaluate(n=>n.naturalWidth),20);
    assert.ok(await btn(original,'Архитектура').isDisabled());
    await original.close();
    await p.locator('.navscreen[data-id="architecture"]').click({modifiers:['Shift']});
    await btn(p.locator('#selectionTools'),'Скачать HTML…').click();
    assert.equal(await modal.locator('#htmlScope').inputValue(),'selection');
    assert.equal(await modal.locator('#htmlFormat').isVisible(),false);
    await download('selection',['plan','architecture']);
    await pageFor(title);
    assert.equal(await modal.locator('#htmlScope option:checked').innerText(),'Страница · 2');
    const both=await download('page',['plan','architecture']);
    await navigate(both.dest,['plan','architecture']);
    const standalone=await visit(both.dest);
    await standalone.locator('.page-link').click({button:'right'});
    await standalone.locator('#htmlExport').waitFor();
    assert.equal(await standalone.locator('#htmlScope').inputValue(),'page');
    await standalone.locator('#htmlScope').selectOption('board');
    const repeated=await fileOf('offline',btn(standalone.locator('#htmlExport'),'Скачать'),standalone);
    assert.deepEqual(seed(repeated.html).screens.map(s=>s.id),['plan','architecture']);
    await standalone.close();
    await btn(p,'Действия со страницей · Служебное').click();
    await btn(p.locator('.board-popup'),'Скрыть страницу').click();
    await btn(p,'Служебное').waitFor({state:'hidden'});
    await p.locator('.menu summary').click();
    const all=await fileOf('board',p.locator('#export'));
    assert.deepEqual(seed(all.html).screens.map(s=>s.id),['plan','architecture','public']);
    assert.ok(await before.evaluate(n=>n.isConnected&&n.value==='SECRET_LIVE'));
    const after=await host.api('items?id='+fixture.key);
    assert.deepEqual(after.value.package,fixture);
    console.log('PASS',engine,'screen, raw HTML, nested CSS + JS, selection, page, visible board, live field and offline return');
    if(process.env.ATLAS_EXPORT_EXAMPLE){
      const pkg=seed(await fs.readFile(process.env.ATLAS_EXPORT_EXAMPLE,'utf8'));
      await open(pkg);
      const ids=pkg.screens.map(s=>s.id);
      await menuFor(ids[0]);
      const plan=await download('plan',[ids[0]]);
      assert.equal(Object.keys(plan.pkg.files).length,1);
      await pageFor(pkg.pages[0]);
      await p.setViewportSize({width:390,height:700});
      assert.ok(await modal.evaluate(d=>d.scrollWidth<=d.clientWidth));
      if(process.env.ATLAS_SHOTS)await p.screenshot({path:path.join(process.env.ATLAS_SHOTS,'mobile.png')});
      const page=await download('plan-with-architecture',ids);
      await navigate(page.dest,ids);
      console.log('PASS',engine,'offline roadmap 1 and 2 screens with bidirectional links');
    }
    assert.deepEqual(external,[]);
    assert.deepEqual(errors,[]);
  }finally{
    await browser?.close();
    await host?.stop();
    await fs.rm(tmp,{recursive:true,force:true});
  }
})().catch(err=>{console.error(err);process.exitCode=1;});
