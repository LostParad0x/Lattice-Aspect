import { execFile, execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { systemTool } from './git-safety.js';

/**
 * Who else may open the app's own folders (security review 6.3, finding M3, 2026-11-11). A folder made under a user profile
 * is the owner's alone; one made beside a checkout outside it (C:\Dev\Agentic-OS\data) inherits the drive's grants, which on
 * Windows let every signed-in account change it (Authenticated Users: Modify). Another account could then read the page key
 * or change data\config.json, which names programs the app starts as the owner.
 *  - makeOwnerOnlyFolder: a folder the app is about to create (its data folder at the first real start, config.ts
 *    loadConfig ownerOnlyData; the backups folder, scripts/release.mjs) is made with only its owner, SYSTEM and
 *    Administrators granted, as release.mjs does for each snapshot. It is empty then, so this is instant. A folder that is
 *    already there is never changed here: changing it recomputes every file below it, which on a data folder that holds
 *    worktrees can run for a long time.
 *  - folderAccessReport and folderAccessFinding: Health's one row on who else can open the data, backups and app folders,
 *    with the command that would take it back (health/checks.ts). Nothing is printed at start.
 * Identities by SID, never by name: names are translated on a Windows that is not in English. Windows only; elsewhere
 * nothing is done or reported.
 */

const SYSTEM_SID = 'S-1-5-18', ADMINISTRATORS_SID = 'S-1-5-32-544';
/** CREATOR OWNER and OWNER RIGHTS stand for the folder's owner, not for anyone else. */
const OWNER_STAND_INS = new Set(['S-1-3-0', 'S-1-3-4']);
const SID = /^S-1-\d+(?:-\d+)+$/;

let userSid: string | undefined;
/** The SID of the account the service runs as (whoami.exe, by its absolute path, once). undefined: it could not be read. */
export function currentUserSid(): string | undefined {
  if (userSid || process.platform !== 'win32') return userSid;
  try {
    const out = execFileSync(systemTool('whoami.exe'), ['/user', '/fo', 'csv', '/nh'], { encoding: 'utf8', windowsHide: true, timeout: 10_000, stdio: ['ignore', 'pipe', 'ignore'] });
    const found = /"(S-1-\d+(?:-\d+)+)"\s*$/m.exec(out.trim());
    if (found && SID.test(found[1]!)) userSid = found[1];
  } catch { /* not readable: nothing is changed */ }
  return userSid;
}

/** icacls' arguments that leave `dir` to its owner, SYSTEM and Administrators alone, inherited by everything made in it. */
export function ownerOnlyArgs(dir: string, sid: string): string[] {
  return [dir, '/inheritance:r', '/grant:r', `*${sid}:(OI)(CI)F`, `*${SYSTEM_SID}:(OI)(CI)F`, `*${ADMINISTRATORS_SID}:(OI)(CI)F`];
}

/** The command the owner can run to do the same to a folder that is already there: identities by SID only, so it reads the
 * same in PowerShell and in cmd (review of 2026-11-11: a cmd-only %USERNAME% is not expanded in PowerShell). */
export function ownerOnlyCommand(dir: string, sid: string): string {
  return `icacls "${dir}" /inheritance:r /grant:r "*${sid}:(OI)(CI)F" "*${SYSTEM_SID}:(OI)(CI)F" "*${ADMINISTRATORS_SID}:(OI)(CI)F"`;
}

/**
 * Creates `dir` (and its parents) and, when `dir` itself was not there, leaves it to its owner, SYSTEM and Administrators.
 * 'existed': it was there and is left as it is. 'restricted': made and narrowed. 'made': made, but the grants could not be
 * set (not Windows, the SID unreadable, icacls refused): `why` says which; the folder stays as made.
 */
export function makeOwnerOnlyFolder(dir: string): { state: 'existed' | 'restricted' | 'made'; why?: string } {
  if (fs.existsSync(dir)) return { state: 'existed' };
  fs.mkdirSync(dir, { recursive: true });
  if (process.platform !== 'win32') return { state: 'made', why: 'not Windows' };
  const sid = currentUserSid();
  if (!sid) return { state: 'made', why: 'this account\'s SID could not be read' };
  try {
    execFileSync(systemTool('icacls.exe'), ownerOnlyArgs(dir, sid), { windowsHide: true, timeout: 15_000, stdio: 'ignore' });
    return { state: 'restricted' };
  } catch (error) {
    return { state: 'made', why: `icacls refused (${(error as Error).message.split(/\r?\n/)[0]!.slice(0, 200)})` };
  }
}

const READ_ACL = '$ErrorActionPreference="Stop"; $acl = Get-Acl -LiteralPath $env:AOS_ACL_DIR; $rules = @($acl.GetAccessRules($true, $true, [Security.Principal.SecurityIdentifier]) | Where-Object { $_.AccessControlType -eq [Security.AccessControl.AccessControlType]::Allow } | ForEach-Object { $sid = $_.IdentityReference.Value; $name = $sid; try { $name = $_.IdentityReference.Translate([Security.Principal.NTAccount]).Value } catch {}; @{ sid = $sid; name = $name } }); ConvertTo-Json -InputObject @{ allow = $rules } -Depth 4 -Compress';

type Grant = { sid: string; name: string; inherited?: boolean; rights?: number };

/** Every identity other than this account, SYSTEM and Administrators that `dir` grants anything to, from Get-Acl. inherited:
 * every grant to it comes from a folder above (as the drive root's do), when Get-Acl said so. rights: what its grants allow
 * together (FileSystemRights as a number), when Get-Acl said so. */
export function othersFrom(allow: ReadonlyArray<{ sid: string; name?: string; inherited?: boolean; rights?: number }>, sid: string): Grant[] {
  const out = new Map<string, Grant>();
  for (const a of allow) {
    if (!SID.test(a.sid) || a.sid === sid || a.sid === SYSTEM_SID || a.sid === ADMINISTRATORS_SID || OWNER_STAND_INS.has(a.sid)) continue;
    const rights = typeof a.rights === 'number' && Number.isFinite(a.rights) ? a.rights : undefined;
    const seen = out.get(a.sid);
    if (seen) {
      if (seen.inherited !== undefined && a.inherited !== undefined) seen.inherited = seen.inherited && a.inherited;
      if (rights !== undefined) seen.rights = (seen.rights ?? 0) | rights;
      continue;
    }
    out.set(a.sid, { sid: a.sid, name: typeof a.name === 'string' && a.name ? a.name : a.sid, ...(typeof a.inherited === 'boolean' ? { inherited: a.inherited } : {}), ...(rights !== undefined ? { rights } : {}) });
  }
  return [...out.values()];
}

const FULL_CONTROL = 0x1f01ff, MODIFY = 0x1301bf, GENERIC_ALL = 0x10000000, GENERIC_WRITE = 0x40000000;
/** Write data, append data, write extended attributes, delete below, write attributes, delete, change permissions, take
 * ownership: any of them lets the holder change what is in the folder. */
const CHANGES = 0x2 | 0x4 | 0x10 | 0x40 | 0x100 | 0x10000 | 0x40000 | 0x80000;
/** What a grant allows, in the words Windows' own Security tab uses. undefined: not known. */
export function rightsWord(rights: number | undefined): 'full control' | 'modify' | 'write' | 'read' | undefined {
  if (rights === undefined) return undefined;
  if (rights & GENERIC_ALL || (rights & FULL_CONTROL) === FULL_CONTROL) return 'full control';
  if ((rights & MODIFY) === MODIFY) return 'modify';
  return rights & GENERIC_WRITE || rights & CHANGES ? 'write' : 'read';
}

/** Who else `dir` grants anything to (othersFrom), read with Windows PowerShell by its absolute path and a time limit.
 * undefined: not Windows, not there, or not readable. */
export function othersWithAccess(dir: string, timeoutMs = 15_000): Promise<Array<{ sid: string; name: string }> | undefined> {
  const sid = currentUserSid();
  if (!sid || !fs.existsSync(dir)) return Promise.resolve(undefined);
  const ps = systemTool(path.join('WindowsPowerShell', 'v1.0', 'powershell.exe'));
  return new Promise((resolve) => execFile(ps, ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', READ_ACL], { env: { SystemRoot: process.env.SystemRoot ?? 'C:\\Windows', AOS_ACL_DIR: dir }, windowsHide: true, timeout: timeoutMs, encoding: 'utf8' }, (error, stdout) => {
    if (error) return resolve(undefined);
    try {
      const parsed = JSON.parse(stdout) as { allow?: unknown };
      const allow = Array.isArray(parsed.allow) ? parsed.allow : parsed.allow && typeof parsed.allow === 'object' ? [parsed.allow] : [];
      resolve(othersFrom(allow.filter((a): a is { sid: string; name?: string } => !!a && typeof (a as { sid?: unknown }).sid === 'string'), sid));
    } catch { resolve(undefined); }
  }));
}

