import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { coded } from '../../../lib/http.js';
import { resolveBinary, type ResolvedBinary } from '../../../providers/common.js';
import { codexModelPages, codexModelRow } from '../../../agents/managed/codex.js';
import { JsonRpcProcess, refusalExcerpt, type RpcOwnership } from '../../../agents/managed/json-rpc.js';
import { runtimeJobs } from '../../../agents/managed/runtime-job.js';
import { runtimeEnvironment } from '../../../agents/managed/runtime-environment.js';
import { companionFiles } from '../../../agents/managed/codex-profile.js';
import { TRIAL_INERT_FEATURES } from '../../../agents/managed/codex-trial.js';
import { discoverMcp, mcpSources } from '../../../agents/managed/mcp-servers.js';
import type { OwnedProcessIdentity, RuntimeModel } from '../../../../shared/unified.js';
import type { BrainAnswer, BrainAskHandlers, BrainReported, BrainRuntime, BrainStartOptions, VoiceBrain } from '../types.js';

/**
 * The Codex brain (2026-11-17; qa/voice-proof/BUILD-PLAN.md, package F1): ONE `codex app-server` (the native codex.exe)
 * kept open for a call, one ephemeral thread, a turn per request, the reply's text streamed as it arrives. Built from the
 * proof (C:\Temp\aos-voice-proof\bench\brain\codex-brain.mjs), whose launch it keeps: notify=[], the owner's MCP servers
 * switched off by name, the features below switched off with code_mode_host left on (with it off every tool call fails),
 * a read-only sandbox, approvals never, and the call's tools as client-defined dynamic tools.
 *
 * Isolation and ownership, enforced here:
 * - The process is started through JsonRpcProcess under the runtime jobs (its own Windows job, the starter creating it in
 *   that job when the broker runs), its identity read and kept before any input, and stopped by that job and handle on
 *   stop(), never by a bare PID or an image name (AGENTS.md rule 5). An exit nobody asked for is reported through onExit.
 * - Its environment is an allow-list (runtimeEnvironment, plus CODEX_HOME when set): no key, proxy or provider route.
 * - It runs in a new, empty folder of its own, removed on stop().
 * - It can do nothing but answer and call the given tools: every other server request (approvals, questions, other tools,
 *   sign-in refreshes, elicitations) is declined, and a tool call is answered only for a tool it was given, on its thread.
 * - Before start() returns, Codex itself is asked what the thread runs with: every MCP server of the owner's off and with no
 *   tools, notify empty, each switched-off feature reported off, code_mode_host not reported off, the sandbox read-only and
 *   approvals never. Anything that cannot be confirmed so ends the process and start() refuses, saying why.
 * - Not closed (FIX1): Codex loads the owner's global AGENTS.md into the thread and has no setting to leave it out; start()
 *   reads that from what Codex reports and says it in the call's activity (`notices`), without opening the file.
 * - Every event and tool call is matched to its turn by Codex's turn id: an old turn's late events (after a time limit or a
 *   cancel) never reach the next one, and a new turn's are held until its id is known.
 */

/** Switched off at launch with --disable, exactly the proof's list (measured against the real Codex, 2026-11-16). */
export const CODEX_BRAIN_DISABLED: readonly string[] = ['hooks', 'apps', 'plugins', 'remote_plugin', 'shell_tool', 'unified_exec', 'image_generation', 'browser_use', 'browser_use_external', 'computer_use', 'in_app_browser', 'multi_agent', 'goals', 'sleep_tool', 'shell_snapshot'];
/** Also switched off, as `-c features.<name>=false`: what acts outside the turn, each one the confined managed launch
 * already turns off the same way (codex-trial.ts, codex-features.ts CODEX_REQUIRED_OFF). */
export const CODEX_BRAIN_ALSO_OFF: readonly string[] = ['codex_hooks', 'collab', 'js_repl', 'memories', 'view_image', 'daemon_auto_start', 'remote_control', 'skill_mcp_dependency_install', 'codex_apps_mcp_2026_07_28'];
/** Runs the model's tool calls (codex-trial.ts): with it off, every tool call fails. */
export const CODEX_BRAIN_REQUIRED_ON = 'code_mode_host';
/** Whether a session has a command tool at all, and which kind it would be (verifyFeatures): the kind may be reported on
 * only while the tool itself is reported off. Both stay in CODEX_BRAIN_DISABLED. */
export const CODEX_BRAIN_SHELL = 'shell_tool';
export const CODEX_BRAIN_SHELL_KIND = 'unified_exec';

const NAME = /^[A-Za-z0-9_-]{1,64}$/;
const SETTING = /^[A-Za-z0-9._:-]{1,64}$/;
const SETUP_MS = 30_000;
const DECLINED = 'Declined by Lattice Aspect: the voice brain only answers and calls the tools it was given.';

