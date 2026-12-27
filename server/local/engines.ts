import fs from 'node:fs';
import path from 'node:path';
import { createHash, randomBytes } from 'node:crypto';
import { coded } from '../lib/http.js';
import { isInside } from '../lib/paths.js';
import { writeDurable } from '../orchestration/store.js';
import { localManagedPath, supportedManagedPath } from '../agents/managed/path-policy.js';
import { runCliOffThread } from '../providers/cli-thread.js';
import { BACKENDS } from './backends.js';
import { defaultDrive, type DriveSpace, type ModelLibrary } from './models.js';
import { listReleases, releaseFor, type ReleaseAsset, type ReleaseOptions } from './releases.js';
import { DISK_POLL_MS, listArchive, unpackWatched, walkPlain, type UnpackJob, type UnpackRun } from './unpack.js';
import type { PauseGate } from '../../shared/pause.js';
import type { PauseSource } from '../pause/control.js';
import type { CatalogEngine, CatalogReport, Judged } from '../../shared/local-catalog.js';
import type { DetectionReport } from '../../shared/local-backends.js';
import type { ProfileView } from '../../shared/local-profiles.js';
import {
  BINARY_MAX_DEPTH, ENGINES_FILE_VERSION, INSTALL_STEPS, STEP_WORDS, UNPACK_ESTIMATE_FACTOR, UNPACK_MAX_BYTES,
  archiveListProblem, engineIdProblem, installActive, installLabel, installableOf, tagProblem, verboseListing, windowsNameProblem, wingetLines,
  type DetectedProgram, type EngineCheck, type EngineInstall, type EngineRowView, type EnginesReport, type InstallStep, type InstallView, type ManagedProgram,
} from '../../shared/local-engines.js';

/**
 * Engines, native (cockpit plan C4, 2026-11-22; shared/local-engines.ts, docs/LOCAL-MODELS.md §17): llama.cpp builds
 * installed, updated and removed from the publisher's own GitHub releases, several side by side, in a folder the owner
 * chose. Ollama, LM Studio and Strata are detected and their own installer's page linked, never downloaded or bundled; a
 * winget package gets the two lines to run by hand. Only the owner's page asks for any of it (its routes hold the page
 * key, this start's approval token and the Origin), nothing while paused, and nothing by itself.
 *
 * State: <dataDir>/local-engines/engines.json (writeDurable): the engines folder, and the installs it made. The folder is
 * refused inside the data folder, the repository, a model library folder (or around one), a system folder (the Windows,
 * Program Files and ProgramData trees), a whole drive, a link, or a spelling the managed agents' path rules refuse.
 *
 * An install, step by step, each recorded in the view the page follows:
 *  1. The ten newest releases are read again and the build chosen again (releases.ts releaseFor: the newest release that
 *     holds every file the catalog names, a prerelease included): nothing about the tag or an address comes from the request.
 *     Each file must have a SHA-256 digest and the address built from repository, tag and name.
 *     The chosen tag must be the one the page's last Check showed (compared only), else the install says a newer build
 *     was published and to check again.
 *  2. Each file is downloaded whole through the model manager's own download (ModelLibrary.fetchReserved) into
 *     <folder>\.downloads\, with the release's SHA-256 as the checksum it must have, and only from GitHub's own hosts
 *     (GITHUB_FILE_HOSTS), every redirect included. An engine's file is never resumed: a part or note already there is
 *     deleted first (lstat; anything but a plain single-link file refuses the install), and a file kept whole from an earlier
 *     try is used only as a plain single-link file whose SHA-256 matches. The install holds the model manager's one transfer
 *     at a time from its start to its end (reserveTransfer), so no model download or set runs beside it.
 *  3. Each .zip (it must start PK\x03\x04) is listed twice with Windows' own tar.exe by absolute path: `tar -tf` for the exact
 *     names, refused whole for any entry that is absolute, names a drive, climbs out, has a backslash, a colon or a name
 *     Windows treats specially, for more than 5,000 entries, or for two names that differ only by case; then `tar -tvf` for
 *     each entry's type and size, refused whole for anything but a plain file or a folder (shared/local-engines.ts). What
 *     the archives declare unpacked must be within 8 GiB and the drive's room less the reserve before anything is unpacked.
 *     Each is then unpacked into a fresh <folder>\.unpack-<random>\, watched (unpackOne): the drive is read about once a
 *     second and tar is ended when it falls below the reserve or more than 8 GiB of it has gone. tar runs on a worker thread
 *     (providers/cli-thread.ts), with an argument list and no shell, at most 5 minutes, its output capped; a cancel, the pause,
 *     the limit and the drive watch end it through that thread, and the install waits for its exit before it touches the
 *     folder. When the exit cannot be confirmed the folder is left and the view says so; the next install deletes unpack
 *     folders left directly in the engines folder (plain folders only).
 *  4. The unpacked folder is walked: any link or reparse point, any file with a second hard link, anything that resolves
 *     outside it, more than 10,000 entries or more than 8 GiB refuses the install. The catalog's binary must be there
 *     exactly once, at most two folders deep; its SHA-256 is read for the record.
 *  5. The folder is renamed to <folder>\<engine id>\<tag>\ (never over one that exists; a stop between the rename's tries
 *     renames nothing) and recorded with the program's SHA-256; the downloads are deleted. The program is never run: the
 *     profile form reads a build's --help when the owner chooses it (C2), and a profile's Start checks the program's SHA-256
 *     first (programProblem).
 * A failure at any step leaves no half install: the unpack folder is removed, a failed checksum's part by the download's
 * own rule, and an archive the checks refuse is deleted. A cancel, the pause or a shutdown stops it at any step, removes
 * the unpack folder and the part of a file part way down, and keeps the files downloaded whole for the next Install, which
 * checks each again.
 *
 * Remove deletes exactly <folder>\<engine id>\<tag>\ of an install this file records, never a link, never while a
 * profile whose program is inside it has a server running, and says which profiles name it. Nothing is ever written
 * outside the engines folder.
 */

const FILE = 'engines.json', DOWNLOADS = '.downloads', UNPACK_PREFIX = '.unpack-';
const UNPACK_MS = 5 * 60_000, TICK_MS = 250, MAX_INSTALLS = 100, WALK_MAX_ENTRIES = 10_000;
/** The only hosts an engine's release file may come from or be sent on to (review of C4): GitHub and its release storage. */
export const GITHUB_FILE_HOSTS: readonly string[] = Object.freeze(['github.com', 'objects.githubusercontent.com', 'release-assets.githubusercontent.com']);
const DEFAULT_RESERVE = 1024 ** 3;
const GIB = 1024 ** 3;
const size = (n: number) => (n >= GIB / 10 ? `${(n / GIB).toFixed(2)} GiB` : n >= 1024 * 1024 ? `${(n / 1024 / 1024).toFixed(1)} MiB` : `${n.toLocaleString('en-US')} bytes`);
const keyOf = (p: string) => { const r = path.resolve(p); return process.platform === 'win32' ? r.toLowerCase() : r; };
const samePath = (a: string, b: string) => keyOf(a) === keyOf(b);
const lstat = (p: string): fs.Stats | undefined => { try { return fs.lstatSync(p); } catch { return undefined; } };

/** A command run with a time limit and a cancel, off the service's thread (the unpack path is unpack.ts, shared with
 * ComfyUI's install since 2026-11-23). */
