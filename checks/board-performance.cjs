// Only the controller can provide the loopback origin. Emit numeric observations,
// never URLs, frame names, content, selectors from a board, or exception messages.
'use strict';
const pw = require(process.env.ATLAS_PLAYWRIGHT || 'playwright');
const readline = require('node:readline');
const http = require('node:http');
// Match a browser's bounded HTTP/1 connection pool. Unbounded fan-out can
// overflow the packaged loopback server's listen queue on a cold navigation.
const agent = new http.Agent({keepAlive:false,maxSockets:4});

const csp = "default-src 'none'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; " +
  "connect-src 'self'; img-src 'self' data:; font-src 'self' data:; media-src data:; " +
  "frame-src about: data:; base-uri 'none'; form-action 'none'; object-src 'none'; worker-src 'none'";
const reads = new Set(['state','watch','dashboard','settings','ballots','read','debug_event','profile',
  'thread','relay_status','debug_status','anchor','task_detail','task_decisions']);
let blocked = 0, errors = 0, failed=0, crash=false, probe='init';
const types={};
async function proxy(route, origin) {
  const request = route.request(), url = new URL(request.url());
  const deny = () => { blocked++; return route.abort('blockedbyclient'); };
  if (url.protocol === 'data:' || url.href === 'about:srcdoc' || url.href === 'about:blank') return route.continue();
  if (url.origin !== origin || url.username || url.password || !['GET','POST'].includes(request.method())) return deny();
  if (request.isNavigationRequest() && (request.frame().parentFrame() || url.pathname !== '/index.html')) return deny();
  if (request.method() === 'POST') {
    if (url.pathname === '/api/team') {
      if (!reads.has(request.postDataJSON().action)) return deny();
    } else if (!['/api/layouts','/api/recent','/api/intro','/api/notes','/api/review','/api/project'].includes(url.pathname)) {
      return deny();
    }
  }
  // The WebKit context is offline. Only forward to this one numeric socket,
  // with no redirects, proxy environment, cookies, or caller-supplied Host.
  const headers = {};
  for (const [k,v] of Object.entries(request.headers())) {
    if (k.startsWith('x-atlas-') || k === 'content-type') headers[k]=v;
  }
  const response = await new Promise((resolve,reject) => {
    const req = http.request({host:'127.0.0.1', port:url.port, method:request.method(),agent,
      path:url.pathname+url.search, headers}, res => {
      const chunks=[];
      res.on('data', chunk=>chunks.push(chunk));
      res.on('error',reject);
      res.on('end',()=>resolve({status:res.statusCode,headers:res.headers,body:Buffer.concat(chunks)}));
    });
    req.setTimeout(30000,()=>req.destroy());
    req.on('error',reject);
    req.end(request.postDataBuffer());
  });
  if (response.status >= 300 && response.status < 400) return deny();
  if (request.isNavigationRequest()) {
    response.headers['content-security-policy']=csp;
    response.headers['x-dns-prefetch-control']='off';
  }
  return route.fulfill(response);
}

async function setup({origin, executable}) {
  if(!/^http:\/\/127\.0\.0\.1:[1-9]\d{0,4}$/.test(origin)) throw Error();
  const browser=await pw.webkit.launch({headless:true,executablePath:executable});
  try {
    const ctx=await browser.newContext({locale:'ru-RU',viewport:{width:1280,height:800},
      reducedMotion:'no-preference',colorScheme:'light',offline:true,serviceWorkers:'block',acceptDownloads:false});
    await ctx.route('**/*',route=>proxy(route,origin).catch(e=>{
      failed++;
      const code=['ECONNRESET','EPIPE','ETIMEDOUT','Target page','closed','disposed','intercepted'].find(s=>e.message.includes(s))||'other';
      types[code]=(types[code]||0)+1;
      return route.abort().catch(()=>{});
    }));
    await ctx.routeWebSocket('**/*',socket=>{blocked++;socket.close();});
    await ctx.addInitScript(()=>{
      window.open=()=>null;
      if(window.top!==window)return;
      // Static previews only. No user-authored script should run in a frame.
      const desc=Object.getOwnPropertyDescriptor(HTMLIFrameElement.prototype,'srcdoc');
      Object.defineProperty(HTMLIFrameElement.prototype,'srcdoc',{...desc,set(value){
        if(!this.hasAttribute('sandbox'))this.setAttribute('sandbox','');
        this.sandbox.remove('allow-scripts');
        const guard='<meta http-equiv="Content-Security-Policy" content="default-src \'none\'; style-src \'unsafe-inline\'; img-src data:; font-src data:; form-action \'none\'">';
        desc.set.call(this,String(value).replace(/^(<!doctype html>)?/i,'$1'+guard));
      }});
    });
    return {browser,ctx,origin};
  }catch(e){await browser.close();throw e;}
}

