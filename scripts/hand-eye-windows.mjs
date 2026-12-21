import {execFileSync,spawn} from 'node:child_process';
import {randomUUID} from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {createInterface} from 'node:readline';
import assert from 'node:assert/strict';

// Shared private Windows desktop fixture. Never switch desktops or look up live user windows.
export const fixtureCs = String.raw`
using System;
using System.Drawing;
using System.Runtime.InteropServices;
using System.Windows.Forms;

public static class Fixture23 {
  const uint Access = 0x0001 | 0x0002 | 0x0040 | 0x0080; // no DESKTOP_SWITCHDESKTOP
  [DllImport("user32.dll", CharSet=CharSet.Unicode, SetLastError=true)]
  static extern IntPtr CreateDesktop(string name, IntPtr device, IntPtr mode, uint flags, uint rights, IntPtr attr);
  [DllImport("user32.dll")] static extern bool SetWindowDisplayAffinity(IntPtr hWnd, uint dwAffinity);
  [DllImport("user32.dll")] static extern IntPtr SetActiveWindow(IntPtr h);
  [DllImport("user32.dll")] static extern uint GetWindowThreadProcessId(IntPtr hwnd, out uint pid);
  struct GuiInfo {
    public int size, flags;
    public IntPtr active, focus, capture, menu, moving, caret;
    public int l, t, r, b;
  }
  [DllImport("user32.dll")] static extern bool GetGUIThreadInfo(uint thread, ref GuiInfo gui);
  [StructLayout(LayoutKind.Sequential, CharSet=CharSet.Unicode)]
  struct StartInfo {
    public int size;
    public string reserved, desktop, title;
    public int x, y, w, h, xChars, yChars, attr, flags;
    public short show, reservedCount;
    public IntPtr reservedData, stdin, stdout, stderr;
  }
  struct Child { public IntPtr process, thread; public int pid, tid; }
  [DllImport("kernel32.dll")] static extern IntPtr GetStdHandle(int which);
  [DllImport("kernel32.dll", CharSet=CharSet.Unicode, SetLastError=true)]
  static extern bool CreateProcess(string app, string cmd, IntPtr pa, IntPtr ta, bool inherit, uint flags, IntPtr env,
                                   string cwd, ref StartInfo si, out Child child);
  [DllImport("kernel32.dll")] static extern uint WaitForSingleObject(IntPtr h, uint ms);

  static void Start(string desktop, string app, string cmd) {
    StartInfo si = new StartInfo {
      size = Marshal.SizeOf(typeof(StartInfo)),
      desktop = desktop,
      flags = 0x100,
      stdin = GetStdHandle(-10),
      stdout = GetStdHandle(-11),
      stderr = GetStdHandle(-12)
    };
    Child child;
    if (!CreateProcess(app, cmd, IntPtr.Zero, IntPtr.Zero, true, 0x08000000, IntPtr.Zero, null, ref si, out child))
      throw new System.ComponentModel.Win32Exception();
    WaitForSingleObject(child.process, 15000);
  }

  public static IntPtr ActiveFixture(long expected, uint expectedPid) {
    uint pid;
    IntPtr h = new IntPtr(expected);
    uint thread = GetWindowThreadProcessId(h, out pid);
    GuiInfo gui = new GuiInfo { size = Marshal.SizeOf(typeof(GuiInfo)) };
    if (thread == 0 || pid != expectedPid) throw new Exception("fixture pid mismatch");
    if (!GetGUIThreadInfo(thread, ref gui)) throw new Exception("cannot query private thread");
    if (gui.active != h) throw new Exception("isolated fixture inactive");
    return gui.active;
  }

  [DllImport("user32.dll")] static extern IntPtr GetActiveWindow();
  static void Show(string mode) {
    if (mode=="dialog") {
      var timer=new System.Windows.Forms.Timer { Interval=60 };
      timer.Tick += delegate {
        var h=GetActiveWindow();
        if (h==IntPtr.Zero) return;
        timer.Stop();
        Console.WriteLine(h.ToInt64()+" "+System.Diagnostics.Process.GetCurrentProcess().Id);
        Console.Out.Flush();
      };
      timer.Start();
      MessageBox.Show("测试错误 E035","隔离测试报错",MessageBoxButtons.OK,MessageBoxIcon.Error);
      return;
    }
    var form = new Form {
      Text = "隔离聊天测试窗口",
      Width = 760,
      Height = 460,
      StartPosition = FormStartPosition.Manual,
      Left = 40,
      Top = 40,
      BackColor = mode == "blank" ? Color.Black : Color.White,
      FormBorderStyle = FormBorderStyle.FixedDialog
    };
    if (mode == "chat") {
      var lbl = new Label {
        Text = "灵犀识窗测试 2026\r\n周报2026.xlsx 1.8MB 已发送",
        Font = new Font("Microsoft YaHei", 22, FontStyle.Bold),
        ForeColor = Color.Black,
        BackColor = Color.White,
        Left = 24,
        Top = 24,
        Width = 680,
        Height = 180
      };
      var draft = new TextBox {
        AccessibleName = "消息输入框", Text = "",
        Font = new Font("Microsoft YaHei", 18, FontStyle.Bold),
        Left = 24,
        Top = 260,
        Width = 680,
        Height = 100,
        Multiline = true
      };
      form.Controls.Add(lbl);
      form.Controls.Add(draft);
      form.ActiveControl = draft;
    } else if (mode == "password" || mode == "deep_password") {
      Control parent = form;
      if (mode == "deep_password") {
        for (int i = 0; i < 6; i++) {
          var pnl = new Panel { Left = 8, Top = 8, Width = 500 - i * 20, Height = 300 - i * 20 };
          parent.Controls.Add(pnl);
          parent = pnl;
        }
      }
      var pwd = new TextBox {
        Text = "123456",
        UseSystemPasswordChar = true,
        Left = 16,
        Top = 24,
        Width = 260
      };
      parent.Controls.Add(pwd);
    } else if (mode == "big_draft") {
      var lbl = new Label {
        Text = "蓝山计划 6271",
        Font = new Font("Microsoft YaHei", 20, FontStyle.Bold),
        ForeColor = Color.Black,
        BackColor = Color.White,
        Left = 16,
        Top = 8,
        Width = 680,
        Height = 56
      };
      var draft = new TextBox {
        Text = "合成草稿 8364",
        Font = new Font("Microsoft YaHei", 20, FontStyle.Bold),
        Left = 0,
        Top = 80,
        Width = 740,
        Height = 330,
        Multiline = true
      };
      // A painted label without a UIA node forces the single-window OCR fallback.
      form.Paint += (sender,e) => e.Graphics.DrawString(lbl.Text,lbl.Font,Brushes.Black,16,8);
      form.Controls.Add(draft);
    } else if (mode == "split_secret") {
      var lbl = new Label {
        Text = "金桂演练 7319\r\n密码：849261",
        Font = new Font("Microsoft YaHei", 22, FontStyle.Bold),
        ForeColor = Color.Black,
        BackColor = Color.White,
        Left = 24,
        Top = 24,
        Width = 680,
        Height = 200
      };
      form.Controls.Add(lbl);
    }
    form.Shown += delegate {
      SetActiveWindow(form.Handle);
      form.Activate();
      if (mode == "protected") {
        SetWindowDisplayAffinity(form.Handle, 0x00000011);
      }
      form.Refresh();
      Console.WriteLine(form.Handle.ToInt64() + " " + System.Diagnostics.Process.GetCurrentProcess().Id);
      Console.Out.Flush();
    };
    Application.Run(form);
  }

  [STAThread]
  public static int Main(string[] args) {
    string desktop = args[0], mode = args[1];
    if (mode == "run") {
      Show(args[2]);
      return 0;
    }
    if (mode == "probe") {
      string ps = Environment.GetFolderPath(Environment.SpecialFolder.System) + "\\WindowsPowerShell\\v1.0\\powershell.exe";
      Start(desktop, ps, "powershell.exe -NoProfile -NonInteractive -STA -ExecutionPolicy Bypass -File \"" + args[2] + "\"");
      return 0;
    }
    IntPtr hDesk = CreateDesktop(desktop, IntPtr.Zero, IntPtr.Zero, 0, Access, IntPtr.Zero);
    if (hDesk == IntPtr.Zero) throw new System.ComponentModel.Win32Exception();
    string self = typeof(Fixture23).Assembly.Location;
    Start(desktop, self, "\"" + self + "\" " + desktop + " run " + mode);
    return 0;
  }
}
`;


