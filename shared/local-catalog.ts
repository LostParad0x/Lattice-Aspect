import type { BackendKind } from './local-backends.js';
import { KV_BYTES, gib, type GpuFact, type HardwareProfile } from './local-hardware.js';
import { argProblem, argsProblem } from './local-profiles.js';
import { LOCAL_ENDPOINT_ID } from './local-runtimes.js';

/**
 * The local models catalog (cockpit plan C1, 2026-11-21; docs/LOCAL-COCKPIT-PLAN-2026-11-21.md, docs/LOCAL-MODELS.md §14):
 * our own format, data only. Three kinds of record: engines (a native build or a container image), models (a Hugging Face
 * repository at a pinned revision, with its files, sizes and hashes) and profiles (an engine and a model to settings, with
 * what was measured, on what, when and by whom). Shipped entries (server/local/catalog-shipped.ts) and the user's own JSON
 * files (data/local-catalog/*.json) both go through validateCatalogFile, are merged by linkCatalog and matched against the
 * PC's hardware reading by matchHardware. The catalog installs, downloads and starts nothing: later packages read it.
 *
 * The owner's own builds (cockpit plan C6, 2026-11-22; docs/LOCAL-MODELS.md §18): an engine may be linked to an endpoint
 * The owner already starts through their own settings (never shipped, and never how it starts), a model may be one whose
 * files are on this PC already (never fetched), and a measured block may be figures recorded in a report, each speed row
 * with the figure it has and where the figures come from.
 *
 * Starter models (2026-11-22; docs/LOCAL-MODELS.md §21): a profile's measured block may be a list of runs (the same model
 * measured on more than one card), each run may name its card by PCI ids, and a profile may carry reported runs: figures
 * taken from a named published benchmark, always shown as an estimate and never as measured here. A shipped profile needs
 * at least one measured run or one reported run. profileRuns and bestRunFor are what the page and the walk read them by.
 *
 * Strict and total: validation never throws. A bad entry is dropped with a plain sentence naming it, and the rest of its
 * file stands. Fields this build does not know are ignored, never errors, and never carried. Every argument and every
 * environment value goes through the launch profiles' own checks (argProblem): no shell characters, no shell programs.
 *
 * Pure: the service and the page both use it.
 */

export const CATALOG_VERSION = 1;
export type CatalogOrigin = 'shipped' | 'user';
export type EngineKind = BackendKind | 'comfyui';
/** How an engine reaches the card. 'own': the engine picks (Ollama, Strata). Named apart from local-hardware's AccelRoute,
 * which is a route the hardware reading found. */
export type EngineRoute = 'vulkan' | 'cuda' | 'rocm' | 'cpu' | 'own';
export type CatalogVendor = 'amd' | 'nvidia' | 'intel';

/** What a card must be for an entry to apply. Every field optional; absent means any. */
export interface HardwareMatch {
  vendor?: CatalogVendor;
  /** PCI device ids, lower-case hex like '7551'. */
  deviceIds?: string[];
  minVramGiB?: number;
  /** How many matching cards it needs (1 when a card is asked for and this is absent). */
  cards?: number;
  minRamGiB?: number;
}

export type EngineSource = { kind: 'github-release'; repo: string; asset: string; extraAssets?: string[] } | { kind: 'winget'; packageId: string } | { kind: 'installer-page'; url: string };

export interface CatalogEngine {
  id: string;
  name: string;
  kind: EngineKind;
  homepage: string;
  licence?: string;
  notes?: string[];
  hardware?: HardwareMatch;
  /** Exactly one of native, container and linked. asset: a file name with at most one {tag} placeholder (the release's tag). */
  native?: { route: EngineRoute; binary: string; source: EngineSource };
  /** C6: a server the owner starts through their own settings (local.endpoints[].id); the catalog names it and never says
   * how it starts. Never shipped. */
  linked?: { endpoint: string };
  container?: {
    /** A full reference with a tag or an @sha256: digest. */
    image: string;
    gpu: 'amd-wsl-bridge' | 'nvidia' | 'none';
    /** amd-wsl-bridge only: where this image's runtime looks for the three bridge files (absolute paths inside it). */
    bridge?: { libdxcore: string; librocdxg: string; didsConf: string };
    /** The program and its fixed arguments, such as ['llama-server']. */
    command: string[];
    port?: number;
    env?: Record<string, string>;
    /** What was actually seen working, in words. */
    checked?: string;
  };
}

/** alternate (starter models, 2026-11-22): another form of the model file, such as the same weights without an MTP head;
 * fetched only when asked. */
export type ModelFileRole = 'model' | 'shard' | 'projector' | 'mtp-head' | 'draft' | 'alternate' | 'tokenizer' | 'text-encoder' | 'vae' | 'lora' | 'other';
/** The roles a catalog model's set takes by default, and those it takes only when asked (shared/local-hub.ts catalogSet;
 * kept here so a model's defaultRoles can be checked against them). */
export const SET_DEFAULT_ROLES: readonly ModelFileRole[] = Object.freeze(['model', 'shard', 'mtp-head']);
export const SET_OPTIONAL_ROLES: readonly ModelFileRole[] = Object.freeze(['projector', 'draft', 'alternate']);
export interface CatalogModelFile {
  /** The path inside the repository, forward slashes; for a model already on this PC (source local), a bare file name. */
  path: string;
  role: ModelFileRole;
  bytes: number;
  sha256?: string;
  /** The sub-folder it belongs in for the engine, such as 'diffusion_models'. */
  folder?: string;
}
export type ModelKind = 'text' | 'image' | 'video' | 'embedding' | 'speech';
/** huggingface: a repository at a 40-hex commit. local (C6): the files are on this PC already and nothing is fetched; from
 * says in words where the weights came from. */
export type ModelSource = { kind: 'huggingface'; repo: string; revision: string } | { kind: 'local'; from?: string };
export interface CatalogModel {
  id: string;
  name: string;
  family?: string;
  kind: ModelKind;
  source: ModelSource;
  /** 1 to 64 files; for a local model 0 to 64 (none: kept where the app does not look, such as inside WSL). */
  files: CatalogModelFile[];
  quantization?: string;
  contextTokens?: number;
  licence?: string;
  gated?: boolean;
  /** Starter models: the roles its set takes by default when they are not the usual ones (SET_DEFAULT_ROLES), such as a
   * vision projector that belongs with the model file. Each a set role (default or optional). */
  defaultRoles?: ModelFileRole[];
  notes?: string[];
}

/** The card a run was made on, by its PCI ids: how bestRunFor knows a run was made on a card this PC has (a run's words
 * naming a card are not enough). */
export interface RunCard { vendor: CatalogVendor; deviceId: string }

/** One row of speeds at a prompt length: prefill, decode or both (a report often has one without the other, C6). */
export interface MeasuredSpeed { promptTokens: number; prefillTokPerSec?: number; decodeTokPerSec?: number }
export interface MeasuredRun {
  /** The hardware, in words. */
  on: string;
  /** An ISO date. */
  at: string;
  by: string;
  /** C6: where the figures come from, in words: a report's name and date. */
  source?: string;
  /** The engine's build or the image's digest. */
  build: string;
  loadSeconds?: number;
  servedWindow?: number;
  vramGiB?: number;
  /** Free memory on the card just before the run started, in GiB (N1: lets same-card holds win within 0.1 GiB and scopes spills). */
  freeGiB?: number;
  /** Shared system memory growth observed on a spilled run, in GiB (L9: spill keeps blocking until free >= freeGiB + sharedDeltaGiB). */
  sharedDeltaGiB?: number;
  speeds?: MeasuredSpeed[];
  notes?: string[];
  card?: RunCard;
  /** The run went over the memory of the card it ran on (2026-11-22): part of it spilled into system memory and it ran
   * slowly. Evidence that the window does not fit that card (its PCI ids, needed with it), nor any longer one; never a
   * headline speed, and its vramGiB, when given, is what was in use on the card, not what the model needs. */
  spilled?: boolean;
}

