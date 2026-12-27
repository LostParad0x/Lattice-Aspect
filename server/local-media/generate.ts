import fs from 'node:fs';
import path from 'node:path';
import { randomBytes, randomUUID } from 'node:crypto';
import { coded } from '../lib/http.js';
import { writeFileDurable } from '../lib/durable-write.js';
import { writeDurable } from '../orchestration/store.js';
import type { PauseGate } from '../../shared/pause.js';
import { MEDIA_FILE_VERSION, MEDIA_ID, type ComfyInstall } from '../../shared/local-media.js';
import {
  FOLLOW_EVERY_MS, KEEP_RUNS, MAX_WORKFLOWS, PROMPT_ID, RUN_LIMIT_DEFAULT_MIN, RUN_LIMIT_MAX_MIN, WORKFLOW_MAX_BYTES, WORKFLOW_MAX_NODES,
  applySettings, discoverSettings, exposedProblem, historyOutcome, isRunId, nodeErrorLines, parseWorkflowText, promptErrorText, runFileUrl, runLimitProblem, secondsText, workflowProblemOrGraph,
  type ApiGraph, type ExposedSetting, type GenerateReport, type MediaRunFile, type MediaRunRecord, type MediaRunSetting, type MediaRunView, type MediaWorkflowView, type RunInput, type RunState,
} from '../../shared/local-media-generate.js';
import { validPictureName, validStrength } from '../../shared/studio-picture.js';
import { STUDIO_KEEP, type StudioMeta } from '../../shared/local-media-studio.js';
import { RECIPE_ID, type StudioValues } from '../../shared/local-media-recipes.js';

/**
 * Image and video, the Generate tab (cockpit plan M3, 2026-11-22; shared/local-media-generate.ts says what a workflow, a
 * setting and a run are, docs/LOCAL-MEDIA.md "The Generate tab" the whole). State in <dataDir>/local-media/: workflows/<id>.json
 * (one file per workflow the owner added: its name, its API graph exactly as exported, and the settings its form exposes)
 * and runs.json (the last 20 runs: settings used, seconds taken, files, failure text), each written whole and atomically.
 *
 * What it reaches, and nothing more: ComfyUI's own routes on 127.0.0.1, on the port of a profile whose ComfyUI this run of
 * the service started and that is running (LocalMedia is the host that says so):
 * - POST /prompt { prompt: <the graph with the exposed settings set> }, 10 s limit; its prompt_id is kept. A refusal (its
 *   node_errors) fails the run with ComfyUI's own words, each node's type and message.
 * - GET /history/<prompt_id> every 2 s, one timer and only while a run is in flight, until the entry says done or failed
 *   (an execution_error with the node type and message).
 * - POST /interrupt { prompt_id } and POST /queue { delete: [prompt_id] } on Cancel or at the run's own time limit (default
 *   20 minutes, 1 to 120): the first stops it if it is the one running, the second takes it out of the queue if it waits.
 * - GET /view for one of a run's files, only the three values (filename, subfolder, type) its history named, streamed to
 *   the page with a size cap.
 * One run at a time per profile. When ComfyUI ends (the owner's Stop, the memory guard, a crash, quit) a run in flight is
 * failed with the reason LocalMedia gives. Nothing here starts or ends a process.
 *
 * Creative Studio (studio.ts) sends its runs through the same store, sending, following and cancelling (startPrepared): a
 * Studio run carries its recipe, prompt and values (`studio`), and runs.json keeps the newest 200 of those beside the
 * Generate tab's last 20. Removing one from the gallery (removeRun) forgets the record and never touches its file.
 */

const HOME_MS = 1_800_000;
const PROMPT_MS = 10_000, JOB_MS = 180_000, HISTORY_MS = 5_000, INTERRUPT_MS = 5_000, VIEW_MS = 120_000;
const PROMPT_ANSWER_MAX = 1024 * 1024, HISTORY_MAX = 16 * 1024 * 1024, SMALL_MAX = 64 * 1024;
export const VIEW_MAX_BYTES = 512 * 1024 * 1024;
/** A request adding a workflow: its text inside a JSON object, where escaping can make it larger than the 1 MB taken. */
export const WORKFLOW_REQUEST_MAX = 4 * WORKFLOW_MAX_BYTES;
/** A string a run records of the settings it used is kept to this length (the run is a record, the workflow keeps the rest). */
const RECORD_CHARS = 2000;

/** A ComfyUI that may generate: of ours, running and answering. */
export interface GenerateServer { name: string; port: number; /** What stands before every route there (a computer someone shared). */ path?: string; install: ComfyInstall; card?: string; away?: AwayServer }
/** A ComfyUI on another computer (away.ts): what it made is brought here before the run is done, and deleted there. */
export interface AwayServer {
  label: string;
  /** Someone else's computer (shared.ts): it takes a model's name and settings, never a workflow, and builds the workflow itself. */
  job?: true;
  /** Which start of ComfyUI there this is. */
  run: string;
  bring(run: string, files: readonly MediaRunFile[], signal: AbortSignal): Promise<MediaRunFile[]>;
  tidy(files: readonly MediaRunFile[], inputs: readonly string[], promptId?: string): void;
}

export interface GenerateHost {
  /** The profile's ComfyUI if it may generate now, the sentence saying why not, or undefined when there is no such profile. */
  server(profileId: string): GenerateServer | string | undefined;
  /** Every profile that may generate now. */
  servers(): Array<GenerateServer & { id: string }>;
  pause?: PauseGate;
  /** Recheck available capacity at submission, including on a long-running engine. */
  checkMemory?: (id: string, name: string) => void;
  commitWarning?: (id: string) => string | undefined;
  closing(): boolean;
  now(): number;
}

export interface GenerateOptions {
  /** <dataDir>/local-media */
  dir: string;
  host: GenerateHost;
  followEveryMs?: number;
  /** How long a minute of a run's time limit is (tests shorten it). */
  minuteMs?: number;
  viewMaxBytes?: number;
  /** After a workflow is added, changed or removed (Creative Studio lists them as models and asks ComfyUI for their files). */
  changed?: () => void;
}

