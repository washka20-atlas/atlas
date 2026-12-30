// Full acceptance path. Use two empty (disposable) hosts and their app/state roots.
const assert=require('node:assert/strict'),fs=require('node:fs/promises'),path=require('node:path');
const {execFileSync}=require('node:child_process'),{pathToFileURL}=require('node:url');
const engines=require(process.env.ATLAS_PLAYWRIGHT||'playwright');
(async()=>{
 const [origin,peerOrigin,stateDir,out]=process.argv.slice(2),root=path.resolve(__dirname,'..'),engine=process.env.ATLAS_ENGINE||'chromium',tag=engine;
 const browser=await engines[engine].launch({headless:true,executablePath:process.env.ATLAS_EXECUTABLE});
 const title='Кабинет '+tag+' '+Date.now(),ctx=await browser.newContext({locale:'ru-RU',viewport:{width:1420,height:850}}),p=await ctx.newPage(),errors=[];
 p.setDefaultTimeout(7500);p.on('pageerror',e=>errors.push(e.message));
 const btn=(name,scope=p)=>scope.getByRole('button',{name,exact:true});
 const shot=name=>p.screenshot({path:path.join(out,tag+'-'+name+'.png')});
 const menu=async selector=>{if(!await p.locator('.menu').evaluate(n=>n.open))await p.locator('.menu summary').click();await p.locator(selector).click();};
 const rpc=(name,args={})=>{
   const msg={jsonrpc:'2.0',id:1,method:'tools/call',params:{name,arguments:args}};
   const res=JSON.parse(execFileSync(process.env.ATLAS_PYTHON||'python3',['-B',path.join(root,'mcp.py'),path.join(root,'workspace')],{input:JSON.stringify(msg)+'\n',env:{...process.env,ATLAS_STATE_DIR:stateDir}})).result;
   assert.ok(!res.isError,res.content[0].text);return JSON.parse(res.content[0].text);
 };
 const gt=()=>rpc('get_review_context');
 try{
 await require('./clients.cjs').configuredLibrary(origin);await require('./clients.cjs').configuredLibrary(peerOrigin);
 await p.goto(origin+'/library.html');await p.locator('#libnew').click();await p.locator('#libdialog input').fill(title);await p.locator('#libdialog .primary').click();await p.locator('#empty').waitFor();
 const board=new URL(p.url()).searchParams.get('item'),url=p.url();
 const home='<title>Оформление</title><style>body{padding:25px;font:18px system-ui}button,input{padding:10px}</style><h1>Заказ</h1><label>Имя <input id="name"></label><button id="submit" data-proto-goto="finish">Продолжить</button>';
 await p.locator('#files').setInputFiles([{name:'home.html',mimeType:'text/html',buffer:Buffer.from(home)},{name:'finish.html',mimeType:'text/html',buffer:Buffer.from('<title>Готово</title><h1>Готово</h1><button data-proto-goto="home">Назад</button>')}]);
 const c=id=>p.locator('.card[data-id="'+id+'"]');
 await c('home').waitFor();assert.equal(await p.locator('#side h2').innerText(),'Экраны');assert.equal(await p.locator('.flowlabel').count(),0);
 await p.locator('.navscreen[data-id="home"]').click();await p.locator('#bridgeAction').click();await btn('Снять выбор в MCP').waitFor();
 const pluginTarget=await p.evaluate(()=>window.atlasHost.pluginTarget());
 assert.deepEqual(pluginTarget,{document:board,screen:'home',revision:Number(rpc('library_read',{board_id:board}).revision.split('.')[0])});
 await p.locator('#reviewButton').click();await p.locator('.review-dialog[open] .review-extra summary').click();await btn('Замечание для MCP').click();
 const f=c('home').locator('iframe'),bounds=await f.boundingBox(),dims=await f.evaluate(n=>[n.offsetWidth,n.offsetHeight]);
 const rect=await c('home').frameLocator('iframe').locator('#submit').evaluate(n=>n.getBoundingClientRect().toJSON());
 await p.mouse.click(bounds.x+(rect.x+rect.width/2)*bounds.width/dims[0],bounds.y+(rect.y+rect.height/2)*bounds.height/dims[1]);
 await p.getByLabel('Что поправить?').fill('Уточнить действие кнопки');await btn('Сохранить комментарий').click();await p.locator('.review-pin').waitFor();
 const note=gt().comments[0],source=rpc('read_board_screen',{board_id:board,screen_id:'home'});
 const issue=(id,hash)=>rpc('mark_comment_ready',{board_id:board,note_id:note.id,revision:String(gt().comments[0].revision),variant_id:id,expected_sha256:hash});
 async function saveVersion(name){
   await menu('#openVersions');await p.locator('#versionName').fill(name);await p.locator('#saveVersion button').click();
   await p.locator('.version-row').getByText(name,{exact:true}).waitFor();await p.locator('#closeVersions').click();
 }
 await saveVersion('До замечаний');
 const alternatives=['Далее','Оформить заказ','Готово к оплате'].map(label=>rpc('create_screen_variant',{board_id:board,screen_id:'home',expected_sha256:source.sha256,html:home.replace('Продолжить',label)}));
 const chosen=alternatives[1];await c(chosen.id).waitFor();await c(alternatives[2].id).waitFor();
 await p.locator('#quickCompare').click();
 const pane=i=>p.locator('.compare-pane').nth(i),frame=i=>pane(i).frameLocator('iframe:not([hidden])');
 await pane(0).locator('select').selectOption('home');await pane(1).locator('select').selectOption(chosen.id);
 await frame(0).locator('input').fill('Исходник');await frame(1).locator('input').fill('Альтернатива');
 const zoom=pane(1).getByRole('button',{name:'Развернуть',exact:true});await zoom.focus();
 await p.keyboard.press('Enter');await p.keyboard.press('Enter');
 await p.waitForFunction(()=>!document.querySelector('#compareView').classList.contains('one-pane')&&!document.querySelector('#comparePanes').getAnimations().length);
 assert.equal(await frame(1).locator('input').inputValue(),'Альтернатива');
 await btn('Сделать основным',pane(1)).click();await btn('Развернуть',pane(1)).click();
 assert.equal(await frame(1).locator('input').inputValue(),'Альтернатива');await btn('К сравнению',pane(1)).click();
 await frame(1).getByRole('button',{name:'Оформить заказ'}).click();await frame(1).getByRole('heading',{name:'Готово'}).waitFor();
 await btn('Назад',pane(1)).click();assert.equal(await frame(1).locator('input').inputValue(),'Альтернатива');assert.equal(await frame(0).locator('input').inputValue(),'Исходник');
 await shot('compare');await p.locator('#closeCompare').click();await c(chosen.id).getByText('Основной вариант',{exact:true}).waitFor();
 issue(chosen.id,chosen.sha256);await p.locator('#reviewButton').click();const row=p.locator('.review-row').filter({hasText:note.text});
 await btn('Сравнить правку',row).click();assert.equal(await pane(1).locator('select').inputValue(),chosen.id);
 await frame(1).getByRole('button',{name:'Оформить заказ'}).waitFor();await p.locator('#closeCompare').click();
 if(!await row.isVisible())await p.locator('#reviewButton').click();await btn('Вернуть в работу',row).click();await row.getByLabel('Что ещё поправить?').fill('Укажите, что заказ будет отправлен');await btn('Отправить на доработку',row).click();
 await row.getByText('В работе',{exact:true}).waitFor();assert.equal(gt().comments[0].reason,'Укажите, что заказ будет отправлен');assert.equal(gt().comments[0].proposal.target_id,chosen.id);
 await btn('Закрыть',p.locator('dialog[open]')).click();
 const revised=rpc('edit_screen_variant',{board_id:board,screen_id:chosen.id,expected_sha256:chosen.sha256,html:home.replace('Продолжить','Отправить заказ')});
 issue(chosen.id,revised.sha256);await p.locator('#reviewButton').click();await btn('Принять',row).click();await row.getByText('Принято',{exact:true}).waitFor();await shot('accepted');
 await btn('Закрыть',p.locator('dialog[open]')).click();await saveVersion('Согласовано');
 rpc('edit_screen_variant',{board_id:board,screen_id:chosen.id,expected_sha256:revised.sha256,html:home.replace('Продолжить','Новая редакция')});
 assert.equal(gt().comments[0].proposal_state,'changed');
 await p.locator('#reviewButton').click();await btn('Принятое и текущее',row).click();
 await frame(0).getByRole('button',{name:'Отправить заказ'}).waitFor();await frame(1).getByRole('button',{name:'Новая редакция'}).waitFor();await shot('accepted-vs-current');
 await p.locator('#closeCompare').click();if(await row.isVisible())await btn('Закрыть',p.locator('dialog[open]')).click();
 await menu('#openVersions');const ver=p.locator('.version-row').filter({hasText:'До замечаний'});await btn('Изменения',ver).click();
 await ver.locator('.version-differences').getByText('Добавлены',{exact:true}).waitFor();await shot('history');await btn('Восстановить копией',ver).click();
 const copyLink=ver.locator('a');await copyLink.waitFor();const copy=await ctx.newPage();await copy.goto(await copyLink.getAttribute('href')?new URL(await copyLink.getAttribute('href'),origin).href:origin);
 await copy.locator('.card').first().waitFor();assert.equal(await copy.locator('.card').count(),2);await copy.close();await p.locator('#closeVersions').click();
 await p.locator('#add').click();await p.getByLabel('Блокнот',{exact:true}).check();await p.locator('#addChosen').click();await c('note').waitFor();await p.locator('.navscreen[data-id="note"]').click();await c('note').locator('.run-inline').click();
 await c('note').frameLocator('iframe').getByLabel('Текст заметки').fill('Решение принято');await c('note').frameLocator('iframe').getByText('Сохранено',{exact:true}).waitFor();
 async function download(selector,file){const result=p.waitForEvent('download');await menu(selector);const dl=await result;await dl.saveAs(path.join(out,file));return dl.suggestedFilename();}
 const file=tag+'-project.atlas.json';assert.equal(await download('#exportProject',file),title+'.atlas.json');
 const archive=JSON.parse(await fs.readFile(path.join(out,file)));assert.equal(archive.project.notes.note,'Решение принято');assert.equal(archive.project.layout.primary.home,chosen.id);
 await download('#export',tag+'-show.html');const portable=await ctx.newPage();await portable.goto(pathToFileURL(path.join(out,tag+'-show.html')).href);
 await portable.locator('.navscreen[data-id="home"]').click();
 await portable.locator('.card[data-id="home"] .expand').click();
 const player=portable.frameLocator('.presented iframe');
 const next=player.getByRole('button',{name:'Продолжить'}),done=player.getByRole('heading',{name:'Готово'});
 await next.click();await done.waitFor();
 await portable.locator('#back').click();
 const point=await next.evaluate(n=>{
   const box=n.getBoundingClientRect();
   return {atlasHit:true,x:(box.left+box.width/2)/innerWidth,y:(box.top+box.height/2)/innerHeight};
 });
 // Cover input delivered to the outer element while the browser is attaching its frame.
 await portable.locator('.presented iframe').evaluate((n,hit)=>n.contentWindow.postMessage(hit,'*'),point);
 await done.waitFor();
 await portable.close();
 const target=await ctx.newPage();await target.goto(peerOrigin+'/library.html');await target.locator('input[accept=".json,.atlas"]').setInputFiles(path.join(out,file));
 await target.locator('.card[data-id="note"]').waitFor();const imported=new URL(target.url()).searchParams.get('item');assert.notEqual(imported,board);
 await target.locator('.navscreen[data-id="note"]').click();await target.locator('.card[data-id="note"] .run-inline').click();
 const nf=target.frameLocator('.card[data-id="note"] iframe');await nf.getByText('Сохранено',{exact:true}).waitFor();assert.equal(await nf.getByLabel('Текст заметки').inputValue(),'Решение принято');
 await target.locator('#reviewButton').click();await target.getByText('Принято',{exact:true}).waitFor();await target.getByRole('button',{name:'Принятое и текущее'}).click();
 await target.locator('.compare-pane').nth(0).frameLocator('iframe:not([hidden])').getByRole('button',{name:'Отправить заказ'}).waitFor();
 await target.screenshot({path:path.join(out,tag+'-restored.png')});
 await target.goto(peerOrigin+'/library.html');await target.locator('input[accept=".json,.atlas"]').setInputFiles(path.join(out,file));await target.locator('.card').first().waitFor();
 assert.notEqual(new URL(target.url()).searchParams.get('item'),imported);await target.waitForFunction(()=>document.title.includes('(2)'));
 assert.deepEqual(errors,[]);await fs.writeFile(path.join(out,tag+'-receipt.json'),JSON.stringify({origin,board,url,title,note:note.id,chosen:chosen.id,imported},null,2));
 console.log('PASS '+tag+': linked proposal, return reason via MCP, exact accepted revision, stale detection, named history, independent restore, portable HTML, full project reimport');
 }finally{await browser.close();}
})().catch(err=>{console.error(err);process.exit(1)});
