import type { OrbVisualState, TranscriptItem } from '../shared/types';

export const STATE_LABELS: Record<OrbVisualState, string> = {
  STANDBY: '离线待机',
  LISTENING: '倾听中',
  SPEAKING: '语音播报',
  WORKING_SILENT: '任务跟进',
  AWAITING_APPROVAL: '待审批',
  ERROR: '异常',
};

const SPEAKER_LABELS: Record<TranscriptItem['role'], string> = {
  user: '你',
  assistant: '灵犀',
  system: '系统',
  bot: '任务',
};

export function speakerOf(item: TranscriptItem): string {
  if (item.role === 'bot') return item.source || '任务';
  return SPEAKER_LABELS[item.role];
}

/** 聊天记录的时间戳：今天只给时分，隔天才补上日期。 */
export function formatClock(timestamp: number): string {
  const date = new Date(timestamp);
  const pad = (value: number) => String(value).padStart(2, '0');
  const clock = `${pad(date.getHours())}:${pad(date.getMinutes())}`;
  const now = new Date();
  const sameDay =
    date.getFullYear() === now.getFullYear() &&
    date.getMonth() === now.getMonth() &&
    date.getDate() === now.getDate();
  return sameDay ? clock : `${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${clock}`;
}
