import { contextBridge, ipcRenderer } from 'electron';
import type {
  BoardSnapshot,
  TrelloAction,
  TrelloSnapshot,
  LingxiConfig,
  LingxiIpcApi,
  LingxiSnapshot,
  RealtimeConnectivityTestInput,
} from '../../src/shared/types';

const api: LingxiIpcApi = {
  getSnapshot: () => ipcRenderer.invoke('lingxi:get-snapshot'),
  onSnapshot: (callback) => {
    const listener = (_event: Electron.IpcRendererEvent, snapshot: LingxiSnapshot) => {
      callback(snapshot);
    };
    ipcRenderer.on('lingxi:snapshot', listener);
    return () => ipcRenderer.removeListener('lingxi:snapshot', listener);
  },
  setInteractiveRects: (rects) => ipcRenderer.send('lingxi:set-interactive-rects', rects),
  setDragging: (dragging) => ipcRenderer.send('lingxi:set-dragging', dragging),
  onCursorHover: (callback) => {
    const listener = (_event: Electron.IpcRendererEvent, inside: boolean) => {
      callback(inside);
    };
    ipcRenderer.on('lingxi:cursor-hover', listener);
    return () => ipcRenderer.removeListener('lingxi:cursor-hover', listener);
  },
  setFocusable: (focusable) => ipcRenderer.send('lingxi:set-focusable', focusable),
  beginWindowDrag: () => ipcRenderer.send('lingxi:window-drag-begin'),
  moveWindow: () => ipcRenderer.send('lingxi:window-drag-move'),
  resizeWindow: (deltaWidth, deltaHeight) =>
    ipcRenderer.send('lingxi:resize-window', deltaWidth, deltaHeight),
  setIslandExpanded: (expanded) => ipcRenderer.invoke('lingxi:set-island-expanded', expanded),
  getConfig: () => ipcRenderer.invoke('lingxi:get-config'),
  saveConfig: (partial: Partial<LingxiConfig>) => ipcRenderer.invoke('lingxi:save-config', partial),
  resetVoiceUsage: () => ipcRenderer.invoke('lingxi:reset-voice-usage'),
  sendTextTest: (text: string) => ipcRenderer.invoke('lingxi:send-text-test', text),
  browseFolder: () => ipcRenderer.invoke('lingxi:browse-folder'),
  manageProjects: (action: 'add' | 'remove' | 'setActive', payload: { id?: string; path?: string }) =>
    ipcRenderer.invoke('lingxi:manage-projects', action, payload),
  checkEnvironment: () => ipcRenderer.invoke('lingxi:check-environment'),
  pickBrainPath: (brain: 'codex' | 'agy') => ipcRenderer.invoke('lingxi:pick-brain-path', brain),
  testQwenConnection: (input?: Partial<RealtimeConnectivityTestInput>) =>
    ipcRenderer.invoke('lingxi:test-qwen-connection', input),
  quitApp: () => ipcRenderer.send('lingxi:quit'),
  sendAudioChunk: (pcm16kBase64) => ipcRenderer.send('lingxi:send-audio-chunk', pcm16kBase64),
  reportEnded:(id,stage)=>ipcRenderer.send('lingxi:report-ended',id,stage),
  onReportAudio: (callback)=>{
    const listen=(_:Electron.IpcRendererEvent,id:number,chunks:string[])=>callback(id,chunks);
    ipcRenderer.on('lingxi:report-audio',listen);
    return ()=>ipcRenderer.removeListener('lingxi:report-audio',listen);
  },
  onAudioDelta: (callback) => {
    const listener = (_event: Electron.IpcRendererEvent, pcm24kBase64: string) => callback(pcm24kBase64);
    ipcRenderer.on('lingxi:audio-delta', listener);
    return () => ipcRenderer.removeListener('lingxi:audio-delta', listener);
  },
  onClearPlayback: (callback) => {
    const listener = (_event: Electron.IpcRendererEvent, reportId?: number) => callback(reportId);
    ipcRenderer.on('lingxi:clear-playback', listener);
    return () => ipcRenderer.removeListener('lingxi:clear-playback', listener);
  },
  onMicControl: (callback) => {
    const listener = (_event: Electron.IpcRendererEvent, active: boolean) => callback(active);
    ipcRenderer.on('lingxi:mic-control', listener);
    return () => ipcRenderer.removeListener('lingxi:mic-control', listener);
  },
  sendWakeAudioChunk: (pcm16kBase64) =>
    ipcRenderer.send('lingxi:wake-audio-chunk', pcm16kBase64),
  startVoiceSession: (options) => ipcRenderer.invoke('lingxi:start-voice-session', options),
  stopVoiceSession: () => ipcRenderer.invoke('lingxi:stop-voice-session'),
  setPttMode: (enabled) => ipcRenderer.invoke('lingxi:set-ptt-mode', enabled),
  setVoiceInputMode: (mode) => ipcRenderer.invoke('lingxi:set-voice-input-mode', mode),
  commitCueDraft: () => ipcRenderer.invoke('lingxi:commit-cue-draft'),
  clearCueDraft: () => ipcRenderer.invoke('lingxi:clear-cue-draft'),
  pttStart: () => ipcRenderer.invoke('lingxi:ptt-start'),
  pttStop: () => ipcRenderer.invoke('lingxi:ptt-stop'),
  respondApproval: (approved: boolean) => ipcRenderer.invoke('lingxi:respond-approval', approved),
  deskAction: action => ipcRenderer.invoke("lingxi:desk", action),
  cancelTask: () => ipcRenderer.invoke('lingxi:cancel-task'),
  openBoard: () => ipcRenderer.send('lingxi:open-board'),
  selectReviewCard: (id: string) => ipcRenderer.send('lingxi:review-card', id),
  openChat: (x?: number, y?: number) => ipcRenderer.send('lingxi:open-chat', x, y),
  beginChatDrag: () => ipcRenderer.send('lingxi:chat-drag-begin'),
  chatDragMove: () => ipcRenderer.send('lingxi:chat-drag-move'),
  endChatDrag: () => ipcRenderer.send('lingxi:chat-drag-end'),
  closeChat: () => ipcRenderer.send('lingxi:close-chat'),
  /** 聊天窗松手时调用：指针落在灵动岛卡片上就吸附回内嵌聊天区。 */
  snapChat: () => ipcRenderer.send('lingxi:snap-chat'),
  getUsage: () => ipcRenderer.invoke('lingxi:usage'),
  getBoard: () => ipcRenderer.invoke('lingxi:get-board'),
  onBoard: (callback) => {
    const listener = (_event: Electron.IpcRendererEvent, board: BoardSnapshot) => {
      callback(board);
    };
    ipcRenderer.on('lingxi:board', listener);
    return () => ipcRenderer.removeListener('lingxi:board', listener);
  },
  getTrello: () => ipcRenderer.invoke('lingxi:get-trello'),
  onBoardPage: (callback) => {
    let valid=true;
    const listener=(_e:unknown,page:'home'|'board')=>callback(page);
    ipcRenderer.on('lingxi:board-page',listener);
    void ipcRenderer.invoke('lingxi:board-page').then(page=>{if(valid)callback(page)});
    return ()=>{valid=false;ipcRenderer.removeListener('lingxi:board-page',listener)};
  },
  onTrello: (callback) => {
    const listener = (_event: Electron.IpcRendererEvent, board: TrelloSnapshot) => {
      callback(board);
    };
    ipcRenderer.on('lingxi:trello', listener);
    return () => ipcRenderer.removeListener('lingxi:trello', listener);
  },
  trelloDispatch: (action: TrelloAction) => ipcRenderer.invoke('lingxi:trello-dispatch', action),
  boardShow: (input) => ipcRenderer.invoke('lingxi:board-show', input),
  boardBrief: () => ipcRenderer.invoke('lingxi:board-brief'),
  boardClaim: (input) => ipcRenderer.invoke('lingxi:board-claim', input),
  boardUnclaim: (input) => ipcRenderer.invoke('lingxi:board-unclaim', input),
  boardTransition: (input) => ipcRenderer.invoke('lingxi:board-transition', input),
  focusDsh: () => ipcRenderer.send('lingxi:focus-dsh'),
  getMorningDigest: () => ipcRenderer.invoke('lingxi:get-morning-digest'),
  speakMorningDigest: () => ipcRenderer.invoke('lingxi:speak-morning-digest'),
  endTemporary: (id:number) => ipcRenderer.invoke('lingxi:end-temporary',id),
  onMemoryChanged: listener => {
    ipcRenderer.on('lingxi:memory-changed',listener);
    return () => ipcRenderer.removeListener('lingxi:memory-changed',listener);
  },
  getMemoryLibrary: () => ipcRenderer.invoke('lingxi:memory-library'),
  getRuntimeHealth: () => ipcRenderer.invoke('lingxi:runtime-health'),
  requestResume: (cardId: string) => ipcRenderer.invoke('lingxi:request-resume', cardId),
  confirmResume: (cardId: string) => ipcRenderer.invoke('lingxi:confirm-resume', cardId),
  dismissResume: () => ipcRenderer.invoke('lingxi:dismiss-resume'),
  dispatchDecision: (input) => ipcRenderer.invoke('lingxi:dispatch-decision', input),
  getUpdaterState: () => ipcRenderer.invoke('updater:get-state'),
  checkForUpdates: () => ipcRenderer.invoke('updater:check'),
  downloadUpdate: () => ipcRenderer.invoke('updater:download'),
  installUpdate: () => ipcRenderer.invoke('updater:install'),
  onUpdaterState: (callback) => {
    const listener = (_event: Electron.IpcRendererEvent, state: import('../../src/shared/types').UpdaterState) => {
      callback(state);
    };
    ipcRenderer.on('updater:state', listener);
    return () => ipcRenderer.removeListener('updater:state', listener);
  },
};

declare const __LINGXI_DESKTOP_CHECK__: boolean;
if (typeof __LINGXI_DESKTOP_CHECK__ !== 'undefined' && __LINGXI_DESKTOP_CHECK__) {
  contextBridge.exposeInMainWorld('candidateDispatch', (input: unknown) => ipcRenderer.invoke('lingxi:candidate-dispatch', input));
}
contextBridge.exposeInMainWorld('lingxi', api);
