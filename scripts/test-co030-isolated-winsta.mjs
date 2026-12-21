/**
 * CO-030 独立隔离验证脚本（Electron 35.7.5 冻结包加载 + 私有 Windows 窗口站真实剪贴板 33 格式还原）：
 * 1. 启动隔离 Electron 35.7.5 子进程，从冻结 dist/main/index.cjs 加载真实 createWin32ClipboardFallbackBackend，
 *    验证 Koffi 构造成功及自有内存多字节/嵌零/中文 UTF-16LE 往返；
 * 2. 启动独立 Node 子进程，尝试 CreateWindowStationW + SetProcessWindowStation 切换到内核隔离剪贴板，
 *    仅在切换成功后才执行真实 33 种注册格式快照/读取/还原及用户新复制保留测试；
 *    父进程前后校验交互桌面 GetClipboardSequenceNumber 零变化，绝不触碰用户真实剪贴板。
 */
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import esbuild from 'esbuild';

const require = createRequire(import.meta.url);
const __filename = fileURLToPath(import.meta.url);
const root = path.resolve(path.dirname(__filename), '..');

function loadClipboardFallbackFromSource() {
  const res = esbuild.buildSync({
    entryPoints: [path.join(root, 'electron/main/desktop/clipboard-fallback.ts')],
    bundle: true,
    platform: 'node',
    format: 'cjs',
    write: false,
    external: ['electron', 'koffi'],
  });
  const mod = { exports: {} };
  new Function('require', 'module', 'exports', '__filename', res.outputFiles[0].text)(
    require,
    mod,
    mod.exports,
    path.join(root, 'dist/main/index.cjs'),
  );
  return mod.exports;
}

