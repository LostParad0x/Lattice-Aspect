import fs from 'node:fs';
import path from 'node:path';
import { createHash, randomBytes } from 'node:crypto';
import { coded } from '../lib/http.js';
import { defaultDrive, type DriveSpace, type ModelLibrary } from '../local/models.js';
import { RELEASES_DOWNLOAD, releaseFileAddress, releaseFiles, type ReleaseAsset, type ReleaseOptions } from '../local/releases.js';
import { GITHUB_FILE_HOSTS, defaultUnpackRun, renameFolder } from '../local/engines.js';
import { listArchive, unpackWatched, walkPlain, type UnpackJob, type UnpackRun } from '../local/unpack.js';
import { HUB_FILE_HOSTS } from '../local-media/fetch.js';
import { archiveListProblem, verboseListing } from '../../shared/local-engines.js';
import type { PauseGate } from '../../shared/pause.js';
import { AUDIOCPP_PACKAGE, AUDIOCPP_RELEASE, HEARING_RELEASE, KOKORO_RELEASE, SPEECHCPP_PACKAGE, SPEECHCPP_RELEASE, STARTER_VOICES, setupRunActive, setupSize, type SetupDownloadId, type StarterVoiceSpec, type VoiceSetupDownload, type VoiceSetupRunView } from '../../shared/voice-setup.js';
import { AUDIOCPP_SERVER, transcriptOf } from './talk/speech/audiocpp.js';
import { ASR_FILES } from './talk/ears.js';
import { KOKORO_FILES } from './talk/speech/kokoro.js';
import { KOKORO_TECH_LEXICON_FILE, KOKORO_TECH_LEXICON_TEXT } from './talk/speech/kokoro-tech-lexicon.js';

const SPEECHCPP_SERVER = 'speech.exe';

/**
 * The one-press voice setup's downloads (2026-11-23; docs/voice/README.md, "Set up voice in one press"): the hearing models
 * from sherpa-onnx's GitHub release, audio.cpp's program from its GitHub release and its Drama 3 package from Hugging Face,
 * only when the card has shown them with their sizes and the owner's press names them (server/voice/setup.ts). Each goes
 * through the pieces the engine installs and Creative Studio's downloads already use, and nothing else.
 *
 * **What a GitHub file is checked against (the owner, 2026-12-25).** Publishers replace files under a tag they keep: sherpa-onnx re-exported Parakeet on 2026-12-25, and the size and
 * SHA-256 written here in November refused it. So each press asks GitHub what the release holds now (local/releases.ts
 * releaseFiles) and checks the download against that size and SHA-256. The figures in shared/voice-setup.ts are what the card
 * shows before the press, and what is used only when GitHub's API gives no answer (its limit, an outage). A part kept from a
 * file since replaced is dropped and fetched again. The files unpacked are still looked for by name.
 *
 *  - **The hearing models** (the coordinator's follow-up the same night: one press for a newcomer): Silero VAD
 *    (`silero_vad.onnx`) into `<folder>\hearing\silero`, and Parakeet TDT 0.6B v2 int8 (its `.tar.bz2`) unpacked into
 *    `<folder>\hearing\sherpa-onnx-nemo-parakeet-tdt-0.6b-v2-int8`, from the `asr-models` release of k2-fsa/sherpa-onnx at
 *    the address built from the repository, the tag and the name.
 *
 *  - **The program** (`<folder>\audio.cpp\v0.9.6-cuda13.3`): the release v0.9.6 of 0xShug0/audio.cpp, read by its tag
 *    (local/releases.ts: no sign-in, no redirect, 15 s), so it is found however many releases follow it; v0.9.6 is the build
 *    whose options and figures were measured on 2026-11-23. Each file through the model manager's own download (ModelLibrary.fetchReserved, node:https, GitHub's hosts
 *    only, every redirect included, its SHA-256 computed as it arrives, resumed after a stop), holding the one transfer for
 *    the whole press. Then each zip listed twice with Windows' own tar and held to the engine installs' rules
 *    (archiveListProblem, verboseListing: no entry climbing out, no absolute path, no name twice, no two zips holding the same
 *    file), the room checked against what they declare, both unpacked into one fresh folder with the drive watched
 *    (local/unpack.ts), what was unpacked walked (no link, no second hard link, nothing outside), audiocpp_server.exe found
 *    once, and the folder renamed into place (never over one that exists). The zips are deleted once it is in place.
 *  - **The package** (`<folder>\models\Drama-3-GGUF\drama-3-backbone-8bit-experts-Q4_K_S.gguf`): the free space checked
 *    first, then the model manager's download from an address built here from the repository, the pinned commit and the
 *    file's name (Hugging Face's own hosts only), with the measured SHA-256 as the checksum it must have; a stop keeps the
 *    part and the next press goes on from there. A file of that name and size already there is used as it is.
 *
 * One press at a time; Cancel, the pause and a quit stop it at any step, keeping what was downloaded. When both are in place
 * their paths go into the voice settings (`done`). Nothing is run: no server is started, no model loaded.
 */

const DOWNLOADS = '.downloads', UNPACK_PREFIX = '.unpack-', TICK_MS = 250, LIST_MS = 5 * 60_000, UNPACK_MS = 15 * 60_000;
const DEFAULT_RESERVE = 1024 ** 3;
/** What the two archives may declare unpacked at most (the measured build unpacks to well under 2 GB). */
const UNPACK_MAX_BYTES = 8 * 1024 ** 3;
const MAX_ENTRIES = 5_000;
export const SETUP_RESUME_HINT = 'Click Set up voice again to go on from there.';
const HUB_BASE = 'https://huggingface.co';

type ReleaseFiles = { repo: string; tag: string; folder: string; files: ReadonlyArray<{ name: string; bytes: number; sha256: string }> };
type PackageFile = { repo: string; revision: string; file: string; bytes: number; sha256: string; folder: string };
type HearingFile = { file: string; bytes: number; sha256: string; folder: string };
type HearingFiles = { repo: string; tag: string; vad: HearingFile; asr: HearingFile };
type KokoroArchive = { repo: string; tag: string; file: string; bytes: number; sha256: string; folder: string };
/** What a finished press puts in the voice settings. */
export interface SetupFacts { folder?: string; model?: string; speechcppProgram?: string; speechcppModel?: string; kokoroFolder?: string; vadFolder?: string; asrFolder?: string; voiceRef?: string }

