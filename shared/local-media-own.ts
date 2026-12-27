import {
  PROMPT_ID, PROMPT_INPUT_NAMES, SETTING_MAX_CHARS, discoverSettings, historyFiles, isLengthSetting, settingLabel, workflowProblemOrGraph,
  type ApiGraph, type ExposedSetting, type MediaRunFile, type WorkflowSetting,
} from './local-media-generate.js';
import type { ModelFolder, Recipe, RecipeControl, RecipeFile, RecipeKind } from './local-media-recipes.js';

/**
 * Workflows move between Image and video's two modes (2026-11-23; docs/LOCAL-MEDIA.md, "Moving workflows between the modes").
 * The owner's vision text that day: "Workflows can move between these experiences, allowing complex pipelines to power
 * approachable creative interfaces."
 *
 * - From the Advanced Workflow Editor: ComfyUI's own page is another origin, so the app cannot ask it for its graph. ComfyUI
 *   keeps, in its own history (GET /history, in memory while it runs), the exact API-form graph of every run it executed.
 *   Add to Creative Studio reads that and stores the newest good run's graph in the one store of the owner's own workflows
 *   (Setup's Your own workflows), the same kind of entry a pasted export makes. What ComfyUI 0.42.1 keeps of a run (its
 *   server.py, execution.py and main.py, read): `prompt` [number, prompt_id, graph, extra_data, outputs_to_execute] (the
 *   sign-in keys a client sent are taken out before it is kept), `outputs` (each node's files), `status` (status_str
 *   'success' or 'error', completed, and messages with execution_start / execution_success / execution_error /
 *   execution_interrupted and their timestamps in ms) and `meta`. extra_data holds create_time (ms), client_id, the editor's
 *   own graph (extra_pnginfo.workflow: its id, nodes and links, no name) and workflow_metadata (ComfyUI makes it
 *   { workflow_id }; a client may attach its own, up to 256 bytes). ComfyUI's page sends no workflow name, so a title is read
 *   only from workflow_metadata.title or .name when a client put one there; otherwise the name starts from the save node's
 *   file name prefix.
 * - Into Creative Studio: each own workflow that saves a picture or a video is a model card (ownRecipe), with the settings it
 *   exposes drawn as the Studio's controls, its model files checked against what its own loaders list, and Create sending it
 *   exactly as a shipped recipe is sent.
 *
 * Pure: the page and the service use the same functions.
 */

/** A Studio model made from an own workflow is named "own-" and the workflow's id. */
export const OWN_PREFIX = 'own-';
export const ownRecipeId = (workflow: string): string => `${OWN_PREFIX}${workflow}`;
export const ownWorkflowOf = (recipe: unknown): string | undefined => (typeof recipe === 'string' ? /^own-([a-f0-9]{8})$/.exec(recipe)?.[1] : undefined);

/** How many of ComfyUI's newest runs are read, and how many good ones are offered (the newest and the few before it). Read
 * 20 since 2026-11-23: the runs the app sent itself are left out, so a few Studio pictures after a run in the editor do not
 * push it out of reach. */
export const EDITOR_HISTORY_ITEMS = 20;
export const EDITOR_OFFERED = 5;

export const NOTHING_RAN_TEXT = 'Nothing has run in this ComfyUI yet: run the workflow once in the editor, then click Add to Creative Studio.';

/** With no run from the editor but runs the app sent itself: said plainly, and no Studio run is offered in its place. */
export const noEditorRunText = (ours: number): string =>
  `Nothing has run from the editor in this ComfyUI yet: ${ours === 1 ? 'its one recent run came' : `its ${ours} recent runs came`} from Creative Studio or Your own workflows, which have ${ours === 1 ? 'it' : 'them'} already. Run the workflow once in the editor, then press Look again.`;

/** The quiet line under the runs offered, when some were left out because the app sent them. */
export const oursLeftOutText = (ours: number): string =>
  `${ours === 1 ? 'One run' : `${ours} runs`} from Creative Studio or Your own workflows ${ours === 1 ? 'is' : 'are'} left out: only runs from the editor are offered.`;

const PLAIN = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);
// eslint-disable-next-line no-control-regex
const CONTROL = /[\0-\x1f\x7f]/;

