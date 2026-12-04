# Moments UIA spike - read-only diagnostic, not part of the app.
#
# Why: the Moments page (timeline, cells) only exists in UIA after the Qt accessibility
# gate byte is flipped. Before writing a Moments service we must know, on THIS machine,
# whether that tree materialises and what the timeline cells look like.
#
# What it does:
#   1. finds the WeChat main window (same scoring as the injector),
#   2. scans Weixin.dll for the gate byte (same scanner as wechat-uia.ps1),
#   3. flips it, reads the accessibility tree, lists the timeline cells (class/name/rect),
#   4. ALWAYS restores the byte and re-hides the window if it had to show it.
#
# It clicks nothing unless -Navigate is passed (then it Invoke()s the discover and
# moments buttons so the timeline renders). No typing, no mouse movement, no DB writes.
#
# Output: one line of JSON on stdout.
# NOTE: keep this file ASCII-only (PS 5.1 parses no-BOM scripts as ANSI).

param(
  [int]$MaxCells = 6,
  [switch]$Navigate,
  [switch]$Activate,
  [switch]$ScreenReader,
  [switch]$RawView,
  [switch]$PokeKeys,
  # Read-only: enumerate every mmui::Chat* control in the current chat (no clicking).
  [switch]$ChatRows
)
$ErrorActionPreference = 'Stop'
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

$spiSrc = @'
using System;
using System.Runtime.InteropServices;
public class WxSpi {
  [DllImport("user32.dll", SetLastError = true)]
  public static extern bool SystemParametersInfo(int action, int param, IntPtr pv, int winini);
  public static bool GetScreenReader() {
    IntPtr v = Marshal.AllocHGlobal(4);
    Marshal.WriteInt32(v, 0);
    bool ok = SystemParametersInfo(0x0046, 0, v, 0);
    int val = Marshal.ReadInt32(v);
    Marshal.FreeHGlobal(v);
    return ok && val != 0;
  }
  public static bool SetScreenReader(bool on) {
    return SystemParametersInfo(0x0047, 0, new IntPtr(on ? 1 : 0), 0x0002);
  }
}
'@
Add-Type -TypeDefinition $spiSrc -Language CSharp

. (Join-Path $PSScriptRoot '..\resources\ps\wechat-window.ps1')

$script:restored = $true

function Emit($o) { ($o | ConvertTo-Json -Compress -Depth 8) }

function Find-ByClass($root, [string]$cls) {
  $cond = New-Object -TypeName System.Windows.Automation.PropertyCondition -ArgumentList ([System.Windows.Automation.AutomationElement]::ClassNameProperty), $cls
  return $root.FindFirst([System.Windows.Automation.TreeScope]::Descendants, $cond)
}

function Find-ByName($root, [string]$name) {
  $cond = New-Object -TypeName System.Windows.Automation.PropertyCondition -ArgumentList ([System.Windows.Automation.AutomationElement]::NameProperty), $name
  return $root.FindFirst([System.Windows.Automation.TreeScope]::Descendants, $cond)
}

function Invoke-Element($el) {
  if ($null -eq $el) { return $false }
  try {
    $pat = $el.GetCurrentPattern([System.Windows.Automation.InvokePattern]::Pattern)
    if ($null -ne $pat) { $pat.Invoke(); return $true }
  } catch { }
  return $false
}

function Get-Timeline($root) {
  foreach ($cls in @('mmui::TimeLineListView', 'mmui::SNSContentView')) {
    $el = Find-ByClass $root $cls
    if ($null -ne $el) { return $el }
  }
  return $null
}

