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

function loadContentJs(linkDefs) {
  let msgHandler = null;
  const mkEl = (def, i) => ({
    innerText: def.text,
    href: def.href || `https://example.com/${i + 1}`,
    offsetParent: {},
    getAttribute: (k) => (k === 'aria-label' ? def.text : k === 'title' ? def.text : ''),
    getBoundingClientRect: () => ({ width: 240, height: 24, top: 80 + i * 40, bottom: 104 + i * 40, left: 40, right: 280 }),
    click() {},
    closest: () => null,
    contains: () => false,
  });
  const elements = linkDefs.map(mkEl);
  const badgeNode = { id: 'lingxi-ext-badges', style: {}, textContent: '', contains: () => false, appendChild() {}, remove() {} };
  const sandbox = {
    console, Date, Math, Array, Set, String, Number, Boolean, RegExp, Object, JSON,
    setTimeout: () => 1, clearTimeout: () => {},
    getComputedStyle: () => ({ position: 'static' }),
    location: { href: 'https://www.baidu.com/s?wd=%E4%BB%8A%E6%97%A5%E6%96%B0%E9%97%BB' },
    document: {
      title: '今日新闻_百度搜索',
      body: { cloneNode: () => ({ querySelectorAll: () => [], innerText: '', textContent: '' }) },
      documentElement: { scrollHeight: 2000, appendChild() {} },
      createElement: () => ({ ...badgeNode, style: {} }),
      createDocumentFragment: () => ({ appendChild() {} }),
      querySelectorAll: (sel) => (sel.includes('h3 a') || sel.includes('a[href]') ? elements : []),
      querySelector: () => null,
      addEventListener() {},
    },
    window: { innerWidth: 1280, innerHeight: 800, getSelection: () => '', addEventListener() {}, scrollTo() {}, scrollBy() {} },
    chrome: { runtime: { onMessage: { addListener: (fn) => { msgHandler = fn; } }, sendMessage() {} } },
  };
  const src = fs.readFileSync(path.join(root, 'lingxi-web-ext/content.js'), 'utf8');
  vm.runInNewContext(src, sandbox, { filename: 'content.js' });
  return (msg) => {
    let resp = null;
    msgHandler(msg, {}, (r) => { resp = r; });
    return resp;
  };
}

const results = [];
function check(group, name, fn) {
  try {
    fn();
    results.push({ group, name, pass: true });
  } catch (e) {
    results.push({ group, name, pass: false, err: String(e?.message || e) });
  }
}

const { parseFastWebIntent } = await loadTs('electron/main/desktop/web-fast.ts');
const { DesktopActions } = await loadTs('electron/main/desktop/actions.ts', ['ws', 'playwright-core']);

const brOn = { isBrowserActive: true, extConnected: true };
const brOff = { isBrowserActive: false, extConnected: true };

const positives = [
  '关闭页面。',
  '关掉页面',
  '关闭网页',
  '关闭当前页面',
  '关闭这个标签页',
  '好，关闭。',
  '好的，关掉。',
  '帮我关掉这个页面。',
  '关掉这页',
];

for (const phrase of positives) {
  check('web-fast:positive', phrase, () => {
    const got = parseFastWebIntent(phrase, brOn);
    if (!got || got.cmd !== 'close_tab') {
      throw new Error(`expected {cmd:'close_tab'}, got ${JSON.stringify(got)}`);
    }
  });
}

const negatives = [
  ['关闭微信', brOn],
  ['关掉记事本', brOn],
  ['好，关闭。', brOff],
  ['关闭', brOff],
];
for (const [phrase, ctx] of negatives) {
  check('web-fast:negative', `${phrase} (active=${ctx.isBrowserActive})`, () => {
    const got = parseFastWebIntent(phrase, ctx);
    if (got && got.cmd === 'close_tab') {
      throw new Error(`should NOT trigger close_tab, got ${JSON.stringify(got)}`);
    }
  });
}

