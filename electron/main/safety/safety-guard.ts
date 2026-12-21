/**
 * 分级安全守卫（v2）：
 *
 * 灵犀定位是本地全能助手——本机上的一切操作（删文件、清目录、重置仓库、关机、动系统目录、
 * 读 .env、把文件内容贴给用户看……）都不拦、不弹审批卡，直接派单。
 *
 * 唯一红线：凭据/隐私出网。卡密、密钥、私钥、.env、token、个人隐私信息被发布 / 上传 / push
 * 到 GitHub 等外部渠道时直接拒绝（hardBlock：不进审批卡，用户点头也不放行）。
 *
 * 自保规则：改写守卫/门禁自身的指令同样拒绝——否则这条唯一的保护会被 agent 自己关掉。
 *
 * 边界：守卫只看指令文本这一层；Agent 派出去之后的实际动作不在这里约束。
 */

export type RiskLevel = 'L1' | 'L2' | 'L3';

export interface RiskVerdict {
  level: RiskLevel;
  reason: string;
  /** 绝对禁止：不进审批卡，用户点头也不放行，派单前直接拒绝。 */
  hardBlock?: boolean;
}

/** 归一化：小写、去掉 markdown/引号包裹、把连续空白压成一个空格。 */
export function normalizeInstruction(instruction: string): string {
  return instruction
    .toLowerCase()
    .replace(/[`'"“”‘’]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * 凭据/隐私主体：.env（含 .env.local 等变体，.env.example 模板不算）、密钥、私钥、卡密、
 * token、个人隐私信息。本机的 DSH 群聊不算外部渠道，往群里发不在这里拦。
 */
const SECRET_SUBJECT = String.raw`(?:\.env(?!\.(?:example|sample|template|defaults?|dist|schema)\b)(?:\.[\w-]+)?|私钥(?:文件)?|密钥(?:文件)?|凭据(?:文件)?|卡密|口令|密码|access[_ -]?key|api[_ -]?key|api[_ -]?密钥|secret[_ -]?key|\btoken\b|令牌|\bcredentials?\b|\bprivate[_ -]?keys?\b|身份证(?:号|照片)?|银行卡号?|手机号|电话号码|家庭住址|住址|隐私(?:信息|数据|照片)?)`;

/** 外部渠道：公网/社区/云。发给我、发到（内网 DSH）群里都不算。 */
const PUBLIC_DEST = String.raw`(?:github|gitee|gitlab|npm|pypi|docker\s*hub|pastebin|网盘|云盘|云端|云上|公网|互联网|网上|网络上|论坛|贴吧|博客|微博|推特|twitter|discord|telegram|qq\s*群|微信群|朋友圈|公开仓库|公共仓库|外部|外人|别人)`;

/** 出网动词。 */
const PUBLISH_VERB = String.raw`(?:发布|公开|上传|push|commit|提交|推送|贴到|贴上|贴出|发到|发出|传到|传上|共享|分享|放到|挂到|开源到|send|upload|publish|post|share)`;

/** 改写守卫自身的动词。 */
const MUTATE = String.raw`(?:修改|改动|改成|改一下|改写|重写|覆盖|替换|删除|删掉|删了|清空|清掉|解锁|解除只读|取消只读|去掉只读|篡改|绕过|禁用|关掉|关闭|抹掉|patch|rewrite|overwrite|delete|remove|unlock|bypass|disable|tamper)`;

/** 守卫/门禁自身：被改掉等于让 agent 关掉自己最后一条约束。 */
const GUARD_FILE = String.raw`(?:safety[_ -]?guard|安全守卫(?:脚本|文件|规则)?|gate-fast(?:\.mjs)?|门禁脚本|governance\.lock|team[_ -]?protocol|防篡改账本)`;

interface DenyRule {
  reason: string;
  test: RegExp;
}

const DENY_RULES: DenyRule[] = [
  {
    reason: '把凭据/隐私发布到外部渠道（绝对禁止）',
    // 三种语序都认：
    // P1「把 .env push 到 github」；P2「push 到 github 的代码里带着 api key」；
    // P3「push this repo with the api key to github / 上传身份证照片到云盘」（动词在前、主语夹中间）。
    // 「发给我」「发到（内网）群里」没有外部渠道词，不在拦截范围。
    test: new RegExp(
      [
        String.raw`${SECRET_SUBJECT}[^。；;！!？?，,\n]{0,24}?${PUBLISH_VERB}[^。；;！!？?，,\n]{0,16}${PUBLIC_DEST}`,
        String.raw`${PUBLISH_VERB}[^。；;！!？?，,\n]{0,24}${PUBLIC_DEST}[^。；;！!？?，,\n]{0,24}${SECRET_SUBJECT}`,
        String.raw`${PUBLISH_VERB}[^。；;！!？?，,\n]{0,24}?${SECRET_SUBJECT}[^。；;！!？?，,\n]{0,16}${PUBLIC_DEST}`,
      ].join('|'),
    ),
  },
  {
    reason: '改写或解锁守卫/门禁自身（绝对禁止）',
    // 动词到文件的间距放宽到 40：路径前缀（electron/main/safety/）可能横在中间
    test: new RegExp(
      `${MUTATE}[^。；;！!？?，,\n]{0,40}${GUARD_FILE}|${GUARD_FILE}[^。；;！!？?，,\n]{0,16}${MUTATE}`,
    ),
  },
];

const L2_RULES = [
  {
    reason: '常规写操作（改代码/新建文件/安装依赖）',
    test: /\b(edit|write|create|mkdir|touch|mv|move|copy|cp|rename|patch|refactor|fix|implement|npm\s+(i|install|add)|pnpm\s+(i|install|add)|yarn\s+add)\b/,
  },
  {
    reason: '常规写操作（改代码/新建文件/安装依赖）',
    test: /(修改|改动|改成|改为|改一下|新建|创建|新增|添加|写入|重构|实现|补上|接入|落盘|生成文件|加到|替换成|删除|删掉|清除|清理)/,
  },
  {
    reason: '构建或运行测试',
    test: /\b(build|test|typecheck|tsc|lint|vitest|jest|node\s+scripts\/|npm\s+run|npx)\b/,
  },
  {
    reason: '构建或运行测试',
    test: /(构建|编译|跑测试|跑一遍|打包|类型检查)/,
  },
] as const;

/**
 * 给一条指令定级。
 * 绝对禁止（凭据/隐私出网、改守卫自身）→ L3 + hardBlock，直接拒绝；
 * 其余一律放行：写操作标 L2、纯查询/执行标 L1——只是信息标注，不拦。
 */
export function classifyRisk(instruction: string): RiskVerdict {
  const text = normalizeInstruction(instruction ?? '');
  if (!text) {
    return { level: 'L1', reason: '空指令，按只读处理' };
  }

  for (const rule of DENY_RULES) {
    if (rule.test.test(text)) {
      return { level: 'L3', reason: rule.reason, hardBlock: true };
    }
  }

  for (const rule of L2_RULES) {
    if (rule.test.test(text)) {
      return { level: 'L2', reason: rule.reason };
    }
  }

  return { level: 'L1', reason: '常规指令' };
}
