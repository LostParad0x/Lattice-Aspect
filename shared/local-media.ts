import { commandLine } from './local-profiles.js';
import { cardProblem } from './local-cards.js';

/**
 * Image and video, the engine half (cockpit plan M1, 2026-11-22; docs/LOCAL-MEDIA.md): ComfyUI found in a folder the owner
 * adds, a launch profile for it, Start and Stop, its health from its own /system_stats, and a memory guard while it runs.
 * Generating from the app (M3), model bundles (M2) and agent tools (M4) come later; installing or updating ComfyUI is not
 * in this package.
 *
 * Gate G4 (docs/LOCAL-COCKPIT-PLAN-2026-11-21.md, "Gate results") is what this rests on: on the owner's PC ComfyUI 0.42.1
 * started on 127.0.0.1 only with UTF-8 output set (a custom node logs an emoji and the cp1252 default ends the process when
 * its output goes to a file); the portable build's stock start line, without the memory options, drove the PC to 0.1 GiB of
 * available RAM loading MiniMax H3, and with --enable-dynamic-vram --fast-disk the same run kept over 41.9 GiB. That stock
 * line is not the owner's own: his October runs of MiniMax H3 on this card succeeded, and their log shows disk offload on
 * (`Model storage policy: fast_disk=True`).
 *
 * Pure: the page builds the same command the service runs, so the form shows it before anything is saved or started.
 */

export const MEDIA_FILE_VERSION = 1;
export const COMFY_DEFAULT_PORT = 8188;
/** How long Start waits for /system_stats before it calls the start failed and ends what it started (custom nodes load first). */
export const COMFY_START_LIMIT_SEC = 300;
export const MEMORY_FLOOR_DEFAULT_GIB = 4;
export const MEMORY_FLOOR_MIN_GIB = 1;
export const MEMORY_FLOOR_MAX_GIB = 32;
/** Only while a ComfyUI the app started is starting or running. */
export const GUARD_EVERY_MS = 3_000;
/** Windows commit capacity can drop and recover within a single RAM interval. */
export const COMMIT_GUARD_EVERY_MS = 500;
/** How many readings in a row under the floor end it. */
export const GUARD_LOW_READINGS = 2;
export const MAX_MEDIA_INSTALLS = 20;
export const MAX_MEDIA_PROFILES = 20;
export const MEDIA_ID = /^[a-f0-9]{8}$/;
const GIB = 1024 ** 3;

/** The memory options a profile may tick, and nothing else: there are no free-text arguments. Each sends its flag, in this order. */
export type MemoryOption = 'dynamic-vram' | 'fast-disk' | 'lowvram' | 'novram' | 'cache-none' | 'disable-pinned-memory' | 'disable-async-offload';
export const MEMORY_OPTIONS: ReadonlyArray<{ id: MemoryOption; flag: string; label: string }> = Object.freeze([
  { id: 'dynamic-vram', flag: '--enable-dynamic-vram', label: 'Dynamic VRAM' },
  { id: 'fast-disk', flag: '--fast-disk', label: 'Disk offload' },
  { id: 'lowvram', flag: '--lowvram', label: 'Low VRAM' },
  { id: 'novram', flag: '--novram', label: 'No VRAM' },
  { id: 'cache-none', flag: '--cache-none', label: 'No cache between runs' },
  { id: 'disable-pinned-memory', flag: '--disable-pinned-memory', label: 'No pinned memory' },
  { id: 'disable-async-offload', flag: '--disable-async-offload', label: 'Reduce overlapping transfers' },
]);
const MEMORY_IDS: readonly string[] = MEMORY_OPTIONS.map((o) => o.id);
/** Opt-in settings for MiniMax H3 on the 32 GiB R9700 with ComfyUI 0.42.1. */
export const H3_HEADROOM_GIB = 30;
export const H3_MEMORY: readonly MemoryOption[] = Object.freeze(['dynamic-vram', 'fast-disk', 'disable-pinned-memory', 'disable-async-offload']);
/**
 * A new profile starts with these ticked: the first two from gate G4; no pinned memory since 2026-12-27. ComfyUI pins up to 40% of
 * all the PC's RAM whatever is free: LTX-2.3 took a 61.5 GiB PC with 24 GiB free under the memory floor twice, and without pinning
 * kept 19 GiB free and took 48 s. MiniMax H3 took 107 s without it and 112 s with it.
 */
