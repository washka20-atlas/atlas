const {chromium}=require('./browser.cjs');
const assert=require('node:assert/strict'),path=require('node:path');
const {pathToFileURL}=require('node:url');
(async()=>{
 const browser=await chromium.launch({executablePath:process.env.ATLAS_EXECUTABLE,headless:true});
 try {
 const page=await browser.newPage({locale:'ru-RU',viewport:{width:1440,height:910}});page.setDefaultTimeout(5000);
 const errors=[],network=[];page.on('pageerror',e=>errors.push(e.message));page.on('request',r=>{if(/^https?:/.test(r.url()))network.push(r.url());});
 const home=pathToFileURL(path.resolve(process.argv[2]||path.join(__dirname,'../library.html'))).href;
 await page.goto(home);
 await page.waitForSelector('.libsheet iframe');
 const initialBoards=await page.locator('.libcard[data-kind=board]').count(),initialApps=await page.locator('.libcard[data-kind=artifact]').count();assert.ok(initialBoards>=2&&initialApps>=3);

 await page.getByRole('button',{name:'Артефакты',exact:true}).click();
 assert.equal(await page.locator('.libcard').count(),initialApps);
 await page.locator('#libquery').fill('секунд');assert.equal(await page.locator('.libcard').count(),1);
 await page.locator('#libview').click();assert.ok(await page.locator('.libgrid.rows').count());
 await page.locator('.libcard').click();await page.waitForSelector('.artifact-content iframe.live-frame');assert.equal(await page.locator('#stage').count(),0);
 await page.locator('#libraryHome').click();await page.waitForSelector('.libcard');assert.equal(page.context().pages().length,1);
 await page.getByRole('button',{name:'Создать холст'}).click();await page.locator('#libdialog input').fill('Личная проверка');await page.locator('#libdialog .primary').click();await page.waitForSelector('#empty');
 await page.locator('#files').setInputFiles({name:'one.html',mimeType:'text/html',buffer:Buffer.from('<title>Один</title><h1>Проверочный экран</h1>')});
 await page.waitForSelector('.card[data-id="one"]');
 await page.locator('#libraryHome').click();
 assert.equal(await page.getByRole('button',{name:'Артефакты',exact:true}).getAttribute('aria-pressed'),'true');
 await page.getByRole('button',{name:'Холсты',exact:true}).click();
 await page.getByRole('link',{name:'Открыть Личная проверка'}).waitFor();
 await page.reload();await page.getByRole('link',{name:'Открыть Личная проверка'}).click();await page.waitForSelector('.card[data-id="one"]');
 await page.locator('#libraryHome').click();await page.waitForSelector('.libcard');
 const artifact={name:'counter.html',mimeType:'text/html',buffer:Buffer.from('<title>Личный счётчик</title><button onclick="this.textContent=42">Старт</button><script>window.previewExecuted=true</script>')};
 await page.locator('#libfiles').setInputFiles(artifact);
 const artifactLink=page.getByRole('link',{name:'Открыть Личный счётчик'});await artifactLink.waitFor();
 const snapshot=await artifactLink.locator('iframe').getAttribute('srcdoc');assert.ok(!snapshot.includes('previewExecuted')&&!snapshot.includes('onclick='));
 await page.locator('#libfiles').setInputFiles(artifact);await page.locator('#toast').filter({hasText:'Добавлено: 0'}).waitFor();
 await artifactLink.click();await page.waitForSelector('.artifact-content iframe.live-frame');assert.equal(await page.locator('.card').count(),0);
 assert.equal(await page.frameLocator('iframe.live-frame').locator('button').evaluate(n=>n.ownerDocument.defaultView.previewExecuted),true);
 await page.locator('#libraryHome').click();await page.waitForSelector('.libcard');
 await page.locator('#libfiles').setInputFiles(path.join(path.dirname(require('node:url').fileURLToPath(home)),'examples/live.html'));
 await page.waitForFunction(n=>document.querySelectorAll('.libcard[data-kind=board]').length===n,initialBoards+2);
 await page.setViewportSize({width:390,height:844});await page.locator('#libview').click();
 assert.equal(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth),true);
 assert.deepEqual(network,[]);assert.deepEqual(errors,[]);
 console.log('PASS library: disk boards and artifacts, actual sandboxed previews, search and categories, grid/list, create/import/persist/return, raw HTML playback, imported Atlas file, mobile width and offline operation');
 }finally{await browser.close();}
})().catch(err=>{console.error(err);process.exit(1);});