interface StoredWorkflow { version: typeof MEDIA_FILE_VERSION; id: string; name: string; addedAt: string; graph: ApiGraph; exposed: ExposedSetting[] }
interface RunsFile { version: typeof MEDIA_FILE_VERSION; runs: MediaRunRecord[] }
interface Live { record: MediaRunRecord; deadline: number; /** Why it waits on a computer someone shared. */ note?: string; sending?: Promise<void>; ending?: boolean; /** Bringing what it made here: until when it is tried again, and how to stop it. */ home?: { by: number; stop: AbortController; busy: boolean }; /** Whether it reached another computer is not known: how many looks have not found it there. */ unsure?: number; settle: () => void; settled: Promise<void> }

/** Where a ComfyUI answers on 127.0.0.1: its port, with a path before its routes when there is one. */
export type Reach = number | { port: number; path: string };
export const reachOf = (s: { port: number; path?: string }): Reach => (s.path ? { port: s.port, path: s.path } : s.port);
/** What goes to a computer someone shared, in place of a workflow. */
export interface MediaJob { recipe: string; values: StudioValues; picture?: string; strength?: number }

export type Answer = { status: number; json?: unknown; text: string } | { error: string };

/** Read a response's body as text up to `max` bytes; undefined when it is larger (the rest is not read). */
async function capped(r: Response, max: number): Promise<string | undefined> {
  if (!r.body) return '';
  const reader = r.body.getReader(), chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > max) { await reader.cancel().catch(() => undefined); return undefined; }
    chunks.push(value);
  }
  return Buffer.concat(chunks).toString('utf8');
}

/** One request to ComfyUI on 127.0.0.1, with a time limit, never following a redirect, the answer read up to a cap. Never throws. */
export async function loopback(at: Reach, route: string, method: 'GET' | 'POST', body: unknown, ms: number, max: number): Promise<Answer> {
  try {
    const multipart = body instanceof FormData;
    const r = await fetch(`http://127.0.0.1:${typeof at === 'number' ? at : `${at.port}${at.path}`}${route}`, {
      method, redirect: 'manual', signal: AbortSignal.timeout(ms),
      headers: { accept: 'application/json', ...(body !== undefined && !multipart ? { 'content-type': 'application/json' } : {}) },
      body: multipart ? body : JSON.stringify(body),
    });
    const text = await capped(r, max);
    if (text === undefined) return { error: `its answer was larger than ${Math.round(max / 1024)} KB` };
    let json: unknown;
    try { json = text ? JSON.parse(text) : undefined; } catch { /* not JSON: the text is kept */ }
    return { status: r.status, json, text };
  } catch (error) {
    const e = error as Error;
    return { error: e.name === 'TimeoutError' ? `no answer within ${Math.round(ms / 1000)} s` : (e.cause as Error | undefined)?.message ?? e.message };
  }
}

/** The sentence in an answer from a computer someone shared, on one line and short: it is shown as it is. */
const said = (v: unknown): string | undefined => { const t = PLAIN(v) && typeof v.error === 'string' ? v.error.replace(/\p{C}+/gu, ' ').trim().slice(0, 400) : ''; return t || undefined; };
// eslint-disable-next-line no-control-regex
const TEXT = (v: unknown, max: number) => typeof v === 'string' && v.trim().length > 0 && v.length <= max && !/[\0-\x1f\x7f]/.test(v);
const PLAIN = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);

export class MediaGenerate {
  private workflows: StoredWorkflow[] = [];
  private runs: MediaRunRecord[] = [];
  private readonly live = new Map<string, Live>();
  /** The prompt ids ComfyUI gave back for the runs this service sent, in this run of it (sentBy). */
  private readonly sent = new Map<string, 'studio' | 'own'>();
  private problems: string[] = [];
  private timer?: NodeJS.Timeout;
  private ticking = false;
  private readonly finished = new Set<(r: MediaRunRecord) => void>();
  constructor(private readonly opts: GenerateOptions) { this.load(); this.follow(); }

  /** Hears each run that ends, once, after it is saved (sharing what you make follows Studio runs so: share.ts). */
  onFinished(fn: (r: MediaRunRecord) => void): () => void { this.finished.add(fn); return () => { this.finished.delete(fn); }; }

  private host() { return this.opts.host; }
  private now() { return this.opts.host.now(); }
  private iso(at = this.now()) { return new Date(at).toISOString(); }
  private workflowDir() { return path.join(this.opts.dir, 'workflows'); }
  private workflowFile(id: string) { return path.join(this.workflowDir(), `${id}.json`); }
  private runsFile() { return path.join(this.opts.dir, 'runs.json'); }
  private viewMax() { return this.opts.viewMaxBytes ?? VIEW_MAX_BYTES; }

  // ------------------------------------------------------------------------------------------------ the stored state

  private load(): void {
    if (fs.existsSync(this.workflowDir())) {
      let names: string[] = [];
      try { names = fs.readdirSync(this.workflowDir()).filter((f) => /^[a-f0-9]{8}\.json$/.test(f)).sort(); } catch (error) { this.problems.push(`data/local-media/workflows could not be read (${(error as Error).message}).`); }
      for (const name of names) {
        if (this.workflows.length >= MAX_WORKFLOWS) break;
        try {
          const v = JSON.parse(fs.readFileSync(path.join(this.workflowDir(), name), 'utf8')) as Partial<StoredWorkflow>;
          if (v?.version !== MEDIA_FILE_VERSION || v.id !== name.slice(0, 8) || !TEXT(v.name, 80) || typeof v.addedAt !== 'string') throw new Error('not a workflow file this build writes');
          const g = workflowProblemOrGraph(v.graph);
          if ('problem' in g) throw new Error(g.problem);
          const exposed: ExposedSetting[] = [];
          if (exposedProblem(v.exposed, g.graph, exposed)) this.problems.push(`The settings ${v.name} exposed could not be read; its form exposes none until they are chosen again.`);
          this.workflows.push({ version: MEDIA_FILE_VERSION, id: v.id, name: (v.name as string).trim(), addedAt: v.addedAt, graph: g.graph, exposed });
        } catch (error) { this.problems.push(`data/local-media/workflows/${name} was left out: ${(error as Error).message}`); }
      }
      this.workflows.sort((a, b) => a.addedAt.localeCompare(b.addedAt));
    }
    if (fs.existsSync(this.runsFile())) {
      try {
        const v = JSON.parse(fs.readFileSync(this.runsFile(), 'utf8')) as Partial<RunsFile>;
        if (v?.version !== MEDIA_FILE_VERSION || !Array.isArray(v.runs)) throw new Error('not a file this build knows');
        let stale = false;
        for (const raw of v.runs.slice(0, KEEP_RUNS + STUDIO_KEEP)) {
          if (!runRecordOk(raw)) { this.problems.push('data/local-media/runs.json: a run was left out (it is not in the shape this build writes).'); continue; }
          // a run in flight when the service ended: ComfyUI was ended with it (quit stops every ComfyUI the app started)
          // (one on another computer goes on there, so it is followed again)
          if (raw.state === 'running' && raw.away && raw.promptId) this.live.set(raw.id, { ...this.entry(raw, Date.parse(raw.startedAt) + raw.limitMin * (this.opts.minuteMs ?? 60_000)), unsure: 0 });
          else if (raw.state === 'running') { Object.assign(raw, { state: 'failed', failure: 'Lattice Aspect ended while it ran, and ComfyUI with it; any file it wrote is in its output folder.' }); stale = true; }
          this.runs.push(raw);
        }
        if (this.trim()) stale = true;
        if (stale) this.saveRuns();
      } catch (error) { this.problems.push(`data/local-media/runs.json could not be read (${(error as Error).message}); it is left as it is until a run is saved.`); }
    }
  }

