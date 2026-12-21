/**
 * 24kHz 流式播放 Worklet：24kHz / Int16 单声道分块入环形队列，按设备采样率线性插值输出。
 * 收到 clear 消息即清空全部未播缓冲（打断）；缓冲不足时输出静音并做淡入，避免爆音。
 * 通过 Blob URL 加载，开发态与打包态路径一致。
 */
export const PLAYBACK_WORKLET_NAME = 'lingxi-playback-processor';
export const PLAYBACK_SAMPLE_RATE = 24000;
/** 环形队列上限：45 秒，允许一次送入完整的本机播报 */
const RING_SECONDS = 45;

const PLAYBACK_PROCESSOR_SOURCE = `
class LingxiPlaybackProcessor extends AudioWorkletProcessor {
  constructor() {
    super();
    this.cap = ${PLAYBACK_SAMPLE_RATE} * ${RING_SECONDS};
    this.buf = new Int16Array(this.cap);
    this.w = 0;
    this.r = 0;
    this.ratio = ${PLAYBACK_SAMPLE_RATE} / sampleRate;
    this.nextT = 0;      // 下一个输出采样在未播缓冲中的位置（以 24k 采样为单位）
    this.blocks = 0;
    this.sumSq = 0;
    this.count = 0;
    this.fade = 0;
    this.port.onmessage = (e) => {
      const data = e.data || {};
      if (data.type === 'clear') {
        // 带编号的中止请求必须回一条同号回执：确实还有未播内容才报 stopped，
        // 已经播完就报 played；不是这次播报的编号就什么都不报，别替别人下结论。
        const id = data.reportId;
        if (id && this.reportId !== id) {
          if(!this.reportId&&this.lastPlayed!==id)this.port.postMessage({reportId:id,stage:'idle'});
          return;
        }
        if (id) {
          const stage = !this.started ? 'idle' : this.readable() > 1 ? 'stopped' : 'played';
          this.port.postMessage({reportId:id,stage});
        }
        this.reportId = undefined;
        this.w = 0;
        this.r = 0;
        this.nextT = 0;
        this.fade = 0;   // 下一段音频重新淡入，避免打断后爆音
        return;
      }
      if (data.type === 'enqueue' && data.pcm) {
        if (data.reportId) {
          this.reportId = data.reportId;
          this.started = false;
        }
        const pcm = new Int16Array(data.pcm);
        for (let i = 0; i < pcm.length; i++) {
          this.buf[this.w] = pcm[i];
          this.w = (this.w + 1) % this.cap;
          if (this.w === this.r) this.r = (this.r + 1) % this.cap; // 队列满：丢最旧的一帧
        }
      }
    };
  }
  readable() {
    return (this.w - this.r + this.cap) % this.cap;
  }
  at(idx) {
    return this.buf[(this.r + idx) % this.cap] / 32768;
  }
  process(inputs, outputs) {
    const out = outputs[0][0];
    let silent = true;
    let underrun = false;
    for (let i = 0; i < out.length; i++) {
      const i0 = Math.floor(this.nextT);
      if (i0 + 1 < this.readable()) {
        const frac = this.nextT - i0;
        let s = this.at(i0) * (1 - frac) + this.at(i0 + 1) * frac;
        this.nextT += this.ratio;
        silent = false;
        // 缺包后重新有数据：32 采样淡入防爆音
        if (this.fade < 32) {
          s *= this.fade / 32;
          this.fade++;
        }
        out[i] = s;
        this.sumSq += s * s;
        this.count++;
      } else {
        // 缓冲耗尽：后续采样保持静音(0)，但保留已推进的 nextT 让 r 正常消费，避免重复播放卡顿
        out[i] = 0;
        this.count++;
        underrun = true;
      }
    }
    const consumed = Math.min(this.readable(), Math.floor(this.nextT));
    this.r = (this.r + consumed) % this.cap;
    if (underrun) {
      this.nextT = 0;
      this.fade = 0;
    } else {
      this.nextT -= consumed;
    }
    if (this.reportId && !silent && !this.started) {
      this.started = true;
      this.port.postMessage({reportId:this.reportId,stage:'started'});
    }
    if (this.reportId && this.started && this.readable() <= 1) {
      this.lastPlayed=this.reportId;
      this.port.postMessage({reportId:this.reportId,stage:'played'});
      this.reportId = undefined;
      this.r = this.w;
      this.nextT = 0;
    }
    if (silent) this.fade = 0;
    this.blocks++;
    if (this.blocks % 4 === 0) {
      this.port.postMessage({ rms: Math.sqrt(this.sumSq / this.count) });
      this.sumSq = 0;
      this.count = 0;
    }
    return true;
  }
}
registerProcessor('${PLAYBACK_WORKLET_NAME}', LingxiPlaybackProcessor);
`;

let cachedUrl: string | null = null;

/** 返回处理器脚本的 Blob URL（同一页面复用）。 */
export function createPlaybackWorkletUrl(): string {
  if (!cachedUrl) {
    cachedUrl = URL.createObjectURL(
      new Blob([PLAYBACK_PROCESSOR_SOURCE], { type: 'application/javascript' }),
    );
  }
  return cachedUrl;
}
