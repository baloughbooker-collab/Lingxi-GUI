import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { createInterface } from 'node:readline';

export type Tool = 'start_session'|'end_session'|'browser_prepare'|'get_browser_state'|'browser_navigate'|
  'browser_type'|'browser_click'|'browser_pointer'|'launch_app'|'list_windows'|'get_window_state'|'type_text'|'click'|'scroll'|'bring_to_front'|'set_window_frame';
export type Params=Record<string,unknown>;
export interface Port {
  call(tool:Tool,args:Params):Promise<any>;
  close():void;
}
export class DriverError extends Error {}
const driverPath=()=>path.join(process.env.LOCALAPPDATA||'','Programs','Cua','cua-driver','bin','cua-driver.exe');

// One private stdio transport. No shell, shared daemon, profile grant or desktop capture.
export class CuaDriver implements Port {
  private child?:ChildProcessWithoutNullStreams;
  private opening?:Promise<void>;
  private serial=0;
  private session='lingxi-'+randomUUID();
  private pending=new Map<number,(result?:any)=>void>();
  constructor(private exe=driverPath()){}
  private detach(child:ChildProcessWithoutNullStreams){
    if(this.child!==child)return;
    this.child=undefined;
    this.opening=undefined;
    for(const finish of [...this.pending.values()])finish();
    child.stdin.end();
  }
  private rpc(method:string,params:Params,timeout=16000){
    const child=this.child;
    if(!child?.stdin.writable)throw new DriverError('电脑操作服务未连接。');
    const id=++this.serial;
    return new Promise<any>((resolve,reject)=>{
      const timer=setTimeout(()=>{
        this.pending.delete(id);
        reject(new DriverError('操作超时，结果未确认，我没有重复操作。'));
        this.detach(child);
      },timeout);
      this.pending.set(id,r=>{
        this.pending.delete(id);
        clearTimeout(timer);
        if(!r||r.error)reject(new DriverError('电脑操作服务没有返回有效回执。'));
        else resolve(r.result);
      });
      child.stdin.write(JSON.stringify({jsonrpc:'2.0',id,method,params})+'\n');
    });
  }
  private async start(){
    if(!path.isAbsolute(this.exe)||!existsSync(this.exe))throw new DriverError('未找到 CUA Driver，无法操作电脑。');
    const env:NodeJS.ProcessEnv={};
    for(const key of ['SystemRoot','WINDIR','LOCALAPPDATA','APPDATA','USERPROFILE','TEMP','TMP','ProgramData','ProgramFiles','ProgramFiles(x86)','PATH','COMSPEC','USERNAME','HOMEDRIVE','HOMEPATH','SystemDrive'])
      if(process.env[key])env[key]=process.env[key];
    const child=this.child=spawn(this.exe,['mcp','--text-only'],{stdio:'pipe',env,windowsHide:true});
    child.stderr.resume();
    for(const stream of [child,child.stdin,child.stdout,child.stderr])stream.on('error',()=>this.detach(child));
    child.once('exit',()=>this.detach(child));
    createInterface({input:child.stdout}).on('line',line=>{
      if(child!==this.child||line.length>8_000_000)return;
      try{const msg=JSON.parse(line);this.pending.get(msg.id)?.(msg)}catch{/* ignore non protocol output */}
    });
    try{
      const hi=await this.rpc('initialize',{protocolVersion:'2025-06-18',capabilities:{},clientInfo:{name:'lingxi',version:'1'}},7000);
      if(!hi?.protocolVersion)throw new DriverError('电脑操作服务版本不兼容。');
      child.stdin.write(JSON.stringify({jsonrpc:'2.0',method:'notifications/initialized',params:{}})+'\n');
      const state=await this.invoke('start_session',{});
      if(!state.active)throw new DriverError('电脑操作会话未启动。');
    }catch(e){this.detach(child);throw e}
  }
  private async invoke(tool:Tool,args:Params){
    const r=await this.rpc('tools/call',{name:tool,arguments:{...args,session:this.session}});
    let output=r?.structuredContent??r?.content?.[0]?.text;
    if(typeof output==='string'){try{output=JSON.parse(output)}catch{output=null}}
    if(r?.isError||!output||output.status==='error'||output.code){
      const code=String(output?.code||'');
      throw new DriverError(code==='background_unavailable'?'background_unavailable':
        /permission|consent|denied/.test(code)?'驱动没有获得这项操作的权限。':
        /stale|not_found|closed|binding|target/.test(code)?'目标窗口或页面已变化，没有确认操作。':'驱动未确认操作结果。');
    }
    return output;
  }
  async call(tool:Tool,args:Params){
    if(!this.opening)this.opening=this.start().catch(e=>{this.opening=undefined;throw e});
    await this.opening;
    return this.invoke(tool,args);
  }
  close(){
    // EOF releases only this driver's lifecycle session, including its isolated browser.
    if(this.child)this.detach(this.child);
  }
}
