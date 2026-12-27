import type { BackendKind } from './local-backends.js';
import type { CatalogEngine, CatalogOrigin, EngineKind, EngineRoute, HardwareVerdict } from './local-catalog.js';
import type { DownloadView } from './local-models.js';

/**
 * Engines, native (cockpit plan C4, 2026-11-22; docs/LOCAL-MODELS.md §17): what the service says about installing llama.cpp
 * builds from the publisher's own GitHub releases into a folder the owner chose, and the pure checks both sides use.
 *
 * A build is installable here when its catalog entry is a native engine whose source is a GitHub release and every file it
 * names is a .zip. Anything else (a .7z, a container, a winget package, an installer page) is shown, never installed: winget
 * gets the two lines to run by hand, an installer page gets its link.
 *
 * The archive checks are written here so they can be read and tested apart from the installer: every name an archive lists
 * must be a plain relative path a Windows folder can hold, and nothing in it may climb out, name a drive, a device or a
 * stream, or clash with another entry by case.
 */

export const ENGINES_FILE_VERSION = 1;
/** At most this many entries in one archive. */
export const ARCHIVE_MAX_ENTRIES = 5000;
/** At most this much unpacked, all archives of one install together. */
export const UNPACK_MAX_BYTES = 8 * 1024 ** 3;
/** The room an install asks for beyond its downloads, as an estimate: this many times the archives' size. */
export const UNPACK_ESTIMATE_FACTOR = 4;
/** The binary is looked for at most this many folders deep inside the unpacked build. */
export const BINARY_MAX_DEPTH = 2;

/** One file of a release, as the install fetched it. */
export interface InstalledAsset { name: string; sha256: string }

/** A build Agentic OS installed, as engines.json records it. dir is <engines folder>\<engine id>\<tag>; binary is the
 * program's full path inside it. name, kind and route are the catalog entry's at install time. */
export interface EngineInstall {
  engine: string;
  name: string;
  kind: EngineKind;
  route: EngineRoute;
  tag: string;
  dir: string;
  binary: string;
  /** The program's SHA-256 when it was put in place; a launch profile's Start checks it again (review of C4). */
  binarySha256?: string;
  files: number;
  bytes: number;
  installedAt: string;
  assets: InstalledAsset[];
}

/** What "Check for a newer build" found: the newest release that holds the engine's files (its tag and files), whether that
 * tag is installed, and the room an install of it needs. problem instead when it could not be read or none holds them. */
export interface EngineCheck {
  engine: string;
  at: string;
  tag?: string;
  publishedAt?: string;
  /** GitHub marks the chosen release a prerelease (llama.cpp marks every build so). */
  prerelease?: boolean;
  assets?: Array<{ name: string; bytes: number }>;
  /** This tag is installed already. */
  installed?: boolean;
  /** true: a build is installed and this tag is not one of them. null: nothing is installed yet. */
  update?: boolean | null;
  room?: { downloadBytes: number; unpackEstimateBytes: number; neededBytes: number; freeBytes: number | null; enough: boolean | null };
  problem?: string;
}

export type InstallStep = 'release' | 'download' | 'unpack' | 'check' | 'place';
export const INSTALL_STEPS: readonly InstallStep[] = ['release', 'download', 'unpack', 'check', 'place'];
export const STEP_WORDS: Record<InstallStep, string> = { release: 'Read the release', download: 'Download', unpack: 'Unpack', check: 'Check what was unpacked', place: 'Put it in place' };
export type InstallState = 'running' | 'done' | 'failed' | 'cancelled' | 'stopped';
export type InstallStepState = 'waiting' | 'running' | 'done' | 'failed' | 'stopped';
export type InstallFileState = 'waiting' | 'downloading' | 'done' | 'reused' | 'failed' | 'stopped';

/** The install that runs, or the last one. download is the file being fetched now, through the model manager's download. */
export interface InstallView {
  id: string;
  engine: string;
  engineName: string;
  state: InstallState;
  step: InstallStep;
  steps: Array<{ step: InstallStep; state: InstallStepState; detail?: string }>;
  tag?: string;
  files: Array<{ name: string; bytes: number; state: InstallFileState; detail?: string }>;
  download: DownloadView | null;
  startedAt: string;
  endedAt?: string;
  detail?: string;
  /** Where it was put, once done. */
  dir?: string;
}