export const NEW_PROFILE_MEMORY: readonly MemoryOption[] = Object.freeze(['dynamic-vram', 'fast-disk', 'disable-pinned-memory']);
export const NEW_PROFILE_MEMORY_WHY = 'Dynamic VRAM, disk offload and no pinned memory start ticked because, in tests on a 61.5 GiB PC, large video models without them used up the PC\'s memory, and with them the same models ran.';
/**
 * ComfyUI-Manager (the Advanced Workflow Editor, 2026-11-22): ComfyUI's own switch for its built-in manager, the one the
 * portable build's stock start line (run_amd_gpu.bat) passes. Without it the editor's page has no manager to install custom
 * nodes with. A new profile starts with it on; a profile saved before it reads as it was (off).
 */
export const MANAGER_FLAG = '--enable-manager';
/** Since 2026-11-23 a new profile has it on only when the install has the package (newProfileManager); this is the default
 * when that is not known (a report of an earlier build). */
export const NEW_PROFILE_MANAGER = true;
/**
 * Whether --enable-manager can do anything for an install (2026-11-23, a real run: a fresh v0.46.0 portable build has no
 * comfyui-manager package, so ComfyUI only printed a warning with a pip command and the editor had no manager). ComfyUI's own
 * main.py (0.42.1, read) turns it into nothing unless `importlib.util.find_spec("comfyui_manager")` finds a package whose
 * `__file__` is its `__init__.py`; its manager_requirements.txt names the pip package. With `-s` (every start here) that is
 * the Python's own site-packages, or main.py's folder. Lattice Aspect looks for those files only and never runs pip.
 */
export const MANAGER_PACKAGE_WHY = 'This ComfyUI has no ComfyUI-Manager package (comfyui_manager in its Python), so the switch would only make ComfyUI print a warning. It is off for a new profile; Lattice Aspect installs nothing. The manager_requirements.txt in its ComfyUI folder names what to install if you want it.';
/** A new profile's ComfyUI-Manager switch: on when the install has the package, off when it has not, on when not known. */
export const newProfileManager = (install?: Pick<MediaInstallView, 'managerPackage'>): boolean => install?.managerPackage ?? NEW_PROFILE_MANAGER;
export const MANAGER_WHY = 'ComfyUI-Manager installs and updates custom nodes from ComfyUI\'s own page; the portable build\'s own start line turns it on. When it asks ComfyUI to restart, Lattice Aspect starts it again and keeps the memory guard on it.';
/** One press (the editor's card, POST /api/local-media/quick-start): a new profile takes the first free port of these. */
export const QUICK_PORT_FIRST = 8188;
export const QUICK_PORT_LAST = 8199;
/** How many restarts ComfyUI may ask for (ComfyUI-Manager after an install) between two presses of Start. */
export const RESTART_MAX = 5;

export type ComfyKind = 'portable' | 'manual';

/** One ComfyUI found in a folder the owner added, as read when it was added (or read again). Nothing in it was executed. */
export interface ComfyInstall {
  id: string;
  kind: ComfyKind;
  /** The folder the owner added; the install may sit one level down in it. */
  folder: string;
  /** Where ComfyUI runs from (the working folder): the portable build's folder, or the manual install's own. */
  root: string;
  /** The Python that runs it: the portable build's python_embeded\python.exe, or the one the owner named. */
  python: string;
  /** main.py as the command names it, relative to root: ComfyUI\main.py (portable) or main.py (manual). */
  mainArg: string;
  pythonSha256: string;
  mainSha256: string;
  /** From comfyui_version.py, read as text. */
  version?: string;
  customNodes: string[];
  /** How many more folders custom_nodes holds than are listed. */
  customNodesMore?: number;
  /** The base paths extra_model_paths.yaml names, read only to show them (never written). */
  modelPaths: ModelPathBase[];
  modelPathsNote?: string;
  readAt: string;
}

