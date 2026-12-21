/**
 * Git 实时锚点：给看板卡片拍一张「派单/结算那一刻仓库长什么样」的快照。
 *
 * 三条硬约束（T-09 P0-3）：
 * 1. 只用异步 execFile，主进程里绝不出现 execSync 跑 git；
 * 2. 每一步都有 1500ms 超时熔断，仓库再大也不会把派单主流程吊住；
 * 3. 非 Git 目录、没装 git、超时、任何报错一律静默返回 undefined，绝不抛错。
 */
import { execFile } from 'node:child_process';
import type { GitContext } from '../../../src/shared/types';

/** 单条 git 命令的超时熔断：1500ms。 */
export const GIT_TIMEOUT_MS = 1500;

/** 只读一条 git 命令，超时/报错都返回 null。 */
function runGit(cwd: string, args: string[], timeoutMs = GIT_TIMEOUT_MS): Promise<string | null> {
  return new Promise((resolve) => {
    let settled = false;
    const done = (value: string | null) => {
      if (settled) return;
      settled = true;
      resolve(value);
    };
    try {
      const child = execFile(
        'git',
        args,
        { cwd, timeout: timeoutMs, windowsHide: true, maxBuffer: 1024 * 1024, encoding: 'utf8' },
        (error, stdout) => {
          if (error) {
            done(null);
            return;
          }
          done(typeof stdout === 'string' ? stdout : '');
        },
      );
      // execFile 自带 timeout，这里再兜一层：极端情况下回调没来也不吊住调用方
      const timer = setTimeout(() => {
        try {
          child.kill();
        } catch {
          // 杀不掉就算了，回调自己会来
        }
        done(null);
      }, timeoutMs);
      timer.unref?.();
      child.once('exit', () => clearTimeout(timer));
    } catch {
      done(null);
    }
  });
}

/**
 * 抓一份 Git 指纹。非 Git 目录 / 无 git / 超时 / 报错 → undefined。
 * @param repoPath 目标仓库目录（通常是项目白名单里的 path）
 */
export async function captureGitContext(
  repoPath: string,
  timeoutMs = GIT_TIMEOUT_MS,
): Promise<GitContext | undefined> {
  const dir = typeof repoPath === 'string' ? repoPath.trim() : '';
  if (!dir) return undefined;
  try {
    // 先确认是不是仓库：不是就直接收手，不再跑后面三条命令
    const inside = await runGit(dir, ['rev-parse', '--is-inside-work-tree'], timeoutMs);
    if (!inside || inside.trim() !== 'true') return undefined;

    const [branchRaw, headRaw, statusRaw] = await Promise.all([
      runGit(dir, ['rev-parse', '--abbrev-ref', 'HEAD'], timeoutMs),
      runGit(dir, ['rev-parse', 'HEAD'], timeoutMs),
      runGit(dir, ['status', '--porcelain'], timeoutMs),
    ]);
    // 分支或 HEAD 拿不到就没有锚定意义，按「抓不到」处理
    if (branchRaw === null || headRaw === null) return undefined;

    const branch = branchRaw.trim() || 'HEAD';
    const headCommit = headRaw.trim();
    if (!headCommit) return undefined;
    const dirtyFiles =
      statusRaw === null
        ? 0
        : statusRaw
            .split(/\r?\n/)
            .map((line) => line.trim())
            .filter(Boolean).length;

    return {
      repoPath: dir,
      branch,
      headCommit,
      dirtyFiles,
      capturedAt: Date.now(),
    };
  } catch {
    return undefined;
  }
}

export type GitDriftKind = 'branch-changed' | 'head-changed' | 'dirty' | 'not-a-repo' | 'unknown';

export interface GitDrift {
  /** 需要高亮拦截的偏差；空数组表示和派单时一致，可以放心续做 */
  blockers: GitDriftKind[];
  /** 给用户看的短句，最多两条 */
  messages: string[];
  /** 当前实时指纹；非 Git 目录为 undefined */
  current: GitContext | undefined;
}

function short(commit: string): string {
  return commit.slice(0, 7);
}

/**
 * 两段式续做前的实时比对：分支变了、HEAD 前进/回退、多出未预期脏改动都要高亮。
 * 目标目录不是 Git 仓库时不算拦截，只给一句说明，由用户自己决定。
 */
export async function diffGitContext(
  baseline: GitContext | undefined,
  repoPath: string,
  timeoutMs = GIT_TIMEOUT_MS,
): Promise<GitDrift> {
  const current = await captureGitContext(repoPath, timeoutMs);
  if (!current) {
    return {
      blockers: [],
      messages: baseline ? ['目标目录现在读不到 Git 信息（可能不是仓库了），确认后仍可续做'] : [],
      current: undefined,
    };
  }
  if (!baseline) {
    // 派单时没有锚点（当时不是 Git 仓库），现在有了也不算冲突
    return { blockers: [], messages: [], current };
  }
  const blockers: GitDriftKind[] = [];
  const messages: string[] = [];
  if (baseline.branch !== current.branch) {
    blockers.push('branch-changed');
    messages.push(`分支已从 ${baseline.branch} 切到 ${current.branch}`);
  }
  if (baseline.headCommit !== current.headCommit) {
    blockers.push('head-changed');
    messages.push(`HEAD 已从 ${short(baseline.headCommit)} 变到 ${short(current.headCommit)}`);
  }
  if (current.dirtyFiles > baseline.dirtyFiles) {
    blockers.push('dirty');
    messages.push(`多出 ${current.dirtyFiles - baseline.dirtyFiles} 个未提交改动（当前 ${current.dirtyFiles} 个）`);
  }
  return { blockers, messages: messages.slice(0, 2), current };
}
