param(
  [string]$Action = 'status',
  [string]$CachePath = '',
  [switch]$Force
)
$ErrorActionPreference = 'Stop'

# WeChat UIA capability probe (self-contained).
#
# Why this file exists: the send path does NOT need UI Automation - it works on screenshots and
# OCR. UIA would only replace three "senses" (chat identity, input rectangle, text read-back)
# and it is only available when the client actually exposes a control tree. That depends on the
# WeChat build, so the app has to be able to answer "does THIS client support it?" on its own:
#   - find the gate byte in Weixin.dll (PE scan, no external tooling),
#   - flip it, read the accessibility tree, and ALWAYS put the byte back,
#   - cache the verdict per DLL identity so it runs once per WeChat build.
#
# Actions:
#   status -> report the window/dll identity and the cached verdict (touches nothing)
#   probe  -> if the identity is unknown (or -Force), scan + flip + measure + restore + cache
#
# Output: single-line JSON on stdout.
# NOTE: keep this file ASCII-only (PS 5.1 parses no-BOM scripts as ANSI).

try { [Console]::OutputEncoding = New-Object System.Text.UTF8Encoding($false) } catch { }

$src = @'
using System;
using System.Collections.Generic;
using System.Runtime.InteropServices;
using System.Text;

public class WxUia {
  // ---- window / process -------------------------------------------------
  public delegate bool EnumProc(IntPtr h, IntPtr l);
  [DllImport("user32.dll")] public static extern bool EnumWindows(EnumProc cb, IntPtr l);
  [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr h);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern int GetWindowTextW(IntPtr h, StringBuilder s, int n);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern int GetClassNameW(IntPtr h, StringBuilder s, int n);
  [DllImport("user32.dll")] public static extern IntPtr GetWindow(IntPtr h, uint cmd);
  [DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr h, int cmd);
  [DllImport("user32.dll")] public static extern int GetWindowThreadProcessId(IntPtr h, out int pid);
  [DllImport("kernel32.dll")] public static extern IntPtr OpenProcess(uint access, bool inherit, int pid);
  [DllImport("kernel32.dll")] public static extern bool CloseHandle(IntPtr h);
  [DllImport("kernel32.dll")] public static extern bool ReadProcessMemory(IntPtr h, IntPtr addr, byte[] buf, IntPtr size, out IntPtr read);
  [DllImport("kernel32.dll")] public static extern bool WriteProcessMemory(IntPtr h, IntPtr addr, byte[] buf, IntPtr size, out IntPtr written);
  [DllImport("kernel32.dll")] public static extern IntPtr CreateToolhelp32Snapshot(uint flags, int pid);
  [DllImport("kernel32.dll", CharSet = CharSet.Unicode)] public static extern bool Module32FirstW(IntPtr snap, ref MODULEENTRY32W e);
  [DllImport("kernel32.dll", CharSet = CharSet.Unicode)] public static extern bool Module32NextW(IntPtr snap, ref MODULEENTRY32W e);