export interface ModelPathBase { section: string; basePath: string }

export interface MediaProfile {
  id: string;
  name: string;
  /** The install it runs (its id). */
  install: string;
  /** On 127.0.0.1 only; the listen address is not a setting. */
  port: number;
  /** The card tag (shared/local-cards.ts): no server with the same label runs beside it. */
  card?: string;
  memory: MemoryOption[];
  /** Optional extra headroom for ComfyUI's Dynamic VRAM loader. */
  vramHeadroomGiB?: number;
  /** Missing on existing profiles. Low Windows commit capacity only warns unless explicitly enabled. */
  stopOnLowCommit?: boolean;
  /** ComfyUI-Manager on (`--enable-manager`). Absent: off, as every profile saved before it. */
  manager?: boolean;
}
export type MediaProfileInput = Omit<MediaProfile, 'id'>;

export interface MediaCommand {
  command: string;
  args: string[];
  /** Variables set for ComfyUI on top of the app's own (less anything named like a credential). */
  env: Record<string, string>;
  cwd: string;
  /** The whole command as one line, for reading only: it is never run through a shell. */
  line: string;
}

export type MediaState = 'stopped' | 'starting' | 'running' | 'stopping' | 'failed';

/** What ComfyUI's own GET /system_stats said, each figure only when it said it in that shape. */
export interface ComfyStats {
  at: string;
  version?: string;
  pytorch?: string;
  device?: string;
  vramTotal?: number;
  vramFree?: number;
  ramTotal?: number;
  ramFree?: number;
}

/** Why the memory guard ended a ComfyUI, kept on its profile until its next start. */
export interface GuardStop { resource?: 'commit'; at: string; availableBytes: number; floorBytes: number; confirmed: boolean }

export interface MediaInstallView {
  install: ComfyInstall;
  /** The profiles that run it, by name. */
  profiles: string[];
  /** A file or folder it needs is not there now. */
  problem?: string;
  /** Whether its Python has the comfyui_manager package that --enable-manager needs (read from its files when listed; see
   * MANAGER_PACKAGE_WHY). Absent from a report of a build before 2026-11-23. */
  managerPackage?: boolean;
}

export interface MediaProfileView {
  profile: MediaProfile;
  /** The install's words: "ComfyUI 0.42.1, portable, in F:\…". */
  installLabel?: string;
  command?: MediaCommand;
  commandProblem?: string;
  state: MediaState;
  since?: string;
  pid?: number;
  detail?: string;
  /** The log's last lines. */
  lines?: string[];
  stats?: ComfyStats;
  /** ComfyUI's own page, while it runs. */
  url?: string;
  guardStop?: GuardStop;
  commitWarning?: string;
  /** Starting again because ComfyUI asked to (ComfyUI-Manager's restart): its page may stay open meanwhile. */
  restarting?: boolean;
  /** How many restarts ComfyUI asked for since Start was pressed. */
  restarts?: number;
}

/** What one press did: the profile it started (made first when none could start). */
export interface QuickStarted { profile: MediaProfileView; created: boolean }

export interface MediaReport {
  installs: MediaInstallView[];
  profiles: MediaProfileView[];
  memoryFloorGiB: number;
  guard: { watching: boolean; everySec: number; lastAvailableBytes?: number; commitAvailableBytes?: number };
  /** Card labels already in use by model servers and these profiles, so the same spelling can be picked. */
  knownCards: string[];
  startLimitSec: number;
  problems?: string[];
}

export interface InstallsAdded { added: MediaInstallView[]; notes: string[] }

const TEXT = (v: unknown, max: number) => typeof v === 'string' && v.trim().length > 0 && v.length <= max && !/[\0\r\n]/.test(v);

/** The memory flags of a profile, in the fixed order of MEMORY_OPTIONS; anything not on the list sends nothing. */
export const memoryFlags = (memory: readonly string[]): string[] => MEMORY_OPTIONS.filter((o) => memory.includes(o.id)).map((o) => o.flag);

