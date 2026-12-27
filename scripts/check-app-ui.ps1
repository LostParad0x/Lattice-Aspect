# Checks whether a running Lattice Aspect desktop process has a visible top-level window or a taskbar-backed tray icon.
# Pure Win32 / local OS inspection; makes zero network calls.
#
#   check-app-ui.ps1 [-Port <int>] [-ProcessId <int>] [-Executable <path>] [-Title <string>] [-StartedAfter <iso>] [-AllowHiddenDesktop] [-DesktopOnly]
#
# Exit code: 0 visible window or taskbar-backed tray icon confirmed on an allowed desktop (or WinSta0\Default with -DesktopOnly), 1 otherwise.
param(
  [int]$Port = 0,
  [int]$ProcessId = 0,
  [string]$Executable = '',
  [string]$Title = '',
  [string]$StartedAfter = '',
  [switch]$AllowHiddenDesktop,
  [switch]$DesktopOnly
)
$ErrorActionPreference = 'Stop'

if (-not ('AosUiProbe' -as [type])) {
  Add-Type -TypeDefinition @"
using System;
using System.Collections.Generic;
using System.Runtime.InteropServices;
using System.Text;

[StructLayout(LayoutKind.Sequential)]
public struct AosUiRect {
  public int Left;
  public int Top;
  public int Right;
  public int Bottom;
}

public sealed class AosUiWindow {
  public long hwnd;
  public string cls;
  public string title;
  public bool visible;
  public int width;
  public int height;
}

public static class AosUiProbe {
  public delegate bool EnumProc(IntPtr hWnd, IntPtr lParam);
  [DllImport("kernel32.dll")] public static extern uint GetCurrentThreadId();
  [DllImport("user32.dll")] public static extern IntPtr GetProcessWindowStation();
  [DllImport("user32.dll")] public static extern IntPtr GetThreadDesktop(uint dwThreadId);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern bool GetUserObjectInformationW(IntPtr hObj, int nIndex, StringBuilder pvInfo, uint nLength, out uint lpnLengthNeeded);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern IntPtr FindWindowW(string lpClassName, string lpWindowName);
  [DllImport("user32.dll")] public static extern bool EnumWindows(EnumProc lpEnumFunc, IntPtr lParam);
  [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint pid);
  [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr hWnd);
  [DllImport("user32.dll")] public static extern bool GetWindowRect(IntPtr hWnd, out AosUiRect rect);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern int GetClassNameW(IntPtr hWnd, StringBuilder sb, int max);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern int GetWindowTextW(IntPtr hWnd, StringBuilder sb, int max);

  public static string WindowStationName() {
    uint need = 0;
    var sb = new StringBuilder(256);
    if (!GetUserObjectInformationW(GetProcessWindowStation(), 2, sb, (uint)(sb.Capacity * 2), out need)) return "";
    return sb.ToString();
  }

  public static string DesktopName() {
    uint need = 0;
    var sb = new StringBuilder(256);
    if (!GetUserObjectInformationW(GetThreadDesktop(GetCurrentThreadId()), 2, sb, (uint)(sb.Capacity * 2), out need)) return "";
    return sb.ToString();
  }

  public static bool TaskbarPresent() {
    return FindWindowW("Shell_TrayWnd", null) != IntPtr.Zero;
  }

  public static List<AosUiWindow> WindowsForPid(uint targetPid) {
    var list = new List<AosUiWindow>();
    EnumWindows((h, l) => {
      uint p;
      GetWindowThreadProcessId(h, out p);
      if (p == targetPid) {
        var csb = new StringBuilder(256);
        var tsb = new StringBuilder(512);
        GetClassNameW(h, csb, csb.Capacity);
        GetWindowTextW(h, tsb, tsb.Capacity);
        AosUiRect rc;
        int w = 0;
        int ht = 0;
        if (GetWindowRect(h, out rc)) {
          w = rc.Right - rc.Left;
          ht = rc.Bottom - rc.Top;
        }
        list.Add(new AosUiWindow {
          hwnd = h.ToInt64(),
          cls = csb.ToString(),
          title = tsb.ToString(),
          visible = IsWindowVisible(h),
          width = w,
          height = ht
        });
      }
      return true;
    }, IntPtr.Zero);
    return list;
  }
}
"@ -ErrorAction Stop
}

function Emit-Result {
  param(
    [bool]$Ok,
    [int]$FoundPid,
    [string]$WindowStation,
    [string]$Desktop,
    [bool]$TaskbarPresent,
    [bool]$HasVisibleWindow,
    [string]$WindowHandle,
    [string]$WindowTitle,
    [string]$WindowClass,
    [bool]$HasTrayIcon,
    [string]$TrayHandle,
    [string]$Reason
  )
  [PSCustomObject]@{
    ok = $Ok
    pid = $FoundPid
    windowStation = $WindowStation
    desktop = $Desktop
    taskbarPresent = $TaskbarPresent
    hasVisibleWindow = $HasVisibleWindow
    windowHandle = $WindowHandle
    windowTitle = $WindowTitle
    windowClass = $WindowClass
    hasTrayIcon = $HasTrayIcon
    trayHandle = $TrayHandle
    reason = $Reason
  } | ConvertTo-Json -Compress
  if ($Ok) { exit 0 } else { exit 1 }
}