/**
 * Figures from a published benchmark (starter models, 2026-11-22): who published them and where (an https address anyone
 * can open), on what hardware, when, on which build and how. Always shown as an estimate, never as measured here. A run
 * with no address or no speed row is refused: an estimate nobody can check is not shipped or shown.
 */
export interface ReportedRun {
  source: string;
  url: string;
  hardware: string;
  /** An ISO date. */
  at: string;
  build?: string;
  method?: string;
  servedWindow?: number;
  speeds: MeasuredSpeed[];
  notes?: string[];
  card?: RunCard;
}

export type FlashAttention = 'on' | 'off' | 'auto';
export interface ProfileSettings {
  contextTokens?: number;
  gpuLayers?: number;
  kvCacheType?: string;
  flashAttention?: FlashAttention;
  batch?: number;
  ubatch?: number;
  concurrentRequests?: number;
  speculative?: { method: 'none' | 'mtp' | 'draft'; draftTokens?: number };
  projector?: boolean;
  extraArgs?: string[];
}
export interface CatalogProfile {
  id: string;
  name: string;
  /** An engine's id. */
  engine: string;
  /** A model's id. */
  model: string;
  hardware?: HardwareMatch;
  settings: ProfileSettings;
  /** One run, or a list of 1 to 8 (the same model on more than one card); read through measuredRuns. A shipped profile
   * needs a measured run or a reported run; a user's own profile may have neither. */
  measured?: MeasuredRun | MeasuredRun[];
  /** One run, or a list of 1 to 8, from published benchmarks; read through reportedRuns. */
  reported?: ReportedRun | ReportedRun[];
  notes?: string[];
}

export interface Catalog { engines: CatalogEngine[]; models: CatalogModel[]; profiles: CatalogProfile[] }

/** An entry with where it came from: origin, and from: 'shipped' or the user's file name. (Named "from", not "source":
 * a model's source is its repository.) */
export type Placed<T> = T & { origin: CatalogOrigin; from: string };
export interface CatalogView { engines: Placed<CatalogEngine>[]; models: Placed<CatalogModel>[]; profiles: Placed<CatalogProfile>[] }

export interface CatalogFileInfo { name: string; entries: number }
/** What POST /api/local/catalog/files answers: written, or the problems that kept it from being written (then nothing was). */
export interface CatalogFileAdded { name: string; written: boolean; entries: number; problems: string[] }

export interface HardwareVerdict { applies: boolean | null; why: string }
export type Judged<T> = Placed<T> & { verdict: HardwareVerdict };
/** What GET /api/local/catalog answers. Models carry no verdict: whether one fits is the fit estimate's question. */
export interface CatalogReport {
  catalog: { engines: Judged<CatalogEngine>[]; models: Placed<CatalogModel>[]; profiles: Judged<CatalogProfile>[] };
  problems: string[];
  /** Where the user's own catalog files go. */
  folder: string;
  /** C6: the user's own files read (plain files directly in the folder, in name order), each with how many entries it gave
   * (engines, models and profiles that passed validation; 0 for a file that could not be read). */
  files: CatalogFileInfo[];
  /** When the hardware reading the verdicts used was taken; null with no reading (every verdict null then). */
  hardwareAt: string | null;
}

// ------------------------------------------------------------------------------------------------------------ limits

export const CATALOG_LIMITS = Object.freeze({ entriesPerKind: 200, filesPerModel: 64, notes: 10, noteChars: 300, nameChars: 120, args: 40, envVars: 40, deviceIds: 32, speeds: 20, runs: 8 });

const ENGINE_KINDS: Record<EngineKind, true> = { 'llama-cpp': true, ollama: true, 'lm-studio': true, strata: true, vllm: true, openai: true, comfyui: true };
const ROUTES: Record<EngineRoute, true> = { vulkan: true, cuda: true, rocm: true, cpu: true, own: true };
const GPU_MODES = { 'amd-wsl-bridge': true, nvidia: true, none: true } as const;
const VENDORS: Record<CatalogVendor, true> = { amd: true, nvidia: true, intel: true };
const ROLES: Record<ModelFileRole, true> = { model: true, shard: true, projector: true, 'mtp-head': true, draft: true, alternate: true, tokenizer: true, 'text-encoder': true, vae: true, lora: true, other: true };
const MODEL_KINDS: Record<ModelKind, true> = { text: true, image: true, video: true, embedding: true, speech: true };
const FLASH: Record<FlashAttention, true> = { on: true, off: true, auto: true };
const SPEC_METHODS = { none: true, mtp: true, draft: true } as const;

const ID = /^[a-z0-9][a-z0-9._-]{0,63}$/;
const hasControl = (s: string) => { for (let i = 0; i < s.length; i++) { const c = s.charCodeAt(i); if (c < 32 || c === 127) return true; } return false; };
const REPO = /^[A-Za-z0-9][A-Za-z0-9._-]{0,95}\/[A-Za-z0-9][A-Za-z0-9._-]{0,95}$/;
const BARE_FILE = /^[A-Za-z0-9][A-Za-z0-9._+-]{0,199}$/;
const WINGET_ID = /^[A-Za-z0-9][A-Za-z0-9_+-]*(\.[A-Za-z0-9][A-Za-z0-9_+-]*)+$/;
/** A container reference: [registry[:port]/]path[:tag][@sha256:digest], lower-case path components. Conservative. */
const IMAGE = /^(?:[a-z0-9][a-z0-9.-]*(?::[0-9]{1,5})?\/)?[a-z0-9]+(?:(?:[._]|__|-+)[a-z0-9]+)*(?:\/[a-z0-9]+(?:(?:[._]|__|-+)[a-z0-9]+)*)*(?<tag>:[A-Za-z0-9_][A-Za-z0-9_.-]{0,127})?(?<digest>@sha256:[a-f0-9]{64})?$/;
const POSIX_ABS = /^\/[A-Za-z0-9._+/-]{1,299}$/;
const DEVICE_ID = /^[0-9a-f]{4}$/;
const ENV_NAME = /^[A-Z_][A-Z0-9_]{0,63}$/;
/** Mirrors the launcher's environment filter (server/local/servers.ts launcherEnv): a name that looks like a credential, or
 * the app's own. A catalog never carries one. */
const ENV_CREDENTIAL = /KEY|TOKEN|SECRET|PASSWORD|CREDENTIAL|AUTH/i;
const ISO_DATE = /^\d{4}-\d{2}-\d{2}(T\d{2}:\d{2}(:\d{2}(\.\d{1,9})?)?(Z|[+-]\d{2}:\d{2})?)?$/;

// ------------------------------------------------------------------------------------------------------------ checks

