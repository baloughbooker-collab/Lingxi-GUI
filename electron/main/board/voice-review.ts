import fs from 'node:fs';
import path from 'node:path';
import { reviewLabel, reviewTime, type ReviewTime } from './review-time';

interface Reminder extends ReviewTime {
  cardId: string | null;
}
export interface ReviewReply {
  ok: boolean;
  message: string;
}
interface ReviewHooks {
  visible: () => boolean;
  present?: (cardId: string | null, mode: 'preview' | 'report' | 'board') => ReviewReply;
  show: (cardId: string | null) => boolean;
  hide: () => void;
  notify: (cardId: string | null) => void;
  note: (message: string) => void;
  now?: () => number;
}

function validReminder(r: Reminder): boolean {
  return (
    !!r &&
    (r.cardId === null || typeof r.cardId === 'string') &&
    Number.isSafeInteger(r.at) &&
    (r.until === undefined || (Number.isSafeInteger(r.until) && r.until > r.at))
  );
}

// 只匹配整句话，不对“帮我写一个打开看板的按钮”等开发需求做关键字截断。
const show =
  /^(?:现在)?(?:我想看看|我想看一下|我想看下|让我看看|让我看一下|再?给我看看|给我看一下|我现在有空了|(?:我想|我要|给我|让我|帮我)?再?(?:打开|调出|展开|看看|看一下|看下|看)(?:一下)?(?:刚才的|刚刚的|那个|这个|下)?(?:任务看板|看板|结果|成果|完整报告|报告|卡片|弹窗))$/;
const hidePhrases = [
  /^我?(?:现在|这会儿|这会)?(?:还|正在|正|有点|很|比较)?(?:在忙|忙着|忙|没空)/,
  /^我?先?(?:别弹了?|不看了?|不用看了?|不看这个|别打开看板|不要打开看板)/,
  /^我?(?:晚点儿?|稍后|回头|等会儿?|过会儿?|等一下|等下|一会儿?|待会儿?|等我忙完)(?:再看|再说)/,
  /^(?:等我一下|等一下|等我(?=我|现在|在忙))/,
  /^先?(?:给我|帮我)?先?把?(?:这个|那个)?(?:任务看板|看板|窗口|弹窗|卡片|它)?先?(?:收起来|收起|关掉|关闭|隐藏)(?:一下|来)?(?:看板|弹窗|卡片)?/,
];
const remind = /再?(?:提醒我一下|提醒我|通知我|叫我|告诉我|喊我|提醒一下我|跟我说一声)/;
const cancel =
  /^(?:取消(?:刚才的|这个|这条|那个)?(?:看板|结果)?提醒|(?:不用|不要|别|不用再|不要再|别再)(?:提醒我|叫我|通知我)(?:了)?)$/;
const timeWords =
  /^[0123456789零〇一二两三四五六七八九十今天明后早上晚间午下凌晨个分秒钟刻小时点半之以再过到至左右的候段这整:~～—-]*$/;

function normalize(text: string) {
  return text
    .normalize('NFKC')
    .replace(/[\s，、,。!！?？~.]+$/g, '')
    .replace(/[\s，、,。!！?？]+/g, '')
    .replace(/^(?:嗯|好的|好|行)?(?:灵犀|灵溪)?(?:麻烦你|请你|请)?/, '')
    .replace(/(?:吧|啊|呀|哈|啦)$/, '')
    .replace(/^(?:等我|等等|等一下)(?:等我)?(?=我现在|我在忙)/, '')
    .replace(/^(我现在在忙|我在忙)(?:我现在|我)?在忙/, '$1')
    .replace(/收起来收起来/g, '收起来')
    .replace(/晚点再看(?:然后|你就)?(?:帮我|给我)?(?:把它)?收起来/, '晚点再看')
    .replace(/([点时分后])再跟我说(?:一下|一声)?$/, '$1提醒我');
}

/** 提醒文件只保存时间和卡片编号。每个结果最多一个单次提醒，改期替换同一条。 */
export class VoiceReview {
  private readonly file: string;
  private readonly now: () => number;
  private queue: Reminder[] = [];
  private timer?: ReturnType<typeof setTimeout>;
  private context?: { id: string | null; expires: number };
  private putAway: string | null = null;
  private awaiting?: { id: string | null; expires: number };
  private invalidFile = false;

