# Opens Agentic OS detached, through Explorer (upgrade plan 1.5, 2026-11-10). An app started as a child of an agent's
# session inherits that session's packaging and misbehaves, so it is handed to Explorer, which starts it as the desktop
# would. `node scripts/release.mjs install --restart` runs this after the install; it can be run by hand as well. It waits
# for nothing: whether the app came up is read from its health route and UI visibility check by whoever ran this.
#
#   open-app.ps1 [-Executable <path>] [-AllowHiddenDesktop]
#
# Exit code: 0 Explorer was asked, 3 refused because the executable is missing or caller is on a hidden desktop.
param(
  [string]$Executable = "$env:LOCALAPPDATA\Programs\Agentic OS\Agentic OS.exe",
  [switch]$AllowHiddenDesktop
)
$ErrorActionPreference = 'Stop'
if (-not (Test-Path -LiteralPath $Executable -PathType Leaf)) { Write-Output "Refused: $Executable is not there; nothing was started."; exit 3 }
if (-not $AllowHiddenDesktop) {
  if (-not ('AosDesktopGuard' -as [type])) {
    Add-Type -TypeDefinition @"
using System;
using System.Runtime.InteropServices;
using System.Text;
public static class AosDesktopGuard {
  [DllImport("kernel32.dll")] public static extern uint GetCurrentThreadId();
  [DllImport("user32.dll")] public static extern IntPtr GetProcessWindowStation();
  [DllImport("user32.dll")] public static extern IntPtr GetThreadDesktop(uint dwThreadId);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern bool GetUserObjectInformationW(IntPtr hObj, int nIndex, StringBuilder pvInfo, uint nLength, out uint lpnLengthNeeded);
  public static string CurrentWindowStationName() {
    uint need = 0;
    var sb = new StringBuilder(256);
    if (!GetUserObjectInformationW(GetProcessWindowStation(), 2, sb, (uint)(sb.Capacity * 2), out need)) return "";
    return sb.ToString();
  }
  public static string CurrentDesktopName() {
    uint need = 0;
    var sb = new StringBuilder(256);
    if (!GetUserObjectInformationW(GetThreadDesktop(GetCurrentThreadId()), 2, sb, (uint)(sb.Capacity * 2), out need)) return "";
    return sb.ToString();
  }
}
"@ -ErrorAction Stop
  }
  $winsta = [AosDesktopGuard]::CurrentWindowStationName()
  $desk = [AosDesktopGuard]::CurrentDesktopName()
  if (($winsta -ine 'WinSta0') -or ($desk -ine 'Default')) {
    Write-Output "Refused: current Win32 desktop is '$winsta\$desk', not 'WinSta0\Default'; launching through Explorer here would open the app on an invisible desktop. Run from the interactive Default desktop, or pass -AllowHiddenDesktop for isolated tests."
    exit 3
  }
}
Start-Process explorer.exe -ArgumentList "`"$Executable`""
Write-Output "Asked Explorer to open $Executable."
