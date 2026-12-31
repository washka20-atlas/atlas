const assert = require('node:assert/strict');
const path = require('node:path');
const {pathToFileURL} = require('node:url');
const browserType = require('./browser.cjs')[process.env.ATLAS_ENGINE || 'chromium'];

(async () => {
  const browser = await browserType.launch({executablePath:process.env.ATLAS_EXECUTABLE});
  try {
    const ctx = await browser.newContext({locale:'ru-RU',viewport:{width:1440,height:940},colorScheme:'light'});
    const page = await ctx.newPage();
    page.setDefaultTimeout(7500);
    const errors = [];
    page.on('pageerror', e => errors.push(e.message));
    const shots = process.env.ATLAS_SHOTS;
    const capture = async name => {
      if(!shots)return;
      await page.evaluate(()=>document.fonts.ready);
      await page.locator('.libsheet iframe').first().waitFor({state:'attached'});
      await Promise.all(page.frames().filter(f=>f.url()==='about:srcdoc').map(f=>f.waitForLoadState('domcontentloaded')));
      await page.screenshot({path:path.join(shots,name+'.png'),animations:'disabled'});
    };
    const home = process.argv[2] || pathToFileURL(path.resolve(__dirname,'../library.html')).href;
    if(process.argv[2])await require('./clients.cjs').configuredLibrary(new URL(home).origin);
    await page.goto(home);
    const button = name => page.getByRole('button',{name,exact:true});
    const nav = page.getByRole('navigation',{name:'Рабочее пространство'});
    await nav.waitFor();
    await page.getByRole('heading',{name:'Проекты'}).waitFor();
    const checkBrand=async tone=>{
      assert.equal(await page.locator('.hub-welcome').count(),0);
      const icon=await page.evaluate(async()=>{
        const load=async selector=>{
          const style=getComputedStyle(document.querySelector(selector));
          const url=style.backgroundImage.match(/url\("([^"]+)"\)/)?.[1];
          if(!url)throw new Error('No art for '+selector);
          const pic=new Image();pic.src=url;await pic.decode();
          return {url,w:pic.naturalWidth,color:style.color};
        };
        return load('.hub-brand .mark');
      });
      assert.ok(await nav.getByRole('button',{name:'Проекты',exact:true}).isVisible());
      assert.ok(icon.url.endsWith('atlas-'+tone+'.png'));
      assert.equal(icon.w,1024);
      assert.ok(await page.locator('#hub-catalog .libgrid .libcard').count()>=5);
    };
    await checkBrand('light');
    await capture('welcome');
    const showEnglish=async name=>{
      await page.evaluate(()=>window.atlasLanguage.set('en'));
      await page.getByRole('heading',{name:'Projects',exact:true}).waitFor();
      await page.locator('.libcard').filter({hasText:'Three live tools'}).locator('iframe').first().waitFor({state:'attached'});
      if(process.argv[2])await page.locator('#hub-profile').getByText('My profile',{exact:true}).waitFor();
      await capture(name);
      await page.evaluate(()=>window.atlasLanguage.set('system'));
    };
    await showEnglish('welcome-en');
    await page.emulateMedia({colorScheme:'dark'});
    await page.locator('html[data-atlas-color=dark]:not(.atlas-theme-change)').waitFor();
    await checkBrand('dark');await capture('welcome-night');
    await showEnglish('welcome-night-en');
    await page.emulateMedia({colorScheme:'light'});
    await button('Создать холст').click();
    const name = 'Рабочий проект с длинным именем для проверки раскладки';
    await page.locator('#libdialog input').fill(name);
    await page.locator('#libdialog .primary').click();
    await page.locator('#empty').waitFor();
    await page.locator('#files').setInputFiles({name:'one.html',mimeType:'text/html',buffer:Buffer.from('<title>Регистрация инвестора</title><h1>Профиль</h1><button id="review-address">Сверить адрес</button><button>Добавить второй адрес</button><input type="password" value="DoNotIndex"><script>parent.executedForSearch=true</script>')});
    await page.locator('.card').waitFor();
    await page.locator('#libraryHome').click();
    await page.getByRole('heading',{name:'Проекты',exact:true}).waitFor();
    await page.getByRole('link',{name:'Продолжить · '+name,exact:true}).waitFor();
    await page.locator('.libentry').filter({hasText:name}).locator('summary').click();
    await button('Закрепить').click();
    await nav.getByText(name,{exact:true}).waitFor();
    await nav.getByText('Проекты',{exact:true}).click();
    await page.keyboard.press('Meta+k');
    await page.locator('#libquery').fill('инвестора');
    const hit = page.locator('#hub-hits').getByText('Регистрация инвестора',{exact:true});
    await hit.waitFor();
    const search=page.locator('#libquery'),hits=page.locator('#hub-hits');
    await search.fill('#01');
    await hits.getByText('Регистрация инвестора',{exact:true}).waitFor();
    await search.fill('Добавить второй адрес');
    const anonymous=hits.getByRole('link',{name:/Добавить второй адрес/});
    await anonymous.waitFor();
    assert.equal(new URLSearchParams(new URL(await anonymous.getAttribute('href'),page.url()).hash.slice(1)).get('control'),'Добавить второй адрес');
    await search.fill('#review-address');
    await hits.getByRole('link',{name:/Сверить адрес/}).waitFor();
    assert.equal(await page.evaluate(()=>window.executedForSearch),undefined);
    assert.ok(!await page.locator('#libresults .libempty').isVisible());
    await search.press('ArrowDown');
    assert.ok(await hits.evaluate(n=>n.contains(document.activeElement)));
    await page.keyboard.press('ArrowUp');
    assert.ok(await search.evaluate(n=>n===document.activeElement));
    await search.press('Enter');
    await page.waitForFunction(()=>window.atlasCanvas?.selection()?.element?.selector==='#review-address');
    await page.locator('#libraryHome').click();
    await nav.waitFor();
    await search.fill('инвестора');await hit.waitFor();
    await page.keyboard.press('Escape');
    assert.equal(await page.locator('#libquery').inputValue(),'');
    await page.getByRole('combobox',{name:'Тема интерфейса'}).selectOption('dark');
    await page.locator('html[data-atlas-color=dark]:not(.atlas-theme-change)').waitFor();
    await page.reload();
    await nav.waitFor();
    await page.locator('html[data-atlas-color=dark]').waitFor();
    await nav.getByText(name,{exact:true}).waitFor();
    await capture('home-dark');
    await page.getByRole('combobox',{name:'Тема интерфейса'}).selectOption('light');
    await page.locator('html[data-atlas-color=light]:not(.atlas-theme-change)').waitFor();
    await capture('home-light');
    if(process.argv[2]){
      const response=await page.request.post(new URL('/api/layouts?id=atlas-library-prefs',home).href,{
        headers:{'X-Atlas-Client':'1'},data:{privacy:true,foreign:'denied'}
      });
      assert.equal(response.status(),400);
      await button('Общие').click();
      assert.equal(await page.locator('.libcard').count(),0);
      await button('Личные').click();
      await page.getByRole('link',{name:'Открыть '+name,exact:true}).waitFor();
      const tab=page.locator('#hub-tabs');
      await tab.getByRole('button',{name:'Закрыть вкладку'}).first().click();
      assert.equal(await tab.getByRole('link',{name,exact:true}).count(),0);
      await button('Все').click();
      await page.getByRole('combobox',{name:'Сортировка'}).selectOption('name');
      const labels=await page.locator('.libgrid').first().locator('.libmeta strong').allTextContents();
      assert.deepEqual(labels,labels.slice().sort((a,b)=>a.localeCompare(b,'ru')));
      await nav.getByRole('button',{name:'Все экраны'}).click();
      await page.locator('#hub-stream').getByRole('link',{name:/Регистрация инвестора/}).waitFor();
      await nav.getByRole('button',{name:'Проекты',exact:true}).click();
      await button('Скрыть сводку').click();
      assert.equal(await page.locator('#hub-summary').isVisible(),false);
      await button('Показать сводку').click();
      await page.locator('#hub-summary').waitFor();
      await button('Свернуть меню').click();
      await page.keyboard.press('Meta+k');
      assert.ok(await search.evaluate(n=>n===document.activeElement));
      await button('Развернуть меню').click();
      await page.locator('#hub-recent .hub-screen').filter({hasText:'Регистрация инвестора'}).waitFor();
      await nav.getByRole('button',{name:'Входящие',exact:true}).click();
      await page.locator('#hub-stream .feed-rows').waitFor();
      await nav.getByRole('button',{name:'Проекты',exact:true}).click();
      for(const caption of ['Диалоги','Задачи']){
        const section=nav.getByRole('button',{name:caption,exact:true});
        await section.click();
        await page.getByRole('heading',{name:caption,exact:true}).waitFor();
        assert.equal(await section.getAttribute('aria-current'),'page');
        assert.equal(new URL(page.url()).searchParams.has('item'),false);
        assert.equal(await page.locator('#atlasBar').count(),0);
        const feed=page.locator('#hub-stream');
        assert.equal(await feed.getByRole('combobox',{name:'Проект',exact:true}).inputValue(),'');
        await feed.getByRole('button',{name:'К проектам',exact:true}).click();
        await page.getByRole('heading',{name:'Проекты',exact:true}).waitFor();
      }
    }
    await page.emulateMedia({reducedMotion:'reduce'});
    for (const width of [1280,1180,1024,760,390]) {
      await page.setViewportSize({width,height:844});
      await page.locator('#libnew').waitFor();
      assert.equal(await page.evaluate(()=>document.documentElement.scrollWidth <= innerWidth), true, 'overflow '+width);
      for(const field of ['#libnew','#hub-files summary','.libappearance select']) {
        const rect=await page.locator(field).boundingBox();
        assert(rect && rect.x>=0 && rect.x+rect.width<=width,'outside: '+field+' @ '+width);
      }
      if(width>=1024&&process.argv[2]) {
        const name=page.locator('#hub-profile strong');
        await name.waitFor();
        const metrics=await name.evaluate(n=>{
          const measure=()=>[n.scrollWidth,n.clientWidth,n.scrollHeight,n.clientHeight];
          const normal=measure();
          n.style.fontSize='19px';
          const large=measure();
          n.style.removeProperty('font-size');
          return [normal,large];
        });
        for(const [w,box,h,height] of metrics)assert.ok(w<=box&&h<=height,'clipped profile at '+width+' '+JSON.stringify(metrics));
      }
      if(width<=760) {
        const menu=button('Меню рабочего пространства');
        await menu.click();await nav.waitFor();await page.keyboard.press('Escape');
        await nav.waitFor({state:'hidden'});
      }
      await capture('home-'+width);
    }
    const other=process.argv[2]?await ctx.newPage():null;
    if(other){
      other.setDefaultTimeout(7500);
      await other.goto(home);
      await other.locator('.libcover iframe').first().waitFor({state:'attached'});
      await page.bringToFront();
    }
    await button('Настроить вид').click();
    const view = page.getByRole('dialog',{name:'Настроить рабочий стол'});
    const privacy=view.getByLabel('Скрывать содержание превью');
    await privacy.check();
    await page.locator('.libcover iframe').first().waitFor({state:'detached'});
    assert.equal(await page.evaluate(()=>JSON.parse(localStorage.getItem('atlas-home-prefs')).privacy),true);
    if(other){
      await other.locator('.libcover iframe').first().waitFor({state:'detached'});
      await privacy.uncheck();
      await other.bringToFront();
      await other.locator('.libcover iframe').first().waitFor({state:'attached'});
      await page.bringToFront();await privacy.check();
      await other.locator('.libcover iframe').first().waitFor({state:'detached'});
      await other.close();
    }
    await view.getByRole('button',{name:'Готово'}).click();
    await view.waitFor({state:'detached'});
    await page.reload();
    await page.locator('.libcard').first().waitFor();
    assert.equal(await page.locator('.libcover iframe').count(),0);
    if(process.argv[2]){
      await page.waitForFunction(async()=>{
        const res=await fetch('/api/layouts?id=atlas-library-prefs',{headers:{'X-Atlas-Client':'1'}});
        const data=(await res.json()).value;
        return data?.privacy===true && data.pinned?.length===1 && data.sort==='name' && !data.foreign;
      });
      const visits=await page.evaluate(async()=>{
        const route='layouts?id=atlas-library-prefs';
        const first=(await window.atlasHost.api(route)).value.recentScreens[0];
        await window.atlasHost.api(route,{recentScreens:[{...first,time:1}]});
        const list=(await window.atlasHost.api(route)).value.recentScreens;
        return {first,list};
      });
      assert.deepEqual(visits.list[0],visits.first);
      assert.equal(visits.list.filter(v=>v.board===visits.first.board&&v.screen===visits.first.screen).length,1);
      const fresh=await browser.newPage({locale:'ru-RU'});
      await fresh.goto(home);await fresh.locator('#hub-pins').getByText(name,{exact:true}).waitFor();
      assert.equal(await fresh.locator('.libcover iframe').count(),0);
      assert.equal(await fresh.getByRole('combobox',{name:'Сортировка'}).inputValue(),'name');
      await fresh.locator('#hub-recent .hub-screen').filter({hasText:'Регистрация инвестора'}).waitFor();
      await fresh.close();
    }
    assert.deepEqual(errors,[]);
    console.log('PASS hub: desktop, scopes, tabs, files, return, pin, screen search, theme, privacy and small screens');
  } finally {await browser.close();}
})().catch(err=>{console.error(err);process.exitCode=1;});
