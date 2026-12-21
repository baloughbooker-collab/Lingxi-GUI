import fs from 'node:fs';
import path from 'node:path';
import { DESKTOP_TOOLS, type DesktopBridge } from './bridge';
import { buildLocalFolderChildrenSpeech } from './folder-reader';
import { localScope } from './read-intent-verifier';
import { formatSelectionContext } from './selection-types';
import type { ScreenArea } from './window-ocr-types';

export const DEFAULT_TEXT_TEST_ENDPOINT = 'http://127.0.0.1:3425/v1/chat/completions';
export const DEFAULT_TEXT_TEST_MODEL = 'auto/glm-5.3-flash';
export interface TextTestConfig { endpoint?: string; model?: string; apiKey?: string; }
export interface TextTestResult { ok: boolean; reply: string; route: string; source?: string; }

function safeEndpointOrigin(endpoint?: string): string {
  const raw = (endpoint || '').trim() || DEFAULT_TEXT_TEST_ENDPOINT;
  try {
    const u = new URL(raw);
    const port = u.port ? `:${u.port}` : '';
    return `${u.hostname}${port}`;
  } catch {
    return '127.0.0.1:3425';
  }
}

export function formatTextTestError(err: unknown, endpoint?: string): string {
  const origin = safeEndpointOrigin(endpoint);
  const e = err as { name?: string; message?: string; code?: string; cause?: { code?: string; name?: string; message?: string } } | null;
  const name = String(e?.name || '');
  const code = String(e?.cause?.code || e?.code || '').toUpperCase();
  const rawMsg = String(e?.message || err || '').trim();
  const causeMsg = String(e?.cause?.message || '').trim();

  if (code === 'ECONNREFUSED' || /ECONNREFUSED/i.test(causeMsg) || /ECONNREFUSED/i.test(rawMsg)) {
    return `连不上本地文本接口 ${origin}（端口未监听）。请先启动对应的本地模型网关服务，或检查设置里的文本测试地址。`;
  }
  if (name === 'TimeoutError' || name === 'AbortError' || code === 'ETIMEDOUT' || /timeout|aborted|ETIMEDOUT/i.test(rawMsg) || /ETIMEDOUT/i.test(causeMsg)) {
    return `请求文本接口 ${origin} 超时，请检查本地网关或上游模型状态。`;
  }
  if (code === 'ENOTFOUND' || code === 'EAI_AGAIN' || /ENOTFOUND/i.test(causeMsg)) {
    return `网络请求失败：无法解析 ${origin}（错误码 ${code || 'ENOTFOUND'}），请检查文本测试地址或网络连接。`;
  }
  if (/^fetch failed$/i.test(rawMsg) || code) {
    const suffix = code ? `，错误码 ${code}` : '';
    return `网络请求失败（${origin}${suffix}），请检查本地网关服务或网络连接。`;
  }
  return rawMsg || `网络请求失败（${origin}）。`;
}

type ToolCall = { id: string; type: 'function'; function: { name: string; arguments: string } };
type Msg = { role: 'system' | 'user' | 'assistant' | 'tool'; content: string; tool_call_id?: string; tool_calls?: ToolCall[] };
const TOOLS = DESKTOP_TOOLS.map(t => ({ type: 'function' as const, function: { name: t.name, description: t.description, parameters: t.parameters } }));
export type ExtraToolDef = { name: string; description: string; parameters: Record<string, unknown> };
export type ExtraToolHandler = (name: string, args: Record<string, unknown>, rawText: string) => Promise<{ ok: boolean; content: string; reply?: string } | null>;
const SYS = '你是桌面助手灵犀。读取选区/剪贴板、文档、文件夹或窗口用 see；打开/关闭软件、浏览器搜索、打开网址、原地替换高亮选中文字（act.action=replace）、在光标处插入/追加文字（act.action=insert，哪怕“追加给出方案”也按字面文字插入，不要先调 see）或撤销修改（act.action=undo）用 act；开发任务派单/查进度/取消/审批/项目切换/记忆检索按对应工具调用；记录/记住/记下偏好或备注用 update_memory（绝不要用 act.action=insert 往窗口粘贴）；仅闲聊时直接简洁中文回答。绝不编造未读到的内容，也绝不在未调用工具时口头答应已执行。';

