import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import { execFile, spawn as nodeSpawn, type ChildProcess, type SpawnOptions } from 'node:child_process';
import { coded } from '../lib/http.js';
import { trackProcess } from '../lib/process-scope.js';
import { writeDurable } from '../orchestration/store.js';
import { ServerLog, defaultTerminate, portInUse, type Terminate } from '../local/profiles.js';
import { launcherEnv } from '../local/servers.js';
import { findInstalls, hasManagerPackage, installProblem, mainOf, mediaFolderProblem, pythonProblem, recordOf, samePath, sha256Of, type FoundInstall } from './comfyui.js';
import { MediaGenerate, type GenerateServer } from './generate.js';
import { MediaStudio, type StudioHost, type StudioTarget } from './studio.js';
import { AwayMedia, type AwayOptions } from './away.js';
import { SharedMedia, type SharedMediaOptions } from './shared.js';
import type { GuestSpot } from './guests.js';
import type { StudioReport } from '../../shared/local-media-studio.js';
import type { CreativeStudioComputeHook } from '../compute/consumers.js';
import { EditorRuns } from './from-editor.js';
import { findComfyInstalls, type FindOptions, type FindResult } from './find.js';
import { ComfyInstaller, type ComfyInstallerOptions } from './comfy-install.js';
import { namesOnDisk } from './addon.js';
import { MediaFetch, type MediaFetchOptions } from './fetch.js';
import type { ModelLibrary } from '../local/models.js';
import type { HardwareProfile } from '../../shared/local-hardware.js';
import { FIND_LIMITS, cardFromNames, orderCandidates, type CardBuild, type FindReport, type FinderReport } from '../../shared/local-media-find.js';
import { cardFromComfyStats, cardFromHardware, type MediaCardInfo } from '../../shared/local-media-recipes.js';
import type { PauseGate } from '../../shared/pause.js';
import { cardHeldText, sameCard, type CardCheck, type CardHolder } from '../../shared/local-cards.js';
import {
  COMFY_START_LIMIT_SEC, COMMIT_GUARD_EVERY_MS, GUARD_EVERY_MS, GUARD_LOW_READINGS, MAX_MEDIA_INSTALLS, MAX_MEDIA_PROFILES, MEDIA_FILE_VERSION, MEDIA_ID, MEMORY_FLOOR_DEFAULT_GIB,
  NEW_PROFILE_MEMORY, QUICK_PORT_FIRST, QUICK_PORT_LAST, RESTART_MAX,
  comfyCommand, commitSpaceText, floorProblem, gibText, guardStopText, mediaProfileProblems, normaliseMediaProfile, parseSystemStats, startableProfile,
  type ComfyInstall, type ComfyStats, type GuardStop, type InstallsAdded, type MediaInstallView, type MediaProfile, type MediaProfileInput, type MediaProfileView, type MediaReport, type QuickStarted,
} from '../../shared/local-media.js';

/**
 * ComfyUI as an engine (cockpit plan M1, 2026-11-22; shared/local-media.ts says what an install and a profile are,
 * docs/LOCAL-MEDIA.md the whole). State in <dataDir>/local-media/: installs.json (the installs found in the folders the
 * owner added) and profiles.json (the launch profiles, the memory floor and the memory guard's last stop of each), each
 * written whole and atomically; the servers' logs in logs/, the newest five of each profile kept.
 *
 * What each action does, and nothing more (every route that changes anything holds the page key, this start's approval
 * token and the app's Origin, routes.ts):
 * - Add a folder: the engines folder's rules (comfyui.ts), then the installs found in it by their files alone, each recorded
 *   with the SHA-256 of python.exe and main.py, its version (read as text), its custom nodes and extra_model_paths.yaml's base
 *   paths. Nothing is run. Read again records an install as it is now (after the owner updated it).
 * - Start: refused while paused or shutting down; when the install's files are gone or are not the files recorded (by their
 *   SHA-256: "Read again" after an update); when another server holds the profile's card (one tag across ComfyUI, launch
 *   profiles and configured endpoints); and when anything listens on its port. Otherwise the argument list is run directly
 *   (no shell) as this service's own child in its job, from the install's folder, with the app's environment less anything
 *   named like a credential, and PYTHONUTF8=1, PYTHONIOENCODING=utf-8 (gate G4: a custom node's emoji ends the process
 *   under the cp1252 default). Its output goes through pipes into a log capped at 4 MB. It waits up to five minutes for
 *   ComfyUI's own GET /system_stats on 127.0.0.1; a process that ends first or never answers is a failed start with its log's
 *   last lines, and one that never answered is ended.
 * - Stop: only the process this run of the service started, through the handle it holds, and only when its command line
 *   (read by its PID) is the one started; asked to end first, then ended firmly with its tree (local/profiles.ts
 *   defaultTerminate). A command line that cannot be read does not block it: the held handle is that process and no other.
 * - Health: one GET /system_stats (version, device, VRAM and RAM), also read once when it answers and about every 15 s
 *   while it runs (with the memory guard's reading).
 * - The memory guard checks available RAM every 3 s and Windows desktop commit headroom twice a second. It starts no
 *   process. Two consecutive low RAM readings end every ComfyUI it started. Low commit capacity
 *   warns by default. Only profiles that opt in stop after two low commit readings. The
 *   timer stops when none runs. Gate G4: ComfyUI's own /interrupt and /free did not give the RAM back, ending it did.
 * - At quit: every ComfyUI this run started is stopped as Stop does (a launch profile's default; leaving one running is
 *   not offered, since the memory guard could not watch it after the app has gone).
 * - Generate (cockpit plan M3, generate.ts): workflows sent to a ComfyUI of ours while it runs. This class is its host: it
 *   says which profile may generate, and when ComfyUI ends (Stop, the memory guard, a crash, quit) a run in flight on it
 *   fails with that reason.
 * - One start for both modes of Image and video (2026-11-22): quickStart is the one way a ComfyUI is started with a default
 *   profile. The Advanced Workflow Editor's card calls it (POST /api/local-media/quick-start) and so does Creative Studio's
 *   Create when no ComfyUI of ours runs (studio.ts, through studioStart). What it does is pressPlan's: a ComfyUI of ours
 *   already running, starting or stopping is left as it is; else the profile asked for, else the first that can start
 *   (startableProfile); else a new one made for the first install found (dynamic VRAM, disk offload and ComfyUI-Manager on,
 *   the first free port from 8188 to 8199), then Start as above. So a ComfyUI started from either mode is the other's too.
 *   Nothing is started without the press.
 * - A restart ComfyUI asks for (2026-11-22): ComfyUI-Manager restarts ComfyUI after it installs a custom node. Each ComfyUI
 *   is started with `__COMFY_CLI_SESSION__` naming <dataDir>/local-media/sessions/<profile id>, the launcher's handshake
 *   comfy-cli uses: the Manager then writes `<that>.reboot` and exits instead of replacing itself with a process this
 *   service would not hold (its "legacy mode", os.execv). An exit with that file present while it was starting or running
 *   is a restart: the file is removed and the profile is started again with the same checks as Start (pause, the files'
 *   SHA-256, the card, the port, which it waits up to 15 s to be free), at most RESTART_MAX times between two presses of
 *   Start. Stop, the memory guard and quit are never followed by one.
 * - Creative Studio (studio.ts, 2026-11-22): this class is its host too. It says which ComfyUI Create uses (studioTarget,
 *   read from pressPlan), starts it through quickStart above with every check Start makes, and tells the Studio when a
 *   ComfyUI of ours answers, so it can ask which model files that ComfyUI has. settled() follows a restart ComfyUI asks for
 *   while it starts to the start after it, so Create waits for the ComfyUI that answers.
 */

const LOG_KEEP = 5, POLL_MS = 1_000, PROBE_MS = 2_000, GRACE_MS = 5_000, FIRM_MS = 5_000, STATS_MAX_BYTES = 1024 * 1024, CMDLINE_MS = 10_000;
/** How long a restart ComfyUI asked for waits for the port the process before it held to be free. */
const RESTART_PORT_WAIT_MS = 15_000;
/** Every this many guard readings, a running ComfyUI's /system_stats is read again (about every 15 s). */
const STATS_EVERY_TICKS = 5;
const GIB = 1024 ** 3;

// On Windows Electron reports the system commit limit and remaining commitment
// in KiB. Node-only servers and other platforms retain the physical RAM guard.
export function windowsCommitAvailable(): number | undefined {
  if (process.platform !== 'win32') return;
  try {
    const runtime = process as NodeJS.Process & { getSystemMemoryInfo?: () => { swapTotal: number; swapFree: number } };
    const m = runtime.getSystemMemoryInfo?.();
    if (m && Number.isSafeInteger(m.swapTotal) && m.swapTotal > 0 && Number.isSafeInteger(m.swapFree)
      && m.swapFree >= 0 && m.swapFree <= m.swapTotal) return m.swapFree * 1024;
  } catch { /* keep watching RAM if the platform cannot report commitment */ }
}
/** ComfyUI colours its log lines; the page shows the tail as plain text, so the colour codes are taken out of what it is
 * given (the log file keeps them). */
const ANSI = new RegExp(`${String.fromCharCode(27)}\\[[0-9;?]*[A-Za-z]`, 'g');
const plain = (line: string) => line.replace(ANSI, '');

type Spawn = (command: string, args: string[], options: SpawnOptions) => ChildProcess;

