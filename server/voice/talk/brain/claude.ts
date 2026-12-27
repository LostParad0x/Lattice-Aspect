import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import type { ChildProcess } from 'node:child_process';
import type { EffortLevel, McpSdkServerConfigWithInstance, Options, Query, SDKUserMessage } from '@anthropic-ai/claude-agent-sdk';
import { coded } from '../../../lib/http.js';
import { resolveBinary, type ResolvedBinary } from '../../../providers/common.js';
import { claudeCatalog, ownedTransport } from '../../../agents/managed/claude.js';
import { verifyClaudeContextTools, verifyClaudePilotHooks } from '../../../agents/managed/claude-preflight.js';
import { refusalExcerpt } from '../../../agents/managed/json-rpc.js';
import { refusedOptions } from '../../../agents/managed/cli-checks.js';
import { runtimeEnvironment } from '../../../agents/managed/runtime-environment.js';
import type { RuntimeSink } from '../../../agents/managed/contract.js';
import type { OwnedProcessIdentity, RuntimeModel } from '../../../../shared/unified.js';
import type { BrainAnswer, BrainAskHandlers, BrainReported, BrainRuntime, BrainStartOptions, BrainTool, VoiceBrain } from '../types.js';

/**
 * The Claude brain (2026-11-17; qa/voice-proof/BUILD-PLAN.md, package F2): ONE Claude Code process kept open for a call, on
 * the owner's Claude sign-in, a turn per request, the reply's text streamed as it arrives. Built from the proof
 * (C:\Temp\aos-voice-proof\bench\brain\claude-brain.mjs), whose launch it keeps: print mode with stream-json in and out and
 * partial messages, a strict MCP configuration with no server of anyone's (the brain's own is named to Claude Code in the
 * SDK's initialize request, not in --mcp-config), every built-in tool removed, no session
 * saved, slash commands off, Chrome off, hook events reported, permission prompts answered by nobody (anything that would
 * ask is refused), and the owner's user and project settings left out (no --bare, which would drop the subscription
 * sign-in). Added from the managed Claude launch that runs every day with an in-process tool server (claude.ts): --restricted
 * and --safe-mode, so the hook listing it reports can be checked the way the managed preflight checks it.
 *
 * The tools are carried the way the managed Claude adapter carries Agentic OS's own (claude.ts, its SDK MCP server): through
 * the Agent SDK, as an in-process MCP server whose calls reach this process over the SDK's own control channel. No second
 * process, no listener and no secret are added, and each call is answered here by the call(name, args) start() was given.
 * The server is built with the MCP SDK's low-level handlers, so the catalog's JSON Schema (BrainTool.parameters) is listed
 * as it is: the Agent SDK's tool() wants zod shapes, and the catalog has JSON Schema (zod/v3 behind it).
 *
 * Isolation and ownership, enforced here:
 * - The process is started through ownedTransport (claude.ts) under the runtime jobs, in a Windows job of its own keyed by
 *   a new generation, its identity read before the first request of the owner's is sent, and on stop() ended by the SDK's
 *   close on its own handle, then if still there by its job and handle, never by a bare PID or an image name (AGENTS.md
 *   rule 5). Only one process is ever started per brain. An exit nobody asked for is reported through onExit.
 * - Its environment is the platform allow-list (runtimeEnvironment) and the SDK's entrypoint word: no key, token, proxy,
 *   provider route or other CLAUDE* or ANTHROPIC* variable.
 * - It runs in a new, empty folder of its own, removed on stop().
 * - It can do nothing but answer and call the given tools: no built-in tool, nobody to answer a permission prompt, and a tool
 *   call is answered only for a tool it was given, while a turn that was not cut short is running.
 * - Before start() returns, Claude Code itself is asked what it runs with: its process identity; no slash command loaded;
 *   no hook but its own disabled ones and no administrator hook (its hook listing); a first-party sign-in with no API key and
 *   no token; no memory file (the owner's CLAUDE.md), skill, built-in tool or MCP tool but the brain's; the brain's server
 *   connected with exactly the given tools and every other server off; the model, when one is given, in its list. Anything
 *   that cannot be confirmed so ends the process and start() refuses, saying why.
 * - At the start of each turn (the init message) it is checked again: the sign-in has no API key, the tools are the brain's
 *   only, no other MCP server, no plugin but Claude Code's built-in ones, no slash command or skill. A hook event during a
 *   turn means a hook ran. Either ends the brain and the turn fails, saying why.
 */

