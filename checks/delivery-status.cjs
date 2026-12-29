// Two ephemeral profiles and a private relay. Never contact an external service.
const assert=require('node:assert/strict');
const fs=require('node:fs/promises');
const os=require('node:os');
const path=require('node:path');
const {client,services}=require('./clients.cjs');
const {project,waitForRoom}=require('./journey.cjs');
const pw=require(process.env.ATLAS_PLAYWRIGHT||'playwright');
const engine=process.env.ATLAS_ENGINE||'chromium';
const button=(node,name)=>node.getByRole('button',{name,exact:true});

async function shot(page,label){
  const dialog=page.locator('#atlasConnect');
  assert.ok(await dialog.evaluate(n=>[n,n.querySelector('.ac-content')].every(e=>e.scrollWidth<=e.clientWidth+1)),label);
  if(process.env.ATLAS_SHOTS)await page.screenshot({
    path:path.join(process.env.ATLAS_SHOTS,engine+'-delivery-'+label+'.png'),animations:'disabled'
  });
}

// Keep brief peer reports on screen for inspection without freezing the connection or changing storage.
async function peerStates(page,board){
  const panel=page.locator('#atlasConnect'),peer=panel.locator('.ac-peer');
  const meter=peer.getByRole('progressbar');
  await page.evaluate(id=>{
    const host=window.atlasHost,api=host.api;
    window.deliveryFixture=patch=>{
      if(!patch){host.api=api;return;}
      host.api=async(route,args,signal)=>{
        const value=await api(route,args,signal);
        if(route==='team'&&args?.action==='state'&&args.board===id){
          Object.assign(value.room,{error:'',issue:'',connection:'online',queued:0,delivery:{state:'accepted'},
            peerStatus:null,progress:null,presence:null},patch);
        }
        return value;
      };
    };
  },board);
  const show=patch=>page.evaluate(patch=>window.deliveryFixture(patch),patch);
  const progress={total:1048576,bytes:262144,blobs:true};
  const stable=await button(panel,'Участники и доступ').elementHandle();
  await show({peerStatus:{state:'receiving',progress}});
  await peer.getByText('Сжатая копия · 25% · 256 КиБ из 1 МиБ',{exact:true}).waitFor();
  await panel.getByText('Приняты службой',{exact:true}).waitFor();
  assert.equal(await meter.getAttribute('value'),'262144');
  assert.equal(await meter.getAttribute('max'),'1048576');
  assert.equal(await meter.getAttribute('aria-label'),'Загрузка копии на втором Mac');
  await shot(page,'copy');
  const bar=await meter.elementHandle();
  await show({peerStatus:{state:'receiving',progress:{...progress,bytes:progress.total-1}}});
  await peer.getByText(/Сжатая копия · 99%/).waitFor();
  assert.ok(await bar.evaluate(n=>n.isConnected));
  await show({peerStatus:{state:'receiving',progress:{...progress,blobs:false}}});
  await peer.getByText('Получает данные',{exact:true}).waitFor();
  await peer.getByText('Текущий пакет · 256 КиБ из 1 МиБ',{exact:true}).waitFor();
  assert.ok(await meter.isHidden());
  assert.doesNotMatch(await peer.innerText(),/%/);
  assert.ok(await button(panel,'Возобновить загрузку').isHidden());
  await shot(page,'packet');
  await show({peerStatus:{state:'paused'}});
  await peer.getByText('Загрузка на паузе',{exact:true}).waitFor();
  assert.doesNotMatch(await peer.innerText(),/пакет|%|МиБ/);
  await shot(page,'paused');
  await show({peerStatus:{state:'receiving'},delivery:{state:'blocked'}});
  await panel.getByText('Есть неприменённые правки',{exact:true}).waitFor();
  await peer.getByText('Получает данные',{exact:true}).waitFor();
  assert.doesNotMatch(await peer.innerText(),/пакет|%|МиБ/);
  await shot(page,'blocked');
  await show({peerStatus:{state:'online'},delivery:{state:'idle'}});
  await panel.getByText('Нет новых правок',{exact:true}).waitFor();
  await peer.getByText('На связи',{exact:true}).waitFor();
  await show({delivery:{state:'applied'},peerStatus:null});
  await panel.getByText('Применены на втором Mac',{exact:true}).waitFor();
  await peer.getByText('Нет свежих данных',{exact:true}).waitFor();
  assert.doesNotMatch(await peer.innerText(),/офлайн|нет связи|на связи/i);
  await show({delivery:null,peerStatus:null,presence:{name:'Аня',x:10,y:15,page:'Пример'}});
  await panel.getByText('Курсор на доске',{exact:true}).waitFor();
  await panel.getByText('Нет данных о доставке',{exact:true}).waitFor();
  await peer.getByText('Нет свежих данных',{exact:true}).waitFor();
  assert.doesNotMatch(await panel.innerText(),/Применены на втором Mac|Приняты службой/);
  await shot(page,'legacy');
  await show({progress:{direction:'pull',bytes:131072,total:524288},connection:'transferring',peerStatus:{state:'online'}});
  await panel.getByText('Получаем изменения · 128 / 512 КиБ',{exact:true}).waitFor();
  await show({peerStatus:{state:'receiving',progress}});
  await peer.getByText(/Сжатая копия · 25%/).waitFor();
  await page.evaluate(()=>window.atlasLanguage.set('en'));
  await peer.getByText('Compressed copy · 25% · 256 KiB of 1 MiB',{exact:true}).waitFor();
  await panel.getByText('Received by the service',{exact:true}).waitFor();
  const translated=await panel.innerText();
  for(const name of ['Оформление заказа','Аня'])await panel.getByText(name,{exact:true}).waitFor();
  assert.doesNotMatch(translated.replace('Оформление заказа','').replace('Аня',''),/[А-Яа-яЁё]/);
  await shot(page,'copy-en');
  await page.evaluate(()=>window.atlasLanguage.set('ru'));
  await show(null);
  await panel.getByText('Применены на втором Mac',{exact:true}).waitFor();
  assert.ok(await stable.evaluate(n=>n.isConnected));
}

