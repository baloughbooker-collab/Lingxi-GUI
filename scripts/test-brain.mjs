import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { once } from 'node:events';

const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'lingxi-brain-'));
let busy = false;
let dispatchStatus = 'running';
const sent = [];
const server = http.createServer(async (req, res) => {
  assert.equal(req.headers.authorization, 'Bearer fake');
  if (req.url === '/v1/groups') {
    res.end(JSON.stringify({ groups: [{ id: 'g', name: '灵犀AGI开发组', busy, members: [{ name: '灵犀主程' }] }] }));
  } else if (req.url === '/v1/groups/g/messages' && req.method === 'POST') {
    let data = '';
    for await (const chunk of req) data += chunk;
    sent.push(JSON.parse(data));
    res.end(JSON.stringify({ runId: 'r1', status: dispatchStatus }));
  } else if (req.url === '/v1/runs/r1') {
    res.end(JSON.stringify({ runId: 'r1', status: 'completed' }));
  } else res.writeHead(404).end();
});
server.listen(0, '127.0.0.1');
await once(server, 'listening');
const env = { ...process.env, APPDATA: temp, DS_BOT_API_TOKEN: 'fake',
  DS_BOT_API_ENDPOINT: 'http://127.0.0.1:' + server.address().port, LINGXI_CONTROLLER: '' };
async function cli(...args) {
  const { stdout } = await promisify(execFile)(process.execPath, ['scripts/brain.mjs', ...args], { env });
  return JSON.parse(stdout);
}
try {
  const { config, active } = await cli('list');
  assert.equal(active, 'agy');
  assert.equal((await cli('desktop')).desktop, null);
  await assert.rejects(cli('desktop', 'agy'), /逐项选择/);
  await assert.rejects(cli('desktop', 'unknown'), /逐项选择/);
  assert.equal(config, path.join(temp, 'lingxi-agi', 'brain.json'));
  await cli('use', 'codex');
  assert.equal((await cli('desktop')).desktop, null);
  await assert.rejects(cli('use', 'unknown'), /未知总控/);
  assert.equal((await cli('status')).active, 'codex');
  const send = () => cli('send', '灵犀主程', '测试');
  busy = true;
  await assert.rejects(send(), /开发组忙/);
  busy = undefined;
  await assert.rejects(send(), /状态未知/);
  busy = false;
  env.LINGXI_CONTROLLER = 'agy';
  await assert.rejects(send(), /总控已切换/);
  env.LINGXI_CONTROLLER = 'codex';
  assert.deepEqual(await send(), {runId:'r1', status:'awaiting_reply', dispatchStatus:'running', deliveryConfirmed:false});
  assert.deepEqual(sent, [{ mentions: ['灵犀主程'], text: '测试', wait: 0 }]);
  for (dispatchStatus of ['queued','completed','failed','stopped']) {
    const count = sent.length;
    const receipt = await send();
    assert.equal(receipt.dispatchStatus, dispatchStatus);
    assert.equal(receipt.status, ['failed','stopped'].includes(dispatchStatus) ? dispatchStatus : 'awaiting_reply');
    assert.equal(receipt.deliveryConfirmed, false);
    assert.equal(sent.length,count+1);
  }
  assert.equal((await cli('run', 'r1')).status, 'completed');
  const stub = { command: process.execPath, family: 'test',
    args: ['-e', 'console.log(JSON.stringify(process.argv[1]))', '{prompt}'] };
  fs.writeFileSync(config, JSON.stringify({ profiles: { stub, conflict: { ...stub, family: 'DeepSeek-V4' } } }));
  await assert.rejects(cli('use', 'conflict'), /家族冲突/);
  await cli('use', 'stub');
  assert.ok((await cli('start', '中文 & "test"')).endsWith('中文 & "test"'));
  assert.equal((await cli('use', 'agy')).active, 'agy');
  console.log('PASS brain CLI');
} finally {
  server.close();
  fs.rmSync(temp, { recursive: true, force: true });
}
