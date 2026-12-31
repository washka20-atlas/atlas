const assert=require('node:assert/strict');
const path=require('node:path');
const engine=process.env.ATLAS_ENGINE||'webkit';
const browserType=require('./browser.cjs')[engine];

function fixture(){
  if(window!==window.top)return;
  const plugins=['library','tasks','canvas','artifacts','tools','team','discussions','notifications'].map(id=>({
    id:'atlas.'+id,name:id,enabled:true,installed:true,permissions:[],version:'1.0'
  }));
  for(const id of ['projects','screens','boards','inbox'])plugins.push({id:'atlas.'+id,name:id,enabled:true,installed:true,panel:'section',permissions:[],version:'1.0'});
  plugins.push({id:'local.export',name:'Экспорт <выделения>',version:'1.0',permissions:['selection.read'],
    installed:true,local:true,canRollback:true,enabled:true,actions:[{title:'Экспортировать',command:'export',places:['selection','palette']}]});
  for(const id of ['one','two'])plugins.push({id:'local.'+id,name:'Редактор '+id,version:'1.0',enabled:true,installed:true,local:true,
    editor:{extension:'abc'},permissions:[],actions:[{title:'Открыть файл',command:'open',places:['editor']}]});
  let layout={},mcpMode='on-demand',historyMiB=256,retained=['old.module'];
  const calls=[];
  window.pluginFixture={calls,plugins};
  const atlasPlugins={async postMessage(req){
    const {id,action}=req;
    calls.push(req);
    const plugin=plugins.find(p=>p.id===id);
    const other={};
    if(action==='set'){
      if(window.pluginFixture.fail)throw Error('Недоступно');
      plugin.enabled=req.enabled;
    }else if(action==='layout')layout={...layout,...req.layout};
    else if(action==='mcp')mcpMode=req.mode;
    else if(action==='history')historyMiB=req.maxMiB;
    else if(action==='erase'&&id==='old.module')retained=[];
    else if(action==='run')other.output='ok <img src=x>';
    else if(action==='choose')other.preview={id:'local.demo',name:'Проверка',version:'1.2',permissions:['selection.read'],token:'private'};
    else if(action==='install'&&req.token==='private')plugins.push({id:'local.demo',name:'Проверка',version:'1.2',installed:true,enabled:true,local:true});
    else if(action==='preset'){for(const item of plugins)item.enabled=req.ids.includes(item.id);layout={...layout,...req.layout};}
    else if(action!=='list')throw Error('Unexpected request');
    if(['preset','set'].includes(action)){
      const flags=Object.fromEntries(['tasks','team','discussions','notifications','assistants','backups','diagnostics','tools','lessons'].map(
        name=>[name,plugins.find(p=>p.id==='atlas.'+name)?.enabled??true]));
      window.atlasApplyServices(flags);
    }
    return structuredClone({plugins,retained,mcpMode,layout,historyMiB,secret:'never-share',...other});
  }};
  const atlasUpdates={postMessage(){dispatchEvent(new CustomEvent('atlas-update',{detail:{version:'0.5.4',automatic:true}}));}};
  Object.defineProperty(window,'webkit',{value:{messageHandlers:{atlasPlugins,atlasUpdates}}});
}