  [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
  public struct MODULEENTRY32W {
    public uint dwSize; public uint th32ModuleID; public uint th32ProcessID;
    public uint GlblcntUsage; public uint ProccntUsage;
    public IntPtr modBaseAddr; public uint modBaseSize; public IntPtr hModule;
    [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 256)] public string szModule;
    [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 260)] public string szExePath;
  }

  public class WinRec { public long hwnd; public int pid; public string title; public string cls; public bool visible; public bool owned; }

  public static List<WinRec> Windows() {
    var list = new List<WinRec>();
    EnumWindows(delegate(IntPtr h, IntPtr l) {
      int pid; GetWindowThreadProcessId(h, out pid);
      var sb = new StringBuilder(512); GetWindowTextW(h, sb, 512);
      var cn = new StringBuilder(256); GetClassNameW(h, cn, 256);
      var r = new WinRec();
      r.hwnd = h.ToInt64(); r.pid = pid; r.title = sb.ToString(); r.cls = cn.ToString();
      r.visible = IsWindowVisible(h); r.owned = (GetWindow(h, 4) != IntPtr.Zero);
      list.Add(r);
      return true;
    }, IntPtr.Zero);
    return list;
  }

  public static string[] Modules(int pid, out long baseAddr, out string dllPath) {
    baseAddr = 0; dllPath = "";
    var names = new List<string>();
    IntPtr snap = CreateToolhelp32Snapshot(0x8 | 0x10, pid);
    if (snap == new IntPtr(-1)) return names.ToArray();
    try {
      var e = new MODULEENTRY32W();
      e.dwSize = (uint)Marshal.SizeOf(typeof(MODULEENTRY32W));
      bool ok = Module32FirstW(snap, ref e);
      while (ok) {
        names.Add(e.szModule);
        if (string.Equals(e.szModule, "Weixin.dll", StringComparison.OrdinalIgnoreCase)) {
          baseAddr = e.modBaseAddr.ToInt64();
          dllPath = e.szExePath;
        }
        ok = Module32NextW(snap, ref e);
      }
    } finally { CloseHandle(snap); }
    return names.ToArray();
  }

  public static byte ReadByte(IntPtr h, long addr) {
    var buf = new byte[1]; IntPtr got;
    if (!ReadProcessMemory(h, new IntPtr(addr), buf, new IntPtr(1), out got)) return 0xFF;
    return buf[0];
  }

  public static bool WriteByte(IntPtr h, long addr, byte value) {
    var buf = new byte[] { value }; IntPtr wrote;
    return WriteProcessMemory(h, new IntPtr(addr), buf, new IntPtr(1), out wrote) && wrote.ToInt64() == 1;
  }

  // ---- PE scan ----------------------------------------------------------
  public struct Sec { public int rva, vsize, rawPtr, rawSize, chars; }

  static List<Sec> Sections(byte[] d) {
    var list = new List<Sec>();
    if (d.Length < 0x40) return list;
    int pe = BitConverter.ToInt32(d, 0x3C);
    if (pe + 24 > d.Length) return list;
    if (d[pe] != 0x50 || d[pe + 1] != 0x45) return list;
    int nsec = BitConverter.ToUInt16(d, pe + 6);
    int optSize = BitConverter.ToUInt16(d, pe + 20);
    int off = pe + 24 + optSize;
    for (int i = 0; i < nsec && off + 40 <= d.Length; i++, off += 40) {
      var s = new Sec();
      s.vsize = BitConverter.ToInt32(d, off + 8);
      s.rva = BitConverter.ToInt32(d, off + 12);
      s.rawSize = BitConverter.ToInt32(d, off + 16);
      s.rawPtr = BitConverter.ToInt32(d, off + 20);
      s.chars = BitConverter.ToInt32(d, off + 36);
      list.Add(s);
    }
    return list;
  }

  static int OffToRva(List<Sec> secs, int off) {
    foreach (var s in secs) if (off >= s.rawPtr && off < s.rawPtr + s.rawSize) return s.rva + off - s.rawPtr;
    return -1;
  }

  static Sec SecForRva(List<Sec> secs, int rva) {
    foreach (var s in secs) {
      int size = Math.Max(s.vsize, s.rawSize);
      if (rva >= s.rva && rva < s.rva + size) return s;
    }
    return default(Sec);
  }

  static int IndexOf(byte[] hay, byte[] needle) {
    int last = hay.Length - needle.Length;
    for (int i = 0; i <= last; i++) {
      if (hay[i] != needle[0]) continue;
      bool ok = true;
      for (int j = 1; j < needle.Length; j++) if (hay[i + j] != needle[j]) { ok = false; break; }
      if (ok) return i;
    }
    return -1;
  }

  // Candidate RVAs of the QAccessible active byte, most likely first.
  // Shape (x64):
  //   48 85 C9                 test rcx,rcx
  //   0F 84 ?? ?? ?? ??        jz ...
  //   80 3D <disp32> 00        cmp byte ptr [rip+disp32], 0
  //   0F 84 ?? ?? ?? ??        jz ...
  // Candidates are ordered by proximity to the code that references the
  // "qt.accessibility.core" string, which is the same island as the real gate.
  public static int[] GateCandidates(byte[] d, out string diag) {
    var secs = Sections(d);
    var sb = new StringBuilder();
    sb.Append("sections=" + secs.Count);
    if (secs.Count == 0) { diag = sb.ToString(); return new int[0]; }

    int mOff = IndexOf(d, Encoding.ASCII.GetBytes("qt.accessibility.core"));
    int mRva = mOff >= 0 ? OffToRva(secs, mOff) : -1;
    sb.Append(";markerRva=0x" + mRva.ToString("X"));

    var xrefs = new List<int>();
    if (mRva >= 0) {
      for (int i = 0; i + 7 <= d.Length; i++) {
        if (d[i] != 0x8D) continue;
        if ((d[i + 1] & 0xC7) != 0x05) continue;
        int disp = BitConverter.ToInt32(d, i + 2);
        bool rex = i > 0 && d[i - 1] >= 0x40 && d[i - 1] <= 0x4F;
        int start = rex ? i - 1 : i;
        int len = rex ? 7 : 6;
        int rva = OffToRva(secs, start);
        if (rva < 0) continue;
        if (rva + len + disp == mRva) xrefs.Add(rva);
      }
    }
    sb.Append(";xrefs=" + xrefs.Count);

    var found = new List<int[]>();
    for (int i = 0; i + 18 <= d.Length; i++) {
      if (d[i] != 0x48 || d[i + 1] != 0x85 || d[i + 2] != 0xC9) continue;
      if (d[i + 3] != 0x0F || d[i + 4] != 0x84) continue;
      if (d[i + 9] != 0x80 || d[i + 10] != 0x3D) continue;
      if (d[i + 15] != 0x00 || d[i + 16] != 0x0F || d[i + 17] != 0x84) continue;
      int matchRva = OffToRva(secs, i);
      int dispRva = OffToRva(secs, i + 11);
      if (matchRva < 0 || dispRva < 0) continue;
      var msec = SecForRva(secs, matchRva);
      if ((msec.chars & 0x20000000) == 0) continue;   // match must be executable
      int cmpRva = dispRva - 2;
      int disp = BitConverter.ToInt32(d, i + 11);
      int target = cmpRva + 7 + disp;
      var tsec = SecForRva(secs, target);
      if ((tsec.chars & 0x80000000) == 0) continue;   // target must be writable
      int dist = int.MaxValue;
      foreach (var x in xrefs) { int dd = Math.Abs(matchRva - x); if (dd < dist) dist = dd; }
      found.Add(new int[] { dist, target });
    }
    sb.Append(";raw=" + found.Count);
    found.Sort(delegate(int[] a, int[] b) { return a[0].CompareTo(b[0]); });
    var ordered = new List<int>();
    foreach (var f in found) if (!ordered.Contains(f[1])) ordered.Add(f[1]);
    diag = sb.ToString();
    return ordered.ToArray();
  }
}
'@
Add-Type -TypeDefinition $src -Language CSharp
Add-Type -AssemblyName UIAutomationClient | Out-Null
Add-Type -AssemblyName UIAutomationTypes | Out-Null

