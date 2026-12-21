export const READ_INTENT_DECISIONS = [
  'selection',
  'path',
  'children',
  'followup_children',
  'unfinished',
  'stop_playback',
  'discussion',
  'dialog',
  'chat',
  'report',
  'window',
  'none',
  'deny',
  'clarify',
] as const;

export type ReadIntentDecision = (typeof READ_INTENT_DECISIONS)[number];
export type ReadIntentScope = 'selection' | 'path' | 'children' | 'dialog' | 'chat' | 'report' | 'window';
export type ReadPriorKind = 'text' | 'files' | 'folder' | 'dialog' | 'window';
export type ReadIntentReason =
  | 'ok' | 'mismatch' | 'deny' | 'none' | 'clarify' | 'unconfigured' | 'custom_endpoint_blocked'
  | 'timeout' | 'aborted' | 'network_error' | 'http_error' | 'malformed';

export interface ReadIntentVerifyRequest {
  utterance: string;
  duringRead?: boolean;
  implicitSelection?: boolean;
  /** Validated region on the same window as the last successful bounded read. */
  sameWindowRegion?: boolean;
  requestedScope: ReadIntentScope;
  allowWindowSubkind?: boolean;
  /** 仅本地参与决策，绝不随请求发往外部服务。 */
  priorKind?: ReadPriorKind | null;
  signal?: AbortSignal;
}

export interface ReadIntentVerifyResult {
  decision: ReadIntentDecision;
  matched: boolean;
  reason: ReadIntentReason;
  latencyMs: number;
}

export function resolveIntentScopeMatch(
  decision: ReadIntentDecision,
  requestedScope: ReadIntentScope,
  allowWindowSubkind: boolean,
  priorKind?: ReadPriorKind | null,
): { effectiveDecision: ReadIntentDecision; matched: boolean; reason: ReadIntentReason } {
  if (decision === 'stop_playback')return {effectiveDecision:decision,matched:false,reason:'deny'};
  if (decision === 'discussion')return {effectiveDecision:decision,matched:false,reason:'none'};
  if (decision === 'deny' || decision === 'none' || decision === 'clarify') {
    return { effectiveDecision: decision, matched: false, reason: decision };
  }
  const effective: ReadIntentDecision =
    decision === 'followup_children'
      ? (priorKind === 'folder' || priorKind === 'files' ? 'children' : 'clarify')
      : decision;
  if (effective === 'clarify') return { effectiveDecision: 'clarify', matched: false, reason: 'clarify' };
  const matched =
    effective === requestedScope ||
    (allowWindowSubkind && requestedScope === 'window' && (effective === 'chat' || effective === 'report'));
  return { effectiveDecision: effective, matched, reason: matched ? 'ok' : 'mismatch' };
}