/** What Health's row reads (health/checks.ts "folder-access"): who else each of the app's folders grants anything to; the
 * other accounts that have signed in on this PC (a profile of their own) and can still sign in (not disabled), apart from
 * this one, Windows' WDAGUtilityAccount and Codex's sandbox accounts; and those sandbox accounts (CodexSandboxOffline,
 * CodexSandboxOnline: Codex makes them to run confined commands, they are not people), when enabled. */
export interface FolderAccessReport {
  sid: string;
  folders: Array<{ dir: string; what: string; others: Grant[] }>;
  otherAccounts: string[];
  sandboxAccounts?: string[];
}

const READ_ALL = '$ErrorActionPreference="Stop"; $folders = @(foreach ($d in ($env:AOS_ACL_DIRS -split "\\|")) { if (-not $d -or -not (Test-Path -LiteralPath $d)) { continue }; $acl = Get-Acl -LiteralPath $d; @{ dir = $d; allow = @($acl.GetAccessRules($true, $true, [Security.Principal.SecurityIdentifier]) | Where-Object { $_.AccessControlType -eq [Security.AccessControl.AccessControlType]::Allow } | ForEach-Object { $sid = $_.IdentityReference.Value; $name = $sid; try { $name = $_.IdentityReference.Translate([Security.Principal.NTAccount]).Value } catch {}; @{ sid = $sid; name = $name; inherited = $_.IsInherited; rights = [int]$_.FileSystemRights } }) } }); $profiles = @(Get-CimInstance Win32_UserProfile | Where-Object { -not $_.Special } | ForEach-Object { $n = $_.SID; try { $n = (New-Object Security.Principal.SecurityIdentifier($_.SID)).Translate([Security.Principal.NTAccount]).Value } catch {}; @{ sid = $_.SID; name = $n } }); $accounts = $null; try { $accounts = @(Get-CimInstance Win32_UserAccount -Filter "LocalAccount=True" | ForEach-Object { @{ sid = $_.SID; name = $_.Name; disabled = $_.Disabled } }) } catch {}; ConvertTo-Json -InputObject @{ folders = $folders; profiles = $profiles; accounts = $accounts } -Depth 6 -Compress';

