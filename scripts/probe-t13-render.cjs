// T-13 实机渲染探针：真实 Electron + 真实 dist/renderer + 真实样式，只把 IPC 换成记录桩。
// 窗口一律 showInactive() 可见打开（隐藏窗口会节流渲染帧，过渡与动效永远测不出来）。
// 产物与日志全在 %TEMP%，跑完自删。
const { app, BrowserWindow, ipcMain, screen } = require('electron');
const path = require('node:path');
const fs = require('node:fs');

const repo = process.env.T13_PROBE_ROOT;
const outDir = process.env.T13_PROBE_OUT;
const htmlPath = path.join(repo, 'dist/renderer/index.html');
const preload = path.join(repo, 'scripts/shot-ui-preload.cjs');
const stores = require(path.join(repo, 'node_modules/.cache/lingxi-shot/stores.cjs'));

const { TrelloStore, KanbanMirror } = stores;
const dataDir = path.join(outDir, 'data');
fs.mkdirSync(dataDir, { recursive: true });
const trello = new TrelloStore({ dir: dataDir });
const mirror = new KanbanMirror();

const calls = [];
const results = [];
function check(name, ok, detail = '') {
  results.push({ name, ok, detail });
  console.log(`${ok ? 'PASS' : 'FAIL'} | ${name}${detail ? ' | ' + detail : ''}`);
}

ipcMain.on('shot:record', (_e, name, args) => calls.push({ name, args }));

let dragSession = null;
ipcMain.on('shot:window-drag-begin', (event) => {
  const win = BrowserWindow.fromWebContents(event.sender);
  if (!win || win.isDestroyed()) return;
  const cursor = screen.getCursorScreenPoint();
  const b = win.getBounds();
  dragSession = { win, cursorX: cursor.x, cursorY: cursor.y, x: b.x, y: b.y, width: b.width, height: b.height };
});
ipcMain.on('shot:window-drag-move', (event) => {
  if (!dragSession || dragSession.win.isDestroyed()) return;
  if (BrowserWindow.fromWebContents(event.sender) !== dragSession.win) return;
  const cursor = screen.getCursorScreenPoint();
  dragSession.win.setBounds({
    x: dragSession.x + (cursor.x - dragSession.cursorX),
    y: dragSession.y + (cursor.y - dragSession.cursorY),
    width: dragSession.width,
    height: dragSession.height,
  });
});
ipcMain.on('shot:resize-window', () => {});

const project = { id: 'lingxi-agi', name: 'lingxi-agi', aliases: ['灵犀'], path: repo, defaultAgent: 'dsh' };
const env = {
  agyAvailable: true,
  dshAvailable: true,
  sherpaAvailable: true,
  kwsModelReady: true,
  dashscopeKeyConfigured: true,
};
const now = Date.now();

let patch = {};
const baseSnapshot = {
  voiceState: 'STANDBY',
  taskState: 'WORKING_SILENT',
  orbState: 'WORKING_SILENT',
  islandExpanded: true,
  activeProject: project,
  activeTask: {
    taskId: 'probe-task-1',
    projectId: project.id,
    projectName: project.name,
    instruction: 'T-13 口令蓄水池',
    status: 'running',
    progressText: '已投递到 DSH 群聊「灵犀AGI开发组」，@灵犀主程',
    stepCount: 3,
    startedAt: now - 18_000,
  },
  pendingApproval: null,
  transcripts: [
    { id: 'p1', role: 'user', text: '把语音改成口令结束模式', timestamp: now - 60_000, final: true },
    { id: 'p2', role: 'assistant', text: '已切到口令结束，说完记得说「完成了」。', timestamp: now - 50_000, final: true },
  ],
  lastError: null,
  memoryStats: { pinned: 6, active: 41, total: 47 },
  chatDetached: false,
  boardOpen: false,
  voiceInputMode: 'cue',
  cueDraft: '把灵犀的灵动岛改成四态然后加上任务计时最后补一个粒子动效',
  cuePending: true,
  env,
};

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
};

ipcMain.handle('shot:get-snapshot', () => ({ ...baseSnapshot, ...patch }));
ipcMain.handle('shot:set-expanded', (_e, value) => {
  patch = { ...patch, islandExpanded: Boolean(value) };
  return { ...baseSnapshot, ...patch };
});
ipcMain.handle('shot:get-config', () => configView);
ipcMain.handle('shot:get-env', () => env);
ipcMain.handle('shot:get-trello', () => trello.snapshot());
ipcMain.handle('shot:trello-dispatch', (_e, action) => trello.dispatch(action));
ipcMain.handle('shot:get-board', () => mirror.refresh());
ipcMain.handle('shot:get-digest', () => null);

