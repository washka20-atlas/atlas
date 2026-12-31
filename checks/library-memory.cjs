// Real desktop endpoints and a browser. Keep the fixture out of the user's library.
const assert=require('node:assert/strict');
const fs=require('node:fs/promises');
const os=require('node:os');
const path=require('node:path');
const {client,configuredLibrary}=require('./clients.cjs');
const engine=process.env.ATLAS_ENGINE||'chromium';
const browserType=require('./browser.cjs')[engine];

const count=16;
const pixel='data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///ywAAAAAAQABAAACAUwAOw==';
async function seed(app){
  const screens=Array.from({length:6},(_,i)=>({id:'step'+i,title:'Шаг '+i,file:'html/'+i+'.html',width:1440,height:800}));
  const files=Object.fromEntries(screens.map((s,i)=>[s.file,'<title>'+s.title+'</title><h1>'+i+'</h1>']));
  files['html/4.html']='<link rel="stylesheet" href="../styles/local.css?version=1"><img src="../img/b%20c.gif#x"><h2>Выбранная обложка</h2>';
  files['html/5.html']='<button id="needle">Подписать заявление</button><input type="password" value="DoNotIndex"><script>parent.executedForSearch=true</script>';
  Object.assign(files,{
    'styles/base.css':'@import "nested/import.css";',
    'styles/nested/import.css':'@import url("../base.css"); body{background:url("../../img/bg.gif")}',
    'styles/local.css':'h2{color:#1f2937}',
    'styles/day.css':'h2{font-size:30px}',
    'styles/kit.css':'body{margin:0}',
    'styles/unused.css':'body{background:red}',
    'img/b c.gif':pixel,'img/bg.gif':pixel,
    'unused.bin':'data:image/png;base64,'+'A'.repeat(512*1024)
  });
  let bytes=0;
  for(let n=0;n<count;n++){
    const id='heavy-'+n,title='Тяжёлый проект '+n;
    const pkg={schema:1,key:id,name:title,files,screens,css:['styles/base.css'],kits:{main:'styles/kit.css'},
      themes:{day:'styles/day.css',other:'styles/unused.css'},view:{theme:'day',kit:'main'}};
    const value={id,title,kind:'board',count:screens.length,time:Date.now()+100000-n*1000,package:pkg};
    bytes+=Buffer.byteLength(JSON.stringify(value));
    await app.api('items?id='+id,{rev:0,value});
  }
  return bytes;
}

async function verifyPayload(app,bytes){
  const index=await app.api('items?view=index');
  const size=Buffer.byteLength(JSON.stringify(index));
  assert.equal(index.length,count);
  assert.ok(size<bytes/100,'The library index should not carry image or document bodies');
  assert.ok(index.every(row=>!row.package&&!row.preview.files&&row.preview.screens.length===6));
  const cover=await app.api('items?view=preview&id=heavy-0&screen=step4');
  assert.deepEqual(cover.screens.map(s=>s.id),['step4']);
  assert.deepEqual(Object.keys(cover.files).sort(),['html/4.html','img/b c.gif','img/bg.gif',
    'styles/base.css','styles/day.css','styles/kit.css','styles/local.css','styles/nested/import.css']);
  assert.equal((await app.api('items?id=heavy-0')).value.package.files['unused.bin'].length,512*1024+22);
  const archive=await app.api('project',{action:'export',board_id:'heavy-9',path:'/index.html?item=heavy-9'});
  const copy=await app.api('project',{action:'import',archive});
  const restored=await app.api('items?view=preview&id='+copy.id+'&screen=step4');
  assert.deepEqual(restored.files,cover.files);
  console.log('Library payload in bytes', {full:bytes,index:size,cover:Buffer.byteLength(JSON.stringify(cover))});
}

async function verifyDraft(app){
  const files={
    'src/card.html':'<meta name="artifact-id" content=" card "><title>Карточка</title>',
    'src/order.html':'<link rel="stylesheet" href="card.html"><button>Оформить заказ</button>',
    'wide.html':'<title>Без метаданных</title>', 'other.html':'<title>Номер</title>', 'last.html':'<p>Конец</p>'
  };
  const screens=[{file:'src/card.html',id:''},{file:'src/order.html',id:'  '},
    {file:'wide.html',id:'  wide '},{file:'other.html',id:42},{file:'last.html'}];
  const value={schema:1,key:'legacy',name:'Черновик',files,screens,view:{theme:'dark'},themes:[],kits:'unused'};
  await app.api('drafts?id=legacy',{rev:0,value});
  const draft=(await app.api('drafts?view=index&id=legacy')).value;
  assert.deepEqual(draft.screens.map(s=>s.id),['card','order','wide','42','last']);
  assert.equal(draft.screens[0].title,'Карточка');
  assert.equal(draft.files,undefined);
  const selected=await app.api('drafts?view=preview&id=legacy&screen=42&screen=order');
  assert.deepEqual(selected.screens.map(s=>s.id),['42','order']);
  assert.deepEqual(Object.keys(selected.files).sort(),['other.html','src/order.html']);
  assert.deepEqual(await app.api('drafts?view=search&id=legacy&screen=order&screen=wide&q=заказ'),
    {'src/order.html':files['src/order.html']});
}

