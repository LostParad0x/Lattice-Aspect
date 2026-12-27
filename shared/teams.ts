import { z } from 'zod/v3';
import type { Backend, ManagedConfig, RuntimeTreeProcess } from './unified.js';
import { effectiveAccess, effectiveApprovals, runsTrusted, type AccessMode, type AccessSummary, type NetworkMode } from './access.js';
import { HANDLE_RE } from './rooms.js';
import { crewNames, runtimeLabel } from './identity.js';
import { localRuntimeOf } from './local-runtimes.js';
import { appToolsChannel } from './runtime-contract.js';
import type { TeamWatcher } from './watchers.js';

/**
 * Team Workspaces (docs/TEAM-WORKSPACE.md): project-bound work shared by several managed agents. A team is data
 * (objective, roster, conversations, tasks, decisions, artifacts, activity), never a layout and never a permission:
 * each agent's turn is one ordinary managed send with that agent's own model, policy, approvals and custody.
 */

export const TEAM_LIMITS = {
  teams: 100, participants: 12, conversations: 12, tasks: 300, decisions: 100, contextRefs: 20, activity: 1000,
  actions: 600, name: 120, objective: 4000, role: 60, title: 200, detail: 6000, criteria: 12, criterion: 400,
  dependencies: 12, links: 60, briefChars: 7000, blockChars: 24000, actionsPerReply: 8,
} as const;

/** Who can be on a team (2026-11-06, the owner: "setup to add Grok, and Local.. the largest problem I wanted to solve
 * was my different agents being able to talk and interact with each other"): every managed runtime. A teammate's turn is
 * one ordinary managed send through its own adapter, so a room message reaches each the same way. */
export const TEAM_RUNTIMES: readonly Backend[] = ['codex', 'claude', 'antigravity', 'grok', 'opencode', 'local'];
/**
 * Who may lead (upgrade plan 3.3, 2026-11-11; until then Claude and Codex only): an Orchestrator acts only through Agentic
 * OS's own tools, so a conversation may lead when its runtime, in its mode, reaches them (shared/runtime-contract.ts
 * appToolsChannel): Claude and Codex through their own channel, Local · Strata because Agentic OS runs its every tool call,
 * Grok, Local · Hermes, Gemini (either mode) and Cursor through the tool bridge (every runtime since 2026-11-20).
 * undefined: it may. The fallback below names a runtime added later until its adapter hands it the tools.
 */
export function leadProblem(provider: Backend, config?: Partial<Pick<ManagedConfig, 'localRuntime' | 'access'>>): string | undefined {
  if (appToolsChannel(provider, config)) return undefined;
  return `${runtimeLabel(provider)} cannot lead: Lattice Aspect's tools, the only way an Orchestrator acts, do not reach it.`;
}
/** The runtimes that can lead: every teammate runtime, in every mode (2026-11-20). */
export const ORCHESTRATOR_RUNTIMES: readonly Backend[] = ['claude', 'codex', 'antigravity', 'grok', 'opencode', 'local'];
/** The working role a new Orchestrator conversation takes: Coordinate where the runtime has it, Review on the runtimes that
 * have only Review and Edit. Whether that keeps it from writing project files depends on the runtime and, since 2026-11-12,
 * on Trusted, which gives every tool in any role (leadWrites). */
export const leadRole = (provider: Backend): 'coordinate' | 'review' => (provider === 'claude' || provider === 'codex' || provider === 'opencode' ? 'coordinate' : 'review');
/**
 * What keeps an Orchestrator of this runtime, in the mode and approvals chosen, from writing project files (review of
 * package 3.3, 2026-11-11), in one line for the Add Orchestrator form. Where Agentic OS holds it (Claude, Codex, Local ·
 * Strata, Grok, Gemini in Project Restricted, Cursor below Trusted) it says so; where the runtime's own mode or the owner's
 * own rules decide (Local · Hermes, Gemini in Standard Local), it says what actually holds and whose it is. Cursor below
 * Trusted also says what stands between its calls and Agentic OS's tools (appToolsAsk). Set to Trusted in Standard Local (the owner, 2026-11-12: every tool in
 * every role, shared/access.ts runsTrusted), nothing keeps it from writing, and the line says so. undefined: this runtime
 * cannot lead in that mode (leadProblem). Through Agentic OS's tools no Orchestrator changes its own permissions or scope or
 * answers approvals, whatever its runtime: the team service decides each call.
 */
