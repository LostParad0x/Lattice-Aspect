/**
 * Shared domain model for Agentic OS.
 *
 * Since 2026-10-02 (the owner’s redesign) the app is about projects, the agents working on them, and a short summary of
 * where each project stands. Tasks, checkpoints, continuation packets and the code graph were removed; they are in
 * the repository's first commit.
 *
 * Identity rules (deliberate):
 *  - Project id, repository identity and provider session id are separate fields.
 *  - Repositories are identified by their resolved root path + optional remote + worktree, never by display name.
 */

import type { AgentDefaults } from './access.js';
import type { ProjectActivitySummary } from './activity.js';
import type { ExecutionState } from './unified.js';

export type ISODate = string;

export type ProviderId = 'claude' | 'codex' | 'unassigned';

export type ProjectKind = 'code' | 'non-code';

export interface RepoIdentity {
  /** Resolved absolute path of the repository root (or the worktree root for linked worktrees). */
  rootPath: string;
  /** Common git dir path (shared across worktrees) when known. */
  commonDir?: string;
  /** Linked worktree path when the project is a worktree, otherwise undefined. */
  worktreePath?: string;
  /** `origin` remote url when present. Never used as the identity by itself. */
  remoteUrl?: string;
  /** Last time the identity fields were observed from git. */
  observedAt?: ISODate;
}

export interface Project {
  id: string;
  name: string;
  kind: ProjectKind;
  description: string;
  /** The project's folder: agents working here count as working on the project. */
  rootPath?: string;
  repo?: RepoIdentity;
  /** Vault-relative path of the project's note, which the summary reads. */
  vaultNotePath?: string;
  tags: string[];
  archived: boolean;
  createdAt: ISODate;
  updatedAt: ISODate;
}

/** How a statement about the work came to be. Kept distinct on purpose. */
export type DirectionOrigin = 'user' | 'agent' | 'imported' | 'inferred';

/** A session Agentic OS started, so it is known as its own (agents/service.ts) and stays listed. */
export interface SessionRecord {
  id: string;
  provider: Exclude<ProviderId, 'unassigned'>;
  /** The provider's own session/thread id. Separate from our id. */
  providerSessionId?: string;
  projectId?: string;
  title?: string;
  cwd?: string;
  startedAt?: ISODate;
  endedAt?: ISODate;
  source: 'managed' | 'discovered' | 'manual';
  /** Where this record came from; 'recorded' is history, 'live-observed' was observed from the provider at observedAt. */
  observation: { kind: 'recorded' | 'live-observed'; observedAt: ISODate; liveStatus?: string };
  notes?: string;
  createdAt: ISODate;
  updatedAt: ISODate;
}

export type EventActorKind = 'user' | 'agent' | 'import' | 'system';

export interface EventRecord {
  id: string;
  at: ISODate;
  type: string;
  /** remote: the remote door (2026-10-22): its switch, pairings, devices and every change a paired device makes.
   * desktop: files and folders opened or shown, and apps launched, from the desktop window (2026-10-22). */
  entityType: 'project' | 'session' | 'summary' | 'memory' | 'preference' | 'graph' | 'dispatch' | 'relationship' | 'remote' | 'desktop';
  entityId: string;
  projectId?: string;
  actor: { kind: EventActorKind; name: string };
  summary: string;
  payload?: Record<string, unknown>;
}

export type MemoryProposalStatus = 'proposed' | 'approved' | 'applied' | 'rejected' | 'stale' | 'undone';

