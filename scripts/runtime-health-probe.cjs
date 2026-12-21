// Run with node scripts/shot-ui.mjs --delivery --runtime-health after npm.cmd run build.
// Isolated user profile, real Electron renderer, preload, IPC and CO-002 reader.
const assertHealth = require('node:assert/strict');
const demoInvoke = () => { throw Error('Unexpected task dispatch'); };
const pauseHealth = ms => new Promise(resolve => setTimeout(resolve, ms));

async function demo() {
  const sample = path.join(fixture.dir, 'health.json');
  const setSample = (fields = {}) => fs.writeFileSync(sample, JSON.stringify({
    time: Date.now(), watchers: 4, counts: {}, errors: [],
    groups: { privateGroup: { fresh: 5, total: 5, near: 0, empty: 0 } },
    text: 'privateLog', ...fields
  }));
  const wait = async (fn, what) => {
    for (let n = 0; n < 100; n++) {
      if (await fn()) return;
      await pauseHealth(60);
    }
    throw Error('Not observed: ' + what);
  };
  const js = script => boardWindow.webContents.executeJavaScript(script);
  const nav = 'nav button[title="工作简报"]';
  const el = selector => 'document.querySelector(' + JSON.stringify(selector) + ')';
  const click = selector => js(el(selector) + '.click()');
  const open = async () => {
    createBoardWindow();
    await wait(() => boardWindow.isVisible() && js('!!' + el(nav)), 'visible workbench entry');
    await click(nav);
    await wait(() => js('!!' + el('.studio-analytics')), 'analytics page');
  };
  const shot = async name => {
    await pauseHealth(350);
    const frame = await boardWindow.webContents.capturePage();
    assertHealth(!frame.isEmpty());
    fs.writeFileSync(path.join(fixture.out, name + '.png'), frame.toPNG());
    console.log(name, frame.getSize());
  };
  const revisit = async () => {
    await click('nav button[title="工作台"]');
    await wait(() => js('!' + el('.studio-analytics')), 'return home');
    await click(nav);
  };
  const state = async (name, pattern, marked) => {
    const body = () => js(el(panel) + '?.innerText || ""');
    try {
      await wait(async () => pattern.test(await body()) && await js('!!' + el(indicator)) === marked, name);
    } catch (e) {
      console.log('Observed', await body(), await js(el(nav) + '.outerHTML'));
      throw e;
    }
    const text = await body();
    assertHealth.doesNotMatch(text, /privateGroup|privateLog|全局正常|一切正常|全部正常/);
    await shot(name);
    return text;
  };
  const panel = '.studio-analytics > :first-child';
  const indicator = nav + ' .studio-health-dot';
  const toggle = '.rh-toggle input';
  setSample();
  await open();
  const normal = await state('fresh', /未见|未发现|未检测|暂无|未观察/, false);
  assertHealth.match(normal,/语音/);
  assertHealth.match(normal,/主脑/);
  assertHealth.match(normal,/验收/);
  setSample({ counts: { limit: 3, handoff: 2 } });
  await revisit();
  const risk = await state('risk', /限流/, true);
  assertHealth.match(risk,/90\s*分钟.*异常.*次/);
  assertHealth.match(risk,/余额不足/);
  const badgeColor = () => js('getComputedStyle(' + el('.rh-pill') + ').color');
  const riskColor = await badgeColor();
  assertHealth.doesNotMatch(risk, /未见风险|未发现风险|\n正常\n/);
  assertHealth.match(risk, /3\s*限流/);
  assertHealth.match(risk, /2\s*交接/);
  assertHealth(await js(el(indicator) + '.getBoundingClientRect().width > 0'), 'marker must be visible');
  setSample({ groups: { privateGroup: { fresh: 6, total: 10, near: 1, empty: 2 } } });
  await revisit();
  const partial = await state('partial', /部分/, true);
  assertHealth.equal(await badgeColor(), riskColor, 'fresh risk and partial should share their warning color');
  assertHealth.match(partial,/未知/);
  assertHealth.match(partial,/耗尽|用尽|上限|用完|已空/);
  await click(toggle);
  await state('muted', /部分/, false);
  boardWindow.destroy();
  await wait(() => !boardWindow, 'window closed');
  await open();
  await wait(async () => await js('!!' + el(toggle)) && !(await js('!!' + el(indicator))), 'marker stays off on reopen');
  await pauseHealth(250);
  assertHealth.equal(await js('!!' + el(indicator)), false);
  assertHealth.equal(await js(el(toggle) + '.checked'), false);
  await click(toggle);
  await wait(() => js('!!' + el(indicator)), 'marker returns on enabling');
  // Leave the page open over the 7-minute validity boundary. No wait for the real sampler.
  setSample({ time: Date.now() - 418000 });
  await click('.rh-refresh');
  await wait(async () => /未见|未发现|暂无|未检测|未观察/.test(await js(el(panel) + '.innerText')), 'manual refresh');
  assertHealth(!await js('!!' + el(indicator)));
  const old = await state('stale', /过期|过时|失效/, true);
  assertHealth.doesNotMatch(old, /已知\s*\d|未见风险/);
  fs.unlinkSync(sample);
  await revisit();
  const missing = await state('missing', /暂无|缺失|没有|未找到|未采样|等待采样/, true);
  assertHealth.doesNotMatch(missing, /已知\s*\d|未见风险/);
  assertHealth.equal(desk.snapshot().items.length, 0);
  console.log('CO-004 PASS: visible entry, scope, risk, partial, off and reopen, reenable, stale and missing, no tasks');
}
