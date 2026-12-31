// Isolated two-client and archive edge cases, using the public local host and the browser UI.
const assert=require('node:assert/strict'),fs=require('node:fs/promises'),path=require('node:path');
const {randomUUID,createHash}=require('node:crypto'),{chromium}=require('./browser.cjs');
(async()=>{
 const [origin,peer,out]=process.argv.slice(2);
 async function api(endpoint,body,server=origin,ok=true){
   const r=await fetch(server+'/api/'+endpoint,{headers:{'X-Atlas-Client':'1','Content-Type':'application/json'},method:body?'POST':'GET',body:body&&JSON.stringify(body)});
   assert.equal(r.ok,ok,endpoint+' '+r.status);return r.json();
 }
 const id=randomUUID(),route='/index.html?item='+id,html='<title>Пример</title><link rel="stylesheet" href="style.css"><img src="logo.svg"><button id="go">Готово</button>';
 const pkg={schema:1,key:id,name:'Ресурсы '+id.slice(0,5),css:[],files:{'a.html':html,'a2.html':html,'style.css':'button{color:#14325a}','logo.svg':'data:image/svg+xml,%3Csvg%20xmlns=%22http://www.w3.org/2000/svg%22/%3E','old.html':'<p>Убранный</p>'},screens:[{id:'one',file:'a.html',title:'Исходный',width:425,height:350},{id:'two',file:'a2.html',title:'Другой размер',width:1200,height:700,variantOf:'one'},{id:'old',file:'old.html',title:'Убранный'}]};
 await api('items?id='+id,{rev:0,value:{id,title:pkg.name,kind:'board',count:3,time:Date.now(),package:pkg}});
 const command=(action,args={})=>api('project',{action,board_id:id,path:route,...args});
 const ver=await command('save',{title:'Первый состав'});const b=await chromium.launch({executablePath:process.env.ATLAS_EXECUTABLE,headless:true});
 try{
 const pa=await b.newPage({locale:'ru-RU',viewport:{width:1400,height:820}}),pb=await b.newPage({locale:'ru-RU',viewport:{width:1400,height:820}});
 for(const p of [pa,pb]){p.setDefaultTimeout(7500);await p.goto(origin+route);await p.locator('.card').first().waitFor();}
 await pa.locator('#quickCompare').click();const panes=pa.locator('.compare-pane');
 const sizes=[];for(const pane of [panes.nth(0),panes.nth(1)])sizes.push(await pane.frameLocator('iframe').locator('body').evaluate(n=>n.ownerDocument.defaultView.innerWidth));
 assert.deepEqual(sizes,[425,1200]);
 await panes.nth(1).getByRole('button',{name:'Сделать основным'}).click();await pa.screenshot({path:path.join(out,'different-sizes.png')});
 await pb.bringToFront();await pb.locator('.card[data-id="two"] .variant-label').filter({hasText:'Основной вариант'}).waitFor();
 const current=await api('items?id='+id);current.value.package.files['style.css']='button{color:red}';current.value.package.screens.pop();current.value.count--;current.value.package.screens[0].title='Переименованный';
 await api('items?id='+id,{rev:current.rev,value:current.value});const delta=await command('diff',{version_id:ver.id});
 assert.deepEqual(delta.removed.map(x=>x.id),['old']);assert.deepEqual(delta.changed.map(x=>x.id),['one','two']);assert.ok(delta.primary_changed);
 const archive=await command('export');assert.equal(archive.schema,2);const fontKey=createHash('sha256').update(html).digest('hex');
 assert.equal(archive.project.package.files['a.html'],fontKey);assert.equal(archive.versions[0].snapshot.package.files['a.html'],fontKey);
 const restored=await api('project',{action:'import',archive},peer);const item=await api('items?id='+restored.id,undefined,peer);
 const loaded=await b.newPage({locale:'ru-RU'});await loaded.goto(peer+restored.path);await loaded.locator('.navscreen[data-id="one"]').click();await loaded.locator('.card[data-id="one"] .run-inline').click();
 const restoredFrame=loaded.frameLocator('.card[data-id="one"] iframe.live-frame');
 assert.equal(await restoredFrame.getByRole('button',{name:'Готово'}).evaluate(n=>getComputedStyle(n).color),'rgb(255, 0, 0)');
 assert.ok(await restoredFrame.locator('body').evaluate(n=>{try{void n.ownerDocument.defaultView.parent.document.title;return false;}catch{return true;}}));
 await loaded.close();
 assert.equal(item.value.package.files['style.css'],'button{color:red}');assert.equal(item.value.package.files['logo.svg'],pkg.files['logo.svg']);
 const count=(await api('items',undefined,peer)).length;archive.blobs[fontKey]+=' corrupt';
 await api('project',{action:'import',archive},peer,false);assert.equal((await api('items',undefined,peer)).length,count);
 console.log('PASS explicit viewport dimensions, primary across isolated clients, removed screen, renamed screen, dependency change, recovery of shared assets, corrupt archive rollback');
 }finally{await b.close()}
})().catch(err=>{console.error(err);process.exit(1)});