/** The brain's own MCP server: its tools reach Claude as mcp__agentic_voice__<name>. */
export const CLAUDE_VOICE_SERVER = 'agentic_voice';
const PREFIX = `mcp__${CLAUDE_VOICE_SERVER}__`;
/** Claude Code's effort words. */
export const CLAUDE_EFFORTS: readonly EffortLevel[] = ['low', 'medium', 'high', 'xhigh', 'max'];
/** The switches given as extra arguments: the proof's (slash commands off, Chrome off) and the managed everyday launch's. */
export const CLAUDE_BRAIN_SWITCHES: readonly string[] = ['restricted', 'safe-mode', 'disable-slash-commands', 'no-chrome'];

const NAME = /^[A-Za-z0-9_-]{1,64}$/;
const MODEL = /^[A-Za-z0-9._:[\]-]{1,80}$/;
const SETUP_MS = 30_000;
const DECLINED = 'Declined by Lattice Aspect: the voice brain only answers and calls the tools it was given.';
/**
 * A tool call that arrives after its turn was cut short (the owner spoke over it, or its time ran out) is declined and never
 * run; one already handed to the app before the cut is answered with the app's real result. The Codex brain does exactly
 * the same with the same words (FIX2: the two were made one behaviour). Neither counts it in `declined`, which is for
 * requests refused because they are not the brain's to make.
 */
const CUT = 'The owner spoke over this request, or its time ran out: that request has ended, so nothing was run.';

export interface ClaudeBrainOptions {
  /** Finds the Claude Code CLI (tests: a stand-in). Defaults to the installed claude.exe found on PATH. */
  find?: (env: NodeJS.ProcessEnv) => { binary?: ResolvedBinary; missing: string[] };
  /** The base environment the child's allow-list is taken from; this process's when left out. */
  env?: NodeJS.ProcessEnv;
  /** The folder new empty working folders are made in; the system's temporary folder when left out. */
  workRoot?: string;
  /** How long one turn may run before it is stopped (default two minutes). */
  turnMs?: number;
  /** How long stop() waits for the process to leave after the SDK closes it before ending its job (default 8 s: the
   * SDK's own close takes 2 s, then ends the process through its handle). */
  stopGraceMs?: number;
}

/**
 * The installed Claude Code: AGENTIC_OS_VOICE_CLAUDE when set (an absolute path), otherwise the `claude` on PATH, whose npm
 * launcher resolveBinary unwraps to the program it runs. A command wrapper alone cannot be owned and is said to be missing.
 */
export function locateClaudeBrain(env: NodeJS.ProcessEnv, find: (name: string) => ResolvedBinary | undefined = resolveBinary): { binary?: ResolvedBinary; missing: string[] } {
  const named = env.AGENTIC_OS_VOICE_CLAUDE?.trim();
  const bin = named ? (path.isAbsolute(named) && fs.existsSync(named) ? find(named) : undefined) : find('claude');
  if (!bin) return { missing: [named ? 'The Claude Code CLI named in AGENTIC_OS_VOICE_CLAUDE was not found.' : 'This voice call needs Claude Code. Install it, then check again.'] };
  if (bin.unavailableReason) return { missing: [bin.unavailableReason] };
  if (bin.needsShell) return { missing: ['Voice calls can’t use the Claude Code on this PC: its claude.exe wasn’t found. Install Claude Code again, then check again.'] };
  return { binary: bin, missing: [] };
}

/** The environment the brain is given: the platform allow-list, nothing else (ownedTransport adds the SDK's entrypoint word
 * and, for a stand-in run on the desktop shell's own executable, its Node mode). */
export function claudeBrainEnv(base: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  return runtimeEnvironment(base);
}

/** The brain's in-process MCP server: lists the given tools with their JSON Schema as it is, and answers each call. */
export async function claudeVoiceServer(tools: readonly BrainTool[], answer: (name: string, args: unknown) => Promise<{ text: string; isError?: boolean }>): Promise<McpSdkServerConfigWithInstance> {
  const [{ McpServer }, { CallToolRequestSchema, ListToolsRequestSchema }] = await Promise.all([
    import('@modelcontextprotocol/sdk/server/mcp.js'),
    import('@modelcontextprotocol/sdk/types.js'),
  ]);
  const mcp = new McpServer({ name: CLAUDE_VOICE_SERVER, version: '1.0.0' }, { capabilities: { tools: {} } });
  mcp.server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: tools.map((t) => ({ name: t.name, description: t.description, inputSchema: t.parameters as { type: 'object' } })) }));
  mcp.server.setRequestHandler(CallToolRequestSchema, async (req) => {
    const r = await answer(String(req.params.name), req.params.arguments ?? {});
    return { content: [{ type: 'text' as const, text: r.text }], ...(r.isError ? { isError: true } : {}) };
  });
  return { type: 'sdk', name: CLAUDE_VOICE_SERVER, instance: mcp };
}

