import type { DeskReply } from '../../../src/shared/types';

export type Candidate={title:string;url:string;duration?:number;source:string};
export type Search={tags:string[];exclude:string[];title:string};
export type Result={state:'playing'|'muted'|'unverified'|'blocked'|'closed'|'paused';detail:string};
export interface Viewer {
  douyin?(search:boolean,signal:AbortSignal):Promise<string>;
  find(q:Search,signal:AbortSignal):Promise<Candidate[]>;
  open(c:Candidate,signal:AbortSignal,chosen?:boolean):Promise<Result>;
  control(pause:boolean):Promise<string>;
}
const genres=['穿越','古装','权谋','重生','甜宠','搞笑','都市','悬疑','现代','宫斗','逆袭','仙侠','年代','武侠','爱情','校园','复仇','奇幻','喜剧','古代'];
const project=/(?:做|写|建|开发|制作|设计|改|搭|实现|优化|调试|修|部署|测试|做出|创建).{0,28}(网站|站点|网页|页面|商城|首页|小程序|应用|程序|接口|组件|脚本|插件|客户端|功能|平台|播放器|代码|软件|系统|项目|app)|项目.{0,10}(代码|文件)|源代码|代码库|修复|编程|写.{0,8}剧本/i;
// Only an explicit development request may reach the model's draft tool.
export function isCodingRequest(raw:string){
  const s=raw.replace(/[\s，。！？,.!?]/g,'');
  if(/(?:你会|会不会|你能不能|能否|我想知道|请问|只是问|咨询|为什么|教我|如何|刚才|刚刚|上次|完成了没|做好了没|进度|进展|是什么|怎么样|吗[呀啊呢]?$)/.test(s)||/[？?]\s*$/.test(raw))return false;
  if(/别(?:帮我)?(?:做|改|写|建|开发)|不要|不用|不需要|先不|暂时不|举例|比如|假如|假设|如果|什么意思|怎么(?:做|开发|改)|能做什么|能干啥/.test(s))return false;
  return /(?:做|开发|写|编写|创建|建|新增|加|升级|调试|重构|修|改|优化|搭|实现|设计|部署|测试|排查|解决|制作|更新|接入|集成|检查|分析|审查|完善|继续|完成|重做|调整|重写|生成|维护|整理|补|构建|跑).{0,40}(?:网站|网页|站点|页面|界面|商城|电商|小程序|应用|程序|接口|组件|脚本|插件|客户端|功能|平台|播放器|代码|软件|系统|项目|前端|后端|数据库|仓库|服务端|模块|编译|配置|测试|工程|构建|依赖|报错|bug|api|app|ui)|(?:代码|项目|前端|后端|页面|界面|程序|组件|网站|网页|接口|模块|软件|系统|数据库|仓库|工程|bug).{0,24}(?:改|优化|重构|升级|修复|修好|调试|部署|测试|实现|开发|加个|添加|重写|调整|排查)/i.test(s);
}
const reply=(message:string,ok=true):DeskReply=>({ok,message});
function label(c:Candidate){
  const name=c.title.match(/《[^《》]{1,38}》/)?.[0]||c.title.slice(0,29);
  return /AI|漫剧/i.test(c.title)?'AI 或动画短剧 '+name:name;
}

