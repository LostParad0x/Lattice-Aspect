# Asks one exact Lattice Aspect process to quit through its own quit path: a Windows session-end request to its main window,
# which the app answers with app.quit(). The tracked form of the helper that installs used from qa\ (upgrade plan 1.5,
# 2026-11-10). `node scripts/release.mjs install --restart` runs it; it can be run by hand as well.
#
#   quit-app.ps1 [-ProcessId <pid>] [-Executable <path>] [-Port 4871] [-WaitSeconds 90] [-Title <title>] [-Force] [-DryRun]
#   quit-app.ps1 -Leftover -StartedAfter <time> [-Executable <path>] [-Port 4871] [-WaitSeconds 30] [-AllowListening] [-DryRun]
#
# Quit, the first form. The process is the one named by -ProcessId, or else the one process whose executable is exactly
# -Executable and that owns a window titled exactly -Title. Without -Title that is the app's name, Lattice Aspect, or the
# name it had until 2026-11-21, Agentic OS: an install made from this source closes the build that is running, which may
# be from before the name changed. The program itself kept its path and file name (desktop/identity.ts). It is never
# chosen by its image name. Unless that holds, and
# (without -Force) the service on -Port reports no managed session at work, it refuses and sends nothing. It sends no
# keystroke, takes no focus and ends nothing: the app closes itself, and this waits up to -WaitSeconds for it. A window that
# does not answer the request is asked again within that time, and the answer says when no window took it.
#
# Leftover, the second form, is for one case: install --restart opened a build that never came up and has no main window
# to ask (it stopped at an error dialog, or never finished starting). It ends, by PID, the processes whose executable is
# exactly -Executable and that were created at or after -StartedAfter, the moment that command opened the app. It refuses
# while anything listens on -Port: a service that listens may hold the data folder, and is never ended from here.
#
# The service answers whether work is running only to the page key since 2026-11-10 (security review H2). The key is read
# from -DataDir (the app's data folder; the repository's data\ unless named) and sent only after the listener on -Port
# proved it holds it (H1: HMAC-SHA256 of a fresh nonce, scripts/service-proof.mjs). A build from before that answers
# without it; anything else on the port is never sent the key.
#
# The last line printed is one JSON object: result (exited, not-running, ended, dry-run, refused, still-running), pids, message.
# Exit code: 0 the app is gone or was not there, 3 refused with nothing sent or ended, 4 still running after the wait (it took
# the request, or none of its windows answered one; the message says which).
param([int]$ProcessId = 0, [string]$Executable = "$env:LOCALAPPDATA\Programs\Agentic OS\Agentic OS.exe", [int]$Port = 4871, [int]$WaitSeconds = 90, [string]$Title = '', [switch]$Force, [switch]$DryRun, [switch]$Leftover, [switch]$AllowListening, [switch]$PreserveHosts, [switch]$BuildChanging, [string]$TargetBuildId = '', [string]$ManifestPath = '', [string]$StartedAfter = '', [string]$DataDir = (Join-Path $PSScriptRoot '..\data'))
$ErrorActionPreference = 'Stop'
# the window titles that name the app: the one asked for, or the app's own name (v1/v2) and its earlier one
$Titles = if ($Title) { @($Title) } else { @('Lattice Aspect', 'Agentic OS') + @('Lattice Aspect v2') }
$Titled = ($Titles | ForEach-Object { "'$_'" }) -join ' or '

