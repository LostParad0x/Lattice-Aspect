import fs from 'node:fs';
import path from 'node:path';
import { createHash, randomBytes } from 'node:crypto';
import { coded } from '../lib/http.js';
import { defaultDrive, type DriveSpace, type ModelLibrary } from '../local/models.js';
import { listReleases, releaseFileAddress, RELEASES_DOWNLOAD, type ReleaseList, type ReleaseOptions } from '../local/releases.js';
import { GITHUB_FILE_HOSTS, defaultUnpackRun, renameFolder } from '../local/engines.js';
import { listArchive, unpackWatched, walkPlain, type UnpackJob, type UnpackRun } from '../local/unpack.js';
// the card's own size words (shared/local-oneclick.ts), so a step line and the card read the same ("1.6 GiB" in both)
import { sizeText } from '../../shared/local-oneclick.js';
import { SHIPPED_CATALOG } from '../local/catalog-shipped.js';
import { findInstalls, mediaFolderProblem, placeProblem, samePath, type FolderRules } from './comfyui.js';
import type { PauseGate } from '../../shared/pause.js';
import type { PauseSource } from '../pause/control.js';
import type { HardwareProfile } from '../../shared/local-hardware.js';
import type { InstallsAdded } from '../../shared/local-media.js';
import { INSTALL_STEPS, STEP_WORDS, tagProblem, verboseListing, type InstallStep } from '../../shared/local-engines.js';
import {
  COMFY_ARCHIVE, chooseComfyCard, comfyInstallActive, comfyListing,
  type ComfyInstallPlan, type ComfyInstallReport, type ComfyInstallView,
} from '../../shared/local-media-find.js';

/**
 * Download and install ComfyUI (2026-11-23; docs/LOCAL-MEDIA.md, "Find it, or install it"): the portable build for the card
 * this PC has, from ComfyUI's own GitHub releases, into <home>\Lattice Aspect\ComfyUI, recorded as an install like one the
 * owner added. Only the owner's press starts it (its routes hold the page key, this start's approval token and the Origin);
 * nothing while paused; nothing by itself.
 *
 * Check (asked by the card when it is first shown, kept 15 minutes): the card (shared/local-media-find.ts chooseComfyCard:
 * AMD or NVIDIA, never the processor's own graphics; with both, the one with more memory; with neither, nothing is
 * offered), the shipped catalog's engine for it (comfyui-portable-amd or comfyui-portable-nvidia, server/local/catalog-
 * shipped.ts), ComfyUI's ten newest releases read once (releases.ts listReleases: no sign-in, no redirect, 15 s, 8 MiB),
 * the newest that is not a prerelease and holds that file with its size, where it goes and the room.
 *
 * The install, step by step, each in the view the card follows:
 *  1. The releases are read again and the file chosen again; the tag the card showed is compared, never used to build an
 *     address. The folder is made (held to the same place rules as a folder the owner adds), unpack folders an earlier try
 *     left are deleted, and the room is checked: what is still to download, four times the file's size to unpack (an
 *     estimate until it is listed) and 1 GiB spare.
 *  2. The file comes through the model manager's own download (ModelLibrary.fetchReserved, node:https, GitHub's hosts only,
 *     every redirect included) into <folder>\.downloads\, holding the one transfer at a time. Verified against the release's
 *     SHA-256 when GitHub gives one (the card says whether it was). Unlike an engine's file it is resumed: a cancel, the
 *     pause, a cut connection or a failure keeps the part, and Try again goes on from there; a file kept whole from an
 *     earlier try is used again when its size (and SHA-256, when there is one) match.
 *  3. It must begin as a .7z does. Windows' own tar.exe (bsdtar, which reads 7-Zip archives: measured 2026-11-23) lists it
 *     twice through the engine installer's own path (local/unpack.ts): its names held to ComfyUI's rule (shared/local-media-
 *     find.ts comfyListing: one folder at the top holding python_embeded\python.exe and ComfyUI\main.py), each entry a plain
 *     file or folder with its size, at most 200,000 entries and 40 GiB declared, and the room checked against what it
 *     declares. Then unpacked into a fresh <folder>\.unpack-<random>\ with the drive watched, within 30 minutes.
 *  4. What was unpacked is walked (no link, no second hard link, nothing outside, within the limits) and the folder at its
 *     top must be a portable build by findInstalls' own rule.
 *  5. That folder is renamed to <folder>\<its name> (never over one that exists), recorded through addInstalls exactly as
 *     the Add a folder form records one, and the download is deleted. Nothing is run.
 * A failure installs nothing: the unpack folder is removed once tar has gone, an archive the listing refuses is deleted, and
 * a download that is whole and verified is kept for Try again. A cancel, the pause or a quit stops it at any step the same
 * way. Nothing is ever written outside <home>\Lattice Aspect\ComfyUI.
 */

