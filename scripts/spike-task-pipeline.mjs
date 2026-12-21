// 真实 DSH 任务穿过生产代码路径：TaskRunner(assign) → DshAdapter → ACP → 事件回写。
// 用法: node scripts/spike-task-pipeline.mjs ["任务指令"]
import { build } from 'esbuild'
import { pathToFileURL } from 'node:url'

const cache = 'node_modules/.cache/lingxi-spike'
await build({
  entryPoints: ['electron/main/task-runner.ts'],
  bundle: true,
  platform: 'node',
  format: 'esm',
  outfile: `${cache}/task-runner.mjs`,
  external: [],
  logLevel: 'silent',
})
await build({
  entryPoints: ['electron/main/agent/dsh-adapter.ts'],
  bundle: true,
  platform: 'node',
  format: 'esm',
  outfile: `${cache}/dsh-adapter.mjs`,
  logLevel: 'silent',
})
await build({
  entryPoints: ['electron/main/store/transcript-store.ts'],
  bundle: true,
  platform: 'node',
  format: 'esm',
  outfile: `${cache}/transcript-store.mjs`,
  logLevel: 'silent',
})
await build({
  entryPoints: ['electron/main/board/trello-store.ts'],
  bundle: true,
  platform: 'node',
  format: 'esm',
  outfile: `${cache}/trello-store.mjs`,
  logLevel: 'silent',
})
await build({
  entryPoints: ['electron/main/board/kanban-mirror.ts'],
  bundle: true,
  platform: 'node',
  format: 'esm',
  outfile: `${cache}/kanban-mirror.mjs`,
  logLevel: 'silent',
})
const { TaskRunner } = await import(pathToFileURL(`${cache}/task-runner.mjs`).href)
const { DshAdapter } = await import(pathToFileURL(`${cache}/dsh-adapter.mjs`).href)
const { TranscriptStore } = await import(pathToFileURL(`${cache}/transcript-store.mjs`).href)
const { KanbanMirror } = await import(pathToFileURL(`${cache}/kanban-mirror.mjs`).href)
const { TrelloStore } = await import(pathToFileURL(`${cache}/trello-store.mjs`).href)

const instruction = process.argv[2] || '只回答一个问题：当前目录 package.json 的 name 字段是什么？不要修改任何文件。'
const adapter = new DshAdapter()
const speaks = []
const bots = []
const notes = []
const phases = []
let toolResult = null
let resolveSettled
const settled = new Promise((r) => (resolveSettled = r))

const runner = new TaskRunner({
  loadConfig: () => ({
    activeProjectId: 'p1',
    projects: [
      { id: 'p1', name: 'lingxi-agi', aliases: ['灵犀'], path: process.cwd(), defaultAgent: 'dsh' },
    ],
  }),
  adapter,
  bot: (source, text) => {
    bots.push({ source, text })
    console.log(`[bot:${source}]`, text)
  },
  note: (text) => {
    notes.push(text)
    console.log('[note]', text)
  },
  speak: (text) => {
    speaks.push(text)
    console.log('[speak]', text)
  },
  onChange: (phase) => {
    phases.push(phase)
    console.log('[phase]', phase)
    if (phase === 'settled') resolveSettled()
  },
})

const started = Date.now()
const timer = setTimeout(() => {
  console.log('[spike] 超时')
  void adapter.disposeAll().finally(() => process.exit(1))
}, 240000)

runner.assign(instruction, (json) => {
  toolResult = JSON.parse(json)
  console.log('[tool-result]', json)
})

// 忙时再派一个，应该被挡下
runner.assign('再派一个任务', (json) => {
  const res = JSON.parse(json)
  console.log(`[busy-guard] ok=${res.ok} error=${res.error ?? ''}`)
  if (res.ok !== false) {
    console.log('[spike] 忙时未拦截，失败')
    process.exit(1)
  }
})

