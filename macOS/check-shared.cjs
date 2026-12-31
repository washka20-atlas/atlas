const {chromium}=require('../checks/browser.cjs');
const assert=require('node:assert/strict'),fs=require('node:fs/promises'),os=require('node:os'),path=require('node:path');
const {spawn}=require('node:child_process'),{once}=require('node:events');
(async()=>{
 const root=await fs.mkdtemp(path.join(os.tmpdir(),'atlas-app-check-')),state=path.join(root,'state'),work=path.join(root,'web');
 const installed=path.resolve(process.argv[2]||path.join(__dirname,'..'));
 await fs.mkdir(work);for(const file of ['index.html','examples','library.html','library.css','library.js','ui','workspace','catalog.py','bridge.py'])await fs.cp(path.join(installed,file),path.join(work,file),{recursive:true});
 async function host(){
   const p=spawn(process.env.ATLAS_PYTHON||'python3',['-B',path.join(__dirname,'host.py'),'--root',work,'--state',state,'--port','0'],{stdio:['pipe','pipe','inherit']});
   const [line]=await once(p.stdout,'data');return [p,line.toString().trim()];
 }
 let [proc,origin]=await host();let browser;
 async function closeHost(){const ended=once(proc,'exit');proc.stdin.end();await ended;}
 try{
   assert.equal((await fetch(origin+'/api/items')).status,403);
   assert.equal((await fetch(origin+'/host.py')).status,404);
   browser=await chromium.launch({executablePath:process.env.ATLAS_EXECUTABLE,headless:true});
   const c1=await browser.newContext({locale:'ru-RU'}),c2=await browser.newContext({locale:'ru-RU'}),first=await c1.newPage(),second=await c2.newPage();
   const errors=[];for(const p of [first,second])p.on('pageerror',e=>errors.push(e.message));
   await require('../checks/clients.cjs').configuredLibrary(origin);
   await first.goto(origin+'/library.html');await first.locator('.libcard').first().waitFor();
   await first.getByRole('button',{name:'Создать холст'}).click();await first.locator('#libdialog input').fill('Нативная проверка');await first.locator('#libdialog .primary').click();await first.waitForSelector('#empty');
   await first.locator('#files').setInputFiles({name:'one.html',mimeType:'text/html',buffer:Buffer.from('<title>Счётчик</title><button onclick="this.textContent=42">Старт</button>')});
   await first.waitForSelector('.card[data-id="one"]');
   await first.locator('#libraryHome').click();await first.locator('.libcard').first().waitFor();
   await second.goto(origin+'/library.html');await second.getByRole('link',{name:'Открыть Нативная проверка'}).click();
   await second.waitForSelector('.card[data-id="one"]');const itemURL=second.url();
   await second.locator('.run-inline').click();await second.frameLocator('iframe.live-frame').getByRole('button',{name:'Старт'}).press('Enter');
   assert.equal(await second.frameLocator('iframe.live-frame').locator('button').innerText(),'42');
   // A local board URL must not replace the live document or reset its state.
   for(const destination of ['/library.html','/index.html?library']){
     const response=second.waitForResponse(r=>r.url()===origin+destination);
     await second.frameLocator('iframe.live-frame').locator('body').evaluate((body,url)=>{
       if(url.endsWith('library.html')){
         const link=document.createElement('a');link.href=url;body.append(link);link.click();
       }else location.assign(url);
     },origin+destination);
     assert.equal((await response).status(),204);
     assert.equal(await second.frameLocator('iframe.live-frame').locator('button').innerText(),'42');
   }
   await second.locator('.end-inline').click();await first.goto(itemURL);await first.waitForSelector('.card[data-id="one"]');
   const a=await first.locator('.card .handle b').boundingBox();
   await first.mouse.move(a.x+5,a.y+5);await first.mouse.down();await first.mouse.move(a.x+48,a.y+30,{steps:4});await first.mouse.up();
   await first.locator('#libraryHome').click();await first.locator('.libcard').first().waitFor();
   await second.reload();await second.waitForSelector('.card');
   const xy=await second.locator('.card').evaluate(n=>parseFloat(n.style.left));assert.ok(xy>10);
   await second.goto(origin+'/index.html?workspace=1');await second.waitForSelector('.card[data-id="library"]');await second.bringToFront();
   await fs.writeFile(path.join(work,'workspace','canvas-command.json'),JSON.stringify({action:'play',id:'detail',nonce:'test'}));
   await second.locator('#ptitle').filter({hasText:'Карточка издания'}).waitFor({timeout:8000});
   assert.deepEqual(errors,[]);
   await closeHost();[proc,origin]=await host();
   await second.goto(origin+'/library.html');await second.getByRole('link',{name:'Открыть Нативная проверка'}).waitFor();
   console.log('PASS two isolated clients, saved contents and layout, live HTML, Codex workspace command, restart persistence');
 } finally {if(browser)await browser.close();if(proc.exitCode===null)await closeHost();await fs.rm(root,{recursive:true,force:true});}
})().catch(err=>{console.error(err);process.exit(1);});
