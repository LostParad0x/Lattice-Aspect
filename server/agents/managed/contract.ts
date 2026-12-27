import type { z } from 'zod';
import type { UserMcpDefinition } from './mcp-servers.js';
import type { VaultNoteWriter } from '../../vault/direct-writes.js';
import type { VersionReport } from './runtime-versions.js';
import type { TurnSignal } from '../../../shared/limits.js';
import type { PictureNote } from '../../../shared/picture-note.js';
import type { OpenCodeProbeCustody } from './opencode-probe-runtime.js';
import type { ContextManifest, EffectivePolicy, ManagedConfig, ManagedEvent, RequestParts, RuntimeAnswer, RuntimeQuestion, RuntimeModel, RuntimeStage, OwnedProcessIdentity, RuntimeCleanupCause, RuntimeTree } from '../../../shared/unified.js';

export interface RuntimeSpec {
  /** Only managed OpenCode preflight can reserve a disposable isolation-check job on this send. */
  openCodeProbeCustody?: OpenCodeProbeCustody;
  osId: string; nativeId?: string; nativeIdentityReserved?: true; actionId: string; cwd: string; config: ManagedConfig;
  generation?: string;
  text: string; context?: ContextManifest; images?: string[];
  /** The conversation's own title, for a turn that starts a new native session (lean deliveries, 2026-11-13): Claude Code
   * otherwise asks a model to make one up from the first message (claude.ts passes it as the SDK's `title`). */
  title?: string;
  /** Claude only (2026-11-13, cli-defaults.ts): with no effort chosen (config.effort unset), the owner's own Claude Code
   * effort level for this model, which the turn gives Claude Code as its own effortLevel setting so it runs where the model
   * takes it, as his CLI would. Never set beside config.effort; never an effort the owner did not set. Other runtimes read
   * their own CLI's default themselves when no effort is passed. */
  defaultEffort?: string;
  /** Kept processes (2026-11-20, kept-processes.ts): how many more this conversation, and the app in all, may keep, read when
   * the agent asks for something that would be kept (a Claude background shell); a turn whose room is gone has it refused
   * with a sentence the agent sees. Absent (a test's own spec): no limit is checked here. */
  keptRoom?: () => { conversation: number; all: number };
  /** Attachment folders this agent may read, read only (2026-11-07, ManagedSession.attachmentRoots): merged into Claude's
   * path policy and Codex's Project Restricted read list; never writable. */
  attachmentRoots?: string[];
  /** Attached images that also go as native images where the runtime takes them (Claude; Codex when its model reports
   * image input), within the four-image cap; a runtime that takes none ignores them (the paths are in the text). */
  attachmentImages?: Array<{ path: string; type: 'image/png' | 'image/jpeg' | 'image/webp' }>;
  /** Attached pictures left out of attachmentImages (2026-11-23): larger than the 5 MB a picture may be, or past the
   * four-picture cap. Only Local · Strata reads it, to say so in its conversation; their paths are in the text as always. */
  attachmentImagesLeft?: Array<{ name: string; bytes: number; reason: 'size' | 'count' }>;
  protectedRoots?: string[];
  /** The protected folders a search or a listing never walks into (third review of 2026-11-10): those that hold the owner's
   * secrets or private data (the data folder, its backups, the provider sign-ins, the vault...), by their real paths, each
   * with what it is for the refusal to name. Not the app's code or runtime folders, in which nothing is secret: they stay in
   * protectedRoots, against work and writes. Absent (a test's own spec): protectedRoots, unnamed. */
  searchProtected?: ReadonlyArray<{ path: string; what: string }>;
  contextServer?: { command: string; args: string[]; env?: Record<string, string> };
  /** Tools Agentic OS itself answers during this turn (2026-10-11): the Orchestrator's actions and the network request.
   * Claude gets them as an in-process MCP server, Codex as dynamic tools on a new thread. Every call is decided by the
   * service against the caller's own scope; nothing in a call's arguments can name another caller or widen it. */
  hostTools?: HostTools;
  /** The tool bridge (turn-tools.ts, 2026-11-10): how a runtime with no channel of its own reaches hostTools. A stdio MCP
   * server the runtime starts for this session, set only on a turn that has host tools and a runtime that takes it
   * (takesToolBridge). Its environment holds the session's secret: hand it to the runtime's MCP launcher, never log it. */
  toolBridge?: ToolBridge;
  /** Direct reading of the vault folder (owner, 2026-11-10), set only while the trust model lets this agent read the whole
   * vault (TrustService.readsWholeVault) and the vault tools are on. A runtime that reads files itself may then read the
   * notes there (Grok: its two Read denies for that folder left out, with Read denies kept for the vault's .obsidian,
   * .git and .trash folders and for files that look like credentials); its Edit denies and protectedRoots stay as they
   * are unless vaultWrite is set too. Without vaultWrite Gemini is not handed the folder (antigravity.ts). */
  vaultRead?: { path: string };
  /**
   * Direct writing of the vault's notes (the owner, 2026-11-10), set only while TrustService.writesVaultDirectly holds for this agent at this turn (Trusted approvals and a
   * grant to change every part of the vault), the vault tools are on and its history store is there; vaultRead is then
   * set too. The runtime's own tools may then change notes there: .md, .markdown and .txt files, never .obsidian, .git,
   * .trash, a dot-folder, a file that is not a note or a credential-like name (path-policy.ts vaultPlace), and never the
   * app's other protected folders. What changed is listed for the owner after the turn (vault/direct-writes.ts). write:
   * the vault's one write for a runtime whose file tools the app runs itself (Local Strata), so its version is kept at once.
   */
  vaultWrite?: { path: string; writer?: VaultNoteWriter };
  /** Network for this turn (2026-10-11): whether a standing grant covers it (network 'ask'), and the live grant checks
   * and grant creation behind per-request approvals. */
  network?: RuntimeNetwork;
  /** Claude (2026-10-13), Local · Hermes and Local · Strata (2026-11-11): the definitions of the MCP servers named in
   * config.mcp (and, for Strata, config.mcpRead), read from the user's own configuration for this turn and never kept
   * (Claude's file; for Hermes and Strata the Claude, Codex or Gemini file that lists the name, mcp-servers.ts
   * ownerMcpDefinitions and local-mcp-servers.ts strataMcpDefinitions). Their environment, arguments and headers are
   * secrets: hand them to the runtime, never log them. Codex reads its own configuration; config.mcp says which stay on. */
  mcpServers?: Record<string, UserMcpDefinition>;
  /**
   * The MCP servers this turn holds to reading (upgrade plan 4b.5), by name: the tools the owner marked as reading for each,
   * possibly none. The service sets it from the trust model's decision at the turn's start, beside config.mcp (the servers
   * it reads and acts through, "every server" already read out into names) and config.mcpRead (these servers' names).
   * Claude refuses any other tool of such a server before the call runs; Codex switches on only these tools (enabled_tools;
   * none marked, the server stays off); Gemini allows only these (mcp(server/tool)), and its other tools ask, which headless
   * mode refuses. Local · Hermes is handed named servers at Read and act only (it cannot be held to reading); Local · Strata
   * in Standard Local at either level, Agentic OS its client (local-mcp.ts). No other runtime is handed named servers.
   */
  mcpReadTools?: Record<string, string[]>;
  /** Local · Strata (2026-11-11, local-mcp.ts): the named servers whose definitions could not be read for this turn, with
   * why. The turn goes on without them and says so; mcpServers holds the others' definitions, and mcpReadTools the tools
   * marked as reading for every server handed (a Review agent is offered only those, at either level). */
  mcpMissing?: Record<string, string>;
  /** Local · Strata (review of 2026-11-11): told of each call of a server's tool that its level, its role or Codex's tool
   * switches refused before anything was sent, for the record of refused calls (trust/service.ts agentCallRefused). */
  mcpRefused?: (r: { server: string; tool: string; level: 'read' | 'act'; reason: string }) => void;
  /** Claude only (Connections, upgrade plan 4b.2): narrows the user's own skills handed over for this turn to those on for
   * this agent; absent, all of them. */
  userSkills?: (names: string[]) => string[];
  /**
   * The MCP servers this turn leaves out because nothing is listening at their local address (mcp-reach.ts; service.ts
   * turnReach), by name and address as shown. They are already gone from config.mcp, config.mcpRead and mcpServers, so a
   * runtime the app hands its servers to (Claude, Local) never sees them. Codex, which starts the servers of its own
   * configuration, switches these off for this turn alone (codex.ts), a Trusted Codex included, and counts them as
   * expected to be absent, never as a mismatch and never as a tool the agent has.
   */
  mcpLeftOut?: Array<{ name: string; endpoint: string }>;
}
/** The runtime's start waited on its MCP servers (mcp-reach package, 2026-11-13): when (from and to, Date.now() values) and
 * the servers that held it, each with how long its own start took and whether it failed, for the turn's stage times
 * (shared/timing.ts mcpWaitWords). beside (2026-11-14): a listing that ran beside the turn and held nothing, 'asked' when it
 * was asked and 'listed' when it came, said on the stage times without counting as a wait. 'left' and 'late' (2026-11-16,
 * a Trusted Claude turn with tool search): the servers its message did not wait for, named when it went in (from), then
 * each as it came up, ms after the message (failed: anything but connected; pending: still connecting when the watch gave
 * up), never counted as a wait either. */
