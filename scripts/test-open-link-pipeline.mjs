import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { createRequire } from 'node:module';
import { buildSync } from 'esbuild';

const require = createRequire(import.meta.url);
const root = process.cwd();

function loadContentJsWithMockDom(linkDefs) {
  let msgHandler = null;
  const clicked = [];
  const mkEl = (def, i) => ({
    innerText: def.text,
    href: def.href || `https://example.com/${i + 1}`,
    offsetParent: {},
    getAttribute: (k) => (k === 'aria-label' ? def.text : k === 'title' ? def.text : ''),
    getBoundingClientRect: () => ({ width: 240, height: 24, top: 80 + i * 40, bottom: 104 + i * 40, left: 40, right: 280 }),
    click: () => clicked.push({ index: i + 1, text: def.text, href: def.href || `https://example.com/${i + 1}` }),
    closest: () => null,
    contains: () => false,
  });
  const elements = linkDefs.map(mkEl);
  const badgeNode = { id: 'lingxi-ext-badges', style: {}, textContent: '', contains: () => false, appendChild() {}, remove() {} };
  const sandbox = {
    console,
    Date,
    Math,
    Array,
    Set,
    String,
    Number,
    Boolean,
    RegExp,
    Object,
    JSON,
    setTimeout: () => 1,
    clearTimeout: () => {},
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
    window: {
      innerWidth: 1280,
      innerHeight: 800,
      getSelection: () => '',
      addEventListener() {},
      scrollTo() {},
      scrollBy() {},
    },
    chrome: {
      runtime: {
        onMessage: { addListener: (fn) => { msgHandler = fn; } },
        sendMessage() {},
      },
    },
  };
  const src = fs.readFileSync(path.join(root, 'lingxi-web-ext/content.js'), 'utf8');
  vm.runInNewContext(src, sandbox, { filename: 'content.js' });
  const call = (msg) => {
    let resp = null;
    msgHandler(msg, {}, (r) => { resp = r; });
    return resp;
  };
  return { call, clicked };
}

// 1-4: content.js ITN, ordinal+title, noise prefix, and miss candidate list
const links = [
  { text: '日本北海道发生7.2级地震', href: 'https://news.example.com/1' },
  { text: '全国多地发布降温预警', href: 'https://news.example.com/2' },
  { text: '下载今日头条客户端', href: 'https://ad.example.com/dl' },
];

{
  const { call, clicked } = loadContentJsWithMockDom(links);
  const r = call({ cmd: 'click_text', query: '七，一号的。' });
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.equal(clicked[0].index, 1);
  assert.equal(r.candidateCount, 3);
}
{
  const { call, clicked } = loadContentJsWithMockDom(links);
  const r = call({ cmd: 'click_text', query: '日本北海道发生七点二级地震，这个新闻。' });
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.equal(clicked[0].index, 1);
}
{
  const { call, clicked } = loadContentJsWithMockDom(links);
  const r = call({ cmd: 'click_text', query: '打开一号的，日本北海。' });
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.equal(clicked[0].index, 1);
}
{
  const { call } = loadContentJsWithMockDom(links);
  const r = call({ cmd: 'click_text', query: '完全不存在的火星演唱会' });
  assert.equal(r.ok, false);
  assert.equal(r.candidateCount, 3);
  assert.ok(r.message.includes('当前屏幕找到 3 条'), r.message);
  assert.ok(r.message.includes('1「日本北海道发生7.2级地震」'), r.message);
}
console.log('PASS content.js ITN / noise prefix / ordinal+title / miss candidate list');