export type { UnpackRun } from './unpack.js';
/** tar.exe by its full path, on a worker thread (providers/cli-thread.ts): an argument list, no shell, the service's own
 * environment as runCli builds it, a time limit, output capped at 16 MiB, ended by the signal. */
export const defaultUnpackRun: UnpackRun = (file, args, timeoutMs, signal) => runCliOffThread({ path: file, needsShell: false }, args, { timeoutMs, ...(signal ? { signal } : {}) });

export interface LocalEnginesOptions {
  dataDir: string;
  pause?: PauseGate;
  /** The model manager, whose download every engine file goes through and whose one transfer at a time an install holds. */
  library: () => ModelLibrary | undefined;
  /** The catalog as read now, judged against the hardware reading already held. */
  catalog: () => CatalogReport;
  /** The last backend detection, for Ollama, LM Studio and Strata (never a new one). */
  detection?: () => DetectionReport | null;
  /** The launch profiles as listed now: Remove asks whether a server of one runs from the build. */
  profiles?: () => readonly ProfileView[];
  /** The repository the app runs from (refused as an engines folder). */
  repoRoot?: string;
  releases?: Omit<ReleaseOptions, 'signal'>;
  drive?: (dir: string) => Promise<DriveSpace | null>;
  run?: UnpackRun;
  /** Windows' own tar.exe (tests may name it; the app uses %SystemRoot%\System32\tar.exe). */
  tar?: string;
  env?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
  unpackMs?: number;
  reserveBytes?: number;
  now?: () => number;
  /** Tests only: the hosts an engine's file may come from (a loopback stand-in's); the app uses GITHUB_FILE_HOSTS. */
  downloadHosts?: readonly string[];
  /** How often the drive's free space is read while tar unpacks (1 s). */
  diskPollMs?: number;
  /** Tests only: the folder rename that puts a build in place. */
  rename?: (from: string, to: string) => void;
  /** Tests only: whether a file exists, for the hipblas.dll look. */
  fileExists?: (file: string) => boolean;
}

interface StoreFile { version: typeof ENGINES_FILE_VERSION; folder: string | null; installs: EngineInstall[] }

interface Job {
  view: InstallView;
  token: string;
  controller: AbortController;
  stopReason?: 'cancel' | 'pause' | 'shutdown';
  unpackDir?: string;
  /** tar's exit could not be confirmed: the unpack folder is left alone and the view says so. */
  keepUnpack?: boolean;
  /** The downloaded archives, once each is in .downloads. */
  zips: string[];
  /** Every release file's place in .downloads, for clearing its part at the end. */
  assetPaths: string[];
  finished: Promise<void>;
}

/** A sentence for a step that stopped the install (a coded error's message is already one). */
class Stop extends Error {}

export class LocalEngines {
  private folder: string | null = null;
  private installs: EngineInstall[] = [];
  private problems: string[] = [];
  private readonly checks = new Map<string, EngineCheck>();
  private job?: Job;
  private closing = false;
  private readonly run: UnpackRun;
  constructor(private readonly opts: LocalEnginesOptions) {
    this.run = opts.run ?? defaultUnpackRun;
    this.load();
  }

  private now() { return this.opts.now?.() ?? Date.now(); }
  private env() { return this.opts.env ?? process.env; }
  private platform() { return this.opts.platform ?? process.platform; }
  private file() { return path.join(this.opts.dataDir, 'local-engines', FILE); }

  // ------------------------------------------------------------------------------------------------ the stored state

  private load(): void {
    if (!fs.existsSync(this.file())) return;
    try {
      const v = JSON.parse(fs.readFileSync(this.file(), 'utf8')) as Partial<StoreFile>;
      if (v?.version !== ENGINES_FILE_VERSION || !Array.isArray(v.installs)) throw new Error('not an engines file this build knows');
      this.folder = typeof v.folder === 'string' && path.isAbsolute(v.folder) ? v.folder : null;
      // the file is not trusted (review of C4): a record is kept only when it names a catalog-shaped engine id, a plain tag,
      // exactly <folder>\<engine>\<tag> and a binary inside that folder
      for (const raw of v.installs.slice(0, MAX_INSTALLS)) {
        const bad = recordProblem(raw, this.folder);
        if (bad) this.problems.push(`data/local-engines/engines.json: a recorded build was left out (${bad}). Lattice Aspect will not remove or offer it; its folder, if any, is left as it is.`);
        else this.installs.push(raw as EngineInstall);
      }
    } catch (error) { this.problems.push(`data/local-engines/engines.json could not be read (${(error as Error).message}); it is left as it is until the engines folder is chosen or a build is installed.`); }
  }
  private save(): void { writeDurable(this.file(), JSON.stringify({ version: ENGINES_FILE_VERSION, folder: this.folder, installs: this.installs } satisfies StoreFile, null, 2)); }

  // ------------------------------------------------------------------------------------------------ the folder

  /** Why a folder cannot be the engines folder, in a sentence, or undefined. Looked up only once its spelling passes. */
  folderProblem(raw: unknown): string | undefined {
    if (typeof raw !== 'string' || !raw.trim() || raw.length > 400) return 'Give the full path of a folder, such as D:\\Engines.';
    const spelled = raw.trim();
    if (!path.isAbsolute(spelled) || !supportedManagedPath(spelled) || (this.platform() === 'win32' && !/^[a-z]:[\\/]/i.test(spelled))) return `${spelled} is not a folder on this PC by its full path. Network and device paths, short 8.3 names, and names ending in a dot or a space are not used for the engines folder.`;
    const abs = path.resolve(spelled);
    if (path.parse(abs).root.toLowerCase() === abs.toLowerCase()) return `${abs} is a whole drive. Choose a folder on it, such as ${path.join(abs, 'Engines')}.`;
    const st = lstat(abs);
    if (!st) return `${abs} is not a folder that exists. Create it first (an empty folder is best).`;
    if (st.isSymbolicLink()) return `${abs} is a link. Choose the folder itself, not a link to it.`;
    if (!st.isDirectory()) return `${abs} is a file, not a folder.`;
    const real = localManagedPath(abs);
    if (!real) return `${abs} leads, through a link on its way, to a network or device location, or cannot be read.`;
    for (const p of real && !samePath(real, abs) ? [abs, real] : [abs]) {
      const bad = this.placeProblem(p);
      if (bad) return samePath(p, abs) ? bad : `${abs} leads to ${p}. ${bad}`;
    }
    return undefined;
  }

  /** The places an engines folder may not be in (or hold, for the data folder and the library). */
  private placeProblem(abs: string): string | undefined {
    const env = this.env();
    const within = (root: string | undefined) => !!root && (samePath(root, abs) || isInside(root, abs));
    if (within(this.opts.dataDir) || isInside(abs, this.opts.dataDir)) return `${abs} is or holds Lattice Aspect's data folder. Choose a folder of its own.`;
    if (this.opts.repoRoot && within(this.opts.repoRoot)) return `${abs} is inside the Lattice Aspect checkout (${this.opts.repoRoot}). Choose a folder of its own.`;
    for (const lib of this.opts.library()?.list() ?? []) {
      if (within(lib)) return `${abs} is inside the model library folder ${lib}. Choose a folder of its own.`;
      if (isInside(abs, lib)) return `${abs} holds the model library folder ${lib}. Choose a folder of its own.`;
    }
    const system = [env.SystemRoot, env.windir, env.ProgramFiles, env['ProgramFiles(x86)'], env.ProgramW6432, env.ProgramData].filter((x): x is string => !!x);
    const sys = system.find(within);
    if (sys) return `${abs} is in a system folder (${sys}). Choose a folder of your own, such as D:\\Engines.`;
    return undefined;
  }