export interface McpWait { from: number; to: number; servers: Array<{ name: string; ms: number; failed?: boolean; pending?: boolean }>; beside?: 'asked' | 'listed' | 'left' | 'late' }
/** input: the tool's arguments as a zod (v4) object; Claude receives its shape, Codex its JSON schema. */
export interface HostToolSpec { name: string; description: string; input: z.ZodObject }
/** folder: the session's own folder in the app's data folder, where a runtime that takes MCP servers from files only
 * (Gemini) writes the bridge's file for one turn, in a folder of that turn removed when it ends. */
export interface ToolBridge { name: string; command: string; args: string[]; env: Record<string, string>; folder: string }
/**
 * A picture one of the app's tools returned (2026-11-23, tool-pictures.ts): the bytes, read and checked by the tool from a
 * folder the app itself names, handed to the runtime the way it takes pictures. `file` stays on this side (a Local · Strata
 * conversation re-reads it for a later request); no runtime is ever given the path through this.
 */
export interface ToolPicture { name: string; mimeType: 'image/png' | 'image/jpeg' | 'image/webp'; data: string; bytes: number; width?: number; height?: number; file: { path: string; root: string } }
export interface HostToolResult { text: string; success: boolean; pictures?: ToolPicture[] }
export interface HostTools {
  specs: HostToolSpec[];
  /** Validates the input against its schema and decides; never throws (an error comes back as a failed result). A result may
   * carry pictures (2026-11-23); with none it is exactly what it was. */
  call(name: string, input: unknown, ctx: { callId: string; nativeTurnId?: string }): Promise<HostToolResult>;
}
export type GrantScope = 'action' | 'task' | 'run' | 'agent';
export interface RuntimeNetwork {
  /** A standing grant covers this whole turn (network 'ask'): the runtime starts with network on. */
  granted: boolean; grantId?: string;
  /** Live: whether a standing grant covers a request now (host when known), recording its use. */
  covered(detail: { host?: string; tool: string }): boolean;
  /** The scopes the user may grant from this turn (a task only inside a task, a run only inside a run). */
  scopes: GrantScope[];
  /** Records the user's grant for a scope beyond this one action (audited, revocable). */
  grant(scope: GrantScope, detail: { host?: string; tool: string; reason?: string }): void;
}
export interface RuntimeControl {
  id: string; nativeTurnId: string; itemId: string; kind: 'approval' | 'input'; title: string;
  args: unknown; detail: string; scope: string; questions: RuntimeQuestion[];
  /** The detail in its parts, for display only (shared/unified.ts RequestParts); detail stays whole beside it. */
  parts?: RequestParts;
  decisions: Array<RuntimeAnswer['decision']>; signal?: AbortSignal;
  respond(answer: RuntimeAnswer): Promise<'sent' | 'resolved'>;
}
/**
 * How a runtime's process was started (spawn package, 2026-11-13; runtime-starter.ts), told with its identity (process):
 * for the turn's stage record (one word, shared/timing.ts) and its activity. Observation only: nothing decides on it.
 */
