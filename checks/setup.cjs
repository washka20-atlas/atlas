// Fresh, temporary desktop profile supplied by checks/suite.py.
const assert=require('node:assert/strict');
const http=require('node:http');
const {once}=require('node:events');
const path=require('node:path');
const engine=process.env.ATLAS_ENGINE||'chromium';
const web=require(process.env.ATLAS_PLAYWRIGHT||'playwright')[engine];

async function run(){
  const url=process.argv[2];
  const browser=await web.launch(engine==='webkit'?{}:{executablePath:process.env.ATLAS_EXECUTABLE});
  const page=await browser.newPage({locale:'ru-RU',viewport:{width:1180,height:738}});
  const calls=[],errors=[];
  const provider=http.createServer(async(req,res)=>{
    const chunks=[];
    for await(const data of req)chunks.push(data);
    if(req.url.endsWith('/chat/completions'))calls.push(JSON.parse(Buffer.concat(chunks).toString()));
    res.writeHead(200,{'Content-Type':'application/json'});
    const content=JSON.stringify({goal:'team',route:'private',helper:'later',theme:'dark'});
    res.end(JSON.stringify(req.url.endsWith('/models')?{data:[{id:'local-test'}]}:{choices:[{message:{content},finish_reason:'stop'}]}));
  });
  const panel=page.locator('#atlasSetup');
  const step=key=>panel.locator('[data-step="'+key+'"]');
  const click=key=>step(key).click();
  const heading=name=>panel.getByRole('heading',{name,exact:true}).waitFor();
  const shot=async label=>{
    if(process.env.ATLAS_SHOTS)await page.screenshot({path:path.join(process.env.ATLAS_SHOTS,engine+'-'+label+'.png'),animations:'disabled'});
  };
  const language=mode=>panel.locator('[data-atlas-language]').selectOption(mode);
  async function english(){
    const untranslated=await panel.evaluate(root=>{
      const all=[];
      for(const el of root.querySelectorAll('*')){
        if(el.closest('[data-no-i18n]'))continue;
        all.push(...Array.from(el.childNodes).filter(node=>node.nodeType===3).map(node=>node.data));
        all.push(...['aria-label','title','placeholder'].map(attr=>el.getAttribute(attr)||''));
      }
      return all.map(s=>s.trim()).filter(s=>/[А-ЯЁа-яё]/.test(s));
    });
    assert.deepEqual(untranslated,[]);
  }
  page.setDefaultTimeout(10000);
  page.on('pageerror',err=>errors.push(err.message));
  page.on('request',req=>{if(new URL(req.url()).origin!==new URL(url).origin&&!req.url().startsWith('data:'))errors.push('Unexpected request');});
  try{
    provider.listen(0,'127.0.0.1');await once(provider,'listening');
    await page.goto(url);await heading('Как будете работать?');
    await shot('welcome');
    await page.keyboard.press('Escape');await heading('Как будете работать?');
    await language('en');await heading('How will you work?');
    await english();await shot('start-en');await click('advisor');await english();
    await click('sample:0');await click('external');await english();await click('back');
    await click('back');await click('next');await english();
    await click('theme:dark');assert.equal(await page.locator('html').getAttribute('data-atlas-color'),'dark');
    await click('theme:auto');await click('back');await language('ru');
    await click('goal:join');await click('next');await click('join');
    const wire=page.locator('#atlasConnect');
    await wire.getByText('Вставьте ссылку от владельца').waitFor();
    await wire.getByRole('button',{name:'Отмена',exact:true}).click();
    await wire.waitFor({state:'hidden'});await click('back');
    await click('advisor');await panel.locator('#wish').fill('atlas://invite/example');await click('external');
    await panel.getByRole('alert').filter({hasText:'Уберите ссылки'}).waitFor();
    await click('sample:0');await click('external');
    await panel.locator('#intro-json').fill('{"goal":"solo","run":"date"}');await click('parse');
    await panel.getByRole('alert').filter({hasText:'Неизвестный параметр'}).waitFor();
    await panel.locator('#intro-json').fill('{"goal":"solo","helper":"local","theme":"dark"}');await click('parse');
    await heading('Проверьте предложение');await shot('proposal');
    assert.equal(calls.length,0);
    await click('edit');await click('advisor');await click('add');
    const prefs=page.locator('#atlasPreferences');
    await prefs.getByRole('button',{name:/Внешний API/}).click();
    await prefs.getByLabel('Имя в обсуждениях',{exact:true}).fill('Проверка');
    await prefs.getByLabel('Адрес сервиса',{exact:true}).fill('http://127.0.0.1:'+provider.address().port+'/v1');
    const model=prefs.getByRole('combobox',{name:'Модель',exact:true});
    await prefs.getByRole('button',{name:'Обновить список'}).click();
    await model.selectOption('local-test');
    assert.equal(await model.inputValue(),'local-test');
    assert.equal(await prefs.getByRole('textbox',{name:'Модель',exact:true}).count(),0);
    await shot('model-list');
    await prefs.getByRole('button',{name:'Добавить помощника',exact:true}).click();
    await prefs.getByText('Подключение сохранено').waitFor();
    await prefs.getByRole('button',{name:'Закрыть',exact:true}).click();
    await prefs.waitFor({state:'hidden'});
    await click('sample:1');await click('prepare');await heading('Проверьте запрос');
    assert.equal(calls.length,0);
    await click('back');await click('sample:0');await click('prepare');
    await click('confirm');await heading('Проверьте предложение');
    assert.equal(calls.length,1);assert.match(calls[0].messages[0].content,/Работаю один/);
    await click('accept');await heading('Как связать два Mac?');
    assert.equal(await step('route:private').getAttribute('aria-pressed'),'true');
    await click('route:relay');await click('configure');
    await prefs.getByText('Одноразовый код владельца',{exact:true}).first().waitFor();
    await prefs.getByRole('button',{name:'Закрыть',exact:true}).click();await prefs.waitFor({state:'hidden'});
    await click('route:internet');await shot('internet');
    await click('configure');
    await panel.getByRole('alert').filter({hasText:'Разрешите пробную связь'}).waitFor();
    assert.equal(await panel.locator('[data-bool="optin"]').isChecked(),false);
    await click('defer');await heading('Добавить помощника?');
    let release;
    const pending=new Promise(resolve=>{release=resolve;});
    const saveLanguage=async route=>{
      const data=route.request().postDataJSON();
      if(data?.action==='profile'&&data.language==='en')await pending;
      await route.continue();
    };
    await page.route('**/api/team',saveLanguage);
    try{await language('en');await english();await language('ru');}
    finally{release();}
    await click('helper:local');
    await page.waitForFunction(async()=> (await window.atlasHost.api('intro')).value?.helper==='local');
    await page.unroute('**/api/team',saveLanguage);
    assert.equal(await page.evaluate(async()=> (await window.atlasHost.api('team',{action:'settings'})).profile.language),'ru');
    await page.reload();await heading('Добавить помощника?');
    assert.equal(await step('helper:local').getAttribute('aria-pressed'),'true');
    await click('add');await prefs.getByLabel('Адрес локального сервиса').waitFor();
    await prefs.getByRole('button',{name:/Внешний API/}).click();
    await prefs.getByLabel('Имя в обсуждениях',{exact:true}).fill('Другой помощник');
    await prefs.getByLabel('Адрес сервиса',{exact:true}).fill('http://127.0.0.1:'+provider.address().port+'/v1');
    await prefs.getByRole('button',{name:'Обновить список'}).click();
    await prefs.getByRole('combobox',{name:'Модель',exact:true}).selectOption('local-test');
    await prefs.getByRole('button',{name:'Добавить помощника',exact:true}).click();
    await prefs.getByText('Подключение сохранено').waitFor();
    await prefs.getByRole('button',{name:'Закрыть',exact:true}).click();await prefs.waitFor({state:'hidden'});
    await panel.locator('[data-step="helper:api"][aria-pressed=true]').waitFor();
    await step('next').waitFor();
    await click('helper:later');await click('next');await heading('Всё верно?');
    await click('begin');await heading('Помогите Лене выбрать кнопку');
    await panel.locator('[data-lesson="setup"]').click();
    await language('en');await english();
    await panel.locator('[data-bool="noMotion"]').check();
    await click('begin');await heading('Help Lena choose a button');
    for(const action of ['compare','aim','place','post','ask','choose','select:0','finish']){
      await panel.locator('[data-lesson="'+action+'"]').click();await english();
    }
    await heading('You’re ready.');await click('result');await english();
    await panel.getByText('The votes differ. The question stays open.').waitFor();
    await shot('result-en');
    await click('home');await panel.waitFor({state:'hidden'});
    const {value}=await page.evaluate(()=>window.atlasHost.api('intro'));
    assert.equal(value.result.team,true);
    assert.equal(value.result.choice,0);
    assert.doesNotMatch(JSON.stringify(value),/atlas:|localhost|Проверка|Работаю один/);
    assert.deepEqual(errors,[]);
    console.log('PASS real settings, pairing dialog, external plan validation, consent, loopback model and deferred connection');
  }finally{provider.close();await browser.close()}
}
run().catch(error=>{console.error(error);process.exitCode=1});