/** The SDK's options for the brain, in the proof's terms (see the header). */
export function claudeBrainOptions(o: { system: string; tools: readonly BrainTool[]; model?: string; effort?: EffortLevel; cwd: string; executable: string; server: McpSdkServerConfigWithInstance; spawn: NonNullable<Options['spawnClaudeCodeProcess']> }): Options {
  return {
    cwd: o.cwd, systemPrompt: o.system, ...(o.model ? { model: o.model } : {}), ...(o.effort ? { effort: o.effort } : {}),
    tools: [], allowedTools: o.tools.map((t) => PREFIX + t.name), mcpServers: { [CLAUDE_VOICE_SERVER]: o.server }, strictMcpConfig: true,
    settingSources: [], permissionMode: 'default', permissionPrompts: 'none', persistSession: false, includePartialMessages: true, includeHookEvents: true,
    extraArgs: Object.fromEntries(CLAUDE_BRAIN_SWITCHES.map((s) => [s, null])),
    env: {}, pathToClaudeCodeExecutable: o.executable, spawnClaudeCodeProcess: o.spawn,
  };
}

interface Turn {
  /** The user message's own id, matched against a result that names it. */
  uuid: string;
  text: string;
  on: BrainAskHandlers;
  aborted: boolean;
  done: boolean;
  /** Messages whose text arrived as deltas (their whole text is not added again). */
  streamed: Set<string>;
  /** The message the deltas now arriving belong to. */
  message?: string;
  /** The next delta starts a new text block: joined with a space. */
  gap: boolean;
  finish: (r: { ok: true } | { ok: false; error: string }) => void;
  /** Resolves when Claude Code says the turn ended (or the process did): the next turn's events come after it. */
  ended: Promise<void>;
  end: () => void;
}

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms).unref?.());
/** The client uuids of the user messages a frame says it answers: user_message_uuids (every message a merged or folded turn
 * consumed, the newest last), with user_message_uuid (all an older build sends). */
function stamped(m: any): string[] {
  const list: string[] = Array.isArray(m?.user_message_uuids) ? m.user_message_uuids.filter((u: unknown): u is string => typeof u === 'string') : [];
  if (typeof m?.user_message_uuid === 'string' && !list.includes(m.user_message_uuid)) list.push(m.user_message_uuid);
  return list;
}
const refused = (why: string) => coded(`The Claude voice brain was refused: ${why}. Nothing was sent to it.`, 'FORBIDDEN');
async function within<T>(p: Promise<T>, what: string, ms = SETUP_MS): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  try { return await Promise.race([p, new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error(`no answer within ${Math.round(ms / 1000)} seconds`)), ms); })]); }
  catch (error) { if ((error as { code?: string }).code === 'FORBIDDEN' || (error as { code?: string }).code === 'CANCELLED') throw error; throw coded(`Claude Code could not start the voice brain at ${what} (${refusalExcerpt((error as Error).message) || 'no reason given'})`, 'UNAVAILABLE'); }
  finally { clearTimeout(timer); }
}

export class ClaudeBrain implements VoiceBrain {
  onExit?: (reason: string) => void;
  /** Tool calls that were declined (tool names, at most 50), for the call's record. */
  readonly declined: string[] = [];
  /** The model Claude Code reported: its context reading at the start, then each turn's init message. It reports no effort. */
  readonly reported: BrainReported = {};
  private q?: Query;
  private owned?: ReturnType<typeof ownedTransport>;
  private child?: ChildProcess;
  private _identity?: OwnedProcessIdentity;
  private toolNames = new Set<string>();
  private callTool?: BrainStartOptions['call'];
  private workDir?: string;
  /** Turns whose result has not come yet, oldest first: Claude Code answers its messages one after another. */
  private turns: Turn[] = [];
  /** The turn the reply now arriving answers, as the last stamped frame named it (target()); undefined: the oldest. */
  private answering?: Turn;
  private queue: SDKUserMessage[] = [];
  private wake?: () => void;
  private inputDone = false;
  private starting = false;
  private started = false;
  private stopped = false;
  private stopping?: Promise<void>;

  constructor(private readonly opts: ClaudeBrainOptions = {}) {}

  get identity(): OwnedProcessIdentity | undefined { return this._identity; }

