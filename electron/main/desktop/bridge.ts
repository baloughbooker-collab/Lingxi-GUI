import type { RealtimeToolDefinition } from '../voice/provider';
import { withdrawal, type DesktopOperation } from './withdrawal';
import type { DesktopActions } from './actions';
import type { SelectionActionReply, SelectionFileActions } from './selection-actions';
import type { SelectionResult } from './selection-types';
import type { DialogReadResult } from './window-reader-types';
import { SCREEN_AREAS, type ScreenArea, type WindowOcrResult } from './window-ocr-types';
import { getDefaultWindowIdentityProvider, isValidWindowIdentity, type WindowIdentity, type WindowIdentityProvider } from './window-identity';
import { readSelectedFolderChildren } from './folder-reader';

export const DESKTOP_TOOLS: RealtimeToolDefinition[] = [
  {name:'see', description:'获取用户当前指向的内容。朗读或解释眼前词句必须先调用 see，未提供原文也要查 selection，不能念指令本身。聊天消息用 chat，禁止回复不影响读取。明确指定选中部分时即使在聊天中也只用 selection，报错用 dialog，报表用 report，其余整窗用 window。仅问文件位置才用 path，仅列目录才用 children。需要确认换选时，独立问答或拒绝读取用 none，不访问内容。',parameters:{
    type:'object',properties:{scope:{type:'string',enum:['selection','dialog','window','chat','report','none']},
    area:{type:'string',enum:[...SCREEN_AREAS],description:'仅 scope=window 时按用户明确指定的半窗、中央或角落选择对应区域，其余省略。'},
    purpose:{type:'string',description:'仅选中文字时提供。照念用 quote，解释或追问用 explain，仅用户明确要求虚构扩写才用 create。',enum:['quote','explain','create']},
    detail:{type:'string',description:'默认省略。读文字或解释含义只能省略或选 summary。',enum:['summary','path','children']}},required:['scope'],additionalProperties:false}},
  {name:'act', description:'仅当前用户明确口述的单步操作。打开应用/网址/文件夹用 open，关闭应用（如“关闭浏览器/Chrome/微信”）或标签页/窗口（如“关闭标签/标签页/页面/界面/网页/窗口”）均用 close（target 原样填应用名、“标签页”或“窗口”）；仅当用户明确说“搜索/查一下/百度一下”时用 search（target 填搜索词）；如果用户说“打开这个新闻/点开XXX/打开这条/打开N号/打开N号XXX/打开编号N/点开第几条”，必须用 click（绝不要用 open 或重搜！），target 保留“序号在前”顺序（如“4号链接”，不要改成“链接4”）；上下翻页用 scroll（target 填 down 或 up）；原地替换当前高亮选中文字用 replace（text 填替换后的新文字；无选区时不要用 replace；用户已直接给出目标文字如“改成XXX”时直接调 replace，不要先调 see；仅需基于原文改写/润色时才先调 see 再调 replace）；在光标处插入或追加新文字（不要求选中，哪怕后面跟的是“给出方案”等短语也按字面文字直接插入）用 insert（text 填“插入/追加”后面的文字，绝不要误调 see）；撤销刚才的文字修改用 undo。其他本地命令和后续确认用 local。严禁未调用工具就口头答应已执行；无对应工具的操作直接说明暂不支持。',parameters:{
    type:'object',properties:{action:{type:'string',enum:['open','close','search','click','scroll','replace','insert','undo','focus','type','draft','file','local']},target:{type:'string'},text:{type:'string'}},
    required:['action'],additionalProperties:false}}
];

type ReadOptions = {allowClipboardFallback?:boolean;allowDocumentHighlight?:boolean;prefetch?:boolean};
type Ports = {
  files?:SelectionFileActions;
  controls?:DesktopActions;
  getWindowIdentity?:WindowIdentityProvider;
  grabSelection?:(signal?:AbortSignal, options?:ReadOptions)=>Promise<SelectionResult>;
  readErrorDialog?:(signal?:AbortSignal)=>Promise<DialogReadResult>;
  readWindowOcr?:(signal?:AbortSignal,area?:ScreenArea)=>Promise<WindowOcrResult>;
  writeDraft?:(text:string,signal:AbortSignal,expected:WindowIdentity)=>Promise<SelectionActionReply>;
  onSelectionCaptured?:(value:SelectionResult)=>void;
  fastWeb?:(text:string)=>Promise<{ok:boolean;message:string;ms:number;cmd:string;fallback?:boolean}>|null;
  webContext?:()=>string;
  warmSelection?:()=>void;
  endSelection?:()=>void;
};
type Reply = {ok:boolean;message:string;desktop?:boolean;textOnly?:boolean;dropCloudReply?:boolean;job?:Promise<SelectionActionReply>};
type Phase='checking'|'reading'|'acting';
type Lease={phase:Phase;abort:AbortController;operation:DesktopOperation;restoreForClarification?:()=>boolean};
const busyReply={ok:false,message:'上一项桌面操作还在进行。',textOnly:true,dropCloudReply:true};
const stopped={ok:false,message:'已停止后续操作，已提交的步骤请以实际结果为准。'};

