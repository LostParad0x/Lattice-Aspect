# Restarts the Agentic OS MCP gateway (review of claude/upgrade-sec-reads, finding 5, 2026-11-10; second review, item 3).
# The gateway is a separate process that an install does not restart: it keeps the code it started with, and after an
# install that changes how it talks to the service its reads fail until it is restarted. `node scripts/release.mjs install
# --restart --restart-gateway` runs this; it can be run by hand as well, from your own PowerShell window.
#
#   restart-gateway.ps1 [-Port 4875] [-Start <the gateway's start script>] [-Entry 'server/mcp-gateway/index.ts'] [-WaitSeconds 30] [-BackendFile <gateway-backend.json>] [-DryRun]
#
# The process is the one listening on -Port, and only when its command line runs -Entry (the gateway's own entry file):
# never chosen by its image name. Anything else on the port: refused, nothing ended. That process is ended by its PID.
# Then -Start (by default the start script the gateway's scheduled task runs, %USERPROFILE%\.agentic-os\mcp\start-mcp.ps1)
# runs in a process of its own, hidden the way the scheduled task runs it (conhost --headless), started through the shell
# so that it inherits none of this script's handles, and waited for at most 60 s.
#
# Its exit code decides nothing. start-mcp.ps1 stops at its first error, which can come before it starts the gateway (the
# gateway is then not running) or after (its tunnel part; the gateway is then up). What decides is whether, within
# -WaitSeconds, a process whose command line runs -Entry listens on -Port; when the gateway then says in -BackendFile
# (AOS_GATEWAY_BACKEND, else %USERPROFILE%\.agentic-os\gateway-backend.json) whether it can read from the app, that word is
# reported too, as advice (server/mcp-gateway/backend-state.ts). A failure says what state things are in.
#
# Nothing here waits on a handle the gateway holds. The start script's process gets none of this script's pipes, so the
# gateway it starts holds none either (running start-mcp.ps1 through a pipe, `& powershell -File ... | Out-Null`, hangs
# for ever because the detached gateway inherits the pipe). release.mjs ends only this script at its time limit, never
# what it started (runHelper with tree: false). The new gateway is still a descendant of whatever ran this, so run it from
# your own window; if it ends with an agent's session, the gateway's scheduled task (every 5 minutes) starts it again.
# It never reads the gateway's keys or registry.
#
# The last line printed is one JSON object: result, pid (the gateway ended), newPid, reads, message. result: restarted,
# started, dry-run, refused (nothing ended), still-running (ended, but something still listens), not-back (no gateway
# listens afterwards), other (something that is not the gateway listens afterwards).
# Exit code: 0 restarted or started, 3 refused with nothing ended, 4 still-running, not-back or other.
param([int]$Port = 4875, [string]$Start = (Join-Path $env:USERPROFILE '.agentic-os\mcp\start-mcp.ps1'), [string]$Entry = 'server/mcp-gateway/index.ts', [int]$WaitSeconds = 30, [string]$BackendFile = '', [switch]$DryRun)
$ErrorActionPreference = 'Stop'