const DOWNLOADS = '.downloads', UNPACK_PREFIX = '.unpack-', TICK_MS = 250, CHECK_KEEP_MS = 15 * 60_000, DEFAULT_RESERVE = 1024 ** 3, LIST_MS = 5 * 60_000;
/** A listing is read up to this much (the runner's own cap): the AMD build 0.46.0's detailed listing is about 9 MB. */
const LIST_CAP = 16 * 1024 * 1024;
/** A .7z begins with its signature: 7z, BC AF 27 1C. */
const SEVEN_Z = Buffer.from([0x37, 0x7a, 0xbc, 0xaf, 0x27, 0x1c]);
export const RESUME_HINT = 'Click Try again to go on from there.';

export interface ComfyInstallerOptions {
  dataDir: string;
  repoRoot?: string;
  /** The per-user home the one-press model setup uses (config.paths.home). */
  home: string;
  /** The model manager, whose download the file goes through and whose one transfer at a time the install holds. */
  library: () => ModelLibrary | undefined;
  /** The hardware reading (kept a minute; read when there is none). */
  hardware: () => Promise<HardwareProfile | null>;
  /** Record the install as the Add a folder form does (LocalMedia.addInstalls). */
  record: (folder: string) => Promise<InstallsAdded>;
  pause?: PauseGate;
  releases?: Omit<ReleaseOptions, 'signal'>;
  drive?: (dir: string) => Promise<DriveSpace | null>;
  run?: UnpackRun;
  /** Windows' own tar.exe (tests may name it). */
  tar?: string;
  env?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
  now?: () => number;
  /** Tests only: the hosts the file may come from (a loopback stand-in's). */
  downloadHosts?: readonly string[];
  unpackMs?: number;
  reserveBytes?: number;
  diskPollMs?: number;
  rename?: (from: string, to: string) => void;
}

interface Job {
  view: ComfyInstallView;
  token: string;
  controller: AbortController;
  stopReason?: 'cancel' | 'pause' | 'shutdown';
  unpackDir?: string;
  keepUnpack?: boolean;
  finished: Promise<void>;
}

class Stop extends Error {}

/** The folder at the top of ComfyUI's own portable builds. */
export const COMFY_TOP = 'ComfyUI_windows_portable';

const lstat = (p: string): fs.Stats | undefined => { try { return fs.lstatSync(p); } catch { return undefined; } };
/** A plain file with a single link, absent, or anything else. */
const plainFile = (p: string): 'plain' | 'absent' | 'other' => { const s = lstat(p); return !s ? 'absent' : s.isFile() && !s.isSymbolicLink() && s.nlink === 1 ? 'plain' : 'other'; };

/** The release to install: the newest by its date that is not a prerelease and holds the file with its size. The file's
 * address is the one built from the repository, the tag and the name (releases.ts checked the answer gives exactly that);
 * its SHA-256 is the release's, or null when GitHub gives none. */
export function comfyRelease(list: ReleaseList, asset: string, downloadBase = RELEASES_DOWNLOAD): { tag: string; publishedAt: string; asset: { name: string; bytes: number; sha256: string | null; url: string } } | { problem: string } {
  const newest = list.releases.filter(r => !r.prerelease).map((r, i) => ({ r, i, t: Date.parse(r.publishedAt) })).sort((a, b) => b.t - a.t || a.i - b.i).map(x => x.r);
  for (const r of newest) {
    const a = r.assets.find(x => x.name === asset);
    if (!a || a.bytes === null) continue;
    const noDigest = !a.sha256 && a.problem?.includes('no SHA-256 digest');
    if (a.problem && !noDigest) continue;
    return { tag: r.tag, publishedAt: r.publishedAt, asset: { name: a.name, bytes: a.bytes, sha256: a.sha256, url: a.url ?? releaseFileAddress(downloadBase, list.repo, r.tag, a.name) } };
  }
  return { problem: `None of the ${list.releases.length} newest releases of ${list.repo} that are not prereleases holds ${asset} with its size.` };
}

export class ComfyInstaller {
  private plan: ComfyInstallPlan | null = null;
  private planAt = 0;
  private checking?: Promise<ComfyInstallPlan>;
  private job?: Job;
  private closing = false;
  private readonly run: UnpackRun;
  constructor(private readonly opts: ComfyInstallerOptions) { this.run = opts.run ?? defaultUnpackRun; }