export function leadWrites(provider: Backend, config?: Partial<Pick<ManagedConfig, 'localRuntime' | 'access' | 'approvals'>>): string | undefined {
  if (leadProblem(provider, config)) return undefined;
  if (config && runsTrusted(provider, config)) return `Set to Trusted, it has every tool of its runtime in its ${leadRole(provider) === 'coordinate' ? 'Coordinate' : 'Review'} role (${provider === 'claude' ? 'PowerShell, Bash, Edit and Write' : provider === 'codex' ? 'Codex\'s own full access' : provider === 'grok' ? 'its default mode, nothing refused for its role' : provider === 'antigravity' ? 'its Edit role\'s mode, no plan mode' : provider === 'local' && localRuntimeOf(config) !== 'hermes' ? 'its write tools, run_command and every tool of its MCP servers' : 'its edits answered as its Edit role\'s are'}), so it can write project files: the role says what it is asked to do, not what it may use.`;
  if (provider === 'claude') return 'It writes no project files: Lattice Aspect gives its Coordinate role no tool that writes.';
  if (provider === 'codex') return 'It writes no project files: Lattice Aspect runs its Coordinate role in Codex\'s read-only sandbox.';
  if (provider === 'opencode') return effectiveApprovals('opencode', config ?? {}) === 'scoped' ? 'It writes no project files without asking: only complete file requests inside its private workspace are approved once; other OpenCode requests wait for the owner.' : 'It writes no project files without asking: each root-session OpenCode request waits for the owner. Native actions OpenCode does not ask about cannot be mediated.';
  if (provider === 'grok') return 'It writes no project files: Grok runs in its plan mode, and Lattice Aspect refuses every request it sends but reading and searching (and calls to Lattice Aspect\'s own tools).';
  if (provider === 'local' && localRuntimeOf(config) !== 'hermes') return 'It writes no project files: Lattice Aspect runs its every tool call, and offers none that writes in Review.';
  if (provider === 'local') return 'Local · Hermes runs in its own Default mode: Lattice Aspect refuses every edit it asks about, but its commands ask only when your Hermes approvals setting asks, so a command it runs without asking acts as you and can write project files.';
  if (provider === 'antigravity') return effectiveAccess('antigravity', { access: config?.access }) === 'standard' ? 'In Standard Local, Gemini follows your own Gemini rules here: whatever they allow runs without asking (writing too, if they allow it), and anything else is refused.' : 'It writes no project files. In Project Restricted, Gemini\'s edits ask first, so they\'re refused, and its rules block commands.';
  if (provider === 'cursor') return 'Cursor (removed)';
  return undefined;
}
/** The runtimes an Orchestrator may create subordinates on: every teammate runtime, because a subordinate takes its task
 * as an ordinary room assignment and answers with the agentic-os-actions block in its reply (text every adapter
 * carries). Each runtime's own rules still hold (Grok, Cursor and Local review or edit, never test), and the envelope
 * bounds the result: a runtime that cannot be confined to its folder or kept offline is beyond a narrower envelope. */
export const DELEGATE_RUNTIMES: readonly Backend[] = TEAM_RUNTIMES;
/** Older delegation scopes retain this value when edited. New subordinate creation uses DELEGATE_RUNTIMES. */
export const SAVED_DELEGATE_RUNTIMES: readonly Backend[] = [...DELEGATE_RUNTIMES, 'cursor'];

/** The one line a team card shows for what this runtime cannot do inside a team (none for Claude and Codex). */
export function teamRuntimeLimit(provider: Backend, config?: Partial<Pick<ManagedConfig, 'localRuntime' | 'access'>>): string | undefined {
  // Gemini has two modes since 2026-11-08 (Nebula Standard Local): its line follows the one the teammate runs in.
  // what it says of leading follows leadProblem (upgrade plan 3.3): those that reach Agentic OS's tools through the tool
  // bridge may lead, which a real turn has not yet shown working
  if (provider === 'antigravity') return config?.access === 'standard'
    ? 'Gemini in Standard Local runs as you with no sandbox (your own agy settings, tools and MCP servers); it cannot ask for approvals, so anything its rules do not allow is refused (or runs unasked under Trusted); no mid-step interrupt; may lead through the tool bridge (not yet seen in a real turn).'
    : 'Gemini in Project Restricted has no shell or web tools and no MCP server but Lattice Aspect\'s own tool bridge, and refuses anything needing approval; no mid-step interrupt; may lead through the tool bridge (not yet seen in a real turn).';
  if (provider === 'grok') return 'Grok runs in Standard Local only on Windows (not confined to its folder); its edits and commands wait for your approval; reviews or edits, no tests; may lead through the tool bridge (not yet seen in a real turn).';
  if (provider === 'cursor') return 'Cursor (removed)';
  if (provider === 'opencode') return 'OpenCode runs only in a private Standard Local room with Network On: its native tools act as the local account and are not confined. Its root-session permissions use one-time owner answers; Trusted may also allow actions through the owner’s native configuration. It is refused before a remote-shared project run is created.';
  if (provider === 'local') return localRuntimeOf(config) === 'hermes'
    ? 'Local · Hermes runs as you in Standard Local with its own tools and network, not confined by Lattice Aspect; reviews or edits, no tests; may lead through the tool bridge (not yet seen in a real turn).'
    : config?.access === 'standard'
      ? 'Local · Strata in Standard Local has Lattice Aspect\'s file tools and, in a role that writes or set to Trusted (any role), its command tool (commands run as you, unconfined, each asking first unless Trusted); fetch_page with its network On; the MCP servers named for it, Lattice Aspect being their client; reviews, edits or tests; may lead (Lattice Aspect runs its every tool call).'
      : 'Local · Strata in Project Restricted has only Lattice Aspect\'s file tools in its folder and no shell (fetch_page with its network On), so it reviews or edits and never runs tests; may lead (Lattice Aspect runs its every tool call).';
  return undefined;
}

export type TaskKind = 'implement' | 'review' | 'verify' | 'general';
export const TASK_KINDS: TaskKind[] = ['implement', 'review', 'verify', 'general'];
export type TaskStatus = 'proposed' | 'todo' | 'in-progress' | 'review' | 'blocked' | 'paused' | 'done' | 'cancelled';
export const TASK_STATUSES: TaskStatus[] = ['proposed', 'todo', 'in-progress', 'review', 'blocked', 'paused', 'done', 'cancelled'];
export const TASK_STATUS_LABEL: Record<TaskStatus, string> = { proposed: 'Proposed', todo: 'To do', 'in-progress': 'In progress', review: 'Awaiting review', blocked: 'Blocked', paused: 'Paused', done: 'Done', cancelled: 'Cancelled' };
/** A dependency is satisfied once its work is finished (done) or handed in for review. */
export const DEPENDENCY_MET: TaskStatus[] = ['done', 'review'];

export interface CollabFinding { severity?: 'high' | 'medium' | 'low' | 'info'; file?: string; line?: number; text: string }
export interface CollabTest { command: string; result: string }