function Done([string]$Result, [int]$Code, [string]$Message, [int]$Id = 0, [int]$NewId = 0, [string]$Reads = '') {
  Write-Output $Message
  Write-Output (@{ result = $Result; pid = $Id; newPid = $NewId; reads = $Reads; message = $Message } | ConvertTo-Json -Compress)
  exit $Code
}
function Listeners { return @(Get-NetTCPConnection -LocalPort $Port -State Listen -ErrorAction SilentlyContinue | Select-Object -ExpandProperty OwningProcess -Unique | Where-Object { $_ -gt 0 }) }
function CommandLine([int]$Id) {
  $proc = Get-CimInstance Win32_Process -Filter "ProcessId=$Id" -ErrorAction SilentlyContinue
  if ($proc) { return ([string]$proc.CommandLine).Replace('\', '/') } else { return '' }
}
function IsGateway([int]$Id) { return (CommandLine $Id).Contains($Entry.Replace('\', '/')) }
function WaitFor([scriptblock]$Condition, [int]$Seconds) {
  $deadline = (Get-Date).AddSeconds($Seconds)
  do { if (& $Condition) { return $true }; Start-Sleep -Milliseconds 250 } while ((Get-Date) -lt $deadline)
  return [bool](& $Condition)
}

if ($Port -lt 1 -or $Port -gt 65535) { Done 'refused' 3 "-Port must be a port number; nothing was ended." }
if (-not (Test-Path -LiteralPath $Start -PathType Leaf)) { Done 'refused' 3 "The gateway's start script $Start is not there, so it could not be started again; nothing was ended." }
if (-not $BackendFile) { $BackendFile = if ($env:AOS_GATEWAY_BACKEND) { $env:AOS_GATEWAY_BACKEND } else { Join-Path $env:USERPROFILE '.agentic-os\gateway-backend.json' } }
$owners = Listeners
$target = 0
if ($owners.Count -gt 1) { Done 'refused' 3 "More than one process listens on port $Port (PID $($owners -join ', ')); nothing was ended." }
if ($owners.Count -eq 1) {
  $target = [int]$owners[0]
  if (-not (IsGateway $target)) { Done 'refused' 3 "PID $target listens on port $Port, but its command line does not run $Entry, so it is not the gateway; nothing was ended." $target }
}
if ($DryRun) { Done 'dry-run' 0 $(if ($target) { "Would end the gateway (PID $target) listening on port $Port and start it again with $Start." } else { "Nothing listens on port ${Port}: would start the gateway with $Start." }) $target }
if ($target) {
  Stop-Process -Id $target -Force -ErrorAction SilentlyContinue
  if (-not (WaitFor { (Listeners).Count -eq 0 } 15)) { Done 'still-running' 4 "The gateway (PID $target) was ended, but something still listens on port $Port; nothing was started." $target }
}

# The start script, in a process of its own (see above). How it ended is reported, never trusted: a hidden console host
# does not hand back its exit code, so the script runs inside a small wrapper that writes whether it stopped on an error,
# and with which message, to a file of this run's own.
$startedAt = Get-Date
$outcome = Join-Path ([IO.Path]::GetTempPath()) "aos-restart-gateway-$PID-$([guid]::NewGuid().ToString('N')).txt"
$quote = { param([string]$Text) "'" + $Text.Replace("'", "''") + "'" }
$wrapper = "try { & $(& $quote $Start); `$said = 'ok' } catch { `$said = 'stopped on an error: ' + `$_.Exception.Message }; Set-Content -LiteralPath $(& $quote $outcome) -Value `$said -Encoding UTF8"
$psArgs = @('-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', [Convert]::ToBase64String([Text.Encoding]::Unicode.GetBytes($wrapper)))
$startProblem = ''
try {
  $conhost = Join-Path $env:SystemRoot 'System32\conhost.exe'
  $proc = if (Test-Path -LiteralPath $conhost -PathType Leaf) { Start-Process -FilePath $conhost -ArgumentList (@('--headless', 'powershell.exe') + $psArgs) -WindowStyle Hidden -PassThru } else { Start-Process -FilePath 'powershell.exe' -ArgumentList $psArgs -WindowStyle Hidden -PassThru }
  if (-not $proc.WaitForExit(60000)) { $startProblem = 'had not ended after 60 s and was left running' }
} catch { $startProblem = "could not be run ($($_.Exception.Message))" }
$said = ''
try { $said = ([string](Get-Content -LiteralPath $outcome -Raw -ErrorAction Stop)).Trim() } catch { }
Remove-Item -LiteralPath $outcome -Force -ErrorAction SilentlyContinue
$scriptSaid = if ($startProblem) { "its start script $startProblem" } elseif ($said -and $said -ne 'ok') { "its start script $said" } elseif (-not $said) { 'its start script ended without saying how' } else { '' }
$ended = if ($target) { "The gateway (PID $target) was ended; " } else { "Nothing listened on port $Port; " }

if (-not (WaitFor { (Listeners).Count -gt 0 } $WaitSeconds)) {
  Done 'not-back' 4 "$($ended)after running $Start nothing listens on port $Port within $WaitSeconds s$(if ($scriptSaid) { " ($scriptSaid)" }). The gateway is NOT running. Start it with: powershell -NoProfile -ExecutionPolicy Bypass -File `"$Start`"; its scheduled task also starts it within 5 minutes." $target
}
$now = @(Listeners)
$new = [int]$now[0]
if (-not (IsGateway $new)) { Done 'other' 4 "$($ended)PID $new listens on port $Port now, and its command line does not run ${Entry}: it is not the gateway, so the gateway is NOT running there$(if ($scriptSaid) { " ($scriptSaid)" })." $target $new }

# Its own word on reading from the app, once it has written one since it started (advice; release.mjs checks it itself).
$reads = ''
$null = WaitFor {
  try {
    $said = Get-Content -LiteralPath $BackendFile -Raw -ErrorAction Stop | ConvertFrom-Json
    if ([int]$said.pid -eq $new -and [datetime]::Parse([string]$said.checkedAt).ToUniversalTime() -ge $startedAt.ToUniversalTime().AddSeconds(-1)) { $script:reads = [string]$said.state }
  } catch { }
  return [bool]$script:reads
} 5
$word = if ($reads -eq 'proven') { ' It says it reads from the app with its key.' } elseif ($reads) { " It says it cannot read from the app yet ($reads)." } else { ' It has not said yet whether it reads from the app.' }
$late = if ($scriptSaid) { " The gateway is up, though $scriptSaid; that came after it started the gateway (a later step, such as the tunnel): look at its log." } else { '' }
if ($target) { Done 'restarted' 0 "The gateway (PID $target) was ended and started again (PID $new); it listens on port $Port.$word$late" $target $new $reads }
Done 'started' 0 "Nothing listened on port $Port; the gateway was started (PID $new) and listens there.$word$late" 0 $new $reads
