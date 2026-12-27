import type { AgentState, ISODate } from './types.js';

/**
 * Live Activity (docs/LIVE-ACTIVITY.md): what Claude and Codex sessions observably did with files and commands,
 * normalized from the providers' own records. Observation only: nothing here starts, sends or grants anything.
 * Facts and inference stay apart:
 *  - a call is not a result, a search hit is not a read, a requested edit is not a written one;
 *  - exit 0 is a command that ended without error, not a finished assignment;
 *  - a working-tree change git shows is nobody's in particular unless a provider's own record says so;
 *  - a quiet or unreadable source says nothing about whether an agent is idle.
 */

/** Providers this build reads (every runtime since upgrade plan 3.3, 2026-11-11: Claude and Codex from their own records,
 * the others from the events their adapters send during the turns Agentic OS runs; activityReach says what each shows). */
export type ActivityProvider = 'claude' | 'codex' | 'antigravity' | 'grok' | 'cursor' | 'opencode' | 'local';
export const ACTIVITY_PROVIDERS: readonly ActivityProvider[] = ['claude', 'codex', 'antigravity', 'grok', 'cursor', 'opencode', 'local'];

/**
 * What Live Activity can show of one runtime, in its own terms (upgrade plan 3.3, 2026-11-11): where it comes from, what
 * the runtime itself reports, and what is not known. Claude and Codex write records of their own, which are read as they
 * grow; the others write none Agentic OS reads, so their activity is what their adapters pass on from the runtime during
 * the turns Agentic OS runs (server/agents/managed: the same events their conversations show). Nothing is inferred.
 */
export function activityReach(provider: ActivityProvider, localRuntime?: 'strata' | 'hermes'): { source: 'transcript' | 'runtime-events'; reports: string; unknown: string } {
  switch (provider) {
    case 'claude': return { source: 'transcript', reports: 'its transcripts as they grow, and the stream of turns Lattice Aspect runs: reads, searches, edits (applied on its own record), commands and their outcome', unknown: 'a turn end is seen only when its hooks record one' };
    case 'codex': return { source: 'transcript', reports: 'its rollouts as they grow, and its app-server notifications for turns Lattice Aspect runs: commands with exit codes, file changes (applied on its own record), files it parses as read', unknown: 'a command still running in a thread Lattice Aspect did not start shows only as an open call' };
    case 'grok':
    case 'opencode':
    case 'local':
      if (provider === 'grok' || provider === 'opencode' || localRuntime === 'hermes') return { source: 'runtime-events', reports: 'its tool calls during the turns Lattice Aspect runs (ACP): the kind it gives each call, the paths it names when supplied, and whether it completed or failed', unknown: 'a command\'s exit code, a search\'s pattern and matches, and anything it does outside the turns Lattice Aspect runs' };
      // its command and web fetch tools (2026-11-11): a command and its exit code, a page's host
      return { source: 'runtime-events', reports: 'every tool call Lattice Aspect itself runs for it: the file it read, listed, searched or changed, and whether it worked; in Standard Local each command it ran and its exit code; with its network On, the host of each page it fetched', unknown: 'which files a command read or changed (Lattice Aspect runs it but cannot see inside it); in Project Restricted it has no shell' };
    case 'cursor': return { source: 'runtime-events', reports: 'its tool calls during the turns Lattice Aspect runs (stream-json): the tool, the path its arguments name and whether its result was a success, as its documented tool-call shape gives them (not yet seen from a real turn)', unknown: 'a command\'s exit code, and anything it does outside the turns Lattice Aspect runs' };
    case 'antigravity': return { source: 'runtime-events', reports: 'its steps during the turns Lattice Aspect runs: which tool ran, and when it was done', unknown: 'which file a tool read or changed and whether it succeeded: agy\'s steps name neither in any shape that has been measured' };
  }
}

