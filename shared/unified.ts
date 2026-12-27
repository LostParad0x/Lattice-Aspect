import type { AgentToolGrant } from './tools.js';
import type { LocalSubRuntimeState } from './local-runtimes.js';
import type { MessageAttachments } from './attachments.js';
import type { LimitFinding } from './limits.js';
import type { SendTiming } from './timing.js';
import type { CliDefaults } from './cli-defaults.js';
import type { ComponentReplyRef, ComponentView } from './components.js';
/** Versioned OS identities; native provider IDs and presentation keys are never interchangeable. */
export const UNIFIED_VERSION = 1;
export type Backend = 'claude' | 'codex' | 'antigravity' | 'grok' | 'cursor' | 'opencode' | 'local';
export type ExecutionState = 'idle' | 'starting' | 'running' | 'awaiting-approval' | 'awaiting-input' | 'interrupt-requested' | 'interrupted' | 'finished' | 'failed' | 'unknown';
export type DeliveryState = 'pending' | 'transmitting' | 'acknowledged' | 'unknown' | 'failed' | 'cancelled' | 'held';
export type RuntimeStage = 'preparing' | 'preflight' | 'ready' | 'submission-begun' | 'acknowledged' | 'terminal';
export type SupportState = 'documented' | 'fixture-tested' | 'live-verified' | 'unsupported' | 'unavailable';
export interface CapabilityEvidence { state: SupportState; version: string; scope: string; observedAt: string; detail: string }
export interface OwnedProcessIdentity { pid: number; createdAt: string; executable: string }
/** helper-cleanup: the runtime exited cooperatively after Agentic OS ended this generation's abandoned Codex file
 * helpers (runtime-job.ts); every ended process is named in the record's tree. */
export type RuntimeCleanupCause = 'cooperative' | 'helper-cleanup' | 'forced' | 'timed-out' | 'unexpected' | 'unknown';
/** One process of a runtime generation, attributed through that runtime's own Windows job (2026-10-10). */
export interface RuntimeTreeProcess {
  pid: number; createdAt: string; executable?: string; role: 'fs-helper' | 'mxc-launcher' | 'other';
  appContainer?: boolean | null; parentAlive?: boolean | null; reason?: string;
  ended?: { at: string; by: 'agentic-os' | 'user'; result: string };
}
/** job: whether this generation ran in its own job ('attached'); helpers: what Agentic OS ended after the turn;
 * blockers: what still holds the runtime open, each with the reason it was not ended automatically. */