await settled
clearTimeout(timer)
const task = runner.getTask()
const failures = []
const check = (name, ok, detail = '') => {
  console.log(`${ok ? 'PASS' : 'FAIL'} ${name}${detail ? ' — ' + detail : ''}`)
  if (!ok) failures.push(name)
}

check('工具回执为已开始', toolResult?.ok === true)
check('阶段覆盖 working → settled', phases.includes('working') && phases.includes('settled'), phases.join(','))
check('任务状态 completed', task?.status === 'completed', task?.status ?? 'null')
check('步骤数 > 0', (task?.stepCount ?? 0) > 0, String(task?.stepCount))
check('群聊有派单出站指令', notes.some((t) => t.startsWith('派单 → DSH · lingxi-agi：')), notes[0] ?? '')
check('群聊有领任务消息', bots.some((b) => b.text.startsWith('已接单')))
check('群聊有进度消息', bots.some((b) => b.text.includes('执行')))
check('群聊有完成消息', bots.some((b) => b.text.startsWith('完成：')))
check(
  '完成消息是一句话',
  bots.some((b) => b.text.startsWith('完成：') && b.text.length <= 120),
)
check('语音播报回调', speaks.some((t) => t.includes('完成了')))
check('状态查询可用', runner.statusPayload().task?.status === 'completed')

// firstSentence 的单测
const { firstSentence } = await import(pathToFileURL(`${cache}/task-runner.mjs`).href)
check('firstSentence 去代码块', firstSentence('字段是 ```json\n"name": "x"\n``` 其余。') === '字段是 其余。', firstSentence('字段是 ```json\n"name": "x"\n``` 其余。'))
check('firstSentence 截一句', firstSentence('第一句。第二句。') === '第一句。')

// 群聊记录落盘/恢复：只保存 final 条目，重启后可按同一顺序读回
const { mkdtempSync, rmSync } = await import('node:fs')
const { tmpdir } = await import('node:os')
const { join } = await import('node:path')
const tmpDir = mkdtempSync(join(tmpdir(), 'lingxi-transcripts-'))
const store = new TranscriptStore(tmpDir)
store.save([
  { id: 't1', role: 'user', text: '把任务派给灵犀', timestamp: 1, final: true },
  { id: 't2', role: 'assistant', text: '思…', timestamp: 2, final: false },
  { id: 't3', role: 'bot', text: '完成：done', timestamp: 3, final: true, source: 'lingxi-agi' },
])
store.flush()
const restored = store.load(60)
check(
  '群聊记录可落盘并恢复',
  restored.length === 2 && restored[0].text === '把任务派给灵犀' && restored[1].source === 'lingxi-agi',
  JSON.stringify(restored.map((t) => t.id)),
)
rmSync(tmpDir, { recursive: true, force: true })

// 看板镜像：读真实 DSH 状态文件，四列 + 分析 + 定长摘要
const mirror = new KanbanMirror()
const board = mirror.refresh()
check('看板可读', board.ok, board.error ?? '')
check('看板有四列', ['acceptance', 'attention', 'running', 'recent'].every((k) => Array.isArray(board.columns[k])))
check('看板有分析数据', Boolean(board.analytics?.totals) && (board.analytics?.completionTrend.length ?? 0) === 7)
check('看板摘要有界', board.digest.length > 0 && board.digest.length <= 420, `${board.digest.length} 字`)
console.log('[board]', board.digest)
console.log(
  '[board:columns]',
  JSON.stringify(Object.fromEntries(Object.entries(board.columns).map(([k, v]) => [k, v.length]))),
)
console.log('[board:analytics]', JSON.stringify(board.analytics?.tokens), JSON.stringify(board.analytics?.cycleTimeHours))
mirror.dispose()

