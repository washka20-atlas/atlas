const assert=require('node:assert/strict');
const path=require('node:path');
const engine=process.env.ATLAS_ENGINE||'chromium';
const web=require(process.env.ATLAS_PLAYWRIGHT||'playwright')[engine];
async function run(){
  const browser=await web.launch(engine==='webkit'?{}:{executablePath:process.env.ATLAS_EXECUTABLE});
  const page=await browser.newPage({locale:'ru-RU',viewport:{width:1180,height:738}});
  const url=process.argv[2],errors=[],requests=[];
  page.setDefaultTimeout(7500);
  page.on('pageerror',e=>errors.push(e.message));
  page.on('request',req=>{
    if(req.method()==='POST'&&req.url().endsWith('/api/team'))requests.push(req.postDataJSON().action);
  });
  const panel=page.locator('#atlasSetup');
  const step=key=>panel.locator('[data-step="'+key+'"]').click();
  const lesson=key=>panel.locator('[data-lesson="'+key+'"]').click();
  const phase=s=>panel.locator('[data-phase="'+s+'"]').waitFor();
  const shot=async n=>{
    if(process.env.ATLAS_SHOTS)await page.screenshot({path:path.join(process.env.ATLAS_SHOTS,engine+'-'+n+'.png'),animations:'disabled'});
  };
  async function saved(scene,note){
    await page.waitForFunction(async expected=>{
      const current=(await window.atlasHost.api('intro')).value?.lesson;
      return current?.scene===expected.scene&&current.note===expected.note;
    },{scene,note});
  }
  try{
    await page.goto(url);
    const other=await browser.newPage({locale:'ru-RU'});other.setDefaultTimeout(7500);
    await other.goto(url);
    const second=other.locator('#atlasSetup');
    await second.locator('[data-step="next"]').waitFor();
    await step('next');
    await page.waitForFunction(async()=> (await window.atlasHost.api('intro')).value?.page==='connect');
    await second.locator('[data-step="goal:team"]').click();
    await second.locator('[data-step="reload"]').click();
    await second.locator('#intro-name').waitFor();
    assert.equal((await other.evaluate(()=>window.atlasHost.api('intro'))).value.goal,'solo');
    await other.close();
    await panel.locator('#intro-name').fill('Марина');
    let resume;
    const pending=new Promise(resolve=>{resume=resolve;});
    const save=async route=>{
      if(route.request().postDataJSON()?.action==='profile')await pending;
      await route.continue();
    };
    await page.route('**/api/team',save);
    await step('next');
    try{assert.ok(await panel.locator('[data-step="next"]').isDisabled());}
    finally{resume();}
    await panel.getByRole('heading',{name:'Добавить помощника?'}).waitFor();
    await page.unroute('**/api/team',save);
    await step('next');await step('begin');await phase('intro');
    await shot('intro');await page.mouse.move(380,394);
    assert.equal(await panel.locator('.lesson').getAttribute('data-phase'),'intro');
    await lesson('compare');await phase('compare');await lesson('aim');await phase('aim');await shot('target');
    await lesson('place');await phase('mark');await shot('mark');
    const field=panel.locator('#intro-note');
    assert.equal(await field.evaluate(e=>document.activeElement===e),true);
    const note='Оставим название формата.';
    await field.fill(note);await page.keyboard.press('Escape');
    await phase('aim');
    // Both visits use "mark". Confirm the intervening save before testing the second one.
    await saved('aim',note);await lesson('place');
    assert.equal(await field.inputValue(),note);
    await saved('mark',note);await page.reload();
    await phase('mark');assert.equal(await field.inputValue(),note);
    await page.setViewportSize({width:320,height:600});await shot('small');
    for(const locator of [field,panel.locator('[data-lesson="post"]')]){
      const box=await locator.boundingBox();assert.ok(box&&box.x>=0&&box.y>=0&&box.x+box.width<=321&&box.y+box.height<=601);
    }
    await lesson('post');await phase('discussion');await panel.getByText('Оставим название формата.',{exact:true}).waitFor();
    await page.setViewportSize({width:1240,height:820});
    await lesson('ask');await phase('analyze');
    await panel.getByText('Общий ответ · 2 из 2').waitFor();await shot('joint');
    await lesson('choose');await phase('choose');await lesson('select:1');await phase('result');
    await lesson('finish');await panel.getByRole('heading',{name:'Можно начинать.'}).waitFor();
    await step('result');await panel.getByText('Оставим название формата.',{exact:true}).waitFor();await shot('result');
    await step('home');await panel.waitFor({state:'hidden'});
    await page.reload();await page.locator('#libnew').waitFor({state:'attached'});
    const progress=await page.evaluate(()=>window.atlasHost.api('intro'));
    assert.equal(progress.value.done,true);assert.equal(progress.value.result.choice,1);
    assert.equal(progress.value.result.note,'Оставим название формата.');
    await page.locator('[data-setup="result"]').click();
    await panel.getByText('Оставим название формата.',{exact:true}).waitFor();
    await panel.locator('details summary').click();await panel.getByText('GPT',{exact:true}).waitFor();
    await step('repeat');await phase('intro');
    await lesson('compare');await lesson('aim');await lesson('place');
    await field.fill('<img src=x onerror=alert(1)> — '.repeat(11));
    await page.keyboard.press('Meta+Enter');await phase('discussion');
    assert.equal(await panel.locator('.t-thread img').count(),0);
    await page.keyboard.press('Escape');await panel.waitFor({state:'hidden'});
    await page.locator('[data-setup="learn"]').click();await phase('discussion');
    await page.keyboard.press('Escape');await panel.waitFor({state:'hidden'});
    await page.locator('[data-setup="result"]').click();
    await panel.getByText('Оставим название формата.',{exact:true}).waitFor();
    await step('home');
    assert.deepEqual(requests.filter(a=>['ask','model_check','share','internet_start','join','message'].includes(a)),[]);
    assert.deepEqual(errors,[]);
    console.log('PASS isolated lesson, focus, note persistence, narrow viewport, joint response, local selection and saved result');
  }finally{await browser.close()}
}
run().catch(e=>{console.error(e);process.exitCode=1});
