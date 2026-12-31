const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const {execFileSync} = require('node:child_process');
const {pathToFileURL} = require('node:url');
const engine = process.env.ATLAS_ENGINE || 'chromium';
const browserType = require('./browser.cjs')[engine];
const root = path.resolve(__dirname, '..');

const byRole = (scope,role,name) => scope.getByRole(role,{name,exact:true});
const button = (scope,name) => byRole(scope,'button',name);
const select = (scope,name) => byRole(scope,'combobox',name);
const shot = async (page,label) => {
  if(!process.env.ATLAS_SHOTS)return;
  await page.waitForFunction(()=>!document.documentElement.classList.contains('atlas-loading')&&document.fonts.status==='loaded');
  await page.screenshot({path:path.join(process.env.ATLAS_SHOTS,engine+'-'+label+'.png'),animations:'disabled'});
};
function watch(page){
  const errors=[];
  page.on('pageerror',err=>errors.push(err.message));
  page.on('request',req=>{if(/^https?:/.test(req.url()))errors.push('External request');});
  page.setDefaultTimeout(7500);
  return errors;
}

async function home(browser,web){
  const page=await browser.newPage({locale:'en-US',viewport:{width:1440,height:940},reducedMotion:'reduce'});
  const errors=watch(page);
  await page.goto(pathToFileURL(path.join(web,'library.html')).href);
  await page.locator('#libnew').waitFor();
  await shot(page,'welcome-en');
  assert.equal(await page.locator('html').getAttribute('lang'),'en');
  await byRole(page,'navigation','Workspace').waitFor();
  await byRole(page,'heading','Projects').waitFor();
  await byRole(page,'link','Open Three live tools').waitFor();
  await byRole(page,'link','Open Personal canvas').waitFor();
  await byRole(page,'link','Open Notebook').waitFor();
  const bar=page.locator('.libbar');
  await select(bar,'Theme').selectOption('dark');
  await page.locator('html[data-atlas-color=dark]').waitFor();
  const search=byRole(page,'searchbox','Search by name');
  await search.fill('/create');
  await page.locator('#hub-hits').getByText('Create canvas',{exact:true}).waitFor();
  await select(bar,'Interface language').selectOption('ru');
  await byRole(page,'navigation','Рабочее пространство').waitFor();
  assert.equal(await search.count(),0);
  assert.equal(await page.locator('#libquery').inputValue(),'/create');
  await select(bar,'Язык интерфейса').selectOption('en');
  await search.fill('');
  await search.fill('stopwatch');
  await byRole(page.locator('#hub-hits'),'link','Stopwatch Screen · 02 · Three live tools').waitFor();
  await search.fill('');
  await page.reload();
  await select(bar,'Interface language').waitFor();
  assert.equal(await select(bar,'Interface language').inputValue(),'en');
  assert.equal(await select(bar,'Theme').inputValue(),'dark');
  for(const width of [760,390,320]){
    await page.setViewportSize({width,height:844});
    assert.ok(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth),'layout '+width);
    for(const control of [select(bar,'Theme'),select(bar,'Interface language'),button(page,'Create canvas')]){
      const box=await control.boundingBox();
      assert.ok(box && box.x>=0 && box.x+box.width<=width,'toolbar '+width);
    }
    await shot(page,'welcome-en-'+width);
  }
  await select(bar,'Interface language').selectOption('ru');
  await byRole(page,'heading','Проекты').waitFor();
  await shot(page,'welcome-ru-320');
  await select(bar,'Язык интерфейса').selectOption('en');
  await page.setViewportSize({width:1280,height:840});
  await button(page,'Create canvas').click();
  const dialog=page.locator('#libdialog');
  await dialog.getByLabel('Name',{exact:true}).fill('Сохранить');
  await button(dialog,'Create').click();
  await page.locator('#empty').waitFor();
  assert.equal(await page.locator('#projectname').textContent(),'Сохранить');
  await page.locator('#files').setInputFiles({
    name:'one.html',mimeType:'text/html',
    buffer:Buffer.from('<title>Комментарии</title><textarea aria-label="Заметка">Сохранить</textarea>')
  });
  const card=page.locator('.card[data-id="one"]');
  await card.waitFor();
  assert.equal(await card.locator('.handle b').textContent(),'Комментарии');
  await button(page.locator('#nav'),'Комментарии').waitFor();
  await button(page,'Library').click();
  await byRole(page,'link','Continue · Сохранить').waitFor();
  assert.equal(await page.locator('.libmeta strong').filter({hasText:/^Сохранить$/}).count(),1);
  await shot(page,'home-en');
  const shared='shared-'+'a'.repeat(32);
  await page.evaluate(async id=>{
    const pkg={schema:1,key:id,name:'Тест',files:{'one.html':'<p>First</p>'},screens:[{id:'one',file:'one.html'}]};
    await entryIO('put',{id,title:'Тест',count:1,kind:'board',package:pkg,time:Date.now()});
  },shared);
  await page.goto(pathToFileURL(path.join(web,'index.html')).href+'?item='+shared+'#frame=late');
  await page.getByText('Waiting for the linked screen to sync.',{exact:true}).waitFor();
  await page.evaluate(()=>{
    const update=structuredClone(data);
    update.screens.push({id:'late',page:'Second',file:'late.html'});
    update.files['late.html']='<title>Second</title>';
    loadBoard(update,normalize(update));
  });
  await page.waitForFunction(()=>window.atlasCanvas.selection().id==='late');
  assert.equal(await page.evaluate(()=>window.atlasCanvas.selection().page),'Second');
  await page.evaluate(()=>{
    window.atlasCanvas.focus('one');
    loadBoard(data,normalize(data));
  });
  assert.equal(await page.evaluate(()=>window.atlasCanvas.selection().id),'one');
  assert.deepEqual(errors,[]);
  await page.close();
}

