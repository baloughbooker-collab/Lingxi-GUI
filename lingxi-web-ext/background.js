'use strict';

const WS_BASE = 'ws://127.0.0.1:17891';
const PING_MS = 20000;
const RESTRICTED_RE = /^(?:chrome|chrome-extension|edge|about|devtools|view-source):/i;

let ws = null;
let connecting = false;
let pingTimer = null;
let retryTimer = null;
let cachedToken = '';
let lastTabId = null;
let lastOpenedTabId = null;

async function getToken() {
  if (cachedToken) return cachedToken;
  try {
    const r = await fetch(chrome.runtime.getURL('pairing.json'), { cache: 'no-store' });
    const j = await r.json();
    cachedToken = String(j && j.token || '');
  } catch {
    cachedToken = '';
  }
  return cachedToken;
}

function sendJson(obj) {
  if (ws && ws.readyState === WebSocket.OPEN) {
    try { ws.send(JSON.stringify(obj)); } catch {}
  }
}

async function getActiveTab() {
  try {
    const [tab] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
    if (tab && tab.id != null) { lastTabId = tab.id; return tab; }
  } catch {}
  try {
    const [tab] = await chrome.tabs.query({ active: true });
    if (tab && tab.id != null) { lastTabId = tab.id; return tab; }
  } catch {}
  if (lastTabId != null) {
    try { return await chrome.tabs.get(lastTabId); } catch {}
  }
  try {
    const [tab] = await chrome.tabs.query({});
    if (tab && tab.id != null) { lastTabId = tab.id; return tab; }
  } catch {}
  return null;
}

async function openUrlInChrome(url, reuseIf) {
  const active = await getActiveTab();
  if (active && active.id != null && reuseIf(active)) {
    const tab = await chrome.tabs.update(active.id, { url, active: true });
    if (tab && tab.windowId != null) { try { await chrome.windows.update(tab.windowId, { focused: true }); } catch {} }
    lastTabId = tab.id;
    lastOpenedTabId = tab.id;
    return tab;
  }
  if (active && active.windowId != null) {
    try {
      const tab = await chrome.tabs.create({ windowId: active.windowId, url, active: true });
      try { await chrome.windows.update(active.windowId, { focused: true }); } catch {}
      lastTabId = tab.id;
      lastOpenedTabId = tab.id;
      return tab;
    } catch {}
  }
  const win = await chrome.windows.create({ url, focused: true });
  const tab = win && win.tabs && win.tabs[0];
  if (tab && tab.id != null) { lastTabId = tab.id; lastOpenedTabId = tab.id; }
  return tab || { id: null };
}

function isRestricted(tab) {
  return !tab || !tab.url || RESTRICTED_RE.test(tab.url);
}

async function sendToContent(tabId, msg) {
  try {
    return await chrome.tabs.sendMessage(tabId, msg);
  } catch {
    await chrome.scripting.executeScript({ target: { tabId }, files: ['content.js'] });
    return await chrome.tabs.sendMessage(tabId, msg);
  }
}

function waitTabComplete(tabId, timeoutMs = 8000) {
  return new Promise((resolve) => {
    let done = false;
    const finish = (tab) => {
      if (done) return;
      done = true;
      chrome.tabs.onUpdated.removeListener(onUpd);
      clearTimeout(t);
      resolve(tab);
    };
    const onUpd = (id, info, tab) => {
      if (id === tabId && info.status === 'complete') finish(tab);
    };
    const t = setTimeout(async () => {
      try { finish(await chrome.tabs.get(tabId)); } catch { finish(null); }
    }, timeoutMs);
    chrome.tabs.onUpdated.addListener(onUpd);
    chrome.tabs.get(tabId).then((tab) => { if (tab && tab.status === 'complete') finish(tab); }).catch(() => finish(null));
  });
}

