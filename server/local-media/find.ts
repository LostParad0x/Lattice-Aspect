import fs from 'node:fs';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { isInside } from '../lib/paths.js';
import { lookAtAsync, mediaFolderProblem, samePath, type FolderRules, type FoundInstall } from './comfyui.js';
import { parseComfyVersion } from '../../shared/local-media.js';
import {
  FIND_LIMITS, cardFromNames, isBackupPath, mainFromCommandLine, orderCandidates,
  type ComfyCandidate, type FindReport, type FindSource,
} from '../../shared/local-media-find.js';

/**
 * Finding ComfyUI on this PC (2026-11-23; docs/LOCAL-MEDIA.md, "Find it, or install it"). Reading only, bounded, and it
 * runs one program: one powershell.exe (by its full path, no profile, a time limit) that lists the processes whose command
 * line holds ComfyUI\main.py or ComfyUI/main.py, the drive letters with their kind, and where Documents, Desktop and
 * Downloads are. Then, in this order:
 *   a. a ComfyUI running now: the install's folder from its command line (main.py by its full path, or ComfyUI\main.py
 *      beside the portable build's python_embeded\python.exe). The command line is read for that path only; it is never
 *      kept or shown.
 *   b. Comfy Desktop, at the places its own README and source name on Windows (github.com/Comfy-Org/desktop, read
 *      2026-11-23): its settings in %APPDATA%\ComfyUI\config.json (only `basePath` is read from it), its bundled ComfyUI in
 *      %LOCALAPPDATA%\Programs\ComfyUI\resources\ComfyUI, its Python in <basePath>\.venv\Scripts\python.exe and its logs in
 *      %APPDATA%\ComfyUI\logs. It is listed, not offered: Comfy Desktop starts that ComfyUI with its own folders (its base
 *      path for models, inputs and outputs), which a profile here cannot pass, and run from here it would write into the
 *      desktop app's own install.
 *   c. folders by name: on each fixed local drive (down to FIND_LIMITS.driveDepth) and in Documents, Desktop, Downloads and
 *      <home>\Lattice Aspect (down to userDepth), every folder whose name holds "comfy" in any case, then the install check (findInstalls' rule,
 *      comfyui.ts lookAtAsync) on it and on the folders one and two levels inside it.
 * Limits: the whole scan ends within FIND_LIMITS.timeMs (the process listing within systemMs), at most maxDirs folders are
 * listed, at most `parallel` at once. Never followed: a link or a junction (any reparse point). Never entered: a name
 * starting with "." or "$" (.git, $Recycle.Bin), node_modules, System Volume Information, a recycle bin, WindowsApps, a
 * drive's Windows, Program Files and ProgramData folders, and the places the service refuses to run ComfyUI from (the
 * Windows, Program Files and ProgramData trees by their variables, the data folder, the checkout). A removable, network or
 * optical drive is never looked at, nor a folder of the user's that is on one or is a network path. Only folder names and
 * the few files that say what an install is are read: comfyui_version.py (4 KB at most), the names in the install's folder
 * (its start scripts say its card build) and in ComfyUI's user folder (its newest log's time).
 */

const VERSION_MAX = 4096, DESKTOP_CONFIG_MAX = 64 * 1024;
/** The user's own folders looked through under the home, beside where Windows says Documents, Desktop and Downloads are:
 * Lattice Aspect is where the one-press setups put what they install (a fresh ComfyUI in Lattice Aspect\ComfyUI). */
