import {createRequire} from 'node:module';

type Point = {hwnd:number;x:number;y:number};
export type Drag = Point & {endX:number;endY:number};

// During a call keep only the last horizontal gesture in memory. No hooks,
// keystrokes, window titles or screenshots. A gesture alone never grants a read.
export class DragTracker {
  private first?: Point;
  private last?: Drag;
  private until=0;
  private timer?: ReturnType<typeof setInterval>;
  sample(down:boolean,pt:Point,now:number){
    if(!pt.hwnd || (this.first && this.first.hwnd!==pt.hwnd) ||
      (this.last && this.last.hwnd!==pt.hwnd)){
      this.first=this.last=undefined;
      return;
    }
    if(down){
      this.last=undefined;
      this.first??=pt;
    } else if(this.first){
      const start=this.first;
      this.first=undefined;
      const width=Math.abs(start.x-pt.x);
      if(width>=18 && width<=1200 && Math.abs(start.y-pt.y)<=18){
        this.last={...start,endX:pt.x,endY:pt.y};
        this.until=now+30000;
      }
    }
  }
  read(now=performance.now()){
    if(now>=this.until)this.last=undefined;
    return this.last;
  }
  stop(){
    clearInterval(this.timer);
    this.timer=undefined;
    this.first=this.last=undefined;
  }
  start(){
    this.stop();
    if(process.platform!=='win32')return;
    try {
      const dll=createRequire(__filename)('koffi').load('user32.dll');
      const pressed=dll.func('short GetAsyncKeyState(int key)');
      const foreground=dll.func('uintptr_t GetForegroundWindow()');
      const cursor=dll.func('int GetPhysicalCursorPos(_Out_ int32_t *point)');
      const xy=new Int32Array(2);
      this.timer=setInterval(()=>{
        try {
          const down=pressed(1)<0;
          if(!down&&!this.first&&!this.read())return;
          const hwnd=Number(foreground());
          if(!down&&!this.first&&this.last?.hwnd===hwnd)return;
          this.sample(down,{hwnd:cursor(xy)?hwnd:0,x:xy[0],y:xy[1]},performance.now());
        } catch {this.stop()}
      },25);
      this.timer.unref();
    } catch {this.stop()}
  }
}