export interface RuntimeTree {
  job: 'attached' | 'unavailable'; helpers?: RuntimeTreeProcess[]; blockers?: RuntimeTreeProcess[]; checkedAt?: string;
  /** Herdr H1 (2026-11-06): the job as its runtime exited. live: members still running, an unreadable one included
   * (0 = job empty); survivors: who they were. Absent when the job could not be read. A process that explicitly broke
   * away is invisible to the job, so empty means "job empty", never "nothing left". Older builds ignore this field
   * (they validate job, helpers, blockers and checkedAt only). */
  atExit?: { live: number; at: string; survivors?: RuntimeTreeProcess[] };
  /** A forced end ended this generation's whole job in one call (second review of the spawn package, B2), not only its
   * runtime: what custody's note may say. Older builds ignore this field. */
  endedJob?: boolean;
}
export interface CustodyRecord {
  origin?: 'legacy' | 'recovery';
  /** A writer from outside a restored snapshot. The recovery id keeps it separate from the restored session. */
  recoverySessionId?: string;
  version: 1; sessionId: string; actionId: string; provider: Backend; nativeId?: string; nativeIdentityReserved?: true; cwd: string; generation: string;
  /** What the runtime may do in its folder (2026-10-10). Writers are fenced against every other writer in an overlapping
   * folder; a review-only runtime cannot write, so it never holds a folder. Absent on older records: treated as a writer. */
  access?: 'read' | 'write';
  revision: number; createdAt: string; updatedAt: string; submitted: boolean;
  state: 'reserved' | 'owned' | 'cleanup-pending' | 'released' | 'attested';
  processes: Array<OwnedProcessIdentity & { observed: 'same' | 'gone' | 'reused' | 'inaccessible'; observedAt: string }>;
  descendants: 'not-submitted' | 'runtime-cleanup' | 'unresolved' | 'user-attested';
  turn?: { state: 'finished' | 'failed' | 'interrupted' | 'unknown'; error?: string; inputNotSubmitted?: true };
  cleanupCause?: RuntimeCleanupCause;
  detail?: string; attestation?: { source: 'user'; note: string; at: string; scope: string; acceptedUncertainty: true };
  ending?: { key: string; at: string; state: 'requested' | 'completed' | 'unconfirmed' };
  detachedAtQuit?: { at: string; boot: string; generation: string; actionId: string; scope: string; source: 'user' };
  /** Exact broker job of a disposable OpenCode safety check awaiting proof of exit. */
  openCodeProbe?: string;
  /** Exact process ownership of this generation (RuntimeTree): absent on records written before 2026-10-10. */
  tree?: RuntimeTree;
  /** Custody mechanism that owned this record's process (`'rust-broker'` when `LATTICE_NATIVE_PROVIDER_BROKER=on`; absent = legacy `runtimeJobs`). */
  custodyBackend?: 'rust-broker' | 'runtime-jobs';
  /**
   * A runtime started ahead of a send (the warm runtime, package C, 2026-11-13): reserved under the action id the send that
   * uses it will be recorded with, before that send exists, with access 'read' (it has had no input, so it cannot write)
   * and the session's settled record it replaced (prior), which is put back when it ends unused. Cleared when the send that
   * adopts it is submitted. A record whose action is in the ledger with this generation is that action's, as any other.
   */
  warm?: { at: string; prior?: CustodyRecord };
}
/** effortNotes: the runtime's own words for an effort (Codex's catalog: 0.167.0 says Ultra is "Maximum reasoning with automatic
 * task delegation", subagents), shown beside it where an effort is chosen. */
export interface RuntimeModel { id: string; label: string; efforts: string[]; images: boolean; effortNotes?: Record<string, string>;
  /** Claude (2026-11-13): the runtime's own names that resolve to this row ("opus", "default"), so a setting that names one
   * is matched to it (shared/cli-defaults.ts). */
  aliases?: string[];
  /** Local · Strata: the servers that list this model, in their configured order, so a pick can name the one it runs on. */
  endpoints?: string[];
  /** The row the runtime's own model list marks as the one it uses when none is named (Grok's "(default)", Cursor's
   * "(current)", 2026-11-13); the service reads it into the catalog's defaults. */
  cliDefault?: true }
/** An effort as the picker shows it: with the runtime's own note when it gave one. */
export const effortChoice = (model: Pick<RuntimeModel, 'effortNotes'> | undefined, effort: string): string => { const note = model?.effortNotes?.[effort]; return note ? `${effort} · ${note}` : effort; };
/** Which account a managed runtime runs on, as the person chose it in the app (server/agents/managed/account-routes.ts). */
export interface AccountChoice { id: string; label: string; note: string; available: boolean; reason?: string }
export interface AccountRouteState {
  provider: 'claude' | 'codex'; current: { id: string | null; label: string; fixed: boolean } | null; choices: AccountChoice[]; note?: string;
  /** Claude Code evidence for the subscription chooser and an already chooser-owned route; never raw status output. */
  claudeSubscription?: { state: 'ready' | 'not-checked' | 'missing' | 'signed-out' | 'unknown' | 'unsupported-plan' | 'not-subscription'; /** Kept for callers from before the chooser became plan-agnostic; never an authorization input. */ requestedPlan?: 'Claude Max' | 'Claude Pro' | 'Claude Ultra'; /** A sanitized display-only value from Claude Code, not a plan name selected by Lattice Aspect. */ reportedPlan?: string; unrecognizedPlanLabel?: string; reason: string };
}
/** A next step is offered only for its exact activation refusal. An absent step never grants access. */
export type RuntimeSetupStep = 'program-missing' | 'checking' | 'account-choice';

