import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { createRequire } from 'node:module';
import { build, buildSync } from 'esbuild';

const require = createRequire(import.meta.url);
const root = process.cwd();
process.env.LINGXI_TEST_NO_REAL_INPUT = '1';

const closedApps = [];
let fakeForeground = { pid: 1001, window_id: 2001, procName: 'chrome.exe' };
const mockSec = {
  getForegroundWindowRef: () => fakeForeground,
  closeDesktopApp: async (label) => {
    closedApps.push(label);
    return { ok: true, closed: 1, message: `已关闭 ${label}。` };
  },
  findAndOpenFile: async () => ({ ok: false, message: 'not found' }),
  HIGH_RISK_CLICK_RE: /支付|转账/,
  openInDefaultBrowser: async () => ({ ok: true }),
  replaceSelectionViaPaste: async () => ({ ok: true, message: 'ok' }),
  showHighRiskClickModal: () => {},
  undoLastEditViaCtrlZ: () => ({ ok: true, message: 'ok' }),
};

async function loadTs(relPath, externals = ['ws']) {
  const mod = { exports: {} };
  const code = (await build({
    entryPoints: [path.join(root, relPath)],
    bundle: true,
    platform: 'node',
    format: 'cjs',
    external: externals,
    plugins: relPath.endsWith('actions.ts') ? [{
      name: 'mock-secretary',
      setup(build) {
        build.onResolve({ filter: /^\.\/secretary-actions$/ }, () => ({ path: 'mock-sec', namespace: 'mock' }));
        build.onLoad({ filter: /.*/, namespace: 'mock' }, () => ({
          contents: `module.exports = globalThis.__MOCK_SEC__;`,
          loader: 'js',
        }));
      },
    }] : [],
    write: false,
  })).outputFiles[0].text;
  globalThis.__MOCK_SEC__ = mockSec;
  try {
    new Function('module', 'exports', 'require', code)(mod, mod.exports, require);
  } finally {
    delete globalThis.__MOCK_SEC__;
  }
  return mod.exports;
}

