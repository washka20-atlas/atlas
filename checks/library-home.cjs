const assert=require('node:assert/strict'),fs=require('node:fs/promises'),os=require('node:os'),path=require('node:path');
const {chromium,webkit}=require(process.env.ATLAS_PLAYWRIGHT||'playwright');
const {spawn}=require('node:child_process'),{once}=require('node:events'),{pathToFileURL}=require('node:url');
(async()=>{
 const root=path.resolve(__dirname,'..'),tmp=await fs.mkdtemp(path.join(os.tmpdir(),'atlas-home-')),web=path.join(tmp,'app');await fs.mkdir(web);
 for(const name of ['index.html','examples','library.html','library.css','library.js','ui','workspace','catalog.py','bridge.py'])await fs.cp(path.join(root,name),path.join(web,name),{recursive:true});
 const host=spawn(process.env.ATLAS_PYTHON||'python3',['-B',path.join(root,'macOS/host.py'),'--root',web,'--state',tmp,'--port','0'],{stdio:['pipe','pipe','inherit']});
 try{
 const [ln]=await once(host.stdout,'data'),origin=ln.toString().trim();
 const engine=process.env.ATLAS_ENGINE==='webkit'?webkit:chromium;
 const b=await engine.launch({headless:true,executablePath:process.env.ATLAS_EXECUTABLE});
 try{
 await require('./clients.cjs').configuredLibrary(origin);
 for(const base of [origin+'/',pathToFileURL(web+'/').href]){
 const ctx=await b.newContext({locale:'ru-RU'}),p=await ctx.newPage();p.setDefaultTimeout(4500);
 let popups=0;p.on('popup',()=>popups++);
 for(const action of ['click','keyboard','cmd-click','toolbar','middle','idle','artifact']){
 await p.goto(base+'library.html');const title=action==='artifact'?'Открыть Блокнот':'Открыть Три живых инструмента';
 await p.getByRole('link',{name:title,exact:true}).click();
 if(action==='artifact')await p.locator('.artifact-content iframe').waitFor();
 else{await p.locator('.card').first().waitFor();if(action!=='idle'){
 for(const id of ['note','watch','estimate'])await p.locator('.card[data-id="'+id+'"] .run-inline').click();
 assert.equal(await p.locator('iframe.live-frame').count(),3);
 }}
 const home=p.locator('#libraryHome');
 if(action==='toolbar')await home.evaluate(n=>n.click());
 else if(action==='keyboard')await home.press('Enter');
 else if(action==='cmd-click')await home.click({modifiers:['Meta']});
 else if(action==='middle')await home.click({button:'middle'});
 else await home.click();
 await p.waitForFunction(()=>document.querySelector('.libcard') || window.location.search.includes('library'),null,{timeout:3500}).catch(()=>{});
 assert.equal(ctx.pages().length,1,'extra Atlas window: '+action);assert.equal(popups,0);
 await p.locator('#libnew').waitFor();
 }
 const filter=(tab,label)=>tab.getByRole('button',{name:label,exact:true});
 async function expectTab(tab,label){
   await filter(tab,label).waitFor();
   assert.equal(await filter(tab,label).getAttribute('aria-pressed'),'true');
   if(label==='Артефакты'||label==='Холсты'){
     const type=label==='Артефакты'?'artifact':'board';
     await tab.locator('.libcard[data-kind="'+type+'"]').first().waitFor();
     assert.equal(await tab.locator('.libcard:not([data-kind="'+type+'"])').count(),0);
   }
 }
 for(const [section,item] of [['Артефакты','Блокнот'],['Холсты','Три живых инструмента'],['Все','Блокнот'],['Все','Личная доска']]){
   await filter(p,section).click();await p.getByRole('link',{name:'Открыть '+item,exact:true}).click();
   await p.locator('#libraryHome').click();await expectTab(p,section);
 }
 const peer=await ctx.newPage();await peer.goto(base+'library.html');await filter(peer,'Артефакты').click();
 await peer.getByRole('link',{name:'Открыть Блокнот',exact:true}).click();
 await filter(p,'Холсты').click();await p.getByRole('link',{name:'Открыть Личная доска',exact:true}).click();
 await peer.locator('#libraryHome').click();await expectTab(peer,'Артефакты');
 await p.locator('#libraryHome').click();await expectTab(p,'Холсты');
 await filter(p,'Корзина').click();await p.reload();await expectTab(p,'Корзина');
 if(base.startsWith('http')){
   const id='import-reader',title='Личный HTML';
   const pkg={schema:1,key:id,name:title,files:{'a.html':'<p>Personal</p>'},screens:[{id:'a',file:'a.html'}]};
   const response=await fetch(origin+'/api/items?id='+id,{method:'POST',headers:{'X-Atlas-Client':'1','Content-Type':'application/json'},
     body:JSON.stringify({rev:0,value:{id,title,kind:'artifact',time:Date.now(),count:1,package:pkg}})});
   assert.ok(response.ok);
   await p.addInitScript(()=>{window.openedArtifacts=[];Object.defineProperty(window,'webkit',{value:{messageHandlers:{
     atlasArtifacts:{postMessage:value=>window.openedArtifacts.push(value)}
   }}})});
   await p.goto(base+'library.html');await filter(p,'Артефакты').click();
   await p.getByRole('link',{name:'Открыть '+title,exact:true}).click();
   assert.deepEqual(await p.evaluate(()=>window.openedArtifacts),[id]);
   assert.ok(new URL(p.url()).searchParams.has('library'));
   console.log('PASS native personal artifact route, library stays in place');
 }
 await ctx.close();console.log('PASS',engine.name(),base.startsWith('file')?'offline':'host','active canvases, idle, artifact, mouse, modified click, middle button, keyboard and native toolbar dispatch');
 }
 }finally{await b.close();}
 }finally{const done=once(host,'exit');host.stdin.end();await done;await fs.rm(tmp,{recursive:true,force:true});}
})().catch(err=>{console.error(err);process.exit(1)});