  async start(o: BrainStartOptions): Promise<void> {
    if (this.started || this.starting) throw coded('This voice brain was already started.', 'CONFLICT');
    if (this.stopped) throw coded('This voice brain was stopped; a new call needs a new one.', 'CONFLICT');
    this.starting = true;
    try {
      const model = o.model?.trim() || undefined, effortWord = o.effort?.trim() || undefined;
      if (model && !MODEL.test(model)) throw refused('the model id has characters a launch setting cannot carry');
      if (effortWord && !(CLAUDE_EFFORTS as readonly string[]).includes(effortWord)) throw refused(`${JSON.stringify(effortWord.slice(0, 20))} is not one of Claude Code's effort words (${CLAUDE_EFFORTS.join(', ')})`);
      const effort = effortWord as EffortLevel | undefined;
      const names = new Set<string>();
      for (const t of o.tools) {
        if (!NAME.test(t.name) || names.has(t.name)) throw refused(`the tool name ${JSON.stringify(t.name.slice(0, 64))} is not a unique plain name`);
        names.add(t.name);
      }
      this.toolNames = names; this.callTool = o.call;
      const { q, owned, initialization } = await this.open({ system: o.system, tools: o.tools, model, effort });
      await within(owned.identify({ process: (id: OwnedProcessIdentity) => { if (this.owned === owned) this._identity = id; } } as unknown as RuntimeSink), 'taking custody of its process');
      this.guard();
      if (!this._identity) throw refused('its process identity could not be read, so it could not be owned');

      // asked at once; each answer is checked in this order before anything of the owner's is sent
      const hooksControl = (q as unknown as { getHooksListing?: () => Promise<unknown> }).getHooksListing;
      const hooksAsked = typeof hooksControl === 'function' ? within(hooksControl.call(q), 'its hook listing') : Promise.reject(refused('this Claude SDK cannot ask Claude Code for its hooks, so none can be confirmed off'));
      const accountAsked = within(q.accountInfo(), 'its account');
      const usageAsked = within(q.getContextUsage({ detail: 'summary' }), 'its context');
      const serversAsked = within(q.mcpServerStatus(), 'its MCP servers');
      for (const asked of [hooksAsked, accountAsked, usageAsked, serversAsked] as Promise<unknown>[]) asked.catch(() => undefined);

      if (!Array.isArray(initialization.commands)) throw refused('Claude Code did not report its slash commands');
      if (initialization.commands.length) throw refused(`Claude Code loaded slash commands (${initialization.commands.slice(0, 6).map((c) => `/${String(c.name)}`).join(', ')})`);
      if (model && Array.isArray(initialization.models) && !initialization.models.some((m) => m.value === model || m.resolvedModel === model)) throw refused(`the model ${JSON.stringify(model)} is not in Claude Code's list`);
      const row = model ? initialization.models?.find((m) => m.value === model || m.resolvedModel === model) : undefined;
      if (effort && row?.supportedEffortLevels && !row.supportedEffortLevels.includes(effort)) throw refused(`the model ${JSON.stringify(model)} does not take the effort ${effort}`);

      const listing = await hooksAsked;
      try { verifyClaudePilotHooks(listing); } catch { throw refused('Claude Code\'s hook listing does not confirm that no hook of yours or your administrator\'s runs'); }
      this.guard();

      const account = await accountAsked;
      if (!account || typeof account !== 'object' || account.apiProvider !== 'firstParty') throw refused(`Claude Code is not on a Claude sign-in (${String(account?.apiProvider ?? 'no provider reported')})`);
      if (account.apiKeySource !== undefined && account.apiKeySource !== 'none') throw refused('Claude Code is signed in with an API key; the voice brain runs only on your Claude subscription');
      if (account.tokenSource !== undefined && account.tokenSource !== 'none') throw refused('Claude Code is signed in with a token from outside its own sign-in; the voice brain runs only on your Claude subscription');

      const usage = await usageAsked;
      if (!usage || !Array.isArray(usage.memoryFiles)) throw refused('Claude Code did not report its memory files');
      if (usage.memoryFiles.length) throw refused(`Claude Code loaded memory files (${usage.memoryFiles.length}), such as your CLAUDE.md`);
      try { verifyClaudeContextTools(usage, [], true); } catch { throw refused('Claude Code reports built-in tools for the voice brain'); }
      const mcpTools = Array.isArray(usage.mcpTools) ? usage.mcpTools : [];
      const strayTools = mcpTools.filter((t) => !(t && t.serverName === CLAUDE_VOICE_SERVER && (names.has(String(t.name)) || (String(t.name).startsWith(PREFIX) && names.has(String(t.name).slice(PREFIX.length))))));
      if (!Array.isArray(usage.mcpTools) || strayTools.length) throw refused(`Claude Code reports MCP tools that are not the voice brain's (${strayTools.slice(0, 6).map((t) => String(t?.name)).join(', ') || 'no list'})`);
      if ((usage.skills?.includedSkills ?? 0) > 0) throw refused('Claude Code loaded skills');
      if ((usage.slashCommands?.includedCommands ?? 0) > 0) throw refused('Claude Code loaded slash commands');
      if (typeof usage.model === 'string' && MODEL.test(usage.model)) this.reported.model = usage.model;
      this.guard();

      let servers = await serversAsked;
      // the in-process server is connected by the SDK at once; a moment more is allowed for it, never for another server
      for (let i = 0; i < 20 && Array.isArray(servers) && servers.some((s) => s.name === CLAUDE_VOICE_SERVER && s.status === 'pending'); i++) { await sleep(100); this.guard(); servers = await within(q.mcpServerStatus(), 'its MCP servers'); }
      if (!Array.isArray(servers)) throw refused('Claude Code did not list its MCP servers');
      const others = servers.filter((s) => s.name !== CLAUDE_VOICE_SERVER && s.status !== 'disabled');
      if (others.length) throw refused(`Claude Code runs MCP servers that are not the voice brain's (${others.slice(0, 6).map((s) => `${s.name} (${s.status})`).join(', ')})`);
      const mine = servers.find((s) => s.name === CLAUDE_VOICE_SERVER) as { status?: string; tools?: Array<{ name?: unknown }> } | undefined;
      if (!mine || mine.status !== 'connected') throw refused(`the voice brain's own tools were ${mine ? String(mine.status) : 'not loaded by Claude Code'}`);
      const listed = new Set((mine.tools ?? []).map((t) => String(t?.name ?? '')));
      if (listed.size !== names.size || [...names].some((n) => !listed.has(n))) throw refused('Claude Code lists the voice brain\'s tools other than they were given');
      this.guard();
      this.started = true;
    } catch (error) {
      await this.stop();
      throw error;
    } finally {
      this.starting = false;
    }
  }

