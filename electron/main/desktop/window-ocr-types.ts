import {
  DIALOG_BLOCK_RULES,
  getDialogBlockReason,
  sanitizeDialogText,
} from './window-reader-types';

export const MAX_OCR_WINDOW_DIM = 4096;
export const MAX_OCR_RENDER_DIM = 1920;
export const MAX_OCR_TEXT_CHARS = 800;
/** 对齐本机长播报单次内容预算（360 字），确保长文分段朗读且不退化为占位语。 */
export const MAX_OCR_SPEECH_CHARS = 360;
export const DEFAULT_OCR_TIMEOUT_MS = 2200;

/** 按需本机识窗层级（预留 L3 视觉扩展口类型，本期不实现）。 */
export type WindowReadLayer = 'L1_dialog' | 'L2_ocr' | 'L3_vision';
export interface VisualWindowReaderHook {
  readonly layer: 'L3_vision';
  readWindow?(options: { hwnd?: number; processName: string; signal?: AbortSignal; timeoutMs: number }): Promise<WindowOcrResult>;
}

export const SCREEN_AREAS = ['upper','lower','left','right','center','upper-left','upper-right','lower-left','lower-right'] as const;
export type ScreenArea = typeof SCREEN_AREAS[number];
export type WindowOcrIntent = 'window' | 'chat' | 'report';

export type WindowOcrReason =
  | 'ok'
  | 'empty'
  | 'blank_frame'
  | 'protected_window'
  | 'password_field'
  | 'password_manager'
  | 'terminal_window'
  | 'payment_or_auth'
  | 'self_window'
  | 'unknown_window'
  | 'no_window'
  | 'not_visible'
  | 'size_limit'
  | 'window_changed'
  | 'ocr_unavailable'
  | 'busy'
  | 'timeout'
  | 'unsupported'
  | 'error';

export type WindowOcrStage =
  | 'precheck'
  | 'controls_no_root'
  | 'controls_query_error'
  | 'controls_password'
  | 'controls_edit_rect'
  | 'capture_print'
  | 'capture_changed'
  | 'capture_blank'
  | 'ocr_run'
  | 'ocr_changed'
  | 'ocr_empty'
  | 'doc_unavailable' | 'doc_band_missing' | 'doc_text_unverified'
  | 'ok'
  | 'probe_error';

export type WindowOcrResult =
  | {
      type: 'window_text';
      source?:'uia'|'ocr'|'frame';
      reason: 'ok';
      stage?: WindowOcrStage;
      content: string;
      truncated: boolean;
      maskedDraftCount: number;
      inspectedCount?: number;
      width: number;
      height: number;
      hwnd?: number;
      processName: string;
      latencyMs: number;
    }
  | {
      type: 'none';
      reason: WindowOcrReason;
      stage?: WindowOcrStage;
      inspectedCount?: number;
      width: number;
      height: number;
      hwnd?: number;
      processName: string;
      latencyMs: number;
    };

export { DIALOG_BLOCK_RULES };

/** 复用统一窗口隐私黑名单与未知进程拒绝规则。 */
export function getWindowOcrBlockReason(processName: string, windowTitle: string): WindowOcrReason | null {
  const reason = getDialogBlockReason(processName, windowTitle);
  if (!reason) return null;
  if (
    reason === 'unknown_window' ||
    reason === 'self_window' ||
    reason === 'terminal_window' ||
    reason === 'password_manager' ||
    reason === 'payment_or_auth'
  ) {
    return reason;
  }
  return 'unknown_window';
}

const ATTACHMENT_EXT_RE = /[.·。](?:xlsx|xls|csv|pdf|docx|doc|pptx|ppt|zip|rar|7z|txt|md|json|png|jpg|jpeg)(?![a-z])/i;
const ATTACHMENT_SIZE_OR_CARD_RE = /(?:\d+(?:\.\d+)?(?:kb|mb|gb|字节|b)(?![a-z])|文件卡片|已发送|已接收|点击下载|未下载|附件)/i;

/** 判断 OCR 可见文本中是否出现聊天附件/文件卡片特征（兼容中文 OCR 字间空格与点号识别为中点）。 */
export function detectAttachmentCard(text: string): boolean {
  const compact = (text || '').replace(/\s+/g, '');
  if (!compact) return false;
  return ATTACHMENT_EXT_RE.test(compact) && ATTACHMENT_SIZE_OR_CARD_RE.test(compact);
}

const OCR_CN_SENSITIVE_LABEL =
  '(?:密\\s*码|口\\s*令|密\\s*钥|私\\s*钥|令\\s*牌|验\\s*证\\s*码|动\\s*态\\s*码|安\\s*全\\s*码|授\\s*权\\s*码|支\\s*付\\s*码|凭\\s*据|密\\s*保)';
const OCR_EN_SENSITIVE_LABEL =
  '(?<![A-Za-z])(?:pass\\s*word|pass\\s*wd|pass\\s*code|pwd|secret(?:\\s*key)?|token|api\\s*[_-]?\\s*key|access\\s*[_-]?\\s*key|p\\s*i\\s*n(?:\\s*码|\\s*code)?|otp|cvv)(?![A-Za-z])';
