import fs from 'node:fs/promises';
import { DELETE_QUESTION, withdrawal, type DesktopOperation } from './withdrawal';
import { constants as fsConstants } from 'node:fs';
import path from 'node:path';
import type { DeskReply } from '../../../src/shared/types';
import { isSensitiveFilePath, MAX_SELECTION_TEXT_CHARS, type SelectionResult } from './selection-types';

export interface FileStatLike {
  isFile(): boolean;
  isSymbolicLink?(): boolean;
  size: number;
  dev?: number;
  ino?: number;
  mtimeMs?: number;
}

export interface SelectionFileHost {
  openPath(filePath: string): Promise<string>;
  trashItem(filePath: string): Promise<void>;
  writeClipboardText(text: string): void;
  grabSelection?: (signal?:AbortSignal) => Promise<SelectionResult>;
  copyFile?(src: string, dest: string): Promise<void>;
  readFile?(filePath: string): Promise<Buffer>;
  stat?(filePath: string): Promise<FileStatLike>;
  lstat?(filePath: string): Promise<FileStatLike>;
}

export interface SelectionActionReply extends DeskReply {
  /** 仅读取文件内容供模型总结时返回给模型，不阻断正常对话回复 */
  summaryContext?: string;
}

// Opening these via the Windows shell may execute code. Ordinary documents remain single-step.
const ACTIVE_FILE=/\.(?:exe|com|scr|msi|msp|bat|cmd|ps1|reg|lnk|url|hta|vbs|vbe|js|jse|wsf|wsh|cpl|msc|jar|appref-ms|application|docm|xlsm|pptm)$/i;
const CONFIRM_TTL_MS = 30_000;
const MAX_READ_BYTES = 2 * 1024 * 1024;
const TEXT_EXT_RE = /\.(?:txt|md|markdown|json|yaml|yml|toml|ini|cfg|conf|csv|tsv|log|xml|html|htm|css|js|jsx|ts|tsx|mjs|cjs|py|go|rs|java|c|cpp|h|hpp|sh|ps1|bat|sql)$/i;

const CONFIRM_DELETE_RE = /^(?:确认删除|确定删除|确认移入回收站|确定移入回收站|确认删掉|确定删掉|是的确认删除|对确认删除)$/;
const TARGET_OBJ = '(?:它|这个|那个|这份|那份|(?:我|我的)?(?:刚才|刚刚)?(?:选中|选好|点选|勾选)的?(?:那[个份]|这[个份])?(?:文件|文档|文本|文件夹|东西)?|这[个份些]文件|那[个份些]文件|这个文档)';
const OPEN_RE = new RegExp(`^(?:帮我|请|给我|麻烦)?(?:打开|点开)(?:一下)?${TARGET_OBJ}$`);
const COPY_PATH_RE = new RegExp(`^(?:帮我|请|给我|麻烦)?(?:复制)(?:一下)?(?:它|它的路径|这个路径|文件路径|这些路径|(?:我|我的)?选中的?路径)$`);
const COPY_FILE_RE = new RegExp(`^(?:帮我|请|给我|麻烦)?(?:复制一份|建个副本|备份一份)(?:${TARGET_OBJ})?$`);
const READ_RE = new RegExp(`^(?:帮我|请|给我|麻烦)?(?:总结|读取|读一下|概括|分析|看看)(?:一下)?(?:${TARGET_OBJ}|里面写了什么|内容)$`);
const DELETE_RE = new RegExp(`^(?:帮我|请|给我|麻烦)?(?:删掉|删除|移除|丢进回收站|移入回收站|移到回收站)(?:一下)?${TARGET_OBJ}$`);

function cleanSpeech(raw: string): string {
  return raw
    .trim()
    .replace(/[，。！？、,.!?;；\s]/g, '')
    .replace(/^(?:灵犀|灵溪|零犀|灵西|嗯|呃|那|现在)+/, '');
}

async function defaultCopyFile(src: string, dest: string): Promise<void> {
  await fs.copyFile(src, dest, fsConstants.COPYFILE_EXCL);
}

async function defaultReadFile(filePath: string): Promise<Buffer> {
  return fs.readFile(filePath);
}

