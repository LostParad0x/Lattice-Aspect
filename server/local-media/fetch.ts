import fs from 'node:fs';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import { coded } from '../lib/http.js';
import { defaultDrive, recentRate, type DriveSpace, type ModelLibrary } from '../local/models.js';
import type { DownloadView } from '../../shared/local-models.js';
import { HUB_BASE, HUB_FILE_HOSTS, HUB_HOSTS_WORDS, hubFiles } from '../local/hub.js';
import { hubFileAddress } from '../../shared/local-hub.js';
import { mainOf, mediaFolderProblem, plainDir, type FolderRules } from './comfyui.js';
import { loopback, type GenerateServer } from './generate.js';
import type { StudioTarget, MediaStudio } from './studio.js';
import type { PauseGate } from '../../shared/pause.js';
import type { PauseSource } from '../pause/control.js';
import type { ComfyInstall, MediaProfileView } from '../../shared/local-media.js';
import type { HubListing } from '../../shared/local-hub.js';
import { ADDON_HOST, addonKey, bytesText, comfyTooOld, type ModelFolder, type Recipe, type RecipeAddon, type RecipeFile } from '../../shared/local-media-recipes.js';
import { defaultUnpackRun } from '../local/engines.js';
import type { UnpackRun } from '../local/unpack.js';
import { addonHere, addonProblem, clearLeftovers, placeAddon } from './addon.js';
import { COMFY_TOP, type ComfyInstaller } from './comfy-install.js';
import { comfyInstallActive } from '../../shared/local-media-find.js';
import { STEP_WORDS } from '../../shared/local-engines.js';
import type { RecipeView } from '../../shared/local-media-studio.js';
import {
  LEGACY_FOLDER, NO_SOURCE_TEXT, fetchActive,
  type FetchAddonPlan, type FetchBy, type FetchFilePlan, type FetchFileView, type FetchSetupView, type FetchView, type RecipeFetchPlan,
} from '../../shared/local-media-fetch.js';

/**
 * Creative Studio downloads a recipe's missing model files with one press (2026-11-23; docs/LOCAL-MEDIA.md, "Download the
 * missing files"; shared/local-media-fetch.ts says what the page is told). The owner's standing requirement: one press for a
 * newcomer. Only a press starts it (the page's route holds the page key, this start's approval token and the Origin; an
 * agent's media_download and the voice's, asked aloud first, call the same start); nothing while paused; nothing by itself.
 *
 * The plan, for a recipe the Studio says is missing files (or, before ComfyUI has said, whose files are not in the install's
 * own models folders while it names no extra_model_paths.yaml folder):
 * - Which install: the one Create would use (the Studio's target: its profile's install, or the install a new profile is made
 *   for). None usable: the plan is for the ComfyUI the same press sets up first (planSetup, 2026-12-27: a card with no ComfyUI
 *   had nothing to press), with every file and add-on in the folders that build will have.
 * - Where each file goes, established, never guessed: while that install's ComfyUI runs, its own list of its model folders
 *   (GET /internal/folder_paths, ComfyUI's own route, read on 127.0.0.1, 5 s, asked when it answers and again at the press):
 *   the first folder it lists for that kind whose name is the kind's own (models\diffusion_models before models\unet, which
 *   ComfyUI lists first), else the first it lists, each held to the folder rules (comfyui.ts mediaFolderProblem: it exists,
 *   by its full path, not a link, not a whole drive, not in the data folder, the checkout or a system folder). Otherwise the
 *   install's own models\<kind> (or the older name ComfyUI also reads: unet, clip), which ComfyUI always reads; when neither
 *   is there but models\ is, models\<kind> is made at the press. Nothing established: that file is listed with why, and the
 *   person puts it there.
 * - A file with no pinned source in the recipe is listed as "get this one yourself", with the folder it belongs in.
 *
 * The press:
 *  1. Refused while paused, while another transfer runs (the model manager's one at a time: a download, a set, an engine or
 *     ComfyUI install), when the Local models module (whose downloader this is) is off, or when the drive is short of what is
 *     still to download plus 1 GiB spare.
 *  1b. No usable ComfyUI: it is set up first (comfy-install.ts, the same install as Setup's Download and install, joined when that
 *     already runs), or the build already in its folder is recorded again. The room is checked for all of it before it begins. The
 *     owner's own press only: an agent's or the voice's is refused.
 *  2. Hugging Face's own file list at each pinned commit (server/local/hub.ts: one GET, no redirect, no sign-in, public
 *     repositories only; a gated one refuses): every file must be there at its path, its size the recipe's, and the recipe's
 *     SHA-256 the list's. The SHA-256 a file must have is the recipe's, else the list's at that commit; with neither, nothing
 *     is downloaded (never unverified).
 *  2b. An add-on the recipe's nodes come from (addon.ts, 2026-12-26), when ComfyUI does not have it: its zip from the Comfy
 *     Registry through the same download, held to the recipe's SHA-256, then put into custom_nodes with what it imports, the
 *     ComfyUI that runs stopped for it and started again. Before the model files, so a press that cannot add it says so at once.
 *  2c. Files whose publisher asks for a Hugging Face sign-in and its terms accepted (`gated` in the recipe): the owner's own press
 *     uses the account connected in Local models; an agent's or the voice's is refused, as for a gated set.
 *  3. Each file through the model manager's own download, holding its one transfer for the whole press (ModelLibrary
 *     reserveTransfer, fetchReserved: node:https, an address built here from the repository, the commit and the path, never
 *     taken from a request; Hugging Face's own hosts only, every redirect included; <name>.part beside a note in the model
 *     folder; resumed after a cancel, the pause, a cut connection or a restart; the SHA-256 computed as it arrives and compared
 *     with the server's own x-linked-etag before the first byte is kept; never over a file that exists). One after another.
 *  4. Each file verified joins the Studio's kept listing (MediaStudio.filesAdded), and once all are in, a running ComfyUI is
 *     asked again (listingFor), so the recipe turns ready with no reload.
 * The progress lives here (view(): bytes, speed, which file), so a reload of the page finds it; Cancel stops it, keeping the
 * part. Pause everything lists it as one job (`media-download`), and quitting stops it the same way.
 */

const PATHS_MS = 5_000, PATHS_MAX = 1024 * 1024, TICK_MS = 250, ROOM_KEEP_MS = 15_000, DEFAULT_RESERVE = 1024 ** 3, SUB_MAX = 2_000;
/** Re-exported canonical Hugging Face download hosts from server/local/hub.ts (single source of truth). */
export { HUB_FILE_HOSTS };
const HOSTS_WORDS = HUB_HOSTS_WORDS;
const CANCEL_WORDS = 'That file is one of Creative Studio\'s downloads: cancel it on its model card in Image and video.';
export const FETCH_RESUME = 'Click Download the missing files again to go on from there.';
export const NO_COMFY_FETCH = 'No ComfyUI is set up yet, so there is no model folder to download into. Add yours under Setup first.';

type Fetch = (url: string, init: RequestInit) => Promise<Response>;

export interface FetchHost {
  target(): StudioTarget;
  install(id: string): ComfyInstall | undefined;
  profile(id: string): MediaProfileView | undefined;
  server(id: string): GenerateServer | string | undefined;
  runKey(id: string): string | undefined;
  /** What that ComfyUI is making now, by name. */
  making?(id: string): string | undefined;
  /** Work done with that ComfyUI stopped, then started again: why it does not run again, when it does not (LocalMedia.aside). */
  aside?(id: string, work: () => Promise<void>): Promise<string | undefined>;
}

