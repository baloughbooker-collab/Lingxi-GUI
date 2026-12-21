// 用同一份主进程、preload 和页面实测。替换外部 CLI、麦克风、开机设置和真实用户目录。
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { spawn } from 'node:child_process';
import { build } from 'esbuild';
import { createRequire } from 'node:module';

const cache = path.resolve('node_modules/.cache/lingxi-shot');
fs.mkdirSync(cache, { recursive: true });
const dir = fs.mkdtempSync(path.join(cache, 'delivery-'));
const project = path.join(dir, '微光咖啡');
fs.mkdirSync(project);
const studio = process.argv.includes('--studio');
const health = process.argv.includes('--runtime-health');
if (health && (studio || process.argv.includes('--local-usage'))) throw Error('Use the standalone runtime check');
// Keep the standard UI check reproducible even on computers without DSH history.
if (studio && !process.argv.includes('--local-usage')) {
  const { zstdCompressSync } = await import('node:zlib');
  const folder = path.join(dir, 'sample-dsh', 'sessions', 'example');
  fs.mkdirSync(folder, { recursive: true });
  const rows = [
    { type: 'session', id: 'example', cwd: '示例项目' },
    { type: 'assistant/message', time: Date.now(), data: { usage: { inputTokens: 32, outputTokens: 10 } } },
  ];
  fs.writeFileSync(
    path.join(folder, 'session.v4.jsonl.zstd'),
    zstdCompressSync(Buffer.from(rows.map((r) => JSON.stringify(r)).join('\n') + '\n')),
  );
  process.env.DSH_HOME = path.join(dir, 'sample-dsh');
}
const island = process.argv.includes('--island');
const memoryLibrary = process.argv.includes('--memory-library');
if (memoryLibrary && (studio || island || health || process.argv.includes('--local-usage'))) {
  throw Error('Memory uses its own offline fixture');
}
const out = path.resolve(memoryLibrary ? 'docs/reports/memory-temporary' : island ? (process.env.LX_TEST_NO_GL==='1' ? 'node_modules/.cache/island7-fallback' : 'docs/reports/T51') : health ? 'docs/reports/co004' : 'docs/reports/v041');
fs.mkdirSync(out, { recursive: true });
const file = path.join(dir, 'fixture.cjs');
const sample = process.env.LX_CODEX_PAGE || path.resolve('scripts/fixtures/coffee.html');
const other = process.env.LX_AGY_PAGE;
const live = process.argv.includes('--live-codex');
const vad = process.argv.includes('--vad');
const chat = process.argv.includes('--chat');
const spoken = live || vad || chat || process.argv.includes('--speech');
if ((health || memoryLibrary) && spoken) throw Error('Runtime health is an offline check');
const demo = fs.readFileSync(memoryLibrary ? 'scripts/memory-library-probe.cjs' : island ? 'scripts/island-probe.cjs' : health ? 'scripts/runtime-health-probe.cjs' : studio ? 'scripts/studio-probe.cjs' : 'scripts/delivery-probe.cjs', 'utf8');
if (studio) {
  if (spoken) throw Error('Studio is an offline check');
  fs.cpSync('weiguang-coffee', path.join(project, 'weiguang-coffee'), { recursive: true });
  const now = Date.now();
  const record = process.env.LX_REVIEW_FILE
    ? JSON.parse(fs.readFileSync(process.env.LX_REVIEW_FILE, 'utf8'))
    : {
        id: 'task-91da5999-b201-4ed9-ba3d-24d357540abc',
        title: '商城，首页咖啡商城首页',
        state: 'failed',
        artifacts: [],
        version: 1,
        leader: 'codex',
        created: now,
        lastActivityAt: now,
        attention: 'waiting',
        message: '验收未通过',
        entries: [{ stage: '执行报告', text: '[商城](./weiguang-coffee/index.html)', at: now }],
      };
  if (!/^task-[a-f0-9-]{36}$/.test(record.id) || record.state !== 'failed') throw Error('Expected one failed record');
  fs.mkdirSync(path.join(dir, 'deliveries'));
  fs.writeFileSync(
    path.join(dir, 'deliveries', record.id + '.json'),
    JSON.stringify({ ...record, projectId: 'demo', project: '微光咖啡', workspace: project }),
  );
}
const asr = path.resolve('node_modules/.cache/lx-voice/measured.json');
const samples = !memoryLibrary && fs.existsSync(asr) ? JSON.parse(fs.readFileSync(asr, 'utf8')) : [];
fs.writeFileSync(
  path.join(dir, 'config.json'),
  JSON.stringify({
    taskVoiceFeedback: live,
    activeProjectId: 'demo',
    projects: [{ id: 'demo', name: '微光咖啡', aliases: ['咖啡商城'], path: project }],
  }),
);
if (memoryLibrary) {
  const configFile = path.join(dir, 'config.json');
  const config = JSON.parse(fs.readFileSync(configFile, 'utf8'));
  const shop = path.join(dir, '线上', 'shop');
  const store = path.join(dir, '门店', 'shop');
  for (const folder of [shop, store]) fs.mkdirSync(folder, { recursive: true });
  config.projects.push({ id: 'shop', name: '山野集市', aliases: [], path: shop },
    { id: 'store', name: '门店助手', aliases: [], path: store });
  fs.writeFileSync(configFile, JSON.stringify(config));
  const now = Date.now();
  const entry = (key, value, hours, pinned = false) => ({ key, value, updatedAt: now - hours * 3600000, pinned });
  const key = dir => 'path:' + dir.replaceAll('\\', '/').toLowerCase();
  const local = path.join(dir, 'memory');
  fs.mkdirSync(local);
  const memories = { version: 2, lastMorningDigestDate: null,
    global: [
      entry('tone_style', '汇报时先说结论，需要我做决定的事再单独讲。', 1, true),
      entry('primary_stack', '桌面应用常用 TypeScript 和 React。', 32),
    ],
    repos: {
      [key(project)]: [
        entry('project_note', '咖啡商城首页主推当季手冲，商品价格以人民币显示。', 2),
        entry('last_task', '已核对购物车数量变化，下一步确认移动端的结算流程。', 23),
      ],
      [key(shop)]: [entry('project_note', '首页使用山林摄影和米白色背景，每周五更新本周精选。', 4)],
      [key(store)]: [entry('project_note', '收银页仅展示今日到店自提订单。', 8)],
      shop: [entry('project_note', '保留旧版订单编号，等待核对归属。', 58)],
    },
  };
  const sessions = ['讨论了新品海报的构图，决定先做两版草图。', '讨论了周末市集的配送方案，尚未确认。\n' +
    '同城顾客可以选择门店自提，异地订单需要先核对快递费用。结算页应当显示预计送达时间，若商品暂时缺货，允许用户只对有货的商品下单。待门店确认营业时间后再安排试用。\n最后一行 <b>原始文本</b>']
    .map((summary, i) => ({ project: '微光咖啡', repo: key(project), outcome: 'chat', summary,
      timestamp: new Date(now - (i + 1) * 86400000).toISOString() }));
  fs.writeFileSync(path.join(local, 'memory-v2.json'), JSON.stringify(memories));
  fs.writeFileSync(path.join(local, 'sessions.jsonl'), sessions.map(s => JSON.stringify(s)).join('\n') + '\n');
}
let code = fs
  .readFileSync('electron/main/index.ts', 'utf8')
  .replaceAll('\r\n', '\n')
  .replaceAll('__dirname', JSON.stringify(path.resolve('dist/main')))
  .replace('const gotLock = isSmokeTest ? true : app.requestSingleInstanceLock();', 'const gotLock=true;')
  .replace(
    'new ConfigStore(isSmokeTest ? app.getPath("userData") : undefined)',
    'new ConfigStore(' + JSON.stringify(dir) + ')',
  )
  .replace(
    /    boardMirror = new KanbanMirror\(\{[^]*?    taskRunner = new TaskRunner/,
    '    taskRunner = new TaskRunner',
  )
  .replace('new BrainAdapter(dsBotAdapter)', 'new BrainAdapter(dsBotAdapter, demoInvoke)')
  .replace('loadApiKey: () => configStore.load().dashscopeApiKey', 'loadApiKey: () => ""')
  .replace(
    /    boardMirror.start\(\);[^]*?    voiceReview = new VoiceReview/,
    '    registerIpc(); createMainWindow();\n    voiceReview = new VoiceReview',
  )
  .replace(
    /    powerMonitor.on\('resume'[^]*?\n  \}\);/,
    '    await demo().then(()=>app.exit(0),e=>{console.error(e);app.exit(1)});\n  });',
  )
  .replaceAll('if (boardRequested) win.show();', 'if (boardRequested) win.showInactive();')
  .replaceAll('win.show();', 'win.showInactive();')
  .replaceAll('boardWindow.focus();', 'boardWindow.showInactive();')
  .replaceAll('webPreferences: {', 'webPreferences: {backgroundThrottling:false,')
  .replace(/(webPreferences: \{backgroundThrottling:false,\s+preload:[^\n]+\s+)backgroundThrottling:false,/g, '$1');
if (
  code.includes('applyAutoLaunch(startupCfg.') ||
  code.includes('    boardMirror.start();') ||
  !code.includes('await demo()')
)
  throw Error('Fixture isolation incomplete');
if (studio)
  code = code
    .replaceAll('screen.getCursorScreenPoint()', '(fixtureCursor ?? screen.getCursorScreenPoint())')
    .replaceAll('previewWindow.show();', 'previewWindow.showInactive();')
    .replaceAll('previewWindow.focus();', 'previewWindow.showInactive();')
    .replaceAll('boardWindow.show();', 'boardWindow.showInactive();');
if (live)
  code = code.replace(
    'new BrainAdapter(dsBotAdapter, demoInvoke)',
    'new BrainAdapter({isAvailable:async()=>false,disposeAll:async()=>{},cancelTask:async()=>{}})',
  );
if (spoken)
  code = code
    .replace(
      'send: (channel, payload) => mainWindow?.webContents.send(channel, payload),',
      "send: (channel, payload) => {if(channel==='lingxi:audio-delta'){lastAudio=Date.now();if(!sampleAudio)sampleAudio=lastAudio;}},",
    )
    .replace(
      '    memoryStore = new MemoryStore',
      '    const testVoice = new ConfigStore().load(); const {dashscopeApiKey, dashscopeWorkspaceId, realtimeModel, voice, realtimeEndpoint}=testVoice; Object.assign(configStore.load(), {dashscopeApiKey, dashscopeWorkspaceId,realtimeModel,voice,realtimeEndpoint});\n    memoryStore = new MemoryStore',
    );
if (
  spoken &&
  (!code.includes('!sampleAudio') ||
    !code.includes('const testVoice = ') ||
    code.includes('send: (channel, payload) => mainWindow'))
)
  throw Error('Voice fixture isolation incomplete');
if (studio)
  code = code.replace(
    'return reading;',
    `return reading.then(r=>{const groups=new Map();const names=[];for(const item of r.rows){if(!groups.has(item.project))groups.set(item.project,names[groups.size]??'工作区 '+(groups.size+1));item.project=groups.get(item.project);item.task='任务 '+item.session.slice(-4);}return r;});`,
  );
code +=
  '\nconst fixture=' +
  JSON.stringify({
    dir,
    project,
    out,
    sample,
    other,
    samples,
    spoken,
    live,
    vad,
    chat,
    voiceDir: path.dirname(asr),
    record: process.argv.includes('--record'),
  }) +
  ';\n' +
  demo;
await build({
  stdin: { contents: code, loader: 'ts', resolveDir: path.resolve('electron/main') },
  outfile: file,
  bundle: true,
  platform: 'node',
  target: 'node22',
  format: 'cjs',
  external: ['koffi', 'electron', 'sherpa-onnx-node', '@deepseek-ai/*'],
});
const env = { ...process.env, LINGXI_OPS_RUN_DIR: dir, VITE_DEV_SERVER_URL: '', DASHSCOPE_API_KEY: '' };
if (health || memoryLibrary) {
  env.APPDATA = dir;
  env.DSH_HOME = path.join(dir, 'mock-dsh');
}
delete env.ELECTRON_RUN_AS_NODE;
const child = spawn(
  createRequire(import.meta.url)('electron'),
  [file, '--user-data-dir=' + (spoken ? path.join(process.env.APPDATA, 'lingxi-agi') : path.join(dir, 'electron'))],
  { stdio: 'inherit', env, windowsHide: true },
);
const stop = setTimeout(() => child.kill(), live ? 630000 : studio ? 180000 : 90000);
const status = await new Promise((resolve) => child.once('exit', resolve));
clearTimeout(stop);
if (status !== 0) throw Error('Desktop fixture failed');
