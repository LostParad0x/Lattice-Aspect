import fs from 'node:fs';
import path from 'node:path';
import { Readable } from 'node:stream';
import { randomBytes } from 'node:crypto';
import { keepPicture, pickedPicture, readPicture, uploadPicture, PICTURE_FOLDER, type PictureBytes } from './picture.js';
import { validPictureName, validStrength } from '../../shared/studio-picture.js';
import { H3_HEADROOM_GIB, H3_MEMORY, MEDIA_ID } from '../../shared/local-media.js';
import { coded } from '../lib/http.js';
import { isInside } from '../lib/paths.js';
import type { PauseGate } from '../../shared/pause.js';
import type { ComputeJob } from '../../shared/collab/share.js';
import type { ComfyInstall, ComfyStats, MediaProfileView } from '../../shared/local-media.js';
import { RUN_LIMIT_MAX_MIN, type MediaRunFile, type MediaRunRecord } from '../../shared/local-media-generate.js';
import {
  DISK_FOLDERS, RECIPES, addonKey, cardFirst, comfyTooOld, matchFiles, promptControl, recipeBytes, recipeGraph, resolveRecipeForCard, shownValues, studioValues, viaKey,
  type FolderListing, type MediaCardInfo, type ModelFolder, type Recipe, type RecipeAddon, type RecipeFile, type StudioValues,
} from '../../shared/local-media-recipes.js';
import { ownRecipe } from '../../shared/local-media-own.js';
import {
  DEFAULT_PICTURE_STRENGTH, NO_COMFY_TEXT, STUDIO_KEEP, STUDIO_POLL_MS, hereText,
  type RecipeView, type StudioComfy, type StudioComputeCreateOption, type StudioFileView, type StudioItem, type StudioMeta, type StudioPhase, type StudioReport,
} from '../../shared/local-media-studio.js';
import type { FetchView, RecipeFetchPlan } from '../../shared/local-media-fetch.js';
import type { ComputeLeasePreview, ComputePickerOption } from '../../shared/native-architecture-contracts.js';
import { ComputeConsumerArtifactError, type CreativeStudioComputeHook } from '../compute/consumers.js';
import { ComputeAllocationError } from '../compute/manager.js';
import { VIEW_MAX_BYTES, disposition, imageType, loopback, reachOf, videoType, withPath, type GenerateServer, type MediaGenerate, type Reach } from './generate.js';

/**
 * Creative Studio (2026-11-22; shared/local-media-recipes.ts says what a recipe is, shared/local-media-studio.ts what the page
 * is told, docs/LOCAL-MEDIA.md "Creative Studio" the whole): describe what you want, pick a model, Create. No nodes.
 *
 * Create, in one press:
 * - The ComfyUI it uses (LocalMedia is the host that says which, from the one plan both modes share): one of ours that runs;
 *   else one that is starting; else the saved profile, started first; else a new profile on the first install (dynamic
 *   VRAM, disk offload and ComfyUI-Manager on, the first free port from 8188 to 8199), started first. No install known:
 *   refused with one sentence pointing at Setup. LocalMedia's one start (quickStart, the same the Advanced Workflow
 *   Editor's card presses) does the starting, through Start with all its checks (paused, files changed, card held, port in
 *   use) and its five-minute limit, so a ComfyUI started here is the editor's too; the memory guard watches it as it watches
 *   any ComfyUI of ours, and a restart it asks for while it starts is waited through.
 * - Its model files: once ComfyUI answers, Lattice Aspect asks it which files it has (GET /models/<folder> for each folder
 *   a recipe needs; for a ComfyUI without that route, GET /object_info/<loader> and the loader's list), on 127.0.0.1 only,
 *   5 s each. The answer is kept for that run of that ComfyUI (asked again when it restarts, or on Check again). A recipe
 *   missing a file is refused with the files' names; Create downloads nothing
 *   (Download the missing files is its own press: fetch.ts, which the report carries as each recipe's fetch).
 * - The run: the recipe's graph with the controls' values set and each file named as ComfyUI lists it, sent through the
 *   module's run store (generate.ts startPrepared): the same sending, following, Cancel and record as the
 *   Generate tab's, kept among the Studio's newest 200. Its time limit is the longest the store takes, two hours: a clip on a
 *   16 GB card can pass the Generate tab's 20 minutes, and nothing on this page sets a limit (2026-12-27).
 * - Cancel before ComfyUI has the run ends the attempt; a ComfyUI already starting keeps starting (Stop on the Servers tab
 *   ends it). Cancel after asks ComfyUI to interrupt it, as the Generate tab does.
 *
 * The gallery: the Studio's runs that finished with a picture or a video, newest first. Each file is read from disk where
 * ComfyUI wrote it (the install's ComfyUI\output\studio\…), so a result stays listed after ComfyUI stops, as long as the
 * file is there; one that is gone says so. The file route serves only a file a Studio run's history named, at the path the
 * install gives it, a plain file (no link) inside that install's output folder, at most 512 MB, with a Range passed on.
 * Remove from the gallery forgets the record and never deletes a file.
 *
 * The owner's own workflows (2026-11-23; shared/local-media-own.ts): each workflow of the one store (Setup's Your own
 * workflows, or added from the Advanced Workflow Editor) that saves a picture or a video is a model beside the shipped
 * recipes (recipes(), which the report and Create read, and so does anything that lists the Studio's models). Its controls
 * are the settings it exposes; its model files are checked against the lists its own loaders offer (GET
 * /object_info/<class>, one ask per loader class, on 127.0.0.1, 5 s each); Create sends it as a recipe is sent.
 */

const MODELS_MS = 5_000, MODELS_MAX = 4 * 1024 * 1024, NAMES_MAX = 50_000, LOADER_CLASSES_MAX = 40;

/** The ComfyUI Create would use now. */
export type StudioTarget =
  | { kind: 'running'; profile: string; name: string }
  | { kind: 'starting'; profile: string; name: string }
  | { kind: 'stopping'; profile: string; name: string }
  | { kind: 'start'; profile: string; name: string }
  | { kind: 'new'; install: string }
  | { kind: 'none'; why?: string };

export interface StudioHost {
  target(): StudioTarget;
  /** Start the target's ComfyUI (making the new profile first): its profile id. Throws Start's own refusal. */
  startFor(t: Extract<StudioTarget, { kind: 'start' | 'new' }>, answers?: unknown): Promise<string>;
  /** A ComfyUI on another computer (away.ts): that computer's name, why it last failed, and the model files on its disk. */
  where?(): string;
  trouble?(): string | undefined;
  folders?(): FolderListing | undefined;
  /** Resolves once the profile's last start answered or failed. */
  settled(profile: string): Promise<void>;
  /** Between people only the shipped models: an own workflow stays on the PC it was added to. */
  shippedOnly?: true;
  /** On a computer someone shared: only the kinds they let this person make. */
  kinds?(): readonly ComputeJob[];
  server(profile: string): GenerateServer | string | undefined;
  /** "<profile>:<when it answered>" while a ComfyUI of ours runs for it, so a listing is kept for that run only. */
  runKey(profile: string): string | undefined;
  profile(profile: string): MediaProfileView | undefined;
  install(id: string): ComfyInstall | undefined;
  /** What is in one of its model folders on this PC's disk, for a folder only an add-on reads (DISK_FOLDERS). */
  namesOnDisk?(profile: string, folder: ModelFolder): string[] | undefined;
  /** The graphics card Creative Studio resolves recipe file sets against (running ComfyUI or hardware reading). */
  card?(): MediaCardInfo | null | undefined;
  /** Plain-English note when the graphics card could not be read (unknown; nothing refused). */
  cardNote?(): string | undefined;
  pause?: PauseGate;
  closing(): boolean;
  now(): number;
}

