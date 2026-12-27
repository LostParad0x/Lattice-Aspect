import { isLink, workflowProblemOrGraph, type ApiGraph, type SettingValue } from './local-media-generate.js';
import type { GpuFact, HardwareProfile } from './local-hardware.js';
import type { ComfyStats } from './local-media.js';
import type { CardBuild } from './local-media-find.js';
import { FASTH3_T2V } from './local-media-recipe-fasth3.js';
import { MINIMAX_H3_T2V } from './local-media-recipe-h3.js';
import { KANDINSKY_6_LITE_T2V } from './local-media-recipe-kandinsky.js';
import { LTX_23_T2V } from './local-media-recipe-ltx.js';
import { LTX_25_T2V } from './local-media-recipe-ltx25.js';
import { WAN_22_5B_T2V } from './local-media-recipe-wan.js';
import { Z_IMAGE_TURBO } from './local-media-recipe-zimage.js';

/**
 * Creative Studio's recipes (the no-nodes mode of Image and video, 2026-11-22; docs/LOCAL-MEDIA.md, "Creative Studio").
 *
 * A recipe is what makes "select a model" possible without nodes: a name a person understands, what it makes (a picture or
 * a video), a workflow in ComfyUI's API form written as this project's own data, the handful of controls it exposes with
 * plain labels and ranges, and the model files it needs (each with the ComfyUI model folder it belongs in, its size and
 * SHA-256 where known, and where it is published). A recipe is ready on a ComfyUI when that ComfyUI lists every file.
 *
 * A second recipe is data only: a file like local-media-recipe-h3.ts and one more line in RECIPES. recipeProblems() holds
 * every shipped recipe to the format (each control and file points at a plain value of the graph, of the right type), and a
 * test runs it over RECIPES.
 *
 * Pure: the page and the service run the same checks and build the same graph.
 */

export type RecipeKind = 'image' | 'video';
/** The ComfyUI model folders a recipe's files may belong in (folder_paths' names, which /models/<folder> takes). 'models' is
 * only said of a file of the owner's own workflow whose loader is not one Lattice Aspect knows (shared/local-media-own.ts). */
export type ModelFolder = 'checkpoints' | 'diffusion_models' | 'text_encoders' | 'vae' | 'loras' | 'clip_vision' | 'upscale_models' | 'latent_upscale_models' | 'controlnet' | 'style_models' | 'audio_vae' | 'models';
export const MODEL_FOLDERS: readonly ModelFolder[] = Object.freeze(['checkpoints', 'diffusion_models', 'text_encoders', 'vae', 'loras', 'clip_vision', 'upscale_models', 'latent_upscale_models', 'controlnet', 'style_models', 'audio_vae']);
/** A folder ComfyUI itself does not know: an add-on reads it, always in the install's own models folder. So it is looked at on
 * disk, never asked for (ComfyUI would answer 404 to everyone without that add-on). */
export const DISK_FOLDERS: readonly ModelFolder[] = Object.freeze(['audio_vae']);

/** One plain input of the graph: a node and the name of one of its inputs. */
export interface NodeInput { node: string; input: string }

export interface RecipeFile {
  /** The file name as ComfyUI lists it in its folder. */
  name: string;
  folder: ModelFolder;
  /** What it is, in a few words ("the text encoder"). */
  role: string;
  bytes?: number;
  sha256?: string;
  /** Where the graph names it (a loader's input). A run sets the name ComfyUI lists there, so a file kept in a subfolder works. */
  at: NodeInput[];
  /** One folder below its folder where it must be, when its loader takes that folder's name instead of the file's: `at` then
   * holds this name. */
  sub?: string;
  /**
   * Where the file is published, pinned, which Creative Studio's Download the missing files fetches it from (server/local-
   * media/fetch.ts, 2026-11-23): a Hugging Face repository, the full commit it was taken from, and its path there (forward
   * slashes, ending in its name).
   */
  source?: RecipeFileSource;
  /**
   * A file of the owner's own workflow (shared/local-media-own.ts) is checked against the list its own loader node offers
   * (GET /object_info/<classType>, that input's options) instead of a folder's: it holds for any loader, a custom node's too.
   */
  via?: LoaderInput;
}

export interface RecipeFileSource {
  repo: string; commit: string; path: string;
  /** Published under a name that says nothing (diffusion_pytorch_model.safetensors), so it is saved under the recipe's own. */
  renamed?: true;
  /** Its publisher asks for a Hugging Face sign-in and its terms accepted there before it gives the file. */
  gated?: true;
}

/**
 * An add-on a recipe's nodes come from (a ComfyUI custom node), put in place by the same press that downloads the model files
 * (server/local-media/addon.ts, 2026-12-26). the owner: "make sure we build in the add-ons to keep with the one-click setup". An
 * add-on is code that runs inside ComfyUI, so a recipe names one version of it, read before it was named here, by its address
 * and SHA-256: the Comfy Registry gives each version an address of its own, so a newer one never changes this one.
 */
export interface RecipeAddon {
  /** Its Registry id, which is also its folder's name in custom_nodes. */
  id: string;
  name: string;
  version: string;
  publisher: string;
  licence: string;
  url: string;
  zip: { url: string; bytes: number; sha256: string };
  /** One of its nodes, which ComfyUI has once it has loaded the add-on. */
  node: string;
  /** What its code imports that a ComfyUI does not bring, as pip takes it. */
  packages: string[];
  /** What those packages come to, about, in bytes (only for the words before the press). */
  packagesBytes: number;
}
export const addonKey = (a: Pick<RecipeAddon, 'id'>): `addon:${string}` => `addon:${a.id}`;
/** A loader node's class and the input that names its file. */
export interface LoaderInput { classType: string; input: string }
/** Where the list a loader offers is kept in a FolderListing. */
export const viaKey = (v: LoaderInput): `via:${string}` => `via:${v.classType}/${v.input}`;

export interface ChoiceOption {
  id: string;
  label: string;
  /** A second line on the chip ("16:9"). */
  hint?: string;
  /** The values this option sets, each a plain input of the graph. */
  sets: Array<NodeInput & { value: SettingValue }>;
  /** For the size preview only: an aspect ratio, or a target in megapixels (ResolutionSelector's own formula). */
  ratio?: [number, number];
  megapixels?: number;
}

/**
 * A recipe's controls. The shipped recipes use the first four. The owner's own workflows (shared/local-media-own.ts) are
 * drawn with the same: their description as the prompt (with the workflow's own text to start with), a seed with the dice,
 * and the rest of the settings they expose as plain numbers, texts and switches; `more` puts one under "More settings".
 */
