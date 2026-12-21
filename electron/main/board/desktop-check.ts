import {app, ipcMain, type BrowserWindow, type IpcMain} from 'electron';
import fs from 'node:fs';
import path from 'node:path';
import net from 'node:net';
import {createInterface} from 'node:readline';
import {setTimeout as delay} from 'node:timers/promises';
import type {TrelloStore} from './trello-store';
import type {TaskRunner} from '../task-runner';

const run = process.env.LINGXI_LAB_ID ?? '';
const dir = path.resolve(path.dirname(process.execPath), '../../runs', run);
const log = (file:string, value:unknown) =>
  fs.appendFileSync(path.join(dir,file+'.jsonl'), JSON.stringify(value)+'\n');

export function isolate() {
  if (!app.isPackaged || !/^[a-f0-9]{32}$/.test(run) || process.env.APPDATA !== dir ||
      process.env.LOCALAPPDATA !== dir || process.env.USERPROFILE !== dir ||
      fs.realpathSync.native(dir).toLowerCase() !== dir.toLowerCase() ||
      !app.commandLine.hasSwitch('user-data-dir') || app.getPath('userData') !== path.join(dir,'profile') ||
      fs.existsSync(path.join(dir,'board.json')) || !process.argv.includes('--board')) process.exit(2);
  app.setPath('appData',dir);
  app.setPath('logs',dir);
  process.on('unhandledRejection',e=>{
    log('failure',{name:e instanceof Error?e.name:'error',frames:e instanceof Error?e.stack?.split('\n').slice(1,5).map(x=>x.match(/\d+:\d+\)?$/)?.[0]):[]});
    app.exit(5);
  });
  return dir;
}

export function auditIpc(ipc:IpcMain, current:()=>BrowserWindow|null):Pick<IpcMain,'handle'> {
  return {handle(channel,fn) {
    ipc.handle(channel,(event,input)=>{
      if(event.sender !== current()?.webContents || event.senderFrame !== event.sender.mainFrame) throw Error('window');
      const result=fn(event,input);
      log('ipc',{channel,action:input?.action,main:process.pid,renderer:event.sender.getOSProcessId(),
        revision:result?.revision,expected:input?.expectedRevision,reason:result?.reason});
      return result;
    });
  }};
}

const roles = ['codex','local-qc'].map(id=>({id,available:true,busy:false}));
const project='desktop-sum', sub='sum';
function workflow(store:TrelloStore,runner:TaskRunner,input:{action:string;id:string;expectedRevision:number;total:number}) {
  const engine=runner.dispatchEngine;
  const current=()=>store.snapshot().cards.find(c=>c.runId==='dispatch:'+sub);
  const card=current();
  if(input.action==='dispatch'){
    if(card)return {ok:false,reason:'duplicate_project'};
    const created=engine.submitProject({id:project,title:'核对批次合计',taskType:'test',availability:roles,
      subtasks:[{id:sub,title:'计算 2、3、5 三笔合计'}]});
    if(!created.ok)return created;
    store.reflectDispatch(created.subtasks[0]!);
  } else {
    if(!card || card.id!==input.id)return {ok:false,reason:'card_not_found'};
    if(!Number.isSafeInteger(input.expectedRevision)||card.revision!==input.expectedRevision)
      return {ok:false,reason:'revision_conflict',currentRevision:card.revision};
    if(card.claimedBy)return {ok:false,reason:'already_claimed'};
    const task=engine.getSubtask(sub)!;
    const artifact=path.join(dir,'delivery-'+(task.verifyRound??0)+'.json');
    if(input.action==='deliver' && Number.isSafeInteger(input.total)){
      const claim=engine.claimSubtaskForExecutor(sub,'codex',{expectedRevision:task.revision});
      if(!claim.ok)return claim;
      fs.writeFileSync(artifact,JSON.stringify({total:input.total}),{flag:'wx'});
      const done=runner.completeSubtask(sub,'codex','提交合计 '+input.total);
      if(!done.ok)return done;
    }else if(input.action==='verify'){
      if(task.subState!=='pending_verify'||task.executorId!=='codex')return {ok:false,reason:'not_pending_verify'};
      const check=engine.pickAndClaimVerifier(sub,roles);
      if(!check.ok)return check;
      if(check.verifierId===task.executorId||check.independentSubSession)throw Error('self_verify');
      const total=JSON.parse(fs.readFileSync(artifact,'utf8')).total;
      const passed=total===[2,3,5].reduce((a,b)=>a+b,0);
      const verdict=runner.submitVerifiedResult(sub,check.verifierId,{passed,summary:passed?'三笔合计 10，复核通过':'合计不符，请重新核算三笔数据'});
      if(!verdict.ok)return verdict;
      if(verdict.outcome==='escalated')store.reflectDispatch(verdict.card);
      log('verdict',{total,passed,outcome:verdict.outcome,executor:task.executorId,verifier:check.verifierId,target:verdict.reworkTarget});
    }else return {ok:false,reason:'invalid_action'};
  }
  const updated=current()!;
  return {ok:true,id:updated.id,revision:updated.revision,state:updated.subState,round:updated.verifyRound,
    executor:updated.executorId,verifier:updated.verifierId,acceptedForReview:!!engine.getAcceptanceCard(project)};
}