function Read-Cache {
  param([string]$Path)
  $out = @{}
  try {
    $raw = [System.IO.File]::ReadAllText($Path)
    if (-not [string]::IsNullOrWhiteSpace($raw)) {
      $obj = $raw | ConvertFrom-Json
      foreach ($p in $obj.PSObject.Properties) { $out[$p.Name] = $p.Value }
    }
  } catch { }
  return $out
}

function Write-Cache {
  param([string]$Path, $Cache)
  try {
    $dir = [System.IO.Path]::GetDirectoryName($Path)
    if (-not [string]::IsNullOrWhiteSpace($dir) -and -not (Test-Path -LiteralPath $dir)) {
      [void](New-Item -ItemType Directory -Path $dir -Force)
    }
    $json = $Cache | ConvertTo-Json -Compress -Depth 6
    [System.IO.File]::WriteAllText($Path, $json, (New-Object System.Text.UTF8Encoding($false)))
  } catch { }
}

function Emit($Obj) {
  [Console]::Out.WriteLine(($Obj | ConvertTo-Json -Compress -Depth 6))
}

# --- selftest: synthetic PE, no WeChat needed -------------------------------
# The scanner is the only piece that has to keep working across WeChat builds, so it gets a
# regression test of its own: build a two-section PE in memory that carries the marker string,
# one LEA referencing it, and the gate instruction pointing at a writable address; the scanner
# must return exactly that address.
if ($Action -eq 'selftest') {
  function New-SyntheticPe {
    $buf = New-Object byte[] 0x800
    $buf[0] = 0x4D; $buf[1] = 0x5A                       # MZ
    [BitConverter]::GetBytes([int]0x40).CopyTo($buf, 0x3C)  # e_lfanew
    $buf[0x40] = 0x50; $buf[0x41] = 0x45                 # PE
    [BitConverter]::GetBytes([uint16]2).CopyTo($buf, 0x46)   # NumberOfSections
    [BitConverter]::GetBytes([uint16]0).CopyTo($buf, 0x54)   # SizeOfOptionalHeader = 0
    $secOff = 0x40 + 24
    # .text at rva 0x1000 / raw 0x200 / size 0x400, executable+code
    [Text.Encoding]::ASCII.GetBytes('.text').CopyTo($buf, $secOff)
    [BitConverter]::GetBytes([int]0x400).CopyTo($buf, $secOff + 8)
    [BitConverter]::GetBytes([int]0x1000).CopyTo($buf, $secOff + 12)
    [BitConverter]::GetBytes([int]0x400).CopyTo($buf, $secOff + 16)
    [BitConverter]::GetBytes([int]0x200).CopyTo($buf, $secOff + 20)
    [BitConverter]::GetBytes([int]0x60000020).CopyTo($buf, $secOff + 36)
    # .data at rva 0x2000 / raw 0x600 / size 0x200, initialized+writable
    $secOff2 = $secOff + 40
    [Text.Encoding]::ASCII.GetBytes('.data').CopyTo($buf, $secOff2)
    [BitConverter]::GetBytes([int]0x200).CopyTo($buf, $secOff2 + 8)
    [BitConverter]::GetBytes([int]0x2000).CopyTo($buf, $secOff2 + 12)
    [BitConverter]::GetBytes([int]0x200).CopyTo($buf, $secOff2 + 16)
    [BitConverter]::GetBytes([int]0x600).CopyTo($buf, $secOff2 + 20)
    [BitConverter]::GetBytes([int]0xC0000040).CopyTo($buf, $secOff2 + 36)
    # marker string in .data -> rva 0x2000
    [Text.Encoding]::ASCII.GetBytes('qt.accessibility.core').CopyTo($buf, 0x600)
    # LEA rax,[rip+disp] at .text rva 0x1000 -> 0x2000  (insn ends at 0x1006)
    $buf[0x200] = 0x48; $buf[0x201] = 0x8D; $buf[0x202] = 0x05
    [BitConverter]::GetBytes([int](0x2000 - 0x1007)).CopyTo($buf, 0x203)
    # gate at .text rva 0x1100 -> writable target 0x2100
    $g = 0x300
    $buf[$g + 0] = 0x48; $buf[$g + 1] = 0x85; $buf[$g + 2] = 0xC9
    $buf[$g + 3] = 0x0F; $buf[$g + 4] = 0x84
    $buf[$g + 9] = 0x80; $buf[$g + 10] = 0x3D
    [BitConverter]::GetBytes([int](0x2100 - 0x1110)).CopyTo($buf, $g + 11)
    $buf[$g + 15] = 0x00; $buf[$g + 16] = 0x0F; $buf[$g + 17] = 0x84
    return $buf
  }
  $diag = ''
  $pe = New-SyntheticPe
  $rvas = [WxUia]::GateCandidates($pe, [ref]$diag)
  $ok = ($rvas.Count -eq 1 -and $rvas[0] -eq 0x2100)
  Emit @{ ok = $ok; action = 'selftest'; candidates = $rvas; expect = 0x2100; diag = $diag }
  if ($ok) { exit 0 } else { exit 1 }
}