  private saveRuns(): void {
    try { writeDurable(this.runsFile(), JSON.stringify({ version: MEDIA_FILE_VERSION, runs: this.runs } satisfies RunsFile, null, 2)); } catch (error) { this.problems.push(`data/local-media/runs.json could not be written (${(error as Error).message}).`); }
  }
  private saveWorkflow(w: StoredWorkflow): void { writeFileDurable(this.workflowFile(w.id), JSON.stringify(w)); }

  private entry(record: MediaRunRecord, deadline: number): Live {
    let settle!: () => void;
    return { record, deadline, settle: () => settle(), settled: new Promise<void>((r) => { settle = r; }) };
  }
  private newId(taken: (id: string) => boolean): string {
    let id = randomBytes(4).toString('hex');
    while (taken(id)) id = randomBytes(4).toString('hex');
    return id;
  }
  private findWorkflow(id: string): StoredWorkflow {
    const w = this.workflows.find((x) => x.id === id);
    if (!w) throw coded('There is no workflow with that id.', 'NOT_FOUND');
    return w;
  }
  private findRun(id: string): MediaRunRecord {
    const r = this.runs.find((x) => x.id === id);
    if (!r) throw coded('There is no run with that id.', 'NOT_FOUND');
    return r;
  }

  // ------------------------------------------------------------------------------------------------ workflows

  private nameProblem(raw: unknown, except?: string): string | undefined {
    if (!TEXT(raw, 80)) return 'A workflow needs a name of at most 80 characters, on one line.';
    const name = (raw as string).trim().toLowerCase();
    const same = this.workflows.find((w) => w.id !== except && w.name.toLowerCase() === name);
    return same ? `A workflow named ${same.name} is already added. Choose another name.` : undefined;
  }

  /** Add a workflow from the text the owner pasted or the file they picked: { name, workflow: <its text> }. */
  addWorkflow(raw: unknown): MediaWorkflowView {
    const b = PLAIN(raw) ? raw : {};
    const bad = this.nameProblem(b.name);
    if (bad) throw coded(bad, 'BAD_REQUEST');
    const g = parseWorkflowText(b.workflow);
    if ('problem' in g) throw coded(g.problem, 'BAD_REQUEST');
    return this.store(b.name as string, g.graph);
  }

  /**
   * Add a workflow from a graph ComfyUI ran (the Advanced Workflow Editor's Add to Creative Studio, from-editor.ts): the same
   * checks, starting ticks and file as a pasted one, so the two are the same kind of entry.
   */
  addFromGraph(name: unknown, graph: unknown): MediaWorkflowView {
    const bad = this.nameProblem(name);
    if (bad) throw coded(bad, 'BAD_REQUEST');
    const g = workflowProblemOrGraph(graph);
    if ('problem' in g) throw coded(g.problem, 'BAD_REQUEST');
    return this.store(name as string, g.graph);
  }

  private store(name: string, graph: ApiGraph): MediaWorkflowView {
    if (this.workflows.length >= MAX_WORKFLOWS) throw coded(`There are already ${MAX_WORKFLOWS} workflows. Remove one first.`, 'CONFLICT');
    const exposed = discoverSettings(graph).settings.filter((s) => s.exposed).map((s) => ({ node: s.node, input: s.input }));
    const w: StoredWorkflow = { version: MEDIA_FILE_VERSION, id: this.newId((id) => this.workflows.some((x) => x.id === id)), name: name.trim(), addedAt: this.iso(), graph, exposed };
    this.saveWorkflow(w);
    this.workflows.push(w);
    this.opts.changed?.();
    return this.workflowView(w);
  }

  /** The workflows as stored, oldest first (Creative Studio makes a model of each that saves a picture or a video). */
  ownWorkflows(): ReadonlyArray<Readonly<{ id: string; name: string; addedAt: string; graph: ApiGraph; exposed: readonly ExposedSetting[] }>> { return this.workflows; }

  /** The names taken (a name Add to Creative Studio starts with is a free one). */
  workflowNames(): string[] { return this.workflows.map((w) => w.name); }

  /** Rename a workflow, or choose the settings its form exposes and their labels: { name?, settings? }. */
  updateWorkflow(id: string, raw: unknown): MediaWorkflowView {
    const w = this.findWorkflow(id), b = PLAIN(raw) ? raw : {};
    if (b.name === undefined && b.settings === undefined) throw coded('Send a new name or the settings to expose.', 'BAD_REQUEST');
    const next = { ...w };
    if (b.name !== undefined) { const bad = this.nameProblem(b.name, id); if (bad) throw coded(bad, 'BAD_REQUEST'); next.name = (b.name as string).trim(); }
    if (b.settings !== undefined) { const exposed: ExposedSetting[] = [], bad = exposedProblem(b.settings, w.graph, exposed); if (bad) throw coded(bad, 'BAD_REQUEST'); next.exposed = exposed; }
    this.saveWorkflow(next);
    this.workflows = this.workflows.map((x) => (x.id === id ? next : x));
    this.opts.changed?.();
    return this.workflowView(next);
  }