// Single process-local owner. A stale completion must never unlock the next turn.
export class DesktopBridge {
  private active?:Lease;
  constructor(private readonly ports:Ports){}
  get phase(){return this.active?.phase??'idle'}
  get busy(){return !!this.active}
  get readingEnabled(){return !!(this.ports.grabSelection||this.ports.readErrorDialog||this.ports.readWindowOcr)}
  fastWeb(text:string){return this.ports.fastWeb?this.ports.fastWeb(text):null}
  webContext(){return this.ports.webContext?this.ports.webContext():''}
  warm(){this.ports.warmSelection?.()}
  remember(value:SelectionResult){this.ports.onSelectionCaptured?.(value)}
  check(abort:AbortController){
    if(this.active && this.active.abort!==abort)return null;
    const lease:Lease={phase:'checking',abort,operation:'read'};
    this.active=lease;
    return ()=>{if(this.active===lease)this.active=undefined};
  }
  // Relinquish only the specified read. Never clear task or pending file state.
  supersedeRead(abort:AbortController){
    if(this.active?.abort!==abort || this.active.operation!=='read')return false;
    this.active=undefined;
    abort.abort();
    return true;
  }
  interrupt(raw:string){
    const lease=this.active;
    if(!lease)return 'ignore';
    const decision=withdrawal(raw,lease.operation);
    if(decision==='ignore')return decision;
    this.stop();
    if(decision==='clarify' && lease.restoreForClarification?.())return 'clarify';
    return 'cancel';
  }
  get awaitingDeletion(){return this.ports.files?.hasPendingDelete()===true}
  stop(){
    const lease=this.active;
    if(!lease)return;
    this.active=undefined;
    lease.abort.abort();
    this.ports.controls?.resetConversation();
    this.ports.files?.reset();
  }
  reset(){this.ports.endSelection?.();if(this.active)this.stop();else{this.ports.controls?.resetConversation();this.ports.files?.reset()}}
  supports(scope:'selection'|'dialog'|'window'){
    return !!(scope==='selection'?this.ports.grabSelection:scope==='dialog'?this.ports.readErrorDialog:this.ports.readWindowOcr);
  }
  see(scope:'identity'):Promise<WindowIdentity|null>;
  see(scope:'selection',signal:AbortSignal,options:ReadOptions):Promise<SelectionResult>;
  see(scope:'dialog',signal:AbortSignal):Promise<DialogReadResult>;
  see(scope:'window',signal:AbortSignal,area?:ScreenArea):Promise<WindowOcrResult>;
  see(scope:'children',signal:AbortSignal,selection:SelectionResult):ReturnType<typeof readSelectedFolderChildren>;
  async see(scope:string,signal?:AbortSignal,extra?:SelectionResult|ReadOptions|ScreenArea){
    if(scope==='identity')return (this.ports.getWindowIdentity??getDefaultWindowIdentityProvider())();
    signal?.throwIfAborted();
    if(this.active){
      if(this.active.abort.signal!==signal)throw Error('busy');
      this.active.phase='reading';
    }
    switch(scope){
      case 'selection':return this.ports.grabSelection!(signal,extra as ReadOptions);
      case 'dialog':return this.ports.readErrorDialog!(signal);
      case 'window':return this.ports.readWindowOcr!(signal,extra as ScreenArea|undefined);
      case 'children':return readSelectedFolderChildren(extra as SelectionResult,signal);
      default:throw Error('invalid scope');
    }
  }

  // Only a final user transcript can supply data. The model never supplies text, paths, keys or confirmation.
  act(text:string,voice=false,args?:Record<string,unknown>):Reply|null {
    if(this.busy)return busyReply;
    const abort=new AbortController();
    const signal=abort.signal;
    const match=!args && /^(?:灵犀[，,\s]*)?(?:请|帮我)?(?:在|给)?微信(?:里|窗口)?(?:填入|输入|写入|写|填)?(?:一条|一份)?草稿[：:，,\s]+(.{1,500})$/u.exec(text.trim());
    const fileJob=!args?this.ports.files?.match(text,signal):null;
    const job=match?async()=>{
      const identity=await this.see('identity');
      signal.throwIfAborted();
      if(!isValidWindowIdentity(identity)||!this.ports.writeDraft)return {ok:false,message:'未核实微信窗口，未写入。'};
      return this.ports.writeDraft(match[1],signal,identity);
    }:fileJob;
    const lease:Lease={phase:'acting',abort,operation:match?'draft':fileJob?.operation??'control',
      restoreForClarification:fileJob?.restoreForClarification};
    const release=()=>{if(this.active===lease)this.active=undefined};
    if(job){
      this.active=lease;
      const result=Promise.resolve().then(()=>{signal.throwIfAborted();return job()})
        .then(value=>signal.aborted?stopped:value,()=>signal.aborted?stopped:{ok:false,message:'桌面操作未能核实，请检查实际结果。'})
        .finally(release);
      return {ok:true,message:'',desktop:true,textOnly:true,dropCloudReply:true,job:result};
    }
    const controls=this.ports.controls;
    if(!controls)return null;
    const answer=args?controls.interpret(text,args):controls.handle(text,voice);
    if(answer && controls.pending){
      this.active=lease;
      controls.guard(signal);
      void controls.settled().finally(release);
    }
    return answer;
  }
}
