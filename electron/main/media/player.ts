import {execFile} from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import {promisify} from 'node:util';
import type {Browser,Page} from 'playwright-core';
import type {Candidate,Search,Viewer,Result} from './drama';

const run=promisify(execFile);
const source='哔哩哔哩';
const video=/^https:\/\/www\.bilibili\.com\/video\/(BV[A-Za-z0-9]{10})\/?$/;
const reject=/倒屏|倒放|倒置|预告|讲解|解说|速看|盘点|推荐|剪辑|片段|花絮|幕后|混剪|Reaction|广告|解锁|无码|抢先看|漫评|精彩瞬间|吐槽|资源分享|爆料|预览/i;
type Trace=(entry:Record<string,unknown>)=>void;
export function rate(c:Candidate,q:Search){
  const t=c.title;
  if(!video.test(c.url)||!t||reject.test(t)||!/[一-龥]/.test(t)||c.duration&&(c.duration<45||c.duration>14400))return -1;
  if(q.title&&!t.includes(q.title)||q.exclude.some(x=>t.includes(x)))return -1;
  const synonyms:Record<string,RegExp>={穿越:/穿越|穿成|魂穿|穿书|穿到|穿回/,古装:/古装|古代|王爷|京城|朝堂|皇|太子|女帝|王朝|陛下|大明|大唐|宫廷|将军/,权谋:/权谋|争霸|权倾|皇权|夺嫡|宫斗|朝堂|称帝|权臣|大臣|女帝|太子|皇位|满朝/};
  if(!q.tags.every(tg=>synonyms[tg]?.test(t)??t.includes(tg)))return -1;
  if(!q.title&&!/短剧|爽剧|真人剧|漫剧|网剧|全剧|全集|第一集|第1集|第01集|完结|穿越|【.+剧】/.test(t))return -1;
  return 2+q.tags.filter(x=>t.includes(x)).length*2+(/《[^》]+》/.test(t)?6:0)+(/第一集|第0?1集|^01话/.test(t)?6:0)+(/短剧|真人剧/.test(t)?2:0);
}
function duration(s:string){
  return /^\d+(:\d{1,2}){1,2}$/.test(s)?s.split(':').reduce((a,b)=>a*60+Number(b),0):0;
}

export async function reachSearch(root:string,query:string,signal:AbortSignal){
  const python=path.join(root,'Scripts','python.exe');
  if(!fs.existsSync(python))throw Error('Agent Reach 未安装');
  const home=fs.mkdtempSync(path.join(os.tmpdir(),'lingxi-search-'));
  const system=process.env.SystemRoot||'C:\\Windows';
  try{
    const {stdout}=await run(python,['-I','-X','utf8','-c','from agent_reach.cli import main;main()','bilibili','search',query,'--limit','20'],{
      env:{SystemRoot:system,WINDIR:system,USERPROFILE:home,HOME:home,LOCALAPPDATA:home,APPDATA:home,TEMP:home,TMP:home,
        PATH:path.dirname(python)+';'+path.join(system,'System32'),PATHEXT:'.EXE;.CMD;.BAT',PYTHONUTF8:'1'},
      windowsHide:true,timeout:8500,maxBuffer:256000,signal,cwd:home,encoding:'utf8'
    });
    const data=JSON.parse(stdout);
    if(data.ok!==true||!Array.isArray(data.items))throw Error('no results');
    return data.items.filter((r:any)=>typeof r?.url==='string'&&typeof r.title==='string')
      .map((r:any):Candidate=>({source,title:r.title.slice(0,150),url:r.url,duration:duration(String(r.raw?.duration||''))})) as Candidate[];
  }finally{fs.rmSync(home,{recursive:true,force:true,maxRetries:2})}
}