export interface RuntimeCatalog { version: string; observedAt: string; models: RuntimeModel[]; capabilities: Record<string, CapabilityEvidence>; unavailable?: string;
  /** Why the catalog is unavailable when the page needs a distinct recovery action before it can offer account choices. */
  unavailableKind?: 'program-missing';
  /** Local only (WP11b, 2026-11-04, shared/local-runtimes.ts): each sub-runtime's state, so New agent can offer Strata and
   * Hermes and say why one cannot start. Its models are the ones whose id carries its prefix. */
  subRuntimes?: LocalSubRuntimeState[];
  /** The owner's own CLI defaults for this runtime (2026-11-13, shared/cli-defaults.ts): what a new agent's form starts on. */
  defaults?: CliDefaults }
export interface ManagedConfig {
  model: string;
  effort?: string;
  policy: 'review' | 'workspace';
  /** Filesystem access mode (shared/access.ts): 'restricted' confines reads and writes to the folder where the runtime
   * can enforce it; absent = the runtime's default (Claude restricted, Codex standard). */
  access?: 'standard' | 'restricted';
  /** Development tools a Codex Project Restricted runtime may use (access contract 2, 2026-10-10): 'node' adds the
   * detected Node.js installation as a read-only location; 'git' adds read-only Git inspection run by Agentic OS on the
   * host for the work folder only. Absent = none (project-only, as chosen under contract 1). */
  tools?: Array<'node' | 'git'>;
  /** The access contract this configuration was chosen under (shared/access.ts ACCESS_CONTRACT). A build that does
   * not know it refuses to run the session rather than guess. Absent = contract 1 (or 0 when access is absent). */
  accessContract?: number;
  /** Explicit trust in the selected runtime's built-in tools. Never a global profile edit. */
  trustRuntime: boolean;
  /** Unified permissions (2026-10-11, shared/access.ts, access contract 3). The working role (policy stays the enforced
   * write ability: review and coordinate never write; edit and test write in the folder). Absent: from policy. */
  role?: 'review' | 'edit' | 'test' | 'coordinate';
  /** Network for its tools and commands: off, ask when needed (scoped grants), on. Absent: off (as chosen before). */
  network?: 'off' | 'ask' | 'on';
  /** Destinations its network use is limited to, only where the runtime can enforce it (Claude's web tools). */
  domains?: string[];
  /** Approved working locations beyond its folder (exact absolute folders), read only or read and write, as enforced. */
  locations?: Array<{ path: string; write: boolean }>;
  /** What needs a human confirmation (shared/access.ts Approvals). Absent: Claude asks for every edit; Codex runs its
   * sandboxed commands (exactly as before 2026-10-11). */
  approvals?: 'ask' | 'scoped' | 'trusted';
  /** MCP servers from the user's own Claude or Codex configuration this agent may use, by name (access contract 4,
   * 2026-10-13), reading and acting. Absent: none (every MCP server of the user's stays off for it, as before). "*" alone
   * (upgrade plan 4b.5, access contract 7): every server its runtime's configuration lists, now and later. */
  mcp?: string[];
  /** MCP servers this agent may use only to read (upgrade plan 4b.5, 2026-11-11, access contract 7): handed to it with only
   * the tools the owner marked as reading (Connections; a tool nobody marked acts, and stays off). A name is in mcp or
   * here, never both. Absent: none. */
  mcpRead?: string[];
  /** Extra native tool groups this agent may use (access contract 5, 2026-10-30, shared/tools.ts): subagents, skills,
   * plugins, browser use and the rest, each switched on by the user for this agent. Absent: none, as before. */
  grants?: AgentToolGrant[];
  /** Local only (WP11b, 2026-11-04, shared/local-runtimes.ts): which sub-runtime runs it, Strata (absent: every Local agent
   * made before) or Hermes (`hermes acp`). It must agree with the model prefix and the filesystem mode, and never changes
   * on an existing agent. */
  localRuntime?: 'strata' | 'hermes';
  /** Local · Strata only (WP11c, 2026-11-04, server/local/endpoints.ts): which named model server it talks to, by id;
   * absent = the first endpoint (every Local agent made before). */
  localEndpoint?: string;
  /** Local · Strata in Standard Local only (2026-11-11, shared/strata-tools.ts): the longest one of its commands may run, in
   * minutes; 0: no ceiling; absent: Agentic OS's own 30. The model names each command's own limit within it. */
  commandMinutes?: number;
}
export interface ContextRef { kind: 'file' | 'note' | 'task'; root?: string; path?: string; id?: string; reason: string }
export interface ContextEntry extends ContextRef { version: string; characters: number; submittedCharacters: number; truncated: boolean }
export interface ContextManifest {
  id: string; sessionId?: string; version: 1 | 2; createdAt: string; cwd: string; entries: ContextEntry[];
  instructionsHash: string; submittedHash: string; characters: number; estimatedTokens: number;
  runtimeLoaded: 'partial' | 'unknown'; changedFrom?: string; text: string; textHash?: string;
  /** The context pack (upgrade plan 2.2): notes nobody picked, which since 2026-11-13 (lean deliveries) reach the agent's
   * first message as a list it reads from with its tools, not whole (server/agents/managed/context-pack.ts packReference). */
  pack?: true;
}
export interface EffectivePolicy {
  requested: ManagedConfig['policy']; version: string; runtime: Record<string, unknown>;
  enforcement: string[]; limitations: string[]; observedAt: string; verified: SupportState;
}
/** Permission identifiers are opaque in Swarm receipts. No account, endpoint or conversation content. */
export type SwarmPermissionScope = Pick<ManagedConfig, 'role' | 'policy' | 'access' | 'localRuntime' | 'network' | 'approvals'
  | 'locations' | 'domains' | 'tools' | 'mcp' | 'mcpRead' | 'grants'>;
