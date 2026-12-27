import { MEDIA_ID } from './local-media.js';
import type { StudioMeta } from './local-media-studio.js';

/**
 * Image and video, the Generate tab (cockpit plan M3, 2026-11-22; docs/LOCAL-MEDIA.md, "The Generate tab"): a workflow the
 * owner exported from ComfyUI's editor in API format, the settings of it the form exposes, a run sent to a ComfyUI the app
 * started, and its result.
 *
 * A workflow in API format is a JSON object: node id -> { class_type, inputs, _meta? }, where an input is a value or a link
 * [nodeId, outputIndex] to another node's output. Lattice Aspect reads it as data and changes nothing in it but the values
 * of the settings the owner ticked, each kept in its own type; links are never touched. A workflow saved from the editor in
 * its normal form (with "nodes" and "links" arrays) is not the API form and is refused with one sentence saying so.
 *
 * Pure: the page runs the same checks before it sends anything, and the service runs them again.
 */

export const WORKFLOW_MAX_BYTES = 1024 * 1024;
export const WORKFLOW_MAX_NODES = 500;
export const MAX_WORKFLOWS = 50;
/** At most this many settings of one workflow are listed (a workflow of 500 nodes can have thousands). */
export const MAX_LISTED_SETTINGS = 2000;
export const MAX_EXPOSED = 200;
/** A string value sent for a setting is at most this long. */
export const SETTING_MAX_CHARS = 64 * 1024;
export const RUN_LIMIT_DEFAULT_MIN = 20;
export const RUN_LIMIT_MIN_MIN = 1;
export const RUN_LIMIT_MAX_MIN = 120;
/** A run in flight is followed by GET /history/<id> this often (one timer, only while a run is in flight). */
export const FOLLOW_EVERY_MS = 2_000;
export const KEEP_RUNS = 20;
/** At most this many files of one run are listed. */
export const MAX_RUN_FILES = 100;

export type SettingKind = 'string' | 'int' | 'float' | 'boolean';
export type SettingValue = string | number | boolean;
/** An API graph, as stored: node id -> node. */
export type ApiGraph = Record<string, ApiNode>;
export interface ApiNode { class_type: string; inputs: Record<string, unknown>; _meta?: { title?: unknown } & Record<string, unknown>; [more: string]: unknown }

/** One input of the graph that is a plain value (not a link), found in the graph, never guessed. */
export interface WorkflowSetting {
  node: string;
  input: string;
  classType: string;
  /** The node's _meta.title, when the export gave one. */
  title?: string;
  kind: SettingKind;
  /** The value the workflow was exported with. */
  value: SettingValue;
  /** A string that reads as text to write (it holds a line break or is long): drawn as a text box. */
  long?: boolean;
  /** Whether the form exposes it, and the label the owner gave it. */
  exposed: boolean;
  label?: string;
}

export interface ExposedSetting { node: string; input: string; label?: string }

export interface MediaWorkflowView {
  id: string;
  name: string;
  addedAt: string;
  nodes: number;
  settings: WorkflowSetting[];
  /** How many more plain inputs the graph has than are listed. */
  settingsMore?: number;
}

export type RunState = 'running' | 'done' | 'failed' | 'stopped';
export type FileKind = 'image' | 'video' | 'other';

/** One file a run's history named: exactly the three values ComfyUI's /view takes, and where it is on disk. */
export interface MediaRunFile {
  filename: string;
  subfolder: string;
  type: string;
  node: string;
  kind: FileKind;
  /** Where it is on disk: the install's ComfyUI\output\<subfolder>\<filename> (or temp\, for a preview). */
  path?: string;
}

export interface MediaRunSetting { node: string; input: string; label: string; value: SettingValue }

export interface MediaRunRecord {
  id: string;
  profile: string;
  profileName: string;
  install: string;
  workflow: string;
  workflowName: string;
  state: RunState;
  startedAt: string;
  endedAt?: string;
  seconds?: number;
  /** The id ComfyUI gave the run when it took it. */
  promptId?: string;
  limitMin: number;
  settings: MediaRunSetting[];
  files: MediaRunFile[];
  /** Why it failed: ComfyUI's own node errors or execution error, or why the server ended. */
  failure?: string;
  /** Why it stopped (a cancel or its time limit), or what ComfyUI left out of it. */
  detail?: string;
  /** A Creative Studio run (local-media-studio.ts): its recipe, prompt and values. Its workflow is the recipe's id, and it is
   * kept among the Studio's results, not the Generate tab's last 20. */
  studio?: StudioMeta;
  /** Made by a ComfyUI on another computer: its name, and which start of ComfyUI there took it. */
  away?: { label: string; run: string };
  /** Made here for someone this computer is shared with, by the name they are known by (server/local-media/guests.ts). */
  guest?: string;
}

