import fs from 'node:fs';
import path from 'node:path';
import { isSensitiveFilePath, type SelectionResult } from './selection-types';

export const MAX_FOLDER_INSPECT = 30;
const INVALID_FILE_ATTRIBUTES = 0xffffffff;
const FILE_ATTRIBUTE_HIDDEN = 0x2;
const FILE_ATTRIBUTE_SYSTEM = 0x4;
const FILE_ATTRIBUTE_REPARSE_POINT = 0x400;
const DRIVE_REMOVABLE = 2;
const DRIVE_FIXED = 3;
const SKIP_SYSTEM_NAME_RE = /^(?:\.|desktop\.ini$|thumbs\.db$|\$recycle\.bin$|system volume information$|pagefile\.sys$|hiberfil\.sys$|swapfile\.sys$)/i;

export interface FolderChildEntry {
  name: string;
  kind: 'file' | 'folder';
}

export type FolderChildrenStatus =
  | 'ok'
  | 'empty'
  | 'all_filtered'
  | 'not_directory'
  | 'multi_or_unknown'
  | 'sensitive_or_unsafe'
  | 'reparse_or_link'
  | 'permission_denied'
  | 'aborted'
  | 'error';

export interface FolderChildrenResult {
  status: FolderChildrenStatus;
  entries: FolderChildEntry[];
  truncated: boolean;
  filteredCount: number;
}

export interface FolderReadOptions {
  maxInspect?: number;
  /** 仅用于离线测试注入属性/盘符探测替身；缺省调用 Windows kernel32。 */
  getFileAttributes?: (p: string) => number | null;
  getDriveType?: (rootPath: string) => number | null;
}

interface WinFsApi {
  getFileAttributes: (p: string) => number | null;
  getDriveType: (rootPath: string) => number | null;
}

let cachedWinFsApi: WinFsApi | null | undefined;
function loadWinFsApi(): WinFsApi | null {
  if (process.platform !== 'win32') return null;
  if (cachedWinFsApi !== undefined) return cachedWinFsApi;
  try {
    const koffiName = 'koffi';
    const koffi = require(koffiName) as { load: (lib: string) => { func: (sig: string) => (p: string) => number } };
    const kernel32 = koffi.load('kernel32.dll');
    const rawAttr = kernel32.func('uint32 __stdcall GetFileAttributesW(str16 lpFileName)');
    const rawDrive = kernel32.func('uint32 __stdcall GetDriveTypeW(str16 lpRootPathName)');
    cachedWinFsApi = {
      getFileAttributes: (p: string) => {
        try {
          const v = rawAttr(p);
          return v === INVALID_FILE_ATTRIBUTES ? null : v >>> 0;
        } catch {
          return null;
        }
      },
      getDriveType: (rootPath: string) => {
        try {
          return rawDrive(rootPath) >>> 0;
        } catch {
          return null;
        }
      },
    };
  } catch {
    cachedWinFsApi = null;
  }
  return cachedWinFsApi;
}

