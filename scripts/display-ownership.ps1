# Which graphics adapter drives a live display, read from Windows as a fact (2026-11-24; the estimator measurement plan,
# section 2). Read-only, no admin rights. Prints one JSON object:
#   { source, activePaths, adapters: [{ luid, counterLuid, desc, vendorId, deviceId, activeOutputs, drivesDisplay }] }
# Primary source: QueryDisplayConfig(QDC_ONLY_ACTIVE_PATHS) from user32.dll; each active path's sourceInfo.adapterId is the
# LUID of the adapter scanning out that display. Adapters come from Windows' DirectX records (HKLM\SOFTWARE\Microsoft\DirectX:
# Description, AdapterLuid, VendorId, DeviceId), kept only when the GPU memory counters know their LUID (a live adapter;
# records of removed hardware stay in the registry). Display ownership is never inferred from memory in use.
$ErrorActionPreference = 'Stop'
$out = [ordered]@{ source = 'display-config'; error = $null; activePaths = $null; adapters = @() }
try {
  Add-Type -Language CSharp -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
public static class AosDisplayConfig {
  [DllImport("user32.dll")] public static extern int GetDisplayConfigBufferSizes(uint flags, out uint numPaths, out uint numModes);
  [DllImport("user32.dll")] public static extern int QueryDisplayConfig(uint flags, ref uint numPaths, IntPtr paths, ref uint numModes, IntPtr modes, IntPtr topology);
  // DISPLAYCONFIG_PATH_INFO is 72 bytes; DISPLAYCONFIG_MODE_INFO is 64. Returns, per active path, the source adapter LUID
  // (HighPart, LowPart) and the target's output technology and availability.
  public static long[] ActiveSourceAdapters(out int[] tech, out int[] available) {
    const uint QDC_ONLY_ACTIVE_PATHS = 2;
    for (int attempt = 0; attempt < 4; attempt++) {
      uint np, nm;
      int rc = GetDisplayConfigBufferSizes(QDC_ONLY_ACTIVE_PATHS, out np, out nm);
      if (rc != 0) throw new Exception("GetDisplayConfigBufferSizes returned " + rc);
      IntPtr paths = Marshal.AllocHGlobal((int)Math.Max(1, np) * 72), modes = Marshal.AllocHGlobal((int)Math.Max(1, nm) * 64);
      try {
        rc = QueryDisplayConfig(QDC_ONLY_ACTIVE_PATHS, ref np, paths, ref nm, modes, IntPtr.Zero);
        if (rc == 122) continue; // ERROR_INSUFFICIENT_BUFFER: the topology changed between the two calls
        if (rc != 0) throw new Exception("QueryDisplayConfig returned " + rc);
        long[] luids = new long[np]; tech = new int[np]; available = new int[np];
        for (int i = 0; i < np; i++) {
          IntPtr p = new IntPtr(paths.ToInt64() + i * 72);
          uint low = (uint)Marshal.ReadInt32(p, 0); int high = Marshal.ReadInt32(p, 4);
          luids[i] = ((long)high << 32) | low;
          tech[i] = Marshal.ReadInt32(p, 36); available[i] = Marshal.ReadInt32(p, 60);
        }
        return luids;
      } finally { Marshal.FreeHGlobal(paths); Marshal.FreeHGlobal(modes); }
    }
    throw new Exception("QueryDisplayConfig kept answering ERROR_INSUFFICIENT_BUFFER");
  }
}
'@
  $tech = $null; $avail = $null
  $active = [AosDisplayConfig]::ActiveSourceAdapters([ref]$tech, [ref]$avail)
  $out.activePaths = @(for ($i = 0; $i -lt $active.Length; $i++) { [ordered]@{ luid = ('{0:x16}' -f $active[$i]); outputTechnology = $tech[$i]; targetAvailable = [bool]$avail[$i] } })
} catch { $out.source = 'none'; $out.error = "Active display outputs could not be read: $($_.Exception.Message)" }

# live adapters: LUIDs the GPU memory counters know
$live = @{}
try {
  $cat = New-Object System.Diagnostics.PerformanceCounterCategory('GPU Adapter Memory')
  foreach ($name in $cat.GetInstanceNames()) { if ($name -match 'luid_0x([0-9a-f]{8})_0x([0-9a-f]{8})') { $live[("$($Matches[1])$($Matches[2])").ToLower()] = $name } }
} catch {}
$seen = @{}
foreach ($k in Get-ChildItem -LiteralPath 'HKLM:\SOFTWARE\Microsoft\DirectX' -ErrorAction SilentlyContinue) {
  $p = Get-ItemProperty -LiteralPath $k.PSPath
  if (-not $p.Description -or $null -eq $p.AdapterLuid) { continue }
  $luid = ('{0:x16}' -f [int64]$p.AdapterLuid)
  if (-not $live.ContainsKey($luid) -or $seen.ContainsKey($luid)) { continue }
  $seen[$luid] = $true
  $n = 0; if ($out.activePaths) { $n = @($out.activePaths | Where-Object { $_.luid -eq $luid }).Count }
  $out.adapters += [ordered]@{
    luid = $luid; counterLuid = ('luid_0x{0}_0x{1}' -f $luid.Substring(0, 8), $luid.Substring(8)); desc = [string]$p.Description
    vendorId = $(if ($null -ne $p.VendorId) { '{0:x4}' -f [int]$p.VendorId } else { $null }); deviceId = $(if ($null -ne $p.DeviceId) { '{0:x4}' -f [int]$p.DeviceId } else { $null })
    activeOutputs = $(if ($out.source -eq 'display-config') { $n } else { $null })
    drivesDisplay = $(if ($out.source -eq 'display-config') { $n -gt 0 } else { $null })
  }
}
$out | ConvertTo-Json -Depth 5 -Compress