async function canvas(browser,web){
  const page=await browser.newPage({locale:'ru-RU',reducedMotion:'reduce',viewport:{width:1280,height:840}});
  const errors=watch(page);
  const local=pathToFileURL(path.join(web,'examples/live.html')).href;
  await page.goto(local+'#frame=estimate');
  await page.waitForFunction(()=>window.atlasCanvas?.selection().id==='estimate');
  const menu=page.locator('.menu');
  await menu.locator('summary').click();
  await select(menu,'Язык интерфейса').selectOption('en');
  await select(menu,'Interface language').waitFor();
  await button(page.locator('#nav'),'Estimate').waitFor();
  assert.equal(await page.locator('#projectname').textContent(),'Three live tools');
  await page.locator('.flowlabel').filter({hasText:'Tools'}).waitFor();
  if(await menu.evaluate(n=>n.open))await menu.locator('summary').click();
  const card=page.locator('.card[data-id="estimate"]');
  await card.locator('.run-inline').click();
  const live=card.frameLocator('iframe.live-frame');
  const qty=live.getByLabel('Quantity');
  await qty.fill('9');
  assert.equal(await qty.evaluate(node=>{try{void node.ownerDocument.defaultView.parent.atlasLanguage;return true;}catch{return false;}}),false);
  await page.evaluate(()=>{
    window.beforeLocale={frame:document.querySelector('iframe.live-frame'),view:document.querySelector('#world').style.transform};
    window.changes=[];
    window.addEventListener('atlas-language',event=>window.changes.push(event.detail));
  });
  await card.locator('.expand').click();
  await button(page,'Back to canvas').waitFor();
  await page.evaluate(()=>window.atlasLanguage.set('ru'));
  await button(page,'На холст').waitFor();
  assert.equal(await page.locator('#ptitle').textContent(),'Смета');
  assert.equal(await live.getByLabel('Количество').inputValue(),'9');
  await page.evaluate(()=>window.atlasLanguage.set('en'));
  await button(page,'Back to canvas').click();
  assert.equal(await qty.inputValue(),'9');
  assert.equal(await page.evaluate(()=>window.beforeLocale.frame===document.querySelector('iframe.live-frame')&&window.beforeLocale.view===document.querySelector('#world').style.transform),true);
  assert.deepEqual(await page.evaluate(()=>window.changes),[{mode:'ru',lang:'ru'},{mode:'en',lang:'en'}]);
  await shot(page,'canvas-en');
  await page.goto(local+'#frame=note');
  const note=page.locator('.card[data-id="note"]');
  await note.locator('.run-inline').click();
  const notebook=note.frameLocator('iframe.live-frame');
  const draft=notebook.getByLabel('Note text');
  await draft.fill('Сохранить · Комментарии');
  await notebook.getByText('Saved',{exact:true}).waitFor();
  await page.evaluate(()=>window.atlasLanguage.set('ru'));
  await notebook.getByText('Сохранено',{exact:true}).waitFor();
  assert.equal(await notebook.getByLabel('Текст заметки').inputValue(),'Сохранить · Комментарии');
  await page.evaluate(()=>window.atlasLanguage.set('en'));
  await menu.locator('summary').click();
  const download=page.waitForEvent('download');
  await button(menu,'Download HTML for presentation').click();
  const copy=path.join(web,'standalone.html');
  await (await download).saveAs(copy);
  await page.goto(pathToFileURL(copy).href);
  await page.locator('.card[data-id="estimate"]').waitFor();
  assert.equal(await page.locator('#libraryHome').count(),0);
  assert.equal(await page.locator('script[src]').count(),0);
  await page.evaluate(()=>window.atlasLanguage.set('en'));
  await button(page,'Add screens').waitFor();
  await button(page.locator('#nav'),'Смета').waitFor();
  await page.evaluate(()=>window.atlasLanguage.set('system'));
  await button(page,'Добавить экраны').waitFor();
  const compare=encodeURIComponent(JSON.stringify(['note','estimate']));
  await page.goto(local+'#compare='+compare);
  const panes=page.locator('#comparePanes select');
  await page.locator('#compareView[open]').waitFor();
  assert.deepEqual(await panes.evaluateAll(nodes=>nodes.map(n=>n.value)),['note','estimate']);
  await page.evaluate(()=>window.atlasLanguage.set('en'));
  await select(page.locator('#compareView'),'Right · screen').waitFor();
  await page.keyboard.press('Escape');
  await page.locator('#compareView').waitFor({state:'hidden'});
  await page.goto(local+'#frame=watch');
  await page.waitForFunction(()=>window.atlasCanvas.selection().id==='watch');
  assert.deepEqual(errors,[]);
  await page.close();
}

