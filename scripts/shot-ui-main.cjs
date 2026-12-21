// 截图台主进程：用真实 TrelloStore / KanbanMirror 喂数据，把灵犀两个窗口的各种状态渲染成 PNG。
// 只读数据目录里的看板文件（截图台用拷贝），不写用户的真实数据目录。
const { app, BrowserWindow, ipcMain, screen } = require('electron')
const path = require('node:path')
const fs = require('node:fs')

const stores = require(process.env.SHOT_STORES)
const dataDir = process.env.SHOT_DATA_DIR
const outDir = process.env.SHOT_OUT_DIR
const htmlPath = process.env.SHOT_HTML
const boardBg = process.env.SHOT_BOARD_BG || '#2b313b'
const preload = path.join(__dirname, 'shot-ui-preload.cjs')

const { TrelloStore, KanbanMirror } = stores
const trello = new TrelloStore({ dir: dataDir })
const mirror = new KanbanMirror()

let patch = {}
const calls = []

ipcMain.on('shot:record', (_event, name, args) => {
  calls.push({ name, args })
})

// 与真实主进程同款：位置以系统光标为准，谁发来的就动谁
let dragSession = null
ipcMain.on('shot:window-drag-begin', (event) => {
  const win = BrowserWindow.fromWebContents(event.sender)
  if (!win || win.isDestroyed()) return
  const cursor = screen.getCursorScreenPoint()
  const b = win.getBounds()
  dragSession = { win, cursorX: cursor.x, cursorY: cursor.y, x: b.x, y: b.y, width: b.width, height: b.height }
})

ipcMain.on('shot:window-drag-move', (event) => {
  if (!dragSession || dragSession.win.isDestroyed()) return
  if (BrowserWindow.fromWebContents(event.sender) !== dragSession.win) return
  const cursor = screen.getCursorScreenPoint()
  dragSession.win.setBounds({
    x: dragSession.x + (cursor.x - dragSession.cursorX),
    y: dragSession.y + (cursor.y - dragSession.cursorY),
    width: dragSession.width,
    height: dragSession.height,
  })
})

ipcMain.on('shot:resize-window', (event, dw, dh) => {
  const win = BrowserWindow.fromWebContents(event.sender)
  if (!win || win.isDestroyed()) return
  const b = win.getBounds()
  win.setBounds({ x: b.x, y: b.y, width: Math.max(260, b.width + dw), height: Math.max(160, b.height + dh) })
})

const project = {
  id: 'lingxi-agi',
  name: 'lingxi-agi',
  aliases: ['灵犀'],
  path: 'C:\\code\\lingxi-agi',
  defaultAgent: 'dsh',
}

const env = {
  agyAvailable: true,
  dshAvailable: true,
  sherpaAvailable: true,
  kwsModelReady: true,
  dashscopeKeyConfigured: true,
}

const now = Date.now()

const baseSnapshot = {
  voiceState: 'STANDBY',
  taskState: 'WORKING_SILENT',
  orbState: 'WORKING_SILENT',
  islandExpanded: false,
  activeProject: project,
  activeTask: {
    taskId: 'shot-task-1',
    projectId: project.id,
    projectName: project.name,
    instruction: '把灵犀看板的卡片样式按 Linear 设计系统重做一遍',
    status: 'running',
    progressText: '已投递到 DSH 群聊「灵犀AGI开发组」，@灵犀主程',
    stepCount: 7,
    startedAt: now - 96_000,
  },
  pendingApproval: null,
  transcripts: [
    { id: 't1', role: 'user', text: '把看板卡片按 Linear 那套重做', timestamp: now - 120_000, final: true },
    { id: 't2', role: 'assistant', text: '已派给灵犀主程，做完会自动播报。', timestamp: now - 110_000, final: true },
    { id: 't3', role: 'bot', text: '领到任务，开始执行', timestamp: now - 96_000, final: true, source: 'lingxi-agi' },
    { id: 't4', role: 'bot', text: '已完成 3/7 步：抽出令牌层、收敛按钮与输入框', timestamp: now - 20_000, final: true, source: 'lingxi-agi' },
  ],
  lastError: null,
  memoryStats: { pinned: 6, active: 41, total: 47 },
  chatDetached: false,
  boardOpen: false,
  env,
}

