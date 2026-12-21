// 一键准备离线唤醒词模型：下载官方 KWS 模型到 resources/models/<模型名>/，
// 再按模型自带的 tokens.txt 校验并生成含「灵犀」的 keywords.txt。
// 用法：npm.cmd run setup:kws [-- --model=<目录名>] [-- --mirror=<前缀>]
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { pipeline } from 'node:stream/promises';
import { Readable } from 'node:stream';
import { fileURLToPath } from 'node:url';

const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const modelsDir = path.join(rootDir, 'resources', 'models');

const DEFAULT_MODEL = 'sherpa-onnx-kws-zipformer-zh-en-3M-2025-12-20';
const WAKE_WORD = '灵犀';
// 同一个词在三种官方模型词表下的写法；逐个用 tokens.txt 校验，取全部音元都存在的那种
const WAKE_WORD_SPELLINGS = [
  ['ling2', 'xi1'], // 中英双语模型：带声调数字的整音节
  ['l', 'íng', 'x', 'ī'], // wenetspeech 模型：声母 + 带调韵母
  ['ling', 'xi'], // 不带声调
];

const args = process.argv.slice(2);
const argValue = (name) => args.find((a) => a.startsWith(`--${name}=`))?.slice(name.length + 3) ?? '';
const modelName = argValue('model') || DEFAULT_MODEL;
if (!/^[a-zA-Z0-9][a-zA-Z0-9._-]*$/.test(modelName)) throw Error('Invalid model directory name');
const archiveName = `${modelName}.tar.bz2`;
const downloadUrl = `${argValue('mirror') || 'https://github.com/k2-fsa/sherpa-onnx/releases/download/kws-models'}/${archiveName}`;
const modelDir = path.join(modelsDir, modelName);
const keywordsPath = path.join(modelDir, 'keywords.txt');
const requiredParts = ['encoder', 'decoder', 'joiner'];

function modelFiles(dir) {
  return fs.existsSync(dir) ? fs.readdirSync(dir) : [];
}

function hasModel(dir) {
  const files = modelFiles(dir);
  return requiredParts.every((part) => files.some((f) => f.endsWith('.onnx') && f.includes(part)));
}

/** 读取 tokens.txt 的音元集合（每行「音元 编号」）。 */
function loadTokens(dir) {
  const tokens = new Set();
  for (const raw of fs.readFileSync(path.join(dir, 'tokens.txt'), 'utf8').split(/\r?\n/)) {
    const token = raw.split(/\s+/)[0];
    if (token !== '' && token !== '<blk>' && token !== '<unk>') tokens.add(token);
  }
  return tokens;
}

/** 用 tokens.txt 校验拼法，生成「<音元…> @灵犀」；全部拼法都对不上时返回 null。 */
function buildKeywords(dir) {
  const tokens = loadTokens(dir);
  for (const spelling of WAKE_WORD_SPELLINGS) {
    if (spelling.every((token) => tokens.has(token))) {
      return `${spelling.join(' ')} @${WAKE_WORD}`;
    }
  }
  return null;
}

async function download(url, target) {
  const res = await fetchWithRetry(url, 3);
  if (!res.ok || !res.body) {
    throw new Error(`下载失败 HTTP ${res.status}：${url}`);
  }
  const total = Number(res.headers.get('content-length') ?? 0);
  let received = 0;
  let lastPct = -1;
  const progress = new TransformStream({
    transform(chunk, controller) {
      received += chunk.length;
      const pct = total ? Math.floor((received / total) * 20) : -1;
      if (pct !== lastPct) {
        lastPct = pct;
        const shown = total ? `${pct * 5}%` : `${(received / 1024 / 1024).toFixed(1)}MB`;
        process.stdout.write(`\r[setup:kws] 下载中 ${shown}`);
      }
      controller.enqueue(chunk);
    },
  });
  await pipeline(Readable.fromWeb(res.body), progress, fs.createWriteStream(target, { flags: 'wx' }));
  process.stdout.write('\n');
}

/** 偶发「fetch failed」时重试，并把底层原因带出来，避免只报一句 fetch failed。 */
async function fetchWithRetry(url, attempts) {
  let lastError = new Error('fetch failed');
  for (let i = 1; i <= attempts; i++) {
    try {
      return await fetch(url, { redirect: 'follow', signal: AbortSignal.timeout(5 * 60 * 1000) });
    } catch (err) {
      lastError = err;
      if (i < attempts) {
        process.stdout.write(`\r[setup:kws] 下载中断（${err.cause?.code ?? err.cause?.message ?? err.message}），重试 ${i}/${attempts - 1}`);
        await new Promise((resolve) => setTimeout(resolve, 2000 * i));
      }
    }
  }
  lastError.message += `：${lastError.cause?.code ?? lastError.cause?.message ?? ''}`;
  throw lastError;
}

