/** 单次看板提醒，只接受完整的时间表达式。日期和钟点以电脑本地时区解释。 */
export interface ReviewTime {
  at: number;
  until?: number;
}

function numeric(text: string): number {
  const digits = text.replace(/[零〇一二两三四五六七八九]/g, c => String('零一二三四五六七八九'.indexOf(c === '两' ? '二' : c === '〇' ? '零' : c)));
  if (/^\d{1,3}$/.test(digits)) return Number(digits);
  const match = /^([1-9]?)十(\d?)$/.exec(digits);
  return match ? Number(match[1] || 1) * 10 + Number(match[2]) : NaN;
}

const clock = /^(凌晨|早上|早晨|上午|中午|下午|晚上|晚间)?([零〇一二两三四五六七八九十\d]{1,3})(?:[点时](?:(半|一刻|三刻)|([零〇一二两三四五六七八九十\d]{1,3})分?|整)?|:(\d{2}))$/;
function readClock(text: string, date: Date, inherited = '') {
  const hit = clock.exec(text);
  if (!hit) return null;
  const period = hit[1] || inherited;
  let hour = numeric(hit[2]);
  const minute = hit[3] ? ({ 半: 30, 一刻: 15, 三刻: 45 } as Record<string,number>)[hit[3]] : numeric(hit[4] || hit[5] || '0');
  if (!Number.isInteger(hour) || hour > 23 || !Number.isInteger(minute) || minute > 59) return null;
  // 单说“三点”无法区分凌晨和下午，要求补充；15:00 和 03:00 属于明确的 24 小时制。
  if (!period && hour >= 1 && hour <= 12 && !/^\d{2}:/.test(text)) return null;
  if (period) {
    if (period === '中午') {
      if (hour === 1 || hour === 2) hour += 12;
      if (hour < 11 || hour > 14) return null;
    } else if (['下午', '晚上', '晚间'].includes(period)) {
      if (hour === 0 || hour === 12) return null;
      if (hour < 12) hour += 12;
    } else {
      if (hour > 12) return null;
      if (hour === 12 && period === '凌晨') hour = 0;
    }
  }
  const value = new Date(date);
  value.setHours(hour, minute, 0, 0);
  if (value.getHours() !== hour || value.getMinutes() !== minute) return null;
  return { at: value.getTime(), period };
}

export function reviewTime(raw: string, now: number): ReviewTime | null {
  const value = raw.replace(/^(?:过|等|再过)/,'').replace(/(?:之间|这段时间|的时候|左右|钟)$/,(s)=>s==='钟'&&!/点钟$/.test(raw)?s:'')
    .replace(/(早上|上午|下午|晚上|明早|今晚|明晚)([一二三四五六七八九])([一二三四五六七八九])点$/,(_,period,a,b)=>period+a+'点到'+b+'点');
  const duration = /^(半|一刻|[零〇一二两三四五六七八九十\d]{1,3})(个半小时|个?小时|分钟|刻钟|钟)(?:之?后|以后)?$/.exec(value);
  if (duration) {
    const [, count, unit] = duration;
    if (count === '一刻') return unit === '钟' ? { at: now + 15 * 60000 } : null;
    if (unit === '钟' || (count === '半' && !['个小时','小时'].includes(unit))) return null;
    const n = count === '半' ? 0.5 : numeric(count);
    const mins = unit === '分钟' ? n : unit === '刻钟' ? n * 15 : n * 60 + (unit === '个半小时' ? 30 : 0);
    return mins > 0 && mins <= 7 * 1440 ? { at: now + mins * 60000 } : null;
  }
  const day = /^(今天|明天|后天|今晚|明晚|今早|明早)?(.+)$/.exec(value);
  if (!day) return null;
  const date = new Date(now);
  const label = day[1] ?? '';
  date.setDate(date.getDate() + (label.startsWith('明') ? 1 : label === '后天' ? 2 : 0));
  const period = label.endsWith('晚') ? '晚上' : label.endsWith('早') ? '早上' : '';
  const parts = day[2].split(/到|至|[-~～—]/);
  if (parts.length > 2) return null;
  if (parts.length === 2 && !/[点时:]/.test(parts[0]) && parts[1].includes('点')) parts[0] += '点';
  const start = readClock(parts[0], date, period);
  if (!start || start.at <= now) return null;
  if (parts.length === 1) return { at: start.at };
  const end = readClock(parts[1], date, start.period);
  return end && end.at > start.at ? { at: start.at, until: end.at } : null;
}

export function reviewLabel(time: ReviewTime): string {
  const d = new Date(time.at);
  const hm = (v: Date) => String(v.getHours()).padStart(2, '0') + ':' + String(v.getMinutes()).padStart(2, '0');
  return (d.getMonth() + 1) + '月' + d.getDate() + '日 ' + hm(d) +
    (time.until ? ' 到 ' + hm(new Date(time.until)) + ' 之间' : '');
}