export type RecipeControl =
  | { id: string; kind: 'prompt'; label: string; at: NodeInput; maxChars: number; placeholder: string; default?: string }
  | { id: string; kind: 'range'; label: string; at: NodeInput; number: 'int' | 'float'; min: number; max: number; step: number; default: number; unit: string; hint?: string }
  | { id: string; kind: 'choice'; label: string; options: ChoiceOption[]; default: string; hint?: string }
  | { id: string; kind: 'seed'; label: string; at: NodeInput; more?: boolean }
  | { id: string; kind: 'number'; label: string; at: NodeInput; number: 'int' | 'float'; default: number; more?: boolean; hint?: string }
  | { id: string; kind: 'text'; label: string; at: NodeInput; default: string; long?: boolean; maxChars: number; more?: boolean; hint?: string }
  | { id: string; kind: 'toggle'; label: string; at: NodeInput; default: boolean; more?: boolean; hint?: string };

/** Where Creative Studio got the graphics card it judged recipes against. */
export type MediaCardSource = 'comfyui' | 'profile' | 'install' | 'hardware';

/** The graphics card a Creative Studio recipe is judged for: total VRAM in bytes, name, vendor and how it was picked. */
export interface MediaCardInfo {
  name: string;
  vendor: 'amd' | 'nvidia' | 'intel' | 'other';
  memoryBytes: number | null;
  /** True when the adapter is integrated graphics rather than a discrete card. */
  integrated?: true;
  /** How this card was chosen (running ComfyUI, profile card tag, ComfyUI build vendor, or PC hardware). */
  source?: MediaCardSource;
  /** Short plain-English phrase saying why this card was judged ("the card ComfyUI runs on", etc.). */
  sourceNote?: string;
}

/** How a recipe fits this PC's graphics card, resolved once and shared across every Creative Studio surface. */
export interface RecipeFit {
  status: 'measured' | 'unmeasured' | 'too-large';
  /** Short label for the active file set when a smaller-card variant or existing-on-disk set is used. */
  variant?: string;
  /** Plain-English caution (unmeasured card size / existing files kept) or explanation (too large, with a record). */
  note?: string;
  /** Repository path of the measurement record backing a 'measured' (or 'too-large') judgement. */
  record?: string;
  card?: string;
  cardGb?: number;
  cardSource?: string;
}

/** A smaller-card file set for a shipped recipe (same workflow graph, smaller pinned files). */
export interface RecipeVariant {
  id: string;
  /** Minimum card VRAM in GiB for this variant (0 = fallback for any smaller card). */
  minVramGiB: number;
  /** Upper VRAM bound in GiB for which `measuredTier` actually has a record (e.g. 17.5 for a 16 GB measurement). */
  measuredMaxVramGiB?: number;
  label: string;
  measuredTier: boolean;
  /** GPU maker(s) actually covered by `measuredRecord` (e.g. ['nvidia'] for a CUDA-only record). */
  measuredVendors?: readonly ('amd' | 'nvidia')[];
  /** Repository path of the measurement record when `measuredTier` is true. */
  measuredRecord?: string;
  needs: { line: string; vramGiB: number; ramGiB?: number };
  measured?: string;
  /** True when this file set has no record on any card but the one `measuredOn` names (left out, its `needs.vramGiB` is a card it was measured on). */
  untried?: boolean;
  /** The one kind of card an otherwise untried file set was run on: a card like it says measured, no other does. */
  measuredOn?: { vendor: 'amd' | 'nvidia'; minVramGiB: number; maxVramGiB: number; cards: string; record: string; needsLine: string; measured: string };
  caution?: (cardGb: number) => string;
  files: RecipeFile[];
}

export interface Recipe {
  /** Lower case words joined by hyphens. */
  id: string;
  /** The name a person sees: "MiniMax H3 · text to video". */
  name: string;
  /** The model's short name, for a card's title: "MiniMax H3". */
  model: string;
  kind: RecipeKind;
  /** What it does, in one line. */
  summary: string;
  /** What it needs to run, in plain words, and the card memory in GiB it targets (every shipped recipe says; an own
   * workflow does not know). */
  needs?: { line: string; vramGiB: number; ramGiB?: number };
  /** Minimum card VRAM in GiB actually backed by a measurement record for the primary file set (e.g. 31.2 for 32 GB). */
  measuredMinVramGiB?: number;
  /** GPU maker(s) actually covered by `measuredRecord` (e.g. ['amd'] for an AMD-only record). */
  measuredVendors?: readonly ('amd' | 'nvidia')[];
  /** The card memory a maker's own record starts at, where it differs from `measuredMinVramGiB` (a model run on a 16 GB
   * NVIDIA card and a 32 GB AMD card). */
  measuredVendorMinVramGiB?: Partial<Record<'amd' | 'nvidia', number>>;
  /** The card or cards the record is from, in words ("a 16 GB NVIDIA card"); left out, a 32 GB card of its makers. */
  measuredCards?: string;
  /** What a test on that maker's cards showed, said beside "not measured" there. */
  makerNote?: Partial<Record<'amd' | 'nvidia', string>>;
  /** Repository path of the measurement record for the primary file set. */
  measuredRecord?: string;
  /** No card has a record for it: Lattice Aspect has not run it, so nothing says measured, and `caution` says the rest. */
  untried?: boolean;
  /** What a person should know before the first run of one with no record, in a sentence or two. */
  caution?: string;
  /** The oldest ComfyUI that has its nodes ("0.38.0"). */
  comfy?: string;
  /** The custom nodes it needs, put in place with its files. */
  addons?: readonly RecipeAddon[];
  /** Smaller-card file sets, checked in order when the card is smaller than `needs.vramGiB`. */
  variants?: readonly RecipeVariant[];
  /** What the primary file set is called beside a smaller one ("larger files"); left out, "full-precision files". */
  fullSet?: string;
  /** How this recipe fits the PC's card (set by resolveRecipeForCard). */
  fit?: RecipeFit;
  /** Where it is published, as the publisher's page says (never fetched by the app; a link the page shows). Every shipped
   * recipe has one; an own workflow has none. */
  publisher?: { name: string; repo: string; url: string; licence: string; licenceUrl?: string; /** What a person should know of the licence before using it, in a sentence or two. */ terms?: string; /** The publisher's own form for a permission `terms` ends by asking for: the link is the sentence's last words. */ form?: { words: string; url: string } };
  /** One of the owner's own workflows (Setup's Your own workflows, or added from the Advanced Workflow Editor), shown in
   * Creative Studio as a model: its workflow's id, its nodes and when it was added. */
  own?: { workflow: string; nodes: number; addedAt: string };
  /** What a run took where it was measured, in plain words. */
  measured?: string;
  files: RecipeFile[];
  controls: RecipeControl[];
  /** The size preview, when the recipe's size is a ratio and megapixels: ResolutionSelector's "multiple", and the grid the
   * model itself floors each side to (`snap`), when it has one. */
  frame?: { multiple: number; snap?: number };
  /** The workflow in ComfyUI's API form, with every value a run does not set already in place. */
  graph: ApiGraph;
  /** Nodes used when starting with a picture, in place of the empty latent. */
  picture?: { load: string; resize: string; latent: string; sampler: string; vae: string; frame: string };
}