export interface LocalMediaOptions {
  dataDir: string;
  /** Other computers, for the ComfyUI there (away.ts, docs/SHARED-COMPUTE.md). */
  machines?: AwayOptions['machines'];
  /** What people in shared projects let this person use (shared.ts). */
  shared?: Pick<SharedMediaOptions, 'places' | 'look'>;
  /** The checkout the app runs from (refused as a folder to add). */
  repoRoot?: string;
  pause?: PauseGate;
  env?: NodeJS.ProcessEnv;
  spawn?: Spawn;
  terminate?: Terminate;
  pollMs?: number;
  graceMs?: number;
  now?: () => number;
  startLimitSec?: number;
  /** Who else holds a card label now (server/app.ts: launch profiles and configured endpoints). */
  cardCheck?: CardCheck;
  /** Card labels in use elsewhere, offered to the form so the same spelling is picked. */
  knownCards?: () => string[];
  /** The PC's available RAM in bytes (os.freemem). Tests inject readings. */
  availableMemory?: () => number;
  /** Windows system commit headroom, when the desktop runtime exposes it. */
  availableCommit?: () => number | undefined;
  guardEveryMs?: number;
  /** A process's command line by its PID, or null when it cannot be read. */
  commandLineOf?: (pid: number) => Promise<string | null>;
  statsMs?: number;
  platform?: NodeJS.Platform;
  /** The Generate tab (generate.ts): how often a run in flight is followed, how long a minute of its limit is, the view cap. Tests shorten them. */
  followEveryMs?: number;
  minuteMs?: number;
  viewMaxBytes?: number;
  /** The ports one press (either mode's) may give a new profile, in order (8188 to 8199). Tests use free ones. */
  quickPorts?: number[];
  /** Opt-in WP-7 ephemeral compute consumer hook (absent when LATTICE_NATIVE_COMPUTE is off). */
  compute?: () => CreativeStudioComputeHook | undefined;
  /** Creative Studio: how long each ask of ComfyUI's model files may take (studio.ts). Tests shorten it. */
  modelsMs?: number;
  /** Finding ComfyUI and installing a fresh copy (2026-11-23): the per-user home (config.paths.home), where a fresh copy
   * goes and where Documents, Desktop and Downloads are looked for. */
  home?: string;
  /** The model manager, whose download and one transfer at a time the install uses (absent while Local models is off). */
  library?: () => ModelLibrary | undefined;
  /** The hardware reading, for which card build to install. */
  hardware?: () => Promise<HardwareProfile | null>;
  /** Tests: the scan's process listing, roots, limits, clock and folder listing. */
  find?: Partial<FindOptions>;
  /** Tests: the install's release stand-in, tar, drive and the rest. */
  install?: Partial<ComfyInstallerOptions>;
  /** Tests: Creative Studio's Download the missing files: its Hugging Face stand-in, hosts, drive and the rest. */
  fetch?: Partial<MediaFetchOptions>;
}

interface Run {
  phase: 'starting' | 'running' | 'stopping' | 'stopped' | 'failed';
  startedAt: number;
  runningSince?: number;
  child?: ChildProcess;
  pid?: number;
  log: ServerLog;
  detail?: string;
  exited: boolean;
  exit: Promise<void>;
  settled: Promise<void>;
  port: number;
  /** The command line's own words this run must have when Stop reads it back. */
  marks: string[];
  stats?: ComfyStats;
  /** Set when the start timed out or the memory guard ended it: the end is reported failed with this. */
  failAfterEnd?: string;
  /** Restarts ComfyUI asked for since Start was pressed (this run is the nth). */
  restarts: number;
  /** This run's process ended asking to be started again; the next run is on its way. */
  restarting?: boolean;
  /** Stop was pressed while it restarted: the next run is not started. */
  cancelled?: boolean;
}

interface InstallsFile { version: typeof MEDIA_FILE_VERSION; installs: ComfyInstall[] }
interface ProfilesFile { version: typeof MEDIA_FILE_VERSION; profiles: MediaProfile[]; memoryFloorGiB: number; guardStops: Record<string, GuardStop> }

/** Windows: the command line of a PID through CIM (powershell.exe by its full path, no profile, 10 s). Elsewhere /proc. */
export function defaultCommandLineOf(pid: number, platform: NodeJS.Platform = process.platform): Promise<string | null> {
  if (!Number.isInteger(pid) || pid <= 0) return Promise.resolve(null);
  if (platform !== 'win32') { try { return Promise.resolve(fs.readFileSync(`/proc/${pid}/cmdline`, 'utf8').split('\0').filter(Boolean).join(' ') || null); } catch { return Promise.resolve(null); } }
  const ps = path.join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  return new Promise((resolve) => execFile(ps, ['-NoProfile', '-NonInteractive', '-Command', `(Get-CimInstance Win32_Process -Filter 'ProcessId=${pid}').CommandLine`], { windowsHide: true, timeout: CMDLINE_MS, maxBuffer: 256 * 1024 }, (err, stdout) => resolve(err ? null : String(stdout).trim() || null)));
}

/** One GET /system_stats on 127.0.0.1, with a time limit, never following a redirect, at most 1 MiB read. Never throws. */
export async function readSystemStats(port: number, ms = PROBE_MS, at = new Date().toISOString()): Promise<ComfyStats | undefined> {
  try {
    const r = await fetch(`http://127.0.0.1:${port}/system_stats`, { redirect: 'manual', signal: AbortSignal.timeout(ms), headers: { accept: 'application/json' } });
    if (r.status < 200 || r.status >= 300) { await r.body?.cancel().catch(() => undefined); return undefined; }
    const text = await r.text();
    if (text.length > STATS_MAX_BYTES) return undefined;
    return parseSystemStats(JSON.parse(text), at);
  } catch { return undefined; }
}

export class LocalMedia {
  private installs: ComfyInstall[] = [];
  private profiles: MediaProfile[] = [];
  private floorGiB = MEMORY_FLOOR_DEFAULT_GIB;
  private guardStops: Record<string, GuardStop> = {};
  private problems: string[] = [];
  private readonly runs = new Map<string, Run>();
  private readonly pending = new Set<string>();
  private closing = false;
  private guardTimer?: NodeJS.Timeout;
  private ticking = false;
  private low = 0;
  private lowCommit = 0;
  private lastCommit?: number;
  private ticks = 0;
  private lastAvailable?: number;
  private readonly spawn: Spawn;
  private readonly terminate: Terminate;
  /** The Generate tab: workflows, runs sent to a ComfyUI of ours that runs, and their files (generate.ts). */
  readonly generate: MediaGenerate;
  /** Creative Studio: recipes, one-press Create, the gallery (studio.ts). */
  readonly studio: MediaStudio;
  /** The same on the person's other computers (away.ts). */
  readonly away: AwayMedia;
  /** The same on a computer someone in a shared project shares with this person (shared.ts). */
  readonly shared: SharedMedia;
  /** What this PC's own Studio asks of it; a guest's Studio asks the same (guests.ts). */
  private readonly pcHost: StudioHost;
  /** The Advanced Workflow Editor's Add to Creative Studio: ComfyUI's own history read, a run's graph kept (from-editor.ts). */
  readonly fromEditor: EditorRuns;
  /** Download and install ComfyUI (comfy-install.ts). */
  readonly installer: ComfyInstaller;
  /** Creative Studio's Download the missing files (fetch.ts). */
  readonly fetcher: MediaFetch;
  /** The scan's last result, kept for this run of the service, and the scan under way. */
  private found?: FindResult;
  private scanning?: Promise<FindReport>;
  /** Last hardware reading cached for synchronous Creative Studio recipe resolution. */
  private lastHardware: HardwareProfile | null | undefined;
  private lastHardwareAt = 0;
  private readingHw?: Promise<void>;
  /** Cached portable-build card vendor per install root (from its start .bat scripts), for two-card PC matching. */
  private readonly installBuild = new Map<string, CardBuild | null>();
  constructor(private readonly opts: LocalMediaOptions) {
    this.spawn = opts.spawn ?? (nodeSpawn as Spawn);
    this.terminate = opts.terminate ?? defaultTerminate;
    this.load();
    this.installer = new ComfyInstaller({
      dataDir: opts.dataDir, repoRoot: opts.repoRoot, home: opts.home ?? os.homedir(), library: opts.library ?? (() => undefined), hardware: opts.hardware ?? (async () => null),
      record: (folder) => this.addInstalls({ folder }), pause: opts.pause, env: opts.env, platform: opts.platform, now: opts.now, ...opts.install,
    });
    this.away = new AwayMedia({ dir: this.dir(), generate: () => this.generate, machines: () => opts.machines?.(), installHere: (id) => this.installs.find(i => i.id === id), pause: opts.pause, closing: () => this.closing, now: () => this.now(), modelsMs: opts.modelsMs, viewMaxBytes: opts.viewMaxBytes, hub: opts.fetch });
    this.shared = new SharedMedia({ dir: this.dir(), generate: () => this.generate, places: opts.shared?.places ?? (() => []), look: opts.shared?.look ?? (async () => undefined), installHere: (id) => this.installs.find(i => i.id === id), pause: opts.pause, closing: () => this.closing, now: () => this.now(), viewMaxBytes: opts.viewMaxBytes });
    const elsewhere = (id: string) => this.away.has(id) || this.shared.has(id);
    this.generate = new MediaGenerate({
      dir: this.dir(), followEveryMs: opts.followEveryMs, minuteMs: opts.minuteMs, viewMaxBytes: opts.viewMaxBytes,
      // an own workflow added, changed or removed: Creative Studio asks a running ComfyUI for what its models need now
      changed: () => this.studio.workflowsChanged(),
      // this PC's memory says nothing about a run on another computer
      host: { checkMemory: (id, name) => { if (!elsewhere(id)) this.checkCommit(id, `Nothing was sent to ${name}.`); }, commitWarning: id => (elsewhere(id) ? undefined : this.commitWarning(id)), server: (id) => this.generateServer(id) ?? this.away.server(id) ?? this.shared.server(id), servers: () => this.profiles.flatMap((p) => { const s = this.generateServer(p.id); return typeof s === 'object' ? [{ id: p.id, ...s }] : []; }), pause: opts.pause, closing: () => this.closing, now: () => this.now() },
    });
    this.pcHost = {
        target: () => this.studioTarget(), startFor: (t) => this.studioStart(t), settled: (id) => this.settled(id), server: (id) => this.generateServer(id),
        runKey: (id) => { const r = this.runs.get(id); return r?.phase === 'running' && r.child && !r.exited ? `${id}:${r.runningSince ?? r.startedAt}` : undefined; },
        profile: (id) => { const p = this.profiles.find(x => x.id === id); return p ? this.view(p) : undefined; }, install: (id) => this.installs.find(i => i.id === id) ?? this.away.install(id) ?? this.shared.install(id),
        namesOnDisk: (id, folder) => { const p = this.profiles.find(x => x.id === id), i = p && this.installs.find(x => x.id === p.install); return i && namesOnDisk(i, folder); },
        card: () => this.studioCard().card,
        cardNote: () => this.studioCard().note,
        pause: opts.pause, closing: () => this.closing, now: () => this.now(),
    };
    this.studio = new MediaStudio({ generate: this.generate, modelsMs: opts.modelsMs, fetching: () => this.fetcher, compute: opts.compute, host: this.pcHost });
    this.fromEditor = new EditorRuns({ host: { server: (id) => this.generateServer(id) }, generate: this.generate, viewMaxBytes: opts.viewMaxBytes });
    this.fetcher = new MediaFetch({
      dataDir: opts.dataDir, repoRoot: opts.repoRoot, env: opts.env, platform: opts.platform, pause: opts.pause, now: opts.now, library: opts.library ?? (() => undefined), studio: () => this.studio, setup: this.installer,
      ...(opts.install?.run ? { run: opts.install.run } : {}), ...(opts.install?.tar ? { tar: opts.install.tar } : {}),
      host: {
        making: (id) => this.generate.busyWith(id)?.workflowName, aside: (id, work) => this.aside(id, work),
        target: () => this.studioTarget(), install: (id) => this.installs.find(i => i.id === id), server: (id) => this.generateServer(id),
        profile: (id) => { const p = this.profiles.find(x => x.id === id); return p ? this.view(p) : undefined; },
        runKey: (id) => { const r = this.runs.get(id); return r?.phase === 'running' && r.child && !r.exited ? `${id}:${r.runningSince ?? r.startedAt}` : undefined; },
      },
      ...opts.fetch,
    });
  }

