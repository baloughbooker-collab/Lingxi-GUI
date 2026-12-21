/**
 * CO-030 隔离验证套件：
 * - P0：95/96/97 字、360 字预算、Unicode/路径/数字边界、28/35 项目录摘要、长路径与长 OCR、
 *       真实 Windows 中文 SAPI 内存合成（不经扬声器）、ReportPlayer 分段与可中断生命周期；
 * - P1：非敏感 uia_unsupported 受控剪贴板回退的入口门禁、零发键负例、33 格式全量快照还原、
 *       不可还原/忙锁/半途失败、归属/序号/用户中途复制/失焦/取消/迟到写入、Orchestrator 端到端出站与本机隔离。
 *
 * 严格约束：不触碰用户交互桌面剪贴板、真实应用、按键、麦克风、扬声器或云端服务。
 */
import assert from 'node:assert/strict';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import esbuild from 'esbuild';

const require = createRequire(import.meta.url);
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function loadTs(relPath) {
  const res = esbuild.buildSync({
    entryPoints: [path.join(root, relPath)],
    bundle: true,
    platform: 'node',
    format: 'cjs',
    write: false,
    external: ['electron', 'koffi'],
  });
  const mod = { exports: {} };
  new Function('require', 'module', 'exports', res.outputFiles[0].text)(require, mod, mod.exports);
  return mod.exports;
}

const receiptMod = loadTs('electron/main/voice/local-receipt.ts');
const playerMod = loadTs('electron/main/voice/report-player.ts');
const folderMod = loadTs('electron/main/desktop/folder-reader.ts');
const ocrMod = loadTs('electron/main/desktop/window-ocr-types.ts');
const selTypesMod = loadTs('electron/main/desktop/selection-types.ts');
const grabberMod = loadTs('electron/main/desktop/selection-grabber.ts');
const fallbackMod = loadTs('electron/main/desktop/clipboard-fallback.ts');
const orchMod = loadTs('electron/main/orchestrator.ts');

const {
  prepareLocalSpeechSegments,
  splitSegmentInHalf,
  getSynthTimeoutMs,
  readReceipt,
  MAX_LOCAL_SPEECH_CHARS,
  MAX_LOCAL_SEGMENT_CHARS,
  MAX_LOCAL_SEGMENT_PCM_BYTES,
} = receiptMod;
const { ReportPlayer } = playerMod;
const { buildLocalFolderChildrenSpeech } = folderMod;
const { buildLocalWindowSpeech, MAX_OCR_SPEECH_CHARS } = ocrMod;
const { buildLocalSelectionPathSpeech } = selTypesMod;
const { createSelectionGrabber } = grabberMod;
const {
  evaluateClipboardFallbackEligibility,
  runControlledClipboardFallback,
  sanitizeFallbackSelectionText,
  createWin32ClipboardFallbackBackend,
} = fallbackMod;
const { LingxiOrchestrator } = orchMod;

const noop = () => {};
const fakeDetector = { detect: () => '', reset: noop };

