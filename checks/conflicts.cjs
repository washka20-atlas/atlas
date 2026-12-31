const assert=require('node:assert/strict');
const fs=require('node:fs/promises');
const os=require('node:os');
const path=require('node:path');
const {randomUUID}=require('node:crypto');
const {services,client}=require('./clients.cjs');
const pw=require('./browser.cjs');
const engine=process.env.ATLAS_ENGINE||'chromium';

async function waitForRoom(site,board,ready){
  const limit=Date.now()+15000;
  while(Date.now()<limit){
    const state=await site.team('state',{board});
    if(ready(state))return state;
    await site.team('watch',{rev:state.rev});
  }
  throw Error('Не удалось дождаться обновления общего проекта');
}

async function share(relay,a,b){
  const id=randomUUID(),title='Перемещение',files={'one.html':'<p>First</p>','two.html':'<p>Second</p>'};
  const screens=['one','two'].map(key=>({id:key,file:key+'.html',title:key,width:600,height:400}));
  const pkg={name:title,schema:1,key:id,screens,files};
  await a.api('items?id='+id,{rev:0,value:{id,title,package:pkg,time:Date.now(),count:2,kind:'board'}});
  const pair=JSON.parse(relay.pair());
  await a.team('pair',pair);
  const {board,link}=await a.team('share',{board:id,role:'editor',server:pair.url});
  const pending=await b.team('join',{link});
  const {room}=await waitForRoom(a,board,s=>!!s.room.pending);
  assert.equal(pending.words,room.words);
  await a.team('accept',{board,device:room.pending,words:room.words});
  await waitForRoom(b,board,s=>s.room.state==='active');
  return board;
}

const button=(scope,name)=>scope.getByRole('button',{name,exact:true});
const position=(page,id,point)=>page.waitForFunction(({id,x,y})=>{
  const card=records.get(id);
  return card?.x===x && card.y===y && parseFloat(card.card.style.left)===x && parseFloat(card.card.style.top)===y;
},{id,...point});

async function drag(page,id){
  const handle=page.locator('.card[data-id="'+id+'"] .handle b');
  const box=await handle.boundingBox();
  assert.ok(box);
  const from={x:box.x+4,y:box.y+6};
  await page.mouse.move(from.x,from.y);
  await page.mouse.down();
  await page.mouse.move(from.x+38,from.y+18,{steps:5});
  await page.mouse.up();
  await page.waitForFunction(id=>!!view[id]&&!byId('undoLayout').disabled,id);
  await page.evaluate(()=>saveQueue);
}

(async()=>{
  const temp=await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(),'atlas-conflicts-')));
  let relay,a,b,browser;
  try{
    relay=await services(temp);
    await relay.start();
    a=await client(path.join(temp,'owner'));
    b=await client(path.join(temp,'peer'));
    const board=await share(relay,a,b);
    const layout='layouts?id='+encodeURIComponent('atlas-library-view:/index.html:'+board+':view:'+board);
    const ours={x:40,y:100},theirs={x:65,y:135};
    await relay.stop();
    await a.api(layout,{positions:{one:ours}});
    await b.api(layout,{positions:{one:theirs}});
    await relay.start();
    const conflict=s=>s.feed.some(e=>e.kind==='conflict');
    await Promise.all([waitForRoom(a,board,conflict),waitForRoom(b,board,conflict)]);
    browser=await pw[engine].launch({headless:true,executablePath:process.env.ATLAS_EXECUTABLE||undefined});
    const options={locale:'ru-RU',viewport:{width:1450,height:920},reducedMotion:'reduce'};
    const owner=await browser.newPage(options),peer=await browser.newPage(options);
    const errors=[];
    for(const [page,site] of [[owner,a],[peer,b]]){
      page.on('pageerror',err=>errors.push(err.message));
      page.setDefaultTimeout(10000);
      await page.goto(site.origin+'/index.html?item='+board+'#panel=chat');
      await button(page,'Разобрать конфликт').waitFor();
    }
    await owner.bringToFront();
    const initial=(await a.api(layout)).value.positions.one;
    const target=initial.x===ours.x?theirs:ours;
    const index=target===ours?0:1;
    const cameraBefore=await owner.evaluate(()=>({...camera}));
    await button(owner,'Разобрать конфликт').click();
    const modal=owner.getByRole('dialog',{name:'Сравнение изменений',exact:true});
    await modal.waitFor();
    const values=await modal.locator('pre').allTextContents();
    assert.deepEqual(values.map(v=>JSON.parse(v)),[ours,theirs]);
    const choices=button(modal,'Использовать');
    assert.equal(await choices.count(),2);
    await choices.nth(index).click();
    await modal.waitFor({state:'hidden'});
    await position(owner,'one',target);
    assert.deepEqual(await owner.evaluate(()=>({...camera})),cameraBefore);
    await button(owner,'Разобрать конфликт').waitFor({state:'detached'});
    await peer.bringToFront();
    await position(peer,'one',target);
    await button(peer,'Разобрать конфликт').waitFor({state:'detached'});
    await owner.bringToFront();
    await owner.locator('#teamToggle').click();
    await owner.locator('#teamPanel').waitFor({state:'hidden'});
    await owner.locator('#fit').click();
    await drag(owner,'two');
    await waitForRoom(b,board,s=>s.room.cursor>0&&s.room.queued===0);
    await b.api(layout,{positions:{one:null}});
    await owner.waitForFunction(()=>!Object.hasOwn(view,'one')&&records.get('one').x===0);
    const menu=owner.locator('.menu');
    await menu.locator('summary').click();
    await button(menu,'Отменить перемещение').click();
    await owner.waitForFunction(()=>!Object.hasOwn(view,'two')&&!Object.hasOwn(view,'one'));
    await owner.evaluate(()=>saveQueue);
    assert.deepEqual((await a.api(layout)).value.positions,{});
    assert.equal(await owner.locator('#undoLayout').isDisabled(),true);
    assert.deepEqual(errors,[]);
    console.log('PASS '+engine+' shared position conflict, choice, peer update, automatic layout and local undo');
  }finally{
    await browser?.close();
    await Promise.all([a?.stop(),b?.stop()]);
    await relay?.stop();
    await fs.rm(temp,{recursive:true,force:true});
  }
})().catch(err=>{console.error(err);process.exitCode=1;});
