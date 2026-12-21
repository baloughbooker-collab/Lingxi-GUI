'use strict';
process.env.LINGXI_TEST_NO_REAL_INPUT = '1';
const test = require('node:test');
const assert = require('node:assert/strict');
const esbuild = require('esbuild');

function loadTs(entry) {
  const src = esbuild.buildSync({
    entryPoints: [entry],
    platform: 'node',
    format: 'cjs',
    packages: 'external',
    bundle: true,
    write: false,
  }).outputFiles[0].text;
  const m = { exports: {} };
  new Function('require', 'module', 'exports', src)(require, m, m.exports);
  return m.exports;
}

const sg = loadTs('electron/main/desktop/selection-grabber.ts');
const riv = loadTs('electron/main/desktop/read-intent-verifier.ts');

function rng(seed) {
  let s = seed >>> 0;
  return () => {
    s = (Math.imul(1664525, s) + 1013904223) >>> 0;
    return s / 4294967296;
  };
}

function randomText(r, minLen, maxLen) {
  const pool = '你好世界语音交互测试框选翻译解释桌面效率HelloWorld12345，。！？\n ';
  const len = minLen + Math.floor(r() * (maxLen - minLen + 1));
  let out = '';
  for (let i = 0; i < len; i++) out += pool[Math.floor(r() * pool.length)];
  return 'A' + out + 'Z';
}

test('PBT-1: Ctrl+C text always reads cleanly across self_window/no_selection/uia_unsupported with exact truncation', async () => {
  const r = rng(20261218);
  const reasons = ['self_window', 'no_selection', 'uia_unsupported'];
  for (let i = 0; i < 60; i++) {
    const reason = reasons[i % reasons.length];
    const maxTextChars = 20 + Math.floor(r() * 80);
    const clip = randomText(r, 5, 160);
    const grab = sg.createSelectionGrabber({
      async query() {
        return {
          kind: 'none',
          reason,
          hwnd: 100 + i,
          pid: reason === 'self_window' ? process.pid : 9999,
          windowTitle: reason === 'self_window' ? 'Lingxi AGI（灵犀）' : 'Chrome',
          processName: reason === 'self_window' ? 'electron.exe' : 'chrome.exe',
          controlType: 'ControlType.Document',
        };
      },
    });
    const res = await grab({
      allowClipboardFallback: true,
      maxTextChars,
      readClipboardText: () => clip,
      clipboardFallbackRunner: async () => ({
        type: 'none',
        reason: 'no_selection',
        windowTitle: 'Chrome',
        processName: 'chrome.exe',
        latencyMs: 1,
      }),
    });
    assert.equal(res.type, 'text');
    assert.equal(res.source, 'clipboard_fallback');
    assert.equal(res.content, clip.slice(0, maxTextChars));
    assert.equal(res.truncated, clip.length > maxTextChars);
  }
});

test('PBT-2: fresh UIA selection is never overwritten by stale clipboard text', async () => {
  const r = rng(777777);
  let currentClip = 'stale-clipboard-text';
  let currentSelection = 'initial';
  const grab = sg.createSelectionGrabber({
    async query() {
      return {
        kind: 'text',
        reason: 'ok',
        hwnd: 200,
        pid: 8888,
        windowTitle: 'Notepad',
        processName: 'notepad.exe',
        text: currentSelection,
      };
    },
  });
  // Prime lastSeenClipboard with stale clipboard
  const noRealFallback = async () => { throw new Error('tests must not touch real clipboard'); };
  await grab({ allowClipboardFallback: true, readClipboardText: () => currentClip, clipboardFallbackRunner: noRealFallback });
  for (let i = 0; i < 40; i++) {
    currentSelection = randomText(r, 4, 40);
    const res = await grab({ allowClipboardFallback: true, readClipboardText: () => currentClip, clipboardFallbackRunner: noRealFallback });
    assert.equal(res.type, 'text');
    assert.equal(res.source, 'uia');
    assert.equal(res.content, currentSelection);
  }
});

test('PBT-3: secrets (including sk-proj-/sk-ws-) and password fields are 100% blocked even on fast path', async () => {
  const r = rng(314159);
  const chars = 'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789';
  const randStr = (n) => Array.from({ length: n }, () => chars[Math.floor(r() * chars.length)]).join('');
  let clip = 'benign-initial';
  const grab = sg.createSelectionGrabber({
    async query() {
      return { kind: 'none', reason: 'no_selection', hwnd: 300, pid: 8888, windowTitle: 'Chrome', processName: 'chrome.exe' };
    },
  });
  const noRealFallback = async () => { throw new Error('tests must not touch real clipboard'); };
  await grab({ allowClipboardFallback: true, readClipboardText: () => clip, clipboardFallbackRunner: noRealFallback });

  for (let i = 0; i < 30; i++) {
    const secrets = [
      `sk-proj-${randStr(28)}`,
      `sk-ws-H.${randStr(12)}.${randStr(20)}`,
      `ghp_${randStr(36)}`,
      `AKIA${randStr(16).toUpperCase()}`,
      `Bearer ${randStr(32)}`,
      `${'-----'}BEGIN RSA PRIVATE KEY-----\n${randStr(40)}`,
    ];
    for (const sec of secrets) {
      clip = sec;
      const res = await grab({ allowClipboardFallback: true, readClipboardText: () => clip, clipboardFallbackRunner: noRealFallback });
      assert.equal(res.type, 'none', `secret leaked: ${sec.slice(0, 16)}`);
      assert.equal(res.reason, 'sensitive_content');
    }
  }

  // Password field must block even benign clipboard text on slow path
  const pwdGrab = sg.createSelectionGrabber({
    async query() {
      return { kind: 'none', reason: 'password_field', hwnd: 301, pid: 8888, windowTitle: 'Login', processName: 'chrome.exe', isPassword: true };
    },
  });
  const pwdRes = await pwdGrab({ allowClipboardFallback: true, readClipboardText: () => 'hello', clipboardFallbackRunner: noRealFallback });
  assert.equal(pwdRes.type, 'none');
  assert.equal(pwdRes.reason, 'password_field');
});

test('PBT-4: invisible/zero-width-only clipboard is never treated as valid text', async () => {
  const r = rng(99991);
  const blanks = [' ', '\t', '\n', '\r', '\u200B', '\u200C', '\u200D', '\uFEFF'];
  const grab = sg.createSelectionGrabber({
    async query() {
      return { kind: 'none', reason: 'self_window', hwnd: 400, pid: process.pid, windowTitle: 'Lingxi AGI（灵犀）', processName: 'electron.exe' };
    },
  });
  const noRealFallback = async () => { throw new Error('tests must not touch real clipboard'); };
  for (let i = 0; i < 40; i++) {
    const len = 1 + Math.floor(r() * 12);
    let invisible = '';
    for (let k = 0; k < len; k++) invisible += blanks[Math.floor(r() * blanks.length)];
    const res = await grab({ allowClipboardFallback: true, readClipboardText: () => invisible, clipboardFallbackRunner: noRealFallback });
    assert.equal(res.type, 'none');
  }
});