export interface ManagedSession {
  id: string; key: string; version: 1; provider: Backend; title: string; projectId?: string; cwd: string;
  /** Persistent agent identity linking multiple independent sessions (R5(b), 2026-12-07). Absent on legacy single-session records. */
  agentId?: string;
  /** Source session id this independent session was started from, when started via "Start second session" (R5(b)). */
  parentSessionId?: string;
  createdBy: 'user'; kind: 'managed'; binding: { nativeId?: string; nativeIdentityRequired?: boolean; nativeIdentityReserved?: true; generation?: string; parentThreadId?: string; forkedFromId?: string; executor: 'owned-process'; writer: 'os' | 'unknown';
    /** Empty native threads that never received input and were replaced (audit; newest last, at most 10). */
    abandonedNativeIds?: string[];
    /** Codex (2026-11-10): the app's own tools its native thread was started with as dynamic tools, which Codex keeps with
     * the thread. Absent: a thread started before this was recorded; resumed, it gets the app's tools through the tool
     * bridge (server/agents/managed/turn-tools.ts codexBridgeTools). */
    hostTools?: string[];
    /** Local · Hermes (review of 2026-11-11): one of the owner's MCP servers was handed to this conversation at some turn.
     * Hermes keeps a resumed conversation's servers when it is sent an empty list, so every later turn of it is handed at
     * least the tool bridge (server/agents/managed/service.ts hermesHeldMcp). Absent: none ever was. */
    ownerMcp?: true };
  recovery?: { actionId: string; source: 'provider' | 'user'; verdict: string; at: string; historyVersion?: string };
  exitConfirmedFor?: string;
  /** Saved in the same mutation as an owner edit, only for runs already using this participant. */
  swarmApproval?: { sessionId: string; runIds: string[]; revision: number; scope: SwarmPermissionScope };
  config: ManagedConfig; configVersion: number; effective?: EffectivePolicy; context?: ContextManifest;
  /** The model and reasoning level picked in its chat while a reply was going (2026-12-23): taken on before its next reply.
   * effort absent: the model's own default. Absent: nothing waits. */
  nextModel?: { model: string; effort?: string; localEndpoint?: string };
  /** Why the model picked for the next reply was not used (2026-12-23), until the person sends or picks again. */
  modelNote?: string;
  connection: 'disconnected' | 'connecting' | 'connected' | 'failed'; execution: ExecutionState;
  activeAction?: string; nativeTurnId?: string; outcome: 'unreviewed' | 'accepted' | 'needs-work';
  createdAt: string; updatedAt: string; archivedAt?: string; error?: string;
  /** Attachment folders this agent may read, read only (2026-11-07, server/attachments): its own conversation's folder and
   * each room's whose attachments were delivered to it. The user's act of attaching is the grant: it is not one of the
   * approved locations (config.locations), never counts against their limit and never asks to widen. Read by Claude's
   * path policy and Codex's Project Restricted profile; the runtimes that read anywhere need no grant. */
  attachmentRoots?: string[];
  /** Lean deliveries (2026-11-13): the last time its runtime reported shortening its own history (Claude's and Codex's
   * compaction, the turns Local · Strata's window fitting left out), so what it was told before may no longer be in what
   * its model reads (server/orchestration/lean.ts). Absent: none reported. */
  compactedAt?: string;
  /** Who else holds the native session now (wave 5 P1, 2026-11-05): derived on every read, never stored. Absent when only
   * Agentic OS has it. */
  heldBy?: HeldBy;
  /** Display only. The current turn has emitted its own text before delivery acknowledgement. */
  streamingReply?: true;
}
/**
 * One session, two front ends (wave 5 P1, 2026-11-05, docs/NATIVE-AGENTS-EXPERIMENTS.md): a managed agent's native
 * session as another front end holds it. Claude: from Claude Code's live-session registry (names and pids only), the
 * Claude app's index and its desktop-released marker. Codex: from the thread's newest turn_context. While the app holds
 * a session its own permissions apply, not this agent's.
 */
