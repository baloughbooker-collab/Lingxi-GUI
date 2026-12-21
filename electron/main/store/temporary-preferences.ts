// Parse complete requests only. No inference from a model answer, quote or task description.
export const subjects = ['主脑建议', '沟通风格', '汇报', '播报', '语言'] as const;
export type Subject = typeof subjects[number];
type Change =
  | { action: 'set'; topic: Subject; value: string; expiresAt: number | null; campaign: boolean }
  | { action: 'date'; value?: string; expiresAt: number; correction:boolean }
  | { action: 'end'; topic?: Subject; value?: string; campaign?: boolean; expiresAt?:number }
  | { action: 'invalid' | 'list' };

export function subjectFor(s: string): Subject | undefined {
  if (/^(?:主脑建议|主脑偏好|主脑|选谁|谁带队|带队建议)$/.test(s)) return '主脑建议';
  if (/^(?:回复|回答|答复|说话|沟通|沟通风格|回复风格)$/.test(s)) return '沟通风格';
  if (s==='项目汇报') return '汇报';
  return subjects.find(k => k === s);
}
const formatter = new Intl.DateTimeFormat('zh-CN', {
  year:'numeric', month:'numeric', day:'numeric', hour:'2-digit', minute:'2-digit', hourCycle:'h23',
});
const calendar = new Intl.DateTimeFormat('zh-CN', {year:'numeric', month:'long', day:'numeric',weekday:'short'});
export const until = (at:number) => {
  const d=new Date(at);
  return d.getHours()===0 && d.getMinutes()===0 && d.getSeconds()===0 && d.getMilliseconds()===0
    ? calendar.format(at-1)+'结束时' : formatter.format(at);
};
const day = '[一二三四五六日天]';
const endpoint = '(?:今天|明天|后天|周末|月底|本月底|(?:本|这|下)?(?:周|星期)' + day +
  '|(?:[0-9]{4}年)?[0-9]{1,2}月[0-9]{1,2}[号日])';
const duration = '(?:接下来|未来)?(?:[0-9]{1,3}|[一二三四五六七八九十两]|半)(?:天|个?小时|分钟)';
const limit = '(?:今天|今晚|这周|本周|这星期|这个星期|本星期|这个月|本月|' + duration + '|(?:到|截至|截止到|直到)' + endpoint + '(?:为止)?)';
const prefix = new RegExp('^(' + limit + ')(.+)$');
const campaignDate = new RegExp('^(codex|反重力|antigravity|agy)?(?:的)?(?:这次)?(?:活动|优惠)(?:是)?(?:改到|改成|延期到|延长到|到|截至|截止到|直到)(' + endpoint + ')(?:为止|结束)?$');
const leader = (s?: string) => s && (s === 'codex' ? 'Codex' : '反重力');
function endTime(input:string, now:number) {
  // Calendar days include the stated day. Durations in hours/minutes are elapsed time.
  const d = new Date(now);
  const s = input.replace(/^(?:到|截至|截止到|直到|接下来|未来)/,'').replace(/为止$/,'');
  const after = (days:number) => new Date(d.getFullYear(),d.getMonth(),d.getDate()+days).getTime();
  if (/^(今天|今晚)$/.test(s)) return after(1);
  if (s==='明天' || s==='后天') return after(s==='明天'?2:3);
  const weekday = (d.getDay()+6)%7;
  if (/^(?:这周|本周|这星期|这个星期|本星期|周末)$/.test(s)) return after(7-weekday);
  if (/^(?:这个月|本月|本?月底)$/.test(s)) return new Date(d.getFullYear(),d.getMonth()+1,1).getTime();
  const week = /^(本|这|下)?(?:周|星期)([一二三四五六日天])$/.exec(s);
  if (week) {
    const offset = '一二三四五六日'.indexOf(week[2].replace('天','日')) - weekday;
    if (offset<0 && (week[1]==='本' || week[1]==='这')) return 0;
    return after(1 + offset + (week[1]==='下' || offset<0 ? 7 : 0));
  }
  const date = /^(?:(\d{4})年)?(\d{1,2})月(\d{1,2})[号日]$/.exec(s);
  if (date) {
    const [year,month,day] = [Number(date[1] || d.getFullYear()),Number(date[2])-1,Number(date[3])];
    const requested = new Date(year,month,day);
    if (requested.getFullYear()!==year || requested.getMonth()!==month || requested.getDate()!==day) return 0;
    return new Date(year,month,day+1).getTime();
  }
  const span = /^(\d+|[一二三四五六七八九十两半])(天|个?小时|分钟)$/.exec(s);
  if (!span) return 0;
  const n = span[1]==='半' ? .5 : Number(span[1]) || '零一二三四五六七八九十'.indexOf(span[1].replace('两','二'));
  if (n <= 0 || (n===.5 && !span[2].includes('小时'))) return 0;
  return span[2]==='天' ? after(n) : now+n*(span[2]==='分钟'?60000:3600000);
}

