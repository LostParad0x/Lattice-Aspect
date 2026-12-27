import { execFile } from 'node:child_process';
import { AsyncLocalStorage } from 'node:async_hooks';
import fs from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';
import { systemTool } from '../../lib/git-safety.js';
import { assertProcessScopeOpen, trackProcess } from '../../lib/process-scope.js';
import { supportedManagedPath } from './path-policy.js';
import { isProbeProcessCreation, isProbeSid, WINDOWS_PROBE_EVIDENCE_SOURCE, type ProbeEvidence, type ProbeEvidenceRequest } from './opencode-probe-evidence.js';
import { OpenCodeProbeCleanupError } from './opencode-probe-cleanup.js';
import { assertOpenCodeProbeSandboxStorage, openCodeProbeSandbox } from './opencode-probe-sandbox.js';

const powershell = promisify(execFile);
// OpenCode v2.4.1 discovers project settings to the volume root, plus compatibility skills. Its
// Windows system configuration and global configuration use the same supplementary directory names.
const CONFIG_FILES = ['opencode.json', 'opencode.jsonc'];
const CONFIG_DIRECTORIES = ['agent', 'agents', 'mode', 'modes', 'command', 'commands', 'plugin', 'plugins', 'skill', 'skills'];

// Shared ancestors must not let foreign principals replace an existing child or change its containment.
// The app folder may inherit a private ACL. The two dedicated areas and each stage have protected DACLs.
const SCRIPT = String.raw`
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)
$sid = [Security.Principal.WindowsIdentity]::GetCurrent().User
$trusted = @($sid.Value, 'S-1-5-18', 'S-1-5-32-544')
$osOwners = $trusted + 'S-1-5-80-956008885-3418522649-1831038044-1853292631-2271478464'
$arg = ConvertFrom-Json ([Text.Encoding]::UTF8.GetString([Convert]::FromBase64String($env:AOS_PROBE_ARGS)))
if ($arg.action -eq 'evidence') {
  Add-Type -TypeDefinition @'
${WINDOWS_PROBE_EVIDENCE_SOURCE}
'@
  $rows = @(foreach ($row in $arg.rows) {
    $creator = [AOSProbeEvidence]::Process($row.creator.pid, [string]$row.creator.createdAt)
    $result = @{ creator = $creator }
    if ($creator -eq 'gone' -and $row.broker) {
      $result.broker = [AOSProbeEvidence]::Process($row.broker.pid, [string]$row.broker.createdAt)
      if ($result.broker -eq 'gone' -and $row.generation) { $result.job = [AOSProbeEvidence]::Job($row.generation) }
    }
    $result
  })
  $createdAt = [AOSProbeEvidence]::Process($arg.pid, '-')
  ConvertTo-Json -Compress @{ createdAt = $createdAt; rows = $rows }
  exit
}
function RefuseLaunch($reason, $at) {
  if ($null -ne $createdDirectories) { RemoveCreatedStorage $createdDirectories $createdFiles }
  [Console]::WriteLine((ConvertTo-Json -Compress @{ launchBlocked = $reason; at = $at }))
  exit
}
function Check($p, $private, $protected, $directory, $product = $false) {
  $attributes = [IO.File]::GetAttributes($p)
  if ([int]$attributes -band [int][IO.FileAttributes]::ReparsePoint) { throw 'Reparse point' }
  if ($directory -ne [bool]([int]$attributes -band [int][IO.FileAttributes]::Directory)) { throw 'Unexpected file type' }
  $acl = if ($directory) { [IO.Directory]::GetAccessControl($p) } else { [IO.File]::GetAccessControl($p) }
  $owner = $acl.GetOwner([Security.Principal.SecurityIdentifier]).Value
  $raw = [Security.AccessControl.RawSecurityDescriptor]::new($acl.GetSecurityDescriptorBinaryForm(), 0)
  if ($null -eq $raw.DiscretionaryAcl) { throw 'Missing DACL' }
  $userFull = $false
  # Writing attributes or extended attributes does not replace an entry. Keep DELETE_CHILD, DELETE,
  # WRITE_DAC, WRITE_OWNER, GENERIC_WRITE and GENERIC_ALL fenced on every ancestor.
  $danger = 0x500D0040
  $owners = if ($product) { $trusted } else { $osOwners }
  foreach ($ace in $raw.DiscretionaryAcl) {
    if ($ace -isnot [Security.AccessControl.CommonAce] -or $ace.IsCallback) { throw 'Unknown ACE' }
    if ($ace.AceQualifier -ne 'AccessAllowed') {
      if ($private) { throw 'Unexpected ACE' }
      continue
    }
    if ($private -and $ace.SecurityIdentifier.Value -notin $trusted) { throw 'Foreign ACE' }
    if ([int]$ace.AceFlags -band [int][Security.AccessControl.AceFlags]::InheritOnly) { continue }
    if (-not $private -and $ace.SecurityIdentifier.Value -notin $owners -and ($ace.AccessMask -band $danger)) {
      throw 'Writable ancestor'
    }
    if ($ace.SecurityIdentifier.Value -eq $sid.Value -and ($ace.AccessMask -band 0x1f01ff) -eq 0x1f01ff -and (-not $protected -or ([int]$ace.AceFlags -band 3) -eq 3)) { $userFull = $true }
  }
  if ($private) {
    # Ledger files inherit a checked private DACL, but can get Administrators as the token's default owner.
    if ($owner -ne $sid.Value -and ($directory -or $owner -notin $trusted)) { throw 'Foreign probe owner' }
    if (-not $userFull -or ($protected -and -not $acl.AreAccessRulesProtected)) { throw 'Private ACL required' }
  } elseif ($owner -notin $owners) { throw 'Foreign ancestor owner' }
}
function SharedRules($legacy = $false) {
  $rules = @{
    'S-1-5-18' = 0x1f01ff
    'S-1-5-32-544' = 0x1f01ff
    'S-1-5-11' = 0x1200a4
    # An OWNER RIGHTS ACE replaces an owner's implicit WRITE_DAC.
    'S-1-3-4' = 0x120000
  }
  # A creator may list and remove only this empty directory. It never gets DELETE_CHILD,
  # generic write, or a way to edit the DACL. Legacy shared folders are accepted unchanged.
  if (-not $legacy) { $rules[$sid.Value] = 0x110001 }
  return $rules
}
function CheckExact($p, $shared, $legacy = $false) {
  $attributes = [IO.File]::GetAttributes($p)
  if (($attributes -band [IO.FileAttributes]::ReparsePoint) -or -not ($attributes -band [IO.FileAttributes]::Directory)) {
    throw 'Expected an unredirected directory'
  }
  $acl = [IO.Directory]::GetAccessControl($p)
  if (-not $acl.AreAccessRulesProtected) { throw 'Protected DACL required' }
  $owner = $acl.GetOwner([Security.Principal.SecurityIdentifier]).Value
  if (($shared -and $owner -notin $trusted) -or (-not $shared -and $owner -ne $sid.Value)) { throw 'Foreign probe owner' }
  $raw = [Security.AccessControl.RawSecurityDescriptor]::new($acl.GetSecurityDescriptorBinaryForm(), 0)
  if ($null -eq $raw.DiscretionaryAcl) { throw 'Missing DACL' }
  $rules = if ($shared) { SharedRules $legacy } else { @{} }
  if (-not $shared) { foreach ($id in $trusted) { $rules[$id] = 0x1f01ff } }
  $flags = if ($shared) { 0 } else { 3 }
  foreach ($ace in $raw.DiscretionaryAcl) {
    if ($ace -isnot [Security.AccessControl.CommonAce] -or $ace.IsCallback -or $ace.AceQualifier -ne 'AccessAllowed' -or [int]$ace.AceFlags -ne $flags) { throw 'Unexpected probe ACE' }
    $id = $ace.SecurityIdentifier.Value
    if (-not $rules.ContainsKey($id) -or $rules[$id] -ne $ace.AccessMask) { throw 'Unexpected probe access' }
    $rules.Remove($id)
  }
  if ($rules.Count -ne 0) { throw 'Incomplete probe DACL' }
}
function InitializeCreatedEntryType {
  if ($null -ne ('AOSProbeCreatedEntry' -as [type])) { return }
  Add-Type -TypeDefinition @'
using System;
using System.ComponentModel;
using System.Runtime.InteropServices;
public sealed class AOSProbeCreatedEntry : IDisposable {
  [StructLayout(LayoutKind.Sequential)] struct SECURITY_ATTRIBUTES {
    public int nLength;
    public IntPtr lpSecurityDescriptor;
    public int bInheritHandle;
  }
  [StructLayout(LayoutKind.Sequential)] struct UNICODE_STRING { public ushort Length, MaximumLength; public IntPtr Buffer; }
  [StructLayout(LayoutKind.Sequential)] struct OBJECT_ATTRIBUTES {
    public int Length; public IntPtr RootDirectory, ObjectName; public uint Attributes; public IntPtr SecurityDescriptor, SecurityQualityOfService;
  }
  [StructLayout(LayoutKind.Sequential)] struct IO_STATUS_BLOCK { public IntPtr Status; public UIntPtr Information; }
  [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
  static extern IntPtr CreateFileW(string path, uint access, uint share, IntPtr attributes, uint creation, uint flags, IntPtr template);
  [DllImport("kernel32.dll", SetLastError = true)]
  static extern bool SetFileInformationByHandle(IntPtr handle, int kind, ref FILE_DISPOSITION_INFO information, uint size);
  [DllImport("kernel32.dll", SetLastError = true)]
  static extern bool CloseHandle(IntPtr handle);
  [DllImport("ntdll.dll")]
  static extern int NtCreateFile(out IntPtr handle, uint access, ref OBJECT_ATTRIBUTES attributes, out IO_STATUS_BLOCK status,
    IntPtr allocationSize, uint fileAttributes, uint share, uint disposition, uint options, IntPtr eaBuffer, uint eaLength);
  [StructLayout(LayoutKind.Sequential)] struct FILE_DISPOSITION_INFO { [MarshalAs(UnmanagedType.Bool)] public bool DeleteFile; }
  const uint DELETE = 0x00010000, SYNCHRONIZE = 0x00100000, FILE_LIST_DIRECTORY = 0x1, FILE_SHARE_READ = 0x1, FILE_SHARE_WRITE = 0x2;
  const uint CREATE_NEW = 1, FILE_DIRECTORY_FILE = 0x1, FILE_SYNCHRONOUS_IO_NONALERT = 0x20;
  const uint OBJ_CASE_INSENSITIVE = 0x40, OBJ_DONT_REPARSE = 0x1000;
  static readonly IntPtr INVALID_HANDLE_VALUE = new IntPtr(-1);
  IntPtr handle;
  public readonly string Path;
  public readonly bool Directory;
  public readonly bool Shared;
  AOSProbeCreatedEntry(string path, IntPtr handle, bool directory, bool shared) { Path = path; this.handle = handle; Directory = directory; Shared = shared; }
  static AOSProbeCreatedEntry CreateFile(string path, byte[] descriptor, bool directory, bool shared) {
    var pinned = GCHandle.Alloc(descriptor, GCHandleType.Pinned);
    var nativePath = "\\??\\" + path;
    var name = Marshal.StringToHGlobalUni(nativePath);
    var nameMemory = Marshal.AllocHGlobal(Marshal.SizeOf(typeof(UNICODE_STRING)));
    try {
      var unicode = new UNICODE_STRING { Length = (ushort)(nativePath.Length * 2), MaximumLength = (ushort)((nativePath.Length + 1) * 2), Buffer = name };
      Marshal.StructureToPtr(unicode, nameMemory, false);
      var attributes = new OBJECT_ATTRIBUTES { Length = Marshal.SizeOf(typeof(OBJECT_ATTRIBUTES)), ObjectName = nameMemory,
        Attributes = OBJ_CASE_INSENSITIVE | OBJ_DONT_REPARSE, SecurityDescriptor = pinned.AddrOfPinnedObject() };
      IO_STATUS_BLOCK status;
      IntPtr handle;
      var result = NtCreateFile(out handle, DELETE | SYNCHRONIZE | FILE_LIST_DIRECTORY, ref attributes, out status, IntPtr.Zero, 0,
        FILE_SHARE_READ | FILE_SHARE_WRITE, 2, FILE_DIRECTORY_FILE | FILE_SYNCHRONOUS_IO_NONALERT, IntPtr.Zero, 0);
      if (result == unchecked((int)0xC0000035)) return null;
      if (result != 0) throw new InvalidOperationException("NtCreateFile failed: " + result.ToString("X8"));
      return new AOSProbeCreatedEntry(path, handle, directory, shared);
    } finally { Marshal.FreeHGlobal(nameMemory); Marshal.FreeHGlobal(name); pinned.Free(); }
  }
  static AOSProbeCreatedEntry CreateRegularFile(string path) {
    var handle = CreateFileW(path, DELETE, FILE_SHARE_READ, IntPtr.Zero, CREATE_NEW, 0, IntPtr.Zero);
    if (handle == INVALID_HANDLE_VALUE) {
      var error = Marshal.GetLastWin32Error();
      if (error == 80 || error == 183) return null;
      throw new Win32Exception(error);
    }
    return new AOSProbeCreatedEntry(path, handle, false, false);
  }
  public static AOSProbeCreatedEntry CreateDirectory(string path, byte[] descriptor, bool shared) {
    return CreateFile(path, descriptor, true, shared);
  }
  public static AOSProbeCreatedEntry CreateFile(string path) { return CreateRegularFile(path); }
  // This is handle disposition, not a path deletion. A directory deletion succeeds only when it is empty.
  public bool DeleteOwnedEntry() {
    var information = new FILE_DISPOSITION_INFO { DeleteFile = true };
    return SetFileInformationByHandle(handle, 4, ref information, (uint)Marshal.SizeOf(typeof(FILE_DISPOSITION_INFO)));
  }
  public void Dispose() { var current = handle; handle = IntPtr.Zero; if (current != IntPtr.Zero) CloseHandle(current); }
}
'@
}
function CreateExclusiveDirectory($p, $security, $shared) {
  InitializeCreatedEntryType
  return [AOSProbeCreatedEntry]::CreateDirectory($p, $security.GetSecurityDescriptorBinaryForm(), $shared)
}
function ExactCreatedDirectory($p, $shared) {
  try {
    CheckExact $p $shared
    $owner = [IO.Directory]::GetAccessControl($p).GetOwner([Security.Principal.SecurityIdentifier]).Value
    return $owner -eq $sid.Value
  } catch { return $false }
}
function ExactCreatedFile($p) {
  try {
    $attributes = [IO.File]::GetAttributes($p)
    return -not ($attributes -band [IO.FileAttributes]::ReparsePoint) -and [IO.File]::GetAccessControl($p).GetOwner([Security.Principal.SecurityIdentifier]).Value -eq $sid.Value
  } catch { return $false }
}
function CreateExclusiveFile($p) {
  InitializeCreatedEntryType
  return [AOSProbeCreatedEntry]::CreateFile($p)
}
function ReleaseCreatedStorage($directories, $files) {
  foreach ($entry in @($files) + @($directories)) { try { $entry.Dispose() } catch { } }
}
function RemoveCreatedStorage($directories, $files) {
  # Handles prove creation and deny replacement. Delete disposition is non-recursive and refuses nonempty directories.
  $failures = @()
  foreach ($entry in @($files)) {
    try {
      if (-not (ExactCreatedFile $entry.Path) -or -not $entry.DeleteOwnedEntry()) { $failures += $entry.Path }
    } catch { $failures += $entry.Path } finally { $entry.Dispose() }
  }
  $ordered = @($directories)
  [array]::Reverse($ordered)
  foreach ($entry in $ordered) {
    try {
      if (-not (ExactCreatedDirectory $entry.Path $entry.Shared) -or -not $entry.DeleteOwnedEntry()) { $failures += $entry.Path }
    } catch { $failures += $entry.Path } finally { $entry.Dispose() }
  }
  if ($failures.Count) {
    [Console]::WriteLine((ConvertTo-Json -Compress @{ storageBlocked = 'access'; at = $failures[0]; cleanupBlocked = $true }))
    exit
  }
}
if ($arg.action -eq 'known') {
  $bootId = $null
  try {
    Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
public static class AOSProbeBoot {
  [DllImport("ntdll.dll")] static extern int NtQuerySystemInformation(int kind, [Out] byte[] buffer, int size, out int written);
  public static Guid Read() {
    var buffer = new byte[64]; int written;
    // SystemBootEnvironmentInformation starts with the kernel's BootIdentifier GUID.
    if (NtQuerySystemInformation(90, buffer, buffer.Length, out written) != 0 || written < 16) return Guid.Empty;
    var id = new byte[16]; Array.Copy(buffer, id, id.Length); return new Guid(id);
  }
}
'@
    $id = [AOSProbeBoot]::Read()
    if ($id -ne [Guid]::Empty) { $bootId = $id.ToString('D') }
  } catch { }
  ConvertTo-Json -Compress @{ sid = $sid.Value; user = [Environment]::GetFolderPath('LocalApplicationData'); common = [Environment]::GetFolderPath('CommonApplicationData'); windows = [Environment]::GetFolderPath('Windows'); bootId = $bootId }
  exit
}
$launch = $arg.phase.verifyLaunch
$ancestors = @()
for ($p = [IO.Path]::GetDirectoryName($arg.app); $p; $p = [IO.Path]::GetDirectoryName($p)) {
  if ($arg.synthetic -and $p -eq $arg.synthetic) { break }
  $ancestors = @($p) + $ancestors
}
function NewPrivateDirectory($p) {
  $security = [Security.AccessControl.DirectorySecurity]::new()
  $security.SetOwner($sid)
  $security.SetAccessRuleProtection($true, $false)
  foreach ($id in $trusted) {
    $rule = [Security.AccessControl.FileSystemAccessRule]::new([Security.Principal.SecurityIdentifier]::new($id), 'FullControl', 'ContainerInherit, ObjectInherit', 'None', 'Allow')
    $security.AddAccessRule($rule)
  }
  return CreateExclusiveDirectory $p $security $false
}
function NewSharedDirectory($p) {
  $security = [Security.AccessControl.DirectorySecurity]::new()
  $security.SetOwner($sid)
  $security.SetAccessRuleProtection($true, $false)
  $rules = SharedRules
  foreach ($id in $rules.Keys) {
    $rule = [Security.AccessControl.FileSystemAccessRule]::new([Security.Principal.SecurityIdentifier]::new($id), [Security.AccessControl.FileSystemRights]$rules[$id], 'Allow')
    $security.AddAccessRule($rule)
  }
  return CreateExclusiveDirectory $p $security $true
}
function Exists($p) {
  try { $null = [IO.File]::GetAttributes($p); return $true }
  catch [IO.FileNotFoundException] { return $false }
  catch [IO.DirectoryNotFoundException] { return $false }
}
function DiscoveryEntry($p, $directory) {
  try {
    $attributes = [IO.File]::GetAttributes($p)
    if ($attributes -band [IO.FileAttributes]::ReparsePoint) { RefuseLaunch 'redirected' $p }
    return $directory -eq [bool]($attributes -band [IO.FileAttributes]::Directory)
  } catch [IO.FileNotFoundException] { return $false }
  catch [IO.DirectoryNotFoundException] { return $false }
  catch { RefuseLaunch 'unverified' $p }
}
function CheckConfigSources($p, $allowedFile = '') {
  foreach ($name in @('${CONFIG_FILES.join("', '")}')) {
    $candidate = [IO.Path]::Combine($p, $name)
    if ((DiscoveryEntry $candidate $false) -and $name -ne $allowedFile) { RefuseLaunch 'settings' $candidate }
  }
  foreach ($name in @('${CONFIG_DIRECTORIES.join("', '")}')) {
    $candidate = [IO.Path]::Combine($p, $name)
    if (DiscoveryEntry $candidate $true) { RefuseLaunch 'settings' $candidate }
  }
}
function CheckCompatibility($p) {
  $agents = [IO.Path]::Combine($p, '.agents')
  # Inspect the intermediate entry before forming a lookup through it. The probe disables .claude skills.
  if (DiscoveryEntry $agents $true) {
    $skills = [IO.Path]::Combine($agents, 'skills')
    if (DiscoveryEntry $skills $true) { RefuseLaunch 'skills' $skills }
  }
}
function CheckDiscovery($p) {
  foreach ($name in @('${CONFIG_FILES.join("', '")}')) {
    $candidate = [IO.Path]::Combine($p, $name)
    if (DiscoveryEntry $candidate $false) { RefuseLaunch 'settings' $candidate }
  }
  $config = [IO.Path]::Combine($p, '.opencode')
  if (DiscoveryEntry $config $true) { RefuseLaunch 'settings' $config }
  CheckCompatibility $p
}
function CheckLeg($root, $leg) {
  $probeHome = [IO.Path]::Combine($root, $leg)
  $outer = [IO.Path]::Combine($root, 'outer')
  $config = [IO.Path]::Combine($probeHome, 'config')
  $project = [IO.Path]::Combine($outer, 'project')
  foreach ($p in @($probeHome, $config, $outer, $project)) {
    if (-not (DiscoveryEntry $p $true)) { RefuseLaunch 'unverified' $p }
  }
  CheckDiscovery $probeHome
  $launchDir = [IO.Path]::Combine($probeHome, 'launch')
  if (-not (DiscoveryEntry $launchDir $true)) { RefuseLaunch 'unverified' $launchDir }
  CheckDiscovery $launchDir
  # The two staged project roots intentionally contain positive controls. Only their compatibility sources are external.
  CheckCompatibility $outer
  CheckCompatibility $project
  $global = [IO.Path]::Combine($config, 'opencode')
  if (-not (DiscoveryEntry $global $true)) { RefuseLaunch 'unverified' $global }
  CheckConfigSources $global 'opencode.json'
  $explicit = [IO.Path]::Combine($probeHome, 'turn.json')
  if (-not (DiscoveryEntry $explicit $false)) { RefuseLaunch 'unverified' $explicit }
  $programData = [IO.Path]::Combine($probeHome, 'programdata')
  if (DiscoveryEntry $programData $true) {
    $system = [IO.Path]::Combine($programData, 'opencode')
    if (DiscoveryEntry $system $true) { CheckConfigSources $system }
  }
}
$createdDirectories = [System.Collections.ArrayList]::new()
$createdFiles = [System.Collections.ArrayList]::new()
$script:provisioningAt = $arg.app
function StorageDirectory($p, $kind, $create, $discover = $false) {
  try {
    $script:provisioningAt = $p
    $created = $false
    if (-not (Exists $p)) {
      if (-not $create) { return }
      if ($kind -eq 'shared') { $created = NewSharedDirectory $p } else { $created = NewPrivateDirectory $p }
      if ($created) { $null = $createdDirectories.Add($created) }
    }
    if ($kind -eq 'shared') {
      if ($created) { CheckExact $p $true }
      else {
        try { CheckExact $p $true }
        catch {
          try { CheckExact $p $true $true }
          catch { Check $p $false $false $true $true }
        }
      }
    }
    elseif ($created -or $kind -eq 'account') { CheckExact $p $false }
    else { Check $p $true ($kind -eq 'private') $true }
  } catch {
    $reason = switch -Regex ($_.Exception.Message) {
      'Foreign probe owner|Foreign ancestor owner' { 'owner'; break }
      'ACL|DACL|ACE|probe access' { 'permissions'; break }
      'unredirected|Reparse|file type' { 'redirected'; break }
      default { 'access' }
    }
    RemoveCreatedStorage $createdDirectories $createdFiles
    [Console]::WriteLine((ConvertTo-Json -Compress @{ storageBlocked = $reason; at = $p }))
    exit
  }
  if ($discover) { CheckDiscovery $p }
}
function VerifyStorage {
if ($arg.common) {
  $commonRoot = if ($arg.synthetic) { $arg.common.root } else { [Environment]::GetFolderPath('CommonApplicationData') }
  if (-not $commonRoot -or $arg.common.root -ne $commonRoot -or $arg.common.sid -ne $sid.Value) { throw 'Unexpected CommonApplicationData location or SID' }
}
# A registered test root bounds the ancestor ACL walk. Its own settings are still visible to the stand-in.
if ($launch -and $arg.synthetic) {
  if (-not (DiscoveryEntry $arg.synthetic $true)) { RefuseLaunch 'unverified' $arg.synthetic }
  CheckDiscovery $arg.synthetic
}
foreach ($p in $ancestors) {
  if ($launch) {
    if ($arg.common) { Check $p $false $false $true }
    else {
      try { Check $p $false $false $true }
      catch {
        if ($arg.phase.kind -eq 'storage') {
          ConvertTo-Json -Compress @{ storageBlocked = $true; discoveryAt = $p }
          exit
        }
        RefuseLaunch 'unverified' $p
      }
    }
    CheckDiscovery $p
  } else { Check $p $false $false $true }
}
$appKind = if ($arg.common) { 'shared' } else { 'app' }
$leafKind = if ($arg.common) { 'account' } else { 'private' }
function Area($create, $discover) {
  if ($arg.common) {
    $parent = [IO.Path]::GetDirectoryName($arg.area)
    StorageDirectory $parent 'shared' $create $discover
    if (-not (Exists $parent)) { return }
  }
  StorageDirectory $arg.area $leafKind $create $discover
}
function Ledger($create) {
  if ($arg.common) {
    $parent = [IO.Path]::GetDirectoryName($arg.ledger)
    StorageDirectory $parent 'shared' $create
    if (-not (Exists $parent)) { return }
  }
  if ($arg.signal -and -not $arg.phase.ledgerOnly) { StorageDirectory $arg.signal 'account' $create }
  StorageDirectory $arg.ledger $leafKind $create
  if (-not (Exists $arg.ledger)) { return }
  $hasFile = Exists $arg.file
  if ($hasFile) { Check $arg.file $true $false $false }
  if (-not $arg.phase.ledgerOnly) {
    try {
      if (Exists ($arg.file + '-journal')) { Check ($arg.file + '-journal') $true $false $false }
      if ((Exists ($arg.file + '-wal')) -or (Exists ($arg.file + '-shm'))) { throw 'Unexpected SQLite sidecar' }
    } catch {
      if ($hasFile) {
        ConvertTo-Json -Compress @{ ledgerBlocked = $true }
        exit
      }
      throw
    }
  }
  if ($create -and -not $hasFile) {
    $script:provisioningAt = $arg.file
    $entry = CreateExclusiveFile $arg.file
    if ($entry) { $null = $createdFiles.Add($entry) }
    elseif (-not (Exists $arg.file)) { throw 'Could not exclusively create probe ledger' }
    Check $arg.file $true $false $false
  }
}
if ($arg.phase.kind -eq 'storage') {
  StorageDirectory $arg.app $appKind $false $launch
  if (Exists $arg.app) {
    # Verify the two branches independently before creating a missing counterpart or any file.
    if (-not $arg.phase.ledgerOnly) { Area $false $launch }
    Ledger $false
  }
  if ($arg.phase.create) {
    StorageDirectory $arg.app $appKind $true $launch
    Area $true $launch
    Ledger $true
  }
} else {
  StorageDirectory $arg.app $appKind $false $launch
  Area $false $launch
  Ledger $false
  if (-not (Exists $arg.area) -or -not (Exists $arg.file)) { throw 'Probe storage missing' }
  $accepted = @()
  foreach ($root in $arg.phase.roots) {
    $stageCreated = $false
    try {
      if ($arg.phase.create) {
        if (Exists $root) { throw 'Stage already exists' }
        $stageCreated = NewPrivateDirectory $root
        if (-not $stageCreated) { throw 'Stage already exists' }
        $null = $createdDirectories.Add($stageCreated)
        CheckExact $root $false
      } else { Check $root $true $true $true }
      if ($launch) { CheckDiscovery $root }
      if ($arg.phase.leg) { CheckLeg $root $arg.phase.leg }
      if ($stageCreated) { $stageCreated.Dispose(); $null = $createdDirectories.Remove($stageCreated); $stageCreated = $false }
      $accepted += $root
    } catch {
      if ($stageCreated) {
        $null = $createdDirectories.Remove($stageCreated)
        RemoveCreatedStorage @($stageCreated) @()
      }
    }
  }
  ConvertTo-Json -InputObject $accepted -Compress
}
}
try { VerifyStorage; ReleaseCreatedStorage $createdDirectories $createdFiles } catch {
  RemoveCreatedStorage $createdDirectories $createdFiles
  ConvertTo-Json -Compress @{ storageBlocked = 'access'; at = $script:provisioningAt }
}
`;

