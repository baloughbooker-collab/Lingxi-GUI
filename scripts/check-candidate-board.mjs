import { execFileSync, spawn } from 'node:child_process';
import { readFileSync, statSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import assert from 'node:assert/strict';

const file = join(homedir(), 'AppData/Local/LingxiTest-00000000/lingxi-agi/board.json');
const fingerprint = () => [statSync(file).mtimeMs, createHash('sha256').update(readFileSync(file)).digest('hex')];
const before = fingerprint();
const config = JSON.parse(execFileSync('codex', ['mcp', 'get', 'lingxi_candidate', '--json'], { encoding: 'utf8' }));
assert.ok(config.enabled);
const { command, args } = config.transport;
assert.deepEqual(args, [resolve('docs/collaboration/board-mcp.cjs'), '--candidate']);
const child = spawn(command, args, { stdio: ['pipe', 'pipe', 'ignore'], windowsHide: true });
const timer = setTimeout(() => child.kill(), 10000);
const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
let seq = 0;
async function rpc(method, params) {
  const id = ++seq;
  child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
  const message = JSON.parse((await lines.next()).value);
  assert.ok(message.id === id && !message.error, 'MCP request failed');
  return message.result;
}
async function call(name, input = {}) {
  const response = await rpc('tools/call', { name, arguments: input });
  return JSON.parse(response.content[0].text);
}
try {
  await rpc('initialize', { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'probe', version: '1' } });
  child.stdin.write('{"jsonrpc":"2.0","method":"notifications/initialized"}\n');
  assert.deepEqual((await rpc('tools/list', {})).tools.map(t => t.name), ['board_brief', 'board_show']);
  const brief = await call('board_brief');
  const raw = JSON.parse(readFileSync(file, 'utf8'));
  const visible = raw.cards.filter(c => !c.runId || c.dshStatus !== 'archived');
  assert.equal(brief.total, visible.length);
  assert.equal(brief.claimed, visible.filter(c => c.claimedBy).length);
  for (const card of visible) {
    const result = await call('board_show', { id: card.id });
    assert.ok(result.id === card.id && result.columnId === card.columnId &&
      result.revision === (card.revision ?? 0) && result.claimed === Boolean(card.claimedBy));
    assert.deepEqual(Object.keys(result).sort(), ['claimed', 'columnId', 'id', 'revision']);
  }
  assert.deepEqual(fingerprint(), before);
  console.log({ total: brief.total, claimed: brief.claimed, showChecks: visible.length,
    columns: ['todo','doing','review','done'].map(key => brief.byColumn[key] ?? 0), unchanged: true });
} finally {
  clearTimeout(timer);
  child.stdin.end();
  child.kill();
}
