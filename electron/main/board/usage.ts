import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import zlib from 'node:zlib';
import { createHash } from 'node:crypto';
import { parentPort, workerData } from 'node:worker_threads';
import type { UsageReport, UsageRow } from '../../../src/shared/types';

type Counts = Pick<UsageRow, 'day' | 'requests' | 'compression' | 'input' | 'output' | 'read' | 'write'>;
type Entry = { key: string; days: Counts[]; workspace: string };
const json = (file: string) => {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return null;
  }
};
function localDay(ts: number) {
  const d = new Date(ts);
  return [d.getFullYear(), String(d.getMonth() + 1).padStart(2, '0'), String(d.getDate()).padStart(2, '0')].join('-');
}
const amount = (n: unknown) => (typeof n === 'number' && Number.isSafeInteger(n) && n >= 0 ? n : 0);
const counts = (day: string): Counts => ({ day, requests: 0, compression: 0, input: 0, output: 0, read: 0, write: 0 });
function add(row: Counts, u: Record<string, number>) {
  const read = amount(u.cacheReadTokens),
    write = amount(u.cacheWriteTokens);
  let input = amount(u.uncachedInputTokens ?? u.inputTokens);
  const output = amount(u.outputTokens);
  if (u.uncachedInputTokens == null && u.totalTokens === input + output && input >= read + write) input -= read + write;
  if (input + output + read + write === 0) return;
  row.input += input;
  row.output += output;
  row.read += read;
  row.write += write;
  row.requests++;
}