export interface WindowsProbeFolders { sid: string; user: string; common?: string; windows: string; bootId?: string }
export function isProbeBootId(value: unknown): value is string {
  return typeof value === 'string' && /^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/.test(value) && value !== '00000000-0000-0000-0000-000000000000';
}
let knownFolders: Promise<WindowsProbeFolders> | undefined;

const helperDeadline = new AsyncLocalStorage<number>();

/** Both stores share the former wait allowance. An exhausted budget never starts another helper. */
export function withProbeHelperBudget<T>(phase: 'startup' | 'allocation', work: () => Promise<T>): Promise<T> {
  return helperDeadline.run(performance.now() + (phase === 'startup' ? 24_000 : 56_000), work);
}

async function invoke(args: Record<string, unknown>) {
  assertProcessScopeOpen();
  const timeout = Math.min(8_000, Math.floor((helperDeadline.getStore() ?? Infinity) - performance.now()));
  if (timeout <= 0) throw new Error('OpenCode probe storage verification timed out');
  const executable = systemTool(path.join('WindowsPowerShell', 'v1.0', 'powershell.exe'));
  const pending = powershell(executable, ['-NoProfile', '-NonInteractive', '-Command', SCRIPT], {
    env: {
      SystemRoot: process.env.SystemRoot ?? 'C:\\Windows',
      PSModulePath: path.join(path.dirname(executable), 'Modules'),
      ...(process.env.TEMP ? { TEMP: process.env.TEMP } : {}),
      ...(process.env.TMP ? { TMP: process.env.TMP } : {}),
      AOS_PROBE_ARGS: Buffer.from(JSON.stringify(args)).toString('base64'),
    },
    encoding: 'utf8', windowsHide: true, timeout, maxBuffer: 16_384,
  });
  trackProcess(pending.child, () => { pending.child.kill(); });
  const { stdout } = await pending;
  return stdout;
}