export interface MemoryProposal {
  id: string;
  /** Vault-relative note path the proposal targets. */
  targetNotePath: string;
  /** Hash of the note content the proposal was written against. */
  baseHash: string;
  /** A section replacement's version of the note as its writer read it (vault_read's `version`); without it, the standing
   * choice does not apply a section replacement at once (2026-11-10, review). */
  baseVersion?: string;
  /** Section heading (exact text) the change applies to, or null for an append at end. */
  section: string | null;
  originalExcerpt: string;
  proposedText: string;
  reason: string;
  source: { origin: DirectionOrigin; name: string };
  status: MemoryProposalStatus;
  createdAt: ISODate;
  updatedAt: ISODate;
  appliedTo?: 'scratch' | 'canonical';
  appliedAt?: ISODate;
  statusDetail?: string;
  /** Who filed it, when an agent the app runs did (upgrade plan 2.4, vault/propose-tool.ts): read from the service's
   * own record of that agent and its turn, never from the proposal's words. Absent: the owner's own page. */
  by?: { kind: 'agent'; id: string; runtime: string; title: string; actionId?: string };
  /** A note that does not exist yet: applying creates it, and is refused when a note has appeared there since. */
  create?: true;
  /** The version the vault's history kept of what applying replaced (null: there was nothing to keep, a new note). */
  versionId?: string | null;
  /** Who applied it: the owner's own click, his standing choice to apply his agents' changes at once (2026-11-10), or
   * 'direct': no proposal at all, a Trusted agent changed the note itself during a turn and the app listed it after. */
  appliedBy?: 'owner' | 'standing' | 'direct';
  /** A change to the note while a Trusted agent's turn ran (the owner, 2026-11-10; server/vault/direct-writes.ts): what
   * happened to the note, and the turns that ran while it happened (together: more than one). by (review of 2026-11-10):
   * the turns whose runtime's own reported tool calls named the note. One: that agent changed it directly. Several: they
   * ran at once and which one cannot be told. None or absent: no author is claimed, it changed while the turn ran (the
   * owner, another program or an agent's command may have changed it). unfinished: since a turn an earlier run of the app
   * never saw end, no author claimed. versionId holds the note as it was before (null: no copy, so it cannot be undone). */
  direct?: { change: 'changed' | 'created' | 'removed'; during: Array<{ id: string; runtime: string; title: string; actionId: string }>; together?: true; by?: Array<{ id: string; runtime: string; title: string; actionId: string; through?: 'subagent' }>; unfinished?: true; replacedBy: string | null };
  /** Undone (2026-11-10): when, and the version the vault's history kept of what the undo replaced or removed. */
  undoneAt?: ISODate;
  undoVersionId?: string | null;
}

/**
 * The owner's standing choice for his agents' proposed changes to his notes (2026-11-10; server/trust/writeback.ts):
 * 'ask', each waits for his approval; 'apply', an allowed proposal is applied at once, keeping the version it replaced,
 * with an undo. A new installation is 'ask'.
 */
export type WritebackMode = 'ask' | 'apply';
export interface WritebackStatus {
  mode: WritebackMode;
  setAt?: ISODate;
  setBy?: { kind: 'user' } | { kind: 'device'; id: string };
  /** The file is a newer build's: it reads as 'ask' and cannot be changed here. */
  unavailable?: string;
  recovery?: string;
  unsaved?: string;
}

export interface Preferences {
  /** The project last chosen (the new agent dialog and voice start from it). */
  selectedProjectId?: string;
  /* `mode`, the previous interface's full-screen view, went with it (2026-11-10): an older workspace.json's is read and
   * dropped (server/store.ts migrateWorkspace). */
  reducedMotion: 'system' | 'on' | 'off';
  /** Vault folders the owner may edit from the Editor and Explorer (2026-10-22), vault-relative and canonical. Absent or
   * empty: the vault is read-only, as before. Only his own page changes it (server/files/service.ts). */
  vaultWritable?: string[];
  /** What a new agent's form starts with (Settings, "Your agents", 2026-11-10; shared/access.ts AgentDefaults). Absent:
   * each runtime's own start. */
  agentDefaults?: AgentDefaults;
  /** Start agents before you send (Settings › Agents and access; package C, 2026-11-13): a conversation's runtime is
   * started while the owner types in its composer, ended after a few idle minutes. Absent: on; false: off, and nothing is
   * started before a send (the service refuses whatever a page asks). */
  warmStart?: boolean;
  /** Check for updates of your AI tools (Settings › Agents and access; 2026-12-23): Home, an agent's chat and AI tools ask for
   * each installed tool's newest version. Absent: on; false: off, and nothing is asked until Check again is pressed. */
  toolUpdates?: boolean;
  /** Start agents in the background (Settings › Advanced; spawn package, 2026-11-13): a runtime's process is created by
   * Agentic OS's starter (server/agents/managed/runtime-starter.ts), so the app keeps answering while it starts. true or
   * false once the owner has chosen, either way; absent until then, which means SPAWN_STARTER_DEFAULT. Off: every runtime
   * is started by Node's spawn, as before, which holds the app for up to a second. Read at every runtime start, so a change
   * takes effect at the next one. The environment value AGENTIC_OS_SPAWN_STARTER=off turns it off whatever this says. */
  spawnStarter?: boolean;
  /** Cold-park hidden Terminal panels' offscreen renderer and WebSocket observer after idle timeout
   * (WP-8 Track G): absent or true is on (default); false disables cold-parking while never ending live shells. */
  terminalColdPark?: boolean;
  /** How the first-run setup ended (upgrade plan 5.3, shared/setup.ts): once set it never shows by itself again. */
  setup?: { outcome: 'finished' | 'dismissed'; at: ISODate };
}