export type ActivityCategory =
  /** A file read (or an attempt to read one). */
  | 'read'
  /** A search or listing: a pattern over a folder. Its hits are not files the agent opened. */
  | 'search'
  /** A file change: proposed by a tool call, applied only when the provider says so. */
  | 'edit'
  /** A shell command. */
  | 'command'
  /** Another tool: a sub-agent launch, a code-mode script, or a tool that failed. */
  | 'tool'
  /** A turn starting, ending or being interrupted, as the transcript records it. */
  | 'turn'
  /** The session's live state changing (working, open, ended), as Agentic OS observed it. */
  | 'session';

export type ActivityStatus =
  /** The call is recorded; no result yet. */
  | 'requested'
  /** The provider reported it in progress (structured live events only). */
  | 'running'
  /** The provider recorded a typed success: content returned, exit 0, a change applied. */
  | 'succeeded'
  /** It finished, and the provider recorded no success or failure (a script's return value, a turn's end). */
  | 'completed'
  | 'failed'
  /** Refused by a permission rule or the user. */
  | 'declined'
  | 'interrupted'
  /** Handed to the background; its completion is not in this record. */
  | 'background'
  /** No result was recorded and the session moved on, or the record is ambiguous. */
  | 'unknown';

export interface ActivityWorktree {
  /** Canonical root of the working tree the path is in. */
  root: string;
  /** main: a repository's own folder. linked: a `git worktree` (its .git is a file). none: not in a repository. */
  kind: 'main' | 'linked' | 'none';
  /** The repository's shared git folder, canonical: the same for every worktree of one repository. */
  repo?: string;
}

export interface ActivityTarget {
  kind: 'file' | 'directory' | 'command' | 'none';
  /** Validated, canonical absolute path. Shown, never used as a grant. */
  path?: string;
  /** The path relative to its worktree root, forward slashes. */
  rel?: string;
  worktree?: ActivityWorktree;
  /** The project whose folder (or a worktree of whose repository) holds the path; Agentic OS's own attribution. */
  projectId?: string;
  /** Why a path the provider named could not be validated. */
  unresolved?: string;
  /** Looks like a credentials file: the path shows, its content never does. */
  sensitive?: boolean;
  /** Commands: the command line, redacted and shortened. */
  command?: string;
  /** Commands and searches: the folder it ran in or searched. */
  cwd?: string;
  /** Commands: "command" when the folder comes from the command's own leading `cd`, not the record. */
  cwdFrom?: 'record' | 'command';
  pattern?: string;
  /** Searches: how many matches the provider reported (a count, never turned into reads). */
  matches?: number;
}