  /** Forget a workflow: its entry in data/local-media/workflows only (a run already sent keeps its own record, and no file of
   * ComfyUI's is touched). */
  removeWorkflow(id: string): { removed: string } {
    const w = this.findWorkflow(id);
    fs.rmSync(this.workflowFile(id), { force: true });
    this.workflows = this.workflows.filter((x) => x.id !== id);
    this.opts.changed?.();
    return { removed: w.id };
  }

  private workflowView(w: StoredWorkflow): MediaWorkflowView {
    const { settings, more } = discoverSettings(w.graph, w.exposed);
    return { id: w.id, name: w.name, addedAt: w.addedAt, nodes: Object.keys(w.graph).length, settings, ...(more ? { settingsMore: more } : {}) };
  }

  // ------------------------------------------------------------------------------------------------ what is shown

  report(): GenerateReport {
    const servers = this.host().servers().map((s) => {
      const busy = this.inFlightFor(s.id);
      return { id: s.id, name: s.name, port: s.port, ...(s.card ? { card: s.card } : {}), ...(busy ? { busy: busy.record.id } : {}) };
    });
    return {
      workflows: this.workflows.map((w) => this.workflowView(w)), runs: this.runs.filter((r) => !r.studio).map((r) => this.runView(r)), servers,
      limits: { maxBytes: WORKFLOW_MAX_BYTES, maxNodes: WORKFLOW_MAX_NODES, runLimitDefaultMin: RUN_LIMIT_DEFAULT_MIN, runLimitMaxMin: RUN_LIMIT_MAX_MIN, followEverySec: Math.round((this.opts.followEveryMs ?? FOLLOW_EVERY_MS) / 1000), keepRuns: KEEP_RUNS },
      ...(this.problems.length ? { problems: [...this.problems] } : {}),
    };
  }

  runView(r: MediaRunRecord): MediaRunView {
    const warning = r.state === 'running' && this.host().commitWarning?.(r.profile);
    if (!r.files.length) return { ...r, ...(warning ? { commitWarning: warning } : {}) };
    const srv = this.host().server(r.profile);
    if (typeof srv === 'object' && srv.install.id === r.install) return { ...r, urls: r.files.map((f) => runFileUrl(r.id, f)) };
    const one = r.files.length === 1, where = `${one ? 'the file is' : 'the files are'} on disk where listed.`;
    const note = srv === undefined ? `The profile that made ${one ? 'it' : 'them'} was removed; ${where}` : typeof srv === 'object' ? `${r.profileName} runs another install now, so ${one ? 'it is' : 'they are'} not shown here; ${where}` : `Start ${r.profileName} again to see ${one ? 'it' : 'them'} here; ${where}`;
    return { ...r, viewNote: note };
  }

  getRun(id: string): MediaRunView { return this.runView(this.findRun(id)); }

  private inFlightFor(profile: string): Live | undefined { return [...this.live.values()].find((l) => l.record.profile === profile); }

  /** Resolves once a run has ended (tests). */
  settled(id: string): Promise<void> { return this.live.get(id)?.settled ?? Promise.resolve(); }

  /** Whether the follow timer runs (tests). */
  get following(): boolean { return !!this.timer; }

  // ------------------------------------------------------------------------------------------------ a run

  /** Send a workflow to a running ComfyUI: { profile, workflow, values?, limitMin? }. Returns once ComfyUI took it or refused it. */
  async startRun(raw: unknown): Promise<MediaRunView> {
    if (this.host().closing()) throw coded('Lattice Aspect is shutting down; nothing new starts.', 'UNAVAILABLE');
    const b = (PLAIN(raw) ? raw : {}) as Partial<RunInput> & Record<string, unknown>;
    if (!isRunId(b.profile)) throw coded('Choose a ComfyUI that is running.', 'BAD_REQUEST');
    if (!isRunId(b.workflow)) throw coded('Choose a workflow.', 'BAD_REQUEST');
    const limitMin = b.limitMin === undefined ? RUN_LIMIT_DEFAULT_MIN : b.limitMin;
    const badLimit = runLimitProblem(limitMin);
    if (badLimit) throw coded(badLimit, 'BAD_REQUEST');
    const w = this.findWorkflow(b.workflow);
    const srv = this.ready(b.profile);
    let applied: ReturnType<typeof applySettings>;
    try { applied = applySettings(w.graph, w.exposed, b.values); } catch (error) { throw coded((error as Error).message, 'BAD_REQUEST'); }
    return this.launch({ profile: b.profile, srv, graph: applied.graph, settings: applied.used, workflow: w.id, workflowName: w.name, limitMin: limitMin as number });
  }

  /**
   * A run whose graph was built elsewhere (Creative Studio's recipes, studio.ts): the same checks, record, sending, following
   * and cancelling as a workflow's. Returns once ComfyUI took it or refused it.
   */
  async startPrepared(p: { id?: string; profile: string; graph: ApiGraph; settings: MediaRunSetting[]; workflow: string; workflowName: string; studio?: StudioMeta; limitMin?: number; job?: MediaJob; guest?: string }): Promise<MediaRunView> {
    if (this.host().closing()) throw coded('Lattice Aspect is shutting down; nothing new starts.', 'UNAVAILABLE');
    return this.launch({ ...p, srv: this.ready(p.profile), limitMin: p.limitMin ?? RUN_LIMIT_DEFAULT_MIN });
  }

  /** The profile's ComfyUI if a run may go to it now, or the sentence that refuses it. */
  private ready(profile: string): GenerateServer {
    const srv = this.host().server(profile);
    if (srv === undefined) throw coded('There is no ComfyUI profile with that id.', 'NOT_FOUND');
    if (typeof srv === 'string') throw coded(srv, 'CONFLICT');
    const busy = this.inFlightFor(profile);
    if (busy) throw coded(`${srv.name} is already running ${busy.record.workflowName}. ${busy.record.guest ? 'Wait for it to finish, or stop it in Shared projects' : 'Wait for it to finish or cancel it'}: one run at a time goes to each ComfyUI.`, 'CONFLICT');
    const held = this.host().pause?.holding();
    if (held) throw coded(`${held} Nothing was sent to ${srv.name}.`, 'PAUSED');
    this.host().checkMemory?.(profile, srv.name);
    return srv;
  }

