import { spawn, spawnSync, execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export type Brain = 'codex' | 'agy';
export type BrainSource = 'config' | 'env' | 'path' | 'fallback';
export type Phase = 'plan' | 'execute' | 'review';
export interface ResolveBrainOptions {
  platform?: NodeJS.Platform;
  configPath?: string;
  env?: NodeJS.ProcessEnv;
  exists?: (filePath: string) => boolean;
  isFile?: (filePath: string) => boolean;
  readdir?: (dirPath: string) => string[];
  statMtime?: (filePath: string) => number;
}
const TRAILING_SEP_RE = /[\\/]+$/;
function unwrapPath(raw?: string): string {
  const s = (raw || '').trim();
  if (s.length >= 2 && ((s.startsWith('"') && s.endsWith('"')) || (s.startsWith("'") && s.endsWith("'")))) {
    return s.slice(1, -1).trim();
  }
  return s;
}
export type Invoke = (
  brain: Brain,
  phase: Phase,
  cwd: string,
  prompt: string,
  signal: AbortSignal,
  trace?: (line: string) => void,
  onOutput?: () => void,
  configPath?: string,
) => Promise<string>;

export function resolveBrainExecutable(brain: Brain, opts?: ResolveBrainOptions): { path?: string; source?: BrainSource } {
  const platform = opts?.platform ?? process.platform;
  const env = opts?.env ?? process.env;
  const exists = opts?.exists ?? fs.existsSync;
  const checkFile = (candidate: string): boolean => {
    if (opts?.isFile) return Boolean(exists(candidate) && opts.isFile(candidate));
    if (opts?.exists) return Boolean(exists(candidate));
    try {
      return fs.statSync(candidate).isFile();
    } catch {
      return false;
    }
  };
  const readdir = opts?.readdir ?? ((d: string) => fs.readdirSync(d));
  const statMtime = opts?.statMtime ?? ((f: string) => fs.statSync(f).mtimeMs);

  const cfgOverride = unwrapPath(opts?.configPath);
  if (cfgOverride && checkFile(cfgOverride)) {
    return { path: cfgOverride, source: 'config' };
  }

  const envKey = brain === 'codex' ? 'CODEX_PATH' : 'AGY_PATH';
  const envOverride = unwrapPath(env[envKey]);
  if (envOverride && checkFile(envOverride)) {
    return { path: envOverride, source: 'env' };
  }

  if (platform !== 'win32') return { path: brain, source: 'path' };

  const seenDirs = new Set<string>();
  const pathDirs: string[] = [];
  for (const rawDir of (env.PATH ?? '').split(';')) {
    const d = unwrapPath(rawDir);
    if (!d || !path.isAbsolute(d)) continue;
    const key = d.replace(TRAILING_SEP_RE, '').toLowerCase();
    if (seenDirs.has(key)) continue;
    seenDirs.add(key);
    pathDirs.push(d);
  }
  for (const d of pathDirs) {
    for (const ext of ['.exe', '.cmd']) {
      const candidate = path.join(d, brain + ext);
      if (checkFile(candidate)) return { path: candidate, source: 'path' };
    }
  }

  const local = env.LOCALAPPDATA || '';
  const appData = env.APPDATA || '';
  const home = env.USERPROFILE || '';
  const fallbacks: string[] = [];

  if (brain === 'agy') {
    if (local) fallbacks.push(path.join(local, 'agy', 'bin', 'agy.exe'));
  } else {
    if (local) {
      const bin = path.join(local, 'OpenAI', 'Codex', 'bin');
      if (exists(bin)) {
        try {
          const withHost: string[] = [];
          const withoutHost: string[] = [];
          const subdirs = readdir(bin)
            .map((s) => path.join(bin, s))
            .sort((a, b) => statMtime(b) - statMtime(a));
          for (const d of subdirs) {
            const candidate = path.join(d, 'codex.exe');
            if (checkFile(path.join(d, 'codex-code-mode-host.exe'))) withHost.push(candidate);
            else withoutHost.push(candidate);
          }
          fallbacks.push(...withHost, ...withoutHost);
        } catch {}
      }
    }
    if (home) fallbacks.push(path.join(home, '.codex', '.sandbox-bin', 'codex.exe'));
    if (appData) {
      fallbacks.push(
        path.join(
          appData,
          'npm',
          'node_modules',
          '@agentclientprotocol',
          'codex-acp',
          'node_modules',
          '@openai',
          'codex-win32-x64',
          'vendor',
          'x86_64-pc-windows-msvc',
          'bin',
          'codex.exe',
        ),
        path.join(
          appData,
          'npm',
          'node_modules',
          '@agentclientprotocol',
          'codex-acp',
          'node_modules',
          '.bin',
          'codex.cmd',
        ),
      );
    }
  }

  for (const candidate of fallbacks) {
    if (checkFile(candidate)) return { path: candidate, source: 'fallback' };
  }
  return {};
}

export function executable(brain: Brain, configPath?: string): string | undefined {
  return resolveBrainExecutable(brain, { configPath }).path;
}

export const invoke: Invoke = async (brain, phase, cwd, prompt, signal, trace, onOutput, configPath) => {
  signal.throwIfAborted();
  const exe = executable(brain, configPath);
  if (!exe) throw Error('找不到 ' + brain + ' CLI');
  const write = phase === 'execute';
  const codex = brain === 'codex';
  const args = codex
    ? ['exec', '--skip-git-repo-check', '--sandbox', write ? 'workspace-write' : 'read-only', '-']
    : ['-p', prompt, '--mode', write ? 'accept-edits' : 'plan', '--output-format', 'stream-json'];
  return new Promise((resolve, reject) => {
    const deadline = AbortSignal.timeout((write ? 60 : 10) * 60_000);
    const child = spawn(exe, args, { cwd, windowsHide: true });
    // Abort is a request. Wait for both the owned process and its tree shutdown.
    const abort=AbortSignal.any([signal,deadline]);
    let termination: Promise<boolean>|undefined;
    let stopReason='';
    const stop=(reason:string)=>{
      if(termination)return;
      stopReason=reason;
      if(!child.pid || child.exitCode!=null || child.signalCode!=null){
        termination=Promise.resolve(true);
      }else if(process.platform==='win32'){
        const pid=child.pid;
        termination=new Promise<boolean>(done=>{
          execFile(path.join(process.env.SystemRoot||'C:/Windows','System32','taskkill.exe'),
            ['/PID',String(pid),'/T','/F'],{windowsHide:true,timeout:8000},error=>{
              if(error && child.exitCode==null && child.signalCode==null) child.kill();
              done(!error);
            });
        });
      }else termination=Promise.resolve(child.kill());
    };
    const onAbort=()=>stop(deadline.aborted?'主脑响应超时，请核对当前进度':'已请求停止');
    abort.addEventListener('abort',onAbort,{once:true});
    let output = '';
    let lastOutput: number|undefined;
    child.once('spawn', () => trace?.(phase + ' · PID ' + child.pid));
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk) => {
      if(termination)return;
      if(chunk.trim() && (lastOutput===undefined || Date.now()-lastOutput>=30000)){
        lastOutput=Date.now();
        onOutput?.();
      }
      output += chunk;
      if (output.length > 8_000_000) {
        stop('主脑输出过长，已请求停止');
        output='';
      }
    });
    child.stderr.resume();
    child.stdin.on('error', () => {}); // 提前退出时由 close 统一处理
    child.stdin.end(codex ? prompt : undefined);
    child.once('error', err => {
      if(!child.pid){abort.removeEventListener('abort',onAbort);reject(err)}
    });
    child.once('close', async (code) => {
      abort.removeEventListener('abort',onAbort);
      if(termination){
        if(!await termination)return reject(Object.assign(Error('进程树停止未获确认，请检查残留任务'),{name:'StopUnconfirmed'}));
        return reject(Error(stopReason));
      }
      trace?.(phase + ' · 退出码 ' + (code ?? '未返回'));
      if (codex && code !== 0)
        return reject(Error(brain + ' 执行失败，请检查 CLI 登录、额度与项目权限（退出码 ' + code + '）'));
      if (codex && output.trim()) return resolve(output.trim());
      for (const line of output.trim().split(/\r?\n/).reverse()) {
        try {
          const item = JSON.parse(line);
          if ((item.event ?? item.type) !== 'result') continue;
          if (item.result?.denied_actions?.length)
            return reject(Error('反重力有操作未获授权，已暂停。请核对项目权限与已产生的改动。'));
          if (item.is_error || (item.result?.status && item.result.status.toUpperCase() !== 'SUCCESS')) {
            const reason = item.result?.error?.message ?? item.result?.error ?? item.result?.status ?? '未完成';
            if (/credits balance|insufficient.*credit/i.test(String(reason)))
              return reject(Error('反重力额度不足，已暂停。可等额度恢复，或亲自在报告里重新选主脑。'));
            return reject(Error('反重力未完成本次请求 · ' + String(reason).slice(0, 160)));
          }
          if (code !== 0) break;
          const result = item.result?.response ?? item.result;
          if (typeof result === 'object' && result && !Array.isArray(result) && ('own' in result || 'pass' in result))
            return resolve(JSON.stringify(result));
          if (typeof result === 'string' && result.trim()) return resolve(result.trim());
          break;
        } catch {
          /* 忽略非事件行 */
        }
      }
      reject(Error(brain + ' 没有返回可用结果，退出码 ' + code + '。请先检查目录是否已有改动。'));
    });
  });
};

