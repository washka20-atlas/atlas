const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const http = require('node:http');
const {once} = require('node:events');
const {randomUUID} = require('node:crypto');
const path = require('node:path');
const os = require('node:os');
const {client,configuredLibrary} = require('./clients.cjs');
const pw = require(process.env.ATLAS_PLAYWRIGHT || 'playwright');
const engine = process.env.ATLAS_ENGINE || 'chromium';

const firstOpinion='В A линия соединяет точки. Из-за этого кажется, что замеры не прерывались.';
const secondOpinion='В B есть разрыв. Добавьте к нему время последнего успешного замера.';
const conclusion='Выбрать B. Подписать интервал без замеров и не соединять точки.';
async function seed(owner,title) {
  const id=randomUUID(),screens=['a','b'].map(key=>({id:key,file:key+'.html',
    title:key==='a'?'Сплошная линия':'С разрывом',width:500,height:300}));
  const files=Object.fromEntries(screens.map(s=>[s.file,`<link rel="stylesheet" href="chart.css">
    <h2>${title}</h2><section>Запросы<br><b>1 428</b></section><section>Задержка<br><b>124 мс</b></section>
    <svg viewBox="0 0 450 140"><path stroke="#284248" d="M0 25H450M0 75H450M0 125H450"/>
    <path stroke="#6be3be" fill="none" stroke-width="2.5"
      d="M0 98L31 104 42 73 60 95 92 44 108 56 119 23 126 78 145 79 151 64 163 75 174 61 184 86${s.id==='a'?'L':'M'}255 77
        L278 89 290 47 302 72 319 26 343 66 367 82 386 53 395 93 421 91 436 78 450 90"/></svg>
    <footer>14:22　　　　　　　　　14:34　　　　　　　　　14:46</footer>`]));
  files['chart.css']='body{color:white;background:#162223;padding:10px 15px;font:16px system-ui}'+
    'h2{font-size:20px;margin:0 0 18px;border-bottom:1px solid #334347;padding-bottom:10px}'+
    'section{display:inline-block;width:50%}b{font-size:22px}footer{color:#abc3cc;font:14px monospace}';
  await owner.api('items?id='+id,{rev:0,value:{id,title,package:{name:title,schema:1,key:id,screens,files},
    time:Date.now(),count:2,kind:'board'}});
  return id;
}

const button=(node,name)=>node.getByRole('button',{name,exact:true});
async function shot(page,id) {
  if(process.env.ATLAS_SHOTS) {
    await page.evaluate(()=>document.fonts.ready);
    await page.waitForFunction(()=>!document.querySelector('.atlas-preview-wait'));
    await page.screenshot({path:path.join(process.env.ATLAS_SHOTS,engine+'-'+id+'.png'),animations:'disabled'});
  }
}

async function extras(root) {
  const more=root.locator('.aq-more summary');
  if(await more.count())await more.click();
}
async function startBatch(p,root,question) {
  await extras(root);
  await button(root,'Выбрать проекты для разбора').click();
  const dialog=p.getByRole('dialog',{name:'Параллельный разбор'});
  await dialog.getByLabel('Вопрос для проектов').fill(question);
  await dialog.getByLabel('Шлюз').check();
  await dialog.getByLabel('Формат').selectOption('consensus');
  await button(dialog,'Проверить запросы').click();
  await button(dialog,'Отправить запросы').waitFor();
  assert.equal(await dialog.getByText('Полный контекст',{exact:true}).count(),2);
  return dialog;
}

