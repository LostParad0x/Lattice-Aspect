import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { coded } from '../../lib/http.js';
import { resolveBinary, type ResolvedBinary } from '../../providers/common.js';
import { beforeRuntime, RuntimeNotStarted, type RuntimeAdapter, type RuntimeHandle, type RuntimeSink, type RuntimeSpec } from './contract.js';
import { ACP_PROTOCOL, acpScope, AcpClient, AcpUpdates, acpAnswer, acpHandedMcpServers, acpMcpListChars, acpMcpTransports, acpPrompt, acpRequestParts, acpSecretValues, acpTakesImages, bridgeToolOf, hiddenSignal, HERMES_MCP_MAX, HERMES_MCP_MAX_CHARS, pickOption, REVIEW_KINDS, withoutSecrets, WRITE_KINDS, type AcpPermissionOption, type AcpStop, type AcpToolCall } from './acp-turn.js';
import { pinRuntimeBinary } from './binary-identity.js';
import { JsonRpcProcess } from './json-rpc.js';
import { TOOL_BRIDGE_NAME } from './turn-tools.js';
import { programOf, reportRuntimeVersion } from './runtime-versions.js';
import { runtimeJobs } from './runtime-job.js';
import { runtimeEnvironment } from './runtime-environment.js';
import { defaultHermesBinary } from './hermes-binary.js';
import { editingTools, effectiveApprovals, type AccessAvailability } from '../../../shared/access.js';
import { HERMES_DEFAULT_MODEL, HERMES_MCP_RESUME, HERMES_MCP_UNCONFIRMED, HERMES_MODEL_PREFIX, HERMES_OWN_MCP, hermesConfigProblem, privateModelUrl } from '../../../shared/local-runtimes.js';
import type { EffectivePolicy, RuntimeModel } from '../../../shared/unified.js';
import { signalOf } from './limit-signals.js';

/**
 * Local · Hermes (WP11b, 2026-11-04, docs/LOCAL-MODELS.md): the full Hermes Agent (Nous Research) through `hermes acp`,
 * the Agent Client Protocol over stdio, spoken with the client Grok uses (acp-turn.ts). One owned `hermes acp` process per
 * turn: initialize, session/new (or session/load to resume), session/set_model when another model was chosen, then
 * session/prompt; replies stream as session/update; session/cancel interrupts. `hermes acp` is a viewer of the owner’s Hermes
 * gateway (acp_adapter/entry.py, gateway_server.py in its install): the turn runs in the gateway, and its transcript is
 * Hermes' own (state.db). Hermes runs as the owner and Agentic OS cannot confine it, so it is Standard Local only, and the
 * permission requests it sends (edits in its Default mode; commands only when his approvals setting asks) go to the
 * Requests panel. Agentic OS never passes --yolo, never selects Accept Edits or Don't Ask, never answers "always".
 * Proven on a stand-in (server/__tests__/fixtures/fake-hermes.cjs); the first real turn waits for the owner’s OK.
 */
export const HERMES_CAPABILITY_VERSION = 'hermes-acp/1';
/** Whether this agent's role has Agentic OS refuse every request but reading and searching: a role that does not write,
 * below Trusted. A Trusted reviewer is answered as its Edit role is (the owner, 2026-11-12: every tool in every role). */
export const hermesRoleRefuses = (config: RuntimeSpec['config']): boolean => !editingTools('local', config);
const MAX_TEXT = 400_000;
const SETUP_TIMEOUT_MS = 120_000;
const CANCEL_GRACE_MS = 15_000;
const SESSION_RE = /^[A-Za-z0-9_.:-]{6,160}$/;
/** The tool bridge handed with none of Agentic OS's tools this turn, as the effective policy says it. */
const BRIDGE_EMPTY = 'with none of Lattice Aspect\'s tools this turn, handed so the list is never empty: Hermes keeps the servers of a conversation it resumes when it is sent none';
/** Hermes' edit modes (acp_adapter/modes.py): only Default asks before edits. */
const SAFE_MODE = 'default';

export { defaultHermesBinary };

export interface HermesOptions {
  /** The configured binary (providers.hermesBinary), or a resolved one (tests). */
  bin?: string | ResolvedBinary;
  dataDir: string;
  /** The model server Hermes is pointed at, for disclosure only (local.hermesModelUrl): loopback or the owner’s own LAN. */
  modelUrl?: string;
  env?: NodeJS.ProcessEnv;
}

/** What Hermes last reported: its model picker (session/new or session/load) and its last turn's usage. Agentic OS's own
 * record (data/local-hermes/), never Hermes' files. */
export interface HermesCatalog { observedAt: string; current?: string; models: Array<{ id: string; name: string }> }
export interface HermesUsageRecord { observedAt: string; model?: string; usage: Record<string, number> }