/** projectId: the project a file path belongs to, stamped when the team moves to another project (absent: the team's). */
export interface TaskLink { kind: 'file' | 'change' | 'test' | 'finding' | 'message'; label: string; path?: string; roomId?: string; seq?: number; by?: string; at: string; detail?: string; severity?: string; projectId?: string }

/** Who created a task, and who let it onto the board when an agent proposed it. */
export interface TaskProvenance { by: 'user' | 'agent'; participantId?: string; roomId?: string; seq?: number; actionId?: string; approvedBy?: 'user' | 'team-run' | 'orchestrator'; at: string }

export interface TeamTask {
  id: string; teamId: string; number: number; title: string; detail: string; acceptance: string[]; kind: TaskKind;
  ownerId?: string; status: TaskStatus; priority: number; dependsOn: string[]; roomId: string;
  provenance: TaskProvenance; links: TaskLink[];
  result?: { summary: string; by: string; at: string; seq?: number; outcome: 'complete' | 'changes-requested' | 'blocked' | 'reply' };
  /** The latest review feedback on this task, carried into its next assignment. */
  feedback?: { by: string; at: string; seq?: number; note?: string; findings: CollabFinding[] };
  handoff?: { by: string; at: string; seq?: number; note?: string };
  /** Assignments admitted so far. */
  rounds: number;
  /** Why it is blocked or paused. */
  reason?: string;
  /** The delivery whose reply made it ready, and that chain's depth (Team Run loop limit). */
  readyCause?: { deliveryId?: string; depth: number; via?: { participantId: string; seq: number; action: string } };
  /** Assignments the current Team Run admitted for this task (its round limit). */
  runRounds?: { runId: string; count: number };
  /** Bringing the owner's worktree changes into the project after the work is done (2026-10-10). */
  integration?: TaskIntegration;
  /** Every integration into the project for this task, exactly as written, newest last (kept when the task reopens). */
  integrationHistory?: IntegrationRecord[];
  /** Issues this task works on (Issues and Releases, 2026-11-19): the issue's stable id is the link, the key is for display.
   * Additive and optional: nothing in the team service reads it, so dependencies and completion are as they were. */
  issues?: Array<{ issueId: string; projectId: string; key: string; at: string }>;
  createdAt: string; updatedAt: string;
}

/** An editing teammate's own git worktree: where its runtime works, the snapshot it started from, and what changed. */
export interface TeamWorkRoot {
  path: string; cwd: string; branch: string; base: string; baseAt: string;
  /** The latest scan of its changes since base (bounded unified diff), and the delivery it was taken after. */
  changes?: { files: Array<{ path: string; status: 'added' | 'modified' | 'deleted'; binary?: boolean; adds?: number; dels?: number }>; diff: string; truncated: boolean; at: string; after?: string };
  /** A refresh brings the project's integrated changes into the worktree before dependent work. */
  refresh?: { state: 'needed' | 'running' | 'failed'; reason: string; at: string; detail?: string };
  lastRefresh?: { at: string; files: number; conflicts: number };
  /** Which turns changed which files here (repository-relative), from each turn's own before/after evidence; a turn
   * without a task has no taskId. Integration manifests use it to tell a task's work from leftovers (2026-10-10). */
  attribution?: Record<string, Array<{ taskId?: string; deliveryId: string; at: string; outsideWatcher?: true }>>;
}
/**
 * Integration states (2026-10-10, selective integration): pending (a manifest is being prepared, or an approved
 * selection waits to run), review (the manifest waits for your decisions), running, integrated, partial (the task's
 * own changes are in the project; other changes in the worktree wait for your decision there), conflict, nothing,
 * failed, skipped (left in the worktree).
 */
export type IntegrationState = 'pending' | 'review' | 'running' | 'integrated' | 'partial' | 'conflict' | 'nothing' | 'failed' | 'skipped';
/** Why a change is in a task's manifest: seen in this task's own turns, only reported by the agent, made for another of
 * its tasks, or found in the worktree with no task behind it (e.g. a probe file from a conversation turn). */
export type ChangeAssociation = 'task' | 'reported' | 'other-task' | 'unexpected';
export type ChangeDecision = 'include' | 'exclude' | 'review';
export const CHANGE_ASSOCIATION_LABEL: Record<ChangeAssociation, string> = { task: 'Made for this task', reported: 'Reported only', 'other-task': 'Another task', unexpected: 'Unexpected' };
export interface ManifestEntry {
  path: string; from?: string; status: 'added' | 'modified' | 'deleted' | 'renamed';
  kind: 'text' | 'binary' | 'link' | 'submodule' | 'other';
  /** Content identity (git blob ids) at the worktree's base and in the worktree now: a decision holds for these bytes only. */
  base: string | null; after: string | null; adds?: number; dels?: number;
  association: ChangeAssociation;
  /** Where the association comes from (turns of this task, the report, other tasks, turns without a task). */
  evidence: string[];
  otherTasks?: string[];
  /** The project's file differs from the worktree's starting point: integration merges three ways. */
  projectChanged?: boolean;
  /** Never integrated by Agentic OS, and why (links, protected or credentials-like paths, outside the project…). */
  unsafe?: string;
  decision: ChangeDecision; decidedBy?: 'user' | 'default'; decidedAt?: string;
  /** Per-hunk choice: the hunk ids to take (absent: the whole file). */
  hunks?: string[];
}
/** What a teammate's worktree holds for one task, built by Agentic OS from the worktree itself (never from the agent's report alone). */
export interface IntegrationManifest {
  id: string; builtAt: string; snapshot: string; base: string; destination: string;
  worktree: { path: string; branch: string };
  entries: ManifestEntry[]; truncated?: boolean;
}
/** One manifest change for review (GET …/integration/diff): hunks with a little context, selectable only when they
 * verifiably rebuild the teammate's file; credentials-like files and links are never shown. */