export type CodexThreadActivity = 'idle' | 'busy' | 'archived' | 'unknown';

export interface CodexQueueResult {
  ok: boolean;
  status: 'queued' | 'queued_unconfirmed' | 'deferred' | 'archived' | 'failed';
  messageId?: string;
  activity: CodexThreadActivity;
  error?: string;
}

const CODEX_THREAD_ID_RE = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i;

export function isValidCodexThreadId(threadId?: string): threadId is string {
  return typeof threadId === 'string' && CODEX_THREAD_ID_RE.test(threadId.trim());
}

/**
 * Read-only check of Codex Desktop thread activity from `%CODEX_HOME%\state_*.sqlite`
 * and its rollout JSONL tail (mirrors `docs/collaboration/notify-ops.cjs`).
 * Never writes to Codex storage or returns conversation content.
 */
export function inspectCodexThreadActivity(
  threadId: string,
  opts?: { codexHome?: string },
): CodexThreadActivity {
  const id = (threadId || '').trim();
  if (!isValidCodexThreadId(id)) return 'unknown';
  const home = opts?.codexHome || process.env.CODEX_HOME || path.join(os.homedir(), '.codex');
  let db: { prepare: (sql: string) => { get: (arg: string) => { rollout_path?: string; archived?: number } | undefined }; close: () => void } | undefined;
  let fd: number | undefined;
  try {
    const sqlite = require('node:sqlite') as {
      DatabaseSync?: new (file: string, options: { readOnly?: boolean; timeout?: number }) => typeof db;
    };
    if (!sqlite?.DatabaseSync) return 'unknown';
    const file = fs
      .readdirSync(home)
      .filter((f) => /^state_\d+\.sqlite$/.test(f))
      .sort((a, b) => parseInt(b.slice(6), 10) - parseInt(a.slice(6), 10))[0];
    if (!file) return 'unknown';
    db = new sqlite.DatabaseSync(path.join(home, file), { readOnly: true, timeout: 150 });
    const row = db!.prepare('SELECT rollout_path, archived FROM threads WHERE id = ?').get(id);
    if (!row || row.archived) return row ? 'archived' : 'unknown';
    if (!row.rollout_path) return 'unknown';
    const name = fs.realpathSync.native(row.rollout_path);
    const sessionsDir = fs.realpathSync.native(path.join(home, 'sessions'));
    const base = path.basename(name);
    if (
      !name.startsWith(sessionsDir + path.sep) ||
      !new RegExp(`-${id}(?:_[a-f0-9-]+)?\\.jsonl$`, 'i').test(base)
    ) {
      return 'unknown';
    }
    fd = fs.openSync(name, 'r');
    const size = fs.fstatSync(fd).size;
    const block = Buffer.alloc(65536);
    for (let end = size; end > 0 && size - end < 16 * 1024 * 1024; ) {
      const start = Math.max(0, end - block.length);
      const n = fs.readSync(fd, block, 0, end - start, start);
      if (n !== end - start) return 'unknown';
      for (let j = n - 1; j >= 0; j--) {
        if (j ? block[j - 1] !== 10 : start !== 0) continue;
        if (block[j] !== 123) continue;
        const prefix = block.toString('utf8', j, Math.min(j + 200, n));
        const tag = /^\{"timestamp":"[^"]+",(?:"ordinal":\d+,)?"type":"event_msg","payload":\{"type":"(task_started|task_complete|turn_aborted)"/.exec(
          prefix,
        );
        if (tag) return tag[1] === 'task_started' ? 'busy' : 'idle';
      }
      if (!start) break;
      end = start + 200;
    }
  } catch {
    /* Degrade to unknown without touching Codex state. */
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
    try {
      db?.close();
    } catch {
      /* ignore close error */
    }
  }
  return 'unknown';
}