export interface MediaRunView extends MediaRunRecord {
  commitWarning?: string;
  /** Each file's address through the service, while the ComfyUI that made it runs. */
  urls?: string[];
  /** Why the files cannot be shown here now, when they cannot. */
  viewNote?: string;
}

export interface MediaServerChoice { id: string; name: string; port: number; card?: string; busy?: string }

export interface GenerateReport {
  workflows: MediaWorkflowView[];
  runs: MediaRunView[];
  /** The profiles that may generate now: a ComfyUI the app started, running and answering. */
  servers: MediaServerChoice[];
  limits: { maxBytes: number; maxNodes: number; runLimitDefaultMin: number; runLimitMaxMin: number; followEverySec: number; keepRuns: number };
  problems?: string[];
}

export interface RunInput { profile: string; workflow: string; values?: Array<{ node: string; input: string; value: SettingValue }>; limitMin?: number }

const PLAIN_OBJECT = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);
// eslint-disable-next-line no-control-regex
const CONTROL = /[\0-\x1f\x7f]/;
const bytesOf = (text: string) => (typeof TextEncoder !== 'undefined' ? new TextEncoder().encode(text).length : text.length * 3);

/** A link to another node's output, as the API form writes it: [nodeId, outputIndex]. */
export const isLink = (v: unknown): boolean => Array.isArray(v) && v.length === 2 && (typeof v[0] === 'string' || typeof v[0] === 'number') && Number.isInteger(v[1]);

/**
 * A workflow from the text the owner pasted or the file they picked, or the one sentence that says why it is refused.
 * Strict, and never throws: an object of 1 to 500 nodes, each with a string class_type and an inputs object, at most 1 MB.
 */
export function parseWorkflowText(text: unknown): { graph: ApiGraph; nodes: number } | { problem: string } {
  try {
    if (typeof text !== 'string' || !text.trim()) return { problem: 'Paste a workflow in API format, or choose its .json file.' };
    if (bytesOf(text) > WORKFLOW_MAX_BYTES) return { problem: 'The workflow is larger than 1 MB, the most Lattice Aspect takes.' };
    let raw: unknown;
    try { raw = JSON.parse(text); } catch (error) { return { problem: `This is not a workflow in JSON: ${String((error as Error).message).slice(0, 160)}.` }; }
    return workflowProblemOrGraph(raw);
  } catch { return { problem: 'This workflow could not be read.' }; }
}

/** The same checks on a parsed value (a stored workflow is held to them again when it is read). Never throws. */
export function workflowProblemOrGraph(raw: unknown): { graph: ApiGraph; nodes: number } | { problem: string } {
  try {
    if (!PLAIN_OBJECT(raw)) return { problem: 'A workflow in API format is a JSON object of nodes, and this is not one.' };
    if (Array.isArray(raw.nodes) && Array.isArray(raw.links)) return { problem: 'This is a workflow saved from ComfyUI\'s editor, not the API format: in the editor, choose Workflow › Export (API) and add that file instead.' };
    const ids = Object.keys(raw);
    if (!ids.length) return { problem: 'The workflow has no nodes.' };
    if (ids.length > WORKFLOW_MAX_NODES) return { problem: `The workflow has ${ids.length} nodes; at most ${WORKFLOW_MAX_NODES} are taken.` };
    for (const id of ids) {
      const node = raw[id];
      const shown = id.length > 40 ? `${id.slice(0, 40)}…` : id;
      if (!id.trim() || id.length > 64 || CONTROL.test(id)) return { problem: `A node id ("${shown}") is not one ComfyUI writes: ids are short names without control characters.` };
      if (!PLAIN_OBJECT(node) || typeof node.class_type !== 'string' || !node.class_type.trim() || node.class_type.length > 200 || !PLAIN_OBJECT(node.inputs)) return { problem: `Node "${shown}" is not in API format: each node needs a "class_type" and an "inputs" object.` };
    }
    return { graph: raw as ApiGraph, nodes: ids.length };
  } catch { return { problem: 'This workflow could not be read.' }; }
}

