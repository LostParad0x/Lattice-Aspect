# Windows GPU memory counters, one JSON line a second, for the estimator measurements (2026-11-24). Read-only.
# Each line: { t (ms since epoch), ms (how long the read took), adapters: { <luid16>: [dedicatedBytes, sharedBytes] },
#              procs: [[pid, luid16, dedicatedBytes, sharedBytes]] }
# Counters: \GPU Adapter Memory(*)\Dedicated Usage and Shared Usage, and \GPU Process Memory(pid_*)\Dedicated Usage and
# Shared Usage, read in one pass per category (PerformanceCounterCategory.ReadCategory). Process rows below 16 MiB in both
# are left out to keep the line short. It ends when the process -ParentPid names is gone (the runner that started it went
# away) or after -Seconds (a hard limit of its own).
param([int]$Seconds = 2400, [int]$IntervalMs = 1000, [int]$ParentPid = 0)
$ErrorActionPreference = 'Stop'
$adapterCat = New-Object System.Diagnostics.PerformanceCounterCategory('GPU Adapter Memory')
$procCat = New-Object System.Diagnostics.PerformanceCounterCategory('GPU Process Memory')
$end = [DateTime]::UtcNow.AddSeconds($Seconds)
$next = [DateTime]::UtcNow
function Luid([string]$name) { if ($name -match 'luid_0x([0-9a-f]{8})_0x([0-9a-f]{8})') { return ("$($Matches[1])$($Matches[2])").ToLower() } return $null }
while ([DateTime]::UtcNow -lt $end) {
  if ($ParentPid -gt 0) { try { $pp = [System.Diagnostics.Process]::GetProcessById($ParentPid); if ($pp.HasExited) { break } } catch { break } }
  $t0 = [DateTime]::UtcNow
  $line = [ordered]@{ t = [int64]([DateTimeOffset]$t0).ToUnixTimeMilliseconds(); ms = 0; adapters = [ordered]@{}; procs = @() }
  try {
    $a = $adapterCat.ReadCategory()
    $ded = $a['Dedicated Usage']; $shr = $a['Shared Usage']
    foreach ($k in $ded.Keys) { $l = Luid $k; if ($l) { $s = 0; if ($shr.Contains($k)) { $s = $shr[$k].RawValue }; $line.adapters[$l] = @([int64]$ded[$k].RawValue, [int64]$s) } }
    $p = $procCat.ReadCategory()
    $pd = $p['Dedicated Usage']; $ps = $p['Shared Usage']
    foreach ($k in $pd.Keys) {
      $d = [int64]$pd[$k].RawValue; $s = 0; if ($ps.Contains($k)) { $s = [int64]$ps[$k].RawValue }
      if ($d -lt 16MB -and $s -lt 16MB) { continue }
      if ($k -match '^pid_(\d+)_') { $line.procs += ,@([int]$Matches[1], (Luid $k), $d, $s) }
    }
  } catch { $line.error = $_.Exception.Message }
  $line.ms = [int]([DateTime]::UtcNow - $t0).TotalMilliseconds
  [Console]::Out.WriteLine(($line | ConvertTo-Json -Depth 4 -Compress))
  [Console]::Out.Flush()
  $next = $next.AddMilliseconds($IntervalMs)
  $wait = ($next - [DateTime]::UtcNow).TotalMilliseconds
  if ($wait -gt 0) { Start-Sleep -Milliseconds ([int]$wait) } else { $next = [DateTime]::UtcNow }
}