/** The control values of a run: control id -> value (a choice by its option's id, the seed and ranges as numbers). */
export type StudioValues = Record<string, SettingValue>;

/** Every recipe Creative Studio ships. */
export const RECIPES: readonly Recipe[] = Object.freeze([MINIMAX_H3_T2V, Z_IMAGE_TURBO, WAN_22_5B_T2V, LTX_23_T2V, KANDINSKY_6_LITE_T2V, LTX_25_T2V, FASTH3_T2V]);

export const recipeById = (id: unknown): Recipe | undefined => (typeof id === 'string' ? RECIPES.find((r) => r.id === id) : undefined);
export const RECIPE_ID = /^[a-z0-9]+(?:-[a-z0-9]+){0,7}$/;
/** The largest seed sent (ComfyUI takes 64 bits; a page's number is exact up to 2^53). */
export const SEED_MAX = Number.MAX_SAFE_INTEGER;

const PLAIN = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);
const SHA256 = /^[0-9a-f]{64}$/, COMMIT = /^[0-9a-f]{40}$/, HF_REPO = /^[A-Za-z0-9][A-Za-z0-9._-]{0,95}\/[A-Za-z0-9][A-Za-z0-9._-]{0,95}$/;
/** Where the Comfy Registry keeps an add-on's versions. */
export const ADDON_HOST = 'cdn.comfy.org';
/** One plain folder name, and a package with the versions it may be ("librosa>=0.10.2"): neither can be read as an option. */
const FOLDER_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/, PACKAGE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}(?:(?:>=|==|~=|<=|<|>)\d[0-9A-Za-z.]{0,31})?$/;
// eslint-disable-next-line no-control-regex
const CONTROL_CHARS = /[\0-\x08\x0b\x0c\x0e-\x1f\x7f]/;

/** A new random seed (the dice, and "new each time"). */
export const newSeed = (): number => Math.floor(Math.random() * 2 ** 48);

/** The values a recipe starts with: an empty prompt (an own workflow's: its own text), each other control's default, and a
 * new seed. */
export function defaultValues(r: Pick<Recipe, 'controls'>): StudioValues {
  const out: StudioValues = {};
  for (const c of r.controls) out[c.id] = c.kind === 'prompt' ? (c.default ?? '') : c.kind === 'seed' ? newSeed() : c.default;
  return out;
}

/** The prompt control of a recipe: every shipped recipe has exactly one (recipeProblems checks it); an own workflow that takes
 * no text has none. */
export const promptControl = (r: Pick<Recipe, 'controls'>) => r.controls.find((c): c is Extract<RecipeControl, { kind: 'prompt' }> => c.kind === 'prompt');

/**
 * Why a control's value is refused, in one sentence, or undefined. A prompt is some text on any number of lines, not empty;
 * a range a number from its min to its max on its step (a whole number for an int); a choice one of its options; a seed a
 * whole number from 0 to 2^53 - 1.
 */
export function controlProblem(c: RecipeControl, v: unknown): string | undefined {
  if (c.kind === 'prompt') {
    if (typeof v !== 'string' || !v.trim()) return 'Describe what you want first.';
    if (v.length > c.maxChars) return `The description is longer than ${c.maxChars.toLocaleString('en-US')} characters.`;
    return CONTROL_CHARS.test(v) ? 'The description holds a character that is not text.' : undefined;
  }
  if (c.kind === 'range') {
    const ok = typeof v === 'number' && Number.isFinite(v) && v >= c.min - 1e-9 && v <= c.max + 1e-9 && Math.abs((v - c.min) / c.step - Math.round((v - c.min) / c.step)) < 1e-6 && (c.number === 'float' || Number.isInteger(v));
    return ok ? undefined : `${c.label} must be from ${c.min} to ${c.max} ${c.unit}${c.step !== 1 ? `, in steps of ${c.step}` : ''}.`;
  }
  if (c.kind === 'choice') return typeof v === 'string' && c.options.some((o) => o.id === v) ? undefined : `${c.label} must be one of ${c.options.map((o) => o.label).join(', ')}.`;
  if (c.kind === 'number') return (c.number === 'int' ? Number.isSafeInteger(v) : typeof v === 'number' && Number.isFinite(v)) ? undefined : `${c.label} must be ${c.number === 'int' ? 'a whole number' : 'a number'}.`;
  if (c.kind === 'text') return typeof v === 'string' && v.length <= c.maxChars ? undefined : `${c.label} must be some text of at most ${c.maxChars.toLocaleString('en-US')} characters.`;
  if (c.kind === 'toggle') return typeof v === 'boolean' ? undefined : `${c.label} must be on or off.`;
  return Number.isSafeInteger(v) && (v as number) >= 0 ? undefined : `${c.label} must be a whole number from 0 to ${SEED_MAX.toLocaleString('en-US')}.`;
}

/**
 * A run's values checked against its recipe: every control's value, in its own kind; a seed left out gets a new one. Only
 * the recipe's controls are kept. Returns the values or the first sentence that refuses them. Never throws.
 */
export function studioValues(r: Recipe, raw: unknown): { values: StudioValues } | { problem: string } {
  const v = PLAIN(raw) ? raw : {};
  const values: StudioValues = {};
  for (const c of r.controls) {
    let x = v[c.id];
    if (x === undefined && c.kind === 'seed') x = newSeed();
    else if (x === undefined && c.kind !== 'prompt' && c.kind !== 'seed') x = c.default;
    // an own workflow's description left out is its own text (an agent may send only what it changes)
    else if (x === undefined && c.kind === 'prompt' && c.default !== undefined) x = c.default;
    const bad = controlProblem(c, x);
    if (bad) return { problem: bad };
    values[c.id] = c.kind === 'prompt' ? (x as string).trim() : (x as SettingValue);
  }
  return { values };
}

/** A setting a run used, as a person reads it: "Length · 5 s". */
export interface StudioShown { id: string; label: string; value: string }

/** Each control's value in words (the prompt left out: it is shown on its own). */
export function shownValues(r: Pick<Recipe, 'controls' | 'frame'>, values: StudioValues): StudioShown[] {
  const out: StudioShown[] = [];
  for (const c of r.controls) {
    const v = values[c.id];
    if (c.kind === 'prompt' || v === undefined) continue;
    if (c.kind === 'range') out.push({ id: c.id, label: c.label, value: `${v} ${c.unit}` });
    else if (c.kind === 'choice') { const o = c.options.find((x) => x.id === v); out.push({ id: c.id, label: c.label, value: o ? `${o.label}${o.hint ? ` · ${o.hint}` : ''}` : String(v) }); }
    else if (c.kind === 'toggle') out.push({ id: c.id, label: c.label, value: v ? 'on' : 'off' });
    else if (c.kind === 'text') { const t = String(v).replace(/\s+/g, ' ').trim(); out.push({ id: c.id, label: c.label, value: t.length > 120 ? `${t.slice(0, 120)}…` : t || '(empty)' }); }
    else out.push({ id: c.id, label: c.label, value: String(v) });
  }
  const size = sizeOf(r, values);
  if (size) out.push({ id: 'pixels', label: 'Pixels', value: `${size.width} × ${size.height}` });
  return out;
}