// 5: Phase 1 voice gating — FocusInput transient ambiguous keep & OwnerInput 2s+ retry buffer
{
  const mod = { exports: {} };
  const code = buildSync({
    stdin: { resolveDir: root, contents: "export * from './electron/main/voice/focus';export * from './electron/main/voice/owner-input'" },
    bundle: true,
    platform: 'node',
    format: 'cjs',
    write: false,
  }).outputFiles[0].text;
  new Function('module', 'exports', 'require', code)(mod, mod.exports, require);
  const { FocusInput, OwnerInput } = mod.exports;

  // 5a: OwnerInput keeps opening frames across a 2.1s owner-retry (105 frames @ 20ms)
  let allowVerify = false;
  const traces = [];
  const owner = { ready: true, verify: () => allowVerify };
  const oi = new OwnerInput(owner, (s) => traces.push(s));
  const forwarded = [];
  const loud = new Int16Array(320).fill(900);
  const b64 = Buffer.from(loud.buffer).toString('base64');
  for (let i = 0; i < 105; i++) oi.consume(loud, b64, (f) => forwarded.push(f));
  assert.equal(forwarded.length, 0, 'unverified audio must stay buffered');
  assert.ok(!traces.some((t) => t.startsWith('owner-pending-drop')), `unexpected drop: ${traces.join(',')}`);
  allowVerify = true;
  oi.consume(loud, b64, (f) => forwarded.push(f));
  assert.ok(forwarded.length >= 105, `expected >=105 flushed frames, got ${forwarded.length}`);

  // 5b: FocusInput keeps audio when both tracks match owner during active verified utterance
  const self = 1140, foreign = 1980;
  const fTraces = [];
  const split = { ready: true, submit(x, done) { this.done = done; return true; } };
  const ownerBoth = { ready: true, verify: (x) => x.includes(self) };
  const fi = new FocusInput(split, ownerBoth, (s) => fTraces.push(s));
  const sent = [];
  fi.start([]);
  const feed = (v) => fi.push(new Int16Array(320).fill(v), (q) => sent.push(q[0]));
  for (let i = 0; i < 51; i++) feed(self);
  split.done([new Int16Array(51 * 320).fill(self), new Int16Array(51 * 320).fill(foreign)]);
  for (let i = 0; i < 20; i++) feed(self);
  // Next block: both tracks contain owner (ambiguous dual-match) while carry is active
  split.done([new Int16Array(71 * 320).fill(self), new Int16Array(71 * 320).fill(self)]);
  feed(self);
  assert.ok(fTraces.includes('speech-ambiguous-keep:verified=1,ms=400'), fTraces.join(','));
  assert.equal(sent.length, 20 + 20, '20 frames from first block + 20 preserved frames from second block');
}
console.log('PASS Phase 1 voice gating (2.1s retry buffer + transient ambiguous keep)');

// 6: web-fast.ts keeps comma-separated title clues for "打开一号的，日本北海。"
{
  const mod = { exports: {} };
  const code = buildSync({
    entryPoints: [path.join(root, 'electron/main/desktop/web-fast.ts')],
    bundle: true,
    platform: 'node',
    format: 'cjs',
    external: ['ws'],
    write: false,
  }).outputFiles[0].text;
  new Function('module', 'exports', 'require', code)(mod, mod.exports, require);
  const parsed = mod.exports.parseFastWebIntent('打开一号的，日本北海。', { isBrowserActive: true, extConnected: true });
  assert.deepEqual(parsed, { cmd: 'click_text', query: '一号的，日本北海' });
}
console.log('PASS web-fast comma clue preservation');

// 7: orchestrator.ts guardrail source check
{
  const orchSrc = fs.readFileSync(path.join(root, 'electron/main/orchestrator.ts'), 'utf8');
  assert.ok(orchSrc.includes('actionToolCalled?: boolean;'), 'TurnMeta must track actionToolCalled');
  assert.ok(orchSrc.includes('turnAtCall.actionToolCalled = true;'), 'operate_computer must set actionToolCalled');
  assert.ok(orchSrc.includes('!this.currentTurn.actionToolCalled'), 'assistant reply must check actionToolCalled');
  assert.ok(orchSrc.includes('我刚才没有实际执行点击或打开操作'), 'guardrail fallback message missing');
}
console.log('PASS orchestrator tool-call grounding guardrail');