export interface MediaFetchOptions extends FolderRules {
  host: FetchHost;
  studio: () => MediaStudio;
  /** Sets ComfyUI up when there is none to use (absent: a press then says to add one). */
  setup?: Pick<ComfyInstaller, 'folder' | 'report' | 'view' | 'check' | 'start' | 'settled' | 'cancel' | 'takeBack'>;
  /** The model manager, whose download and one transfer at a time this uses (absent while Local models is off). */
  library: () => ModelLibrary | undefined;
  pause?: PauseGate;
  now?: () => number;
  /** Tests only: a loopback stand-in in place of https://huggingface.co (the file list and the files), its fetch, and the
   * hosts a file may come from. */
  hubBase?: string;
  fetch?: Fetch;
  hosts?: readonly string[];
  drive?: (dir: string) => Promise<DriveSpace | null>;
  reserveBytes?: number;
  pathsMs?: number;
  /** The runner of tar and pip, and tar's path (the installer's; tests name stand-ins). */
  run?: UnpackRun;
  tar?: string;
  /** Tests only: a loopback stand-in in place of the Comfy Registry's file host. */
  addonBase?: string;
}

interface Job {
  view: FetchView;
  token: string;
  controller: AbortController;
  /** Absent while ComfyUI is being set up. */
  install?: ComfyInstall;
  addons: RecipeAddon[];
  /** What the end says beside the files (ComfyUI did not start again, or did not load the add-on). */
  notes: string[];
  stopReason?: 'cancel' | 'pause' | 'shutdown';
  profile?: string;
  finished: Promise<void>;
  /** [when, bytes written in this press across its files], taken every TICK_MS while it downloads (speedOf). */
  samples: Array<[number, number]>;
  /** Each file's bytes when the press began (a part kept from before), so only what this press wrote is counted. */
  starts: number[];
}

interface Planned extends FetchFilePlan { url?: string; sub?: string }
/** What a press brings, checked and with its room there. */
interface Ready { install: ComfyInstall; profile?: string; planned: Planned[]; addons: FetchAddonPlan[] }
type Missing = Pick<RecipeView, 'readiness' | 'missing' | 'addons'>;

const lstat = (p: string): fs.Stats | undefined => { try { return fs.lstatSync(p); } catch { return undefined; } };
const plainFileAt = (p: string): boolean => { const s = lstat(p); return !!s && s.isFile() && !s.isSymbolicLink(); };
const sameName = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();

/** The Hugging Face page whose terms these files wait behind (the first; a recipe has one publisher), or undefined. */
const gateOf = (files: readonly Planned[]): { repo: string; url: string } | undefined => { const repo = files.find((f) => f.source?.gated)?.source?.repo; return repo ? { repo, url: `${HUB_BASE}/${repo}` } : undefined; };
const leftOf = (f: Planned) => Math.max(0, (f.bytes ?? 0) - (f.keptBytes ?? 0));
const stillToCome = (files: readonly Planned[], addons: readonly FetchAddonPlan[]) => files.reduce((n, f) => n + leftOf(f), 0) + addons.reduce((n, a) => n + a.bytes, 0);
/** What each drive gets, and one folder on it. */
function drivesOf(files: readonly Planned[], addons: readonly FetchAddonPlan[]): Map<string, { dir: string; needed: number }> {
  const out = new Map<string, { dir: string; needed: number }>();
  for (const [dir, bytes] of [...files.map((f) => [f.dir!, leftOf(f)] as const), ...addons.map((a) => [a.dir, a.bytes] as const)]) {
    const e = out.get(path.parse(dir).root) ?? { dir, needed: 0 };
    e.needed += bytes;
    out.set(path.parse(dir).root, e);
  }
  return out;
}

/**
 * The SHA-256 each file must have: the recipe's, else the one in Hugging Face's own file list at the pinned commit, where
 * the file has to be as the recipe says. Undefined when it was stopped meanwhile. Used for a download to this PC and for
 * one another computer makes itself (away.ts), so both check by one rule.
 */
export async function expectedSums(files: readonly RecipeFile[], hub: { hubBase?: string; fetch?: Fetch } = {}, stopped: () => boolean = () => false): Promise<Array<{ sha256: string; from: string }> | undefined> {
  const lists = new Map<string, HubListing>(), out: Array<{ sha256: string; from: string }> = [];
  for (const r of files) {
    const s = r.source!, key = `${s.repo}@${s.commit}`;
    let list = lists.get(key);
    if (!list) {
      try { list = await hubFiles(s.repo, s.commit, { ...(hub.hubBase ? { hubBase: hub.hubBase } : {}), ...(hub.fetch ? { fetch: hub.fetch } : {}) }); }
      catch (error) { throw new Error(`Hugging Face's file list for ${s.repo} could not be read: ${(error as Error).message}`); }
      lists.set(key, list);
    }
    if (stopped()) return undefined;
    if (list.gated && !s.gated) throw new Error(`${s.repo} is gated on Hugging Face now (it asks for a sign-in), which the recipe does not expect. Nothing was downloaded.`);
    const listed = list.files.find((x) => x.path === s.path);
    if (!listed) throw new Error(`${r.name} is not in ${s.repo} at the commit the recipe names (${s.path}). Nothing was downloaded.`);
    if (r.bytes && listed.bytes !== null && listed.bytes !== r.bytes) throw new Error(`${r.name} is ${listed.bytes.toLocaleString('en-US')} bytes in ${s.repo}'s list, not the ${r.bytes.toLocaleString('en-US')} the recipe says. Nothing was downloaded.`);
    if (r.sha256 && listed.sha256 && listed.sha256 !== r.sha256) throw new Error(`${r.name}'s SHA-256 in ${s.repo}'s list differs from the recipe's. Nothing was downloaded.`);
    const sha = r.sha256 ?? listed.sha256;
    if (!sha) throw new Error(`${r.name} has no SHA-256 in the recipe or in ${s.repo}'s list, so it could not be checked. Lattice Aspect does not download a model file it cannot check. Nothing was downloaded.`);
    out.push({ sha256: sha, from: r.sha256 ? 'the recipe' : `Hugging Face's file list at ${s.commit.slice(0, 7)}` });
  }
  return out;
}

export class MediaFetch {
  private job?: Job;
  private closing = false;
  /** The running ComfyUI's own list of its model folders, for one run of it. */
  private paths?: { key: string; folders: Record<string, string[]> | null; note?: string };
  private asking?: { key: string; promise: Promise<void> };
  private readonly rooms = new Map<string, { at: number; free: number | null; reading?: boolean }>();
  /** The files this downloader verified against their SHA-256 and put in place, in this run of the service (filesHere). */
  private readonly verified = new Set<string>();
  constructor(private readonly opts: MediaFetchOptions) {}

  private now() { return this.opts.now?.() ?? Date.now(); }
  private iso() { return new Date(this.now()).toISOString(); }
  private reserve() { return this.opts.reserveBytes ?? DEFAULT_RESERVE; }
  private hosts(): readonly string[] { return this.opts.hosts ?? HUB_FILE_HOSTS; }
  private base(): string { return this.opts.hubBase ?? HUB_BASE; }

  // ------------------------------------------------------------------------------------------------ where files go

