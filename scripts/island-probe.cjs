// Isolated renderer, real preload, main-process hover polling with a simulated system cursor.
const ensure = require('node:assert/strict');
let fixtureCursor={x:-100,y:-100};
const demoInvoke=()=>{throw Error('Unexpected CLI')};
async function demo(){
 const win=mainWindow;
 const sleep=ms=>new Promise(done=>setTimeout(done,ms));
 const js=src=>win.webContents.executeJavaScript(src);
 const wait=async test=>{for(let i=0;i<90;i++){if(await test())return;await sleep(50)}throw Error('Timeout '+test)};
 const has=sel=>js('!!document.querySelector('+JSON.stringify(sel)+')');
 const aim=async sel=>{
   const [x,y]=await js('(()=>{const r=document.querySelector('+JSON.stringify(sel)+').getBoundingClientRect();return [r.x+r.width/2,r.y+r.height/2]})()');
   const b=win.getBounds();fixtureCursor={x:b.x+x,y:b.y+y};
 };
 const capture=async(name,h=540)=>{
  const image=await win.webContents.capturePage({x:0,y:0,width:640,height:h});
  fs.writeFileSync(path.join(fixture.out,name+'.png'),image.toPNG());
 };
 await wait(()=>has('.island-rest'));
 const fallback=process.env.LX_TEST_NO_GL==='1';
 await js(`(()=>{
   window.draws=0;
   const p=WebGL2RenderingContext.prototype, draw=p.drawArrays;
   p.drawArrays=function(...args){window.draws++;return draw.apply(this,args)};
   if(${fallback}){
     const ctx=HTMLCanvasElement.prototype.getContext;
     HTMLCanvasElement.prototype.getContext=function(type,...args){return type==='webgl2'?null:ctx.call(this,type,...args)};
   }
 })()`);
 await sleep(330);
 const focus=BrowserWindow.getFocusedWindow();
 const bg='radial-gradient(ellipse at 0 40%,#995e4c,transparent 60%),radial-gradient(ellipse at 90% 70%,#1e6a7e,transparent 56%),linear-gradient(145deg,#151c2e,#0f1d29)';
 await js('document.body.style.background='+JSON.stringify(bg));
 const off=()=>fixtureCursor={x:-100,y:-100};
 await capture('rest',130);
 let idleReports=0;
 const count=()=>idleReports++;
 ipcMain.on('lingxi:set-interactive-rects',count);
 await sleep(850);
 ipcMain.off('lingxi:set-interactive-rects',count);
 ensure.equal(idleReports,0);
 console.log('PASS idle 850ms no repeated rectangle reports');
 const pose=()=>js("document.querySelector('.swimmer').getAttribute('transform')");
 if(!await js("matchMedia('(prefers-reduced-motion:reduce)').matches")){
  const first=await pose();await sleep(360);
  ensure.notEqual(first,await pose());
  await wait(()=>js("document.querySelector('.swimmer').transform.baseVal.getItem(0).matrix.f<34"));
  ensure.ok(!islandExpanded);await capture('leap',120);
  await sleep(680);await capture('splash',120);
  await sleep(1230);
  console.log('PASS autonomous swim and leap without hover');
 }
 await aim('.island-rest');
 await wait(()=>has('.reef-tools'));
 await sleep(290);
 await aim('.reef-tools');
 await sleep(250);
 ensure.ok(islandExpanded);ensure.equal(focus,BrowserWindow.getFocusedWindow());
 ensure.ok(await js("!document.querySelector('.wake').hasAttribute('transform')"));
  ensure.ok(await js("['.reef-tools','.reef-tools button'].every(s=>{const css=getComputedStyle(document.querySelector(s));return css.backgroundImage==='none' && css.backgroundColor==='rgba(0, 0, 0, 0)' && css.borderTopWidth==='0px'})"));
 ensure.ok(await js("!document.querySelector('.reef-tools canvas,.voice-controls button canvas') && getComputedStyle(document.querySelector('.reef-tools')).boxShadow==='none'"));
 await capture('open',360);
 ensure.ok(await js("document.querySelector('.island-card').offsetHeight<235"));
  console.log('panel native glass',frost?.sync(interactiveRects));
 const motions=()=>js("document.getAnimations().filter(a=>a.effect.target.closest('.reef-tools')).map(a=>a.animationName)");
  win.webContents.debugger.attach('1.3');
 const media=features=>win.webContents.debugger.sendCommand('Emulation.setEmulatedMedia',{features});
 try{
  await media([{name:'prefers-reduced-motion',value:'reduce'}]);await sleep(180);
  ensure.equal((await motions()).length,0);
  const pose=()=>js("document.querySelector('.swimmer').getAttribute('transform')");
  const still=await pose();await sleep(150);ensure.equal(still,await pose());
  console.log('PASS reduced motion');
 }finally{await media([]);win.webContents.debugger.detach()}

 const metrics=()=>js("Array.from(document.querySelectorAll('.island-card,.reef-tools,.voice-controls,.transcript-main,.settings-panel')).map(n=>[n.className,n.offsetHeight,n.scrollHeight,Math.round(n.getBoundingClientRect().bottom)])");
 console.log(await metrics());
 await js("document.querySelector('button[aria-label=设置]').click()");
 await wait(()=>has('.settings-panel'));off();await sleep(610);ensure.ok(islandExpanded);
 console.log('settings',await metrics());
 await aim('.reef-tools');await sleep(120);
 await js("document.querySelector('button[aria-label=设置]').click()");
 await sleep(200);off();await wait(async()=>!await has('.island-card'));
 const lines=['看看商城首页。','已打开试用版。','购物车测过了吗？','加减商品已经测过，合计金额会跟着更新。','还有什么没验收？','还要检查手机上的排版。试用版可以先看。'];
 const history=lines.map((text,i)=>({id:'chat-'+i,role:i%2?'assistant':'user',text,timestamp:Date.now()-(6-i)*60000,final:true}));
 orchestrator.restoreTranscripts(history);
  broadcastSnapshot();await sleep(250);
 await aim('.top-pill-mic');await wait(()=>has('.reef-tools'));await sleep(420);
 ensure.ok(await js("(()=>{const css=getComputedStyle(document.querySelector('.transcript-main'));return css.borderRadius==='0px' && css.boxShadow==='none' && css.backgroundColor==='rgba(0, 0, 0, 0)'})()"));
 await capture('history',488);
 // Sample the actual surface next to each text run on two extreme wallpapers.
 const sampleInk=async(theme)=>{
   const runs=await js(`[...document.querySelectorAll('.chat-content,.transcript-time,.transcript-speaker,.island-project b,.state-badge,.island-latest small,.voice-seg-btn,.voice-controls button.primary-btn')].map(e=>{
      const r=e.getBoundingClientRect();return {x:r.x+r.width*.5,y:r.y+(e.matches('button.primary-btn')?7:1),fg:getComputedStyle(e).color.match(/\\d+/g).slice(0,3).map(Number),label:e.className};
   })`);
   const light=rgb=>rgb.map(v=>v/255).map(v=>v<=.04045?v/12.92:((v+.055)/1.055)**2.4).reduce((s,v,i)=>s+v*[.2126,.7152,.0722][i],.05);
   for(const color of ['#000','#fff']){
     await js('document.body.style.background='+JSON.stringify(color));await sleep(150);
     const image=await win.webContents.capturePage(),width=image.getSize().width;
     const px=image.toBitmap(),scale=width/640;
     const ratios=runs.map(r=>{
       const pos=(Math.floor(r.y*scale)*width+Math.floor(r.x*scale))*4;
       const a=light(r.fg),b=light([px[pos+2],px[pos+1],px[pos]]);
       return [Math.max(a/b,b/a),r.label];
     }).sort((a,b)=>a[0]-b[0]);
     console.log('contrast',theme,color,ratios[0]);ensure.ok(ratios[0][0]>=4.5);
   }
   await js('document.body.style.background='+JSON.stringify(bg));await sleep(120);
 };
 await sampleInk('day');
 const toggle=()=>js("document.querySelector('.tide-toggle').click()");
 const change=i=>js("document.querySelectorAll('.voice-seg-btn')["+i+"].click()");
 const lens=()=>js("(()=>{const r=s=>document.querySelector(s).getBoundingClientRect();const a=r('.tide-lens'),b=r('.voice-seg-btn.active');return Math.abs(a.x+a.width/2-b.x-b.width/2)})()");
 const finger=(type,offset=0)=>js(`(()=>{
   const b=document.querySelector('.voice-seg-btn.active'),r=b.getBoundingClientRect();
   b.dispatchEvent(new PointerEvent('${type}',{pointerId:7,bubbles:true,clientX:r.x+r.width/2+${offset},clientY:r.y+r.height/2}));
 })()`);
 const before=await js('window.draws');
 await finger('pointerdown');await sleep(390);await finger('pointermove',31);await sleep(270);
 const optical=await js(`(()=>{
   const c=document.querySelector('.voice-seg canvas');
   return {draws:window.draws,ready:!!document.querySelector('.voice-seg[data-glass-moving]'),
   pixels:c?.width?c.getContext('2d').getImageData(0,0,c.width,c.height).data.filter((v,i)=>i%4===3&&v>0).length:0};
 })()`);
 console.log('WebGL2',before,optical);
 await capture('refraction',488);
 if(!fallback){
    await finger('pointermove',123);await sleep(150);await finger('pointerup',123);
    await wait(()=>has('.voice-seg-btn:last-child.active'));
    await change(0);
 }else await finger('pointercancel');
 await sleep(680);
 if(fallback) ensure.ok(!optical.ready&&!optical.draws);
 else ensure.ok(optical.ready&&optical.draws>before&&optical.pixels>0);
 await toggle();await sleep(730);
 await capture('night',488);await sampleInk('night');
 await change(2);await sleep(520);
 ensure.ok(await lens()<1);ensure.ok(await has('.voice-seg-btn:last-child.active'));
 await change(1);await sleep(510);ensure.ok(await lens()<1);
 await capture('ptt',540);
 await change(0);await sleep(520);ensure.ok(await lens()<1);
 await js("document.querySelector('button[aria-label=设置]').click()");
 await wait(()=>has('.settings-panel'));await sleep(350);await capture('settings',640);
 await js("document.querySelector('.settings-panel').scrollTop=1000");await sleep(300);await capture('switches',620);
 await js("document.querySelector('button[aria-label=设置]').click()");
 off();await wait(()=>!islandExpanded);
 await aim('.top-pill');await wait(()=>has('.island-card[data-tide=night]'));await sleep(370);
 await toggle();await sleep(720);
 console.log('PASS night, all three lens positions and day');
 console.log('history',await metrics());
 ensure.ok(!await has('.pearl-scene'));ensure.ok(await has('.island-project'));
 ensure.ok(await js("document.querySelector('.island-card').offsetHeight<370 && document.querySelector('.reef-tools').offsetHeight<=32"));
 ensure.equal(await js("getComputedStyle(document.querySelector('.chat-content')).userSelect"),'text');
 await js("document.querySelector('button[aria-label=独立对话窗口]').click()");
 await wait(()=>has('.island-minimal'));await sleep(320);await capture('detached',220);
 await wait(()=>chatWindow?.isVisible());
 const chatJS=src=>chatWindow.webContents.executeJavaScript(src);
 await wait(()=>chatJS("!!document.querySelector('.chat-line-text')"));
 await sleep(380);
 ensure.equal(await chatJS("getComputedStyle(document.querySelector('.chat-line-text')).userSelect"),'text');
 ensure.equal(await chatJS("getComputedStyle(document.querySelector('.chat-window-bar')).cursor"),'grab');
 const chatShot=async name=>fs.writeFileSync(path.join(fixture.out,name+'.png'),(await chatWindow.webContents.capturePage()).toPNG());
 await chatShot('chat');
 const selectLine=async(contents,sel,select=true)=>{
   const [x,y]=await contents.executeJavaScript("(()=>{const r=document.querySelector('"+sel+"').getBoundingClientRect();return [Math.ceil(r.left)+1,Math.round(r.top+8)]})()");
   contents.debugger.attach('1.3');
   const mouse=(type,dx,buttons)=>contents.debugger.sendCommand('Input.dispatchMouseEvent',{type,x:x+dx,y,button:'left',buttons,clickCount:1});
   try {
     await mouse('mousePressed',0,1);
     await mouse('mouseMoved',10,1);
     if(sel==='.chat-window-title'){
       await sleep(80);
       fixtureCursor={x:fixtureCursor.x-35,y:fixtureCursor.y+8};
     }
     await mouse('mouseMoved',52,1);
     await mouse('mouseReleased',52,0);
   } finally {contents.debugger.detach()}
   await sleep(130);
   if(select)ensure.ok(await contents.executeJavaScript("getSelection().toString().length>0"),sel+' selection');
 };
 await selectLine(chatWindow.webContents,'.chat-line-text');
 const boundsBefore=chatWindow.getBounds();
 await selectLine(chatWindow.webContents,'.chat-window-grip',false);
 ensure.ok(chatWindow.getBounds().width>boundsBefore.width,'drag resize');
 chatWindow.setBounds(boundsBefore);
 await sleep(200);
 off();
 await selectLine(chatWindow.webContents,'.chat-window-title',false);
 ensure.ok(chatWindow.getBounds().x<boundsBefore.x,'title drag');
 chatWindow.setBounds(boundsBefore);
 console.log('PASS title drag and resize');
 const tint=async t=>{
   await js("localStorage.setItem('lingxi.island.tint','"+t+"')");
   await wait(()=>chatJS("document.querySelector('.chat-window').dataset.tide==='"+t+"'"));
   await sleep(420);
 };
 await tint('night');await chatShot('chat-night');await tint('day');
 applyBoardPriority(true);
 showChat(chatWindow);
 ensure.equal(chatWindow.isAlwaysOnTop(),false);
 applyBoardPriority(false);
 ensure.equal(chatWindow.isAlwaysOnTop(),true);
 off();await sleep(450);
 await aim('.top-pill');await wait(()=>has('.island-minimal'));
 console.log('PASS chat text, drag handle, themes and board priority');
 await js("window.lingxi.closeChat()");
 await wait(()=>has('.transcript-main'));
 orchestrator.restoreTranscripts(Array.from({length:60},(_,i)=>({...history[i%6],id:'row-'+i})));
 broadcastSnapshot();await sleep(360);
 ensure.ok(await js("(()=>{const e=document.querySelector('.transcript-main');return e.scrollTop>0 && Math.abs(e.scrollHeight-e.clientHeight-e.scrollTop)<2})()"));
 await selectLine(win.webContents,'.transcript-main .transcript-line:last-child .chat-content');
 ensure.ok(!chatWindow);
 console.log('PASS selection, detached, restored, latest of 60');
 orchestrator.restoreTranscripts(history);broadcastSnapshot();await sleep(250);
 ensure.ok(await has('.transcript-main'));
 ensure.equal(await js("document.querySelectorAll('.reef-tools > button').length"),4);
 off();await wait(()=>!islandExpanded);
 if(fixture.record){
  const folder=path.join(fixture.dir,'island-frames');fs.mkdirSync(folder);
  const start=Date.now();
  const times=[];
  const raw=fs.openSync(path.join(folder,'island.bgra'),'w');
  win.webContents.beginFrameSubscription(false,image=>{
    const now=Date.now()-start;
    if(times.length && now-times.at(-1)<30)return;
    const data=image.getSize().width===640?image:image.resize({width:640,height:640});
    times.push(now);
    fs.writeSync(raw,data.toBitmap());
  });
  try{
    await sleep(900);await aim('.top-pill');await sleep(740);await aim('.reef-tools');
    await sleep(800);await finger('pointerdown');await sleep(350);
    for(let i=1;i<=48;i++){await finger('pointermove',i*2.65);await sleep(28)}
    await sleep(300);await finger('pointerup',127);await sleep(740);await change(0);await sleep(720);await toggle();await sleep(1450);await change(2);await sleep(1080);await change(0);await sleep(1000);
    await toggle();await sleep(1300);off();await sleep(1100);
    await aim('.top-pill');await sleep(2000);off();await sleep(900);
  }finally{win.webContents.endFrameSubscription();fs.closeSync(raw)}
  console.log('Sample count',times.length);
  ensure.ok(times.length>60);
  fs.writeFileSync(path.join(folder,'times.json'),JSON.stringify(times));
  console.log('Frames',folder);
 }
 console.log('PASS hover, transfer, leave, settings, re-enter, history, focus');
}