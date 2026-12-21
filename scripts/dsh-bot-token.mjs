#!/usr/bin/env node
// 给灵犀签发（或复用）一枚 DS Bot 本地 API token。
//
// DSH 的 token 只在创建时返回一次明文，磁盘上只有 scrypt 哈希；所以这里按 ds-bot 自己的
// 格式写一条新记录进 ~/.dsh/bot/api-tokens.json，明文落到灵犀数据目录的 ds-bot-token.txt。
// DSH 每次请求都会重读这个文件，所以不需要重启 DSH 桌面端，也不用去点它的设置界面。
// 灵犀的 token 名字固定，重复执行会复用已有的；旧记录只会被标记吊销，不删审计线索。
//
// 用法：node scripts/dsh-bot-token.mjs [--rotate]
import { randomBytes, scryptSync, timingSafeEqual } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const TOKEN_NAME = '灵犀 Lingxi 派单';
const TOKEN_PREFIX = 'dsb_live_';
const SCOPES = ['read', 'message'];
const TARGET_SCOPE = 'all_public';
const MAX_CONCURRENT_RUNS = 4;
const RATE_LIMIT_PER_MIN = 120;

const rotate = process.argv.includes('--rotate');

function botHome() {
  if (process.env.DS_BOT_HOME?.trim()) return process.env.DS_BOT_HOME.trim();
  return path.join(os.homedir(), '.dsh', 'bot');
}

function lingxiDataDir() {
  if (process.env.LINGXI_DATA_DIR?.trim()) return process.env.LINGXI_DATA_DIR.trim();
  const appData = process.env.APPDATA ?? path.join(os.homedir(), 'AppData', 'Roaming');
  return path.join(appData, 'lingxi-agi');
}

function hashScrypt(salt, secret) {
  return scryptSync(secret, salt, 32, { N: 16384, r: 8, p: 1 }).toString('hex');
}

function writeJsonAtomic(file, data) {
  const temp = `${file}.${process.pid}.${randomBytes(3).toString('hex')}.tmp`;
  fs.writeFileSync(temp, `${JSON.stringify(data, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 });
  try {
    fs.chmodSync(temp, 0o600);
  } catch {
    /* windows 上 chmod 是空操作 */
  }
  fs.renameSync(temp, file);
}

function readJson(file, fallback) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return fallback;
  }
}

function mask(token) {
  return `${token.slice(0, TOKEN_PREFIX.length + 8)}…（共 ${token.length} 字符）`;
}

const tokensPath = path.join(botHome(), 'api-tokens.json');
const tokenFile = path.join(lingxiDataDir(), 'ds-bot-token.txt');
if (!fs.existsSync(tokensPath)) {
  console.error(`找不到 ${tokensPath}：DS Bot 还没在这个用户目录下初始化`);
  process.exit(1);
}

const list = readJson(tokensPath, []);
if (!Array.isArray(list)) {
  console.error(`${tokensPath} 不是数组，拒绝改动`);
  process.exit(1);
}

// 已经有一枚能用的就复用，除非显式要求轮换。
const existingPlain = (() => {
  try {
    return fs.readFileSync(tokenFile, 'utf8').trim();
  } catch {
    return '';
  }
})();

if (!rotate && existingPlain.startsWith(TOKEN_PREFIX)) {
  const rest = existingPlain.slice(TOKEN_PREFIX.length);
  const sep = rest.indexOf('_');
  const keyId = sep > 0 ? rest.slice(0, sep) : '';
  const secret = sep > 0 ? rest.slice(sep + 1) : '';
  const entry = list.find((item) => item?.keyId === keyId && item.revoked !== true && item.paused !== true);
  if (entry && typeof entry.salt === 'string' && typeof entry.hash === 'string' && secret) {
    const actual = Buffer.from(hashScrypt(entry.salt, secret), 'hex');
    const expected = Buffer.from(entry.hash, 'hex');
    if (actual.length === expected.length && timingSafeEqual(actual, expected)) {
      console.log(`复用已有 token：keyId=${keyId} ${mask(existingPlain)}`);
      console.log(`明文位置：${tokenFile}`);
      process.exit(0);
    }
  }
}

const now = Date.now();
for (const entry of list) {
  if (entry?.name === TOKEN_NAME && entry.revoked !== true) {
    entry.revoked = true;
    entry.revokedAt = now;
  }
}

const keyId = randomBytes(4).toString('hex');
const secret = randomBytes(32).toString('base64url');
const salt = randomBytes(16).toString('hex');
const token = `${TOKEN_PREFIX}${keyId}_${secret}`;
list.push({
  keyId,
  name: TOKEN_NAME,
  prefix: `${TOKEN_PREFIX}${keyId}`,
  hashAlgo: 'scrypt',
  salt,
  hash: hashScrypt(salt, secret),
  scopes: SCOPES,
  targetScope: TARGET_SCOPE,
  botIds: [],
  roomIds: [],
  privateBotIds: [],
  createdAt: now,
  expiresAt: null,
  lastUsedAt: null,
  paused: false,
  revoked: false,
  maxConcurrentRuns: MAX_CONCURRENT_RUNS,
  rateLimitPerMin: RATE_LIMIT_PER_MIN,
});
writeJsonAtomic(tokensPath, list);

fs.mkdirSync(path.dirname(tokenFile), { recursive: true });
fs.writeFileSync(tokenFile, `${token}\n`, { encoding: 'utf8', mode: 0o600 });
try {
  fs.chmodSync(tokenFile, 0o600);
} catch {
  /* windows */
}

console.log(`已签发 token：keyId=${keyId} ${mask(token)}`);
console.log(`明文位置：${tokenFile}`);
console.log('DS Bot 每次请求都会重读 token 文件，无需重启 DSH；可在 DSH 设置 → API 里随时吊销。');
