let sampleAudio = 0,
  lastAudio = 0;
const ensure = require('node:assert/strict');
const sleepProbe = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const demoInvoke = async (leader, phase, cwd, prompt, signal, trace) => {
  ensure.equal(cwd, fixture.project);
  trace(phase + ' · 隔离演示');
  await sleepProbe(650);
  if (phase === 'plan') return JSON.stringify({ own: '首页设计与购物袋交互', worker: null, check: ['商品', '购物袋'] });
  if (phase === 'execute') {
    fs.copyFileSync(fixture.sample, path.join(cwd, 'index.html'));
    return '已交付独立的 index.html。首页包含桂花拿铁商品卡和购物袋计数。';
  }
  return JSON.stringify({
    summary: '微光咖啡首页已交付，购物袋可以试用了。',
    pass: true,
    evidence: '已核对独立 HTML 与购物袋逻辑。',
    files: ['index.html'],
    checks: [
      { item: '商品', pass: true, proof: '桂花拿铁 · 26 元' },
      { item: '购物袋', pass: true, proof: '按钮绑定计数逻辑' },
    ],
  });
};
async function demo() {
  const js = (win, src) => win.webContents.executeJavaScript(src);
  const waitFor = async (fn) => {
    for (let i = 0; i < 150; i++) {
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
  let frame = 0;
  const folder = path.join(fixture.dir, 'frames');
  fs.mkdirSync(folder);
  const record = async (win, seconds, label) => {
    if (!fixture.record) return;
    const start = Date.now();
    for (let i = 0; i < seconds * 6; i++) {
      const img = await win.webContents.capturePage();
      fs.writeFileSync(path.join(folder, String(frame++).padStart(4, '0') + '.png'), img.toPNG());
      await sleepProbe(Math.max(1, start + ((i + 1) * 1000) / 6 - Date.now()));
    }
    console.log('frames', frame, label);
  };
  const speech = (name, fallback) => fixture.samples.find((r) => r.name === name)?.asr || fallback;
  const main = mainWindow;
  await waitFor(() => js(main, '!!document.querySelector(".lingxi-stage")'));
  const order = speech('order', '灵犀，帮我做一个咖啡商城首页，我在等，做好了叫我。');
  if (fixture.spoken) {
    const say = async (name, ok) => {
      const wav = fs.readFileSync(path.join(fixture.voiceDir, name + '.wav'));
      const audio = wav.subarray(wav.indexOf('data') + 8);
      if (fixture.vad) await orchestrator.startSession({ ptt: false });
      else await orchestrator.beginPushToTalk();
      ensure.ok(orchestrator.isActive(), orchestrator.getLastError());
      if (fixture.vad && !orchestrator.provider._probe) {
        const p = orchestrator.provider;
        p._probe = true;
        for (const event of ['response_done', 'speech_started', 'error', 'tool_call', 'transcript'])
          p.on(event, (a, b, c) => {
            if (event === 'transcript' && !c) return;
            console.log(
              'vad',
              event,
              event === 'error' ? a?.message : event === 'transcript' ? a + ' ' + b : event === 'tool_call' ? b : '',
            );
          });
      }
      for (let i = 0; i < audio.length; i += 3200) {
        orchestrator.handleUserAudioChunk(audio.subarray(i, i + 3200).toString('base64'));
        await sleepProbe(100);
      }
      sampleAudio = 0;
      const at = Date.now();
      if (fixture.vad) {
        for (let i = 0; i < 65 && (!sampleAudio || i < 25); i++) {
          orchestrator.handleUserAudioChunk(Buffer.alloc(3200).toString('base64'));
          await sleepProbe(100);
        }
      } else orchestrator.endPushToTalk();
      try {
        await waitFor(() => ok() && sampleAudio && orchestrator.getVoiceState() === 'LISTENING');
        const words =
          orchestrator
            .getTranscripts()
            .filter((t) => t.role === 'assistant')
            .at(-1)?.text ?? '';
        if (name === 'show' || name === 'later') ensure.doesNotMatch(words, /接手|准备|还在处理|未完成/);
        if (name === 'show') ensure.match(words, /打开成品|打开试用版/);
        if (name === 'later') ensure.match(words, /提醒/);
        if (name === 'order' || name === 'live') {
          ensure.match(words, /Codex 还是反重力带队/);
          ensure.doesNotMatch(words, /正在|已(?:经)?(?:派|开始|安排|交给|接手)/);
        }
        if (name === 'choose') ensure.match(words, /反重力/);
      } finally {
        console.log(
          'SPEECH',
          name,
          '首包',
          sampleAudio ? sampleAudio - at : null,
          orchestrator.getLastError(),
          '本地回执',
          desk.verdict(),
          '会话',
          orchestrator
            .getTranscripts()
            .filter((t) => ['assistant', 'user'].includes(t.role))
            .slice(-2)
            .map((t) => t.text.slice(0, 130)),
        );
      }
    };
    if (fixture.chat) {
      await say('chat', () => desk.snapshot().items.length === 0);
      ensure.equal(desk.snapshot().items.length, 0);
    }
    await say(fixture.live ? 'live' : 'order', () => desk.snapshot().popup?.state === 'draft');
    if (fixture.live) {
      console.log('LIVE', fixture.dir);
      await click(main, '.lx-choices button:first-child');
      await orchestrator.stopSession();
      sampleAudio = 0;
      for (let i = 0; i < 540; i++) {
        const r = desk.snapshot().items[0];
        if (i % 30 === 0) console.log('step', i, r.state, r.message.slice(0, 100));
        if (['verified', 'failed'].includes(r.state)) break;
        await sleepProbe(1000);
      }
      console.log('LIVE RESULT', desk.verdict());
      ensure.equal(desk.snapshot().items[0].state, 'verified');
      await waitFor(() => desk.snapshot().thumbnail);
      await waitFor(
        () => lastAudio > desk.snapshot().items[0].lastActivityAt && orchestrator.getVoiceState() === 'LISTENING',
      );
      console.log('spoken delivery', lastAudio - desk.snapshot().items[0].lastActivityAt);
      await shot(main, '07-live');
      await click(main, '.lx-primary');
      await waitFor(() => previewWindow?.isVisible());
      await shot(previewWindow, '08-live-page');
      await say('show', () => previewWindow?.isVisible());
      await say('later', () => !previewWindow?.isVisible());
      await orchestrator.stopSession();
      ensure.equal(desk.snapshot().items.length, 1);
      ensure.equal(JSON.parse(fs.readFileSync(path.join(fixture.dir, 'board-reminders.json'), 'utf8')).length, 1);
      console.log('PASS speech → manual Codex → local preview → report → one reminder');
      return;
    }
    await say('choose', () => desk.snapshot().items[0]?.leader === 'agy');
    await waitFor(() => desk.snapshot().thumbnail);
    await waitFor(() =>
      js(main, '[...document.querySelectorAll(".speaking-text")].some(s=>s.textContent.includes("技术检查通过"))'),
    );
    await shot(main, '09-reply');
    await say('show', () => previewWindow?.isVisible());
    await say('later', () => !previewWindow?.isVisible());
    ensure.equal(JSON.parse(fs.readFileSync(path.join(fixture.dir, 'board-reminders.json'), 'utf8')).length, 1);
    ensure.equal(desk.snapshot().items.length, 1);
    await orchestrator.stopSession();
    console.log('PASS spoken flow, one manual lead, one receipt and one reminder');
    return;
  }
  createBoardWindow();
  await waitFor(() => boardWindow && js(boardWindow, '!!document.querySelector(".studio-empty")'));
  await shot(boardWindow, 'empty');
  boardWindow.hide();
  const receipt = desk.request('做一个咖啡商城首页，购物袋能加商品', order);
  ensure.ok(receipt.ok);
  const id = desk.snapshot().popup.id;
  await shot(main, '01-choose');
  await click(main, '.lx-pop .lx-row:nth-last-child(2) button');
  await record(main, 3, '听听建议');
  ensure.equal(desk.snapshot().popup.state, 'draft');
  await click(main, '.lx-choices button:first-child');
  await waitFor(() => desk.snapshot().thumbnail);
  ensure.equal(desk.snapshot().popup.id, id);
  await shot(main, '02-ready');
  await record(main, 3, '看成品');
  await click(main, '.lx-primary');
  await waitFor(() => previewWindow?.isVisible());
  await record(previewWindow, 2, '购物袋');
  ensure.equal(await js(previewWindow, 'document.querySelector("#count").textContent'), '0');
  await click(previewWindow, '#add');
  ensure.equal(await js(previewWindow, 'document.querySelector("#count").textContent'), '1');
  await shot(previewWindow, '03-coffee');
  await record(previewWindow, 2, '加入购物袋后');
  previewWindow.hide();
  ensure.ok(localSpeech('看报告')?.ok);
  await waitFor(() => boardWindow && js(boardWindow, '!!document.querySelector(".lx-detail article")'));
  const board = boardWindow;
  ensure.ok(await js(board, 'document.querySelector(".lx-detail").textContent.includes(' + JSON.stringify(id) + ')'));
  await shot(board, '04-report');
  await record(board, 3, '看板报告');
  await js(board, 'document.querySelector(".lx-detail").scrollTo({top:10000,behavior:"smooth"})');
  await record(board, 3, '验收');
  await click(board, '.lx-drawer header button:last-child');
  await shot(board, '05-board');
  await record(board, 2, '报告入口');
  createBoardWindow();
  await waitFor(() => js(board, '!!document.querySelector(".studio-name")'));
  await click(board, '.studio-name');
  await waitFor(() => desk.snapshot().reportId === id);
  const later = localSpeech(speech('later', '我在忙，半小时后提醒我'));
  ensure.ok(later?.ok, JSON.stringify(later));
  ensure.equal(board.isVisible(), false);
  const saved = JSON.parse(fs.readFileSync(path.join(fixture.dir, 'board-reminders.json'), 'utf8'));
  ensure.equal(saved.length, 1);
  ensure.equal(saved[0].cardId, trelloStore.snapshot().cards.find((c) => c.runId === id).id);
  ensure.ok(Math.abs(saved[0].at - Date.now() - 1800000) < 4000);
  const show = localSpeech(speech('show', '我想看看'));
  ensure.ok(show?.ok);
  await waitFor(() => previewWindow?.isVisible());
  ensure.ok(localSpeech('看报告')?.ok);
  await waitFor(() => js(board, '!!document.querySelector(".lx-detail article")'));
  ensure.ok(localSpeech('取消提醒').ok);
  ensure.equal(JSON.parse(fs.readFileSync(path.join(fixture.dir, 'board-reminders.json'), 'utf8')).length, 0);
  console.log('PASS view, hide, remind, report ID, cancel', fixture.dir);
  if (fixture.other) {
    const { verifyArtifacts, previewBundle } = require('./board/artifact');
    const root = path.dirname(fixture.other);
    const desc = verifyArtifacts(root, [path.basename(fixture.other)])[0];
    await showArtifact(previewBundle(root, [desc]), '反重力产物独立检查', false);
    ensure.equal(await js(previewWindow, 'document.querySelector("#bag-count").textContent'), '0');
    await click(previewWindow, '[data-item-id="osmanthus-latte"]');
    ensure.equal(await js(previewWindow, 'document.querySelector("#bag-count").textContent'), '1');
    await shot(previewWindow, '06-agy');
    console.log('PASS independent inspection of agy output');
  }
  if (fixture.record) fs.writeFileSync(path.join(fixture.out, 'frames.tmp'), folder);
}