/** Whether agents start in the background for an owner who has not chosen (a first install): the one place that default is
 * decided (the owner's call; second review of the spawn package, 2026-11-14), read by the service and the Settings row. */
export const SPAWN_STARTER_DEFAULT: boolean = true;

// ---------------------------------------------------------------- project summaries, activity and pages

/** Where a summary line came from: a section of the project's vault note, an agent session, or the repository's history. */
export interface SummarySource {
  /** Short id the summary cites: V1 for a note section, A1 for an agent session, G1 for commits. */
  id: string;
  kind: 'vault' | 'session' | 'git';
  label: string;
  /** vault: the note's vault-relative path. session: the agent key (provider:sessionId). git: the repository root. */
  locator: string;
  /** vault: the section heading. */
  fragment?: string;
  at?: ISODate;
}

export interface SummaryItem {
  text: string;
  /** The id of the source it rests on (SummarySource.id). */
  source?: string;
}

/** A short account of where a project stands, written on request by a small Claude model from the project's own sources. */
export interface ProjectSummary {
  projectId: string;
  createdAt: ISODate;
  /** Two or three sentences: where the project is right now. */
  standing: string;
  /** Decisions or actions only the owner can take. */
  waiting: SummaryItem[];
  /** Next steps an agent could take. */
  next: SummaryItem[];
  sources: SummarySource[];
  model: string;
  costUsd?: number;
  durationMs?: number;
  /** What it was written from, so a page can tell when it is out of date. */
  basis: { noteHash?: string; sessions: number; commits: number; latestActivityAt?: ISODate };
}

export interface ActivityItem {
  id: string;
  at: ISODate;
  kind: 'agent' | 'event' | 'git' | 'vault';
  projectId?: string;
  text: string;
  /** For agent items: the Agents view key (provider:sessionId). */
  agentKey?: string;
  provider?: AgentProvider;
}

export interface ProjectGitState {
  branch?: string;
  head?: string;
  /** Files with uncommitted changes. */
  dirty: number;
  unborn?: boolean;
}

export interface ProjectNoteInfo {
  path: string;
  title: string;
  exists: boolean;
  updatedAt?: ISODate;
}

export interface ProjectPage {
  project: Project;
  note?: ProjectNoteInfo;
  git?: ProjectGitState;
  /** Git gave no answer in time (out of time, queue full, worker gone), so nothing is known either way: the page shows
   * without the git state and its commits, and says so (2026-11-11, as OverviewProject.evidenceUnchecked). */
  evidenceUnchecked?: string;
  summary?: ProjectSummary;
  /** True when the note or the project's agents changed since the summary was written, or it is older than a week. */
  summaryStale: boolean;
  /** Why it is out of date (2026-11-03), for the stale chip: "Older than a week", "New activity since this was written". */
  summaryStaleReason?: string;
  /** A summary is being written right now. */
  summarizing: boolean;
  agents: AgentSummary[];
  activity: ActivityItem[];
  /** Live Activity's compact view of the last day (observed file and command activity). Absent when it is off or failed. */
  live?: ProjectActivitySummary;
  checkedAt: ISODate;
}