  /** Creative Studio at one place ("Run on"): this PC, or another computer. */
  studioOn(place: unknown): MediaStudio { return typeof place !== 'string' || !place || place === 'pc' ? this.studio : this.shared.owns(place) ? this.shared.studio(place) : this.away.studio(place); }
  /** The Studio that has an attempt or shows it last; a run that was sent is in the one store, so any will do. */
  studioWith(id: string): MediaStudio { return [...this.away.made(), ...this.shared.made()].find((s) => s.holds(id)) ?? this.studio; }
  /** Where something can be made for someone this person's computers are shared with (guests.ts): this PC and their other ones. */
  spots(): GuestSpot[] {
    const stop = async () => { const t = this.pcHost.target(); if (t.kind === 'running' || t.kind === 'starting') await this.stop(t.profile); };
    return [{ place: 'pc', computer: 'pc', label: 'PC', host: this.pcHost, owner: this.studio, stop }, ...this.away.spots()];
  }
  async studioReport(place?: unknown): Promise<StudioReport> {
    const at = typeof place === 'string' && place && place !== 'pc' ? place : 'pc';
    const report = at === 'pc' ? this.studio.report() : this.shared.owns(at) ? await this.shared.report(at) : await this.away.report(at), others = [...this.away.places(), ...this.shared.places()];
    return others.length || at !== 'pc' ? { ...report, on: at, places: [{ id: 'pc', label: 'This PC', kind: 'pc', ready: true, ...(this.studio.preparing || this.generate.busyOn() ? { busy: true as const } : {}) }, ...others] } : report;
  }
  async startFetch(raw: unknown): Promise<void> {
    const b = (raw && typeof raw === 'object' ? raw : {}) as { on?: unknown; recipe?: unknown };
    if (this.studioOn(b.on) === this.studio) await this.fetcher.start(raw); else if (this.shared.owns(b.on as string)) throw coded('Only its owner adds files to that computer.', 'CONFLICT'); else await this.away.startFetch(b.on as string, b.recipe);
  }
  async cancelFetch(place: unknown): Promise<void> { if (this.studioOn(place) === this.studio) await this.fetcher.cancel(); else if (!this.shared.owns(place as string)) await this.away.cancelFetch(place as string); }

  /** Gated WP-7 compute picker targets for Creative Studio; stays local-only when LATTICE_NATIVE_COMPUTE is off. */
  computeTargets() { return this.studio.computeTargets(); }

  /** Refresh the cached hardware reading (non-throwing; uses the service's hardware provider when given). */
  async refreshHardware(): Promise<void> {
    if (!this.opts.hardware) return;
    if (!this.readingHw) {
      this.readingHw = this.opts.hardware().then(
        (hw) => { this.lastHardware = hw; this.lastHardwareAt = this.now(); },
        () => { this.lastHardware = null; this.lastHardwareAt = this.now(); },
      ).finally(() => { this.readingHw = undefined; });
    }
    await this.readingHw;
  }

  /**
   * Ensure a hardware reading exists without blocking polled routes (F4, 2026-11-26): awaits only the very first reading
   * (or when `force` is set); after that returns the cached reading immediately and refreshes in the background once stale.
   */
  async ensureHardware(force = false): Promise<void> {
    if (!this.opts.hardware) return;
    if (force || this.lastHardware === undefined) { await this.refreshHardware(); return; }
    if (!this.readingHw && this.now() - this.lastHardwareAt >= 60_000) void this.refreshHardware();
  }

  /** Which card build a portable install's start scripts name (cached per root folder). */
  private buildOf(install: ComfyInstall | undefined): CardBuild | undefined {
    if (!install || install.kind !== 'portable') return undefined;
    const key = path.resolve(install.root).toLowerCase();
    if (this.installBuild.has(key)) return this.installBuild.get(key) ?? undefined;
    let found: CardBuild | undefined;
    try { found = cardFromNames(fs.readdirSync(install.root)); } catch { found = undefined; }
    this.installBuild.set(key, found ?? null);
    return found;
  }

  /**
   * The graphics card Creative Studio resolves recipes against (F3 + B1, 2026-11-26):
   *  - When ComfyUI is running, its own /system_stats device (the exact card it runs on).
   *  - Otherwise, the cached hardware reading matched to the target profile's card tag or the target install's build vendor
   *    (so two-card PCs resolve the same card before and after ComfyUI starts).
   *  - When hardware reading failed or returned no adapters, returns card: undefined with a plain note (never refused).
   */
  private studioCard(): { card?: MediaCardInfo | null; note?: string } {
    const t = this.studioTarget();
    if (t.kind === 'running') {
      const live = cardFromComfyStats(this.runs.get(t.profile)?.stats);
      if (live) {
        // N1: if hardware reading already knows this adapter is integrated (e.g. via vulkaninfo), preserve that on live stats
        if (!live.integrated && this.lastHardware?.gpus.some((g) => g.integrated.value === true && g.name.toLowerCase() === live.name.toLowerCase())) {
          return { card: { ...live, integrated: true } };
        }
        return { card: live };
      }
    }
    if (this.lastHardware === undefined && this.opts.hardware && !this.readingHw) void this.refreshHardware();
    if (this.lastHardware === undefined) return {};
    if (this.lastHardware === null) return { card: null, note: 'This PC\'s graphics card could not be read; showing the smaller model files when none are on disk.' };
    const prof = t.kind === 'start' || t.kind === 'starting' || t.kind === 'stopping' || t.kind === 'running' ? this.profiles.find(p => p.id === t.profile) : undefined;
    const inst = t.kind === 'new' ? this.installs.find(i => i.id === t.install) : prof ? this.installs.find(i => i.id === prof.install) : this.installs[0];
    const card = cardFromHardware(this.lastHardware, { preferVendor: this.buildOf(inst), preferCard: prof?.card });
    if (!card) return { card: null, note: 'This PC\'s graphics card could not be read; showing the smaller model files when none are on disk.' };
    return { card };
  }

