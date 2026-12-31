// A previously purged library copy must not block editing the independent, built-in example.
const assert=require('node:assert/strict');
const fs=require('node:fs/promises');
const os=require('node:os');
const path=require('node:path');
const {client,configuredLibrary}=require('./clients.cjs');
const pw=require('./browser.cjs');
const engine=process.env.ATLAS_ENGINE||'chromium';

async function run(){
  const temp=await fs.realpath(await fs.mkdtemp(path.join(process.env.ATLAS_CHECK_DIR||os.tmpdir(),'atlas-copy-')));
  let site,browser;
  const errors=[];
  try{
    site=await client(temp);
    await configuredLibrary(site.origin);
    browser=await pw[engine].launch({headless:true,executablePath:process.env.ATLAS_EXECUTABLE||undefined});
    const p=await browser.newPage({locale:'ru-RU',reducedMotion:'reduce',viewport:{width:1280,height:720}});
    p.setDefaultTimeout(6000);
    p.on('pageerror',err=>errors.push(err.message));
    const file=path.join(temp,'web/examples/live.html');
    const original=await fs.readFile(file,'utf8');
    const key=JSON.parse(original.match(/<script id="seed" type="application\/json">(.*?)<\/script>/s)[1]).key;
    const draft='drafts?id='+encodeURIComponent('atlas-v1:/examples/live.html:'+key+':draft');
    const marker='library-meta?id='+encodeURIComponent('board:'+key);
    const layout='layouts?id='+encodeURIComponent('atlas-v1:/examples/live.html:'+key+':view:'+key);
    const open=async()=>{
      await p.goto(site.origin+'/library.html');
      await p.getByRole('link',{name:'Открыть Три живых инструмента',exact:true}).click();
      await p.locator('.card[data-id="note"]').waitFor();
    };
    const variant=p.locator('.card[data-id="note-v2"]');
    async function create(){
      await p.locator('.card[data-id="note"] .variant').click();
      await variant.waitFor();
      assert.equal(await p.locator('.card').count(),4);
    }
    const remove=async()=>{
      await variant.locator('.more-screen').click();
      await p.getByRole('menuitem',{name:'Удалить с холста'}).click();
      const toast=p.locator('#toast');
      await toast.filter({hasText:/удалён/}).waitFor();
      assert.match(await toast.innerText(),/удалён с холста/);
      assert.equal(await variant.count(),0);
      assert.equal(await p.locator('.card').count(),3);
      const data=(await site.api(draft)).value;
      assert.deepEqual(data.screens.map(s=>s.id),['note','watch','estimate']);
      assert.deepEqual(data.removedScreens.map(r=>r.screen.id),['note-v2']);
    };
    await open();await create();
    const bridge=p.locator('#bridgeAction');
    const review=()=>site.api('review?id='+encodeURIComponent('disk:examples/live.html'));
    const before=(await site.api(draft)).rev;
    await bridge.click();
    await p.waitForFunction(()=>!document.getElementById('bridgeAction').disabled);
    assert.equal((await review()).selected.id,'disk:examples/live.html');
    await bridge.click();
    await p.waitForFunction(()=>!document.getElementById('bridgeAction').disabled);
    assert.equal((await review()).selected,null);
    assert.equal((await site.api(draft)).rev,before);
    await remove();
    await p.getByRole('button',{name:'Отменить',exact:true}).click();await variant.waitFor();
    console.log('PASS two MCP toggles, unchanged draft, removal and undo');
    const other='drafts?id='+encodeURIComponent('atlas-v1:/exports/second.html:'+key+':draft');
    const copy=(await site.api(draft)).value;
    await site.api(other,{value:copy,rev:0});
    await site.api(marker,{trashed:true});
    const ticket=(await site.api(marker)).value.ticket;
    await site.api(marker,{purge:true,ticket});
    assert.deepEqual((await site.api(other)).value,copy);
    assert.equal((await site.api(draft)).value,null);
    await open();await create();
    await remove();
    await p.reload();await p.locator('.card[data-id="note"]').waitFor();
    assert.equal(await variant.count(),0);
    await p.locator('.menu summary').click();await p.locator('#removedScreens').click();
    await p.getByRole('button',{name:/Вернуть «Блокнот · Вариант 2»/}).click();await variant.waitFor();
    assert.equal((await site.api(marker)).value.purged,true);
    await p.locator('#removedDialog').waitFor({state:'hidden'});
    await open();await variant.waitFor();
    await remove();
    const disk='library-meta?id='+encodeURIComponent('disk:examples/live.html');
    const stale=await site.api(draft);
    await p.goto(site.origin+'/library.html');
    await p.locator('.libcard').first().waitFor();
    await site.api(layout,{selected:'watch'});
    assert.equal((await site.api(layout)).value.selected,'watch');
    await site.api(disk,{trashed:true});
    await site.api(disk,{purge:true,ticket:(await site.api(disk)).value.ticket});
    assert.equal((await site.api(draft)).value,null);
    assert.equal((await site.api(layout)).value,null);
    assert.deepEqual((await site.api(other)).value,copy);
    await assert.rejects(site.api(draft,stale),/Элемент уже удалён|изменён в другом окне/);
    await assert.rejects(site.api(draft,{...stale,rev:0}),/Элемент уже удалён/);
    await p.goto(site.origin+'/examples/live.html');await p.locator('.card[data-id="note"]').waitFor();
    assert.equal(await p.locator('.card').count(),3);
    assert.equal(await variant.count(),0);
    assert.equal(await fs.readFile(file,'utf8'),original);
    assert.deepEqual(errors,[]);
    console.log('PASS fresh example after a purged copy, persisted removal, restore and re-open');
  }finally{
    await browser?.close();
    await site?.stop();
    await fs.rm(temp,{recursive:true,force:true});
  }
}
run().catch(error=>{console.error(error);process.exitCode=1;});
