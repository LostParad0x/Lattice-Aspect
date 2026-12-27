import type { ComfyKind } from './local-media.js';
import type { GpuFact } from './local-hardware.js';
import type { DownloadView } from './local-models.js';
import type { InstallStep, InstallStepState } from './local-engines.js';
import { windowsNameProblem } from './local-engines.js';

/**
 * Finding ComfyUI on this PC, and installing a fresh copy (2026-11-23; docs/LOCAL-MEDIA.md, "Find it, or install it"). The
 * owner, looking at Setup's Add a folder form: "need this info. I want the app to scan the system and find it or offer to
 * download it in the future". The standing direction of the day before: one click for a new user, who never has to know a
 * folder path or what a portable build is.
 *
 * Pure: the scan (server/local-media/find.ts) and the install (server/local-media/comfy-install.ts) use these, and so do
 * the panels' tests.
 */

// ------------------------------------------------------------------------------------------------------------ the scan

/** Where a candidate was found. */
export type FindSource = 'running' | 'desktop' | 'folder';
/** Which card build an install looks like, from the start scripts in its folder (run_amd_gpu.bat and the rest). */
export type CardBuild = 'amd' | 'nvidia' | 'intel' | 'cpu';

/** The scan's limits, stated and tested (server/local-media/find.ts uses these unless a test names others). */
export const FIND_LIMITS = Object.freeze({
  /** The whole scan, the process listing included, ends within this. */
  timeMs: 6_000,
  /** The process listing (one powershell.exe) ends within this. */
  systemMs: 4_000,
  /** At most this many folders are listed (each readdir counts once). */
  maxDirs: 20_000,
  /** On a drive, folder names are looked at down to this depth (the drive's own folders are depth 1). */
  driveDepth: 4,
  /** In Documents, Desktop and Downloads, down to this depth. */
  userDepth: 3,
  /** At most this many folders are listed at once. */
  parallel: 8,
});

/** One ComfyUI the scan found, with why. */
export interface ComfyCandidate {
  /** Where it runs from: the portable build's folder, or the manual install's own. Use this one sends it as the form's folder. */
  root: string;
  kind: ComfyKind;
  /** The Python Use this one sends for a manual install, when one was found beside it or running it. */
  python?: string;
  /** From comfyui_version.py, read as text. */
  version?: string;
  card?: CardBuild;
  running: boolean;
  pid?: number;
  /** Its newest log's time (ComfyUI's own user folder), when it has one. */
  logAt?: string;
  /** A folder on its path has "backup" in its name: listed last, never the main offer. */
  backup: boolean;
  /** Why it was found, in plain words, one line each. */
  why: string[];
  sources: FindSource[];
  /** It is an install already added. */
  added?: boolean;
  /** Whether Use this one can add it, or why not. */
  usable: boolean;
  whyNot?: string;
}

export interface FindReport {
  /** never: no scan has run in this run of the service. */
  state: 'never' | 'scanning' | 'done';
  at?: string;
  tookMs?: number;
  /** How many folders were listed. */
  listed?: number;
  /** A limit ended the scan early. */
  stopped?: 'time' | 'count';
  candidates: ComfyCandidate[];
  /** What was left out or could not be read, in a sentence each. */
  notes: string[];
  limits: typeof FIND_LIMITS;
}

export const FIND_WHAT = 'The search only reads folder names and the few files that show what a ComfyUI folder holds. It doesn’t start or change anything.';

/** A folder on the path has "backup" in its name (E:\F-Drive-Backup\…, D:\Backups\…). */
export const isBackupPath = (p: string): boolean => p.split(/[\\/]+/).some(seg => /backup/i.test(seg));

/** The card build a portable build's start scripts name (run_amd_gpu.bat, run_nvidia_gpu.bat, run_intel_gpu.bat; only
 * run_cpu.bat: the processor). undefined when they say nothing. */
export function cardFromNames(names: readonly string[]): CardBuild | undefined {
  const bats = names.map(n => n.toLowerCase()).filter(n => n.endsWith('.bat'));
  if (bats.some(n => n.startsWith('run_amd'))) return 'amd';
  if (bats.some(n => n.startsWith('run_nvidia'))) return 'nvidia';
  if (bats.some(n => n.startsWith('run_intel'))) return 'intel';
  if (bats.some(n => n.startsWith('run_cpu'))) return 'cpu';
  return undefined;
}
export const CARD_WORDS: Record<CardBuild, string> = { amd: 'the AMD build', nvidia: 'the NVIDIA build', intel: 'the Intel build', cpu: 'the processor-only build' };