/** Prompt inputs by name (also what Creative Studio reads as a workflow's description: shared/local-media-own.ts). */
export const PROMPT_INPUT_NAMES: readonly string[] = Object.freeze(['text', 'prompt', 'positive', 'negative', 'text_g', 'text_l']);
/** Number inputs ComfyUI's own nodes take as decimals even when the export wrote a whole number (cfg 8.0 is written 8). */
export const FLOAT_INPUTS: readonly string[] = Object.freeze(['cfg', 'denoise', 'megapixels', 'strength', 'strength_model', 'strength_clip', 'guidance', 'shift', 'max_shift', 'base_shift', 'scale_by', 'frame_rate', 'fps', 'eta', 's_noise', 'sigma_min', 'sigma_max', 'rho', 'upscale_by', 'conditioning_to_strength', 'start_percent', 'end_percent']);
/** Inputs ticked to start with (the brief's list): prompts, the seed, the size, the steps and the file name's start. */
const PROMPT_INPUTS = PROMPT_INPUT_NAMES;
const NUMBER_TICKS = ['seed', 'noise_seed', 'width', 'height', 'megapixels', 'steps'];
const FILE_VALUE = /\.(?:safetensors|ckpt|pt|pth|bin|gguf|sft|onnx|png|jpe?g|webp|gif|mp4|webm|wav|flac|mp3|json|ya?ml)$/i;

/** The kind of a plain value, or undefined for a link, a list, an object or null (none of which is offered). A whole number is
 * a decimal where the input is one ComfyUI takes as a decimal (FLOAT_INPUTS) or the node itself is a float node, such as
 * PrimitiveFloat, whose input is just "value" (the length in seconds of MiniMax H3's workflow is one, exported as 8). */
export function settingKind(input: string, value: unknown, classType?: string): SettingKind | undefined {
  if (typeof value === 'string') return 'string';
  if (typeof value === 'boolean') return 'boolean';
  if (typeof value === 'number' && Number.isFinite(value)) return Number.isInteger(value) && !FLOAT_INPUTS.includes(input) && !/float/i.test(classType ?? '') ? 'int' : 'float';
  return undefined;
}

const isLong = (v: string) => /\n/.test(v) || (v.length >= 60 && !FILE_VALUE.test(v.trim()));

/** Inputs that hold a length (in seconds or frames) by their name. */
const LENGTH_INPUTS = ['length', 'seconds', 'duration', 'video_length', 'num_frames'];
/**
 * A length, where it is recognisable (2026-11-23): an input named for one, or a number node's own "value" whose title says
 * so (a PrimitiveFloat titled "Length (seconds)", as MiniMax H3's workflow has; its length had to be ticked by hand before).
 */
export const isLengthSetting = (s: Pick<WorkflowSetting, 'input' | 'kind'> & { title?: string }): boolean => (s.kind === 'int' || s.kind === 'float') && (LENGTH_INPUTS.includes(s.input) || (s.input === 'value' && /\b(?:length|seconds|duration|frames)\b/i.test(s.title ?? '')));

/** Whether a setting starts ticked when a workflow is added. */
export function tickedToStart(s: Pick<WorkflowSetting, 'input' | 'kind' | 'value' | 'long'> & { title?: string }): boolean {
  if (s.kind === 'string') return !!s.long || PROMPT_INPUTS.includes(s.input) || s.input === 'filename_prefix';
  if (s.kind === 'int' || s.kind === 'float') return NUMBER_TICKS.includes(s.input) || isLengthSetting(s);
  return false;
}

/**
 * Every input of the graph whose value is a string, a number or a boolean (a link, a list or an object is not offered), in
 * the graph's own order, grouped by node; each marked exposed as `exposed` says (or, with none given, as tickedToStart says).
 */