// Only recent, explicit genre choices and a quoted title may leave this conversation.
export class Drama {
  private last=0;
  private query:Search={tags:[],exclude:[],title:''};
  private pending?:AbortController;
  private candidates:Candidate[]=[];
  private selected=-1;
  private watching=false;
  private listOnly=false;
  constructor(private viewer:Viewer,private tell:(message:string,spoken?:string)=>void,private now=Date.now){}
  private reset(){
    this.pending?.abort();
    this.pending=undefined;
    this.last=0;
    this.watching=false;
    this.query={tags:[],exclude:[],title:''};
    this.candidates=[];
    this.selected=-1;
    this.listOnly=false;
  }
  dispose(){this.reset();this.platform?.abort()}
  context(){
    if(!this.last||this.now()-this.last>180000||!this.candidates.length)return '';
    return JSON.stringify({来源:'哔哩哔哩',候选:this.candidates.slice(0,3).map(label),已选序号:this.selected<0?null:this.selected+1});
  }
  private platform?:AbortController;
  handle(raw:string):DeskReply|null{
    const s=raw.replace(/[，。,！!、？?\s]/g,'').replace(/^(?:灵犀|灵溪|零犀|零息)/,'').replace(/^(我?想|我要|给我|帮我)?刷(一?下|会儿|个)?短句([吧啊呀]?)$/,'$1刷$2短剧$3');
    if(!s||s.length>160)return null;
    if(this.platform&&!this.platform.signal.aborted&&/^(?:停下|不要打开|取消打开|不看了|取消|算了)$/.test(s)){
      this.platform.abort();return reply('已停止打开抖音。');
    }
    if(/^(?:不|暂时不|先不|我不|别|不要)(?:想|要|给我|帮我)?(?:搜|找|看|刷|播放|打开).{0,12}短剧/.test(s)){
      this.reset();return reply('好，不查找或打开短剧。');
    }
    if(/^(?:这是|帮我)?(?:写|编|改|设计|测试|写个|做个).{0,18}(?:程序|代码|文案|剧本|海报|工具|短剧搜索)|(?:搜索|查找).{0,8}项目.{0,16}代码/.test(s)){this.reset();return null}
    if(project.test(s)||/短剧.{0,12}(?:网站|网页|搜索功能|代码|组件|项目).{0,12}(?:开发|实现|修改|修复|设计|优化|编程)/.test(s)){this.reset();return null}
    if(/提醒|待办|闹钟|记住|规则|临时偏好|原话|工作台|任务详情|看板|取消任务|停止任务|审批|举例|比如|刚才说|如果我/.test(s))return null;
    if(/^(?:你|灵犀)?(?:到底|都|可以|现在)?(?:能干啥|会做什么|能做什么|有什么功能)(?:呢|呀|啊)?$/.test(s))
      return reply('我能设提醒、打开看板、找短剧、打开抖音。开发项目时由你选负责人。');
    if(s.includes('抖音')){
      if(/别|不要|不用|不想|先不|停止|取消/.test(s)){
        this.platform?.abort();return reply('好，不继续打开抖音。');
      }
      if(!/刷|打开|看|搜|查|找|播放/.test(s)||s.replace(/抖音|我说的是|叫你|让你|我想|我要|我|请|麻烦|你|能不能|能|可以|帮我|给我|去|在|用|打开|浏览器|上|刷|看|一下|一些|一会儿?|点|个|网页版|网页|搜索|搜|找|查|播放|短剧|视频|首页|的|里|想|吗|吧|啊|呀|了/g,''))return null;
      if(!this.viewer.douyin)return reply('当前无法打开抖音。',false);
      this.reset();
      if(this.platform&&!this.platform.signal.aborted)return reply('抖音还在打开中。');
      const ac=this.platform=new AbortController();
      void this.viewer.douyin(s.includes('短剧'),ac.signal)
        .then(m=>{if(!ac.signal.aborted)this.tell(m)},()=>{if(!ac.signal.aborted)this.tell('没有确认打开抖音，请检查浏览器和网络。')})
        .finally(()=>{if(this.platform===ac)this.platform=undefined});
      return Object.assign(reply('正在打开抖音。'),{textOnly:true});
    }
    const pause=/^(?:帮我|请|把)?(?:视频|短剧|播放)?(?:暂停|暂停一下|停一下|停止)(?:播放|视频|短剧)$/.test(s)||/^(视频|短剧)暂停$/.test(s);
    if(pause||/^(继续|恢复)(播放|视频|短剧)$/.test(s)){
      if(pause&&this.selected<0)this.pending?.abort();
      void this.viewer.control(pause).then(this.tell,()=>this.tell('没能控制刚才的播放页。'));
      return reply(pause?'我来暂停视频。':'我来检查播放页。');
    }
    if(this.now()-this.last>180000 && this.last)this.reset();
    const active=!!this.last;
    if(/^(不看了|别搜了|别找了|不用搜了|取消找剧|停止搜索|不用找了|不找了|取消搜索)$/.test(s)&&(active||/搜|剧/.test(s))){
      this.reset();return reply('已停止查找。');
    }
    if((active||this.watching)&&/^(?:帮我|给我)?(?:再)?(?:换一?部|下一个|下一部|换一个)$/.test(s)){
      this.last=this.now();this.start(true,true);return reply('我再找一部。');
    }
    const waiting=active&&this.selected<0&&this.candidates.length>0;
    if(waiting&&/^(?:(?:你能|能不能|帮我|给我|去|再)?(?:查|找|搜)(?:一下)?短剧[啊呀]?)?(?:我想|我要|就|想|要)?看(?:看|一下|短剧)?[啊呀吧嘛]?$/.test(s)){
      if(this.candidates.length>1)return reply(this.candidates.length===2?'看第一部还是第二部？':'想看哪部？说第一部、第二部或第三部。');
      this.start(true,false,0);return reply('我来打开'+label(this.candidates[0])+'。');
    }
    const selection=waiting?s.replace(/^(第[一二三123])步([吧啊呀]?)$/,'$1部$2'):s;
    const choose=active&&/^(?:我要看|打开|就看|播放|选|看)?第([一二三123])(?:个|部)?[吧啊呀]?$/.exec(selection);
    if(choose){
      const i='一二三'.indexOf(choose[1])>=0?'一二三'.indexOf(choose[1]):Number(choose[1])-1;
      if(!this.candidates[i])return reply('当前没有这个选项。',false);
      this.last=this.now();
      this.start(true,false,i);return reply('我来打开'+label(this.candidates[i])+'。');
    }
    if(/(?:帮我|你|给我)?(?:整理|对比|比较|分析).{0,16}(?:短剧|剧情)|剧集清单|短剧.{0,12}(?:分析|对比|整理)/.test(s)){
      this.reset();return reply('可以先找公开片名。跨站整理和剧情比较还没接通，没有创建开发任务。',false);
    }
    const tags=genres.filter(t=>s.includes(t));
    const quoted=s.match(/《([\p{Script=Han}a-zA-Z0-9·：]{1,38})》/u)?.[1];
    const delegated=/剧名.*(搜|查|找)|(?:搜|查|找).{0,8}剧名/.test(s);
    const explicit=/短剧|微剧|小短剧/.test(s)||delegated||!!quoted&&/刷|看|搜|找|播/.test(s);
    const list=/有哪些|推荐几|有哪些|先列|列出|看看有|只搜|只查|别播|不播放|不打开|不要打开|仅搜索|先搜/.test(s);
    const action=/搜|找|查查|你挑|你来选|帮我挑|随便|就这个|直接播|打开|播放|你选/.test(s);
    const follow=/^(?:你|帮我|给我|现在|直接|就|麻烦你|那你|请|再)*(?:搜|查查|找|打开|播|挑|选|随便|播放|推荐|看看)(?:啊|一下|一部|呀|吧|了|剧名|一集|刚才那部|给我|几部|有什么|有哪些|个|就行|一部看看)*$/.test(s);
    if(!explicit&&!(active&&(tags.length||follow||/台词|刚才那部|哪一部|有哪些|只搜|不播放|不要打开/.test(s))))return null;
    if(!explicit&&/(文档|资料|工程|代码|网页|浏览器|天气|时间|文件|项目|新闻|邮件|报告|工作|记忆|图片|照片|音乐|电脑|文件夹)/.test(s)){this.reset();return null}
    if(/不要看短剧|不看短剧|不要搜|别找短剧/.test(s)){this.reset();return reply('好，不继续找剧了。')}
    if(/台词|那部叫|想找刚才那部|不知道名字/.test(s)&&!quoted&&!delegated){
      this.pending?.abort();this.last=this.now();
      return reply('还不能确定是哪一部。记得剧名里的几个字吗？');
    }
    if(!active||/重新找|换个题材|重新搜/.test(s))this.reset();
    this.platform?.abort();
    this.last=this.now();
    for(const tag of tags){
      const negative=new RegExp('(?:不要|不要看|不想看|去掉|不看|排除|别来|别要|不喜欢)'+tag).test(s);
      this.query.tags=this.query.tags.filter(t=>t!==tag);
      this.query.exclude=this.query.exclude.filter(t=>t!==tag);
      (negative?this.query.exclude:this.query.tags).push(tag);
    }
    if(quoted)this.query.title=quoted;
    if(list)this.listOnly=true;
    else if(/播放|打开|就看|直接看/.test(s))this.listOnly=false;
    this.candidates=[];this.selected=-1;
    const play=!this.listOnly&&(action||delegated||!!quoted||/给我放|放一部/.test(s));
    this.start(play,false);
    const desc=this.query.title||this.query.tags.join('、');
    if(play)return reply('我按'+(desc||'你的条件')+'找一部能看的短剧。');
    // A follow-up like “古装的” must not put a long receipt in front of the next phrase.
    return Object.assign(reply(desc?'好，按'+desc+'找。':'我先找几部短剧，你可以接着说想看的类型。'),{textOnly:true});
  }

