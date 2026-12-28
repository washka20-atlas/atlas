const assert=require('node:assert/strict');
const fs=require('node:fs/promises');
const os=require('node:os');
const path=require('node:path');
const {randomUUID}=require('node:crypto');
const {client,configuredLibrary}=require('./clients.cjs');
const pw=require(process.env.ATLAS_PLAYWRIGHT||'playwright');
const engine=process.env.ATLAS_ENGINE||'chromium';

async function board(site,title){
  const id=randomUUID(),pages=['Маршруты','Бронирование','Оплата','Мои поездки'];
  const screens=pages.map((page,i)=>({id:'s'+i,title:page+' · Экран',file:i+'.html',page,width:440,height:540}));
  const files=Object.fromEntries(screens.map((s,i)=>[s.file,
    '<style>body{font:18px system-ui;margin:0;color:#153b39}header{padding:42px 28px;background:#d6eae9}section{padding:24px}button{background:#205955;border:0;border-radius:9px;color:white;font:16px system-ui;padding:16px;width:100%}</style>'+
    '<header>Nord · 0'+(i+1)+'<h1>'+s.page+'</h1></header><section>Норвегия · 7 дней<h2>Лофотены</h2><button>Продолжить</button></section>']));
  await site.api('items?id='+id,{rev:0,value:{id,title,kind:'board',count:screens.length,time:Date.now(),
    package:{key:id,schema:1,name:title,pages,screens,files}}});
  return id;
}
const button=(root,name)=>root.getByRole('button',{name,exact:true});
async function hitTarget(loc){
  assert.ok(await loc.evaluate(n=>{
    const b=n.getBoundingClientRect();
    return b.width>0&&b.height>0&&n.contains(document.elementFromPoint(b.x+b.width/2,b.y+b.height/2));
  }),String(loc));
}
async function check(p,site,shot){
  const first=await board(site,'Nord · Поездки'),second=await board(site,'Счета · Корпоративный проект с длинным названием');
  await p.goto(site.origin+'/index.html?item='+first);
  const rail=p.locator('#pageList'),picker=p.locator('.board-current');
  await button(rail,'Бронирование').click();
  await picker.getByText('Бронирование').waitFor();
  assert.equal(await p.locator('#nav .navscreen:visible').count(),1);
  await p.locator('#side .board-heading').first().click();
  await rail.waitFor({state:'hidden'});
  await picker.click();
  const pop=p.locator('.board-popup');
  await button(pop,'Оплата').click();
  await picker.getByText('Оплата').waitFor();
  await p.locator('#side .board-heading').first().click();
  await button(rail,'Действия со страницей · Оплата').click();
  await button(pop,'Скрыть страницу').click();
  await button(rail,'Оплата').waitFor({state:'hidden'});
  await button(rail,'Бронирование').click();
  await p.locator('#stage').focus();
  await p.keyboard.press('Meta+k');
  await pop.getByRole('searchbox').fill('Счета');
  await shot('switcher');
  await pop.getByRole('searchbox').press('Enter');
  await p.waitForURL(u=>u.searchParams.get('item')===second);
  const tabs=p.locator('.board-tabs');
  await button(tabs,'Nord · Поездки').click();
  await p.waitForURL(u=>u.searchParams.get('item')===first);
  await picker.getByText('Бронирование').waitFor();
  await button(rail,'Оплата').waitFor({state:'hidden'});
  await picker.click();await pop.getByRole('button',{name:/Оплата/}).click();
  await button(rail,'Оплата').waitFor();
  await button(rail,'Бронирование').click();
  await p.locator('#fit').click();
  const pin=p.locator('#discussionPin');
  await pin.click();
  const frame=p.locator('.card[data-id=s1] iframe');
  await frame.waitFor();
  const r=await frame.boundingBox();
  await p.mouse.click(r.x+.5*r.width,r.y+.6*r.height);
  const thread=p.locator('.live-thread');
  await thread.locator('textarea').fill('Сохраним выбранные даты?');
  await thread.locator('.live-submit').click();
  const point=p.locator('.board-markers .ws-point:not(.live-pending)');
  await point.waitFor();await hitTarget(point);
  await hitTarget(p.locator('#plus'));
  await button(thread,'Завершить обсуждение').click();
  await button(thread,'Возобновить обсуждение').waitFor();
  await button(thread,'Закрыть окно').click();
  await p.locator('#reviewButton').click();
  const dialog=p.locator('.review-dialog[open]');
  await dialog.getByRole('button',{name:/Скрыть решённые/}).click();
  await point.waitFor({state:'hidden'});
  await dialog.getByRole('button',{name:/Показать решённые/}).click();
  await dialog.locator('.review-entry').click();
  await button(thread,'Возобновить обсуждение').click();
  await thread.locator('textarea').waitFor();
  await shot('thread');
  await button(thread,'Закрыть окно').click();
  await p.locator('#teamSettings').click();
  const prefs=p.locator('#atlasPreferences');
  await prefs.getByLabel('Оформление веток',{exact:true}).selectOption('warm');
  for(const [place,parent] of [['edge','.board-edge'],['top','header'],['bottom','.controls']]){
    await prefs.getByLabel('Кнопка комментария',{exact:true}).selectOption(place);
    await p.locator(parent+' #discussionPin').waitFor({state:'attached'});
  }
  await p.keyboard.press('Escape');
  await p.locator('html[data-comment-style=warm]').waitFor();
  await p.reload();
  await p.locator('html[data-comment-style=warm]').waitFor();
  await p.locator('#fit').click();
  for(const width of [1440,1120,980,768,390,320]){
    await p.setViewportSize({width,height:width>900?860:660});
    if(width<=630&&await rail.isVisible())await hitTarget(p.locator('#side .board-heading').first());
    await hitTarget(picker);
    await hitTarget(p.locator('#reviewButton'));
    await hitTarget(p.locator('#mode-chat'));
    await hitTarget(p.locator('.board-trigger'));
    assert.ok(await p.evaluate(()=>document.documentElement.scrollWidth<=innerWidth));
    if([1440,1120,390].includes(width))await shot('width-'+width);
  }
  assert.equal((await site.api('items?id='+first)).value.package.pages.length,4);
}
(async()=>{
  const temp=await fs.mkdtemp(path.join(os.tmpdir(),'atlas-board-nav-'));
  let site,browser,p;
  const shot=async n=>{if(process.env.ATLAS_SHOTS)await p.screenshot({path:path.join(process.env.ATLAS_SHOTS,engine+'-'+n+'.png'),animations:'disabled'});};
  try{
    site=await client(temp);await configuredLibrary(site.origin);
    await site.team('profile',{name:'Никита',language:'ru'});
    browser=await pw[engine].launch({headless:true,executablePath:process.env.ATLAS_EXECUTABLE||undefined});
    p=await browser.newPage({locale:'ru-RU',viewport:{width:1376,height:840},reducedMotion:'reduce'});
    p.setDefaultTimeout(7500);
    const errors=[];
    p.on('pageerror',err=>errors.push(err.message));
    await check(p,site,shot);
    assert.deepEqual(errors,[]);
    console.log('PASS',engine,'board tabs, page history, local visibility, comment styles, threads, hit tests at 320–1440 px');
  }catch(err){
    if(p)await shot('failed');
    throw err;
  }finally{
    await browser?.close();await site?.stop();
    await fs.rm(temp,{recursive:true,force:true});
  }
})().catch(err=>{console.error(err);process.exitCode=1;});