export interface CodexBrainOptions {
  /** Finds the Codex CLI (tests: a stand-in). Defaults to the native codex.exe found as the managed adapter finds it. */
  find?: (env: NodeJS.ProcessEnv) => { binary?: ResolvedBinary; missing: string[] };
  /** The base environment the child's allow-list is taken from; this process's when left out. */
  env?: NodeJS.ProcessEnv;
  /** The MCP server names of the owner's Codex configuration (names only); read from its config.toml when left out. */
  configuredMcp?: () => string[];
  /** Who owns the process: the service's runtime jobs when left out. */
  jobs?: RpcOwnership['jobs'];
  /** The folder new empty working folders are made in; the system's temporary folder when left out. */
  workRoot?: string;
  /** How long one turn may run before it is stopped (default two minutes). */
  turnMs?: number;
  /** How long stop() waits for the process to leave by itself before ending its job (default 3 s). */
  stopGraceMs?: number;
}

/**
 * The native codex.exe: AGENTIC_OS_VOICE_CODEX when set (as the GPT-Live worker allows), otherwise the `codex` on PATH,
 * whose npm launcher resolveBinary unwraps to the exact platform binary. Then the code-mode host beside it, without which
 * no tool call runs. Missing pieces are said in plain words, never guessed.
 */
export function locateCodexBrain(env: NodeJS.ProcessEnv, find: (name: string) => ResolvedBinary | undefined = resolveBinary): { binary?: ResolvedBinary; missing: string[] } {
  const named = env.AGENTIC_OS_VOICE_CODEX?.trim();
  const bin = named ? (path.isAbsolute(named) && fs.existsSync(named) ? find(named) : undefined) : find('codex');
  if (!bin) return { missing: [named ? 'The Codex CLI named in AGENTIC_OS_VOICE_CODEX was not found.' : 'This voice call needs Codex. Install it, then check again.'] };
  if (bin.unavailableReason) return { missing: [bin.unavailableReason] };
  if (bin.needsShell) return { missing: ['Voice calls can’t use the Codex on this PC: its codex.exe wasn’t found. Install Codex again, then check again.'] };
  try { companionFiles(bin.path); } catch (error) { return { missing: [(error as Error).message] }; }
  return { binary: bin, missing: [] };
}

/** The environment the brain is given: the platform allow-list and the Codex home it signs in from, nothing else. */
export function codexBrainEnv(base: NodeJS.ProcessEnv, binary?: ResolvedBinary): NodeJS.ProcessEnv {
  const env = runtimeEnvironment(base);
  if (base.CODEX_HOME?.trim()) env.CODEX_HOME = base.CODEX_HOME.trim();
  // a stand-in run on this very interpreter inside the desktop shell (tests) runs as Node
  if (process.versions.electron && binary && path.resolve(binary.path).toLowerCase() === path.resolve(process.execPath).toLowerCase()) env.ELECTRON_RUN_AS_NODE = '1';
  return env;
}

/** The launch, in the proof's order: the command, then the settings, the MCP servers switched off, then the features. */
export function codexBrainArgs(o: { model?: string; effort?: string; mcpOff: readonly string[] }): string[] {
  const c = (key: string, value: unknown) => ['-c', `${key}=${JSON.stringify(value)}`];
  return ['app-server', '--listen', 'stdio://',
    ...c('notify', []), ...(o.model ? c('model', o.model) : []), ...(o.effort ? c('model_reasoning_effort', o.effort) : []),
    ...c('model_provider', 'openai'), ...c('forced_login_method', 'chatgpt'), ...c('web_search', 'disabled'), ...c('check_for_update_on_startup', false), ...c('allow_login_shell', false),
    ...c('skills.bundled.enabled', false), ...c('skills.include_instructions', false),
    ...o.mcpOff.flatMap((name) => ['-c', `mcp_servers.${name}.enabled=false`]),
    ...CODEX_BRAIN_ALSO_OFF.flatMap((name) => ['-c', `features.${name}=false`]), '-c', `features.${CODEX_BRAIN_REQUIRED_ON}=true`,
    ...CODEX_BRAIN_DISABLED.flatMap((name) => ['--disable', name])];
}

/** The owner's Codex MCP server names, from config.toml's table names only (mcp-servers.ts reads nothing else of it). */
function ownerMcpNames(env: NodeJS.ProcessEnv): string[] {
  return discoverMcp('codex', mcpSources(env)).map((s) => s.name);
}

interface Turn {
  /** Codex's id for it, from turn/start's answer only: every event is matched to a turn by it. */
  id?: string;
  text: string;
  on: BrainAskHandlers;
  aborted: boolean;
  done: boolean;
  /** Items whose text arrived as deltas (their completed text is not added again). */
  streamed: Set<string>;
  /** The next delta starts a new message block: joined with a space. */
  gap: boolean;
  error?: string;
  finish: (r: { ok: true } | { ok: false; error: string }) => void;
  /** Resolves when Codex says the turn ended (or the process did): the next turn waits for it. */
  ended: Promise<void>;
  end: () => void;
}

