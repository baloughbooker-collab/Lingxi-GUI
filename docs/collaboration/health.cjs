'use strict'
const fs=require('node:fs')
const sources=['balance','limit','handoff','context','permission','gateway']
const valid=x=>Number.isSafeInteger(x)&&x>=0
function readHealth(file,now=Date.now()){
  const base={version:1,sampledAt:null,coverage:['dshDiagnostics','magpieQuota'],unobserved:['voice','mainBrain','ui','userAcceptance','jobCompletion']}
  try{
    if(fs.statSync(file).size>1024*1024)return {...base,quality:'oversize'}
    const s=JSON.parse(fs.readFileSync(file,'utf8').replace(/^\uFEFF/,''))
    const dict=x=>x&&typeof x==='object'&&!Array.isArray(x)
    if(!valid(s?.time)||!dict(s.counts)||!dict(s.groups)||!Array.isArray(s.errors))throw Error()
    if(s.time>now+10000)return {...base,quality:'clock'}
    base.sampledAt=s.time
    if(now-s.time>420000)return {...base,quality:'stale'}
    const counts={}
    for(const name of sources){
      const n=s.counts[name]??0
      if(!valid(n))throw Error()
      counts[name]=n
    }
    const quota={known:0,unknown:0,near:0,exhausted:0}
    for(const g of Object.values(s.groups)){
      if(![g.total,g.fresh,g.near,g.empty].every(valid)||g.fresh>g.total||g.near+g.empty>g.fresh)throw Error()
      quota.known+=g.fresh;quota.unknown+=g.total-g.fresh;quota.near+=g.near;quota.exhausted+=g.empty
    }
    const partial=s.errors.length||!quota.known||quota.unknown||s.watchers!==9
    return {...base,quality:partial?'partial':'fresh',counts,quota}
  }catch(e){return {...base,quality:e.code==='ENOENT'?'missing':'unreadable'}}
}
module.exports={readHealth}
if(require.main===module)console.log(JSON.stringify(readHealth(process.argv[2]),null,2))
