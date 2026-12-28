const assert=require('node:assert/strict');
const fs=require('node:fs/promises');
const os=require('node:os');
const path=require('node:path');
const {randomUUID}=require('node:crypto');
const http=require('node:http');
const {once}=require('node:events');
const {services,client}=require('./clients.cjs');
const pw=require(process.env.ATLAS_PLAYWRIGHT||'playwright');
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


function screen(b){
  return `<!doctype html><meta charset="utf-8"><style>
    *{box-sizing:border-box}body{background:#141c20;color:#f5fcfc;margin:0;padding:24px 30px;font:18px/1.35 system-ui}
    header,footer{display:flex;align-items:center;justify-content:space-between}small{color:#b4c6c7}
    b{font-size:30px;font-weight:550;display:block;margin:4px 0}
    svg{width:100%;height:146px;margin-top:8px}path{stroke:#5ceabc;stroke-width:3;fill:none}input{width:130px}
    button,input{border-radius:8px;font:inherit;color:#071b19;background:#92efd7;border:0;padding:7px 12px}
    input{color:#f3f5ff;border:1px solid #61797a;background:none}
    </style><header><strong>Pulse · API</strong><small>eu-west</small></header>
    <small>Latency p95</small><b>602 ms</b>
    <svg viewBox="0 0 540 150"><path stroke-opacity=".16" d="M0 25H540M0 80H540M0 135H540"/>
    <path d="M0 80L40 86 76 48 102 89 128 64 160 110 190 51 203 124 220 86 ${b?'M':'L'}320 94 356 88 365 37 400 98 439 76 465 112 495 88 540 67"/>
    ${b?'<rect x="220" y="12" width="100" height="124" fill="#ffffff0c"/><text x="238" y="69" fill="#ddd" font-size="16">No data</text>':''}</svg>
    <footer><input aria-label="Region" value="EU"/><button>Download PDF</button></footer>`;
}
async function share(relay,a,b,peer){
  const id=randomUUID(),title='Pulse',files={'line.html':screen(false),'gap.html':screen(true)};
  const screens=['line','gap'].map((key,i)=>({id:key,file:key+'.html',title:i?'Missing data':'Continuous line',
    width:600,height:350,...(i?{variantOf:'line'}:{})}));
  const pkg={name:title,schema:1,key:id,screens,files};
  await a.api('items?id='+id,{rev:0,value:{id,title,package:pkg,time:Date.now(),count:2,kind:'board'}});
  const pair=JSON.parse(relay.pair());
  await a.team('profile',{name:'Alex'});await b.team('profile',{name:'Lena'});
  await a.team('pair',pair);
  const {board,link}=await a.team('share',{board:id,role:'editor',server:pair.url});
  await peer.goto(b.origin+'/index.html?library#invite='+encodeURIComponent(link));
  const setup=peer.locator('#atlasSetup'),connect=peer.locator('#atlasConnect');
  await connect.getByLabel('I verified the server URL with the owner').check();
  assert.equal(new URL(peer.url()).hash,'');
  assert.equal((await a.team('state',{board})).room.pending,'');
  await connect.getByRole('button',{name:'Connect and verify'}).click();
  await connect.locator('.ac-words strong').first().waitFor();
  const first=await waitForRoom(a,board,s=>!!s.room.pending);
  assert.equal((await connect.locator('.ac-words strong').allTextContents()).join(' '),first.room.words);
  await a.team('reject',{board});
  await connect.getByText('Invitation closed',{exact:true}).waitFor();
  assert.equal((await b.api('items')).length,0);
  const retry=await a.team('share',{board,role:'editor',server:pair.url});
  await connect.getByRole('button',{name:'Use another link'}).click();
  await connect.getByLabel('Link from the message').fill(retry.link);
  await connect.getByRole('button',{name:'Check invitation'}).click();
  await connect.getByLabel('I verified the server URL with the owner').check();
  await connect.getByRole('button',{name:'Connect and verify'}).click();
  await connect.locator('.ac-words strong').first().waitFor();
  const {room}=await waitForRoom(a,board,s=>!!s.room.pending);
  assert.equal((await connect.locator('.ac-words strong').allTextContents()).join(' '),room.words);
  await a.team('accept',{board,device:room.pending,words:room.words});
  await waitForRoom(b,board,s=>s.room.state==='active');
  await connect.getByRole('button',{name:'Continue',exact:true}).click();
  await setup.getByRole('heading',{name:'Add an assistant?',exact:true}).waitFor();
  await peer.waitForFunction(async()=> (await window.atlasHost.api('intro')).value.page==='helpers');
  const progress=(await b.api('intro')).value;
  assert.equal(progress.goal,'join');assert.equal(progress.done,false);
  assert.ok(!JSON.stringify(progress).includes('atlas://'));
  await peer.reload();
  await setup.getByRole('heading',{name:'Add an assistant?',exact:true}).waitFor();
  await setup.locator('[data-step="next"]').click();
  await setup.locator('[data-step="begin"]').click();
  for(const action of ['compare','aim','place','post','ask','choose','select:1','finish']){
    await setup.locator('[data-lesson="'+action+'"]').click();
    if(action==='aim')await shot(peer,'practice');
  }
  await setup.locator('[data-step="home"]').click();
  await setup.waitFor({state:'hidden'});
  assert.equal((await b.api('intro')).value.done,true);
  await a.team('rules',{board,accept:'both',develop:'both'});
  await waitForRoom(b,board,s=>s.rules.accept==='both');
  return board;
}