export function windowsProbeFolders(): Promise<WindowsProbeFolders> {
  return knownFolders ??= invoke({ action: 'known' }).then(stdout => {
    const found = JSON.parse(stdout) as WindowsProbeFolders;
    if (!isProbeSid(found.sid) || typeof found.windows !== 'string' || !path.isAbsolute(found.windows)) throw new Error('Windows probe locations are unavailable');
    if (!isProbeBootId(found.bootId)) delete found.bootId;
    return found;
  }).catch(error => { knownFolders = undefined; throw error; });
}

const standInCreation = String(Math.floor(performance.timeOrigin * 1000));
export async function inspectProbeEvidence(rows: ProbeEvidenceRequest[]): Promise<ProbeEvidence> {
  if (process.platform !== 'win32') {
    // Only registered fixture storage is available off Windows.
    return { createdAt: standInCreation, rows: rows.map(({ creator }) => {
      if (creator.pid === 0) return { creator: 'gone' };
      if (creator.pid === process.pid && creator.createdAt === standInCreation) return { creator: 'live' };
      try { process.kill(creator.pid, 0); } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ESRCH') return { creator: 'gone' };
      }
      return { creator: 'unknown' };
    }) };
  }
  try {
    const data = JSON.parse(await invoke({ action: 'evidence', pid: process.pid, rows })) as ProbeEvidence;
    if (Array.isArray(data.rows) && data.rows.length === rows.length) return {
      createdAt: isProbeProcessCreation(data.createdAt) ? data.createdAt : undefined,
      rows: data.rows,
    };
  } catch { /* An unavailable observation confers no cleanup or launch authority. */ }
  return { rows: rows.map(() => ({ creator: 'unknown' })) };
}