  private now() { return this.opts.now?.() ?? Date.now(); }
  private iso() { return new Date(this.now()).toISOString(); }
  private reserve() { return this.opts.reserveBytes ?? DEFAULT_RESERVE; }
  private drive() { return this.opts.drive ?? defaultDrive; }
  /** <home>\Lattice Aspect\ComfyUI */
  folder(): string { return path.join(this.opts.home, 'Lattice Aspect', 'ComfyUI'); }
  private rules(): FolderRules { return { dataDir: this.opts.dataDir, repoRoot: this.opts.repoRoot, env: this.opts.env, platform: this.opts.platform }; }
  private releaseOpts(signal?: AbortSignal): ReleaseOptions { return { ...this.opts.releases, ...(signal ? { signal } : {}), ...(this.opts.now ? { now: this.opts.now } : {}) }; }

  private refuse(what: string): void {
    if (this.closing) throw coded('Lattice Aspect is shutting down; nothing new starts.', 'UNAVAILABLE');
    const held = this.opts.pause?.holding();
    if (held) throw coded(`${held} ${what}`, 'PAUSED');
  }

  /** The free space at the nearest folder of the path that exists. */
  private async room(dir: string, needed: number): Promise<NonNullable<ComfyInstallPlan['room']>> {
    let at = dir;
    while (!lstat(at) && path.dirname(at) !== at) at = path.dirname(at);
    const d = await this.drive()(at).catch(() => null);
    const free = d?.freeBytes ?? null;
    return { neededBytes: needed, freeBytes: free, enough: free === null ? null : needed + this.reserve() <= free, drive: path.parse(dir).root };
  }

  /** What is kept in .downloads from an earlier try: the whole file or a part, in bytes. */
  private kept(name: string): number {
    const file = path.join(this.folder(), DOWNLOADS, name);
    for (const f of [file, `${file}.part`]) if (plainFile(f) === 'plain') return fs.statSync(f).size;
    return 0;
  }

  // ------------------------------------------------------------------------------------------------ check

  /** What a press will do, read now (the card, the release, the folder, the room). Kept 15 minutes; a second caller joins
   * one under way. A reading that fails is the plan's problem. */
  async check(fresh = false): Promise<ComfyInstallPlan> {
    this.refuse('Nothing was asked of GitHub.');
    if (this.checking) return this.checking;
    if (!fresh && this.plan && this.now() - this.planAt < CHECK_KEEP_MS && !this.plan.problem) return this.plan;
    const run = this.readPlan().then((p) => { this.plan = p; this.planAt = this.now(); return p; }).finally(() => { this.checking = undefined; });
    this.checking = run;
    return run;
  }

  private async readPlan(signal?: AbortSignal): Promise<ComfyInstallPlan> {
    const at = this.iso();
    const hw = await this.opts.hardware().catch(() => null);
    if (!hw) return { at, problem: 'This PC\'s graphics cards could not be read, so Lattice Aspect cannot tell which ComfyUI to install. Look again in a moment.' };
    const card = chooseComfyCard(hw.gpus);
    if ('none' in card) return { at, problem: card.none };
    const engine = SHIPPED_CATALOG.engines.find(e => e.id === card.engine), source = releaseSource(card.engine);
    if (!engine || !source) return { at, card, problem: `The catalog names no release for ${card.engine}.` };
    const folder = this.folder(), bad = placeProblem(folder, this.rules());
    if (bad) return { at, card, engineName: engine.name, problem: bad };
    let chosen: ReturnType<typeof comfyRelease>;
    try { chosen = comfyRelease(await listReleases(source.repo, this.releaseOpts(signal)), source.asset, this.opts.releases?.downloadBase); }
    catch (error) { if (!(error as { code?: string }).code) throw error; return { at, card, engineName: engine.name, repo: source.repo, folder, problem: (error as Error).message }; }
    if ('problem' in chosen) return { at, card, engineName: engine.name, repo: source.repo, folder, problem: chosen.problem };
    const keptBytes = this.kept(chosen.asset.name), whole = keptBytes === chosen.asset.bytes;
    const needed = (whole ? 0 : chosen.asset.bytes - keptBytes) + chosen.asset.bytes * COMFY_ARCHIVE.estimateFactor;
    return {
      at, card, engineName: engine.name, repo: source.repo, ...(engine.licence ? { licence: engine.licence } : {}), ...(engine.homepage ? { homepage: engine.homepage } : {}), tag: chosen.tag, publishedAt: chosen.publishedAt, asset: { name: chosen.asset.name, bytes: chosen.asset.bytes, sha256: chosen.asset.sha256 },
      folder, target: path.join(folder, COMFY_TOP), ...(keptBytes ? { keptBytes } : {}), room: await this.room(folder, needed),
    };
  }