  async ask(text: string, on: BrainAskHandlers, signal: AbortSignal): Promise<BrainAnswer> {
    if (!this.started || this.stopped || !this.q) throw coded('The voice brain is not running.', 'UNAVAILABLE');
    if (this.turns.some((t) => !t.aborted)) throw coded('The voice brain is still answering the previous request.', 'CONFLICT');
    // an interrupted turn is let finish (at most 5 s) before the next request is sent; its late events still go to it, since
    // Claude Code answers its messages in order, and the next turn's begin after its result
    const before = this.turns.at(-1);
    if (before) await Promise.race([before.ended, sleep(5000)]);
    if (signal.aborted) return { text: '' };
    if (!this.started || this.stopped) throw coded('The voice brain is not running.', 'UNAVAILABLE');
    const q = this.q;
    let finish!: Turn['finish'], end!: () => void;
    const result = new Promise<{ ok: true } | { ok: false; error: string }>((r) => { finish = r; });
    const ended = new Promise<void>((r) => { end = r; });
    const turn: Turn = { uuid: randomUUID(), text: '', on, aborted: false, done: false, streamed: new Set(), gap: false, ended, end: () => end(), finish: (r) => { if (turn.done) return; turn.done = true; finish(r); } };
    this.turns.push(turn);
    const interrupt = () => { void within(q.interrupt(), 'stopping the turn', 10_000).catch(() => undefined); };
    const onAbort = () => { if (turn.done) return; turn.aborted = true; interrupt(); turn.finish({ ok: true }); };
    signal.addEventListener('abort', onAbort, { once: true });
    const limitMs = this.opts.turnMs ?? 120_000;
    const limit = setTimeout(() => { turn.aborted = true; interrupt(); turn.finish({ ok: false, error: `The voice brain did not finish its reply within ${Math.round(limitMs / 1000)} seconds; the turn was stopped.` }); }, limitMs);
    try {
      this.queue.push({ type: 'user', message: { role: 'user', content: text }, parent_tool_use_id: null, session_id: '', uuid: turn.uuid } as SDKUserMessage);
      this.wake?.();
      const r = await result;
      if (!r.ok) throw coded(r.error, 'UNAVAILABLE');
      return { text: turn.text.trim() };
    } finally {
      clearTimeout(limit);
      signal.removeEventListener('abort', onAbort);
    }
  }