/**
 * The command a profile runs, as an argument list (never a shell string):
 *   <python> -s <main> [--windows-standalone-build] --listen 127.0.0.1 --port <port> --disable-auto-launch [memory flags]
 *   [--enable-manager]
 * with PYTHONUTF8=1 and PYTHONIOENCODING=utf-8, in the install's folder. --windows-standalone-build is the portable
 * build's own start line's; a manual install runs without it. The listen address is always 127.0.0.1.
 */
export function comfyCommand(install: Pick<ComfyInstall, 'kind' | 'python' | 'mainArg' | 'root'>, p: Pick<MediaProfile, 'port' | 'memory' | 'manager' | 'vramHeadroomGiB'>): MediaCommand {
  if (!Number.isInteger(p.port) || p.port <= 1024 || p.port > 65535) throw new Error('The port must be a whole number from 1025 to 65535.');
  const problem = headroomProblem(p.vramHeadroomGiB, p.memory);
  if (problem) throw new Error(problem);
  const args = ['-s', install.mainArg, ...(install.kind === 'portable' ? ['--windows-standalone-build'] : []), '--listen', '127.0.0.1', '--port', String(p.port), '--disable-auto-launch', ...memoryFlags(p.memory), ...(p.vramHeadroomGiB ? ['--vram-headroom', String(p.vramHeadroomGiB)] : []), ...(p.manager === true ? [MANAGER_FLAG] : [])];
  const env = { PYTHONUTF8: '1', PYTHONIOENCODING: 'utf-8' };
  return { command: install.python, args, env, cwd: install.root, line: commandLine({ command: install.python, args, env }) };
}

function headroomProblem(amount: unknown, memory: unknown): string | undefined {
  if (amount === undefined || amount === 0) return;
  if (typeof amount !== 'number' || !Number.isSafeInteger(amount) || amount < 0) return 'Extra VRAM headroom must be a whole number of GiB, zero or more.';
  if (!Array.isArray(memory) || !memory.includes('dynamic-vram')) return 'Extra VRAM headroom requires Dynamic VRAM.';
}

/** What a sent or stored profile must look like (no file, install or port is looked at here). */
export function mediaProfileProblems(raw: unknown): string[] {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return ['A profile must be an object.'];
  const v = raw as Record<string, unknown>, problems: string[] = [];
  if (!TEXT(v.name, 60)) problems.push('"name" must be some text, at most 60 characters.');
  if (typeof v.install !== 'string' || !MEDIA_ID.test(v.install)) problems.push('"install" must be the id of a ComfyUI install added on the ComfyUI tab.');
  if (!Number.isInteger(v.port) || (v.port as number) <= 1024 || (v.port as number) > 65535) problems.push('"port" must be a whole number from 1025 to 65535.');
  const card = cardProblem(v.card);
  if (card) problems.push(card);
  if (!Array.isArray(v.memory) || v.memory.length > MEMORY_OPTIONS.length || v.memory.some((m) => typeof m !== 'string' || !MEMORY_IDS.includes(m)) || new Set(v.memory).size !== v.memory.length) problems.push(`"memory" must be a list of these options, each at most once: ${MEMORY_OPTIONS.map((o) => o.id).join(', ')}.`);
  else if (v.memory.includes('lowvram') && v.memory.includes('novram')) problems.push('Low VRAM and No VRAM cannot both be ticked: ComfyUI takes one of them.');
  const headroom = headroomProblem(v.vramHeadroomGiB, v.memory);
  if (headroom) problems.push(headroom);
  if (v.stopOnLowCommit !== undefined && typeof v.stopOnLowCommit !== 'boolean') problems.push('"stopOnLowCommit" must be true or false.');
  if (v.manager !== undefined && typeof v.manager !== 'boolean') problems.push('"manager" must be true or false.');
  for (const key of ['args', 'extraArgs', 'arguments']) if (v[key] !== undefined) problems.push('A ComfyUI profile takes no free-text arguments: its options are the memory choices listed.');
  for (const key of ['listen', 'host', 'address']) if (v[key] !== undefined) problems.push('The listen address is always 127.0.0.1 and is not a setting.');
  return [...new Set(problems)];
}