/** ResolutionSelector's own formula (comfy_extras/nodes_resolution.py): width and height for a ratio and a megapixel target. */
export function resolutionOf(ratio: [number, number], megapixels: number, multiple: number): { width: number; height: number } {
  const scale = Math.sqrt((megapixels * 1024 * 1024) / (ratio[0] * ratio[1]));
  return { width: Math.round((ratio[0] * scale) / multiple) * multiple, height: Math.round((ratio[1] * scale) / multiple) * multiple };
}

/** The frame a run makes, when the recipe's size is a ratio and a megapixel target chosen by its controls. */
export function sizeOf(r: Pick<Recipe, 'controls' | 'frame'>, values: StudioValues): { width: number; height: number } | undefined {
  if (!r.frame) return undefined;
  let ratio: [number, number] | undefined, mp: number | undefined;
  for (const c of r.controls) {
    if (c.kind !== 'choice') continue;
    const o = c.options.find((x) => x.id === values[c.id]);
    if (o?.ratio) ratio = o.ratio;
    if (o?.megapixels) mp = o.megapixels;
  }
  if (!ratio || !mp) return undefined;
  const s = resolutionOf(ratio, mp, r.frame.multiple), snap = r.frame.snap ?? 1;
  return { width: Math.floor(s.width / snap) * snap, height: Math.floor(s.height / snap) * snap };
}

/** The graph's plain value at an input, or why there is none (a missing node, a missing input, a link). */
function plainAt(g: ApiGraph, at: NodeInput): { value: unknown } | { problem: string } {
  const node = g[at.node];
  if (!node) return { problem: `node ${at.node} is not in the graph` };
  if (!(at.input in node.inputs)) return { problem: `node ${at.node} (${node.class_type}) has no input "${at.input}"` };
  const value = node.inputs[at.input];
  if (isLink(value)) return { problem: `node ${at.node}'s "${at.input}" is a link, not a value` };
  return { value };
}

/**
 * What is wrong with a recipe's data, if anything (a test holds every shipped recipe to it): its id and names; its graph in
 * API form; exactly one prompt; each control's and file's place a plain value of the type it sets (a string for a prompt or a
 * file, a number for a range or a seed, each option's values the type already there); unique control ids; a range's default
 * on its range; a choice's default one of its options.
 */
export function recipeProblems(r: Recipe): string[] {
  const out: string[] = [];
  if (!RECIPE_ID.test(r.id)) out.push(`the id "${r.id}" is not lower case words joined by hyphens`);
  for (const k of ['name', 'model', 'summary'] as const) if (!r[k]?.trim()) out.push(`it has no ${k}`);
  if (!r.own && (!r.needs?.line || !r.publisher?.url)) out.push('a shipped recipe says what it needs to run and where it is published');
  const g = workflowProblemOrGraph(r.graph);
  if ('problem' in g) return [...out, `its graph: ${g.problem}`];
  const typed = (at: NodeInput, want: 'string' | 'number' | 'boolean', what: string) => {
    const p = plainAt(r.graph, at);
    if ('problem' in p) out.push(`${what}: ${p.problem}`);
    else if (typeof p.value !== want) out.push(`${what}: node ${at.node}'s "${at.input}" holds a ${typeof p.value}, not a ${want}`);
  };
  const ids = new Set<string>();
  const prompts = r.controls.filter((c) => c.kind === 'prompt').length;
  if (r.own ? prompts > 1 : prompts !== 1) out.push(r.own ? 'it has more than one prompt' : 'it must have exactly one prompt');
  for (const c of r.controls) {
    if (ids.has(c.id)) out.push(`two controls are named ${c.id}`);
    ids.add(c.id);
    if (c.kind === 'prompt' || c.kind === 'text') typed(c.at, 'string', c.kind === 'prompt' ? `the prompt` : c.label);
    else if (c.kind === 'seed' || c.kind === 'number') typed(c.at, 'number', c.kind === 'seed' ? `the seed` : c.label);
    else if (c.kind === 'toggle') typed(c.at, 'boolean', c.label);
    else if (c.kind === 'range') {
      typed(c.at, 'number', c.label);
      if (controlProblem(c, c.default)) out.push(`${c.label}'s default ${c.default} is not on its range`);
    } else {
      if (!c.options.some((o) => o.id === c.default)) out.push(`${c.label}'s default is not one of its options`);
      for (const o of c.options) for (const s of o.sets) typed(s, typeof s.value as 'string' | 'number' | 'boolean', `${c.label} · ${o.label}`);
    }
  }
  for (const f of r.files) {
    if (!MODEL_FOLDERS.includes(f.folder) && !(r.own && f.via)) out.push(`${f.name}: ${f.folder} is not a model folder`);
    if (f.bytes !== undefined && !(Number.isSafeInteger(f.bytes) && f.bytes > 0)) out.push(`${f.name}: its size is not a whole number of bytes`);
    if (f.sha256 !== undefined && !SHA256.test(f.sha256)) out.push(`${f.name}: its SHA-256 is not 64 lower-case hex digits`);
    if (f.source) {
      const s = f.source;
      if (!HF_REPO.test(s.repo)) out.push(`${f.name}: its repository "${s.repo}" is not owner/name`);
      if (!COMMIT.test(s.commit)) out.push(`${f.name}: its commit is not a full 40-digit commit`);
      if (s.path.split('/').some((p) => !p || p === '.' || p === '..') || s.path.includes('\\') || (s.path.split('/').pop() !== f.name) !== !!s.renamed) out.push(`${f.name}: its path "${s.path}" is not a plain path ending in its name`);
      if (s.gated && (!f.sha256 || !f.bytes)) out.push(`${f.name}: a gated file says its size and SHA-256`);
    }
    if (f.sub !== undefined && !FOLDER_NAME.test(f.sub)) out.push(`${f.name}: its folder "${f.sub}" is not one plain name`);
    if (!f.at.length) out.push(`${f.name}: the graph does not name it`);
    for (const at of f.at) {
      const p = plainAt(r.graph, at);
      if ('problem' in p) out.push(`${f.name}: ${p.problem}`);
      else if (p.value !== (f.sub ?? f.name)) out.push(`${f.name}: node ${at.node}'s "${at.input}" names ${String(p.value)} instead`);
    }
  }
  for (const a of r.addons ?? []) {
    if (!FOLDER_NAME.test(a.id)) out.push(`the add-on "${a.id}" is not one plain folder name`);
    if (!SHA256.test(a.zip.sha256) || !(Number.isSafeInteger(a.zip.bytes) && a.zip.bytes > 0)) out.push(`the add-on ${a.id} has no size and SHA-256`);
    if (!a.zip.url.startsWith(`https://${ADDON_HOST}/`) || !a.zip.url.includes(`/${a.version}/`)) out.push(`the add-on ${a.id} is not one version from the Comfy Registry`);
    if (!Object.values(r.graph).some((n) => n.class_type === a.node)) out.push(`the graph has no ${a.node}, so ComfyUI cannot say whether it has the add-on ${a.id}`);
    if (a.packages.some((p) => !PACKAGE.test(p))) out.push(`the add-on ${a.id} names a package pip could read as something else`);
  }
  if (r.untried && (r.measuredRecord || r.measured || !r.caution)) out.push('a recipe with no record says measured, or does not say what to expect');
  if (r.comfy !== undefined && !/^\d+\.\d+\.\d+$/.test(r.comfy)) out.push(`its ComfyUI "${r.comfy}" is not a version`);
  if (r.variants?.length) {
    for (const v of r.variants) {
      const resolved = applyVariant(r, v);
      for (const prob of recipeProblems({ ...resolved, variants: undefined })) out.push(`variant ${v.id}: ${prob}`);
    }
  }
  return out;
}