export interface IntegrationFileDiff {
  path: string; from?: string; status: ManifestEntry['status']; kind: ManifestEntry['kind']; base: string | null; after: string | null;
  hunks: Array<{ id: string; header: string; before: string[]; lines: Array<{ t: ' ' | '-' | '+'; s: string }>; after: string[] }>;
  selectable: boolean; note?: string; truncated: boolean; sizes?: { base?: number; after?: number };
  baseRef?: string; headRef?: string; repositoryKey?: string;
  afterBlobSha?: string | null; afterSnapshotSha?: string; worktreeId?: string;
}
/** One integration into the project, exactly as written. */
export interface IntegrationRecord {
  id: string; at: string; by: 'user' | 'team-run'; manifestId?: string;
  integrated: Array<{ path: string; from?: string; status: string; outcome: string; hunks?: string; before?: string | null; after?: string | null; detail?: string }>;
  /** Changes deliberately left in the worktree by this integration, and why. */
  left: Array<{ path: string; reason: string }>;
}
export interface TaskIntegration {
  state: IntegrationState; participantId: string; at: string;
  /** Who asked for it: the user's click, or the Team Run whose scope integrates approved work. */
  by?: 'user' | 'team-run';
  files?: Array<{ path: string; status: string; outcome: string; detail?: string; hunks?: string }>;
  detail?: string;
  /** The user's per-file choice for conflicting files: keep the project's version, or take the teammate's. */
  decisions?: Record<string, 'project' | 'agent'>;
  /** The latest manifest of the owner's worktree for this task, with your decisions. */
  manifest?: IntegrationManifest;
  /** An approved selection waiting to run: each file with the content it was approved at (and hunks). */
  selection?: Array<{ path: string; after: string | null; hunks?: string[] }>;
}

export interface TeamParticipant {
  id: string; handle: string; role: string; sessionId: string; provider: Backend; joinedAt: string;
  /** Its identity slot (shared/identity.ts): one hue and shape, chosen when it joined and kept for its history. */
  color?: number;
  /** Its own worktree when it edits in an isolated folder; absent when it works in the team's folder. */
  workRoot?: TeamWorkRoot;
  /** Conversations it used for earlier project bindings, kept as history: the team never routes to them again. */
  formerSessions?: FormerSession[];
  paused?: { at: string };
  removedAt?: string;
  /** The Orchestrator (participant id) that created this teammate within its scope (2026-10-11). */
  createdBy?: string;
}

/** A teammate's conversation from an earlier project binding: still the same native session, in its own folder. */
export interface FormerSession { sessionId: string; provider: Backend; projectId?: string; projectName?: string; cwd: string; worktree?: { path: string; branch: string }; binding: number; until: string; archived?: boolean }

/** One project binding of a team, newest last. The first records how the team was created. */
export interface TeamBinding { number: number; projectId?: string; projectName?: string; cwd: string; at: string; until?: string; key?: string; by: 'created' | 'user' }

/**
 * A project change in progress (or one that failed): the team is unchanged until the single commit that moves it, so a
 * failure or a restart leaves it on its previous project. The prepared conversations and worktrees are listed here so
 * they can be withdrawn (conversations archived, fresh worktrees removed) when the change does not complete.
 */
export interface TeamRebind {
  id: string; key: string; state: 'preparing' | 'failed'; at: string; error?: string;
  from: { projectId?: string; cwd: string }; to: { projectId: string; cwd: string; projectName: string };
  planned: Array<{ participantId: string; sessionKey: string; worktree?: { teamKey: string; handle: string } }>;
  prepared: Array<{ participantId: string; sessionId?: string; worktree?: { path: string; branch: string } }>;
  cleanup?: { state: 'pending' | 'running' | 'done'; detail?: string };
}

/** What a project change would do, checked by the server before anything is prepared (a dry run; nothing changes). */
export interface TeamProjectPlan {
  projectId: string; projectName: string; cwd: string;
  worktrees: { ok: boolean; reason?: string };
  isolation: 'worktree' | 'shared';
  participants: Array<{ participantId: string; handle: string; provider: Backend; policy: 'review' | 'workspace'; target: 'worktree' | 'folder'; access: 'write' | 'read'; reads: 'folder' | 'wide'; mode?: AccessMode; detail: string }>;
  /** Reasons the change cannot start now (a running turn, a running Team Run, unresolved custody…). */
  blockers: string[];
  /** Work that would stay in the earlier worktrees: it must be acknowledged before the change. */
  unintegrated: Array<{ participantId: string; taskId?: string; detail: string }>;
  /** Shared context that carries over, and what is dropped because it belongs to the earlier project. */
  context: { keep: number; drop: string[] };
}

export interface TeamDecision { id: string; number: number; text: string; by: string; at: string; source?: { roomId: string; seq: number }; revokedAt?: string }
export interface TeamContextRef { kind: 'file' | 'note' | 'task'; path?: string; id?: string; reason: string }

export interface TeamRunScope {
  /** Automated turns this run may start; 0 means no limit (the owner, 2026-11-08). */
  maxTurns: number;
  /** Causal chain depth: a reply that routes work to a reply that routes work… */
  maxDepth: number;
  /** Assignments per task (review loops). */
  maxRounds: number;
  /** Legacy (runs saved before 2026-11-08): the wall-clock window, no longer enforced or shown. */
  minutes?: number;
  /** Agents may hand off, request reviews and request changes without a click each. */
  routing: boolean;
  /** Agent-proposed tasks join the board as to-do (otherwise they wait for your approval). */
  acceptProposals: boolean;
  /** Approved work in a teammate's worktree is integrated into the project without a click; conflicts always wait. */
  integrate: boolean;
}
export const DEFAULT_RUN_SCOPE: TeamRunScope = { maxTurns: 12, maxDepth: 8, maxRounds: 3, routing: true, acceptProposals: false, integrate: true };
/** Teammates in a turn at once (2026-10-10): every independent assignment may run, up to this team limit. */
export const TEAM_PARALLEL = { default: 3, min: 1, max: 8 } as const;
/** maxTurns 0 is no limit (the owner, 2026-11-08: the wall-clock minutes are gone and a run may be unbounded; the chain depth and rounds per task still stop a loop). */
export const RUN_SCOPE_BOUNDS = { maxTurns: [0, 1000], maxDepth: [1, 20], maxRounds: [1, 8] } as const;
/** "12 automated turns" or "no turn limit"; "3/12 automated turns" or "3 automated turns (no limit)". */
export const turnLimitText = (max: number) => (max > 0 ? `${max} automated turn${max === 1 ? '' : 's'}` : 'no turn limit');
export const turnsUsedText = (used: number, max: number) => (max > 0 ? `${used}/${max} automated turns` : `${used} automated turn${used === 1 ? '' : 's'} (no limit)`);

