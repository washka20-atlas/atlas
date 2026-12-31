'use strict';
const assert=require('node:assert/strict');
const fs=require('node:fs/promises');
const {randomUUID}=require('node:crypto');
const path=require('node:path');
const {client,configuredLibrary}=require('./clients.cjs');
const pw=require('./browser.cjs');

(async()=>{
  const engine=process.env.ATLAS_ENGINE||'chromium';
  const dir=await fs.mkdtemp(path.join(process.env.ATLAS_CHECK_DIR||require('node:os').tmpdir(),'backups-'));
  let host,browser;
  try {
    host=await client(dir);
    await configuredLibrary(host.origin);
    const id=randomUUID(),title='Согласование заказа и возврат к черновику <img>';
    const item={id,kind:'board',title,time:Date.now(),count:1,
      package:{schema:1,key:id,name:title,screens:[{id:'one',file:'one.html'}],
        files:{'one.html':'<title>Заказ</title><p>Проверьте адрес</p>'}}};
    await host.api('items?id='+id,{rev:0,value:item});
    browser=await pw[engine].launch({headless:true,executablePath:process.env.ATLAS_EXECUTABLE||undefined});
    const page=await browser.newPage({locale:'ru-RU',colorScheme:'dark',viewport:{width:1280,height:840}});
    const errors=[];
    page.on('pageerror',error=>errors.push(error.message));
    const modal=page.locator('#atlasPreferences');
    const button=name=>modal.getByRole('button',{name,exact:true});
    const auto=modal.getByRole('switch',{name:'Создавать автоматически',exact:true});
    const before=modal.getByRole('switch',{name:'Перед изменениями от ИИ',exact:true});
    const combo=name=>modal.getByRole('combobox',{name,exact:true});
    const ready=async()=>{
      await page.locator('#atlasPreferences:not([aria-busy]) .ap-backups input:enabled').first().waitFor();
      return host.api('backups');
    };
    const screen=async name=>{
      const size=await modal.locator('form').evaluate(f=>f.scrollWidth-f.clientWidth);
      assert.ok(size<=1,name+' overflows: '+size);
      if(process.env.ATLAS_SHOTS)await page.screenshot({path:path.join(process.env.ATLAS_SHOTS,engine+'-backups-'+name+'.png')});
    };
    async function open(){
      await page.locator('#hub-profile').click();
      const search=modal.getByRole('searchbox');
      await search.fill('автокоп');
      await button('Уведомления и данные').click();
      await ready();
    }
    await page.goto(host.origin+'/library.html');
    await open();
    assert.equal(await auto.isChecked(),false);
    assert.equal(await before.isVisible(),false);
    await auto.check();
    await button('Все копии (1)').waitFor();
    assert.equal((await ready()).enabled,true);
    await combo('Интервал').selectOption('5');
    assert.equal((await ready()).interval,5);
    await combo('Хранить копий').selectOption('20');
    assert.equal((await ready()).limit,20);
    await before.uncheck();
    assert.equal((await ready()).beforeAI,false);
    assert.doesNotMatch(await modal.locator('.ap-backup-meta small').innerText(),/^0\s/);
    await screen('on');
    await button('Закрыть').click();
    await modal.waitFor({state:'hidden'});
    await page.reload();
    await open();
    assert.equal(await auto.isChecked(),true);
    assert.equal(await before.isChecked(),false);
    assert.equal(await combo('Интервал').inputValue(),'5');
    const active=await ready();
    await host.api('backups',{action:'configure',revision:active.revision,enabled:false,
      interval:active.interval,limit:active.limit,beforeAI:active.beforeAI});
    await combo('Интервал').selectOption('30');
    await modal.getByText('Копирование настроено в другом окне. Проверьте текущие значения.').waitFor();
    assert.equal(await auto.isChecked(),false);
    assert.equal((await ready()).interval,5);
    await auto.check();
    await before.waitFor();
    await ready();
    await auto.uncheck();
    await before.waitFor({state:'hidden'});
    assert.equal((await ready()).count,1);
    await button('Создать сейчас').click();
    await button('Все копии (2)').waitFor();
    const status=await ready();
    assert.equal(status.enabled,false);
    assert.equal(status.copies[0].kind,'manual');
    await button('Все копии (2)').click();
    const list=modal.locator('#ap-backup-list');
    await list.waitFor();
    assert.equal(await list.getByRole('button',{name:'Восстановить'}).count(),2);
    assert.equal(await list.locator('img').count(),0);
    await page.setViewportSize({width:390,height:810});
    await page.emulateMedia({colorScheme:'light',reducedMotion:'reduce'});
    await screen('off');
    const latest=list.getByRole('button',{name:'Восстановить',exact:true}).first();
    await latest.click();
    await button('Отмена').click();
    assert.equal((await host.api('items')).length,1);
    await latest.click();
    await button('Восстановить копию').click();
    await page.waitForURL(/index\.html\?item=/);
    const copy=new URL(page.url()).searchParams.get('item');
    assert.notEqual(copy,id);
    await page.locator('#world .card').first().waitFor();
    assert.equal((await host.api('items')).length,2);
    assert.deepEqual((await host.api('items?id='+id)).value,item);
    assert.deepEqual(errors,[]);
    console.log('PASS backups: search, first automatic snapshot, intervals, manual while disabled, restart, narrow view, cancel and separate restore');
  } finally {
    if(browser)await browser.close();
    if(host)await host.stop();
    await fs.rm(dir,{recursive:true,force:true});
  }
})().catch(error=>{console.error(error);process.exitCode=1;});