function createBackgroundHarness(initialTabs) {
  const tabs = new Map(initialTabs.map((t) => [t.id, { ...t }]));
  let nextId = Math.max(0, ...initialTabs.map((t) => t.id)) + 1;
  const removed = [];
  const created = [];
  const onCreatedListeners = [];
  const onRemovedListeners = [];
  const onActivatedListeners = [];
  const onUpdatedListeners = [];
  const sentReplies = [];
  let wsInstance = null;

  class FakeWebSocket {
    static OPEN = 1;
    static CONNECTING = 0;
    constructor() {
      this.readyState = 1;
      wsInstance = this;
      queueMicrotask(() => this.onopen?.());
    }
    send(raw) {
      const msg = JSON.parse(raw);
      if (msg.type === 'reply') sentReplies.push(msg);
    }
    close() { this.readyState = 3; }
  }

  const sandbox = {
    console, Date, Math, Array, Set, Map, String, Number, Boolean, RegExp, Object, JSON, Promise,
    performance: { now: () => Date.now() },
    setTimeout, clearTimeout, setInterval: () => 1, clearInterval() {},
    WebSocket: FakeWebSocket,
    fetch: async () => ({ json: async () => ({ token: 'tok-test-1234567890' }) }),
    chrome: {
      runtime: {
        getURL: (p) => `chrome-extension://test/${p}`,
        onMessage: { addListener() {} },
        onStartup: { addListener() {} },
        onInstalled: { addListener() {} },
      },
      alarms: { create() {}, onAlarm: { addListener() {} } },
      windows: {
        update: async () => ({}),
        create: async ({ url }) => {
          const t = { id: nextId++, windowId: 99, url, active: true, status: 'complete' };
          tabs.set(t.id, t);
          created.push(t);
          for (const fn of onCreatedListeners) fn(t);
          return { id: 99, tabs: [t] };
        },
      },
      scripting: { executeScript: async () => {} },
      tabs: {
        onCreated: { addListener: (fn) => onCreatedListeners.push(fn), removeListener: (fn) => { const i = onCreatedListeners.indexOf(fn); if (i >= 0) onCreatedListeners.splice(i, 1); } },
        onRemoved: { addListener: (fn) => onRemovedListeners.push(fn), removeListener: (fn) => { const i = onRemovedListeners.indexOf(fn); if (i >= 0) onRemovedListeners.splice(i, 1); } },
        onActivated: { addListener: (fn) => onActivatedListeners.push(fn), removeListener: (fn) => { const i = onActivatedListeners.indexOf(fn); if (i >= 0) onActivatedListeners.splice(i, 1); } },
        onUpdated: { addListener: (fn) => onUpdatedListeners.push(fn), removeListener: (fn) => { const i = onUpdatedListeners.indexOf(fn); if (i >= 0) onUpdatedListeners.splice(i, 1); } },
        query: async (q) => {
          const arr = Array.from(tabs.values());
          if (q?.active) return arr.filter((t) => t.active);
          return arr;
        },
        get: async (id) => {
          const t = tabs.get(id);
          if (!t) throw new Error('No tab with id ' + id);
          return t;
        },
        create: async ({ windowId = 1, url, active = true }) => {
          if (active) for (const t of tabs.values()) t.active = false;
          const t = { id: nextId++, windowId, url, active, status: 'complete' };
          tabs.set(t.id, t);
          created.push(t);
          for (const fn of onCreatedListeners) fn(t);
          return t;
        },
        update: async (id, patch) => {
          const t = tabs.get(id);
          if (!t) throw new Error('No tab');
          if (patch.active) for (const x of tabs.values()) x.active = false;
          Object.assign(t, patch);
          return t;
        },
        remove: async (id) => {
          if (!tabs.has(id)) throw new Error('No tab');
          tabs.delete(id);
          removed.push(id);
          for (const fn of onRemovedListeners) fn(id, {});
        },
        sendMessage: async () => ({ ok: true, clicked: 'item', message: 'ok' }),
      },
    },
  };

  const src = fs.readFileSync(path.join(root, 'lingxi-web-ext/background.js'), 'utf8');
  vm.runInNewContext(src, sandbox, { filename: 'background.js' });

  let seq = 1;
  async function sendCmd(payload) {
    // wait for ws open
    for (let i = 0; i < 20 && !wsInstance; i++) await new Promise((r) => setTimeout(r, 5));
    const id = seq++;
    const before = sentReplies.length;
    wsInstance.onmessage({ data: JSON.stringify({ type: 'cmd', id, ...payload }) });
    for (let i = 0; i < 40; i++) {
      if (sentReplies.length > before) return sentReplies[sentReplies.length - 1];
      await new Promise((r) => setTimeout(r, 10));
    }
    throw new Error('timeout waiting for reply to ' + JSON.stringify(payload));
  }

  function simulateSwitchTo(tabId) {
    for (const t of tabs.values()) t.active = t.id === tabId;
    for (const fn of onActivatedListeners) fn({ tabId });
  }

  function simulateManualClose(tabId) {
    tabs.delete(tabId);
    for (const fn of onRemovedListeners) fn(tabId, {});
  }

  return { sendCmd, simulateSwitchTo, simulateManualClose, removed, created, tabs };
}

const results = [];
async function check(group, name, fn) {
  try {
    await fn();
    results.push({ group, name, pass: true });
  } catch (e) {
    results.push({ group, name, pass: false, err: String(e?.message || e) });
  }
}