export type TeamRunState = 'running' | 'paused' | 'limit' | 'finished' | 'stopped';
export interface TeamRun {
  id: string; key: string; state: TeamRunState; startedAt: string; endedAt?: string; pausedAt?: string; reason?: string;
  /** 'orchestrated' (2026-10-11): the team's Orchestrator decides what starts (nothing is assigned automatically) and is
   * woken with what happened; absent: an ordinary Team Run that assigns ready tasks itself. */
  mode?: 'team' | 'orchestrated';
  scope: TeamRunScope; turns: number;
  /** Running time so far (pauses excluded) and when it last resumed: the wall-clock limit counts running time only. */
  elapsedMs: number; resumedAt?: string;
  /** Orchestrated runs: wake-ups with nothing new to act on (bounded), and whether the closing summary was asked for. */
  idleWakes?: number; finalWake?: boolean;
}

/**
 * The Orchestrator (2026-10-11, the owner’s "Agent Operations" brief): one managed agent at the top of a team that directs the
 * other agents through durable Agentic OS actions (tools answered by the service), within a delegation scope only the
 * user sets. Its authority comes from this record alone: never from what any agent writes, and it can never widen its
 * own scope, its own permissions or a subordinate's beyond the envelope. Not needed for manual work or Team Runs.
 */
export interface DelegationScope {
  /** The teammates it directs: every other member ('all') or these participant ids. */
  subordinates: 'all' | string[];
  /** Standalone managed conversations the user attached to its scope (session ids): it may message, watch and stop them. */
  attached: string[];
  /** Board work: add tasks, assign or reassign, start ready tasks, cancel or pause them. */
  tasks: { create: boolean; assign: boolean; start: boolean; cancel: boolean };
  /** Pause, resume and stop subordinate work through the runtime's own controls. */
  control: boolean;
  /** Apply teammates' handoffs and review requests, and route reviews itself. */
  routing: boolean;
  /** Integrate reviewed worktree changes into the project (conflicts and unexpected changes always wait for the user). */
  integrate: boolean;
  /** New subordinate agents it may create in this team (0: none), and their runtimes. */
  agents: { max: number; providers: Backend[] };
  /** The widest configuration it may give a subordinate (new or reconfigured); anything wider is a request to the user. */
  envelope: { policy: 'review' | 'workspace'; access: AccessMode; network: NetworkMode };
  /** One orchestration run's bounds: automated turns (its own and those it starts; 0 means no limit) and tasks it may add.
   * `minutes` is legacy (scopes saved before 2026-11-08), never enforced or shown. */
  limits: { turns: number; tasks: number; minutes?: number };
}
export const DEFAULT_DELEGATION: DelegationScope = {
  subordinates: 'all', attached: [], tasks: { create: true, assign: true, start: true, cancel: false }, control: true, routing: true, integrate: false,
  agents: { max: 0, providers: [...DELEGATE_RUNTIMES] }, envelope: { policy: 'workspace', access: 'restricted', network: 'off' }, limits: { turns: 24, tasks: 20 },
};
export const DELEGATION_BOUNDS = { turns: [0, 1000], tasks: [0, 100], agents: [0, 4] } as const;

/** One tool call of the Orchestrator, as decided by Agentic OS (the audit of what it did autonomously). */
export interface OrchestratorAction {
  id: string; teamId: string; by: string; tool: string; args: Record<string, unknown>;
  /** applied: done within its scope; refused: outside its scope or invalid (nothing changed); requested: sent to the user. */
  outcome: 'applied' | 'refused' | 'requested'; reason?: string; effects: string[];
  /** The managed turn and provider call it came from (idempotency: one answer per call). */
  actionId?: string; callId: string; at: string;
  /** The answer the Orchestrator received (bounded), returned again for a retried call. */
  result?: string;
}
/** Something the Orchestrator asked the user for: a wider permission, more agents or turns, or a decision. */
export interface OrchestratorRequest {
  id: string; teamId: string; by: string; kind: 'permission' | 'decision' | 'resources';
  title: string; detail: string; options?: string[];
  /** For a permission request: the subordinate (participant id) and the configuration asked for. */
  target?: { participantId?: string; config?: { policy?: 'review' | 'workspace'; access?: AccessMode; network?: NetworkMode;
    /** A model or effort beyond the Orchestrator's spending cap (2026-11-13, server/orchestration/spend-cap.ts). */
    model?: string; effort?: string } };
  state: 'pending' | 'approved' | 'declined' | 'answered' | 'withdrawn'; answer?: string; createdAt: string; decidedAt?: string;
}
/**
 * Agents outside Agentic OS that the owner lets lead a team (2026-10-25, the owner: "I also want to be able to add them as
 * Orchestrator's to a team"). They have no runtime here: they act through the MCP gateway's orchestrate tool with the
 * scope the owner grants them, and read what happened with its check_updates action instead of being woken.
 */