// ------------------------------------------------------------------------------------------------ what a workflow makes

/** A save node of a video: ComfyUI's SaveVideo and SaveWEBM, Video Helper Suite's VHS_VideoCombine, and any class that saves,
 * combines or writes a video by its name. */
const isVideoSave = (c: string) => c === 'SaveWEBM' || c === 'VHS_VideoCombine' || (/video/i.test(c) && /save|combine|write|export/i.test(c));
/** A save (or preview) node of a picture: SaveImage, PreviewImage, the animated pictures, and any class that saves or previews
 * an image by its name. */
const isImageSave = (c: string) => /^(?:SaveImage|PreviewImage|SaveAnimatedWEBP|SaveAnimatedPNG)$/.test(c) || (/image/i.test(c) && /save|preview/i.test(c));

/** The graph's save nodes: each node's id, class, what it makes and the start of its file name. */
export function saveNodes(graph: ApiGraph): Array<{ node: string; classType: string; kind: RecipeKind; prefix?: string }> {
  const out: Array<{ node: string; classType: string; kind: RecipeKind; prefix?: string }> = [];
  for (const [node, n] of Object.entries(graph)) {
    const c = n.class_type;
    const kind: RecipeKind | undefined = isVideoSave(c) ? 'video' : isImageSave(c) ? 'image' : undefined;
    if (!kind) continue;
    const p = n.inputs.filename_prefix;
    out.push({ node, classType: c, kind, ...(typeof p === 'string' && p.trim() ? { prefix: p.trim() } : {}) });
  }
  return out;
}

/** Whether a workflow makes a picture or a video, by its save nodes (a video wins over a picture beside it); then, for a run,
 * by the files it saved. Undefined when it saves neither. */
export function workflowMakes(graph: ApiGraph, files: readonly MediaRunFile[] = []): RecipeKind | undefined {
  const saves = saveNodes(graph);
  if (saves.some((s) => s.kind === 'video')) return 'video';
  if (saves.some((s) => s.kind === 'image')) return 'image';
  if (files.some((f) => f.kind === 'video')) return 'video';
  if (files.some((f) => f.kind === 'image')) return 'image';
  return undefined;
}

// ------------------------------------------------------------------------------------------------ its model files

const MODEL_FILE = /\.(?:safetensors|ckpt|pt|pth|bin|gguf|sft|onnx)$/i;

/** The model folder a loader's input reads, and what the file is in a few words. */
function folderOf(classType: string, input: string): { folder: ModelFolder; role: string } {
  if (classType === 'CLIPVisionLoader') return { folder: 'clip_vision', role: 'a vision encoder' };
  if (classType === 'UpscaleModelLoader') return { folder: 'upscale_models', role: 'an upscale model' };
  if (input === 'ckpt_name') return { folder: 'checkpoints', role: 'the checkpoint' };
  if (input === 'unet_name') return { folder: 'diffusion_models', role: 'the diffusion model' };
  if (/^clip_name\d?$/.test(input)) return { folder: 'text_encoders', role: 'a text encoder' };
  if (input === 'vae_name') return { folder: 'vae', role: 'the VAE' };
  if (input === 'lora_name') return { folder: 'loras', role: 'a LoRA' };
  if (input === 'control_net_name') return { folder: 'controlnet', role: 'a ControlNet' };
  if (input === 'style_model_name') return { folder: 'style_models', role: 'a style model' };
  return { folder: 'models', role: 'a model file' };
}

/**
 * The model files a workflow names: every plain input whose value is a model file's name (.safetensors, .ckpt, .gguf and the
 * like), each checked against the list its own loader offers (GET /object_info/<class>), which holds for a custom loader too.
 */
export function ownFiles(graph: ApiGraph): RecipeFile[] {
  const out: RecipeFile[] = [];
  for (const [node, n] of Object.entries(graph)) {
    for (const [input, value] of Object.entries(n.inputs)) {
      if (typeof value !== 'string' || !MODEL_FILE.test(value.trim()) || value.length > 1024 || CONTROL.test(value)) continue;
      const same = out.find((f) => f.name === value && f.via?.classType === n.class_type && f.via.input === input);
      if (same) { same.at.push({ node, input }); continue; }
      out.push({ name: value, ...folderOf(n.class_type, input), at: [{ node, input }], via: { classType: n.class_type, input } });
      if (out.length >= 60) return out;
    }
  }
  return out;
}