async function defaultStat(filePath: string): Promise<FileStatLike> {
  return fs.lstat(filePath);
}

function normalizePathKey(p: string): string {
  return path.normalize(p.trim()).toLowerCase();
}

function samePathSet(a: string[], b: string[]): boolean {
  if (a.length !== b.length) return false;
  const setA = new Set(a.map(normalizePathKey));
  if (setA.size !== b.length) return false;
  return b.every((p) => setA.has(normalizePathKey(p)));
}

function isCompleteFileSelection(sel: SelectionResult): boolean {
  if (sel.type !== 'files' || sel.paths.length === 0) return false;
  if ((sel.skippedSensitive ?? 0) > 0) return false;
  if (sel.truncated === true) return false;
  if (typeof sel.totalSelected === 'number' && sel.totalSelected !== sel.paths.length) return false;
  return true;
}

interface PendingFileItem {
  filePath: string;
  size: number;
  dev?: number;
  ino?: number;
  mtimeMs?: number;
}

function makeCopyDest(src: string, index = 0): string {
  const dir = path.dirname(src);
  const ext = path.extname(src);
  const stem = path.basename(src, ext);
  return path.join(dir, index === 0 ? `${stem}-副本${ext}` : `${stem}-副本${index + 1}${ext}`);
}

export type SelectionJob = (()=>Promise<SelectionActionReply>) & {
  operation?:DesktopOperation;
  restoreForClarification?:()=>boolean;
};

export class SelectionFileActions {
  private activeFiles: string[] = [];
  private pendingRisk: { action:'open'|'delete'; items: PendingFileItem[]; at: number } | null = null;
  private readonly now: () => number;

  constructor(private host: SelectionFileHost, now: () => number = Date.now) {
    this.now = now;
  }

  /** 唤醒抓取到选区时更新当前会话可用的安全文件列表；新选区会清除旧的待确认删除。 */
  setSelection(selection: SelectionResult | null): void {
    this.pendingRisk = null;
    if (!selection || selection.type !== 'files') {
      this.activeFiles = [];
      return;
    }
    this.activeFiles = selection.paths.filter((p) => !isSensitiveFilePath(p));
  }

  hasPendingDelete(): boolean {
    if (this.pendingRisk?.action!=='delete') return false;
    if (this.now() - this.pendingRisk.at > CONFIRM_TTL_MS) {
      this.pendingRisk = null;
      return false;
    }
    return true;
  }

  reset(): void {
    this.activeFiles = [];
    this.pendingRisk = null;
  }