  private async launch(p: { id?: string; profile: string; srv: GenerateServer; graph: ApiGraph; settings: MediaRunSetting[]; workflow: string; workflowName: string; studio?: StudioMeta; limitMin: number; job?: MediaJob; guest?: string }): Promise<MediaRunView> {
    const at = this.now();
    const taken = (id: string) => this.runs.some((r) => r.id === id);
    const record: MediaRunRecord = {
      id: p.id && isRunId(p.id) && !taken(p.id) ? p.id : this.newId(taken), profile: p.profile, profileName: p.srv.name, install: p.srv.install.id, workflow: p.workflow, workflowName: p.workflowName,
      state: 'running', startedAt: this.iso(at), limitMin: p.limitMin,
      settings: p.settings.map((s) => ({ ...s, value: typeof s.value === 'string' && s.value.length > RECORD_CHARS ? `${s.value.slice(0, RECORD_CHARS)}…` : s.value })), files: [],
      // one for another computer has its id before it is sent, so it can be found there when the answer never arrives
      ...(p.studio ? { studio: p.studio } : {}), ...(p.guest ? { guest: p.guest } : {}), ...(p.srv.away ? { away: { label: p.srv.away.label, run: p.srv.away.run }, promptId: randomUUID() } : {}),
    };
    const live = this.entry(record, at + p.limitMin * (this.opts.minuteMs ?? 60_000));
    this.live.set(record.id, live);
    this.runs.unshift(record);
    this.trim();
    this.saveRuns();
    live.sending = this.send(live, p.srv, p.graph, p.job);
    await live.sending;
    live.sending = undefined;
    this.follow();
    return this.runView(record);
  }

  /**
   * Keep the newest runs of each kind: the Generate tab's last 20 and the Studio's last 200 (a Studio record with no file
   * goes before one with a result). One in flight is never dropped. Says whether it dropped any.
   */
  private trim(): boolean {
    let dropped = false;
    const over = (studio: boolean, cap: number) => this.runs.filter((r) => !!r.studio === studio).length > cap;
    const drop = (pick: (r: MediaRunRecord) => boolean) => {
      for (let i = this.runs.length - 1; i >= 0; i--) if (pick(this.runs[i]!) && !this.live.has(this.runs[i]!.id)) { this.runs.splice(i, 1); dropped = true; return true; }
      return false;
    };
    while (over(false, KEEP_RUNS) && drop((r) => !r.studio)) { /* the oldest Generate tab run */ }
    while (over(true, STUDIO_KEEP) && (drop((r) => !!r.studio && !r.files.length) || drop((r) => !!r.studio))) { /* the oldest Studio record */ }
    return dropped;
  }

  /** The Studio's runs, newest first (studio.ts reads them). */
  studioRuns(): MediaRunRecord[] { return this.runs.filter((r) => !!r.studio && !r.guest); }
  /** Those made here for someone a computer is shared with (guests.ts): never in the gallery, gone once they have them. */
  guestRuns(): MediaRunRecord[] { return this.runs.filter((r) => !!r.guest); }
  /** What a computer someone shared says of a run it has not started yet. */
  noteOf(id: string): string | undefined { return this.live.get(id)?.note; }

  /**
   * Whether a run in ComfyUI's history is one this service sent itself: 'studio' for Creative Studio's (recipes and own
   * workflows alike, and what agents and the voice create through it), 'own' for Setup's Your own workflows. Every prompt id
   * ComfyUI gave back in this run of the service is kept in memory (ComfyUI's history holds only the runs since it started,
   * and a ComfyUI the editor shows was started by this run of the service), and the kept records cover the rest. The editor's
   * Add to Creative Studio leaves these out, so "the workflow you just ran" is one run in the editor (from-editor.ts).
   */
  sentBy(promptId: string): 'studio' | 'own' | undefined {
    const s = this.sent.get(promptId);
    if (s) return s;
    const r = this.runs.find((x) => x.promptId === promptId);
    return r ? (r.studio ? 'studio' : 'own') : undefined;
  }

  /** Whether a run is in flight (studio.ts). */
  inFlight(id: string): boolean { return this.live.has(id); }

  /** The profile a run in flight goes to, if one does (studio.ts: one run at a time per ComfyUI). */
  busyWith(profile: string): MediaRunRecord | undefined { return this.inFlightFor(profile)?.record; }

  /** Forget a Studio run's record (Remove from the gallery): its files are never touched. Refused while it is in flight. */
  removeRun(id: string): { removed: string } {
    const r = this.findRun(id);
    if (!r.studio) throw coded('That run is not one of Creative Studio\'s, so it is not removed here.', 'BAD_REQUEST');
    if (this.live.has(id)) throw coded('It is still being made. Cancel it first.', 'CONFLICT');
    this.runs = this.runs.filter((x) => x.id !== id);
    this.saveRuns();
    return { removed: id };
  }

  private async send(live: Live, srv: GenerateServer, graph: ApiGraph, job?: MediaJob): Promise<void> {
    const mine = live.record.promptId;
    if (mine) this.sent.set(mine, live.record.studio ? 'studio' : 'own');
    const r = await loopback(reachOf(srv), '/prompt', 'POST', { ...(srv.away?.job ? { job } : { prompt: graph }), ...(mine ? { prompt_id: mine } : {}) }, srv.away?.job ? JOB_MS : PROMPT_MS, PROMPT_ANSWER_MAX);
    if (!this.live.has(live.record.id)) return;
    if (srv.away?.job && !('error' in r)) {
      if (r.status === 200) { live.unsure = 0; return; }
      if (r.status < 500) return this.finish(live, 'failed', { failure: said(r.json) ?? `${srv.name} did not take it.` });
      live.unsure = 0; return; // the way there broke: it may have arrived
    }
    if ('error' in r && mine) { live.unsure = 0; return; } // it may have arrived: tick looks for it there
    if ('error' in r) return this.finish(live, 'failed', { failure: `${srv.name} did not take the workflow: ${r.error}.` });
    const a = PLAIN(r.json) ? r.json : {};
    if (r.status === 200 && typeof a.prompt_id === 'string' && PROMPT_ID.test(a.prompt_id)) {
      live.record.promptId = a.prompt_id;
      this.sent.set(a.prompt_id, live.record.studio ? 'studio' : 'own');
      // ComfyUI runs the outputs that passed its checks and says which nodes it left out
      const left = nodeErrorLines(a.node_errors, graph);
      if (left.length) live.record.detail = `ComfyUI left part of the workflow out: ${left.join(' ')}`.slice(0, 2000);
      this.saveRuns();
      return;
    }
    if (r.status >= 400 && r.status < 500 && r.json !== undefined) return this.finish(live, 'failed', { failure: `ComfyUI refused the workflow: ${promptErrorText(r.json, graph)}` });
    const words = r.text.trim().slice(0, 300);
    return this.finish(live, 'failed', { failure: `${srv.name} answered the workflow with HTTP ${r.status}${words ? `: ${words}` : ' and no prompt id'}.` });
  }

