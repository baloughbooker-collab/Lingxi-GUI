// 渲染灵犀两个窗口的截图台：真实看板数据 + 真实样式，输出 PNG 供人工/模型审阅。
// 用法: node scripts/shot-ui.mjs [输出目录]
import { build } from 'esbuild'
import { spawn } from 'node:child_process'
import { existsSync, copyFileSync } from 'node:fs'
import { mkdirSync, mkdtempSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

if (process.argv.includes('--delivery')) {
  await import('./delivery-ui.mjs')
  process.exit(process.exitCode??0)
}
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const cache = path.join(root, 'node_modules/.cache/lingxi-shot')
const review = process.argv.includes('--review')
const outDir = path.resolve(process.argv.slice(2).find(a => a !== '--review') ?? path.join(cache, 'out'))
const realDataDir = process.env.APPDATA ? path.join(process.env.APPDATA, 'lingxi-agi') : ''
// 截图台只读真实看板：把 board.json 拷到缓存目录再加载，绝不写用户的真实数据目录
mkdirSync(cache, { recursive: true })
const dataDir = review ? mkdtempSync(path.join(cache, 'review-')) : path.join(cache, 'data')
const html = path.join(root, 'dist/renderer/index.html')

if (!existsSync(html)) {
  console.error('缺少 dist/renderer/index.html，先跑 npx vite build')
  process.exit(1)
}

mkdirSync(dataDir, { recursive: true })
const realBoard = path.join(realDataDir, 'board.json')
if (!review && existsSync(realBoard)) {
  copyFileSync(realBoard, path.join(dataDir, 'board.json'))
}
await build({
  stdin: {
    contents: `export { TrelloStore } from './electron/main/board/trello-store'
export { KanbanMirror } from './electron/main/board/kanban-mirror'`,
    resolveDir: root,
    loader: 'ts',
  },
  bundle: true,
  platform: 'node',
  format: 'cjs',
  outfile: path.join(cache, 'stores.cjs'),
  external: ['electron'],
  logLevel: 'silent',
})

const electron = path.join(root, 'node_modules/electron/dist/electron.exe')
const child = spawn(
  electron,
  [path.join(root, 'scripts/shot-ui-main.cjs')],
  {
    cwd: root,
    env: {
      ...process.env,
      SHOT_STORES: path.join(cache, 'stores.cjs'),
      SHOT_REVIEW: review ? '1' : '',
      SHOT_DATA_DIR: dataDir,
      SHOT_OUT_DIR: outDir,
      SHOT_HTML: html,
    },
    stdio: 'inherit',
  },
)
child.on('exit', (code) => process.exit(code ?? 1))