function extract(archive, dest) {
  // 发布包是 .tar.bz2：Node 自带 zlib 不支持 bzip2，Git 的 GNU tar 把「G:\」当远程主机、
  // 系统 bsdtar 又依赖 PATH 里的 bzip2.exe，所以这里用纯 JS 解压解包，不依赖任何外部程序
  const tarBytes = inflateBzip2(fs.readFileSync(archive));
  const files = [];
  let pendingName = null;
  for (let offset = 0; offset + 512 <= tarBytes.length; ) {
    const header = tarBytes.subarray(offset, offset + 512);
    offset += 512;
    if (header.every((byte) => byte === 0)) break;
    const name = pendingName ?? readTarString(header, 0, 100);
    pendingName = null;
    const size = parseInt(readTarString(header, 124, 12), 8) || 0;
    const type = String.fromCharCode(header[156] ?? 48);
    const dataStart = offset;
    offset += Math.ceil(size / 512) * 512;
    if (type === 'L') {
      // GNU 长文件名：名字在下一个数据块里
      pendingName = readTarString(tarBytes.subarray(dataStart, dataStart + size), 0, size).trim();
    } else if (type !== '5' && type !== 'x' && type !== 'g') {
      files.push({ name, data: tarBytes.subarray(dataStart, dataStart + size) });
    }
  }
  if (files.length === 0) throw new Error('压缩包内没有文件');
  // 包内若多套一层同名目录，把内容提到模型目录根
  const first = files[0].name.split('/')[0];
  const strip = files.every((file) => file.name.split('/')[0] === first) ? first.length + 1 : 0;
  fs.mkdirSync(dest, { recursive: true });
  for (const file of files) {
    const rel = file.name.slice(strip).replace(/^\.?\//, '');
    if (rel === '' || rel.split(/[\\/]/).includes('..')) continue;
    const target = path.join(dest, rel);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, file.data);
  }
}

function readTarString(bytes, start, length) {
  const end = bytes.indexOf(0, start);
  return bytes.subarray(start, end === -1 || end > start + length ? start + length : end).toString('utf8');
}

/** 按 MSB 优先读位，startBit 用于跳过文件头。 */
function createBitReader(bytes, startBit = 0) {
  const totalBits = bytes.length * 8;
  let position = startBit;
  return {
    bits(count) {
      let value = 0;
      for (let i = 0; i < count; i++) {
        if (position >= totalBits) throw new Error('bzip2 数据不完整');
        value = (value << 1) | ((bytes[position >>> 3] >>> (7 - (position & 7))) & 1);
        position++;
      }
      return value;
    },
  };
}

