'use strict';

// Manual loopback benchmark. Use latency.py to run all modes and summarize the samples.
const {randomBytes,randomUUID}=require('node:crypto');
const fs=require('node:fs/promises');
const os=require('node:os');
const path=require('node:path');
const {DatabaseSync}=require('node:sqlite');
const {setTimeout:yieldFor}=require('node:timers/promises');
const {chromium}=require('./browser.cjs');
const {services,client}=require('./clients.cjs');

const mode=process.argv[2];
const shared=mode!=='personal';
const WARM=4, MESSAGES=40, FILES=20, SIZE=1<<20, POLL=2, TIMEOUT=30000;
const now=()=>performance.now();
let stage='startup';
function check(ok,label){if(!ok)throw Error(label);}
async function until(test){
  const limit=now()+TIMEOUT;
  do{
    const value=await test();
    if(value)return value;
    await yieldFor(15);
  }while(now()<limit);
  throw Error('readiness');
}

class Probe {
  constructor(folder,board){
    this.db=new DatabaseSync(path.join(folder,'state/library.sqlite3'),{readOnly:true,timeout:500});
    this.board=board;
    this.message=this.db.prepare("SELECT coalesce((SELECT seq FROM team_feed WHERE board=? AND kind='message' ORDER BY seq DESC LIMIT 1),0) AS mark,NOT EXISTS (SELECT 1 FROM team_outbox WHERE board=?) AS empty");
    this.file=this.db.prepare("SELECT (SELECT rev FROM records WHERE k=? AND space IN ('items','team-items')) AS mark,NOT EXISTS (SELECT 1 FROM team_outbox WHERE board=?) AS empty");
    this.count=this.db.prepare("SELECT count(*) AS n FROM team_feed WHERE board=? AND kind='message' AND json_extract(CAST(body AS TEXT),'$.text')=?");
  }
  read(kind){return this[kind].get(this.board,this.board);}
  copies(text){return this.count.get(this.board,text).n;}
  close(){this.db.close();}
}

function baseline(profiles,kind){
  return profiles.map(p=>{
    const row=p.probe.read(kind);
    check(row.empty && Number.isInteger(row.mark),'baseline');
    return row.mark;
  });
}

// Each query sees a single committed SQLite snapshot. An empty queue before the
// sender's new revision is never an acknowledgement.
async function observe(profiles,kind,before,start,queued=false){
  const [sender,peer]=profiles;
  const result={};
  let previous=start,maxGap=0;
  while(now()-start<TIMEOUT){
    const row=sender.probe.read(kind);
    const stamp=now();
    maxGap=Math.max(maxGap,stamp-previous);
    previous=stamp;
    if(row.mark>before[0]){
      if(!queued)result.local_commit??=stamp-start;
      if(shared&&row.empty)result.queue_drained??=stamp-start;
    }
    if(peer&&result.peer_commit===undefined&&peer.probe.read(kind).mark>before[1]){
      result.peer_commit=now()-start;
    }
    if(!peer?result.local_commit!==undefined:result.queue_drained!==undefined&&result.peer_commit!==undefined){
      return {...result,max_poll_gap:maxGap};
    }
    await yieldFor(POLL);
  }
  throw Error('commit');
}

async function origin(a,relay){
  if(mode==='relay'){
    await relay.start();
    const pair=JSON.parse(relay.pair());
    check(/^http:\/\/127\.0\.0\.1:\d+$/.test(pair.url),'relay address');
    await a.team('pair',pair);
    return pair.url;
  }
  if(mode==='direct'){
    const {url,pin}=await a.team('direct_start',{host:'127.0.0.1',port:0});
    check(/^https:\/\/127\.0\.0\.1:\d+$/.test(url)&&/^[0-9a-f]{64}$/.test(pin),'direct pin');
    return url;
  }
  const {url}=await a.team('internet_start',{host:true,consent:true});
  const settings=await a.team('settings',{});
  const port=settings.internet.test_port;
  check(/^iroh:\/\/[0-9a-f]{64}:\d+$/.test(url)&&Number.isInteger(port)&&port>0&&port<=65535,'local iroh');
  process.env.ATLAS_INTERNET_TEST_PORT=String(port);
  return url;
}