  /**
   * 同步预检当前话轮是否属于选区文件操作（含二次确认/取消删除），
   * 仅匹配到明确选区文件指令时返回异步执行器，避免影响普通对话。
   */
  match(raw: string, signal?:AbortSignal): SelectionJob | null {
    const flat = cleanSpeech(raw);
    if (!flat) return null;

    if (this.pendingRisk) {
      const pending = this.pendingRisk;
      const expired = this.now() - pending.at > CONFIRM_TTL_MS;
      if (expired) {
        this.pendingRisk = null;
      } else if (pending.action==='delete'?(!/[？?]/.test(raw) && CONFIRM_DELETE_RE.test(flat)):/^(?:确认打开|确定打开)$/.test(flat)) {
        this.pendingRisk = null;
        let submitted=false;
        const run=()=>this.executeConfirmed(pending.items,pending.action,signal,()=>{submitted=true});
        return Object.assign(run,{
          operation:pending.action,
          // The old execution is aborted. Only restore the original, expiring
          // identity snapshot, never a continuation or a previous authorization.
          restoreForClarification:()=>{
            if(pending.action!=='delete'||submitted||!signal?.aborted||!this.host.grabSelection||
               this.pendingRisk||this.now()-pending.at>CONFIRM_TTL_MS)return false;
            this.pendingRisk=pending;
            return true;
          }
        });
      } else {
        const decision=withdrawal(raw,pending.action);
        if(decision==='clarify')return async()=>({ok:false,message:DELETE_QUESTION});
        // Background speech neither confirms nor renews the original 30 s request.
        if(pending.action==='open' || decision==='cancel')this.pendingRisk = null;
        if(decision==='cancel'){
          return async () => ({ ok: true, message: pending.action==='open'?'已取消打开。':'已取消删除，文件未做任何改动。' });
        }
      }
    }

    const isDelete = DELETE_RE.test(flat);
    const isOpen = OPEN_RE.test(flat);
    const isCopyFile = COPY_FILE_RE.test(flat);
    const isCopyPath = COPY_PATH_RE.test(flat);
    const isRead = READ_RE.test(flat);
    if (!isDelete && !isOpen && !isCopyFile && !isCopyPath && !isRead) return null;

    this.pendingRisk = null; // A new file command supersedes any pending request.
    if (this.activeFiles.length === 0 && !this.host.grabSelection) return null;

    const resolveFiles = async (): Promise<{ files: string[]; error?: string }> => {
      if (this.host.grabSelection) {
        try {
          const fresh = await this.host.grabSelection(signal);
          signal?.throwIfAborted();
          if (fresh.type === 'files' && fresh.paths.length > 0) {
            this.activeFiles = fresh.paths.filter((p) => !isSensitiveFilePath(p));
            return { files: [...this.activeFiles] };
          }
          if (fresh.type === 'none' && fresh.reason === 'busy') {
            return { files: [], error: '选区正在确认中，本轮未执行操作，请稍后再试。' };
          }
          if (fresh.type === 'none' && fresh.reason === 'shell_view_unsupported') {
            this.activeFiles = [];
            return { files: [], error: '当前窗口不支持只读文件选区，为保护剪贴板未执行自动复制。' };
          }
          // 仅当焦点停留在灵犀自身窗口时才沿用会话内已核实文件目标；其余情况清空旧目标防止误操作。
          if (fresh.type === 'none' && fresh.reason === 'self_window') {
            return { files: [...this.activeFiles] };
          }
          this.activeFiles = [];
          return { files: [] };
        } catch {
          return { files: [], error: '未能确认当前选中的文件，本轮未执行操作。' };
        }
      }
      return { files: [...this.activeFiles] };
    };

    const runWithFiles = (fn: (files: string[]) => Promise<SelectionActionReply> | SelectionActionReply) => async () => {
      const { files, error } = await resolveFiles();
      if (error) {
        return { ok: false, message: error };
      }
      if (files.length === 0) {
        return { ok: false, message: '没有检测到选中的安全文件，请先点选文件后再试。' };
      }
      signal?.throwIfAborted();
      return fn(files);
    };

    if (isDelete) {
      const request=async () => {
        let targetFiles: string[] = [];
        if (this.host.grabSelection) {
          try {
            const fresh = await this.host.grabSelection(signal);
            signal?.throwIfAborted();
            if (fresh.type !== 'files' || !isCompleteFileSelection(fresh)) {
              this.activeFiles = fresh.type === 'files' ? fresh.paths.filter((p) => !isSensitiveFilePath(p)) : [];
              return { ok: false, message: '选中的文件包含敏感项、非普通文件、超出数量上限或无法完整核实，已拒绝整批删除。' };
            }
            this.activeFiles = [...fresh.paths];
            targetFiles = [...fresh.paths];
          } catch {
            return { ok: false, message: '未能核实当前选中的完整文件集合，已取消删除。' };
          }
        } else {
          targetFiles = [...this.activeFiles];
        }
        if (targetFiles.length === 0) {
          return { ok: false, message: '没有检测到选中的安全文件，请先点选文件后再试。' };
        }
        return this.requestConfirm(targetFiles,'delete',signal);
      };
      return Object.assign(request,{operation:'delete' as const});
    }
    const tag=(operation:DesktopOperation, job:SelectionJob)=>Object.assign(job,{operation});
    if (isOpen) return tag('open',runWithFiles((files) => files.some(p=>ACTIVE_FILE.test(p))
      ? this.requestConfirm(files,'open',signal) : this.executeOpen(files,signal)));
    if (isCopyFile) return tag('copy',runWithFiles((files) => this.executeCopyFile(files, signal)));
    if (isCopyPath) {
      return tag('copy',runWithFiles((files) => {
        signal?.throwIfAborted();
        this.host.writeClipboardText(files.join('\n'));
        return {
          ok: true,
          message: files.length === 1 ? `已复制文件路径：${path.basename(files[0])}` : `已复制 ${files.length} 个文件的路径到剪贴板。`,
        };
      }));
    }
    return tag('read',runWithFiles((files) => this.executeReadForSummary(files, signal)));
  }