export interface HeldBy {
  /** claude-app: the Claude desktop app; claude-code: another Claude Code process; codex-app / codex-other: a Codex front end. */
  holder: 'claude-app' | 'claude-code' | 'codex-app' | 'codex-other';
  /** holding: a process of that front end has it now. open: handed over and not released, no process at this moment.
   * released: archived or deleted in the app (or never adopted), so Agentic OS may take it back. */
  state: 'holding' | 'open' | 'released';
  /** True while Agentic OS refuses to run a turn of its own in this session. */
  blocksSend: boolean;
  /** One short line for the header and the Agents row. */
  label: string;
  detail: string;
  pid?: number;
  /** The permissions the other front end ran with, as it recorded them (Codex: turn_context). */
  permissions?: string;
  /** When Agentic OS handed it over. */
  since?: string;
  released?: { reason: 'archive' | 'delete' | 'not-adopted' | 'marker'; at?: string; transcriptGone: boolean };
  /** For take-back's warning: the history size now, what the app added since the hand-over, and Agentic OS's own copy. */
  takeBack?: { transcriptBytes: number; addedBytes: number; copyBytes: number; copyAt: string };
  checkedAt: string;
}
export interface ManagedAction {
  id: string; key: string; digest: string; sessionId: string; kind: 'send' | 'interrupt' | 'answer';
  delivery: DeliveryState; generation?: string; nativeTurnId?: string; createdAt: string; updatedAt: string;
  text?: string; contextId?: string; error?: string; dispatchId?: string;
  stage?: RuntimeStage; failureCode?: string;
  images?: Array<{ root: string; path: string; hash: string; copy: string }>;
  /** Files the user attached (2026-11-07): the conversation whose folder holds them ('room' for a room delivery) and
   * what each one is. Delivered as the framed attachments block after the text, never written into it. */
  attachments?: MessageAttachments;
  config?: ManagedConfig; policyVersion?: number;
  contextManifest?: Omit<ContextManifest, 'text'>; contextSubmitted?: boolean;
  evidence?: { before: RepositoryEvidence; after?: RepositoryEvidence };
  custody?: CustodyRecord; terminalResult?: { state: 'finished' | 'failed' | 'interrupted' | 'unknown'; error?: string };
  /** When the owner restored this held send's text into the draft (2026-11-11): from then on it is not retried in place. */
  restoredAt?: string;
  /** The limit this turn stopped at, when one was recognised from what its runtime reported or the app's usage reading
   * (upgrade plan addition A, shared/limits.ts), and where the task was handed on from here. Absent: none recognised. */
  limit?: LimitFinding;
  /** What the turn is part of (2026-10-11): its team, task and Team Run; network grants for a task or run cover it. */
  scope?: { teamId?: string; taskId?: string; runId?: string };
  /** The network grant that covered this turn (network "ask"), if any. */
  networkGrant?: string;
  /** A saved input intent whose corresponding managed message journal record still needs reconciliation. */
  messageEventPending?: { provenance: 'user' | 'handoff' | 'room' | 'aura' | 'agent-review' | 'swarm' };
  messageOrigin?: 'user' | 'handoff' | 'room' | 'aura' | 'agent-review' | 'swarm';
  /** When each stage of this send happened, in milliseconds after createdAt (shared/timing.ts; send speed, 2026-11-12). */
  timing?: SendTiming;
  /** A check before input refused this turn after its runtime had started (send speed, 2026-11-12): nothing reached the
   * runtime, and its custody was released as never submitted. A held send of the owner's with it may be retried. */
  refusedBeforeInput?: true;
  /** Lean deliveries (2026-11-13): the vault line the conversation holds once this send is acknowledged (read, write or
   * none, and a hash of its words), how many turns ago it was said in full, when and in which native session. A later
   * turn says it again only when it changes or cannot be assumed held (server/agents/managed/service.ts vaultLines). */
  vaultLine?: { kind: 'read' | 'write' | 'none'; hash: string; since: number; at: string; native?: string };
  /** The person's reply to an interactive component this message carries (2026-11-25, shared/components.ts): set only by
   * ManagedSessions.replyComponent. The message is still the person's own (provenance user). */
  reply?: ComponentReplyRef;
  /** Last runtime-host journal sequence already applied to this action's events, so restart reattach replays strictly after it without duplicates. */
  hostLastSeq?: number;
}
export interface RepositoryEvidence {
  observedAt: string; root: string; tree?: string; head?: string; branch?: string; dirty?: number;
  files: Array<{ path: string; status: string; hash: string; strength?: 'content' | 'metadata' | 'path'; omission?: string }>; truncated?: boolean; unavailable?: string;
  strength?: 'content' | 'qualified'; omittedFiles?: number;
}
export interface RuntimeQuestion { id: string; question: string; options: string[]; multiple?: boolean; /** May be left empty (an MCP form's non-required field). */ optional?: boolean }
/**
 * A request's detail in its parts (2026-12-01, after the second real turn of the agent-work experience drew the app's notes
 * inside a command's block): about, the agent's own description of what it is doing; command, exactly what would run; notes,
 * the app's own lines about it (the network setting, that it runs without a sandbox), each a line of its own. Display only:
 * the request's detail keeps the whole text for readers that do not know the parts, and no decision is made on them.
 */
