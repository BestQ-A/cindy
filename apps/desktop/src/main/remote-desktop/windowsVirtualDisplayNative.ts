import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

/** Standalone prototype bridge. No service, elevation, driver installation or unlock path. */
const nativeSource = String.raw`
using System;
using System.Collections.Generic;
using System.Runtime.InteropServices;
using System.Text;
public class CindyVirtualDisplayNative {
 [StructLayout(LayoutKind.Sequential, CharSet=CharSet.Unicode)]
 public struct Device {
  public int cb;
  [MarshalAs(UnmanagedType.ByValTStr, SizeConst=32)] public string name;
  [MarshalAs(UnmanagedType.ByValTStr, SizeConst=128)] public string description;
  public int flags;
  [MarshalAs(UnmanagedType.ByValTStr, SizeConst=128)] public string id;
  [MarshalAs(UnmanagedType.ByValTStr, SizeConst=128)] public string key;
 }
 public class Display {
  public string name, adapter, monitorId, mode;
  public int x,y,width,height,orientation,frequency;
  public bool primary;
 }
 [DllImport("user32.dll", CharSet=CharSet.Unicode)] static extern bool EnumDisplayDevices(string name,uint index,ref Device device,uint flags);
 [DllImport("user32.dll", CharSet=CharSet.Unicode)] static extern bool EnumDisplaySettingsEx(string name,int index,IntPtr mode,uint flags);
 [DllImport("user32.dll", CharSet=CharSet.Unicode)] static extern int ChangeDisplaySettingsEx(string name,IntPtr mode,IntPtr window,uint flags,IntPtr param);
 [DllImport("user32.dll")] static extern IntPtr OpenInputDesktop(uint flags,bool inherit,uint access);
 [DllImport("user32.dll", CharSet=CharSet.Unicode)] static extern bool GetUserObjectInformation(IntPtr handle,int index,StringBuilder text,int length,out int needed);
 [DllImport("user32.dll")] static extern bool CloseDesktop(IntPtr handle);
 [DllImport("user32.dll")] public static extern bool SetProcessDpiAwarenessContext(IntPtr context);
 [DllImport("user32.dll")] static extern bool SetCursorPos(int x,int y);
 [StructLayout(LayoutKind.Sequential)] public struct Point { public int x,y; }
 [DllImport("user32.dll")] public static extern bool GetCursorPos(out Point point);
 public static string InputDesktop() {
  var h=OpenInputDesktop(0,false,1); if(h==IntPtr.Zero) return "unavailable";
  try { int n; var b=new StringBuilder(256); return GetUserObjectInformation(h,2,b,512,out n)?b.ToString():"unknown"; }
  finally { CloseDesktop(h); }
 }
 public static Display[] Inspect() {
  var list=new List<Display>();
  for(uint i=0;;i++) {
   var d=new Device(); d.cb=Marshal.SizeOf(typeof(Device));
   if(!EnumDisplayDevices(null,i,ref d,0)) break;
   if((d.flags & 1)==0 || (d.flags & 8)!=0) continue;
   var p=Marshal.AllocHGlobal(220);
   try {
    Marshal.Copy(new byte[220],0,p,220); Marshal.WriteInt16(p,68,220);
    if(!EnumDisplaySettingsEx(d.name,-1,p,0)) throw new Exception("ENUM_MODE_FAILED");
    if(Marshal.ReadInt16(p,70)!=0) throw new Exception("DRIVER_EXTRA_UNSUPPORTED");
    var bytes=new byte[220]; Marshal.Copy(p,bytes,0,220);
    var m=new Device(); m.cb=Marshal.SizeOf(typeof(Device)); EnumDisplayDevices(d.name,0,ref m,1);
    list.Add(new Display { name=d.name,adapter=d.description,monitorId=m.id ?? "",mode=Convert.ToBase64String(bytes),
     x=Marshal.ReadInt32(p,76),y=Marshal.ReadInt32(p,80),width=Marshal.ReadInt32(p,172),height=Marshal.ReadInt32(p,176),
     orientation=Marshal.ReadInt32(p,84),frequency=Marshal.ReadInt32(p,184),primary=(d.flags & 4)!=0 });
   } finally { Marshal.FreeHGlobal(p); }
  }
  return list.ToArray();
 }
 public static void Stage(string name,string mode,int x,int y,bool primary,bool test) {
  var bytes=Convert.FromBase64String(mode); if(bytes.Length!=220) throw new Exception("BAD_MODE");
  var p=Marshal.AllocHGlobal(220);
  try {
   Marshal.Copy(bytes,0,p,220); Marshal.WriteInt32(p,76,x); Marshal.WriteInt32(p,80,y);
   Marshal.WriteInt32(p,72,Marshal.ReadInt32(p,72)|0x20);
   // CDS_TEST first; staging writes the user's display registry, then one global apply.
   uint flags=test?2u:(0x10000001u | (primary?0x10u:0u));
   int code=ChangeDisplaySettingsEx(name,p,IntPtr.Zero,flags,IntPtr.Zero);
   if(code!=0) throw new Exception("DISPLAY_CHANGE_"+code);
  } finally { Marshal.FreeHGlobal(p); }
 }
 public static void Commit() {
  int code=ChangeDisplaySettingsEx(null,IntPtr.Zero,IntPtr.Zero,0,IntPtr.Zero);
  if(code!=0) throw new Exception("DISPLAY_COMMIT_"+code);
 }
 public static Point MovePointer(int x,int y) {
  if(!SetCursorPos(x,y)) throw new Exception("POINTER_FAILED");
  Point p; if(!GetCursorPos(out p)) throw new Exception("POINTER_READ_FAILED"); return p;
 }
}
`;

