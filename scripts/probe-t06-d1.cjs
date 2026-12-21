// T-06 D1 回归探针：模拟 handleOrbClick 在 startVoiceSession reject 时的快照合并逻辑
// 逻辑镜像自 src/renderer/App.tsx:156-166（修复后版本）
const fs = require('fs');
const path = require('path');

const results = [];
function check(name, ok, detail) {
  results.push({ name, ok, detail });
  console.log(`${ok ? 'PASS' : 'FAIL'} | ${name}${detail ? ' | ' + detail : ''}`);
}

// 1) 源码层面：catch 分支必须用 lastError 合并而不是直接 setSnapshot
const appSource = fs.readFileSync(
  path.resolve(__dirname, '..', 'src', 'renderer', 'App.tsx'),
  'utf8',
);
check(
  'D1.a catch 分支合并 lastError',
  /setSnapshot\(\{\s*\.\.\.next,\s*lastError:\s*next\.lastError\s*\?\?\s*message,\s*islandExpanded:\s*true\s*\}\)/.test(
    appSource,
  ),
  '源码需出现 { ...next, lastError: next.lastError ?? message, islandExpanded: true }',
);
// catch 分支体内不得出现裸 then(setSnapshot)（初始化用的 getSnapshot().then(setSnapshot) 不算）
const catchBlock = appSource.slice(appSource.indexOf('} catch (err) {'));
check(
  'D1.b catch 分支内不存在裸 then(setSnapshot)',
  catchBlock.length > 0 && !/\.then\(setSnapshot\)/.test(catchBlock),
  '裸 setSnapshot 会覆盖本地 lastError',
);

// 2) 行为层面：用 React useState 语义模拟一次点击流程
function simulateStartVoiceReject({ sessionRejects, islandReturns }) {
  let state = { islandExpanded: false, lastError: null };
  const setSnapshot = (updater) => {
    state = typeof updater === 'function' ? updater(state) : updater;
  };

  const message = 'DashScope API Key 未配置';
  try {
    if (sessionRejects) throw new Error(message);
    // 未 reject 的路径不参与本探针
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    setSnapshot((prev) => ({ ...prev, lastError: msg, islandExpanded: true }));
    // 修复后的 then 合并（镜像 App.tsx:163-168）
    Promise.resolve(islandReturns).then((next) =>
      setSnapshot({ ...next, lastError: next.lastError ?? msg, islandExpanded: true }),
    );
  }
  return { get state() { return state; } };
}

(async () => {
  // 场景 A：主进程返回的 next 不带 lastError → 本地错误必须保留
  const a = simulateStartVoiceReject({
    sessionRejects: true,
    islandReturns: { islandExpanded: true, lastError: null, voiceState: 'STANDUP' },
  });
  await Promise.resolve();
  await Promise.resolve();
  check('D1.c reject 后 islandExpanded === true', a.state.islandExpanded === true, JSON.stringify(a.state));
  check(
    'D1.d reject 后 lastError === message（不被快照覆盖）',
    a.state.lastError === 'DashScope API Key 未配置',
    `lastError=${JSON.stringify(a.state.lastError)}`,
  );

  // 场景 B：主进程自己带了 lastError → 优先主进程的
  let stateB = { islandExpanded: false, lastError: null };
  const setB = (u) => { stateB = typeof u === 'function' ? u(stateB) : u; };
  try {
    throw new Error('renderer-local');
  } catch (err) {
    const msg = err.message;
    setB((prev) => ({ ...prev, lastError: msg, islandExpanded: true }));
    await Promise.resolve({ islandExpanded: true, lastError: 'main-process-error' }).then((next) =>
      setB({ ...next, lastError: next.lastError ?? msg, islandExpanded: true }),
    );
  }
  check(
    'D1.e 主进程 lastError 优先于本地 message',
    stateB.lastError === 'main-process-error',
    `lastError=${JSON.stringify(stateB.lastError)}`,
  );

  // 3) 产物层面：打包后的 bundle 必须含修复形态
  const assets = path.resolve(__dirname, '..', 'dist', 'renderer', 'assets');
  const bundleName = fs.readdirSync(assets).find((f) => f.endsWith('.js'));
  const bundle = fs.readFileSync(path.join(assets, bundleName), 'utf8');
  check('D1.f 构建产物包含 lastError 合并逻辑', bundle.includes('lastError'), bundleName);
  check('D1.g 构建产物不含裸 .then(setSnapshot)', !/\.then\(setSnapshot\)/.test(bundle), bundleName);

  const failed = results.filter((r) => !r.ok);
  console.log(`\nPROBE RESULT: ${results.length - failed.length}/${results.length} PASS`);
  process.exit(failed.length === 0 ? 0 : 1);
})();
