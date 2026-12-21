import { DragTracker } from './selection-drag';
import { DesktopBridge } from './bridge';
import { DesktopActions } from './actions';
import { SelectionFileActions, type SelectionFileHost } from './selection-actions';
import { disposeSelectionProbe, findSelectionAnchors, grabActiveSelection, readWindowTextForVerify, warmSelectionProbe } from './selection-grabber';
import { disposeDialogReader, readActiveErrorDialog, warmDialogProbe } from './window-reader';
import { disposeWindowOcrProbe, readActiveWindowOcr, warmWindowOcrProbe } from './window-ocr';
import { writeWeChatDraft } from './wechat-draft';
import { findWin32EditSelectionAnchor, focusExternalForRead, getForegroundWindowRef, isShellSurface, listCandidateWindows, readWin32EditSelectedText } from './secretary-actions';
import { parseFastWebIntent, WebFastBridge } from './web-fast';

export { isShellSurface };

type Host = Pick<SelectionFileHost,'openPath'|'trashItem'|'writeClipboardText'> & {
  readClipboardText?:()=>string;
  desktopRoot:()=>string;
  webDiagPath?:string;
  feedback:(message:string,ok?:boolean)=>void;
  selection:(value:Awaited<ReturnType<typeof grabActiveSelection>>,source:'query'|'action')=>void;
  dialog:(value:Awaited<ReturnType<typeof readActiveErrorDialog>>)=>void;
  window:(value:Awaited<ReturnType<typeof readActiveWindowOcr>>)=>void;
};

const BROWSER_PROCS = new Set(['chrome','msedge','firefox','brave']);

// The composition root is the only production owner of Windows adapters.
export function createLocalBridge(host:Host) {
  const tracker=new DragTracker();
  let lastExternalProc='';
  let lastExternalHwnd=0;
  const sampleProc=()=>{
    const fg=getForegroundWindowRef();
    if(fg && fg.pid!==process.pid && fg.procName && !isShellSurface(fg)){lastExternalProc=fg.procName;lastExternalHwnd=fg.window_id;}
  };
  sampleProc();
  const procTimer=setInterval(sampleProc,300);
  procTimer.unref?.();
  const webFast=new WebFastBridge({
    diagPath:host.webDiagPath,
    writeClipboard:host.writeClipboardText,
    onNotice:(msg)=>host.feedback(msg,true),
  });
  webFast.start();
  const controls=new DesktopActions(host.feedback,undefined,undefined,Date.now,host.desktopRoot,webFast,()=>lastExternalHwnd,{
    listCandidates:()=>listCandidateWindows(process.pid),
    findAnchors:(c)=>findSelectionAnchors(c),
    readWindowText:(hwnd,pid)=>readWindowTextForVerify(hwnd,pid),
  });
  const enabled=process.env.LINGXI_DISABLE_SELECTION_CAPTURE!=='1';
  async function capture(source:'action'|'query',signal?:AbortSignal,allowClipboardFallback=true,allowDocumentHighlight=false) {
    if (source === 'query' && allowDocumentHighlight) {
      const t0 = Date.now();
      const picked = findWin32EditSelectionAnchor(listCandidateWindows(process.pid), lastExternalHwnd);
      if (picked) {
        const slice = readWin32EditSelectedText(picked.editHwnd, 8000, picked.sel);
        if (slice) {
          const val = {
            type: 'text' as const, reason: 'ok' as const, source: 'uia' as const,
            content: slice.text, truncated: slice.truncated,
            windowTitle: picked.cand.title, processName: picked.cand.procName,
            latencyMs: Date.now() - t0,
          };
          host.selection(val, source);
          return val;
        }
      }
    }
    const drag=source==='query' && allowDocumentHighlight ? tracker.read() : undefined;
    const runGrab = () => grabActiveSelection({
      signal,
      allowClipboardFallback,
      allowDocumentHighlight,
      drag,
      readClipboardText: source === 'query' ? host.readClipboardText : undefined,
    });
    let result=await runGrab();
    if (source === 'query' && result.type === 'none' && result.reason === 'self_window' && lastExternalHwnd > 0) {
      if (await focusExternalForRead(lastExternalHwnd)) {
        result = await runGrab();
      }
    }
    const value=drag && tracker.read()!==drag && result.type==='text' && result.source==='highlight'
      ? {type:'none' as const,reason:'selection_changed' as const,windowTitle:'',processName:'',latencyMs:result.latencyMs} : result;
    host.selection(value,source);
    return value;
  }
  const files=new SelectionFileActions({
    openPath:host.openPath, trashItem:host.trashItem, writeClipboardText:host.writeClipboardText,
    grabSelection:enabled?signal=>capture('action',signal):undefined,
  });
  const bridge=new DesktopBridge({
    controls,files,
    writeDraft:enabled?writeWeChatDraft:undefined,
    fastWeb:(text:string)=>{
      sampleProc();
      const isBrowserActive=BROWSER_PROCS.has(lastExternalProc);
      const fgKnownNonBrowser=!!lastExternalProc && !isBrowserActive;
      const intent=parseFastWebIntent(text,{
        isBrowserActive,
        hasRecentWeb:!fgKnownNonBrowser && controls.hasRecentWebContext(),
        extConnected:webFast.connected,
      });
      if(!intent)return null;
      return webFast.execute(intent,text);
    },
    webContext:()=>webFast.formatSnapshotContext(),
    endSelection:()=>tracker.stop(),
    warmSelection:enabled?()=>{tracker.start();warmSelectionProbe();warmDialogProbe();warmWindowOcrProbe()}:undefined,
    grabSelection:enabled?(signal,options)=>capture('query',signal,options?.allowClipboardFallback,options?.allowDocumentHighlight):undefined,
    onSelectionCaptured:selection=>files.setSelection(selection),
    readErrorDialog:enabled?async signal=>{
      const value=await readActiveErrorDialog({signal});
      host.dialog(value);
      return value;
    }:undefined,
    readWindowOcr:enabled?async (signal,area)=>{
      const value=await readActiveWindowOcr({signal,area});
      host.window(value);
      return value;
    }:undefined,
  });
  return Object.assign(bridge,{
    settled:()=>controls.settled(),
    dispose(){
      clearInterval(procTimer);
      webFast.dispose();
      bridge.reset();
      controls.dispose();
      disposeSelectionProbe();
      disposeDialogReader();
      disposeWindowOcrProbe();
    }
  });
}
