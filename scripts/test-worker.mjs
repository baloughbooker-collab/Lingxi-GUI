import assert from 'node:assert/strict';
import { buildSync } from 'esbuild';
import { createRequire } from 'node:module';
import { once } from 'node:events';
import http from 'node:http';
import { tmpdir } from 'node:os';
const mod = { exports: {} };
new Function(
  'module',
  'exports',
  'require',
  buildSync({
    stdin: {
      contents:
        "export * from './electron/main/agent/brain-adapter';export * from './electron/main/agent/ds-bot-adapter'",
      resolveDir: process.cwd(),
    },
    platform: 'node',
    format: 'cjs',
    bundle: true,
    write: false,
    external: ['electron'],
  }).outputFiles[0].text,
)(mod, mod.exports, createRequire(import.meta.url));
const { DsBotAdapter, BrainAdapter } = mod.exports;
const sent = [];
let mode = 'normal';
let polls = 0;
let abortWorker,stopResult;
const directCases = {
  balance:'余额不足', limit:'HTTP 429 Too Many Requests', errorPrefix:'API 错误：Insufficient Balance',
  noQuota:'额度已用完', exhausted:'额度耗尽', modelBalance:'模型额度不足', quota:'insufficient_quota',
  discussion:'已生成四个购物袋用例，包含余额不足和 HTTP 429 的提示',
  count:'429 条记录中已生成四个购物袋用例',
};
const lateCases = {
  lateQuota:'额度已用完', lateExhausted:'模型额度已耗尽',lateModel:'模型额度不足',
  lateBalance:'余额不足，请充值', late429:'HTTP 429 Too Many Requests',
  falseSuccess:'完成 余额不足', rateError:'完成 Error: rate_limit_exceeded',
  validText:'完成 模型额度不足的提示已核对，已生成四个购物袋用例。',
  explain:'完成 已生成四个购物袋用例，讨论余额不足及限流的提示。',
};
const delayedModes = [...Object.keys(lateCases),'late', 'foreign', 'wrongActor', 'wrongSession', 'progressOnly', 'lateFailure', 'cut', 'retry', 'cancelWait', 'wrongTicket', 'emptyBody'];
const server = http.createServer(async (req, res) => {
  const json = (value) => res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify(value));
  if (req.url === '/v1/runs/worker-a/cancel' && mode==='cancelWait') return json({runId:'worker-a',status:'stopped'});
  if (req.url === '/v1/health') return json({ ok: true });
  if (req.url === '/v1/groups')
    return json({ groups: [{ id: 'test', name: '隔离组', members: [{ name: '样例协作者' }] }] });
  if (req.url === '/v1/capabilities') return json({ token: { scopes: [] } });
  if (req.method === 'GET' && req.url.startsWith('/v1/groups/test/messages?') && delayedModes.includes(mode)) {
    polls++;
    const text = sent.at(-1).text;
    const ticket = text.match(/【工单 (LX-[a-f0-9-]+)】/)[1];
    const request = {kind:'user',sessionId:'session1',text,time:Date.now()-15,turn:127};
    const reply = {kind:'bot',sessionId:'session1',name:'样例协作者',text:ticket + ' 完成 已生成四个购物袋用例',time:Date.now(),turn:128};
    if(mode==='cancelWait'){setImmediate(()=>{stopResult=abortWorker()});return json({items:[request]})}
    if(mode==='retry' && polls===1){res.writeHead(503).end();return}
    if(mode==='late' && polls===1)return json({items:[request]});
    if(mode==='foreign')reply.time=request.time-100;
    if(mode==='wrongActor')reply.name='别的助手';
    if(mode==='wrongSession')reply.sessionId='其他会话';
    if(mode==='wrongTicket')reply.text='LX-12345 完成 已生成四个购物袋用例';
    if(mode==='progressOnly')reply.text=ticket+' 处理中';
    if(mode in lateCases)reply.text=ticket+' '+lateCases[mode];
    if(mode==='lateFailure')reply.text=ticket+' 失败 无法生成';
    return json({items:[request,reply,{...reply,text:'不相关的历史'}]});
  }
  if (req.url === '/v1/groups/test/messages' && req.method === 'POST') {
    let data = '';
    for await (const c of req) data += c;
    sent.push(JSON.parse(data));
    if(mode==='emptyBody'){res.writeHead(200).end();return}
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    const post = (event, body) =>
      res.write('event: ' + event + '\ndata: ' + JSON.stringify({ runId: 'worker-a', ...body }) + '\n\n');
    post('run.started', { sessionId: 'session1' });
    if(delayedModes.includes(mode)) {
      if(mode==='cut') {setTimeout(()=>res.destroy(),5);return}
      post('run.completed',{output:{text:'',messages:[]}});
    }
    if (mode in directCases) post('run.completed',{output:{text:directCases[mode]}});
    if (mode === 'normal') post('run.completed', { output: { text: '已生成四个购物袋用例' } });
    if (mode === 'empty') post('run.completed', {});
    if (mode === 'wrong') post('run.completed', { runId: 'worker-b', output: { text: '不相关的历史' } });
    if (mode === 'abort') post('run.stopped', {});
    if (mode === 'failed') post('run.failed', { error: { message: '离线' } });
    if (mode === 'disconnect') res.destroy();
    else res.end();
    return;
  }
  res.writeHead(404).end();
});
server.listen(0, '127.0.0.1');
await once(server, 'listening');
process.env.DS_BOT_API_ENDPOINT = 'http://127.0.0.1:' + server.address().port;
process.env.DS_BOT_API_TOKEN = 'temporary-test-only';
try {
  for (mode of ['normal', 'empty', 'wrong', 'abort', 'failed', 'disconnect', 'unknown', ...Object.keys(directCases), ...delayedModes]) {
    const before=sent.length;
    polls=0;
    const worker = new DsBotAdapter({
      dataDir: tmpdir(),
      receiptTimeoutMs: 240,
      receiptPollMs: 15,
      resolveTarget: () => ({ group: '隔离组', mentions: [mode === 'unknown' ? '未指定' : '样例协作者'] }),
    });
    const events = [],
      audit = [],
      steps = [];
    const adapter = new BrainAdapter(worker, async (leader, phase, dir, text) => {
      steps.push(phase);
      if (phase === 'plan')
        return JSON.stringify({ own: '购物袋核心实现与整合', worker: '按文档生成四个购物袋用例', check: ['下单'] });
      assert.ok(text.includes('已生成四个购物袋用例'));
      assert.ok(!text.includes('不相关的历史'));
      if (phase === 'execute') return '已核对';
      return JSON.stringify({
        summary: '已核对',
        pass: true,
        evidence: '四项检查均通过',
        checks: [{ item: '下单', proof: '四个用例通过', pass: true }],
      });
    });
    abortWorker=()=>adapter.cancelTask('case-'+mode);
    await adapter.startTask(
      {
        leader: 'codex',
        mentions: [mode === 'unknown' ? '未指定' : '样例协作者'],
        taskId: 'case-' + mode,
        instruction: '实现完整商城并补齐测试',
        projectPath: tmpdir(),
        reference: '此段测试参考资料不得转发',
        audit: (e) => audit.push(e),
      },
      (e) => events.push(e),
    );
    if(mode==='cancelWait'){assert.ok(stopResult);await stopResult;assert.ok(!events.some(e=>e.type==='completed'))}
    const success=['discussion','count','validText','explain','normal','late','retry','cut','emptyBody'].includes(mode);
    assert.equal(sent.length-before, mode==='unknown'?0:1,mode+' submissions');
    if(mode in lateCases)assert.equal(polls,1,mode+' should settle immediately');
    if(mode!=='cancelWait')assert.equal(events.at(-1).type, success ? 'completed' : 'failed', mode+JSON.stringify(events));
    if(success) assert.deepEqual(steps,['plan','execute','review']);
    else assert.deepEqual(steps, ['plan']);
    if(mode==='normal')assert.ok(audit.some((e) => e.text === 'worker-a'));
    await adapter.disposeAll();
  }
  assert.equal(sent.length, 6+Object.keys(directCases).length+delayedModes.length);
  for (const job of sent) {
    assert.deepEqual(job.mentions, ['样例协作者']);
    assert.ok(job.text.includes('按文档生成四个购物袋用例'));
    assert.doesNotMatch(job.text, /此段测试参考资料|完整商城/);
  }
  console.log(
    'PASS quota and rate errors, valid discussion, single dispatch, local DS Bot protocol, scoped delegation, empty, foreign run, stopped, failure, disconnect, unknown worker',
  );
} finally {
  server.closeAllConnections();
  server.close();
}
