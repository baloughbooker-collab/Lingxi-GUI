import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { buildSync } from 'esbuild';
import { createRequire } from 'node:module';
import assert from 'node:assert/strict';
const result = buildSync({
  entryPoints: ['electron/main/agent/brain-adapter.ts'],
  platform: 'node',
  bundle: true,
  write: false,
  format: 'cjs',
});
const mod = { exports: {} };
new Function('module', 'exports', 'require', result.outputFiles[0].text)(
  mod,
  mod.exports,
  createRequire(import.meta.url),
);
for (const leader of process.argv.slice(2)) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lingxi-' + leader + '-'));
  console.log('workspace', dir);
  const brain = new mod.exports.BrainAdapter({ isAvailable: async () => false, cancelTask: async () => {} });
  const start = Date.now(),
    entries = [];
  const timer = setTimeout(() => brain.cancelTask('sample'), 420000);
  try {
    const instruction = process.env.SIMPLE_DEMO
      ? '规划时不要调用工具，空白目录。仅用编辑器交付极小的单页中文商城 index.html，不超过 900 字符，微光咖啡，桂花拿铁 26 元，购物袋按钮内嵌计数逻辑。不要执行命令，交付后只需静态阅读这个文件。无需浏览器。'
      : '规划阶段无需调用工具，已知目录为空。请在空白目录做一张中文咖啡商城首页，只交付独立的 index.html 文件，所有样式和脚本内嵌，无网络依赖。页面标题为「微光咖啡」，暖米色与墨绿，手绘咖啡杯，商品卡「桂花拿铁」标价 26 元，加入购物袋按钮可更新计数。只需静态自检内容与计数逻辑，简明报告。不要安装依赖，不需要启动服务。';
    await brain.startTask(
      {
        leader,
        instruction,
        taskId: 'sample',
        projectPath: dir,
        audit: (entry) => {
          entries.push(entry);
          console.log(Math.round((Date.now() - start) / 1000), entry.stage, entry.text.slice(0, 200));
        },
      },
      (e) => {
        entries.push(e);
        console.log(e.type, (e.summary || e.error || '').slice(0, 200));
      },
    );
    if (entries.at(-1).type === 'failed') throw Error(entries.at(-1).error);
    const page = fs.readFileSync(path.join(dir, 'index.html'), 'utf8');
    assert.ok(page.includes('微光咖啡') && page.includes('桂花拿铁') && page.includes('26'));
    assert.equal(entries.at(-1).type, 'completed');
    console.log('PASS', leader, Date.now() - start);
  } finally {
    clearTimeout(timer);
    fs.writeFileSync(path.join(dir, 'checks.json'), JSON.stringify(entries, null, 2));
  }
}