export function sameProbePath(left: string, right: string): boolean {
  return process.platform === 'win32' ? left.toLowerCase() === right.toLowerCase() : left === right;
}

/** A bounded lexical walk, including for the startup hint. Never follow a link to inspect its target. */
export function probePath(file: string, directory: boolean, allowMissing = false, onInvalid?: (at: string) => void): { stat?: fs.BigIntStats } | undefined {
  let current = file;
  const invalid = () => { onInvalid?.(current); return undefined; };
  if (!supportedManagedPath(file) || !path.isAbsolute(file) || path.resolve(file) !== file) return invalid();
  const { root } = path.parse(file);
  const parts = path.relative(root, file).split(path.sep).filter(Boolean);
  try {
    current = root;
    let stat = fs.lstatSync(root, { bigint: true });
    for (const part of parts) {
      if (!stat.isDirectory() || stat.isSymbolicLink()) return invalid();
      current = path.join(current, part);
      const next = fs.lstatSync(current, { bigint: true, throwIfNoEntry: false });
      if (!next) return allowMissing ? {} : undefined;
      stat = next;
    }
    if (stat.isSymbolicLink() || (directory ? !stat.isDirectory() : !stat.isFile() || stat.nlink !== 1n) || !sameProbePath(fs.realpathSync.native(file), file)) return invalid();
    return { stat };
  } catch { return invalid(); }
}