  // ------------------------------------------------------------------------------------------------ the install

  /** The portable build that is in this folder already and not recorded (a fresh data folder, an install removed from the list):
   * recorded again, since an install puts nothing over it. False when there is none. */
  async takeBack(): Promise<boolean> {
    const target = path.join(this.folder(), COMFY_TOP);
    if (!lstat(target)?.isDirectory() || findInstalls(target).found[0]?.kind !== 'portable') return false;
    return !!(await this.opts.record(target)).added.length;
  }

  report(unavailable?: string): ComfyInstallReport {
    return { plan: this.plan, install: this.view(), checking: !!this.checking, ...(unavailable ? { unavailable } : {}) };
  }

  view(): ComfyInstallView | null {
    const j = this.job;
    if (!j) return null;
    const live = j.view.step === 'download' && comfyInstallActive(j.view) ? this.opts.library()?.fetchedView(j.token) ?? null : j.view.download;
    return { ...j.view, steps: j.view.steps.map(s => ({ ...s })), download: live };
  }

  /** The sentence the model manager says while the install holds the transfer. */
  busyWords(): string | undefined { return comfyInstallActive(this.job?.view) ? 'ComfyUI is being installed (Image and video). One transfer at a time: cancel it there, or wait for it to finish.' : undefined; }

  /** Start the install the last check offered. `tag` is the release the card showed: compared, never used for an address. */
  start(raw: unknown): ComfyInstallView {
    this.refuse('The install was not started.');
    if (comfyInstallActive(this.job?.view)) throw coded('ComfyUI is already being installed. One at a time: cancel it, or wait for it to finish.', 'CONFLICT');
    const tag = (raw as { tag?: unknown } | undefined)?.tag;
    if (tagProblem(tag)) throw coded('Look at what will be installed first: Download and install ComfyUI takes the release the card shows.', 'BAD_REQUEST');
    const plan = this.plan;
    if (!plan?.card || !plan.asset || !plan.tag) throw coded(plan?.problem ?? 'Look at what will be installed first: the card has not been read.', 'BAD_REQUEST');
    const lib = this.opts.library();
    if (!lib) throw coded('The download needs Local models\' downloader, and the Local models module is off in this service.', 'UNAVAILABLE');
    if (this.opts.platform && this.opts.platform !== 'win32') throw coded('ComfyUI\'s portable build is installed on Windows only.', 'UNSUPPORTED');
    const token = lib.reserveTransfer(this.busyWords() ?? 'ComfyUI is being installed (Image and video). One transfer at a time.');
    const view: ComfyInstallView = {
      id: randomBytes(4).toString('hex'), state: 'running', step: 'release', steps: INSTALL_STEPS.map(step => ({ step, state: step === 'release' ? 'running' : 'waiting' })),
      card: plan.card.name, asset: { name: plan.asset.name, bytes: plan.asset.bytes }, download: null, verified: null, startedAt: this.iso(),
    };
    let finish!: () => void;
    const job: Job = { view, token, controller: new AbortController(), finished: new Promise<void>(r => { finish = r; }) };
    this.job = job;
    view.steps[0]!.state = 'running';
    const tick = setInterval(() => { if (comfyInstallActive(job.view) && !job.stopReason && this.opts.pause?.holding()) this.stop(job, 'pause'); }, TICK_MS);
    void this.runInstall(job, plan, tag as string, lib)
      .catch((error) => this.fail(job, (error as Error).message))
      .finally(() => { clearInterval(tick); this.removeUnpack(job); lib.releaseTransfer(token); finish(); });
    return this.view()!;
  }

  private setStep(job: Job, step: InstallStep, detail?: string): void {
    for (const s of job.view.steps) {
      if (s.step === job.view.step && s.state === 'running') s.state = 'done';
      if (s.step === step) { s.state = 'running'; if (detail) s.detail = detail; }
    }
    job.view.step = step;
  }
  private detail(job: Job, words: string): void { const s = job.view.steps.find(x => x.step === job.view.step); if (s) s.detail = words; }
  private stopped(job: Job): void { if (job.stopReason) throw new Stop(''); }
  private unpackJob(job: Job): UnpackJob { return { signal: job.controller.signal, stopped: () => this.stopped(job) }; }

