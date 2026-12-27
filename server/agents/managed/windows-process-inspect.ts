import path from 'node:path';
import { execFile } from 'node:child_process';
import type { OwnedProcessIdentity } from '../../../shared/unified.js';

export interface ProcessObservation { state: 'same' | 'gone' | 'reused' | 'inaccessible'; identity?: OwnedProcessIdentity; detail?: string }
/** One held Win32 handle is used for observation, creation-time/image comparison and optional termination.
 * No command line, environment, credentials, taskkill, process-name kill or bare-PID signal is used. */
const script = String.raw`
$ErrorActionPreference = 'Stop'
Add-Type -TypeDefinition @'
using System;
using System.Text;
using System.Runtime.InteropServices;
public static class AOSProcessHandle {
 [DllImport("kernel32.dll", SetLastError=true)] public static extern IntPtr OpenProcess(uint rights, bool inherit, uint id);
 [DllImport("kernel32.dll", SetLastError=true)] public static extern bool GetProcessTimes(IntPtr h, out long created, out long exited, out long kernel, out long user);
 [DllImport("kernel32.dll", CharSet=CharSet.Unicode, SetLastError=true)] public static extern bool QueryFullProcessImageName(IntPtr h, uint flags, StringBuilder name, ref uint size);
 [DllImport("kernel32.dll", SetLastError=true)] public static extern bool TerminateProcess(IntPtr h, uint code);
 [DllImport("kernel32.dll")] public static extern uint WaitForSingleObject(IntPtr h, uint ms);
 [DllImport("kernel32.dll", SetLastError=true)] public static extern bool CloseHandle(IntPtr h);
}
'@
$ending = $env:AOS_PROCESS_END -eq '1'
$rights = [uint32](0x100000 -bor 0x1000)
if ($ending) { $rights = $rights -bor 1 }
$held = [AOSProcessHandle]::OpenProcess($rights, $false, [uint32]$env:AOS_PROCESS_ID)
if ($held -eq [IntPtr]::Zero) {
 $state = 'inaccessible'
 if ([Runtime.InteropServices.Marshal]::GetLastWin32Error() -eq 87) { $state = 'gone' }
 @{state=$state} | ConvertTo-Json -Compress
 exit
}
try {
 [long]$created=0; [long]$exited=0; [long]$kernel=0; [long]$user=0
 [uint32]$size=32768; $name=New-Object Text.StringBuilder 32768
 if (-not [AOSProcessHandle]::GetProcessTimes($held,[ref]$created,[ref]$exited,[ref]$kernel,[ref]$user)) { @{state='inaccessible'} | ConvertTo-Json -Compress; exit }
 # the broker's order (runtime-job.ts Inspect): an ended process something still holds has no readable image, so the creation
 # time and the end come first, and the image is read only for a live process
 $seen = { param($state) $o=@{state=$state}; [uint32]$n=32768; $b=New-Object Text.StringBuilder 32768; if ([AOSProcessHandle]::QueryFullProcessImageName($held,0,$b,[ref]$n)) { $o.identity=@{pid=[int]$env:AOS_PROCESS_ID;createdAt=$created.ToString();executable=$b.ToString()} }; $o | ConvertTo-Json -Compress }
 if ($env:AOS_PROCESS_CREATED -and $created.ToString() -cne $env:AOS_PROCESS_CREATED) { & $seen 'reused'; exit }
 if ([AOSProcessHandle]::WaitForSingleObject($held,0) -eq 0) { & $seen 'gone'; exit }
 if (-not [AOSProcessHandle]::QueryFullProcessImageName($held,0,$name,[ref]$size)) { @{state='inaccessible'} | ConvertTo-Json -Compress; exit }
 $identity=@{pid=[int]$env:AOS_PROCESS_ID;createdAt=$created.ToString();executable=$name.ToString()}
 if ($env:AOS_PROCESS_CREATED -and $identity.executable -ine $env:AOS_PROCESS_EXE) { @{state='reused';identity=$identity} | ConvertTo-Json -Compress; exit }
 if ($ending) {
  if (-not $env:AOS_PROCESS_CREATED -or -not $env:AOS_PROCESS_EXE) { throw 'Exact identity required' }
  if (-not [AOSProcessHandle]::TerminateProcess($held,1)) { $state='inaccessible'; if ([AOSProcessHandle]::WaitForSingleObject($held,0) -eq 0) { $state='gone' }; @{state=$state;identity=$identity} | ConvertTo-Json -Compress; exit }
  if ([AOSProcessHandle]::WaitForSingleObject($held,3000) -eq 0) { @{state='gone';identity=$identity} | ConvertTo-Json -Compress; exit }
 }
 @{state='same';identity=$identity} | ConvertTo-Json -Compress
} finally { [void][AOSProcessHandle]::CloseHandle($held) }
`;