function normalizeWinPath(p: string): string {
  return path.resolve(p).replace(/\//g, '\\').replace(/\\+$/, '').toLowerCase();
}

function isLocalNonRootDrivePath(raw: string): boolean {
  const trimmed = (raw || '').trim();
  if (!trimmed || trimmed.startsWith('\\\\') || trimmed.startsWith('//')) return false;
  if (!/^[A-Za-z]:[\\/]/.test(trimmed) || trimmed.slice(2).includes(':')) return false;
  const resolved = path.resolve(trimmed);
  const root = path.parse(resolved).root;
  return normalizeWinPath(resolved) !== normalizeWinPath(root);
}

async function checkChain(
  resolved: string,
  getAttrs: (p: string) => number | null,
): Promise<'ok' | 'reparse' | 'unsafe' | 'not_found' | 'denied'> {
  const root = path.parse(resolved).root;
  const rel = resolved.slice(root.length);
  const parts = rel.split(/[\\/]+/).filter(Boolean);
  let cur = root;
  for (const part of parts) {
    cur = path.join(cur, part);
    try {
      const st = await fs.promises.lstat(cur);
      if (st.isSymbolicLink()) return 'reparse';
    } catch (err) {
      const code = (err as NodeJS.ErrnoException)?.code;
      if (code === 'EACCES' || code === 'EPERM') return 'denied';
      return 'not_found';
    }
    if (process.platform === 'win32') {
      const attrs = getAttrs(cur);
      // Fail-closed：Windows 下任何祖先或目标属性无法核实时一律拒绝，绝不当成普通目录。
      if (attrs === null) return 'unsafe';
      if ((attrs & FILE_ATTRIBUTE_REPARSE_POINT) !== 0) return 'reparse';
      if ((attrs & (FILE_ATTRIBUTE_HIDDEN | FILE_ATTRIBUTE_SYSTEM)) !== 0) return 'unsafe';
    }
  }
  try {
    const real = await fs.promises.realpath(resolved);
    if (normalizeWinPath(real) !== normalizeWinPath(resolved)) return 'reparse';
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    if (code === 'EACCES' || code === 'EPERM') return 'denied';
    return 'not_found';
  }
  return 'ok';
}

function sanitizeEntryName(name: string): string {
  return name.replace(/[\r\n\t\x00-\x1f]/g, ' ').trim().slice(0, 64);
}

/**
 * 仅对当前 Shell 选中的唯一安全本地普通文件夹做一次有界顶层枚举（不递归、不读文件内容、不写盘）。
 */
export async function readSelectedFolderChildren(
  sel: SelectionResult,
  signal?: AbortSignal,
  options?: FolderReadOptions,
): Promise<FolderChildrenResult> {
  const empty = (status: FolderChildrenStatus, filteredCount = 0): FolderChildrenResult => ({
    status,
    entries: [],
    truncated: false,
    filteredCount,
  });
  if (signal?.aborted) return empty('aborted');
  if (
    sel.type !== 'files' ||
    sel.totalSelected !== 1 ||
    sel.paths.length !== 1 ||
    sel.skippedSensitive !== 0 ||
    sel.truncated === true
  ) {
    return empty('multi_or_unknown');
  }
  const rawPath = sel.paths[0] || '';
  if (!isLocalNonRootDrivePath(rawPath)) return empty('sensitive_or_unsafe');
  const resolved = path.resolve(rawPath);
  if (isSensitiveFilePath(resolved)) return empty('sensitive_or_unsafe');

  const winApi = loadWinFsApi();
  const getAttrs = options?.getFileAttributes ?? winApi?.getFileAttributes ?? (() => null);
  const getDrive = options?.getDriveType ?? winApi?.getDriveType ?? (() => null);

  // 文件系统探测前先校验盘符映射类型，排除网络盘（DRIVE_REMOTE=4）与未知类型。
  if (process.platform === 'win32') {
    const driveRoot = path.parse(resolved).root;
    const driveType = getDrive(driveRoot);
    if (driveType !== DRIVE_FIXED && driveType !== DRIVE_REMOVABLE) {
      return empty('sensitive_or_unsafe');
    }
    if (!options?.getFileAttributes && !winApi) {
      return empty('sensitive_or_unsafe');
    }
  }

  const chain = await checkChain(resolved, getAttrs);
  if (signal?.aborted) return empty('aborted');
  if (chain === 'reparse') return empty('reparse_or_link');
  if (chain === 'unsafe') return empty('sensitive_or_unsafe');
  if (chain === 'denied') return empty('permission_denied');
  if (chain === 'not_found') return empty('error');

  let stat: fs.Stats;
  try {
    stat = await fs.promises.lstat(resolved);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    return empty(code === 'EACCES' || code === 'EPERM' ? 'permission_denied' : 'error');
  }
  if (stat.isSymbolicLink()) return empty('reparse_or_link');
  if (!stat.isDirectory()) return empty('not_directory');

  const maxInspect = Math.max(1, Math.min(options?.maxInspect ?? MAX_FOLDER_INSPECT, MAX_FOLDER_INSPECT));
  let dir: fs.Dir | null = null;
  try {
    dir = await fs.promises.opendir(resolved);
    const entries: FolderChildEntry[] = [];
    let inspected = 0;
    let filteredCount = 0;
    let truncated = false;

    while (true) {
      if (signal?.aborted) return empty('aborted');
      const dirent = await dir.read();
      if (!dirent) break;
      if (inspected >= maxInspect) {
        truncated = true;
        break;
      }
      inspected += 1;

      const name = dirent.name || '';
      if (!name || SKIP_SYSTEM_NAME_RE.test(name) || dirent.isSymbolicLink()) {
        filteredCount += 1;
        continue;
      }
      const childPath = path.join(resolved, name);
      if (isSensitiveFilePath(childPath)) {
        filteredCount += 1;
        continue;
      }
      if (process.platform === 'win32') {
        const attrs = getAttrs(childPath);
        // Fail-closed：条目属性无法核实时一律拒绝输出，绝不当成普通可见项。
        if (attrs === null || (attrs & (FILE_ATTRIBUTE_HIDDEN | FILE_ATTRIBUTE_SYSTEM | FILE_ATTRIBUTE_REPARSE_POINT)) !== 0) {
          filteredCount += 1;
          continue;
        }
      }
      const safeName = sanitizeEntryName(name);
      if (!safeName) {
        filteredCount += 1;
        continue;
      }
      entries.push({ name: safeName, kind: dirent.isDirectory() ? 'folder' : 'file' });
    }

    if (signal?.aborted) return empty('aborted');
    if (inspected === 0) return empty('empty');
    if (entries.length === 0) return { status: 'all_filtered', entries: [], truncated, filteredCount };
    return { status: 'ok', entries, truncated, filteredCount };
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    return empty(code === 'EACCES' || code === 'EPERM' ? 'permission_denied' : 'error');
  } finally {
    if (dir) {
      try {
        await dir.close();
      } catch {
        // ignore close error
      }
    }
  }
}

const MAX_SPOKEN_FOLDER_ITEMS = 6;
const MAX_SPOKEN_FOLDER_ITEMS_CHARS = 120;

function formatFolderEntry(entry: FolderChildEntry): string {
  return `${entry.name}（${entry.kind === 'folder' ? '文件夹' : '文件'}）`;
}

/** 构造仅限本机朗读的目录清单文案（禁止输出父路径、原始错误或将截断后的已列数说成总数；aborted 返回空串保持静默）。 */
export function buildLocalFolderChildrenSpeech(res: FolderChildrenResult): string {
  switch (res.status) {
    case 'ok': {
      const totalReadable = res.entries.length;
      const filterNote = res.filteredCount > 0 ? '另有部分条目未能安全确认，已跳过。' : '';

      const spoken: string[] = [];
      let spokenLen = 0;
      const maxCount = Math.min(totalReadable, MAX_SPOKEN_FOLDER_ITEMS);
      for (let i = 0; i < maxCount; i++) {
        const formatted = formatFolderEntry(res.entries[i]!);
        const addedLen = formatted.length + (spoken.length > 0 ? 1 : 0);
        if (spoken.length > 0 && spokenLen + addedLen > MAX_SPOKEN_FOLDER_ITEMS_CHARS) break;
        spoken.push(formatted);
        spokenLen += addedLen;
      }
      const items = spoken.join('、');

      if (res.truncated) {
        const lead =
          spoken.length < totalReadable
            ? `当前选中文件夹条目较多，只检查了前 ${MAX_FOLDER_INSPECT} 项，其中已确认可读 ${totalReadable} 项，按顺序先读前 ${spoken.length} 项：${items}，其余未展开。`
            : `当前选中文件夹条目较多，只检查了前 ${MAX_FOLDER_INSPECT} 项，其中已确认可读 ${totalReadable} 项：${items}，其余未展开。`;
        return `${lead}${filterNote}`;
      }

      if (spoken.length === totalReadable) {
        return `当前选中文件夹顶层有 ${totalReadable} 项：${items}。${filterNote}`;
      }
      const omitted = totalReadable - spoken.length;
      return `当前选中文件夹已确认有 ${totalReadable} 项可读条目，按顺序先读前 ${spoken.length} 项：${items}，其余 ${omitted} 项已省略。${filterNote}`;
    }
    case 'empty':
      return '当前选中的文件夹是空的。';
    case 'all_filtered':
      return res.truncated
        ? '当前选中文件夹前几批条目均未能安全确认，未列出可朗读内容。'
        : '当前选中文件夹里没有可安全确认并朗读的普通条目。';
    case 'aborted':
      return '';
    case 'not_directory':
      return '当前选中的不是文件夹，无法列出目录内容。';
    case 'multi_or_unknown':
      return '请只单独选中一个普通文件夹后再查看里面有什么。';
    case 'reparse_or_link':
      return '当前选中目标包含符号链接或跳转目录，为保护安全未读取目录内容。';
    case 'sensitive_or_unsafe':
      return '当前选中的目录属于受保护、隐藏、网络盘或属性无法核实的位置，为保护隐私未读取目录内容。';
    case 'permission_denied':
      return '没有权限读取这个文件夹的内容。';
    default:
      return '暂时无法读取当前选中文件夹的内容，请确认后重试。';
  }
}
