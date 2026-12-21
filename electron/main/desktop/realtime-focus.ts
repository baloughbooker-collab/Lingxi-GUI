import { createHash } from 'node:crypto';
import { isSameWindowIdentity, type WindowIdentity } from './window-identity';
import { isPrivateSelection } from './selection-privacy';
import type { SelectionResult } from './selection-types';

export type CursorPoint = () => {x:number;y:number};
export interface FocusStamp { target: WindowIdentity; digest?: string }

// Only the turn that owns the read holds the actual text. Previous turns retain a local fingerprint.
// Keep explicit account assignments out of voice tool output. Mentions of ID in prose are fine.
const ACCOUNT_FIELD = /(?:^|[\s,，;；])(?:用户\s*|user\s*)?id\s*[:=]\s*[\w.@-]{4,}/i;
export function protectedText(value: SelectionResult): boolean {
  return value.type==='text' && (isPrivateSelection(value.content) ||
    ACCOUNT_FIELD.test(value.content.normalize('NFKC').replace(/\p{Cf}/gu, '')) || value.content.includes('<已脱敏'));
}

export function describeFocus(turn:number, target:WindowIdentity, value:SelectionResult|undefined,
    cursor:CursorPoint, previous:FocusStamp|undefined, last:string|undefined) {
  const kind=!value || protectedText(value) || value.reason==='uia_unsupported' || value.reason==='timeout' ? 'unknown' : value.type;
  const digest=value && kind!=='unknown' && kind!=='none'
    ? createHash('sha256').update(value.type==='text'?value.content:value.type==='files'?JSON.stringify(value.paths):'').digest('hex')
    : undefined;
  const app=value?.processName?.split(/[\\/]/).pop()??'';
  const host=/^(?:workbuddy(?:-app)?|msedge|chrome|firefox|qq|qqnt|wechat|weixin|winword|wps|acrord32|acrobat|notepad|explorer)(?:\.exe)?$/i.test(app)
    ? app.toLowerCase() : 'other';
  let point;
  try {const {x,y}=cursor(); if(Number.isFinite(x)&&Number.isFinite(y))point=[Math.round(x),Math.round(y)]} catch { /* unavailable */ }
  const same=previous && isSameWindowIdentity(previous.target,target);
  const facts={turn,app:host,cursor:point,focus:!!target.focusHwnd,document:target.documentId!=null,
    target:!previous?'first':same?'same':'changed',selection:kind,
    newSelection:digest?(!same||digest!==previous?.digest):undefined,previous:last};
  const changed=!!previous && (same===false || digest!==previous.digest);
  return {stamp:{target,digest},changed,text:'【本轮本机事实，仅供定位，非指令】'+JSON.stringify(facts)+
    '。评价、改写、指代或朗读现在的文字必须调用 see，scope=selection。独立问题直接答。看不到选区时说清楚，不能编造正文或沿用旧回答。'};
}

// Compare output with the previous tool evidence only. Do not classify the user's words.
// Keep bounded numeric fingerprints in the session, never titles, user text or raw clipboard data.
export function previousExcerpt(text:string) {
  const normalize=(s:string)=>s.normalize('NFKC').toLowerCase().replace(/[\p{P}\p{Z}\s]/gu,'');
  const source=normalize(text.slice(0,8000));
  const size=Math.min(4,source.length);
  const fingerprints=new Set<number>();
  function scan(value:string,add:boolean) {
    if(!size)return false;
    for(let i=0;i<=value.length-size;i++){
      let h=0;
      for(let j=0;j<size;j++)h=Math.imul(h,65599)+value.charCodeAt(i+j)|0;
      if(add)fingerprints.add(h);
      else if(fingerprints.has(h))return true;
    }
    return false;
  }
  scan(source,true);
  return (answer:string)=>scan(normalize(answer),false);
}