// ------------------------------------------------------------------------------------------------ its controls

const NEGATIVE = /negative/i;
const isNegative = (s: WorkflowSetting) => s.input === 'negative' || NEGATIVE.test(s.title ?? '');

/** The setting read as the workflow's description: the first exposed long text, else the first exposed prompt input; never a
 * negative prompt or a file name's start. */
export function descriptionSetting(exposed: readonly WorkflowSetting[]): WorkflowSetting | undefined {
  const texts = exposed.filter((s) => s.kind === 'string' && s.input !== 'filename_prefix' && !isNegative(s));
  return texts.find((s) => s.long && PROMPT_INPUT_NAMES.includes(s.input)) ?? texts.find((s) => s.long) ?? texts.find((s) => PROMPT_INPUT_NAMES.includes(s.input));
}

const SEEDS = ['seed', 'noise_seed'];
const MAIN_NUMBERS: Record<string, string> = { width: 'Width', height: 'Height', steps: 'Steps', megapixels: 'Megapixels' };

/**
 * The Studio's controls for the settings an own workflow exposes (those ticked: at first the discovery's starting ticks, then
 * whatever the owner ticks in its settings), in the graph's order: its description as the prompt, a seed with the dice, the
 * size, the steps and a length as numbers; the rest under More settings (a negative prompt and the other texts, the other
 * numbers, the switches). The owner's own label wins; a control's id is its node and input.
 */
export function ownControls(exposed: readonly WorkflowSetting[]): RecipeControl[] {
  const out: RecipeControl[] = [];
  const description = descriptionSetting(exposed);
  for (const s of exposed) {
    const id = `${s.node}:${s.input}`, at = { node: s.node, input: s.input }, own = s.label;
    if (s === description) { out.push({ id, kind: 'prompt', label: own || 'Description', at, maxChars: SETTING_MAX_CHARS, placeholder: 'Describe what you want.', default: String(s.value) }); continue; }
    if (s.kind === 'int' && SEEDS.includes(s.input)) { out.push({ id, kind: 'seed', label: own || 'Seed', at }); continue; }
    if (s.kind === 'int' || s.kind === 'float') {
      const main = MAIN_NUMBERS[s.input] ?? (isLengthSetting(s) ? 'Length' : undefined);
      out.push({ id, kind: 'number', label: own || main || settingLabel(s), at, number: s.kind, default: s.value as number, ...(main ? {} : { more: true }), hint: `${s.classType}, node ${s.node}, input ${s.input}` });
      continue;
    }
    if (s.kind === 'boolean') { out.push({ id, kind: 'toggle', label: own || settingLabel(s), at, default: s.value === true, more: true, hint: `${s.classType}, node ${s.node}, input ${s.input}` }); continue; }
    const label = own || (isNegative(s) && s.input !== 'filename_prefix' ? 'Negative prompt' : s.input === 'filename_prefix' ? 'File name start' : settingLabel(s));
    out.push({ id, kind: 'text', label, at, default: String(s.value), ...(s.long ? { long: true } : {}), maxChars: SETTING_MAX_CHARS, more: true, hint: `${s.classType}, node ${s.node}, input ${s.input}` });
  }
  return out;
}

/** An own workflow as the store keeps it (server/local-media/generate.ts). */
export interface OwnWorkflowData { id: string; name: string; addedAt: string; graph: ApiGraph; exposed: readonly ExposedSetting[] }

/**
 * An own workflow as a Creative Studio model: its name, what it makes, its controls, its model files and its graph. Undefined
 * when it saves neither a picture nor a video (it stays under Setup's Your own workflows).
 */
export function ownRecipe(w: OwnWorkflowData): Recipe | undefined {
  const kind = workflowMakes(w.graph);
  if (!kind) return undefined;
  const { settings } = discoverSettings(w.graph, w.exposed);
  return {
    id: ownRecipeId(w.id), name: w.name, model: w.name, kind, summary: `${kind === 'video' ? 'A video' : 'A picture'} from your ComfyUI workflow.`,
    own: { workflow: w.id, nodes: Object.keys(w.graph).length, addedAt: w.addedAt },
    files: ownFiles(w.graph), controls: ownControls(settings.filter((s) => s.exposed)), graph: w.graph,
  };
}