/** A thread event or tool call that names a turn not known yet, held while the current turn's id is not known. */
type Early = { kind: 'note'; method: string; p: any } | { kind: 'request'; rpc: JsonRpcProcess; m: any };
/** At most this many held events; older ones are dropped (a held tool call is answered as refused). */
const MAX_EARLY = 500;
/** Turn ids kept to recognise an old turn's late events. */
const MAX_KNOWN = 32;
/**
 * The answer to a tool call of a turn that was cut short (the owner spoke over it, its time ran out) or of an older turn:
 * declined, never run. One already handed to the app before the cut is answered with the app's real result. The Claude
 * brain does exactly the same with the same words (FIX2); neither counts it in `declined`.
 */
const ENDED = 'The owner spoke over this request, or its time ran out: that request has ended, so nothing was run.';

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms).unref?.());
const refused = (why: string) => coded(`The Codex voice brain was refused: ${why}. Nothing was sent to it.`, 'FORBIDDEN');

export class CodexBrain implements VoiceBrain {
  onExit?: (reason: string) => void;
  /** Server requests that were declined (method names, at most 50), for the call's record. */
  readonly declined: string[] = [];
  /** What the call's activity shows about this start (the owner's global instructions file riding along). */
  readonly notices: string[] = [];
  /** The model (and effort, when it says one) Codex's thread/start answer named; a model/rerouted moves the model. */
  readonly reported: BrainReported = {};
  private rpc?: JsonRpcProcess;
  private _identity?: OwnedProcessIdentity;
  private threadId?: string;
  private toolNames = new Set<string>();
  private callTool?: BrainStartOptions['call'];
  private effort?: string;
  private workDir?: string;
  private turn?: Turn;
  /** Every turn whose id Codex gave, by id (the latest MAX_KNOWN): an old turn's late events are known as old. */
  private readonly known = new Map<string, Turn>();
  /** Events naming a turn not known yet, held until the current turn's id is known (FIX1). */
  private early: Early[] = [];
  private settling?: Promise<void>;
  private starting = false;
  private started = false;
  private stopped = false;
  private stopping?: Promise<void>;

  constructor(private readonly opts: CodexBrainOptions = {}) {}

  get identity(): OwnedProcessIdentity | undefined { return this._identity; }

  async start(o: BrainStartOptions): Promise<void> {
    if (this.started || this.starting) throw coded('This voice brain was already started.', 'CONFLICT');
    if (this.stopped) throw coded('This voice brain was stopped; a new call needs a new one.', 'CONFLICT');
    this.starting = true;
    try {
      const model = o.model?.trim() || undefined, effort = o.effort?.trim() || undefined;
      if (model && !SETTING.test(model)) throw refused('the model id has characters a launch setting cannot carry');
      if (effort && !SETTING.test(effort)) throw refused('the effort word has characters a launch setting cannot carry');
      const names = new Set<string>();
      for (const t of o.tools) {
        if (!NAME.test(t.name) || names.has(t.name)) throw refused(`the tool name ${JSON.stringify(t.name.slice(0, 64))} is not a unique plain name`);
        names.add(t.name);
      }
      const env = this.opts.env ?? process.env;
      const found = (this.opts.find ?? ((e) => locateCodexBrain(e)))(env);
      if (!found.binary) throw coded(found.missing.join(' ') || 'The Codex CLI was not found.', 'UNAVAILABLE');
      let mcpOff = this.ownerMcp(env);
      this.toolNames = names; this.callTool = o.call; this.effort = effort;
      this.workDir = fs.mkdtempSync(path.join(this.opts.workRoot ?? os.tmpdir(), 'aos-voice-brain-'));
      const childEnv = codexBrainEnv(env, found.binary);

      // At most two launches: a server Codex reports on that config.toml did not name (a profile, a project layer) is added
      // to the list switched off, and Codex is started again before any thread exists. Still on after that: refused.
      for (let attempt = 1; ; attempt++) {
        this.guard();
        const rpc = this.launch(found.binary, childEnv, codexBrainArgs({ model, effort, mcpOff }));
        await this.setup(rpc);
        const config = (await this.ask1(rpc, 'config/read', { cwd: this.workDir, includeLayers: false }))?.config ?? {};
        const servers = config.mcp_servers && typeof config.mcp_servers === 'object' ? config.mcp_servers as Record<string, any> : {};
        const live = Object.entries(servers).filter(([, v]) => v?.enabled !== false).map(([k]) => k);
        if (live.length) {
          if (attempt > 1 || live.some((n) => !NAME.test(n))) throw refused(`Codex reports MCP servers of yours on for the voice brain after they were switched off (${live.slice(0, 8).join(', ')})`);
          mcpOff = [...new Set([...mcpOff, ...live])];
          await this.retire(rpc);
          continue;
        }
        if (config.notify !== undefined && config.notify !== null && !(Array.isArray(config.notify) && config.notify.length === 0)) throw refused('Codex reports a notify command still set for the voice brain');
        break;
      }

      const rpc = this.rpc!;
      const thread = await this.ask1(rpc, 'thread/start', {
        ...(model ? { model } : {}), cwd: this.workDir, approvalPolicy: 'never', sandbox: 'read-only', baseInstructions: o.system, ephemeral: true,
        dynamicTools: o.tools.map((t) => ({ type: 'function', name: t.name, description: t.description, inputSchema: t.parameters, deferLoading: false })),
      });
      const threadId = thread?.thread?.id;
      if (typeof threadId !== 'string' || !threadId) throw refused('Codex started no thread');
      const sandbox = thread?.sandbox?.type ?? thread?.sandbox;
      if (sandbox !== 'readOnly') throw refused(`Codex reports the thread's sandbox as ${JSON.stringify(String(sandbox ?? 'not given'))}, not read-only`);
      if (thread?.approvalPolicy !== 'never') throw refused(`Codex reports the thread's approvals as ${JSON.stringify(String(thread?.approvalPolicy ?? 'not given'))}, not never`);
      await this.verifyMcp(rpc, threadId, mcpOff);
      await this.verifyFeatures(rpc, threadId);
      this.noteInstructions(thread?.instructionSources, env);
      this.guard();
      // what the thread runs with, as Codex said it: the model it answered with, and an effort only when it named one
      if (typeof thread?.model === 'string' && SETTING.test(thread.model)) this.reported.model = thread.model;
      if (typeof thread?.reasoningEffort === 'string' && SETTING.test(thread.reasoningEffort)) this.reported.effort = thread.reasoningEffort;
      this.threadId = threadId;
      this.started = true;
    } catch (error) {
      await this.stop();
      throw error;
    } finally {
      this.starting = false;
    }
  }

