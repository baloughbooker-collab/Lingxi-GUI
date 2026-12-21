import fs from 'node:fs';
import path from 'node:path';
import type { TranscriptItem } from '../../../src/shared/types';

const MAX_STORED = 200;
const DEBOUNCE_MS = 400;

function isTranscriptItem(value: unknown): value is TranscriptItem {
  if (!value || typeof value !== 'object') return false;
  const item = value as Partial<TranscriptItem>;
  return (
    typeof item.id === 'string' &&
    typeof item.text === 'string' &&
    typeof item.timestamp === 'number' &&
    ['user', 'assistant', 'system', 'bot'].includes(String(item.role))
  );
}

/** 群聊记录落盘：只保留 final 条目，重启后恢复，避免「重启就看不到派单历史」。 */
export class TranscriptStore {
  private readonly filePath: string;
  private writeTimer: ReturnType<typeof setTimeout> | null = null;
  private pending: TranscriptItem[] | null = null;

  constructor(dataDir: string) {
    this.filePath = path.join(dataDir, 'transcripts.json');
  }

  load(limit = 60): TranscriptItem[] {
    try {
      const raw = JSON.parse(fs.readFileSync(this.filePath, 'utf-8')) as unknown;
      if (!Array.isArray(raw)) return [];
      return raw.filter(isTranscriptItem).filter((item) => item.final).slice(-limit);
    } catch {
      return [];
    }
  }

  save(items: TranscriptItem[]): void {
    this.pending = items.filter((item) => item.final).slice(-MAX_STORED);
    if (this.writeTimer) return;
    this.writeTimer = setTimeout(() => {
      this.writeTimer = null;
      this.flush();
    }, DEBOUNCE_MS);
  }

  flush(): void {
    const items = this.pending;
    this.pending = null;
    if (!items) return;
    try {
      fs.mkdirSync(path.dirname(this.filePath), { recursive: true });
      fs.writeFileSync(this.filePath, JSON.stringify(items), 'utf-8');
    } catch {
      // 磁盘不可写时静默跳过，群聊仍在本进程内可见
    }
  }

  dispose(): void {
    if (this.writeTimer) {
      clearTimeout(this.writeTimer);
      this.writeTimer = null;
    }
    this.flush();
  }
}