export interface RuntimeStart {
  /** 'starter': created by Agentic OS's starter (the job broker), so the app was not held while it started; 'spawn': Node's
   * spawn, which holds the app while the process is created (the setting or the environment value off, a runtime the
   * starter does not serve, or a start the starter could not make). */
  via: 'starter' | 'spawn';
  /** One plain line for the turn's activity: when it was started by spawn because the starter could not make it, or, started
   * by the starter, when Windows refused to take kill-on-close off its job (runtime-starter.ts KILL_ON_CLOSE_LINE). */
  note?: string;
  /** For a runtime the starter started: told each time the starter stops while it runs. 'back', a new starter took it back
   * (nothing changes for it); 'lost', none could yet, so Agentic OS no longer holds what it starts in a Windows job, and ends
   * or watches the agent by its exact identity (runtime-starter.ts orphaned) until a later starter takes it back, which is
   * told as 'back'; 'ended', it had ended by the time a new starter took it back (third review, 4). */
  onStarter?(listener: (what: StarterNews) => void): void;
}
/** What became of a starter's runtime when the starter stopped (RuntimeStart.onStarter). */
export type StarterNews = 'back' | 'lost' | 'ended';
/** What the turn's activity says when the starter stops while its runtime runs and a new one takes it back. */
export const STARTER_BACK_LINE = 'Lattice Aspect’s starter stopped while this agent ran and was started again; the agent kept running, and Stop and the rest work as before.';
/** What the turn's activity says when the starter stops while its runtime runs and none can take it back. */
export const STARTER_LOST_LINE = 'Lattice Aspect’s starter stopped while this agent ran and could not be started again. The agent keeps running, but what it starts is no longer held in a Windows job.';
/** What the turn's activity says when the starter stops and the agent had ended by the time a new one took it back. */
export const STARTER_ENDED_LINE = 'Lattice Aspect’s starter stopped while it held this agent, and the agent had ended by the time a new starter took it back.';
/** The turn's line for each. */
export function starterLine(what: StarterNews): string { return what === 'back' ? STARTER_BACK_LINE : what === 'lost' ? STARTER_LOST_LINE : STARTER_ENDED_LINE; }

