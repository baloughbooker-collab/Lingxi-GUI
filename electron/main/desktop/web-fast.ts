import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { WebSocketServer, type WebSocket } from 'ws';
import { isPrivateSelection } from './selection-privacy';
import { openInDefaultBrowser, showHighRiskClickModal } from './secretary-actions';

export const WEB_FAST_PORT = 17891;
const MAX_DIAG = 100;
const SHORTCUTS: Record<string, string> = {
  '百度': 'https://www.baidu.com/', '百度一下': 'https://www.baidu.com/', 'baidu': 'https://www.baidu.com/',
  '必应': 'https://cn.bing.com/', 'bing': 'https://cn.bing.com/',
  '谷歌': 'https://www.google.com/', 'google': 'https://www.google.com/',
  '知乎': 'https://www.zhihu.com/', '京东': 'https://www.jd.com/', '淘宝': 'https://www.taobao.com/',
  'github': 'https://github.com/', '微博': 'https://weibo.com/', '网易云音乐': 'https://music.163.com/',
  '哔哩哔哩': 'https://www.bilibili.com/', 'b站': 'https://www.bilibili.com/', '抖音': 'https://www.douyin.com/',
  '优酷': 'https://www.youku.com/', '爱奇艺': 'https://www.iqiyi.com/', '腾讯视频': 'https://v.qq.com/',
};
const CN_NUM: Record<string, number> = { '一': 1, '二': 2, '两': 2, '三': 3, '四': 4, '五': 5, '六': 6, '七': 7, '八': 8, '九': 9, '十': 10 };
const NEG_OR_Q_RE = /[?？]|不要|不想|不准|不能|不可以|不许|不用|别|禁止|取消|算了|不是|没让|为什么|怎么|如何|什么叫|吗$|呢$/u;
const DOMAIN_RE = /^(?:https?:\/\/)?([a-z0-9][a-z0-9-]*\.)+[a-z]{2,}(?:\/[^\s]*)?$/i;

export type WebSnapshotItem = { index: number; text: string; href: string };
export type WebSnapshot = {
  title: string;
  url: string;
  selectedText: string;
  hovered: { text: string; href: string } | null;
  badgesEnabled: boolean;
  items: WebSnapshotItem[];
  at: number;
};

export type FastWebIntent =
  | { cmd: 'open'; url: string }
  | { cmd: 'search'; query: string }
  | { cmd: 'scroll'; direction: 'down' | 'up' | 'top' | 'bottom' }
  | { cmd: 'back' | 'forward' | 'reload' | 'close_tab' | 'list_tabs' }
  | { cmd: 'close_tab_by_query'; query: string }
  | { cmd: 'click_index'; index: number }
  | { cmd: 'click_text'; query: string }
  | { cmd: 'click_context' }
  | { cmd: 'copy_content'; mode: 'auto' | 'article' | 'selection' | 'url' }
  | { cmd: 'open_and_copy'; index: number }
  | { cmd: 'toggle_badges'; show?: boolean };

