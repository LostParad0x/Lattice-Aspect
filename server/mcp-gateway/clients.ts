import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import childProcess from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { Credentials, clientSchema, listenerId, registrySchema, hashToken, type Registry } from './security.js';
import { toolName, type ToolName } from './contracts.js';

export class RegistrySafetyError extends Error {}

function readLock(lock: string): unknown {
  if (!fs.lstatSync(lock).isFile()) throw new Error('Invalid lock.');
  const fd = fs.openSync(lock, 'r');
  try {
    const stat = fs.fstatSync(fd), bytes = Buffer.alloc(1025);
    if (!stat.isFile() || stat.size > 1024) throw new Error('Invalid lock.');
    const size = fs.readSync(fd, bytes, 0, bytes.length, 0);
    if (size > 1024) throw new Error('Invalid lock.');
    return JSON.parse(bytes.subarray(0, size).toString('utf8'));
  } finally { fs.closeSync(fd); }
}

export class RegistryLockedError extends Error {
  constructor(lock: string) {
    let detail = '';
    try {
      const value = readLock(lock);
      if (value && typeof value === 'object' && 'pid' in value && Number.isSafeInteger(value.pid) && Number(value.pid) > 0 && 'createdAt' in value && typeof value.createdAt === 'string' && /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/.test(value.createdAt) && Number.isFinite(Date.parse(value.createdAt))) detail = ` by pid ${value.pid} since ${value.createdAt}`;
    } catch { /* Missing, oversized or malformed lock metadata never becomes diagnostic output. */ }
    super(`Registry locked${detail}. Verify no issue/revoke operation owns this lock, then follow the manual stale-lock recovery in docs/MCP-GATEWAY.md. No lock was removed.`);
  }
}

function removeIfPresent(file: string) {
  try { fs.unlinkSync(file); } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
}

function ownsLock(lock: string, ownerToken: string): boolean {
  try {
    const value = readLock(lock);
    if (value && typeof value === 'object' && 'ownerToken' in value && value.ownerToken === ownerToken) return true;
  } catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false; }
  throw new RegistrySafetyError('Lock ownership cannot be verified. No lock was removed. The operation may have completed; inspect the registry before retrying and follow manual stale-lock recovery in docs/MCP-GATEWAY.md.');
}