export interface RuntimeSink {
  process?(identity: OwnedProcessIdentity, start?: RuntimeStart): void;
  /** Persist uncertainty before a provider can allocate a native session identity. */
  identityPending?(): void;
  /** Exact thread/start rejection, before any creation acknowledgement or input. Not a timeout/reset. */
  identityNotCreated?(): void;
  /** Release an exact native identity that never received input (the provider keeps no history for it).
   * Returns true only when nothing was ever submitted to it; the caller may then create a new one. */
  identityAbandoned?(nativeId: string): boolean;
  /** submission-begun is the synchronous authority gate immediately before the actual input
   * write/yield. A thrown error forbids input. No await or side effect may separate it from input. */
  stage?(stage: RuntimeStage): void;
  /** Await fresh repository evidence immediately before the synchronous submission gate. */
  beforeSubmit?(): Promise<void>;
  /**
   * A runtime started ahead of a send (package C, 2026-11-13) waits here, where its adapter calls it, instead of at
   * beforeSubmit: before the step that does more than read. Codex: before thread/start or thread/resume, which begin its
   * startup prewarm of the model connection. Local · Strata: before the text-dependent fitting of its window. Only the
   * service's warm start provides it; a turn started at its send never sees it, and an adapter calls it only when present.
   */
  beforeSession?(): Promise<void>;
  /** hostTools: Codex, a thread it started with these of the app's tools as dynamic tools (ManagedSession.binding.hostTools). */
  identified?(nativeId: string, provenance?: { parentThreadId?: string; forkedFromId?: string; nativeIdentityReserved?: true; hostTools?: string[] }): void;
  binding(nativeId: string, policy: EffectivePolicy): void;
  acknowledged(nativeTurnId: string): void;
  event(event: Omit<ManagedEvent, 'seq' | 'id' | 'sessionId' | 'actionId' | 'generation' | 'observedAt'>): void;
  /** The adapter observed a completed assistant message item; its preceding text events are already queued. */
  messageCompleted?(itemId?: string): void;
  request(request: RuntimeControl): void;
  resolved(requestId: string, receipt: string): void;
  raw?(record: unknown, method?: string): void;
  /** The version the turn's runtime reported, once its checks passed (runtime-versions.ts reportRuntimeVersion): the
   * service records it and says so in the conversation on the first turn on a version. Never stops the turn. */
  runtimeVersion?(report: VersionReport): void;
  /** A moment of the runtime's own start, for the turn's stage times (send speed, 2026-11-12; shared/timing.ts):
   * 'initialized' once it has answered its initialization. Observation only: it never stops or delays the turn. */
  stamp?(stage: 'initialized'): void;
  /** Its start waited on its MCP servers (McpWait): for the turn's stage times only. Observation: it never stops or delays
   * the turn, and a start that did not wait does not call it. */
  mcpWait?(wait: McpWait): void;
  /** What became of the pictures attached to this turn's message (2026-11-23, shared/picture-note.ts): the service writes
   * it under the message once the input went. Observation only: it never stops or delays the turn. */
  pictures?(note: PictureNote): void;
}
export interface RuntimeHandle {
  generation: string;
  /** signal: what the runtime itself reported about how its turn ended (an error code, an HTTP status, its own words), as
   * it reported it (limit-signals.ts); the service recognises a limit from it (shared/limits.ts). Never interpreted here. */
  done: Promise<{ state: 'finished' | 'interrupted' | 'failed' | 'unknown'; error?: string; signal?: TurnSignal; inputNotSubmitted?: true }>;
  /**
   * Ask the turn to stop. cooperative (the pause's cancel level, upgrade plan 1.2): only the request the provider itself
   * offers. The adapter ends no process for it, now or after a wait; whether the turn stops is observed through `done`.
   * A runtime that has no such request says so with cooperativeStop false and refuses a cooperative interrupt.
   */
  interrupt(opts?: { cooperative?: boolean }): Promise<string>;
  /** False when stopping this runtime's turn means ending its process: it has no interrupt of its own. Absent: it has one. */
  cooperativeStop?: boolean;
  close(): Promise<void>;
  exited?: Promise<void>;
  cleanupCause?(): RuntimeCleanupCause;
  /** Explicit user recovery only. Terminates exact owned handles, never a persisted numeric PID. */
  endOwned?(): Promise<void>;
  /** Job-backed process ownership of this generation (runtime-job.ts): what was ended and what still blocks exit. */
  tree?(): RuntimeTree | undefined;
  /** End one exact recorded process of this generation (user decision); helperOnly limits it to Codex file helpers. */
  endMember?(member: { pid: number; createdAt: string; executable: string }, helperOnly: boolean): Promise<string>;
  /** The commands the agent gave, as it gave them, for what it deliberately left running this turn when its runtime says so
   * (Claude's background shells, 2026-11-20): the name of a kept process (kept-processes.ts). */
  leftRunning?(): string[];
  /** True when this turn executes in the out-of-process `lattice-runtime-host` and can survive a planned `restartDetach()`. */
  isHosted?(): boolean;
}
export interface RuntimeAdapter {
  id: string;
  models?(cwd: string): Promise<RuntimeModel[]>;
  observe?(spec: { cwd: string; nativeId: string; actionId?: string; nativeTurnId?: string }): Promise<{ acknowledged: boolean; execution: 'finished' | 'failed' | 'interrupted' | 'unknown'; detail: string }>;
  /** A synchronous throw is ambiguous unless it is RuntimeNotStarted. Once a child may exist,
   * return a handle and report failure through done, or leave durable custody unresolved. */
  start(spec: RuntimeSpec, sink: RuntimeSink): RuntimeHandle;
  /** Checked before starting the turn (Herdr H5). OpenCode's disposable check has its own job under the send's custody.
   * A throw refuses the turn before input. The send can show a progress line when a check actually waits. */
  preflight?(spec: RuntimeSpec, progress?: (text: string, topic?: 'opencode-storage') => void): Promise<void>;
}

export class RuntimeNotStarted extends Error {
  readonly noRuntimeEffects = true;
  constructor(message: string, readonly code = 'PROVIDER_REFUSED') { super(message); }
}
/** Only wrap checks that cannot spawn, allocate native identity or submit input. */
export function beforeRuntime<T>(check: () => T): T {
  try { return check(); } catch (error) { throw new RuntimeNotStarted((error as Error).message, (error as { code?: string }).code); }
}
