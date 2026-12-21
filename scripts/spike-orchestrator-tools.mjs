// 假 Provider 验证：工具表下发、tool_call 转发、结果回填、系统播报排队。
import { EventEmitter } from 'node:events'
import { build } from 'esbuild'
import { pathToFileURL } from 'node:url'

const out = 'node_modules/.cache/lingxi-spike/orchestrator.mjs'
await build({
  entryPoints: ['electron/main/orchestrator.ts'],
  bundle: true,
  platform: 'node',
  format: 'esm',
  outfile: out,
  logLevel: 'silent',
})
const { LingxiOrchestrator } = await import(pathToFileURL(out).href)

class FakeProvider extends EventEmitter {
  id = 'fake'
  config = null
  prompts = []
  toolResults = []
  connected = false
  async connect(config) { this.config = config; this.connected = true }
  async disconnect() { this.connected = false }
  isConnected() { return this.connected }
  sendAudioChunk() {}
  sendTextPrompt(text) { this.prompts.push(text) }
  submitToolResult(callId, json) { this.toolResults.push({ callId, json }) }
  interrupt() {}
}

const failures = []
const check = (name, ok, detail = '') => {
  console.log(`${ok ? 'PASS' : 'FAIL'} ${name}${detail ? ' — ' + detail : ''}`)
  if (!ok) failures.push(name)
}

const provider = new FakeProvider()
let toolCalls = []
const persisted = []
const orchestrator = new LingxiOrchestrator({
  loadConfig: () => ({
    dashscopeApiKey: 'test-key',
    voice: 'Tina',
    silenceTimeoutSec: 0,
    activeProjectId: 'p1',
    projects: [{ id: 'p1', name: 'lingxi-agi', aliases: [], path: 'G:/x', defaultAgent: 'dsh' }],
  }),
  memory: { buildGreetingSystemPrompt: () => 'prompt', appendSessionSummary: () => {} },
  createProvider: () => provider,
  send: () => {},
  onChange: () => {},
  persistTranscripts: (items) => persisted.push([...items]),
  tools: [{ name: 'assign_coding_task', description: 'd', parameters: { type: 'object' } }],
  onToolCall: (callId, name, args, respond) => {
    toolCalls.push({ callId, name, args })
    respond(JSON.stringify({ ok: true }))
  },
})

// 重启恢复：历史替换初始就绪提示，新消息 id 不与历史冲突
orchestrator.restoreTranscripts([
  { id: 't7', role: 'bot', text: '完成：上一轮任务', timestamp: 1, final: true, source: 'lingxi-agi' },
])
orchestrator.systemSay('派单 → DSH · lingxi-agi：修 bug')
const restoredList = orchestrator.getTranscripts()
check(
  '群聊历史可恢复',
  restoredList.length === 2 && restoredList[0].id === 't7' && restoredList[1].role === 'system',
  JSON.stringify(restoredList.map((t) => t.id)),
)
check(
  '系统行可见派单指令',
  restoredList[1]?.text.includes('派单 → DSH · lingxi-agi：修 bug'),
)
check('字幕变化会回传落盘', persisted.length > 0)

await orchestrator.startSession()
check('tools 下发', provider.config?.tools?.length === 1, JSON.stringify(provider.config?.tools))

provider.emit('tool_call', 'call-1', 'assign_coding_task', { instruction: '修 bug' })
check('tool_call 转发', toolCalls.length === 1 && toolCalls[0].name === 'assign_coding_task')
check('工具结果回填', provider.toolResults.length === 1 && provider.toolResults[0].callId === 'call-1')

orchestrator.announce('任务完成了。')
check('空闲时直接播报', provider.prompts.length === 1 && provider.prompts[0].includes('任务完成了'))

provider.emit('audio_delta', Buffer.alloc(8))
orchestrator.announce('第二句')
check('播报中排队不打断', provider.prompts.length === 1 && provider.prompts[0].includes('任务完成了'))

provider.emit('response_done')
await new Promise((r) => setTimeout(r, 50))
check('说完后补播排队消息', provider.prompts.length === 2 && provider.prompts[1].includes('第二句'))

await orchestrator.stopSession()
check('挂断后不再播报', (orchestrator.announce('第三句'), provider.prompts.length === 2))

console.log(failures.length === 0 ? 'ALL PASS' : `FAILED: ${failures.join(', ')}`)
process.exit(failures.length === 0 ? 0 : 1)
