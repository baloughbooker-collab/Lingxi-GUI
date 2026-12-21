import {execFile} from 'node:child_process';
import fs from 'node:fs';
import {lstat,realpath} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

export type AppRow={Name:string;AppID:string;source:'start'|'install'|'shortcut'};

// Single PowerShell pass collects both StartApps and HKLM App Paths (halves process spawn cost).
const COMBINED_SCRIPT=`[Console]::OutputEncoding=[Text.Encoding]::UTF8
$s=@(Get-StartApps|ForEach-Object{[pscustomobject]@{Name=$_.Name;AppID=$_.AppID;source='start'}})
$i=@('HKLM:\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\App Paths\\*','HKLM:\\SOFTWARE\\WOW6432Node\\Microsoft\\Windows\\CurrentVersion\\App Paths\\*')|ForEach-Object{Get-ItemProperty $_ -ErrorAction SilentlyContinue}|Where-Object{$_.'(default)' -match '^[A-Za-z]:\\\\.+\\.exe$'}|ForEach-Object{$e=[string]$_.'(default)';[pscustomobject]@{Name=[IO.Path]::GetFileNameWithoutExtension($e);AppID=$e;source='install'}}
@($s+$i)|ConvertTo-Json -Compress`;

const CACHE_TTL=5*60*1000;
let cached:{rows:AppRow[];at:number}|undefined;
let inflight:Promise<AppRow[]>|undefined;

export async function verifiedInstall(label:string,exe:string){
  if(!/^[a-z]:\\/i.test(exe)||exe.slice(2).includes(':')||path.normalize(exe)!==exe||
     path.extname(exe).toLowerCase()!=='.exe'||path.parse(exe).name.toLowerCase()!==label.toLowerCase())return false;
  const safe=[process.env.ProgramFiles,process.env['ProgramFiles(x86)']].some(r=>{
    if(!r)return false; const rel=path.relative(r,exe); return !!rel&&!path.isAbsolute(rel)&&!rel.startsWith('..')&&rel.includes(path.sep);
  });
  if(!safe)return false;
  const meta=await lstat(exe).catch(()=>null);
  return !!meta?.isFile()&&!meta.isSymbolicLink()&&meta.size>0&&(await realpath(exe).catch(()=>'')).toLowerCase()===exe.toLowerCase();
}

function scanShortcuts():AppRow[]{
  const out:AppRow[]=[], seen=new Set<string>();
  const walk=(dir:string,d:number)=>{
    if(d>3)return;
    let items:fs.Dirent[]; try{items=fs.readdirSync(dir,{withFileTypes:true})}catch{return}
    for(const it of items){
      const full=path.join(dir,it.name);
      if(it.isDirectory()){walk(full,d+1);continue}
      if(!it.isFile()||!it.name.toLowerCase().endsWith('.lnk'))continue;
      const name=it.name.slice(0,-4).trim(), k=name.toLowerCase();
      if(name&&!seen.has(k)){seen.add(k);out.push({Name:name,AppID:full,source:'shortcut'})}
    }
  };
  for(const r of [path.join(os.homedir(),'Desktop'),path.join(process.env.PUBLIC||'C:\\Users\\Public','Desktop'),
    path.join(process.env.APPDATA||'','Microsoft','Windows','Start Menu','Programs'),
    path.join(process.env.PROGRAMDATA||'C:\\ProgramData','Microsoft','Windows','Start Menu','Programs')])if(r)walk(r,0);
  return out;
}

export async function installedApps(force=false):Promise<AppRow[]>{
  if(!force&&cached&&Date.now()-cached.at<CACHE_TTL)return cached.rows;
  if(!force&&inflight)return inflight;
  const job=(async()=>{
    const ps=path.join(process.env.SystemRoot||'C:\\Windows','System32','WindowsPowerShell','v1.0','powershell.exe');
    const raw=await new Promise<string>(res=>execFile(ps,['-NoProfile','-NonInteractive','-Command',COMBINED_SCRIPT],
      {encoding:'utf8',timeout:7000,windowsHide:true,maxBuffer:2*1024*1024},(_e,o)=>res(String(o||'').replace(/^\uFEFF/,'').trim())));
    let parsed:AppRow[]=[];
    try{const j=raw?JSON.parse(raw):[]; parsed=(Array.isArray(j)?j:[j]).filter((r:any)=>r&&typeof r.Name==='string'&&typeof r.AppID==='string')}catch{}
    const out:AppRow[]=[], seen=new Set<string>();
    const add=(r:AppRow)=>{const k=r.Name.toLowerCase()+'|'+r.source; if(!seen.has(k)){seen.add(k);out.push(r)}};
    for(const r of parsed){if(r.source==='start')add(r);else if(r.source==='install'&&await verifiedInstall(r.Name,r.AppID))add(r)}
    for(const sc of scanShortcuts())add(sc);
    cached={rows:out,at:Date.now()};
    return out;
  })().finally(()=>{inflight=undefined});
  inflight=job;
  return job;
}