export function discoverSettings(graph: ApiGraph, exposed?: readonly ExposedSetting[]): { settings: WorkflowSetting[]; more: number } {
  const settings: WorkflowSetting[] = [];
  let more = 0;
  for (const [node, n] of Object.entries(graph)) {
    const title = PLAIN_OBJECT(n._meta) && typeof n._meta.title === 'string' && n._meta.title.trim() ? n._meta.title.trim().slice(0, 120) : undefined;
    for (const [input, value] of Object.entries(n.inputs)) {
      const kind = settingKind(input, value, n.class_type);
      if (!kind || isLink(value)) continue;
      if (settings.length >= MAX_LISTED_SETTINGS) { more++; continue; }
      const s: WorkflowSetting = { node, input, classType: n.class_type, ...(title ? { title } : {}), kind, value: value as SettingValue, exposed: false };
      if (kind === 'string' && isLong(value as string)) s.long = true;
      const mine = exposed?.find((e) => e.node === node && e.input === input);
      s.exposed = exposed ? !!mine : tickedToStart(s);
      if (mine?.label) s.label = mine.label;
      settings.push(s);
    }
  }
  return { settings, more };
}

/** The setting's words on the form: the owner's label, or the node's title (or type) and the input's name. */
export const settingLabel = (s: Pick<WorkflowSetting, 'label' | 'title' | 'classType' | 'input'>): string => s.label || `${s.title ?? s.classType} · ${s.input}`;

/** Why a list of exposed settings is refused for this graph, or undefined; the stored form is returned through `out`. */
export function exposedProblem(raw: unknown, graph: ApiGraph, out: ExposedSetting[] = []): string | undefined {
  if (!Array.isArray(raw)) return '"settings" must be a list of the settings the form exposes.';
  if (raw.length > MAX_EXPOSED) return `At most ${MAX_EXPOSED} settings can be exposed.`;
  const { settings } = discoverSettings(graph, []);
  for (const e of raw) {
    if (!PLAIN_OBJECT(e) || typeof e.node !== 'string' || typeof e.input !== 'string') return 'Each exposed setting names its node and its input.';
    const s = settings.find((x) => x.node === e.node && x.input === e.input);
    if (!s) return `Node ${e.node.slice(0, 40)} has no plain input "${e.input.slice(0, 60)}" to expose.`;
    if (e.label !== undefined && e.label !== '' && (typeof e.label !== 'string' || e.label.length > 60 || CONTROL.test(e.label))) return 'A label is some text of at most 60 characters on one line.';
    if (out.some((x) => x.node === e.node && x.input === e.input)) continue;
    out.push({ node: e.node, input: e.input, ...(typeof e.label === 'string' && e.label.trim() ? { label: e.label.trim() } : {}) });
  }
  return undefined;
}

/** Why a value is refused for a setting of this kind, or undefined. Numbers keep their type: an int stays a whole number. */
export function valueProblem(kind: SettingKind, value: unknown, label: string): string | undefined {
  if (kind === 'string') return typeof value === 'string' && value.length <= SETTING_MAX_CHARS ? undefined : `${label} must be some text, at most ${SETTING_MAX_CHARS.toLocaleString('en-US')} characters.`;
  if (kind === 'boolean') return typeof value === 'boolean' ? undefined : `${label} must be on or off.`;
  if (kind === 'int') return typeof value === 'number' && Number.isSafeInteger(value) ? undefined : `${label} must be a whole number.`;
  return typeof value === 'number' && Number.isFinite(value) ? undefined : `${label} must be a number.`;
}

/**
 * The graph with the values sent set, and nothing else changed: each value must be for a setting the form exposes, in that
 * setting's kind. The graph given is not changed (a copy is returned). Throws a sentence when a value is refused.
 */
export function applySettings(graph: ApiGraph, exposed: readonly ExposedSetting[], values: RunInput['values'] = []): { graph: ApiGraph; used: MediaRunSetting[] } {
  if (!Array.isArray(values)) throw new Error('"values" must be a list of the settings to set.');
  if (values.length > MAX_EXPOSED) throw new Error(`At most ${MAX_EXPOSED} settings can be set.`);
  const out = JSON.parse(JSON.stringify(graph)) as ApiGraph;
  const { settings } = discoverSettings(graph, exposed);
  for (const v of values) {
    if (!PLAIN_OBJECT(v) || typeof v.node !== 'string' || typeof v.input !== 'string') throw new Error('Each value names its node and its input.');
    const s = settings.find((x) => x.node === v.node && x.input === v.input);
    if (!s || !s.exposed) throw new Error(`Node ${v.node.slice(0, 40)}'s "${v.input.slice(0, 60)}" is not a setting this workflow's form exposes.`);
    const bad = valueProblem(s.kind, v.value, settingLabel(s));
    if (bad) throw new Error(bad);
    out[v.node]!.inputs[v.input] = v.value;
  }
  const used = settings.filter((s) => s.exposed).map((s) => ({ node: s.node, input: s.input, label: settingLabel(s), value: out[s.node]!.inputs[s.input] as SettingValue }));
  return { graph: out, used };
}

