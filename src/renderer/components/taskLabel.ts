import type { DeskItem } from '../../shared/types';
export const taskTitle = (r: DeskItem) => {
  const raw = r.title
    .replace(/^(?:灵犀[，, ]*)?(?:请)?(?:帮我|给我)?(?:做|设计|开发|创建|制作|搭建)(?:一个|个)?/, '')
    .split(/[。！？\n]|[，,]\s*(?:我在|做好|完成|做完|请|就|只要)/)[0]
    .trim();
  const parts = raw.split(/[，,]/);
  return (parts[1]?.includes(parts[0]) ? parts[1].replace(/^首页(.+首页)$/, '$1') : raw) || r.title;
};
export const taskSummary = (r: DeskItem) =>
  r.disposition === 'paused'
    ? '已暂停跟进，可随时重新打开。'
    : r.disposition === 'closed'
      ? '已结束跟进，记录保留在归档中。'
      : r.disposition === 'accepted'
        ? '你已确认这一版。' + (r.decisionNote || '')
        : r.disposition === 'partial'
          ? '已认可 ' + r.acceptedParts?.join('、') + '。待处理 ' + r.remaining
          : r.state === 'failed' && r.preview
            ? '可先试用。' +
              (r.message
                .match(/未能证实「(.+?)」/)?.[1]
                ?.replace(/[。.]$/, '')
                ?.replace(/^(.+)$/, '还需核对「$1」。') ?? '部分检查未通过，详情见报告。')
            : r.message.replace(/^验收通过 · /, '');