/** Download the missing files (fetch.ts, 2026-11-23): what one press would fetch for a recipe, and the download under way. */
export interface StudioFetching {
  plan(r: Recipe, v: Pick<RecipeView, 'readiness' | 'missing'>): RecipeFetchPlan | undefined;
  view(): FetchView | null;
  /** Before ComfyUI lists its files: whether a recipe's files are on disk where it reads them, and verified here (optional). */
  filesHere?(r: Recipe): 'verified' | 'here' | undefined;
}

interface Attempt { picture?: PictureBytes; id: string; recipe: Recipe; values: StudioValues; meta: StudioMeta; phase: StudioPhase; profile: string; profileName: string; cancelled?: boolean }
/** What a ComfyUI listed, for one run of it (`key`) and the files the models needed then (`needs`). */
interface ModelLists { folders: FolderListing; notes: string[]; failures: Partial<Record<ModelFolder, string>> }
interface Listing extends ModelLists { key: string; needs: string; profile: string; at: number }

/** What a listing must hold for these models: the folders the shipped recipes read and the lists the own workflows' loaders offer. */
const needsOf = (recipes: readonly Recipe[]): string => [...new Set(recipes.flatMap((r) => [...r.files.map((f) => (f.via ? viaKey(f.via) : f.folder)), ...(r.addons ?? []).map(addonKey)]))].sort().join('|');

const PLAIN = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);
const hhmm = (at: number) => new Date(at).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });

/** A file's name in a ComfyUI list: some text without control characters, at most 1,024 characters. */
// eslint-disable-next-line no-control-regex
const listedName = (v: unknown): v is string => typeof v === 'string' && v.length > 0 && v.length <= 1024 && !/[\0-\x1f]/.test(v);

/**
 * A loader's file list from GET /object_info/<class>: the input's options, in the older form ([[...names], {...}]) or the
 * newer one (["COMBO", { options: [...] }]). Undefined when it is not there.
 */
export function objectInfoList(answer: unknown, classType: string, input: string): string[] | undefined {
  const node = PLAIN(answer) ? answer[classType] : undefined;
  const inputs = PLAIN(node) && PLAIN(node.input) ? node.input : undefined;
  const spec = inputs ? (PLAIN(inputs.required) ? inputs.required[input] : undefined) ?? (PLAIN(inputs.optional) ? inputs.optional[input] : undefined) : undefined;
  if (!Array.isArray(spec)) return undefined;
  if (Array.isArray(spec[0])) return spec[0].filter(listedName);
  if (spec[0] === 'COMBO' && PLAIN(spec[1]) && Array.isArray(spec[1].options)) return spec[1].options.filter(listedName);
  return undefined;
}

/** A running ComfyUI in a few words from its own /system_stats: "ComfyUI 0.42.1 on the AMD Radeon AI PRO R9700". */
export function comfyWords(s: ComfyStats): string {
  // ComfyUI names a device as "cuda:0 AMD Radeon AI PRO R9700 : native"; the person reads the card's name
  const device = s.device?.replace(/^[a-z]+:\d+\s+/i, '').replace(/\s*:\s*[a-z_]+$/i, '').trim();
  return `ComfyUI${s.version ? ` ${s.version}` : ''} is running${device ? ` on the ${device}` : ''}`;
}

/** "ComfyUI does not have 2 of the files MiniMax H3 needs: … and …. Nothing was sent." */
const lacksAddons = (addons: readonly RecipeAddon[]) => (addons.length ? { addons: addons.map((a) => a.id) } : {});

export function missingText(r: Recipe, missing: RecipeFile[], addons: readonly RecipeAddon[] = []): string {
  const addon = addons.length ? `ComfyUI does not have the add-on ${addons.map((a) => a.name).join(' and ')}, which ${r.model} needs: Download on its card adds it.` : '';
  if (!missing.length) return `${addon} Nothing was sent.`;
  const names = missing.map((f) => `${f.name} (${f.role}, in ${f.folder})`);
  const list = names.length > 1 ? `${names.slice(0, -1).join(', ')} and ${names[names.length - 1]}` : names[0];
  return `ComfyUI does not have ${missing.length === r.files.length ? 'any' : missing.length} of the files ${r.model} needs: ${list}.${addon ? ` ${addon}` : ''} Nothing was sent.`;
}

export class MediaStudio {
  private attempt?: Attempt;
  /** An attempt that ended before ComfyUI had it (failed or cancelled): shown until the next Create. Kept in memory only. */
  private last?: StudioItem;
  /** The newest attempt made since the service started. */
  private latestId?: string;
  private listing?: Listing;
  private checking?: { key: string; needs: string; promise: Promise<Listing | undefined> };

  /** `guest`: this Studio makes things for someone else (guests.ts), by the name they are known by. */
  constructor(private readonly opts: { host: StudioHost; generate: MediaGenerate; guest?: () => string; modelsMs?: number; fetching?: () => StudioFetching | undefined; compute?: () => CreativeStudioComputeHook | undefined }) {}

  /** Whether WP-7 ephemeral compute is explicitly switched ON for Creative Studio. */
  isComputeEnabled(): boolean {
    return !!this.opts.compute?.()?.isEnabled();
  }

  /** Gated WP-7 compute picker targets for Creative Studio; stays local-only when LATTICE_NATIVE_COMPUTE is off. */
  async computeTargets(): Promise<ComputePickerOption[]> {
    const hook = this.opts.compute?.();
    if (!hook || !hook.isEnabled()) {
      return [{ targetId: 'local', kind: 'local', displayName: 'Local ComfyUI', isStandIn: false, available: true }];
    }
    return hook.listTargets();
  }

  /**
   * Builds a single-use owner-approval lease preview for running a Creative Studio recipe on ephemeral compute.
   * Refuses fail-closed when `LATTICE_NATIVE_COMPUTE` is OFF, paused, or shutting down.
   */
  async previewCompute(raw: unknown): Promise<ComputeLeasePreview> {
    const host = this.host();
    if (host.closing()) throw coded('Lattice Aspect is shutting down; nothing new starts.', 'UNAVAILABLE');
    const held = host.pause?.holding();
    if (held) throw coded(`${held} Nothing was started.`, 'PAUSED');
    const hook = this.opts.compute?.();
    if (!hook || !hook.isEnabled()) {
      throw coded('Rented computers are turned off on this PC (LATTICE_NATIVE_COMPUTE).', 'UNAVAILABLE');
    }
    const b = PLAIN(raw) ? raw : {};
    const recipe = this.recipeOf(b.recipe ?? b.recipeId);
    if (!recipe) throw coded('Choose a model.', 'BAD_REQUEST');
    const driverId = typeof b.driverId === 'string' && b.driverId.trim()
      ? b.driverId.trim()
      : typeof b.targetId === 'string' && b.targetId.startsWith('compute:')
        ? b.targetId.slice('compute:'.length).trim()
        : '';
    if (!driverId) throw coded('Choose an ephemeral compute driver.', 'BAD_REQUEST');
    const ttlSeconds = Number(b.ttlSeconds ?? 300);
    const budgetCapUsd = Number(b.budgetCapUsd ?? 1);
    const mountAllowlist = Array.isArray(b.mountAllowlist) ? b.mountAllowlist.map(String) : undefined;
    const specObj = PLAIN(b.spec) ? b.spec : undefined;
    try {
      return await hook.previewGenerationCompute({
        driverId,
        recipeId: recipe.id,
        ttlSeconds,
        budgetCapUsd,
        ...(mountAllowlist ? { mountAllowlist } : {}),
        ...(typeof b.projectId === 'string' && b.projectId.trim() ? { projectId: b.projectId.trim() } : {}),
        ...(typeof b.image === 'string' && b.image.trim() ? { image: b.image.trim() } : {}),
        ...(typeof b.machineType === 'string' && b.machineType.trim() ? { machineType: b.machineType.trim() } : {}),
        ...(typeof b.workloadTarget === 'string' && b.workloadTarget.trim() ? { workloadTarget: b.workloadTarget.trim() } : {}),
        ...(specObj ? { spec: specObj } : {}),
      });
    } catch (err) {
      throw mapComputeError(err);
    }
  }