/** A refused field: its message names the field; the caller names the entry. */
class Bad extends Error {}
const bad = (message: string): never => { throw new Bad(message); };

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => !!v && typeof v === 'object' && !Array.isArray(v);
const obj = (v: unknown, field: string): Obj => (isObj(v) ? v : bad(`${field} must be an object`));
const quoteText = (v: string) => `"${v.length > 60 ? `${v.slice(0, 60)}…` : v}"`;

function text(v: unknown, field: string, max: number): string {
  if (typeof v !== 'string' || !v.trim()) return bad(`${field} must be some text`);
  if (v.length > max) return bad(`${field} is longer than ${max} characters`);
  if (hasControl(v)) return bad(`${field} has a control character (a line break or tab, say)`);
  return v;
}
const optText = (v: unknown, field: string, max: number) => (v === undefined ? undefined : text(v, field, max));
/** An id may later name a folder (an engine's install), so no ".." and no dot at the end, which Windows drops. */
const id = (v: unknown, field: string): string => (typeof v === 'string' && ID.test(v) && !/\.\.|\.$/.test(v) ? v : bad(`${field} must be lower-case letters, digits, dots, dashes or underscores, starting with a letter or digit, at most 64 characters, with no ".." and no dot at the end`));

function notes(v: unknown, field = 'notes'): string[] | undefined {
  if (v === undefined) return undefined;
  if (!Array.isArray(v) || v.length > CATALOG_LIMITS.notes) return bad(`${field} must be a list of at most ${CATALOG_LIMITS.notes} lines`);
  return v.map((n, i) => text(n, `${field}[${i}]`, CATALOG_LIMITS.noteChars));
}

function httpsUrl(v: unknown, field: string): string {
  const s = text(v, field, 400);
  let u: URL;
  try { u = new URL(s); } catch { return bad(`${field} is not an address`); }
  if (u.protocol !== 'https:') return bad(`${field} must be an https:// address`);
  if (u.username || u.password) return bad(`${field} must not hold a user name or password`);
  return s;
}

/** A repository name as the catalog takes one: "owner/name", letters, digits, dots, dashes and underscores, no "." or ".."
 * part. Hugging Face as a model source (cockpit plan C3, shared/local-hub.ts) uses the same rule. */
export const isRepoName = (v: unknown): v is string => typeof v === 'string' && REPO.test(v) && !v.split('/').some(p => p === '.' || p === '..');
const repo = (v: unknown, field: string): string => (isRepoName(v) ? v : bad(`${field} must be "owner/name" (letters, digits, dots, dashes, underscores)`));
const hex = (v: unknown, field: string, length: number): string => (typeof v === 'string' && new RegExp(`^[0-9a-fA-F]{${length}}$`).test(v) ? v.toLowerCase() : bad(`${field} must be ${length} hexadecimal characters`));

function int(v: unknown, field: string, min: number, max: number): number {
  if (typeof v !== 'number' || !Number.isSafeInteger(v) || v < min || v > max) return bad(`${field} must be a whole number from ${min.toLocaleString('en-US')} to ${max.toLocaleString('en-US')}`);
  return v;
}
const optInt = (v: unknown, field: string, min: number, max: number) => (v === undefined ? undefined : int(v, field, min, max));
function num(v: unknown, field: string, min: number, max: number, above = false): number {
  if (typeof v !== 'number' || !Number.isFinite(v) || (above ? v <= min : v < min) || v > max) return bad(`${field} must be a number ${above ? 'above' : 'from'} ${min} ${above ? 'and at most' : 'to'} ${max}`);
  return v;
}
const optNum = (v: unknown, field: string, min: number, max: number, above = false) => (v === undefined ? undefined : num(v, field, min, max, above));
const optBool = (v: unknown, field: string) => (v === undefined ? undefined : typeof v === 'boolean' ? v : bad(`${field} must be true or false`));
function oneOf<T extends string>(v: unknown, field: string, allowed: Record<T, unknown>): T {
  return typeof v === 'string' && Object.prototype.hasOwnProperty.call(allowed, v) ? v as T : bad(`${field} must be one of: ${Object.keys(allowed).join(', ')}`);
}

/** A path inside a repository or a sub-folder: relative, forward slashes, no "..", no leading slash, no drive. */
function relPath(v: unknown, field: string, max = 400): string {
  const s = text(v, field, max);
  if (s.includes('\\')) return bad(`${field} must use forward slashes`);
  if (s.startsWith('/') || /^[A-Za-z]:/.test(s)) return bad(`${field} must be relative: no leading slash and no drive`);
  if (s.split('/').some(p => p === '' || p === '.' || p === '..')) return bad(`${field} must not have an empty, "." or ".." part`);
  return s;
}

/** A bare file name as the catalog takes one: letters, digits, dots, dashes, underscores and plus, at most 200, no folder.
 * The catalog folder's one writer names files by the same rule (server/local/catalog.ts, C6). */
export const isBareFileName = (v: unknown): v is string => typeof v === 'string' && BARE_FILE.test(v);
const bareFile = (v: unknown, field: string): string => (isBareFileName(v) ? v : bad(`${field} must be a bare file name (letters, digits, dots, dashes, underscores, plus), no folder`));

/** A release asset's name: a bare file name with at most one {tag}, which stands for the release's tag. Zero is allowed
 * because some publishers name their files without the tag (ComfyUI's portable builds). */
function assetName(v: unknown, field: string): string {
  if (typeof v !== 'string') return bad(`${field} must be a file name`);
  const tags = v.split('{tag}').length - 1;
  if (tags > 1) return bad(`${field} may hold {tag} at most once`);
  bareFile(v.replace('{tag}', 'x'), field);
  return v;
}

/** An argument or an environment value, through the launch profiles' own check (shell characters, shell programs, and for
 * llama.cpp the fields a profile owns and the arguments that download). */
function arg(v: unknown, field: string, kind: EngineKind | 'any'): string {
  const p = argProblem(v as string, kind === 'any' || kind === 'comfyui' ? 'openai' : kind);
  return p ? bad(`${field}: ${p}`) : v as string;
}
function args(v: unknown, field: string, min: number): string[] {
  if (!Array.isArray(v) || v.length < min || v.length > CATALOG_LIMITS.args) return bad(`${field} must be a list of ${min ? `${min} to ` : 'at most '}${CATALOG_LIMITS.args} items`);
  return v.map((a, i) => arg(a, `${field}[${i}]`, 'any'));
}

function hardware(v: unknown, field = 'hardware'): HardwareMatch | undefined {
  if (v === undefined) return undefined;
  const h = obj(v, field), out: HardwareMatch = {};
  if (h.vendor !== undefined) out.vendor = oneOf(h.vendor, `${field}.vendor`, VENDORS);
  if (h.deviceIds !== undefined) {
    if (!Array.isArray(h.deviceIds) || !h.deviceIds.length || h.deviceIds.length > CATALOG_LIMITS.deviceIds) bad(`${field}.deviceIds must be a list of 1 to ${CATALOG_LIMITS.deviceIds} PCI device ids`);
    out.deviceIds = (h.deviceIds as unknown[]).map((d, i) => (typeof d === 'string' && DEVICE_ID.test(d.toLowerCase()) ? d.toLowerCase() : bad(`${field}.deviceIds[${i}] must be a PCI device id: four hexadecimal characters, such as 7551`)));
  }
  if (h.minVramGiB !== undefined) out.minVramGiB = num(h.minVramGiB, `${field}.minVramGiB`, 0, 4096, true);
  if (h.cards !== undefined) out.cards = int(h.cards, `${field}.cards`, 1, 16);
  if (h.minRamGiB !== undefined) out.minRamGiB = num(h.minRamGiB, `${field}.minRamGiB`, 0, 65536, true);
  return out;
}