/** bzip2 解压（Huffman + 逆 BWT + MTF + RLE），只支持现行 bzip2 格式（非 randomised 块）。 */
function inflateBzip2(bytes) {
  if (bytes[0] !== 0x42 || bytes[1] !== 0x5a || bytes[2] !== 0x68) throw new Error('不是 bzip2 文件');
  const blockSize = (bytes[3] ?? 0) - 0x30;
  if (blockSize < 1 || blockSize > 9) throw new Error('bzip2 块大小非法');
  // 跳过 4 字节文件头「BZh<块大小>」
  const reader = createBitReader(bytes, 32);
  const out = [];
  let combinedCrc = 0;

  for (;;) {
    // 块头是 48 位，JS 位运算只有 32 位，拆成高低各 24 位比对
    const headHi = reader.bits(24);
    const headLo = reader.bits(24);
    if (headHi === 0x177245 && headLo === 0x385090) {
      if ((reader.bits(32) >>> 0) !== combinedCrc) throw new Error('bzip2 整体校验失败');
      break;
    }
    if (headHi !== 0x314159 || headLo !== 0x265359) throw new Error('bzip2 块头损坏');
    combinedCrc = (((combinedCrc << 1) | (combinedCrc >>> 31)) ^ reader.bits(32)) >>> 0;
    if (reader.bits(1) !== 0) throw new Error('不支持 randomised 块');
    const origPtr = reader.bits(24);
    const mapUsed = reader.bits(16);
    const seqToUnseq = [];
    for (let i = 0; i < 16; i++) {
      if ((mapUsed >>> (15 - i)) & 1) {
        const bits = reader.bits(16);
        for (let j = 0; j < 16; j++) {
          if ((bits >>> (15 - j)) & 1) seqToUnseq.push(i * 16 + j);
        }
      }
    }
    const endOfBlock = seqToUnseq.length + 1;
    if (seqToUnseq.length === 0) throw new Error('bzip2 块没有字符');

    const groupCount = reader.bits(3);
    const selectorCount = reader.bits(15);
    const selectorMtf = Array.from({ length: groupCount }, (_, i) => i);
    const selectors = new Uint8Array(selectorCount);
    for (let i = 0; i < selectorCount; i++) {
      let j = 0;
      while (reader.bits(1)) {
        if (++j >= groupCount) throw new Error('bzip2 选择子越界');
      }
      const value = selectorMtf[j];
      for (let k = j; k > 0; k--) selectorMtf[k] = selectorMtf[k - 1];
      selectorMtf[0] = value;
      selectors[i] = value;
    }
    const groups = [];
    for (let g = 0; g < groupCount; g++) {
      const lengths = new Uint8Array(seqToUnseq.length + 2);
      let current = reader.bits(5);
      for (let i = 0; i < lengths.length; i++) {
        for (;;) {
          if (current < 1 || current > 20) throw new Error('bzip2 码长越界');
          if (!reader.bits(1)) break;
          current += reader.bits(1) ? -1 : 1;
        }
        lengths[i] = current;
      }
      groups.push(createHuffmanTable(lengths));
    }

    const tt = new Int32Array(blockSize * 100000);
    const unzftab = new Int32Array(256);
    const mtf = seqToUnseq.slice();
    let nblock = 0;
    let groupPos = 0;
    let groupUse = 0;
    const readSymbol = () => {
      if (groupPos >= selectorCount) throw new Error('bzip2 选择子用尽');
      const symbol = decodeSymbol(reader, groups[selectors[groupPos]]);
      if (++groupUse === 50) {
        groupUse = 0;
        groupPos++;
      }
      return symbol;
    };
    const emit = (value, count) => {
      if (nblock + count > tt.length) throw new Error('bzip2 块溢出');
      unzftab[value] += count;
      tt.fill(value, nblock, nblock + count);
      nblock += count;
    };
    let nextSym = readSymbol();
    while (nextSym !== endOfBlock) {
      if (nextSym === 0 || nextSym === 1) {
        // RUNA/RUNB：游程长度按 1,2,4,8… 进制累加，输出的是当前最近出现过的字符
        let run = -1;
        let weight = 1;
        do {
          run += (nextSym + 1) * weight;
          weight *= 2;
          nextSym = readSymbol();
        } while (nextSym === 0 || nextSym === 1);
        emit(mtf[0], run + 1);
      } else {
        const rank = nextSym - 1;
        const value = mtf[rank];
        for (let k = rank; k > 0; k--) mtf[k] = mtf[k - 1];
        mtf[0] = value;
        emit(value, 1);
        nextSym = readSymbol();
      }
    }

    // 逆 BWT：先数各字符出现次数得到首列起点，再让每个字符记住它在原串里的后继下标
    const cftab = new Int32Array(256);
    for (let i = 0, sum = 0; i < 256; i++) {
      cftab[i] = sum;
      sum += unzftab[i];
    }
    for (let i = 0; i < nblock; i++) {
      // 该行可能已被更早的步骤写入了后继下标，只取低 8 位的字符
      const value = tt[i] & 0xff;
      tt[cftab[value]] |= (i << 8) >>> 0;
      cftab[value]++;
    }
    let tPos = tt[origPtr] >>> 8;
    const raw = Buffer.allocUnsafe(nblock);
    for (let i = 0; i < nblock; i++) {
      const cell = tt[tPos];
      raw[i] = cell & 0xff;
      tPos = cell >>> 8;
    }
    // bzip2 末端 RLE1 解码：连续 4 个相同字节后跟 1 个重复计数
    const chunk = [];
    for (let i = 0; i < raw.length; ) {
      const b = raw[i++];
      chunk.push(b);
      if (i + 3 < raw.length && raw[i] === b && raw[i + 1] === b && raw[i + 2] === b) {
        chunk.push(b, b, b);
        i += 3;
        const extra = raw[i++];
        for (let k = 0; k < extra; k++) chunk.push(b);
      }
    }
    out.push(Buffer.from(chunk));
  }
  return Buffer.concat(out);
}

/** 由码长生成规范 Huffman 解码表（码 → 码元下标，下标再经 perm 映射回字母序）。 */
function createHuffmanTable(lengths) {
  const count = new Uint8Array(21);
  let minLen = 32;
  let maxLen = 0;
  for (let i = 0; i < lengths.length; i++) {
    const len = lengths[i];
    count[len]++;
    if (len > maxLen) maxLen = len;
    if (len < minLen) minLen = len;
  }
  const firstCode = new Int32Array(21);
  const firstIndex = new Int32Array(21);
  let code = 0;
  let index = 0;
  for (let len = minLen; len <= maxLen; len++) {
    firstCode[len] = code;
    firstIndex[len] = index;
    code = (code + count[len]) << 1;
    index += count[len];
  }
  // 同一码长内按下标升序分配码字
  const perm = new Uint16Array(lengths.length);
  let p = 0;
  for (let len = minLen; len <= maxLen; len++) {
    for (let i = 0; i < lengths.length; i++) {
      if (lengths[i] === len) perm[p++] = i;
    }
  }
  return { minLen, maxLen, firstCode, firstIndex, count, perm };
}