export interface OverviewAgent {
  key: string;
  provider: AgentProvider;
  projectId?: string;
  title: string;
  state: AgentState;
  origin: AgentOrigin;
  lastActivityAt?: ISODate;
  preview?: string;
  /** Which desktop app the conversation lives in, if any. */
  app?: AgentProvider;
}

export interface OverviewProject {
  project: Project;
  /** Git answered, and this project's folder is not a repository it can read. */
  evidenceUnavailable?: string;
  /** Git gave no answer in time, so nothing is known either way. */
  evidenceUnchecked?: string;
  summary?: ProjectSummary;
  summaryStale: boolean;
  summaryStaleReason?: string;
  agents: { working: number; idle: number; today: number };
  lastActivityAt?: ISODate;
  /** The newest commit Git reported for the project's folder within the strip's window (Home, 2026-11-07: a touch). */
  lastCommit?: { at: ISODate; subject: string };
  /** When the project's vault note last changed, when it has one (Home, 2026-11-07: a touch). */
  lastNoteAt?: ISODate;
}

/** One day of the Command view's activity strip. */
export interface OverviewDay {
  /** Local date, YYYY-MM-DD. */
  day: string;
  /** Agent sessions last active that day. */
  agents: number;
  /** Agentic OS events (summaries, projects, memory). */
  events: number;
  commits: number;
}

/** Everything the Command view shows: each project, the agents active today, the last week's activity across projects and 28 days of counts. */
export interface Overview {
  checkedAt: ISODate;
  projects: OverviewProject[];
  agents: OverviewAgent[];
  activity: ActivityItem[];
  days: OverviewDay[];
  /** Sessions the agents list shows outside every project (2026-11-03): the landing's "Unassigned" row. */
  unassigned?: { sessions: number; working: number };
}

/**
 * "Refresh all stale" (2026-11-03): the summaries of every project whose summary is out of date, written one at a time.
 * The landing polls it for its progress. Kept in memory only; a restart forgets it.
 */
export interface SummaryRefreshRun {
  startedAt: ISODate;
  finishedAt?: ISODate;
  /** The projects it set out to refresh, in order. */
  projectIds: string[];
  /** The one being written now. */
  current?: string;
  done: string[];
  failed: Array<{ projectId: string; error: string }>;
}

export interface WorkspaceState {
  schemaVersion: number;
  /** Seed/registry entries already applied once (so deleting a seeded project does not bring it back). */
  seeded: string[];
  projects: Project[];
  sessions: SessionRecord[];
  memoryProposals: MemoryProposal[];
  /** The latest summary per project. */
  summaries: ProjectSummary[];
  preferences: Preferences;
  updatedAt: ISODate;
}

export interface ExportBundleV2 {
  schema: 'agentic-os.export';
  schemaVersion: 2;
  exportedAt: ISODate;
  workspace: WorkspaceState;
  events: EventRecord[];
}

// ---------------------------------------------------------------- graphs (the Command view's 3D core)

export interface GraphManifestEntry {
  namespace: string;
  label: string;
  /** Project this graph belongs to; global graphs (e.g. the vault link map) have none. */
  projectId?: string;
  /** Folder Graphify scanned (from graphify-out/.graphify_root); source_file paths are relative to it. */
  sourceRoot?: string;
  communityCount?: number;
  /** 'graphify' | 'markdown-links' | 'fixture' */
  kind: 'graphify' | 'markdown-links' | 'fixture';
  sourcePath?: string;
  importedAt: ISODate;
  sourceMtime?: ISODate;
  nodeCount: number;
  edgeCount: number;
  directed: boolean;
  builtAtCommit?: string;
  status: 'ready' | 'partial' | 'stale' | 'invalid' | 'missing';
  statusDetail?: string;
  sample: boolean;
}

/** App-owned normalized graph (namespaced). Imported graphs are rebuildable. */
export interface GraphNode {
  /** Namespaced id: `${namespace}:${sourceId}` */
  id: string;
  sourceId: string;
  namespace: string;
  label: string;
  fileType?: string;
  sourceFile?: string;
  sourceLocation?: string | null;
  community?: number | null;
  communityName?: string;
  origin?: string;
  extra?: Record<string, unknown>;
}