  /** The ComfyUI Creative Studio's Create uses now (studio.ts says what it does with each): the one start's plan. */
  private studioTarget(): StudioTarget {
    const plan = this.pressPlan();
    if (plan.kind === 'new') return { kind: 'new', install: plan.install.id };
    if (plan.kind === 'none') return { kind: 'none', ...(plan.why ? { why: plan.why } : {}) };
    return { kind: plan.kind, profile: plan.p.id, name: plan.p.name };
  }

  /** Start the ComfyUI Create uses through the one start (quickStart), which makes its profile first when none can start. */
  private async studioStart(t: Extract<StudioTarget, { kind: 'start' | 'new' }>): Promise<string> {
    return (await this.quickStart(t.kind === 'start' ? { profile: t.profile } : {})).profile.profile.id;
  }

  /** A profile's ComfyUI may generate while this run of the service started it and it runs (it answered /system_stats). */
  private generateServer(id: string): GenerateServer | string | undefined {
    const p = this.profiles.find(x => x.id === id);
    if (!p) return undefined;
    const run = this.runs.get(id), install = this.installs.find(i => i.id === p.install);
    if (!run || run.phase !== 'running' || !run.child || run.exited) return `${p.name} is not running. Start it on the Servers tab first.`;
    if (!install) return `The install ${p.name} uses was removed.`;
    return { name: p.name, port: run.port, install, ...(p.card ? { card: p.card } : {}) };
  }

  private now() { return this.opts.now?.() ?? Date.now(); }
  private iso() { return new Date(this.now()).toISOString(); }
  private dir() { return path.join(this.opts.dataDir, 'local-media'); }
  private logDir() { return path.join(this.dir(), 'logs'); }
  private installsFile() { return path.join(this.dir(), 'installs.json'); }
  private profilesFile() { return path.join(this.dir(), 'profiles.json'); }
  private floorBytes() { return this.floorGiB * GIB; }
  /** The launcher's session path a profile's ComfyUI is given (`__COMFY_CLI_SESSION__`); ComfyUI-Manager writes `<it>.reboot`. */
  sessionOf(id: string) { return path.join(this.dir(), 'sessions', id); }
  private rebootMarker(id: string) { return `${this.sessionOf(id)}.reboot`; }
  /** Whether ComfyUI asked to be started again (its marker is there); the marker is removed either way. */
  private takeRestart(id: string): boolean {
    const file = this.rebootMarker(id);
    let asked = false;
    try { asked = fs.statSync(file).isFile(); } catch { return false; }
    try { fs.rmSync(file, { force: true }); } catch { /* removed before the next start */ }
    return asked;
  }

  // ------------------------------------------------------------------------------------------------ the stored state

  private load(): void {
    const read = <T>(file: string, what: string): Partial<T> | undefined => {
      if (!fs.existsSync(file)) return undefined;
      try {
        const v = JSON.parse(fs.readFileSync(file, 'utf8')) as Partial<T> & { version?: unknown };
        if (v?.version !== MEDIA_FILE_VERSION) throw new Error('not a file this build knows');
        return v;
      } catch (error) { this.problems.push(`data/local-media/${what} could not be read (${(error as Error).message}); it is left as it is until something is saved.`); return undefined; }
    };
    const inst = read<InstallsFile>(this.installsFile(), 'installs.json');
    for (const raw of (Array.isArray(inst?.installs) ? inst.installs : []).slice(0, MAX_MEDIA_INSTALLS)) {
      const bad = installRecordProblem(raw);
      if (bad) this.problems.push(`data/local-media/installs.json: a recorded install was left out (${bad}).`); else this.installs.push(raw);
    }
    const prof = read<ProfilesFile>(this.profilesFile(), 'profiles.json');
    for (const [i, raw] of (Array.isArray(prof?.profiles) ? prof.profiles : []).slice(0, MAX_MEDIA_PROFILES).entries()) {
      const problems = mediaProfileProblems(raw);
      if (problems.length || !MEDIA_ID.test(String(raw?.id))) { this.problems.push(`Profile ${i + 1} was left out: ${problems[0] ?? 'its id is not valid'}`); continue; }
      this.profiles.push(normaliseMediaProfile(raw, raw.id));
    }
    if (prof?.memoryFloorGiB !== undefined) { if (floorProblem(prof.memoryFloorGiB)) this.problems.push('data/local-media/profiles.json: the memory floor was not a whole number of GiB from 1 to 32; the default 4 GiB is used.'); else this.floorGiB = prof.memoryFloorGiB; }
    if (prof?.guardStops && typeof prof.guardStops === 'object') for (const [id, g] of Object.entries(prof.guardStops)) if (this.profiles.some(p => p.id === id) && g && typeof g.at === 'string' && typeof g.availableBytes === 'number' && typeof g.floorBytes === 'number') this.guardStops[id] = { at: g.at, availableBytes: g.availableBytes, floorBytes: g.floorBytes, confirmed: g.confirmed !== false, ...(g.resource === 'commit' ? { resource: 'commit' } : {}) };
  }
  private saveInstalls(): void { writeDurable(this.installsFile(), JSON.stringify({ version: MEDIA_FILE_VERSION, installs: this.installs } satisfies InstallsFile, null, 2)); }
  private saveProfiles(): void { writeDurable(this.profilesFile(), JSON.stringify({ version: MEDIA_FILE_VERSION, profiles: this.profiles, memoryFloorGiB: this.floorGiB, guardStops: this.guardStops } satisfies ProfilesFile, null, 2)); }

  private newId(taken: (id: string) => boolean): string {
    let id = randomBytes(4).toString('hex');
    while (taken(id)) id = randomBytes(4).toString('hex');
    return id;
  }
  private findInstall(id: string): ComfyInstall {
    const i = this.installs.find(x => x.id === id);
    if (!i) throw coded('There is no ComfyUI install with that id.', 'NOT_FOUND');
    return i;
  }
  private findProfile(id: string): MediaProfile {
    const p = this.profiles.find(x => x.id === id);
    if (!p) throw coded('There is no ComfyUI profile with that id.', 'NOT_FOUND');
    return p;
  }
  private active(id: string): boolean { const r = this.runs.get(id); return this.pending.has(id) || !!r && (r.phase === 'starting' || r.phase === 'running' || r.phase === 'stopping'); }
  private ours(): Array<[string, Run]> { return [...this.runs.entries()].filter(([, r]) => (r.phase === 'starting' || r.phase === 'running') && !!r.child && !r.exited); }

  // ------------------------------------------------------------------------------------------------ installs

  /** Add a folder: every ComfyUI found in it (or one level down) that is not recorded yet. A manual install needs its Python. */
  async addInstalls(raw: unknown): Promise<InstallsAdded> {
    this.refuseWhileClosing();
    const body = (raw ?? {}) as { folder?: unknown; python?: unknown };
    const bad = mediaFolderProblem(body.folder, { dataDir: this.opts.dataDir, repoRoot: this.opts.repoRoot, env: this.opts.env, platform: this.opts.platform });
    if (bad) throw coded(bad, 'BAD_REQUEST');
    const folder = path.resolve((body.folder as string).trim());
    const { found, notes } = findInstalls(folder);
    if (!found.length) throw coded([`No ComfyUI install was found in ${folder} or in the folders directly in it. A portable build has python_embeded\\python.exe beside ComfyUI\\main.py; a manual install has main.py beside a comfy folder.`, ...notes].join(' '), 'BAD_REQUEST');
    const python = body.python === undefined || body.python === '' ? undefined : body.python;
    const added: MediaInstallView[] = [], out = [...notes];
    for (const f of found) {
      if (this.installs.some(i => samePath(i.root, f.root))) { out.push(`${f.root} is already added.`); continue; }
      let withPython: FoundInstall & { python: string };
      if (f.kind === 'manual') {
        if (python === undefined) { out.push(`${f.root} is a manual install of ComfyUI: name its Python (the python.exe of its virtual environment) and add the folder again.`); continue; }
        const p = pythonProblem(python);
        if (p) throw coded(p, 'BAD_REQUEST');
        withPython = { ...f, python: path.resolve((python as string).trim()) };
      } else withPython = f as FoundInstall & { python: string };
      if (this.installs.length >= MAX_MEDIA_INSTALLS) { out.push(`There are already ${MAX_MEDIA_INSTALLS} installs; ${f.root} was not added.`); break; }
      const rec = await recordOf(withPython, folder, this.newId(id => this.installs.some(i => i.id === id)), this.iso());
      this.installs.push(rec);
      added.push(this.installView(rec));
    }
    if (added.length) this.saveInstalls();
    else throw coded(out.join(' '), found.some(f => f.kind === 'manual') && python === undefined ? 'BAD_REQUEST' : 'CONFLICT');
    return { added, notes: out };
  }

  /** Record an install as it is now: its files' SHA-256, its version, its nodes and its model paths (after an update). */
  async readAgain(id: string): Promise<MediaInstallView> {
    this.refuseWhileClosing();
    const i = this.findInstall(id);
    const running = this.profiles.filter(p => p.install === id && this.active(p.id));
    if (running.length) throw coded(`Stop ${running.map(p => p.name).join(' and ')} before reading the install again.`, 'CONFLICT');
    const gone = installProblem(i);
    if (gone) throw coded(`${gone} Nothing was recorded.`, 'BAD_REQUEST');
    if (i.kind === 'manual') { const p = pythonProblem(i.python); if (p) throw coded(p, 'BAD_REQUEST'); }
    const rec = await recordOf({ kind: i.kind, root: i.root, python: i.python, main: mainOf(i), mainArg: i.mainArg }, i.folder, i.id, this.iso());
    this.installs = this.installs.map(x => (x.id === id ? rec : x));
    this.saveInstalls();
    return this.installView(rec);
  }

