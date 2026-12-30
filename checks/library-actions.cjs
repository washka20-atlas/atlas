const {chromium}=require(process.env.ATLAS_PLAYWRIGHT||'playwright');
const assert=require('node:assert/strict'),fs=require('node:fs/promises'),os=require('node:os'),path=require('node:path');
const {spawn}=require('node:child_process'),{once}=require('node:events'),{pathToFileURL}=require('node:url');
(async()=>{
 const root=path.resolve(process.argv[2]||path.join(__dirname,'..')),tmp=await fs.mkdtemp(path.join(os.tmpdir(),'atlas-menu-test-'));
 const web=path.join(tmp,'www');await fs.mkdir(web);
 for(const name of ['index.html','examples','library.html','library.css','library.js','ui','library-data.js','workspace','catalog.py','bridge.py'])await fs.cp(path.join(root,name),path.join(web,name),{recursive:true});
 const server=spawn(process.env.ATLAS_PYTHON||'python3',['-B',path.join(root,'macOS','host.py'),'--root',web,'--state',tmp,'--port','0'],{stdio:['pipe','pipe','inherit']});
 let browser;
 try{
  const [line]=await once(server.stdout,'data'),origin=line.toString().trim();
  browser=await chromium.launch({executablePath:process.env.ATLAS_EXECUTABLE,headless:true});
  await require('./clients.cjs').configuredLibrary(origin);
  for(const remote of [false,true]){
   const ctx=await browser.newContext({locale:'ru-RU'}), p=await ctx.newPage(), ctx2=remote?await browser.newContext({locale:'ru-RU'}):ctx;
   const peer=await ctx2.newPage(),home=remote?origin+'/library.html':pathToFileURL(path.join(web,'library.html')).href;
   const errors=[];for(const tab of [p,peer]){tab.setDefaultTimeout(5000);tab.on('pageerror',err=>errors.push(err.message));}
   await p.goto(home);await p.locator('.libcard').first().waitFor();
   const menu=title=>p.locator('summary').filter({hasText:'•••'}).and(p.locator('[aria-label="Действия: '+title+'"]'));
   async function rename(from,to){await menu(from).click();await p.getByRole('button',{name:'Переименовать',exact:true}).click();await p.locator('#libdialog input').fill(to);await p.getByRole('button',{name:'Сохранить',exact:true}).click();await p.getByRole('link',{name:'Открыть '+to,exact:true}).waitFor();}
   async function trash(title){await menu(title).click();await p.getByRole('button',{name:'Удалить в корзину',exact:true}).click();await p.getByRole('link',{name:'Открыть '+title,exact:true}).waitFor({state:'detached'});}
   async function recover(title){
    await peer.goto(home);await peer.getByRole('button',{name:'Корзина',exact:true}).click();
    await peer.getByRole('button',{name:'Восстановить «'+title+'»',exact:true}).click();
    await peer.getByRole('button',{name:'Восстановить «'+title+'»',exact:true}).waitFor({state:'detached'});
    await p.reload();await p.getByRole('link',{name:'Открыть '+title,exact:true}).waitFor();
   }
   const example='Три живых инструмента';
   async function undo(){
     const toast=p.getByRole('status').filter({hasText:'Отменить'});
     await toast.getByRole('button',{name:'Отменить',exact:true}).click();
     await p.getByRole('status').filter({hasText:'Изменение отменено'}).waitFor();
   }
   await p.emulateMedia({reducedMotion:'reduce'});
   await p.locator('#libquery').fill('Ничего подобного 284613');
   await p.getByRole('button',{name:'Сбросить поиск'}).click();
   assert.equal(await p.locator('#libquery').inputValue(),'');
   assert.ok(await p.locator('#libquery').evaluate(node=>node===document.activeElement));
   await menu(example).click();await p.getByRole('button',{name:'Закрепить',exact:true}).click();
   await p.locator('#hub-pins').getByRole('link',{name:example}).waitFor();
   await undo();assert.equal(await p.locator('#hub-pins a').count(),0);
   await menu(example).click();await p.getByRole('button',{name:'Выбрать обложку…'}).click();
   await p.getByRole('dialog',{name:'Выбор обложки'}).getByRole('button',{name:'Секундомер'}).click();
   const card=p.getByRole('link',{name:'Открыть '+example,exact:true});
   await card.locator('iframe[title="Секундомер"]').waitFor({state:'attached'});
   assert.equal(await card.locator('iframe').count(),1);
   await undo();await card.locator('iframe[title="Блокнот"]').waitFor({state:'attached'});
   await rename(example,'До отмены');await undo();await menu(example).waitFor();
   for(let cycle=0;cycle<2;cycle++){
     await trash(example);await undo();await menu(example).waitFor();
     assert.ok(await menu(example).evaluate(node=>node===document.activeElement));
   }
   await trash(example);await p.getByRole('button',{name:'Корзина',exact:true}).click();
   const restoreExample=p.getByRole('button',{name:'Восстановить «'+example+'»'});
   await restoreExample.click();
   await p.getByRole('status').filter({hasText:'снова в библиотеке'}).waitFor();
   await undo();await restoreExample.waitFor();
   await restoreExample.click();await restoreExample.waitFor({state:'detached'});
   await p.getByRole('button',{name:'Все',exact:true}).click();
   await trash(example);await p.getByRole('status').filter({hasText:'в корзине.'}).waitFor();
   await peer.goto(home);await peer.getByRole('button',{name:'Корзина',exact:true}).click();
   await peer.getByRole('button',{name:'Восстановить «'+example+'»'}).click();
   await peer.getByRole('status').filter({hasText:'снова в библиотеке'}).waitFor();
   await peer.getByRole('button',{name:'Все',exact:true}).click();
   await peer.locator('summary[aria-label="Действия: '+example+'"]').click();
   await peer.getByRole('button',{name:'Удалить в корзину',exact:true}).click();
   await peer.getByRole('status').filter({hasText:'в корзине.'}).waitFor();
   await p.getByRole('status').getByRole('button',{name:'Отменить',exact:true}).click();
   await p.getByRole('status').filter({hasText:'Проект изменился в другом окне.'}).waitFor();
   await p.getByRole('button',{name:'Корзина',exact:true}).click();
   await restoreExample.click();await restoreExample.waitFor({state:'detached'});
   await p.getByRole('button',{name:'Все',exact:true}).click();
   await menu(example).waitFor();
   await p.emulateMedia({reducedMotion:'no-preference'});
   console.log('PASS search reset, undo pin/rename/trash/restore, repeated actions, focus and stale undo protection');
   await rename('Три живых инструмента','Инструменты QA');await trash('Инструменты QA');
   await p.reload();await p.locator('.libcard').first().waitFor();
   assert.equal(await p.getByRole('button',{name:'Все',exact:true}).getAttribute('aria-pressed'),'true');
   assert.equal(await p.getByRole('link',{name:'Открыть Инструменты QA'}).count(),0);
   await recover('Инструменты QA');
   await p.getByRole('link',{name:'Открыть Инструменты QA'}).click();await p.waitForFunction(()=>document.querySelector('#projectname')?.textContent==='Инструменты QA');
   await p.locator('.card[data-id="note"] .variant').click();await p.locator('.card[data-id="note-v2"]').waitFor();
   if(!remote)await p.evaluate(async()=>{
     await saveQueue;
     const key='atlas-v1:'+new URL('exports/copy.html',libraryURL).pathname+':'+data.key+':draft';
     const db=await database();
     await new Promise((ok,fail)=>{
       const tx=db.transaction('boards','readwrite');tx.objectStore('boards').put(data,key);
       tx.oncomplete=ok;tx.onabort=()=>fail(tx.error);
     });
     const id='board:'+data.key;
     await catalogMeta(id,{trashed:true});
     await purgeCatalogEntry(id,(await catalogMeta(id)).ticket);
     const saved=await new Promise((ok,fail)=>{
       const request=db.transaction('boards').objectStore('boards').get(key);
       request.onsuccess=()=>ok(request.result);request.onerror=()=>fail(request.error);
     });
     if(saved?.screens.length!==4)throw Error('An unrelated disk file lost its draft.');
   });
   // A separately stored board may share the example's original package key.
   const copy=await p.evaluate(async remote=>{
     await saveQueue;
     const id=(remote?'board:':'copy:')+data.key;
     await storeBoardCopy({...data,name:'Отдельная копия'},id);
     return id;
   },remote);
   await p.locator('#libraryHome').click();
   await p.getByRole('link',{name:'Открыть Отдельная копия',exact:true}).waitFor();
   await p.locator('#libnew').click();
   await p.locator('#libdialog input').fill('Старое');await p.locator('#libdialog .primary').click();await p.waitForSelector('#empty');
   await p.locator('#files').setInputFiles({name:'one.html',mimeType:'text/html',buffer:Buffer.from('<title>Сохранённый экран</title><p>Текст</p>')});
   await p.waitForSelector('.card');await p.locator('#libraryHome').click();
   await rename('Старое','Новое');await trash('Новое');await recover('Новое');
   if(remote){
     const board=new URL(await p.getByRole('link',{name:'Открыть Новое',exact:true}).getAttribute('href'),home).searchParams.get('item');
     const job=await p.evaluate(async board=>{
       await window.atlasHost.api('team',{action:'repo_save',board,root:'',paths:[],cli:true,mcp:false});
       const grant=await window.atlasHost.api('team',{action:'tool_issue',board,anchor:{id:'one'},channel:'cli',text:'Проверить экран'});
       return grant.id;
     },board);
     const state=()=>p.evaluate(async({board,job})=>{
       const card=await window.atlasHost.api('team',{action:'state',board});
       return card.jobs.find(row=>row.id===job).state;
     },{board,job});
     const prompt=p.getByRole('dialog',{name:'Переместить проект в корзину?'});
     for(const cancel of [true,false]){
       await menu('Новое').click();await p.getByRole('button',{name:'Удалить в корзину',exact:true}).click();
       await prompt.waitFor();assert.match(await prompt.innerText(),/доступ инструментов отозван/);
       assert.equal(await state(),'queued');
       if(cancel){
         assert.ok(await prompt.getByRole('button',{name:'Отмена'}).evaluate(node=>node===document.activeElement));
         await p.keyboard.press('Escape');await prompt.waitFor({state:'hidden'});
         assert.equal(await state(),'queued');
       }else{
         await prompt.getByRole('button',{name:'Удалить в корзину'}).click();
         await menu('Новое').waitFor({state:'detached'});await undo();await menu('Новое').waitFor();
         assert.equal(await state(),'cancelled');
       }
     }
     console.log('PASS explicit permission warning, cancel leaves task intact, restore does not restart a task');
   }
   await p.getByRole('link',{name:'Открыть Новое'}).click();await p.waitForSelector('.card[data-id="one"]');
   await p.waitForFunction(()=>document.querySelector('#projectname').textContent==='Новое');
   await p.locator('#libraryHome').click();
   await p.locator('#libview').click();await p.locator('#libfiles').setInputFiles({name:'art.html',mimeType:'text/html',buffer:Buffer.from('<title>Артефакт QA</title><p>Один</p>')});
   await rename('Артефакт QA','Образец');await trash('Образец');await recover('Образец');
   const trashTab=p.getByRole('button',{name:'Корзина',exact:true});
   const allTab=p.getByRole('button',{name:'Все',exact:true});
   const openPurge=async title=>{
     await p.getByRole('button',{name:'Удалить навсегда «'+title+'»',exact:true}).click();
     const dialog=p.getByRole('dialog',{name:'Удалить навсегда?'});
     await dialog.waitFor();assert.ok((await dialog.innerText()).includes(title));
     assert.equal(await dialog.getByRole('button',{name:'Отмена'}).evaluate(n=>n===document.activeElement),true);
     return dialog;
   };
   await trash('Новое');await trashTab.click();let confirm=await openPurge('Новое');
   await confirm.getByRole('button',{name:'Отмена'}).click();await p.getByRole('button',{name:'Восстановить «Новое»'}).waitFor();
   confirm=await openPurge('Новое');await p.keyboard.press('Escape');
   await p.getByRole('button',{name:'Восстановить «Новое»'}).waitFor();
   confirm=await openPurge('Новое');
   await peer.goto(home);await peer.getByRole('button',{name:'Корзина',exact:true}).click();
   await peer.getByRole('button',{name:'Восстановить «Новое»'}).click();
   await peer.getByRole('button',{name:'Восстановить «Новое»'}).waitFor({state:'detached'});
   await confirm.getByRole('button',{name:'Удалить навсегда',exact:true}).click();
   await allTab.click();await p.getByRole('link',{name:'Открыть Новое',exact:true}).waitFor();
   for(const title of ['Новое','Инструменты QA','Образец']){
     const url=await p.getByRole('link',{name:'Открыть '+title,exact:true}).getAttribute('href');
     const id=new URL(url,home).searchParams.get('item');
     await trash(title);await trashTab.click();confirm=await openPurge(title);
     if(title==='Инструменты QA')assert.ok((await confirm.innerText()).includes('HTML-файл останется'));
     await confirm.getByRole('button',{name:'Удалить навсегда',exact:true}).click();
     await p.getByRole('button',{name:'Восстановить «'+title+'»'}).waitFor({state:'detached'});
     await p.locator('#toast').filter({hasText:'«'+title+'» удалён из библиотеки.'}).waitFor();
     if(title==='Инструменты QA'){
       await peer.goto(new URL(url,home).href);await peer.locator('.card[data-id="note"]').waitFor();
       assert.equal(await peer.locator('.card[data-id="note-v2"]').count(),0);
       assert.equal(await p.evaluate(async copy=>(await entryIO('get',copy)).package.screens.length,copy),4);
     }
     if(id)assert.equal(await p.evaluate(async id=>!!(await entryIO('get',id)),id),false);
     await p.reload();await p.getByText('Корзина пуста.',{exact:true}).waitFor();
     assert.equal(await trashTab.getAttribute('aria-pressed'),'true');
     assert.equal(await p.getByRole('button',{name:'Восстановить «'+title+'»'}).count(),0);
     await allTab.click();await p.locator('.libcard').first().waitFor();
     assert.equal(await p.getByRole('link',{name:'Открыть '+title,exact:true}).count(),0);
   }
   await p.locator('#libfiles').setInputFiles({name:'art.html',mimeType:'text/html',buffer:Buffer.from('<title>Артефакт QA</title><p>Один</p>')});
   await p.getByRole('link',{name:'Открыть Артефакт QA',exact:true}).waitFor();
   console.log('PASS explicit confirmation, cancel/Escape, stale restore, physical item removal, no reappearance, explicit reimport');
   const clear=p.locator('.empty-trash');
   assert.equal(await clear.isVisible(),false);
   await trashTab.click();assert.equal(await clear.isDisabled(),true);
   await allTab.click();await trash('Личная доска');await trash('Артефакт QA');
   await trashTab.click();
   async function confirmBulk(count='1 холст и 1 артефакт'){
     await clear.click();
     const dialog=p.getByRole('dialog',{name:'Очистить корзину?'});
     await dialog.waitFor();
     assert.ok((await dialog.innerText()).includes(count));
     assert.ok(await dialog.getByRole('button',{name:'Отмена'}).evaluate(n=>n===document.activeElement));
     return dialog;
   }
   let bulk=await confirmBulk();await bulk.getByRole('button',{name:'Отмена'}).click();
   assert.equal(await p.locator('.trash-actions').count(),2);
   bulk=await confirmBulk();await p.keyboard.press('Escape');
   assert.equal(await p.locator('.trash-actions').count(),2);
   bulk=await confirmBulk();
   await peer.goto(home);await peer.getByRole('button',{name:'Корзина',exact:true}).click();
   await peer.getByRole('button',{name:'Восстановить «Личная доска»'}).click();
   await peer.getByRole('button',{name:'Все',exact:true}).click();
   await peer.locator('summary[aria-label="Действия: Блокнот"]').click();
   await peer.getByRole('button',{name:'Удалить в корзину',exact:true}).click();
   await peer.getByRole('link',{name:'Открыть Блокнот',exact:true}).waitFor({state:'detached'});
   await bulk.getByRole('button',{name:'Очистить корзину',exact:true}).click();
   await p.locator('#toast').filter({hasText:'Обработано 1 из 2'}).waitFor();
   await p.getByRole('button',{name:'Восстановить «Блокнот»'}).waitFor();
   await allTab.click();await trash('Личная доска');await trashTab.click();
   await p.locator('#libquery').fill('Блокнот');assert.equal(await p.locator('.trash-actions').count(),1);
   assert.equal(await clear.textContent(),'Очистить найденное…');
   bulk=await confirmBulk('1 артефакт');assert.ok((await bulk.innerText()).includes('Остальные элементы останутся в корзине.'));
   await bulk.getByRole('button',{name:'Очистить корзину',exact:true}).click();
   await p.locator('#toast').filter({hasText:'Очистка завершена.'}).waitFor();
   await p.locator('#libquery').fill('');
   await p.getByRole('button',{name:'Восстановить «Личная доска»'}).waitFor();
   await peer.reload();await peer.getByRole('button',{name:'Корзина',exact:true}).click();
   await peer.getByRole('button',{name:'Восстановить «Личная доска»'}).waitFor();
   assert.equal(await peer.locator('.trash-actions').count(),1);
   bulk=await confirmBulk('1 холст');
   await bulk.getByRole('button',{name:'Очистить корзину',exact:true}).click();
   await p.getByText('Корзина пуста.',{exact:true}).waitFor();
   assert.equal(await clear.isDisabled(),true);
   await peer.reload();await peer.getByRole('button',{name:'Корзина',exact:true}).click();
   await peer.getByText('Корзина пуста.',{exact:true}).waitFor();
   await peer.getByRole('button',{name:'Все',exact:true}).click();
   await peer.getByRole('link',{name:'Открыть Секундомер',exact:true}).waitFor();
   console.log('PASS empty trash, count, cancel/Escape, confirmed snapshot, restored and new items survive, search scope, empty after reload');
   assert.deepEqual(errors,[]);await ctx.close();if(remote)await ctx2.close();
   console.log('PASS '+(remote?'shared API + two independent clients':'offline IndexedDB')+': rename, trash, restore, reopen, preserved data, grid/list, disk board/user board/artifact');
  }
 }finally{if(browser)await browser.close();const ended=once(server,'exit');server.stdin.end();await ended;await fs.rm(tmp,{recursive:true,force:true});}
})().catch(err=>{console.error(err);process.exit(1);});
