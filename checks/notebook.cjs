// Check notebook persistence through the same controls used in Atlas.
const assert=require('node:assert/strict'),fs=require('node:fs/promises'),os=require('node:os'),path=require('node:path');
const {spawn}=require('node:child_process'),{once}=require('node:events'),{pathToFileURL}=require('node:url');
const engines=require('./browser.cjs');
(async()=>{
  const root=path.resolve(__dirname,'..'),tmp=await fs.mkdtemp(path.join(os.tmpdir(),'atlas-notebook-')),web=path.join(tmp,'app');
  await fs.mkdir(web);
  for(const name of ['index.html','examples','library.html','library.css','library.js','ui','workspace','catalog.py','bridge.py'])
    await fs.cp(path.join(root,name),path.join(web,name),{recursive:true});
  // A separately stored board with the old, unmarked notebook must use its own note.
  await fs.mkdir(path.join(web,'artifacts'));
  const legacy=(await fs.readFile(path.join(web,'examples/live.html'),'utf8')).replace('textarea data-atlas-note id=', 'textarea id=');
  await fs.writeFile(path.join(web,'artifacts','legacy.html'),legacy);
  let server,browser,origin;
  async function start(){
    server=spawn(process.env.ATLAS_PYTHON||'python3',['-B',path.join(root,'macOS/host.py'),'--root',web,'--state',tmp,'--port','0'],{stdio:['pipe','pipe','inherit']});
    origin=(await once(server.stdout,'data'))[0].toString().trim();
  }
  async function stop(){if(server){const done=once(server,'exit');server.stdin.end();await done;server=null;}}
  const card=p=>p.locator('.card[data-id="note"]');
  const field=p=>card(p).frameLocator('iframe').getByLabel('Текст заметки');
  async function value(p,expected){
    await field(p).evaluate((n,goal)=>new Promise((resolve,reject)=>{
      const start=Date.now();
      function check(){if(n.value===goal)resolve();else if(Date.now()-start>7000)reject(Error('Текст не синхронизирован'));else setTimeout(check,40);}
      check();
    }),expected);
  }
  async function clickInside(p,control){
    await control.waitFor();
    const r=await control.evaluate(n=>{n.scrollIntoView({block:'nearest',inline:'nearest',behavior:'instant'});return n.getBoundingClientRect().toJSON();});
    const frame=card(p).locator('iframe.live-frame'),view=await frame.boundingBox();
    const size=await frame.evaluate(n=>[n.offsetWidth,n.offsetHeight]);
    await p.mouse.click(view.x+(r.x+r.width/2)*view.width/size[0],view.y+(r.y+r.height/2)*view.height/size[1]);
  }
  async function play(p){await card(p).locator('.run-inline').click();await card(p).frameLocator('iframe').getByText('Сохранено',{exact:true}).waitFor();}
  async function checkBackgroundUpdates(writer,reader,initial){
    await reader.bringToFront();
    await reader.evaluate(()=>{
      const request=window.fetch;
      let release;
      const gate=new Promise(resolve=>{release=resolve;});
      const probe=window.noteProbe={reads:0,signals:0,release};
      const signal=()=>probe.signals++;
      noteUpdates.addEventListener('message',signal);
      window.fetch=async(...args)=>{
        const [url,options]=args;
        if(!String(url).startsWith('/api/notes?')||options?.method==='POST')return request(...args);
        const first=++probe.reads===1;
        const response=await request(...args);
        if(first){
          // Hold a real response fetched before either edit. Headless pages stay visible.
          await response.clone().text();
          Object.defineProperty(document,'hidden',{value:true,configurable:true});
          probe.waiting=true;
          await gate;
        }
        return response;
      };
      probe.restore=()=>{
        release();window.fetch=request;delete document.hidden;
        noteUpdates.removeEventListener('message',signal);delete window.noteProbe;
      };
      window.dispatchEvent(new Event('focus'));
    });
    try{
      await reader.waitForFunction(()=>window.noteProbe.waiting);
      await writer.bringToFront();
      for(const [index,text] of [initial+' · 1',initial+' · 2'].entries()){
        await field(writer).fill(text);
        await reader.waitForFunction(count=>window.noteProbe.signals>=count,index+1);
      }
      assert.equal(await field(reader).inputValue(),initial);
      await reader.evaluate(()=>window.noteProbe.release());
      await value(reader,initial+' · 2');
      assert.equal(await reader.evaluate(()=>window.noteProbe.reads),2);
    }finally{
      await reader.evaluate(()=>window.noteProbe.restore());
    }
    await field(writer).fill(initial);await value(reader,initial);
  }
  try{
    await start();
    const engine=process.env.ATLAS_ENGINE||'chromium';
    browser=await engines[engine].launch({headless:true,executablePath:process.env.ATLAS_EXECUTABLE});
    for(const offline of [false,true]){
      const ctx=await browser.newContext({locale:'ru-RU'}),a=await ctx.newPage();const url=offline?pathToFileURL(path.join(web,'examples/live.html')).href:origin+'/examples/live.html';
      await a.goto(url);await play(a);const text='Встреча в среду 📘';
      await field(a).fill(text);await card(a).frameLocator('iframe').getByText('Сохранено',{exact:true}).waitFor();
      const b=await ctx.newPage();await b.goto(url);await value(b,text);await play(b);await value(b,text);
      await field(b).fill(text+'\nВ 12:00');await value(a,text+'\nВ 12:00');
      await field(a).fill('Исправлено в первой');await value(b,'Исправлено в первой');
      if(!offline)await checkBackgroundUpdates(a,b,'Исправлено в первой');
      await card(a).locator('.end-inline').click();await value(a,'Исправлено в первой');await play(a);
      await card(a).locator('.variant').click();const copy=a.locator('.card[data-id="note-v2"]');await copy.locator('.run-inline').click();
      const copyField=copy.frameLocator('iframe').getByLabel('Текст заметки');
      assert.equal(await copyField.inputValue(),'');await copyField.fill('Только вариант');
      await copy.frameLocator('iframe').getByText('Сохранено',{exact:true}).waitFor();await value(b,'Исправлено в первой');
      await a.close();await b.close();const reopen=await ctx.newPage();await reopen.goto(url);await play(reopen);await value(reopen,'Исправлено в первой');
      await field(reopen).fill('');
      await card(reopen).frameLocator('iframe').getByText('Сохранено',{exact:true}).waitFor();
      await reopen.reload();await play(reopen);await value(reopen,'');
      await field(reopen).fill('Сохранено после выхода');
      await card(reopen).frameLocator('iframe').getByText('Сохранено',{exact:true}).waitFor();
      if(!offline){
        const old=await ctx.newPage();await old.goto(origin+'/artifacts/legacy.html');await play(old);await value(old,'');
        await field(old).fill('Другой холст');await card(old).frameLocator('iframe').getByText('Сохранено',{exact:true}).waitFor();
        await old.reload();await play(old);await value(old,'Другой холст');await old.close();await value(reopen,'Сохранено после выхода');
        const peer=await browser.newPage({locale:'ru-RU'});await peer.goto(url);await play(peer);await value(peer,'Сохранено после выхода');
        // Keep this client on its previous revision to reproduce overlapping edits deterministically.
        await peer.route('**/api/notes?**',route=>route.request().method()==='GET'?route.fulfill({json:{unchanged:true}}):route.continue());
        await field(reopen).fill('Версия автора');await card(reopen).frameLocator('iframe').getByText('Сохранено',{exact:true}).waitFor();
        await field(peer).fill('Моя параллельная правка');const other=card(peer).frameLocator('iframe');
        await clickInside(peer,other.getByRole('button',{name:'Загрузить сохранённый'}));await value(peer,'Версия автора');
        await field(reopen).fill('Ещё одна правка');await card(reopen).frameLocator('iframe').getByText('Сохранено',{exact:true}).waitFor();
        await field(peer).fill('Отдельное окно и профиль');await clickInside(peer,other.getByRole('button',{name:'Оставить мой текст'}));
        await peer.unroute('**/api/notes?**');await value(reopen,'Отдельное окно и профиль');await peer.close();
        await ctx.close();await stop();await start();const restored=await browser.newPage({locale:'ru-RU'});
        await restored.goto(origin+'/examples/live.html');await play(restored);await value(restored,'Отдельное окно и профиль');await restored.close();
      }else await ctx.close();
      console.log('PASS '+engine+' '+(offline?'file':'desktop host')+': two tabs both directions, reopening, preview, empty text, independent variant');
    }
  }finally{if(browser)await browser.close();await stop();await fs.rm(tmp,{recursive:true,force:true});}
})().catch(err=>{console.error(err);process.exit(1);});

