import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { coded } from '../../lib/http.js';
import { beforeRuntime, type RuntimeAdapter, type RuntimeHandle, type RuntimeSink, type RuntimeSpec } from './contract.js';
import { managedRoot } from './path-policy.js';
import { LOCAL_PREFIX, listModels, localEndpoint, readPictureInput, streamChat, type ChatImageRef, type ChatMessage, type ChatToolCall, type LocalEndpoint, type PictureInput } from './local-client.js';
import { cannotSeeWords, learnPictureScale, pictureAllowance, pictureCost, pictureName, promptTokensOf, readPicture, storedPictures, toolPicturesWords, tooLarge } from './local-pictures.js';
import { notShownLine } from './tool-pictures.js';
import { boundedResult, isLocalTool, isWriteTool, localToolSpecs, resolveToolPath, runLocalTool, toolArgs, LOCAL_EDIT_GUIDANCE, LOCAL_READ_TOOLS, LOCAL_WRITE_TOOLS, MAX_RESULT } from './local-tools.js';
import { boundStored, charsPerToken, contextRefusal, fitConversation, recallCap, recallResult, recallSpec, repairTail, replyRoom, reserveText, sizeOf, windowText, PICTURE_PART, RECALL_TOOL, STORE_BOUND, UNPARSED, type ContextRecord, type ContextWindow, type FitResult } from './local-context.js';
import { ATTACHMENT_LIMITS } from '../../../shared/attachments.js';
import { editingTools, runsTrusted, type AccessAvailability } from '../../../shared/access.js';
import type { EffectivePolicy, RuntimeAnswer, RuntimeModel } from '../../../shared/unified.js';
import { runtimeLabel } from '../../../shared/identity.js';
import { HermesManagedAdapter, type HermesOptions } from './hermes.js';
import { hermesConfigProblem, localRuntimeOf, type LocalSubRuntimeState } from '../../../shared/local-runtimes.js';
import { awayText, endpointFor, resolveEndpoints, type LocalEndpointConfig } from '../../local/endpoints.js';
import { signalOf } from './limit-signals.js';
import { strataExtras, type ExtraOptions } from './local-extras.js';
import { strataAccessProblem } from '../../../shared/strata-tools.js';
import { planStrataMcp, withStrataMcp } from './local-mcp.js';
import { strataMcpProblem } from '../../../shared/strata-mcp.js';

/**
 * Local · Strata (WP11, 2026-11-04, docs/LOCAL-MODELS.md): the owner’s local models through Agentic OS's own adapter on his
 * Strata server's OpenAI-compatible chat completions. No process is started: each turn is HTTP to the running server.
 * The conversation is kept by Agentic OS (data/local-conversations/<id>.json) and replayed in the same order every turn,
 * which Strata's conversation cache turns into a prefix hit. The model proposes tool calls; Agentic OS runs them
 * (local-tools.ts), inside the folder, with edits waiting for approval when approvals is Ask. Interrupt aborts the request.
 */
export const LOCAL_VERSION = 'local-strata/1';
/** Tool rounds one turn may take before it stops and says so (a loop guard, not a budget on the work). */
const MAX_STEPS = 200;
const MAX_TEXT = 400_000;

/** endpoints (WP11c, 2026-11-04): the named model servers (server/local/endpoints.ts); absent, url is the one endpoint. */
export interface LocalOptions { url: string; keyEnv: string; dataDir: string; env?: NodeJS.ProcessEnv; endpoints?: readonly LocalEndpointConfig[];
  /** Local · Hermes (WP11b, 2026-11-04): the second sub-runtime, `hermes acp` (hermes.ts). Its data lives beside Strata's. */
  hermes?: Omit<HermesOptions, 'dataDir'>;
  /** Tests only: how long a reply may send nothing before it is stopped (local-client.ts STREAM_IDLE_MS otherwise). */
  streamIdleMs?: number;
  /** Its command and web fetch tools (2026-11-11, local-extras.ts): the job broker, and test seams. */
  extras?: Pick<ExtraOptions, 'jobs' | 'fetchLoopbackForTests'> & { mcpStartMs?: number; mcpCallMs?: number } }
/** context (upgrade plan 4.5, 2026-11-11): how the conversation is fitted to the model's window (local-context.ts); absent
 * on every conversation saved before, which then starts with nothing left out. Kept within STORE_BOUND characters when it
 * is saved whole; during a turn each new message is appended to <id>.tail.jsonl instead (review of 4.5), folded into the
 * .json at the next whole save, a turn's end at the latest. */
interface Conversation { version: 1; id: string; cwd: string; model: string; createdAt: string; updatedAt: string; messages: ChatMessage[]; turns: Array<{ actionId: string; state: 'running' | 'finished' | 'interrupted' | 'failed'; at: string }>; context?: ContextRecord }

const local = () => runtimeLabel('local');
/** How a turn ends when an approval it waited for got no answer in time (2026-11-11: never called the person's cancel). */

/** Whether a Strata turn is offered its write and edit tools (and, in a role that may, the vault's one write): its role
 * writes, or it is Trusted in Standard Local in any role (the owner, 2026-11-12: every tool in every role; editingTools). */
export const strataWrites = (config: RuntimeSpec['config']): boolean => editingTools('local', config);
/** Whether a Strata turn's file tools reach its projects' settings folders such as .git and .claude (review of the
 * every-tool package, 2026-11-12): Trusted in Standard Local, any role, as Claude's file tools and Grok's and Hermes'
 * answers do for such an agent (local-tools.ts LocalToolContext.open). Project Restricted and levels below Trusted keep them
 * closed, as before. */
export const strataFilesOpen = (config: RuntimeSpec['config']): boolean => runsTrusted('local', config);

/** Why a configuration cannot run on Local (undefined: it can). Checked before anything is sent. */
export function localConfigProblem(config: RuntimeSpec['config']): string | undefined {
  // Local · Hermes (WP11b, 2026-11-04) has its own rules (shared/local-runtimes.ts); everything below is Strata's
  if (localRuntimeOf(config) === 'hermes') return config.localEndpoint !== undefined ? 'Local · Hermes calls the model server its own configuration names; a Local endpoint is for Strata agents.' : hermesConfigProblem(config);
  if (config.localEndpoint !== undefined && !/^[a-z0-9][a-z0-9-]{0,39}$/.test(config.localEndpoint)) return 'That Local endpoint id is not valid.';
  // its modes, roles, network and destinations since its command and web fetch tools (2026-11-11, shared/strata-tools.ts);
  // it leads a team as its Orchestrator from the Review role (shared/teams.ts leadRole)
  const access = strataAccessProblem(config); if (access) return access;
  // Trusted (the owner, 2026-11-10), in any role: in Project Restricted it asks nothing less than Within scope (no shell) and, in
  // the Edit role, counts as Trusted for the vault's direct writes, a reviewer there having no write tool; in Standard Local
  // a Trusted agent has every tool its Edit role has, in any role (2026-11-12, shared/access.ts editingTools)
  // approved locations (2026-11-10): its file tools take them, checked by Agentic OS (local-tools.ts); their count is checked
  // with every runtime's (shared/access.ts permissionProblem)
  if (config.locations?.some(l => l.write) && !editingTools('local', config)) return 'A writable location needs a role that writes (Edit), or Trusted in Standard Local.';
  // the owner's MCP servers (2026-11-11, local-mcp.ts) in Standard Local; Project Restricted gets none and says why
  const mcp = strataMcpProblem(config); if (mcp) return mcp;
  if (config.tools?.length || config.grants?.length) return `${local()} has Lattice Aspect's own tools only.`;
  if (!config.model.startsWith(LOCAL_PREFIX) || config.model.length <= LOCAL_PREFIX.length) return `Choose one of the models your Strata server lists (they read "Strata · …").`;
  return undefined;
}