async function active(site,board){
  return until(async()=>{
    const {room}=await site.team('state',{board});
    return room?.state==='active'&&room.connection==='online'&&room.queued===0;
  });
}

async function localClient(folder){
  const site=await client(folder);
  if(!/^http:\/\/127\.0\.0\.1:\d+$/.test(site.origin)){
    await site.stop();
    throw Error('Expected a loopback listener');
  }
  return site;
}

async function setup(a,b,server){
  const id=randomUUID(),title='Sample',screens=[{id:'one',file:'one.html',title}];
  const pkg={schema:1,key:id,name:title,files:{'one.html':'<p>Ready</p>'},screens};
  await a.api('items?id='+id,{rev:0,value:{id,title,time:1,count:1,kind:'board',package:pkg}});
  if(!shared)return id;
  const {board,link}=await a.team('share',{board:id,server,role:'editor'});
  const join=await b.team('join',{link,consent:mode==='internet'});
  const pending=await until(async()=>{
    const {room}=await a.team('state',{board});
    return room.pending&&room;
  });
  check(pending.words===join.words,'verification');
  await a.team('accept',{board,device:pending.pending,words:join.words});
  await Promise.all([active(a,board),active(b,board)]);
  return board;
}

async function chatPage(browser,site,board){
  const page=await browser.newPage({locale:'ru-RU',viewport:{width:1440,height:900},reducedMotion:'reduce'});
  page.setDefaultTimeout(TIMEOUT);
  await page.route(/^https?:\/\/(?!127\.0\.0\.1:\d+\/)/,route=>route.abort());
  await page.goto(site.origin+'/index.html?item='+board+'#panel=chat');
  const input=page.getByRole('textbox',{name:'Сообщение команде',exact:true});
  await input.waitFor();
  await page.waitForFunction(()=>!document.hidden&&!document.documentElement.classList.contains('atlas-loading'));
  return {page,input};
}

async function arm(page,text){
  await page.evaluate(({text,timeout})=>{
    const feed=document.querySelector('.at-feed');
    feed.scrollTop=feed.scrollHeight;
    const find=()=>[...feed.querySelectorAll('article.at-message .at-copy > p')].find(n=>n.textContent===text);
    let seen;
    window.atlasDOM=new Promise(resolve=>{seen=resolve;});
    window.atlasMeasurement=new Promise(resolve=>{
      const observer=new MutationObserver(()=>{
        if(!find())return;
        observer.disconnect();
        seen(true);
        requestAnimationFrame(()=>requestAnimationFrame(()=>{
          const node=find(),box=node?.getBoundingClientRect();
          const visible=!document.hidden&&box?.height>0&&box.width>0&&
            document.elementFromPoint(box.x+box.width/2,box.y+box.height/2)?.closest('.at-message')===node.closest('.at-message');
          clearTimeout(timer);
          resolve(!!visible);
        }));
      });
      const timer=setTimeout(()=>{observer.disconnect();seen(false);resolve(false);},timeout);
      observer.observe(feed,{childList:true});
    });
  },{text,timeout:TIMEOUT});
}

async function rendered(page,metric){
  check(await page.evaluate(key=>window[key],metric),'paint');
  return now();
}

async function message(profiles,index){
  const sender=profiles[0];
  const text=('Request '+index+': Please check this screen and the latest changes').padEnd(64,'.');
  check(Buffer.byteLength(text)===64,'message size');
  await sender.input.fill(text);
  await Promise.all(profiles.map(p=>arm(p.page,text)));
  const before=baseline(profiles,'message');
  const nodes=profiles.map(p=>rendered(p.page,'atlasDOM'));
  const paints=profiles.map(p=>rendered(p.page,'atlasMeasurement'));
  const start=now();
  const [,times,dom,visible]=await Promise.all([
    sender.page.keyboard.press('Enter'),observe(profiles,'message',before,start),Promise.all(nodes),Promise.all(paints),
  ]);
  times.local_dom=dom[0]-start;
  times.local_visible=visible[0]-start;
  if(shared){
    times.peer_dom=dom[1]-start;
    times.peer_visible=visible[1]-start;
  }
  for(const p of profiles)check(p.probe.copies(text)===1,'message count');
  return times;
}

