import fs from 'node:fs';
import path from 'node:path';
import childProcess from 'node:child_process';
import { z } from 'zod/v4';

const aclRecord = z.object({ owner: z.string(), user: z.string(), allow: z.array(z.string()) }).strict();

/** Match the existing MCP private-folder policy: only its owner and Windows SYSTEM are allowed. */
export function privateWindowsAcl(value: unknown): boolean {
  const parsed = aclRecord.safeParse(value);
  if (!parsed.success || parsed.data.owner !== parsed.data.user || !parsed.data.allow.includes(parsed.data.user)) return false;
  const permitted = new Set([parsed.data.user, 'S-1-5-18']);
  return parsed.data.allow.every(sid => permitted.has(sid));
}

/**
 * Why event support was refused, in words the owner can act on. Never a path, key, SID or user name: Node's own file
 * errors carry the path, so only their code is read. Added 2026-11-08 after a scheduled-task launch refused events for a
 * day with no reason logged (its cause: the folder lived at a path only the Claude app's package redirection could see).
 */
export function eventRefusalReason(error: unknown): string {
  const code = typeof error === 'object' && error !== null && 'code' in error ? String((error as { code: unknown }).code) : '';
  if (code === 'ENOENT' || code === 'ENOTDIR') return 'the events folder or its key file does not exist for this process (a path that only one app\'s sandbox or package redirection can see is not seen by a scheduled task).';
  if (code === 'EACCES' || code === 'EPERM') return 'this process may not read the events folder or its key file.';
  if (code === 'ETIMEDOUT') return 'the storage check did not answer in time.';
  if (code) return `a file or process error (${code}).`;
  const message = error instanceof Error ? error.message : '';
  const known = ['Events are not configured.', 'Event storage unavailable.', 'Event store unavailable.', 'Event store key mismatch.', 'Unknown event store.'];
  if (known.includes(message)) return message === 'Event storage unavailable.' ? 'the events folder or key file is not private to the owner and SYSTEM, or is not a plain file.' : message;
  return 'an unexpected error.';
}

/** Read-only ACL checks. No permissions are created or changed by the gateway. */
export function requirePrivateEventStorage(directory: string, keyFile: string): void {
  const dir = fs.statSync(directory), key = fs.lstatSync(keyFile);
  if (!dir.isDirectory() || !key.isFile() || key.size > 128 || key.nlink > 1) throw new Error('Event storage unavailable.');
  if (process.platform === 'win32') {
    const powershell = path.join(process.env.SystemRoot ?? 'C:\\Windows', 'System32/WindowsPowerShell/v1.0/powershell.exe');
    const script = '$ErrorActionPreference="Stop"; $user=[Security.Principal.WindowsIdentity]::GetCurrent().User.Value; $out=@(foreach($p in @($env:AOS_MCP_EVENT_DIR,$env:AOS_MCP_EVENT_KEY)){ $acl=Get-Acl -LiteralPath $p; $allowed=@($acl.GetAccessRules($true,$true,[Security.Principal.SecurityIdentifier]) | Where-Object {$_.AccessControlType -eq [Security.AccessControl.AccessControlType]::Allow} | ForEach-Object {$_.IdentityReference.Value}); @{owner=$acl.GetOwner([Security.Principal.SecurityIdentifier]).Value;user=$user;allow=$allowed} }); ConvertTo-Json -InputObject $out -Depth 5 -Compress';
    const output = childProcess.execFileSync(powershell, ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', script], { encoding: 'utf8', windowsHide: true, timeout: 5000, maxBuffer: 8192,
      env: { ...process.env, AOS_MCP_EVENT_DIR: directory, AOS_MCP_EVENT_KEY: keyFile }, stdio: ['ignore', 'pipe', 'pipe'] });
    const records: unknown = JSON.parse(output);
    if (!Array.isArray(records) || records.length !== 2 || !records.every(privateWindowsAcl)) throw new Error('Event storage unavailable.');
  } else {
    const uid = process.getuid?.();
    if (uid === undefined || dir.uid !== uid || key.uid !== uid || (dir.mode & 0o077) !== 0 || (key.mode & 0o077) !== 0) throw new Error('Event storage unavailable.');
  }
}