  /** The install Create would use, and the profile whose ComfyUI may say where its folders are (when it runs). */
  private where(): { install?: ComfyInstall; profile?: string; running?: boolean; state?: StudioTarget['kind'] } {
    const t = this.opts.host.target();
    if (t.kind === 'none') return {};
    if (t.kind === 'new') return { install: this.opts.host.install(t.install) };
    const p = this.opts.host.profile(t.profile);
    return { install: p ? this.opts.host.install(p.profile.install) : undefined, profile: t.profile, running: t.kind === 'running', state: t.kind };
  }

  /** A ComfyUI of ours answered (or a press is about to use it): ask it where its model folders are, once for that run. */
  serverUp(profile: string, force = false): Promise<void> {
    const key = this.opts.host.runKey(profile), srv = this.opts.host.server(profile);
    if (!key || typeof srv !== 'object') return Promise.resolve();
    if (!force && this.paths?.key === key) return Promise.resolve();
    if (this.asking?.key === key) return this.asking.promise;
    const promise = loopback(srv.port, '/internal/folder_paths', 'GET', undefined, this.opts.pathsMs ?? PATHS_MS, PATHS_MAX).then((a) => {
      let folders: Record<string, string[]> | null = null, note: string | undefined;
      if (!('error' in a) && a.status === 200 && a.json && typeof a.json === 'object' && !Array.isArray(a.json)) {
        folders = {};
        for (const [k, v] of Object.entries(a.json as Record<string, unknown>).slice(0, 200)) if (Array.isArray(v)) folders[k] = v.filter((x): x is string => typeof x === 'string' && x.length <= 400).slice(0, 40);
      } else note = `ComfyUI did not say where its model folders are (${'error' in a ? a.error : `HTTP ${a.status}`}), so its own models folder is used.`;
      if (this.opts.host.runKey(profile) === key) this.paths = { key, folders, ...(note ? { note } : {}) };
    }).finally(() => { if (this.asking?.promise === promise) this.asking = undefined; });
    this.asking = { key, promise };
    return promise;
  }

  private rules(): FolderRules { return { dataDir: this.opts.dataDir, repoRoot: this.opts.repoRoot, env: this.opts.env, platform: this.opts.platform }; }

  /** Where files of one kind go for this install, and how that was found, or why it could not be established. */
  private dirFor(folder: ModelFolder, install: ComfyInstall, profile: string | undefined): { dir: string; from: 'comfyui' | 'install'; create?: boolean } | { problem: string } {
    const key = profile ? this.opts.host.runKey(profile) : undefined;
    const listed = key && this.paths?.key === key && this.paths.folders ? this.paths.folders[folder] : undefined;
    if (listed?.length) {
      const ok = listed.filter((p) => path.isAbsolute(p) && !mediaFolderProblem(p, this.rules()));
      const pick = ok.find((p) => sameName(path.basename(p), folder)) ?? ok[0];
      if (pick) return { dir: path.resolve(pick), from: 'comfyui' };
    }
    // the install's own folder: ComfyUI always reads it; when ComfyUI listed its folders for this kind, it must be one of them
    const own = this.ownDir(folder, install);
    if ('problem' in own) return listed?.length ? { problem: `ComfyUI names ${listed.length === 1 ? 'one folder' : `${listed.length} folders`} for its ${folder} files (${listed[0]}${listed.length > 1 ? ', …' : ''}), and none is one Lattice Aspect writes into now: ${mediaFolderProblem(listed[0]!, this.rules()) ?? 'not a full path'}` } : own;
    if (listed?.length && !listed.some((p) => path.isAbsolute(p) && path.resolve(p).toLowerCase() === own.dir.toLowerCase())) return { problem: `ComfyUI does not read ${own.dir} for its ${folder} files (it names ${listed[0]}${listed.length > 1 ? ', …' : ''}), and none of the folders it names is one Lattice Aspect writes into now.` };
    return own;
  }

  /** The install's own models\<kind> (or the older name), made at the press when models\ is there and it is not. */
  private ownDir(folder: ModelFolder, install: ComfyInstall): { dir: string; from: 'install'; create?: boolean } | { problem: string } {
    const models = path.join(path.dirname(mainOf(install)), 'models');
    const names = [folder, LEGACY_FOLDER[folder]].filter((x): x is string => !!x);
    for (const n of names) {
      const d = path.join(models, n);
      if (plainDir(d) && !mediaFolderProblem(d, this.rules())) return { dir: d, from: 'install' };
    }
    const there = lstat(path.join(models, folder));
    if (there) return { problem: `${path.join(models, folder)} is ${there.isSymbolicLink() ? 'a link; Lattice Aspect does not write through one' : 'not a folder Lattice Aspect writes into'}.` };
    if (plainDir(models) && !mediaFolderProblem(models, this.rules())) return { dir: path.join(models, folder), from: 'install', create: true };
    return { problem: `this install has no models folder of its own at ${models} (or it is a link), and ComfyUI has not said where it keeps them (start it once to ask).` };
  }

  /** Whether a file is in one of this install's own folders for its kind, or one folder below (the before-ComfyUI-says check). */
  private onDisk(f: RecipeFile, install: ComfyInstall): boolean {
    const models = path.join(path.dirname(mainOf(install)), 'models');
    for (const n of [f.folder, LEGACY_FOLDER[f.folder]].filter((x): x is string => !!x)) {
      const d = path.join(models, n);
      if (!plainDir(d)) continue;
      if (f.sub) { if (plainFileAt(path.join(d, f.sub, f.name))) return true; continue; }
      if (plainFileAt(path.join(d, f.name))) return true;
      let subs: fs.Dirent[] = [];
      try { subs = fs.readdirSync(d, { withFileTypes: true }).slice(0, SUB_MAX); } catch { subs = []; }
      if (subs.some((s) => s.isDirectory() && plainFileAt(path.join(d, s.name, f.name)))) return true;
    }
    return false;
  }

  /**
   * Before ComfyUI has listed its files (2026-11-23, a real run: after a download the recipe read "Not checked yet", which
   * made a newcomer hesitate): whether each of a shipped recipe's files is on disk where this ComfyUI reads it, the folder a
   * press would put it in (dirFor) or the install's own folders (onDisk), and whether this downloader verified every one
   * against its SHA-256 there in this run of the service ('verified'), or not ('here'). Undefined when a file is not found
   * so. It changes no readiness: ComfyUI's own listing still decides, once it runs.
   */
  filesHere(r: Recipe): 'verified' | 'here' | undefined {
    const { install, profile } = this.where();
    if (!install || r.own || !r.files.length || r.addons?.some((a) => !addonHere(install, a))) return undefined;
    let verified = true;
    for (const f of r.files) {
      if (f.via || f.folder === 'models') return undefined;
      const at = this.dirFor(f.folder, install, profile);
      const target = 'problem' in at ? undefined : path.join(at.dir, f.sub ?? '', f.name);
      const inPlace = !!target && plainFileAt(target);
      if (!inPlace && !this.onDisk(f, install)) return undefined;
      if (!inPlace || !this.verified.has(path.resolve(target!).toLowerCase())) verified = false;
    }
    return verified ? 'verified' : 'here';
  }

  /** A part this downloader kept for that address (its note names it), in bytes. */
  private kept(dir: string, name: string, url: string): number {
    const part = path.join(dir, `${name}.part`);
    if (!plainFileAt(part)) return 0;
    try { if ((JSON.parse(fs.readFileSync(`${part}.json`, 'utf8')) as { url?: unknown }).url !== url) return 0; } catch { return 0; }
    try { return fs.statSync(part).size; } catch { return 0; }
  }