const SANDBOX_ACCOUNT = /(^|\\)CodexSandbox/i;
const shortName = (name: string) => name.replace(/^.*\\/, '');

/** READ_ALL's output as Health's report (the seam tests use). accounts: the PC's local accounts with whether each is
 * disabled; an account that is disabled cannot sign in and is not counted, and one whose state is not known is counted as
 * before. undefined: not the output READ_ALL makes. */
export function parseFolderAccess(stdout: string, listed: ReadonlyArray<{ dir: string; what: string }>, sid: string): FolderAccessReport | undefined {
  try {
    const parsed = JSON.parse(stdout) as { folders?: unknown; profiles?: unknown; accounts?: unknown };
    const list = (v: unknown): unknown[] => (Array.isArray(v) ? v : v && typeof v === 'object' ? [v] : []);
    const folders = list(parsed.folders).flatMap((f) => {
      const r = f as { dir?: unknown; allow?: unknown };
      const at = listed.find((d) => typeof r.dir === 'string' && d.dir.toLowerCase() === r.dir.toLowerCase());
      return at ? [{ dir: at.dir, what: at.what, others: othersFrom(list(r.allow).filter((a): a is { sid: string; name?: string; inherited?: boolean; rights?: number } => !!a && typeof (a as { sid?: unknown }).sid === 'string'), sid) }] : [];
    });
    const accounts = new Map<string, { name?: string; disabled?: boolean }>();
    for (const a of list(parsed.accounts)) {
      const r = a as { sid?: unknown; name?: unknown; disabled?: unknown };
      if (typeof r.sid === 'string') accounts.set(r.sid.toUpperCase(), { ...(typeof r.name === 'string' ? { name: r.name } : {}), ...(typeof r.disabled === 'boolean' ? { disabled: r.disabled } : {}) });
    }
    const other = (s: unknown): s is string => typeof s === 'string' && s !== sid && /^S-1-5-21-/.test(s);
    const sandbox = new Map<string, string>();
    const otherAccounts = list(parsed.profiles).flatMap((p) => {
      const r = p as { sid?: unknown; name?: unknown };
      if (!other(r.sid) || accounts.get(r.sid.toUpperCase())?.disabled === true) return [];
      const name = typeof r.name === 'string' ? r.name : r.sid;
      if (SANDBOX_ACCOUNT.test(name)) { sandbox.set(r.sid.toUpperCase(), shortName(name)); return []; }
      return /(^|\\)WDAGUtilityAccount/i.test(name) ? [] : [name];
    });
    // Codex runs its confined commands as these whether or not they have a profile yet
    for (const [s, a] of accounts) if (other(s) && a.disabled !== true && a.name && SANDBOX_ACCOUNT.test(a.name) && !sandbox.has(s)) sandbox.set(s, shortName(a.name));
    return { sid, folders, otherAccounts, ...(sandbox.size ? { sandboxAccounts: [...sandbox.values()].sort() } : {}) };
  } catch { return undefined; }
}