const DESKTOP_APP_CLOSE_RE = /^(?:微信|wechat|qq|记事本|notepad(?:\.exe)?|计算器|calculator|画图|资源管理器|explorer(?:\.exe)?|浏览器|默认浏览器|谷歌浏览器|chrome浏览器|edge浏览器|微软浏览器|chrome(?:\.exe)?|edge|msedge(?:\.exe)?|firefox(?:\.exe)?|软件|应用|文件|文档|文件夹|电脑|系统|设置|终端|terminal|cmd|powershell)$/i;
const WEB_MENTION_RE = /网页|页面|界面|链接|热搜|新闻|标号|编号|标签窗口|标签页|标签|这一页|当前页/;
const CLOSE_ACTIVE_RE = /^(?:(?:好|好的|行|嗯|那就)[，,]*)?(?:关闭|关掉|关)(?:(?:刚才|刚刚|当前|目前|这个|这页|这一页|该)?(?:打开的)?)(标签窗口|标签页|标签|页面|网页|界面|窗口|页|它)?$/u;
const CLOSE_QUERY_RE = /^(?:(?:好|好的|行|嗯|那就)[，,]*)?(?:关闭|关掉|关)(?:那个|这个|刚才|当前)?(.{2,30})$/u;
const BADGE_WORD_RE = /^(?:标号|编号|角标)$/;
const SEARCH_RE = /^(?:搜索|搜一下|搜|查一下|百度一下|网上搜|谷歌搜)(.+)$/u;
const OPEN_SITE_RE = /^(?:打开|去|访问|进入|启动|开)(?:一下)?([a-z0-9._:/-]+|百度|百度一下|必应|谷歌|知乎|京东|淘宝|微博|网易云音乐|哔哩哔哩|b站|抖音|优酷|爱奇艺|腾讯视频)(?:首页|网站|网页)?$/iu;
const COMBO_OPEN_COPY_RE = /^(?:打开|点开|看)?第([一二两三四五六七八九十\d]+)[个条号](?:的?(?:新闻|链接|结果))?(?:并|然后|并且)?复制(?:它|里面|内容|正文|文章)?$/u;
const SCROLL_DOWN_RE = /^(?:[向欠往朝]?下(?:翻|方|发|滑|滚|拉|页|面)?|往下|下一页|向下翻页|下翻页)$/u;
const SCROLL_UP_RE = /^(?:[向欠往朝]?上(?:翻|方|发|滑|滚|拉|页|面)?|往上|向上翻页|上翻页)$/u;
const ORD_CLICK_RE = /^(?:打开|点开|点击|点一下|点|看|选)?(?:第?([一二两三四五六七八九十\d]+)[个条号](?:的?(?:编号|那个|这个|新闻|链接|热搜|结果|网页|按钮))?|(?:编号|链接|条)\s*([一二两三四五六七八九十\d]+)[号个条]?)$/u;

export type WebExecResult = { ok: boolean; message: string; ms: number; cmd: string; fallback?: boolean };

const parseNum = (s: string): number => CN_NUM[s] ?? parseInt(s, 10);
const stripPolite = (raw: string): string => raw
  .replace(/[\s，,。！!、]+/g, '')
  .replace(/^(?:灵犀|灵溪|李欣|请你?|帮我|给我|麻烦|你|那|那就|先|现在|直接|再|快)+/u, '')
  .replace(/(?:一下|一点|一屏|吧|啊|呀|啦|呢|咯)+$/u, '');

/**
 * 0ms 本地模糊直通路由器（带 3 道铁律）：
 * 1) 含否定/疑问词放行给大模型；
 * 2) 泛指网页动作（翻页/第N个/返回/复制）仅在浏览器前台时直通；
 * 3) 短句直通，复合长句交大模型结合页面快照理解。
 */