const USER_FOLDERS = ['Documents', 'Desktop', 'Downloads', 'Lattice Aspect'];
/** Folders never entered, by name, wherever they are (lower case). */
const SKIP = new Set(['node_modules', 'system volume information', 'recycler', 'recycled', 'windowsapps']);
/** At a drive's top, also these (another Windows' own folders, whatever the variables say). */
const SKIP_TOP = new Set(['windows', 'windows.old', 'program files', 'program files (x86)', 'programdata', 'perflogs', 'recovery', 'msocache', 'config.msi']);
export const DESKTOP_WHY_NOT = 'Comfy Desktop\'s own ComfyUI: Comfy Desktop starts it with its own folders for models and outputs, which Lattice Aspect cannot pass yet, so it is listed only. Use Comfy Desktop for it, or install a portable copy here.';
export const MANUAL_WHY_NOT = 'A manual install: Lattice Aspect found no Python beside it (venv or .venv). Add it under Setup with its Python.';

/** What the one powershell.exe answers. */
export interface SystemFacts {
  drives: Array<{ name: string; type: string }>;
  processes: Array<{ pid: number; exe?: string | null; cmd: string }>;
  folders: { documents?: string | null; desktop?: string | null; downloads?: string | null };
}
export type ReadSystem = (ms: number) => Promise<SystemFacts | null>;

/** The powershell.exe script: processes by a WQL filter (ComfyUI, any one character, main.py), the drives by
 * DriveInfo (GetLogicalDrives and GetDriveType: no drive is opened), and the three folders. JSON on one line. */
export const SYSTEM_SCRIPT = [
  "$ErrorActionPreference='SilentlyContinue'",
  "$p=@(Get-CimInstance Win32_Process -Filter \"CommandLine LIKE '%ComfyUI_main.py%'\" | ForEach-Object { [pscustomobject]@{ pid=[int]$_.ProcessId; exe=$_.ExecutablePath; cmd=$_.CommandLine } })",
  '$d=@([System.IO.DriveInfo]::GetDrives() | ForEach-Object { [pscustomobject]@{ name=$_.Name; type=[string]$_.DriveType } })',
  "$k='{374DE290-123F-4565-9164-39C4925E467B}'",
  "$f=[pscustomobject]@{ documents=[Environment]::GetFolderPath('MyDocuments'); desktop=[Environment]::GetFolderPath('Desktop'); downloads=(Get-ItemProperty 'HKCU:\\Software\\Microsoft\\Windows\\CurrentVersion\\Explorer\\Shell Folders' -Name $k).$k }",
  '[pscustomobject]@{ processes=$p; drives=$d; folders=$f } | ConvertTo-Json -Compress -Depth 4',
].join('; ');

/** The answer as data, each field checked; null when it is not that shape. */
export function parseSystemFacts(stdout: string): SystemFacts | null {
  let v: unknown;
  try { v = JSON.parse(stdout.trim()); } catch { return null; }
  if (!v || typeof v !== 'object') return null;
  const o = v as Record<string, unknown>, list = (x: unknown) => (Array.isArray(x) ? x : x && typeof x === 'object' ? [x] : []);
  const str = (x: unknown, max = 32_768) => (typeof x === 'string' && x.length <= max ? x : undefined);
  const drives = list(o.drives).flatMap((d) => { const r = d as Record<string, unknown>, name = str(r.name, 8), type = str(r.type, 20); return name && type ? [{ name, type }] : []; });
  const processes = list(o.processes).flatMap((p) => { const r = p as Record<string, unknown>, cmd = str(r.cmd); return Number.isInteger(r.pid) && cmd ? [{ pid: r.pid as number, exe: str(r.exe, 400) ?? null, cmd }] : []; });
  const f = (o.folders && typeof o.folders === 'object' ? o.folders : {}) as Record<string, unknown>;
  return { drives, processes, folders: { documents: str(f.documents, 400) ?? null, desktop: str(f.desktop, 400) ?? null, downloads: str(f.downloads, 400) ?? null } };
}