  /** The free space at the nearest folder of the path that exists, read in the background and kept 15 s. */
  private roomOf(dir: string): number | null | undefined {
    let at = dir;
    while (!lstat(at) && path.dirname(at) !== at) at = path.dirname(at);
    const drive = path.parse(at).root.toLowerCase();
    const r = this.rooms.get(drive);
    if (!r || (this.now() - r.at > ROOM_KEEP_MS && !r.reading)) {
      const entry = { at: r?.at ?? 0, free: r?.free ?? null, reading: true };
      this.rooms.set(drive, entry);
      void (this.opts.drive ?? defaultDrive)(at).catch(() => null).then((d) => { this.rooms.set(drive, { at: this.now(), free: d?.freeBytes ?? null }); });
      return r ? r.free : undefined;
    }
    return r.free;
  }

  /**
   * The plan for a recipe as the Studio shows it, or undefined when nothing is known to be missing (ready, checking, no
   * ComfyUI, or files not checked while the install names folders of its own in extra_model_paths.yaml).
   */
  plan(r: Recipe, v: Missing): RecipeFetchPlan | undefined {
    if (r.fit?.status === 'too-large') return undefined;
    const { install, profile } = this.where();
    if (!install) return v.readiness === 'no-comfyui' ? this.planSetup(r) : undefined;
    let missing: RecipeFile[];
    if (v.readiness === 'missing') missing = r.files.filter((f) => v.missing.includes(f.name));
    else if (v.readiness === 'unknown' && !install.modelPaths.length && !r.own) missing = r.files.filter((f) => !this.onDisk(f, install));
    else return undefined;
    const addons = this.planAddons(r, v, install);
    if (!missing.length && !addons.length) return undefined;
    const files = this.planFiles(missing, install, profile);
    const fetch = files.filter((f) => f.url), add = addons.filter((a) => !a.self);
    const fetchBytes = stillToCome(fetch, add);
    const room = [...drivesOf(fetch, add)].map(([drive, { dir, needed }]) => { const free = this.roomOf(dir) ?? null; return { drive, freeBytes: free, neededBytes: needed, enough: free === null ? null : needed + this.reserve() <= free }; });
    const fromComfy = files.some((f) => f.dirFrom === 'comfyui');
    const note = v.readiness === 'unknown' ? 'ComfyUI has not said which files it has yet; these are not in this install\'s own models folders.' : fromComfy ? 'Where each goes is where ComfyUI itself says it keeps that kind of file.' : this.paths?.note;
    const signIn = this.signInFor(fetch);
    const restarts = add.length && this.where().running ? 'ComfyUI is stopped for a moment and started again, since it loads an add-on only when it starts.' : undefined;
    const blocked = this.blocked(fetch.length + add.length, room) ?? (fetch.length || add.length ? this.notNow(r, install, add.length > 0) : undefined);
    return { recipe: r.id, files: files.map(({ url: _url, sub: _sub, ...f }) => f), ...(addons.length ? { addons } : {}), ...(restarts ? { restarts } : {}), ...(signIn ? { signIn } : {}), fetchCount: fetch.length, fetchBytes, ...(blocked ? { blocked } : {}), ...(note ? { note } : {}), ...(room.length ? { room } : {}) };
  }

  private signInFor(files: readonly Planned[]): RecipeFetchPlan['signIn'] { const gate = gateOf(files); return gate ? { ...gate, connected: this.opts.library()?.hubConnected() ?? false } : undefined; }

  /** The plan with no usable ComfyUI on this PC: the one the press sets up first, then every file and add-on in its folders. */
  private planSetup(r: Recipe): RecipeFetchPlan | undefined {
    const s = this.opts.setup;
    if (!s || r.own || (this.opts.platform ?? process.platform) !== 'win32') return undefined;
    const known = s.report().plan, dir = path.join(s.folder(), COMFY_TOP), main = path.join(dir, 'ComfyUI');
    const files: Planned[] = r.files.map((f) => {
      const into = path.join(main, 'models', f.folder, f.sub ?? '');
      return { name: f.name, role: f.role, folder: f.folder, ...(f.bytes ? { bytes: f.bytes } : {}), dir: into, dirFrom: 'install', create: true, ...(f.source ? { source: f.source, url: hubFileAddress(this.base(), f.source.repo, f.source.commit, f.source.path) } : { self: NO_SOURCE_TEXT }) };
    });
    const addons: FetchAddonPlan[] = (r.addons ?? []).map(({ id, name, version, publisher, licence, url, zip, packagesBytes }) => ({ id, name, version, publisher, licence, url, dir: path.join(main, 'custom_nodes', id), bytes: zip.bytes + packagesBytes }));
    const fetch = files.filter((f) => f.url), bytes = known?.asset?.bytes, signIn = this.signInFor(fetch);
    if (!fetch.length) return undefined;
    const room = this.setupDrives(fetch, addons, dir, known?.room?.neededBytes ?? 0).map(([drive, { dir: at, needed }]) => { const free = this.roomOf(at) ?? null; return { drive, freeBytes: free, neededBytes: needed, enough: free === null ? null : needed + this.reserve() <= free }; });
    const blocked = this.blocked(fetch.length, room);
    return { recipe: r.id, setup: { dir, ...(known?.tag ? { version: known.tag } : {}), ...(bytes ? { bytes } : {}) }, files: files.map(({ url: _url, ...f }) => f), ...(addons.length ? { addons } : {}), ...(signIn ? { signIn } : {}), fetchCount: fetch.length, fetchBytes: stillToCome(fetch, addons) + (bytes ?? 0), ...(blocked ? { blocked } : {}), ...(known?.problem ? { note: known.problem } : {}), room };
  }

  /** drivesOf, with what ComfyUI's own download and unpacking need on the drive it goes to. */
  private setupDrives(files: readonly Planned[], addons: readonly FetchAddonPlan[], dir: string, needed: number): Array<[string, { dir: string; needed: number }]> {
    const drives = drivesOf(files, addons), root = path.parse(dir).root;
    drives.set(root, { dir, needed: needed + (drives.get(root)?.needed ?? 0) });
    return [...drives];
  }

  /** The add-ons this recipe needs that ComfyUI does not have, or (before it has said) that are not in its custom_nodes. */
  private planAddons(r: Recipe, v: Missing, install: ComfyInstall): FetchAddonPlan[] {
    return (r.addons ?? []).filter((a) => (v.readiness === 'missing' ? v.addons?.includes(a.id) : !addonHere(install, a))).map(({ id, name, version, publisher, licence, url, zip, packagesBytes }) => {
      const there = addonHere(install, { id }), self = addonProblem(install, { id, name });
      return { id, name, version, publisher, licence, url, dir: path.join(path.dirname(mainOf(install)), 'custom_nodes', id), bytes: (there ? 0 : zip.bytes) + packagesBytes, ...(there ? { there: true as const } : {}), ...(self ? { self } : {}) };
    });
  }

  /** Why this recipe's press cannot begin with ComfyUI as it is now, or undefined. */
  private notNow(r: Recipe, install: ComfyInstall, addons: boolean): string | undefined {
    const old = comfyTooOld(r, install.version);
    if (old || !addons) return old;
    const { state, profile, running } = this.where();
    if (state === 'starting' || state === 'stopping') return `ComfyUI is ${state}. The add-on goes in once it has ${state === 'starting' ? 'started' : 'stopped'}.`;
    const making = running && profile ? this.opts.host.making?.(profile) : undefined;
    return making ? `ComfyUI is making ${making}, and it is started again for the add-on: wait for that to finish.` : undefined;
  }