  /** Forget an install (its files are not touched). Refused while a profile runs it. */
  removeInstall(id: string): { removed: string } {
    const i = this.findInstall(id);
    const using = this.profiles.filter(p => p.install === id);
    if (using.length) throw coded(`${using.map(p => p.name).join(' and ')} ${using.length === 1 ? 'uses' : 'use'} this install. Remove ${using.length === 1 ? 'that profile' : 'those profiles'} first.`, 'CONFLICT');
    this.installs = this.installs.filter(x => x.id !== id);
    this.saveInstalls();
    return { removed: i.id };
  }

  private installView(i: ComfyInstall): MediaInstallView {
    const problem = installProblem(i);
    return { install: i, profiles: this.profiles.filter(p => p.install === i.id).map(p => p.name), ...(problem ? { problem } : {}), managerPackage: hasManagerPackage(i) };
  }

  // ------------------------------------------------------------------------------------------------ profiles

  /** Every check of a profile: its shape, that its install is added, and that its port is free (its own server holds its own). */
  async validate(raw: unknown, id?: string): Promise<MediaProfile> {
    const problems = mediaProfileProblems(raw);
    if (problems.length) throw coded(problems.join(' '), 'BAD_REQUEST');
    const p = normaliseMediaProfile(raw as MediaProfileInput, id ?? 'pending0');
    if (!this.installs.some(i => i.id === p.install)) throw coded('That install is not added. Add its folder on the ComfyUI tab first.', 'BAD_REQUEST');
    const run = id ? this.runs.get(id) : undefined;
    const holdsIt = !!run && run.port === p.port && this.active(id!);
    if (!holdsIt && await portInUse(p.port)) throw coded(`127.0.0.1:${p.port} is already in use by another program. Choose another port above 1024.`, 'BAD_REQUEST');
    return p;
  }

  async createProfile(raw: unknown): Promise<MediaProfileView> {
    if (this.profiles.length >= MAX_MEDIA_PROFILES) throw coded(`There are already ${MAX_MEDIA_PROFILES} ComfyUI profiles.`, 'CONFLICT');
    const p = await this.validate(raw, this.newId(id => this.profiles.some(x => x.id === id)));
    this.profiles.push(p); this.saveProfiles();
    return this.view(p);
  }

  async updateProfile(id: string, raw: unknown): Promise<MediaProfileView> {
    this.findProfile(id);
    if (this.active(id)) throw coded('Stop ComfyUI before changing this profile.', 'CONFLICT');
    const p = await this.validate(raw, id);
    this.profiles = this.profiles.map(x => (x.id === id ? p : x)); this.saveProfiles();
    return this.view(p);
  }

  removeProfile(id: string): { removed: string } {
    const p = this.findProfile(id);
    if (this.active(id)) throw coded('Stop ComfyUI before removing this profile.', 'CONFLICT');
    this.profiles = this.profiles.filter(x => x.id !== id); this.runs.delete(id); delete this.guardStops[id]; this.saveProfiles();
    return { removed: p.id };
  }

  private stopsOnLowCommit(id: string): boolean {
    return this.profiles.find(p => p.id === id)?.stopOnLowCommit === true;
  }

  private commitWarning(id: string): string | undefined {
    if (this.lastCommit === undefined || this.lastCommit >= this.floorBytes()) return undefined;
    const action = this.stopsOnLowCommit(id) ? 'This profile stops after two low readings in a row.' : 'This profile will keep running. Windows may run out of memory.';
    return `Windows has ${commitSpaceText(this.lastCommit)} left before its commit limit, below the ${gibText(this.floorBytes())} floor. ${action}`;
  }

  private checkCommit(id: string, action: string): void {
    const commit = this.lastCommit = (this.opts.availableCommit ?? windowsCommitAvailable)();
    if (commit !== undefined && commit < this.floorBytes() && this.stopsOnLowCommit(id)) {
      throw coded(`Windows has ${commitSpaceText(commit)} left before its commit limit, below the ${gibText(this.floorBytes())} memory floor. ${action} Free memory and try again.`, 'CONFLICT');
    }
  }

  /** The memory floor the guard ends ComfyUI under, in whole GiB. */
  setFloor(raw: unknown): { memoryFloorGiB: number } {
    const bad = floorProblem(raw);
    if (bad) throw coded(bad, 'BAD_REQUEST');
    if (raw !== this.floorGiB) this.low = this.lowCommit = 0;
    this.floorGiB = raw as number; this.saveProfiles();
    return { memoryFloorGiB: this.floorGiB };
  }

  // ------------------------------------------------------------------------------------------------ what is shown

  view(p: MediaProfile): MediaProfileView {
    const install = this.installs.find(i => i.id === p.install), run = this.runs.get(p.id);
    let command: MediaProfileView['command'], commandProblem: string | undefined;
    // an install whose folder is gone starts nothing, so no press picks this profile (startableProfile), here or in the client
    const gone = install && installProblem(install);
    if (gone) commandProblem = gone;
    else if (install) { try { command = comfyCommand(install, p); } catch (error) { commandProblem = (error as Error).message; } }
    else commandProblem = 'Its install was removed. Choose another install for this profile.';
    const state: MediaProfileView['state'] = run && run.phase !== 'stopped' ? run.phase : 'stopped';
    const ours = state === 'starting' || state === 'running' || state === 'stopping';
    const since = state === 'running' && run?.runningSince ? run.runningSince : ours ? run!.startedAt : undefined;
    const g = this.guardStops[p.id];
    const warning = ours && this.commitWarning(p.id);
    return {
      profile: p, ...(install ? { installLabel: installLabel(install) } : {}), ...(command ? { command } : {}), ...(commandProblem ? { commandProblem } : {}), state,
      ...(since ? { since: new Date(since).toISOString() } : {}), ...(ours && run?.pid && !run.restarting ? { pid: run.pid } : {}), ...(run?.detail ? { detail: run.detail } : {}),
      ...(run ? { lines: run.log.tail(12).map(plain) } : {}), ...(state === 'running' && run?.stats ? { stats: run.stats } : {}), ...(state === 'running' ? { url: `http://127.0.0.1:${p.port}` } : {}),
      ...(warning ? { commitWarning: warning } : {}), ...(g ? { guardStop: g } : {}), ...(state === 'starting' && run?.restarting ? { restarting: true } : {}), ...(ours && run?.restarts ? { restarts: run.restarts } : {}),
    };
  }

  report(): MediaReport {
    const known = new Set<string>();
    for (const c of [...(this.opts.knownCards?.() ?? []), ...this.profiles.map(p => p.card ?? '')]) if (c.trim() && ![...known].some(k => sameCard(k, c))) known.add(c.trim());
    return {
      installs: this.installs.map(i => this.installView(i)), profiles: this.profiles.map(p => this.view(p)), memoryFloorGiB: this.floorGiB,
      guard: { watching: !!this.guardTimer, everySec: Math.round((this.opts.guardEveryMs ?? GUARD_EVERY_MS) / 1000), ...(this.lastAvailable !== undefined ? { lastAvailableBytes: this.lastAvailable } : {}), ...(this.lastCommit !== undefined ? { commitAvailableBytes: this.lastCommit } : {}) },
      knownCards: [...known], startLimitSec: this.limitSec(), ...(this.problems.length ? { problems: [...this.problems] } : {}),
    };
  }

  // ------------------------------------------------------------------------------------------------ find it, or install it

  /** The scan's last result (each candidate marked again against the installs added since) with the install's plan and
   * progress. Reads state only: it never scans, asks GitHub or reads the hardware. */
  finder(): FinderReport {
    return { find: this.findView(), install: this.installer.report(this.opts.library?.() ? undefined : 'Download and install needs Local models\' downloader, and the Local models module is off in this service.') };
  }

  private findView(): FindReport {
    if (!this.found) return { state: this.scanning ? 'scanning' : 'never', candidates: [], notes: [], limits: { ...FIND_LIMITS, ...this.opts.find?.limits } };
    const added = this.installs.map(i => i.root);
    const candidates = orderCandidates(this.found.candidates.map(({ added: _was, ...c }) => (added.some(a => samePath(a, c.root)) ? { ...c, added: true } : c)));
    return { ...this.found, state: this.scanning ? 'scanning' : 'done', candidates };
  }

  /** Look for ComfyUI on this PC now (find.ts): reading only, bounded, one powershell.exe. One at a time: a second press
   * joins the look under way. The result is kept for this run of the service. */
  async scan(): Promise<FindReport> {
    this.refuseWhileClosing();
    if (!this.scanning) {
      this.scanning = findComfyInstalls({ dataDir: this.opts.dataDir, repoRoot: this.opts.repoRoot, env: this.opts.env, platform: this.opts.platform, ...(this.opts.home ? { home: this.opts.home } : {}), added: this.installs.map(i => i.root), ...this.opts.find })
        .then((r) => { this.found = r; return this.findView(); })
        .finally(() => { this.scanning = undefined; });
    }
    await this.scanning;
    return this.findView();
  }

  get(id: string): MediaProfileView { return this.view(this.findProfile(id)); }

