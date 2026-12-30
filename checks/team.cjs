const assert=require('node:assert/strict');
const fs=require('node:fs/promises');
const http=require('node:http');
const {once}=require('node:events');
const {randomUUID}=require('node:crypto');
const path=require('node:path');
const os=require('node:os');
const {client,services}=require('./clients.cjs');
const pw=require(process.env.ATLAS_PLAYWRIGHT||'playwright');
const engine=process.env.ATLAS_ENGINE||'chromium';
const {waitForRoom}=require('./journey.cjs');

function screen(title,choice) {
  return `<!doctype html><meta charset="utf-8"><title>${title}</title><style>
    *{box-sizing:border-box}body{font:18px/1.5 system-ui;color:#12213a;background:#fff;margin:0}
    header{display:flex;padding:22px 35px;gap:26px;border-bottom:1px solid #dfe6f2;font-size:16px;align-items:center}
    strong{color:#1854d7;font-size:21px}section{display:flex;gap:44px;margin:17px 37px}
    article{width:53%}aside{width:42%;align-self:center;background:#f2f6fe;padding:27px;border-radius:16px}
    h1{font-size:30px;line-height:1.15;letter-spacing:-.7px}small{color:#526783}
    button{display:block;color:white;background:#225ce2;padding:12px 19px;font:550 16px system-ui;border:none;border-radius:8px;margin-top:24px}
    label{display:block;border:1px solid #d1d8e6;border-radius:9px;padding:12px;margin:12px 0}
    .new{border-color:#5389ed;background:#f2f7ff}</style>
    <header><strong>Northwind</strong> Workspace setup</header>
    <section><article><h1>${title}</h1><p>Confirm your office address.</p>
    <label class="new"><input type="radio" name="address" checked> 42 Hudson Street</label>
    ${choice?'<label><input type="radio" name="address"> 42A Hudson Street</label>':'<small>The directory lists a different address.</small>'}
    <button id="submit">Continue</button></article><aside><b>Customer preview</b><p>Northwind Studio</p>
    <small>Billing address</small><br>42 Hudson Street<br>New York, NY</aside></section>`;
}
async function seed(owner) {
  const id=randomUUID(),title='Northwind · Workspace setup';
  const screens=[['start','Workspace'],['company','Organization'],['address','Office address'],['alternate','Confirm address']].map(([id,title],i)=>
    ({id,title,file:id+'.html',width:818,height:500,flow:i>1?'Data review':'Onboarding',...(i===3?{variantOf:'address'}:{})}));
  const files=Object.fromEntries(screens.map(s=>[s.file,screen(s.title,s.id==='alternate')]));
  await owner.api('items?id='+id,{rev:0,value:{id,title,package:{name:title,schema:1,key:id,screens,files},time:Date.now(),count:4,kind:'board'}});
  return id;
}
const button=(p,name)=>p.getByRole('button',{name,exact:true});
async function shot(page,id) {
  if(process.env.ATLAS_SHOTS) {
    await page.evaluate(()=>document.fonts.ready);
    await page.screenshot({path:path.join(process.env.ATLAS_SHOTS,engine+'-'+id+'.png'),animations:'disabled'});
  }
}