function instrument() {
  const $=s=>document.querySelector(s);
  const marker={};
  window.__atlasPerfMarker=marker;
  const frame=()=>new Promise(resolve=>requestAnimationFrame(resolve));
  const check=ok=>{if(!ok)throw Error('assertion');};
  const matrix=()=>new DOMMatrix(getComputedStyle($('#world')).transform);
  const choice=()=>$('.card.selected')?.dataset.id;
  const visible=node=>!!node && node.getClientRects().length>0;
  let saved,started,tracking,intervals;
  const samples={};
  function begin(name){samples[name]={times:[],frames:[]};}
  async function measure(name, action, ready, scope) {
    if(!samples[name])begin(name);
    const values=samples[name];
    let last=await frame(), stable=0;
    const start=performance.now();
    action();
    while(stable<2){
      const now=await frame();
      values.frames.push(now-last);last=now;
      const animating=document.getAnimations().some(a=>{
        const target=a.effect?.target;
        return a.playState==='running' && (a.id==='atlas-camera' ||
          (target?.closest?.(scope) && a.effect.getTiming().iterations!==Infinity));
      });
      stable=ready()&&!animating ? stable+1:0;
      if(performance.now()-start>8000)throw Error(ready()?'animating':'waiting');
    }
    values.times.push(performance.now()-start);
  }
  function inspect(){
    check(window.__atlasPerfMarker===marker && !document.hidden);
    return {dom:document.getElementsByTagName('*').length,frames:document.querySelectorAll('iframe').length,
      cards:document.querySelectorAll('#world .card').length,dialogs:document.querySelectorAll('dialog[open]').length,
      panels:document.querySelectorAll('#atlasCanvasPanel #fit').length};
  }
  function remember(){
    const m=matrix();
    saved={id:choice(),x:m.e,y:m.f,k:m.a};
    check(!!saved.id);
  }
  function restored(){
    const m=matrix();
    check(window.__atlasPerfMarker===marker && choice()===saved.id &&
      Math.abs(m.e-saved.x)<.1 && Math.abs(m.f-saved.y)<.1 && Math.abs(m.a-saved.k)<.001);
  }
  async function run(stage,idx) {
    check(window.__atlasPerfMarker===marker);
    if(stage==='select'){
      const all=[...document.querySelectorAll('.navscreen[data-id]')];
      const button=all.find(n=>n.dataset.id!==choice())||all[0];
      check(!!button);
      await measure('screen',()=>button.click(),()=>choice()===button.dataset.id,'#world');
      remember();
    }else if(stage==='pan'){
      const before=matrix(),r=$('#stage').getBoundingClientRect();
      let previous=await frame();
      begin('pan');
      for(let j=0;j<24;j++){
        const d=j<12?4:-4;
        $('#stage').dispatchEvent(new WheelEvent('wheel',{deltaX:d,deltaY:d/2,clientX:r.left+r.width/2,
          clientY:r.top+r.height/2,bubbles:true,cancelable:true}));
        const t=await frame();samples.pan.frames.push(t-previous);previous=t;
        if(j===11)check(Math.abs(matrix().e-before.e+48)<.1);
      }
      restored();
    }else if(stage==='open'){
      await measure('settingsOpen',()=>$('#teamSettings').click(),
        ()=>visible($('#atlasPreferences[open] form>*')),'#atlasPreferences');
    }else if(stage==='close'){
      await measure('settingsClose',()=>$('#atlasPreferences .ap-close').click(),
        ()=>!$('#atlasPreferences[open]')&&!$('#atlasPreferences form>*'),'#atlasPreferences');
    }else if(['chat','jobs','canvas'].includes(stage)){
      const mode=stage;
      const selector={chat:'.at-composer textarea',jobs:'.aq-details',canvas:'#stage'}[mode];
      const animated={chat:'#teamPanel',jobs:'#atlasTasks',canvas:'body>header'}[mode];
      await measure(mode,()=>$('#mode-'+mode).click(),
        ()=>document.body.dataset.mode===mode && visible($(selector)),animated);
      if(mode==='chat'){
        const field=$(selector);
        if(idx>0)check(field.value==='perf-draft');
        field.value='perf-draft';
        field.dispatchEvent(new Event('input',{bubbles:true}));
      }
      if(mode==='canvas')restored();
    }else if(stage==='preToggle'){
      if(idx==='off')remember();
      let prior=await frame();
      intervals=[];
      started=performance.now();
      function record(now){
        intervals.push(now-prior);
        prior=now;
        if(performance.now()-started<12000)tracking=requestAnimationFrame(record);
      }
      tracking=requestAnimationFrame(record);
    }else if(stage==='off'||stage==='on'){
      const enabled=stage==='on', target=idx;
      const ready=()=> target==='canvas'
        ? !!window.atlasPagePaused!==enabled && document.documentElement.dataset.canvasPlugin===(enabled?'ready':'stopped')
          && document.querySelectorAll('#atlasCanvasPanel #fit').length===Number(enabled)
        : window.atlasScope.services.discussions===enabled && visible($('#mode-chat'))===enabled;
      let count=0;
      while(count<2){
        await frame();count=ready()?count+1:0;
        check(performance.now()-started<12000);
      }
      cancelAnimationFrame(tracking);
      if(enabled)restored();
      samples[stage]={times:[performance.now()-started],frames:intervals};
    }
    const result={...samples};
    for(const k in samples)delete samples[k];
    return {samples:result,state:inspect()};
  }
  window.__atlasPerfStep=run;
  return inspect();
}