export async function connect(win:BrowserWindow,island:BrowserWindow,store:TrelloStore,runner:TaskRunner) {
  auditIpc(ipcMain,()=>win).handle('lingxi:candidate-dispatch',(_,input)=>workflow(store,runner,input));
  const wc=win.webContents;
  if(wc.isLoading())await new Promise<void>(resolve=>wc.once('did-finish-load',()=>resolve()));
  for(let i=0;i<100;i++){
    if(await wc.executeJavaScript(`!!document.querySelector('button[title="任务看板"]')`))break;
    await delay(80);
  }
  await wc.executeJavaScript(`document.querySelector('button[title="任务看板"]')?.click()`);
  await delay(400);
  log('startup',{entry:require('electron').app.getAppPath(),version:app.getVersion(),profile:app.getPath('userData'),
    board:win.isVisible(),island:island.isVisible(),url:wc.getURL(),packaged:app.isPackaged});
  const socket=net.connect('\\\\.\\pipe\\lingxi-lab-'+run);
  socket.on('error',()=>app.quit());
  socket.on('close',()=>app.quit());
  let index=0;
  const methods=new Map(['Brief','Show','Claim','Transition','Unclaim'].map(s=>['board_'+s.toLowerCase(),'window.lingxi.board'+s]));
  for await (const line of createInterface({input:socket})){
    const {id,tool,args}=JSON.parse(line);
    const action=tool.slice(6);
    const method=methods.get(tool)??'window.candidateDispatch';
    const input={id:args.id,columnId:args.columnId,expectedRevision:args.expectedRevision,owner:'codex',action,total:args.total};
    const value=await wc.executeJavaScript(method+'('+JSON.stringify(input)+')');
    const result=value?.card?{ok:value.ok,revision:value.revision,claimedBy:value.card.claimedBy,columnId:value.card.columnId}:value;
    await delay(260);
    const ui=await wc.executeJavaScript(`({page:!!document.querySelector('.studio-kanban'),cards:[...document.querySelectorAll('.tb-card')].map(c=>({id:c.dataset.reviewId,text:c.innerText}))})`);
    const shot=String(++index).padStart(2,'0')+'-'+action+'.png';
    fs.writeFileSync(path.join(dir,shot),(await wc.capturePage()).toPNG());
    log('ui',{shot,visible:win.isVisible()&&!win.isMinimized(),...ui});
    socket.write(JSON.stringify({id,result,run,pid:process.pid,version:app.getVersion()})+'\n');
  }
}