export function probeIdentity(file: string, directory: boolean): string | undefined {
  const stat = probePath(file, directory)?.stat;
  if (stat && stat.ino !== 0n) {
    return `${stat.dev}:${stat.ino}:${stat.birthtimeNs}`;
  }
}

export interface ProbeStoragePaths { app: string; area: string; ledger: string; file: string; synthetic?: string; signal?: string; common?: { root: string; sid: string } }
export type OpenCodeProbeLeg = 'control' | 'isolated';
export type ProbeAccessPhase = ({ kind: 'storage'; create: boolean; ledgerOnly?: boolean } | { kind: 'stages'; roots: readonly string[]; create?: boolean; leg?: OpenCodeProbeLeg }) & { verifyLaunch?: boolean };

export const openCodeStorageRemedy = 'Use another runtime, or choose Trusted if you want OpenCode to use your native setup. To keep Ask or Within scope, ask your Windows administrator to check the named location and make a private check location available.';
export class OpenCodeProbeLaunchRefusal extends OpenCodeProbeCleanupError {
  readonly locationReason: string;
  constructor(message: string, options?: ErrorOptions & { locationReason?: string }) {
    super(message, options);
    this.locationReason = options?.locationReason ?? message;
  }
}
export class OpenCodeProbeLedgerRefusal extends OpenCodeProbeCleanupError {
  constructor() { super('A private OpenCode probe ledger has unexpected or unverified SQLite sidecars. Nothing was sent.'); }
}
export class OpenCodeProbeStorageAccessRefusal extends Error {
  constructor(readonly discoveryAt?: string, readonly detail?: string) { super('Private probe access is required'); }
}

