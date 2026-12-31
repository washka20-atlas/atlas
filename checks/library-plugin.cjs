// Run with a real atlas-core and a private loopback profile, never the active library.
const assert = require('node:assert/strict');
const {execFileSync} = require('node:child_process');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const {client, configuredLibrary} = require('./clients.cjs');
const playwright = require('./browser.cjs');

function fixture(key, title, pages) {
  const screens = pages.map((page, i) => ({
    id: 's'+i, title: 'Кадр '+i, page, file: 's'+i+'.html', width: 720, height: 480,
  }));
  const files = Object.fromEntries(screens.map(s => [s.file, '<h1>'+s.title+'</h1>']));
  return {schema:1, key, name:title, pages, screens, files, css:[], kits:{}, themes:{}};
}

async function seed(host) {
  for (const [id, title, kind, pages] of [
    ['active', 'Личный заказ', 'board', ['Начало','Условия доставки','Условия доставки']],
    ['legacy', 'Прежняя версия', 'artifact', ['Черновик']],
    ['keep', 'Сохранить холст', 'board', ['План']],
    ['remove', 'Убрать HTML', 'artifact', ['Список']],
  ]) {
    const value = {id, title, kind, count:pages.length, time:Date.now(), package:fixture(id,title,pages)};
    await host.api('items?id='+id,{rev:0, value});
  }
  for (const id of ['keep','remove']) await host.api('library-meta?id='+id, {trashed:true});
  await host.api('drafts?id='+encodeURIComponent('atlas-library-view:/index.html:legacy:draft'),
    {rev:0, value:fixture('legacy','Прежняя версия',['Черновик','Архитектура'])});
  await host.api('layouts?id=atlas-library-prefs',{pinned:['active']});
}

