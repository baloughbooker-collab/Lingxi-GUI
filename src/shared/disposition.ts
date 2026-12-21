import type { DeskItem } from './types';
export function retired(item: DeskItem) {
  return (
    item.superseded || item.state === 'cancelled' || item.disposition === 'paused' || item.disposition === 'closed'
  );
}
export function needsDecision(item: DeskItem) {
  return (
    !retired(item) &&
    item.disposition !== 'accepted' &&
    ['verified', 'failed', 'interrupted', 'approval', 'stale', 'draft'].includes(item.state)
  );
}
export function boardStage(item: DeskItem) {
  if (retired(item)) return 'archived';
  if (item.disposition === 'accepted') return 'done';
  if (item.state === 'verified' || (item.state === 'failed' && item.preview) || item.disposition === 'partial')
    return 'review';
  return ['starting', 'running', 'approval'].includes(item.state) ? 'in_progress' : 'blocked';
}
export function decisionLabel(r: DeskItem) {
  if (r.superseded) return '历史版本';
  if (r.disposition === 'accepted') return '已验收';
  if (r.disposition === 'closed') return '已结束';
  if (r.disposition === 'paused') return '已暂停';
  if (r.disposition === 'partial') return '部分验收';
  if (r.state === 'verified' || (r.state === 'failed' && r.preview)) return '待你验收';
  return '';
}
