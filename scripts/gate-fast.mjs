import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, '..');

const PROTECTED_FILES = [
  'docs/TEAM_PROTOCOL.md',
  'scripts/gate-fast.mjs',
  'docs/tickets/T-01.md',
  'docs/tickets/T-02.md',
  'docs/tickets/T-03A.md',
  'docs/tickets/T-03B.md',
  'docs/tickets/T-04.md',
  'docs/tickets/T-05.md',
  'docs/tickets/T-06.md',
  'docs/tickets/T-07.md',
  'docs/tickets/T-08.md',
  'docs/tickets/T-09.md',
  'docs/tickets/T-10.md',
  'docs/tickets/T-11.md',
  'docs/tickets/T-12.md',
  'docs/tickets/T-13.md',
  'docs/tickets/T-14.md',
  'docs/tickets/T-15.md',
  'docs/tickets/T-16.md',
  'docs/tickets/T-17.md',
  'docs/tickets/T-18.md',
  'docs/tickets/T-19.md',
  'docs/tickets/T-22.md',
  'docs/tickets/T-23.md',
  'docs/tickets/T-23A.md',
  'docs/tickets/T-24.md',
  'docs/tickets/T-25.md',
  'docs/tickets/T-26.md',
  'docs/tickets/T-28.md',
  'docs/tickets/T-29.md',
  'docs/tickets/T-30.md',
  'docs/tickets/T-31.md',
  'docs/tickets/T-32.md',
  'docs/tickets/T-33.md',
  'docs/tickets/T-34.md',
  'docs/tickets/T-35.md',
  'docs/tickets/T-36.md',
  'docs/tickets/T-38.md',
  'docs/tickets/T-39.md',
  'docs/tickets/T-41.md',
  'docs/tickets/T-42.md',
  'docs/tickets/T-43.md',
  'docs/tickets/T-44.md',
  'docs/tickets/T-45.md',
  'docs/tickets/T-46.md',
  'docs/tickets/T-47.md',
  'docs/tickets/T-48.md',
  'docs/tickets/T-49.md',
  'docs/tickets/T-50.md',
  'docs/tickets/T-51.md',
  'docs/tickets/T-52.md',
  'docs/tickets/T-53.md',
  'docs/tickets/T-54.md',
  'docs/tickets/T-55.md',
  'docs/tickets/T-56.md',
  'docs/tickets/T-57.md',
  'docs/tickets/T-58.md',
  'docs/tickets/T-59.md',
  'docs/tickets/T-61.md',
];

function getLockFilePath() {
  const appData = process.env.APPDATA || path.join(process.env.USERPROFILE || rootDir, 'AppData', 'Roaming');
  return path.join(appData, 'lingxi-agi', 'governance.lock.json');
}

function sha256File(absPath) {
  const buf = fs.readFileSync(absPath);
  return crypto.createHash('sha256').update(buf).digest('hex');
}

function writeLock() {
  const lockPath = getLockFilePath();
  fs.mkdirSync(path.dirname(lockPath), { recursive: true });
  const files = {};
  for (const rel of PROTECTED_FILES) {
    const abs = path.join(rootDir, rel);
    if (!fs.existsSync(abs)) {
      console.error(`[gate:fast] Missing protected file: ${rel}`);
      process.exit(1);
    }
    files[rel] = sha256File(abs);
  }
  const payload = {
    version: 1,
    updatedAt: new Date().toISOString(),
    files,
  };
  fs.writeFileSync(lockPath, JSON.stringify(payload, null, 2), 'utf-8');
  console.log(`[gate:fast] Wrote governance lock -> ${lockPath}`);
  process.exit(0);
}

function readText(rel) {
  const abs = path.join(rootDir, rel);
  return fs.existsSync(abs) ? fs.readFileSync(abs, 'utf-8') : '';
}

function walkSourceFiles(dir, out = []) {
  if (!fs.existsSync(dir)) return out;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === 'node_modules' || entry.name === 'dist') continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      walkSourceFiles(full, out);
    } else if (/\.(ts|tsx|js|mjs|cjs|css)$/.test(entry.name)) {
      out.push(full);
    }
  }
  return out;
}

const args = process.argv.slice(2);
if (args.includes('--write-lock')) {
  writeLock();
}

const ticketArg = args.find((a) => a.startsWith('--ticket='));
const ticket = (ticketArg ? ticketArg.split('=')[1] : 'base').toUpperCase();

const startNs = process.hrtime.bigint();
const checks = [];

function check(id, ok, detail) {
  checks.push({ id, ok: Boolean(ok), detail });
}

// R0: 防篡改哈希校验（仓库外锁）
(() => {
  const lockPath = getLockFilePath();
  if (!fs.existsSync(lockPath)) {
    check('R0_ANTI_TAMPER', false, `Lock file missing: ${lockPath}`);
    return;
  }
  try {
    const lock = JSON.parse(fs.readFileSync(lockPath, 'utf-8'));
    const mismatches = [];
    for (const rel of PROTECTED_FILES) {
      const abs = path.join(rootDir, rel);
      const expected = lock.files?.[rel];
      if (!fs.existsSync(abs) || !expected) {
        mismatches.push(`${rel}(missing)`);
        continue;
      }
      const actual = sha256File(abs);
      if (actual !== expected) {
        mismatches.push(`${rel}(TAMPER_DETECTED)`);
      }
    }
    check(
      'R0_ANTI_TAMPER',
      mismatches.length === 0,
      mismatches.length === 0 ? 'SHA-256 lock intact' : `TAMPER_DETECTED: ${mismatches.join(', ')}`,
    );
  } catch (err) {
    check('R0_ANTI_TAMPER', false, `Invalid lock JSON: ${err.message}`);
  }
})();

// R_BASE_SAFETY: 全仓安全红线与基础默认参数
(() => {
  const sourceFiles = [
    ...walkSourceFiles(path.join(rootDir, 'electron')),
    ...walkSourceFiles(path.join(rootDir, 'src')),
  ];
  const badFiles = [];
  for (const file of sourceFiles) {
    const text = fs.readFileSync(file, 'utf-8');
    if (text.includes('--dangerously-skip-permissions')) {
      badFiles.push(path.relative(rootDir, file));
    }
  }
  const configText = readText('electron/main/store/config-store.ts');
  const hasTina = configText.includes("'Tina'") || configText.includes('"Tina"');
  check(
    'R_BASE_SAFETY',
    badFiles.length === 0 && hasTina,
    badFiles.length > 0
      ? `Forbidden flag in: ${badFiles.join(', ')}`
      : hasTina
        ? 'No forbidden flags & default voice Tina intact'
        : 'Default voice Tina missing in config-store.ts',
  );
})();

