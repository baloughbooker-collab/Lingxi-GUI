import { createHash } from 'node:crypto';
import path from 'node:path';
import { createRequire } from 'node:module';

/** 最小前台窗口身份：仅 HWND + PID + 进程创建时刻（64 位 FILETIME 十进制串），不含标题/进程名/位置。 */
export interface WindowIdentity {
  hwnd: number;
  pid: number;
  createdAt: string;
  // Only opaque local keys cross this boundary. Never store the caption.
  documentId?: string|number;
  focusHwnd?: number;
  pageId?: string|number;
  selectionId?: string|number;
}

export type WindowIdentityProvider = () => WindowIdentity | null | Promise<WindowIdentity | null>;

const CREATED_AT_RE = /^[1-9]\d{0,21}$/;
const PROCESS_QUERY_LIMITED_INFORMATION = 0x1000;

export function isValidWindowIdentity(value: unknown): value is WindowIdentity {
  if (!value || typeof value !== 'object') return false;
  const v = value as Record<string, unknown>;
  return (
    typeof v.hwnd === 'number' &&
    Number.isSafeInteger(v.hwnd) &&
    v.hwnd > 0 &&
    typeof v.pid === 'number' &&
    Number.isSafeInteger(v.pid) &&
    v.pid > 0 &&
    typeof v.createdAt === 'string' &&
    CREATED_AT_RE.test(v.createdAt)
  );
}

export function isSameWindowIdentity(
  a: WindowIdentity | null | undefined,
  b: WindowIdentity | null | undefined,
): boolean {
  if (!isValidWindowIdentity(a) || !isValidWindowIdentity(b)) return false;
  return a.hwnd === b.hwnd && a.pid === b.pid && a.createdAt === b.createdAt &&
    a.documentId === b.documentId && a.focusHwnd === b.focusHwnd && a.pageId === b.pageId && a.selectionId === b.selectionId;
}

function loadKoffiModule(): any {
  const base =
    typeof __filename === 'string' && __filename
      ? __filename
      : path.join(process.cwd(), 'package.json');
  const req = createRequire(base);
  return req('koffi');
}

/**
 * 复用现有 Koffi 绑定仅读取最小 Win32 元数据（HWND + PID + GetProcessTimes 创建时刻）。
 * 文档标题仅在本地即时生成摘要，不记录原文。任何环节无法确认一律 fail-closed 返回 null。
 */
export function createWin32WindowIdentityProvider(options?: {
  getForegroundHwnd?: () => number;
}): WindowIdentityProvider {
  if (process.platform !== 'win32') {
    return () => null;
  }
  try {
    const koffi = loadKoffiModule();
    const user32 = koffi.load('user32.dll');
    const kernel32 = koffi.load('kernel32.dll');

    const caption = user32.func('int GetWindowTextW(uintptr_t hwnd, _Out_ uint8_t *buffer, int size)');
    const GetForegroundWindow = user32.func('uintptr_t GetForegroundWindow()') as () => number;
    const GetWindowThreadProcessId = user32.func(
      'uint32_t GetWindowThreadProcessId(uintptr_t hWnd, _Out_ uint32_t *pid)',
    ) as (h: number, out: Uint32Array) => number;
    const OpenProcess = kernel32.func(
      'void *OpenProcess(uint32_t dwDesiredAccess, int bInheritHandle, uint32_t dwProcessId)',
    ) as (access: number, inherit: number, pid: number) => unknown;
    const GetProcessTimes = kernel32.func(
      'int GetProcessTimes(void *hProcess, _Out_ uint8_t *lpCreationTime, _Out_ uint8_t *lpExitTime, _Out_ uint8_t *lpKernelTime, _Out_ uint8_t *lpUserTime)',
    ) as (
      hProc: unknown,
      ct: Uint8Array,
      et: Uint8Array,
      kt: Uint8Array,
      ut: Uint8Array,
    ) => number;
    const CloseHandle = kernel32.func('int CloseHandle(void *hObject)') as (h: unknown) => number;

    // GUITHREADINFO is 8 bytes + six handles + a RECT. Only keep hwndFocus.
    const ptr=process.arch==='ia32'?4:8;
    const info=Buffer.alloc(24+6*ptr);
    const gui=user32.func('int GetGUIThreadInfo(uint32_t tid, _Inout_ uint8_t *info)');
    const pidBuf = new Uint32Array(1);
    const ctBuf = Buffer.alloc(8);
    const etBuf = Buffer.alloc(8);
    const ktBuf = Buffer.alloc(8);
    const utBuf = Buffer.alloc(8);
    const ctView = new Uint8Array(ctBuf.buffer, ctBuf.byteOffset, 8);
    const etView = new Uint8Array(etBuf.buffer, etBuf.byteOffset, 8);
    const ktView = new Uint8Array(ktBuf.buffer, ktBuf.byteOffset, 8);
    const utView = new Uint8Array(utBuf.buffer, utBuf.byteOffset, 8);
    const resolveHwnd = options?.getForegroundHwnd ?? (() => Number(GetForegroundWindow()));

    return (): WindowIdentity | null => {
      try {
        const hwnd = Number(resolveHwnd());
        if (!Number.isSafeInteger(hwnd) || hwnd <= 0) return null;
        pidBuf[0] = 0;
        const thread=GetWindowThreadProcessId(hwnd, pidBuf);
        const pid = pidBuf[0] >>> 0;
        if (!pid) return null;
        const hProc = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, pid);
        if (!hProc) return null;
        try {
          ctBuf.fill(0);
          const ok = GetProcessTimes(hProc, ctView, etView, ktView, utView);
          if (!ok) return null;
          const lo = BigInt(ctBuf.readUInt32LE(0));
          const hi = BigInt(ctBuf.readUInt32LE(4));
          const ticks = (hi << 32n) | lo;
          if (ticks <= 0n) return null;
          const identity: WindowIdentity = {
            hwnd,
            pid,
            createdAt: ticks.toString(),
          };
          // A tab switch can keep both HWNDs. Ignore unsaved markers and avoid
          // applying changing chat counters or playback captions to document reads.
          const buf=Buffer.alloc(2048);
          const n=caption(hwnd,buf,1024);
          const name=buf.toString('utf16le',0,n*2).trim().replace(/^[*●•]\s*|\s*[*●•]$/g,'');
          if(/\.(?:docx?|pptx?|xlsx?|pdf|md|txt|csv|rtf|odt)(?:\s|$|[*·—-])/i.test(name))
            identity.documentId=createHash('sha256').update(name).digest('hex');
          info.writeUInt32LE(info.length,0);
          if(thread && gui(thread,info)){
            const focus=ptr===4?info.readUInt32LE(12):Number(info.readBigUInt64LE(16));
            if(Number.isSafeInteger(focus)&&focus>0)identity.focusHwnd=focus;
          }
          return isValidWindowIdentity(identity) ? identity : null;
        } finally {
          CloseHandle(hProc);
        }
      } catch {
        return null;
      }
    };
  } catch {
    return () => null;
  }
}

let cachedDefaultProvider: WindowIdentityProvider | null = null;

export function getDefaultWindowIdentityProvider(): WindowIdentityProvider {
  if (!cachedDefaultProvider) {
    cachedDefaultProvider = createWin32WindowIdentityProvider();
  }
  return cachedDefaultProvider;
}