// ============================================================================
// Part A: P0 分段、目录摘要、长路径、长 OCR 与生命周期测试
// ============================================================================
async function runP0Tests() {
  // A1. 95 / 96 / 97 字与 360 字预算（绝不替换为“详情请看文字”）
  const s95 = '甲'.repeat(95);
  const s96 = '乙'.repeat(96);
  const s97 = '丙'.repeat(48) + '。' + '丁'.repeat(48);
  assert.equal(Array.from(s97).length, 97);

  const seg95 = prepareLocalSpeechSegments(s95);
  const seg96 = prepareLocalSpeechSegments(s96);
  const seg97 = prepareLocalSpeechSegments(s97);
  assert.equal(seg95.length, 1);
  assert.equal(seg95[0], s95);
  assert.equal(seg96.length, 1);
  assert.equal(seg96[0], s96);
  assert.ok(seg97.length >= 2, '97 chars should split cleanly into >=2 segments');
  assert.equal(seg97.join(''), s97, '97 chars must preserve full content without placeholder');
  assert.equal(seg97.join('').includes('详情请看文字'), false);

  // 超 360 字长正文：保留有用开头、明确省略、不破 surrogate pair、不把数字/路径/文件名截成错值
  const longWithAtomic =
    '系统自检报告：' +
    '状态正常。'.repeat(65) +
    '关键编号 98765432109876543210 与路径 C:\\Work\\Alpha_2026\\summary_report_final.xlsx 以及表情 😀🎉 后续补充说明。';
  const segLong = prepareLocalSpeechSegments(longWithAtomic);
  const joinedLong = segLong.join('');
  assert.ok(Array.from(joinedLong).length <= MAX_LOCAL_SPEECH_CHARS);
  assert.ok(joinedLong.includes('其余内容已省略'));
  assert.equal(joinedLong.includes('详情请看文字'), false);
  // 确认没有半个代理对
  assert.equal(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/.test(joinedLong), false);
  // 路径/数字截断保护：如果刚好卡在长数字中间，不应截出残缺前缀
  const numEdge = '前'.repeat(346) + ' 12345678901234567890 结束';
  const numSegs = prepareLocalSpeechSegments(numEdge);
  const numJoined = numSegs.join('');
  assert.equal(numJoined.includes('12345'), false, 'partial truncated number must be dropped rather than mangled');
  assert.ok(numJoined.includes('其余内容已省略'));

  // A2. 目录口播压缩（短清单 / 28 项完整 / 35 项截断 / 超长文件名 / 空 / 全过滤 / 中止）
  const shortDirSpeech = buildLocalFolderChildrenSpeech({
    status: 'ok',
    entries: [
      { name: '说明.txt', kind: 'file' },
      { name: '报表.xlsx', kind: 'file' },
      { name: '归档', kind: 'folder' },
    ],
    truncated: false,
    filteredCount: 0,
  });
  assert.ok(shortDirSpeech.includes('顶层有 3 项') && shortDirSpeech.includes('说明.txt') && shortDirSpeech.includes('归档'));

  const entries28 = Array.from({ length: 28 }, (_, i) => ({ name: `项目文档_${String(i + 1).padStart(2, '0')}.txt`, kind: 'file' }));
  const speech28 = buildLocalFolderChildrenSpeech({ status: 'ok', entries: entries28, truncated: false, filteredCount: 2 });
  assert.ok(speech28.includes('已确认有 28 项可读条目'), `expected 28 count: ${speech28}`);
  assert.ok(speech28.includes('前 6 项') && speech28.includes('其余 22 项已省略'), `expected 6 spoken + 22 omitted: ${speech28}`);
  assert.ok(speech28.includes('未能安全确认，已跳过'));
  assert.equal(speech28.includes('详情请看文字'), false);

  const entries30 = Array.from({ length: 30 }, (_, i) => ({ name: `归档_${i + 1}`, kind: 'folder' }));
  const speechTrunc = buildLocalFolderChildrenSpeech({ status: 'ok', entries: entries30, truncated: true, filteredCount: 0 });
  assert.ok(speechTrunc.includes('只检查了前 30 项') && speechTrunc.includes('其余未展开'));
  assert.equal(speechTrunc.includes('共有 30'), false);
  assert.equal(speechTrunc.includes('已确认有 30 项可读条目'), false);

  const longNames = Array.from({ length: 6 }, (_, i) => ({ name: `超长归档文件名称样本编号零零${i + 1}详细记录表.xlsx`, kind: 'file' }));
  const speechLongNames = buildLocalFolderChildrenSpeech({ status: 'ok', entries: longNames, truncated: false, filteredCount: 0 });
  assert.ok(speechLongNames.includes('已省略'), `long filenames should reduce spoken item count: ${speechLongNames}`);

  assert.ok(buildLocalFolderChildrenSpeech({ status: 'empty', entries: [], truncated: false, filteredCount: 0 }).includes('空的'));
  assert.ok(buildLocalFolderChildrenSpeech({ status: 'all_filtered', entries: [], truncated: false, filteredCount: 3 }).includes('没有可安全确认'));
  assert.equal(buildLocalFolderChildrenSpeech({ status: 'aborted', entries: [], truncated: false, filteredCount: 0 }), '');

  // A3. 长路径 & 长 OCR 预算
  const longPathSpeech = buildLocalSelectionPathSpeech({
    type: 'files',
    reason: 'ok',
    paths: ['D:\\Workspace\\Synthetic_Project_2026\\Quarterly_Reports\\Division_North\\Final_Package\\report_001.xlsx'],
    skippedSensitive: 0,
    windowTitle: 'Test',
    processName: 'explorer.exe',
    latencyMs: 5,
  });
  assert.ok(longPathSpeech && longPathSpeech.length > 96);
  const pathSegs = prepareLocalSpeechSegments(longPathSpeech);
  assert.ok(pathSegs.length >= 2 && pathSegs.join('').includes('report_001.xlsx'));

  const longOcr = buildLocalWindowSpeech(
    {
      type: 'window_text',
      reason: 'ok',
      content: '测试窗口正文内容：' + '合成报表第十二行数据核对正常。'.repeat(25),
      truncated: false,
      maskedDraftCount: 0,
      width: 800,
      height: 600,
      processName: 'demo.exe',
      latencyMs: 40,
    },
    'window',
  );
  assert.ok(longOcr.length > 96 && longOcr.length <= MAX_OCR_SPEECH_CHARS);
  assert.ok(longOcr.includes('其余省略'));

  // A4. 动态超时预算检查（<=40: 8s, <=80: 12s, >80: 15s）
  assert.equal(getSynthTimeoutMs('短句测试'), 8000);
  assert.equal(getSynthTimeoutMs('中'.repeat(60)), 12000);
  assert.equal(getSynthTimeoutMs('长'.repeat(90)), 15000);

  // A5. ReportPlayer 多段播放、超 40s 自动再拆段、中途叫停、晚到回执失效
  const rendered = [];
  const synthCalls = [];
  const player = new ReportPlayer({
    detector: fakeDetector,
    short: fakeDetector,
    changed: noop,
    clear: noop,
    maxSegmentPcmBytes: 48000 * 4, // 测试缩小单段上限为 4s 触发实际 PCM 超长自动再拆段
    synth: async (seg) => {
      synthCalls.push(seg);
      // 模拟字数 > 35 时产出 5s PCM（超过 4s 上限），验证按实际 PCM 自动二分再合成
      const sec = Array.from(seg).length > 35 ? 5 : 1;
      return Buffer.alloc(48000 * sec);
    },
    render: (id, chunks) => {
      rendered.push({ id, chunkCount: chunks.length });
      queueMicrotask(() => player.acknowledge(id, 'played'));
    },
  });
  const outcomeMulti = await player.play(s97);
  assert.equal(outcomeMulti, 'played');
  assert.ok(rendered.length >= 3, `expected PCM-triggered split into >=3 segments, got ${rendered.length}`);
  assert.equal(new Set(rendered.map((r) => r.id)).size, rendered.length, 'each segment must have a distinct render/ack id');
  assert.equal(new Set(player.events.map((e) => e.id)).size, 1, 'outer utterance events must share ONE utterance id');

  // A5b. CO-030 r3 反例 repeat-first-ack：第二段未播完时重放第一段完成回执，不得提前结束整轮
  {
    const repIds = [];
    let repSettled = null;
    const repPlayer = new ReportPlayer({
      detector: fakeDetector,
      short: fakeDetector,
      changed: noop,
      clear: noop,
      synth: async () => Buffer.alloc(48000),
      render: (id) => repIds.push(id),
    });
    const pRep = repPlayer.play('光'.repeat(97)).then((r) => (repSettled = r));
    await new Promise((r) => setImmediate(r));
    assert.equal(repIds.length, 1);
    repPlayer.acknowledge(repIds[0], 'played');
    await new Promise((r) => setImmediate(r));
    assert.equal(repIds.length, 2);
    assert.notEqual(repIds[0], repIds[1], 'segment 2 must get a fresh renderId');
    assert.equal(repSettled, null);
    // 重放第一段的 played 回执
    repPlayer.acknowledge(repIds[0], 'played');
    await new Promise((r) => setImmediate(r));
    assert.equal(repSettled, null, 'replayed first-segment ack must NOT settle the utterance');
    assert.equal(repPlayer.active, true, 'player must stay active until final segment ack');
    repPlayer.acknowledge(repIds[1], 'played');
    assert.equal(await pRep, 'played');
    assert.equal(repPlayer.active, false);
  }

  // A6. 合成耗时超过旧 8.5s（用可控延迟 + synthTimeoutMs 验证不再被 8.5s 误杀）
  let slowOutcome;
  {
    const slowPlayer = new ReportPlayer({
      detector: fakeDetector,
      short: fakeDetector,
      changed: noop,
      clear: noop,
      synthTimeoutMs: 600,
      synth: async () => {
        await new Promise((r) => setTimeout(r, 120));
        return Buffer.alloc(48000);
      },
      render: (id) => queueMicrotask(() => slowPlayer.acknowledge(id, 'played')),
    });
    slowOutcome = await slowPlayer.play('合成延迟测试');
    assert.equal(slowOutcome, 'played');
  }

  // A7. 片段之间叫停（第 1 段播完、第 2 段正在合成时 stop）+ 晚到完成/迟到回执失效 + 下一轮正常
  {
    let releaseSeg2;
    let seg2Aborted = false;
    const stopNotifies = [];
    const renderIds = [];
    const segPlayer = new ReportPlayer({
      detector: fakeDetector,
      short: fakeDetector,
      changed: noop,
      clear: noop,
      onStop: (id, st) => stopNotifies.push({ id, st }),
      synth: (seg, signal) =>
        new Promise((resolve, reject) => {
          if (renderIds.length === 0) {
            resolve(Buffer.alloc(48000));
            return;
          }
          signal?.addEventListener('abort', () => {
            seg2Aborted = true;
            reject(Error('aborted'));
          });
          releaseSeg2 = () => resolve(Buffer.alloc(48000));
        }),
      render: (id) => {
        renderIds.push(id);
      },
    });
    const p1 = segPlayer.play(s97);
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(renderIds.length, 1);
    // 第 1 段播完，触发第 2 段合成
    segPlayer.acknowledge(renderIds[0], 'played');
    await new Promise((r) => setTimeout(r, 20));
    // 在第 2 段合成中叫停
    const stopSt = segPlayer.stop({ notify: true });
    assert.equal(stopSt, 'requested');
    assert.equal(seg2Aborted, true, 'segment 2 synthesis must be aborted via AbortSignal');
    // 模拟第 2 段晚到完成与迟到回执
    releaseSeg2?.();
    segPlayer.acknowledge(renderIds[0], 'played');
    assert.equal(await p1, 'stopped');
    assert.equal(renderIds.length, 1, 'segment 2 must never be rendered after stop');
    assert.equal(stopNotifies.length, 1);
    assert.equal(stopNotifies[0].st, 'stopped');

    // 下一轮应可正常播报
    const nextPlayer = new ReportPlayer({
      detector: fakeDetector,
      short: fakeDetector,
      changed: noop,
      clear: noop,
      synth: async () => Buffer.alloc(48000),
      render: (id) => queueMicrotask(() => nextPlayer.acknowledge(id, 'played')),
    });
    assert.equal(await nextPlayer.play('下一轮正常播报'), 'played');
  }

  // A8. 合成失败反馈 unavailable
  {
    const failPlayer = new ReportPlayer({
      detector: fakeDetector,
      short: fakeDetector,
      changed: noop,
      clear: noop,
      synth: async () => {
        throw Error('中文语音不可用');
      },
      render: noop,
    });
    assert.equal(await failPlayer.play('失败用例'), 'unavailable');
  }

  // A9. 真实 Windows 中文 SAPI 内存合成对照（不经扬声器）
  const sapiReport = [];
  if (process.platform === 'win32') {
    const samples = [
      { id: 'sapi_97', text: '测试九十七字：' + '合成中文数字二零二六编号一二三四。'.repeat(5) + '结尾完成。' },
      { id: 'sapi_folder28', text: speech28 },
      { id: 'sapi_multi320', text: '合成长文测试开始。' + '这是一段用于验证分段本机合成与顺序播放的合成文本内容。'.repeat(12) },
    ];
    for (const sp of samples) {
      const segs = prepareLocalSpeechSegments(sp.text);
      const renderedSegs = [];
      const t0 = performance.now();
      const realPlayer = new ReportPlayer({
        detector: fakeDetector,
        short: fakeDetector,
        changed: noop,
        clear: noop,
        synth: (seg, signal) => readReceipt(seg, signal),
        render: (id, chunks) => {
          const pcmBytes = chunks.reduce((acc, b64) => acc + Buffer.from(b64, 'base64').length, 0);
          assert.ok(pcmBytes <= MAX_LOCAL_SEGMENT_PCM_BYTES, `segment exceeded 40s PCM cap: ${pcmBytes}`);
          renderedSegs.push({ id, pcmBytes, sec: Number((pcmBytes / 48000).toFixed(2)) });
          queueMicrotask(() => realPlayer.acknowledge(id, 'played'));
        },
      });
      const out = await realPlayer.play(sp.text);
      const ms = Math.round(performance.now() - t0);
      assert.equal(out, 'played', `real SAPI failed on ${sp.id}`);
      assert.ok(renderedSegs.length >= (sp.id === 'sapi_multi320' ? 2 : 1));
      assert.equal(new Set(renderedSegs.map((r) => r.id)).size, renderedSegs.length, 'each real segment must carry unique renderId');
      assert.equal(new Set(realPlayer.events.map((e) => e.id)).size, 1, 'outer utterance events must share one id');
      const totalSec = Number(renderedSegs.reduce((a, b) => a + b.sec, 0).toFixed(2));
      sapiReport.push({ id: sp.id, inputLen: Array.from(sp.text).length, segments: renderedSegs.length, totalSec, ms });
    }
  }
  console.log('P0 PASS', JSON.stringify(sapiReport));
}