  /** Choose the engines folder. Refused while an install runs, and while builds are recorded in another folder (they would
   * be left behind, unrecorded and impossible to remove from here). */
  setFolder(raw: unknown): { folder: string } {
    this.refuseWhilePaused('The engines folder was not changed.');
    if (installActive(this.job?.view)) throw coded('An install is running; the engines folder cannot change until it ends.', 'CONFLICT');
    const bad = this.folderProblem(raw);
    if (bad) throw coded(bad, 'BAD_REQUEST');
    const abs = path.resolve((raw as string).trim());
    if (this.folder && samePath(this.folder, abs)) return { folder: this.folder };
    if (this.installs.length) throw coded(`${this.installs.length === 1 ? 'A build is' : `${this.installs.length} builds are`} installed in ${this.folder}. Remove ${this.installs.length === 1 ? 'it' : 'them'} first, so nothing is left there unrecorded, or keep that folder.`, 'CONFLICT');
    this.folder = abs;
    this.save();
    return { folder: abs };
  }

  /** The engines folder as it is now: chosen, still there, still not a link. */
  private liveFolder(): string {
    if (!this.folder) throw coded('Choose the engines folder first.', 'BAD_REQUEST');
    const bad = this.folderProblem(this.folder);
    if (bad) throw coded(`The engines folder cannot be used now: ${bad}`, 'BAD_REQUEST');
    return this.folder;
  }

  private refuseWhilePaused(what: string): void {
    if (this.closing) throw coded('Lattice Aspect is shutting down; nothing new starts.', 'UNAVAILABLE');
    const held = this.opts.pause?.holding();
    if (held) throw coded(`${held} ${what}`, 'PAUSED');
  }

  // ------------------------------------------------------------------------------------------------ the catalog's engines

  private engine(raw: unknown): Judged<CatalogEngine> {
    const id = typeof raw === 'string' ? raw : '';
    const e = this.opts.catalog().catalog.engines.find(x => x.id === id);
    if (!e) throw coded('There is no engine with that id in the catalog.', 'NOT_FOUND');
    return e;
  }

  private installable(e: CatalogEngine): { repo: string } {
    const can = installableOf(e);
    if (!can.ok) throw coded(`${e.name}: ${can.why}`, 'UNSUPPORTED');
    if (this.platform() !== 'win32') throw coded('Engines are installed on Windows only.', 'UNSUPPORTED');
    const bad = windowsNameProblem(e.id);
    if (bad) throw coded(`${e.name}'s id cannot be a folder name: it is ${bad}.`, 'UNSUPPORTED');
    return { repo: (e.native!.source as { repo: string }).repo };
  }

  private releaseOpts(signal?: AbortSignal): ReleaseOptions {
    return { ...this.opts.releases, ...(signal ? { signal } : {}), ...(this.opts.now ? { now: this.opts.now } : {}) };
  }

  private async room(assets: ReleaseAsset[]): Promise<NonNullable<EngineCheck['room']>> {
    const downloadBytes = assets.reduce((n, a) => n + a.bytes, 0), unpackEstimateBytes = downloadBytes * UNPACK_ESTIMATE_FACTOR, neededBytes = downloadBytes + unpackEstimateBytes;
    const drive = this.folder ? await (this.opts.drive ?? defaultDrive)(this.folder) : null;
    const freeBytes = drive?.freeBytes ?? null;
    return { downloadBytes, unpackEstimateBytes, neededBytes, freeBytes, enough: freeBytes === null ? null : neededBytes + (this.opts.reserveBytes ?? DEFAULT_RESERVE) <= freeBytes };
  }

  /** Check for a newer build: one read of the ten newest releases, the newest that holds every file the engine names
   * (releaseFor), its files and sizes, whether that tag is installed, and the room an install needs (an estimate). A list
   * that cannot be read, or holds no such release, is kept as the check's problem. */
  async check(raw: unknown): Promise<EngineCheck> {
    this.refuseWhilePaused('Nothing was asked of GitHub.');
    const e = this.engine(raw), { repo } = this.installable(e), at = new Date(this.now()).toISOString();
    let check: EngineCheck;
    try {
      const chosen = releaseFor(e, await listReleases(repo, this.releaseOpts()));
      if ('problem' in chosen) check = { engine: e.id, at, problem: chosen.problem };
      else {
        const { release, assets } = chosen;
        const mine = this.installs.filter(i => i.engine === e.id), installed = mine.some(i => i.tag === release.tag);
        check = { engine: e.id, at, tag: release.tag, publishedAt: release.publishedAt, prerelease: release.prerelease, assets: assets.map(a => ({ name: a.name, bytes: a.bytes })), installed, update: mine.length ? !installed : null, room: await this.room(assets) };
      }
    } catch (error) {
      if (!(error as { code?: string }).code) throw error;
      check = { engine: e.id, at, problem: (error as Error).message };
    }
    this.checks.set(e.id, check);
    return check;
  }

  // ------------------------------------------------------------------------------------------------ the install

  /** The install that runs, or the last one. */
  installView(): InstallView | null {
    const j = this.job;
    if (!j) return null;
    const lib = this.opts.library();
    const download = j.view.step === 'download' && installActive(j.view) ? lib?.fetchedView(j.token) ?? null : j.view.download;
    return { ...j.view, steps: j.view.steps.map(s => ({ ...s })), files: j.view.files.map(f => ({ ...f })), download };
  }

  /** The sentence the model manager says while an install holds the transfer. */
  busyWords(): string | undefined {
    const j = this.job;
    return j && installActive(j.view) ? `An engine install is running (${j.view.engineName}). One transfer at a time: cancel it on the Engines tab, or wait for it to finish.` : undefined;
  }