function Invoke-Spike {
  $result = [ordered]@{ ok = $false; action = 'moments-spike' }
  $hProc = [IntPtr]::Zero
  $gateAddr = [int64]0
  $orig = 0
  $wrote = $false
  $shown = $false
  $spiSet = $false
  $hwnd = [int64]0
  $baseAddr = [int64]0
  $dll = ''
  try {
    $records = New-Object System.Collections.ArrayList
    foreach ($w in [WxUia]::Windows()) {
      $proc = ''
      try { $proc = (Get-Process -Id ([int]$w.pid) -ErrorAction Stop).ProcessName } catch { }
      [void]$records.Add([pscustomobject]@{
        pid = [int]$w.pid; hwnd = [int64]$w.hwnd; proc = $proc
        cls = [string]$w.cls; title = [string]$w.title
        visible = [bool]$w.visible; owned = [bool]$w.owned
      })
    }
    $instances = @(Get-WeChatWindowInstances -Windows @($records) -ForegroundHwnd 0)
    $result.instances = $instances.Count
    if ($instances.Count -eq 0) { $result.error = 'no-wechat-window'; return $result }

    $target = $null
    foreach ($inst in $instances) {
      $b = [int64]0; $p = ''
      [void][WxUia]::Modules([int]$inst.pid, [ref]$b, [ref]$p)
      if ($b -ne 0 -and -not [string]::IsNullOrWhiteSpace($p)) {
        $target = $inst; $baseAddr = [int64]$b; $dll = $p; break
      }
    }
    if ($null -eq $target) { $result.error = 'weixin-dll-not-found'; return $result }

    $hwnd = [int64]$target.hwnd
    $pid2 = [int]$target.pid
    $result.hwnd = $hwnd
    $result.pid = $pid2
    $result.title = [string]$target.title
    $result.visibleBefore = [bool]$target.visible

    $fi = Get-Item -LiteralPath $dll
    $dirName = Split-Path (Split-Path $dll -Parent) -Leaf
    $result.identity = $dirName + '|' + $fi.Length + '|' + [int64]$fi.LastWriteTimeUtc.Ticks
    $result.dll = $dll

    $spiWas = $false
    try { $spiWas = [WxSpi]::GetScreenReader() } catch { }
    $result.screenReaderBefore = $spiWas
    if ($ScreenReader -and -not $spiWas) {
      try {
        [void][WxSpi]::SetScreenReader($true)
        $spiSet = $true
        Start-Sleep -Milliseconds 400
      } catch { }
    }

    if (-not [WxUia]::IsWindowVisible([IntPtr]$hwnd)) {
      [void][WxUia]::ShowWindow([IntPtr]$hwnd, 4)
      Start-Sleep -Milliseconds 900
      $shown = $true
    }

    $sw = [System.Diagnostics.Stopwatch]::StartNew()
    $bytes = [System.IO.File]::ReadAllBytes($dll)
    $diag = ''
    $cands = @([WxUia]::GateCandidates($bytes, [ref]$diag))
    $bytes = $null
    $result.scanMs = [int]$sw.ElapsedMilliseconds
    $result.diag = $diag
    $result.candidates = @($cands)
    if ($cands.Count -eq 0) { $result.error = 'no-gate-candidates'; return $result }

    $hProc = [WxUia]::OpenProcess(0x0438, $false, $pid2)
    if ($hProc -eq [IntPtr]::Zero) { $result.error = 'open-process-failed'; return $result }

    $root = $null
    $rootClass = ''
    $hit = -1
    $tries = New-Object System.Collections.ArrayList
    $firstMmui = $null
    foreach ($rva in $cands) {
      $addr = $baseAddr + [int64]$rva
      $cur = [int]([WxUia]::ReadByte($hProc, $addr))
      if ($cur -eq 255) {
        [void]$tries.Add([ordered]@{ rva = [int]$rva; error = 'read' })
        continue
      }
      $wroteThis = $false
      if ($cur -ne 1) {
        if (-not [WxUia]::WriteByte($hProc, $addr, 1)) {
          [void]$tries.Add([ordered]@{ rva = [int]$rva; error = 'write' })
          continue
        }
        $wroteThis = $true
      }
      $el = [System.Windows.Automation.AutomationElement]::FromHandle([IntPtr]$hwnd)
      $cls = ''
      $d = -1
      try {
        $cls = [string]$el.Current.ClassName
        $d = [int]$el.FindAll([System.Windows.Automation.TreeScope]::Descendants, [System.Windows.Automation.Condition]::TrueCondition).Count
      } catch { }
      [void]$tries.Add([ordered]@{ rva = [int]$rva; orig = [int]$cur; rootClass = $cls; descendants = $d })
      if ($cls -like 'mmui::*' -and $d -gt 1) {
        $root = $el
        $rootClass = $cls
        $hit = [int]$rva
        $gateAddr = $addr
        $orig = $cur
        $wrote = $wroteThis
        break
      }
      if ($cls -like 'mmui::*' -and $null -eq $firstMmui) {
        $firstMmui = [ordered]@{ addr = $addr; orig = [int]$cur; rva = [int]$rva }
      }
      if ($wroteThis) { [void][WxUia]::WriteByte($hProc, $addr, [byte]$cur) }
    }
    if ($null -eq $root -and $null -ne $firstMmui) {
      if ([WxUia]::WriteByte($hProc, $firstMmui.addr, 1)) {
        $gateAddr = [int64]$firstMmui.addr
        $orig = [int]$firstMmui.orig
        $wrote = ($orig -ne 1)
        $hit = [int]$firstMmui.rva
      }
      $root = [System.Windows.Automation.AutomationElement]::FromHandle([IntPtr]$hwnd)
      $rootClass = [string]$root.Current.ClassName
    }
    $result.tries = $tries
    $result.gateRva = $hit
    $result.rootClass = $rootClass
    $result.materialized = ($rootClass -like 'mmui::*')
    if (-not $result.materialized) { $result.error = 'not-materialized'; return $result }

    $survey = New-Object System.Collections.ArrayList
    $bestRoot = $null
    $bestCount = -1
    foreach ($w in [WxUia]::Windows()) {
      if ([int]$w.pid -ne $pid2) { continue }
      $entry = [ordered]@{
        hwnd = [int64]$w.hwnd; cls = [string]$w.cls; visible = [bool]$w.visible
        title = [string]$w.title; rootClass = ''; descendants = -1; childClasses = @()
      }
      try {
        $el = [System.Windows.Automation.AutomationElement]::FromHandle([IntPtr]$w.hwnd)
        if ($null -ne $el) {
          $entry.rootClass = [string]$el.Current.ClassName
          $entry.descendants = [int]$el.FindAll([System.Windows.Automation.TreeScope]::Descendants, [System.Windows.Automation.Condition]::TrueCondition).Count
          $ck = $el.FindAll([System.Windows.Automation.TreeScope]::Children, [System.Windows.Automation.Condition]::TrueCondition)
          $cc = New-Object System.Collections.ArrayList
          for ($j = 0; $j -lt $ck.Count -and $j -lt 3; $j++) { [void]$cc.Add([string]$ck[$j].Current.ClassName) }
          $entry.childClasses = $cc
          if ([int]$entry.descendants -gt $bestCount) { $bestCount = [int]$entry.descendants; $bestRoot = $el }
        }
      } catch { }
      [void]$survey.Add($entry)
    }
    $result.windows = $survey
    $result.descendants = $bestCount

    if ($bestCount -le 1) {
      $polls = New-Object System.Collections.ArrayList
      for ($t = 0; $t -lt 10; $t++) {
        Start-Sleep -Milliseconds 350
        if ($null -ne $bestRoot) {
          $bestCount = [int]$bestRoot.FindAll([System.Windows.Automation.TreeScope]::Descendants, [System.Windows.Automation.Condition]::TrueCondition).Count
          [void]$polls.Add($bestCount)
          if ($bestCount -gt 1) { break }
        }
      }
      $result.polls = $polls
      $result.descendants = $bestCount
    }
    if ($bestCount -le 1 -and $Activate) {
      try { [void](New-Object -ComObject WScript.Shell).AppActivate($pid2) } catch { }
      Start-Sleep -Milliseconds 800
      if ($null -ne $bestRoot) {
        $bestCount = [int]$bestRoot.FindAll([System.Windows.Automation.TreeScope]::Descendants, [System.Windows.Automation.Condition]::TrueCondition).Count
        $result.descendantsAfterActivate = $bestCount
      }
    }
    if ($null -ne $bestRoot) { $root = $bestRoot }
    if ($PokeKeys) {
      $poke = [ordered]@{ before = [int]$bestCount }
      try {
        $wsh = New-Object -ComObject WScript.Shell
        [void]$wsh.AppActivate($pid2)
        Start-Sleep -Milliseconds 500
        $wsh.SendKeys('^f')
        Start-Sleep -Milliseconds 900
        $poke.afterCtrlF = [int]$root.FindAll([System.Windows.Automation.TreeScope]::Descendants, [System.Windows.Automation.Condition]::TrueCondition).Count
        $wsh.SendKeys('{ESC}')
        Start-Sleep -Milliseconds 500
        $poke.afterEsc = [int]$root.FindAll([System.Windows.Automation.TreeScope]::Descendants, [System.Windows.Automation.Condition]::TrueCondition).Count
      } catch {
        $poke.error = [string]$_.Exception.Message
      }
      $result.poke = $poke
    }
    if ($RawView) {
      $raw = New-Object System.Collections.ArrayList
      $walker = [System.Windows.Automation.TreeWalker]::RawViewWalker
      $queue = New-Object System.Collections.Queue
      $queue.Enqueue(@($root, 0))
      while ($queue.Count -gt 0 -and $raw.Count -lt 40) {
        $item = $queue.Dequeue()
        $node = $item[0]
        $lvl = [int]$item[1]
        if ($lvl -gt 4) { continue }
        try {
          $nm = (([string]$node.Current.Name) -replace '\s+', ' ').Trim()
          if ($nm.Length -gt 60) { $nm = $nm.Substring(0, 60) }
          [void]$raw.Add([ordered]@{ d = $lvl; cls = [string]$node.Current.ClassName; name = $nm })
        } catch { }
        try {
          $kid = $walker.GetFirstChild($node)
          while ($null -ne $kid -and $raw.Count -lt 40) {
            $queue.Enqueue(@($kid, $lvl + 1))
            $kid = $walker.GetNextSibling($kid)
          }
        } catch { }
      }
      $result.rawTree = $raw
    }
    $result.tabBar = ($null -ne (Find-ByClass $root 'mmui::MainTabBar'))

    if ($ChatRows) {
      # Read-only dump of the chat message rows. The gate has already been flipped
      # above; nothing here clicks, types or scrolls.
      $rows = New-Object System.Collections.ArrayList
      $classSet = @{}
      try {
        $all = $root.FindAll([System.Windows.Automation.TreeScope]::Descendants, [System.Windows.Automation.Condition]::TrueCondition)
        $result.descendantsTotal = [int]$all.Count
        for ($i = 0; $i -lt $all.Count; $i++) {
          $el2 = $all[$i]
          try {
            $cn = [string]$el2.Current.ClassName
            if ($cn) { $classSet[$cn] = 1 }
            if ($cn -notlike 'mmui::Chat*') { continue }
            $r2 = $el2.Current.BoundingRectangle
            $nm2 = (([string]$el2.Current.Name) -replace '\s+', ' ').Trim()
            if ($nm2.Length -gt 80) { $nm2 = $nm2.Substring(0, 80) }
            $parentCls = ''
            try {
              $wp = [System.Windows.Automation.TreeWalker]::ControlViewWalker.GetParent($el2)
              if ($null -ne $wp) { $parentCls = [string]$wp.Current.ClassName }
            } catch { }
            [void]$rows.Add([ordered]@{
              cls = $cn
              parent = $parentCls
              ctrl = (([string]$el2.Current.ControlType.ProgrammaticName) -replace 'ControlType\.', '')
              name = $nm2
              rect = @([int]$r2.X, [int]$r2.Y, [int]$r2.Width, [int]$r2.Height)
            })
          } catch { }
        }
        $result.chatRowCount = $rows.Count
        $result.chatRows = $rows
        $result.chatClasses = @($classSet.Keys | Where-Object { $_ -like '*Chat*' -or $_ -like '*List*' -or $_ -like '*Message*' } | Sort-Object)
      } catch {
        $result.chatRowsError = [string]$_.Exception.Message
      }
      $result.ok = $true
      return $result
    }

    $list = Get-Timeline $root
    if ($null -eq $list -and $Navigate) {
      $tabBarEl = Find-ByClass $root 'mmui::MainTabBar'
      $discover = $null
      if ($null -ne $tabBarEl) { $discover = Find-ByName $tabBarEl $discoverName }
      if ($null -eq $discover) { $discover = Find-ByName $root $discoverName }
      $result.navDiscover = Invoke-Element $discover
      if ($result.navDiscover) { Start-Sleep -Milliseconds 900 }
      $momentsBtn = Find-ByName $root $momentsName
      $result.navMoments = Invoke-Element $momentsBtn
      if ($result.navMoments) { Start-Sleep -Milliseconds 1400 }
      $list = Get-Timeline $root
    }
    if ($null -eq $list) {
      $result.inTimeline = $false
      $result.hint = 'moments page not open; re-run with -Navigate or open it by hand'
      return $result
    }

    $lr = $list.Current.BoundingRectangle
    $result.inTimeline = $true
    $result.listClass = [string]$list.Current.ClassName
    $result.listRect = @([int]$lr.X, [int]$lr.Y, [int]$lr.Width, [int]$lr.Height)

    $kids = $list.FindAll([System.Windows.Automation.TreeScope]::Children, [System.Windows.Automation.Condition]::TrueCondition)
    $result.childCount = $kids.Count
    $cells = New-Object System.Collections.ArrayList
    for ($i = 0; $i -lt $kids.Count -and $i -lt $MaxCells; $i++) {
      $k = $kids[$i]
      $r = $k.Current.BoundingRectangle
      $nm = (([string]$k.Current.Name) -replace '\s+', ' ').Trim()
      if ($nm.Length -gt 300) { $nm = $nm.Substring(0, 300) }
      [void]$cells.Add([pscustomobject]@{
        cls = [string]$k.Current.ClassName
        ctrl = (([string]$k.Current.ControlType.ProgrammaticName) -replace 'ControlType\.', '')
        name = $nm
        rect = @([int]$r.X, [int]$r.Y, [int]$r.Width, [int]$r.Height)
      })
    }
    $result.cells = $cells
    $result.ok = $true
    return $result
  } finally {
    if ($wrote -and $hProc -ne [IntPtr]::Zero -and $gateAddr -ne 0) {
      if (-not [WxUia]::WriteByte($hProc, $gateAddr, [byte]$orig)) { $script:restored = $false }
    }
    if ($hProc -ne [IntPtr]::Zero) { [void][WxUia]::CloseHandle($hProc) }
    if ($shown -and $hwnd -ne 0) { [void][WxUia]::ShowWindow([IntPtr]$hwnd, 0) }
    if ($spiSet) { try { [void][WxSpi]::SetScreenReader($false) } catch { } }
  }
}

$discoverName = [string][char]0x53D1 + [char]0x73B0
$momentsName = [string][char]0x670B + [char]0x53CB + [char]0x5708

$r = Invoke-Spike
$r.restored = $script:restored
Emit $r