/** The one program the scan runs: powershell.exe by its full path, -NoProfile -NonInteractive, a time limit, no window. */
export function defaultReadSystem(env: NodeJS.ProcessEnv = process.env): ReadSystem {
  return (ms) => new Promise((resolve) => {
    const ps = path.join(env.SystemRoot ?? env.windir ?? 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
    // its environment is the service's own, named explicitly (the one the scan was given)
    execFile(ps, ['-NoProfile', '-NonInteractive', '-Command', SYSTEM_SCRIPT], { windowsHide: true, timeout: Math.max(500, ms), maxBuffer: 1024 * 1024, env: { ...env } }, (err, stdout) => resolve(err ? null : parseSystemFacts(String(stdout))));
  });
}

type Readdir = (dir: string) => Promise<fs.Dirent[]>;

export interface FindOptions {
  dataDir: string;
  repoRoot?: string;
  env?: NodeJS.ProcessEnv;
  /** The per-user home (config.paths.home): Documents, Desktop and Downloads under it, beside where Windows says they are. */
  home?: string;
  platform?: NodeJS.Platform;
  /** The process listing, the drives and the folders (one powershell.exe). Tests give their own. */
  system?: ReadSystem;
  /** Folders to look through in place of the drives and the user's folders (tests: fixture trees). */
  roots?: Array<{ path: string; depth: number }>;
  /** The roots of the installs already added. */
  added?: readonly string[];
  limits?: Partial<typeof FIND_LIMITS>;
  now?: () => number;
  /** Tests: a slow or failing folder listing. */
  readdir?: Readdir;
}

export type FindResult = Omit<FindReport, 'state'>;

interface Item { kind: 'list' | 'hit'; dir: string; depth: number; max: number; why?: string; top?: boolean }

/** The scan. Never throws: what could not be read is a note. */
export async function findComfyInstalls(o: FindOptions): Promise<FindResult> {
  const limits = { ...FIND_LIMITS, ...o.limits }, now = o.now ?? Date.now, env = o.env ?? process.env, started = now();
  const deadline = started + limits.timeMs;
  const rules: FolderRules = { dataDir: o.dataDir, repoRoot: o.repoRoot, env, platform: o.platform };
  const readdir: Readdir = o.readdir ?? ((d) => fs.promises.readdir(d, { withFileTypes: true }));
  const notes: string[] = [], found = new Map<string, ComfyCandidate>(), seenDirs = new Set<string>(), checked = new Set<string>();
  const key = (p: string) => path.resolve(p).toLowerCase();
  let listed = 0, stopped: FindResult['stopped'], finished = false;
  const out = () => finished || !!stopped;
  const overTime = () => { if (!stopped && now() >= deadline) stopped = 'time'; return !!stopped; };
  const count = () => { if (listed >= limits.maxDirs) { stopped ??= 'count'; return false; } listed++; return true; };
  const list = async (dir: string): Promise<fs.Dirent[] | undefined> => { if (!count()) return undefined; try { return await readdir(dir); } catch { return undefined; } };
  const system = ['SystemRoot', 'windir', 'ProgramFiles', 'ProgramFiles(x86)', 'ProgramW6432', 'ProgramData'].map((k) => env[k]).filter((x): x is string => !!x);
  /** A place never entered: the service's refusals (the data folder, the checkout, the system trees). */
  const refused = (dir: string) => system.some((s) => isInside(s, dir)) || isInside(o.dataDir, dir) || (!!o.repoRoot && isInside(o.repoRoot, dir));

  // ---------------------------------------------------------------- a candidate from an install found
  const readText = async (file: string, max: number): Promise<string | undefined> => {
    try {
      const st = await fs.promises.lstat(file);
      if (!st.isFile() || st.isSymbolicLink() || st.size > max) return undefined;
      return await fs.promises.readFile(file, 'utf8');
    } catch { return undefined; }
  };
  const plainFile = async (file: string) => { try { const s = await fs.promises.lstat(file); return s.isFile() && !s.isSymbolicLink(); } catch { return false; } };
  const newestLog = async (dir: string): Promise<string | undefined> => {
    const names = await list(dir);
    let best = 0;
    for (const d of names ?? []) {
      if (!d.isFile() || !/^comfyui.*\.log$/i.test(d.name)) continue;
      try { const s = await fs.promises.lstat(path.join(dir, d.name)); if (s.isFile() && s.mtimeMs > best) best = s.mtimeMs; } catch { /* gone */ }
    }
    return best ? new Date(best).toISOString() : undefined;
  };
  const add = async (f: FoundInstall, source: FindSource, why: string, more: Partial<ComfyCandidate> = {}): Promise<void> => {
    if (finished || (stopped && source === 'folder')) return;
    const k = key(f.root), had = found.get(k);
    if (had) {
      if (!had.sources.includes(source)) had.sources.push(source);
      if (!had.why.includes(why)) had.why.push(why);
      if (more.running) Object.assign(had, { running: true, pid: more.pid });
      if (source === 'desktop') Object.assign(had, { usable: false, whyNot: DESKTOP_WHY_NOT });
      if (!had.python && more.python) Object.assign(had, { python: more.python, ...(had.whyNot === MANUAL_WHY_NOT ? { usable: true, whyNot: undefined } : {}) });
      return;
    }
    const bad = mediaFolderProblem(f.root, rules);
    if (bad) { notes.push(`A ComfyUI in ${f.root} was left out: ${bad}`); return; }
    const userDir = f.kind === 'portable' ? path.join(f.root, 'ComfyUI', 'user') : path.join(f.root, 'user');
    const [text, rootNames, logAt] = await Promise.all([
      readText(path.join(path.dirname(f.main), 'comfyui_version.py'), VERSION_MAX),
      f.kind === 'portable' ? list(f.root) : Promise.resolve(undefined),
      more.logAt ? Promise.resolve(more.logAt) : newestLog(userDir),
    ]);
    let python = f.python ?? more.python;
    if (!python && f.kind === 'manual') for (const v of ['venv', '.venv']) { const p = path.join(f.root, v, 'Scripts', 'python.exe'); if (await plainFile(p)) { python = p; break; } }
    const version = text !== undefined ? parseComfyVersion(text) : undefined, card = rootNames ? cardFromNames(rootNames.filter((d) => d.isFile()).map((d) => d.name)) : undefined;
    const desktop = source === 'desktop';
    const c: ComfyCandidate = {
      root: f.root, kind: f.kind, ...(python && f.kind === 'manual' ? { python } : {}), ...(version ? { version } : {}), ...(card ? { card } : {}),
      running: !!more.running, ...(more.pid ? { pid: more.pid } : {}), ...(logAt ? { logAt } : {}), backup: isBackupPath(f.root), why: [why], sources: [source],
      ...((o.added ?? []).some((a) => samePath(a, f.root)) ? { added: true } : {}),
      usable: !desktop && !!python, ...(desktop ? { whyNot: DESKTOP_WHY_NOT } : !python ? { whyNot: MANUAL_WHY_NOT } : {}),
    };
    if (finished) return;
    if (found.has(k)) return void (await add(f, source, why, more));
    found.set(k, c);
  };

  // ---------------------------------------------------------------- the process listing, the drives and the folders
  let answered: SystemFacts | null | undefined;
  // with roots given (tests), the processes come only from the system given, and Comfy Desktop only from the env given:
  // never this PC's own
  const reader = o.system ?? (o.roots ? undefined : defaultReadSystem(env));
  const systemP = (reader ? reader(Math.min(limits.systemMs, Math.max(0, deadline - now()))) : Promise.resolve(null)).catch(() => null).then((s) => (answered = s));
  const desktopEnv = o.roots ? o.env : env;

  // a. running now
  const runningNow = systemP.then(async (s) => {
    for (const p of s?.processes ?? []) {
      const main = mainFromCommandLine(p.cmd, p.exe);
      if (!main) continue;
      const why = `running now (PID ${p.pid})`, exe = p.exe && path.win32.basename(p.exe).toLowerCase() === 'python.exe' ? p.exe : undefined;
      const portable = await lookAtAsync(path.dirname(path.dirname(main)));
      if (portable?.kind === 'portable') { await add(portable, 'running', why, { running: true, pid: p.pid }); continue; }
      const manual = await lookAtAsync(path.dirname(main));
      if (manual) await add(manual, 'running', why, { running: true, pid: p.pid, ...(exe ? { python: exe } : {}) });
    }
  });

  // b. Comfy Desktop, at the places its own README and source name
  const desktopP = (async () => {
    if (!desktopEnv?.APPDATA || !desktopEnv.LOCALAPPDATA) return;
    const appData = path.join(desktopEnv.APPDATA, 'ComfyUI'), app = path.join(desktopEnv.LOCALAPPDATA, 'Programs', 'ComfyUI', 'resources', 'ComfyUI');
    const f = await lookAtAsync(app);
    if (!f) return;
    let basePath: string | undefined;
    const text = await readText(path.join(appData, 'config.json'), DESKTOP_CONFIG_MAX);
    try { const b = text ? (JSON.parse(text) as { basePath?: unknown }).basePath : undefined; if (typeof b === 'string' && path.win32.isAbsolute(b) && b.length <= 400) basePath = b; } catch { /* not JSON: no base path */ }
    const venv = basePath ? path.join(basePath, '.venv', 'Scripts', 'python.exe') : undefined;
    const logAt = await newestLog(path.join(appData, 'logs'));
    await add(f, 'desktop', `Comfy Desktop's own ComfyUI${basePath ? `, its base path ${basePath}` : ''}`, { ...(venv && await plainFile(venv) ? { python: venv } : {}), ...(logAt ? { logAt } : {}) });
  })().catch(() => undefined);

  // c. folders by name, one queue across every root so the shallow folders of every drive come first
  const queue: Item[] = [];
  const push = (it: Item, front = false) => { const k = `${it.kind}:${key(it.dir)}`; if (seenDirs.has(k)) return; seenDirs.add(k); if (front) queue.unshift(it); else queue.push(it); };
  const fixedLetters = new Set<string>();
  let rootsKnown = false;
  const addRoots = (s: SystemFacts | null) => {
    if (o.roots) { for (const r of o.roots) push({ kind: 'list', dir: r.path, depth: 0, max: r.depth, top: true }); rootsKnown = true; return; }
    if (s?.drives.length) {
      const skipped: string[] = [];
      for (const d of s.drives) { const letter = /^([A-Za-z]):\\?$/.exec(d.name)?.[1]?.toUpperCase(); if (!letter) continue; if (d.type === 'Fixed') fixedLetters.add(letter); else skipped.push(`${letter}: (${d.type === 'Network' ? 'a network drive' : d.type === 'Removable' ? 'removable' : d.type === 'CDRom' ? 'an optical drive' : d.type})`); }
      if (skipped.length) notes.push(`Not looked through: ${skipped.join(', ')}.`);
    } else {
      const sys = /^([A-Za-z]):/.exec(env.SystemDrive ?? 'C:')?.[1]?.toUpperCase() ?? 'C';
      fixedLetters.add(sys);
      notes.push(`Which drives are fixed could not be read, so only ${sys}: and your own folders were looked through.`);
    }
    const home = o.home;
    const users = [s?.folders.documents, s?.folders.desktop, s?.folders.downloads, ...(home ? USER_FOLDERS.map((n) => path.join(home, n)) : [])].filter((x): x is string => !!x);
    for (const u of users) { const letter = /^([A-Za-z]):\\/.exec(u)?.[1]?.toUpperCase(); if (letter && fixedLetters.has(letter)) push({ kind: 'list', dir: path.resolve(u), depth: 0, max: limits.userDepth }); }
    for (const l of [...fixedLetters].sort()) push({ kind: 'list', dir: `${l}:\\`, depth: 0, max: limits.driveDepth, top: true });
    rootsKnown = true;
  };

  const work = async (it: Item): Promise<void> => {
    if (overTime()) return;
    if (it.kind === 'hit') {
      if (refused(it.dir)) return;
      const k = key(it.dir);
      if (checked.has(k)) return;
      checked.add(k);
      const f = await lookAtAsync(it.dir);
      if (out()) return;
      if (f) { await add(f, 'folder', it.why!); return; }
      if (it.depth >= 2) return;
      const names = await list(it.dir);
      if (out()) return;
      for (const d of names ?? []) if (d.isDirectory() && !d.isSymbolicLink() && !d.name.startsWith('.') && !d.name.startsWith('$')) push({ kind: 'hit', dir: path.join(it.dir, d.name), depth: it.depth + 1, max: 2, why: it.why }, true);
      return;
    }
    const names = await list(it.dir);
    if (out()) return;
    for (const d of names ?? []) {
      if (!d.isDirectory() || d.isSymbolicLink()) continue;
      const lower = d.name.toLowerCase();
      if (d.name.startsWith('.') || d.name.startsWith('$') || SKIP.has(lower) || (it.top && SKIP_TOP.has(lower))) continue;
      const full = path.join(it.dir, d.name);
      if (refused(full)) continue;
      if (lower.includes('comfy')) { push({ kind: 'hit', dir: full, depth: 0, max: 2, why: `a folder named "${d.name}" in ${it.dir}` }, true); continue; }
      if (it.depth + 1 < it.max) push({ kind: 'list', dir: full, depth: it.depth + 1, max: it.max });
    }
  };

  await new Promise<void>((resolve) => {
    let active = 0, done = false;
    const end = () => { if (!done) { done = true; clearTimeout(timer); resolve(); } };
    const timer = setTimeout(() => { stopped ??= 'time'; end(); }, Math.max(0, deadline - now()));
    const pump = () => {
      if (done) return;
      if (overTime() || stopped) { if (!active) end(); return; }
      while (active < limits.parallel && queue.length) {
        const it = queue.shift()!;
        active++;
        void work(it).catch(() => undefined).finally(() => { active--; pump(); });
      }
      if (!active && !queue.length && rootsKnown) end();
    };
    if (o.roots) addRoots(null);
    else {
      // the user's own folders under the home first, while powershell.exe answers (only on the system drive, which is
      // always a fixed one); the drives once it has
      const sys = (env.SystemDrive ?? 'C:').slice(0, 2).toLowerCase();
      if (o.home && o.home.slice(0, 2).toLowerCase() === sys) for (const n of USER_FOLDERS) push({ kind: 'list', dir: path.resolve(path.join(o.home, n)), depth: 0, max: limits.userDepth });
      void systemP.then((s) => { addRoots(s); pump(); });
    }
    pump();
  });
  // the running and Comfy Desktop sources finish within what is left (each is a few file looks)
  let held: NodeJS.Timeout | undefined;
  await Promise.race([Promise.all([runningNow, desktopP]), new Promise((r) => { held = setTimeout(r, Math.max(0, deadline - now() + 250)); })]);
  clearTimeout(held);
  finished = true;
  if (!o.roots && !answered) notes.push('The list of running programs could not be read in time, so a ComfyUI running now may not be marked.');
  if (stopped === 'time') notes.push(`The look stopped at its ${Math.round(limits.timeMs / 1000)}-second limit; what was found by then is listed.`);
  if (stopped === 'count') notes.push(`The look stopped after listing ${limits.maxDirs.toLocaleString('en-US')} folders; what was found by then is listed.`);
  return { at: new Date(started).toISOString(), tookMs: Math.max(0, now() - started), listed, ...(stopped ? { stopped } : {}), candidates: orderCandidates([...found.values()]), notes, limits };
}