export interface SetupDownloadOptions {
  /** The model manager, whose download each file goes through and whose one transfer at a time the press holds. */
  library: () => ModelLibrary | undefined;
  pause?: PauseGate;
  /** Tests only: a stand-in GitHub (apiBase, downloadBase), its hosts, a stand-in Hugging Face, and the files expected. */
  releases?: Omit<ReleaseOptions, 'signal'>;
  githubHosts?: readonly string[];
  hubBase?: string;
  hubHosts?: readonly string[];
  release?: ReleaseFiles;
  pkg?: PackageFile;
  speechRelease?: ReleaseFiles;
  speechPkg?: PackageFile;
  kokoro?: KokoroArchive;
  hearing?: HearingFiles;
  /** Tests only: override starter voice specs (bytes & sha256) for stand-in Hugging Face. */
  starterVoices?: readonly StarterVoiceSpec[];
  run?: UnpackRun;
  tar?: string;
  env?: NodeJS.ProcessEnv;
  drive?: (dir: string) => Promise<DriveSpace | null>;
  reserveBytes?: number;
  unpackMs?: number;
  diskPollMs?: number;
  rename?: (from: string, to: string) => void;
  now?: () => number;
  /** Both are in place: their paths, for the voice settings (runId identifies the completed press). May return a short note appended to the run's summary (B2). */
  done(facts: SetupFacts, runId?: string): string | void;
  /** Called whenever a press finishes without completing (cancelled, paused, stopped or failed). */
  onAbort?: (runId: string) => void;
}

export interface SetupStartOptions {
  /** Plain sentence shown while switching from a working engine (A1). */
  deferNotice?: string;
  /** Short name of the current working engine kept untouched if this download stops or fails. */
  keptEngineName?: string;
}

interface Job {
  view: VoiceSetupRunView;
  token: string;
  controller: AbortController;
  stopReason?: 'cancel' | 'pause' | 'shutdown';
  keptEngineName?: string;
  unpackDir?: string;
  keepUnpack?: boolean;
  finished: Promise<void>;
}

class Stop extends Error {}

const lstat = (p: string): fs.Stats | undefined => { try { return fs.lstatSync(p); } catch { return undefined; } };
const plainFile = (p: string) => { const s = lstat(p); return !!s && s.isFile() && !s.isSymbolicLink() && s.nlink === 1; };
/** A .tar.bz2 begins as bzip2 does: BZh. */
const isBzip2 = (file: string) => { let fd: number | undefined; try { fd = fs.openSync(file, 'r'); const b = Buffer.alloc(3); return fs.readSync(fd, b, 0, 3, 0) === 3 && b.toString('latin1') === 'BZh'; } catch { return false; } finally { if (fd !== undefined) fs.closeSync(fd); } };
const isZip = (file: string) => { let fd: number | undefined; try { fd = fs.openSync(file, 'r'); const b = Buffer.alloc(4); return fs.readSync(fd, b, 0, 4, 0) === 4 && b.readUInt32LE(0) === 0x04034b50; } catch { return false; } finally { if (fd !== undefined) fs.closeSync(fd); } };

export class SetupDownloader {
  private job?: Job;
  private closing = false;
  private readonly run: UnpackRun;
  constructor(private readonly opts: SetupDownloadOptions) { this.run = opts.run ?? defaultUnpackRun; }

  private now() { return this.opts.now?.() ?? Date.now(); }
  private iso() { return new Date(this.now()).toISOString(); }
  private reserve() { return this.opts.reserveBytes ?? DEFAULT_RESERVE; }
  private drive() { return this.opts.drive ?? defaultDrive; }
  /** The files expected: the measured releases and packages unless a test names its own. */
  get release(): ReleaseFiles { return this.opts.release ?? AUDIOCPP_RELEASE; }
  get pkg(): PackageFile { return this.opts.pkg ?? AUDIOCPP_PACKAGE; }
  get speechRelease(): ReleaseFiles { return this.opts.speechRelease ?? SPEECHCPP_RELEASE; }
  get speechPkg(): PackageFile { return this.opts.speechPkg ?? SPEECHCPP_PACKAGE; }
  get kokoro(): KokoroArchive { return this.opts.kokoro ?? KOKORO_RELEASE; }
  get hearing(): HearingFiles { return this.opts.hearing ?? HEARING_RELEASE; }
  get starterVoices(): readonly StarterVoiceSpec[] { return this.opts.starterVoices ?? STARTER_VOICES; }
  /** The downloads can run here: the model manager is there. */
  available(): boolean { return !!this.opts.library(); }

  /** The press under way or the last, with the live progress of the file being fetched. */
  view(): VoiceSetupRunView | null {
    const j = this.job;
    if (!j) return null;
    const live = setupRunActive(j.view) ? this.opts.library()?.fetchedView(j.token) ?? null : null;
    return { ...j.view, steps: j.view.steps.map((s) => ({ ...s, ...(s.state === 'running' && live ? { progress: { doneBytes: live.receivedBytes ?? 0, totalBytes: live.totalBytes ?? null } } : s.progress ? { progress: { ...s.progress } } : {}) })) };
  }

  /** The sentence the model manager says while the press holds the transfer. */
  busyWords(): string | undefined { return setupRunActive(this.job?.view) ? 'Set up voice is downloading (Voice panel). One transfer at a time: cancel it there, or wait for it to finish.' : undefined; }

  /** Starts the downloads the plan offered, into `folder`. Refused while one runs, while paused, while closing, and when the
   * model manager is not there. */
  start(downloads: readonly VoiceSetupDownload[], folder: string, opts: SetupStartOptions = {}): VoiceSetupRunView {
    if (this.closing) throw coded('Lattice Aspect is shutting down; nothing new starts.', 'UNAVAILABLE');
    const held = this.opts.pause?.holding();
    if (held) throw coded(`${held} Nothing was downloaded.`, 'PAUSED');
    if (setupRunActive(this.job?.view)) throw coded('Set up voice is already downloading. One at a time: cancel it, or wait for it to finish.', 'CONFLICT');
    const lib = this.opts.library();
    if (!lib) throw coded('The downloads need Local models\' downloader, and the Local models module is off in this service.', 'UNAVAILABLE');
    if (!downloads.length) throw coded('There is nothing to download.', 'BAD_REQUEST');
    const token = lib.reserveTransfer(this.busyWords() ?? 'Set up voice is downloading (Voice panel). One transfer at a time.');
    const view: VoiceSetupRunView = { id: randomBytes(4).toString('hex'), state: 'running', ...(opts.deferNotice ? { deferNotice: opts.deferNotice } : {}), steps: downloads.map((d) => ({ id: d.id, name: d.name, ...(d.role ? { role: d.role } : {}), ...(d.runsOn ? { runsOn: d.runsOn } : {}), state: 'waiting' })), startedAt: this.iso() };
    let finish!: () => void;
    const job: Job = { view, token, controller: new AbortController(), ...(opts.keptEngineName ? { keptEngineName: opts.keptEngineName } : {}), finished: new Promise<void>((r) => { finish = r; }) };
    this.job = job;
    const tick = setInterval(() => { if (setupRunActive(job.view) && !job.stopReason && this.opts.pause?.holding()) this.stop(job, 'pause'); }, TICK_MS);
    void this.runAll(job, downloads, folder, lib)
      .catch((error) => this.fail(job, (error as Error).message))
      .finally(() => { clearInterval(tick); this.removeUnpack(job, folder); lib.releaseTransfer(token); finish(); });
    return this.view()!;
  }