export const EXTERNAL_AGENTS = { aura: { name: 'Aura', platform: 'ChatGPT' }, nova: { name: 'Nova', platform: 'Grok Bot' } } as const;
export type ExternalAgentId = keyof typeof EXTERNAL_AGENTS;
export const isExternalAgent = (id: string): id is ExternalAgentId => Object.prototype.hasOwnProperty.call(EXTERNAL_AGENTS, id);
/** The remote agents this install offers, to lead a team: the owner's own, so none without "remoteAgents". */
export const externalAgents = (): ExternalAgentId[] => (crewNames() ? Object.keys(EXTERNAL_AGENTS) as ExternalAgentId[] : []);
/** Who an @mention can reach outside a conversation: the same rule, so @aura means nobody on another install. */
export const externalHandles = (): readonly string[] => (crewNames() ? ['aura'] : []);

export interface TeamOrchestrator {
  participantId: string; scope: DelegationScope; scopeRevision: number; createdAt: string; updatedAt: string;
  /** An external Orchestrator (EXTERNAL_AGENTS): it is not a teammate, and participantId is `x<id>`, never in the roster. */
  external?: { id: ExternalAgentId; name: string; platform: string };
  /** What happened since its last turn (finished, blocked and handed-in work, requests answered), delivered as a digest.
   * seq (Herdr H2, 2026-11-06): a number that only rises, so an external Orchestrator acknowledges with a cursor; entries
   * saved by older builds have none until they are next touched. */
  inbox: Array<{ at: string; kind: 'result' | 'blocked' | 'review' | 'changes' | 'handoff' | 'request' | 'proposal' | 'note'; text: string; taskId?: string; participantId?: string; seq?: number }>;
  /** The next inbox seq to hand out (persisted, so a restart keeps every cursor valid). */
  inboxNext?: number;
  /** Updates the inbox's bound dropped before anyone read them, and the seq at the latest drop: a check_updates that
   * acknowledges past it has been told, and the count starts again. */
  inboxDropped?: { count: number; through: number };
  /** The last check_updates answers, by call id, so a retried request gets the same answer (bounded). */
  inboxAnswers?: Array<{ callId: string; text: string; cursor: number; at: string }>;
  /** Tasks it added and agents it created in the current run (its limits). */
  used: { tasks: number; agents: number; runId?: string };
  /** Its latest progress report (report tool). */
  report?: { at: string; text: string };
}

export interface Team {
  id: string; version: 1; name: string; objective: string; projectId?: string; cwd: string;
  /** The Orchestrator leading this team, if the user added one (2026-10-11). */
  orchestrator?: TeamOrchestrator;
  /** The Watcher (2026-11-23, shared/watchers.ts): the teammate holding the role, what it watches and its caps. Older builds
   * ignore it. */
  watcher?: TeamWatcher;
  /** The external agent that created it through the MCP gateway (EXTERNAL_AGENTS id, 2026-10-25): it may add agents. */
  createdVia?: string;
  /** Set when its objective is a shared file's text the owner has not edited or saved yet (addition D, 2026-11-11): every
   * agent's brief says it came from the file, not from the owner. Cleared when he saves the objective. Older builds ignore it. */
  objectiveFrom?: 'file';
  /** add_team_members requests through the gateway (Herdr H2, 2026-11-06): each request id's key and the handles it added,
   * so a retry is answered as a replay instead of refused as a handle clash (bounded, newest last). */
  mcpRequests?: Array<{ key: string; handles: string[]; at: string }>;
  /** Teammates in a turn at once (TEAM_PARALLEL). Older teams have none: the default applies. */
  parallel?: number;
  /** 'worktree': editing teammates work in their own git worktrees; 'shared': everyone works in the team's folder. */
  isolation?: 'worktree' | 'shared';
  /** Recent integrations into the project, newest last (bounded): dependent work refreshes worktrees after these. */
  integrations?: Array<{ at: string; taskId: string; participantId: string; files: number }>;
  participants: TeamParticipant[];
  /** Room ids; the first is the main conversation. */
  conversations: string[];
  decisions: TeamDecision[];
  context: { refs: TeamContextRef[]; revision: number; updatedAt?: string };
  run?: TeamRun;
  runs: Array<Pick<TeamRun, 'id' | 'state' | 'startedAt' | 'endedAt' | 'reason' | 'turns'>>;
  /** Project bindings, newest last (2026-10-10). Older teams have none: their creation binding is implied. */
  bindings?: TeamBinding[];
  /** A project change being prepared, or the last one that failed (shown until the next change or dismissal). */
  rebind?: TeamRebind;
  /** Bumped by objective, decision, task and context changes; each delivery records the revision it carried. */
  revision: number;
  createdAt: string; updatedAt: string; archivedAt?: string;
  /** The conversations archived together with the team (2026-10-11): restoring brings back exactly these. */
  archivedRooms?: string[];
}

export type ActionFate = 'applied' | 'proposed' | 'dismissed' | 'invalid';
export interface ActionRecord {
  id: string; teamId: string; roomId: string; seq: number; index: number; by: string; deliveryId: string;
  action: CollabAction | { action: string; [k: string]: unknown };
  fate: ActionFate; decidedBy?: 'team-run' | 'user' | 'status-report' | 'orchestrator'; reason?: string; effects?: string[];
  at: string; decidedAt?: string;
}

export interface TeamActivity { id: string; teamId: string; at: string; kind: 'team' | 'participant' | 'task' | 'delivery' | 'run' | 'decision' | 'context' | 'action' | 'watch'; text: string; by: string; taskId?: string; roomId?: string; seq?: number }

