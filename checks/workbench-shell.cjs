// UI coverage for keyboard/search, canvas history, small windows and library states.
const assert=require('node:assert/strict'),path=require('node:path');
const {chromium}=require('./browser.cjs');
(async()=>{
 const [origin,out]=process.argv.slice(2),browser=await chromium.launch({executablePath:process.env.ATLAS_EXECUTABLE,headless:true});
 try{
 const p=await browser.newPage({locale:'ru-RU',viewport:{width:1280,height:800}});p.setDefaultTimeout(7500);
 const menu=async sel=>{if(!await p.locator('.menu').evaluate(n=>n.open))await p.locator('.menu summary').click();await p.locator(sel).click();};
 const cam=()=>p.locator('#world').evaluate(n=>n.style.transform);
 await require('./clients.cjs').configuredLibrary(origin);
 await p.goto(origin+'/index.html');await p.locator('.card').first().waitFor();await menu('#reflow');await p.locator('#fit').click();const initial=await cam();
 await p.getByRole('searchbox',{name:'Найти экран'}).fill('Карточка');await p.locator('.navscreen:visible').click();await menu('#connections');
 const routes=p.locator('#routeLinks');await routes.getByText('Входящие',{exact:true}).waitFor();await routes.getByText('Исходящие',{exact:true}).waitFor();
 await p.screenshot({path:path.join(out,'routes.png')});await p.locator('#closeRoutes').click();await p.locator('#returnView').click();assert.equal(await cam(),initial);
 const card=p.locator('.card[data-id="detail"]'),layout=()=>card.evaluate(n=>[n.style.left,n.style.top]);
 await p.locator('#world').evaluate(n=>Promise.allSettled(n.getAnimations().map(a=>a.finished)));
 const start=await layout(),rect=await card.locator('.handle b').boundingBox();
 await p.mouse.move(rect.x+3,rect.y+4);await p.mouse.down();await p.mouse.move(rect.x+44,rect.y+27,{steps:6});await p.mouse.up();
 const moved=await layout();assert.notDeepEqual(moved,start);
 await menu('#reflow');assert.deepEqual(await layout(),start);await menu('#undoLayout');assert.deepEqual(await layout(),moved);await menu('#undoLayout');assert.deepEqual(await layout(),start);
 await p.locator('#findScreen').fill('');await p.locator('.navscreen[data-id="detail"]').click();await p.locator('#plus').click();const view=await cam();
 await card.locator('.expand').click();await p.frameLocator('.presented iframe').getByRole('button',{name:'В сохранённое'}).click();await p.waitForFunction(()=>document.querySelector('#ptitle').textContent==='Сохранённое');await p.locator('#exit').click();assert.equal(await cam(),view);
 await p.waitForTimeout(600);await p.goto(origin+'/library.html');const recent=p.getByRole('link',{name:/Продолжить · Личная доска/});await recent.click();await p.waitForFunction(v=>document.querySelector('#world').style.transform===v,view);
 await p.setViewportSize({width:390,height:844});await p.reload();await p.locator('.card').first().waitFor();
 assert.equal(await p.evaluate(()=>document.documentElement.scrollWidth<=innerWidth),true);
 const mcp=name=>p.locator('.menu').getByRole('button',{name,exact:true});
 await p.locator('.menu summary').click();
 await mcp('Выбрать для MCP').waitFor();
 await p.screenshot({path:path.join(out,'after-390.png')});
 await mcp('Выбрать для MCP').click();
 await p.locator('.menu summary').click();
 await mcp('Снять выбор в MCP').click();
 await p.locator('.menu summary').click();
 await mcp('Выбрать для MCP').waitFor();
 assert.equal(await p.locator('#bridgeAction').getAttribute('aria-pressed'),'false');
 await p.goto(origin+'/library.html');await p.locator('.libcard').first().waitFor();await p.waitForFunction(()=>document.documentElement.scrollWidth<=innerWidth);
 await p.setViewportSize({width:1280,height:800});
 for(let i=0;i<36;i++){const id='shelf-'+i,pkg={schema:1,key:id,name:'Проект '+i,screens:[],files:{}};
   const existing=await fetch(origin+'/api/items?id='+id,{headers:{'X-Atlas-Client':'1'}}).then(r=>r.json());
   if(!existing.rev)await fetch(origin+'/api/items?id='+id,{method:'POST',headers:{'Content-Type':'application/json','X-Atlas-Client':'1'},body:JSON.stringify({rev:0,value:{id,title:pkg.name,count:0,kind:'board',time:i,package:pkg}})});
 }
 await p.reload();await p.locator('#libquery').fill('Проект 35');await p.getByRole('link',{name:'Открыть Проект 35',exact:true}).click();
 await p.locator('#empty').waitFor();await p.locator('#libraryHome').click();await p.getByRole('link',{name:/Продолжить.*Проект 35/}).waitFor();
 console.log('PASS plain and grouped nav, incoming/outgoing, return camera/route, drag/reflow undo, resume, menu 390, collapsed connection, dozens of projects and empty board');
 }finally{await browser.close();}
})().catch(err=>{console.error(err);process.exit(1)});
