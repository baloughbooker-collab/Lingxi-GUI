// 在纯 Node 里驱动 DshAdapter：真实拉起 dsh --profile acp，走完一次任务。
// 用法: node scripts/spike-dsh-acp.mjs ["任务指令"]；SPIKE_APPROVE=1 自动批准授权请求。
import { build } from 'esbuild'
import { pathToFileURL } from 'node:url'

const out = 'node_modules/.cache/lingxi-spike/dsh-adapter.mjs'
await build({
  entryPoints: ['electron/main/agent/dsh-adapter.ts'],
  bundle: true,
  platform: 'node',
  format: 'esm',
  outfile: out,
  logLevel: 'silent',
})
const { DshAdapter } = await import(pathToFileURL(out).href)

const instruction = process.argv[2] || '用一两句话说明这个项目是做什么的，不要修改任何文件。'
const adapter = new DshAdapter()
const events = []
const started = Date.now()

const timer = setTimeout(() => {
  console.log('[spike] 超时，强制结束')
  void adapter.disposeAll().finally(() => process.exit(1))
}, 240000)

const ok = await adapter.isAvailable()
console.log(`[spike] dsh available=${ok}`)
if (!ok) {
  clearTimeout(timer)
  process.exit(1)
}

await adapter.startTask(
  { taskId: 'spike-1', projectPath: process.cwd(), instruction },
  (ev) => {
    events.push(ev)
    const t = ((Date.now() - started) / 1000).toFixed(1)
    console.log(`[${t}s] ${ev.type}: ${JSON.stringify(ev).slice(0, 400)}`)
    if (ev.type === 'approval_needed' && process.env.SPIKE_APPROVE === '1') {
      setTimeout(() => {
        console.log(`[${t}s] 自动批准 ${ev.approvalId}`)
        void adapter.respondApproval(ev.taskId, ev.approvalId, true)
      }, 500)
    }
  },
)

clearTimeout(timer)
const final = events.find((e) => e.type === 'completed' || e.type === 'failed')
console.log('[spike] 事件数:', events.length, '| 收口:', final ? final.type : '无')
await adapter.disposeAll()
process.exit(final?.type === 'completed' ? 0 : 1)
