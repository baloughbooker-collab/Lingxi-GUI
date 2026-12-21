import fs from 'node:fs';
import { sanitizeReadTurnTiming, type ReadTurnTimingRecord } from './read-turn-timing';

export interface VoiceDiagnosticRow {
  at: number;
  stage: string;
  readTurn?: ReadTurnTimingRecord;
}

// Per-session ring, timing only. No transcript, audio, speaker features or identifiers.
export function voiceDiagnostic(file:string){
  const rows:VoiceDiagnosticRow[]=[];
  let timer:ReturnType<typeof setTimeout>|undefined;
  let writing=false;
  function flush(){
    timer=undefined;
    if(writing){timer=setTimeout(flush,600);return}
    writing=true;
    fs.writeFile(file,JSON.stringify(rows),()=>{writing=false});
  }
  return (stage:string, readTurn?:ReadTurnTimingRecord)=>{
    const at=Date.now();
    if(!readTurn && stage===rows.at(-1)?.stage && at-rows.at(-1)!.at<1000)return;
    const row:VoiceDiagnosticRow = readTurn
      ? {at, stage, readTurn: sanitizeReadTurnTiming(readTurn)}
      : {at, stage};
    rows.push(row);
    if(rows.length>240)rows.shift();
    timer??=setTimeout(flush,500);
  };
}