async function file(profiles,board){
  const route='items?id='+board;
  const row=await profiles[0].site.api(route);
  const bytes='<!--'+randomBytes(SIZE*3/4).toString('base64').slice(0,SIZE-7)+'-->';
  check(Buffer.byteLength(bytes)===SIZE,'payload');
  row.value.package.files['one.html']=bytes;
  const before=baseline(profiles,'file'),start=now();
  const [,times]=await Promise.all([profiles[0].site.api(route,row),observe(profiles,'file',before,start)]);
  for(const p of profiles){
    const received=await p.site.api(route);
    check(received.value.package.files['one.html']===bytes,'file mismatch');
  }
  return times;
}

async function restart(p,board){
  p.probe.close();
  p.probe=null;
  await p.site.stop();
  p.site=await localClient(p.folder);
  p.probe=new Probe(p.folder,board);
}

async function recovery(a,b,relay,server,board){
  const marker='Offline test message';
  const sender=shared?b:a;
  if(mode==='relay')await relay.stop();
  if(mode==='direct')await a.site.team('direct_stop',{});
  if(mode==='internet')await b.site.team('internet_stop',{});
  if(shared)await until(async()=> (await b.site.team('state',{board})).room.connection==='offline');
  const before=[sender.probe.read('message').mark,a.probe.read('message').mark];
  await sender.site.team('message',{board,text:marker});
  if(shared)check(!sender.probe.read('message').empty&&a.probe.copies(marker)===0,'offline queue');
  await restart(sender,board);
  check(sender.probe.copies(marker)===1,'lost local message');
  if(!shared)return {sender_restart:true,local_copies:1};
  check(!b.probe.read('message').empty,'lost queue');
  const start=now();
  const resume=mode==='relay'?relay.start():mode==='direct'?
    a.site.team('direct_start',{host:'127.0.0.1',port:Number(new URL(server).port)}):
    b.site.team('internet_start',{host:false,consent:true});
  const [,times]=await Promise.all([resume,observe([b,a],'message',before,start,true)]);
  await Promise.all([active(a.site,board),active(b.site,board)]);
  check(a.probe.copies(marker)===1&&b.probe.copies(marker)===1,'duplicate');
  return {...times,sender_restart:true,queue_preserved:true,local_copies:1,peer_copies:1};
}

async function run(){
  check(process.env.ATLAS_TESTING==='1','test mode');
  check(['personal','relay','direct','internet'].includes(mode),'mode');
  delete process.env.ATLAS_INTERNET_TEST_PORT;
  const temp=await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(),'atlas-latency-')));
  const a={folder:path.join(temp,'first')},b={folder:path.join(temp,'second')};
  let relay,browser;
  try{
    stage='pairing';
    a.site=await localClient(a.folder);
    if(mode==='relay')relay=await services(temp);
    const server=shared?await origin(a.site,relay):null;
    b.site=await localClient(b.folder);
    const board=await setup(a.site,b.site,server);
    stage='opening chat';
    browser=await chromium.launch({headless:true,executablePath:process.env.ATLAS_EXECUTABLE||undefined});
    const version=browser.version();
    const profiles=shared?[a,b]:[a];
    for(const p of profiles){
      p.probe=new Probe(p.folder,board);
      Object.assign(p,await chatPage(browser,p.site,board));
    }
    const chat=[],files=[];
    const ordered=i=>shared&&i%2?[b,a]:profiles;
    for(let i=0;i<WARM+MESSAGES;i++){
      stage='chat '+i;
      const row=await message(ordered(i),i);
      if(i>=WARM)chat.push(row);
    }
    stage='closing chat';
    await browser.close();browser=null;
    for(let i=0;i<FILES;i++){
      stage='file '+i;
      files.push(await file(ordered(i),board));
    }
    stage='recovery';
    const restored=await recovery(a,b,relay,server,board);
    if(!shared)check((await b.site.api('items')).length===0,'personal isolation');
    return {version,mode,warmups:WARM,poll_ms:POLL,chat,files,recovery:restored};
  }finally{
    await browser?.close();
    a.probe?.close();b.probe?.close();
    await Promise.all([a.site?.stop(),b.site?.stop()]);
    await relay?.stop();
    await fs.rm(temp,{recursive:true,force:true});
  }
}

run().then(result=>process.stdout.write(JSON.stringify(result)+'\n')).catch(()=>{
  console.error('Atlas loopback check failed during '+stage);
  process.exitCode=1;
});