// ------------------------------------------------------------------------------------------------------------ entries

function engineSource(v: unknown): EngineSource {
  const s = obj(v, 'native.source');
  if (s.kind === 'github-release') {
    const extra = s.extraAssets === undefined ? undefined : Array.isArray(s.extraAssets) && s.extraAssets.length <= 10 ? s.extraAssets.map((a, i) => assetName(a, `native.source.extraAssets[${i}]`)) : bad('native.source.extraAssets must be a list of at most 10 file names');
    return { kind: 'github-release', repo: repo(s.repo, 'native.source.repo'), asset: assetName(s.asset, 'native.source.asset'), ...(extra ? { extraAssets: extra } : {}) };
  }
  if (s.kind === 'winget') return { kind: 'winget', packageId: typeof s.packageId === 'string' && s.packageId.length <= 128 && WINGET_ID.test(s.packageId) ? s.packageId : bad('native.source.packageId must be a winget id such as Publisher.Name') };
  if (s.kind === 'installer-page') return { kind: 'installer-page', url: httpsUrl(s.url, 'native.source.url') };
  return bad('native.source.kind must be one of: github-release, winget, installer-page');
}

function engineContainer(v: unknown): NonNullable<CatalogEngine['container']> {
  const c = obj(v, 'container');
  const image = typeof c.image === 'string' && c.image.length <= 400 ? c.image : bad('container.image must be an image reference');
  const m = IMAGE.exec(image);
  if (!m) bad('container.image is not an image reference this catalog takes (lower-case registry, path, then a tag or an @sha256: digest)');
  if (!m!.groups?.tag && !m!.groups?.digest) bad('container.image must carry a tag or an @sha256: digest, so it names one image');
  const gpu = oneOf(c.gpu, 'container.gpu', GPU_MODES);
  let bridge: NonNullable<CatalogEngine['container']>['bridge'];
  if (gpu === 'amd-wsl-bridge') {
    const b = obj(c.bridge, 'container.bridge (needed with amd-wsl-bridge)');
    const place = (p: unknown, f: string) => (typeof p === 'string' && POSIX_ABS.test(p) && !p.split('/').some(x => x === '.' || x === '..') ? p : bad(`container.bridge.${f} must be an absolute path inside the container, such as /usr/lib/x.so, with no ".."`));
    bridge = { libdxcore: place(b.libdxcore, 'libdxcore'), librocdxg: place(b.librocdxg, 'librocdxg'), didsConf: place(b.didsConf, 'didsConf') };
  } else if (c.bridge !== undefined) bad('container.bridge is only for gpu amd-wsl-bridge');
  let env: Record<string, string> | undefined;
  if (c.env !== undefined) {
    const e = obj(c.env, 'container.env'), keys = Object.keys(e);
    if (keys.length > CATALOG_LIMITS.envVars) bad(`container.env has more than ${CATALOG_LIMITS.envVars} variables`);
    env = {};
    for (const k of keys) {
      if (!ENV_NAME.test(k)) bad(`container.env name "${k.slice(0, 60)}" must be upper-case letters, digits and underscores`);
      if (ENV_CREDENTIAL.test(k) || k.startsWith('AGENTIC_OS_')) bad(`container.env name "${k}" looks like a credential or the app's own setting; a catalog never carries one`);
      env[k] = arg(e[k], `container.env.${k}`, 'any');
    }
  }
  const port = optInt(c.port, 'container.port', 1, 65535), checked = optText(c.checked, 'container.checked', CATALOG_LIMITS.noteChars);
  return { image, gpu, ...(bridge ? { bridge } : {}), command: args(c.command, 'container.command', 1), ...(port !== undefined ? { port } : {}), ...(env ? { env } : {}), ...(checked !== undefined ? { checked } : {}) };
}

function engine(e: Obj, origin: CatalogOrigin): CatalogEngine {
  const out: CatalogEngine = { id: id(e.id, 'id'), name: text(e.name, 'name', CATALOG_LIMITS.nameChars), kind: oneOf(e.kind, 'kind', ENGINE_KINDS), homepage: httpsUrl(e.homepage, 'homepage') };
  const licence = optText(e.licence, 'licence', 80), n = notes(e.notes), hw = hardware(e.hardware);
  if (licence !== undefined) out.licence = licence;
  if (n) out.notes = n;
  if (hw) out.hardware = hw;
  if ([e.native, e.container, e.linked].filter(v => v !== undefined).length !== 1) bad('must have exactly one of native, container and linked');
  if (e.native !== undefined) {
    const nv = obj(e.native, 'native');
    out.native = { route: oneOf(nv.route, 'native.route', ROUTES), binary: bareFile(nv.binary, 'native.binary'), source: engineSource(nv.source) };
  } else if (e.container !== undefined) out.container = engineContainer(e.container);
  else {
    // C6: only the endpoint's id; how that server starts stays in the owner's own settings, never in a catalog file
    if (origin === 'shipped') bad('a linked engine names one person\'s own server, so it never ships');
    const l = obj(e.linked, 'linked');
    out.linked = { endpoint: typeof l.endpoint === 'string' && LOCAL_ENDPOINT_ID.test(l.endpoint) ? l.endpoint : bad('linked.endpoint must be an endpoint id from your settings: lower-case letters, digits and dashes, starting with a letter or digit, at most 40 characters') };
  }
  return out;
}

function modelFile(v: unknown, i: number, local: boolean): CatalogModelFile {
  const f = obj(v, `files[${i}]`), out: CatalogModelFile = { path: local ? bareFile(f.path, `files[${i}].path`) : relPath(f.path, `files[${i}].path`), role: oneOf(f.role, `files[${i}].role`, ROLES), bytes: int(f.bytes, `files[${i}].bytes`, 1, Number.MAX_SAFE_INTEGER) };
  if (f.sha256 !== undefined) out.sha256 = hex(f.sha256, `files[${i}].sha256`, 64);
  if (f.folder !== undefined) out.folder = local ? bad(`files[${i}].folder is only for a model fetched from Hugging Face`) : relPath(f.folder, `files[${i}].folder`, 120);
  return out;
}

function modelSource(v: unknown): ModelSource {
  const s = obj(v, 'source');
  if (s.kind === 'huggingface') return { kind: 'huggingface', repo: repo(s.repo, 'source.repo'), revision: hex(s.revision, 'source.revision', 40) };
  if (s.kind === 'local') { const from = optText(s.from, 'source.from', 200); return { kind: 'local', ...(from !== undefined ? { from } : {}) }; }
  return bad('source.kind must be huggingface or local');
}