const OCR_SENSITIVE_LABEL = `(?:${OCR_CN_SENSITIVE_LABEL}|${OCR_EN_SENSITIVE_LABEL})`;

// OCR 常在中文字符与标点间插入空格，或将冒号误识为分号/点号/短横；逐行遮蔽敏感字段及其数值，保留正常行普通数字。
const OCR_SENSITIVE_KV_SEP_RE = new RegExp(
  `${OCR_SENSITIVE_LABEL}["'”\\s]*(?:[:：=＝;；\\-—·.]|是|为)\\s*[^\\r\\n。！？]+`,
  'gi',
);
const OCR_SENSITIVE_KV_SPACE_RE = new RegExp(
  `${OCR_SENSITIVE_LABEL}["'”]?\\s+(?=[A-Za-z0-9_*•●@#$%^&!+-]{2,}|(?:\\d\\s*){4,})[^\\r\\n，。！？；;]+`,
  'gi',
);
const OCR_SPACED_PHONE_RE = /(?<!\d)1[3-9]\d\s+\d{4}\s+\d{4}(?!\d)/g;
const OCR_SPACED_CARD_RE = /(?<!\d)(?:\d{4}\s+){3}\d{4,7}(?!\d)/g;

/**
 * 本机单窗 OCR 原文脱敏（交付下游前执行）：
 * - 逐行保留正常文本与普通数字；
 * - 识别被 OCR 空格拆开的中文/英文敏感标签、分隔符与数值（如「密 码 ： 849261」）并遮蔽为 <已脱敏凭据>；
 * - 复用基础弹窗脱敏规则（本地路径、API Key/Bearer、邮箱、手机号、卡号）。
 */
export function sanitizeWindowOcrText(raw: string): string {
  const normalized = (raw || '').replace(/\r\n?/g, '\n').trim();
  if (!normalized) return '';
  const lines = normalized.split('\n');
  const out: string[] = [];
  for (const rawLine of lines) {
    const trimmed = rawLine.trim();
    if (!trimmed) continue;
    let line = sanitizeDialogText(trimmed);
    line = line.replace(OCR_SENSITIVE_KV_SEP_RE, '<已脱敏凭据>');
    line = line.replace(OCR_SENSITIVE_KV_SPACE_RE, '<已脱敏凭据>');
    line = line.replace(OCR_SPACED_PHONE_RE, '<已脱敏号码>');
    line = line.replace(OCR_SPACED_CARD_RE, '<已脱敏卡号>');
    if (line.trim()) out.push(line.trim());
  }
  return out.join('\n').trim();
}

const UNREAD_NEGATED_OR_ALL_RE =
  /(?:不用|不必|别|不要|不只|不仅)只(?:读|看|念)(?:未读|新消息)|(?:全部|所有|整个|整窗|整屏)(?:消息|聊天|内容)?都?(?:读|念|看)/;
const UNREAD_REQUEST_RE = /(?:未读|新消息|新来的消息|刚收到的消息|最新消息|unread|newmessages?)/i;

const UNREAD_DIVIDER_COMPACT_RE =
  /^(?:以下(?:是|为)?(?:未读|新)消息|新消息(?:分隔|分割)线|未读消息(?:分隔|分割)线|以上(?:是|为)?(?:历史|已读)消息|unreadmessages?(?:below)?|newmessages?(?:below)?)$/i;
const READ_LINE_PREFIX_RE =
  /^(?:[【\[]\s*已\s*读\s*[】\]]\s*[:：\-—]?\s*|已\s*读\s*(?:[:：]|(?=\s+\S))\s*)/;
const READ_LINE_ONLY_RE = /^[【\[]?\s*已\s*读\s*[】\]]?$/;
const UNREAD_LINE_PREFIX_RE =
  /^(?:[【\[]\s*(?:(?:\d+\s*条\s*)?(?:未\s*读|新\s*消\s*息)|unread)\s*[】\]]\s*[:：\-—]?\s*|未\s*读\s*(?:[:：]|(?=\s+\S))\s*|新\s*消\s*息\s*[:：]\s*)/i;
const UNREAD_LINE_ONLY_RE = /^[【\[]?\s*(?:\d+\s*条\s*)?(?:未\s*读|新\s*消\s*息|unread)\s*[】\]]?$/i;