export interface GraphEdge {
  id: string;
  namespace: string;
  source: string;
  target: string;
  relation: string;
  confidence?: 'EXTRACTED' | 'INFERRED' | 'AMBIGUOUS' | string;
  confidenceScore?: number;
  weight?: number;
  sourceFile?: string;
  sourceLocation?: string | null;
  directed: boolean;
  /** Preserved so parallel edges between the same endpoints are not collapsed. */
  ordinal: number;
  /** Any further fields Graphify supplied on the link (e.g. context, _origin), kept verbatim. */
  extra?: Record<string, unknown>;
}

export interface CommunitySummary {
  id: number;
  /** Graphify's community name when it supplied one; otherwise derived from member file paths (not semantic). */
  label: string;
  labelSource: 'graphify' | 'paths';
  size: number;
  hub?: string;
  topDirs: Array<{ dir: string; count: number }>;
}

export interface GraphBundle {
  manifest: GraphManifestEntry;
  nodes: GraphNode[];
  edges: GraphEdge[];
  hyperedges: Array<{ id: string; label: string; nodes: string[]; relation?: string; confidence?: string }>;
  communities?: CommunitySummary[];
}

/** Query results for exploring graphs of any size through bounded subgraphs. */
export interface GraphOverview {
  manifest: GraphManifestEntry;
  nodeCount: number;
  edgeCount: number;
  mode: 'full' | 'communities';
  relations: Array<{ relation: string; count: number }>;
  communities: CommunitySummary[];
  communityEdges: Array<{ a: number; b: number; count: number }>;
  full?: { nodes: GraphNode[]; edges: GraphEdge[] };
}

export interface GraphSubgraph {
  nodes: GraphNode[];
  edges: GraphEdge[];
  total: number;
  truncated: boolean;
  matches?: string[];
}

export interface GraphNodeDetail {
  manifest: GraphManifestEntry;
  node: GraphNode;
  degree: number;
  community?: CommunitySummary;
  edges: Array<{ edge: GraphEdge; other: Pick<GraphNode, 'id' | 'label' | 'fileType' | 'community'> }>;
  totalEdges: number;
}

export interface GraphEdgeDetail {
  manifest: GraphManifestEntry;
  edge: GraphEdge;
  source?: GraphNode;
  target?: GraphNode;
  parallel: GraphEdge[];
}

export type CapabilityStatus = 'verified' | 'implemented-unverified' | 'unsupported' | 'unavailable';

export interface ProviderCapability {
  key: 'availability' | 'discovery' | 'session-history' | 'start-session' | 'send-message' | 'resume' | 'stop';
  label: string;
  status: CapabilityStatus;
  detail: string;
  /** How the status was established (command run, file read, ...). */
  evidence?: string;
  checkedAt?: ISODate;
}

export interface ProviderStatus {
  provider: Exclude<ProviderId, 'unassigned'>;
  displayName: string;
  available: boolean;
  version?: string;
  binaryPath?: string;
  checkedAt: ISODate;
  capabilities: ProviderCapability[];
  /** Live sessions observed read-only at checkedAt; never fabricated. */
  liveSessions?: Array<{ providerSessionId: string; title?: string; cwd?: string; status?: string; startedAt?: ISODate; pid?: number }>;
  notes: string[];
}

// ---------------------------------------------------------------- agents (live provider sessions)

export type AgentProvider = 'claude' | 'codex' | 'antigravity' | 'grok' | 'cursor' | 'opencode' | 'local';
/** working: a turn is running now. idle: open in its app, waiting. active: recently written, liveness unknown. ended: no sign of life. */
export type AgentState = 'working' | 'idle' | 'active' | 'ended';
export type AgentOrigin = 'agentic-os' | 'claude-desktop' | 'claude-cli' | 'claude-headless' | 'claude-background' | 'codex-desktop' | 'codex-cli' | 'codex-other' | 'antigravity-desktop' | 'antigravity-cli' | 'grok-cli' | 'cursor-desktop' | 'unknown';
/** continue: a new turn in the same session. fork: a new session that starts from this one's context. queue: deliver into a live Codex thread. */
export type AgentSendMode = 'continue' | 'fork' | 'queue';
export type AgentPermission = 'read-only' | 'edits' | 'auto';