// Parse usage records locally, stream the compressed history and discard message bodies.
async function history(file: string, id: string, key: string): Promise<Entry> {
  const multipleFrames = Number(process.versions.node.split('.')[0]) < 24;
  const days = new Map<string, Counts>();
  let workspace = '',
    line = '',
    skip = false,
    header = false;
  const seen = new Set<number>();
  function take(s: string) {
    if (!s) return;
    if (header && !/^\{\s*"type"\s*:\s*"(?:assistant\/message|compaction\/summary)"/.test(s)) return;
    const event = JSON.parse(s);
    if (!header) {
      if (event.type !== 'session' || event.id !== id) throw Error('会话编号不符');
      header = true;
      if (typeof event.cwd === 'string') workspace = path.basename(event.cwd).slice(0, 52);
      return;
    }
    if (!['assistant/message', 'compaction/summary'].includes(event.type) || !event.data?.usage) return;
    if (Number.isSafeInteger(event.seq)) {
      if (seen.has(event.seq)) return;
      seen.add(event.seq);
    }
    const day = Number.isFinite(event.time) && event.time > 0 ? localDay(event.time) : '';
    const row = days.get(day) ?? counts(day);
    const old = row.input + row.output + row.read + row.write;
    add(row, event.data.usage);
    if (event.type === 'compaction/summary') row.compression += row.input + row.output + row.read + row.write - old;
    if (row.requests) days.set(day, row);
  }
  try {
    const consume = (chunk: string) => {
      let start = 0;
      while (start < chunk.length) {
        const end = chunk.indexOf('\n', start);
        if (!skip) line += chunk.slice(start, end < 0 ? undefined : end);
        if (end < 0) {
          if (
            header &&
            line.length > 100 &&
            !/^\{\s*"type"\s*:\s*"(?:assistant\/message|compaction\/summary)"/.test(line)
          ) {
            skip = true;
            line = '';
          }
          if (line.length > 33554432) throw Error('记录过大');
          break;
        }
        if (!skip) take(line);
        line = '';
        skip = false;
        start = end + 1;
      }
    };
    if (multipleFrames) {
      // Electron 35 / Node 22 decodes a single frame. DSH appends many frames to one file.
      const raw = fs.readFileSync(file);
      const utf8 = new TextDecoder();
      let at = 0;
      while (at < raw.length) {
        const decoded = zlib.zstdDecompressSync(raw.subarray(at), {
          info: true,
          maxOutputLength: 64 * 1024 * 1024,
        } as any) as unknown as { buffer: Buffer; engine: { bytesWritten: number } };
        const length = decoded.engine.bytesWritten;
        if (!length || length > raw.length - at) throw Error('会话边界无效');
        consume(utf8.decode(decoded.buffer, { stream: true }));
        at += length;
      }
      consume(utf8.decode());
    } else {
      const src = fs.createReadStream(file);
      const decoder = zlib.createZstdDecompress();
      src.on('error', (e) => decoder.destroy(e));
      src.pipe(decoder);
      decoder.setEncoding('utf8');
      try {
        for await (const chunk of decoder) consume(chunk);
      } finally {
        src.destroy();
        decoder.destroy();
      }
    }
    if (!skip && line) take(line);
    if (!header) throw Error('没有会话头');
    return { key, days: [...days.values()], workspace };
  } finally {
    seen.clear();
  }
}

export async function usageReport(
  cache: string,
  home = process.env.DSH_HOME || path.join(os.homedir(), '.dsh'),
): Promise<UsageReport> {
  const dir = path.join(home, 'sessions'),
    storage = path.join(home, 'storages'),
    projection = path.join(storage, 'session_projcache', 'sessions');
  const cacheFile = path.join(cache, 'dsh-token-days-v3.json');
  const previous = json(cacheFile) ?? {},
    next: Record<string, Entry> = Object.create(null);
  const files = new Map<string, string>(),
    projects = new Map<string, Map<string, { project: string; task: string }>>();
  const ids = new Set<string>();
  let missing = 0,
    estimates = 0,
    compared = 0,
    drift = 0;
  function walk(folder: string, depth: number) {
    if (depth > 5) return;
    let list;
    try {
      list = fs.readdirSync(folder, { withFileTypes: true });
    } catch {
      missing++;
      return;
    }
    for (const f of list) {
      if (f.isSymbolicLink()) continue;
      const absolute = path.join(folder, f.name);
      if (f.isDirectory()) {
        walk(absolute, depth + 1);
        continue;
      }
      if (!/^session\.v[34]\.jsonl\.zstd$/.test(f.name) || !f.isFile()) continue;
      const id = path.basename(folder);
      ids.add(id);
      if (!files.has(id) || f.name.startsWith('session.v4')) files.set(id, absolute);
    }
  }
  if (fs.existsSync(dir)) walk(dir, 0);
  if (fs.existsSync(projection))
    for (const f of fs.readdirSync(projection, { withFileTypes: true })) {
      if (f.isFile() && /^[\w-]+\.json$/.test(f.name)) ids.add(f.name.slice(0, -5));
    }
  const board = json(path.join(storage, 'super-kanban', 'state.json'));
  for (const task of Array.isArray(board?.tasks) ? board.tasks : []) {
    const links = [
      task.primarySessionId,
      task.sessionContext?.sessionId,
      ...(Array.isArray(task.sessions) ? task.sessions.map((a: any) => a?.id) : []),
    ];
    for (const id of links.filter(Boolean)) {
      const m = projects.get(id) ?? new Map();
      m.set(task.id, {
        project: String(task.workspaceTitle || task.projectName || '未分组').slice(0, 52),
        task: String(task.title || '无标题').slice(0, 88),
      });
      projects.set(id, m);
    }
  }
  const rows: UsageRow[] = [];
  for (const id of ids) {
    const file = files.get(id);
    let result: Entry | undefined;
    if (file)
      try {
        const s = fs.statSync(file);
        const key = [s.size, s.mtimeMs, new Date().getTimezoneOffset(), path.basename(file)].join('/');
        result =
          previous[id]?.key === key && Array.isArray(previous[id].days) ? previous[id] : await history(file, id, key);
        if (result) next[id] = result;
      } catch {
        /* the current writer may not have closed the compressed frame yet */
      }
    const totals =
      /^[\w-]+$/.test(id) && json(path.join(projection, id + '.json'))?.record?.rows?.tokenUsage?.val?.totals;
    const r = counts('');
    if (totals) add(r, totals);
    if (result && totals) {
      compared++;
      if (
        result.days.reduce((s, d) => s + d.input + d.output + d.read + d.write - d.compression, 0) !==
        r.input + r.output + r.read + r.write
      )
        drift++;
    }
    if (!result?.days.length) {
      if (!r.requests) {
        if (!result) missing++;
        continue;
      }
      r.requests = 0;
      estimates++;
      result = { key: '', days: [r], workspace: result?.workspace || '' };
    }
    const matches = projects.get(id);
    const links = [...(matches?.values() ?? [])];
    const taskKey =
      links.length === 1
        ? createHash('sha256').update(String(matches!.keys().next().value)).digest('hex').slice(0, 12)
        : links.length
          ? 'shared'
          : 'none';
    const session = createHash('sha256').update(id).digest('hex').slice(0, 12);
    const project =
      new Set(links.map((l) => l.project)).size > 1 ? '跨项目共享' : links[0]?.project || result.workspace || '未分组';
    const task = links.length > 1 ? '多个任务共享会话' : links[0]?.task || '未关联任务';
    for (const day of result.days) rows.push({ ...day, project, task, taskKey, session });
  }
  try {
    fs.writeFileSync(cacheFile + '.tmp', JSON.stringify(next));
    fs.renameSync(cacheFile + '.tmp', cacheFile);
  } catch {
    /* usable without cache */
  }
  return {
    generatedAt: Date.now(),
    rows,
    compared,
    drift,
    scanned: ids.size,
    missing,
    estimates,
    sourceMissing: !fs.existsSync(dir) && !fs.existsSync(projection),
  };
}
if (parentPort && workerData?.usage)
  void usageReport(workerData.cache, workerData.home).then((data) => parentPort!.postMessage(data));