export const installActive = (v?: InstallView | null): boolean => !!v && v.state === 'running';

export type Installable = { ok: true } | { ok: false; why: string };

/** One catalog engine as the Engines tab shows it. */
export interface EngineRowView {
  id: string;
  name: string;
  origin: CatalogOrigin;
  from: string;
  kind: EngineKind;
  homepage: string;
  licence?: string;
  notes?: string[];
  verdict: HardwareVerdict;
  route?: EngineRoute;
  source: 'github-release' | 'winget' | 'installer-page' | 'container' | 'linked';
  /** linked only (cockpit plan C6): the endpoint id in the owner's settings this engine names. */
  endpoint?: string;
  /** github-release only. */
  repo?: string;
  /** winget only. */
  packageId?: string;
  /** A container: how it reaches the card. */
  gpu?: 'amd-wsl-bridge' | 'nvidia' | 'none';
  installable: Installable;
  installs: EngineInstall[];
  check?: EngineCheck;
  /** ROCm builds: whether hipblas.dll was found on this PC (file existence only). */
  hipblas?: { found: boolean; where?: string; text: string };
  /** A winget package: the two lines to run by hand. Agentic OS does not run winget. */
  winget?: { install: string; upgrade: string };
  /** An installer page: opened in the browser, never downloaded. */
  installerPage?: string;
  /** A container: what was seen working. */
  checked?: string;
  /** For an engine detection also knows (Ollama): installed or not and where. */
  detected?: DetectedProgram;
}

/** A program with its own installer that detection looks for (Ollama, LM Studio, Strata): never installed by Agentic OS. */
export interface DetectedProgram {
  kind: BackendKind;
  label: string;
  /** null: no detection has run yet. */
  installed: boolean | null;
  where: string[];
  running: boolean;
  installerPage?: string;
}

export interface EnginesReport {
  /** The engines folder the owner chose, with its drive's free space; null until one is chosen. */
  folder: { path: string; freeBytes: number | null; totalBytes: number | null; problem?: string } | null;
  engines: EngineRowView[];
  /** LM Studio and Strata (and Ollama when no catalog engine names it), from the last detection. */
  detected: DetectedProgram[];
  install: InstallView | null;
  /** Where the owner's own catalog files go, and the catalog's problems (the Engines tab shows both). */
  catalogFolder: string;
  problems: string[];
  hardwareAt: string | null;
  detectedAt: string | null;
}

/** A recorded install offered as a program to the profile form, by the backend whose binary it is. */
export interface ManagedProgram { kind: BackendKind; path: string; label: string }

// ------------------------------------------------------------------------------------------------------------ words

const ROUTE_WORD: Record<EngineRoute, string> = { vulkan: 'Vulkan', cuda: 'CUDA', rocm: 'ROCm', cpu: 'processor', own: '' };
export const routeWord = (r: EngineRoute | undefined): string => (r ? ROUTE_WORD[r] : '');

/** "llama.cpp b7136 (Vulkan), installed by Agentic OS": how an installed build is offered as a program. */
export function installLabel(i: Pick<EngineInstall, 'kind' | 'route' | 'tag' | 'name'>): string {
  const route = routeWord(i.route);
  const what = i.kind === 'llama-cpp' ? `llama.cpp ${i.tag}${route ? ` (${route})` : ''}` : `${i.name} ${i.tag}`;
  return `${what}, installed by Lattice Aspect`;
}

/** The two winget lines to run by hand. */
export const wingetLines = (packageId: string) => ({ install: `winget install ${packageId}`, upgrade: `winget upgrade ${packageId}` });