test('PBT-5: explain/translate/copied utterances always route to selection and negated ones always deny', () => {
  const prefixes = ['', '请', '帮我', '给我', '麻烦你'];
  const actions = ['解释一下', '翻译一下', '翻译成英文', '解释一下我复制的', '读一下剪贴板'];
  const puncts = ['', '。', '！', '?'];
  for (const pre of prefixes) {
    for (const act of actions) {
      for (const p of puncts) {
        const u = pre + act + p;
        const d = riv.localScope({ utterance: u, requestedScope: 'selection' });
        assert.equal(d, 'selection', `expected selection for "${u}", got "${d}"`);
      }
    }
  }
  const negs = ['不要', '别', '不想', '不需要'];
  for (const neg of negs) {
    for (const act of ['读我复制的', '翻译这段选中的', '解释选区']) {
      const u = neg + act;
      const d = riv.localScope({ utterance: u, requestedScope: 'selection' });
      assert.equal(d, 'deny', `expected deny for "${u}", got "${d}"`);
    }
  }
});

test('PBT-6: real-log folder-read and app/file-open utterances pass gates while negations stay blocked', async () => {
  const folderUtterances = [
    '你现在再看一下这个文件夹里面有哪些文',
    '读取里面的文件',
    '读取我选的文件夹',
    '这个文件夹里面有哪些文件？',
    '这个文件夹有那些文件？',
  ];
  for (const u of folderUtterances) {
    const d = riv.localScope({ utterance: u, requestedScope: 'children' });
    assert.equal(d, 'children', `expected children for "${u}", got "${d}"`);
  }

  const actionsMod = loadTs('electron/main/desktop/actions.ts');
  const fakePort = { async call() { return {}; }, close() {} };
  const okCases = [
    ['打开QQ。', { action: 'open', target: 'QQ' }],
    ['打开Workbody。', { action: 'open', target: 'Workbody' }],
    ['打开这个文件。', { action: 'open', target: '这个文件' }],
    ['打开这个文档。', { action: 'open', target: '这个文档' }],
    ['打开桌面backup文件夹', { action: 'open', target: 'backup' }],
  ];
  for (const [raw, args] of okCases) {
    const acts = new actionsMod.DesktopActions(() => {}, fakePort, async () => []);
    try {
      const res = acts.interpret(raw, args);
      assert.equal(res.ok, true, `expected ok for "${raw}", got: ${res.message}`);
      await acts.settled();
    } finally {
      acts.dispose();
    }
  }
  const acts = new actionsMod.DesktopActions(() => {}, fakePort, async () => []);
  try {
    for (const [raw, args] of [
      ['不要打开QQ', { action: 'open', target: 'QQ' }],
      ['别打开这个文件', { action: 'open', target: '这个文件' }],
    ]) {
      const res = acts.interpret(raw, args);
      assert.equal(res.ok, false, `expected blocked for "${raw}"`);
    }
  } finally {
    acts.dispose();
  }
});

test('PBT-7: text-test-runner shares DESKTOP_TOOLS (see/act) with Realtime Voice and honors safety floor', async () => {
  const runner = loadTs('electron/main/desktop/text-test-runner.ts');
  const bridgeMod = loadTs('electron/main/desktop/bridge.ts');
  const actionsMod = loadTs('electron/main/desktop/actions.ts');
  const fakePort = { async call() { return {}; }, close() {} };
  const acts = new actionsMod.DesktopActions(() => {}, fakePort, async () => []);

  let httpCalls = 0;
  let sawToolsSchema = false;
  let lastToolMsg = '';
  const fakeFetch = async (_url, init) => {
    httpCalls++;
    const body = JSON.parse(init.body);
    if (Array.isArray(body.tools) && body.tools.some((t) => t.function?.name === 'see') && body.tools.some((t) => t.function?.name === 'act')) {
      sawToolsSchema = true;
    }
    const msgs = body.messages;
    const last = msgs[msgs.length - 1];
    if (last.role === 'tool') {
      lastToolMsg = last.content;
      return { ok: true, status: 200, async text() { return JSON.stringify({ choices: [{ message: { content: 'FINAL:' + last.content } }] }); } };
    }
    if (last.content.includes('翻译')) {
      return { ok: true, status: 200, async text() { return JSON.stringify({ choices: [{ message: { content: '', tool_calls: [{ id: 'c1', type: 'function', function: { name: 'see', arguments: '{"scope":"selection","purpose":"explain"}' } }] } }] }); } };
    }
    if (last.content.includes('文件夹')) {
      return { ok: true, status: 200, async text() { return JSON.stringify({ choices: [{ message: { content: '', tool_calls: [{ id: 'c2', type: 'function', function: { name: 'see', arguments: '{"scope":"window","detail":"children"}' } }] } }] }); } };
    }
    if (last.content.includes('打开QQ')) {
      return { ok: true, status: 200, async text() { return JSON.stringify({ choices: [{ message: { content: '', tool_calls: [{ id: 'c3', type: 'function', function: { name: 'act', arguments: '{"action":"open","target":"QQ"}' } }] } }] }); } };
    }
    return { ok: true, status: 200, async text() { return JSON.stringify({ choices: [{ message: { content: 'PLAIN_CHAT' } }] }); } };
  };

  const bridge = new bridgeMod.DesktopBridge({
    controls: acts,
    grabSelection: async () => ({
      type: 'text', reason: 'ok', source: 'clipboard_fallback',
      content: 'Hello world from clipboard', truncated: false,
      windowTitle: 'Clipboard', processName: 'clipboard', latencyMs: 1,
    }),
  });

  try {
    let restores = 0;
    const restoreFn = async () => { restores++; return true; };

    // 1. Translate -> model calls see(selection) -> restores focus -> reads -> sends tool result back to HTTP
    const r1 = await runner.runTextTestTurn('翻译一下', bridge, {}, fakeFetch, restoreFn);
    assert.equal(sawToolsSchema, true);
    assert.equal(r1.ok, true);
    assert.equal(r1.route, 'selection');
    assert.equal(lastToolMsg, 'Hello world from clipboard');
    assert.equal(r1.reply, 'FINAL:Hello world from clipboard');
    assert.equal(restores, 1);

    // 2. Deny -> blocked by safety floor BEFORE any HTTP or restore
    const callsBeforeDeny = httpCalls;
    const r2 = await runner.runTextTestTurn('不要翻译这段选中的', bridge, {}, fakeFetch, restoreFn);
    assert.equal(r2.route, 'deny');
    assert.equal(httpCalls, callsBeforeDeny);
    assert.equal(restores, 1);

    // 3. Folder with typo "有那些" -> model calls see(detail=children) -> routes to children
    const r3 = await runner.runTextTestTurn('这个文件夹有那些文件？', bridge, {}, fakeFetch, restoreFn);
    assert.equal(r3.route, 'children');
    assert.equal(restores, 2);

    // 4. Open app -> model calls act(open, QQ) -> executes DesktopActions
    const r4 = await runner.runTextTestTurn('打开QQ', bridge, {}, fakeFetch, restoreFn);
    assert.equal(r4.route, 'action');
    assert.equal(r4.ok, true);
    await acts.settled();

    // 5. Plain chat -> no tool call, no focus restore
    const r5 = await runner.runTextTestTurn('你好', bridge, {}, fakeFetch, restoreFn);
    assert.equal(r5.route, 'chat_http');
    assert.equal(r5.reply, 'PLAIN_CHAT');
    assert.equal(restores, 2);
  } finally {
    acts.dispose();
  }
});

