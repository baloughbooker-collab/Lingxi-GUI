// Runs in the isolated test main process created by delivery-ui.mjs.
const ensure = require('node:assert/strict');
const sleepProbe = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
let fixtureCursor = { x: -100, y: -100 };
const demoInvoke = () => {
  throw Error('Unexpected CLI invocation');
};
async function demo() {
  const js = (win, src) => win.webContents.executeJavaScript(src);
  const waitFor = async (fn, tries = 150) => {
    for (let i = 0; i < tries; i++) {
      if (await fn()) return;
      await sleepProbe(70);
    }
    throw Error('等待超时 ' + fn);
  };
  const click = async (win, selector) =>
    ensure.ok(
      await js(
        win,
        '(()=>{const el=document.querySelector(' +
          JSON.stringify(selector) +
          ');if(!el)return false;el.click();return true})()',
      ),
      selector,
    );
  const shot = async (win, name) => {
    await sleepProbe(500);
    const image = await win.webContents.capturePage();
    fs.writeFileSync(path.join(fixture.out, name + '.png'), image.toPNG());
    console.log(name, image.getSize());
  };
  const folder = path.join(fixture.dir, 'frames');
  const clips = [];
  let frame = 0;
  if (fixture.record) fs.mkdirSync(folder);
  const record = async (win, seconds, caption, interact) => {
    if (!fixture.record) return;
    const start = Date.now(),
      n = seconds * 8;
    clips.push([frame, n, caption]);
    for (let i = 0; i < n; i++) {
      if (interact) await interact(i);
      const img = await win.webContents.capturePage();
      fs.writeFileSync(path.join(folder, String(frame++).padStart(4, '0') + '.png'), img.toPNG());
      await sleepProbe(Math.max(0, start + (i + 1) * 125 - Date.now()));
    }
  };
  const main = mainWindow;
  const has = (win, sel) => js(win, '!!document.querySelector(' + JSON.stringify(sel) + ')');
  await waitFor(() => has(main, '.top-pill'));
  const r = desk.snapshot().items[0];
  ensure.equal(r?.state, 'failed');
  ensure.ok(r.preview, JSON.stringify(r));
  trelloStore.dispatch({
    type: 'run-update',
    runId: r.id,
    title: r.title,
    status: 'blocked',
    progress: r.message,
    running: false,
    activityAt: r.lastActivityAt,
  });
  trelloStore.alignTrials(new Set([r.id]));
  ensure.equal(trelloStore.snapshot().cards.find((c) => c.runId === r.id).columnId, 'review');
  createBoardWindow();
  const board = boardWindow;
  await waitFor(() => has(board, '.studio-cover img'));
  await shot(board, 'home');
  const hover = async (name) => {
    const focus = BrowserWindow.getFocusedWindow();
    async function aim(sel) {
      const p = await js(
        main,
        '(()=>{const r=document.querySelector(' +
          JSON.stringify(sel) +
          ').getBoundingClientRect();return {x:r.left+r.width/2,y:r.top+r.height/2}})()',
      );
      const b = main.getBounds();
      fixtureCursor = { x: b.x + p.x, y: b.y + p.y };
    }
    await aim('.top-pill');
    await waitFor(() => islandExpanded && has(main, '.island-card'));
    await sleepProbe(300);
    await aim('.island-card');
    await sleepProbe(420);
    ensure.ok(islandExpanded && main.isAlwaysOnTop());
    ensure.equal(focus, BrowserWindow.getFocusedWindow());
    if (name) {
      const captured = await main.webContents.capturePage();
      const px = captured.toBitmap();
      const w = captured.getSize().width;
      const alpha = px[(w * 80 + Math.round(w / 2)) * 4 + 3];
      console.log('panel alpha', alpha, 'native glass applied', frost?.sync(interactiveRects));
      ensure.ok(alpha > 80 && alpha < 255);
      await shot(main, name);
      // Reproducible light and dark test backgrounds. No pixels are read from other apps.
      for (const [theme, background] of [
        [
          'dawn',
          'radial-gradient(ellipse at 60% 60%,#ffcf93,transparent 60%),linear-gradient(140deg,#eff3ea 22%,#7dbbb3 64%,#243854)',
        ],
        [
          'dusk',
          'radial-gradient(ellipse at 16% 9%,#725889,transparent 50%),radial-gradient(ellipse at 86% 76%,#166762,transparent 50%),#10232d',
        ],
      ]) {
        await js(main, 'document.body.style.background=' + JSON.stringify(background));
        await sleepProbe(180);
        const img = await main.webContents.capturePage({ x: 0, y: 0, width: 640, height: 405 });
        fs.writeFileSync(path.join(fixture.out, theme + '.png'), img.toPNG());
      }
      await js(main, 'document.body.style.background=""');
    }
    fixtureCursor = { x: -100, y: -100 };
    await waitFor(() => !islandExpanded);
    await sleepProbe(220);
    ensure.ok(!(await has(main, '.island-card')));
  };
  await hover('hover');
  const key = async (k) =>
    js(
      main,
      'document.querySelector(".top-pill-chevron").dispatchEvent(new KeyboardEvent("keydown",{bubbles:true,key:' +
        JSON.stringify(k) +
        '}))',
    );
  await key('Enter');
  await waitFor(() => islandExpanded && has(main, '.island-card'));
  await key('Escape');
  await waitFor(() => !islandExpanded);
  console.log('PASS keyboard Enter/Escape and focus retained on hover');
  await record(board, 3, '01    进入工作台，直接看到你关注的商城和验收状态。');
  await js(
    main,
    "document.body.style.background='radial-gradient(ellipse at 16% 9%,#725889,transparent 50%),radial-gradient(ellipse at 86% 76%,#166762,transparent 50%),#10232d'",
  );
  await record(main, 4, '02    鼠标移入展开，移开收起。面板上可以直接试用。', async (i) => {
    if (i === 3) {
      const b = main.getBounds();
      fixtureCursor = { x: b.x + b.width / 2, y: b.y + 16 };
    }
    if (i === 24) fixtureCursor = { x: -100, y: -100 };
  });
  await js(main, 'document.body.style.background=""');
  await click(board, '.studio-rail nav button:nth-child(3)');
  await waitFor(() => has(board, '.studio-grid img'));
  await shot(board, 'gallery');
  await click(board, '.studio-rail nav button:nth-child(4)');
  await waitFor(() => has(board, '.usage-viz'), 1100);
  ensure.ok(await js(board, 'document.querySelector(".usage-highlight b").textContent!=="—"'));
  await shot(board, 'usage');
  await record(board, 3, '03    点 Token 用量，按项目、任务或会话查看消耗。演示中已隐去项目名。');
  await click(board, '.usage-tabs button:last-child');
  await waitFor(() => has(board, '.usage-rank button'));
  await click(board, '.usage-rank button');
  await waitFor(() => js(board, '!!document.querySelector(".usage-top select").value'));
  await click(board, '.usage-rank button');
  await waitFor(() => has(board, '.usage-scope'));
  await click(board, '.usage-rank button');
  await waitFor(() => js(board, 'document.querySelectorAll(".usage-rank button").length===1'));
  await click(board, '.usage-scope button');
  await click(board, '.studio-rail nav button:nth-child(5)');
  await shot(board, 'brief');
  await click(board, '.studio-rail nav button:first-child');
  board.setSize(700, 720);
  await shot(board, 'narrow');
  ensure.ok(
    await js(
      board,
      'document.querySelector(".studio-feed").scrollWidth<=document.querySelector(".studio-feed").clientWidth+1',
    ),
  );
  board.setSize(1260, 840);
  const start = Date.now();
  const open = localSpeech('我想看看');
  console.log('intent', open, Date.now() - start);
  ensure.ok(open?.ok && !desk.snapshot().reportId);
  await waitFor(() => previewWindow?.isVisible());
  const page = previewWindow;
  ensure.equal(previewRun, r.id);
  await waitFor(() => has(page, '#grid article'));
  await waitFor(() => js(page, '[...document.images].every(i=>i.complete && i.naturalWidth>0)'));
  console.log('loaded ms', Date.now() - start);
  await shot(page, 'coffee');
  await record(page, 3, '04    说「我想看看」，直接打开可操作的商城首页。');
  await hover();
  const count = () => js(page, 'document.querySelectorAll("#grid article").length');
  ensure.equal(await count(), 8);
  await click(page, '#filters button:nth-child(2)');
  ensure.equal(await count(), 2);
  await click(page, '#filters button:first-child');
  await click(page, '#add');
  await click(page, '#bag');
  const amount = () => js(page, 'Number(document.querySelector(".summary strong").textContent)');
  ensure.equal(await amount(), 26);
  await record(page, 2, '05    加入一杯桂花拿铁，购物车显示 26 元。');
  await click(page, '#lines [data-step="1"]');
  await record(page, 2, '06    再加一杯，合计变成 52 元。');
  ensure.equal(await amount(), 52);
  await shot(page, 'cart');
  const later = localSpeech('我现在在忙，半小时后提醒我。');
  console.log('later', later);
  ensure.ok(later?.ok && !page.isVisible() && !board.isVisible());
  const reminders = JSON.parse(fs.readFileSync(path.join(fixture.dir, 'board-reminders.json'), 'utf8'));
  ensure.equal(reminders.length, 1);
  ensure.equal(reminders[0].cardId, trelloStore.snapshot().cards.find((c) => c.runId === r.id).id);
  ensure.ok(Math.abs(reminders[0].at - Date.now() - 1800000) < 4000);
  ensure.ok(localSpeech('我想看看')?.ok);
  await waitFor(() => previewWindow?.isVisible());
  ensure.equal(previewWindow, page);
  ensure.equal(await amount(), 52);
  await record(page, 2, '07    说「我忙，半小时后提醒我」，收起后再打开，购物车仍在。');
  await click(page, '.remove');
  ensure.equal(await amount(), 0);
  await click(page, '#cart .head button');
  page.setContentSize(390, 730);
  await shot(page, 'mobile');
  ensure.ok(await js(page, 'document.documentElement.scrollWidth<=innerWidth'));
  ensure.ok(localSpeech('取消提醒')?.ok);
  page.hide();
  ensure.ok(localSpeech('看报告')?.ok);
  await waitFor(() => board.isVisible() && has(board, '.lx-detail article'));
  ensure.equal(desk.snapshot().reportId, r.id);
  await shot(board, 'report');
  const chooseReview = async (op) => {
    await waitFor(() => has(board, '[data-decision="' + op + '"]'));
    await click(board, '[data-decision="' + op + '"]');
  };
  const confirmReview = async (op, expected) => {
    await waitFor(() => has(board, '[data-confirm="' + op + '"]'));
    await click(board, '[data-confirm="' + op + '"]');
    await waitFor(() => desk.snapshot().items[0]?.disposition === expected);
    await sleepProbe(180);
  };
  const typeReview = async (label, value) =>
    js(
      board,
      '(()=>{const t=document.querySelector(' +
        JSON.stringify('textarea[aria-label="' + label + '"]') +
        ');Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype,"value").set.call(t,' +
        JSON.stringify(value) +
        ');t.dispatchEvent(new Event("input",{bubbles:true}))})()',
    );
  await chooseReview('partial');
  await waitFor(() => has(board, '.review-form'));
  await typeReview('其他已确认部分', '首页商品展示、购物车交互');
  await typeReview('待处理工作', '补齐订单接口与后端联调');
  if (await has(board, '.review-choices input')) await click(board, '.review-choices input');
  await shot(board, 'partial');
  await record(board, 4, '08    先验收前端，留下后端待办。技术检查和你的决定分开记录。');
  await confirmReview('partial', 'partial');
  await chooseReview('pause');
  await confirmReview('pause', 'paused');
  ensure.ok(!trelloStore.snapshot().cards.some((c) => c.runId === r.id));
  await chooseReview('reopen');
  await confirmReview('reopen', 'partial');
  await chooseReview('accept');
  await waitFor(() => has(board, '[data-confirm="accept"]:disabled'));
  await typeReview('处理说明', '本次仅验收静态前端，后端单独跟进。');
  await confirmReview('accept', 'accepted');
  ensure.equal(trelloStore.snapshot().cards.find((c) => c.runId === r.id).columnId, 'done');
  await shot(board, 'accepted');
  await chooseReview('reopen');
  await confirmReview('reopen', undefined);
  await chooseReview('close');
  await confirmReview('close', 'closed');
  await chooseReview('reopen');
  await confirmReview('reopen', undefined);
  ensure.ok(localSpeech('打开看板')?.ok);
  await waitFor(() => has(board, '.studio-kanban .studio-open'));
  ensure.ok(!desk.snapshot().reportId);
  await shot(board, 'kanban');
  await record(board, 3, '09    说「打开看板」，试用和报告各有自己的入口。');
  await click(board, '.studio-open');
  await waitFor(() => previewWindow?.isVisible());
  ensure.equal(previewRun, r.id);
  previewWindow.hide();
  await click(board, '.studio-rail nav button:first-child');
  await waitFor(() => has(board, '.studio-cover'));
  await click(board, '.studio-cover');
  await waitFor(() => previewWindow?.isVisible());
  previewWindow.destroy();
  await click(board, '.studio-head .studio-primary');
  await waitFor(() => has(board, '.studio-compose textarea'));
  await shot(board, 'compose');
  await js(board, "window.dispatchEvent(new KeyboardEvent('keydown',{key:'Escape'}))");
  await waitFor(async () => !(await has(board, '.studio-compose')));
  await js(board, "window.dispatchEvent(new KeyboardEvent('keydown',{key:'k',ctrlKey:true}))");
  ensure.ok(await js(board, "document.activeElement===document.querySelector('.studio-head input')"));
  createBoardWindow();
  await waitFor(() => has(board, '.studio-cover'));
  await click(board, '.studio-cover');
  await waitFor(() => previewWindow?.isVisible());
  ensure.equal(localSpeech('如果把这里换成金色呢？'), null);
  ensure.equal(desk.snapshot().items.length, 1);
  // Ask explicitly to choose again so this revision stays a draft without any real agent.
  const next = localSpeech('把这里换成金色，重新选主脑');
  ensure.ok(next?.ok, JSON.stringify(next));
  const draft = desk.snapshot().items[0];
  ensure.equal(draft.state, 'draft');
  ensure.equal(draft.parentId, r.id);
  ensure.equal(draft.leader, undefined);
  await desk.action({ type: 'later', id: draft.id });
  previewWindow.destroy();
  await waitFor(() => js(board, 'document.querySelectorAll(".studio-name").length===1'));
  await shot(board, 'decisions');
  await click(board, '.studio-rail nav button:nth-child(3)');
  await waitFor(() => has(board, '.studio-cover'));
  await click(board, '.studio-cover');
  await waitFor(() => previewWindow?.isVisible());
  previewWindow.destroy();
  const filename = path.join(fixture.project, 'weiguang-coffee', 'shop.js');
  fs.appendFileSync(filename, '\n// changed');
  ensure.equal(localSpeech('我想看看')?.ok, false);
  fs.unlinkSync(filename);
  ensure.equal(localSpeech('我想看看')?.ok, false);
  if (fixture.record) fs.writeFileSync(path.join(fixture.out, 'studio-frames.tmp'), JSON.stringify({ folder, clips }));
  console.log(
    'PASS saved trial, hover twice, eight products, cart, reminder and resume, report, board, gallery, missing / changed asset',
  );
}
