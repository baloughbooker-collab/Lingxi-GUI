{
const {app:electronApp}=require('electron');
const pause=n=>new Promise(r=>setTimeout(r,n));
const start=Date.now();
const log=(event,details={})=>console.log('T53 '+JSON.stringify({ms:Date.now()-start,event,...details}));
const check=(v,m)=>{if(!v){log('check failed',{item:m});throw Error('probe')}};
const until=async(f,ms)=>{for(const t=Date.now();Date.now()-t<ms;await pause(45))if(f())return true;return !!f()};
const physical=true;
const rms=b=>{let e=0;for(let i=0;i<b.length;i+=2)e+=b.readInt16LE(i)**2;return Math.round(Math.sqrt(e/(b.length/2)))};
let meter=[],gate=false,command=0,extra=0;
async function runPhysical(){
 const isolated=require('node:path').join(opts.dir,'tmp');
 const cfgStore=new ConfigStore(isolated);
 cfgStore.load();
 const cfg=cfgStore.load();
 {
   const current=new ConfigStore().load();
   for(const k of ['dashscopeApiKey','dashscopeWorkspaceId','realtimeModel','voice','realtimeEndpoint','taskVoiceFeedback'])cfg[k]=current[k];
   const dest=new URL(resolveQwenRealtimeUrl({endpoint:cfg.realtimeEndpoint,workspaceId:cfg.dashscopeWorkspaceId,model:cfg.realtimeModel}));
   check(dest.protocol==='wss:'&&/(^|\.)aliyuncs\.com$/.test(dest.hostname)&&!!cfg.dashscopeApiKey,'voice configuration');
   log('service',{voice:cfg.voice,model:cfg.realtimeModel,feedback:cfg.taskVoiceFeedback});
 }
 cfg.projects=[];cfg.activeProjectId='';cfg.silenceTimeoutSec=25;
 configStore=cfgStore;
 check(configStore.load()===cfg,"test settings");
 memoryStore=new MemoryStore(isolated);memoryStore.ensureInitialized();
 orchestrator=createOrchestrator();
 orchestrator.options.getDynamicContext=async()=>'';
 orchestrator.options.persistTranscripts=()=>{};
 orchestrator.options.onToolCall=(id,n,args,respond)=>{extra++;respond(JSON.stringify({ok:false}))};
 const original=orchestrator.handleUserAudioChunk.bind(orchestrator);
 orchestrator.handleUserAudioChunk=chunk=>{meter.push(rms(Buffer.from(chunk,'base64')));if(gate)original(chunk)};
 await checkEnvironment();
 /* report-player */
 registerIpc();createMainWindow();
 const wc=mainWindow.webContents;
 if(wc.isLoading())await new Promise(r=>wc.once('did-finish-load',r));
 await pause(550);
 wc.send('lingxi:mic-control',true);
 check(await until(()=>meter.length>=35,6000),'real mic packets');
 log('mic ready',{packets:meter.length,baselinePeak:Math.max(...meter)});
  const results=[],spoken=[],asrs=[],tools=[],prepared=[];
 let micSends=0,ordinaryBytes=0,sapi=0,links=0,unknown=0;
 const local=orchestrator.options.onReviewSpeech;
 const simple=s=>(s||'').replace(/[\s，。！、,.!？?]/g,'');
 const fixed=s=>/^[好嗯啊请你帮我再给想要已打开了百度一下在的网页浏览器上面搜索框中里面输文字核对入尚未提交首页去这就这条指令执行操作没有确认窗口吧示当前电脑不无法可以能并未成查到空白内容原覆盖]{2,48}$/.test(simple(s))?s:'[unmatched]';
 orchestrator.options.onReviewSpeech=t=>{
   const text=simple(t);
   const allowed=command===1?/^(?:请|帮我|你|嗯|给我)*(?:打开百度)(?:首页|一下|吧)?$/.test(text):
     command===2&&/^(?:(?:请|帮我|给我|我要你|嗯|再|在|浏览器|网页|搜索框|上面|中|里))*输入百度$/.test(text);
   asrs.push({step:command,allowed});log('ASR',{command,text:allowed?fixed(t):'[unmatched]',allowed});
   if(!allowed){unknown++;return {ok:false,desktop:true,textOnly:true,message:'未匹配到测试口令，未执行。'}}
   return local(t);
 };
 const port=desktopActions.port;
 const rpc=port.call.bind(port);
 port.call=async(n,p)=>{
   if(!['start_session','get_browser_state','list_windows','bring_to_front','browser_prepare','browser_navigate','browser_type'].includes(n)||
     (n==='browser_type'&&p.text!=='百度')||(n==='browser_navigate'&&p.url!=='https://www.baidu.com/'))throw Error('scope');
   tools.push(n);const r=await rpc(n,p);
   if(n==='get_browser_state'&&r.page?.url==='https://www.baidu.com/'){
     const input=r.refs?.some(x=>x.value==='百度')||false;
     prepared.push({step:command,input});log('browser',{step:command,baidu:true,input});
   }
   return r;
 };
 const note=orchestrator.systemSay.bind(orchestrator);
 orchestrator.systemSay=t=>{results.push(t);log('computer result',{message:t});note(t)};
 const synth=reports.hooks.synth;
 reports.hooks.synth=t=>{sapi++;return synth(t)};
 const onstage=reports.event.bind(reports);
 reports.event=(id,stage)=>{log('report',{id,stage});return onstage(id,stage)};
 const render=reports.hooks.render;
 reports.hooks.render=(id,chunks)=>{
   const audio=Buffer.concat(chunks.map(x=>Buffer.from(x,'base64')));
   log('renderer audio',{id,msAudio:Math.round(audio.length/48),rms:rms(audio)});
   return render(id,chunks);
 };
 const oldSend=orchestrator.options.send;
 orchestrator.options.send=(k,p)=>{if(k==='lingxi:audio-delta')ordinaryBytes+=p?.length||0;return oldSend(k,p)};
 const make=orchestrator.options.createProvider;
 orchestrator.options.createProvider=c=>{
   const p=make(c);links++;
   const send=p.sendAudioChunk.bind(p);
   p.sendAudioChunk=b=>{micSends++;return send(b)};
   const h=p.handleServerMessage.bind(p);
   p.handleServerMessage=raw=>{
     const e=JSON.parse(raw);
     const type=e.type;
     if(type==='error')log('cloud error',{code:String(e.error?.code||'').replace(/[^a-z_.-]/ig,'').slice(0,45)});
     if(['input_audio_buffer.speech_started','input_audio_buffer.speech_stopped','response.created','response.done'].includes(type))
       log('cloud',{type,receipt:!!p.receipt,sent:p.receipt?.sent,status:e.response?.status});
     if(/audio_transcript\.done$/.test(type)&&p.receipt?.id===e.response_id)log('voice transcript',{text:fixed(e.transcript),exact:simple(p.receipt.exact)===simple(e.transcript)});
     return h(raw);
   };
   const tts=p.synthesizeReceipt.bind(p);
   p.synthesizeReceipt=async(t,s,context)=>{
     log('request readback',{desktop:context==='desktop',matches:t===results.at(-1)});
     const out=await tts(t,s,context);spoken.push(t);return out;
   };
   return p;
 };
 let display;
 const cue=async words=>{
   if(!display){
     const {BrowserWindow,screen}=require('electron');const a=screen.getPrimaryDisplay().workArea;
     display=new BrowserWindow({width:590,height:102,x:a.x+Math.floor((a.width-590)/2),y:a.y+76,alwaysOnTop:true,frame:false,show:false,skipTaskbar:true,focusable:false,backgroundColor:'#102421',webPreferences:{sandbox:true,contextIsolation:true,nodeIntegration:false,backgroundThrottling:false}});
     display.setAlwaysOnTop(true,'screen-saver');display.setIgnoreMouseEvents(true);
     await display.loadURL('data:text/html;charset=UTF-8,'+encodeURIComponent('<body style="background:#102421;color:#f1faf6;font:600 25px Microsoft YaHei;text-align:center;padding:8px"><small style="display:block;font-size:14px;color:#6fe0bd;margin-bottom:8px">灵犀　·　真人语音测试</small><div id="prompt"></div></body>'));display.showInactive();
   }
   await display.webContents.executeJavaScript("document.getElementById('prompt').textContent="+JSON.stringify(words));
 };
 await cue('正在连接，请稍等…');
 await orchestrator.startSession({ptt:false});
 if(!orchestrator.provider?.isConnected()){
    const err=orchestrator.getLastError()||'';
    log('connection failed',{links,kind:/未配置/.test(err)?'local config':/401|403|auth/i.test(err)?'auth':/timeout|超时/i.test(err)?'timeout':/429|limit|quota/i.test(err)?'quota':'connect'});
    check(false,'live connection');
 }
 log('connected',{ptt:false});
 check(await until(()=>meter.length>=50,3500),'capture');
 gate=true;
 for(let i=0;i<2;i++){
   command=i+1;
   const ix=meter.length;
   log('command',{step:command,source:'human mic'});
   await cue(i?'② 请说　“在浏览器输入百度”':'① 请说　“打开百度”');
   require('electron').shell.beep();
   const ok=await until(()=>asrs.length>i||!orchestrator.isActive(),20800);
   {log('human mic',{step:command,frames:meter.length-ix,peak:Math.max(0,...meter.slice(ix))});await cue(ok&&asrs[i]?.allowed?'听到了，正在核对结果，请稍等…':'这轮没听清，已结束收音')}
   if(!ok||!asrs[i]?.allowed)break;
   await until(()=>reports.events.filter(x=>['played','interrupted','unavailable','stopped'].includes(x.stage)).length>i,19800);
   if(reports.events.filter(x=>x.stage==='played').length!==i+1)break;
   await pause(880);
 }
 gate=false;wc.send('lingxi:mic-control',false);await cue(spoken.length===2?'两句测试已结束，麦克风已关闭':'这轮测试已结束，麦克风已关闭');await pause(1350);
 const played=reports.events.filter(x=>x.stage==='played').length;
 log('summary',{links,micSends,physical,asrs:asrs.length,unknown,extra,ordinaryBytes,sapi,played,verified:spoken.length,tools});
 check(played===2&&links===1&&sapi===0&&spoken.length===2&&spoken.every((m,i)=>m===results[i])&&extra===0&&unknown===0&&ordinaryBytes===0&&asrs.length===2&&results.length===2,'single verified voice');
 check(prepared.some(x=>x.step===1)&&prepared.some(x=>x.step===2&&x.input)&&tools.filter(x=>x==='browser_type').length===1&&/已打开百度首页/.test(results[0])&&/已核对浏览器输入框/.test(results[1]),'page and value');
 log('passed',{physical});

}
electronApp.whenReady().then(async()=>{
 let rc=0;
 try{await runPhysical()}catch(e){log('probe exception',{error:e.name,location:String(e.stack||'').split('\n').slice(1,3).map(l=>l.match(/:(\d+:\d+)\)?$/)?.[1])});rc=1}
 finally{gate=false;mainWindow?.webContents.send('lingxi:mic-control',false);desktopActions.dispose();drama.dispose();await orchestrator?.dispose().catch(()=>{});await pause(100);electronApp.exit(rc)}
});

}