/** folders: approved folders beyond its own (2026-11-10) and the send's attachment folders; none, the prompt is as before. */
const systemPrompt = (cwd: string, write: boolean, ask: boolean, folders: Array<{ path: string; write: boolean }> = []) => [
  `You are a coding agent working in the folder ${cwd} on the user's own PC, through Lattice Aspect.`,
  folders.length
    ? `Your tools: ${[...LOCAL_READ_TOOLS, ...(write ? LOCAL_WRITE_TOOLS : [])].join(', ')}. Paths are relative to that folder, or absolute inside these folders the user approved: ${folders.map(f => `${f.path} (${f.write && write ? 'read and write' : 'read only'})`).join('; ')}. Nothing else can be reached. There is no shell and no network.`
    : `Your tools: ${[...LOCAL_READ_TOOLS, ...(write ? LOCAL_WRITE_TOOLS : [])].join(', ')}. Paths are relative to that folder; nothing outside it can be reached. There is no shell and no network.`,
  write ? (ask ? 'Each write or edit waits for the user\'s approval; a denied one is not applied.' : `Writes and edits inside the folder${folders.some(f => f.write) ? ' and its writable approved folders' : ''} are applied at once.`) : 'You review only: you cannot change files. Say what should change instead.',
  ...(write ? [LOCAL_EDIT_GUIDANCE] : []),
  'End with a short account of what you did.',
].join('\n');

/** The model's window for a turn (upgrade plan 4.5): the owner's own figure for the endpoint (windowTokens, review of 4.5)
 * when he set one, else the server's own figure, else what local.endpoints sets the launcher up for (contextTokens), else
 * nothing known. A smaller figure a refusal taught this conversation stands while that basis is unchanged. */
export function turnWindow(served: number | undefined, configured: number | undefined, learned: ContextRecord['window'], owner?: number): ContextWindow | undefined {
  const basis = windowBasis(served, configured, owner);
  if (learned && learned.basis === basis && (basis === null || learned.tokens < basis)) return { tokens: learned.tokens, source: learned.source };
  return owner ? { tokens: owner, source: 'owner', ...(served ? { reported: served } : {}) } : served ? { tokens: served, source: 'server' } : configured ? { tokens: configured, source: 'configured' } : undefined;
}
/** The figure a window a refusal taught rests on: it holds while this is unchanged. */
const windowBasis = (served: number | undefined, configured: number | undefined, owner?: number) => owner ?? served ?? configured ?? null;
const thousands = (x: number) => x.toLocaleString('en-US');

export class LocalManagedAdapter implements RuntimeAdapter {
  readonly id = 'local';
  constructor(private readonly opts: LocalOptions) {}
  /** Local · Hermes, the sub-runtime a configuration with localRuntime "hermes" runs on. */
  hermes(): HermesManagedAdapter { return new HermesManagedAdapter({ ...this.opts.hermes, dataDir: this.opts.dataDir }); }

  /** The named endpoints (WP11c), none on an install that names no model server (upgrade plan 1.10); without a list at
   * all, the one address (url) as WP11 had it. */
  endpoints(): readonly LocalEndpointConfig[] { return this.opts.endpoints ?? resolveEndpoints(undefined, this.opts.url).endpoints; }
  /** An agent's endpoint: the one it recorded, or the first (every Local agent made before WP11c). */
  private endpoint(id?: string): LocalEndpoint {
    const all = this.endpoints(), e = endpointFor(all, id);
    // a launch profile's endpoint is listed only while its server answers (2026-11-23: say so plainly, not "not in config.json")
    if (!e && id?.startsWith('profile-')) throw coded('The model this agent uses is not running. Start it from the agent\'s conversation or from Local models, then send again.', 'UNAVAILABLE');
    const away = e ? undefined : awayText(id);
    if (away) throw coded(away, 'UNAVAILABLE');
    if (!e && !all.length) throw coded('No local model server is set up on this install. Name one under "local": { "endpoints": [...] } in data/config.json and restart.', 'UNAVAILABLE');
    if (!e) throw coded(`The Local endpoint "${id}" is not in data/config.json ("local.endpoints"). Choose another in the agent's configuration.`, 'UNAVAILABLE');
    const at = localEndpoint(e.baseUrl, e.keyEnv ?? this.opts.keyEnv, this.opts.env ?? process.env, e.label);
    return { ...at, ...(e.contextTokens ? { contextTokens: e.contextTokens } : {}), ...(e.windowTokens ? { windowTokens: e.windowTokens } : {}) };
  }
  private dir() { return path.join(this.opts.dataDir, 'local-conversations'); }
  private file(id: string) { if (!/^[a-f0-9-]{36}$/.test(id)) throw coded('The Local conversation identity is not valid.', 'CONFLICT'); return path.join(this.dir(), `${id}.json`); }
  /** A turn's new messages after the last whole save, one JSON line each ({ i: its position, m: the message }). */
  private tail(id: string) { this.file(id); return path.join(this.dir(), `${id}.tail.jsonl`); }
  private load(id: string): Conversation | undefined {
    try {
      const c = JSON.parse(fs.readFileSync(this.file(id), 'utf8')) as Conversation;
      if (!(c?.version === 1 && c.id === id && Array.isArray(c.messages))) return undefined;
      // what a turn appended after the last whole save, when the app stopped before the turn's end saved it whole: a line
      // is taken only at the position it was written for, so one the whole save already holds is passed over
      let lines: string[] = []; try { lines = fs.readFileSync(this.tail(id), 'utf8').split('\n'); } catch { /* none */ }
      for (const line of lines) {
        if (!line.trim()) continue;
        let r: { i?: unknown; m?: ChatMessage }; try { r = JSON.parse(line); } catch { break; } // a line cut by the stop: nothing after it was written whole
        if (r.i === c.messages.length && r.m && typeof r.m === 'object' && typeof r.m.role === 'string') c.messages.push(r.m);
      }
      return c;
    } catch { return undefined; }
  }
  /** The whole conversation, within its bound (local-context.ts boundStored), and the tail folded in. */
  private save(c: Conversation) {
    fs.mkdirSync(this.dir(), { recursive: true }); c.updatedAt = new Date().toISOString(); const f = this.file(c.id), tmp = `${f}.${process.pid}.tmp`;
    let json = JSON.stringify(c);
    if (json.length > STORE_BOUND && boundStored(c.messages, { shortened: c.context?.shortened ?? 0, dropped: c.context?.dropped ?? 0 }, STORE_BOUND, json.length)) json = JSON.stringify(c);
    fs.writeFileSync(tmp, json); fs.renameSync(tmp, f);
    // a tail that cannot be removed now (held by another program a moment) is harmless: its lines are at positions the
    // whole file already holds, so they are passed over when it is read
    try { fs.rmSync(this.tail(c.id), { force: true }); } catch { /* removed at the next whole save */ }
  }
  /** One new message, appended to the tail instead of the whole conversation written again (each tool round adds two). */
  private append(c: Conversation, m: ChatMessage) {
    c.messages.push(m);
    fs.mkdirSync(this.dir(), { recursive: true });
    fs.appendFileSync(this.tail(c.id), `${JSON.stringify({ i: c.messages.length - 1, m })}\n`);
  }

  /** Project Restricted is Strata (whether it can be used is whether the server answers: the catalog says why not);
   * Standard Local is Hermes (WP11b, 2026-11-04), available when `hermes` is installed. */
  async access(): Promise<AccessAvailability[]> {
    return [{ provider: 'local', mode: 'restricted', available: true }, ...await this.hermes().access()];
  }