export interface AgentSendOption {
  mode: AgentSendMode;
  label: string;
  detail: string;
  status: 'verified' | 'implemented-unverified';
  permissions: AgentPermission[];
}

export interface AgentEvent {
  /** Stable id: byte offset of the source record plus block index. */
  id: string;
  at?: ISODate;
  role: 'user' | 'assistant' | 'tool' | 'system';
  kind: 'text' | 'tool_call' | 'tool_result' | 'thinking' | 'status' | 'error';
  text?: string;
  /** `ask`: the question in the Claude desktop app's next-step box, kept only when the session marked it as stopping its
   * work until the user answers (`blocked: true`). */
  tool?: { name: string; callId?: string; summary?: string; ask?: string };
  isError?: boolean;
  /** Claude sub-agent traffic or Codex inter-agent messages. */
  sidechain?: boolean;
  /** A message another session sent into this one (Claude's cross-session messaging): the sender's name. */
  from?: string;
  /** The user's own message, relayed from Agentic OS into this conversation. */
  relayed?: boolean;
  /** A handoff Agentic OS assembled from another agent's work and the user confirmed: never the user's own words. */
  handoff?: boolean;
  /** A typed error the provider recorded (Claude's error field or HTTP status, Codex's error code), not wording. */
  errorCode?: string;
  truncated?: boolean;
}

export interface AgentTurn {
  id: string;
  key?: string;
  provider: AgentProvider;
  kind: 'new' | AgentSendMode;
  permission: AgentPermission;
  /** The session this turn was sent to (continue, fork and queue). */
  targetSessionId?: string;
  /** The session the turn runs in, once the provider reports it (a fork or new session gets a fresh id). */
  sessionId?: string;
  cwd: string;
  message: string;
  /** The command line that ran, with the message elided. */
  command?: string;
  /** Claude relay: the permission mode it ran in (the target conversation's own). */
  relayMode?: string;
  /** Model and reasoning level the user chose for this turn; absent means the provider's default. */
  model?: string;
  effort?: string;
  startedAt: ISODate;
  endedAt?: ISODate;
  pid?: number;
  state: 'running' | 'done' | 'failed' | 'stopped';
  exitCode?: number | null;
  error?: string;
  costUsd?: number;
  resultText?: string;
  /** Something the user should know about how the turn ran, such as a fallback to another way of starting it. */
  note?: string;
  projectId?: string;
  /** The outbox entry this turn delivers, when it came from a confirmed handoff or follow-up. */
  dispatchId?: string;
  /** Whose words the turn carries: the user's own, or a handoff Agentic OS assembled and the user confirmed. */
  provenance?: 'user' | 'handoff' | 'reviewed-agent';
  /** For deliveries into a live session: whether the provider took the message. Never proof the work was done. */
  transport?: { outcome: 'acknowledged' | 'refused' | 'unknown'; detail?: string; altered?: boolean };
}