  /** The profiles whose ComfyUI of ours is starting, running or stopping on that card label (the shared card tag). */
  cardHolders(card: string): CardHolder[] {
    return this.profiles.filter(p => sameCard(p.card, card) && this.active(p.id)).map(p => ({ kind: 'comfyui', id: p.id, label: p.name }));
  }

  // ------------------------------------------------------------------------------------------------ start, stop, health

  private limitSec() { return this.opts.startLimitSec ?? COMFY_START_LIMIT_SEC; }
  private refuseWhileClosing() { if (this.closing) throw coded('Lattice Aspect is shutting down; nothing new starts.', 'UNAVAILABLE'); }

  /** Start a profile's ComfyUI. Returns at once with "starting"; settled(id) resolves once it answers or has failed. */
  async start(id: string): Promise<MediaProfileView> {
    const p = this.findProfile(id);
    if (this.active(id)) return this.view(p);
    this.refuseWhileClosing();
    const held = this.opts.pause?.holding();
    if (held) throw coded(`${held} ${p.name} was not started.`, 'PAUSED');
    const install = this.installs.find(i => i.id === p.install);
    if (!install) throw coded(`The install ${p.name} uses was removed, so it was not started. Choose another install for it.`, 'BAD_REQUEST');
    let command: ReturnType<typeof comfyCommand>;
    try { command = comfyCommand(install, p); } catch (error) { throw coded((error as Error).message, 'BAD_REQUEST'); }
    this.pending.add(id);
    try {
      await this.preflight(p, install);
      this.launch(p, install, command, 0);
    } finally { this.pending.delete(id); }
    return this.view(p);
  }

  /**
   * Every check before a start (Start, one press and a restart ComfyUI asked for alike): the install's files there and the
   * ones recorded, the card free, the port free (a restart waits up to `portWaitMs` for the ending process's port), not
   * paused, not shutting down. Throws the refusal; runs nothing.
   */
  private async preflight(p: MediaProfile, install: ComfyInstall, portWaitMs = 0): Promise<void> {
    this.checkCommit(p.id, `${p.name} was not started.`);
    const gone = installProblem(install);
    if (gone) throw coded(`${gone} ${p.name} was not started.`, 'BAD_REQUEST');
    // the files must be the ones recorded when the install was added or last read (as an installed engine's program is)
    const [py, main] = await Promise.all([sha256Of(install.python).catch(() => ''), sha256Of(mainOf(install)).catch(() => '')]);
    const changed = [...(py !== install.pythonSha256 ? [install.python] : []), ...(main !== install.mainSha256 ? [mainOf(install)] : [])];
    if (changed.length) throw coded(`${changed.join(' and ')} ${changed.length === 1 ? 'is not the file' : 'are not the files'} recorded when this install was added. If you updated ComfyUI, press Read again on the ComfyUI tab to record ${changed.length === 1 ? 'it' : 'them'}; ${p.name} was not started.`, 'BAD_REQUEST');
    if (p.card) {
      const mine = this.cardHolders(p.card).find(h => h.id !== p.id);
      const holder = mine ?? await this.opts.cardCheck?.(p.card, { kind: 'comfyui', id: p.id });
      if (holder) throw coded(cardHeldText(holder, p.card, p.name), 'CONFLICT');
    }
    for (const until = Date.now() + portWaitMs; await portInUse(p.port);) {
      if (Date.now() >= until) throw coded(`Something is already listening on 127.0.0.1:${p.port}, so ${p.name} wasn’t started. Stop it or choose another port above 1024.`, 'CONFLICT');
      await new Promise(r => setTimeout(r, 250));
    }
    const late = this.opts.pause?.holding();
    if (late) throw coded(`${late} ${p.name} was not started.`, 'PAUSED');
    this.refuseWhileClosing();
  }

  /**
   * What one press does now, for either mode (the editor's card and Creative Studio's Create): a ComfyUI of ours that is
   * running, starting or stopping, in that order (only the one asked for, when one is); else the profile to start, the one
   * asked for when it can start, else the first that can (startableProfile); else a new profile for the first install whose
   * files are there; else none, with why when an install is added but not usable. Reads state only.
   */
  private pressPlan(preferred?: string): { kind: 'running' | 'starting' | 'stopping' | 'start'; p: MediaProfile } | { kind: 'new'; install: ComfyInstall } | { kind: 'none'; why?: string } {
    const phase = (p: MediaProfile) => typeof this.generateServer(p.id) === 'object' ? 'running' as const : this.pending.has(p.id) || this.runs.get(p.id)?.phase === 'starting' ? 'starting' as const : this.active(p.id) ? 'stopping' as const : undefined;
    const pool = preferred ? this.profiles.filter(p => p.id === preferred) : this.profiles;
    for (const kind of ['running', 'starting', 'stopping'] as const) { const p = pool.find(x => phase(x) === kind); if (p) return { kind, p }; }
    const chosen = startableProfile(this.profiles.map(p => this.view(p)), preferred);
    if (chosen) return { kind: 'start', p: chosen.profile };
    const install = this.installs.find(i => !installProblem(i));
    if (install) return { kind: 'new', install };
    return this.installs.length ? { kind: 'none', why: `The ComfyUI added is not usable now: ${installProblem(this.installs[0]!)} Read it again or add it again under Setup.` } : { kind: 'none' };
  }

  /**
   * The one start (2026-11-22), for both modes: the Advanced Workflow Editor's card (POST /api/local-media/quick-start) and
   * Creative Studio's Create (studioStart). It does what pressPlan says: one already running, starting or stopping is left
   * as it is; else Start for the profile it names; else a new one for the first install whose files are there (dynamic
   * VRAM, disk offload and ComfyUI-Manager on, the first port from 8188 to 8199 that is free and no other profile uses),
   * then Start, with every check Start has.
   */
  async quickStart(raw: unknown): Promise<QuickStarted> {
    this.refuseWhileClosing();
    const body = (raw ?? {}) as { profile?: unknown };
    if (body.profile !== undefined && (typeof body.profile !== 'string' || !MEDIA_ID.test(body.profile))) throw coded('"profile" must be the id of a ComfyUI profile.', 'BAD_REQUEST');
    const held = this.opts.pause?.holding();
    if (held) throw coded(`${held} ComfyUI was not started.`, 'PAUSED');
    if (typeof body.profile === 'string') this.findProfile(body.profile);
    const plan = this.pressPlan(body.profile as string | undefined);
    if (plan.kind === 'none') throw coded(plan.why ?? 'No ComfyUI is added yet. Add the folder it is in under Setup first.', 'BAD_REQUEST');
    if (plan.kind !== 'new') return { profile: plan.kind === 'start' ? await this.start(plan.p.id) : this.view(plan.p), created: false };
    const install = plan.install;
    let port = 0;
    const ports = this.opts.quickPorts ?? Array.from({ length: QUICK_PORT_LAST - QUICK_PORT_FIRST + 1 }, (_, i) => QUICK_PORT_FIRST + i);
    for (const n of ports) if (!this.profiles.some(p => p.port === n) && !(await portInUse(n))) { port = n; break; }
    if (!port) throw coded(`Ports ${QUICK_PORT_FIRST} to ${QUICK_PORT_LAST} are all in use, so no profile was made. Add one with another port under Setup.`, 'CONFLICT');
    // ComfyUI-Manager on only when the install has its package (2026-11-23: a fresh portable build has none, and the switch
    // then only makes ComfyUI print a warning); nothing is installed for it
    const made = await this.createProfile({ name: 'ComfyUI', install: install.id, port, memory: [...NEW_PROFILE_MEMORY], manager: hasManagerPackage(install) });
    return { profile: await this.start(made.profile.id), created: true };
  }

  /**
   * Work on an install that its ComfyUI may not run beside (an add-on: its Python's packages change, and ComfyUI loads one only
   * when it starts): the ComfyUI of that profile is stopped, the work done, and it is started again however the work ended.
   * Returns why it does not run again, when it does not. One that was not running is not started.
   */
  private async aside(id: string, work: () => Promise<void>): Promise<string | undefined> {
    const up = typeof this.generateServer(id) === 'object';
    if (up) {
      const making = this.generate.busyWith(id);
      if (making) throw coded(`ComfyUI is making ${making.workflowName}, so it was not stopped for the add-on. Wait for that to finish.`, 'CONFLICT');
      await this.stop(id);
      if (this.active(id)) throw coded('ComfyUI did not stop, so nothing was added to it.', 'CONFLICT');
    }
    let again: string | undefined;
    try { await work(); } finally {
      if (up && !this.closing) again = await this.start(id).then(() => this.settled(id)).then(() => (typeof this.generateServer(id) === 'object' ? undefined : this.view(this.findProfile(id)).detail ?? 'it did not answer.'), (error: Error) => error.message);
    }
    return again;
  }

  /** ComfyUI asked to be started again (ComfyUI-Manager): the same checks as Start, then the same command. */
  private async restart(id: string, old: Run): Promise<void> {
    const p = this.profiles.find(x => x.id === id);
    const fail = (why: string) => { if (this.runs.get(id) === old && old.restarting) Object.assign(old, { phase: 'failed', restarting: false, detail: `${p?.name ?? 'ComfyUI'} asked to be started again, and Lattice Aspect did not: ${why}` }); };
    if (!p) return fail('its profile was removed.');
    if (old.restarts >= RESTART_MAX) return fail(`it asked ${RESTART_MAX} times since Start was pressed. Start it again when it should run.`);
    const install = this.installs.find(i => i.id === p.install);
    if (!install) return fail('its install was removed.');
    try {
      const command = comfyCommand(install, p);
      await this.preflight(p, install, RESTART_PORT_WAIT_MS);
      if (this.runs.get(id) !== old || old.cancelled || !old.restarting || this.closing) return;
      this.launch(p, install, command, old.restarts + 1);
    } catch (error) { fail((error as Error).message); }
  }

