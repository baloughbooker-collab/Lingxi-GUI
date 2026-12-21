import { createMicWorkletUrl, MIC_WORKLET_NAME } from './mic-worklet';
import { createPlaybackWorkletUrl, PLAYBACK_SAMPLE_RATE, PLAYBACK_WORKLET_NAME } from './playback-worklet';

/** 单包 PCM 上限：24000Hz * 16bit * 8s ≈ 384000 字节，base64 上限放宽到 512000 字符 */
const MAX_PCM_BASE64 = 512000;

function int16ToBase64(pcm: Int16Array): string {
  const bytes = new Uint8Array(pcm.buffer, pcm.byteOffset, pcm.byteLength);
  let binary = '';
  for (let i = 0; i < bytes.length; i++) {
    binary += String.fromCharCode(bytes[i]!);
  }
  return btoa(binary);
}

function base64ToInt16(base64: string): Int16Array | null {
  if (base64.length === 0 || base64.length > MAX_PCM_BASE64) return null;
  let binary: string;
  try {
    binary = atob(base64);
  } catch {
    return null;
  }
  if (binary.length % 2 !== 0) return null;
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return new Int16Array(bytes.buffer);
}

/**
 * 前端实时音频引擎：16kHz AEC 采集 → IPC 上送；24kHz PCM → 播放队列；毫秒级打断清空。
 * 光球能量取「采集 RMS」与「播放 RMS」的较大者，范围 [0, 1]。
 */
export class AudioEngine {
  private captureCtx: AudioContext | null = null;
  private playbackCtx: AudioContext | null = null;
  private micStream: MediaStream | null = null;
  private micNode: AudioWorkletNode | null = null;
  private playbackNode: AudioWorkletNode | null = null;
  private playbackReady: Promise<AudioWorkletNode> | null = null;
  private captureEnergy = 0;
  private captureGen = 0;
  /** 两路采集需求共用同一个麦克风：会话麦控（mic-control）与待机唤醒词监听互不影响 */
  private callCapture = false;
  private wakeCapture = false;
  private captureStarting: Promise<void> | null = null;
  private captureNeedGen = 0;
  private playbackGen = 0;
  private currentReport?: number;
  private playbackEnergy = 0;
  private energyListeners = new Set<(energy: number) => void>();
  /** 串行化 24kHz 入队，避免并发 await resume()/ensurePlayback() 导致音频块乱序卡顿 */
  private enqueueChain: Promise<void> = Promise.resolve();

  /** 开启麦克风采集（硬件 AEC / 降噪 / 自动增益），按 20ms 一包上送主进程。 */
  async startCapture(): Promise<void> {
    if (this.micNode) return;
    const gen = ++this.captureGen;
    const stream = await navigator.mediaDevices.getUserMedia({
      audio: {
        echoCancellation: true,
        noiseSuppression: true,
        autoGainControl: true,
        channelCount: 1,
      },
    });
    let createdCtx: AudioContext | null = null;
    try {
      // Ask for full playback cancellation only when the selected track
      // advertises it. Otherwise keep the existing hardware AEC settings.
      const track=stream.getAudioTracks()[0];
      const modes:unknown=track?.getCapabilities?.().echoCancellation;
      if(Array.isArray(modes)&&modes.includes('all')){
        const constraints={echoCancellation:{exact:'all'}} as unknown as MediaTrackConstraints;
        await track.applyConstraints(constraints).catch(()=>{});
      }
      const ctx = this.captureCtx ?? new AudioContext();
      if (!this.captureCtx) {
        createdCtx = ctx;
        await ctx.audioWorklet.addModule(createMicWorkletUrl());
        this.captureCtx = ctx;
        createdCtx = null;
      }
      const node = new AudioWorkletNode(ctx, MIC_WORKLET_NAME, {
        numberOfInputs: 1,
        numberOfOutputs: 1,
        outputChannelCount: [1],
      });
      node.port.onmessage = (event: MessageEvent<{ pcm: ArrayBuffer; rms: number }>) => {
        const { pcm, rms } = event.data;
        this.captureEnergy = Math.min(1, rms);
        this.emitEnergy();
        const chunk = int16ToBase64(new Int16Array(pcm));
        if (this.callCapture) window.lingxi?.sendAudioChunk(chunk);
        else if (this.wakeCapture) window.lingxi?.sendWakeAudioChunk(chunk);
      };
      const mute = ctx.createGain();
      mute.gain.value = 0;
      ctx.createMediaStreamSource(stream).connect(node);
      node.connect(mute).connect(ctx.destination);
      if (ctx.state === 'suspended') {
        await ctx.resume();
      }
      // getUserMedia / 加载 Worklet 期间已被 stopCapture 或被新一轮 startCapture 取代：不留下常开的麦克风
      if (gen !== this.captureGen) {
        node.disconnect();
        stream.getTracks().forEach((track) => track.stop());
        return;
      }
      this.micStream = stream;
      this.micNode = node;
    } catch (err) {
      if (createdCtx) {
        void createdCtx.close();
      }
      stream.getTracks().forEach((track) => track.stop());
      throw err;
    }
  }