if (ticket === 'T02' || ticket === 'T-02') {
  const configStore = readText('electron/main/store/config-store.ts');
  const mainIndex = readText('electron/main/index.ts');
  const stylesCss = readText('src/renderer/styles.css');
  const appTsx = readText('src/renderer/App.tsx');
  const agyAdapter = readText('electron/main/agent/agy-adapter.ts');
  const qwenOmni = readText('electron/main/voice/qwen-omni.ts');

  // R1_HOTKEY: 默认热键不为 Alt+Space，校验 register() 返回值，托盘不写死 (Alt+Space)
  const defaultNotAltSpace = !/wakeWordHotkey:\s*['"]Alt\+Space['"]/.test(configStore);
  const checksRegisterRet =
    /(?:const|let)\s+\w+\s*=\s*globalShortcut\.register\(/.test(mainIndex) ||
    /if\s*\(\s*!globalShortcut\.register\(/.test(mainIndex);
  const trayNoHardcodedAltSpace = !mainIndex.includes('唤醒灵犀 (Alt+Space)');
  check(
    'R1_HOTKEY',
    defaultNotAltSpace && checksRegisterRet && trayNoHardcodedAltSpace,
    [
      defaultNotAltSpace ? '' : 'config-store.ts wakeWordHotkey still Alt+Space',
      checksRegisterRet ? '' : 'index.ts ignores globalShortcut.register() boolean return',
      trayNoHardcodedAltSpace ? '' : 'index.ts tray hardcodes (Alt+Space)',
    ]
      .filter(Boolean)
      .join('; ') || 'Hotkey default & registration check valid',
  );

  // R2_KEY_MASK: lingxi:get-config 不明文返回 dashscopeApiKey
  const getConfigHandler = mainIndex.match(/ipcMain\.handle\(\s*['"]lingxi:get-config['"][\s\S]*?\n\s*\}\);/)?.[0] ?? '';
  const masksApiKey =
    getConfigHandler.length > 0 &&
    !/=>\s*configStore\.load\(\)/.test(getConfigHandler) &&
    (getConfigHandler.includes('hasDashscopeApiKey') ||
      getConfigHandler.includes('dashscopeApiKeyMasked') ||
      getConfigHandler.includes('sanitize'));
  check(
    'R2_KEY_MASK',
    masksApiKey,
    masksApiKey
      ? 'lingxi:get-config sanitizes API key'
      : 'index.ts lingxi:get-config returns raw configStore.load() with plaintext API key',
  );

  // R3_STATE_BADGES: 6 种状态徽章样式齐全
  const requiredBadges = [
    '.state-STANDBY',
    '.state-LISTENING',
    '.state-SPEAKING',
    '.state-WORKING_SILENT',
    '.state-AWAITING_APPROVAL',
    '.state-ERROR',
  ];
  const missingBadges = requiredBadges.filter((cls) => !stylesCss.includes(cls));
  check(
    'R3_STATE_BADGES',
    missingBadges.length === 0,
    missingBadges.length === 0
      ? 'All 6 orb state badges styled'
      : `styles.css missing: ${missingBadges.join(', ')}`,
  );

  // R4_ENV_AND_ADAPTER: 支持 .env 读取 + agy error 事件分支 + qwen 手动断连区分
  const loadsDotEnv = configStore.includes('.env') || mainIndex.includes('.env');
  const agyHandlesErrorEvent = /eventName\s*===\s*['"]error['"]/.test(agyAdapter);
  const qwenHasManualDisconnect =
    qwenOmni.includes('manualDisconnect') && qwenOmni.includes('ws.close()');
  check(
    'R4_ENV_AND_ADAPTER',
    loadsDotEnv && agyHandlesErrorEvent && qwenHasManualDisconnect,
    [
      loadsDotEnv ? '' : 'Main process missing .env loader',
      agyHandlesErrorEvent ? '' : "agy-adapter.ts missing eventName === 'error' branch",
      qwenHasManualDisconnect ? '' : 'qwen-omni.ts missing manualDisconnect / error ws cleanup',
    ]
      .filter(Boolean)
      .join('; ') || '.env + agy error + qwen cleanup valid',
  );

  // R5_TRANSPARENT_AND_AUTOLAUNCH: pointer-events: none 兜底 + 非静默 autoLaunch 状态 + 保留 focusable: true
  const hasPointerEventsNone = /pointer-events:\s*none/.test(stylesCss);
  const keepsFocusableTrue = /focusable:\s*true/.test(mainIndex);
  const noStaleIgnoreCache = !appTsx.includes('lastIgnoreRef');
  const reportsAutoLaunchApplied =
    mainIndex.includes('autoLaunchApplied') || mainIndex.includes('app.isPackaged');
  check(
    'R5_TRANSPARENT_AND_AUTOLAUNCH',
    hasPointerEventsNone && keepsFocusableTrue && noStaleIgnoreCache && reportsAutoLaunchApplied,
    [
      hasPointerEventsNone ? '' : 'styles.css missing pointer-events: none fallback',
      keepsFocusableTrue ? '' : 'index.ts focusable must stay true (Win10实机要求)',
      noStaleIgnoreCache ? '' : 'App.tsx still holds stale lastIgnoreRef cache',
      reportsAutoLaunchApplied ? '' : 'index.ts missing autoLaunchApplied status reporting',
    ]
      .filter(Boolean)
      .join('; ') || 'Transparency, focusable & autoLaunch status valid',
  );
}

if (ticket === 'T03A' || ticket === 'T-03A') {
  const configStore = readText('electron/main/store/config-store.ts');
  const mainIndex = readText('electron/main/index.ts');
  const preloadIndex = readText('electron/preload/index.ts');
  const sharedTypes = readText('src/shared/types.ts');
  const dynamicIsland = readText('src/renderer/components/DynamicIsland.tsx');
  const appTsx = readText('src/renderer/App.tsx');
  const smokeScript = readText('scripts/smoke-electron.mjs');
  const micWorklet = readText('src/renderer/audio/mic-worklet.ts');
  const playbackWorklet = readText('src/renderer/audio/playback-worklet.ts');
  const audioEngine = readText('src/renderer/audio/audio-engine.ts');

  // R1_T02_LEFTOVERS: 3 项 T-02 遗留清理
  const smokeIsolatedUserData = smokeScript.includes('--user-data-dir');
  const uiHasHotkeyInput = dynamicIsland.includes('wakeWordHotkey');
  const configPersistsMigration =
    configStore.includes('Alt+Shift+Space') &&
    /if\s*\([^)]*Alt\+Space[^)]*\)[\s\S]{0,300}save\(/m.test(configStore);
  check(
    'R1_T02_LEFTOVERS',
    smokeIsolatedUserData && uiHasHotkeyInput && configPersistsMigration,
    [
      smokeIsolatedUserData ? '' : 'smoke-electron.mjs missing isolated --user-data-dir',
      uiHasHotkeyInput ? '' : 'DynamicIsland.tsx missing wakeWordHotkey input field',
      configPersistsMigration ? '' : 'config-store.ts Alt+Space migration not persisted via save()',
    ]
      .filter(Boolean)
      .join('; ') || 'T-02 leftover P1/P2 items cleaned up',
  );

  // R2_AUDIO_PIPELINE_FILES: 前端音频管线三文件齐全且采样率/回声消除/打断清缓冲就位
  const hasFiles = micWorklet.length > 50 && playbackWorklet.length > 50 && audioEngine.length > 50;
  const hasSampleRates =
    (micWorklet.includes('16000') || audioEngine.includes('16000')) &&
    (playbackWorklet.includes('24000') || audioEngine.includes('24000'));
  const hasAec =
    audioEngine.includes('echoCancellation') || micWorklet.includes('echoCancellation');
  const hasClearLogic =
    playbackWorklet.includes('clear') && audioEngine.includes('clearPlayback');
  check(
    'R2_AUDIO_PIPELINE_FILES',
    hasFiles && hasSampleRates && hasAec && hasClearLogic,
    [
      hasFiles ? '' : 'Missing audio pipeline file(s) under src/renderer/audio/',
      hasSampleRates ? '' : 'Missing 16000 / 24000 sample rate config',
      hasAec ? '' : 'Missing echoCancellation constraint',
      hasClearLogic ? '' : 'Missing clearPlayback interrupt flush logic',
    ]
      .filter(Boolean)
      .join('; ') || 'AudioWorklet 16k capture & 24k playback+clear pipeline valid',
  );

  // R3_AUDIO_IPC_CONTRACTS: 前后端音频 IPC 契约对齐
  const requiredIpc = ['sendAudioChunk', 'onAudioDelta', 'onClearPlayback', 'onMicControl'];
  const missingTypes = requiredIpc.filter((k) => !sharedTypes.includes(k));
  const missingPreload = requiredIpc.filter((k) => !preloadIndex.includes(k));
  const mainHasAudioChunk = mainIndex.includes('lingxi:send-audio-chunk');
  const keepsFocusableTrue = /focusable:\s*true/.test(mainIndex);
  check(
    'R3_AUDIO_IPC_CONTRACTS',
    missingTypes.length === 0 && missingPreload.length === 0 && mainHasAudioChunk && keepsFocusableTrue,
    [
      missingTypes.length ? `types.ts missing: ${missingTypes.join(',')}` : '',
      missingPreload.length ? `preload/index.ts missing: ${missingPreload.join(',')}` : '',
      mainHasAudioChunk ? '' : 'main/index.ts missing lingxi:send-audio-chunk handler',
      keepsFocusableTrue ? '' : 'main/index.ts focusable must stay true',
    ]
      .filter(Boolean)
      .join('; ') || 'Audio IPC contracts & focusable guard valid',
  );

  // R4_ORB_ENERGY_WIRED: App.tsx 接入 AudioEngine、音频能量传给 JarvisOrb 且接入打断清理
  const wiredEnergy = appTsx.includes('audioEnergy={') || appTsx.includes('audioEnergy=');
  const wiredEngine =
    appTsx.includes('AudioEngine') &&
    appTsx.includes('onAudioDelta') &&
    appTsx.includes('onClearPlayback');
  check(
    'R4_ORB_ENERGY_WIRED',
    wiredEnergy && wiredEngine,
    [
      wiredEnergy ? '' : 'App.tsx does not pass audioEnergy to JarvisOrb',
      wiredEngine ? '' : 'App.tsx missing AudioEngine / onAudioDelta / onClearPlayback wiring',
    ]
      .filter(Boolean)
      .join('; ') || 'App.tsx AudioEngine & JarvisOrb energy wired',
  );
}

if (ticket === 'T03B' || ticket === 'T-03B') {
  const orchestrator = readText('electron/main/orchestrator.ts');
  const mainIndex = readText('electron/main/index.ts');
  const preloadIndex = readText('electron/preload/index.ts');
  const sharedTypes = readText('src/shared/types.ts');
  const dynamicIsland = readText('src/renderer/components/DynamicIsland.tsx');

  // R1_ORCHESTRATOR_CORE: 核心语音编排器字段与方法齐全
  const requiredOrchTokens = [
    'LingxiOrchestrator',
    'buildGreetingSystemPrompt',
    'appendSessionSummary',
    'silenceTimeout',
    'speech_started',
    'lingxi:clear-playback',
    'lingxi:audio-delta',
    'lingxi:mic-control',
  ];
  const missingOrch = requiredOrchTokens.filter((tok) => !orchestrator.includes(tok));
  check(
    'R1_ORCHESTRATOR_CORE',
    orchestrator.length > 200 && missingOrch.length === 0,
    orchestrator.length <= 200
      ? 'electron/main/orchestrator.ts missing or empty'
      : missingOrch.length === 0
        ? 'LingxiOrchestrator lifecycle, memory, interrupt & silenceTimeout valid'
        : `orchestrator.ts missing: ${missingOrch.join(', ')}`,
  );

  // R2_VOICE_IPC_WIRED: startVoiceSession / stopVoiceSession / D1 热键托盘接真实编排 / focusable: true
  const ipcTokens = ['startVoiceSession', 'stopVoiceSession'];
  const missingTypes = ipcTokens.filter((k) => !sharedTypes.includes(k));
  const missingPreload = ipcTokens.filter((k) => !preloadIndex.includes(k));
  const mainWired =
    mainIndex.includes('lingxi:start-voice-session') &&
    mainIndex.includes('lingxi:stop-voice-session') &&
    mainIndex.includes('handleUserAudioChunk') &&
    mainIndex.includes('toggleSession') &&
    !mainIndex.includes('function toggleListenDemo');
  const keepsFocusableTrue = /focusable:\s*true/.test(mainIndex);
  check(
    'R2_VOICE_IPC_WIRED',
    missingTypes.length === 0 && missingPreload.length === 0 && mainWired && keepsFocusableTrue,
    [
      missingTypes.length ? `types.ts missing: ${missingTypes.join(',')}` : '',
      missingPreload.length ? `preload/index.ts missing: ${missingPreload.join(',')}` : '',
      mainWired ? '' : 'main/index.ts missing orchestrator IPC / toggleSession wiring or still uses toggleListenDemo',
      keepsFocusableTrue ? '' : 'main/index.ts focusable must stay true',
    ]
      .filter(Boolean)
      .join('; ') || 'Voice session IPC & real hotkey/tray toggleSession wired',
  );

  // R3_UI_VOICE_CONTROLS: 灵动岛提供开始对话/挂断按钮与多条字幕映射
  const controls = readText('src/renderer/components/VoiceControls.tsx');
  const uiHasControls =
    dynamicIsland.includes("from './VoiceControls'") &&
    dynamicIsland.includes('<VoiceControls ') &&
    controls.includes('api.startVoiceSession(') &&
    controls.includes('api.stopVoiceSession(') &&
    dynamicIsland.includes('transcripts.map');
  check(
    'R3_UI_VOICE_CONTROLS',
    uiHasControls,
    uiHasControls
      ? 'DynamicIsland voice buttons & multi-line transcripts wired'
      : 'Check VoiceControls buttons, DynamicIsland mounting and transcript mapping',
  );
} else if (ticket === 'T04') {
  const kwsService = readText('electron/main/wakeword/kws-service.ts');
  const mainIndex = readText('electron/main/index.ts');
  const setupScript = readText('scripts/setup-kws-model.mjs');

  // R1_KWS_SERVICE: 离线唤醒服务基于 sherpa-onnx KeywordSpotter，具备帧消费与资源释放能力
  const hasKwsTokens =
    kwsService.includes('sherpa-onnx-node') &&
    kwsService.includes('KeywordSpotter') &&
    kwsService.includes('dispose');
  check(
    'R1_KWS_SERVICE',
    kwsService.length > 200 && hasKwsTokens,
    kwsService.length <= 200
      ? 'electron/main/wakeword/kws-service.ts missing or empty'
      : hasKwsTokens
        ? 'KWS service uses sherpa-onnx-node KeywordSpotter with dispose lifecycle'
        : 'kws-service.ts missing sherpa-onnx-node / KeywordSpotter / dispose',
  );

  // R2_KWS_MAIN_WIRED: 主进程接入 KWS 服务、防自激守卫、greeting 唤醒、且保留 focusable: true
  const mainHasKws =
    mainIndex.includes('kws') &&
    mainIndex.includes('startSession') &&
    mainIndex.includes('isActive') &&
    /focusable:\s*true/.test(mainIndex);
  check(
    'R2_KWS_MAIN_WIRED',
    mainHasKws,
    mainHasKws
      ? 'Main process wired KWS wakeword with active-session guard & focusable: true'
      : 'main/index.ts missing KWS wiring / isActive guard / focusable: true',
  );

  // R3_KWS_MODEL_TOOLING: 一键模型下载与 keywords.txt 生成脚本
  const hasSetupScript =
    setupScript.length > 200 &&
    setupScript.includes('tokens.txt') &&
    setupScript.includes('keywords.txt');
  check(
    'R3_KWS_MODEL_TOOLING',
    hasSetupScript,
    hasSetupScript
      ? 'scripts/setup-kws-model.mjs validates tokens.txt & generates keywords.txt'
      : 'scripts/setup-kws-model.mjs missing or lacks tokens.txt / keywords.txt handling',
  );
} else if (ticket === 'T05') {
  const safetyGuard = readText('electron/main/safety/safety-guard.ts');
  const taskRunner = readText('electron/main/task-runner.ts');
  const mainIndex = readText('electron/main/index.ts');
  const memoryStore = readText('electron/main/store/memory-store.ts');

  // R1_SAFETY_GUARD: L1/L2/L3 风险分级与 TaskRunner 派单前 L3 拦截
  const hasSafetyTokens =
    safetyGuard.length > 200 &&
    safetyGuard.includes('classifyRisk') &&
    safetyGuard.includes('L3') &&
    safetyGuard.includes('L1') &&
    taskRunner.includes('classifyRisk') &&
    taskRunner.includes('awaiting_approval');
  check(
    'R1_SAFETY_GUARD',
    hasSafetyTokens,
    hasSafetyTokens
      ? 'SafetyGuard classifyRisk (L1/L2/L3) & TaskRunner L3 pre-dispatch gate wired'
      : 'Missing safety-guard.ts classifyRisk (L1/L2/L3) or TaskRunner pre-dispatch approval gate',
  );

  // R2_ALL_VOICE_TOOLS: switch_or_list_projects / update_memory 工具与 MemoryStore 写入闭环 + focusable: true
  const hasVoiceTools =
    mainIndex.includes('switch_or_list_projects') &&
    mainIndex.includes('update_memory') &&
    memoryStore.includes('appendProfileNote') &&
    /focusable:\s*true/.test(mainIndex);
  check(
    'R2_ALL_VOICE_TOOLS',
    hasVoiceTools,
    hasVoiceTools
      ? 'All voice tools (switch_or_list_projects, update_memory) & focusable: true intact'
      : 'Missing switch_or_list_projects / update_memory / appendProfileNote or focusable: true',
  );

  // T-21 supersedes T-05's desktop auto-fallback. Both choices remain wired, with no default.
  const brain = readText('electron/main/agent/brain-adapter.ts');
  const desk = readText('electron/main/board/desk.ts');
  const picker = readText('src/renderer/components/DeskCard.tsx');
  const cli = readText('electron/main/agent/brain-cli.ts');
  const hasManualChoice =
    mainIndex.includes('new BrainAdapter(dsBotAdapter)') &&
    !mainIndex.includes('new PreferredAdapter(') &&
    brain.includes('const brain = input.leader;') &&
    brain.includes("brain !== 'codex' && brain !== 'agy'") &&
    cli.includes("brain === 'agy'") && cli.includes("brain === 'codex'") &&
    desk.includes('chosen(raw)') && desk.includes('this.popup === r.id && a.leader') &&
    picker.includes("act('choose', 'codex')") && picker.includes("act('choose', 'agy')");
  check('R3_MANUAL_LEAD_WIRED', hasManualChoice,
    'Both desktop CLI choices require a user selection, with no fallback chain');
} else if (ticket === 'T06') {
  const builderYml = readText('electron-builder.yml');
  const pkgJson = readText('package.json');
  const appTsx = readText('src/renderer/App.tsx');
  const mainIndex = readText('electron/main/index.ts');
  const smokeScript = readText('scripts/smoke-electron.mjs');

  // R1_ELECTRON_BUILDER_CONFIG: electron-builder.yml 收录 extraResources(models) 与 asarUnpack(sherpa-onnx) + package.json 脚本
  const hasBuilderConfig =
    builderYml.length > 100 &&
    builderYml.includes('nsis') &&
    builderYml.includes('extraResources') &&
    builderYml.includes('resources/models') &&
    builderYml.includes('asarUnpack') &&
    builderYml.includes('sherpa-onnx') &&
    pkgJson.includes('electron-builder') &&
    (pkgJson.includes('dist:win') || pkgJson.includes('pack:dir'));
  check(
    'R1_ELECTRON_BUILDER_CONFIG',
    hasBuilderConfig,
    hasBuilderConfig
      ? 'electron-builder.yml configures nsis, extraResources(models), asarUnpack(sherpa-onnx) & package.json scripts'
      : 'Missing or incomplete electron-builder.yml (nsis/extraResources/asarUnpack) or package.json dist:win/electron-builder',
  );

  // R2_ORB_CLICK_WAKE: App.tsx 在 STANDBY 态支持点击光球唤醒且保留活跃态展开与 focusable: true / showInactive()
  const hasOrbWake =
    appTsx.includes('startVoiceSession') &&
    appTsx.includes('STANDBY') &&
    appTsx.includes('setIslandExpanded') &&
    /focusable:\s*true/.test(mainIndex) &&
    mainIndex.includes('showInactive()');
  check(
    'R2_ORB_CLICK_WAKE',
    hasOrbWake,
    hasOrbWake
      ? 'App.tsx wires STANDBY orb click -> startVoiceSession while preserving island expand & focusable/showInactive'
      : 'App.tsx missing STANDBY startVoiceSession orb click wake or main/index.ts missing focusable/showInactive',
  );

  // R3_PACKAGED_AUTOLAUNCH_SMOKE: 主进程打包路径/自启逻辑与 smoke-electron 打包态探针就绪
  const hasPackagedSmoke =
    mainIndex.includes('resourcesPath') &&
    mainIndex.includes('isPackaged') &&
    mainIndex.includes('--autolaunch') &&
    (smokeScript.includes('--exe') || smokeScript.includes('win-unpacked'));
  check(
    'R3_PACKAGED_AUTOLAUNCH_SMOKE',
    hasPackagedSmoke,
    hasPackagedSmoke
      ? 'Main process packaged resource/autolaunch logic & smoke-electron packaged probe wired'
      : 'Missing packaged smoke probe (--exe / win-unpacked) in scripts/smoke-electron.mjs or autolaunch hooks',
  );
} else if (ticket === 'T07') {
  const taskRunner = readText('electron/main/task-runner.ts');
  const dshAdapter = readText('electron/main/agent/dsh-adapter.ts');
  const dsBotAdapter = readText('electron/main/agent/ds-bot-adapter.ts');
  const kanbanMirror = readText('electron/main/board/kanban-mirror.ts');
  const trelloStore = readText('electron/main/board/trello-store.ts');
  const mainIndex = readText('electron/main/index.ts');
  const boardTsx = readText('src/renderer/components/Board.tsx');

  // R1_DSH_TASK_AND_ADAPTER: 任务桥、DSH ACP 适配器、DSBot 群规范与主进程护栏
  const hasTaskAndAdapter =
    taskRunner.includes('assign') &&
    taskRunner.includes('respondApproval') &&
    dshAdapter.includes('--profile') &&
    dshAdapter.includes('acp') &&
    dsBotAdapter.includes('群聊规范') &&
    /focusable:\s*true/.test(mainIndex) &&
    mainIndex.includes('showInactive()');
  check(
    'R1_DSH_TASK_AND_ADAPTER',
    hasTaskAndAdapter,
    hasTaskAndAdapter
      ? 'TaskRunner, DshAdapter (--profile acp), DsBotAdapter 1-sentence group rule & window focusable/showInactive intact'
      : 'Missing TaskRunner / DshAdapter / DsBotAdapter group rule or focusable/showInactive guard',
  );

  // R2_BOARD_MIRROR_AND_TRELLO: DSH 看板只读镜像与 TrelloStore 限额/倒序及 IPC 接线
  const hasMirrorAndTrello =
    kanbanMirror.includes('MAX_COLUMN_ITEMS') &&
    kanbanMirror.includes('MAX_TOKEN_SESSIONS') &&
    trelloStore.includes('sortAutoPlacedDone') &&
    trelloStore.includes('TRELLO_MAX_CARDS') &&
    mainIndex.includes('lingxi:trello-dispatch');
  check(
    'R2_BOARD_MIRROR_AND_TRELLO',
    hasMirrorAndTrello,
    hasMirrorAndTrello
      ? 'KanbanMirror limits, TrelloStore limits & sortAutoPlacedDone, and lingxi:trello-dispatch IPC wired'
      : 'Missing KanbanMirror / TrelloStore limits, sortAutoPlacedDone, or lingxi:trello-dispatch IPC',
  );

  // R3_BOARD_UI_AND_HOTKEY: 渲染层 Board.tsx 上限控制与 BOARD_HOTKEY 热键注册
  const hasBoardUi =
    boardTsx.includes('TRELLO_MAX_CARDS') &&
    boardTsx.includes('TRELLO_MAX_COLUMNS') &&
    mainIndex.includes('BOARD_HOTKEY');
  check(
    'R3_BOARD_UI_AND_HOTKEY',
    hasBoardUi,
    hasBoardUi
      ? 'Board.tsx card/column limit guards & BOARD_HOTKEY registration wired'
      : 'Missing Board.tsx TRELLO_MAX_* guards or BOARD_HOTKEY in main/index.ts',
  );
} else if (ticket === 'T08') {
  const dshAdapter = readText('electron/main/agent/dsh-adapter.ts');
  const taskRunner = readText('electron/main/task-runner.ts');
  const jarvisOrb = readText('src/renderer/components/JarvisOrb.tsx');
  const mainIndex = readText('electron/main/index.ts');

  // R1_ACP_REQUEST_TIMEOUT: DshAdapter request() 具备请求级超时与定时器清理
  const hasAcpTimeout =
    dshAdapter.includes('setTimeout') &&
    dshAdapter.includes('clearTimeout') &&
    /timeout/i.test(dshAdapter);
  check(
    'R1_ACP_REQUEST_TIMEOUT',
    hasAcpTimeout,
    hasAcpTimeout
      ? 'DshAdapter request() implements request-level timeout & timer cleanup'
      : 'DshAdapter missing request-level setTimeout / clearTimeout guard',
  );

  // R2_TASK_ONE_LINER_CAP: TaskRunner firstSentence / bot() 播报上限收口 <=60 字
  const hasOneLinerCap =
    !taskRunner.includes('{0,80}') &&
    !taskRunner.includes('.slice(0, 80)') &&
    (taskRunner.includes('60') || taskRunner.includes('56') || taskRunner.includes('57'));
  check(
    'R2_TASK_ONE_LINER_CAP',
    hasOneLinerCap,
    hasOneLinerCap
      ? 'TaskRunner firstSentence / bot() completion line capped <=60 chars'
      : 'TaskRunner still uses 80-char firstSentence cap instead of <=60-char cap',
  );

  // R3_ORB_POINTER_UP_LEFT_ONLY: JarvisOrb handlePointerUp 过滤非左键 + focusable: true / showInactive()
  const upMatch = jarvisOrb.match(/handlePointerUp\s*=\s*\(([^)]*)\)\s*=>\s*\{([\s\S]*?)\n\s*\};/);
  const hasLeftOnlyUp =
    Boolean(upMatch) &&
    /button\s*!==\s*0/.test(upMatch[2]) &&
    /focusable:\s*true/.test(mainIndex) &&
    mainIndex.includes('showInactive()');
  check(
    'R3_ORB_POINTER_UP_LEFT_ONLY',
    hasLeftOnlyUp,
    hasLeftOnlyUp
      ? 'JarvisOrb handlePointerUp filters non-left buttons & focusable/showInactive intact'
      : 'JarvisOrb handlePointerUp missing e.button !== 0 guard or focusable/showInactive missing',
  );
} else if (ticket === 'T09') {
  const memoryStore = readText('electron/main/store/memory-store.ts');
  const mainIndex = readText('electron/main/index.ts');
  const sharedTypes = readText('src/shared/types.ts');
  const trelloStore = readText('electron/main/board/trello-store.ts');
  const dynamicIsland = readText('src/renderer/components/DynamicIsland.tsx');

  // R1_STRUCTURED_MEMORY_ENUM: 结构化 memory-v2.json + legacy_profile 整块迁移 + 原子写 + update_memory 枚举键
  const hasMemoryStruct =
    memoryStore.includes('memory-v2.json') &&
    memoryStore.includes('legacy_profile') &&
    memoryStore.includes('renameSync') &&
    mainIndex.includes('update_memory') &&
    ['user_name', 'tone_style', 'primary_stack', 'coding_rules', 'project_note'].every((k) =>
      mainIndex.includes(k),
    );
  check(
    'R1_STRUCTURED_MEMORY_ENUM',
    hasMemoryStruct,
    hasMemoryStruct
      ? 'MemoryStore memory-v2.json/legacy_profile/atomic write & update_memory enum keys intact'
      : 'Missing memory-v2.json / legacy_profile / renameSync or update_memory enum keys in main/index.ts',
  );

  // R2_ASYNC_GIT_OPTIONAL_CTX: TrelloCard gitContext?: 可选字段且严禁 execSync 调用 git
  const noExecSyncGit =
    !/execSync\([^)]*['"`]git/i.test(mainIndex) &&
    !/execSync\([^)]*['"`]git/i.test(trelloStore);
  const hasOptionalGitCtx = /gitContext\?:/.test(sharedTypes) && noExecSyncGit;
  check(
    'R2_ASYNC_GIT_OPTIONAL_CTX',
    hasOptionalGitCtx,
    hasOptionalGitCtx
      ? 'TrelloCard gitContext?: optional & no execSync git in main/board'
      : 'Missing optional gitContext?: in src/shared/types.ts or forbidden execSync git detected',
  );

  // R3_MORNING_DIGEST_TWO_STAGE: 每日幂等锁 + 两段式续做与护栏 focusable: true / showInactive()
  const hasMorningAndGuard =
    (mainIndex.includes('lastMorningDigestDate') || trelloStore.includes('lastMorningDigestDate')) &&
    (dynamicIsland.includes('resume') || dynamicIsland.includes('续做')) &&
    /focusable:\s*true/.test(mainIndex) &&
    mainIndex.includes('showInactive()');
  check(
    'R3_MORNING_DIGEST_TWO_STAGE',
    hasMorningAndGuard,
    hasMorningAndGuard
      ? 'Daily idempotent morning digest, two-stage resume UI & focusable/showInactive intact'
      : 'Missing lastMorningDigestDate, two-stage resume UI, or focusable/showInactive guard',
  );
} else if (ticket === 'T10') {
  const mainIndex = readText('electron/main/index.ts');
  const stylesCss = readText('src/renderer/styles.css');
  const dynamicIsland = readText('src/renderer/components/DynamicIsland.tsx');
  const boardTsx = readText('src/renderer/components/Board.tsx');

  // R1_HUD_WINDOW_AND_SCROLLBAR: 主窗体加宽 (>=480) + 灵动岛加宽 & 隐藏/细化滚动条 + 护栏保留
  const winWMatch = mainIndex.match(/WIN_WIDTH\s*=\s*(\d+)/);
  const winWidthOk = Boolean(winWMatch && Number(winWMatch[1]) >= 480);
  const hasHudCss =
    stylesCss.includes('::-webkit-scrollbar') &&
    /\.island-card[\s\S]*?width:\s*(4[4-9]\d|[5-9]\d\d)px/.test(stylesCss) &&
    /focusable:\s*true/.test(mainIndex) &&
    mainIndex.includes('showInactive()');
  check(
    'R1_HUD_WINDOW_AND_SCROLLBAR',
    winWidthOk && hasHudCss,
    winWidthOk && hasHudCss
      ? 'WIN_WIDTH >= 480, widened .island-card, custom dark scrollbar & focusable/showInactive intact'
      : 'Missing WIN_WIDTH >= 480, widened .island-card, ::-webkit-scrollbar, or focusable/showInactive',
  );

  // R2_ISLAND_CLEAN_SEPARATION: 灵动岛移除常驻「今日待办」列表，保留 confirmResume 两段式确认与字幕主区域
  const hasCleanIsland =
    !dynamicIsland.includes('今日待办') &&
    (dynamicIsland.includes('confirmResume') || dynamicIsland.includes('确认续做')) &&
    dynamicIsland.includes('transcripts.map');
  check(
    'R2_ISLAND_CLEAN_SEPARATION',
    hasCleanIsland,
    hasCleanIsland
      ? 'DynamicIsland moved 今日待办 to Board while keeping confirmResume & transcripts'
      : 'DynamicIsland still embeds 今日待办 list or missing confirmResume / transcripts',
  );

  // R3_BOARD_MORNING_DIGEST: Board.tsx 收纳「今日待办」+ 播报 + 两段式续做入口
  const hasBoardDigest =
    boardTsx.includes('今日待办') &&
    boardTsx.includes('speakMorningDigest') &&
    boardTsx.includes('requestResume');
  check(
    'R3_BOARD_MORNING_DIGEST',
    hasBoardDigest,
    hasBoardDigest
      ? 'Board.tsx integrates 今日待办, speakMorningDigest & two-stage requestResume'
      : 'Board.tsx missing 今日待办 / speakMorningDigest / requestResume integration',
  );
} else if (ticket === 'T11') {
  const mainIndex = readText('electron/main/index.ts');
  const stylesCss = readText('src/renderer/styles.css');
  const appTsx = readText('src/renderer/App.tsx');
  const jarvisOrb = readText('src/renderer/components/JarvisOrb.tsx');

  // R1_TOP_PILL_STAGE: .lingxi-stage 顶部居中向下展开，且 App.tsx 将 JarvisOrb / 顶部药丸置于 DynamicIsland 上方
  const stageMatch = stylesCss.match(/\.lingxi-stage\s*\{([\s\S]*?)\}/);
  const stageTopAligned =
    Boolean(stageMatch) &&
    stageMatch[1].includes('flex-start') &&
    stageMatch[1].includes('center');
  const orbIdx = appTsx.indexOf('<JarvisOrb');
  const islandIdx = appTsx.indexOf('<DynamicIsland');
  const pillAboveIsland = orbIdx !== -1 && islandIdx !== -1 && orbIdx < islandIdx;
  check(
    'R1_TOP_PILL_STAGE',
    stageTopAligned && pillAboveIsland,
    stageTopAligned && pillAboveIsland
      ? '.lingxi-stage top-center flex-start & JarvisOrb/top-pill ordered above DynamicIsland'
      : 'Missing .lingxi-stage flex-start/center or JarvisOrb not ordered above DynamicIsland in App.tsx',
  );

  // R2_DRAGGABLE_PILL_WINDOW: 药丸支持左键拖拽 moveWindow（>2px 阈值）且保留右键过滤
  const hasDraggablePill =
    stylesCss.includes('.top-pill') &&
    jarvisOrb.includes('moveWindow') &&
    /button\s*!==\s*0/.test(jarvisOrb);
  check(
    'R2_DRAGGABLE_PILL_WINDOW',
    hasDraggablePill,
    hasDraggablePill
      ? 'Top draggable pill (.top-pill), moveWindow drag & e.button !== 0 guard intact'
      : 'Missing .top-pill styles, moveWindow drag, or e.button !== 0 guard',
  );

  // R3_TOP_ANCHOR_AND_GUARDS: 主窗口顶部居中锚定且保留 focusable: true / showInactive()
  const hasTopAnchor =
    mainIndex.includes('workWidth - WIN_WIDTH') &&
    /y:\s*workY\s*\+\s*\d+/.test(mainIndex) &&
    /focusable:\s*true/.test(mainIndex) &&
    mainIndex.includes('showInactive()');
  check(
    'R3_TOP_ANCHOR_AND_GUARDS',
    hasTopAnchor,
    hasTopAnchor
      ? 'Main window anchored top-center & focusable: true / showInactive() intact'
      : 'Main window missing top-center anchor or focusable: true / showInactive() guard',
  );
} else if (ticket === 'T12') {
  const mainIndex = readText('electron/main/index.ts');
  const stylesCss = readText('src/renderer/styles.css');
  const appTsx = readText('src/renderer/App.tsx');
  const jarvisOrb = readText('src/renderer/components/JarvisOrb.tsx');
  const dynamicIsland = readText('src/renderer/components/DynamicIsland.tsx');

  // R1_FOUR_STATE_PILL_LAYOUT: 34px 药丸 + 说话双行条 (~600px) + 任务计时
  const hasFourStateCss =
    /\.top-pill[\s\S]*?(height|min-height):\s*3[0-6]px/.test(stylesCss) &&
    (stylesCss.includes('speaking-bar') || appTsx.includes('speaking-bar')) &&
    (jarvisOrb.includes('startedAt') || appTsx.includes('startedAt') || stylesCss.includes('pill-timer'));
  check(
    'R1_FOUR_STATE_PILL_LAYOUT',
    hasFourStateCss,
    hasFourStateCss
      ? 'Four-state HUD: 34px pill, speaking-bar (~600px) & task elapsed timer wired'
      : 'Missing 34px .top-pill height, speaking-bar, or task elapsed timer',
  );

  // R2_KEYBOARD_DECISION_AND_PARTICLE: 拍板态 Y/Enter & N/Esc 键盘放行 + 粒子动效 + 记忆水位
  const hasDecisionAndParticle =
    (appTsx.includes('Enter') || dynamicIsland.includes('Enter')) &&
    (appTsx.includes('Escape') || dynamicIsland.includes('Escape')) &&
    (stylesCss.includes('particle') || appTsx.includes('particle') || dynamicIsland.includes('particle')) &&
    (mainIndex.includes('memoryStats') || readText('src/shared/types.ts').includes('memoryStats'));
  check(
    'R2_KEYBOARD_DECISION_AND_PARTICLE',
    hasDecisionAndParticle,
    hasDecisionAndParticle
      ? 'Decision card keyboard (Y/Enter, N/Esc), particle burst & memoryStats wired'
      : 'Missing keyboard decision handler (Enter/Escape), particle effect, or memoryStats',
  );

  // R3_TOP_DEADZONE_WINDOW_GUARDS: WIN_WIDTH >= 640, y <= workY + 4 顶部死区锚定 & 护栏完整
  const winWMatch = mainIndex.match(/WIN_WIDTH\s*=\s*(\d+)/);
  const winWidth640 = Boolean(winWMatch && Number(winWMatch[1]) >= 640);
  const topDeadzone = /y:\s*workY\s*\+\s*[0-4]\b/.test(mainIndex);
  const guardsOk = /focusable:\s*true/.test(mainIndex) && mainIndex.includes('showInactive()');
  check(
    'R3_TOP_DEADZONE_WINDOW_GUARDS',
    winWidth640 && topDeadzone && guardsOk,
    winWidth640 && topDeadzone && guardsOk
      ? 'Window >= 640px anchored in top 34px deadzone (y<=workY+4) with focusable/showInactive'
      : 'Missing WIN_WIDTH >= 640, top deadzone y<=workY+4, or focusable/showInactive guard',
  );
} else if (ticket === 'T13') {
  const orchestrator = readText('electron/main/orchestrator.ts');
  const qwenOmni = readText('electron/main/voice/qwen-omni.ts');
  const mainIndex = readText('electron/main/index.ts');
  const taskRunner = readText('electron/main/task-runner.ts');
  const voiceControls = readText('src/renderer/components/VoiceControls.tsx');
  const sharedTypes = readText('src/shared/types.ts');

  // R1_CUE_BUFFER_MODE: 口令结束蓄水模式、仅转写 commitAudioOnly 与草稿接口就位
  const hasCueMode =
    sharedTypes.includes('cueDraft') &&
    orchestrator.includes('cue') &&
    (qwenOmni.includes('commitAudioOnly') || orchestrator.includes('commitAudioOnly')) &&
    (orchestrator.includes('完成了') || orchestrator.includes('结束了'));
  check(
    'R1_CUE_BUFFER_MODE',
    hasCueMode,
    hasCueMode
      ? 'Cue-word buffering mode, commitAudioOnly & cueDraft wired'
      : 'Missing cueDraft, commitAudioOnly, or cue-word trigger logic',
  );

  // R2_VERBATIM_PAYLOAD_ISOLATION: assign_coding_task 原样负载字段与 TaskRunner 硬拼接保真
  const hasVerbatim =
    mainIndex.includes('verbatim_content') &&
    taskRunner.includes('verbatimContent') &&
    taskRunner.includes('原样写入内容');
  check(
    'R2_VERBATIM_PAYLOAD_ISOLATION',
    hasVerbatim,
    hasVerbatim
      ? 'assign_coding_task verbatim_content & TaskRunner verbatim payload injection wired'
      : 'Missing verbatim_content in main/index.ts or verbatimContent injection in task-runner.ts',
  );

  // R3_VOICE_MODE_AND_GUARDS: 三档语音输入控件与 focusable: true / showInactive() 护栏完整
  const hasControlsAndGuards =
    voiceControls.includes('口令结束') &&
    voiceControls.includes('自由说') &&
    voiceControls.includes('按住说') &&
    /focusable:\s*true/.test(mainIndex) &&
    mainIndex.includes('showInactive()');
  check(
    'R3_VOICE_MODE_AND_GUARDS',
    hasControlsAndGuards,
    hasControlsAndGuards
      ? '3-way VoiceControls (自由说/按住说/口令结束) & focusable/showInactive guards intact'
      : 'Missing 口令结束 in VoiceControls.tsx or focusable/showInactive guard',
  );
}

if (ticket === 'T15' || ticket === 'T-15') {
  const brain = readText('scripts/brain.mjs');
  check('R15_SWITCH', ['agy', 'codex', 'spawn(', 'sendToGroup', 'busy !== false'].every(s => brain.includes(s))
    && readText('docs/TEAM_PROTOCOL.md').includes('总控（可切换）'), 'Controller selection and DSH dispatch guard');
}

if (ticket === 'T16' || ticket === 'T-16') {
  const desktop = readText('electron/main/index.ts');
  const brain = readText('electron/main/agent/brain-adapter.ts');
  check('R16_DESKTOP', desktop.includes('new BrainAdapter(') && !desktop.includes('new PreferredAdapter(dsBotAdapter')
    && brain.includes('classifyRisk(') && brain.includes('review.pass === true'), 'Brain first, scoped delegation and review');
}

if (ticket === 'T17' || ticket === 'T-17') {
  const harness = readText('electron/main/store/harness-memory.ts');
  check('R17_HARNESS', harness.includes('@deepseek-ai/dsh-session-query-sqlite') &&
    harness.includes('sessionQuery.searchEvents') && readText('electron/main/index.ts').includes('recall_memory') &&
    !readText('electron/main/store/memory-store.ts').includes('this.readProfile(),'), 'Scoped DSH session search');
}

if (ticket === 'T18' || ticket === 'T-18') {
  const runner = readText('electron/main/task-runner.ts');
  const main = readText('electron/main/index.ts');
  check('R18_STATUS', runner.includes('lastActivityAt') && runner.includes('无法确认仍在执行')
    && main.includes('runner.localVerdict()') && main.includes('args.include_dsh'), 'Local progress and explicit DSH lookup');
}

if (ticket === 'T23A' || ticket === 'T-23A') {
  const review = readText('electron/main/board/voice-review.ts');
  check('R23A_VOICE_REVIEW', review.includes('renameSync') && review.includes('until') &&
    readText('electron/main/orchestrator.ts').includes('onReviewSpeech') &&
    readText('electron/main/index.ts').includes('board_review') && !review.includes('setInterval('),
    'Local review, atomic reminders, no polling');
}

const deliveryChecks = {
  T19: ['electron/main/board/desk.ts', 'interrupted', 'lastActivityAt', 'stale'],
  T20: ['electron/main/board/desk.ts', 'setImmediate', 'supplement'],
  T21: ['electron/main/agent/brain-adapter.ts', 'input.leader', 'review.pass === true'],
  T22: ['electron/main/board/artifact.ts', 'realpathSync', 'sha256'],
  T23: ['src/renderer/components/DeskCard.tsx', '看成品', '看板报告', '稍后看'],
  T24: ['electron/main/store/evidence.ts', 'confirmed', 'source'],
  T25: ['electron/main/store/evidence.ts', 'reference', 'topic'],
  T26: ['electron/main/board/desk.ts', 'parentId', 'version', 'workspace'],
  T28: ['electron/main/board/artifact.ts','previewBundle','sha256','recoverArtifacts'],
  T29: ['src/renderer/App.tsx','onCursorHover','hoverOpenedRef','onTransitionEnd'],
  T30: ['src/renderer/components/Studio.tsx','预览','报告','待你决定'],
  T31: ['src/renderer/components/pearl.css','liquid-glass','prefers-reduced-motion','island-card'],
  T32: ['electron/main/board/usage.ts','assistant/message','cacheReadTokens','localDay'],
  T33: ['electron/main/board/desk.ts','disposition','acceptedParts','reopen'],
  T34: ['scripts/build-icons.mjs','lingxi.ico','lingxi-mark','256','32'],
  T47: ['src/renderer/components/tide.css','--divider','tabular-nums','data-glass-moving','prefers-reduced-motion'],
  T46: ['src/renderer/components/tide.css','--rim-light','reef-tools','data-glass-moving','prefers-reduced-motion'],
  T45: ['src/renderer/components/VoiceControls.tsx','GlassLens','data-glass-highlight','data-glass-host'],
  T44: ['src/renderer/components/tide.css','tide-lens','tide-rise','prefers-reduced-motion','data-tide'],
  T43: ['src/renderer/components/DynamicIsland.tsx','island-project','reef-tools','transcript-main','handleTranscriptPointerDown'],
  T42: ['src/renderer/components/Dolphin.tsx','splash','tail','prefers-reduced-motion','requestAnimationFrame'],
  T41: ['resources/brand/lingxi-mark.svg','dolphin','palm','tide','prefers-reduced-motion'],
  T49: ['electron/main/agent/brain-adapter.ts','isTaskAlive','cancelTask','isGroupBusy'],
  T55: ['electron/main/desktop/targets.ts','readdir','lstat','resolveDesktop'],
  T59: ['electron/main/voice/report-player.ts','acknowledge','stopped','played'],
  T60: ['electron/main/wakeword/kws-service.ts','owner','wake','command'],
  T63: ['electron/main/voice/hangup-hint.ts','probe','reset','tokenAges'],
  T62: ['electron/main/voice/focus.ts','verify','wake','reset'],
  T61: ['electron/main/voice/owner-input.ts','verify','stop','wake'],
  T56: ['electron/main/orchestrator.ts','sessionSeq','handleUserAudioChunk','mic-control','isConnected'],
  T57: ['electron/main/desktop/actions.ts','launch_app','resolveDesktop','get_window_state','typeApp'],
  T58: ['docs/tickets/T-58.md','语音','窗口','声纹'],
  T54: ['electron/main/voice/owner.ts','SpeakerEmbeddingExtractor','16000','verify'],
  T53: ['electron/main/voice/qwen-omni.ts','synthesizeReceipt','audio_transcript','reportActive','input_audio_transcription'],
  T52: ['electron/main/desktop/driver.ts','cua-driver.exe','mcp','tools/call','windowsHide'],
  T51: ['src/renderer/components/ChatPanel.tsx','onLostPointerCapture','chat-window-bar','chat-window-list'],
  T50: ['electron/main/voice/qwen-omni.ts','synthesizeReceipt','response.created','response.done'],
  T48: ['electron/main/voice/report-player.ts','ReportPlayer','finish','stop','played','interrupted'],
  T39: ['electron/main/store/temporary-preferences.ts','parseTemporary','expiresAt','pending',"action:'end'","action:'date'"],
  T38: ['electron/main/store/memory-policy.ts','canRemember','readDecision','temporary'],
  T37: ['electron/main/board/morning-digest.ts','readProbeTimes','待确认进度','sha256','verify'],
  T36: ['src/renderer/components/Studio.tsx','工作简报','灵犀记忆','MemoryLibrary'],
  T35: ['src/renderer/components/RuntimeHealth.tsx','运行状态','运行风险提示','partial','stale'],
  T27: ['scripts/test-delivery.mjs', 'codex', 'agy', 'assert'],
};
const spec = deliveryChecks[ticket.replace('-', '')];
if (spec) {
  const file = readText(spec[0]);
  if (spec === deliveryChecks.T63) {
    const o=readText('electron/main/orchestrator.ts'), v=readText('electron/main/voice/qwen-omni.ts'), t=readText('scripts/test-hang-latency.mjs');
    check('R63_HINT', o.includes("role === 'user' && final && isHangupCommand(text)") && v.includes('silence_duration_ms: 1500') && !/stopSession|disconnect|writeFile|fetch\(/.test(file) && t.includes('assert'), 'Only accelerate silence, preserve verified final transcript and ordinary pauses');
  }
  if (spec === deliveryChecks.T62) {
    const w=readText('electron/main/wakeword/kws-service.ts'), v=readText('electron/main/voice/owner.ts'), tests=readText('scripts/test-focus.mjs');
    check('R62_LOCAL', w.includes('owner') && v.includes('best<0.41||second<0.27') && v.includes('max.wake>=0.43') && !/fetch\(|new WebSocket|writeFile/.test(file) && tests.includes('assert'),'Local separated wake requires owner and timing checks');
  }
  if (spec === deliveryChecks.T59) {
    const m=readText('electron/main/index.ts'), w=readText('src/renderer/audio/playback-worklet.ts');
    check('R59_STOP',!(/orchestrator\.clearAnnouncements\(\);\s*return\s*\{ok:true,message:'已停止播报/.test(m))&&w.includes('reportId')&&/interrupt|stopped|cleared|stopAck/i.test(w)&&readText('scripts/test-stop-receipt.mjs').includes('assert'),'Playback acknowledgement and negative cases');
  }
  if (spec === deliveryChecks.T60 || spec === deliveryChecks.T61) {
    const t=spec === deliveryChecks.T60?'wake':'stop', o=readText('electron/main/voice/owner.ts');
    check('R_OWNER_'+t,o.includes('best<0.41||second<0.27')&&o.includes('max.wake>=0.43')&&o.includes('max.stop>=0.46')&&readText('scripts/test-'+t+'-distance.mjs').includes('assert'),'No global owner threshold relaxation, local regression');
  }
  if (spec === deliveryChecks.T56) {
    const v=readText('scripts/test-startup-audio.mjs');
    check('R56_START', /startupAudio|startupBuffer|pendingAudio|earlyAudio|connectBuffer/i.test(file)&&file.includes('reports?.consume')&&v.includes('assert')&&v.includes('startSession'),'Scoped startup audio and real session regression');
  }
  if (spec === deliveryChecks.T57) {
    const d=readText('scripts/test-desktop-discovery.mjs');
    check('R57_DISCOVER', /选中/.test(file)&&file.includes('list_windows')&&!/run_script|kill_app|clipboard_read/.test(file)&&d.includes('assert')&&d.includes('选中'),'Selection and scoped Windows actions');
  }
  if (spec === deliveryChecks.T55) {
    const a=readText('electron/main/desktop/actions.ts'), o=readText('electron/main/orchestrator.ts'),p=readText('electron/main/voice/report-player.ts');
    check('R55_SCOPE',a.includes('resetConversation')&&a.includes('resolveDesktop')&&o.includes('operate_computer')&&a.includes('list_windows'),'Scoped continuation and dynamic target checks');
    check('R55_HANDOFF',p.includes('ownerSpeech')&&p.includes('handleCommand')&&readText('scripts/test-turn-desktop.mjs').includes('打开桌面的'),'Verified follow-up and incomplete-command regression');
  }
  if (spec === deliveryChecks.T54) {
    const m=readText('electron/main/index.ts'),r=readText('electron/main/voice/report-player.ts'),w=readText('electron/main/wakeword/kws-service.ts');
    check('R54_OWNER',m.includes('owner')&&r.includes('owner')&&w.includes('owner'),'Speaker checks for wake and report');
    check('R54_LOCAL',!/(?:fetch\(|https?:\/\/|new WebSocket)/.test(file)&&readText('electron-builder.yml').includes('resources/voice'),'Local-only template and packaged extractor');
  }
  if (spec === deliveryChecks.T53) {
    const m=readText('electron/main/index.ts'), o=readText('electron/main/orchestrator.ts'), a=readText('src/renderer/audio/audio-engine.ts');
    check('R53_MIC',a.includes('getUserMedia')&&a.includes('sendAudioChunk')&&m.includes('orchestrator.handleUserAudioChunk')&&o.includes('sendAudioChunk'),'Capture and stream audio');
    check('R53_OUT',m.includes('reports?.acknowledge')&&m.includes('lingxi:report-audio')&&o.includes('desktop')&&o.includes('synthesizeReceipt')&&file.includes('r.exact'),'Voice receipt bound to live audio and verified result');
  }
  if (spec === deliveryChecks.T52) {
    const m=readText('electron/main/index.ts'),d=readText('electron/main/desktop/actions.ts'),o=readText('electron/main/orchestrator.ts');
    check('R52_TARGET',d.includes('window_id')&&d.includes('tab_id')&&d.includes('browser_navigate')&&d.includes('get_browser_state')&&!/run_script|kill_app|existing_profile|clipboard_read/.test(d),'Window and tab scope');
    check('R52_RECEIPT',m.includes('desktopActions')&&o.includes('desktop')&&readText('scripts/test-desktop-actions.mjs').includes('打开百度'),'Dispatch by speech with observed result');
  }
  if (spec === deliveryChecks.T50) {
    const main=readText('electron/main/index.ts'),voice=readText('electron/main/orchestrator.ts'),media=readText('electron/main/media/drama.ts');
    check('R50_TURN',voice.includes('synthesizeReceipt')&&readText('electron/main/voice/report-player.ts').includes('AbortController'), 'Session voice and cancellable receipt');
    check('R50_INTENT',main.includes('!raw.trim()')&&main.includes('新任务须由用户亲自选主脑')&&media.includes('抖音')&&media.includes('context('), 'Daily commands and bounded selection');
    check('R50_BROWSER',readText('electron/main/media/player.ts').includes('https://www.douyin.com/')&&readText('scripts/test-voice-continuity.mjs').includes('第一步'), 'Official entry and dialogue replay');
  }
  if (spec === deliveryChecks.T48) {
    const main=readText('electron/main/index.ts'),media=readText('electron/main/media/drama.ts'), voice=readText('electron/main/orchestrator.ts');
    check('R48_AUDIO',main.includes('lingxi:report-ended') && voice.includes('reports') && readText('src/renderer/audio/playback-worklet.ts').includes('reportId') && readText('electron/main/voice/qwen-omni.ts').includes('reportActive'), 'Playback receipt and guard');
    check('R48_ROUTE',main.includes('drama') && readText('electron/main/board/desk.ts').includes('everyday') && media.includes('短剧') && !/assign_coding_task|\.choose\(/.test(media), 'Everyday routing separate from assignment');
    check('R48_VIDEO',readText('electron/main/media/player.ts').includes('currentTime') && main.includes('新任务须由用户亲自选主脑'), 'Observe playback, retain manual choice');
  }
  if (spec === deliveryChecks.T39) {
    const main = readText('electron/main/index.ts');
    const panel = readText('src/renderer/components/MemoryLibrary.tsx');
    const ev = readText('electron/main/store/evidence.ts');
    check('R39_LIFETIME', ["'pending'", "'ended'", "'expired'", "'superseded'", 'expiresAt <= now', 'endTemporary', 'temporary_preferences'].every(s=>ev.includes(s)),
      'Availability is derived in the local evidence store.');
    check('R39_ADVICE', main.includes('temporaryAdvice') && readText('electron/main/board/desk.ts').includes('temporaryAdvice')
      && ev.includes('temporaryRows') && !/fetch\(|child_process|setInterval|assign_coding_task/.test(file),
      'Local temporary scope and non-executing advice.');
    check('R39_BOUNDARY', panel.includes('临时') && panel.includes('endTemporary')
      && main.includes('lingxi:end-temporary') && main.includes('新任务须由用户亲自选主脑')
      && readText('electron/preload/index.ts').includes('lingxi:end-temporary'),
      'Manual leader choice retained, board can retire a specific temporary preference.');
  }
  if (spec === deliveryChecks.T38) {
    const main = readText('electron/main/index.ts');
    const ev = readText('electron/main/store/evidence.ts');
    check('R38_POLICY', main.includes('canRemember(') && ev.includes('readDecision(') && ev.includes('currentDecision(')
      && main.includes('currentDecision(') && main.includes('新任务须由用户亲自选主脑') && !/child_process|fetch\(|writeFile/.test(file),
      'Decisions checked against user evidence, independent of the memory tool.');
    check('R38_BOARD', main.includes('decisionRows(') && readText('src/renderer/components/MemoryLibrary.tsx').includes('已撤销')
      && ev.includes('decisionRows(') && ev.includes('ORDER BY at DESC') && ev.includes('role'),
      'Decisions visible separately and latest source is shared.');
  }
  if (spec === deliveryChecks.T37) {
    check('R37_SCOPE', ["columnId === 'doing'", 'autoPlaced === true', 'dshRunning === false',
      'dshActivityAt', 'Math.abs', '<= 2000', "digest('hex').slice(0, 16)", 'run/probe/sessions'].every(key=>file.includes(key)),
      'Only corroborated inactive auto-placed probe cards within two seconds.');
    check('R37_PRESERVE', !/writeFile|appendFile|unlink|\.splice\(|\.persist\(|\.dispatch\(|child_process|setInterval/.test(file)
      && readText('electron/main/board/desk.ts').includes("case 'accept'"),
      'No board writes or automated approvals in the digest.');
  }
  if (spec === deliveryChecks.T36) {
    const source = readText('electron/main/store/memory-library.ts');
    const entry = readText('electron/main/index.ts').split('lingxi:memory-library')[1]?.slice(0,450) ?? '';
    const panel = readText('src/renderer/components/MemoryLibrary.tsx');
    check('R36_READONLY', source.includes('readMemoryV2') && source.includes('readRecentSessions') &&
      !/writeFile|appendFile|upsertMemory|sendToGroup|child_process/.test(source) &&
      /sender/.test(entry) && /boardWindow\??\.webContents/.test(entry) &&
      readText('electron/preload/index.ts').includes('lingxi:memory-library'),
      'Board-only read of local structured memory and session summaries.');
    check('R36_VIEWS', !file.includes('简报与记忆') && !readText('src/renderer/components/Board.tsx').includes('记忆水位') &&
      ['会话摘要','个人','项目','搜索'].every(key=>panel.includes(key)) && !panel.includes('dangerouslySetInnerHTML'),
      'Split brief and searchable memory list. Show summaries separately as text.');
  }
  if (spec === deliveryChecks.T35) {
    const source = readText('electron/main/board/runtime-health.ts');
    const main = readText('electron/main/index.ts');
    const bridge = readText('electron/preload/index.ts');
    const ipc = main.match(/ipcMain\.handle\(['"]lingxi:runtime-health['"]([^]*?)(?=\n\s*ipcMain\.|\n\})/)?.[1] || '';
    check('R35_WORKBENCH', /sender/.test(ipc) && /boardWindow\??\.webContents/.test(ipc) && /readRuntimeHealth\(\)/.test(ipc),
      'Only the workbench may request health. Check event.sender against boardWindow?.webContents as in lingxi:usage before readRuntimeHealth().');
    check('R35_STATIC_CO002', /(?:require\s*\(\s*|from\s*)['"]\.\.\/\.\.\/\.\.\/docs\/collaboration\/health\.cjs['"]/.test(source),
      'electron/main/board/runtime-health.ts must bundle require("../../../docs/collaboration/health.cjs") literally. No dynamic require(file) or dist copies.');
    const studio35 = readText('src/renderer/components/Studio.tsx');
    check('R35_REENTER', (studio35.match(/health\.refresh\b/g) || []).length >= 2 ||
      /useRuntimeHealth\([^)]*page|useEffect\(\(\) => [^{]*\{?\s*(?:void )?onRefresh\(/.test(studio35 + file),
      'Re-read the sample when entering 简报与记忆 and keep manual refresh available.');
    check('R35_FRESH', !/fresh:\s*['"]正常['"]/.test(file) && /setTimeout/.test(file) &&
      readText('src/renderer/components/Studio.tsx').includes('<RuntimeHealth'),
      'Fresh data can have risks. Use needsAttention in label AND sentence. Do not hardcode fresh as 正常. Expire open view via one-shot setTimeout after sampledAt + 420001, no polling. Mount <RuntimeHealth>.');
    check('R35_READONLY', source.includes('collaboration/health.cjs') &&
      source.includes('readHealth') && source.includes('health.json') &&
      !/writeFile|appendFile|child_process|setInterval|sendToGroup|assign_coding_task/.test(source) &&
      [main,bridge].every(s=>s.includes('lingxi:runtime-health')) &&
      readText('src/renderer/components/Studio.tsx').includes('RuntimeHealth'),
      'Use CO-002 and the board bridge without dispatching or collecting');
  }
  if (spec === deliveryChecks.T20) {
    const voice = readText('electron/main/orchestrator.ts');
    check('R20_LOCAL_RECEIPT', voice.includes('this.sayReceipt(turn, turn.review.message)') &&
      voice.includes('this.currentTurn !== turn || turn.interrupted') &&
      readText('electron/main/index.ts').includes('readReceipt,') &&
      readText('electron/main/voice/local-receipt.ts').includes('SetOutputToAudioStream'),
      'Local speech reads actual receipts and honors interruption');
  }
  check('R_' + ticket, spec.slice(1).every(s => file.includes(s)), spec.join(' / '));
}
const elapsedMs = Number(process.hrtime.bigint() - startNs) / 1e6;
const withinLatency = elapsedMs <= 200;
check(
  'R_LATENCY',
  withinLatency,
  `elapsed=${elapsedMs.toFixed(1)}ms (limit<=200ms)`,
);

const passedCount = checks.filter((c) => c.ok).length;
const totalCount = checks.length;
const allOk = passedCount === totalCount;

console.log(
  `GATE ${allOk ? 'PASS' : 'FAIL'} | ticket=${ticket} | passed=${passedCount}/${totalCount} | elapsed=${elapsedMs.toFixed(1)}ms`,
);
for (const c of checks) {
  console.log(`  [${c.ok ? 'PASS' : 'FAIL'}] ${c.id}: ${c.detail}`);
}

process.exit(allOk ? 0 : 1);