/** The stored form: only a profile's own fields, each in its own type, the memory options in their fixed order. */
export function normaliseMediaProfile(v: MediaProfileInput, id: string): MediaProfile {
  return { id, name: v.name.trim(), install: v.install, port: v.port, ...(typeof v.card === 'string' && v.card.trim() ? { card: v.card.trim() } : {}), memory: MEMORY_OPTIONS.filter((o) => v.memory.includes(o.id)).map((o) => o.id), ...(v.vramHeadroomGiB ? { vramHeadroomGiB: v.vramHeadroomGiB } : {}), ...(v.stopOnLowCommit === true ? { stopOnLowCommit: true } : {}), ...(v.manager === true ? { manager: true } : {}) };
}

/**
 * The profile one press starts (the editor's card and POST /api/local-media/quick-start choose alike): the one asked for
 * when it can start, else the first whose command builds (its install is known). undefined: none can, so a new one is made.
 */
export function startableProfile<V extends Pick<MediaProfileView, 'profile' | 'command'>>(views: readonly V[], preferred?: string): V | undefined {
  const ok = (v: V) => !!v.command;
  return views.find((v) => v.profile.id === preferred && ok(v)) ?? views.find(ok);
}

/** The memory guard on the editor's bar: the last reading and the floor it ends ComfyUI under. */
export function guardLine(r: Pick<MediaReport, 'guard' | 'memoryFloorGiB'>): string {
  if (r.guard.watching && r.guard.commitAvailableBytes !== undefined) {
    const ram = r.guard.lastAvailableBytes === undefined ? '' : `${gibText(r.guard.lastAvailableBytes)} RAM available · `;
    const low = r.guard.commitAvailableBytes < r.memoryFloorGiB * GIB;
    return `Memory guard · ${ram}${low ? 'Low memory · ' : ''}${commitSpaceText(r.guard.commitAvailableBytes)} left before the Windows commit limit · ${r.memoryFloorGiB} GiB floor · Low RAM stops ComfyUI. Low commit space warns unless the profile opts to stop.`;
  }
  if (r.guard.watching && r.guard.lastAvailableBytes !== undefined) return `Memory guard: ${gibText(r.guard.lastAvailableBytes)} of RAM available; it ends ComfyUI under ${r.memoryFloorGiB} GiB.`;
  return `Memory guard: it ends ComfyUI when the PC's available RAM stays under ${r.memoryFloorGiB} GiB.`;
}

/** Why a memory floor is refused, or undefined: a whole number of GiB from 1 to 32. */
export const floorProblem = (v: unknown): string | undefined => (Number.isInteger(v) && (v as number) >= MEMORY_FLOOR_MIN_GIB && (v as number) <= MEMORY_FLOOR_MAX_GIB ? undefined : `The memory floor must be a whole number of GiB from ${MEMORY_FLOOR_MIN_GIB} to ${MEMORY_FLOOR_MAX_GIB}.`);

