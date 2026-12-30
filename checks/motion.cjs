// Pass a disposable host, as in checks/scale.cjs. Run with ATLAS_ENGINE=webkit for WebKit.
const assert=require('node:assert/strict');
const pw=require(process.env.ATLAS_PLAYWRIGHT||'playwright');
(async()=>{
 const origin=process.argv[2],engine=process.env.ATLAS_ENGINE||'chromium';
 const browser=await pw[engine].launch({headless:true,executablePath:process.env.ATLAS_EXECUTABLE});
 try{
 await require('./clients.cjs').configuredLibrary(origin);
 for(const reduced of [false,true]){
   const ctx=await browser.newContext({locale:'ru-RU',viewport:{width:1280,height:800},reducedMotion:reduced?'reduce':'no-preference'});
   const page=await ctx.newPage();page.setDefaultTimeout(7500);const errors=[],popups=[];
   page.on('pageerror',e=>errors.push(e.message));page.on('popup',p=>popups.push(p.url()));
   await ctx.addInitScript(()=>{window.addEventListener('pagereveal',e=>{window.crossDocumentMotion=!!e.viewTransition;});});
   await page.goto(origin+'/library.html');const card=page.getByRole('link',{name:'Открыть Три живых инструмента',exact:true});await card.waitFor();
   await page.waitForFunction(()=>!document.documentElement.classList.contains('atlas-loading'));
   const held=await card.elementHandle();await page.getByRole('button',{name:'Холсты',exact:true}).click();
   assert.ok(await held.evaluate(n=>n.isConnected),'filter detached a card that stays in the results');
   await card.click();await page.locator('.card').first().waitFor();await page.waitForFunction(()=>!document.documentElement.classList.contains('atlas-loading'));
   console.log(engine,'cross-document',await page.evaluate(()=>window.crossDocumentMotion));
   const cam=await page.locator('.navscreen[data-id="note"]').evaluate(n=>{n.click();return document.getAnimations().some(a=>a.id==='atlas-camera');});
   assert.equal(cam,!reduced,'camera follows reduced-motion');
   await page.locator('#fit').click();
   const blank=await page.locator('#stage').evaluate(stage=>{
     const r=stage.getBoundingClientRect();
     for(let y=r.top+8;y<r.bottom-4;y+=20)for(let x=r.left+8;x<r.right-4;x+=20){
       if(document.elementFromPoint(x,y)===stage)return {x,y};
     }
   });
   assert.ok(blank,'visible canvas background');
   await page.mouse.move(blank.x,blank.y);await page.mouse.down();await page.mouse.move(blank.x+24,blank.y+15,{steps:4});
   assert.equal(await page.evaluate(()=>document.getAnimations().some(a=>a.id==='atlas-camera')),false,'drag must take over');
   await page.mouse.up();
   await page.locator('.navscreen[data-id="note"]').click();const note=page.locator('.card[data-id="note"]');
   await note.locator('.run-inline').click();const input=note.frameLocator('.live-frame').getByLabel('Текст заметки');await input.fill('Сеанс жив');
   const original=await input.elementHandle();await note.locator('.expand').click();await page.locator('.card.presented iframe').waitFor();
   await page.evaluate(()=>Promise.allSettled(document.getAnimations().filter(a=>a.id==='atlas-present').map(a=>a.finished)));
   assert.ok(await original.evaluate(n=>n.isConnected && n.value==='Сеанс жив'));
   await page.locator('#exit').click();await page.locator('#player').waitFor({state:'hidden'});await page.evaluate(()=>Promise.allSettled(document.getAnimations().filter(a=>a.id==='atlas-present').map(a=>a.finished)));
   assert.ok(await original.evaluate(n=>n.isConnected && n.value==='Сеанс жив'));
   await page.locator('#libraryHome').press('Enter');await page.locator('#libnew').waitFor();assert.equal(ctx.pages().length,1);assert.deepEqual(popups,[]);
   assert.equal(await page.getByRole('button',{name:'Холсты',exact:true}).getAttribute('aria-pressed'),'true');
   await page.locator('#libnew').click();await page.locator('#libdialog[open]').waitFor();await page.keyboard.press('Escape');
   await page.waitForFunction(()=>!document.querySelector('#libdialog').open);
   await page.locator('#libnew').click();await page.locator('#libdialog input').fill('Можно снова вводить');await page.locator('#libdialog .cancel').click();
   await page.goBack();await page.locator('.card').first().waitFor();await page.goForward();await page.locator('#libnew').waitFor();
   await page.setViewportSize({width:390,height:844});await page.locator('#libview').click();assert.ok(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth));
   await page.setViewportSize({width:1280,height:800});
   await page.goto(origin+'/index.html');const detail=page.locator('.card[data-id="detail"]');
   await page.locator('.navscreen[data-id="detail"]').click();await detail.locator('.more-screen').click();
   await page.keyboard.press('Escape');
   assert.equal(await page.locator('#screenMenu').evaluate(n=>n.hidden),true);
   const links=page.locator('#linksToggle');
   if(await links.getAttribute('aria-pressed')==='false')await links.click();
   await page.locator('#edges path.edge').first().waitFor({state:'attached'});
   // A repeated measurement without a geometry change must preserve the hit target.
   await page.waitForFunction(()=>!cameraFlight && !drawPending && !previewQueue.size);
   assert.ok(await page.evaluate(async()=>{
     const hit=edges.querySelector('.hit');
     const s=pageScreens.find(s=>s.frame?.contentDocument?.body && s.anchors);
     if(!hit||!s)return false;
     measure(s);
     await new Promise(requestAnimationFrame);
     return hit.isConnected && hit.querySelector('title')?.textContent.length>0;
   }));
   await links.click();await page.waitForFunction(()=>getComputedStyle(document.getElementById('edges')).opacity==='0');
   assert.equal(await page.locator('#edges .hit').first().evaluate(h=>getComputedStyle(h).pointerEvents),'none');
   await links.click();await page.waitForFunction(()=>getComputedStyle(document.getElementById('edges')).opacity==='1');
   assert.deepEqual(errors,[]);await ctx.close();
   console.log('PASS',engine,reduced?'reduced':'normal','navigation, filter identity, interruptible camera, same live frame, dialogs, saved tab, history, compact layout');
 }
 }finally{await browser.close();}
})().catch(err=>{console.error(err);process.exit(1)});