/** Why a run's time limit is refused, or undefined: a whole number of minutes from 1 to 120. */
export const runLimitProblem = (v: unknown): string | undefined => (Number.isInteger(v) && (v as number) >= RUN_LIMIT_MIN_MIN && (v as number) <= RUN_LIMIT_MAX_MIN ? undefined : `The time limit must be a whole number of minutes from ${RUN_LIMIT_MIN_MIN} to ${RUN_LIMIT_MAX_MIN}.`);

// ------------------------------------------------------------------------------------------------ ComfyUI's answers

const text = (v: unknown, max = 600) => (typeof v === 'string' ? (v.length > max ? `${v.slice(0, max)}…` : v) : '');
const clip = (s: string, max = 2000) => (s.length > max ? `${s.slice(0, max)}…` : s);

/**
 * ComfyUI's refusal of a workflow, from its answer to POST /prompt: { error: { message, details }, node_errors: { <node>:
 * { class_type, errors: [{ message, details }] } } }, as one text naming each node's type and message.
 */
export function promptErrorText(answer: unknown, graph?: ApiGraph): string {
  const a = PLAIN_OBJECT(answer) ? answer : {};
  const parts: string[] = [];
  const top = PLAIN_OBJECT(a.error) ? a.error : typeof a.error === 'string' ? { message: a.error } : undefined;
  if (top) parts.push([text(top.message, 300), text(top.details, 300)].filter(Boolean).join(': '));
  parts.push(...nodeErrorLines(a.node_errors, graph));
  return clip(parts.filter(Boolean).join(' ') || 'ComfyUI refused the workflow and gave no reason.');
}

/** Each node error as "<class_type> (node <id>): <message>: <details>". */
export function nodeErrorLines(nodeErrors: unknown, graph?: ApiGraph): string[] {
  if (!PLAIN_OBJECT(nodeErrors)) return [];
  const lines: string[] = [];
  for (const [id, e] of Object.entries(nodeErrors).slice(0, 20)) {
    const o = PLAIN_OBJECT(e) ? e : {};
    const type = text(o.class_type, 120) || graph?.[id]?.class_type || 'A node';
    const errs = Array.isArray(o.errors) ? o.errors.slice(0, 5).map((x) => (PLAIN_OBJECT(x) ? [text(x.message, 300), text(x.details, 300)].filter(Boolean).join(': ') : '')).filter(Boolean) : [];
    lines.push(`${type} (node ${id.slice(0, 40)}): ${errs.join('; ') || 'refused'}.`);
  }
  return lines;
}

/** ComfyUI's execution_error, from a run's history: "<node_type> (node <id>) failed: <exception_type>: <exception_message>". */
export function executionErrorText(data: unknown): string {
  const d = PLAIN_OBJECT(data) ? data : {};
  const type = text(d.node_type, 120) || 'A node', id = typeof d.node_id === 'string' || typeof d.node_id === 'number' ? ` (node ${String(d.node_id).slice(0, 40)})` : '';
  const what = [text(d.exception_type, 120), text(d.exception_message, 1200).trim()].filter(Boolean).join(': ');
  return clip(`${type}${id} failed${what ? `: ${what}` : '.'}`);
}