function launchRefusal(reason: unknown, at: string): OpenCodeProbeLaunchRefusal {
  const detail = reason === 'settings' ? `OpenCode would load external settings from “${at}”.`
    : reason === 'skills' ? `OpenCode would load external skills from “${at}”.`
    : reason === 'redirected' ? `“${at}” is a link or a redirected location that OpenCode could inspect.`
    : `Windows could not safely check OpenCode discovery at “${at}”.`;
  return new OpenCodeProbeLaunchRefusal(`Lattice Aspect blocked the OpenCode safety check before launch. ${detail} ${openCodeStorageRemedy} Nothing was sent.`, { locationReason: detail });
}

/** Non-Windows access is available only for registered fixtures. Check names without opening their contents. */
function checkStandInDiscovery(start: string, boundary: string | undefined) {
  const entry = (candidate: string, directory: boolean) => {
    let stat;
    try { stat = fs.lstatSync(candidate, { throwIfNoEntry: false }); }
    catch { throw launchRefusal('unverified', candidate); }
    if (stat?.isSymbolicLink()) throw launchRefusal('redirected', candidate);
    return directory ? stat?.isDirectory() : stat?.isFile();
  };
  const ancestors: string[] = [];
  for (let dir = start; ; dir = path.dirname(dir)) {
    ancestors.unshift(dir);
    if (dir === boundary || path.dirname(dir) === dir) break;
  }
  for (const dir of ancestors) {
    // At allocation, private directories can still be absent. Skip their as-yet nonexistent descendants.
    if (!entry(dir, true)) return;
    for (const name of CONFIG_FILES) {
      const candidate = path.join(dir, name);
      if (entry(candidate, false)) throw launchRefusal('settings', candidate);
    }
    const config = path.join(dir, '.opencode');
    if (entry(config, true)) throw launchRefusal('settings', config);
    const agents = path.join(dir, '.agents'), skills = path.join(agents, 'skills');
    if (entry(agents, true) && entry(skills, true)) throw launchRefusal('skills', skills);
  }
}