async function verifyHub(page,app){
  const views=[],errors=[];
  page.on('pageerror',error=>errors.push(error.message));
  page.on('request',req=>{
    const url=new URL(req.url());
    if(url.pathname==='/api/items')views.push({view:url.searchParams.get('view'),id:url.searchParams.get('id')});
  });
  await page.addInitScript(()=>{
    const original=window.fetch;
    window.coverStats={active:0,peak:0,aborted:0,hold:true};
    window.searchStats={active:0,peak:0,aborted:0,hold:false};
    window.fetch=async (input,options)=>{
      const stats=String(input).includes('view=preview')?window.coverStats:
        String(input).includes('view=search')?window.searchStats:null;
      if(!stats)return original(input,options);
      stats.peak=Math.max(stats.peak,++stats.active);
      try{
        const signal=options.signal;
        if(stats.hold){
          stats.blocked=true;
          await new Promise(resolve=>signal.addEventListener('abort',()=>{
            stats.aborted++;resolve();
          },{once:true}));
        }
        return await original(input,options);
      }finally{stats.active--;}
    };
  });
  const nav=page.getByRole('navigation',{name:'Рабочее пространство'});
  const section=name=>nav.getByRole('button',{name,exact:true});
  const entry=page.getByRole('article').filter({has:page.getByRole('link',{name:'Открыть Тяжёлый проект 0',exact:true})});
  await page.goto(app.origin+'/index.html?library#section=work');
  await page.getByRole('heading',{name:'Задачи',exact:true}).waitFor();
  await page.getByRole('combobox',{name:'Проект',exact:true}).getByText(/Тяжёлый проект 0/).waitFor({state:'attached'});
  assert.ok(views.some(r=>r.view==='index'));
  assert.equal(await page.evaluate(()=>window.coverStats.peak),0);
  await section('Проекты').click();
  await entry.waitFor();
  await page.waitForFunction(()=>window.coverStats.active>=2);
  await section('Входящие').click();
  await page.waitForFunction(()=>window.coverStats.active===0);
  assert.deepEqual(await page.evaluate(()=>[window.coverStats.peak,window.coverStats.aborted]),[2,2]);
  await page.evaluate(()=>{window.coverStats.hold=false;});
  await section('Проекты').click();
  await entry.locator('iframe[title="Шаг 0"]').waitFor({state:'attached'});
  assert.ok(!views.some(v=>v.view==='preview'&&v.id==='heavy-15'));
  await entry.getByLabel('Действия: Тяжёлый проект 0').click();
  await entry.getByRole('button',{name:'Выбрать обложку…'}).click();
  await page.getByRole('dialog',{name:'Выбор обложки'}).getByRole('button',{name:'Шаг 4'}).click();
  const frame=entry.locator('iframe[title="Шаг 4"]');
  await frame.waitFor({state:'attached'});
  const source=await frame.getAttribute('srcdoc');
  assert.ok(source.includes('Выбранная обложка')&&source.includes(pixel)&&source.includes('font-size:30px'));
  const query=page.getByRole('searchbox',{name:'Поиск по названию'});
  await query.fill('#needle');
  await page.getByRole('link',{name:/Подписать заявление/}).first().waitFor();
  assert.equal(await page.evaluate(()=>window.executedForSearch),undefined);
  await page.evaluate(()=>{window.searchStats.hold=true;});
  await query.fill('DoNotIndex');
  await page.waitForFunction(()=>window.searchStats.blocked&&window.searchStats.active>0);
  await query.fill('/создать');
  await page.waitForFunction(()=>window.searchStats.active===0&&window.searchStats.aborted>0);
  await page.getByRole('button',{name:/Создать холст.*создать/}).waitFor();
  assert.equal(await page.getByRole('link',{name:/Подписать заявление/}).count(),0);
  await query.clear();
  await page.getByRole('button',{name:'Настроить вид',exact:true}).click();
  const settings=page.getByRole('dialog',{name:'Настроить рабочий стол'});
  await settings.getByLabel('Скрывать содержание превью').check();
  await settings.getByRole('button',{name:'Готово'}).click();
  await page.waitForFunction(async()=>!!(await window.atlasHost.api('layouts?id=atlas-library-prefs')).value?.privacy);
  await page.reload();
  await entry.locator('.hub-letter').waitFor();
  assert.equal(await page.evaluate(()=>window.coverStats.peak),0);
  assert.ok(views.every(v=>['index','preview','search'].includes(v.view)));
  assert.deepEqual(errors,[]);
}

(async()=>{
  const tmp=await fs.mkdtemp(path.join(process.env.ATLAS_CHECK_DIR||os.tmpdir(),'atlas-library-memory-'));
  let app,browser;
  try{
    app=await client(tmp);
    await configuredLibrary(app.origin);
    await verifyPayload(app,await seed(app));
    await verifyDraft(app);
    browser=await browserType.launch({headless:true,executablePath:process.env.ATLAS_EXECUTABLE});
    const page=await browser.newPage({locale:'ru-RU',viewport:{width:1360,height:820},reducedMotion:'reduce'});
    await verifyHub(page,app);
    console.log('PASS',engine,'compact library, bounded previews, search and privacy');
  }finally{
    await browser?.close();
    await app?.stop();
    await fs.rm(tmp,{recursive:true,force:true});
  }
})().catch(err=>{console.error(err);process.exitCode=1;});