export type ParticipantState = 'available' | 'preparing' | 'working' | 'running-tools' | 'waiting-approval' | 'queued' | 'conflict' | 'blocked' | 'finished' | 'paused' | 'removed';
export const PARTICIPANT_STATE_LABEL: Record<ParticipantState, string> = { available: 'Available', preparing: 'Preparing', working: 'Working', 'running-tools': 'Running tools', 'waiting-approval': 'Waiting for you', queued: 'Queued · capacity', conflict: 'Waiting · file conflict', blocked: 'Blocked', finished: 'Finished', paused: 'Paused', removed: 'Removed' };

/** Why a task is not running now, derived for display (never stored). */
export type TaskWaitKind = 'running' | 'ready' | 'queued' | 'capacity' | 'conflict' | 'dependency' | 'integration' | 'approval' | 'owner-busy' | 'owner-blocked' | 'paused' | 'unassigned' | 'review' | 'proposal';
export const TASK_WAIT_LABEL: Record<TaskWaitKind, string> = { running: 'Running', ready: 'Ready', queued: 'Queued', capacity: 'Capacity-queued', conflict: 'File conflict', dependency: 'Dependency-blocked', integration: 'Waits for integration', approval: 'Waiting for approval', 'owner-busy': 'Owner busy', 'owner-blocked': 'Owner blocked', paused: 'Paused', unassigned: 'No owner', review: 'In review', proposal: 'Proposal' };

export interface TeamParticipantView extends TeamParticipant {
  title: string; model: string; effort?: string; policy?: 'review' | 'workspace'; configVersion?: number; nativeId?: string;
  execution: string; state: ParticipantState; detail: string; pendingRequests: number; available: boolean; currentTask?: string;
  /** Its identity slot (always set in views). */
  color: number;
  /** What its runtime cannot do inside a team, in one line (teamRuntimeLimit; absent for Claude and Codex). */
  limit?: string;
  /** Where its runtime actually works (its conversation's folder), the project that folder belongs to, and what its
   * policy lets it do there. verified: the runtime's own confirmation of that scope on its latest turn, if any. */
  cwd: string; projectId?: string; projectName?: string; access: 'write' | 'read';
  /** What it can READ, measured live (2026-10-10): Claude's file tools only reach its folder ('folder'); Codex's sandbox
   * limits writing and network, not reading, so a Codex teammate can read outside its folder ('wide'). */
  reads: 'folder' | 'wide';
  verified?: { at: string; detail: string };
  /** What it can genuinely read, write and reach, as enforced (shared/access.ts, 2026-10-10). */
  accessSummary?: AccessSummary;
  /** Its last runtime has not exited after the turn (2026-10-10): the exact custody action and the processes of that
   * runtime's own Windows job still holding it open, each with why Agentic OS did not end it by itself. */
  cleanup?: { actionId: string; revision: number; job: 'attached' | 'unavailable' | 'unknown'; blockers: RuntimeTreeProcess[] };
  /** The team's Orchestrator (2026-10-11), or the participant id of the Orchestrator it reports to. */
  orchestrator?: boolean; reportsTo?: string;
  /** It holds the team's Watcher role (2026-11-23): it is not woken by the open floor, only by its settings' judgement. */
  watcher?: boolean;
}

export interface TeamArtifact { outsideWatcher?: true; kind: 'change' | 'file' | 'test' | 'finding'; label: string; path?: string; by?: string; taskId?: string; at: string; detail?: string; severity?: string; seq?: number; roomId?: string; projectId?: string }

export interface TeamSnapshot {
  team: Team; project?: { id: string; name: string; rootPath?: string };
  participants: TeamParticipantView[]; tasks: TeamTask[]; actions: ActionRecord[]; activity: TeamActivity[]; artifacts: TeamArtifact[];
  conversations: Array<{ id: string; title: string; busy: boolean; updatedAt: string }>;
  /** What the team does next, or why it waits. */
  next: string;
  busy: boolean;
  /** Concurrency now: teammates in a turn, assignments queued, the team limit and the shared runtime slots. */
  schedule: { parallel: number; working: number; queued: number; isolation: 'worktree' | 'shared'; slots?: { limit: number; held: number } };
  /** Why each open task is not running (or that it is), by task id. */
  waits: Record<string, { kind: TaskWaitKind; text: string }>;
  /** The Orchestrator's recent decided tool calls and its requests to the user (2026-10-11). */
  orchestration?: { log: OrchestratorAction[]; requests: OrchestratorRequest[]; attached: Array<{ sessionId: string; title: string; provider: Backend; execution: string; archived: boolean }> };
}

export interface TeamSummary {
  id: string; name: string; objective: string; projectId?: string; projectName?: string; cwd: string; participants: number; working: number; run?: TeamRunState; updatedAt: string;
  /** Lifecycle (2026-10-11): set while the team is archived (kept, out of the active list); restore brings it back. */
  archivedAt?: string;
  tasks: { open: number; done: number; total: number };
  conversations: number;
  /** Whether an Orchestrator leads the team (2026-10-11). */
  orchestrated?: boolean;
}

/**
 * What permanently deleting a team removes and what stays (2026-10-11, a dry run: nothing changes). Deleting removes only
 * the team record and its team-owned metadata in Agentic OS; repositories, agent worktrees, native provider histories,
 * every managed conversation and user files stay. digest names exactly what was shown: the delete is refused if the team
 * changed since.
 */
export interface TeamDeletePlan {
  teamId: string; name: string; archived: boolean; digest: string;
  removes: Array<{ what: string; count: number; detail: string }>;
  keeps: Array<{ what: string; detail: string; items: string[] }>;
  /** Why it cannot be deleted now, each with the safe route to resolve it first. */
  blockers: Array<{ text: string; route?: { kind: 'stop-run' | 'cancel-queued' | 'open-conversation' | 'wait'; label: string; sessionKey?: string } }>;
}
/** A deleted team's tombstone: what was removed, when, and by whom (the team's content itself is gone). */
export interface DeletedTeam { id: string; key: string; name: string; deletedAt: string; by: 'user'; removed: Record<string, number>; kept: { conversations: number; worktrees: number } }

