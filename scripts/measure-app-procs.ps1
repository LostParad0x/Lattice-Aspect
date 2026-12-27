# Read-only process sampling for scripts/measure-app.mjs (upgrade plan, package 0.0). For a fixed number of seconds it
# counts the git.exe processes that appear (and how many are children of the app) and the CPU time each kind of app
# process used. It starts nothing and changes nothing. Hard limits: 5 to 120 seconds.
param([int]$Seconds = 60, [string]$Name = 'Agentic OS')
$ErrorActionPreference = 'Stop'
if ($Seconds -lt 5 -or $Seconds -gt 120) { throw 'Seconds must be between 5 and 120.' }

function Snap {
  Get-CimInstance Win32_Process -Filter "Name='$Name.exe'" | ForEach-Object {
    [pscustomobject]@{
      id = $_.ProcessId
      kind = if ($_.CommandLine -match '--type=([a-z-]+)') { $Matches[1] } else { 'main' }
      cpu = ($_.KernelModeTime + $_.UserModeTime) / 1e7
    }
  }
}

$before = @(Snap)
$appIds = @($before | ForEach-Object { $_.id })
$seen = @{}
$fromApp = 0
$end = (Get-Date).AddSeconds($Seconds)
while ((Get-Date) -lt $end) {
  foreach ($g in Get-CimInstance Win32_Process -Filter "Name='git.exe'") {
    if (-not $seen.ContainsKey($g.ProcessId)) {
      $seen[$g.ProcessId] = $true
      if ($appIds -contains $g.ParentProcessId) { $fromApp++ }
    }
  }
  Start-Sleep -Milliseconds 400
}
$after = @(Snap)
$used = foreach ($b in $before) {
  $a = $after | Where-Object { $_.id -eq $b.id }
  if ($a) { [pscustomobject]@{ kind = $b.kind; seconds = $a.cpu - $b.cpu } }
}
$cpu = @($used | Group-Object kind | ForEach-Object {
  [pscustomobject]@{ kind = $_.Name; processes = $_.Count; cpuSeconds = [math]::Round(($_.Group | Measure-Object seconds -Sum).Sum, 2) }
})
[pscustomobject]@{ seconds = $Seconds; appProcesses = $before.Count; gitSeen = $seen.Count; gitFromApp = $fromApp; cpu = $cpu } | ConvertTo-Json -Depth 5