const GIB = 1024 ** 3;
const VENDOR_WORD: Record<'amd' | 'nvidia' | 'intel', string> = { amd: 'AMD', nvidia: 'NVIDIA', intel: 'Intel' };
type GpuLike = Pick<GpuFact, 'vendor' | 'name' | 'integrated' | 'dedicatedTotalBytes'>;
type HardwareLike = Pick<HardwareProfile, 'gpus' | 'sources'> | readonly GpuLike[];

/**
 * Whether an adapter name denotes integrated / APU graphics rather than a discrete card (N1, 2026-11-26):
 * matches AMD Radeon(TM) Graphics, Radeon(TM) 780M / 890M / 8060S / 8050S (Strix Halo) Graphics, Radeon Vega iGPUs,
 * and Intel UHD / HD / Iris / integrated Arc (140V / 140T) graphics — never discrete Radeon RX/PRO or Arc A/B cards.
 */
export function isIntegratedGpuName(name: string): boolean {
  const n = name.trim();
  if (!n) return false;
  if (/\b(?:uhd|hd|iris)(?:\(r\))?(?:\s+(?:xe|plus|pro))?\s+graphics\b|\bintel\(r\)\s+graphics\b|\bintel(?:\(r\))?\s+arc(?:\(tm\))?\s+\d{3}[tv]\b/i.test(n)) return true;
  if (/\bradeon\b/i.test(n) && !/\b(?:rx|pro|wx|instinct|fury|vii|r9|r7)\b/i.test(n)) {
    if (/\bradeon(?:\(tm\))?\s+(?:\d{3,4}[ms]|vega\s+\d+)\b/i.test(n)) return true;
    if (/\bradeon(?:\(tm\))?(?:\s+\w+)?\s+graphics\b/i.test(n)) return true;
  }
  return false;
}

/** Build a recipe with a variant's files applied to both `files` and `graph` (pure copy; leaves `r` untouched). */
function applyVariant(r: Recipe, v: RecipeVariant, cardGb?: number): Recipe {
  const graph = JSON.parse(JSON.stringify(r.graph)) as ApiGraph;
  for (const f of v.files) for (const at of f.at) if (graph[at.node] && at.input in graph[at.node]!.inputs) graph[at.node]!.inputs[at.input] = f.sub ?? f.name;
  const needs = v.measuredTier || v.untried || cardGb === undefined ? v.needs : { ...v.needs, line: `a ${v.needs.vramGiB} GB graphics card (measured); untried on ${cardGb} GB` };
  return { ...r, files: v.files, graph, needs, ...(v.measured ? { measured: v.measured } : { measured: undefined }) };
}

/**
 * The card Creative Studio judges from a hardware reading (2026-11-26):
 *  - An empty list (or a failed PowerShell read when looking for a non-NVIDIA build) is unknown (`null`), never "no card".
 *  - When a ComfyUI profile names a card or its install is an AMD/NVIDIA/Intel build, match that card first so two-card PCs
 *    give one answer whether ComfyUI is stopped or running.
 *  - Otherwise prefer the largest discrete AMD/NVIDIA card, then Intel/other discrete, then integrated (never refused).
 */
export function cardFromHardware(hw: HardwareLike | undefined | null, opts?: { preferVendor?: CardBuild; preferCard?: string }): MediaCardInfo | null {
  if (!hw) return null;
  const gpus: readonly GpuLike[] = Array.isArray(hw) ? hw : (hw as Pick<HardwareProfile, 'gpus'>).gpus;
  const sources = Array.isArray(hw) ? undefined : (hw as Pick<HardwareProfile, 'sources'>).sources;
  if (!gpus.length) return null;
  const psFailed = !!sources?.some((s) => /Win32_VideoController|PowerShell/i.test(s.name) && (s.state === 'failed' || s.state === 'timed-out'));
  const byMem = (a: GpuLike, b: GpuLike) => (b.dedicatedTotalBytes.value ?? -1) - (a.dedicatedTotalBytes.value ?? -1);
  const all = [...gpus].sort(byMem);
  const isInt = (g: GpuLike) => g.integrated.value === true || isIntegratedGpuName(g.name);
  const discrete = all.filter((g) => !isInt(g));
  const toInfo = (g: GpuLike, source: MediaCardSource, sourceNote: string): MediaCardInfo => ({
    name: g.name, vendor: g.vendor, memoryBytes: g.dedicatedTotalBytes.value ?? null,
    ...(isInt(g) ? { integrated: true as const } : {}),
    source, sourceNote,
  });
  const wantCard = opts?.preferCard?.trim().toLowerCase();
  if (wantCard) {
    const hit = all.find((g) => g.name.toLowerCase() === wantCard || g.name.toLowerCase().includes(wantCard) || wantCard.includes(g.name.toLowerCase()));
    if (hit) return toInfo(hit, 'profile', 'matched to this ComfyUI profile\'s card');
  }
  const wantVendor = opts?.preferVendor && opts.preferVendor !== 'cpu' ? opts.preferVendor : undefined;
  if (wantVendor) {
    const hit = discrete.find((g) => g.vendor === wantVendor);
    if (hit) return toInfo(hit, 'install', `matched to this ${VENDOR_WORD[wantVendor]} ComfyUI build`);
    if (psFailed) return null;
  }
  const amdNv = discrete.find((g) => g.vendor === 'amd' || g.vendor === 'nvidia');
  if (amdNv) return toInfo(amdNv, 'hardware', 'from this PC\'s graphics cards');
  if (discrete.length) return toInfo(discrete[0]!, 'hardware', 'from this PC\'s graphics cards');
  if (psFailed) return null;
  return toInfo(all[0]!, 'hardware', 'integrated graphics on this PC');
}