/** The one-shot script by itself (exported for its test: identity-after-exit.test.ts and strip-types child hosts). */
export function inspectOnce(pid: number, expected: OwnedProcessIdentity | undefined, end: boolean): Promise<ProcessObservation> {
  const env: NodeJS.ProcessEnv = {};
  for (const key of ['SystemRoot', 'SYSTEMROOT', 'WINDIR', 'TEMP', 'TMP', 'USERPROFILE', 'LOCALAPPDATA']) if (process.env[key]) env[key] = process.env[key];
  env.AOS_PROCESS_ID = String(pid); env.AOS_PROCESS_END = end ? '1' : '0';
  if (expected) { env.AOS_PROCESS_CREATED = expected.createdAt; env.AOS_PROCESS_EXE = expected.executable; }
  const executable = path.join(process.env.SystemRoot ?? 'C:\\Windows', 'System32/WindowsPowerShell/v1.0/powershell.exe');
  return new Promise(resolve => execFile(executable, ['-NoLogo', '-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(script, 'utf16le').toString('base64')], { env, windowsHide: true, timeout: 15_000, maxBuffer: 64 * 1024, encoding: 'utf8' }, (error, stdout) => {
    if (error) return resolve({ state: 'inaccessible', detail: 'Windows process identity helper was unavailable. No identity proof is claimed.' });
    try {
      const value = JSON.parse(stdout.trim()) as ProcessObservation;
      if (!['same', 'gone', 'reused', 'inaccessible'].includes(value.state) || value.identity && (value.identity.pid !== pid || !/^\d{1,20}$/.test(value.identity.createdAt) || typeof value.identity.executable !== 'string' || value.identity.executable.length > 32768)) throw new Error('Invalid identity response');
      resolve(value);
    } catch { resolve({ state: 'inaccessible', detail: 'Windows process identity response could not be verified.' }); }
  }));
}