/** ComfyUI's version from the text of comfyui_version.py (`__version__ = "0.42.1"`), or undefined. The file is never run. */
export function parseComfyVersion(text: string): string | undefined {
  const m = /^\s*__version__\s*=\s*['"]([0-9A-Za-z][0-9A-Za-z.+_-]{0,39})['"]/m.exec(text);
  return m?.[1];
}

/**
 * The base paths an extra_model_paths.yaml names, read as text line by line: each `base_path:` under its top-level section
 * (`comfyui:`, `a111:`, …). Quotes and a comment after the value are dropped. Nothing else of the file is read, and the
 * file is never written. At most 20.
 */
export function parseModelPathBases(text: string): ModelPathBase[] {
  const out: ModelPathBase[] = [];
  let section = '';
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.replace(/\t/g, '    ');
    if (/^\s*(#|$)/.test(line)) continue;
    const top = /^([A-Za-z0-9_.-]{1,60})\s*:\s*(#.*)?$/.exec(line);
    if (top) { section = top[1]!; continue; }
    const base = /^\s+base_path\s*:\s*(.*)$/.exec(line);
    if (!base || !section) continue;
    let value = base[1]!.trim();
    const quoted = /^(['"])(.*?)\1/.exec(value);
    value = quoted ? quoted[2]! : value.replace(/\s+#.*$/, '').trim();
    if (value && value.length <= 400 && !/[\0]/.test(value)) out.push({ section, basePath: value });
    if (out.length >= 20) break;
  }
  return out;
}

/** What GET /system_stats answered, each figure kept only in the shape ComfyUI's server gives it (system.*, devices[0].*). */
export function parseSystemStats(v: unknown, at: string): ComfyStats {
  const o = (v ?? {}) as { system?: Record<string, unknown>; devices?: Array<Record<string, unknown>> };
  const sys = o.system && typeof o.system === 'object' ? o.system : {};
  const dev = Array.isArray(o.devices) && o.devices[0] && typeof o.devices[0] === 'object' ? o.devices[0] : {};
  const str = (x: unknown, max = 120) => (typeof x === 'string' && x.trim() && x.length <= max ? x.trim() : undefined);
  const bytes = (x: unknown) => (typeof x === 'number' && Number.isFinite(x) && x >= 0 ? x : undefined);
  const out: ComfyStats = { at };
  const put = <K extends keyof ComfyStats>(k: K, val: ComfyStats[K] | undefined) => { if (val !== undefined) out[k] = val; };
  put('version', str(sys.comfyui_version, 40));
  put('pytorch', str(sys.pytorch_version, 60));
  put('device', str(dev.name));
  put('vramTotal', bytes(dev.vram_total));
  put('vramFree', bytes(dev.vram_free));
  put('ramTotal', bytes(sys.ram_total));
  put('ramFree', bytes(sys.ram_free));
  return out;
}

/** A size in GiB with one decimal. */
export const gibText = (bytes: number): string => `${(bytes / GIB).toFixed(1)} GiB`;

/** Keep small readings meaningful. Never round up to a whole-GiB threshold from below. */
export function commitSpaceText(bytes: number): string {
  const mib = GIB / 1024;
  if (bytes > 0 && bytes < mib) return 'less than 1 MiB';
  if (bytes < GIB || bytes % GIB >= GIB * 0.95) return `${Math.floor(bytes / mib)} MiB`;
  return gibText(bytes);
}

/** The health line for a running ComfyUI: version, device, VRAM and RAM, each only when it was said. */
export function statsLine(s: ComfyStats): string {
  const parts: string[] = [];
  if (s.version) parts.push(`ComfyUI ${s.version}`);
  if (s.device) parts.push(s.device);
  if (s.vramTotal !== undefined) parts.push(s.vramFree !== undefined ? `VRAM ${gibText(s.vramFree)} free of ${gibText(s.vramTotal)}` : `VRAM ${gibText(s.vramTotal)}`);
  if (s.ramFree !== undefined) parts.push(s.ramTotal !== undefined ? `RAM ${gibText(s.ramFree)} free of ${gibText(s.ramTotal)}` : `RAM ${gibText(s.ramFree)} free`);
  return parts.length ? parts.join(' · ') : 'ComfyUI answered, without the figures it usually gives.';
}

/** The sentence a memory guard stop is shown with on its profile. */
export function guardStopText(g: GuardStop, name: string): string {
  const at = new Date(g.at);
  const when = Number.isNaN(at.getTime()) ? g.at : at.toLocaleString([], { hour: '2-digit', minute: '2-digit', day: 'numeric', month: 'short' });
  if (g.resource === 'commit') {
    return `The memory guard ${g.confirmed ? 'ended' : 'could not confirm the end of'} ${name} at ${when}. Windows had ${commitSpaceText(g.availableBytes)} left before its commit limit, below the ${gibText(g.floorBytes)} floor for ${GUARD_LOW_READINGS} readings. Free memory or increase Dynamic VRAM headroom in the profile before retrying.`;
  }
  return `The memory guard ended ${name} at ${when}: the PC had ${gibText(g.availableBytes)} of RAM available, under the ${gibText(g.floorBytes)} floor, at ${GUARD_LOW_READINGS} readings in a row.${g.confirmed ? '' : ' Its end is not confirmed.'}`;
}