function model(m: Obj): CatalogModel {
  const source = modelSource(m.source), local = source.kind === 'local', least = local ? 0 : 1;
  if (!Array.isArray(m.files) || m.files.length < least || m.files.length > CATALOG_LIMITS.filesPerModel) bad(`files must be a list of ${least} to ${CATALOG_LIMITS.filesPerModel} files`);
  const files = (m.files as unknown[]).map((f, i) => modelFile(f, i, local)), seen = new Set<string>();
  for (const f of files) { if (seen.has(f.path)) bad(`files lists ${quoteText(f.path)} twice`); seen.add(f.path); }
  const out: CatalogModel = { id: id(m.id, 'id'), name: text(m.name, 'name', CATALOG_LIMITS.nameChars), kind: oneOf(m.kind, 'kind', MODEL_KINDS), source, files };
  const family = optText(m.family, 'family', 80), quant = optText(m.quantization, 'quantization', 40), ctx = optInt(m.contextTokens, 'contextTokens', 1, 16_777_216), licence = optText(m.licence, 'licence', 80), gated = optBool(m.gated, 'gated'), n = notes(m.notes);
  if (family !== undefined) out.family = family;
  if (quant !== undefined) out.quantization = quant;
  if (ctx !== undefined) out.contextTokens = ctx;
  if (licence !== undefined) out.licence = licence;
  if (gated !== undefined) out.gated = gated;
  if (m.defaultRoles !== undefined) {
    const setRoles = Object.fromEntries([...SET_DEFAULT_ROLES, ...SET_OPTIONAL_ROLES].map(r => [r, true])) as Record<ModelFileRole, true>;
    if (!Array.isArray(m.defaultRoles) || !m.defaultRoles.length || m.defaultRoles.length > 10) bad('defaultRoles must be a list of 1 to 10 roles');
    const roles = (m.defaultRoles as unknown[]).map((r, i) => oneOf(r, `defaultRoles[${i}]`, setRoles));
    if (new Set(roles).size !== roles.length) bad('defaultRoles names a role twice');
    out.defaultRoles = roles;
  }
  if (n) out.notes = n;
  return out;
}

/** The ISO date of a run, checked. */
function runDate(v: unknown, field: string): string {
  const at = text(v, field, 40);
  if (!ISO_DATE.test(at) || Number.isNaN(Date.parse(at))) bad(`${field} must be a date such as 2026-11-21`);
  return at;
}

/** A run's card by PCI ids: a vendor the catalog knows and a four-hex device id. */
function runCard(v: unknown, field: string): RunCard | undefined {
  if (v === undefined) return undefined;
  const c = obj(v, field);
  return { vendor: oneOf(c.vendor, `${field}.vendor`, VENDORS), deviceId: typeof c.deviceId === 'string' && DEVICE_ID.test(c.deviceId.toLowerCase()) ? c.deviceId.toLowerCase() : bad(`${field}.deviceId must be a PCI device id: four hexadecimal characters, such as 7551`) };
}

/** Speed rows: each with promptTokens and a prefill figure, a decode figure or both (C6: a report often has one without the
 * other), never neither. least: how many rows it needs (a reported run needs one). */
function speedRows(v: unknown, field: string, least: number, why = ''): MeasuredSpeed[] {
  if (!Array.isArray(v) || v.length < least || v.length > CATALOG_LIMITS.speeds) return bad(`${field} must be a list of ${least ? `${least} to ` : 'at most '}${CATALOG_LIMITS.speeds}${why}`);
  return v.map((s, i) => {
    const at = `${field}[${i}]`, o = obj(s, at);
    const row: MeasuredSpeed = { promptTokens: int(o.promptTokens, `${at}.promptTokens`, 0, 16_777_216) };
    const prefill = optNum(o.prefillTokPerSec, `${at}.prefillTokPerSec`, 0, 1_000_000), decode = optNum(o.decodeTokPerSec, `${at}.decodeTokPerSec`, 0, 1_000_000);
    if (prefill === undefined && decode === undefined) bad(`${at} needs prefillTokPerSec, decodeTokPerSec or both`);
    if (prefill !== undefined) row.prefillTokPerSec = prefill;
    if (decode !== undefined) row.decodeTokPerSec = decode;
    return row;
  });
}

function measuredRun(v: unknown, field: string): MeasuredRun {
  const r = obj(v, field);
  const out: MeasuredRun = { on: text(r.on, `${field}.on`, 200), at: runDate(r.at, `${field}.at`), by: text(r.by, `${field}.by`, 120), build: text(r.build, `${field}.build`, 200) };
  const load = optNum(r.loadSeconds, `${field}.loadSeconds`, 0, 86_400), served = optInt(r.servedWindow, `${field}.servedWindow`, 1, 16_777_216), vram = optNum(r.vramGiB, `${field}.vramGiB`, 0, 4096, true), freeGiB = optNum(r.freeGiB, `${field}.freeGiB`, 0, 4096), sharedDeltaGiB = optNum(r.sharedDeltaGiB, `${field}.sharedDeltaGiB`, 0, 4096), n = notes(r.notes, `${field}.notes`);
  const source = optText(r.source, `${field}.source`, CATALOG_LIMITS.noteChars), card = runCard(r.card, `${field}.card`), spilled = optBool(r.spilled, `${field}.spilled`);
  // a spill is a fact about one card, so it names the card by its PCI ids
  if (spilled && !card) bad(`${field}.spilled needs ${field}.card: the card it went over, by its PCI ids`);
  if (source !== undefined) out.source = source;
  if (load !== undefined) out.loadSeconds = load;
  if (served !== undefined) out.servedWindow = served;
  if (vram !== undefined) out.vramGiB = vram;
  if (freeGiB !== undefined) out.freeGiB = freeGiB;
  if (sharedDeltaGiB !== undefined) out.sharedDeltaGiB = sharedDeltaGiB;
  if (r.speeds !== undefined) out.speeds = speedRows(r.speeds, `${field}.speeds`, 0);
  if (n) out.notes = n;
  if (card) out.card = card;
  if (spilled !== undefined) out.spilled = spilled;
  return out;
}

const UNCHECKABLE = ': an estimate nobody can check is not shipped or shown';
function reportedRun(v: unknown, field: string): ReportedRun {
  const r = obj(v, field);
  if (r.url === undefined) bad(`${field}.url is missing${UNCHECKABLE}`);
  const out: ReportedRun = { source: text(r.source, `${field}.source`, 120), url: httpsUrl(r.url, `${field}.url`), hardware: text(r.hardware, `${field}.hardware`, 200), at: runDate(r.at, `${field}.at`), speeds: speedRows(r.speeds, `${field}.speeds`, 1, `${UNCHECKABLE} without a figure`) };
  const build = optText(r.build, `${field}.build`, 200), method = optText(r.method, `${field}.method`, CATALOG_LIMITS.noteChars), served = optInt(r.servedWindow, `${field}.servedWindow`, 1, 16_777_216), n = notes(r.notes, `${field}.notes`), card = runCard(r.card, `${field}.card`);
  if (build !== undefined) out.build = build;
  if (method !== undefined) out.method = method;
  if (served !== undefined) out.servedWindow = served;
  if (n) out.notes = n;
  if (card) out.card = card;
  return out;
}

/** One run kept as one, or a list of 1 to 8 kept as a list (each named by its place: measured[1].on). */
function runs<T>(v: unknown, key: string, take: (v: unknown, field: string) => T): T | T[] {
  if (!Array.isArray(v)) return take(v, key);
  if (!v.length || v.length > CATALOG_LIMITS.runs) return bad(`${key} must be one run or a list of 1 to ${CATALOG_LIMITS.runs}`);
  return v.map((r, i) => take(r, `${key}[${i}]`));
}