  private async runInstall(job: Job, plan: ComfyInstallPlan, checkedTag: string, lib: ModelLibrary): Promise<void> {
    const { signal } = job.controller;
    // 1. the release read again and the file chosen again; the tag the card showed is only compared
    const source = releaseSource(plan.card!.engine);
    if (!source) throw new Stop(`The catalog names no release for ${plan.card!.engine}.`);
    const chosen = comfyRelease(await listReleases(source.repo, this.releaseOpts(signal)), source.asset, this.opts.releases?.downloadBase);
    this.stopped(job);
    if ('problem' in chosen) throw new Stop(chosen.problem);
    if (chosen.tag !== checkedTag) throw new Stop(`A newer ComfyUI was published since the card was read: ${chosen.tag}. Look at it again.`);
    const bad = tagProblem(chosen.tag);
    if (bad) throw new Stop(bad);
    job.view.tag = chosen.tag;
    const folder = this.folder(), place = placeProblem(folder, this.rules());
    if (place) throw new Stop(place);
    for (const p of [path.dirname(folder), folder]) { const st = lstat(p); if (st?.isSymbolicLink()) throw new Stop(`${p} is a link; Lattice Aspect does not write through it.`); if (st && !st.isDirectory()) throw new Stop(`${p} is a file; Lattice Aspect needs that name for a folder.`); }
    fs.mkdirSync(folder, { recursive: true });
    const exists = mediaFolderProblem(folder, this.rules());
    if (exists) throw new Stop(exists);
    this.clearStaleUnpacks(folder);
    const keptBytes = this.kept(chosen.asset.name), whole = keptBytes === chosen.asset.bytes;
    const needed = (whole ? 0 : chosen.asset.bytes - keptBytes) + chosen.asset.bytes * COMFY_ARCHIVE.estimateFactor;
    const room = await this.room(folder, needed);
    if (room.freeBytes === null) throw new Stop(`The free space on ${room.drive} could not be read, so the check cannot be made. Nothing was downloaded.`);
    if (!room.enough) throw new Stop(`Not enough room: it needs about ${sizeText(needed)} (the download and an estimated ${sizeText(chosen.asset.bytes * COMFY_ARCHIVE.estimateFactor)} to unpack), and ${room.drive} has ${sizeText(room.freeBytes)} free (${sizeText(this.reserve())} is kept spare). Nothing was downloaded.`);
    this.detail(job, `${chosen.tag}, published ${chosen.publishedAt.slice(0, 10)}: ${chosen.asset.name}, ${sizeText(chosen.asset.bytes)}${chosen.asset.sha256 ? ', with its SHA-256' : ', with no SHA-256 from GitHub'}.`);

    // 2. the download: the model manager's own, GitHub's hosts only, verified when the release gives a SHA-256, resumed
    this.setStep(job, 'download');
    const downloads = path.join(folder, DOWNLOADS);
    if (lstat(downloads)?.isSymbolicLink()) throw new Stop(`${downloads} is a link; Lattice Aspect does not write through it.`);
    fs.mkdirSync(downloads, { recursive: true });
    const archive = path.join(downloads, chosen.asset.name);
    if (await this.keptWhole(archive, chosen.asset, signal)) {
      job.view.verified = chosen.asset.sha256 ? true : null;
      this.detail(job, `Downloaded before; ${chosen.asset.sha256 ? 'its SHA-256 matches the release\'s' : 'its size matches the release\'s (GitHub gives no SHA-256 for it)'}.`);
    } else {
      this.stopped(job);
      this.clearForeignPart(archive, chosen.asset.url);
      try {
        await lib.fetchReserved(job.token, { url: chosen.asset.url, dir: downloads, fileName: chosen.asset.name, sha256: chosen.asset.sha256, sourceDetail: `the release ${chosen.tag} on GitHub`, engine: 'ComfyUI', hosts: this.opts.downloadHosts ?? GITHUB_FILE_HOSTS, resume: { hint: RESUME_HINT, unverifiedOk: true } });
      } catch (error) { if (job.stopReason) throw new Stop(''); throw new Stop(`${chosen.asset.name}: ${(error as Error).message}`); }
      await lib.fetchSettled(job.token);
      const d = lib.fetchedView(job.token);
      job.view.download = d;
      if (d?.checksum.verified === false) job.view.verified = false;
      if (d?.state !== 'done') {
        if (job.stopReason || d?.state === 'cancelled' || d?.state === 'stopped') { job.stopReason ??= d?.state === 'cancelled' ? 'cancel' : 'pause'; throw new Stop(''); }
        throw new Stop(d?.detail ?? `${chosen.asset.name} did not finish.`);
      }
      job.view.verified = d.checksum.verified === true ? true : null;
      this.detail(job, d.checksum.verified ? 'Downloaded and verified: its SHA-256 matches the release\'s.' : 'Downloaded. Not verified: GitHub gives no SHA-256 for this file, so only its size was checked.');
    }
    job.view.download = null;

    // 3. listed twice by Windows' own tar through the installer's own path, held to ComfyUI's rules, then unpacked watched
    this.setStep(job, 'unpack');
    const tar = this.tarPath(), name = path.basename(archive), unpack = this.unpackJob(job);
    const drop = () => { try { fs.unlinkSync(archive); } catch { /* not there */ } };
    if (!isSevenZip(archive)) { drop(); throw new Stop(`${name} is not a .7z archive (it does not start as one). It was deleted.`); }
    this.detail(job, `Listing ${name} with Windows' own tar.`);
    const names = await listArchive(this.run, tar, ['-t', '-f', archive], name, LIST_MS, unpack, drop, LIST_CAP);
    const listing = comfyListing(names, name);
    if ('problem' in listing) { drop(); throw new Stop(`${listing.problem} It was deleted.`); }
    const detailed = verboseListing(names, await listArchive(this.run, tar, ['-t', '-v', '-f', archive], name, LIST_MS, unpack, drop, LIST_CAP), name);
    if ('problem' in detailed) { drop(); throw new Stop(`${detailed.problem.replace('an engine install', 'a ComfyUI install')} It was deleted.`); }
    if (detailed.bytes > COMFY_ARCHIVE.maxUnpackedBytes) { drop(); throw new Stop(`${name} declares ${sizeText(detailed.bytes)} unpacked, more than the ${sizeText(COMFY_ARCHIVE.maxUnpackedBytes)} Lattice Aspect unpacks for ComfyUI. It was deleted; nothing was unpacked.`); }
    const free = (await this.drive()(folder).catch(() => null))?.freeBytes ?? null;
    if (free === null) throw new Stop(`The free space on ${room.drive} could not be read, so nothing was unpacked.`);
    if (detailed.bytes + this.reserve() > free) throw new Stop(`Not enough room to unpack: ${name} declares ${sizeText(detailed.bytes)}, and ${room.drive} has ${sizeText(free)} free (${sizeText(this.reserve())} is kept spare). Nothing was unpacked.`);
    const target = path.join(folder, listing.top);
    if (lstat(target)) throw new Stop(`${target} is already there; nothing is put over it. Look again to use it, or move it away to install a fresh copy.`);
    job.unpackDir = this.freshUnpackDir(folder);
    this.detail(job, `Unpacking ${names.length.toLocaleString('en-US')} entries, ${sizeText(detailed.bytes)}, with Windows' own tar. This takes a few minutes.`);
    await unpackWatched({ run: this.run, tar, archive, dir: job.unpackDir, folder, ms: this.opts.unpackMs ?? COMFY_ARCHIVE.unpackMs, job: unpack, drive: this.drive(), reserve: this.reserve(), maxBytes: COMFY_ARCHIVE.maxUnpackedBytes, ...(this.opts.diskPollMs ? { pollMs: this.opts.diskPollMs } : {}), onUnconfirmed: () => { job.keepUnpack = true; } });

    // 4. what was unpacked: plain files and folders inside it, within the limits, and a portable build at its top
    this.setStep(job, 'check');
    const walked = await walkPlain(job.unpackDir, { maxEntries: COMFY_ARCHIVE.maxEntries, maxBytes: COMFY_ARCHIVE.maxUnpackedBytes, job: unpack, what: 'a ComfyUI install' });
    this.stopped(job);
    const unpacked = path.join(job.unpackDir, listing.top), found = findInstalls(unpacked).found;
    if (!found.length || found[0]!.kind !== 'portable' || !samePath(found[0]!.root, unpacked)) throw new Stop(`What was unpacked is not a portable build of ComfyUI (no python_embeded\\python.exe beside ComfyUI\\main.py in ${listing.top}).`);
    this.detail(job, `${walked.files.length.toLocaleString('en-US')} files, ${sizeText(walked.bytes)}: a portable build.`);

    // 5. in place, then recorded as the Add a folder form records an install; the download goes
    this.setStep(job, 'place');
    this.stopped(job);
    if (lstat(target)) throw new Stop(`${target} is already there; nothing is put over it.`);
    await renameFolder(unpacked, target, () => !!job.stopReason, this.opts.rename ?? ((a, b) => fs.renameSync(a, b)));
    const added = await this.opts.record(target).catch((error: Error) => { throw new Stop(`It is unpacked in ${target}, and recording it failed: ${error.message} Add that folder under Setup.`); });
    drop();
    try { if (!fs.readdirSync(downloads).length) fs.rmdirSync(downloads); } catch { /* left: not empty */ }
    const rec = added.added[0]?.install;
    for (const s of job.view.steps) if (s.state === 'running') s.state = 'done';
    Object.assign(job.view, {
      state: 'done', dir: target, ...(rec ? { install: rec.id } : {}), endedAt: this.iso(),
      detail: `ComfyUI${rec?.version ? ` ${rec.version}` : ''} is installed in ${target}: ${walked.files.length.toLocaleString('en-US')} files, ${sizeText(walked.bytes)}. ${job.view.verified ? 'The download was verified against the release\'s SHA-256.' : 'The download was not verified: GitHub gives no SHA-256 for it.'} Nothing was run.`,
    });
    if (this.plan) this.plan = { ...this.plan, keptBytes: 0 };
  }