  /** Claude Code's own model list for this sign-in, from the answer it gives at its start: a call's launch with no tool, no
   * request sent, and the process ends with it. */
  async models(): Promise<RuntimeModel[]> {
    if (this.started || this.starting || this.stopped) throw coded('This voice brain was already used.', 'CONFLICT');
    this.starting = true;
    try {
      const { initialization } = await this.open({ system: 'No request is sent.', tools: [] });
      return claudeCatalog(Array.isArray(initialization.models) ? initialization.models : []);
    } finally {
      this.starting = false;
      await this.stop();
    }
  }

  /** Ends the process (the SDK's close first, then its job and handle) and removes the working folder. Safe at any time,
   * any number of times. */
  stop(): Promise<void> {
    this.stopped = true;
    if (!this.stopping) this.stopping = (async () => {
      for (const t of this.turns.splice(0)) { t.finish({ ok: true }); t.end(); }
      this.inputDone = true; this.wake?.();
      const q = this.q, owned = this.owned, child = this.child;
      try { q?.close(); } catch { /* closing what is already closed */ }
      if (owned && child) {
        let gone = child.exitCode !== null || child.signalCode !== null;
        const exited = owned.exited().then(() => { gone = true; }, () => { gone = true; });
        if (!gone) await Promise.race([exited, sleep(this.opts.stopGraceMs ?? 8000)]);
        if (!gone) { await owned.end().catch(() => undefined); await Promise.race([exited, sleep(5000)]); }
      }
      this.started = false;
      if (this.workDir) { try { fs.rmSync(this.workDir, { recursive: true, force: true, maxRetries: 3 }); } catch { /* left for the system's temporary-folder cleanup */ } }
    })();
    return this.stopping;
  }

  // ------------------------------------------------------------------ the process

  /** Starts the one Claude Code process with the brain's launch and waits for its own answer to it; nothing is sent. */
  private async open(o: { system: string; tools: readonly BrainTool[]; model?: string; effort?: EffortLevel }) {
    const env = this.opts.env ?? process.env;
    const found = (this.opts.find ?? ((e) => locateClaudeBrain(e)))(env);
    if (!found.binary) throw coded(found.missing.join(' ') || 'The Claude Code CLI was not found.', 'UNAVAILABLE');
    this.workDir = fs.mkdtempSync(path.join(this.opts.workRoot ?? os.tmpdir(), 'aos-voice-brain-'));
    const childEnv = claudeBrainEnv(env);
    this.guard();

    // its stderr is read and dropped (a pipe nobody reads would stall it); only an option of the brain's launch that a line
    // says it refused is taken from it (cli-checks.ts refusedOptions), so a build that refuses one at its start says which
    let launchArgs: readonly string[] = [];
    const refusedFlags = new Set<string>();
    const owned = ownedTransport(found.binary, () => childEnv, undefined, randomUUID(), (line) => { for (const f of refusedOptions(line, launchArgs)) refusedFlags.add(f); });
    this.owned = owned;
    const spawn: NonNullable<Options['spawnClaudeCodeProcess']> = (s) => {
      // a stop that came first (the SDK can spawn after query() returns: its deferred path) means no process at all (FIX1)
      if (this.stopped) throw coded('The voice brain was stopped while it was starting; Claude Code was not started.', 'CANCELLED');
      if (this.child) throw coded('The voice brain already has its Claude Code process; a second one is not started.', 'CONFLICT');
      launchArgs = s.args;
      const child = owned.spawn(s);
      this.child = child;
      child.once('close', (code, signal) => this.ended(code, signal));
      return child;
    };
    const { query } = await import('@anthropic-ai/claude-agent-sdk');
    this.guard();
    const server = await claudeVoiceServer(o.tools, (name, args) => this.answer(name, args));
    this.guard();
    const q = query({ prompt: this.input(), options: claudeBrainOptions({ system: o.system, tools: o.tools, model: o.model, effort: o.effort, cwd: this.workDir, executable: found.binary.path, server, spawn }) });
    this.q = q;
    void this.read(q);

    const initialization = await within(q.initializationResult(), 'its start').catch(async (error) => {
      if ((error as { code?: string }).code === 'CANCELLED') throw error;
      await sleep(100); // its last stderr line can come just after its exit
      if (refusedFlags.size) throw coded(`Claude Code could not start the voice brain: it refused ${[...refusedFlags].join(', ')}, which the voice brain needs. Nothing was sent to it.`, 'UNAVAILABLE');
      throw error;
    });
    this.guard();
    return { q, owned, initialization };
  }

