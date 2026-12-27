import childProcess from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { AppContext } from '../app.js';
import { pickerNameProblem, type PickerCrumb, type PickerKind, type PickerListing, type PickerPlace } from '../../shared/setup-picker.js';
import { isInside } from '../lib/paths.js';
import { coded } from '../lib/http.js';
import { systemTool } from '../lib/git-safety.js';
import { driveTargets, localManagedPath, protectedManagedSpelling, supportedManagedPath } from '../agents/managed/path-policy.js';
import { gitInstallFolders, installedGit } from './picked-git.js';
import { rootPlaces } from '../projects/roots.js';
import { sourceCheckoutRoot } from '../lib/source-checkout.js';

type Settings = Pick<AppContext['config'], 'roots' | 'appRoot' | 'dataDir' | 'indexesDir' | 'vaultPath' | 'paths'>;
export interface PickerOptions { initial?: string; showSystem?: boolean; drives?: readonly string[] }

const refused = () => coded('Choose a location on a local drive offered by Browse.', 'FORBIDDEN');
const samePath = (a: string, b: string) => path.relative(a, b) === '';
const keyOf = (p: string) => (process.platform === 'win32' ? path.resolve(p).toLowerCase() : path.resolve(p));

/** Windows system folders hidden from listings by default at drive roots (the owner, 2026-11-28). */
const SYSTEM_DRIVE_FOLDERS = new Set([
  'windows', 'windows.old', 'programdata', 'system volume information', 'recovery',
  'perflogs', 'config.msi', 'msocache', 'boot', 'documents and settings', 'onedrivetemp',
]);
/** Windows hidden folders inside the user's home folder hidden by default from listings. */
const SYSTEM_HOME_FOLDERS = new Set(['appdata']);

/** Tool session and credential stores under AppData that are always hidden and refused. */
const ROAMING_PRIVATE = [
  'Claude', 'Cursor', 'Code', 'OpenAI', 'Anthropic', 'GitHub CLI', 'gcloud',
  path.join('Mozilla', 'Firefox'),
  path.join('Microsoft', 'Credentials'), path.join('Microsoft', 'Protect'),
  path.join('Microsoft', 'Vault'), path.join('Microsoft', 'Crypto'),
];
const LOCAL_PRIVATE = [
  'Claude', 'AnthropicClaude', 'Cursor', 'Packages',
  path.join('Google', 'Chrome', 'User Data'),
  path.join('Microsoft', 'Edge', 'User Data'),
  path.join('BraveSoftware', 'Brave-Browser', 'User Data'),
  path.join('Microsoft', 'Credentials'), path.join('Microsoft', 'Vault'),
];

const DRIVE_CACHE_MS = 60_000;
let cachedDrives: { at: number; list: string[] } | undefined;
/** For tests: forget the cached local fixed drive list. */
export function resetPickerDrives(): void { cachedDrives = undefined; }

function toolPrivateStores(home: string): string[] {
  const roamingBases = new Set([path.join(home, 'AppData', 'Roaming')]);
  const localBases = new Set([path.join(home, 'AppData', 'Local')]);
  if (process.env.APPDATA && path.isAbsolute(process.env.APPDATA)) roamingBases.add(process.env.APPDATA);
  if (process.env.LOCALAPPDATA && path.isAbsolute(process.env.LOCALAPPDATA)) localBases.add(process.env.LOCALAPPDATA);
  const out: string[] = [];
  for (const base of roamingBases) for (const rel of ROAMING_PRIVATE) out.push(path.join(base, rel));
  for (const base of localBases) for (const rel of LOCAL_PRIVATE) out.push(path.join(base, rel));
  return out;
}

function hasDotSegment(p: string): boolean {
  const resolved = path.resolve(p);
  const rel = path.relative(path.parse(resolved).root, resolved);
  return rel ? rel.split(path.sep).some(part => part.startsWith('.')) : false;
}

function privateLocation(config: Settings, p: string): boolean {
  const home = config.paths?.home ?? os.homedir();
  if (protectedManagedSpelling(p) || hasDotSegment(p)) return true;
  if (isInside(config.appRoot, p) && !sourceCheckoutRoot(config.appRoot)) return true;
  const stores = [...rootPlaces(config, home).stores, ...toolPrivateStores(home)];
  return stores.some(store => isInside(store, p));
}