function Base64Url([byte[]]$Bytes) { return [Convert]::ToBase64String($Bytes).TrimEnd('=').Replace('+', '-').Replace('/', '_') }
# A web session holding the page key's cookie for the service on -Port, once it proved it holds the key in -DataDir;
# otherwise nothing, and nothing was sent. (Windows PowerShell drops a Cookie header given in -Headers, so the cookie goes
# in the session.) Never printed.
function ProvenSession {
  $file = Join-Path $DataDir 'page.key'
  if (-not (Test-Path -LiteralPath $file -PathType Leaf)) { return $null }
  $key = (Get-Content -LiteralPath $file -Raw).Trim()
  if ($key -notmatch '^[A-Za-z0-9_-]{43}$') { return $null }
  $bytes = New-Object byte[] 32
  [System.Security.Cryptography.RandomNumberGenerator]::Create().GetBytes($bytes)
  $nonce = Base64Url $bytes
  try { $answer = Invoke-RestMethod -Uri "http://127.0.0.1:$Port/api/page/proof?nonce=$nonce" -TimeoutSec 5 -MaximumRedirection 0 } catch { return $null }
  $hmac = [System.Security.Cryptography.HMACSHA256]::new([Text.Encoding]::UTF8.GetBytes($key))
  $want = [Text.Encoding]::ASCII.GetBytes((Base64Url $hmac.ComputeHash([Text.Encoding]::UTF8.GetBytes("agentic-os page proof 1`n127.0.0.1:$Port`n$nonce"))))
  $got = [Text.Encoding]::ASCII.GetBytes([string]$answer.proof)
  if ($got.Length -ne $want.Length) { return $null }
  $diff = 0
  for ($i = 0; $i -lt $want.Length; $i++) { $diff = $diff -bor ($got[$i] -bxor $want[$i]) }
  if ($diff -ne 0) { return $null }
  $session = New-Object Microsoft.PowerShell.Commands.WebRequestSession
  $session.Cookies.Add((New-Object System.Net.Cookie("aos-page-$Port", $key, '/', '127.0.0.1')))
  return $session
}

function Done([string]$Result, [int]$Code, [string]$Message, $Ids = @()) {
  Write-Output $Message
  Write-Output (@{ result = $Result; pids = @($Ids); message = $Message } | ConvertTo-Json -Compress)
  exit $Code
}
function Running([int]$Id) { return [bool](Get-Process -Id $Id -ErrorAction SilentlyContinue) }

if ($PreserveHosts -and $BuildChanging) {
  Done 'refused' 3 "-PreserveHosts cannot be used when the build is changing; host survival applies only to a restart of the same build. Nothing sent."
}

if ($Leftover) {
  try { $after = [datetime]::Parse($StartedAfter, [cultureinfo]::InvariantCulture, [System.Globalization.DateTimeStyles]::RoundtripKind).ToLocalTime() }
  catch { Done 'refused' 3 "-StartedAfter must be the time the app was opened (it was '$StartedAfter'); nothing was ended." }
  $mine = @(Get-CimInstance Win32_Process | Where-Object { $_.ExecutablePath -eq $Executable -and $_.CreationDate -ge $after })
  if ($mine.Count -eq 0) { Done 'not-running' 0 "No process of $Executable was started since $StartedAfter." }
  $ids = @($mine | ForEach-Object { [int]$_.ProcessId })
  $listening = $false
  $probe = New-Object System.Net.Sockets.TcpClient
  try { $pending = $probe.BeginConnect('127.0.0.1', $Port, $null, $null); $listening = $pending.AsyncWaitHandle.WaitOne(1500) -and $probe.Connected } catch { $listening = $false } finally { $probe.Close() }
  if (-not $AllowListening) {
    if ($listening) { Done 'refused' 3 "Something listens on port $Port, so the processes started since $StartedAfter (PID $($ids -join ', ')) are not ended by force: a service that listens may hold the data folder. Nothing was ended." $ids }
  } elseif ($listening) {
    $portOwners = @(Get-NetTCPConnection -LocalPort $Port -State Listen -ErrorAction SilentlyContinue | ForEach-Object { [int]$_.OwningProcess } | Where-Object { $_ -gt 0 } | Sort-Object -Unique)
    $foreign = @($portOwners | Where-Object { $ids -notcontains $_ })
    if ($portOwners.Count -eq 0 -or $foreign.Count -gt 0) {
      Done 'refused' 3 "Port $Port is owned by a process not started since $StartedAfter from $Executable (listener PID $($portOwners -join ', ')); nothing was ended." $ids
    }
  }
  if ($DryRun) { Done 'dry-run' 0 "Would end PID $($ids -join ', ') ($Executable, started since $StartedAfter)." $ids }
  # the ones nothing of the same start is the parent of first; each is ended by its own PID, and nothing else is
  foreach ($p in @($mine | Sort-Object { $ids -contains [int]$_.ParentProcessId })) { Stop-Process -Id $p.ProcessId -Force -ErrorAction SilentlyContinue }
  $deadline = (Get-Date).AddSeconds($WaitSeconds)
  do { $left = @($ids | Where-Object { Running $_ }); if ($left.Count -eq 0) { break }; Start-Sleep -Milliseconds 200 } while ((Get-Date) -lt $deadline)
  if ($left.Count) { Done 'still-running' 4 "PID $($left -join ', ') still running $WaitSeconds s after it was ended." $left }
  $listenNote = if ($listening -and $AllowListening) { "and listening on port $Port (UI-rejected rollback)" } else { "and nothing listening on port $Port" }
  Done 'ended' 0 "Ended PID $($ids -join ', '): started since $StartedAfter from $Executable, with no main window to ask $listenNote." $ids
}