  private planFiles(missing: RecipeFile[], install: ComfyInstall, profile: string | undefined): Planned[] {
    return missing.map((f) => {
      const base: Planned = { name: f.name, role: f.role, folder: f.folder, ...(f.bytes ? { bytes: f.bytes } : {}), ...(f.source ? { source: f.source } : {}) };
      if (f.via || f.folder === 'models') return { ...base, self: 'It is a file of your own workflow, named by its own node: put it where that node reads from.' };
      const at = this.dirFor(f.folder, install, profile);
      if ('problem' in at) return { ...base, self: `Lattice Aspect could not establish where this ComfyUI keeps its ${f.folder} files: ${at.problem}` };
      const dir = f.sub ? path.join(at.dir, f.sub) : at.dir;
      const placed: Planned = { ...base, dir, dirFrom: at.from, ...(at.create || (f.sub && !lstat(dir)) ? { create: true } : {}), ...(f.sub ? { sub: f.sub } : {}) };
      if (plainFileAt(path.join(dir, f.name))) return { ...placed, self: `A file of that name is in this folder already: ComfyUI has not listed it yet. Click Check again once ComfyUI runs.` };
      if (!f.source) return { ...placed, self: NO_SOURCE_TEXT };
      const url = hubFileAddress(this.base(), f.source.repo, f.source.commit, f.source.path);
      const keptBytes = this.kept(dir, f.name, url);
      return { ...placed, url, ...(keptBytes ? { keptBytes } : {}) };
    });
  }

  /** Why the press is off now, or undefined. */
  private blocked(count: number, room: NonNullable<RecipeFetchPlan['room']>): string | undefined {
    if (!count) return undefined;
    if (fetchActive(this.job?.view)) return `Creative Studio is downloading ${this.job!.view.model}'s files. One download at a time.`;
    if (!this.opts.library()) return 'Downloading needs Local models\' downloader, and the Local models module is off.';
    const held = this.opts.pause?.holding();
    if (held) return held;
    const short = room.find((x) => x.enough === false);
    if (short) return `Not enough room on ${short.drive}: it needs ${bytesText(short.neededBytes)} and ${bytesText(this.reserve())} kept spare, and it has ${bytesText(short.freeBytes ?? 0)} free.`;
    return undefined;
  }

  // ------------------------------------------------------------------------------------------------ the press

  /** The current or last download, with the live bytes and speed of the file it is on. */
  view(): FetchView | null {
    const j = this.job;
    if (!j) return null;
    const v: FetchView = { ...j.view, files: j.view.files.map((f) => ({ ...f })) };
    const live = j.view.step === 'download' && fetchActive(j.view) ? this.opts.library()?.fetchedView(j.token) : undefined;
    const i = v.current;
    if (live && i !== undefined && v.files[i] && live.fileName === v.files[i]!.name) {
      const f = v.files[i]!;
      f.receivedBytes = live.receivedBytes;
      if (live.state === 'downloading' || live.state === 'verifying' || live.state === 'connecting') f.state = live.state === 'connecting' ? 'downloading' : live.state;
    }
    if (j.view.step === 'setup' && fetchActive(j.view)) v.setup = this.setupView();
    v.bytesPerSecond = j.view.step === 'download' && fetchActive(j.view) ? recentRate(j.samples, this.now(), this.writtenOf(j)) : null;
    v.receivedBytes = v.files.reduce((n, f) => n + f.receivedBytes, 0);
    return v;
  }

  /** ComfyUI's own setup as the card shows it: its step, and the bytes of its download. */
  private setupView(): FetchSetupView {
    const s = this.opts.setup?.view();
    if (!s) return { doing: 'Looking for the release' };
    const d = s.step === 'download' ? s.download : null, detail = s.steps.find((x) => x.step === s.step)?.detail;
    return { doing: STEP_WORDS[s.step], ...(detail ? { detail } : {}), ...(d ? { receivedBytes: d.receivedBytes, bytesPerSecond: d.bytesPerSecond ?? null } : {}), ...(d && s.asset ? { totalBytes: s.asset.bytes } : {}) };
  }

  /**
   * The bytes this press has written across its files (2026-11-23, a real run: the speed read 34.8 MB/s while 26.8 arrived,
   * and 12.2 against 7.4). Each file's own speed began again at each file, so the first seconds of a file read its first
   * burst; and it counted the time between samples only. Now the press keeps its own samples of what was written, every
   * TICK_MS, and the speed is the plain average over the last five seconds up to now (recentRate), across the files.
   */
  private writtenOf(j: Job): number {
    const live = j.view.step === 'download' ? this.opts.library()?.fetchedView(j.token) : undefined;
    let n = 0;
    j.view.files.forEach((f, i) => {
      if (f.state === 'there') return;
      const current = i === j.view.current && live && live.fileName === f.name;
      const now = current ? (live.writtenBytes ?? live.receivedBytes) : f.state === 'done' ? f.bytes : f.receivedBytes;
      n += Math.max(0, now - (j.starts[i] ?? 0));
    });
    return n;
  }

  /** Download the recipe's missing files that have a pinned source and a known folder. Returns at once with the view. */
  async start(raw: unknown, by: FetchBy = { kind: 'owner' }): Promise<FetchView> {
    if (this.closing) throw coded('Lattice Aspect is shutting down; nothing new starts.', 'UNAVAILABLE');
    const held = this.opts.pause?.holding();
    if (held) throw coded(`${held} Nothing was downloaded.`, 'PAUSED');
    if (fetchActive(this.job?.view)) throw coded(`Creative Studio is already downloading ${this.job!.view.model}'s files. One at a time: cancel it, or wait for it to finish.`, 'CONFLICT');
    const id = raw && typeof raw === 'object' ? (raw as { recipe?: unknown }).recipe : undefined;
    const studio = this.opts.studio();
    const recipe = studio.recipeOf(id);
    if (!recipe) throw coded('Choose a model.', 'BAD_REQUEST');
    if (recipe.fit?.status === 'too-large') throw coded(`${recipe.model} does not fit this PC's graphics card: ${recipe.fit.note} Nothing was downloaded.`, 'CONFLICT');
    const lib = this.opts.library();
    if (!lib) throw coded('Downloading needs Local models\' downloader, and the Local models module is off in this service.', 'UNAVAILABLE');
    if (!this.where().install) return this.startWithSetup(recipe, lib, by);
    const got = await this.ready(recipe, lib, by);
    const token = lib.reserveTransfer(this.busyWords(recipe));
    const job = this.open(recipe, by, got.planned, got.addons);
    this.fill(job, recipe, got, token);
    this.go(job, lib, () => this.run(job, recipe, got.planned, lib));
    return this.view()!;
  }

  private busyWords(recipe: Recipe): string { return `Creative Studio is downloading ${recipe.model}'s files (Image and video). One transfer at a time: cancel it on its card, or wait for it to finish.`; }

