import { execFile } from 'node:child_process';
import { createRequire } from 'node:module';
import { promisify } from 'node:util';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { isSensitiveFilePath } from './selection-types';
import { isPrivateSelection } from './selection-privacy';

const execFileAsync = promisify(execFile);
const MAX_DOC_BYTES = 2 * 1024 * 1024, MAX_CHARS = 4000, DIR_HOT_MS = 1500;
const HOME = os.homedir(), DEF_DESKTOP = path.join(HOME, 'Desktop'), DEF_DOWNLOADS = path.join(HOME, 'Downloads'), DEF_DOCUMENTS = path.join(HOME, 'Documents');
const TEXT_EXTS = new Set(['.txt','.md','.markdown','.json','.csv','.log','.xml','.yaml','.yml','.ini','.cfg','.ts','.tsx','.js','.jsx','.mjs','.cjs','.py','.html','.css','.sql','.sh']);
const PROTECTED = new Set(['explorer','dwm','csrss','winlogon','lsass','svchost','system','services','smss','wininit','taskmgr','lingxi','lingxi-agi','electron','conhost']);
const CLOSE_ALIASES: Record<string, string[]> = {
  '浏览器':['chrome','msedge','firefox'],'谷歌浏览器':['chrome'],chrome:['chrome'],'chrome浏览器':['chrome'],edge:['msedge'],'edge浏览器':['msedge'],
  '微信':['wechat','weixin'],qq:['qq','qqnt'],'记事本':['notepad'],'计算器':['calculatorapp','calc'],'画图':['mspaint'],word:['winword'],excel:['excel'],wps:['wps','et','wpp'],workbuddy:['workbuddy'],
};
const XML_ENT: Record<string, string> = { amp:'&', lt:'<', gt:'>', quot:'"', apos:"'" };
export const HIGH_RISK_CLICK_RE = /支付|付款|下单|购买|转账|删除|卸载|注销|授权|提交订单|确认发送|清空|格式化|立即购买|确认支付|去结算|pay\b|checkout|purchase|delete|uninstall|transfer/i;

const normUi = (s: string) => s.replace(/[\s，,。！？!?“"”'‘’《》【】()（）·\-_>:：]+/g, '').toLowerCase();
const electronMod = (): typeof import('electron') | null => { try { const m = 'electron'; return require(m) as typeof import('electron'); } catch { return null; } };
const rundllOpen = (t: string) => execFileAsync(path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'rundll32.exe'), ['url.dll,FileProtocolHandler', t], { timeout: 5000, windowsHide: true });

function indexChar(byChar: Map<string, number[]>, text: string, idx: number): void {
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (text.indexOf(ch) !== i) continue;
    const b = byChar.get(ch); if (b) b.push(idx); else byChar.set(ch, [idx]);
  }
}

function collectCharHits(byChar: Map<string, number[]>, uniq: string[], counts: Uint16Array): number[] {
  const touched: number[] = [];
  for (let u = 0; u < uniq.length; u++) {
    const list = byChar.get(uniq[u]);
    if (!list) continue;
    for (let i = 0; i < list.length; i++) {
      const id = list[i];
      if (counts[id] === 0) touched.push(id);
      counts[id]++;
    }
  }
  return touched;
}