/** The card reported by a running ComfyUI's /system_stats (the exact card ComfyUI runs on, even on a two-card PC). */
export function cardFromComfyStats(stats: ComfyStats | undefined): MediaCardInfo | null {
  if (!stats?.device && !stats?.vramTotal) return null;
  const name = stats.device?.replace(/^[a-z]+:\d+\s+/i, '').replace(/\s*:\s*[a-z_]+$/i, '').trim() || 'Graphics card';
  const vendor: MediaCardInfo['vendor'] = /nvidia|geforce|rtx|gtx|quadro/i.test(name) ? 'nvidia' : /amd|radeon|rx\b/i.test(name) ? 'amd' : /intel|arc\b/i.test(name) ? 'intel' : 'other';
  const integrated = isIntegratedGpuName(name) ? true : undefined;
  return { name, vendor, memoryBytes: stats.vramTotal ?? null, ...(integrated ? { integrated: true as const } : {}), source: 'comfyui', sourceNote: 'the card ComfyUI runs on' };
}

/** Find the first variant whose complete file set is already present (`hasFiles`), deduplicated by file names. */
function findPresentVariant(r: Recipe, hasFiles: (candidate: Recipe) => boolean): { v: RecipeVariant; applied: Recipe } | undefined {
  if (!r.variants?.length) return undefined;
  const seen = new Set<string>();
  for (const v of r.variants) {
    const key = v.files.map((f) => f.name).join('|');
    if (seen.has(key)) continue;
    seen.add(key);
    const applied = applyVariant(r, v);
    if (hasFiles(applied)) return { v, applied };
  }
  return undefined;
}

const vendorListText = (vendors: readonly ('amd' | 'nvidia')[]): string => vendors.map((v) => VENDOR_WORD[v]).join(' or ');

/**
 * Resolve a recipe for this PC's graphics card (2026-11-26, small-card pictures):
 *  - Own workflows stay unchanged.
 *  - Unknown card (`card === undefined`: no hardware reader; `card === null`: hardware reading failed/empty):
 *      - Always respect whichever file set is already present on this PC (`hasFiles`) so a failed read never hides
 *        installed small files behind a 20.7 GB download (N3).
 *      - When `card === null` (reading failed) and neither set is on disk, offer the smaller variant with a plain note
 *        instead of steering the person into the larger download.
 *  - `measured` is only claimed when the card is discrete, its VRAM is in the measured band, AND its maker matches the
 *    record's `measuredVendors` (N1 + N2). Everything else is `unmeasured` with an honest caution; nothing is refused.
 *  - When `hasFiles` reports an alternate set is already present while the card-preferred set is not, keep those existing
 *    files active with a clear note (F2).
 */