// ============================================================================
// Part B: P1 受控剪贴板回退（门禁、33 格式还原、归属、异常与 Orchestrator 集成）
// ============================================================================
function createMockClipboardBackend(initial = {}) {
  let seq = initial.seq ?? 10;
  let clipboardEmpty = initial.empty ?? false;
  let items = (initial.items ?? [{ format: 13, kind: 'hglobal', bytes: Buffer.from('OLD_CLIP\u0000', 'utf16le') }]).map(
    (it) => ({ ...it, bytes: Buffer.from(it.bytes) }),
  );
  let ownerPid = initial.ownerPid ?? 1000;
  let fg = initial.fg ?? { hwnd: 5001, pid: 2000 };
  let heldModifiers = initial.heldModifiers ?? false;
  let policy = initial.policy ?? { historyEnabled: false, roamingEnabled: false };
  let sendCount = 0;
  let restoreCalls = 0;
  let readCalls = 0;
  const onSendCtrlC = initial.onSendCtrlC;
  const snapshotOverride = initial.snapshotOverride;
  const restoreOverride = initial.restoreOverride;

  return {
    get sendCount() { return sendCount; },
    get restoreCalls() { return restoreCalls; },
    get readCalls() { return readCalls; },
    get seq() { return seq; },
    get items() { return items; },
    get clipboardEmpty() { return clipboardEmpty; },
    setFg(next) { fg = next; },
    setClipboard(nextItems, nextOwnerPid, nextEmpty = false) {
      seq += 1;
      items = nextItems.map((it) => ({ ...it, bytes: Buffer.from(it.bytes) }));
      ownerPid = nextOwnerPid;
      clipboardEmpty = nextEmpty;
    },
    backend: {
      checkPolicy: async () => policy,
      hasHeldModifiers: () => heldModifiers,
      getForeground: () => fg,
      getClipboardSequence: () => seq,
      getClipboardOwnerPid: () => ({ ownerHwnd: ownerPid ? 9000 + ownerPid : 0, ownerPid }),
      snapshotClipboard: (maxFormats, maxTotalBytes) => {
        if (snapshotOverride) return snapshotOverride(maxFormats, maxTotalBytes);
        if (seq === 0) return { ok: false, empty: false, seq: 0, items: [], reason: 'seq_zero' };
        if (clipboardEmpty) return { ok: true, empty: true, seq, items: [] };
        if (items.length > maxFormats) return { ok: false, empty: false, seq, items: [], reason: 'format_count_limit' };
        let total = 0;
        for (const it of items) {
          if (it.unrestorable) return { ok: false, empty: false, seq, items: [], reason: 'unrestorable' };
          total += it.bytes.length;
          if (total > maxTotalBytes) return { ok: false, empty: false, seq, items: [], reason: 'size_limit' };
        }
        return { ok: true, empty: false, seq, items: items.map((it) => ({ ...it, bytes: Buffer.from(it.bytes) })) };
      },
      sendCtrlC: () => {
        sendCount += 1;
        if (onSendCtrlC) {
          return onSendCtrlC({
            writeText: (text, pid = fg?.pid ?? 2000) => {
              seq += 1;
              ownerPid = pid;
              clipboardEmpty = false;
              items = [{ format: 13, kind: 'hglobal', bytes: Buffer.from(text + '\u0000', 'utf16le') }];
            },
            writeFiles: (pid = fg?.pid ?? 2000) => {
              seq += 1;
              ownerPid = pid;
              clipboardEmpty = false;
              items = [{ format: 15, kind: 'hglobal', bytes: Buffer.from('FILE_DROP') }];
            },
            changeFg: (next) => { fg = next; },
            bumpSeq: (pid) => {
              seq += 1;
              ownerPid = pid;
              clipboardEmpty = false;
              items = [{ format: 13, kind: 'hglobal', bytes: Buffer.from('USER_NEW_COPY\u0000', 'utf16le') }];
            },
          });
        }
        return true;
      },
      readNewClipboardText: (expectedSeq) => {
        readCalls += 1;
        if (seq !== expectedSeq) return { ok: false, seq, hasFiles: false, hasText: false, text: '', reason: 'seq_changed' };
        const hasFiles = items.some((it) => it.format === 15);
        const textItem = items.find((it) => it.format === 13);
        if (hasFiles || !textItem) return { ok: true, seq, hasFiles, hasText: false, text: '' };
        const raw = textItem.bytes.toString('utf16le');
        const nul = raw.indexOf('\u0000');
        return { ok: true, seq, hasFiles: false, hasText: true, text: nul >= 0 ? raw.slice(0, nul) : raw };
      },
      restoreClipboard: (expectedSeq, snapshot) => {
        restoreCalls += 1;
        if (restoreOverride) return restoreOverride(expectedSeq, snapshot);
        if (seq !== expectedSeq) {
          return { ok: true, skippedUserChanged: true, restoredCount: 0, expectedCount: snapshot.items.length, verified: true };
        }
        seq += 1;
        clipboardEmpty = snapshot.empty;
        items = snapshot.items.map((it) => ({ ...it, bytes: Buffer.from(it.bytes) }));
        ownerPid = process.pid;
        return { ok: true, restoredCount: items.length, expectedCount: snapshot.items.length, verified: true };
      },
    },
  };
}