  private host() { return this.opts.host; }
  private gen() { return this.opts.generate; }
  /** The runs this Studio is about: the gallery's, or those made for someone else (guests.ts). */
  private runs() { return this.opts.guest ? this.gen().guestRuns() : this.gen().studioRuns(); }
  private iso(at = this.host().now()) { return new Date(at).toISOString(); }

  /** Whether every file of a candidate recipe is already present (in ComfyUI's last listing, or on disk before it runs). */
  private hasFiles(candidate: Recipe): boolean {
    const there = this.host().folders?.() ?? this.listing?.folders;
    if (there) return matchFiles(candidate, there).readiness === 'ready';
    try { return !!this.opts.fetching?.()?.filesHere?.(candidate); } catch { return false; }
  }

  /**
   * The Studio's models: the shipped recipes, then each of the owner's own workflows that saves a picture or a video (its
   * id is "own-" and the workflow's). The report, Create and the files check all read this, and so can anything that lists
   * what Creative Studio can make (agent tools included), with no special case for the owner's own.
   */
  recipes(): Recipe[] {
    const card = this.host().card?.();
    const kinds = this.host().kinds?.();
    const shipped = cardFirst(RECIPES.filter((r) => !kinds || kinds.includes(r.kind === 'video' ? 'video' : 'picture')).map((r) => resolveRecipeForCard(r, card, (c) => this.hasFiles(c))));
    const own = this.host().shippedOnly ? [] : this.gen().ownWorkflows().map((w) => ownRecipe(w)).filter((r): r is Recipe => !!r);
    return [...shipped, ...own];
  }

  /** A model by its id, shipped or own. */
  recipeOf(id: unknown): Recipe | undefined { return typeof id === 'string' ? this.recipes().find((r) => r.id === id) : undefined; }

  // ------------------------------------------------------------------------------------------------ what is shown

  report(): StudioReport {
    const t = this.host().target();
    const comfy = this.comfyLine(t);
    const running = t.kind === 'running' ? this.host().runKey(t.profile) : undefined;
    const recipes = this.recipes().map((r) => this.recipeView(r, t, running));
    const studio = this.runs();
    const results = studio.filter((r) => r.state === 'done' && r.files.some((f) => f.kind !== 'other')).map((r) => this.itemOf(r));
    let current: StudioItem | undefined;
    if (this.attempt) current = this.attemptItem(this.attempt);
    else if (this.last && this.last.id === this.latestId) current = this.last;
    else if (this.latestId) { const r = studio.find((x) => x.id === this.latestId); if (r) current = this.itemOf(r); }
    // one that went on elsewhere while Lattice Aspect was closed
    else { const r = this.host().where && studio.find((x) => x.state === 'running' && x.away && this.host().runKey(x.profile) !== undefined); if (r) current = this.itemOf(r); }
    const fetch = this.opts.fetching?.()?.view() ?? undefined;
    const card = this.host().card?.() ?? undefined;
    const cardNote = card ? undefined : this.host().cardNote?.();
    return { recipes, comfy, ...(card ? { card } : {}), ...(cardNote ? { cardNote } : {}), ...(current ? { current } : {}), results, ...(this.checking ? { checking: true } : {}), ...(fetch ? { fetch } : {}), limits: { keep: STUDIO_KEEP, runLimitMin: RUN_LIMIT_MAX_MIN, pollSec: STUDIO_POLL_MS / 1000 } };
  }

  private comfyLine(t: StudioTarget): StudioComfy {
    if (t.kind === 'none') return { state: 'none', ...(t.why ? { detail: t.why } : {}) };
    if (t.kind === 'new') return { state: 'stopped', newProfile: true };
    const v = this.host().profile(t.profile);
    const h3MemoryPreset = v?.profile.vramHeadroomGiB === H3_HEADROOM_GIB && v.profile.memory.length === H3_MEMORY.length
      && H3_MEMORY.every(option => v.profile.memory.includes(option));
    const base = { profile: t.name, ...(v ? { port: v.profile.port } : {}), ...(h3MemoryPreset ? { h3MemoryPreset: true as const } : {}) };
    if (t.kind === 'running') return { state: 'running', ...base, ...(v?.stats ? { line: comfyWords(v.stats) } : {}) };
    if (t.kind === 'starting') return { state: 'starting', ...base };
    if (t.kind === 'stopping') return { state: 'stopping', ...base };
    const trouble = this.host().trouble?.();
    if (trouble) return { state: 'failed', ...base, detail: trouble };
    return { state: v?.state === 'failed' ? 'failed' : 'stopped', ...base, ...(v?.state === 'failed' && v.detail ? { detail: v.detail } : {}) };
  }

  /** A recipe as the page shows it, with what one press would download when files are missing (fetch.ts plan). */
  private recipeView(r: Recipe, t: StudioTarget, running: string | undefined): RecipeView {
    const v = this.readinessView(r, t, running);
    let plan: RecipeFetchPlan | undefined;
    try { plan = this.opts.fetching?.()?.plan(r, v); } catch { plan = undefined; }
    return plan ? { ...v, fetch: plan } : v;
  }

  private readinessView(r: Recipe, t: StudioTarget, running: string | undefined): RecipeView {
    const { graph: _graph, variants: _variants, ...recipe } = r;
    const base = { recipe, bytes: recipeBytes(r) };
    if (t.kind === 'none') return { ...base, readiness: 'no-comfyui', files: r.files.map((f) => ({ ...f })), missing: [] };
    if (!r.files.length) return { ...base, readiness: 'ready', files: [], missing: [], note: 'It names no model file, so there is none to check.' };
    const l = this.listing;
    const fresh = !!l && !!running && l.key === running;
    // a model added since ComfyUI was asked (an own workflow) is being checked while its lists are asked for
    const lacks = !!l && r.files.some((f) => !((f.via ? viaKey(f.via) : f.folder) in l.folders));
    if (this.checking && (!l || !fresh || lacks)) return { ...base, readiness: 'checking', files: r.files.map((f) => ({ ...f })), missing: [], note: 'Asking ComfyUI which model files it has…' };
    const disk = fresh ? undefined : this.host().folders?.();
    if (disk && !r.own) { const m = matchFiles(r, disk); return { ...base, readiness: m.readiness, files: m.files, missing: m.missing.map((f) => f.name), ...lacksAddons(m.addons), note: `As the files on ${this.host().where?.() ?? 'that computer'} are now.` }; }
    if (!l) {
      // before ComfyUI has listed its files: files Lattice Aspect just downloaded and verified (or finds where ComfyUI reads
      // them) are said plainly, so a newcomer does not hesitate; ComfyUI's own listing still decides once it runs
      let here: 'verified' | 'here' | undefined;
      try { here = this.opts.fetching?.()?.filesHere?.(r); } catch { here = undefined; }
      const note = here ? hereText(here, t.kind === 'running') : t.kind === 'running' ? 'ComfyUI has not said which model files it has yet.' : 'Lattice Aspect asks ComfyUI which model files it has once it runs: Create starts it first.';
      return { ...base, readiness: 'unknown', files: r.files.map((f) => ({ ...f })), missing: [], note, ...(here ? { here } : {}) };
    }
    const m = matchFiles(r, l.folders);
    const said = fresh ? `As ComfyUI listed its model files at ${hhmm(l.at)}.` : `As ComfyUI listed its model files at ${hhmm(l.at)}, the last time it ran.`;
    // Only the current run and this recipe's folders can explain a refusal on its result card.
    const failure = fresh && m.readiness === 'unknown' ? r.files.map((f) => !f.via && l.failures[f.folder]).find(Boolean) : undefined;
    return { ...base, ...(failure ? { fileCheckProblem: failure } : {}), readiness: m.readiness, files: m.files, missing: m.missing.map((f) => f.name), ...lacksAddons(m.addons), note: [said, ...l.notes].join(' ') };
  }