export interface ActivityEvent {
  /** Stable: provider:session:call id (or a deterministic fallback), so re-reading a record never makes a second one. */
  id: string;
  /** Goes up when what is known about it changes (a result arrives). The newest wins. */
  rev: number;
  provider: ActivityProvider;
  sessionId: string;
  /** provider:sessionId, the key the Agents view, the Canvas and the outbox use. */
  sessionKey: string;
  /** Done by a sub-agent of the session. */
  sidechain?: boolean;
  turnId?: string;
  callId?: string;
  category: ActivityCategory;
  /** The tool as the provider named it (Read, Edit, apply_patch, CommandExecution…). */
  operation: string;
  status: ActivityStatus;
  /** Edits: what the records say about the change. `applied` is "confirmed" only on the provider's own word. */
  change?: {
    proposed: boolean;
    applied: 'confirmed' | 'failed' | 'declined' | 'pending' | 'unknown';
    kind?: 'add' | 'update' | 'delete' | 'move';
    /** Lines added and removed, counted from the provider's own record of the applied change (never from the request). */
    lines?: { add: number; del: number };
  };
  target: ActivityTarget;
  exitCode?: number;
  durationMs?: number;
  /** When the provider says it happened. */
  at: ISODate;
  endedAt?: ISODate;
  /** When Agentic OS first read it. */
  observedAt: ISODate;
  updatedAt: ISODate;
  /** It happened while Agentic OS was not observing, and was read from the transcript afterwards. */
  late?: boolean;
  source: {
    kind: 'transcript' | 'stream' | 'daemon' | 'live-status';
    /** Byte offset of the record in the session's transcript (where the conversation opens). */
    offset?: number;
    resultOffset?: number;
    /** The Agents view's id for the event (offset:block), so the conversation can scroll to it. */
    eventId?: string;
    /** A sub-agent's own transcript: its id. The conversation opens at the parent's launch of it, when known. */
    subagent?: string;
    /** Also seen on another source path (a turn Agentic OS ran streams the same record it writes). */
    alsoSeen?: Array<'transcript' | 'stream' | 'daemon'>;
  };
  /** observed: the provider recorded it. provider-parsed: the provider classified it (Codex parsed a command as a read). inferred: Agentic OS concluded it. */
  basis: 'observed' | 'provider-parsed' | 'inferred';
  /** Whether a provider's record ties this to the session. Unattributed changes are listed separately, never here. */
  attribution: 'provider';
  /** complete: call and result seen. call-only: no result yet (or none was recorded). result-only: the call was before observation began. */
  coverage: 'complete' | 'call-only' | 'result-only' | 'transition';
  /** A short line in plain words, redacted. */
  summary: string;
  error?: string;
  /** Session and turn transitions. */
  transition?: { from?: string; to: string };
  /** What git showed for the file when last checked. Never proof that the change is this agent's. */
  corroboration?: { workingTree: 'changed' | 'clean' | 'untracked' | 'unknown'; checkedAt: ISODate };
}

/** How the overlay draws a node: one restrained treatment per kind of evidence. */
export type ActivityTone = 'read' | 'search' | 'edit-pending' | 'edit-applied' | 'failed' | 'change';

export interface ActivityMark {
  nodeId: string;
  /** file: the node is the file itself. entity: no file node exists, and these nodes are defined in the file. */
  match: 'file' | 'entity';
  tone: ActivityTone;
  /** Newest first, bounded. */
  eventIds: string[];
  sessions: string[];
  at: ISODate;
}

/** A clearly labelled aggregate on a group the map defines (the vault map's areas), when no exact node exists. */
export interface ActivityGroupMark {
  community: number;
  label: string;
  tone: ActivityTone;
  eventIds: string[];
  sessions: string[];
  at: ISODate;
  why: string;
}

export type UnindexedReason = 'not-in-map' | 'other-worktree' | 'outside-map' | 'no-file' | 'unresolved';

export interface ActivityMapProjection {
  ns: string;
  kind: 'graphify' | 'markdown-links' | 'fixture';
  /** The folder the map was built from. */
  root?: string;
  builtAt?: ISODate;
  marks: ActivityMark[];
  groups: ActivityGroupMark[];
  /** File activity with no exact node, and why. Never moved to a nearby node. */
  unindexed: Array<{ eventId: string; reason: UnindexedReason; detail: string }>;
}

export interface SessionCoverage {
  /** reading: its transcript is read as it grows. partial: first read part way through. unavailable: it cannot be read now.
   * runtime-events: a runtime with no transcript Agentic OS reads, observed through what its adapter passes on during the
   * turns Agentic OS runs (activityReach; upgrade plan 3.3). */
  transcript: 'reading' | 'partial' | 'unavailable' | 'not-tracked' | 'runtime-events';
  partialFrom?: ISODate;
  /** reported: a live status source answered. transcript-only: no live source (Codex). unavailable: the live source failed. */
  live: 'reported' | 'transcript-only' | 'unavailable';
  lastReadAt?: ISODate;
  detail?: string;
}

