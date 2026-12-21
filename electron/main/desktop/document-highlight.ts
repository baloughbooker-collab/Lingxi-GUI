// CO-039: WorkBuddy-only subset of trial103. Compiled on first document miss.
export const DOCUMENT_HIGHLIGHT = String.raw`
function Initialize-DocumentReader {
  if ('LxOcr.WordView' -as [type]) {return}
Add-Type -ReferencedAssemblies System.Drawing -TypeDefinition @'
using System;
using System.Drawing;
using System.Drawing.Drawing2D;
using System.Drawing.Imaging;
using System.Collections.Generic;
using System.Text.RegularExpressions;
using System.Text;
using System.Runtime.InteropServices;
namespace LxOcr {
[ComImport,Guid("30cbe57d-d9d0-452a-ab13-7ac5ac4825ee"),InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
public interface Ui {
void Compare(); void CompareIds(); void Root(); Elem ElementFromHandle(IntPtr h); void Point(); Elem Focus();
void r();void h();void p();void f();void tw();void cw();void co();void raw();void rc();void cc();void cn();void cr();
[return:MarshalAs(UnmanagedType.IUnknown)] object TrueCondition(); void FalseCondition(); [return:MarshalAs(UnmanagedType.IUnknown)] object Property(int id,[MarshalAs(UnmanagedType.Struct)] object value);
}
[ComImport,Guid("d22108aa-8ac5-49a5-837b-37bbb3d7591e"),InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
public interface Elem {
void SetFocus();void RuntimeId();void FindFirst(); Arr FindAll(int s,[MarshalAs(UnmanagedType.IUnknown)] object c);void j();void k();void l();
[return:MarshalAs(UnmanagedType.Struct)] object Val(int id);
}
[ComImport,Guid("14314595-b4bc-4055-95f2-58f2e42c9855"),InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
public interface Arr { int Length(); Elem Get(int i); }

public class WordView {
  public string Name,Url;
  public int Count;
  public Rectangle Bounds;
  static Ui u=(Ui)Activator.CreateInstance(Type.GetTypeFromCLSID(new Guid("ff48dba4-60ef-4201-aa87-54103eef594e")));
  public static WordView Read(IntPtr window,int pid){
    var focus=u.Focus();
    if(focus==null || (int)focus.Val(30002)!=pid || (bool)focus.Val(30019))return null;
    int ct=(int)focus.Val(30003);
    if(ct!=50030 && ct!=50032 && ct!=50033 && ct!=50026 && ct!=50025 && ct!=50020)return null;
    WordView selected=null;
    var docs=u.ElementFromHandle(window).FindAll(4,u.Property(30003,50030));
    for(int i=0;i<docs.Length();i++){
      var d=docs.Get(i);
      string name=d.Val(30005) as string;
      if(name==null || !name.EndsWith(".docx",StringComparison.OrdinalIgnoreCase) || (bool)d.Val(30022) || (int)d.Val(30002)!=pid)continue;
      var a=d.FindAll(4,u.Property(30003,50000));
      for(int j=0;j<a.Length();j++){
        var b=a.Get(j);
        var m=Regex.Match((b.Val(30005) as string)??"", @"^([1-9]\d{0,2})\s*/\s*\d+\s*个字$");
        if(!m.Success || (bool)b.Val(30022))continue;
        var r=(double[])d.Val(30001);
        if(selected!=null)return null;
        selected=new WordView{Name=name,Url=d.Val(30045) as string,Count=int.Parse(m.Groups[1].Value),Bounds=new Rectangle((int)r[0],(int)r[1],(int)r[2],(int)r[3])};
      }
    }
    return selected;
  }
  // COM UIA v3 control inspection for Chromium/WorkBuddy without loading .NET UIA v2
  // (calling System.Windows.Automation.AutomationElement.FromHandle in the same STA
  // process poisons CUIAutomation v3 on Chromium HWNDs so FindAll returns 0 docs).
  public static object[] InspectSafe(IntPtr window,int pid,int fgLeft,int fgTop){
    if(window==IntPtr.Zero || pid<=0)return new object[]{"error","controls_no_root",0,new Rectangle[0]};
    try{
      var root=u.ElementFromHandle(window);
      if(root==null)return new object[]{"error","controls_no_root",0,new Rectangle[0]};
      int inspected=1;
      var pwds=root.FindAll(4,u.Property(30019,true));
      for(int i=0;i<pwds.Length();i++){
        var p=pwds.Get(i);
        if(p!=null && (int)p.Val(30002)==pid)return new object[]{"password_field","controls_password",inspected+1,new Rectangle[0]};
      }
      var edits=root.FindAll(4,u.Property(30003,50004));
      var drafts=new List<Rectangle>();
      for(int i=0;i<edits.Length();i++){
        var e=edits.Get(i);
        if(e==null || (int)e.Val(30002)!=pid)continue;
        inspected++;
        string nm=(e.Val(30005) as string)??"";
        if((bool)e.Val(30019) || Regex.IsMatch(nm,"password|passwd|密码|口令|支付密码|pin码",RegexOptions.IgnoreCase))
          return new object[]{"password_field","controls_password",inspected,new Rectangle[0]};
        if((bool)e.Val(30022))continue;
        var r=e.Val(30001) as double[];
        if(r!=null && r.Length==4 && r[2]>0 && r[3]>0)
          drafts.Add(new Rectangle((int)Math.Floor(r[0])-fgLeft,(int)Math.Floor(r[1])-fgTop,(int)Math.Ceiling(r[2]),(int)Math.Ceiling(r[3])));
      }
      return new object[]{"","ok",inspected,drafts.ToArray()};
    }catch{
      return new object[]{"error","controls_query_error",0,new Rectangle[0]};
    }
  }
}
}
public static class LxHighlight {
    // Accept an alternative only when each glyph fits the selected pixels.
    // No dictionary, language-specific substitution or text outside the crop.
    public static bool Fits(Bitmap crop,int cells,string text) {
      if(cells<2||cells>10||String.IsNullOrEmpty(text)||text.Length!=cells||
         Regex.IsMatch(text,@"[^一-鿿，。：；、！？]"))return false;
      for(int i=0;i<cells;i++)if(Fit(crop,cells,i,text[i])<.90)return false;
      return true;
    }
    // OCR can merge two narrow cells. Only use characters seen at the
    // corresponding location in one of the local readings, never a lexicon.
    public static string Resolve(Bitmap crop,int cells,string[] rows){
      if(cells<2||cells>10||!Array.Exists(rows,s=>s!=null&&s.Length==cells))return "";
      var result=new StringBuilder();
      for(int i=0;i<cells;i++){
        var alternatives=new HashSet<char>();
        foreach(string row in rows){
          if(String.IsNullOrEmpty(row)||Math.Abs(row.Length-cells)>1||Regex.IsMatch(row,@"[^一-鿿，。：；、！？]"))continue;
          int diff=row.Length-cells;
          for(int x=Math.Max(0,i+Math.Min(diff,0));x<=Math.Min(row.Length-1,i+Math.Max(diff,0));x++)
            alternatives.Add(row[x]);
        }
        double best=0,second=0;
        char chosen=' ';
        foreach(char letter in alternatives){
          double score=Fit(crop,cells,i,letter);
          if(score>best){second=best;best=score;chosen=letter;}
          else second=Math.Max(second,score);
        }
        if(best<.94||best-second<.04)return "";
        result.Append(chosen);
      }
      return result.ToString();
    }
    static double Fit(Bitmap b,int count,int index,char letter) {
      double pitch=(b.Width-12.0)/count;
      int w=(int)Math.Round(pitch),left=6+(int)Math.Round(pitch*index);
      if(w<9||w>32||left+w>b.Width)return 0;
      int h=b.Height;
      double best=0;
      using(var f=new Font("Microsoft YaHei",w,FontStyle.Regular,GraphicsUnit.Pixel))
      using(var gmap=new Bitmap(w+12,h+12)){
        using(var gr=Graphics.FromImage(gmap)){
          gr.Clear(Color.White);gr.TextRenderingHint=System.Drawing.Text.TextRenderingHint.ClearTypeGridFit;
          gr.DrawString(letter.ToString(),f,Brushes.Black,6,6,StringFormat.GenericTypographic);
        }
        for(int dx=-1;dx<=1;dx++)for(int dy=-4;dy<=4;dy++){
          int top=6+(int)Math.Round((h-w*1.32)/2)+dy;
          double dot=0,aa=0,bb=0;
          for(int y=0;y<h;y++)for(int x=0;x<w;x++){
            int j=12+y-top;
            double a=255-b.GetPixel(left+x,y).R,v=(j<0||j>=h+12)?0:255-gmap.GetPixel(6+x+dx,j).G;
            aa+=a*a;bb+=v*v;dot+=a*v;
          }
          best=Math.Max(best,dot/Math.Sqrt(Math.Max(1,aa*bb)));
        }
      }
      return best;
    }
  // Only use a cell count if the ink actually separates at every boundary.
  public static int ShortGrid(Bitmap crop) {
    int w=crop.Width-12,h=crop.Height-12,top=h,bottom=-1;
    if(w<18 || w>240)return 0;
    int[] cols=new int[w];
    for(int y=0;y<h;y++)for(int x=0;x<w;x++)
      if(crop.GetPixel(x+6,y+6).R<140){
        top=Math.Min(top,y);bottom=Math.Max(bottom,y);cols[x]++;
      }
    int ink=bottom-top+1;
    if(ink<9)return 0;
    int result=0;
    for(int n=2;n<=10;n++){
      double pitch=w/(double)n;
      if(pitch<ink*0.95||pitch>ink*1.28)continue;
      bool fits=true;
      for(int k=1;k<n;k++){
        int cut=(int)Math.Round(k*pitch);
        if(Math.Min(cols[cut-1],cols[cut])>ink/5){fits=false;break;}
      }
      if(!fits)continue;
      if(result!=0)return 0;
      result=n;
    }
    return result;
  }
  // Only for an explicitly requested screen region. Preserve ordinary and
  // multiline OCR whenever the area contains ink outside the one inverse line.
  public static Bitmap InverseLine(Bitmap frame) {
    int w=frame.Width,h=frame.Height,l=w,r=-1,t=h,b=-1;
    if(w*h>240000 || w>1300)return null;
    for(int j=0;j<h;j++){
      int start=w,end=-1,n=0;
      for(int i=0;i<w;i++){
        Color c=frame.GetPixel(i,j);
        if(c.GetSaturation()<0.24||c.GetBrightness()>0.78)continue;
        start=Math.Min(start,i);end=i;n++;
      }
      if(n<18)continue;
      l=Math.Min(l,start);r=Math.Max(r,end);t=Math.Min(t,j);b=Math.Max(b,j);
    }
    if(r-l<17||b-t<10||b-t>=60)return null;
    var strip=Drag(frame,l,(t+b)/2,r,(t+b)/2);
    if(strip==null)return null;
    Rectangle box=(Rectangle)strip.Tag;
    int outsideRows=0;
    for(int j=0;j<h;j++){
      int other=0;
      for(int i=0;i<w;i++){
        if(box.Contains(i,j))continue;
        if(frame.GetPixel(i,j).GetBrightness()<0.68)other++;
      }
      if(other>=12 || (other>2 && ++outsideRows>=8)){strip.Dispose();return null;}
    }
    return strip;
  }
  // Shadows above a selection tint neighbouring rows by a few levels.
  static bool SameFill(Color a,Color b){
    return Math.Abs(a.R-b.R)<=12 && Math.Abs(a.G-b.G)<=12 && Math.Abs(a.B-b.B)<=12;
  }
  // Single-line, recent drag only. Require both selection edges, solid margins
  // and contrasting glyphs. No search outside the indicated small strip.
  public static Bitmap Drag(Bitmap frame,int x,int y,int endX,int endY) {
    int a=Math.Min(x,endX),b=Math.Max(x,endX),w=b-a;
    if(w<18||w>1200||Math.Abs(y-endY)>18||a<1||b>=frame.Width||y<1||y>=frame.Height)return null;
    int l=0,r=0,t=0,bottom=0,bg=0,best=int.MaxValue;
    for(int j=Math.Max(1,y-36);j<Math.Min(frame.Height-1,y+37);j++){
      int m=(a+b)/2;
      Color c=frame.GetPixel(m,j);
      if(c.GetSaturation()<0.24||c.GetBrightness()>0.78)continue;
      int k=c.ToArgb(),i=m,h=m;
      while(i>Math.Max(0,a-23)&&frame.GetPixel(i-1,j).ToArgb()==k)i--;
      while(h<Math.Min(frame.Width-1,b+23)&&frame.GetPixel(h+1,j).ToArgb()==k)h++;
      if(Math.Abs(i-a)>18||Math.Abs(h-b)>18||h-i<17)continue;
      int score=100*(Math.Abs(i-a)+Math.Abs(h+1-b))+Math.Abs(j-y);
      if(score<best){best=score;l=i;r=h;bg=k;}
    }
    // Do not bridge two highlighted rows, even when their edges coincide.
    if(bg==0)return null;
    Color fill=Color.FromArgb(bg);
    t=bottom=y;
    for(int direction=-1;direction<=1;direction+=2){
      for(int j=y;j>=0&&j<frame.Height&&Math.Abs(j-y)<=60;j+=direction){
        int same=0;
        for(int i=l;i<=r;i++)if(SameFill(frame.GetPixel(i,j),fill))same++;
        if(same==0)break;
        if(direction<0)t=j;else bottom=j;
      }
    }
    int height=bottom-t+1,width=r-l+1;
    if(height<11||height>60||y<t||y>bottom||endY<t||endY>bottom)return null;
    var dst=new Bitmap(width+12,height+12,PixelFormat.Format32bppArgb);
    using(var g=Graphics.FromImage(dst))g.Clear(Color.White);
    int ink=0,solid=0;
    for(int j=t;j<=bottom;j++)for(int i=l;i<=r;i++){
      var c=frame.GetPixel(i,j);
      if(SameFill(c,fill))solid++;
      int v=Math.Min(255,(255-Math.Min(c.R,Math.Min(c.G,c.B)))*2);
      if(v<120)ink++;
      dst.SetPixel(i-l+6,j-t+6,Color.FromArgb(v,v,v));
    }
    if(ink<12||solid*2<width*height||Math.Abs(l-a)>Math.Min(9,height/2)||Math.Abs(r-b)>Math.Min(9,height/2)){dst.Dispose();return null;}
    dst.Tag=new Rectangle(l,t,width,height);
    return dst;
  }
  public static System.Drawing.Bitmap Crop(System.Drawing.Bitmap src, int count, int x0, int y0, int x1, int y1) { return Crop(src,count,x0,y0,x1,y1,false); }
  public static Bitmap Crop(Bitmap src,int count,int x0,int y0,int x1,int y1,bool word) {
    int w=src.Width, h=src.Height;
    var data=src.LockBits(new System.Drawing.Rectangle(0,0,w,h), System.Drawing.Imaging.ImageLockMode.ReadOnly, src.PixelFormat);
    int[] leftAt=new int[h], rightAt=new int[h], gaps=new int[h];
    int left=w,right=-1,top=-1,bottom=-1;
    byte[] row=new byte[w*4];
    try {
      for (int y=Math.Max(y0,100); y<Math.Min(h-22,y1); y++) {
        System.Runtime.InteropServices.Marshal.Copy(data.Scan0+y*data.Stride,row,0,row.Length);
        int a=w, b=-1, n=0, gap=0;
        for (int x=Math.Max(8,x0); x<Math.Min(w-8,x1); x++) {
          int i=x*4, r=row[i+2],g=row[i+1],blue=row[i];
          if (blue>=(word?215:245) && r>=(word?140:165) && r<=227 && g-r>=10 && blue-g>=9 && blue-r>=28) {
            if(b>=0)gap=Math.Max(gap,x-b-1);
            if(a==w) a=x; b=x; n++;
          }
        }
        if(n<12 || n*4<b-a) continue;
        if(gap>Math.Max(64,w/8))return null;
        gaps[y]=gap;leftAt[y]=a;rightAt[y]=b;
        if(top<0)top=y;
        if(bottom>=0 && y-bottom>3)return null;
        bottom=y; left=Math.Min(a,left); right=Math.Max(b,right);
      }
    } finally {src.UnlockBits(data);}
    int width=right-left+1,height=bottom-top+1;
    if(top<0||height<(word?10:12)||height>360||width>1600||width*height>630000)return null;
    var bands=new System.Collections.Generic.List<System.Drawing.Rectangle>();
    int xLeft=leftAt[top],xRight=rightAt[top],start=top;
    for(int y=top+1;y<=bottom+1;y++){
      if(y<=bottom && rightAt[y]==0)continue;
      if(y-start<10 && y<=bottom && leftAt[y]<=xLeft+2 && Math.Abs(rightAt[y]-xRight)<4){xLeft=leftAt[y];xRight=rightAt[y];continue;}
      if(y>bottom||((Math.Abs(leftAt[y]-xLeft)>27&&!(leftAt[y]>=xLeft-6&&Math.Abs(rightAt[y]-xRight)<=6))||Math.Abs(rightAt[y]-xRight)>27)){
        if(y-start<(word?10:12)||bands.Count>=3)return null;
        int minGap=w;
        for(int i=start;i<y;i++)if(rightAt[i]>0)minGap=Math.Min(minGap,gaps[i]);
        if(minGap>=3)return null;
        bands.Add(new System.Drawing.Rectangle(xLeft,start,xRight-xLeft+1,y-start));
        if(y>bottom)break;
        xLeft=leftAt[y];xRight=rightAt[y];start=y;
      }else{
        xLeft=Math.Min(xLeft,leftAt[y]);xRight=Math.Max(xRight,rightAt[y]);
      }
    }
    // 换行后，左边界只能左移，最后一段可在行中结束。
    for(int i=1;i<bands.Count;i++)
      if(bands[i].Left>bands[i-1].Left+3)return null;
    int scale=height<=42 && bands.Count==1 ? 3 : 2;
    var dest=new System.Drawing.Bitmap(width*scale+36,height*scale+32);
    using(var g=System.Drawing.Graphics.FromImage(dest)) {
      g.Clear(System.Drawing.Color.White);
      foreach(var r in bands)
        g.DrawImage(src,new System.Drawing.Rectangle(18+(r.X-left)*scale,16+(r.Y-top)*scale,r.Width*scale,r.Height*scale),r,System.Drawing.GraphicsUnit.Pixel);
      // 分段只用于排版；每条扫描线再按实际蓝色边界遮白，短一字也不多读。
      var white=System.Drawing.Brushes.White;
      for(int y=top;y<=bottom;y++){
        int dy=16+(y-top)*scale;
        // 笔画贴到高亮边缘时，只有上下两侧都有相同底色才补全中间的笔画。
        int l=leftAt[y],r=rightAt[y];
        int upL=right,upR=left,downL=right,downR=left;
        for(int i=1;i<=24;i++){
          if(y-i>=top && rightAt[y-i]>0){upL=Math.Min(upL,leftAt[y-i]);upR=Math.Max(upR,rightAt[y-i]);}
          if(y+i<=bottom && rightAt[y+i]>0){downL=Math.Min(downL,leftAt[y+i]);downR=Math.Max(downR,rightAt[y+i]);}
        }
        l=Math.Min(l,Math.Max(upL,downL));r=Math.Max(r,Math.Min(upR,downR));
        if(rightAt[y]==0){ g.FillRectangle(white,0,dy,dest.Width,scale);continue; }
        int end=18+(r-left+1)*scale;
        g.FillRectangle(white,0,dy,18+(l-left)*scale,scale);
        g.FillRectangle(white,end,dy,dest.Width-end,scale);
      }
    }
    dest.Tag=new System.Drawing.Rectangle(left,top,width,height);
    return dest;
  }
  public static bool Same(System.Drawing.Bitmap a,System.Drawing.Bitmap b) {
    if(a==null || b==null || a.Size!=b.Size || !Object.Equals(a.Tag,b.Tag))return false;
    var bounds=new System.Drawing.Rectangle(0,0,a.Width,a.Height);
    var mode=System.Drawing.Imaging.ImageLockMode.ReadOnly;
    var da=a.LockBits(bounds,mode,a.PixelFormat);
    try {
      var db=b.LockBits(bounds,mode,b.PixelFormat);
      try {
        var left=new byte[a.Width*4];
        var right=new byte[left.Length];
        for(int y=0;y<a.Height;y++){
          Marshal.Copy(da.Scan0+y*da.Stride,left,0,left.Length);
          Marshal.Copy(db.Scan0+y*db.Stride,right,0,right.Length);
          for(int i=0;i<left.Length;i++)
            if((i&3)!=3 && Math.Abs(left[i]-right[i])>18)return false;
        }
        return true;
      } finally {b.UnlockBits(db);}
    } finally {a.UnlockBits(da);}
  }
}
// Caller supplies an already validated contiguous highlight within the document.
public static class SelectionLines {
  static bool Blue(Color c) {
    return c.B>=210 && c.R>=135 && c.R<=227 && c.G-c.R>=10 && c.B-c.G>=9 && c.B-c.R>=28;
  }
  public static Rectangle[] Locate(Bitmap src, Rectangle seed, Rectangle document) {
    if (seed.Width<12 || seed.Height<10 || seed.Width>1600 || seed.Height>360 ||
        !document.Contains(seed) || !new Rectangle(0,0,src.Width,src.Height).Contains(document)) return null;
    // Allow a few shadowed rows above the detector, but only between solid blue baselines.
    int first=Math.Max(document.Top,seed.Top-4);
    int last=seed.Bottom;
    var lines=new List<Rectangle>();
    int start=-1, end=-1, left=0, right=0, solid=-1;
    for(int y=first;y<last;y++){
      int l=seed.Right, r=-1, n=0, dark=0;
      for(int x=seed.Left;x<seed.Right;x++){
        var c=src.GetPixel(x,y);
        if(Blue(c)){l=Math.Min(l,x); r=x; n++;}
        if(c.G<178 && x>=left && x<right) dark++;
      }
      // At small zoom the first ink row may touch the upper edge of the blue band.
      // Seed only the horizontal bounds. A solid lower scanline must still close the row.
      if(solid<0 && y==seed.Top && n>=12 && n>=seed.Width-2 && l==seed.Left && r+1==seed.Right){
        left=l;right=r+1;solid=y;
      }
      bool clear=n>=12 && n==r-l+1;
      if(clear && start>=0){
        if(Math.Abs(l-left)>2 || Math.Abs(r+1-right)>2 || end-start<3 || end-start>90) return null;
        int a=Math.Max(l,left), b=Math.Min(r+1,right);
        lines.Add(Rectangle.FromLTRB(a,start,b,end+1));
        if(lines.Count>20) return null;
        start=-1;
      }
      if(clear){left=l;right=r+1;solid=y;continue;}
      if(solid<0) { if (y>=seed.Top) return null; continue; }
      if(n<8 || l<left-2 || r>=right+2) return null;
      if(dark>0){if(start<0) start=y;end=y;}
    }
    return start<0 && lines.Count>0 ? lines.ToArray() : null;
  }

  public static Bitmap Render(Bitmap src, Rectangle row, int zoom, int black, int white, int channel, int sy) {
    if(zoom<1 || zoom>9 || white<=black || row.Width*zoom>3900) throw new ArgumentException();
    using(var mono=new Bitmap(row.Width+4,row.Height+4,PixelFormat.Format32bppArgb)){
      using(var g=Graphics.FromImage(mono))g.Clear(Color.White);
      for(int y=0;y<row.Height;y++) for(int x=0;x<row.Width;x++){
        var c=src.GetPixel(row.X+x,row.Y+y);
        int gray=channel==0?c.G:channel==1?c.B:channel==2?c.R:(c.R+c.G+c.B)/3;
        int v=Math.Max(0,Math.Min(255,(gray-black)*255/(white-black)));
        mono.SetPixel(x+2,y+2,Color.FromArgb(v,v,v));
      }
      var dest=new Bitmap(mono.Width*zoom+32,mono.Height*sy+24,PixelFormat.Format32bppArgb);
      using (var g=Graphics.FromImage(dest)){
        g.Clear(Color.White);
        g.InterpolationMode=InterpolationMode.HighQualityBicubic;
        g.PixelOffsetMode=PixelOffsetMode.Half;
        g.DrawImage(mono,new Rectangle(16,12,mono.Width*zoom,mono.Height*sy),0,0,mono.Width,mono.Height,GraphicsUnit.Pixel);
      }
      return dest;
    }
  }
  public static Bitmap InvertBlue(Bitmap src) {
    int w=src.Width,h=src.Height;
    var rect=new Rectangle(0,0,w,h);
    var sd=src.LockBits(rect,ImageLockMode.ReadOnly,PixelFormat.Format32bppArgb);
    byte[] raw=new byte[Math.Abs(sd.Stride)*h];
    System.Runtime.InteropServices.Marshal.Copy(sd.Scan0,raw,0,raw.Length);
    src.UnlockBits(sd);
    bool[] blue=new bool[w*h];
    int blueCount=0,stride=sd.Stride;
    for(int y=0;y<h;y++){
      int row=y*stride;
      for(int x=0;x<w;x++){
        int p=row+x*4;
        if(raw[p]-raw[p+2]>=40 && raw[p]>=120){blue[y*w+x]=true;blueCount++;}
      }
    }
    if(blueCount<150)return null;
    using(var bw=new Bitmap(w,h,PixelFormat.Format32bppArgb)){
      var bd=bw.LockBits(rect,ImageLockMode.WriteOnly,PixelFormat.Format32bppArgb);
      byte[] outBuf=new byte[Math.Abs(bd.Stride)*h];
      int outStride=bd.Stride;
      for(int y=0;y<h;y++){
        int rIn=y*stride,rOut=y*outStride;
        for(int x=0;x<w;x++){
          bool near=false;
          for(int dy=-2;dy<=2&&!near;dy++){
            int yy=y+dy;if(yy<0||yy>=h)continue;
            for(int dx=-2;dx<=2;dx++){int xx=x+dx;if(xx>=0&&xx<w&&blue[yy*w+xx]){near=true;break;}}
          }
          int q=rOut+x*4;
          byte v=255;
          if(near && !blue[y*w+x]){
            int p=rIn+x*4;
            int lum=(raw[p]+raw[p+1]+raw[p+2])/3;
            v=(byte)(lum>185?0:Math.Max(0,Math.Min(255,255-lum)));
          }
          outBuf[q]=v;outBuf[q+1]=v;outBuf[q+2]=v;outBuf[q+3]=255;
        }
      }
      System.Runtime.InteropServices.Marshal.Copy(outBuf,0,bd.Scan0,outBuf.Length);
      bw.UnlockBits(bd);
      var big=new Bitmap(w*3,h*3,PixelFormat.Format32bppArgb);
      using(var g=Graphics.FromImage(big)){
        g.InterpolationMode=InterpolationMode.HighQualityBicubic;
        g.PixelOffsetMode=PixelOffsetMode.Half;
        g.DrawImage(bw,0,0,big.Width,big.Height);
      }
      return big;
    }
  }
// 识字只确定位置。只有一段原文同时符合边界、字数和行序时才返回。
﻿  [DllImport("kernel32.dll",CharSet=CharSet.Unicode)]
  static extern int LCMapStringW(int locale,int flags,string src,int len,StringBuilder dst,int size);
  static string Simplify(string s) {
    var simplified=new StringBuilder(s.Length+1);
    if(s.Length>0 && LCMapStringW(0x804,0x02000000,s,-1,simplified,simplified.Capacity)>0)s=simplified.ToString();
    return s;
  }
  static bool Han(string text,int length){
    for(int i=0;i<length;i++)if(text[i]<0x3400 || text[i]>0x9fff)return false;
    return true;
  }
  // A recognised contradiction is not an OCR correction. Defer to direct selection.
  static string Check(string observed,string source){
    if(source.Length==0 || observed==source)return source;
    // Token order and values must survive OCR, even when a nearby glyph is lost.
    const string number=@"[+\-−]?\d+(?:[.,]\d+)*%?";
    var seen=Regex.Matches(observed.Normalize(NormalizationForm.FormKC),number);
    var original=Regex.Matches(source.Normalize(NormalizationForm.FormKC),number);
    if(seen.Count!=original.Count)return "";
    for(int i=0;i<seen.Count;i++)if(seen[i].Value!=original[i].Value)return "";
    observed=Norm(observed);
    string saved=Norm(source);
    if(observed==saved)return source;
    // Do not correct a visible negation or requirement into a different one.
    const string words="(?:不|未|没)?(?:允许|同意|许可|可以|准许|需要|必须|禁止|强制|硬性|拒绝|反对)|不许|不得|严禁";
    var left=Regex.Matches(observed,words);
    var right=Regex.Matches(saved,words);
    if(left.Count!=right.Count)return "";
    for(int i=0;i<left.Count;i++)if(left[i].Value!=right[i].Value)return "";
    int a=0,x=observed.Length,y=saved.Length;
    if(x==y)for(int i=0;i<x;i++)
      if(observed[i]!=saved[i] && Char.IsDigit(observed[i]) && Char.IsDigit(saved[i]))return "";
    while(a<x && a<y && observed[a]==saved[a])a++;
    while(x>a && y>a && observed[x-1]==saved[y-1]){x--;y--;}
    // A small isolated edit can be an unsaved change. Only accept a known visual confusion.
    if(x-a<=3 && y-a<=3 && !(x==y && x==a+1 && ((observed[a]=='曰' && saved[a]=='日') || (observed[a]=='苻' && saved[a]=='荷'))))return "";
    return source;
  }
  static string Norm(string s){
    if(Han(s,s.Length))return Simplify(s);
    return Regex.Replace(Simplify(s).Normalize(NormalizationForm.FormKC).ToLowerInvariant(), @"[^a-z0-9\u3400-\u9fff]", "");
  }
  // Consume non-overlapping groups in row order; return -1 when a row lacks evidence.
  static int Coverage(string[] lines,string text,int size){
    int cursor=0,total=0;
    foreach(string line in lines){
      int before=total;
      for(int j=0;j+size<=line.Length;j++){
        int at=text.IndexOf(line.Substring(j,size),cursor,StringComparison.Ordinal);
        if(at<0)continue;
        cursor=at+size;total+=size;j+=size-1;
      }
      if(total==before){
        if(size!=3 || line.Length==0 || line.Length>=size)return -1;
        int at=text.IndexOf(line,cursor,StringComparison.Ordinal);
        if(at<0)return -1;
        cursor=at+line.Length;
      }
    }
    return total;
  }
  static bool Word(char c){
    return (c>='a'&&c<='z')||(c>='A'&&c<='Z')||(c>='0'&&c<='9')||c=='_'||c=='.'||c=='-';
  }
  // Equivalent to [A-Za-z0-9_.-]+|[^\s]. Null buffers enable count-only mode.
  static int Units(string p,int[] starts,int[] ends){
    int count=0;
    for(int i=0;i<p.Length;){
      char c=p[i++];
      if(char.IsWhiteSpace(c))continue;
      if(starts!=null)starts[count]=i-1;
      if(Word(c))while(i<p.Length && Word(p[i]))i++;
      if(ends!=null)ends[count]=i;
      count++;
    }
    return count;
  }
  // Local, fixed-width CJK lines only. Use the document as a hypothesis;
  // every glyph (including punctuation) must also match the selected pixels.
  public static string SmallLine(Bitmap src,Rectangle band,string[] paragraphs,int n){
    if(n<6 || n>64 || band.Height<10 || band.Height>18 || band.Width<7*n || band.Width>13*n ||
       !new Rectangle(0,0,src.Width,src.Height).Contains(band))return "";
    var candidates=new System.Collections.Generic.List<string>();
    foreach(var p in paragraphs){
      if(p.Length!=n || Regex.IsMatch(p,@"[^一-鿿，。：；、！？]"))continue;
      if(candidates.Contains(p))return "";
      candidates.Add(p);
    }
    bool fromSub=false;
    if(candidates.Count==0 && n>=7){
      fromSub=true;
      var seen=new System.Collections.Generic.HashSet<string>();
      var dup=new System.Collections.Generic.HashSet<string>();
      foreach(var p in paragraphs){
        if(p.Length<=n || p.Length>512)continue;
        for(int i=0;i+n<=p.Length;i++){
          string sub=p.Substring(i,n);
          if(Regex.IsMatch(sub,@"[^一-鿿，。：；、！？]"))continue;
          if(!seen.Add(sub))dup.Add(sub);
        }
      }
      foreach(var sub in seen)if(!dup.Contains(sub))candidates.Add(sub);
    }
    if(candidates.Count==0 || candidates.Count>(fromSub?64:16))return "";
    if(!fromSub){
      for(int ci=candidates.Count-1;ci>=0;ci--){
        var cand=candidates[ci];
        foreach(var p in paragraphs)if(p.Length>n && p.Contains(cand)){candidates.RemoveAt(ci);break;}
      }
      if(candidates.Count==0)return "";
    }
    // WorkBuddy may composite a smaller raster. Estimate advance in thirds
    // of a pixel, excluding the selection's two-pixel right padding.
    double scale=band.Width<9*n ? .75 : 1;
    double pitch=Math.Round((band.Width/scale-2)*3/n)/3;
    int size=(int)pitch,pad=(int)(12*scale);
    if(size<9 || size>13 || pitch*scale*n>band.Width)return "";
    string matched=null;
    foreach(var text in candidates){
    using(var line=new Bitmap(36+(size+1)*n,48))
    using(var font=new Font("Microsoft YaHei",size,FontStyle.Regular,GraphicsUnit.Pixel))
    using(var refImg=new Bitmap((int)(line.Width*scale),(int)(line.Height*scale))){
      using(var g=Graphics.FromImage(line)){
        g.Clear(Color.White);
        g.TextRenderingHint=System.Drawing.Text.TextRenderingHint.ClearTypeGridFit;
        for(int i=0;i<n;i++)g.DrawString(text.Substring(i,1),font,Brushes.Black,12+(float)(pitch*i),12,StringFormat.GenericTypographic);
      }
      using(var g=Graphics.FromImage(refImg)){
        g.InterpolationMode=InterpolationMode.HighQualityBicubic;
        g.DrawImage(line,0,0,refImg.Width,refImg.Height);
      }
      // One common baseline. No character skipping, permutations or guessing.
      for(int top=pad-1;top<=pad+4;top++){
        double sum=0;
        for(int i=0;i<n;i++){
          int l=(int)Math.Round(i*pitch*scale),r=(int)Math.Round((i+1)*pitch*scale);
          double m=(r-l)*band.Height,a=0,b=0,aa=0,bb=0,ab=0;
          for(int y=0;y<band.Height;y++)for(int x=l;x<r;x++){
            int u=Math.Max(0,211-src.GetPixel(band.X+x,band.Y+y).G),v=255-refImg.GetPixel(pad+x,top+y).G;
            a+=u;b+=v;aa+=u*u;bb+=v*v;ab+=u*v;
          }
          double corr=(m*ab-a*b)/Math.Sqrt(Math.Max(1,(m*aa-a*a)*(m*bb-b*b)));
          if(corr<(scale==1?.95:.88)){sum=0;break;}
          sum+=corr;
        }
        if(sum>=n*(scale==1?.97:.95)){if(matched!=null)return "";matched=text;break;}
      }
    }
    }
    return matched??"";
  }
  public static string WholeParagraph(string[] rows,string[] paragraphs,int units){
    if(units<18 || units>240 || rows.Length==0)return "";
    string read=Norm(String.Join("",rows)),found="";
    if(read.Length<15)return "";
    string start=read.Substring(0,4),end=read.Substring(read.Length-3);
    var lines=Array.ConvertAll(rows,Norm);
    foreach(string p in paragraphs){
      if(p.Length<units || p.Length>2048 || (p.Length>units && Han(p,units+1)) || Units(p,null,null)!=units)continue;
      string full=Norm(p);
      if(full.Length<15 || !full.EndsWith(end,StringComparison.Ordinal))continue;
      if(!full.StartsWith(start,StringComparison.Ordinal) &&
         !Norm(Regex.Replace(p,@"^[a-zA-Z]{2,8}\s+","")).StartsWith(start,StringComparison.Ordinal))continue;
      int total=Coverage(lines,full,2);
      if(total*5<read.Length*3 || total*2<Math.Max(units,Regex.Replace(full,@"[a-z]+","A").Length))continue;
      if(found.Length>0)return "";
      found=p;
    }
    return Check(String.Join("",rows),found);
  }
  // A complete line only. No number, partial selection, missing glyph,
  // uncertain location or unsupported punctuation can be inferred here.
  public static string Agree(string a,string b,string[] paragraphs,int units){
    if(String.IsNullOrEmpty(a)||String.IsNullOrEmpty(b)||units<10||units>64)return "";
    const string invalid=@"[^一-鿿，。：；、！？·]";
    if(Regex.IsMatch(a+b,invalid))return "";
    string x=Norm(a),y=Norm(b),result="";
    if(x.Length<8 || y.Length<6)return "";
    foreach(string p in paragraphs){
      if(p.Length!=units||Regex.IsMatch(p,invalid))continue;
      string text=Norm(p);
      if(x.Length!=text.Length || Coverage(new[]{y},text,1)*3<text.Length*2)continue;
      // One pass must account for punctuation. A raised stop may occur at low resolution.
      string punctuation=Regex.Replace(p,@"[一-鿿]","");
      if(Regex.Replace(Regex.Replace(a,@"·$","。"),@"[一-鿿]","")!=punctuation && Regex.Replace(Regex.Replace(b,@"·$","。"),@"[一-鿿]","")!=punctuation)continue;
      // Only bridge a single OCR substitution, corroborated by the second
      // reading at the same position. Never expand a partial selection.
      int mismatch=-1;
      for(int i=0;i<x.Length;i++){
        if(text[i]==x[i])continue;
        if(mismatch>=0){mismatch=-2;break;}
        mismatch=i;
      }
      if(mismatch==-2)continue;
      if(mismatch>=0){
        if(Regex.IsMatch(x[mismatch].ToString()+text[mismatch].ToString(),@"[不未否无非莫禁没勿一二三四五六七八九十百千万亿]"))return "";
        int start=Math.Max(0,mismatch-2),stop=Math.Min(text.Length,Math.Max(3,mismatch+1));
        if(y.Length<stop || String.CompareOrdinal(text,start,y,start,stop-start)!=0)continue;
      }
      if(result.Length>0)return "";
      result=p;
    }
    if(result.Length>0){
      foreach(var longer in paragraphs)
        if(longer.Length>result.Length && longer.Contains(result))return "";
    }
    return result;
  }
  public static string MatchText(string[] rows,string[] paragraphs,int units){
    if(units<4 || units>999 || rows.Length==0)return "";
    string raw=String.Join("",rows), first=Norm(raw),result="",alternative="",nearResult="";
    if(first.Length<6)return "";
    int nearCount=0;
    var lines=Array.ConvertAll(rows,Norm);
    string begin=first.Substring(0,first.Length>=14?2:3),end=first.Substring(first.Length-begin.Length);
    bool ambiguous=false,relaxed=first.Length>=14 && units<=180;
    string tail=rows.Length==1 && Regex.IsMatch(raw,@"[A-Za-z0-9]$")?Regex.Match(raw,@"[A-Za-z0-9_.-]+$").Value:"";
    int[] starts=null,ends=null;
    for(int pi=0;pi<paragraphs.Length;pi++){
      string p=paragraphs[pi];
      if(p.Length>16000)continue;
      string folded=Norm(p);
      if(!folded.Contains(begin))continue;
      if(rows.Length>1 && pi+1<paragraphs.Length && p.Length<16000)p+="\n"+paragraphs[pi+1];
      if(p.Length<units || p.Length>16000)continue;
      bool plain=p.Length==folded.Length && Han(p,p.Length);
      if(!plain && (starts==null || starts.Length<p.Length)){starts=new int[p.Length];ends=new int[p.Length];}
      int count=plain?p.Length:Units(p,starts,ends);
      string simple=plain?folded:Simplify(p);
      for(int k=0;k+units<=count;k++){
        if(plain){
          k=folded.IndexOf(begin,k,StringComparison.Ordinal);
          if(k<0 || k+units>count)break;
        }
        int a=plain?k:starts[k],b=plain?k+units:ends[k+units-1],last=plain?b-1:starts[k+units-1];
        if(Char.IsLowSurrogate(p[a]) || Char.IsHighSurrogate(p[b-1]))continue;
        if(b<p.Length && p[b]==raw[raw.Length-1] && p[b-1]!=p[b] && Char.IsPunctuation(p[b]))continue;
        if(tail.Length>=3 && b-last>=tail.Length && String.CompareOrdinal(p,last,tail,0,tail.Length)==0 &&
           Regex.Replace(p.Substring(a,last-a+tail.Length),@"\s","")==raw)b=last+tail.Length;
        int len=b-a;
        if(len>2048 || len<first.Length*0.7 || len>first.Length*2.2)continue;
        bool alt=relaxed && p[b-1]==raw[raw.Length-1] && (String.CompareOrdinal(p,a,raw,0,2)==0 || p[a]<=127);
        string candidate=p.Substring(a,len),norm=Norm(candidate);
        if(!alt && rows.Length!=2 && simple.Length==p.Length && p[b-1]>='\u4e00' && p[b-1]<='\u9fff' && simple[b-1]!=end[end.Length-1]){
          if(rows.Length==1 && first.Length>=7 && units<=64 && norm.Length==first.Length && norm.StartsWith(begin,StringComparison.Ordinal)){
            int diffs=0,diffAt=-1;
            for(int ci=0;ci<norm.Length;ci++){if(first[ci]!=norm[ci]){diffs++;diffAt=ci;}}
            if(diffs==1 && diffAt>=norm.Length-begin.Length && !Regex.IsMatch(first[diffAt].ToString()+norm[diffAt].ToString(),@"[不未否无非莫禁没勿一二三四五六七八九十百千万亿]")){
              nearCount++; nearResult=candidate;
            }
          }
          continue;
        }
        if(!alt && p[a]>='\u4e00' && p[a]<='\u9fff' && simple.Length==p.Length && simple[a]!=begin[0])continue;
        if(alt && norm.Length>=14 && norm.Length<=256 &&
            (String.CompareOrdinal(p,a,raw,0,2)==0 || (Regex.IsMatch(candidate,@"^[A-Za-z]{2,8}\s+") &&
            Regex.Replace(candidate,@"^[A-Za-z]{2,8}\s+","").StartsWith(raw.Substring(0,4),StringComparison.Ordinal) && norm.EndsWith(end,StringComparison.Ordinal))) &&
            Coverage(lines,norm,2)*5>=3*Math.Max(first.Length,norm.Length)){
          if(alternative.Length>0)ambiguous=true;
          alternative=candidate;
        }
        if(!norm.StartsWith(begin,StringComparison.Ordinal))continue;
        if(!norm.EndsWith(end,StringComparison.Ordinal) &&
           !(rows.Length==2 && a==0 && len==p.Length && p.Contains("\n") && norm.Length>=24 &&
             Regex.IsMatch(raw,@"[。．.]$") && p.EndsWith("。") && lines[1].Length>=8 &&
             Norm(p.Split('\n')[1]).StartsWith(lines[1].Substring(0,4),StringComparison.Ordinal))){
          if(rows.Length==1 && first.Length>=7 && units<=64 && norm.Length==first.Length &&
             !(p[b-1]=='。' && !Regex.IsMatch(raw,@"[。．.]$"))){
            int diffs=0,diffAt=-1;
            for(int ci=0;ci<norm.Length;ci++){if(first[ci]!=norm[ci]){diffs++;diffAt=ci;}}
            if(diffs==1 && diffAt>=norm.Length-begin.Length && !Regex.IsMatch(first[diffAt].ToString()+norm[diffAt].ToString(),@"[不未否无非莫禁没勿一二三四五六七八九十百千万亿]")){
              nearCount++; nearResult=candidate;
            }
          }
          continue;
        }
        if(Coverage(lines,norm,3)*2<norm.Length)continue;
        if(result.Length>0)return "";
        result=candidate;
      }
    }
    if(result.Length>0 || ambiguous)return Check(raw,result);
    if(alternative.Length>0)return Check(raw,alternative);
    return nearCount==1 ? Check(raw,nearResult) : "";
  }
}
'@
}
function Read-MarkedWord($bmp,$seed,$mark) {
  $lines=[SelectionLines]::Locate($bmp,$seed,[Drawing.Rectangle]::new(0,0,$bmp.Width,$bmp.Height))
  $narrow=!$lines
  if($narrow){
    if($seed.Height -gt 27 -or $mark.count -lt 10 -or $mark.count -gt 64 -or
       $seed.Width -lt 0.45*$seed.Height*$mark.count -or $seed.Width -gt 1.3*$seed.Height*$mark.count){return ''}
    $lines=@($seed)
  }
  if(!$narrow){
  $parts=foreach($row in $lines){
    $line=if ($row.Height -gt 13){[SelectionLines]::Render($bmp,$row,3,70,190,2,3)}else{[SelectionLines]::Render($bmp,$row,4,110,185,2,4)}
    try { (Run-OcrOnBitmap $line) -replace '\s+','' } finally { $line.Dispose() }
  }
  if($lines.Count -eq 2 -and @($parts).Count -eq 2 -and !$parts[1] -and $lines[1].Width -lt 100 -and $lines[0].Width -lt 840){
    # 短尾行独立识别为空时，把同一选区的两行并排再读一次。
    $strip=[Drawing.Bitmap]::new(3900,120)
    try {
      $g=[Drawing.Graphics]::FromImage($strip)
      try {
        $g.Clear([Drawing.Color]::White)
        $at=0
        foreach($row in $lines){
          $tile=[SelectionLines]::Render($bmp,$row,4,110,185,2,4)
          try{$g.DrawImageUnscaled($tile,$at,0);$at+=$tile.Width-16}finally{$tile.Dispose()}
        }
      }finally{$g.Dispose()}
      $parts=(Run-OcrOnBitmap $strip) -replace '\s+',''
    }finally{$strip.Dispose()}
  }
  if(!$parts -and !$narrow -and !($lines.Count -eq 1 -and $seed.Height -le 23 -and $mark.count -ge 6 -and $mark.count -le 64)){return ''}
  }
  $file=Get-Item -LiteralPath $mark.file -ErrorAction Stop
  if($file.Length -gt 33554432 -or $file.LastWriteTimeUtc.Ticks -ne $mark.stamp){return ''}
  Add-Type -AssemblyName System.IO.Compression.FileSystem
  $z=[IO.Compression.ZipFile]::OpenRead($file.FullName)
  try{
    $body=$z.GetEntry('word/document.xml')
    if(!$body -or $body.Length -gt 4194304){return ''}
    $settings=[Xml.XmlReaderSettings]::new()
    $settings.XmlResolver=$null
    $settings.DtdProcessing=[Xml.DtdProcessing]::Prohibit
    $settings.MaxCharactersInDocument=4194304
    $reader=[Xml.XmlReader]::Create($body.Open(),$settings)
    $xml=[Xml.XmlDocument]::new()
    $xml.XmlResolver=$null
    $xml.PreserveWhitespace=$true
    try{$xml.Load($reader)}finally{$reader.Dispose()}
    $paragraphs=foreach($para in $xml.GetElementsByTagName('w:p')){
      if(!$para.SelectSingleNode(".//*[local-name()='vanish' or local-name()='webHidden' or local-name()='del' or local-name()='instrText']")){
        ($para.GetElementsByTagName('w:t')|ForEach-Object InnerText) -join ''
      }
    }
    if($lines.Count -eq 1){
      $small=[SelectionLines]::SmallLine($bmp,$seed,[string[]]$paragraphs,$mark.count)
      if($small){return $small}
    }
    if(!$parts -and !$narrow){return ''}
    if($narrow){
      # Only isolated single lines, not a generic fuzzy document search.
      # Read independently in two colour channels after adjusting glyph size.
      $w=$mark.count*15
      $h=[int][Math]::Round($seed.Height*$w/$seed.Width)
      $tmp=[Drawing.Bitmap]::new([int]$w,[int]$h)
      try{
        $g=[Drawing.Graphics]::FromImage($tmp)
        $area=[Drawing.Rectangle]::new(0,0,$w,$h)
        try{
          $g.InterpolationMode=[Drawing.Drawing2D.InterpolationMode]::HighQualityBicubic
          $g.PixelOffsetMode=[Drawing.Drawing2D.PixelOffsetMode]::Half
          $g.DrawImage($bmp,$area,$seed,[Drawing.GraphicsUnit]::Pixel)
        }finally{$g.Dispose()}
        $views=foreach($m in @(@(2,85,245,1),@(3,65,220,0))){
          $tile=[SelectionLines]::Render($tmp,$area,$m[0],$m[1],$m[2],$m[3],$m[0])
          try{[string]((Run-OcrOnBitmap $tile) -replace '\s+','')}finally{$tile.Dispose()}
        }
      }finally{$tmp.Dispose()}
      if(@($views).Count -ne 2){return ''}
      return [SelectionLines]::Agree($views[0],$views[1],[string[]]$paragraphs,$mark.count)
    }
    $exact=[SelectionLines]::MatchText([string[]]$parts,[string[]]$paragraphs,$mark.count)
    if($exact -or $lines.Count -gt 5 -or $lines[0].Height -gt 15){return $exact}
    # 仅重读本帧的高亮小字一次，换用较低放大倍率以保留字形，返回文档里核对过的原文。
    $sharp=foreach($row in $lines){
      $tile=[SelectionLines]::Render($bmp,$row,2,70,184,2,2)
      try{(Run-OcrOnBitmap $tile) -replace '\s+',''}finally{$tile.Dispose()}
    }
    $whole=[SelectionLines]::WholeParagraph([string[]]$sharp,[string[]]$paragraphs,$mark.count)
    if($whole){return $whole}
    $second=[SelectionLines]::MatchText([string[]]$sharp,[string[]]$paragraphs,$mark.count)
    if($second -or $lines.Count -ne 1 -or $seed.Height -gt 23 -or $mark.count -lt 6 -or $mark.count -gt 64){return $second}
    # Keep the entire band (including the top glyphs) and try three bounded
    # contrast/scale settings. Accept only the original strict DOCX match.
    foreach($mode in @(@(2,85,183,2),@(3,65,220,0),@(2,85,245,1))){
      $tile=[SelectionLines]::Render($bmp,$seed,$mode[0],$mode[1],$mode[2],$mode[3],$mode[0])
      try{$view=(Run-OcrOnBitmap $tile) -replace '\s+',''}finally{$tile.Dispose()}
      if(!$view){continue}
      # A tiny full stop can appear as a raised dot. Require the other rendering to confirm it.
      if($view.EndsWith('·') -and (@($sharp)[0] -match '。$' -or @($parts)[0] -match '。$')){$view=$view.Substring(0,$view.Length-1)+'。'}
      $hit=[SelectionLines]::MatchText([string[]]@($view),[string[]]$paragraphs,$mark.count)
      if($hit){return $hit}
    }
    return ''
  } finally {$z.Dispose()}
}

function Get-DragBand($frame,$fg,$drag) {
  return [LxHighlight]::Drag($frame,($drag.x-$fg.left),($drag.y-$fg.top),($drag.endX-$fg.left),($drag.endY-$fg.top))
}
function Read-EnlargedBand($band,$scale=2.5) {
  $big=[Drawing.Bitmap]::new($band,([int]($band.Width*$scale)),([int]($band.Height*$scale)))
  try {return ((Run-OcrOnBitmap $big) -replace '(?<=[一-龥：]) +(?=[一-龥：。])','').Trim()}
  finally {$big.Dispose()}
}
function Read-BlueSelectionBand($band) {
  $big=[SelectionLines]::InvertBlue($band)
  if(!$big){return ''}
  try{return ((Run-OcrOnBitmap $big) -replace '(?<=[一-鿿：，]) +(?=[一-鿿：。，])','').Trim()}
  finally{$big.Dispose()}
}
function Read-DragBand($band) {
  $raw=Read-EnlargedBand $band
  $cells=[LxHighlight]::ShortGrid($band)
  if([LxHighlight]::Fits($band,$cells,$raw)){return $raw}
  if(!$cells -or $raw -match '复制|添加到对话|临时对话'){
    $blueText=Read-BlueSelectionBand $band
    if($blueText -and $blueText -match '[一-鿿]{2,}'){return $blueText}
    if(!$cells -and $raw -match '[一-鿿]\s*[A-Za-z]\s*[一-鿿]'){
      $w3=[Math]::Max(1,[int]($band.Width*3)); $h3=[Math]::Max(1,[int]($band.Height*3))
      $big3=[Drawing.Bitmap]::new($w3,$h3,[Drawing.Imaging.PixelFormat]::Format32bppArgb)
      try{
        $g3=[Drawing.Graphics]::FromImage($big3)
        try{
          $g3.InterpolationMode=[Drawing.Drawing2D.InterpolationMode]::HighQualityBicubic
          $g3.PixelOffsetMode=[Drawing.Drawing2D.PixelOffsetMode]::Half
          $g3.DrawImage($band,0,0,$w3,$h3)
        }finally{$g3.Dispose()}
        $hq=((Run-OcrOnBitmap $big3) -replace '(?<=[一-鿿：，]) +(?=[一-鿿：。，])','').Trim()
        if($hq -and $hq -notmatch '[一-鿿]\s*[A-Za-z]\s*[一-鿿]'){return $hq}
      }finally{$big3.Dispose()}
    }
  }
  if($cells -and $raw -match '[一-龥]'){
    $alternative=Read-EnlargedBand $band 2
    if([LxHighlight]::Fits($band,$cells,$alternative)){return $alternative}
    if($raw.Length -ne $cells -or $raw -cne $alternative){
      $smaller=Read-EnlargedBand $band 1.5
      $resolved=[LxHighlight]::Resolve($band,$cells,[string[]]@($raw,$alternative,$smaller))
      if($resolved){return $resolved}
    }
  }
  if(!$cells -and !$raw){return ''}
  # One bounded retry on the same pixels. Do not sample adjacent text.
  $tile=($cells -gt 0 -and $cells -le 5 -and (!$raw -or $raw.Length -eq $cells))
  $pad=[int][Math]::Round($band.Height/4)
  $width=if($tile){3*$band.Width}else{$band.Width+2*$pad}
  $strip=[Drawing.Bitmap]::new($width,$band.Height)
  try {
    $g=[Drawing.Graphics]::FromImage($strip)
    try {
      $g.Clear([Drawing.Color]::White)
      if($tile){foreach($i in 0,1,2){$g.DrawImageUnscaled($band,($i*$band.Width),0)}}
      else{$g.DrawImageUnscaled($band,$pad,0)}
    } finally {$g.Dispose()}
    $retry=Read-EnlargedBand $strip
      if(!$retry){return ''}
      if($raw -and $retry -ceq $raw -and (!$cells -or $raw.Length -eq $cells)){return $raw}
    if($tile){
        $retry=$retry -replace '\s',''
      if($retry.Length -lt $cells){return ''}
      $first=$retry.Substring(0,$cells)
        if($raw -and $raw -cne $first){return ''}
      $body=$first -replace '\p{P}$',''
      if($body -match '^[一-龥]+$' -and ($retry -ceq ($first*3) -or $retry -ceq ($first+$body+$body))){return $first}
      return ''
    }
      if($raw.Length -ne $cells -and $retry.Length -eq $cells -and $retry -match '^[一-龥，。：；、！？]+$'){return $retry}
      return ''
  }finally{$strip.Dispose()}
}
function Get-SelectedDocument($fg) {
  if ($fg.proc -eq 'WorkBuddy-app.exe') {
    $view=[LxOcr.WordView]::Read($fg.raw,$fg.pid)
    if (!$view) {return 'native_focus'}
    $uri=[Uri]$view.Url
    if ($uri.Scheme -ne 'http' -or $uri.Host -ne '127.0.0.1' -or $uri.AbsolutePath -ne '/static/doc/pc.html' -or $uri.Query -notmatch '[?&]localFilePath=([^&]+)'){return 'url'}
    $file=[Uri]::UnescapeDataString($matches[1].Replace('+',' '))
    if ($file -notmatch '^[A-Za-z]:[\\/][^:]+\.docx$' -or [IO.Path]::GetFileName($file) -ne $view.Name){return 'unbound'}
    $stamp=(Get-Item -LiteralPath $file -ErrorAction Stop).LastWriteTimeUtc.Ticks
    return @{file=$file;stamp=$stamp;rect=$view.Bounds;count=$view.Count;key=($view.Url+'|'+$stamp)}
  }
}
function Get-Highlight($bmp,$fg,$mark) {
  $r=$mark.rect
  return [LxHighlight]::Crop($bmp,$mark.count,($r.Left-$fg.left),($r.Top-$fg.top),($r.Right-$fg.left),($r.Bottom-$fg.top),[bool]$mark.file)
}
`;