function wantsUnreadOnlyChat(intent: WindowOcrIntent, utterance?: string): boolean {
  if (intent === 'report' || !utterance) return false;
  const compact = utterance.replace(/[\s，。！？、,.!?;；:："'“”‘’~～…]+/g, '');
  if (!compact) return false;
  if (UNREAD_NEGATED_OR_ALL_RE.test(compact)) return false;
  return UNREAD_REQUEST_RE.test(compact);
}

function isUnreadDividerLine(line: string): boolean {
  // 仅当整行（去掉装饰性横线/括号与 OCR 字间空格后）严格等于未读分隔语时才认定为分隔线，避免普通正文注入。
  const stripped = line.replace(/[\s\-—–=_·•*【】\[\]()（）]+/g, '');
  if (!stripped) return false;
  return UNREAD_DIVIDER_COMPACT_RE.test(stripped);
}

function extractUnreadChatContent(
  raw: string,
  truncated: boolean,
): { status: 'ok'; text: string } | { status: 'notice'; message: string } {
  const lines = (raw || '')
    .replace(/\r\n?/g, '\n')
    .split('\n')
    .map((l) => l.trim())
    .filter(Boolean);
  if (!lines.length) {
    return { status: 'notice', message: '当前可见聊天中没有未读消息。' };
  }

  let lastDividerIdx = -1;
  for (let i = 0; i < lines.length; i += 1) {
    if (isUnreadDividerLine(lines[i])) lastDividerIdx = i;
  }

  if (lastDividerIdx >= 0) {
    const after: string[] = [];
    for (const line of lines.slice(lastDividerIdx + 1)) {
      if (READ_LINE_ONLY_RE.test(line) || READ_LINE_PREFIX_RE.test(line) || UNREAD_LINE_ONLY_RE.test(line)) {
        continue;
      }
      const cleaned = line.replace(UNREAD_LINE_PREFIX_RE, '').trim();
      if (cleaned) after.push(cleaned);
    }
    if (after.length > 0) {
      return { status: 'ok', text: after.join('\n') };
    }
    return {
      status: 'notice',
      message: truncated
        ? '当前聊天内容已截断，分隔线后未确认到新消息，未朗读旧内容。'
        : '当前可见聊天中没有未读消息。',
    };
  }

  const unreadLines: string[] = [];
  let readLineCount = 0;
  for (const line of lines) {
    if (UNREAD_LINE_PREFIX_RE.test(line)) {
      const cleaned = line.replace(UNREAD_LINE_PREFIX_RE, '').trim();
      if (cleaned) unreadLines.push(cleaned);
    } else if (READ_LINE_PREFIX_RE.test(line) || READ_LINE_ONLY_RE.test(line)) {
      readLineCount += 1;
    }
  }

  if (unreadLines.length > 0) {
    return { status: 'ok', text: unreadLines.join('\n') };
  }
  if (readLineCount > 0) {
    return {
      status: 'notice',
      message: truncated
        ? '当前聊天内容已截断，未确认到未读消息，未朗读旧内容。'
        : '当前可见聊天中没有未读消息。',
    };
  }
  return {
    status: 'notice',
    message: truncated
      ? '当前窗口内容已截断且没有可靠的未读标志，未朗读旧内容。'
      : '当前窗口没有可靠的未读标志，无法区分新旧消息，未朗读旧内容。',
  };
}

/**
 * 构造纯本机朗读播报文案：
 * - 当轮原话明确要求“仅未读/新消息”时，先在清洗折叠前按行筛选未读内容（无可靠标志或截断不确定时绝不读旧内容/整窗）；
 * - 执行本机 OCR 脱敏（含空格拆分敏感行、路径、凭据、邮箱、手机号、卡号）；
 * - 严格按本机合成器总长度预算（<= MAX_OCR_SPEECH_CHARS = 360 字）裁剪，绝不让附件/报表提示挤掉正文；
 * - 仅用于本机朗读，绝不送云端、不进历史、不触发任何工具或动作。
 */
export function buildLocalWindowSpeech(
  result: WindowOcrResult,
  intent: WindowOcrIntent,
  utterance?: string,
): string {
  if (result.type !== 'window_text') return '';
  let sourceContent = result.content || '';
  if (wantsUnreadOnlyChat(intent, utterance)) {
    const filtered = extractUnreadChatContent(sourceContent, result.truncated);
    if (filtered.status === 'notice') return filtered.message;
    sourceContent = filtered.text;
  }

  const safe = sanitizeWindowOcrText(sourceContent).replace(/\s+/g, ' ').trim();
  if (!safe) return '';

  const notes: string[] = [];
  if (detectAttachmentCard(safe)) {
    notes.push('仅见文件卡片未读正文。');
  }
  if (intent === 'report') {
    notes.push('仅读可见区，对齐可能不准。');
  }

  const prefix = intent === 'chat' ? '聊天：' : intent === 'report' ? '报表：' : '窗口：';
  const noteBlock = notes.join('');
  const fullSuffix = '。';
  const clipSuffix = '，其余省略。';
  const maxBodyFull = MAX_OCR_SPEECH_CHARS - noteBlock.length - prefix.length - fullSuffix.length;
  const maxBodyClip = MAX_OCR_SPEECH_CHARS - noteBlock.length - prefix.length - clipSuffix.length;

  const safeChars = Array.from(safe);
  const needClip = result.truncated || safeChars.length > maxBodyFull;
  const bodyBudget = Math.max(16, needClip ? maxBodyClip : maxBodyFull);
  const spokenBody = safeChars.length > bodyBudget ? safeChars.slice(0, bodyBudget).join('') : safe;
  const out = `${noteBlock}${prefix}${spokenBody}${needClip ? clipSuffix : fullSuffix}`;
  const outChars = Array.from(out);
  return outChars.length > MAX_OCR_SPEECH_CHARS ? outChars.slice(0, MAX_OCR_SPEECH_CHARS).join('') : out;
}
