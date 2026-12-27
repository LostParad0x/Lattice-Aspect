import { coded } from '../lib/http.js';
import { MEDIA_ID } from '../../shared/local-media.js';
import { PROMPT_ID, historyFiles, workflowProblemOrGraph, type MediaRunFile } from '../../shared/local-media-generate.js';
import {
  EDITOR_HISTORY_ITEMS, EDITOR_OFFERED, finishedWell, historyGraph, ownRecipeId, readEditorHistory, workflowMakes,
  type EditorAdded, type EditorRunView, type EditorRunsReport,
} from '../../shared/local-media-own.js';
import { VIEW_MAX_BYTES, comfyView, loopback, type GenerateServer, type MediaGenerate } from './generate.js';

/**
 * The Advanced Workflow Editor's Add to Creative Studio (2026-11-23; shared/local-media-own.ts says what ComfyUI keeps of a run
 * and how a run becomes a Studio model, docs/LOCAL-MEDIA.md "Moving workflows between the modes" the whole).
 *
 * ComfyUI's page is another origin, so its graph is never asked of the page. What is read instead, and nothing more: ComfyUI's
 * own routes on 127.0.0.1, on the port of a profile whose ComfyUI this run of the service started and that runs (LocalMedia is
 * the host that says so), each with a time limit and its answer read up to a cap, never following a redirect:
 * - GET /history?max_items=20 (10 s, 32 MB): its newest runs, each with the exact API-form graph it executed, less the ones
 *   this service sent itself (MediaGenerate.sentBy: Creative Studio's and Your own workflows'). ComfyUI keeps
 *   them in memory, so a ComfyUI that has just started has none.
 * - GET /queue (5 s, 8 MB): only how many runs it is running or holding now, so the editor can say "it is still running".
 * - GET /history/<prompt_id> (10 s, 16 MB): one run again, on Add (its graph is taken from ComfyUI's own record at that
 *   moment, never from the page) and for a run's picture (only a file its history names).
 * - GET /view, through comfyView: a picture or a video a run saved, by exactly the three values its history named, streamed
 *   with the Generate tab's cap.
 * Add stores the graph in the one store of the owner's own workflows (generate.ts addFromGraph): the same checks, starting
 * ticks and file as a pasted export. Nothing here starts or ends a process, sends a workflow, or writes a file of ComfyUI's.
 */

const LIST_MS = 10_000, QUEUE_MS = 5_000, ONE_MS = 10_000;
const LIST_MAX = 32 * 1024 * 1024, QUEUE_MAX = 8 * 1024 * 1024, ONE_MAX = 16 * 1024 * 1024;

export interface EditorHost {
  /** The profile's ComfyUI if it is ours and runs, the sentence saying why not, or undefined when there is no such profile. */
  server(profileId: string): GenerateServer | string | undefined;
}

const PLAIN = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);

/** The address of one of a run's pictures or videos through the service. */
export const editorViewUrl = (profile: string, promptId: string, i: number): string => `/api/local-media/editor/runs/${encodeURIComponent(promptId)}/view?${new URLSearchParams({ profile, i: String(i) }).toString()}`;

export class EditorRuns {
  constructor(private readonly opts: { host: EditorHost; generate: MediaGenerate; viewMaxBytes?: number }) {}

  /** The profile's ComfyUI if it is ours and runs, or the sentence that refuses. */
  private running(profile: unknown): GenerateServer & { id: string } {
    if (typeof profile !== 'string' || !MEDIA_ID.test(profile)) throw coded('Say which ComfyUI: the profile the editor shows.', 'BAD_REQUEST');
    const srv = this.opts.host.server(profile);
    if (srv === undefined) throw coded('There is no ComfyUI profile with that id.', 'NOT_FOUND');
    if (typeof srv === 'string') throw coded(srv, 'CONFLICT');
    return { ...srv, id: profile };
  }

