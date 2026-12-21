import {ipcRenderer} from 'electron';

window.addEventListener('DOMContentLoaded',async()=>{
  const lines=['今天的天气很好。','请帮我打开计算器。','灵犀','灵犀','停','停','停一下','停一下'];
  const clips:Int16Array[]=[];
  let index=0;
  const el=(id:string)=>document.getElementById(id)!;
  const btn=el('record') as HTMLButtonElement;
  const back=el('back') as HTMLButtonElement;
  const note=(text:string)=>{el('note').textContent=text};
  let stream:MediaStream|undefined;
  const stop=()=>{stream?.getTracks().forEach(t=>t.stop());stream=undefined};
  const clear=()=>{stop();clips.forEach(p=>p.fill(0));clips.length=0};
  window.addEventListener('pagehide',clear);
  function render(){
    el('progress').textContent=index===8?'录音完成':'第 '+(index+1)+' 段 / 8';
    el('line').textContent=lines[index]??'保存到本机？';
    (el('bar') as HTMLProgressElement).value=index;
    btn.textContent=index===8?'加密保存声纹':'开始录音';
    back.disabled=!index;btn.disabled=false;
    note(index===8?'只保存加密的特征，不保存原始录音。':'点击开始，看到「正在录音」再读一遍。每段自动结束。');
  }
  const error=await ipcRenderer.invoke('owner:enroll',null);
  if(error){el('progress').textContent='已保护';btn.hidden=back.hidden=true;note(error);el('line').textContent='已有声纹记录';return}
  render();
  back.onclick=()=>{clips.pop()?.fill(0);index--;render()};
  btn.onclick=async()=>{
    btn.disabled=back.disabled=true;
    if(index===8){
      try{
        const result=await ipcRenderer.invoke('owner:enroll',clips);
        if(result!=='ok'){render();note(result);return}
        clear();el('line').textContent='声纹已保存';note('请关闭此窗口，重新打开灵犀。状态显示「本人声纹」即已启用。');
        btn.hidden=back.hidden=true;
      }catch{render();note('保存失败，请检查本机权限。')}
      return;
    }
    let ctx:AudioContext|undefined;
    try{
      note('请允许麦克风访问。');
      stream=await navigator.mediaDevices.getUserMedia({audio:{channelCount:1,noiseSuppression:true},video:false});
      ctx=new AudioContext({sampleRate:16000});await ctx.resume();
      const input=ctx.createMediaStreamSource(stream);
      const processor=ctx.createScriptProcessor(1024,1,1);
      const pcm=new Int16Array(16000*(index<2?4:3));
      let offset=0;
      note('正在录音，请读屏幕上的内容…');btn.textContent='正在录音';
      await new Promise<void>((resolve,reject)=>{
        const timer=setTimeout(()=>reject(Error('timeout')),6500);
        processor.onaudioprocess=e=>{
          const data=e.inputBuffer.getChannelData(0);
          for(let i=0;i<data.length&&offset<pcm.length;i++)pcm[offset++]=Math.max(-32768,Math.min(32767,data[i]*32768));
          if(offset>=pcm.length){clearTimeout(timer);processor.disconnect();resolve()}
        };
        input.connect(processor);processor.connect(ctx!.destination);
      });
      if(!pcm.some(n=>Math.abs(n)>250)){render();note('没有听清声音，请靠近麦克风再试。');return}
      clips.push(pcm);index++;render();
    }catch{render();note('麦克风不可用，请检查 Windows 麦克风隐私设置及输入设备。')}
    finally{stop();void ctx?.close()}
  };
});
