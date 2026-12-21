import {lstat,readdir,realpath} from 'node:fs/promises';
import path from 'node:path';
import {DriverError} from './driver';

type Target={name:string;stem:string;kind:'text'|'folder'|'app';file:string};
const key=(s:string)=>s.normalize('NFKC').replace(/\s/g,'').toLowerCase();
const safeName=(s:string)=>s.length>0&&s.length<=90&&/^[\p{L}\p{N} _()（）·.-]+$/u.test(s)&&
  !s.startsWith('.')&&!/密码|令牌|私钥|助记词|验证码|凭据|秘钥|密钥|证书|secret|credential|token|password|api[-_ ]?key|\.env\b/i.test(s);
const drive=(s:string)=>s.replace(/^[a-z]盘/i,'盘');
const display=(t:Target)=>t.kind==='folder'?t.name+'文件夹':t.kind==='app'?t.stem+'应用':t.name;
export const titleKey=key;

// Only direct children of Electron's OS desktop. Never evaluate a shortcut,
// accept a path from the model, or put a directory listing in a prompt.
export async function resolveDesktop(root:string,query:string,confirmed=false){
  if(!root||!path.isAbsolute(root)||!safeName(query))throw new DriverError('桌面目标不明确，没有打开。');
  const dir=await realpath(root);
  const items:Target[]=[];
  const q=key(query);
  for(const entry of await readdir(dir,{withFileTypes:true})){
    const name=entry.name;
    if(entry.isSymbolicLink()||!safeName(name))continue;
    const ext=path.extname(name).toLowerCase();
    const kind=entry.isDirectory()?'folder':!entry.isFile()?null:ext==='.lnk'?'app':
      ['.txt','.md','.log','.csv','.json'].includes(ext)?'text':null;
    if(!kind)continue;
    const stem=kind==='folder'?name:name.slice(0,-ext.length);
    const file=path.join(dir,name);
    items.push({name,kind,stem,file});
  }
  const exact=items.filter(x=>key(x.name)===q||!confirmed&&key(x.stem)===q);
  if(exact.length>1)throw new DriverError('有多个同名目标。请说完整名称和扩展名。');
  if(!exact.length){
    if(!confirmed&&q.length>=2){
      const matches=items.filter(x=>key(x.stem).includes(q)||drive(key(x.stem))===drive(q));
      if(matches.length===1)return {suggest:matches[0].name,label:display(matches[0])};
      if(matches.length>1)throw new DriverError('桌面上有几个相似名称，请再说具体一点。');
    }
    throw new DriverError('没有找到同名的桌面文本、文件夹或应用。');
  }
  const target=exact[0];
  const meta=await lstat(target.file);
  if(meta.isSymbolicLink()||meta.isDirectory()!==(target.kind==='folder')||
     !meta.isDirectory()&&!meta.isFile()||key(await realpath(target.file))!==key(target.file)||
     target.kind==='text'&&meta.size>8*1024*1024)throw new DriverError('目标已变化或文件过大，未打开。');
  return {target};
}