export interface ActivitySessionView {
  key: string;
  provider: ActivityProvider;
  sessionId: string;
  title: string;
  /** "unknown" when no live source answered: never shown as idle. */
  state: AgentState | 'unknown';
  stateSource?: string;
  projectId?: string;
  /** From the agents list: the model it last ran with, its folder and when it was last active. */
  model?: string;
  cwd?: string;
  lastActivityAt?: ISODate;
  latest?: { eventId: string; line: string; at: ISODate; category: ActivityCategory; status: ActivityStatus };
  counts: ActivityCounts;
  coverage: SessionCoverage;
}

export interface ActivityCounts {
  reads: number;
  searches: number;
  edits: number;
  commands: number;
  failures: number;
}

export interface ObservationGap {
  from: ISODate;
  to: ISODate;
  why: string;
}

/** A working-tree change git shows that no observed agent edit accounts for. Never attributed to anyone. */
export interface UnattributedChange {
  path: string;
  rel: string;
  worktree: string;
  projectId?: string;
  /** git's porcelain status (M, A, D, R, ??). */
  status: string;
  mtime?: ISODate;
  checkedAt: ISODate;
}

export interface ActivityCoverage {
  collector: 'running' | 'stopped' | 'disabled';
  lastCollectedAt?: ISODate;
  observingSince?: ISODate;
  sources: number;
  partialSources: number;
  unavailableSources: number;
  liveFeed: { claude: 'reported' | 'unavailable'; codex: 'transcript-only' };
  retentionHours: number;
  /** The working tree was last checked at; absent when it could not be. */
  gitCheckedAt?: ISODate;
}

export interface ActivityFeed {
  enabled: boolean;
  disabledReason?: string;
  checkedAt: ISODate;
  window: { minutes: number; since: ISODate };
  scope: { projectId?: string; session?: string; ns?: string };
  /** Newest first, bounded by `limit`. */
  events: ActivityEvent[];
  /** How many matched before the limit. */
  total: number;
  sessions: ActivitySessionView[];
  coverage: ActivityCoverage;
  gaps: ObservationGap[];
  unattributed: UnattributedChange[];
  /** Working-tree changes older than the window, counted only. */
  olderChanges?: number;
  map?: ActivityMapProjection;
  /** This project's sessions also worked outside its folders: counted, not listed here. */
  outside?: number;
  notes: string[];
}

export interface ActivityEvidence {
  event: ActivityEvent;
  session?: Pick<ActivitySessionView, 'key' | 'title' | 'provider' | 'state'>;
  call?: { tool: string; input: string; at?: ISODate };
  result?: { text: string; isError: boolean; at?: ISODate };
  /** Edits: the change the tool call asked for. Not proof it was applied. */
  proposed?: { format: 'replace' | 'write' | 'patch' | 'multi'; text: string; truncated: boolean };
  /** Edits: the change the provider reported as applied. */
  applied?: { text: string; truncated: boolean; source: string };
  /** The file's uncommitted diff, read from git now: every uncommitted change to it, by anyone. */
  workingTree?: { state: 'changed' | 'clean' | 'untracked' | 'not-a-repo' | 'unavailable' | 'withheld'; text?: string; truncated?: boolean; checkedAt: ISODate; note: string };
  /** Where the conversation opens for it. */
  open: { key: string; offset?: number; eventId?: string; callId?: string; note?: string };
  withheld?: string;
}

/** A project page's compact view of the same events. */
export interface ProjectActivitySummary {
  windowMinutes: number;
  counts: ActivityCounts;
  sessions: number;
  /** Sessions working now, as their live source reports it. */
  working?: number;
  /** Edits the provider confirmed as applied in the window. */
  applied?: number;
  /** Of the sessions seen here, how many transcripts can be read now. */
  reading?: { sessions: number; readable: number };
  latest: Array<{ eventId: string; sessionKey: string; line: string; at: ISODate; status: ActivityStatus; category?: ActivityCategory; op?: string; target?: string; lines?: { add: number; del: number } }>;
  unattributed: number;
  coverageNote?: string;
  checkedAt: ISODate;
}