  private guard(): void {
    if (this.stopped) throw coded('The voice brain was stopped while it was starting.', 'CANCELLED');
  }

  /** The SDK's input: each request as it is asked, until the brain stops. */
  private async *input(): AsyncGenerator<SDKUserMessage> {
    for (;;) {
      while (this.queue.length) yield this.queue.shift()!;
      if (this.inputDone) return;
      await new Promise<void>((r) => { this.wake = r; });
      this.wake = undefined;
    }
  }

  private async read(q: Query): Promise<void> {
    try { for await (const m of q) this.onMessage(m); }
    catch { /* the process ended or the brain was closed: said by ended() and stop() */ }
    finally { for (const t of this.turns.splice(0)) { t.finish({ ok: false, error: 'The voice brain stopped while answering.' }); t.end(); } }
  }

  /** The process closed: a turn in flight fails; an end nobody asked for stops the brain and is said through onExit. */
  private ended(code: number | null, signal: NodeJS.Signals | null): void {
    for (const t of this.turns.splice(0)) { t.finish({ ok: false, error: 'The voice brain stopped while answering.' }); t.end(); }
    if (this.stopped || !this.started) return;
    const how = code !== null ? `exit code ${code}` : signal ? `signal ${signal}` : 'no exit code';
    this.started = false;
    void this.stop();
    this.onExit?.(`The Claude voice brain ended by itself (${how}).`);
  }

  /** Something Claude Code reported that the brain was refused for: the turn fails with it and the brain ends. */
  private broken(why: string): void {
    const turn = this.turns[0];
    if (turn) turn.finish({ ok: false, error: `The Claude voice brain was stopped: ${why}.` });
    if (this.stopped) return;
    this.started = false;
    void this.stop();
    this.onExit?.(`The Claude voice brain was stopped: ${why}.`);
  }

  // ------------------------------------------------------------------ the conversation

  /** One tool call from the brain's own server: only a tool it was given, while a turn that was not cut short runs. */
  private async answer(name: string, args: unknown): Promise<{ text: string; isError?: boolean }> {
    const turn = this.answering && this.turns.includes(this.answering) ? this.answering : this.turns[0];
    const decline = (text: string) => { if (this.declined.length < 50) this.declined.push(name.slice(0, 80)); return { text, isError: true }; };
    if (!this.toolNames.has(name) || !this.callTool || !this.started || this.stopped || !turn) {
      // a turn's call to a name it was not given: the claim check (the planner's, ../claim-check.ts) is told nothing was done
      if (turn && !turn.aborted && !turn.done) try { turn.on.declined?.(name); } catch { /* the call's own handler */ }
      return decline(DECLINED);
    }
    if (turn.aborted || turn.done) return { text: CUT, isError: true };
    try { turn.on.tool(name); } catch { /* the call's own handler */ }
    try { return { text: String(await this.callTool(name, args)) }; }
    catch { return { text: 'The tool failed inside Lattice Aspect; nothing was changed.', isError: true }; }
  }

  private onMessage(m: any): void {
    if (!m || typeof m !== 'object') return;
    if (m.type === 'system') {
      if (m.subtype === 'init') { const why = this.initProblem(m); if (why) { this.broken(why); return; } if (typeof m.model === 'string' && MODEL.test(m.model)) this.reported.model = m.model; return; }
      if (typeof m.subtype === 'string' && /^hook_/.test(m.subtype)) { this.broken(`a hook ran (${String(m.hook_event ?? m.hook_name ?? m.subtype).slice(0, 60)})`); return; }
      return;
    }
    const turn = this.target(m);
    if (!turn) return;
    if (m.type === 'stream_event') {
      const e = m.event ?? {};
      if (e.type === 'message_start') turn.message = typeof e.message?.id === 'string' ? e.message.id : undefined;
      else if (e.type === 'content_block_start' && e.content_block?.type === 'text') { if (turn.text) turn.gap = true; }
      else if (e.type === 'content_block_delta' && e.delta?.type === 'text_delta' && typeof e.delta.text === 'string') { if (turn.message) turn.streamed.add(turn.message); this.add(turn, e.delta.text); }
      return;
    }
    if (m.type === 'assistant') {
      // a message whose text did not stream (a build without partial messages) is added whole
      const id = typeof m.message?.id === 'string' ? m.message.id : undefined;
      if (id && turn.streamed.has(id)) return;
      for (const b of Array.isArray(m.message?.content) ? m.message.content : []) if (b?.type === 'text' && typeof b.text === 'string') { if (turn.text) turn.gap = true; this.add(turn, b.text); }
      return;
    }
    if (m.type === 'result') {
      // a result ends every turn it names and every turn before the newest of them; one that names none ends the oldest.
      // It names every message its turn consumed (V1, 2026-11-20): one sent after a slow interrupt can be folded into the
      // stopped turn, and before, only user_message_uuid was read, so a folded request waited for its time limit
      const named = stamped(m);
      const at = Math.max(-1, ...named.map((u) => this.turns.findIndex((t) => t.uuid === u)));
      for (const t of this.turns.splice(0, at >= 0 ? at + 1 : 1)) {
        if (t.aborted || (m.subtype === 'success' && !m.is_error)) t.finish({ ok: true });
        else t.finish({ ok: false, error: `Claude could not answer (${refusalExcerpt(typeof m.result === 'string' ? m.result : Array.isArray(m.errors) ? m.errors[0] : undefined) || String(m.subtype ?? 'no reason given')}).` });
        t.end();
      }
      if (this.answering && !this.turns.includes(this.answering)) this.answering = undefined;
    }
  }