const RE_MEMORY_INTENT = /(?:记录下|记住|记下|保存|存入记忆)/;
const RE_MEMORY_PREFIX = /^(?:灵犀[，,\s]*)?(?:请|帮我|给我|这里|先)?(?:记录下|记住|记下|保存|存入记忆)/;
const RE_DESKTOP_EDIT_VERB = /(?:插入|追加|粘贴|输入|写到|写进|打到|打进)/;
const RE_TRANSLATE_TURN = /翻译|译成|译为|translate/i;
const RE_OPEN_DOC = /(?:打开|点开).*(?:文件|文档)/;
const RE_HAS_ALNUM = /[\p{L}\p{N}]/u;
const RE_NEG_PREFIX = /^(?:灵犀[，,\s]*)?(?:别|不要|不用|先别|取消|停止|不许|禁止)/;
const RE_INSERT_QUESTION_META = /(?:是什么意思|什么意思|怎么|为什么|吗|呢)[?？。！!]*$/;
const RE_INSERT_FALLBACK = /^(?:灵犀[，,\s]*)?(?:请|帮我|给我)?(?:在光标处|在末尾|在后面)?(?:追加|插入)(?:文字|内容|一句|一段)?(?:[：:，,\s“"‘']+)([^”"’'\r\n]{1,500})[”"’'。]*$/u;
const RE_INSERT_FALLBACK_COMPACT = /^(?:灵犀[，,\s]*)?(?:请|帮我|给我)?(?:在光标处|在末尾|在后面)?(?:追加|插入)(?:文字|内容|一句|一段)?([^：:，,\s“"’'”"’'\r\n][^”"’'\r\n]{0,499})[”"’'。]*$/u;
const RE_REPLACE_LAST_TR = /^(?:灵犀[，,\s]*)?(?:请|帮我|给我)?(?:把)?(?:这段话|这句话|这段文字|选定文字|选中文字|选中内容|原文)?(?:替换成?|改成?|换成?)(?:刚才的|上面的|上述)?翻译(?:结果|文字|内容)?[。！!]*$/;
const RE_REPLACE_SHORT = /^(?:灵犀[，,\s]*)?(?:请|帮我|给我)?(?:替换|替换掉|改过来)[。！!]*$/;
const RE_FENCE_MULTI = /```[a-zA-Z0-9_-]*\s*\r?\n([\s\S]*?)```/;
const RE_FENCE_SINGLE = /^```([^`\r\n]+)```$/;
const RE_LABELED_TR = /(?:^|\n)\s*(?:[-*•]\s*)?\*{0,2}(?:英文|英语|中文|译文|翻译结果|翻译|English|Translation)\*{0,2}\s*[：:]\s*([^\n]+)/i;
const RE_BULLET_LEAD = /^[-*•]\s*/;
const RE_BOLD_WRAP = /^\*{1,2}([^*]+)\*{1,2}$/;
const RE_ALT_ZH = /（(?:也可|也可以|或|亦可|或者)[^）]*）/g;
const RE_ALT_EN = /\((?:also|or)\b[^)]*\)/gi;
const RE_EDGE_QUOTES = /^["“「『']+|[”"」』']+$/g;

export function shouldBlockMisroutedMemoryInsert(rawText: string, action: unknown): boolean {
  if (String(action ?? '') !== 'insert') return false;
  const s = (rawText || '').trim();
  if (!s) return false;
  const colonIdx = s.search(/[：:]/);
  if (colonIdx > 0) {
    const head = s.slice(0, colonIdx);
    if (RE_MEMORY_PREFIX.test(head) && !RE_DESKTOP_EDIT_VERB.test(head)) return true;
  }
  return RE_MEMORY_INTENT.test(s) && !RE_DESKTOP_EDIT_VERB.test(s);
}

let lastTranslation = '';

export function resolveExplicitInsertFallback(rawText: string): { action: 'insert'; text: string } | null {
  const s = (rawText || '').trim();
  if (!s || RE_INSERT_QUESTION_META.test(s)) return null;
  if (RE_NEG_PREFIX.test(s)) return null;
  const m = RE_INSERT_FALLBACK.exec(s) ?? RE_INSERT_FALLBACK_COMPACT.exec(s);
  const text = m?.[1]?.trim() || '';
  return text && RE_HAS_ALNUM.test(text) ? { action: 'insert', text } : null;
}

function cleanTranslationLine(line: string): string {
  return line
    .trim()
    .replace(RE_BULLET_LEAD, '')
    .replace(RE_BOLD_WRAP, '$1')
    .replace(RE_ALT_ZH, '')
    .replace(RE_ALT_EN, '')
    .trim()
    .replace(RE_EDGE_QUOTES, '')
    .trim();
}

const TRANSLATION_INTRO_LINE = /^(?:[-*•]\s*)?(?:这段|这句|以下|上述|选中|原文|所选|内容|文字|中文|英文|英语|译文|翻译|Translation|English|Chinese|Result|Output|Here(?:'s| is)\b).*[：:]\s*$/i;
const TRANSLATION_META_LINE = /^(?:[（(][^）)]*(?:如有需要|如果需要|调整语气|仅供参考|仅供参阅|备选|也可|也可以|供参考)[^）)]*[）)]|(?:注|备注|说明|提示|Note)[：:]|需要我.{0,20}吗|如果你需要|如果想要|希望.*有帮助)/i;

export function extractTranslationText(reply: string): string {
  const s = (reply || '').trim();
  if (!s) return '';
  const fenced = RE_FENCE_MULTI.exec(s) ?? RE_FENCE_SINGLE.exec(s);
  const body = fenced ? fenced[1].trim() : s;
  const labeled = RE_LABELED_TR.exec(body);
  if (labeled?.[1]) {
    const hit = cleanTranslationLine(labeled[1]);
    if (hit && !TRANSLATION_INTRO_LINE.test(hit) && !/[：:]\s*$/.test(hit)) return hit;
  }
  const lines = body
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l && !/^```/.test(l));
  const candidates: string[] = [];
  let sawIntro = false;
  for (const raw of lines) {
    const plain = raw.replace(/^[-*•]\s*/, '').replace(/\*{1,2}/g, '').trim();
    if (!plain) continue;
    if (TRANSLATION_INTRO_LINE.test(plain) || (plain.length <= 28 && /[：:]\s*$/.test(plain))) {
      sawIntro = true;
      candidates.length = 0;
      continue;
    }
    if (TRANSLATION_META_LINE.test(plain)) continue;
    const cleaned = cleanTranslationLine(raw);
    if (cleaned) candidates.push(cleaned);
  }
  if (!candidates.length) return '';
  if (sawIntro || candidates.length === 1) return candidates[0];
  return candidates[0];
}