  private stopped(job: Job): void { if (job.stopReason) throw new Stop(''); }
  /** A download that would not start or ended because of a stop or the pause is a stop, not a failure. */
  private stopOr(job: Job, error: unknown, words: string): Stop {
    if (!job.stopReason && this.opts.pause?.holding()) job.stopReason = 'pause';
    return job.stopReason ? new Stop('') : new Stop(`${words}: ${(error as Error).message}`);
  }
  private unpackJob(job: Job): UnpackJob { return { signal: job.controller.signal, stopped: () => this.stopped(job) }; }
  private stepOf(job: Job, id: SetupDownloadId) { return job.view.steps.find((s) => s.id === id)!; }

  private async runAll(job: Job, downloads: readonly VoiceSetupDownload[], folder: string, lib: ModelLibrary): Promise<void> {
    const facts: SetupFacts = {};
    for (const d of downloads) {
      this.stopped(job);
      const s = this.stepOf(job, d.id);
      s.state = 'running';
      if (d.id === 'vad') facts.vadFolder = await this.vad(job, folder, lib);
      else if (d.id === 'asr') facts.asrFolder = await this.asr(job, folder, lib);
      else if (d.id === 'voice') facts.voiceRef = await this.starterVoice(job, folder, lib, d.voiceId);
      else if (d.id === 'program' && d.engine === 'speechcpp') facts.speechcppProgram = await this.speechProgram(job, folder, lib);
      else if (d.id === 'package' && d.engine === 'speechcpp') facts.speechcppModel = await this.speechPackageFile(job, folder, lib);
      else if (d.id === 'package' && d.engine === 'kokoro') facts.kokoroFolder = await this.kokoroPackage(job, folder, lib);
      else if (d.id === 'program') facts.folder = await this.program(job, folder, lib);
      else facts.model = await this.packageFile(job, folder, lib);
      s.state = 'done';
      delete s.progress;
    }
    const doneNote = this.opts.done(facts, job.view.id);
    const placed = [
      facts.vadFolder ? `Silero VAD in ${facts.vadFolder}` : '',
      facts.asrFolder ? `Parakeet in ${facts.asrFolder}` : '',
      facts.folder ? `audio.cpp in ${facts.folder}` : '',
      facts.model ? `Drama 3 in ${facts.model}` : '',
      facts.speechcppProgram ? `speech.cpp in ${facts.speechcppProgram}` : '',
      facts.speechcppModel ? `Drama 3 in ${facts.speechcppModel}` : '',
      facts.kokoroFolder ? `Kokoro-82M in ${facts.kokoroFolder}` : '',
      facts.voiceRef ? `starter voice in ${facts.voiceRef}` : '',
    ].filter(Boolean);
    const list = placed.length > 1 ? `${placed.slice(0, -1).join(', ')}, and ${placed[placed.length - 1]}` : placed.join('');
    const suffix = typeof doneNote === 'string' && doneNote.trim() ? ` ${doneNote.trim()}` : ` The voice settings now name ${placed.length === 1 ? 'it' : 'them'}.`;
    Object.assign(job.view, { state: 'done', endedAt: this.iso(), detail: `In place: ${list}, each checked against its SHA-256.${suffix} Nothing was run.` });
  }

  // ------------------------------------------------------------------------------------------------ the pieces every download shares

  /** Refuses a folder on the way that is a link or a file. */
  private plainFolders(...dirs: string[]): void {
    for (const p of dirs) { const st = lstat(p); if (st?.isSymbolicLink()) throw new Stop(`${p} is a link; Lattice Aspect does not write through it.`); if (st && !st.isDirectory()) throw new Stop(`${p} is a file; Lattice Aspect needs that name for a folder.`); }
  }

  /**
   * The files of a release as GitHub lists them now, each with the size and SHA-256 to check it against. When GitHub's API gives
   * no answer (its limit on requests without a sign-in, an outage), the figures this version shipped with are used, and
   * `unasked` says why, for the message should the file turn out to have changed since.
   */
  private async published(job: Job, step: VoiceSetupRunView['steps'][number], r: { repo: string; tag: string }, files: ReadonlyArray<{ name: string; bytes: number; sha256: string }>): Promise<{ files: ReleaseAsset[]; unasked?: string }> {
    step.detail = `Asking GitHub what the ${r.tag} release of ${r.repo} holds now.`;
    try { return { files: await releaseFiles(r.repo, r.tag, files.map((f) => f.name), { ...this.opts.releases, signal: job.controller.signal, ...(this.opts.now ? { now: this.opts.now } : {}) }) }; }
    catch (error) {
      this.stopped(job);
      const code = (error as { code?: string }).code, why = (error as Error).message;
      if (code !== 'RATE_LIMITED' && code !== 'UNAVAILABLE' && code !== 'PROVIDER_REFUSED') throw new Stop(why);
      return { files: files.map((f) => ({ name: f.name, bytes: f.bytes, sha256: f.sha256, url: releaseFileAddress(this.opts.releases?.downloadBase ?? RELEASES_DOWNLOAD, r.repo, r.tag, f.name) })), unasked: why };
    }
  }

