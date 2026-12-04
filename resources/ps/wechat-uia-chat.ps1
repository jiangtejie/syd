# WeChat chat-row access for the "open this image in WeChat" action.
#
# Why this is separate from wechat-uia.ps1: that script owns the PE scan and the
# capability verdict; this one consumes its cached gate RVA (-GateRva) and only does
# the two things the app needs:
#   rows       -> flip the accessibility gate, list the chat's message rows, restore
#   open-image -> click the image bubble (caller passes the point), close the viewer
#
# The byte is ALWAYS restored (finally), and only for the duration of one call.
# NOTE: keep this file ASCII-only (PS 5.1 parses no-BOM scripts as ANSI).

param(
  [string]$Action = 'rows',
  [int]$GateRva = 0,
  [int]$X = -1,
  [int]$Y = -1,
  [int]$Esc = 1,
  [int]$WaitMs = 1400,
  # scroll: 'up' = older messages, 'down' = newer. close-preview: Esc twice.
  [string]$Direction = 'down',
  [int]$Notches = 1,
  # rows: scroll the message list to the bottom first (the chat may open at the last
  # read position). Uses the wheel at the list centre; cursor is restored afterwards.
  [switch]$ScrollToBottom
)
$ErrorActionPreference = 'Stop'
try { [Console]::OutputEncoding = New-Object System.Text.UTF8Encoding($false) } catch { }

Add-Type -AssemblyName UIAutomationClient | Out-Null
Add-Type -AssemblyName UIAutomationTypes | Out-Null

Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
using System.Text;

public class WxChatUia {
  [DllImport("kernel32.dll")] public static extern IntPtr OpenProcess(uint access, bool inherit, int pid);
  [DllImport("kernel32.dll")] public static extern bool CloseHandle(IntPtr h);
  [DllImport("kernel32.dll")] public static extern bool ReadProcessMemory(IntPtr h, IntPtr addr, byte[] buf, IntPtr size, out IntPtr read);
  [DllImport("kernel32.dll")] public static extern bool WriteProcessMemory(IntPtr h, IntPtr addr, byte[] buf, IntPtr size, out IntPtr written);