export function requireLocalStorage(file: string): string {
  try {
    // O_EXCL can be unreliable on network filesystems. Resolve junctions and reject UNC/device paths first.
    if (file.startsWith('\\\\') || file.startsWith('//')) throw new Error();
    const directory = fs.realpathSync(path.dirname(file));
    if (directory.startsWith('\\\\') || directory.startsWith('//')) throw new Error();
    if (process.platform === 'win32') {
      // Fixed, bounded metadata query, offline owner utility only. No user text is interpolated as code.
      const powershell = path.join(process.env.SystemRoot ?? 'C:\\Windows', 'System32/WindowsPowerShell/v1.0/powershell.exe');
      const output = childProcess.execFileSync(powershell, ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', '$ErrorActionPreference="Stop"; $drive=[System.IO.DriveInfo]::new($env:AOS_MCP_VOLUME_ROOT); @{type=[int]$drive.DriveType; format=$drive.DriveFormat} | ConvertTo-Json -Compress'], { encoding: 'utf8', windowsHide: true, timeout: 5000, maxBuffer: 4096, env: { ...process.env, AOS_MCP_VOLUME_ROOT: path.parse(directory).root }, stdio: ['ignore', 'pipe', 'pipe'] });
      const drive = JSON.parse(output) as { type?: number; format?: string };
      if (![2, 3].includes(drive.type ?? -1) || !['NTFS', 'ReFS', 'FAT', 'FAT32', 'exFAT'].includes(drive.format ?? '')) throw new Error();
    } else {
      // Known Linux local filesystems only: ext, XFS, Btrfs, tmpfs, FAT and exFAT. Unknown/network fails closed.
      if (process.platform !== 'linux' || ![0xef53, 0x58465342, 0x9123683e, 0x01021994, 0x4d44, 0x2011bab0].includes(fs.statfsSync(directory).type)) throw new Error();
    }
    return path.join(directory, path.basename(file));
  } catch (error) {
    // Still a refusal: an unanswered check admits nothing. But it has not judged this disk, so it must not blame it.
    if ((error as NodeJS.ErrnoException).code === 'ETIMEDOUT') throw new RegistrySafetyError('Reliable local registry locking could not be established: the disk check did not finish within 5 seconds, so this disk was neither accepted nor rejected. Try again when the computer is less busy; see docs/MCP-GATEWAY.md. No credential update was attempted.');
    throw new RegistrySafetyError('Reliable local registry locking could not be established. Use a private directory on a supported local disk (Windows NTFS/ReFS/FAT/exFAT or Linux ext/XFS/Btrfs/tmpfs/FAT/exFAT). Network, unknown filesystems and failed volume checks are refused; see docs/MCP-GATEWAY.md. No credential update was attempted.');
  }
}

function releaseLock(lock: string, fd: number, ownerToken: string) {
  try { if (ownsLock(lock, ownerToken)) removeIfPresent(lock); }
  catch (error) {
    if (error instanceof RegistrySafetyError) throw error;
    throw new RegistrySafetyError('Registry lock cleanup failed. The operation may have completed; inspect the registry before retrying and follow manual stale-lock recovery in docs/MCP-GATEWAY.md.');
  } finally { fs.closeSync(fd); }
}

/**
 * Offline owner operation, never registered as an MCP tool. Directory ACLs are established by the owner first. rotate
 * keeps the id, scopes and listener and swaps only the hash and expiry, which retires the old key at once: for a client
 * whose id is its sender identity (send_message, team lead rights), where a new id would break its writes.
 */
export function updateClient(file: string, input: { action: 'issue'; id: string; scopes: ToolName[]; hours: number; tokenFile: string; listener?: string } | { action: 'rotate'; id: string; hours: number; tokenFile: string } | { action: 'revoke'; id: string }) {
  if (!path.isAbsolute(file) || !/^[a-z][a-z0-9-]{1,39}$/.test(input.id)) throw new Error('Invalid registry or client id.');
  const resolved = requireLocalStorage(file);
  if (input.action !== 'revoke') {
    if (!path.isAbsolute(input.tokenFile) || path.dirname(path.resolve(input.tokenFile)) !== path.dirname(path.resolve(file))) throw new Error('Invalid token-file destination.');
    input = { ...input, tokenFile: path.join(path.dirname(resolved), path.basename(input.tokenFile)) };
  }
  file = resolved;
  const lock = `${file}.lock`;
  const ownerToken = randomBytes(32).toString('hex');
  let fd: number;
  try { fd = fs.openSync(lock, 'wx', 0o600); } // Concurrent owner edits fail instead of losing a revocation.
  catch (error) { if ((error as NodeJS.ErrnoException).code === 'EEXIST') throw new RegistryLockedError(lock); throw error; }
  let temporary: string | undefined;
  try {
    fs.writeFileSync(fd, JSON.stringify({ pid: process.pid, createdAt: new Date().toISOString(), host: os.hostname(), ownerToken }) + '\n');
    fs.fsyncSync(fd);
    if (!ownsLock(lock, ownerToken)) throw new RegistrySafetyError('Registry lock disappeared before the update. Stop concurrent owner operations and follow manual stale-lock recovery in docs/MCP-GATEWAY.md.');
    const registry: Registry = fs.existsSync(file) ? new Credentials(file).read() : { version: 1, clients: [] };
    if (input.action !== 'revoke') {
      if (input.action === 'issue' && registry.clients.some(c => c.id === input.id)) throw new Error('Use a new client id for rotation.');
      if (!Number.isInteger(input.hours) || input.hours < 1 || input.hours > 720 || !path.isAbsolute(input.tokenFile) || path.dirname(path.resolve(input.tokenFile)) !== path.dirname(path.resolve(file)) || path.basename(input.tokenFile).toLowerCase() === path.basename(file).toLowerCase()) throw new Error('Invalid expiry or token-file destination.');
      const token = 'aos_mcp_' + randomBytes(32).toString('base64url'), expiresAt = new Date(Date.now() + input.hours * 3600000).toISOString();
      if (input.action === 'issue') registry.clients.push(clientSchema.parse({ id: input.id, tokenHash: hashToken(token), scopes: input.scopes, expiresAt, ...(input.listener ? { listener: input.listener } : {}) }));
      else {
        const client = registry.clients.find(c => c.id === input.id);
        // a revoked client stays revoked: rotation never brings one back
        if (!client || client.revokedAt) throw new Error('Unknown client.');
        client.tokenHash = hashToken(token); client.expiresAt = expiresAt;
      }
      registrySchema.parse(registry);
      // Exclusive creation; raw token is never printed or stored in the registry. If registry persistence fails,
      // this orphan token remains inert, and a fresh destination is required on retry.
      fs.writeFileSync(input.tokenFile, token + '\n', { flag: 'wx', mode: 0o600 });
    } else {
      const client = registry.clients.find(c => c.id === input.id);
      if (!client) throw new Error('Unknown client.');
      client.revokedAt ??= new Date().toISOString();
    }
    const safe = registrySchema.parse(registry);
    const destination = `${file}.${randomUUID()}.tmp`;
    const target = fs.openSync(destination, 'wx', 0o600); temporary = destination;
    try { fs.writeFileSync(target, JSON.stringify(safe, null, 2) + '\n'); fs.fsyncSync(target); } finally { fs.closeSync(target); }
    if (!ownsLock(lock, ownerToken)) throw new RegistrySafetyError('Registry lock disappeared before persistence. Stop concurrent owner operations and follow manual stale-lock recovery in docs/MCP-GATEWAY.md.');
    fs.renameSync(temporary, file); temporary = undefined;
  } finally {
    try { if (temporary) removeIfPresent(temporary); }
    finally { releaseLock(lock, fd, ownerToken); }
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const [action, id, scopes, hours, tokenFile, listener] = process.argv.slice(2);
    const file = process.env.AOS_MCP_CLIENTS_FILE;
    if (!file || !id) throw new Error('Missing arguments.');
    // an optional sixth argument binds the credential to one remote listener (remote.ts); without it, local only
    if (action === 'issue' && scopes && hours && tokenFile) updateClient(file, { action, id, scopes: scopes.split(',').map(s => toolName.parse(s)), hours: Number(hours), tokenFile, ...(listener ? { listener: listenerId.parse(listener) } : {}) });
    // rotate takes <hours> <token file>, in the places issue has <scopes> <hours>
    else if (action === 'rotate' && scopes && hours) updateClient(file, { action, id, hours: Number(scopes), tokenFile: hours });
    else if (action === 'revoke') updateClient(file, { action, id });
    else throw new Error('Invalid action.');
    process.stderr.write('MCP client registry updated. No secret was printed.\n');
  } catch (error) {
    process.stderr.write(error instanceof RegistryLockedError || error instanceof RegistrySafetyError ? error.message + '\n' : 'MCP credential operation refused. See docs/MCP-GATEWAY.md for arguments, private-directory setup and rotation.\n');
    process.exitCode = 1;
  }
}