export function parseFastWebIntent(raw: string, ctx: { isBrowserActive: boolean; hasRecentWeb?: boolean; extConnected?: boolean }): FastWebIntent | null {
  const trimmed = (raw || '').trim();
  if (!trimmed || NEG_OR_Q_RE.test(trimmed)) return null;
  const s = stripPolite(trimmed);
  if (!s) return null;

  // 1) Explicit web search (works from any window)
  const searchM = SEARCH_RE.exec(s);
  if (searchM) {
    const q = searchM[1].replace(/(?:这个|那个|一下|吧)+$/u, '').trim();
    if (q && q.length <= 80) return { cmd: 'search', query: q };
  }

  // 2) Explicit open URL / known site shortcut (works from any window)
  const openSiteM = OPEN_SITE_RE.exec(s);
  if (openSiteM) {
    const key = openSiteM[1].toLowerCase();
    if (Object.hasOwn(SHORTCUTS, key)) return { cmd: 'open', url: SHORTCUTS[key] };
    if (DOMAIN_RE.test(openSiteM[1])) {
      const u = /^https?:\/\//i.test(openSiteM[1]) ? openSiteM[1] : `https://${openSiteM[1]}`;
      return { cmd: 'open', url: u };
    }
  }

  // Compound/long utterances go to Layer 2 (LLM with live page snapshot), except open_and_copy combo
  const comboM = COMBO_OPEN_COPY_RE.exec(s);
  if (comboM && ctx.isBrowserActive) {
    const n = parseNum(comboM[1]);
    if (n >= 1 && n <= 20) return { cmd: 'open_and_copy', index: n };
  }

  // Explicit web-only phrasing works even when Lingxi momentarily took focus
  const inWeb = !!(ctx.isBrowserActive || ctx.hasRecentWeb);
  if (!inWeb && !WEB_MENTION_RE.test(s)) return null;
  if (s.length > 26) return null;

  // 3) Scroll (covers ASR homophones: 向下方 / 欠下方 / 向上方 / 往下发 / 往上发)
  if (SCROLL_DOWN_RE.test(s) && s !== '下面') return { cmd: 'scroll', direction: 'down' };
  if (SCROLL_UP_RE.test(s) && s !== '上面') return { cmd: 'scroll', direction: 'up' };
  if (/^(?:回到?顶部|回最上面|最上面|顶部)$/u.test(s)) return { cmd: 'scroll', direction: 'top' };
  if (/^(?:滑?到底部?|最下面|底部)$/u.test(s)) return { cmd: 'scroll', direction: 'bottom' };

  // 4) Navigation (covers ASR truncation like "返回上一")
  if (/^(?:(?:返回|后退|退回|回)上一页?|返回|后退|退回去?|上一页)$/u.test(s)) return { cmd: 'back' };
  if (/^(?:前进|下一页网页)$/u.test(s)) return { cmd: 'forward' };
  if (/^(?:刷新|刷一下|重新加载)(?:网页|页面)?$/u.test(s)) return { cmd: 'reload' };
  const closeM = CLOSE_ACTIVE_RE.exec(s);
  if (closeM) {
    const noun = closeM[1];
    if (noun && noun !== '窗口' && noun !== '它') return { cmd: 'close_tab' };
    if (inWeb) return { cmd: 'close_tab' };
  }
  const closeQueryM = CLOSE_QUERY_RE.exec(s);
  if (closeQueryM && inWeb && !BADGE_WORD_RE.test(closeQueryM[1])) {
    const q = closeQueryM[1].trim();
    if (!DESKTOP_APP_CLOSE_RE.test(q)) return { cmd: 'close_tab_by_query', query: q };
  }

  // 5) Badges
  if (/^(?:显示|打开|开启)?(?:标号|编号|角标)$/u.test(s)) return { cmd: 'toggle_badges', show: true };
  if (/^(?:隐藏|关闭|关掉)(?:标号|编号|角标)$/u.test(s)) return { cmd: 'toggle_badges', show: false };

  // 6) Ordinal click (第3个 / 打开第2条 / 点一下第2条 / 3号那个)
  const ordM = ORD_CLICK_RE.exec(s);
  if (ordM) {
    const n = parseNum(ordM[1] || ordM[2]);
    if (n >= 1 && n <= 20) return { cmd: 'click_index', index: n };
  }

  // 7) Contextual link click (打开这个链接 / 点开这个)
  if (/^(?:打开|点开|点击)(?:这个|当前)?(?:链接|它)$/u.test(s)) return { cmd: 'click_context' };

  // 8) Copy content / URL directly from Chrome DOM
  if (/^复制(?:它|里面|当前|这个|这页)?(?:网页|页面)?(?:的)?(?:内容|正文|文章|文字)$/u.test(s)) return { cmd: 'copy_content', mode: 'auto' };
  if (/^复制(?:这个|当前)?(?:网页|页面)?(?:标题和)?(?:链接|网址|地址)$/u.test(s)) return { cmd: 'copy_content', mode: 'url' };

  // 9) Direct headline/link click when browser extension is connected.
  // Keep comma-separated title clues for content.js (e.g. "打开一号的，日本北海。"),
  // while still trimming filler tails like "，监狱网站看一看。".
  if (ctx.extConnected) {
    const cleaned = trimmed.replace(/[\s。！!]+/g, '').replace(/^(?:灵犀|灵溪|李欣|请你?|帮我|给我|麻烦)+/u, '');
    const clickM = /^(?:打开|点开|点击|选择)(?:热搜榜?|搜索版?)?(.{2,36})$/u.exec(cleaned);
    if (clickM) {
      const full = clickM[1].trim();
      const parts = full.split(/[，,]/).map((p) => p.trim()).filter(Boolean);
      const isFillerTail = (p: string) => /网站|网页|看一看|看看|看一下|一下|吧|啊|呀/.test(p) && p.length <= 10;
      const head = parts[0] || '';
      const kept = parts.length > 1 && isFillerTail(parts[parts.length - 1])
        ? parts.slice(0, -1).join('，')
        : full;
      const kw = (kept || head).replace(/(?:网站|网页|看一看|看看|一下|吧|啊|呀)+$/u, '').trim();
      if (kw.length >= 2 && !/^(?:软件|应用|文件|文档|文件夹|电脑|记事本|微信|qq|浏览器|设置|桌面|下载)$/i.test(kw)) {
        return { cmd: 'click_text', query: kw };
      }
    }
  }

  return null;
}