async function main(){
  const lines=readline.createInterface({input:process.stdin,crlfDelay:Infinity});
  let site,page,marker;
  try{
    for await(const line of lines){
      const command=JSON.parse(line);
      const {stage,idx}=command;
      let result={};
      if(stage==='quit')break;
      if(stage==='start'){
        site=await setup(command);
        result={engine:site.browser.version()};
      }else if(stage==='load'){
        if(!/^perf-\d+$/.test(command.id))throw Error();
        probe='close-page';
        if(page)await page.close();
        probe='create-page';
        page=await site.ctx.newPage();
        page.setDefaultTimeout(18000);
        page.on('pageerror',e=>{
          errors++;
          const code=['TypeError','RangeError','SyntaxError','ReferenceError','InvalidStateError'].find(s=>s===e.name)||'other';
          types[code]=(types[code]||0)+1;
        });
        page.on('crash',()=>{crash=true;});
        page.on('popup',p=>{blocked++;void p.close()});
        page.on('framenavigated',frame=>{
          if(frame!==page.mainFrame() && !/^(?:about:(?:blank|srcdoc)(?:#.*)?|data:.*)$/.test(frame.url()))errors++;
        });
        probe='navigate';
        await page.goto(site.origin+'/index.html?item='+command.id,{waitUntil:'domcontentloaded'});
        probe='ready';
        await page.waitForFunction(isPlugin=>document.querySelector('#world .card') &&
          document.querySelector('.navscreen[data-id]') && !document.documentElement.classList.contains('atlas-loading') &&
          document.querySelector('#mode-chat') && window.atlasCollab?.overview?.()?.profile &&
          (!isPlugin || document.documentElement.dataset.canvasPlugin==='ready'),command.plugin);
        probe='instrument';
        result={state:await page.evaluate(instrument)};
        marker=await page.evaluateHandle(()=>window.__atlasPerfMarker);
      }else{
        probe='measure';
        result=await page.evaluate(async({marker,stage,idx})=>{
          if(marker!==window.__atlasPerfMarker)throw Error();
          return window.__atlasPerfStep(stage,idx);
        },{marker,stage,idx});
      }
      console.log(JSON.stringify({ok:true,...result,blocked,errors}));
    }
  }catch(error){
    const reason=['assertion','animating','waiting','Timeout','Protocol error','Target page'].find(s=>error.message?.includes(s));
    const flags=await page?.evaluate(()=>[!!document.querySelector('.card'),!!document.querySelector('.navscreen'),!!document.querySelector('#mode-chat'),!!window.atlasCollab?.overview?.()?.profile,!!document.querySelector('#atlasCanvasPanel')]).catch(()=>null);
    console.log(JSON.stringify({ok:false,probe,reason,failed,blocked,errors,crash,flags,types}));
  }finally{
    if(site){
      await site.ctx.close().catch(()=>{});
      await site.browser.close();
    }
    agent.destroy();
  }
}
main().catch(()=>{console.log('{"ok":false}');process.exitCode=1;});
