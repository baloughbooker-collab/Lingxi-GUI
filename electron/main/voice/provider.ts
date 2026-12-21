export interface RealtimeToolDefinition {
  name: string;
  description: string;
  parameters: Record<string, unknown>;
}

export type VadMode = 'semantic_vad' | 'server_vad' | 'manual';

export interface RealtimeSessionConfig {
  instructions: string;
  voice: string;
  tools: RealtimeToolDefinition[];
  vadMode: VadMode;
}

export interface RealtimeProviderEvents {
  audio_delta: (pcm24k: Buffer) => void;
  transcript: (role: 'user' | 'assistant', text: string, final: boolean, playbackAtStart?: number|null) => void;
  tool_call: (callId: string, name: string, args: Record<string, unknown>) => void;
  speech_started: () => void;
  response_done: () => void;
  disconnected: (reason?: string) => void;
  error: (err: Error) => void;
}

export interface RealtimeVoiceProvider {
  desktopBusy?:()=>boolean;
  awaitingVoiceTool?():boolean;
  acceptReadTurn?():void;
  readTransition?:()=>Promise<boolean>|undefined;
  playbackId?:()=>number|null;
  readonly id: string;
  connect(config: RealtimeSessionConfig): Promise<void>;
  disconnect(): Promise<void>;
  isConnected(): boolean;

  synthesizeReceipt?(text:string,signal:AbortSignal,context?:string):Promise<Buffer>;
  sendAudioChunk(pcm16kBase64: string): void;
  sendTextPrompt(text: string, options?: { triggerResponse?: boolean }): void;
  /** 用携带选区的新请求安全替换当前可能仍在生成的 server_vad 抢答，不假设 response.cancel 必成功；等待旧答超时时回调 onTimeout，绝不放行错答。 */
  replaceResponseWithText?(text: string, onTimeout?: () => void): void;
  /** 静默丢弃当前或即将到达的 server_vad 抢答（用于空选区本地拦截，不假设 cancel 必成功）。 */
  dropCurrentResponse?(): void;
  submitToolResult(callId: string, resultJson: string, speak?: boolean, instructions?: string): void;
  requestResponse?(): void;
  requestReadCorrection?(scope?: 'selection' | 'chat' | 'window', area?: string): void;
  updateTurnDetection?(vadMode: VadMode): void;
  commitAudioAndRespond?(): void;
  /** 只提交音频缓冲拿转写，绝不 response.create（口令结束蓄水池模式用）。 */
  commitAudioOnly?(): void;
  interrupt(): void;

  on<K extends keyof RealtimeProviderEvents>(event: K, cb: RealtimeProviderEvents[K]): this;
  off<K extends keyof RealtimeProviderEvents>(event: K, cb: RealtimeProviderEvents[K]): this;
}