if ([string]::IsNullOrWhiteSpace($CachePath)) {
  $CachePath = Join-Path $env:TEMP 'wx-uia-cache.json'
}

. (Join-Path $PSScriptRoot 'wechat-window.ps1')

# Pick the window the same way the injector does (one PID = one client, best-scoring window
# per client). Hand-picking "the first title containing the client name" hits the hidden twin tool window,
# whose accessibility tree is empty even on a client that supports controls.
$records = New-Object System.Collections.ArrayList
foreach ($w in [WxUia]::Windows()) {
  $procName = ''
  try { $procName = (Get-Process -Id ([int]$w.pid) -ErrorAction Stop).ProcessName } catch { }
  [void]$records.Add([pscustomobject]@{
    pid = [int]$w.pid; hwnd = [int64]$w.hwnd; proc = $procName; cls = [string]$w.cls
    title = [string]$w.title; visible = [bool]$w.visible; owned = [bool]$w.owned
  })
}
$instances = Get-WeChatWindowInstances -Windows @($records) -ForegroundHwnd 0
if (@($instances).Count -eq 0) { Emit @{ ok = $false; error = 'no-wechat-window' }; exit 1 }

$win = $null; $base = 0; $dll = ''; $pid2 = 0
foreach ($inst in @($instances)) {
  $b = [int64]0; $p = ''
  [void][WxUia]::Modules([int]$inst.pid, [ref]$b, [ref]$p)
  if ($b -ne 0 -and -not [string]::IsNullOrWhiteSpace($p)) {
    $win = [pscustomobject]@{ hwnd = [int64]$inst.hwnd; pid = [int]$inst.pid; title = [string]$inst.title; visible = [bool]$inst.visible }
    $base = $b; $dll = $p; $pid2 = [int]$inst.pid
    break
  }
}
if ($null -eq $win) { Emit @{ ok = $false; error = 'weixin-dll-not-found' }; exit 1 }

