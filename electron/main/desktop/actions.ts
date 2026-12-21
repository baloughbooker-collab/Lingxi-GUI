import {spawn} from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {resolveDesktop,titleKey} from './targets';
import {readSelection} from './selection';
import {installedApps as discoverApps,verifiedInstall} from './discovery';
import {closeDesktopApp,collapseSelectionForInsert,findAndOpenFile,getForegroundWindowRef,hasUndoAnchor,HIGH_RISK_CLICK_RE,listCandidateWindows,openInDefaultBrowser,probeWin32EditSelection,readWin32EditTextLength,replaceSelectionViaPaste,resolveAnchorsByCapability,resolveUndoTarget,shouldBlockEmptyReplace,showHighRiskClickModal,undoLastEditViaCtrlZ,verifyWin32EditPaste,type CandidateWindow,type SelectionAnchorHit} from './secretary-actions';
import type {WebFastBridge} from './web-fast';
import {isIP} from 'node:net';
import {CuaDriver,DriverError,type Port} from './driver';
import type {DeskReply} from '../../../src/shared/types';

const wait=(ms:number)=>new Promise<void>(r=>setTimeout(r,ms));
type Row={Name:string;AppID:string;source?:'start'|'install'|'shortcut'};
type WindowRef={pid:number;window_id:number};
type Tab=WindowRef&{target_id:string;tab_id:string};
type Control={name?:string;ref:string;role:string;frame:string;states?:{disabled?:boolean;editable?:string};value?:string;visibility?:string};
type Page={page:{url:string;title:string};refs:Control[]};
type Intent={confirmed?:boolean;kind:'desktop'|'folder'|'file_search'|'window'|'installed'|'close'|'web_url'|'web_search'|'replace'|'insert'|'undo'|'screen_click'|'screen_scroll'|'open'|'type'|'click'|'search'|'focus'|'scroll'|'submit'|'resize'|'selection';value:string;browser?:boolean;app?:string};
type ActiveContext={kind:'web_tab';reason:'recent_web'|'browser_fg'}|{kind:'desktop_window';procName:string};
const KNOWN_DESKTOP_APP_CLOSE_RE=/^(?:微信|wechat|qq|记事本|notepad(?:\.exe)?|计算器|calculator|画图|资源管理器|explorer(?:\.exe)?|浏览器|默认浏览器|谷歌浏览器|chrome浏览器|edge浏览器|微软浏览器|chrome(?:\.exe)?|edge|msedge(?:\.exe)?|firefox(?:\.exe)?|word|excel|powerpoint|vscode|code(?:\.exe)?)$/i;
const EXPLICIT_WEB_CLOSE_RE=/^(?:(?:刚才|刚刚|当前|目前|这个|这页|这一页|该)?(?:打开的)?(?:标签窗口|标签页|标签|页面|网页|界面|页))$/i;
const ORDINAL_WEB_TARGET_RE=/^(?:第?[一二两三四五六七八九十\d]+[个条号位篇项](?:编号|链接|新闻|结果|热搜|网页)?|(?:编号|链接|条)\s*[一二两三四五六七八九十\d]+)/u;
type Answer=DeskReply&{desktop:true;textOnly?:boolean};
const reply=(message:string,ok=false):Answer=>({ok,message,desktop:true});
const fail=(reason:string):never=>{throw new DriverError(reason)};
const normalize=(s:string)=>s.replace(/\s+/g,'').toLowerCase();
const unsafe=/密码|密钥|令牌|银行卡|信用卡|付款|支付|下单|购买|转账|发送|注销|授权|提交订单|删除|卸载|安装|关机|重启|格式化|清空|注册表|终端|控制台|命令行|命令提示|脚本|powershell|cmd\b|mshta|rundll|wscript|cscript|shell:|regedit|taskmgr|control panel|terminal|uninstall|setup|installer|buy now|purchase|delete|password|token[=:]|api.?key|sk-[a-z\d]{12}/i;
// Dictated text that is itself an instruction must stay text: never navigate, never submit.
const commandText=/^(?:打开|启动|访问|进入|去|搜索|搜一下|查一下|导航|点击|点开|回车|提交|发送|按下?回车)/;
const checkWindow=(w:any,pid:number)=>w?.pid===pid&&Number.isSafeInteger(w.window_id)&&w.window_id>0;
const searchHome='https://www.baidu.com/';
// Short names are shortcuts only. Full public hostnames and URLs need no entry.
const mapGroups=<T>(groups:Array<[string[],T]>)=>{
  const out:Record<string,T>={};
  for(const [ks,v] of groups)for(const k of ks)out[k]=v;
  return out;
};
const APP_ALIASES=mapGroups<string[]>([
  [['谷歌浏览器','chrome','chrome浏览器'],['googlechrome','chrome']],
  [['edge','edge浏览器','微软浏览器'],['microsoftedge','edge']],
  [['浏览器','默认浏览器','我的浏览器'],['googlechrome','microsoftedge','firefox']],
  [['微信'],['微信','wechat']],[['记事本'],['记事本','notepad']],
  [['计算器'],['计算器','calculator']],[['画图'],['画图','paint']],
]);
const SYSTEM_FOLDERS=mapGroups<(d:string)=>string>([
  [['我的电脑','此电脑','计算机','资源管理器','文件资源管理器','文件管理器'],()=>'shell:MyComputerFolder'],
  [['桌面'],d=>d||path.join(os.homedir(),'Desktop')],
  [['下载','下载文件夹','下载目录'],()=>path.join(os.homedir(),'Downloads')],
  [['文档','我的文档','文档文件夹'],()=>path.join(os.homedir(),'Documents')],
]);
const shortcuts:Record<string,string>={
  '百度':'www.baidu.com','百度一下':'www.baidu.com','必应':'cn.bing.com','bing':'cn.bing.com',
  '谷歌':'www.google.com',google:'www.google.com','知乎':'www.zhihu.com','京东':'www.jd.com',
  '淘宝':'www.taobao.com','github':'github.com','微博':'weibo.com','网易云音乐':'music.163.com',
  '哔哩哔哩':'www.bilibili.com','b站':'www.bilibili.com','抖音':'www.douyin.com','优酷':'www.youku.com',
  '爱奇艺':'www.iqiyi.com','腾讯视频':'v.qq.com'
};
export function webAddress(text:string){
  if(!text||/[\s\\<>"'@]|%0[ad]/i.test(text)||text.length>600)return;
  try{
    const url=new URL(/^https?:\/\//i.test(text)?text:'https://'+text);
    const host=url.hostname.replace(/\.$/,'');
    if(url.protocol!=='https:'||url.username||url.password||url.port||isIP(host)||!/^([a-z0-9][a-z0-9-]*\.)+[a-z][a-z0-9-]+$/i.test(host)||
        /(^|\.)(localhost|local|internal|lan|home|arpa|test|invalid|example)$/i.test(host))return;
    return url;
  }catch{return}
}
const sameSite=(a:URL,b:URL)=>a.hostname.replace(/^www\./,'')===b.hostname.replace(/^www\./,'');
/** 应用清单可过期：超过 10 分钟或没命中时重读一次，命中不了才报没找到。 */
const CATALOG_TTL=10*60*1000;
type CatalogIndex={rows:Row[];byKey:Map<string,Row[]>;entries:Array<{key:string;row:Row}>;asciiByLen:Map<number,Array<{key:string;row:Row}>>;at:number};
export function buildCatalogIndex(rows:Row[],at=Date.now()):CatalogIndex{
  const byKey=new Map<string,Row[]>();
  const entries:Array<{key:string;row:Row}>=[];
  const asciiByLen=new Map<number,Array<{key:string;row:Row}>>();
  for(const row of rows){
    if(!row?.Name)continue;
    const key=normalize(row.Name);
    if(!key)continue;
    const entry={key,row};
    entries.push(entry);
    const bucket=byKey.get(key);
    if(bucket)bucket.push(row);else byKey.set(key,[row]);
    if(/^[a-z0-9]{5,30}$/.test(key)){
      const lb=asciiByLen.get(key.length);
      if(lb)lb.push(entry);else asciiByLen.set(key.length,[entry]);
    }
  }
  return {rows,byKey,entries,asciiByLen,at};
}
export function lookupCatalogApp(idx:CatalogIndex,label:string):Row[]{
  const needle=normalize(label);
  const aliases=APP_ALIASES[needle];
  if(aliases){
    for(const aKey of aliases){
      const hit=idx.byKey.get(aKey);
      if(hit?.length)return hit;
    }
  }
  const exact=idx.byKey.get(needle);
  if(exact?.length)return exact;
  if(needle.length>=2){
    let single:Row|undefined;
    for(const e of idx.entries){
      if(e.key.includes(needle)){
        if(single){single=undefined;break}
        single=e.row;
      }
    }
    if(single)return [single];
  }
  if(/^[a-z0-9]{5,30}$/.test(needle)){
    const out:Row[]=[];
    const editDist=(a:string,b:string)=>{
      const dp=Array.from({length:b.length+1},(_,j)=>j);
      for(let i=1;i<=a.length;i++){
        let prev=dp[0];dp[0]=i;
        for(let j=1;j<=b.length;j++){const tmp=dp[j];dp[j]=a[i-1]===b[j-1]?prev:1+Math.min(prev,dp[j],dp[j-1]);prev=tmp}
      }
      return dp[b.length];
    };
    for(let len=Math.max(5,needle.length-2);len<=Math.min(30,needle.length+2);len++){
      const bucket=idx.asciiByLen.get(len);
      if(!bucket)continue;
      for(const e of bucket)if(editDist(needle,e.key)<=2)out.push(e.row);
    }
    return out;
  }
  return [];
}

export type AnchorDeps={
  listCandidates?:()=>CandidateWindow[];
  findAnchors?:(candidates:CandidateWindow[])=>Promise<SelectionAnchorHit[]>;
  readWindowText?:(hwnd:number,pid:number)=>Promise<string|null>;
};

class ControlRoom {
  private tab?:Tab;
  private app?:WindowRef&{name:string};
  private current?:'web'|'app';
  private lastUrl='';
  private catalog?:CatalogIndex;
  private lastWebAt=0;
  constructor(
    private port:Port,
    private apps:()=>Promise<Row[]>,
    private desktopRoot:()=>string,
    private now=Date.now,
    private webFast?:WebFastBridge,
    private getLastExternalHwnd?:()=>number,
    private anchorDeps?:AnchorDeps,
  ){}
  /** 清单可过期：过期重读；本次没命中允许再读一次，仍不命中才算没有。 */
  private async catalogIndex(force:boolean){
    const cached=this.catalog;
    if(cached&&!force&&this.now()-cached.at<CATALOG_TTL)return cached;
    const idx=buildCatalogIndex(await this.apps(),this.now());
    this.catalog=idx;
    return idx;
  }
  private async window(pid:number){
    if(!Number.isSafeInteger(pid)||pid<=0)return fail('没有拿到目标进程，未确认打开。');
    for(let i=0;i<9;i++){
      const list=await this.port.call('list_windows',{pid});
      const w=list.windows?.find((x:any)=>checkWindow(x,pid)&&x.is_on_screen!==false&&!x.minimized);
      if(w)return {pid,window_id:w.window_id as number};
      await wait(200);
    }
    return fail('只检测到进程，没有确认窗口打开。');
  }
  private async front(w:WindowRef){
    const ref={pid:w.pid,window_id:w.window_id};
    const state=await this.port.call('list_windows',{pid:w.pid});
    if(!state.windows?.some((x:any)=>checkWindow(x,w.pid)&&x.window_id===w.window_id))return fail('原窗口已关闭或切换，未继续操作。');
    const result=await this.port.call('bring_to_front',ref);
    if(result.landed_on_target!==true)return fail('没有确认窗口已显示。');
  }
  private async bind(t:WindowRef){
    const b=await this.port.call('get_browser_state',{pid:t.pid,window_id:t.window_id});
    const active=b.tabs?.find((x:any)=>x.active);
    if(b.status!=='ok'||b.binding_quality!=='exact'||b.endpoint_access_class!=='driver_owned'||!b.mutation_allowed||!b.target_id||!active?.tab_id)
      return fail('未确认专用浏览器的标签页，已停止。');
    return {pid:t.pid,window_id:t.window_id,target_id:String(b.target_id),tab_id:String(active.tab_id)};
  }
  private async browser(open:boolean){
    if(this.tab){
      const old=this.tab;
      try{
        // Binding again mints fresh opaque ids even for the same tab.
        // Reuse the original handle only after a read on that exact handle.
        const r=await this.port.call('get_browser_state',{...this.ids(old),include_screenshot:false,snapshot_format:'semantic_v2'});
        if(r.status==='ok'&&r.tab_id===old.tab_id&&r.target_id===old.target_id)return old;
      }catch{/* a closed browser can be reopened by an explicit open request */}
      this.tab=undefined;this.lastUrl='';
      if(!open)return fail('标签页已变化，请重新指定网页。');
    }
    if(!open)return fail('没有可核对的浏览器页面。');
    const b=await this.port.call('browser_prepare',{allow_launch:true,profile:{mode:'isolated_new'}});
    if(!b.prepared||b.action!=='launched_isolated_browser')return fail('专用浏览器没有启动成功。');
    const w=await this.window(b.prepared_pid);
    for(let i=0;i<4;i++){
      try{return this.tab=await this.bind(w)}
      catch(e){if(i===3)throw e;await wait(250)}
    }
    return fail('未能连接到专用窗口。');
  }
  private ids(t:Tab){return {target_id:t.target_id,tab_id:t.tab_id}}
  private async inspect(t:Tab):Promise<Page>{
    const r=await this.port.call('get_browser_state',{...this.ids(t),include_screenshot:false,snapshot_format:'semantic_v2'});
    if(r.status!=='ok'||r.tab_id!==t.tab_id||r.target_id!==t.target_id||!r.page?.url||!Array.isArray(r.refs))
      return fail('没有读到目标页面，无法核对结果。');
    if(/验证码|安全验证|访问验证|安全检查|访问受限/.test(r.page.title))return fail('网页要求验证，未确认完成。请在专用窗口查看。');
    return r;
  }
  private async navigate(t:Tab,u:URL){
    const r=await this.port.call('browser_navigate',{...this.ids(t),url:u.href});
    if(r.status!=='ok'||r.tab_id!==t.tab_id||r.target_id!==t.target_id)return fail('没有收到浏览器的导航回执。');
    for(let i=0;i<6;i++){
      await wait(i?300:200);
      const state=await this.inspect(t);
      const actual=webAddress(state.page.url);
      if(!actual||!sameSite(u,actual)||!state.page.title||!state.refs.length)continue;
      if(/验证码|安全验证|访问验证|安全检查|无法访问|隐私设置错误|not found|access denied|404|无法打开/i.test(state.page.title))
        return fail('页面显示验证或访问错误，未确认打开目标内容。');
      if(u.pathname!=='/'&&u.pathname.replace(/\/$/,'')!==actual.pathname.replace(/\/$/,''))continue;
      this.lastUrl=actual.href;
      return state;
    }
    return fail('网页可能已跳转或加载失败，未核实目标页面。');
  }
  /** 只在已安装清单里找：O(1) 索引查表；同名快捷方式去重；多候选不取第一条。 */
  private async matchApp(label:string){
    let hits=lookupCatalogApp(await this.catalogIndex(false),label);
    if(!hits.length)hits=lookupCatalogApp(await this.catalogIndex(true),label);
    if(!hits.length)return null;
    const preferred=hits.filter(h=>h.source==='start');
    const pool=preferred.length?preferred:(hits.filter(h=>h.source==='install').length?hits.filter(h=>h.source==='install'):hits);
    if(pool.every(h=>h.source==='shortcut'))return pool[0];
    const ids=[...new Set(pool.map(h=>h.AppID))];
    if(ids.length>1)return fail('有多个同名应用，未启动。请说完整的应用名。');
    return pool[0];
  }
  private async openApp(label:string){
    if(!/^[\p{L}\p{N} .()（）_-]{1,60}$/u.test(label)||unsafe.test(label))return false;
    const hit=await this.matchApp(label);
    if(!hit)return false;
    const {Name,AppID}=hit;
    if(!AppID||unsafe.test(AppID)||/开发者|外壳|脚本|执行程序|命令|Python|Node\.js|[wW]in[Rr]|远程|管理工具|注册表|卸载|[Pp]owerShell|工具箱|连接到|VNC|PuTTY|[Gg]it [Bb]ash/.test(Name)||/控制面板|管理工具|安全中心|管理器|运行|系统配置|防火墙|凭据|远程桌面|开发人员|注册|命令|管理控制台|cmd|powershell|bash|wsl|scripts?|console|terminal|unins|msiexec|\.bat|\.cmd|\.ps1/i.test(Name+' '+AppID))
      return fail('该系统工具不支持语音启动。');
    const systemRoot=process.env.SystemRoot||'C:\\Windows';
    if(hit.source==='shortcut'){
      if(!fs.existsSync(AppID))return fail('快捷方式不存在，未启动。');
      spawn(path.join(systemRoot,'explorer.exe'),[AppID],{detached:true,windowsHide:true,stdio:'ignore'}).unref();
      return true;
    }
    const sys=/^\{1AC14E77-02E7-4E5D-B744-2EB1AE5198B7\}\\([\w-]+\.exe)$/i.exec(AppID);
    let args:{path?:string;aumid?:string;name?:string};
    if(sys)args={path:path.join(systemRoot,'System32',sys[1])};
    else if(hit.source==='install'){
      // 注册表来源只接受本机绝对 exe 路径，且不得落在系统目录里。
      if(!await verifiedInstall(label,AppID))return fail('安装位置发生变化或来源不明，没有启动。');
      args={path:AppID};
    }
    else if(/^[\w.-]+![\w.-]+$/.test(AppID))args={aumid:AppID};
    else args={name:Name};
    const a=await this.port.call('launch_app',args);
    if(!a.running)return fail('未确认应用启动。');
    try{
      const w=await this.window(a.pid);
      await this.front(w);
      this.app={...w,name:Name};this.current='app';
    }catch{
      // Multi-process apps (Chrome/Edge/QQ/WeChat) hand off to an existing host PID and exit the launcher PID.
      if(!/chrome|edge|firefox|qq|wechat|weixin|workbuddy|code|dingtalk|feishu|lark/i.test(Name+' '+AppID))throw fail('只检测到进程，没有确认窗口打开。');
    }
    return true;
  }
  private async tree(w:WindowRef){
    const r=await this.port.call('get_window_state',{pid:w.pid,window_id:w.window_id,include_screenshot:false,include_accessibility_tree:true,tree_format:'elements',max_elements:120});
    if(r.pid!==w.pid||r.window_id!==w.window_id||!Array.isArray(r.elements))return fail('无法确认目标应用。');
    return r;
  }
  private async typeApp(text:string){
    const w=this.app;
    if(!w)return fail('请先指定要输入的应用。');
    const tree=await this.tree(w);
    const fields=tree.elements.filter((e:any)=>e.role==='Edit'&&e.is_password===false&&e.enabled&&e.actions?.includes('set_value'));
    if(fields.length!==1||fields[0].value||!fields[0].element_token)return fail('没有唯一的空白文本框，不会覆盖原有内容。');
    await this.port.call('type_text',{pid:w.pid,window_id:w.window_id,element_token:fields[0].element_token,ui_tree_revision:tree.ui_tree_revision,literal:true,text});
    const after=await this.tree(w);
    const box=after.elements.find((e:any)=>e.role==='Edit'&&e.element_index===fields[0].element_index);
    if(!box||box.value!==text)return fail('没有核实输入结果，未重复输入。');
    return '已在'+w.name+'中输入并核对了文字。';
  }
  private async click(t:Tab,page:Page,label:string){
    const hits=page.refs.filter(e=>e.frame==='main'&&e.visibility==='in_viewport'&&['link','button'].includes(e.role)&&
      !e.states?.disabled&&e.name&&normalize(e.name)===normalize(label));
    if(hits.length!==1||unsafe.test(label)||!(/^(搜索|查询|百度一下|下一页|上一页|更多|下一条|上一条|展开|收起|下一集|上一集|播放|暂停|search|next|previous)$/i.test(label)||hits[0].role==='link'))
      return fail('没有唯一且可安全操作的同名链接或导航按钮。');
    await this.port.call('browser_click',{...this.ids(t),ref:hits[0].ref});
    await wait(650);
    const after=await this.inspect(t);
    if(!webAddress(after.page.url)||after.page.url===page.page.url||!after.page.title)return fail('已发送点击，未确认页面变化。');
    this.lastUrl=after.page.url;
    return '点击后已核对到页面跳转。';
  }
  private async webAction(a:Intent){
    const t=await this.browser(a.kind==='search'||a.kind==='open');
    await this.front(t);
    this.current='web';
    if(a.kind==='open'){
      if(!a.value)return '专用浏览器窗口已打开。';
      const url=webAddress(a.value);
      if(!url)return fail('网址无效，未打开。');
      await this.navigate(t,url);
      return url.hostname==='www.baidu.com'&&url.pathname==='/'?'已打开百度首页。':'已打开并核对目标网页。';
    }
    if(a.kind==='search'){
      const url=new URL('s',searchHome);url.searchParams.set('wd',a.value);
      const page=await this.navigate(t,url);
      if(new URL(page.page.url).searchParams.get('wd')!==a.value||!page.page.title.includes(a.value.slice(0,6)))
        return fail('打开了搜索页，但没有核实这次搜索结果。');
      return '已打开对应的百度搜索结果页。';
    }
    if(a.kind==='type'&&!this.lastUrl&&a.browser&&(await this.inspect(t)).page.url==='about:blank')
      await this.navigate(t,new URL(searchHome));
    const page=await this.inspect(t);
    if(page.page.url!==this.lastUrl||!webAddress(page.page.url))return fail('页面已变化，未继续操作。');
    if(a.kind==='click')return this.click(t,page,a.value);
    if(a.kind==='submit'){
      const b=page.refs.find(e=>e.role==='button'&&/^(百度一下|搜索|查询|search)$/i.test(e.name||''));
      if(!b?.name)return fail('没有找到搜索按钮，未提交。');
      return this.click(t,page,b.name);
    }
    if(a.kind==='scroll'){
      const down=a.value==='下';
      const result=await this.port.call('browser_pointer',{...this.ids(t),action:'scroll',delta_y:down?550:-550,delta_x:0,x:260,y:260});
      await wait(350);
      const after=await this.inspect(t);
      const visible=(p:Page)=>p.refs.filter(e=>e.visibility==='in_viewport').map(e=>e.name).join('|');
      if(visible(after)===visible(page)&&result.effect!=='confirmed')return fail('未确认滚动效果。');
      return '已核对页面滚动。';
    }
    const fields=(p:Page)=>p.refs.filter(e=>e.frame==='main'&&e.visibility==='in_viewport'&&
      ['textbox','searchbox','combobox'].includes(e.role)&&!e.states?.disabled&&e.states?.editable&&
      !/用户名|手机|邮件|密码|账号|password|token|phone|email|login/i.test(e.name||''));
    const inputs=fields(page);
    const field=inputs[0];
    if(inputs.length!==1||!field.ref||field.value&&field.value!==a.value)return fail('没有唯一空白输入框，未覆盖原内容。');
    if(!field.value)await this.port.call('browser_type',{...this.ids(t),ref:field.ref,text:a.value,replace:false});
    const after=await this.inspect(t);
    if(after.page.url!==page.page.url||!fields(after).some(e=>e.value===a.value))return fail('没能核对输入框内容，未重复输入。');
    return '已核对浏览器输入框中的文字，尚未提交。';
  }
  private async focusNamed(label:string){
    const name=titleKey(label);
    if(name.length<2||label.length>70||/[\\/:@]/.test(label))return fail('请说具体的窗口名称。');
    const matches=async()=>{
      const {windows}=await this.port.call('list_windows',{});
      return windows?.filter((x:any)=>checkWindow(x,x.pid)&&x.pid>0&&typeof x.title==='string'&&!unsafe.test(x.title)&&
        titleKey(x.title).includes(name))??[];
    };
    const rows=await matches();
    if(rows.length!==1)return fail(rows.length?'同名窗口不止一个，请说具体一点。':'没找到这个窗口。');
    const w=rows[0];
    const next=await matches();
    if(next.length!==1||next[0].pid!==w.pid||next[0].window_id!==w.window_id||next[0].title!==w.title)
      return fail('窗口已变化，未切换。');
    await this.front(w);
    // Raising an existing window never grants editing permission.
    this.current=undefined;
    return '已切换到指定窗口。';
  }
  private async openSelection(){
    const root=this.desktopRoot();
    if(!root)return fail('还没有可核对的用户目录，没有打开。');
    // 只读查询前台资源管理器选区；路径只在本机比对，绝不进入模型上下文。
    const picked=await readSelection(root);
    const stem=picked.name.replace(/\.[^.]+$/,'');
    const exe=path.join(process.env.SystemRoot||'C:\\Windows','System32','notepad.exe');
    const a1=await this.port.call('launch_app',{path:exe,additional_arguments:[picked.file]});
    if(!Number.isSafeInteger(a1.pid)||a1.pid<=0||!a1.running)return fail('未确认查看器启动。');
    this.current=undefined;
    const titleOk=(title:string)=>[stem,picked.name].includes(title.split(/ - (?:记事本|Notepad)$/i)[0]);
    for(let i=0;i<12;i++){
      const state=await this.port.call('list_windows',{pid:a1.pid});
      const hits=state.windows?.filter((x:any)=>checkWindow(x,a1.pid)&&!!x.title&&titleOk(x.title))??[];
      if(hits.length===1){
        await this.front(hits[0]);
        return '已在记事本核对选中的文本文件。';
      }
      await wait(180);
    }
    return fail('已尝试打开选中的文件，没有核对到同名窗口。');
  }
  private async desktop(a:Intent,suggest:(name:string)=>void){
    const result=await resolveDesktop(this.desktopRoot(),a.value,a.confirmed);
    if(!result.target){
      if(unsafe.test(result.suggest))return fail('没找到安全的同名目标。');
      suggest(result.suggest);
      return fail('没有完全同名的。你是说'+result.label+'吗？');
    }
    const t=result.target;
    if(unsafe.test(t.name))return fail('这个目标需要你手动打开。');
    if(t.kind==='app'){
      // Only resolve through the installed application catalogue. Never run .lnk arguments.
      this.catalog=undefined;
      if(!await this.openApp(t.stem))return fail('桌面有此快捷方式，但没核对到同名的已安装应用。');
      return '已核对应用窗口。';
    }
    const folder=t.kind==='folder';
    const system=process.env.SystemRoot||'C:\\Windows';
    const exe=folder?path.join(system,'explorer.exe'):path.join(system,'System32','notepad.exe');
    const a1=await this.port.call('launch_app',{path:exe,additional_arguments:[t.file]});
    if(!folder&&(!Number.isSafeInteger(a1.pid)||a1.pid<=0||!a1.running))return fail('未确认查看器启动。');
    // Explorer may reuse its existing process. For text require the new PID.
    const titleOk=(title:string)=>{
      const left=title.split(/ - (?:记事本|Notepad|文件资源管理器|File Explorer)$/i)[0];
      return left===t.name||(!folder&&left===t.stem);
    };
    this.current=undefined;
    for(let i=0;i<12;i++){
      const state=await this.port.call('list_windows',folder?{}:{pid:a1.pid});
      const hits=state.windows?.filter((x:any)=>checkWindow(x,folder?x.pid:a1.pid)&&!!x.title&&titleOk(x.title))??[];
      if(hits.length===1){
        await this.front(hits[0]);
        return folder?'已核对文件夹窗口。':'已在记事本核对文件窗口。';
      }
      await wait(180);
    }
    return fail('已尝试打开，没有核对到同名窗口。');
  }
  private openSystemFolder(label:string){
    const key=normalize(label);
    const resolver=SYSTEM_FOLDERS[key];
    if(!resolver)return fail('不支持打开该系统目录。');
    const target=resolver(this.desktopRoot());
    if(!target.startsWith('shell:')&&!fs.existsSync(target))return fail('目标文件夹不存在：'+target);
    spawn(path.join(process.env.SystemRoot||'C:\\Windows','explorer.exe'),[target],{detached:true,windowsHide:true,stdio:'ignore'}).unref();
    return '已打开'+label+'。';
  }
  private async screenClick(query:string){
    const clean=query.trim();
    if(!clean)return fail('请说明要点开屏幕上的哪个内容。');
    if(HIGH_RISK_CLICK_RE.test(clean)){
      showHighRiskClickModal(clean);
      return fail(`检测到「${clean}」涉及高风险操作，已弹出安全提醒窗口，请你亲自手动操作。`);
    }
    if(!this.webFast)return fail('请先在 Chrome 加载一次 lingxi-web-ext 扩展后再点击网页内容。');
    // Delegate ordinal parsing, Chinese numeral ITN, and title matching to content.js as single source of truth.
    this.lastWebAt=this.now();
    const r=await this.webFast.execute({cmd:'click_text',query:clean},clean);
    return r.ok?r.message:fail(r.message);
  }
  hasRecentWebContext(maxAgeMs=10*60*1000):boolean{
    return this.current==='web'||(this.lastWebAt>0&&this.now()-this.lastWebAt<maxAgeMs);
  }
  private resolveActiveContext():ActiveContext|null{
    const fg=getForegroundWindowRef();
    if(fg?.procName){
      if(/^(?:chrome|msedge|firefox|brave)(?:\.exe)?$/i.test(fg.procName)){
        if(this.webFast?.connected)return {kind:'web_tab',reason:'browser_fg'};
      }else if((fg.pid===process.pid||/^electron(?:\.exe)?$/i.test(fg.procName))&&this.webFast?.connected&&this.hasRecentWebContext()){
        return {kind:'web_tab',reason:'recent_web'};
      }
      return {kind:'desktop_window',procName:fg.procName};
    }
    if(this.webFast?.connected&&this.hasRecentWebContext())return {kind:'web_tab',reason:'recent_web'};
    return null;
  }
  private async closeActiveContext(label:string){
    const ctx=this.resolveActiveContext();
    if(!ctx)return fail('没有找到当前可关闭的前台窗口，请说明要关闭的应用名称。');
    if(ctx.kind==='web_tab'){
      const r=await this.webFast!.execute({cmd:'close_tab'},label);
      return r.ok?r.message:fail(r.message);
    }
    return this.closeAppWindow(ctx.procName);
  }
  private async closeTabByQuery(query:string){
    const r=await this.webFast!.execute({cmd:'close_tab_by_query',query},query);
    return r.ok?r.message:fail(r.message);
  }
  private async closeAppWindow(name:string){
    const res=await closeDesktopApp(name);
    return res.ok?res.message:fail(res.message);
  }
  private async screenScroll(down:boolean){
    if(!this.webFast)return fail('请先在 Chrome 加载一次 lingxi-web-ext 扩展后再翻页。');
    this.lastWebAt=this.now();
    const r=await this.webFast.execute({cmd:'scroll',direction:down?'down':'up'},down?'向下翻':'向上翻');
    return r.ok?r.message:fail(r.message);
  }
  async execute(a:Intent,suggest:(name:string)=>void){
    if(a.kind==='screen_click')return this.screenClick(a.value);
    if(a.kind==='screen_scroll')return this.screenScroll(a.value!=='up');
    if(unsafe.test(a.value))return fail('该操作可能涉及敏感信息或确认交易，没有执行。');
    if(a.kind==='selection')return this.openSelection();
    if(a.kind==='folder')return this.openSystemFolder(a.value);
    if(a.kind==='close'){
      const target=a.value.trim();
      if(this.webFast?.connected && EXPLICIT_WEB_CLOSE_RE.test(target)){
        const r=await this.webFast.execute({cmd:'close_tab'},target);
        return r.ok?r.message:fail(r.message);
      }
      if(!target||/^(?:当前|这个|该)?窗口$/.test(target))return this.closeActiveContext(target||'窗口');
      if(KNOWN_DESKTOP_APP_CLOSE_RE.test(target))return this.closeAppWindow(a.value);
      if(this.webFast?.connected)return this.closeTabByQuery(target);
      return this.closeAppWindow(a.value);
    }
    if(a.kind==='web_search'){
      if(this.webFast){
        this.lastWebAt=this.now();
        const r=await this.webFast.execute({cmd:'search',query:a.value},a.value);
        return r.ok?r.message:fail(r.message);
      }
      const url=new URL('s',searchHome);url.searchParams.set('wd',a.value);
      const res=await openInDefaultBrowser(url.href);
      return res.ok?'已在浏览器中搜索：'+a.value+'。':fail('未能打开默认浏览器进行搜索。');
    }
    if(a.kind==='web_url'){
      const short=normalize(a.value);
      const alias=Object.hasOwn(shortcuts,short)?shortcuts[short]:undefined;
      const u=webAddress(alias||a.value);
      if(!u)return fail('网址无效或不安全，未打开。');
      if(this.webFast){
        this.lastWebAt=this.now();
        const r=await this.webFast.execute({cmd:'open',url:u.href},a.value);
        return r.ok?r.message:fail(r.message);
      }
      const res=await openInDefaultBrowser(u.href);
      return res.ok?'已在浏览器中打开 '+u.hostname+'。':fail('未能拉起默认浏览器打开该网址。');
    }
    if(a.kind==='replace'||a.kind==='insert'){
      const lastHwnd=this.getLastExternalHwnd?.()??0;
      const candidates=this.anchorDeps?.listCandidates?this.anchorDeps.listCandidates():listCandidateWindows(process.pid);
      const picked=await resolveAnchorsByCapability({
        candidates,
        lastExternalHwnd:lastHwnd,
        probeUiaAnchors:this.anchorDeps?.findAnchors,
      });
      const readFn=this.anchorDeps?.readWindowText;
      const pickedCand=candidates.find(c=>c.hwnd===picked.hwnd);
      const isWin32=picked.backend==='win32_edit'&&typeof picked.editHwnd==='number'&&picked.editHwnd>0;
      const beforeWin32Len=isWin32?readWin32EditTextLength(picked.editHwnd!):null;
      const beforeWin32SelObj=isWin32?probeWin32EditSelection(picked.editHwnd!):null;
      const beforeWin32Sel=isWin32?(picked.beforeSelLen??beforeWin32SelObj?.selectedLen??0):0;
      if(a.kind==='replace'&&shouldBlockEmptyReplace({backend:picked.backend,editHwnd:picked.editHwnd,beforeSelLen:beforeWin32Sel})){
        return fail('当前没有选中任何文字，未执行替换。如需在光标处添加，请说“插入……”或“追加……”。');
      }
      const beforeText=!isWin32&&readFn&&pickedCand?await readFn(pickedCand.hwnd,pickedCand.pid).catch(()=>null):null;
      const res=await replaceSelectionViaPaste(a.value,{
        targetHwnd:picked.hwnd>0?picked.hwnd:undefined,
        source:picked.source,
        backend:picked.backend,
        selfPid:process.pid,
        collapseBeforePaste:a.kind==='insert'?()=>collapseSelectionForInsert({backend:picked.backend,editHwnd:picked.editHwnd,source:picked.source,beforeSel:beforeWin32SelObj}):undefined,
        verifyReadback:isWin32?async({cleaned})=>{
          const afterLen=readWin32EditTextLength(picked.editHwnd!);
          if(beforeWin32Len===null||afterLen===null)return null;
          if(a.kind==='insert')return afterLen!==beforeWin32Len;
          const afterSelLen=probeWin32EditSelection(picked.editHwnd!)?.selectedLen??0;
          return verifyWin32EditPaste({beforeLen:beforeWin32Len,afterLen,beforeSelLen:beforeWin32Sel,afterSelLen,cleanedLen:cleaned.length});
        }:(readFn?async({hwnd,pid,cleaned})=>{
          const afterText=await readFn(hwnd,pid);
          if(afterText===null)return null;
          if(beforeText!==null)return afterText!==beforeText;
          return afterText.includes(cleaned)?true:null;
        }:undefined),
      });
      return res.ok?res.message:fail(res.message);
    }
    if(a.kind==='undo'){
      const lastHwnd=this.getLastExternalHwnd?.()??0;
      const candidates=this.anchorDeps?.listCandidates?this.anchorDeps.listCandidates():listCandidateWindows(process.pid);
      const hwnd=resolveUndoTarget(candidates,lastHwnd);
      if(hwnd<=0)return fail('当前没有可撤销的灵犀修改记录，未向其他窗口发送 Ctrl+Z。');
      const res=await undoLastEditViaCtrlZ({targetHwnd:hwnd,selfPid:process.pid,requireAnchor:true});
      return res.ok?res.message:fail(res.message);
    }
    if(a.kind==='file_search'){
      const res=await findAndOpenFile(a.value,{desktopDir:this.desktopRoot()});
      return res.ok?res.message:fail(res.message);
    }
    if(a.kind==='desktop')return this.desktop(a,suggest);
    if(a.kind==='installed'){
      if(await this.openApp(a.value))return a.value+'窗口已打开。';
      const fileRes=await findAndOpenFile(a.value,{desktopDir:this.desktopRoot()});
      if(fileRes.ok)return fileRes.message;
      return fail('没有匹配到对应的应用或文件。');
    }
    if(a.kind==='window')return this.focusNamed(a.value);
    if(!this.current&&['type','click','submit','resize','focus','scroll'].includes(a.kind))
      return fail('请先指定由灵犀打开的可操作窗口。');
    if(a.kind==='resize'){
      const w=this.current==='app'?this.app:this.tab;
      if(!w)return fail('尚未确定要调整的窗口。');
      const ref={pid:w.pid,window_id:w.window_id};
      const bounds=async()=> (await this.port.call('list_windows',{pid:w.pid})).windows?.find((x:any)=>x.pid===w.pid&&x.window_id===w.window_id)?.bounds;
      const before=await bounds();
      const [width,height]=a.value.split('x').map(Number);
      if(!before||!(width>=420&&width<=2560&&height>=300&&height<=1440))return fail('窗口或尺寸不适用，未调整。');
      await this.port.call('set_window_frame',{...ref,x:before.x,y:before.y,width,height});
      await wait(220);
      const b=await bounds();
      if(!b||Math.abs(b.width-width)>3||Math.abs(b.height-height)>3)return fail('未核对到指定窗口尺寸。');
      return '已核对窗口大小。';
    }
    if(a.kind==='focus'){
      const w=this.current==='app'?this.app:this.tab;
      if(!w)return fail('没有可核对的目标窗口。');
      await this.front(w);return '已找到并激活目标窗口。';
    }
    if(a.kind==='type'&&a.app&&(this.current!=='app'||a.app!==this.app?.name))return fail('当前没有指定应用的操作窗口，未输入。');
    if(a.kind==='type'&&!a.browser&&this.current==='app')return this.typeApp(a.value);
    if(a.kind==='open'&&a.value){
      const short=normalize(a.value);
      const alias=Object.hasOwn(shortcuts,short)?shortcuts[short]:undefined;
      const u=webAddress(alias||a.value);
      if(u)return this.webAction({...a,value:u.href});
      if(/[.:/\\@]|网址|网站地址|文件夹/.test(a.value))return fail('没有识别出安全的公开网址或应用名。');
      if(!a.browser&&await this.openApp(a.value))return a.value+'窗口已打开。';
      if(a.browser&&/^[\p{L}\p{N} -]{1,36}$/u.test(a.value)){
        await this.webAction({kind:'search',value:a.value+' 官网'});
        return '未确认官网地址，已打开搜索结果供你选择。';
      }
      return fail('没有匹配到唯一应用或网站。请说完整域名，或说“搜索”加名称。');
    }
    return this.webAction(a);
  }
}

const localTopic=/看板|看成果|试用版|商城首页|成品|看结果|打开结果|打开报告|查看结果|详情|详细|提醒|闹钟|待办|记忆|规则|工作台|查看报告|验收|成果|刚才那个任务|项目进度|日程|简报|日历|看一下结果|任务面板/;
const development=/(?:做|设计|开发|写|制作|创建|实现|搭建|重构|修复|优化|改造|更新).{0,30}(?:软件|网站|网页|商城|应用|代码|脚本|接口|小程序|插件|组件|页面|项目|app)/i;
const browserName=/^(?:浏览器|网页浏览器|谷歌浏览器|Edge浏览器|chrome|chrome浏览器|edge|我的浏览器)$/i;
const askBrowser='我能打开应用和桌面文本，也能操作独立浏览器。';
const withhold=/不要|不想|不准|不能|不可以|不许|不用|别|禁止|取消|算了|没让|不打开|不切|比如|假如|如果|举例|例子|假设|不是让|还没|没有|说完|等一下|稍等|然后|并且|同时/;
const request=/帮我|麻烦|替我|给我|请|我想|我要|我需要|让我|^把|^切|^调出|^看看|^点开|^打开|^启动/;
const explicit=/桌面|窗口|应用|程序|软件|浏览器|网站|网页/;
const operation=/窗口大小|窗口调|窗口改|窗口设|切回刚才的窗口|激活窗口|按下回车|显示刚才的窗口|往上翻|往下翻|向下翻|向上翻|向下滚|向上滚|往下滚|往上滚|上滚|下滚|打开(?!的)|启动|进入|操作电脑|操作我的电脑|操作一下电脑|操作浏览器|操控电脑|控制电脑|搜索|查一下|帮我查|点击|输入|键入|滚动|翻页|敲回车|按回车|浏览器|访问网站|网址|调出|运行软件|双击|关掉窗口|关闭窗口/;
const contextReply=/^(?:那|那就|现在|好|好的|行|来|你|就|请|帮我|给我|先|再|直接|赶快|赶紧|去|可以)*(?:执行|执行一下|打开|试一下|试试|操作一下|操作|演示|展示|做给我看)(?:给我|看一下|给我看看|一下|吧|看看|啊|呀|试试)*$/;

function spokenApp(text:string){
  const s=text.replace(/[，。！,\s!]/g,'');
  // The leading polite form is not a negation. Keep all vetoes in the remaining text.
  if(withhold.test(s.replace(/^能不能/,'')))return;
  return /^(?:请|帮我|请帮我)?把(.+?)(?:调出来|打开|启动)$/.exec(s)?.[1]
    ?? /^(?:能不能|能否|可以)(?:请你|请)?帮我(?:启动|打开)(.+?)(?:吗)?[?？]?$/.exec(s)?.[1];
}
export class DesktopActions {
  private controls:ControlRoom;
  private sequence=Promise.resolve();
  private count=0;
  private closed=false;
  private proposed?:{intent:Intent;at:number};
  private recent?:{key:string;at:number};
  private last?:{ok:boolean;message:string;at:number;subject:string};
  private searchAt?:number;
  constructor(private tell:(message:string,ok:boolean)=>void,private port:Port=new CuaDriver(),apps=discoverApps,private now=Date.now,desktopRoot:()=>string=()=>'',private webFast?:WebFastBridge,getLastExternalHwnd?:()=>number,anchorDeps?:AnchorDeps){
    this.controls=new ControlRoom({
      call:(tool,args)=>{this.running?.throwIfAborted();return port.call(tool,args)},
      close:()=>port.close()
    },apps,desktopRoot,now,webFast,getLastExternalHwnd,anchorDeps);
  }
  dispose(){this.closed=true;this.port.close()}
  private running?:AbortSignal;
  private queued?:{signal?:AbortSignal};
  get pending(){return this.count>0}
  hasRecentWebContext(maxAgeMs=10*60*1000){return this.controls.hasRecentWebContext(maxAgeMs)}
  guard(signal:AbortSignal){if(this.queued)this.queued.signal=signal}
  async settled(){await this.sequence}
  private enqueue(intent:Intent){
    const key=JSON.stringify(intent);
    this.proposed=undefined;
    if(this.closed)return reply('操作服务已关闭。');
    if(intent.kind!=='selection'&&this.recent?.key===key&&this.now()-this.recent.at<1400)
      return this.count?reply('这项操作还没有结果，没有重复执行。'):reply(this.last?.message||'未确认结果。',!!this.last?.ok);
    if(intent.kind==='selection'&&this.count)return reply('请等上一个操作完成后重新选择。');
    if(this.count>=3)return reply('还有操作未结束，未增加这项操作。');
    this.count++;
    this.recent={key,at:this.now()};
    const turn=this.turn;
    const ticket:{signal?:AbortSignal}={};
    this.queued=ticket;
    this.sequence=this.sequence.then(async()=>{
      if(this.closed)return;
      let ok=false,message:string;
      this.running=ticket.signal;
      try{this.running?.throwIfAborted();message=await this.controls.execute(intent,value=>{
        if(turn===this.turn)this.choice={value,at:this.now()};
      });ok=true}
      catch(e){message=e instanceof DriverError?e.message:'操作未能核实，请检查 CUA Driver 或目标窗口。'}
      finally{this.count--;this.running=undefined;if(this.queued===ticket)this.queued=undefined}
      if(ticket.signal?.aborted)return;
      this.last={ok,message,at:this.now(),subject:['open','desktop','window'].includes(intent.kind)?intent.value:''};
      if(!this.closed)this.tell(message,ok);
    }).catch(()=>{ /* delivery errors must never resend the operation */ });
    return {...reply('已收到操作请求，等待电脑返回结果。',true),textOnly:true};
  }
  private turn=0;
  private waiting?:{prefix:string;at:number};
  private choice?:{value:string;at:number};
  resetConversation(){
    this.turn++;
    this.waiting=this.choice=this.proposed=this.searchAt=undefined;
  }
  // The voice model may point to words the user actually said. It cannot
  // supply a path, inferred target, executable, tool arguments or a second step.
  interpret(raw:string,args:Record<string,unknown>):Answer{
    const s=raw.replace(/[，。、,\s！!]/g,'');
    const target=typeof args.target==='string'?args.target.trim():'';
    const textArg=typeof args.text==='string'?args.text.trim():'';
    const vetoed=unsafe.test(s)||withhold.test(s.replace(/^能不能/,''))||development.test(s)||localTopic.test(s);
    if(args.action==='click' && !withhold.test(s.replace(/^能不能/,'')) && !development.test(s) && !localTopic.test(s)){
      // Guard against ASR typos like "向下方/欠下方" being misrouted by LLM as clicks
      if(/^[向欠往朝]?[上下](?:翻|方|发|滚|滑|拉)$/u.test(s))
        return this.enqueue({kind:'screen_scroll',value:/上/.test(s)?'up':'down'});
      const fromUser=/(?:点开|点击|点一下|选择|打开)(?:一下)?([^，,。！!]{2,24})/u.exec(raw.trim())?.[1]?.replace(/(?:网站|网页|看一看|看看|一下|吧|啊|呀)+$/u,'').trim()||'';
      // Never let the LLM substitute an unrelated old search query (e.g. "今日新闻") when user clearly asked for "监狱新闻"
      const normTarget=target.replace(/\s+/g,'');
      const targetGrounded=!!normTarget && (s.includes(normTarget) || [...normTarget].filter((ch)=>s.includes(ch)).length>=Math.ceil(normTarget.length*0.75));
      const clickTarget=(targetGrounded?target:(fromUser||target)).trim();
      if(clickTarget && clickTarget.length<=60 && (!unsafe.test(clickTarget) || HIGH_RISK_CLICK_RE.test(clickTarget)))
        return this.enqueue({kind:'screen_click',value:clickTarget});
      return reply('请说明要点开屏幕上的哪个内容。');
    }
    if(args.action==='scroll' && !vetoed){
      const isUp=/^(?:up|上|往上|向上)$/i.test(target) || /往上|向上|上翻|上滚/.test(s);
      return this.enqueue({kind:'screen_scroll',value:isUp?'up':'down'});
    }
    if(args.action==='replace' && !vetoed){
      const extracted=/(?:换成|改成|替换为|替换成)[，,：:\s“"‘']*(.+?)[”"’'。！!？?吧呀啊]*$/.exec(raw.trim())?.[1]?.trim()||'';
      const nextText=(textArg||extracted).replace(/^[“"‘']|[”"’']$/g,'').trim();
      if(nextText && !unsafe.test(nextText))return this.enqueue({kind:'replace',value:nextText});
      return reply('没有拿到可安全替换的新文字，未修改。');
    }
    if(args.action==='insert' && !vetoed){
      const textArg=typeof args.text==='string'?args.text.trim():'';
      const nextText=textArg||raw.trim().match(/(?:插入|追加|添加|写上|加上)[，,：:\s“"‘']*(.+?)[”"’'。！!？?吧呀啊]*$/)?.[1]?.trim()||'';
      if(nextText && !unsafe.test(nextText))return this.enqueue({kind:'insert',value:nextText});
      return reply('没有拿到可安全插入的文字，未执行。');
    }
    if(args.action==='undo' && !vetoed){
      if(/(?:还原|恢复原样)/.test(s) && !/(?:撤销|撤回|undo)/i.test(s) && !hasUndoAnchor()){
        return reply('当前没有可撤销的灵犀修改记录。如果要撤销上一步请按 Ctrl+Z，要重做请按 Ctrl+Y。');
      }
      if(/(?:撤销|撤回|还原|改回去|恢复原样|undo)/i.test(s))return this.enqueue({kind:'undo',value:''});
      return reply('没有核对到撤销修改指令，未执行。');
    }
    if(args.action==='close' && !vetoed){
      const closeTarget=target||/^(?:好|好的|请|帮我|给我)?(?:关闭|关掉|退出)(?:一下)?(.+?)(?:窗口|软件|应用|吧|呀|啊)?$/.exec(s)?.[1]||'';
      if(closeTarget && /^[\p{L}\p{N} .()（）_-]{1,50}$/u.test(closeTarget))
        return this.enqueue({kind:'close',value:closeTarget});
      return reply('请说明要关闭哪个应用。');
    }
    if(args.action==='search' && !vetoed){
      const q=target||/(?:搜索|搜一下|搜|查一下|百度一下)(.+?)(?:吧|呀|啊)?$/.exec(raw.trim())?.[1]?.trim()||'';
      if(q && q.length<=120 && !unsafe.test(q))return this.enqueue({kind:'web_search',value:q});
      return reply('请说明要搜索的内容。');
    }
    // Only a complete spoken application name may fill this slot. Do not
    // fall back to URL navigation or search for model-proposed labels.
    if(args.action==='open' && !vetoed){
      if(/^(?:请|帮我|请帮我|麻烦|给我)?(?:打开|点开)(?:一下)?(?:这[个份]|那[个份])(?:文件|文档)$/.test(s))
        return this.enqueue({kind:'selection',value:''});
      const strippedLead=s.replace(/^(?:灵犀|灵溪|请|帮我|请帮我|麻烦|给我)*(?:打开|点开|点击|选择)(?:一下)?/u,'');
      if(this.webFast?.connected && (ORDINAL_WEB_TARGET_RE.test(target) || ORDINAL_WEB_TARGET_RE.test(strippedLead))){
        const clickVal=(target||strippedLead).trim();
        if(clickVal && !webAddress(clickVal) && !unsafe.test(clickVal))
          return this.enqueue({kind:'screen_click',value:clickVal});
      }
      const direct=/^(?:请|帮我|请帮我|麻烦|给我)?(?:打开|启动|调出)(?:一下)?(.+?)(?:吧|呀|啊)?$/.exec(s)?.[1];
      if(direct && SYSTEM_FOLDERS[normalize(direct)])
        return this.enqueue({kind:'folder',value:direct});
      if(target && SYSTEM_FOLDERS[normalize(target)])
        return this.enqueue({kind:'folder',value:target});
      const webCand=target||direct||'';
      if(webCand && (Object.hasOwn(shortcuts,normalize(webCand)) || webAddress(webCand)))
        return this.enqueue({kind:'web_url',value:webCand});
      const fileCand=target||direct||'';
      const dirPrefix=/^(?:我的)?(?:桌面|下载|文档)/.exec(direct||'')?.[0];
      if(fileCand && (/^(?:我的)?(?:桌面|下载|文档)/.test(fileCand) || dirPrefix))
        return this.enqueue({kind:'file_search',value:/^(?:我的)?(?:桌面|下载|文档)/.test(fileCand)?fileCand:`${dirPrefix}的${fileCand}`});
      if(target && /^[\p{L}\p{N} ._()-]{1,50}$/u.test(target)){
        const stripTail=(x:string)=>x.replace(/(?:这个|那个|这份|那份)?(?:文件|文档|表格|文件夹|应用|软件|程序)$/,'');
        const app=spokenApp(s) ?? (direct && !/^(?:这|那|一个|桌面|文件|文档|文件夹)/.test(direct) ? direct : undefined);
        if(app && (normalize(app)===normalize(target) || normalize(stripTail(app))===normalize(stripTail(target))))
          return this.enqueue({kind:'installed',value:target});
      }
    }
    if(!target||target.length>70||!s.toLowerCase().includes(target.replace(/\s/g,'').toLowerCase())||
       unsafe.test(s)||withhold.test(s)||/[?？]|吗$|先|再|顺便|说过|怎么|什么|能否|哪|想知道|告诉|示例|可不可以|能不能|不是/.test(s)||
       development.test(s)||localTopic.test(s)||!request.test(s)||!explicit.test(s))
      return reply('没有核对到明确的操作和目标，未执行。');
    const mode=args.action;
    if(mode==='focus'&&/切到|切换|切回|唤出|调到前面/.test(s))
      return this.enqueue({kind:'window',value:target});
    if(mode==='open'&&/打开|调出|启动|点开|翻出来|看一下|想看|看一眼|看看|找出来/.test(s)){
      if(/桌面/.test(s)&&!/^桌面/.test(target))return this.enqueue({kind:'desktop',value:target});
      if(!/桌面/.test(s)&&/应用|程序|软件|浏览器|网站|网页/.test(s))
        return this.enqueue({kind:'open',value:target});
    }
    return reply('操作和原话对不上，未执行。');
  }
  handle(raw:string,voice=false):Answer|null{
    const wait=this.waiting,choice=this.choice;
    this.waiting=this.choice=undefined;
    this.turn++;
    let text=raw.trim().replace(/^[，。,\s]+|[，。！？,!?；;\s]+$/g,'');
    if(!text)return null;
    const flat=text.replace(/[，、\s。,！!]/g,'').replace(/^(?:灵犀|零犀|灵溪)/,'');
    if(voice&&choice&&this.now()-choice.at<24000&&/^(?:是的?|对的?|没错|就是这个|对就是这个|是这[个份]|确认打开|对打开它|就打开这[个份])$/.test(flat)&&!/[?？]/.test(raw))
      return this.enqueue({kind:'desktop',value:choice.value,confirmed:true});
    if((choice||wait)&&/^(?:不|不对|算了|取消|别打开|不要|先别|不用了|停)/.test(flat))
      return reply('已取消，没有打开。');
    if(voice&&wait&&this.now()-wait.at<14000&&!withhold.test(flat)&&!unsafe.test(flat)&&
       !/[?？]|还没|说完|等下|等等|稍等|我说|对了|可以|好的|一下$|吗$|为什么|什么|怎么|要你|给我|你能|你会|我想|帮我|听到|今天|明天|谢谢|你好|没事/.test(raw)&&
       !localTopic.test(flat)&&!operation.test(flat)&&!development.test(flat)&&/^[\p{L}\p{N} _()（）.-]{1,75}$/u.test(text)){
      const prefix=wait.prefix.includes('桌面')&&/^桌面/.test(flat)?'打开':wait.prefix;
      text=prefix+text.replace(/^上面?的/,'');
    }
    const lead=text.replace(/[\s，。、,！!]/g,'').replace(/^(?:灵犀|零犀|灵溪|我说的是|我说|我要你|我要|我想|麻烦|请|你|给我|帮我|替我|呃|嗯|先|再)+/,'');
    if(/^(?:打开|启动|访问|调出|点开)(?:一下)?(?:我|我的|一个|这个|那个|这份)?(?:桌面(?:上面?|里)?的?)?(?:那份|那一个|那个|这个|一个|叫做?|的)?$/.test(lead)){
      this.proposed=undefined;this.searchAt=undefined;
      if(!voice)return reply('要打开什么？');
      this.waiting={prefix:lead.includes('桌面')?'打开桌面的':'打开',at:this.now()};
      return {...reply(''),textOnly:true};
    }
    if(/^(?:你|那你|跟我汇报一下你|给我说说你|说说你)?(?:到底)?(?:能干嘛|能做什么|能做啥|有哪些功能|能干什么|不能操作电脑|能不能操作电脑)(?:呢|吗)?$/.test(flat))
      return reply(askBrowser,true);
    if(!withhold.test(flat)&&!unsafe.test(flat)&&!/[?？]|吗$|怎么|说过|什么|能不能|能否|可以不|不可以|可不可以/.test(raw)&&
        !/吗$|么$|是否|为什么|能否|听得到|说过/.test(flat)){
      // 选中的那一份只在本机核对，路径不进模型；多选或没选中直接回执。
      const pick=/^(?:打开|点开|看一下|看看|查看|打开看看)(?:一下)?(?:我|我的)?(?:刚才|刚刚)?(?:选中|选好|勾选|选下|挑好)的?(?:那[个份]|这[个份])?(?:文件|文档|文本|东西)?$/.exec(lead)
        || /^(?:打开|点开)(?:一下)?(?:这[个份]|那[个份])(?:文件|文档)$/.exec(lead);
      if(pick)return this.enqueue({kind:'selection',value:''});
      const named=/^(?:把)?(.{1,64}?)的?窗口(?:切到前面|调到前面|切回来)$/.exec(lead)||
        /^(?:切到|切回|切换到|切换至|唤出)(.{1,64}?)(?:的窗口|窗口)$/.exec(lead);
      if(named&&named[1]!=='刚才')return this.enqueue({kind:'window',value:named[1]});
      const sysDir=/^(?:打开|点开|调出)(?:一下)?(我的电脑|此电脑|计算机|资源管理器|文件资源管理器|文件管理器|桌面|下载(?:文件夹|目录)?|我的?文档|文档文件夹)$/.exec(lead);
      if(sysDir)return this.enqueue({kind:'folder',value:sysDir[1]});
      const desk=/^(?:打开|点开|调出|看一下|看看|看)(?:一下)?(?:我的)?桌面(?:上面?|里)?的?(?:那份|这份|那个|这个|一个|叫做?)?(.+?)$/.exec(lead)||
        /^(?:把)?(?:我的)?桌面(?:上面?|里)?的?(?:那份|这份|那个|这个|一个|叫做?)?(.+?)(?:给我|帮我)?(?:打开|调出来|打开看看|点开)$/.exec(lead);
      if(desk){
        const name=desk[1].replace(/(?:的文件夹|文件夹|这个文件|这份文件|的文件|吧)$/,'');
        if(name&&!/然后|再打开|执行|顺便|那个|并且|帮我|现在|说完|你听|收到/.test(name))
          return this.enqueue({kind:'desktop',value:name});
        return reply('请说一个具体的桌面名称。');
      }
    }
    const s=text.replace(/[\s，、,。！？!?]/g,'').replace(/^(?:灵犀|灵溪|零息|灵西|零犀)/,'');
    if(!s)return null;
    const searchAt=this.searchAt;
    this.searchAt=undefined;
    if(searchAt&&this.now()-searchAt<30000&&!unsafe.test(text)&&!localTopic.test(s)&&
        /(?:有哪些|推荐|比较火|搜索|查一下)/.test(s)&&!/别|不想|取消|算了|不用|不要|打开|启动|改成|写入/.test(s)&&
        /^[\p{L}\p{N}，、。？！,.!? ]{2,90}$/u.test(text))return this.enqueue({kind:'search',value:text});
    const pending=this.proposed;
    this.proposed=undefined;
    if(pending&&this.now()-pending.at<30000&&contextReply.test(s))return this.enqueue(pending.intent);
    if(/^(?:那你|请你|那|你)?(?:执行|操作|试试|演示)(?:一下|给我看一下|给我看看|看看)?$/.test(s))return reply('这句没有指定操作对象。请告诉我要打开什么。');
    if(/^(?:执行口令|查原话|查一下原话|查询原话)/.test(s))return null;
    if(localTopic.test(s)||/原话|取消任务|停止任务|切换项目|审批|开发任务|主脑|带队/.test(s))return null;
    if(/我不想(?:做|写|开发)|只想看看别人做的/.test(s))return reply('没有创建开发任务。想看哪个网站？');
    if(development.test(s)||(/短剧|微剧|剧名|抖音/.test(s)&&!/输入|点击|搜索框|网址|\.com|\.cn/.test(s)))return null;
    if(/你打不开|怎么没打开|打开了吗|打开了没|为什么没|能不能打开了|刚才.*(?:成功|失败)|到底打开|执行了吗|真的打开/.test(s)){
      if(this.count)return reply('还没有收到电脑的执行结果。');
      const asking=s.match(/打不开(.+?)(?:吗|呢|么)?$/)?.[1];
      if(asking&&this.last&&normalize(this.last.subject)!==normalize(asking))return reply('没有核对到这个目标最近的打开结果。');
      if(this.last&&this.now()-this.last.at<90000)return reply('上一次电脑操作的记录是，'+this.last.message,this.last.ok);
      return reply('没有近期可核对的执行记录，不能判断是否打开。');
    }
    if(!operation.test(s)&&!/^(?:你|帮我|给我|请|再|在|往|向)*(?:搜|访问|打字|上翻|下翻|按下回车|回车|点一下|切回刚才的窗口|控制我的电脑)/.test(s))return null;
    if(voice && !unsafe.test(text)){
      if(spokenApp(text))return null;
      // A veto followed by a separate question still deserves a semantic check.
      // No command is inferred from either clause here.
      const clauses=text.split(/[，,。！？!?；;]/).filter(x=>x.trim());
      if(clauses.length>1 && withhold.test(clauses[0]) && !operation.test(clauses.slice(1).join('')))return null;
      if(!withhold.test(s) && /[?？]$/.test(raw.trim()) && !/控制电脑|操作电脑|操作浏览器/.test(s))return null;
    }
    if(text.length>600||/别打开|别启动|不要再|别输入|别点|别搜|别操作|别访问|别执行|别帮我|不许|不要|不用|不想|先别|取消|不需要|别再|禁止|例如|举例|比如|假如|如果|我说过|刚才说|你说的|为什么|怎么才能|怎样|如何|能不能不|别执行|不打开/.test(s))
      return reply('未执行电脑操作。');
    if(/(?:能不能|可以吗|可不可以|你能|你会|支持|会不会|行不行|有没有办法|可以操作|能否|是否).{0,36}(?:浏览器|操作.{0,5}电脑|控制.{0,5}电脑)|操作(?:一下)?(?:我的)?电脑$/.test(s)){
      if(/打开(?:我的)?浏览器/.test(s))this.proposed={at:this.now(),intent:{kind:'open',value:''}};
      return reply(askBrowser,true);
    }
    if(/吗$|能不能|是否|能否|可以不|怎么|为什么|意思是|假设/.test(s)||/[?？]\s*$/.test(raw))return reply(askBrowser,true);
    if(unsafe.test(text))return reply('没有执行这项操作。涉及敏感信息、系统设置或交易时请手动处理。');
    const clean=text.replace(/^(?:(?:灵犀|灵溪|零息|灵西|零犀|呃|嗯|那|现在|我要你|我要|我想让你|我想|我希望你|麻烦|请|你|帮我|给我|替我|能|去|来|直接|先|再|一下)[，,\s]*)+/,'');
    const cmd=clean.replace(/[，,]/g,'').trim();
    const value=(str:string)=>str.replace(/^(?:一下|：|:|[“「『"]|\s)+/,'').replace(/[”」』"]$/,'').trim();
    const resize=/^(?:把)?(?:这个|当前)?窗口(?:大小)?(?:调整为|调成|设为|改成|调整到)(\d{3,4})[xX×乘](\d{3,4})$/.exec(cmd.replace(/\s/g,''));
    if(resize)return this.enqueue({kind:'resize',value:resize[1]+'x'+resize[2]});
    const type=/^(?:(?:在|到|往|给)?(?:我的)?(浏览器|网页|搜索框|输入框|记事本|窗口)(?:里面|里|中|上面|上|内)?(?:再|帮我|给我)?)?(?:输入|键入|打字|写入)(.+)$/i.exec(clean.replace(/[，,]\s*(?=再?输入)/g,''));
    if(type){
      const data=value(type[2]);
      if(!data||data.length>280||/[\r\n\u0000-\u001f]/.test(data))return reply('输入内容不明确，未操作。');
      return this.enqueue({kind:'type',value:data,app:type[1]==='记事本'?type[1]:undefined,browser:!!type[1]&&/浏览器|网页|搜索框/.test(type[1])});
    }
    if(/^(?:回车|按下?回车键?|敲回车|点搜索|点击搜索|提交搜索|搜索一下|搜索)$/.test(cmd))
      return this.enqueue({kind:'submit',value:''});
    if(/^(切回刚才的窗口|激活窗口|显示刚才的窗口)$/.test(cmd))return this.enqueue({kind:'focus',value:''});
    const scroll=/^(?:页面|网页|浏览器)?(?:往|向)?([上下])(?:滚动|滚|翻|滑)(?:一下|一页)?$/.exec(cmd);
    if(scroll)return this.enqueue({kind:'scroll',value:scroll[1]});
    const click=/^(?:点击|点一下|双击)(?:网页上|页面上)?(.{1,60})$/.exec(cmd);
    if(click)return this.enqueue({kind:'click',value:value(click[1])});
    const search=/^(?:(?:打开|在|用|去)?(?:浏览器|百度|网页|网上|上网)(?:上面|上|里|中)?[，,\s]*)?(?:再)?(?:搜索|搜一下|搜一搜|查一下|搜|百度一下)(?:一下)?(.+)$/i.exec(clean);
    if(search){
      const q=value(search[1]);
      if(!q||q==='现在'||q==='一下'){this.searchAt=this.now();return reply('要搜什么？请说公开关键词。')}
      return q.length>120||/[\\\/]|[a-z]:/i.test(q)?reply('请说要搜索的公开关键词。'):this.enqueue({kind:'search',value:q});
    }
    const open=/^(?:(?:在|用)(?:我的)?浏览器(?:里面|里|上面|上|中)?)?(?:打开|访问|启动|进入|调出)(?:一下)?(?:我的|一个|这个|个)?(.+?)\s*(?:吧|呀|啊|好吗)?$/i.exec(cmd);
    if(open){
      const target=value(open[1].replace(/^(?:我的)?浏览器(?:再)?(?:打开|访问|进入)/,'').replace(/[。.]$/,''));
      if(/^(?:网站|官网|主页)$/.test(target))return reply('请说网站名称或完整网址。');
      if(browserName.test(target))return this.enqueue({kind:'open',value:''});
      if(/然后|并且|同时|再打开|并打开|执行|运行命令|随后|完成后|上次|刚才的|那个/.test(target))return reply('操作对象不明确，未打开。');
      return this.enqueue({kind:'open',value:target.replace(/(?:的官网|官网|主页|网站)$/,''),browser:cmd.includes('浏览器')||/(?:官网|网站|主页)$/.test(target)});
    }
    if(voice&&request.test(s)&&explicit.test(s)&&!withhold.test(s))return null;
    return Object.assign(reply('这句话还没对应到可以核对的电脑操作，没有执行。'), { unmatched: true as const });
  }
}