  stopCapture(): void {
    this.captureGen++;
    this.micNode?.port.close();
    this.micNode?.disconnect();
    this.micNode = null;
    this.micStream?.getTracks().forEach((track) => track.stop());
    this.micStream = null;
    this.captureEnergy = 0;
    this.emitEnergy();
  }

  /** 会话麦控开关（对应主进程 mic-control）；与唤醒监听各自独立计数。 */
  setCallCapture(active: boolean): void {
    this.captureNeedGen++;
    this.callCapture = active;
    this.syncCapture();
  }

  /** 待机唤醒词监听开关（对应快照里的 wakeListening）。 */
  setWakeCapture(active: boolean): void {
    this.captureNeedGen++;
    this.wakeCapture = active;
    this.syncCapture();
  }

  /** 任一路需要采集就开麦，都不需要才关麦；启动过程中状态再变化则在启动结束后重新对齐。 */
  private syncCapture(): void {
    const needed = this.callCapture || this.wakeCapture;
    if (needed && !this.micNode && !this.captureStarting) {
      // 记下发起时的需求代次：失败（如无麦克风）不自动重试，等下一次开关变化再试
      const needGen = this.captureNeedGen;
      const starting = this.startCapture()
        .catch((err: unknown) => {
          console.error('[audio] startCapture failed', err);
        })
        .finally(() => {
          if (this.captureStarting === starting) this.captureStarting = null;
          if (this.captureNeedGen !== needGen && (this.callCapture || this.wakeCapture) && !this.micNode) {
            this.syncCapture();
          }
        });
      this.captureStarting = starting;
      return;
    }
    if (needed) return;
    if (this.captureStarting) return; // 启动结束后由 finally 再对齐（stopCapture 已使本次启动作废）
    this.stopCapture();
  }

  /** 在用户点击手势内预热并唤醒播放上下文，避免系统自动播放策略拦截首句语音。 */
  async warmupPlayback(): Promise<void> {
    await this.ensurePlayback();
    if (this.playbackCtx?.state === 'suspended') {
      await this.playbackCtx.resume();
    }
  }

  /** 追加一包 24kHz PCM（base64）到播放队列（严格保序）。 */
  enqueuePcm24k(pcm24kBase64: string,reportId?:number): Promise<void> {
    const pcm = base64ToInt16(pcm24kBase64);
    if (!pcm) return Promise.resolve();
    if(reportId)this.currentReport=reportId;
    const gen = this.playbackGen;
    const task = this.enqueueChain.then(async () => {
      if (gen !== this.playbackGen) return;
      const node = await this.ensurePlayback();
      // 等待播放上下文初始化期间若发生打断（clearPlayback），丢弃过期的旧音频包
      if (gen !== this.playbackGen) return;
      if (this.playbackCtx?.state === 'suspended') {
        await this.playbackCtx.resume();
      }
      if (gen !== this.playbackGen) return;
      node.port.postMessage({ type: 'enqueue', reportId, pcm: pcm.buffer }, [pcm.buffer]);
    });
    this.enqueueChain = task.catch(() => undefined);
    return task;
  }