(async()=>{
  const directory=await fs.realpath(await fs.mkdtemp(path.join(process.env.ATLAS_CHECK_DIR||os.tmpdir(),'atlas-tasks-')));
  let home,browser,held;
  const calls=[],errors=[],prompts=[];
  const models=http.createServer(async(req,res)=>{
    if(req.method==='GET'){res.end(JSON.stringify({data:[{id:'one'},{id:'two'}]}));return;}
    let body='';
    for await(const part of req)body+=part;
    const {messages,model}=JSON.parse(body);
    const prompt=messages[0].content;
    calls.push(model);prompts.push(prompt);
    if(prompt.includes('Сбой помощника')){res.writeHead(401);res.end();return;}
    if(prompt.includes('Контроль остановки')){held=res;return;}
    const review=model==='two'&&prompt.includes('Проверить роль')?'Не хватает причины':'APPROVE';
    const content=prompt.includes('ATLAS_DRAFT')?conclusion:prompt.includes('ATLAS_REVIEW')?review:
      model==='one'?firstOpinion:secondOpinion;
    res.writeHead(200,{'Content-Type':'application/json'});
    res.end(JSON.stringify({choices:[{message:{content}}]}));
  });
  try {
    models.listen(0,'127.0.0.1');await once(models,'listening');
    home=await client(path.join(directory,'owner'));
    await configuredLibrary(home.origin);
    const a=await seed(home,'Пульс'),b=await seed(home,'Шлюз');
    const ids=[];
    for(const model of ['one','two']){
      const {id}=await home.team('model_save',{config:{kind:'openai',model,name:'Сравнение',url:'http://127.0.0.1:'+models.address().port+'/v1'}});
      ids.push(id);
    }
    await home.team('message',{board:a,text:'Сравним обе версии',anchor:{id:'a',ids:['a','b']}});
    await home.team('message',{board:b,text:'Проверить роль',anchor:{id:'b'}});
    browser=await pw[engine].launch({headless:true,executablePath:process.env.ATLAS_EXECUTABLE||undefined});
    const p=await browser.newPage({locale:'ru-RU',viewport:{width:1376,height:852},reducedMotion:'reduce'});
    p.setDefaultTimeout(12000);
    p.on('pageerror',e=>errors.push(e.message));
    await p.goto(home.origin+'/index.html?item='+a);
    await p.locator('#mode-jobs').click();
    const tasks=p.locator('#atlasTasks');
    await tasks.getByText('Заданий пока нет',{exact:true}).waitFor();
    await shot(p,'empty');
    const question='Как показать пропущенные измерения?';
    const batch=await startBatch(p,tasks,question);
    assert.equal(calls.length,0);
    assert.ok(await button(batch,'Отправить запросы').isDisabled());
    await shot(p,'preview');
    await home.team('message',{board:b,text:'Новый контекст до подтверждения'});
    for(const item of await batch.getByRole('checkbox',{name:/Разрешаю отправку/}).all())await item.check();
    await button(batch,'Отправить запросы').click();
    await batch.getByText('Контекст изменился. Откройте его заново.',{exact:true}).waitFor();
    await batch.getByText('Запрос отправлен',{exact:true}).waitFor();
    await button(batch,'Повторить проверку').click();
    await button(batch,'Отправить запросы').waitFor();
    assert.equal(await batch.getByText('Полный контекст',{exact:true}).count(),1);
    const approval=batch.getByRole('checkbox',{name:/Разрешаю отправку.+Шлюз/});
    assert.ok(!await approval.isChecked());
    assert.ok(await button(batch,'Отправить запросы').isDisabled());
    await tasks.getByText('Общий ответ ИИ',{exact:true}).first().waitFor();
    await tasks.getByText(conclusion,{exact:true}).waitFor();
    assert.equal((await home.team('state',{board:b})).jobs.length,0);
    assert.equal(calls.length,5);
    assert.equal(new Set(calls).size,2);
    assert.ok(prompts.every(content=>content.includes('Сравним обе версии')&&!content.includes('Проверить роль')));
    await approval.check();
    await button(batch,'Отправить запросы').click();
    await batch.getByText('Запрос отправлен',{exact:true}).waitFor();
    await button(batch,'Закрыть').click();
    await button(tasks,'Все проекты').click();
    await p.getByRole('heading',{name:'Задачи',exact:true}).waitFor();
    await button(tasks,'Все').click();
    await tasks.getByText('Нет согласия',{exact:true}).first().waitFor();
    assert.equal(calls.length,10);
    assert.ok(prompts.slice(5).every(content=>content.includes('Проверить роль')&&!content.includes('Сравним обе версии')));
    const rejected=tasks.getByRole('button',{name:/Шлюз.*Нет согласия/});
    const rejectedButton=await rejected.elementHandle();
    await rejected.click();
    await tasks.getByText('Не хватает причины',{exact:true}).waitFor();
    assert.ok(await rejectedButton.evaluate(btn=>btn.isConnected&&btn.getAttribute('aria-pressed')==='true'));
    await tasks.getByText('Черновик без подтверждения',{exact:true}).waitFor();
    await tasks.getByRole('button',{name:/Пульс.*Общий ответ ИИ/}).click();
    await tasks.getByText(firstOpinion,{exact:true}).waitFor();
    await tasks.getByText(secondOpinion,{exact:true}).waitFor();
    assert.equal(await tasks.locator('iframe[sandbox=""]').count(),2);
    const other=await home.team('ask',{board:b,text:'Нужен ли доступ',mode:'single',models:[ids[0]],anchor:{id:'b'}});
    const otherRequest=tasks.getByRole('button',{name:/Нужен ли доступ/});
    await otherRequest.waitFor();
    await button(tasks,'Открыть в проекте').click();
    await tasks.getByRole('heading',{name:'Задачи проекта'}).waitFor();
    assert.equal(await otherRequest.count(),0);
    const preview=tasks.frameLocator('iframe').first();
    await preview.getByRole('heading',{name:'Пульс'}).waitFor();
    assert.equal(await preview.locator('body').evaluate(el=>getComputedStyle(el).backgroundColor),'rgb(22, 34, 35)');
    const chooseA=tasks.locator('[data-choice="a"]');
    await chooseA.waitFor();
    const reviewed=tasks.getByRole('button',{name:/Пульс.*Общий ответ ИИ/});
    await reviewed.getByText('Нужно решение',{exact:true}).waitFor();
    await button(tasks,'Нет решения').click();
    await reviewed.waitFor();
    await button(tasks,'Все').click();
    await chooseA.waitFor();
    await shot(p,'overview');
    await button(tasks,'Все проекты').click();
    await p.getByRole('heading',{name:'Задачи',exact:true}).waitFor();
    await button(tasks,'Нужно разрешение').click();
    await otherRequest.waitFor();
    assert.equal(await reviewed.count(),0);
    await button(tasks,'Завершены').click();
    await reviewed.waitFor();
    assert.equal(await otherRequest.count(),0);
    await button(tasks,'Все').click();
    await reviewed.click();
    await button(tasks,'Открыть в проекте').click();
    await chooseA.click();
    await tasks.getByText('Вариант утверждён',{exact:true}).waitFor();
    const [approved]=await home.team('ballots',{board:a,ids:['a']});
    assert.ok(approved.mine&&approved.accepted);
    await reviewed.getByText('Принят A',{exact:true}).waitFor();
    await button(tasks,'Решено').click();
    await reviewed.waitFor();
    assert.equal(await otherRequest.count(),0);
    assert.equal(await rejected.count(),0);
    await chooseA.click();
    await reviewed.waitFor({state:'hidden'});
    await button(tasks,'Нет решения').click();
    await reviewed.getByText('Нужно решение',{exact:true}).waitFor();
    await button(tasks,'Все').click();
    await tasks.getByText('Достаточно одного голоса',{exact:true}).waitFor();
    const [withdrawn]=await home.team('ballots',{board:a,ids:['a']});
    assert.ok(!withdrawn.mine&&!withdrawn.accepted);
    await button(tasks,'Сравнить на холсте').click();
    await p.locator('body[data-mode=canvas]').waitFor();
    await p.keyboard.press('Escape');
    await p.locator('#mode-jobs').click();
    await button(tasks,'Все проекты').click();
    await p.getByRole('heading',{name:'Задачи',exact:true}).waitFor();
    await button(tasks,'В работе').click();
    await otherRequest.click();
    await tasks.getByRole('heading',{name:'Нужен ли доступ',exact:true}).waitFor();
    await tasks.getByRole('button',{name:/Открыть на холсте/}).click();
    await p.waitForFunction(id=>new URLSearchParams(location.search).get('item')===id&&window.atlasCanvas?.selection().id==='b',b);
    await button(p,'К проектам').waitFor();
    await p.locator('.ws-menu summary').click();
    await button(p,'К задаче').click();
    await tasks.getByRole('heading',{name:'Нужен ли доступ'}).waitFor();
    assert.equal(await otherRequest.getAttribute('aria-pressed'),'true');
    await extras(tasks);await button(tasks,'История').click();
    const history=p.getByRole('dialog',{name:'История заданий'});
    await history.getByRole('button',{name:/Нужен ли доступ/}).click();
    await p.getByRole('dialog',{name:'Задание',exact:true}).waitFor();
    await button(p.getByRole('dialog',{name:'Задание',exact:true}),'Отклонить').click();
    await p.waitForFunction(()=>document.querySelector('.team-dialog[open]')===null);
    const after=(await home.team('state',{board:b})).jobs.find(j=>j.request===other.id);
    assert.equal(after.state,'declined');assert.equal(calls.length,10);
    await p.setViewportSize({width:390,height:844});
    assert.ok(await p.evaluate(()=>document.documentElement.scrollWidth<=innerWidth));
    await shot(p,'mobile');
    const en=await browser.newPage({locale:'en-US',colorScheme:'dark',viewport:{width:1230,height:820}});
    en.setDefaultTimeout(12000);
    en.on('pageerror',e=>errors.push(e.message));
    await en.goto(home.origin+'/index.html?item='+a);
    await en.locator('#mode-jobs').click();
    const english=en.locator('#atlasTasks');
    await english.getByRole('heading',{name:'Project tasks'}).waitFor();
    await english.getByText('Joint answer',{exact:true}).first().waitFor();
    await english.getByText(firstOpinion,{exact:true}).waitFor();
    await english.frameLocator('iframe').first().getByRole('heading',{name:'Пульс'}).waitFor();
    await en.locator('html[data-atlas-color=dark]').waitFor();
    await english.getByText('Decision needed',{exact:true}).waitFor();
    assert.equal(await english.locator('.aq-request').count(),1);
    await shot(en,'dark');
    await button(english,'Decided').click();
    await english.getByText('No tasks match this filter.',{exact:true}).waitFor();
    await button(english,'Undecided').click();
    await english.getByText(firstOpinion,{exact:true}).waitFor();
    await button(english,'Discuss').click();
    await en.locator('body[data-mode=chat]').waitFor();
    await en.locator('#mode-jobs').click();
    await english.getByText(firstOpinion,{exact:true}).waitFor();
    assert.equal(await button(english,'Undecided').getAttribute('aria-pressed'),'true');
    await extras(english);
    await english.locator('.aq-more summary').press('Escape');
    assert.ok(await button(english,'History').isHidden());
    await extras(english);await button(english,'History').click();
    await en.getByRole('dialog',{name:'Task history'}).waitFor();
    await en.keyboard.press('Escape');
    await extras(english);await button(english,'Choose projects to review').click();
    await en.getByRole('dialog',{name:'Parallel review'}).getByText('Maximum calls: 1',{exact:true}).waitFor();
    await en.keyboard.press('Escape');
    await en.close();
    await p.setViewportSize({width:1150,height:800});
    const questionPair='Проверить оба проекта';
    await extras(tasks);await button(tasks,'Выбрать проекты для разбора').click();
    await batch.getByLabel('Вопрос для проектов').fill(questionPair);
    await batch.getByLabel('Пульс',{exact:true}).check();
    await batch.getByLabel('Формат').selectOption('both');
    await button(batch,'Проверить запросы').click();
    const approvals=batch.getByRole('checkbox',{name:/Разрешаю отправку/});
    await approvals.nth(1).waitFor();
    await approvals.first().check();
    assert.ok(await button(batch,'Отправить запросы').isDisabled());
    await approvals.nth(1).check();
    await button(batch,'Отправить запросы').click();
    await batch.getByText('Запрос отправлен',{exact:true}).nth(1).waitFor();
    await button(batch,'Закрыть').click();
    await button(tasks,'Все проекты').click();
    await p.getByRole('heading',{name:'Задачи',exact:true}).waitFor();
    await button(tasks,'Все').click();
    await tasks.getByRole('button',{name:/Проверить оба проекта.*Пульс.*Два ответа/}).waitFor();
    await tasks.getByRole('button',{name:/Проверить оба проекта.*Шлюз.*Два ответа/}).click();
    await button(tasks,'Открыть в проекте').click();
    await button(tasks,'Собрать общий ответ').click();
    const joint=p.getByRole('dialog',{name:'Спросить ИИ'});
    assert.equal(await joint.getByLabel('Формат').inputValue(),'consensus');
    assert.equal(await joint.getByLabel('Вопрос или задание').inputValue(),questionPair);
    await button(joint,'Закрыть').click();
    assert.equal(calls.length,14);
    await button(tasks,'Обсудить').click();
    await p.locator('body[data-mode=chat]').waitFor();
    await p.locator('#mode-jobs').click();
    const text='Контроль остановки '+'a'.repeat(220);
    const args={board:b,text,models:[ids[0]],mode:'single'};
    const {version}=await home.team('preview',args);
    const running=await home.team('ask',{...args,version,confirmed:true});
    await tasks.getByRole('button',{name:/Контроль остановки/}).click();
    await tasks.getByRole('button',{name:/Управление заданием/}).click();
    const modal=p.getByRole('dialog',{name:'Задание',exact:true});
    await button(modal,'Отменить задание').click();
    await modal.waitFor({state:'hidden'});
    const cancelled=(await home.team('state',{board:b})).jobs.find(j=>j.request===running.id);
    assert.equal(cancelled.state,'cancelled');
    await tasks.getByText('Отменено',{exact:true}).first().waitFor();
    const failing={...args,text:'Сбой помощника',anchor:{id:'b'}};
    const probe=await home.team('preview',failing);
    await home.team('ask',{...failing,version:probe.version,confirmed:true});
    const broken=tasks.locator('.aq-request').filter({hasText:'Сбой помощника'});
    await broken.getByText('Ошибка помощника',{exact:true}).waitFor();
    await broken.click();
    assert.ok(await broken.getByText('Нужно решение').isHidden());
    await tasks.getByText('Сервис не принял ключ API. Проверьте его в настройках помощника.',{exact:true}).first().waitFor();
    await shot(p,'failure');
    await button(tasks,'Настроить помощника').click();
    const prefs=p.locator('#atlasPreferences');
    await prefs.getByRole('heading',{name:'Настроить помощника'}).waitFor();
    assert.equal(await prefs.getByLabel('Имя в обсуждениях',{exact:true}).inputValue(),'Сравнение');
    assert.equal(await prefs.locator('#atlasModel').inputValue(),'one');
    await button(prefs,'Закрыть').click();
    await prefs.waitFor({state:'hidden'});
    assert.equal(await broken.getAttribute('aria-pressed'),'true');
    assert.ok(await tasks.evaluate(el=>el.clientWidth===el.scrollWidth));
    assert.deepEqual(errors,[]);
    console.log('PASS isolated projects, joint review and dissent, consent retry, votes, history, cancellation, dark mode and mobile');
  } finally {
    held?.destroy();await browser?.close();if(home)await home.stop();
    models.closeAllConnections();models.close();await fs.rm(directory,{recursive:true,force:true});
  }
})().catch(err=>{console.error(err);process.exitCode=1});