  async ask(text: string, on: BrainAskHandlers, signal: AbortSignal): Promise<BrainAnswer> {
    if (!this.started || this.stopped || !this.rpc || !this.threadId) throw coded('The voice brain is not running.', 'UNAVAILABLE');
    if (this.turn && !this.turn.aborted) throw coded('The voice brain is still answering the previous request.', 'CONFLICT');
    // an interrupted turn is let finish (at most 5 s) before the next one starts on the same thread; its late events carry
    // its own turn id and are dropped once the new turn's id is known
    if (this.turn) await Promise.race([this.settling, sleep(5000)]);
    if (this.turn?.aborted) this.turn = undefined;
    if (this.turn) throw coded('The voice brain is still answering the previous request.', 'CONFLICT');
    if (signal.aborted) return { text: '' };
    if (!this.started || this.stopped) throw coded('The voice brain is not running.', 'UNAVAILABLE');
    const rpc = this.rpc, threadId = this.threadId;
    let finish!: Turn['finish'], end!: () => void;
    const result = new Promise<{ ok: true } | { ok: false; error: string }>((r) => { finish = r; });
    const ended = new Promise<void>((r) => { end = r; });
    const turn: Turn = { text: '', on, aborted: false, done: false, streamed: new Set(), gap: false, ended, end: () => end(), finish: (r) => { if (turn.done) return; turn.done = true; finish(r); } };
    // what was held for an earlier turn whose id never came is that turn's: never this one's
    this.dropEarly();
    this.turn = turn;
    this.settling = ended.finally(() => { if (this.turn === turn) this.turn = undefined; });
    const interrupt = () => { if (turn.id) void rpc.request('turn/interrupt', { threadId, turnId: turn.id }, 10_000).catch(() => undefined); };
    const onAbort = () => { if (turn.done) return; turn.aborted = true; interrupt(); turn.finish({ ok: true }); };
    signal.addEventListener('abort', onAbort, { once: true });
    const limitMs = this.opts.turnMs ?? 120_000;
    const limit = setTimeout(() => { interrupt(); turn.finish({ ok: false, error: `The voice brain did not finish its reply within ${Math.round(limitMs / 1000)} seconds; the turn was stopped.` }); }, limitMs);
    try {
      rpc.request('turn/start', { threadId, input: [{ type: 'text', text, text_elements: [] }], ...(this.effort ? { effort: this.effort } : {}) }, SETUP_MS, undefined, (r) => {
        const id = r?.turn?.id;
        if (typeof id === 'string') this.identify(turn, id, interrupt);
      }).catch((error) => turn.finish({ ok: false, error: `Codex did not take the request (${(error as Error).message}).` }));
      const r = await result;
      if (!r.ok) throw coded(r.error, 'UNAVAILABLE');
      return { text: turn.text.trim() };
    } finally {
      clearTimeout(limit);
      signal.removeEventListener('abort', onAbort);
      // a turn that ended for good (completed, failed, the process gone) frees the brain now; an interrupted one when Codex says so
      if (!turn.aborted) { turn.end(); if (this.turn === turn) this.turn = undefined; }
    }
  }