  private launch(p: MediaProfile, install: ComfyInstall, command: ReturnType<typeof comfyCommand>, restarts: number): void {
    fs.mkdirSync(this.logDir(), { recursive: true });
    fs.mkdirSync(path.dirname(this.sessionOf(p.id)), { recursive: true });
    fs.rmSync(this.rebootMarker(p.id), { force: true });
    this.prune(p.id);
    const started = this.now(), stamp = new Date(started).toISOString().replace(/[:.]/g, '-'), file = path.join(this.logDir(), `${p.id}-${stamp}.log`);
    fs.writeFileSync(file, '');
    const log = new ServerLog(file, false);
    let exitDone!: () => void, settleDone!: () => void;
    const run: Run = { phase: 'starting', startedAt: started, log, exited: false, exit: new Promise<void>(r => { exitDone = r; }), settled: new Promise<void>(r => { settleDone = r; }), port: p.port, marks: [install.mainArg.replace(/\\/g, '/').split('/').pop()!, '--port', String(p.port), '--listen', '127.0.0.1'], restarts };
    this.runs.set(p.id, run);
    if (this.guardStops[p.id]) { delete this.guardStops[p.id]; this.saveProfiles(); }
    log.note(`${new Date(started).toISOString()} ${restarts ? `starting ${p.name} again, as it asked (restart ${restarts} of at most ${RESTART_MAX})` : `starting ${p.name}`}: ${command.line} (in ${command.cwd}); __COMFY_CLI_SESSION__ names ${this.sessionOf(p.id)}, so a restart ComfyUI-Manager asks for comes back here`);
    let child: ChildProcess;
    try {
      child = this.spawn(command.command, command.args, { cwd: command.cwd, windowsHide: true, shell: false, env: { ...launcherEnv(this.opts.env ?? process.env), ...command.env, __COMFY_CLI_SESSION__: this.sessionOf(p.id) }, stdio: ['ignore', 'pipe', 'pipe'] });
    } catch (error) {
      Object.assign(run, { phase: 'failed', exited: true, detail: `${p.name} could not be started: ${(error as Error).message}` });
      exitDone(); settleDone(); return;
    }
    run.child = child; run.pid = child.pid;
    child.stdout?.on('data', (c: Buffer) => log.write(c));
    child.stderr?.on('data', (c: Buffer) => log.write(c));
    trackProcess(child, () => { void this.end(run).catch(() => undefined); });
    child.once('error', (error) => {
      if (run.exited) return;
      run.exited = true; log.note(`could not be run: ${error.message}`);
      if (run.phase === 'starting' || run.phase === 'running') Object.assign(run, { phase: 'failed', detail: `${p.name} could not be run: ${error.message}` });
      exitDone(); this.idleGuard();
    });
    child.once('exit', (code, signal) => {
      run.exited = true;
      const how = code === null ? `signal ${signal}` : `exit code ${code}`;
      log.note(`${new Date(this.now()).toISOString()} ended with ${how}.`);
      // ComfyUI asked to be started again (ComfyUI-Manager wrote the launcher's marker): never after Stop, the memory guard,
      // a start that timed out or quit, which all set the phase to stopping first
      if ((run.phase === 'starting' || run.phase === 'running') && !run.failAfterEnd && !this.closing && this.takeRestart(p.id)) {
        log.note(`it asked to be started again (${path.basename(this.rebootMarker(p.id))} was written, as ComfyUI-Manager does to restart ComfyUI).`);
        this.generate.serverGone(p.id, `${p.name} restarted, as ComfyUI asked, before the run finished.`);
        Object.assign(run, { phase: 'starting', restarting: true, detail: `Restarting: ${p.name} asked to be started again.` });
        exitDone(); this.idleGuard();
        void this.restart(p.id, run);
        return;
      }
      // a run in flight on it fails with the reason: the memory guard's, the owner's Stop (or quit), or its own end
      const gone = run.failAfterEnd ?? (run.phase === 'stopping' ? `${p.name} was stopped before the run finished.` : run.phase === 'running' ? `${p.name} ended by itself with ${how} before the run finished.` : undefined);
      if (gone) this.generate.serverGone(p.id, gone);
      if (run.phase === 'starting') Object.assign(run, { phase: 'failed', detail: `${p.name} ended with ${how} before it answered /system_stats on 127.0.0.1:${p.port}.` });
      else if (run.phase === 'running') Object.assign(run, { phase: 'failed', detail: `${p.name} ended by itself with ${how}.` });
      else if (run.phase === 'stopping' && !run.failAfterEnd) Object.assign(run, { phase: 'stopped', detail: 'Stopped.' }); // the exit code of a process the app ended says nothing (ComfyUI on Windows ignores the request to end, so it is always 1); the log keeps it
      exitDone(); this.idleGuard();
    });
    this.watchMemory();
    void this.watch(p, run).finally(settleDone);
  }

  /** Keep the newest few logs of a profile. */
  private prune(id: string): void {
    try {
      const mine = fs.readdirSync(this.logDir()).filter(f => f.startsWith(`${id}-`) && f.endsWith('.log')).sort();
      for (const f of mine.slice(0, Math.max(0, mine.length - (LOG_KEEP - 1)))) { try { fs.unlinkSync(path.join(this.logDir(), f)); } catch { /* in use: kept */ } }
    } catch { /* nothing to prune */ }
  }

  private async watch(p: MediaProfile, run: Run): Promise<void> {
    const limit = this.limitSec(), deadline = run.startedAt + limit * 1000, poll = this.opts.pollMs ?? POLL_MS;
    while (run.phase === 'starting' && !run.restarting && this.runs.get(p.id) === run) {
      const stats = await readSystemStats(p.port, PROBE_MS, this.iso());
      if (run.phase !== 'starting' || run.restarting || run.exited) return;
      if (stats) {
        Object.assign(run, { phase: 'running', runningSince: this.now(), stats, detail: `Answered /system_stats after ${Math.round((this.now() - run.startedAt) / 1000)} s.` });
        run.log.note(`answered /system_stats on 127.0.0.1:${p.port}.`);
        this.studio.serverUp(p.id);
        void this.fetcher.serverUp(p.id).catch(() => undefined);
        return;
      }
      if (this.now() >= deadline) {
        run.failAfterEnd = `${p.name} did not answer /system_stats on 127.0.0.1:${p.port} within ${limit} seconds, so Lattice Aspect stopped the ComfyUI it started (PID ${run.pid}).`;
        run.log.note(`no answer within ${limit} s; ending the ComfyUI it started (PID ${run.pid}).`);
        run.phase = 'stopping';
        const ended = await this.end(run);
        Object.assign(run, { phase: 'failed', detail: ended ? run.failAfterEnd : `${p.name} didn’t answer within ${limit} seconds, and it isn’t confirmed yet that it stopped (PID ${run.pid}).` });
        this.idleGuard();
        return;
      }
      await Promise.race([new Promise(r => setTimeout(r, poll)), run.exit]);
    }
  }

  /** Ask, then end firmly. Only ever the child this service holds. */
  private async end(run: Run): Promise<boolean> {
    const child = run.child;
    if (!child || run.exited) return true;
    const gone = (ms: number) => Promise.race([run.exit.then(() => true), new Promise<boolean>(r => setTimeout(() => r(false), ms))]);
    run.log.note(`asking PID ${run.pid} to end.`);
    const asked = await this.terminate(child, false).catch(() => false);
    if (asked && await gone(this.opts.graceMs ?? GRACE_MS)) return true;
    if (run.exited) return true;
    run.log.note(asked ? `it did not end within ${Math.round((this.opts.graceMs ?? GRACE_MS) / 1000)} s; ending it firmly.` : 'it did not take the request to end; ending it firmly.');
    await this.terminate(child, true).catch(() => false);
    if (await gone(FIRM_MS)) return true;
    if (!run.exited) { try { child.kill('SIGKILL'); } catch { /* reported below */ } }
    return gone(3_000);
  }

  /**
   * Resolves once the last start of a profile answered or failed. A restart ComfyUI asks for while it starts or runs
   * (ComfyUI-Manager) is followed to the start after it, so a caller waiting for ComfyUI (Creative Studio's Create) waits for
   * the one that answers, not for the process that asked to be started again.
   */
  async settled(id: string): Promise<void> {
    for (let run = this.runs.get(id); run;) {
      await run.settled;
      const next = this.runs.get(id);
      if (next !== run) { run = next; continue; }
      if (!run.restarting) return;
      await new Promise(r => setTimeout(r, this.opts.pollMs ?? POLL_MS));
    }
  }

  /** Whether the PID's command line is the one this run started; undefined when it cannot be read. */
  private async sameCommand(run: Run): Promise<boolean | undefined> {
    const line = await (this.opts.commandLineOf ?? ((pid: number) => defaultCommandLineOf(pid, this.opts.platform)))(run.pid!).catch(() => null);
    if (line === null) return undefined;
    const words = line.replace(/\\/g, '/');
    return run.marks.every(m => words.includes(m)) && words.includes(`--port ${run.port}`);
  }