  /** A run of the store as the page draws it, its files looked for on disk. */
  private itemOf(r: MediaRunRecord): StudioItem {
    const warning = r.state === 'running' && this.host().profile(r.profile)?.commitWarning;
    const s = r.studio!, note = r.state === 'running' ? this.gen().noteOf(r.id) : undefined;
    return {
      id: r.id, state: r.state, recipe: s.recipe, recipeName: s.recipeName, kind: s.kind, prompt: s.prompt, values: s.values, shown: s.shown, requestedAt: s.requestedAt,
      ...(s.picture ? { picture: { strength: s.picture.strength, url: '/api/local-media/studio/results/' + r.id + '/picture' } } : {}),
      startedAt: r.startedAt, ...(r.endedAt ? { endedAt: r.endedAt } : {}), ...(r.seconds !== undefined ? { seconds: r.seconds } : {}), profileName: r.profileName,
      ...(warning ? { commitWarning: warning } : {}), ...(note ? { note } : {}),
      ...(r.failure ? { failure: r.failure } : {}), ...(r.detail ? { detail: r.detail } : {}),
      files: r.files.map((f, i) => this.fileView(r, f, i)),
    };
  }

  private fileView(r: MediaRunRecord, f: MediaRunFile, i: number): StudioFileView {
    const out: StudioFileView = { kind: f.kind, filename: f.filename };
    const found = this.onDisk(r, f);
    const where = found.path ?? f.path;
    if (where) { out.path = where; out.folder = path.dirname(where); }
    if ('problem' in found) out.missing = found.problem;
    else if (f.kind !== 'other') out.url = `/api/local-media/studio/results/${encodeURIComponent(r.id)}/file?i=${i}`;
    return out;
  }

  /**
   * Where one of a run's files is on disk, when it is there: the path its install gives it (never the stored one), a plain
   * file, not a link, whose real path is itself and inside that install's output (or temp) folder. Otherwise why not.
   */
  private onDisk(r: MediaRunRecord, f: MediaRunFile): { path: string; size: number } | { problem: string; path?: string } {
    const install = this.host().install(r.install);
    if (!install) return { problem: `The ComfyUI install that made it was removed from Lattice Aspect; the file stays where it was${f.path ? `, at ${f.path}` : ''}.` };
    const p = withPath(f, install).path!;
    const base = path.join(install.root, ...install.mainArg.replace(/\\/g, '/').split('/').slice(0, -1), f.type === 'temp' ? 'temp' : 'output');
    let st: fs.Stats | undefined;
    try { st = fs.lstatSync(p, { throwIfNoEntry: false }); } catch { st = undefined; }
    if (!st) return { problem: 'The file is not there now: it was moved or deleted.', path: p };
    if (!st.isFile() || st.isSymbolicLink()) return { problem: 'That path is not a plain file now, so it is not shown.', path: p };
    let real: string;
    try { real = fs.realpathSync.native(p); } catch { return { problem: 'The file could not be read.', path: p }; }
    if (path.resolve(real).toLowerCase() !== path.resolve(p).toLowerCase() || !isInside(base, real)) return { problem: 'The file is reached through a link, so it is not shown.', path: p };
    return { path: p, size: st.size };
  }

  /**
   * One of a finished result's files on disk, checked as the file route checks it (onDisk), for sharing it to a project
   * (share.ts, 2026-11-23): the first picture or video when no index is named.
   */
  fileOnDisk(id: string, index?: number): { index: number; path: string; size: number; filename: string; kind: 'image' | 'video' } {
    const r = this.runs().find((x) => x.id === id);
    if (!r) throw coded('There is no Creative Studio result with that id.', 'NOT_FOUND');
    if (r.state !== 'done') throw coded('Only a finished picture or video can be shared.', 'CONFLICT');
    const i = index ?? r.files.findIndex((f) => f.kind !== 'other');
    const f = r.files[i];
    if (!f || f.kind === 'other') throw coded('That result has no picture or video to share.', 'NOT_FOUND');
    const found = this.onDisk(r, f);
    if ('problem' in found) throw coded(found.problem, 'NOT_FOUND');
    return { index: i, path: found.path, size: found.size, filename: f.filename, kind: f.kind };
  }

  /** Whether this Studio is getting it ready, or it ended here before ComfyUI had it. */
  /** Create is still getting something ready to send. */
  get preparing(): boolean { return !!this.attempt; }
  holds(id: string): boolean { return this.attempt?.id === id || this.last?.id === id; }

  /** One attempt or run by its id, as the page draws it, or undefined (the agents' media_result, 2026-11-23). */
  item(id: string): StudioItem | undefined {
    if (this.attempt?.id === id) return this.attemptItem(this.attempt);
    if (this.last?.id === id) return this.last;
    const r = this.runs().find((x) => x.id === id);
    return r ? this.itemOf(r) : undefined;
  }

  private attemptItem(a: Attempt): StudioItem {
    const warning = a.profile && this.host().profile(a.profile)?.commitWarning;
    return { ...(warning ? { commitWarning: warning } : {}), id: a.id, state: 'preparing', phase: a.phase, recipe: a.recipe.id, recipeName: a.meta.recipeName, kind: a.recipe.kind, prompt: a.meta.prompt, values: a.values, shown: a.meta.shown, requestedAt: a.meta.requestedAt, profileName: a.profileName, files: [] };
  }

  // ------------------------------------------------------------------------------------------------ Create