  /** What a press brings into the ComfyUI there is, read now: refused with why, before anything is downloaded. */
  private async ready(recipe: Recipe, lib: ModelLibrary, by: FetchBy): Promise<Ready> {
    const { install, profile, running } = this.where(), studio = this.opts.studio();
    if (!install) throw coded(NO_COMFY_FETCH, 'CONFLICT');
    // a ComfyUI that runs is asked where its folders are now, and which files it has (both for this run of it)
    if (running && profile) { await this.serverUp(profile, true).catch(() => undefined); await studio.listingFor(profile).catch(() => undefined); }
    const view = studio.report().recipes.find((x) => x.recipe.id === recipe.id);
    const missing = view ? this.plan(recipe, view) : undefined;
    if (!missing) throw coded(view?.readiness === 'ready' ? `${recipe.model} has every file it needs already.` : `None of ${recipe.model}'s files is known to be missing now: ComfyUI says which files it has once it runs (Create starts it), and then this offers what is missing.`, 'CONFLICT');
    const planned = this.planFiles(recipe.files.filter((f) => missing.files.some((m) => m.name === f.name)), install, profile).filter((f) => f.url);
    const add = missing.addons?.filter((a) => !a.self) ?? [], stuck = missing.addons?.find((a) => a.self);
    if (stuck) throw coded(`${stuck.self} Nothing was downloaded.`, 'CONFLICT');
    if (!planned.length && !add.length) throw coded(`None of ${recipe.model}'s missing files can be downloaded here: ${missing.files[0]?.self ?? NO_SOURCE_TEXT}`, 'CONFLICT');
    const wait = this.notNow(recipe, install, add.length > 0);
    if (wait) throw coded(`${wait} Nothing was downloaded.`, 'CONFLICT');
    await this.mayHave(recipe, planned, lib, by);
    await this.roomFor(recipe, [...drivesOf(planned, add)]);
    return { install, ...(profile ? { profile } : {}), planned, addons: add };
  }

  /** Files a publisher gives only to an account that accepted its terms: the owner's own press, with an account connected. */
  private async mayHave(recipe: Recipe, files: readonly Planned[], lib: ModelLibrary, by: FetchBy): Promise<void> {
    const gate = gateOf(files);
    if (gate && by.kind !== 'owner') throw coded(`${gate.repo} asks for a Hugging Face sign-in, which only the person at this PC uses: click Download on ${recipe.model}'s card in Image and video. Nothing was downloaded.`, 'CONFLICT');
    if (gate && !(await lib.hubAuthenticated())) throw coded(`${recipe.publisher?.name ?? gate.repo} gives ${recipe.model}'s files only to a Hugging Face account that accepted its terms. Accept them at ${gate.url}, connect that account on this card, and click Download again. Nothing was downloaded.`, 'CONFLICT');
  }

  /** The room, read now: what is still to come on each drive, plus 1 GiB spare. */
  private async roomFor(recipe: Recipe, drives: Array<[string, { dir: string; needed: number }]>, what = `${recipe.model}'s files need`): Promise<void> {
    for (const [drive, e] of drives) {
      let at = e.dir;
      while (!lstat(at) && path.dirname(at) !== at) at = path.dirname(at);
      const d = await (this.opts.drive ?? defaultDrive)(at).catch(() => null);
      if (!d) throw coded(`The free space on ${drive} could not be read, so the check cannot be made. Nothing was downloaded.`, 'UNAVAILABLE');
      this.rooms.set(drive.toLowerCase(), { at: this.now(), free: d.freeBytes });
      if (e.needed + this.reserve() > d.freeBytes) throw coded(`Not enough room on ${drive}: ${what} ${bytesText(e.needed)} more, and it has ${bytesText(d.freeBytes)} free (${bytesText(this.reserve())} is kept spare). Nothing was downloaded.`, 'CONFLICT');
    }
  }

  /** With no usable ComfyUI: the build in its folder recorded again, or ComfyUI's own setup, then the files, as one job. */
  private async startWithSetup(recipe: Recipe, lib: ModelLibrary, by: FetchBy): Promise<FetchView> {
    const s = this.opts.setup, plan = s && this.planSetup(recipe);
    if (!s || !plan) throw coded(NO_COMFY_FETCH, 'CONFLICT');
    if (by.kind !== 'owner') throw coded(`No ComfyUI is set up on this PC yet, and setting it up is for the person at it: ${recipe.model}'s card in Image and video sets it up and downloads the files with one click. Nothing was downloaded.`, 'CONFLICT');
    const planned = plan.files.filter((f) => !f.self);
    await this.mayHave(recipe, planned, lib, by);
    if (await s.takeBack()) return this.start({ recipe: recipe.id }, by);
    let tag: string | undefined;
    if (!comfyInstallActive(s.view())) {
      const c = await s.check();
      if (c.problem || !c.tag) throw coded(`ComfyUI cannot be set up now: ${c.problem ?? 'its release could not be read.'} Nothing was downloaded.`, 'CONFLICT');
      await this.roomFor(recipe, this.setupDrives(planned, plan.addons ?? [], plan.setup!.dir, c.room?.neededBytes ?? 0), `ComfyUI and ${recipe.model}'s files need`);
      tag = c.tag;
    }
    if (fetchActive(this.job?.view)) throw coded(`Creative Studio is already downloading ${this.job!.view.model}'s files. One at a time: cancel it, or wait for it to finish.`, 'CONFLICT');
    if (tag) s.start({ tag });
    const job = this.open(recipe, by, planned, plan.addons ?? []);
    Object.assign(job.view, { step: 'setup', detail: undefined });
    this.go(job, lib, async () => {
      await s.settled();
      const v = s.view();
      if (v?.state !== 'done') {
        // ComfyUI's own setup says how it ended, and what it kept
        if (v?.state === 'cancelled' || v?.state === 'stopped') job.stopReason ??= v.state === 'cancelled' ? 'cancel' : 'pause';
        return this.end(job, !job.stopReason ? 'failed' : job.stopReason === 'cancel' ? 'cancelled' : 'stopped', `ComfyUI was not set up, so nothing else was downloaded. ${(v?.detail ?? '').replace('Try again goes on', 'The next press goes on')}`.trim());
      }
      if (job.stopReason) return this.stopped(job);
      const got = await this.ready(recipe, lib, by);
      if (job.stopReason) return this.stopped(job);
      this.fill(job, recipe, got, lib.reserveTransfer(this.busyWords(recipe)));
      await this.run(job, recipe, got.planned, lib);
    });
    return this.view()!;
  }

  /** The job of one press as the page finds it. */
  private open(recipe: Recipe, by: FetchBy, planned: readonly FetchFilePlan[], add: readonly FetchAddonPlan[]): Job {
    const job: Job = {
      token: '', controller: new AbortController(), addons: [], notes: [], finished: Promise.resolve(), samples: [], starts: [],
      view: { id: randomBytes(4).toString('hex'), recipe: recipe.id, recipeName: recipe.name, model: recipe.model, state: 'running', step: 'list', ...this.toCome(planned, add), receivedBytes: 0, bytesPerSecond: null, startedAt: this.iso(), by: by.kind },
    };
    this.job = job;
    return job;
  }
  private toCome(planned: readonly FetchFilePlan[], add: readonly FetchAddonPlan[]): Pick<FetchView, 'files' | 'addons' | 'totalBytes'> {
    const files: FetchFileView[] = planned.map((f) => ({ name: f.name, folder: f.folder, dir: f.dir!, bytes: f.bytes ?? 0, receivedBytes: f.keptBytes ?? 0, state: 'waiting' }));
    return { files, ...(add.length ? { addons: add.map(({ id: a, name, version, dir }) => ({ id: a, name, version, dir, state: 'waiting' as const })) } : {}), totalBytes: files.reduce((n, f) => n + f.bytes, 0) };
  }
  /** The job with the ComfyUI its files go into, and the one transfer it holds. */
  private fill(job: Job, recipe: Recipe, got: Ready, token: string): void {
    Object.assign(job, { token, install: got.install, addons: (recipe.addons ?? []).filter((a) => got.addons.some((x) => x.id === a.id)), ...(got.profile ? { profile: got.profile } : {}), starts: got.planned.map((f) => f.keptBytes ?? 0) });
    Object.assign(job.view, { step: 'list', detail: 'Reading Hugging Face\'s file list for the pinned commit.', ...this.toCome(got.planned, got.addons) });
  }