function decodeSymbol(reader, table) {
  let code = reader.bits(table.minLen);
  for (let len = table.minLen; len <= table.maxLen; len++) {
    const offset = code - table.firstCode[len];
    if (offset >= 0 && offset < table.count[len]) {
      return table.perm[table.firstIndex[len] + offset];
    }
    if (len < table.maxLen) {
      code = (code << 1) | reader.bits(1);
    }
  }
  throw new Error('bzip2 Huffman 码非法');
}

async function main() {
  fs.mkdirSync(modelsDir, { recursive: true });

  if (hasModel(modelDir)) {
    console.log(`[setup:kws] 模型已存在：${path.relative(rootDir, modelDir)}`);
  } else {
    console.log(`[setup:kws] 下载 ${modelName}`);
    const archive = path.join(modelsDir, archiveName);
    // 下载与解压分两步：解压失败时保留已下载的压缩包，重跑只做解压
    if (!fs.existsSync(archive) || fs.statSync(archive).size === 0) {
      try {
        await download(downloadUrl, archive);
      } catch (err) {
        fs.rmSync(archive, { force: true });
        console.error(`[setup:kws] ${err.message}`);
        console.error('[setup:kws] 可手动下载后解压到该目录，或换镜像：npm.cmd run setup:kws -- --mirror=<发布包前缀地址>');
        process.exitCode = 1;
        return;
      }
    } else {
      console.log('[setup:kws] 复用已下载的压缩包');
    }
    try {
      // The checkout includes Lingxi's stop dictionaries. Overlay model files only.
      if (modelName === DEFAULT_MODEL && createHash('sha256').update(fs.readFileSync(archive)).digest('hex') !==
          '68447f4fbc67e70eee3a93961f36e81e98f47aef73ce7e7ca00885c6cd3616a6') {
        throw Error('官方 KWS 归档 SHA-256 不符，未写入模型目录。请核查来源并移走异常归档后重试');
      }
      extract(archive, modelDir);
    } catch (err) {
      console.error(`[setup:kws] 解压失败：${err.message}`);
      console.error(`[setup:kws] 压缩包已保留在 ${archive}，可手动解压后重跑`);
      process.exitCode = 1;
      return;
    }
    fs.rmSync(archive, { force: true });
  }

  if (!hasModel(modelDir)) {
    console.error(`[setup:kws] 模型目录缺少 encoder / decoder / joiner：${modelDir}`);
    process.exitCode = 1;
    return;
  }
  const tokensPath = path.join(modelDir, 'tokens.txt');
  if (!fs.existsSync(tokensPath)) {
    console.error(`[setup:kws] 模型目录缺少 tokens.txt：${modelDir}`);
    process.exitCode = 1;
    return;
  }

  const line = buildKeywords(modelDir);
  if (!line) {
    console.error(`[setup:kws] tokens.txt 里找不到「${WAKE_WORD}」的任何一种拼法的音元，未生成 keywords.txt`);
    process.exitCode = 1;
    return;
  }
  // 词表文件须为无 BOM 的 UTF-8，行尾用 LF
  fs.writeFileSync(keywordsPath, `${line}\n`, 'utf8');
  console.log(`[setup:kws] keywords.txt 已生成：${line}`);

  const back = fs.readFileSync(keywordsPath, 'utf8').trim();
  console.log('[setup:kws] 校验：' + (back === line ? '通过' : '失败'));
  if (back !== line) process.exitCode = 1;

  const sha256 = createHash('sha256');
  for (const part of requiredParts) {
    const file = modelFiles(modelDir).find((f) => f.endsWith('.onnx') && f.includes(part));
    const bytes = fs.readFileSync(path.join(modelDir, file));
    console.log(`[setup:kws] ${file}  ${(bytes.length / 1024 / 1024).toFixed(1)}MB  sha256=${createHash('sha256').update(bytes).digest('hex').slice(0, 16)}…`);
    sha256.update(bytes);
  }
  console.log(`[setup:kws] 完成：${path.relative(rootDir, modelDir)}  目录指纹=${sha256.digest('hex').slice(0, 16)}…`);
}

main().catch((err) => {
  console.error(`[setup:kws] ${err.message}`);
  process.exitCode = 1;
});