  /**
   * Install the newest build of a catalog engine (releases.ts releaseFor). Refused while paused, while closing, while another install, a model
   * download or a set runs, without an engines folder, and for an engine that is not installable here. checkedTag is the tag
   * the page's last Check showed: the release is still read and chosen again, and a choice that differs refuses the install
   * (it is compared only; no address is ever built from it). Returns at once with the view; the steps run on, and
   * installView() follows them.
   */
  install(raw: unknown, checkedTag: unknown): InstallView {
    this.refuseWhilePaused('The install was not started.');
    if (installActive(this.job?.view)) throw coded(`An install is already running (${this.job!.view.engineName}). One at a time: cancel it, or wait for it to finish.`, 'CONFLICT');
    const e = this.engine(raw), { repo } = this.installable(e);
    if (tagProblem(checkedTag)) throw coded('Check for a newer build first: Install takes the build the check showed.', 'BAD_REQUEST');
    const folder = this.liveFolder();
    const lib = this.opts.library();
    if (!lib) throw coded('The model manager, whose download an install uses, is not available in this service.', 'UNAVAILABLE');
    const view: InstallView = {
      id: randomBytes(4).toString('hex'), engine: e.id, engineName: e.name, state: 'running', step: 'release',
      steps: INSTALL_STEPS.map(step => ({ step, state: step === 'release' ? 'running' : 'waiting' })), files: [], download: null, startedAt: new Date(this.now()).toISOString(),
    };
    // the one transfer at a time, held from here to the end (refused, saying which, while a download or a set runs)
    const token = lib.reserveTransfer(`An engine install is running (${e.name}). One transfer at a time: cancel it on the Engines tab, or wait for it to finish.`);
    let finish!: () => void;
    const job: Job = { view, token, controller: new AbortController(), zips: [], assetPaths: [], finished: new Promise<void>(r => { finish = r; }) };
    this.job = job;
    const tick = setInterval(() => { if (installActive(job.view) && !job.stopReason && this.opts.pause?.holding()) this.stop(job, 'pause'); }, TICK_MS);
    void this.runInstall(job, e, repo, folder, lib, checkedTag as string)
      .catch((error) => this.fail(job, (error as Error).message))
      .finally(() => {
        clearInterval(tick);
        this.removeUnpack(job);
        // an engine's file is never resumed (review of C4): a part left by this install goes now, as the next would delete it
        for (const zip of job.assetPaths) for (const f of [`${zip}.part`, `${zip}.part.json`]) { if (plainFile(f) === 'plain') { try { fs.unlinkSync(f); } catch { /* left: the next install deletes it */ } } }
        lib.releaseTransfer(token);
        finish();
      });
    return this.installView()!;
  }

  private setStep(job: Job, step: InstallStep, detail?: string): void {
    for (const s of job.view.steps) {
      if (s.step === job.view.step && s.state === 'running') s.state = 'done';
      if (s.step === step) { s.state = 'running'; if (detail) s.detail = detail; }
    }
    job.view.step = step;
  }
  private stepDetail(job: Job, detail: string): void { const s = job.view.steps.find(x => x.step === job.view.step); if (s) s.detail = detail; }
  private stopped(job: Job): void { if (job.stopReason) throw new Stop(''); }

  private async runInstall(job: Job, e: Judged<CatalogEngine>, repo: string, folder: string, lib: ModelLibrary, checkedTag: string): Promise<void> {
    const { signal } = job.controller;
    // an unpack folder an earlier install left (tar's exit not confirmed, or the app stopped hard) goes first
    this.clearStaleUnpacks(folder);
    // 1. the releases, read again and the build chosen again by the same rule: the tag and the addresses are never taken
    // from the request; the tag the page checked is only compared
    const chosen = releaseFor(e, await listReleases(repo, this.releaseOpts(signal)));
    this.stopped(job);
    if ('problem' in chosen) throw new Stop(chosen.problem);
    const { release } = chosen, picked = { assets: chosen.assets };
    const bad = tagProblem(release.tag);
    if (bad) throw new Stop(bad);
    if (release.tag !== checkedTag) throw new Stop(`A newer build was published since you checked: ${release.tag}. Check again.`);
    job.view.tag = release.tag;
    job.view.files = picked.assets.map(a => ({ name: a.name, bytes: a.bytes, state: 'waiting' }));
    const target = path.join(folder, e.id, release.tag);
    if (this.installs.some(i => i.engine === e.id && i.tag === release.tag)) throw new Stop(`${e.name} ${release.tag} is already installed in ${target}.`);
    if (lstat(target)) throw new Stop(`${target} already exists, and Lattice Aspect has no record of putting it there; nothing is put over it. Move it away first.`);
    const room = await this.room(picked.assets);
    if (room.freeBytes === null) throw new Stop(`The free space on ${folder}'s drive could not be read, so the check cannot be made. Nothing was downloaded.`);
    if (!room.enough) throw new Stop(`Not enough room: the install needs about ${size(room.neededBytes)} (${size(room.downloadBytes)} to download and an estimated ${size(room.unpackEstimateBytes)} to unpack), and the drive has ${size(room.freeBytes)} free (${size(this.reserve())} is kept spare). Nothing was downloaded.`);
    this.stepDetail(job, `${release.tag}, published ${release.publishedAt.slice(0, 10)}${release.prerelease ? ' (GitHub marks it a prerelease)' : ''}: ${picked.assets.length} ${picked.assets.length === 1 ? 'file' : 'files'}, ${size(room.downloadBytes)}.`);

    // 2. the downloads, through the model manager's own download, each with the release's SHA-256, from GitHub's hosts only
    this.setStep(job, 'download');
    const downloads = path.join(folder, DOWNLOADS);
    this.ownDir(downloads, true);
    for (const [i, a] of picked.assets.entries()) {
      this.stopped(job);
      const f = job.view.files[i]!, zip = path.join(downloads, a.name);
      job.assetPaths.push(zip);
      if (await this.keptZip(zip, a, signal)) { f.state = 'reused'; f.detail = 'Downloaded before; its SHA-256 matches the release.'; job.zips.push(zip); continue; }
      this.stopped(job);
      // an engine's file is never resumed: a part or a note already there (another account may have put it there) goes, and
      // one that is not a plain file Agentic OS can delete refuses the install
      this.deleteParts(zip);
      f.state = 'downloading';
      try { await lib.fetchReserved(job.token, { url: a.url, dir: downloads, fileName: a.name, sha256: a.sha256, sourceDetail: `the release ${release.tag} on GitHub`, engine: e.name, hosts: this.opts.downloadHosts ?? GITHUB_FILE_HOSTS }); }
      catch (error) { f.state = 'failed'; f.detail = (error as Error).message; if (job.stopReason) throw new Stop(''); throw new Stop(`${a.name}: ${(error as Error).message}`); }
      await lib.fetchSettled(job.token);
      const d = lib.fetchedView(job.token);
      job.view.download = d;
      if (d?.state === 'done') { f.state = 'done'; f.detail = 'Downloaded and verified.'; job.zips.push(zip); continue; }
      f.state = d?.state === 'failed' ? 'failed' : 'stopped';
      f.detail = d?.detail;
      if (job.stopReason || d?.state === 'cancelled' || d?.state === 'stopped') { job.stopReason ??= d?.state === 'cancelled' ? 'cancel' : 'pause'; throw new Stop(''); }
      throw new Stop(`${a.name}: ${d?.detail ?? 'it did not finish.'}`);
    }
    job.view.download = null;

    // 3. list every archive twice (the exact names, then each entry's type and size) and refuse it whole for any entry the
    // rules refuse, and all of them when what they declare unpacked passes the cap or the drive's room; then unpack each into a
    // fresh folder, watching the drive while tar writes
    this.setStep(job, 'unpack');
    const tar = this.tarPath(), ms = this.opts.unpackMs ?? UNPACK_MS;
    // two archives unpacked into one folder (the CUDA runtime beside the build) must not hold the same file
    const files = new Map<string, string>();
    let declared = 0;
    for (const zip of [...job.zips]) {
      this.stopped(job);
      const name = path.basename(zip);
      if (!isZip(zip)) { this.deleteZip(job, zip); throw new Stop(`${name} is not a .zip archive (it does not start as one). It was deleted.`); }
      this.stepDetail(job, `Listing ${name} with Windows' own tar.`);
      const names = await this.listArchive(tar, ['-t', '-f', zip], name, ms, job);
      const refused = archiveListProblem(names, name);
      if (refused) { this.deleteZip(job, zip); throw new Stop(`${refused} It was deleted.`); }
      const detailed = verboseListing(names, await this.listArchive(tar, ['-t', '-v', '-f', zip], name, ms, job), name);
      if ('problem' in detailed) { this.deleteZip(job, zip); throw new Stop(`${detailed.problem} It was deleted.`); }
      declared += detailed.bytes;
      for (const n of names.filter(x => !x.endsWith('/'))) {
        const other = files.get(n.toLowerCase());
        if (other) throw new Stop(`${other} and ${name} both hold ${n}, and one would be written over the other.`);
        files.set(n.toLowerCase(), name);
      }
    }
    if (declared > UNPACK_MAX_BYTES) { for (const zip of [...job.zips]) this.deleteZip(job, zip); throw new Stop(`The archives declare ${size(declared)} unpacked, more than the ${size(UNPACK_MAX_BYTES)} an engine install takes. They were deleted; nothing was unpacked.`); }
    const free = (await (this.opts.drive ?? defaultDrive)(folder).catch(() => null))?.freeBytes ?? null;
    if (free === null) throw new Stop(`The free space on ${folder}'s drive could not be read, so nothing was unpacked.`);
    if (declared + this.reserve() > free) throw new Stop(`Not enough room to unpack: the archives declare ${size(declared)}, and the drive has ${size(free)} free (${size(this.reserve())} is kept spare). Nothing was unpacked.`);
    job.unpackDir = this.freshUnpackDir(folder);
    for (const zip of job.zips) {
      this.stopped(job);
      this.stepDetail(job, `Unpacking ${path.basename(zip)} with Windows' own tar.`);
      await this.unpackOne(tar, zip, job.unpackDir, folder, ms, job);
    }

    // 4. what was unpacked: no link, nothing outside, within the limits, and the binary exactly once
    this.setStep(job, 'check');
    const walked = await this.walk(job.unpackDir, job);
    this.stopped(job);
    const binary = e.native!.binary.toLowerCase();
    const found = walked.files.filter(f => path.basename(f).toLowerCase() === binary && f.split(/[\\/]/).length - 1 <= BINARY_MAX_DEPTH);
    if (!found.length) throw new Stop(`No ${e.native!.binary} was found in what was unpacked (at most ${BINARY_MAX_DEPTH} folders deep), so this is not the build the catalog describes.`);
    if (found.length > 1) throw new Stop(`${e.native!.binary} was found ${found.length} times (${found.slice(0, 3).join(', ')}), so it is not clear which is the program.`);
    // the program's SHA-256, read before it moves, is what a launch profile's Start checks it against
    const binarySha256 = await sha256Of(path.join(job.unpackDir, found[0]!), signal);
    this.stepDetail(job, `${walked.files.length} files, ${size(walked.bytes)}; the program is ${found[0]}.`);

    // 5. in place under <engine id>\<tag>, recorded; the downloads go. Once the rename has happened the build is recorded,
    // whatever stop arrives; a stop before it leaves nothing renamed
    this.setStep(job, 'place');
    this.stopped(job);
    this.ownDir(path.join(folder, e.id), true);
    if (lstat(target)) throw new Stop(`${target} already exists; nothing is put over it.`);
    await renameFolder(job.unpackDir, target, () => !!job.stopReason, this.opts.rename ?? ((a, b) => fs.renameSync(a, b)));
    job.unpackDir = undefined;
    const record: EngineInstall = {
      engine: e.id, name: e.name, kind: e.kind, route: e.native!.route, tag: release.tag, dir: target, binary: path.join(target, found[0]!), binarySha256,
      files: walked.files.length, bytes: walked.bytes, installedAt: new Date(this.now()).toISOString(), assets: picked.assets.map(a => ({ name: a.name, sha256: a.sha256 })),
    };
    this.installs = [...this.installs.filter(i => !(i.engine === e.id && i.tag === release.tag)), record];
    this.save();
    for (const zip of job.zips) this.deleteZip(job, zip);
    const check = this.checks.get(e.id);
    if (check?.tag === release.tag) this.checks.set(e.id, { ...check, installed: true, update: false });
    for (const s of job.view.steps) if (s.state === 'running') s.state = 'done';
    Object.assign(job.view, { state: 'done', dir: target, endedAt: new Date(this.now()).toISOString(), detail: `${e.name} ${release.tag} is installed in ${target}: ${walked.files.length} files, ${size(walked.bytes)}. Its program is ${record.binary}. Nothing was run.` });
  }

