// The fixture is a fresh local Atlas host. Only WKScriptMessageHandler is simulated.
const assert=require('node:assert/strict');
const path=require('node:path');
const release=require('../macOS/ReleaseNotes.json');
const engine=process.env.ATLAS_ENGINE||'chromium';
const pw=require(process.env.ATLAS_PLAYWRIGHT||'playwright')[engine];

function nativeMock(latest){
  if(window!==window.top)return;
  const calls=[];
  const state={
    version:'0.4.3',build:9,automatic:true,checking:false,installing:false,available:true,
    latest,lastChecked:Date.now(),error:'',previousVersion:'',
    betaEnabled:false,beta:false,betaError:false
  };
  function emit(patch={}){
    Object.assign(state,patch);
    const notes=document.documentElement.lang==='en'
      ?'The canvas remembers zoom and position.\n\nReview tasks from both Macs.'
      :'Холст запоминает масштаб и положение.\n\nОбсуждения и задачи доступны на обоих Mac.';
    window.dispatchEvent(new CustomEvent('atlas-update',{detail:{...state,notes:state.notes??notes}}));
  }
  function postMessage(action){
    calls.push(action);
    switch(action){
      case 'state':emit();break;
      case 'check':emit({error:'',checking:true,available:false,latest:'',notes:'',beta:false,betaError:false});break;
      case 'install':emit({installing:true});break;
      case 'enable':case 'disable':emit({automatic:action==='enable'});break;
      case 'betaOn':case 'betaOff':
        emit({betaEnabled:action==='betaOn',checking:state.automatic,error:'',betaError:false,
          ...(action==='betaOff'&&state.beta?{beta:false,available:false,latest:'',notes:undefined}:{})});
        break;
      case 'plugins':case 'release':break;
      case 'seen':emit({previousVersion:''});break;
      default:throw Error('Unexpected native action');
    }
  }
  window.updaterFixture={emit,calls};
  Object.defineProperty(window,'webkit',{value:{messageHandlers:{atlasUpdates:{postMessage}}}});
}
async function run(){
  const url=process.argv[2],origin=new URL(url).origin;
  await require('./clients.cjs').configuredLibrary(origin);
  const browser=await pw.launch({executablePath:process.env.ATLAS_EXECUTABLE||undefined});
  const options={locale:'ru-RU',viewport:{width:1366,height:840},colorScheme:'light'};
  const errors=[],external=[];
  const button=(root,name)=>root.getByRole('button',{name,exact:true});
  try{
    const plain=await browser.newPage(options);
    plain.setDefaultTimeout(7500);
    plain.on('pageerror',e=>errors.push(e.message));
    await plain.goto(url);
    await button(plain.locator('#hub-tools'),'Настройки').click();
    await plain.locator('#atlasPreferences #ap-form .ap-row').first().waitFor();
    assert.equal(await plain.locator('#atlasUpdateButton,#atlasUpdateDialog,option[value="updates"]').count(),0);
    assert.equal(await plain.evaluate(()=>!!window.atlasUpdates),false);
    await plain.close();

    const page=await browser.newPage(options);
    page.setDefaultTimeout(8500);
    page.on('pageerror',e=>errors.push(e.message));
    await page.route(/^https?:\/\//,route=>{
      const target=route.request().url();
      if(new URL(target).origin===origin)return route.continue();
      external.push(target);return route.abort();
    });
    await page.addInitScript(nativeMock,release.version);
    const badge=page.locator('#atlasUpdateButton'),modal=page.locator('#atlasUpdateDialog');
    const config=page.locator('#atlasPreferences');
    const emit=patch=>page.evaluate(p=>window.updaterFixture.emit(p),patch);
    const count=action=>page.evaluate(value=>window.updaterFixture.calls.filter(c=>c===value).length,action);
    const menu=()=>page.evaluate(()=>window.dispatchEvent(new Event('atlas-update-open')));
    const shot=async label=>{
      if(!process.env.ATLAS_SHOTS)return;
      await page.evaluate(async()=>{
        await document.fonts.ready;
        const icon=document.querySelector('dialog[open] .au-logo');
        if(!icon)return;
        await icon.decode();
        const tone=document.documentElement.dataset.atlasColor;
        if(!icon.src.endsWith('atlas-'+tone+'.png')||icon.naturalWidth!==1024)throw Error('Missing '+tone+' release icon');
        await new Promise(resolve=>requestAnimationFrame(resolve));
      });
      await page.screenshot({path:path.join(process.env.ATLAS_SHOTS,engine+'-'+label+'.png'),animations:'disabled'});
    };
    async function fit(width,project=false){
      await page.setViewportSize({width,height:720});
      const result=await page.evaluate(project=>{
        const area=project?'#atlasBar':'#library .libbar';
        const bar=document.querySelector(area),badge=bar.querySelector('#atlasUpdateButton');
        const b=badge.getBoundingClientRect();
        const conflicts=Array.from(bar.querySelectorAll(project?
          '#teamSettings,#teamInvite,#libraryHome,.ws-nav button,.ws-theme':'#hub-customize,#hub-drawer,.libappearance,.search'))
          .filter(n=>{
            const r=n.getBoundingClientRect();
            return r.width>0&&r.height>0&&(r.right>innerWidth+1||r.left<0||r.right>b.left+.5&&r.left<b.right-.5);
          }).map(n=>n.id||n.className);
        return {conflicts,inside:b.x>=0&&b.right<=innerWidth+1&&b.width>=30&&badge.scrollWidth<=badge.clientWidth+1&&document.documentElement.scrollWidth<=innerWidth};
      },project);
      assert.deepEqual(result,{inside:true,conflicts:[]},'Update control at '+width+'px');
    }
    await page.goto(url);
    await page.locator('#library .libbar #atlasUpdateButton').waitFor();
    assert.equal(await badge.getAttribute('aria-label'),'Обновить '+release.version);
    assert.equal(await count('check'),0);
    await page.locator('#hub-tools [data-setup=setup]').click();
    await page.locator('#atlasSetup[open]').waitFor();
    await menu();
    assert.equal(await modal.count(),0,'The native menu must not cover the tutorial');
    await page.keyboard.press('Escape');
    await page.locator('#atlasSetup[open]').waitFor({state:'detached'});
    await shot('hub');
    await badge.click();
    await modal.getByText('Доступно обновление',{exact:true}).waitFor();
    await button(modal,'Плагины…').click();
    assert.equal(await count('plugins'),1);
    assert.equal(await count('install'),0);
    assert.equal(await modal.locator('.au-versions').textContent(),'0.4.3 → '+release.version);
    await shot('release');
    await emit({notes:'<img src=x onerror=alert(1)>\n\n'+('Очень длинное изменение. '.repeat(140))});
    assert.equal(await modal.locator('.au-notes img').count(),0);
    assert.equal(await modal.locator('img.au-logo').count(),1);
    assert.ok((await modal.locator('.au-notes').textContent()).startsWith('<img'));
    await page.setViewportSize({width:320,height:530});
    assert.ok(await modal.evaluate(d=>d.scrollWidth<=d.clientWidth&&d.querySelector('.au-install').getBoundingClientRect().bottom<=innerHeight));
    await shot('narrow');
    await modal.locator('.au-content').evaluate(n=>{n.scrollTop=n.scrollHeight;});
    assert.ok(await modal.locator('.au-close').evaluate(n=>n.getBoundingClientRect().top>=0));
    await page.keyboard.press('Escape');
    await modal.waitFor({state:'detached'});
    assert.equal(await count('install'),0);
    await emit({notes:undefined});
    for(const width of [320,390,576,760,820,1180,1440])await fit(width);
    await menu();
    await modal.locator('.au-check').click();
    assert.equal(await count('check'),1);
    assert.ok(await modal.locator('.au-install').isDisabled());
    await button(modal,'Закрыть').click();
    await badge.waitFor();
    await emit({checking:false,error:'offline'});
    await badge.click();
    await modal.getByRole('alert').filter({hasText:'Нет связи с GitHub'}).waitFor();
    assert.ok((await modal.locator('.au-versions').innerText()).includes(release.version));
    await shot('offline');
    for(const error of ['invalid','readOnly','unavailable']){
      await emit({error});assert.ok(await modal.locator('.au-install').isDisabled());
      assert.ok(await modal.getByRole('alert').isVisible());
    }
    await modal.locator('.au-check').click();
    await emit({error:'',checking:false,available:true,latest:release.version,notes:undefined});
    await modal.locator('.au-release').click();assert.equal(await count('release'),1);
    await page.keyboard.press('Escape');await modal.waitFor({state:'detached'});
    await button(page.locator('#hub-tools'),'Настройки').click();
    await button(config.getByRole('navigation'),'Обновления').click();
    const auto=config.getByRole('switch',{name:'Автоматическая проверка'});
    const beta=config.getByRole('switch',{name:'Получать бета-версии'});
    assert.ok(await auto.isChecked());
    assert.equal(await beta.isChecked(),false);
    assert.equal(await count('betaOn'),0);
    await auto.uncheck();assert.equal(await count('disable'),1);
    await beta.check();assert.equal(await count('betaOn'),1);
    assert.ok(await beta.isEnabled()&&!await auto.isChecked());
    assert.equal(await count('check'),2);
    await button(config,'Проверить обновления').click();
    assert.equal(await count('check'),3);
    assert.ok(await beta.isDisabled()&&!await auto.isChecked());
    await emit({checking:false,available:true,latest:release.version,notes:undefined});
    await beta.uncheck();assert.equal(await count('betaOff'),1);
    assert.equal(await badge.getAttribute('aria-label'),'Обновить '+release.version);
    await auto.check();assert.equal(await count('enable'),1);
    await config.locator('.au-check').click();
    assert.equal(await count('check'),4);
    assert.ok(await beta.isDisabled()&&await auto.isDisabled());
    await emit({checking:false,error:'offline'});await shot('settings');
    await emit({available:true,latest:release.version,error:'',notes:undefined});
    await page.emulateMedia({colorScheme:'dark',reducedMotion:'reduce'});
    const before=await count('state');
    await page.evaluate(()=>window.atlasLanguage.set('en'));
    await config.getByRole('heading',{name:'Updates',exact:true}).waitFor();
    await config.locator('.au-notes').filter({hasText:'The canvas remembers'}).waitFor();
    assert.ok(await count('state')>before);
    await button(config,'Continue to installation').waitFor();
    await shot('settings-en');
    await button(config,'Close').click();await config.waitFor({state:'hidden'});
    assert.equal(await badge.getAttribute('aria-label'),'Update '+release.version);
    await badge.click();
    await modal.locator('.au-notes').filter({hasText:'The canvas remembers'}).waitFor();
    assert.equal(await modal.locator('.au-plugins').innerText(),'Plugins…');
    await shot('release-en');
    await page.keyboard.press('Escape');await modal.waitFor({state:'detached'});
    await page.evaluate(()=>window.atlasLanguage.set('ru'));
    await page.getByRole('link',{name:'Открыть Личная доска',exact:true}).click();
    await page.locator('body[data-mode=canvas] #atlasBar .ws-options #atlasUpdateButton').waitFor();
    await shot('canvas');
    await badge.click();await modal.waitFor();await shot('canvas-dialog');
    await page.keyboard.press('Escape');await modal.waitFor({state:'detached'});
    for(const width of [1440,1280,1192,1024,961,919,760,731,640,526,390,320])await fit(width,true);
    await shot('canvas-narrow');
    await emit({latest:'999999.999999.999999'});
    await page.evaluate(()=>window.atlasLanguage.set('en'));
    for(const width of [1410,1301,1191,1121,920,800,762,640,390,320])await fit(width,true);
    await page.evaluate(()=>window.atlasLanguage.set('ru'));
    await emit({latest:release.version});
    await page.setViewportSize({width:1280,height:840});
    await page.locator('#mode-chat').click();await badge.waitFor();
    await page.locator('#mode-jobs').click();await badge.waitFor();
    await page.locator('#libraryHome').click();
    await page.locator('#library .libbar #atlasUpdateButton').waitFor();
    await badge.click();
    await modal.locator('.au-install').click();
    assert.equal(await count('install'),1);
    assert.ok(await modal.locator('.au-install').isDisabled());
    await page.keyboard.press('Escape');await modal.waitFor({state:'detached'});
    await badge.waitFor();
    await emit({installing:false,available:false,latest:'',version:release.version,previousVersion:'0.4.3',build:release.build});
    assert.equal(await badge.getAttribute('aria-label'),'Что нового '+release.version);
    await badge.click();await modal.getByText('Атлас обновлён',{exact:true}).waitFor();
    assert.equal(await modal.locator('.au-versions').textContent(),'0.4.3 → '+release.version);
    assert.ok(await modal.locator('.au-install').isHidden());
    await shot('installed');
    await page.keyboard.press('Escape');await badge.waitFor({state:'hidden'});
    assert.equal(await count('seen'),1);
    await menu();await modal.getByText('Установлена актуальная версия',{exact:true}).waitFor();
    await modal.locator('.au-notes').filter({hasText:'Холст запоминает'}).waitFor();
    await emit({version:release.version,build:release.build,lastChecked:0,notes:release.ru.map(s=>'• '+s).join('\n\n')});
    assert.equal(await modal.locator('.au-notes li').count(),release.ru.length);
    assert.equal(await modal.locator('.au-heading').textContent(),'Атлас');
    assert.equal(await modal.locator('.au-versions').textContent(),release.version);
    await shot('current');
    await page.keyboard.press('Escape');
    await modal.waitFor({state:'detached'});
    await page.locator('#hub-profile').click();
    await button(config.getByRole('navigation'),'Обновления').click();
    assert.ok(await config.locator('.au-install').isHidden());
    await config.locator('.au-check').click();
    assert.equal(await count('check'),1);
    await emit({checking:false,error:'offline'});
    assert.ok(await badge.isHidden());
    await config.locator('.au-check').click();
    await emit({checking:false,error:'',latest:'0.5.0',available:true,notes:undefined});
    await beta.check();
    assert.ok(await beta.isDisabled()&&await config.locator('.au-check').isDisabled());
    await emit({checking:false,betaError:true});
    await config.getByRole('alert').filter({hasText:'Стабильные версии проверены'}).waitFor();
    assert.ok(await button(config,'Перейти к установке').isEnabled());
    assert.equal(await badge.getAttribute('aria-label'),'Обновить 0.5.0');
    const preview={available:true,latest:'0.5.1',beta:true,betaError:false,notes:'Beta notes'};
    await emit(preview);
    await config.getByRole('heading',{name:'Доступна бета-версия'}).waitFor();
    assert.equal(await badge.getAttribute('aria-label'),'Бета 0.5.1');
    await shot('beta-settings');
    await config.locator('.au-check').click();
    assert.ok(await button(config,'Установить бета-версию…').isDisabled());
    await emit({...preview,checking:false,error:'offline'});
    assert.equal(await badge.getAttribute('aria-label'),'Бета 0.5.1');
    assert.equal(await config.locator('.au-notes').textContent(),preview.notes);
    await emit({available:false,latest:'',beta:false,notes:'',error:'offline'});
    assert.ok(await badge.isHidden()&&await config.locator('.au-install').isHidden()&&await beta.isEnabled());
    await emit({...preview,error:''});
    await beta.uncheck();
    assert.ok(await badge.isHidden()&&await config.locator('.au-install').isHidden());
    assert.notEqual(await config.locator('.au-notes').textContent(),preview.notes);
    await emit({...preview,checking:false,betaEnabled:false});
    assert.ok(await badge.isHidden()&&await config.locator('.au-install').isHidden());
    assert.notEqual(await config.locator('.au-notes').textContent(),preview.notes);
    await emit({beta:false,latest:'',available:false,notes:undefined});
    await beta.check();await emit({...preview,checking:false});
    await emit({beta:false,latest:'',available:false,notes:undefined});
    assert.ok(await beta.isChecked()&&await badge.isHidden()&&await config.locator('.au-install').isHidden());
    assert.notEqual(await config.locator('.au-notes').textContent(),preview.notes);
    await emit(preview);
    await page.evaluate(()=>window.atlasLanguage.set('en'));
    assert.ok(await config.getByRole('switch',{name:'Get beta releases'}).isChecked());
    await button(config,'Install beta…').waitFor();
    await page.setViewportSize({width:320,height:530});
    assert.ok(await config.evaluate(d=>d.scrollWidth<=d.clientWidth&&d.querySelector('.au-install').getBoundingClientRect().bottom<=innerHeight));
    await shot('beta-settings-narrow');
    await button(config,'Close').click();await config.waitFor({state:'hidden'});
    assert.equal(await badge.getAttribute('aria-label'),'Beta 0.5.1');
    await badge.click();await modal.getByRole('heading',{name:'Beta available'}).waitFor();
    await modal.getByText(/Beta releases may be unstable/).waitFor();
    await button(modal,'Install beta…').waitFor();
    await shot('beta-narrow');
    await page.keyboard.press('Escape');await modal.waitFor({state:'detached'});
    assert.equal(await count('install'),1);
    await page.evaluate(()=>window.atlasLanguage.set('ru'));
    for(const width of [320,390,760,1280])await fit(width);
    await page.locator('#hub-profile').click();
    await button(config.getByRole('navigation'),'Обновления').click();
    await button(config,'Установить бета-версию…').click();
    assert.equal(await count('install'),2);
    assert.ok(await beta.isDisabled()&&await auto.isDisabled());
    await emit({installing:false});
    assert.ok(await beta.isEnabled()&&await beta.isChecked());
    await beta.uncheck();
    await emit({checking:false,latest:'0.5.0',available:true,beta:false});
    await button(config,'Закрыть').click();
    await badge.waitFor();
    assert.equal(await badge.getAttribute('aria-label'),'Обновить 0.5.0');
    assert.deepEqual(external,[]);assert.deepEqual(errors,[]);
    console.log('PASS native update controls, no bridge, offline persistence, release text, EN/RU, widths, preferences and confirmation');
  }finally{await browser.close();}
}
run().catch(error=>{console.error(error);process.exitCode=1;});