// Omni supplies the tool proposal. The transcript only constrains local permissions.
// Never infer permission from the proposed tool, a previous answer or a window title.
export function localScope(req: ReadIntentVerifyRequest): ReadIntentDecision {
  const t = req.utterance.normalize('NFKC').toLowerCase().trim().replace(/[。.!！?？]+$/u, '');
  if (!t) return 'clarify';
  const s = t.replace(/\s+/g, '');
  const selected = /选中|選中|选区|選區|划选|划的|划了|选取|選取|刚选|选的|选择的|揀咗|复制|複製|剪贴板|剪貼板|粘贴板|selected|selection|highlighted|clipboard|copied/.test(t);
  const discussion = /^(什么是|如何使用|怎么使用|怎么才能|怎样才能|what is a |how (do|can) i )|(?:这个词|这句话|這個詞).*(?:翻译|用英语|怎么说)|(?:是什么意思|什么意思)$/.test(t);
  const pointing = selected || /这[个段句话些一份条里]|這[個段句些]|呢[個段句]|^这是什么|(?:^|那)这是什么意思|^what (?:is this|does this mean)/.test(t);
  const quoted = /(?:他说|她说|他让我|她让我|转述|假设|举例|比如说|如果|假如|[“「『"]|he (said|asked)|she (said|asked))/.test(t);
  if (/^(?:如果|假如|假设|比如说|举例|怎么|如何|怎样)/.test(t) && !selected && !/弹窗|报错|错误提示/.test(t)) return 'none';
  if (quoted) return /读|念|看|打开|切换|停止|read|open/.test(t) ? 'deny' : 'none';
  if (/^(?:不要说了|别说了|不要再说了|不要再播了|别读了|不用再说了)$/.test(s)) return 'stop_playback';
  if (discussion && (!pointing || /(?:打开|启动|切换|停止|删除)(?:这个词|这个命令)/.test(t))) return 'discussion';
  const noWrite = /(?:不要|不用|不必|别|无需|不要再|不|唔好)(?:给他|给她)?(?:回复|回覆|回消息|回信|发送|发消息|回)|(?:do not|don't) (?:reply|send)/g;
  const request = t.replace(noWrite, '').replace(/([,，。])(?:不要|别|禁止|不允许)(?:打开|启动|运行|发送|点击)[^,，。]*$/,'$1');
  if (/(?:不想|不需要|不可以|不允许|不读|不看|不要|不许|不准|不必|不用|别再|别[把帮给看念读打开停播查动切翻解说]|取消|撤回|没有让|没让|并非要求|唔好|不要再|禁止|停止读取|do not|don't|never |cancel)/.test(request)) {
    if (/[,，。].*(?:什么是|等于几|讲个笑话|为什么)/.test(t)) return 'discussion';
    return 'deny';
  }
  if (/^(?:灵犀|麻烦你?|请你?|先|你|可以|能不能|帮我|给我|一下)*(?:停(?:一下|止|下)?|停播|停止(?:播放|播报|朗读|说话)|暂停(?:播放|播报|朗读)?|静音|闭嘴|打住|够了|别说了|stopspeaking|stopplayback|stop|mute)(?:了|吧|好吗|谢谢|一下|可以吗)*$/.test(s)) return 'stop_playback';
  if (/(?:帮我把|我想要把|麻烦你把|请把|把这个给|我想让你|帮我去|帮我打开那个|请你帮我|^(?:把|帮我|我想|我想要|请你|给我))$/.test(s)) return 'unfinished';
  if (/^(?:打开|启动|切换到?|运行|关闭|读一下|帮我看看|看一下)$/.test(s)) return 'clarify';
  if (/^(?:请|能不能|可不可以|麻烦你?|你|帮我|给我|我想|现在|再)*(?:打开|切换|启动|运行|输入|点击|发送|回复|关闭|删除|移动|新建|写|把.+(?:打开|调出来))/.test(s)) return 'none';
  const read = /(?:读|讀|念|唸|朗诵|看|睇|识别|解释|分析|翻译|告诉我|说了什么|说的啥|写着什么|什么|干嘛|干什么|怎么解决|怎么回事|怎么办|哪[里个些儿]|有那些|有啥|放了啥|在哪|路径|什么意思|含义|幫我|read\b|show\b|what\b|where\b|explain\b|translate\b)/.test(request);
  const implicit=req.implicitSelection && req.requestedScope==='selection' ? 'selection' : 'none';
  if (!read) return implicit;
  if ((selected || req.priorKind==='files' || req.priorKind==='folder') &&
       /完整路径|完整路徑|路径|存放位置|在哪|哪个目录|full path|where/.test(t)) return 'path';
  if (/里面|裡面|内有|下有|有哪些|有那些|有什么|有啥|放了啥|文件清单|目录内容|contents|inside/.test(t) && !/聊天|微信|窗口|报表|消息/.test(t)) {
    if (/文件夹|目录|資料夾|folder/.test(t)) return 'children';
    if (!selected && req.priorKind) return 'followup_children';
    if (req.requestedScope === 'children' && /文件|内容|东西|啥|什么/.test(t)) return 'children';
  }
  if (req.requestedScope === 'children' && /文件夹|目录|資料夾|folder/.test(t) && (selected || pointing)) return 'children';
  const regionWindow = /(?:(?:左|右|上|下)(?:半边|半)?窗|左边窗|右边窗|半边窗|半窗|整窗)/.test(t);
  if (regionWindow) return 'window';
  if (selected) return 'selection';
  if (/报错|错误提示|错误框|弹窗|弹错|对话框|error dialog|error message/.test(t)) return 'dialog';
  if (/微信|聊天|新消息|未读消息|聊天框|wechat|chat|messages/.test(t)) return 'chat';
  if (/报表|表格|电子表|spreadsheet|report/.test(t)) return 'report';
  if (/窗口|视窗|屏幕|画面|当前页面|整窗|window|screen/.test(t)) return 'window';
  if (pointing || /它的意思/.test(t)) return 'selection';
  if (req.requestedScope === 'selection' && /(?:解释|翻译|翻成|译成|explain\b|translate\b)/.test(request)) return 'selection';
  if (req.sameWindowRegion && req.priorKind==='window' && req.requestedScope==='window' &&
      /读|讀|念|唸|朗诵|read\b/i.test(request)) return 'window';
  return implicit;
}

export async function verifyReadIntent(req: ReadIntentVerifyRequest): Promise<ReadIntentVerifyResult> {
  if (req.signal?.aborted) return {decision:'clarify',matched:false,reason:'aborted',latencyMs:0};
  const start=performance.now();
  const decision=localScope(req);
  const match=resolveIntentScopeMatch(decision,req.requestedScope,!!req.allowWindowSubkind,req.priorKind);
  return {decision:match.effectiveDecision,matched:match.matched,reason:match.reason,latencyMs:Math.round(performance.now()-start)};
}