  private reserve(): number { return this.opts.reserveBytes ?? DEFAULT_RESERVE; }

  /** What the shared unpack path (unpack.ts) needs of an install: its signal, and the stop check. */
  private unpackJob(job: Job): UnpackJob { return { signal: job.controller.signal, stopped: () => this.stopped(job) }; }

  /** One listing of an archive (`tar -t -f`, or `-t -v -f`), through the shared unpack path: a listing too long to read
   * deletes the archive and refuses it. */
  private listArchive(tar: string, args: string[], name: string, ms: number, job: Job): Promise<string[]> {
    return listArchive(this.run, tar, args, name, ms, this.unpackJob(job), () => this.deleteZip(job, job.zips.find(z => path.basename(z) === name) ?? ''));
  }

  /** `tar -x -f <zip> -C <dir>`, watched (unpack.ts unpackWatched): the drive read about once a second, tar ended below the
   * reserve or past UNPACK_MAX_BYTES used; an exit that is not confirmed leaves the unpack folder and the view says so. */
  private unpackOne(tar: string, zip: string, dir: string, folder: string, ms: number, job: Job): Promise<void> {
    return unpackWatched({ run: this.run, tar, archive: zip, dir, folder, ms, job: this.unpackJob(job), drive: this.opts.drive ?? defaultDrive, reserve: this.reserve(), maxBytes: UNPACK_MAX_BYTES, pollMs: this.opts.diskPollMs ?? DISK_POLL_MS, onUnconfirmed: () => { job.keepUnpack = true; } });
  }

  /** Unpack folders an earlier install left directly in the engines folder: plain folders only, never a link. */
  private clearStaleUnpacks(folder: string): void {
    let names: string[];
    try { names = fs.readdirSync(folder); } catch { return; }
    for (const n of names.filter(x => x.startsWith(UNPACK_PREFIX))) {
      const p = path.join(folder, n), st = lstat(p);
      if (!st || st.isSymbolicLink() || !st.isDirectory()) continue;
      try { fs.rmSync(p, { recursive: true, force: true, maxRetries: 3 }); } catch { /* still held: the next install tries again */ }
    }
  }

  /** A folder of the install's own inside the engines folder: made when asked (one level, never through a link), and
   * refused when it is a link or not a folder. */
  private ownDir(dir: string, make: boolean): void {
    const st = lstat(dir);
    if (st?.isSymbolicLink()) throw new Stop(`${dir} is a link; Lattice Aspect does not write through it.`);
    if (st && !st.isDirectory()) throw new Stop(`${dir} is a file; Lattice Aspect needs that name for a folder.`);
    if (!st && make) fs.mkdirSync(dir);
  }