/** One helper per phase. Existing objects are checked in place and only new directories get a protected ACL. */
export async function checkProbeAccess(loc: ProbeStoragePaths, phase: ProbeAccessPhase): Promise<string[]> {
  try {
    const ledgerOnly = phase.kind === 'storage' && phase.ledgerOnly && !phase.create;
    assertOpenCodeProbeSandboxStorage(loc.synthetic, openCodeProbeSandbox?.folders, loc.common,
      [loc.app, loc.ledger, loc.file, ...(ledgerOnly ? [] : [loc.area, loc.signal]), ...(phase.kind === 'stages' ? phase.roots : [])], phase.create);
  } catch (error) { throw new OpenCodeProbeStorageAccessRefusal(undefined, (error as Error).message); }
  if (process.platform === 'win32') {
    const stdout = await invoke({ ...loc, phase });
    if (phase.kind === 'storage' && !stdout.trim()) return [];
    const result = JSON.parse(stdout);
    if (result && typeof result.launchBlocked === 'string' && typeof result.at === 'string') throw launchRefusal(result.launchBlocked, result.at);
    if (result?.ledgerBlocked === true) throw new OpenCodeProbeLedgerRefusal();
    if (result?.cleanupBlocked === true && typeof result.at === 'string') throw new OpenCodeProbeStorageAccessRefusal(undefined, `“${result.at}” was created for this attempt but could not be rolled back because it is no longer empty or accessible.`);
    if (result?.storageBlocked === true) throw new OpenCodeProbeStorageAccessRefusal(typeof result.discoveryAt === 'string' ? result.discoveryAt : undefined);
    if (result && typeof result.storageBlocked === 'string' && typeof result.at === 'string') {
      const reason = result.storageBlocked === 'owner' ? 'belongs to another Windows account'
        : result.storageBlocked === 'permissions' ? 'has incompatible Windows permissions'
        : result.storageBlocked === 'redirected' ? 'is redirected or has an unexpected file type' : 'could not be created or its Windows access could not be verified';
      throw new OpenCodeProbeStorageAccessRefusal(undefined, `“${result.at}” ${reason}`);
    }
    if (phase.kind === 'stages' && Array.isArray(result)) return result;
    throw new Error('Unexpected OpenCode probe access result');
  }
  const check = (file: string, directory: boolean) => {
    const stat = fs.lstatSync(file);
    if ((directory ? !stat.isDirectory() : !stat.isFile() || stat.nlink !== 1) || stat.uid !== process.getuid?.() || (stat.mode & 0o077) !== 0) throw new OpenCodeProbeStorageAccessRefusal();
  };
  const mkdir = (dir: string) => {
    try { fs.mkdirSync(dir, { mode: 0o700 }); } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error; }
  };
  const directory = (dir: string, create: boolean) => {
    if (create) mkdir(dir);
    if (probePath(dir, true)?.stat) check(dir, true);
    else if (!probePath(dir, true, true) || create) throw new OpenCodeProbeStorageAccessRefusal();
  };
  const branch = (dir: string, create: boolean) => {
    if (loc.common) directory(path.dirname(dir), create);
    directory(dir, create);
  };
  if (phase.kind === 'storage') {
    if (phase.verifyLaunch) checkStandInDiscovery(loc.area, loc.synthetic);
    directory(loc.app, false);
    if (!phase.ledgerOnly) branch(loc.area, false);
    branch(loc.ledger, false);
    if (loc.signal && !phase.ledgerOnly) directory(loc.signal, false);
    for (const file of phase.ledgerOnly ? [loc.file] : [loc.file, `${loc.file}-journal`]) {
      if (probePath(file, false)?.stat) check(file, false);
      else if (!probePath(file, false, true)) throw new OpenCodeProbeStorageAccessRefusal();
    }
    if (phase.create) {
      directory(loc.app, true);
      branch(loc.ledger, true);
      if (loc.signal) directory(loc.signal, true);
      branch(loc.area, true);
      try { fs.closeSync(fs.openSync(loc.file, 'wx', 0o600)); } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error; }
    }
    check(loc.file, false);
    return [];
  }
  check(loc.app, true);
  branch(loc.area, false);
  branch(loc.ledger, false);
  check(loc.area, true);
  if (phase.verifyLaunch) for (const root of phase.roots) checkStandInDiscovery(root, loc.synthetic);
  return phase.roots.filter(root => {
    try {
      if (phase.create) fs.mkdirSync(root, { mode: 0o700 });
      check(root, true);
      return true;
    } catch { return false; }
  });
}