/**
 * The order: running now first, then the most recently used (the newest log), then the rest as found; a backup copy last
 * whatever it is. Installs already added come after those that can be added. Stable for equal keys.
 */
export function orderCandidates(list: readonly ComfyCandidate[]): ComfyCandidate[] {
  const t = (c: ComfyCandidate) => (c.logAt ? Date.parse(c.logAt) || 0 : 0);
  return list.map((c, i) => ({ c, i })).sort((a, b) =>
    Number(a.c.backup) - Number(b.c.backup) || Number(!!a.c.added) - Number(!!b.c.added) || Number(b.c.running) - Number(a.c.running) || t(b.c) - t(a.c) || a.i - b.i,
  ).map(x => x.c);
}

/** The main offer: the first that can be added and is not a backup copy. A backup copy is never preselected. */
export const mainOffer = (r: Pick<FindReport, 'candidates'> | undefined): ComfyCandidate | undefined => r?.candidates.find(c => c.usable && !c.added && !c.backup);

/** "ComfyUI 0.42.1" */
export const candidateName = (c: Pick<ComfyCandidate, 'version'>): string => `ComfyUI${c.version ? ` ${c.version}` : ''}`;

/** A path cut in its middle for a line ("F:\Local AI\Comfy AMD\…\ComfyUI_windows_portable"); the whole is its title. */
export function shortPath(p: string, max = 64): string {
  if (p.length <= max) return p;
  const parts = p.split('\\');
  if (parts.length < 4) return `${p.slice(0, max - 1)}…`;
  const last = parts[parts.length - 1]!;
  let head = parts[0]!;
  for (let i = 1; i < parts.length - 1; i++) { if (`${head}\\${parts[i]}\\…\\${last}`.length > max) break; head = `${head}\\${parts[i]}`; }
  return `${head}\\…\\${last}`;
}

/** What one line says about a candidate: "running now", "last used 3 days ago" is the page's; here the plain facts. */
export function candidateFacts(c: ComfyCandidate): string[] {
  return [c.kind === 'portable' ? 'portable build' : 'manual install', ...(c.card ? [CARD_WORDS[c.card]] : []), ...(c.running ? [`running now${c.pid ? ` (PID ${c.pid})` : ''}`] : []), ...(c.backup ? ['looks like a backup copy'] : []), ...(c.added ? ['already added'] : [])];
}

/**
 * The install's folder from a running ComfyUI's command line and its program: main.py by its full path when the command
 * line names it so, or ComfyUI\main.py beside the portable build's python_embeded\python.exe when it names it relatively
 * (the portable build's own start line: `python_embeded\python.exe -s ComfyUI\main.py`). The command line is read for this
 * only; it is never kept or shown.
 */