Add-Type @'
using System; using System.Collections.Generic; using System.Runtime.InteropServices; using System.Text;
public static class AosAppQuit {
  public delegate bool E(IntPtr h, IntPtr l);
  [DllImport("user32.dll")] public static extern bool EnumWindows(E e, IntPtr l);
  [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr h, out uint p);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern int GetWindowText(IntPtr h, StringBuilder s, int n);
  [DllImport("user32.dll", SetLastError = true)] public static extern IntPtr SendMessageTimeout(IntPtr h, uint msg, UIntPtr w, IntPtr l, uint flags, uint timeout, out UIntPtr result);
  [DllImport("user32.dll")] public static extern bool IsWindow(IntPtr h);
  [DllImport("kernel32.dll", SetLastError = true)] public static extern IntPtr OpenProcess(uint access, bool inherit, int pid);
  [DllImport("kernel32.dll")] public static extern uint WaitForSingleObject(IntPtr h, uint ms);
  [DllImport("kernel32.dll")] public static extern bool GetProcessTimes(IntPtr h, out long created, out long exited, out long kernel, out long user);
  // The one process, held by a handle that may only wait for it and read when it started (SYNCHRONIZE 0x00100000 and
  // PROCESS_QUERY_LIMITED_INFORMATION 0x1000), never full access (second review of 2026-11-11). Zero, with the error, when
  // it could not be opened (87: no such process).
  public static IntPtr Watch(int pid, out int error) { IntPtr h = OpenProcess(0x00101000, false, pid); error = h == IntPtr.Zero ? Marshal.GetLastWin32Error() : 0; return h; }
  public static DateTime StartedUtc(IntPtr h) { long c, e, k, u; return GetProcessTimes(h, out c, out e, out k, out u) ? DateTime.FromFileTimeUtc(c) : DateTime.MinValue; }
  // Whether it has exited, waiting at most ms for it (0: just look).
  public static bool Exited(IntPtr h, uint ms) { return WaitForSingleObject(h, ms) == 0; }
  // The id of the process that owns a window now (0 when it is gone): asked again before each request.
  public static int Owner(IntPtr h) { if (!IsWindow(h)) return 0; uint p; GetWindowThreadProcessId(h, out p); return (int)p; }
  // Every top-level window with exactly one of these titles: its handle, and the id of the process that owns it.
  public static List<KeyValuePair<IntPtr, int>> Titled(string[] titles) {
    var found = new List<KeyValuePair<IntPtr, int>>();
    EnumWindows(delegate(IntPtr h, IntPtr l) {
      var text = new StringBuilder(512);
      GetWindowText(h, text, 512);
      if (Array.IndexOf(titles, text.ToString()) >= 0) { uint owner; GetWindowThreadProcessId(h, out owner); found.Add(new KeyValuePair<IntPtr, int>(h, (int)owner)); }
      return true;
    }, IntPtr.Zero);
    return found;
  }
  // The session-end request the app's main window answers by quitting. True once the window took it; false when it did not
  // answer within timeoutMs, and then it never receives it (measured 2026-11-11: a window whose thread was busy 13 s never
  // got a request that gave up after 10 s, and one busy 7 s got it as soon as it was free).
  public static bool AskToQuit(IntPtr window, uint timeoutMs) {
    UIntPtr result;
    return SendMessageTimeout(window, 0x0011, UIntPtr.Zero, (IntPtr)1, 0x0002, timeoutMs, out result) != IntPtr.Zero;
  }
}
'@