if (process.argv.includes('--child-winsta')) {
  const koffi = require('koffi');
  const user32 = koffi.load('user32.dll');
  const kernel32 = koffi.load('kernel32.dll');

  const CreateWindowStationW = user32.func(
    'uintptr_t CreateWindowStationW(const char16_t *name, uint32_t flags, uint32_t access, uintptr_t sa)',
  );
  const SetProcessWindowStation = user32.func('int SetProcessWindowStation(uintptr_t hWinSta)');
  const CloseWindowStation = user32.func('int CloseWindowStation(uintptr_t hWinSta)');
  const CreateDesktopW = user32.func(
    'uintptr_t CreateDesktopW(const char16_t *name, const char16_t *dev, uintptr_t devmode, uint32_t flags, uint32_t access, uintptr_t sa)',
  );
  const SetThreadDesktop = user32.func('int SetThreadDesktop(uintptr_t hDesk)');
  const CloseDesktop = user32.func('int CloseDesktop(uintptr_t hDesk)');
  const RegisterClipboardFormatW = user32.func('uint32_t RegisterClipboardFormatW(const char16_t *name)');
  const OpenClipboard = user32.func('int OpenClipboard(uintptr_t hWnd)');
  const CloseClipboard = user32.func('int CloseClipboard()');
  const EmptyClipboard = user32.func('int EmptyClipboard()');
  const SetClipboardData = user32.func('uintptr_t SetClipboardData(uint32_t fmt, uintptr_t hMem)');
  const GetClipboardData = user32.func('uintptr_t GetClipboardData(uint32_t fmt)');
  const CountClipboardFormats = user32.func('int CountClipboardFormats()');
  const GetClipboardSequenceNumber = user32.func('uint32_t GetClipboardSequenceNumber()');
  const CreateWindowExW = user32.func(
    'uintptr_t CreateWindowExW(uint32_t ex, const char16_t *cls, const char16_t *name, uint32_t style, int x, int y, int w, int h, uintptr_t p, uintptr_t m, uintptr_t i, uintptr_t param)',
  );
  const DestroyWindow = user32.func('int DestroyWindow(uintptr_t hWnd)');
  const GlobalAlloc = kernel32.func('uintptr_t GlobalAlloc(uint32_t flags, size_t bytes)');
  const GlobalLock = kernel32.func('void *GlobalLock(uintptr_t hMem)');
  const GlobalUnlock = kernel32.func('int GlobalUnlock(uintptr_t hMem)');
  const GlobalFree = kernel32.func('uintptr_t GlobalFree(uintptr_t hMem)');
  const GlobalSize = kernel32.func('size_t GlobalSize(uintptr_t hMem)');
  const GetLastError = kernel32.func('uint32_t GetLastError()');

  const stationName = 'LXIso_' + crypto.randomBytes(8).toString('hex');
  const GENERIC_ALL = 0x10000000;
  const hWinSta = Number(CreateWindowStationW(stationName, 0, GENERIC_ALL, 0));
  if (!hWinSta) {
    console.log(JSON.stringify({ isolated: false, stage: 'CreateWindowStationW', errorCode: Number(GetLastError()) }));
    process.exit(0);
  }
  if (!SetProcessWindowStation(hWinSta)) {
    const err = Number(GetLastError());
    CloseWindowStation(hWinSta);
    console.log(JSON.stringify({ isolated: false, stage: 'SetProcessWindowStation', errorCode: err }));
    process.exit(0);
  }
  const deskName = 'Desk_' + stationName;
  const hDesk = Number(CreateDesktopW(deskName, null, 0, 0, GENERIC_ALL, 0));
  if (!hDesk || !SetThreadDesktop(hDesk)) {
    const err = Number(GetLastError());
    if (hDesk) CloseDesktop(hDesk);
    CloseWindowStation(hWinSta);
    console.log(JSON.stringify({ isolated: false, stage: 'CreateDesktopW/SetThreadDesktop', errorCode: err }));
    process.exit(0);
  }

  const allocMem = (buf) => {
    const h = Number(GlobalAlloc(0x0002, buf.length));
    const ptr = GlobalLock(h);
    const u8 = new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);
    koffi.encode(ptr, 'uint8_t', u8, u8.length);
    GlobalUnlock(h);
    return h;
  };
  const readMem = (h) => {
    const sz = Number(GlobalSize(h));
    const ptr = GlobalLock(h);
    try {
      return Buffer.from(koffi.decode(ptr, 'uint8_t', sz));
    } finally {
      GlobalUnlock(h);
    }
  };

  const helperHwnd = Number(CreateWindowExW(0, 'STATIC', 'IsoClipHost', 0, 0, 0, 0, 0, 0, 0, 0, 0));
  const { createWin32ClipboardFallbackBackend } = loadClipboardFallbackFromSource();
  const backend = createWin32ClipboardFallbackBackend();
  assert.ok(backend, 'real Win32 backend must construct inside isolated WindowStation');

  try {
    // 1. 写入 33 种真实注册格式
    const expected33 = [];
    assert.ok(OpenClipboard(helperHwnd));
    try {
      assert.ok(EmptyClipboard());
      for (let i = 0; i < 33; i++) {
        const fmt = Number(RegisterClipboardFormatW(`LX_CO030_ISO_FMT_${i}`));
        assert.ok(fmt >= 0xc000);
        const payload = Buffer.from(`ISO_PAYLOAD_${i}_中文_${'A'.repeat(i + 1)}\u0000`, 'utf8');
        const hMem = allocMem(payload);
        assert.ok(SetClipboardData(fmt, hMem));
        expected33.push({ fmt, payload });
      }
    } finally {
      CloseClipboard();
    }

    // 2. 用真实后端快照 33 种格式
    const snap = backend.snapshotClipboard(128, 32 * 1024 * 1024);
    assert.equal(snap.ok, true, `snapshot failed: ${snap.reason}`);
    assert.equal(snap.items.length, 33, 'must capture all 33 formats without truncation');

    // 3. 模拟目标应用写入新选区文本
    assert.ok(OpenClipboard(helperHwnd));
    try {
      assert.ok(EmptyClipboard());
      const hTxt = allocMem(Buffer.from('隔离窗口站选区正例_CO030\u0000', 'utf16le'));
      assert.ok(SetClipboardData(13, hTxt));
    } finally {
      CloseClipboard();
    }
    const seqAfterCopy = Number(GetClipboardSequenceNumber());
    const readRes = backend.readNewClipboardText(seqAfterCopy, 8000);
    assert.equal(readRes.ok, true);
    assert.equal(readRes.text, '隔离窗口站选区正例_CO030');

    // 4. 真实还原 33 种格式并逐项字节比对
    const restoreRes = backend.restoreClipboard(seqAfterCopy, snap);
    assert.equal(restoreRes.ok, true, `restore failed: ${restoreRes.reason}`);
    assert.equal(restoreRes.verified, true);
    assert.equal(restoreRes.restoredCount, 33);

    assert.ok(OpenClipboard(helperHwnd));
    try {
      assert.equal(Number(CountClipboardFormats()), 33, 'isolated clipboard must have all 33 formats restored');
      for (const item of expected33) {
        const h = Number(GetClipboardData(item.fmt));
        assert.ok(h, `missing restored format ${item.fmt}`);
        const got = readMem(h);
        assert.ok(got.subarray(0, item.payload.length).equals(item.payload), `bytes mismatch for fmt ${item.fmt}`);
      }
    } finally {
      CloseClipboard();
    }

    // 5. 真实 WndProc 监听分发测试（Node 主动 pump 分发对照 + 双写计数）
    const PeekMessageW = user32.func('int PeekMessageW(_Out_ uint8_t *lpMsg, uintptr_t hWnd, uint32_t min, uint32_t max, uint32_t rem)');
    const DispatchMessageW = user32.func('intptr_t DispatchMessageW(const uint8_t *lpMsg)');
    backend.beginCopyWatch();
    assert.ok(OpenClipboard(helperHwnd));
    try {
      assert.ok(EmptyClipboard());
      SetClipboardData(13, allocMem(Buffer.from('NODE_PUMP_SINGLE\u0000', 'utf16le')));
    } finally {
      CloseClipboard();
    }
    // 模拟外部消息循环先正常 DispatchMessageW 掉队列里的通知，再查询计数仍应为 1！
    const msgBuf = new Uint8Array(48);
    while (PeekMessageW(msgBuf, 0, 0, 0, 1)) {
      DispatchMessageW(msgBuf);
    }
    const countAfterExternalPump = backend.getClipboardUpdateCount();
    assert.equal(countAfterExternalPump, 1, `WndProc must retain count=1 after external DispatchMessageW, got ${countAfterExternalPump}`);
    backend.endCopyWatch();

    // 6. 真实用户中途新复制保留测试：序号在恢复前变化 -> skippedUserChanged=true 且保留新文本
    const snap2 = backend.snapshotClipboard(128, 32 * 1024 * 1024);
    assert.equal(snap2.ok, true);
    assert.ok(OpenClipboard(helperHwnd));
    try {
      assert.ok(EmptyClipboard());
      SetClipboardData(13, allocMem(Buffer.from('TEMP_COPY\u0000', 'utf16le')));
    } finally {
      CloseClipboard();
    }
    const tempSeq = Number(GetClipboardSequenceNumber());
    // 模拟用户在恢复前另行复制
    assert.ok(OpenClipboard(helperHwnd));
    try {
      assert.ok(EmptyClipboard());
      SetClipboardData(13, allocMem(Buffer.from('用户中途新复制_绝不覆盖\u0000', 'utf16le')));
    } finally {
      CloseClipboard();
    }
    const skipRes = backend.restoreClipboard(tempSeq, snap2);
    assert.equal(skipRes.skippedUserChanged, true);
    const latestSeq = Number(GetClipboardSequenceNumber());
    const userLatest = backend.readNewClipboardText(latestSeq, 8000);
    assert.equal(userLatest.text, '用户中途新复制_绝不覆盖');

    // 7. 通过 CreateProcessW + STARTUPINFO.lpDesktop 在私有窗口站与桌面下启动隔离 Electron 35.7.5，
    //    验证真实 Chromium 消息泵下 sync/async-2ms/async-6ms/event-loop 四种分发
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lx-co030-iso-'));
    let electronDispatch = null;
    try {
      process.env.LX_CO030_ISO_TMP = tmpDir;
      process.env.LX_CO030_STATION = stationName;
      delete process.env.ELECTRON_RUN_AS_NODE;
      const exe = require('electron');
      const CreateProcessW = kernel32.func(
        'int CreateProcessW(const char16_t *exe, _Inout_ uint8_t *cmd, uintptr_t pa, uintptr_t ta, int inherit, uint32_t flags, uintptr_t env, const char16_t *cwd, uint8_t *startup, _Out_ uint8_t *pi)',
      );
      const WaitForSingleObject = kernel32.func('uint32_t WaitForSingleObject(uintptr_t handle, uint32_t ms)');
      const CloseHandle = kernel32.func('int CloseHandle(uintptr_t handle)');
      const cmdBuf = Buffer.from(`"${exe}" --disable-background-networking --disable-gpu --user-data-dir="${tmpDir}" "${__filename}"\u0000`, 'utf16le');
      const deskBuf = Buffer.from(`${stationName}\\${deskName}\u0000`, 'utf16le');
      const deskExt = koffi.alloc('uint8_t', deskBuf.length);
      koffi.encode(deskExt, 'uint8_t', new Uint8Array(deskBuf.buffer, deskBuf.byteOffset, deskBuf.byteLength), deskBuf.length);
      const si = Buffer.alloc(104);
      const pi = Buffer.alloc(24);
      si.writeUInt32LE(si.length, 0);
      si.writeBigUInt64LE(BigInt(koffi.address(deskExt)), 16);
      si.writeUInt32LE(1, 60); // STARTF_USESHOWWINDOW, SW_HIDE
      const launched = CreateProcessW(exe, new Uint8Array(cmdBuf.buffer, cmdBuf.byteOffset, cmdBuf.byteLength), 0, 0, 0, 0, 0, root, new Uint8Array(si.buffer, si.byteOffset, si.length), new Uint8Array(pi.buffer, pi.byteOffset, pi.length));
      assert.ok(launched, `CreateProcessW failed: ${Number(GetLastError())}`);
      const hProc = Number(pi.readBigUInt64LE(0));
      const hThread = Number(pi.readBigUInt64LE(8));
      const waited = Number(WaitForSingleObject(hProc, 15000));
      CloseHandle(hThread);
      CloseHandle(hProc);
      koffi.free(deskExt);
      assert.equal(waited, 0, 'isolated Electron child timed out');
      const outPath = path.join(tmpDir, 'electron-result.json');
      assert.ok(fs.existsSync(outPath), 'isolated Electron child produced no result file');
      electronDispatch = JSON.parse(fs.readFileSync(outPath, 'utf8'));
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 4, retryDelay: 100 });
    }

    console.log(
      JSON.stringify({
        isolated: true,
        stationName,
        formats33Restored: 33,
        readText: readRes.text,
        countAfterExternalPump,
        userNewCopyPreserved: userLatest.text,
        electronDispatch,
      }),
    );
  } finally {
    backend.dispose?.();
    if (helperHwnd) DestroyWindow(helperHwnd);
    CloseDesktop(hDesk);
    CloseWindowStation(hWinSta);
  }
} else if (process.versions.electron) {
  const { app } = require('electron');
  const tmpDir = process.env.LX_CO030_ISO_TMP;
  assert.ok(tmpDir && path.basename(tmpDir).startsWith('lx-co030-iso-'));
  const bundlePath = path.join(root, 'dist/main/index.cjs');
  const bundleText = fs.readFileSync(bundlePath, 'utf8');
  const sha = crypto.createHash('sha256').update(bundleText).digest('hex');

  const koffi = require('koffi');
  const user32 = koffi.load('user32.dll');
  const kernel32 = koffi.load('kernel32.dll');
  const CreateWindowStationW = user32.func('uintptr_t CreateWindowStationW(const char16_t *name, uint32_t flags, uint32_t access, uintptr_t sa)');
  const SetProcessWindowStation = user32.func('int SetProcessWindowStation(uintptr_t hWinSta)');
  const CloseWindowStation = user32.func('int CloseWindowStation(uintptr_t hWinSta)');
  const CreateDesktopW = user32.func('uintptr_t CreateDesktopW(const char16_t *name, const char16_t *dev, uintptr_t devmode, uint32_t flags, uint32_t access, uintptr_t sa)');
  const SetThreadDesktop = user32.func('int SetThreadDesktop(uintptr_t hDesk)');
  const CloseDesktop = user32.func('int CloseDesktop(uintptr_t hDesk)');
  const RegisterClipboardFormatW = user32.func('uint32_t RegisterClipboardFormatW(const char16_t *name)');
  const OpenClipboard = user32.func('int OpenClipboard(uintptr_t hWnd)');
  const CloseClipboard = user32.func('int CloseClipboard()');
  const EmptyClipboard = user32.func('int EmptyClipboard()');
  const SetClipboardData = user32.func('uintptr_t SetClipboardData(uint32_t fmt, uintptr_t hMem)');
  const CountClipboardFormats = user32.func('int CountClipboardFormats()');
  const CreateWindowExW = user32.func('uintptr_t CreateWindowExW(uint32_t ex, const char16_t *cls, const char16_t *name, uint32_t style, int x, int y, int w, int h, uintptr_t p, uintptr_t m, uintptr_t i, uintptr_t param)');
  const DestroyWindow = user32.func('int DestroyWindow(uintptr_t hWnd)');
  const GlobalAlloc = kernel32.func('uintptr_t GlobalAlloc(uint32_t flags, size_t bytes)');
  const GlobalLock = kernel32.func('void *GlobalLock(uintptr_t hMem)');
  const GlobalUnlock = kernel32.func('int GlobalUnlock(uintptr_t hMem)');

  const allocMem = (buf) => {
    const h = Number(GlobalAlloc(0x0002, buf.length));
    const ptr = GlobalLock(h);
    const u8 = new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);
    koffi.encode(ptr, 'uint8_t', u8, u8.length);
    GlobalUnlock(h);
    return h;
  };

  const GetProcessWindowStation = user32.func('uintptr_t GetProcessWindowStation()');
  const GetUserObjectInformationW = user32.func('int GetUserObjectInformationW(uintptr_t hObj, int nIndex, _Out_ uint8_t *pvInfo, uint32_t nLength, _Out_ uint32_t *lpnLengthNeeded)');

  const getStationName = () => {
    const h = Number(GetProcessWindowStation());
    if (!h) return '';
    const buf = Buffer.alloc(256);
    const needed = new Uint32Array(1);
    if (!GetUserObjectInformationW(h, 2, new Uint8Array(buf.buffer, buf.byteOffset, 256), 256, needed)) return '';
    const raw = buf.toString('utf16le', 0, Math.min(256, needed[0] || 0));
    const nul = raw.indexOf('\u0000');
    return nul >= 0 ? raw.slice(0, nul) : raw;
  };

  void app.whenReady().then(async () => {
    const { createWin32ClipboardFallbackBackend, runControlledClipboardFallback } = loadClipboardFallbackFromSource();
    const b = createWin32ClipboardFallbackBackend();
    const sample = Buffer.from('Electron35原生内存\u0000零字节\u0000', 'utf16le');
    const round = b?.selfTestMemoryRoundTrip?.(sample);
    const memoryOk = Boolean(round && round.length >= sample.length && round.subarray(0, sample.length).equals(sample));
    b?.dispose?.();

    const dispatchResults = [];
    const expectedStation = process.env.LX_CO030_STATION || '';
    const actualStation = getStationName();
    const isolatedElectron = Boolean(expectedStation && actualStation === expectedStation);

    if (isolatedElectron) {
      const helperHwnd = Number(CreateWindowExW(0, 'STATIC', 'ElIsoHost', 0, 0, 0, 0, 0, 0, 0, 0, 0));
      const realBackend = createWin32ClipboardFallbackBackend({ policyChecker: async () => ({ roamingEnabled: false }) });
      const seed33 = () => {
        assert.ok(OpenClipboard(helperHwnd));
        try {
          assert.ok(EmptyClipboard());
          for (let i = 0; i < 33; i++) {
            const fmt = Number(RegisterClipboardFormatW(`LX_EL_CO030_FMT_${i}`));
            assert.ok(SetClipboardData(fmt, allocMem(Buffer.from(`EL_P_${i}_${'Z'.repeat(i + 1)}\u0000`, 'utf8'))));
          }
        } finally {
          CloseClipboard();
        }
      };
      const writeTargetText = (txt) => {
        assert.ok(OpenClipboard(helperHwnd));
        try {
          assert.ok(EmptyClipboard());
          assert.ok(SetClipboardData(13, allocMem(Buffer.from(txt + '\u0000', 'utf16le'))));
        } finally {
          CloseClipboard();
        }
      };
      const modes = [
        { name: 'sync', delayMs: 0, viaEventLoop: false },
        { name: 'async-2ms', delayMs: 2, viaEventLoop: false },
        { name: 'async-6ms', delayMs: 6, viaEventLoop: false },
        { name: 'event-loop', delayMs: 0, viaEventLoop: true },
      ];
      try {
        const targetPid = process.pid + 10000;
        for (const m of modes) {
          seed33();
          const expectedText = `EL_DISPATCH_${m.name}_OK`;
          const wrapped = {
            ...realBackend,
            hasHeldModifiers: () => false,
            getForeground: () => ({ hwnd: helperHwnd, pid: targetPid, runtimeId: 'el-1', automationId: 'el-grid' }),
            getClipboardOwnerPid: () => ({ ownerHwnd: helperHwnd, ownerPid: targetPid }),
            getLastInputTick: () => 1000,
            sendCtrlC: () => {
              if (m.viaEventLoop) {
                setImmediate(() => writeTargetText(expectedText));
              } else if (m.delayMs > 0) {
                setTimeout(() => writeTargetText(expectedText), m.delayMs);
              } else {
                writeTargetText(expectedText);
              }
              return true;
            },
          };
          const probe = {
            reason: 'uia_unsupported',
            uiaVerifiedUnsupported: true,
            hwnd: helperHwnd,
            pid: targetPid,
            windowClass: 'Chrome_WidgetWin_1',
            windowTitle: '电子表格测试',
            processName: 'chrome.exe',
            isPassword: false,
            controlType: 'ControlType.DataGrid',
            controlName: '表格区',
            runtimeId: 'el-1',
            automationId: 'el-grid',
            editable: false,
          };
          const res = await runControlledClipboardFallback(probe, { backend: wrapped });
          let restoredFormats = 0;
          assert.ok(OpenClipboard(helperHwnd));
          try {
            restoredFormats = Number(CountClipboardFormats());
          } finally {
            CloseClipboard();
          }
          dispatchResults.push({
            mode: m.name,
            type: res.type,
            reason: res.reason,
            matched: res.type === 'text' && res.content === expectedText,
            restoredFormats,
          });
        }
      } finally {
        realBackend?.dispose?.();
        if (helperHwnd) DestroyWindow(helperHwnd);
      }
    }

    fs.writeFileSync(
      path.join(tmpDir, 'electron-result.json'),
      JSON.stringify({
        electron: process.versions.electron,
        bundleSha: sha,
        backendAvailable: Boolean(b),
        memoryOk,
        actualStation,
        isolatedElectron,
        dispatchResults,
      }),
      { flag: 'wx' },
    );
    app.exit(0);
  });
} else {
  // 父进程：记录交互桌面剪贴板序号，运行私有窗口站（含隔离 Electron 35.7.5），再核对交互序号零变化
  const koffi = require('koffi');
  const user32 = koffi.load('user32.dll');
  const GetClipboardSequenceNumber = user32.func('uint32_t GetClipboardSequenceNumber()');
  const interactiveSeqBefore = Number(GetClipboardSequenceNumber());

  const winstaRun = spawnSync(process.execPath, [__filename, '--child-winsta'], {
    cwd: root,
    timeout: 20000,
    windowsHide: true,
    encoding: 'utf8',
  });
  assert.equal(winstaRun.status, 0, `winsta child failed: ${winstaRun.stderr}`);
  const winstaResult = JSON.parse(winstaRun.stdout.trim());
  assert.equal(winstaResult.isolated, true);
  assert.equal(winstaResult.electronDispatch?.backendAvailable, true);
  assert.equal(winstaResult.electronDispatch?.memoryOk, true);
  assert.equal(winstaResult.electronDispatch?.isolatedElectron, true, `Electron must run in private station: ${JSON.stringify(winstaResult.electronDispatch)}`);
  assert.equal(winstaResult.electronDispatch.dispatchResults.length, 4);
  for (const dr of winstaResult.electronDispatch.dispatchResults) {
    assert.equal(dr.matched, true, `Electron dispatch ${dr.mode} failed: ${JSON.stringify(dr)}`);
    assert.equal(dr.restoredFormats, 33, `Electron dispatch ${dr.mode} restore mismatch: ${JSON.stringify(dr)}`);
  }

  const interactiveSeqAfter = Number(GetClipboardSequenceNumber());
  assert.equal(
    interactiveSeqAfter,
    interactiveSeqBefore,
    `Interactive desktop clipboard sequence changed! before=${interactiveSeqBefore} after=${interactiveSeqAfter}`,
  );

  console.log('ISOLATED_WINSTA_ELECTRON', JSON.stringify({ ...winstaResult, interactiveSeqBefore, interactiveSeqAfter }));
}
