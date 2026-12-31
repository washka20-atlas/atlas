// Regression check for library reuse, folder imports and the live fullscreen player.
const assert=require('node:assert/strict'),fs=require('node:fs/promises'),os=require('node:os'),path=require('node:path');
const {spawn}=require('node:child_process'),{once}=require('node:events');
const pw=require('./browser.cjs');
(async()=>{
 const root=path.resolve(__dirname,'..'),tmp=await fs.mkdtemp(path.join(os.tmpdir(),'atlas-first-use-'));
 const web=path.join(tmp,'app'),folder=path.join(tmp,'Проект май');await fs.mkdir(web);await fs.mkdir(folder);
 for(const name of ['index.html','examples','library.html','library.css','library.js','ui','workspace','catalog.py','bridge.py'])
   await fs.cp(path.join(root,name),path.join(web,name),{recursive:true});
 await fs.writeFile(path.join(folder,'separate.html'),'<title>Новый проект</title><p>Другой экран</p>');
 const server=spawn(process.env.ATLAS_PYTHON||'python3',['-B',path.join(root,'macOS/host.py'),'--root',web,'--state',tmp,'--port','0'],{stdio:['pipe','pipe','inherit']});
 let browser;
 try{
   const [line]=await once(server.stdout,'data'),origin=line.toString().trim();
   const engine=process.env.ATLAS_ENGINE||'chromium';
   browser=await pw[engine].launch({headless:true,executablePath:process.env.ATLAS_EXECUTABLE});
   const page=await browser.newPage({locale:'ru-RU',viewport:{width:1280,height:800}});page.setDefaultTimeout(7500);
   const errors=[];page.on('pageerror',e=>errors.push(e.message));
   await require('./clients.cjs').configuredLibrary(origin);
   await page.goto(origin+'/library.html');await page.getByRole('button',{name:'Создать холст'}).click();
   await page.locator('#libdialog input').fill('Рабочая доска');await page.locator('#libdialog .primary').click();
   await page.locator('#empty').waitFor();const beforeURL=page.url();
   await page.getByRole('button',{name:'Добавить экраны'}).click();
   await page.getByLabel('Блокнот',{exact:true}).check();
   await page.getByRole('button',{name:'Добавить на холст',exact:true}).click();
   const card=page.locator('.card').first();await card.waitFor();
   const area=card.locator('.viewport'),input=()=>card.frameLocator('iframe').getByLabel('Текст заметки');
   await input().waitFor();
   const r=await input().evaluate(n=>n.getBoundingClientRect().toJSON()),fr=await area.locator('iframe').boundingBox(),dim=await area.locator('iframe').evaluate(n=>[n.offsetWidth,n.offsetHeight]);
   await page.mouse.click(fr.x+(r.x+r.width/2)*fr.width/dim[0],fr.y+(r.y+r.height/2)*fr.height/dim[1]);
   await card.locator('.live-frame').waitFor();
   await page.waitForFunction(()=>document.activeElement?.classList.contains('live-frame'));
   await input().evaluate(n=>new Promise((resolve,reject)=>{
     const until=performance.now()+2500;
     function tick(){if(n===n.ownerDocument.activeElement)resolve();else if(performance.now()>until)reject(Error('Поле не получило первый клик'));else requestAnimationFrame(tick);}tick();
   }));
   const initialField=await input().boundingBox();
   await page.keyboard.type('board draft');assert.equal(await input().inputValue(),'board draft');
   await card.locator('.expand').click();await page.locator('#player:not([hidden])').waitFor();
   assert.equal(await input().inputValue(),'board draft');
   const expandedField=await input().boundingBox();assert.ok(expandedField.width>=initialField.width-2 && expandedField.height>=initialField.height-2,'Expanded notebook shrank');
   const expanded=await card.locator('iframe').boundingBox();assert.ok(expanded.width>1200 && expanded.height>650);
   await input().fill('после разворота');await page.locator('#exit').click();
   assert.equal(await input().inputValue(),'после разворота');
   await card.locator('.expand').click();assert.equal(await input().inputValue(),'после разворота');await input().press('Escape');
   await page.locator('#player').waitFor({state:'hidden'});
   await page.locator('#dir').setInputFiles(folder);const open=page.getByRole('link',{name:'Открыть холст',exact:true});await open.waitFor();
   const popup=page.waitForEvent('popup');await open.click();const separate=await popup;await separate.locator('.card[data-id="separate"]').waitFor();assert.notEqual(separate.url(),beforeURL);
   assert.equal(await input().inputValue(),'после разворота');
   await separate.locator('#libraryHome').click();await separate.getByRole('link',{name:'Открыть Проект май',exact:true}).waitFor();await separate.getByRole('link',{name:'Открыть Рабочая доска',exact:true}).click();await separate.locator('.card').waitFor();assert.equal(await separate.locator('.card').count(),1);
   await page.goto(origin+'/library.html');await page.locator('summary[aria-label="Действия: Смета"]').click();await page.getByRole('button',{name:'Добавить на холст…'}).click();await page.getByRole('button',{name:'Рабочая доска',exact:true}).click();
   assert.ok(await page.getByLabel('Смета',{exact:true}).isChecked());await page.getByRole('button',{name:'Добавить на холст',exact:true}).click();
   await page.waitForFunction(()=>document.querySelectorAll('.card').length===2);await page.reload();await page.locator('.card').first().waitFor();assert.equal(await page.locator('.card').count(),2);
   await page.goto(origin+'/index.html');await page.locator('.navscreen[data-id="detail"]').click();await page.locator('.card[data-id="detail"] .expand').click();
   await page.frameLocator('.presented iframe').getByRole('button',{name:'В сохранённое'}).click();await page.waitForFunction(()=>document.querySelector('#ptitle').textContent==='Сохранённое');
   await page.locator('#back').click();assert.equal(await page.locator('#ptitle').innerText(),'Карточка издания');
   await page.locator('#exit').click();assert.deepEqual(errors,[]);
   console.log('PASS '+engine+': first click and typing, persistent fullscreen state, live navigation and Back, separate folder, add library artifacts from both directions');
 }finally{if(browser)await browser.close();const done=once(server,'exit');server.stdin.end();await done;await fs.rm(tmp,{recursive:true,force:true});}
})().catch(err=>{console.error(err);process.exit(1);});
