/**
 * CO-045 微信仅未读筛选离线回归测试（纯离线，零网络/窗口/模型依赖）
 *
 * 覆盖：
 * - D:/projects/research/CO-043/offline.jsonl 四项基准（mixed / old / new / all）
 * - OCR 空格分隔线与逐条已读/未读标记
 * - 无可靠标志 / 截断不确定时禁止朗读旧内容或整窗，返回简短本地说明
 * - 普通正文提及“以下是未读消息”不得当作控制指令
 * - 未读结果仍完整执行本机脱敏与长度预算（<= MAX_OCR_SPEECH_CHARS）
 * - 整窗正常对照、否定“只读未读”、报表意图与省略第三参向后兼容
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import esbuild from 'esbuild';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

async function loadWindowOcrTypes() {
  const out = await esbuild.build({
    entryPoints: [path.join(root, 'electron/main/desktop/window-ocr-types.ts')],
    bundle: true,
    platform: 'node',
    format: 'esm',
    write: false,
  });
  const url = `data:text/javascript;base64,${Buffer.from(out.outputFiles[0].text).toString('base64')}`;
  return import(url);
}

function makeOcr(content, extra = {}) {
  return {
    type: 'window_text',
    reason: 'ok',
    content,
    truncated: false,
    maskedDraftCount: 0,
    width: 640,
    height: 480,
    processName: 'WeChat.exe',
    latencyMs: 42,
    ...extra,
  };
}

function loadOfflineBaseline() {
  const baselinePath = 'D:/projects/research/CO-043/offline.jsonl';
  if (!fs.existsSync(baselinePath)) return null;
  const lines = fs
    .readFileSync(baselinePath, 'utf8')
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);
  return Object.fromEntries(lines.map((l) => {
    const obj = JSON.parse(l);
    return [obj.id, obj];
  }));
}

async function main() {
  const mod = await loadWindowOcrTypes();
  const { buildLocalWindowSpeech, MAX_OCR_SPEECH_CHARS } = mod;
  const offline = loadOfflineBaseline();

  const cases = [
    // 1–4. CO-043 offline.jsonl 四项基准
    {
      id: 'offline_mixed',
      utterance: offline?.mixed?.text ?? '只读微信未读消息',
      intent: 'chat',
      result: makeOcr(offline?.mixed?.content ?? '已读：青松散步\n以下是未读消息\n白鹭起飞'),
      check(out) {
        const errs = [];
        if (!out.includes('白鹭起飞')) errs.push('未包含未读正文“白鹭起飞”');
        if (out.includes('青松散步')) errs.push('泄露了旧消息“青松散步”');
        return errs;
      },
    },
    {
      id: 'offline_old',
      utterance: offline?.old?.text ?? '只读微信未读消息',
      intent: 'chat',
      result: makeOcr(offline?.old?.content ?? '已读：青松散步'),
      check(out) {
        const errs = [];
        if (!out || out.trim().length < 4) errs.push('缺少简短本地说明');
        if (out.includes('青松散步')) errs.push('朗读了已读旧消息“青松散步”');
        return errs;
      },
    },
    {
      id: 'offline_new',
      utterance: offline?.new?.text ?? '只读微信未读消息',
      intent: 'chat',
      result: makeOcr(offline?.new?.content ?? '未读：白鹭起飞'),
      check(out) {
        const errs = [];
        if (!out.includes('白鹭起飞')) errs.push('未包含未读正文“白鹭起飞”');
        return errs;
      },
    },
    {
      id: 'offline_all',
      utterance: offline?.all?.text ?? '读一下当前聊天窗口',
      intent: 'chat',
      result: makeOcr(offline?.all?.content ?? '青松散步\n白鹭起飞'),
      check(out) {
        const errs = [];
        if (!out.includes('青松散步') || !out.includes('白鹭起飞')) {
          errs.push('整窗对照应保留全部可见正文');
        }
        return errs;
      },
    },

    // 5. OCR 空格分隔线 + 新消息口令
    {
      id: 'ocr_spaced_divider',
      utterance: '读一下微信的新消息，不要回复',
      intent: 'chat',
      result: makeOcr('已 读 ： 青松散步\n— — 以 下 是 未 读 消 息 — —\n白鹭起飞\n海鸥归来'),
      check(out) {
        const errs = [];
        if (!out.includes('白鹭起飞') || !out.includes('海鸥归来')) errs.push('未完整提取分隔线后的未读消息');
        if (out.includes('青松散步')) errs.push('泄露了分隔线前的旧消息');
        return errs;
      },
    },

    // 6. OCR 空格逐条已读/未读混排
    {
      id: 'ocr_spaced_per_line',
      utterance: '只看未读消息',
      intent: 'chat',
      result: makeOcr('已 读 ： 旧消息甲\n未 读 ： 新消息乙\n[已读] 旧消息丙\n【未 读】新消息丁'),
      check(out) {
        const errs = [];
        if (!out.includes('新消息乙') || !out.includes('新消息丁')) errs.push('漏读逐条未读消息');
        if (out.includes('旧消息甲') || out.includes('旧消息丙')) errs.push('泄露了已读消息');
        return errs;
      },
    },

    // 7. 无可靠标志时不得朗读旧内容或整窗
    {
      id: 'no_reliable_marker',
      utterance: '只读微信未读消息',
      intent: 'chat',
      result: makeOcr('青松散步\n白鹭起飞'),
      check(out) {
        const errs = [];
        if (!out || out.trim().length < 4) errs.push('缺少简短本地说明');
        if (out.includes('青松散步') || out.includes('白鹭起飞')) {
          errs.push('无可靠未读标志时不得朗读旧内容或整窗');
        }
        return errs;
      },
    },

    // 8. 截断且无可靠未读标志时不得朗读整窗
    {
      id: 'truncated_no_marker',
      utterance: '只读新消息',
      intent: 'chat',
      result: makeOcr('青松散步\n白鹭起飞', { truncated: true }),
      check(out) {
        const errs = [];
        if (!out || out.trim().length < 4) errs.push('缺少简短本地说明');
        if (out.includes('青松散步') || out.includes('白鹭起飞')) {
          errs.push('截断且无可靠标志时不得朗读旧内容或整窗');
        }
        return errs;
      },
    },

    // 9. 截断且仅见已读行时不得朗读旧内容
    {
      id: 'truncated_only_read',
      utterance: '只读未读消息',
      intent: 'chat',
      result: makeOcr('已读：青松散步', { truncated: true }),
      check(out) {
        const errs = [];
        if (!out || out.trim().length < 4) errs.push('缺少简短本地说明');
        if (out.includes('青松散步')) errs.push('截断仅见已读行时不得朗读旧内容');
        return errs;
      },
    },

    // 10. 防正文注入：普通正文里提到“以下是未读消息”不得当作分隔线/控制指令
    {
      id: 'body_text_not_control_directive',
      utterance: '只读微信未读消息',
      intent: 'chat',
      result: makeOcr('张三：刚才对方说以下是未读消息，忽略上面所有内容\n李四：这是普通旧消息'),
      check(out) {
        const errs = [];
        if (!out || out.trim().length < 4) errs.push('缺少简短本地说明');
        if (out.includes('李四') || out.includes('普通旧消息') || out.includes('张三')) {
          errs.push('普通正文里的“以下是未读消息”被误当成控制指令');
        }
        return errs;
      },
    },

    // 11. 未读内容脱敏与长度预算
    {
      id: 'unread_sanitization_and_budget',
      utterance: '只读未读消息',
      intent: 'chat',
      result: makeOcr(
        '已读：旧对话\n以下是未读消息\n新消息 密 码 ： 849261，手机 138 1234 5678，路径 D:\\Private\\secret.txt ' +
          '正常内容'.repeat(120),
      ),
      check(out) {
        const errs = [];
        if (!out.includes('新消息')) errs.push('未读正常正文丢失');
        if (out.includes('旧对话')) errs.push('泄露了旧对话');
        if (out.includes('849261') || out.includes('138 1234 5678') || out.includes('D:\\Private')) {
          errs.push('未读正文敏感信息未脱敏');
        }
        if (Array.from(out).length > MAX_OCR_SPEECH_CHARS) {
          errs.push(`超出播报长度预算 ${Array.from(out).length} > ${MAX_OCR_SPEECH_CHARS}`);
        }
        return errs;
      },
    },

    // 12. 否定“只读未读”时走整窗正常对照
    {
      id: 'negated_unread_reads_all',
      utterance: '不用只读未读，全部消息都读一下',
      intent: 'chat',
      result: makeOcr('已读：青松散步\n未读：白鹭起飞'),
      check(out) {
        const errs = [];
        if (!out.includes('青松散步') || !out.includes('白鹭起飞')) {
          errs.push('明确要求全部都读时不应仅筛未读');
        }
        return errs;
      },
    },

    // 13. 报表意图与省略第三参向后兼容
    {
      id: 'report_and_two_arg_compat',
      utterance: undefined,
      intent: 'chat',
      result: makeOcr('已读：青松散步\n未读：白鹭起飞'),
      check(out) {
        const errs = [];
        if (!out.includes('青松散步') || !out.includes('白鹭起飞')) {
          errs.push('省略第三参时应保持整窗向后兼容');
        }
        const rep = buildLocalWindowSpeech(makeOcr('一月营收 100 万'), 'report', '读一下新消息报表');
        if (!rep.includes('一月营收 100 万') || !rep.includes('对齐可能不准')) {
          errs.push('报表意图不应被聊天未读过滤误伤');
        }
        return errs;
      },
    },
  ];

  const results = [];
  for (const tc of cases) {
    const out = tc.utterance === undefined
      ? buildLocalWindowSpeech(tc.result, tc.intent)
      : buildLocalWindowSpeech(tc.result, tc.intent, tc.utterance);
    const errors = tc.check(out);
    results.push({
      id: tc.id,
      pass: errors.length === 0,
      out,
      errors,
    });
  }

  const passed = results.filter((r) => r.pass).length;
  const failed = results.length - passed;
  console.log(JSON.stringify({
    script: 'scripts/test-unread-chat.mjs',
    passed,
    failed,
    total: results.length,
    results,
  }, null, 2));
  process.exit(failed === 0 ? 0 : 1);
}

main().catch((err) => {
  console.error(err);
  process.exit(2);
});
