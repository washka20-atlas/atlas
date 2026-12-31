'use strict';
(async function library(){
  const qs=new URLSearchParams(location.search);
  const localItem=qs.get('item');
  let disk=Array.isArray(globalThis.atlasDiskCatalog)?globalThis.atlasDiskCatalog:[];
  const plural=new Intl.PluralRules('ru');
  function qty(n,words){return n+' '+words[{one:0,few:1}[plural.select(n)]??2];}
  const boardWords=['холст','холста','холстов'],screenWords=['экран','экрана','экранов'],artWords=['артефакт','артефакта','артефактов'];
  async function addItem(pkg,kind,id){
    normalize(pkg);
    const record={id,kind,title:pkg.name,count:pkg.screens.length,time:Date.now(),package:pkg};
    await entryIO('put',record);return record;
  }
  async function readImport(file){
    const raw=await file.text();
    // Read the data block without mounting or running the imported document.
    const tree=document.createElement('template');tree.innerHTML=raw;
    const embedded=tree.content.querySelector('script#seed[type="application/json"]');
    let pkg,kind;
    if(embedded){
      pkg=JSON.parse(embedded.textContent);normalize(pkg);kind='board';
      pkg={...pkg,key:crypto.randomUUID(),name:String(pkg.name||file.name),demo:false};
    }else{
      const meta=inferred(file.name,raw);
      pkg=packageFrom({[file.name]:raw},{name:meta.title,screens:[meta]});kind='artifact';
    }
    const hash=await crypto.subtle.digest('SHA-256',new TextEncoder().encode(raw));
    const base='import-'+Array.from(new Uint8Array(hash),n=>n.toString(16).padStart(2,'0')).join('');
    let id=base,attempt=0;
    while((await catalogMeta(id))?.purged)id=base+'~'+(++attempt);
    if(await entryIO('get',id)){
      if(!(await catalogMeta(id))?.trashed)return false;
      await catalogMeta(id,{trashed:false});return true;
    }
    await addItem(pkg,kind,id);return true;
  }
  async function importResult(list){
    const html=list.filter(f=>/\.html?$/i.test(f.name));if(!html.length)throw Error('Выберите HTML-файлы.');
    let added=0;const failures=[];for(const f of html){try{if(await readImport(f))added++;}catch{failures.push(f.name);}}
    return 'Добавлено: '+added+(failures.length?'. Не удалось прочитать: '+failures.join(', '):'.');
  }
  if(localItem){
    const row=disk.find(x=>x.id===localItem)||await entryIO('get',localItem);
    const meta=await catalogMeta(localItem);
    if(!row?.package || meta?.purged)throw Error('Элемент не найден в этой библиотеке.');
    seed=row.package;localKey='atlas-library-view:'+location.pathname+':'+row.id;
    if(!row.id.startsWith('disk:'))window.atlasSaveLibraryDraft=async next=>{
      await addItem({...next,name:next.name||row.title},next.screens.length>1?'board':row.kind,row.id);
    };
    if(row.kind==='artifact'){
      // Older disk artifacts can have a saved multi-screen draft. Keep those on the canvas.
      const pkg=await cacheGet(':draft') || seed;
      if(pkg.screens.length===1){
        const [screen]=normalize(pkg),title=meta?.title||row.title;
        if(pkg===seed&&!meta?.title&&disk.includes(row))await registerSample(row.id,pkg);
        standaloneArtifact=screen;
        document.body.classList.add('artifact-view');
        homeLink.prepend(toolIcon('arrow-left'));
        const viewer=el('main','artifact-content'),frame=rawNode('iframe','live-frame');
        const caption=()=>{
          frame.title=byId('projectname').textContent=sampleText(pkg,title);
          document.title=frame.title+' · Атлас';
        };
        caption();
        if(samples.has(pkg))window.addEventListener('atlas-language',caption);
        frame.setAttribute('sandbox','allow-scripts');frame.referrerPolicy='no-referrer';
        screen.live=frame;frame.srcdoc=source(screen,true,pkg);
        viewer.append(frame);stage.closest('main').replaceWith(viewer);mountAnnotations(screen);enterScene();
        window.atlasImportIntoLibrary=async list=>tell(await importResult(list));
        return;
      }
    }
    document.title=row.title+' · Атлас';await start();
    await receiveLibrarySelection();return;
  }

  document.body.classList.add('library');document.title='Библиотека · Атлас';
  const hub=el('div');hub.id='library';
  const sourceURL = new URL('ui/hub.js', libraryURL);
  await new Promise((ok,fail)=>{
    const script=el('script');script.src=sourceURL.href;script.onload=ok;
    script.onerror=()=>fail(Error('Не удалось загрузить рабочий стол Атласа.'));
    document.head.append(script);
  });
  const shell=window.createAtlasHub(hub);
  document.body.append(hub);
  let removal=null,busy=false;
  window.atlasFlushLibrary=async(suspend=false)=>{
    await Promise.all([shell.pending,saveQueue,writeQueue]);
    return !busy&&!failedSaves.size&&(suspend||(!shell.unsaved&&!document.querySelector('dialog[open]')));
  };
  const driver=await window.mountAtlasLibrary?.(hub,()=>render(true));
  let handlers;
  const available=(row,state=handlers)=>!driver||state?.[row.kind==='artifact'?'artifacts':'canvas']===true;
  const openFolderButton=el('button','','Открыть папку проекта…');
  openFolderButton.title='Открыть папку с HTML отдельным холстом';
  openFolderButton.onclick=()=>byId('dir').click();byId('hub-imports').append(openFolderButton);
  if(window.atlasHost){
    const workspace=el('a','libworkspace','Рабочая папка');
    workspace.title='Открыть рабочую папку Атласа';workspace.href='/index.html?workspace=1';
    byId('hub-imports').append(workspace);
  }
  const recentLink=el('a','libworkspace');recentLink.hidden=true;
  async function recentBoard(){
    recentLink.removeAttribute('data-example');
    recentLink.removeAttribute('data-time');
    let last;
    try{last=window.atlasHost?await window.atlasHost.api('recent'):JSON.parse(localStorage.getItem('atlas-recent-board'));}catch{}
    if(window.atlasHost && last?.id==='board:atlas-desktop-workspace'){
      recentLink.hidden=false;recentLink.href='/index.html?workspace=1';recentLink.textContent='Продолжить · Рабочая папка';return;
    }
    const row=last?.id && rows.find(r=>(r.id===last.id||r.metaId===last.id)&&!r.trashed);
    const example=rows.find(r=>r.id==='disk:examples/live.html'&&!r.trashed);
    recentLink.hidden=!row&&!example;
    if(!row && example){recentLink.href=href(example);recentLink.setAttribute('data-example','');recentLink.textContent='Попробовать пример · '+example.title;}
    if(row){recentLink.dataset.time=String(last.time);recentLink.href=href(row);recentLink.textContent='Продолжить · '+row.title;}
    return row;
  }
  if(window.atlasHost){
    const input=el('input');input.type='file';input.accept='.json,.atlas';input.hidden=true;
    const open=el('button','','Импорт проекта…');open.title='Восстановить отдельную копию проекта с историей и обсуждением';
    open.onclick=()=>input.click();input.onchange=guarded(async()=>{
      const file=input.files[0];input.value='';if(!file)return;
      const archive=JSON.parse(await file.text());
      const result=await window.atlasHost.api('project',{action:'import',archive});
      await goToScene(result.path);
    });byId('hub-imports').append(open,input);
  }
  hub.addEventListener('click',e=>{
    const a=e.target.closest('a[href]');if(!a || e.defaultPrevented || e.button!==0 || e.altKey || e.ctrlKey || e.metaKey || e.shiftKey || a.target || a.hasAttribute('download'))return;
    if(a.origin!==location.origin)return;
    const item=new URL(a.href).searchParams.get('item');
    const plugin=window.webkit?.messageHandlers?.atlasArtifacts;
    if(plugin && location.pathname==='/index.html' && qs.has('library') && item && !item.startsWith('disk:') &&
       rows.some(row=>row.kind==='artifact'&&row.id===item&&!row.trashed&&available(row))){
      e.preventDefault();plugin.postMessage(item);return;
    }
    e.preventDefault();goToScene(a.href,shell.pending).catch(report);
  });
  window.atlasAppearance.bind(hub.querySelector("select[data-atlas-appearance]"));
  const query=byId('libquery'),results=byId('libresults'),dialog=byId('libdialog'),files=byId('libfiles');
  byId('libimport').prepend(toolIcon('folder-open'));byId('libnew').prepend(toolIcon('plus'));query.parentElement.prepend(toolIcon('search'));
  let rows=[],kind='all',mode='grid',covers;
  let editing=null,refreshId=0;
  const form=dialog.querySelector('form'),nameInput=form.elements.title;
  const actions=new WeakMap();
  try{mode=localStorage.getItem('atlas-library-view-mode')==='rows'?'rows':'grid';}catch{}
  await shell.restore();
  if(shell.mode)mode=shell.mode;
  function href(row){return row.href || ('index.html?item='+encodeURIComponent(row.id));}
  function sizeCover(cover){
    const sheets=cover.querySelectorAll('.libsheet'),w=cover.clientWidth-24,h=cover.clientHeight-20;
    for(const sheet of sheets){
      const f=sheet.firstElementChild,ow=parseFloat(f.style.width),oh=parseFloat(f.style.height);
      const k=Math.max(.001,Math.min(h/oh,(w-6*(sheets.length-1))/(sheets.length*ow)));
      sheet.style.width=ow*k+'px';sheet.style.height=oh*k+'px';f.style.transform='scale('+k+')';
    }
  }
  const reads=[],maxReads=2;
  let reading=0;
  function nextRead(){
    while(reading<maxReads&&reads.length){
      const {url,signal,resolve,reject}=reads.shift();
      if(signal.aborted){resolve(null);continue;}
      reading++;
      fetch(url,{signal,cache:'no-store',headers:{'X-Atlas-Client':'1'}}).then(response=>{
        if(!response.ok)throw Error('Не удалось загрузить сведения о проекте.');
        return response.json();
      }).then(resolve,reject).finally(()=>{reading--;nextRead();});
    }
  }
  function readScreens(row,screens,signal,term=''){
    const params=new URLSearchParams({view:term?'search':'preview',id:row.draftKey||row.id});
    for(const s of screens)params.append('screen',s.id);
    if(term)params.set('q',term.replace(/^#/,''));
    const url='/api/'+(row.draftKey?'drafts':'items')+'?'+params;
    return new Promise((resolve,reject)=>{
      reads.push({url,signal,resolve,reject});nextRead();
    });
  }
  function releaseCover(cover){
    cover._request?.abort();cover._request=null;
    if(!shell.privateView||cover.querySelector('iframe'))cover.replaceChildren();
  }
  async function showCover(cover,row,screen){
    if(window.atlasPagePaused)return;
    if(!available(row))return;
    let p=row.preview||row.package;
    if(!p?.screens.length){cover.append(el('span','libplaceholder','Пустой холст'));return;}
    const selected=screen||p.screens.find(s=>s.id===shell.cover(row));
    let visible=selected?[selected]:p.screens.slice(0,mode==='rows'||(p.screens[0]?.width||1920)>1100?1:3);
    if(!p.files&&window.atlasHost){
      const request=cover._request=new AbortController();
      try{
        p=await readScreens(row,visible,request.signal);
        if(request.signal.aborted||shell.privateView||!cover.getClientRects().length)return;
        visible=p.screens;
      }catch(error){
        if(!request.signal.aborted)cover.append(el('span','libplaceholder','Не удалось загрузить сведения о проекте.'));
        return;
      }finally{if(cover._request===request)cover._request=null;}
    }
    for(const s of visible){
      const ow=Math.min(8192,Math.max(100,+s.width||(row.kind==='artifact'?600:1920))),oh=Math.min(8192,Math.max(100,+s.height||(row.kind==='artifact'?380:1080)));
      const sheet=el('div','libsheet');
      const frame=rawNode('iframe');frame.setAttribute('sandbox','');frame.tabIndex=-1;frame.setAttribute('aria-hidden','true');frame.title=s.title||row.title;
      frame.style.width=ow+'px';frame.style.height=oh+'px';
      frame.srcdoc=source(s,false,p);sheet.append(frame);cover.append(sheet);
    }
    sizeCover(cover);
  }
  const emptyTrash=el('button','empty-trash','Очистить корзину');
  emptyTrash.type='button';
  hub.querySelector('.libtools .right').prepend(emptyTrash);
  let visibleTrash=[];
  emptyTrash.onclick=()=>confirmPurge(visibleTrash,true);
  const groups=new Map(),emptyMessage=el('p','libempty');
  const clearSearch=el('button','libclear','Сбросить поиск');
  clearSearch.onclick=()=>{query.value='';filterResults();query.focus();};
  results.append(emptyMessage);
  for(const [type,title] of [['board','Холсты'],['artifact','HTML-артефакты']]){
    const heading=el('h2','',title),grid=el('div','libgrid');results.append(heading,grid);groups.set(type,{heading,grid});
  }
  let renderedMode='';
  function fingerprint(row){
    return JSON.stringify([row.metaId||row.id,row.title,row.savedTitle,row.time,row.rev,row.draftRev,row.count,row.trashed,row.ticket,available(row),window.atlasScope?.sectionEnabled('trash'),
      shell.cover(row),shell.privateView,shell.pinned(row),shell.isUnread(row),shell.members(row),shell.identity(row)]);
  }
  const sizing=new ResizeObserver(entries=>{
    for(const entry of entries)if(entry.target.childElementCount)sizeCover(entry.target);
  });
  covers=new IntersectionObserver(entries=>{
    if(shell.privateView)return;
    for(const {target,isIntersecting} of entries){
      if(!isIntersecting||!target.isConnected||!renderedMode)releaseCover(target);
      else if(!target.childElementCount&&!target._request)showCover(target,target._row).catch(report);
    }
  },{rootMargin:window.atlasHost?'0px':'120px'});
  function pauseCovers(){
    if(!renderedMode)return;
    renderedMode='';
    for(const cover of results.querySelectorAll('.libcover')){
      covers.unobserve(cover);releaseCover(cover);
    }
  }
  function render(animate=false){
    if(window.atlasPagePaused)return;
    const from=new Map(),moving=animate===true && sceneReady && !motionPreference.matches;
    if(moving)for(const card of results.querySelectorAll('.libentry')){
      const r=card.getBoundingClientRect();if(nearView(r))from.set(card.dataset.key,r);
    }
    emptyTrash.hidden=kind!=='trash';
    visibleTrash=[];emptyTrash.disabled=true;

    const active=rows.filter(x=>!x.trashed);
    byId('libstats').textContent=[qty(active.filter(x=>x.kind==='board').length,boardWords),qty(active.filter(x=>x.kind==='artifact').length,artWords)].join(' · ');
    const labels={grid:'Показать списком',rows:'Показать сеткой'},toggle=byId('libview');
    shell.displayMode(toggle,mode);toggle.title=labels[mode];toggle.setAttribute('aria-label',labels[mode]);
    shell.filter(query.value,kind,rows);
    if(window.atlasHost&&(byId('hub-catalog').hidden||document.hidden)){pauseCovers();return;}
    const found=shell.select(rows,kind,query.value);
    if(kind==='trash'){
      visibleTrash=found.filter(row=>row.trashed&&available(row));
      emptyTrash.disabled=!visibleTrash.length;
      const filtered=query.value.trim()||driver&&driver.filter!=='all';
      emptyTrash.textContent=filtered?'Очистить найденное…':'Очистить корзину';
    }
    emptyMessage.hidden=!!found.length;
    const searching=!!query.value.trim();
    emptyMessage.textContent=searching?'По этому запросу ничего не найдено.':kind==='trash'?'Корзина пуста.':kind==='shared'?'Здесь пока нет общих проектов. Войдите по приглашению или пригласите коллегу из меню проекта.':!active.length?'Создайте первый холст, откройте папку с HTML или импортируйте сохранённый проект.':'Здесь пока нет элементов этого типа.';
    if(searching&&!found.length)emptyMessage.append(clearSearch);
    for(const [type,{heading,grid}] of groups){
      const group=found.filter(r=>r.kind===type),wanted=new Map(group.map(r=>[r.id,fingerprint(r)]));
      for(const entry of [...grid.children]){
        if(wanted.get(entry.dataset.key)!==entry._stamp){
          const cover=entry.querySelector('.libcover');
          covers.unobserve(cover);sizing.unobserve(cover);releaseCover(cover);entry.remove();
        }
      }
      grid.hidden=!group.length;heading.hidden=grid.hidden||type==='board'||kind==='artifact';grid.className='libgrid '+mode;
      const kept=new Map([...grid.children].map(n=>[n.dataset.key,n]));let next=grid.firstElementChild;
      for(const row of group){
        const prev=kept.get(row.id);
        if(prev){
          if(prev!==next)grid.insertBefore(prev,next);
          next=prev.nextElementSibling;
          if(renderedMode!==mode){
            const cover=prev.querySelector('.libcover');
            releaseCover(cover);covers.unobserve(cover);covers.observe(cover);
          }
          continue;
        }
        const entry=el('article','libentry'),card=el(row.trashed?'div':'a','libcard');entry.dataset.key=row.id;entry._stamp=wanted.get(row.id);card.dataset.kind=row.kind;
        if(!row.trashed){card.href=href(row);card.setAttribute('aria-label','Открыть '+row.title);}
        const cover=el('div','libcover');cover.setAttribute('aria-hidden','true');cover.inert=true;cover._row=row;
        const meta=el('div','libmeta'),details=el('small');
        details.append(row.kind==='artifact'?'HTML':qty(row.count,screenWords),' · ',window.atlasLanguage.date(row.time));
        if(!available(row)){
          const label=window.atlasLanguage.lang==='en'?(row.kind==='artifact'?'Requires Artifacts':'Requires Canvas'):
            (row.kind==='artifact'?'Нужны Артефакты':'Нужен Canvas');
          details.prepend(el('span','hub-access',label),' · ');
        }
        meta.append(rawNode('strong','',row.title),details);
        card.append(cover,meta);shell.decorate(card,row);entry.append(card);
        if(row.trashed){
          const restore=el('button','librestore','Восстановить');
          restore.setAttribute('aria-label','Восстановить «'+row.title+'»');
          restore.onclick=guarded(()=>changeCard(row,{trashed:false}));
          actions.set(restore,row.metaId||row.id);
          const controls=el('div','trash-actions'),remove=el('button','purge','Удалить навсегда…');
          remove.disabled=!available(row);
          if(remove.disabled)remove.title='Обработчик документа отключён.';
          remove.setAttribute('aria-label','Удалить навсегда «'+row.title+'»');remove.onclick=()=>confirmPurge([row],false);
          controls.append(restore,remove);entry.append(controls);
        }else{
          const menu=el('details','libmore'),trigger=el('summary','','•••');
          trigger.setAttribute('aria-label','Действия: '+row.title);trigger.title='Действия: '+row.title;
          const panel=el('div','libmore-panel'),rename=el('button','','Переименовать'),del=el('button','libremove','Удалить в корзину');
          rename.onclick=()=>{menu.open=false;openForm(row);};
          del.onclick=guarded(async()=>{menu.open=false;await changeCard(row,{trashed:true});});
          menu.addEventListener('toggle',()=>{
            if(!menu.open)return;
            for(const other of hub.querySelectorAll('.libmore[open]'))if(other!==menu)other.open=false;
            const rect=trigger.getBoundingClientRect();
            const bottom=innerHeight-rect.bottom-12,top=rect.top-64;
            const up=bottom<panel.scrollHeight&&top>bottom;
            menu.classList.toggle('above',up);
            panel.style.maxHeight=Math.max(up?top:bottom,80)+'px';
          });
          if(row.kind==='artifact'){
            const add=el('button','','Добавить на холст…');add.onclick=()=>{menu.open=false;chooseBoard(row);};panel.append(add);
          }
          shell.actions(row,menu,panel);panel.append(rename);if(window.atlasScope?.sectionEnabled('trash')!==false)panel.append(del);menu.append(trigger,panel);entry.append(menu);
          actions.set(trigger,row.metaId||row.id);
        }
        grid.insertBefore(entry,next);covers.observe(cover);sizing.observe(cover);
      }
    }
    renderedMode=mode;
    if(moving){
      for(const entry of results.querySelectorAll('.libentry')){
        const r=entry.getBoundingClientRect();if(!nearView(r))continue;
        const old=from.get(entry.dataset.key);
        if(old)flipAtlas(entry,old,'collection',220);else surfaceArrival(entry,'collection');
      }
    }
  }
  function chooseBoard(artifact){
    const dialog=el('dialog','screen-picker');dialog.setAttribute('aria-label','Выберите холст');
    const heading=el('h2','','Куда добавить «'+artifact.title+'»?');dialog.append(heading);
    for(const board of rows.filter(r=>r.kind==='board'&&!r.trashed)){
      const kind=shell.identity(board);
      const choice=rawNode('button','board-choice',kind?board.title+' · '+kind:board.title);
      choice.onclick=()=>{const url=new URL(href(board),location.href);url.searchParams.set('addArtifact',artifact.id);goToScene(url).catch(report);};
      dialog.append(choice);
    }
    if(!dialog.querySelector('button'))dialog.append(el('p','','Сначала создайте холст в библиотеке.'));
    const footer=el('footer'),cancel=el('button','','Отмена');cancel.onclick=()=>dialog.close();
    footer.append(cancel);dialog.append(footer);dialog.onclose=()=>{Promise.allSettled(dialog.getAnimations().map(a=>a.finished)).then(()=>dialog.remove());};hub.append(dialog);dialog.showModal();
  }
  async function refresh(animate=false){const request=++refreshId;let local=[],metadata=[],diskDrafts;
    if(window.atlasPagePaused)return;
    try{
      const [items,meta,status,keys]=await Promise.all([window.atlasHost?window.atlasHost.api('items?view=index'):entryIO('getAll'),
        catalogMeta(),driver&&window.atlasHost.api('handlers'),driver&&window.atlasHost.api('drafts?view=index')]);
      if(request!==refreshId)return;
      local=items;metadata=meta;handlers=status;
      if(keys)diskDrafts=new Set(keys);
    }
    catch{
      if(rows.length){if(!renderedMode)render();tell('Не удалось обновить библиотеку.');return;}
      tell('Хранилище недоступно. Показаны файлы с диска.');
    }
    const duplicateIds=new Set(),shown=[],saved=new Map(metadata.map(v=>[v.id,v]));
    for(const card of disk){
      let draft=null,draftKey,rev;
      if(card.seedKey||card.kind==='artifact'){
        const key=card.seedKey?'atlas-v1:'+new URL(card.href,location.href).pathname+':'+card.seedKey+':draft':
          'atlas-library-view:'+location.pathname+':'+card.id+':draft';
        if(!card.seedKey&&diskDrafts&&!diskDrafts.has(key)){shown.push(card);continue;}
        try{
          if(window.atlasHost){
            draftKey=key;
            ({value:draft,rev}=await window.atlasHost.api('drafts?view=index&id='+encodeURIComponent(key)));
          }else{
            const db=await database();
            draft=await new Promise((ok,fail)=>{const req=db.transaction('boards').objectStore('boards').get(key);req.onsuccess=()=>ok(req.result);req.onerror=()=>fail(req.error);});
          }
        }catch{tell('Не удалось загрузить сведения о проекте.');}
      }
      if(draft?.screens&&(draftKey||draft.files)){
        if(!card.seedKey){
          shown.push({...card,kind:draft.screens.length===1?'artifact':'board',count:draft.screens.length,preview:draft,draftKey,draftRev:rev});
          continue;
        }
        const copyId='board:'+draft.key,copy=local.find(r=>r.id===copyId);
        const previous=saved.get(copyId);
        const diskDraft=draft.key===card.seedKey&&(copy||!previous||previous.purged||saved.has(card.id));
        if(!diskDraft)duplicateIds.add(copyId);
        shown.push({...card,metaId:diskDraft?card.id:copyId,title:draft.name,count:draft.screens.length,preview:draft,draftKey,rev,time:(!diskDraft&&copy?.time)||card.time});
      }else shown.push(card);
    }
    for(const mark of metadata)if(mark.pending&&!window.atlasHost)await purgeCatalogEntry(mark.id,null);
    if(request!==refreshId)return;
    const catalog=await Promise.all(shown.map(row=>saved.get(row.id)?.title?row:sampleCard(row)));
    if(request!==refreshId)return;
    rows=[...catalog,...local.filter(r=>!duplicateIds.has(r.id))].filter(r=>!saved.get(r.metaId||r.id)?.purged).map(r=>{
      const meta=saved.get(r.metaId||r.id);return {...r,ticket:meta?.ticket??null,savedTitle:meta?.title??null,title:meta?.title??r.title,trashed:meta?.trashed===true};
    }).sort((a,b)=>b.time-a.time||a.title.localeCompare(b.title,'ru'));render(animate);const last=await recentBoard();
    if(request===refreshId)shell.populate(rows,last,recentLink);
  }
  window.addEventListener('atlas-language',()=>refresh().catch(report));
  const tabs=hub.querySelector('.libtabs');
  const sections=[['all','Все'],['board','Холсты'],['artifact','Артефакты'],['trash','Корзина']];
  if(window.atlasHost)sections.splice(1,0,['shared','Общие'],['personal','Личные']);
  const sectionKey='atlas-library-section:'+location.pathname;
  try{
    const saved=sessionStorage.getItem(sectionKey)??localStorage.getItem(sectionKey);
    if(sections.some(([id])=>id===saved))kind=saved;
    // Keep this window's return destination even when another window changes its section.
    sessionStorage.setItem(sectionKey,kind);
  }catch{}
  function mountFilters(){
    for(const [id,title] of sections){
      const existing=hub.querySelector('[data-filter="'+id+'"]');
      const part=['all','personal','shared'].includes(id)?'folder':id;
      if(window.atlasScope?.sectionEnabled(part)===false){existing?.remove();continue;}
      if(existing)continue;
      const b=el('button','',title);b.dataset.filter=id;b.setAttribute('aria-pressed',String(id===kind));
      if(id==='trash')byId('hub-tools').append(b);
      else if(id==='board')byId('hub-kinds').prepend(b);
      else if(id==='artifact')byId('hub-kinds').append(b);
      else tabs.append(b);
      shell.decorateFilter(b);
      b.onclick=()=>{
        if(window.atlasScope&&(!byId('hub-stream').hidden||kind!==id)){
          window.atlasScope.push({section:'library',kind:id});
        }
        setFilter(id);shell.showFilter();filterResults();
      };
    }
  }
  mountFilters();
  addEventListener('atlas-sections',mountFilters);
  function setFilter(id){
    kind=sections.some(([key])=>key===id)?id:'all';
    try{sessionStorage.setItem(sectionKey,kind);localStorage.setItem(sectionKey,kind);}catch{}
    for(const t of hub.querySelectorAll('[data-filter]'))t.setAttribute('aria-pressed',String(t.dataset.filter===kind));
  }
  function filterResults(){
    render(true);animateAtlas(results,[{opacity:.68},{opacity:1}],135,'filter-in');
  }
  query.oninput=filterResults;byId('libview').onclick=()=>{mode=mode==='grid'?'rows':'grid';shell.saveMode(mode);try{localStorage.setItem('atlas-library-view-mode',mode);}catch{}render(true);};
  byId('libimport').onclick=()=>files.click();
  async function ingest(list){
    const result=await importResult(list);
    query.value='';tabs.firstElementChild?.click();await refresh(true);
    tell(result);
  }
  window.atlasImportIntoLibrary=ingest;
  files.onchange=guarded(async()=>{const list=Array.from(files.files);files.value='';await ingest(list);});
  hub.ondragover=e=>{if(e.dataTransfer.types.includes('Files'))e.preventDefault();};
  hub.ondrop=guarded(async e=>{if(Array.from(e.dataTransfer.items).some(item=>item.webkitGetAsEntry?.()?.isDirectory))return;e.preventDefault();e.stopPropagation();await ingest(Array.from(e.dataTransfer.files));});
  function openForm(row){
    editing=row;
    form.querySelector('h2').textContent=row?'Переименовать '+(row.kind==='artifact'?'артефакт':'холст'):'Новый холст';
    form.querySelector('.primary').textContent=row?'Сохранить':'Создать';
    nameInput.value=row?.title||'';nameInput.setCustomValidity('');dialog.showModal();nameInput.select();nameInput.focus();
  }
  nameInput.oninput=()=>nameInput.setCustomValidity('');
  function focusActions(id){
    const target=[...hub.querySelectorAll('.libmore summary,.librestore')].find(t=>actions.get(t)===id);
    (target||hub.querySelector('[data-filter][aria-pressed=true]'))?.focus({preventScroll:true});
  }
  document.addEventListener('click',e=>{for(const menu of hub.querySelectorAll('.libmore[open]'))if(!menu.contains(e.target))menu.open=false;});
  hub.addEventListener('keydown',e=>{if(e.key==='Escape'){const menu=e.target.closest('.libmore[open]');if(menu){menu.open=false;menu.querySelector('summary').focus();}}});
  const prompt=el('dialog','purge-dialog');prompt.setAttribute('aria-labelledby','purge-title');prompt.setAttribute('aria-describedby','purge-copy');
  const heading=el('h2','','Удалить навсегда?');heading.id='purge-title';
  const explanation=el('p');explanation.id='purge-copy';
  const buttons=el('div','libactions'),cancel=el('button','','Отмена'),confirm=el('button','danger','Удалить навсегда');
  cancel.autofocus=true;buttons.append(cancel,confirm);prompt.append(heading,explanation,buttons);hub.append(prompt);
  const stopWarning='Незавершённые задания на этом Mac будут отменены, а доступ инструментов отозван. Восстановление проекта не вернёт их.';
  function confirmStop(row){
    heading.textContent='Переместить проект в корзину?';
    explanation.replaceChildren(rawNode('strong','',row.title),' ',stopWarning);
    confirm.textContent='Удалить в корзину';
    prompt.returnValue='';
    prompt.showModal();cancel.focus();
    return new Promise(resolve=>prompt.addEventListener('close',()=>resolve(prompt.returnValue==='stop'),{once:true}));
  }
  function confirmPurge(items,bulk){
    if(busy||prompt.open||!items.length)return;
    const targets=items.map(row=>({id:row.metaId||row.id,title:row.title,kind:row.kind,ticket:row.ticket,
      snapshot:driver&&!row.seedKey?{rev:row.id.startsWith('disk:')?0:row.rev,draftRev:row.draftRev||0}:undefined}));
    removal={targets,bulk};
    heading.textContent=bulk?'Очистить корзину?':'Удалить навсегда?';
    confirm.textContent=bulk?'Очистить корзину':'Удалить навсегда';
    if(bulk){
      const boards=items.filter(row=>row.kind==='board').length,artifacts=items.length-boards;
      const counts=[boards&&qty(boards,boardWords),artifacts&&qty(artifacts,artWords)].filter(Boolean);
      explanation.replaceChildren('Будет удалено: ',counts[0]);
      if(counts.length===2)explanation.append(' и ',counts[1]);
      explanation.append('. После очистки восстановление невозможно.');
      if(rows.filter(row=>row.trashed).length>items.length)explanation.append(' Остальные элементы останутся в корзине.');
    }else{
      explanation.textContent='«'+targets[0].title+'» будет удалён из библиотеки. Восстановить его из корзины будет невозможно.';
    }
    if(items.some(row=>row.id.startsWith('disk:'))){
      explanation.append(bulk?' Исходные HTML-файлы останутся на диске.':' Исходный HTML-файл останется на диске.');
    }
    prompt.showModal();cancel.focus();
  }
  cancel.onclick=()=>prompt.close();prompt.onclose=()=>{removal=null;};
  prompt.oncancel=e=>{if(busy&&removal)e.preventDefault();};
  confirm.onclick=guarded(async()=>{
    if(window.atlasScope?.sectionEnabled('trash')===false){prompt.close();return;}
    if(!removal){prompt.close('stop');return;}
    if(busy)return;
    const {targets,bulk}=removal;busy=true;confirm.disabled=cancel.disabled=true;
    let completed=0,firstError;
    try{
      const current=driver?await window.atlasHost.api('handlers'):null;
      for(const target of targets){
        try{
          if(current&&!available(target,current))throw Error('Обработчик документа отключён.');
          await purgeCatalogEntry(target.id,target.ticket,target.snapshot);
          completed++;
        }catch(error){firstError??=error;}
      }
      prompt.close();await refresh(true);hub.querySelector('[data-filter][aria-pressed=true]')?.focus({preventScroll:true});
      if(firstError){
        if(!bulk)throw firstError;
        tell('Обработано '+completed+' из '+targets.length+'. '+firstError.message,9000);
      }else tell(bulk?'Очистка завершена.':'«'+targets[0].title+'» удалён из библиотеки.');
    }
    finally{busy=false;confirm.disabled=cancel.disabled=false;}
  });
  function offerUndo(message,undo){
    tell(message+' ',9000);
    const button=el('button','undo-screen','Отменить');
    button.onclick=guarded(async()=>{
      if(busy||button.disabled)return;
      button.disabled=true;
      try{
        if(await undo()!==false&&button.isConnected)tell('Изменение отменено');
      }finally{button.disabled=false;}
    });
    byId('toast').append(button);
  }
  async function changeCard(row,patch,undoRev){
    if(busy)return false;
    busy=true;
    const id=row.metaId||row.id,route='library-meta?id='+encodeURIComponent(id);
    try{
      const revision=await withCatalogLock(id,async()=>{
        const {value,rev}=window.atlasHost?await window.atlasHost.api(route):{value:await catalogMeta(id),rev:null};
        if(value?.purged||!!value?.trashed!==row.trashed||(value?.ticket??null)!==row.ticket||
           (value?.title??null)!==row.savedTitle||undoRev!==undefined&&undoRev!==rev)
          throw Error('Проект изменился в другом окне.');
        if(!window.atlasHost){await catalogMeta(id,patch);return null;}
        const update={...patch,expectedRev:rev};
        try{return (await window.atlasHost.api(route,update)).rev;}
        catch(error){
          if(error.message!==stopWarning||!patch.trashed)throw error;
          if(!await confirmStop(row))return false;
          return (await window.atlasHost.api(route,{...update,confirmStop:id})).rev;
        }
      });
      if(revision===false){focusActions(id);return false;}
      if('trashed' in patch){
        const entry=[...results.querySelectorAll('.libentry')].find(n=>n.dataset.key===row.id);
        const a=entry&&animateAtlas(entry,[{opacity:1,scale:'1'},{opacity:.2,scale:'.97'}],110,'shelf-exit',{easing:exitEase});
        await a?.finished.catch(()=>{});
      }else if(dialog.open)dialog.close();
      await refresh(true);focusActions(id);
      if(undoRev!==undefined)return true;
      const next=rows.find(r=>(r.metaId||r.id)===id);
      if('trashed' in patch&&next?.trashed===patch.trashed){
        offerUndo(patch.trashed?'«'+row.title+'» в корзине.':'«'+row.title+'» снова в библиотеке.',
          ()=>changeCard(next,{trashed:row.trashed},revision));
      }else if(patch.title&&next?.title===patch.title){
        const title=id.startsWith('shared-')?row.title:row.savedTitle;
        offerUndo('Название изменено',()=>changeCard(next,{title},revision));
      }
    }catch(error){
      await refresh();
      if('title' in patch&&dialog.open){
        nameInput.setCustomValidity(window.atlasLanguage.t(error.message));nameInput.reportValidity();return false;
      }
      throw error;
    }finally{busy=false;}
  }
  byId('libnew').onclick=()=>openForm(null);
  dialog.querySelector('.cancel').onclick=()=>dialog.close();
  dialog.querySelector('form').onsubmit=guarded(async e=>{
    e.preventDefault();const title=nameInput.value.trim();if(!title){nameInput.setCustomValidity(window.atlasLanguage.t('Введите название.'));nameInput.reportValidity();return;}
    if(editing){
      if(title!==editing.title)return changeCard(editing,{title});
      dialog.close();focusActions(editing.metaId||editing.id);return;
    }
    const id=crypto.randomUUID();await addItem(packageFrom({},{name:title},id),'board',id);query.value='';await goToScene('index.html?item='+encodeURIComponent(id));
  });
  function reloadIndex(){const n=el('script');n.src='library-data.js?t='+Date.now();
    n.onload=()=>{disk=globalThis.atlasDiskCatalog||disk;n.remove();refresh().catch(report);};
    n.onerror=()=>{n.remove();tell('Не удалось прочитать каталог HTML.');refresh().catch(report);};
    document.head.append(n);}
  window.addEventListener('pageshow',event=>{if(event.persisted)reloadIndex();});
  window.addEventListener('atlas-page-paused',e=>{if(e.detail){++refreshId;pauseCovers();}});
  document.addEventListener('visibilitychange',()=>{if(!document.hidden&&!window.atlasPagePaused)reloadIndex();else if(window.atlasHost)pauseCovers();});
  shell.start({href,refresh,setFilter,render:filterResults,cover:showCover,readScreens,byKey:()=>rows,query,driver,available,
    reset:()=>{query.value='';window.atlasScope?window.atlasScope.section('home'):tabs.firstElementChild.click();},openForm,offerUndo,focusActions});
  await refresh();enterScene();
})().catch(err=>{report(err);if(new URLSearchParams(location.search).has('item')){const b=el('a','','Вернуться в библиотеку');b.href='library.html';byId('projectname').replaceChildren(b);}});