  /** 打断：清空全部未播缓冲（Worklet 在下一个渲染量子前生效，毫秒级）。
   *  传 reportId 表示按该次播报请求中止，播放线程会回一条同号回执。 */
  async clearPlayback(reportId?: number): Promise<void> {
    // Never invalidate a newer enqueue chain because an old interrupt arrived.
    if(reportId && reportId!==this.currentReport){
      window.lingxi?.reportEnded(reportId, 'idle');
      return;
    }
    this.currentReport=undefined;
    this.playbackGen++;
    if (!this.playbackNode) {
      // 没有播放节点就不可能还在播；如实回报没在播，而不是留一个悬空的中止请求。
      if (reportId) window.lingxi?.reportEnded(reportId, 'idle');
      return;
    }
    this.playbackNode.port.postMessage({ type: 'clear', reportId });
  }

  onEnergy(listener: (energy: number) => void): () => void {
    this.energyListeners.add(listener);
    return () => this.energyListeners.delete(listener);
  }

  dispose(): void {
    this.stopCapture();
    this.playbackNode?.disconnect();
    this.playbackNode = null;
    this.playbackReady = null;
    void this.playbackCtx?.close();
    this.playbackCtx = null;
    void this.captureCtx?.close();
    this.captureCtx = null;
    this.energyListeners.clear();
  }

  private ensurePlayback(): Promise<AudioWorkletNode> {
    if (this.playbackNode) return Promise.resolve(this.playbackNode);
    if (!this.playbackReady) {
      this.playbackReady = this.createPlayback().catch((err: unknown) => {
        this.playbackReady = null;
        throw err;
      });
    }
    return this.playbackReady;
  }

  private async createPlayback(): Promise<AudioWorkletNode> {
    let ctx: AudioContext;
    try {
      // 优先原生 24kHz 上下文（处理器内 ratio=1 不重采样）；不支持时退回设备采样率由 Worklet 插值
      ctx = new AudioContext({ sampleRate: PLAYBACK_SAMPLE_RATE });
    } catch {
      ctx = new AudioContext();
    }
    await ctx.audioWorklet.addModule(createPlaybackWorkletUrl());
    const node = new AudioWorkletNode(ctx, PLAYBACK_WORKLET_NAME, {
      numberOfInputs: 0,
      numberOfOutputs: 1,
      outputChannelCount: [1],
    });
    node.port.onmessage = (event: MessageEvent<{ rms: number; reportId?:number; stage?:'started'|'played'|'stopped' }>) => {
      const {reportId,stage}=event.data;
      if(reportId&&stage){
        if(stage==='played')setTimeout(()=>{
          if(this.currentReport===reportId)this.currentReport=undefined;
          window.lingxi?.reportEnded(reportId,stage);
        },Math.ceil(1000*(ctx.outputLatency||0)));
        else window.lingxi?.reportEnded(reportId,stage);
        return;
      }
      this.playbackEnergy = Math.min(1, event.data.rms);
      this.emitEnergy();
    };
    node.connect(ctx.destination);
    if (ctx.state === 'suspended') {
      await ctx.resume();
    }
    this.playbackCtx = ctx;
    this.playbackNode = node;
    return node;
  }

  private emitEnergy(): void {
    const raw = Math.max(this.captureEnergy, this.playbackEnergy);
    const energy = Number.isFinite(raw) ? Math.min(1, raw) : 0;
    this.energyListeners.forEach((listener) => listener(energy));
  }
}