const label = 'Hermes';
const json = <T>(file: string): T | undefined => { try { return JSON.parse(fs.readFileSync(file, 'utf8')) as T; } catch { return undefined; } };
const write = (file: string, value: unknown) => { fs.mkdirSync(path.dirname(file), { recursive: true }); const tmp = `${file}.${process.pid}.tmp`; fs.writeFileSync(tmp, JSON.stringify(value)); fs.renameSync(tmp, file); };
export const hermesCatalogFile = (dataDir: string) => path.join(dataDir, 'local-hermes', 'catalog.json');
export const hermesUsageFile = (dataDir: string) => path.join(dataDir, 'local-hermes', 'usage.json');
export const readHermesUsage = (dataDir: string) => json<HermesUsageRecord>(hermesUsageFile(dataDir));
/** The MCP transports beside stdio Hermes declared in its last initialize answer (2026-11-11), for Connections to say whether
 * an http or sse server named for a Hermes agent reaches it. Agentic OS's own record; a turn reads Hermes's live answer. */
export interface HermesCapabilities { observedAt: string; mcp: { http: boolean; sse: boolean } }
export const hermesCapabilitiesFile = (dataDir: string) => path.join(dataDir, 'local-hermes', 'capabilities.json');
export const readHermesCapabilities = (dataDir: string): HermesCapabilities | undefined => {
  const c = json<HermesCapabilities>(hermesCapabilitiesFile(dataDir));
  return c && typeof c.observedAt === 'string' && typeof c.mcp?.http === 'boolean' && typeof c.mcp?.sse === 'boolean' ? { observedAt: c.observedAt, mcp: { http: c.mcp.http, sse: c.mcp.sse } } : undefined;
};
/** Whether a server list is within Hermes's own limits for one conversation (acp-turn.ts HERMES_MCP_MAX, HERMES_MCP_MAX_CHARS);
 * the reason in words when not (the caller says what was not done). named: how many of the owner's servers this agent
 * names; every: whether "every server" named them. */
export function hermesMcpLimitProblem(servers: ReadonlyArray<{ name: string }>, named: number, every: boolean): string | undefined {
  const chars = acpMcpListChars(servers);
  if (servers.length <= HERMES_MCP_MAX && chars <= HERMES_MCP_MAX_CHARS) return undefined;
  const bridge = servers.some((s) => s.name === TOOL_BRIDGE_NAME);
  return `${label} takes at most ${HERMES_MCP_MAX} MCP servers in a conversation, their definitions at most 64 KB (${HERMES_MCP_MAX_CHARS.toLocaleString('en-US')} characters as it writes them): its own limits. This agent names ${named} of your servers${every ? ' through "every server"' : ''}, so this turn would hand ${label} ${servers.length}${bridge ? ' with Lattice Aspect\'s tool bridge' : ''}${chars > HERMES_MCP_MAX_CHARS ? `, whose definitions come to ${chars.toLocaleString('en-US')} characters` : ''}. Name fewer servers in this agent's permissions.`;
}

/** This cache is for the picker only. Each turn must use the live session response for model admission. */
export function recordHermesModels(dataDir: string, picker: Omit<HermesCatalog, 'observedAt'>): void {
  try { write(hermesCatalogFile(dataDir), { observedAt: new Date().toISOString(), ...picker } satisfies HermesCatalog); }
  catch { /* The session can still use the models confirmed by Hermes. */ }
}

/** The model picker from a session response ({availableModels: [{modelId, name}], currentModelId}), or undefined. */
export function parseHermesModels(value: unknown): Omit<HermesCatalog, 'observedAt'> | undefined {
  const v = value as { availableModels?: unknown; currentModelId?: unknown } | undefined;
  if (!v || !Array.isArray(v.availableModels)) return undefined;
  return hermesPicker(v.availableModels, v.currentModelId, 'modelId');
}

// A damaged picker cache must not hide an installed runtime. Apply the same limits to cached and live rows.
function hermesPicker(rows: unknown[], current: unknown, field: 'id' | 'modelId'): Omit<HermesCatalog, 'observedAt'> {
  const seen = new Set<string>(), models: HermesCatalog['models'] = [];
  for (const row of rows) {
    if (!row || typeof row !== 'object') continue;
    const item = row as Record<string, unknown>, id = item[field];
    if (typeof id !== 'string' || !/^[!-~]{1,300}$/.test(id) || seen.has(id)) continue;
    if (field === 'id' && `${HERMES_MODEL_PREFIX}${id}` === HERMES_DEFAULT_MODEL) continue;
    seen.add(id); models.push({ id, name: typeof item.name === 'string' && item.name.trim() ? item.name.trim().slice(0, 160) : id });
    if (models.length >= 200) break;
  }
  return { models, ...(typeof current === 'string' && seen.has(current) ? { current } : {}) };
}

/** A bare internal error has several possible causes. Keep the runtime signal and the unknown turn intact. */
export function hermesPromptError(message: string, signal: ReturnType<typeof signalOf>): string {
  if (signal?.code !== '-32603' || !/^internal error[.]?$/i.test(signal.words ?? '')) return message;
  return message + ' Check the Hermes gateway log and the model server\'s context window. Confirm the turn has stopped before sending again.';
}