$windows = @([AosAppQuit]::Titled([string[]]$Titles))
if ($ProcessId -gt 0) {
  $proc = Get-CimInstance Win32_Process -Filter "ProcessId=$ProcessId"
  if (-not $proc) { Done 'not-running' 0 "Process $ProcessId is not running." }
  if ($proc.ExecutablePath -ne $Executable) { Done 'refused' 3 "PID $ProcessId is $($proc.ExecutablePath), not $Executable; nothing sent." @($ProcessId) }
} else {
  $owners = @()
  foreach ($id in @($windows | ForEach-Object { $_.Value } | Sort-Object -Unique)) {
    $candidate = Get-CimInstance Win32_Process -Filter "ProcessId=$id"
    if ($candidate -and $candidate.ExecutablePath -eq $Executable) { $owners += [int]$id }
  }
  if ($owners.Count -eq 0) { Done 'not-running' 0 "No window titled $Titled belongs to a process of ${Executable}: nothing to ask." }
  if ($owners.Count -gt 1) { Done 'refused' 3 "More than one process of $Executable owns a window titled $Titled (PID $($owners -join ', ')); nothing sent. Name one with -ProcessId." $owners }
  $ProcessId = $owners[0]
}
$targets = @($windows | Where-Object { $_.Value -eq $ProcessId })
if ($targets.Count -eq 0) { Done 'refused' 3 "No window titled $Titled belongs to PID $ProcessId; nothing sent." @($ProcessId) }
# The one process, held by its own handle from here on, its start time checked against the process checked above: whether
# it exited is read from that handle, never from the process list by its number, which Windows hands out again and which can
# still list a process that has exited (2026-11-11).
$cim = Get-CimInstance Win32_Process -Filter "ProcessId=$ProcessId"
if (-not $cim) { Done 'not-running' 0 "Process $ProcessId is not running." }
$openError = 0
$app = [AosAppQuit]::Watch($ProcessId, [ref]$openError)
if ($app -eq [IntPtr]::Zero -and $openError -eq 87) { Done 'not-running' 0 "Process $ProcessId is not running." }
# a process this helper may not open even to wait for it (another user's, or one running elevated) is refused
if ($app -eq [IntPtr]::Zero) { Done 'refused' 3 "PID $ProcessId could not be opened to watch it exit (Windows error $openError); nothing sent." @($ProcessId) }
$startedAt = [AosAppQuit]::StartedUtc($app)
if ($cim.ExecutablePath -ne $Executable -or [Math]::Abs(($startedAt - $cim.CreationDate.ToUniversalTime()).TotalSeconds) -gt 1) { Done 'refused' 3 "PID $ProcessId is no longer the process that was checked; nothing sent." @($ProcessId) }
$session = $null
$verifiedBuildId = ''
if ($PreserveHosts) {
  # Host survival applies strictly to a restart of the same build, never across an update/install.
  $session = ProvenSession
  if (-not $session) {
    Done 'refused' 3 "Refused -PreserveHosts: the service on port $Port did not prove it holds the page key in $DataDir, so same-build identity could not be verified. Nothing sent." @($ProcessId)
  }
  $wantBuildId = $TargetBuildId.Trim().ToLowerInvariant()
  if (-not $wantBuildId) {
    $mPath = if ($ManifestPath) { $ManifestPath } else { Join-Path $PSScriptRoot '..\dist\build-manifest.json' }
    if (-not (Test-Path -LiteralPath $mPath -PathType Leaf)) {
      Done 'refused' 3 "Refused -PreserveHosts: build manifest not found at $mPath and -TargetBuildId was not supplied. Host survival applies only to a verified same-build restart. Nothing sent." @($ProcessId)
    }
    try {
      $manifest = Get-Content -LiteralPath $mPath -Raw | ConvertFrom-Json
      $wantBuildId = ([string]$manifest.buildId).Trim().ToLowerInvariant()
    } catch {
      Done 'refused' 3 "Refused -PreserveHosts: could not read build manifest at $mPath ($($_.Exception.Message)). Nothing sent." @($ProcessId)
    }
  }
  if ($wantBuildId -notmatch '^[0-9a-f]{64}$') {
    Done 'refused' 3 "Refused -PreserveHosts: target build id ('$wantBuildId') is not a valid 64-hex build id. Host survival applies only to a verified same-build restart. Nothing sent." @($ProcessId)
  }
  try {
    $health = Invoke-RestMethod -Uri "http://127.0.0.1:$Port/api/health" -WebSession $session -TimeoutSec 10 -MaximumRedirection 0
  } catch {
    Done 'refused' 3 "Refused -PreserveHosts: the service on port $Port did not answer /api/health ($($_.Exception.Message)). Nothing sent." @($ProcessId)
  }
  $gotBuildId = if ($health -and $health.build -and $health.build.known -eq $true -and $health.build.buildId) { ([string]$health.build.buildId).Trim().ToLowerInvariant() } else { '' }
  if (-not ($health.ok -eq $true -and $gotBuildId -match '^[0-9a-f]{64}$' -and $gotBuildId -eq $wantBuildId)) {
    $gotShort = if ($gotBuildId) { $gotBuildId.Substring(0, [Math]::Min(12, $gotBuildId.Length)) } else { 'unknown' }
    $wantShort = $wantBuildId.Substring(0, 12)
    Done 'refused' 3 "Refused -PreserveHosts: running build ($gotShort) does not match target build ($wantShort). Host survival applies only to a same-build restart; resolve live work before updating. Nothing sent." @($ProcessId)
  }
  $verifiedBuildId = $gotBuildId
}
if (-not $Force) {
  if (-not $session) { $session = ProvenSession }
  $ask = @{ Uri = "http://127.0.0.1:$Port/api/managed/status"; TimeoutSec = 10; MaximumRedirection = 0 }
  if ($session) { $ask['WebSession'] = $session }
  try { $status = Invoke-RestMethod @ask }
  catch { Done 'refused' 3 "The service on port $Port did not say whether work is running ($($_.Exception.Message)$(if (-not $session) { "; it did not prove it holds the page key in $DataDir, so the key was not sent" })); nothing sent. Use -Force only after deciding to quit it anyway." @($ProcessId) }
  $busy = @($status.sessions | Where-Object { $_.execution -in @('starting', 'running', 'awaiting-input', 'awaiting-approval', 'interrupt-requested') })
  if ($busy.Count -gt 0 -and $PreserveHosts) {
    if (-not $session) { Done 'refused' 3 "Cannot verify surviving hosted work with -PreserveHosts because the service on port $Port did not prove it holds the page key in $DataDir; nothing sent." @($ProcessId) }
    try { $nh = Invoke-RestMethod -Uri "http://127.0.0.1:$Port/api/native-hosts/status" -WebSession $session -TimeoutSec 10 -MaximumRedirection 0 }
    catch { Done 'refused' 3 "The service on port $Port did not report native-hosts status for -PreserveHosts ($($_.Exception.Message)); nothing sent." @($ProcessId) }
    $canSurvive = ($nh.runtimeHost.standbyReady -eq $true) -and ($nh.runtimeHost.survivesServiceRestart -eq $true)
    $survivingPairs = @{}
    if ($canSurvive -and $nh.runtimeHost.hostedActiveOperations) {
      foreach ($op in @($nh.runtimeHost.hostedActiveOperations)) {
        if ($op.sessionId -and $op.operationId) { $survivingPairs["$($op.sessionId):$($op.operationId)"] = $true }
      }
    }
    $busy = @($busy | Where-Object { -not ($_.activeAction -and $survivingPairs.ContainsKey("$($_.id):$($_.activeAction)")) })
  }
  if ($busy.Count) { Done 'refused' 3 "$($busy.Count) managed session(s) are working; nothing sent. Use -Force only after deciding to retain their custody." @($ProcessId) }
}
if ($DryRun) { Done 'dry-run' 0 "Would ask PID $ProcessId ($Executable) to quit$(if ($PreserveHosts) { " (preserving native hosts for same-build restart, build $($verifiedBuildId.Substring(0, 12)))" }) through $($targets.Count) window(s) titled $Titled." @($ProcessId) }
if ($PreserveHosts) {
  if (-not $session) { $session = ProvenSession }
  if (-not $session) { Done 'refused' 3 "Cannot arm -PreserveHosts because the service on port $Port did not prove it holds the page key in $DataDir; nothing sent." @($ProcessId) }
  try {
    $arm = Invoke-RestMethod -Method Post -Uri "http://127.0.0.1:$Port/api/app/prepare-restart-detach" -WebSession $session -ContentType 'application/json' -Body '{}' -TimeoutSec 10 -MaximumRedirection 0
  } catch {
    Done 'refused' 3 "The service on port $Port refused prepare-restart-detach for -PreserveHosts ($($_.Exception.Message)); nothing sent." @($ProcessId)
  }
  if (-not ($arm.ok -eq $true -and $arm.armed -eq $true)) {
    Done 'refused' 3 "The service on port $Port did not arm restart-detach for -PreserveHosts (armed=$($arm.armed)); nothing sent." @($ProcessId)
  }
}
# Every window of that process with that title is asked, each until it takes the request: a workspace in its own window carries
# the title too, and only the main window quits the app. One deadline for asking, -WaitSeconds from the first request, and the
# time left is worked out again for each window, so no request runs past it. A busy PC can keep a window from answering for
# longer than one request waits, and such a request is never delivered (measured 2026-11-11), so a window that did not take it
# is asked again. A window that no longer belongs to the process is not asked.
$firstAsk = Get-Date
$deadline = $firstAsk.AddSeconds($WaitSeconds)
$asking = [System.Collections.ArrayList]@($targets | ForEach-Object { $_.Key })
$took = 0; $takenAt = $null
while ($asking.Count -gt 0 -and -not [AosAppQuit]::Exited($app, 0)) {
  foreach ($h in @($asking)) {
    $left = [Math]::Min(10000, [Math]::Floor(($deadline - (Get-Date)).TotalMilliseconds))
    if ($left -lt 1) { break }
    if ([AosAppQuit]::Owner($h) -ne $ProcessId) { $asking.Remove($h); continue }
    if ([AosAppQuit]::AskToQuit($h, [uint32]$left)) { $asking.Remove($h); $took++; $takenAt = Get-Date }
  }
  if ($asking.Count -eq 0 -or [AosAppQuit]::Exited($app, 0) -or ($deadline - (Get-Date)).TotalMilliseconds -lt 1) { break }
  Start-Sleep -Milliseconds 500
}
# The exit is read from the process's own handle. A request taken late leaves the app time to quit: the wait runs to the
# deadline, or as long as -WaitSeconds (at most 30 s) after the last window took it, whichever is later.
$exitBy = $deadline
if ($takenAt -and $takenAt.AddSeconds([Math]::Min(30, $WaitSeconds)) -gt $exitBy) { $exitBy = $takenAt.AddSeconds([Math]::Min(30, $WaitSeconds)) }
if ($asking.Count -eq 0) { $rest = [Math]::Floor(($exitBy - (Get-Date)).TotalMilliseconds); if ($rest -ge 1) { $null = [AosAppQuit]::Exited($app, [uint32]$rest) } }
if ([AosAppQuit]::Exited($app, 0)) { Done 'exited' 0 "Lattice Aspect (PID $ProcessId) exited." @($ProcessId) }
if ($took -eq 0 -and $asking.Count -eq 0) { Done 'still-running' 4 "Lattice Aspect (PID $ProcessId) closed its windows titled $Titled before any took the quit request, and is still running $WaitSeconds s after it was first asked. Nothing else was sent." @($ProcessId) }
if ($took -eq 0) { Done 'still-running' 4 "Lattice Aspect (PID $ProcessId) did not take the quit request: its window did not answer within $WaitSeconds s (it may be busy or not responding). Nothing else was sent." @($ProcessId) }
if ($asking.Count -gt 0) { Done 'still-running' 4 "Lattice Aspect (PID $ProcessId) is still running: $($asking.Count) of its $($targets.Count) windows did not take the quit request within $WaitSeconds s (it may be busy or not responding). Nothing else was sent." @($ProcessId) }
$said = [int][Math]::Round(($exitBy - $firstAsk).TotalSeconds)
Done 'still-running' 4 "Lattice Aspect (PID $ProcessId) is still running $said s after it was asked to quit (it may be showing a recovery prompt)." @($ProcessId)