  private freshUnpackDir(folder: string): string {
    for (let i = 0; i < 5; i++) {
      const dir = path.join(folder, `${UNPACK_PREFIX}${randomBytes(6).toString('hex')}`);
      try { fs.mkdirSync(dir); return dir; } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error; }
    }
    throw new Stop('A fresh folder to unpack into could not be made.');
  }

  /** A file kept in .downloads from an earlier try: used again only when it is a plain file with a single link and its size
   * and SHA-256 match the release; a plain one that does not is the app's own leftover and is deleted; anything else (a
   * link, a second name for another file) refuses the install and is left alone. */
  private async keptZip(zip: string, a: ReleaseAsset, signal: AbortSignal): Promise<boolean> {
    const kind = plainFile(zip);
    if (kind === 'absent') return false;
    if (kind === 'other') throw new Stop(`${zip} is not a plain file with a single link; it is left alone, so the install cannot continue. Delete it yourself.`);
    if (fs.lstatSync(zip).size === a.bytes && await sha256Of(zip, signal) === a.sha256) return true;
    fs.unlinkSync(zip);
    return false;
  }

  /** The part of a file and its note, gone before the file is downloaded (an engine's file is never resumed). Each is looked
   * at with lstat and deleted only as a plain single-link file; anything else refuses the install. Nothing is read. */
  private deleteParts(zip: string): void {
    for (const f of [`${zip}.part`, `${zip}.part.json`]) {
      const kind = plainFile(f);
      if (kind === 'other') throw new Stop(`${f} is not a plain file Lattice Aspect can delete; it is left alone, so the install cannot continue. Delete it yourself.`);
      if (kind === 'plain') fs.unlinkSync(f);
    }
  }

  private deleteZip(job: Job, zip: string): void {
    try { fs.unlinkSync(zip); } catch { /* not there */ }
    job.zips = job.zips.filter(z => z !== zip);
  }

  private tarPath(): string {
    if (this.opts.tar) return this.opts.tar;
    const env = this.env(), tar = path.win32.join(env.SystemRoot ?? env.windir ?? 'C:\\Windows', 'System32', 'tar.exe');
    if (!lstat(tar)?.isFile()) throw new Stop(`Windows' own tar.exe was not found at ${tar}, so nothing can be unpacked.`);
    return tar;
  }

  /** Every entry under the unpacked folder (unpack.ts walkPlain): no link or reparse point, no second hard link, nothing
   * resolving outside, at most WALK_MAX_ENTRIES entries and UNPACK_MAX_BYTES. Files come back relative to the folder. */
  private walk(root: string, job: Job): Promise<{ files: string[]; bytes: number }> {
    return walkPlain(root, { maxEntries: WALK_MAX_ENTRIES, maxBytes: UNPACK_MAX_BYTES, job: this.unpackJob(job), what: 'an engine install' });
  }

  /** Remove the unpack folder of a job that did not finish. It is the install's own fresh folder inside the engines folder;
   * nothing else is touched. */
  private removeUnpack(job: Job): void {
    const dir = job.unpackDir;
    // tar's exit was not confirmed: the folder is left, and the view already says so
    if (job.keepUnpack) return;
    if (!dir || !this.folder || !path.basename(dir).startsWith(UNPACK_PREFIX) || !samePath(path.dirname(dir), this.folder)) return;
    try { if (lstat(dir) && !lstat(dir)!.isSymbolicLink()) fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3 }); job.unpackDir = undefined; } catch (error) { job.view.detail = `${job.view.detail ?? ''} The unpack folder ${dir} could not be removed (${(error as NodeJS.ErrnoException).code ?? 'error'}); delete it yourself.`.trim(); }
  }

  private stop(job: Job, why: NonNullable<Job['stopReason']>): void {
    if (job.stopReason) return;
    job.stopReason = why;
    job.controller.abort(new Error(why));
    this.opts.library()?.stopReserved(job.token, why);
  }

  /** How a job ended when a step threw: by its stop (cancel, pause, shutdown) or with the step's reason. */
  private fail(job: Job, message: string): void {
    if (!installActive(job.view)) return;
    const step = job.view.step, at = STEP_WORDS[step].toLowerCase();
    const kept = job.zips.length ? ` The files downloaded whole are kept in the engines folder's ${DOWNLOADS} and checked again by the next Install; a file part way down is deleted.` : '';
    for (const s of job.view.steps) if (s.state === 'running') s.state = job.stopReason ? 'stopped' : 'failed';
    // an archive that was downloaded and verified but could not be unpacked, checked or placed would fail the same way next
    // time: it goes (a stop keeps it for the next Install)
    const dropped = !job.stopReason && (step === 'unpack' || step === 'check' || step === 'place') && job.zips.length;
    if (dropped) for (const zip of [...job.zips]) this.deleteZip(job, zip);
    const words = job.stopReason === 'cancel' ? `Cancelled at "${at}". Nothing is installed.${kept}`
      : job.stopReason === 'pause' ? `Stopped because Lattice Aspect is paused, at "${at}". Nothing is installed.${kept} It does not start again by itself.`
      : job.stopReason === 'shutdown' ? `Stopped because Lattice Aspect was closing, at "${at}". Nothing is installed.${kept}`
      : `Failed at "${at}": ${message} Nothing is installed${dropped ? ', and the downloads were deleted' : ''}.`;
    const s = job.view.steps.find(x => x.step === step);
    if (s && !job.stopReason) s.detail = message;
    Object.assign(job.view, { state: job.stopReason === 'cancel' ? 'cancelled' : job.stopReason ? 'stopped' : 'failed', endedAt: new Date(this.now()).toISOString(), detail: words, download: job.view.download ?? this.opts.library()?.fetchedView(job.token) ?? null });
  }

  /** Cancel the install that runs, at whatever step it is. */
  async cancel(): Promise<InstallView> {
    const j = this.job;
    if (!j || !installActive(j.view)) throw coded('No install is running.', 'CONFLICT');
    this.stop(j, 'cancel');
    await within(j.finished, 15_000);
    return this.installView()!;
  }

  /** Resolves once the current install has ended (tests). */
  settled(): Promise<void> { return this.job?.finished ?? Promise.resolve(); }

  // ------------------------------------------------------------------------------------------------ remove

  /** Remove an install this file records: exactly <engines folder>\<engine id>\<tag>, a real folder (no link on the way or
   * inside), not while a profile whose program is in it has a server running. Returns the profiles that name it. */
  remove(rawEngine: unknown, rawTag: unknown): { removed: { engine: string; tag: string; dir: string }; profiles: string[] } {
    this.refuseWhilePaused('Nothing was removed.');
    if (installActive(this.job?.view)) throw coded('An install is running; remove a build once it has ended.', 'CONFLICT');
    const rec = this.installs.find(i => i.engine === rawEngine && i.tag === rawTag);
    if (!rec) throw coded('Lattice Aspect has no record of installing that build, so it removes nothing.', 'NOT_FOUND');
    if (!this.folder) throw coded('No engines folder is chosen, so nothing is removed.', 'CONFLICT');
    // the engines folder by its own rule again, and the build exactly two plain parts under it (review of C4)
    const folderBad = this.folderProblem(this.folder);
    if (folderBad) throw coded(`The engines folder cannot be used now: ${folderBad} Nothing is removed.`, 'CONFLICT');
    const expected = path.join(this.folder, rec.engine, rec.tag);
    if (!samePath(rec.dir, expected)) throw coded(`The record names ${rec.dir}, which is not ${expected}; nothing is removed.`, 'CONFLICT');
    const parts = path.relative(this.folder, expected).split(/[\\/]/);
    if (parts.length !== 2 || engineIdProblem(parts[0]) || tagProblem(parts[1])) throw coded(`${expected} is not two plain names under the engines folder; nothing is removed.`, 'CONFLICT');
    for (const p of [this.folder, path.join(this.folder, rec.engine), expected]) {
      const st = lstat(p);
      if (st?.isSymbolicLink()) throw coded(`${p} is a link now; Lattice Aspect removes nothing through a link.`, 'CONFLICT');
      if (st && !st.isDirectory()) throw coded(`${p} is not a folder now; nothing is removed.`, 'CONFLICT');
    }
    const naming = (this.opts.profiles?.() ?? []).filter(v => !!v.profile.executable && isInside(expected, v.profile.executable));
    const running = naming.filter(v => v.state === 'starting' || v.state === 'running' || v.state === 'stopping');
    if (running.length) throw coded(`Stop the server of ${running.map(v => v.profile.name).join(', ')} first: its program is in this build's folder.`, 'CONFLICT');
    if (lstat(expected)) {
      const link = firstLink(expected);
      if (link === TOO_MANY) throw coded(`${expected} holds too many entries to be checked for links, so nothing is removed. Delete the folder yourself if you want it gone.`, 'CONFLICT');
      if (link) throw coded(`${link} inside the build's folder is a link or a reparse point now; Lattice Aspect removes nothing that holds one. Delete the folder yourself if you want it gone.`, 'CONFLICT');
      try { fs.rmSync(expected, { recursive: true, force: false, maxRetries: 3 }); }
      catch (error) { throw coded(`Part of ${expected} could not be deleted (${(error as NodeJS.ErrnoException).code ?? 'error'}): a program may be using it. Close it and Remove again; the record is kept.`, 'CONFLICT'); }
    }
    this.installs = this.installs.filter(i => i !== rec);
    this.save();
    // the engine's own folder and .downloads go too once empty (plain folders only)
    for (const dir of [path.join(this.folder, rec.engine), path.join(this.folder, DOWNLOADS)]) {
      const st = lstat(dir);
      if (!st || st.isSymbolicLink() || !st.isDirectory()) continue;
      try { if (!fs.readdirSync(dir).length) fs.rmdirSync(dir); } catch { /* left: not empty, or held */ }
    }
    const check = this.checks.get(rec.engine);
    if (check?.tag === rec.tag) this.checks.set(rec.engine, { ...check, installed: false, update: this.installs.some(i => i.engine === rec.engine) ? true : null });
    return { removed: { engine: rec.engine, tag: rec.tag, dir: expected }, profiles: naming.map(v => v.profile.name) };
  }

  // ------------------------------------------------------------------------------------------------ what is shown

  /** Each recorded install whose binary is a backend's own, offered to the profile form as a program. */
  managedPrograms(): ManagedProgram[] {
    const out: ManagedProgram[] = [];
    for (const i of this.installs) {
      const spec = BACKENDS.find(b => b.kind === i.kind);
      if (spec && spec.binaries.some(b => b.toLowerCase() === path.win32.basename(i.binary).toLowerCase())) out.push({ kind: spec.kind, path: i.binary, label: installLabel(i) });
    }
    return out;
  }

  /** hipblas.dll on this PC, by existence only: each folder of PATH, and %HIP_PATH%\bin when HIP_PATH is set. Nothing is run. */
  private hipblas(): NonNullable<EngineRowView['hipblas']> {
    const env = this.env(), dirs = (env.PATH ?? env.Path ?? '').split(';').map(d => d.trim().replace(/^"|"$/g, '')).filter(Boolean);
    if (env.HIP_PATH) dirs.push(path.win32.join(env.HIP_PATH.trim(), 'bin'));
    const exists = this.opts.fileExists ?? ((f: string) => { try { return fs.statSync(f).isFile(); } catch { return false; } });
    for (const d of dirs) {
      // a network or device path (\\host\share, //host, \\?\) is never looked at: that would ask another machine and hand it
      // this account's sign-in. Whether a lettered drive is a mapped network drive cannot be told without running
      // something, so only these spellings are skipped (review of C4)
      if (/^[\\/]{2}/.test(d) || !/^[A-Za-z]:[\\/]/.test(d)) continue;
      const f = path.win32.join(d, 'hipblas.dll');
      if (exists(f)) return { found: true, where: f, text: `hipblas.dll was found at ${f}, which this build needs.` };
    }
    return { found: false, text: 'Needs the AMD HIP SDK: hipblas.dll was not found on this PC.' };
  }

  /**
   * Before a launch profile starts a program (profiles.ts start, review of C4): a program that is a recorded install's binary
   * must still be the file put in place, by its SHA-256; anything else is not this module's to judge (undefined). Answers the
   * refusal's sentence, or undefined.
   */
  async programProblem(executable: string): Promise<string | undefined> {
    const rec = this.installs.find(i => samePath(i.binary, executable));
    if (!rec) return undefined;
    const differs = `The program at ${executable} is not the file Lattice Aspect installed. Remove the build and install it again.`;
    if (!rec.binarySha256 || plainFile(executable) !== 'plain') return differs;
    try { return (await sha256Of(executable, new AbortController().signal)) === rec.binarySha256 ? undefined : differs; } catch { return differs; }
  }

  /** The Engines tab's report: reads files and state only, starts nothing and asks no other machine. */
  async report(): Promise<EnginesReport> {
    const cat = this.opts.catalog(), detection = this.opts.detection?.() ?? null;
    let folder: EnginesReport['folder'] = null;
    if (this.folder) {
      const drive = await (this.opts.drive ?? defaultDrive)(this.folder).catch(() => null);
      const bad = lstat(this.folder) ? (lstat(this.folder)!.isSymbolicLink() ? 'It is a link now.' : undefined) : 'It does not exist now (a drive not connected, or the folder moved).';
      folder = { path: this.folder, freeBytes: drive?.freeBytes ?? null, totalBytes: drive?.totalBytes ?? null, ...(bad ? { problem: bad } : {}) };
    }
    const detectedOf = (kind: DetectedProgram['kind']): DetectedProgram => {
      const row = detection?.backends.find(b => b.kind === kind), spec = BACKENDS.find(b => b.kind === kind)!;
      return { kind, label: spec.label, installed: row ? row.installed : null, where: row?.where ?? [], running: row?.running ?? false, ...(spec.install.url ? { installerPage: spec.install.url } : {}) };
    };
    const engines: EngineRowView[] = cat.catalog.engines.map(e => {
      const s = e.native?.source;
      const row: EngineRowView = {
        id: e.id, name: e.name, origin: e.origin, from: e.from, kind: e.kind, homepage: e.homepage, ...(e.licence ? { licence: e.licence } : {}), ...(e.notes ? { notes: e.notes } : {}),
        verdict: e.verdict, ...(e.native ? { route: e.native.route } : {}), source: e.container ? 'container' : e.linked ? 'linked' : s!.kind, ...(e.linked ? { endpoint: e.linked.endpoint } : {}), ...(s?.kind === 'github-release' ? { repo: s.repo } : {}),
        ...(s?.kind === 'winget' ? { packageId: s.packageId } : {}), ...(e.container ? { gpu: e.container.gpu } : {}),
        installable: installableOf(e), installs: this.installs.filter(i => i.engine === e.id), ...(this.checks.get(e.id) ? { check: this.checks.get(e.id) } : {}),
        // llama.cpp's ROCm build needs the HIP SDK's hipblas.dll (gate G2); ComfyUI's AMD build carries its own ROCm
        ...(e.kind === 'llama-cpp' && e.native?.route === 'rocm' ? { hipblas: this.hipblas() } : {}), ...(s?.kind === 'winget' ? { winget: wingetLines(s.packageId) } : {}),
        ...(s?.kind === 'installer-page' ? { installerPage: s.url } : {}), ...(e.container?.checked ? { checked: e.container.checked } : {}),
        ...(e.native && (e.kind === 'ollama' || e.kind === 'lm-studio' || e.kind === 'strata') && s?.kind !== 'github-release' ? { detected: detectedOf(e.kind) } : {}),
      };
      return row;
    });
    const named = new Set(engines.filter(r => r.detected).map(r => r.kind));
    const detected = (['ollama', 'lm-studio', 'strata'] as const).filter(k => !named.has(k)).map(detectedOf);
    return { folder, engines, detected, install: this.installView(), catalogFolder: cat.folder, problems: [...this.problems, ...cat.problems], hardwareAt: cat.hardwareAt, detectedAt: detection?.at ?? null };
  }

  // ------------------------------------------------------------------------------------------------ pause and quit

  /** The install's side of Pause everything: listed while it runs, stopped by the pause's cancel. */
  pauseSource(): PauseSource {
    return {
      name: 'engine-install',
      work: () => {
        const j = this.job;
        if (!j || !installActive(j.view)) return [];
        return [{ id: j.view.id, kind: 'job', title: `Engine install: ${j.view.engineName}${j.view.tag ? ` ${j.view.tag}` : ''} (${STEP_WORDS[j.view.step].toLowerCase()})`, startedBy: 'You (Local models › Engines)', since: j.view.startedAt, phase: 'running', cooperative: true, stopping: !!j.stopReason,
          detail: 'An install Lattice Aspect runs itself: it downloads, unpacks, checks and puts a build in place. It stops by itself while Lattice Aspect is paused, keeping what was downloaded, and installs nothing half way.', force: { ok: false, why: 'it is work inside Lattice Aspect; it stops with its own cancel' } }];
      },
      cancel: (id) => {
        const j = this.job;
        if (!j || j.view.id !== id || !installActive(j.view)) throw new Error('it is not running any more');
        this.stop(j, 'pause');
        return 'install stopped; nothing is installed, and what was downloaded is kept';
      },
      outcome: (id) => (this.job?.view.id === id ? ({ running: undefined, done: 'finished', failed: 'failed', cancelled: 'was cancelled', stopped: 'was stopped, nothing installed' } as const)[this.job.view.state] : undefined),
    };
  }

  /** At quit: stop an install that runs, keeping what it downloaded. */
  async shutdown(): Promise<void> {
    this.closing = true;
    const j = this.job;
    if (!j || !installActive(j.view)) return;
    this.stop(j, 'shutdown');
    await within(j.finished, 8_000);
  }
}