  /** A file kept whole from an earlier try: used when it is a plain single-link file whose size (and SHA-256, when the
   * release gives one) match; a plain one that does not is deleted; anything else stops the install. */
  private async keptWhole(file: string, a: { bytes: number; sha256: string | null }, signal: AbortSignal): Promise<boolean> {
    const kind = plainFile(file);
    if (kind === 'absent') return false;
    if (kind === 'other') throw new Stop(`${file} is not a plain file with a single link; it is left alone, so the install cannot go on. Delete it yourself.`);
    if (fs.statSync(file).size === a.bytes && (!a.sha256 || await sha256Of(file, signal) === a.sha256)) return true;
    if (signal.aborted) throw new Stop('');
    fs.unlinkSync(file);
    return false;
  }

  /** A part of another release (its note names another address), or a part without a note: deleted, plain files only,
   * so the download starts afresh; a part of this file's address is resumed. */
  private clearForeignPart(file: string, url: string): void {
    const part = `${file}.part`, note = `${part}.json`;
    if (plainFile(part) === 'absent') { if (plainFile(note) === 'plain') fs.unlinkSync(note); return; }
    let same = false;
    try { same = (JSON.parse(fs.readFileSync(note, 'utf8')) as { url?: unknown }).url === url; } catch { /* no note: not resumable */ }
    if (same) return;
    for (const f of [part, note]) { const k = plainFile(f); if (k === 'other') throw new Stop(`${f} is not a plain file Lattice Aspect can delete; it is left alone. Delete it yourself.`); if (k === 'plain') fs.unlinkSync(f); }
  }

