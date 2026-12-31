// Run against an isolated Atlas host; writes a temporary 100-screen library item.
const assert=require('node:assert/strict'),fs=require('node:fs/promises'),path=require('node:path');
const {chromium}=require('./browser.cjs');
const {createHash,randomUUID}=require('node:crypto');
async function api(origin,endpoint,body){
 const res=await fetch(origin+'/api/'+endpoint,{headers:{'X-Atlas-Client':'1','Content-Type':'application/json'},method:body?'POST':'GET',body:body?JSON.stringify(body):undefined});
 const val=await res.json();assert.ok(res.ok,JSON.stringify(val));return val;
}
function fixture(){
 const screens=[],files={};
 for(let i=0;i<100;i++){
  const id='screen-'+String(i).padStart(3,'0'), title=i%9===0?'Экран с длинным названием для проверки подписей и поиска '+i:'Проверка экрана '+i;
  screens.push({id,file:id+'.html',title,flow:'Маршрут '+Math.floor(i/20),section:'Шаг '+Math.floor(i%20/5),width:760+i%3*60,height:480,...(i>0&&i<4?{variantOf:'screen-000'}:{})});
  const link=n=>'screen-'+String(n).padStart(3,'0');
  files[id+'.html']='<meta charset=utf-8><title>'+title+'</title><h1>'+title+'</h1><label>Заметка <input></label><button data-proto-goto="'+link((i+1)%100)+'">Дальше</button>'+(i%4?'':'<button data-proto-goto="'+link((i+7)%100)+'">Другой путь</button>')+(i%33?'':'<button data-proto-goto="missing">Нет цели</button>');
 }
 return {schema:1,key:'fixture-100',name:'Карта 100 экранов',files,screens,css:[],kits:{},themes:{}};
}
(async()=>{
 const [origin,output,tag]=process.argv.slice(2),pkg=fixture(),id=randomUUID(),url=origin+'/index.html?item='+id;
 await api(origin,'items?id='+id,{rev:0,value:{id,title:pkg.name,kind:'board',count:100,time:Date.now(),package:pkg}});
 for(const s of pkg.screens.filter((_,i)=>i%20===0))await api(origin,'review',{action:'comment',id,title:pkg.name,path:'/index.html?item='+id,screen_id:s.id,screen_title:s.title,file:s.file,selector:'h1',label:s.title,sha256:createHash('sha256').update(pkg.files[s.file]).digest('hex'),x:.2,y:.2,text:'Уточнить заголовок'});
 const browser=await chromium.launch({executablePath:process.env.ATLAS_EXECUTABLE,headless:true});
 const runs=[];try{
 const ctx=await browser.newContext({locale:'ru-RU',viewport:{width:1280,height:800}});
 for(let i=0;i<3;i++){
 const p=await ctx.newPage(),paint=()=>p.evaluate(()=>new Promise(r=>requestAnimationFrame(()=>requestAnimationFrame(r))));
 let t=performance.now();await p.goto(url);await p.waitForFunction(()=>document.querySelectorAll('.card').length===100);await paint();const open=performance.now()-t;
 const farFrames=await p.locator('.card iframe').count();
 t=performance.now();await p.locator('#findScreen').fill('Проверка экрана 97');await p.locator('.navscreen:visible').first().waitFor();await paint();const search=performance.now()-t;
 assert.equal(await p.locator('.navscreen:visible').count(),1);await p.locator('.navscreen:visible').click();await p.locator('.selected iframe').waitFor();
 t=performance.now();await p.locator('#plus').click();await paint();const zoom=performance.now()-t;
 const frames=await p.locator('.card iframe').count();
 runs.push({open_ms:Math.round(open),search_ms:Math.round(search),zoom_ms:Math.round(zoom),frames_fit:farFrames,frames_focused:frames});
 if(!i){await p.screenshot({path:path.join(output,tag+'-scale.png')});await p.locator('#fit').click();await p.locator('#findScreen').fill('');await p.screenshot({path:path.join(output,tag+'-fit.png')});}
 await p.locator('#fit').click();await p.waitForTimeout(500);await p.close();
 }
 const result={engine:browser.version(),viewport:'1280x800',fixture:'100 screens, 5 flows, 3 variants, 5 comments, 4 missing targets',runs};
 await fs.writeFile(path.join(output,tag+'-scale.json'),JSON.stringify(result,null,2));console.log(JSON.stringify(result));
 }finally{await browser.close()}
})().catch(err=>{console.error(err);process.exit(1)});