$dllInfo = Get-Item -LiteralPath $dll
$identity = ([System.IO.Path]::GetFileName([System.IO.Path]::GetDirectoryName($dll))) + '|' +
            $dllInfo.Length + '|' + [int64]$dllInfo.LastWriteTimeUtc.Ticks
$cache = Read-Cache -Path $CachePath

if ($Action -eq 'status') {
  $cached = $null
  if ($cache.ContainsKey($identity)) { $cached = $cache[$identity] }
  Emit @{
    ok = $true; action = 'status'; identity = $identity; dll = $dll; pid = $pid2
    hwnd = $win.hwnd; visible = [bool]$win.visible; cached = $cached
  }
  exit 0
}

if ($Action -ne 'probe') { Emit @{ ok = $false; error = ('unknown action: ' + $Action) }; exit 2 }

if (-not $Force -and $cache.ContainsKey($identity)) {
  $c = $cache[$identity]
  Emit @{
    ok = $true; action = 'probe'; source = 'cache'; identity = $identity
    supported = [bool]$c.supported; descendants = [int]$c.descendants; gateRva = [int]$c.gateRva
    rootClass = [string]$c.rootClass; dll = $dll; pid = $pid2; hwnd = $win.hwnd
  }
  exit 0
}

# --- real probe -----------------------------------------------------------
$sw = [System.Diagnostics.Stopwatch]::StartNew()
$bytes = [System.IO.File]::ReadAllBytes($dll)
$diag = ''
$cands = [WxUia]::GateCandidates($bytes, [ref]$diag)
$bytes = $null
if ($cands.Count -eq 0) {
  Emit @{ ok = $false; error = 'no-gate-candidates'; identity = $identity; diag = $diag; dll = $dll }
  exit 1
}

