import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {groupReply} from './dsh-group-reply.mjs';

const group={id:'g',busy:false,working:[],members:[{name:'A',id:'a'}]};
const run={runId:'demo',target:{kind:'group',id:'g'},sessionId:'s',status:'completed',
  createdAt:new Date(10).toISOString(),finishedAt:new Date(30).toISOString(),output:{text:''}};
const user={kind:'user',text:'@A test',sessionId:'s',time:12,turn:20,id:'100'};
const post={kind:'bot',botId:'a',name:'A',messageId:'post:5',id:'102',time:100,sessionId:'s',turn:21,text:'response'};
const line={...post,id:'101',turn:20,messageId:'line:4',text:'progress'};
const page={groupId:'g',running:false,speaking:null,items:[user,line,post]};
const bad=[
  [{busy:true}], [{working:[{}]}], [{busy:undefined}], [{members:[]}],
  [{},{running:true}], [{},{speaking:'A'}], [{},{groupId:'other'}],
  [{},{items:[]}], [{},{items:[user,line]}], [{},{items:[post]}],
  [{},{items:[user,{...user,time:55},post]}], [{},{items:[user,post,post]}],
  [{},{items:[{...user,time:6},post]}], [{},{items:[user,user,post]}],
  ...[{name:'B'},{botId:'b'},{turn:20},{turn:23},{text:' '},{sessionId:'old'},
      {messageId:'line:8'},{time:9}].map(delta=>[{}, {items:[user,{...post,...delta}]}])
];
for(const [g,p] of bad)assert.equal(groupReply(run,{...group,...g},{...page,...p}),undefined);
assert.equal(groupReply(run,group,page).replyMessage,'102');
assert.equal(groupReply(run,group,{...page,items:[...page.items,{...user,time:124}]}).replyMessage,'102');

// Only the child process has a mock fetch. No socket, real credentials or live dispatch.
const complete={...run,output:{truncated:false,text:'A: response',messages:[{botId:'a',name:'A',time:22,text:'response'}]}};
const match={...line,text:'response',time:22};
const inline={...page,items:[user,match]};
assert.equal(groupReply(complete,group,inline)?.status,'run_output_review');
assert.equal(groupReply(complete,group,{...inline,items:[user,match,post]}).status,'reply_received');
for(const delta of [{text:'other'},{time:23},{turn:21},{name:'B'},{sessionId:'old'},{botId:'b'}])
  assert.equal(groupReply(complete,group,{...inline,items:[user,{...match,...delta}]}),undefined);
for(const items of [[user,match,match],[user,match,line],[user,{...user,time:50},match]])
  assert.equal(groupReply(complete,group,{...inline,items}),undefined);
for(const delta of [{truncated:true},{messages:[]},{text:'other'}])
  assert.equal(groupReply({...complete,output:{...complete.output,...delta}},group,inline),undefined);

function simulate(variant){
  const init='const {variant,run,group,page}='+JSON.stringify({variant,run:variant==='direct'?complete:run,group,page:variant==='direct'?inline:page})+';\n'+
  '('+function(){
    let n=0, now=10000;
    Date.now=()=>now;
    globalThis.setTimeout=(cb,ms)=>{now+=ms;queueMicrotask(cb)};
    globalThis.fetch=async (url,options)=>{
      if(options.method && options.method!=='GET')process.exit(100);
      if(url.endsWith('/runs/demo'))return Response.json({...run,status:variant==='failed'?'failed':run.status});
      if(url.endsWith('/groups/g')){
        n++;
        if(n===1)throw Error('offline');
        return Response.json({...group,busy:n===2})
      }
      if(url.endsWith('/groups/g/messages?limit=50'))return Response.json({...page,
        items:n===3||variant==='empty'?page.items.slice(0,2):page.items});
      process.exit(101);
    };
  }.toString()+')();';
  return spawnSync(process.execPath,['--import','data:text/javascript;base64,'+Buffer.from(init).toString('base64'),
    'scripts/dsh-wait-run.mjs','demo','--timeout=30'],{encoding:'utf8',timeout:8000,windowsHide:true,
    env:{...process.env,DS_BOT_API_ENDPOINT:'http://127.0.0.1:1',DS_BOT_API_TOKEN:'test-only'}});
}
const delivered=simulate('late');
const direct=simulate('direct');
assert.equal(direct.status,2,direct.stderr);
assert.match(direct.stderr,/待复核.*run_output_review/);
assert.doesNotMatch(direct.stdout,/DONE|REPLY/);
assert.equal(delivered.status,0,delivered.stderr);
assert.match(delivered.stdout,/REPLY .*reply_received.*response/);
assert.doesNotMatch(delivered.stdout,/DONE|progress/);
for(const mode of ['empty','failed']){
  const missed=simulate(mode);
  assert.equal(missed.status,1,missed.stderr);
  assert.doesNotMatch(missed.stdout,/DONE|REPLY/);
  assert.match(missed.stderr,mode==='empty'?/Unconfirmed.*Do not resend/:/demo: failed/);
}
console.log('PASS',bad.length,'reject + 2 correlated + 14 direct-result checks + 4 CLI offline (late/direct/empty/failed)');

const emptyRun={...run,output:{text:'',messages:[],truncated:false}}
const arrived={...line,time:230,text:'late analysis'}
const late=items=>groupReply(emptyRun,group,{...page,items})?.status
assert.equal(late([user,arrived]),'late_line_review')
for(const delta of [{botId:'other'},{name:'B'},{sessionId:'old'},{turn:19},{time:15},{text:''}])
  assert.equal(late([user,{...arrived,...delta}]),undefined)
assert.equal(late([user,{...user,time:180},arrived]),undefined)
assert.equal(late([user,arrived,arrived]),undefined)
console.log('PASS late visible + 8 negative cases')
