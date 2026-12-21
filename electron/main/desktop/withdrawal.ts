export type DesktopOperation='read'|'delete'|'open'|'copy'|'draft'|'control';
export const DELETE_QUESTION='已暂停删除。要继续请说“确认删除”，放弃请说“取消删除”。';

// A withdrawal refers to the active operation. Parse its parts independently:
// e.g. a deictic reference can come before or after the verb. Unconsumed
// words (reported speech, another object, playback etc.) are not commands.
const action:Partial<Record<DesktopOperation,RegExp>>={
  delete:/^(?:删除|删掉|删|移入回收站|移到回收站|丢进回收站)/,
  open:/^(?:打开|点开)/,
  copy:/^(?:复制|备份)/,
  draft:/^(?:写入|填写|填入|写|填)(?:微信)?(?:草稿)?/,
  read:/^(?:读取|朗读|读|看)/,
};
const stop=/^(?:(?:就)?当我没说(?:过)?|不要继续|撤回|取消|中止|停止|停下来|停一下|停下|停)/;
const negative=/^(?:别|不要|不用|不想|不)(?:再)?/;
const doubt=/^(?:等一下|等一等|等等|不确定|要不要|是不是|是否|还是|好不好|行不行|对吗|吗|么|吧|哪(?:一)?[个份些]?|什么|错了?|搞错)/;
const current=/^(?:刚才|刚刚|当前|这次|本次|这个|上一个|操作|请求|指令|任务)/;
const file=/^(?:选中|选的|这些|这份|文件|文档|它)/;
const filler=/^(?:帮我|给我|麻烦|请|我|你|现在|先|再|真的?|确定|确认|还|要|是|的|了|把|将|到底|一下)/;

export function withdrawal(raw:string,operation:DesktopOperation):'ignore'|'cancel'|'clarify' {
  let rest=raw.replace(/[，。！？、,.!?;；\s]/g,'').replace(/^(?:灵犀|灵溪|零犀|灵西|嗯|呃|那|现在)+/,'');
  if(!rest)return 'ignore';
  const isFile=operation==='delete'||operation==='open';
  if(isFile && /^(?:算了|不要|不用了)$/.test(rest))return 'cancel';
  if(/(?:别|不(?:用|要|想)?)(?:再)?(?:取消|撤回|停|中止)/.test(rest))return 'ignore';

  let stopped=false,negated=false,matched=false,referenced=false,uncertain=/[？?]/.test(raw);
  while(rest){
    const verb=action[operation]?.exec(rest)?.[0];
    let token:string|undefined;
    if(verb){matched=true;token=verb}
    else if((token=stop.exec(rest)?.[0]))stopped=true;
    else if((token=doubt.exec(rest)?.[0]))uncertain=true;
    else if((token=negative.exec(rest)?.[0]))negated=true;
    else if((token=current.exec(rest)?.[0]))referenced=true;
    else if(isFile && (token=file.exec(rest)?.[0]))referenced=true;
    else token=filler.exec(rest)?.[0];
    if(!token)return 'ignore';
    rest=rest.slice(token.length);
  }
  if(operation==='delete' && uncertain && (matched || (referenced && stopped)))return 'clarify';
  return stopped || (negated && matched) ? 'cancel' : 'ignore';
}
