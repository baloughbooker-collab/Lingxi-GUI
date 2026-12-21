import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { createRequire } from 'node:module';
import { build, buildSync } from 'esbuild';

const require = createRequire(import.meta.url);
const root = process.cwd();

function loadTs(relPath, externals = ['ws', 'playwright-core'], mockMap = {}) {
  const mod = { exports: {} };
  const code = buildSync({
    entryPoints: [path.join(root, relPath)],
    bundle: true,
    platform: 'node',
    format: 'cjs',
    external: externals,
    write: false,
  }).outputFiles[0].text;
  const customRequire = (id) => {
    if (Object.hasOwn(mockMap, id)) return mockMap[id];
    return require(id);
  };
  new Function('module', 'exports', 'require', code)(mod, mod.exports, customRequire);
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
          const t = { id: nextId++, windowId: 99, url, title: '', active: true, status: 'complete' };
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
          const t = { id: nextId++, windowId, url, title: '', active, status: 'complete' };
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

  function dispose() {
    if (wsInstance) wsInstance.close();
  }

  return { sendCmd, simulateSwitchTo, dispose, removed, created, tabs };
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
  // 1. background.js: list_tabs + close_tab_by_query + close_tab (lastOpenedTabId & last tab)
  await check('bg:list_tabs', 'returns open tabs metadata with lastOpenedTabId', async () => {
    const h = createBackgroundHarness([
      { id: 1, windowId: 1, title: 'GitHub', url: 'https://github.com/', active: false, status: 'complete' },
      { id: 2, windowId: 1, title: '“尊界V800事件”调查结果发布 - 百度', url: 'https://www.baidu.com/s?wd=尊界V800', active: true, status: 'complete' },
    ]);
    try {
      const r = await h.sendCmd({ cmd: 'list_tabs' });
      if (!r.ok || !Array.isArray(r.tabs) || r.tabs.length !== 2) {
        throw new Error(`expected ok + 2 tabs, got ${JSON.stringify(r)}`);
      }
      if (!r.tabs.some((t) => t.title.includes('GitHub')) || !r.tabs.some((t) => t.title.includes('尊界V800'))) {
        throw new Error(`missing expected tab titles: ${JSON.stringify(r.tabs)}`);
      }
    } finally {
      h.dispose();
    }
  });

  await check('bg:close_tab_by_query', 'fuzzy matches "尊界新闻" to 尊界V800 tab and leaves GitHub open', async () => {
    const h = createBackgroundHarness([
      { id: 1, windowId: 1, title: 'GitHub', url: 'https://github.com/', active: true, status: 'complete' },
      { id: 2, windowId: 1, title: '“尊界V800事件”调查结果发布 - 百度', url: 'https://www.baidu.com/s?wd=尊界V800', active: false, status: 'complete' },
    ]);
    try {
      const r = await h.sendCmd({ cmd: 'close_tab_by_query', query: '尊界新闻' });
      if (!r.ok) throw new Error(`expected ok, got ${JSON.stringify(r)}`);
      if (h.removed.length !== 1 || h.removed[0] !== 2) {
        throw new Error(`expected to remove tab 2 (尊界V800), removed=${JSON.stringify(h.removed)}`);
      }
      if (!h.tabs.has(1)) throw new Error('GitHub tab must remain open');
    } finally {
      h.dispose();
    }
  });

  await check('bg:close_tab_by_query', 'unknown query returns ok:false listing open tabs', async () => {
    const h = createBackgroundHarness([
      { id: 1, windowId: 1, title: 'GitHub', url: 'https://github.com/', active: true, status: 'complete' },
      { id: 2, windowId: 1, title: '“尊界V800事件”调查结果发布 - 百度', url: 'https://www.baidu.com/s?wd=尊界V800', active: false, status: 'complete' },
    ]);
    try {
      const r = await h.sendCmd({ cmd: 'close_tab_by_query', query: '量子计算机教程' });
      if (r.ok) throw new Error(`expected ok:false for unknown query, got ${JSON.stringify(r)}`);
      if (!String(r.message || '').includes('GitHub') || !String(r.message || '').includes('尊界')) {
        throw new Error(`expected open tab list in message, got ${JSON.stringify(r.message)}`);
      }
      if (h.removed.length !== 0) throw new Error('must not remove any tab on miss');
    } finally {
      h.dispose();
    }
  });

  await check('bg:close_tab', 'closes lastOpenedTabId even after user switches tab', async () => {
    const h = createBackgroundHarness([
      { id: 1, windowId: 1, title: 'User A', url: 'https://a.example/', active: true, status: 'complete' },
      { id: 3, windowId: 1, title: 'User C', url: 'https://c.example/', active: false, status: 'complete' },
    ]);
    try {
      const opened = await h.sendCmd({ cmd: 'open', url: 'https://lingxi-b.example/' });
      h.simulateSwitchTo(3);
      const r = await h.sendCmd({ cmd: 'close_tab', target: 'last_opened' });
      if (!r.ok || h.removed[0] !== opened.tabId) {
        throw new Error(`expected remove tabB=${opened.tabId}, got ${JSON.stringify(h.removed)}`);
      }
    } finally {
      h.dispose();
    }
  });

  await check('bg:close_tab', 'removes last remaining tab directly with no blank tab', async () => {
    const h = createBackgroundHarness([
      { id: 1, windowId: 1, title: 'Only', url: 'https://only.example/', active: true, status: 'complete' },
    ]);
    try {
      const before = h.created.length;
      const r = await h.sendCmd({ cmd: 'close_tab' });
      if (!r.ok || h.removed[0] !== 1 || h.tabs.size !== 0 || h.created.length !== before) {
        throw new Error(`unexpected result: ${JSON.stringify({ r, removed: h.removed, size: h.tabs.size })}`);
      }
    } finally {
      h.dispose();
    }
  });

  // 2. web-fast.ts natural close phrasing & ActiveContext
  const { parseFastWebIntent } = loadTs('electron/main/desktop/web-fast.ts');
  const webCtx = { isBrowserActive: false, hasRecentWeb: true, extConnected: true };
  const deskCtx = { isBrowserActive: false, hasRecentWeb: false, extConnected: true };

  for (const [phrase, expectCmd] of [
    ['关闭', 'close_tab'],
    ['关闭当前界面', 'close_tab'],
    ['关闭界面', 'close_tab'],
    ['关闭窗口', 'close_tab'],
    ['关闭刚才打开的页面', 'close_tab'],
    ['关闭尊界新闻', 'close_tab_by_query'],
  ]) {
    await check('web-fast:web_context', phrase, () => {
      const got = parseFastWebIntent(phrase, webCtx);
      if (!got || got.cmd !== expectCmd) {
        throw new Error(`expected ${expectCmd}, got ${JSON.stringify(got)}`);
      }
    });
  }

  for (const phrase of ['关闭微信', '关闭记事本', '关闭']) {
    await check('web-fast:non_browser', phrase, () => {
      const got = parseFastWebIntent(phrase, deskCtx);
      if (got && (got.cmd === 'close_tab' || got.cmd === 'close_tab_by_query')) {
        throw new Error(`must NOT route to close_tab*, got ${JSON.stringify(got)}`);
      }
    });
  }

  // 3. actions.ts typed close routing with mocked foreground procName & closeDesktopApp
  const closedApps = [];
  let fakeForeground = { pid: 999, window_id: 123, procName: 'WeChat.exe' };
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

  // Use esbuild plugin to stub secretary-actions inside actions.ts
  async function loadActionsWithMocks() {
    const mod = { exports: {} };
    const code = (await build({
      entryPoints: [path.join(root, 'electron/main/desktop/actions.ts')],
      bundle: true,
      platform: 'node',
      format: 'cjs',
      external: ['ws', 'playwright-core'],
      plugins: [{
        name: 'mock-secretary',
        setup(build) {
          build.onResolve({ filter: /^\.\/secretary-actions$/ }, () => ({ path: 'mock-sec', namespace: 'mock' }));
          build.onLoad({ filter: /.*/, namespace: 'mock' }, () => ({
            contents: `module.exports = globalThis.__MOCK_SEC__;`,
            loader: 'js',
          }));
        },
      }],
      write: false,
    })).outputFiles[0].text;
    globalThis.__MOCK_SEC__ = mockSec;
    new Function('module', 'exports', 'require', code)(mod, mod.exports, require);
    delete globalThis.__MOCK_SEC__;
    return mod.exports;
  }

  const { DesktopActions } = await loadActionsWithMocks();

  await check('actions:close', 'close("当前界面") -> close_tab', async () => {
    const executed = [];
    const fakeFast = {
      connected: true,
      async execute(intent, raw) { executed.push({ intent, raw }); return { ok: true, message: '已关闭当前标签页。', ms: 1, cmd: intent.cmd }; },
    };
    const acts = new DesktopActions(() => {}, { async call() { return {}; }, close() {} }, async () => [], Date.now, () => '', fakeFast);
    try {
      acts.interpret('关闭当前界面', { action: 'close', target: '当前界面' });
      await acts.settled();
      if (executed.length !== 1 || executed[0].intent.cmd !== 'close_tab') {
        throw new Error(`expected close_tab, got ${JSON.stringify(executed)}`);
      }
    } finally { acts.dispose(); }
  });

  await check('actions:close', 'close("尊界新闻") when connected -> close_tab_by_query', async () => {
    const executed = [];
    closedApps.length = 0;
    const fakeFast = {
      connected: true,
      async execute(intent, raw) { executed.push({ intent, raw }); return { ok: true, message: '已关闭「“尊界V800事件”调查结果发布」。', ms: 1, cmd: intent.cmd }; },
    };
    const acts = new DesktopActions(() => {}, { async call() { return {}; }, close() {} }, async () => [], Date.now, () => '', fakeFast);
    try {
      acts.interpret('关闭尊界新闻', { action: 'close', target: '尊界新闻' });
      await acts.settled();
      if (executed.length !== 1 || executed[0].intent.cmd !== 'close_tab_by_query') {
        throw new Error(`expected close_tab_by_query, got executed=${JSON.stringify(executed)} closedApps=${JSON.stringify(closedApps)}`);
      }
    } finally { acts.dispose(); }
  });

  await check('actions:close', 'close("微信") -> closeDesktopApp("微信")', async () => {
    const executed = [];
    closedApps.length = 0;
    const fakeFast = {
      connected: true,
      async execute(intent, raw) { executed.push({ intent, raw }); return { ok: true, message: 'ok', ms: 1, cmd: intent.cmd }; },
    };
    const acts = new DesktopActions(() => {}, { async call() { return {}; }, close() {} }, async () => [], Date.now, () => '', fakeFast);
    try {
      acts.interpret('关闭微信', { action: 'close', target: '微信' });
      await acts.settled();
      if (executed.length !== 0 || !closedApps.includes('微信')) {
        throw new Error(`expected closeDesktopApp("微信"), got executed=${JSON.stringify(executed)} closedApps=${JSON.stringify(closedApps)}`);
      }
    } finally { acts.dispose(); }
  });

  await check('actions:close', 'close("窗口") with non-browser foreground WeChat.exe uses fg.procName', async () => {
    const executed = [];
    const msgs = [];
    closedApps.length = 0;
    fakeForeground = { pid: 999, window_id: 123, procName: 'WeChat.exe' };
    const fakeFast = {
      connected: true,
      async execute(intent, raw) { executed.push({ intent, raw }); return { ok: true, message: 'ok', ms: 1, cmd: intent.cmd }; },
    };
    const acts = new DesktopActions((m) => msgs.push(m), { async call() { return {}; }, close() {} }, async () => [], Date.now, () => '', fakeFast);
    try {
      acts.interpret('关闭窗口', { action: 'close', target: '窗口' });
      await acts.settled();
      if (!closedApps.includes('WeChat.exe')) {
        throw new Error(`expected closeDesktopApp("WeChat.exe"), got closedApps=${JSON.stringify(closedApps)} msgs=${JSON.stringify(msgs)}`);
      }
      if (executed.length !== 0) {
        throw new Error(`must NOT call webFast.execute for non-browser foreground, got ${JSON.stringify(executed)}`);
      }
    } finally { acts.dispose(); }
  });

  await check('actions:close', 'close("当前界面") with fresh lastWebAt even after non-browser overlay focus -> close_tab', async () => {
    const executed = [];
    closedApps.length = 0;
    fakeForeground = { pid: 1, window_id: 2, procName: 'electron.exe' };
    const fakeFast = {
      connected: true,
      async execute(intent, raw) { executed.push({ intent, raw }); return { ok: true, message: '已关闭当前标签页。', ms: 1, cmd: intent.cmd }; },
    };
    const acts = new DesktopActions(() => {}, { async call() { return {}; }, close() {} }, async () => [], Date.now, () => '', fakeFast);
    try {
      acts.interpret('打开百度', { action: 'open', target: 'https://www.baidu.com' });
      await acts.settled();
      executed.length = 0;
      acts.interpret('关闭', { action: 'close', target: '窗口' });
      await acts.settled();
      if (executed.length !== 1 || executed[0].intent.cmd !== 'close_tab') {
        throw new Error(`expected close_tab when lastWebAt is fresh, got executed=${JSON.stringify(executed)} closedApps=${JSON.stringify(closedApps)}`);
      }
    } finally { acts.dispose(); }
  });

  const passed = results.filter((r) => r.pass).length;
  const failed = results.filter((r) => !r.pass);
  console.log(`SUMMARY total=${results.length} pass=${passed} fail=${failed.length}`);
  for (const r of results) {
    console.log(`${r.pass ? 'PASS' : 'FAIL'} [${r.group}] ${r.name}${r.err ? ' :: ' + r.err : ''}`);
  }
  process.exit(failed.length > 0 ? 1 : 0);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
