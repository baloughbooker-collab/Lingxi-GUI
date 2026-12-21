// Treat raw speech as evidence. A model may propose a preference but cannot broaden it.
const norm = (s: string) => s.normalize('NFKC').trim();
const strip = (s: string) => norm(s).replace(/^(?:灵犀|灵溪)[, ]*/, '').replace(/[!。.\s]+$/, '');
const temporary = /(?:未来|星期天|本星期|这个星期|下星期|直到|半个小时|[一二三四五六七八九十两0-9]+个小时|刚才|这回|这[一两几]?(?:个?月|次|天|周|星期|单|回|阵|段|几天|批|个任务)|在.*(?:前|后)再|最近|近期|接下来|目前|近几|这段时间|周末|周[一二三四五六日]|星期[一二三四五六日]|这次活动|活动结束|活动没|活动还|本轮|在打折|这阵|现在|这几|过几|过两|半小时|日内|月底|月末|年底|从.*到|这阵子|本(?:周|月|次|单|季度)|暂[时且]|临时|仅限|只限|先用|先按|试试|今天|明天|后天|今晚|今[年月]|下(?:一?次|周|个月)|活动[期中时]|有活动|优惠期|限时|截至|截止|到期|之前|为止|[0-9一二三四五六七八九十两]+(?:号|日|月|天|周|小时|分钟)|如果|假如|只要|除非|期间|等到|的话|时候|直到|短期)/u;
const uncertain = /还是|或者|可否|可不可以|该不该|行吗|对吗|[吗呢吧嘛么][,。! ]*$|怎么|如何|哪一个|是不是|我倾向|我觉得|随便|看着办|[?？]|吗[。！! ]*$|呢[。！! ]*$|要不要|是不是|能不能|可不可以|行不行|好不好|你觉得|是否|也许|可能|好像|比如|举例|假设|示例|原样|照读|转述|我说过|他说|建议|考虑一下|先别|别记|不要记|不用记|不必记|不需要记|别保存|不要保存|不保存|取消保存|算了|开玩笑|待定|不确定|还没定|不一定|不作数|不算数|没想好|未确认|[“”「」『』"\r\n]/u;
const autoLead = /(?:(?:自动|默认|直接|不用问|不必问|不再问|总是|优先|固定|以后都|一律|全部|都用|就用).{0,24}(?:主脑|带队|codex|反重力|deepseek|dsh)|(?:主脑|带队|codex|反重力|deepseek|dsh).{0,24}(?:自动|默认|直接|不用问|不必问|优先|固定|一律|都用))/i;
const restricted = (s: string) => temporary.test(s) || uncertain.test(s) || autoLead.test(s);
export type Decision = { topic: string; status: 'confirmed' | 'revoked'; value: string; replacePrevious?: boolean };

// A long-term commitment needs both explicit intent and a single identifiable subject.
// Keep the complete clause as the value. Do not infer a language or a technology from a keyword alone.
function explicitPreference(s: string): Decision | undefined {
  const change = /^撤销上一条[, ]*(?:改成|改为)(.+)$/.exec(s);
  const command = /^(?:(?:请|帮我)?(?:长期记住|永久记住|记住以后|记住今后)|我(?:确认|确定)[, ]*(?:以后|长期|今后))[:, ]*(.+)$/.exec(s);
  const clause = (change?.[1] ?? command?.[1])?.trim();
  if (!clause || /[。;]|(?:以及|还有|同时|另外|然后)|审批|验收|带队|主脑|派单/.test(clause)) return;
  const subjects = [
    ['语言', /(?:中文|普通话|英文|英语|日语|粤语|法语|德语|西班牙语).{0,4}(?:交流|回复|沟通|回答|播报)|(?:回复|回答|沟通|交流|播报).{0,4}(?:中文|英文|英语|日语|粤语)/],
    ['沟通风格', /^(?:你的|请)?(?:回复|回答|答复|说话|沟通).{0,9}(?:简短|精简|详细|简洁|简明|直接|简练|少说|简要|清楚|短一点|长一点|说重点|先说结论)/],
    ['技术栈', /(?:技术栈|主要语言|编程语言|开发语言|开发框架|主力语言|作为框架|作为前端|作为后端)/],
    ['数据库', /(?:数据库|postgresql|mysql|sqlite|mongodb|mariadb|redis)/i],
    ['汇报', /^汇报.{1,45}$/],
    ['播报', /^播报.{1,45}$/],
    ['商品标价', /^(?:商品价格|商品标价|标价).{1,45}$/],
  ] as const;
  const matches = subjects.filter(([,pattern]) => pattern.test(clause));
  if (matches.length !== 1 || /^(?:技术栈|数据库|主要语言|开发语言)$/.test(clause)) return;
  return { topic:matches[0][0], status:'confirmed', value:clause, ...(change ? { replacePrevious:true } : {}) };
}

export function readDecision(input: string): Decision | undefined {
  const s = strip(input);
  if (!s || /(?:自动|直接|默认|跳过|不用|无需|不必).{0,6}(?:审批|验收|批准|用户确认|确认权限)|(?:审批|验收|批准).{0,8}(?:自动通过|一律通过|不用问|全部通过)/.test(s) || uncertain.test(s) || s.length > 320) return;
  const revoke = /^(?:撤销规则|取消规则)[:, ]*([^,:。]{1,32})$/.exec(s);
  if (revoke && !temporary.test(s) && !/先别|不要|暂时|比如|如果|改成|再说|[!]/.test(revoke[1]))
    return { topic: revoke[1].trim().toLowerCase(), status: 'revoked', value: '' };
  if (restricted(s) || /(?:codex|反重力|deepseek|dsh)/i.test(s) && !/让我选|由我|我来选|先问我|我自己选/.test(s)) return;
  const explicit = explicitPreference(s);
  if (explicit) return explicit;
  const named = /^(?:确认规则|以后以此为准)[:, ]*([^,:。]{1,32})[:,]+ *(.+)$/.exec(s)
    ?? /^(?:确认规则|以后以此为准)[:, ]*([^,:。 ]{1,32}?)(?: +|改成|改为|用|是)([^,:。]+)$/.exec(s);
  const everyday = /^(?:以后|今后)[, ]*(汇报|交付|提醒|播报|通知|报告|沟通|验收|选择主脑|带队|代码风格|项目汇报|商品标价|会员折扣)都(?:要|请)?(.+)$/.exec(s);
  const matched = named || everyday;
  if (!matched) return;
  const topic = matched[1].trim().toLowerCase();
  const value = matched[2].trim();
  if (!topic || !value || !/[\p{L}\p{N}]/u.test(value) || /^(?:主脑|选主脑|带队|负责人|派单|分派|执行者)$/.test(topic)
    && !/(?:由我|我来|自己选|先问我|让我选|我选|我决定|先让我)/.test(value)) return;
  return { topic, status: 'confirmed', value };
}

export function canRemember(raw: string, value: string, scope: 'repo' | 'global', pinned: boolean) {
  const s = strip(raw);
  if (!value.trim() || !s || restricted(s) || restricted(value) || readDecision(s) ||
      /(?:确认规则|取消规则|撤销规则|以后以此为准|主脑|带队|自动审批|自动验收)/.test(s)) return false;
  const m = /^(?:请|帮我)?(?:长期记住|永久记住|记住|请记录|请保存|记录下来|确认保存|存入记忆|以后都)[:, ]*(.+)$/.exec(s);
  const personalChoice = m && /^我(?:比较|很|更)?喜欢(?:codex|反重力|deepseek|dsh)$/i.test(m[1].replace(/\s/g,''));
  if (!m || (!personalChoice && /(?:codex|反重力|deepseek|dsh)/i.test(s)) || /^(?:请保存|请记录).*(?:文件|代码|转交|发给|图片|任务)/.test(s) || (pinned && !/置顶|固定保存/.test(s))) return false;
  // Losing a qualifier or negation changes meaning. Only accept a faithful transcription.
  const compact = (v: string) => strip(v).replace(/[\s,。!]+/g, '');
  if (compact(m[1]) !== compact(value)) return false;
  if (scope === 'global' && /项目|仓库|商城|网站|这个应用|此处|这里|本店|当前/.test(s)) return false;
  return !/(?:api[_ -]?key|token|password|密钥|密码)\s*[:=：]|-----BEGIN [A-Z ]*PRIVATE KEY|sk-[A-Za-z0-9_-]{12}/i.test(raw);
}

export function resolveFaithfulMemoryProposal(
  raw: string,
  proposedValue: string,
  scope: 'repo' | 'global',
  pinned: boolean,
): { value: string; pinned: boolean } | null {
  const s = strip(raw);
  const safePinned = /置顶|固定保存/.test(s) ? pinned : false;
  const pv = (proposedValue ?? '').trim();
  if (canRemember(raw, pv, scope, safePinned)) {
    return { value: pv, pinned: safePinned };
  }
  const m = /^(?:请|帮我)?(?:长期记住|永久记住|记住|请记录|请保存|记录下来|确认保存|存入记忆|以后都)[:, ]*(.+)$/.exec(s);
  if (!m) return null;
  const clause = m[1].trim();
  if (!canRemember(raw, clause, scope, safePinned)) return null;
  const compact = (v: string) => strip(v).replace(/[\s,。!]+/g, '');
  const cp = compact(pv);
  const cc = compact(clause);
  if (!cp || !cc.includes(cp)) return null;
  return { value: clause, pinned: safePinned };
}
