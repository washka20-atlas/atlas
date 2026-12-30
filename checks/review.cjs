// Pass a running Atlas origin for native restart checks; otherwise use an isolated host.
const assert=require('node:assert/strict');
const fs=require('node:fs/promises'),os=require('node:os'),path=require('node:path');
const {spawn,execFileSync}=require('node:child_process'),{once}=require('node:events');
const {chromium}=require(process.env.ATLAS_PLAYWRIGHT||'playwright');
const root=path.resolve(__dirname,'..');
function context(state,name='get_review_context',args={}){
  const payload={jsonrpc:'2.0',id:1,method:'tools/call',params:{name,arguments:args}};
  const line=execFileSync(process.env.ATLAS_PYTHON||'python3',['-B',path.join(root,'mcp.py')],{input:JSON.stringify(payload)+'\n',env:state?{...process.env,ATLAS_STATE_DIR:state}:process.env});
  const result=JSON.parse(line).result;
  assert.ok(!result.isError,JSON.stringify(result));return JSON.parse(result.content[0].text);
}
(async()=>{
  const [mode,originArg,receipt]=process.argv.slice(2);
  let browser,host,temp,origin=originArg,state;
  async function startHost(){
    host=spawn(process.env.ATLAS_PYTHON||'python3',['-B',path.join(root,'macOS/host.py'),'--root',root,'--state',state,'--port','0'],{stdio:['pipe','pipe','inherit']});
    const [line]=await once(host.stdout,'data');origin=line.toString().trim();
  }
  async function stopHost(){const stopped=once(host,'exit');host.stdin.end();await stopped;host=null;}
  try{
    if(!origin){temp=await fs.mkdtemp(path.join(os.tmpdir(),'atlas-comments-'));state=path.join(temp,'state');await startHost();}
    browser=await chromium.launch({executablePath:process.env.ATLAS_EXECUTABLE,headless:true});
    const page=await browser.newPage({locale:'ru-RU',viewport:{width:1350,height:850}});
    page.setDefaultTimeout(7500);
    page.on('pageerror',err=>console.error('Page error:',err.message));
    let expected;
    if(mode!=='reopen'){
      if(!originArg)await require('./clients.cjs').configuredLibrary(origin);
      await page.goto(origin+'/library.html');await page.getByRole('button',{name:'Создать холст'}).click();
      await page.locator('#libdialog input').fill('Проверка комментариев Атласа');
      await page.locator('#libdialog .primary').click();await page.waitForSelector('#empty');
      await page.locator('#files').setInputFiles({name:'review-target.html',mimeType:'text/html',buffer:Buffer.from('<title>Экран проверки</title><button id="submit" style="margin:60px;padding:24px" onclick="this.textContent=\'Готово\'">Сохранить</button>')});
      const card=page.locator('.card[data-id="review-target"]');await card.waitFor();
      await page.locator('.navscreen[data-id="review-target"]').click();
      await page.locator('#bridgeAction').click();
      const bound=context(state).selected;assert.equal(bound.title,'Проверка комментариев Атласа');assert.equal(bound.screen_id,'review-target');
      async function clickTarget(){
        await page.evaluate(()=>new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve))));
        const frame=card.locator('iframe'),view=await frame.boundingBox();
        const [width,height]=await frame.evaluate(n=>[n.offsetWidth,n.offsetHeight]);
        const r=await card.frameLocator('iframe').locator('#submit').evaluate(n=>n.getBoundingClientRect().toJSON());
        await page.mouse.click(view.x+(r.x+r.width/2)*view.width/width,view.y+(r.y+r.height/2)*view.height/height);
      }
      for(const live of [false,true]){
        if(live){
          await card.locator('.run-inline').click();
          await clickTarget();
          await card.frameLocator('iframe').getByRole('button',{name:'Готово'}).waitFor();
          await page.getByRole('button',{name:'Снять выбор в MCP'}).click();
          await page.getByRole('button',{name:'Выбрать для MCP'}).waitFor();
          assert.deepEqual(context(state),{selected:null,board_id:null,comments:[]});
        }
        await page.locator('#reviewButton').click();
        const more=page.locator('.review-dialog[open] .review-extra summary');
        await more.click();
        await more.press('Escape');
        assert.ok(await page.locator('.review-dialog[open]').isVisible());
        await more.click();
        await page.getByRole('button',{name:'Замечание для MCP'}).click();
        await clickTarget();
        await page.getByLabel('Что поправить?').fill(live?'Проверить подпись после нажатия':'Сократить подпись кнопки');
        await page.getByRole('button',{name:'Сохранить комментарий'}).click();
        await page.waitForFunction(count=>document.querySelectorAll('.review-pin').length===count,live?2:1);
      }
      await page.getByRole('button',{name:'Выбрать для MCP',exact:true}).waitFor();
      assert.equal(context(state).selected,null);
      assert.throws(()=>context(state,'get_review_context',{board_id:bound.id}));
      await page.getByRole('button',{name:'Выбрать для MCP',exact:true}).click();
      await page.getByRole('button',{name:'Снять выбор в MCP',exact:true}).waitFor();
      expected=context(state);
      assert.equal(expected.selected.id,bound.id);assert.equal(expected.comments.length,2);
      assert.deepEqual(expected.comments.map(n=>[n.selector,n.label]),[['#submit','Сохранить'],['#submit','Готово']]);
      assert.ok(expected.comments.every(n=>n.board_id===bound.id && n.file==='review-target.html' && /^[a-f0-9]{64}$/.test(n.sha256)));
      if(!mode){
        const call=(name,args)=>context(state,name,{board_id:bound.id,...args});
        const source=call('read_board_screen',{screen_id:'review-target'});
        await card.getByRole('button',{name:'Создать вариант'}).click();
        const variant=page.locator('.card[data-id="review-target-v2"]');await variant.waitFor();
        // A camera flight can move the world between two Playwright round trips.
        const [srcRect,dstRect]=await page.locator('.card').evaluateAll(async cards=>{
          const world=document.getElementById('world');
          await Promise.allSettled([world,...cards].flatMap(n=>n.getAnimations().map(a=>a.finished)));
          return ['review-target','review-target-v2'].map(id=>cards.find(n=>n.dataset.id===id).getBoundingClientRect().toJSON());
        });
        assert.ok(dstRect.x>=srcRect.x+srcRect.width-1 && Math.abs(dstRect.y-srcRect.y)<2);
        await variant.locator('.run-inline').click();
        assert.equal(await variant.frameLocator('iframe').locator('#submit').innerText(),'Сохранить');
        assert.equal(await card.frameLocator('iframe').locator('#submit').innerText(),'Готово');
        const base=call('read_board_screen',{screen_id:'review-target-v2'});
        call('edit_screen_variant',{screen_id:base.id,expected_sha256:base.sha256,html:base.html.replace('Сохранить','Отправить')+'<input aria-label="Адрес">'});
        await variant.frameLocator('iframe').getByText('Отправить').waitFor();
        assert.equal(await variant.locator('.live-frame').count(),0);
        await variant.locator('.run-inline').click();
        const address=variant.frameLocator('iframe').getByLabel('Адрес');
        await address.fill('Сохранить ввод');
        const field=await address.elementHandle();
        const changed=call('read_board_screen',{screen_id:base.id});
        call('edit_screen_variant',{screen_id:base.id,expected_sha256:changed.sha256,html:changed.html.replace('Отправить','Заказать')});
        await page.evaluate(()=>window.atlasHost.syncBoard(true));
        assert.ok(await field.evaluate(n=>n.isConnected&&n.value==='Сохранить ввод'));
        await variant.locator('.end-inline').click();
        await variant.frameLocator('iframe').getByText('Заказать').waitFor();
        const added=call('create_screen_variant',{screen_id:source.id,expected_sha256:source.sha256,html:source.html.replace('Сохранить','Купить')});
        await page.locator('.card[data-id="'+added.id+'"]').waitFor();
        assert.equal(call('read_board_screen',{screen_id:source.id}).sha256,source.sha256);
        assert.equal(await card.frameLocator('iframe').locator('#submit').innerText(),'Готово');
        const note=expected.comments[1];
        const ready=()=>call('mark_comment_ready',{note_id:note.id,variant_id:added.id,revision:String(context(state).comments[1].revision)});
        ready();await page.locator('#reviewButton').click();
        const row=page.locator('.review-row').filter({hasText:note.text});
        await row.getByText('На проверке',{exact:true}).waitFor();
        await row.getByRole('button',{name:'Вернуть в работу'}).click();await row.getByLabel('Что ещё поправить?').fill('Сократить подпись');await row.getByRole('button',{name:'Отправить на доработку'}).click();
        await row.getByText('В работе',{exact:true}).waitFor();
        await page.getByRole('button',{name:'Закрыть',exact:true}).click();
        ready();await page.locator('#reviewButton').click();
        await row.getByRole('button',{name:'Принять'}).click();
        await row.getByText('Принято',{exact:true}).waitFor();
        await row.getByRole('button',{name:'Показать элемент'}).click();
        const live=card.frameLocator('iframe').locator('#submit');
        await live.evaluate(n=>new Promise((resolve,reject)=>{
          const until=performance.now()+2200;
          function check(){if(n.getAnimations().length)resolve();else if(performance.now()>until)reject(Error('missing outline'));else requestAnimationFrame(check);}
          check();
        }));
        await live.evaluate(n=>n.remove());
        await page.locator('#reviewButton').click();await row.getByRole('button',{name:'Показать элемент'}).click();
        await page.getByText('Элемент не найден в текущей версии экрана.').waitFor();
        expected=context(state);
        assert.equal(expected.comments[1].status,'done');
        console.log('PASS independent variants, updated MCP HTML, original live state, review / return / accept, exact element and missing element');
      }
      await page.goto(origin+'/examples/live.html');await page.locator('.card').first().waitFor();
      await page.locator('#reviewButton').click();
      await page.locator('.review-dialog[open] .review-extra summary').click();
      await page.getByRole('button',{name:'Замечание для MCP'}).waitFor();
      assert.equal(await page.locator('.review-row').count(),0);
      assert.equal(context(state).selected.id,bound.id);
      if(receipt)await fs.writeFile(receipt,JSON.stringify(expected));
      if(mode==='create'){console.log('PASS selected board, snapshot and live element, MCP comments and board isolation');return;}
      await stopHost();assert.deepEqual(context(state),expected);await startHost();
    }else expected=JSON.parse(await fs.readFile(receipt));
    assert.deepEqual(context(state),expected);
    await page.goto(origin+expected.selected.path);
    await page.locator('.review-pin').first().waitFor();
    assert.equal(await page.locator('.review-pin').count(),2);
    await page.locator('#reviewButton').click();
    assert.equal(await page.locator('.review-row').count(),2);
    assert.ok((await page.locator('.review-row').allInnerTexts()).some(t=>t.includes('Сократить подпись кнопки')));
    console.log('PASS restart: same selected board, both anchors, IDs, SHA-256, texts and markers');
  }finally{if(browser)await browser.close();if(host)await stopHost();if(temp)await fs.rm(temp,{recursive:true,force:true});}
})().catch(err=>{console.error(err);process.exit(1);});