  /** Codex's own model list for this sign-in, asked with a call's launch: no thread, no turn, and the process ends with it. */
  async models(): Promise<RuntimeModel[]> {
    if (this.started || this.starting || this.stopped) throw coded('This voice brain was already used.', 'CONFLICT');
    this.starting = true;
    try {
      const env = this.opts.env ?? process.env;
      const found = (this.opts.find ?? ((e) => locateCodexBrain(e)))(env);
      if (!found.binary) throw coded(found.missing.join(' ') || 'The Codex CLI was not found.', 'UNAVAILABLE');
      const mcpOff = this.ownerMcp(env);
      this.workDir = fs.mkdtempSync(path.join(this.opts.workRoot ?? os.tmpdir(), 'aos-voice-brain-'));
      const rpc = this.launch(found.binary, codexBrainEnv(env, found.binary), codexBrainArgs({ mcpOff }));
      await this.setup(rpc);
      return (await codexModelPages((params) => this.ask1(rpc, 'model/list', params))).map(codexModelRow);
    } finally {
      this.starting = false;
      await this.stop();
    }
  }

  /** Ends the process (cooperatively first, then its job) and removes the working folder. Safe at any time, any number of times. */
  stop(): Promise<void> {
    this.stopped = true;
    if (!this.stopping) this.stopping = (async () => {
      const turn = this.turn;
      if (turn) { turn.finish({ ok: true }); turn.end(); }
      await this.retire(this.rpc);
      this.started = false;
      if (this.workDir) { try { fs.rmSync(this.workDir, { recursive: true, force: true, maxRetries: 3 }); } catch { /* left for the system's temporary-folder cleanup */ } }
    })();
    return this.stopping;
  }

  // ------------------------------------------------------------------ the process

  /** The owner's own MCP servers, every one of which is switched off for the brain; one that cannot be is refused. */
  private ownerMcp(env: NodeJS.ProcessEnv): string[] {
    const names = (this.opts.configuredMcp ?? (() => ownerMcpNames(env)))();
    if (names.some((n) => !NAME.test(n))) throw refused('your Codex configuration has an MCP server whose name cannot be switched off safely; rename it or remove it in Codex');
    return names;
  }

  private launch(binary: ResolvedBinary, env: NodeJS.ProcessEnv, args: string[]): JsonRpcProcess {
    const rpc = new JsonRpcProcess(binary, this.workDir!, args, env, randomUUID(), undefined, { jobs: this.opts.jobs ?? runtimeJobs, runtime: 'codex' });
    this.rpc = rpc;
    this._identity = undefined;
    rpc.onMessage = (m) => this.onMessage(rpc, m);
    rpc.onClose = (error) => {
      if (this.rpc !== rpc) return;
      const turn = this.turn;
      if (turn) { turn.finish({ ok: false, error: `The voice brain stopped while answering (${error.message})` }); turn.end(); }
    };
    void rpc.exited.then(() => {
      if (this.rpc !== rpc || this.stopped || !this.started) return;
      const child = rpc.child as { exitCode?: number | null; signalCode?: string | null };
      const how = child.exitCode !== undefined && child.exitCode !== null ? `exit code ${child.exitCode}` : child.signalCode ? `signal ${child.signalCode}` : 'no exit code';
      this.started = false;
      this.stopped = true;
      void this.stop();
      this.onExit?.(`The Codex voice brain ended by itself (${how}).`);
    }, () => undefined);
    return rpc;
  }

  /** Ownership before the first request, then the process's identity, then the handshake. */
  private async setup(rpc: JsonRpcProcess): Promise<void> {
    await rpc.own();
    this.guard();
    await rpc.identify((id) => { if (this.rpc === rpc) this._identity = id; });
    this.guard();
    if (!this._identity) throw refused('its process identity could not be read, so it could not be owned');
    await this.ask1(rpc, 'initialize', { clientInfo: { name: 'agentic_os_voice', title: 'Lattice Aspect voice brain', version: '1.0.0' }, capabilities: { experimentalApi: true, requestAttestation: false } });
    await rpc.write({ method: 'initialized', params: {} });
    const account = await this.ask1(rpc, 'account/read', { refreshToken: false });
    if (!account?.account) throw coded('Codex is not signed in. Sign in to Codex (codex login, with ChatGPT), then start the call.', 'FORBIDDEN');
    if (account.account.type === 'apiKey') throw refused('Codex is signed in with an API key; the voice brain runs only on the ChatGPT sign-in');
  }