  private start(play:boolean,next:boolean,index?:number){
    this.pending?.abort();
    const ac=this.pending=new AbortController();
    const signal=ac.signal;
    const query=structuredClone(this.query);
    const run=async()=>{
      if(!this.candidates.length){
        const rows=await this.viewer.find(query,signal);
        if(signal.aborted)return;
        this.candidates=rows.slice(0,12);
      }
      if(!this.candidates.length){this.tell('没找到符合这些条件的公开正片，可以换个题材。');return}
      if(!play){
        this.last=this.now();
        const list=this.candidates.slice(0,3);
        const brief='哔哩哔哩找到'+list.length+'部，第一部是'+label(list[0]).slice(0,18)+(list.length===1?'。要看吗？':'。想看哪部？');
        this.tell('哔哩哔哩上有'+list.map((c,i)=>(i+1)+'、'+label(c)).join('，')+'。说“看第一部”就能打开。',brief);
        return;
      }
      let reason='没有更多合适的结果。';
      const begin=index??(next?this.selected+1:0);
      const end=Math.min(this.candidates.length,begin+(index!==undefined||query.title?1:3));
      for(let i=begin;i<end;i++){
        if(signal.aborted)return;
        const c=this.candidates[i];
        this.selected=i;
        const r=await this.viewer.open(c,signal,index!==undefined||!!query.title);
        if(signal.aborted)return;
        if(r.state==='blocked'){reason=r.detail;continue}
        this.watching=r.state==='playing'||r.state==='muted';
        this.tell(label(c)+'，'+r.detail);
        return;
      }
      this.tell(reason+(end>begin?'试了'+(end-begin)+'个结果，没有确认起播。':''));
    };
    const timer=setTimeout(()=>void run().catch(()=>{
      if(!signal.aborted)this.tell('搜索或播放服务暂时不可用，没有确认起播。请检查网络和浏览器。');
    }),play?10:1100);
    signal.addEventListener('abort',()=>clearTimeout(timer),{once:true});
  }
}
