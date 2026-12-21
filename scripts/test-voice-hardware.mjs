// T-53. Use the selected desktop package and an isolated renderer. No microphone recordings.
import {createRequire} from 'node:module';
import path from 'node:path';
import fs from 'node:fs';
import {spawn} from 'node:child_process';
import {createHash} from 'node:crypto';
import assert from 'node:assert/strict';
const require=createRequire(import.meta.url),asar=require('@electron/asar');
const mode=process.argv[2],version=process.argv[3];
assert.ok(['--check','--human'].includes(mode)&&/^\d+\.\d+\.\d+(?:-[a-z0-9]+(?:[.-][a-z0-9]+)*)?$/.test(version));
assert.ok(mode==='--check'||process.argv.includes('--visible'),'Real voice requires --human VERSION --visible');
fs.mkdirSync(path.resolve('node_modules/.cache'),{recursive:true});
const dir=fs.mkdtempSync(path.resolve('node_modules/.cache/mic-test-'));
const artifact=path.resolve('release',version,'win-unpacked/resources/app.asar');
const info=JSON.parse(asar.extractFile(artifact,'package.json'));
assert.equal(info.version,version);
for(const f of asar.listPackage(artifact)){
 const rel=path.normalize(f).replace(/^[/\\]+/,'');
 if(!/^dist[\\/](?:renderer|main|preload)[\\/]/.test(rel)||!path.extname(rel))continue;
 const dest=path.resolve(dir,rel);assert.ok(dest.startsWith(dir+path.sep));
 fs.mkdirSync(path.dirname(dest),{recursive:true});
 fs.writeFileSync(dest,asar.extractFile(artifact,rel));
}
const file=path.join(dir,'dist/main/index.cjs');
const main=fs.readFileSync(file,'utf8');
console.log(JSON.stringify({mode,version,bundle:createHash('sha256').update(main).digest('hex')}));
const end=main.indexOf('var isSmokeTest = ');
const playerStart=main.indexOf('    const modelDir = cachedEnv.kwsModelDir'),playerEnd=main.indexOf('    wakeController = createWakeWordController',playerStart);
assert.ok(end>0&&playerEnd>playerStart&&playerStart>end);
const test=fs.readFileSync(new URL('./voice-hardware-probe.cjs',import.meta.url),'utf8');
const content=main.slice(0,end)+'\nvar isSmokeTest=false;\nconst opts='+JSON.stringify({dir,mode})+';\n'+test.replace('/* report-player */',main.slice(playerStart,playerEnd));
fs.writeFileSync(file,content);new Function('require','module','exports','__dirname',content);
const env={...process.env,VITE_DEV_SERVER_URL:'',LINGXI_OPS_RUN_DIR:dir};delete env.ELECTRON_RUN_AS_NODE;
if(mode==='--check'){console.log('Hardware probe compiled without launching the app');process.exit(0)}
const profile=path.join(process.env.APPDATA,'lingxi-agi');
{
 assert.ok(fs.existsSync(path.join(profile,'config.json')),'missing desktop configuration');
 const running=require('node:child_process').execFileSync('tasklist.exe',['/FI','IMAGENAME eq Lingxi AGI.exe','/FO','CSV','/NH'],{windowsHide:true,encoding:'utf8'});
 assert.ok(!/Lingxi AGI\.exe/i.test(running),'Desktop instance already running');
}
const proc=spawn(require('electron'),[file,'--user-data-dir='+profile],{env,stdio:['ignore','pipe','pipe'],windowsHide:true});
proc.stdout.setEncoding('utf8');
let rest='';
proc.stdout.on('data',s=>{const lines=(rest+s).split(/\r?\n/);rest=lines.pop();for(const l of lines)if(l.startsWith('T53 '))console.log(l.slice(4))});
proc.stderr.resume();
const timeout=setTimeout(()=>{console.log('probe timeout');proc.kill()},98000);
const rc=await new Promise(r=>proc.on('exit',r));clearTimeout(timeout);process.exitCode=rc??1;