  /** Both sub-runtimes' models ("Strata · …", "Hermes · …") and each one's state; throws only when neither can list any. */
  async catalogModels(): Promise<{ models: RuntimeModel[]; subRuntimes: LocalSubRuntimeState[] }> {
    const [strata, hermes] = await Promise.allSettled([this.strataModels(), this.hermes().models()]);
    const state = (id: LocalSubRuntimeState['id'], r: PromiseSettledResult<RuntimeModel[]>): LocalSubRuntimeState => ({ id, label: id === 'strata' ? 'Strata' : 'Hermes', available: r.status === 'fulfilled', ...(r.status === 'rejected' ? { reason: String((r.reason as Error)?.message ?? r.reason).slice(0, 400) } : {}) });
    const subRuntimes = [state('strata', strata), state('hermes', hermes)];
    const models = [...(strata.status === 'fulfilled' ? strata.value : []), ...(hermes.status === 'fulfilled' ? hermes.value : [])];
    // Strata's reason first, as before WP11b; Hermes' after it
    if (!models.length) throw coded(`${subRuntimes[0]!.reason} (Local · Hermes: ${subRuntimes[1]!.reason})`, 'UNAVAILABLE');
    return { models, subRuntimes };
  }
  async models(): Promise<RuntimeModel[]> { return (await this.catalogModels()).models; }

  /** The models every answering endpoint lists, as "<endpoint> · <id>" (WP11c; one endpoint reads "Strata · <id>" as
   * before). Throws the first endpoint's "… is not running at …" when none can be reached. */
  async strataModels(): Promise<RuntimeModel[]> {
    const eps = this.endpoints();
    const lists = await Promise.allSettled(eps.map(e => this.endpointModels(e.id)));
    const models = lists.flatMap(r => (r.status === 'fulfilled' ? r.value : []));
    if (!models.length) throw (lists[0] as PromiseRejectedResult | undefined)?.reason ?? coded('No Local endpoint is configured.', 'UNAVAILABLE');
    const on = new Map<string, string[]>();
    lists.forEach((r, i) => { if (r.status === 'fulfilled') for (const m of r.value) on.set(m.id, [...(on.get(m.id) ?? []), eps[i]!.id]); });
    // a model on two servers is named after the first, the one a pick of it goes to
    return [...on].map(([id, at]) => ({ ...models.find(m => m.id === id)!, endpoints: at }));
  }
  /** One endpoint's models (the New agent panel's list once an endpoint is chosen). */
  async endpointModels(id?: string): Promise<RuntimeModel[]> {
    const e = this.endpoint(id), list = await listModels(e);
    if (!list.length) throw coded(`${e.label ?? 'Strata'} at ${e.host} is running but has no model loaded.`, 'UNAVAILABLE');
    return list.map(m => ({ id: `${LOCAL_PREFIX}${m.id}`, label: `${e.label ?? 'Strata'} · ${m.id}${m.context ? ` (${Math.round(m.context / 1024)}K)` : ''}${m.loaded ? '' : ' · loads on first use'}`, efforts: ['low', 'medium', 'high'], images: false }));
  }

  async observe(spec: { cwd: string; nativeId: string; actionId?: string }): Promise<{ acknowledged: boolean; execution: 'finished' | 'failed' | 'interrupted' | 'unknown'; detail: string }> {
    const c = this.load(spec.nativeId), t = c?.turns.find(x => x.actionId === spec.actionId);
    // a Hermes session id is not one of Strata's conversation ids (those are UUIDs Agentic OS made)
    if (!c && !/^[a-f0-9-]{36}$/.test(spec.nativeId)) return this.hermes().observe();
    if (!c || !t) return { acknowledged: false, execution: 'unknown', detail: `${local()} has no record of this turn in its saved conversation.` };
    const execution = t.state === 'running' ? 'interrupted' : t.state;
    return { acknowledged: true, execution, detail: t.state === 'running' ? `The saved conversation shows this turn started and never finished (the app stopped during it); it is recorded as interrupted.` : `The saved conversation records this turn as ${t.state}.` };
  }