export interface RequestParts { about?: string; command?: string; notes?: string[];
  /** A file tool's request (2026-12-01, after the third real turn drew an Edit's arguments as raw JSON): the file's whole
   * path; its change as old and new text (an Edit's one, a MultiEdit's each; all: replace_all), or the content a Write
   * writes (a NotebookEdit's new cell source); cut when the adapter or the service left part of a text out. */
  file?: string; changes?: RequestChange[]; content?: string; cut?: true }
/** One replacement a file tool would make: the old text, the new text, and whether every occurrence is replaced. */
export interface RequestChange { old: string; new: string; all?: true }
export interface PendingRequest {
  id: string; sessionId: string; actionId: string; nativeId: string; nativeTurnId: string; itemId: string;
  generation: string; argsDigest: string; policyVersion: number; binding: string;
  /** Written by builds before 2026-11-25, when the app gave a request 15 minutes; never set or read since (a request waits
   * until it is answered, cancelled or its turn ends). */
  expiresAt?: string;
  kind: 'approval' | 'input'; title: string; detail: string; scope: string; questions: RuntimeQuestion[];
  /** The detail in its parts, when the runtime gave them (RequestParts); a card prefers them and falls back to detail. */
  parts?: RequestParts;
  decisions: Array<RuntimeDecision>;
  state: 'pending' | 'responding' | 'sent' | 'resolved' | 'expired' | 'cancelled' | 'unknown';
  receipt?: string; createdAt: string;
  response?: RuntimeAnswer;
  /** Display-only projection; the complete immutable archive remains authoritative. */
  historyProjection?: { originalBytes: number };
}
export interface ManagedEvent {
  /** Read projection only. The journal keeps messages beyond a restored database. */
  outsideRestore?: true;
  seq: number; id: string; sessionId: string; actionId?: string; generation: string;
  sourceId?: string; nativeTurnId?: string; itemId?: string; parentId?: string;
  kind: 'user' | 'text' | 'tool' | 'change' | 'request' | 'state' | 'usage' | 'diagnostic' | 'gap';
  at?: string; observedAt: string; text: string; detail?: Record<string, unknown>;
}
export interface ManagedState {
  /** Half-open journal sequence ranges outside this restored branch, including earlier restores. */
  retainedRanges?: [number, number][];
  version: 1; sessions: ManagedSession[]; actions: ManagedAction[]; requests: PendingRequest[]; events: ManagedEvent[]; nextSeq: number; cursors?: Record<string, { last: number; trimmedThrough: number }> }