export interface WindowsVirtualMonitor {
  name: string;
  adapter: string;
  monitorId: string;
  mode: string;
  x: number;
  y: number;
  width: number;
  height: number;
  orientation: number;
  frequency: number;
  primary: boolean;
}
export interface WindowsVirtualSnapshot {
  displays: WindowsVirtualMonitor[];
  inputDesktop: string;
  sessionId: number;
  physicalPower: 'unknown';
}

/** A new DPI-aware process per operation avoids contaminating Electron's DPI context. */
export async function runWindowsVirtualNative<T>(
  operation: 'inspect' | 'apply' | 'probe',
  payload: unknown = {},
): Promise<T> {
  if (process.platform !== 'win32') throw new Error('WINDOWS_ONLY');
  const script = `$ErrorActionPreference='Stop'
Add-Type -TypeDefinition @'
${nativeSource}
'@
[void][CindyVirtualDisplayNative]::SetProcessDpiAwarenessContext([IntPtr](-4))
$p = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('${Buffer.from(JSON.stringify(payload)).toString('base64')}')) | ConvertFrom-Json
function Snapshot {
 @{ displays=@([CindyVirtualDisplayNative]::Inspect()); inputDesktop=[CindyVirtualDisplayNative]::InputDesktop(); sessionId=[Diagnostics.Process]::GetCurrentProcess().SessionId; physicalPower='unknown' }
}
${
  operation === 'inspect'
    ? 'Snapshot | ConvertTo-Json -Depth 8 -Compress'
    : `
if ([CindyVirtualDisplayNative]::InputDesktop() -cne 'Default') { throw 'INTERACTIVE_DESKTOP_UNAVAILABLE' }
${
  operation === 'apply'
    ? `
$now=@([CindyVirtualDisplayNative]::Inspect())
if($p.sessionId -ne [Diagnostics.Process]::GetCurrentProcess().SessionId -or $now.Count -ne $p.displays.Count) { throw 'TOPOLOGY_CHANGED' }
foreach($d in $p.displays) {
 $match=@($now | Where-Object { $_.name -ceq $d.name -and $_.monitorId -ceq $d.monitorId -and $_.adapter -ceq $d.adapter })
 if($match.Count -ne 1) { throw 'TOPOLOGY_CHANGED' }
 [CindyVirtualDisplayNative]::Stage($d.name,$d.mode,$d.x,$d.y,$d.primary,$true)
}
foreach($d in $p.displays) { [CindyVirtualDisplayNative]::Stage($d.name,$d.mode,$d.x,$d.y,$d.primary,$false) }
[CindyVirtualDisplayNative]::Commit()
Snapshot | ConvertTo-Json -Depth 8 -Compress
`
    : `
Add-Type -AssemblyName System.Windows.Forms
Add-Type -AssemblyName System.Drawing
$d = @([CindyVirtualDisplayNative]::Inspect() | Where-Object { $_.name -ceq $p.name -and $_.monitorId -ceq $p.monitorId })
if($d.Count -ne 1) { throw 'DISPLAY_MISSING' }; $d=$d[0]
$f=New-Object Windows.Forms.Form
$b=$null; $g=$null
$oldPoint=New-Object CindyVirtualDisplayNative+Point
if(-not [CindyVirtualDisplayNative]::GetCursorPos([ref]$oldPoint)) { throw 'POINTER_READ_FAILED' }
try {
 $f.Text='Cindy virtual display probe'; $f.StartPosition='Manual'; $f.FormBorderStyle='None'
 $f.BackColor=[Drawing.Color]::Magenta
 $f.SetBounds(($d.x+32),($d.y+32),128,128); $f.Show(); $f.Refresh(); [Windows.Forms.Application]::DoEvents()
 $b=New-Object Drawing.Bitmap(128,128); $g=[Drawing.Graphics]::FromImage($b)
 $g.CopyFromScreen(($d.x+32),($d.y+32),0,0,$b.Size)
 $pixel=$b.GetPixel(64,64)
 $point=[CindyVirtualDisplayNative]::MovePointer(($d.x+96),($d.y+96))
 @{display=$d.name; windowX=$f.Left;windowY=$f.Top;captureWidth=128;captureHeight=128;centerArgb=$pixel.ToArgb();expectedArgb=[Drawing.Color]::Magenta.ToArgb();pointerX=$point.x;pointerY=$point.y} | ConvertTo-Json -Compress
} finally {
 if($g){$g.Dispose()}; if($b){$b.Dispose()}; $f.Close();$f.Dispose()
 if([CindyVirtualDisplayNative]::InputDesktop() -ceq 'Default') { [void][CindyVirtualDisplayNative]::MovePointer($oldPoint.x,$oldPoint.y) }
}
`
}`
}`;
  const { stdout } = await promisify(execFile)(
    'powershell.exe',
    [
      '-NoLogo',
      '-NoProfile',
      '-NonInteractive',
      '-EncodedCommand',
      Buffer.from(script, 'utf16le').toString('base64'),
    ],
    { windowsHide: true, timeout: 30_000, maxBuffer: 1024 * 1024 },
  );
  return JSON.parse(stdout.replace(/^\uFEFF/, '').trim()) as T;
}