  /** Create: { recipe, values, compute? }. Returns at once with the attempt (or the gated ephemeral compute result). */
  async create(raw: unknown, attachedPicture?: PictureBytes, opts?: { ownerApprovalId?: string }): Promise<StudioItem> {
    const host = this.host();
    if (host.closing()) throw coded('Lattice Aspect is shutting down; nothing new starts.', 'UNAVAILABLE');
    const b = PLAIN(raw) ? raw : {};
    if (PLAIN(b.compute) && isEphemeralComputeSelection(b.compute as StudioComputeCreateOption)) {
      return this.createOnCompute(b, b.compute as StudioComputeCreateOption, opts?.ownerApprovalId);
    }
    const recipe = this.recipeOf(b.recipe);
    if (!recipe) throw coded('Choose a model.', 'BAD_REQUEST');
    if (recipe.fit?.status === 'too-large') throw coded(`${recipe.model} does not fit ${this.whose()} graphics card: ${recipe.fit.note} Nothing was started.`, 'CONFLICT');
    const checked = studioValues(recipe, b.values);
    if ('problem' in checked) throw coded(checked.problem, 'BAD_REQUEST');
    if (this.attempt) throw coded(`Creative Studio is already getting ${this.attempt.recipe.model} ready. Wait for it, or cancel it.`, 'CONFLICT');
    const held = host.pause?.holding();
    if (held) throw coded(`${held} Nothing was started.`, 'PAUSED');
    const t = host.target();
    if (t.kind === 'none') throw coded(t.why ?? NO_COMFY_TEXT, 'CONFLICT');
    if (t.kind === 'stopping') throw coded(`${t.name} is stopping. Click Create again in a moment.`, 'CONFLICT');
    if (t.kind === 'running') {
      const busy = this.gen().busyWith(t.profile);
      if (busy) throw coded(`${t.name} is already making ${busy.workflowName}. Wait for it to finish, or ${busy.guest ? 'stop it in Shared projects' : 'cancel it'}.`, 'CONFLICT');
      const l = this.listing, key = host.runKey(t.profile);
      if (l && key && l.key === key) { const m = matchFiles(recipe, l.folders); if (m.readiness === 'missing') throw coded(missingText(recipe, m.missing, m.addons), 'CONFLICT'); }
    }
    const old = comfyTooOld(recipe, host.install((t.kind === 'new' ? t.install : host.profile(t.profile)?.profile.install) ?? '')?.version);
    if (old) throw coded(`${old} Nothing was started.`, 'CONFLICT');
    // known from its disk, so nothing is started (or stopped to make room) for a model that is not there
    const disk = t.kind === 'start' && !recipe.own ? host.folders?.() : undefined, lacks = disk && matchFiles(recipe, disk);
    if (lacks?.readiness === 'missing') throw coded(missingText(recipe, lacks.missing, lacks.addons), 'CONFLICT');
    let source: PictureBytes | undefined;
    const strength = b.strength === undefined ? DEFAULT_PICTURE_STRENGTH : b.strength;
    if (b.picture !== undefined || attachedPicture || b.strength !== undefined) {
      if (!recipe.picture) throw coded('This model does not take a starting picture.', 'BAD_REQUEST');
      if (!validStrength(strength)) throw coded('How much to change must be from 1% to 100%.', 'BAD_REQUEST');
      source = attachedPicture ?? this.resolvePicture(b.picture);
    }
    const values = checked.values;
    const id = this.newId();
    const pc = promptControl(recipe);
    const shown = shownValues(recipe, values);
    if (recipe.fit?.variant) shown.push({ id: 'file_set', label: 'Model files', value: recipe.fit.variant });
    const meta: StudioMeta = { recipe: recipe.id, recipeName: recipe.name, kind: recipe.kind, prompt: pc ? values[pc.id] as string : '', values, shown, requestedAt: this.iso() };
    if (source && validStrength(strength)) {
      meta.recipeName = recipe.model + ' · image to image';
      meta.picture = { name: source.name, strength };
      meta.shown.push({ id: 'strength', label: 'How much to change', value: Math.round(strength * 100) + '%' });
    }
    const a: Attempt = { picture: source, id, recipe, values, meta, phase: t.kind === 'running' ? 'checking' : 'starting', profile: t.kind === 'new' ? '' : t.profile, profileName: t.kind === 'new' ? 'ComfyUI' : t.name };
    this.attempt = a;
    this.latestId = id;
    this.last = undefined;
    if (t.kind === 'start' || t.kind === 'new') {
      try { a.profile = await host.startFor(t, b.start); } catch (error) { if (this.attempt === a) this.attempt = undefined; throw error; }
      a.profileName = host.profile(a.profile)?.profile.name ?? a.profileName;
    }
    void this.drive(a);
    return this.attemptItem(a);
  }

  /**
   * Executes a Creative Studio recipe on an explicitly approved WP-7 ephemeral compute allocation.
   * Strictly fail-closed when `LATTICE_NATIVE_COMPUTE` is OFF or when single-use owner approval is absent/tampered.
   */
  private async createOnCompute(
    b: Record<string, unknown>,
    compute: StudioComputeCreateOption,
    ownerApprovalId?: string,
  ): Promise<StudioItem> {
    const host = this.host();
    const held = host.pause?.holding();
    if (held) throw coded(`${held} Nothing was started.`, 'PAUSED');
    const hook = this.opts.compute?.();
    if (!hook || !hook.isEnabled()) {
      throw coded('Rented computers are turned off on this PC (LATTICE_NATIVE_COMPUTE). Switch to ComfyUI on this PC.', 'UNAVAILABLE');
    }
    const recipe = this.recipeOf(b.recipe);
    if (!recipe) throw coded('Choose a model.', 'BAD_REQUEST');
    const checked = studioValues(recipe, b.values);
    if ('problem' in checked) throw coded(checked.problem, 'BAD_REQUEST');

    const values = checked.values;
    const id = this.newId();
    const pc = promptControl(recipe);
    const promptText = pc ? String(values[pc.id] ?? '') : '';
    const promptSummary = (promptText.trim() || `${recipe.model} generation`).slice(0, 180);
    const shown = shownValues(recipe, values);
    const requestedAt = this.iso();
    const startedMs = host.now();

    const driverId = typeof compute.driverId === 'string' && compute.driverId.trim()
      ? compute.driverId.trim()
      : typeof compute.targetId === 'string' && compute.targetId.startsWith('compute:')
        ? compute.targetId.slice('compute:'.length).trim()
        : undefined;
    const operationId = `op_studio_${id}`;
    const computeSpec = PLAIN(compute.spec) ? compute.spec : undefined;

    try {
      const result = await hook.provisionAndRunRecipe({
        operationId,
        recipeId: recipe.id,
        promptSummary,
        ...(typeof compute.allocationId === 'string' && compute.allocationId.trim() ? { allocationId: compute.allocationId.trim() } : {}),
        ...(driverId ? { driverId } : {}),
        ...(compute.ttlSeconds !== undefined ? { ttlSeconds: Number(compute.ttlSeconds) } : {}),
        ...(compute.budgetCapUsd !== undefined ? { budgetCapUsd: Number(compute.budgetCapUsd) } : {}),
        ...(Array.isArray(compute.mountAllowlist) ? { mountAllowlist: compute.mountAllowlist.map(String) } : {}),
        ...(typeof compute.projectId === 'string' && compute.projectId.trim() ? { projectId: compute.projectId.trim() } : {}),
        ...(typeof compute.image === 'string' && compute.image.trim() ? { image: compute.image.trim() } : {}),
        ...(typeof compute.machineType === 'string' && compute.machineType.trim() ? { machineType: compute.machineType.trim() } : {}),
        ...(typeof compute.workloadTarget === 'string' && compute.workloadTarget.trim() ? { workloadTarget: compute.workloadTarget.trim() } : {}),
        ...(computeSpec ? { spec: computeSpec } : {}),
        ...(ownerApprovalId ? { ownerApprovalId } : {}),
        ...(typeof compute.approvalProposalToken === 'string' && compute.approvalProposalToken.trim()
          ? { approvalProposalToken: compute.approvalProposalToken.trim() }
          : {}),
        ...(compute.autoStopAfterRun === true ? { autoStopAfterRun: true } : {}),
      });

      const endedAt = this.iso();
      const succeeded = result.job.exitCode === 0;
      const cleanupUncertain = result.allocation.state === 'cleanup_uncertain';
      const completionLabel = result.resultKind === 'validation_workload'
        ? 'Validation workload completed (verified manifest — not GPU image/video generation)'
        : 'Practice run finished';
      const computeDescriptor = {
        capabilityScope: result.descriptor.capabilityScope,
        isStandIn: result.descriptor.isStandIn,
        executionMode: result.descriptor.executionMode,
        billingBasis: result.descriptor.billingBasis,
        label: result.descriptor.label,
        ...(result.descriptor.expectedOutputPath ? { expectedOutputPath: result.descriptor.expectedOutputPath } : {}),
      };
      const item: StudioItem = {
        id,
        state: succeeded ? 'done' : 'failed',
        recipe: recipe.id,
        recipeName: recipe.name,
        kind: recipe.kind,
        prompt: promptText,
        values,
        shown,
        requestedAt,
        startedAt: requestedAt,
        endedAt,
        seconds: Math.max(0, Math.round((host.now() - startedMs) / 1000)),
        profileName: `Ephemeral Compute (${result.allocation.driverId})`,
        ...(succeeded ? {} : { failure: `Compute job exited with code ${result.job.exitCode}: ${result.job.summary}` }),
        detail: cleanupUncertain
          ? `${completionLabel} on ${result.allocation.driverId}, but teardown could not be confirmed (cleanup_uncertain). Retry cleanup in Ephemeral Compute.`
          : succeeded
            ? `${completionLabel} on ${result.allocation.driverId} (${result.displayState}) with ${result.artifacts.length} verified ${result.artifacts.length === 1 ? 'artifact' : 'artifacts'}.`
            : `Compute workload exited with code ${result.job.exitCode} on ${result.allocation.driverId} (${result.displayState}).`,
        files: result.artifacts.map((art) => ({
          kind: art.record.mediaType.startsWith('image/') ? 'image' : art.record.mediaType.startsWith('video/') ? 'video' : 'other',
          filename: path.basename(art.record.relativePath),
          path: art.record.relativePath,
        })),
        compute: {
          allocationId: result.allocation.id,
          driverId: result.allocation.driverId,
          operationId,
          allocationState: result.allocation.state,
          displayState: result.displayState,
          provisionedNewAllocation: result.provisionedNewAllocation,
          exitCode: result.job.exitCode,
          summary: succeeded ? `${completionLabel} — ${result.job.summary}` : result.job.summary,
          accruedUsd: result.metering.accruedUsd,
          budgetCapUsd: result.metering.budgetCapUsd,
          resultKind: result.resultKind,
          computeDescriptor,
          ...(result.verifiedOutput ? {
            verifiedOutputPath: result.verifiedOutput.relativePath,
            verifiedOutputSha256: result.verifiedOutput.sha256,
          } : {}),
          artifacts: result.artifacts.map((art) => ({
            id: art.record.id,
            relativePath: art.record.relativePath,
            sha256: art.record.sha256,
            sizeBytes: art.record.sizeBytes,
            mediaType: art.record.mediaType,
            verified: true as const,
          })),
        },
      };
      this.latestId = id;
      this.last = item;
      return item;
    } catch (err) {
      throw mapComputeError(err);
    }
  }