export const emptyManaged = (): ManagedState => ({ version: 1, sessions: [], actions: [], requests: [], events: [], nextSeq: 1 });
/**
 * A send held because its repository could not be looked at before its turn (nothing was sent) that the owner can put back
 * in its agent's queue with Retry (review of 2026-11-11): only one he sent himself. The outbox's, a room's, Aura's or an
 * Orchestrator's send is not retried in place, since what waited for its reply no longer does: its text is restored and
 * sent again instead. Nor one whose text was restored into the draft (restoredAt), or, given the conversation's other
 * actions, one that a newer send of the same text replaced: the same message would go out twice.
 */
export function retryableHold(a: Pick<ManagedAction, 'id' | 'kind' | 'delivery' | 'failureCode' | 'generation' | 'dispatchId' | 'messageOrigin' | 'key' | 'restoredAt' | 'sessionId' | 'createdAt' | 'text'> & Partial<Pick<ManagedAction, 'refusedBeforeInput'>>, others?: ReadonlyArray<Pick<ManagedAction, 'id' | 'kind' | 'sessionId' | 'createdAt' | 'text'>>): boolean {
  // a runtime reserved for it (a generation) counts as sent unless its check before input refused it (send speed,
  // 2026-11-12: the repository is looked at beside the runtime's start, so a hold can come after that start)
  if (!(a.kind === 'send' && a.delivery === 'held' && a.failureCode === 'EVIDENCE_UNAVAILABLE' && (!a.generation || a.refusedBeforeInput === true) && !a.dispatchId && (a.messageOrigin ?? 'user') === 'user' && !/^(room|orch-msg):/.test(a.key) && !a.restoredAt)) return false;
  const text = a.text?.trim();
  return !others?.some(o => o.id !== a.id && o.kind === 'send' && o.sessionId === a.sessionId && o.createdAt > a.createdAt && !!text && o.text?.trim() === text);
}
/** allow-task, allow-run and allow-agent (2026-10-11): approve a network request and keep it granted for the task, the
 * Team Run or this agent (a standing grant, audited and revocable), so it is not asked again within that scope. */