const configView = {
  dashscopeApiKey: '',
  hasDashscopeApiKey: true,
  dashscopeApiKeyMasked: 'sk-****',
  dashscopeWorkspaceId: '',
  realtimeEndpoint: 'wss://dashscope.aliyuncs.com/api-ws/v1/realtime',
  realtimeModel: 'qwen-omni-turbo-realtime',
  voice: 'Tina',
  wakeWordHotkey: 'Alt+Space',
  silenceTimeoutSec: 20,
  autoLaunch: false,
  autoLaunchApplied: false,
  taskVoiceFeedback: true,
  workspaceRoot: 'C:\\code',
  activeProjectId: project.id,
  projects: [project],
  dsBotGroup: '灵犀AGI开发组',
  dsBotMentions: ['灵犀主程'],
}

function buildDigest() {
  const snap = trello.snapshot()
  const wanted = new Set(['todo', 'doing'])
  const items = []
  for (const column of snap.columns) {
    if (!wanted.has(column.id)) continue
    for (const card of snap.cards.filter((c) => c.columnId === column.id).slice(0, 4)) {
      items.push({
        cardId: card.id,
        title: card.title,
        columnId: column.id,
        columnTitle: column.title,
        projectPath: null,
      })
    }
  }
  if (items.length === 0) return null
  return {
    date: new Date().toISOString().slice(0, 10),
    total: items.length,
    items,
    createdAt: now,
  }
}

ipcMain.handle('shot:get-snapshot', () => ({ ...baseSnapshot, ...patch }))
ipcMain.handle('shot:set-expanded', (_event, value) => {
  patch = { ...patch, islandExpanded: Boolean(value) }
  return { ...baseSnapshot, ...patch }
})
ipcMain.handle('shot:get-config', () => configView)
ipcMain.handle('shot:get-env', () => env)
let reviewCardId
ipcMain.handle('shot:get-trello', () => ({ ...trello.snapshot(), reviewCardId }))
ipcMain.handle('shot:trello-dispatch', (_event, action) => trello.dispatch(action))
ipcMain.handle('shot:get-board', () => reviewCardId ? null : mirror.refresh())
ipcMain.handle('shot:get-digest', () => buildDigest())

const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

async function shoot(win, name, settle = 1400) {
  await wait(settle)
  const image = await win.webContents.capturePage()
  const file = path.join(outDir, `${name}.png`)
  fs.writeFileSync(file, image.toPNG())
  console.log(`[shot] ${file}`)
}

async function clickText(win, text) {
  const ok = await win.webContents.executeJavaScript(`(() => {
    const el = [...document.querySelectorAll('button')].find((b) => b.textContent.includes(${JSON.stringify(text)}));
    if (!el) return false;
    el.click();
    return true;
  })()`)
  if (!ok) console.log(`[shot] 没找到按钮：${text}`)
  return ok
}

async function clickSelector(win, selector, index = 0) {
  const ok = await win.webContents.executeJavaScript(`(() => {
    const el = document.querySelectorAll(${JSON.stringify(selector)})[${index}];
    if (!el) return false;
    el.click();
    return true;
  })()`)
  if (!ok) console.log(`[shot] 没找到元素：${selector}[${index}]`)
  return ok
}

async function measure(win, label) {
  const info = await win.webContents.executeJavaScript(`(() => {
    const card = document.querySelector('.island-card');
    if (!card) return null;
    const rect = card.getBoundingClientRect();
    const last = card.lastElementChild;
    const lastRect = last ? last.getBoundingClientRect() : null;
    return {
      cardTop: Math.round(rect.top),
      cardBottom: Math.round(rect.bottom),
      clientHeight: card.clientHeight,
      scrollHeight: card.scrollHeight,
      lastBottom: lastRect ? Math.round(lastRect.bottom) : null,
      viewport: window.innerHeight,
    };
  })()`)
  console.log(`[shot] ${label} ${JSON.stringify(info)}`)
}