  private clearStaleUnpacks(folder: string): void {
    let names: string[];
    try { names = fs.readdirSync(folder); } catch { return; }
    for (const n of names.filter(x => x.startsWith(UNPACK_PREFIX))) {
      const p = path.join(folder, n), st = lstat(p);
      if (!st || st.isSymbolicLink() || !st.isDirectory()) continue;
      try { fs.rmSync(p, { recursive: true, force: true, maxRetries: 3 }); } catch { /* still held: the next install tries again */ }
    }
  }

  private freshUnpackDir(folder: string): string {
    for (let i = 0; i < 5; i++) {
      const dir = path.join(folder, `${UNPACK_PREFIX}${randomBytes(6).toString('hex')}`);
      try { fs.mkdirSync(dir); return dir; } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error; }
    }
    throw new Stop('A fresh folder to unpack into could not be made.');
  }

  private removeUnpack(job: Job): void {
    const dir = job.unpackDir;
    if (job.keepUnpack || !dir || !path.basename(dir).startsWith(UNPACK_PREFIX) || !samePath(path.dirname(dir), this.folder())) return;
    try { const st = lstat(dir); if (st && !st.isSymbolicLink()) fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3 }); job.unpackDir = undefined; }
    catch (error) { job.view.detail = `${job.view.detail ?? ''} The unpack folder ${dir} could not be removed (${(error as NodeJS.ErrnoException).code ?? 'error'}); delete it yourself.`.trim(); }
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
    if (!comfyInstallActive(job.view)) return;
    const step = job.view.step, at = STEP_WORDS[step].toLowerCase();
    for (const s of job.view.steps) if (s.state === 'running') s.state = job.stopReason ? 'stopped' : 'failed';
    const kept = job.view.asset ? this.kept(job.view.asset.name) : 0;
    const keptWords = kept ? ` The ${sizeText(kept)} downloaded is kept: Try again goes on from there.` : '';
    const words = job.stopReason === 'cancel' ? `Cancelled at "${at}". Nothing is installed.${keptWords}`
      : job.stopReason === 'pause' ? `Stopped because Lattice Aspect is paused, at "${at}". Nothing is installed.${keptWords} It does not start again by itself.`
      : job.stopReason === 'shutdown' ? `Stopped because Lattice Aspect was closing, at "${at}". Nothing is installed.${keptWords}`
      : `Failed at "${at}": ${message} Nothing is installed.${keptWords}`;
    const s = job.view.steps.find(x => x.step === step);
    if (s && !job.stopReason) s.detail = message;
    Object.assign(job.view, { state: job.stopReason === 'cancel' ? 'cancelled' : job.stopReason ? 'stopped' : 'failed', endedAt: this.iso(), detail: words, download: job.view.download ?? this.opts.library()?.fetchedView(job.token) ?? null });
    if (this.plan) this.plan = { ...this.plan, ...(kept ? { keptBytes: kept } : {}) };
  }

  /** Cancel the install that runs, at whatever step it is; the download is kept for Try again. */
  async cancel(): Promise<ComfyInstallView> {
    const j = this.job;
    if (!j || !comfyInstallActive(j.view)) throw coded('ComfyUI is not being installed.', 'CONFLICT');
    this.stop(j, 'cancel');
    await within(j.finished, 15_000);
    return this.view()!;
  }

  /** Resolves once the install has ended (tests). */
  settled(): Promise<void> { return this.job?.finished ?? Promise.resolve(); }

  pauseSource(): PauseSource {
    return {
      name: 'comfy-install',
      work: () => {
        const j = this.job;
        if (!j || !comfyInstallActive(j.view)) return [];
        return [{ id: j.view.id, kind: 'job', title: `ComfyUI install${j.view.tag ? ` ${j.view.tag}` : ''} (${STEP_WORDS[j.view.step].toLowerCase()})`, startedBy: 'You (Image and video)', since: j.view.startedAt, phase: 'running', cooperative: true, stopping: !!j.stopReason,
          detail: 'An install Lattice Aspect runs itself: it downloads, unpacks, checks and puts ComfyUI in place. It stops by itself while Lattice Aspect is paused, keeping what was downloaded, and installs nothing half way.', force: { ok: false, why: 'it is work inside Lattice Aspect; it stops with its own cancel' } }];
      },
      cancel: (id) => {
        const j = this.job;
        if (!j || j.view.id !== id || !comfyInstallActive(j.view)) throw new Error('it is not running any more');
        this.stop(j, 'pause');
        return 'install stopped; nothing is installed, and what was downloaded is kept';
      },
      outcome: (id) => (this.job?.view.id === id ? ({ running: undefined, done: 'finished', failed: 'failed', cancelled: 'was cancelled', stopped: 'was stopped, nothing installed' } as const)[this.job.view.state] : undefined),
    };
  }

  async shutdown(): Promise<void> {
    this.closing = true;
    const j = this.job;
    if (!j || !comfyInstallActive(j.view)) return;
    this.stop(j, 'shutdown');
    await within(j.finished, 8_000);
  }
}