// ---------------------------------------------------------------------------------------------------- helpers

/** Why a stored record is not used, or undefined: its fields' shapes, the engine id and tag rules, its folder exactly
 * <folder>\<engine>\<tag>, its binary inside that folder. */
function recordProblem(v: unknown, folder: string | null): string | undefined {
  const r = v as EngineInstall;
  if (!r || typeof r !== 'object' || typeof r.name !== 'string' || typeof r.kind !== 'string' || typeof r.route !== 'string' || !Array.isArray(r.assets) || typeof r.dir !== 'string' || typeof r.binary !== 'string') return 'its fields are not those of a build record';
  const engine = engineIdProblem(r.engine);
  if (engine) return `its engine id is ${engine}`;
  if (tagProblem(r.tag)) return 'its tag is not a plain release tag';
  if (!folder) return 'no engines folder is recorded beside it';
  if (!path.isAbsolute(r.dir) || !samePath(r.dir, path.join(folder, r.engine, r.tag))) return `its folder is not ${path.join(folder, r.engine, r.tag)}`;
  if (!path.isAbsolute(r.binary) || samePath(r.binary, r.dir) || !isInside(r.dir, r.binary)) return 'its program is not inside its folder';
  if (r.binarySha256 !== undefined && !/^[0-9a-f]{64}$/.test(r.binarySha256)) return 'its program\'s checksum is not a SHA-256';
  return undefined;
}