const shot=async(p,id)=>{
  if(!process.env.ATLAS_SHOTS)return;
  await p.evaluate(()=>document.fonts.ready);
  await p.waitForFunction(()=>!document.querySelector('.atlas-preview-wait'));
  await p.screenshot({path:path.join(process.env.ATLAS_SHOTS,engine+'-'+id+'.png'),animations:'disabled'});
};
const change=async(p,key)=>{
  await p.locator('#mode-'+key).click();
  await p.locator('body[data-mode='+key+']').waitFor();
};
const fits=async p=>assert.ok(await p.evaluate(()=>document.documentElement.scrollWidth<=innerWidth));
const composer=p=>p.locator('.at-composer textarea');
const choice=(p,id)=>p.locator('.ws-vote:visible .ws-choice[data-choice="'+id+'"]');
const camera=p=>p.evaluate(()=>[getComputedStyle(document.getElementById('world')).transform,window.atlasCanvas.selection().id]);
(async()=>{
  const temp=await fs.realpath(await fs.mkdtemp(path.join(process.env.ATLAS_CHECK_DIR||os.tmpdir(),'atlas-views-')));
  let relay,a,b,browser,page,peer;
  const errors=[],calls=[];
  const models=http.createServer(async(req,res)=>{
    let body='';
    for await(const part of req)body+=part;
    const {messages,model}=JSON.parse(body);
    const prompt=messages[0].content;
    calls.push({model,prompt});
    const content=prompt.includes('ATLAS_DRAFT')?'Choose B. Mark the six-minute gap and label the last valid sample.':
      prompt.includes('ATLAS_REVIEW')?'APPROVE':model==='Design'?
      'Use B. Connecting the endpoints implies the service stayed healthy.':
      'Keep the gap in B and label its duration for readers who use a keyboard.';
    res.writeHead(200,{'Content-Type':'application/json'});
    res.end(JSON.stringify({choices:[{message:{content}}]}));
  });
  try{
    models.listen(0,'127.0.0.1');await once(models,'listening');
    relay=await services(temp);await relay.start();
    a=await client(path.join(temp,'left'));b=await client(path.join(temp,'right'));
    browser=await pw[engine].launch({headless:true,executablePath:process.env.ATLAS_EXECUTABLE||undefined});
    const options={locale:'ru-RU',viewport:{width:1376,height:852},reducedMotion:'reduce'};
    page=await browser.newPage({...options,colorScheme:'dark'});
    peer=await browser.newPage({...options,locale:'en-US',colorScheme:'light'});
    for(const p of [page,peer]){
      p.setDefaultTimeout(10500);
      p.on('pageerror',e=>errors.push(e.message));
    }
    const board=await share(relay,a,b,peer);
    for(const [client,name] of [[a,'Design'],[b,'Accessibility']]){
      const {id}=await client.team('model_save',{config:{kind:'openai',name,model:name,url:'http://127.0.0.1:'+models.address().port+'/v1'}});
      await client.team('permission',{board,model:id,policy:{initiator:'team',reply:'allow'}});
    }
    await waitForRoom(b,board,s=>s.models.length===2);
    const route='/index.html?item='+board;
    await b.team('message',{board,text:'We lost six minutes of samples. Can we show the gap without breaking the chart?',
      anchor:{id:'gap',ids:['line','gap']}});
    await page.goto(a.origin+route);
    await peer.goto(b.origin+route+'#mode=chat');
    await peer.locator('#discussionVersions .ws-preview').first().waitFor();
    assert.equal(await peer.locator('#discussionVersions iframe[sandbox=""]').count(),2);
    await page.locator('.navscreen[data-id="gap"]').click();
    const card=page.locator('.card[data-id="gap"]');
    await card.locator('.run-inline').click();
    const region=card.frameLocator('iframe.live-frame').getByLabel('Region');
    await region.fill('North');
    const before=await camera(page);
    await change(page,'chat');
    const draft='Keep the working value';
    await composer(page).fill(draft);
    for(let i=0;i<2;i++){
      await change(page,'jobs');await change(page,'chat');
      assert.equal(await composer(page).inputValue(),draft);
      await change(page,'canvas');
      assert.deepEqual(await camera(page),before);
      assert.equal(await region.inputValue(),'North');
      await change(page,'chat');
    }
    await composer(page).fill('');
    await page.locator('#discussionVersions .ws-filter button').last().click();
    assert.equal(await page.locator('#discussionVersions .ws-preview:visible').count(),1);
    await page.locator('#discussionVersions .ws-filter button').first().click();
    await page.locator('#discussionVersions button[aria-label="Сравнить варианты"]').click();
    await page.locator('#compareView[open]').waitFor();await page.locator('#closeCompare').click();
    await change(page,'canvas');
    await page.locator('#discussionPin').click();
    await page.keyboard.press('Escape');
    assert.equal(await page.locator('#discussionPin').getAttribute('aria-pressed'),'false');
    await page.locator('#discussionPin').click();
    const frame=await card.locator('.live-frame').boundingBox();
    await page.mouse.click(frame.x+frame.width*.55,frame.y+frame.height*.54);
    const note=page.locator('.live-thread');
    await note.locator('textarea').fill('Keep the gap. It makes the missing data visible.');
    await note.locator('button[type=submit]').click();
    await peer.locator('.at-message').filter({hasText:'Keep the gap.'}).waitFor();
    await page.locator('.board-markers[data-screen="gap"] .ws-point').waitFor();
    await page.locator('#navtoggle').click();await page.locator('#fit').click();
    await shot(page,'canvas');
    await shot(peer,'discussion');
    await change(peer,'canvas');
    await peer.locator('.ws-point').click();
    await peer.locator('.live-thread').getByText(/Keep the gap/).waitFor();
    assert.equal(await peer.locator('#teamPanel').isVisible(),false);
    await change(peer,'chat');await change(page,'chat');
    await peer.bringToFront();
    const pinned=peer.locator('.at-message').filter({hasText:'Keep the gap.'});
    await pinned.getByRole('button',{name:'Ask assistant',exact:true}).click();
    const modal=peer.locator('.at-ask');
    await modal.locator('textarea').fill('Compare both versions. Which one best communicates an outage?');
    await modal.locator('select').nth(1).selectOption('both');
    const include=modal.getByRole('checkbox',{name:'Include both versions'});
    assert.equal(await include.isChecked(),false);
    await modal.getByRole('button',{name:'Review request'}).click();
    const context=modal.locator('pre').first();
    await modal.getByRole('button',{name:'Send request'}).waitFor();
    await modal.getByText('Full context',{exact:true}).click();
    await context.filter({hasText:'"screens"'}).waitFor();
    assert.deepEqual(JSON.parse(await context.textContent()).screens.map(s=>s.id),['gap']);
    await include.check();
    await modal.getByRole('button',{name:'Review request'}).click();
    await modal.getByRole('button',{name:'Send request'}).waitFor();
    await modal.getByText('Full context',{exact:true}).click();
    await context.filter({hasText:'"screens"'}).waitFor();
    assert.deepEqual(JSON.parse(await context.textContent()).screens.map(s=>s.id).sort(),['gap','line']);
    assert.equal(calls.length,0);
    await modal.getByRole('button',{name:'Send request'}).click();
    const request=peer.locator('.at-message[data-kind=ask] .at-link');
    await peer.locator('.at-message[data-kind=answer]').first().waitFor();
    await request.first().click();
    await peer.locator('body[data-mode=jobs]').waitFor();
    await peer.locator('#atlasTasks').getByText(/Connecting the endpoints/).waitFor();
    await shot(peer,'two-opinions');
    await change(peer,'chat');
    const joint=peer.locator('.at-feed').getByRole('button',{name:'Request a joint answer'});
    await joint.waitFor();await shot(peer,'opinions');
    assert.equal(calls.length,2);
    assert.ok(calls.every(c=>c.prompt.includes('Missing data')&&c.prompt.includes('Continuous line')));
    await joint.click();
    assert.equal(await modal.locator('.at-picks input:checked').count(),2);
    assert.equal(await modal.locator('select').nth(1).inputValue(),'consensus');
    await modal.getByRole('button',{name:'Review request'}).click();
    await modal.getByRole('button',{name:'Send request'}).click();
    await page.locator('.at-message[data-kind=consensus]').waitFor();
    assert.equal(calls.length,7);
    await peer.locator('.at-message[data-kind=consensus]').waitFor();
    await request.last().click();
    await peer.locator('#atlasTasks').getByText(/Mark the six-minute gap/).waitFor();
    await shot(peer,'joint');
    await change(peer,'chat');await shot(peer,'joint-chat');
    await choice(page,'gap').click();
    await choice(peer,'gap').getByText(/vote/i).waitFor();
    await choice(peer,'line').click();
    await page.locator('.ws-vote:visible').getByText('Голоса разделились').waitFor();
    await choice(peer,'gap').click();
    await page.locator('.ws-vote:visible').getByText('Вариант утверждён').waitFor();
    await choice(page,'gap').click();
    await choice(peer,'gap').getByText(/withdraw/i).waitFor();
    await peer.waitForFunction(()=>!document.querySelector('.ws-vote .ws-approved'));
    await choice(page,'gap').click();await peer.locator('.ws-vote .ws-approved').waitFor();
    await peer.getByRole('button',{name:'Back to main chat'}).click();
    await peer.locator('.at-message').filter({hasText:'Keep the gap.'}).getByRole('button',{name:'Discuss',exact:true}).click();
    await composer(peer).fill('Can we also show the duration?');
    await composer(peer).press('Enter');
    await page.locator('.at-message').filter({hasText:'Can we also show the duration?'}).waitFor();
    await shot(peer,'decision');
    await peer.getByRole('button',{name:'Back to main chat'}).click();
    await peer.locator('.at-message[data-kind=consensus]').waitFor();
    await peer.locator('#libraryHome').click();
    await peer.locator('#hub-home h1').waitFor();
    await peer.setViewportSize({width:1376,height:934});
    await peer.locator('#hub-catalog .libcard').filter({hasText:'Pulse'}).first().waitFor();
    await peer.locator('#hub-recent .hub-screen').first().waitFor();
    const group=peer.locator('#hub-summary .hub-line').filter({hasText:'Compare both versions'});
    await group.filter({hasText:'Joint answer'}).waitFor();
    assert.equal(await group.count(),2);
    for(const theme of ['light','dark']){
      await peer.locator('.libappearance select').selectOption(theme);
      await peer.locator('html[data-atlas-color='+theme+']:not(.atlas-theme-change)').waitFor();
      await shot(peer,'home-'+theme);
    }
    await group.filter({hasText:'Joint answer'}).click();
    await peer.locator('#atlasTasks').getByText(/Mark the six-minute gap/).waitFor();
    await peer.locator('#atlasTasks').getByText('B approved',{exact:true}).first().waitFor();
    await page.setViewportSize({width:390,height:764});await fits(page);
    await page.locator('.ws-small-right:visible').click();
    await choice(page,'gap').waitFor();await fits(page);await shot(page,'phone-vote');
    await page.keyboard.press('Escape');
    await composer(page).fill('Unsent text');await composer(page).press('1');
    assert.equal(await composer(page).inputValue(),'Unsent text1');
    await page.locator('#mode-chat').focus();await page.keyboard.press('2');
    await page.locator('body[data-mode=canvas]').waitFor();
    await fits(page);await shot(page,'phone-canvas');
    await page.getByLabel('Меню рабочего пространства',{exact:true}).click();
    await page.getByRole('navigation',{name:'Рабочее пространство'}).getByRole('button',{name:'Проекты',exact:true}).click();
    await page.locator('#hub-home').waitFor();
    const recent=await page.evaluate(()=>JSON.parse(localStorage.getItem('atlas-recent-screens'))[0]);
    assert.equal(recent.board,board);assert.equal(recent.screen,'gap');
    assert.deepEqual(errors,[]);
    console.log('PASS workspace: live frame, camera, draft, pins, two users, votes, withdrawal, mobile and keyboard');
  }catch(e){
    console.error(errors);
    if(page)await shot(page,'failed');if(peer)await shot(peer,'peer-failed');
    throw e;
  }finally{
    await browser?.close();models.close();
    await Promise.all([a?.stop(),b?.stop(),relay?.stop()]);
    await fs.rm(temp,{recursive:true,force:true});
  }
})().catch(err=>{console.error(err);process.exitCode=1;});