  public delegate bool EnumProc(IntPtr h, IntPtr l);
  [DllImport("user32.dll")] public static extern bool EnumWindows(EnumProc cb, IntPtr l);
  [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr h);
  [DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr h, int cmd);
  [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
  [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr h);
  [DllImport("user32.dll")] public static extern IntPtr WindowFromPoint(POINT p);
  [DllImport("user32.dll")] public static extern int GetWindowThreadProcessId(IntPtr h, out int pid);
  [DllImport("user32.dll")] public static extern bool SetCursorPos(int x, int y);
  [DllImport("user32.dll")] public static extern bool GetCursorPos(out POINT p);
  [DllImport("user32.dll")] public static extern void mouse_event(uint f, uint dx, uint dy, uint d, UIntPtr e);
  [DllImport("user32.dll")] public static extern void keybd_event(byte vk, byte scan, uint flags, UIntPtr extra);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern int GetClassNameW(IntPtr h, StringBuilder s, int n);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern int GetWindowTextW(IntPtr h, StringBuilder s, int n);

  [StructLayout(LayoutKind.Sequential)] public struct POINT { public int X; public int Y; }

  public static byte ReadByte(IntPtr h, long addr) {
    byte[] b = new byte[1]; IntPtr read;
    if (!ReadProcessMemory(h, (IntPtr)addr, b, (IntPtr)1, out read)) return 255;
    return b[0];
  }
  public static bool WriteByte(IntPtr h, long addr, byte v) {
    byte[] b = new byte[] { v }; IntPtr written;
    return WriteProcessMemory(h, (IntPtr)addr, b, (IntPtr)1, out written);
  }
  public static int PidAt(int x, int y) { POINT p; p.X = x; p.Y = y; IntPtr h = WindowFromPoint(p); int pid; GetWindowThreadProcessId(h, out pid); return pid; }
  public static int PidOf(IntPtr h) { int pid; GetWindowThreadProcessId(h, out pid); return pid; }
  public static string Cls(IntPtr h) { var s = new StringBuilder(256); GetClassNameW(h, s, 256); return s.ToString(); }
  public static string Txt(IntPtr h) { var s = new StringBuilder(256); GetWindowTextW(h, s, 256); return s.ToString(); }

  // MainWindowHandle is 0 once WeChat is minimised to the tray; the window still exists.
  // Find it by class/title instead, preferring the visible one.
  public static long FindMainWindow(int pid) {
    long found = 0;
    long fallback = 0;
    EnumWindows(delegate(IntPtr h, IntPtr l) {
      int p; GetWindowThreadProcessId(h, out p);
      if (p != pid) return true;
      string cls = Cls(h);
      string txt = Txt(h);
      if (cls == "Qt51514QWindowIcon" && (txt == "\u5fae\u4fe1" || txt == "Weixin")) {
        if (IsWindowVisible(h)) { found = (long)h; return false; }
        if (fallback == 0) fallback = (long)h;
      }
      return true;
    }, IntPtr.Zero);
    return found != 0 ? found : fallback;
  }
  public static void Click(int x, int y) { SetCursorPos(x, y); mouse_event(0x0002, 0, 0, 0, UIntPtr.Zero); mouse_event(0x0004, 0, 0, 0, UIntPtr.Zero); }
  public static void WheelAt(int x, int y, int delta) { SetCursorPos(x, y); mouse_event(0x0800, 0, 0, unchecked((uint)delta), UIntPtr.Zero); }
  public static void Escape() { keybd_event(0x1B, 0, 0, UIntPtr.Zero); keybd_event(0x1B, 0, 2, UIntPtr.Zero); }
}
'@ -Language CSharp

function Emit($o) { ($o | ConvertTo-Json -Compress -Depth 8) }

$p = $null
$hwnd = [int64]0
foreach ($proc in @(Get-Process Weixin -ErrorAction SilentlyContinue)) {
  $h = [WxChatUia]::FindMainWindow([int]$proc.Id)
  if ($h -ne 0) { $p = $proc; $hwnd = $h; break }
}
if ($null -eq $p) { Emit @{ ok = $false; error = 'no-wechat-window' }; exit 1 }
$wxPid = [int]$p.Id
# A hidden window builds no control tree and cannot take clicks; bring it back first.
if (-not [WxChatUia]::IsWindowVisible([IntPtr]$hwnd)) {
  [void][WxChatUia]::ShowWindow([IntPtr]$hwnd, 9)
  Start-Sleep -Milliseconds 700
}
$mod = $null
try { $mod = $p.Modules | Where-Object { $_.ModuleName -eq 'Weixin.dll' } | Select-Object -First 1 } catch { }
if (-not $mod) { Emit @{ ok = $false; error = 'weixin-dll-not-found' }; exit 1 }
$base = [int64]$mod.BaseAddress

if ($Action -eq 'rows') {
  if ($GateRva -le 0) { Emit @{ ok = $false; error = 'gate-rva-missing' }; exit 2 }
  $hProc = [WxChatUia]::OpenProcess(0x1F0FFF, $false, $wxPid)
  if ($hProc -eq [IntPtr]::Zero) { Emit @{ ok = $false; error = 'open-process-failed' }; exit 3 }
  $addr = $base + [int64]$GateRva
  $orig = [WxChatUia]::ReadByte($hProc, $addr)
  if ($orig -eq 255) { [void][WxChatUia]::CloseHandle($hProc); Emit @{ ok = $false; error = 'read-gate-failed' }; exit 4 }
  $restored = $false
  try {
    if ($orig -ne 1) { [void][WxChatUia]::WriteByte($hProc, $addr, 1) }
    Start-Sleep -Milliseconds 350
    $root = [System.Windows.Automation.AutomationElement]::FromHandle([IntPtr]$hwnd)
    $rootClass = ''
    try { $rootClass = [string]$root.Current.ClassName } catch { }
    if ($rootClass -notlike 'mmui::*') { Emit @{ ok = $false; error = 'tree-not-materialized'; rootClass = $rootClass }; exit 5 }
    $listEl = $null
    $probe = $root.FindAll([System.Windows.Automation.TreeScope]::Descendants, [System.Windows.Automation.Condition]::TrueCondition)
    for ($i = 0; $i -lt $probe.Count; $i++) {
      if ([string]$probe[$i].Current.ClassName -eq 'mmui::RecyclerListView') { $listEl = $probe[$i]; break }
    }
    # Scroll position is the honest answer to "is this screen the bottom of the chat?".
    # Qt lists often do not implement ScrollPattern; -1 means "unknown", never "bottom".
    $scrollPct = -1
    $readScroll = {
      if ($null -eq $listEl) { return }
      try {
        $pat = $null
        if ($listEl.TryGetCurrentPattern([System.Windows.Automation.ScrollPattern]::Pattern, [ref]$pat)) {
          $script:scrollPct = [double]$pat.Current.VerticalScrollPercent
        }
      } catch { }
    }
    & $readScroll
    $scrollPct = $script:scrollPct
    if ($ScrollToBottom -and $null -ne $listEl) {
      $lr = $listEl.Current.BoundingRectangle
      $cx = [int]($lr.X + $lr.Width / 2)
      $cy = [int]($lr.Y + $lr.Height / 2)
      $oldC = New-Object WxChatUia+POINT
      [void][WxChatUia]::GetCursorPos([ref]$oldC)
      for ($n = 0; $n -lt 12; $n++) {
        [WxChatUia]::WheelAt($cx, $cy, -240)
        Start-Sleep -Milliseconds 70
      }
      Start-Sleep -Milliseconds 500
      [void][WxChatUia]::SetCursorPos($oldC.X, $oldC.Y)
      & $readScroll
      $scrollPct = $script:scrollPct
    }
    $all = $root.FindAll([System.Windows.Automation.TreeScope]::Descendants, [System.Windows.Automation.Condition]::TrueCondition)
    $rows = New-Object System.Collections.ArrayList
    $title = ''
    for ($i = 0; $i -lt $all.Count; $i++) {
      $el = $all[$i]
      try {
        $cn = [string]$el.Current.ClassName
        if ($cn -eq 'mmui::ChatInputField') { $title = [string]$el.Current.Name }
        # The panel wants message rows only: session cells and window chrome are noise
        # (and their Name can be long enough to make the JSON unreadable in logs).
        if ($cn -notin @('mmui::ChatItemView', 'mmui::ChatTextItemView', 'mmui::ChatSystemInfoItemView', 'mmui::ChatBubbleReferItemView', 'mmui::ChatImageItemView', 'mmui::ChatBubbleItemView')) { continue }
        $r = $el.Current.BoundingRectangle
        $nm = (([string]$el.Current.Name) -replace '\s+', ' ').Trim()
        if ($nm.Length -gt 120) { $nm = $nm.Substring(0, 120) }
        [void]$rows.Add([ordered]@{ cls = $cn; ctrl = (([string]$el.Current.ControlType.ProgrammaticName) -replace 'ControlType\.', ''); name = $nm; rect = @([int]$r.X, [int]$r.Y, [int]$r.Width, [int]$r.Height) })
      } catch { }
    }
    $listRect = @()
    if ($null -ne $listEl) {
      $lr2 = $listEl.Current.BoundingRectangle
      $listRect = @([int]$lr2.X, [int]$lr2.Y, [int]$lr2.Width, [int]$lr2.Height)
    }
    $result = [ordered]@{ ok = $true; action = 'rows'; hwnd = $hwnd; pid = $wxPid; chatTitle = $title; gateRva = $GateRva; scrollPercent = $scrollPct; listRect = $listRect; rows = $rows }
  } finally {
    if ($orig -ne 1) { [void][WxChatUia]::WriteByte($hProc, $addr, [byte]$orig); $restored = $true } else { $restored = $true }
    [void][WxChatUia]::CloseHandle($hProc)
  }
  $result.restored = $restored
  Emit $result
  exit 0
}

if ($Action -eq 'scroll') {
  if ($X -lt 0 -or $Y -lt 0) { Emit @{ ok = $false; error = 'point-missing' }; exit 2 }
  $ws = New-Object -ComObject WScript.Shell
  [void]$ws.AppActivate($wxPid)
  Start-Sleep -Milliseconds 500
  $fg = [WxChatUia]::GetForegroundWindow()
  if ([WxChatUia]::PidOf($fg) -ne $wxPid) { Emit @{ ok = $false; error = 'wechat-not-foreground' }; exit 3 }
  if ([WxChatUia]::PidAt($X, $Y) -ne $wxPid) { Emit @{ ok = $false; error = 'point-not-wechat' }; exit 4 }
  $old = New-Object WxChatUia+POINT
  [void][WxChatUia]::GetCursorPos([ref]$old)
  $delta = if ($Direction -eq 'up') { 240 } else { -240 }
  $count = [Math]::Max(1, $Notches)
  for ($i = 0; $i -lt $count; $i++) {
    [WxChatUia]::WheelAt($X, $Y, $delta)
    Start-Sleep -Milliseconds 80
  }
  [void][WxChatUia]::SetCursorPos($old.X, $old.Y)
  Emit @{ ok = $true; action = 'scroll'; direction = $Direction; notches = $count }
  exit 0
}

if ($Action -eq 'close-preview') {
  $ws = New-Object -ComObject WScript.Shell
  [void]$ws.AppActivate($wxPid)
  Start-Sleep -Milliseconds 400
  [WxChatUia]::Escape()
  Start-Sleep -Milliseconds 250
  [WxChatUia]::Escape()
  Emit @{ ok = $true; action = 'close-preview' }
  exit 0
}

if ($Action -eq 'open-image') {
  if ($X -lt 0 -or $Y -lt 0) { Emit @{ ok = $false; error = 'point-missing' }; exit 2 }
  $prev = [WxChatUia]::GetForegroundWindow()
  $oldCursor = New-Object WxChatUia+POINT
  [void][WxChatUia]::GetCursorPos([ref]$oldCursor)
  $ws = New-Object -ComObject WScript.Shell
  [void]$ws.AppActivate($wxPid)
  Start-Sleep -Milliseconds 700
  $fg = [WxChatUia]::GetForegroundWindow()
  if ([WxChatUia]::PidOf($fg) -ne $wxPid) { Emit @{ ok = $false; error = 'wechat-not-foreground' }; exit 3 }
  if ([WxChatUia]::PidAt($X, $Y) -ne $wxPid) { Emit @{ ok = $false; error = 'point-not-wechat' }; exit 4 }
  [WxChatUia]::Click($X, $Y)
  Start-Sleep -Milliseconds $WaitMs
  $after = [WxChatUia]::GetForegroundWindow()
  $opened = ([int64]$after -ne $hwnd)
  $viewer = @{ hwnd = [int64]$after; cls = [WxChatUia]::Cls($after); title = [WxChatUia]::Txt($after); pid = [WxChatUia]::PidOf($after) }
  $closed = $false
  if ($Esc -ne 0 -and $opened) {
    [WxChatUia]::Escape()
    Start-Sleep -Milliseconds 500
    $closed = $true
  }
  [void][WxChatUia]::SetCursorPos($oldCursor.X, $oldCursor.Y)
  if ($prev -ne [IntPtr]::Zero) { [void][WxChatUia]::SetForegroundWindow($prev) }
  Emit @{ ok = $true; action = 'open-image'; clicked = @($X, $Y); opened = $opened; viewer = $viewer; closed = $closed }
  exit 0
}

Emit @{ ok = $false; error = ('unknown action: ' + $Action) }
exit 9