  async stop(id: string): Promise<MediaProfileView> {
    const p = this.findProfile(id), run = this.runs.get(id);
    if (run?.phase === 'stopping') return this.view(p);
    // between a restart ComfyUI asked for and its next process: nothing runs, and the next one is not started
    if (run?.restarting) {
      Object.assign(run, { cancelled: true, restarting: false, phase: 'stopped', detail: 'Stopped while it restarted.' });
      run.log.note('Stop was pressed while it restarted; it is not started again.');
      return this.view(p);
    }
    if (!run || !run.child || run.exited || run.phase === 'stopped' || run.phase === 'failed') throw coded(`Lattice Aspect has no running ComfyUI of its own for ${p.name}, so it stops nothing. Whatever is on 127.0.0.1:${p.port} wasn’t started by the app this time.`, 'CONFLICT');
    const same = await this.sameCommand(run);
    if (same === false) throw coded(`PID ${run.pid} does not have the command line Lattice Aspect started for ${p.name}, so nothing was ended.`, 'CONFLICT');
    run.log.note(same ? `PID ${run.pid}'s command line is the one started; ending it.` : `PID ${run.pid}'s command line could not be read; the handle Lattice Aspect holds is that process, so it is ended.`);
    if ((run.phase as Run['phase']) === 'stopping' || run.exited) return this.view(p);
    run.phase = 'stopping'; run.detail = undefined;
    const ended = await this.end(run);
    if (!ended) Object.assign(run, { phase: 'failed', detail: `${p.name} (PID ${run.pid}) was asked to stop and then forced to stop, but it isn’t confirmed yet that it has stopped.` });
    else if (run.phase === 'stopping') Object.assign(run, { phase: 'stopped', detail: 'Stopped.' });
    this.generate.serverGone(id, `${p.name} was stopped before the run finished.`);
    this.idleGuard();
    return this.view(p);
  }

  /** One GET /system_stats on the profile's port. */
  async health(id: string): Promise<MediaProfileView & { answering: boolean }> {
    const p = this.findProfile(id), run = this.runs.get(id);
    const stats = await readSystemStats(p.port, PROBE_MS, this.iso());
    if (stats && run?.phase === 'running') run.stats = stats;
    return { ...this.view(p), answering: !!stats, ...(stats && run?.phase !== 'running' ? { stats } : {}) };
  }

  // ------------------------------------------------------------------------------------------------ the memory guard

  /** Start the one timer, if a ComfyUI of ours runs and it is not running yet. */
  private watchMemory(): void {
    if (this.guardTimer || this.closing || !this.ours().length) return;
    this.low = this.lowCommit = this.ticks = 0;
    this.lastAvailable = undefined; // Keep the preflight commit reading visible until the next tick.
    // One timer, including during model load. A two-second commit spike can
    // fall entirely between RAM readings. Keep the existing RAM and stats cadence.
    const fastCommit = this.opts.guardEveryMs === undefined && (this.opts.availableCommit
      || (process.platform === 'win32' && 'getSystemMemoryInfo' in process));
    let tick = 0;
    this.guardTimer = setInterval(() => {
      const sampleRam = !fastCommit || ++tick % (GUARD_EVERY_MS / COMMIT_GUARD_EVERY_MS) === 0;
      void this.guardTick(sampleRam);
    }, this.opts.guardEveryMs ?? (fastCommit ? COMMIT_GUARD_EVERY_MS : GUARD_EVERY_MS));
    this.guardTimer.unref?.();
  }

  /** Stop the timer once none of ours runs: no reading while nothing runs. */
  private idleGuard(): void {
    if (this.guardTimer && !this.ours().length) { clearInterval(this.guardTimer); this.guardTimer = undefined; this.low = this.lowCommit = 0; }
  }

  /** Whether the guard's timer runs (tests). */
  get watching(): boolean { return !!this.guardTimer; }

  /** Sample each resource on its own cadence. A commit warning must never reset a low RAM reading. */
  async guardTick(sampleRam = true): Promise<void> {
    if (this.ticking) return;
    this.ticking = true;
    try {
      const mine = this.ours();
      if (!mine.length) return this.idleGuard();
      if (sampleRam) {
        this.lastAvailable = (this.opts.availableMemory ?? os.freemem)();
        this.low = this.lastAvailable < this.floorBytes() ? this.low + 1 : 0;
      }
      const commit = (this.opts.availableCommit ?? windowsCommitAvailable)();
      this.lastCommit = commit;
      this.lowCommit = commit !== undefined && commit < this.floorBytes() ? this.lowCommit + 1 : 0;
      const ramLow = this.low >= GUARD_LOW_READINGS;
      const stop = ramLow ? mine : this.lowCommit >= GUARD_LOW_READINGS ? mine.filter(([id]) => this.stopsOnLowCommit(id)) : [];
      if (stop.length) {
        if (ramLow) this.low = 0;
        this.lowCommit = 0;
        await Promise.all(stop.map(([id, run]) => this.guardEnd(id, run, ramLow ? this.lastAvailable! : commit!, !ramLow)));
        this.idleGuard();
      }
      // A slow /system_stats response must never suspend the memory guard.
      if (sampleRam && ++this.ticks % STATS_EVERY_TICKS === 0) for (const [id, run] of mine) if (run.phase === 'running') {
        void readSystemStats(run.port, PROBE_MS, this.iso()).then(stats => {
          if (stats && this.runs.get(id) === run && run.phase === 'running') run.stats = stats;
        });
      }
    } finally { this.ticking = false; }
  }

  private async guardEnd(id: string, run: Run, available: number, commitLow: boolean): Promise<void> {
    const name = this.profiles.find(p => p.id === id)?.name ?? id;
    run.log.note(`memory guard: ${commitLow ? commitSpaceText(available) : gibText(available)} ${commitLow ? 'before the Windows commit limit' : 'of RAM available'}, under the ${gibText(this.floorBytes())} floor, at ${GUARD_LOW_READINGS} readings in a row; ending PID ${run.pid}.`);
    const stop: GuardStop = { ...(commitLow ? { resource: 'commit' } : {}), at: this.iso(), availableBytes: available, floorBytes: this.floorBytes(), confirmed: true };
    run.failAfterEnd = guardStopText(stop, name);
    run.phase = 'stopping';
    const ended = await this.end(run);
    stop.confirmed = ended;
    this.guardStops[id] = stop;
    Object.assign(run, { phase: 'failed', detail: guardStopText(stop, name) });
    this.generate.serverGone(id, guardStopText(stop, name));
    try { this.saveProfiles(); } catch { /* the stop is still shown from memory */ }
  }

  /** At quit: stop every ComfyUI this run started. */
  async shutdown(): Promise<{ ended: string[]; unconfirmed: string[] }> {
    this.closing = true;
    if (this.guardTimer) { clearInterval(this.guardTimer); this.guardTimer = undefined; }
    await this.installer.shutdown();
    await this.fetcher.shutdown();
    this.studio.shutdown();
    this.away.shutdown(); this.shared.shutdown();
    this.generate.shutdown();
    const ended: string[] = [], unconfirmed: string[] = [];
    await Promise.all([...this.runs.entries()].map(async ([id, run]) => {
      if (run.restarting) Object.assign(run, { cancelled: true, restarting: false, phase: 'stopped', detail: 'Stopped while it restarted: Lattice Aspect quit.' });
      if (!run.child || run.exited) return;
      const name = this.profiles.find(p => p.id === id)?.name ?? id;
      run.phase = 'stopping';
      if (await this.end(run)) ended.push(name); else unconfirmed.push(name);
    }));
    return { ended, unconfirmed };
  }
}

/** "ComfyUI 0.42.1, portable, in F:\Local AI\…" */
export const installLabel = (i: ComfyInstall): string => `ComfyUI${i.version ? ` ${i.version}` : ''}, ${i.kind}, in ${i.root}`;

/** A stored install is kept only in the shape this build writes (the file is not trusted). */
function installRecordProblem(raw: unknown): string | undefined {
  const v = (raw ?? {}) as Partial<ComfyInstall>;
  if (!raw || typeof raw !== 'object') return 'not an object';
  if (typeof v.id !== 'string' || !MEDIA_ID.test(v.id)) return 'its id is not valid';
  if (v.kind !== 'portable' && v.kind !== 'manual') return 'its kind is not portable or manual';
  for (const k of ['folder', 'root', 'python'] as const) if (typeof v[k] !== 'string' || !path.isAbsolute(v[k] as string)) return `its ${k} is not a full path`;
  if (v.mainArg !== (v.kind === 'portable' ? 'ComfyUI\\main.py' : 'main.py')) return 'its main.py is not where its kind keeps it';
  if (v.kind === 'portable' && !samePath(v.python!, path.join(v.root!, 'python_embeded', 'python.exe'))) return 'its Python is not the portable build\'s own';
  if (!/^[a-f0-9]{64}$/.test(String(v.pythonSha256)) || !/^[a-f0-9]{64}$/.test(String(v.mainSha256))) return 'its files\' SHA-256 are not recorded';
  if (!Array.isArray(v.customNodes) || !Array.isArray(v.modelPaths) || typeof v.readAt !== 'string') return 'it is not in the shape this build writes';
  return undefined;
}