// ---------------------------------------------------------------- collaboration actions

export const ACTION_FENCE = 'agentic-os-actions';
/** Report text is kept, clipped to its display bound: a long test command never invalidates a whole report (live finding, 2026-10-10). */
const clipText = (max: number) => (s: string) => (s.length > max ? `${s.slice(0, max - 1)}…` : s);
const short = (max: number) => z.string().trim().min(1).transform(clipText(max));
const optional = (max: number) => z.string().trim().transform(clipText(max)).optional();
const some = <T extends z.ZodTypeAny>(item: T, max: number) => z.array(item).transform(list => list.slice(0, max));
const taskRef = z.string().trim().regex(/^T\d{1,4}$/i).transform(s => s.toUpperCase());
const handleRef = z.string().trim().transform(s => s.replace(/^@/, '').toLowerCase()).pipe(z.string().regex(HANDLE_RE));
const finding = z.object({ severity: z.enum(['high', 'medium', 'low', 'info']).optional().catch(undefined), file: optional(300), line: z.number().int().min(0).max(10_000_000).optional().catch(undefined), text: short(800) });
export const collabActionSchema = z.discriminatedUnion('action', [
  z.object({ action: z.literal('complete'), task: taskRef, summary: short(2000), files: some(short(300), 30).optional(), tests: some(z.object({ command: short(600), result: short(600) }), 10).optional() }),
  z.object({ action: z.literal('blocked'), task: taskRef, reason: short(1000) }),
  z.object({ action: z.literal('request_review'), task: taskRef, to: handleRef, note: optional(2000) }),
  z.object({ action: z.literal('request_changes'), task: taskRef, to: handleRef.optional(), note: optional(2000), findings: some(finding, 12).optional() }),
  z.object({ action: z.literal('handoff'), task: taskRef, to: handleRef, note: optional(2000) }),
  z.object({ action: z.literal('propose_task'), title: short(200), detail: optional(4000), owner: handleRef.optional(), kind: z.enum(['implement', 'review', 'verify', 'general']).optional(), acceptance: some(short(400), 12).optional(), dependsOn: some(taskRef, 12).optional() }),
]);
export type CollabAction = z.infer<typeof collabActionSchema>;
export type CollabActionKind = CollabAction['action'];

/**
 * The actions block of a participant's own reply: the last fenced ```agentic-os-actions block whose fence lines start
 * their line. Quoted peer text ("> …") can never form one. Returns the prose without the block for display.
 */
export function extractActions(text: string): { found: boolean; prose: string; items: unknown[]; error?: string } {
  const lines = text.replace(/\r\n|\r/g, '\n').split('\n');
  let open = -1, block: { from: number; to: number } | undefined;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    if (open < 0 && new RegExp(`^\`\`\`\\s*${ACTION_FENCE}\\s*$`).test(line)) open = i;
    else if (open >= 0 && /^```\s*$/.test(line)) { block = { from: open, to: i }; open = -1; }
  }
  if (!block) return { found: false, prose: text, items: [] };
  const raw = lines.slice(block.from + 1, block.to).join('\n');
  const prose = [...lines.slice(0, block.from), ...lines.slice(block.to + 1)].join('\n').trim();
  if (raw.length > TEAM_LIMITS.blockChars) return { found: true, prose, items: [], error: `The actions block exceeds ${TEAM_LIMITS.blockChars} characters.` };
  try {
    const value: unknown = JSON.parse(raw);
    const items = Array.isArray(value) ? value : value && typeof value === 'object' && Array.isArray((value as { actions?: unknown }).actions) ? (value as { actions: unknown[] }).actions : [value];
    if (items.length > TEAM_LIMITS.actionsPerReply) return { found: true, prose, items: items.slice(0, TEAM_LIMITS.actionsPerReply), error: `Only the first ${TEAM_LIMITS.actionsPerReply} actions are considered.` };
    return { found: true, prose, items };
  } catch { return { found: true, prose, items: [], error: 'The actions block is not valid JSON.' }; }
}

export function describeAction(a: { action: string; [k: string]: unknown }): string {
  const s = (k: string) => typeof a[k] === 'string' ? a[k] as string : '';
  switch (a.action) {
    case 'complete': return `Completed ${s('task')}: ${s('summary')}`;
    case 'blocked': return `Blocked on ${s('task')}: ${s('reason')}`;
    case 'request_review': return `Requests a review of ${s('task')} from @${s('to')}`;
    case 'request_changes': return `Requests changes to ${s('task')}${s('to') ? ` from @${s('to')}` : ''}${Array.isArray(a.findings) ? ` (${a.findings.length} finding${a.findings.length === 1 ? '' : 's'})` : ''}`;
    case 'handoff': return `Hands ${s('task')} to @${s('to')}`;
    case 'propose_task': return `Proposes a task: ${s('title')}${s('owner') ? ` for @${s('owner')}` : ''}`;
    default: return `Unknown action ${JSON.stringify(a.action).slice(0, 40)}`;
  }
}

/** Suggested handle from a role or provider: "Code reviewer" → "code-reviewer"; unique against taken handles. */
export function suggestHandle(base: string, taken: string[]): string {
  let h = base.toLowerCase().normalize('NFKD').replace(/[^a-z0-9]+/g, '-').replace(/^[^a-z]+/, '').replace(/-+$/, '').slice(0, 20) || 'agent';
  if (['all', 'both', 'team', 'everyone', 'user', 'system'].includes(h)) h = `${h}-agent`;
  if (!taken.includes(h)) return h;
  for (let i = 2; ; i++) if (!taken.includes(`${h}-${i}`)) return `${h}-${i}`;
}
