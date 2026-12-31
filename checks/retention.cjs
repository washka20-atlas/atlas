// A visible canvas must keep live input, but hidden previews and closed dialogs must not pile up.
const assert=require('node:assert/strict');
const fs=require('node:fs/promises');
const os=require('node:os');
const path=require('node:path');
const {client,configuredLibrary}=require('./clients.cjs');
const pw=require('./browser.cjs');
const engine=process.env.ATLAS_ENGINE||'chromium';

function board(){
  const files={},screens=[];
  for(let n=0;n<36;n++){
    const id='s'+String(n+1).padStart(2,'0'),file=id+'.html';
    const title='Проверить адрес доставки · '+id;
    screens.push({id,title,file,width:840,height:680});
    files[file]='<meta charset="utf-8"><h1>'+title+'</h1><label>Адрес<input></label>'+
      '<ol>'+Array.from({length:50},(_,i)=>'<li>Отправление '+i+' <button>Далее</button></li>').join('')+'</ol>';
  }
  return {id:'retention',title:'Проверка оформления заказа с несколькими способами доставки и оплаты',count:screens.length,
    kind:'board',time:Date.now(),package:{schema:1,key:'retention',name:'Доставка',files,screens}};
}

const button=(root,name)=>root.getByRole('button',{name,exact:true});
async function verifyDropdowns(page){
  const broken=await page.evaluate(()=>[...document.querySelectorAll('select:not([multiple],[size])')].filter(s=>{
    if(!s.getClientRects().length||s.closest('.libappearance,.ws-theme'))return false;
    const target=s.closest('.ap-selected')||s;
    const css=getComputedStyle(target);
    return css.backgroundImage==='none'||css.backgroundRepeat!=='no-repeat'||
      css.backgroundSize!=='16px 16px'||parseFloat(css.paddingRight)<36||
      !css.backgroundPosition.includes('12px')||css.appearance!=='none';
  }).map(s=>s.getAttribute('aria-label')||s.id));
  assert.deepEqual(broken,[]);
}
async function visit(page,mode){
  await page.locator('#mode-'+mode).click();
  if(!await page.locator('body[data-mode="'+mode+'"]').count()){
    const trace=await page.evaluate(()=>({active:document.body.dataset.mode,entries:history.length,notice:document.getElementById('toast').textContent}));
    assert.fail('Navigation failed to '+mode+': '+JSON.stringify(trace));
  }
}
async function shot(page,name){
  if(process.env.ATLAS_SHOTS)await page.screenshot({path:path.join(process.env.ATLAS_SHOTS,engine+'-'+name+'.png'),animations:'disabled'});
}
async function sample(page){
  return page.evaluate(()=>({
    width:innerWidth,documents:document.querySelectorAll('iframe').length,
    live:document.querySelectorAll('iframe.live-frame').length,
    preview:document.querySelectorAll('#discussionVersions iframe').length,
    canvas:document.querySelectorAll('#world .card iframe:not(.live-frame)').length,
    thumbnails:document.querySelectorAll('#world .miniature').length,
    modal:document.querySelectorAll('dialog[open]').length,
    forms:document.querySelectorAll('#atlasPreferences form>*').length,
    dom:document.getElementsByTagName('*').length,
    overflow:document.documentElement.scrollWidth>innerWidth+1,
    privateEntry:JSON.stringify(history.state||{}).includes('Рабочий адрес'),
  }));
}
async function run(){
  const temp=await fs.realpath(await fs.mkdtemp(path.join(process.env.ATLAS_CHECK_DIR||os.tmpdir(),'atlas-retention-')));
  let site,browser;
  const errors=[];
  try{
    site=await client(temp);
    await configuredLibrary(site.origin);
    await site.team('profile',{name:'Никита',language:'ru'});
    const item=board();
    await site.api('items?id='+item.id,{rev:0,value:item});
    browser=await pw[engine].launch({headless:true,executablePath:process.env.ATLAS_EXECUTABLE||undefined});
    const page=await browser.newPage({locale:'ru-RU',viewport:{width:1280,height:720},colorScheme:'light',reducedMotion:'reduce'});
    page.setDefaultTimeout(10000);page.on('pageerror',e=>errors.push(e.message));
    await page.goto(site.origin+'/index.html?item='+item.id);
    const card=page.locator('.card[data-id="s01"]');
    await page.waitForFunction(()=>document.querySelectorAll('#world .card').length===36);
    await page.waitForFunction(()=>document.querySelectorAll('#world .viewport iframe,#world .miniature').length===36);
    const overview=await sample(page);
    console.log('Visible overview',overview);
    const raster=page.locator('#world canvas.miniature');
    if(await raster.count()){
      await raster.first().evaluate(el=>el.dataset.sample='kept');
      await visit(page,'chat');
      assert.equal((await sample(page)).thumbnails,0);
      await visit(page,'canvas');
      await page.locator('#world canvas.miniature[data-sample="kept"]').waitFor();
    }
    await page.locator('.navscreen[data-id="s01"]').click();
    await card.locator('.run-inline').click();
    const address=card.frameLocator('iframe.live-frame').getByLabel('Адрес');
    await address.fill('Рабочий адрес');
    const viewport=()=>address.evaluate(n=>n.ownerDocument.documentElement.clientWidth);
    const logicalWidth=await viewport();
    await page.locator('#fit').click();
    await page.locator('#world.low').waitFor({state:'attached'});
    const frame=card.locator('iframe.live-frame');
    const before=await frame.boundingBox();
    assert.equal(await viewport(),logicalWidth);
    await page.locator('#stage').evaluate(async n=>{
      n.dispatchEvent(new WheelEvent('wheel',{deltaX:20,deltaY:10,bubbles:true,cancelable:true}));
      await new Promise(resolve=>requestAnimationFrame(resolve));
    });
    const after=await frame.boundingBox();
    assert.ok(Math.abs(after.x-before.x+20)<1&&Math.abs(after.y-before.y+10)<1,JSON.stringify({before,after}));
    await page.locator('.navscreen[data-id="s01"]').click();
    await page.locator('#world:not(.low)').waitFor({state:'attached'});
    assert.equal(await viewport(),logicalWidth);
    await card.locator('.expand').click();
    await page.locator('.presented iframe.live-frame').waitFor();
    assert.equal(await address.inputValue(),'Рабочий адрес');
    await page.locator('#exit').click();
    await page.locator('body:not(.presenting)').waitFor();
    await page.evaluate(()=>{
      Object.defineProperty(document,'hidden',{configurable:true,value:true});
      document.dispatchEvent(new Event('visibilitychange'));
    });
    await page.locator('#world.asleep').waitFor({state:'attached'});
    const background=await sample(page);
    assert.equal(background.canvas+background.thumbnails,0);
    assert.equal(background.live,1);
    await page.evaluate(()=>{delete document.hidden;document.dispatchEvent(new Event('visibilitychange'));});
    await page.locator('#world:not(.asleep)').waitFor({state:'attached'});
    assert.equal(await address.inputValue(),'Рабочий адрес');
    await page.waitForFunction(()=>document.querySelector('#world .card:not(.running) iframe'));
    const dialog=page.locator('#atlasPreferences');
    const samples=[];
    for(const width of [1440,1280,1180,980,700,560]){
      await page.setViewportSize({width,height:720});
      for(let repeat=0;repeat<3;repeat++){
        await visit(page,'chat');
        const chat=await sample(page);
        assert.equal(chat.canvas,0);assert.equal(chat.thumbnails,0);
        assert.equal(chat.live,1);assert.equal(chat.overflow,false);
        const versions=page.locator('#discussionVersions');
        if(width<=1190){
          assert.equal(chat.preview,0);
          await button(page,'Показать версии').click();
          await versions.locator('.ws-preview').first().waitFor();
          await page.keyboard.press('Escape');
          assert.equal((await sample(page)).preview,0);
        }else assert.ok(chat.preview>0&&chat.preview<=2);
        if(!repeat){
          await page.locator('.at-composer textarea').fill('Рабочий адрес · только черновик');
          await shot(page,'chat-'+width);
        }
        await visit(page,'jobs');
        await page.locator('.aq-details').getByText('Заданий пока нет').waitFor();
        const jobs=await sample(page);
        assert.equal(jobs.documents,1);assert.equal(jobs.live,1);
        assert.equal(jobs.overflow,false);assert.equal(jobs.privateEntry,false);
        await button(page,'Настройки').click();
        await dialog.getByRole('searchbox').waitFor();
        await dialog.locator('.ap-tile').first().waitFor();
        if(!repeat){
          await verifyDropdowns(page);
          await shot(page,'settings-'+width);
        }
        await button(dialog,'Закрыть').click();
        await dialog.waitFor({state:'hidden'});
        await page.waitForFunction(()=>!document.querySelector('#atlasPreferences form>*'));
        await visit(page,'canvas');
        assert.equal(await address.inputValue(),'Рабочий адрес');
        const status=await sample(page);
        assert.equal(status.live,1);assert.equal(status.preview,0);assert.equal(status.forms,0);
        assert.equal(status.modal,0);assert.equal(status.overflow,false);
        if(repeat===2)samples.push({chat,jobs,canvas:status});
      }
    }
    assert.ok(Math.max(...samples.map(s=>s.jobs.dom))-Math.min(...samples.map(s=>s.jobs.dom))<32,JSON.stringify(samples));
    assert.deepEqual(errors,[]);
    if(process.env.ATLAS_SHOTS)await fs.writeFile(path.join(process.env.ATLAS_SHOTS,engine+'-retention.json'),JSON.stringify(samples));
    console.log('PASS',engine,'36 screens, 18 cycles, six widths. DOM at rest',samples.map(s=>s.jobs.dom).join(', '));
  }finally{
    await browser?.close();
    await site?.stop();
    await fs.rm(temp,{recursive:true,force:true});
  }
}
run().catch(e=>{console.error(e);process.exitCode=1;});
