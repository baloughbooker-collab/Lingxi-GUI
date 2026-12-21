import {app,BrowserWindow,ipcMain} from 'electron';
import path from 'node:path';
import fs from 'node:fs';
import {enroll,openOwner} from './owner';
import {makeCue,validCue} from './cue-pattern';

const labels=['voice','voice','wake','wake','stop','stop','longStop','longStop'] as const;
let wizard: BrowserWindow | undefined;

export async function showEnrollment(){
  const resources=app.isPackaged?process.resourcesPath:path.resolve(__dirname,'../../resources');
  if(!process.env.LOCALAPPDATA) throw Error('local profile missing');
  const folder=path.join(process.env.LOCALAPPDATA,'Lingxi','OwnerVoice');
  const exists=()=>['owner.bin','owner.required'].some(f=>fs.existsSync(path.join(folder,f)));
  const win=wizard=new BrowserWindow({width:660,height:610,minWidth:610,minHeight:570,
    autoHideMenuBar:true,backgroundColor:'#f4f8fc',webPreferences:{
      preload:path.join(__dirname,'../preload/enroll.cjs'),contextIsolation:true,
      sandbox:true,nodeIntegration:false,partition:'lingxi-enroll'
    }});
  const wc=win.webContents;
  wc.setWindowOpenHandler(()=>({action:'deny'}));
  wc.on('will-navigate',event=>event.preventDefault());
  wc.session.setPermissionRequestHandler((sender,perm,reply,details)=>{
    reply(sender===wc && perm==='media' && 'mediaTypes' in details && details.mediaTypes?.join(',')==='audio');
  });
  wc.session.setPermissionCheckHandler((sender,perm)=>sender===wc && perm==='media');
  ipcMain.handle('owner:enroll',(event,input:unknown)=>{
    if(event.sender!==wc||event.senderFrame!==wc.mainFrame)throw Error('forbidden');
    if(exists())return '已有声纹或保护标记，未覆盖。请关闭窗口并查看使用说明。';
    if(input===null)return '';
    if(!Array.isArray(input)||input.length!==labels.length) return '请录完所有短句。';
    try{
      const clips=labels.map((label,i)=>{
        const pcm=input[i];
        if(!(pcm instanceof Int16Array)||pcm.length<3200||pcm.length>96000)throw Error('invalid');
        return {label,pcm};
      });
      for(const [i,{label,pcm}] of clips.entries()){
        if((label==='wake'||label==='stop')&&!validCue(makeCue(label,pcm)))
          return '第 '+(i+1)+' 段太短或太长，请只念屏幕上的词，保持环境安静。';
      }
      const modelDir=path.join(resources,'voice');
      enroll(modelDir,folder,clips);
      if(!openOwner(modelDir,folder,()=>{})?.ready)return '已写入但未通过读取检查，请查看使用说明。';
      return 'ok';
    }catch{
      return '无法保存声纹。请检查录音音量、模型文件和本机目录权限，已有声纹不会被覆盖。';
    }finally{
      for(const chunk of input)if(chunk instanceof Int16Array)chunk.fill(0);
    }
  });
  win.on('closed',()=>{wizard=undefined;ipcMain.removeHandler('owner:enroll');app.quit()});
  await win.loadFile(path.join(resources,'guide','enroll.html'));
}