export class WebFastBridge {
  private wss?: WebSocketServer;
  private clients = new Set<WebSocket>();
  private activeClient?: WebSocket;
  private seq = 0;
  private pending = new Map<number, { sock: WebSocket; done: (r: any) => void }>();
  private snapshot: WebSnapshot | null = null;
  private token = '';
  private diagBuffer: Array<Record<string, unknown>> = [];
  private hintedMissing = false;

  constructor(
    private readonly opts: {
      port?: number;
      extDir?: string;
      diagPath?: string;
      writeClipboard?: (text: string) => void;
      onHighRisk?: (target: string) => void;
      onNotice?: (message: string) => void;
      tokenOverride?: string;
    } = {},
  ) {}

  get connected(): boolean {
    return this.getLiveClient() !== null;
  }

  private getLiveClient(): WebSocket | null {
    if (this.activeClient && this.activeClient.readyState === 1) return this.activeClient;
    for (const s of this.clients) {
      if (s.readyState === 1) { this.activeClient = s; return s; }
    }
    this.activeClient = undefined;
    return null;
  }

  getSnapshot(): WebSnapshot | null {
    return this.snapshot;
  }

  formatSnapshotContext(): string {
    const snap = this.snapshot;
    if (!snap || Date.now() - snap.at > 5 * 60 * 1000) return '';
    const lines = [`[当前 Chrome 页面] ${snap.title || '无标题'} (${snap.url})`];
    if (snap.selectedText) lines.push(`当前选中文字：${snap.selectedText.slice(0, 200)}`);
    if (snap.hovered) lines.push(`鼠标刚停留在：[${snap.hovered.text}]`);
    if (snap.items.length) {
      lines.push('当前屏幕可见编号链接：');
      for (const it of snap.items.slice(0, 12)) lines.push(`  [${it.index}] ${it.text}`);
    }
    return lines.join('\n');
  }

  private ensureToken(): string {
    if (this.opts.tokenOverride) return (this.token = this.opts.tokenOverride);
    const dir = this.opts.extDir ?? path.join(process.cwd(), 'lingxi-web-ext');
    const file = path.join(dir, 'pairing.json');
    try {
      if (fs.existsSync(file)) {
        const j = JSON.parse(fs.readFileSync(file, 'utf8'));
        if (typeof j?.token === 'string' && j.token.length >= 16) return (this.token = j.token);
      }
      if (fs.existsSync(dir)) {
        const token = randomBytes(16).toString('hex');
        fs.writeFileSync(file, JSON.stringify({ token }, null, 2), 'utf8');
        return (this.token = token);
      }
    } catch { /* ignore */ }
    return (this.token = '');
  }

