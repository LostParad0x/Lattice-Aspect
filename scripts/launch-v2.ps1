# Side-by-side launcher for Lattice Aspect (WP-2.5, 2026-12-03).
# Resolves junctions/symlinks/8.3 names via Win32 GetFinalPathNameByHandleW, enforces bidirectional
# overlap checks against v1, sets every v2 isolation variable together, and refuses v1 targets.
# Provider V3, Provider Broker, Runtime Host (with routing), Worktree Pool (cap 1 prepared per bound repo), Rooms Compare, and Agent Registry Read default ON in v2; pass -ProviderV3Off / -ProviderBrokerOff / -RuntimeHostOff / -WorktreePoolOff / -RoomsCompareOff / -AgentRegistryReadOff (or set LATTICE_NATIVE_PROVIDER_V3=off / LATTICE_NATIVE_PROVIDER_BROKER=off / LATTICE_NATIVE_RUNTIME_HOST=off / LATTICE_NATIVE_WORKTREE_POOL=off / LATTICE_NATIVE_ROOMS_COMPARE=off / LATTICE_NATIVE_AGENT_REGISTRY_READ=off, or desktop --no-provider-broker / --no-runtime-host / --no-worktree-pool / --no-rooms-compare / --no-agent-registry-read) to run legacy paths.
# Per-host opt-outs: -ProcessHostOff, -TerminalHostOff, -FsWatchOff, -OrchestrationOff, -ShadowDbOff, -WorktreePoolOff, -RoomsCompareOff, -ProviderBrokerOff, -RuntimeHostOff, -AgentRegistryReadOff.
# The Swarm engine (orchestration v2) defaults ON in v2 (the owner, 2026-12-10); pass -OrchestrationOff (desktop --no-orchestration, or LATTICE_NATIVE_ORCHESTRATION=off) to turn it off for a launch.
# Voice-to-Swarm is its own switch, OFF by default in v1 and v2 and not turned on by the Swarm engine: opt in with -VoiceSwarmOn (desktop --voice-swarm, LATTICE_NATIVE_VOICE_SWARM=on); -VoiceSwarmOff forces it off.
# Runtime Host defaults ON in v2 when processHost is on (Decision R3 approved 2026-12-06); pass -RuntimeHostOff (desktop --no-runtime-host) to disable it for a launch, or LATTICE_NATIVE_RUNTIME_HOST_ROUTE=off (desktop --no-runtime-host-route) for standby without routing.
# Rooms Compare and the Worktree Pool's clean-up default ON in v2; since 2026-12-21 the pool prepares spare copies only with -WorktreePoolOn. Pass -WorktreePoolOff / -RoomsCompareOff (desktop --no-worktree-pool / --no-rooms-compare) to disable them for a launch.
# Agent Registry Read defaults ON in v2 (reversible via -AgentRegistryReadOff, desktop --no-agent-registry-read, or LATTICE_NATIVE_AGENT_REGISTRY_READ=off).
# New release folders start on SQLite. Existing folders follow their markers. opt in explicitly via -AgentsSqliteOn / -RoomsSqliteOn (LATTICE_NATIVE_AGENTS_SQLITE=on / LATTICE_NATIVE_ROOMS_SQLITE=on) or force off via -AgentsSqliteOff / -RoomsSqliteOff (interactive launch only; refused with -Detached).
# Explicit opt-in compatibility aliases (already default ON in v2): -ProviderBrokerOn, -RuntimeHostOn, -WorktreePoolOn, -RoomsCompareOn, -AgentRegistryReadOn.
#
#   powershell -NoProfile -ExecutionPolicy Bypass -File scripts/launch-v2.ps1 [-DryRun] [-AgentsSqliteOn] [-AgentsSqliteOff] [-RoomsSqliteOn] [-RoomsSqliteOff] [-AgentRegistryReadOn] [-AgentRegistryReadOff] [-RuntimeHostOn] [-RuntimeHostOff] [-WorktreePoolOn] [-WorktreePoolOff] [-RoomsCompareOn] [-RoomsCompareOff] [-ProviderBrokerOn] [-ProviderBrokerOff] [-ProviderV3Off] [-ProcessHostOff] [-TerminalHostOff] [-FsWatchOff] [-OrchestrationOff] [-ShadowDbOff]
#   powershell -NoProfile -ExecutionPolicy Bypass -File scripts/launch-v2.ps1 [-Detached] [-Dev] [-AgentRegistryReadOn] [-RuntimeHostOn] [-WorktreePoolOn] [-RoomsCompareOn] [-ProviderV3Off] [-Port 4921] [-DataDir <dir>]
param(
  [string]$Repo = '',
  [string]$DataDir = '',
  [string]$LocalDir = '',
  [string]$BackupsDir = '',
  [int]$Port = 4921,
  [int]$ClientDevPort = 4920,
  [string]$Executable = '',
  [string]$Profile = '',
  [switch]$Dev,
  [switch]$Detached,
  [switch]$ProviderV3Off,
  [switch]$ProcessHostOff,
  [switch]$TerminalHostOff,
  [switch]$FsWatchOff,
  [switch]$OrchestrationOff,
  [switch]$ShadowDbOff,
  [switch]$WorktreePoolOn,
  [switch]$WorktreePoolOff,
  [switch]$RoomsCompareOn,
  [switch]$RoomsCompareOff,
  [switch]$VoiceSwarmOn,
  [switch]$VoiceSwarmOff,
  [switch]$ProviderBrokerOn,
  [switch]$ProviderBrokerOff,
  [switch]$RuntimeHostOn,
  [switch]$RuntimeHostOff,
  [switch]$AgentRegistryReadOn,
  [switch]$AgentRegistryReadOff,
  [switch]$AgentsSqliteOn,
  [switch]$AgentsSqliteOff,
  [switch]$RoomsSqliteOn,
  [switch]$RoomsSqliteOff,
  [switch]$DryRun
)
$ErrorActionPreference = 'Stop'