  private resolvePicture(raw: unknown): PictureBytes {
    if (!PLAIN(raw)) throw coded('Choose a starting picture first.', 'BAD_REQUEST');
    const keys = Object.keys(raw);
    if (keys.length === 1 && 'bytes' in raw) return pickedPicture(raw.bytes);
    if (keys.length === 1 && typeof raw.reuse === 'string' && MEDIA_ID.test(raw.reuse)) return this.savedPicture(raw.reuse);
    if (keys.every(k => k === 'result' || k === 'index') && typeof raw.result === 'string' && MEDIA_ID.test(raw.result)) {
      if (raw.index !== undefined && (!Number.isSafeInteger(raw.index) || Number(raw.index) < 0)) throw coded('Choose a picture from the gallery.', 'BAD_REQUEST');
      const run = this.runs().find(r => r.id === raw.result);
      const index = (raw.index as number | undefined) ?? run?.files.findIndex(f => f.kind === 'image');
      const f = this.fileOnDisk(raw.result, index);
      if (f.kind !== 'image') throw coded('Choose a picture from the gallery.', 'BAD_REQUEST');
      return readPicture(path.dirname(f.path), f.path);
    }
    throw coded('Choose a picture file or a picture from the gallery.', 'BAD_REQUEST');
  }

  savedPicture(id: string): PictureBytes {
    const run = this.runs().find(r => r.id === id && r.state === 'done');
    const name = run?.studio?.picture?.name;
    const install = run && this.host().install(run.install);
    if (!validPictureName(name) || !install) throw coded('The original starting picture is unavailable.', 'NOT_FOUND');
    const folder = path.resolve(install.root, path.dirname(install.mainArg), 'input', PICTURE_FOLDER);
    const found = readPicture(folder, path.join(folder, name));
    if (found.name !== name) throw coded('The original starting picture changed on disk.', 'CONFLICT');
    return found;
  }

  private whose(): string { const w = this.host().where?.(); return w ? `${w}’s` : 'this PC\'s'; }
  private newId(): string {
    const taken = (x: string) => this.runs().some((r) => r.id === x) || this.last?.id === x;
    let id = randomBytes(4).toString('hex');
    while (taken(id)) id = randomBytes(4).toString('hex');
    return id;
  }

  /** The attempt's steps, in the background: ComfyUI answering, its files, then the run. */
  private async drive(a: Attempt): Promise<void> {
    const host = this.host();
    const gone = () => a.cancelled || this.attempt !== a;
    try {
      if (a.phase === 'starting') {
        await host.settled(a.profile);
        if (gone()) return;
        if (typeof host.server(a.profile) !== 'object') return this.end(a, 'failed', { failure: host.profile(a.profile)?.detail ?? host.trouble?.() ?? `${a.profileName} did not start.` });
        a.phase = 'checking';
      }
      const before = host.server(a.profile);
      // a computer someone shared checks its own files when it takes the job
      const listing = typeof before === 'object' && before.away?.job ? undefined : await this.listingFor(a.profile);
      if (gone()) return;
      // F3 + F2: re-resolve against the live ComfyUI card and its actual file listing once ComfyUI has started
      const liveRecipe = this.recipeOf(a.recipe.id);
      if (liveRecipe) {
        if (liveRecipe.fit?.status === 'too-large') return this.end(a, 'failed', { failure: `${liveRecipe.model} does not fit ${this.whose()} graphics card: ${liveRecipe.fit.note} Nothing was sent.` });
        a.recipe = liveRecipe;
        a.meta.shown = a.meta.shown.filter((s) => s.id !== 'file_set');
        if (liveRecipe.fit?.variant) a.meta.shown.push({ id: 'file_set', label: 'Model files', value: liveRecipe.fit.variant });
      }
      const m = listing ? matchFiles(a.recipe, listing.folders) : undefined;
      if (m?.readiness === 'missing') return this.end(a, 'failed', { failure: missingText(a.recipe, m.missing, m.addons) });
      const srv = host.server(a.profile);
      if (typeof srv !== 'object') return this.end(a, 'failed', { failure: `${a.profileName} stopped before the run was sent.` });
      const key = host.runKey(a.profile);
      if (srv.away && a.picture) keepPicture(srv.install.root, a.picture);
      const strength = a.meta.picture?.strength, job = srv.away?.job;
      const picture = a.picture && a.meta.picture ? { name: job ? a.picture.name : await uploadPicture(srv.port, a.picture, path.resolve(srv.install.root, path.dirname(srv.install.mainArg), 'input')), strength: strength! } : undefined;
      if (gone()) return;
      const { graph, settings } = recipeGraph(a.recipe, a.values, m?.found, picture);
      if (key !== host.runKey(a.profile) || typeof host.server(a.profile) !== 'object') return this.end(a, 'failed', { failure: `${a.profileName} stopped before the run was sent.` });
      const guest = this.opts.guest?.();
      // from here the run store has it under the same id (it is registered before the first wait)
      a.phase = 'sending';
      this.attempt = undefined;
      await this.gen().startPrepared({ id: a.id, profile: a.profile, graph, settings, workflow: a.recipe.id, workflowName: guest ? `${a.meta.recipeName} for ${guest}` : a.meta.recipeName, studio: a.meta, limitMin: RUN_LIMIT_MAX_MIN, ...(guest ? { guest } : {}), ...(job ? { job: { recipe: a.recipe.id, values: a.values, ...(a.picture ? { picture: a.picture.bytes.toString('base64'), strength } : {}) } } : {}) });
    } catch (error) {
      if (!a.cancelled && !this.runs().some((r) => r.id === a.id)) this.end(a, 'failed', { failure: (error as Error).message });
    }
  }

  /** An attempt that ended before ComfyUI had it. */
  private end(a: Attempt, state: 'failed' | 'stopped', more: { failure?: string; detail?: string }): void {
    if (this.attempt === a) this.attempt = undefined;
    const now = this.host().now();
    const item: StudioItem = { ...this.attemptItem(a), commitWarning: undefined, state, endedAt: this.iso(now), seconds: Math.max(0, Math.round((now - Date.parse(a.meta.requestedAt)) / 1000)), ...more };
    delete item.phase;
    if (this.latestId === a.id) this.last = item;
  }