  /**
   * The turn a frame belongs to (V1, 2026-11-20). Claude Code stamps a reply's frames with the messages it answers when that
   * changes (user_message_uuid and user_message_uuids: every message a merged or folded turn consumed, the newest last, as
   * the Agent SDK documents; the managed adapter reads the same list). A stamped frame moves the reply to the newest turn it
   * names, so a request folded into, or merged with, a stopped turn gets its own words; an unstamped frame goes where the
   * last stamp pointed, else to the oldest turn, as before. Nothing is guessed: a frame no stamp ties to a later turn stays
   * with the oldest (a stopped turn drops it).
   */
  private target(m: any): Turn | undefined {
    if (this.answering && !this.turns.includes(this.answering)) this.answering = undefined;
    const named = stamped(m);
    if (named.length) { const t = this.turns.filter((x) => named.includes(x.uuid)).at(-1); if (t) this.answering = t; }
    return this.answering ?? this.turns[0];
  }

  /** What the init message at a turn's start says that the brain was not started with, or undefined. */
  private initProblem(m: any): string | undefined {
    if (m.apiKeySource !== undefined && m.apiKeySource !== 'none') return 'Claude Code reported an API key in use, not your Claude subscription';
    const tools = Array.isArray(m.tools) ? m.tools.map(String) : [];
    const foreign = tools.filter((t: string) => !(t.startsWith(PREFIX) && this.toolNames.has(t.slice(PREFIX.length))));
    if (foreign.length) return `Claude Code reported tools that are not the voice brain's (${foreign.slice(0, 6).join(', ')})`;
    const servers = Array.isArray(m.mcp_servers) ? m.mcp_servers : [];
    const stray = servers.filter((s: any) => s?.name !== CLAUDE_VOICE_SERVER && s?.status !== 'disabled');
    if (stray.length) return `Claude Code reported MCP servers that are not the voice brain's (${stray.slice(0, 6).map((s: any) => String(s?.name)).join(', ')})`;
    const plugins = Array.isArray(m.plugins) ? m.plugins : [];
    const owner = plugins.filter((p: any) => !(p?.path === 'builtin' || (typeof p?.source === 'string' && p.source.endsWith('@builtin'))));
    if (owner.length) return `Claude Code loaded plugins that are not its own (${owner.slice(0, 6).map((p: any) => String(p?.name)).join(', ')})`;
    if (Array.isArray(m.slash_commands) && m.slash_commands.length) return 'Claude Code loaded slash commands';
    if (Array.isArray(m.skills) && m.skills.length) return 'Claude Code loaded skills';
    return undefined;
  }

  private add(turn: Turn, delta: string): void {
    if (!delta || turn.aborted || turn.done) return;
    if (turn.gap) { if (!/\s$/.test(turn.text) && !/^\s/.test(delta)) delta = ` ${delta}`; turn.gap = false; }
    turn.text += delta;
    try { turn.on.text(delta); } catch { /* the call's own handler */ }
  }
}

/** The Claude runtime as a call's brain (brain/registry.ts). */
export function claudeBrainRuntime(opts: ClaudeBrainOptions = {}): BrainRuntime {
  return {
    id: 'claude',
    locate: (env, find) => ({ missing: (opts.find ?? ((e) => locateClaudeBrain(e, find)))(env).missing }),
    create: () => new ClaudeBrain(opts),
    models: () => new ClaudeBrain(opts).models(),
  };
}