if (-not ('LatticeRealPath' -as [type])) {
  Add-Type -TypeDefinition @"
using System;
using System.IO;
using System.Runtime.InteropServices;
using System.Text;
using Microsoft.Win32.SafeHandles;

public static class LatticeRealPath {
  [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
  private static extern SafeFileHandle CreateFileW(
    string lpFileName, uint dwDesiredAccess, uint dwShareMode, IntPtr lpSecurityAttributes,
    uint dwCreationDisposition, uint dwFlagsAndAttributes, IntPtr hTemplateFile);

  [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
  private static extern uint GetFinalPathNameByHandleW(
    SafeFileHandle hFile, StringBuilder lpszFilePath, uint cchFilePath, uint dwFlags);

  private const uint FILE_SHARE_ALL = 7;
  private const uint OPEN_EXISTING = 3;
  private const uint FILE_FLAG_BACKUP_SEMANTICS = 0x02000000;

  public static string Resolve(string input) {
    if (string.IsNullOrWhiteSpace(input)) return "";
    string full = Path.GetFullPath(input);
    var tail = new System.Collections.Generic.List<string>();
    string cur = full;
    while (!string.IsNullOrEmpty(cur)) {
      if (Directory.Exists(cur) || File.Exists(cur)) {
        using (var h = CreateFileW(cur, 0, FILE_SHARE_ALL, IntPtr.Zero, OPEN_EXISTING, FILE_FLAG_BACKUP_SEMANTICS, IntPtr.Zero)) {
          if (!h.IsInvalid) {
            var sb = new StringBuilder(1024);
            uint n = GetFinalPathNameByHandleW(h, sb, (uint)sb.Capacity, 0);
            if (n > 0 && n < sb.Capacity) {
              string real = sb.ToString();
              if (real.StartsWith(@"\\?\UNC\", StringComparison.OrdinalIgnoreCase)) real = @"\\" + real.Substring(8);
              else if (real.StartsWith(@"\\?\", StringComparison.OrdinalIgnoreCase)) real = real.Substring(4);
              for (int i = tail.Count - 1; i >= 0; i--) real = Path.Combine(real, tail[i]);
              return TrimSlash(real).ToLowerInvariant();
            }
          }
        }
        break;
      }
      string parent = Path.GetDirectoryName(cur);
      if (string.IsNullOrEmpty(parent) || string.Equals(parent, cur, StringComparison.OrdinalIgnoreCase)) break;
      tail.Add(Path.GetFileName(cur));
      cur = parent;
    }
    return TrimSlash(full).ToLowerInvariant();
  }

  private static string TrimSlash(string p) {
    string root = Path.GetPathRoot(p) ?? "";
    return p.Length > root.Length ? p.TrimEnd('\\', '/') : p;
  }
}
"@
}

function Resolve-Real([string]$P) {
  if (-not $P) { return '' }
  return [LatticeRealPath]::Resolve($P)
}

function Test-PathsOverlap([string]$A, [string]$B) {
  if (-not $A -or -not $B) { return $false }
  $ra = Resolve-Real $A
  $rb = Resolve-Real $B
  if ($ra -eq $rb) { return $true }
  $aPrefix = if ($ra.EndsWith('\')) { $ra } else { "$ra\" }
  $bPrefix = if ($rb.EndsWith('\')) { $rb } else { "$rb\" }
  return $ra.StartsWith($bPrefix) -or $rb.StartsWith($aPrefix)
}

function Refuse([string]$Message) {
  [Console]::Error.WriteLine("Refused: $Message")
  exit 2
}

if (-not ('LatticeWin32Argv' -as [type])) {
  Add-Type -TypeDefinition @"
using System;
using System.Runtime.InteropServices;

public static class LatticeWin32Argv {
  [DllImport("shell32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
  private static extern IntPtr CommandLineToArgvW(string lpCmdLine, out int pNumArgs);

  [DllImport("kernel32.dll", SetLastError = true)]
  private static extern IntPtr LocalFree(IntPtr hMem);

  public static string[] Split(string commandLine) {
    if (string.IsNullOrWhiteSpace(commandLine)) return new string[0];
    int argc = 0;
    IntPtr argv = CommandLineToArgvW(commandLine, out argc);
    if (argv == IntPtr.Zero) throw new InvalidOperationException("CommandLineToArgvW failed.");
    try {
      string[] result = new string[argc];
      for (int i = 0; i < argc; i++) {
        IntPtr ptr = Marshal.ReadIntPtr(argv, i * IntPtr.Size);
        result[i] = Marshal.PtrToStringUni(ptr) ?? "";
      }
      return result;
    } finally {
      LocalFree(argv);
    }
  }
}
"@
}

function Quote-Win32Arg([string]$Arg) {
  if ($null -eq $Arg -or $Arg -eq '') { return '""' }
  if ($Arg -notmatch '[\s"]') { return $Arg }
  $escaped = [System.Text.RegularExpressions.Regex]::Replace($Arg, '(\\*)"', '$1$1\"')
  $escaped = [System.Text.RegularExpressions.Regex]::Replace($escaped, '(\\+)$', '$1$1')
  return '"' + $escaped + '"'
}

function Get-DataArgFromCommandLine([string]$CommandLine) {
  if ([string]::IsNullOrWhiteSpace($CommandLine)) { return '' }
  $argv = [LatticeWin32Argv]::Split($CommandLine)
  for ($i = 1; $i -lt $argv.Length; $i++) {
    $tok = $argv[$i]
    if ($tok -eq '--') { break }
    if ($tok -eq '--data' -and ($i + 1) -lt $argv.Length) {
      return $argv[$i + 1]
    }
    if ($tok.StartsWith('--data=')) {
      return $tok.Substring(7)
    }
  }
  return ''
}

function Assert-ProcessDataDir([int]$ProcessId, [string]$ExpectedDataDir, [string]$CommandLine = '') {
  $cmd = $CommandLine
  if ([string]::IsNullOrWhiteSpace($cmd)) {
    $procInfo = Get-CimInstance Win32_Process -Filter "ProcessId=$ProcessId" -ErrorAction SilentlyContinue
    if (-not $procInfo) {
      throw "Launched process PID $ProcessId could not be inspected in Win32_Process to verify --data."
    }
    $cmd = [string]$procInfo.CommandLine
  }
  $actualData = Get-DataArgFromCommandLine $cmd
  if ([string]::IsNullOrWhiteSpace($actualData)) {
    throw "Launched process PID $ProcessId is missing --data (expected '$ExpectedDataDir'; CommandLine: $cmd)."
  }
  $expectedReal = Resolve-Real $ExpectedDataDir
  $actualReal = Resolve-Real $actualData
  if ($actualReal -ne $expectedReal) {
    throw "Launched process PID $ProcessId received wrong --data directory: expected '$ExpectedDataDir' (real: $expectedReal), got '$actualData' (real: $actualReal). CommandLine: $cmd"
  }
  return $actualData
}

if ($MyInvocation.InvocationName -eq '.') { return }

$scriptRepo = [System.IO.Path]::GetFullPath((Join-Path $PSScriptRoot '..'))
$resolvedRepo = if ($Repo) { [System.IO.Path]::GetFullPath($Repo) } else { $scriptRepo }
$homeDir = if ($env:USERPROFILE) { [System.IO.Path]::GetFullPath($env:USERPROFILE) } else { [Environment]::GetFolderPath('UserProfile') }
$stdLocal = Join-Path $homeDir 'AppData\Local'
$stdRoaming = Join-Path $homeDir 'AppData\Roaming'
$localApp = if ($env:LOCALAPPDATA) { [System.IO.Path]::GetFullPath($env:LOCALAPPDATA) } else { $stdLocal }
$roamingApp = if ($env:APPDATA) { [System.IO.Path]::GetFullPath($env:APPDATA) } else { $stdRoaming }

$v1InstallDirs = @((Join-Path $localApp 'Programs\Agentic OS'), (Join-Path $stdLocal 'Programs\Agentic OS')) | Select-Object -Unique
$v1LocalDirs = @((Join-Path $localApp 'Agentic OS'), (Join-Path $stdLocal 'Agentic OS')) | Select-Object -Unique
$v1ProfileDirs = @((Join-Path $roamingApp 'Agentic OS'), (Join-Path $stdRoaming 'Agentic OS')) | Select-Object -Unique

$trialPaths = @(
  (Join-Path $localApp 'Programs\Lattice Aspect v2'), (Join-Path $stdLocal 'Programs\Lattice Aspect v2'),
  (Join-Path $localApp 'Lattice Aspect v2'), (Join-Path $stdLocal 'Lattice Aspect v2'),
  (Join-Path $roamingApp 'Lattice Aspect v2'), (Join-Path $stdRoaming 'Lattice Aspect v2'),
  (Join-Path $homeDir '.agentic-os\v2')
)
$installAndTrialDirs = @($v1InstallDirs) + $trialPaths
$v2LocalBase = if ($LocalDir) { [System.IO.Path]::GetFullPath($LocalDir) } else { Join-Path $localApp 'Lattice Aspect' }
$v2DataDir = if ($DataDir) { [System.IO.Path]::GetFullPath($DataDir) } else { Join-Path $v2LocalBase 'data' }
$v2BackupsDir = if ($BackupsDir) { [System.IO.Path]::GetFullPath($BackupsDir) } else { Join-Path $v2LocalBase 'backups' }
$v2UserBase = Join-Path $homeDir '.agentic-os\release'
$v2Exe = if ($Executable) { [System.IO.Path]::GetFullPath($Executable) } else { Join-Path $localApp 'Programs\Lattice Aspect\Lattice Aspect.exe' }

# Detect primary git checkout via filesystem .git (no subprocess needed, handles stand-in git worktrees).
$isPrimaryGitCheckout = $false
$mainRoot = ''
$dotGit = Join-Path $resolvedRepo '.git'
if (Test-Path -LiteralPath $dotGit -PathType Container) {
  $isPrimaryGitCheckout = $true
  $mainRoot = $resolvedRepo
} elseif (Test-Path -LiteralPath $dotGit -PathType Leaf) {
  $gitText = (Get-Content -LiteralPath $dotGit -Raw).Trim()
  if ($gitText -match '(?im)^gitdir:\s*(.+)$') {
    $rawGitDir = $Matches[1].Trim()
    $gitDir = if ([System.IO.Path]::IsPathRooted($rawGitDir)) { [System.IO.Path]::GetFullPath($rawGitDir) } else { [System.IO.Path]::GetFullPath((Join-Path $resolvedRepo $rawGitDir)) }
    $commonFile = Join-Path $gitDir 'commondir'
    $commonDir = if (Test-Path -LiteralPath $commonFile -PathType Leaf) {
      $rawCommon = (Get-Content -LiteralPath $commonFile -Raw).Trim()
      if ([System.IO.Path]::IsPathRooted($rawCommon)) { [System.IO.Path]::GetFullPath($rawCommon) } else { [System.IO.Path]::GetFullPath((Join-Path $gitDir $rawCommon)) }
    } else { Split-Path -Parent (Split-Path -Parent $gitDir) }
    $mainRoot = Split-Path -Parent $commonDir
  }
}
$mainDataDir = if ($mainRoot) { Join-Path $mainRoot 'data' } else { '' }
$mainBackupsDir = if ($mainRoot) { Join-Path (Split-Path -Parent $mainRoot) ("$(Split-Path -Leaf $mainRoot)-Backups") } else { '' }

if ($isPrimaryGitCheckout) {
  Refuse "Repo ($resolvedRepo) is a primary git checkout; v2 must run from a linked worktree or isolated copy."
}
if ($mainRoot -and ((Resolve-Real $resolvedRepo) -eq (Resolve-Real $mainRoot))) {
  Refuse "Repo ($resolvedRepo) points to v1's primary checkout ($mainRoot)."
}

$v1Ports = @(4870, 4871, 4872, 4873, 4874, 4875, 4890, 4891, 4892, 4893, 4894, 4895)
if ($v1Ports -contains $Port) {
  Refuse "Port $Port collides with an existing installation's port range (4870-4875 or 4890-4895). Use 4921 or another non-v1 port."
}
if ($v1Ports -contains $ClientDevPort) {
  Refuse "ClientDevPort $ClientDevPort collides with an existing installation's port range (4870-4875 or 4890-4895). Use 4920 or another non-v1 port."
}
if ($Port -eq $ClientDevPort) {
  Refuse "Port ($Port) and ClientDevPort ($ClientDevPort) must differ."
}
foreach ($d in $installAndTrialDirs) {
  $protected = if ($trialPaths -contains $d) { 'the previous Lattice Aspect v2 folder' } else { "v1's install folder" }
  if (-not $Dev -and (Test-PathsOverlap $v2Exe $d)) { Refuse "Executable ($v2Exe) overlaps $protected ($d)." }
  if (Test-PathsOverlap $v2LocalBase $d) { Refuse "LocalDir ($v2LocalBase) overlaps $protected ($d)." }
  if (Test-PathsOverlap $v2DataDir $d) { Refuse "DataDir ($v2DataDir) overlaps $protected ($d)." }
  if (Test-PathsOverlap $v2BackupsDir $d) { Refuse "BackupsDir ($v2BackupsDir) overlaps $protected ($d)." }
}
foreach ($d in $v1LocalDirs) {
  if (Test-PathsOverlap $v2LocalBase $d) { Refuse "LocalDir ($v2LocalBase) overlaps v1's local folder ($d)." }
  if (Test-PathsOverlap $v2DataDir $d) { Refuse "DataDir ($v2DataDir) overlaps v1's local folder ($d)." }
  if (Test-PathsOverlap $v2BackupsDir $d) { Refuse "BackupsDir ($v2BackupsDir) overlaps v1's local folder ($d)." }
}
if ($Profile) {
  $resolvedProfile = [System.IO.Path]::GetFullPath($Profile)
  # A single unique roaming path is a scalar. Start with an array so + cannot join all protected paths into one string.
  foreach ($d in (@($v1ProfileDirs) + $installAndTrialDirs + $v1LocalDirs)) {
    if (Test-PathsOverlap $resolvedProfile $d) {
      $protected = if ($trialPaths -contains $d) { 'the previous Lattice Aspect v2 folder' } else { 'v1 folder' }
      Refuse "Profile ($resolvedProfile) overlaps $protected ($d)."
    }
  }
}
if ($mainDataDir -and (Test-PathsOverlap $v2DataDir $mainDataDir)) {
  Refuse "DataDir ($v2DataDir) overlaps v1's primary checkout data folder ($mainDataDir)."
}
if ($mainBackupsDir -and (Test-PathsOverlap $v2BackupsDir $mainBackupsDir)) {
  Refuse "BackupsDir ($v2BackupsDir) overlaps v1's backups folder ($mainBackupsDir)."
}

$modulesOffSet = New-Object 'System.Collections.Generic.HashSet[string]' ([System.StringComparer]::OrdinalIgnoreCase)
if ($env:AGENTIC_OS_MODULES_OFF) {
  foreach ($part in ($env:AGENTIC_OS_MODULES_OFF -split ',')) {
    $trimmed = $part.Trim().ToLowerInvariant()
    if ($trimmed) { [void]$modulesOffSet.Add($trimmed) }
  }
}
$modulesOff = (($modulesOffSet | Sort-Object) -join ',')

$envMap = [ordered]@{
  LATTICE_INSTALL_CHANNEL    = 'v2'
  AGENTIC_OS_REPO            = $resolvedRepo
  AGENTIC_OS_PORT            = "$Port"
  AGENTIC_OS_CLIENT_DEV_PORT = "$ClientDevPort"
  AGENTIC_OS_DATA            = $v2DataDir
  AGENTIC_OS_DATA_DIR        = $v2DataDir
  AGENTIC_OS_LOCAL_DIR       = $v2LocalBase
  AGENTIC_OS_BACKUPS         = $v2BackupsDir
  AOS_UPDATE_MARKER          = (Join-Path $v2UserBase 'updating.json')
  AOS_ISSUES_INBOX           = (Join-Path $v2UserBase 'issues-inbox')
  AOS_GATEWAY_DIR            = (Join-Path $v2UserBase 'mcp')
  AOS_GATEWAY_STATUS         = (Join-Path $v2UserBase 'gateway-status.json')
  AOS_GATEWAY_BACKEND        = (Join-Path $v2UserBase 'gateway-backend.json')
  AGENTIC_OS_MODULES_OFF     = $modulesOff
  AGENTIC_OS_JOIN_LINKS      = 'off'
}

$masterEnvVal = [Environment]::GetEnvironmentVariable('LATTICE_NATIVE_HOSTS')
$masterEnvRaw = if ($masterEnvVal) { $masterEnvVal.Trim().ToLowerInvariant() } else { '' }
$masterHostsOff = $masterEnvRaw -in @('0', 'false', 'off', 'no')
if ($masterHostsOff) {
  $envMap['LATTICE_NATIVE_HOSTS'] = 'off'
}

$hostOptOuts = @(
  @{ Switch = [bool]$ProviderV3Off;    Env = 'LATTICE_NATIVE_PROVIDER_V3';    Cli = '--no-provider-v3';   MasterControlled = $false }
  @{ Switch = [bool]$ProcessHostOff;   Env = 'LATTICE_NATIVE_PROCESS_HOST';   Cli = '--no-process-host';  MasterControlled = $true }
  @{ Switch = [bool]$TerminalHostOff;  Env = 'LATTICE_NATIVE_TERMINAL_HOST';  Cli = '--no-terminal-host'; MasterControlled = $true }
  @{ Switch = [bool]$FsWatchOff;       Env = 'LATTICE_NATIVE_WATCHER';        Cli = '--no-fs-watch';      MasterControlled = $true }
  @{ Switch = [bool]$OrchestrationOff; Env = 'LATTICE_NATIVE_ORCHESTRATION';  Cli = '--no-orchestration'; MasterControlled = $false }
  @{ Switch = [bool]$ShadowDbOff;      Env = 'LATTICE_NATIVE_SHADOW_DB';      Cli = '--no-shadow-db';     MasterControlled = $false }
)
$optOutCliFlags = New-Object System.Collections.Generic.List[string]
foreach ($opt in $hostOptOuts) {
  $envVal = [Environment]::GetEnvironmentVariable($opt.Env)
  $envRaw = if ($envVal) { $envVal.Trim().ToLowerInvariant() } else { '' }
  $explicitOn = $envRaw -in @('1', 'true', 'on', 'yes')
  $explicitOff = $envRaw -in @('0', 'false', 'off', 'no')
  if ($opt.Switch -or $explicitOff -or ($masterHostsOff -and $opt.MasterControlled -and -not $explicitOn)) {
    $envMap[$opt.Env] = 'off'
    $optOutCliFlags.Add($opt.Cli)
  } elseif ($masterHostsOff -and $opt.MasterControlled -and $explicitOn) {
    $envMap[$opt.Env] = 'on'
  }
}

if ($ProviderBrokerOn -and $ProviderBrokerOff) {
  Refuse "-ProviderBrokerOn cannot be combined with -ProviderBrokerOff."
}
$pbEnvVal = [Environment]::GetEnvironmentVariable('LATTICE_NATIVE_PROVIDER_BROKER')
$pbEnvRaw = if ($pbEnvVal) { $pbEnvVal.Trim().ToLowerInvariant() } else { '' }
$pbExplicitOn = $pbEnvRaw -in @('1', 'true', 'on', 'yes')
$pbExplicitOff = $pbEnvRaw -in @('0', 'false', 'off', 'no')
if ($ProviderBrokerOff -or (-not $ProviderBrokerOn -and ($pbExplicitOff -or ($masterHostsOff -and -not $pbExplicitOn)))) {
  $envMap['LATTICE_NATIVE_PROVIDER_BROKER'] = 'off'
  $optOutCliFlags.Add('--no-provider-broker')
} elseif ($ProviderBrokerOn -or $pbExplicitOn) {
  $envMap['LATTICE_NATIVE_PROVIDER_BROKER'] = 'on'
  $optOutCliFlags.Add('--provider-broker')
}

if ($RuntimeHostOn -and $RuntimeHostOff) {
  Refuse "-RuntimeHostOn cannot be combined with -RuntimeHostOff."
}
if ($RuntimeHostOff) {
  $envMap['LATTICE_NATIVE_RUNTIME_HOST'] = 'off'
  $envMap['LATTICE_NATIVE_RUNTIME_HOST_ROUTE'] = 'off'
  $optOutCliFlags.Add('--no-runtime-host')
} elseif ($RuntimeHostOn) {
  $envMap['LATTICE_NATIVE_RUNTIME_HOST'] = 'on'
  $envMap['LATTICE_NATIVE_RUNTIME_HOST_ROUTE'] = 'on'
  $optOutCliFlags.Add('--runtime-host')
} else {
  $rhEnvVal = [Environment]::GetEnvironmentVariable('LATTICE_NATIVE_RUNTIME_HOST')
  $rhEnvRaw = if ($rhEnvVal) { $rhEnvVal.Trim().ToLowerInvariant() } else { '' }
  $rhRouteEnvVal = [Environment]::GetEnvironmentVariable('LATTICE_NATIVE_RUNTIME_HOST_ROUTE')
  $rhRouteEnvRaw = if ($rhRouteEnvVal) { $rhRouteEnvVal.Trim().ToLowerInvariant() } else { '' }
  if ($rhEnvRaw -in @('0', 'false', 'off', 'no')) {
    $envMap['LATTICE_NATIVE_RUNTIME_HOST'] = 'off'
    $optOutCliFlags.Add('--no-runtime-host-only')
  } elseif ($rhEnvRaw -in @('1', 'true', 'on', 'yes')) {
    $envMap['LATTICE_NATIVE_RUNTIME_HOST'] = 'on'
    $optOutCliFlags.Add('--runtime-host-only')
  } elseif ($masterHostsOff) {
    $envMap['LATTICE_NATIVE_RUNTIME_HOST'] = 'off'
    if ($rhRouteEnvRaw -notin @('1', 'true', 'on', 'yes')) {
      $envMap['LATTICE_NATIVE_RUNTIME_HOST_ROUTE'] = 'off'
      $optOutCliFlags.Add('--no-runtime-host')
    } else {
      $optOutCliFlags.Add('--no-runtime-host-only')
    }
  }
  if ($rhRouteEnvRaw -in @('0', 'false', 'off', 'no')) {
    $envMap['LATTICE_NATIVE_RUNTIME_HOST_ROUTE'] = 'off'
    $optOutCliFlags.Add('--no-runtime-host-route')
  } elseif ($rhRouteEnvRaw -in @('1', 'true', 'on', 'yes')) {
    $envMap['LATTICE_NATIVE_RUNTIME_HOST_ROUTE'] = 'on'
    $optOutCliFlags.Add('--runtime-host-route')
  }
}

if ($WorktreePoolOn -and $WorktreePoolOff) {
  Refuse "-WorktreePoolOn cannot be combined with -WorktreePoolOff."
}
if ($WorktreePoolOff) {
  $envMap['LATTICE_NATIVE_WORKTREE_POOL'] = 'off'
  $envMap['LATTICE_NATIVE_WORKTREE_POOL_USE'] = 'off'
  $optOutCliFlags.Add('--no-worktree-pool')
} elseif ($WorktreePoolOn) {
  $envMap['LATTICE_NATIVE_WORKTREE_POOL'] = 'on'
  $envMap['LATTICE_NATIVE_WORKTREE_POOL_USE'] = 'on'
  $optOutCliFlags.Add('--worktree-pool')
} else {
  $wpEnvVal = [Environment]::GetEnvironmentVariable('LATTICE_NATIVE_WORKTREE_POOL')
  $wpEnvRaw = if ($wpEnvVal) { $wpEnvVal.Trim().ToLowerInvariant() } else { '' }
  if ($wpEnvRaw -in @('0', 'false', 'off', 'no')) {
    $envMap['LATTICE_NATIVE_WORKTREE_POOL'] = 'off'
    $optOutCliFlags.Add('--no-worktree-pool-only')
  } elseif ($wpEnvRaw -in @('1', 'true', 'on', 'yes')) {
    $envMap['LATTICE_NATIVE_WORKTREE_POOL'] = 'on'
    $optOutCliFlags.Add('--worktree-pool-only')
  }
  $wpUseEnvVal = [Environment]::GetEnvironmentVariable('LATTICE_NATIVE_WORKTREE_POOL_USE')
  $wpUseEnvRaw = if ($wpUseEnvVal) { $wpUseEnvVal.Trim().ToLowerInvariant() } else { '' }
  if ($wpUseEnvRaw -in @('0', 'false', 'off', 'no')) {
    $envMap['LATTICE_NATIVE_WORKTREE_POOL_USE'] = 'off'
    $optOutCliFlags.Add('--no-worktree-pool-use')
  } elseif ($wpUseEnvRaw -in @('1', 'true', 'on', 'yes')) {
    $envMap['LATTICE_NATIVE_WORKTREE_POOL_USE'] = 'on'
    $optOutCliFlags.Add('--worktree-pool-use')
  }
}

if ($RoomsCompareOn -and $RoomsCompareOff) {
  Refuse "-RoomsCompareOn cannot be combined with -RoomsCompareOff."
}
if ($RoomsCompareOff) {
  $envMap['LATTICE_NATIVE_ROOMS_COMPARE'] = 'off'
  $optOutCliFlags.Add('--no-rooms-compare')
} elseif ($RoomsCompareOn) {
  $envMap['LATTICE_NATIVE_ROOMS_COMPARE'] = 'on'
  $optOutCliFlags.Add('--rooms-compare')
} else {
  $rcEnvVal = [Environment]::GetEnvironmentVariable('LATTICE_NATIVE_ROOMS_COMPARE')
  $rcEnvRaw = if ($rcEnvVal) { $rcEnvVal.Trim().ToLowerInvariant() } else { '' }
  if ($rcEnvRaw -in @('0', 'false', 'off', 'no')) {
    $envMap['LATTICE_NATIVE_ROOMS_COMPARE'] = 'off'
    $optOutCliFlags.Add('--no-rooms-compare')
  } elseif ($rcEnvRaw -in @('1', 'true', 'on', 'yes')) {
    $envMap['LATTICE_NATIVE_ROOMS_COMPARE'] = 'on'
    $optOutCliFlags.Add('--rooms-compare')
  }
}

if ($VoiceSwarmOn -and $VoiceSwarmOff) {
  Refuse "-VoiceSwarmOn cannot be combined with -VoiceSwarmOff."
}
if ($VoiceSwarmOff) {
  $envMap['LATTICE_NATIVE_VOICE_SWARM'] = 'off'
  $optOutCliFlags.Add('--no-voice-swarm')
} elseif ($VoiceSwarmOn) {
  $envMap['LATTICE_NATIVE_VOICE_SWARM'] = 'on'
  $optOutCliFlags.Add('--voice-swarm')
} else {
  $vsEnvVal = [Environment]::GetEnvironmentVariable('LATTICE_NATIVE_VOICE_SWARM')
  $vsEnvRaw = if ($vsEnvVal) { $vsEnvVal.Trim().ToLowerInvariant() } else { '' }
  if ($vsEnvRaw -in @('0', 'false', 'off', 'no')) {
    $envMap['LATTICE_NATIVE_VOICE_SWARM'] = 'off'
    $optOutCliFlags.Add('--no-voice-swarm')
  } elseif ($vsEnvRaw -in @('1', 'true', 'on', 'yes')) {
    $envMap['LATTICE_NATIVE_VOICE_SWARM'] = 'on'
    $optOutCliFlags.Add('--voice-swarm')
  }
}

if ($AgentRegistryReadOn -and $AgentRegistryReadOff) {
  Refuse "-AgentRegistryReadOn cannot be combined with -AgentRegistryReadOff."
}
if ($AgentRegistryReadOff) {
  $envMap['LATTICE_NATIVE_AGENT_REGISTRY_READ'] = 'off'
  $optOutCliFlags.Add('--no-agent-registry-read')
} elseif ($AgentRegistryReadOn) {
  $envMap['LATTICE_NATIVE_AGENT_REGISTRY_READ'] = 'on'
  $optOutCliFlags.Add('--agent-registry-read')
} else {
  $arEnvVal = [Environment]::GetEnvironmentVariable('LATTICE_NATIVE_AGENT_REGISTRY_READ')
  $arEnvRaw = if ($arEnvVal) { $arEnvVal.Trim().ToLowerInvariant() } else { '' }
  if ($arEnvRaw -in @('0', 'false', 'off', 'no')) {
    $envMap['LATTICE_NATIVE_AGENT_REGISTRY_READ'] = 'off'
    $optOutCliFlags.Add('--no-agent-registry-read')
  } elseif ($arEnvRaw -in @('1', 'true', 'on', 'yes')) {
    $envMap['LATTICE_NATIVE_AGENT_REGISTRY_READ'] = 'on'
    $optOutCliFlags.Add('--agent-registry-read')
  }
}

if ($AgentsSqliteOn -and $AgentsSqliteOff) {
  Refuse "-AgentsSqliteOn cannot be combined with -AgentsSqliteOff."
}
if ($AgentsSqliteOff) {
  $envMap['LATTICE_NATIVE_AGENTS_SQLITE'] = 'off'
} elseif ($AgentsSqliteOn) {
  $envMap['LATTICE_NATIVE_AGENTS_SQLITE'] = 'on'
} else {
  $asEnvVal = [Environment]::GetEnvironmentVariable('LATTICE_NATIVE_AGENTS_SQLITE')
  $asEnvRaw = if ($asEnvVal) { $asEnvVal.Trim().ToLowerInvariant() } else { '' }
  if ($asEnvRaw -in @('0', 'false', 'off', 'no')) {
    $envMap['LATTICE_NATIVE_AGENTS_SQLITE'] = 'off'
  } elseif ($asEnvRaw -in @('1', 'true', 'on', 'yes')) {
    $envMap['LATTICE_NATIVE_AGENTS_SQLITE'] = 'on'
  }
}

if ($RoomsSqliteOn -and $RoomsSqliteOff) {
  Refuse "-RoomsSqliteOn cannot be combined with -RoomsSqliteOff."
}
if ($RoomsSqliteOff) {
  $envMap['LATTICE_NATIVE_ROOMS_SQLITE'] = 'off'
} elseif ($RoomsSqliteOn) {
  $envMap['LATTICE_NATIVE_ROOMS_SQLITE'] = 'on'
} else {
  $rsEnvVal = [Environment]::GetEnvironmentVariable('LATTICE_NATIVE_ROOMS_SQLITE')
  $rsEnvRaw = if ($rsEnvVal) { $rsEnvVal.Trim().ToLowerInvariant() } else { '' }
  if ($rsEnvRaw -in @('0', 'false', 'off', 'no')) {
    $envMap['LATTICE_NATIVE_ROOMS_SQLITE'] = 'off'
  } elseif ($rsEnvRaw -in @('1', 'true', 'on', 'yes')) {
    $envMap['LATTICE_NATIVE_ROOMS_SQLITE'] = 'on'
  }
}

$launchArgs = New-Object System.Collections.Generic.List[string]
if ($Dev) {
  $launchArgs.Add((Join-Path $resolvedRepo 'app-dist\desktop\main.js'))
  $launchArgs.Add('--dev')
}
$launchArgs.Add('--channel')
$launchArgs.Add('v2')
$launchArgs.Add('--repo')
$launchArgs.Add($resolvedRepo)
$launchArgs.Add('--data')
$launchArgs.Add($v2DataDir)
$launchArgs.Add('--port')
$launchArgs.Add("$Port")
foreach ($cliFlag in $optOutCliFlags) {
  $launchArgs.Add($cliFlag)
}
if ($Profile) {
  $launchArgs.Add('--profile')
  $launchArgs.Add([System.IO.Path]::GetFullPath($Profile))
}

$targetExe = if ($Dev) { Join-Path $resolvedRepo 'node_modules\.bin\electron.cmd' } else { $v2Exe }
$quotedArgLine = (@($launchArgs) | ForEach-Object { Quote-Win32Arg $_ }) -join ' '

if ($Detached -and $Dev) {
  Refuse "-Detached cannot be combined with -Dev."
}

if ($Detached -and ($AgentsSqliteOn -or $AgentsSqliteOff -or $RoomsSqliteOn -or $RoomsSqliteOff -or $envMap.Contains('LATTICE_NATIVE_AGENTS_SQLITE') -or $envMap.Contains('LATTICE_NATIVE_ROOMS_SQLITE'))) {
  Refuse "-Detached cannot be combined with -AgentsSqliteOn, -AgentsSqliteOff, -RoomsSqliteOn, -RoomsSqliteOff, or SQLite authority environment overrides: Explorer detached launches do not forward environment overrides, and guarded authority switches require an interactive launch (without -Detached)."
}

if ($DryRun) {
  $summary = [ordered]@{
    ok          = $true
    dryRun      = $true
    channel     = 'v2'
    mode        = $(if ($Dev) { 'dev' } else { 'installed' })
    detached    = [bool]$Detached
    executable  = $targetExe
    args        = @($launchArgs)
    commandLine = $quotedArgLine
    env         = $envMap
  }
  Write-Output ($summary | ConvertTo-Json -Depth 4 -Compress)
  exit 0
}

if (-not (Test-Path -LiteralPath $targetExe)) {
  Refuse "Target executable not found: $targetExe. Build or install v2 first."
}

$targetExeReal = Resolve-Real $targetExe
$existingPids = New-Object 'System.Collections.Generic.HashSet[int]'
foreach ($p in @(Get-CimInstance Win32_Process -ErrorAction SilentlyContinue)) {
  if ($p.ExecutablePath -and ((Resolve-Real $p.ExecutablePath) -eq $targetExeReal)) {
    [void]$existingPids.Add([int]$p.ProcessId)
  }
}

$launchedPid = 0
$launchedCmd = ''

if ($Detached) {
  $tmpLnk = Join-Path ([System.IO.Path]::GetTempPath()) ("lattice-v2-launch-$PID-$([guid]::NewGuid().ToString('N')).lnk")
  try {
    $wsh = New-Object -ComObject WScript.Shell
    $shortcut = $wsh.CreateShortcut($tmpLnk)
    $shortcut.TargetPath = $targetExe
    $shortcut.Arguments = $quotedArgLine
    $shortcut.WorkingDirectory = $resolvedRepo
    $shortcut.Save()

    # Launch detached through Explorer (same pattern as scripts/open-app.ps1) so the app survives runner exit.
    Start-Process explorer.exe -ArgumentList (Quote-Win32Arg $tmpLnk)

    $deadline = (Get-Date).AddSeconds(15)
    while ((Get-Date) -lt $deadline) {
      $candidates = @(Get-CimInstance Win32_Process -ErrorAction SilentlyContinue | Where-Object {
        $_.ExecutablePath -and
        ((Resolve-Real $_.ExecutablePath) -eq $targetExeReal) -and
        (-not $existingPids.Contains([int]$_.ProcessId)) -and
        ([string]$_.CommandLine -notmatch '--type=')
      } | Sort-Object CreationDate)
      if ($candidates.Count -gt 0) {
        $launchedPid = [int]$candidates[0].ProcessId
        $launchedCmd = [string]$candidates[0].CommandLine
        break
      }
      Start-Sleep -Milliseconds 250
    }
    if ($launchedPid -eq 0) {
      Refuse "Explorer was asked to open $targetExe, but no new main process appeared within 15 s to verify --data."
    }
    Start-Sleep -Milliseconds 500
  } finally {
    if (Test-Path -LiteralPath $tmpLnk) {
      Remove-Item -LiteralPath $tmpLnk -Force -ErrorAction SilentlyContinue
    }
  }
} else {
  foreach ($key in $envMap.Keys) {
    [Environment]::SetEnvironmentVariable($key, $envMap[$key], 'Process')
  }
  $proc = Start-Process -FilePath $targetExe -ArgumentList $quotedArgLine -WorkingDirectory $resolvedRepo -PassThru
  $launchedPid = [int]$proc.Id

  $deadline = (Get-Date).AddSeconds(5)
  while ((Get-Date) -lt $deadline) {
    $info = Get-CimInstance Win32_Process -Filter "ProcessId=$launchedPid" -ErrorAction SilentlyContinue
    if ($info -and -not [string]::IsNullOrWhiteSpace([string]$info.CommandLine)) {
      $launchedCmd = [string]$info.CommandLine
      break
    }
    Start-Sleep -Milliseconds 100
  }
}

try {
  $verifiedData = Assert-ProcessDataDir -ProcessId $launchedPid -ExpectedDataDir $v2DataDir -CommandLine $launchedCmd
} catch {
  if ($launchedPid -gt 0 -and (Get-Process -Id $launchedPid -ErrorAction SilentlyContinue)) {
    Stop-Process -Id $launchedPid -Force -ErrorAction SilentlyContinue
  }
  Refuse $_.Exception.Message
}

$launchSummary = [ordered]@{
  ok          = $true
  channel     = 'v2'
  detached    = [bool]$Detached
  pid         = $launchedPid
  dataDir     = $verifiedData
  commandLine = $launchedCmd
}
Write-Output ($launchSummary | ConvertTo-Json -Depth 4 -Compress)
