// Fixed program. Only window-addressed messages, no global keyboard or pointer injection.
export const winInput=String.raw`
$ErrorActionPreference='Stop'
[Console]::InputEncoding=[Text.UTF8Encoding]::new($false)
$q=[Console]::ReadLine() | ConvertFrom-Json
Add-Type -AssemblyName System.Drawing
Add-Type -ReferencedAssemblies System.Drawing -TypeDefinition @'
using System;
using System.Drawing;
using System.Runtime.InteropServices;
public class Target {
  [StructLayout(LayoutKind.Sequential)] public struct Rect { public int x,y,r,b; }
  [StructLayout(LayoutKind.Sequential)] public struct Info {
    public int size,flags; public IntPtr active,focus,capture,menu,move,caret; public Rect rect;
  }
  [DllImport("user32.dll")] static extern bool GetClientRect(IntPtr h,out Rect r);
  [DllImport("user32.dll")] static extern bool PrintWindow(IntPtr h,IntPtr dc,uint flags);
  [DllImport("user32.dll")] static extern uint GetWindowThreadProcessId(IntPtr h,out int pid);
  [DllImport("user32.dll")] static extern bool GetGUIThreadInfo(uint thread,ref Info info);
  [DllImport("user32.dll")] static extern IntPtr ChildWindowFromPointEx(IntPtr h,Point pt,uint flags);
  [DllImport("user32.dll")] static extern int MapWindowPoints(IntPtr a,IntPtr b,ref Point pt,uint count);
  [DllImport("user32.dll")] static extern IntPtr GetAncestor(IntPtr h,uint flag);
  [DllImport("user32.dll")] static extern bool IsIconic(IntPtr h);
  [DllImport("user32.dll")] static extern IntPtr SendMessageTimeout(IntPtr h,int m,int w,int l,uint flags,uint ms,out IntPtr res);
  public IntPtr root,h,focus;
  public int pid,width,height;
  public Target(IntPtr win) {
    root=h=win;
    uint thread=GetWindowThreadProcessId(root,out pid);
    Rect r;
    if(thread==0||IsIconic(root)||!GetClientRect(root,out r)||r.r<=0||r.b<=0||r.r>7680||r.b>4320) throw new Exception();
    width=r.r; height=r.b;
    Info info=new Info(); info.size=Marshal.SizeOf(info);
    if(GetGUIThreadInfo(thread,ref info)) focus=info.focus;
  }
  public string Snapshot(){
    using(Bitmap b=new Bitmap(width,height)){
      using(Graphics g=Graphics.FromImage(b)){
        IntPtr dc=g.GetHdc();
        try {if(!PrintWindow(root,dc,3)) throw new Exception();} finally {g.ReleaseHdc(dc);}
      }
      using(var s=new System.IO.MemoryStream()){
        b.Save(s,System.Drawing.Imaging.ImageFormat.Png);
        return Convert.ToBase64String(s.ToArray());
      }
    }
  }
  void Check(){
    int id; GetWindowThreadProcessId(h,out id);
    if(id!=pid||GetAncestor(h,2)!=root) throw new Exception();
  }
  void Send(int msg,int w,int l){
    Check(); IntPtr res;
    if(SendMessageTimeout(h,msg,w,l,2,400,out res)==IntPtr.Zero) throw new Exception();
  }
  int Pos(Point point,IntPtr dest){
    MapWindowPoints(root,dest,ref point,1); return (point.X&65535)|(point.Y<<16);
  }
  Point At(int x,int y){return new Point(x*(width-1)/1000,y*(height-1)/1000);}
  public void Act(string kind,string text,int key,int x,int y,int u,int v){
    if(kind=="key"||kind=="type"){
      h=focus; Check();
      if(kind=="type") foreach(char c in text) Send(258,c,1);
      else {Send(256,key,1);Send(257,key,unchecked((int)0xc0000001));}
      return;
    }
    Point start=At(x,y);
    for(int i=0;i<20;i++){
      Point pt=start; MapWindowPoints(root,h,ref pt,1);
      IntPtr next=ChildWindowFromPointEx(h,pt,7);
      if(next==IntPtr.Zero||next==h)break;
      h=next; Check();
    }
    int pos=Pos(start,h);
    if(kind=="scroll"){Send(522,key<<16,Pos(start,IntPtr.Zero));return;}
    Send(512,0,pos);
    if(kind=="move")return;
    bool right=kind=="right";
    Send(right?516:513,right?2:1,pos);
    try {
      if(kind=="drag") for(int i=1;i<=12;i++){
        pos=Pos(At(x+(u-x)*i/12,y+(v-y)*i/12),h);
        Send(512,1,pos);
      }
    } finally { Send(right?517:514,0,pos); }
    if(kind=="double"){ Send(515,1,pos); Send(514,0,pos); }
  }
}
'@
$t=[Target]::new([IntPtr][long]$q.win)
$p=Get-Process -Id $t.pid
if ($p.Id -eq $q.exclude -or $p.ProcessName -match '^(CredentialUIBroker|LogonUI|consent|KeePass.*|1Password|Bitwarden|LockApp|WindowsTerminal|powershell.*|cmd|pwsh|electron|LuminaraDesktop)$') {throw 'Restricted'}
$png=$t.Snapshot()
$stamp="$($p.Id):$($p.StartTime.Ticks):$($t.focus):"+[Convert]::ToBase64String([Security.Cryptography.SHA256]::Create().ComputeHash([Convert]::FromBase64String($png)))
if($q.g){
  if($q.stamp -cne $stamp){throw 'Changed'}
  $g=$q.g
  $a=if($g.at){$g.at}else{500,500}
  $b=if($g.to){$g.to}else{0,0}
  $t.Act($g.kind,$g.text,$q.key,$a[0],$a[1],$b[0],$b[1])
  [Console]::WriteLine('{}')
} else { [Console]::WriteLine((@{stamp=$stamp;png=$png;pid=$p.Id}|ConvertTo-Json -Compress)) }
`;