/** Whether Agentic OS installs this engine here, or why not, in a sentence. */
export function installableOf(e: Pick<CatalogEngine, 'native' | 'container' | 'linked'>): Installable {
  if (e.linked) return { ok: false, why: 'Lattice Aspect never installs it: its Start and Stop are on the Servers tab.' };
  if (e.container) return { ok: false, why: 'Not installable here yet: container engines come in a later package.' };
  const s = e.native?.source;
  if (!s) return { ok: false, why: 'Not installable here yet.' };
  if (s.kind === 'winget') return { ok: false, why: 'Installed with winget, by hand: Lattice Aspect does not run winget.' };
  if (s.kind === 'installer-page') return { ok: false, why: 'Installed by its own installer: Lattice Aspect opens its page and never downloads or bundles it.' };
  const names = [s.asset, ...(s.extraAssets ?? [])];
  const other = names.find(n => !/\.zip$/i.test(n));
  if (other) return { ok: false, why: `Not installable here yet: its release file ${other.replace('{tag}', '<tag>')} is not a .zip, and Lattice Aspect unpacks only .zip archives so far.` };
  // a name Windows treats specially (CON.zip) is refused before any file is opened; {tag} stands for a plain tag here
  const special = names.find(n => windowsNameProblem(n.replace('{tag}', 'b1')));
  if (special) return { ok: false, why: `Not installable here: its release file ${special} is a name Windows treats specially (${windowsNameProblem(special.replace('{tag}', 'b1'))}).` };
  return { ok: true };
}

/** The release files an engine names, with {tag} replaced by the release's tag. */
export function assetNames(e: Pick<CatalogEngine, 'native'>, tag: string): string[] {
  const s = e.native?.source;
  if (s?.kind !== 'github-release') return [];
  return [s.asset, ...(s.extraAssets ?? [])].map(n => n.replace('{tag}', tag));
}

// ------------------------------------------------------------------------------------------------------------ names