/** A plain file with a single link (never a link, never a second name for another file), absent, or anything else. */
function plainFile(p: string): 'plain' | 'absent' | 'other' {
  const st = lstat(p);
  if (!st) return 'absent';
  return st.isFile() && !st.isSymbolicLink() && st.nlink === 1 ? 'plain' : 'other';
}

/** A folder renamed within the engines folder, tried again a few times: a virus scanner reading the files it just saw
 * unpacked can hold them for a moment. Between tries a stop (cancel, pause, quit) ends it with nothing renamed. Never over a
 * folder that exists (the caller checked, and Windows refuses it). */
export async function renameFolder(from: string, to: string, stopped: () => boolean, rename: (a: string, b: string) => void): Promise<void> {
  for (let i = 0; ; i++) {
    try { rename(from, to); return; }
    catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (stopped()) throw new Stop('');
      if (i >= 4 || (code !== 'EPERM' && code !== 'EBUSY' && code !== 'EACCES')) throw new Stop(`The unpacked build could not be moved to ${to} (${code ?? 'error'}).`);
      await new Promise(r => setTimeout(r, 400));
      if (stopped()) throw new Stop('');
    }
  }
}

/** A .zip starts with a local file header (PK\x03\x04), or is an empty archive's end record (PK\x05\x06). */
function isZip(file: string): boolean {
  let fd: number | undefined;
  try {
    fd = fs.openSync(file, 'r');
    const head = Buffer.alloc(4);
    if (fs.readSync(fd, head, 0, 4, 0) !== 4) return false;
    return head[0] === 0x50 && head[1] === 0x4b && ((head[2] === 3 && head[3] === 4) || (head[2] === 5 && head[3] === 6));
  } catch { return false; } finally { if (fd !== undefined) fs.closeSync(fd); }
}

async function sha256Of(file: string, signal: AbortSignal): Promise<string> {
  const hash = createHash('sha256'), stream = fs.createReadStream(file, { highWaterMark: 1 << 20 });
  try { for await (const chunk of stream as AsyncIterable<Buffer>) { if (signal.aborted) throw new Stop(''); hash.update(chunk); } } finally { stream.destroy(); }
  return hash.digest('hex');
}

const TOO_MANY = '\0too many';
/** The first link or reparse point under a folder (by lstat), undefined when there is none, or TOO_MANY past 50,000
 * entries (then it could not be checked, which is never read as "no link"). */
function firstLink(root: string): string | undefined {
  const queue = [root];
  let n = 0;
  while (queue.length) {
    const dir = queue.shift()!;
    for (const name of fs.readdirSync(dir)) {
      const full = path.join(dir, name), st = fs.lstatSync(full);
      if (st.isSymbolicLink()) return full;
      if (st.isDirectory()) queue.push(full);
      if (++n > 50_000) return TOO_MANY;
    }
  }
  return undefined;
}


async function within(p: Promise<unknown>, ms: number): Promise<void> {
  let timer: NodeJS.Timeout | undefined;
  await Promise.race([p, new Promise<void>(r => { timer = setTimeout(r, ms); })]);
  clearTimeout(timer);
}