function isSystemFolder(parentDir: string, entryName: string, home: string): boolean {
  const lower = entryName.toLowerCase();
  const atRoot = samePath(path.dirname(parentDir), parentDir);
  if (atRoot) return lower.startsWith('$') || SYSTEM_DRIVE_FOLDERS.has(lower);
  if (samePath(parentDir, home)) return SYSTEM_HOME_FOLDERS.has(lower);
  return false;
}

/** Walk every component from the volume root; refuse any symlink or junction pointing elsewhere. */
function noLinkComponents(resolved: string): boolean {
  const parsed = path.parse(resolved);
  const parts = path.relative(parsed.root, resolved).split(path.sep).filter(Boolean);
  let cur = parsed.root;
  const tmpPrefix = process.platform !== 'win32' ? path.resolve(os.tmpdir()) : undefined;
  for (const part of parts) {
    cur = path.join(cur, part);
    try {
      const st = fs.lstatSync(cur);
      if (st.isSymbolicLink()) {
        if (tmpPrefix && isInside(cur, tmpPrefix)) continue;
        return false;
      }
    } catch { return false; }
  }
  return true;
}

/** Local fixed drives on this PC (no network/mapped shares, no drive opened). */
function readLocalFixedDrives(config: Settings, opts?: PickerOptions): string[] {
  if (process.platform !== 'win32') return ['/'];
  const targets = driveTargets();
  const allowedDrive = (raw: string): string | undefined => {
    const clean = raw.trim();
    if (!/^[a-z]:[\\/]?$/i.test(clean)) return undefined;
    const letter = clean[0]!.toUpperCase();
    const root = `${letter}:\\`;
    const mapped = targets.get(letter);
    if (mapped && (/^[\\/]{2}/.test(mapped) || privateLocation(config, mapped))) return undefined;
    return root;
  };
  if (opts?.drives) {
    const seen = new Set<string>();
    for (const raw of opts.drives) { const d = allowedDrive(raw); if (d) seen.add(d); }
    return [...seen].sort();
  }
  const now = Date.now();
  if (!cachedDrives || now - cachedDrives.at >= DRIVE_CACHE_MS) {
    const found: string[] = [];
    try {
      const ps = systemTool(path.join('WindowsPowerShell', 'v1.0', 'powershell.exe'));
      const cmd = "$ErrorActionPreference='SilentlyContinue'; @([IO.DriveInfo]::GetDrives() | Where-Object { $_.DriveType -eq 'Fixed' } | ForEach-Object { $_.Name }) | ConvertTo-Json -Compress";
      const r = childProcess.spawnSync(ps, ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', cmd], {
        encoding: 'utf8', timeout: 4000, windowsHide: true,
        env: { SystemRoot: process.env.SystemRoot ?? 'C:\\Windows', PATH: process.env.PATH ?? '' },
      });
      if (r.status === 0 && r.stdout.trim()) {
        const parsed: unknown = JSON.parse(r.stdout.trim());
        const items = Array.isArray(parsed) ? parsed : typeof parsed === 'string' ? [parsed] : [];
        for (const item of items) if (typeof item === 'string' && /^[a-z]:[\\/]?$/i.test(item)) found.push(`${item[0]!.toUpperCase()}:\\`);
      }
    } catch { /* fall back below to known local volume letters */ }
    if (!found.length) {
      const home = config.paths?.home ?? os.homedir();
      const fallbacks = [...config.roots, home, process.env.SystemDrive ? `${process.env.SystemDrive}\\` : 'C:\\'];
      for (const p of fallbacks) {
        if (!p || !path.isAbsolute(p)) continue;
        const root = path.parse(path.resolve(p)).root;
        if (/^[a-z]:\\$/i.test(root)) found.push(`${root[0]!.toUpperCase()}:\\`);
      }
    }
    cachedDrives = { at: now, list: [...new Set(found)].sort() };
  }
  return cachedDrives.list.flatMap(d => { const ok = allowedDrive(d); return ok ? [ok] : []; });
}

