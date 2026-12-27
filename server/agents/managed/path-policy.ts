import childProcess from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { isInside, looksLikeSecretPath } from '../../lib/paths.js';
import { systemTool } from '../../lib/git-safety.js';

/** Folder names every agent's file tools are kept out of, wherever they are on a path: version control, the providers'
 * settings and sign-ins, and the credential folders. */
export const PROTECTED_NAMES = ['.git', '.claude', '.codex', '.ssh', '.aws', '.azure', '.config', '.kube', '.docker'] as const;
const PROTECTED = new RegExp(`(?:^|[\\\\/])(?:${PROTECTED_NAMES.map(n => n.replace('.', '\\.')).join('|')})(?:[\\\\/]|$)`, 'i');
const DEVICE = /^(?:con|prn|aux|nul|com[0-9¹²³]|lpt[0-9¹²³]) *(?:\.|$)/i;

/** Literal filesystem spelling, never a shell expression. Tools receive the resolved absolute spelling. */
export function supportedManagedPath(raw: unknown, trustedShortName = false): raw is string {
  if (typeof raw !== 'string' || !raw || raw.length > 2048 || /^[\\/]{2}|^\\|^[a-z]:(?![\\/])/i.test(raw) || process.platform === 'win32' && raw.startsWith('/')) return false;
  const body = raw.replace(/^[a-z]:[\\/]/i, '');
  if (/[:<>"|?*\p{Cc}]/u.test(body) || body.split(/[\\/]/).length > 64) return false;
  return body.split(/[\\/]/).every(s => s === '' || s === '.' || (s !== '..' && !/[. ]$/.test(s) && (trustedShortName || !/~\d(?:\.|$)/.test(s)) && !DEVICE.test(s)));
}

/** Inspect each local component before following it. A network/device junction target is refused
 * before realpath/stat or any other host access through it. */
export function localManagedPath(raw: string, allowMissing = false, hops = 0, confinedRoot?: string, trustedShortName = false): string | undefined {
  if (!supportedManagedPath(raw, trustedShortName) || !path.isAbsolute(raw) || hops > 16 || confinedRoot && !isInside(confinedRoot, raw)) return undefined;
  const parsed = path.parse(path.resolve(raw)), parts = path.relative(parsed.root, path.resolve(raw)).split(path.sep).filter(Boolean);
  let current = parsed.root;
  try {
    for (let i = 0; i < parts.length; i++) {
      current = path.join(current, parts[i]!);
      let stat: fs.Stats;
      try { stat = fs.lstatSync(current); }
      catch (error) { return allowMissing && (error as NodeJS.ErrnoException).code === 'ENOENT' ? path.join(current, ...parts.slice(i + 1)) : undefined; }
      if (stat.isSymbolicLink()) {
        const link = fs.readlinkSync(current);
        if (/^[\\/]{2}|^\\|^[a-z]:(?![\\/])/i.test(link) || process.platform === 'win32' && link.startsWith('/')) return undefined;
        const target = path.resolve(path.dirname(current), link);
        // Lexical containment precedes every target access, including apparently local mapped drives.
        if (!supportedManagedPath(target, trustedShortName) || confinedRoot && !isInside(confinedRoot, target)) return undefined;
        const resolved = localManagedPath(target, false, hops + 1, confinedRoot, trustedShortName);
        if (!resolved) return undefined;
        return localManagedPath(path.join(resolved, ...parts.slice(i + 1)), allowMissing, hops + 1, confinedRoot, trustedShortName);
      }
      if (i < parts.length - 1 && !stat.isDirectory()) return undefined;
      current = fs.realpathSync.native(current);
    }
    return current;
  } catch { return undefined; }
}

export function managedRoot(root: string, protectedRoots: readonly string[] = []): string | undefined {
  if (!supportedManagedPath(root) || !path.isAbsolute(root) || PROTECTED.test(root) || looksLikeSecretPath(root)) return undefined;
  const real = localManagedPath(root);
  // Work-location admission checks overlap before the turn. A tool's root may contain protected subfolders.
  // Resolve the root here, then check the requested target separately in canonicalManagedPath.
  if (!real || PROTECTED.test(real) || looksLikeSecretPath(real) || protectedRoots.some(p => isInside(p, real))) return undefined;
  try { return fs.lstatSync(real).isDirectory() ? real : undefined; } catch { return undefined; }
}

/** The outermost protected subfolders of an admitted workspace, by their canonical paths. */
export function nestedProtectedRoots(cwd: string, protectedRoots: readonly string[] = []): string[] {
  const nested = protectedRoots.filter(root => isInside(cwd, root) && !isInside(root, cwd)).sort((a, b) => a.length - b.length);
  const outer: string[] = [];
  for (const root of nested) if (!outer.some(parent => isInside(parent, root))) outer.push(root);
  return outer;
}

/**
 * Whether a settings folder's name keeps an agent's file tools from a path (PROTECTED_NAMES on its way: .git, .claude,
 * .codex, .ssh, .aws, .azure, .config, .kube, .docker). For a confined agent, wherever such a folder is. For one that runs
 * open (`open`: set to Trusted in Standard Local, any role since 2026-11-12, so its own commands reach these files anyway; 2026-11-11, from
 * The owner’s rule that his agents run open), only where it is a credential store itself: one of the home folder's own
 * (ownerPrivatePlaces, by its spelling and its real path). The app's other stores are protected roots, closed to every
 * agent whatever this says, and names that look like they hold credentials are refused apart from this, at every level.
 */
export function settingsFolderRefused(p: string, open = false, home = os.homedir()): boolean {
  if (!PROTECTED.test(p)) return false;
  return !open || ownerPrivatePlaces(home).some(place => isInside(place.path, p));
}
/** Whether a path as spelled names a settings folder on its way (the names settingsFolderRefused looks at). Nothing is looked up. */
export function namesSettingsFolder(p: string): boolean { return PROTECTED.test(p); }

/** Hard links cannot establish confined access; reads and writes are both denied. Approval rechecks
 * the identity, but this is not an OS defense against concurrent replacement after permission. open: the agent runs
 * open (settingsFolderRefused), so a settings folder inside the root is no reason to refuse. */
export function canonicalManagedPath(root: string, raw: unknown, protectedRoots: readonly string[] = [], open = false): string | undefined {
  if (!supportedManagedPath(raw)) return undefined;
  const realRoot = managedRoot(root, protectedRoots);
  if (!realRoot) return undefined;
  const target = path.resolve(root, raw);
  const settings = (abs: string, rel: string) => (open ? settingsFolderRefused(abs, true) : PROTECTED.test(rel));
  if (!isInside(root, target) || settings(target, path.relative(root, target)) || looksLikeSecretPath(target)) return undefined;
  const real = localManagedPath(path.resolve(realRoot, path.relative(root, target)), true, 0, realRoot);
  if (!real || !isInside(realRoot, real) || settings(real, path.relative(realRoot, real)) || looksLikeSecretPath(real) || protectedRoots.some(p => isInside(p, real))) return undefined;
  try { const stat = fs.lstatSync(real); if (stat.isFile() && stat.nlink > 1) return undefined; }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') return undefined; }
  return real;
}

export function protectedManagedSpelling(root: string) { return PROTECTED.test(root) || looksLikeSecretPath(root); }

/** A glob a search or listing may take: relative, bounded, no "..", no credential-like name, and, unless the agent runs open
 * (settingsFolderRefused: a search folder holding the home folder's credential stores is refused apart from this), no
 * settings folder's name. */
export function supportedManagedGlob(pattern: unknown, open = false): boolean {
  if (typeof pattern !== 'string' || !pattern || pattern.length > 1024 || /^[\\/]|^[a-z]:/i.test(pattern) || /[:\p{Cc}`]/u.test(pattern)) return false;
  if (pattern.split(/[\\/]/).some(s => s === '..' || /[. ]$/.test(s) || DEVICE.test(s)) || (!open && PROTECTED.test(pattern)) || looksLikeSecretPath(pattern)) return false;
  let depth = 0;
  for (const c of pattern) { if (c === '{' && ++depth > 1) return false; if (c === '}' && --depth < 0) return false; }
  if (depth !== 0) return false;
  let variants = [pattern];
  while (variants.some(value => value.includes('{'))) {
    const expanded: string[] = [];
    for (const value of variants) {
      const match = /\{([^{}]*)\}/.exec(value);
      if (!match) { expanded.push(value); continue; }
      for (const part of match[1]!.split(',')) { expanded.push(value.slice(0, match.index) + part + value.slice(match.index + match[0].length)); if (expanded.length > 64) return false; }
    }
    variants = expanded;
  }
  return variants.every(value => !/^[\\/]|^[a-z]:/i.test(value) && (open || !PROTECTED.test(value)) && !looksLikeSecretPath(value) && !value.split(/[\\/]/).some(s => s === '..' || DEVICE.test(s) || /[. ]$/.test(s)));
}

/** The first approved root a path falls in, canonical (2026-10-11): its folder, then the agent's approved additional
 * locations. A relative path resolves against the folder (roots[0]). open: canonicalManagedPath. */
export function canonicalInRoots(roots: readonly string[], raw: unknown, protectedRoots: readonly string[] = [], open = false): string | undefined {
  if (!supportedManagedPath(raw) || !roots.length) return undefined;
  const target = path.resolve(roots[0]!, raw);
  for (const root of roots) {
    if (!isInside(root, target)) continue;
    const real = canonicalManagedPath(root, target, protectedRoots, open);
    if (real) return real;
  }
  return undefined;
}

/** What can be written as a note (server/vault/types.ts NOTE_EXTS, said here so the runtimes' checks need no vault import). */
export const VAULT_NOTE_EXTS = ['.md', '.markdown', '.txt'];

/** The vault folder by its stated and its real spelling. */
export function vaultSpellings(vault: string): string[] {
  const out = [vault];
  try { const real = fs.realpathSync.native(vault); if (path.resolve(real).toLowerCase() !== path.resolve(vault).toLowerCase()) out.push(real); } catch { /* the stated spelling only */ }
  return out;
}

/**
 * Where an absolute path falls for an agent that may change the vault's notes directly (the owner, 2026-11-10): undefined when it
 * is not inside the vault folder. Otherwise 'note' (a file of a note's kind: .md, .markdown or .txt, by its path), 'folder'
 * (an existing folder), or 'excluded': the vault folder itself, anything under .obsidian, .git, .trash or any other dot-folder,
 * a dot-file, a file that is not a note, or a name that looks like it holds credentials. Every one of `paths` (the spelling
 * and the real path, as known) is placed and the strictest answer wins. A missing path is placed by its name (a new note).
 * A folder is told from a file only on a path whose every part was checked first (localManagedPath: a link to a network or
 * device target is refused before it is followed, review of 2026-11-10); a path that check refuses is placed by its name,
 * so the filesystem is never asked about it.
 */
export function vaultPlace(vault: readonly string[], paths: ReadonlyArray<string | undefined>): 'note' | 'folder' | 'excluded' | undefined {
  let answer: 'note' | 'folder' | 'excluded' | undefined;
  const rank = { note: 0, folder: 1, excluded: 2 } as const;
  for (const p of paths) {
    if (!p) continue;
    const root = vault.find(v => isInside(v, p));
    if (!root) continue;
    const parts = path.relative(root, p).split(/[\\/]/).filter(Boolean);
    let here: 'note' | 'folder' | 'excluded';
    if (!parts.length || parts.some(s => s.startsWith('.')) || looksLikeSecretPath(`/${parts.join('/')}`)) here = 'excluded';
    else {
      let dir = false;
      const checked = localManagedPath(p, true);
      if (checked) { try { dir = fs.statSync(checked).isDirectory(); } catch { dir = false; } }
      here = dir ? 'folder' : VAULT_NOTE_EXTS.includes(path.extname(parts[parts.length - 1]!).toLowerCase()) ? 'note' : 'excluded';
    }
    if (!answer || rank[here] > rank[answer]) answer = here;
  }
  return answer;
}

/** A Claude Standard Local read (2026-10-11): any ordinary local path outside the protected locations (app data and
 * code, provider settings, credentials-like names, the vault), canonical. Relative paths resolve against the folder.
 * open: the agent runs open, so a settings folder is refused only as a credential store (settingsFolderRefused). */
export function canonicalReadable(cwd: string, raw: unknown, protectedRoots: readonly string[] = [], open = false): string | undefined {
  if (!supportedManagedPath(raw)) return undefined;
  const target = path.resolve(cwd, raw);
  if (settingsFolderRefused(target, open) || looksLikeSecretPath(target)) return undefined;
  const real = localManagedPath(target, false);
  if (!real || settingsFolderRefused(real, open) || looksLikeSecretPath(real) || protectedRoots.some(p => isInside(p, real))) return undefined;
  try { const stat = fs.lstatSync(real); if (stat.isFile() && stat.nlink > 1) return undefined; } catch { return undefined; }
  return real;
}

/** A protected folder and what it is, for a refusal to name (never its contents). */
export interface ProtectedPlace { path: string; what: string }

/** The owner's provider settings and credential folders in his home folder: the names PROTECTED refuses in any path. */
export const OWNER_PRIVATE_FOLDERS = ['.claude', '.codex', '.ssh', '.aws', '.azure', '.config', '.kube', '.docker'] as const;
const PRIVATE_WHAT: Record<string, string> = { '.claude': 'Claude\'s settings and sign-in', '.codex': 'Codex\'s settings and sign-in' };
/** Those folders in the home folder, each with what it is, by its spelling and its real path (a local folder); there:
 * whether it is there now. */
export function ownerPrivatePlaces(home = os.homedir()): Array<ProtectedPlace & { there: boolean }> {
  return OWNER_PRIVATE_FOLDERS.flatMap((name): Array<ProtectedPlace & { there: boolean }> => {
    const at = path.join(home, name), what = PRIVATE_WHAT[name] ?? `your ${name} folder (settings and credentials)`;
    try { const real = fs.realpathSync.native(at); return path.resolve(real).toLowerCase() === path.resolve(at).toLowerCase() ? [{ path: at, what, there: true }] : [{ path: at, what, there: true }, { path: real, what, there: true }]; } catch { return [{ path: at, what, there: false }]; }
  });
}

const DRIVE_TABLE_MS = 60_000;
let driveTable: { at: number; map: Map<string, string> } | undefined;
/** For tests: forget the drive table read last. */
export function resetDriveTargets(): void { driveTable = undefined; }
const DRIVE_ROOT = /^[a-z]:[\\/]?$/i;

/** This PC's own addresses, as a share's host may spell them: each IPv4 address, and each IPv6 address in the form Windows
 * uses in a share's name (":" as "-", a zone "%n" as "sn", then ".ipv6-literal.net"). From the network adapters' list,
 * which asks no host anything. */
export function ownAddresses(interfaces: ReturnType<typeof os.networkInterfaces> = os.networkInterfaces()): string[] {
  const out: string[] = [];
  for (const list of Object.values(interfaces)) for (const a of list ?? []) {
    if (a.family === 'IPv4') out.push(a.address.toLowerCase());
    else {
      const literal = a.address.toLowerCase().replace(/%.*$/, '').replace(/:/g, '-'), lead = literal.startsWith('-') ? `0${literal}` : literal;
      out.push(`${lead}.ipv6-literal.net`);
      if ('scopeid' in a && a.scopeid) out.push(`${lead}s${a.scopeid}.ipv6-literal.net`);
    }
  }
  return out;
}
/**
 * Whether a share's host is this PC (third review of 2026-11-10, item 3; leftover of 2026-11-11: a share of this PC reached
 * by one of its own addresses was taken for another machine's, so a search of a drive mapped to \\<its own address>\C$ was
 * compared as spelled and let through): the loopback names, this PC's own name (as its NetBIOS name or its host name, alone
 * or with a domain after it) and any of its own addresses (ownAddresses). Spelled names only: nothing is looked up, so a
 * name some DNS points at this PC is still taken for another machine.
 */
export function ownHost(host: string, me: readonly string[] = [process.env.COMPUTERNAME ?? '', os.hostname()], addresses: readonly string[] = ownAddresses()): boolean {
  const h = host.toLowerCase(), names = me.map(n => n.toLowerCase()).filter(Boolean);
  return ['localhost', '127.0.0.1', '0--1.ipv6-literal.net'].includes(h) || /^127\.\d+\.\d+\.\d+$/.test(h) || names.includes(h.split('.')[0]!) || names.includes(h) || addresses.includes(h);
}
/**
 * What each drive letter that stands for a folder rather than a disk points at (third review of 2026-11-10, item 3): a
 * subst drive's folder, and a mapped drive's share, as a folder of this PC when the share is one of its own (its admin
 * share C$, or a share `net share` lists). Read from `subst`, `net use` and `net share`, which list what this PC holds
 * and contact no host: at most three short commands a minute, each with a time limit. Windows only; empty elsewhere and
 * when the commands cannot run. Asked only for a drive root, which nothing else resolves (localManagedPath stops at the
 * root; below it, the real path of the first folder is already the subst target's).
 */
export function driveTargets(now = Date.now()): ReadonlyMap<string, string> {
  if (process.platform !== 'win32') return new Map();
  if (driveTable && now - driveTable.at < DRIVE_TABLE_MS) return driveTable.map;
  // each by its absolute path in System32: a bare name is searched for in the service's working folder first (security
  // review 6.3, L2; lib/git-safety.ts systemTool)
  const run = (cmd: string, args: string[]) => {
    try {
      const r = childProcess.spawnSync(systemTool(`${cmd}.exe`), args, { encoding: 'utf8', timeout: 3000, windowsHide: true, env: { SystemRoot: process.env.SystemRoot ?? 'C:\\Windows', PATH: process.env.PATH ?? '', COMPUTERNAME: process.env.COMPUTERNAME ?? '' } });
      return r.status === 0 && typeof r.stdout === 'string' ? r.stdout : '';
    } catch { return ''; }
  };
  const map = new Map<string, string>();
  // subst: "X:\: => C:\Users\someone"
  for (const line of run('subst', []).split(/\r?\n/)) { const m = /^([a-z]):\\:\s*=>\s*([a-z]:\\.*?)\s*$/i.exec(line); if (m) map.set(m[1]!.toUpperCase(), m[2]!); }
  // net use: "<status> Y: \\host\share\path <network>", the columns two or more spaces apart, in the system's own words
  const mapped = new Map<string, string>();
  for (const line of run('net', ['use']).split(/\r?\n/)) { const m = /(?:^|\s)([a-z]):\s+(\\\\.+)$/i.exec(line.trimEnd()); if (m && !map.has(m[1]!.toUpperCase())) mapped.set(m[1]!.toUpperCase(), m[2]!.split(/\s{2,}/)[0]!.trim()); }
  if (mapped.size) {
    // a share of this PC: its own name for the folder it shares (net share: "<name> <folder> <remark>")
    const shares = new Map<string, string>();
    for (const line of run('net', ['share']).split(/\r?\n/)) { const m = /^(\S(?:.*?\S)?)\s{2,}([a-z]:\\.*?)(?:\s{2,}.*)?$/i.exec(line.trimEnd()); if (m) shares.set(m[1]!.toLowerCase(), m[2]!); }
    const addresses = ownAddresses();
    for (const [letter, unc] of mapped) {
      const m = /^\\\\([^\\]+)\\([^\\]+)(.*)$/.exec(unc);
      if (!m) continue;
      const [, host, share, rest] = m as unknown as [string, string, string, string];
      const folder = ownHost(host, undefined, addresses) ? (/^[a-z]\$$/i.test(share) ? `${share[0]!.toUpperCase()}:\\` : shares.get(share.toLowerCase())) : undefined;
      map.set(letter, folder ? path.join(folder, rest) : unc);
    }
  }
  driveTable = { at: now, map };
  return map;
}
/** The other spellings of a drive root that stands for a folder (driveTargets), with that folder's real path when it is one
 * of this PC's (a share of another host is compared as it is spelled, never looked up). */
function driveRootSpellings(folder: string): string[] {
  if (!DRIVE_ROOT.test(folder)) return [];
  const target = driveTargets().get(folder[0]!.toUpperCase());
  if (!target) return [];
  if (/^[\\/]{2}/.test(target)) return [target];
  try { return [target, fs.realpathSync.native(target)]; } catch { return [target]; }
}

/**
 * The protected locations a search or a listing of a folder would walk into, each once, or none (reviews of 2026-11-10).
 * A search walks everything under its folder (Claude Code's Grep and Glob pass ripgrep --hidden and leave out only
 * version-control folders, read from its bundled build), so no pattern is trusted to keep anything out: a folder that is
 * or holds one of `places` (the app's own configuration, given by their real paths, so nothing here waits on a vault on
 * another machine), or one of the owner's provider and credential folders in his home folder (so the home folder itself,
 * a drive root and every folder above them), reaches it. A drive root that stands for a folder (subst, a mapped share) is
 * looked at as that folder too. Links inside the folder are not walked: ripgrep follows none without --follow, which
 * Claude Code does not pass (ripgrep 15.1 on a temporary folder, 2026-11-10). folders: the spellings of the one folder.
 * The home folder's credential folders count whether or not they are there; those that are there are the ones named.
 */
export function searchReaches(folders: ReadonlyArray<string | undefined>, places: ReadonlyArray<string | ProtectedPlace>, home = os.homedir()): ProtectedPlace[] {
  const named = folders.filter((f): f is string => !!f);
  const spellings = [...named, ...named.flatMap(driveRootSpellings)];
  const reaches = (place: ProtectedPlace) => spellings.some(f => isInside(f, place.path));
  const own = ownerPrivatePlaces(home).filter(reaches), shown = own.some(p => p.there) ? own.filter(p => p.there) : own;
  const out: ProtectedPlace[] = [];
  for (const place of [...places.map(p => (typeof p === 'string' ? { path: p, what: 'a protected location' } : p)).filter(reaches), ...shown.map(p => ({ path: p.path, what: p.what }))]) {
    if (!out.some(o => isInside(o.path, place.path) && isInside(place.path, o.path))) out.push(place);
  }
  return out;
}

/** How a refusal names what is in a folder's way: each location as a folder and what it is, never its contents. */
export function nameProtected(held: readonly ProtectedPlace[], most = 6): string {
  const shown = held.slice(0, most).map(p => `${p.path} (${p.what})`), more = held.length - shown.length;
  const list = shown.length < 2 ? shown.join('') : `${shown.slice(0, -1).join(', ')} and ${shown[shown.length - 1]}`;
  return `${list}${more > 0 ? `, and ${more} more` : ''}`;
}