export type RuntimeDecision = 'allow-once' | 'allow-turn' | 'allow-task' | 'allow-run' | 'allow-agent' | 'deny' | 'cancel' | 'answer';
export const RUNTIME_DECISIONS: RuntimeDecision[] = ['allow-once', 'allow-turn', 'allow-task', 'allow-run', 'allow-agent', 'deny', 'cancel', 'answer'];
export interface RuntimeAnswer { decision: RuntimeDecision; answers?: Record<string, string[]> }
export interface ManagedSnapshot { session: ManagedSession; actions: ManagedAction[]; requests: PendingRequest[]; events: ManagedEvent[]; cursor: number; reset: boolean; hasMore: boolean; custody?: CustodyRecord; custodyUnavailable?: string; custodyRecoveryAvailable?: boolean; availability?: string; maintenanceWarning?: string; ownedRuntimeAvailable?: boolean; shuttingDown?: boolean;
  /** Its runtime started ahead of a send (package C, 2026-11-13): starting, or ready to take the message. Absent: none. */
  warm?: 'starting' | 'ready';
  /** What its turns left running and Agentic OS keeps (2026-11-20, KeptProcess). Absent: none. */
  kept?: KeptProcess[];
  /** Its interactive components (2026-11-25, shared/components.ts): every open one and the newest 60 others, oldest first,
   * each with its delivery derived on read. componentsTotal: how many it has in all (the list route pages them). This
   * build's service always sends both; they are optional for a snapshot made by hand (a page test's) or by an older service. */
  components?: ComponentView[]; componentsTotal?: number;
  /** Its oldest messages are kept in its saved history only, no longer in `events` (2026-12-23). A first event above 1 does
   * not say so: the numbers are counted across every conversation. */
  earlier?: true }
/**
 * A process a turn left running at its normal end, kept by Agentic OS (the owner, 2026-11-20;
 * server/agents/managed/kept-processes.ts): held in that turn's own Windows job (a Local · Strata command's job for one it
 * ran), so the app can end its whole tree; named by the command the agent gave when its runtime says it (a Claude
 * background shell, a Strata command), else by its programs; separate from every later turn's job; holding no folder.
 * state 'unproven': after a restart or a lost job, one of its processes could not be proven ended; that one holds its folder
 * until the owner confirms it, as an unidentified leftover's custody does.
 */
export interface KeptProcess {
  version: 1; id: string; sessionId: string; actionId: string; generation: string; provider: Backend;
  /** The conversation's title when it was kept. */
  agent: string; cwd: string;
  /** The commands the agent gave for what it left running, as it gave them (cut at 400 characters), when its runtime says. */
  commands: string[];
  /** The job keys it is held under (runtime-job.ts). */
  keys: string[];
  /** Its live processes by exact identity, refreshed at each look (at most 16); live counts every one, unreadable included. */
  processes: OwnedProcessIdentity[]; live: number;
  /** startedAt: its oldest process's creation; keptAt: its turn's end; checkedAt: the last look; boot: the service start that kept it. */
  startedAt: string; keptAt: string; checkedAt: string; boot: string;
  state: 'kept' | 'unproven';
  /** Why it is unproven, or what the last Stop could not do. */
  note?: string;
}
/** GET /managed/kept: every kept process, the limits, what was ended lately and why (in memory), and a ledger that cannot be read. */
export interface KeptProcessesView { processes: KeptProcess[]; limits: { perConversation: number; inAll: number }; recent: Array<{ at: string; sessionId?: string; text: string }>; unavailable?: string }