  /** One setup request with its time limit, after checking the brain was not stopped meanwhile. */
  private async ask1(rpc: JsonRpcProcess, method: string, params: unknown): Promise<any> {
    this.guard();
    try {
      return await rpc.request(method, params, SETUP_MS);
    } catch (error) {
      this.guard();
      if ((error as { code?: string }).code === 'FORBIDDEN') throw error;
      throw coded(`Codex could not start the voice brain at ${method} (${(error as Error).message})`, 'UNAVAILABLE');
    } finally {
      this.guard();
    }
  }

  private guard(): void {
    if (this.stopped) throw coded('The voice brain was stopped while it was starting.', 'CANCELLED');
  }

  /** Ends one process: stdin closed and a short wait for it to leave, then its whole job (and the handle) ended. */
  private async retire(rpc: JsonRpcProcess | undefined): Promise<void> {
    if (!rpc) return;
    let gone = false;
    const exited = rpc.exited.then(() => { gone = true; }, () => { gone = true; });
    void rpc.close().catch(() => undefined);
    await Promise.race([exited, sleep(this.opts.stopGraceMs ?? 3000)]);
    if (!gone) { await rpc.endOwned().catch(() => undefined); await Promise.race([exited, sleep(5000)]); }
  }

  // ------------------------------------------------------------------ what Codex says it runs with

  private async pages(rpc: JsonRpcProcess, method: string, params: Record<string, unknown>, what: string): Promise<any[]> {
    const seen: any[] = [];
    let cursor: unknown;
    for (let i = 0; i < 20; i++) {
      const page = await this.ask1(rpc, method, { ...params, ...(cursor ? { cursor } : {}) }).catch((error) => {
        if ((error as { code?: string }).code === 'CANCELLED') throw error;
        throw refused(`Codex did not list ${what} (${(error as Error).message})`);
      });
      if (!page || !Array.isArray(page.data)) throw refused(`Codex's list of ${what} was malformed`);
      seen.push(...page.data.filter((x: unknown) => x && typeof x === 'object'));
      cursor = page.nextCursor;
      if (!cursor) return seen;
    }
    throw refused(`Codex's list of ${what} did not finish`);
  }

  /**
   * The owner's global AGENTS.md (FIX1, review finding 5). Measured against Codex 0.169.0 on 2026-11-17 with a throwaway
   * Codex home and no sign-in: Codex loads $CODEX_HOME/AGENTS.md into every thread and reports it in thread/start's
   * instructionSources, and no setting leaves it out short of another Codex home (which would drop the sign-in):
   * project_doc_max_bytes=0, instructions="", user_instructions="" and project_doc_fallback_filenames=[] each left it
   * loaded. So it cannot be switched off here; the call's activity says it rides along. The file is never opened: only the
   * paths Codex reports are looked at, or, for a Codex that does not report them, whether the file is there.
   */
  private noteInstructions(reported: unknown, env: NodeJS.ProcessEnv): void {
    const homeDir = path.resolve(env.CODEX_HOME?.trim() || path.join(env.USERPROFILE || env.HOME || os.homedir(), '.codex')), home = homeDir.toLowerCase();
    const global = (p: string) => path.dirname(path.resolve(p)).toLowerCase() === home && /^agents(\.override)?\.md$/i.test(path.basename(p));
    if (Array.isArray(reported)) {
      const files = reported.filter((s): s is string => typeof s === 'string' && !!s);
      const others = files.filter((f) => !global(f)).length;
      if (files.length > others) this.notices.push('Codex loaded your global instructions file (AGENTS.md in your Codex folder) into the voice brain: it rides along with every request on this call. Codex has no setting that leaves it out, so it is not switched off.');
      if (others) this.notices.push(`Codex loaded ${others} other instructions file${others === 1 ? '' : 's'} into the voice brain.`);
      return;
    }
    if (['AGENTS.override.md', 'AGENTS.md'].some((n) => fs.existsSync(path.join(homeDir, n)))) this.notices.push('Your global Codex instructions file (AGENTS.md in your Codex folder) is there, and this Codex does not say whether it loaded it, so take it that it rides along with every request on this call.');
  }

  /** Every MCP server Codex reports for the thread is off with no tools, and every one switched off is among them. */
  private async verifyMcp(rpc: JsonRpcProcess, threadId: string, off: readonly string[]): Promise<void> {
    const seen = await this.pages(rpc, 'mcpServerStatus/list', { threadId, limit: 100, detail: 'toolsAndAuthOnly' }, 'its MCP servers');
    const hasTools = (t: unknown) => Array.isArray(t) ? t.length > 0 : !!t && typeof t === 'object' && Object.keys(t).length > 0;
    const live = seen.filter((s) => s.runtimeStatus !== 'disabled' || hasTools(s.tools)).map((s) => String(s.name));
    const reported = new Set(seen.map((s) => String(s.name)));
    const missing = off.filter((n) => !reported.has(n));
    if (live.length) throw refused(`Codex reports MCP servers running for the voice brain (${live.slice(0, 8).join(', ')})`);
    if (missing.length) throw refused(`Codex did not report MCP servers it was told to switch off (${missing.slice(0, 8).join(', ')}), so they are not confirmed off`);
  }