async function checkDiscussion(page,peer,composer,a,board){
  const filters=page.getByRole('group',{name:'Фильтр сообщений'});
  const feed=page.getByLabel('История обсуждения');
  const post=feed.getByRole('article').filter({hasText:'Compare the two options.'});
  const actions=button(post,'Обсудить');
  const request=feed.getByRole('article').filter({hasText:'How should we handle a mismatched address?'});
  assert.equal(await button(request,'Открыть задачу').count(),1);
  await request.getByText('Готово',{exact:true}).waitFor();
  await request.getByText('Confirm address',{exact:true}).waitFor();
  for(let n=0;n<2;n++){
    await button(filters,'Люди').click();
    assert.equal(await request.count(),0);
    await post.waitFor();
    await button(filters,'Помощники').click();
    assert.equal(await post.count(),0);
    await request.waitFor();
    assert.equal(await feed.getByText('ИИ',{exact:true}).count(),2);
    await button(filters,'Все').click();
    assert.equal(await composer.inputValue(),'Unsent draft');
  }
  await post.hover();
  const opacity=()=>actions.evaluate(b=>getComputedStyle(b.parentElement).opacity);
  assert.equal(await opacity(),'1');
  await composer.hover();
  if(await page.evaluate(()=>matchMedia('(hover:hover) and (pointer:fine)').matches))assert.equal(await opacity(),'0');
  await actions.focus();
  assert.equal(await opacity(),'1');
  await actions.press('Enter');
  await button(page,'К общему чату').waitFor();
  assert.equal(await composer.inputValue(),'');
  await composer.fill('Draft in a separate thread');
  await button(page,'К общему чату').click();
  assert.equal(await composer.inputValue(),'Unsent draft');
  await shot(peer,'chat-light');
  await button(filters,'Помощники').click();
  await peer.getByLabel('Сообщение команде').fill('New message while filtered');
  await peer.getByLabel('Сообщение команде').press('Enter');
  await peer.getByText('New message while filtered',{exact:true}).waitFor();
  const recent=s=>s.feed.find(m=>m.text==='New message while filtered');
  const latest=recent(await waitForRoom(a,board,recent));
  assert.equal(await post.count(),0);
  await page.evaluate(id=>window.atlasCollab.reveal(id),latest.id);
  assert.equal(await button(filters,'Все').getAttribute('aria-pressed'),'true');
  await feed.locator('.at-found').getByText('New message while filtered',{exact:true}).waitFor();
  await actions.focus();
  await peer.getByLabel('Сообщение команде').fill('Review again');
  await peer.getByLabel('Сообщение команде').press('Enter');
  await feed.getByText('Review again',{exact:true}).waitFor();
  assert.ok(await actions.evaluate(n=>document.activeElement===n));
  await actions.click();
  assert.equal(await composer.inputValue(),'Draft in a separate thread');
  await button(page,'К общему чату').click();
}

async function checkTouchChat(browser,opts,a,board,errors){
  const phone=await browser.newPage({...opts,hasTouch:true,viewport:{width:390,height:844}});
  phone.on('pageerror',err=>errors.push(err.message));
  try{
    await phone.goto(a.origin+'/index.html?item='+board+'#panel=chat');
    const feed=phone.getByLabel('История обсуждения');
    await feed.getByText('1 ответ из 2').waitFor();
    const retry=button(feed,'Повторить запрос');
    await retry.scrollIntoViewIfNeeded();
    await shot(phone,'chat-touch');
    await phone.setViewportSize({width:320,height:680});
    const filters=phone.getByRole('group',{name:'Фильтр сообщений'});
    await button(filters,'Люди').tap();
    const post=feed.getByRole('article').filter({hasText:'New message while filtered'});
    await button(post,'Обсудить').tap();
    await button(phone,'К общему чату').tap();
    assert.equal(await button(filters,'Люди').getAttribute('aria-pressed'),'true');
    await button(post,'Спросить ИИ').tap();
    assert.equal(await phone.getByLabel('Вопрос или задание').inputValue(),'New message while filtered');
    await phone.keyboard.press('Escape');
    await button(filters,'Помощники').tap();
    await retry.waitFor();
    assert.ok(await phone.locator('#teamPanel').evaluate(n=>[n,...n.querySelectorAll('.at-feed,.at-composer')].every(e=>e.scrollWidth<=e.clientWidth+1)));
  }finally{await phone.close();}
}

