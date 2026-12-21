'use strict';
// Synthetic cross-window provider for offline selection tests.
const EventEmitter=require('node:events');
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

class SyntheticProvider extends EventEmitter {
  constructor() {
    super();
    this.connected = false;
    this.toolResults = [];
    this.replacedPrompts = [];
    this.textPrompts = [];
    this.synthRequests = [];
    this.dropped = 0;
    this.interrupted = 0;
  }
  isConnected() { return this.connected; }
  async connect() { this.connected = true; }
  async disconnect() { this.connected = false; }
  sendAudio() {}
  commitAudio() {}
  clearInputAudio() {}
  requestResponse() {}
  sendTextPrompt(text) {
    this.textPrompts.push(String(text));
  }
  interrupt() { this.interrupted += 1; }
  dropCurrentResponse() { this.dropped += 1; }
  replaceResponseWithText(prompt) {
    this.replacedPrompts.push(String(prompt));
  }
  submitToolResult(callId, json, respond) {
    let parsed = null;
    try { parsed = JSON.parse(json); } catch { parsed = null; }
    this.toolResults.push({ callId, raw: String(json), data: parsed, respond: Boolean(respond) });
  }
  async synthesizeReceipt(text) {
    this.synthRequests.push(String(text));
    return Buffer.alloc(960);
  }
  outboundBlob() {
    return JSON.stringify({
      toolResults: this.toolResults.map((r) => r.raw),
      replacedPrompts: this.replacedPrompts,
      textPrompts: this.textPrompts,
      synthRequests: this.synthRequests,
    });
  }
}

function makeSyntheticReports() {
  const spoken = [];
  const traces = [];
  return {
    spoken,
    traces,
    protected: false,
    blocked: false,
    active: false,
    replying: false,
    trace(stage) { traces.push(String(stage)); },
    replyAudio() {},
    resetSession() {},
    takeFloor() {},
    stop() { return 'idle'; },
    consume() { return false; },
    play(text, voice, onFirstAudioSent) {
      spoken.push({ text: String(text), usedCloudVoice: Boolean(voice) });
      return new Promise((resolve) => {
        setTimeout(() => {
          if (typeof onFirstAudioSent === 'function') {
            try { onFirstAudioSent(); } catch {}
          }
          resolve('played');
        }, 5);
      });
    },
  };
}

function createHarness(api, config) {
  const provider = new SyntheticProvider();
  const reports = makeSyntheticReports();
  const sent = [];
  const persistedTranscripts = [];
  const selectionCaptured = [];

  const bridge = new api.DesktopBridge({
    getWindowIdentity: config.getWindowIdentity,
    grabSelection: config.grabSelection,
    readErrorDialog: config.readErrorDialog,
    readWindowOcr: config.readWindowOcr,
    writeDraft: config.writeDraft || (async () => ({ ok: false, message: 'unused' })),
  });

  const orch = new api.LingxiOrchestrator({
    desktopBridge: bridge,
    tools: api.DESKTOP_TOOLS,
    loadConfig: () => ({
      dashscopeApiKey: 'synthetic',
      dashscopeWorkspaceId: '',
      realtimeEndpoint: 'wss://synthetic.local/realtime',
      realtimeModel: 'synthetic-realtime',
      silenceTimeoutSec: 0,
      projects: [],
    }),
    memory: {
      buildGreetingSystemPrompt: () => 'synthetic-system',
      appendSessionSummary: () => {},
    },
    createProvider: () => provider,
    send: (ch, payload) => sent.push({ ch, payload }),
    onChange: () => {},
    reports,
    readReceipt: async () => Buffer.alloc(960),
    persistTranscripts: (items) => {
      persistedTranscripts.length = 0;
      for (const it of items) persistedTranscripts.push(it);
    },
    onSelectionCaptured: (sel) => selectionCaptured.push(sel),
    onReviewSpeech: (text) => bridge.act(text, true),
    verifyReadIntent: config.verifyReadIntent,
    getWindowIdentity: config.getWindowIdentity,
    grabSelection: config.grabSelection,
    readErrorDialog: config.readErrorDialog,
    readWindowOcr: config.readWindowOcr,
  });

  const allTranscriptText = () =>
    JSON.stringify({
      live: orch.getTranscripts(),
      persisted: persistedTranscripts,
    });

  return {
    orch,
    bridge,
    provider,
    reports,
    sent,
    selectionCaptured,
    allTranscriptText,
  };
}

// 固定合成窗口身份（无真人窗口依赖）
const WIN_DOC = { hwnd: 2001, pid: 4001, createdAt: '133900000000000001' };
const WIN_DLG = { hwnd: 2002, pid: 4002, createdAt: '133900000000000002' };
const WIN_WEB = { hwnd: 2003, pid: 4003, createdAt: '133900000000000003' };
const WIN_QQ = { hwnd: 3001, pid: 5001, createdAt: '133900000000000011' };
const WIN_WX = { hwnd: 3002, pid: 5002, createdAt: '133900000000000012' };
module.exports={createHarness,wait,WIN_DOC,deferred};