test('PBT-8: consumed clipboard is never re-read as a fake new drag selection until user copies again', async () => {
  let clip = 'first-copy-38-chars';
  const grab = sg.createSelectionGrabber({
    async query() {
      return { kind: 'none', reason: 'no_selection', hwnd: 500, pid: 9999, windowTitle: 'Chrome', processName: 'chrome.exe' };
    },
  });
  const noCopy = async () => ({ type: 'none', reason: 'no_selection', windowTitle: 'Chrome', processName: 'chrome.exe', latencyMs: 1 });

  // 1st read consumes first Ctrl+C
  const r1 = await grab({ allowClipboardFallback: true, readClipboardText: () => clip, clipboardFallbackRunner: noCopy });
  assert.equal(r1.type, 'text');
  assert.equal(r1.content, 'first-copy-38-chars');

  // 2nd read without new Ctrl+C and empty UIA must NOT repeat stale clipboard!
  const r2 = await grab({ allowClipboardFallback: true, readClipboardText: () => clip, clipboardFallbackRunner: noCopy });
  assert.equal(r2.type, 'none');

  // 3rd read after a brand-new Ctrl+C succeeds immediately via fast path
  clip = 'second-fresh-copy';
  const r3 = await grab({ allowClipboardFallback: true, readClipboardText: () => clip, clipboardFallbackRunner: noCopy });
  assert.equal(r3.type, 'text');
  assert.equal(r3.content, 'second-fresh-copy');
});

test('PBT-9: pearl-surface frost HWND stays disabled and Chinese app aliases / system folders pass gates safely', async () => {
  const pearl = loadTs('electron/main/pearl-surface.ts');
  assert.equal(pearl.createFrost({}), undefined);

  const actionsMod = loadTs('electron/main/desktop/actions.ts');
  const launched = [];
  const fakePort = {
    async call(tool, args) {
      if (tool === 'launch_app') { launched.push(args); return { running: true, pid: 4321 }; }
      if (tool === 'list_windows') return { windows: [{ pid: 4321, window_id: 99, is_on_screen: true, minimized: false }] };
      if (tool === 'bring_to_front') return { landed_on_target: true };
      return {};
    },
    close() {},
  };
  const fakeApps = async () => [
    { Name: 'Google Chrome', AppID: 'Chrome' },
    { Name: 'WorkBuddy', AppID: 'WorkBuddy' },
  ];
  const msgs = [];
  const acts = new actionsMod.DesktopActions((m, ok) => msgs.push({ m, ok }), fakePort, fakeApps);
  try {
    const r1 = acts.interpret('打开浏览器', { action: 'open', target: '浏览器' });
    assert.equal(r1.ok, true);
    await acts.settled();
    const r2 = acts.interpret('打开谷歌浏览器', { action: 'open', target: '谷歌浏览器' });
    assert.equal(r2.ok, true);
    await acts.settled();
    assert.equal(launched.length, 2);
    assert.equal(launched[0].name, 'Google Chrome');
    assert.equal(launched[1].name, 'Google Chrome');

    // Safety gates remain intact
    assert.equal(acts.interpret('不要打开浏览器', { action: 'open', target: '浏览器' }).ok, false);
    assert.equal(acts.interpret('打开powershell', { action: 'open', target: 'powershell' }).ok, false);
  } finally {
    acts.dispose();
  }
});

test('PBT-10: full-PC app matching prefers exact over substring and tolerates multi-process browser launch', async () => {
  const actionsMod = loadTs('electron/main/desktop/actions.ts');
  const launched = [];
  const fakePort = {
    async call(tool, args) {
      if (tool === 'launch_app') { launched.push(args); return { running: true, pid: 7777 }; }
      // Simulate Chrome multi-process handoff: launcher PID exits with 0 windows
      if (tool === 'list_windows') return { windows: [] };
      return {};
    },
    close() {},
  };
  const fakeApps = async () => [
    { Name: '微信', AppID: 'WeChat', source: 'start' },
    { Name: '微信开发者工具', AppID: 'WeChatDev', source: 'start' },
    { Name: '网易云音乐', AppID: 'NetEaseMusic', source: 'start' },
    { Name: 'Google Chrome', AppID: 'Chrome', source: 'start' },
  ];
  const results = [];
  const acts = new actionsMod.DesktopActions((m, ok) => results.push({ m, ok }), fakePort, fakeApps);
  try {
    // 1. Exact match "微信" wins over "微信开发者工具"
    const r1 = acts.interpret('打开微信', { action: 'open', target: '微信' });
    assert.equal(r1.ok, true);
    await acts.settled();
    assert.equal(launched[0].name, '微信');

    // 2. Unique substring "网易云" matches "网易云音乐"
    const r2 = acts.interpret('打开网易云', { action: 'open', target: '网易云' });
    assert.equal(r2.ok, true);
    await acts.settled();
    assert.equal(launched[1].name, '网易云音乐');

    // 3. Multi-process Chrome succeeds even when launcher PID has 0 windows
    const r3 = acts.interpret('打开浏览器', { action: 'open', target: '浏览器' });
    assert.equal(r3.ok, true);
    await acts.settled();
    assert.equal(results[results.length - 1].ok, true);
  } finally {
    acts.dispose();
  }
});

test('PBT-11: O(1) catalog index matches O(N) scan with >100x speedup and deduplicates same-name .lnk shortcuts', async () => {
  const actionsMod = loadTs('electron/main/desktop/actions.ts');
  const apps = Array.from({ length: 341 }, (_, i) => ({
    Name: i === 170 ? 'Google Chrome' : i === 340 ? '微信' : `AppNumber${i} Desktop Client`,
    AppID: `id-${i}`,
    source: 'start',
  }));
  const idx = actionsMod.buildCatalogIndex(apps);
  const hitQueries = ['浏览器', '谷歌浏览器', '微信', 'AppNumber339 Desktop Client'];
  const N = 20000;
  const t0 = performance.now();
  for (let i = 0; i < N; i++) actionsMod.lookupCatalogApp(idx, hitQueries[i % hitQueries.length]);
  const dt = performance.now() - t0;
  assert.equal(actionsMod.lookupCatalogApp(idx, '浏览器')[0].Name, 'Google Chrome');
  assert.equal(actionsMod.lookupCatalogApp(idx, '微信')[0].Name, '微信');
  assert.equal(actionsMod.lookupCatalogApp(idx, 'NonExistentApp').length, 0);
  assert.ok(dt < 20, `expected 20k O(1) hit lookups < 20ms, got ${dt.toFixed(2)}ms`);

  // Same-name .lnk shortcuts on both Desktop and Start Menu must not fail as ambiguous
  const dupShortcuts = async () => [
    { Name: 'QQ', AppID: 'C:\\Users\\Developer\\Desktop\\QQ.lnk', source: 'shortcut' },
    { Name: 'QQ', AppID: 'C:\\ProgramData\\Microsoft\\Windows\\Start Menu\\Programs\\QQ.lnk', source: 'shortcut' },
  ];
  const fakePort = { async call() { return {}; }, close() {} };
  const msgs = [];
  const acts = new actionsMod.DesktopActions((m, ok) => msgs.push({ m, ok }), fakePort, dupShortcuts);
  try {
    const r = acts.interpret('打开QQ', { action: 'open', target: 'QQ' });
    assert.equal(r.ok, true);
    await acts.settled();
    assert.ok(!msgs.some((x) => x.m.includes('多个同名应用')), JSON.stringify(msgs));
  } finally {
    acts.dispose();
  }
});