export function resolveReplaceWithLastTranslationFallback(rawText: string, translation: string): { action: 'replace'; text: string } | null {
  const t = (translation || '').trim();
  if (!t || !RE_HAS_ALNUM.test(t)) return null;
  const s = (rawText || '').trim();
  if (!s || RE_NEG_PREFIX.test(s)) return null;
  if (RE_REPLACE_LAST_TR.test(s) || RE_REPLACE_SHORT.test(s)) {
    return { action: 'replace', text: t };
  }
  return null;
}

async function callChat(cfg: TextTestConfig, messages: Msg[], withTools: boolean, fetchImpl: typeof fetch, extraTools?: readonly ExtraToolDef[]) {
  const tools = [...TOOLS, ...(extraTools ?? []).map(t => ({ type: 'function' as const, function: { name: t.name, description: t.description, parameters: t.parameters } }))];
  const headers: Record<string, string> = { 'Content-Type': 'application/json', ...(cfg.apiKey?.trim() ? { Authorization: `Bearer ${cfg.apiKey.trim()}` } : {}) };
  const endpoint = (cfg.endpoint || '').trim() || DEFAULT_TEXT_TEST_ENDPOINT;
  let res: Response;
  try {
    res = await fetchImpl(endpoint, {
      method: 'POST', headers, signal: AbortSignal.timeout(25_000),
      body: JSON.stringify({ model: (cfg.model || '').trim() || DEFAULT_TEXT_TEST_MODEL, stream: false, messages, ...(withTools ? { tools } : {}) }),
    });
  } catch (err) {
    throw new Error(formatTextTestError(err, endpoint));
  }
  const raw = await res.text();
  if (!res.ok) throw new Error(`本地文本接口 HTTP ${res.status}：${raw.slice(0, 160)}`);
  const msg = (JSON.parse(raw) as { choices?: Array<{ message?: { content?: unknown; tool_calls?: ToolCall[] } }> }).choices?.[0]?.message;
  return { text: typeof msg?.content === 'string' ? msg.content.trim() : '', toolCalls: Array.isArray(msg?.tool_calls) ? msg.tool_calls : [] };
}