async function openWindow({ width, height, query, background }) {
  const win = new BrowserWindow({
    width,
    height,
    show: true,
    frame: false,
    backgroundColor: background,
    focusable: !reviewCardId,
    webPreferences: { preload, contextIsolation: true, nodeIntegration: false, sandbox: false, backgroundThrottling: false },
  })
  if (reviewCardId) win.showInactive()
  await win.loadFile(htmlPath, { query })
  return win
}

const ISLAND = { width: 640, height: 640, query: {}, background: '#39424f' }

const islandVariants = [
  {
    name: 'island-idle',
    patch: {
      islandExpanded: false,
      orbState: 'STANDBY',
      voiceState: 'STANDBY',
      taskState: 'IDLE',
      activeTask: null,
    },
  },
  { name: 'island-pill', patch: { islandExpanded: false } },
  { name: 'island-expanded', patch: { islandExpanded: true } },
  {
    name: 'island-speaking',
    patch: { islandExpanded: false, orbState: 'LISTENING', voiceState: 'LISTENING' },
  },
  {
    name: 'island-approval',
    patch: {
      islandExpanded: true,
      orbState: 'AWAITING_APPROVAL',
      taskState: 'AWAITING_APPROVAL',
      activeTask: { ...baseSnapshot.activeTask, status: 'awaiting_approval', progressText: '高危操作待确认：会删除分支' },
      pendingApproval: {
        approvalId: 'risk-shot-1',
        taskId: 'shot-task-1',
        riskLevel: 'L3',
        riskReason: '会删除本地分支且不可恢复',
        actionSummary: '删除 feature/old-board 分支',
        createdAt: now - 30_000,
      },
    },
  },
  {
    name: 'island-resume',
    patch: {
      islandExpanded: true,
      resumePreview: {
        cardId: 'shot-card-1',
        title: '实施T-09分层结构化记忆与Git实时锚定',
        instruction: '继续把 T-09 做完',
        projectPath: 'C:\\code\\lingxi-agi',
        blockers: ['head-changed'],
        messages: ['HEAD 已经从 a1b2c3d 变成 d4e5f6a', '工作区有 3 个未提交改动'],
        createdAt: now - 10_000,
      },
    },
  },
  { name: 'island-settings', patch: { islandExpanded: true }, click: '设置' },
  { name: 'island-hover-chip', patch: { islandExpanded: true }, hover: '.float-chip' },
  { name: 'island-hover-orb', patch: { islandExpanded: true }, hover: '.top-pill-mic' },
  { name: 'island-detached', patch: { islandExpanded: true, chatDetached: true } },
  {
    name: 'island-detached-live',
    patch: {
      islandExpanded: true,
      chatDetached: true,
      voiceState: 'LISTENING',
      orbState: 'LISTENING',
    },
  },
  { name: 'island-board-lit', patch: { islandExpanded: true, boardOpen: true } },
  {
    // 流光本身在转，静态截图抓不到就白验：把角度钉死再拍
    name: 'island-flow',
    patch: { islandExpanded: true },
    inject:
      '.liquid-glass::before{animation:none !important;--flow-angle:318deg !important;opacity:1 !important}',
    after: `(() => {
      const read = (sel) => {
        const el = document.querySelector(sel);
        if (!el) return null;
        const cs = getComputedStyle(el, '::before');
        return {
          content: cs.content,
          position: cs.position,
          width: cs.width,
          height: cs.height,
          opacity: cs.opacity,
          angle: cs.getPropertyValue('--flow-angle'),
          maskComposite: cs.maskComposite || cs.webkitMaskComposite,
          background: cs.backgroundImage.slice(0, 90),
        };
      };
      return { card: read('.island-card'), pill: read('.top-pill') };
    })()`,
  },
]

app.commandLine.appendSwitch('force-device-scale-factor', '1')