function existingRealDir(config: Settings, raw: string, drives: readonly string[], kind: PickerKind): string | undefined {
  if (!raw || !supportedManagedPath(raw) || !path.isAbsolute(raw) || privateLocation(config, raw)) return undefined;
  const resolved = path.resolve(raw);
  if (!noLinkComponents(resolved)) return undefined;
  const confined = kind === 'git' ? raw : drives.find(d => isInside(d, resolved));
  if (!confined) return undefined;
  const real = localManagedPath(resolved, false, 0, confined);
  if (!real || (kind === 'git' && !samePath(raw, real)) || privateLocation(config, real)) return undefined;
  try { return fs.statSync(real).isDirectory() ? real : undefined; } catch { return undefined; }
}

function pickerRoots(config: Settings, kind: PickerKind, opts?: PickerOptions): string[] {
  if (kind === 'git') {
    const roots = new Set<string>();
    for (const raw of gitInstallFolders()) {
      const real = existingRealDir(config, raw, [], 'git');
      if (real) roots.add(real);
    }
    return [...roots];
  }
  return readLocalFixedDrives(config, opts);
}

function pickerPlaces(config: Settings, kind: PickerKind, drives: readonly string[]): PickerPlace[] {
  if (kind === 'git') {
    return pickerRoots(config, 'git').map(p => ({ label: p, path: p, group: 'project' as const }));
  }
  const home = config.paths?.home ?? os.homedir();
  const seen = new Set<string>();
  const out: PickerPlace[] = [];
  const add = (raw: string | undefined | null, group: PickerPlace['group'], customLabel?: string) => {
    if (!raw) return;
    const real = existingRealDir(config, raw, drives, 'folder');
    if (!real) return;
    const k = keyOf(real);
    if (seen.has(k)) return;
    seen.add(k);
    out.push({ label: customLabel ?? (path.basename(real) || real), path: real, group });
  };
  for (const r of config.roots) add(r, 'project');
  if (config.vaultPath) add(config.vaultPath, 'project');
  for (const name of ['Documents', 'Downloads', 'Desktop'] as const) add(path.join(home, name), 'quick', name);
  for (const d of drives) add(d, 'drive', d);
  // Disambiguate project places that share a basename.
  const counts = new Map<string, number>();
  for (const p of out) if (p.group === 'project') counts.set(p.label.toLowerCase(), (counts.get(p.label.toLowerCase()) ?? 0) + 1);
  for (const p of out) if (p.group === 'project' && (counts.get(p.label.toLowerCase()) ?? 0) > 1) p.label = p.path;
  return out;
}

function buildBreadcrumbs(current: string): PickerCrumb[] {
  const parsed = path.parse(current);
  const crumbs: PickerCrumb[] = [{ label: parsed.root, path: parsed.root }];
  const parts = path.relative(parsed.root, current).split(path.sep).filter(Boolean);
  let acc = parsed.root;
  for (const part of parts) {
    acc = path.join(acc, part);
    crumbs.push({ label: part, path: acc });
  }
  return crumbs;
}

function scoped(config: Settings, roots: readonly string[], kind: PickerKind, input: string): string {
  if (!supportedManagedPath(input) || !path.isAbsolute(input) || protectedManagedSpelling(input)) throw refused();
  const resolved = path.resolve(input);
  const root = roots.find(p => isInside(p, resolved));
  if (!root || !noLinkComponents(resolved)) throw refused();
  const real = localManagedPath(resolved, false, 0, root);
  if (!real || privateLocation(config, real) || hasDotSegment(real)) throw refused();
  if (kind === 'folder' && process.platform === 'win32') {
    const letter = path.parse(real).root[0]?.toUpperCase();
    const mapped = letter ? driveTargets().get(letter) : undefined;
    if (mapped && (/^[\\/]{2}/.test(mapped) || privateLocation(config, mapped))) throw refused();
  }
  return real;
}

export function pickedGit(config: Settings, input: string): string {
  const file = scoped(config, pickerRoots(config, 'git'), 'git', input);
  if (!samePath(input, file)) throw refused();
  return installedGit(file);
}

export function pickerChild(config: Settings, parent: string, name: string, opts?: PickerOptions): string {
  const problem = pickerNameProblem(name);
  if (problem) throw coded(problem, 'BAD_REQUEST');
  const dir = scoped(config, pickerRoots(config, 'folder', opts), 'folder', parent);
  const child = path.join(dir, name);
  if (!fs.statSync(dir).isDirectory() || !supportedManagedPath(child) || privateLocation(config, child)) throw refused();
  if (fs.lstatSync(child, { throwIfNoEntry: false })) throw coded('That name already exists. Choose a new folder name.', 'CONFLICT');
  return child;
}

