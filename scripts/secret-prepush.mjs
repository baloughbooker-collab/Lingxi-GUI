#!/usr/bin/env node
// 推送前密钥扫描：git pre-push 钩子 + 手动扫描。
//
// 灵犀是本地全能助手，本机怎么折腾都不拦；唯一红线是凭据/隐私出网。
// 指令文本上的守卫（electron/main/safety/safety-guard.ts）只认得出「明说要发出去」的说法；
// 真正守在出网口的是这里：不管是谁、用什么说法执行的 git push，待推送提交里有密钥就拦下。
//
// 用法：
//   node scripts/secret-prepush.mjs --install [仓库路径]     给仓库装上 pre-push 钩子（默认当前仓库）
//   node scripts/secret-prepush.mjs --uninstall [仓库路径]   卸载
//   node scripts/secret-prepush.mjs --scan <提交范围|分支>    手动扫描，例如 --scan origin/main..HEAD
// 确认是误报时放行：git push --no-verify
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));

function git(args, cwd = process.cwd()) {
  return execFileSync('git', args, { cwd, encoding: 'utf-8', maxBuffer: 256 * 1024 * 1024, stdio: ['ignore', 'pipe', 'inherit'] });
}

/** 只报高置信度的凭据形态：宁可漏报一个，也不能让人天天跟误报较劲。 */
const RULES = [
  { label: '私钥文件内容', re: /-----BEGIN (?:RSA |EC |DSA |OPENSSH |PGP |ENCRYPTED )?PRIVATE KEY(?: BLOCK)?-----/ },
  { label: 'API Key（sk-…）', re: /\bsk-(?:ant-)?[A-Za-z0-9_-]{20,80}\b/, needsValue: true },
  { label: 'GitHub Token', re: /\b(?:gh[pousr]_[A-Za-z0-9]{36,}|github_pat_[A-Za-z0-9_]{22,})\b/ },
  { label: '阿里云 AccessKey', re: /\bLTAI[0-9A-Za-z]{12,}\b/ },
  { label: 'AWS Access Key', re: /\bAKIA[0-9A-Z]{16}\b/ },
  { label: 'Google API Key', re: /\bAIza[0-9A-Za-z_-]{35}\b/ },
  { label: 'Slack Token', re: /\bxox[baprs]-[A-Za-z0-9-]{10,}\b/ },
  { label: 'JWT', re: /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{5,}\b/ },
  {
    label: '代码里硬编码的密钥',
    re: /\b[\w-]*(?:api[_-]?key|secret|access[_-]?key|auth[_-]?token|client[_-]?secret|password|passwd|apikey|token)[\w-]*["']?\s*[:=]\s*["']([A-Za-z0-9_+/=-]{24,})["']/i,
    needsValue: true,
  },
];

/** .env / .env.local 这类真配置；.env.example / .env.sample 模板不算。 */
const ENV_FILE = /^\.env(?:\.[\w-]+)?$/;
const ENV_TEMPLATE = /^\.env\.(?:example|sample|template|defaults?|dist|schema)$/;
const SECRET_ENV_LINE = /^[ \t]*(?:export[ \t]+)?([\w.-]*(?:KEY|SECRET|TOKEN|PASSWORD|PASSWD|CREDENTIAL|AUTH|PRIVATE)[\w.-]*)[ \t]*=[ \t]*(\S.{7,})/i;

/** 占位符、文档示例、测试假数据不算密钥。 */
function isPlaceholder(value) {
  return (
    /(xxxx|example|placeholder|sample|dummy|your[-_ ]|\*\*\*|<[^>]+>|\.\.\.|repeat|replace)/i.test(value) ||
    /^(\w)\1+$/.test(value)
  );
}

function inspect(text, file) {
  for (const rule of RULES) {
    const match = rule.re.exec(text);
    if (!match) continue;
    const value = match[1] ?? match[0];
    if (rule.needsValue && (isPlaceholder(value) || !/\d/.test(value))) continue;
    return { rule: rule.label, value };
  }
  const base = path.basename(file);
  if (ENV_FILE.test(base) && !ENV_TEMPLATE.test(base)) {
    const match = SECRET_ENV_LINE.exec(text);
    if (match && !isPlaceholder(match[2])) return { rule: '环境变量文件里的密钥项', value: match[2] };
  }
  return null;
}

