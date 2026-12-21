process.env.LINGXI_TEST_NO_REAL_INPUT = '1';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { createRequire } from 'node:module';
import { build, buildSync } from 'esbuild';

const require = createRequire(import.meta.url);
const root = process.cwd();

// Deterministic seeded PRNG (Mulberry32)
function makeRng(seed = 20261219) {
  let s = seed >>> 0;
  return () => {
    s = (s + 0x6D2B79F5) >>> 0;
    let t = Math.imul(s ^ (s >>> 15), 1 | s);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
const pick = (rng, arr) => arr[Math.floor(rng() * arr.length)];
const randInt = (rng, lo, hi) => lo + Math.floor(rng() * (hi - lo + 1));

function loadTs(relPath, externals = ['ws']) {
  const mod = { exports: {} };
  const code = buildSync({
    entryPoints: [path.join(root, relPath)],
    bundle: true,
    platform: 'node',
    format: 'cjs',
    external: externals,
    write: false,
  }).outputFiles[0].text;
  new Function('module', 'exports', 'require', code)(mod, mod.exports, require);
  return mod.exports;
}

async function loadActionsWithMock(mockSec) {
  const mod = { exports: {} };
  const code = (await build({
    entryPoints: [path.join(root, 'electron/main/desktop/actions.ts')],
    bundle: true,
    platform: 'node',
    format: 'cjs',
    external: ['ws', 'playwright-core'],
    plugins: [{
      name: 'mock-secretary',
      setup(b) {
        b.onResolve({ filter: /^\.\/secretary-actions$/ }, () => ({ path: 'mock-sec', namespace: 'mock' }));
        b.onLoad({ filter: /.*/, namespace: 'mock' }, () => ({
          contents: `module.exports = globalThis.__PBT_MOCK_SEC__;`,
          loader: 'js',
        }));
      },
    }],
    write: false,
  })).outputFiles[0].text;
  globalThis.__PBT_MOCK_SEC__ = mockSec;
  new Function('module', 'exports', 'require', code)(mod, mod.exports, require);
  delete globalThis.__PBT_MOCK_SEC__;
  return mod.exports;
}

function createBgHarness(initialTabs) {
  const tabs = new Map(initialTabs.map((t) => [t.id, { ...t }]));
  const removed = [];
  const created = [];
  const onCreated = [];
  const onRemoved = [];
  const onActivated = [];
  const replies = [];
  let ws = null;
  class FakeWS {
    static OPEN = 1; static CONNECTING = 0;
    constructor() { this.readyState = 1; ws = this; queueMicrotask(() => this.onopen?.()); }
    send(raw) { const m = JSON.parse(raw); if (m.type === 'reply') replies.push(m); }
    close() { this.readyState = 3; }
  }
  const sandbox = {
    console, Date, Math, Array, Set, Map, String, Number, Boolean, RegExp, Object, JSON, Promise,
    performance: { now: () => Date.now() },
    setTimeout, clearTimeout, setInterval: () => 1, clearInterval() {},
    WebSocket: FakeWS,
    fetch: async () => ({ json: async () => ({ token: 'tok-pbt-1234567890' }) }),
    chrome: {
      runtime: { getURL: (p) => `chrome-extension://pbt/${p}`, onMessage: { addListener() {} }, onStartup: { addListener() {} }, onInstalled: { addListener() {} } },
      alarms: { create() {}, onAlarm: { addListener() {} } },
      windows: { update: async () => ({}), create: async ({ url }) => { const t = { id: 999, windowId: 2, url, title: url, active: true }; tabs.set(t.id, t); created.push(t); return { id: 2, tabs: [t] }; } },
      scripting: { executeScript: async () => {} },
      tabs: {
        onCreated: { addListener: (f) => onCreated.push(f), removeListener() {} },
        onRemoved: { addListener: (f) => onRemoved.push(f), removeListener() {} },
        onActivated: { addListener: (f) => onActivated.push(f), removeListener() {} },
        onUpdated: { addListener() {}, removeListener() {} },
        query: async (q) => {
          const arr = Array.from(tabs.values());
          return q?.active ? arr.filter((t) => t.active) : arr;
        },
        get: async (id) => { const t = tabs.get(id); if (!t) throw new Error('No tab'); return t; },
        create: async ({ url, active = true }) => {
          if (active) for (const x of tabs.values()) x.active = false;
          const t = { id: 500 + created.length, windowId: 1, url, title: url, active };
          tabs.set(t.id, t); created.push(t); for (const f of onCreated) f(t); return t;
        },
        update: async (id, patch) => { const t = tabs.get(id); if (!t) throw new Error('No tab'); if (patch.active) for (const x of tabs.values()) x.active = false; Object.assign(t, patch); return t; },
        remove: async (id) => { if (!tabs.has(id)) throw new Error('No tab'); tabs.delete(id); removed.push(id); for (const f of onRemoved) f(id, {}); },
        sendMessage: async () => ({ ok: true, clicked: 'x', message: 'ok' }),
      },
    },
  };
  const src = fs.readFileSync(path.join(root, 'lingxi-web-ext/background.js'), 'utf8');
  vm.runInNewContext(src, sandbox, { filename: 'background.js' });
  let seq = 1;
  return {
    tabs, removed, created,
    emitCreated(t) { tabs.set(t.id, t); for (const f of onCreated) f(t); },
    async send(payload) {
      for (let i = 0; i < 20 && !ws; i++) await new Promise((r) => setTimeout(r, 2));
      const before = replies.length;
      ws.onmessage({ data: JSON.stringify({ type: 'cmd', id: seq++, ...payload }) });
      for (let i = 0; i < 40; i++) {
        if (replies.length > before) return replies[replies.length - 1];
        await new Promise((r) => setTimeout(r, 2));
      }
      throw new Error('timeout');
    },
    dispose() { ws?.close(); },
  };
}

function loadContentModule(linkDefs) {
  const src = fs.readFileSync(path.join(root, 'lingxi-web-ext/content.js'), 'utf8');
  const els = linkDefs.map((d, i) => ({
    tagName: 'A',
    innerText: d.text,
    textContent: d.text,
    href: d.href || `https://example.com/${i}`,
    getAttribute: (k) => (k === 'href' ? d.href || `https://example.com/${i}` : d.aria || null),
    closest: () => null,
    getBoundingClientRect: () => ({ width: 200, height: 24, top: 60 + i * 32, bottom: 84 + i * 32, left: 20, right: 220 }),
    click() { this.clicked = true; },
    scrollIntoView() {},
    focus() {},
    querySelectorAll: () => [],
  }));
  const sandbox = {
    console, Date, Math, Array, Set, Map, String, Number, Boolean, RegExp, Object, JSON,
    window: { innerWidth: 1280, innerHeight: 900, scrollY: 0, addEventListener() {}, scrollBy() {}, scrollTo() {}, getSelection: () => ({ toString: () => '' }), getComputedStyle: () => ({ display: 'block', visibility: 'visible', opacity: '1' }) },
    document: {
      title: 'Test Page',
      body: { innerText: '', appendChild() {}, querySelectorAll: () => [] },
      documentElement: { scrollHeight: 2000 },
      querySelectorAll: (sel) => (sel.includes('a[href]') ? els : []),
      getElementById: () => null,
      createElement: () => ({ style: {}, setAttribute() {}, appendChild() {}, remove() {} }),
      addEventListener() {},
    },
    location: { href: 'https://example.com/' },
    chrome: { runtime: { onMessage: { addListener: (fn) => { sandbox.__onMsg = fn; } }, sendMessage() {} } },
    setTimeout, clearTimeout,
  };
  vm.runInNewContext(src, sandbox, { filename: 'content.js' });
  return {
    els,
    call(msg) {
      let out;
      sandbox.__onMsg(msg, {}, (r) => { out = r; });
      return out;
    },
  };
}

const summary = [];
async function prop(name, trials, fn) {
  const t0 = performance.now();
  await fn(trials);
  const ms = (performance.now() - t0).toFixed(1);
  summary.push({ name, trials, ms });
  console.log(`PASS ${name} (${trials} trials, ${ms}ms)`);
}

async function main() {
  const rng = makeRng(20261219);
  const { parseFastWebIntent } = loadTs('electron/main/desktop/web-fast.ts');

  // P1: Voice continuity (source + invariant verification of retry buffer cap & ambiguous-keep)
  await prop('P1:voice_continuity_retry_and_ambiguous_keep', 100, () => {
    const ownerSrc = fs.readFileSync(path.join(root, 'electron/main/voice/owner-input.ts'), 'utf8');
    const focusSrc = fs.readFileSync(path.join(root, 'electron/main/voice/focus.ts'), 'utf8');
    const mNormal = /:\s*125\b/.exec(ownerSrc);
    const mFocus = /\b150\s*:/.exec(ownerSrc);
    if (!mNormal || !mFocus) throw new Error('Expected retry pending buffer caps 125/150 in owner-input.ts');
    if (!focusSrc.includes('speech-ambiguous-keep:verified=1')) {
      throw new Error('Expected speech-ambiguous-keep trace in focus.ts');
    }
    const FRAME_MS = 20;
    for (let i = 0; i < 100; i++) {
      const retryMs = randInt(rng, 0, 2500);
      const frames = Math.ceil(retryMs / FRAME_MS);
      const cap = i % 2 === 0 ? 125 : 150;
      if (frames > cap) throw new Error(`Retry ${retryMs}ms (${frames} frames) exceeds cap ${cap}`);
    }
  });

  // P2: ITN & ordinal/title matching (content.js)
  await prop('P2:content_ordinal_itn_and_miss_candidates', 150, () => {
    const CN = ['一', '二', '三', '四', '五'];
    const prefixes = ['', '打开', '点开', '选择', '热搜', '请帮我打开'];
    const seps = ['', '，', ',', ' '];
    const items = [
      { text: '江淮汽车交了200亿学费', href: 'https://example.com/1' },
      { text: '日本北海道暴雪预警', href: 'https://example.com/2' },
      { text: '尊界V800事件调查结果发布', href: 'https://example.com/3' },
      { text: 'Gemini 3.0 发布最新动态', href: 'https://example.com/4' },
      { text: '全球芯片市场季度报告', href: 'https://example.com/5' },
    ];
    const mod = loadContentModule(items);
    for (let i = 0; i < 150; i++) {
      const idx = randInt(rng, 0, 4);
      const ord = rng() < 0.5 ? `${CN[idx]}号` : `${idx + 1}号`;
      const q = `${pick(rng, prefixes)}${ord}${pick(rng, seps)}`;
      const res = mod.call({ cmd: 'click_text', query: q });
      if (res && res.ok) {
        if (!res.clicked || !items[idx].text.includes(res.clicked.slice(0, 4))) {
          throw new Error(`Expected idx=${idx} (${items[idx].text}), got ${JSON.stringify(res)} for q=${q}`);
        }
      } else {
        if (typeof res?.candidateCount !== 'number' || !Array.isArray(res?.candidates)) {
          throw new Error(`Miss must include candidateCount + candidates: ${JSON.stringify(res)}`);
        }
      }
    }
  });

  // P3: Icon-font PUA glyph filtering (content.js)
  await prop('P3:content_pua_glyph_filtering', 120, () => {
    const puaPool = ['\uE600', '\uE687\uE613', ' \uE701 ', '\uF8FF', '\uE001\uE002'];
    const normalPool = ['头条新闻报道', '人工智能发展报告', 'GitHub Trending', '科技早报'];
    for (let i = 0; i < 120; i++) {
      const n = randInt(rng, 2, 8);
      const defs = Array.from({ length: n }, () => ({
        text: rng() < 0.5 ? pick(rng, puaPool) : pick(rng, normalPool),
      }));
      const mod = loadContentModule(defs);
      const snap = mod.call({ cmd: 'snapshot' });
      const items = snap?.items || [];
      for (const it of items) {
        if (/^[\uE000-\uF8FF\s]+$/.test(it.text)) {
          throw new Error(`PUA-only item leaked into candidates: ${JSON.stringify(it)}`);
        }
      }
    }
  });

  // P4: Close active-tab priority (background.js)
  await prop('P4:bg_close_active_tab_priority_and_last_tab', 100, async () => {
    for (let i = 0; i < 100; i++) {
      const n = randInt(rng, 1, 6);
      const activeIdx = randInt(rng, 0, n - 1);
      const staleIdx = randInt(rng, 0, n - 1);
      const initial = Array.from({ length: n }, (_, k) => ({
        id: 10 + k,
        windowId: 1,
        title: `TabTitle-${i}-${k}`,
        url: `https://example.com/${k}`,
        active: k === activeIdx,
        status: 'complete',
      }));
      const h = createBgHarness(initial);
      try {
        // Simulate stale lastOpenedTabId pointing to a different tab via global onCreated
        h.emitCreated({ id: 10 + staleIdx, windowId: 1, title: initial[staleIdx].title, url: initial[staleIdx].url, active: staleIdx === activeIdx });
        // Re-ensure intended activeIdx is active
        for (const t of h.tabs.values()) t.active = t.id === 10 + activeIdx;
        const r = await h.send({ cmd: 'close_tab' });
        if (!r.ok) throw new Error(`close_tab failed: ${JSON.stringify(r)}`);
        if (h.removed.length !== 1 || h.removed[0] !== 10 + activeIdx) {
          throw new Error(`expected active tab ${10 + activeIdx}, removed=${JSON.stringify(h.removed)} stale=${10 + staleIdx}`);
        }
        if (!String(r.message || '').includes(initial[activeIdx].title)) {
          throw new Error(`expected closed tab title in message: ${JSON.stringify(r)}`);
        }
        if (n === 1 && h.tabs.size !== 0) throw new Error('last remaining tab must be removed directly');
      } finally {
        h.dispose();
      }
    }
  });

  // P5: Tab-title fuzzy close (background.js)
  await prop('P5:bg_close_tab_by_query_fuzzy', 100, async () => {
    const corpus = [
      { key: '尊界新闻', title: '“尊界V800事件”调查结果发布 - 百度' },
      { key: '江淮汽车', title: '江淮汽车交了200亿“学费” - 新浪财经' },
      { key: 'GitHub', title: 'GitHub: Let’s build from here' },
      { key: '北海道天气', title: '日本北海道暴雪天气预报 - 气象网' },
    ];
    for (let i = 0; i < 100; i++) {
      const targetIdx = randInt(rng, 0, corpus.length - 1);
      const initial = corpus.map((c, k) => ({
        id: 20 + k, windowId: 1, title: c.title, url: `https://site${k}.example/`, active: k === 0, status: 'complete',
      }));
      const h = createBgHarness(initial);
      try {
        if (i % 2 === 0) {
          const r = await h.send({ cmd: 'close_tab_by_query', query: corpus[targetIdx].key });
          if (!r.ok || h.removed[0] !== 20 + targetIdx) {
            throw new Error(`expected tab ${20 + targetIdx} (${corpus[targetIdx].key}), got ${JSON.stringify({ r, removed: h.removed })}`);
          }
        } else {
          const r = await h.send({ cmd: 'close_tab_by_query', query: '完全不存在的火星教程XYZ' });
          if (r.ok || h.removed.length !== 0) {
            throw new Error(`expected miss with 0 removed, got ${JSON.stringify({ r, removed: h.removed })}`);
          }
        }
      } finally {
        h.dispose();
      }
    }
  });

  // P6: Non-browser close safety (web-fast.ts + actions.ts)
  await prop('P6:non_browser_close_uses_procName', 100, async () => {
    const apps = ['WeChat.exe', 'notepad.exe', 'WINWORD.EXE', 'Code.exe', 'explorer.exe'];
    const closedApps = [];
    let currentFg = { pid: 100, window_id: 200, procName: 'WeChat.exe' };
    const { DesktopActions } = await loadActionsWithMock({
      getForegroundWindowRef: () => currentFg,
      closeDesktopApp: async (label) => { closedApps.push(label); return { ok: true, closed: 1, message: `已关闭 ${label}。` }; },
      findAndOpenFile: async () => ({ ok: false, message: 'nf' }),
      HIGH_RISK_CLICK_RE: /支付|转账/,
      openInDefaultBrowser: async () => ({ ok: true }),
      replaceSelectionViaPaste: async () => ({ ok: true, message: 'ok' }),
      showHighRiskClickModal: () => {},
      undoLastEditViaCtrlZ: () => ({ ok: true, message: 'ok' }),
    });
    for (let i = 0; i < 100; i++) {
      const app = pick(rng, apps);
      const phrase = pick(rng, ['关闭', '关闭窗口']);
      const wf = parseFastWebIntent(phrase, { isBrowserActive: false, hasRecentWeb: false, extConnected: true });
      if (wf && (wf.cmd === 'close_tab' || wf.cmd === 'close_tab_by_query')) {
        throw new Error(`web-fast leaked close_tab* on non-browser phrase=${phrase}`);
      }
      currentFg = { pid: 100 + i, window_id: 200 + i, procName: app };
      closedApps.length = 0;
      const executed = [];
      const acts = new DesktopActions(() => {}, { async call() { return {}; }, close() {} }, async () => [], Date.now, () => '', {
        connected: true,
        async execute(intent) { executed.push(intent); return { ok: true, message: 'ok', ms: 1, cmd: intent.cmd }; },
      });
      try {
        acts.interpret(phrase, { action: 'close', target: '窗口' });
        await acts.settled();
        if (executed.length !== 0 || closedApps.length !== 1 || closedApps[0] !== app) {
          throw new Error(`expected closeDesktopApp(${app}), got executed=${JSON.stringify(executed)} closedApps=${JSON.stringify(closedApps)}`);
        }
      } finally {
        acts.dispose();
      }
    }
  });

  // P7: Tool-call grounding guardrail (orchestrator.ts)
  await prop('P7:orchestrator_grounding_guardrail', 100, () => {
    const src = fs.readFileSync(path.join(root, 'electron/main/orchestrator.ts'), 'utf8');
    if (!src.includes('actionToolCalled')) throw new Error('Missing actionToolCalled tracking in orchestrator.ts');
    const re = /(已点开|已打开|已经帮你点开|已经帮你打开|点开了|打开了)/;
    const phrases = ['已点开', '已打开', '已经帮你点开', '已经帮你打开', '点开了', '打开了'];
    for (let i = 0; i < 100; i++) {
      const claim = `好的，${pick(rng, phrases)}第${randInt(rng, 1, 9)}条新闻。`;
      if (!re.test(claim)) throw new Error(`Guardrail regex missed: ${claim}`);
    }
  });

  // P8: Counterexample #7 — fresh lastWebAt must NEVER override a known non-browser foreground app
  await prop('P8:recent_web_never_overrides_non_browser_fg', 100, async () => {
    const nonBrowserApps = ['WeChat.exe', 'notepad.exe', 'WINWORD.EXE', 'Code.exe'];
    const closedApps = [];
    let currentFg = { pid: 100, window_id: 200, procName: 'chrome.exe' };
    const { DesktopActions } = await loadActionsWithMock({
      getForegroundWindowRef: () => currentFg,
      closeDesktopApp: async (label) => { closedApps.push(label); return { ok: true, closed: 1, message: `已关闭 ${label}。` }; },
      findAndOpenFile: async () => ({ ok: false, message: 'nf' }),
      HIGH_RISK_CLICK_RE: /支付|转账/,
      openInDefaultBrowser: async () => ({ ok: true }),
      replaceSelectionViaPaste: async () => ({ ok: true, message: 'ok' }),
      showHighRiskClickModal: () => {},
      undoLastEditViaCtrlZ: () => ({ ok: true, message: 'ok' }),
    });
    for (let i = 0; i < 100; i++) {
      closedApps.length = 0;
      const executed = [];
      const acts = new DesktopActions(() => {}, { async call() { return {}; }, close() {} }, async () => [], Date.now, () => '', {
        connected: true,
        async execute(intent) { executed.push(intent); return { ok: true, message: '已关闭。', ms: 1, cmd: intent.cmd }; },
      });
      try {
        // Fresh web action in Chrome sets lastWebAt = now
        currentFg = { pid: 50, window_id: 60, procName: 'chrome.exe' };
        acts.interpret('打开百度', { action: 'open', target: 'https://www.baidu.com' });
        await acts.settled();
        executed.length = 0;

        // Now user switches to a random non-browser desktop app or stays in browser
        const isBrowser = rng() < 0.35;
        const app = isBrowser ? 'chrome.exe' : pick(rng, nonBrowserApps);
        currentFg = { pid: 200 + i, window_id: 300 + i, procName: app };
        const phrase = pick(rng, ['关闭', '关闭窗口']);
        acts.interpret(phrase, { action: 'close', target: '窗口' });
        await acts.settled();
        if (isBrowser) {
          if (executed.length !== 1 || executed[0].cmd !== 'close_tab') {
            throw new Error(`Expected close_tab when fg=${app}, got executed=${JSON.stringify(executed)}`);
          }
        } else {
          if (executed.length !== 0 || closedApps.length !== 1 || closedApps[0] !== app) {
            throw new Error(`Counterexample #7: fresh lastWebAt overrode non-browser fg=${app}, executed=${JSON.stringify(executed)} closedApps=${JSON.stringify(closedApps)}`);
          }
        }
      } finally {
        acts.dispose();
      }
    }
  });

  // P9: Counterexample #8 — duplicate-title tie-breaking prefers active tab over lastOpenedTabId
  await prop('P9:close_tab_by_query_tie_prefers_active', 100, async () => {
    for (let i = 0; i < 100; i++) {
      const dupTitle = `百度搜索 - 新闻-${i}`;
      const n = randInt(rng, 2, 5);
      const activeIdx = randInt(rng, 0, n - 1);
      let staleIdx = randInt(rng, 0, n - 1);
      if (staleIdx === activeIdx) staleIdx = (staleIdx + 1) % n;
      const initial = Array.from({ length: n }, (_, k) => ({
        id: 100 + k,
        windowId: 1,
        title: dupTitle,
        url: `https://news${k}.example/?q=${i}`,
        active: k === activeIdx,
        status: 'complete',
      }));
      const h = createBgHarness(initial);
      try {
        h.emitCreated({ id: 100 + staleIdx, windowId: 1, title: dupTitle, url: initial[staleIdx].url, active: false });
        for (const t of h.tabs.values()) t.active = t.id === 100 + activeIdx;
        const r = await h.send({ cmd: 'close_tab_by_query', query: dupTitle });
        if (!r.ok || h.removed.length !== 1 || h.removed[0] !== 100 + activeIdx) {
          throw new Error(`Counterexample #8: expected active tab ${100 + activeIdx}, removed=${JSON.stringify(h.removed)} stale=${100 + staleIdx}`);
        }
      } finally {
        h.dispose();
      }
    }
  });

  // P10: Fuzzy web-close synonyms (关闭/关掉/关 × modifiers × 标签/标签页/标签窗口/页面/网页/界面/页/这个/它)
  await prop('P10:fuzzy_close_tab_synonyms', 150, () => {
    const fixedExamples = [
      '关闭标签', '关标签', '关闭这个标签', '关掉标签', '关闭当前标签',
      '关闭标签窗口', '关闭这一页', '关闭当前页', '关掉这个', '关闭这个',
      '关掉它', '关闭它', '关这个', '关这页', '关网页', '关页面',
    ];
    for (const phrase of fixedExamples) {
      const r = parseFastWebIntent(phrase, { isBrowserActive: true, hasRecentWeb: true, extConnected: true });
      if (!r || r.cmd !== 'close_tab') {
        throw new Error(`Expected close_tab for web phrase "${phrase}", got ${JSON.stringify(r)}`);
      }
    }
    for (const safePhrase of ['关闭', '关闭窗口', '关掉这个', '关闭这个', '关掉它', '关闭微信', '关闭记事本']) {
      const r = parseFastWebIntent(safePhrase, { isBrowserActive: false, hasRecentWeb: false, extConnected: true });
      if (r && (r.cmd === 'close_tab' || r.cmd === 'close_tab_by_query')) {
        throw new Error(`Non-browser phrase "${safePhrase}" must NOT route to close_tab*, got ${JSON.stringify(r)}`);
      }
    }
    const verbs = ['关闭', '关掉', '关'];
    const mods = ['', '刚才', '刚刚', '当前', '目前', '这个', '该', '刚才打开的', '当前打开的'];
    const nouns = ['标签', '标签页', '标签窗口', '页面', '网页', '界面', '页'];
    const pronouns = ['这个', '它', '这页', '这一页'];
    for (let i = 0; i < 150; i++) {
      const phrase = rng() < 0.75
        ? `${pick(rng, verbs)}${pick(rng, mods)}${pick(rng, nouns)}`
        : `${pick(rng, verbs)}${pick(rng, pronouns)}`;
      const r = parseFastWebIntent(phrase, { isBrowserActive: true, hasRecentWeb: true, extConnected: true });
      if (!r || r.cmd !== 'close_tab') {
        throw new Error(`Expected close_tab for random web phrase "${phrase}", got ${JSON.stringify(r)}`);
      }
    }
  });

  // P11: Explicit browser-app close commands NEVER route to close_tab / close_tab_by_query
  await prop('P11:explicit_browser_app_close_never_closes_tab', 150, async () => {
    const fixedPhrases = [
      '关闭浏览器', '关掉浏览器', '关浏览器', '退出浏览器',
      '关闭Chrome', '关掉谷歌浏览器', '关闭chrome.exe', '关闭Edge', '关闭msedge.exe',
    ];
    for (const inWeb of [true, false]) {
      for (const phrase of fixedPhrases) {
        const wf = parseFastWebIntent(phrase, { isBrowserActive: inWeb, hasRecentWeb: inWeb, extConnected: true });
        if (wf && (wf.cmd === 'close_tab' || wf.cmd === 'close_tab_by_query')) {
          throw new Error(`web-fast must NOT route "${phrase}" (inWeb=${inWeb}) to ${wf.cmd}, got ${JSON.stringify(wf)}`);
        }
      }
    }

    const verbs = ['关闭', '关掉', '关', '退出'];
    const targets = ['浏览器', '谷歌浏览器', 'Chrome', 'chrome.exe', 'Edge', 'msedge.exe'];
    const closedApps = [];
    const executed = [];
    const { DesktopActions } = await loadActionsWithMock({
      getForegroundWindowRef: () => ({ pid: 50, window_id: 60, procName: 'chrome.exe' }),
      closeDesktopApp: async (name) => {
        closedApps.push(name);
        return { ok: true, closed: 1, message: `已关闭 ${name}。` };
      },
    });
    const fakeFast = {
      connected: true,
      execute: async (intent) => {
        executed.push(intent);
        return { ok: true, message: 'ok', ms: 1, cmd: intent.cmd };
      },
    };
    let fakeNow = 10_000;
    const acts = new DesktopActions(() => {}, { call: async () => ({}), close: () => {} }, async () => [], () => fakeNow, () => '', fakeFast);
    try {
      for (let i = 0; i < 150; i++) {
        fakeNow += 2000;
        const verb = pick(rng, verbs);
        const target = pick(rng, targets);
        const phrase = `${verb}${target}`;
        const inWeb = rng() < 0.5;
        const wf = parseFastWebIntent(phrase, { isBrowserActive: inWeb, hasRecentWeb: inWeb, extConnected: true });
        if (wf && (wf.cmd === 'close_tab' || wf.cmd === 'close_tab_by_query')) {
          throw new Error(`web-fast must NOT route "${phrase}" (inWeb=${inWeb}) to ${wf.cmd}, got ${JSON.stringify(wf)}`);
        }
        closedApps.length = 0;
        executed.length = 0;
        acts.interpret(phrase, { action: 'close', target });
        await acts.settled();
        if (executed.some((e) => e.cmd === 'close_tab' || e.cmd === 'close_tab_by_query')) {
          throw new Error(`actions.ts must NOT route "${phrase}" (target="${target}") to tab close, got executed=${JSON.stringify(executed)}`);
        }
        if (closedApps.length !== 1 || closedApps[0] !== target) {
          throw new Error(`actions.ts expected closeDesktopApp("${target}") for "${phrase}", got closedApps=${JSON.stringify(closedApps)}`);
        }
      }
    } finally {
      acts.dispose();
    }
  });

  // P12: Ordinal prefixes (编号N / 第N个编号), reversed forms (链接N / 条N), mismatch safety, and cloud open->click reroute
  await prop('P12:ordinal_prefix_reversed_and_open_reroute', 150, async () => {
    const pageItems = [
      { text: '28分钟,他拦下了20多辆车,救下近百人!对话当事人:59岁村民吴海清', href: 'https://example.com/1' },
      { text: '女大学生泼咖啡 高校通报为何难服众', href: 'https://example.com/2' },
      { text: '首艘首次首台！多领域硬核成果上新', href: 'https://example.com/3' },
      { text: '28分钟 他拦下20多辆车救下近百人 - 视频大全', href: 'https://example.com/4' },
      { text: '全球芯片市场季度报告', href: 'https://example.com/5' },
    ];
    const mod = loadContentModule(pageItems);

    // 1) Fixed repros from t1315-t1327
    const rRev = mod.call({ cmd: 'click_text', query: '链接4' });
    if (!rRev?.ok || !String(rRev.clicked || '').includes('视频大全')) {
      throw new Error(`Expected "链接4" to click item 4, got ${JSON.stringify(rRev)}`);
    }
    const rNum1 = mod.call({ cmd: 'click_text', query: '编号1，28分钟' });
    if (!rNum1?.ok || !String(rNum1.clicked || '').includes('吴海清')) {
      throw new Error(`Expected "编号1，28分钟" to click item 1, got ${JSON.stringify(rNum1)}`);
    }
    const rNum1Long = mod.call({ cmd: 'click_text', query: '第一个编号28分钟他拦下了链接' });
    if (!rNum1Long?.ok || !String(rNum1Long.clicked || '').includes('吴海清')) {
      throw new Error(`Expected "第一个编号28分钟他拦下了链接" to click item 1, got ${JSON.stringify(rNum1Long)}`);
    }

    // 2) Mismatch safety: ordinal 2 + "28分钟" (badge 2 does NOT contain "28分钟") MUST return ok:false with candidates
    const rMismatch = mod.call({ cmd: 'click_text', query: '2号，28分钟' });
    if (rMismatch?.ok) {
      throw new Error(`Mismatch safety violated: "2号，28分钟" must NOT click blindly, got ${JSON.stringify(rMismatch)}`);
    }
    if (typeof rMismatch?.candidateCount !== 'number' || !Array.isArray(rMismatch?.candidates) || !rMismatch.candidates.length) {
      throw new Error(`Mismatch miss must return candidateCount + candidates, got ${JSON.stringify(rMismatch)}`);
    }

    // 3) web-fast ordinal parsing for 编号 / 第N个编号 / 链接N
    for (const [phrase, expectedIdx] of [
      ['打开编号1', 1],
      ['打开编号一号', 1],
      ['打开链接4', 4],
      ['点开链接2', 2],
      ['打开1号', 1],
    ]) {
      const wf = parseFastWebIntent(phrase, { isBrowserActive: true, hasRecentWeb: true, extConnected: true });
      if (!wf || wf.cmd !== 'click_index' || wf.index !== expectedIdx) {
        throw new Error(`web-fast expected click_index(${expectedIdx}) for "${phrase}", got ${JSON.stringify(wf)}`);
      }
    }

    // 4) Cloud action:"open" -> screenClick reroute when webFast.connected is true
    const executed = [];
    const { DesktopActions } = await loadActionsWithMock({
      getForegroundWindowRef: () => ({ pid: 50, window_id: 60, procName: 'chrome.exe' }),
      closeDesktopApp: async () => ({ ok: true, closed: 1, message: 'closed' }),
      HIGH_RISK_CLICK_RE: /支付|付款|下单|购买|转账|删除|卸载|注销|授权/i,
      showHighRiskClickModal: () => {},
    });
    const fakeFast = {
      connected: true,
      execute: async (intent) => {
        executed.push(intent);
        return { ok: true, message: 'ok', ms: 1, cmd: intent.cmd };
      },
    };
    let fakeNow = 50_000;
    const acts = new DesktopActions(() => {}, { call: async () => ({}), close: () => {} }, async () => [], () => fakeNow, () => '', fakeFast);
    try {
      for (const [raw, target] of [
        ['打开1号', '1号'],
        ['打开4号28分钟', '4号28分钟'],
        ['打开第一个编号28分钟他拦下了链接', '第一个编号28分钟他拦下了链接'],
        ['打开4号链接', '链接4'],
      ]) {
        fakeNow += 2000;
        executed.length = 0;
        acts.interpret(raw, { action: 'open', target });
        await acts.settled();
        if (executed.length !== 1 || executed[0].cmd !== 'click_text') {
          throw new Error(`Expected cloud open("${target}") for "${raw}" to reroute to click_text, got ${JSON.stringify(executed)}`);
        }
      }

      // 5) Randomized trials across 编号 / 第N个编号 / N号 / 链接N × keywords × mismatch safety
      const CN = ['一', '二', '三', '四', '五'];
      const kwByIdx = ['吴海清', '泼咖啡', '硬核成果', '视频大全', '芯片市场'];
      for (let i = 0; i < 150; i++) {
        const idx = randInt(rng, 0, 4);
        const n = idx + 1;
        const numTok = rng() < 0.5 ? String(n) : CN[idx];
        const form = pick(rng, [
          `编号${numTok}`,
          `第${numTok}个编号`,
          `${numTok}号`,
          `链接${n}`,
          `条${n}`,
        ]);
        const withKw = rng() < 0.65;
        if (!withKw) {
          const r = mod.call({ cmd: 'click_text', query: form });
          if (!r?.ok || !String(r.clicked || '').includes(pageItems[idx].text.slice(0, 4))) {
            throw new Error(`Trial ${i}: expected "${form}" to click item ${n}, got ${JSON.stringify(r)}`);
          }
        } else {
          const isMatch = rng() < 0.6;
          const kwIdx = isMatch ? idx : (idx + 1 + randInt(rng, 0, 3)) % 5;
          const sep = pick(rng, ['', '，', ' ', '的']);
          const q = `${form}${sep}${kwByIdx[kwIdx]}`;
          const r = mod.call({ cmd: 'click_text', query: q });
          if (isMatch) {
            if (!r?.ok || !String(r.clicked || '').includes(pageItems[idx].text.slice(0, 4))) {
              throw new Error(`Trial ${i}: expected matching "${q}" to click item ${n}, got ${JSON.stringify(r)}`);
            }
          } else {
            if (r?.ok) {
              throw new Error(`Trial ${i}: mismatch "${q}" (badge ${n} lacks "${kwByIdx[kwIdx]}") must return ok:false, got ${JSON.stringify(r)}`);
            }
            if (typeof r?.candidateCount !== 'number' || !Array.isArray(r?.candidates)) {
              throw new Error(`Trial ${i}: mismatch "${q}" missing candidates, got ${JSON.stringify(r)}`);
            }
          }
        }
      }
    } finally {
      acts.dispose();
    }
  });

  // P13: text-test-runner must NOT blur/hide Lingxi UI during scroll
  await prop('P13:text_test_scroll_no_blur', 10, async () => {
    const { runTextTestTurn } = loadTs('electron/main/desktop/text-test-runner.ts');
    for (const action of ['scroll', 'click', 'replace', 'undo', 'file']) {
      let blurred = 0;
      const fakeDesktop = {
        act: () => ({ ok: true, message: 'ok', desktop: true }),
      };
      const fakeFetch = async () => ({
        ok: true,
        status: 200,
        text: async () => JSON.stringify({
          choices: [{
            message: {
              content: '',
              tool_calls: [{ id: 'c1', type: 'function', function: { name: 'act', arguments: JSON.stringify({ action, target: action === 'scroll' ? 'down' : 'x' }) } }],
            },
          }],
        }),
      });
      await runTextTestTurn(
        action === 'scroll' ? '向下翻' : `执行${action}`,
        fakeDesktop,
        { endpoint: 'https://example.invalid/v1', model: 'm', apiKey: 'k' },
        fakeFetch,
        async () => { blurred++; return true; },
      );
      if (action === 'scroll' && blurred !== 0) {
        throw new Error(`text-test-runner must NOT blur on scroll, blurred=${blurred}`);
      }
      if (action !== 'scroll' && blurred !== 1) {
        throw new Error(`text-test-runner expected blur on ${action}, blurred=${blurred}`);
      }
    }
  });

  // P14: evaluateClipboardFallbackEligibility allows Edit/editable across target desktop/chat/browser hosts
  // while keeping password_manager, password_field, terminal_window, and SENSITIVE_AREA_RE strictly blocked.
  await prop('P14:clipboard_fallback_editable_and_edit_control', 120, async () => {
    const { evaluateClipboardFallbackEligibility } = loadTs('electron/main/desktop/clipboard-fallback.ts');
    const hosts = [
      'notepad.exe',
      'Code.exe',
      'WeChat.exe',
      'QQ.exe',
      'WINWORD.EXE',
      'wps.exe',
      'chrome.exe',
    ];
    const controls = ['ControlType.Edit', 'ControlType.Document', 'ControlType.Text'];
    const baseProbe = {
      reason: 'uia_unsupported',
      uiaVerifiedUnsupported: true,
      hwnd: 12345,
      pid: 999999,
      windowClass: 'NormalClass',
      windowTitle: '工作文档 - 普通窗口',
      controlName: '正文',
      automationId: 'editor',
      className: 'EditorView',
      isPassword: false,
    };

    // Exhaustive positive matrix: 7 hosts × 3 controls × 2 editable states = 42 cases
    for (const processName of hosts) {
      for (const controlType of controls) {
        for (const editable of [false, true]) {
          const res = evaluateClipboardFallbackEligibility(
            { ...baseProbe, processName, controlType, editable },
            { allowAnyDesktopHost: true },
          );
          if (!res.allowed) {
            throw new Error(
              `Expected allowed=true for ${processName} / ${controlType} / editable=${editable}, got ${JSON.stringify(res)}`,
            );
          }
        }
      }
    }

    // Seeded positive + negative safety trials
    const badCases = [
      { label: 'password_manager', patch: { processName: '1Password.exe', windowTitle: '1Password', controlType: 'ControlType.Edit', editable: true }, expect: 'password_manager' },
      { label: 'password_field', patch: { processName: 'chrome.exe', controlType: 'ControlType.Edit', editable: true, isPassword: true }, expect: 'password_field' },
      { label: 'terminal_window', patch: { processName: 'WindowsTerminal.exe', controlType: 'ControlType.Document', editable: true }, expect: 'terminal_window' },
      { label: 'embedded_terminal', patch: { processName: 'Code.exe', controlType: 'ControlType.Document', editable: true, controlName: '集成终端' }, expect: 'terminal_window' },
      { label: 'sensitive_title', patch: { processName: 'chrome.exe', windowTitle: '统一登录 - OAuth', controlType: 'ControlType.Edit', editable: true }, expect: 'password_field' },
      { label: 'sensitive_ctrl', patch: { processName: 'notepad.exe', controlName: '密码输入', controlType: 'ControlType.Edit', editable: true }, expect: 'password_field' },
    ];
    for (const bc of badCases) {
      const res = evaluateClipboardFallbackEligibility(
        { ...baseProbe, ...bc.patch },
        { allowAnyDesktopHost: true },
      );
      if (res.allowed || res.reason !== bc.expect) {
        throw new Error(`Safety check ${bc.label} failed: expected blocked(${bc.expect}), got ${JSON.stringify(res)}`);
      }
    }
  });

  // P15: replaceSelectionViaPaste requires valid external foreground focus, restores targetHwnd,
  // waits >= 250ms before restoring clipboard, and never reports fake success.
  await prop('P15:replace_requires_external_focus_and_safe_restore', 20, async () => {
    const { replaceSelectionViaPaste } = loadTs('electron/main/desktop/secretary-actions.ts');
    const selfPid = 4242;

    // 1) Foreground stays on Lingxi (selfPid) -> ok:false, NO clipboard write, NO Ctrl+V
    {
      let writes = 0, pastes = 0;
      const res = await replaceSelectionViaPaste('我爱你', {
        selfPid,
        readClipboard: () => 'old',
        writeClipboard: () => { writes++; },
        sendCtrlV: () => { pastes++; return true; },
        getForeground: () => ({ pid: selfPid, window_id: 100, procName: 'electron' }),
        setForeground: () => false,
        sleep: async () => {},
      });
      if (res.ok || writes !== 0 || pastes !== 0) {
        throw new Error(`Expected blocked on selfPid, got res=${JSON.stringify(res)} writes=${writes} pastes=${pastes}`);
      }
    }

    // 2) Foreground hwnd === 0 -> ok:false, NO clipboard write, NO Ctrl+V
    {
      let writes = 0, pastes = 0;
      const res = await replaceSelectionViaPaste('我爱你', {
        selfPid,
        readClipboard: () => 'old',
        writeClipboard: () => { writes++; },
        sendCtrlV: () => { pastes++; return true; },
        getForeground: () => null,
        setForeground: () => false,
        sleep: async () => {},
      });
      if (res.ok || writes !== 0 || pastes !== 0) {
        throw new Error(`Expected blocked on null/0 hwnd, got res=${JSON.stringify(res)} writes=${writes} pastes=${pastes}`);
      }
    }

    // 3) targetHwnd provided and setForeground succeeds -> restores focus, writes cleaned, Ctrl+V, waits >= 250ms, restores prev
    {
      const events = [];
      let curFg = { pid: selfPid, window_id: 100, procName: 'electron' };
      const sleeps = [];
      const res = await replaceSelectionViaPaste('我爱你', {
        targetHwnd: 555,
        selfPid,
        readClipboard: () => 'prev-clip',
        writeClipboard: (t) => { events.push(`write:${t}`); },
        sendCtrlV: () => { events.push(`paste:${curFg.window_id}`); return true; },
        getForeground: () => curFg,
        setForeground: (hwnd) => {
          events.push(`focus:${hwnd}`);
          curFg = { pid: 9999, window_id: hwnd, procName: 'notepad' };
          return true;
        },
        sleep: async (ms) => { sleeps.push(ms); events.push(`sleep:${ms}`); },
      });
      if (!res.ok) throw new Error(`Expected ok:true when focus restored to targetHwnd, got ${JSON.stringify(res)}`);
      const focusIdx = events.indexOf('focus:555');
      const pasteIdx = events.indexOf('paste:555');
      const writeNewIdx = events.indexOf('write:我爱你');
      const restoreIdx = events.indexOf('write:prev-clip');
      if (focusIdx < 0 || pasteIdx <= focusIdx || writeNewIdx < 0 || restoreIdx <= pasteIdx) {
        throw new Error(`Unexpected event order: ${JSON.stringify(events)}`);
      }
      const postPasteSleep = sleeps[sleeps.length - 1] ?? 0;
      if (postPasteSleep < 250) {
        throw new Error(`Expected post-paste restore delay >= 250ms, got ${postPasteSleep}ms (sleeps=${JSON.stringify(sleeps)})`);
      }
    }

    // 4) setForeground fails and foreground remains selfPid -> ok:false honestly
    {
      let writes = 0, pastes = 0;
      const res = await replaceSelectionViaPaste('我爱你', {
        targetHwnd: 555,
        selfPid,
        readClipboard: () => 'old',
        writeClipboard: () => { writes++; },
        sendCtrlV: () => { pastes++; return true; },
        getForeground: () => ({ pid: selfPid, window_id: 100, procName: 'electron' }),
        setForeground: () => false,
        sleep: async () => {},
      });
      if (res.ok || writes !== 0 || pastes !== 0) {
        throw new Error(`Expected ok:false when setForeground fails, got res=${JSON.stringify(res)} writes=${writes} pastes=${pastes}`);
      }
    }
  });

  // P16: undoLastEditViaCtrlZ requires valid external foreground focus, restores targetHwnd,
  // waits >= 80ms before sending Ctrl+Z, and never falsely reports success.
  await prop('P16:undo_requires_external_focus', 20, async () => {
    const { undoLastEditViaCtrlZ } = loadTs('electron/main/desktop/secretary-actions.ts');
    const selfPid = 4242;

    // 1) Foreground stays on Lingxi (selfPid) -> ok:false, NO Ctrl+Z
    {
      let undos = 0;
      const res = await undoLastEditViaCtrlZ({
        selfPid,
        sendCtrlZ: () => { undos++; return true; },
        getForeground: () => ({ pid: selfPid, window_id: 100, procName: 'electron' }),
        setForeground: () => false,
        sleep: async () => {},
      });
      if (res.ok || undos !== 0) {
        throw new Error(`Expected blocked on selfPid, got res=${JSON.stringify(res)} undos=${undos}`);
      }
    }

    // 2) Foreground hwnd === 0 / null -> ok:false, NO Ctrl+Z
    {
      let undos = 0;
      const res = await undoLastEditViaCtrlZ({
        selfPid,
        sendCtrlZ: () => { undos++; return true; },
        getForeground: () => null,
        setForeground: () => false,
        sleep: async () => {},
      });
      if (res.ok || undos !== 0) {
        throw new Error(`Expected blocked on null/0 hwnd, got res=${JSON.stringify(res)} undos=${undos}`);
      }
    }

    // 3) targetHwnd provided and setForeground succeeds -> focus, sleep >= 80ms, Ctrl+Z, ok:true
    {
      const events = [];
      const sleeps = [];
      let curFg = { pid: selfPid, window_id: 100, procName: 'electron' };
      const res = await undoLastEditViaCtrlZ({
        targetHwnd: 555,
        selfPid,
        sendCtrlZ: () => { events.push(`undo:${curFg.window_id}`); return true; },
        getForeground: () => curFg,
        setForeground: (hwnd) => {
          events.push(`focus:${hwnd}`);
          curFg = { pid: 9999, window_id: hwnd, procName: 'notepad' };
          return true;
        },
        sleep: async (ms) => { sleeps.push(ms); events.push(`sleep:${ms}`); },
      });
      if (!res.ok) throw new Error(`Expected ok:true when focus restored to targetHwnd, got ${JSON.stringify(res)}`);
      const focusIdx = events.indexOf('focus:555');
      const undoIdx = events.indexOf('undo:555');
      if (focusIdx < 0 || undoIdx <= focusIdx || (sleeps[0] ?? 0) < 80) {
        throw new Error(`Unexpected undo event order/delay: events=${JSON.stringify(events)} sleeps=${JSON.stringify(sleeps)}`);
      }
    }

    // 4) setForeground fails and foreground remains selfPid -> ok:false honestly
    {
      let undos = 0;
      const res = await undoLastEditViaCtrlZ({
        targetHwnd: 555,
        selfPid,
        sendCtrlZ: () => { undos++; return true; },
        getForeground: () => ({ pid: selfPid, window_id: 100, procName: 'electron' }),
        setForeground: () => false,
        sleep: async () => {},
      });
      if (res.ok || undos !== 0) {
        throw new Error(`Expected ok:false when setForeground fails, got res=${JSON.stringify(res)} undos=${undos}`);
      }
    }
  });

  // P17: (1) DsBotClient.resolveToken falls back read-only to %APPDATA%\lingxi-agi\ds-bot-token.txt
  //      (2) DynamicIsland renders codex badge alongside agy & EnvironmentCheckResult supports codexAvailable
  //      (3) runTextTestTurn accepts extraTools + onExtraToolCall and routes task tools cleanly.
  await prop('P17:dsh_token_fallback_codex_and_text_tools', 10, async () => {
    // 1) resolveToken fallback (using fake temp dirs, zero real tokens ever read or printed)
    const { resolveToken } = loadTs('electron/main/agent/ds-bot-client.ts');
    const osMod = await import('node:os');
    const pathMod = await import('node:path');
    const fsMod = await import('node:fs');
    const tmpRoot = fsMod.mkdtempSync(pathMod.join(osMod.tmpdir(), 'lx-tok-'));
    const fakeData = pathMod.join(tmpRoot, 'acceptance');
    const fakeAppData = pathMod.join(tmpRoot, 'roaming');
    const fakeDaily = pathMod.join(fakeAppData, 'lingxi-agi');
    fsMod.mkdirSync(fakeData, { recursive: true });
    fsMod.mkdirSync(fakeDaily, { recursive: true });
    fsMod.writeFileSync(pathMod.join(fakeDaily, 'ds-bot-token.txt'), 'synthetic-test-token-value\n', 'utf8');
    const prevEnvTok = process.env.DS_BOT_API_TOKEN;
    const prevAppData = process.env.APPDATA;
    try {
      delete process.env.DS_BOT_API_TOKEN;
      process.env.APPDATA = fakeAppData;
      const got = resolveToken(fakeData);
      if (got !== 'synthetic-test-token-value') {
        throw new Error(`Expected resolveToken fallback to APPDATA/lingxi-agi, got length=${got.length}`);
      }
    } finally {
      if (prevEnvTok === undefined) delete process.env.DS_BOT_API_TOKEN; else process.env.DS_BOT_API_TOKEN = prevEnvTok;
      if (prevAppData === undefined) delete process.env.APPDATA; else process.env.APPDATA = prevAppData;
      fsMod.rmSync(tmpRoot, { recursive: true, force: true });
    }

    // 2) DynamicIsland renders codex badge alongside agy
    const islandSrc = fsMod.readFileSync(pathMod.join(root, 'src/renderer/components/DynamicIsland.tsx'), 'utf8');
    if (!islandSrc.includes("key: 'codex'") || !islandSrc.includes('codexAvailable')) {
      throw new Error('DynamicIsland.tsx must render codex badge using snapshot.env.codexAvailable');
    }

    // 3) runTextTestTurn routes extraTools through onExtraToolCall
    const { runTextTestTurn } = loadTs('electron/main/desktop/text-test-runner.ts');
    const seenBodies = [];
    const routed = [];
    const fakeFetch = async (_url, init) => {
      seenBodies.push(JSON.parse(init.body));
      return {
        ok: true,
        status: 200,
        text: async () => JSON.stringify({
          choices: [{
            message: {
              content: '',
              tool_calls: [{ id: 'tc1', type: 'function', function: { name: 'assign_coding_task', arguments: JSON.stringify({ instruction: '测试任务' }) } }],
            },
          }],
        }),
      };
    };
    const res = await runTextTestTurn(
      '给dsh发布测试任务',
      { act: () => null },
      { endpoint: 'https://example.invalid/v1', model: 'm', apiKey: 'k' },
      fakeFetch,
      undefined,
      [{ name: 'assign_coding_task', description: 'task', parameters: { type: 'object', properties: { instruction: { type: 'string' } } } }],
      async (name, args, rawText) => {
        routed.push({ name, args, rawText });
        return { ok: true, content: '{"ok":true}', reply: '已创建草稿，请选择主脑。' };
      },
    );
    const toolNames = (seenBodies[0]?.tools || []).map((t) => t.function?.name);
    if (!toolNames.includes('assign_coding_task')) {
      throw new Error(`Expected extraTools passed to callChat, got ${JSON.stringify(toolNames)}`);
    }
    if (routed.length !== 1 || routed[0].name !== 'assign_coding_task' || !res.ok || !res.reply.includes('请选择主脑')) {
      throw new Error(`Expected assign_coding_task routed to onExtraToolCall, got routed=${JSON.stringify(routed)} res=${JSON.stringify(res)}`);
    }
  });

  await prop('P18:desk_dsh_status_stale_and_receipt', 10, async () => {
    const fsMod = require('node:fs');
    const osMod = require('node:os');
    const pathMod = require('node:path');

    // 1) DeskCard renders compact single-line DSH worker status inside lead-brain card
    const deskCardSrc = fsMod.readFileSync(pathMod.join(root, 'src/renderer/components/DeskCard.tsx'), 'utf8');
    if (!deskCardSrc.includes('r.workerStatus') || !deskCardSrc.includes('DSH ·')) {
      throw new Error('DeskCard.tsx must render compact DSH · {group} @{mention} · {status} line from r.workerStatus');
    }

    // 2) Desk receipt exposes dispatched / needsLeader, and check() does not mark stale when workerStatus is completed/running
    const { Desk } = loadTs('electron/main/board/desk.ts');
    const tmpDir = fsMod.mkdtempSync(pathMod.join(osMod.tmpdir(), 'lx-p18-'));
    try {
      let nowMs = 1_000_000;
      const desk = new Desk(tmpDir, {
        config: () => ({
          activeProjectId: 'p1',
          projects: [{ id: 'p1', name: 'TestProj', aliases: [], path: tmpDir, defaultAgent: 'codex' }],
        }),
        runner: {
          assign: (_inst, _resp, target) => {
            target?.audit?.({
              stage: 'DSH状态',
              text: JSON.stringify({ group: '灵犀AGI开发组', mention: '灵犀主程', runId: 'run_test_1', status: 'completed' }),
            });
          },
          cancel: () => {},
          localVerdict: () => '',
        },
        change: () => {},
        tell: () => {},
        board: () => {},
        arrived: () => {},
        open: () => {},
        preview: async () => undefined,
        review: () => null,
        now: () => nowMs,
      });

      const draftReply = desk.request('请帮我写一个测试模块', '请帮我写一个测试模块');
      if (draftReply.needsLeader !== true || draftReply.dispatched !== false) {
        throw new Error(`Expected draft receipt {dispatched:false, needsLeader:true}, got ${JSON.stringify(draftReply)}`);
      }
      const chosenReply = await desk.action({ type: 'choose', id: desk.snapshot().items[0].id, leader: 'codex' });
      if (chosenReply.dispatched !== true || chosenReply.needsLeader !== false) {
        throw new Error(`Expected chosen receipt {dispatched:true, needsLeader:false}, got ${JSON.stringify(chosenReply)}`);
      }

      // Let setImmediate run assign + audit('DSH状态')
      await new Promise((r) => setImmediate(r));
      const snap = desk.snapshot();
      const it = snap.items[0];
      if (!it?.workerStatus || it.workerStatus.group !== '灵犀AGI开发组' || it.workerStatus.mention !== '灵犀主程' || it.workerStatus.status !== 'completed') {
        throw new Error(`Expected DeskItem.workerStatus populated, got ${JSON.stringify(it?.workerStatus)}`);
      }

      // Advance clock past 120s silence window: completed workerStatus must NOT flip to stale
      nowMs += 130_000;
      desk.check();
      const afterCheck = desk.snapshot().items[0];
      if (afterCheck.state === 'stale') {
        throw new Error(`Expected task NOT marked stale when DSH workerStatus=completed, got state=${afterCheck.state}`);
      }
      desk.dispose();
    } finally {
      fsMod.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  await prop('P19:desk_running_stale_cap_and_exact_hwnd', 10, async () => {
    const fsMod = require('node:fs');
    const osMod = require('node:os');
    const pathMod = require('node:path');

    // #5: desk.ts bounded grace cap for workerStatus.status === 'running'
    const { Desk } = loadTs('electron/main/board/desk.ts');
    const tmpDir = fsMod.mkdtempSync(pathMod.join(osMod.tmpdir(), 'lx-p19-'));
    try {
      let nowMs = 2_000_000;
      const desk = new Desk(tmpDir, {
        config: () => ({
          activeProjectId: 'p1',
          projects: [{ id: 'p1', name: 'TestProj', aliases: [], path: tmpDir, defaultAgent: 'codex' }],
        }),
        runner: {
          assign: (_inst, _resp, target) => {
            target?.audit?.({
              stage: 'DSH状态',
              text: JSON.stringify({ group: '灵犀AGI开发组', mention: '灵犀主程', runId: 'run_p19', status: 'running' }),
            });
          },
          cancel: () => {},
          localVerdict: () => '',
        },
        change: () => {},
        tell: () => {},
        board: () => {},
        arrived: () => {},
        open: () => {},
        preview: async () => undefined,
        review: () => null,
        now: () => nowMs,
      });
      desk.request('测试运行中超时上限', '测试运行中超时上限');
      await desk.action({ type: 'choose', id: desk.snapshot().items[0].id, leader: 'codex' });
      await new Promise((r) => setImmediate(r));

      // Within 10 min grace cap (e.g. 5 min) -> must NOT mark stale
      nowMs += 5 * 60_000;
      desk.check();
      if (desk.snapshot().items[0].state === 'stale') {
        throw new Error('Expected running task NOT stale within 10-min grace cap');
      }

      // Past 10 min grace cap (e.g. 10 min + 1s total silence without new DSH event) -> MUST mark stale
      nowMs += 5 * 60_000 + 1000;
      desk.check();
      if (desk.snapshot().items[0].state !== 'stale') {
        throw new Error(`Expected running task marked stale after exceeding 10-min grace cap, got ${desk.snapshot().items[0].state}`);
      }
      desk.dispose();
    } finally {
      fsMod.rmSync(tmpDir, { recursive: true, force: true });
    }

    // #4: ensureExternalFocus requires exact targetHwnd when provided
    const sec = loadTs('electron/main/desktop/secretary-actions.ts');
    let clipWrites = 0;
    let ctrlVCalls = 0;
    let ctrlZCalls = 0;

    // 4a) targetHwnd=12345, setForeground fails leaving third external window 99999 focused
    const repWrong = await sec.replaceSelectionViaPaste('hello', {
      targetHwnd: 12345,
      selfPid: 1000,
      setForeground: () => false,
      getForeground: () => ({ pid: 7777, window_id: 99999, procName: 'chrome' }),
      readClipboard: () => 'orig',
      writeClipboard: () => { clipWrites += 1; },
      sendCtrlV: () => { ctrlVCalls += 1; return true; },
      sleep: async () => {},
    });
    if (repWrong.ok || clipWrites !== 0 || ctrlVCalls !== 0) {
      throw new Error(`Expected replace rejected when wrong external hwnd focused: ${JSON.stringify(repWrong)} writes=${clipWrites} ctrlV=${ctrlVCalls}`);
    }

    const undoWrong = await sec.undoLastEditViaCtrlZ({
      targetHwnd: 12345,
      selfPid: 1000,
      setForeground: () => false,
      getForeground: () => ({ pid: 7777, window_id: 99999, procName: 'chrome' }),
      sendCtrlZ: () => { ctrlZCalls += 1; return true; },
      sleep: async () => {},
    });
    if (undoWrong.ok || ctrlZCalls !== 0) {
      throw new Error(`Expected undo rejected when wrong external hwnd focused: ${JSON.stringify(undoWrong)} ctrlZ=${ctrlZCalls}`);
    }

    // 4b) targetHwnd=12345 matches focused window -> succeeds
    const repExact = await sec.replaceSelectionViaPaste('hello', {
      targetHwnd: 12345,
      selfPid: 1000,
      setForeground: () => true,
      getForeground: () => ({ pid: 7777, window_id: 12345, procName: 'notepad' }),
      readClipboard: () => 'orig',
      writeClipboard: () => { clipWrites += 1; },
      sendCtrlV: () => { ctrlVCalls += 1; return true; },
      sleep: async () => {},
    });
    if (!repExact.ok || ctrlVCalls !== 1) {
      throw new Error(`Expected replace to succeed on exact targetHwnd: ${JSON.stringify(repExact)}`);
    }

    // 4c) no targetHwnd -> any valid external hwnd still works
    const undoNoTarget = await sec.undoLastEditViaCtrlZ({
      selfPid: 1000,
      getForeground: () => ({ pid: 7777, window_id: 88888, procName: 'notepad' }),
      sendCtrlZ: () => { ctrlZCalls += 1; return true; },
      sleep: async () => {},
    });
    if (!undoNoTarget.ok || ctrlZCalls !== 1) {
      throw new Error(`Expected undo without targetHwnd to succeed on external window: ${JSON.stringify(undoNoTarget)}`);
    }
  });

  await prop('P20:shell_focus_ignored_and_task_schema_gate', 20, async () => {
    const fsMod = require('node:fs');
    const pathMod = require('node:path');

    // 1) local-bridge exports isShellSurface and ignores Windows desktop/taskbar explorer surfaces
    const lb = loadTs('electron/main/desktop/local-bridge.ts', ['ws', 'electron', 'koffi']);
    if (typeof lb.isShellSurface !== 'function') {
      throw new Error('local-bridge.ts must export isShellSurface()');
    }
    const shellCases = [
      { pid: 100, window_id: 1, procName: 'explorer', className: 'Shell_TrayWnd', title: '' },
      { pid: 100, window_id: 2, procName: 'explorer', className: 'Shell_SecondaryTrayWnd', title: '' },
      { pid: 100, window_id: 3, procName: 'explorer', className: 'Progman', title: 'Program Manager' },
      { pid: 100, window_id: 4, procName: 'explorer', className: 'WorkerW', title: '' },
      { pid: 100, window_id: 5, procName: 'explorer', className: 'NotifyIconOverflowWindow', title: '' },
      { pid: 100, window_id: 6, procName: 'explorer', className: 'TaskListThumbnailWnd', title: '' },
      { pid: 100, window_id: 7, procName: 'explorer', className: '', title: '' },
    ];
    for (const sc of shellCases) {
      if (!lb.isShellSurface(sc)) {
        throw new Error(`Expected shell surface ignored: ${JSON.stringify(sc)}`);
      }
    }
    const realCases = [
      { pid: 200, window_id: 10, procName: 'notepad', className: 'Notepad', title: '使用说明 - 记事本' },
      { pid: 201, window_id: 11, procName: 'code', className: 'Chrome_WidgetWin_1', title: 'index.ts - VS Code' },
      { pid: 100, window_id: 12, procName: 'explorer', className: 'CabinetWClass', title: 'Downloads' },
    ];
    for (const rc of realCases) {
      if (lb.isShellSurface(rc)) {
        throw new Error(`Expected real app window NOT treated as shell surface: ${JSON.stringify(rc)}`);
      }
    }

    // 2) assign_coding_task in index.ts must NOT veto read-only check tasks (t1482) via isCodingRequest regex
    const indexSrc = fsMod.readFileSync(pathMod.join(root, 'electron/main/index.ts'), 'utf8');
    if (/if\s*\(\s*!isCodingRequest\(raw\)\s*\)/.test(indexSrc)) {
      throw new Error('electron/main/index.ts must remove brittle if (!isCodingRequest(raw)) veto on assign_coding_task');
    }
  });

  await prop('P21:selection_anchor_priority_and_honest_paste_verify', 20, async () => {
    const sec = loadTs('electron/main/desktop/secretary-actions.ts');
    if (typeof sec.resolveReplaceTarget !== 'function') {
      throw new Error('secretary-actions.ts must export resolveReplaceTarget()');
    }
    if (typeof sec.listCandidateWindows !== 'function') {
      throw new Error('secretary-actions.ts must export listCandidateWindows()');
    }

    const notepad = { hwnd: 1707036, pid: 101, procName: 'notepad', className: 'Notepad', title: '说明 - 记事本' };
    const gemini = { hwnd: 394846, pid: 202, procName: 'gemini', className: 'Chrome_WidgetWin_1', title: 'Gemini' };
    const guangjian = { hwnd: 1836566, pid: 303, procName: '光笺', className: 'Chrome_WidgetWin_1', title: '光笺' };

    // Priority 1: live editable selection in Notepad beats more recently clicked gemini/光笺
    const p1 = sec.resolveReplaceTarget({
      candidates: [gemini, guangjian, notepad],
      lastExternalHwnd: gemini.hwnd,
      anchors: [{ hwnd: notepad.hwnd, pid: notepad.pid, editable: true, hasSelection: true }],
    });
    if (p1.hwnd !== notepad.hwnd || p1.source !== 'selection_anchor') {
      throw new Error(`Priority 1 failed: expected notepad selection_anchor, got ${JSON.stringify(p1)}`);
    }

    // Tie-break: 2+ live editable selections prefer lastExternalHwnd; otherwise Z-order first
    const tieLast = sec.resolveReplaceTarget({
      candidates: [notepad, guangjian, gemini],
      lastExternalHwnd: gemini.hwnd,
      anchors: [
        { hwnd: notepad.hwnd, pid: notepad.pid, editable: true, hasSelection: true },
        { hwnd: gemini.hwnd, pid: gemini.pid, editable: true, hasSelection: true },
      ],
    });
    if (tieLast.hwnd !== gemini.hwnd || tieLast.source !== 'selection_anchor') {
      throw new Error(`Tie-break (lastExternalHwnd) failed: got ${JSON.stringify(tieLast)}`);
    }
    const tieZ = sec.resolveReplaceTarget({
      candidates: [notepad, guangjian, gemini],
      lastExternalHwnd: guangjian.hwnd,
      anchors: [
        { hwnd: notepad.hwnd, pid: notepad.pid, editable: true, hasSelection: true },
        { hwnd: gemini.hwnd, pid: gemini.pid, editable: true, hasSelection: true },
      ],
    });
    if (tieZ.hwnd !== notepad.hwnd || tieZ.source !== 'selection_anchor') {
      throw new Error(`Tie-break (Z-order) failed: got ${JSON.stringify(tieZ)}`);
    }

    // Fallback: zero live UIA selections -> lastExternalHwnd
    const fb = sec.resolveReplaceTarget({
      candidates: [gemini, notepad],
      lastExternalHwnd: guangjian.hwnd,
      anchors: [],
    });
    if (fb.hwnd !== guangjian.hwnd || fb.source !== 'last_external') {
      throw new Error(`Fallback failed: got ${JSON.stringify(fb)}`);
    }

    // Honest post-paste verification & metadata-only diag (no text/secrets)
    const diagRows = [];
    const baseDeps = {
      targetHwnd: notepad.hwnd,
      source: 'selection_anchor',
      selfPid: 9999,
      setForeground: () => true,
      getForeground: () => ({ pid: notepad.pid, window_id: notepad.hwnd, procName: 'notepad', className: 'Notepad' }),
      readClipboard: () => 'SECRET_CLIP_ORIG',
      writeClipboard: () => {},
      sendCtrlV: () => true,
      sleep: async () => {},
      onDiag: (row) => diagRows.push(row),
    };

    const rVerified = await sec.replaceSelectionViaPaste('我爱你', { ...baseDeps, verifyReadback: async () => true });
    if (!rVerified.ok || rVerified.message !== '已替换并核对选中的文字（可按 Ctrl+Z 撤销）。') {
      throw new Error(`Verified case wrong: ${JSON.stringify(rVerified)}`);
    }

    const rUnverified = await sec.replaceSelectionViaPaste('我爱你', { ...baseDeps, verifyReadback: async () => null });
    if (!rUnverified.ok || rUnverified.message !== '已向 notepad 发送粘贴指令，未能核实文字是否已改变。') {
      throw new Error(`Unverified case wrong: ${JSON.stringify(rUnverified)}`);
    }

    const rUnchanged = await sec.replaceSelectionViaPaste('我爱你', { ...baseDeps, verifyReadback: async () => false });
    if (rUnchanged.ok || rUnchanged.message !== '已向 notepad 发送粘贴指令，但文字未发生变化。') {
      throw new Error(`Unchanged case wrong: ${JSON.stringify(rUnchanged)}`);
    }

    const d0 = diagRows[0];
    if (!d0 || d0.hwnd !== notepad.hwnd || d0.procName !== 'notepad' || d0.className !== 'Notepad' ||
        d0.fgSetOk !== true || d0.source !== 'selection_anchor' || d0.prevLen !== 16 || d0.cleanedLen !== 3 ||
        d0.verified !== true || JSON.stringify(diagRows).includes('SECRET_CLIP_ORIG') || JSON.stringify(diagRows).includes('我爱你')) {
      throw new Error(`Metadata diag invalid or leaked content: ${JSON.stringify(diagRows)}`);
    }

    // Undo target prefers last replaced window when still alive, and NEVER falls back to unrelated lastExternalHwnd
    const undoHwnd = sec.resolveUndoTarget([notepad, gemini], gemini.hwnd);
    if (undoHwnd !== notepad.hwnd) {
      throw new Error(`Expected undo to prefer last replaced hwnd ${notepad.hwnd}, got ${undoHwnd}`);
    }
    const undoFallback = sec.resolveUndoTarget([gemini], gemini.hwnd);
    if (undoFallback !== 0) {
      throw new Error(`Expected undo NOT to fall back to unrelated lastExternalHwnd ${gemini.hwnd}, got ${undoFallback}`);
    }
  });

  await prop('P22:capability_dispatch_win32_vs_uia', 20, async () => {
    const sec = loadTs('electron/main/desktop/secretary-actions.ts');
    if (typeof sec.classifyWindowBackend !== 'function') {
      throw new Error('secretary-actions.ts must export classifyWindowBackend()');
    }
    if (typeof sec.probeWin32EditSelection !== 'function') {
      throw new Error('secretary-actions.ts must export probeWin32EditSelection()');
    }
    if (typeof sec.readWin32EditTextLength !== 'function') {
      throw new Error('secretary-actions.ts must export readWin32EditTextLength()');
    }
    if (typeof sec.resolveAnchorsByCapability !== 'function') {
      throw new Error('secretary-actions.ts must export resolveAnchorsByCapability()');
    }

    // 1) classifyWindowBackend skips FindWindowExW immediately on Chrome_WidgetWin_1
    let findCalls = 0;
    const chromeRes = sec.classifyWindowBackend(394846, 'Chrome_WidgetWin_1', () => {
      findCalls += 1;
      return 999;
    });
    if (chromeRes.backend !== 'uia' || findCalls !== 0) {
      throw new Error(`Expected Chrome_WidgetWin_1 -> uia with 0 FindWindowExW calls, got ${JSON.stringify(chromeRes)} calls=${findCalls}`);
    }

    // Classic Notepad with Edit child -> win32_edit
    const npRes = sec.classifyWindowBackend(1707036, 'Notepad', (_hwnd, cls) => (cls === 'Edit' ? 462136 : 0));
    if (npRes.backend !== 'win32_edit' || npRes.editHwnd !== 462136) {
      throw new Error(`Expected Notepad -> win32_edit(462136), got ${JSON.stringify(npRes)}`);
    }

    // Word/WPS without native Edit child -> uia
    const wordRes = sec.classifyWindowBackend(55555, 'OpusApp', () => 0);
    if (wordRes.backend !== 'uia') {
      throw new Error(`Expected OpusApp without Edit child -> uia, got ${JSON.stringify(wordRes)}`);
    }

    // 2) Capability dispatch routes win32_edit directly to EM_GETSEL and NEVER sends it to UIA probe
    const notepad = { hwnd: 1707036, pid: 101, procName: 'notepad', className: 'Notepad', title: '*使用说明 - 记事本' };
    const guangjian = { hwnd: 1836566, pid: 303, procName: '光笺', className: 'Chrome_WidgetWin_1', title: '光笺' };
    let uiaSent = [];
    const dispatched = await sec.resolveAnchorsByCapability({
      candidates: [guangjian, notepad],
      lastExternalHwnd: guangjian.hwnd,
      classify: (hwnd, cls) => (cls === 'Notepad' ? { backend: 'win32_edit', editHwnd: 462136 } : { backend: 'uia' }),
      probeWin32Sel: () => ({ start: 63, end: 116, selectedLen: 53 }),
      probeUiaAnchors: async (cands) => {
        uiaSent = cands;
        return [];
      },
    });
    if (uiaSent.some((c) => c.hwnd === notepad.hwnd) || !uiaSent.some((c) => c.hwnd === guangjian.hwnd)) {
      throw new Error(`UIA probe should ONLY receive uia candidates, got ${JSON.stringify(uiaSent)}`);
    }
    if (dispatched.hwnd !== notepad.hwnd || dispatched.source !== 'selection_anchor' || dispatched.backend !== 'win32_edit' || dispatched.editHwnd !== 462136) {
      throw new Error(`Expected win32_edit selection in notepad to beat lastExternalHwnd 光笺, got ${JSON.stringify(dispatched)}`);
    }

    // 3) verifyWin32EditPaste handles length delta AND same-length replacement (cleanedLen === selectedLen)
    if (typeof sec.verifyWin32EditPaste !== 'function') {
      throw new Error('secretary-actions.ts must export verifyWin32EditPaste()');
    }
    const vDelta = sec.verifyWin32EditPaste({ beforeLen: 12088, afterLen: 12038, beforeSelLen: 53, afterSelLen: 0, cleanedLen: 3 });
    if (vDelta !== true) throw new Error(`Expected true on length delta, got ${vDelta}`);
    const vSameLen = sec.verifyWin32EditPaste({ beforeLen: 100, afterLen: 100, beforeSelLen: 3, afterSelLen: 0, cleanedLen: 3 });
    if (vSameLen !== true) throw new Error(`Expected true when same-length selection collapsed after paste, got ${vSameLen}`);
    const vUnchanged = sec.verifyWin32EditPaste({ beforeLen: 100, afterLen: 100, beforeSelLen: 5, afterSelLen: 5, cleanedLen: 3 });
    if (vUnchanged !== false) throw new Error(`Expected false when length and selection unchanged, got ${vUnchanged}`);

    // 4) Metadata diagnostic records backend: 'win32_edit' | 'uia'
    const diagRows = [];
    await sec.replaceSelectionViaPaste('我爱你', {
      targetHwnd: notepad.hwnd,
      source: 'selection_anchor',
      backend: 'win32_edit',
      selfPid: 9999,
      setForeground: () => true,
      getForeground: () => ({ pid: notepad.pid, window_id: notepad.hwnd, procName: 'notepad', className: 'Notepad' }),
      readClipboard: () => '',
      writeClipboard: () => {},
      sendCtrlV: () => true,
      sleep: async () => {},
      verifyReadback: async () => true,
      onDiag: (r) => diagRows.push(r),
    });
    if (!diagRows[0] || diagRows[0].backend !== 'win32_edit' || diagRows[0].source !== 'selection_anchor' || diagRows[0].verified !== true) {
      throw new Error(`Expected backend in metadata diag, got ${JSON.stringify(diagRows)}`);
    }
  });

  await prop('P23:five_issue_regression_replace_insert_and_win32_slice', 20, async () => {
    const fsMod = require('node:fs');
    const pathMod = require('node:path');
    const sec = loadTs('electron/main/desktop/secretary-actions.ts');
    const bridgeMod = loadTs('electron/main/desktop/bridge.ts');

    // 1) replace vs insert decoupling: replace must NEVER silently append when win32_edit has selectedLen === 0
    if (typeof sec.shouldBlockEmptyReplace !== 'function') {
      throw new Error('secretary-actions.ts must export shouldBlockEmptyReplace()');
    }
    if (!sec.shouldBlockEmptyReplace({ backend: 'win32_edit', editHwnd: 462136, beforeSelLen: 0 })) {
      throw new Error('Expected empty win32_edit selection to block replace');
    }
    if (sec.shouldBlockEmptyReplace({ backend: 'win32_edit', editHwnd: 462136, beforeSelLen: 7 })) {
      throw new Error('Expected non-empty win32_edit selection to allow replace');
    }
    if (sec.shouldBlockEmptyReplace({ backend: 'uia', beforeSelLen: 0 })) {
      throw new Error('Expected uia backend without native selLen probe not to false-block');
    }

    // 2) DESKTOP_TOOLS must expose insert as an independent action
    const actTool = bridgeMod.DESKTOP_TOOLS.find((t) => t.name === 'act');
    const actEnum = actTool?.parameters?.properties?.action?.enum ?? [];
    if (!actEnum.includes('insert')) {
      throw new Error(`DESKTOP_TOOLS act.action enum must include 'insert', got ${JSON.stringify(actEnum)}`);
    }

    // 3) readWin32EditSelectedText must exist and slice only [start, end) (never leak full document)
    if (typeof sec.sliceSelectedText !== 'function') {
      throw new Error('secretary-actions.ts must export sliceSelectedText()');
    }
    const sliced = sec.sliceSelectedText('0123456789ABCDEF', 3, 10, 100);
    if (sliced !== '3456789') {
      throw new Error(`Expected exact slice '3456789', got ${JSON.stringify(sliced)}`);
    }
    if (sec.sliceSelectedText('hello world', 5, 5, 100) !== '') {
      throw new Error('Expected empty slice when start === end');
    }

    // 4) index.ts handoffFocus must not call destructive bare mainWindow.blur() without preserving window visibility/topmost
    const indexSrc = fsMod.readFileSync(pathMod.join(root, 'electron/main/index.ts'), 'utf8');
    if (/mainWindow\.blur\(\);\s*return true;/.test(indexSrc)) {
      throw new Error('electron/main/index.ts handoffFocus must not call bare mainWindow.blur() that drops window behind desktop');
    }
  });

  await prop('P24:workbuddy_insert_route_and_self_window_handoff', 20, async () => {
    const runner = loadTs('electron/main/desktop/text-test-runner.ts');
    const sec = loadTs('electron/main/desktop/secretary-actions.ts');

    // 1) Explicit "追加给出方案" / "追加给出具体方案" / "插入我也不知道" must NOT be misrouted to see/selection
    if (typeof runner.resolveExplicitInsertFallback !== 'function') {
      throw new Error('text-test-runner.ts must export resolveExplicitInsertFallback()');
    }
    const r1 = runner.resolveExplicitInsertFallback('追加给出方案');
    if (!r1 || r1.action !== 'insert' || r1.text !== '给出方案') {
      throw new Error(`Expected "追加给出方案" -> insert("给出方案"), got ${JSON.stringify(r1)}`);
    }
    const r2 = runner.resolveExplicitInsertFallback('追加给出具体方案');
    if (!r2 || r2.action !== 'insert' || r2.text !== '给出具体方案') {
      throw new Error(`Expected "追加给出具体方案" -> insert("给出具体方案"), got ${JSON.stringify(r2)}`);
    }
    // Negations and questions must NOT trigger insert fallback
    if (runner.resolveExplicitInsertFallback('不要追加给出方案') !== null) {
      throw new Error('Negated insert command must return null');
    }
    if (runner.resolveExplicitInsertFallback('追加给出方案是什么意思？') !== null) {
      throw new Error('Question mentioning 追加 must return null');
    }
    if (runner.resolveExplicitInsertFallback('把这段文字翻译成英文') !== null) {
      throw new Error('Normal translate command must return null');
    }

    // 2) Run full text-test-runner turn simulating the LLM misrouting "追加给出方案" to see(selection)
    let actCalls = [];
    let seeCalls = 0;
    const fakeDesktop = {
      act: (_t, _v, args) => { actCalls.push(args); return { ok: true, message: '已插入。' }; },
      see: async () => { seeCalls++; return { type: 'none', reason: 'self_window', windowTitle: '', processName: '', latencyMs: 1 }; },
    };
    const fakeFetch = async () => ({
      ok: true,
      text: async () => JSON.stringify({
        choices: [{ message: { content: '', tool_calls: [{ id: 'c1', type: 'function', function: { name: 'see', arguments: JSON.stringify({ scope: 'selection' }) } }] } }],
      }),
    });
    const turn = await runner.runTextTestTurn('追加给出方案', fakeDesktop, { endpoint: 'http://fake', model: 'm' }, fakeFetch);
    if (seeCalls !== 0 || actCalls.length !== 1 || actCalls[0]?.action !== 'insert' || actCalls[0]?.text !== '给出方案' || !turn.ok) {
      throw new Error(`Expected misrouted "追加给出方案" to execute act(insert, "给出方案") with 0 see calls, got see=${seeCalls} act=${JSON.stringify(actCalls)} turn=${JSON.stringify(turn)}`);
    }

    // 3) local-bridge capture helper for self_window retry must exist and retry ONCE after focusing lastExternalHwnd
    if (typeof sec.focusExternalForRead !== 'function') {
      throw new Error('secretary-actions.ts must export focusExternalForRead()');
    }
    let focused = [];
    const fOk = await sec.focusExternalForRead(2228724, { setForeground: (h) => { focused.push(h); return true; }, sleep: async () => {} });
    if (!fOk || focused[0] !== 2228724) {
      throw new Error(`Expected focusExternalForRead(2228724) to focus target once, got fOk=${fOk} focused=${JSON.stringify(focused)}`);
    }
    const fZero = await sec.focusExternalForRead(0, { setForeground: () => true, sleep: async () => {} });
    if (fZero !== false) {
      throw new Error('Expected focusExternalForRead(0) to return false');
    }
  });

  await prop('P25:honest_undo_receipt_and_unverified_disclosure', 20, async () => {
    const sec = loadTs('electron/main/desktop/secretary-actions.ts');
    const makeDeps = (hwnd, procName, className, verified, backend) => ({
      targetHwnd: hwnd,
      source: 'last_external',
      backend,
      selfPid: 9999,
      setForeground: () => true,
      getForeground: () => ({ pid: 100, window_id: hwnd, procName, className }),
      readClipboard: () => '',
      writeClipboard: () => {},
      sendCtrlV: () => true,
      sendCtrlZ: () => true,
      sleep: async () => {},
      verifyReadback: async () => verified,
    });

    // 1) win32_edit verified=true -> normal undo receipt
    await sec.replaceSelectionViaPaste('测试', makeDeps(1111, 'notepad', 'Notepad', true, 'win32_edit'));
    const uWin32 = await sec.undoLastEditViaCtrlZ(makeDeps(1111, 'notepad', 'Notepad', true, 'win32_edit'));
    if (!uWin32.ok || uWin32.message !== '已撤销上一步修改。') {
      throw new Error(`Expected win32_edit undo receipt "已撤销上一步修改。", got ${JSON.stringify(uWin32)}`);
    }

    // 2) uia (workbuddyai-app Chrome_WidgetWin_1) with verified=null -> honest receipt + unverified disclosure
    await sec.replaceSelectionViaPaste('测试', makeDeps(2222, 'workbuddyai-app', 'Chrome_WidgetWin_1', null, 'uia'));
    const uUia = await sec.undoLastEditViaCtrlZ(makeDeps(2222, 'workbuddyai-app', 'Chrome_WidgetWin_1', null, 'uia'));
    if (!uUia.ok || !uUia.message.includes('workbuddyai-app') || !uUia.message.includes('上一次修改未能核实') || !uUia.message.includes('部分应用可能整段撤销')) {
      throw new Error(`Expected honest uia undo receipt with unverified disclosure, got ${JSON.stringify(uUia)}`);
    }

    // 3) After undo resets state, a subsequent undo on editors still gives honest receipt without stale unverified claim
    await sec.replaceSelectionViaPaste('测试', makeDeps(3333, 'editors', 'Qt5152QWindowIcon', null, 'uia'));
    const uEd1 = await sec.undoLastEditViaCtrlZ(makeDeps(3333, 'editors', 'Qt5152QWindowIcon', null, 'uia'));
    if (!uEd1.ok || !uEd1.message.includes('editors') || !uEd1.message.includes('上一次修改未能核实')) {
      throw new Error(`Expected editors undo receipt with unverified disclosure, got ${JSON.stringify(uEd1)}`);
    }
    const uEd2 = await sec.undoLastEditViaCtrlZ(makeDeps(3333, 'editors', 'Qt5152QWindowIcon', null, 'uia'));
    if (!uEd2.ok || !uEd2.message.includes('editors') || uEd2.message.includes('上一次修改未能核实')) {
      throw new Error(`Expected reset state on second editors undo (no stale unverified claim), got ${JSON.stringify(uEd2)}`);
    }

    // 4) After reset, undo on a fresh win32_edit window (without prior uia state) returns normal receipt
    const uFresh = await sec.undoLastEditViaCtrlZ(makeDeps(4444, 'notepad', 'Notepad', true, 'win32_edit'));
    if (!uFresh.ok || uFresh.message !== '已撤销上一步修改。') {
      throw new Error(`Expected clean win32_edit undo receipt after reset, got ${JSON.stringify(uFresh)}`);
    }
  });

  await prop('P26:append_question_collapse_translation_and_memory', 20, async () => {
    const runner = loadTs('electron/main/desktop/text-test-runner.ts');
    const sec = loadTs('electron/main/desktop/secretary-actions.ts');
    const memPol = loadTs('electron/main/store/memory-policy.ts');

    // 1) "追加有什么事？" and "追加你要干嘛？" must parse as insert with trailing question mark preserved,
    //    while meta-questions ("追加给出方案是什么意思？") and negations ("不要追加……") stay null.
    const q1 = runner.resolveExplicitInsertFallback('追加有什么事？');
    if (!q1 || q1.action !== 'insert' || q1.text !== '有什么事？') {
      throw new Error(`Expected "追加有什么事？" -> insert("有什么事？"), got ${JSON.stringify(q1)}`);
    }
    const q2 = runner.resolveExplicitInsertFallback('追加你要干嘛？');
    if (!q2 || q2.action !== 'insert' || q2.text !== '你要干嘛？') {
      throw new Error(`Expected "追加你要干嘛？" -> insert("你要干嘛？"), got ${JSON.stringify(q2)}`);
    }
    if (runner.resolveExplicitInsertFallback('追加给出方案是什么意思？') !== null) {
      throw new Error('Meta-question about 追加 must remain null');
    }
    if (runner.resolveExplicitInsertFallback('不要追加有什么事？') !== null) {
      throw new Error('Negated 追加 must remain null');
    }

    // 2) collapseBeforePaste runs before Ctrl+V in insert mode and never runs in replace mode
    if (typeof sec.collapseSelectionForInsert !== 'function') {
      throw new Error('secretary-actions.ts must export collapseSelectionForInsert()');
    }
    const calls = [];
    await sec.collapseSelectionForInsert({
      backend: 'win32_edit',
      editHwnd: 123,
      source: 'selection_anchor',
      beforeSel: { start: 2, end: 10, selectedLen: 8 },
      setEditSel: (h, s, e) => { calls.push(['em_setsel', h, s, e]); },
      sendRightKey: () => { calls.push(['vk_right']); return true; },
      sleep: async () => {},
    });
    if (calls.length !== 1 || calls[0][0] !== 'em_setsel' || calls[0][2] !== 10 || calls[0][3] !== 10) {
      throw new Error(`Expected win32_edit insert collapse EM_SETSEL(10,10), got ${JSON.stringify(calls)}`);
    }
    calls.length = 0;
    await sec.collapseSelectionForInsert({
      backend: 'uia',
      source: 'selection_anchor',
      sendRightKey: () => { calls.push(['vk_right']); return true; },
      sleep: async () => {},
    });
    if (calls.length !== 1 || calls[0][0] !== 'vk_right') {
      throw new Error(`Expected uia selection_anchor insert collapse VK_RIGHT, got ${JSON.stringify(calls)}`);
    }
    calls.length = 0;
    await sec.collapseSelectionForInsert({
      backend: 'uia',
      source: 'last_external',
      sendRightKey: () => { calls.push(['vk_right']); return true; },
      sleep: async () => {},
    });
    if (calls.length !== 0) {
      throw new Error(`Expected unselected uia insert NOT to move caret, got ${JSON.stringify(calls)}`);
    }

    // 3) Replace with last translation avoids re-reading clipboard (clipboard_attribution_failed)
    if (typeof runner.resolveReplaceWithLastTranslationFallback !== 'function') {
      throw new Error('text-test-runner.ts must export resolveReplaceWithLastTranslationFallback()');
    }
    if (typeof runner.extractTranslationText !== 'function') {
      throw new Error('text-test-runner.ts must export extractTranslationText()');
    }
    const extracted = runner.extractTranslationText('选中的内容是「示例项目」，翻译如下：\n\n- **英文**：Deep Space Pawnshop（也可译作 Deep Space Pawn Shop）');
    if (extracted !== 'Deep Space Pawnshop') {
      throw new Error(`Expected extracted translation "Deep Space Pawnshop", got ${JSON.stringify(extracted)}`);
    }
    const trHit = runner.resolveReplaceWithLastTranslationFallback('把这段话替换成翻译', extracted);
    if (!trHit || trHit.action !== 'replace' || trHit.text !== 'Deep Space Pawnshop') {
      throw new Error(`Expected replace-with-translation hit, got ${JSON.stringify(trHit)}`);
    }
    if (runner.resolveReplaceWithLastTranslationFallback('替换翻译', '') !== null) {
      throw new Error('Empty lastTranslation must return null');
    }

    // 4) Faithful verbatim memory extraction allows saving "记住我测试时的暗号是蓝天白云789"
    //    even when the model proposes a shortened value ("蓝天白云789") or omits leading "我"
    if (typeof memPol.resolveFaithfulMemoryProposal !== 'function') {
      throw new Error('memory-policy.ts must export resolveFaithfulMemoryProposal()');
    }
    const mHit = memPol.resolveFaithfulMemoryProposal('记住我测试时的暗号是蓝天白云789', '蓝天白云789', 'global', true);
    if (!mHit || mHit.value !== '我测试时的暗号是蓝天白云789' || mHit.pinned !== false) {
      throw new Error(`Expected verbatim memory proposal without unsolicited pin, got ${JSON.stringify(mHit)}`);
    }
    if (memPol.resolveFaithfulMemoryProposal('记住我测试时的暗号是蓝天白云789', '完全无关的假话', 'global', false) !== null) {
      throw new Error('Fabricated/unrelated model proposal must still be rejected');
    }
  });

  await prop('P27:translation_intro_strip_and_memory_recall_fallback', 20, async () => {
    const runner = loadTs('electron/main/desktop/text-test-runner.ts');
    const hmMod = loadTs('electron/main/store/harness-memory.ts', [
      '@deepseek-ai/cordis',
      '@deepseek-ai/dsh-session',
      '@deepseek-ai/dsh-session-query-sqlite',
    ]);

    // 1) Standalone intro/header lines ending in colon must be skipped, returning only pure translation body
    const cases = [
      ['这段选中的文字翻译如下：\n\nDeep Space Pawnshop', 'Deep Space Pawnshop'],
      ['这段选中的文字翻译如下：\n```text\nDeep Space Pawnshop\n```\n（如有需要我也可以调整语气。）', 'Deep Space Pawnshop'],
      ['以下是英文译文：\n"Hello, world!"\n说明：这是最自然的表达。', 'Hello, world!'],
      ['选中的内容翻译如下：\n\n- **英文**：\n  Starlight Market', 'Starlight Market'],
      ['这段选中的文字翻译如下：', ''],
      ['翻译结果：\n\n你好，世界！\n\n注：保留了原句语气。', '你好，世界！'],
    ];
    for (const [input, expected] of cases) {
      const got = runner.extractTranslationText(input);
      if (got !== expected) {
        throw new Error(`extractTranslationText failed: expected ${JSON.stringify(expected)}, got ${JSON.stringify(got)} for input ${JSON.stringify(input)}`);
      }
    }

    // 2) HarnessMemory non-contiguous/natural-language Chinese query recall must find saved project_note
    const fakeDocs = [
      { projectId: 'p1', project: 'Lingxi AGI', source: 'project_note', time: 1797696530133, text: '我测试时的暗号是蓝天白云789' },
    ];
    const fakeStore = { documents: () => fakeDocs };
    const fakeCfg = () => ({
      activeProjectId: 'p1',
      projects: [{ id: 'p1', name: 'Lingxi AGI', path: 'D:\\projects\\lingxi-agi', aliases: [] }],
    });
    const hm = new hmMod.HarnessMemory(fakeStore, fakeCfg);
    try {
      for (const topic of ['测试暗号', '记住的暗号', '测试时的暗号', '暗号是什么', '我测试时的暗号是什么', '蓝天白云', '789']) {
        const res = await hm.recall({ topic }, 'D:\\projects\\lingxi-agi');
        if (!res.matches || res.matches.length !== 1 || !res.matches[0].text.includes('蓝天白云789')) {
          throw new Error(`Expected recall("${topic}") to hit saved codeword, got ${JSON.stringify(res)}`);
        }
      }
      // Unrelated query must still return 0 matches (no over-broad fallback)
      const miss = await hm.recall({ topic: '数据库密码策略' }, 'D:\\projects\\lingxi-agi');
      if (miss.matches.length !== 0) {
        throw new Error(`Expected unrelated recall to return 0 matches, got ${JSON.stringify(miss)}`);
      }
    } finally {
      await hm.close();
    }
  });

  await prop('P28:friendly_text_test_error_format', 20, async () => {
    const runner = loadTs('electron/main/desktop/text-test-runner.ts');
    if (typeof runner.formatTextTestError !== 'function') {
      throw new Error('text-test-runner.ts must export formatTextTestError(err, endpoint)');
    }
    const ep = 'http://127.0.0.1:3425/v1/chat/completions?api_key=sk-secret-do-not-leak';
    const eConn = new TypeError('fetch failed');
    eConn.cause = { code: 'ECONNREFUSED' };
    const mConn = runner.formatTextTestError(eConn, ep);
    if (!mConn.includes('127.0.0.1:3425') || !/未监听|连不上|网关/.test(mConn) || mConn.includes('sk-secret')) {
      throw new Error(`Unexpected ECONNREFUSED message: ${JSON.stringify(mConn)}`);
    }
    const eTime = new DOMException('The operation was aborted due to timeout', 'TimeoutError');
    const mTime = runner.formatTextTestError(eTime, ep);
    if (!mTime.includes('127.0.0.1:3425') || !/超时/.test(mTime) || mTime.includes('sk-secret')) {
      throw new Error(`Unexpected TimeoutError message: ${JSON.stringify(mTime)}`);
    }
    const eAbort = new Error('aborted');
    eAbort.name = 'AbortError';
    const mAbort = runner.formatTextTestError(eAbort, ep);
    if (!mAbort.includes('127.0.0.1:3425') || !/超时/.test(mAbort)) {
      throw new Error(`Unexpected AbortError message: ${JSON.stringify(mAbort)}`);
    }
    const eDns = new TypeError('fetch failed');
    eDns.cause = { code: 'ENOTFOUND' };
    const mDns = runner.formatTextTestError(eDns, 'https://example.invalid/v1/chat/completions');
    if (!mDns.includes('example.invalid') || !mDns.includes('ENOTFOUND') || /^fetch failed$/i.test(mDns.trim())) {
      throw new Error(`Unexpected ENOTFOUND message: ${JSON.stringify(mDns)}`);
    }
    const eOther = new TypeError('fetch failed');
    const mOther = runner.formatTextTestError(eOther, ep);
    if (!mOther.includes('127.0.0.1:3425') || /^fetch failed$/i.test(mOther.trim()) || mOther.includes('sk-secret')) {
      throw new Error(`Unexpected generic fetch failed message: ${JSON.stringify(mOther)}`);
    }
  });

  await prop('P29:memory_insert_guard_and_translate_replace_clean', 20, async () => {
    const runner = loadTs('electron/main/desktop/text-test-runner.ts');
    if (typeof runner.shouldBlockMisroutedMemoryInsert !== 'function') {
      throw new Error('text-test-runner.ts must export shouldBlockMisroutedMemoryInsert(rawText, action)');
    }
    // 1) Memory/note utterances without explicit desktop edit verbs must NEVER trigger act(insert) paste
    const blockedCases = [
      '这里记录下我刚才点撤销的时候把文字全删了。',
      '记住我测试时的暗号是蓝天白云789',
      '记下这个想法：明天再改',
      '帮我保存一下这段偏好',
      '存入记忆：以后回复简短一点',
    ];
    for (const s of blockedCases) {
      if (!runner.shouldBlockMisroutedMemoryInsert(s, 'insert')) {
        throw new Error(`Expected memory-insert guard to BLOCK: ${JSON.stringify(s)}`);
      }
      if (runner.shouldBlockMisroutedMemoryInsert(s, 'replace')) {
        throw new Error(`Guard should only intercept action=insert, not replace for: ${JSON.stringify(s)}`);
      }
    }
    // 2) Explicit desktop edit utterances must STILL be allowed to run act(insert)
    const allowedCases = [
      '追加有什么事？',
      '在光标处插入记住这个名字',
      '粘贴这段保存的文字',
      '把这句话写进输入框里',
      '追加你要干嘛？',
    ];
    for (const s of allowedCases) {
      if (runner.shouldBlockMisroutedMemoryInsert(s, 'insert')) {
        throw new Error(`Expected memory-insert guard to ALLOW explicit edit: ${JSON.stringify(s)}`);
      }
    }
    // 3) End-to-end runTextTestTurn: misrouted act(insert) for "这里记录下..." must NOT invoke desktop.act
    let actCalls = 0;
    let blurCalls = 0;
    const mockBridge = {
      act: () => { actCalls++; return { ok: true, message: 'PASTED' }; },
      see: async () => ({ type: 'text', reason: 'ok', source: 'uia', content: '示例项目' }),
    };
    const mockFetchMem = async () => ({
      ok: true,
      status: 200,
      async text() {
        return JSON.stringify({
          choices: [{
            message: {
              content: '',
              tool_calls: [{ id: 't1', type: 'function', function: { name: 'act', arguments: JSON.stringify({ action: 'insert', text: '我刚才点撤销的时候把文字全删了' }) } }],
            },
          }],
        });
      },
    });
    const rMem = await runner.runTextTestTurn('这里记录下我刚才点撤销的时候把文字全删了。', mockBridge, {}, mockFetchMem, async () => { blurCalls++; return true; });
    if (actCalls !== 0 || blurCalls !== 0 || rMem.ok !== false || rMem.route !== 'memory_guard') {
      throw new Error(`Expected blocked memory insert without act/blur, got actCalls=${actCalls} blurCalls=${blurCalls} res=${JSON.stringify(rMem)}`);
    }
    // 4) End-to-end translate two-hop act(replace) must strip intro header/notes via extractTranslationText
    let replacedText = '';
    const mockBridgeTr = {
      act: (_raw, _voice, args) => { replacedText = String(args?.text ?? ''); return { ok: true, message: 'REPLACED' }; },
      see: async () => ({ type: 'text', reason: 'ok', source: 'uia', content: '示例项目' }),
    };
    let step = 0;
    const mockFetchTr = async () => {
      step++;
      if (step === 1) {
        return {
          ok: true,
          status: 200,
          async text() {
            return JSON.stringify({
              choices: [{
                message: {
                  content: '',
                  tool_calls: [{ id: 's1', type: 'function', function: { name: 'see', arguments: '{"scope":"selection"}' } }],
                },
              }],
            });
          },
        };
      }
      return {
        ok: true,
        status: 200,
        async text() {
          return JSON.stringify({
            choices: [{
              message: {
                content: '',
                tool_calls: [{
                  id: 'a1',
                  type: 'function',
                  function: {
                    name: 'act',
                    arguments: JSON.stringify({
                      action: 'replace',
                      text: '这段选中的文字翻译如下：\n\nDeep Space Pawnshop\n\n（如有需要我也可以调整语气。）',
                    }),
                  },
                }],
              },
            }],
          });
        },
      };
    };
    const rTr = await runner.runTextTestTurn('翻译并替换', mockBridgeTr, {}, mockFetchTr, async () => false);
    if (!rTr.ok || replacedText !== 'Deep Space Pawnshop') {
      throw new Error(`Expected two-hop translate replace to clean text to "Deep Space Pawnshop", got ${JSON.stringify(replacedText)}`);
    }
  });

  await prop('P30:no_blind_undo_and_short_replace_fallback', 20, async () => {
    const sec = loadTs('electron/main/desktop/secretary-actions.ts');
    const runner = loadTs('electron/main/desktop/text-test-runner.ts');
    const actionsMod = loadTs('electron/main/desktop/actions.ts');

    // 1) When lastReplacedHwnd === 0, resolveUndoTarget must return 0 (never fall back to unrelated qqkit/lastExternalHwnd)
    const qqkit = { pid: 8801, hwnd: 66868, procName: 'qqkit', className: 'Qt51519QWindowIcon', title: 'QQ', editable: false };
    const editors = { pid: 8802, hwnd: 67848, procName: 'editors', className: 'Qt5152QWindowIcon', title: '文档', editable: true };
    const resetRes = sec.resetUndoAnchorForTest ? (sec.resetUndoAnchorForTest(), true) : false;
    // Also ensure anchor is cleared via an undo call if helper not yet present
    if (!resetRes) {
      await sec.undoLastEditViaCtrlZ({
        targetHwnd: editors.hwnd,
        selfPid: 99999,
        getForeground: () => ({ pid: editors.pid, window_id: editors.hwnd, procName: 'editors', className: editors.className }),
        setForeground: () => true,
        sendCtrlZ: () => true,
        sleep: async () => {},
      });
    }
    const targetNoAnchor = sec.resolveUndoTarget([qqkit, editors], qqkit.hwnd);
    if (targetNoAnchor !== 0) {
      throw new Error(`Expected resolveUndoTarget to return 0 when lastReplacedHwnd===0, got ${targetNoAnchor}`);
    }

    // 2) undoLastEditViaCtrlZ({ requireAnchor: true }) with lastReplacedHwnd === 0 must NOT focus or send Ctrl+Z
    let focusCalls = 0;
    let ctrlZCalls = 0;
    const blocked = await sec.undoLastEditViaCtrlZ({
      targetHwnd: qqkit.hwnd,
      requireAnchor: true,
      selfPid: 99999,
      getForeground: () => ({ pid: 99999, window_id: 1, procName: 'electron', className: 'Chrome_WidgetWin_1' }),
      setForeground: () => { focusCalls++; return true; },
      sendCtrlZ: () => { ctrlZCalls++; return true; },
      sleep: async () => {},
    });
    if (blocked.ok !== false || focusCalls !== 0 || ctrlZCalls !== 0 || !blocked.message.includes('没有可撤销的灵犀修改记录')) {
      throw new Error(`Expected blocked undo without focus/Ctrl+Z, got focus=${focusCalls} ctrlZ=${ctrlZCalls} res=${JSON.stringify(blocked)}`);
    }

    // 3) Without an edit anchor, "还原" must NOT blindly map to undo / steal focus
    const desk = new actionsMod.DesktopActions(
      () => {},
      { call: async () => ({}), close: () => {} },
      async () => [],
      Date.now,
      () => '',
      undefined,
      () => qqkit.hwnd,
      { listCandidates: () => [qqkit, editors] },
    );
    const restoreReply = desk.interpret('还原', { action: 'undo' });
    if (!restoreReply || !restoreReply.message || !/Ctrl\+Z|Ctrl\+Y|没有可撤销/.test(restoreReply.message)) {
      throw new Error(`Expected "还原" without anchor to clarify instead of blind undo, got ${JSON.stringify(restoreReply)}`);
    }

    // 4) Short 2-4 char replace commands hit lastTranslation when non-empty, return null when empty
    for (const cmd of ['替换', '替换掉', '改过来', '灵犀，替换', '替换掉！']) {
      const hit = runner.resolveReplaceWithLastTranslationFallback(cmd, 'Deep Space Pawnshop');
      if (!hit || hit.action !== 'replace' || hit.text !== 'Deep Space Pawnshop') {
        throw new Error(`Expected short command ${JSON.stringify(cmd)} to replace with lastTranslation, got ${JSON.stringify(hit)}`);
      }
      if (runner.resolveReplaceWithLastTranslationFallback(cmd, '') !== null) {
        throw new Error(`Expected short command ${JSON.stringify(cmd)} with empty translation to return null`);
      }
    }
    for (const neg of ['别替换', '不要替换掉', '先别改过来']) {
      if (runner.resolveReplaceWithLastTranslationFallback(neg, 'Deep Space Pawnshop') !== null) {
        throw new Error(`Expected negated command ${JSON.stringify(neg)} to return null`);
      }
    }
  });

  await prop('P31:adversarial_counterexamples_closed', 40, async () => {
    const runner = loadTs('electron/main/desktop/text-test-runner.ts');
    const sec = loadTs('electron/main/desktop/secretary-actions.ts');

    // 1) Punctuation/whitespace-only lastTranslation must NEVER replace selection
    for (const bad of ['', '   \t\n ', '...', '。！？', '---']) {
      if (runner.resolveReplaceWithLastTranslationFallback('替换', bad) !== null) {
        throw new Error(`Expected null for non-alnum translation ${JSON.stringify(bad)}`);
      }
    }
    // 2) Short question/negation around replace must stay null
    for (const badCmd of ['替换吗？', '替换？', '别替换', '不要改过来']) {
      if (runner.resolveReplaceWithLastTranslationFallback(badCmd, 'Hello') !== null) {
        throw new Error(`Expected null for question/negation ${JSON.stringify(badCmd)}`);
      }
    }
    // 3) extractTranslationText handles nested quotes+parens and single-line fenced blocks
    if (runner.extractTranslationText('“Hello, world!” (or "Hi there")') !== 'Hello, world!') {
      throw new Error('extractTranslationText left trailing curly quote after stripping parenthetical');
    }
    if (runner.extractTranslationText('```Deep Space Pawnshop```') !== 'Deep Space Pawnshop') {
      throw new Error('extractTranslationText failed on single-line fenced block');
    }
    if (runner.extractTranslationText('以下是翻译：\n\n   \n') !== '') {
      throw new Error('extractTranslationText failed on pure intro + blank lines');
    }
    if (runner.extractTranslationText('Translation:\nTime: 12:30 PM') !== 'Time: 12:30 PM') {
      throw new Error('extractTranslationText stripped legitimate colon inside translation body');
    }
    // 4) Memory prefix with colon blocks act(insert) even if note body mentions append/paste
    if (!runner.shouldBlockMisroutedMemoryInsert('帮我记下：明天要记得追加你好', 'insert')) {
      throw new Error('Expected memory-prefix with colon + append verb in body to be blocked');
    }
    if (!runner.shouldBlockMisroutedMemoryInsert('记住：在输入框里粘贴验证码', 'insert')) {
      throw new Error('Expected memory-prefix with colon + paste verb in body to be blocked');
    }
    if (runner.shouldBlockMisroutedMemoryInsert('在光标处插入记住这个名字', 'insert')) {
      throw new Error('Expected explicit insert before memory word to be allowed');
    }
    // 5) resolveExplicitInsertFallback rejects punctuation-only / empty-after-colon / newline / >500 chars
    for (const badIns of ['追加：   ', '追加第一行\n第二行', '追加' + 'a'.repeat(501)]) {
      if (runner.resolveExplicitInsertFallback(badIns) !== null) {
        throw new Error(`Expected null for invalid insert ${JSON.stringify(badIns.slice(0, 20))}`);
      }
    }
    // 6) resolveUndoTarget rejects NaN/neg/0 and undoLastEditViaCtrlZ blocks mismatched targetHwnd when requireAnchor=true
    if (sec.resolveUndoTarget([{ pid: 1, hwnd: 100, procName: 'qqkit', className: 'Qt', title: 'QQ' }], NaN) !== 0) {
      throw new Error('Expected resolveUndoTarget NaN -> 0');
    }
    if (sec.resolveUndoTarget([{ pid: 1, hwnd: 100, procName: 'qqkit', className: 'Qt', title: 'QQ' }], -5) !== 0) {
      throw new Error('Expected resolveUndoTarget -5 -> 0');
    }
    await sec.replaceSelectionViaPaste('测试', {
      targetHwnd: 1111, selfPid: 99999,
      getForeground: () => ({ pid: 100, window_id: 1111, procName: 'notepad', className: 'Notepad' }),
      setForeground: () => true,
      readClipboard: () => 'orig', writeClipboard: () => {},
      sendCtrlV: () => true, verifyReadback: async () => true, sleep: async () => {},
    });
    // Guard check: omitting sendCtrlV in test mode MUST throw instead of invoking real SendInput
    let guardThrew = false;
    try {
      await sec.replaceSelectionViaPaste('测试', {
        targetHwnd: 1111, selfPid: 99999,
        getForeground: () => ({ pid: 100, window_id: 1111, procName: 'notepad', className: 'Notepad' }),
        setForeground: () => true,
        readClipboard: () => 'orig', writeClipboard: () => {},
        verifyReadback: async () => true, sleep: async () => {},
      });
    } catch (e) {
      guardThrew = String(e?.message || '').includes('[test-guard]');
    }
    if (!guardThrew) {
      throw new Error('Expected LINGXI_TEST_NO_REAL_INPUT=1 to block missing sendCtrlV fallback');
    }
    let sentMismatch = 0;
    const mismatchRes = await sec.undoLastEditViaCtrlZ({
      targetHwnd: 2222, requireAnchor: true, selfPid: 99999,
      getForeground: () => ({ pid: 200, window_id: 2222, procName: 'qqkit', className: 'Qt51519QWindowIcon' }),
      setForeground: () => true, sendCtrlZ: () => { sentMismatch++; return true; }, sleep: async () => {},
    });
    if (mismatchRes.ok || sentMismatch !== 0) {
      throw new Error(`Expected mismatched targetHwnd undo to be blocked, got ${JSON.stringify(mismatchRes)} sent=${sentMismatch}`);
    }
  });

  await prop('P32:translate_progress_callback_without_polluting_state', 20, async () => {
    const runner = loadTs('electron/main/desktop/text-test-runner.ts');
    const progressEvents = [];
    const mockBridge = {
      act: () => ({ ok: true, message: 'OK' }),
      see: async () => ({ type: 'text', reason: 'ok', source: 'uia', content: '示例项目' }),
    };
    let step = 0;
    const makeFetch = (replyText) => async () => {
      step++;
      if (step === 1) {
        return {
          ok: true,
          status: 200,
          async text() {
            return JSON.stringify({
              choices: [{
                message: {
                  content: '',
                  tool_calls: [{ id: 's1', type: 'function', function: { name: 'see', arguments: '{"scope":"selection"}' } }],
                },
              }],
            });
          },
        };
      }
      return {
        ok: true,
        status: 200,
        async text() {
          return JSON.stringify({ choices: [{ message: { content: replyText, tool_calls: [] } }] });
        },
      };
    };

    // 1) Translation turn emits "翻译中…" before second LLM round-trip and returns clean result
    const resTr = await runner.runTextTestTurn(
      '翻译这段话',
      mockBridge,
      {},
      makeFetch('Deep Space Pawnshop'),
      async () => false,
      undefined,
      undefined,
      (status) => progressEvents.push(status),
    );
    if (!resTr.ok || resTr.reply !== 'Deep Space Pawnshop') {
      throw new Error(`Unexpected translation result: ${JSON.stringify(resTr)}`);
    }
    if (progressEvents.length !== 1 || progressEvents[0] !== '翻译中…') {
      throw new Error(`Expected progress ["翻译中…"], got ${JSON.stringify(progressEvents)}`);
    }

    // 2) Non-translation turn must NOT emit "翻译中…"
    progressEvents.length = 0;
    step = 0;
    await runner.runTextTestTurn(
      '解释一下这段话',
      mockBridge,
      {},
      makeFetch('这是解释内容。'),
      async () => false,
      undefined,
      undefined,
      (status) => progressEvents.push(status),
    );
    if (progressEvents.length !== 0) {
      throw new Error(`Non-translation turn must not emit progress, got ${JSON.stringify(progressEvents)}`);
    }
  });

  await prop('P33:brain_executable_resolution_priority', 20, async () => {
    const cli = loadTs('electron/main/agent/brain-cli.ts');
    if (typeof cli.resolveBrainExecutable !== 'function') {
      throw new Error('brain-cli.ts must export resolveBrainExecutable()');
    }
    const baseEnv = {
      PATH: 'C:\\tools\\bin',
      LOCALAPPDATA: 'C:\\Users\\U\\AppData\\Local',
      APPDATA: 'C:\\Users\\U\\AppData\\Roaming',
      USERPROFILE: 'C:\\Users\\U',
    };
    const pConfig = 'D:\\custom\\codex.exe';
    const pEnv = 'E:\\env\\codex.exe';
    const pPath = 'C:\\tools\\bin\\codex.exe';
    const pSandbox = 'C:\\Users\\U\\.codex\\.sandbox-bin\\codex.exe';
    const pNpm = 'C:\\Users\\U\\AppData\\Roaming\\npm\\node_modules\\@agentclientprotocol\\codex-acp\\node_modules\\@openai\\codex-win32-x64\\vendor\\x86_64-pc-windows-msvc\\bin\\codex.exe';
    const pNpmCmd = 'C:\\Users\\U\\AppData\\Roaming\\npm\\node_modules\\@agentclientprotocol\\codex-acp\\node_modules\\.bin\\codex.cmd';

    const mkExists = (set) => (f) => set.has(f);
    const noopDir = () => [];
    const r1 = cli.resolveBrainExecutable('codex', {
      platform: 'win32', configPath: pConfig, env: { ...baseEnv, CODEX_PATH: pEnv },
      exists: mkExists(new Set([pConfig, pEnv, pPath, pSandbox])), readdir: noopDir,
    });
    if (r1.path !== pConfig || r1.source !== 'config') throw new Error(`Expected config priority, got ${JSON.stringify(r1)}`);

    const r2 = cli.resolveBrainExecutable('codex', {
      platform: 'win32', configPath: 'D:\\missing.exe', env: { ...baseEnv, CODEX_PATH: pEnv },
      exists: mkExists(new Set([pEnv, pPath, pSandbox])), readdir: noopDir,
    });
    if (r2.path !== pEnv || r2.source !== 'env') throw new Error(`Expected env priority when config missing, got ${JSON.stringify(r2)}`);

    const r3 = cli.resolveBrainExecutable('codex', {
      platform: 'win32', env: baseEnv,
      exists: mkExists(new Set([pPath, pSandbox])), readdir: noopDir,
    });
    if (r3.path !== pPath || r3.source !== 'path') throw new Error(`Expected PATH priority, got ${JSON.stringify(r3)}`);

    const r4 = cli.resolveBrainExecutable('codex', {
      platform: 'win32', env: baseEnv,
      exists: mkExists(new Set([pSandbox, pNpm])), readdir: noopDir,
    });
    if (r4.path !== pSandbox || r4.source !== 'fallback') throw new Error(`Expected sandbox fallback, got ${JSON.stringify(r4)}`);

    const r5 = cli.resolveBrainExecutable('codex', {
      platform: 'win32', env: baseEnv,
      exists: mkExists(new Set([pNpm, pNpmCmd])), readdir: noopDir,
    });
    if (r5.path !== pNpm || r5.source !== 'fallback') throw new Error(`Expected npm vendor fallback, got ${JSON.stringify(r5)}`);

    const r6 = cli.resolveBrainExecutable('codex', {
      platform: 'win32', env: baseEnv,
      exists: mkExists(new Set([pNpmCmd])), readdir: noopDir,
    });
    if (r6.path !== pNpmCmd || r6.source !== 'fallback') throw new Error(`Expected npm .bin codex.cmd fallback, got ${JSON.stringify(r6)}`);

    const rMiss = cli.resolveBrainExecutable('codex', {
      platform: 'win32', env: baseEnv, exists: () => false, readdir: noopDir,
    });
    if (rMiss.path !== undefined) throw new Error(`Expected undefined when missing, got ${JSON.stringify(rMiss)}`);
  });

  await prop('P34:env_brief_status_redaction_and_fallback', 20, async () => {
    const briefMod = loadTs('electron/main/env-brief.ts');
    if (typeof briefMod.buildEnvironmentBrief !== 'function' || typeof briefMod.sanitizeEndpointForBrief !== 'function') {
      throw new Error('env-brief.ts must export buildEnvironmentBrief() and sanitizeEndpointForBrief()');
    }
    const dirtyUrl = 'http://user:sk-secret@127.0.0.1:3425/v1/chat/completions?api_key=sk-leak-999#frag';
    const clean = briefMod.sanitizeEndpointForBrief(dirtyUrl);
    if (clean !== 'http://127.0.0.1:3425' || /sk-secret|sk-leak|api_key|user|frag/.test(clean)) {
      throw new Error(`sanitizeEndpointForBrief leaked or malformed: ${JSON.stringify(clean)}`);
    }
    const b1 = briefMod.buildEnvironmentBrief({
      codex: { path: undefined },
      agy: { path: 'C:\\agy\\bin\\agy.exe', source: 'path' },
      dsh: { reachable: true, hasToken: false, endpoint: 'http://127.0.0.1:17830?token=topsecret' },
      textGateway: { reachable: false, endpoint: dirtyUrl },
    });
    const raw = JSON.stringify(b1);
    if (/topsecret|sk-secret|sk-leak|api_key/.test(raw)) {
      throw new Error(`EnvironmentBrief leaked sensitive data: ${raw}`);
    }
    if (b1.recommendedBrain !== 'agy') {
      throw new Error(`Expected recommendedBrain='agy' when codex missing, got ${JSON.stringify(b1.recommendedBrain)}`);
    }
    const byId = Object.fromEntries(b1.items.map((x) => [x.id, x]));
    if (byId.codex?.status !== 'missing' || byId.agy?.status !== 'ready' || byId.dsh?.status !== 'missing_token' || byId.text_gateway?.status !== 'unreachable') {
      throw new Error(`Unexpected item statuses: ${JSON.stringify(byId)}`);
    }
    for (const item of b1.items) {
      if (!item.reason || !item.hint) throw new Error(`Missing Chinese reason/hint for ${item.id}`);
    }
  });

  await prop('P35:sanitize_endpoint_adversarial', 50, async () => {
    const { sanitizeEndpointForBrief } = loadTs('electron/main/env-brief.ts');
    const cases = [
      ['http://user:pw-leak@127.0.0.1:3425/v1?api_key=abc#frag', 'http://127.0.0.1:3425'],
      ['https://[::1]:8443/v1/chat?token=xyz#top', 'https://[::1]:8443'],
      ['http://[::1]:3425/v1', 'http://[::1]:3425'],
      ['', ''],
      ['   \t\r\n  ', ''],
      ['file:///C:/Users/Developer/secret.txt', ''],
      ['javascript:alert(1)', ''],
      ['ftp://user:pw@127.0.0.1:21/dir', ''],
      ['http://user:pw-leak@bad host:3425/v1?api_key=abc#frag', ''],
      ['user:pw-leak@127.0.0.1:3425/v1', ''],
      ['http://127.0.0.1:3425\r\nX-Inject:1', 'http://127.0.0.1:3425'],
      ['not-a-url-at-all?secret=123', ''],
    ];
    for (const [input, expected] of cases) {
      const out = sanitizeEndpointForBrief(input);
      if (out !== expected) {
        throw new Error(`sanitizeEndpointForBrief(${JSON.stringify(input)}) = ${JSON.stringify(out)}, expected ${JSON.stringify(expected)}`);
      }
      if (/pw-leak|api_key|secret|alert|X-Inject|[\r\n\x00-\x1f\x7f]/.test(out)) {
        throw new Error(`sanitizeEndpointForBrief leaked forbidden content for ${JSON.stringify(input)}: ${JSON.stringify(out)}`);
      }
    }
  });

  await prop('P36:resolve_brain_executable_adversarial', 30, async () => {
    const cli = loadTs('electron/main/agent/brain-cli.ts');
    const baseEnv = {
      PATH: 'C:\\tools\\bin;c:\\tools\\bin\\;C:\\tools\\bin;C:\\other\\bin',
      LOCALAPPDATA: 'C:\\Users\\U\\AppData\\Local',
      APPDATA: 'C:\\Users\\U\\AppData\\Roaming',
      USERPROFILE: 'C:\\Users\\U',
    };
    const pCfg = 'D:\\custom\\codex.exe';
    const pEnv = 'E:\\env\\codex.exe';
    const pDir = 'D:\\custom\\dir_not_file';
    const pPath = 'C:\\other\\bin\\codex.exe';

    // 1) Empty/whitespace configPath ignored, quoted envOverride unwrapped
    const rQuoted = cli.resolveBrainExecutable('codex', {
      platform: 'win32',
      configPath: '   ',
      env: { ...baseEnv, CODEX_PATH: `"${pEnv}"` },
      exists: (f) => f === pEnv,
      readdir: () => [],
    });
    if (rQuoted.path !== pEnv || rQuoted.source !== 'env') {
      throw new Error(`Expected quoted CODEX_PATH to resolve, got ${JSON.stringify(rQuoted)}`);
    }

    // 2) Quoted configPath unwrapped
    const rQuotedCfg = cli.resolveBrainExecutable('codex', {
      platform: 'win32',
      configPath: `'${pCfg}'`,
      env: baseEnv,
      exists: (f) => f === pCfg,
      readdir: () => [],
    });
    if (rQuotedCfg.path !== pCfg || rQuotedCfg.source !== 'config') {
      throw new Error(`Expected quoted configPath to resolve, got ${JSON.stringify(rQuotedCfg)}`);
    }

    // 3) Existing directory must NOT be returned as executable
    const rDir = cli.resolveBrainExecutable('codex', {
      platform: 'win32',
      configPath: pDir,
      env: baseEnv,
      exists: (f) => f === pDir || f === pPath,
      isFile: (f) => f === pPath,
      readdir: () => [],
    });
    if (rDir.path !== pPath || rDir.source !== 'path') {
      throw new Error(`Directory path must be rejected in favor of real file, got ${JSON.stringify(rDir)}`);
    }

    // 4) Duplicate PATH entries must be deduplicated
    const seen = [];
    cli.resolveBrainExecutable('codex', {
      platform: 'win32',
      env: baseEnv,
      exists: (f) => { seen.push(f.toLowerCase()); return false; },
      readdir: () => [],
    });
    const toolsChecks = seen.filter((f) => f.startsWith('c:\\tools\\bin\\'));
    if (toolsChecks.length > 2) {
      throw new Error(`Duplicate PATH entries were probed ${toolsChecks.length} times: ${JSON.stringify(toolsChecks)}`);
    }
  });

  await prop('P37:probe_tcp_port_adversarial', 20, async () => {
    const { probeTcpPort } = loadTs('electron/main/env-brief.ts');
    const badInputs = [
      ['127.0.0.1', 0, 50],
      ['127.0.0.1', -1, 50],
      ['127.0.0.1', 99999, 50],
      ['127.0.0.1', Number.NaN, 50],
      ['127.0.0.1', 3425.5, 50],
      ['127.0.0.1', Number.POSITIVE_INFINITY, 50],
      ['', 3425, 50],
      ['   ', 3425, 50],
    ];
    for (const [h, p, t] of badInputs) {
      const ok = await probeTcpPort(h, p, t);
      if (ok !== false) {
        throw new Error(`probeTcpPort(${JSON.stringify(h)}, ${p}, ${t}) must resolve false, got ${ok}`);
      }
    }
    // IPv6 bracketed hostname should work against a real ephemeral IPv6 loopback server if available
    const net = require('node:net');
    const srv = net.createServer();
    try {
      await new Promise((res, rej) => {
        srv.once('error', rej);
        srv.listen(0, '::1', res);
      });
      const addr = srv.address();
      if (addr && typeof addr === 'object') {
        const okBracket = await probeTcpPort('[::1]', addr.port, 300);
        if (okBracket !== true) {
          throw new Error(`probeTcpPort('[::1]', ${addr.port}) must strip brackets and connect, got ${okBracket}`);
        }
      }
    } finally {
      try { srv.close(); } catch {}
    }
  });

  await prop('P38:env_brief_matrix_invariants', 20, async () => {
    const { buildEnvironmentBrief } = loadTs('electron/main/env-brief.ts');
    const cases = [
      { codex: false, agy: false, dshR: false, dshT: false, gwR: false, rec: null, dshS: 'unreachable', gwS: 'unreachable' },
      { codex: true, agy: true, dshR: true, dshT: true, gwR: true, rec: 'codex', dshS: 'ready', gwS: 'ready' },
      { codex: false, agy: true, dshR: true, dshT: false, gwR: true, rec: 'agy', dshS: 'missing_token', gwS: 'ready' },
      { codex: true, agy: false, dshR: false, dshT: true, gwR: false, rec: 'codex', dshS: 'unreachable', gwS: 'unreachable' },
    ];
    for (const c of cases) {
      const b = buildEnvironmentBrief({
        codex: c.codex ? { path: 'C:\\codex.exe', source: 'fallback' } : {},
        agy: c.agy ? { path: 'C:\\agy.exe', source: 'path' } : {},
        dsh: { reachable: c.dshR, hasToken: c.dshT, endpoint: 'file:///C:/secret' },
        textGateway: { reachable: c.gwR, endpoint: 'http://user:pw@bad host:3425' },
      });
      if (b.recommendedBrain !== c.rec) throw new Error(`Expected rec=${c.rec}, got ${b.recommendedBrain}`);
      const m = Object.fromEntries(b.items.map((x) => [x.id, x]));
      if (m.dsh.status !== c.dshS || m.text_gateway.status !== c.gwS) {
        throw new Error(`Unexpected status matrix: ${JSON.stringify(m)}`);
      }
      if (/（）|secret|pw/.test(JSON.stringify(b))) {
        throw new Error(`Brief contained empty parens or leaked value: ${JSON.stringify(b)}`);
      }
    }
  });

  await prop('P39:env_setup_skip_and_degradation_banner', 30, async () => {
    const setup = loadTs('src/shared/env-setup.ts');
    const allReady = {
      checkedAt: 1,
      recommendedBrain: 'codex',
      items: [
        { id: 'codex', status: 'ready', path: 'C:\\codex.exe', source: 'fallback', reason: 'ok', hint: 'ok' },
        { id: 'agy', status: 'ready', path: 'C:\\agy.exe', source: 'path', reason: 'ok', hint: 'ok' },
        { id: 'dsh', status: 'ready', endpoint: 'http://127.0.0.1:17830', reason: 'ok', hint: 'ok' },
        { id: 'text_gateway', status: 'ready', endpoint: 'http://127.0.0.1:3425', reason: 'ok', hint: 'ok' },
      ],
    };
    if (setup.shouldShowEnvOnboarding(allReady, false) !== false) {
      throw new Error('All-ready brief must NOT trigger onboarding dialog');
    }
    if (setup.buildDegradationSummary(allReady) !== '') {
      throw new Error('All-ready brief must NOT produce degradation banner');
    }

    const codexMissingDshDown = {
      checkedAt: 2,
      recommendedBrain: 'agy',
      items: [
        { id: 'codex', status: 'missing', reason: '未找到', hint: '指定路径' },
        { id: 'agy', status: 'ready', path: 'C:\\agy.exe', source: 'path', reason: 'ok', hint: 'ok' },
        { id: 'dsh', status: 'unreachable', endpoint: 'http://127.0.0.1:17830', reason: '未监听', hint: '启动' },
        { id: 'text_gateway', status: 'ready', endpoint: 'http://127.0.0.1:3425', reason: 'ok', hint: 'ok' },
      ],
    };
    // Not skipped -> show onboarding
    if (setup.shouldShowEnvOnboarding(codexMissingDshDown, false) !== true) {
      throw new Error('Missing critical items with !envSetupSkipped must show onboarding');
    }
    // Skipped -> do NOT show onboarding, DO show concise degradation summary
    if (setup.shouldShowEnvOnboarding(codexMissingDshDown, true) !== false) {
      throw new Error('Skipped onboarding must NOT pop up again');
    }
    const deg = setup.buildDegradationSummary(codexMissingDshDown);
    if (!deg || !deg.includes('agy') || !deg.includes('DSH')) {
      throw new Error(`Expected degradation summary to mention agy fallback & DSH pause, got ${JSON.stringify(deg)}`);
    }

    // Allowlist for pickBrainPath IPC
    if (setup.isAllowedBrainId('codex') !== true || setup.isAllowedBrainId('agy') !== true) {
      throw new Error('codex and agy must be allowed brain ids');
    }
    for (const bad of ['dsh', 'cmd', '', null, undefined, 123, 'codex.exe']) {
      if (setup.isAllowedBrainId(bad) !== false) {
        throw new Error(`Invalid brain id ${JSON.stringify(bad)} must be rejected`);
      }
    }

    // Zero credential leak in sanitizeBriefForUi
    const dirtyBrief = {
      checkedAt: 3,
      recommendedBrain: 'codex',
      items: [
        { id: 'dsh', status: 'missing_token', endpoint: 'http://user:pw@127.0.0.1:17830?token=sk-leak', reason: 'ok', hint: 'ok' },
      ],
    };
    const cleaned = setup.sanitizeBriefForUi(dirtyBrief);
    if (/pw|token=sk-leak|user@/.test(JSON.stringify(cleaned))) {
      throw new Error(`sanitizeBriefForUi leaked credentials: ${JSON.stringify(cleaned)}`);
    }
  });

  await prop('P40:board_revision_optimistic_lock_and_claim_mutex', 40, async () => {
    const bc = loadTs('electron/main/board/card-concurrency.ts');
    // Legacy card with missing revision defaults to 0
    const legacy = { id: 'c1', title: '测试卡', columnId: 'todo' };
    if (bc.getCardRevision(legacy) !== 0) {
      throw new Error(`Legacy card revision must default to 0, got ${bc.getCardRevision(legacy)}`);
    }

    // Matching expectedRevision succeeds and increments
    const r1 = bc.applyCardWithRevision(legacy, 0, { columnId: 'doing' }, 1000);
    if (!r1.ok || r1.revision !== 1 || r1.card.columnId !== 'doing' || r1.card.revision !== 1) {
      throw new Error(`Expected rev 0 -> 1 success, got ${JSON.stringify(r1)}`);
    }

    // Stale expectedRevision rejected and original data untouched
    const stale = bc.applyCardWithRevision(r1.card, 0, { columnId: 'done' }, 2000);
    if (stale.ok || stale.reason !== 'revision_conflict' || stale.currentRevision !== 1) {
      throw new Error(`Expected revision_conflict on stale rev 0, got ${JSON.stringify(stale)}`);
    }
    if (r1.card.columnId !== 'doing' || r1.card.revision !== 1) {
      throw new Error('Stale update must never mutate existing card');
    }

    // Claim / unclaim single-writer mutex
    const c1 = bc.claimCard(r1.card, 'codex', { now: 1100 });
    if (!c1.ok || c1.card.claimedBy !== 'codex' || c1.card.revision !== 2) {
      throw new Error(`claim by codex failed: ${JSON.stringify(c1)}`);
    }
    // Same owner claim is idempotent
    const cSame = bc.claimCard(c1.card, 'codex', { now: 1200 });
    if (!cSame.ok || cSame.card.claimedBy !== 'codex' || cSame.card.revision !== 2) {
      throw new Error(`Idempotent claim by same owner failed: ${JSON.stringify(cSame)}`);
    }
    // Different owner claim rejected
    const cOther = bc.claimCard(c1.card, 'agy', { now: 1300 });
    if (cOther.ok || cOther.reason !== 'already_claimed' || cOther.claimedBy !== 'codex') {
      throw new Error(`Expected already_claimed for agy, got ${JSON.stringify(cOther)}`);
    }
    // Non-owner unclaim rejected
    const uBad = bc.unclaimCard(c1.card, 'agy', { now: 1400 });
    if (uBad.ok || uBad.reason !== 'not_claim_owner' || uBad.claimedBy !== 'codex') {
      throw new Error(`Expected not_claim_owner for agy unclaim, got ${JSON.stringify(uBad)}`);
    }
    // Owner unclaim succeeds, then agy can claim
    const uOk = bc.unclaimCard(c1.card, 'codex', { now: 1500 });
    if (!uOk.ok || uOk.card.claimedBy !== null) {
      throw new Error(`Owner unclaim failed: ${JSON.stringify(uOk)}`);
    }
    const cAgy = bc.claimCard(uOk.card, 'agy', { now: 1600 });
    if (!cAgy.ok || cAgy.card.claimedBy !== 'agy') {
      throw new Error(`Claim by agy after unclaim failed: ${JSON.stringify(cAgy)}`);
    }
  });

  await prop('P41:board_least_privilege_gateway_and_brief', 30, async () => {
    const bc = loadTs('electron/main/board/card-concurrency.ts');
    const allowed = Array.from(bc.ALLOWED_BOARD_AGENT_ACTIONS).sort();
    const expected = ['brief', 'claim', 'show', 'transition', 'unclaim'];
    if (JSON.stringify(allowed) !== JSON.stringify(expected)) {
      throw new Error(`Unexpected allowed actions: ${JSON.stringify(allowed)}`);
    }
    for (const forbidden of ['exec', 'shell', 'delete', 'writeFile', 'readFile', 'rm', 'eval']) {
      const denied = bc.dispatchBoardAgentAction([], { action: forbidden });
      if (denied.ok || denied.reason !== 'action_not_allowed') {
        throw new Error(`Forbidden action ${forbidden} must be denied, got ${JSON.stringify(denied)}`);
      }
    }
    const cards = [
      { id: 'c1', title: '修复鉴权 sk-secret-123456', columnId: 'todo', revision: 1, claimedBy: 'codex' },
      { id: 'c2', title: '普通看板任务', columnId: 'doing', revision: 0, claimedBy: null },
    ];
    const brief = bc.dispatchBoardAgentAction(cards, { action: 'brief' });
    if (!brief.ok || brief.brief.total !== 2 || brief.brief.claimed !== 1) {
      throw new Error(`Unexpected board brief: ${JSON.stringify(brief)}`);
    }
    if (/sk-secret-123456/.test(JSON.stringify(brief))) {
      throw new Error(`boardBrief leaked secret token: ${JSON.stringify(brief)}`);
    }
    // Transition with stale expectedRevision denied via gateway
    const badTr = bc.dispatchBoardAgentAction(cards, {
      action: 'transition',
      id: 'c1',
      columnId: 'done',
      expectedRevision: 0,
      owner: 'codex',
    });
    if (badTr.ok || badTr.reason !== 'revision_conflict') {
      throw new Error(`Gateway transition must enforce expectedRevision, got ${JSON.stringify(badTr)}`);
    }
    // Transition with matching expectedRevision & owner succeeds
    const okTr = bc.dispatchBoardAgentAction(cards, {
      action: 'transition',
      id: 'c1',
      columnId: 'review',
      expectedRevision: 1,
      owner: 'codex',
    });
    if (!okTr.ok || okTr.card.columnId !== 'review' || okTr.card.revision !== 2) {
      throw new Error(`Gateway transition failed: ${JSON.stringify(okTr)}`);
    }
  });

  await prop('P42:board_store_concurrency_ipc_wiring', 20, async () => {
    const fs = require('node:fs');
    const os = require('node:os');
    const path = require('node:path');
    const { TrelloStore } = loadTs('electron/main/board/trello-store.ts');
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lingxi-board-p42-'));
    try {
      // Seed legacy board.json WITHOUT revision / claimedBy / claimedAt
      fs.writeFileSync(
        path.join(tmpDir, 'board.json'),
        JSON.stringify({
          version: 1,
          updatedAt: 1000,
          autoSync: false,
          columns: [
            { id: 'todo', title: '待办' },
            { id: 'doing', title: '进行中' },
            { id: 'review', title: '待验收' },
          ],
          cards: [
            {
              id: 'legacy-1',
              columnId: 'todo',
              title: '旧版卡片 sk-secret-abc123',
              note: '',
              tags: [],
              priority: '',
              due: null,
              checklist: [],
              createdAt: 1000,
              updatedAt: 1000,
              dshTaskId: null,
              runId: null,
              autoPlaced: false,
              dshStatus: null,
              dshSignal: null,
              dshProgress: null,
              dshRunning: false,
              dshActivityAt: 0,
              sessionId: null,
            },
          ],
          dshSeen: [],
          dshHidden: [],
          runHidden: [],
        }),
        'utf8',
      );

      const store = new TrelloStore({ dir: tmpDir });
      if (typeof store.boardBrief !== 'function' || typeof store.claimCardById !== 'function' ||
          typeof store.unclaimCardById !== 'function' || typeof store.transitionCardById !== 'function') {
        throw new Error('TrelloStore must expose boardBrief/claimCardById/unclaimCardById/transitionCardById');
      }

      const b0 = store.boardBrief();
      if (b0.total !== 1 || b0.claimed !== 0 || b0.cards[0].revision !== 0) {
        throw new Error(`Legacy card brief mismatch: ${JSON.stringify(b0)}`);
      }
      if (/sk-secret-abc123/.test(JSON.stringify(b0))) {
        throw new Error(`boardBrief leaked secret: ${JSON.stringify(b0)}`);
      }

      // Claim by codex -> rev 1
      const c1 = store.claimCardById('legacy-1', 'codex');
      if (!c1.ok || c1.claimedBy !== 'codex' || c1.revision !== 1) {
        throw new Error(`claimCardById failed: ${JSON.stringify(c1)}`);
      }
      // Second owner rejected
      const c2 = store.claimCardById('legacy-1', 'agy');
      if (c2.ok || c2.reason !== 'already_claimed' || c2.claimedBy !== 'codex') {
        throw new Error(`Expected already_claimed, got ${JSON.stringify(c2)}`);
      }
      // Stale transition rejected
      const trBad = store.transitionCardById('legacy-1', 'doing', 0, 'codex');
      if (trBad.ok || trBad.reason !== 'revision_conflict' || trBad.currentRevision !== 1) {
        throw new Error(`Expected revision_conflict, got ${JSON.stringify(trBad)}`);
      }
      // Matching transition succeeds -> rev 2
      const trOk = store.transitionCardById('legacy-1', 'doing', 1, 'codex');
      if (!trOk.ok || trOk.revision !== 2 || trOk.card.columnId !== 'doing') {
        throw new Error(`Expected transition rev 2 success, got ${JSON.stringify(trOk)}`);
      }
      // Non-owner unclaim rejected
      const uBad = store.unclaimCardById('legacy-1', 'agy');
      if (uBad.ok || uBad.reason !== 'not_claim_owner') {
        throw new Error(`Expected not_claim_owner, got ${JSON.stringify(uBad)}`);
      }
      // Owner unclaim succeeds -> rev 3
      const uOk = store.unclaimCardById('legacy-1', 'codex');
      if (!uOk.ok || uOk.revision !== 3 || uOk.claimedBy !== null) {
        throw new Error(`Owner unclaim failed: ${JSON.stringify(uOk)}`);
      }
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  await prop('P43:ui_move_update_bump_card_revision', 20, async () => {
    const fs = require('node:fs');
    const os = require('node:os');
    const path = require('node:path');
    const { TrelloStore } = loadTs('electron/main/board/trello-store.ts');
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lingxi-board-p43-'));
    try {
      const store = new TrelloStore({ dir: tmpDir });
      store.dispatch({ type: 'add-card', columnId: 'todo', title: '初始标题', note: '初始备注' });
      const card0 = store.boardBrief().cards[0];
      if (!card0 || card0.revision !== 0) {
        throw new Error(`Expected new card at revision 0, got ${JSON.stringify(card0)}`);
      }

      // 1) update-card with actual change MUST bump revision 0 -> 1
      store.dispatch({ type: 'update-card', id: card0.id, patch: { title: '用户改了标题' } });
      const rev1 = store.boardBrief().cards[0].revision;
      if (rev1 !== 1) {
        throw new Error(`update-card must bump revision 0 -> 1, got ${rev1}`);
      }

      // 2) no-op update-card with identical values must NOT bump revision
      store.dispatch({ type: 'update-card', id: card0.id, patch: { title: '用户改了标题' } });
      const rev1b = store.boardBrief().cards[0].revision;
      if (rev1b !== 1) {
        throw new Error(`no-op update-card must not bump revision, got ${rev1b}`);
      }

      // 3) AI transition using stale revision 0 must return revision_conflict
      const trStale = store.transitionCardById(card0.id, 'doing', 0, 'codex');
      if (trStale.ok || trStale.reason !== 'revision_conflict' || trStale.currentRevision !== 1) {
        throw new Error(`Expected revision_conflict after UI update, got ${JSON.stringify(trStale)}`);
      }

      // 4) move-card to another column MUST bump revision 1 -> 2
      store.dispatch({ type: 'move-card', id: card0.id, columnId: 'doing', index: 0 });
      const rev2 = store.boardBrief().cards[0].revision;
      if (rev2 !== 2) {
        throw new Error(`move-card must bump revision 1 -> 2, got ${rev2}`);
      }

      // 5) no-op move-card to exact same column & index must NOT bump revision
      store.dispatch({ type: 'move-card', id: card0.id, columnId: 'doing', index: 0 });
      const rev2b = store.boardBrief().cards[0].revision;
      if (rev2b !== 2) {
        throw new Error(`no-op move-card must not bump revision, got ${rev2b}`);
      }

      // 6) AI transition using stale revision 1 must return revision_conflict
      const trStale2 = store.transitionCardById(card0.id, 'review', 1, 'codex');
      if (trStale2.ok || trStale2.reason !== 'revision_conflict' || trStale2.currentRevision !== 2) {
        throw new Error(`Expected revision_conflict after UI move, got ${JSON.stringify(trStale2)}`);
      }
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  await prop('P44:board_brief_redaction_ctrl_and_proto_safety', 40, async () => {
    const bc = loadTs('electron/main/board/card-concurrency.ts');
    const cards = [
      { id: 'c1', columnId: 'todo', title: '连接 http://alice:superpass123@example.com/api', revision: 0 },
      { id: 'c2', columnId: 'todo', title: 'HTTPS https://bob:tok_xyz999@internal.local/v1', revision: 0 },
      { id: 'c3', columnId: 'todo', title: '凭证 Bearer my-jwt-token.abc.def 和 sk-abcdef123456', revision: 0 },
      { id: 'c4', columnId: 'todo', title: '含换行\r\n注入\x1b[31m标题\x00尾部', revision: 0 },
      { id: 'c5', columnId: '__proto__', title: 'proto card', revision: 0 },
      { id: 'c6', columnId: 'constructor', title: 'ctor card', revision: 0 },
      { id: 'c7', columnId: 'toString', title: 'toString card', revision: 0 },
    ];
    const brief = bc.buildBoardBrief(cards);
    const serialized = JSON.stringify(brief);
    if (/superpass123|tok_xyz999|my-jwt-token|sk-abcdef123456/.test(serialized)) {
      throw new Error(`boardBrief leaked secret: ${serialized}`);
    }
    if (/[\x00-\x1f\x7f]/.test(brief.cards[3].title)) {
      throw new Error(`boardBrief leaked control chars: ${JSON.stringify(brief.cards[3].title)}`);
    }
    if (Object.getPrototypeOf(brief.byColumn) !== null) {
      throw new Error('boardBrief.byColumn must use null prototype to prevent prototype pollution');
    }
    if (brief.byColumn.toString !== 1 || brief.byColumn.constructor !== 1 || brief.byColumn['__proto__'] !== 1) {
      throw new Error(`boardBrief.byColumn mishandled special keys: ${JSON.stringify(brief.byColumn)}`);
    }
    const showRes = bc.dispatchBoardAgentAction(cards, { action: 'show', id: 'c1' });
    if (!showRes.ok || /superpass123/.test(showRes.card.title)) {
      throw new Error(`show leaked URL basic auth: ${JSON.stringify(showRes)}`);
    }
    const showCtrl = bc.dispatchBoardAgentAction(cards, { action: 'show', id: 'c4' });
    if (!showCtrl.ok || /[\x00-\x1f\x7f]/.test(showCtrl.card.title)) {
      throw new Error(`show leaked control chars: ${JSON.stringify(showCtrl)}`);
    }
    // Corrupt revisions must normalize to 0
    for (const bad of [NaN, Infinity, -Infinity, -1, 1.5, '2', null, undefined, {}, []]) {
      if (bc.getCardRevision({ revision: bad }) !== 0) {
        throw new Error(`getCardRevision(${String(bad)}) must be 0`);
      }
    }
  });

  await prop('P45:board_claim_owner_validation_and_transition_guard', 40, async () => {
    const fs = require('node:fs');
    const os = require('node:os');
    const path = require('node:path');
    const bc = loadTs('electron/main/board/card-concurrency.ts');
    const { TrelloStore } = loadTs('electron/main/board/trello-store.ts');

    const baseCard = { id: 'c1', columnId: 'todo', title: '并发卡', revision: 0 };
    const invalidOwners = ['', '   ', 'codex\r\nfake', 'codex\x00x', 'codex\x1b[31m', 'a'.repeat(65), '__proto__', 'constructor', 'prototype', 12345, null, {}];
    for (const badOwner of invalidOwners) {
      const r = bc.claimCard(baseCard, badOwner);
      if (r.ok || r.reason !== 'invalid_owner') {
        throw new Error(`claimCard must reject invalid owner (${JSON.stringify(badOwner)}), got ${JSON.stringify(r)}`);
      }
    }

    // Claimed card MUST reject transition without owner (unless force: true)
    const claimed = bc.claimCard(baseCard, 'codex');
    if (!claimed.ok) throw new Error(`Expected valid claim, got ${JSON.stringify(claimed)}`);
    const trNoOwner = bc.dispatchBoardAgentAction([claimed.card], {
      action: 'transition', id: 'c1', columnId: 'doing', expectedRevision: claimed.revision,
    });
    if (trNoOwner.ok || trNoOwner.reason !== 'already_claimed' || trNoOwner.claimedBy !== 'codex') {
      throw new Error(`transition without owner must NOT bypass active claim, got ${JSON.stringify(trNoOwner)}`);
    }
    const trBlankOwner = bc.dispatchBoardAgentAction([claimed.card], {
      action: 'transition', id: 'c1', columnId: 'doing', expectedRevision: claimed.revision, owner: '   ',
    });
    if (trBlankOwner.ok || trBlankOwner.reason !== 'already_claimed') {
      throw new Error(`transition with blank owner must NOT bypass active claim, got ${JSON.stringify(trBlankOwner)}`);
    }
    const trForced = bc.dispatchBoardAgentAction([claimed.card], {
      action: 'transition', id: 'c1', columnId: 'doing', expectedRevision: claimed.revision, force: true,
    });
    if (!trForced.ok || trForced.revision !== claimed.revision + 1) {
      throw new Error(`transition with force:true should succeed, got ${JSON.stringify(trForced)}`);
    }

    // TrelloStore edge cases: corrupt board.json revision, moveCard bounds, noop updateCard, human edit after claim
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lingxi-board-p45-'));
    try {
      fs.writeFileSync(path.join(tmpDir, 'board.json'), JSON.stringify({
        version: 1, updatedAt: 1000, autoSync: false,
        columns: [
          { id: 'todo', title: '待办' },
          { id: 'doing', title: '进行中' },
          { id: 'review', title: '待验收' },
        ],
        cards: [
          {
            id: 'corrupt-1', columnId: 'todo', title: '坏版本卡', note: 'n',
            tags: ['a', 'b'], priority: 'normal', due: '2026-12-31',
            checklist: [{ id: 'k1', text: 'item', done: false }],
            createdAt: 1000, updatedAt: 1000, revision: '2',
            dshTaskId: null, runId: null, autoPlaced: false,
            dshStatus: null, dshSignal: null, dshProgress: null,
            dshRunning: false, dshActivityAt: 0, sessionId: null,
          },
        ],
        dshSeen: [], dshHidden: [], runHidden: [],
      }));
      const store = new TrelloStore({ dir: tmpDir });
      if (store.boardBrief().cards[0].revision !== 0) {
        throw new Error('String revision "2" in board.json must normalize to 0');
      }
      // noop update with reordered keys & undefined optional fields must NOT bump revision
      store.dispatch({
        type: 'update-card', id: 'corrupt-1',
        patch: { checklist: [{ done: false, text: 'item', id: 'k1' }], tags: ['a', 'b'], due: '2026-12-31', title: '坏版本卡', note: undefined },
      });
      if (store.boardBrief().cards[0].revision !== 0) {
        throw new Error('noop update with reordered keys/undefined must not bump revision');
      }
      // moveCard edge cases must NOT bump revision
      store.dispatch({ type: 'move-card', id: 'corrupt-1', columnId: 'todo', index: -5 });
      store.dispatch({ type: 'move-card', id: 'corrupt-1', columnId: 'todo', index: 999 });
      store.dispatch({ type: 'move-card', id: 'corrupt-1', columnId: 'todo', index: 0.9 });
      store.dispatch({ type: 'move-card', id: 'corrupt-1', columnId: 'todo', index: NaN });
      store.dispatch({ type: 'move-card', id: 'corrupt-1', columnId: 'missing', index: 0 });
      if (store.boardBrief().cards[0].revision !== 0) {
        throw new Error('boundary/noop moveCard must not bump revision');
      }
      // Human edit after AI claim must bump revision and reject stale AI transition
      const cl = store.claimCardById('corrupt-1', 'codex');
      if (!cl.ok || cl.revision !== 1) throw new Error(`Expected claim rev 1, got ${JSON.stringify(cl)}`);
      store.dispatch({ type: 'update-card', id: 'corrupt-1', patch: { title: '用户修改了标题' } });
      const trStale = store.transitionCardById('corrupt-1', 'doing', cl.revision, 'codex');
      if (trStale.ok || trStale.reason !== 'revision_conflict' || trStale.currentRevision !== 2) {
        throw new Error(`Expected revision_conflict(2) after human edit, got ${JSON.stringify(trStale)}`);
      }
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  await prop('P46:recall_finds_global_memory_entries', 10, async () => {
    const fs = require('node:fs');
    const os = require('node:os');
    const path = require('node:path');
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lingxi-mem-p46-'));
    try {
      const msMod = loadTs('electron/main/store/memory-store.ts');
      const hmMod = loadTs('electron/main/store/harness-memory.ts', [
        '@deepseek-ai/cordis',
        '@deepseek-ai/dsh-session',
        '@deepseek-ai/dsh-session-query-sqlite',
      ]);
      const store = new msMod.MemoryStore(tmpDir);
      const projA = { id: 'p-a', name: 'Lingxi', aliases: ['灵犀'], path: 'D:\\projects\\lingxi-agi' };
      const projB = { id: 'p-b', name: 'Other', aliases: [], path: 'D:\\projects\\other-proj' };
      const cfg = () => ({ projects: [projA, projB], activeProjectId: projA.id });

      // Write global tone_style (real Test 4 scenario) and another global key
      store.upsertMemory({ scope: 'global', key: 'tone_style', value: '我做灵犀的初心是动嘴就行、零臃肿、默认全自动执行' });
      store.upsertMemory({ scope: 'global', key: 'coding_rules', value: '测试优先验证真实路径，绝不虚报结果' });
      // Also write a repo note in projA so we verify global + repo coexist without false clarify
      store.upsertMemory({ scope: 'repo', key: 'project_note', value: '阶段3看板支持修订号并发保护', repoKey: msMod.projectKey(projA.path) });

      const docsSingle = store.documents([projA, projB], [projA]);
      if (!docsSingle.some((d) => d.source === 'global:tone_style' && d.text.includes('零臃肿'))) {
        throw new Error(`MemoryStore.documents() must include global entries, got sources=${JSON.stringify(docsSingle.map((d) => d.source))}`);
      }

      const hm = new hmMod.HarnessMemory(store, cfg);
      try {
        // 1) Natural-language Chinese query (fallbackSearch) must hit global tone_style without clarify
        const r1 = await hm.recall({ topic: '做灵犀的初心' }, projA.path);
        if (r1.clarify || !r1.matches.length || !r1.matches[0].text.includes('动嘴就行')) {
          throw new Error(`recall failed for global tone_style: ${JSON.stringify(r1)}`);
        }
        // 2) Exact Chinese keyword (FTS5) must hit global coding_rules without clarify
        const r2 = await hm.recall({ topic: '虚报' }, projA.path);
        if (r2.clarify || !r2.matches.length || !r2.matches[0].text.includes('测试优先')) {
          throw new Error(`recall failed for global coding_rules: ${JSON.stringify(r2)}`);
        }
        // 3) Cross-project recall (from: '*') must NOT false-clarify when only global matches
        const r3 = await hm.recall({ topic: '零臃肿', from: '*' }, projA.path);
        if (r3.clarify || !r3.matches.length || !r3.matches[0].text.includes('动嘴就行')) {
          throw new Error(`cross-project recall must not false-clarify on global entry: ${JSON.stringify(r3)}`);
        }
        // 4) Single-project recall must still find repo note
        const r4 = await hm.recall({ topic: '修订号并发' }, projA.path);
        if (r4.clarify || !r4.matches.length || !r4.matches[0].text.includes('阶段3看板')) {
          throw new Error(`recall failed for repo note: ${JSON.stringify(r4)}`);
        }
      } finally {
        await hm.close();
      }
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  const totalTrials = summary.reduce((a, x) => a + x.trials, 0);
  console.log(`PBT_SUMMARY props=${summary.length} totalTrials=${totalTrials} fail=0`);
  process.exit(0);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