export async function runTextTestTurn(
  rawText: string, desktop: DesktopBridge, cfg: TextTestConfig,
  fetchImpl: typeof fetch = fetch, handoffFocus?: () => Promise<boolean>,
  extraTools?: readonly ExtraToolDef[], onExtraToolCall?: ExtraToolHandler,
  onProgress?: (status: string) => void,
): Promise<TextTestResult> {
  const text = rawText.trim();
  if (!text) return { ok: false, reply: '请输入测试指令。', route: 'clarify' };
  const isCodingTaskDispatch =
    Boolean(extraTools?.some((t) => t.name === 'assign_coding_task')) &&
    /(?:建|创建|开|派|发).{0,8}(?:工单|任务|子单|卡片)|(?:主脑|派单|委派|下派)|让.{0,12}(?:Chief|灵犀主程|灵犀质检|DS\s*Bot|DSH|主\s*bot).{0,12}(?:协调|核查|检查|复核|核对|验收|执行)/i.test(text) &&
    !/(?:不要|别|不读|不看|禁止|不允许).{0,6}(?:读|念|看|选区|选中|窗口|聊天|微信|消息)/.test(text);
  const floor = localScope({ utterance: text, requestedScope: 'selection' });
  if ((floor === 'deny' && !isCodingTaskDispatch) || floor === 'stop_playback') {
    return { ok: true, reply: '已按你的要求未执行读取。', route: 'deny' };
  }
  let didBlur = false;
  const logDiag = (tool: string, action: unknown) => {
    try {
      const m = 'electron';
      const dir = (require(m) as typeof import('electron'))?.app?.getPath?.('userData');
      if (dir) fs.appendFileSync(path.join(dir, 'text-test-diag.jsonl'), `${JSON.stringify({ at: Date.now(), text, tool, action, blurred: didBlur })}\n`);
    } catch {}
  };
  const blur = async () => { try { if (handoffFocus && await handoffFocus()) { didBlur = true; await new Promise(r => setTimeout(r, 80)); } } catch {} };
  const messages: Msg[] = [{ role: 'system', content: SYS }, { role: 'user', content: text }];
  const first = await callChat(cfg, messages, true, fetchImpl, extraTools), call = first.toolCalls[0];
  const runAct = async (args?: Record<string, unknown>) => {
    const r = (args ? desktop.act(text, false, args) : null) ?? desktop.act(text, false);
    if (!r) return null;
    const d = r.job ? await r.job : r;
    return { ok: d.ok, reply: d.message || (d.ok ? '已执行。' : '未执行。'), route: 'action' };
  };
  const tryLocalFallback = async (suffix: string): Promise<TextTestResult | null> => {
    const tr = resolveReplaceWithLastTranslationFallback(text, lastTranslation);
    if (tr) { await blur(); logDiag('act', `replace_last_translation${suffix}`); return (await runAct(tr)) ?? { ok: false, reply: '未能替换选中的文字。', route: 'action' }; }
    const ins = resolveExplicitInsertFallback(text);
    if (ins) { await blur(); logDiag('act', suffix ? `insert_reroute` : 'insert_fallback'); return (await runAct(ins)) ?? { ok: false, reply: '未匹配到可执行的插入操作。', route: 'action' }; }
    return null;
  };
  if (!call) {
    return (await tryLocalFallback('')) ?? (await runAct()) ?? { ok: true, reply: first.text || '（无回复内容）', route: 'chat_http' };
  }
  let args: Record<string, unknown> = {}; try { args = JSON.parse(call.function.arguments || '{}') as Record<string, unknown>; } catch {}
  if (call.function.name === 'see' && String(args.scope || 'selection') === 'selection') {
    const hit = await tryLocalFallback('_reroute');
    if (hit) return hit;
  }
  if (call.function.name === 'act') {
    if (shouldBlockMisroutedMemoryInsert(text, args.action)) {
      logDiag('act', 'insert_blocked_memory_intent');
      return { ok: false, reply: '这句话看起来是要记录或保存内容，未向外部窗口粘贴。如需长期记住，请明确说明要记住的内容和范围。', route: 'memory_guard' };
    }
    if (['file', 'replace', 'insert', 'undo', 'click'].includes(String(args.action)) || RE_OPEN_DOC.test(text)) await blur();
    logDiag('act', args.action);
    return (await runAct(args)) ?? { ok: false, reply: '未匹配到可执行的桌面操作。', route: 'action' };
  }
  if (call.function.name !== 'see' && onExtraToolCall) {
    const MAX_EXTRA_TOOL_HOPS = 2;
    const conv: Msg[] = [...messages];
    let currCall = call;
    let currArgs = args;
    let currText = first.text;
    for (let hop = 0; hop <= MAX_EXTRA_TOOL_HOPS; hop++) {
      logDiag(currCall.function.name, currArgs.action ?? currArgs.work_project ?? '');
      const extra = await onExtraToolCall(currCall.function.name, currArgs, text);
      if (!extra) break;
      if (extra.reply) return { ok: extra.ok, reply: extra.reply, route: currCall.function.name };
      conv.push(
        { role: 'assistant', content: currText, tool_calls: [currCall] },
        { role: 'tool', tool_call_id: currCall.id, content: extra.content },
      );
      const follow = await callChat(cfg, conv, true, fetchImpl, extraTools);
      const nextCall = follow.toolCalls[0];
      if (nextCall && nextCall.function.name !== 'see' && hop < MAX_EXTRA_TOOL_HOPS) {
        let nextArgs: Record<string, unknown> = {};
        try { nextArgs = JSON.parse(nextCall.function.arguments || '{}') as Record<string, unknown>; } catch {}
        currCall = nextCall;
        currArgs = nextArgs;
        currText = follow.text;
        continue;
      }
      let fallbackReply = extra.content;
      if (!follow.text) {
        try {
          const parsed = JSON.parse(extra.content) as { message?: unknown };
          if (typeof parsed?.message === 'string' && parsed.message.trim()) {
            fallbackReply = parsed.message.trim();
          }
        } catch {
          /* keep raw content if not JSON */
        }
      }
      return { ok: extra.ok, reply: follow.text || fallbackReply, route: currCall.function.name };
    }
  }
  const scope = String(args.scope || 'selection'), detail = String(args.detail || 'summary');
  if (call.function.name !== 'see' || scope === 'none') return { ok: true, reply: first.text || '未执行桌面读取。', route: 'chat_http' };
  await blur();
  logDiag('see', scope);
  const signal = new AbortController().signal;
  if (detail === 'children' || detail === 'path') {
    const sel = await desktop.see('selection', signal, { allowClipboardFallback: false, allowDocumentHighlight: false });
    if (detail === 'children') { const f = await desktop.see('children', signal, sel); return { ok: f.status === 'ok', reply: buildLocalFolderChildrenSpeech(f), route: 'children', source: 'shell' }; }
    const ok = sel.type === 'files' && sel.paths.length > 0;
    return { ok, reply: ok ? `当前选中路径：${sel.paths.join('；')}` : '当前没有选中文件或文件夹。', route: 'path', source: ok ? sel.source : undefined };
  }
  const read = scope === 'dialog' ? await desktop.see('dialog', signal)
    : scope === 'window' || scope === 'chat' || scope === 'report' ? await desktop.see('window', signal, args.area as ScreenArea | undefined)
    : await desktop.see('selection', signal, { allowClipboardFallback: true, allowDocumentHighlight: true });
  const content = read.type === 'dialog' || read.type === 'window_text' ? read.content.trim()
    : read.type === 'text' ? read.content.trim()
    : read.type === 'files' && read.paths.length > 0 ? (formatSelectionContext(read) || `选中文件：\n${read.paths.join('\n')}`) : '';
  if (!content) return { ok: false, reply: `未读到目标内容（原因：${read.reason}）。`, route: scope };
  const isTranslateTurn = RE_TRANSLATE_TURN.test(text);
  if (isTranslateTurn) onProgress?.('翻译中…');
  const sysContent = isTranslateTurn
    ? `${SYS}\n用户要求翻译时，只直接输出纯译文正文，不要加任何导语、抬头（如“翻译如下：”）、Markdown 围栏、引号、括号备选译法或说明。`
    : SYS;
  const secondMsgs: Msg[] = [
    { role: 'system', content: sysContent },
    { role: 'user', content: text },
    { role: 'assistant', content: first.text, tool_calls: [call] },
    { role: 'tool', tool_call_id: call.id, content },
  ];
  const second = await callChat(cfg, secondMsgs, true, fetchImpl);
  const follow = second.toolCalls[0];
  if (follow?.function.name === 'act') {
    let fArgs: Record<string, unknown> = {}; try { fArgs = JSON.parse(follow.function.arguments || '{}') as Record<string, unknown>; } catch {}
    if (fArgs.action === 'replace') {
      if (isTranslateTurn && typeof fArgs.text === 'string') {
        const cleaned = extractTranslationText(fArgs.text);
        if (cleaned) { fArgs.text = cleaned; lastTranslation = cleaned; }
      }
      return (await runAct(fArgs)) ?? { ok: false, reply: '未能替换选中的文字。', route: 'action' };
    }
  }
  const replyText = second.text || content;
  if (isTranslateTurn && second.text) {
    const ext = extractTranslationText(second.text);
    if (ext) lastTranslation = ext;
  }
  return { ok: true, reply: replyText, route: scope, source: 'source' in read ? read.source : scope };
}
