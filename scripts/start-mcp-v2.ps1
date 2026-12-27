# Manual opt-in MCP gateway launcher for Lattice Aspect (WP-2.5, 2026-12-03).
# NEVER installed as a Windows scheduled task. Resolves junctions/symlinks via Win32
# GetFinalPathNameByHandleW and enforces bidirectional overlap checks against v1.
#
#   powershell -NoProfile -ExecutionPolicy Bypass -File scripts/start-mcp-v2.ps1 -DryRun
#   powershell -NoProfile -ExecutionPolicy Bypass -File scripts/start-mcp-v2.ps1 [-Port 4925] [-BackendPort 4921]
param(
  [string]$Repo = '',
  [int]$Port = 4925,
  [int]$BackendPort = 4921,
  [string]$DataDir = '',
  [string]$GatewayDir = '',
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

$scriptRepo = [System.IO.Path]::GetFullPath((Join-Path $PSScriptRoot '..'))
$resolvedRepo = if ($Repo) { [System.IO.Path]::GetFullPath($Repo) } else { $scriptRepo }
$homeDir = if ($env:USERPROFILE) { [System.IO.Path]::GetFullPath($env:USERPROFILE) } else { [Environment]::GetFolderPath('UserProfile') }
$stdLocal = Join-Path $homeDir 'AppData\Local'
$localApp = if ($env:LOCALAPPDATA) { [System.IO.Path]::GetFullPath($env:LOCALAPPDATA) } else { $stdLocal }

$v1UserRoot = Join-Path $homeDir '.agentic-os'
$v1GatewayDir = Join-Path $v1UserRoot 'mcp'
$v1UserProtected = @(
  $v1GatewayDir,
  (Join-Path $v1UserRoot 'v2'),
  (Join-Path $v1UserRoot 'updating.json'),
  (Join-Path $v1UserRoot 'gateway-status.json'),
  (Join-Path $v1UserRoot 'gateway-backend.json'),
  (Join-Path $v1UserRoot 'issues-inbox')
) | Select-Object -Unique
$v1LocalDirs = @(
  (Join-Path $localApp 'Programs\Lattice Aspect v2'), (Join-Path $stdLocal 'Programs\Lattice Aspect v2'),
  (Join-Path $localApp 'Lattice Aspect v2'), (Join-Path $stdLocal 'Lattice Aspect v2'),
  (Join-Path $env:APPDATA 'Lattice Aspect v2'), (Join-Path $homeDir 'AppData\Roaming\Lattice Aspect v2'),
  (Join-Path $localApp 'Programs\Agentic OS'), (Join-Path $stdLocal 'Programs\Agentic OS'),
  (Join-Path $env:APPDATA 'Agentic OS'), (Join-Path $homeDir 'AppData\Roaming\Agentic OS'),
  (Join-Path $localApp 'Agentic OS'),
  (Join-Path $stdLocal 'Agentic OS'),
  (Join-Path $localApp 'Agentic OS MCP'),
  (Join-Path $stdLocal 'Agentic OS MCP')
) | Select-Object -Unique
$v2UserBase = Join-Path $homeDir '.agentic-os\release'
$v2GatewayDir = if ($GatewayDir) { [System.IO.Path]::GetFullPath($GatewayDir) } else { Join-Path $v2UserBase 'mcp' }
$v2DataDir = if ($DataDir) { [System.IO.Path]::GetFullPath($DataDir) } else { Join-Path $localApp 'Lattice Aspect\data' }

$mainRoot = ''
$dotGit = Join-Path $resolvedRepo '.git'
if (Test-Path -LiteralPath $dotGit -PathType Container) {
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

$v1Ports = @(4870, 4871, 4872, 4873, 4874, 4875, 4890, 4891, 4892, 4893, 4894, 4895)
if ($v1Ports -contains $Port) {
  Refuse "Gateway port $Port collides with an existing installation's port range (4870-4875 or 4890-4895). Use 4925 or another non-v1 port."
}
if ($v1Ports -contains $BackendPort) {
  Refuse "Backend port $BackendPort collides with an existing installation's port range (4870-4875 or 4890-4895). Use 4921 or another non-v1 port."
}
if ($Port -eq $BackendPort) {
  Refuse "Gateway port ($Port) and backend port ($BackendPort) must differ."
}
foreach ($reserved in $v1UserProtected) {
  if (Test-PathsOverlap $v2GatewayDir $reserved) { Refuse "GatewayDir ($v2GatewayDir) overlaps reserved user state ($reserved)." }
  if (Test-PathsOverlap $v2DataDir $reserved) { Refuse "DataDir ($v2DataDir) overlaps reserved user state ($reserved)." }
}
foreach ($d in $v1LocalDirs) {
  if (Test-PathsOverlap $v2DataDir $d) { Refuse "DataDir ($v2DataDir) overlaps v1's local folder ($d)." }
  if (Test-PathsOverlap $v2GatewayDir $d) { Refuse "GatewayDir ($v2GatewayDir) overlaps v1's local folder ($d)." }
}
if ($mainDataDir -and (Test-PathsOverlap $v2DataDir $mainDataDir)) {
  Refuse "DataDir ($v2DataDir) overlaps v1's primary checkout data folder ($mainDataDir)."
}

foreach ($envName in @('AOS_MCP_EVENTS_DIR', 'AOS_MCP_EVENTS_KEY_FILE', 'AOS_MCP_REMOTE_FILE', 'AOS_MCP_CLIENTS_FILE', 'AOS_MCP_DELIVERY_KEY_FILE', 'AOS_UPDATE_MARKER', 'AOS_GATEWAY_STATUS', 'AOS_GATEWAY_BACKEND')) {
  $val = [Environment]::GetEnvironmentVariable($envName, 'Process')
  if ([string]::IsNullOrWhiteSpace($val)) { continue }
  $resolvedVal = [System.IO.Path]::GetFullPath($val.Trim())
  foreach ($u in $v1UserProtected) {
    if (Test-PathsOverlap $resolvedVal $u) { Refuse "$envName ($resolvedVal) overlaps v1's user-dir state ($u)." }
  }
  foreach ($d in $v1LocalDirs) {
    if (Test-PathsOverlap $resolvedVal $d) { Refuse "$envName ($resolvedVal) overlaps v1's local folder ($d)." }
  }
  if ($mainDataDir -and (Test-PathsOverlap $resolvedVal $mainDataDir)) {
    Refuse "$envName ($resolvedVal) overlaps v1's primary checkout data folder ($mainDataDir)."
  }
}

$entry = Join-Path $resolvedRepo 'server\mcp-gateway\index.ts'
$envMap = [ordered]@{
  LATTICE_INSTALL_CHANNEL   = 'v2'
  AOS_MCP_PORT              = "$Port"
  AOS_MCP_BACKEND           = "http://127.0.0.1:$BackendPort"
  AOS_GATEWAY_DIR           = $v2GatewayDir
  AOS_MCP_CLIENTS_FILE      = (Join-Path $v2GatewayDir 'clients.json')
  AOS_MCP_DELIVERY_KEY_FILE = (Join-Path $v2DataDir 'mcp\delivery.key')
  AOS_UPDATE_MARKER         = (Join-Path $v2UserBase 'updating.json')
  AOS_GATEWAY_STATUS        = (Join-Path $v2UserBase 'gateway-status.json')
  AOS_GATEWAY_BACKEND       = (Join-Path $v2UserBase 'gateway-backend.json')
}

if ($DryRun) {
  $summary = [ordered]@{
    ok        = $true
    dryRun    = $true
    channel   = 'v2'
    scheduled = $false
    entry     = $entry
    env       = $envMap
  }
  Write-Output ($summary | ConvertTo-Json -Depth 4 -Compress)
  exit 0
}

if (-not (Test-Path -LiteralPath $entry)) {
  Refuse "Gateway entry not found: $entry"
}

foreach ($key in $envMap.Keys) {
  [Environment]::SetEnvironmentVariable($key, $envMap[$key], 'Process')
}

Push-Location $resolvedRepo
try {
  & npx.cmd tsx $entry
  exit $LASTEXITCODE
} finally {
  Pop-Location
}