function settings(v: unknown): ProfileSettings {
  const s = obj(v, 'settings'), out: ProfileSettings = {};
  const set = <K extends keyof ProfileSettings>(k: K, value: ProfileSettings[K] | undefined) => { if (value !== undefined) out[k] = value; };
  set('contextTokens', optInt(s.contextTokens, 'settings.contextTokens', 1, 16_777_216));
  set('gpuLayers', optInt(s.gpuLayers, 'settings.gpuLayers', 0, 999));
  if (s.kvCacheType !== undefined) set('kvCacheType', oneOf(s.kvCacheType, 'settings.kvCacheType', KV_BYTES as Record<string, unknown>));
  if (s.flashAttention !== undefined) set('flashAttention', oneOf(s.flashAttention, 'settings.flashAttention', FLASH));
  set('batch', optInt(s.batch, 'settings.batch', 1, 1_048_576));
  set('ubatch', optInt(s.ubatch, 'settings.ubatch', 1, 1_048_576));
  set('concurrentRequests', optInt(s.concurrentRequests, 'settings.concurrentRequests', 1, 1024));
  if (s.speculative !== undefined) {
    const sp = obj(s.speculative, 'settings.speculative'), method = oneOf(sp.method, 'settings.speculative.method', SPEC_METHODS), draft = optInt(sp.draftTokens, 'settings.speculative.draftTokens', 1, 64);
    if (method === 'none' && draft !== undefined) bad('settings.speculative.draftTokens needs a method other than none');
    set('speculative', { method, ...(draft !== undefined ? { draftTokens: draft } : {}) });
  }
  set('projector', optBool(s.projector, 'settings.projector'));
  if (s.extraArgs !== undefined) set('extraArgs', args(s.extraArgs, 'settings.extraArgs', 0));
  return out;
}

function profile(p: Obj, origin: CatalogOrigin): CatalogProfile {
  const out: CatalogProfile = { id: id(p.id, 'id'), name: text(p.name, 'name', CATALOG_LIMITS.nameChars), engine: id(p.engine, 'engine'), model: id(p.model, 'model'), settings: settings(p.settings) };
  const hw = hardware(p.hardware), n = notes(p.notes);
  if (hw) out.hardware = hw;
  if (p.measured !== undefined) out.measured = runs(p.measured, 'measured', measuredRun);
  if (p.reported !== undefined) out.reported = runs(p.reported, 'reported', reportedRun);
  if (!out.measured && !out.reported && origin === 'shipped') bad('ships only when measured or estimated: a shipped profile needs a measured run or a reported run from a published benchmark');
  if (n) out.notes = n;
  return out;
}

/** How an entry is named in a problem: its id when it has a usable one, else its place in the list. */
const label = (raw: unknown, i: number) => (isObj(raw) && typeof raw.id === 'string' && ID.test(raw.id) ? `"${raw.id}"` : `number ${i + 1}`);

/**
 * One catalog file, checked: { version: 1, engines?, models?, profiles? }. Never throws. A bad entry is left out with a
 * problem naming it (engine "x": …) and the rest of the file stands; a file that is not a catalog of this version yields
 * nothing, with one problem. Entries are rebuilt from the fields this build knows, so anything else is dropped.
 */
export function validateCatalogFile(raw: unknown, origin: CatalogOrigin): { catalog: Catalog; problems: string[] } {
  const catalog: Catalog = { engines: [], models: [], profiles: [] }, problems: string[] = [];
  if (!isObj(raw)) return { catalog, problems: ['It is not a catalog: the file must hold one JSON object, { "version": 1, ... }.'] };
  if (raw.version !== CATALOG_VERSION) return { catalog, problems: [`${raw.version === undefined ? 'It names no version' : `Its version is ${String(JSON.stringify(raw.version)).slice(0, 20)}`}; this build reads catalog version ${CATALOG_VERSION} only, so nothing in it is used.`] };
  const kinds = [['engines', 'engine', (e: Obj) => catalog.engines.push(engine(e, origin))], ['models', 'model', (m: Obj) => catalog.models.push(model(m))], ['profiles', 'profile', (p: Obj) => catalog.profiles.push(profile(p, origin))]] as const;
  for (const [key, word, take] of kinds) {
    const list = raw[key];
    if (list === undefined) continue;
    if (!Array.isArray(list)) { problems.push(`"${key}" must be a list; none of it is used.`); continue; }
    if (list.length > CATALOG_LIMITS.entriesPerKind) problems.push(`"${key}" has ${list.length} entries; only the first ${CATALOG_LIMITS.entriesPerKind} are read.`);
    list.slice(0, CATALOG_LIMITS.entriesPerKind).forEach((entry, i) => {
      try { take(obj(entry, 'the entry')); }
      catch (error) { problems.push(`${word} ${label(entry, i)}: ${error instanceof Bad ? error.message : 'could not be read'}. It is left out.`); }
    });
  }
  return { catalog, problems };
}

// ------------------------------------------------------------------------------------------------------------ linking

const where = (origin: CatalogOrigin, source: string) => (origin === 'shipped' ? 'the shipped catalog' : source);

/**
 * The parts merged into one catalog. Shipped entries come first and win: a later entry whose id is already taken by one of
 * the same kind is left out with a problem. A profile whose engine or model id does not resolve is left out, and so is one
 * whose extra arguments its engine refuses (llama.cpp's own fields and downloading arguments, Ollama's none).
 */
export function linkCatalog(parts: ReadonlyArray<{ origin: CatalogOrigin; source: string; catalog: Catalog }>): { catalog: CatalogView; problems: string[] } {
  const ordered = [...parts.filter(p => p.origin === 'shipped'), ...parts.filter(p => p.origin !== 'shipped')];
  const view: CatalogView = { engines: [], models: [], profiles: [] }, problems: string[] = [];
  const add = <T extends { id: string }>(list: Placed<T>[], taken: Map<string, string>, word: string, entry: T, origin: CatalogOrigin, source: string): boolean => {
    const at = where(origin, source), before = taken.get(entry.id);
    if (before !== undefined) { problems.push(`${word} "${entry.id}" in ${at}: the id is already used in ${before}, so this one is left out.`); return false; }
    taken.set(entry.id, at);
    list.push({ ...entry, origin, from: source });
    return true;
  };
  const engines = new Map<string, string>(), models = new Map<string, string>(), profiles = new Map<string, string>();
  for (const p of ordered) for (const e of p.catalog.engines) add(view.engines, engines, 'engine', e, p.origin, p.source);
  for (const p of ordered) for (const m of p.catalog.models) add(view.models, models, 'model', m, p.origin, p.source);
  for (const p of ordered) for (const pr of p.catalog.profiles) {
    const at = where(p.origin, p.source), eng = view.engines.find(e => e.id === pr.engine);
    if (!eng) { problems.push(`profile "${pr.id}" in ${at}: there is no engine "${pr.engine}", so it is left out.`); continue; }
    if (!view.models.some(m => m.id === pr.model)) { problems.push(`profile "${pr.id}" in ${at}: there is no model "${pr.model}", so it is left out.`); continue; }
    const extra = pr.settings.extraArgs?.length ? argsProblem(pr.settings.extraArgs, eng.kind === 'comfyui' ? 'openai' : eng.kind) : undefined;
    if (extra) { problems.push(`profile "${pr.id}" in ${at}: settings.extraArgs: ${extra} It is left out.`); continue; }
    add(view.profiles, profiles, 'profile', pr, p.origin, p.source);
  }
  return { catalog: view, problems };
}