  /** Whether a run is in flight on this profile, or (none given) on this PC. */
  busyOn(profile?: string): boolean { return [...this.live.values()].some((l) => (profile ? l.record.profile === profile : !l.record.away)); }

  /** The one follow timer, while a run is in flight. */
  private follow(): void {
    if (this.timer || !this.live.size) return;
    this.timer = setInterval(() => void this.tick(), this.opts.followEveryMs ?? FOLLOW_EVERY_MS);
    this.timer.unref?.();
  }
  private idle(): void { if (this.timer && !this.live.size) { clearInterval(this.timer); this.timer = undefined; } }

  /** One round: each run in flight is checked against its time limit, then its history read once. Public for tests. */
  async tick(): Promise<void> {
    if (this.ticking) return;
    this.ticking = true;
    try {
      for (const live of [...this.live.values()]) {
        const r = live.record;
        if (live.ending || live.sending || !r.promptId || live.home?.busy) continue;
        if (this.now() >= (live.home?.by ?? live.deadline)) { await this.interrupt(live, 'limit'); continue; }
        // a ComfyUI that is being stopped is not asked: its end (serverGone, with the reason) or the time limit ends the run
        const srv = this.host().server(r.profile);
        if (typeof srv !== 'object') continue;
        const h = await loopback(reachOf(srv), `/history/${encodeURIComponent(r.promptId)}`, 'GET', undefined, HISTORY_MS, HISTORY_MAX);
        if (!this.live.has(r.id) || live.ending) continue;
        if ('error' in h || h.status !== 200) continue; // read again on the next round
        const ended = srv.away?.job && PLAIN(h.json) ? h.json[r.promptId] : undefined;
        if (PLAIN(ended) && typeof ended.ended === 'string') { srv.away!.tidy([], [], r.promptId); this.finish(live, ended.ended === 'stopped' ? 'stopped' : 'failed', { [ended.ended === 'stopped' ? 'detail' : 'failure']: said(ended) ?? `${srv.name} did not make it.` }); continue; }
        const o = historyOutcome(h.json, r.promptId);
        if (o.state === 'pending') { if (live.unsure !== undefined || srv.away?.job) await this.lookFor(live, srv, r.promptId); continue; }
        if (srv.away && o.state === 'done') { this.bringHome(live, srv, o.files); continue; }
        if (srv.away) { srv.away.tidy(o.files, inputsOf(r), r.promptId); this.finish(live, o.state === 'failed' ? 'failed' : 'stopped', o.state === 'failed' ? { failure: o.failure } : { detail: 'ComfyUI interrupted it (from its own page or another program).' }); continue; }
        const files = o.files.map((f) => withPath(f, srv.install));
        if (o.state === 'done') this.finish(live, 'done', { files });
        else if (o.state === 'failed') this.finish(live, 'failed', { failure: o.failure, files });
        else this.finish(live, 'stopped', { detail: 'ComfyUI interrupted it (from its own page or another program).', files });
      }
    } finally { this.ticking = false; this.idle(); }
  }

  /**
   * A run whose sending got no answer, or that was followed before the app closed: is it there? In ComfyUI's queue it is
   * followed like any other. Three looks that ComfyUI answered without it, in the queue or in its history, end it here, so
   * nothing is called failed while the other computer still makes it.
   */
  private async lookFor(live: Live, srv: GenerateServer, promptId: string): Promise<void> {
    const q = await loopback(reachOf(srv), '/queue', 'GET', undefined, HISTORY_MS, HISTORY_MAX);
    if (!this.live.has(live.record.id) || live.ending || 'error' in q || q.status !== 200 || !PLAIN(q.json)) return;
    const { queue_running: now, queue_pending: next } = q.json;
    if (!Array.isArray(now) || !Array.isArray(next)) return;
    live.note = srv.away?.job ? said({ error: q.json.note }) : undefined;
    // its time limit is for making it, not for waiting its turn on someone's computer
    if (srv.away?.job && next.some((x) => Array.isArray(x) && x[1] === promptId)) live.deadline = this.now() + live.record.limitMin * (this.opts.minuteMs ?? 60_000);
    if ([...now, ...next].some((x) => Array.isArray(x) && x[1] === promptId)) { live.unsure = undefined; return; }
    if ((live.unsure = (live.unsure ?? 0) + 1) < 3) return;
    srv.away?.tidy([], inputsOf(live.record), promptId);
    this.finish(live, 'failed', { failure: `${srv.name} doesn’t have it: the connection dropped while it was sent, or it was cleared there. Make it again.` });
  }

  /** What a run made on another computer comes here, then goes there. Tried again for half an hour when the connection drops. */
  private bringHome(live: Live, srv: GenerateServer, files: MediaRunFile[]): void {
    const r = live.record, home = (live.home ??= { by: this.now() + HOME_MS, stop: new AbortController(), busy: false });
    home.busy = true;
    void srv.away!.bring(r.id, files, home.stop.signal).then(
      (mine) => { srv.away!.tidy(files, inputsOf(r), r.promptId); if (mine.length) this.finish(live, 'done', { files: mine }); else this.finish(live, 'failed', { failure: `It ended on ${srv.away!.label} without a picture or a video Lattice Aspect can bring here.` }); },
      (e: Error & { code?: string }) => { home.busy = false; if (e.code) { srv.away!.tidy(files, inputsOf(r), r.promptId); this.finish(live, 'failed', { failure: `It was made on ${srv.away!.label}, but it could not be brought here. ${e.message}` }); } },
    );
  }