/** Names Windows keeps for devices, with or without an extension (CON, nul.txt, COM1, LPT¹, CONIN$). */
const DEVICE = /^(?:con|prn|aux|nul|com[0-9¹²³]|lpt[0-9¹²³]|conin\$|conout\$)(?:\.|$)/i;
/** Characters a Windows file name cannot hold; the control characters are checked apart. */
const BAD_CHARS = /[<>:"|?*\\]/;
const hasControl = (s: string) => { for (let i = 0; i < s.length; i++) { const c = s.charCodeAt(i); if (c < 32 || c === 127) return true; } return false; };

/** Why one part of a path cannot be a Windows file or folder name, or undefined. */
export function windowsNameProblem(part: string): string | undefined {
  if (!part) return 'an empty name';
  if (part === '.' || part === '..') return `"${part}"`;
  if (BAD_CHARS.test(part) || hasControl(part)) return 'a character a Windows name cannot hold (< > : " | ? * \\ or a control character)';
  if (/[. ]$/.test(part)) return 'a name ending in a dot or a space, which Windows drops';
  if (DEVICE.test(part.replace(/ +(?=\.|$)/, ''))) return `a name Windows keeps for a device (${part.slice(0, 20)})`;
  return undefined;
}

/** A release tag the installer takes: letters, digits, dots, dashes and underscores, at most 64, starting with a letter
 * or a digit, no "..", no dot at the end, not a device name. It becomes a folder name. */
export function tagProblem(tag: unknown): string | undefined {
  if (typeof tag !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(tag) || tag.includes('..')) return 'The release\'s tag is not one Lattice Aspect takes (letters, digits, dots, dashes and underscores, at most 64, with no "..").';
  const bad = windowsNameProblem(tag);
  return bad ? `The release's tag cannot be a folder name: it is ${bad}.` : undefined;
}

/**
 * Why one name an archive lists is refused, or undefined. Only printable ASCII is taken (the listing's encoding for anything
 * else cannot be relied on), forward slashes only, relative, no drive, no colon, every part a plain Windows name (no "." or
 * "..", no device name, no trailing dot or space), at most 400 characters. A folder entry ends with one "/".
 */
export function archiveEntryProblem(raw: string): string | undefined {
  const quote = `"${raw.length > 80 ? `${raw.slice(0, 80)}…` : raw}"`;
  if (!raw) return 'an entry has an empty name';
  if (raw.length > 400) return `${quote} is longer than 400 characters`;
  if (/[^\x20-\x7e]/.test(raw)) return `${quote} has a character outside plain ASCII`;
  if (raw.includes('\\')) return `${quote} has a backslash`;
  if (raw.startsWith('/')) return `${quote} is an absolute path`;
  if (/^[A-Za-z]:/.test(raw)) return `${quote} names a drive`;
  if (raw.includes(':')) return `${quote} has a colon (a drive or an alternate data stream)`;
  const parts = raw.replace(/\/$/, '').split('/');
  if (parts.some(p => p === '..')) return `${quote} climbs out with ".."`;
  for (const p of parts) { const bad = windowsNameProblem(p); if (bad) return `${quote} has ${bad}`; }
  return undefined;
}

/** An engine id as the catalog takes one (shared/local-catalog.ts id): lower-case letters, digits, dots, dashes and
 * underscores, at most 64, starting with a letter or a digit, no "..", no dot at the end; and a name Windows can hold. */
export const engineIdProblem = (v: unknown): string | undefined => (typeof v === 'string' && /^[a-z0-9][a-z0-9._-]{0,63}$/.test(v) && !/\.\.|\.$/.test(v) ? windowsNameProblem(v) : 'not an engine id the catalog takes');

const TYPE_WORD: Record<string, string> = { l: 'a link', h: 'a hard link', c: 'a device', b: 'a device', p: 'a pipe', s: 'a socket' };

/**
 * The verbose listing (`tar -tvf`) read beside the plain one (`tar -tf`, the exact names): one line per entry, in the same
 * order, each "<mode> <links> <uid> <gid> <size> <date> <name>" (bsdtar 3.8.9 on Windows, read 2026-11-22). Every entry must
 * be a plain file ("-") or a folder ("d") whose line ends with its own name; a link of either kind (a symbolic link's line
 * ends "name -> target"), a device or anything else refuses the archive whole. Answers the sum of the sizes the archive
 * declares, before anything is unpacked.
 */
export function verboseListing(names: readonly string[], lines: readonly string[], archive: string): { bytes: number } | { problem: string } {
  if (lines.length !== names.length) return { problem: `${archive} is refused whole: its two listings do not agree (${names.length.toLocaleString('en-US')} names, ${lines.length.toLocaleString('en-US')} detailed lines).` };
  let bytes = 0;
  for (let i = 0; i < names.length; i++) {
    const name = names[i]!, line = lines[i]!.replace(/\s+$/, ''), tokens = line.trim().split(/\s+/), type = tokens[0]?.[0] ?? '?', folder = name.endsWith('/');
    if (type !== '-' && type !== 'd') return { problem: `${archive} is refused whole: "${name}" is ${TYPE_WORD[type] ?? 'neither a plain file nor a folder'}, and an engine install holds plain files and folders only.` };
    if (!line.endsWith(` ${name}`) || (type === 'd') !== folder) return { problem: `${archive} is refused whole: "${name}" does not read as a plain ${folder ? 'folder' : 'file'} in the detailed listing (a link reads "name -> target").` };
    const size = tokens[4] ?? '';
    if (!/^\d{1,15}$/.test(size)) return { problem: `${archive} is refused whole: the detailed listing gives "${name}" no size.` };
    bytes += Number(size);
  }
  return { bytes };
}

/** Every problem with an archive's listing, as one sentence, or undefined: too many entries, any refused name, or two
 * entries that are the same name but for case (Windows would write one over the other). */
export function archiveListProblem(names: readonly string[], archive: string, max = ARCHIVE_MAX_ENTRIES): string | undefined {
  if (!names.length) return `${archive} lists no entry.`;
  if (names.length > max) return `${archive} is refused whole: it has ${names.length.toLocaleString('en-US')} entries, more than the ${max.toLocaleString('en-US')} Lattice Aspect unpacks.`;
  const seen = new Map<string, string>();
  for (const n of names) {
    const bad = archiveEntryProblem(n);
    if (bad) return `${archive} is refused whole: ${bad}.`;
    const key = n.replace(/\/$/, '').toLowerCase();
    const before = seen.get(key);
    if (before === n) return `${archive} is refused whole: it lists "${n}" twice, and the second would be written over the first.`;
    if (before !== undefined) return `${archive} is refused whole: "${before}" and "${n}" are the same name but for case, and Windows would write one over the other.`;
    seen.set(key, n);
  }
  return undefined;
}