// ------------------------------------------------------------------------------------------------------------ hardware

const GIB = 1024 ** 3;
const VENDOR_NAME: Record<CatalogVendor, string> = { amd: 'AMD', nvidia: 'NVIDIA', intel: 'Intel' };
const WORDS = ['no', 'one', 'two', 'three', 'four', 'five', 'six', 'seven', 'eight', 'nine', 'ten'];
const count = (n: number) => WORDS[n] ?? String(n);
const amount = (n: number) => `${Number.isInteger(n) ? n : n.toFixed(1)} GiB`;

const asksForCard = (m: HardwareMatch) => m.vendor !== undefined || m.deviceIds !== undefined || m.minVramGiB !== undefined || m.cards !== undefined;

/** The card a match asks for, in words: "an AMD card (device 7551) with at least 24 GiB", "two NVIDIA cards". */
function cardWords(m: HardwareMatch): string {
  const n = m.cards ?? 1, make = m.vendor ? VENDOR_NAME[m.vendor] : undefined;
  const what = n === 1 ? (make ? `an ${make} card` : 'a graphics card') : `${count(n)} ${make ? `${make} cards` : 'graphics cards'}`;
  const ids = m.deviceIds?.length ? ` (device ${m.deviceIds.join(' or ')})` : '';
  return `${what}${ids}${m.minVramGiB !== undefined ? ` with at least ${amount(m.minVramGiB)}${n > 1 ? ' each' : ''}` : ''}`;
}
const needWords = (m: HardwareMatch) => [asksForCard(m) ? cardWords(m) : undefined, m.minRamGiB !== undefined ? `at least ${amount(m.minRamGiB)} of system RAM` : undefined].filter(Boolean).join(' and ');

/**
 * Whether an entry applies to this PC's hardware reading. Integrated graphics never count (as in estimateFit). null when
 * there is no reading, or when a figure it needs could not be read. why is one plain sentence: what it needs, what this PC has.
 */
export function matchHardware(match: HardwareMatch | undefined, profile: HardwareProfile | null): HardwareVerdict {
  const any = !match || (!asksForCard(match) && match.minRamGiB === undefined);
  if (!profile) return { applies: null, why: `${any ? 'Needs no particular hardware' : `Needs ${needWords(match!)}`}; the hardware has not been read yet.` };
  if (any) return { applies: true, why: 'Needs no particular hardware.' };
  const needs = needWords(match!);
  const has: string[] = [];
  let applies: boolean | null = true;
  if (asksForCard(match)) {
    const n = match.cards ?? 1, make = match.vendor ? VENDOR_NAME[match.vendor] : undefined;
    const cards = profile.gpus.filter(g => g.integrated.value !== true);
    const kind = cards.filter((g: GpuFact) => (!match.vendor || g.vendor === match.vendor) && (!match.deviceIds || (g.deviceId !== null && match.deviceIds.includes(g.deviceId.toLowerCase()))));
    const vram = (g: GpuFact) => g.dedicatedTotalBytes.value;
    const fits = kind.filter(g => match.minVramGiB === undefined || (vram(g) !== null && vram(g)! >= match.minVramGiB * GIB));
    const unread = kind.filter(g => match.minVramGiB !== undefined && vram(g) === null);
    const sizes = (list: GpuFact[]) => list.map(g => (vram(g) === null ? 'memory not read' : gib(vram(g)!)));
    if (fits.length >= n) {
      const known = sizes(fits).filter(s => s !== 'memory not read');
      has.push(`this PC has ${count(fits.length)}${known.length ? ` with ${known.join(' and ')}` : ''}`);
    } else if (fits.length + unread.length >= n) {
      applies = null;
      has.push(`this PC has ${count(kind.length)} such card${kind.length === 1 ? '' : 's'}, and the memory of ${count(unread.length)} could not be read`);
    } else {
      applies = false;
      const none = (k: number) => (k ? count(k) : 'none');
      if (!kind.length) has.push(`this PC has ${make ? `no ${make} card${match.deviceIds ? ' of that model' : ''}` : match.deviceIds ? 'no card of that model' : 'no graphics card'}`);
      else if (match.minVramGiB !== undefined && fits.length < kind.length) has.push(`this PC has ${none(fits.length)} with that much (${kind.length === 1 ? 'its card has' : 'its cards have'} ${sizes(kind).join(' and ')})`);
      else has.push(`this PC has ${none(fits.length)}`);
    }
  }
  if (match.minRamGiB !== undefined) {
    const ram = profile.memory.totalBytes.value, lead = has.length ? '' : 'this PC has ';
    if (ram === null) { if (applies === true) applies = null; has.push(`${has.length ? 'its' : 'this PC\'s'} system RAM could not be read`); }
    else { if (ram < match.minRamGiB * GIB) applies = false; has.push(`${lead}${gib(ram)} of system RAM`); }
  }
  return { applies, why: `Needs ${needs}; ${has.join(' and ')}.` };
}

/** Each engine and profile with its verdict. A profile that its engine rules out is ruled out with the engine's reason. */
export function judgeCatalog(view: CatalogView, profile: HardwareProfile | null): CatalogReport['catalog'] {
  const engines = view.engines.map(e => ({ ...e, verdict: matchHardware(e.hardware, profile) }));
  const profiles = view.profiles.map(p => {
    const own = matchHardware(p.hardware, profile), eng = engines.find(e => e.id === p.engine)?.verdict ?? own;
    const hasOwn = !!p.hardware && (asksForCard(p.hardware) || p.hardware.minRamGiB !== undefined);
    // the first that rules it out, else the first that cannot tell, else the profile's own (the more particular)
    const verdict = !hasOwn ? eng : [eng, own].find(v => v.applies === false) ?? [own, eng].find(v => v.applies === null) ?? own;
    return { ...p, verdict };
  });
  return { engines, models: view.models, profiles };
}

// ------------------------------------------------------------------------------------------------------------ runs

const listOf = <T>(v: T | T[] | undefined): T[] => (v === undefined ? [] : Array.isArray(v) ? v : [v]);
/** A profile's measured runs as a list, whether the file gave one run or several. Every reader goes through this. */
export const measuredRuns = (p: Pick<CatalogProfile, 'measured'>): MeasuredRun[] => listOf(p.measured);
/** A profile's measured runs that held on their card (2026-11-22): every one but a run that spilled over it. What a speed
 * is headlined from, and what a window's memory is worked out from. */
export const heldRuns = (p: Pick<CatalogProfile, 'measured'>): MeasuredRun[] => measuredRuns(p).filter(r => !r.spilled);
/** A profile's reported runs as a list. */
export const reportedRuns = (p: Pick<CatalogProfile, 'reported'>): ReportedRun[] => listOf(p.reported);

export type ProfileRun = { kind: 'measured'; run: MeasuredRun } | { kind: 'reported'; run: ReportedRun };
/** Every run of a profile, each tagged with its kind: the measured ones first, then the reported ones. */
export function profileRuns(p: Pick<CatalogProfile, 'measured' | 'reported'>): ProfileRun[] {
  return [...measuredRuns(p).map((run): ProfileRun => ({ kind: 'measured', run })), ...reportedRuns(p).map((run): ProfileRun => ({ kind: 'reported', run }))];
}

