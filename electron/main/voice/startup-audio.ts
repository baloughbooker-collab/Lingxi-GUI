// 唤醒接手：连接还没建好时用户已经开口，第一句必须留到连上再送。
// 只在本轮会话的内存里、限时限量、按顺序只交一次；换会话、取消、失败立即作废。
export interface StartupAudioLimits { frames:number; bytes:number; ttlMs:number }

const DEFAULT_LIMITS:StartupAudioLimits={frames:200,bytes:262144,ttlMs:15000};

export class StartupAudio {
  private items:{at:number;data:string}[]=[];
  private bytes=0;
  private session=0;
  private open=false;
  private dropped=0;
  private handed=0;
  constructor(private limits:StartupAudioLimits=DEFAULT_LIMITS){}
  /** 开一轮新的缓存：旧会话残留一律作废，过期连接不会污染下一轮。 */
  begin(session:number){
    this.items=[];
    this.bytes=0;
    this.dropped=this.handed=0;
    this.open=true;
    this.session=session;
  }
  /** 只在开着的这一轮、容量与时限内收帧；超限丢弃并计数，绝不排队等连接。 */
  push(session:number,frame:string,now=Date.now()){
    if(!this.open||session!==this.session||!frame||frame.length>4096)return false;
    this.expire(now);
    if(this.items.length>=this.limits.frames||this.bytes+frame.length>this.limits.bytes){
      this.dropped+=1;
      return false;
    }
    this.items.push({at:now,data:frame});
    this.bytes+=frame.length;
    return true;
  }
  /** 按原顺序一次性交出，交完即关闭：同一帧不会送第二次。 */
  take(session:number,now=Date.now()){
    if(session!==this.session)return [];
    this.expire(now);
    const out=this.items.map(x=>x.data);
    this.handed+=out.length;
    this.items=[];
    this.bytes=0;
    this.open=false;
    return out;
  }
  clear(){
    this.items=[];
    this.bytes=0;
    this.open=false;
  }
  get pending(){return this.items.length}
  get stats(){return {pending:this.items.length,bytes:this.bytes,dropped:this.dropped,handed:this.handed,session:this.session}}
  private expire(now:number){
    while(this.items.length&&now-this.items[0].at>this.limits.ttlMs){
      this.bytes-=this.items.shift()!.data.length;
      this.dropped+=1;
    }
  }
}
