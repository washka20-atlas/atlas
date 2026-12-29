// ATLAS_CORE_BINARY=/path/to/atlas-core node checks/canvas-performance.cjs [--baseline]
// Baseline: ../Atlas-0.4.7. Each run uses a separate host, profile and browser context.
const assert = require('node:assert/strict');
const path = require('node:path');
const fs = require('node:fs/promises');
const {execFileSync} = require('node:child_process');
const os = require('node:os');
const playwright = require(process.env.ATLAS_PLAYWRIGHT || 'playwright');

function fixture() {
  const screens = [], files = {};
  for (let i = 0; i < 100; ++i) {
    const id = 's' + i, file = id + '.html', title = 'Экран ' + i;
    screens.push({id, file, title, width:760, height:480, flow:'Шаг ' + Math.floor(i / 20),
      ...(i === 1 ? {variantOf:'s0'} : {})});
    files[file] = '<title>' + title + '</title><h1>' + title + '</h1><label>Заметка <input></label>' +
      '<button data-proto-goto="s' + ((i + 1) % 100) + '">Дальше</button>';
  }
  return {schema:1, key:'performance', name:'100 экранов', files, screens, css:[], kits:{}, themes:{}};
}

async function measure(page) {
  return page.evaluate(async () => {
    const next = () => new Promise(resolve => requestAnimationFrame(resolve));
    const stage = document.querySelector('#stage'), world = document.querySelector('#world');
    const pan = [], selection = [], cards = [...world.querySelectorAll('.card')];
    const camera = () => new DOMMatrix(getComputedStyle(world).transform);
    const start = camera();
    let mid, stamp = await next();
    for (let i = 0; i < 180; ++i) {
      const direction = i < 90 ? 1 : -1;
      for (let j = 0; j < 4; ++j) {
        stage.dispatchEvent(new WheelEvent('wheel', {deltaX:direction, deltaY:direction / 2,
          clientX:640, clientY:400, bubbles:true, cancelable:true}));
      }
      const frame = await next();
      pan.push(frame - stamp);
      stamp = frame;
      if (i === 89) mid = camera();
    }
    const end = camera();
    if (Math.abs(mid.e - start.e + 360) > .1 || Math.abs(mid.f - start.f + 180) > .1 ||
        Math.hypot(end.e - start.e, end.f - start.f) > .1 || start.a !== end.a) {
      throw Error('Панорамирование не соответствует жесту');
    }
    for (let i = 1; i <= 100; ++i) {
      const card = cards[i % cards.length], input = performance.now();
      card.click();
      await next();
      if (!card.classList.contains('selected') || window.atlasCanvas.selection().id !== card.dataset.id) {
        throw Error('К следующему кадру выделен другой экран');
      }
      selection.push(performance.now() - input);
    }
    const p95 = values => +values.sort((a,b) => a-b)[Math.ceil(.95 * values.length) - 1].toFixed(2);
    const missed = pan.reduce((n, ms) => n + Math.max(0, Math.round(ms * 60 / 1000) - 1), 0);
    return {frames:pan.length, missed, deliveredPct:+(100 * pan.length / (pan.length + missed)).toFixed(2),
      panP95ms:p95(pan), selections:selection.length, selectionP95ms:p95(selection)};
  });
}