app.whenReady().then(async () => {
  fs.mkdirSync(outDir, { recursive: true })

  if (process.env.SHOT_REVIEW === '1') {
    for (let n = 1; n <= 12; n++) {
      trello.dispatch({ type: 'add-card', columnId: 'done', title: '样例 ' + n })
    }
    const sample = trello.snapshot().cards.at(-1)
    reviewCardId = sample.id
    trello.dispatch({ type: 'update-card', id: sample.id, patch: { title: '咖啡店首页 · 查看结果', note: '首页已完成，购物车已验证。' } })
    const board = await openWindow({ width: 1040, height: 700, query: { view: 'board' }, background: boardBg })
    for (let attempt = 0; attempt < 40; attempt++) {
      if (await board.webContents.executeJavaScript("!!document.querySelector('[data-review-id]')")) break
      await wait(100)
    }
    await shoot(board, 'board-review', 550)
    const found = await board.webContents.executeJavaScript(`(() => {
      const card = document.querySelector('[data-review-id="' + ${JSON.stringify(reviewCardId)} + '"]');
      if (!card) return false;
      const rect = card.getBoundingClientRect();
      return rect.top >= 0 && rect.bottom <= innerHeight && rect.right <= innerWidth && rect.left >= 0 &&
        card.getAnimations().length > 0 && !document.querySelector('.tb-modal');
    })()`)
    console.log('[shot] review card visible and highlighted:', found)
    board.destroy()
    mirror.dispose()
    app.exit(found ? 0 : 1)
    return
  }

  const island = await openWindow(ISLAND)
  for (const variant of islandVariants) {
    patch = variant.patch
    await island.loadFile(htmlPath, { query: {} })
    if (variant.inject) {
      await wait(400)
      await island.webContents.executeJavaScript(`(() => {
        const style = document.createElement('style');
        style.textContent = ${JSON.stringify(variant.inject)};
        document.head.appendChild(style);
      })()`)
    }
    if (variant.click) {
      await wait(900)
      await clickText(island, variant.click)
    }
    if (variant.hover) {
      await wait(900)
      // :hover 只有真鼠标移动才会生效，所以用 sendInputEvent 把指针挪过去
      const pt = await island.webContents.executeJavaScript(`(() => {
        const el = document.querySelector(${JSON.stringify(variant.hover)});
        if (!el) return null;
        const r = el.getBoundingClientRect();
        return { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) };
      })()`)
      if (pt) {
        island.webContents.sendInputEvent({ type: 'mouseMove', x: pt.x, y: pt.y })
        await wait(400)
      } else {
        console.log(`[shot] 没找到悬停目标：${variant.hover}`)
      }
    }
    await shoot(island, variant.name)
    await measure(island, variant.name)
    if (variant.after) {
      const out = await island.webContents.executeJavaScript(variant.after)
      console.log(`[shot] probe ${variant.name} ${JSON.stringify(out)}`)
    }
  }

  // ---- 交互验证：点球只开麦，点药丸其余区域才展开，聊天区按住拖出即分离 ----
  patch = { islandExpanded: true, voiceState: 'STANDBY', orbState: 'STANDBY' }
  await island.loadFile(htmlPath, { query: {} })
  await wait(900)
  const fireJs = (selector, moves) => `(() => {
    const el = document.querySelector(${JSON.stringify(selector)});
    if (!el) return 'missing';
    const r = el.getBoundingClientRect();
    const fire = (type, dx, dy) => el.dispatchEvent(new PointerEvent(type, {
      bubbles: true, cancelable: true, button: 0, pointerId: 1,
      clientX: r.left + dx, clientY: r.top + dy,
      screenX: Math.round(r.left + dx), screenY: Math.round(r.top + dy),
    }));
    ${moves}
    return 'ok';
  })()`

  calls.length = 0
  await island.webContents.executeJavaScript(
    fireJs('.top-pill-mic', "fire('pointerdown', 8, 8); fire('pointerup', 8, 8);"),
  )
  await wait(400)
  const afterMic = calls.map((c) => c.name).join(',')

  calls.length = 0
  await island.webContents.executeJavaScript(
    fireJs('.top-pill-text', "fire('pointerdown', 8, 8); fire('pointerup', 8, 8);"),
  )
  await wait(400)
  const afterPill = calls.map((c) => c.name).join(',')

  calls.length = 0
  // 上一步点药丸把面板收起来了：重新展开再测拖出
  patch = { islandExpanded: true, voiceState: 'STANDBY', orbState: 'STANDBY' }
  await island.loadFile(htmlPath, { query: {} })
  await wait(900)
  const dragProbe = await island.webContents.executeJavaScript(
    fireJs('.transcript-main', "fire('pointerdown', 40, 40); fire('pointermove', 60, 70); fire('pointerup', 60, 70);"),
  )
  await wait(400)
  const afterDrag = JSON.stringify(calls)
  console.log(`[shot] 拖聊天区探针 ${dragProbe}`)

  calls.length = 0
  await island.webContents.executeJavaScript(
    fireJs('.transcript-main', "fire('pointerdown', 40, 40); fire('pointermove', 44, 43); fire('pointerup', 44, 43);"),
  )
  await wait(400)
  const afterTinyDrag = calls.map((c) => c.name).join(',')

  console.log(
    `[shot] 交互 点球 => [${afterMic}] | 点药丸文字 => [${afterPill}] | 拖聊天区(>8px) => ${afterDrag} | 抖动(<8px) => [${afterTinyDrag}]`,
  )

  patch = {}
  const board = await openWindow({ width: 1120, height: 720, query: { view: 'board' }, background: boardBg })
  await shoot(board, 'board')

  await clickText(board, 'DSH 分析')
  await shoot(board, 'board-analytics', 900)

  await clickText(board, '收起分析')
  await clickSelector(board, '.tb-card', 0)
  await shoot(board, 'board-card-modal', 900)

  patch = {}
  const chat = await openWindow({ width: 360, height: 420, query: { view: 'chat' }, background: '#39424f' })
  await shoot(chat, 'chat-window')

  // ---- 聊天悬浮窗真实拖动：从标题栏按住拖，窗口坐标必须跟着变 ----
  const fireIn = (win, selector, moves) =>
    win.webContents.executeJavaScript(`(() => {
      const el = document.querySelector(${JSON.stringify(selector)});
      if (!el) return 'missing';
      const r = el.getBoundingClientRect();
      const fire = (type, dx, dy) => el.dispatchEvent(new PointerEvent(type, {
        bubbles: true, cancelable: true, button: 0, pointerId: 1,
        clientX: r.left + dx, clientY: r.top + dy,
        screenX: Math.round(r.left + dx), screenY: Math.round(r.top + dy),
      }));
      ${moves}
      return 'ok';
    })()`)

  const before = chat.getBounds()
  calls.length = 0
  await fireIn(chat, '.chat-window-bar', "fire('pointerdown', 120, 200); fire('pointermove', 170, 240); fire('pointermove', 220, 290); fire('pointerup', 220, 290);")
  await wait(400)
  // 合成事件不会移动系统光标，所以这里只验调用链；真实位移由 chat-drag-probe 用系统鼠标验
  console.log(
    `[shot] 聊天窗拖动调用链=[${calls.map((c) => c.name).join(',')}]（合成事件不带动系统光标，位移见 probe）`,
  )

  const beforeResize = chat.getBounds()
  await fireIn(chat, '.chat-window-grip', "fire('pointerdown', 4, 4); fire('pointermove', 60, 40); fire('pointerup', 60, 40);")
  await wait(400)
  const afterResize = chat.getBounds()
  console.log(
    `[shot] 聊天窗缩放 ${beforeResize.width}x${beforeResize.height} -> ${afterResize.width}x${afterResize.height}`,
  )

  calls.length = 0
  await fireIn(chat, '.chat-window-close', "fire('pointerdown', 2, 2); fire('pointerup', 2, 2); fire('click', 2, 2);")
  await wait(300)
  console.log(`[shot] 点收回 => [${calls.map((c) => c.name).join(',')}]`)

  island.destroy()
  board.destroy()
  chat.destroy()

  // 探针：这台机器上系统毛玻璃（acrylic）到底能不能用（放在最后，别影响前面的窗口加载）
  const probe = new BrowserWindow({ width: 200, height: 120, show: false, transparent: true, frame: false })
  const hasMaterial = typeof probe.setBackgroundMaterial === 'function'
  let acrylic = 'n/a'
  if (hasMaterial) {
    try {
      probe.setBackgroundMaterial('acrylic')
      acrylic = 'ok'
    } catch (err) {
      acrylic = `throw: ${String(err).slice(0, 80)}`
    }
  }
  console.log(`[shot] acrylic 支持：${hasMaterial ? '有 API' : '无 API'} / 结果：${acrylic}`)

  mirror.dispose()
  app.exit(0)
})