function choiceOf(body:string, named?:string) {
  const m=/^(?:请|我想|我们)?(?:多用(?:一下|点|用)?|优先(?:考虑|推荐|使用|用)?|尽量用|推荐|改用|优先建议|用)(codex|反重力|antigravity|agy|它)(?:带队|吧)?$/.exec(body);
  return m && leader(m[1]==='它'?named:m[1]);
}

export function parseTemporary(raw:string, now=Date.now()):Change|undefined {
  if (!raw || raw.length>120 || /[\r\n]/.test(raw)) return;
  const s = raw.normalize('NFKC').toLowerCase().replace(/[\s,]/g,'').replace(/[。!.]+$/,'')
    .replace(/^(?:灵犀|灵溪|灵夕|零犀|灵西|零息)/,'').replace(/^(?:请|麻烦你)?(?:帮我|给我)?(?:记一下|记住)?/,'');
  if (/^(?:查看|看看|看一下|查一下)(?:现在的|当前的)?临时偏好$/.test(s)) return {action:'list'};
  if (/^(?:取消|结束|撤销|清除)临时偏好$/.test(s)) return {action:'end'};
  const cancel = /^(?:(?:取消|结束|撤销)(?:这周的?|本周的?|今天的?|临时的?)|恢复原来的?)(主脑|回复|回答|汇报|沟通风格|语言|播报)(?:偏好|建议|方式|风格|约定)?$/.exec(s);
  if (cancel) {
    const period = /这周|本周|今天/.exec(s);
    return {action:'end',topic:subjectFor(cancel[1]),expiresAt:period ? endTime(period[0],now) : undefined};
  }
  const finish = /^(codex|反重力|antigravity|agy)?(?:的)?(?:这次)?(?:活动|优惠)(?:已经)?(?:结束了?|到期了?|没了)$/.exec(s);
  if (finish) return {action:'end',topic:'主脑建议',value:leader(finish[1]),campaign:true};
  // A subject and a date can arrive in one sentence, e.g. “Codex 活动到周五，多用它”.
  const combined = /^(.*(?:活动|优惠).+?)((?:多用|优先|尽量用|推荐|改用|用).+)$/.exec(s);
  const deadline = campaignDate.exec(combined?.[1] ?? s);
  if (deadline) {
    const expiresAt=endTime(deadline[2],now);
    if (expiresAt<=now) return {action:'invalid'};
    if (combined) {
      const intended=choiceOf(combined[2],deadline[1]);
      if (!intended) return;
      if (deadline[1] && leader(deadline[1])!==intended) return {action:'invalid'};
      return {action:'set',topic:'主脑建议',value:intended,expiresAt,campaign:true};
    }
    return {action:'date',value:leader(deadline[1]),expiresAt,correction:/改到|改成|延期到|延长到/.test(s)};
  }
  const timed = prefix.exec(s);
  const pending = /^(?:最近|近期|这阵子|这几天|这段时间|暂时|临时|活动期间|优惠期间)(.+)$/.exec(s);
  const body = timed?.[2] ?? pending?.[1] ?? s;
  const promotion = /^(codex|反重力|antigravity|agy)?(?:最近|现在)?(?:有活动|在打折|活动期间|有优惠|优惠期间)(.+)$/.exec(body);
  if (!timed && !pending && !promotion) return;
  const value=choiceOf(promotion?.[2] ?? body,promotion?.[1]);
  const expiresAt=timed ? endTime(timed[1],now) : null;
  if (value) {
    if ((expiresAt!==null && expiresAt<=now) || (promotion?.[1] && leader(promotion[1])!==value)) return {action:'invalid'};
    return {action:'set',topic:'主脑建议',value,expiresAt,campaign:!!promotion || /活动|优惠/.test(s)};
  }
  if (!timed) return;
  const style = /^(回复|答复|回答|说话|沟通|汇报|播报)(?:都|请|要)?(简短|简洁|简单|详细|精简|短|长|说重点|先说结论|先讲结论|先说结果|按时间顺序)(?:一些|一点|点|些)?$/.exec(body);
  const lang = /^(?:用(中文|英文|普通话)(?:回复|回答|交流|沟通)|(?:回复|回答|交流|沟通)用(中文|英文|普通话))$/.exec(body);
  if (!style && !lang) return;
  if (!expiresAt || expiresAt<=now) return {action:'invalid'};
  return {action:'set',topic:style ? subjectFor(style[1]) ?? '沟通风格' : '语言',value:body,expiresAt,campaign:false};
}