async function run(){
  const url=process.argv[2];
  await require('./clients.cjs').configuredLibrary(new URL(url).origin);
  const browser=await browserType.launch({executablePath:process.env.ATLAS_EXECUTABLE||undefined});
  try{
    const page=await browser.newPage({locale:'ru-RU',colorScheme:'dark',reducedMotion:'reduce',viewport:{width:1152,height:740}});
    const errors=[];
    page.on('pageerror',error=>errors.push(error.message));
    page.setDefaultTimeout(7500);
    await page.addInitScript(fixture);
    await page.goto(url);
    const prefs=page.locator('#atlasPreferences');
    const button=(area,name)=>area.getByRole('button',{name,exact:true});
    const nav=name=>button(prefs.getByRole('navigation'),name).click();
    const shot=async label=>{if(process.env.ATLAS_SHOTS)await page.screenshot({path:path.join(process.env.ATLAS_SHOTS,label+'.png')});};
    const choose=name=>prefs.getByRole('combobox',{name,exact:true});
    const input=page.locator('#libquery');
    const rail=page.locator('#hub-nav');
    await button(rail,'Все экраны').click();
    await page.locator('#hub-stream .hub-screens').waitFor();
    await page.evaluate(()=>dispatchEvent(new Event('atlas-plugins-open')));
    const toggle=async name=>prefs.getByRole('switch',{name,exact:true}).click();
    for(const [name,selector] of Object.entries({
      screens:'[data-nav=screens]',inbox:'[data-nav=inbox]',projects:'[data-nav=folder]',
      boards:'[data-filter=board]',artifacts:'[data-filter=artifact]',library:'[data-filter=trash]',
      tasks:'[data-nav=work]',discussions:'[data-nav=chat]'
    })){
      await toggle(name);
      await page.locator(selector).waitFor({state:'detached'});
      if(name==='screens')assert.equal(await page.locator('#hub-stream .hub-screens').count(),0);
      else assert.equal(await page.locator('#hub-stream .hub-screens').count(),1);
      await toggle(name);
      await page.locator(selector).waitFor({state:'attached'});
      assert.equal(await page.locator(selector).count(),1);
      assert.equal(await page.locator('#hub-stream .hub-screens').count(),1);
    }
    await button(prefs,'Сменить набор').click();
    await button(prefs,'Без плагинов').click();
    await button(prefs,'Применить набор').click();
    await page.locator('#hub-stream').getByText('Выберите разделы для работы.').waitFor({state:'attached'});
    assert.equal(await page.locator('#hub-nav button,#hub-kinds button').count(),0);
    await toggle('tasks');
    assert.equal(await page.locator('#hub-nav button').count(),1);
    assert.equal(await page.locator('#hub-nav [aria-current=page]').getAttribute('data-nav'),'work');
    for(const item of ['library','projects','artifacts','boards','team','discussions','canvas','screens','inbox','tools','local.export','local.one','local.two']){
      const name={'local.export':'Экспорт <выделения>','local.one':'Редактор one','local.two':'Редактор two'}[item]||item;
      await toggle(name);
    }
    await page.keyboard.press('Escape');
    await prefs.waitFor({state:'hidden'});
    await button(rail,'Проекты').click();
    await input.fill('Личная');
    await button(page.locator('#hub-tools'),'Настройки').click();
    await nav('Плагины');
    await prefs.getByText('Экспорт <выделения>',{exact:true}).waitFor();
    await shot('plugins');
    await button(prefs,'Удалить данные…').click();
    await button(prefs,'Отмена').click();
    assert.equal(await page.evaluate(()=>window.pluginFixture.calls.some(c=>c.action==='erase')),false);
    await button(prefs,'Удалить данные…').click();
    await button(prefs,'Удалить данные').click();
    await button(prefs,'Удалить данные…').waitFor({state:'detached'});
    assert.deepEqual(await page.evaluate(()=>window.pluginFixture.calls.filter(c=>c.action==='erase')),[{action:'erase',id:'old.module'}]);
    await page.evaluate(()=>{
      const plugin=window.pluginFixture.plugins.find(p=>p.id==='local.one');
      plugin.busy=plugin.cancellable=true;
      dispatchEvent(new Event('atlas-plugins-changed'));
    });
    await toggle('Редактор one');
    await button(prefs,'Отменить операцию и выключить').waitFor();
    await button(prefs,'Завершить и выключить').click();
    assert.equal(await page.evaluate(()=>window.pluginFixture.calls.filter(c=>c.id==='local.one').at(-1).disposition),'finish');
    await toggle('Редактор one');
    const control=prefs.getByRole('switch',{name:'Экспорт <выделения>'});
    await page.evaluate(()=>window.pluginFixture.fail=true);
    await control.click();
    await prefs.getByRole('alert').filter({hasText:'Недоступно'}).waitFor();
    assert.ok(await control.isChecked());
    await page.evaluate(()=>window.pluginFixture.fail=false);
    await control.click();assert.ok(!await control.isChecked());
    await control.click();assert.ok(await control.isChecked());
    await choose('Запуск MCP').selectOption('always');
    await choose('Место для истории правок').selectOption('512');
    await nav('Локальные');
    await button(prefs,'Загрузить с диска').click();
    await prefs.getByText('selection.read',{exact:true}).first().waitFor();
    assert.ok(!await page.evaluate(()=>window.pluginFixture.calls.some(c=>c.action==='install')));
    await button(prefs,'Установить').click();
    await prefs.getByText('Проверка',{exact:true}).waitFor();
    await nav('Рабочее пространство');
    await choose('Панель разделов').selectOption('right');
    await choose('Редактор для .abc').selectOption('local.two');
    await nav('Команды');
    await choose('Сочетание клавиш · Экспортировать').selectOption('Alt+Shift+K');
    const first=prefs.getByRole('combobox',{name:'Сочетание клавиш · Открыть файл'}).first();
    await first.selectOption('Alt+Shift+K');
    await prefs.getByRole('alert').filter({hasText:'Сочетание занято'}).waitFor();
    assert.equal(await first.inputValue(),'');
    await button(prefs,'Открыть файл').first().click();
    assert.equal(await page.evaluate(()=>window.pluginFixture.calls.filter(c=>c.action==='run').at(-1).id),'local.one');
    await button(prefs,'Открыть .abc').click();
    assert.equal(await page.evaluate(()=>window.pluginFixture.calls.filter(c=>c.action==='run').at(-1).id),'local.two');
    await nav('Плагины');
    assert.equal(await choose('Запуск MCP').inputValue(),'always');
    assert.equal(await choose('Место для истории правок').inputValue(),'512');
    await button(prefs,'Поделиться набором').click();
    const payload=await prefs.getByRole('textbox',{name:'Код набора'}).inputValue();
    assert.deepEqual(Object.keys(JSON.parse(payload)).sort(),['layout','plugins','version']);
    assert.ok(!/private|secret|never-share|editor|mcpMode|permission|shortcut/.test(payload));
    await button(prefs,'Назад').click();
    await button(prefs,'Сменить набор').click();
    await button(prefs,'Личное').click();
    await button(prefs,'Применить набор').click();
    await prefs.getByRole('switch',{name:'canvas'}).waitFor();
    assert.ok(!await prefs.getByRole('switch',{name:'canvas'}).isChecked());
    await button(prefs,'Получить набор').click();
    const incoming=prefs.getByRole('textbox',{name:'Код набора'});
    await incoming.fill('{"version":1,"plugins":["../invalid"]}');
    await button(prefs,'Проверить состав').click();
    await prefs.getByRole('alert').filter({hasText:'Неверный формат'}).waitFor();
    const dirty=JSON.parse(payload);
    dirty.layout.permissions=['document.write'];dirty.layout.shortcuts={'local.export:export':'Alt+Shift+X'};
    await incoming.fill(JSON.stringify(dirty));
    await button(prefs,'Проверить состав').click();
    assert.ok(!await page.evaluate(()=>window.pluginFixture.plugins.find(p=>p.id==='atlas.canvas').enabled));
    await button(prefs,'Применить набор').click();
    assert.deepEqual(await page.evaluate(()=>Object.keys(window.pluginFixture.calls.filter(c=>c.action==='preset').at(-1).layout).sort()),['density','order','side']);
    await nav('Обновления');
    await prefs.getByText('0.5.4',{exact:true}).waitFor();
    assert.equal(await page.locator('dialog[open]').count(),1);
    await page.keyboard.press('Escape');
    await prefs.waitFor({state:'hidden'});
    assert.equal(await input.inputValue(),'Личная');
    await input.fill('');
    await page.getByRole('link',{name:'Открыть Личная доска',exact:true}).click();
    await page.locator('#atlasBar').waitFor();
    const draft=page.locator('#findScreen');
    await draft.fill('Библиотека');
    await page.locator('#minus').click();
    const viewport=()=>page.evaluate(()=>({camera:{...camera},selection:window.atlasCanvas.selection().ids}));
    const initial=await viewport();
    await page.evaluate(()=>dispatchEvent(new Event('atlas-plugins-open')));
    await prefs.getByText('Экспорт <выделения>',{exact:true}).waitFor();
    await toggle('Экспорт <выделения>');await toggle('Экспорт <выделения>');
    await page.keyboard.press('Escape');
    await prefs.waitFor({state:'hidden'});
    assert.deepEqual(await viewport(),initial);assert.equal(await draft.inputValue(),'Библиотека');
    await page.evaluate(()=>dispatchEvent(new Event('atlas-plugins-open')));
    await page.setViewportSize({width:390,height:700});
    await shot('narrow');
    assert.ok(await prefs.evaluate(d=>[d,d.querySelector('form')].every(n=>n.scrollWidth<=n.clientWidth)));
    await page.keyboard.press('Escape');
    await prefs.waitFor({state:'hidden'});
    assert.deepEqual(errors,[]);
    console.log('PASS plugin manager, recoverable failure, review before install, presets, editor, MCP, library and canvas');
  }finally{await browser.close();}
}
run().catch(error=>{console.error(error);process.exitCode=1;});