async function main() {
  // 1. background.js multi-tab lastOpenedTabId tracking
  await check('bg:lastOpenedTabId', 'closes tab B opened by Lingxi even after user switches to tab C', async () => {
    const h = createBackgroundHarness([
      { id: 1, windowId: 1, url: 'https://user-a.example/', active: true, status: 'complete' },
      { id: 3, windowId: 1, url: 'https://user-c.example/', active: false, status: 'complete' },
    ]);
    const openRes = await h.sendCmd({ cmd: 'open', url: 'https://lingxi-b.example/' });
    if (!openRes.ok) throw new Error('open failed: ' + JSON.stringify(openRes));
    const tabB = openRes.tabId;
    h.simulateSwitchTo(3);
    const closeRes = await h.sendCmd({ cmd: 'close_tab', target: 'last_opened' });
    if (!closeRes.ok) throw new Error('close_tab failed: ' + JSON.stringify(closeRes));
    if (h.removed.length !== 1 || h.removed[0] !== tabB) {
      throw new Error(`expected to remove tabB=${tabB}, removed=${JSON.stringify(h.removed)}`);
    }
    if (!h.tabs.has(1) || !h.tabs.has(3)) {
      throw new Error('user tabs A and C must remain open');
    }
  });

  await check('bg:lastOpenedTabId', 'falls back to active tab when lastOpenedTabId was already closed manually', async () => {
    const h = createBackgroundHarness([
      { id: 1, windowId: 1, url: 'https://user-a.example/', active: true, status: 'complete' },
      { id: 3, windowId: 1, url: 'https://user-c.example/', active: false, status: 'complete' },
    ]);
    const openRes = await h.sendCmd({ cmd: 'open', url: 'https://lingxi-b.example/' });
    h.simulateManualClose(openRes.tabId);
    h.simulateSwitchTo(3);
    const closeRes = await h.sendCmd({ cmd: 'close_tab' });
    if (!closeRes.ok || h.removed[0] !== 3) {
      throw new Error(`expected fallback remove active tab 3, got ${JSON.stringify(h.removed)}`);
    }
  });

  await check('bg:lastOpenedTabId', 'removes last remaining tab directly without creating a blank tab', async () => {
    const h = createBackgroundHarness([
      { id: 1, windowId: 1, url: 'https://only.example/', active: true, status: 'complete' },
    ]);
    const createdBefore = h.created.length;
    const closeRes = await h.sendCmd({ cmd: 'close_tab' });
    if (!closeRes.ok || h.removed[0] !== 1 || h.tabs.size !== 0) {
      throw new Error(`expected tab 1 removed and 0 tabs left, got removed=${JSON.stringify(h.removed)} size=${h.tabs.size}`);
    }
    if (h.created.length !== createdBefore) {
      throw new Error('must not create a blank tab when closing last tab');
    }
  });

  // 2. web-fast.ts parseFastWebIntent
  const { parseFastWebIntent } = await loadTs('electron/main/desktop/web-fast.ts');
  const brOn = { isBrowserActive: true, extConnected: true };
  const brOff = { isBrowserActive: false, extConnected: true };

  for (const phrase of ['关闭', '关闭窗口', '关闭页面', '关闭刚才打开的页面', '关闭当前打开的页面', '好，关闭窗口', '帮我关掉刚才打开的网页']) {
    await check('web-fast:positive', phrase, () => {
      const got = parseFastWebIntent(phrase, brOn);
      if (!got || got.cmd !== 'close_tab') throw new Error(`expected close_tab, got ${JSON.stringify(got)}`);
    });
  }

  for (const phrase of ['关闭', '关闭窗口', '关闭微信', '关闭记事本']) {
    await check('web-fast:negative', `${phrase} (browserActive=false)`, () => {
      const got = parseFastWebIntent(phrase, brOff);
      if (got && got.cmd === 'close_tab') throw new Error(`must NOT return close_tab, got ${JSON.stringify(got)}`);
    });
  }

  // 3. actions.ts close routing (fully mocked foreground & closeDesktopApp; aligned with user design)
  const { DesktopActions } = await loadTs('electron/main/desktop/actions.ts', ['ws', 'playwright-core']);
  const explicitWebTargets = ['当前打开的页面', '刚才打开的页面', '这个页面', '该网页', '页面', '标签页'];
  for (const target of explicitWebTargets) {
    await check('actions:explicit_web', target, async () => {
      closedApps.length = 0;
      const executed = [];
      const fakeFast = {
        connected: true,
        async execute(intent, raw) { executed.push({ intent, raw }); return { ok: true, message: '已关闭当前标签页。', ms: 1, cmd: intent.cmd }; },
      };
      const acts = new DesktopActions(() => {}, { async call() { return {}; }, close() {} }, async () => [], Date.now, () => '', fakeFast);
      try {
        acts.interpret(`关闭${target}`, { action: 'close', target });
        await acts.settled();
        if (executed.length !== 1 || executed[0].intent.cmd !== 'close_tab') {
          throw new Error(`expected close_tab, got ${JSON.stringify(executed)}`);
        }
        if (closedApps.length !== 0) {
          throw new Error(`must NOT call closeDesktopApp for ${target}, got ${JSON.stringify(closedApps)}`);
        }
      } finally {
        acts.dispose();
      }
    });
  }

  for (const target of ['窗口', '当前窗口']) {
    await check('actions:window_browser_active', target, async () => {
      closedApps.length = 0;
      fakeForeground = { pid: 1001, window_id: 2001, procName: 'chrome.exe' };
      const executed = [];
      const fakeFast = {
        connected: true,
        getSnapshot: () => ({ title: 'News', url: 'https://example.com', selectedText: '', hovered: null, badgesEnabled: false, items: [], at: Date.now() }),
        async execute(intent, raw) { executed.push({ intent, raw }); return { ok: true, message: '已关闭当前标签页。', ms: 1, cmd: intent.cmd }; },
      };
      const acts = new DesktopActions(() => {}, { async call() { return {}; }, close() {} }, async () => [], Date.now, () => '', fakeFast);
      try {
        // Simulate recent browser web action so browser/web context is active
        acts.interpret('打开百度', { action: 'open', target: 'https://www.baidu.com' });
        await acts.settled();
        executed.length = 0;
        acts.interpret(`关闭${target}`, { action: 'close', target });
        await acts.settled();
        if (executed.length !== 1 || executed[0].intent.cmd !== 'close_tab') {
          throw new Error(`expected close_tab in active web context, got ${JSON.stringify(executed)}`);
        }
      } finally {
        acts.dispose();
      }
    });
  }

  for (const target of ['微信', 'notepad.exe', '浏览器', 'chrome', 'chrome.exe']) {
    await check('actions:named_app', target, async () => {
      closedApps.length = 0;
      const executed = [];
      const fakeFast = {
        connected: true,
        async execute(intent, raw) { executed.push({ intent, raw }); return { ok: true, message: 'ok', ms: 1, cmd: intent.cmd }; },
      };
      const acts = new DesktopActions(() => {}, { async call() { return {}; }, close() {} }, async () => [], Date.now, () => '', fakeFast);
      try {
        acts.interpret(`关闭${target}`, { action: 'close', target });
        await acts.settled();
        if (executed.some((e) => e.intent.cmd === 'close_tab')) {
          throw new Error(`must NOT call close_tab for named app ${target}`);
        }
        if (closedApps.length !== 1 || closedApps[0] !== target) {
          throw new Error(`expected closeDesktopApp(${target}), got ${JSON.stringify(closedApps)}`);
        }
      } finally {
        acts.dispose();
      }
    });
  }

  await check('actions:window_non_browser', 'never returns literal "没有找到正在运行的 窗口 窗口。"', async () => {
    closedApps.length = 0;
    fakeForeground = { pid: 2002, window_id: 3002, procName: 'notepad.exe' };
    const msgs = [];
    const fakeFast = {
      connected: true,
      async execute(intent, raw) { return { ok: true, message: 'ok', ms: 1, cmd: intent.cmd }; },
    };
    const acts = new DesktopActions((m) => msgs.push(m), { async call() { return {}; }, close() {} }, async () => [], Date.now, () => '', fakeFast);
    try {
      acts.interpret('关闭窗口', { action: 'close', target: '窗口' });
      await acts.settled();
      if (msgs.some((m) => m.includes('正在运行的 窗口 窗口'))) {
        throw new Error(`returned literal 窗口 error: ${JSON.stringify(msgs)}`);
      }
      if (closedApps.length !== 1 || closedApps[0] !== 'notepad.exe') {
        throw new Error(`expected closeDesktopApp(notepad.exe), got ${JSON.stringify(closedApps)}`);
      }
    } finally {
      acts.dispose();
    }
  });

  const passed = results.filter((r) => r.pass).length;
  const failed = results.filter((r) => !r.pass);
  console.log(`SUMMARY total=${results.length} pass=${passed} fail=${failed.length}`);
  for (const r of results) {
    console.log(`${r.pass ? 'PASS' : 'FAIL'} [${r.group}] ${r.name}${r.err ? ' :: ' + r.err : ''}`);
  }
  if (failed.length > 0) process.exit(1);
}

main();