export function resolveRecipeForCard(r: Recipe, card: MediaCardInfo | null | undefined, hasFiles?: (candidate: Recipe) => boolean): Recipe {
  if (r.own) return r;
  const fullSet = r.fullSet ?? 'full-precision files';
  if (!card) {
    // N3: unknown card still checks files already on this PC
    if (hasFiles) {
      if (hasFiles(r)) {
        if (card === null) {
          return {
            ...r, measured: undefined,
            fit: { status: 'unmeasured', note: `This PC's graphics card could not be read; using the ${fullSet} already on this PC.` },
          };
        }
        return r;
      }
      const hit = findPresentVariant(r, hasFiles);
      if (hit) {
        return {
          ...hit.applied, measured: undefined,
          fit: {
            status: 'unmeasured', variant: `${hit.v.label} (already on this PC)`,
            note: `This PC's graphics card could not be read; using the ${bytesText(recipeBytes(hit.applied))} small file set already on this PC.`,
          },
        };
      }
    }
    // N3: failed reading with neither set present — offer the smaller set instead of blindly steering into 20.7 GB
    if (card === null) {
      if (r.variants?.length) {
        const v = r.variants[0]!;
        const applied = applyVariant(r, v);
        return {
          ...applied,
          needs: { ...v.needs, line: `a ${v.needs.vramGiB} GB graphics card (card not read yet)` },
          measured: undefined,
          fit: {
            status: 'unmeasured', variant: v.label,
            note: `This PC's graphics card could not be read, so Lattice Aspect is offering the smaller ${bytesText(recipeBytes(applied))} file set instead of the ${bytesText(recipeBytes(r))} ${fullSet}. Once ComfyUI runs or the card reading succeeds, Lattice Aspect will match your card.`,
          },
        };
      }
      return {
        ...r, measured: undefined,
        fit: { status: 'unmeasured', note: `This PC's graphics card could not be read; ${r.model} needs ${r.needs?.line ?? 'a large discrete graphics card'}.` },
      };
    }
    return r;
  }
  const src = card.sourceNote ? { cardSource: card.sourceNote } : {};
  const isDiscreteAmdNv = !card.integrated && (card.vendor === 'amd' || card.vendor === 'nvidia');
  if (card.memoryBytes === null || card.memoryBytes <= 0) {
    const note = !isDiscreteAmdNv
      ? `Not measured on ${card.name}; Lattice Aspect could not read its dedicated memory. Runs may be slow or fail with out-of-memory — start at Draft.`
      : `Could not read how much memory ${card.name} has; showing the default model files.`;
    return { ...r, measured: undefined, fit: { status: 'unmeasured', card: card.name, ...src, note } };
  }
  const vramGiB = card.memoryBytes / GIB;
  const cardGb = Math.max(1, Math.round(vramGiB));
  if (!r.needs || vramGiB >= r.needs.vramGiB - 0.8) {
    // F2: if the person already has a smaller variant's files on disk (and not the full set), keep using them with a note
    if (hasFiles && !hasFiles(r)) {
      const hit = findPresentVariant(r, hasFiles);
      if (hit) {
        return {
          ...hit.applied,
          measured: undefined,
          fit: {
            status: 'unmeasured', variant: `${hit.v.label} (already in ComfyUI)`, card: card.name, cardGb, ...src,
            note: `Using the ${bytesText(recipeBytes(hit.applied))} small file set already in ComfyUI on your ${card.name} (${cardGb} GB). Your card has room for the ${fullSet} (${bytesText(recipeBytes(r))}) if you add them.`,
          },
        };
      }
    }
    const maker = isDiscreteAmdNv ? (card.vendor as 'amd' | 'nvidia') : undefined;
    const minMeasured = (maker && r.measuredVendorMinVramGiB?.[maker]) ?? r.measuredMinVramGiB ?? (r.needs ? r.needs.vramGiB - 0.8 : 0);
    const makerMatches = !!maker && !!r.measuredVendors?.includes(maker);
    if (makerMatches && r.measuredRecord && vramGiB >= minMeasured) {
      return { ...r, fit: { status: 'measured', record: r.measuredRecord, card: card.name, cardGb, ...src } };
    }
    if (r.untried) return { ...r, fit: { status: 'unmeasured', card: card.name, cardGb, ...src, note: `Lattice Aspect has not run it on any card yet. ${r.caution}` } };
    const recMaker = r.measuredVendors?.length ? `${vendorListText(r.measuredVendors)} ` : '';
    const recCards = r.measuredCards ?? `a 32 GB ${recMaker}card`;
    const makerNote = maker && r.makerNote?.[maker] ? ` ${r.makerNote[maker]}` : '';
    const note = !isDiscreteAmdNv
      ? `Not measured on ${card.name} (${cardGb} GB). Lattice Aspect has only measured ${r.model} on ${r.measuredCards ?? `a 32 GB ${recMaker}discrete card`}; runs may be slow or fail with out-of-memory — start at Draft.`
      : vramGiB >= minMeasured && !makerMatches
        ? `Not measured on ${card.vendor === 'nvidia' ? 'an NVIDIA' : 'an AMD'} card yet (${r.model} was measured on ${recCards}).${makerNote}`
        : `Estimated for a ${cardGb} GB card, but not yet measured on ${cardGb} GB (${r.model}'s full files were measured on ${recCards}).${makerNote}`;
    return { ...r, measured: undefined, fit: { status: 'unmeasured', card: card.name, cardGb, ...src, note } };
  }
  if (r.variants?.length) {
    const v = r.variants.find((x) => vramGiB >= x.minVramGiB) ?? r.variants[r.variants.length - 1]!;
    const applied = applyVariant(r, v, cardGb);
    // F2: if the person already has the full-precision files on disk (and not the small set), keep using them with a clear note
    if (hasFiles && hasFiles(r) && !hasFiles(applied)) {
      return {
        ...r,
        measured: undefined,
        fit: {
          status: 'unmeasured', variant: v.untried ? `The ${fullSet} (already in ComfyUI)` : 'Full precision (already in ComfyUI)', card: card.name, cardGb, ...src,
          note: v.untried ? `Using the ${fullSet} (${bytesText(recipeBytes(r))}) already in ComfyUI on your ${card.name} (${cardGb} GB). Not measured on ${cardGb} GB: ComfyUI keeps what the card has no room for in RAM. A smaller ${bytesText(recipeBytes(applied))} set is published too, which leaves more RAM free.` : `Using the full-precision files (${bytesText(recipeBytes(r))}) already in ComfyUI on your ${card.name} (${cardGb} GB). Full precision is not measured on ${cardGb} GB (on 16 GB with dynamic VRAM off it hit the free-RAM guard); the smaller ${bytesText(recipeBytes(applied))} set is measured for an NVIDIA 16 GB card.`,
        },
      };
    }
    const on = v.measuredOn;
    if (on && isDiscreteAmdNv && card.vendor === on.vendor && vramGiB >= on.minVramGiB && vramGiB <= on.maxVramGiB) {
      return { ...applied, needs: { ...v.needs, line: on.needsLine }, measured: on.measured, fit: { status: 'measured', record: on.record, variant: v.label, card: card.name, cardGb, ...src } };
    }
    const inMeasuredBand = v.measuredTier && !!v.measuredRecord && (v.measuredMaxVramGiB === undefined || vramGiB <= v.measuredMaxVramGiB);
    const makerMatches = isDiscreteAmdNv && !!v.measuredVendors?.includes(card.vendor as 'amd' | 'nvidia');
    if (makerMatches && inMeasuredBand) {
      return { ...applied, fit: { status: 'measured', record: v.measuredRecord, variant: v.label, card: card.name, cardGb, ...src } };
    }
    const recMaker = v.measuredVendors?.length ? `${vendorListText(v.measuredVendors)} ` : '';
    const note = !isDiscreteAmdNv
      ? `Not measured on ${card.name} (${cardGb} GB). Uses the ${bytesText(recipeBytes(applied))} small file set; ${v.untried ? `Lattice Aspect has ${on ? `run it on ${on.cards} only` : 'not measured it on any card yet'} — start at Draft.` : 'Lattice Aspect has only measured it on an NVIDIA 16 GB discrete card — start at Draft (0.5 MP).'}`
      : inMeasuredBand && !makerMatches
        ? `Not measured on ${card.vendor === 'amd' ? 'an AMD' : 'an NVIDIA'} card yet. Uses the ${bytesText(recipeBytes(applied))} small file set (measured on a 16 GB ${recMaker}card); performance and memory use on ${card.vendor === 'amd' ? 'AMD' : 'NVIDIA'} are unmeasured — start at Draft or Standard first.`
        : v.measuredTier && v.measuredMaxVramGiB !== undefined && vramGiB > v.measuredMaxVramGiB
          ? `Uses the ${bytesText(recipeBytes(applied))} small file set (measured on a 16 GB ${recMaker}card); not yet measured on a ${cardGb} GB card. Full precision peaked at 19.6 GiB on a 32 GB AMD card.`
          : v.caution ? v.caution(cardGb) : `Not measured on a ${cardGb} GB card yet.`;
    const needs = v.measuredTier && (!makerMatches || (v.measuredMaxVramGiB !== undefined && vramGiB > v.measuredMaxVramGiB))
      ? { ...v.needs, line: `a 16 GB ${recMaker}graphics card (measured); untried on ${card.vendor === 'amd' && inMeasuredBand ? `AMD ${cardGb} GB` : `${cardGb} GB`}` }
      : applied.needs;
    return { ...applied, needs, measured: undefined, fit: { status: 'unmeasured', variant: v.label, card: card.name, cardGb, ...src, note } };
  }
  if (r.untried) return { ...r, fit: { status: 'unmeasured', card: card.name, cardGb, ...src, note: `Lattice Aspect has not run it on any card yet, and ${cardGb} GB is less than it is meant for (${r.needs.line}). ${r.caution}` } };
  const recMaker = r.measuredVendors?.length ? `${vendorListText(r.measuredVendors)} ` : '';
  const note = !isDiscreteAmdNv
    ? `Not measured on ${card.name} (${cardGb} GB); ${r.model} was only run on ${r.measuredCards ?? `a 32 GB ${recMaker}discrete card`} (${r.needs.line}). It may be very slow or run out of memory — try Draft and a short length first.`
    : `Not measured on a ${cardGb} GB card; ${r.model} was only run on ${r.measuredCards ?? `a 32 GB ${recMaker}card`} (${r.needs.line}). It may be very slow or run out of memory — try Draft and a short length first.`;
  return { ...r, measured: undefined, fit: { status: 'unmeasured', card: card.name, cardGb, ...src, note } };
}

/**
 * The shipped recipes in the order a person sees them for this PC's card (2026-12-26): the ones measured on a card like it
 * first, then the ones the card has room for, then the rest from the smallest up (of two alike, one that has run before one nobody has tried
 * yet, then the smaller download);
 * RECIPES' own order otherwise (a model that ran here in a smaller file set after the ones that ran in their own files), and always when no card was asked about. The first of a kind is the one Creative Studio opens
 * on, so a 16 GB card opens on Wan 2.2 5B, the smallest download with no permission to ask for first, not on MiniMax H3.
 */
