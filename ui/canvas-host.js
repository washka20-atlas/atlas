'use strict';

// The renderer owns HTML, live frames and saves. The plugin gets viewport geometry and selection only.
(function mountCanvas() {
  // Item links can resolve to standalone HTML. Wait for the board before mounting its controls.
  if(standaloneArtifact)return;
  if(libParams.get('item')&&!data){
    window.addEventListener('atlas-page',mountCanvas,{once:true});
    return;
  }
  const panel=document.createElement('div');
  panel.id='atlasCanvasPanel';
  const fitButton=byId('fit');
  for(const node of [byId('minus'),byId('zoom'),byId('plus'),fitButton.previousElementSibling])node.remove();
  fitButton.replaceWith(panel);
  const pair=document.createElement('span');
  pair.id='comparePair';
  pair.dataset.noI18n='';
  pair.hidden=selectionIds.length!==2;
  byId('comparePair').replaceWith(pair);
  let revision=-1, zoom=0, reply=null, expecting=false;
  const send=(name,value)=>document.dispatchEvent(new CustomEvent(name,{detail:JSON.stringify(value)}));
  function publish(){
    if(!canvasDriver)return;
    zoom=camera.k;
    send('atlas-canvas-state',{type:'canvas.changed',zoom,ids:selectionIds,id:activeId,page:activePage,
      language:window.atlasLanguage.lang==='en'?'en':'ru'});
  }
  function visible(width,height){
    const viewport={x:camera.x,y:camera.y,k:camera.k,width,height};
    if(revision!==layoutRevision)viewport.frames=pageScreens.map(({x,y,w,h})=>({x,y,w,h}));
    reply=null;
    expecting=true;
    try{send('atlas-canvas-viewport',viewport);}finally{expecting=false;}
    revision=reply?layoutRevision:-1;
    return reply;
  }
  document.addEventListener('atlas-canvas-visible',e=>{
    if(window.atlasPagePaused||!expecting||typeof e.detail!=='string'||e.detail.length>100000)return;
    let list;
    try{list=JSON.parse(e.detail);}catch{return;}
    if(Array.isArray(list)&&list.length<=pageScreens.length&&list.every(i=>Number.isInteger(i)&&i>=0&&i<pageScreens.length))reply=new Set(list);
  });
  document.addEventListener('atlas-canvas-command',e=>{
    if(typeof e.detail!=='string'||e.detail.length>512)return;
    let cmd;
    try{cmd=JSON.parse(e.detail);}catch{return;}
    if(cmd?.type==='ready'){
      if(panel.querySelector('#fit'))window.atlasPluginHost.ready();
      return;
    }
    if(window.atlasPagePaused)return;
    if(!canvasDriver||!data||playerId||dragging||!cmd||stage.inert)return;
    const {type,x,y,dx,dy,factor}=cmd;
    switch(type){
      case 'interrupt':interruptCamera();break;
      case 'pan':
        if(![dx,dy].every(v=>Number.isFinite(v)&&Math.abs(v)<1e7))return;
        camera.x+=dx;camera.y+=dy;directPaint();break;
      case 'zoom':
        if([x,y,factor].every(Number.isFinite)&&factor>0&&Math.abs(x)<1e7&&Math.abs(y)<1e7)zoomAt(x,y,factor,false,true);
        break;
      case 'step':
        if(factor===1.3||factor===1/1.3)zoomAt(stage.clientWidth/2,stage.clientHeight/2,factor);
        break;
      case 'fit':activeFlow='';selectCard('');fit();saveView();break;
      case 'fitSelection':fit(pageScreens.filter(s=>selectionIds.includes(s.id)));break;
      case 'compare':if(selectionIds.length===2)byId('compareAction').click();break;
      case 'clear':selectCard('');stage.focus({preventScroll:true});break;
    }
  });
  for(const name of ['atlas-selection','atlas-language','atlas-page'])window.addEventListener(name,publish);
  window.atlasFlushCanvas=async()=>{
    if(data){endDrag();interruptCamera();saveView(true);}
    await Promise.all([saveQueue,writeQueue,waitForNotes()]);
    return !failedSaves.size;
  };
  window.atlasPluginHost.register({
    stop(){
      revision=-1;canvasDriver=null;
      interruptCamera();endDrag();canvasPreviews(false);
    },
    ready(){
      canvasDriver={visible,zoom(){if(camera.k!==zoom)publish();}};
      publish();refreshPreviews();
    }
  });
})();