/** The shipped catalog's GitHub release for a ComfyUI engine (its repository and file name), or undefined. */
function releaseSource(id: string): { repo: string; asset: string } | undefined {
  const e = SHIPPED_CATALOG.engines.find(x => x.id === id);
  const s = e && 'native' in e ? (e.native?.source as { kind?: string; repo?: unknown; asset?: unknown } | undefined) : undefined;
  return s?.kind === 'github-release' && typeof s.repo === 'string' && typeof s.asset === 'string' ? { repo: s.repo, asset: s.asset } : undefined;
}

/** A .7z begins with its six-byte signature. */
function isSevenZip(file: string): boolean {
  let fd: number | undefined;
  try {
    fd = fs.openSync(file, 'r');
    const head = Buffer.alloc(6);
    return fs.readSync(fd, head, 0, 6, 0) === 6 && head.equals(SEVEN_Z);
  } catch { return false; } finally { if (fd !== undefined) fs.closeSync(fd); }
}

async function sha256Of(file: string, signal: AbortSignal): Promise<string> {
  const hash = createHash('sha256'), stream = fs.createReadStream(file, { highWaterMark: 1 << 20 });
  try { for await (const chunk of stream as AsyncIterable<Buffer>) { if (signal.aborted) throw new Stop(''); hash.update(chunk); } } finally { stream.destroy(); }
  return hash.digest('hex');
}

async function within(p: Promise<unknown>, ms: number): Promise<void> {
  let timer: NodeJS.Timeout | undefined;
  await Promise.race([p, new Promise<void>(r => { timer = setTimeout(r, ms); })]);
  clearTimeout(timer);
}