function waitForNewTab(prevTabId, timeoutMs = 1500) {
  return new Promise((resolve) => {
    let done = false;
    const finish = (tabId) => {
      if (done) return;
      done = true;
      chrome.tabs.onCreated.removeListener(onCreated);
      chrome.tabs.onActivated.removeListener(onAct);
      clearTimeout(t);
      resolve(tabId);
    };
    const onCreated = (tab) => { if (tab && tab.id != null && tab.id !== prevTabId) finish(tab.id); };
    const onAct = (info) => { if (info && info.tabId != null && info.tabId !== prevTabId) finish(info.tabId); };
    const t = setTimeout(() => finish(null), timeoutMs);
    chrome.tabs.onCreated.addListener(onCreated);
    chrome.tabs.onActivated.addListener(onAct);
  });
}

function normalizeTabText(s) {
  return String(s || '')
    .toLowerCase()
    .replace(/[\s“”"'《》【】\[\]()（）·，,。！!？?\-—_:：/\\]+/g, '');
}

function stripTabQueryNoise(q) {
  return normalizeTabText(q).replace(/(?:新闻|报道|文章|内容|页面|网页|界面|标签页|窗口|那个|这个|刚才|当前|打开的)$/g, '');
}

function scoreTabMatch(tab, rawQuery) {
  const titleNorm = normalizeTabText(tab && tab.title);
  const urlNorm = normalizeTabText(tab && tab.url);
  const qFull = normalizeTabText(rawQuery);
  const qCore = stripTabQueryNoise(rawQuery);
  if (!qFull && !qCore) return 0;
  let score = 0;
  if (qFull && titleNorm.includes(qFull)) score += 100;
  else if (qCore && qCore.length >= 2 && titleNorm.includes(qCore)) score += 80;
  else if (qCore && qCore.length >= 2 && urlNorm.includes(qCore)) score += 60;
  if (score === 0 && qCore && qCore.length >= 2) {
    // Character & bigram overlap against title + url
    let bigrams = 0;
    let hits = 0;
    for (let i = 0; i < qCore.length - 1; i++) {
      bigrams++;
      const bg = qCore.slice(i, i + 2);
      if (titleNorm.includes(bg) || urlNorm.includes(bg)) hits++;
    }
    if (bigrams > 0 && hits > 0) {
      const ratio = hits / bigrams;
      if (ratio >= 0.4) score = Math.round(ratio * 50);
    }
  }
  return score;
}

async function handleCommand(msg) {
  const { id, cmd } = msg;
  const t0 = performance.now();
  const reply = (payload) => sendJson({ type: 'reply', id, ms: Math.round(performance.now() - t0), ...payload });

  try {
    if (cmd === 'list_tabs') {
      const all = await chrome.tabs.query({});
      const tabs = all.map((t) => ({
        id: t.id,
        title: String(t.title || ''),
        url: String(t.url || ''),
        active: !!t.active,
        lastOpened: t.id === lastOpenedTabId,
      }));
      return reply({ ok: true, tabs, lastOpenedTabId });
    }

    if (cmd === 'close_tab_by_query') {
      const query = String(msg.query || '').trim();
      if (!query) return reply({ ok: false, message: '请说明要关闭的标签页名称。' });
      const all = await chrome.tabs.query({});
      if (!all.length) return reply({ ok: false, message: '当前没有打开的 Chrome 标签页。' });
      let best = null;
      let bestScore = 0;
      const isBetterTie = (cand, cur) => {
        if (!cur) return true;
        if (cand.active && !cur.active) return true;
        if (!cand.active && cur.active) return false;
        return cand.id === lastOpenedTabId && cur.id !== lastOpenedTabId;
      };
      for (const t of all) {
        const s = scoreTabMatch(t, query);
        if (s > bestScore || (s > 0 && s === bestScore && isBetterTie(t, best))) {
          best = t;
          bestScore = s;
        }
      }
      if (!best || bestScore <= 0) {
        const names = all.slice(0, 6).map((t) => (t.title || t.url || `tab#${t.id}`).slice(0, 32)).join('；');
        return reply({ ok: false, message: `没有找到匹配「${query}」的标签页。当前打开的标签页：${names}` });
      }
      await chrome.tabs.remove(best.id);
      if (best.id === lastOpenedTabId) lastOpenedTabId = null;
      const label = (best.title || best.url || '该标签页').slice(0, 40);
      return reply({ ok: true, tabId: best.id, message: `已关闭「${label}」。` });
    }

    if (cmd === 'open') {
      const url = String(msg.url || '');
      if (!/^https?:\/\//i.test(url)) return reply({ ok: false, message: '仅支持打开 HTTP/HTTPS 网址。' });
      const tab = await openUrlInChrome(url, (active) => msg.newTab === false || /^about:blank|^chrome:\/\/newtab/i.test(active.url || ''));
      return reply({ ok: true, tabId: tab.id, url, message: `已打开 ${url}` });
    }

    if (cmd === 'search') {
      const query = String(msg.query || '').trim();
      if (!query) return reply({ ok: false, message: '请说明要搜索的关键词。' });
      const url = `https://www.baidu.com/s?wd=${encodeURIComponent(query)}`;
      const tab = await openUrlInChrome(url, (active) => /baidu\.com/i.test(active.url || '') || /^chrome:\/\/newtab|^about:blank/i.test(active.url || ''));
      return reply({ ok: true, tabId: tab.id, url, message: `已搜索：${query}` });
    }

    if (cmd === 'close_tab') {
      const removeAndReply = async (target) => {
        await chrome.tabs.remove(target.id);
        if (target.id === lastOpenedTabId) lastOpenedTabId = null;
        if (target.id === lastTabId) lastTabId = null;
        const label = (target.title || target.url || '该标签页').slice(0, 40);
        return reply({ ok: true, tabId: target.id, title: label, message: `已关闭「${label}」。` });
      };
      if (msg.target === 'last_opened' && lastOpenedTabId != null) {
        try {
          const opened = await chrome.tabs.get(lastOpenedTabId);
          if (opened && opened.id != null) return await removeAndReply(opened);
        } catch { lastOpenedTabId = null; }
      }
      // Default: close the currently active tab (getActiveTab uses lastFocusedWindow for MV3).
      let target = await getActiveTab();
      if (!target && lastOpenedTabId != null) {
        try { target = await chrome.tabs.get(lastOpenedTabId); } catch { lastOpenedTabId = null; }
      }
      if (!target || target.id == null) return reply({ ok: false, message: '没有找到当前 Chrome 标签页。' });
      return await removeAndReply(target);
    }

    const tab = await getActiveTab();
    if (!tab) return reply({ ok: false, message: '没有找到当前 Chrome 标签页。' });

    if (cmd === 'back') {
      await chrome.tabs.goBack(tab.id);
      return reply({ ok: true, message: '已返回上一页。' });
    }
    if (cmd === 'forward') {
      await chrome.tabs.goForward(tab.id);
      return reply({ ok: true, message: '已前进一页。' });
    }
    if (cmd === 'reload') {
      await chrome.tabs.reload(tab.id);
      return reply({ ok: true, message: '已刷新页面。' });
    }

    if (isRestricted(tab)) return reply({ ok: false, reason: 'restricted_page', message: 'Chrome 内部设置页不允许扩展操作。' });

    if (cmd === 'scroll') {
      const r = await sendToContent(tab.id, { cmd: 'scroll', direction: msg.direction || 'down' });
      return reply(r);
    }
    if (cmd === 'toggle_badges') {
      const r = await sendToContent(tab.id, { cmd: 'toggle_badges', show: msg.show });
      return reply(r);
    }
    if (cmd === 'snapshot') {
      const r = await sendToContent(tab.id, { cmd: 'snapshot' });
      return reply(r);
    }
    if (cmd === 'copy_content') {
      const r = await sendToContent(tab.id, { cmd: 'copy_content', mode: msg.mode || 'auto' });
      return reply(r);
    }
    if (cmd === 'click_index' || cmd === 'click_text' || cmd === 'click_context') {
      const r = await sendToContent(tab.id, msg);
      // Track newly opened tabs asynchronously without blocking click reply by 700ms
      if (r && r.ok) {
        void waitForNewTab(tab.id, 1200).then((openedId) => { if (openedId != null) { lastTabId = openedId; lastOpenedTabId = openedId; } });
      }
      return reply(r);
    }
    if (cmd === 'open_and_copy') {
      const newTabPromise = waitForNewTab(tab.id, 1800);
      const clickMsg = msg.index != null ? { cmd: 'click_index', index: msg.index } : { cmd: 'click_text', query: msg.query };
      const cr = await sendToContent(tab.id, clickMsg);
      if (!cr || !cr.ok) return reply(cr || { ok: false, message: '没有找到可打开的链接。' });
      const openedId = await newTabPromise;
      const targetTabId = openedId != null ? openedId : tab.id;
      lastTabId = targetTabId;
      if (openedId != null) lastOpenedTabId = openedId;
      const loaded = await waitTabComplete(targetTabId, 8000);
      if (isRestricted(loaded)) return reply({ ok: false, reason: 'restricted_page', message: '打开的是 Chrome 内部页，无法读取正文。' });
      const extracted = await sendToContent(targetTabId, { cmd: 'copy_content', mode: 'article' });
      return reply({ ...extracted, clicked: cr.clicked, tabId: targetTabId });
    }
    return reply({ ok: false, message: `未知命令：${cmd}` });
  } catch (e) {
    return reply({ ok: false, message: String(e && e.message || '扩展执行异常。') });
  }
}

async function connect() {
  if (connecting) return;
  if (ws && (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING)) return;
  connecting = true;
  let sock = null;
  try {
    const token = await getToken();
    const url = token ? `${WS_BASE}?token=${encodeURIComponent(token)}` : WS_BASE;
    sock = new WebSocket(url);
    ws = sock;
  } catch {
    connecting = false;
    scheduleReconnect();
    return;
  }
  sock.onopen = () => {
    if (ws !== sock) { try { sock.close(); } catch {} return; }
    connecting = false;
    clearTimeout(retryTimer);
    clearInterval(pingTimer);
    pingTimer = setInterval(() => sendJson({ type: 'ping', at: Date.now() }), PING_MS);
    sendJson({ type: 'hello', version: '2.0.0' });
    getActiveTab().then((tab) => {
      if (tab && !isRestricted(tab)) sendToContent(tab.id, { cmd: 'snapshot' }).then((s) => { if (s && s.ok) sendJson({ type: 'snapshot', ...s }); }).catch(() => {});
    }).catch(() => {});
  };
  sock.onmessage = (ev) => {
    if (ws !== sock) return;
    let msg;
    try { msg = JSON.parse(String(ev.data)); } catch { return; }
    if (msg && msg.type === 'cmd') void handleCommand(msg);
  };
  sock.onclose = () => {
    if (ws !== sock) return;
    connecting = false;
    clearInterval(pingTimer);
    ws = null;
    scheduleReconnect();
  };
  sock.onerror = () => {
    if (ws !== sock) return;
    connecting = false;
    try { sock.close(); } catch {}
  };
}

function scheduleReconnect() {
  clearTimeout(retryTimer);
  retryTimer = setTimeout(() => { cachedToken = ''; void connect(); }, 2500);
}

chrome.runtime.onMessage.addListener((msg) => {
  if (msg && msg.type === 'snapshot') sendJson(msg);
});

chrome.tabs.onCreated.addListener((tab) => {
  if (tab && tab.id != null) {
    lastOpenedTabId = tab.id;
    lastTabId = tab.id;
  }
});

chrome.tabs.onRemoved.addListener((tabId) => {
  if (tabId === lastOpenedTabId) lastOpenedTabId = null;
  if (tabId === lastTabId) lastTabId = null;
});

chrome.tabs.onActivated.addListener(async ({ tabId }) => {
  lastTabId = tabId;
  try {
    const tab = await chrome.tabs.get(tabId);
    if (!isRestricted(tab)) {
      const s = await sendToContent(tabId, { cmd: 'snapshot' });
      if (s && s.ok) sendJson({ type: 'snapshot', ...s });
    }
  } catch {}
});

chrome.alarms.create('lingxi-keepalive', { periodInMinutes: 1 });
chrome.alarms.onAlarm.addListener((a) => { if (a.name === 'lingxi-keepalive') void connect(); });
chrome.runtime.onStartup.addListener(() => void connect());
chrome.runtime.onInstalled.addListener(() => void connect());
void connect();