// ------------------------------------------------------------------------------------------------ ComfyUI's history

/** One run ComfyUI kept, as Add to Creative Studio offers it. */
export interface EditorRun {
  promptId: string;
  /** When it ended (or was queued), by ComfyUI's own timestamps, in ms. */
  at?: number;
  nodes: number;
  /** What it makes, by its save nodes or the files it saved. */
  makes?: RecipeKind;
  /** The files it saved, as its history names them. */
  files: MediaRunFile[];
  /** The name Add starts with. */
  name: string;
  /** A title the run's record carried (workflow_metadata.title or .name), when it did. */
  title?: string;
  /** Why it cannot be added, when it cannot. */
  problem?: string;
}

export interface EditorRunView extends EditorRun {
  /** A picture or a video of its result, through the service, when it saved one. */
  thumb?: { url: string; kind: 'image' | 'video' };
}

export interface EditorRunsReport {
  profile: string;
  profileName: string;
  /** The runs that finished without an error, newest first: the first is "the workflow you just ran". */
  runs: EditorRunView[];
  /** How many of the runs read ended with an error or were interrupted (not offered). */
  failed: number;
  /** How many of the runs read Lattice Aspect sent itself (Creative Studio's, Your own workflows'): left out, since they are not
   * runs in the editor. Optional for a report from before 2026-11-23. */
  ours?: number;
  /** How many runs ComfyUI is running or holding in its queue now. */
  queued: number;
  limits: { read: number; offered: number };
}

export interface EditorAdded { workflow: string; recipe: string; name: string; makes: RecipeKind }

/** The title a run's record carries: workflow_metadata.title or .name, a line of text (ComfyUI's page puts none there). */
function titleOf(extra: unknown): string | undefined {
  const meta = PLAIN(extra) && PLAIN(extra.workflow_metadata) ? extra.workflow_metadata : undefined;
  for (const k of ['title', 'name']) {
    const v = meta?.[k];
    if (typeof v === 'string' && v.trim() && v.length <= 200 && !CONTROL.test(v)) return v.trim().slice(0, 80);
  }
  return undefined;
}

/** When a run ended: execution_success's (or the error's) timestamp, else when it was queued (extra_data.create_time). */
function endedAt(status: Record<string, unknown>, extra: unknown): number | undefined {
  const messages = Array.isArray(status.messages) ? status.messages : [];
  for (const m of [...messages].reverse()) {
    if (Array.isArray(m) && ['execution_success', 'execution_error', 'execution_interrupted'].includes(m[0] as string) && PLAIN(m[1]) && Number.isFinite(m[1].timestamp)) return m[1].timestamp as number;
  }
  const t = PLAIN(extra) ? extra.create_time : undefined;
  return typeof t === 'number' && Number.isFinite(t) ? t : undefined;
}

/** A name to start with, from the start of a save node's file name ("studio/Fox_Portrait" -> "Fox Portrait"), unless it is
 * ComfyUI's default ("ComfyUI"). */
export function prefixName(graph: ApiGraph, makes?: RecipeKind): string | undefined {
  const saves = saveNodes(graph);
  for (const s of [...saves.filter((x) => x.kind === makes), ...saves]) {
    const words = s.prefix?.split(/[\\/]/).filter(Boolean).pop()?.replace(/[_-]+/g, ' ').replace(/\s+/g, ' ').trim();
    if (words && words.toLowerCase() !== 'comfyui' && !CONTROL.test(words)) return words.slice(0, 80);
  }
  return undefined;
}

/** The name Add starts with: the run's title, else its save node's prefix, else "My picture workflow"; with a number after it
 * when an own workflow already has that name. */
export function runName(graph: ApiGraph, opts: { title?: string; makes?: RecipeKind; taken?: readonly string[] } = {}): string {
  const base = (opts.title || prefixName(graph, opts.makes) || `My ${opts.makes === 'video' ? 'video' : 'picture'} workflow`).slice(0, 76);
  const taken = new Set((opts.taken ?? []).map((n) => n.toLowerCase()));
  if (!taken.has(base.toLowerCase())) return base;
  for (let i = 2; i < 1000; i++) if (!taken.has(`${base} ${i}`.toLowerCase())) return `${base} ${i}`;
  return base;
}