async function sampleIdentity(browser,web){
  const page=await browser.newPage({locale:'en-US',viewport:{width:1360,height:840},reducedMotion:'reduce'});
  const errors=watch(page);
  const local=file=>pathToFileURL(path.join(web,file)).href;
  const example=path.join(web,'examples/live.html');
  await page.goto(local('index.html')+'#frame=library');
  await button(page.locator('#nav'),'Publication details').waitFor();
  await page.locator('.sectionlabel').filter({hasText:'Catalog'}).waitFor();
  const preview=page.frameLocator('.card[data-id="library"] iframe');
  await preview.getByRole('heading',{name:'Graphics and color'}).waitFor();
  await page.evaluate(()=>window.atlasLanguage.set('ru'));
  await preview.getByRole('heading',{name:'Графика и цвет'}).waitFor();
  await page.evaluate(()=>window.atlasLanguage.set('en'));
  await button(page.locator('#nav'),'Saved').waitFor();
  await page.goto(local('examples/live.html')+'#frame=watch');
  const watchCard=page.locator('.card[data-id="watch"]');
  await watchCard.locator('.run-inline').click();
  const live=watchCard.frameLocator('iframe.live-frame');
  await button(live,'Start').press('Enter');
  await button(live,'Pause').waitFor();
  const handle=await live.locator('#clock').elementHandle();
  await page.evaluate(()=>window.atlasLanguage.set('ru'));
  await live.getByText(/^00:0[1-9]\./).waitFor();
  await button(live,'Пауза').press('Enter');
  const elapsed=await handle.innerText();
  await page.evaluate(()=>window.atlasLanguage.set('en'));
  await button(live,'Start').waitFor();
  assert.equal(await handle.innerText(),elapsed);
  await button(live,'Reset').press('Enter');
  assert.equal(await handle.innerText(),'00:00.0');
  const changed=path.join(web,'edited/examples');
  await fs.mkdir(changed,{recursive:true});
  const source=await fs.readFile(example,'utf8');
  const edited=source.replace('Напишите идею…','Пользовательская подсказка');
  assert.notEqual(edited,source);
  await fs.writeFile(path.join(changed,'live.html'),edited);
  await page.goto(local('edited/examples/live.html'));
  await button(page.locator('#nav'),'Смета').waitFor();
  await page.frameLocator('.card[data-id="note"] iframe').getByPlaceholder('Пользовательская подсказка').waitFor();
  await page.goto(local('library.html'));
  await byRole(page,'link','Open Estimate').click();
  await page.frameLocator('.artifact-content iframe').getByLabel('Quantity').waitFor();
  await page.goto(local('library.html'));
  await byRole(page,'link','Open Three live tools').waitFor();
  const library=page.locator('#libresults');
  const more=library.locator('[data-key="disk:examples/live.html"]');
  await more.locator('summary').click();
  await button(more,'Rename').click();
  const form=page.locator('#libdialog');
  await form.getByLabel('Name',{exact:true}).fill('Сохранить');
  await button(form,'Save').click();
  await byRole(library,'link','Open Сохранить').click();
  await button(page.locator('#nav'),'Смета').waitFor();
  await page.waitForFunction(()=>document.querySelector('#projectname').textContent==='Сохранить');
  await page.goto(local('library.html'));
  await page.locator('#libfiles').setInputFiles(example);
  await byRole(library,'link','Open Три живых инструмента').click();
  await button(page.locator('#nav'),'Смета').waitFor();
  await page.frameLocator('.card[data-id="estimate"] iframe').getByLabel('Количество').waitFor();
  assert.equal(await page.locator('#projectname').textContent(),'Три живых инструмента');
  await page.goto(local('library.html'));
  const result=page.locator('#hub-hits');
  await page.locator('#libquery').waitFor();
  await page.evaluate(()=>window.dispatchEvent(new CustomEvent('atlas-dashboard',{detail:{
    inbox:[],jobs:[],projects:[],activity:[
      {kind:'vote',title:'Выбран вариант · Сохранить',source:'Название проекта'},
      {kind:'message',title:'Выбран вариант · Сохранить',source:'Название проекта'}
    ]
  }})));
  await page.locator('#libquery').fill('Variant selected');
  await result.getByText('Variant selected · Сохранить',{exact:true}).waitFor();
  await page.locator('#libquery').fill('Сохранить');
  await result.getByText('Выбран вариант · Сохранить',{exact:true}).waitFor();
  assert.deepEqual(errors,[]);
  await page.close();
}