// 灵犀自己的看板：建卡、跨列拖动、编辑、删除、落盘重载
const boardDir = mkdtempSync(join(tmpdir(), 'lingxi-board-'))
const trello = new TrelloStore({ dir: boardDir })
const colA = trello.snapshot().columns[0].id
const colB = trello.snapshot().columns[1].id
trello.dispatch({ type: 'add-card', columnId: colA, title: '写 Trello 看板' })
trello.dispatch({ type: 'add-card', columnId: colA, title: '接语音简报' })
const [first, second] = trello.snapshot().cards
trello.dispatch({ type: 'move-card', id: first.id, columnId: colB, index: 0 })
const moved = trello.snapshot().cards.find((c) => c.id === first.id)
check('卡片可跨列拖动', moved?.columnId === colB, moved?.columnId ?? 'null')
trello.dispatch({
  type: 'update-card',
  id: second.id,
  patch: { note: '拖到进行中', priority: 'high', tags: ['灵犀'], checklist: [{ id: 'k1', text: '列', done: true }] },
})
const edited = trello.snapshot().cards.find((c) => c.id === second.id)
check('卡片可编辑', edited?.priority === 'high' && edited?.checklist.length === 1, JSON.stringify(edited?.tags))
trello.dispatch({ type: 'add-column', title: '冻结' })
check('可自定义列', trello.snapshot().columns.length === 5)
trello.dispatch({ type: 'remove-card', id: second.id })
check('卡片可删除', trello.snapshot().cards.length === 1)
const reloaded = new TrelloStore({ dir: boardDir }).snapshot()
check('看板可落盘重载', reloaded.cards.length === 1 && reloaded.columns.length === 5, `${reloaded.cards.length} 卡 / ${reloaded.columns.length} 列`)
for (const id of ['todo', 'review', 'done']) trello.dispatch({ type: 'remove-column', id })
const shrunk = trello.snapshot()
check('删列不丢卡片', shrunk.cards.length === 1, `${shrunk.cards.length} 卡`)
trello.dispatch({ type: 'restore-columns' })
const restoredCols = trello.snapshot().columns
check(
  '默认列可恢复',
  ['todo', 'doing', 'review', 'done'].every((id) => restoredCols.some((c) => c.id === id)) &&
    restoredCols.some((c) => c.title === '冻结'),
  restoredCols.map((c) => `${c.id}:${c.title}`).join(','),
)
// 列都在时恢复必须什么都不动：列顺序、卡片位置都不许变
const orderBefore = trello.snapshot().columns.map((c) => c.id).join(',')
const frozenId = restoredCols.find((c) => c.title === '冻结').id
trello.dispatch({ type: 'move-column', id: 'done', index: 0 })
const orderMoved = trello.snapshot().columns.map((c) => c.id).join(',')
trello.dispatch({ type: 'restore-columns' })
check(
  '列齐全时恢复不改动布局',
  orderMoved === trello.snapshot().columns.map((c) => c.id).join(',') && orderMoved !== orderBefore,
  orderMoved,
)
// 自定义列里的 DSH 卡片不许被恢复挪走
const archived = trello.dispatch({ type: 'add-card', columnId: frozenId, title: '归档卡' }).cards.find((c) => c.title === '归档卡')
trello.dispatch({ type: 'remove-column', id: 'review' })
trello.dispatch({ type: 'restore-columns' })
check(
  '恢复不动自定义列里的卡片',
  trello.snapshot().cards.find((c) => c.id === archived.id)?.columnId === frozenId,
  trello.snapshot().cards.find((c) => c.id === archived.id)?.columnId ?? 'null',
)
// 手动拖过的 DSH 卡不许被恢复拽走；系统导入的才重新归位
const dshTasks = [
  { id: 'sp-done', title: 'DSH 已完成任务', status: 'done', running: false, signal: null, progressLabel: null, activityAt: Date.now(), sessionId: null, tags: [], priority: '', reason: '' },
  { id: 'sp-run', title: 'DSH 进行中任务', status: 'in_progress', running: true, signal: null, progressLabel: null, activityAt: Date.now(), sessionId: null, tags: [], priority: '', reason: '' },
]
trello.syncFromTasks(dshTasks, { includeDone: true })
const doneCard = trello.snapshot().cards.find((c) => c.dshTaskId === 'sp-done')
trello.dispatch({ type: 'move-card', id: doneCard.id, columnId: 'todo', index: 0 })
trello.dispatch({ type: 'remove-column', id: 'done' })
trello.dispatch({ type: 'restore-columns' })
const afterRestore = trello.snapshot()
check(
  '恢复不覆盖手动摆放',
  afterRestore.cards.find((c) => c.id === doneCard.id)?.columnId === 'todo',
  afterRestore.cards.find((c) => c.id === doneCard.id)?.columnId ?? 'null',
)
check(
  '恢复会重新归位系统导入的卡',
  afterRestore.cards.find((c) => c.dshTaskId === 'sp-run')?.columnId === 'doing',
  afterRestore.cards.find((c) => c.dshTaskId === 'sp-run')?.columnId ?? 'null',
)
// 列满了就整体拒绝，不许砍用户自己建的列
const fullDir = mkdtempSync(join(tmpdir(), 'lingxi-board-full-'))
const full = new TrelloStore({ dir: fullDir })
for (const id of ['todo', 'doing', 'review', 'done']) full.dispatch({ type: 'remove-column', id })
for (let i = 0; i < 12; i++) full.dispatch({ type: 'add-column', title: `C${i}` })
const refused = full.dispatch({ type: 'restore-columns' })
check(
  '列满时恢复被拒绝且不丢列',
  refused.ok === false && refused.columns.length === 12 && Boolean(refused.error),
  `${refused.columns.length} 列 / ${refused.error ?? 'no error'}`,
)
rmSync(fullDir, { recursive: true, force: true })