/** 只看这一条提交新增的行：密钥哪怕后来又被删掉，也已经在历史里、会随推送出去。 */
function scanCommit(sha) {
  const diff = git(['show', '--format=', '--unified=0', '--no-color', '--no-ext-diff', sha]);
  const found = [];
  let file = '';
  let newLeft = 0;
  let lineNo = 0;
  for (const line of diff.split('\n')) {
    if (newLeft === 0) {
      if (line.startsWith('+++ ')) {
        file = line.slice(4).replace(/^b\//, '');
        continue;
      }
      const hunk = /^@@ -\d+(?:,\d+)? \+(\d+)(?:,(\d+))? @@/.exec(line);
      if (hunk) {
        lineNo = Number(hunk[1]) - 1;
        newLeft = hunk[2] === undefined ? 1 : Number(hunk[2]);
      }
      continue;
    }
    if (line.startsWith('+')) {
      lineNo += 1;
      newLeft -= 1;
      const hit = inspect(line.slice(1), file);
      if (hit) found.push({ sha, file, lineNo, ...hit });
    } else if (!line.startsWith('-')) {
      newLeft -= 1;
    }
  }
  return found;
}

function commitsToPush(localSha, remoteSha) {
  // 远端还没有这个分支（全 0）：取所有没推到远端的提交
  const range = /^0+$/.test(remoteSha) ? [localSha, '--not', '--remotes'] : [`${remoteSha}..${localSha}`];
  return git(['rev-list', '--reverse', ...range]).split('\n').filter(Boolean);
}

function report(findings) {
  const short = (sha) => sha.slice(0, 7);
  const mask = (value) => `${value.slice(0, 6)}…（共 ${value.length} 字符）`;
  console.error(`[secret-prepush] 已拦截：待推送内容里有 ${findings.length} 处疑似密钥，这次推送不会执行。`);
  for (const f of findings) {
    console.error(`  ${short(f.sha)}  ${f.file}:${f.lineNo}  ${f.rule}  ${mask(f.value)}`);
  }
  console.error('[secret-prepush] 确认是误报可以放行：git push --no-verify');
}

function runHook() {
  let input = '';
  process.stdin.setEncoding('utf-8');
  process.stdin.on('data', (chunk) => (input += chunk));
  process.stdin.on('end', () => {
    const findings = [];
    try {
      for (const line of input.split('\n')) {
        const [localRef, localSha, , remoteSha] = line.trim().split(/\s+/);
        if (!localRef || /^0+$/.test(localSha)) continue; // 删除远端分支：没有内容要推
        for (const sha of commitsToPush(localSha, remoteSha)) findings.push(...scanCommit(sha));
      }
    } catch (err) {
      // 扫描自己出错时不挡路：宁可放行也不能因为钩子故障让人推不了代码
      console.error(`[secret-prepush] 扫描失败，已放行：${err.message}`);
      process.exit(0);
    }
    if (findings.length > 0) {
      report(findings);
      process.exit(1);
    }
  });
}

/** 把钩子装到某个仓库：本仓库用仓库里自带的 .githooks/pre-push，别的仓库生成一个指向本脚本的。 */
function install(repoPath, on) {
  const repo = path.resolve(git(['rev-parse', '--show-toplevel'], repoPath).trim());
  const hookDir = path.join(repo, '.githooks');
  if (on && path.resolve(repo) !== path.resolve(here, '..')) {
    fs.mkdirSync(hookDir, { recursive: true });
    const script = path.resolve(here, 'secret-prepush.mjs').replace(/\\/g, '/');
    fs.writeFileSync(
      path.join(hookDir, 'pre-push'),
      `#!/bin/sh\n# 由灵犀的 secret-prepush.mjs 生成：推送前扫描密钥。卸载：node "${script}" --uninstall\nexec node "${script}" "$@"\n`,
      'utf-8',
    );
    // 生成的钩子只服务这台机器，别让它出现在对方仓库的 git status 里
    const gitDir = git(['rev-parse', '--absolute-git-dir'], repo).trim();
    const exclude = path.join(gitDir, 'info', 'exclude');
    fs.mkdirSync(path.dirname(exclude), { recursive: true });
    const current = fs.existsSync(exclude) ? fs.readFileSync(exclude, 'utf-8') : '';
    if (!current.split(/\r?\n/).includes('/.githooks/')) {
      fs.writeFileSync(exclude, `${current}${current.endsWith('\n') || !current ? '' : '\n'}/.githooks/\n`, 'utf-8');
    }
  }
  if (on) {
    git(['config', 'core.hooksPath', '.githooks'], repo);
    console.log(`[secret-prepush] 已为 ${repo} 装上推送前密钥扫描。`);
  } else {
    try {
      git(['config', '--unset', 'core.hooksPath'], repo);
      console.log(`[secret-prepush] 已从 ${repo} 卸载。`);
    } catch {
      console.log(`[secret-prepush] ${repo} 没有装过钩子。`);
    }
  }
}

function main() {
  const args = process.argv.slice(2);
  const flag = args[0];
  if (flag === '--install' || flag === '--uninstall') {
    install(args[1] ?? process.cwd(), flag === '--install');
    return;
  }
  if (flag === '--scan') {
    const shas = git(['rev-list', '--reverse', args[1] ?? 'HEAD']).split('\n').filter(Boolean);
    const findings = shas.flatMap(scanCommit);
    if (findings.length > 0) {
      report(findings);
      process.exit(1);
    }
    console.log(`[secret-prepush] 扫描了 ${shas.length} 条提交，没有发现密钥。`);
    return;
  }
  runHook();
}

main();