$winsta = [AosUiProbe]::WindowStationName()
$desktop = [AosUiProbe]::DesktopName()
$taskbar = [AosUiProbe]::TaskbarPresent()
if ($DesktopOnly) {
  $isDefault = (($winsta -ieq 'WinSta0') -and ($desktop -ieq 'Default'))
  $why = if ($isDefault) { 'ok' } else { "caller desktop is '$winsta\$desktop', not 'WinSta0\Default'" }
  [PSCustomObject]@{
    ok = $isDefault
    windowStation = $winsta
    desktop = $desktop
    taskbarPresent = $taskbar
    reason = $why
  } | ConvertTo-Json -Compress
  if ($isDefault) { exit 0 } else { exit 1 }
}
$desktopOk = $AllowHiddenDesktop -or (($winsta -ieq 'WinSta0') -and ($desktop -ieq 'Default'))

$targetPid = $ProcessId
if ($targetPid -le 0 -and $Port -gt 0) {
  try {
    $conn = Get-NetTCPConnection -LocalPort $Port -State Listen -ErrorAction SilentlyContinue | Select-Object -First 1
    if ($conn -and $conn.OwningProcess -gt 0) { $targetPid = [int]$conn.OwningProcess }
  } catch { }
}
if ($targetPid -le 0 -and $Executable) {
  $resolvedExe = $Executable
  try { $resolvedExe = (Resolve-Path -LiteralPath $Executable -ErrorAction Stop).Path } catch { }
  $cutoff = $null
  if ($StartedAfter) {
    try { $cutoff = [DateTimeOffset]::Parse($StartedAfter).UtcDateTime.AddSeconds(-5) } catch { }
  }
  $candidates = Get-CimInstance Win32_Process -ErrorAction SilentlyContinue | Where-Object {
    $_.ExecutablePath -and ($_.ExecutablePath -ieq $resolvedExe) -and
    ($_.CommandLine -notmatch '--type=') -and
    ($_.CommandLine -notmatch 'terminal-host-process')
  }
  if ($cutoff) {
    $candidates = $candidates | Where-Object { $_.CreationDate -and ($_.CreationDate.ToUniversalTime() -ge $cutoff) }
  }
  $picked = $candidates | Sort-Object CreationDate -Descending | Select-Object -First 1
  if ($picked) { $targetPid = [int]$picked.ProcessId }
}

if ($targetPid -le 0) {
  Emit-Result -Ok $false -FoundPid 0 -WindowStation $winsta -Desktop $desktop -TaskbarPresent $taskbar -HasVisibleWindow $false -WindowHandle '' -WindowTitle '' -WindowClass '' -HasTrayIcon $false -TrayHandle '' -Reason 'no matching app process was found'
}

$wins = [AosUiProbe]::WindowsForPid([uint32]$targetPid)
$ignoredClasses = @('#32770', 'UAC_InputIndicatorOverlayWnd', 'UAC Input Indicator', 'IME', 'MSCTFIME UI', 'CiceroUIWndFrame', 'CicLoaderWndClass', 'Base_PowerMessageWindow', 'Touch Tooltip Window')

$visibleWin = $null
foreach ($w in $wins) {
  if (-not $w.visible) { continue }
  if ($ignoredClasses -contains $w.cls) { continue }
  if ($w.width -le 0 -or $w.height -le 0) { continue }
  if ([string]::IsNullOrWhiteSpace($w.title)) { continue }
  if ($Title) {
    if ($w.title -eq $Title -or $w.title.StartsWith("$Title ")) { $visibleWin = $w; break }
  } else {
    if ($w.cls -eq 'Chrome_WidgetWin_1' -and ($w.title -eq 'Lattice Aspect' -or $w.title.StartsWith('Lattice Aspect ') -or $w.title -eq 'Agentic OS' -or $w.title.StartsWith('Agentic OS '))) {
      $visibleWin = $w; break
    }
  }
}

$trayWin = $null
foreach ($w in $wins) {
  if ($w.cls -eq 'Electron_NotifyIconHostWindow') { $trayWin = $w; break }
}

$hasWin = ($null -ne $visibleWin)
$hasTray = ($null -ne $trayWin) -and $taskbar
$winHandle = if ($hasWin) { '0x' + ([int64]$visibleWin.hwnd).ToString('X') } else { '' }
$winTitle = if ($hasWin) { $visibleWin.title } else { '' }
$winClass = if ($hasWin) { $visibleWin.cls } else { '' }
$trayHandle = if ($null -ne $trayWin) { '0x' + ([int64]$trayWin.hwnd).ToString('X') } else { '' }

if (-not $desktopOk) {
  Emit-Result -Ok $false -FoundPid $targetPid -WindowStation $winsta -Desktop $desktop -TaskbarPresent $taskbar -HasVisibleWindow $hasWin -WindowHandle $winHandle -WindowTitle $winTitle -WindowClass $winClass -HasTrayIcon $hasTray -TrayHandle $trayHandle -Reason "process is on hidden desktop '$winsta\$desktop' instead of 'WinSta0\Default'"
}

if ($hasWin -or $hasTray) {
  Emit-Result -Ok $true -FoundPid $targetPid -WindowStation $winsta -Desktop $desktop -TaskbarPresent $taskbar -HasVisibleWindow $hasWin -WindowHandle $winHandle -WindowTitle $winTitle -WindowClass $winClass -HasTrayIcon $hasTray -TrayHandle $trayHandle -Reason 'ok'
}

$why = if ($null -ne $trayWin -and -not $taskbar) {
  "process $targetPid has tray host $trayHandle but no visible window and no taskbar (Shell_TrayWnd) on desktop '$winsta\$desktop'"
} else {
  "process $targetPid on desktop '$winsta\$desktop' has neither a visible window nor a taskbar-backed tray icon"
}
Emit-Result -Ok $false -FoundPid $targetPid -WindowStation $winsta -Desktop $desktop -TaskbarPresent $taskbar -HasVisibleWindow $false -WindowHandle '' -WindowTitle '' -WindowClass '' -HasTrayIcon $false -TrayHandle $trayHandle -Reason $why
