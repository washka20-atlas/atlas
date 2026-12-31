const {chromium}=require('./browser.cjs');
const assert=require('node:assert/strict');
const path=require('node:path');
const {pathToFileURL}=require('node:url');
(async()=>{
 const browser=await chromium.launch({executablePath:process.env.ATLAS_EXECUTABLE,headless:true});
 try {
 const page=await browser.newPage({locale:'ru-RU',viewport:{width:1540,height:940}});
 page.setDefaultTimeout(5000);const errors=[];const network=[];
 page.on('pageerror',e=>errors.push(e.message));
 page.on('request',req=>{if(/^https?:/.test(req.url()))network.push(req.url());});
 await page.goto(pathToFileURL(path.resolve(process.argv[2]||path.join(__dirname,'../examples/live.html'))).href);
 if(process.argv[3]){await page.waitForSelector('.card');await page.locator('#dir').setInputFiles(path.resolve(process.argv[3]));await page.waitForSelector('.card[data-id="watch"]');}
 const card=id=>page.locator('.card[data-id="'+id+'"]'),run=id=>card(id).locator('.run-inline').click();
 const frame=id=>card(id).frameLocator('iframe.live-frame');
 async function physicalClick(id,locator){
   await locator.evaluate(async n=>{await n.ownerDocument.fonts.ready;await new Promise(r=>requestAnimationFrame(()=>requestAnimationFrame(r)));});
   await page.evaluate(()=>new Promise(r=>requestAnimationFrame(()=>requestAnimationFrame(r))));
   const f=card(id).locator('iframe.live-frame');const view=await f.boundingBox();
   const dims=await f.evaluate(n=>[n.offsetWidth,n.offsetHeight]);
   const r=await locator.evaluate(n=>n.getBoundingClientRect().toJSON());
   await page.mouse.click(view.x+(r.x+r.width/2)*view.width/dims[0],view.y+(r.y+r.height/2)*view.height/dims[1]);
 }
 await page.waitForSelector('.card iframe');
 assert.equal(await page.locator('.card').count(),3);assert.equal(await page.locator('.live-frame').count(),0);
 await run('note');await physicalClick('note',frame('note').getByLabel('Текст заметки'));await page.keyboard.insertText('Новая идея');
 assert.equal(await frame('note').locator('#chars').textContent(),'Символов: 10');
 // In srcdoc, a normal fragment link would navigate to the embedding board URL.
 await frame('note').locator('body').evaluate(body=>{
   const link=document.createElement('a');link.href='#atlas-section';link.textContent='Раздел';
   const section=document.createElement('div');section.id='atlas-section';section.style.marginTop='200vh';
   body.append(link,section);
 });
 await frame('note').getByRole('link',{name:'Раздел'}).press('Enter');
 await frame('note').locator('#atlas-section').evaluate(n=>new Promise((resolve,reject)=>{
   const deadline=performance.now()+2000;
   function check(){
     if(location.hash==='#atlas-section' && n.ownerDocument.scrollingElement.scrollTop>0)resolve();
     else if(performance.now()>deadline)reject(Error('Переход не прокрутил текущий экран'));
     else requestAnimationFrame(check);
   }
   check();
 }));
 await frame('note').locator('body').evaluate(()=>window.scrollTo(0,0));
 assert.equal(await card('note').locator('.live-status').innerText(),'Активен');
 assert.equal(await card('note').locator('.run-inline').isVisible(),false);
 await page.locator('#stage').click({position:{x:10,y:15}});
 assert.equal(await card('note').locator('.live-status').isVisible(),false);
 assert.equal(await card('note').locator('.run-inline').innerText(),'Продолжить');
 assert.equal(await page.locator('iframe.live-frame').count(),1);
 await run('watch');await physicalClick('watch',frame('watch').getByRole('button',{name:'Старт'}));
 const watchValue=()=>frame('watch').locator('#clock').innerText();await frame('watch').getByRole('button',{name:'Пауза'}).waitFor();const beforeTime=await watchValue();
 await run('estimate');await frame('estimate').getByLabel('Количество').fill('7');await frame('estimate').getByLabel('Цена, ₽').fill('80');
 assert.equal(await frame('estimate').locator('#sum').innerText(),'560 ₽');
 await frame('watch').getByText(/^00:0[1-9]\.[0-9]$/).waitFor({state:'attached'});
 await physicalClick('note',frame('note').getByLabel('Текст заметки'));
 await page.waitForSelector('.card[data-id="note"].engaged');
 assert.equal(await frame('note').getByLabel('Текст заметки').inputValue(),'Новая идея');
 assert.equal(await page.locator('.card.engaged').getAttribute('data-id'),'note');
 for(const id of ['note','watch','estimate']){
   const handle=await frame(id).locator('body').elementHandle();
   assert.equal(await handle.evaluate(()=>{try{void parent.document.title;return false;}catch{return true;}}),true);
 }
 await run('watch');await physicalClick('watch',frame('watch').getByRole('button',{name:'Пауза'}));await frame('watch').getByRole('button',{name:'Старт'}).waitFor();const afterTime=await watchValue();assert.notEqual(afterTime,beforeTime);
 await frame('watch').getByRole('button',{name:'Старт'}).press('Escape');
 await card('watch').locator('.run-inline').waitFor();
 assert.equal(await page.locator('.card.engaged').count(),0);assert.equal(await page.locator('iframe.live-frame').count(),3);
 await page.getByRole('button',{name:'Блокнот',exact:true}).click();
 await page.locator('summary').click();await page.locator('#reflow').click();
 assert.equal(await page.locator('iframe.live-frame').count(),3);
 await run('estimate');assert.equal(await frame('estimate').getByLabel('Количество').inputValue(),'7');
 const pos=await card('estimate').locator('.handle b').boundingBox();await page.mouse.move(pos.x+5,pos.y+6);await page.mouse.down();await page.mouse.move(pos.x+35,pos.y+40,{steps:5});await page.mouse.up();
 assert.equal(await frame('estimate').locator('#sum').innerText(),'560 ₽');
 for(let i=0;i<8;i++)await page.locator('#minus').click();
 await page.waitForSelector('#world.low',{state:'attached'});assert.equal(await page.locator('.live-frame').count(),3);
 await page.locator('#fit').click();await run('note');assert.equal(await frame('note').getByLabel('Текст заметки').inputValue(),'Новая идея');
 await card('note').locator('.end-inline').click();assert.equal(await page.locator('.live-frame').count(),2);await run('note');await frame('note').getByText('Сохранено',{exact:true}).waitFor();assert.equal(await frame('note').getByLabel('Текст заметки').inputValue(),'Новая идея');
 assert.equal(await frame('estimate').locator('#sum').innerText(),'560 ₽');assert.equal(await watchValue(),afterTime);
 assert.deepEqual(network,[]);assert.deepEqual(errors,[]);
 console.log(JSON.stringify({scenes:3,note:'Новая идея',beforeTime,afterTime,total:'560 ₽',checked:'switch, return, simultaneous timer, click inactive card, Escape, drag, LOD, relayout, reset only one, isolation + no network'}));
 }finally{await browser.close();}
})().catch(err=>{console.error(err);process.exit(1);});