  /** Which start of ComfyUI runs on another computer now ('' for none): a run that another start took has ended with it. */
  awayNow(profile: string, run: string | undefined, why: string): void {
    if (run === undefined) return;
    for (const live of [...this.live.values()]) if (live.record.profile === profile && live.record.away && live.record.away.run !== run && !live.ending) { live.home?.stop.abort(); this.finish(live, 'failed', { failure: why }); }
  }

  /** Ask ComfyUI to stop the run (if it is the one running) and to take it out of its queue (if it waits). */
  private async interrupt(live: Live, why: 'cancel' | 'limit'): Promise<void> {
    live.ending = true; live.home?.stop.abort();
    const r = live.record, srv = this.host().server(r.profile);
    let unanswered = '';
    if (typeof srv === 'object' && r.promptId) {
      const a = await loopback(reachOf(srv), '/interrupt', 'POST', { prompt_id: r.promptId }, INTERRUPT_MS, SMALL_MAX);
      await loopback(reachOf(srv), '/queue', 'POST', { delete: [r.promptId] }, INTERRUPT_MS, SMALL_MAX);
      if ('error' in a || a.status !== 200) unanswered = ` ComfyUI did not confirm it (${'error' in a ? a.error : `HTTP ${a.status}`}).`;
    }
    const took = secondsText((this.now() - Date.parse(r.startedAt)) / 1000);
    if (typeof srv === 'object') srv.away?.tidy([], inputsOf(r), r.promptId);
    const asked = typeof srv === 'object' && r.promptId ? srv.away?.job ? `Lattice Aspect asked ${srv.away.label} to stop it.` : `Lattice Aspect asked ComfyUI to interrupt it.${unanswered}` : r.away ? `${r.away.label} isn’t connected, so ComfyUI there may still finish it.` : `${r.profileName} was not running then, so nothing was asked of it.`;
    this.finish(live, 'stopped', { detail: `${why === 'limit' ? `Stopped at its ${r.limitMin}-minute limit` : `Cancelled after ${took}`}: ${asked}` });
  }

  /** Cancel a run in flight. */
  async cancel(id: string): Promise<MediaRunView> {
    const r = this.findRun(id), live = this.live.get(id);
    if (!live) throw coded(`That run is ${r.state === 'done' ? 'done' : r.state}, so there is nothing to cancel.`, 'CONFLICT');
    if (live.sending) await live.sending.catch(() => undefined);
    if (this.live.has(id) && !live.ending) await this.interrupt(live, 'cancel');
    return this.runView(r);
  }

  private finish(live: Live, state: Exclude<RunState, 'running'>, more: Partial<MediaRunRecord>): void {
    if (this.live.get(live.record.id) !== live) return;
    this.live.delete(live.record.id);
    const at = this.now();
    Object.assign(live.record, { state, endedAt: this.iso(at), seconds: Math.max(0, Math.round((at - Date.parse(live.record.startedAt)) / 1000)) }, more);
    this.saveRuns();
    live.settle();
    this.idle();
    for (const fn of [...this.finished]) { try { fn(live.record); } catch { /* a listener never undoes the run's end */ } }
  }

  /** ComfyUI ended (Stop, the memory guard, a crash, quit): a run in flight on it fails with that reason. */
  serverGone(profile: string, why: string): void {
    for (const live of [...this.live.values()]) if (live.record.profile === profile && !live.ending) this.finish(live, 'failed', { failure: why });
  }

  /** At quit: nothing more is followed; a run in flight is recorded as ended with the app. */
  shutdown(): void {
    if (this.timer) { clearInterval(this.timer); this.timer = undefined; }
    // one on another computer goes on there and is followed again at the next start
    for (const live of [...this.live.values()]) if (live.record.away && live.record.promptId) { live.ending = true; live.home?.stop.abort(); } else this.finish(live, 'failed', { failure: 'Lattice Aspect quit before the run finished.' });
  }

  // ------------------------------------------------------------------------------------------------ a run's files

  /**
   * One of a run's files through ComfyUI's own GET /view: only a file the run's history named, by exactly its three values,
   * from the ComfyUI of the same profile and install while it runs. Streamed, at most VIEW_MAX_BYTES; a Range is passed on.
   */
  async view(runId: string, q: { filename?: string; subfolder?: string; type?: string }, range?: string): Promise<Response> {
    const r = this.findRun(runId);
    const f = r.files.find((x) => x.filename === q.filename && x.subfolder === (q.subfolder ?? '') && x.type === q.type);
    if (!f) throw coded('That run did not name that file, so it is not shown.', 'NOT_FOUND');
    const srv = this.host().server(r.profile);
    if (typeof srv !== 'object' || srv.install.id !== r.install) throw coded(`Start ${r.profileName} again to see this file here; it is at ${f.path ?? 'its output folder'}.`, 'CONFLICT');
    return comfyView({ port: srv.port, name: r.profileName }, f, range, this.viewMax());
  }
}

/**
 * One file through ComfyUI's own GET /view on 127.0.0.1, by exactly the three values a run's history named (the caller has
 * checked that it did), streamed with a size cap and a Range passed on, served with a policy that runs nothing. The Generate
 * tab's runs and the Advanced Workflow Editor's Add to Creative Studio (a run's picture, from-editor.ts) both use it.
 */