export function mainFromCommandLine(cmd: string, exe?: string | null): string | undefined {
  const m = /(?:^|[\s"'=])((?:[A-Za-z]:[\\/])?[^\s"'=]*?ComfyUI[\\/]main\.py)(?=$|[\s"'])/i.exec(cmd) ?? /"((?:[A-Za-z]:[\\/])[^"]*?ComfyUI[\\/]main\.py)"/i.exec(cmd);
  if (!m) return undefined;
  const found = m[1]!.replace(/\//g, '\\');
  if (/^[A-Za-z]:\\/.test(found)) return found;
  // relative: only the portable build's own layout can be told, from its program's place
  const program = exe ?? /^\s*"([^"]+)"|^\s*(\S+)/.exec(cmd)?.slice(1).find(Boolean);
  if (!program || !/^[A-Za-z]:\\/.test(program.replace(/\//g, '\\'))) return undefined;
  const parts = program.replace(/\//g, '\\').split('\\');
  if (parts.length < 3 || parts[parts.length - 1]!.toLowerCase() !== 'python.exe' || parts[parts.length - 2]!.toLowerCase() !== 'python_embeded') return undefined;
  return [...parts.slice(0, -2), ...found.replace(/^\.\\/, '').split('\\')].join('\\');
}

// ------------------------------------------------------------------------------------------------------------ the install

/** The card the install is for: AMD or NVIDIA, never the processor's own graphics; with both, the one with more memory. */
export type CardChoice = { vendor: 'amd' | 'nvidia'; name: string; memoryBytes: number | null; engine: 'comfyui-portable-amd' | 'comfyui-portable-nvidia' } | { none: string };
export const NO_CARD_TEXT = 'ComfyUI needs an AMD or NVIDIA graphics card, and none was found on this PC, so there is nothing to install for it.';

export function chooseComfyCard(gpus: readonly Pick<GpuFact, 'vendor' | 'name' | 'integrated' | 'dedicatedTotalBytes'>[] | undefined | null): CardChoice {
  const fit = (gpus ?? []).filter(g => (g.vendor === 'amd' || g.vendor === 'nvidia') && g.integrated.value !== true);
  if (!fit.length) return { none: NO_CARD_TEXT };
  const mem = (g: (typeof fit)[number]) => g.dedicatedTotalBytes.value ?? 0;
  const best = fit.reduce((a, b) => (mem(b) > mem(a) ? b : a));
  const vendor = best.vendor as 'amd' | 'nvidia';
  return { vendor, name: best.name, memoryBytes: best.dedicatedTotalBytes.value ?? null, engine: vendor === 'amd' ? 'comfyui-portable-amd' : 'comfyui-portable-nvidia' };
}

/** The limits of a ComfyUI install's archive and what it unpacks (the AMD build 0.46.0 lists 75,245 entries, 5.9 GiB). */
export const COMFY_ARCHIVE = Object.freeze({
  maxEntries: 200_000,
  maxUnpackedBytes: 40 * 1024 ** 3,
  /** The room asked for beyond the download before the archive is listed, as an estimate: this many times its size. */
  estimateFactor: 4,
  /** tar has this long to unpack it. */
  unpackMs: 30 * 60_000,
});

/**
 * Why one name the ComfyUI archive lists is refused, or undefined. The engine installer's rule (archiveEntryProblem) with
 * two differences, both measured on 2026-11-23 with Windows' own tar (bsdtar 3.8.9) against archives 7-Zip made:
 *  - `* : " < > |` inside a name are taken. 7-Zip stores the full-width forms Windows names can hold (＊ and the rest) as
 *    those characters, and tar writes them back as the full-width forms, as 7-Zip does: the AMD build 0.46.0 holds 3,666
 *    such names (torch\lib\aotriton.images\…\FONLY__＊bf16@…), and the owner's own copy has ＊ there. A name that starts
 *    with a drive (C:…) is still refused, and so is `?`, which tar cannot read.
 *  - Characters beyond plain ASCII are taken: the listing shows them in the PC's code page, so they are not compared, and
 *    what was written is walked file by file afterwards (no link, nothing outside, within the limits).
 * Still refused: an empty name, more than 400 characters, a control character, a backslash, an absolute path, a ".." or
 * "." part, a device name, a part ending in a dot or a space.
 */
export function comfyEntryProblem(raw: string): string | undefined {
  const quote = `"${raw.length > 80 ? `${raw.slice(0, 80)}…` : raw}"`;
  if (!raw) return 'an entry has an empty name';
  if (raw.length > 400) return `${quote} is longer than 400 characters`;
  for (let i = 0; i < raw.length; i++) { const c = raw.charCodeAt(i); if (c < 32 || c === 127) return `${quote} has a control character`; }
  if (raw.includes('\\')) return `${quote} has a backslash`;
  if (raw.startsWith('/')) return `${quote} is an absolute path`;
  if (/^[A-Za-z]:/.test(raw)) return `${quote} names a drive`;
  if (raw.includes('?')) return `${quote} has a "?", which tar cannot read`;
  const parts = raw.replace(/\/$/, '').split('/');
  if (parts.some(p => p === '..')) return `${quote} climbs out with ".."`;
  for (const p of parts) { const bad = windowsNameProblem(p.replace(/[*:"<>|]/g, '_')); if (bad) return `${quote} has ${bad}`; }
  return undefined;
}

/** The ComfyUI archive's listing as a whole: entries within the cap, every name taken, no name twice or the same but for
 * case (ASCII names only are compared), and one folder at the top that holds a portable build (python_embeded\python.exe
 * and ComfyUI\main.py). Answers that folder's name, or why the archive is refused. */
export function comfyListing(names: readonly string[], archive: string, max = COMFY_ARCHIVE.maxEntries): { top: string } | { problem: string } {
  if (!names.length) return { problem: `${archive} lists no entry.` };
  if (names.length > max) return { problem: `${archive} is refused whole: it has ${names.length.toLocaleString('en-US')} entries, more than the ${max.toLocaleString('en-US')} Lattice Aspect unpacks for ComfyUI.` };
  const seen = new Map<string, string>(), tops = new Set<string>();
  for (const n of names) {
    const bad = comfyEntryProblem(n);
    if (bad) return { problem: `${archive} is refused whole: ${bad}.` };
    tops.add(n.split('/')[0]!);
    if (/[^\x20-\x7e]/.test(n)) continue;
    const key = n.replace(/\/$/, '').toLowerCase(), before = seen.get(key);
    if (before === n) return { problem: `${archive} is refused whole: it lists "${n}" twice, and the second would be written over the first.` };
    if (before !== undefined) return { problem: `${archive} is refused whole: "${before}" and "${n}" are the same name but for case, and Windows would write one over the other.` };
    seen.set(key, n);
  }
  if (tops.size !== 1) return { problem: `${archive} does not hold one folder at its top (it holds ${[...tops].slice(0, 3).map(t => `"${t}"`).join(', ')}${tops.size > 3 ? ' and more' : ''}), so it is not the portable build Lattice Aspect knows.` };
  const top = [...tops][0]!;
  for (const need of [`${top}/python_embeded/python.exe`, `${top}/ComfyUI/main.py`]) if (!names.includes(need)) return { problem: `${archive} has no ${need}, so it is not the portable build Lattice Aspect knows.` };
  return { top };
}

/** What a press of Download and install ComfyUI will do, read before it: the card and the build, the release and its file,
 * where it goes and the room. problem: why there is nothing to offer (no card, the release could not be read). */
export interface ComfyInstallPlan {
  at: string;
  card?: Extract<CardChoice, { vendor: string }>;
  engineName?: string;
  repo?: string;
  /** ComfyUI's licence and home page, as the shipped catalog names them (GPL-3.0; 2026-11-23, the card's licence line). */
  licence?: string;
  homepage?: string;
  tag?: string;
  publishedAt?: string;
  asset?: { name: string; bytes: number; sha256: string | null };
  /** <home>\Lattice Aspect\ComfyUI, and the folder the build lands in under it. */
  folder?: string;
  target?: string;
  /** Bytes of the file kept from an earlier try (a part to resume, or the whole file). */
  keptBytes?: number;
  room?: { neededBytes: number; freeBytes: number | null; enough: boolean | null; drive: string };
  problem?: string;
}

export interface ComfyInstallView {
  id: string;
  state: 'running' | 'done' | 'failed' | 'cancelled' | 'stopped';
  step: InstallStep;
  steps: Array<{ step: InstallStep; state: InstallStepState; detail?: string }>;
  tag?: string;
  card?: string;
  asset?: { name: string; bytes: number };
  download: DownloadView | null;
  /** true: the file's SHA-256 matched the release's; false: it did not (nothing kept); null: the release gives none. */
  verified: boolean | null;
  startedAt: string;
  endedAt?: string;
  detail?: string;
  /** Where it was put, once done, and the install it was recorded as. */
  dir?: string;
  install?: string;
}

export interface ComfyInstallReport { plan: ComfyInstallPlan | null; install: ComfyInstallView | null; checking: boolean; unavailable?: string }

/** What GET /api/local-media/find gives: the scan's last result and the install's plan and progress. */
export interface FinderReport { find: FindReport; install: ComfyInstallReport }

export const comfyInstallActive = (v?: ComfyInstallView | null): boolean => !!v && v.state === 'running';

/**
 * The install card's licence line (2026-11-23), in the recipes' cards' style ("Published as … under the …"). ComfyUI is
 * GPL-3.0; Lattice Aspect downloads ComfyUI's own release and starts it as its own program, and bundles or copies none of it
 * (docs/LOCAL-COCKPIT-PLAN-2026-11-21.md, "Image and video"; THIRD_PARTY_NOTICES.md covers only code inside the app).
 */
export const comfyLicenceText = (licence: string): { lead: string; tail: string } => ({ lead: 'Published as ', tail: ` on GitHub, under the ${licence}, as its repository says. Lattice Aspect starts it as its own program and bundles none of it.` });