/** One look at the folders given and at the PC's accounts (Windows PowerShell by its absolute path, one process, a time
 * limit). undefined: not Windows, or not readable. */
export function folderAccessReport(dirs: ReadonlyArray<{ dir: string; what: string }>, timeoutMs = 30_000): Promise<FolderAccessReport | undefined> {
  const sid = currentUserSid();
  const listed = dirs.filter((d) => d.dir && !/[|]/.test(d.dir) && !/^[\\/]{2}/.test(d.dir));
  if (!sid || !listed.length) return Promise.resolve(undefined);
  const ps = systemTool(path.join('WindowsPowerShell', 'v1.0', 'powershell.exe'));
  return new Promise((resolve) => execFile(ps, ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', READ_ALL], { env: { SystemRoot: process.env.SystemRoot ?? 'C:\\Windows', AOS_ACL_DIRS: listed.map((d) => d.dir).join('|') }, windowsHide: true, timeout: timeoutMs, encoding: 'utf8', maxBuffer: 1024 * 1024 }, (error, stdout) => resolve(error ? undefined : parseFolderAccess(stdout, listed, sid))));
}

/** The groups every folder outside a user folder inherits from the drive's root (Users, Authenticated Users), and the
 * sandbox group Codex makes for its own agents: open, but no other person. */
const STANDARD = new Set(['S-1-5-32-545', 'S-1-5-11']);
const standardGrant = (o: { sid: string; name: string; inherited?: boolean }) => (STANDARD.has(o.sid) && o.inherited !== false) || /(^|\\)CodexSandbox/i.test(o.name);

/**
 * Health's one row on who else can open the app's folders (review of 2026-11-11: never a warning at every start, and none
 * on an ordinary single-user PC). ok: nobody else, or only the groups every folder outside a user folder inherits on a PC
 * where no other account signs in (said, with the command, but nothing has to change). warning: anything beyond that,
 * or another account that signs in here, since it could read the data folder's keys or change the code the app runs. An
 * account that is disabled does not sign in (2026-11-12: Windows' own disabled accounts with a profile, WsiAccount for one,
 * read as a second person). When the only other accounts are Codex's sandbox accounts, the row names them for what they
 * are and says what the folders grant: a warning when that lets their confined commands change the folders, fine when it
 * only lets them read.
 */
export function folderAccessFinding(report: FolderAccessReport | undefined): { state: 'ok' | 'warning'; sentence: string; fix?: string } {
  if (!report) return { state: 'ok', sentence: 'Who else can open Lattice Aspect\'s folders is looked at only by the real service on Windows.' };
  const open = report.folders.filter((f) => f.others.length);
  if (!open.length) return { state: 'ok', sentence: 'Only your account, SYSTEM and Administrators can open Lattice Aspect\'s folders.' };
  const where = open.map((f) => `${f.what} (${f.dir})`).join(', ');
  const beyond = [...new Set(open.flatMap((f) => f.others.filter((o) => !standardGrant(o)).map((o) => (/^S-1-/.test(o.name) ? 'an account Windows has no name for' : o.name))))];
  const fix = `To limit this to your account, run this in PowerShell: ${open.map((f) => ownerOnlyCommand(f.dir, report.sid)).join(' ; ')}. For Lattice Aspect's own folder, it's safer to move the app into your user folder. Some AI tools run their agents under other Windows accounts (CodexSandboxUsers, for example), and those agents could stop working if they can't read it.`;
  const sandbox = report.sandboxAccounts ?? [];
  if (!beyond.length && !report.otherAccounts.length && !sandbox.length) return { state: 'ok', sentence: `${where} can be opened by the groups every folder outside a user folder inherits (Users, Authenticated Users). This PC has one account that signs in, yours, so nothing has to change.`, fix };
  if (!beyond.length && !report.otherAccounts.length) {
    // Only Codex's sandbox accounts beside the owner: what the folders grant the groups they are in says whether their
    // confined commands could change the app's data and code (a warning) or only read them (said, nothing to do).
    const granted = new Map<string, number | undefined>(); // by name, across the folders; undefined: not known
    for (const o of open.flatMap((f) => f.others)) {
      const name = shortName(o.name), seen = granted.has(name) ? granted.get(name) : 0;
      granted.set(name, seen === undefined || o.rights === undefined ? undefined : seen | o.rights);
    }
    const grants = [...granted].map(([name, rights]) => ({ name, word: rightsWord(rights) }));
    const changes = grants.some((g) => g.word !== 'read'); // a grant whose rights are not known is not taken to be read only
    const what = `${open.length === 1 ? 'the folder grants' : 'the folders grant'} ${grants.map((g) => (g.word ? `${g.name} (${g.word})` : g.name)).join(', ')}`;
    const accounts = `the accounts Codex's sandbox uses to run confined commands (${sandbox.join(', ')})`;
    return changes
      ? { state: 'warning', sentence: `${where} can be changed by ${accounts}, since ${what}: they are not people, but a command run as them could change Lattice Aspect's data and the code it runs as you.`, fix }
      : { state: 'ok', sentence: `${where} can be read by ${accounts}, since ${what}; they are not people, and yours is the one account that signs in on this PC.`, fix };
  }
  const who = [...beyond, ...(report.otherAccounts.length ? [`the other account${report.otherAccounts.length === 1 ? '' : 's'} that sign${report.otherAccounts.length === 1 ? 's' : ''} in here (${report.otherAccounts.join(', ')})`] : [])].join(', ');
  return { state: 'warning', sentence: `${where} can be opened by ${who}: another account could read the data folder's keys and change the code Lattice Aspect runs as you.`, fix };
}