(async () => {
  const core = process.env.ATLAS_CORE_BINARY;
  assert.ok(core, 'Нужен ATLAS_CORE_BINARY с плагинами библиотеки и Canvas');
  const dir = await fs.mkdtemp(path.join(os.tmpdir(),'atlas-library-plugin-'));
  const state = path.join(dir,'state');
  const registry = change => JSON.parse(execFileSync(core, [path.join(state,'library.sqlite3'),'plugins'],
    {input:JSON.stringify(change),env:{...process.env,ATLAS_TESTING:'1',ATLAS_STATE_DIR:state}}));
  let host, browser;
  try {
    host = await client(dir);
    await configuredLibrary(host.origin);
    await seed(host);
    assert.ok(registry({action:'libraryStatus'}).enabled);
    assert.ok(registry({action:'canvasStatus'}).enabled);
    const engine = process.env.ATLAS_ENGINE || 'webkit';
    browser = await playwright[engine].launch({headless:true,executablePath:process.env.ATLAS_EXECUTABLE});
    const page = await browser.newPage({locale:'ru-RU',viewport:{width:1250,height:850},reducedMotion:'reduce'});
    page.setDefaultTimeout(9000);
    const errors = [];
    page.on('pageerror', e => errors.push(e.stack||e.message));
    const library = host.origin+'/index.html?library';
    const button = name => page.getByRole('button', {name,exact:true});
    const home = async () => {
      await page.goto(library);
      await page.waitForFunction(() => document.documentElement.dataset.libraryPlugin === 'ready');
    };
    await home();
    await page.locator('#hub-pins').getByRole('link',{name:'Личный заказ'}).waitFor();
    await page.locator('#libnew').click();
    await page.locator('#libdialog input').fill('Незавершённое название');
    assert.equal(await page.evaluate(()=>window.atlasFlushLibrary()),false);
    await page.locator('#libdialog .cancel').click();
    assert.equal(await page.evaluate(()=>window.atlasFlushLibrary()),true);
    await page.locator('#libquery').fill('условия достАВКИ');
    const pageLink = page.locator('#libraryPages').getByRole('link',{name:/Условия доставки/});
    await pageLink.waitFor();
    const target = new URL(await pageLink.getAttribute('href'), library);
    assert.equal(target.searchParams.get('item'),'active');
    assert.equal(new URLSearchParams(target.hash.slice(1)).get('frame'),'s1');
    await pageLink.click();
    await page.waitForFunction(() => document.documentElement.dataset.canvasPlugin === 'ready' &&
      window.atlasCanvas.selection().id === 's1' && window.atlasCanvas.selection().page === 'Условия доставки');

    await page.evaluate(async()=>{
      selectCard('s2',true,['s1','s2']);
      camera={x:83,y:41,k:0.72};
      saveView(true);await saveQueue;
    });
    await page.locator('#libraryHome').click();
    await page.locator('#hub-pins a').click();
    await page.waitForFunction(()=>window.atlasCanvas?.selection().ids.length===2);
    assert.deepEqual(await page.evaluate(()=>[window.atlasCanvas.selection().ids,camera]),[['s1','s2'],{x:83,y:41,k:0.72}]);
    await page.goto('about:blank');
    registry({action:'disable',id:'atlas.canvas'});
    await home();
    await page.locator('#libquery').fill('');
    const disabled = page.locator('.libentry').filter({hasText:'Личный заказ'});
    await disabled.getByText(/Нужен Canvas/).waitFor();
    assert.equal((await host.api('items?id=active')).value.count,3);
    await button('Корзина').click();
    const filter = page.locator('#libraryTrashFilter');
    await filter.selectOption('artifact');
    await button('Восстановить «Убрать HTML»').waitFor();
    assert.equal(await button('Восстановить «Сохранить холст»').count(),0);
    await page.locator('.empty-trash').click();
    const dialog = page.getByRole('dialog',{name:/Очистить/});
    await dialog.waitFor();
    assert.match(await dialog.innerText(),/1 артефакт/);
    assert.doesNotMatch(await dialog.innerText(),/1 холст/);
    await dialog.getByRole('button',{name:'Отмена',exact:true}).click();
    assert.ok((await host.api('items?id=remove')).value);
    await page.locator('.empty-trash').click();
    await dialog.waitFor();
    const record=await host.api('items?id=remove');
    record.value.kind='board';
    await host.api('items?id=remove',record);
    await dialog.getByRole('button',{name:/^Очистить/}).click();
    await page.locator('#toast').filter({hasText:'Документ изменился'}).waitFor();
    assert.equal((await host.api('items?id=remove')).value.kind,'board');
    const changed=await host.api('items?id=remove');
    changed.value.kind='artifact';
    await host.api('items?id=remove',changed);
    await home();
    await button('Корзина').click();
    await filter.selectOption('artifact');
    await button('Восстановить «Убрать HTML»').waitFor();
    await page.locator('.empty-trash').click();
    await dialog.getByRole('button',{name:/^Очистить/}).click();
    await button('Восстановить «Убрать HTML»').waitFor({state:'detached'});
    assert.equal((await host.api('items?id=remove')).value,null);
    assert.equal((await host.api('library-meta?id=remove')).value.purged,true);
    assert.equal((await host.api('items?id=keep')).value.title,'Сохранить холст');
    assert.equal((await host.api('library-meta?id=keep')).value.trashed,true);
    await filter.selectOption('board');
    await button('Восстановить «Сохранить холст»').waitFor();
    assert.ok(await page.locator('.empty-trash').isDisabled());
    assert.ok(await button('Удалить навсегда «Сохранить холст»').isDisabled());
    const {ticket}=(await host.api('library-meta?id=keep')).value;
    const denied=await fetch(host.origin+'/api/library-meta?id=keep',{
      method:'POST',headers:{'X-Atlas-Client':'1','Content-Type':'application/json'},
      body:JSON.stringify({purge:true,ticket}),
    });
    assert.equal(denied.status,403);
    assert.equal((await denied.json()).error,'Обработчик документа отключён.');
    assert.equal((await host.api('items?id=keep')).value.title,'Сохранить холст');

    await page.goto('about:blank');
    const {hash}=registry({action:'canvasStatus'});
    registry({action:'enable',ids:['atlas.canvas'],approved:{'atlas.canvas':hash}});
    registry({action:'disable',id:'atlas.library'});
    assert.equal(registry({action:'libraryStatus'}).enabled,false);
    await page.goto(library);
    if(Object.hasOwn(registry({action:'handlers'}),'sections')){
      const set=async (key,enabled)=>{
        const id='atlas.'+key;
        if(enabled){
          const ids=[id],plan=registry({action:'plan',ids});
          registry({action:'enable',ids,approved:Object.fromEntries(plan.map(p=>[p.manifest.id,p.hash]))});
        }else registry({action:'disable',id});
        const snapshot=await host.api('services',{});
        assert.equal((snapshot.handlers[key]??snapshot.services[key]),enabled);
      };
      const rail=page.locator('#hub-nav');
      await rail.getByRole('button',{name:'Проекты',exact:true}).click();
      await page.getByRole('link',{name:'Открыть Личный заказ',exact:true}).waitFor();
      assert.equal(await page.locator('[data-filter=trash]').count(),0);
      assert.equal(await page.locator('#atlasPaused[open]').count(),0);
      await set('projects',false);
      await page.locator('.libtabs button').first().waitFor({state:'detached'});
      await button('Холсты').click();
      await page.getByRole('heading',{name:'Холсты',exact:true}).waitFor();
      const embedded=fixture('from-import','Импорт без проектов',['Страница']);
      await page.locator('#libfiles').setInputFiles({name:'board.html',mimeType:'text/html',
        buffer:Buffer.from('<script id="seed" type="application/json">'+JSON.stringify(embedded)+'</script>')});
      await page.getByRole('link',{name:'Открыть Импорт без проектов',exact:true}).waitFor();
      await set('projects',true);
      await rail.getByRole('button',{name:'Все экраны'}).click();
      await page.locator('#hub-stream .hub-screens').waitFor();
      const query=await page.locator('#libquery').elementHandle();
      for(const [key,selector] of Object.entries({
        inbox:'[data-nav=inbox]',projects:'[data-nav=folder]',boards:'[data-filter=board]',
        artifacts:'[data-filter=artifact]',tasks:'[data-nav=work]',discussions:'[data-nav=chat]',screens:'[data-nav=screens]'
      })){
        await set(key,false);
        await page.locator(selector).waitFor({state:'detached'});
        assert.equal(await page.locator('#hub-stream .hub-screens').count(),key==='screens'?0:1);
        await set(key,true);
        await page.locator(selector).waitFor({state:'attached'});
        await page.locator('#hub-stream .hub-screens').waitFor();
        assert.equal(await page.locator(selector).count(),1);
      }
      assert.equal(await query.evaluate(input=>input===document.querySelector('#libquery')),true);
      for(const key of ['projects','screens','boards','inbox','discussions','artifacts'])await set(key,false);
      await page.locator('#hub-nav [data-nav=work][aria-current=page]').waitFor();
      await page.reload();
      await page.locator('#hub-nav [data-nav=work][aria-current=page]').waitFor();
      assert.equal(await rail.getByRole('button').count(),1);
      assert.equal(await page.locator('#atlasPaused[open]').count(),0);
      await set('tasks',false);
      await page.locator('#hub-stream').getByText('Выберите разделы для работы.').waitFor();
      await page.reload();
      await page.getByText('Библиотека отключена',{exact:true}).waitFor();
      assert.equal(await page.locator('#libresults').count(),0);
      for(const key of ['projects','screens','boards','inbox','discussions','artifacts','tasks','library'])await set(key,true);
      await home();
      await page.locator('#hub-pins').getByRole('link',{name:'Личный заказ'}).waitFor();
      await set('library',false);
      await page.locator('[data-filter=trash]').waitFor({state:'detached'});
      await page.locator('#libquery').fill('Личный заказ');
      await page.getByRole('link',{name:'Открыть Личный заказ',exact:true}).waitFor();
      await set('library',true);
      await page.waitForFunction(()=>document.documentElement.dataset.libraryPlugin==='ready').catch(async error=>{
        console.error(errors,await page.evaluate(()=>[document.documentElement.dataset.libraryPlugin,window.atlasPagePaused,document.querySelector('#atlasPausedDetail')?.textContent,window.atlasScope.sectionEnabled('trash')]));
        throw error;
      });
      await page.locator('#hub-pins').getByRole('link',{name:'Личный заказ'}).waitFor();
      assert.equal(await page.locator('#libquery').inputValue(),'Личный заказ');
      console.log('PASS independent registry sections, tasks without Library, no sections, recovery and draft');
    }else{
      await page.getByText('Библиотека отключена',{exact:true}).waitFor();
      assert.equal(await page.locator('#libresults').count(),0);
    }
    await page.evaluate(()=>{
      const id='shared-'+'a'.repeat(32);
      const hash=new URLSearchParams({target:'atlas://frame#board='+id+'&frame=s1'});
      if(window.atlasScope.projectLink(hash,[{board:id,state:'revoked'}])||
         window.atlasScope.projectLink(hash,[])||
         window.atlasScope.projectLink(hash,[{board:id}])!=='/index.html?item='+id+'#frame=s1')throw Error('Неверные права для ссылки');
    });
    await page.goto(host.origin+'/index.html?library&item=legacy#frame=s1');
    await page.waitForFunction(() => document.documentElement.dataset.canvasPlugin === 'ready' &&
      window.atlasCanvas.selection().id === 's1' && window.atlasCanvas.selection().page === 'Архитектура');
    assert.equal(await page.locator('.artifact-content').count(),0);
    assert.equal(await page.locator('.card').count(),2);
    await page.evaluate(async()=>{
      const next=structuredClone(data);
      next.screens[1].title='Правка черновика';
      await persistEditedPackage(next);
    });
    await page.goto(host.origin+'/index.html?item=legacy');
    await page.waitForFunction(()=>window.atlasCanvas?.selection()&&data?.screens[1]?.title==='Правка черновика');
    assert.equal((await host.api('items?id=legacy')).value.count,1);
    assert.deepEqual(errors,[]);
    console.log('PASS',engine,'library plugin, pins, page search, missing Canvas, filtered purge, independent multi-screen draft');
  } finally {
    await browser?.close();
    await host?.stop();
    await fs.rm(dir,{recursive:true,force:true});
  }
})().catch(error => { console.error(error); process.exitCode = 1; });
