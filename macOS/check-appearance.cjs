const {chromium}=require('../checks/browser.cjs');
const assert=require('node:assert/strict'),fs=require('node:fs/promises'),os=require('node:os'),path=require('node:path');
const {spawn}=require('node:child_process'),{once}=require('node:events'),{pathToFileURL}=require('node:url');
(async()=>{
 const root=path.resolve(process.argv[2]||path.join(__dirname,'..')),tmp=await fs.mkdtemp(path.join(os.tmpdir(),'atlas-themes-'));
 // Use an isolated copy because startup refreshes the disk catalog.
 const web=path.join(tmp,'web');await fs.mkdir(web);
 for(const f of ['index.html','examples','library.html','library.css','library.js','ui','workspace','catalog.py','bridge.py'])await fs.cp(path.join(root,f),path.join(web,f),{recursive:true});
 const server=spawn(process.env.ATLAS_PYTHON||'python3',['-B',path.join(root,'macOS','host.py'),'--root',web,'--state',tmp,'--port','0'],{stdio:['pipe','pipe','inherit']});
 let browser;
 try {
   const [line]=await once(server.stdout,'data'),origin=line.toString().trim();
   browser=await chromium.launch({executablePath:process.env.ATLAS_EXECUTABLE,headless:true});
   const context=await browser.newContext({locale:'ru-RU',colorScheme:'light',viewport:{width:1440,height:940}});
   const other=await browser.newContext({locale:'ru-RU',colorScheme:'dark'});
   const page=await context.newPage(),peer=await other.newPage();
   const errors=[];for(const p of [page,peer])p.on('pageerror',e=>errors.push(e.message));
   const control=p=>p.getByRole('combobox',{name:'Тема интерфейса'});
   const waitColor=(p,c)=>p.waitForFunction(v=>
     document.documentElement.dataset.atlasColor===v && !document.documentElement.classList.contains('atlas-theme-change'),c);
   await require('../checks/clients.cjs').configuredLibrary(origin);
   await page.goto(origin+'/library.html');await page.locator('.libcard').first().waitFor();await waitColor(page,'light');
   assert.equal(await control(page).inputValue(),'system');
   const preview=page.locator('.libsheet iframe').first();
   await preview.waitFor();
   const screens=page.frames().filter(f=>f.url()==='about:srcdoc');
   await page.screenshot({path:process.env.ATLAS_SHOTS?path.join(process.env.ATLAS_SHOTS,'library-light.png'):path.join(tmp,'light.png')});
   await page.emulateMedia({colorScheme:'dark'});await waitColor(page,'dark');
   await page.emulateMedia({colorScheme:'light'});await waitColor(page,'light');
   await control(page).selectOption('dark');await waitColor(page,'dark');
   await page.waitForFunction(async()=>{const r=await fetch('/api/layouts?id=atlas-interface-appearance',{headers:{'X-Atlas-Client':'1'}});return (await r.json()).value?.theme==='dark';});
   const colors=await page.locator('.libcard').first().evaluate(n=>[getComputedStyle(n).backgroundColor,getComputedStyle(document.body).backgroundColor,getComputedStyle(n).color]);
   assert.deepEqual(colors,['rgb(25, 30, 39)','rgb(16, 20, 27)','rgb(243, 246, 251)']);
   await page.screenshot({path:process.env.ATLAS_SHOTS?path.join(process.env.ATLAS_SHOTS,'library-dark.png'):path.join(tmp,'dark.png')});
   await peer.goto(origin+'/library.html');await peer.locator('.libcard').first().waitFor();await peer.waitForFunction(()=>document.querySelector('.libappearance select')?.value==='dark');
   await page.getByRole('link',{name:'Открыть Личная доска',exact:true}).click();
   await page.locator('.card iframe').first().waitFor();await waitColor(page,'dark');
   await page.locator('.menu summary').click();assert.equal(await control(page).inputValue(),'dark');
   const artifact=page.frameLocator('.card[data-id="library"] iframe');
   const artColor=()=>artifact.locator('body').evaluate(n=>getComputedStyle(n).backgroundColor);
   const initial=await artColor();
   await control(page).selectOption('light');await waitColor(page,'light');assert.equal(await artColor(),initial);
   await peer.bringToFront();await peer.waitForFunction(()=>document.documentElement.dataset.atlasColor==='light',{},{timeout:9000});
   await control(peer).selectOption('system');await waitColor(peer,'dark');
   await page.bringToFront();await page.waitForFunction(()=>document.querySelector('select[data-atlas-appearance]').value==='system',{},{timeout:9000});await waitColor(page,'light');
   await page.goto(pathToFileURL(path.join(web,'examples/live.html')).href);
   await page.locator('.menu summary').click();await control(page).selectOption('dark');await page.reload();await waitColor(page,'dark');
   await page.locator('.menu summary').click();assert.equal(await control(page).inputValue(),'dark');await control(page).selectOption('system');await waitColor(page,'light');
   assert.deepEqual(errors,[]);console.log('PASS system changes without reload, both manual modes, library and canvas, shared preference across clients, offline reload, artifact background unchanged.');
 }finally{if(browser)await browser.close();const ended=once(server,'exit');server.stdin.end();await ended;await fs.rm(tmp,{recursive:true,force:true});}
})().catch(err=>{console.error(err);process.exit(1);});