/** The usage counters in a prompt response (Hermes reports its session counters: inputTokens, outputTokens, …). */
export function hermesUsage(value: unknown): Record<string, number> | undefined {
  if (!value || typeof value !== 'object') return undefined;
  const out: Record<string, number> = {};
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) if (typeof v === 'number' && Number.isFinite(v) && v >= 0 && /^[A-Za-z_]{1,40}$/.test(k)) out[k] = v;
  return Object.keys(out).length ? out : undefined;
}

/** The environment for `hermes acp`: the platform allow-list (no --yolo or safe-mode switches can enter), plus HERMES_HOME
 * when the owner set one (a folder name, not a credential). */
export function hermesEnvironment(source: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const env = runtimeEnvironment(source);
  if (source.HERMES_HOME) env.HERMES_HOME = source.HERMES_HOME;
  // Managed turns use the installed tool. A borrowed HERMES_HOME can otherwise run a full
  // dependency sync before ACP answers, consuming its startup budget and altering that home.
  env.HERMES_DISABLE_LAZY_INSTALLS = '1';
  return env;
}

export class HermesManagedAdapter implements RuntimeAdapter {
  readonly id = 'local';
  private readonly env: NodeJS.ProcessEnv;
  /** opts.env is used as given (tests); otherwise the app's own environment through the allow-list. */
  constructor(private readonly opts: HermesOptions) { this.env = opts.env ?? hermesEnvironment(process.env); }

  /** The binary, or why there is none (never a guess at another program). */
  binary(): ResolvedBinary | undefined {
    const b = this.opts.bin ?? defaultHermesBinary(process.env);
    if (typeof b !== 'string') return b;
    return path.isAbsolute(b) && !fs.existsSync(b) ? undefined : resolveBinary(b);
  }
  unavailable(): string | undefined { return this.binary() ? undefined : `Hermes (hermes acp) was not found on this PC${typeof this.opts.bin === 'string' ? ` at ${this.opts.bin}` : ''}. Set "providers.hermesBinary" in data/config.json if it is installed elsewhere.`; }
  modelUrl(): string | undefined { return privateModelUrl(this.opts.modelUrl); }

  async access(): Promise<AccessAvailability[]> {
    const missing = this.unavailable();
    return [{ provider: 'local', mode: 'standard', available: !missing, ...(missing ? { reason: missing } : {}) }];
  }

  /** "Hermes · your default model", then the models Hermes itself listed the last time a session opened (no session is
   * opened to list them: that would create one in the owner’s Hermes). */
  async models(): Promise<RuntimeModel[]> {
    const missing = this.unavailable(); if (missing) throw coded(missing, 'UNAVAILABLE');
    const saved = json<HermesCatalog>(hermesCatalogFile(this.opts.dataDir));
    const c = Array.isArray(saved?.models) ? hermesPicker(saved.models, saved.current, 'id') : undefined;
    const current = c?.models.find(m => m.id === c.current);
    return [
      { id: HERMES_DEFAULT_MODEL, label: `Hermes · your Hermes default${current ? ` (${current.name}, as it last reported)` : ' model'}`, efforts: [], images: false },
      ...(c?.models ?? []).map(m => ({ id: `${HERMES_MODEL_PREFIX}${m.id}`, label: `Hermes · ${m.name}`, efforts: [], images: false })),
    ];
  }

  async observe(): Promise<{ acknowledged: boolean; execution: 'unknown'; detail: string }> {
    return { acknowledged: false, execution: 'unknown', detail: 'The turn ran in your Hermes gateway, which keeps its outcome; Lattice Aspect does not open a Hermes session just to read it. Open the session in Hermes to check.' };
  }