const wait = (ms) => new Promise((r) => setTimeout(r, ms));

async function openWindow({ width, height, query, background }) {
  const win = new BrowserWindow({
    width,
    height,
    show: false,
    frame: false,
    backgroundColor: background,
    webPreferences: { preload, contextIsolation: true, nodeIntegration: false, sandbox: false },
  });
  await win.loadFile(htmlPath, { query });
  // 关键：showInactive 可见但不抢焦点，与主窗口一致；隐藏窗口会节流，动画测不出来
  win.showInactive();
  return win;
}

/** 轮询等条件成立，避免读到过渡起始态 */
async function waitFor(win, script, timeout = 4000) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    const ok = await win.webContents.executeJavaScript(script);
    if (ok) return true;
    await wait(80);
  }
  return false;
}

app.commandLine.appendSwitch('force-device-scale-factor', '1');

app.whenReady().then(async () => {
  const island = await openWindow({ width: 640, height: 640, query: {}, background: '#39424f' });
  await wait(1200);

  // ── 1. 三档语音控件 ───────────────────────────────────────
  const seg = await island.webContents.executeJavaScript(`(() => {
    const btns = [...document.querySelectorAll('.voice-seg-btn')];
    return {
      labels: btns.map((b) => b.textContent.trim()),
      active: btns.filter((b) => b.classList.contains('active')).map((b) => b.textContent.trim()),
    };
  })()`);
  check('三档分段控件标签正确', JSON.stringify(seg.labels) === JSON.stringify(['自由说', '按住说', '口令结束']), JSON.stringify(seg.labels));
  check('cue 模式下「口令结束」为激活档', seg.active.length === 1 && seg.active[0] === '口令结束', JSON.stringify(seg.active));

  // ── 2. 蓄水草稿条（灵动岛内） ──────────────────────────────
  const bar = await island.webContents.executeJavaScript(`(() => {
    const el = document.querySelector('.cue-draft-bar');
    if (!el) return null;
    const r = el.getBoundingClientRect();
    const cs = getComputedStyle(el);
    return {
      text: el.querySelector('.cue-draft-text')?.textContent ?? '',
      label: el.querySelector('.cue-draft-label')?.textContent ?? '',
      buttons: [...el.querySelectorAll('.cue-draft-btn')].map((b) => b.textContent.trim()),
      width: Math.round(r.width),
      height: Math.round(r.height),
      borderTop: cs.borderTopWidth + ' ' + cs.borderTopColor,
      background: cs.backgroundColor,
      fontSize: cs.fontSize,
    };
  })()`);
  check('灵动岛内渲染蓄水草稿条', bar !== null, bar ? 'found' : 'missing');
  check('草稿条实时显示 cueDraft', (bar?.text ?? '').includes('灵动岛改成四态'), bar?.text ?? '');
  check('草稿条带「蓄水中」状态标', bar?.label === '蓄水中', bar?.label ?? '');
  check('草稿条带 [提交]/[清空] 两枚按钮', JSON.stringify(bar?.buttons) === JSON.stringify(['提交', '清空']), JSON.stringify(bar?.buttons));
  check('草稿条占满整行（flex 100%）', (bar?.width ?? 0) > 300, `${bar?.width}px`);
  check('草稿条是发丝线分隔而非色块', (bar?.borderTop ?? '').startsWith('1px') && /rgba?\(0,\s*0,\s*0,\s*0\)|transparent/.test(bar?.background ?? ''), `${bar?.borderTop} / ${bar?.background}`);
  check(
    '草稿条字号落到设计系统 caption（12px）',
    Math.abs(parseFloat(bar?.fontSize ?? '99') - 12) < 0.6,
    bar?.fontSize ?? '',
  );

  // ── 3. 点「提交」→ commitCueDraft ─────────────────────────
  calls.length = 0;
  await island.webContents.executeJavaScript(`(() => {
    const b = [...document.querySelectorAll('.cue-draft-btn')].find((x) => x.textContent.trim() === '提交');
    b?.click();
    return Boolean(b);
  })()`);
  await wait(350);
  check('点「提交」触发 commitCueDraft', calls.some((c) => c.name === 'commitCueDraft'), calls.map((c) => c.name).join(',') || 'none');

  calls.length = 0;
  await island.webContents.executeJavaScript(`(() => {
    const b = [...document.querySelectorAll('.cue-draft-btn')].find((x) => x.textContent.trim() === '清空');
    b?.click();
    return Boolean(b);
  })()`);
  await wait(350);
  check('点「清空」触发 clearCueDraft', calls.some((c) => c.name === 'clearCueDraft'), calls.map((c) => c.name).join(',') || 'none');

  // ── 4. 切档 → setVoiceInputMode ───────────────────────────
  calls.length = 0;
  await island.webContents.executeJavaScript(`(() => {
    const b = [...document.querySelectorAll('.voice-seg-btn')].find((x) => x.textContent.trim() === '按住说');
    b?.click();
    return Boolean(b);
  })()`);
  await wait(350);
  check('切到「按住说」触发 setVoiceInputMode(ptt)', calls.some((c) => c.name === 'setVoiceInputMode' && c.args[0] === 'ptt'), JSON.stringify(calls));

  // ── 5. 草稿条在非 cue 模式消失 ────────────────────────────
  patch = { voiceInputMode: 'vad', cueDraft: '', cuePending: false };
  await island.loadFile(htmlPath, { query: {} });
  await wait(1000);
  const noBar = await island.webContents.executeJavaScript(`document.querySelector('.cue-draft-bar') === null`);
  check('自由说模式下不显示蓄水草稿条', noBar === true, String(noBar));

  // ── 6. 拖拽链路（改名 moveWindow 后必须仍然连通） ─────────
  patch = { voiceInputMode: 'vad', cueDraft: '', cuePending: false, islandExpanded: false };
  await island.loadFile(htmlPath, { query: {} });
  await wait(1000);
  calls.length = 0;
  const dragProbe = await island.webContents.executeJavaScript(`(() => {
    const el = document.querySelector('.top-pill-text');
    if (!el) return 'missing';
    const r = el.getBoundingClientRect();
    const fire = (type, dx, dy) => el.dispatchEvent(new PointerEvent(type, {
      bubbles: true, cancelable: true, button: 0, pointerId: 1,
      clientX: r.left + dx, clientY: r.top + dy,
      screenX: Math.round(r.left + dx), screenY: Math.round(r.top + dy),
    }));
    fire('pointerdown', 8, 8);
    fire('pointermove', 60, 70);
    fire('pointerup', 60, 70);
    return 'ok';
  })()`);
  await wait(400);
  const names = calls.map((c) => c.name);
  check('拖拽探针能点到药丸文字', dragProbe === 'ok', dragProbe);
  check('拖拽调用 beginWindowDrag', names.includes('beginWindowDrag'), names.join(',') || 'none');
  check('拖拽调用 moveWindow（T-11 定案名）', names.includes('moveWindow'), names.join(',') || 'none');

  // ── 7. 抖动小于 2px 不拖、且不误触展开 ───────────────────
  calls.length = 0;
  await island.webContents.executeJavaScript(`(() => {
    const el = document.querySelector('.top-pill-text');
    const r = el.getBoundingClientRect();
    const fire = (type, dx, dy) => el.dispatchEvent(new PointerEvent(type, {
      bubbles: true, cancelable: true, button: 0, pointerId: 2,
      clientX: r.left + dx, clientY: r.top + dy,
      screenX: Math.round(r.left + dx), screenY: Math.round(r.top + dy),
    }));
    fire('pointerdown', 8, 8);
    fire('pointermove', 9, 9);
    fire('pointerup', 9, 9);
    return 'ok';
  })()`);
  await wait(350);
  const tiny = calls.map((c) => c.name);
  check('抖动 <2px 不触发 moveWindow', !tiny.includes('moveWindow'), tiny.join(',') || 'none');

  // ── 8. 非左键不触发任何拖拽 ───────────────────────────────
  calls.length = 0;
  await island.webContents.executeJavaScript(`(() => {
    const el = document.querySelector('.top-pill-text');
    const r = el.getBoundingClientRect();
    el.dispatchEvent(new PointerEvent('pointerdown', {
      bubbles: true, cancelable: true, button: 2, pointerId: 3,
      clientX: r.left + 8, clientY: r.top + 8, screenX: Math.round(r.left + 8), screenY: Math.round(r.top + 8),
    }));
    el.dispatchEvent(new PointerEvent('pointermove', {
      bubbles: true, cancelable: true, button: 2, pointerId: 3,
      clientX: r.left + 90, clientY: r.top + 90, screenX: Math.round(r.left + 90), screenY: Math.round(r.top + 90),
    }));
    return 'ok';
  })()`);
  await wait(350);
  const right = calls.map((c) => c.name);
  check('右键不触发拖拽', !right.includes('beginWindowDrag') && !right.includes('moveWindow'), right.join(',') || 'none');

  // ── 9. 聊天窗同样有蓄水草稿条 ─────────────────────────────
  patch = { voiceInputMode: 'cue', cueDraft: '聊天窗里的草稿', cuePending: true };
  const chat = await openWindow({ width: 360, height: 460, query: { view: 'chat' }, background: '#39424f' });
  await wait(1100);
  const chatBar = await chat.webContents.executeJavaScript(`(() => {
    const el = document.querySelector('.cue-draft-bar');
    return el ? el.querySelector('.cue-draft-text')?.textContent ?? '' : null;
  })()`);
  check('聊天窗渲染蓄水草稿条', chatBar !== null && chatBar.includes('聊天窗里的草稿'), String(chatBar));

  // ── 10. 展开态记忆水位 ────────────────────────────────────
  patch = { islandExpanded: true, voiceInputMode: 'cue', cueDraft: '记忆水位探针', cuePending: true };
  await island.loadFile(htmlPath, { query: {} });
  await wait(1100);
  const mem = await island.webContents.executeJavaScript(`(() => {
    const text = document.body.innerText;
    return { has: /记忆/.test(text), snippet: (text.match(/.{0,12}记忆.{0,40}/) ?? [''])[0] };
  })()`);
  check('展开面板出现记忆水位文案', mem.has === true, mem.snippet);

  // ── 11. 粒子扩散：点药丸展开时出现粒子层 ──────────────────
  patch = { islandExpanded: false, voiceInputMode: 'vad', cueDraft: '', cuePending: false };
  await island.loadFile(htmlPath, { query: {} });
  await wait(1000);
  const particle = await island.webContents.executeJavaScript(`(async () => {
    const el = document.querySelector('.top-pill');
    if (!el) return { found: false };
    const r = el.getBoundingClientRect();
    el.dispatchEvent(new PointerEvent('pointerdown', {
      bubbles: true, cancelable: true, button: 0, pointerId: 9,
      clientX: r.left + 30, clientY: r.top + 10,
      screenX: Math.round(r.left + 30), screenY: Math.round(r.top + 10),
    }));
    el.dispatchEvent(new PointerEvent('pointerup', {
      bubbles: true, cancelable: true, button: 0, pointerId: 9,
      clientX: r.left + 30, clientY: r.top + 10,
      screenX: Math.round(r.left + 30), screenY: Math.round(r.top + 10),
    }));
    await new Promise((res) => setTimeout(res, 260));
    const canvas = document.querySelector('canvas.particle-burst');
    if (!canvas) return { found: false };
    // 真验粒子在动：抓两帧像素，确认画布上确实有冷青像素且数量在变
    const ctx = canvas.getContext('2d');
    const grab = () => {
      const d = ctx.getImageData(0, 0, canvas.width, Math.min(canvas.height, 220)).data;
      let lit = 0;
      for (let i = 0; i < d.length; i += 4) if (d[i + 3] > 8) lit += 1;
      return lit;
    };
    const first = grab();
    await new Promise((res) => setTimeout(res, 180));
    const second = grab();
    return { found: true, first, second, animated: first !== second, className: canvas.className };
  })()`);
  check('点击药丸展开时粒子层存在', particle.found === true, JSON.stringify(particle));
  check('粒子画布确实画出了冷青像素', (particle.first ?? 0) > 0, 'lit=' + particle.first);
  check(
    '粒子在动（两帧像素数不同）',
    particle.animated === true,
    'first=' + particle.first + ' second=' + particle.second,
  );

  // ── 12. 护栏：窗口不可聚焦穿透设置未被破坏 ───────────────
  const guards = await island.webContents.executeJavaScript(`(() => ({
    focusable: window.lingxi ? typeof window.lingxi.setFocusable === 'function' : false,
  }))()`);
  check('渲染层 setFocusable 通道仍在', guards.focusable === true, String(guards.focusable));

  island.destroy();
  chat.destroy();
  mirror.dispose();

  const failed = results.filter((r) => !r.ok);
  console.log('');
  console.log(`T13 RENDER PROBE: ${results.length - failed.length}/${results.length} PASS`);
  if (failed.length > 0) {
    console.log(`FAILED: ${failed.map((f) => f.name).join(' | ')}`);
    app.exit(1);
  } else {
    app.exit(0);
  }
});