  /** Cancel: an attempt not yet sent ends here; a run ComfyUI has is interrupted as the Generate tab's Cancel does. */
  async cancel(id: string): Promise<StudioItem> {
    const a = this.attempt;
    if (a && a.id === id) {
      a.cancelled = true;
      this.end(a, 'stopped', { detail: a.phase === 'starting' ? 'Cancelled while ComfyUI was starting. ComfyUI keeps starting, so the next one begins sooner; ' + (this.host().where ? 'you can stop it in Local models, Other computers.' : 'Stop on the Servers tab ends it.') : 'Cancelled before ComfyUI had it.' });
      return this.last ?? this.attemptItem(a);
    }
    const r = this.runs().find((x) => x.id === id);
    if (!r) throw coded(this.last?.id === id ? 'That one has already ended, so there is nothing to cancel.' : 'There is no Creative Studio run with that id.', this.last?.id === id ? 'CONFLICT' : 'NOT_FOUND');
    await this.gen().cancel(id);
    return this.itemOf(r);
  }

  /** Remove from the gallery: the record only; the file stays on disk. */
  remove(id: string): { removed: string; kept?: string } {
    if (this.last?.id === id) { this.last = undefined; return { removed: id }; }
    const r = this.runs().find((x) => x.id === id);
    if (!r) throw coded('There is no Creative Studio result with that id.', 'NOT_FOUND');
    const kept = r.files.map((f) => this.onDisk(r, f)).find((x) => 'path' in x && !('problem' in x)) as { path: string } | undefined;
    this.gen().removeRun(id);
    return { removed: id, ...(kept ? { kept: kept.path } : {}) };
  }

  /** What was made for someone else, gone from this PC: its files, its starting picture (unless a result kept here has it) and its record. */
  wipe(id: string): void {
    if (!this.opts.guest) return;
    const r = this.runs().find((x) => x.id === id), install = r && this.host().install(r.install);
    if (this.last?.id === id) this.last = undefined;
    if (!r || this.gen().inFlight(id)) return;
    for (const f of r.files) { const at = this.onDisk(r, f); if (!('problem' in at)) { try { fs.rmSync(at.path); if (r.away) fs.rmdirSync(path.dirname(at.path)); } catch { /* in use: it is tried again with the next start */ } } }
    const name = r.studio?.picture?.name;
    if (install && validPictureName(name) && ![...this.gen().studioRuns(), ...this.gen().guestRuns()].some((x) => x.id !== id && x.studio?.picture?.name === name)) {
      const folder = path.resolve(install.root, path.dirname(install.mainArg), 'input', PICTURE_FOLDER), file = path.join(folder, name);
      try { if (fs.lstatSync(file, { throwIfNoEntry: false })?.isFile() && path.relative(path.resolve(file), fs.realpathSync.native(file)) === '') fs.rmSync(file); } catch { /* the same */ }
    }
    this.gen().removeRun(id);
  }

  // ------------------------------------------------------------------------------------------------ the model files

  /**
   * A model file Lattice Aspect downloaded and verified into a folder this ComfyUI reads (fetch.ts): it joins the kept
   * listing at once, so a recipe that waited only for it turns ready with no reload; a ComfyUI that runs is asked again after.
   */
  filesAdded(folder: ModelFolder, name: string): void {
    const list = this.listing?.folders[folder];
    if (Array.isArray(list) && !list.includes(name)) list.push(name);
  }

  /** The same for an add-on put in place (addon.ts): ComfyUI has it when it next starts, and is asked then. */
  addonAdded(id: string): void {
    const key = addonKey({ id });
    if (Array.isArray(this.listing?.folders[key])) this.listing!.folders[key] = [id];
  }

  /** A ComfyUI of ours answered: ask it which model files it has (once for that run). */
  serverUp(profile: string): void { if (this.host().shippedOnly) return; void this.listingFor(profile).catch(() => undefined); }

  /** An own workflow was added, changed or removed: while ComfyUI runs, it is asked for what the models need now (a
   * listing that already holds it is kept). */
  workflowsChanged(): void {
    const t = this.host().target();
    if (t.kind === 'running') void this.listingFor(t.profile).catch(() => undefined);
  }

  /** Check again: ask the ComfyUI that runs which model files it has now. */
  async check(): Promise<StudioReport> {
    const t = this.host().target();
    if (t.kind !== 'running') throw coded('ComfyUI is not running; Lattice Aspect asks it which model files it has once it starts (Create starts it).', 'CONFLICT');
    const srv = this.host().server(t.profile);
    if (!(typeof srv === 'object' && srv.away?.job)) await this.listingFor(t.profile, true);
    return this.report();
  }

  /** What the profile's running ComfyUI lists, kept for that run of it. */
  async listingFor(profile: string, force = false): Promise<Listing | undefined> {
    const key = this.host().runKey(profile);
    if (!key) return undefined;
    const recipes = this.recipes(), needs = needsOf(recipes);
    if (!force && this.listing?.key === key && this.listing.needs === needs) return this.listing;
    if (this.checking?.key === key && this.checking.needs === needs) return this.checking.promise;
    const srv = this.host().server(profile);
    if (typeof srv !== 'object') return undefined;
    const promise = this.ask(profile, reachOf(srv), recipes).then((l) => {
      const listing: Listing = { key, needs, profile, at: this.host().now(), ...l };
      // A workflow change can start a second check on the very same server run.
      // The older caller still gets its answer, but only the latest request owns the cache.
      if (this.checking?.promise === promise && this.host().runKey(profile) === key) this.listing = listing;
      return listing;
    }).finally(() => { if (this.checking?.promise === promise) this.checking = undefined; });
    this.checking = { key, needs, promise };
    return promise;
  }

  /**
   * Each folder a shipped recipe needs, from GET /models/<folder>; a ComfyUI without that route answers through its loaders'
   * lists. Each own workflow's files, from the list its own loader offers: GET /object_info/<class> once per loader class.
   * A folder only an add-on reads (DISK_FOLDERS) is looked at on this PC's disk; an add-on is there when ComfyUI has its node.
   */
  private async ask(profile: string, port: Reach, recipes: readonly Recipe[]): Promise<ModelLists> {
    const ms = this.opts.modelsMs ?? MODELS_MS;
    const folders: FolderListing = {}, notes: string[] = [], failures: ModelLists['failures'] = {};
    const shipped = recipes.filter((r) => !r.own);
    const needed = [...new Set(shipped.flatMap((r) => r.files.filter((f) => !f.via).map((f) => f.folder)))] as ModelFolder[];
    await this.askLoaders(port, recipes, folders, notes, ms);
    for (const a of new Map(shipped.flatMap((r) => r.addons ?? []).map((a) => [a.id, a])).values()) {
      const o = await loopback(port, `/object_info/${encodeURIComponent(a.node)}`, 'GET', undefined, ms, MODELS_MAX);
      const said = !('error' in o) && (o.status === 404 || (o.status === 200 && PLAIN(o.json)));
      folders[addonKey(a)] = !said ? null : o.status === 200 && PLAIN((o.json as Record<string, unknown>)[a.node]) ? [a.id] : [];
      if (!said) notes.push(`ComfyUI did not say whether it has the add-on ${a.name}.`);
    }
    for (const folder of needed) {
      if (DISK_FOLDERS.includes(folder)) { folders[folder] = this.host().namesOnDisk?.(profile, folder) ?? null; continue; }
      const a = await loopback(port, `/models/${folder}`, 'GET', undefined, ms, MODELS_MAX);
      if (!('error' in a) && a.status === 200 && Array.isArray(a.json)) { folders[folder] = a.json.filter(listedName).slice(0, NAMES_MAX); continue; }
      if (!('error' in a) && a.status === 404) {
        // an older ComfyUI: each loader that names a file of this folder lists what it can load
        const names = new Set<string>();
        let said = false;
        for (const r of shipped) for (const f of r.files.filter((x) => x.folder === folder && !x.via)) for (const at of f.at) {
          const classType = r.graph[at.node]?.class_type;
          if (!classType) continue;
          const o = await loopback(port, `/object_info/${encodeURIComponent(classType)}`, 'GET', undefined, ms, MODELS_MAX);
          const list = 'error' in o || o.status !== 200 ? undefined : objectInfoList(o.json, classType, at.input);
          if (list) { said = true; for (const n of list.slice(0, NAMES_MAX)) names.add(n); }
        }
        folders[folder] = said ? [...names] : null;
        if (!said) {
          failures[folder] = `ComfyUI did not list its ${folder} folder.`;
          notes.push(failures[folder]);
        }
        continue;
      }
      folders[folder] = null;
      // Result cards can appear in a conversation. Never copy an arbitrary error or response there.
      const why = 'error' in a ? (/^no answer within \d+ s$/.test(a.error) ? a.error : 'request failed')
        : a.status === 200 ? 'unexpected reply' : `HTTP ${a.status}`;
      failures[folder] = `ComfyUI did not list its ${folder} folder (${why}).`;
      notes.push(failures[folder]);
    }
    return { folders, notes, failures };
  }