export function createPickerFolder(config: Settings, parent: string, name: string, opts?: PickerOptions) {
  const child = pickerChild(config, parent, name, opts);
  try { fs.mkdirSync(child); } catch { throw coded('The new folder could not be created. Check the parent and choose an unused name.', 'CONFLICT'); }
  return { path: child };
}

function resolveStartFolder(config: Settings, roots: readonly string[], places: readonly PickerPlace[], initial?: string): string | undefined {
  if (initial && initial.trim()) {
    let probe = initial.trim();
    if (supportedManagedPath(probe) && path.isAbsolute(probe)) {
      probe = path.resolve(probe);
      for (let i = 0; i < 64; i++) {
        const hit = existingRealDir(config, probe, roots, 'folder');
        if (hit) return hit;
        const up = path.dirname(probe);
        if (samePath(up, probe)) break;
        probe = up;
      }
    }
  }
  return places[0]?.path;
}

const ENTRY_LIMIT = 200, SCAN_LIMIT = 1000, TIME_LIMIT_MS = 2000;
let openListings = 0;

export async function pickerListing(config: Settings, kind: PickerKind, input?: string, opts?: PickerOptions): Promise<PickerListing> {
  const roots = pickerRoots(config, kind, opts);
  const places = pickerPlaces(config, kind, roots);
  let target = input;
  if (!target && opts?.initial !== undefined) {
    if (kind === 'folder') target = resolveStartFolder(config, roots, places, opts.initial);
    else if (roots.length === 1) target = roots[0];
  }
  if (!target) {
    const entries = kind === 'git' ? roots.map(p => ({ path: p, name: p })) : places.map(p => ({ path: p.path, name: p.path }));
    return { entries, places };
  }
  const current = scoped(config, roots, kind, target);
  const up = path.dirname(current);
  const parent = kind === 'git'
    ? (roots.some(p => isInside(p, up)) ? up : '')
    : (samePath(up, current) ? undefined : up);
  const home = config.paths?.home ?? os.homedir();
  const showSystem = !!opts?.showSystem;
  const breadcrumbs = buildBreadcrumbs(current);
  const entries: PickerListing['entries'] = [];
  let hiddenSystem = 0;
  let finished = false, timer: ReturnType<typeof setTimeout> | undefined;
  const result = (limited = false): PickerListing => ({
    current,
    ...(parent !== undefined ? { parent } : {}),
    entries: [...entries].sort((a, b) => a.name.localeCompare(b.name)),
    places,
    breadcrumbs,
    ...(hiddenSystem ? { hiddenSystem } : {}),
    ...(limited ? { limited: true } : {}),
  });
  if (openListings >= 8) throw coded('Too many folders are still being read. Try Browse again shortly.', 'UNAVAILABLE');
  const read = async () => {
    const dir = await fs.promises.opendir(current);
    try {
      let scanned = 0;
      while (!finished) {
        const entry = await dir.read();
        if (!entry) return result();
        if (++scanned > SCAN_LIMIT) return result(true);
        if (entry.isSymbolicLink()) continue;
        const file = kind === 'git' && entry.isFile() && entry.name.toLowerCase() === 'git.exe';
        if ((!entry.isDirectory() && !file) || entry.name.startsWith('.')) continue;
        const child = path.join(current, entry.name);
        if (privateLocation(config, child)) continue;
        if (kind === 'folder' && !showSystem && isSystemFolder(current, entry.name, home)) { hiddenSystem++; continue; }
        if (file) { try { installedGit(child); } catch { continue; } }
        if (entries.length >= ENTRY_LIMIT) return result(true);
        entries.push({ name: entry.name, path: child, ...(file ? { file: true } : {}) });
      }
      return result(true);
    } finally { await dir.close(); }
  };
  try {
    const deadline = new Promise<PickerListing>(resolve => { timer = setTimeout(() => { finished = true; resolve(result(true)); }, TIME_LIMIT_MS); });
    openListings++;
    return await Promise.race([read().finally(() => { openListings--; }), deadline]);
  } catch { throw coded('This folder could not be listed. It may have moved or access may be restricted.', 'UNAVAILABLE'); }
  finally { finished = true; clearTimeout(timer); }
}