  start(): number {
    if (this.wss) return this.port();
    const token = this.ensureToken();
    const port = this.opts.port ?? WEB_FAST_PORT;
    this.wss = new WebSocketServer({
      host: '127.0.0.1',
      port,
      verifyClient: (info, cb) => {
        const origin = String(info.origin || '');
        const reqUrl = new URL(info.req.url || '/', 'http://127.0.0.1');
        const given = reqUrl.searchParams.get('token') || '';
        const originOk = this.opts.tokenOverride ? true : origin.startsWith('chrome-extension://');
        const tokenOk = !token || given === token;
        cb(originOk && tokenOk, originOk && tokenOk ? 200 : 403, 'forbidden');
      },
    });
    this.wss.on('error', () => { /* port already in use or test env */ });
    this.wss.on('connection', (sock) => {
      // Multi-client safe: never kick an existing open socket (prevents 2.5s reconnect ping-pong)
      this.clients.add(sock);
      this.activeClient = sock;
      this.hintedMissing = false;
      sock.on('message', (buf) => {
        let msg: any;
        try { msg = JSON.parse(buf.toString('utf8')); } catch { return; }
        if (msg?.type === 'snapshot') {
          this.activeClient = sock;
          this.snapshot = {
            title: String(msg.title || ''),
            url: String(msg.url || ''),
            selectedText: String(msg.selectedText || ''),
            hovered: msg.hovered && typeof msg.hovered.text === 'string' ? { text: msg.hovered.text, href: String(msg.hovered.href || '') } : null,
            badgesEnabled: !!msg.badgesEnabled,
            items: Array.isArray(msg.items) ? msg.items.slice(0, 15) : [],
            at: Date.now(),
          };
        } else if (msg?.type === 'reply' && typeof msg.id === 'number') {
          const entry = this.pending.get(msg.id);
          if (entry) { this.pending.delete(msg.id); entry.done(msg); }
        }
      });
      sock.on('close', () => {
        this.clients.delete(sock);
        if (this.activeClient === sock) this.activeClient = undefined;
        for (const [id, entry] of this.pending) {
          if (entry.sock === sock) {
            this.pending.delete(id);
            entry.done({ ok: false, disconnected: true, message: 'Chrome 扩展连接已断开。' });
          }
        }
      });
    });
    return this.port();
  }

  ready(): Promise<number> {
    if (!this.wss) return Promise.resolve(this.port());
    const addr = this.wss.address();
    if (addr && typeof addr === 'object') return Promise.resolve(addr.port);
    return new Promise((resolve) => this.wss!.once('listening', () => resolve(this.port())));
  }

  port(): number {
    const addr = this.wss?.address();
    return addr && typeof addr === 'object' ? addr.port : (this.opts.port ?? WEB_FAST_PORT);
  }

  dispose(): void {
    for (const [id, entry] of this.pending) { this.pending.delete(id); entry.done({ ok: false, message: '服务已关闭。' }); }
    for (const s of this.clients) { try { s.close(); } catch {} }
    this.clients.clear();
    this.activeClient = undefined;
    try { this.wss?.close(); } catch {}
    this.wss = undefined;
  }

  private recordDiag(entry: Record<string, unknown>): void {
    this.diagBuffer.push(entry);
    if (this.diagBuffer.length > MAX_DIAG) this.diagBuffer.splice(0, this.diagBuffer.length - MAX_DIAG);
    if (this.opts.diagPath) {
      try { fs.writeFileSync(this.opts.diagPath, JSON.stringify(this.diagBuffer, null, 2), 'utf8'); } catch {}
    }
  }