  /**
   * The lists the own workflows' loaders offer, kept under viaKey: one GET /object_info/<class> per loader class (at most 40).
   * A class ComfyUI does not have now leaves its files unknown, with a note; an input that offers no list (ComfyUI takes any
   * name there) counts as having the name the workflow gives.
   */
  private async askLoaders(port: Reach, recipes: readonly Recipe[], folders: FolderListing, notes: string[], ms: number): Promise<void> {
    const byClass = new Map<string, Map<string, Set<string>>>();
    for (const r of recipes) for (const f of r.files) {
      if (!f.via) continue;
      const inputs = byClass.get(f.via.classType) ?? new Map<string, Set<string>>();
      inputs.set(f.via.input, (inputs.get(f.via.input) ?? new Set<string>()).add(f.name));
      byClass.set(f.via.classType, inputs);
    }
    for (const [classType, inputs] of [...byClass].slice(0, LOADER_CLASSES_MAX)) {
      const o = await loopback(port, `/object_info/${encodeURIComponent(classType)}`, 'GET', undefined, ms, MODELS_MAX);
      const node = !('error' in o) && o.status === 200 && PLAIN(o.json) ? o.json[classType] : undefined;
      if (!PLAIN(node)) {
        for (const input of inputs.keys()) folders[viaKey({ classType, input })] = null;
        notes.push('error' in o || o.status !== 200 ? `ComfyUI did not say what its ${classType} node lists (${'error' in o ? o.error : `HTTP ${o.status}`}).` : `ComfyUI does not have the ${classType} node now, so a workflow that uses it cannot run.`);
        continue;
      }
      for (const [input, names] of inputs) folders[viaKey({ classType, input })] = objectInfoList({ [classType]: node }, classType, input)?.slice(0, NAMES_MAX) ?? [...names];
    }
  }

  // ------------------------------------------------------------------------------------------------ a result's file

  /** One file of a Studio result, read from disk (see onDisk), at most 512 MB, with a single Range honoured. */
  async file(id: string, index: unknown, range?: string): Promise<Response> {
    const r = this.runs().find((x) => x.id === id);
    if (!r) throw coded('There is no Creative Studio result with that id.', 'NOT_FOUND');
    const i = typeof index === 'string' && /^\d{1,3}$/.test(index) ? Number(index) : NaN;
    const f = r.files[i];
    if (!f || f.kind === 'other') throw coded('That result has no such file.', 'NOT_FOUND');
    const found = this.onDisk(r, f);
    if ('problem' in found) throw coded(`${found.problem}${found.path ? ` It was at ${found.path}.` : ''}`, 'NOT_FOUND');
    if (found.size > VIEW_MAX_BYTES) throw coded(`The file is larger than ${Math.round(VIEW_MAX_BYTES / 1024 / 1024)} MB, the most shown here; it is at ${found.path}.`, 'TOO_LARGE');
    const type = f.kind === 'image' ? imageType(f.filename) : videoType(f.filename);
    const headers = new Headers({ 'Content-Type': type, 'Content-Disposition': disposition('inline', f.filename), 'Content-Security-Policy': "default-src 'none'; sandbox", 'Accept-Ranges': 'bytes', 'Cache-Control': 'private, max-age=600' });
    const want = rangeOf(range, found.size);
    if (want === 'unsatisfiable') { headers.set('Content-Range', `bytes */${found.size}`); return new Response(null, { status: 416, headers }); }
    const start = want?.start ?? 0, end = want?.end ?? found.size - 1;
    headers.set('Content-Length', String(found.size ? end - start + 1 : 0));
    if (want) headers.set('Content-Range', `bytes ${start}-${end}/${found.size}`);
    const body = found.size ? Readable.toWeb(fs.createReadStream(found.path, { start, end })) as unknown as ReadableStream<Uint8Array> : null;
    return new Response(body, { status: want ? 206 : 200, headers });
  }

  /** At quit: an attempt not yet sent ends with the app (a run ComfyUI has is ended by the run store). */
  shutdown(): void {
    if (this.attempt) { this.attempt.cancelled = true; this.end(this.attempt, 'failed', { failure: 'Lattice Aspect quit before it was sent.' }); }
  }
}

/** One byte range of `bytes=a-b`, `bytes=a-` or `bytes=-n`; anything else is the whole file; past the end is unsatisfiable. */
export function rangeOf(h: string | undefined, size: number): { start: number; end: number } | 'unsatisfiable' | undefined {
  const m = h ? /^bytes=(\d{0,15})-(\d{0,15})$/.exec(h.trim()) : null;
  if (!m || (!m[1] && !m[2])) return undefined;
  let start: number, end: number;
  if (!m[1]) { start = Math.max(0, size - Number(m[2])); end = size - 1; } else { start = Number(m[1]); end = m[2] ? Math.min(Number(m[2]), size - 1) : size - 1; }
  if (!size || start >= size || start > end) return 'unsatisfiable';
  return { start, end };
}

function isEphemeralComputeSelection(opt: StudioComputeCreateOption): boolean {
  if (typeof opt.allocationId === 'string' && opt.allocationId.trim().length > 0) return true;
  if (typeof opt.driverId === 'string' && opt.driverId.trim().length > 0) return true;
  if (typeof opt.targetId === 'string' && opt.targetId.trim().length > 0 && opt.targetId.trim() !== 'local') return true;
  return false;
}

function mapComputeError(err: unknown): Error {
  if (err instanceof ComputeConsumerArtifactError) {
    return coded(err.message, 'ARTIFACT_VERIFICATION_FAILED');
  }
  if (err instanceof ComputeAllocationError) {
    if (err.code === 'OWNER_APPROVAL_REQUIRED' || err.code === 'OWNER_APPROVAL_DENIED' || err.code === 'AMBIENT_CREDENTIALS_FORBIDDEN') {
      return coded(err.message, 'FORBIDDEN');
    }
    if (err.code === 'NOT_FOUND' || err.code === 'PROVIDER_NOT_FOUND') {
      return coded(err.message, 'NOT_FOUND');
    }
    if (err.code === 'PROVIDER_UNAVAILABLE') {
      return coded(err.message, 'UNAVAILABLE');
    }
    if (err.code === 'INVALID_STATE' || err.code === 'ALLOCATION_EXPIRED') {
      return coded(err.message, 'CONFLICT');
    }
    return coded(err.message, 'BAD_REQUEST');
  }
  return err instanceof Error ? err : new Error(String(err));
}

