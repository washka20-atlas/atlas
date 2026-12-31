// Guard against accepting stale resources and losing context when a screen is renamed/removed.
const assert=require('node:assert/strict'),path=require('node:path');
const {randomUUID,createHash}=require('node:crypto'),{execFileSync}=require('node:child_process');
const {chromium}=require('./browser.cjs');
(async()=>{
 const [origin,peer,state,out]=process.argv.slice(2),id=randomUUID(),route='/index.html?item='+id,root=path.resolve(__dirname,'..');
 async function api(endpoint,body,server=origin,valid=true){
   const r=await fetch(server+'/api/'+endpoint,{headers:{'X-Atlas-Client':'1','Content-Type':'application/json'},method:body?'POST':'GET',body:body&&JSON.stringify(body)});
   assert.equal(r.ok,valid,endpoint+' '+r.status);return r.json();
 }
 const command=(action,args={})=>api('project',{action,board_id:id,path:route,...args});
 const sha=t=>createHash('sha256').update(t).digest('hex');
 const originText='<title>Старт</title><link rel="stylesheet" href="style.css"><button id="submit">Дальше</button>',variantText=originText.replace('Дальше','Согласовать');
 const pkg={schema:1,key:id,name:'Ранняя версия '+id.slice(0,5),files:{'start.html':originText,'new.html':variantText,'style.css':'button{color:navy}'},screens:[{id:'home',file:'start.html',title:'Старт'},{id:'v2',variantOf:'home',file:'new.html',title:'Вариант'}]};
 await api('items?id='+id,{rev:0,value:{id,title:pkg.name,kind:'board',count:2,time:Date.now(),package:pkg}});
 const info={id,title:pkg.name,path:route,screen_id:'home'};
 await api('review',{...info,action:'bind'});const n=(await api('review',{...info,action:'comment',text:'Заменить кнопку',screen_title:'Старт',file:'start.html',selector:'#submit',label:'Дальше',sha256:sha(originText),x:.2,y:.2})).comments[0];
 function rpc(name,args){
 const msg={jsonrpc:'2.0',id:1,method:'tools/call',params:{name,arguments:args}};
 const result=JSON.parse(execFileSync(process.env.ATLAS_PYTHON||'python3',['-B',path.join(root,'mcp.py'),path.join(root,'workspace')],{input:JSON.stringify(msg)+'\n',env:{...process.env,ATLAS_STATE_DIR:state}})).result;
 assert.ok(!result.isError,result.content[0].text);return JSON.parse(result.content[0].text);
 }
 rpc('mark_comment_ready',{board_id:id,note_id:n.id,revision:'0',variant_id:'v2',expected_sha256:sha(variantText)});
 async function alter(fn){const {rev,value}=await api('items?id='+id);fn(value.package);await api('items?id='+id,{rev,value});}
 await alter(pkg=>{pkg.files['style.css']='button{color:tomato}';pkg.screens[0].title='Новый старт';});
 assert.equal(rpc('get_review_context',{}).comments[0].proposal_state,'changed');
 await api('review',{...info,action:'decide',note_id:n.id,revision:1,status:'done'},origin,false);
 const b=await chromium.launch({executablePath:process.env.ATLAS_EXECUTABLE,headless:true});
 try{
 await require('./clients.cjs').configuredLibrary(origin);
 const p=await b.newPage({locale:'ru-RU'});p.setDefaultTimeout(5000);await p.goto(origin+route);await p.locator('#reviewButton').click();
 const row=p.locator('.review-row');await row.getByText('Раньше: Старт').waitFor();await row.getByRole('button',{name:'Принять',exact:true}).waitFor();assert.ok(await row.getByRole('button',{name:'Принять',exact:true}).isDisabled());
 await row.getByRole('button',{name:'Переданное и текущее'}).click();await p.locator('.compare-pane').last().frameLocator('iframe').locator('body').waitFor();
 await p.locator('#closeCompare').click();await row.locator('.review-log summary').click();await row.getByRole('button',{name:'Версии всего проекта'}).click();
 await p.locator('#closeVersions').click();await row.waitFor();
 await alter(pkg=>{pkg.screens=pkg.screens.filter(s=>s.id!=='v2');delete pkg.files['new.html'];pkg.files['start.html']='<title>Старт</title><p>Кнопка убрана</p>';});
 await row.getByText(/экран удалён/).waitFor();await row.getByRole('button',{name:'Сравнить правку'}).click();await p.locator('.compare-pane').nth(1).frameLocator('iframe').getByRole('button',{name:'Согласовать'}).waitFor();
 await p.locator('#closeCompare').click();if(!await row.isVisible())await p.locator('#reviewButton').click();
 await row.getByRole('button',{name:'Показать элемент'}).click();await p.getByText('Элемент не найден в текущей версии экрана.').waitFor();
 await api('library-meta?id='+id,{title:'Передача '+id.slice(0,6)});
 if(!await p.locator('.menu').evaluate(n=>n.open))await p.locator('.menu summary').click();const dl=p.waitForEvent('download');await p.locator('#export').click();
 assert.equal((await dl).suggestedFilename(),'Передача '+id.slice(0,6)+'.html');
 const archive=await command('export');assert.equal(archive.project.title,'Передача '+id.slice(0,6));
 await api('library-meta?id='+id,{trashed:true});await p.goto(origin+'/library.html');await p.getByRole('button',{name:'Корзина',exact:true}).click();
 await p.getByRole('button',{name:'Восстановить «'+archive.project.title+'»'}).click();
 await p.getByRole('button',{name:'Восстановить «'+archive.project.title+'»'}).waitFor({state:'detached'});
 const restored=await command('export');assert.equal(restored.versions.length,archive.versions.length);assert.equal(restored.project.comments[0].proposal.version_id,archive.project.comments[0].proposal.version_id);
 console.log('PASS renamed screen, missing target and selector, immutable proposal, rejection of stale approval, renamed exports, trash/restore with history');
 }finally{await b.close()}
})().catch(err=>{console.error(err);process.exit(1)});