(async()=>{
  const web=await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(),'atlas-locale-')));
  let browser;
  try{
    for(const file of ['index.html','examples','ui','library.html','library.css','library.js','catalog.py']){
      await fs.cp(path.join(root,file),path.join(web,file),{recursive:true});
    }
    const words=JSON.parse(await fs.readFile(path.join(web,'ui/english.json'),'utf8'));
    const runtime=await fs.readFile(path.join(web,'ui/locale.js'),'utf8');
    for(const file of ['index.html','examples/live.html']){
      const content=await fs.readFile(path.join(web,file),'utf8');
      const embedded=content.split('<script id="atlas-english" type="application/json">')[1].split('</script>')[0];
      assert.deepEqual(JSON.parse(embedded),words,'Regenerate '+file+' with ui/locale.py and bridge.py pack');
      assert.ok(content.includes('<script id="atlas-language">'+runtime+'</script>'));
    }
    execFileSync(process.env.ATLAS_PYTHON||'python3',['-B',path.join(web,'catalog.py')]);
    browser=await browserType.launch({headless:true,executablePath:process.env.ATLAS_EXECUTABLE||undefined});
    await home(browser,web);
    await canvas(browser,web);
    await sampleIdentity(browser,web);
    console.log('PASS Atlas locales, isolated content, theme, links and standalone HTML ('+engine+')');
  } finally {
    await browser?.close();
    await fs.rm(web,{recursive:true,force:true});
  }
})().catch(err=>{console.error(err);process.exitCode=1;});