  start(spec: RuntimeSpec, sink: RuntimeSink): RuntimeHandle {
    if (localRuntimeOf(spec.config) === 'hermes') return this.hermes().start(spec, sink);
    const generation = spec.generation ?? randomUUID();
    const endpoint = beforeRuntime(() => {
      const problem = localConfigProblem(spec.config); if (problem) throw coded(`${problem} Nothing was sent.`, 'UNSUPPORTED');
      if (spec.images?.length) throw coded(`${local()} does not take images here. Nothing was sent.`, 'UNSUPPORTED');
      if (spec.text.length + (spec.context?.text?.length ?? 0) > MAX_TEXT) throw coded(`The message is longer than Lattice Aspect sends to a local model in one turn (${MAX_TEXT.toLocaleString('en-US')} characters, its own limit; the model's window is checked as well). Nothing was sent.`, 'TOO_LARGE');
      if (spec.nativeId && !this.load(spec.nativeId)) throw coded(`${local()}'s saved conversation ${spec.nativeId} was not found. Nothing was sent.`, 'CONFLICT');
      return this.endpoint(spec.config.localEndpoint);
    });
    // Trusted (2026-11-10) runs its edits as Within scope does; it differs only in counting as Trusted (the vault writer below).
    // write: its Edit role's file tools, which Trusted in Standard Local has in any role (2026-11-12, editingTools)
    const model = spec.config.model.slice(LOCAL_PREFIX.length), write = strataWrites(spec.config), ask = (spec.config.approvals ?? 'ask') === 'ask', trusted = write && spec.config.approvals === 'trusted';
    // approved locations and the send's attachment folders (2026-11-10): reads in all of them, writes in the writable
    // approved ones of a role that writes; every path still checked by Agentic OS against them (local-tools.ts)
    const writable = write ? (spec.config.locations ?? []).filter(l => l.write).map(l => l.path) : [];
    const readable = [...(spec.config.locations ?? []).filter(l => !l.write || !write).map(l => l.path), ...(spec.attachmentRoots ?? [])];
    const folders = [...writable.map(p => ({ path: p, write: true })), ...readable.map(p => ({ path: p, write: false }))];
    // notes of the vault while it may change them directly (contract.ts vaultWrite): through the vault's one write
    const vault = write ? spec.vaultWrite?.writer : undefined;
    // open: Trusted in Standard Local, any role (2026-11-12): its file tools reach its projects' settings folders, as the
    // other runtimes' do for such an agent (local-tools.ts LocalToolContext.open); Project Restricted stays closed
    const open = strataFilesOpen(spec.config);
    const tools = (root: string) => ({ root, write, ...(open ? { open } : {}), protectedRoots: spec.protectedRoots, ...(readable.length ? { reads: readable } : {}), ...(writable.length ? { writes: writable } : {}), ...(vault ? { vault } : {}) });
    const controller = new AbortController();
    // its command and web fetch tools (2026-11-11, local-extras.ts); every job its commands left ends before the turn does
    // and its MCP servers (2026-11-11, local-mcp.ts), started before the window is checked and closed with the jobs
    const xo = { ...this.opts.extras, env: this.opts.env ?? process.env, keyNames: [this.opts.keyEnv, ...this.endpoints().map(e => e.keyEnv ?? '')].filter(Boolean), alive: () => alive() };
    const extras = withStrataMcp(strataExtras(spec, sink, controller.signal, xo), spec, sink, controller.signal, xo);
    let finish!: (r: Awaited<RuntimeHandle['done']>) => void, settled = false;
    const done = new Promise<Awaited<RuntimeHandle['done']>>(resolve => { finish = r => { if (!settled) { settled = true; void extras.closeAll(r.state === 'finished' ? { generation } : undefined).then(() => resolve(r)); } }; });
    let submitted = false, stopped = '', conversation: Conversation | undefined;
    const waiting = new Map<string, (answer: RuntimeAnswer['decision']) => void>();
    const turnId = () => `${conversation!.id}:${spec.actionId}`;
    // a turn that ends between a tool call and its result leaves the call answered "not run", so the saved conversation is
    // whole for the next turn (a strict server refuses a call without a result; upgrade plan 4.5)
    const mark = (state: Conversation['turns'][number]['state']) => { if (!conversation) return; if (state !== 'finished') repairTail(conversation.messages); const t = conversation.turns.find(x => x.actionId === spec.actionId); if (t) { t.state = state; t.at = new Date().toISOString(); } try { this.save(conversation); } catch { /* the outcome is still reported */ } };
    // the service's idle limit counts a turn as quiet until its runtime reports something (service.ts touch, through raw):
    // the stream, a tool call or a result is reported, at most every 2 seconds. Before upgrade plan 4.5 nothing was, so a
    // Strata turn that worked for 30 minutes was stopped as idle however busy it was.
    let lastAlive = 0;
    const alive = () => { const t = Date.now(); if (t - lastAlive < 2000) return; lastAlive = t; try { sink.raw?.({ runtime: 'local-strata', at: new Date(t).toISOString() }, 'strata/alive'); } catch { /* observation only */ } };

    // waits until the owner answers or the turn stops: the app sets no time limit on it (2026-11-25)
    const approve = (call: ChatToolCall, args: Record<string, unknown>, root: string): Promise<RuntimeAnswer['decision']> => new Promise((resolve, reject) => {
      const target = resolveToolPath(tools(root), args.path, undefined, true) ?? String(args.path);
      const id = `local-${call.id}-${randomUUID().slice(0, 8)}`;
      waiting.set(id, resolve);
      const abort = () => { waiting.delete(id); reject(coded('Stopped while waiting for approval.', 'CANCELLED')); };
      controller.signal.addEventListener('abort', abort, { once: true });
      sink.request({ id, nativeTurnId: turnId(), itemId: call.id, kind: 'approval', title: `${call.function.name === 'write_file' ? 'Write' : 'Edit'} ${path.relative(root, target) || target}?`, args, detail: call.function.name === 'write_file' ? `Write ${typeof args.content === 'string' ? args.content.length : 0} characters to ${target}` : `Replace text in ${target}`, scope: spec.cwd, questions: [],
        decisions: ['allow-once', 'deny', 'cancel'], signal: controller.signal,
        respond: async (answer) => {
          if (!waiting.has(id) || controller.signal.aborted) throw coded('The runtime request is no longer waiting.', 'STALE');
          waiting.delete(id); controller.signal.removeEventListener('abort', abort); resolve(answer.decision);
          return 'sent';
        },
      });
    });

    const run = async () => {
      sink.stage?.('preflight');
      const root = managedRoot(spec.cwd, spec.protectedRoots ?? []);
      if (!root) throw coded(`${local()} cannot work in this folder. Nothing was sent.`, 'FORBIDDEN');
      // its extra tools' start (the MCP servers its permissions name, each within its own limit) beside the model server's
      // list (send speed, 2026-11-12): neither needs the other, both are done before input, and closeAll ends what it
      // started however the turn ends, as before
      const extrasReady = extras.ready(); extrasReady.catch(() => undefined);
      const models = await listModels(endpoint, controller.signal);
      sink.stamp?.('initialized');
      const info = models.find(m => m.id === model);
      if (!info) throw coded(`${endpoint.label ?? 'Strata'} at ${endpoint.host} does not list the model ${model} now (it lists ${models.map(m => m.id).join(', ').slice(0, 200) || 'none'}). Nothing was sent.`, 'UNAVAILABLE');
      if (controller.signal.aborted) throw coded('Cancelled before transmission.', 'CANCELLED');
      const now = new Date().toISOString();
      conversation = spec.nativeId ? this.load(spec.nativeId)! : { version: 1, id: randomUUID(), cwd: root, model, createdAt: now, updatedAt: now, messages: [], turns: [] };
      if (conversation.cwd.toLowerCase() !== root.toLowerCase()) throw coded(`${local()}'s saved conversation belongs to another folder. Nothing was sent.`, 'CONFLICT');
      if (!spec.nativeId) { this.save(conversation); sink.identified?.(conversation.id); }
      await extrasReady;
      // A conversation started ahead of its send (package C) waits here with its MCP servers started: what follows fits the
      // message to the model's window, so it needs the message, which it is given at the send (its length checked again)
      if (sink.beforeSession) {
        await sink.beforeSession();
        if (controller.signal.aborted) throw coded('Cancelled before transmission.', 'CANCELLED');
        if (spec.text.length + (spec.context?.text?.length ?? 0) > MAX_TEXT) throw coded(`The message is longer than Lattice Aspect sends to a local model in one turn (${MAX_TEXT.toLocaleString('en-US')} characters, its own limit; the model's window is checked as well). Nothing was sent.`, 'TOO_LARGE');
      }
      // the model's window (upgrade plan 4.5): the owner's figure, else the server's own, else local.endpoints' launcher
      // figure, else one a refusal named
      const who = `${endpoint.label ?? 'Strata'} at ${endpoint.host}`;
      let window = turnWindow(info.context, endpoint.contextTokens, conversation.context?.window, endpoint.windowTokens);
      const text = [spec.context?.text, spec.text].filter(Boolean).join('\n\n');
      // pictures (2026-11-23, local-pictures.ts): the server is asked whether the model takes them only when this message
      // brings one or the conversation holds one, so a conversation without pictures sends exactly what it sent before.
      // Taken: each attached picture is read from the send's attachment folder and goes as an image part after the words.
      // Not taken: the path in the attachments block, as before, and the conversation is told once why.
      const attached = spec.attachmentImages ?? [], left = spec.attachmentImagesLeft ?? [];
      let sight: PictureInput | undefined = attached.length || left.length || storedPictures(conversation.messages) ? await readPictureInput(endpoint, info, controller.signal) : undefined;
      if (controller.signal.aborted) throw coded('Cancelled before transmission.', 'CANCELLED');
      const refs: ChatImageRef[] = [], unread: string[] = [], pictureData = new Map<string, string>();
      if (sight?.takes) for (const file of attached) { const r = readPicture(file, spec.attachmentRoots ?? []); if ('problem' in r) unread.push(r.problem); else { refs.push(r.ref); pictureData.set(r.ref.path, r.data); } }
      const scale = () => conversation!.context?.pictureScale?.scale;
      let pictures = sight?.takes ? { cost: (r: ChatImageRef) => pictureCost(r, scale()) } : undefined;
      const message: ChatMessage = { role: 'user', content: text, ...(refs.length ? { images: refs } : {}) };
      const pictureTokens = refs.reduce((a, r) => a + pictureCost(r, scale()), 0);
      // Agentic OS's own tools for this turn (the vault tools, upgrade plan 2.3): the model proposes a call like any
      // other and the service answers it for this session only. Their names never clash with the file tools'.
      const host = (spec.hostTools?.specs ?? []).filter(t => !isLocalTool(t.name) && t.name !== RECALL_TOOL && !extras.handles(t.name)), hostNames = new Set(host.map(t => t.name));
      const hostSpecs = host.map(t => { const { $schema: _draft, ...parameters } = z.toJSONSchema(t.input) as Record<string, unknown>; return { type: 'function', function: { name: t.name, description: t.description, parameters } }; });
      // the tools and the instructions as the request carries them, for what the MCP servers' plan below decides
      const build = () => ({ specs: [...localToolSpecs(write, folders.length > 0), ...extras.specs, ...hostSpecs], system: { role: 'system', content: extras.prompt(systemPrompt(root, write, ask, folders)) } as ChatMessage });
      const hasSystem = conversation.messages[0]?.role === 'system';
      const marks = () => ({ shortened: conversation!.context?.shortened ?? 0, dropped: conversation!.context?.dropped ?? 0 });
      const preview = (b: ReturnType<typeof build>, w: ContextWindow) => fitConversation({ messages: [b.system, ...conversation!.messages.slice(hasSystem ? 1 : 0), message], marks: hasSystem ? marks() : { shortened: 0, dropped: 0 }, window: w, perToken: charsPerToken(conversation!.context?.measure), toolsChars: sizeOf([...b.specs, recallSpec()]), who, ...(pictures ? { pictures } : {}) });
      // the owner's MCP servers (2026-11-12): offered in full within Agentic OS's budget for their definitions, smallest
      // first, the rest through its catalog of MCP tools, and never the reason a turn is refused (local-mcp.ts
      // planStrataMcp). With no window known its ceiling is the budget (tools on demand, 2026-11-13; every server was offered
      // in full before), and there is nothing to fit against.
      const planned = window;
      const mcpBudget = planStrataMcp(extras, { window: planned?.tokens, perToken: charsPerToken(conversation.context?.measure), own: () => { const b = build(); return sizeOf(b.system) + sizeOf([...b.specs, recallSpec()]); }, fits: () => (planned ? preview(build(), planned).fits : true) });
      const { specs, system } = build();
      const settingsWords = open ? 'its projects\' settings folders such as .git and .claude open to its file tools (Trusted, as on the other runtimes); your home folder\'s credential folders, .ssh and secret-looking names refused' : '.git and the other settings folders, and secret-looking names, refused';
      const effective: EffectivePolicy = {
        requested: spec.config.policy, version: LOCAL_VERSION,
        runtime: { access: 'restricted', server: endpoint.host, model, ...(info.context ? { context: info.context } : {}), ...(sight ? { pictures: sight.takes ? `sent as pictures (${who} says the model takes them, in its ${sight.source})` : 'paths only (the model does not take pictures)' } : {}), window: window ? windowText(window, who) : `not known (${who} reports none and local.endpoints sets none)`, network: 'off', tools: [...LOCAL_READ_TOOLS, ...(write ? LOCAL_WRITE_TOOLS : []), ...extras.names, ...(spec.hostTools?.specs ?? []).map(t => t.name), ...(conversation.context?.recall ? [RECALL_TOOL] : [])], approvals: write ? (ask ? 'ask' : trusted ? 'trusted' : 'scoped') : 'none', ...(vault ? { vaultWrites: 'note-writer' } : {}), ...(writable.length ? { writableLocations: writable } : {}), ...(readable.length ? { readOnlyLocations: readable } : {}), ...extras.runtime },
        enforcement: ['Lattice Aspect runs every tool call itself; the model only proposes them', folders.length ? `Each path is checked against the folder and its approved folders before use (read only: ${readable.join(', ') || 'none'}; read and write: ${writable.join(', ') || 'none'}; links, junctions and hard links out of them refused; ${settingsWords})` : `Each path is checked against the folder before use (links, junctions and hard links out of it refused; ${settingsWords})`, ...extras.enforcement, ...(vault ? [`Notes of your vault (${vault.root}) are written through Lattice Aspect's vault write when it names one by its full path: only notes, the version each replaces kept and listed in Memory review at once, with an undo`] : []), write ? (ask ? 'Every write and edit waits for your approval' : `Writes and edits in its folder${writable.length ? ' and its writable approved folders' : ''} run without asking${trusted ? ` (Trusted: the same file tools and checks as Within scope${extras.handles('run_command') ? '' : '; it has no shell'})` : ''}`) : 'Review: no write tools are offered',
          window ? `Each request is fitted to the model's window (${windowText(window, who)}), of which Lattice Aspect keeps ${reserveText(window.tokens)}: when the conversation outgrows it, earlier tool results are shortened first, then the oldest turns are left out (listed in its instructions; the newest context packet is carried whole), then a result too long for what is left is cut; each says so, and recall_result reads any of them again` : 'The model\'s window is not known, so each request carries the whole conversation; a refusal that names the window teaches it',
          `The saved conversation is kept within ${thousands(STORE_BOUND)} characters: past that, the oldest tool results the model no longer receives whole are removed from it, oldest first, and say so; what the model still receives is never removed`],
        limitations: [`The model runs on your ${endpoint.label ?? 'Strata'} server at ${endpoint.host}, which Lattice Aspect does not confine; it receives what its tools read.`, ...extras.limitations, 'A path replaced by another program between the check and its use is not caught.', 'Tokens are counted from characters at the ratio the server\'s own usage reports measured for this conversation (3 characters a token until it has reported one), so a request near the window may still be refused. It is then fitted again once: to a smaller window the refusal names, kept for later turns; or, when the refusal names the window already used (or none, while that window is the server\'s or yours), to the same window with the count corrected from the refusal\'s own count of the request, or a quarter fewer characters a token when it gives none.'],
        observedAt: new Date().toISOString(), verified: 'fixture-tested',
      };
      sink.binding(conversation.id, effective);
      sink.stage?.('ready');
      await sink.beforeSubmit?.();
      if (controller.signal.aborted) throw coded('Cancelled before transmission.', 'CANCELLED');
      // recall_result is offered once something of the conversation has been left out or cut, and from then on (the tool
      // list is part of the prompt's beginning, which the server caches, so it changes only when the conversation does)
      const offered = () => (conversation!.context?.recall ? [...specs, recallSpec()] : specs);
      // the window and the reply's room said as what they are (review of 4.5): the reserve is Agentic OS's own, not the
      // model's, and a request that fits the model's window is refused only for it, which is said instead of a larger window
      const tooBig = (f: FitResult, w: ContextWindow) => {
        const reserveOnly = f.tokens <= w.tokens;
        return { reserveOnly, words: `${model}'s window is ${windowText(w, who)}, of which Lattice Aspect keeps ${reserveText(w.tokens)}.${reserveOnly ? ' That much fits the model\'s window, but not beside the reserve, which Lattice Aspect keeps free so the model has room to answer: it is refused for that reason alone.' : ''}` };
      };
      // before anything is sent: the conversation with this message must fit the window, else nothing is sent
      if (window) {
        const perToken = charsPerToken(conversation.context?.measure), fit = preview({ specs, system }, window);
        if (!fit.fits) {
          // what takes the room: the message, and Agentic OS's instructions with the definitions of its tools (an
          // Orchestrator's 24 by default take thousands of tokens by its count), said apart so the advice fits the cause
          const tools = offered(), own = Math.ceil((sizeOf(system) + sizeOf(tools)) / perToken), words = Math.ceil(sizeOf({ role: 'user', content: text }) / perToken), budget = window.tokens - replyRoom(window.tokens), why = tooBig(fit, window);
          // its pictures counted apart, and whose figure that is (2026-11-23)
          const withPictures = refs.length ? ` (${thousands(pictureTokens)} of them for ${refs.length === 1 ? 'its picture' : `its ${refs.length} pictures`}, ${scale() ? 'at the rate the server\'s own counts taught' : 'by Lattice Aspect\'s own allowance before the server has reported a count'})` : '';
          const packet = fit.packet?.carried ? `, the context packet it carries from an earlier turn (${thousands(fit.packet.chars)} characters, in every request)` : '';
          const advice = own > budget / 2 ? (why.reserveOnly ? 'The instructions and tool definitions take more than half of what that reserve leaves, so a model served with a larger window would leave room for both.' : 'The instructions and tool definitions alone take more than half of what that reserve leaves, so this role needs a model served with a larger window.') : refs.length ? 'Attach a smaller picture or fewer of them, or use a model served with a larger window.' : 'Shorten it, or attach the material as a file for it to read in parts.';
          throw coded(`This message does not fit the model's window: it needs about ${thousands(words + pictureTokens)} tokens${withPictures} beside about ${thousands(own)} for Lattice Aspect's instructions and the definitions of its ${tools.length} tools${packet}, about ${thousands(fit.tokens)} in all by Lattice Aspect's count, and ${why.words}${extras.mcpSizes(perToken)} Nothing was sent. ${advice}`, 'TOO_LARGE');
        }
      }
      // which MCP servers are in the catalog and why, said once in a conversation and again when that changes (2026-11-12)
      const catalog = extras.mcpCatalog(), hadCatalog = conversation.context?.mcpCatalog ?? [];
      if (catalog.join('\n') !== hadCatalog.join('\n')) {
        if (catalog.length && mcpBudget !== undefined) sink.event({ kind: 'diagnostic', text: extras.mcpCatalogWords(window?.tokens, charsPerToken(conversation.context?.measure), mcpBudget) });
        conversation.context = { version: 1, shortened: 0, dropped: 0, ...conversation.context, mcpCatalog: catalog.length ? catalog : undefined };
      }
      // which catalog servers' own notes this conversation already has (2026-11-13): not given again with their lists
      extras.mcpNotesSeen(conversation.context?.mcpNotes ?? []);
      sink.stage?.('submission-begun'); submitted = true;
      // what became of the message's pictures, under it in the conversation (shared/picture-note.ts) and in its record: a
      // model that cannot see them is said once for the conversation; those it was sent are said when the server takes the
      // request (seenNote, below)
      const names = [...attached.map(f => pictureName(f.path)), ...left.map(l => l.name)];
      const leftWords = left.map(l => (l.reason === 'size' ? tooLarge(l.name, l.bytes) : `${l.name} reached the model as its path only: Lattice Aspect sends at most ${ATTACHMENT_LIMITS.nativeImages} pictures with one message, as it does to every runtime.`));
      const tell = (note: { seen: string[]; notSeen: string[]; words: string }) => { sink.event({ kind: 'diagnostic', text: note.words }); try { sink.pictures?.(note); } catch { /* a line, never a reason to stop */ } };
      let seenNote: { seen: string[]; notSeen: string[]; words: string } | undefined;
      if (sight && !sight.takes && names.length && conversation.context?.noPictures !== model) {
        tell({ seen: [], notSeen: names, words: cannotSeeWords(model, who, sight, names) });
        conversation.context = { version: 1, shortened: 0, dropped: 0, ...conversation.context, noPictures: model };
      } else if (sight?.takes) {
        const notSeen = names.filter(n => !refs.some(r => r.name === n)), problems = [...unread, ...leftWords];
        if (refs.length) seenNote = { seen: refs.map(r => r.name), notSeen, words: [`Seen as ${refs.length === 1 ? 'a picture' : `${refs.length} pictures`} by ${model}: ${refs.map(r => r.name).join(', ')}.`, ...problems].join(' ') };
        else if (problems.length) tell({ seen: [], notSeen, words: problems.join(' ') });
      }
      if (!hasSystem) {
        conversation.messages.unshift(system);
        // every stored position moved by one: the marks with them
        if (conversation.context) { conversation.context.shortened = conversation.context.shortened ? conversation.context.shortened + 1 : 0; conversation.context.dropped = conversation.context.dropped ? conversation.context.dropped + 1 : 0; }
      } else conversation.messages[0] = system;
      conversation.messages.push(message);
      conversation.turns.push({ actionId: spec.actionId, state: 'running', at: new Date().toISOString() });
      conversation.turns = conversation.turns.slice(-200);
      this.save(conversation);

      // refit: what a refusal as too long changed, said once the request fitted again is known to fit (review of 4.5)
      let acknowledged = false, refits = 0, refit: { refused: string; correction: string } | undefined;
      for (let step = 0; ; step++) {
        if (step >= MAX_STEPS) { sink.event({ kind: 'diagnostic', text: `Lattice Aspect stopped this turn after ${MAX_STEPS} tool rounds (its own guard against a loop, not a limit of the model or ${who}). Send a message to let it continue.` }); break; }
        const itemId = `${spec.actionId}:m${step}`;
        const perToken = charsPerToken(conversation.context?.measure);
        let fitted = fitConversation({ messages: conversation.messages, marks: marks(), window, perToken, toolsChars: sizeOf(offered()), who, ...(pictures ? { pictures } : {}) });
        // the first time something is left out or cut, recall_result joins the tools (counted in a second fit)
        if (!conversation.context?.recall && (fitted.moved || fitted.cut.length || fitted.leftOut.results || fitted.leftOut.turns)) {
          conversation.context = { version: 1, shortened: 0, dropped: 0, ...conversation.context, recall: true };
          fitted = fitConversation({ messages: conversation.messages, marks: fitted.marks, window, perToken, toolsChars: sizeOf(offered()), who, ...(pictures ? { pictures } : {}) });
        }
        if (fitted.moved) {
          const before = { ...marks() };
          conversation.context = { version: 1, ...conversation.context, ...fitted.marks };
          // an MCP server's notes given in a result that may now be shortened or left out come again with its next list
          if (fitted.marks.shortened > before.shortened || fitted.marks.dropped > before.dropped) { extras.mcpNotesSeen([]); conversation.context.mcpNotes = undefined; }
          this.save(conversation);
          const turns = fitted.leftOut.turns, results = fitted.leftOut.results;
          if (fitted.marks.shortened > before.shortened || fitted.marks.dropped > before.dropped) sink.event({ kind: 'diagnostic', text: `To fit the model's window (${windowText(window!, who)}), ${[results ? `${results} earlier tool result${results === 1 ? ' is' : 's are'} shown as a note` : '', turns ? `the first ${turns} turn${turns === 1 ? ' is' : 's are'} left out, listed in its instructions` : ''].filter(Boolean).join(' and ') || 'earlier tool calls are shortened'}. Nothing saved is removed; recall_result reads any of them again.` });
        }
        if (fitted.cut.length) sink.event({ kind: 'diagnostic', text: `${fitted.cut.map(c => `Result ${c.rid ?? ''} was cut at ${c.at.toLocaleString('en-US')} of ${c.of.toLocaleString('en-US')} characters`).join('; ')} to fit the model's window (${windowText(window!, who)}); the model can read on with recall_result.` });
        if (!fitted.fits) {
          const why = tooBig(fitted, window!);
          throw coded(`${refit ? `${refit.refused}. ${refit.correction}; even so, the` : 'The'} conversation no longer fits the model's window: its instructions, tool definitions${fitted.packet?.carried ? ', the context packet it carries' : ''} and newest messages need about ${thousands(fitted.tokens)} tokens by Lattice Aspect's count, and ${why.words} What it did so far is kept; send a shorter message to go on.`, 'TOO_LARGE');
        }
        if (refit) { sink.event({ kind: 'diagnostic', text: `${refit.refused}. ${refit.correction} and sent it again.` }); refit = undefined; }
        // the tools this request offers: recall_result answers only when it is one of them
        const offeredNow = offered(), recallOffered = offeredNow.some(t => (t as { function?: { name?: string } }).function?.name === RECALL_TOOL);
        let sawText = false;
        let result;
        // the pictures this request carries, each read once a turn from its attachment folder (local-pictures.ts readPicture)
        const carried: ChatImageRef[] = [];
        const request = fitted.pictures.sent ? fitted.messages.map(m => (m.role === 'user' && typeof m.content !== 'string' ? { ...m, content: m.content.map(part => {
          if (part.type !== 'image_url' || !part.image_url.url.startsWith(PICTURE_PART)) return part;
          const [i, j] = part.image_url.url.slice(PICTURE_PART.length).split(':').map(Number), stored = conversation!.messages[i!], ref = stored?.role === 'user' ? stored.images?.[j!] : undefined;
          let data = ref ? pictureData.get(ref.path) : undefined;
          // a picture a tool returned is read again within the folder its tool read it from (2026-11-23, tool-pictures.ts)
          if (ref && !data) { const r = readPicture(ref, [...(spec.attachmentRoots ?? []), ...(ref.root ? [ref.root] : [])]); if (!('problem' in r)) { data = r.data; pictureData.set(ref.path, data); } }
          if (!ref || !data) return { type: 'text' as const, text: `[Lattice Aspect: the picture ${ref?.name ?? ''} ${stored?.role === 'user' && stored.tool ? `${stored.tool} returned earlier` : 'attached earlier'} is no longer kept, so it is not shown here.]` };
          carried.push(ref);
          return { type: 'image_url' as const, image_url: { url: data } };
        }) } : m)) : fitted.messages;
        try {
          alive();
          result = await streamChat(endpoint, { model, messages: request, tools: offeredNow, ...(spec.config.effort ? { effort: spec.config.effort } : {}) }, {
            accepted: () => { alive(); if (!acknowledged) { acknowledged = true; sink.acknowledged(turnId()); sink.stage?.('acknowledged'); } if (seenNote && carried.length) { tell(seenNote); seenNote = undefined; } },
            text: d => { sawText = true; alive(); sink.event({ kind: 'text', text: d, nativeTurnId: turnId(), itemId }); },
            reasoning: () => alive(),
            // a long tool call streams only its arguments: still activity (review of 4.5)
            tool: () => alive(),
          }, controller.signal, { ...(this.opts.streamIdleMs ? { idleMs: this.opts.streamIdleMs } : {}) });
        } catch (error) {
          const partial = (error as { partial?: { content: string } }).partial;
          // the server refused the conversation as longer than its window, and it is fitted again once (review of 4.5). A
          // window it names smaller than the one used is the model's: kept for later turns while the reported one is
          // unchanged. One the same or larger, or none while the window used is the server's, the owner's or one a refusal
          // named, means Agentic OS's count ran low: the window is kept and the count corrected from the refusal's own count
          // of the request, else by a quarter, saved as a measurement the next usage report replaces. With neither, three
          // quarters of what was sent, said as Agentic OS's own estimate.
          const over = !controller.signal.aborted && refits === 0 && !partial?.content ? contextRefusal(error) : undefined;
          if (over) {
            refits++;
            const at = new Date().toISOString(), basis = windowBasis(info.context, endpoint.contextTokens, endpoint.windowTokens);
            const refused = `${who} refused the conversation as longer than the model's window (its words: "${over.words}")`;
            const smaller = over.window !== undefined && (!window || over.window < window.tokens);
            const countLow = !smaller && !!window && (over.window !== undefined || ['server', 'owner', 'refused'].includes(window.source));
            if (countLow && carried.length && over.promptTokens && over.promptTokens > fitted.tokens) {
              // the request carried pictures and the refusal counted it (2026-11-23): their count ran low, not the words'
              const learned = learnPictureScale(over.promptTokens, fitted.chars - fitted.pictures.chars, perToken, carried.map(r => r.allowance)) ?? (scale() ?? 1) * 4 / 3;
              conversation.context = { version: 1, shortened: 0, dropped: 0, ...conversation.context, pictureScale: { scale: learned, at, source: 'refusal' } };
              refit = { refused: `${refused}${over.window === undefined ? ', naming no window' : `, naming ${thousands(over.window)} tokens`}`, correction: `Lattice Aspect's count of the pictures had run low, so it counts each at ${Math.round(learned * 100)} % of its own allowance for this conversation now (${who}'s own count of the refused request: ${thousands(over.promptTokens)} tokens) and fitted it again to the same window (${windowText(window!, who)})` };
            } else if (countLow) {
              const measured = over.promptTokens && over.promptTokens > fitted.tokens ? over.promptTokens : undefined;
              // a request with pictures and no count: the pictures are counted a third higher as well (2026-11-23)
              if (carried.length && !measured) conversation.context = { version: 1, shortened: 0, dropped: 0, ...conversation.context, pictureScale: { scale: Math.min(4, (scale() ?? 1) * 4 / 3), at, source: 'raised' } };
              const measure = { chars: fitted.chars, tokens: measured ?? Math.ceil(fitted.chars / (perToken * 0.75)), at, source: measured ? 'refusal' as const : 'lowered' as const };
              conversation.context = { version: 1, shortened: 0, dropped: 0, ...conversation.context, measure };
              const ratio = Math.round(charsPerToken(measure) * 10) / 10;
              const named = over.window === undefined ? ', naming no window' : `, naming ${thousands(over.window)} tokens, ${over.window === window!.tokens ? 'the window it was fitted to' : `more than the ${thousands(window!.tokens)} it was fitted to`}`;
              refit = { refused: `${refused}${named}`, correction: `Lattice Aspect's count of tokens had run low, so it counts ${ratio.toLocaleString('en-US')} characters a token for this conversation now (${measured ? `${who}'s own count of the refused request: ${thousands(measured)} tokens for ${thousands(fitted.chars)} characters` : `a quarter fewer than before, its own correction, since ${who} gave no count`}) and fitted it again to the same window (${windowText(window!, who)})` };
            } else {
              const next: ContextWindow = smaller ? { tokens: over.window!, source: 'refused' } : { tokens: Math.max(1024, Math.floor(Math.min(fitted.tokens, window?.tokens ?? fitted.tokens) * 0.75)), source: 'shrunk' };
              window = next;
              conversation.context = { version: 1, shortened: 0, dropped: 0, ...conversation.context, window: { tokens: next.tokens, source: next.source as 'refused' | 'shrunk', at, basis } };
              refit = { refused, correction: `Lattice Aspect fitted it to ${windowText(next, who)}` };
            }
            this.save(conversation);
            step--; continue;
          }
          if (partial?.content) { conversation.messages.push({ role: 'assistant', content: partial.content }); this.save(conversation); }
          if (sawText) sink.messageCompleted?.(itemId);
          throw error;
        }
        refits = 0;
        if (result.usage) sink.event({ kind: 'usage', text: 'Local server usage report', detail: result.usage });
        // the server's own count of what was sent measures this conversation's characters per token; a request that carried
        // pictures measures what they took instead (2026-11-23, local-pictures.ts learnPictureScale), the words' ratio kept
        const prompt = Number((result.usage as { prompt_tokens?: unknown } | undefined)?.prompt_tokens);
        if (carried.length) {
          const counted = promptTokensOf(result), learned = counted ? learnPictureScale(counted, fitted.chars - fitted.pictures.chars, perToken, carried.map(r => r.allowance)) : undefined;
          if (learned) conversation.context = { version: 1, shortened: 0, dropped: 0, ...conversation.context, pictureScale: { scale: learned, at: new Date().toISOString(), source: 'usage' } };
        } else if (Number.isFinite(prompt) && prompt > 0) conversation.context = { version: 1, shortened: 0, dropped: 0, ...conversation.context, measure: { chars: fitted.chars, tokens: prompt, at: new Date().toISOString(), source: 'usage' } };
        // appended, not the whole conversation written again; the turn's end saves it whole (with the measurement)
        this.append(conversation, { role: 'assistant', content: result.content || null, ...(result.toolCalls.length ? { tool_calls: result.toolCalls } : {}) });
        if (sawText) sink.messageCompleted?.(itemId);
        // finish_reason "length": the server ended the reply at its own limit (Agentic OS asks for no maximum on a turn)
        if (!result.toolCalls.length) { if (result.finish === 'length') sink.event({ kind: 'diagnostic', text: `${who} ended the reply at its length limit (finish reason "length"); Lattice Aspect sets no limit on a reply. Send a message to let it continue.` }); break; }
        // the pictures this step's app tools returned (2026-11-23, tool-pictures.ts): one message after all the step's results
        const returned: Array<{ tool: string; refs: ChatImageRef[] }> = [];
        for (const call of result.toolCalls) {
          const name = call.function.name, parsed = toolArgs(call.function.arguments), writes = isWriteTool(name);
          const args = typeof parsed === 'string' ? {} : parsed, shown = extras.shown(name, args) ?? Object.fromEntries(Object.entries(args).map(([k, v]) => [k, typeof v === 'string' && v.length > 400 ? `${v.slice(0, 400)}…` : v]));
          // a call through the catalog of MCP tools is shown as the tool it calls, as that tool offered in full would be
          const as = extras.shownName(name, args).slice(0, 80);
          alive();
          sink.event({ kind: writes ? 'change' : 'tool', text: as, sourceId: `${call.id}:started`, itemId: call.id, nativeTurnId: turnId(), detail: { phase: 'started', tool: as, input: shown } });
          let out: { ok: boolean; text: string; changed?: string; full?: string; detail?: Record<string, unknown> };
          // arguments that are not a JSON object: never run; later requests carry them as one (local-context.ts
          // sendableCalls), so a strict server takes the conversation, and the model is told why (review of 4.5)
          if (typeof parsed === 'string') out = { ok: false, text: `Not run: ${parsed} Lattice Aspect ran nothing for this call${result.finish === 'length' ? ` (the reply ended at ${who}'s length limit in the middle of it)` : ''}; later requests show what you sent under "${UNPARSED}". Call it again with its arguments as one JSON object.` };
          else if (hostNames.has(name)) {
            const r = await spec.hostTools!.call(name, args, { callId: `${spec.actionId}:${call.id}`, nativeTurnId: turnId() });
            out = { ok: r.success, text: r.text };
            // a picture it returned: an image part after this step's results when the model takes pictures, else a plain line
            if (r.pictures?.length) {
              sight ??= await readPictureInput(endpoint, info, controller.signal);
              if (sight.takes) {
                pictures ??= { cost: (x: ChatImageRef) => pictureCost(x, scale()) };
                const refs = r.pictures.map(p => { pictureData.set(p.file.path, `data:${p.mimeType};base64,${p.data}`); return { path: p.file.path, root: p.file.root, type: p.mimeType, name: p.name, bytes: p.bytes, allowance: pictureAllowance(p.width, p.height) }; });
                returned.push({ tool: name, refs });
              } else out = { ...out, text: `${out.text}\n${notShownLine(r.pictures, `${model} does not take pictures (${sight.source === 'model list' ? `${who} lists it with text input only` : sight.source === '/props' ? `${who} reports no vision in /props` : `${who} does not say it takes pictures`}).`)}` };
            }
          }
          // a result left out or cut to fit the window, read again from the saved conversation (nothing else is reached);
          // only when this request offered it, as for any tool
          else if (name === RECALL_TOOL) out = recallOffered ? recallResult(conversation.messages, args, recallCap(window, charsPerToken(conversation.context?.measure), MAX_RESULT)) : { ok: false, text: `There is no tool named "${RECALL_TOOL}" in this request: Lattice Aspect offers it once something of this conversation has been left out or cut to fit the model's window, and nothing has been yet.` };
          else if (writes && write && ask) {
            const decision = await approve(call, args, root);
            if (decision === 'cancel') { stopped = 'You cancelled the turn at an approval.'; out = { ok: false, text: 'The user cancelled this turn.' }; }
            else out = decision === 'allow-once' ? runLocalTool(tools(root), name, args) : { ok: false, text: 'The user declined this change; it was not applied.' };
          } else if (extras.handles(name)) { const r = await extras.call(name, args, { callId: call.id, nativeTurnId: turnId(), root, resultId: `r${conversation.messages.filter(m => m.role === 'tool').length + 1}` }); if (r.cancel) stopped = 'You cancelled the turn at an approval.'; out = r; }
          else out = runLocalTool(tools(root), name, args);
          alive();
          sink.event({ kind: writes ? 'change' : 'tool', text: as, sourceId: `${call.id}:completed`, itemId: call.id, nativeTurnId: turnId(), detail: { phase: 'completed', tool: as, ok: out.ok, ...(out.changed ? { path: out.changed } : {}), ...out.detail, output: out.text.slice(0, 2000) } });
          // a command's output cut to its head and tail keeps the rest for recall_result, which then joins the tools
          this.append(conversation, { role: 'tool', tool_call_id: call.id, content: boundedResult(out.text), ...(out.full ? { full: out.full } : {}) });
          if (out.full) conversation.context = { version: 1, shortened: 0, dropped: 0, ...conversation.context, recall: true };
          // a catalog server's notes given with this result are kept in the record, saved with the turn (2026-11-13)
          const notes = extras.mcpNotesGiven();
          if (notes.join('\n') !== (conversation.context?.mcpNotes ?? []).join('\n')) conversation.context = { version: 1, shortened: 0, dropped: 0, ...conversation.context, mcpNotes: notes.length ? notes : undefined };
          if (stopped) break;
        }
        for (const p of returned) {
          this.append(conversation, { role: 'user', content: toolPicturesWords(p.tool, p.refs.map(r => r.name)), images: p.refs, tool: p.tool });
          sink.event({ kind: 'diagnostic', text: `Seen as ${p.refs.length === 1 ? 'a picture' : `${p.refs.length} pictures`} by ${model}: ${p.refs.map(r => r.name).join(', ')} (returned by ${p.tool}).` });
        }
        if (stopped) break;
        if (controller.signal.aborted) throw coded('Stopped.', 'CANCELLED');
      }
      mark(stopped ? 'interrupted' : 'finished');
      finish(stopped ? { state: 'interrupted', error: stopped } : { state: 'finished' });
    };
    void run().catch(error => {
      const interrupted = controller.signal.aborted && !!stopped;
      // a refusal before input: the MCP servers still starting beside it stop now, so closeAll does not wait on them
      if (!submitted && !controller.signal.aborted) controller.abort();
      if (submitted) mark(interrupted ? 'interrupted' : 'failed');
      // a model server's error answer carries its status and its own words (local-client.ts), for a limit to be recognised from
      const signal = interrupted ? undefined : signalOf(error);
      finish(interrupted ? { state: 'interrupted', error: stopped } : { state: 'failed', error: (error as Error).message, ...(signal ? { signal } : {}) });
    });

    return {
      generation, done,
      interrupt: async () => {
        if (!submitted) { stopped = 'Stopped before it was sent.'; controller.abort(); return `${local()} was stopped before the message was sent.`; }
        stopped = 'Stopped by you.'; controller.abort();
        return `${local()}'s request was stopped.`;
      },
      close: async () => { if (!stopped) stopped = 'Closed.'; controller.abort(); },
      // no process: the turn's end is its exit (an earlier exit would release the turn before its result is recorded)
      exited: done.then(() => undefined),
      cleanupCause: () => 'cooperative',
    };
  }
}