export interface AgentSummary {
  /** Explicit OS record; external index presence never sets this field. */
  managedId?: string;
  /** allTools: it runs Trusted in Standard Local, so it has every tool of its runtime whatever its role and can change files
   * in a role that does not write (shared/access.ts runsTrusted, 2026-11-12). */
  managedPolicy?: { version: number; policy: 'review' | 'workspace'; generation?: string; contextHash?: string; allTools?: true };
  key: string;
  provider: AgentProvider;
  sessionId: string;
  title: string;
  cwd?: string;
  /** The observed primary project (the session's folder, or files its tool calls touched). Never changed by hand. */
  projectId?: string;
  /**
   * Every project the session is shown under: the observed one, plus projects the owner associated it with by hand (the
   * Canvas). One resolver on the server fills this, so Projects, Agents and Canvas agree. Grants nothing.
   */
  memberships?: Array<{ projectId: string; basis: 'observed' | 'manual'; role?: 'reviewer' | 'builder'; associationId?: string }>;
  origin: AgentOrigin;
  state: AgentState;
  stateSource: 'agentic-os' | 'claude-cli' | 'transcript' | 'file-activity';
  pid?: number;
  startedAt?: ISODate;
  lastActivityAt?: ISODate;
  model?: string;
  /** Reasoning level the session last ran with, as recorded in its transcript. */
  effort?: string;
  /** Codex: the sandbox and approval policy the thread last ran with. A queued message runs with these, not Agentic OS's. */
  sandbox?: string;
  approval?: string;
  /** Claude: the permission mode the session's latest prompt ran in, from its transcript. A relay into it runs in the same mode. */
  permissionMode?: string;
  costUsd?: number;
  preview?: { role: AgentEvent['role']; kind: AgentEvent['kind']; text: string; at?: ISODate };
  /** The Agentic OS turn running in this session, if any. */
  turn?: AgentTurn;
  /** What sending a message would do; the first option is the default. Empty when messaging is not possible. */
  send: AgentSendOption[];
  /** Continuation exposed only through an agent's owner-approved native message card. */
  nativeResume?: AgentSendOption & { route: 'grok-cli-resume' | 'antigravity-cli-resume'; binding: string };
  sendBlockedReason?: string;
  /**
   * For external agents beside state (Herdr H2, 2026-11-06), managed sessions only (managedAttention): needs says its turn
   * waits on the owner (an approval or an answer); outcome 'unknown' says its last turn's result could not be established
   * (a restart during a send), which is never resent by itself. null: nothing of the kind. Absent: not reported.
   */
  needs?: 'approval' | 'input' | null;
  outcome?: 'unknown' | null;
  terminalCommand?: string;
  canOpenTerminal: boolean;
  /** The desktop-app conversation this session belongs to (the provider's own app), from that app's own index. Absent when the app does not list it. */
  app?: AgentAppConversation;
}

/** A conversation the provider's desktop app owns (the Claude app, or the Codex app). Only these fields are taken from the app's index. */
export interface AgentAppConversation {
  /** The app's id for the conversation: local_<uuid> in the Claude app, the thread id in the Codex app. */
  sessionId: string;
  title?: string;
  archived: boolean;
  /** Opens the conversation in its app: claude://claude.ai/epitaxy/<sessionId> or codex://threads/<sessionId>. */
  link: string;
  /** False when this transcript is an earlier Claude Code session of the conversation, which now continues in a newer one. */
  current: boolean;
}

export interface AgentTranscriptPage {
  key: string;
  events: AgentEvent[];
  /** Byte offsets of the window returned; pass `start` as `before` for earlier events and `end` as `after` for new ones. */
  start: number;
  end: number;
  size: number;
  hasEarlier: boolean;
  meta: { title?: string; model?: string; effort?: string; costUsd?: number; cwd?: string; turnOpen?: boolean };
}

export interface AgentModelOption {
  id: string;
  label: string;
  /** alias: a "latest" alias the CLI documents; seen: used in your sessions; config: your provider config's default. */
  source: 'alias' | 'seen' | 'config';
}

export interface AgentProviderOptions {
  models: AgentModelOption[];
  efforts: string[];
  /** What "Default" means for this provider. */
  defaultModel?: string;
  defaultEffort?: string;
  /** How the choice reaches the CLI, for the tooltip. */
  how: string;
}

export interface AgentOptions {
  claude: AgentProviderOptions;
  codex: AgentProviderOptions;
  /** Nebula runs only as a managed agent; its models come from the managed runtime catalog. */
  antigravity?: AgentProviderOptions;
  /** Local (WP11) runs only as a managed agent; its models come from the managed runtime catalog. */
  local?: AgentProviderOptions;
  grok?: AgentProviderOptions;
  cursor?: AgentProviderOptions;
  /** OpenCode has no observed-session tuning route. Managed sessions use their runtime catalog. */
  opencode?: AgentProviderOptions;
}

/** What an external agent is told of a managed session beside its state (Herdr H2, 2026-11-06), from its execution
 * state alone: the existing state values stay as they are. */
export function managedAttention(execution: ExecutionState): { needs: 'approval' | 'input' | null; outcome: 'unknown' | null } {
  return { needs: execution === 'awaiting-approval' ? 'approval' : execution === 'awaiting-input' ? 'input' : null, outcome: execution === 'unknown' ? 'unknown' : null };
}
