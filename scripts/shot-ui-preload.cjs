// 截图台的渲染层替身：只实现 Board / DynamicIsland 真正用到的那部分 window.lingxi，数据由主进程用真实存储提供。
const { contextBridge, ipcRenderer } = require('electron')

const noop = () => () => {}
const snapshot = () => ipcRenderer.invoke('shot:get-snapshot')
/** 把渲染层真实发出的调用记到主进程，交互验证靠它取证 */
const record = (name) => (...args) => {
  ipcRenderer.send('shot:record', name, args)
}

contextBridge.exposeInMainWorld('lingxi', {
  getSnapshot: snapshot,
  onSnapshot: (cb) => {
    const listener = (_event, snap) => cb(snap)
    ipcRenderer.on('shot:snapshot', listener)
    return () => ipcRenderer.removeListener('shot:snapshot', listener)
  },
  setInteractiveRects: () => {},
  setDragging: () => {},
  onCursorHover: noop,
  setFocusable: () => {},
  beginWindowDrag: () => {
    record('beginWindowDrag')()
    ipcRenderer.send('shot:window-drag-begin')
  },
  moveWindow: () => {
    record('moveWindow')()
    ipcRenderer.send('shot:window-drag-move')
  },
  resizeWindow: (dw, dh) => {
    record('resizeWindow')(dw, dh)
    ipcRenderer.send('shot:resize-window', dw, dh)
  },
  setIslandExpanded: (expanded) => {
    record('setIslandExpanded')(expanded)
    return ipcRenderer.invoke('shot:set-expanded', expanded)
  },
  getConfig: () => ipcRenderer.invoke('shot:get-config'),
  saveConfig: () => ipcRenderer.invoke('shot:get-config'),
  browseFolder: async () => null,
  manageProjects: async () => ({ view: await ipcRenderer.invoke('shot:get-config') }),
  checkEnvironment: () => ipcRenderer.invoke('shot:get-env'),
  testQwenConnection: () =>
    Promise.resolve({ ok: true, latencyMs: 118, endpoint: '', model: '', voice: '', message: 'ok' }),
  quitApp: () => {},
  sendAudioChunk: () => {},
  sendWakeAudioChunk: () => {},
  onAudioDelta: noop,
  onClearPlayback: noop,
  onMicControl: noop,
  startVoiceSession: (...args) => {
    record('startVoiceSession')(...args)
    return snapshot()
  },
  stopVoiceSession: (...args) => {
    record('stopVoiceSession')(...args)
    return snapshot()
  },
  setPttMode: snapshot,
  setVoiceInputMode: (...args) => {
    record('setVoiceInputMode')(...args)
    return snapshot()
  },
  commitCueDraft: (...args) => {
    record('commitCueDraft')(...args)
    return snapshot()
  },
  clearCueDraft: (...args) => {
    record('clearCueDraft')(...args)
    return snapshot()
  },
  pttStart: snapshot,
  pttStop: snapshot,
  respondApproval: snapshot,
  cancelTask: snapshot,
  openBoard: () => {},
  openChat: record('openChat'),
  beginChatDrag: record('beginChatDrag'),
  chatDragMove: record('chatDragMove'),
  endChatDrag: record('endChatDrag'),
  closeChat: record('closeChat'),
  snapChat: record('snapChat'),
  getBoard: () => ipcRenderer.invoke('shot:get-board'),
  onBoard: noop,
  getTrello: () => ipcRenderer.invoke('shot:get-trello'),
  onTrello: noop,
  trelloDispatch: (action) => ipcRenderer.invoke('shot:trello-dispatch', action),
  focusDsh: () => {},
  getMorningDigest: () => ipcRenderer.invoke('shot:get-digest'),
  speakMorningDigest: () => Promise.resolve(false),
  requestResume: () => Promise.resolve(null),
  confirmResume: () => Promise.resolve(false),
  dismissResume: () => Promise.resolve(null),
})