export function compileFixture(dir){
  const csc=path.join(process.env.SystemRoot,'Microsoft.NET','Framework64','v4.0.30319','csc.exe');
  const file=path.join(dir,'Fixture23.cs'),exe=path.join(dir,'Fixture23.exe');
  fs.writeFileSync(file,fixtureCs,'utf8');
  execFileSync(csc,['/nologo','/target:exe','/out:'+exe,'/r:System.Windows.Forms.dll','/r:System.Drawing.dll',file],{windowsHide:true});
  return exe;
}

export async function openFixture(exe,kind,lib){
  const desktop='LxHandEye_'+randomUUID().replaceAll('-','');
  const children=[];
  function launch(...args){
    const child=spawn(exe,[desktop,...args],{windowsHide:true,stdio:['pipe','pipe','inherit']});
    children.push(child);
    child.stdin.on('error',()=>{});
    const lines=createInterface({input:child.stdout})[Symbol.asyncIterator]();
    return {write:value=>child.stdin.write(JSON.stringify(value)+'\n'),async read(){
      const timer=setTimeout(()=>child.kill(),6000);
      try{
        const {done,value}=await lines.next();
        assert(!done,'isolated fixture closed unexpectedly');
        return value.replace(/^\uFEFF/,'').trim();
      }finally{clearTimeout(timer)}
    }};
  }
  function close(){
    for(const child of children.reverse()){
      if(child.pid && child.exitCode===null && child.signalCode===null){
        try{execFileSync('taskkill.exe',['/PID',String(child.pid),'/T','/F'],{stdio:'ignore',windowsHide:true})}catch{}
      }
    }
  }
  try{
    const [hwnd,pid]=(await launch(kind).read()).split(/\s+/).map(Number);
    assert(Number.isSafeInteger(hwnd)&&hwnd>0&&Number.isSafeInteger(pid)&&pid>0);
    const guard='[Fixture23]::ActiveFixture('+hwnd+','+pid+')';
    const header="[void][Reflection.Assembly]::Load([IO.File]::ReadAllBytes('"+exe.replaceAll("'","''")+"'))\n";
    const csc=path.join(process.env.SystemRoot,'Microsoft.NET','Framework64','v4.0.30319','csc.exe');
    function precompileAddType(source,basePath){
      let index=0;
      const compiled=source.replace(/Add-Type -TypeDefinition @'\r?\n([\s\S]*?)\r?\n'@/g,(_,cs)=>{
        const csFile=basePath+'-'+index+'.cs',dllFile=basePath+'-'+index+'.dll';
        index++;
        fs.writeFileSync(csFile,cs,'utf8');
        execFileSync(csc,['/nologo','/target:library','/out:'+dllFile,csFile],{windowsHide:true});
        return "[void][Reflection.Assembly]::Load([IO.File]::ReadAllBytes('"+dllFile.replaceAll("'","''")+"'))";
      });
      assert(!compiled.includes('Add-Type -TypeDefinition'),'unexpected runtime Add-Type -TypeDefinition');
      return compiled;
    }
    function probe(suffix,program,entry){
      assert(program.includes(entry));
      const base=path.join(path.dirname(exe),kind+suffix);
      const safe=precompileAddType(program.replaceAll(entry,guard),base);
      assert(!safe.includes('::GetForegroundWindow()'));
      const file=base+'.ps1';
      fs.writeFileSync(file,'\uFEFF'+header+safe,'utf8');
      return launch('probe',file);
    }
    const dialog=kind==='dialog';
    const reader=dialog?probe('read',lib.DIALOG_PROBE_SCRIPT,'[LxDlg.Win32]::GetForegroundWindow()'):
      probe('read',lib.WINDOW_OCR_PROBE_SCRIPT,'[LxOcr.Win32]::GetForegroundWindow()');
    assert.equal(JSON.parse(await reader.read()).ready,true);
    const backend={async query(options){
      reader.write({...options,id:1,blockRules:lib.DIALOG_BLOCK_RULES,selfPid:process.pid});
      return JSON.parse(await reader.read());
    }};
    // Initialize UI Automation on the isolated desktop before timing a fresh read.
    // Never reuse this response for the scenario or change the production deadline.
    if(dialog){
      const started=performance.now();
      const first=await backend.query({maxDepth:4,maxNodes:64,maxChars:800});
      console.log('dialog fixture startup (ms)',Math.round(performance.now()-started),first.reason);
      assert.equal(first.reason,'ok');
      assert.equal(first.hwnd,hwnd);
      assert.match(first.content,/E035/);
    }
    const read=dialog?lib.createDialogReader(backend):lib.createWindowOcrReader(backend);
    return {hwnd,pid,close,read,async writeDraft(text,signal){
      signal.throwIfAborted();
      const code=lib.WECHAT_DRAFT_SCRIPT.replace('^(Weixin|WeChat)$','^Fixture23$')
        .replace('try{Set-ChatDraft ([Console]::In.ReadLine()|ConvertFrom-Json)}',`try{
          $q=[Console]::In.ReadLine()|ConvertFrom-Json
          $q.createdAt=[Diagnostics.Process]::GetProcessById(${pid}).StartTime.ToFileTimeUtc().ToString()
          Set-ChatDraft $q
        }`);
      const writer=probe('write',code,'[LxDraft]::GetForegroundWindow()');
      writer.write({hwnd,pid,createdAt:'',text});
      assert.equal(await writer.read(),'ok','native draft readback');
      return {ok:true,message:'已核对隔离草稿'};
    }};
  }catch(e){close();throw e}
}