/** Which run bestRunFor headlines and how it relates to this PC: measured on one of its cards, on another card of a make it
 * has, on another card, measured with no hardware reading to compare, or estimated from a published benchmark. */
export type RunMatch = 'this-card' | 'same-maker' | 'other-card' | 'unread' | 'reported';
/** window: the window the run was made at (runWindow), when known. */
export type BestRun = ProfileRun & { match: RunMatch; phrase: string; window?: number };
/** How good a headline each match is, best first (the suggestions sort by it). */
export const RUN_MATCH_RANK: Readonly<Record<RunMatch, number>> = Object.freeze({ 'this-card': 0, 'same-maker': 1, 'other-card': 2, unread: 2, reported: 3 });

/** The window a run was made at (2026-11-22, the window choice): its servedWindow, else its profile's window. */
export const runWindow = (run: Pick<MeasuredRun, 'servedWindow'>, p?: { settings?: Pick<ProfileSettings, 'contextTokens'> }): number | undefined => run.servedWindow ?? p?.settings?.contextTokens;

/** How near a run's window is to the window that will be used, best first: the same, then the nearest above it, then the
 * nearest below it, then a run whose window is not known. With no window to use, every run ranks the same. */
export function windowRank(runAt: number | undefined, use: number | undefined): number {
  if (use === undefined) return 0;
  if (runAt === undefined) return 4;
  if (runAt === use) return 0;
  return runAt > use ? 1 + Math.min(0.999, (runAt - use) / 1e8) : 2 + Math.min(0.999, (use - runAt) / 1e8);
}

/**
 * The run to headline for this PC: a measured run on a card this PC has (matched by the run's card ids, never by its words;
 * of several, the one on the card with the most memory, where a model would go), else a measured run on another card of
 * a make this PC has, else any measured run, else a reported run (one on a card this PC has first). With no hardware
 * reading: the first measured run, else the first reported one. Integrated graphics never count. phrase says which it is,
 * in a few words: "measured on this card", "measured on another card", "estimated from <source>". null with no run.
 * window (2026-11-22): the window that will be used. Within the same match, a run made at that window comes first, then the
 * nearest above it, then the nearest below (windowRank); the run's own window is in the answer, so the figure can say it.
 * A run that spilled over its card is never headlined (heldRuns): its speed is what going over the card costs.
 */
export function bestRunFor(p: Pick<CatalogProfile, 'measured' | 'reported'> & { settings?: Pick<ProfileSettings, 'contextTokens'> }, hw: Pick<HardwareProfile, 'gpus'> | null | undefined, window?: number): BestRun | null {
  const measured = heldRuns(p), reported = reportedRuns(p);
  const at = (run: Pick<MeasuredRun, 'servedWindow'>) => runWindow(run, p);
  const near = <T extends Pick<MeasuredRun, 'servedWindow'>>(xs: T[]) => [...xs].sort((a, b) => windowRank(at(a), window) - windowRank(at(b), window));
  const of = (b: Omit<BestRun, 'window'>): BestRun => { const w = at(b.run); return w === undefined ? b as BestRun : { ...b, window: w } as BestRun; };
  const estimate = (run: ReportedRun): BestRun => of({ kind: 'reported', run, match: 'reported', phrase: `estimated from ${run.source}` });
  if (!hw) { const m = near(measured)[0], r = near(reported)[0]; return m ? of({ kind: 'measured', run: m, match: 'unread', phrase: 'measured' }) : r ? estimate(r) : null; }
  const cards = hw.gpus.filter(g => g.integrated.value !== true);
  const room = (g: GpuFact) => g.dedicatedFreeBytes.value ?? g.dedicatedTotalBytes.value ?? 0;
  /** The card of this PC a run was made on (the roomiest when two match), or undefined. */
  const cardOf = (c: RunCard | undefined) => (c ? cards.filter(g => g.vendor === c.vendor && g.deviceId?.toLowerCase() === c.deviceId).sort((a, b) => room(b) - room(a))[0] : undefined);
  const here = measured.map(run => ({ run, card: cardOf(run.card) })).filter(x => x.card).sort((a, b) => room(b.card!) - room(a.card!) || windowRank(at(a.run), window) - windowRank(at(b.run), window))[0];
  if (here) return of({ kind: 'measured', run: here.run, match: 'this-card', phrase: 'measured on this card' });
  const makes = new Set(cards.map(g => g.vendor));
  const kin = near(measured.filter(run => run.card && makes.has(run.card.vendor)))[0];
  if (kin) return of({ kind: 'measured', run: kin, match: 'same-maker', phrase: 'measured on another card' });
  const any = near(measured)[0];
  if (any) return of({ kind: 'measured', run: any, match: 'other-card', phrase: 'measured on another card' });
  const pick = near(reported.filter(run => cardOf(run.card)))[0] ?? near(reported)[0];
  return pick ? estimate(pick) : null;
}

/** "a" or "an" before a number said aloud: an 8,192, an 11,000, an 18,432; a 32,768, a 131,072. */
export const articleFor = (n: number): string => (/^8|^1[18](\D|$)/.test(n.toLocaleString('en-US')) ? 'an' : 'a');

/**
 * A headline run in words (2026-11-22): the figure with the window it was made at ("about 118 tokens a second at a 32,768
 * window"), where it comes from ("measured on this card"), and, when it was made at another window than the one that will
 * be used, a plain sentence saying so ("Measured at 32,768, shorter than the 131,072 it will use: none was measured at
 * 131,072.").
 */
export function figureWords(best: BestRun | null, use?: number): { figure?: string; phrase: string; note?: string } {
  if (!best) return { phrase: 'no figures yet' };
  const h = runHeadline(best.run), w = best.window, n = (x: number) => x.toLocaleString('en-US');
  const figure = h ? `${h.text}${w ? ` at ${articleFor(w)} ${n(w)} window` : ''}` : undefined;
  const verb = best.kind === 'measured' ? 'measured' : 'reported';
  const note = use !== undefined && w !== undefined && w !== use ? `${verb === 'measured' ? 'Measured' : 'Estimated'} at ${n(w)}, ${w < use ? 'shorter' : 'longer'} than the ${n(use)} it will use: none was ${verb} at ${n(use)}.` : undefined;
  return { ...(figure ? { figure } : {}), phrase: best.phrase, ...(note ? { note } : {}) };
}

/** A run's headline speed: the decode figure at the longest prompt that has one, else the prefill figure there, rounded
 * for reading ("about 141 tokens a second"). The figures themselves are kept as given. undefined with no speed row. */
export function runHeadline(run: Pick<MeasuredRun, 'speeds'>): { tokPerSec: number; what: 'decode' | 'prefill'; text: string } | undefined {
  const rows = [...(run.speeds ?? [])].sort((a, b) => b.promptTokens - a.promptTokens);
  const decode = rows.find(r => r.decodeTokPerSec !== undefined)?.decodeTokPerSec;
  if (decode !== undefined) return { tokPerSec: decode, what: 'decode', text: `about ${Math.round(decode).toLocaleString('en-US')} tokens a second` };
  const prefill = rows.find(r => r.prefillTokPerSec !== undefined)?.prefillTokPerSec;
  return prefill !== undefined ? { tokPerSec: prefill, what: 'prefill', text: `reads prompts at about ${Math.round(prefill).toLocaleString('en-US')} tokens a second` } : undefined;
}