  private async inspectFileIdentity(filePath: string): Promise<PendingFileItem | null> {
    if (isSensitiveFilePath(filePath)) return null;
    const statFn = this.host.lstat ?? this.host.stat ?? defaultStat;
    try {
      const st = await statFn(filePath);
      if (st.isSymbolicLink?.() === true) return null;
      return {
        filePath,
        size: st.size,
        dev: st.dev,
        ino: st.ino,
        mtimeMs: st.mtimeMs,
      };
    } catch {
      return null;
    }
  }

  private async requestConfirm(files: string[], action:'open'|'delete',signal?:AbortSignal): Promise<SelectionActionReply> {
    const verified: PendingFileItem[] = [];
    for (const p of files) {
      const id = await this.inspectFileIdentity(p);
      if (!id) {
        // 只要存在任一敏感项、符号链接或身份不可核实项，整批拒绝删除。
        return { ok: false, message: action==='open'?'文件或其身份未能核实，未打开。':'选中的文件包含敏感项、符号链接或无法核实身份的项目，已拒绝整批删除。' };
      }
      verified.push(id);
    }
    if (verified.length === 0) {
      return { ok: false, message: action==='open'?'文件或其身份未能核实，未打开。':'选中的文件命中安全红线、为符号链接或无法核实身份，已禁止删除操作。' };
    }
    signal?.throwIfAborted();
    this.pendingRisk = { action, items: verified, at: this.now() };
    const list = verified.map((it, i) => `${i + 1}. ${path.basename(it.filePath)}（${it.filePath}）`).join('；');
    if(action==='open')return {ok:true,message:`选中的文件可能运行程序。目标为${list}。请说「确认打开」或「取消」。`};
    return {
      ok: true,
      message: `即将移入系统回收站（不会永久删除）：${list}。请明确说「确认删除」执行，或说「取消」。`,
    };
  }

  private async executeConfirmed(expectedItems: PendingFileItem[], action:'open'|'delete',signal:AbortSignal|undefined,markSubmitted:()=>void): Promise<SelectionActionReply> {
    const expectedPaths = expectedItems.map((it) => it.filePath);
    // 二次确认前必须重新只读核对完整文件集合：过滤过、超限截断、改选、空选或无法核实一律整批拒绝。
    if (this.host.grabSelection) {
      try {
        const fresh = await this.host.grabSelection(signal);
        signal?.throwIfAborted();
        if (fresh.type !== 'files' || !isCompleteFileSelection(fresh) || !samePathSet(fresh.paths, expectedPaths)) {
          this.activeFiles = fresh.type === 'files' ? fresh.paths.filter((p) => !isSensitiveFilePath(p)) : [];
          return { ok: false, message: action==='open'?'文件或其身份未能核实，未打开。':'当前选中的文件集合已变化、含被过滤项或无法完整核实，已取消删除，未删除任何文件。' };
        }
      } catch {
        this.activeFiles = [];
        return { ok: false, message: action==='open'?'文件或其身份未能核实，未打开。':'确认删除前未能核实当前选区，已取消删除，未删除任何文件。' };
      }
    }

    // 逐项复核文件身份（敏感路径、符号链接、dev/ino/size/mtimeMs），任一项异常即中止整批删除。
    for (const expected of expectedItems) {
      const current = await this.inspectFileIdentity(expected.filePath);
      if (
        !current ||
        current.size !== expected.size ||
        (expected.dev !== undefined && current.dev !== expected.dev) ||
        (expected.ino !== undefined && current.ino !== expected.ino) ||
        (expected.mtimeMs !== undefined && current.mtimeMs !== expected.mtimeMs)
      ) {
        return { ok: false, message: action==='open'?'文件或其身份未能核实，未打开。':`文件「${path.basename(expected.filePath)}」身份已变化或无法核实，已取消删除。` };
      }
    }

    if(action==='open')return this.executeOpen(expectedPaths,signal);
    const trashed: string[] = [];
    const failed: string[] = [];
    for (const expected of expectedItems) {
      try {
        signal?.throwIfAborted();
        markSubmitted();
        await this.host.trashItem(expected.filePath);
        trashed.push(path.basename(expected.filePath));
      } catch {
        failed.push(path.basename(expected.filePath));
      }
    }
    this.activeFiles = this.activeFiles.filter((p) => !expectedPaths.some((e) => normalizePathKey(e) === normalizePathKey(p)));
    if (trashed.length === 0) {
      return { ok: false, message: `未能将文件移入回收站：${failed.join('、')}。` };
    }
    const failNote = failed.length ? `；以下文件移入失败：${failed.join('、')}` : '';
    return {
      ok: true,
      message: `已将 ${trashed.join('、')} 移入系统回收站${failNote}。`,
    };
  }

