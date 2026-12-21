'use strict'
// No account or live network. Use a separate ledger for every case.
const fs=require('node:fs'),path=require('node:path'),os=require('node:os'),assert=require('node:assert/strict')
const test=require('node:test'),{EventEmitter}=require('events')
const src=require('esbuild').buildSync({entryPoints:['electron/main/voice/qwen-omni.ts'],platform:'node',format:'cjs',packages:'external',bundle:true,write:false}).outputFiles[0].text
const budgetSrc=require('esbuild').buildSync({entryPoints:['electron/main/voice/voice-budget.ts'],platform:'node',format:'cjs',packages:'external',bundle:true,write:false}).outputFiles[0].text
const bm={exports:{}};new Function('require','module','exports',budgetSrc)(require,bm,bm.exports)
const budgetApi=bm.exports
class Fake extends EventEmitter {
 static OPEN=1;static CLOSED=3;static sockets=0;
 constructor(){super();Fake.sockets++;this.readyState=1;queueMicrotask(()=>{this.emit('open');this.emit('message',JSON.stringify({type:'session.created',session:{id:'test'}}))})}
 send(t){if(JSON.parse(t).type==='session.update')queueMicrotask(()=>this.emit('message',JSON.stringify({type:'session.updated'})))}
 close(){this.readyState=3;queueMicrotask(()=>this.emit('close',1000,Buffer.alloc(0)))}
}
const m={exports:{}};new Function('require','module','exports',src)(x=>x==='ws'?Fake:require(x),m,m.exports)
const api=m.exports,settings={tools:[],instructions:'test',voice:'Tina',vadMode:'server_vad'}
const done=(p,id,n)=>p.handleServerMessage(JSON.stringify({type:'response.done',response:{id,status:'completed',usage:typeof n==='object'?n:{total_tokens:n}}}))
function run(name,fn){test(name,async t=>{
 const prev=process.env.LOCALAPPDATA,d=fs.mkdtempSync(path.join(os.tmpdir(),'lx-meter-'));process.env.LOCALAPPDATA=d
 const warnings=[],ps=[]
 function make(extra){const p=new api.QwenOmniRealtimeProvider({apiKey:'fixture',onBudgetPause:(s)=>warnings.push(s),...(extra||{})});p.on('error',()=>{});ps.push(p);return p}
 try{await fn(make,warnings,d)}finally{for(const p of ps)await p.disconnect();if(prev)process.env.LOCALAPPDATA=prev;else delete process.env.LOCALAPPDATA;fs.rmSync(d,{recursive:true,force:true})}
})}
run('carry existing v1 usage forward, warn once at 90% of four million',async(make,w,d)=>{
 const ledger=path.join(d,'LingxiVoiceBudget','v1')
 fs.mkdirSync(ledger,{recursive:true})
 fs.writeFileSync(path.join(ledger,'a'.repeat(64)+'-1904328.tokens'),'')
 const p=make();await p.connect(settings);done(p,'a',1695671);done(p,'a',1695671);assert(p.isConnected());assert.equal(w.length,0)
 done(p,'b',1);done(p,'b',1);assert(!p.isConnected());assert.equal(w.length,1);assert.match(w[0],/3,600,000 \/ 4,000,000 tokens.*90%/)
})
run('other client and restart respect shared pause before opening socket',async(make,w)=>{
 const a=make(),b=make();await a.connect(settings);await b.connect(settings);done(a,'x',1800000);assert(a.isConnected());done(b,'y',1800001)
 await new Promise(r=>setTimeout(r,680));assert(!a.isConnected()&&!b.isConnected());const was=Fake.sockets
 await assert.rejects(make().connect(settings));assert.equal(was,Fake.sockets)
})
run('one oversized reply, fallback input+output and no duplicate billing of details',async(make,w)=>{
 const p=make();await p.connect(settings);done(p,'a',{input_tokens:3599997,output_tokens:2,input_tokens_details:{text_tokens:850000}})
 assert(p.isConnected());done(p,'b',400002);assert(!p.isConnected());assert.match(w[0],/4,000,001/)
})
run('unmetered completed response pauses without guessing',async(make,w)=>{
 const p=make();await p.connect(settings);done(p,'a',{});assert(!p.isConnected());assert.equal(w.length,1)
})
run('audio and tool events are not extra charges; conversation continues below limit',async(make,w)=>{
 const p=make();await p.connect(settings);for(let i=0;i<32;i++)done(p,'ok'+i,{total_tokens:1234,input_tokens:1234,output_tokens:0})
 assert(p.isConnected());assert.equal(w.length,0)
})
run('raising custom limit dynamically unlocks paused ledger and enforces new 90% threshold',async(make,w,d)=>{
 const ledger=path.join(d,'LingxiVoiceBudget','v1')
 fs.mkdirSync(ledger,{recursive:true})
 fs.writeFileSync(path.join(ledger,'b'.repeat(64)+'-1802026.tokens'),'')
 let limit=2_000_000
 await assert.rejects(make({getBudgetLimit:()=>limit}).connect(settings))
 limit=5_000_000
 const p=make({getBudgetLimit:()=>limit});await p.connect(settings)
 assert(p.isConnected())
 done(p,'r1',2_697_973);assert(p.isConnected())
 done(p,'r2',1);assert(!p.isConnected());assert.match(w[w.length-1],/4,500,000 \/ 5,000,000 tokens.*90%/)
})
run('unlimited mode (limit=0) never pauses while still recording usage',async(make,w,d)=>{
 const ledger=path.join(d,'LingxiVoiceBudget','v1')
 fs.mkdirSync(ledger,{recursive:true})
 fs.writeFileSync(path.join(ledger,'c'.repeat(64)+'-2500000.tokens'),'')
 const p=make({getBudgetLimit:()=>0});await p.connect(settings)
 assert(p.isConnected())
 done(p,'u1',50000);assert(p.isConnected())
 done(p,'u2',{});assert(p.isConnected());assert.equal(w.length,0)
 assert.equal(budgetApi.voiceUsage(),2550000)
})
run('resetVoiceUsage clears only token receipts and unlocks immediately',async(make,w,d)=>{
 const ledger=path.join(d,'LingxiVoiceBudget','v1')
 fs.mkdirSync(ledger,{recursive:true})
 fs.writeFileSync(path.join(ledger,'d'.repeat(64)+'-3700000.tokens'),'')
 fs.writeFileSync(path.join(ledger,'keep.txt'),'note')
 await assert.rejects(make().connect(settings))
 const removed=budgetApi.resetVoiceUsage()
 assert.equal(removed,1)
 assert.equal(budgetApi.voiceUsage(),0)
 assert(fs.existsSync(path.join(ledger,'keep.txt')))
 const p=make();await p.connect(settings);assert(p.isConnected())
})
test('normalizeVoiceTokenLimit handles 0, positive integers, and invalid values safely',()=>{
 assert.equal(budgetApi.normalizeVoiceTokenLimit(0),0)
 assert.equal(budgetApi.normalizeVoiceTokenLimit(5000000),5000000)
 assert.equal(budgetApi.normalizeVoiceTokenLimit(12345.9),12345)
 assert.equal(budgetApi.normalizeVoiceTokenLimit(-1),budgetApi.VOICE_LIMIT)
 assert.equal(budgetApi.normalizeVoiceTokenLimit(NaN),budgetApi.VOICE_LIMIT)
 assert.equal(budgetApi.normalizeVoiceTokenLimit(undefined),budgetApi.VOICE_LIMIT)
 assert.equal(budgetApi.normalizeVoiceTokenLimit('5000'),budgetApi.VOICE_LIMIT)
 assert.equal(budgetApi.normalizeVoiceTokenLimit(1e25),budgetApi.VOICE_LIMIT)
})
// --- Property-Based Tests (deterministic seeded PRNG) ---
function rng(seed){let s=seed>>>0;return()=>{s=(Math.imul(1664525,s)+1013904223)>>>0;return s/4294967296}}
test('PBT-1: normalizeVoiceTokenLimit always returns non-negative safe integer',()=>{
 const r=rng(20261218), edges=[0,-0,-1,0.5,0.999,1,1.9,NaN,Infinity,-Infinity,null,undefined,'0','100',{},[],Number.MAX_SAFE_INTEGER,Number.MAX_SAFE_INTEGER+1,1e25]
 for(const x of edges){const out=budgetApi.normalizeVoiceTokenLimit(x);assert(Number.isSafeInteger(out)&&out>=0);if(x===0)assert.equal(out,0)}
 for(let i=0;i<200;i++){
  const x=(r()-0.3)*1e18, out=budgetApi.normalizeVoiceTokenLimit(x)
  assert(Number.isSafeInteger(out)&&out>=0)
  if(x>=1&&x<=Number.MAX_SAFE_INTEGER)assert.equal(out,Math.floor(x))
 }
})
test('PBT-2: voicePauseAt matches BigInt exact floor(n*90/100) without IEEE-754 overflow',()=>{
 const r=rng(90071992), edges=[1,2,9,10,11,99,100,101,2_000_000,Number.MAX_SAFE_INTEGER-99,Number.MAX_SAFE_INTEGER-1,Number.MAX_SAFE_INTEGER]
 for(const n of edges){
  const got=budgetApi.voicePauseAt(n), exact=Math.max(1,Number((BigInt(n)*90n)/100n))
  assert.equal(got,exact);assert(got>=1&&got<=n)
 }
 for(let i=0;i<200;i++){
  const n=Math.max(1,Math.floor(r()*Number.MAX_SAFE_INTEGER))
  const got=budgetApi.voicePauseAt(n), exact=Math.max(1,Number((BigInt(n)*90n)/100n))
  assert.equal(got,exact)
 }
})
run('PBT-3: ledger cache stays strictly consistent under duplicates and concurrent external writes',async(make,w,d)=>{
 const r=rng(424242), ledger=path.join(d,'LingxiVoiceBudget','v1')
 const p=make({getBudgetLimit:()=>0});await p.connect(settings)
 let expected=0
 for(let i=0;i<40;i++){
  const tok=1+Math.floor(r()*5000), id='id-'+(i%15)
  if(i<15)expected+=tok
  if(i%2===0)done(p,id,{total_tokens:tok})
  else done(p,id,{input_tokens:Math.floor(tok/2),output_tokens:tok-Math.floor(tok/2)})
  if(i%7===0){
   const extTok=1+Math.floor(r()*3000)
   const h=i.toString(16).padStart(64,'e')
   // Ensure filesystem mtime advances on external write
   const prevMtime=fs.statSync(ledger,{bigint:true}).mtimeNs
   fs.writeFileSync(path.join(ledger,h+'-'+extTok+'.tokens'),'')
   if(fs.statSync(ledger,{bigint:true}).mtimeNs===prevMtime){const now=new Date(Date.now()+1000);fs.utimesSync(ledger,now,now)}
   expected+=extTok
  }
  assert.equal(budgetApi.voiceUsage(),expected)
 }
 assert.equal(w.length,0)
})
run('PBT-4: resetVoiceUsage self-heals corrupt .tokens files while preserving non-token files',async(make,w,d)=>{
 const ledger=path.join(d,'LingxiVoiceBudget','v1');fs.mkdirSync(ledger,{recursive:true})
 fs.writeFileSync(path.join(ledger,'corrupt.tokens'),'')
 fs.writeFileSync(path.join(ledger,'a'.repeat(64)+'-99999999999999999999999.tokens'),'')
 fs.writeFileSync(path.join(ledger,'README.txt'),'keep')
 fs.writeFileSync(path.join(ledger,'meta.json'),'{}')
 assert.throws(()=>budgetApi.voiceUsage(),/invalid receipt/)
 await assert.rejects(make().connect(settings))
 assert.equal(budgetApi.resetVoiceUsage(),2)
 assert.equal(budgetApi.voiceUsage(),0)
 assert(fs.existsSync(path.join(ledger,'README.txt')))
 assert(fs.existsSync(path.join(ledger,'meta.json')))
 const p=make();await p.connect(settings);assert(p.isConnected())
})