  private sendCmd(payload: Record<string, unknown>, timeoutMs = 4500): Promise<any> {
    const sock = this.getLiveClient();
    if (!sock) return Promise.resolve({ ok: false, disconnected: true, message: 'Chrome 扩展尚未连接。' });
    const id = ++this.seq;
    return new Promise((resolve) => {
      const timer = setTimeout(() => { this.pending.delete(id); resolve({ ok: false, message: 'Chrome 页面响应超时。' }); }, timeoutMs);
      this.pending.set(id, { sock, done: (r) => { clearTimeout(timer); resolve(r); } });
      try { sock.send(JSON.stringify({ type: 'cmd', id, ...payload })); }
      catch { clearTimeout(timer); this.pending.delete(id); resolve({ ok: false, disconnected: true, message: '发送指令到 Chrome 失败。' }); }
    });
  }

  async execute(intent: FastWebIntent, raw = ''): Promise<WebExecResult> {
    const t0 = performance.now();
    const finish = (ok: boolean, message: string, fallback = false, extra?: Record<string, unknown>): WebExecResult => {
      const ms = Math.round(performance.now() - t0);
      this.recordDiag({ at: Date.now(), raw, cmd: intent.cmd, ok, ms, fallback, clients: this.clients.size, message, ...(extra ?? {}) });
      return { ok, message, ms, cmd: intent.cmd, fallback };
    };

    const fallbackOpenSearch = async (targetIntent: Extract<FastWebIntent, { cmd: 'open' | 'search' }>) => {
      const url = targetIntent.cmd === 'open' ? targetIntent.url : `https://www.baidu.com/s?wd=${encodeURIComponent(targetIntent.query)}`;
      const r = await openInDefaultBrowser(url);
      if (!this.hintedMissing) {
        this.hintedMissing = true;
        this.opts.onNotice?.('提示：在 Chrome 加载一次 lingxi-web-ext 扩展后，翻页/第几个/复制正文都能毫秒级直达。');
      }
      return finish(r.ok, r.ok ? (targetIntent.cmd === 'open' ? `已打开 ${url}` : `已搜索：${targetIntent.query}`) : (r.error || '未能拉起浏览器。'), true);
    };

    if (!this.connected) {
      if (intent.cmd === 'open' || intent.cmd === 'search') return fallbackOpenSearch(intent);
      return finish(false, '请先在 Chrome 加载一次 lingxi-web-ext 扩展，加载后即可毫秒级翻页/点第几个/复制内容。', true);
    }

    const timeout = intent.cmd === 'open_and_copy' ? 10500 : 4500;
    let res = await this.sendCmd(intent, timeout);
    // Seamless recovery: if the socket dropped mid-flight, retry on another live client or fall back for open/search
    if (res?.disconnected) {
      if (this.connected) res = await this.sendCmd(intent, timeout);
      else if (intent.cmd === 'open' || intent.cmd === 'search') return fallbackOpenSearch(intent);
    }
    if (res?.blockedHighRisk) {
      (this.opts.onHighRisk ?? showHighRiskClickModal)(String(res.target || '高风险操作'));
      return finish(false, String(res.message || '检测到高风险操作，已弹出安全提醒。'));
    }
    const diagExtra: Record<string, unknown> = {};
    if (typeof res?.candidateCount === 'number') diagExtra.candidateCount = res.candidateCount;
    if (Array.isArray(res?.candidates)) diagExtra.candidates = res.candidates.slice(0, 8);
    if (!res?.ok) return finish(false, String(res?.message || '操作未能完成。'), false, diagExtra);

    if (intent.cmd === 'copy_content' || intent.cmd === 'open_and_copy') {
      const text = String(res.text || '').trim();
      if (!text) return finish(false, '当前页面没有可复制的内容。');
      if (isPrivateSelection(text)) return finish(false, '检测到内容包含明确密钥或密码，未写入剪贴板。');
      this.opts.writeClipboard?.(text);
      return finish(true, `已复制 ${text.length} 字到剪贴板。`);
    }
    return finish(true, String(res.message || '已完成。'), false, diagExtra);
  }
}