// 用户亲手删掉的 DSH 卡不再导回；老看板里「导过但卡丢了」的任务，还在跑的必须补回来
const { readFileSync, writeFileSync } = await import('node:fs')
const baseTask = (id, status, running) => ({
  id,
  title: `T-${id}`,
  status,
  running,
  signal: null,
  progressLabel: null,
  activityAt: Date.now(),
  sessionId: null,
  tags: [],
  priority: '',
  reason: '',
})
const hiddenDir = mkdtempSync(join(tmpdir(), 'lingxi-board-hidden-'))
const hidden = new TrelloStore({ dir: hiddenDir })
hidden.syncFromTasks([baseTask('h-run', 'in_progress', true)], { includeDone: true })
hidden.dispatch({ type: 'remove-card', id: hidden.snapshot().cards[0].id })
hidden.syncFromTasks([baseTask('h-run', 'in_progress', true)], { includeDone: true })
check(
  '用户删掉的 DSH 卡不再导回',
  hidden.snapshot().cards.every((c) => c.dshTaskId !== 'h-run'),
  hidden.snapshot().cards.map((c) => c.dshTaskId ?? 'local').join(','),
)
rmSync(hiddenDir, { recursive: true, force: true })

const legacyDir = mkdtempSync(join(tmpdir(), 'lingxi-board-legacy-'))
const legacy = new TrelloStore({ dir: legacyDir })
legacy.syncFromTasks([baseTask('lg-run', 'in_progress', true), baseTask('lg-done', 'done', false)], { includeDone: true })
const legacyFile = join(legacyDir, 'board.json')
const legacyState = JSON.parse(readFileSync(legacyFile, 'utf8'))
legacyState.cards = legacyState.cards.filter((c) => c.dshTaskId === null)
writeFileSync(legacyFile, JSON.stringify(legacyState))
const legacy2 = new TrelloStore({ dir: legacyDir })
legacy2.syncFromTasks([baseTask('lg-run', 'in_progress', true), baseTask('lg-done', 'done', false)], { includeDone: true })
const legacyIds = legacy2.snapshot().cards.map((c) => c.dshTaskId)
check('还在跑的 DSH 任务丢了卡会补回来', legacyIds.includes('lg-run'), legacyIds.join(','))
check('已完成的 DSH 任务丢了卡不再导回', !legacyIds.includes('lg-done'), legacyIds.join(','))
rmSync(legacyDir, { recursive: true, force: true })