  private async executeOpen(files: string[], signal?:AbortSignal): Promise<SelectionActionReply> {
    const opened: string[] = [];
    const failed: string[] = [];
    for (const filePath of files.slice(0, 5)) {
      if (isSensitiveFilePath(filePath)) {
        failed.push(path.basename(filePath));
        continue;
      }
      signal?.throwIfAborted();
      const err = await this.host.openPath(filePath);
      if (err) failed.push(path.basename(filePath));
      else opened.push(path.basename(filePath));
    }
    if (opened.length === 0) {
      return { ok: false, message: `未能打开选中的文件：${failed.join('、')}。` };
    }
    return {
      ok: true,
      message: `已打开 ${opened.join('、')}。`,
    };
  }

  private async executeCopyFile(files: string[], signal?:AbortSignal): Promise<SelectionActionReply> {
    const copyFn = this.host.copyFile ?? defaultCopyFile;
    const copied: string[] = [];
    const failed: string[] = [];
    for (const src of files.slice(0, 5)) {
      if (isSensitiveFilePath(src)) {
        failed.push(path.basename(src));
        continue;
      }
      let created = '';
      for (let attempt = 0; attempt < 20; attempt++) {
        const dest = makeCopyDest(src, attempt);
        try {
          signal?.throwIfAborted();
          await copyFn(src, dest);
          created = path.basename(dest);
          break;
        } catch (err) {
          const code = (err as NodeJS.ErrnoException)?.code;
          if (code === 'EEXIST') continue;
          break;
        }
      }
      if (created) copied.push(created);
      else failed.push(path.basename(src));
    }
    if (copied.length === 0) {
      return { ok: false, message: `未能创建文件副本：${failed.join('、')}。` };
    }
    return { ok: true, message: `已创建副本：${copied.join('、')}。` };
  }

  private async executeReadForSummary(files: string[], signal?:AbortSignal): Promise<SelectionActionReply> {
    const readFn = this.host.readFile ?? defaultReadFile;
    const statFn = this.host.stat ?? defaultStat;
    const blocks: string[] = [];
    let remaining = MAX_SELECTION_TEXT_CHARS;

    for (const filePath of files.slice(0, 3)) {
      if (isSensitiveFilePath(filePath)) continue;
      if (!TEXT_EXT_RE.test(filePath)) continue;
      try {
        const st = await statFn(filePath);
        if (!st.isFile() || st.size > MAX_READ_BYTES) continue;
        signal?.throwIfAborted();
        const buf = await readFn(filePath);
        const text = buf.toString('utf8');
        if (!text.trim()) continue;
        const slice = text.length > remaining ? text.slice(0, remaining) + '\n（内容过长已截断）' : text;
        blocks.push(`文件：${path.basename(filePath)}（${filePath}）\n${slice}`);
        remaining -= slice.length;
        if (remaining <= 0) break;
      } catch {
        // 单个文件不可读时跳过，不阻塞主流程
      }
    }

    if (blocks.length === 0) {
      return { ok: false, message: '选中的文件不是可读取的文本文件，或文件过大无法直接总结。' };
    }
    return {
      ok: true,
      message: '已读取选中文件内容，正在为你总结。',
      summaryContext: `【以下为用户选中的本地文件内容，仅限本轮总结参考】\n${blocks.join('\n\n')}\n【文件内容结束】`,
    };
  }
}
