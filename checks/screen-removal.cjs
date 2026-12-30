// Use a disposable library and workspace. The original HTML file must survive removal.
const assert=require('node:assert/strict'),fs=require('node:fs/promises'),os=require('node:os'),path=require('node:path');
const {spawn}=require('node:child_process'),{once}=require('node:events'),{pathToFileURL}=require('node:url');
const engines=require(process.env.ATLAS_PLAYWRIGHT||'playwright');
(async()=>{
 const root=path.resolve(__dirname,'..'),tmp=await fs.mkdtemp(path.join(os.tmpdir(),'atlas-remove-check-')),web=path.join(tmp,'app'),work=path.join(web,'workspace');
 await fs.mkdir(web);
 for(const f of ['index.html','examples','library.html','library.css','library.js','ui','catalog.py','bridge.py'])await fs.cp(path.join(root,f),path.join(web,f),{recursive:true});
 await fs.mkdir(path.join(work,'incoming'),{recursive:true});await fs.writeFile(path.join(work,'screens.json'),'{"name":"QA","screens":[]}');
 const html='<title>Черновик</title><h1>Тест</h1><input aria-label="Поле">';
 await fs.writeFile(path.join(work,'incoming','one.html'),html);
 const host=spawn(process.env.ATLAS_PYTHON||'python3',['-B',path.join(root,'macOS','host.py'),'--root',web,'--state',tmp,'--port','0'],{stdio:['pipe','pipe','inherit']});let browser;
 try{
  const [line]=await once(host.stdout,'data'),origin=line.toString().trim(),engine=process.env.ATLAS_ENGINE||'chromium';
  browser=await engines[engine].launch({headless:true,executablePath:process.env.ATLAS_EXECUTABLE});
  for(const route of [origin+'/index.html',pathToFileURL(path.join(web,'index.html')).href,origin+'/index.html?workspace=1']){
   const context=await browser.newContext({locale:'ru-RU'}),p=await context.newPage({viewport:{width:1360,height:850}});p.setDefaultTimeout(7500);
   const errors=[];p.on('pageerror',e=>errors.push(e.message));
   await p.goto(route);const card=p.locator('.card').first();await card.waitFor();const id=await card.getAttribute('data-id'),count=await p.locator('.card').count(),name=await card.locator('.handle b').innerText();
   const byId=p.locator('.card[data-id="'+id+'"]');
   await byId.locator('.handle').click({button:'right'});await p.getByRole('menuitem',{name:'Удалить с холста'}).click();await byId.waitFor({state:'detached'});
   assert.equal(await p.locator('.card').count(),count-1);
   await p.getByRole('button',{name:'Отменить',exact:true}).click();await byId.waitFor();
   await byId.locator('.more-screen').press('Enter');await p.getByRole('menuitem',{name:'Удалить с холста'}).press('Enter');await byId.waitFor({state:'detached'});
   await p.reload();await p.locator('#projectname').getByText(/.+/).waitFor();
   assert.equal(await byId.count(),0);
   await p.locator('.menu summary').click();await p.getByRole('button',{name:'Удалённые экраны…'}).click();
   await p.getByRole('button',{name:'Вернуть «'+name+'» на холст'}).click();await byId.waitFor();
   if(route.includes('workspace'))assert.equal(await fs.readFile(path.join(work,'incoming','one.html'),'utf8'),html);
   await byId.locator('.run-inline').click();const iframe=byId.locator('iframe.live-frame');await byId.frameLocator('iframe.live-frame').locator('body').waitFor();
   const rect=await iframe.boundingBox();await p.mouse.click(rect.x+rect.width*.8,rect.y+rect.height*.8,{button:'right'});
   await p.getByRole('menuitem',{name:'Удалить с холста'}).waitFor();
   await Promise.all([
     p.waitForEvent('dialog').then(dialog=>dialog.dismiss()),
     p.getByRole('menuitem',{name:'Удалить с холста'}).click()
   ]);
   await iframe.waitFor();
   if(route.includes('workspace')){
     const field=byId.frameLocator('iframe.live-frame').getByLabel('Поле');
     await field.fill('Оставить до подтверждения записи');
     const original=await field.elementHandle();
     await p.route('**/api/variant',r=>r.fulfill({status:409,json:{error:'Не удалось записать список экранов.'}}),{times:1});
     await byId.locator('.more-screen').click();p.once('dialog',d=>d.accept());await p.locator('#removeScreen').click();
     await p.getByText('Не удалось записать список экранов.',{exact:true}).waitFor();
     assert.ok(await original.evaluate(n=>n.isConnected&&n.value==='Оставить до подтверждения записи'));
   }
   await byId.locator('.more-screen').click();p.once('dialog',d=>d.accept());await p.getByRole('menuitem',{name:'Удалить с холста'}).click();await byId.waitFor({state:'detached'});
   if(route.includes('workspace'))assert.equal(await fs.readFile(path.join(work,'incoming','one.html'),'utf8'),html);
   const downloaded=p.waitForEvent('download');await p.locator('.menu summary').click();await p.locator('#export').click();
   const download=await downloaded,dest=path.join(tmp,'public.html');await download.saveAs(dest);
   const raw=await fs.readFile(dest,'utf8'),seed=JSON.parse(raw.match(/<script id="seed" type="application\/json">(.*?)<\/script>/s)[1]);
   assert.equal(seed.removedScreens,undefined);assert.ok(!seed.screens.some(s=>s.id===id));assert.deepEqual(errors,[]);
   console.log('PASS',engine,route.includes('workspace')?'workspace':route.startsWith('file:')?'offline':'library','right click, keyboard, undo, persistent restore, live HTML, cancellation, export');await context.close();
  }
  await require('./clients.cjs').configuredLibrary(origin);
  const a=await browser.newPage({locale:'ru-RU'}),b=await browser.newPage({locale:'ru-RU'});await a.goto(origin+'/library.html');await a.locator('#libnew').click();
  await a.locator('#libdialog input').fill('Отдельная доска');await a.locator('#libdialog .primary').click();await a.locator('#empty').waitFor();
  await a.locator('#add').click();await a.getByLabel('Блокнот',{exact:true}).check();await a.locator('#addChosen').click();
  const original=a.locator('.card[data-id="note"]');await original.locator('.end-inline').click();await original.locator('.variant').click();
  const variant=a.locator('.card[data-id="note-v2"]');await variant.waitFor();await variant.locator('.run-inline').click();
  await variant.frameLocator('iframe').getByLabel('Текст заметки').fill('Оставить вариант');await variant.frameLocator('iframe').getByText('Сохранено',{exact:true}).waitFor();
  await b.goto(a.url());await b.locator('.card[data-id="note"]').waitFor();await original.locator('.more-screen').click();await a.locator('#removeScreen').click();
  await original.waitFor({state:'detached'});await b.locator('.card[data-id="note"]').waitFor({state:'detached'});assert.equal(await variant.frameLocator('iframe').getByLabel('Текст заметки').inputValue(),'Оставить вариант');
  await variant.locator('.end-inline').click();await variant.locator('.more-screen').click();await a.locator('#removeScreen').click();await a.locator('#empty').waitFor();
  await a.locator('#files').setInputFiles({name:'other.html',mimeType:'text/html',buffer:Buffer.from('<title>Другой</title>')});
  await a.locator('.card[data-id="other"]').waitFor();
  await a.locator('.menu summary').click();await a.locator('#removedScreens').click();await a.getByRole('button',{name:'Вернуть «Блокнот» на холст',exact:true}).click();
  await original.waitFor();await a.locator('#closeRemoved').click();
  await a.locator('#libraryHome').click();await a.getByRole('link',{name:'Открыть Блокнот',exact:true}).waitFor();await a.getByRole('link',{name:'Открыть Отдельная доска',exact:true}).click();await a.locator('.card[data-id="other"]').waitFor();
  assert.equal(await a.locator('.card').count(),2);console.log('PASS deletion of source leaves running variant and library artifact intact, second window sync, restore after adding to empty board');
 }finally{if(browser)await browser.close();const done=once(host,'exit');host.stdin.end();await done;await fs.rm(tmp,{recursive:true,force:true});}
})().catch(err=>{console.error(err);process.exit(1)});