// 卡片满了导不进去时，不许把任务永久拉黑
const crowdedDir = mkdtempSync(join(tmpdir(), 'lingxi-board-crowded-'))
const crowded = new TrelloStore({ dir: crowdedDir })
const crowdedTodo = crowded.snapshot().columns[0].id
for (let i = 0; i < 240; i++) crowded.dispatch({ type: 'add-card', columnId: crowdedTodo, title: `C${i}` })
crowded.syncFromTasks([baseTask('full-1', 'in_progress', true)], { includeDone: true })
const crowdedState = JSON.parse(readFileSync(join(crowdedDir, 'board.json'), 'utf8'))
check(
  '卡片满时导不进去也不会把任务拉黑',
  crowdedState.cards.length === 240 && !crowdedState.dshSeen.includes('full-1'),
  `${crowdedState.cards.length} 卡 / seen=${crowdedState.dshSeen.length}`,
)
crowded.dispatch({ type: 'remove-card', id: crowded.snapshot().cards[0].id })
crowded.syncFromTasks([baseTask('full-1', 'in_progress', true)], { includeDone: true })
check(
  '腾出位置后同一个任务能导进来',
  crowded.snapshot().cards.some((c) => c.dshTaskId === 'full-1'),
  crowded.snapshot().cards.length + ' 卡',
)
rmSync(crowdedDir, { recursive: true, force: true })

// 灵犀派单的 run：立刻建卡、进度实时刷、系统摆的卡跟着状态换列、用户拖过的不动
const runDir = mkdtempSync(join(tmpdir(), 'lingxi-board-run-'))
const runStore = new TrelloStore({ dir: runDir })
runStore.dispatch({ type: 'run-update', runId: 'run-1', title: '排查未完成任务', status: 'in_progress', running: true, progress: 'DSH 已接单' })
let runCard = runStore.snapshot().cards.find((c) => c.runId === 'run-1')
check('派单会立刻建卡', runCard?.columnId === 'doing' && runCard.dshRunning === true, runCard?.columnId ?? 'null')
runStore.dispatch({ type: 'run-update', runId: 'run-1', status: 'done', running: false, progress: '完成：已分派' })
runCard = runStore.snapshot().cards.find((c) => c.runId === 'run-1')
check(
  '系统摆的派单卡跟着状态换列',
  runCard?.columnId === 'done' && runCard.dshProgress === '完成：已分派',
  `${runCard?.columnId ?? 'null'} / ${runCard?.dshProgress ?? ''}`,
)
runStore.dispatch({ type: 'move-card', id: runCard.id, columnId: 'todo', index: 0 })
runStore.dispatch({ type: 'run-update', runId: 'run-1', status: 'in_progress', running: true, progress: '又跑起来了' })
check(
  '用户拖过的派单卡不被状态拽走',
  runStore.snapshot().cards.find((c) => c.runId === 'run-1')?.columnId === 'todo',
  runStore.snapshot().cards.find((c) => c.runId === 'run-1')?.columnId ?? 'null',
)
runStore.dispatch({ type: 'run-update', runId: 'run-2', status: 'in_progress', running: true })
check('没有标题的 run 不建空卡', runStore.snapshot().cards.every((c) => c.runId !== 'run-2'))
check('派单卡可落盘重载', Boolean(new TrelloStore({ dir: runDir }).snapshot().cards.find((c) => c.runId === 'run-1')))
rmSync(runDir, { recursive: true, force: true })

check('看板摘要定长', trello.snapshot().digest.length > 0 && trello.snapshot().digest.length <= 260, trello.snapshot().digest)
console.log('[trello]', trello.snapshot().digest)
rmSync(boardDir, { recursive: true, force: true })

console.log(`[spike] 耗时 ${((Date.now() - started) / 1000).toFixed(1)}s`)
await adapter.disposeAll()
console.log(failures.length === 0 ? 'ALL PASS' : `FAILED: ${failures.join(', ')}`)
process.exit(failures.length === 0 ? 0 : 1)