  /** Each feature switched off is not reported on (a removed always-on flag of Codex's framing excepted), and the host
   * that runs tool calls is not reported off. A feature Codex does not list is not refused (no version pin).
   *
   * unified_exec is the one feature a Codex may keep on whatever it is told (first real call, 2026-11-17, Codex 0.169.0:
   * "Codex reports unified_exec on after it was switched off"). Its source says why and what it means: the flag is put
   * back on for every user ("Only managed requirements may disable the remaining unified-exec implementation",
   * core/src/config/managed_features.rs normalize_candidate), and it only chooses WHICH command tool a session gets; whether
   * it gets one at all is shell_tool (core/src/tools/spec_plan.rs add_shell_tools returns before adding any when shell_tool
   * is off). So unified_exec on is accepted only while Codex itself reports shell_tool off, by name, in the same listing.
   * shell_tool on, or not listed, with unified_exec on: refused as before. */
  private async verifyFeatures(rpc: JsonRpcProcess, threadId: string): Promise<void> {
    const seen = await this.pages(rpc, 'experimentalFeature/list', { threadId, limit: 200 }, 'its features');
    const off = new Set([...CODEX_BRAIN_DISABLED, ...CODEX_BRAIN_ALSO_OFF]);
    const shellOff = seen.some((f) => f.name === CODEX_BRAIN_SHELL && f.enabled === false);
    const on = seen.filter((f) => typeof f.name === 'string' && off.has(f.name) && f.enabled === true && !(TRIAL_INERT_FEATURES.has(f.name) && f.stage === 'removed') && !(f.name === CODEX_BRAIN_SHELL_KIND && shellOff)).map((f) => f.name as string);
    if (on.length) throw refused(`Codex reports ${on.join(', ')} on after it was switched off`);
    if (seen.some((f) => f.name === CODEX_BRAIN_REQUIRED_ON && f.enabled === false)) throw refused(`Codex reports ${CODEX_BRAIN_REQUIRED_ON} off, and every tool call would fail without it`);
  }

  // ------------------------------------------------------------------ the conversation

  private onMessage(rpc: JsonRpcProcess, m: any): void {
    if (this.rpc !== rpc || !m || typeof m !== 'object') return;
    if (m.id !== undefined && m.id !== null && typeof m.method === 'string') { this.onRequest(rpc, m); return; }
    if (typeof m.method === 'string') this.onNotification(m.method, m.params ?? {});
  }

  private decline(rpc: JsonRpcProcess, id: unknown, method: string): void {
    if (this.declined.length < 50) this.declined.push(method.slice(0, 80));
    void rpc.write({ id, error: { code: -32601, message: DECLINED } }).catch(() => undefined);
  }

  /**
   * Which turn an event belongs to, by the turn id it carries (FIX1): the current turn when the ids match; 'hold' when the
   * current turn's id is not known yet and the event names no turn known to be another (it may be this turn's, early);
   * otherwise none (an old turn's late event, or no id at all), and it is dropped.
   */
  private route(turnId: unknown): Turn | 'hold' | undefined {
    if (typeof turnId !== 'string' || !turnId) return undefined;
    const cur = this.turn;
    if (cur?.id === turnId) return cur;
    if (cur && !cur.id && !this.known.has(turnId)) return 'hold';
    return undefined;
  }

  /** Codex gave a turn its id: it is known from now on, and what was held for the current turn is handled in order. */
  private identify(turn: Turn, id: string, interrupt: () => void): void {
    if (turn.id) return;
    turn.id = id;
    this.known.set(id, turn);
    if (this.known.size > MAX_KNOWN) this.known.delete(this.known.keys().next().value!);
    // a turn cut short (a cancel or its time limit) before its id was known is told to stop now
    if (turn.aborted || turn.done) interrupt();
    if (this.turn !== turn) return;
    const held = this.early.splice(0);
    for (const e of held) {
      if (e.kind === 'note') this.onNotification(e.method, e.p);
      else this.onRequest(e.rpc, e.m);
    }
  }

  private hold(e: Early): void {
    this.early.push(e);
    if (this.early.length > MAX_EARLY) this.dropEarly(this.early.length - MAX_EARLY);
  }

  /** Drops held events (all, or the oldest `count`); a held tool call is answered as refused, so Codex is not left waiting. */
  private dropEarly(count = this.early.length): void {
    for (const e of this.early.splice(0, count)) if (e.kind === 'request') this.refuseTool(e.rpc, e.m.id);
  }