  /** The job's work in the background, watched for the pause, however it ends. */
  private go(job: Job, lib: ModelLibrary, work: () => Promise<void>): void {
    let finish!: () => void;
    job.finished = new Promise<void>((r) => { finish = r; });
    const tick = setInterval(() => {
      if (fetchActive(job.view) && !job.stopReason && this.opts.pause?.holding()) this.stop(job, 'pause');
      // the speed's samples: what this press has written, while it downloads (view, writtenOf)
      if (fetchActive(job.view) && job.view.step === 'download') {
        job.samples.push([this.now(), this.writtenOf(job)]);
        if (job.samples.length > 400) job.samples.splice(0, job.samples.length - 200);
      }
    }, TICK_MS);
    tick.unref?.();
    void work()
      .catch((error) => this.end(job, 'failed', (error as Error).message))
      .finally(() => { clearInterval(tick); if (job.token) lib.releaseTransfer(job.token); finish(); });
  }

  private async run(job: Job, recipe: Recipe, planned: Planned[], lib: ModelLibrary): Promise<void> {
    // 1. Hugging Face's own file list at each pinned commit: each file there, its size and SHA-256 the recipe's
    const sums = await expectedSums(planned.map((f) => ({ ...recipe.files.find((x) => x.name === f.name)!, source: f.source! })), this.opts, () => !!job.stopReason);
    if (!sums) return this.stopped(job);
    const expected = sums.map((x) => x.sha256), from = sums.map((x) => x.from);
    // 2. the add-ons ComfyUI does not have, before gigabytes of files that need them
    await this.putAddons(job, recipe, lib);
    if (job.stopReason) return this.stopped(job);
    // 3. one file after another through the model manager's own download
    job.view.step = 'download';
    job.view.detail = undefined;
    for (const [i, f] of planned.entries()) {
      if (job.stopReason) return this.stopped(job);
      const fv = job.view.files[i]!;
      job.view.current = i;
      fv.sha256From = from[i];
      const target = path.join(f.dir!, f.name);
      // models\<kind> when it is not there yet, and the one folder below it that some files must be in
      for (const make of f.create ? [...(f.sub ? [path.dirname(f.dir!)] : []), f.dir!] : []) {
        if (lstat(make)) continue;
        const up = path.dirname(make);
        if (!plainDir(up) || mediaFolderProblem(up, this.rules())) throw new Error(`${up} is not a folder Lattice Aspect writes into now. Nothing more was downloaded.`);
        fs.mkdirSync(make);
      }
      const bad = mediaFolderProblem(f.dir!, this.rules());
      if (bad) throw new Error(`${f.name} cannot go into ${f.dir}: ${bad}`);
      if (lstat(target)) { Object.assign(fv, { state: 'there', receivedBytes: fv.bytes, detail: 'A file of that name is there already; it was left as it is.' }); continue; }
      fv.state = 'downloading';
      const d = await this.bring(job, lib, { url: f.url!, dir: f.dir!, fileName: f.name, sha256: expected[i]!, sourceDetail: from[i]!, engine: `Creative Studio (${recipe.model})`, hosts: this.hosts(), hostsWords: HOSTS_WORDS, cancelWords: CANCEL_WORDS, resume: { hint: FETCH_RESUME, unverifiedOk: false }, ...(f.source?.gated ? { signIn: true } : {}) });
      if (!d) return this.stopped(job);
      fv.receivedBytes = d.receivedBytes;
      if (d.state !== 'done') {
        Object.assign(fv, { state: job.stopReason ? 'stopped' : 'failed', detail: d.detail ?? 'It did not finish.' });
        if (job.stopReason) return this.stopped(job);
        throw new Error(`${f.name}: ${d.detail ?? 'it did not finish.'}`);
      }
      Object.assign(fv, { state: 'done', verified: true, receivedBytes: fv.bytes, detail: `Verified: its SHA-256 matches ${from[i]}.` });
      this.verified.add(path.resolve(target).toLowerCase());
      this.opts.studio().filesAdded(f.folder, f.sub ? `${f.sub}/${f.name}` : f.name);
    }
    // 4. ComfyUI asked again when it runs, so the recipe turns ready from its own list
    if (job.profile && this.opts.host.runKey(job.profile)) {
      const said = await this.opts.studio().listingFor(job.profile, true).catch(() => undefined);
      for (const a of job.addons) { const has = said?.folders[addonKey(a)]; if (has && !has.includes(a.id)) job.notes.push(`ComfyUI started again without loading ${a.name}: its log, on the Servers tab, says why.`); }
    }
    const got = job.view.files.filter((f) => f.state === 'done');
    const dirs = [...new Set(job.view.files.map((f) => f.dir))];
    job.view.current = undefined;
    const added = job.addons.length ? `${job.addons.map((a) => a.name).join(' and ')} ${job.addons.length === 1 ? 'is' : 'are'} in place in ComfyUI. ` : '';
    if (!job.view.files.length) return this.end(job, 'done', [added.trim(), ...job.notes].join(' '));
    this.end(job, 'done', `${added}${got.length === job.view.files.length && got.length > 1 ? `All ${got.length} files` : got.length === 1 ? '1 file' : `${got.length} files`} downloaded and verified${dirs.length === 1 ? ` into ${dirs[0]}` : ''}.${job.view.files.some((f) => f.state === 'there') ? ' A file that was there already was left as it is.' : ''}${job.notes.length ? ` ${job.notes.join(' ')}` : ''}`);
  }

  /** One file through the model manager's own download: how it ended, 'done' only when its SHA-256 was the one it must have.
   * Undefined when the press was stopped before it began. */
  private async bring(job: Job, lib: ModelLibrary, f: Parameters<ModelLibrary['fetchReserved']>[1]): Promise<DownloadView | undefined> {
    try { await lib.fetchReserved(job.token, f); } catch (error) {
      if (job.stopReason) return undefined;
      throw new Error(`${f.fileName}: ${(error as Error).message}`);
    }
    await lib.fetchSettled(job.token);
    const d = lib.fetchedView(job.token);
    if (!d) throw new Error(`${f.fileName}: it did not finish.`);
    if (d.state === 'cancelled' || d.state === 'stopped') job.stopReason ??= d.state === 'cancelled' ? 'cancel' : 'pause';
    return d.state === 'done' && d.checksum.verified !== true ? { ...d, state: 'failed' } : d;
  }