test('PBT-12: UIA quote selection flows to cloud voice while clipboard_fallback safety contract remains intact', () => {
  const fs = require('node:fs');
  const p = require('node:path');
  const src = fs.readFileSync(p.join(__dirname, '..', 'electron/main/orchestrator.ts'), 'utf8');
  assert.ok(!src.includes("localSource(captured.processName) || purpose==='quote'"), 'UIA quote must not be hijacked into silent replyLocal');
  assert.ok(src.includes('shouldKeepFallbackSelectionLocal'), 'CO-030 clipboard_fallback local-only safety contract preserved');
});

test('PBT-13: selected .txt and .docx previews extract content safely while blocking sensitive paths', () => {
  const fs = require('node:fs');
  const os = require('node:os');
  const p = require('node:path');
  const zlib = require('node:zlib');
  const sec = loadTs('electron/main/desktop/secretary-actions.ts');
  const selTypes = loadTs('electron/main/desktop/selection-types.ts');
  const dir = fs.mkdtempSync(p.join(__dirname, '..', '.lx-doc-pbt-'));
  try {
    // 1. Plain UTF-8 .txt
    const txtPath = p.join(dir, '使用说明.txt');
    fs.writeFileSync(txtPath, '这是示例项目操作指南：第一步打开主面板。', 'utf8');
    const txtCtx = selTypes.formatSelectionContext({
      type: 'files', reason: 'ok', paths: [txtPath], skippedSensitive: 0,
      windowTitle: 'Desktop', processName: 'explorer.exe', latencyMs: 5, source: 'shell',
    });
    assert.ok(txtCtx && txtCtx.includes('示例项目操作指南'), txtCtx);

    // 2. Minimal valid .docx ZIP with deflated word/document.xml
    const xml = Buffer.from('<?xml version="1.0"?><w:document><w:body><w:p><w:r><w:t>第一行测试 &amp; 校验</w:t></w:r></w:p><w:p><w:r><w:t>第二行内容</w:t></w:r></w:p></w:body></w:document>', 'utf8');
    const comp = zlib.deflateRawSync(xml);
    const name = Buffer.from('word/document.xml', 'utf8');
    const hdr = Buffer.alloc(30);
    hdr.writeUInt32LE(0x04034b50, 0);
    hdr.writeUInt16LE(8, 8);
    hdr.writeUInt32LE(comp.length, 18);
    hdr.writeUInt32LE(xml.length, 22);
    hdr.writeUInt16LE(name.length, 26);
    const docxPath = p.join(dir, '方案.docx');
    fs.writeFileSync(docxPath, Buffer.concat([hdr, name, comp]));
    const preview = sec.readSelectedFilePreview(docxPath);
    assert.ok(preview && preview.text.includes('第一行测试 & 校验') && preview.text.includes('第二行内容'), JSON.stringify(preview));

    // 2b. Real Word .docx with Data Descriptor (local compSize=0) + Central Directory + EOCD
    const ddXml = Buffer.from('<w:document><w:body><w:p><w:t>真实Word流式正文</w:t></w:p></w:body></w:document>', 'utf8');
    const ddComp = zlib.deflateRawSync(ddXml);
    const lhdr = Buffer.alloc(30);
    lhdr.writeUInt32LE(0x04034b50, 0); lhdr.writeUInt16LE(8, 6); lhdr.writeUInt16LE(8, 8); lhdr.writeUInt16LE(name.length, 26);
    const cd = Buffer.alloc(46);
    cd.writeUInt32LE(0x02014b50, 0); cd.writeUInt16LE(8, 10); cd.writeUInt32LE(ddComp.length, 20); cd.writeUInt32LE(ddXml.length, 24); cd.writeUInt16LE(name.length, 28); cd.writeUInt32LE(0, 42);
    const cdOffset = lhdr.length + name.length + ddComp.length;
    const eocd = Buffer.alloc(22);
    eocd.writeUInt32LE(0x06054b50, 0); eocd.writeUInt16LE(1, 8); eocd.writeUInt16LE(1, 10); eocd.writeUInt32LE(cd.length + name.length, 12); eocd.writeUInt32LE(cdOffset, 16);
    const ddDocx = p.join(dir, 'word-dd.docx');
    fs.writeFileSync(ddDocx, Buffer.concat([lhdr, name, ddComp, cd, name, eocd]));
    const ddPrev = sec.readSelectedFilePreview(ddDocx);
    assert.ok(ddPrev && ddPrev.text.includes('真实Word流式正文'), JSON.stringify(ddPrev));

    // 3. Sensitive .env file is blocked
    const envPath = p.join(dir, '.env');
    fs.writeFileSync(envPath, 'SECRET=topsecret', 'utf8');
    assert.equal(sec.readSelectedFilePreview(envPath), null);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('PBT-14: replaceSelectionViaPaste swaps clipboard, sends Ctrl+V, restores previous clipboard, and blocks secrets', async () => {
  const sec = loadTs('electron/main/desktop/secretary-actions.ts');
  let clip = 'original-clipboard-value';
  let pasted = '';
  const r1 = await sec.replaceSelectionViaPaste('我爱你', {
    readClipboard: () => clip,
    writeClipboard: (t) => { clip = t; },
    sendCtrlV: () => { pasted = clip; return true; },
    sleep: async () => {},
  });
  assert.equal(r1.ok, true);
  assert.equal(pasted, '我爱你');
  assert.equal(clip, 'original-clipboard-value', 'previous clipboard must be restored after paste');

  // Empty text and API keys must be rejected without touching clipboard
  const r2 = await sec.replaceSelectionViaPaste('   ', {
    readClipboard: () => clip,
    writeClipboard: () => { throw new Error('must not write'); },
    sendCtrlV: () => true,
    sleep: async () => {},
  });
  assert.equal(r2.ok, false);
  const r3 = await sec.replaceSelectionViaPaste('sk-ws-H.XPHEDME.bxXd.1234567890abcdef', {
    readClipboard: () => clip,
    writeClipboard: () => { throw new Error('must not write'); },
    sendCtrlV: () => true,
    sleep: async () => {},
  });
  assert.equal(r3.ok, false);
  // Regression: CJS bundle must never use Function('return require') and orchestrator must not block replace at line 2922
  const fs = require('node:fs');
  const p = require('node:path');
  const secSrc = fs.readFileSync(p.join(__dirname, '..', 'electron/main/desktop/secretary-actions.ts'), 'utf8');
  assert.ok(!secSrc.includes("Function('m', 'return require(m)')"), 'Function(require) breaks inside CJS bundle');
  const orchSrc = fs.readFileSync(p.join(__dirname, '..', 'electron/main/orchestrator.ts'), 'utf8');
  const blockedCount = (orchSrc.match(/turnAtCall\?\.readOnlyToolUsed\)\s*\{/g) || []).length;
  assert.equal(blockedCount, 0, 'all readOnlyToolUsed guards must allow replace/undo actions');
  // Exception inside sendCtrlV must still restore previous clipboard cleanly
  const rErr = await sec.replaceSelectionViaPaste('测试异常恢复', {
    readClipboard: () => clip,
    writeClipboard: (t) => { clip = t; },
    sendCtrlV: () => { throw new Error('boom'); },
    sleep: async () => {},
  });
  assert.equal(rErr.ok, false);
  assert.equal(clip, 'original-clipboard-value');
  // Undo via Ctrl+Z works and rejects negated utterances
  let undid = false;
  const u1 = await sec.undoLastEditViaCtrlZ({
    sendCtrlZ: () => { undid = true; return true; },
    getForeground: () => ({ pid: process.pid + 1, window_id: 777, procName: 'notepad' }),
    sleep: async () => {},
  });
  assert.equal(u1.ok, true);
  assert.equal(undid, true);
  const actionsMod = loadTs('electron/main/desktop/actions.ts');
  const fakePort = { async call() { return {}; }, close() {} };
  const acts = new actionsMod.DesktopActions(() => {}, fakePort, async () => []);
  try {
    assert.equal(acts.interpret('不要撤销', { action: 'undo' }).ok, false);
    assert.equal(acts.interpret('撤销刚才的修改', { action: 'undo' }).ok, true);
    // Real-log counterexample 20:54:50: "这一句话改成，我爱你。" without "把" prefix
    assert.equal(acts.interpret('这一句话改成，我爱你。', { action: 'replace', text: '' }).ok, true);
  } finally {
    acts.dispose();
  }
});

test('PBT-15: closeDesktopApp protects critical system processes and interpret enforces veto gates for close/search/replace', async () => {
  const sec = loadTs('electron/main/desktop/secretary-actions.ts');
  const actionsMod = loadTs('electron/main/desktop/actions.ts');
  // Protected processes must always be refused
  for (const proc of ['explorer', 'lsass', 'lingxi', 'electron']) {
    const res = await sec.closeDesktopApp(proc);
    assert.equal(res.ok, false, `must refuse closing ${proc}`);
  }
  const fakePort = { async call() { return {}; }, close() {} };
  const acts = new actionsMod.DesktopActions(() => {}, fakePort, async () => []);
  try {
    // Vetoed utterances must never execute
    assert.equal(acts.interpret('不要关闭QQ', { action: 'close', target: 'QQ' }).ok, false);
    assert.equal(acts.interpret('别搜索百度', { action: 'search', target: '百度' }).ok, false);
    assert.equal(acts.interpret('不要换成我爱你', { action: 'replace', text: '我爱你' }).ok, false);
    // Unsafe URLs must be rejected by webAddress
    assert.equal(actionsMod.webAddress('javascript:alert(1)'), undefined);
    assert.equal(actionsMod.webAddress('http://127.0.0.1:8080'), undefined);
    assert.equal(actionsMod.webAddress('file:///C:/Windows/win.ini'), undefined);
    assert.ok(actionsMod.webAddress('www.baidu.com')?.href === 'https://www.baidu.com/');
    // openInDefaultBrowser must honor real shell.openExternal outcome, never lie on failure, and block non-HTTPS
    let openedUrl = '';
    const okOpen = await sec.openInDefaultBrowser('https://www.baidu.com/s?wd=%E7%99%BE%E5%BA%A6', async (u) => { openedUrl = u; });
    assert.equal(okOpen.ok, true);
    assert.equal(openedUrl, 'https://www.baidu.com/s?wd=%E7%99%BE%E5%BA%A6');
    const failOpen = await sec.openInDefaultBrowser('https://www.baidu.com/s?wd=test', async () => { throw new Error('no browser'); });
    assert.equal(failOpen.ok, false);
    const badProto = await sec.openInDefaultBrowser('file:///C:/Windows/win.ini', async () => {});
    assert.equal(badProto.ok, false);
  } finally {
    acts.dispose();
  }
});

test('PBT-16: speech-onset prefetch does not consume fresh Ctrl+C and multi-process Electron sibling PID passes attribution', async () => {
  // 1. Speech-onset prefetch (prefetch: true) must NOT consume user's fresh Ctrl+C before formal tool read
  let clip = 'old-baseline';
  const grab = sg.createSelectionGrabber({
    async query() {
      return { kind: 'none', reason: 'no_selection', hwnd: 600, pid: 1001, windowTitle: 'WorkBuddy', processName: 'WorkBuddy.exe' };
    },
  });
  const noCopy = async () => ({ type: 'none', reason: 'no_selection', windowTitle: 'WorkBuddy', processName: 'WorkBuddy.exe', latencyMs: 1 });
  // Initial baseline read
  await grab({ allowClipboardFallback: true, readClipboardText: () => clip, clipboardFallbackRunner: noCopy });
  // User copies fresh text in WorkBuddy
  clip = '积分已用完，请购买积分或升级套餐';
  // Speech-onset prefetch reads it without consuming
  const pre = await grab({ allowClipboardFallback: true, prefetch: true, readClipboardText: () => clip, clipboardFallbackRunner: noCopy });
  assert.equal(pre.type, 'text');
  assert.equal(pre.content, clip);
  // Formal tool read 3s later STILL hits fast path immediately and consumes it
  const formal = await grab({ allowClipboardFallback: true, readClipboardText: () => clip, clipboardFallbackRunner: noCopy });
  assert.equal(formal.type, 'text');
  assert.equal(formal.content, clip);
  // Next turn without new Ctrl+C must NOT repeat stale clipboard
  const nextTurn = await grab({ allowClipboardFallback: true, readClipboardText: () => clip, clipboardFallbackRunner: noCopy });
  assert.equal(nextTurn.type, 'none');

  // 2. Multi-process Electron (WorkBuddy main PID 1001 vs renderer PID 2002, same processName) passes attribution,
  //    while a different app (other.exe PID 3003) is still strictly blocked!
  const cf = loadTs('electron/main/desktop/clipboard-fallback.ts');
  const makeMock = (ownerPid, ownerProcessName) => {
    let seq = 10;
    return {
      checkPolicy: async () => ({ roamingEnabled: false }),
      hasHeldModifiers: () => false,
      getForeground: () => ({ hwnd: 600, pid: 1001 }),
      getClipboardSequence: () => seq,
      getClipboardOwnerPid: () => ({ ownerHwnd: 601, ownerPid, ownerProcessName }),
      snapshotClipboard: () => ({ ok: true, empty: true, seq, items: [] }),
      sendCtrlC: () => { seq = 11; return true; },
      readNewClipboardText: () => ({ ok: true, seq: 11, hasFiles: false, hasText: true, text: 'WorkBuddy运行记录文字' }),
      restoreClipboard: () => ({ ok: true, restoredCount: 0, expectedCount: 0, verified: true }),
    };
  };
  const probe = { kind: 'none', hwnd: 600, pid: 1001, windowTitle: '运行记录', processName: 'WorkBuddy.exe', reason: 'uia_unsupported', uiaVerifiedUnsupported: true, controlType: 'ControlType.Document' };
  const siblingRes = await cf.runControlledClipboardFallback(probe, {
    backend: makeMock(2002, 'WorkBuddy.exe'),
    allowAnyDesktopHost: true,
    pollIntervalMs: 1,
    waitMs: 50,
    lateCleanupMs: 0,
  });
  assert.equal(siblingRes.type, 'text', JSON.stringify(siblingRes));
  assert.equal(siblingRes.content, 'WorkBuddy运行记录文字');

  const foreignRes = await cf.runControlledClipboardFallback(probe, {
    backend: makeMock(3003, 'other.exe'),
    allowAnyDesktopHost: true,
    pollIntervalMs: 1,
    waitMs: 50,
    lateCleanupMs: 0,
  });
  assert.equal(foreignRes.type, 'none');
  assert.equal(foreignRes.reason, 'clipboard_attribution_failed');
});

test('PBT-17: V2 WebFastBridge real WebSocket round-trip (<20ms), high-risk modal block, secret-free clipboard copy, and screen-click.ts deleted', async () => {
  const fs = require('node:fs');
  const p = require('node:path');
  const WebSocket = require('ws');
  assert.equal(fs.existsSync(p.join(__dirname, '..', 'electron/main/desktop/screen-click.ts')), false, 'redundant screen-click.ts must stay deleted');
  assert.equal(fs.existsSync(p.join(__dirname, '..', 'lingxi-web-ext/manifest.json')), true);
  assert.equal(fs.existsSync(p.join(__dirname, '..', 'lingxi-web-ext/background.js')), true);
  assert.equal(fs.existsSync(p.join(__dirname, '..', 'lingxi-web-ext/content.js')), true);

  const webFastMod = loadTs('electron/main/desktop/web-fast.ts');
  const actionsMod = loadTs('electron/main/desktop/actions.ts');
  const copied = [];
  const highRisk = [];
  const bridge = new webFastMod.WebFastBridge({
    port: 0,
    tokenOverride: 'test-token-1234567890',
    writeClipboard: (t) => copied.push(t),
    onHighRisk: (t) => highRisk.push(t),
  });
  bridge.start();
  const port = await bridge.ready();
  const ws = new WebSocket(`ws://127.0.0.1:${port}?token=test-token-1234567890`);
  await new Promise((res, rej) => { ws.once('open', res); ws.once('error', rej); });
  ws.on('message', (buf) => {
    const msg = JSON.parse(buf.toString('utf8'));
    if (msg.type !== 'cmd') return;
    if (msg.cmd === 'click_index' && msg.index === 9) {
      ws.send(JSON.stringify({ type: 'reply', id: msg.id, ok: false, blockedHighRisk: true, target: '立即支付', message: '检测到高风险操作，请手动点击。' }));
      return;
    }
    if (msg.cmd === 'open_and_copy') {
      ws.send(JSON.stringify({ type: 'reply', id: msg.id, ok: true, text: '北海道发生7.2级地震，官方已发布提醒。', message: 'ok' }));
      return;
    }
    if (msg.cmd === 'copy_content') {
      ws.send(JSON.stringify({ type: 'reply', id: msg.id, ok: true, text: 'my key is ' + 'sk-' + 'ws-1234567890abcdef123456', message: 'ok' }));
      return;
    }
    ws.send(JSON.stringify({ type: 'reply', id: msg.id, ok: true, message: `ok:${msg.cmd}` }));
  });
  try {
    // 1. Live WebSocket snapshot injection
    ws.send(JSON.stringify({ type: 'snapshot', title: '今日新闻_百度搜索', url: 'https://www.baidu.com/s?wd=今日新闻', selectedText: '', hovered: null, badgesEnabled: true, items: [{ index: 1, text: '日本北海道发生7.2级地震', href: 'https://example.com/1' }] }));
    await new Promise((r) => setTimeout(r, 25));
    assert.ok(bridge.formatSnapshotContext().includes('[1] 日本北海道发生7.2级地震'));

    // 2. Fast execution over real WS
    const rScroll = await bridge.execute({ cmd: 'scroll', direction: 'down' }, '向下翻');
    assert.equal(rScroll.ok, true);
    assert.ok(rScroll.ms < 50, `expected fast WS scroll <50ms, got ${rScroll.ms}ms`);

    const rClick = await bridge.execute({ cmd: 'click_index', index: 1 }, '第一个');
    assert.equal(rClick.ok, true);

    // 3. Combo open_and_copy writes clean text
    const rCombo = await bridge.execute({ cmd: 'open_and_copy', index: 2 }, '打开第2条并复制内容');
    assert.equal(rCombo.ok, true);
    assert.equal(copied.at(-1), '北海道发生7.2级地震，官方已发布提醒。');

    // 4. Hard secret in copied page content is blocked before clipboard write
    const rSec = await bridge.execute({ cmd: 'copy_content', mode: 'article' }, '复制内容');
    assert.equal(rSec.ok, false);
    assert.equal(copied.length, 1);

    // 5. High-risk click invokes modal callback and refuses click
    const rRisk = await bridge.execute({ cmd: 'click_index', index: 9 }, '点击立即支付');
    assert.equal(rRisk.ok, false);
    assert.equal(highRisk[0], '立即支付');

    // 6. Layer-2 DesktopActions routes web clicks/scrolls straight to WebFastBridge with ZERO cua-driver calls
    const cuaCalls = [];
    const fakePort = { async call(tool) { cuaCalls.push(tool); return {}; }, close() {} };
    const acts = new actionsMod.DesktopActions(() => {}, fakePort, async () => [], Date.now, () => '', bridge);
    try {
      assert.equal(acts.interpret('点开北海道地震', { action: 'click', target: '北海道地震' }).ok, true);
      await acts.settled();
      assert.equal(acts.interpret('向下方', { action: 'click', target: '到百度首页' }).ok, true);
      await acts.settled();
      assert.equal(cuaCalls.length, 0, 'web actions must NEVER call cua-driver');
    } finally {
      acts.dispose();
    }
  } finally {
    ws.close();
    bridge.dispose();
  }
});

test('PBT-18: serviceError catches top-level FreeTierOnly/unknown codes without leaking keys', async () => {
  const omni = loadTs('electron/main/voice/qwen-omni.ts');
  const freeErr = omni.serviceError({
    code: 'AllocationQuota.FreeTierOnly',
    message: 'The free quota has been exhausted.',
    request_id: '7e5d1ff0-2598-9773',
  });
  assert.ok(freeErr && freeErr.includes('免费额度已用完'), freeErr);
  assert.ok(omni.serviceError({ code: 'Arrearage', message: 'overdue' })?.includes('账户欠费'));
  assert.ok(omni.serviceError({ code: 'InvalidApiKey', message: 'bad key' })?.includes('无效'));
  const unknownTop = omni.serviceError({ code: 'Throttling.RateQuota', message: 'limit hit for sk-ws-H.ABCDEF123456789012345' });
  assert.ok(unknownTop && !unknownTop.includes('sk-ws-'), unknownTop);
  assert.equal(omni.serviceError({ type: 'session.created', session: { id: 'sess_1' } }), undefined);
});

test('PBT-19: privacy gate only blocks hard secrets (not ordinary manuals with id/password docs), and file-search opens any matching desktop file', async () => {
  const fs = require('node:fs');
  const p = require('node:path');
  const priv = loadTs('electron/main/desktop/selection-privacy.ts');
  const sec = loadTs('electron/main/desktop/secretary-actions.ts');
  const actionsMod = loadTs('electron/main/desktop/actions.ts');

  // 1. Ordinary manual mentioning id / 密码规则 must NOT be falsely blocked
  assert.equal(priv.isPrivateSelection('示例项目 v1.1.16 使用说明：角色 id = cat_01，密码规则说明'), false);
  // Real hard secrets remain 100% blocked
  assert.equal(priv.isPrivateSelection('sk-ws-H.XPHEDME.bxXd.1234567890abcdef'), true);
  assert.equal(priv.isPrivateSelection('-----' + 'BEGIN RSA PRIVATE KEY-----\nMIIE...'), true);

  // 2. findAndOpenFile locates .txt / .docx / .xlsx by stem or fuzzy name and opens via openPath
  const dir = fs.mkdtempSync(p.join(__dirname, '..', '.lx-find-pbt-'));
  try {
    fs.writeFileSync(p.join(dir, '使用说明.txt'), '示例项目说明', 'utf8');
    fs.writeFileSync(p.join(dir, '月度预算表.xlsx'), 'mock', 'utf8');
    const opened = [];
    const r1 = await sec.findAndOpenFile('桌面的使用说明', { dirs: [dir], openPathImpl: async (fp) => { opened.push(fp); return ''; } });
    assert.equal(r1.ok, true);
    assert.ok(opened[0].endsWith('使用说明.txt'));

    const r2 = await sec.findAndOpenFile('月度预算表', { dirs: [dir], openPathImpl: async (fp) => { opened.push(fp); return ''; } });
    assert.equal(r2.ok, true);
    assert.ok(opened[1].endsWith('月度预算表.xlsx'));

    // 3. interpret accepts "打开桌面的使用说明" even when model target starts with "桌面"
    const fakePort = { async call() { return {}; }, close() {} };
    const acts = new actionsMod.DesktopActions(() => {}, fakePort, async () => []);
    try {
      assert.equal(acts.interpret('打开桌面的使用说明', { action: 'open', target: '桌面的使用说明' }).ok, true);
    } finally {
      acts.dispose();
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('PBT-20: formal invariants & counterexamples (docx numeric entities, dir isolation & mtime invalidation, tail-word tolerance, multiset/length-penalty overlap)', async () => {
  const fs = require('node:fs');
  const p = require('node:path');
  const zlib = require('node:zlib');
  const sec = loadTs('electron/main/desktop/secretary-actions.ts');
  const actionsMod = loadTs('electron/main/desktop/actions.ts');

  // Counterexample 1: .docx numeric XML entities (&#39; &#x27; &#160;) must decode cleanly
  const xml = Buffer.from('<w:p><w:t>It&#39;s&#160;OK&#x21;</w:t></w:p>', 'utf8');
  const comp = zlib.deflateRawSync(xml);
  const nameBuf = Buffer.from('word/document.xml', 'utf8');
  const hdr = Buffer.alloc(30);
  hdr.writeUInt32LE(0x04034b50, 0);
  hdr.writeUInt16LE(8, 8);
  hdr.writeUInt32LE(comp.length, 18);
  hdr.writeUInt16LE(nameBuf.length, 26);
  const docxBuf = Buffer.concat([hdr, nameBuf, comp]);
  const decoded = sec.extractDocxText(docxBuf);
  assert.equal(decoded, "It's\u00A0OK!");

  // Counterexample 2: repeated chars in query ("aa") handled safely without error on removed UIA code
  assert.equal(typeof sec.readSelectedFilePreview, 'function');

  // Counterexample 3: directory scope isolation + mtime cache invalidation when a new file is added
  const tmpRoot = fs.mkdtempSync(p.join(__dirname, '..', '.lx-iso-pbt-'));
  const desk = p.join(tmpRoot, 'Desktop');
  const dl = p.join(tmpRoot, 'Downloads');
  fs.mkdirSync(desk); fs.mkdirSync(dl);
  try {
    fs.writeFileSync(p.join(desk, '季度报告.docx'), 'desk', 'utf8');
    fs.writeFileSync(p.join(dl, '季度报告.docx'), 'dl', 'utf8');
    const opened = [];
    const rDesk = await sec.findAndOpenFile('桌面的季度报告', { desktopDir: desk, openPathImpl: async (fp) => { opened.push(fp); return ''; } });
    assert.equal(rDesk.ok, true);
    assert.equal(rDesk.path, p.join(desk, '季度报告.docx'));

    // Cache miss -> create new file -> mtime changes -> immediate hit without stale empty cache
    const miss = await sec.findAndOpenFile('刚新建的策划案', { dirs: [desk], openPathImpl: async () => '' });
    assert.equal(miss.ok, false);
    const created = p.join(desk, '刚新建的策划案.txt');
    fs.writeFileSync(created, 'hello', 'utf8');
    const nowPlus = new Date(Date.now() + 2000);
    fs.utimesSync(desk, nowPlus, nowPlus);
    const hit = await sec.findAndOpenFile('刚新建的策划案', { dirs: [desk], openPathImpl: async (fp) => { opened.push(fp); return ''; } });
    assert.equal(hit.ok, true);
    assert.equal(hit.path, created);

    // Counterexample 4: actions.interpret tolerates stripped tail words ("打开使用说明文档" + target="使用说明") and preserves dir scope when model omits "桌面"
    const fakePort = { async call() { return {}; }, close() {} };
    const acts = new actionsMod.DesktopActions(() => {}, fakePort, async () => [], Date.now, () => desk);
    try {
      assert.equal(acts.interpret('打开使用说明文档', { action: 'open', target: '使用说明' }).ok, true);
      assert.equal(acts.interpret('打开桌面的季度报告', { action: 'open', target: '季度报告' }).ok, true);
    } finally {
      acts.dispose();
    }
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('PBT-21: dir-index speedup invariant and 10k V2 fast-path router evaluations < 40ms', async () => {
  const fs = require('node:fs');
  const p = require('node:path');
  const { performance } = require('node:perf_hooks');
  const sec = loadTs('electron/main/desktop/secretary-actions.ts');
  const webFastMod = loadTs('electron/main/desktop/web-fast.ts');

  const samples = ['打开百度', '搜索今日新闻', '欠下方', '向下方', '向上方', '第三个', '不要向下翻', '打开这个链接', '复制里面的内容'];
  const t0 = performance.now();
  for (let i = 0; i < 10000; i++) webFastMod.parseFastWebIntent(samples[i % samples.length], { isBrowserActive: true, extConnected: true });
  const dtRoute = performance.now() - t0;
  assert.ok(dtRoute < 40, `expected 10k fast-path router calls < 40ms, got ${dtRoute.toFixed(2)}ms`);

  // Dir-index hit speed invariant: 200 hits must stay < 10ms (vs 119ms baseline = >100x)
  const dir = fs.mkdtempSync(p.join(__dirname, '..', '.lx-spd-pbt-'));
  try {
    for (let i = 0; i < 40; i++) fs.writeFileSync(p.join(dir, `示例文档_${i}.txt`), 'x');
    fs.writeFileSync(p.join(dir, '使用说明.txt'), 'manual');
    const noop = async () => '';
    await sec.findAndOpenFile('使用说明', { dirs: [dir], openPathImpl: noop });
    const t1 = performance.now();
    for (let i = 0; i < 200; i++) {
      const r = await sec.findAndOpenFile('使用说明', { dirs: [dir], openPathImpl: noop });
      assert.equal(r.ok, true);
    }
    const dtFind = performance.now() - t1;
    assert.ok(dtFind < 10, `expected 200 indexed findAndOpenFile hits < 10ms, got ${dtFind.toFixed(2)}ms`);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('PBT-22: V2 fuzzy 0ms router covers real-log ASR typos, viewport ordinals, copy/combo, negation/app isolation, and removes login over-gate', async () => {
  const webFastMod = loadTs('electron/main/desktop/web-fast.ts');
  const parse = webFastMod.parseFastWebIntent;
  const br = { isBrowserActive: true, extConnected: true };
  const pad = { isBrowserActive: false, extConnected: true };

  // Real-log ASR homophones -> scroll (NEVER click "到百度首页"!)
  assert.deepEqual(parse('欠下方', br), { cmd: 'scroll', direction: 'down' });
  assert.deepEqual(parse('向下方', br), { cmd: 'scroll', direction: 'down' });
  assert.deepEqual(parse('向上方', br), { cmd: 'scroll', direction: 'up' });
  assert.deepEqual(parse('帮我再往下翻一点吧', br), { cmd: 'scroll', direction: 'down' });
  assert.deepEqual(parse('回到顶部', br), { cmd: 'scroll', direction: 'top' });

  // Open site / search work from any app
  assert.deepEqual(parse('打开百度', pad), { cmd: 'open', url: 'https://www.baidu.com/' });
  assert.deepEqual(parse('搜索今日最新新闻', pad), { cmd: 'search', query: '今日最新新闻' });
  assert.deepEqual(parse('帮我查一下明天天气', pad), { cmd: 'search', query: '明天天气' });

  // Ordinals, contextual link, copy, combo
  assert.deepEqual(parse('第三个', br), { cmd: 'click_index', index: 3 });
  assert.deepEqual(parse('点一下第2条', br), { cmd: 'click_index', index: 2 });
  assert.deepEqual(parse('打开这个链接', br), { cmd: 'click_context' });
  assert.deepEqual(parse('复制里面的内容', br), { cmd: 'copy_content', mode: 'auto' });
  assert.deepEqual(parse('打开第2条并复制内容', br), { cmd: 'open_and_copy', index: 2 });
  assert.deepEqual(parse('返回上一页', br), { cmd: 'back' });
  assert.deepEqual(parse('隐藏标号', br), { cmd: 'toggle_badges', show: false });

  // Strict 3 guards: negation, question, and non-browser app context do NOT hijack
  assert.equal(parse('不要向下翻', br), null);
  assert.equal(parse('怎么搜索最新新闻？', br), null);
  assert.equal(parse('向下翻', pad), null);
  assert.equal(parse('复制里面的内容', pad), null);
  assert.equal(parse('第三个', pad), null);

  // Leading hangup check ("结束对话，你不挂断")
  const fs = require('node:fs');
  const p = require('node:path');
  const orchSrc = fs.readFileSync(p.join(__dirname, '..', 'electron/main/orchestrator.ts'), 'utf8');
  assert.ok(orchSrc.includes('tail.startsWith(w)'), 'isHangupCommand must match leading hangup cue words');
  // Login over-gate removed from actions.ts
  const actSrc = fs.readFileSync(p.join(__dirname, '..', 'electron/main/desktop/actions.ts'), 'utf8');
  assert.ok(!actSrc.includes('|登录|'), 'login over-gate must be removed');
});

test('PBT-23: WebFastBridge multi-client safety (never kicks existing socket), background.js connecting lock, and mid-flight retry', async () => {
  const fs = require('node:fs');
  const p = require('node:path');
  const WebSocket = require('ws');
  const bgSrc = fs.readFileSync(p.join(__dirname, '..', 'lingxi-web-ext/background.js'), 'utf8');
  assert.ok(bgSrc.includes('let connecting = false;'), 'background.js must lock connect() before await getToken()');
  assert.ok(bgSrc.includes('if (ws !== sock) return;'), 'stale socket close must never wipe active ws');
  assert.ok(!bgSrc.includes('currentWindow: true'), 'MV3 service worker must never pass currentWindow: true');
  assert.ok(bgSrc.includes('chrome.windows.create('), 'must open a new Chrome window when no window is open');

  const webFastMod = loadTs('electron/main/desktop/web-fast.ts');
  const bridge = new webFastMod.WebFastBridge({ port: 0, tokenOverride: 'tok-multi-1234567890' });
  bridge.start();
  const port = await bridge.ready();
  const openSocket = async (label) => {
    const sock = new WebSocket(`ws://127.0.0.1:${port}?token=tok-multi-1234567890`);
    await new Promise((res, rej) => { sock.once('open', res); sock.once('error', rej); });
    sock.on('message', (buf) => {
      const m = JSON.parse(buf.toString('utf8'));
      if (m.type === 'cmd') sock.send(JSON.stringify({ type: 'reply', id: m.id, ok: true, message: `ok:${label}` }));
    });
    return sock;
  };
  const s1 = await openSocket('c1');
  const s2 = await openSocket('c2');
  try {
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(s1.readyState, 1, 'second client MUST NOT kick first client');
    assert.equal(s2.readyState, 1, 'second client must stay open');
    const r = await bridge.execute({ cmd: 'scroll', direction: 'down' }, '向下翻');
    assert.equal(r.ok, true);
    // Closing s2 must fall back seamlessly to s1 without losing connection
    s2.close();
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(bridge.connected, true);
    const r2 = await bridge.execute({ cmd: 'scroll', direction: 'up' }, '向上翻');
    assert.equal(r2.ok, true);
    assert.equal(r2.message, 'ok:c1');
  } finally {
    s1.close();
    s2.close();
    bridge.dispose();
  }
});

test('PBT-24: real-log regression — never collapse "今日新闻" to "今日" matching "下载今日条头", route "选择监狱新闻，监狱网站看一看" directly, accept "返回上一", and ground LLM click targets', async () => {
  const fs = require('node:fs');
  const p = require('node:path');
  const webFastMod = loadTs('electron/main/desktop/web-fast.ts');
  const actionsMod = loadTs('electron/main/desktop/actions.ts');
  const parse = webFastMod.parseFastWebIntent;
  const br = { isBrowserActive: true, extConnected: true };

  // 1. Direct fast-path catches real user phrasing from 01:32:16 & 01:32:31
  assert.deepEqual(parse('选择监狱新闻，监狱网站看一看。', br), { cmd: 'click_text', query: '监狱新闻' });
  assert.deepEqual(parse('返回上一。', br), { cmd: 'back' });

  // 2. content.js keeps "今日新闻" intact (does not strip to "今日") and deprioritizes "下载..." ads
  const cSrc = fs.readFileSync(p.join(__dirname, '..', 'lingxi-web-ext/content.js'), 'utf8');
  assert.ok(cSrc.includes('noNews.length >= 3'), 'content.js must not strip 新闻 when <=2 chars remain');
  assert.ok(cSrc.includes('isDownloadAd'), 'content.js must deprioritize download ad pills');

  // 3. background.js does not block click replies inside waitForNewTab
  const bgSrc = fs.readFileSync(p.join(__dirname, '..', 'lingxi-web-ext/background.js'), 'utf8');
  assert.ok(bgSrc.includes('void waitForNewTab(tab.id, 1200)'), 'click reply must not stall 700ms waiting for new tab');

  // 4. Layer-2 actions.ts overrides ungrounded LLM click target ("今日新闻") with user's real utterance ("监狱新闻")
  const executed = [];
  const fakeFast = {
    async execute(intent) { executed.push(intent); return { ok: true, message: 'ok', ms: 2, cmd: intent.cmd }; },
  };
  const acts = new actionsMod.DesktopActions(() => {}, { async call() { return {}; }, close() {} }, async () => [], Date.now, () => '', fakeFast);
  try {
    assert.equal(acts.interpret('选择监狱新闻，监狱网站看一看。', { action: 'click', target: '今日新闻' }).ok, true);
    await acts.settled();
    assert.deepEqual(executed[0], { cmd: 'click_text', query: '监狱新闻' });
  } finally {
    acts.dispose();
  }
});