  constructor(
    dir: string,
    private hooks: ReviewHooks,
  ) {
    this.file = path.join(dir, 'board-reminders.json');
    this.now = hooks.now ?? Date.now;
    try {
      if (fs.existsSync(this.file)) {
        const rows = JSON.parse(fs.readFileSync(this.file, 'utf8'));
        if (!Array.isArray(rows) || !rows.every(validReminder)) throw Error('invalid reminders');
        this.queue = rows;
      }
    } catch {
      this.invalidFile = true;
      hooks.note('无法读取看板提醒，原文件已保留。');
    }
    this.checkDue();
  }

  focus(id: string | null): void {
    this.context = { id, expires: this.now() + 10 * 60000 };
    this.putAway = null;
    this.awaiting = undefined;
  }

  choosingTime(): boolean {
    return !!this.awaiting && this.awaiting.expires > this.now();
  }

  resultArrived(id: string | null): void {
    // 用户正在给上一条补充时间，或者正在查看一张卡时，新完成的任务不能抢走指代。
    if (this.awaiting && this.awaiting.expires > this.now()) return;
    if (this.context?.id && this.hooks.visible()) return;
    this.focus(id);
  }

  retire(ids: string[]){
    const keys=new Set(ids);
    if(this.context?.id&&keys.has(this.context.id))this.context=undefined;
    if(this.awaiting?.id&&keys.has(this.awaiting.id))this.awaiting=undefined;
    if(this.putAway&&keys.has(this.putAway))this.putAway=null;
    const keep=this.queue.filter(r=>!r.cardId||!keys.has(r.cardId));
    if(keep.length!==this.queue.length){
      try{this.save(keep)}catch{this.queue=keep;this.hooks.note('提醒记录更新失败，已在本次运行停止提醒。')}
      this.arm();
    }
  }
  private save(next: Reminder[]) {
    if (this.invalidFile) throw Error('invalid reminders');
    fs.writeFileSync(this.file + '.tmp', JSON.stringify(next), 'utf8');
    fs.renameSync(this.file + '.tmp', this.file);
    this.queue = next;
  }

  dispose(): void {
    clearTimeout(this.timer);
    this.timer = undefined;
  }

  private arm(): void {
    this.dispose();
    if (!this.queue.length) return;
    const at = Math.min(...this.queue.map((r) => r.at));
    this.timer = setTimeout(() => this.checkDue(), Math.max(0, Math.min(at - this.now(), 86400000)));
    this.timer.unref();
  }

  checkDue(): void {
    const now = this.now();
    const due = this.queue.filter((r) => r.at <= now);
    if (!due.length) {
      this.arm();
      return;
    }
    try {
      this.save(this.queue.filter((r) => r.at > now));
    } catch {
      this.dispose();
      this.hooks.note('无法更新看板提醒记录，稍后重试。');
      this.timer = setTimeout(() => this.checkDue(), 60000);
      this.timer.unref();
      return;
    }
    this.arm();
    for (const r of due) {
      if (now >= (r.until ?? r.at + 3600000)) {
        this.hooks.note('错过了 ' + reviewLabel(r) + ' 的看板提醒，未补播。');
        continue;
      }
      this.focus(r.cardId);
      this.hooks.notify(r.cardId);
    }
  }