export function cardFirst(recipes: readonly Recipe[]): Recipe[] {
  const rank = (r: Recipe) => (!r.fit || r.fit.status === 'measured' ? 0 : (r.needs?.vramGiB ?? 0) <= (r.fit.cardGb ?? 0) ? 1 : 1 + (r.needs?.vramGiB ?? 0));
  return [...recipes].sort((a, b) => rank(a) - rank(b) || (rank(a) > 0 ? Number(!!a.untried) - Number(!!b.untried) || recipeBytes(a) - recipeBytes(b) : Number(!!a.fit?.variant) - Number(!!b.fit?.variant)));
}

/**
 * The graph a run sends: the recipe's own, with each control's value set at its place and each file named as ComfyUI lists it
 * (`found`: file name -> the name in ComfyUI's list, for one kept in a subfolder). The value's type is the one already there;
 * links and every other value are untouched, and the recipe's graph is not changed (a copy is returned). Throws a sentence
 * when a value is refused.
 */
export function recipeGraph(r: Recipe, values: StudioValues, found: Record<string, string> = {}, picture?: { name: string; strength: number }): { graph: ApiGraph; settings: Array<NodeInput & { label: string; value: SettingValue }> } {
  const graph = JSON.parse(JSON.stringify(r.graph)) as ApiGraph;
  const settings: Array<NodeInput & { label: string; value: SettingValue }> = [];
  const put = (at: NodeInput, value: SettingValue, label: string) => {
    const p = plainAt(graph, at);
    if ('problem' in p) throw new Error(`${r.name} cannot take ${label}: ${p.problem}.`);
    if (typeof p.value !== typeof value) throw new Error(`${r.name} cannot take ${label}: node ${at.node}'s "${at.input}" holds a ${typeof p.value}.`);
    graph[at.node]!.inputs[at.input] = value;
    settings.push({ ...at, label, value });
  };
  for (const c of r.controls) {
    const v = values[c.id];
    const bad = controlProblem(c, v);
    if (bad) throw new Error(bad);
    if (c.kind === 'choice') for (const s of c.options.find((o) => o.id === v)!.sets) put(s, s.value, c.label);
    else put(c.at, c.kind === 'prompt' ? (v as string).trim() : (v as SettingValue), c.label);
  }
  for (const f of r.files) {
    const listed = found[f.name];
    if (listed && listed !== f.name && !f.sub) for (const at of f.at) put(at, listed, f.role);
  }
  if (picture && r.picture) {
    const { load, resize, latent, sampler, frame, vae } = r.picture;
    graph[load] = { class_type: 'LoadImage', inputs: { image: picture.name } };
    graph[resize] = { class_type: 'ImageScale', inputs: { image: [load, 0], upscale_method: 'lanczos', width: [frame, 0], height: [frame, 1], crop: 'center' } };
    graph[latent] = { class_type: 'VAEEncode', inputs: { pixels: [resize, 0], vae: [vae, 0] } };
    graph[sampler]!.inputs.denoise = picture.strength;
    settings.push({ node: sampler, input: 'denoise', label: 'How much to change', value: picture.strength });
  }
  return { graph, settings };
}

// ------------------------------------------------------------------------------------------------ readiness

/** What a ComfyUI listed in each model folder (and, under viaKey, what a loader of an own workflow offers; under addonKey, the
 * add-on's own id when ComfyUI has its node): the names, or null when it could not say. */
export type FolderListing = Partial<Record<ModelFolder | `via:${string}` | `addon:${string}`, string[] | null>>;
export type Readiness = 'ready' | 'missing' | 'unknown';
export interface FileMatch extends RecipeFile { found?: string }

const lastPart = (name: string) => name.split(/[\\/]/).pop()!.toLowerCase();
const slashed = (name: string) => name.replace(/\\/g, '/').toLowerCase();

/**
 * Whether a ComfyUI has every file a recipe needs, by what it listed: a file is there when its folder's list holds its exact
 * name, or a name in a subfolder ending in it (compared without case, either slash); that listed name is what a run sends.
 * A file that must be in a folder of its own (`sub`) is there only at that place. A folder ComfyUI could not list leaves its
 * files unknown; a known missing file, or an add-on ComfyUI does not have, wins over an unknown one.
 */
export function matchFiles(r: Recipe, listing: FolderListing): { readiness: Readiness; files: FileMatch[]; missing: RecipeFile[]; found: Record<string, string>; addons: RecipeAddon[] } {
  const files: FileMatch[] = [], missing: RecipeFile[] = [], found: Record<string, string> = {};
  let unknown = false;
  for (const f of r.files) {
    const list = listing[f.via ? viaKey(f.via) : f.folder];
    if (!Array.isArray(list)) { unknown = true; files.push({ ...f }); continue; }
    const hit = f.sub ? list.find((n) => slashed(n) === slashed(`${f.sub}/${f.name}`)) : list.find((n) => n === f.name) ?? list.find((n) => lastPart(n) === f.name.toLowerCase());
    if (hit) { found[f.name] = hit; files.push({ ...f, found: hit }); } else { missing.push(f); files.push({ ...f }); }
  }
  const addons: RecipeAddon[] = [];
  for (const a of r.addons ?? []) { const has = listing[addonKey(a)]; if (!Array.isArray(has)) unknown = true; else if (!has.includes(a.id)) addons.push(a); }
  return { readiness: missing.length || addons.length ? 'missing' : unknown ? 'unknown' : 'ready', files, missing, found, addons };
}

/** Why a ComfyUI is too old for a recipe, in a sentence, or undefined (also when its version is not known). */
export function comfyTooOld(r: Pick<Recipe, 'model' | 'comfy'>, version: string | undefined): string | undefined {
  const parts = (v: string | undefined) => /^v?(\d+)\.(\d+)(?:\.(\d+))?/.exec(v ?? '')?.slice(1).map((x) => Number(x ?? 0));
  const want = parts(r.comfy), has = parts(version);
  if (!want || !has) return undefined;
  const i = want.findIndex((x, k) => x !== has[k]);
  return i >= 0 && has[i]! < want[i]! ? `${r.model} needs ComfyUI ${want[0]}.${want[1]} or newer, and this one is ${version}. Update ComfyUI first.` : undefined;
}

/** The total of a recipe's file sizes it knows, in bytes. */
export const recipeBytes = (r: Recipe): number => r.files.reduce((n, f) => n + (f.bytes ?? 0), 0);

/** A download size as Hugging Face shows it, in decimal units: "20.96 GB", "605 MB". */
export function bytesText(n: number): string {
  if (n >= 1e9) return `${(n / 1e9).toFixed(n >= 1e11 ? 0 : n >= 1e10 ? 1 : 2)} GB`;
  if (n >= 1e6) return `${Math.round(n / 1e6)} MB`;
  return `${Math.max(1, Math.round(n / 1e3))} KB`;
}