  /**
   * Each add-on downloaded and checked first, then all of them put in place with ComfyUI stopped (addon.ts), so it is away only
   * while they go in. A zip is kept only until its add-on is in.
   */
  private async putAddons(job: Job, recipe: Recipe, lib: ModelLibrary): Promise<void> {
    if (!job.addons.length) return;
    job.view.step = 'addons';
    job.view.detail = undefined;
    const install = job.install!, dir = path.join(this.opts.dataDir, 'local-media', 'addons'), zips = new Map<string, string>();
    const at = (a: RecipeAddon) => job.view.addons!.find((x) => x.id === a.id)!;
    try {
      for (const a of job.addons) {
        const bad = addonProblem(install, a);
        if (bad) throw new Error(bad);
        clearLeftovers(install, a);
        if (addonHere(install, a)) continue;
        Object.assign(at(a), { state: 'working', detail: 'Downloading it from the Comfy Registry.' });
        const fileName = `${a.id}-${a.version}.zip`, file = path.join(dir, fileName);
        fs.rmSync(file, { force: true });
        const url = this.opts.addonBase ? `${this.opts.addonBase}${new URL(a.zip.url).pathname}` : a.zip.url;
        const d = await this.bring(job, lib, { url, dir, fileName, sha256: a.zip.sha256, sourceDetail: 'the recipe', engine: `Creative Studio (${recipe.model})`, hosts: [new URL(url).hostname], hostsWords: `the Comfy Registry's file host (${ADDON_HOST})`, cancelWords: CANCEL_WORDS, resume: { hint: FETCH_RESUME, unverifiedOk: false } });
        if (!d || job.stopReason) return;
        if (d.state !== 'done') throw new Error(`The add-on ${a.name}: ${d.detail ?? 'it did not finish.'}`);
        zips.set(a.id, file);
      }
      const work = async () => {
        for (const a of job.addons) {
          const zip = zips.get(a.id);
          await placeAddon({
            install, addon: a, ...(zip ? { zip } : {}), run: this.opts.run ?? defaultUnpackRun, tar: () => this.tarPath(), drive: this.opts.drive ?? defaultDrive, reserve: this.reserve(),
            job: { signal: job.controller.signal, stopped: () => { if (job.stopReason) throw new Error('It was stopped.'); } }, say: (detail) => { Object.assign(at(a), { state: 'working', detail }); },
          });
          Object.assign(at(a), { state: 'done', detail: undefined });
          this.opts.studio().addonAdded(a.id);
        }
      };
      const again = job.profile && this.opts.host.aside ? await this.opts.host.aside(job.profile, work) : await work();
      if (again) job.notes.push(`ComfyUI was not started again: ${again}`);
    } catch (error) { if (!job.stopReason) throw error; } finally { for (const z of zips.values()) fs.rmSync(z, { force: true }); }
  }

  /** Windows' own tar.exe, as the ComfyUI install uses it. */
  private tarPath(): string {
    const env = this.opts.env ?? process.env, tar = this.opts.tar ?? path.win32.join(env.SystemRoot ?? env.windir ?? 'C:\\Windows', 'System32', 'tar.exe');
    if (!this.opts.tar && !lstat(tar)?.isFile()) throw new Error(`Windows' own tar.exe was not found at ${tar}, so nothing can be unpacked.`);
    return tar;
  }

  private stopped(job: Job): void {
    const kept = job.view.files.find((f) => f.state === 'stopped' || (f.state === 'downloading' && f.receivedBytes > 0));
    const keptWords = kept && kept.receivedBytes ? ` The ${bytesText(kept.receivedBytes)} of ${kept.name} downloaded so far is kept: ${FETCH_RESUME}` : '';
    const why = job.stopReason === 'cancel' ? 'Cancelled.' : job.stopReason === 'shutdown' ? 'Stopped because Lattice Aspect was closing.' : 'Stopped because Lattice Aspect is paused. It does not start again by itself.';
    for (const f of job.view.files) if (f.state === 'downloading' || f.state === 'verifying' || f.state === 'checking') f.state = 'stopped';
    for (const a of job.view.addons ?? []) if (a.state === 'working') Object.assign(a, { state: 'stopped', detail: undefined });
    const done = job.view.files.filter((f) => f.state === 'done').length;
    this.end(job, job.stopReason === 'cancel' ? 'cancelled' : 'stopped', `${why}${done ? ` ${done} ${done === 1 ? 'file was' : 'files were'} finished and verified first.` : ''}${keptWords}`);
  }

  private end(job: Job, state: FetchView['state'], detail: string): void {
    if (!fetchActive(job.view)) return;
    if (state === 'failed') for (const f of job.view.files) if (f.state === 'downloading' || f.state === 'verifying' || f.state === 'checking') f.state = 'failed';
    if (state === 'failed') for (const a of job.view.addons ?? []) if (a.state === 'working') Object.assign(a, { state: 'failed', detail: undefined });
    Object.assign(job.view, { state, step: 'end', detail, endedAt: this.iso(), bytesPerSecond: null });
  }

  private stop(job: Job, why: NonNullable<Job['stopReason']>): void {
    if (job.stopReason) return;
    job.stopReason = why;
    job.controller.abort();
    // ComfyUI's own setup stops itself for the pause and at quit
    if (job.view.step === 'setup') { if (why === 'cancel') void this.opts.setup?.cancel().catch(() => undefined); return; }
    this.opts.library()?.stopReserved(job.token, why);
  }

  /** Cancel the download that runs; the part of the file it was on is kept for the next press. */
  async cancel(): Promise<FetchView> {
    const j = this.job;
    if (!j || !fetchActive(j.view)) throw coded('Creative Studio is not downloading anything.', 'CONFLICT');
    this.stop(j, 'cancel');
    await within(j.finished, 8_000);
    return this.view()!;
  }

  /** Resolves once the download has ended (tests). */
  settled(): Promise<void> { return this.job?.finished ?? Promise.resolve(); }

  pauseSource(): PauseSource {
    return {
      name: 'media-download',
      work: () => {
        const j = this.job;
        if (!j || !fetchActive(j.view)) return [];
        const at = j.view.current !== undefined ? ` (file ${j.view.current + 1} of ${j.view.files.length})` : '';
        const who = j.view.by === 'agent' ? 'An agent (Image and video)' : j.view.by === 'voice' ? 'You, by voice (Image and video)' : 'You (Image and video)';
        return [{ id: j.view.id, kind: 'job', title: `Creative Studio download: ${j.view.model}'s files${at}`, startedBy: who, since: j.view.startedAt, phase: 'running', cooperative: true, stopping: !!j.stopReason,
          detail: 'Model files Lattice Aspect downloads itself, one at a time. It stops by itself while Lattice Aspect is paused, keeping the files finished and the part of the one it was on.', force: { ok: false, why: 'it is a transfer inside Lattice Aspect, not a process; it stops with its own cancel' } }];
      },
      cancel: (id) => {
        const j = this.job;
        if (!j || j.view.id !== id || !fetchActive(j.view)) throw new Error('it is not running any more');
        this.stop(j, 'pause');
        return 'download stopped; the files finished and the part of the one it was on are kept';
      },
      outcome: (id) => (this.job?.view.id === id ? ({ running: undefined, done: 'finished', failed: 'failed', cancelled: 'was cancelled', stopped: 'was stopped, its part kept' } as const)[this.job.view.state] : undefined),
    };
  }

  async shutdown(): Promise<void> {
    this.closing = true;
    const j = this.job;
    if (!j || !fetchActive(j.view)) return;
    this.stop(j, 'shutdown');
    await within(j.finished, 8_000);
  }
}

async function within(p: Promise<unknown>, ms: number): Promise<void> {
  let timer: NodeJS.Timeout | undefined;
  await Promise.race([p, new Promise<void>((r) => { timer = setTimeout(r, ms); })]);
  clearTimeout(timer);
}