async function run(browser, baseline) {
  const root = path.resolve(__dirname, baseline ? '../../Atlas-0.4.7' : '..');
  const {client, configuredLibrary} = require(path.join(root, 'checks/clients.cjs'));
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'atlas-perf-'));
  let host, page;
  try {
    host = await client(dir);
    await configuredLibrary(host.origin);
    const state=path.join(dir,'state');
    const registry=change=>JSON.parse(execFileSync(process.env.ATLAS_CORE_BINARY,
      [path.join(state,'library.sqlite3'),'plugins'],
      {input:JSON.stringify(change),env:{...process.env,ATLAS_TESTING:'1',ATLAS_STATE_DIR:state}}));
    if(!baseline){
      const {plugins}=registry({action:'catalog'});
      if(plugins.some(p=>p.manifest.id==='atlas.artifacts'&&p.installed))registry({action:'disable',id:'atlas.artifacts'});
      assert.equal(registry({action:'canvasStatus'}).enabled,true);
    }
    const pkg = fixture(), id = pkg.key;
    await host.api('items?id=' + id, {rev:0,value:{id,title:pkg.name,kind:'board',count:100,time:Date.now(),package:pkg}});
    page = await browser.newPage({viewport:{width:1280,height:800}, locale:'ru-RU', reducedMotion:'no-preference'});
    page.setDefaultTimeout(7500);
    const errors = [], reads = [];
    page.on('pageerror', e => errors.push(e.message));
    page.on('request', request => {
      const url = new URL(request.url());
      if (url.pathname === '/api/items' && request.method() === 'GET' && !url.searchParams.has('since')) {
        reads.push(url.search);
      }
    });
    await page.goto(host.origin + '/index.html?item=' + id);
    await page.waitForFunction(() => document.querySelectorAll('.card').length === 100 &&
      !document.documentElement.classList.contains('atlas-loading'));
    if (!baseline) await page.waitForFunction(() => document.documentElement.dataset.canvasPlugin === 'ready');
    const source = page.locator('.card[data-id="s0"]');
    await page.locator('.navscreen[data-id="s0"]').click();
    await page.waitForFunction(() => !document.getAnimations().some(a => a.id === 'atlas-camera'));
    await source.locator('.run-inline').click();
    const field = source.frameLocator('.live-frame').getByLabel('Заметка');
    await field.fill('Не потерять');
    const original = await field.elementHandle(), iframe = await source.locator('.live-frame').elementHandle();
    const sameInput = async () => {
      assert.ok(await iframe.evaluate(n => n.isConnected));
      assert.ok(await original.evaluate(n => n.isConnected && n.value === 'Не потерять'));
    };
    const loaded = reads.length;
    assert.ok(loaded > 0);
    const metrics = await measure(page);
    await sameInput();
    if(baseline)assert.equal(await page.evaluate(() => window.atlasCanvas.compare('s0','s1')), true);
    else {
      await page.evaluate(()=>selectCard('s1',true,['s0','s1']));
      await page.locator('#fitSelection').click();
      await page.waitForFunction(()=>!document.getAnimations().some(a=>a.id==='atlas-camera'));
      if(process.env.ATLAS_SHOTS){
        await fs.mkdir(process.env.ATLAS_SHOTS,{recursive:true});
        await page.screenshot({path:path.join(process.env.ATLAS_SHOTS,'canvas-pair.png')});
      }
      await page.locator('#canvasCompare').click();
    }
    const panes = page.locator('#comparePanes');
    await panes.frameLocator('iframe').first().getByLabel('Заметка').waitFor();
    await panes.frameLocator('iframe').last().getByLabel('Заметка').waitFor();
    assert.equal(await panes.locator('iframe').count(), 2);
    assert.ok(await page.evaluate(() => comparePanes.length === 2 &&
      comparePanes.every(p => p.pkg === data && p.rows === model)));
    await page.locator('#closeCompare').click();
    await page.locator('#compareView').waitFor({state:'hidden'});
    await sameInput();
    const extraLibraryReads=reads.length-loaded;
    assert.equal(extraLibraryReads, 0, 'Дополнительная загрузка библиотеки или документа');
    if(!baseline){
      registry({action:'disable',id:'atlas.canvas'});
      await page.evaluate(()=>window.atlasHost.syncBoard());
      await page.waitForFunction(()=>document.documentElement.dataset.canvasPlugin==='stopped');
      await sameInput();
      assert.equal(await page.locator('#atlasCanvasPanel button').count(),0);
      await page.reload();
      await page.locator('#open').waitFor();
      assert.equal(await page.locator('#stage').count(),0);
      const artifact=registry({action:'catalog'}).plugins.find(p=>p.manifest.id==='atlas.artifacts');
      if(artifact)registry({action:'enable',ids:['atlas.artifacts'],approved:{'atlas.artifacts':artifact.hash}});
      const item='standalone';
      const single={schema:1,key:item,name:item,files:{'demo.html':'<input aria-label="Пример">'},screens:[{id:'one',file:'demo.html'}]};
      await host.api('items?id='+item,{rev:0,value:{id:item,kind:'artifact',title:item,count:1,time:1,package:single}});
      const standalone=await browser.newPage();
      try{
        await standalone.goto(host.origin+'/index.html?item='+item);
        if(!artifact)await standalone.locator('#open').waitFor({timeout:5000});
        else await standalone.frameLocator('.artifact-content iframe').getByLabel('Пример').waitFor({timeout:5000});
        assert.equal(await standalone.locator('#atlasCanvasPanel').count(),0);
      }finally{await standalone.close();}
      const {hash}=registry({action:'canvasStatus'});
      registry({action:'enable',ids:['atlas.canvas'],approved:{'atlas.canvas':hash}});
      await page.locator('#open').click();
      await page.waitForFunction(()=>document.documentElement.dataset.canvasPlugin==='ready' && window.atlasCanvas.selection().id==='s1');
      assert.equal(await page.locator('#atlasCanvasPanel #plus').count(),1);
    }
    assert.deepEqual(errors, []);
    console.log(JSON.stringify({version:baseline?'0.4.7':'0.5.0',browser:browser.version(),
      ...metrics, sameInput:true, sharedComparison:true, extraLibraryReads}));
    return metrics;
  } finally {
    await page?.close();
    await host?.stop();
    await fs.rm(dir, {recursive:true,force:true});
  }
}

(async () => {
  const baseline = process.argv.includes('--baseline');
  if (!baseline) assert.ok(process.env.ATLAS_CORE_BINARY, 'Нужен ATLAS_CORE_BINARY для 0.5.0');
  const engine = process.env.ATLAS_ENGINE || 'webkit';
  const browser = await playwright[engine].launch({headless:true,executablePath:process.env.ATLAS_EXECUTABLE});
  try {
    await run(browser,true);
    if (!baseline) {
      const result = await run(browser,false);
      assert.ok(result.deliveredPct >= 95 && result.selectionP95ms <= 100, 'Ориентиры 60 Гц не достигнуты');
    }
  } finally {await browser.close();}
})().catch(error => {console.error(error);process.exitCode = 1;});