const snapshotDescendantsScript = String.raw`
$ErrorActionPreference = 'Stop'
Add-Type -TypeDefinition @'
using System;
using System.Text;
using System.Runtime.InteropServices;
[StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
public struct AOSProcessEntry32W {
 public uint dwSize;
 public uint cntUsage;
 public uint th32ProcessID;
 public IntPtr th32DefaultHeapID;
 public uint th32ModuleID;
 public uint cntThreads;
 public uint th32ParentProcessID;
 public int pcPriClassBase;
 public uint dwFlags;
 [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 260)]
 public string szExeFile;
}
public static class AOSDescendantSweep {
 [DllImport("kernel32.dll", SetLastError=true)] public static extern IntPtr CreateToolhelp32Snapshot(uint flags, uint pid);
 [DllImport("kernel32.dll", CharSet=CharSet.Unicode, SetLastError=true)] public static extern bool Process32FirstW(IntPtr snap, ref AOSProcessEntry32W entry);
 [DllImport("kernel32.dll", CharSet=CharSet.Unicode, SetLastError=true)] public static extern bool Process32NextW(IntPtr snap, ref AOSProcessEntry32W entry);
 [DllImport("kernel32.dll", SetLastError=true)] public static extern IntPtr OpenProcess(uint rights, bool inherit, uint id);
 [DllImport("kernel32.dll", SetLastError=true)] public static extern bool GetProcessTimes(IntPtr h, out long created, out long exited, out long kernel, out long user);
 [DllImport("kernel32.dll", CharSet=CharSet.Unicode, SetLastError=true)] public static extern bool QueryFullProcessImageName(IntPtr h, uint flags, StringBuilder name, ref uint size);
 [DllImport("kernel32.dll")] public static extern uint WaitForSingleObject(IntPtr h, uint ms);
 [DllImport("kernel32.dll", SetLastError=true)] public static extern bool CloseHandle(IntPtr h);
}
'@
$rootPid = [uint32]$env:AOS_ROOT_PID
$selfPid = [uint32]$PID
$rights = [uint32](0x100000 -bor 0x1000)
function Get-ProcInfo([uint32]$targetPid) {
 $h = [AOSDescendantSweep]::OpenProcess($rights, $false, $targetPid)
 if ($h -eq [IntPtr]::Zero) { return $null }
 try {
  [long]$created=0; [long]$exited=0; [long]$kernel=0; [long]$user=0
  if (-not [AOSDescendantSweep]::GetProcessTimes($h,[ref]$created,[ref]$exited,[ref]$kernel,[ref]$user)) { return $null }
  if ([AOSDescendantSweep]::WaitForSingleObject($h,0) -eq 0) { return $null }
  [uint32]$sz=32768; $sb=New-Object Text.StringBuilder 32768
  if (-not [AOSDescendantSweep]::QueryFullProcessImageName($h,0,$sb,[ref]$sz)) { return $null }
  return @{ pid=[int]$targetPid; created=$created; createdAt=$created.ToString(); executable=$sb.ToString() }
 } finally { [void][AOSDescendantSweep]::CloseHandle($h) }
}
function Snapshot-ParentMap {
 $s = [AOSDescendantSweep]::CreateToolhelp32Snapshot(2, 0)
 if ($s -eq [IntPtr]::Zero -or $s.ToInt64() -eq -1) { return $null }
 $map = @{}
 try {
  $entry = New-Object AOSProcessEntry32W
  $entry.dwSize = [uint32][Runtime.InteropServices.Marshal]::SizeOf([type][AOSProcessEntry32W])
  if ([AOSDescendantSweep]::Process32FirstW($s, [ref]$entry)) {
   do {
    $map[[uint32]$entry.th32ProcessID] = [uint32]$entry.th32ParentProcessID
   } while ([AOSDescendantSweep]::Process32NextW($s, [ref]$entry))
  }
 } finally { [void][AOSDescendantSweep]::CloseHandle($s) }
 return $map
}
$rootInfo = Get-ProcInfo $rootPid
if ($null -eq $rootInfo) { '[]'; exit }
$parentMap = Snapshot-ParentMap
if ($null -eq $parentMap) { '[]'; exit }
$snapAfter = [DateTime]::UtcNow.ToFileTimeUtc()
$childrenByParent = @{}
foreach ($kv in $parentMap.GetEnumerator()) {
 $c = [uint32]$kv.Key
 $p = [uint32]$kv.Value
 if ($c -ne 0 -and $c -ne $selfPid -and $c -ne $rootPid) {
  if (-not $childrenByParent.ContainsKey($p)) { $childrenByParent[$p] = New-Object System.Collections.Generic.List[uint32] }
  $childrenByParent[$p].Add($c)
 }
}
$visited = New-Object 'System.Collections.Generic.HashSet[uint32]'
[void]$visited.Add($rootPid)
[void]$visited.Add($selfPid)
$frontier = New-Object 'System.Collections.Generic.List[object]'
$frontier.Add(@{ pid=$rootPid; created=[long]$rootInfo.created })
$out = New-Object 'System.Collections.Generic.List[object]'
while ($frontier.Count -gt 0) {
 $opened = New-Object 'System.Collections.Generic.List[object]'
 try {
  foreach ($cur in $frontier) {
   $kids = $childrenByParent[[uint32]$cur.pid]
   if ($null -eq $kids) { continue }
   foreach ($kid in $kids) {
    if (-not $visited.Add($kid)) { continue }
    $h = [AOSDescendantSweep]::OpenProcess($rights, $false, $kid)
    if ($h -eq [IntPtr]::Zero) { continue }
    [long]$created=0; [long]$exited=0; [long]$kernel=0; [long]$user=0
    if (-not [AOSDescendantSweep]::GetProcessTimes($h,[ref]$created,[ref]$exited,[ref]$kernel,[ref]$user)) { [void][AOSDescendantSweep]::CloseHandle($h); continue }
    if ([AOSDescendantSweep]::WaitForSingleObject($h,0) -eq 0) { [void][AOSDescendantSweep]::CloseHandle($h); continue }
    if ($created -lt [long]$cur.created -or $created -gt $snapAfter) { [void][AOSDescendantSweep]::CloseHandle($h); continue }
    [uint32]$sz=32768; $sb=New-Object Text.StringBuilder 32768
    if (-not [AOSDescendantSweep]::QueryFullProcessImageName($h,0,$sb,[ref]$sz)) { [void][AOSDescendantSweep]::CloseHandle($h); continue }
    $opened.Add(@{ handle=$h; pid=[int]$kid; parentPid=[uint32]$cur.pid; created=$created; createdAt=$created.ToString(); executable=$sb.ToString() })
   }
  }
  $nextFrontier = New-Object 'System.Collections.Generic.List[object]'
  if ($opened.Count -gt 0) {
   $confirmMap = Snapshot-ParentMap
   if ($null -ne $confirmMap) {
    foreach ($item in $opened) {
     $kidKey = [uint32]$item.pid
     if (-not $confirmMap.ContainsKey($kidKey) -or $confirmMap[$kidKey] -ne $item.parentPid) { continue }
     if ([AOSDescendantSweep]::WaitForSingleObject($item.handle,0) -eq 0) { continue }
     $out.Add(@{ pid=$item.pid; createdAt=$item.createdAt; executable=$item.executable })
     $nextFrontier.Add(@{ pid=$kidKey; created=[long]$item.created })
    }
   }
  }
  $frontier = $nextFrontier
 } finally {
  foreach ($item in $opened) { [void][AOSDescendantSweep]::CloseHandle($item.handle) }
 }
}
ConvertTo-Json -InputObject @($out.ToArray()) -Compress
`;