  handle(text: string): ReviewReply | null {
    const now = this.now();
    const value = normalize(text);
    if (!value || value.length > 100) return null;
    const pending = this.awaiting && this.awaiting.expires > now ? this.awaiting : undefined;
    const recent = this.context && (this.context.expires > now || this.hooks.visible()) ? this.context : undefined;
    const active = !!recent || !!pending || this.hooks.visible();
    let target = pending ? pending.id : (recent?.id ?? null);
    const answer = (message: string, ok = true) => ({ ok, message });
    if (
      /^(?:我想|给我|让我|帮我|我要|现在)?(?:打开|展示|看|看看|看一下|看下)(?:一下)?(?:刚才的|这个|那个|实际|最终|商城)?(?:成品|试用版|预览|效果|界面|页面|网页|效果图|运行效果|交付画面|商城首页)$/.test(
        value,
      ) ||
      show.test(value) ||
      /^(?:再把它打开|再打开看看|我忙完了|现在有空了)$/.test(value)
    ) {
      if (/(?:有空了|忙完了|再把它打开|再打开看看)$/.test(value) && !active && !this.putAway) return null;
      if (!pending && !recent) target = this.putAway;
      if (this.hooks.present) {
        this.awaiting = undefined;
        const mode = /看板$/.test(value) ? 'board' : /(?:报告|卡片)$/.test(value) ? 'report' : 'preview';
        return this.hooks.present(target, mode);
      }
      const found = this.hooks.show(target);
      this.focus(found ? target : null);
      return answer(found ? '看板打开了。' : '原来的卡片找不到了，已打开看板。');
    }
    if (cancel.test(value)) {
      this.awaiting = undefined;
      if (!this.queue.length) return answer('没有待提醒的看板任务。');
      if (!recent && !pending) {
        if (this.queue.length !== 1) return answer('有几条提醒，请先打开要取消的看板卡片。', false);
        target = this.queue[0].cardId;
      }
      const left = this.queue.filter((r) => r.cardId !== target);
      if (left.length === this.queue.length) return answer('这项没有待办提醒。');
      try {
        this.save(left);
      } catch {
        return answer('取消没保存，原提醒仍在。', false);
      }
      this.arm();
      return answer('这次看板提醒已取消，工作不受影响。');
    }

    let rest = value;
    let closing = false;
    // 一句话里可能先说“现在忙”，再说“先收起来，半小时后叫我”。
    for (;;) {
      const part = hidePhrases.map((re) => re.exec(rest)).find(Boolean);
      if (!part) break;
      closing = true;
      rest = rest.slice(part[0].length);
    }
    const reschedule = /^(?:改到|改成|换到|推迟到)/.exec(rest);
    if (reschedule) rest = rest.slice(reschedule[0].length);
    const requested = remind.test(rest);
    rest = rest
      .replace(remind, '')
      .replace(/^(?:晚点儿?|稍后|等会儿?|过会儿?|待会儿?|一会儿?|等我忙完)/, '')
      .replace(/(?:刚才的|刚刚的|这个|那个)?(?:任务看板|看板|结果|成果|报告|卡片)$/, '')
      .replace(/(?:再看看|再看|再说|再给我看|看看|看一下|看)$/, '');
    if (!closing && !requested && !pending && !reschedule) return null;
    if (!timeWords.test(rest) || (/(?:不要|不用|别|取消)/.test(value) && requested)) return null;
    if (!active && !pending && !/(?:看板|成果|结果|弹窗|卡片|报告)/.test(value) && !reschedule) return null;
    if (reschedule && !pending && !this.queue.some((r) => r.cardId === target)) {
      if (!this.queue.length && !requested) return null;
      if (recent || this.queue.length !== 1) return answer('请先打开你想改时间的那张卡。', false);
      target = this.queue[0].cardId;
    }
    if (closing) {
      this.putAway = target;
      this.hooks.hide();
    }
    const prefix = closing ? '收好了。' : '';
    if (!rest && closing && !requested && !reschedule) {
      this.awaiting = { id: target, expires: now + 90000 };
      return answer(prefix + (this.queue.some((r) => r.cardId === target) ? '原提醒时间不变。' : '想看时叫我。'));
    }
    const time = reviewTime(rest, now);
    if (!time) {
      if (!requested && !reschedule && !closing && !/[点时分:]/.test(rest)) return null;
      this.awaiting = { id: target, expires: now + 90000 };
      return answer(prefix + '想让我几点提醒你？比如明天下午三点。', false);
    }
    try {
      this.save([...this.queue.filter((r) => r.cardId !== target), { cardId: target, ...time }]);
    } catch {
      return answer(prefix + '提醒没保存成功，请稍后再试。', false);
    }
    if (!closing) this.hooks.hide();
    this.focus(target);
    this.arm();
    return answer(prefix + reviewLabel(time) + '提醒你看结果' + (time.until ? '，优先在开始时提醒一次。' : '。'));
  }
}