const chatProbe = {
  reason: 'uia_unsupported',
  uiaVerifiedUnsupported: true,
  hwnd: 5001,
  pid: 2000,
  windowClass: 'Chrome_WidgetWin_1',
  windowTitle: '合成群聊窗口',
  processName: 'QQ.exe',
  isPassword: false,
  controlType: 'ControlType.Document',
  controlName: '聊天记录正文',
  editable: false,
};

const sheetProbe = {
  reason: 'uia_unsupported',
  uiaVerifiedUnsupported: true,
  hwnd: 5002,
  pid: 2001,
  windowClass: 'Chrome_WidgetWin_1',
  windowTitle: '在线表格 - 季度预算',
  processName: 'msedge.exe',
  isPassword: false,
  controlType: 'ControlType.DataGrid',
  controlName: '工作表区域',
  editable: true,
};

async function runP1Tests() {
  // B1. 负例门禁：零发键验证
  const denyProbes = [
    { name: 'no_selection', p: { ...chatProbe, reason: 'no_selection', uiaVerifiedUnsupported: false } },
    { name: 'no_focus', p: { ...chatProbe, reason: 'no_focus', uiaVerifiedUnsupported: false } },
    { name: 'cross_process', p: { ...chatProbe, reason: 'cross_process', uiaVerifiedUnsupported: false } },
    { name: 'uia_error', p: { ...chatProbe, reason: 'uia_error', uiaVerifiedUnsupported: false } },
    { name: 'password_field', p: { ...chatProbe, isPassword: true } },
    { name: 'password_manager', p: { ...chatProbe, processName: '1Password.exe', windowTitle: '1Password' } },
    { name: 'login_title', p: { ...sheetProbe, windowTitle: '用户登录 - 认证页面' } },
    { name: 'terminal_proc', p: { ...chatProbe, processName: 'WindowsTerminal.exe' } },
    { name: 'ide_embedded_terminal', p: { ...sheetProbe, processName: 'Code.exe', controlName: '集成终端 xterm' } },
    { name: 'explorer_shell', p: { ...chatProbe, processName: 'explorer.exe', windowClass: 'CabinetWClass' } },
    { name: 'self_window', p: { ...chatProbe, pid: process.pid, windowTitle: 'Lingxi AGI（灵犀）' } },
    { name: 'unknown_window', p: { ...chatProbe, processName: '', pid: 0 } },
    { name: 'chat_editable_draft', p: { ...chatProbe, editable: true } },
    { name: 'toolbar_chrome', p: { ...sheetProbe, controlType: 'ControlType.ToolBar' } },
  ];
  for (const tc of denyProbes) {
    const mock = createMockClipboardBackend();
    const res = await runControlledClipboardFallback(tc.p, { backend: mock.backend, sleep: async () => {} });
    assert.equal(res.type, 'none', `${tc.name} must return none`);
    assert.equal(mock.sendCount, 0, `${tc.name} must send ZERO keystrokes`);
  }

  // B2. 新增放行验收：跨设备同步关闭时，本机历史为开/关/未知/访问抛错 4 种均放行且零读取 historyEnabled；
  //     跨设备自动同步开启或未知则拦截（clipboard_roaming_enabled）且零发键；修饰键按下零发键。
  for (const histCase of ['off', 'on', 'unknown', 'throws']) {
    let historyReadCount = 0;
    const polObj = { roamingEnabled: false };
    Object.defineProperty(polObj, 'historyEnabled', {
      enumerable: true,
      get() {
        historyReadCount += 1;
        if (histCase === 'throws') throw Error('IsHistoryEnabled unavailable');
        if (histCase === 'on') return true;
        if (histCase === 'off') return false;
        return null;
      },
    });
    const origItems = [{ format: 13, kind: 'hglobal', bytes: Buffer.from('ORIG_HIST_TEST\u0000', 'utf16le') }];
    const mock = createMockClipboardBackend({
      policy: polObj,
      items: origItems,
      fg: { hwnd: sheetProbe.hwnd, pid: sheetProbe.pid },
      onSendCtrlC: (ctl) => {
        ctl.writeText(`HIST_${histCase}_OK`, sheetProbe.pid);
        return true;
      },
    });
    const res = await runControlledClipboardFallback(sheetProbe, { backend: mock.backend, sleep: async () => {} });
    assert.equal(res.type, 'text', `local history=${histCase} must be allowed`);
    assert.equal(res.content, `HIST_${histCase}_OK`);
    assert.equal(historyReadCount, 0, `local history=${histCase} must NEVER access historyEnabled`);
    assert.equal(mock.sendCount, 1);
    assert.equal(mock.restoreCalls, 1);
    assert.ok(mock.items[0].bytes.equals(origItems[0].bytes));
  }
  for (const pol of [
    { roamingEnabled: true },
    { roamingEnabled: null },
  ]) {
    const mock = createMockClipboardBackend({ policy: pol });
    const res = await runControlledClipboardFallback(chatProbe, { backend: mock.backend, sleep: async () => {} });
    assert.equal(res.reason, 'clipboard_roaming_enabled');
    assert.equal(mock.sendCount, 0);
  }
  {
    const mock = createMockClipboardBackend({ heldModifiers: true });
    const res = await runControlledClipboardFallback(chatProbe, { backend: mock.backend, sleep: async () => {} });
    assert.equal(res.reason, 'modifier_held');
    assert.equal(mock.sendCount, 0);
  }

  // B3. 正例：自绘聊天正文 + 在线表格，覆盖原空、文本、图片、文件列表、混合 HTML/RTF/自定义、33 种格式逐项等价还原
  const formats33 = Array.from({ length: 33 }, (_, i) => ({
    format: 0xc100 + i,
    kind: 'hglobal',
    bytes: Buffer.from(`SYNTH_FMT_${i}_DATA_${'X'.repeat(i + 1)}`),
  }));
  const positiveStates = [
    { name: 'empty', init: { empty: true, items: [] }, probe: chatProbe, expected: '自绘聊天合成正例_A1' },
    { name: 'text', init: { items: [{ format: 13, kind: 'hglobal', bytes: Buffer.from('原剪贴板文字\u0000', 'utf16le') }] }, probe: sheetProbe, expected: '在线表格单元格_B2' },
    { name: 'image_dib_bmp', init: { items: [{ format: 8, kind: 'hglobal', bytes: Buffer.from([1, 2, 3, 4]) }, { format: 2, kind: 'bitmap', bytes: Buffer.alloc(0) }] }, probe: chatProbe, expected: '聊天正例_IMG' },
    { name: 'hdrop_files', init: { items: [{ format: 15, kind: 'hglobal', bytes: Buffer.from('SYNTH_HDROP_BYTES') }] }, probe: sheetProbe, expected: '表格正例_HDROP' },
    {
      name: 'html_rtf_custom',
      init: {
        items: [
          { format: 13, kind: 'hglobal', bytes: Buffer.from('plain\u0000', 'utf16le') },
          { format: 0xc001, kind: 'hglobal', bytes: Buffer.from('<b>html</b>') },
          { format: 0xc002, kind: 'hglobal', bytes: Buffer.from('{\\rtf1 rtf}') },
        ],
      },
      probe: chatProbe,
      expected: '混合格式还原正例',
    },
    { name: 'formats_33', init: { items: formats33 }, probe: sheetProbe, expected: '三十三种格式完整还原正例' },
  ];
  for (const st of positiveStates) {
    const fg = { hwnd: st.probe.hwnd, pid: st.probe.pid };
    const mock = createMockClipboardBackend({
      ...st.init,
      fg,
      onSendCtrlC: (ctl) => {
        ctl.writeText(st.expected, fg.pid);
        return true;
      },
    });
    const res = await runControlledClipboardFallback(st.probe, { backend: mock.backend, sleep: async () => {} });
    assert.equal(res.type, 'text', `${st.name} must succeed`);
    assert.equal(res.content, st.expected);
    assert.equal(res.source, 'clipboard_fallback');
    assert.equal(mock.sendCount, 1, `${st.name} must send exactly 1 Ctrl+C`);
    assert.equal(mock.restoreCalls, 1);
    if (st.init.empty) {
      assert.equal(mock.clipboardEmpty, true);
      assert.equal(mock.items.length, 0);
    } else {
      assert.equal(mock.items.length, st.init.items.length, `${st.name} format count must match exactly`);
      for (let i = 0; i < st.init.items.length; i++) {
        assert.equal(mock.items[i].format, st.init.items[i].format);
        assert.ok(mock.items[i].bytes.equals(st.init.items[i].bytes), `${st.name} format #${i} bytes mismatch`);
      }
    }
  }

  // B4. 不可还原格式 / 忙锁 / 序号为 0 → 发键前退出（0 发键）
  for (const bad of [
    { name: 'unrestorable', init: { items: [{ format: 0x0201, kind: 'hglobal', bytes: Buffer.from('x'), unrestorable: true }] } },
    { name: 'busy_lock', init: { snapshotOverride: () => ({ ok: false, empty: false, seq: 0, items: [], reason: 'clipboard_busy' }) } },
    { name: 'seq_zero', init: { seq: 0 } },
    { name: 'over_limit', init: { items: Array.from({ length: 130 }, (_, i) => ({ format: 0xc100 + i, kind: 'hglobal', bytes: Buffer.from('a') })) } },
  ]) {
    const mock = createMockClipboardBackend({ ...bad.init, fg: { hwnd: chatProbe.hwnd, pid: chatProbe.pid } });
    const res = await runControlledClipboardFallback(chatProbe, { backend: mock.backend, sleep: async () => {} });
    assert.equal(res.reason, 'clipboard_incomplete', `${bad.name} must abort pre-key`);
    assert.equal(mock.sendCount, 0);
  }

  // B5. 序号不变 → 返回 no_selection，不读旧剪贴板、不清空
  {
    let t = 0;
    const mock = createMockClipboardBackend({
      fg: { hwnd: chatProbe.hwnd, pid: chatProbe.pid },
      onSendCtrlC: () => true, // 不改序号
    });
    const res = await runControlledClipboardFallback(chatProbe, {
      backend: mock.backend,
      now: () => t,
      sleep: async (ms) => { t += ms; },
      lateCleanupMs: 0,
    });
    assert.equal(res.reason, 'no_selection');
    assert.equal(mock.readCalls, 0);
    assert.equal(mock.restoreCalls, 0);
  }

  // B6. 错误来源（另一进程复制）与用户中途新复制（含同应用）→ 不消费、不覆盖用户新内容
  {
    const mock = createMockClipboardBackend({
      fg: { hwnd: chatProbe.hwnd, pid: chatProbe.pid },
      onSendCtrlC: (ctl) => {
        ctl.writeText('OTHER_APP_COPY', 9999);
        return true;
      },
    });
    const res = await runControlledClipboardFallback(chatProbe, { backend: mock.backend, sleep: async () => {} });
    assert.equal(res.reason, 'clipboard_attribution_failed');
    assert.equal(mock.restoreCalls, 0, 'must NOT overwrite other app clipboard');
    assert.ok(mock.items[0].bytes.toString('utf16le').includes('OTHER_APP_COPY'));
  }
  {
    // 同应用在读取前又发生一次用户复制（恢复时序号变了）：保留用户新复制
    let mockRef;
    const mock = createMockClipboardBackend({
      fg: { hwnd: chatProbe.hwnd, pid: chatProbe.pid },
      onSendCtrlC: (ctl) => {
        ctl.writeText('FIRST_TEMP', chatProbe.pid);
        return true;
      },
      restoreOverride: (expectedSeq) => {
        // 模拟恢复持锁前用户又复制了新内容
        mockRef.setClipboard([{ format: 13, kind: 'hglobal', bytes: Buffer.from('USER_LATEST_SAME_APP\u0000', 'utf16le') }], chatProbe.pid);
        assert.notEqual(mockRef.seq, expectedSeq);
        return { ok: true, skippedUserChanged: true, restoredCount: 0, expectedCount: 1, verified: true };
      },
    });
    mockRef = mock;
    const res = await runControlledClipboardFallback(chatProbe, { backend: mock.backend, sleep: async () => {} });
    assert.equal(res.reason, 'clipboard_attribution_failed');
    assert.ok(mock.items[0].bytes.toString('utf16le').includes('USER_LATEST_SAME_APP'));
  }

  // B7. 还原失败 → 如实返回 clipboard_restore_failed + restoreFailed=true，停用本次结果
  {
    const mock = createMockClipboardBackend({
      fg: { hwnd: chatProbe.hwnd, pid: chatProbe.pid },
      onSendCtrlC: (ctl) => {
        ctl.writeText('SHOULD_NOT_BE_USED', chatProbe.pid);
        return true;
      },
      restoreOverride: () => ({ ok: false, restoredCount: 0, expectedCount: 1, verified: false, reason: 'set_failed' }),
    });
    const res = await runControlledClipboardFallback(chatProbe, { backend: mock.backend, sleep: async () => {} });
    assert.equal(res.type, 'none');
    assert.equal(res.reason, 'clipboard_restore_failed');
    assert.equal(res.restoreFailed, true);
  }

  // B8. 非文本（CF_HDROP）、整表、敏感私钥、取消迟到写入清理
  {
    const mock = createMockClipboardBackend({
      fg: { hwnd: chatProbe.hwnd, pid: chatProbe.pid },
      onSendCtrlC: (ctl) => { ctl.writeFiles(chatProbe.pid); return true; },
    });
    const res = await runControlledClipboardFallback(chatProbe, { backend: mock.backend, sleep: async () => {} });
    assert.equal(res.reason, 'non_text_clipboard');
    assert.equal(mock.restoreCalls, 1);
  }
  {
    const bigSheet = Array.from({ length: 210 }, (_, i) => `row${i}\tval${i}`).join('\n');
    const sRes = sanitizeFallbackSelectionText(bigSheet, 8000);
    assert.equal(sRes.ok, false);
    assert.equal(sRes.reason, 'whole_sheet_rejected');
    const secRes = sanitizeFallbackSelectionText('-----' + 'BEGIN RSA PRIVATE KEY-----\nMIIE...', 8000);
    assert.equal(secRes.ok, false);
    assert.equal(secRes.reason, 'sensitive_content');
  }
  {
    // 取消后在有限清理期内发生迟到写入：清理临时副本、不消费
    let t = 0;
    const ac = new AbortController();
    let mockRef;
    const mock = createMockClipboardBackend({
      fg: { hwnd: chatProbe.hwnd, pid: chatProbe.pid },
      onSendCtrlC: () => {
        ac.abort(); // 立即取消
        return true;
      },
    });
    mockRef = mock;
    const res = await runControlledClipboardFallback(chatProbe, {
      backend: mock.backend,
      signal: ac.signal,
      now: () => t,
      lateCleanupMs: 45,
      sleep: async (ms) => {
        t += ms;
        if (t >= 15 && mockRef.seq === 10) {
          mockRef.setClipboard([{ format: 13, kind: 'hglobal', bytes: Buffer.from('LATE_WRITE\u0000', 'utf16le') }], chatProbe.pid);
        }
      },
    });
    assert.equal(res.type, 'none');
    assert.equal(mock.restoreCalls, 1, 'late attributed write during cleanup window must be restored');
  }

  // B9. 默认只读抓手零剪贴板 vs 显式授权回退
  {
    let fbCalled = 0;
    const grab = createSelectionGrabber(
      { query: async () => ({ kind: 'none', ...chatProbe }) },
      {
        clipboardFallbackRunner: async () => {
          fbCalled += 1;
          return { type: 'text', reason: 'ok', content: 'FB_OK', truncated: false, windowTitle: chatProbe.windowTitle, processName: chatProbe.processName, latencyMs: 12, source: 'clipboard_fallback' };
        },
      },
    );
    const rDefault = await grab();
    assert.equal(rDefault.type, 'none');
    assert.equal(fbCalled, 0, 'default read-only grab MUST NOT invoke clipboard fallback');

    const rAuth = await grab({ allowClipboardFallback: true });
    assert.equal(rAuth.type, 'text');
    assert.equal(rAuth.content, 'FB_OK');
    assert.equal(fbCalled, 1);
  }

  // B10. Orchestrator 端到端：普通朗读纯本机（0 出站/0 存档）、明确解释仅发脱敏最小文字、目录/路径/撤回绝不授权回退
  {
    const grabFlags = [];
    const submitted = [];
    const localSpoken = [];
    const transcripts = [];
    const fakeProvider = {
      listeners: new Map(),
      on(ev, fn) { (this.listeners.get(ev) ?? this.listeners.set(ev, []).get(ev)).push(fn); },
      emit(ev, ...a) { for (const fn of this.listeners.get(ev) ?? []) fn(...a); },
      isConnected: () => true,
      connect: async () => {},
      disconnect: async () => {},
      sendAudioChunk: noop,
      submitToolResult: (id, json, trigger) => submitted.push({ id, json: JSON.parse(json), trigger }),
      dropCurrentResponse: noop,
      interrupt: noop,
    };
    const reports = new ReportPlayer({
      detector: fakeDetector,
      short: fakeDetector,
      changed: noop,
      clear: noop,
      synth: async (t) => { localSpoken.push(t); return Buffer.alloc(48000); },
      render: (id) => queueMicrotask(() => reports.acknowledge(id, 'played')),
    });
    const orch = new LingxiOrchestrator({
      loadConfig: () => ({ dashscopeApiKey: 'stub', realtimeModel: 'qwen', voice: 'Cherry', realtimeEndpoint: '', projects: [], activeProjectId: '' }),
      createProvider: () => fakeProvider,
      send: noop,
      onChange: noop,
      memory: { buildGreetingSystemPrompt: () => 'stub', list: () => [], add: noop },
      persistTranscripts: (items) => transcripts.splice(0, transcripts.length, ...items),
      readReceipt: async (t) => { localSpoken.push(t); return Buffer.alloc(48000); },
      reports,
      verifyReadIntent: async ({ utterance }) => {
        if (utterance.includes('不用了')) return { decision: 'deny', matched: false, reason: 'deny', latencyMs: 5 };
        if (utterance.includes('里面有什么')) return { decision: 'children', matched: true, reason: 'ok', latencyMs: 5 };
        return { decision: 'selection', matched: true, reason: 'ok', latencyMs: 5 };
      },
      grabSelection: async (_sig, opts) => {
        grabFlags.push(opts?.allowClipboardFallback === true);
        return {
          type: 'text',
          reason: 'ok',
          content: '合成表格数字 4200 元',
          truncated: false,
          windowTitle: '敏感窗口标题_绝不外发',
          processName: 'msedge.exe',
          latencyMs: 18,
          source: 'clipboard_fallback',
        };
      },
    });
    await orch.startSession({ greeting: false });

    // 1) 普通朗读：必须走纯本机，不触发云端回答，不写对话记录
    fakeProvider.emit('transcript', 'user', '念一下我选中的文字', true);
    fakeProvider.emit('tool_call', 'c1', 'read_active_selection', { detail: 'summary' });
    await new Promise((r) => setTimeout(r, 40));
    assert.equal(grabFlags.at(-1), true);
    assert.equal(submitted.at(-1).trigger, false, 'plain read-aloud fallback must NOT trigger cloud reply');
    assert.ok(localSpoken.some((s) => s.includes('合成表格数字 4200 元')));
    assert.equal(transcripts.some((t) => t.role === 'assistant' && t.text.includes('4200')), false, 'local-only fallback must NOT persist to transcript');

    // 等待 220ms 播报尾声期结束后再开始下一轮
    await new Promise((r) => setTimeout(r, 250));

    // 2) 明确要求解释：只发最小文字，绝不发窗口标题
    fakeProvider.emit('speech_started');
    fakeProvider.emit('transcript', 'user', '解释一下我选中的这段话什么意思', true);
    fakeProvider.emit('tool_call', 'c2', 'read_active_selection', { detail: 'summary' });
    await new Promise((r) => setTimeout(r, 40));
    assert.equal(submitted.at(-1).trigger, true);
    assert.ok(submitted.at(-1).json.untrusted_data.includes('合成表格数字 4200 元'));
    assert.equal(JSON.stringify(submitted.at(-1)).includes('敏感窗口标题_绝不外发'), false);
    fakeProvider.emit('response_done');

    // 3) detail='children' 绝不授权剪贴板回退
    fakeProvider.emit('speech_started');
    fakeProvider.emit('transcript', 'user', '这个文件夹里面有什么', true);
    fakeProvider.emit('tool_call', 'c3', 'read_active_selection', { detail: 'children' });
    await new Promise((r) => setTimeout(r, 40));
    assert.equal(grabFlags.at(-1), false, 'children detail must NEVER authorize clipboard fallback');

    await new Promise((r) => setTimeout(r, 250));

    // 4) 撤回（deny）零采集零回退
    const countBeforeDeny = grabFlags.length;
    fakeProvider.emit('speech_started');
    fakeProvider.emit('transcript', 'user', '算了不用了', true);
    fakeProvider.emit('tool_call', 'c4', 'read_active_selection', { detail: 'summary' });
    await new Promise((r) => setTimeout(r, 40));
    assert.equal(grabFlags.length, countBeforeDeny, 'deny must not trigger grab or fallback');
  }

  // B11. CO-030 r3 反例：switched-control（同窗切控件零发键）与 user-early（首次观察前并发复制不消费不覆盖）
  {
    let curRuntime = '42';
    let curAuto = 'grid-original';
    let copies = 0;
    let restores = 0;
    let seq = 101;
    let val = 'prior';
    const baseProbe = {
      ...sheetProbe,
      runtimeId: '42',
      automationId: 'grid-original',
      editable: false,
    };
    const switchedBackend = {
      checkPolicy: async () => ({ roamingEnabled: false }),
      hasHeldModifiers: () => false,
      getForeground: () => ({ hwnd: baseProbe.hwnd, pid: baseProbe.pid, runtimeId: curRuntime, automationId: curAuto }),
      getClipboardOwnerPid: () => ({ ownerHwnd: baseProbe.hwnd, ownerPid: baseProbe.pid }),
      getClipboardSequence: () => seq,
      snapshotClipboard: () => {
        curRuntime = '43';
        curAuto = 'grid-other';
        return { ok: true, empty: false, seq, items: [{ format: 13, kind: 'hglobal', bytes: Buffer.from(val + '\u0000', 'utf16le') }] };
      },
      sendCtrlC: () => { copies += 1; return true; },
      readNewClipboardText: () => ({ ok: true, seq, hasFiles: false, hasText: true, text: 'cellB' }),
      restoreClipboard: () => { restores += 1; return { ok: true, verified: true, restoredCount: 1, expectedCount: 1 }; },
    };
    const rSw = await runControlledClipboardFallback(baseProbe, { backend: switchedBackend, sleep: async () => {} });
    assert.equal(rSw.type, 'none');
    assert.equal(rSw.reason, 'focus_changed');
    assert.equal(copies, 0, 'switched-control must abort BEFORE Ctrl+C');
    assert.equal(restores, 0);
  }
  {
    let seq = 101;
    let val = 'prior';
    let copies = 0;
    let restores = 0;
    const baseProbe = { ...sheetProbe, runtimeId: '42', automationId: 'grid-original', editable: false };
    const earlyBackend = {
      checkPolicy: async () => ({ roamingEnabled: false }),
      hasHeldModifiers: () => false,
      getForeground: () => ({ hwnd: baseProbe.hwnd, pid: baseProbe.pid, runtimeId: '42', automationId: 'grid-original' }),
      getClipboardOwnerPid: () => ({ ownerHwnd: baseProbe.hwnd, ownerPid: baseProbe.pid }),
      getClipboardSequence: () => seq,
      snapshotClipboard: () => ({ ok: true, empty: false, seq, items: [{ format: 13, kind: 'hglobal', bytes: Buffer.from(val + '\u0000', 'utf16le') }] }),
      sendCtrlC: () => {
        copies += 1;
        seq += 1; // 102: temp copy
        seq += 1; // 103: concurrent user copy before first poll
        val = 'new-user-copy';
        return true;
      },
      readNewClipboardText: (expected) => ({ ok: seq === expected, seq, hasFiles: false, hasText: true, text: val }),
      restoreClipboard: () => { restores += 1; val = 'prior'; return { ok: true, verified: true, restoredCount: 1, expectedCount: 1 }; },
    };
    const rEarly = await runControlledClipboardFallback(baseProbe, { backend: earlyBackend, sleep: async () => {} });
    assert.equal(rEarly.type, 'none');
    assert.equal(rEarly.reason, 'clipboard_attribution_failed');
    assert.equal(copies, 1);
    assert.equal(restores, 0, 'user-early must NOT overwrite user new copy');
    assert.equal(val, 'new-user-copy', 'user new copy must be preserved');
  }
  {
    // CO-030 r6 反例 shared-hwnd：后端仅给 hwnd/pid/focusHwnd 而无 UIA 控件复核时必须 Fail-Closed（0 发键）
    let copies = 0;
    const baseProbe = { ...sheetProbe, runtimeId: '42', automationId: 'grid-original', editable: false };
    const sharedHwndBackend = {
      checkPolicy: async () => ({ roamingEnabled: false }),
      hasHeldModifiers: () => false,
      getForeground: () => ({ hwnd: baseProbe.hwnd, pid: baseProbe.pid, focusHwnd: 777 }),
      getClipboardOwnerPid: () => ({ ownerHwnd: baseProbe.hwnd, ownerPid: baseProbe.pid }),
      getClipboardSequence: () => 101,
      snapshotClipboard: () => ({ ok: true, empty: false, seq: 101, items: [{ format: 13, kind: 'hglobal', bytes: Buffer.from('prior\u0000', 'utf16le') }] }),
      sendCtrlC: () => { copies += 1; return true; },
      readNewClipboardText: () => ({ ok: true, seq: 102, hasFiles: false, hasText: true, text: 'cellB' }),
      restoreClipboard: () => ({ ok: true, verified: true, restoredCount: 1, expectedCount: 1 }),
    };
    const rNoVerify = await runControlledClipboardFallback(baseProbe, { backend: sharedHwndBackend, sleep: async () => {} });
    assert.equal(rNoVerify.type, 'none');
    assert.equal(rNoVerify.reason, 'focus_changed');
    assert.equal(copies, 0, 'shared-hwnd without UIA identity verification must fail closed');

    // 当接入 verifyFocusedIdentity 且控件未变时放行；从 A 切到 B 时零发键
    let liveRid = '42';
    let liveAuto = 'grid-original';
    let seq = 101;
    let clipVal = 'prior';
    let copies2 = 0;
    const uiaBacked = {
      ...sharedHwndBackend,
      getClipboardSequence: () => seq,
      snapshotClipboard: () => ({ ok: true, empty: false, seq, items: [{ format: 13, kind: 'hglobal', bytes: Buffer.from(clipVal + '\u0000', 'utf16le') }] }),
      sendCtrlC: () => { copies2 += 1; seq += 1; clipVal = 'cellA'; return true; },
      readNewClipboardText: (exp) => ({ ok: seq === exp, seq, hasFiles: false, hasText: true, text: clipVal }),
      restoreClipboard: (_exp, snap) => { clipVal = snap.items[0].bytes.toString('utf16le').replace(/\u0000$/, ''); seq += 1; return { ok: true, verified: true, restoredCount: 1, expectedCount: 1 }; },
    };
    const rSame = await runControlledClipboardFallback(baseProbe, {
      backend: uiaBacked,
      sleep: async () => {},
      verifyFocusedIdentity: async () => ({ hwnd: baseProbe.hwnd, pid: baseProbe.pid, runtimeId: liveRid, automationId: liveAuto }),
    });
    assert.equal(rSame.type, 'text');
    assert.equal(rSame.content, 'cellA');
    assert.equal(copies2, 1);

    let copies3 = 0;
    const uiaSwitched = {
      ...uiaBacked,
      snapshotClipboard: () => {
        liveRid = '43';
        liveAuto = 'grid-other';
        return { ok: true, empty: false, seq, items: [{ format: 13, kind: 'hglobal', bytes: Buffer.from('prior\u0000', 'utf16le') }] };
      },
      sendCtrlC: () => { copies3 += 1; return true; },
    };
    const rSwitched = await runControlledClipboardFallback(baseProbe, {
      backend: uiaSwitched,
      sleep: async () => {},
      verifyFocusedIdentity: async () => ({ hwnd: baseProbe.hwnd, pid: baseProbe.pid, runtimeId: liveRid, automationId: liveAuto }),
    });
    assert.equal(rSwitched.type, 'none');
    assert.equal(rSwitched.reason, 'focus_changed');
    assert.equal(copies3, 0, 'UIA-backed shared-hwnd switch A->B must send 0 keystrokes');
  }

  // B11b. CO-030 r9 边界反例：异步焦点核验回包后发键前撤回/切窗/按修饰键零发键 + 迟到写入恢复遇锁忙必须回报 clipboard_restore_failed
  for (const mode of ['abort', 'fg-switch', 'modifier']) {
    const ac = new AbortController();
    let fgHwnd = sheetProbe.hwnd;
    let modHeld = false;
    let copies = 0;
    let verifyCount = 0;
    const baseProbe = { ...sheetProbe, runtimeId: '42', automationId: 'grid-original', editable: false };
    const b = {
      checkPolicy: async () => ({ roamingEnabled: false }),
      hasHeldModifiers: () => modHeld,
      getForeground: () => ({ hwnd: fgHwnd, pid: baseProbe.pid, focusHwnd: 777 }),
      getClipboardOwnerPid: () => ({ ownerHwnd: fgHwnd, ownerPid: baseProbe.pid }),
      getClipboardSequence: () => 101,
      snapshotClipboard: () => ({ ok: true, empty: false, seq: 101, items: [{ format: 13, kind: 'hglobal', bytes: Buffer.from('prior\u0000', 'utf16le') }] }),
      sendCtrlC: () => { copies += 1; return true; },
      readNewClipboardText: () => ({ ok: true, seq: 102, hasFiles: false, hasText: true, text: 'X' }),
      restoreClipboard: () => ({ ok: true, verified: true, restoredCount: 1, expectedCount: 1 }),
    };
    const r = await runControlledClipboardFallback(baseProbe, {
      backend: b,
      signal: ac.signal,
      sleep: async () => {},
      verifyFocusedIdentity: async () => {
        verifyCount += 1;
        const ok = { hwnd: baseProbe.hwnd, pid: baseProbe.pid, runtimeId: '42', automationId: 'grid-original' };
        if (verifyCount === 2) {
          // 模拟第二次异步核验刚回包但发键前状态变化
          if (mode === 'abort') ac.abort();
          if (mode === 'fg-switch') fgHwnd = sheetProbe.hwnd + 11;
          if (mode === 'modifier') modHeld = true;
        }
        return ok;
      },
    });
    assert.equal(copies, 0, `post-verify ${mode} must send ZERO keystrokes`);
    assert.equal(r.type, 'none');
    assert.equal(r.reason, mode === 'abort' ? 'timeout' : mode === 'fg-switch' ? 'focus_changed' : 'modifier_held');
  }
  {
    // 迟到写入遇锁忙：必须如实回报 clipboard_restore_failed + restoreFailed=true，不得报 no_selection
    let clock = 0;
    let seq = 101;
    const baseProbe = { ...sheetProbe, runtimeId: '42', automationId: 'grid-original', editable: false };
    const lateBusyBackend = {
      checkPolicy: async () => ({ roamingEnabled: false }),
      hasHeldModifiers: () => false,
      getForeground: () => ({ hwnd: baseProbe.hwnd, pid: baseProbe.pid, runtimeId: '42', automationId: 'grid-original' }),
      getClipboardOwnerPid: () => ({ ownerHwnd: baseProbe.hwnd, ownerPid: baseProbe.pid }),
      getClipboardSequence: () => seq,
      snapshotClipboard: () => ({ ok: true, empty: false, seq, items: [{ format: 13, kind: 'hglobal', bytes: Buffer.from('prior\u0000', 'utf16le') }] }),
      sendCtrlC: () => true,
      readNewClipboardText: () => ({ ok: true, seq, hasFiles: false, hasText: true, text: 'LATE' }),
      restoreClipboard: () => ({ ok: false, verified: false, restoredCount: 0, expectedCount: 1, reason: 'clipboard_busy' }),
    };
    const rLateBusy = await runControlledClipboardFallback(baseProbe, {
      backend: lateBusyBackend,
      now: () => clock,
      waitMs: 250,
      lateCleanupMs: 60,
      sleep: async (ms) => {
        clock += ms;
        if (clock > 250 && seq === 101) seq = 102;
      },
    });
    assert.equal(rLateBusy.type, 'none');
    assert.equal(rLateBusy.reason, 'clipboard_restore_failed');
    assert.equal(rLateBusy.restoreFailed, true);
  }

  // B11c. CO-030 r12 临界点复测：240/241/249ms 读到选区并还原；265/295/296/309ms 迟到清理还原（296ms 锁忙报错）；
  //       249ms/309ms 并发用户新复制均不消费且不覆盖。
  const boundaryCases = [
    { at: 240, busy: false, userExtra: false, expectType: 'text', expectReason: 'ok', expectRestored: true },
    { at: 241, busy: false, userExtra: false, expectType: 'text', expectReason: 'ok', expectRestored: true },
    { at: 249, busy: false, userExtra: false, expectType: 'text', expectReason: 'ok', expectRestored: true },
    { at: 265, busy: false, userExtra: false, expectType: 'none', expectReason: 'no_selection', expectRestored: true },
    { at: 295, busy: false, userExtra: false, expectType: 'none', expectReason: 'no_selection', expectRestored: true },
    { at: 296, busy: false, userExtra: false, expectType: 'none', expectReason: 'no_selection', expectRestored: true },
    { at: 296, busy: true, userExtra: false, expectType: 'none', expectReason: 'clipboard_restore_failed', expectRestored: false },
    { at: 309, busy: false, userExtra: false, expectType: 'none', expectReason: 'no_selection', expectRestored: true },
    { at: 249, busy: false, userExtra: true, expectType: 'none', expectReason: 'clipboard_attribution_failed', expectRestored: false },
    { at: 309, busy: false, userExtra: true, expectType: 'none', expectReason: 'no_selection', expectRestored: false },
  ];
  for (const bc of boundaryCases) {
    let clock = 0;
    let seq = 101;
    let clipVal = 'prior33';
    let restored = false;
    const baseProbe = { ...sheetProbe, runtimeId: '42', automationId: 'grid-original', editable: false };
    const bBackend = {
      checkPolicy: async () => ({ roamingEnabled: false }),
      hasHeldModifiers: () => false,
      getForeground: () => ({ hwnd: baseProbe.hwnd, pid: baseProbe.pid, runtimeId: '42', automationId: 'grid-original' }),
      getClipboardOwnerPid: () => ({ ownerHwnd: baseProbe.hwnd, ownerPid: baseProbe.pid }),
      getClipboardSequence: () => seq,
      snapshotClipboard: () => ({
        ok: true,
        empty: false,
        seq,
        items: [{ format: 13, kind: 'hglobal', bytes: Buffer.from('prior33\u0000', 'utf16le') }],
      }),
      sendCtrlC: () => true,
      readNewClipboardText: (exp) => ({ ok: seq === exp, seq, hasFiles: false, hasText: true, text: clipVal }),
      restoreClipboard: (exp, snap) => {
        if (bc.busy) return { ok: false, verified: false, restoredCount: 0, expectedCount: 1, reason: 'clipboard_busy' };
        if (exp !== seq) return { ok: true, skippedUserChanged: true, restoredCount: 0, expectedCount: 1, verified: true };
        restored = true;
        clipVal = snap.items[0].bytes.toString('utf16le').replace(/\u0000$/, '');
        seq += 1;
        return { ok: true, verified: true, restoredCount: 1, expectedCount: 1 };
      },
    };
    const rB = await runControlledClipboardFallback(baseProbe, {
      backend: bBackend,
      now: () => clock,
      waitMs: 250,
      pollIntervalMs: 15,
      lateCleanupMs: 60,
      sleep: async (ms) => {
        const nextClock = clock + ms;
        if (clock < bc.at && nextClock >= bc.at && seq === 101) {
          seq = 102;
          clipVal = `BOUNDARY_${bc.at}`;
          if (bc.userExtra) {
            seq = 103;
            clipVal = 'USER_CONCURRENT_COPY';
          }
        }
        clock = nextClock;
      },
    });
    assert.equal(rB.type, bc.expectType, `at=${bc.at} busy=${bc.busy} extra=${bc.userExtra} type mismatch: ${JSON.stringify(rB)}`);
    assert.equal(rB.reason, bc.expectReason, `at=${bc.at} busy=${bc.busy} extra=${bc.userExtra} reason mismatch: ${JSON.stringify(rB)}`);
    assert.equal(restored, bc.expectRestored, `at=${bc.at} busy=${bc.busy} extra=${bc.userExtra} restored mismatch`);
    if (bc.busy) assert.equal(rB.restoreFailed, true);
    if (bc.userExtra) assert.equal(clipVal, 'USER_CONCURRENT_COPY', `at=${bc.at} user concurrent copy must be preserved`);
    if (bc.expectRestored) assert.equal(clipVal, 'prior33', `at=${bc.at} original clipboard must be restored`);
  }

  // B12. 原生 Koffi 后端加载 + 自有进程内存多字节/嵌零/中文 UTF-16LE 往返验证（零剪贴板触碰）
  if (process.platform === 'win32' && process.arch === 'x64') {
    const nativeBackend = createWin32ClipboardFallbackBackend();
    assert.ok(nativeBackend, 'createWin32ClipboardFallbackBackend() must succeed in Node win32 x64');
    assert.equal(typeof nativeBackend.selfTestMemoryRoundTrip, 'function');
    const samples = [
      Buffer.from([0x07, 0x04, 0x09, 0x00, 0xff, 0x00, 0x41]),
      Buffer.from('灵犀原生内存往返\u0000第二段ABC123\u0000', 'utf16le'),
    ];
    for (const buf of samples) {
      const round = nativeBackend.selfTestMemoryRoundTrip(buf);
      assert.ok(round && round.length >= buf.length, 'native HGLOBAL roundtrip must return buffer');
      assert.ok(round.subarray(0, buf.length).equals(buf), 'native HGLOBAL roundtrip bytes must match exactly');
    }
    nativeBackend.dispose?.();
  }

  console.log('P1 PASS (all gate, 33-format restore, attribution, error, native memory & orchestrator checks passed)');
}

await runP0Tests();
await runP1Tests();
console.log('ALL CO-030 TESTS PASSED');