export async function comfyView(srv: { port: number; name: string }, f: MediaRunFile, range: string | undefined, max: number): Promise<Response> {
  let up: Response;
  try {
    up = await fetch(`http://127.0.0.1:${srv.port}/view?${new URLSearchParams({ filename: f.filename, subfolder: f.subfolder, type: f.type }).toString()}`, { redirect: 'manual', signal: AbortSignal.timeout(VIEW_MS), headers: range && /^bytes=\d{0,15}-\d{0,15}$/.test(range) ? { range } : {} });
  } catch (error) { throw coded(`${srv.name} did not send the file: ${(error as Error).message}.`, 'UNAVAILABLE'); }
  if (up.status !== 200 && up.status !== 206) {
    await up.body?.cancel().catch(() => undefined);
    throw coded(`${srv.name} answered HTTP ${up.status} for this file; it may have been moved or deleted. It was at ${f.path ?? 'its output folder'}.`, up.status === 404 ? 'NOT_FOUND' : 'UNAVAILABLE');
  }
  const declared = Number(up.headers.get('content-length') ?? NaN);
  if (Number.isFinite(declared) && declared > max) {
    await up.body?.cancel().catch(() => undefined);
    throw coded(`The file is larger than ${Math.round(max / 1024 / 1024)} MB, the most shown here; it is at ${f.path ?? 'its output folder'}.`, 'TOO_LARGE');
  }
  let seen = 0;
  const body = up.body?.pipeThrough(new TransformStream<Uint8Array, Uint8Array>({ transform(chunk, ctl) { seen += chunk.byteLength; if (seen > max) ctl.error(new Error('larger than the cap')); else ctl.enqueue(chunk); } })) ?? null;
  const said = (up.headers.get('content-type') ?? '').split(';')[0]!.trim().toLowerCase();
  const shown = f.kind === 'image' ? (/^image\/(png|jpeg|webp|gif|bmp|avif)$/.test(said) ? said : imageType(f.filename)) : f.kind === 'video' ? (/^video\/(mp4|webm|quicktime|x-matroska)$/.test(said) ? said : videoType(f.filename)) : 'application/octet-stream';
  const headers = new Headers({ 'Content-Type': shown, 'Content-Disposition': disposition(f.kind === 'other' ? 'attachment' : 'inline', f.filename), 'Content-Security-Policy': "default-src 'none'; sandbox" });
  for (const h of ['content-length', 'content-range', 'accept-ranges']) { const v = up.headers.get(h); if (v) headers.set(h, v); }
  return new Response(body, { status: up.status, headers });
}

/** A Content-Disposition with an ASCII fallback, as attachments/routes.ts writes it (not imported from there: that module
 * imports app.ts, which imports this one through service.ts). */
export const disposition = (kind: 'attachment' | 'inline', name: string) => `${kind}; filename="${[...name].map((ch) => (ch.charCodeAt(0) >= 32 && ch.charCodeAt(0) < 127 && ch !== '"' && ch !== '\\' ? ch : '_')).join('')}"; filename*=UTF-8''${encodeURIComponent(name).replace(/['()*]/g, (ch) => `%${ch.charCodeAt(0).toString(16).toUpperCase()}`)}`;
export const imageType = (name: string) => ({ jpg: 'image/jpeg', jpeg: 'image/jpeg', webp: 'image/webp', gif: 'image/gif', bmp: 'image/bmp', avif: 'image/avif' } as Record<string, string>)[name.split('.').pop()!.toLowerCase()] ?? 'image/png';
export const videoType = (name: string) => ({ webm: 'video/webm', mov: 'video/quicktime', mkv: 'video/x-matroska' } as Record<string, string>)[name.split('.').pop()!.toLowerCase()] ?? 'video/mp4';

/** The starting picture a run was sent with, as ComfyUI keeps it. */
const inputsOf = (r: MediaRunRecord): string[] => (r.studio?.picture ? [r.studio.picture.name] : []);

/** Where a file of a run is on disk: the install's ComfyUI\output\<subfolder>\<filename> (temp\ for a preview). */
export function withPath(f: MediaRunFile, install: Pick<ComfyInstall, 'root' | 'mainArg'>): MediaRunFile {
  const comfy = install.mainArg.replace(/\\/g, '/').split('/').slice(0, -1);
  return { ...f, path: path.join(install.root, ...comfy, f.type === 'temp' ? 'temp' : 'output', ...f.subfolder.split(/[\\/]/).filter(Boolean), f.filename) };
}

/** A stored run is kept only in the shape this build writes (the file is not trusted). */
function runRecordOk(raw: unknown): raw is MediaRunRecord {
  if (!PLAIN(raw)) return false;
  const v = raw as Partial<MediaRunRecord>;
  if (![v.id, v.profile, v.install].every((x) => typeof x === 'string' && MEDIA_ID.test(x))) return false;
  // a Studio run's workflow is its recipe's id
  if (typeof v.workflow !== 'string' || !(v.studio ? RECIPE_ID.test(v.workflow) : MEDIA_ID.test(v.workflow))) return false;
  if (v.studio !== undefined && !studioMetaOk(v.studio)) return false;
  if (v.guest !== undefined && typeof v.guest !== 'string') return false;
  if (v.away !== undefined && (!PLAIN(v.away) || typeof v.away.label !== 'string' || typeof v.away.run !== 'string')) return false;
  if (typeof v.profileName !== 'string' || typeof v.workflowName !== 'string' || typeof v.startedAt !== 'string') return false;
  if (!['running', 'done', 'failed', 'stopped'].includes(v.state as string) || !Number.isInteger(v.limitMin)) return false;
  if (!Array.isArray(v.settings) || !v.settings.every((s) => PLAIN(s) && typeof s.node === 'string' && typeof s.input === 'string' && typeof s.label === 'string' && ['string', 'number', 'boolean'].includes(typeof s.value))) return false;
  if (!Array.isArray(v.files) || !v.files.every((f) => PLAIN(f) && typeof f.filename === 'string' && typeof f.subfolder === 'string' && typeof f.type === 'string' && typeof f.node === 'string' && ['image', 'video', 'other'].includes(f.kind as string))) return false;
  return true;
}

/** A stored Studio run's own part, in the shape this build writes. */
function studioMetaOk(raw: unknown): raw is StudioMeta {
  if (!PLAIN(raw)) return false;
  const s = raw as Partial<StudioMeta>;
  if (typeof s.recipe !== 'string' || !RECIPE_ID.test(s.recipe) || typeof s.recipeName !== 'string' || (s.kind !== 'image' && s.kind !== 'video')) return false;
  if (typeof s.prompt !== 'string' || typeof s.requestedAt !== 'string' || !PLAIN(s.values)) return false;
  if (s.picture !== undefined && (!PLAIN(s.picture) || !validPictureName(s.picture.name) || !validStrength(s.picture.strength))) return false;
  if (!Object.values(s.values).every((x) => ['string', 'number', 'boolean'].includes(typeof x))) return false;
  return Array.isArray(s.shown) && s.shown.every((x) => PLAIN(x) && typeof x.id === 'string' && typeof x.label === 'string' && typeof x.value === 'string');
}
