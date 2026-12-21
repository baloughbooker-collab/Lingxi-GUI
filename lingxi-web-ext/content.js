'use strict';

(() => {
  if (window.__lingxiWebExtV2) return;
  window.__lingxiWebExtV2 = true;

  const HIGH_RISK_RE = /支付|付款|下单|购买|转账|删除|卸载|注销|授权|提交订单|确认发送|清空|格式化|立即购买|确认支付|去结算|pay\b|checkout|purchase|delete|uninstall|transfer/i;
  const NAV_NOISE_RE = /^(?:百度|百度首页|新闻|hao123|地图|贴吧|视频|图片|网盘|文库|更多|登录|注册|设置|无障碍|切换|展开|收起|换一换|举报|帮助|反馈|关于|联系)$/i;
  const SEARCH_PAGE_RE = /(?:baidu\.com\/s|google\.[a-z.]+\/search|bing\.com\/search|so\.com\/s|sogou\.com\/web|bilibili\.com\/search|zhihu\.com\/search)/i;

  const CN_DIGIT = { '零': '0', '一': '1', '二': '2', '两': '2', '三': '3', '四': '4', '五': '5', '六': '6', '七': '7', '八': '8', '九': '9' };
  const parseCnInt = (raw) => {
    const s = String(raw || '').trim();
    if (/^\d+$/.test(s)) return parseInt(s, 10);
    if (s === '十') return 10;
    const m = /^([一二两三四五六七八九]?)十([一二三四五六七八九]?)$/.exec(s);
    if (m) return (m[1] ? Number(CN_DIGIT[m[1]]) : 1) * 10 + (m[2] ? Number(CN_DIGIT[m[2]]) : 0);
    if (s.length === 1 && CN_DIGIT[s] !== undefined) return Number(CN_DIGIT[s]);
    return NaN;
  };
  const zhNumToDigits = (s) => String(s || '')
    .replace(/([零一二两三四五六七八九十]+)\s*点\s*([零一二两三四五六七八九]+)/g, (_m, a, b) => {
      const intPart = parseCnInt(a);
      const fracPart = Array.from(b).map((ch) => CN_DIGIT[ch] ?? ch).join('');
      return Number.isFinite(intPart) ? `${intPart}.${fracPart}` : _m;
    })
    .replace(/第\s*([一二两三四五六七八九十]+)\s*([个条号位篇项])/g, (_m, n, u) => {
      const v = parseCnInt(n);
      return Number.isFinite(v) ? `第${v}${u}` : _m;
    });
  const norm = (s) => zhNumToDigits(String(s || '')).replace(/[\s，,。！？!?“"”'‘’《》【】()（）·\-_>:：]+/g, '').toLowerCase();

  function extractOrdinalSlot(raw) {
    const text = String(raw || '').trim();
    const cleanRest = (r) => String(r || '')
      .replace(/^(?:的|关于|那条|这条|这个|那个)+/g, '')
      .replace(/(?:这个|那个|新闻|链接|网页|网站|看一看|看看|一下|吧|啊|呀|。|！|!)+$/g, '')
      .trim();
    const stripLead = text.replace(/^(?:[零一二三四五六七八九十嗯啊哦呃]{1,2}[，,\s]+)?(?:帮我|请你?|给我|点开|点击|打开|选择|看一看|看看|看)?\s*/u, '');
    // Reversed or prefixed forms: "编号1，28分钟", "编号一号", "链接4", "条2"
    const rev = /^(?:编号|链接|条)\s*([一二两三四五六七八九十\d]+)(?:[号个条]?)(?:的|链接|新闻|结果|热搜|网页|网站|按钮)*[，,\s]*(.*)$/u.exec(stripLead);
    if (rev) {
      const n = parseCnInt(rev[1]);
      if (Number.isFinite(n) && n >= 1 && n <= 20) return { index: n, rest: cleanRest(rev[2]) };
    }
    // Standard forms: "一号的，日本北海", "第1条新闻链接", "第一个编号28分钟他拦下了链接"
    const m = /^(?:第\s*([一二两三四五六七八九十\d]+)\s*([个条号位篇项]?)|([一二两三四五六七八九十\d]+)\s*([个条号位篇项]))(?:的?(?:编号|链接|新闻|结果|热搜|网页|网站|按钮))*[，,\s]*(.*)$/u.exec(stripLead);
    if (!m) return { index: null, rest: text };
    const nStr = m[1] || m[3];
    const unit = m[2] || m[4] || '';
    const hasExplicitMarker = Boolean(m[1] || unit);
    const n = parseCnInt(nStr);
    if (!hasExplicitMarker || !Number.isFinite(n) || n < 1 || n > 20) return { index: null, rest: text };
    return { index: n, rest: cleanRest(m[5]) };
  }
  const isVisible = (el) => {
    if (!el || el.offsetParent === null) {
      const st = getComputedStyle(el);
      if (st.position !== 'fixed' && st.position !== 'sticky') return false;
    }
    const r = el.getBoundingClientRect();
    return r.width > 16 && r.height > 12 && r.bottom > 8 && r.top < window.innerHeight - 4 && r.right > 0 && r.left < window.innerWidth;
  };

  let lastHovered = null; // { text, href, el, at }
  let badgesEnabled = SEARCH_PAGE_RE.test(location.href);
  let badgeLayer = null;
  let numbered = []; // [{ index, text, href, el }]
  let pushTimer = null;

  document.addEventListener('mouseover', (e) => {
    const a = e.target && e.target.closest && e.target.closest('a[href],button,[role="button"]');
    if (!a) return;
    const text = (a.innerText || a.getAttribute('aria-label') || '').replace(/\s+/g, ' ').trim();
    if (!text) return;
    lastHovered = { text: text.slice(0, 80), href: a.href || '', el: a, at: Date.now() };
  }, { passive: true, capture: true });

  function collectViewportItems() {
    const primary = Array.from(document.querySelectorAll(
      'h1 a[href], h2 a[href], h3 a[href], a.c-title, [data-testid*="title"] a[href], article a[href], .result a[href], .title-text, a[class*="hot"], a[class*="title"]'
    ));
    const secondary = Array.from(document.querySelectorAll('main a[href], a[href], button, [role="button"]'));
    const seenTitle = new Set();
    const seenHref = new Set();
    const out = [];

    const tryAdd = (el, isPrimary) => {
      if (out.length >= 20) return;
      if (badgeLayer && badgeLayer.contains(el)) return;
      if (!isVisible(el)) return;
      const rawText = (el.innerText || el.getAttribute('aria-label') || el.getAttribute('title') || '').replace(/\s+/g, ' ').trim();
      if (!rawText || rawText.length < (isPrimary ? 2 : 3)) return;
      if (/^[\uE000-\uF8FF\s]+$/.test(rawText)) return;
      if (NAV_NOISE_RE.test(rawText)) return;
      const tKey = norm(rawText).slice(0, 40);
      const href = el.href || '';
      if (!tKey || seenTitle.has(tKey)) return;
      if (href && /^https?:\/\//i.test(href) && !/baidu\.com\/link\?/i.test(href) && seenHref.has(href)) return;
      seenTitle.add(tKey);
      if (href && /^https?:\/\//i.test(href) && !/baidu\.com\/link\?/i.test(href)) seenHref.add(href);
      const r = el.getBoundingClientRect();
      out.push({ text: rawText.slice(0, 64), href, el, top: Math.round(r.top), left: Math.round(r.left) });
    };

    for (const el of primary) tryAdd(el, true);
    if (out.length < 10) for (const el of secondary) tryAdd(el, false);
    out.sort((a, b) => (Math.abs(a.top - b.top) < 20 ? a.left - b.left : a.top - b.top));
    numbered = out.map((item, i) => ({ index: i + 1, ...item }));
    renderBadges();
    return numbered;
  }

  function renderBadges() {
    if (!badgesEnabled) {
      if (badgeLayer) { badgeLayer.remove(); badgeLayer = null; }
      return;
    }
    if (!badgeLayer) {
      badgeLayer = document.createElement('div');
      badgeLayer.id = 'lingxi-ext-badges';
      badgeLayer.style.cssText = 'position:fixed;inset:0;pointer-events:none;z-index:2147483646;';
      document.documentElement.appendChild(badgeLayer);
    }
    badgeLayer.textContent = '';
    const frag = document.createDocumentFragment();
    for (const item of numbered.slice(0, 15)) {
      const r = item.el.getBoundingClientRect();
      if (r.width <= 0 || r.height <= 0 || r.top < 0 || r.top > window.innerHeight - 12) continue;
      const b = document.createElement('span');
      b.textContent = String(item.index);
      b.style.cssText = `position:fixed;left:${Math.max(2, Math.round(r.left - 18))}px;top:${Math.max(2, Math.round(r.top))}px;min-width:16px;height:16px;padding:0 3px;border-radius:4px;background:rgba(15,118,110,0.88);color:#fff;font:600 11px/16px system-ui,sans-serif;text-align:center;box-shadow:0 1px 3px rgba(0,0,0,0.28);pointer-events:none;`;
      frag.appendChild(b);
    }
    badgeLayer.appendChild(frag);
  }

  function getSnapshot() {
    const items = collectViewportItems().slice(0, 15).map(({ index, text, href }) => ({ index, text, href }));
    const sel = String(window.getSelection && window.getSelection() || '').trim().slice(0, 600);
    const freshHover = lastHovered && Date.now() - lastHovered.at <= 8000 ? { text: lastHovered.text, href: lastHovered.href } : null;
    return { ok: true, title: document.title || '', url: location.href, selectedText: sel, hovered: freshHover, badgesEnabled, items };
  }

  function schedulePush() {
    clearTimeout(pushTimer);
    pushTimer = setTimeout(() => {
      try { chrome.runtime.sendMessage({ type: 'snapshot', ...getSnapshot() }); } catch {}
    }, 180);
  }

  function safeClick(el, label) {
    if (!el) return { ok: false, message: '没有找到可点击的目标。' };
    const text = (label || el.innerText || '').replace(/\s+/g, ' ').trim();
    if (HIGH_RISK_RE.test(text)) {
      return { ok: false, blockedHighRisk: true, target: text.slice(0, 60), message: `检测到「${text.slice(0, 40)}」涉及高风险操作，请亲自手动点击。` };
    }
    el.click();
    return { ok: true, clicked: text.slice(0, 60), href: el.href || '', message: `已点击「${text.slice(0, 40)}」。` };
  }

  function extractReadableText(mode) {
    const sel = String(window.getSelection && window.getSelection() || '').trim();
    if (mode === 'selection' || (mode === 'auto' && sel)) {
      return sel ? { ok: true, text: sel.slice(0, 6000), title: document.title, url: location.href, source: 'selection' } : { ok: false, message: '当前没有选中的文字。' };
    }
    if (mode === 'url') {
      return { ok: true, text: `${document.title}\n${location.href}`, title: document.title, url: location.href, source: 'url' };
    }
    const root = document.querySelector('article, main, [role="main"], #content_left, .article-content, .Post-RichText') || document.body;
    const clone = root.cloneNode(true);
    clone.querySelectorAll('script,style,noscript,nav,footer,header,aside,iframe,svg,input[type="password"],#lingxi-ext-badges').forEach((n) => n.remove());
    const text = String(clone.innerText || clone.textContent || '').replace(/\n{3,}/g, '\n\n').trim();
    if (!text) return { ok: false, message: '当前页面没有可复制的正文。' };
    return { ok: true, text: text.slice(0, 6000), title: document.title, url: location.href, source: 'article' };
  }

  function matchByText(query) {
    const rawStr = String(query || '').trim();
    const list = numbered.length ? numbered : collectViewportItems();
    const slot = extractOrdinalSlot(rawStr);
    const isDownloadAd = (t) => /^(?:下载|安装|立即下载)/.test(t) && !/^(?:下载|安装)/.test(norm(rawStr));
    const ordered = [...list.filter((it) => !isDownloadAd(it.text)), ...list.filter((it) => isDownloadAd(it.text))];

    const cleanQuery = (qStr) => {
      const base = String(qStr || '').replace(/^(?:帮我|请你?|给我|点开|点击|打开|选择|看一看|看看|看|那条|这条|关于)+/g, '');
      const rawQ = norm(base);
      const stripped = norm(base
        .replace(/(?:这个|那个|网站|看一看|看看|一下|吧|啊|呀)+$/g, '')
        .replace(/(?:的?(?:链接|按钮|热搜|结果|网页|这个|那个|一下))+$/g, ''));
      // Never strip trailing "新闻" if doing so collapses the query to <=2 chars (fixes "今日新闻" -> "今日" matching "下载今日条头")
      const noNews = stripped.replace(/的?新闻$/g, '');
      const kw = (noNews.length >= 3 ? noNews : stripped) || rawQ;
      return { rawQ, kw };
    };

    const matchListByKw = (pool, rawQ, kw) => {
      if (!kw) return null;
      const exact = pool.find((it) => norm(it.text) === rawQ || norm(it.text) === kw);
      if (exact) return exact;
      const inc = pool.find((it) => norm(it.text).includes(rawQ) || norm(it.text).includes(kw));
      if (inc) return inc;
      let best = null;
      for (const it of pool) {
        if (isDownloadAd(it.text)) continue;
        const target = norm(it.text);
        let hits = 0;
        for (const ch of kw) if (target.includes(ch)) hits++;
        let bi = 0;
        for (let i = 0; i < kw.length - 1; i++) if (target.includes(kw.slice(i, i + 2))) bi++;
        const score = kw.length < 2 ? hits / kw.length : 0.55 * (hits / kw.length) + 0.45 * (bi / (kw.length - 1));
        if (score >= 0.6 && (!best || score > best.score)) best = { it, score };
      }
      return best ? best.it : null;
    };

    // Combined ordinal + title clue (e.g. "打开一号的，日本北海。") or pure ordinal (e.g. "七，一号的。")
    // When BOTH ordinal and keyword are given, verify ONLY badge N — never silently click another item on mismatch.
    if (slot.index !== null) {
      const ordItem = list.find((it) => it.index === slot.index) || null;
      if (!slot.rest) return ordItem;
      if (!ordItem) return null;
      const { rawQ: rq, kw: rkw } = cleanQuery(slot.rest);
      if (!rkw) return ordItem;
      const nt = norm(ordItem.text);
      if (nt.includes(rq) || nt.includes(rkw)) return ordItem;
      let hits = 0;
      for (const ch of rkw) if (nt.includes(ch)) hits++;
      let bi = 0;
      for (let i = 0; i < rkw.length - 1; i++) if (nt.includes(rkw.slice(i, i + 2))) bi++;
      const score = rkw.length < 2 ? hits / rkw.length : 0.55 * (hits / rkw.length) + 0.45 * (bi / (rkw.length - 1));
      return score >= 0.55 ? ordItem : null;
    }

    const { rawQ, kw } = cleanQuery(rawStr);
    if (!kw) return null;
    const directHit = matchListByKw(ordered, rawQ, kw);
    if (directHit) return directHit;
    // Also search full document result headings first, then all links
    const allLinks = Array.from(document.querySelectorAll('h1 a[href], h2 a[href], h3 a[href], a[href], button, [role="button"]'));
    let fallbackHit = null;
    for (const el of allLinks) {
      const t = (el.innerText || el.getAttribute('aria-label') || '').replace(/\s+/g, ' ').trim();
      if (!t) continue;
      const nt = norm(t);
      if (nt.includes(rawQ) || nt.includes(kw)) {
        const hit = { text: t.slice(0, 64), href: el.href || '', el };
        if (!isDownloadAd(t)) return hit;
        if (!fallbackHit) fallbackHit = hit;
      }
    }
    return fallbackHit;
  }

  chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
    try {
      if (msg.cmd === 'snapshot') { sendResponse(getSnapshot()); return true; }
      if (msg.cmd === 'scroll') {
        const d = msg.direction;
        if (d === 'top') window.scrollTo({ top: 0, behavior: 'smooth' });
        else if (d === 'bottom') window.scrollTo({ top: document.documentElement.scrollHeight, behavior: 'smooth' });
        else window.scrollBy({ top: (d === 'up' ? -1 : 1) * Math.round(window.innerHeight * 0.78), behavior: 'smooth' });
        schedulePush();
        sendResponse({ ok: true, message: d === 'up' ? '已向上翻页。' : d === 'top' ? '已回到顶部。' : d === 'bottom' ? '已到底部。' : '已向下翻页。' });
        return true;
      }
      if (msg.cmd === 'toggle_badges') {
        badgesEnabled = typeof msg.show === 'boolean' ? msg.show : !badgesEnabled;
        collectViewportItems();
        sendResponse({ ok: true, badgesEnabled, message: badgesEnabled ? '已显示编号。' : '已隐藏编号。' });
        return true;
      }
      if (msg.cmd === 'click_index') {
        collectViewportItems();
        const item = numbered.find((x) => x.index === Number(msg.index));
        sendResponse(item ? safeClick(item.el, item.text) : { ok: false, message: `当前屏幕里没有第 ${msg.index} 个链接。` });
        return true;
      }
      if (msg.cmd === 'click_text') {
        const list = collectViewportItems();
        const item = matchByText(msg.query);
        if (item) {
          const r = safeClick(item.el, item.text);
          sendResponse({ ...r, candidateCount: list.length });
        } else {
          const summary = list.slice(0, 5).map((it) => `${it.index}「${it.text.slice(0, 20)}」`).join('、');
          sendResponse({
            ok: false,
            candidateCount: list.length,
            candidates: list.slice(0, 8).map((it) => `${it.index}.${it.text.slice(0, 24)}`),
            message: list.length
              ? `没有找到匹配的链接。当前屏幕找到 ${list.length} 条：${summary}。`
              : `没有找到包含「${msg.query}」的链接，当前屏幕未检测到可用链接。`,
          });
        }
        return true;
      }
      if (msg.cmd === 'click_context') {
        const sel = window.getSelection && window.getSelection();
        const node = sel && sel.anchorNode ? (sel.anchorNode.nodeType === 1 ? sel.anchorNode : sel.anchorNode.parentElement) : null;
        const selLink = node && node.closest && node.closest('a[href],button,[role="button"]');
        if (selLink) { sendResponse(safeClick(selLink)); return true; }
        if (lastHovered && Date.now() - lastHovered.at <= 8000 && lastHovered.el && lastHovered.el.isConnected) {
          sendResponse(safeClick(lastHovered.el, lastHovered.text));
          return true;
        }
        sendResponse({ ok: false, message: '请先框选或把鼠标停在链接上，或直接说第几个。' });
        return true;
      }
      if (msg.cmd === 'copy_content') {
        sendResponse(extractReadableText(msg.mode || 'auto'));
        return true;
      }
    } catch (e) {
      sendResponse({ ok: false, message: String(e && e.message || '页面操作失败。') });
      return true;
    }
    return false;
  });

  window.addEventListener('scroll', schedulePush, { passive: true });
  window.addEventListener('resize', schedulePush, { passive: true });
  if (badgesEnabled) setTimeout(schedulePush, 200);
})();