  /** The runs Add to Creative Studio offers: the newest that finished without an error first, then the few before it. */
  async list(profile: unknown): Promise<EditorRunsReport> {
    const srv = this.running(profile);
    const h = await loopback(srv.port, `/history?max_items=${EDITOR_HISTORY_ITEMS}`, 'GET', undefined, LIST_MS, LIST_MAX);
    if ('error' in h) throw coded(`${srv.name} did not list its runs: ${h.error}.`, 'UNAVAILABLE');
    if (h.status !== 200 || !PLAIN(h.json)) throw coded(`${srv.name} answered HTTP ${h.status} when asked for its runs.`, 'UNAVAILABLE');
    const q = await loopback(srv.port, '/queue', 'GET', undefined, QUEUE_MS, QUEUE_MAX);
    const queue = !('error' in q) && PLAIN(q.json) ? q.json : {};
    const queued = (Array.isArray(queue.queue_running) ? queue.queue_running.length : 0) + (Array.isArray(queue.queue_pending) ? queue.queue_pending.length : 0);
    // the runs this service sent itself (Creative Studio's, Your own workflows') are left out: "just ran" is a run in the editor
    const read = readEditorHistory(h.json, { offered: EDITOR_OFFERED, taken: this.opts.generate.workflowNames(), ours: (id) => !!this.opts.generate.sentBy(id) });
    const runs: EditorRunView[] = read.runs.map(({ graph: _graph, ...r }) => {
      const i = r.files.findIndex((f) => f.kind === 'image' || f.kind === 'video');
      const f = r.files[i];
      return { ...r, ...(f && (f.kind === 'image' || f.kind === 'video') ? { thumb: { url: editorViewUrl(srv.id, r.promptId, i), kind: f.kind } } : {}) };
    });
    return { profile: srv.id, profileName: srv.name, runs, failed: read.failed, ours: read.ours, queued, limits: { read: EDITOR_HISTORY_ITEMS, offered: EDITOR_OFFERED } };
  }

  /** One run as ComfyUI keeps it now, or the sentence that says why not. */
  private async one(srv: GenerateServer, promptId: unknown): Promise<Record<string, unknown>> {
    if (typeof promptId !== 'string' || !PROMPT_ID.test(promptId)) throw coded('There is no run of ComfyUI with that id.', 'NOT_FOUND');
    const h = await loopback(srv.port, `/history/${encodeURIComponent(promptId)}`, 'GET', undefined, ONE_MS, ONE_MAX);
    if ('error' in h) throw coded(`${srv.name} did not answer for that run: ${h.error}.`, 'UNAVAILABLE');
    const entry = h.status === 200 && PLAIN(h.json) ? h.json[promptId] : undefined;
    if (!PLAIN(entry)) throw coded(`${srv.name} no longer has that run (ComfyUI keeps its runs only while it runs). Run the workflow again in the editor, then click Add to Creative Studio.`, 'NOT_FOUND');
    return entry;
  }

  /** Add: { profile, promptId, name }. The run's graph, read from ComfyUI's history now, becomes an own workflow. */
  async add(raw: unknown): Promise<EditorAdded> {
    const b = PLAIN(raw) ? raw : {};
    const srv = this.running(b.profile);
    const entry = await this.one(srv, b.promptId);
    if (!finishedWell(entry)) throw coded('That run did not finish without an error, so it is not added. Run the workflow until it finishes, then click Add to Creative Studio.', 'CONFLICT');
    const g = workflowProblemOrGraph(historyGraph(entry));
    if ('problem' in g) throw coded(g.problem, 'BAD_REQUEST');
    const makes = workflowMakes(g.graph, historyFiles(entry.outputs));
    if (!makes) throw coded('It saves no picture or video, so Creative Studio has nothing to show from it.', 'BAD_REQUEST');
    const w = this.opts.generate.addFromGraph(b.name, g.graph);
    return { workflow: w.id, recipe: ownRecipeId(w.id), name: w.name, makes };
  }

  /** A picture or a video a run saved: only a file its history names, through ComfyUI's own /view. */
  async view(profile: unknown, promptId: unknown, index: unknown, range?: string): Promise<Response> {
    const srv = this.running(profile);
    const entry = await this.one(srv, promptId);
    const i = typeof index === 'string' && /^\d{1,3}$/.test(index) ? Number(index) : NaN;
    const f: MediaRunFile | undefined = historyFiles(entry.outputs)[i];
    if (!f || f.kind === 'other') throw coded('That run did not save such a file.', 'NOT_FOUND');
    return comfyView({ port: srv.port, name: srv.name }, f, range, this.opts.viewMaxBytes ?? VIEW_MAX_BYTES);
  }
}
