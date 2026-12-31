const assert=require('node:assert/strict');
const fs=require('node:fs/promises');
const path=require('node:path');
const {client,configuredLibrary}=require('./clients.cjs');
const pw=require('./browser.cjs')[process.env.ATLAS_ENGINE||'webkit'];

function native(){
  if(window!==window.top)return;
  const plugins=['dev.notes','dev.cards','dev.untrusted'].map(id=>({
    id,name:id,version:'1.0',installed:false,enabled:false,trusted:id!=='dev.untrusted',permissions:['document.read']
  }));
  for(const p of plugins.slice(0,2)){
    p.editor={extension:'note',language:'text'};
    p.actions=[{title:'Открыть файл',command:'note.edit',places:['editor']}];
  }
  plugins[1].local=plugins[1].installed=true;plugins[1].trusted=false;
  window.calls=[];
  const atlasPlugins={async postMessage(request){
    if(request.action==='installMissing'){
      window.calls.push(request);
      for(const entry of plugins)if(request.ids.includes(entry.id))entry.installed=entry.enabled=true;
    }else if(request.action==='editElement'){
      window.editorRequest=request;
      const {id,screen}=request;
      window.original=window.atlasCanvas.pluginDocument(screen,id);
      window.saveDocument=text=>window.atlasCanvas.savePluginDocument(screen,id,window.original.text,text,window.original.revision);
      return {opened:true};
    }else if(request.action!=='list')throw Error('Unexpected request');
    return structuredClone({plugins});
  }};
  Object.defineProperty(window,'webkit',{value:{messageHandlers:{atlasPlugins}}});
}
async function run(){
  const root=await fs.mkdtemp(path.join(process.env.ATLAS_CHECK_DIR,'missing-'));
  const server=await client(root);
  const browser=await pw.launch({executablePath:process.env.ATLAS_EXECUTABLE||undefined});
  try{
    await configuredLibrary(server.origin);
    const files={},screens=[];
    for(const [id,plugin] of [['one','dev.notes'],['two','dev.cards'],['three','dev.unknown'],['four','dev.untrusted']]){
      const file=id+'.html',original='originals/'+id+'.note';
      files[file]=id==='two'?'':'<p id="saved">Исследование</p><script>document.body.innerText="BAD"</script><img src="https://invalid.example/probe" onerror="alert(1)">';
      files[original]=id==='one'?'data:text/plain;base64,ZW1wdHk=':'Исходник '+id;
      screens.push({id,title:'Заметка '+id,plugin,original,file,width:680,height:400,page:id==='four'?'Скрытая':'План'});
    }
    screens.push({id:'side',title:'Рядом',file:'side.html',page:'План',width:680,height:400});
    files['side.html']='<p>Сосед</p>';
    const pkg={schema:1,key:'missing',name:'Исследование',screens,files,pages:['План','Скрытая']};
    await server.api('items?id=missing',{rev:0,value:{id:pkg.key,title:pkg.name,kind:'board',count:screens.length,time:Date.now(),package:pkg}});
    const page=await browser.newPage({locale:'ru-RU',viewport:{width:1366,height:840},reducedMotion:'reduce'});
    page.setDefaultTimeout(7500);
    const errors=[];
    page.on('pageerror',e=>errors.push(e.message));
    await page.route('https://invalid.example/**',r=>{errors.push('external');return r.abort();});
    await page.addInitScript(native);
    await page.goto(server.origin+'/index.html?item=missing');
    const card=id=>page.locator('.card[data-id="'+id+'"]');
    const menu=async id=>page.locator('.navscreen[data-id="'+id+'"]').click({button:'right'});
    const button=(area,name)=>area.getByRole('button',{name,exact:true});
    const modal=page.locator('#pluginRequirements');
    await page.locator('.navscreen[data-id=one]').click();
    await card('one').frameLocator('iframe').locator('#saved').waitFor();
    await card('one').locator('.expand').click();
    const frame=card('one').frameLocator('iframe.live-frame');
    await frame.locator('#saved').waitFor();
    assert.equal(await frame.locator('script,img[src]').count(),0);
    await page.locator('#exit').click();
    await page.locator('#reviewButton').click();
    await page.locator('.review-dialog[open] .review-extra summary').click();
    await button(page,'Замечание для MCP').click();
    await card('one').locator('.shield').click();
    await page.getByLabel('Что поправить?').fill('Проверить копию');
    await button(page,'Сохранить комментарий').click();
    await page.locator('.review-pin').waitFor({state:'attached'});
    await menu('three');
    await page.getByRole('menuitem',{name:'Редактор объекта'}).click();
    await modal.getByText('Нужен локальный пакет.',{exact:true}).waitFor();
    await page.keyboard.press('Escape');
    await page.locator('.navscreen[data-id=two]').click();
    await card('two').frameLocator('iframe').getByText('two.note',{exact:true}).waitFor();
    await card('two').locator('.run-inline').click();
    await modal.getByText('document.read',{exact:true}).waitFor();
    await page.keyboard.press('Escape');
    await page.locator('#missingPlugins').click();
    await button(modal,'Установить недостающие').waitFor();
    assert.deepEqual(await page.evaluate(()=>window.calls),[]);
    if(process.env.ATLAS_SHOTS)await page.screenshot({animations:'disabled',path:path.join(process.env.ATLAS_SHOTS,'missing.png')});
    await button(modal,'Установить недостающие').click();
    await modal.waitFor({state:'hidden'});
    assert.deepEqual(await page.evaluate(()=>window.calls),[{action:'installMissing',ids:['dev.notes','dev.cards']}]);
    const edited='Проверено <script>throw 1</script> — 🙂';
    await page.locator('.navscreen[data-id=one]').click();
    await card('one').getByRole('button',{name:/Редактировать/}).click();
    await page.waitForFunction(()=>window.original?.text==='empty');
    assert.deepEqual(await page.evaluate(()=>window.editorRequest),{action:'editElement',id:'dev.notes',command:'note.edit',screen:'one'});
    await assert.rejects(page.evaluate(()=>window.atlasCanvas.pluginDocument('two','dev.cards')));
    await assert.rejects(page.evaluate(()=>window.saveDocument('x'.repeat(8388609))));
    assert.equal(await page.evaluate(text=>window.saveDocument(text),edited),true);
    await assert.rejects(page.evaluate(()=>window.saveDocument('old state')));
    files['originals/one.note']='data:text/plain;base64,'+Buffer.from(edited).toString('base64');
    files['one.html']=(await server.api('items?id=missing')).value.package.files['one.html'];
    assert.ok(!files['one.html'].includes('<script>'));
    await card('one').frameLocator('iframe').getByText(edited,{exact:true}).waitFor();
    await page.locator('.navscreen[data-id=two]').click();
    await card('two').getByRole('button',{name:/Редактировать/}).click();
    await page.waitForFunction(()=>window.original?.text==='Исходник two');
    const changed=await server.api('items?id=missing');
    changed.value.package.files['side.html']='<p>Внешняя правка</p>';
    await server.api('items?id=missing',changed);
    await assert.rejects(page.evaluate(()=>window.saveDocument('stale')));
    assert.equal((await server.api('items?id=missing')).value.package.files['side.html'],changed.value.package.files['side.html']);
    await menu('side');
    await page.getByRole('menuitem',{name:'Создать вариант'}).click();
    await page.locator('.navscreen[data-id="side-v2"]').waitFor({state:'attached'});
    await page.reload();
    await menu('one');
    await page.getByRole('menuitem',{name:'Скачать HTML…'}).click();
    await page.locator('#htmlScope').selectOption('page');
    const event=page.waitForEvent('download');
    await page.locator('#htmlSave').click();
    const html=await fs.readFile(await (await event).path(),'utf8');
    const result=JSON.parse(html.match(/<script id="seed" type="application\/json">(.*?)<\/script>/s)[1]);
    const stored=(await server.api('items?id=missing')).value.package;
    for(const s of screens.filter(s=>s.plugin)){
      assert.equal(stored.files[s.file],files[s.file]);
      assert.equal(stored.files[s.original],files[s.original]);
      if(s.page==='Скрытая'){assert.ok(!Object.hasOwn(result.files,s.original));continue;}
      const item=result.screens.find(r=>r.id===s.id);
      assert.equal(item.plugin,s.plugin);
      assert.equal(item.original,s.original);
      assert.equal(result.files[s.original],files[s.original]);
    }
    assert.deepEqual(errors,[]);
    console.log('PASS saved representation, inert fallback, comment, confirmed install and re-enable, edit UTF-8 data URL, stale revision, neighbor edit and page export');
  }finally{await browser.close();await server.stop();}
}
run().catch(error=>{console.error(error);process.exitCode=1;});