/** A Canvas card's one line. */
export interface CardActivity {
  line: string;
  /** When the provider recorded it (the call's time while it is open, else its result's). */
  at?: ISODate;
  /** When Agentic OS first read it. */
  observedAt?: ISODate;
  /** The call has no result yet: "observed", not done. */
  open?: boolean;
  category?: ActivityCategory;
  status?: ActivityStatus;
  /** quiet: readable, nothing in the window. unavailable: the transcript cannot be read. */
  state: 'active' | 'quiet' | 'unavailable' | 'partial';
  eventId?: string;
  projectId?: string;
}

// ---------------------------------------------------------------- words (shared so every surface says the same thing)

export const ACTIVITY_KINDS = ['read', 'search', 'edit', 'command', 'failure', 'tool', 'turn', 'session'] as const;
export type ActivityKind = (typeof ACTIVITY_KINDS)[number];
export const ACTIVITY_ID_RE = /^(claude|codex|antigravity|grok|cursor|opencode|local):[0-9a-f][0-9a-f-]{7,63}:[A-Za-z0-9_.:@#-]{1,200}$/i;
/** A session key Live Activity answers for: provider:sessionId, any runtime (upgrade plan 3.3). */
export const ACTIVITY_SESSION_RE = /^(claude|codex|antigravity|grok|cursor|opencode|local):[0-9a-f][0-9a-f-]{7,63}$/i;

export const isFailure = (e: Pick<ActivityEvent, 'status'>) => e.status === 'failed' || e.status === 'declined';

/** Whether an event passes a kind filter (failures pass "failure" whatever their category). */
export function matchesKinds(e: Pick<ActivityEvent, 'category' | 'status'>, kinds: ReadonlySet<string>): boolean {
  if (!kinds.size) return true;
  if (isFailure(e) && kinds.has('failure')) return true;
  return kinds.has(e.category);
}

/** The overlay tone for one event with a file target, or undefined for events the map does not draw. */
export function toneOf(e: Pick<ActivityEvent, 'category' | 'status' | 'change'>): ActivityTone | undefined {
  if (e.category === 'edit') {
    if (e.change?.applied === 'confirmed') return 'edit-applied';
    if (e.change?.applied === 'failed' || e.change?.applied === 'declined' || isFailure(e)) return 'failed';
    return 'edit-pending';
  }
  if (e.category === 'read' || e.category === 'search') return isFailure(e) ? 'failed' : e.category;
  return undefined;
}

const TONE_RANK: Record<ActivityTone, number> = { 'edit-pending': 0, failed: 1, 'edit-applied': 2, read: 3, search: 4, change: 5 };

/**
 * One node's treatment from its events (newest first): the newest edit decides between in progress, applied and
 * failed; otherwise a read or search; a node with only a failed read shows as failed.
 */
export function nodeTone(events: Array<Pick<ActivityEvent, 'category' | 'status' | 'change'>>): ActivityTone | undefined {
  const edit = events.find((e) => e.category === 'edit');
  if (edit) return toneOf(edit);
  const read = events.find((e) => e.category === 'read' || e.category === 'search');
  return read ? toneOf(read) : undefined;
}

export function toneRank(t: ActivityTone): number {
  return TONE_RANK[t];
}

/** The last part of a path, for one-line summaries. */
export function baseName(p: string | undefined): string {
  if (!p) return '';
  const parts = p.split(/[\\/]/).filter(Boolean);
  return parts[parts.length - 1] ?? p;
}

const short = (s: string, max: number) => (s.length > max ? `${s.slice(0, max - 1)}…` : s);

/** What the target is called in a line: a file's name, a command, a search pattern. */
export function targetLabel(e: Pick<ActivityEvent, 'target' | 'category' | 'operation'>, max = 60): string {
  const t = e.target;
  if (t.sensitive) return 'a credentials-like file';
  if (e.category === 'command') return short(t.command ?? e.operation, max);
  if (e.category === 'search') return short(`${t.pattern ? `“${t.pattern}”` : 'files'}${t.path ? ` in ${baseName(t.path)}` : ''}`, max);
  if (t.path) return short(baseName(t.path), max);
  if (t.unresolved) return short(t.unresolved, max);
  return e.operation;
}

/**
 * A line in plain words, present tense while it is open ("Reading routes.ts") and past once a result is recorded
 * ("Read routes.ts"). It never says more than the record does.
 */
export function activityLine(e: Pick<ActivityEvent, 'category' | 'status' | 'change' | 'target' | 'operation' | 'exitCode' | 'transition'> & Partial<Pick<ActivityEvent, 'at' | 'endedAt'>>): string {
  const what = targetLabel(e);
  const open = e.status === 'requested' || e.status === 'running';
  switch (e.category) {
    case 'read':
      return open ? `Reading ${what}` : e.status === 'succeeded' ? `Read ${what}` : isFailure(e) ? `Read of ${what} ${e.status}` : `Read of ${what}: ${statusWord(e)}`;
    case 'search':
      return open ? `Searching ${what}` : e.status === 'succeeded' ? `Searched ${what}` : `Search ${statusWord(e)}: ${what}`;
    case 'edit':
      if (e.change?.applied === 'confirmed') return `${e.change.kind === 'add' ? 'Created' : e.change.kind === 'delete' ? 'Deleted' : 'Edited'} ${what}`;
      if (e.change?.applied === 'failed' || e.status === 'failed') return `Edit of ${what} failed`;
      if (e.change?.applied === 'declined' || e.status === 'declined') return `Edit of ${what} declined`;
      return open ? `Editing ${what}` : `Edit of ${what}: ${statusWord(e)}`;
    case 'command':
      if (open) return `Running ${what}`;
      if (e.status === 'background') return `Started in background: ${what}`;
      return `Ran ${what}${e.exitCode !== undefined ? ` (exit ${e.exitCode})` : e.status === 'succeeded' ? '' : ` (${statusWord(e)})`}`;
    case 'tool':
      return open ? `Running ${e.operation}` : `${e.operation}: ${statusWord(e)}`;
    case 'turn':
      return e.transition?.to === 'started' ? 'Turn started' : e.transition?.to === 'compacted' ? 'Context compacted' : e.transition?.to === 'error' ? `Turn error${e.target.command ? `: ${e.target.command}` : ''}` : `Turn${turnSpan(e)} ${statusWord(e)}`;
    case 'session':
      return `Now ${e.transition?.to ?? 'changed'}${e.transition?.from ? ` (was ${e.transition.from})` : ''}`;
  }
}

/** How long a turn ran, when one event holds both ends (a Codex turn's start and finish share one id, so it is dated at
 * its start): " (14 s)". Empty otherwise, so it never reads as finishing before the work it holds (2026-11-03). */
export function turnSpan(e: Partial<Pick<ActivityEvent, 'at' | 'endedAt'>>): string {
  const ms = e.at && e.endedAt ? Date.parse(e.endedAt) - Date.parse(e.at) : NaN;
  if (!(ms >= 1000)) return '';
  const s = Math.round(ms / 1000);
  return s < 60 ? ` (${s} s)` : s < 3600 ? ` (${Math.round(s / 60)} min)` : ` (${(s / 3600).toFixed(1)} h)`;
}

/** The lifecycle in words, as cautious as the evidence. */
export function statusWord(e: Pick<ActivityEvent, 'status' | 'category' | 'change'>): string {
  if (e.category === 'edit') {
    switch (e.change?.applied) {
      case 'confirmed':
        return 'applied (the provider confirmed it)';
      case 'failed':
        return 'not applied: it failed';
      case 'declined':
        return 'not applied: declined';
      case 'pending':
        return e.status === 'running' ? 'in progress' : 'proposed, not confirmed yet';
      default:
        break;
    }
  }
  switch (e.status) {
    case 'requested':
      return 'requested, no result yet';
    case 'running':
      return 'in progress';
    case 'succeeded':
      return e.category === 'command' ? 'ended without error' : 'succeeded';
    case 'completed':
      return 'finished (no outcome recorded)';
    case 'failed':
      return 'failed';
    case 'declined':
      return 'declined';
    case 'interrupted':
      return 'interrupted';
    case 'background':
      return 'running in the background (completion not recorded here)';
    default:
      return 'outcome not recorded';
  }
}

/**
 * The operation and its outcome in two or three words, for feeds and lists ("Edit applied", "Read", "Command failed").
 * Same evidence rules as statusWord: an edit is "applied" only on the provider's word, exit 0 is "exit 0".
 */
export function opLabel(e: Pick<ActivityEvent, 'category' | 'status' | 'change' | 'exitCode' | 'operation' | 'transition'> & Partial<Pick<ActivityEvent, 'at' | 'endedAt'>>): string {
  const open = e.status === 'requested' || e.status === 'running';
  switch (e.category) {
    case 'read':
      return open ? 'Reading' : e.status === 'succeeded' ? 'Read' : isFailure(e) ? `Read ${e.status}` : 'Read, outcome not recorded';
    case 'search':
      return open ? 'Searching' : e.status === 'succeeded' ? 'Searched' : isFailure(e) ? `Search ${e.status}` : 'Search, outcome not recorded';
    case 'edit':
      if (e.change?.applied === 'confirmed') return e.change.kind === 'add' ? 'Created' : e.change.kind === 'delete' ? 'Deleted' : 'Edit applied';
      if (e.change?.applied === 'failed' || e.status === 'failed') return 'Edit failed';
      if (e.change?.applied === 'declined' || e.status === 'declined') return 'Edit declined';
      return open ? 'Edit proposed' : 'Edit not confirmed';
    case 'command':
      if (open) return 'Running';
      if (e.status === 'background') return 'In background';
      if (e.exitCode !== undefined) return e.exitCode === 0 ? 'Command exit 0' : `Command exit ${e.exitCode}`;
      return e.status === 'succeeded' ? 'Command ended' : e.status === 'failed' ? 'Command failed' : e.status === 'interrupted' ? 'Interrupted' : 'Command finished';
    case 'tool':
      return open ? e.operation : isFailure(e) ? `${e.operation} ${e.status}` : e.operation;
    case 'turn':
      return e.transition?.to === 'started' ? 'Turn started' : e.transition?.to === 'compacted' ? 'Compacted' : e.transition?.to === 'error' ? 'Turn error' : e.status === 'interrupted' ? `Turn${turnSpan(e)} interrupted` : `Turn${turnSpan(e)} ended`;
    case 'session':
      return `Now ${e.transition?.to ?? 'changed'}`;
  }
}

/** "+12 −3" for an applied change whose provider recorded its lines, else undefined. */
export function lineStat(e: Pick<ActivityEvent, 'category' | 'change'>): { add: number; del: number } | undefined {
  return e.category === 'edit' && e.change?.applied === 'confirmed' && e.change.lines ? e.change.lines : undefined;
}

/** Live Activity's windows in minutes; 7 days (2026-11-03) is answered only when retention keeps 168 h. */
export const WINDOW_CHOICES = [15, 60, 360, 1440, 10080] as const;

export function emptyCounts(): ActivityCounts {
  return { reads: 0, searches: 0, edits: 0, commands: 0, failures: 0 };
}

export function countEvent(c: ActivityCounts, e: Pick<ActivityEvent, 'category' | 'status'>): void {
  if (isFailure(e)) c.failures++;
  if (e.category === 'read') c.reads++;
  else if (e.category === 'search') c.searches++;
  else if (e.category === 'edit') c.edits++;
  else if (e.category === 'command') c.commands++;
}