  /** What an earlier press left of a file its publisher has since replaced, in this setup's own downloads folder: a whole
   * archive, or a part whose note names another SHA-256. Neither can be used or resumed, so it is dropped. */
  private dropReplaced(dir: string, a: { name: string; sha256: string }): void {
    const file = path.join(dir, a.name), part = `${file}.part`, drop = (f: string) => { if (plainFile(f)) try { fs.unlinkSync(f); } catch { /* held: the download says so */ } };
    if (path.basename(dir) === DOWNLOADS) drop(file);
    let kept: unknown;
    try { kept = (JSON.parse(fs.readFileSync(`${part}.json`, 'utf8')) as { sha256?: unknown }).sha256; } catch { return; }
    if (typeof kept === 'string' && kept.toLowerCase() !== a.sha256) { drop(part); drop(`${part}.json`); }
  }

  /** Each file into `dir` through the model manager's download, verified as it arrives, resumed after a stop; a file kept
   * whole from an earlier press whose size and SHA-256 match is used as it is. */
  private async fetchVerified(job: Job, step: VoiceSetupRunView['steps'][number], dir: string, files: ReadonlyArray<{ name: string; bytes: number; sha256: string; url: string }>, lib: ModelLibrary, words: { engine: string; source: string; hosts: readonly string[]; hostsWords?: string; unasked?: string }): Promise<void> {
    for (const a of files) {
      this.stopped(job);
      const file = path.join(dir, a.name);
      if (plainFile(file) && fs.statSync(file).size === a.bytes && await sha256Of(file, job.controller.signal) === a.sha256) { step.detail = `${a.name} was downloaded before; its SHA-256 matches.`; continue; }
      this.dropReplaced(dir, a);
      step.detail = `Downloading ${a.name} (${setupSize(a.bytes)}) from ${words.source}.`;
      try { await lib.fetchReserved(job.token, { url: a.url, dir, fileName: a.name, sha256: a.sha256, sourceDetail: words.source, engine: words.engine, hosts: words.hosts, ...(words.hostsWords ? { hostsWords: words.hostsWords } : {}), cancelWords: 'That file is part of Set up voice: cancel it in the Voice panel.', resume: { hint: SETUP_RESUME_HINT, unverifiedOk: false } }); }
      catch (error) { throw this.stopOr(job, error, a.name); }
      await lib.fetchSettled(job.token);
      const d = lib.fetchedView(job.token);
      if (d?.state !== 'done') {
        if (job.stopReason || d?.state === 'cancelled' || d?.state === 'stopped') { job.stopReason ??= d?.state === 'cancelled' ? 'cancel' : 'pause'; throw new Stop(''); }
        throw new Stop(`${a.name}: ${d?.detail ?? 'it did not finish.'}${words.unasked && d?.checksum.verified === false ? ` It may have been updated by its publisher, and GitHub could not be asked: ${words.unasked}` : ''}`);
      }
    }
  }