export class Player implements Viewer {
  private launcher?:Promise<Browser>;
  private tab?:Page;
  readonly reference=new PageReference();
  constructor(private root=path.join(path.dirname(process.execPath),'tools','reach'),private trace:Trace=()=>{},private beforePlay:()=>Promise<void>=async()=>{},private needsReference=()=>true){}
  private launch(){
    if(!this.launcher)this.launcher=(async()=>{
      const {chromium}=await import('playwright-core');
      const b=await chromium.launch({channel:'msedge',headless:false,timeout:14000})
        .catch(()=>chromium.launch({channel:'chrome',headless:false,timeout:14000}));
      b.on('disconnected',()=>{this.launcher=undefined});
      return b;
    })().catch(err=>{this.launcher=undefined;throw err});
    return this.launcher;
  }
  async close(){this.reference.clear();await (await this.launcher)?.close()}
  private async native(query:string,signal:AbortSignal){
    const {chromium}=await import('playwright-core');
    const b=await chromium.launch({channel:'msedge',headless:true,timeout:12000}).catch(()=>chromium.launch({channel:'chrome',headless:true,timeout:12000}));
    const close=()=>void b.close().catch(()=>{});
    signal.addEventListener('abort',close,{once:true});
    try{
      signal.throwIfAborted();
      const p=await b.newPage({locale:'zh-CN',acceptDownloads:false});
      await p.goto('https://search.bilibili.com/all?keyword='+encodeURIComponent(query),{waitUntil:'domcontentloaded',timeout:14000});
      await p.locator('a[href*="/video/BV"]').first().waitFor({state:'attached',timeout:6500});
      const rows=await p.locator('a[href*="/video/BV"]').evaluateAll(nodes=>nodes.map(n=>{
        const a=n as HTMLAnchorElement;
        return {url:a.href.split('?')[0],title:(a.title||a.innerText).trim().slice(0,150),card:a.parentElement?.innerText.slice(0,180)};
      }));
      const lengths=new Map<string,number>();
      for(const r of rows){
        const d=duration(r.card?.match(/\d+:\d\d(?::\d\d)?/)?.[0]||'');
        if(d)lengths.set(r.url,d);
      }
      return rows.map(r=>({source,title:r.title,url:r.url,duration:lengths.get(r.url)}));
    }finally{signal.removeEventListener('abort',close);await b.close()}
  }
  async find(q:Search,signal:AbortSignal){
    const query=[q.title,...q.tags,'短剧','第一集'].filter(Boolean).join(' ');
    const sort=(rows:Candidate[])=>[...new Map(rows.filter(c=>rate(c,q)>0).map(c=>[c.url,c])).values()].sort((a,b)=>rate(b,q)-rate(a,q));
    const t=Date.now();
    const first=await reachSearch(this.root,query,signal).catch(()=>null);
    signal.throwIfAborted();
    let rows=sort(first||[]);
    this.trace({via:'Agent Reach',query,ms:Date.now()-t,count:first?.length??null,results:rows});
    if(!rows.length){
      const fallback=await this.native(query,signal).catch(()=>null);
      if(!fallback&&!first)throw Error('network');
      rows=sort(fallback||[]);
      this.trace({via:'B站站内',ms:Date.now()-t,count:fallback?.length??null,results:rows});
    }
    return rows;
  }
  private supported(page:Page){
    return video.test(page.url().split('?')[0])||page.url().startsWith('https://www.douyin.com/');
  }
  private async attachReference(page:Page){
      const el=page.locator('video:visible').first();
      await page.exposeBinding('lingxiLevel',({frame},encoded:unknown)=>{
        if(this.tab!==page||frame!==page.mainFrame()||!this.supported(page))return;
        if(!this.needsReference())return false;
        if(typeof encoded!=='string'||encoded.length!==1368)return;
        const b=Buffer.from(encoded,'base64');
        if(b.length!==1024)return;
        const block=new Int16Array(b.buffer,b.byteOffset,512);
        this.reference.push(block);
        return true;
      });
      const ref=await el.evaluate(async(v:HTMLVideoElement)=>{
        const audio=(v as any).captureStream?.().getAudioTracks();
        if(!audio?.length)return false;
        const ctx=new AudioContext({sampleRate:16000});
        const input=ctx.createMediaStreamSource(new MediaStream(audio));
        const processor=ctx.createScriptProcessor(512,1,1);
        const samples=new Int16Array(512);
        let next=0;
        processor.onaudioprocess=e=>{
          if(v.ended||!v.isConnected){processor.disconnect();input.disconnect();void ctx.close();return}
          if(v.paused||v.muted||performance.now()<next)return;
          const x=e.inputBuffer.getChannelData(0);
          for(let i=0;i<x.length;i++)samples[i]=Math.max(-32767,Math.min(32767,Math.round(x[i]*32767)));
          void (window as any).lingxiLevel(btoa(String.fromCharCode(...new Uint8Array(samples.buffer))))
            .then((enabled:boolean)=>{if(!enabled)next=performance.now()+180});
        };
        input.connect(processor);processor.connect(ctx.destination);
        await ctx.resume();
        return ctx.state==='running';
      },undefined,{timeout:2000}).catch(()=>false);
      this.trace({reference:ref});
  }
  async douyin(search:boolean,signal:AbortSignal){
    const url='https://www.douyin.com/'+(search?'search/'+encodeURIComponent('短剧'):'');
    signal.throwIfAborted();
    const b=await this.launch();
    signal.throwIfAborted();
    const page=await b.newPage({locale:'zh-CN',acceptDownloads:false,viewport:{width:1180,height:760}});
    const close=()=>void page.close().catch(()=>{});
    try{
      signal.addEventListener('abort',close,{once:true});
      signal.throwIfAborted();
      if(this.tab&&!this.tab.isClosed())await this.control(true).catch(()=>{});
      this.reference.clear();
      this.tab=page;
      page.on('popup',p=>void p.close().catch(()=>{}));
      const res=await page.goto(url,{waitUntil:'domcontentloaded',timeout:16000});
      if(!res?.ok()){close();return '抖音网页暂时无法访问。'}
      await page.bringToFront();
      const frame=()=>page.locator('video:visible').first().evaluate((v:HTMLVideoElement)=>({
        t:v.currentTime,frames:v.getVideoPlaybackQuality().totalVideoFrames,paused:v.paused
      }),undefined,{timeout:1500}).catch(()=>null);
      const a=await frame();
      if(a)await this.attachReference(page);
      await page.waitForTimeout(1250);
      signal.throwIfAborted();
      const title=await page.title();
      this.trace({platform:'抖音',title});
      if(/验证码|安全验证|安全检查|访问验证/.test(title)||await page.getByText(/请完成.*验证|拖动.*滑块/).first().isVisible())
        return '抖音要求验证，页面已打开，暂时没能播放。';
      if(!page.url().startsWith('https://www.douyin.com/'))return '抖音页面发生跳转，没有确认播放。';
      if(await page.getByText(/登录后继续|扫码登录|请先登录/).first().isVisible())
        return '抖音显示登录提示，未确认播放。';
      const z=a&&await frame();
      if(a&&z&&!z.paused&&z.t>a.t&&z.frames>a.frames)return '抖音已打开，视频画面在播放。';
      return '已打开抖音'+(search&&page.url().startsWith(url)?'短剧搜索页':'网页')+'，未确认播放。';
    }catch(err){close();throw err}
    finally{signal.removeEventListener('abort',close)}
  }
  async control(pause:boolean){
    const p=this.tab;
    if(!p||p.isClosed()||!this.supported(p))return '没有可控制的短剧播放页。';
    return p.locator('video:visible').first().evaluate(async(v:HTMLVideoElement,pause)=>{
      (window as any).__lxTouched=true;
      if(pause)v.pause();else await v.play();
      return v.paused===pause?(pause?'视频已暂停。':'视频正在播放。'):'没有确认视频状态。';
    },pause,{timeout:3000});
  }
  async open(c:Candidate,signal:AbortSignal,chosen=false):Promise<Result>{
    if(!video.test(c.url))return {state:'blocked',detail:'链接不能确认。'};
    signal.throwIfAborted();
    const b=await this.launch();
    signal.throwIfAborted();
    const page=await b.newPage({locale:'zh-CN',acceptDownloads:false,viewport:{width:1180,height:760}});
    const close=()=>void page.close().catch(()=>{});
    const blocked=(detail:string):Result=>{this.trace({blocked:detail});close();return {state:'blocked',detail}};
    const login=():Result=>chosen?{state:'unverified',detail:'需要在已打开的页面登录，未确认播放。'}:blocked('页面要求登录。');
    const unknown:Result={state:'unverified',detail:'页面已打开，暂时没法确认正片起播。'};
    const interrupted:Result={state:'closed',detail:'播放页已关闭，已停止尝试。'};
    let loaded=false;
    const samples:Awaited<ReturnType<typeof inspect>>[]=[];
    try{
      signal.throwIfAborted();
      signal.addEventListener('abort',close,{once:true});
      await this.beforePlay();
      signal.throwIfAborted();
      if(this.tab&&!this.tab.isClosed())await this.control(true).catch(()=>{});
      signal.throwIfAborted();
      this.reference.clear();
      this.tab=page;
      page.on('popup',p=>void p.close().catch(()=>{}));
      page.setDefaultTimeout(5000);
      // A single interaction flag on this fresh page, without storing keys or pointer positions.
      await page.addInitScript(()=>{
        for(const kind of ['pointerdown','keydown','touchstart'])window.addEventListener(kind,e=>{
          if(e.isTrusted)(window as any).__lxTouched=true;
        },{capture:true});
      });
      await page.goto(c.url,{waitUntil:'domcontentloaded',timeout:16000});
      loaded=true;
      this.trace({opened:c.url,title:await page.title()});
      const el=page.locator('video').first();
      await el.waitFor({state:'visible',timeout:9500});
      const liveUrl=page.url().split('?')[0];
      if(video.exec(liveUrl)?.[1]!==video.exec(c.url)?.[1])return blocked('页面跳转到其他内容。');
      const title=(await page.locator('h1').first().innerText()).trim();
      const series=c.title.match(/《(.+?)》/)?.[1]?.trim();
      if(!title||reject.test(title)||!(series?title.includes(series):title.includes(c.title.slice(0,10))))return blocked('片名未能核对。');
      const part=await page.evaluate(()=>document.querySelector('.simple-base-item.page-item.active,#multi_page .on,.video-pod__item.active,.video-pod__item.playing')?.textContent?.trim().replace(/\s+/g,' ').slice(0,60));
      const episode=part||title.match(/第[零一二三四五六七八九十\d]+[集话季]/)?.[0]||'未标集数';
      this.trace({title,episode,liveUrl});
      // Let native preroll, consent UI and autoplay settle before issuing the initial play request.
      await page.waitForTimeout(1600);
      const observed=await inspect(page);
      this.trace({initial:observed});
      if(observed.login)return observed.touched?unknown:login();
      if(observed.restriction||observed.ad)return blocked('当前内容有广告或播放限制。');
      // Never toggle a moving video, or retry after a user action.
      await el.evaluate(async(v:HTMLVideoElement)=>{
        if((window as any).__lxTouched||v.ended||v.currentTime>2)return;
        if(v.muted&&v.volume>0)v.muted=false;
        if(v.paused)await v.play();
      },undefined,{timeout:3500}).catch(()=>{});
      await this.attachReference(page);
      const started=Date.now();
      while(Date.now()-started<19400){
        signal.throwIfAborted();
        if(page.isClosed())return interrupted;
        const now=await inspect(page);
        this.trace({sample:now});
        if(now.login)return now.touched?unknown:login();
        if(now.ad||now.restriction)return blocked('当前内容有广告或播放限制。');
        if(page.url().split('?')[0]!==liveUrl||now.title!==title)return unknown;
        if(now.paused&&(now.t>0.12||samples.length))return {state:'paused',detail:'视频已暂停，我没有替你继续播放。'};
        if(!now.paused&&now.ready>=2){
          const last=samples.at(-1);
          if(last&&(now.t<=last.t||now.t-last.t>4||now.frames<=last.frames))samples.length=0;
          samples.push(now);
          const first=samples[0];
          if(samples.length>=4&&now.t-first.t>=10&&now.wall-first.wall>=10000){
            const audio=samples.every(s=>!s.muted&&s.volume>0)&&now.audio>first.audio;
            return audio?{state:'playing',detail:'已在哔哩哔哩连续播放十秒，播放器有音轨。'}:
              {state:'muted',detail:'画面在播放，'+(now.muted||!now.volume?'播放器静音。':'声音暂时无法确认。')};
          }
        }
        if(now.paused&&!samples.length&&Date.now()-started>4500){
          if(now.touched)return {state:'paused',detail:'播放页已被操作，我没有继续播放。'};
          return blocked('播放器未启动。');
        }
        await page.waitForTimeout(1800);
      }
      if(!samples.length)return blocked('播放器没能启动。');
      return unknown;
    }catch(err){
      if(signal.aborted){close();throw err}
      if(page.isClosed())return interrupted;
      this.trace({error:String(err).slice(0,160)});
      if(!loaded||!await page.locator('video').count().catch(()=>0))return blocked('未加载到可播放的视频。');
      return unknown;
    }finally{signal.removeEventListener('abort',close)}
  }
}
export async function inspect(page:Page){
  return page.locator('video').first().evaluate((v:HTMLVideoElement)=>{
    const box=v.closest('.bpx-player-container')||v.parentElement;
    const text=(box as HTMLElement)?.innerText||'';
    const visible=(s:string)=>Array.from(box?.querySelectorAll(s)||[]).some(e=>e.getBoundingClientRect().width>0);
    // The public login dialog sits outside the player. Never inspect its contents or dismiss it.
    const login=Array.from(document.querySelectorAll('.bili-mini-mask,.login-scan-wp,.bili-mini-content-wp')).some(e=>{
      const r=e.getBoundingClientRect();
      return r.width>0&&r.height>0&&getComputedStyle(e).visibility!=='hidden';
    });
    return {login,touched:!!(window as any).__lxTouched,wall:Date.now(),t:v.currentTime,duration:v.duration,frames:v.getVideoPlaybackQuality().totalVideoFrames-v.getVideoPlaybackQuality().droppedVideoFrames,
      audio:Number((v as any).webkitAudioDecodedByteCount||0),muted:v.muted,volume:v.volume,paused:v.paused,ready:v.readyState,
      title:document.querySelector('h1')?.innerText.trim(),ad:visible('.bpx-player-ad-wrap,.bpx-player-ad-video')||/跳过广告|广告剩余/.test(text),
      restriction:/请先登录后观看|登录继续观看|付费后观看|开通大会员观看|试看结束|登录后观看|暂时无法播放|请完成验证/.test(text)};
  });
}
// Sliding local reference, only from this tab and only for a short recognition window.
// Align in samples, estimate the linear echo and leave overlapping speech intact.
export class PageReference {
  private wave=new Int16Array(11200);
  private count=0;
  private next=-1;
  private gain=0;
  private remaining=0;
  private timer?:ReturnType<typeof setTimeout>;
  // Estimate the short room reflections only on frames dominated by the page.
  // Freeze the coefficients while the user is speaking over it.
  private taps=new Float32Array(224);
  private temp=new Float32Array(320);
  private filter(input:Int16Array,pos:number,scale:number,score:number,energy:number){
    const h=this.taps,w=this.wave,n=h.length;
    if(pos<n||!Number.isFinite(scale)||(score>0.92&&scale>4))return;
    const learn=score>0.92&&(!this.gain||score>0.985||Math.abs(scale-this.gain)<0.3*this.gain);
    if(learn&&(!(h[0]>0)||!this.gain||pos!==this.next-input.length||Math.abs(scale-this.gain)>this.gain*0.38)){
      h.fill(0);h[0]=scale;
    }
    if(!(h[0]>0))return;
    let power=1e7,error=0;
    for(let i=0;i<n;i++)power+=w[pos-1-i]**2;
    for(let j=0;j<input.length;j++){
      const p=pos+j;
      power+=w[p]**2-w[p-n]**2;
      let echo=0;
      for(let i=0;i<n;i++)echo+=w[p-i]*h[i];
      const delta=input[j]-echo;
      this.temp[j]=delta;
      error+=delta*delta;
      if(learn){
        const step=0.46*delta/power;
        for(let i=0;i<n;i++)h[i]+=step*w[p-i];
      }
    }
    if(!Number.isFinite(error)||error>energy*1.05)return;
    if(learn&&error<energy*0.09){
      this.next=pos+input.length;this.remaining=100;this.gain=h[0];
      if(error<energy*0.035&&error<160*160*input.length){input.fill(0);return true}
    }
    for(let j=0;j<input.length;j++)input[j]=Math.max(-32767,Math.min(32767,Math.round(this.temp[j])));
    return false;
  }
  clear(){
    this.taps.fill(0);this.temp.fill(0);
    clearTimeout(this.timer);
    this.count=0;
    this.next=-1;this.gain=this.remaining=0;
    this.wave.fill(0);
  }
  push(block:Int16Array){
    if(block.length!==512)return;
    if(this.count+block.length>this.wave.length){
      this.next-=this.count+block.length-this.wave.length;
      this.wave.copyWithin(0,this.count+block.length-this.wave.length);
      this.count=this.wave.length-block.length;
    }
    this.wave.set(block,this.count);
    this.count+=block.length;
    clearTimeout(this.timer);
    this.timer=setTimeout(()=>this.clear(),800);
    this.timer.unref();
  }
  reduce(input:Int16Array){
    const n=input.length;
    if(this.count<n||n!==320)return false;
    const predicted=this.next;
    const locked=this.remaining>0&&predicted>=0&&predicted+n<=this.count;
    if(locked){this.next+=n;this.remaining--}else this.remaining=0;
    const w=this.wave;
    let best=0,pos=-1,scale=0,energy=0;
    for(let j=0;j<n;j++)energy+=input[j]*input[j];
    if(energy<80*80*n)return false;
    const score=(i:number,step:number)=>{
      let xy=0,xx=0,yy=0;
      for(let j=0;j<n;j+=step){
        const y=w[i+j],x=input[j];
        xx+=x*x;yy+=y*y;xy+=x*y;
      }
      if(yy<100*100*n/step||xy<=0)return 0;
      return xy*xy/(xx*yy);
    };
    // A person can speak over the soundtrack. For a short time after a
    // clean match, preserve the delay and gain even when the voice dominates.
    // Only subtract if the predicted echo actually reduces residual energy.
    if(locked){
      let xy=0,yy=0;
      for(let j=0;j<n;j++){xy+=input[j]*w[predicted+j];yy+=w[predicted+j]**2}
      if(yy<100*100*n)return false;
      const reduced=this.filter(input,predicted,xy/yy,xy>0?xy*xy/(energy*yy):0,energy);
      if(reduced!==undefined)return reduced;
      // A volume change invalidates the previous gain. Refit on this frame.
      if(xy>0&&xy*xy<0.96*energy*yy&&2*xy>this.gain*yy){
        for(let j=0;j<n;j++)input[j]=Math.max(-32767,Math.min(32767,Math.round(input[j]-this.gain*w[predicted+j])));
        return false;
      }
    }
    // Coarse scan and exact refinement keep the work bounded on the UI thread.
    for(let i=this.count-n;i>=0;i-=4){
      const r=score(i,4);
      if(r>best){best=r;pos=i}
    }
    if(pos<0||best<0.12)return false;
    const centre=pos;
    best=0;
    for(let i=Math.max(0,centre-4);i<=Math.min(this.count-n,centre+4);i++){
      const r=score(i,1);
      if(r>best){best=r;pos=i}
    }
    if(best<0.26)return false;
    let xy=0,yy=0;
    for(let j=0;j<n;j++){xy+=input[j]*w[pos+j];yy+=w[pos+j]**2}
    scale=xy/yy;
    if(!Number.isFinite(scale)||scale>4)return false;
    if(best>0.92){
      const reduced=this.filter(input,pos,scale,best,energy);
      if(reduced!==undefined)return reduced;
    }
    for(let j=0;j<n;j++)input[j]=Math.max(-32767,Math.min(32767,Math.round(input[j]-scale*w[pos+j])));
    // A clean match can be dropped completely. Mixed frames retain the residual voice.
    if(best>0.96){
      this.next=pos+n;this.gain=scale;this.remaining=100;
      input.fill(0);
    }
    return best>0.96;
  }
}