async function checkAssistantFailure({page,peer,a,board,calls,model,browser,opts,errors}){
  await a.team('permission',{board,model,policy:{initiator:'team',reply:'allow'}});
  const {models}=await a.team('state',{board});
  const question='Which address should be selected by default?';
  await page.evaluate(()=>window.atlasLanguage.set('ru'));
  await page.locator('#mode-chat').click();
  const feed=page.getByLabel('История обсуждения');
  const before=calls.length;
  await a.team('ask',{board,models:models.map(m=>m.id),mode:'both',text:question,anchor:{id:'alternate'}});
  const request=feed.getByRole('article').filter({hasText:question});
  await request.getByText('1 ответ из 2').waitFor();
  const problem=feed.getByRole('article').filter({hasText:'Сервис не принял ключ API.'});
  await problem.getByText('Ответ другого помощника сохранён.').waitFor();
  const other=peer.getByLabel('История обсуждения').getByRole('article').filter({hasText:'Сервис не принял ключ API.'});
  await other.waitFor();
  assert.equal(await button(other,'Повторить запрос').count(),0);
  assert.equal(await button(other,'Настроить помощника').count(),0);
  await shot(page,'chat-failure');
  await checkTouchChat(browser,opts,a,board,errors);
  await button(problem,'Настроить помощника').click();
  const name=page.getByLabel('Имя в обсуждениях');
  assert.equal(await name.inputValue(),'Design');
  await page.keyboard.press('Escape');
  await name.waitFor({state:'hidden'});
  await button(problem,'Повторить запрос').click();
  const modal=page.getByRole('dialog',{name:'Спросить ИИ'});
  assert.equal(await modal.getByLabel('Вопрос или задание').inputValue(),question);
  assert.equal(await modal.getByLabel('Формат').inputValue(),'single');
  assert.equal(await modal.locator('.at-picks input:checked').count(),1);
  await button(modal,'Проверить запрос').click();
  await button(modal,'Отправить запрос').waitFor();
  assert.equal(calls.length,before+2);
  await page.keyboard.press('Escape');
  assert.equal(calls.length,before+2);
  await button(problem,'Повторить запрос').click();
  await button(modal,'Проверить запрос').click();
  await button(modal,'Отправить запрос').click();
  await waitForRoom(a,board,s=>s.jobs.some(j=>j.title===question&&j.model===model&&j.state==='completed'));
  assert.deepEqual(calls.slice(before+2),['Design']);
  await page.locator('#mode-chat').click();
  const preserved=feed.getByText('Keep the original address until the user confirms.',{exact:true});
  assert.equal(await preserved.count(),2);
  assert.equal(await request.count(),2);
  assert.equal(await page.getByLabel('Сообщение команде').inputValue(),'My original draft');
  await page.locator('#mode-canvas').click();
  await page.evaluate(()=>window.atlasLanguage.set('en'));
}