const terminateTargetsScript = String.raw`
$ErrorActionPreference = 'Stop'
Add-Type -TypeDefinition @'
using System;
using System.Text;
using System.Runtime.InteropServices;
public static class AOSBatchTerminate {
 [DllImport("kernel32.dll", SetLastError=true)] public static extern IntPtr OpenProcess(uint rights, bool inherit, uint id);
 [DllImport("kernel32.dll", SetLastError=true)] public static extern bool GetProcessTimes(IntPtr h, out long created, out long exited, out long kernel, out long user);
 [DllImport("kernel32.dll", CharSet=CharSet.Unicode, SetLastError=true)] public static extern bool QueryFullProcessImageName(IntPtr h, uint flags, StringBuilder name, ref uint size);
 [DllImport("kernel32.dll", SetLastError=true)] public static extern bool TerminateProcess(IntPtr h, uint code);
 [DllImport("kernel32.dll")] public static extern uint WaitForSingleObject(IntPtr h, uint ms);
 [DllImport("kernel32.dll", SetLastError=true)] public static extern bool CloseHandle(IntPtr h);
}
'@
$raw = $env:AOS_TARGETS_JSON
if (-not $raw) { exit 0 }
$parsed = ConvertFrom-Json -InputObject $raw
$targets = if ($parsed -is [System.Array]) { $parsed } else { @($parsed) }
$rights = [uint32](0x100000 -bor 0x1000 -bor 1)
foreach ($t in $targets) {
 if ($null -eq $t -or -not $t.pid -or -not $t.createdAt -or -not $t.executable) { continue }
 $h = [AOSBatchTerminate]::OpenProcess($rights, $false, [uint32]$t.pid)
 if ($h -eq [IntPtr]::Zero) { continue }
 try {
  [long]$created=0; [long]$exited=0; [long]$kernel=0; [long]$user=0
  if (-not [AOSBatchTerminate]::GetProcessTimes($h,[ref]$created,[ref]$exited,[ref]$kernel,[ref]$user)) { continue }
  if ($created.ToString() -cne [string]$t.createdAt) { continue }
  if ([AOSBatchTerminate]::WaitForSingleObject($h,0) -eq 0) { continue }
  [uint32]$sz=32768; $sb=New-Object Text.StringBuilder 32768
  if (-not [AOSBatchTerminate]::QueryFullProcessImageName($h,0,$sb,[ref]$sz)) { continue }
  if ($sb.ToString() -ine [string]$t.executable) { continue }
  if ([AOSBatchTerminate]::TerminateProcess($h,1)) {
   [void][AOSBatchTerminate]::WaitForSingleObject($h,1500)
  }
 } finally { [void][AOSBatchTerminate]::CloseHandle($h) }
}
`;

function minimalWindowsPsEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const key of ['SystemRoot', 'SYSTEMROOT', 'WINDIR', 'TEMP', 'TMP', 'USERPROFILE', 'LOCALAPPDATA']) {
    if (process.env[key]) env[key] = process.env[key];
  }
  return env;
}

/**
 * Snapshots live Windows descendant processes of `rootPid`, verifying `parentCreated <= childCreated`
 * on every BFS edge and excluding `rootPid` and the helper PowerShell itself.
 * Strip-types-safe; never imports `runtime-job.ts`.
 */
export function snapshotVerifiedDescendants(rootPid: number): Promise<readonly OwnedProcessIdentity[]> {
  if (process.platform !== 'win32' || !Number.isInteger(rootPid) || rootPid <= 0) {
    return Promise.resolve([]);
  }
  const env = minimalWindowsPsEnv();
  env.AOS_ROOT_PID = String(rootPid);
  const executable = path.join(process.env.SystemRoot ?? 'C:\\Windows', 'System32/WindowsPowerShell/v1.0/powershell.exe');
  return new Promise((resolve) =>
    execFile(
      executable,
      ['-NoLogo', '-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(snapshotDescendantsScript, 'utf16le').toString('base64')],
      { env, windowsHide: true, timeout: 15_000, maxBuffer: 512 * 1024, encoding: 'utf8' },
      (error, stdout) => {
        if (error) return resolve([]);
        try {
          const parsed = JSON.parse(stdout.trim() || '[]') as unknown;
          const list = Array.isArray(parsed) ? parsed : parsed && typeof parsed === 'object' ? [parsed] : [];
          const verified: OwnedProcessIdentity[] = [];
          for (const item of list) {
            if (!item || typeof item !== 'object') continue;
            const rec = item as Partial<OwnedProcessIdentity>;
            if (
              typeof rec.pid === 'number'
              && Number.isInteger(rec.pid)
              && rec.pid > 0
              && rec.pid !== rootPid
              && typeof rec.createdAt === 'string'
              && /^\d{1,20}$/.test(rec.createdAt)
              && typeof rec.executable === 'string'
              && rec.executable.length > 0
              && rec.executable.length <= 32768
            ) {
              verified.push({ pid: rec.pid, createdAt: rec.createdAt, executable: rec.executable });
            }
          }
          resolve(verified);
        } catch {
          resolve([]);
        }
      },
    ),
  );
}

/**
 * Terminates a list of previously verified process identities on Windows via single-handle
 * `(pid, createdAt, executable)` checks. Never uses bare-PID signals, process names, or `taskkill`.
 */
export function terminateVerifiedIdentities(targets: readonly OwnedProcessIdentity[]): Promise<void> {
  if (process.platform !== 'win32' || targets.length === 0) {
    return Promise.resolve();
  }
  const valid = targets.filter(
    (t) =>
      Number.isInteger(t.pid)
      && t.pid > 0
      && typeof t.createdAt === 'string'
      && /^\d{1,20}$/.test(t.createdAt)
      && typeof t.executable === 'string'
      && t.executable.length > 0
      && t.executable.length <= 32768,
  );
  if (valid.length === 0) return Promise.resolve();
  const env = minimalWindowsPsEnv();
  env.AOS_TARGETS_JSON = JSON.stringify(valid);
  const executable = path.join(process.env.SystemRoot ?? 'C:\\Windows', 'System32/WindowsPowerShell/v1.0/powershell.exe');
  return new Promise((resolve) =>
    execFile(
      executable,
      ['-NoLogo', '-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(terminateTargetsScript, 'utf16le').toString('base64')],
      { env, windowsHide: true, timeout: 20_000, maxBuffer: 64 * 1024, encoding: 'utf8' },
      () => resolve(),
    ),
  );
}