  private refuseTool(rpc: JsonRpcProcess, id: unknown): void {
    void rpc.write({ id, result: { contentItems: [{ type: 'inputText', text: ENDED }], success: false } }).catch(() => undefined);
  }

  private onRequest(rpc: JsonRpcProcess, m: any): void {
    const p = m.params ?? {};
    const ours = m.method === 'item/tool/call' && typeof p.tool === 'string' && this.toolNames.has(p.tool) && !p.namespace && this.threadId !== undefined && p.threadId === this.threadId;
    if (!ours || !this.callTool) {
      // the current turn's call of a tool it was not given: the claim check (the planner's, ../claim-check.ts) is told nothing was done
      const cur = this.turn;
      if (m.method === 'item/tool/call' && cur && cur.id && p.turnId === cur.id && !cur.aborted && !cur.done) try { cur.on.declined?.(String(p.tool ?? '').slice(0, 80)); } catch { /* the call's own handler */ }
      this.decline(rpc, m.id, String(m.method));
      return;
    }
    // only a tool call of the current turn runs: an old turn's (after a timeout or cancel) never reaches the next request
    const turn = this.route(p.turnId);
    if (turn === 'hold') { this.hold({ kind: 'request', rpc, m }); return; }
    if (!turn || turn.aborted || turn.done) { this.refuseTool(rpc, m.id); return; }
    const answer = (text: string, success: boolean) => rpc.write({ id: m.id, result: { contentItems: [{ type: 'inputText', text }], success } }).catch(() => undefined);
    let args: unknown = p.arguments ?? {};
    // answered here, not run: the claim check (the planner's, ../claim-check.ts) is told nothing was done
    if (typeof args === 'string') { try { args = JSON.parse(args); } catch { void answer('The tool\'s arguments were not valid JSON; nothing was done.', false); try { turn.on.declined?.(p.tool); } catch { /* the call's own handler */ } return; } }
    try { turn.on.tool(p.tool); } catch { /* the call's own handler */ }
    // answered even when the turn was cut short meanwhile: the action may have run, and Codex is waiting for its result
    void this.callTool(p.tool, args).then((text) => answer(String(text), true), () => answer('The tool failed inside Lattice Aspect; nothing was changed.', false));
  }

  private onNotification(method: string, p: any): void {
    // Codex moved the thread to another model: from now on that is the model it runs (whatever turn it came in)
    if (method === 'model/rerouted' && p.threadId === this.threadId && typeof p.toModel === 'string' && SETTING.test(p.toModel)) this.reported.model = p.toModel;
    if (!this.turn || (p.threadId !== undefined && p.threadId !== this.threadId)) return;
    const found = this.route(typeof p.turnId === 'string' ? p.turnId : p.turn?.id);
    if (found === 'hold') { this.hold({ kind: 'note', method, p }); return; }
    if (!found) return;
    const turn = found;
    if (method === 'item/started' && p.item?.type === 'agentMessage') { if (turn.text) turn.gap = true; return; }
    if (method === 'item/agentMessage/delta' && typeof p.delta === 'string') { if (typeof p.itemId === 'string') turn.streamed.add(p.itemId); this.add(turn, p.delta); return; }
    if (method === 'item/completed' && p.item?.type === 'agentMessage' && typeof p.item.text === 'string' && !turn.streamed.has(String(p.item.id))) { this.add(turn, p.item.text); return; }
    if (method === 'error') { const why = refusalExcerpt(p.error?.message ?? p.message); if (why) turn.error = why; return; }
    if (method === 'turn/completed') {
      const status = p.turn?.status;
      if (status === 'completed' || turn.aborted || status === 'interrupted') turn.finish({ ok: true });
      else turn.finish({ ok: false, error: `Codex could not answer (${refusalExcerpt(p.turn?.error?.message) || turn.error || String(status ?? 'no status')}).` });
      turn.end();
    }
  }

  private add(turn: Turn, delta: string): void {
    if (!delta || turn.aborted || turn.done) return;
    if (turn.gap) { if (!/\s$/.test(turn.text) && !/^\s/.test(delta)) delta = ` ${delta}`; turn.gap = false; }
    turn.text += delta;
    try { turn.on.text(delta); } catch { /* the call's own handler */ }
  }
}

/** The Codex runtime as a call's brain (brain/registry.ts). */
export function codexBrainRuntime(opts: CodexBrainOptions = {}): BrainRuntime {
  return {
    id: 'codex',
    locate: (env, find) => ({ missing: (opts.find ?? ((e) => locateCodexBrain(e, find)))(env).missing }),
    create: () => new CodexBrain(opts),
    models: () => new CodexBrain(opts).models(),
  };
}