export function formatCodexQueueMessage(params: {
  taskId: string;
  phase?: Phase;
  projectPath?: string;
  instruction?: string;
}): string {
  const header = [
    `【灵犀调度中心 · 看板通知】`,
    `工单编号：${params.taskId}`,
    params.phase ? `阶段：${params.phase}` : '',
    params.projectPath ? `项目目录：${params.projectPath}` : '',
  ]
    .filter(Boolean)
    .join('\n');
  const body = (params.instruction || '').trim().slice(0, 600);
  return body ? `${header}\n摘要：${body}` : header;
}

export function queueCodexDesktopMessage(opts: {
  threadId: string;
  message: string;
  configPath?: string;
  codexHome?: string;
  timeoutMs?: number;
  forceIfBusy?: boolean;
  resolveExe?: typeof resolveBrainExecutable;
  inspectActivity?: (threadId: string, opts?: { codexHome?: string }) => CodexThreadActivity;
  spawnFn?: typeof spawnSync;
}): CodexQueueResult {
  const threadId = (opts.threadId || '').trim();
  if (!isValidCodexThreadId(threadId)) {
    return { ok: false, status: 'failed', activity: 'unknown', error: '无效的 Codex 线程 ID' };
  }
  const inspect = opts.inspectActivity ?? inspectCodexThreadActivity;
  const activity = inspect(threadId, { codexHome: opts.codexHome });
  if (activity === 'archived') {
    return { ok: false, status: 'archived', activity, error: '目标 Codex 对话已归档' };
  }
  if (activity === 'busy' && !opts.forceIfBusy) {
    return { ok: false, status: 'deferred', activity, error: '目标 Codex 对话正忙，已暂缓入队' };
  }
  const resolveExe = opts.resolveExe ?? resolveBrainExecutable;
  const exe = resolveExe('codex', { configPath: opts.configPath }).path;
  if (!exe) {
    return { ok: false, status: 'failed', activity, error: '找不到 Codex CLI' };
  }
  const runSpawn = opts.spawnFn ?? spawnSync;
  let r: ReturnType<typeof spawnSync>;
  try {
    r = runSpawn(exe, ['queue', '--thread', threadId, '--message', opts.message, '--resume'], {
      windowsHide: true,
      encoding: 'utf8',
      timeout: opts.timeoutMs ?? 5000,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
  } catch (err) {
    return {
      ok: false,
      status: 'failed',
      activity,
      error: err instanceof Error ? err.message : String(err),
    };
  }
  const out = `${String(r.stdout ?? '')}\n${String(r.stderr ?? '')}`;
  if (r.status === 0 && !r.error) {
    const unconfirmed = /warning|could not resume/i.test(out);
    const messageId = out
      .match(/[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}/gi)
      ?.find((v) => v.toLowerCase() !== threadId.toLowerCase());
    return {
      ok: true,
      status: unconfirmed ? 'queued_unconfirmed' : 'queued',
      messageId,
      activity,
    };
  }
  return {
    ok: false,
    status: 'failed',
    activity,
    error: r.error?.message || out.trim().slice(0, 200) || `codex queue 退出码 ${r.status ?? '未知'}`,
  };
}