// actions.ts close routing (aligned with user design: 关闭浏览器=关应用, 关闭标签页/页面/网页=关标签页)
const tabTargets = ['标签页', '页面', '网页', '当前页面', '当前标签页'];
const appTargets = ['notepad.exe', '微信', 'chrome', 'chrome.exe', '浏览器'];
for (const target of tabTargets) {
  check('actions:close_tab', target, async () => {});
}
// Run async checks separately
async function runAsyncChecks() {
  const asyncResults = [];
  const aCheck = async (group, name, fn) => {
    try {
      await fn();
      asyncResults.push({ group, name, pass: true });
    } catch (e) {
      asyncResults.push({ group, name, pass: false, err: String(e?.message || e) });
    }
  };

  for (const target of tabTargets) {
    await aCheck('actions:close_tab', target, async () => {
      closedApps.length = 0;
      const executed = [];
      const fakeFast = {
        connected: true,
        async execute(intent, raw) {
          executed.push({ intent, raw });
          return { ok: true, message: '已关闭当前标签页。', ms: 1, cmd: intent.cmd };
        },
      };
      const acts = new DesktopActions(() => {}, { async call() { return {}; }, close() {} }, async () => [], Date.now, () => '', fakeFast);
      try {
        acts.interpret(`关闭${target}`, { action: 'close', target });
        await acts.settled();
        if (executed.length !== 1 || executed[0].intent.cmd !== 'close_tab') {
          throw new Error(`expected webFast.execute({cmd:'close_tab'}), got ${JSON.stringify(executed)}`);
        }
        if (closedApps.length !== 0) {
          throw new Error(`should NOT call closeDesktopApp for ${target}, got ${JSON.stringify(closedApps)}`);
        }
      } finally {
        acts.dispose();
      }
    });
  }

  for (const target of appTargets) {
    await aCheck('actions:close_app', target, async () => {
      closedApps.length = 0;
      const executed = [];
      const fakeFast = {
        connected: true,
        async execute(intent, raw) {
          executed.push({ intent, raw });
          return { ok: true, message: 'ok', ms: 1, cmd: intent.cmd };
        },
      };
      const acts = new DesktopActions(() => {}, { async call() { return {}; }, close() {} }, async () => [], Date.now, () => '', fakeFast);
      try {
        acts.interpret(`关闭${target}`, { action: 'close', target });
        await acts.settled();
        if (executed.some((e) => e.intent.cmd === 'close_tab')) {
          throw new Error(`should NOT call close_tab for ${target}`);
        }
        if (closedApps.length !== 1 || closedApps[0] !== target) {
          throw new Error(`expected closeDesktopApp(${target}), got ${JSON.stringify(closedApps)}`);
        }
      } finally {
        acts.dispose();
      }
    });
  }

  return asyncResults;
}

// Replace placeholder sync entries for actions:close_tab
for (let i = results.length - 1; i >= 0; i--) {
  if (results[i].group === 'actions:close_tab') results.splice(i, 1);
}

// content.js glyph filtering
check('content:glyph', 'filters private-use icon glyphs and preserves normal links', () => {
  const call = loadContentJs([
    { text: '今日新闻吧 - 百度贴吧' },
    { text: '\uE687\uE613' },
    { text: ' \uE600 ' },
    { text: '日本北海道发生7.2级地震' },
    { text: 'English News Item' },
  ]);
  const snap = call({ cmd: 'snapshot' });
  const texts = snap.items.map((x) => x.text);
  const expected = ['今日新闻吧 - 百度贴吧', '日本北海道发生7.2级地震', 'English News Item'];
  if (JSON.stringify(texts) !== JSON.stringify(expected)) {
    throw new Error(`expected ${JSON.stringify(expected)}, got ${JSON.stringify(texts)}`);
  }
  const indices = snap.items.map((x) => x.index);
  if (JSON.stringify(indices) !== JSON.stringify([1, 2, 3])) {
    throw new Error(`expected indices [1,2,3], got ${JSON.stringify(indices)}`);
  }
});

runAsyncChecks().then((asyncResults) => {
  const all = [...results, ...asyncResults];
  const passed = all.filter((r) => r.pass).length;
  const failed = all.filter((r) => !r.pass);
  console.log(`SUMMARY total=${all.length} pass=${passed} fail=${failed.length}`);
  for (const r of all) {
    console.log(`${r.pass ? 'PASS' : 'FAIL'} [${r.group}] ${r.name}${r.err ? ' :: ' + r.err : ''}`);
  }
  if (failed.length > 0) process.exit(1);
});