  /**
   * Archives into one folder put in place at `target`: each listed twice by Windows' own tar and held to the engine installs'
   * rules (no entry climbing out, no absolute path, no name twice, no two archives with the same file), the room checked
   * against what they declare, unpacked into a fresh folder with the drive watched, walked (no link, nothing outside), the
   * folder `top` names renamed into place (never over one that exists), and the archives deleted.
   */
  private async installArchives(job: Job, step: VoiceSetupRunView['steps'][number], root: string, archives: readonly string[], target: string, o: { what: string; kind: 'zip' | 'bzip2'; top: (unpacked: string, files: string[]) => string; beforeRename?: (top: string) => void }): Promise<{ files: number; bytes: number }> {
    const tar = this.tarPath(), unpack = this.unpackJob(job), files = new Map<string, string>();
    let declared = 0;
    const drop = (f: string) => { try { fs.unlinkSync(f); } catch { /* not there */ } };
    for (const archive of archives) {
      const name = path.basename(archive);
      if (!(o.kind === 'zip' ? isZip(archive) : isBzip2(archive))) { drop(archive); throw new Stop(`${name} is not a ${o.kind === 'zip' ? '.zip' : '.tar.bz2'} archive (it does not start as one). It was deleted.`); }
      step.detail = `Listing ${name} with Windows' own tar.`;
      const names = await listArchive(this.run, tar, ['-t', '-f', archive], name, LIST_MS, unpack, () => drop(archive));
      const refused = archiveListProblem(names, name);
      if (refused) { drop(archive); throw new Stop(`${refused} It was deleted.`); }
      const detailed = verboseListing(names, await listArchive(this.run, tar, ['-t', '-v', '-f', archive], name, LIST_MS, unpack, () => drop(archive)), name);
      if ('problem' in detailed) { drop(archive); throw new Stop(`${detailed.problem.replace('an engine install', o.what)} It was deleted.`); }
      declared += detailed.bytes;
      for (const n of names.filter((x) => !x.endsWith('/'))) {
        const other = files.get(n.toLowerCase());
        if (other) throw new Stop(`${other} and ${name} both hold ${n}, and one would be written over the other.`);
        files.set(n.toLowerCase(), name);
      }
    }
    if (declared > UNPACK_MAX_BYTES) throw new Stop(`The archives declare ${setupSize(declared)} unpacked, more than the ${setupSize(UNPACK_MAX_BYTES)} ${o.what} is allowed. Nothing was unpacked.`);
    const free = (await this.drive()(root).catch(() => null))?.freeBytes ?? null;
    if (free === null) throw new Stop(`The free space on ${root}'s drive could not be read, so nothing was unpacked.`);
    if (declared + this.reserve() > free) throw new Stop(`Not enough room to unpack: the archives declare ${setupSize(declared)}, and the drive has ${setupSize(free)} free (${setupSize(this.reserve())} is kept spare). Nothing was unpacked.`);
    const dir = this.freshUnpackDir(root);
    job.unpackDir = dir;
    for (const archive of archives) {
      this.stopped(job);
      step.detail = `Unpacking ${path.basename(archive)} with Windows' own tar.`;
      await unpackWatched({ run: this.run, tar, archive, dir, folder: root, ms: this.opts.unpackMs ?? UNPACK_MS, job: unpack, drive: this.drive(), reserve: this.reserve(), maxBytes: UNPACK_MAX_BYTES, ...(this.opts.diskPollMs ? { pollMs: this.opts.diskPollMs } : {}), onUnconfirmed: () => { job.keepUnpack = true; } });
    }
    const walked = await walkPlain(dir, { maxEntries: MAX_ENTRIES, maxBytes: UNPACK_MAX_BYTES, job: unpack, what: o.what });
    this.stopped(job);
    const top = o.top(dir, walked.files);
    this.stopped(job);
    o.beforeRename?.(top);
    this.stopped(job);
    if (lstat(target)) throw new Stop(`${target} is already there; nothing is put over it. Choose it in Settings, or move it away.`);
    await renameFolder(top, target, () => !!job.stopReason, this.opts.rename ?? ((a, b) => fs.renameSync(a, b)));
    for (const archive of archives) drop(archive);
    // what is left of the unpack folder (empty, when the folder put in place was inside it)
    try { if (lstat(dir) && path.basename(dir).startsWith(UNPACK_PREFIX)) fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3 }); } catch { /* the next press clears it */ }
    job.unpackDir = undefined;
    try { const dl = path.dirname(archives[0]!); if (path.basename(dl) === DOWNLOADS && !fs.readdirSync(dl).length) fs.rmdirSync(dl); } catch { /* left: not empty */ }
    return { files: walked.files.length, bytes: walked.bytes };
  }

  // ------------------------------------------------------------------------------------------------ the hearing models

  /** Silero VAD into `<folder>\hearing\silero`, checked as it arrives. One already there stays: a download takes that name only
   * once it is whole and checked. */
  private async vad(job: Job, folder: string, lib: ModelLibrary): Promise<string> {
    const h = this.hearing, step = this.stepOf(job, 'vad');
    const target = path.join(folder, 'hearing', h.vad.folder);
    if (plainFile(path.join(target, h.vad.file)) && fs.statSync(path.join(target, h.vad.file)).size > 0) { step.detail = `Already in ${target}.`; return target; }
    this.plainFolders(folder, path.join(folder, 'hearing'), target);
    fs.mkdirSync(target, { recursive: true });
    const now = await this.published(job, step, h, [{ name: h.vad.file, bytes: h.vad.bytes, sha256: h.vad.sha256 }]);
    await this.fetchVerified(job, step, target, now.files, lib, { engine: 'Silero VAD', source: `the ${h.tag} release of ${h.repo} on GitHub`, hosts: this.opts.githubHosts ?? GITHUB_FILE_HOSTS, ...(now.unasked ? { unasked: now.unasked } : {}) });
    step.detail = `In ${target}; its SHA-256 matches.`;
    return target;
  }

  /** Parakeet TDT 0.6B v2 (int8) into `<folder>\hearing\sherpa-onnx-nemo-parakeet-tdt-0.6b-v2-int8`: its archive downloaded
   * and checked as Silero's is, then unpacked as the program's archives are; the folder holding all four of its files is put
   * in place. */
  private async asr(job: Job, folder: string, lib: ModelLibrary): Promise<string> {
    const h = this.hearing, step = this.stepOf(job, 'asr');
    const root = path.join(folder, 'hearing'), target = path.join(root, h.asr.folder);
    if (ASR_FILES.every((f) => plainFile(path.join(target, f)))) { step.detail = `Already in ${target}.`; return target; }
    this.plainFolders(folder, root);
    const downloads = path.join(root, DOWNLOADS);
    fs.mkdirSync(downloads, { recursive: true });
    this.clearStaleUnpacks(root);
    const now = await this.published(job, step, h, [{ name: h.asr.file, bytes: h.asr.bytes, sha256: h.asr.sha256 }]);
    await this.fetchVerified(job, step, downloads, now.files, lib, { engine: 'Parakeet TDT 0.6B v2', source: `the ${h.tag} release of ${h.repo} on GitHub`, hosts: this.opts.githubHosts ?? GITHUB_FILE_HOSTS, ...(now.unasked ? { unasked: now.unasked } : {}) });
    const done = await this.installArchives(job, step, root, [path.join(downloads, h.asr.file)], target, {
      what: 'the speech-recognition model', kind: 'bzip2',
      top: (dir, files) => {
        const tops = [...new Set(files.filter((f) => path.basename(f) === ASR_FILES[0] && f.split(/[\\/]/).length <= 2).map((f) => path.dirname(path.join(dir, f))))];
        if (tops.length !== 1) throw new Stop(tops.length ? `The archive holds the model's files in ${tops.length} places, so it is not clear which to use.` : 'The archive does not hold the speech-recognition model\'s files.');
        if (!ASR_FILES.every((f) => plainFile(path.join(tops[0]!, f)))) throw new Stop(`The archive does not hold all four of the model's files (${ASR_FILES.join(', ')}).`);
        return tops[0]!;
      },
    });
    step.detail = `In ${target}: ${done.files.toLocaleString('en-US')} files, ${setupSize(done.bytes)}; the download matched its SHA-256.`;
    return target;
  }

  // ------------------------------------------------------------------------------------------------ the program

  private async program(job: Job, folder: string, lib: ModelLibrary): Promise<string> {
    const r = this.release, step = this.stepOf(job, 'program');
    const root = path.join(folder, 'audio.cpp'), target = path.join(root, r.folder);
    if (plainFile(path.join(target, AUDIOCPP_SERVER))) { step.detail = `Already in ${target}.`; return target; }
    // 1. the release read by its tag: both files, with the size and SHA-256 it lists now
    const now = await this.published(job, step, r, r.files), assets = now.files;
    this.stopped(job);
    this.plainFolders(folder, root);
    const downloads = path.join(root, DOWNLOADS);
    fs.mkdirSync(downloads, { recursive: true });
    this.clearStaleUnpacks(root);
    // 2. each file through the model manager's download, verified as it arrives, resumed after a stop
    await this.fetchVerified(job, step, downloads, assets, lib, { engine: 'audio.cpp', source: `the release ${r.tag} on GitHub`, hosts: this.opts.githubHosts ?? GITHUB_FILE_HOSTS, ...(now.unasked ? { unasked: now.unasked } : {}) });
    // 3 to 5: unpacked into one folder with Windows' own tar, walked, audiocpp_server.exe once at its top or one folder down
    const done = await this.installArchives(job, step, root, assets.map((a) => path.join(downloads, a.name)), target, {
      what: 'audio.cpp', kind: 'zip',
      top: (dir, files) => {
        const found = files.filter((f) => path.basename(f).toLowerCase() === AUDIOCPP_SERVER && f.split(/[\\/]/).length <= 2);
        if (found.length !== 1) throw new Stop(found.length ? `${AUDIOCPP_SERVER} was found ${found.length} times in what was unpacked, so it is not clear which is the program.` : `No ${AUDIOCPP_SERVER} was found in what was unpacked, so this is not the build measured.`);
        return path.dirname(path.join(dir, found[0]!));
      },
    });
    step.detail = `In ${target}: ${done.files.toLocaleString('en-US')} files, ${setupSize(done.bytes)}; both downloads matched their SHA-256.`;
    return target;
  }

  // ------------------------------------------------------------------------------------------------ the package

  private async packageFile(job: Job, folder: string, lib: ModelLibrary): Promise<string> {
    const p = this.pkg, step = this.stepOf(job, 'package');
    const dir = path.join(folder, 'models', p.folder), file = path.join(dir, p.file);
    if (plainFile(file) && fs.statSync(file).size === p.bytes) { step.detail = `Already in ${file}.`; return file; }
    if (lstat(file) && !plainFile(file)) throw new Stop(`${file} is there but is not a plain file; it is left alone.`);
    for (const q of [folder, path.join(folder, 'models'), dir]) { const st = lstat(q); if (st?.isSymbolicLink()) throw new Stop(`${q} is a link; Lattice Aspect does not write through it.`); if (st && !st.isDirectory()) throw new Stop(`${q} is a file; Lattice Aspect needs that name for a folder.`); }
    fs.mkdirSync(dir, { recursive: true });
    const kept = (() => { try { return fs.statSync(`${file}.part`).size; } catch { return 0; } })();
    const need = p.bytes - kept + this.reserve();
    const free = (await this.drive()(dir).catch(() => null))?.freeBytes ?? null;
    if (free === null) throw new Stop(`The free space on ${dir}'s drive could not be read, so nothing was downloaded.`);
    if (free < need) throw new Stop(`Not enough room: Drama 3 needs ${setupSize(p.bytes - kept)} more and ${setupSize(this.reserve())} spare, and the drive has ${setupSize(free)} free.`);
    this.stopped(job);
    const url = `${(this.opts.hubBase ?? HUB_BASE).replace(/\/+$/, '')}/${p.repo}/resolve/${p.revision}/${p.file}`;
    step.detail = `Downloading ${p.file} (${setupSize(p.bytes)}) from Hugging Face${kept ? `, going on from ${setupSize(kept)}` : ''}.`;
    try { await lib.fetchReserved(job.token, { url, dir, fileName: p.file, sha256: p.sha256, sourceDetail: `Hugging Face, ${p.repo} at ${p.revision.slice(0, 7)}`, engine: 'Drama 3 for audio.cpp', hosts: this.opts.hubHosts ?? HUB_FILE_HOSTS, hostsWords: 'Hugging Face\'s own hosts', cancelWords: 'That file is part of Set up voice: cancel it in the Voice panel.', resume: { hint: SETUP_RESUME_HINT, unverifiedOk: false } }); }
    catch (error) { throw this.stopOr(job, error, p.file); }
    await lib.fetchSettled(job.token);
    const d = lib.fetchedView(job.token);
    if (d?.state !== 'done') {
      if (job.stopReason || d?.state === 'cancelled' || d?.state === 'stopped') { job.stopReason ??= d?.state === 'cancelled' ? 'cancel' : 'pause'; throw new Stop(''); }
      throw new Stop(`${p.file}: ${d?.detail ?? 'it did not finish.'}`);
    }
    step.detail = `In ${file}; its SHA-256 matches.`;
    return file;
  }

  // ------------------------------------------------------------------------------------------------ speech.cpp (Vulkan, R9700)

  private async speechProgram(job: Job, folder: string, lib: ModelLibrary): Promise<string> {
    const r = this.speechRelease, step = this.stepOf(job, 'program');
    const root = path.join(folder, 'speech.cpp'), target = path.join(root, r.folder);
    const existing = path.join(target, SPEECHCPP_SERVER);
    if (plainFile(existing)) { step.detail = `Already in ${existing}.`; return existing; }
    const now = await this.published(job, step, r, r.files), assets = now.files;
    this.stopped(job);
    this.plainFolders(folder, root);
    const downloads = path.join(root, DOWNLOADS);
    fs.mkdirSync(downloads, { recursive: true });
    this.clearStaleUnpacks(root);
    await this.fetchVerified(job, step, downloads, assets, lib, { engine: 'speech.cpp', source: `the release ${r.tag} on GitHub`, hosts: this.opts.githubHosts ?? GITHUB_FILE_HOSTS, ...(now.unasked ? { unasked: now.unasked } : {}) });
    const done = await this.installArchives(job, step, root, assets.map((a) => path.join(downloads, a.name)), target, {
      what: 'speech.cpp', kind: 'zip',
      top: (dir, files) => {
        const found = files.filter((f) => path.basename(f).toLowerCase() === SPEECHCPP_SERVER && f.split(/[\\/]/).length <= 2);
        if (found.length !== 1) throw new Stop(found.length ? `${SPEECHCPP_SERVER} was found ${found.length} times in what was unpacked, so it is not clear which is the program.` : `No ${SPEECHCPP_SERVER} was found in what was unpacked, so this is not the build measured.`);
        return path.dirname(path.join(dir, found[0]!));
      },
    });
    step.detail = `In ${existing}: ${done.files.toLocaleString('en-US')} files, ${setupSize(done.bytes)}; the download matched its SHA-256.`;
    return existing;
  }

  private async speechPackageFile(job: Job, folder: string, lib: ModelLibrary): Promise<string> {
    const p = this.speechPkg, step = this.stepOf(job, 'package');
    const dir = path.join(folder, 'models', p.folder), file = path.join(dir, p.file);
    if (plainFile(file) && fs.statSync(file).size === p.bytes) { step.detail = `Already in ${file}.`; return file; }
    if (lstat(file) && !plainFile(file)) throw new Stop(`${file} is there but is not a plain file; it is left alone.`);
    for (const q of [folder, path.join(folder, 'models'), dir]) { const st = lstat(q); if (st?.isSymbolicLink()) throw new Stop(`${q} is a link; Lattice Aspect does not write through it.`); if (st && !st.isDirectory()) throw new Stop(`${q} is a file; Lattice Aspect needs that name for a folder.`); }
    fs.mkdirSync(dir, { recursive: true });
    const kept = (() => { try { return fs.statSync(`${file}.part`).size; } catch { return 0; } })();
    const need = p.bytes - kept + this.reserve();
    const free = (await this.drive()(dir).catch(() => null))?.freeBytes ?? null;
    if (free === null) throw new Stop(`The free space on ${dir}'s drive could not be read, so nothing was downloaded.`);
    if (free < need) throw new Stop(`Not enough room: Drama 3 needs ${setupSize(p.bytes - kept)} more and ${setupSize(this.reserve())} spare, and the drive has ${setupSize(free)} free.`);
    this.stopped(job);
    const url = `${(this.opts.hubBase ?? HUB_BASE).replace(/\/+$/, '')}/${p.repo}/resolve/${p.revision}/${p.file}`;
    step.detail = `Downloading ${p.file} (${setupSize(p.bytes)}) from Hugging Face${kept ? `, going on from ${setupSize(kept)}` : ''}.`;
    try { await lib.fetchReserved(job.token, { url, dir, fileName: p.file, sha256: p.sha256, sourceDetail: `Hugging Face, ${p.repo} at ${p.revision.slice(0, 7)}`, engine: 'Drama 3 for speech.cpp', hosts: this.opts.hubHosts ?? HUB_FILE_HOSTS, hostsWords: 'Hugging Face\'s own hosts', cancelWords: 'That file is part of Set up voice: cancel it in the Voice panel.', resume: { hint: SETUP_RESUME_HINT, unverifiedOk: false } }); }
    catch (error) { throw this.stopOr(job, error, p.file); }
    await lib.fetchSettled(job.token);
    const d = lib.fetchedView(job.token);
    if (d?.state !== 'done') {
      if (job.stopReason || d?.state === 'cancelled' || d?.state === 'stopped') { job.stopReason ??= d?.state === 'cancelled' ? 'cancel' : 'pause'; throw new Stop(''); }
      throw new Stop(`${p.file}: ${d?.detail ?? 'it did not finish.'}`);
    }
    step.detail = `In ${file}; its SHA-256 matches.`;
    return file;
  }

  // ------------------------------------------------------------------------------------------------ Kokoro-82M (CPU, Apache-2.0; espeak-ng-data excluded)

  /** Downloads and unpacks Kokoro-82M (`kokoro-multi-lang-v1_0.tar.bz2`, SHA-256 verified), removes `espeak-ng-data`
   * before renaming into place so zero GPL-3.0 files stay on disk, and writes `lexicon-tech-en.txt` beside the English lexicons. */
  private async kokoroPackage(job: Job, folder: string, lib: ModelLibrary): Promise<string> {
    const k = this.kokoro, step = this.stepOf(job, 'package');
    const root = path.join(folder, 'kokoro'), target = path.join(root, k.folder);
    if (KOKORO_FILES.every((f) => plainFile(path.join(target, f)))) {
      const techFile = path.join(target, KOKORO_TECH_LEXICON_FILE);
      if (!plainFile(techFile)) this.writePlainText(techFile, KOKORO_TECH_LEXICON_TEXT);
      step.detail = `Already in ${target}.`;
      return target;
    }
    this.plainFolders(folder, root);
    const downloads = path.join(root, DOWNLOADS);
    fs.mkdirSync(downloads, { recursive: true });
    this.clearStaleUnpacks(root);
    const now = await this.published(job, step, k, [{ name: k.file, bytes: k.bytes, sha256: k.sha256 }]);
    await this.fetchVerified(job, step, downloads, now.files, lib, { engine: 'Kokoro-82M', source: `the ${k.tag} release of ${k.repo} on GitHub`, hosts: this.opts.githubHosts ?? GITHUB_FILE_HOSTS, ...(now.unasked ? { unasked: now.unasked } : {}) });
    const done = await this.installArchives(job, step, root, [path.join(downloads, k.file)], target, {
      what: 'Kokoro-82M', kind: 'bzip2',
      top: (dir, files) => {
        const tops = [...new Set(files.filter((f) => path.basename(f).toLowerCase() === 'model.onnx' && f.split(/[\\/]/).length <= 2).map((f) => path.dirname(path.join(dir, f))))];
        if (tops.length !== 1) throw new Stop(tops.length ? `The archive holds Kokoro-82M in ${tops.length} places, so it is not clear which to use.` : 'The archive does not hold Kokoro-82M\'s model.onnx.');
        if (!KOKORO_FILES.every((f) => plainFile(path.join(tops[0]!, f)))) throw new Stop(`The archive does not hold all required Kokoro-82M files (${KOKORO_FILES.join(', ')}).`);
        return tops[0]!;
      },
      beforeRename: (top) => {
        // Zero GPL-3.0 on disk: delete espeak-ng-data completely before placing Kokoro into target.
        const espeakDir = path.join(top, 'espeak-ng-data');
        if (lstat(espeakDir)) fs.rmSync(espeakDir, { recursive: true, force: true, maxRetries: 3 });
        if (lstat(espeakDir)) throw new Stop('Could not remove espeak-ng-data from the unpacked Kokoro archive, so nothing was placed.');
        this.writePlainText(path.join(top, KOKORO_TECH_LEXICON_FILE), KOKORO_TECH_LEXICON_TEXT);
      },
    });
    step.detail = `In ${target}: ${done.files.toLocaleString('en-US')} files checked against SHA-256 (espeak-ng-data excluded).`;
    return target;
  }

  // ------------------------------------------------------------------------------------------------ starter voice (V7)

  /** Writes a plain UTF-8 text file safely: refuses symlinks/non-files and replaces via a temp file in the same folder (A6). */
  private writePlainText(target: string, text: string): void {
    const st = lstat(target);
    if (st?.isSymbolicLink()) throw new Stop(`${target} is a link; Lattice Aspect does not write through it.`);
    if (st && !st.isFile()) throw new Stop(`${target} is not a plain file; Lattice Aspect does not overwrite it.`);
    const tmp = path.join(path.dirname(target), `.${path.basename(target)}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`);
    try {
      fs.writeFileSync(tmp, text, { encoding: 'utf8', flag: 'wx' });
      fs.renameSync(tmp, target);
    } catch (error) {
      try { fs.unlinkSync(tmp); } catch { /* gone */ }
      throw new Stop(`Could not write ${path.basename(target)}: ${(error as Error).message}`);
    }
  }

  /** Downloads a pinned open-licensed starter voice reference (.wav) into `<folder>\voices\` verified against its SHA-256
   * and writes its verbatim transcript `.txt` beside it so both speech.cpp and audio.cpp hold one voice for the whole call. */
  private async starterVoice(job: Job, folder: string, lib: ModelLibrary, voiceId?: string): Promise<string> {
    const spec = this.starterVoices.find((v) => v.id === voiceId) ?? this.starterVoices[0]!;
    const step = this.stepOf(job, 'voice');
    const dir = path.join(folder, 'voices');
    const wav = path.join(dir, spec.localFile);
    const txt = transcriptOf(wav);
    this.plainFolders(folder, dir);
    if (plainFile(wav) && fs.statSync(wav).size === spec.bytes && await sha256Of(wav, job.controller.signal) === spec.sha256) {
      if (!plainFile(txt)) this.writePlainText(txt, `${spec.transcript}\n`);
      step.detail = `Already in ${wav}; its SHA-256 matches.`;
      return wav;
    }
    fs.mkdirSync(dir, { recursive: true });
    const url = `${(this.opts.hubBase ?? HUB_BASE).replace(/\/+$/, '')}/${spec.repo}/resolve/${spec.revision}/${spec.remotePath}`;
    await this.fetchVerified(job, step, dir, [{ name: spec.localFile, bytes: spec.bytes, sha256: spec.sha256, url }], lib, {
      engine: `Starter voice (${spec.name})`,
      source: `Hugging Face, ${spec.repo} (${spec.licence})`,
      hosts: this.opts.hubHosts ?? HUB_FILE_HOSTS,
      hostsWords: 'Hugging Face\'s own hosts',
    });
    this.writePlainText(txt, `${spec.transcript}\n`);
    step.detail = `In ${wav} with its transcript; its SHA-256 matches.`;
    return wav;
  }

  // ------------------------------------------------------------------------------------------------ the rest

  private clearStaleUnpacks(root: string): void {
    let names: string[];
    try { names = fs.readdirSync(root); } catch { return; }
    for (const n of names.filter((x) => x.startsWith(UNPACK_PREFIX))) {
      const p = path.join(root, n), st = lstat(p);
      if (!st || st.isSymbolicLink() || !st.isDirectory()) continue;
      try { fs.rmSync(p, { recursive: true, force: true, maxRetries: 3 }); } catch { /* still held: the next press tries again */ }
    }
  }

  private freshUnpackDir(root: string): string {
    for (let i = 0; i < 5; i++) {
      const dir = path.join(root, `${UNPACK_PREFIX}${randomBytes(6).toString('hex')}`);
      try { fs.mkdirSync(dir); return dir; } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error; }
    }
    throw new Stop('A fresh folder to unpack into could not be made.');
  }

  private removeUnpack(job: Job, folder: string): void {
    const dir = job.unpackDir;
    const roots = [path.resolve(folder, 'audio.cpp'), path.resolve(folder, 'speech.cpp'), path.resolve(folder, 'kokoro'), path.resolve(folder, 'hearing')].map((r) => r.toLowerCase());
    if (job.keepUnpack || !dir || !path.basename(dir).startsWith(UNPACK_PREFIX) || !roots.includes(path.resolve(path.dirname(dir)).toLowerCase())) return;
    try { const st = lstat(dir); if (st && !st.isSymbolicLink()) fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3 }); job.unpackDir = undefined; } catch { /* left: the next press clears it */ }
  }

  private tarPath(): string {
    if (this.opts.tar) return this.opts.tar;
    const env = this.opts.env ?? process.env, tar = path.win32.join(env.SystemRoot ?? env.windir ?? 'C:\\Windows', 'System32', 'tar.exe');
    if (!lstat(tar)?.isFile()) throw new Stop(`Windows' own tar.exe was not found at ${tar}, so nothing can be unpacked.`);
    return tar;
  }

  private stop(job: Job, why: NonNullable<Job['stopReason']>): void {
    if (job.stopReason) return;
    job.stopReason = why;
    job.controller.abort(new Error(why));
    this.opts.library()?.stopReserved(job.token, why);
  }

  private fail(job: Job, message: string): void {
    if (!setupRunActive(job.view)) return;
    try { this.opts.onAbort?.(job.view.id); } catch { /* best effort */ }
    const at = job.view.steps.find((s) => s.state === 'running');
    for (const s of job.view.steps) if (s.state === 'running') s.state = job.stopReason ? 'stopped' : 'failed';
    if (at && !job.stopReason && message) at.detail = message;
    const what = at ? `"${at.name}"` : 'the download';
    const kept = job.keptEngineName ? ` Calls still use ${job.keptEngineName}.` : '';
    const words = job.stopReason === 'cancel' ? `Cancelled at ${what}. What was downloaded is kept: ${SETUP_RESUME_HINT}${kept}`
      : job.stopReason === 'pause' ? `Stopped because Lattice Aspect is paused, at ${what}. What was downloaded is kept; it does not start again by itself.${kept}`
      : job.stopReason === 'shutdown' ? `Stopped because Lattice Aspect was closing, at ${what}. What was downloaded is kept.${kept}`
      : `Failed at ${what}: ${message} Nothing was put in place half way.${kept}`;
    Object.assign(job.view, { state: job.stopReason === 'cancel' ? 'cancelled' : job.stopReason ? 'stopped' : 'failed', endedAt: this.iso(), detail: words });
  }

  /** Cancel the press that runs, at whatever step; what was downloaded is kept for the next press. */
  async cancel(): Promise<VoiceSetupRunView> {
    const j = this.job;
    if (!j || !setupRunActive(j.view)) throw coded('Set up voice is not downloading.', 'CONFLICT');
    this.stop(j, 'cancel');
    await within(j.finished, 15_000);
    return this.view()!;
  }

  /** Resolves once the press has ended (tests). */
  settled(): Promise<void> { return this.job?.finished ?? Promise.resolve(); }

  async shutdown(): Promise<void> {
    this.closing = true;
    const j = this.job;
    if (!j || !setupRunActive(j.view)) return;
    this.stop(j, 'shutdown');
    await within(j.finished, 8_000);
  }
}

async function sha256Of(file: string, signal: AbortSignal): Promise<string> {
  const hash = createHash('sha256'), stream = fs.createReadStream(file, { highWaterMark: 1 << 20 });
  try { for await (const chunk of stream as AsyncIterable<Buffer>) { if (signal.aborted) throw new Stop(''); hash.update(chunk); } } finally { stream.destroy(); }
  return hash.digest('hex');
}

async function within(p: Promise<unknown>, ms: number): Promise<void> {
  let timer: NodeJS.Timeout | undefined;
  await Promise.race([p, new Promise<void>((r) => { timer = setTimeout(r, ms); })]);
  clearTimeout(timer);
}