/** The graph a run of ComfyUI's history holds (prompt[2]), when it is one. */
export const historyGraph = (entry: unknown): unknown => (PLAIN(entry) && Array.isArray(entry.prompt) ? entry.prompt[2] : undefined);

/** Whether a history entry finished without an error: status 'success', completed, and no error or interrupt among its messages. */
export function finishedWell(entry: unknown): boolean {
  if (!PLAIN(entry) || !PLAIN(entry.status)) return false;
  const s = entry.status;
  if (s.status_str !== 'success' || s.completed === false) return false;
  const messages = Array.isArray(s.messages) ? s.messages : [];
  return !messages.some((m) => Array.isArray(m) && (m[0] === 'execution_error' || m[0] === 'execution_interrupted'));
}

/**
 * What GET /history?max_items=N answers, as Add to Creative Studio offers it: the runs that finished without an error, newest
 * first (by ComfyUI's own timestamps, its order when they tie), at most `offered`, each with what it saved, its nodes, the name
 * Add starts with and why it cannot be added when it cannot; and how many ended with an error. Never throws.
 */
export function readEditorHistory(answer: unknown, opts: { offered?: number; taken?: readonly string[]; ours?: (promptId: string) => boolean } = {}): { runs: Array<EditorRun & { graph?: ApiGraph }>; failed: number; ours: number } {
  const runs: Array<EditorRun & { graph?: ApiGraph; order: number }> = [];
  let failed = 0, ours = 0, order = 0;
  if (!PLAIN(answer)) return { runs: [], failed: 0, ours: 0 };
  for (const [promptId, entry] of Object.entries(answer)) {
    order++;
    if (!PROMPT_ID.test(promptId) || !PLAIN(entry)) continue;
    // a run the app sent itself (Creative Studio's Create, Setup's Your own workflows) is not a run in the editor: left out
    if (opts.ours?.(promptId)) { ours++; continue; }
    if (!finishedWell(entry)) { failed++; continue; }
    const extra = Array.isArray(entry.prompt) ? entry.prompt[3] : undefined;
    const files = historyFiles(entry.outputs);
    const at = endedAt(entry.status as Record<string, unknown>, extra);
    const g = workflowProblemOrGraph(historyGraph(entry));
    if ('problem' in g) {
      runs.push({ promptId, ...(at !== undefined ? { at } : {}), nodes: PLAIN(historyGraph(entry)) ? Object.keys(historyGraph(entry) as object).length : 0, files, name: 'Your workflow', problem: g.problem, order });
      continue;
    }
    const makes = workflowMakes(g.graph, files), title = titleOf(extra);
    runs.push({
      promptId, ...(at !== undefined ? { at } : {}), nodes: g.nodes, ...(makes ? { makes } : {}), files, name: runName(g.graph, { title, makes, taken: opts.taken }), ...(title ? { title } : {}), graph: g.graph, order,
      ...(makes ? {} : { problem: 'It saves no picture or video, so Creative Studio has nothing to show from it. It can still be added under Setup, Your own workflows, by exporting it.' }),
    });
  }
  runs.sort((a, b) => (b.at ?? 0) - (a.at ?? 0) || b.order - a.order);
  return { runs: runs.slice(0, opts.offered ?? EDITOR_OFFERED).map(({ order: _order, ...r }) => r), failed, ours };
}

/** What a run saved, in words: "a picture", "3 pictures", "a video", "a video and a picture", "no file". */
export function savedWords(files: readonly MediaRunFile[]): string {
  const n = (k: 'image' | 'video') => files.filter((f) => f.kind === k && f.type === 'output').length || files.filter((f) => f.kind === k).length;
  const one = (k: 'image' | 'video', c: number) => (c === 1 ? `a ${k === 'image' ? 'picture' : 'video'}` : `${c} ${k === 'image' ? 'pictures' : 'videos'}`);
  const v = n('video'), i = n('image');
  return [v ? one('video', v) : '', i ? one('image', i) : ''].filter(Boolean).join(' and ') || 'no file';
}
