/**
 * 零 Token 事件驱动等待器：订阅 DS Bot 本地 SSE (/v1/runs/:id/events)，
 * 群任务仅确认收到同轮正式回复，内容由总控复核。超时只查原 run，不重派。
 * 用法：node scripts/dsh-wait-run.mjs <runId> [--group=灵犀AGI开发组] [--timeout=1200]
 */
import {connect, sleep} from './dsh-client.mjs'
import {groupReply} from './dsh-group-reply.mjs'

const args = process.argv.slice(2);
const runId = args.find((a) => !a.startsWith('--')) || '';
const timeoutArg = args.find((a) => a.startsWith('--timeout='));
const timeoutSec = Math.max(30, Number(timeoutArg?.split('=')[1] || 1200) || 1200);

if (!runId) {
  console.error('Usage: node scripts/dsh-wait-run.mjs <runId> [--timeout=1200]');
  process.exit(2);
}

const {apiGet, headers, baseUrl} = connect('[dsh-wait]')
const TERMINAL = new Set(['completed', 'failed', 'stopped']);
const TERMINAL_EVENTS = new Set(['run.completed', 'run.failed', 'run.stopped']);
async function waitGroupReply(run, deadline) {
  const route = `/v1/groups/${encodeURIComponent(run.target.id)}`;
  while (Date.now() < deadline) {
    try {
      const signal = AbortSignal.timeout(Math.max(1, Math.min(8000, deadline - Date.now())));
      const group = await apiGet(route, signal);
      if (group.busy === false && !group.working?.length) {
        const page = await apiGet(route + '/messages?limit=50', signal);
        const reply = groupReply(run, group, page);
        if (reply) return reply;
      }
    } catch { /* A missing snapshot is never evidence of completion. */ }
    await sleep(Math.max(0, Math.min(4000, deadline - Date.now())));
  }
  throw Error(`Unconfirmed group reply for ${runId}. Check history / resume this run only. Do not resend.`);
}

async function waitViaSse(deadlineMs) {
  let lastEventId = '';

  while (Date.now() < deadlineMs) {
    const run = await apiGet(`/v1/runs/${encodeURIComponent(runId)}`, AbortSignal.timeout(Math.max(1,deadlineMs-Date.now())));
    if (TERMINAL.has(run.status)) {
      if (run.status !== 'completed') throw Error(`${runId}: ${run.status}`);
      if (run.target?.kind === 'group') return waitGroupReply(run, deadlineMs);
      if (!run.output?.text?.trim()) throw Error(`Empty result for ${runId}. Check history. Do not resend.`);
      return { status: run.status, summary: run.output.text };
    }

    try {
      const res = await fetch(baseUrl + '/v1/runs/' + encodeURIComponent(runId) + '/events', {
        headers: {...headers, Accept: 'text/event-stream', ...(lastEventId ? {'Last-Event-ID': lastEventId} : {})},
        signal: AbortSignal.timeout(Math.max(1000, deadlineMs - Date.now()))
      })
      if (res.ok && res.body) {
        let pending = ''
        events: for await (const chunk of res.body.pipeThrough(new TextDecoderStream())) {
          const blocks = (pending + chunk).split(/\r?\n\r?\n/)
          pending = blocks.pop()
          for (const block of blocks) {
            let event = ''
            for (const line of block.split(/\r?\n/)) {
              if (line.startsWith('id:')) lastEventId = line.slice(3).trim()
              if (line.startsWith('event:')) event = line.slice(6).trim()
            }
            if (TERMINAL_EVENTS.has(event)) break events
          }
        }
      }
    } catch { /* Re-read the same run after an interrupted stream. */ }
    await sleep(1500);
  }
  throw new Error(`Timeout waiting for ${runId} (${timeoutSec}s)`);
}

waitViaSse(Date.now() + timeoutSec * 1000)
  .then((res) => {
    if (res.status === 'run_output_review' || res.status === 'late_line_review') {
      console.warn(res.status === 'late_line_review' ? '[dsh-wait] 同轮延迟反馈，待复核。请勿重派。' : '[dsh-wait] 已有任务结果，未见正式群回帖，待复核。请勿重派。', JSON.stringify(res));
      process.exit(2);
    }
    console.log(res.status === 'reply_received' ? '[dsh-wait] REPLY (review required):' : '[dsh-wait] DONE:', JSON.stringify(res));
    process.exit(0);
  })
  .catch((err) => {
    console.error('[dsh-wait] ERR:', err instanceof Error ? err.message : String(err));
    process.exit(1);
  });
