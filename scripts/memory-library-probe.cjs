// node scripts/shot-ui.mjs --delivery --memory-library after building. Synthetic data only.
const assertLibrary = require('node:assert/strict');
const demoInvoke = () => { throw Error('Unexpected task dispatch'); };
const delayLibrary = ms => new Promise(resolve => setTimeout(resolve, ms));
async function demo() {
  const root = path.join(fixture.dir, 'memory');
  const readFiles = () => ['memory-v2.json','sessions.jsonl'].map(n => fs.readFileSync(path.join(root,n),'utf8'));
  const original = readFiles();
  const project = currentProject(configStore.load());
  const now = Date.now();
  assertLibrary(project && evidence);
  evidence.add(project, 'demo', 'earlier', 'user', '确认规则，汇报，按时间顺序讲清每一步。', now-5*3600000);
  evidence.add(project, 'demo', 'price1', 'user', '确认规则，商品标价，商品价格统一显示人民币。', now-4*3600000);
  evidence.add(project, 'demo', 'old', 'user', '确认规则，折扣，会员享九折。', now-3*3600000);
  evidence.add(project, 'demo', 'off', 'user', '撤销规则，折扣。', now-2*3600000);
  assertLibrary(localSpeech('请长期记住：回复要详细')?.ok);
  assertLibrary(localSpeech('撤销上一条，改成回复简短')?.ok);
  assertLibrary.equal(evidence.currentDecision(project,'沟通风格')?.value,'回复简短');
  const spoken=localSpeech('以后汇报都先说结论。');
  assertLibrary(spoken?.ok, JSON.stringify(spoken));
  const temp=localSpeech('确认规则，汇报，这周先按时间顺序。');
  assertLibrary.equal(temp?.ok,false);
  evidence.add(project,'demo','advice','assistant','确认规则，汇报，隐藏失败。');
  const found=await recallScoped('汇报',undefined,project.path,'汇报');
  assertLibrary.equal(found.matches[0].text,'以后汇报都先说结论。');
  const revoked=await recallScoped('折扣',undefined,project.path,'折扣');
  assertLibrary.equal(revoked.matches[0].status,'revoked');
  assertLibrary.equal(evidence.decisionRows(project).length,4);
  const context=await buildDynamicVoiceContext();
  assertLibrary.match(context,/先说结论/);
  assertLibrary.match(context,/回复简短/);
  assertLibrary.doesNotMatch(context,/回复要详细/);
  assertLibrary.doesNotMatch(context,/隐藏失败|会员享九折|商品价格统一|这周先按/);
  console.log('Speech handler, selective context and recall PASS');
  createBoardWindow();
  const board = boardWindow;
  // Real input belongs to the user's current app. Drive this disposable window only via the test DOM.
  board.setIgnoreMouseEvents(true);
  const js = script => board.webContents.executeJavaScript(script);
  const text = () => js('document.body.innerText');
  const wait = async (fn, desc) => {
    for (let i = 0; i < 90; i++) {
      if (await fn()) return;
      await delayLibrary(60);
    }
    throw Error(desc + '\n' + (await text()).slice(0,740));
  };
  const query = selector => 'document.querySelector(' + JSON.stringify(selector) + ')';
  const click = selector => js(query(selector) + '.click()');
  const shot = async name => {
    await delayLibrary(320);
    const frame = await board.webContents.capturePage();
    assertLibrary(!frame.isEmpty());
    fs.writeFileSync(path.join(fixture.out, name+'.png'),frame.toPNG());
    console.log(name,frame.getSize());
  };
  const nav = title => 'nav button[title="' + title + '"]';
  await wait(() => board.isVisible() && js('!!'+query(nav('灵犀记忆'))),'memory navigation');
  await click(nav('工作简报'));
  await wait(() => js('!!document.querySelector(".rh")'), 'brief and runtime');
  assertLibrary.doesNotMatch(await text(),/记忆水位|简报与记忆|汇报时先说结论/);
  await click(nav('灵犀记忆'));
  await wait(async () => (await text()).includes('你已确认'),'decision view');
  assertLibrary.match(await text(),/已撤销/);
  assertLibrary.doesNotMatch(await text(),/按时间顺序|隐藏失败|会员享九折/);
  await click('.ml-rule .ml-expand');
  await wait(async () => (await text()).includes('按时间顺序讲清每一步'),'show earlier decision');
  assertLibrary.match(await text(),/以后汇报都先说结论/);
  await shot('decisions');
  await click('.ml-rule.ml-off .ml-expand');
  await wait(async () => (await text()).includes('会员享九折'),'revocation history');
  await shot('history');
  await js('[...document.querySelectorAll(".ml-tabs button")].find(b=>b.innerText.includes("全部记忆")).click()');
  await wait(async () => (await text()).includes('汇报时先说结论'),'memory list content');
  const main = await text();
  for (const pattern of [/固定/,/归属待确认/,/山野集市/,/门店助手/,/到店自提/,/当季手冲/,/本周精选/])
    assertLibrary.match(main,pattern);
  assertLibrary.doesNotMatch(main,/新品海报|替代方案|记忆水位|运行风险提示|project_note|tone_style|path:|last_task/);
  assertLibrary.equal(await js('getComputedStyle(document.querySelector(".ml-tabs button")).borderTopWidth'), '0px');
  await shot('library');
  const choose = async label => {
    const action = await js(`(()=>{
      const target = [...document.querySelectorAll('button,[role="tab"]')]
        .find(node=>node.innerText.trim().startsWith(${JSON.stringify(label)}));
      if(!target) return false;
      target.click();return true;
    })()`);
    assertLibrary(action, 'Missing action ' + label);
    await delayLibrary(100);
  };
  const search = async value => {
    await js(`(()=>{
      const node = document.querySelector('input[placeholder*="搜索"]');
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value').set.call(node,${JSON.stringify(value)});
      node.dispatchEvent(new Event('input',{bubbles:true}));
    })()`);
    await delayLibrary(180);
  };
  await choose('个人');
  assertLibrary.match(await text(), /汇报时先说结论/);
  assertLibrary.doesNotMatch(await text(), /当季手冲|本周精选/);
  await choose('项目');
  assertLibrary.doesNotMatch(await text(), /汇报时先说结论/);
  await search('到店自提');
  assertLibrary.match(await text(), /到店自提/);
  assertLibrary.doesNotMatch(await text(), /当季手冲|本周精选/);
  await search('不会命中的关键词');
  assertLibrary.doesNotMatch(await text(), /到店自提/);
  await search('');
  await wait(async () => (await text()).includes('当季手冲'),'search cleared');
  await shot('project');
  const filter = async name => {
    await js(`(()=>{
      const node = document.querySelector('select[aria-label="按项目筛选"]');
      node.value = ${JSON.stringify(name)};
      node.dispatchEvent(new Event('change',{bubbles:true}));
    })()`);
    await delayLibrary(120);
  };
  await filter('山野集市');
  assertLibrary.match(await text(), /本周精选/);
  assertLibrary.doesNotMatch(await text(), /到店自提|当季手冲|保留旧版订单编号/);
  await filter('归属待确认');
  assertLibrary.match(await text(), /保留旧版订单编号/);
  assertLibrary.doesNotMatch(await text(), /本周精选|到店自提/);
  await choose('会话摘要');
  assertLibrary.match(await text(),/新品海报/);
  assertLibrary.doesNotMatch(await text(),/汇报时先说结论|本周精选/);
  await shot('sessions');
  await search('最后一行');
  await wait(async () => !(await text()).includes('新品海报'),'search long summary');
  await choose('展开');
  assertLibrary.match(await text(),/最后一行 <b>原始文本<\/b>/);
  await search('');
  await choose('全部记忆');
  board.setSize(600, 620);
  await delayLibrary(400);
  const scrolling = await js('document.documentElement.scrollWidth > innerWidth + 2');
  assertLibrary.equal(scrolling, false);
  await shot('compact');
  await choose('当前约定');
  assertLibrary.equal(await js('document.documentElement.scrollWidth > innerWidth + 2'),false);
  await shot('compact-decisions');
  assertLibrary(localSpeech('最近 Codex 有活动，多用一下 Codex。')?.ok);
  await wait(async () => (await text()).includes('期限待定'),'pending on screen without panel reload');
  assertLibrary.equal(evidence.temporaryAdvice(project),undefined);
  assertLibrary.equal(await js('document.documentElement.scrollWidth > innerWidth + 2'),false);
  await shot('pending');
  board.setSize(1150,835);
  assertLibrary(localSpeech('今天回复详细一点。')?.ok);
  assertLibrary(localSpeech('活动到周五。')?.ok);
  await wait(async () => (await text()).includes('临时生效') && (await text()).includes('临时偏好结束后恢复'),'live temporary and fallback');
  assertLibrary.match(evidence.temporaryAdvice(project),/Codex/);
  const updated=await buildDynamicVoiceContext();
  assertLibrary.match(updated,/回复详细一点/);
  assertLibrary.doesNotMatch(updated,/回复简短/);
  const style=await recallScoped('回复',undefined,project.path,'现在怎么回复');
  assertLibrary.equal(style.matches[0].status,'temporary');
  await click('.ml-rule .ml-expand');
  await wait(async () => (await text()).includes('活动到周五'),'date trace');
  await shot('temporary');
  await click('.ml-rule .ml-end');
  await wait(async () => (await text()).includes('已结束'),'end temporary via IPC');
  assertLibrary.equal(evidence.temporaryAdvice(project),undefined);
  assertLibrary(localSpeech('取消临时回复偏好')?.ok);
  assertLibrary.match(await buildDynamicVoiceContext(),/回复简短/);
  await wait(async () => !(await text()).includes('临时生效') && (await text()).includes('回复简短'),'restore');
  await shot('restored');
  // Backdate only the isolated store's write. Keep the Windows and renderer clocks untouched.
  const actualClock=evidence.clock;
  try {
    evidence.clock=()=>Date.now()-58000;
    assertLibrary(localSpeech('接下来1分钟用英文回复').ok);
  } finally {evidence.clock=actualClock;}
  await wait(async () => (await text()).includes('临时生效') && (await text()).includes('用英文回复'),'short time window');
  await wait(async () => (await text()).includes('已到期') && !(await text()).includes('临时生效'),'expiry without refocus or refresh');
  assertLibrary.doesNotMatch(await buildDynamicVoiceContext(),/用英文回复/);
  console.log('T39 renderer auto-expiry without refresh PASS');
  await shot('expired');
  console.log('T39 temporary preferences PASS: pending, IPC, correction, next voice context and fallback');
  assertLibrary.deepEqual(readFiles(),original,'memory data changed');
  assertLibrary.equal(desk.snapshot().items.length,0);
  console.log('Memory library PASS: distinct nav, scope, search, long text, summaries, compact layout, no writes or tasks');
}
