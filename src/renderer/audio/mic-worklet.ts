/**
 * 16kHz 麦克风采集 Worklet。
 * AudioWorkletProcessor 只能以脚本形式加载：这里把处理器源码导出为字符串，
 * 由 Blob URL 注入（http:// 开发态与 file:// 打包态都不涉及路径与跨域）。
 */
export const MIC_WORKLET_NAME = 'lingxi-mic-processor';
export const MIC_SAMPLE_RATE = 16000;
/** 每包 20ms = 320 采样 */
const MIC_CHUNK_SAMPLES = 320;

const MIC_PROCESSOR_SOURCE = `
class LingxiMicProcessor extends AudioWorkletProcessor {
  constructor() {
    super();
    this.ratio = sampleRate / ${MIC_SAMPLE_RATE};
    this.frameBase = 0;   // input[0] 对应的绝对输入帧序号
    this.nextT = 0;       // 下一个输出采样在输入流中的绝对位置
    this.chunk = new Int16Array(${MIC_CHUNK_SAMPLES});
    this.filled = 0;
    this.sumSq = 0;
    this.last = 0;      // 上一块的最后一个输入采样
  }
  process(inputs) {
    const input = inputs[0] && inputs[0][0];
    const end = this.frameBase + (input ? input.length : 0);
    if (input) {
      // 线性插值降采样：每 ratio 个输入帧取一个输出采样；
      // 条件保证 floor(nextT)+1 落在当前块内，floor(nextT) 最低为 -1（由 this.last 兜底）
      while (this.nextT < end - 1) {
        const i0 = Math.floor(this.nextT) - this.frameBase;
        const frac = this.nextT - Math.floor(this.nextT);
        // i0 可能为 -1（读指针落在上一块最后一个采样上），用暂存的末采样插值
        const a = i0 < 0 ? this.last : input[i0];
        const s = a * (1 - frac) + input[i0 + 1] * frac;
        this.sumSq += s * s;
        this.chunk[this.filled++] = Math.max(-32768, Math.min(32767, Math.round(s * 32767)));
        this.nextT += this.ratio;
        if (this.filled === this.chunk.length) {
          const pcm = this.chunk.slice();
          this.port.postMessage(
            { pcm: pcm.buffer, rms: Math.sqrt(this.sumSq / this.filled) },
            [pcm.buffer],
          );
          this.filled = 0;
          this.sumSq = 0;
        }
      }
    }
    if (input && input.length > 0) {
      this.last = input[input.length - 1];
    }
    this.frameBase = end;
    return true;
  }
}
registerProcessor('${MIC_WORKLET_NAME}', LingxiMicProcessor);
`;

let cachedUrl: string | null = null;

/** 返回处理器脚本的 Blob URL（同一页面复用）。 */
export function createMicWorkletUrl(): string {
  if (!cachedUrl) {
    cachedUrl = URL.createObjectURL(new Blob([MIC_PROCESSOR_SOURCE], { type: 'application/javascript' }));
  }
  return cachedUrl;
}