const IMAGE_EXT = /\.(?:png|jpe?g|webp|gif|bmp|avif)$/i;
const VIDEO_EXT = /\.(?:mp4|webm|mov|mkv|m4v)$/i;
export const fileKind = (filename: string): FileKind => (IMAGE_EXT.test(filename) ? 'image' : VIDEO_EXT.test(filename) ? 'video' : 'other');
/** A file name and a subfolder as ComfyUI writes them: no step out of its folder, nothing absolute, no control characters. */
const plainName = (s: string) => !!s && s.length <= 255 && s !== '.' && s !== '..' && !/[\\/:*?"<>|]/.test(s) && !CONTROL.test(s);
const plainSubfolder = (s: string) => s === '' || (s.length <= 400 && !CONTROL.test(s) && !/^[\\/]|^[A-Za-z]:/.test(s) && s.split(/[\\/]/).every((seg) => seg !== '' && seg !== '.' && seg !== '..' && !/[:*?"<>|]/.test(seg)));

/** The files a run's history names in its outputs (images, gifs, videos, any list of { filename, subfolder, type }). */
export function historyFiles(outputs: unknown): MediaRunFile[] {
  const out: MediaRunFile[] = [];
  if (!PLAIN_OBJECT(outputs)) return out;
  for (const [node, o] of Object.entries(outputs)) {
    if (!PLAIN_OBJECT(o)) continue;
    for (const list of Object.values(o)) {
      if (!Array.isArray(list)) continue;
      for (const f of list) {
        if (!PLAIN_OBJECT(f) || typeof f.filename !== 'string' || typeof f.type !== 'string') continue;
        const subfolder = typeof f.subfolder === 'string' ? f.subfolder : '';
        if (!plainName(f.filename) || !plainSubfolder(subfolder) || !['output', 'temp'].includes(f.type)) continue;
        if (out.some((x) => x.filename === f.filename && x.subfolder === subfolder && x.type === f.type)) continue;
        out.push({ filename: f.filename, subfolder, type: f.type, node, kind: fileKind(f.filename) });
        if (out.length >= MAX_RUN_FILES) return out;
      }
    }
  }
  return out;
}

export type HistoryOutcome = { state: 'pending' } | { state: 'done'; files: MediaRunFile[] } | { state: 'failed'; failure: string; files: MediaRunFile[] } | { state: 'interrupted'; files: MediaRunFile[] };

/**
 * What GET /history/<id> says of a run: ComfyUI writes the entry only once the run has ended, so no entry is still pending.
 * An execution_error among its status messages is a failure with ComfyUI's own words; execution_interrupted is an interrupt.
 */
export function historyOutcome(answer: unknown, promptId: string): HistoryOutcome {
  const a = PLAIN_OBJECT(answer) ? answer : {};
  const entry = a[promptId];
  if (!PLAIN_OBJECT(entry)) return { state: 'pending' };
  const files = historyFiles(entry.outputs);
  const status = PLAIN_OBJECT(entry.status) ? entry.status : {};
  const messages = Array.isArray(status.messages) ? status.messages : [];
  const msg = (name: string) => messages.find((m) => Array.isArray(m) && m[0] === name) as [string, unknown] | undefined;
  const err = msg('execution_error');
  if (err) return { state: 'failed', failure: executionErrorText(err[1]), files };
  if (msg('execution_interrupted')) return { state: 'interrupted', files };
  if (status.status_str === 'error') return { state: 'failed', failure: 'ComfyUI reported an error and gave no message.', files };
  return { state: 'done', files };
}

/** A prompt id as ComfyUI gives it (a UUID), so it can go in a path. */
export const PROMPT_ID = /^[A-Za-z0-9-]{1,80}$/;

/** The service's address of one of a run's files: the three values exactly as its history named them. */
export const runFileUrl = (runId: string, f: Pick<MediaRunFile, 'filename' | 'subfolder' | 'type'>): string => `/api/local-media/runs/${encodeURIComponent(runId)}/view?${new URLSearchParams({ filename: f.filename, subfolder: f.subfolder, type: f.type }).toString()}`;

export const isRunId = (v: unknown): v is string => typeof v === 'string' && MEDIA_ID.test(v);

/** Seconds as words: "55 s", "3 min 05 s", "1 h 02 min". */
export function secondsText(sec: number): string {
  const s = Math.max(0, Math.round(sec));
  if (s < 120) return `${s} s`;
  if (s < 3600) return `${Math.floor(s / 60)} min ${String(s % 60).padStart(2, '0')} s`;
  return `${Math.floor(s / 3600)} h ${String(Math.floor((s % 3600) / 60)).padStart(2, '0')} min`;
}

/** An elapsed time as a clock: "0:35", "12:04", "1:02:03". */
export function clockText(sec: number): string {
  const s = Math.max(0, Math.floor(sec)), h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60), r = String(s % 60).padStart(2, '0');
  return h ? `${h}:${String(m).padStart(2, '0')}:${r}` : `${m}:${r}`;
}