$PROCESS_ACCESS = 0x0400 -bor 0x0010 -bor 0x0020 -bor 0x0008
$h = [WxUia]::OpenProcess($PROCESS_ACCESS, $false, $pid2)
if ($h -eq [IntPtr]::Zero) {
  Emit @{ ok = $false; error = 'open-process-failed'; identity = $identity; dll = $dll }
  exit 1
}

# A hidden window may legitimately not build its control tree, so probe it on screen:
# SW_SHOWNOACTIVATE (no focus steal, no z-order change) for under a second, then hide again.
$wasVisible = [bool]$win.visible
$hWin = [IntPtr]([int64]$win.hwnd)
if (-not $wasVisible) {
  [void][WxUia]::ShowWindow($hWin, 4)
  Start-Sleep -Milliseconds 800
}

$result = $null
$restored = $true
try {
  foreach ($rva in ($cands | Select-Object -First 4)) {
    $addr = $base + [int64]$rva
    $orig = [WxUia]::ReadByte($h, $addr)
    if ($orig -eq 0xFF) { continue }
    $wrote = $false
    if ($orig -ne 1) {
      if (-not [WxUia]::WriteByte($h, $addr, 1)) { continue }
      $wrote = $true
    }
    try {
      $rootClass = ''
      $descendants = -1
      try {
        $root = [System.Windows.Automation.AutomationElement]::FromHandle([IntPtr]$win.hwnd)
        $rootClass = [string]$root.Current.ClassName
        $descendants = [int]$root.FindAll(
          [System.Windows.Automation.TreeScope]::Descendants,
          [System.Windows.Automation.Condition]::TrueCondition).Count
      } catch { }

      $materialized = ($rootClass -like 'mmui::*')
      if ($materialized) {
        $result = @{
          supported = ($descendants -gt 1); descendants = $descendants; rootClass = $rootClass
          gateRva = [int]$rva; wasVisible = [bool]$win.visible
        }
        break
      }
    } finally {
      if ($wrote) { if (-not [WxUia]::WriteByte($h, $addr, [byte]$orig)) { $restored = $false } }
    }
  }
} finally {
  [void][WxUia]::CloseHandle($h)
  if (-not $wasVisible) { [void][WxUia]::ShowWindow($hWin, 0) }
}

$sw.Stop()
if ($null -eq $result) {
  Emit @{
    ok = $true; action = 'probe'; source = 'live'; supported = $false; descendants = -1
    rootClass = ''; gateRva = -1; identity = $identity; dll = $dll; pid = $pid2; hwnd = $win.hwnd
    restored = $restored; elapsedMs = $sw.ElapsedMilliseconds; diag = $diag; note = 'no-candidate-materialized'
  }
  exit 0
}

$entry = @{
  supported = [bool]$result.supported; descendants = [int]$result.descendants
  rootClass = [string]$result.rootClass; gateRva = [int]$result.gateRva
  at = [int64]([DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds()); wasVisible = [bool]$result.wasVisible
}
$cache[$identity] = $entry
Write-Cache -Path $CachePath -Cache $cache

Emit @{
  ok = $true; action = 'probe'; source = 'live'; identity = $identity
  supported = [bool]$result.supported; descendants = [int]$result.descendants
  rootClass = [string]$result.rootClass; gateRva = [int]$result.gateRva
  dll = $dll; pid = $pid2; hwnd = $win.hwnd; visible = [bool]$win.visible
  restored = $restored; elapsedMs = $sw.ElapsedMilliseconds; diag = $diag
}
exit 0