(async()=>{
  const temp=await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(),'atlas-chat-')));
  let relay,a,b,browser,page,peer;
  const calls=[];
  let rejectNext=false;
  const models=http.createServer(async(req,res)=>{
    if(req.method==='GET'){
      res.writeHead(200,{'Content-Type':'application/json'});res.end(JSON.stringify({data:[{id:'Design'}]}));return;
    }
    let body='';
    for await(const chunk of req)body+=chunk;
    const q=JSON.parse(body),prompt=q.messages[0].content;
    calls.push(q.model);
    if(q.model==='Design'&&rejectNext){
      rejectNext=false;
      res.writeHead(401);res.end();return;
    }
    let response=q.model==='Design'?'Present both addresses and highlight what changed.':'Keep the original address until the user confirms.';
    if(prompt.includes('ATLAS_DRAFT'))response='Show both addresses. Keep the entered value selected until the user confirms the change.';
    if(prompt.includes('ATLAS_REVIEW'))response='APPROVE';
    if(prompt.includes('ATLAS_PROPOSE_HTML'))response=screen('Choose your address',true);
    res.writeHead(200,{'Content-Type':'application/json'});
    res.end(JSON.stringify({choices:[{message:{content:response}}]}));
  });
  const errors=[];
  try {
    models.listen(0,'127.0.0.1');await once(models,'listening');
    relay=await services(temp);await relay.start();
    a=await client(path.join(temp,'left'));b=await client(path.join(temp,'right'));
    const source=await seed(a),pair=JSON.parse(relay.pair());
    await a.team('profile',{name:'Alex'});await b.team('profile',{name:'Morgan'});
    await a.team('pair',pair);
    const {board,link}=await a.team('share',{board:source,role:'editor',server:pair.url});
    const pending=await b.team('join',{link});
    browser=await pw[engine].launch({headless:true,executablePath:process.env.ATLAS_EXECUTABLE||undefined});
    const opts={locale:'ru-RU',viewport:{width:1512,height:936},colorScheme:'dark',reducedMotion:'reduce'};
    page=await browser.newPage(opts);peer=await browser.newPage({...opts,colorScheme:'light'});
    for(const p of [page,peer]){
      p.setDefaultTimeout(10500);
      p.on('pageerror',e=>errors.push(e.message));
    }
    await page.goto(a.origin+'/library.html');
    await page.locator('#hub-home').waitFor();
    const {room}=await waitForRoom(a,board,s=>s.room.pending);
    await a.team('accept',{board,device:room.pending,words:pending.words});
    await peer.goto(b.origin+'/library.html');
    await peer.locator('#hub-catalog .libentry').filter({hasText:'Northwind'}).first().waitFor();
    for(const [client,name] of [[a,'Design'],[b,'Review']]){
      const {id}=await client.team('model_save',{config:{kind:'openai',name,model:name,url:'http://127.0.0.1:'+models.address().port+'/v1'}});
      await client.team('permission',{board,model:id,policy:{initiator:'team',reply:'allow',variant:'allow',attachments:true,neighbors:true}});
    }
    const route='/index.html?item='+board;
    await page.goto(a.origin+route);await peer.goto(b.origin+route);
    for(const p of [page,peer]){
      await p.locator('#teamToggle').click();
      await p.locator('#teamPanel').waitFor();
      await p.locator('#teamServer').waitFor();
    }
    const composer=page.getByLabel('Сообщение команде');
    await page.locator('.navscreen[data-id="alternate"]').click();
    await composer.fill('Which version should we keep?');await composer.press('Enter');
    await peer.getByText('Which version should we keep?',{exact:true}).waitFor();
    await peer.getByLabel('Сообщение команде').fill('Compare the two options.');
    await peer.getByLabel('Сообщение команде').press('Enter');
    await page.getByText('Compare the two options.',{exact:true}).waitFor();
    await composer.fill('Unsent draft');
    await page.locator('#at-element').click();
    const chooseSubmit=page.locator('.at-tree button').filter({hasText:'Continue'}).last();
    await chooseSubmit.focus();
    await chooseSubmit.press('Enter');
    await page.locator('.at-properties').waitFor();
    assert.ok(await chooseSubmit.evaluate(n=>document.activeElement===n));
    const deepLink=await page.evaluate(()=>window.atlasCollab.frameLink('alternate'));
    const element=new URLSearchParams(new URL(deepLink).hash.slice(1)).get('element');
    assert.ok(element);
    const linked=await browser.newPage({...opts,colorScheme:'light'});
    await linked.goto(b.origin+'/index.html?library#target='+encodeURIComponent(deepLink));
    await linked.waitForFunction(selector=>window.atlasCanvas?.selection()?.element?.selector===selector,element,{timeout:10000});
    await linked.close();
    await page.bringToFront();
    await shot(page,'properties');
    await page.evaluate(()=>window.atlasLanguage.set('en'));
    await page.locator('html[lang=en] #at-element').waitFor();
    await shot(page,'properties-en');
    await page.evaluate(()=>window.atlasLanguage.set('ru'));
    await page.locator('#at-chat').click();
    assert.equal(await composer.inputValue(),'Unsent draft');
    const beforeTheme=()=>page.evaluate(()=>[getComputedStyle(document.getElementById('world')).transform,window.atlasCanvas.selection().id]);
    const old=await beforeTheme();
    for(const mode of ['light','dark','system']){
      await page.locator('select[data-atlas-appearance]').first().selectOption(mode,{force:true});
      const tone=mode==='light'?'light':'dark';
      await page.locator('html[data-atlas-color='+tone+']:not(.atlas-theme-change)').waitFor();
      assert.equal(await composer.inputValue(),'Unsent draft');
      assert.deepEqual(await beforeTheme(),old);
      assert.ok(await page.locator('link[rel=icon]').evaluate((n,c)=>n.href.endsWith('atlas-'+c+'.png'),tone));
    }
    assert.equal(await peer.locator('html').getAttribute('data-atlas-color'),'light');
    assert.equal(calls.length,0);
    await page.locator('.at-composer .at-line').filter({hasText:'Спросить ИИ'}).click();
    const modal=page.locator('.at-ask');
    await modal.getByLabel('Формат').selectOption('consensus');
    await modal.getByLabel('Вопрос или задание').fill('How should we handle a mismatched address?');
    await modal.locator('.at-extras summary').click();
    await modal.locator('.at-extras input[type=checkbox]').check();
    await modal.locator('input[type=file]').setInputFiles({name:'review.md',mimeType:'text/markdown',buffer:Buffer.from('Check both options.')});
    await button(modal,'Проверить запрос').click();
    await button(modal,'Отправить запрос').waitFor();
    await modal.locator('.at-brief').getByText('review.md').waitFor();
    await modal.getByText('Полный контекст',{exact:true}).click();
    await modal.locator('pre').filter({hasText:'"screens"'}).waitFor();
    const context=JSON.parse(await modal.locator('.at-source pre').textContent());
    assert.equal(context.attachment.text,'Check both options.');
    assert.ok(context.neighbors.length>0);
    await shot(page,'preview');
    assert.equal(calls.length,0);
    await button(modal,'Отправить запрос').click();
    await peer.getByText('Обе модели согласны').waitFor();
    await page.locator('#at-chat').click();
    await page.getByText('Обе модели согласны').waitFor();
    assert.equal(calls.length,5);
    await checkDiscussion(page,peer,composer,a,board);
    await button(page,'Показать два мнения').click();
    const opinions=page.getByRole('dialog',{name:'Два мнения'});
    await opinions.getByText('Present both addresses and highlight what changed.',{exact:true}).waitFor();
    await opinions.getByText('Keep the original address until the user confirms.',{exact:true}).waitFor();
    await page.keyboard.press('Escape');
    await composer.fill('@Review Double-check this.');
    const area=page.locator('.at-composer');
    await button(area,'Сделать вариант').waitFor();
    await button(area,'Ещё').click();
    await modal.waitFor();
    assert.equal(await modal.getByLabel('Вопрос или задание').inputValue(),'Double-check this.');
    assert.match(await modal.locator('.at-picks label:has(input:checked)').innerText(),/Review/);
    await page.keyboard.press('Escape');
    assert.equal(calls.length,5);
    assert.equal(await composer.inputValue(),'@Review Double-check this.');
    await composer.fill('');
    await page.locator('#fit').click();
    await page.locator('#navtoggle').click();
    await page.locator('#fit').click();
    await page.evaluate(()=>window.atlasLanguage.set('en'));
    await page.locator('html[lang=en]').waitFor();
    await shot(page,'discussion');
    await page.locator('#at-jobs').click();
    await page.locator('.at-feed .at-job').first().waitFor();
    await shot(page,'jobs');
    await page.locator('.at-feed .at-job').first().click();
    await page.locator('.at-log li').first().waitFor();
    await page.keyboard.press('Escape');
    await page.locator('#libraryHome').click();
    await page.locator('#hub-home h1').waitFor();
    await shot(page,'studio');
    await page.setViewportSize({width:390,height:844});
    const isInside=()=>page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth);
    assert.ok(await isInside());
    await page.goto(a.origin+route+'#panel=chat');
    await page.locator('#teamPanel').waitFor();
    await shot(page,'phone');
    assert.ok(await isInside());
    await page.getByRole('button',{name:'Close panel'}).click();
    assert.equal(await page.locator('#teamPanel').isVisible(),false);
    await page.setViewportSize(opts.viewport);
    await page.locator('#teamToggle').click();
    await page.locator('#at-chat').click();
    const localModel=(await a.team('state',{board})).models.find(m=>!m.remote);
    await a.team('permission',{board,model:localModel.id,policy:{reply:'ask'}});
    const enComposer=page.locator('.at-composer textarea');
    await enComposer.fill('My original draft');
    // A counter update between pointerdown and pointerup must preserve the tab's click in WebKit.
    const jobTab=page.locator('#at-jobs');
    await jobTab.hover();await page.mouse.down();
    try{
      await a.team('ask',{board,models:[localModel.id],text:'Specific review',anchor:{id:'alternate'}});
      await jobTab.filter({hasText:'1'}).waitFor();
    }finally{await page.mouse.up();}
    assert.equal(await jobTab.getAttribute('aria-selected'),'true');
    const task=page.locator('.at-feed .at-job').filter({hasText:'Specific review'});
    await task.waitFor();
    await task.click();
    await page.locator('.team-dialog summary').last().click();
    await page.locator('.team-dialog textarea').fill('Keep both addresses in the UI.');
    await page.locator('.team-dialog .at-source button').last().click();
    await page.getByText('Keep both addresses in the UI.',{exact:true}).waitFor();
    await peer.getByText('Keep both addresses in the UI.',{exact:true}).waitFor();
    assert.equal(await enComposer.inputValue(),'My original draft');
    assert.equal(calls.length,5);
    await page.locator('#at-jobs').click();
    await task.click();
    await button(page.locator('.team-dialog'),'Allow once').click();
    await task.filter({hasText:'Done'}).waitFor();
    assert.equal(calls.length,6);
    rejectNext=true;
    await checkAssistantFailure({page,peer,a,board,calls,model:localModel.id,browser,opts,errors});
    await a.team('rules',{board,accept:'both',develop:'both'});
    const openChoice=async p=>{
      await p.evaluate(()=>window.atlasCanvas.compare('address','alternate'));
      const right=p.locator('#comparePanes .choose-primary').last();
      await right.click();
      const confirmation=p.locator('dialog.team-dialog[open]');
      await confirmation.waitFor();
      return confirmation;
    };
    const leftChoice=await openChoice(page);
    await button(leftChoice,'Approve variant').click();
    await leftChoice.waitFor({state:'hidden'});
    assert.equal(await page.locator('#comparePanes .choose-primary').last().isDisabled(),false);
    await peer.locator('#at-chat').click();
    await peer.getByText('Ждём второй голос · Confirm address').waitFor();
    const rightChoice=await openChoice(peer);
    await button(rightChoice,'Утвердить вариант').click();
    await rightChoice.waitFor({state:'hidden'});
    await page.locator('#comparePanes .choose-primary:disabled').last().waitFor();
    await page.waitForFunction(()=>document.querySelectorAll('#comparePanes .choose-primary')[1]?.disabled);
    await page.keyboard.press('Escape');
    await peer.keyboard.press('Escape');
    const project={board_id:board,path:route};
    const v1=await a.api('project',{...project,action:'save',title:'First agreed version'});
    await a.api('project',{...project,action:'save',title:'Second draft'});
    await page.goto(a.origin+'/library.html');
    await page.locator('#hub-home h1').waitFor();
    await page.evaluate(id=>window.atlasCollab.open('project',{id}),board);
    await page.getByRole('link',{name:/First agreed version/}).click();
    await page.locator('#versions[open] .version-row.at-found').waitFor();
    assert.equal(await page.locator('#versions .at-found').getAttribute('data-version-id'),v1.id);
    assert.ok(await page.locator('#versions .at-found').evaluate(n=>n.contains(document.activeElement)));
    await page.keyboard.press('Escape');
    await page.locator('#libraryHome').click();
    const jobId=(await a.team('state',{board})).jobs.find(j=>j.title==='Specific review').id;
    await page.locator('#libquery').fill(jobId.slice(0,12));
    const match=page.locator('#hub-hits').getByRole('button',{name:/Specific review/});
    await match.waitFor();
    assert.match(await match.innerText(),/Northwind/);
    await match.click();
    await page.locator('.team-dialog .at-log').waitFor();
    assert.ok((await page.locator('.team-dialog').innerText()).includes('Keep both addresses in the UI.'));
    await page.keyboard.press('Escape');
    // Capture only the native hook in a background test window. No system alerts.
    await page.evaluate(async()=>{
      window.captured=[];
      Object.defineProperty(window,'webkit',{configurable:true,value:{messageHandlers:{
        atlasNotification:{postMessage:body=>window.captured.push(body)}
      }}});
      Object.defineProperty(document,'hidden',{configurable:true,get:()=>true});
      await window.atlasCollab.dashboard();
      window.captured.length=0;
    });
    const incoming=async text=>{
      const {id}=await b.team('message',{board,text});
      await page.waitForFunction(id=>window.captured.some(e=>e.id===id),id);
      return page.evaluate(id=>window.captured.find(e=>e.id===id),id);
    };
    assert.equal((await incoming('Private message')).preview,undefined);
    await a.team('profile',{hide_notifications:false});
    assert.equal((await incoming('Status update')).preview,'Status update');
    assert.equal((await incoming('atlas://invite#example')).preview,undefined);
    assert.deepEqual(errors,[]);
    console.log('PASS team: two Mac profiles, inspector, draft, filters, two answers and consensus, failed assistant, targeted retry, English, touch');
  }catch(error){
    if(page)await shot(page,'failed');
    if(peer)await shot(peer,'peer-failed');
    console.error(errors);
    throw error;
  }finally{
    await browser?.close();
    await Promise.all([a?.stop(),b?.stop(),relay?.stop()]);
    models.close();
    await fs.rm(temp,{recursive:true,force:true});
  }
})().catch(err=>{console.error(err);process.exitCode=1;});
