import {utilityProcess} from 'electron';
import path from 'node:path';
import {existsSync} from 'node:fs';
import type {Split} from './focus';

export function localSplit(resourceDir:string,trace:(s:string)=>void){
  const model=path.join(resourceDir,'models','dialogue','convtasnet_16k.onnx');
  if(!existsSync(model))return;
  const script=path.join(__dirname,'separate.cjs');
  let port:ReturnType<typeof utilityProcess.fork>;
  try{port=utilityProcess.fork(script,[model],{serviceName:'Lingxi local audio',stdio:'ignore'})}
  catch{trace('split-offline');return}
  let ready=false,closed=false,serial=0;
  let busy:{id:number;done:(tracks?:Int16Array[])=>void}|undefined;
  let timer=setTimeout(close,12000);
  function close(){
    if(closed)return;
    ready=false;closed=true;clearTimeout(timer);
    const pending=busy;busy=undefined;
    port.kill();pending?.done();trace('split-offline');
  }
  port.on('exit',close);
  port.on('message',msg=>{
    if(closed)return;
    if(msg?.ready&&!ready){clearTimeout(timer);ready=true;trace('split-ready');return}
    if(!busy||msg?.id!==busy.id)return;
    clearTimeout(timer);
    const pending=busy;busy=undefined;pending.done(msg.tracks);
  });
  const split:Split={
    get ready(){return ready},
    submit(x,done){
      if(!ready||busy)return false;
      busy={id:++serial,done};
      timer=setTimeout(close,1100);
      try{port.postMessage({id:serial,x})}catch{close()}
      return true;
    }
  };
  return {split,close};
}