  start(spec: RuntimeSpec, sink: RuntimeSink): RuntimeHandle {
    const generation = spec.generation ?? randomUUID();
    const bin = beforeRuntime(() => {
      const problem = hermesConfigProblem(spec.config); if (problem) throw coded(`${problem} Nothing was sent.`, 'UNSUPPORTED');
      if (spec.images?.length) throw coded(`${label} does not take images here. Nothing was sent.`, 'UNSUPPORTED');
      if (spec.text.length + (spec.context?.text?.length ?? 0) > MAX_TEXT) throw coded(`The message is too long for ${label}. Nothing was sent.`, 'TOO_LARGE');
      if (spec.nativeId && !SESSION_RE.test(spec.nativeId)) throw coded(`${label}'s saved session id is not valid. Nothing was sent.`, 'CONFLICT');
      const b = this.binary(); if (!b) throw coded(`${this.unavailable()} Nothing was sent.`, 'UNAVAILABLE');
      return b;
    });
    // review: below Trusted, a role that does not write; a Trusted reviewer's requests are answered as its Edit role's are
    // (2026-11-12, shared/access.ts editingTools)
    const review = hermesRoleRefuses(spec.config), wanted = spec.config.model.slice(HERMES_MODEL_PREFIX.length), approvals = effectiveApprovals('local', spec.config);
    // the secret values of the servers this turn hands (2026-11-11; the tool bridge's own secret too since 2026-11-23): kept
    // out of every error this turn ends with, and out of a refusal's words before they are cut (AcpClient)
    const secrets = acpSecretValues(spec), hide = (text: string) => withoutSecrets(text, secrets);

    let finish!: (r: Awaited<RuntimeHandle['done']>) => void, settled = false;
    const done = new Promise<Awaited<RuntimeHandle['done']>>(resolve => { finish = r => { if (!settled) { settled = true; resolve(r); } }; });
    let markExited!: () => void;
    const exited = new Promise<void>(resolve => { markExited = resolve; });
    let rpc: JsonRpcProcess | undefined, acp: AcpClient | undefined, session: string | undefined, model: string | undefined;
    let submitted = false, acknowledged = false, cancelled = false;
    const stopped = { reason: '' };
    const turnId = () => `${session}:${spec.actionId}`;
    const updates = new AcpUpdates(sink, turnId, label);
    const waiting = new Map<string, { answer: (optionId: string | undefined) => void; abort: AbortController }>();
    const settleWaiting = () => { for (const [id, w] of waiting) { w.abort.abort(); w.answer(undefined); sink.resolved(id, 'The turn ended before an answer.'); } waiting.clear(); };
    const ack = () => { if (!acknowledged && session) { acknowledged = true; sink.acknowledged(turnId()); sink.stage?.('acknowledged'); } };
    // Hermes reports a change of its edit mode during the turn (ACP current_mode_update). Any mode but Default (ask before
    // edits) stops the turn the way Stop does: cancelled, every open request answered as cancelled, and its viewer ended if
    // it has not stopped within the grace period (2026-11-11: what it reports is read every turn, wherever it reports it)
    let modeStop: string | undefined, reportedModes: string[] = [];
    const modeChanged = (next: string | undefined) => {
      if (!next || next === SAFE_MODE || modeStop) return;
      modeStop = next;
      const reason = `${label} switched to mode "${next.slice(0, 40)}" during the turn; only its Default mode (ask before edits) is used here, so the turn was stopped.`;
      sink.event({ kind: 'diagnostic', text: reason });
      cancelled = true; stopped.reason = reason; settleWaiting();
      void (async () => {
        await acp?.notify('session/cancel', { sessionId: session }).catch(() => undefined);
        const ended = await Promise.race([done.then(() => true), new Promise<boolean>(r => setTimeout(() => r(false), CANCEL_GRACE_MS))]);
        if (!ended) await rpc?.endOwned().catch(() => undefined);
      })();
    };

    const onPermission = (rid: unknown, params: { sessionId?: unknown; toolCall?: AcpToolCall; options?: AcpPermissionOption[] }) => {
      const options = Array.isArray(params?.options) ? params.options : [];
      const answer = (optionId: string | undefined) => void acp!.respond(rid, { outcome: optionId ? { outcome: 'selected', optionId } : { outcome: 'cancelled' } }).catch(() => undefined);
      const tool = params?.toolCall ?? {}, kind = typeof tool.kind === 'string' ? tool.kind : 'other', title = typeof tool.title === 'string' ? tool.title.slice(0, 160) : 'A tool call';
      // before the prompt (a model switch's confirmation, a replayed card on load): nothing is answered for the person
      if (!submitted || cancelled || params?.sessionId !== session) { answer(undefined); return; }
      // a refusal is remembered for the call, so a later report that it completed is never shown as applied (review of 3.3)
      const refuse = (why: string) => { updates.refused(tool.toolCallId); sink.event({ kind: 'diagnostic', text: `Refused without asking: ${title}. ${why}` }); answer(pickOption(options, 'reject')); };
      // a call to one of Agentic OS's own tools of this turn, when the request names it (bridgeToolOf; review of package 3.3):
      // the bridge decides every call for this agent and against its scope, so it is answered here in any role, as Claude's
      // and Codex's own channels are; a request that does not name one is decided below like any other
      const own = bridgeToolOf(tool, spec);
      if (own) {
        const once = pickOption(options, 'allow');
        if (!once) return refuse(`${label} offered no one-time approval for it.`);
        sink.event({ kind: 'diagnostic', text: `Approved by Lattice Aspect without asking: ${title}. It calls ${own}, one of Lattice Aspect's own tools for this turn (${spec.toolBridge!.name}), which Lattice Aspect decides for this agent itself.` });
        answer(once); return;
      }
      if (review && !REVIEW_KINDS.has(kind)) return refuse('This agent reviews only (Review role): it may read and search, nothing else.');
      // the vault and the protected folders are refused whatever its approvals (review of 2026-11-10), except a note of
      // the vault while it may read it, and change it while it may change notes directly (the owner, 2026-11-10)
      // a switch to any mode but Default is refused with the reason (the turn would be stopped for it); one that does not
      // name its mode is asked, saying so (review of 2026-11-11)
      const decided = acpAnswer({ approvals, kind, locations: tool.locations, rawInput: tool.rawInput, ...acpScope(spec, editingTools('local', spec.config)), protectedRoots: spec.protectedRoots, searchProtected: spec.searchProtected, vaultRead: spec.vaultRead, vaultWrite: spec.vaultWrite, writes: !review, modes: { allowed: [SAFE_MODE], known: reportedModes }, options });
      if (decided.answer === 'refuse') return refuse(decided.why);
      const once = pickOption(options, 'allow');
      if (!once) return refuse(`${label} offered no one-time approval for it.`);
      // Within scope and Trusted (2026-11-10): answered here with a one-time yes, Hermes staying in its Default mode
      if (decided.answer === 'allow') {
        sink.event({ kind: 'diagnostic', text: `Approved by Lattice Aspect without asking: ${title}. ${decided.why}` });
        answer(once); return;
      }
      const id = randomUUID(), abort = new AbortController();
      waiting.set(id, { answer, abort });
      const call = typeof tool.toolCallId === 'string' ? tool.toolCallId.slice(0, 120) : id;
      const input = tool.rawInput && typeof tool.rawInput === 'object' ? tool.rawInput : {};
      const note = `${kind === 'execute' ? 'Run a command' : WRITE_KINDS.has(kind) ? 'Change files' : 'Use a tool'} in ${spec.cwd}. ${label} runs as you: an approved command or edit is not confined.${decided.answer === 'ask' && decided.note ? ` ${decided.note}` : ''}`;
      // the command or the change, as Claude's cards show theirs (acp-turn.ts acpRequestParts, 2026-12-01)
      const parts = acpRequestParts(tool, kind, note);
      sink.request({ id, nativeTurnId: turnId(), itemId: call, kind: 'approval', title: `${label}: ${title}`, args: input,
        detail: note, ...(parts ? { parts } : {}),
        scope: spec.cwd, questions: [], decisions: ['allow-once', 'deny', 'cancel'], signal: abort.signal,
        respond: async (a) => {
          const w = waiting.get(id); if (!w || cancelled || settled) throw coded('The runtime request is no longer waiting.', 'STALE');
          waiting.delete(id);
          if (a.decision !== 'allow-once') updates.refused(tool.toolCallId);
          w.answer(a.decision === 'allow-once' ? pickOption(options, 'allow') : a.decision === 'deny' ? pickOption(options, 'reject') : undefined);
          return 'sent';
        },
      });
    };

    const run = async () => {
      sink.stage?.('preflight');
      const pin = await pinRuntimeBinary(bin);
      if (cancelled) throw new RuntimeNotStarted(`Cancelled before ${label} was started.`, 'CANCELLED');
      pin();
      if (!spec.nativeId) sink.identityPending?.();
      rpc = new JsonRpcProcess(bin, spec.cwd, ['acp'], this.env, generation, spec.actionId, { jobs: runtimeJobs, runtime: 'hermes' });
      void rpc.exited.then(markExited, markExited);
      rpc.onClose = (error) => {
        settleWaiting();
        if (submitted) finish(stopped.reason ? { state: 'interrupted', error: stopped.reason } : { state: 'unknown', error: `${label}'s viewer exited without finishing the turn (${hide(error.message)}); the turn may still be running in your Hermes gateway.` });
        else finish({ state: 'failed', error: `${label} exited before it took the message. Nothing was sent.` });
      };
      acp = new AcpClient(rpc, hide);
      acp.onRequest = (rid, method, params) => {
        if (method === 'session/request_permission') { onPermission(rid, params); return; }
        // no file-system, terminal or elicitation capability was offered: anything else is refused
        void acp!.refuse(rid, -32601, `${method} is not offered by Lattice Aspect.`).catch(() => undefined);
      };
      acp.onNotification = (method, params) => {
        // session/load replays the history before it answers: none of it is shown as this turn's reply
        if (method !== 'session/update' || !submitted || params?.sessionId !== session) return;
        sink.raw?.(params?.update, `hermes/${String(params?.update?.sessionUpdate ?? 'unknown')}`);
        if (params?.update?.sessionUpdate === 'current_mode_update') modeChanged(typeof params.update.currentModeId === 'string' ? params.update.currentModeId : undefined);
        if (updates.update(params?.update ?? {}) !== 'other') ack();
      };
      await rpc.own();
      // custody of its process (its exact identity recorded) beside its initialize (send speed, 2026-11-12); both are
      // done before its session is opened and long before any input
      const identifying = rpc.identify(sink.process); identifying.catch(() => undefined);
      const initializing = acp.request('initialize', { protocolVersion: ACP_PROTOCOL, clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false }, clientInfo: { name: 'agentic-os', version: HERMES_CAPABILITY_VERSION } }, SETUP_TIMEOUT_MS); initializing.catch(() => undefined);
      await identifying;
      const init = await initializing;
      sink.stamp?.('initialized');
      if (init?.protocolVersion !== ACP_PROTOCOL) throw coded(`${label} answered with ACP protocol ${String(init?.protocolVersion)}; ${ACP_PROTOCOL} is the one checked. Nothing was sent.`, 'UNSUPPORTED');
      if (init?.agentInfo?.name !== 'hermes-agent') throw coded(`The program at ${bin.path} did not identify itself as hermes-agent (it said "${String(init?.agentInfo?.name ?? 'nothing').slice(0, 40)}"). Nothing was sent.`, 'UNSUPPORTED');
      const version = typeof init.agentInfo.version === 'string' ? init.agentInfo.version.slice(0, 40) : 'unknown';
      if (cancelled) throw coded('Cancelled before transmission.', 'CANCELLED');
      // mcpServers: the tool bridge (turn-tools.ts), when this turn has one (owner, 2026-11-10: hand Hermes the bridge too;
      // and, with none of the app's tools, each turn of a conversation that was ever handed one of the owner's servers, so its
      // list is never empty: review of 2026-11-11), then the owner's servers its permissions name (the owner, 2026-11-11; spec.mcpServers): a stdio server always, as every ACP agent takes it, an http or sse one only in a
      // transport Hermes declared in its answer above; one it did not declare is left out and said. Hermes's own servers are
      // its own and untouched. Never a mode that skips the edit approvals.
      const handed = acpHandedMcpServers(spec, init), mcpServers = handed.servers, declared = acpMcpTransports(init);
      try { write(hermesCapabilitiesFile(this.opts.dataDir), { observedAt: new Date().toISOString(), mcp: declared } satisfies HermesCapabilities); } catch { /* Connections then says what it last knew */ }
      if (handed.leftOut.length) sink.event({ kind: 'diagnostic', text: `Not handed to ${label}: ${handed.leftOut.map((s) => `${s.name} (${s.transport})`).join(', ')}. ${label} did not declare ${[...new Set(handed.leftOut.map((s) => s.transport))].join(' or ')} servers in its ACP answer, so only a stdio server reaches it${handed.owner.length ? ` (handed: ${handed.owner.join(', ')})` : ''}.` });
      // Hermes's own limits for one conversation (16 servers, 64 KB), checked on the exact list before it is sent, rather than
      // left to Hermes to refuse in its own words (review of 2026-11-11)
      const tooMany = hermesMcpLimitProblem(mcpServers, Object.keys(spec.mcpServers ?? {}).length, (spec.config.mcp ?? []).includes('*'));
      if (tooMany) throw coded(`${tooMany} Nothing was sent.`, 'UNSUPPORTED');
      const opened = spec.nativeId
        ? await acp.request('session/load', { sessionId: spec.nativeId, cwd: spec.cwd, mcpServers }, SETUP_TIMEOUT_MS)
        : await acp.request('session/new', { cwd: spec.cwd, mcpServers }, SETUP_TIMEOUT_MS);
      if (spec.nativeId && opened === null) throw coded(`${label} no longer has the session ${spec.nativeId}. Nothing was sent.`, 'CONFLICT');
      const id = spec.nativeId ?? opened?.sessionId;
      if (typeof id !== 'string' || !SESSION_RE.test(id)) throw coded(`${label} did not report a session identity. Nothing was sent.`, 'UNAVAILABLE');
      session = id;
      if (!spec.nativeId) sink.identified?.(id);
      const mode = typeof opened?.modes?.currentModeId === 'string' ? opened.modes.currentModeId : undefined;
      reportedModes = Array.isArray(opened?.modes?.availableModes) ? opened.modes.availableModes.map((m: { id?: unknown }) => m?.id).filter((m: unknown): m is string => typeof m === 'string').slice(0, 20).map((m: string) => m.slice(0, 40)) : [];
      if (mode !== SAFE_MODE) throw coded(`${label} reported mode "${String(mode ?? 'none').slice(0, 40)}"; only its Default mode (ask before edits) is used here. Nothing was sent.`, 'FORBIDDEN');
      const picker = parseHermesModels(opened?.models);
      if (picker) recordHermesModels(this.opts.dataDir, picker);
      model = picker?.current;
      if (spec.config.model !== HERMES_DEFAULT_MODEL && wanted !== model) {
        if (picker && !picker.models.some(m => m.id === wanted)) throw coded(`${label} does not list the model ${wanted} now (it lists ${picker.models.map(m => m.id).join(', ').slice(0, 200) || 'none'}). Nothing was sent.`, 'UNAVAILABLE');
        await acp.request('session/set_model', { sessionId: id, modelId: wanted }, SETUP_TIMEOUT_MS);
        model = wanted;
      }
      if (cancelled) throw coded('Cancelled before transmission.', 'CANCELLED');
      const endpoint = this.modelUrl();
      // the bridge handed with none of the app's tools (a conversation once handed a server is never sent an empty list), and
      // the remote servers handed, each in a transport Hermes declared
      const bridgeEmpty = !!spec.toolBridge && !spec.hostTools?.specs.length, stdioHanded = handed.owner.filter((n) => spec.mcpServers?.[n]?.type === 'stdio'), remoteHanded = handed.owner.filter((n) => spec.mcpServers?.[n]?.type !== 'stdio').map((n) => `${n} (${spec.mcpServers![n]!.type})`);
      const effective: EffectivePolicy = {
        requested: spec.config.policy, version: `${HERMES_CAPABILITY_VERSION} (hermes-agent ${version})`,
        runtime: { access: 'standard', localRuntime: 'hermes', reportedMode: mode, network: 'on (not confined)', approvals, editsRefused: review, mcpServers: mcpServers.map(s => s.name), ...(handed.leftOut.length ? { mcpLeftOut: handed.leftOut.map((s) => `${s.name} (${s.transport}: not declared)`) } : {}), imageInput: acpTakesImages(init) ? 'declared in its ACP answer' : 'not declared', ...(model ? { model } : {}), ...(endpoint ? { modelServer: endpoint } : {}) },
        enforcement: [approvals === 'trusted' ? 'Hermes\' Default mode, each request it sends answered with a one-time yes by Lattice Aspect (Trusted), except a file request whose paths it does not name in full, which waits for you; never "always"' : approvals === 'scoped' ? 'Hermes\' Default mode: a read, edit, deletion or move whose every named path is inside its folder (a move naming where it goes) is answered with a one-time yes by Lattice Aspect (Within scope); any other request waits for you; one-time answers only, never "always"' : 'Hermes\' Default mode: every edit it asks about waits for you (ACP permission requests); one-time answers only, never "always"', `Any request naming a path in your notes vault or Lattice Aspect's protected folders is refused by Lattice Aspect whatever its approvals (by the path as written and its real path)${spec.vaultWrite ? `, except reading and changing a note of your vault (${spec.vaultWrite.path}): Trusted, and you let your agents change your notes; never .obsidian, .git, .trash, a dot-folder, a folder of the vault, a file that is not a note or a credential-like file. What it changes in your notes is listed in Memory review after the turn, with an undo` : spec.vaultRead ? ', except reading a note while you let agents read the whole vault' : ''}`, review ? 'Review: anything but reading and searching is refused without asking' : spec.config.policy !== 'workspace' ? 'Review, set to Trusted: its requests are answered as its Edit role\'s are, edits included; requests Lattice Aspect does not answer still ask' : approvals === 'ask' ? 'Edit: each edit it asks about still asks' : 'Edit: requests Lattice Aspect does not answer still ask',`No --yolo, Accept Edits or Don't Ask; ${handed.owner.length ? `the MCP servers passed are ${spec.toolBridge ? `Lattice Aspect's own tool bridge (${spec.toolBridge.name}), ${bridgeEmpty ? BRIDGE_EMPTY : 'each call decided by Lattice Aspect for this agent (a permission request that names one of them is answered with a one-time yes in any role)'}, and ` : ''}the ones its permissions name, read and act: ${[stdioHanded.length ? `${stdioHanded.join(', ')} over stdio, which every ACP agent takes` : '', remoteHanded.length ? `${remoteHanded.join(', ')} in a transport ${label}'s ACP answer declared` : ''].filter(Boolean).join('; ')}` : spec.toolBridge ? `the only MCP server passed is Lattice Aspect's own tool bridge (${spec.toolBridge.name}), ${bridgeEmpty ? BRIDGE_EMPTY : 'each call decided by Lattice Aspect for this agent; a permission request that names one of them is answered with a one-time yes in any role'}` : 'no MCP servers passed'}; no file-system or terminal capability offered by Lattice Aspect`],
        limitations: [`${label} runs as you: its terminal and file tools are not confined to the folder, and its network is not confined.`, 'Its commands ask only when your Hermes approvals setting asks (off on this PC); only the requests Hermes sends are checked, so a command it runs without asking is not kept out of the vault or a protected folder.', ...(approvals === 'scoped' ? [`Within scope decides from the paths ${label} names with each request; the shapes of its real requests are not yet measured, and a request that names none, or a move that does not name where it goes, waits for you.`] : []),`The turn runs in your Hermes gateway${endpoint ? `, which calls its model at ${endpoint}` : ''}.`, ...(handed.owner.length ? [`${label} asks before one of their tool calls only if it chooses to: the MCP servers handed to it (${handed.owner.join(', ')}) run their tools as you, and Lattice Aspect sees a call only when ${label} asks. ${HERMES_MCP_UNCONFIRMED}`] : []), ...(handed.owner.length || bridgeEmpty ? [HERMES_MCP_RESUME] : []), HERMES_OWN_MCP],
        observedAt: new Date().toISOString(), verified: 'fixture-tested',
      };
      sink.binding(id, effective);
      sink.stage?.('ready');
      await sink.beforeSubmit?.();
      if (cancelled || settled) throw coded('Cancelled before transmission.', 'CANCELLED');
      // the message's length again (package C: a runtime started ahead of its send is given its text at the send)
      if (spec.text.length + (spec.context?.text?.length ?? 0) > MAX_TEXT) throw coded(`The message is too long for ${label}. Nothing was sent.`, 'TOO_LARGE');
      pin();
      const text = [spec.context?.text, spec.text].filter(Boolean).join('\n\n');
      // attached images as ACP image content when Hermes declared image input (upgrade plan 3.3); paths otherwise
      const shaped = acpPrompt(text, spec.attachmentImages, init, label);
      const prompt = acp.request('session/prompt', { sessionId: id, prompt: shaped.prompt }, undefined, () => { sink.stage?.('submission-begun'); submitted = true; });
      if (submitted && shaped.note) sink.event({ kind: 'diagnostic', text: shaped.note });
      // the release it reported in its ACP answer, once the input has gone (the shared record and the first-turn notice);
      // its checks are those answers: the protocol, its name and its Default mode, all confirmed above
      if (submitted && version !== 'unknown') reportRuntimeVersion(sink, { runtime: 'local-hermes', binary: programOf(bin), version });
      if (spec.hostTools?.specs.length && !spec.toolBridge) sink.event({ kind: 'diagnostic', text: `Lattice Aspect tools are not available to ${label} in this turn.` });
      const result = await prompt;
      updates.closeText();
      const stop = String(result?.stopReason ?? '') as AcpStop;
      const usage = hermesUsage(result?.usage);
      if (usage) {
        sink.event({ kind: 'usage', text: 'Hermes usage report', detail: usage });
        try { write(hermesUsageFile(this.opts.dataDir), { observedAt: new Date().toISOString(), ...(model ? { model } : {}), usage } satisfies HermesUsageRecord); } catch { /* the row then shows the earlier report */ }
      }
      if (stop === 'end_turn' || stop === 'max_tokens' || stop === 'max_turn_requests' || stop === 'refusal') ack();
      if (stop === 'max_tokens' || stop === 'max_turn_requests' || stop === 'refusal') sink.event({ kind: 'diagnostic', text: `${label} ended the turn: ${stop}.` });
      settleWaiting();
      finish(stop === 'cancelled' || stopped.reason ? { state: 'interrupted', ...(stopped.reason ? { error: stopped.reason } : {}) } : stop ? { state: 'finished' } : { state: 'unknown', error: `${label} ended the turn without a stop reason.` });
      void rpc.close().catch(() => undefined);
    };
    void run().catch(error => {
      settleWaiting();
      // a refusal of the prompt carries the runtime's own code and words (acp-turn.ts), for a limit to be recognised from;
      // its words are hidden as the error is (review of 2026-11-11: they became a limit's words, stored, shown in Carry On
      // and quoted into a handoff), and a code that holds one of the values is left out
      const signal = stopped.reason ? undefined : hiddenSignal(signalOf(error), hide);
      const message = hide((error as Error).message);
      finish({ state: submitted ? (stopped.reason ? 'interrupted' : 'unknown') : 'failed', error: stopped.reason || (submitted ? hermesPromptError(message, signal) : message), ...(signal ? { signal } : {}) });
      if (!submitted && session && !spec.nativeId) sink.identityAbandoned?.(session);
      if (!rpc) markExited();
      void rpc?.close().catch(() => undefined);
    });

    return {
      generation, done,
      interrupt: async (opts) => {
        cancelled = true;
        if (!submitted) { await rpc?.close().catch(() => undefined); return `${label} was stopped before it took the message.`; }
        stopped.reason = 'Stopped by you.';
        settleWaiting();
        await acp?.notify('session/cancel', { sessionId: session }).catch(() => undefined);
        // the pause's cancel level (upgrade plan 1.2): the request only. Its viewer process is never ended for it.
        if (opts?.cooperative) return `${label} was asked to stop the turn.`;
        const ended = await Promise.race([done.then(() => true), new Promise<boolean>(r => setTimeout(() => r(false), CANCEL_GRACE_MS))]);
        if (!ended) { await rpc?.endOwned().catch(() => undefined); return `${label} did not confirm the stop in time, so its viewer process was ended; the turn may still be running in your Hermes gateway.`; }
        return `${label} stopped the turn.`;
      },
      close: async () => { cancelled = true; settleWaiting(); await rpc?.close(); },
      exited,
      cleanupCause: () => rpc?.cleanupCause() ?? 'cooperative',
      endOwned: async () => { cancelled = true; settleWaiting(); await rpc?.endOwned(); },
      tree: () => rpc?.tree(),
      endMember: async (member, helperOnly) => rpc ? rpc.endMember(member, helperOnly) : 'detached',
    };
  }
}