async function run(){
  const root=await fs.realpath(await fs.mkdtemp(path.join(process.env.ATLAS_CHECK_DIR||os.tmpdir(),'atlas-delivery-')));
  const peerPath=path.join(root,'second');
  let first,second,relay,browser;
  try{
    relay=await services(root);await relay.start();
    first=await client(path.join(root,'first'));second=await client(peerPath);
    await first.team('profile',{name:'Илья',language:'ru'});
    await second.team('profile',{name:'Аня',language:'ru'});
    const source=await project(first,'Оформление заказа',['Выбор доставки','Переход к оплате']);
    const pair=JSON.parse(relay.pair());
    assert.equal(new URL(pair.url).hostname,'127.0.0.1');
    await first.team('pair',pair);
    const {board,link}=await first.team('share',{board:source,role:'editor',server:pair.url});
    const {words}=await second.team('join',{link});
    const state=await waitForRoom(first,board,s=>s.room.pending);
    await first.team('accept',{board,device:state.room.pending,words});
    await waitForRoom(second,board,s=>s.room.state==='active');
    await waitForRoom(first,board,s=>s.room.queued===0&&s.room.state==='active');
    browser=await pw[engine].launch({headless:true,executablePath:process.env.ATLAS_EXECUTABLE||undefined});
    const page=await browser.newPage({locale:'ru-RU',viewport:{width:1290,height:840},reducedMotion:'reduce'});
    const errors=[];
    page.on('pageerror',err=>errors.push(err.message));
    await page.route(/^https?:\/\/(?!127\.0\.0\.1:)/,r=>{errors.push('Внешний запрос');return r.abort();});
    await page.goto(first.origin+'/index.html?item='+board);
    const panel=page.locator('#atlasConnect');
    await page.locator('#teamServer').click();
    await panel.getByText('Служба на связи',{exact:true}).waitFor();
    await second.stop();second=null;
    await relay.stop();
    const update='Правка B · меняем подпись';
    await first.team('message',{board,text:update,anchor:{id:'step1'}});
    await panel.getByText('Сохранены на этом Mac',{exact:true}).waitFor();
    await panel.getByText('Нет связи со службой',{exact:true}).waitFor();
    await shot(page,'local');
    await relay.start();
    await panel.getByText('Приняты службой',{exact:true}).waitFor();
    await panel.getByText('Очередь пуста',{exact:true}).waitFor();
    await shot(page,'accepted');
    second=await client(peerPath);
    await panel.getByText('Применены на втором Mac',{exact:true}).waitFor({timeout:40000});
    assert.equal((await second.team('state',{board})).feed.filter(e=>e.text===update).length,1);
    await shot(page,'applied');
    await button(panel,'Закрыть').click();
    await button(page,'Применены на втором Mac').waitFor();
    await page.setViewportSize({width:390,height:844});
    await page.locator('.ws-menu summary').click();
    await button(page.locator('.ws-menu'),'Обмен данными').click();
    await panel.getByText('Применены на втором Mac',{exact:true}).waitFor();
    await peerStates(page,board);
    assert.deepEqual(errors,[]);
    console.log('PASS',engine,'две локальные копии, очередь, квитанции, состояния коллеги и узкое окно RU/EN');
  }finally{
    await browser?.close();await second?.stop();await first?.stop();await relay?.stop();
    await fs.rm(root,{recursive:true,force:true});
  }
}
run().catch(error=>{console.error(error);process.exitCode=1;});