const decodeDocxXml = (xml: string) => xml
  .replace(/<\/w:p>|<w:br[^>]*\/>/g, '\n').replace(/<w:tab\/>/g, '\t').replace(/<[^>]+>/g, '')
  .replace(/&(?:(amp|lt|gt|quot|apos)|#(\d+)|#x([0-9a-f]+));/gi, (_, k?: string, d?: string, h?: string) =>
    k ? (XML_ENT[k.toLowerCase()] ?? '') : String.fromCodePoint(d ? parseInt(d, 10) : parseInt(h!, 16)))
  .replace(/\n{3,}/g, '\n\n').trim();

function inflateEntry(buf: Buffer, off: number, method: number, comp: number): string {
  if (off + 30 > buf.length || buf.readUInt32LE(off) !== 0x04034b50) return '';
  const dataOff = off + 30 + buf.readUInt16LE(off + 26) + buf.readUInt16LE(off + 28);
  if (dataOff > buf.length) return '';
  const raw = comp > 0 ? buf.subarray(dataOff, dataOff + comp) : buf.subarray(dataOff);
  const xmlBuf = method === 0 ? raw : method === 8 ? zlib.inflateRawSync(raw) : null;
  return xmlBuf ? decodeDocxXml(xmlBuf.toString('utf8')) : '';
}

export function extractDocxText(buf: Buffer): string {
  for (let i = buf.length - 22; i >= Math.max(0, buf.length - 65557); i--) {
    if (buf.readUInt32LE(i) !== 0x06054b50) continue;
    const cdEnd = Math.min(buf.length, buf.readUInt32LE(i + 16) + buf.readUInt32LE(i + 12));
    for (let p = buf.readUInt32LE(i + 16); p + 46 <= cdEnd && buf.readUInt32LE(p) === 0x02014b50;) {
      const nLen = buf.readUInt16LE(p + 28);
      if (buf.subarray(p + 46, p + 46 + nLen).toString('utf8') === 'word/document.xml')
        return inflateEntry(buf, buf.readUInt32LE(p + 42), buf.readUInt16LE(p + 10), buf.readUInt32LE(p + 20));
      p += 46 + nLen + buf.readUInt16LE(p + 30) + buf.readUInt16LE(p + 32);
    }
    return '';
  }
  for (let o = 0; o + 30 <= buf.length && buf.readUInt32LE(o) === 0x04034b50;) {
    const nLen = buf.readUInt16LE(o + 26), comp = buf.readUInt32LE(o + 18);
    if (buf.subarray(o + 30, o + 30 + nLen).toString('utf8') === 'word/document.xml') return inflateEntry(buf, o, buf.readUInt16LE(o + 8), comp);
    o = comp > 0 ? o + 30 + nLen + buf.readUInt16LE(o + 28) + comp : buf.length;
  }
  return '';
}

export function readSelectedFilePreview(filePath: string, maxChars = MAX_CHARS): { text: string; truncated: boolean } | null {
  try {
    const ext = path.extname(filePath || '').toLowerCase();
    if (!filePath || isSensitiveFilePath(filePath) || (!TEXT_EXTS.has(ext) && ext !== '.docx')) return null;
    const st = fs.statSync(filePath);
    if (!st.isFile() || st.size <= 0 || st.size > MAX_DOC_BYTES) return null;
    const rawBuf = fs.readFileSync(filePath);
    let text = ext === '.docx' ? extractDocxText(rawBuf) : rawBuf.toString('utf8');
    if (ext !== '.docx' && text.includes('\uFFFD')) { try { text = new TextDecoder('gb18030').decode(rawBuf); } catch {} }
    const trimmed = text.replace(/^\uFEFF/, '').trim();
    if (!trimmed || isPrivateSelection(trimmed)) return null;
    return { text: trimmed.length > maxChars ? trimmed.slice(0, maxChars) : trimmed, truncated: trimmed.length > maxChars };
  } catch { return null; }
}

export async function openInDefaultBrowser(urlHref: string, openExternalImpl?: (u: string) => Promise<void>): Promise<{ ok: boolean; error?: string }> {
  if (!/^https:\/\/[^\s"'<>]+$/i.test(urlHref)) return { ok: false, error: '仅支持打开安全的 HTTPS 网址。' };
  try {
    const fn = openExternalImpl ?? electronMod()?.shell?.openExternal;
    if (typeof fn === 'function') await fn(urlHref); else await rundllOpen(urlHref);
    return { ok: true };
  } catch (e) { return { ok: false, error: e instanceof Error ? e.message : '未能拉起默认浏览器。' }; }
}

const SHELL_CLASSES = new Set([
  'Progman',
  'WorkerW',
  'Shell_TrayWnd',
  'Shell_SecondaryTrayWnd',
  'NotifyIconOverflowWindow',
  'TaskListThumbnailWnd',
]);

export function isShellSurface(fg: { procName?: string; className?: string; title?: string }): boolean {
  const cls = fg.className || '';
  if (SHELL_CLASSES.has(cls)) return true;
  if (fg.procName === 'explorer' && cls !== 'CabinetWClass' && !(fg.title || '').trim()) return true;
  return false;
}

export interface CandidateWindow {
  hwnd: number;
  pid: number;
  procName: string;
  className: string;
  title: string;
}

export interface SelectionAnchorHit {
  hwnd: number;
  pid: number;
  editable: boolean;
  hasSelection: boolean;
}

export type ControlBackend = 'win32_edit' | 'uia';
export type WindowBackendInfo = { backend: 'win32_edit'; editHwnd: number } | { backend: 'uia'; editHwnd?: undefined };

const CHROMIUM_CLASSES = new Set(['Chrome_WidgetWin_1', 'Chrome_WidgetWin_0']);
const WIN32_EDIT_CLASSES = ['Edit', 'RichEditD2DPT', 'RICHEDIT50W', 'RICHEDIT20W', 'RichEdit20A'] as const;
const EM_GETSEL = 0x00b0;
const EM_SETSEL = 0x00b1;
const WM_GETTEXT = 0x000d;
const WM_GETTEXTLENGTH = 0x000e;
const VK_RIGHT = 0x27;

export async function collapseSelectionForInsert(opts: {
  backend: ControlBackend;
  editHwnd?: number;
  source: 'selection_anchor' | 'last_external';
  beforeSel?: { start: number; end: number; selectedLen: number } | null;
  setEditSel?: (editHwnd: number, start: number, end: number) => void;
  sendRightKey?: () => boolean;
  sleep?: (ms: number) => Promise<void>;
}): Promise<void> {
  if (opts.backend === 'win32_edit' && opts.editHwnd && opts.editHwnd > 0 && opts.beforeSel && opts.beforeSel.selectedLen > 0) {
    const fn = opts.setEditSel ?? ((h: number, s: number, e: number) => getWin32()?.setEditSel(h, s, e));
    fn(opts.editHwnd, opts.beforeSel.end, opts.beforeSel.end);
    return;
  }
  if (opts.backend === 'uia' && opts.source === 'selection_anchor') {
    const sendRight = opts.sendRightKey ?? (() => getWin32()?.sendKey(VK_RIGHT) ?? false);
    const sleep = opts.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
    if (sendRight()) await sleep(30);
  }
}

export function shouldBlockEmptyReplace(opts: {
  backend: ControlBackend;
  editHwnd?: number;
  beforeSelLen?: number;
}): boolean {
  return opts.backend === 'win32_edit' && (opts.editHwnd ?? 0) > 0 && opts.beforeSelLen === 0;
}

export function sliceSelectedText(fullText: string, start: number, end: number, maxChars = MAX_CHARS): string {
  if (!fullText || !(end > start)) return '';
  const s = Math.max(0, Math.min(start, fullText.length));
  const e = Math.max(s, Math.min(end, fullText.length));
  if (e <= s) return '';
  const slice = fullText.slice(s, e);
  return maxChars > 0 && slice.length > maxChars ? slice.slice(0, maxChars) : slice;
}

export function readWin32EditSelectedText(
  editHwnd: number,
  maxChars = MAX_CHARS,
  preSel?: { start: number; end: number; selectedLen: number },
): { text: string; truncated: boolean; start: number; end: number } | null {
  if (!editHwnd || editHwnd <= 0) return null;
  const w32 = getWin32();
  if (!w32) return null;
  const sel = preSel ?? w32.getEditSel(editHwnd);
  if (!sel || sel.selectedLen <= 0) return null;
  const full = w32.getEditText(editHwnd);
  if (full === null) return null;
  const rawLen = Math.max(0, Math.min(sel.end, full.length) - Math.max(0, sel.start));
  const text = sliceSelectedText(full, sel.start, sel.end, maxChars);
  if (!text) return null;
  return { text, truncated: rawLen > maxChars, start: sel.start, end: sel.end };
}

export function findWin32EditSelectionAnchor(
  candidates: CandidateWindow[],
  lastExternalHwnd: number,
): { cand: CandidateWindow; editHwnd: number; sel: { start: number; end: number; selectedLen: number } } | null {
  let first: { cand: CandidateWindow; editHwnd: number; sel: { start: number; end: number; selectedLen: number } } | null = null;
  for (const cand of candidates) {
    const info = classifyWindowBackend(cand.hwnd, cand.className);
    if (info.backend !== 'win32_edit') continue;
    const sel = probeWin32EditSelection(info.editHwnd);
    if (!sel || sel.selectedLen <= 0) continue;
    const hit = { cand, editHwnd: info.editHwnd, sel };
    if (cand.hwnd === lastExternalHwnd) return hit;
    if (!first) first = hit;
  }
  return first;
}

const backendCache = new Map<number, { cls: string; info: WindowBackendInfo; at: number }>();
const BACKEND_CACHE_TTL_MS = 3000;

export function classifyWindowBackend(
  hwnd: number,
  className: string,
  findChildImpl?: (parentHwnd: number, childClass: string) => number,
): WindowBackendInfo {
  if (!hwnd || hwnd <= 0) return { backend: 'uia' };
  const clsKey = className || '';
  if (CHROMIUM_CLASSES.has(clsKey)) return { backend: 'uia' };
  if (!findChildImpl) {
    const now = Date.now();
    const hit = backendCache.get(hwnd);
    if (hit && hit.cls === clsKey && now - hit.at < BACKEND_CACHE_TTL_MS) return hit.info;
    const findChild = (h: number, cls: string) => getWin32()?.findChild(h, cls) ?? 0;
    let info: WindowBackendInfo = { backend: 'uia' };
    for (const cls of WIN32_EDIT_CLASSES) {
      const childHwnd = findChild(hwnd, cls);
      if (childHwnd > 0) { info = { backend: 'win32_edit', editHwnd: childHwnd }; break; }
    }
    if (backendCache.size >= 128) backendCache.clear();
    backendCache.set(hwnd, { cls: clsKey, info, at: now });
    return info;
  }
  for (const cls of WIN32_EDIT_CLASSES) {
    const childHwnd = findChildImpl(hwnd, cls);
    if (childHwnd > 0) return { backend: 'win32_edit', editHwnd: childHwnd };
  }
  return { backend: 'uia' };
}

export function probeWin32EditSelection(editHwnd: number): { start: number; end: number; selectedLen: number } | null {
  if (!editHwnd || editHwnd <= 0) return null;
  return getWin32()?.getEditSel(editHwnd) ?? null;
}

export function readWin32EditTextLength(editHwnd: number): number | null {
  if (!editHwnd || editHwnd <= 0) return null;
  return getWin32()?.getEditTextLen(editHwnd) ?? null;
}

export function verifyWin32EditPaste(opts: {
  beforeLen: number;
  afterLen: number;
  beforeSelLen: number;
  afterSelLen: number;
  cleanedLen: number;
}): boolean {
  if (opts.afterLen !== opts.beforeLen) return true;
  if (opts.beforeSelLen > 0 && opts.afterSelLen === 0) return true;
  if (opts.cleanedLen > 0 && opts.beforeSelLen === opts.cleanedLen && opts.afterSelLen !== opts.beforeSelLen) return true;
  return false;
}

export async function resolveAnchorsByCapability(opts: {
  candidates: CandidateWindow[];
  lastExternalHwnd: number;
  classify?: (hwnd: number, className: string) => WindowBackendInfo;
  probeWin32Sel?: (editHwnd: number) => { start: number; end: number; selectedLen: number } | null;
  probeUiaAnchors?: (cands: CandidateWindow[]) => Promise<SelectionAnchorHit[]>;
}): Promise<{ hwnd: number; source: 'selection_anchor' | 'last_external'; backend: ControlBackend; editHwnd?: number; beforeSelLen?: number }> {
  const classify = opts.classify ?? classifyWindowBackend;
  const probeWin32 = opts.probeWin32Sel ?? probeWin32EditSelection;
  const infoMap = new Map<number, WindowBackendInfo>();
  const anchors: SelectionAnchorHit[] = [];
  const selLenMap = new Map<number, number>();
  const uiaCands: CandidateWindow[] = [];

  for (const c of opts.candidates) {
    const info = classify(c.hwnd, c.className);
    infoMap.set(c.hwnd, info);
    if (info.backend === 'win32_edit') {
      const sel = probeWin32(info.editHwnd);
      if (sel && sel.selectedLen > 0) {
        anchors.push({ hwnd: c.hwnd, pid: c.pid, editable: true, hasSelection: true });
        selLenMap.set(c.hwnd, sel.selectedLen);
      }
    } else {
      uiaCands.push(c);
    }
  }

  if (uiaCands.length > 0 && opts.probeUiaAnchors) {
    const uiaHits = await opts.probeUiaAnchors(uiaCands);
    for (const h of uiaHits) anchors.push(h);
  }

  const picked = resolveReplaceTarget({
    candidates: opts.candidates,
    lastExternalHwnd: opts.lastExternalHwnd,
    anchors,
  });
  const pickedInfo = infoMap.get(picked.hwnd) ?? { backend: 'uia' as const };
  return {
    hwnd: picked.hwnd,
    source: picked.source,
    backend: pickedInfo.backend,
    editHwnd: pickedInfo.backend === 'win32_edit' ? pickedInfo.editHwnd : undefined,
    beforeSelLen: selLenMap.get(picked.hwnd),
  };
}

export interface ReplaceDiagRow {
  procName: string;
  className: string;
  hwnd: number;
  fgSetOk: boolean | null;
  source: 'selection_anchor' | 'last_external';
  backend: ControlBackend;
  prevLen: number;
  cleanedLen: number;
  verified: boolean | null;
}

let lastReplacedHwnd = 0;
let lastReplacedBackend: ControlBackend | null = null;
let lastReplacedVerified: boolean | null | undefined = undefined;

export function resolveReplaceTarget(opts: {
  candidates: CandidateWindow[];
  lastExternalHwnd: number;
  anchors: SelectionAnchorHit[];
}): { hwnd: number; source: 'selection_anchor' | 'last_external' } {
  const liveEditable = opts.anchors.filter((a) => a.editable && a.hasSelection && a.hwnd > 0);
  if (liveEditable.length > 0) {
    const exactLast = liveEditable.find((a) => a.hwnd === opts.lastExternalHwnd);
    if (exactLast) return { hwnd: exactLast.hwnd, source: 'selection_anchor' };
    const zMap = new Map(opts.candidates.map((c, idx) => [c.hwnd, idx]));
    liveEditable.sort((a, b) => (zMap.get(a.hwnd) ?? Number.MAX_SAFE_INTEGER) - (zMap.get(b.hwnd) ?? Number.MAX_SAFE_INTEGER));
    return { hwnd: liveEditable[0].hwnd, source: 'selection_anchor' };
  }
  return { hwnd: opts.lastExternalHwnd > 0 ? opts.lastExternalHwnd : 0, source: 'last_external' };
}

export function hasUndoAnchor(): boolean {
  return lastReplacedHwnd > 0;
}

export function resolveUndoTarget(candidates: CandidateWindow[], _lastExternalHwnd: number): number {
  if (lastReplacedHwnd > 0 && candidates.some((c) => c.hwnd === lastReplacedHwnd && !isShellSurface(c))) {
    return lastReplacedHwnd;
  }
  return 0;
}

type Win32Ops = {
  sendCtrl: (vk: number) => boolean;
  sendKey: (vk: number) => boolean;
  setForeground: (hwnd: number) => boolean;
  closeMatching: (targets: string[], label: string) => number;
  getForeground: () => { pid: number; window_id: number; procName: string; className?: string; title?: string } | null;
  listCandidates: (selfPid: number, maxCount: number) => CandidateWindow[];
  findChild: (parentHwnd: number, childClass: string) => number;
  getEditSel: (editHwnd: number) => { start: number; end: number; selectedLen: number } | null;
  setEditSel: (editHwnd: number, start: number, end: number) => void;
  getEditTextLen: (editHwnd: number) => number | null;
  getEditText: (editHwnd: number) => string | null;
};
let cachedWin32: Win32Ops | null | undefined;
function assertRealInputAllowed(action: string): void {
  if (process.env.LINGXI_TEST_NO_REAL_INPUT === '1') {
    throw new Error(`[test-guard] real Win32 ${action} blocked in test mode`);
  }
}
function getWin32(): Win32Ops | null {
  if (cachedWin32 !== undefined) return cachedWin32;
  if (process.platform !== 'win32' || process.arch !== 'x64') return (cachedWin32 = null);
  try {
    const koffi = createRequire(path.join(process.cwd(), 'package.json'))('koffi') as typeof import('koffi');
    const u32 = koffi.load('user32.dll'), k32 = koffi.load('kernel32.dll');
    const SendInput = u32.func('uint32_t SendInput(uint32_t, uint8_t *, int)') as (n: number, b: Uint8Array, s: number) => number;
    const GetForegroundWindow = u32.func('uintptr_t GetForegroundWindow()') as () => number;
    const SetForegroundWindow = u32.func('int SetForegroundWindow(uintptr_t)') as (h: number) => number;
    const EnumWindows = u32.func('int EnumWindows(void *, intptr_t)') as (cb: unknown, lp: number) => number;
    const IsWindowVisible = u32.func('int IsWindowVisible(uintptr_t)') as (h: number) => number;
    const GetWindowTextW = u32.func('int GetWindowTextW(uintptr_t, uint16_t *, int)') as (h: number, b: Uint16Array, n: number) => number;
    const GetClassNameW = u32.func('int GetClassNameW(uintptr_t, uint16_t *, int)') as (h: number, b: Uint16Array, n: number) => number;
    const FindWindowExW = u32.func('uintptr_t FindWindowExW(uintptr_t, uintptr_t, str16, str16)') as (p: number, a: number, c: string | null, t: string | null) => number;
    const SendMessageSel = u32.func('uintptr_t SendMessageW(uintptr_t, uint32_t, uint32_t *, uint32_t *)') as (h: number, m: number, w: Uint32Array, l: Uint32Array) => number;
    const SendMessageLen = u32.func('intptr_t SendMessageW(uintptr_t, uint32_t, uintptr_t, intptr_t)') as (h: number, m: number, w: number, l: number) => number;
    const SendMessageText = u32.func('intptr_t SendMessageW(uintptr_t, uint32_t, uintptr_t, uint16_t *)') as (h: number, m: number, w: number, l: Uint16Array) => number;
    const GetWindowThreadProcessId = u32.func('uint32_t GetWindowThreadProcessId(uintptr_t, uint32_t *)') as (h: number, p: Uint32Array) => number;
    const PostMessageW = u32.func('int PostMessageW(uintptr_t, uint32_t, uintptr_t, intptr_t)') as (h: number, m: number, w: number, l: number) => number;
    const OpenProcess = k32.func('uintptr_t OpenProcess(uint32_t, int, uint32_t)') as (a: number, i: number, p: number) => number;
    const QueryFullProcessImageNameW = k32.func('int QueryFullProcessImageNameW(uintptr_t, uint32_t, uint16_t *, uint32_t *)') as (h: number, f: number, b: Uint16Array, n: Uint32Array) => number;
    const CloseHandle = k32.func('int CloseHandle(uintptr_t)') as (h: number) => number;
    const EnumProto = koffi.proto('int __stdcall (uintptr_t, intptr_t)');
    const titleBuf = new Uint16Array(256), classBuf = new Uint16Array(128), pathBuf = new Uint16Array(260), pidOut = new Uint32Array(1), szOut = new Uint32Array(1);
    const selStart = new Uint32Array(1), selEnd = new Uint32Array(1);
    const procCache = new Map<number, { name: string; at: number }>();
    const utf16 = (b: Uint16Array, n: number) => n > 0 ? Buffer.from(b.buffer, 0, n * 2).toString('utf16le') : '';
    const procNameOf = (pid: number) => {
      const now = Date.now();
      const cached = procCache.get(pid);
      if (cached && now - cached.at < 10_000) return cached.name;
      const h = Number(OpenProcess(0x1000, 0, pid));
      if (!h) return '';
      try {
        szOut[0] = 260;
        const name = QueryFullProcessImageNameW(h, 0, pathBuf, szOut) ? path.basename(utf16(pathBuf, szOut[0]), '.exe').toLowerCase() : '';
        if (procCache.size >= 256) procCache.clear();
        procCache.set(pid, { name, at: now });
        return name;
      } finally { CloseHandle(h); }
    };
    return (cachedWin32 = {
      sendCtrl: (vk) => {
        assertRealInputAllowed(`SendInput Ctrl+0x${vk.toString(16)}`);
        const buf = Buffer.alloc(160);
        [[0x11, 0], [vk, 0], [vk, 2], [0x11, 2]].forEach(([k, f], i) => { buf.writeUInt32LE(1, i * 40); buf.writeUInt16LE(k, i * 40 + 8); buf.writeUInt32LE(f, i * 40 + 12); });
        return Number(SendInput(4, new Uint8Array(buf.buffer, buf.byteOffset, 160), 40)) === 4;
      },
      sendKey: (vk) => {
        assertRealInputAllowed(`SendInput Key 0x${vk.toString(16)}`);
        const buf = Buffer.alloc(80);
        [[vk, 0], [vk, 2]].forEach(([k, f], i) => { buf.writeUInt32LE(1, i * 40); buf.writeUInt16LE(k, i * 40 + 8); buf.writeUInt32LE(f, i * 40 + 12); });
        return Number(SendInput(2, new Uint8Array(buf.buffer, buf.byteOffset, 80), 40)) === 2;
      },
      setForeground: (hwnd) => {
        assertRealInputAllowed('SetForegroundWindow');
        return hwnd > 0 && Number(SetForegroundWindow(hwnd)) !== 0;
      },
      closeMatching: (targets, label) => {
        assertRealInputAllowed('WM_CLOSE');
        let closed = 0;
        const cb = koffi.register((hwnd: number) => {
          const tLen = IsWindowVisible(hwnd) ? GetWindowTextW(hwnd, titleBuf, 256) : 0;
          if (tLen <= 0) return 1;
          GetWindowThreadProcessId(hwnd, pidOut);
          const pn = procNameOf(pidOut[0]);
          if (!pn || PROTECTED.has(pn)) return 1;
          const wt = utf16(titleBuf, tLen).toLowerCase();
          if (targets.some((t) => pn === t || pn.includes(t) || wt.includes(t)) || (label && wt.includes(label))) if (PostMessageW(hwnd, 0x0010, 0, 0)) closed++;
          return 1;
        }, koffi.pointer(EnumProto));
        try { EnumWindows(cb, 0); } finally { koffi.unregister(cb); }
        return closed;
      },
      getForeground: () => {
        const hwnd = Number(GetForegroundWindow()) || 0;
        if (!hwnd) return null;
        GetWindowThreadProcessId(hwnd, pidOut);
        if (pidOut[0] <= 0) return null;
        const className = utf16(classBuf, GetClassNameW(hwnd, classBuf, 128));
        const title = utf16(titleBuf, GetWindowTextW(hwnd, titleBuf, 256));
        return { pid: pidOut[0], window_id: hwnd, procName: procNameOf(pidOut[0]), className, title };
      },
      listCandidates: (selfPid, maxCount) => {
        const out: CandidateWindow[] = [];
        const cap = Math.max(1, maxCount || 12);
        const cb = koffi.register((hwnd: number) => {
          if (out.length >= cap) return 0;
          if (!IsWindowVisible(hwnd)) return 1;
          GetWindowThreadProcessId(hwnd, pidOut);
          const pid = pidOut[0];
          if (pid <= 0 || pid === selfPid) return 1;
          const className = utf16(classBuf, GetClassNameW(hwnd, classBuf, 128));
          if (SHELL_CLASSES.has(className)) return 1;
          const tLen = GetWindowTextW(hwnd, titleBuf, 256);
          if (tLen <= 0) return 1;
          const title = utf16(titleBuf, tLen);
          if (!title.trim()) return 1;
          const pn = procNameOf(pid);
          if (!pn || isShellSurface({ procName: pn, className, title })) return 1;
          out.push({ hwnd: Number(hwnd), pid, procName: pn, className, title });
          return 1;
        }, koffi.pointer(EnumProto));
        try { EnumWindows(cb, 0); } finally { koffi.unregister(cb); }
        return out;
      },
      findChild: (parentHwnd, childClass) => {
        try { return Number(FindWindowExW(parentHwnd, 0, childClass, null)) || 0; } catch { return 0; }
      },
      getEditSel: (editHwnd) => {
        try {
          selStart[0] = 0; selEnd[0] = 0;
          SendMessageSel(editHwnd, EM_GETSEL, selStart, selEnd);
          const start = selStart[0], end = selEnd[0];
          return { start, end, selectedLen: end > start ? end - start : 0 };
        } catch { return null; }
      },
      setEditSel: (editHwnd, start, end) => {
        try { SendMessageLen(editHwnd, EM_SETSEL, start, end); } catch {}
      },
      getEditTextLen: (editHwnd) => {
        try { return Number(SendMessageLen(editHwnd, WM_GETTEXTLENGTH, 0, 0)); } catch { return null; }
      },
      getEditText: (editHwnd) => {
        try {
          const len = Number(SendMessageLen(editHwnd, WM_GETTEXTLENGTH, 0, 0));
          if (!Number.isFinite(len) || len < 0 || len > MAX_DOC_BYTES) return null;
          if (len === 0) return '';
          const buf = new Uint16Array(len + 1);
          const copied = Number(SendMessageText(editHwnd, WM_GETTEXT, len + 1, buf));
          if (!Number.isFinite(copied) || copied < 0) return null;
          return Buffer.from(buf.buffer, 0, Math.min(copied, len) * 2).toString('utf16le');
        } catch { return null; }
      },
    });
  } catch { return (cachedWin32 = null); }
}

export const getForegroundWindowRef = () => getWin32()?.getForeground() ?? null;
export const listCandidateWindows = (selfPid = process.pid, maxCount = 12): CandidateWindow[] =>
  getWin32()?.listCandidates(selfPid, maxCount) ?? [];

export async function closeDesktopApp(label: string): Promise<{ ok: boolean; closed: number; message: string }> {
  const key = label.replace(/\s+/g, '').toLowerCase();
  if (!key || key.length > 50) return { ok: false, closed: 0, message: '请说明要关闭的应用名称。' };
  const targets = CLOSE_ALIASES[key] ?? [key];
  if (targets.some((c) => PROTECTED.has(c))) return { ok: false, closed: 0, message: '系统核心进程不支持语音关闭。' };
  const w32 = getWin32();
  if (!w32) return { ok: false, closed: 0, message: '当前环境不支持关闭窗口。' };
  const closed = w32.closeMatching(targets, key);
  return closed > 0 ? { ok: true, closed, message: `已关闭 ${label}。` } : { ok: false, closed: 0, message: `没有找到正在运行的 ${label} 窗口。` };
}

export interface FocusDeps {
  sleep?: (ms: number) => Promise<void>;
  targetHwnd?: number;
  selfPid?: number;
  getForeground?: () => { pid: number; window_id: number; procName: string; className?: string; title?: string } | null;
  setForeground?: (hwnd: number) => boolean;
}
async function ensureExternalFocus(deps?: FocusDeps): Promise<{ fg: { pid: number; window_id: number; procName: string; className?: string; title?: string } | null; fgSetOk: boolean | null }> {
  const sleep = deps?.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const getFg = deps?.getForeground ?? (() => getWin32()?.getForeground() ?? null);
  const setFg = deps?.setForeground ?? ((h: number) => getWin32()?.setForeground(h) ?? false);
  const selfPid = deps?.selfPid ?? process.pid;
  let fgSetOk: boolean | null = null;
  if (deps?.targetHwnd && deps.targetHwnd > 0) {
    fgSetOk = Boolean(setFg(deps.targetHwnd));
    await sleep(80);
  }
  const fg = getFg();
  if (!fg || fg.window_id <= 0 || fg.pid === selfPid) return { fg: null, fgSetOk };
  if (deps?.targetHwnd && deps.targetHwnd > 0 && fg.window_id !== deps.targetHwnd) return { fg: null, fgSetOk };
  return { fg, fgSetOk };
}

export async function focusExternalForRead(
  targetHwnd: number,
  deps?: { setForeground?: (hwnd: number) => boolean; sleep?: (ms: number) => Promise<void> },
): Promise<boolean> {
  if (!targetHwnd || targetHwnd <= 0) return false;
  const setFg = deps?.setForeground ?? ((h: number) => getWin32()?.setForeground(h) ?? false);
  const sleep = deps?.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  if (!setFg(targetHwnd)) return false;
  await sleep(60);
  return true;
}

export interface ReplaceSelectionDeps extends FocusDeps {
  readClipboard: () => string;
  writeClipboard: (t: string) => void;
  sendCtrlV: () => boolean;
  source?: 'selection_anchor' | 'last_external';
  backend?: ControlBackend;
  collapseBeforePaste?: () => Promise<void> | void;
  verifyReadback?: (ctx: { hwnd: number; pid: number; procName: string; cleaned: string }) => Promise<boolean | null>;
  onDiag?: (row: ReplaceDiagRow) => void;
}
export async function replaceSelectionViaPaste(rawText: string, deps?: Partial<ReplaceSelectionDeps>): Promise<{ ok: boolean; verified?: boolean | null; message: string }> {
  const cleaned = (rawText ?? '').replace(/[\u200B-\u200D\uFEFF]/g, '').trim();
  if (!cleaned || cleaned.length > MAX_CHARS || isPrivateSelection(cleaned)) return { ok: false, message: '替换内容为空、过长或包含敏感信息，未执行修改。' };
  const clip = electronMod()?.clipboard;
  const read = deps?.readClipboard ?? (clip?.readText ? () => { assertRealInputAllowed('clipboard read'); return clip.readText(); } : undefined);
  const write = deps?.writeClipboard ?? (clip?.writeText ? (t: string) => { assertRealInputAllowed('clipboard write'); clip.writeText(t); } : undefined);
  const sendV = deps?.sendCtrlV ?? (() => { assertRealInputAllowed('SendInput Ctrl+V'); return getWin32()?.sendCtrl(0x56) ?? false; });
  const sleep = deps?.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  if (!read || !write) return { ok: false, message: '当前环境不支持自动粘贴替换。' };
  if (!deps?.sendCtrlV) assertRealInputAllowed('SendInput Ctrl+V');
  const { fg, fgSetOk } = await ensureExternalFocus(deps);
  if (!fg) return { ok: false, message: '未切回目标窗口，未修改原文字。' };
  const prev = read();
  const proc = fg.procName || 'unknown';
  const source = deps?.source ?? 'last_external';
  let verified: boolean | null = null;
  try {
    write(cleaned);
    if (typeof deps?.collapseBeforePaste === 'function') await deps.collapseBeforePaste();
    if (!sendV()) return { ok: false, message: '未能发送粘贴指令，未修改原文字。' };
    lastReplacedHwnd = fg.window_id;
    lastReplacedBackend = deps?.backend ?? 'uia';
    lastReplacedVerified = undefined;
    await sleep(250);
    if (typeof deps?.verifyReadback === 'function') {
      try {
        verified = await deps.verifyReadback({ hwnd: fg.window_id, pid: fg.pid, procName: proc, cleaned });
      } catch {
        verified = null;
      }
    }
    lastReplacedVerified = verified;
    const diagRow: ReplaceDiagRow = {
      procName: proc,
      className: fg.className || '',
      hwnd: fg.window_id,
      fgSetOk,
      source,
      backend: deps?.backend ?? 'uia',
      prevLen: prev.length,
      cleanedLen: cleaned.length,
      verified,
    };
    deps?.onDiag?.(diagRow);
    try {
      const d = electronMod()?.app?.getPath?.('userData');
      if (d) {
        fs.appendFileSync(
          path.join(d, 'text-test-diag.jsonl'),
          `${JSON.stringify({ at: Date.now(), text: 'replace_target', tool: 'replace', action: proc, ...diagRow })}\n`,
        );
      }
    } catch {}
    if (verified === true) {
      return { ok: true, verified: true, message: '已替换并核对选中的文字（可按 Ctrl+Z 撤销）。' };
    }
    if (verified === false) {
      return { ok: false, verified: false, message: `已向 ${proc} 发送粘贴指令，但文字未发生变化。` };
    }
    return { ok: true, verified: null, message: `已向 ${proc} 发送粘贴指令，未能核实文字是否已改变。` };
  } catch { return { ok: false, message: '粘贴替换异常，已恢复原剪贴板。' }; }
  finally { try { write(prev); } catch {} }
}

export async function undoLastEditViaCtrlZ(deps?: FocusDeps & { sendCtrlZ?: () => boolean; backend?: ControlBackend; requireAnchor?: boolean }): Promise<{ ok: boolean; message: string }> {
  if (deps?.requireAnchor && (lastReplacedHwnd <= 0 || (deps.targetHwnd && deps.targetHwnd !== lastReplacedHwnd))) {
    return { ok: false, message: '当前没有可撤销的灵犀修改记录，未向其他窗口发送 Ctrl+Z。' };
  }
  const { fg, fgSetOk } = await ensureExternalFocus(deps);
  if (!fg) return { ok: false, message: '未切回目标窗口，未执行撤销。' };
  const ok = (deps?.sendCtrlZ ?? (() => getWin32()?.sendCtrl(0x5a) ?? false))();
  if (!ok) return { ok: false, message: '未能发送撤销指令，请手动按 Ctrl+Z。' };
  const prevHwnd = lastReplacedHwnd;
  const prevBackend = lastReplacedBackend;
  const prevVerified = lastReplacedVerified;
  lastReplacedHwnd = 0;
  lastReplacedBackend = null;
  lastReplacedVerified = undefined;
  const proc = fg.procName || 'unknown';
  try {
    const d = electronMod()?.app?.getPath?.('userData');
    if (d) {
      fs.appendFileSync(
        path.join(d, 'text-test-diag.jsonl'),
        `${JSON.stringify({ at: Date.now(), text: 'undo_target', tool: 'undo', action: proc, hwnd: fg.window_id, className: fg.className || '', fgSetOk })}\n`,
      );
    }
  } catch {}
  const targetBackend = prevHwnd === fg.window_id && prevBackend ? prevBackend : (deps?.backend ?? classifyWindowBackend(fg.window_id, fg.className || '').backend);
  if (proc.toLowerCase() === 'editors' || targetBackend !== 'win32_edit') {
    const prefix = prevHwnd === fg.window_id && prevVerified === null ? '上一次修改未能核实；' : '';
    return { ok: true, message: `${prefix}已向 ${proc} 发送撤销指令，请核对输入框内容（部分应用可能整段撤销）。` };
  }
  return { ok: true, message: '已撤销上一步修改。' };
}

export function showHighRiskClickModal(target: string): void {
  const dlg = electronMod()?.dialog;
  if (typeof dlg?.showMessageBox === 'function') {
    void dlg.showMessageBox({
      type: 'warning', title: '灵犀安全提醒 — 请手动操作', message: `检测到「${target}」涉及高风险操作`,
      detail: '该操作可能涉及支付、付款、下单、转账、删除或授权。为保障资金与数据安全，灵犀未自动点击，请亲自核对后手动操作。',
      buttons: ['我知道了'], noLink: true,
    });
  }
}

function overlapScore(kw: string, target: string): number {
  if (!kw || !target) return 0;
  let charHits = 0;
  for (let i = 0; i < kw.length; i++) {
    const ch = kw[i];
    if (kw.indexOf(ch) !== i) continue;
    let kc = 1, tc = 0, pos = -1;
    for (let j = i + 1; j < kw.length; j++) if (kw[j] === ch) kc++;
    while ((pos = target.indexOf(ch, pos + 1)) !== -1 && tc < kc) tc++;
    charHits += tc;
  }
  const limit = Math.max(48, kw.length * 8);
  const lenPenalty = target.length > limit ? Math.max(0.5, limit / target.length) : 1;
  if (kw.length < 2) return (charHits / kw.length) * lenPenalty;
  let biHits = 0;
  for (let i = 0; i < kw.length - 1; i++) if (target.includes(kw.slice(i, i + 2))) biHits++;
  return (0.55 * (charHits / kw.length) + 0.45 * (biHits / (kw.length - 1))) * lenPenalty;
}

type FileEnt = { full: string; stemKey: string; nameKey: string };
type DirIdx = { mtimeMs: number; at: number; entries: FileEnt[]; byKey: Map<string, FileEnt[]>; byChar: Map<string, number[]>; scratch: Uint16Array };
const dirIndexCache = new Map<string, DirIdx>();

function readDirIndexed(dir: string, verifyMtime = false): { idx: DirIdx; refreshed: boolean } | null {
  if (!dir) return null;
  const now = Date.now(), cached = dirIndexCache.get(dir);
  if (!verifyMtime && cached && now - cached.at < DIR_HOT_MS) return { idx: cached, refreshed: false };
  let st: fs.Stats;
  try { st = fs.statSync(dir); } catch { dirIndexCache.delete(dir); return null; }
  if (cached && cached.mtimeMs === st.mtimeMs) { cached.at = now; return { idx: cached, refreshed: false }; }
  const entries: FileEnt[] = [], byKey = new Map<string, FileEnt[]>(), byChar = new Map<string, number[]>();
  try {
    for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
      if (ent.name.startsWith('.') || ent.name === 'desktop.ini') continue;
      const stem = ent.isDirectory() ? ent.name : ent.name.replace(/\.[^.]+$/, '');
      const item: FileEnt = { full: path.join(dir, ent.name), stemKey: normUi(stem), nameKey: normUi(ent.name) };
      const i = entries.push(item) - 1;
      for (const k of item.stemKey === item.nameKey ? [item.stemKey] : [item.stemKey, item.nameKey]) {
        const b = byKey.get(k); if (b) b.push(item); else byKey.set(k, [item]);
      }
      indexChar(byChar, item.nameKey, i);
    }
  } catch { return null; }
  const idx: DirIdx = { mtimeMs: st.mtimeMs, at: now, entries, byKey, byChar, scratch: new Uint16Array(entries.length) };
  dirIndexCache.set(dir, idx);
  return { idx, refreshed: true };
}

export async function openLocalFileOrDir(filePath: string, openPathImpl?: (p: string) => Promise<string>, skipExistsCheck = false): Promise<{ ok: boolean; message: string }> {
  if (!filePath || (!skipExistsCheck && !fs.existsSync(filePath))) return { ok: false, message: '没有找到这个文件。' };
  try {
    const fn = openPathImpl ?? electronMod()?.shell?.openPath;
    if (typeof fn === 'function') {
      const err = await fn(filePath);
      return err ? { ok: false, message: err } : { ok: true, message: `已打开 ${path.basename(filePath)}。` };
    }
    await rundllOpen(filePath);
    return { ok: true, message: `已打开 ${path.basename(filePath)}。` };
  } catch { return { ok: false, message: `未能打开 ${path.basename(filePath)}。` }; }
}

export async function findAndOpenFile(
  rawQuery: string,
  opts?: { dirs?: string[]; desktopDir?: string; openPathImpl?: (p: string) => Promise<string> },
): Promise<{ ok: boolean; path?: string; message: string }> {
  const s = rawQuery.trim(), desktop = opts?.desktopDir || DEF_DESKTOP;
  const scopeDirs = opts?.dirs ?? (
    /^(?:我的)?桌面/.test(s) ? [desktop] : /^下载/.test(s) ? [DEF_DOWNLOADS] : /^(?:我的)?文档/.test(s) ? [DEF_DOCUMENTS] : [desktop, DEF_DOWNLOADS, DEF_DOCUMENTS]
  );
  const clean = s.replace(/^(?:桌面|我的桌面|下载|下载目录|下载文件夹|文档|我的文档)(?:上|上面|里|里面)?的?/g, '')
    .replace(/(?:这个|那个|这份|那份)?(?:文件|文档|表格|文件夹)?$/g, '').trim();
  const kw = normUi(clean || s);
  if (!kw) return { ok: false, message: '请说出要打开的文件名称。' };

  const matchIndices = (indices: DirIdx[]): FileEnt | undefined => {
    for (const idx of indices) { const ex = idx.byKey.get(kw); if (ex?.length) return ex[0]; }
    const uniq = [...new Set(kw)], minChars = Math.max(1, Math.ceil(uniq.length * 0.35));
    let best: { c: FileEnt; s: number } | undefined;
    for (const idx of indices) {
      const touched = collectCharHits(idx.byChar, uniq, idx.scratch);
      for (let i = 0; i < touched.length; i++) {
        const id = touched[i], cnt = idx.scratch[id];
        idx.scratch[id] = 0;
        const c = idx.entries[id];
        if (cnt === uniq.length && (c.stemKey.includes(kw) || c.nameKey.includes(kw))) {
          for (let j = i + 1; j < touched.length; j++) idx.scratch[touched[j]] = 0;
          return c;
        }
        if (kw.length >= 2 && cnt >= minChars) {
          const sc = Math.max(overlapScore(kw, c.stemKey), overlapScore(kw, c.nameKey));
          if (sc >= 0.6 && (!best || sc > best.s)) best = { c, s: sc };
        }
      }
    }
    return best?.c;
  };
  const pass1 = scopeDirs.map((d) => readDirIndexed(d, false)).filter((x): x is { idx: DirIdx; refreshed: boolean } => !!x);
  let hit = matchIndices(pass1.map((x) => x.idx));
  if (!hit && !pass1.every((x) => x.refreshed)) {
    const pass2 = scopeDirs.map((d) => readDirIndexed(d, true)).filter((x): x is { idx: DirIdx; refreshed: boolean } => !!x);
    if (pass2.some((x) => x.refreshed)) hit = matchIndices(pass2.map((x) => x.idx));
  }
  if (!hit) return { ok: false, message: `没有找到名称匹配「${clean || rawQuery}」的文件。` };
  return { ...(await openLocalFileOrDir(hit.full, opts?.openPathImpl, true)), path: hit.full };
}
