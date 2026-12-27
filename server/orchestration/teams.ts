import fs from 'node:fs';
import path from 'node:path';
import { randomBytes, randomUUID } from 'node:crypto';
import { coded } from '../lib/http.js';
import { redactSecrets } from '../agents/redact.js';
import type { ManagedSessions } from '../agents/managed/service.js';
import type { FileService } from '../files/service.js';
import type { NotesStore } from '../notes/store.js';
import type { Backend, ManagedAction, ManagedConfig, ManagedSession } from '../../shared/unified.js';
import type { HostTool } from '../agents/managed/host-tools.js';
import { orchestratorTools as buildOrchestratorTools, EXTERNAL_PROTOCOL, orchestratorProtocol } from './orchestrator.js';
import { DELIVERY_WAIT_LABEL, EVERYONE, HANDLE_RE, type DeliveryWait, type Room, type RoomDelivery, type RoomMessage, type RoomVia } from '../../shared/rooms.js';
import {
  collabActionSchema, DEFAULT_RUN_SCOPE, DEPENDENCY_MET, describeAction, extractActions, RUN_SCOPE_BOUNDS, suggestHandle, TASK_STATUS_LABEL, TEAM_LIMITS, TEAM_PARALLEL,
  type ActionRecord, type CollabAction, type ParticipantState, type Team, type TeamActivity, type TeamContextRef, type TeamParticipant, type TeamParticipantView,
  type TeamProjectPlan, type TeamRebind, type TeamRun, type TeamRunScope, type TeamRunState, type TeamSnapshot, type TeamSummary, type TeamTask, type TaskKind, type TaskStatus, type TaskWaitKind, type TeamWorkRoot,
  type ChangeDecision, type IntegrationManifest, type IntegrationRecord, type ManifestEntry, type DeletedTeam, type TeamDeletePlan,
  DEFAULT_DELEGATION, SAVED_DELEGATE_RUNTIMES, DELEGATION_BOUNDS, EXTERNAL_AGENTS, leadProblem, teamRuntimeLimit, PARTICIPANT_STATE_LABEL, type DelegationScope, type ExternalAgentId, type OrchestratorAction, type TeamOrchestrator, turnLimitText, turnsUsedText,
} from '../../shared/teams.js';
import { assignIdentities, nextIdentity, RUNTIME_NAME, runtimeLabel } from '../../shared/identity.js';
import { crewDefaultNetwork, isCrewRuntime } from '../../shared/crew-runtimes.js';
import { localRuntimeOf, localRuntimeOfModel } from '../../shared/local-runtimes.js';
import { ACCESS_LABEL, codexRunsTrusted, defaultAccess, describeAccess, describeConfigChange, describeModelChange, editingTools, effectiveAccess, effectiveApprovals, fitApprovals, NETWORK_LABEL, NETWORK_MODES, ROLE_POLICY, roleWords, runsTrusted, widens, type AccessMode, type NetworkMode } from '../../shared/access.js';
import type { AgentWorktree, FileDiff, SelectiveResult, WorktreeScan, WorktreeService } from './worktrees.js';
import { createHash } from 'node:crypto';
import { clip, overlaps, quote, samePath } from './room-text.js';
import type { RoomState, StoredRoom } from './rooms.js';
import { leanHash, renderFull, type BriefPart, type Gone } from './lean.js';
import { z } from 'zod';
import { appToolsChannel } from '../../shared/runtime-contract.js';
import { SPEND_RULE, spendBeyond, type SpendCap } from './spend-cap.js';
import { isWatcherSender, watcherSettings, WATCH_SOURCES, WATCHER_ROLE, type TeamWatcher, type WatcherInput, type WatchSource } from '../../shared/watchers.js';
import type { TeamEngineExclusionGuard } from './engine-guard.js';

/**
 * Team Workspaces (docs/TEAM-WORKSPACE.md) on top of the room engine. Everything here runs inside the room store's
 * all-or-nothing commit: a team, its tasks, its parsed collaboration actions and its deliveries change together or
 * not at all. Agents influence the team only through the actions block of their own settled replies; what that block
 * may do is decided by the user (status reports always; routing only inside a Team Run the user started, or by an
 * explicit apply). Nothing here starts a runtime, and nothing runs because Agentic OS opened.
 */
/** archivedAgents (2026-11-03): the managed conversations archived together with the team; restore brings them back. */
export type StoredTeam = Team & { key: string; archivedAgents?: string[] };
type StoredTask = TeamTask & { key?: string };
/** What archiving a team's agents did: the conversations archived, and those kept with the reason. */
export type AgentArchive = { archived: string[]; kept: Array<{ who: string; reason: string }> };

export interface TeamCore {
  readonly state: RoomState;
  commit<T>(work: () => T): T;
  append(room: Room, message: Omit<RoomMessage, 'seq' | 'roomId' | 'at'>): RoomMessage;
  room(id: string): StoredRoom;
  messages(roomId: string): RoomMessage[];
  createRoom(input: { key: string; title: string; cwd: string; projectId?: string; teamId?: string; participants: Array<{ id: string; handle: string; provider: Backend; sessionId: string }>; defaultRecipients: string[] }): StoredRoom;
  kick(): void;
  save(): void;
  readOnly(): string | undefined;
  managed: ManagedSessions; files?: FileService; notes?: NotesStore; worktrees?: WorktreeService;
  projects: () => Array<{ id: string; name: string; rootPath?: string; archived?: boolean }>;
  /** A Team Run (or orchestration run) ended: its run-scoped network grants end with it (2026-10-11). */
  runEnded?(runId: string): void;
  /**
   * Called on every halt (2026-10-27): each time a Team Run leaves 'running' for paused, limit, finished or stopped,
   * whoever caused it, the owner’s own pause or stop and a restart's pause included. Windows notifications decide what is news.
   */
  runHalted?(halt: { teamId: string; teamName: string; runId: string; mode?: 'team' | 'orchestrated'; state: Exclude<TeamRunState, 'running'>; reason: string }): void;
  /** Herdr H3 (2026-11-07): a delivery this service cancelled itself, recorded once as an attention event in the same commit. */
  noteDeliveryAttention?(d: RoomDelivery, state: string): void;
  watcherChanged?(teamId: string): void;
  /**
   * Pause everything (upgrade plan 1.2): why new work is held now, or undefined while dispatch is open. While it holds, a
   * Team Run hands out nothing, an Orchestrator's calls that start work are refused as paused, and nothing is refreshed
   * or integrated by a run; the runs themselves stay as they are and carry on when it is released.
   */
  paused?(): string | undefined;
  /** Single-engine mutual exclusion guard shared with orchestration v2 (Must-Hold #7: never two engines on one team). */
  engineGuard?: TeamEngineExclusionGuard;
}

const SETTLED = new Set(['finished', 'failed', 'held', 'cancelled', 'unknown']);
const ACTIVE = new Set(['starting', 'running', 'awaiting-input', 'awaiting-approval', 'interrupt-requested']);
const OPEN: TaskStatus[] = ['proposed', 'todo', 'in-progress', 'review', 'blocked', 'paused'];
const RESERVED = [...EVERYONE, 'user', 'system', 'agentic-os'];
const KIND: Record<TaskKind, string> = { implement: 'Implement', review: 'Review', verify: 'Verify', general: 'Task' };
const PROVIDER: Record<string, string> = RUNTIME_NAME;
const DONE_TEXT: Record<string, string> = { finished: 'finished its turn', failed: 'failed its turn', held: 'was held before input', cancelled: 'was cancelled', unknown: 'ended with an unknown outcome' };
const now = () => new Date().toISOString();
const hex = (bytes: number) => randomBytes(bytes).toString('hex');
const T = (task: Pick<TeamTask, 'number'>) => `T${task.number}`;
/** Marks an Orchestrator answer that asked the user rather than acting (recorded as 'requested'). */
const REQUESTED = '\u0000requested\u0000';

/**
 * The Orchestrator's inbox (Herdr H2, 2026-11-06; pattern after herdr-core ad23942 (Apache-2.0): news counts as seen only
 * once the reader says it looked). Every entry gets a rising seq. A managed Orchestrator's digest still empties it on each
 * wake; an external one's check_updates shows entries until a later call acknowledges them with its cursor (after). The
 * bound is INBOX_KEEP entries; what it drops unread is counted and said, never lost silently.
 */
const INBOX_KEEP = 200, INBOX_SHOWN = 30, INBOX_TEXT = 10_000, INBOX_ANSWERS = 16;
/** How young a teammate's result is held back from a wake while another teammate is still in a turn (holdWake): one room
 * tick (700 ms), so two results under a tick apart always share a wake, as two settled within one tick's window did
 * before. The builder's number (2026-11-13), not the owner's. */
export const WAKE_HOLD_MS = 700;
type InboxEntry = TeamOrchestrator['inbox'][number];
/** Numbers entries an older build saved without a seq, oldest first, before anything new is numbered. Inside a commit. */
function numberInbox(o: TeamOrchestrator) {
  let next = o.inboxNext ?? Math.max(0, ...o.inbox.map(e => e.seq ?? 0)) + 1;
  for (const e of o.inbox) if (e.seq === undefined) e.seq = next++;
  o.inboxNext = next;
}
/** One update for the Orchestrator. Inside a commit. */
function inboxPush(o: TeamOrchestrator, entry: Omit<InboxEntry, 'seq'>) {
  numberInbox(o);
  const seq = o.inboxNext!;
  o.inboxNext = seq + 1;
  o.inbox.push({ ...entry, seq });
  if (o.inbox.length > INBOX_KEEP) { const gone = o.inbox.splice(0, o.inbox.length - INBOX_KEEP).length; o.inboxDropped = { count: (o.inboxDropped?.count ?? 0) + gone, through: seq }; }
}
const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? '' : 's'}`;
const PARTICIPANT_LABEL = PARTICIPANT_STATE_LABEL as Record<string, string>;
/** A delegation scope as the user edits it: every part optional, merged over the current scope. */
type ScopeInput = Partial<Omit<DelegationScope, 'tasks' | 'agents' | 'envelope' | 'limits'>> & { tasks?: Partial<DelegationScope['tasks']>; agents?: Partial<DelegationScope['agents']>; envelope?: Partial<DelegationScope['envelope']>; limits?: Partial<DelegationScope['limits']> };

/** What a teammate can read. Claude's restricted preset checks every file path against its folder; Codex's sandbox
 * confines writes and network but not reads (measured in the installed app on 2026-10-10: Codex teammates read the
 * team's earlier project; Claude teammates were refused by the path policy). */
const readScope = (provider: Backend, config: Pick<ManagedSession['config'], 'access' | 'localRuntime'>): 'folder' | 'wide' => (effectiveAccess(provider, config) === 'restricted' ? 'folder' : 'wide');

/** The network a runtime really has (2026-11-06): Cursor's is not confined on Windows and Local · Hermes' is its own, so
 * both count as On whatever is stored; every other runtime has the network its configuration sets. */
const honestNetwork = (provider: Backend, c: Pick<ManagedConfig, 'network' | 'localRuntime'>): NetworkMode => (provider === 'cursor' || provider === 'opencode' || provider === 'local' && localRuntimeOf(c) === 'hermes' ? 'on' : c.network ?? 'off');

/** The runtime's own confirmation of a conversation's scope on its latest turn (Codex: its sandbox, writable roots and
 * network; Claude: the tools it was started with, how paths are checked and its web access), from what the runtime
 * reported, never from the settings alone (2026-10-11: it said "no network" for Codex agents running with network on).
 * Absent until the conversation's first turn. */
/** What a request or an activity line says of an agent that runs Trusted (review of 2026-11-10): empty for any other. */
export function trustedWords(provider: Backend, config: ManagedConfig, handle: string): string {
  if (provider === 'cursor' || effectiveApprovals(provider, config) !== 'trusted') return '';
  // what Trusted does in this agent's role, runtime by runtime (second review, 2026-11-11: it overstated for some reviewers).
  // In Standard Local a Trusted agent has every tool of its runtime in any role (the owner, 2026-11-12: runsTrusted), so a
  // reviewer there is said to have its Edit role's tools; only a Strata reviewer in Project Restricted keeps that mode's
  const review = config.policy !== 'workspace', all = runsTrusted(provider, config), strata = provider === 'local' && config.localRuntime !== 'hermes';
  const gains = review && all ? ', with every tool of its Edit role though its role does not write' : '';
  const what = provider === 'codex' && effectiveAccess(provider, config) === 'standard' ? `its edits and commands run without asking and act as you (Codex’s own full access, no sandbox)${gains}`
    : strata ? (!editingTools(provider, config) ? 'nothing changes while it reviews in Project Restricted (it has no write tool there)' : effectiveAccess(provider, config) === 'standard' ? `its edits and commands run without asking, its commands as you (unconfined)${gains}` : 'its edits in its folder run without asking')
    : `its edits and commands run without asking and act as you${gains}`;
  return ` @${handle} runs Trusted: ${what}.`;
}
export function scopeVerified(s: Pick<ManagedSession, 'provider' | 'config' | 'effective'>): TeamParticipantView['verified'] {
  const e = s.effective; if (!e) return undefined;
  const r = (e.runtime ?? {}) as Record<string, unknown>;
  // Codex reports the network each turn ran with (ask resolves to on or off by your grants); Claude reports the setting.
  const net = s.config.network ?? 'off', netStale = typeof r.network === 'string' && r.localRuntime !== 'hermes' && (s.provider === 'opencode' ? net !== 'on' || r.network !== 'required On; unconfined' : s.provider === 'claude' ? r.network !== net : net !== 'ask' && r.network !== net);
  // Trusted on or off (2026-11-10): Codex reports the approval policy it ran with (never: its full access), Strata its approvals
  // (Codex: the adapter's own rule, any role; second review, 2026-11-11)
  const trustStale = s.provider === 'codex' && r.access !== 'restricted' && typeof r.approvalPolicy === 'string' && (r.approvalPolicy === 'never') !== codexRunsTrusted(s.config)
    || s.provider === 'local' && r.localRuntime !== 'hermes' && (r.approvals === 'trusted') !== (s.config.approvals === 'trusted' && editingTools(s.provider, s.config))
    || s.provider === 'opencode' && r.approvals !== effectiveApprovals('opencode', s.config);
  const openCodeStale = s.provider === 'opencode' && (r.access !== 'standard' || r.network !== 'required On; unconfined' || r.privateRoom !== true || r.approvals !== effectiveApprovals('opencode', s.config) || typeof r.model === 'string' && r.model !== s.config.model);
  const stale = e.requested !== s.config.policy || (r.access ?? defaultAccess(s.provider)) !== effectiveAccess(s.provider, s.config) || netStale || trustStale || openCodeStale ? ' (confirmed for its earlier settings. Its next reply confirms the current ones.)' : '';
  if (s.provider === 'codex' && r.access === 'restricted') {
    const roots = Array.isArray(r.runtimeWorkspaceRoots) ? r.runtimeWorkspaceRoots.filter((x): x is string => typeof x === 'string').slice(0, 4) : [];
    return { at: e.observedAt, detail: `Codex container confirmed: project-only profile${roots.length ? ` for ${roots.join(', ')}` : ''}, ${e.requested === 'workspace' ? 'reads and writes there' : 'reads there only'}, ${r.network === 'on' ? 'network on (any destination)' : 'no network'}${stale}` };
  }
  if (s.provider === 'codex') {
    const sb = (r.sandbox ?? {}) as { type?: unknown; writableRoots?: unknown; networkAccess?: unknown };
    const roots = Array.isArray(sb.writableRoots) ? sb.writableRoots.filter((x): x is string => typeof x === 'string').slice(0, 4) : [];
    const network = sb.networkAccess === true ? 'network on (any destination)' : 'network off as requested (not enforced for every program on Windows)';
    const what = sb.type === 'workspaceWrite' ? `workspace write${roots.length ? ` in ${roots.join(', ')}` : ''}, ${network}` : sb.type === 'readOnly' ? `read only, ${network}` : sb.type === 'dangerFullAccess' ? `none: its own full access (Trusted), approval policy ${String(r.approvalPolicy ?? 'not reported')}; its edits and commands act as you, network included` : `sandbox ${String(sb.type ?? 'not reported')}`;
    return { at: e.observedAt, detail: `Codex sandbox confirmed: ${what}${stale}` };
  }
  // Grok, Cursor and Local (2026-11-06, teams of every runtime): what each adapter checks before it sends anything. Whether
  // a reviewer's refusals applied is read from what the turn ran with (its mode, or Hermes's editsRefused): a Trusted reviewer
  // runs as its Edit role does since 2026-11-12, and a record from before that reads as its role then did
  if (s.provider === 'grok') {
    const plan = r.permissionMode === 'plan' || (r.permissionMode === undefined && e.requested !== 'workspace');
    const asks = r.approvals === 'trusted' ? 'every request it sends answered with a one-time yes by Lattice Aspect (Trusted)' : r.approvals === 'scoped' ? 'a request wholly inside its folder answered by Lattice Aspect, the rest waiting for you' : 'every edit and command waits for you';
    // its web tools and its own MCP servers as the turn recorded them (2026-11-12: a Trusted Grok's own servers are not
    // denied, and the network On turns its web tools on); a record without them reads as before
    const web = r.webTools === 'on', ownMcp = typeof r.ownMcpServers === 'string' && !r.ownMcpServers.startsWith('denied') ? r.ownMcpServers : undefined;
    const reach = [web ? 'web search and fetch on' : '', ownMcp ? `its own MCP servers ${ownMcp}` : '', web ? (ownMcp ? '' : 'MCP denied') : ownMcp ? 'web search and fetch denied' : 'web search, fetch and MCP denied'].filter(Boolean).join('; ');
    return { at: e.observedAt, detail: `${runtimeLabel('grok')}'s ACP session confirmed before input: started in ${String(r.permissionMode ?? 'its default')} mode, it reported ${String(r.reportedMode ?? 'no mode')} (never always-approve); ${asks}; ${plan ? 'review: anything but reading and searching is refused' : e.requested === 'workspace' ? (r.approvals === 'trusted' ? 'edits answered by Lattice Aspect' : 'edits asked one by one') : 'review, set to Trusted: it runs as its Edit role does'}; ${reach}; not confined to its folder on Windows${stale}` };
  }
  if (s.provider === 'cursor') return { at: e.observedAt, detail: `${runtimeLabel('cursor')}'s chat confirmed before input: its folder matched; ${r.mode === 'plan' ? 'plan mode (read-only, no edits)' : r.force === true ? 'default mode with --force (Trusted: its edits and commands run without asking)' : 'default mode without --force (anything needing approval is refused)'}; sandbox ${String(r.sandbox ?? 'not reported')}; network not confined; no mid-step interrupt${stale}` };
  if (s.provider === 'opencode') {
    const model = typeof r.model === 'string' && r.model.length <= 200 ? r.model : 'the requested model';
    const effort = typeof r.effort === 'string' && r.effort.length <= 80 ? `; effort ${r.effort}` : '';
    const permissions = r.approvals === 'trusted'
      ? 'Trusted: root-session permission requests it sends receive one-time answers; its owner native configuration may also allow actions without an ACP callback'
      : r.approvals === 'scoped'
        ? 'Within scope: complete root-session file requests in the approved workspace receive one-time answers; other requests wait for the owner'
        : 'Ask: each root-session permission request waits for the owner';
    return { at: e.observedAt, detail: `OpenCode ACP confirmed before input: model ${model}${effort}; private Standard Local profile, Network On required and unconfined; ${permissions}; native actions it does not present as ACP requests are not mediated${stale}` };
  }
  if (s.provider === 'local' && r.localRuntime === 'hermes') {
    const refused = typeof r.editsRefused === 'boolean' ? r.editsRefused : e.requested !== 'workspace';
    return { at: e.observedAt, detail: `${runtimeLabel('local')} · Hermes confirmed before input: ${String(r.reportedMode ?? 'its')} mode, ${r.approvals === 'trusted' ? 'every request it sends answered with a one-time yes by Lattice Aspect (Trusted)' : 'every edit it asks about waits for you'}; ${refused ? 'review: edits refused' : e.requested === 'workspace' ? (r.approvals === 'trusted' ? 'edits answered by Lattice Aspect' : 'edits asked one by one') : 'review, set to Trusted: its edits answered as its Edit role\'s are'}; ${Array.isArray(r.mcpServers) && r.mcpServers.length ? `MCP servers passed: ${r.mcpServers.map(String).join(', ')}` : 'no MCP servers passed'}; runs as you, its tools and network not confined${stale}` };
  }
  if (s.provider === 'local') {
    const tools = Array.isArray(r.tools) ? r.tools.filter((x): x is string => typeof x === 'string') : [];
    // its command and web fetch tools (2026-11-11): what the turn reported it offered
    const reach = r.commands ? `commands run as you, unconfined, each ${r.approvals === 'trusted' ? 'without asking (Trusted)' : 'after your approval'}${r.fetch ? '; fetch_page' : ''}` : r.fetch ? 'no shell; fetch_page for web pages' : 'no shell, no network';
    return { at: e.observedAt, detail: `${runtimeLabel('local')} · Strata confirmed before input: ${String(r.model ?? 'its model')} listed on ${String(r.server ?? 'its server')}; ${tools.join(', ') || 'no tools'} run by Lattice Aspect${r.commands ? ', its file tools checked against its folder' : ' in its folder only'}; ${reach}; ${r.approvals === 'ask' ? 'every edit waits for your approval' : r.approvals === 'scoped' ? 'edits in its folder run without asking' : r.approvals === 'trusted' ? `edits in its folder run without asking (Trusted${r.vaultWrites ? '; notes of your vault through the vault\'s write' : ''})` : 'review: no write tools'}${stale}` };
  }
  if (s.provider === 'antigravity' && r.access === 'standard') return { at: e.observedAt, detail: `${runtimeLabel('antigravity')}'s settings confirmed before input: Standard Local, its own tools and rules, no sandbox; ${r.approvals === 'trusted' ? 'every tool runs without asking (Trusted)' : e.requested === 'workspace' ? 'edits accepted in its folder' : 'edits refused (plan mode)'}; mode ${String(r.permissionMode ?? 'not reported')}${stale}` };
  if (s.provider === 'antigravity') return { at: e.observedAt, detail: `${runtimeLabel('antigravity')}'s rules confirmed before input: shell, web and MCP denied; files in its folder only; ${e.requested === 'workspace' ? 'edits accepted there' : 'edits refused (plan mode)'}; mode ${String(r.permissionMode ?? 'not reported')}${stale}` };
  const tools = Array.isArray(r.tools) ? r.tools.filter((x): x is string => typeof x === 'string') : [];
  const own = tools.filter(t => t !== 'AskUserQuestion' && !t.startsWith('mcp__')), host = tools.some(t => t.startsWith('mcp__agentic_os__'));
  const paths = r.access === 'standard' ? 'Edits are checked against its folder. Reads and shell commands aren\'t limited' : 'Every path is checked against its folder';
  const web = r.network === 'on' ? 'Web requests run without asking' : r.network === 'ask' ? 'Web requests wait for your approval or a grant' : 'No web tools';
  return { at: e.observedAt, detail: `Claude confirmed its tools: ${own.join(', ') || 'no file tools'}${host ? ', and the app\'s tools' : ''}. ${paths}. ${web}.${stale}` };
}

export const TEAM_PROTOCOL = [
  'Team protocol (from Lattice Aspect): report on your assigned task by ending your reply with one fenced block in exactly this form:',
  '```agentic-os-actions',
  '[{"action":"complete","task":"T1","summary":"what you did and why it meets the criteria","files":["path/you/changed.js"],"tests":[{"command":"node check.js","result":"pass: 3 checks"}]}]',
  '```',
  'Other actions you may include in the same JSON array:',
  '- {"action":"request_review","task":"T1","to":"handle","note":"what to look at"} (hand your finished task in for review)',
  '- {"action":"request_changes","task":"T1","findings":[{"severity":"medium","file":"a.js","line":3,"text":"what is wrong and how to fix it"}],"note":"summary"} (only while you review or verify T1)',
  '- {"action":"handoff","task":"T2","to":"handle","note":"why"} · {"action":"blocked","task":"T1","reason":"what you need"}',
  '- {"action":"propose_task","title":"…","owner":"handle","kind":"implement|review|verify|general","acceptance":["…"],"dependsOn":["T1"]}',
  'Report only on tasks you own, or request changes on the task you are reviewing. Handles are listed in the team brief, without "@". Mentioning a teammate in prose routes no work: only this block is read for that, and the user\'s Team Run settings decide what it may do (on an open floor everyone reads your reply anyway). Leave the block out when you have nothing to report.',
].join('\n');

export class TeamService {
  constructor(private readonly core: TeamCore) {}
  private get s() { return this.core.state; }

  // ------------------------------------------------------------ lookups

  team(id: string): StoredTeam { const t = this.s.teams.find(x => x.id === id); if (!t) throw coded('Team not found.', 'NOT_FOUND'); return t; }
  /** Read-only (Herdr H2, 2026-11-06): whether a team was already created under this idempotency key (a gateway replay). */
  createdUnder(key: string): boolean { return this.s.teams.some(t => t.key === key); }
  /** The handles an earlier add_team_members request with this key added, if any (Herdr H2, 2026-11-06). */
  memberRequest(teamId: string, key: string): string[] | undefined { return this.team(teamId).mcpRequests?.find(r => r.key === key)?.handles; }
  /** Records an add_team_members request once its members are in the team, so its retry is a replay. Last 20 kept. */
  noteMemberRequest(teamId: string, key: string, handles: string[]) {
    const team = this.team(teamId);
    if (team.mcpRequests?.some(r => r.key === key)) return;
    this.core.commit(() => { (team.mcpRequests ??= []).push({ key, handles, at: now() }); if (team.mcpRequests.length > 20) team.mcpRequests.splice(0, team.mcpRequests.length - 20); });
  }
  private live(id: string) {
    const ro = this.core.readOnly(); if (ro) throw coded(ro, 'UNAVAILABLE');
    const t = this.team(id); if (t.archivedAt) throw coded('This team is archived.', 'CONFLICT');
    if (t.rebind?.state === 'preparing') throw coded(`The team is moving to project "${t.rebind.to.projectName}". Wait for the move to finish.`, 'CONFLICT');
    return t;
  }
  /** A project change is being prepared: nothing new starts and nothing on the team changes until it ends. */
  moving(team: Pick<Team, 'rebind'> | undefined): boolean { return team?.rebind?.state === 'preparing'; }
  private tasksOf(teamId: string): StoredTask[] { return this.s.tasks.filter(t => t.teamId === teamId); }
  private findTask(team: Team, ref: string): StoredTask | undefined {
    const n = /^T(\d{1,4})$/i.exec(ref.trim())?.[1];
    return this.tasksOf(team.id).find(t => t.id === ref || (n !== undefined && t.number === Number(n)));
  }
  private task(team: Team, ref: string) { const t = this.findTask(team, ref); if (!t) throw coded(`${ref} is not a task of this team.`, 'NOT_FOUND'); return t; }
  private member(team: Team, ref: string | undefined): TeamParticipant | undefined {
    if (!ref) return undefined;
    const h = ref.replace(/^@/, '').toLowerCase();
    return team.participants.find(p => !p.removedAt && (p.id === ref || p.handle === h));
  }
  private activeMember(team: Team, ref: string) { const p = this.member(team, ref); if (!p) throw coded(`No active teammate is called ${ref.startsWith('@') ? ref : `@${ref}`}.`, 'BAD_REQUEST'); return p; }
  private handleOf(team: Team, id?: string) {
    const p = team.participants.find(x => x.id === id); if (p) return `@${p.handle}`;
    const x = team.orchestrator?.external;
    return x && id === team.orchestrator!.participantId ? `${x.name} (${x.platform})` : id === 'user' ? 'the user' : 'a former teammate';
  }
  private rooms(team: Team) { return this.s.rooms.filter(r => r.teamId === team.id); }
  private open(team: Team) { const ids = new Set(this.rooms(team).map(r => r.id)); return this.s.deliveries.filter(d => ids.has(d.roomId) && !SETTLED.has(d.state)); }
  private openFor(task: TeamTask) { return this.s.deliveries.filter(d => d.taskId === task.id && !SETTLED.has(d.state)); }
  private session(id: string, cwd?: string): ManagedSession {
    const s = this.core.managed.get(id);
    if (s.archivedAt) throw coded('Restore the archived conversation before adding it to a team.', 'BAD_REQUEST');
    // The team's folder itself, or that project's own agent worktree (an editing teammate in isolation).
    if (cwd && !samePath(s.cwd, cwd) && !this.core.worktrees?.isAgentWorktree(s.cwd, cwd)) throw coded('Each teammate must use the team’s project folder or a separate working copy of that project.', 'BAD_REQUEST');
    return s;
  }
  /** A teammate of a team without a project: a conversation without a project, in its own app-owned folder. */
  private scratchSession(id: string): ManagedSession {
    const s = this.session(id);
    if (s.projectId) throw coded('Link the team to a project first. Until then, each teammate needs a folder the app created for it.', 'BAD_REQUEST');
    return s;
  }
  /** The teammate's conversation, checked against the team's binding (its project folder, or no project). */
  private memberSession(team: Pick<Team, 'projectId' | 'cwd'>, id: string) { return !team.projectId && !team.cwd ? this.scratchSession(id) : this.session(id, team.cwd); }
  /** The worktree a session works in, as the team records it (absent for the team's shared folder). */
  private workRootOf(s: ManagedSession): { workRoot?: TeamWorkRoot } {
    const wt = this.core.worktrees?.describe(s.cwd);
    return wt ? { workRoot: { path: wt.path, cwd: wt.cwd, branch: wt.branch, base: wt.base, baseAt: wt.baseAt } } : {};
  }
  private parallel(value: number | undefined) {
    const n = value ?? TEAM_PARALLEL.default;
    if (!Number.isInteger(n) || n < TEAM_PARALLEL.min || n > TEAM_PARALLEL.max) throw coded(`For Teammates at once, enter a whole number from ${TEAM_PARALLEL.min} to ${TEAM_PARALLEL.max}.`, 'BAD_REQUEST');
    return n;
  }
  private writes(p: TeamParticipant) { try { return this.core.managed.get(p.sessionId).config.policy === 'workspace'; } catch { return false; } }
  private folderOf(team: Team, p: TeamParticipant) { try { return this.core.managed.get(p.sessionId).cwd; } catch { return p.workRoot?.cwd ?? team.cwd; } }
  private checkHandle(team: Pick<Team, 'participants'> | undefined, handle: string, except?: string) {
    if (!HANDLE_RE.test(handle) || RESERVED.includes(handle)) throw coded(`Choose a different name for @${handle}. Start with a lowercase letter and use lowercase letters, digits and dashes.`, 'BAD_REQUEST');
    if (team?.participants.some(p => !p.removedAt && p.handle === handle && p.id !== except)) throw coded(`Another teammate uses @${handle}. Choose a different name.`, 'CONFLICT');
  }
  private activity(team: Team, kind: TeamActivity['kind'], text: string, by: string, extra: Partial<Pick<TeamActivity, 'taskId' | 'roomId' | 'seq'>> = {}) {
    this.s.activity.push({ id: randomUUID(), teamId: team.id, at: now(), kind, text: clip(text, 600), by, ...extra });
    const mine = this.s.activity.filter(a => a.teamId === team.id);
    if (mine.length > TEAM_LIMITS.activity) { const drop = new Set(mine.slice(0, mine.length - TEAM_LIMITS.activity)); this.s.activity = this.s.activity.filter(a => !drop.has(a)); }
  }
  private touch(team: Team, revise = true) { team.updatedAt = now(); if (revise) team.revision++; }

  // ------------------------------------------------------------ teams and participants

  /** Which managed conversations belong to a team, active or archived (2026-10-11): an Orchestrator attaches only the rest. */
  members(): Array<{ sessionId: string; teamId: string; team: string; archived: boolean }> {
    return this.s.teams.flatMap(t => t.participants.filter(p => !p.removedAt).map(p => ({ sessionId: p.sessionId, teamId: t.id, team: t.name, archived: !!t.archivedAt })));
  }
  /** Every worktree a team that still exists lists: each teammate's own, and the ones its earlier project bindings left
   * (upgrade plan 1.6). The checkout inventory reads from this which team a worktree belongs to; one that no team lists
   * any more belonged to a deleted team. Read-only. */
  worktrees(): Array<{ path: string; teamId: string; team: string; handle: string; archived: boolean }> {
    return this.s.teams.flatMap(t => t.participants.flatMap(p => [p.workRoot?.path, ...(p.formerSessions ?? []).map(f => f.worktree?.path)].filter((x): x is string => !!x).map(dir => ({ path: dir, teamId: t.id, team: t.name, handle: p.handle, archived: !!t.archivedAt }))));
  }
  /**
   * A teammate's configuration changed through the managed configure route (2026-11-07, the owner: "I also need to be able to
   * edit the permissions of created teams after their creation"). The team records what changed, in the permissions
   * editor's words, and its roster reads the new configuration at once; the change itself was already stored, compared
   * and swapped by the managed service, and applies to the teammate's next turn. The team's revision is untouched: what
   * the team tells its agents did not change.
   */
  noteConfigured(session: ManagedSession, before: ManagedConfig) {
    if (this.ownConfigure) return; // an Orchestrator's reconfigure, or an approved request of its, writes its own line
    const permissions = describeConfigChange(session.provider, before, session.config), model = describeModelChange(before, session.config);
    if (!permissions.length && !model) return;
    for (const team of this.s.teams) {
      const p = team.participants.find(x => !x.removedAt && x.sessionId === session.id);
      if (!p || team.archivedAt) continue;
      const parts = [...(model ? [`You changed @${p.handle}'s model to ${model}.`] : []), ...(permissions.length ? [`You changed @${p.handle}'s permissions: ${permissions.join('; ')}. It applies from its next reply.`] : [])];
      this.core.commit(() => { this.touch(team, false); this.activity(team, 'participant', parts.join(' '), 'user'); });
    }
  }
  private ownConfigure = false;
  /** A configure the team itself records (the Orchestrator's envelope, an approved request): noteConfigured stays quiet. */
  private configureOwn(sessionId: string, revision: number, config: ManagedConfig) {
    this.ownConfigure = true;
    try { return this.core.managed.configure(sessionId, revision, config, true); } finally { this.ownConfigure = false; }
  }
  /** What the Orchestrators of active teams ask the user (2026-10-11): for the global Needs-you list. */
  needs(): Array<{ id: string; teamId: string; teamName: string; title: string; kind: string; createdAt: string }> {
    const live = new Map(this.s.teams.filter(t => !t.archivedAt && t.orchestrator).map(t => [t.id, t.name]));
    return (this.s.orchestratorRequests ?? []).filter(r => r.state === 'pending' && live.has(r.teamId)).map(r => ({ id: r.id, teamId: r.teamId, teamName: live.get(r.teamId)!, title: r.title, kind: r.kind, createdAt: r.createdAt })).slice(-50);
  }

  /** Active teams (archived: the archived ones instead), newest first. */
  list(filter: { archived?: boolean } = {}): TeamSummary[] {
    return this.s.teams.filter(t => (filter.archived ? !!t.archivedAt : !t.archivedAt)).map(t => {
      const members = t.participants.filter(p => !p.removedAt);
      const working = members.filter(p => { try { return ACTIVE.has(this.core.managed.get(p.sessionId).execution); } catch { return false; } }).length;
      const tasks = this.tasksOf(t.id), project = t.projectId ? this.core.projects().find(p => p.id === t.projectId) : undefined;
      return { id: t.id, name: t.name, objective: clip(t.objective, 300), ...(t.projectId ? { projectId: t.projectId } : {}), ...(project ? { projectName: project.name } : {}), cwd: t.cwd, participants: members.length, working, ...(t.run ? { run: t.run.state } : {}), updatedAt: t.updatedAt,
        ...(t.archivedAt ? { archivedAt: t.archivedAt } : {}), tasks: { open: tasks.filter(x => OPEN.includes(x.status)).length, done: tasks.filter(x => x.status === 'done').length, total: tasks.length }, conversations: t.conversations.length, ...(t.orchestrator ? { orchestrated: true } : {}) };
    }).sort((a, b) => (filter.archived ? (b.archivedAt ?? '').localeCompare(a.archivedAt ?? '') : b.updatedAt.localeCompare(a.updatedAt)));
  }

  /**
   * Read-only, for Home's digest (upgrade plan 2.5): per teammate conversation (its managed session key), the files its
   * turns changed after `since`, as recordChanges took them from the turn's repository evidence, and the tests it
   * reported in its completions (the agent's own report: nothing here ran them). Newest last; paths once each.
   */
  workSince(since: string): Array<{ sessionKey: string; team: string; changes: string[]; tests: Array<{ command: string; result: string }> }> {
    const out = new Map<string, { sessionKey: string; team: string; changes: string[]; tests: Array<{ command: string; result: string }> }>();
    for (const a of this.s.artifacts) {
      if (a.at <= since || (a.kind !== 'change' && a.kind !== 'test') || !a.by) continue;
      const team = this.s.teams.find(t => t.id === a.teamId), p = team?.participants.find(x => x.id === a.by);
      if (!team || !p) continue;
      const sessionKey = `${p.provider}:${p.sessionId}`;
      const w = out.get(sessionKey) ?? { sessionKey, team: team.name, changes: [], tests: [] };
      out.set(sessionKey, w);
      if (a.kind === 'change' && !w.changes.includes(a.path ?? a.label)) w.changes.push(a.path ?? a.label);
      if (a.kind === 'test') w.tests.push({ command: a.label, result: a.detail ?? '' });
    }
    return [...out.values()];
  }

  /**
   * What create() refuses before it looks at any conversation: a store it cannot write, the name and objective, the team
   * limit, the number of participants and each handle named (usable, and not twice). Starter projects (upgrade plan C) ask
   * this before they make the conversations a team will hold, so nothing is made for a team that would be refused.
   */
  checkCreate(input: { name: string; objective: string; participants: ReadonlyArray<{ handle?: string }> }): void {
    const name = input.name.trim(), objective = input.objective.trim();
    const ro = this.core.readOnly(); if (ro) throw coded(ro, 'UNAVAILABLE');
    if (!name || name.length > TEAM_LIMITS.name) throw coded(`Enter a team name with 1 to ${TEAM_LIMITS.name} characters.`, 'BAD_REQUEST');
    if (objective.length > TEAM_LIMITS.objective) throw coded(`Keep the objective to ${TEAM_LIMITS.objective} characters or fewer.`, 'TOO_LARGE');
    if (this.s.teams.filter(t => !t.archivedAt).length >= TEAM_LIMITS.teams) throw coded('You’ve reached the team limit. Archive a team first.', 'TOO_LARGE');
    if (!input.participants.length || input.participants.length > TEAM_LIMITS.participants) throw coded(`Choose 1 to ${TEAM_LIMITS.participants} teammates.`, 'BAD_REQUEST');
    const draft: Pick<Team, 'participants'> = { participants: [] };
    for (const p of input.participants) {
      const handle = p.handle?.trim().replace(/^@/, '').toLowerCase();
      if (!handle) continue;
      this.checkHandle(draft, handle);
      draft.participants.push({ id: `p${draft.participants.length}`, handle } as Team['participants'][number]);
    }
  }
  /** A new team creates its main conversation and sends nothing: no agent hears of it until the user addresses it. */
  create(input: { idempotencyKey: string; name: string; objective: string; participants: Array<{ sessionId: string; handle?: string; role?: string }>; conversationTitle?: string; parallel?: number; isolation?: 'worktree' | 'shared'; projectId?: string | null; createdBy?: string; createdVia?: string; objectiveFrom?: 'file' }): TeamSnapshot {
    const name = input.name.trim(), objective = input.objective.trim();
    const prior = this.s.teams.find(t => t.key === input.idempotencyKey);
    if (prior) {
      const same = prior.name === name && prior.participants.length === input.participants.length && input.participants.every((p, i) => prior.participants[i]?.sessionId === p.sessionId);
      if (!same) throw coded('This request was already used to create a different team. Nothing was changed.', 'CONFLICT');
      return this.snapshot(prior.id);
    }
    this.checkCreate({ name, objective, participants: input.participants });
    if (new Set(input.participants.map(p => p.sessionId)).size !== input.participants.length) throw coded('Each teammate needs its own conversation. Two teammates can\'t share one.', 'BAD_REQUEST');
    const parallel = this.parallel(input.parallel);
    // The team's folder is its project's folder (chosen explicitly, or the first teammate's); editing teammates may each
    // work in their own worktree of it. Without a project the team has no shared folder: each teammate works in its own
    // app-owned folder until the user binds the team to a project (changeProject).
    const first = this.session(input.participants[0]!.sessionId);
    const projectId = input.projectId === null ? undefined : input.projectId ?? first.projectId;
    const project = projectId ? this.core.projects().find(p => p.id === projectId && p.rootPath && !p.archived) : undefined;
    if (input.projectId && !project) throw coded('Choose a project with a folder on this PC. Add the project to Lattice Aspect first if it’s missing.', 'BAD_REQUEST');
    const root = project?.rootPath ?? (projectId ? first.cwd : ''), sessions = input.participants.map(p => projectId ? this.session(p.sessionId, root) : this.scratchSession(p.sessionId));
    const draft: Pick<Team, 'participants'> = { participants: [] }, at = now();
    for (const [i, p] of input.participants.entries()) {
      const role = (p.role ?? '').trim().slice(0, TEAM_LIMITS.role) || 'Teammate';
      const handle = p.handle?.trim().replace(/^@/, '').toLowerCase() || suggestHandle(role !== 'Teammate' ? role : sessions[i]!.provider, draft.participants.map(x => x.handle));
      this.checkHandle(draft, handle);
      draft.participants.push({ id: `p${hex(4)}`, handle, role, sessionId: sessions[i]!.id, provider: sessions[i]!.provider, joinedAt: at, color: nextIdentity(draft.participants), ...this.workRootOf(sessions[i]!) });
    }
    const hasParticipantWorktree = draft.participants.some(p => p.workRoot);
    if (input.isolation === 'shared' && hasParticipantWorktree) {
      throw coded('Choose separate working copies for this team. One teammate already has a separate copy.', 'CONFLICT');
    }
    const id = hex(16);
    this.core.commit(() => {
      const isolation = input.isolation ?? (hasParticipantWorktree ? 'worktree' : 'shared');
      const team: StoredTeam = { id, key: input.idempotencyKey, version: 1, name, objective, ...(projectId ? { projectId } : {}), ...(input.createdVia ? { createdVia: input.createdVia } : {}), ...(input.objectiveFrom && objective ? { objectiveFrom: input.objectiveFrom } : {}), cwd: root, parallel, isolation, integrations: [], participants: draft.participants, conversations: [], decisions: [], context: { refs: [], revision: 0 }, runs: [], bindings: [{ number: 1, ...(projectId ? { projectId } : {}), ...(project ? { projectName: project.name } : {}), cwd: root, at, by: 'created' }], revision: 1, createdAt: at, updatedAt: at };
      const room = this.core.createRoom({ key: `team:${id}:main`, title: input.conversationTitle?.trim().slice(0, 160) || 'Team conversation', cwd: root, projectId, teamId: id, participants: draft.participants.map(p => ({ id: p.id, handle: p.handle, provider: p.provider, sessionId: p.sessionId })), defaultRecipients: [draft.participants[0]!.id] });
      team.conversations.push(room.id);
      this.s.teams.push(team);
      this.activity(team, 'team', `${input.createdBy ? `${input.createdBy} created` : 'You created'} the team with ${draft.participants.map(p => `@${p.handle} (${p.role}${p.workRoot ? ', own worktree' : ''})`).join(', ')}; up to ${parallel} teammates work at once.${projectId ? '' : ' No project is linked yet, so each teammate works in a folder the app made for it until you link one.'}`, 'user');
    });
    return this.snapshot(id);
  }
  /** The team a create request with this exact idempotency key made, if any (read-only). */
  keyed(idempotencyKey: string): { id: string; name: string } | undefined {
    const t = this.s.teams.find(x => x.key === idempotencyKey);
    return t ? { id: t.id, name: t.name } : undefined;
  }
  /**
   * Takes back a team that was just made and never used (starter projects, when a later step of the same request fails):
   * no message in its conversations, no delivery, task, action, run or file record. Its record, its conversations and its
   * activity go, in one commit, and no tombstone is written (nothing of it was ever seen working). Anything used refuses.
   * Returns the removed conversations (their unsent drafts go with them, RoomsService.withdrawTeam), or undefined when no
   * team has this key.
   */
  withdrawCreated(idempotencyKey: string): string[] | undefined {
    const team = this.s.teams.find(x => x.key === idempotencyKey);
    if (!team) return undefined;
    const ids = new Set(this.rooms(team).map(r => r.id));
    const used = team.run || team.runs.length || this.s.messages.some(m => ids.has(m.roomId)) || this.s.deliveries.some(d => ids.has(d.roomId)) || this.s.tasks.some(t => t.teamId === team.id) || this.s.actions.some(a => a.teamId === team.id) || this.s.artifacts.some(a => a.teamId === team.id);
    if (used) throw coded('You can’t undo creating a team that’s already been used.', 'CONFLICT');
    this.core.commit(() => {
      this.s.teams = this.s.teams.filter(t => t.id !== team.id);
      this.s.rooms = this.s.rooms.filter(r => !ids.has(r.id));
      for (const id of ids) delete this.s.nextSeq[id];
      this.s.activity = this.s.activity.filter(a => a.teamId !== team.id);
    });
    return [...ids];
  }

  update(teamId: string, patch: { name?: string; objective?: string; parallel?: number }): TeamSnapshot {
    const team = this.live(teamId), name = patch.name?.trim(), objective = patch.objective?.trim(), parallel = patch.parallel === undefined ? undefined : this.parallel(patch.parallel);
    if (name !== undefined && (!name || name.length > TEAM_LIMITS.name)) throw coded(`Enter a team name with 1 to ${TEAM_LIMITS.name} characters.`, 'BAD_REQUEST');
    if (objective !== undefined && objective.length > TEAM_LIMITS.objective) throw coded(`Keep the objective to ${TEAM_LIMITS.objective} characters or fewer.`, 'TOO_LARGE');
    this.core.commit(() => {
      if (name !== undefined && name !== team.name) { team.name = name; this.activity(team, 'team', `You renamed the team "${name}".`, 'user'); }
      const changed = objective !== undefined && objective !== team.objective;
      if (changed) { team.objective = objective!; this.activity(team, 'team', 'You changed the objective.', 'user'); }
      // saved by the owner, changed or not: the objective is his from now on (a shared file's text was marked as the file's)
      if (objective !== undefined && team.objectiveFrom) { delete team.objectiveFrom; if (!changed) this.activity(team, 'team', 'You confirmed the objective that came from a shared file.', 'user'); }
      if (parallel !== undefined && parallel !== (team.parallel ?? TEAM_PARALLEL.default)) { team.parallel = parallel; this.activity(team, 'team', `You set the team to ${parallel} teammate${parallel === 1 ? '' : 's'} at once.`, 'user'); }
      this.touch(team);
    });
    this.core.kick();
    return this.snapshot(teamId);
  }

  /** Out of the active list, everything kept: conversations, tasks, decisions, files, integration history and provenance.
   * Its open Team Run (or orchestration) stops; nothing is sent. Restore brings it back exactly as it was. */
  archive(teamId: string): TeamSummary[] {
    const team = this.live(teamId);
    if (this.open(team).length) throw coded('Wait for all running and queued replies to finish or cancel them before archiving this team.', 'CONFLICT');
    if (this.tasksOf(team.id).some(t => t.integration?.state === 'running')) throw coded('Wait for the app to finish adding changes to the project before archiving this team.', 'CONFLICT');
    this.core.commit(() => {
      if (team.run && ['running', 'paused', 'limit'].includes(team.run.state)) this.halt(team, 'stopped', 'The team was archived.');
      const at = now(), together: string[] = [];
      team.archivedAt = at;
      // Only the conversations archived here come back with the team; one archived on its own stays archived.
      for (const room of this.rooms(team)) if (!room.archivedAt) { room.archivedAt = at; room.revision++; together.push(room.id); }
      team.archivedRooms = together;
      this.activity(team, 'team', 'You archived the team. Its conversations, tasks, decisions, files and change history were all kept. Restore it to continue.', 'user');
    });
    return this.list();
  }

  /**
   * Archive the team and, when asked (2026-11-03, the "also archive its agents" box), its teammates' managed conversations
   * too. Nothing is deleted: archived agents keep their history and come back with the team or from the restore list. A
   * conversation that is also a teammate in another active team, or is not settled, is kept and reported.
   */
  archiveWith(teamId: string, opts: { archiveAgents?: boolean } = {}): { teams: TeamSummary[]; agents: AgentArchive } {
    const teams = this.archive(teamId);
    return { teams, agents: opts.archiveAgents ? this.archiveAgentsOf(teamId) : { archived: [], kept: [] } };
  }
  /** An archived team's agents archived too; they are remembered so restoring the team brings them back. */
  archiveAgentsOf(teamId: string): AgentArchive {
    const team = this.team(teamId) as StoredTeam;
    if (!team.archivedAt) throw coded('Archive the team first. This also archives its agents.', 'CONFLICT');
    const agents = this.archiveAgents(team.id, this.currentMembers(team));
    if (agents.archived.length) this.core.commit(() => { team.archivedAgents = [...new Set([...(team.archivedAgents ?? []), ...agents.archived])]; this.activity(team, 'team', `You also archived ${agents.archived.length} of its agents' conversations; restoring the team brings them back.`, 'user'); });
    return agents;
  }

  /** The teammates still in the team (not removed): whose conversations "its agents" means. */
  private currentMembers(team: Team) { return team.participants.filter(p => !p.removedAt).map(p => ({ sessionId: p.sessionId, who: `@${p.handle}` })); }
  /** Archives each conversation that is settled and in no other active team; the rest are kept with the reason. */
  private archiveAgents(teamId: string | undefined, sessions: Array<{ sessionId: string; who: string }>): AgentArchive {
    const elsewhere = new Set(this.s.teams.filter(t => t.id !== teamId && !t.archivedAt).flatMap(t => t.participants.filter(p => !p.removedAt).map(p => p.sessionId)));
    const archived: string[] = [], kept: AgentArchive['kept'] = [];
    for (const s of sessions) {
      let m: ManagedSession;
      try { m = this.core.managed.get(s.sessionId); } catch { continue; }
      if (m.archivedAt) continue;
      if (elsewhere.has(m.id)) { kept.push({ who: s.who, reason: 'is a teammate in another active team' }); continue; }
      const why = this.core.managed.unsettledReason(m.id);
      if (why) { kept.push({ who: s.who, reason: why }); continue; }
      try { this.core.managed.archive(m.id); archived.push(m.id); } catch (e) { kept.push({ who: s.who, reason: (e as Error).message }); }
    }
    return { archived, kept };
  }

  /** Back into the active list, as it was archived: no Team Run resumes and nothing is sent. */
  restore(teamId: string): TeamSnapshot {
    const ro = this.core.readOnly(); if (ro) throw coded(ro, 'UNAVAILABLE');
    const team = this.team(teamId);
    if (!team.archivedAt) throw coded('This team is not archived.', 'CONFLICT');
    if (this.s.teams.filter(t => !t.archivedAt).length >= TEAM_LIMITS.teams) throw coded(`You can have up to ${TEAM_LIMITS.teams} active teams. Archive one first.`, 'TOO_LARGE');
    this.core.commit(() => {
      const was = team.archivedAt!, marked = team.archivedRooms ? new Set(team.archivedRooms) : undefined;
      // The rooms archived with it come back (a team archived before 2026-10-11 has no list: those archived within
      // seconds of the team itself).
      for (const room of this.rooms(team)) {
        const withTeam = marked ? marked.has(room.id) : !!room.archivedAt && Math.abs(Date.parse(room.archivedAt) - Date.parse(was)) < 5000;
        if (room.archivedAt && withTeam) { delete room.archivedAt; room.revision++; }
      }
      // The agents archived with it (the "also archive its agents" box) come back too; one archived on its own stays.
      for (const id of (team as StoredTeam).archivedAgents ?? []) { try { if (this.core.managed.get(id).archivedAt) this.core.managed.unarchive(id); } catch { /* gone */ } }
      delete team.archivedAt; delete team.archivedRooms; delete (team as StoredTeam).archivedAgents; team.updatedAt = now();
      this.activity(team, 'team', 'You restored the team. Its conversations, tasks and history are as they were; no Team Run resumed and nothing was sent.', 'user');
    });
    return this.snapshot(teamId);
  }

  /** The managed conversations a team has used: each teammate's current one and those of earlier project bindings. */
  private teamSessions(team: Team): Array<{ sessionId: string; who: string; former: boolean }> {
    const out: Array<{ sessionId: string; who: string; former: boolean }> = [];
    for (const p of team.participants) {
      out.push({ sessionId: p.sessionId, who: `@${p.handle}${p.removedAt ? ' (removed)' : ''}`, former: false });
      for (const f of p.formerSessions ?? []) out.push({ sessionId: f.sessionId, who: `@${p.handle} (earlier project)`, former: true });
    }
    return out;
  }

  /**
   * What deleting the team would remove and keep, and what blocks it now (a dry run: nothing changes). Deletion removes
   * the team record and its team-owned metadata only; managed conversations, native histories, worktrees, repositories and
   * user files stay. Refused while any of its work is active or any of its runtimes is unresolved.
   */
  deletePlan(teamId: string): TeamDeletePlan {
    const team = this.team(teamId), rooms = this.rooms(team), ids = new Set(rooms.map(r => r.id));
    const messages = this.s.messages.filter(m => ids.has(m.roomId)).length, deliveries = this.s.deliveries.filter(d => ids.has(d.roomId));
    const tasks = this.tasksOf(team.id), actions = this.s.actions.filter(a => a.teamId === team.id).length, activity = this.s.activity.filter(a => a.teamId === team.id).length;
    const artifacts = this.s.artifacts.filter(a => a.teamId === team.id).length, records = tasks.reduce((n, t) => n + (t.integrationHistory?.length ?? 0), 0);
    const removes: TeamDeletePlan['removes'] = [
      { what: 'Team record', count: 1, detail: `"${team.name}": its objective, roster, ${team.decisions.length} decision${team.decisions.length === 1 ? '' : 's'}, shared context selection and ${team.runs.length + (team.run ? 1 : 0)} Team Run record${team.runs.length + (team.run ? 1 : 0) === 1 ? '' : 's'}${team.orchestrator ? ', the Orchestrator\'s delegation limits and its action log' : ''}` },
      { what: 'Team conversations', count: rooms.length, detail: `${messages} message${messages === 1 ? '' : 's'} of the team's shared conversations in Lattice Aspect (each agent's own conversation keeps its history)` },
      { what: 'Tasks', count: tasks.length, detail: `with their results, review feedback, links and ${records} integration record${records === 1 ? '' : 's'} (the integrated changes stay in the project)` },
      { what: 'Activity records', count: activity + actions + artifacts + deliveries.length, detail: `${activity} activity entries, ${actions} agent actions, ${artifacts} file and test records, ${deliveries.length} delivery records` },
    ];
    const sessions = this.teamSessions(team), keptSessions: string[] = [];
    for (const s of sessions) { try { const m = this.core.managed.get(s.sessionId); keptSessions.push(`${s.who}: "${m.title}" (${PROVIDER[m.provider] ?? m.provider}${m.archivedAt ? ', archived' : ''})`); } catch { /* gone already */ } }
    const worktrees = [...new Set(team.participants.flatMap(p => [p.workRoot?.path, ...(p.formerSessions ?? []).map(f => f.worktree?.path)]).filter((x): x is string => !!x))];
    const keeps: TeamDeletePlan['keeps'] = [
      { what: 'Managed conversations', detail: 'Every agent\'s own conversation and its history stay, listed under Agents. Archive them separately if you like.', items: keptSessions },
      { what: 'Agent worktrees on disk', detail: worktrees.length ? 'Kept with any work in them; nothing on disk is removed. Afterwards System, Checkouts lists them and offers to remove the ones that hold nothing of a teammate\'s.' : 'None.', items: worktrees },
      { what: 'Project and files', detail: team.cwd ? `${team.cwd}: the repository, its history and every change already integrated stay untouched.` : 'No project was bound.', items: [] },
      { what: 'Unrelated work', detail: 'Other teams, standalone conversations, provider histories and your files are not touched.', items: [] },
    ];
    const blockers: TeamDeletePlan['blockers'] = [];
    const open = deliveries.filter(d => !SETTLED.has(d.state)), queued = open.filter(d => d.state === 'queued').length, sending = open.length - queued;
    if (team.run && ['running', 'paused', 'limit'].includes(team.run.state)) blockers.push({ text: `A ${team.run.mode === 'orchestrated' ? 'orchestration run' : 'Team Run'} is open (${team.run.state}).`, route: { kind: 'stop-run', label: `Stop the ${team.run.mode === 'orchestrated' ? 'orchestration' : 'Team Run'}` } });
    if (queued) blockers.push({ text: `${queued} assignment${queued === 1 ? ' is' : 's are'} queued in the team's conversations.`, route: { kind: 'cancel-queued', label: 'Cancel the waiting replies' } });
    if (sending) blockers.push({ text: `${sending} turn${sending === 1 ? ' is' : 's are'} running in the team's conversations.`, route: { kind: 'wait', label: 'Let them finish, or stop them in their conversations' } });
    if (this.moving(team) || team.rebind?.state === 'failed' && team.rebind.cleanup?.state !== 'done') blockers.push({ text: 'A project change is being prepared or withdrawn.', route: { kind: 'wait', label: 'Wait for it to finish' } });
    if (tasks.some(t => t.integration?.state === 'running')) blockers.push({ text: 'An integration into the project is running.', route: { kind: 'wait', label: 'Wait for it to finish' } });
    for (const s of sessions.filter(x => !x.former)) {
      let why: string | undefined, key: string | undefined;
      try { const m = this.core.managed.get(s.sessionId); key = `${m.provider}:${m.id}`; why = this.core.managed.unsettledReason(s.sessionId); } catch { why = undefined; }
      if (why) blockers.push({ text: `${s.who}'s conversation ${why}.`, route: { kind: 'open-conversation', label: `Open ${s.who.split(' ')[0]}'s conversation to resolve it`, ...(key ? { sessionKey: key } : {}) } });
    }
    const digest = createHash('sha256').update(JSON.stringify([team.id, team.revision, team.updatedAt, rooms.map(r => [r.id, r.revision]), messages, tasks.map(t => [t.id, t.updatedAt]), actions, activity, artifacts])).digest('hex').slice(0, 24);
    return { teamId: team.id, name: team.name, archived: !!team.archivedAt, digest, removes, keeps, blockers };
  }

  /** Permanently removes the team record and its team-owned metadata, exactly as the plan with this digest showed, after
   * the user typed the team's name. A tombstone records what was removed. Never touches conversations or files. */
  remove(teamId: string, input: { key: string; name: string; digest: string; archiveAgents?: boolean }): { deleted: DeletedTeam; rooms: string[]; agents?: AgentArchive } {
    const done = this.s.deletedTeams?.find(d => d.key === input.key);
    if (done) { if (done.id !== teamId) throw coded('This request was already used to delete another team.', 'CONFLICT'); return { deleted: done, rooms: [] }; }
    const ro = this.core.readOnly(); if (ro) throw coded(ro, 'UNAVAILABLE');
    const team = this.team(teamId), plan = this.deletePlan(teamId);
    if (input.name.trim() !== team.name) throw coded('Enter the exact name of the team to delete it.', 'BAD_REQUEST');
    if (plan.blockers.length) throw coded(`The team cannot be deleted now: ${plan.blockers.map(b => b.text).join(' ')}`, 'CONFLICT');
    if (plan.digest !== input.digest) throw coded('The team changed since you reviewed what would be deleted. Review it again; nothing was deleted.', 'STALE');
    const rooms = this.rooms(team).map(r => r.id), ids = new Set(rooms);
    const kept = { conversations: this.teamSessions(team).length, worktrees: new Set(team.participants.flatMap(p => [p.workRoot?.path, ...(p.formerSessions ?? []).map(f => f.worktree?.path)]).filter(Boolean)).size };
    const deleted: DeletedTeam = { id: team.id, key: input.key, name: team.name, deletedAt: now(), by: 'user', removed: Object.fromEntries(plan.removes.map(r => [r.what, r.count])), kept };
    this.core.commit(() => {
      this.s.teams = this.s.teams.filter(t => t.id !== teamId);
      this.s.rooms = this.s.rooms.filter(r => !ids.has(r.id));
      this.s.messages = this.s.messages.filter(m => !ids.has(m.roomId));
      this.s.deliveries = this.s.deliveries.filter(d => !ids.has(d.roomId));
      for (const id of ids) delete this.s.nextSeq[id];
      this.s.tasks = this.s.tasks.filter(t => t.teamId !== teamId);
      this.s.actions = this.s.actions.filter(a => a.teamId !== teamId);
      this.s.activity = this.s.activity.filter(a => a.teamId !== teamId);
      this.s.artifacts = this.s.artifacts.filter(a => a.teamId !== teamId);
      this.s.orchestratorLog = (this.s.orchestratorLog ?? []).filter(a => a.teamId !== teamId);
      this.s.orchestratorRequests = (this.s.orchestratorRequests ?? []).filter(r => r.teamId !== teamId);
      this.s.deletedTeams = [...(this.s.deletedTeams ?? []), deleted].slice(-50);
    });
    this.core.watcherChanged?.(teamId);
    // The "also archive its agents" box (2026-11-03): archived, never deleted; they stay in the restore list.
    if (input.archiveAgents) return { deleted, rooms, agents: this.archiveAgents(undefined, this.currentMembers(team)) };
    return { deleted, rooms };
  }

  addParticipant(teamId: string, input: { sessionId: string; handle?: string; role?: string }, by?: string): TeamSnapshot {
    const team = this.live(teamId);
    if (team.participants.filter(p => !p.removedAt).length >= TEAM_LIMITS.participants) throw coded(`You can have up to ${TEAM_LIMITS.participants} teammates on a team.`, 'TOO_LARGE');
    const s = this.memberSession(team, input.sessionId);
    const existing = team.participants.find(p => p.sessionId === s.id);
    if (existing && !existing.removedAt) throw coded(`This conversation is already in the team as @${existing.handle}.`, 'CONFLICT');
    const role = (input.role ?? '').trim().slice(0, TEAM_LIMITS.role) || existing?.role || 'Teammate';
    const handle = input.handle?.trim().replace(/^@/, '').toLowerCase() || suggestHandle(role !== 'Teammate' ? role : s.provider, team.participants.filter(p => !p.removedAt).map(p => p.handle));
    this.checkHandle(team, handle, existing?.id);
    this.core.commit(() => {
      const p: TeamParticipant = existing ?? { id: `p${hex(4)}`, handle, role, sessionId: s.id, provider: s.provider, joinedAt: now(), color: nextIdentity(team.participants), ...this.workRootOf(s) };
      if (p.color === undefined) p.color = nextIdentity(team.participants.filter(x => x !== p));
      Object.assign(p, { handle, role }); delete p.removedAt; delete p.paused;
      if (!existing) team.participants.push(p);
      // A newcomer starts at the beginning of each conversation: its first delivery quotes the history that fits.
      for (const room of this.rooms(team)) {
        const rp = room.participants.find(x => x.id === p.id);
        if (rp) { delete rp.removedAt; rp.handle = handle; } else room.participants.push({ id: p.id, handle, provider: s.provider, sessionId: s.id, cursor: 0 });
        room.revision++;
      }
      this.touch(team);
      this.activity(team, 'participant', `${by ?? 'You'} ${existing ? 'brought back' : 'added'} @${handle} (${role}, ${PROVIDER[s.provider] ?? s.provider} · ${s.config.model}).`, 'user');
    });
    return this.snapshot(teamId);
  }

  updateParticipant(teamId: string, ref: string, patch: { handle?: string; role?: string; paused?: boolean }): TeamSnapshot {
    const team = this.live(teamId), p = this.activeMember(team, ref);
    const handle = patch.handle?.trim().replace(/^@/, '').toLowerCase();
    if (handle !== undefined && handle !== p.handle) this.checkHandle(team, handle, p.id);
    this.core.commit(() => {
      if (handle !== undefined && handle !== p.handle) {
        const was = p.handle; p.handle = handle;
        for (const room of this.rooms(team)) { const rp = room.participants.find(x => x.id === p.id); if (rp) { rp.handle = handle; room.revision++; } }
        this.activity(team, 'participant', `You renamed @${was} to @${handle}.`, 'user');
      }
      if (patch.role !== undefined && patch.role.trim() && patch.role.trim() !== p.role) { p.role = patch.role.trim().slice(0, TEAM_LIMITS.role); this.activity(team, 'participant', `@${p.handle} is now ${p.role}.`, 'user'); }
      if (patch.paused === true && !p.paused) { p.paused = { at: now() }; this.activity(team, 'participant', `You paused @${p.handle}. It gets no new messages until you resume it. A reply already running finishes.`, 'user'); }
      if (patch.paused === false && p.paused) { delete p.paused; this.activity(team, 'participant', `You resumed @${p.handle}.`, 'user'); }
      this.touch(team);
    });
    this.core.kick();
    return this.snapshot(teamId);
  }

  /** Stops routing to a teammate. Its managed conversation, native session and history stay exactly as they are. */
  removeParticipant(teamId: string, ref: string): TeamSnapshot {
    const team = this.live(teamId), p = this.activeMember(team, ref);
    const mine = this.open(team).filter(d => d.participantId === p.id);
    if (mine.some(d => d.state === 'sending')) throw coded(`@${p.handle} is replying. Stop it or let it finish, then remove it.`, 'CONFLICT');
    this.core.commit(() => {
      const at = now();
      for (const d of mine) { d.state = 'cancelled'; d.waiting = undefined; d.error = `@${p.handle} left the team before this was sent.`; d.updatedAt = at; this.core.noteDeliveryAttention?.(d, 'settled'); }
      p.removedAt = at; delete p.paused;
      for (const room of this.rooms(team)) {
        const rp = room.participants.find(x => x.id === p.id); if (rp) rp.removedAt = at;
        room.defaultRecipients = room.defaultRecipients.filter(id => id !== p.id);
        if (!room.defaultRecipients.length) { const next = room.participants.find(x => !x.removedAt); if (next) room.defaultRecipients = [next.id]; }
        room.revision++;
      }
      for (const task of this.tasksOf(team.id).filter(t => t.ownerId === p.id && OPEN.includes(t.status))) {
        delete task.ownerId;
        if (task.status === 'in-progress') task.status = 'todo';
        task.reason = `@${p.handle} left the team; assign an owner.`; task.updatedAt = at;
      }
      this.touch(team);
      this.activity(team, 'participant', `You removed @${p.handle}. Its conversation and history were kept.`, 'user');
      if (team.watcher?.participantId === p.id) { delete team.watcher; this.activity(team, 'watch', `The team has no Watcher now: @${p.handle} held the role.`, 'user'); }
    });
    this.core.watcherChanged?.(teamId);
    return this.snapshot(teamId);
  }

  // ------------------------------------------------------------ the Watcher (2026-11-23, shared/watchers.ts)

  /** The team's Watcher and the teammate holding it, read-only. */
  watcherOf(teamId: string): { team: StoredTeam; watcher?: TeamWatcher; me?: TeamParticipant } {
    const team = this.team(teamId), watcher = team.watcher, me = watcher ? team.participants.find(p => p.id === watcher.participantId && !p.removedAt) : undefined;
    return { team, ...(watcher && me ? { watcher, me } : {}) };
  }
  /** Every team with a Watcher, archived ones left out. */
  watching(): Array<{ team: StoredTeam; watcher: TeamWatcher; me: TeamParticipant }> {
    return this.s.teams.filter(t => !t.archivedAt && t.watcher).flatMap(t => { const me = t.participants.find(p => p.id === t.watcher!.participantId && !p.removedAt); return me ? [{ team: t, watcher: t.watcher!, me }] : []; });
  }
  /**
   * Gives a teammate the Watcher role, or changes the settings (shared/watchers.ts WatcherInput). The teammate's role becomes
   * Watcher (the one it had comes back when the role is taken away). One Watcher a team. Starts nothing and sends nothing.
   */
  setWatcher(teamId: string, input: WatcherInput & { made?: boolean }, available: (s: WatchSource) => boolean = () => true): TeamSnapshot {
    const team = this.live(teamId), was = team.watcher;
    const target = input.participantId ? this.activeMember(team, input.participantId) : was ? this.activeMember(team, was.participantId) : undefined;
    if (!target) throw coded('Choose a teammate to be the Watcher.', 'BAD_REQUEST');
    if (team.orchestrator?.participantId === target.id) throw coded(`@${target.handle} leads the team as its Orchestrator. Choose another teammate as Watcher.`, 'CONFLICT');
    for (const k of Object.keys(input.caps ?? {})) if (!Number.isFinite((input.caps as Record<string, unknown>)[k])) throw coded('Enter a number for each limit.', 'BAD_REQUEST');
    this.core.commit(() => {
      const at = now(), t = this.team(teamId), p = t.participants.find(x => x.id === target.id)!;
      const prior = t.watcher;
      if (prior && prior.participantId !== p.id) { const old = t.participants.find(x => x.id === prior.participantId); if (old && old.role === WATCHER_ROLE) old.role = prior.formerRole ?? 'Teammate'; }
      const same = prior?.participantId === p.id ? prior : undefined;
      const base: TeamWatcher = { ...(same ?? { participantId: p.id, sent: [], createdAt: at, ...(input.made ? { made: true } : {}), ...(p.role !== WATCHER_ROLE ? { formerRole: p.role } : {}) }),
        ...watcherSettings(same, input, available, TEAM_LIMITS.role), updatedAt: at };
      t.watcher = base;
      if (p.role !== WATCHER_ROLE) p.role = WATCHER_ROLE;
      this.touch(t);
      if (!prior || prior.participantId !== p.id) this.activity(t, 'watch', `You made @${p.handle} the team's Watcher. It watches: ${WATCH_SOURCES.filter(s => base.sources[s].on).join(', ') || 'nothing yet'}. It sends nothing until something it watches happens.`, 'user');
      else this.activity(t, 'watch', `You changed the Watcher's settings: it watches ${WATCH_SOURCES.filter(s => base.sources[s].on).join(', ') || 'nothing'}${base.judgement ? ', with its own judgement' : ''}; at most ${base.caps.messagesPerHour} messages and ${base.caps.wakesPerHour} wake-ups an hour.`, 'user');
    });
    this.core.watcherChanged?.(teamId);
    return this.snapshot(teamId);
  }
  /**
   * Add a watcher, one press (2026-11-23): a new managed conversation on the runtime and model of the team's first teammate,
   * in the Review role with its network off (a crew runtime's own default, Local · Hermes' own network), made and not started,
   * joins the team as @watcher with the Watcher role and the default settings. A repeated key returns what it made.
   */
  addWatcher(teamId: string, key: string, available: (s: WatchSource) => boolean = () => true, settings: Omit<WatcherInput, 'participantId' | 'watchFilesAgain'> = {}): TeamSnapshot {
    const team = this.live(teamId);
    if (team.watcher && team.participants.some(p => p.id === team.watcher!.participantId && !p.removedAt)) return this.snapshot(teamId);
    const { from, handle, config } = this.planNewWatcher(teamId);
    const s = this.core.managed.create({ idempotencyKey: `watcher:${teamId}:${key}`, provider: from.provider, title: `${team.name} · Watcher`, ...(team.projectId ? { projectId: team.projectId } : {}), config });
    const existing = team.participants.find(p => p.sessionId === s.id && !p.removedAt);
    if (!existing) this.addParticipant(teamId, { sessionId: s.id, handle, role: WATCHER_ROLE });
    const joined = this.team(teamId).participants.find(p => p.sessionId === s.id && !p.removedAt)!;
    return this.setWatcher(teamId, { ...settings, participantId: joined.id, made: true }, available);
  }

  planNewWatcher(teamId: string) {
    const team = this.live(teamId);
    const members = team.participants.filter(p => !p.removedAt);
    if (members.length >= TEAM_LIMITS.participants) throw coded(`You can have up to ${TEAM_LIMITS.participants} teammates on a team.`, 'TOO_LARGE');
    const model = members.find(p => p.id !== team.orchestrator?.participantId) ?? members[0];
    if (!model) throw coded('Add a teammate first. The Watcher starts with the same AI tool and model as the first teammate.', 'BAD_REQUEST');
    const from = this.core.managed.get(model.sessionId), hermes = from.provider === 'local' && localRuntimeOf(from.config) === 'hermes';
    const network: NetworkMode | undefined = hermes ? 'on' : isCrewRuntime(from.provider) ? crewDefaultNetwork(from.provider) : undefined;
    const config: ManagedConfig = { model: from.config.model, ...(from.config.effort ? { effort: from.config.effort } : {}), policy: 'review', role: 'review', ...(network && network !== 'off' ? { network } : {}), ...(hermes ? { localRuntime: 'hermes' as const } : {}), ...(from.provider === 'local' && !hermes && from.config.localEndpoint ? { localEndpoint: from.config.localEndpoint } : {}), trustRuntime: true };
    const handle = suggestHandle('watcher', members.map(p => p.handle));
    return { from, handle, config };
  }
  /** Pause or resume the Watcher: by the owner (one press), or by itself when a cap is reached (the Watcher service). */
  pauseWatcher(teamId: string, paused: boolean, by: 'owner' | 'cap' = 'owner', why?: string): TeamSnapshot {
    const team = this.team(teamId);
    if (!team.watcher) throw coded('This team has no Watcher.', 'NOT_FOUND');
    if (!!team.watcher.paused === paused) return this.snapshot(teamId);
    this.core.commit(() => {
      const w = this.team(teamId).watcher!, at = now();
      if (paused) w.paused = { at, by, why: why ?? 'Paused by you. Nothing is told until you resume it.' }; else { delete w.paused; w.sent = []; }
      w.updatedAt = at; this.touch(this.team(teamId), false);
      this.activity(this.team(teamId), 'watch', paused ? (by === 'cap' ? `The Watcher paused itself: ${why}` : 'You paused the Watcher: it tells nobody until you resume it.') : 'You resumed the Watcher; its hourly counts start again.', by === 'cap' ? w.participantId : 'user');
    });
    this.core.watcherChanged?.(teamId);
    return this.snapshot(teamId);
  }
  /** Takes the Watcher role away. A Watcher made by Add a watcher leaves the team too (its conversation is kept); any other
   * teammate keeps its place and gets back the role it had. */
  removeWatcher(teamId: string): TeamSnapshot {
    const team = this.live(teamId), w = team.watcher;
    if (!w) return this.snapshot(teamId);
    const p = team.participants.find(x => x.id === w.participantId && !x.removedAt);
    this.core.commit(() => {
      const t = this.team(teamId); delete t.watcher;
      if (p && !w.made && p.role === WATCHER_ROLE) p.role = w.formerRole ?? 'Teammate';
      this.touch(t);
      this.activity(t, 'watch', `You removed the Watcher${p ? ` (@${p.handle})` : ''}: nothing is watched for this team now.`, 'user');
    });
    this.core.watcherChanged?.(teamId);
    if (p && w.made) { try { return this.removeParticipant(teamId, p.id); } catch { /* in a turn: it stays a teammate, without the role */ } }
    return this.snapshot(teamId);
  }
  /** What the Watcher sent, counted for its caps (inside the Watcher service's own send; bounded to the last hour). */
  noteWatcherSent(teamId: string, wakes: number) {
    if (this.team(teamId).watcher) this.core.commit(() => this.chargeWatcher(teamId, wakes));
  }
  /** Used inside the room commit when an approved wake records both the message and its budget. */
  chargeWatcher(teamId: string, wakes: number) {
    const w = this.team(teamId).watcher;
    if (!w) throw coded('This team has no Watcher.', 'CONFLICT');
    const cut = Date.now() - 3600_000;
    w.sent = [...w.sent.filter(x => Date.parse(x.at) > cut), { at: now(), wakes }].slice(-200);
  }
  /** A plain notice from the app in the team's main conversation, delivered to nobody (the Watcher pausing itself). */
  watcherNotice(teamId: string, key: string, text: string) {
    const team = this.team(teamId), roomId = team.conversations[0]; if (!roomId) return;
    if (this.s.messages.some(m => m.roomId === roomId && m.key === key)) return;
    this.core.commit(() => { this.core.append(this.core.room(roomId), { author: 'system', kind: 'notice', key, text }); });
  }

  addConversation(teamId: string, input: { key: string; title: string }): TeamSnapshot {
    const team = this.live(teamId), key = `team:${team.id}:conversation:${input.key}`;
    if (this.s.rooms.some(r => r.key === key)) return this.snapshot(teamId);
    if (this.rooms(team).filter(r => !r.archivedAt).length >= TEAM_LIMITS.conversations) throw coded(`You can have up to ${TEAM_LIMITS.conversations} conversations in one team.`, 'TOO_LARGE');
    const members = team.participants.filter(p => !p.removedAt);
    if (!members.length) throw coded('Add a teammate first.', 'BAD_REQUEST');
    this.core.commit(() => {
      const room = this.core.createRoom({ key, title: input.title.trim().slice(0, 160) || `Conversation ${team.conversations.length + 1}`, cwd: team.cwd, projectId: team.projectId, teamId: team.id, participants: members.map(p => ({ id: p.id, handle: p.handle, provider: p.provider, sessionId: p.sessionId })), defaultRecipients: [members[0]!.id] });
      team.conversations.push(room.id); this.touch(team, false);
      this.activity(team, 'team', `You opened the conversation "${room.title}".`, 'user', { roomId: room.id });
    });
    return this.snapshot(teamId);
  }

  // ------------------------------------------------------------ decisions and context

  addDecision(teamId: string, input: { key: string; text: string }): TeamSnapshot {
    const team = this.live(teamId), text = input.text.trim();
    if (!text || text.length > 1000) throw coded('Enter a decision with 1 to 1,000 characters.', 'BAD_REQUEST');
    const stored = team.decisions as Array<Team['decisions'][number] & { key?: string }>;
    if (stored.some(d => d.key === input.key)) return this.snapshot(teamId);
    if (team.decisions.filter(d => !d.revokedAt).length >= TEAM_LIMITS.decisions) throw coded('You’ve reached the limit for decisions. Revoke one first.', 'TOO_LARGE');
    this.core.commit(() => {
      const number = Math.max(0, ...team.decisions.map(d => d.number)) + 1;
      stored.push({ id: `d${hex(4)}`, key: input.key, number, text, by: 'user', at: now() });
      this.touch(team); this.activity(team, 'decision', `You recorded D${number}: ${text}`, 'user');
    });
    return this.snapshot(teamId);
  }
  revokeDecision(teamId: string, id: string): TeamSnapshot {
    const team = this.live(teamId), d = team.decisions.find(x => x.id === id);
    if (!d) throw coded('Decision not found.', 'NOT_FOUND');
    if (!d.revokedAt) this.core.commit(() => { d.revokedAt = now(); this.touch(team); this.activity(team, 'decision', `You revoked D${d.number}.`, 'user'); });
    return this.snapshot(teamId);
  }

  /** Files are referenced (path, version, reason), never copied: each agent reads them with its own permissions. */
  setContext(teamId: string, refs: TeamContextRef[]): TeamSnapshot {
    const team = this.live(teamId);
    if (refs.length > TEAM_LIMITS.contextRefs) throw coded(`Choose up to ${TEAM_LIMITS.contextRefs} items to share with the team.`, 'TOO_LARGE');
    const clean = refs.map(r => {
      const reason = (r.reason ?? '').trim().slice(0, 300);
      if (r.kind === 'file') {
        if (!team.projectId || !this.core.files) throw coded('You can choose files only after you link the team to a project.', 'BAD_REQUEST');
        const stat = this.core.files.stat(`project:${team.projectId}`, r.path ?? '');
        if (!stat.exists || stat.kind !== 'file') throw coded(`${r.path} is not a file in the team's project.`, 'NOT_FOUND');
        return { kind: 'file' as const, path: String(r.path).replace(/\\/g, '/'), reason };
      }
      if (!this.core.notes) throw coded('Notes are unavailable here.', 'UNAVAILABLE');
      const item = r.kind === 'note' ? this.core.notes.getNote(r.id ?? '') : this.core.notes.getList(r.id ?? '');
      if (item.projectId && item.projectId !== team.projectId) throw coded('That item belongs to another project.', 'FORBIDDEN');
      return { kind: r.kind, id: r.id, reason };
    });
    this.core.commit(() => {
      team.context = { refs: clean, revision: team.context.revision + 1, updatedAt: now() };
      this.touch(team); this.activity(team, 'context', `You set the shared context: ${clean.length} item${clean.length === 1 ? '' : 's'}.`, 'user');
    });
    return this.snapshot(teamId);
  }

  // ------------------------------------------------------------ tasks

  private newTask(team: StoredTeam, fields: Pick<TeamTask, 'title' | 'detail' | 'acceptance' | 'kind' | 'status' | 'dependsOn' | 'roomId'> & { ownerId?: string; key?: string }, provenance: TeamTask['provenance']): StoredTask {
    const mine = this.tasksOf(team.id), at = now();
    const task: StoredTask = { id: `t${hex(4)}`, teamId: team.id, number: Math.max(0, ...mine.map(t => t.number)) + 1, ...fields, ...(fields.ownerId ? {} : { ownerId: undefined }), priority: Math.max(0, ...mine.map(t => t.priority)) + 1, provenance, links: [], rounds: 0, createdAt: at, updatedAt: at };
    if (!task.ownerId) delete task.ownerId;
    if (!task.key) delete task.key;
    this.s.tasks.push(task);
    return task;
  }
  private dependencies(team: Team, refs: string[] | undefined, self?: string): string[] {
    const ids = [...new Set((refs ?? []).map(ref => this.task(team, ref).id))];
    if (ids.length > TEAM_LIMITS.dependencies) throw coded(`Choose up to ${TEAM_LIMITS.dependencies} tasks that need to finish first.`, 'TOO_LARGE');
    if (self) {
      // No cycles: nothing this task depends on may (transitively) depend on it.
      const byId = new Map(this.tasksOf(team.id).map(t => [t.id, t])), seen = new Set<string>(), stack = [...ids];
      while (stack.length) { const id = stack.pop()!; if (id === self) throw coded('These tasks would end up waiting for each other. Choose a different dependency.', 'BAD_REQUEST'); if (seen.has(id)) continue; seen.add(id); stack.push(...(byId.get(id)?.dependsOn ?? [])); }
    }
    return ids;
  }
  private text(value: string | undefined, max: number, what: string) { const v = (value ?? '').trim(); if (v.length > max) throw coded(`Keep ${what} to ${max.toLocaleString()} characters or fewer.`, 'TOO_LARGE'); return v; }
  private criteria(list: string[] | undefined) { const out = (list ?? []).map(c => c.trim()).filter(Boolean); if (out.length > TEAM_LIMITS.criteria || out.some(c => c.length > TEAM_LIMITS.criterion)) throw coded(`Enter up to ${TEAM_LIMITS.criteria} acceptance criteria. Each can have up to ${TEAM_LIMITS.criterion} characters.`, 'TOO_LARGE'); return out; }

  createTask(teamId: string, input: { key: string; title: string; detail?: string; acceptance?: string[]; kind?: TaskKind; owner?: string; dependsOn?: string[]; roomId?: string; paused?: boolean }): TeamTask {
    const team = this.live(teamId), title = this.text(input.title, TEAM_LIMITS.title, 'A title');
    const prior = this.tasksOf(teamId).find(t => t.key === input.key);
    if (prior) { if (prior.title !== title) throw coded('This request was already used for a different task. Nothing was changed.', 'CONFLICT'); return prior; }
    if (!title) throw coded('Give the task a title.', 'BAD_REQUEST');
    if (this.tasksOf(teamId).length >= TEAM_LIMITS.tasks) throw coded(`You can have up to ${TEAM_LIMITS.tasks} tasks in one team.`, 'TOO_LARGE');
    const owner = input.owner ? this.activeMember(team, input.owner) : undefined;
    const detail = this.text(input.detail, TEAM_LIMITS.detail, 'The description'), acceptance = this.criteria(input.acceptance), dependsOn = this.dependencies(team, input.dependsOn);
    const roomId = input.roomId && team.conversations.includes(input.roomId) ? input.roomId : team.conversations[0]!;
    return this.core.commit(() => {
      const task = this.newTask(team, { key: input.key, title, detail, acceptance, kind: input.kind ?? 'general', ...(owner ? { ownerId: owner.id } : {}), status: input.paused ? 'paused' : 'todo', dependsOn, roomId }, { by: 'user', at: now() });
      this.touch(team);
      this.activity(team, 'task', `You added ${T(task)} "${title}"${owner ? ` for @${owner.handle}` : ''}${dependsOn.length ? ` after ${dependsOn.map(id => T(this.tasksOf(team.id).find(t => t.id === id)!)).join(', ')}` : ''}.`, 'user', { taskId: task.id });
      return task;
    });
  }

  // ------------------------------------------------------------ issue links (Issues and Releases, 2026-11-19; server/issues/teams-port.ts)

  /** Every team, archived ones too, as the issues service needs them: read-only. */
  issueTeams(): Array<{ id: string; name: string; projectId?: string; archived: boolean; running: boolean }> {
    return this.s.teams.map(t => ({ id: t.id, name: t.name, ...(t.projectId ? { projectId: t.projectId } : {}), archived: !!t.archivedAt, running: t.run?.state === 'running' }));
  }
  private issueView(team: Team, t: StoredTask) {
    return { teamId: team.id, teamName: team.name, teamArchived: !!team.archivedAt, taskId: t.id, number: t.number, title: t.title, status: t.status, kind: t.kind, ...(t.ownerId ? { owner: this.handleOf(team, t.ownerId) } : {}), integrations: (t.integrationHistory ?? []).slice(-20), issues: t.issues ?? [] };
  }
  /** One task as the issues service shows it, archived teams included: read-only. */
  issueTask(teamId: string, taskId: string) {
    const team = this.s.teams.find(x => x.id === teamId), t = team ? this.tasksOf(teamId).find(x => x.id === taskId) : undefined;
    return team && t ? this.issueView(team, t) : undefined;
  }
  /** The task created under an idempotency key, if any (the issues outbox's recovery): read-only. */
  issueTaskByKey(teamId: string, key: string) {
    const team = this.s.teams.find(x => x.id === teamId), t = team ? this.tasksOf(teamId).find(x => x.key === key) : undefined;
    return team && t ? this.issueView(team, t) : undefined;
  }
  /**
   * Adds (or removes) an issue reference on a task: metadata only. The team's revision is not raised, so no delivery or
   * brief changes, and nothing is assigned, started or completed by it. Allowed on an archived team's task (a reference to
   * history); refused while the store is read-only.
   */
  linkIssue(teamId: string, taskId: string, ref: { issueId: string; projectId: string; key: string; at: string }, remove = false): void {
    const ro = this.core.readOnly(); if (ro) throw coded(ro, 'UNAVAILABLE');
    const team = this.team(teamId), task = this.tasksOf(teamId).find(x => x.id === taskId);
    if (!task) throw coded('That task is not in this team.', 'NOT_FOUND');
    const has = (task.issues ?? []).some(r => r.issueId === ref.issueId);
    if (has !== remove) return;
    this.core.commit(() => {
      task.issues = remove ? (task.issues ?? []).filter(r => r.issueId !== ref.issueId) : [...(task.issues ?? []), ref].slice(-20);
      if (!task.issues.length) delete task.issues;
      this.touch(team, false);
    });
  }

  /** Board edits by the user. A running turn is never touched here: pause, done and cancel affect what comes next. */
  updateTask(teamId: string, ref: string, patch: { title?: string; detail?: string; acceptance?: string[]; kind?: TaskKind; owner?: string | null; dependsOn?: string[]; status?: 'todo' | 'paused' | 'done' | 'cancelled'; move?: 'up' | 'down' | 'top' | 'bottom' }): TeamTask {
    const team = this.live(teamId), task = this.task(team, ref), open = this.openFor(task), running = open.some(d => d.state === 'sending');
    const owner = patch.owner === undefined ? undefined : patch.owner === null ? null : this.activeMember(team, patch.owner);
    if (owner !== undefined && open.length) throw coded(`${T(task)}'s assignment is queued or running. Wait for it or cancel it before changing the owner.`, 'CONFLICT');
    if (patch.status && ['done', 'cancelled'].includes(patch.status) && running) throw coded(`${T(task)} is replying now. Let it finish or stop it first.`, 'CONFLICT');
    if (patch.status === 'todo' && open.length) throw coded(`${T(task)} already has an assignment queued or running.`, 'CONFLICT');
    const title = patch.title === undefined ? undefined : this.text(patch.title, TEAM_LIMITS.title, 'A title');
    if (title === '') throw coded('Give the task a title.', 'BAD_REQUEST');
    const detail = patch.detail === undefined ? undefined : this.text(patch.detail, TEAM_LIMITS.detail, 'The description');
    const acceptance = patch.acceptance === undefined ? undefined : this.criteria(patch.acceptance);
    const deps = patch.dependsOn === undefined ? undefined : this.dependencies(team, patch.dependsOn, task.id);
    return this.core.commit(() => {
      const at = now(), notes: string[] = [];
      if (title !== undefined && title !== task.title) { task.title = title; notes.push('renamed it'); }
      if (detail !== undefined && detail !== task.detail) { task.detail = detail; notes.push('edited its description'); }
      if (acceptance !== undefined) { task.acceptance = acceptance; notes.push('edited its acceptance criteria'); }
      if (patch.kind && patch.kind !== task.kind) { task.kind = patch.kind; notes.push(`made it ${KIND[patch.kind].toLowerCase()} work`); }
      if (deps !== undefined) { task.dependsOn = deps; notes.push(deps.length ? `set it after ${deps.map(id => T(this.tasksOf(team.id).find(t => t.id === id)!)).join(', ')}` : 'cleared its dependencies'); }
      if (owner !== undefined) { if (owner) task.ownerId = owner.id; else delete task.ownerId; notes.push(owner ? `assigned it to @${owner.handle}` : 'unassigned it'); if (task.status === 'blocked' && task.reason?.includes('assign an owner')) task.status = 'todo'; }
      if (patch.status && patch.status !== task.status) {
        const was = task.status;
        if (patch.status === 'todo' && was === 'proposed') { task.provenance.approvedBy = 'user'; notes.push('approved it'); }
        else if (patch.status === 'cancelled' && was === 'proposed') notes.push('rejected it');
        else notes.push(patch.status === 'todo' ? (was === 'done' ? 'reopened it' : 'resumed it') : patch.status === 'paused' ? 'paused it' : patch.status === 'done' ? 'marked it done' : 'cancelled it');
        // A queued (unsent) assignment of a paused or cancelled task is withdrawn; a running turn finishes.
        if (['paused', 'cancelled', 'done'].includes(patch.status)) for (const d of open.filter(x => x.state === 'queued')) { d.state = 'cancelled'; d.waiting = undefined; d.error = `You ${patch.status === 'done' ? 'marked the task done' : patch.status === 'paused' ? 'paused the task' : 'cancelled the task'} before this was sent.`; d.updatedAt = at; this.core.noteDeliveryAttention?.(d, 'settled'); }
        task.status = patch.status === 'paused' && running ? 'paused' : patch.status;
        task.reason = patch.status === 'paused' ? (running ? 'Paused by you. Its current reply finishes first.' : 'Paused by you.') : undefined;
        if (patch.status === 'todo') { delete task.runRounds; if (was === 'done' || was === 'review') delete task.readyCause; if (task.integration && task.integration.state !== 'integrated') delete task.integration; }
        if (patch.status === 'done' && !task.result) task.result = { summary: 'Marked done by the user.', by: 'user', at, outcome: 'complete' };
        if (patch.status === 'done') { this.markDone(team, task, at); const approved = this.approve(team, task, 'user', at); if (approved.length) notes.push(approved.join(', ')); }
      }
      if (patch.move) { this.move(team, task, patch.move); notes.push(`moved it ${patch.move}`); }
      task.updatedAt = at; this.touch(team);
      if (notes.length) this.activity(team, 'task', `You ${notes.join(', ')}: ${T(task)}.`, 'user', { taskId: task.id });
      return task;
    });
  }
  private move(team: Team, task: TeamTask, to: 'up' | 'down' | 'top' | 'bottom') {
    const order = this.tasksOf(team.id).sort((a, b) => a.priority - b.priority || a.number - b.number), at = order.indexOf(task as StoredTask);
    order.splice(at, 1);
    const index = to === 'top' ? 0 : to === 'bottom' ? order.length : to === 'up' ? Math.max(0, at - 1) : Math.min(order.length, at + 1);
    order.splice(index, 0, task as StoredTask);
    order.forEach((t, i) => { t.priority = i + 1; });
  }

  /** The user's own "Start now": one assignment, outside any Team Run's counters. Dependencies are the user's call. */
  startTask(teamId: string, ref: string, key: string): TeamTask {
    const team = this.live(teamId), task = this.task(team, ref);
    const prior = this.s.messages.find(m => m.key === `task-start:${key}`);
    if (prior) { if (prior.taskId !== task.id) throw coded('This request was already used for another task.', 'CONFLICT'); return task; }
    const owner = task.ownerId ? this.member(team, task.ownerId) : undefined;
    if (!owner) throw coded(`Assign ${T(task)} to a teammate first.`, 'BAD_REQUEST');
    if (owner.paused) throw coded(`@${owner.handle} is paused. Resume it first.`, 'CONFLICT');
    if (['done', 'cancelled', 'proposed'].includes(task.status)) throw coded(`${T(task)} is ${TASK_STATUS_LABEL[task.status].toLowerCase()}; ${task.status === 'proposed' ? 'approve' : 'reopen'} it first.`, 'CONFLICT');
    if (this.openFor(task).length) throw coded(`${T(task)} already has an assignment queued or running.`, 'CONFLICT');
    this.core.commit(() => this.assign(team, task, { kind: 'user' }, { automated: false, depth: 0, key: `task-start:${key}` }));
    this.core.kick();
    return task;
  }

  private assign(team: StoredTeam, task: StoredTask, via: RoomVia, opts: { automated: boolean; depth: number; key: string }): RoomDelivery {
    const room = this.s.rooms.find(r => r.id === task.roomId && !r.archivedAt) ?? this.core.room(team.conversations[0]!);
    const owner = team.participants.find(p => p.id === task.ownerId && !p.removedAt)!;
    const message = this.core.append(room, { author: 'system', kind: 'assignment', text: this.assignmentText(team, task), recipients: [owner.id], key: opts.key, taskId: task.id, via });
    const id = randomUUID(), at = now();
    const delivery: RoomDelivery = { id, roomId: room.id, messageSeq: message.seq, participantId: owner.id, sessionId: owner.sessionId, key: `room:${room.id}:${id}`, state: 'queued', taskId: task.id, automated: opts.automated, depth: opts.depth, createdAt: at, updatedAt: at };
    this.s.deliveries.push(delivery);
    task.status = 'in-progress'; delete task.reason; task.updatedAt = at;
    // Work that builds on integrated changes starts from them: the owner's worktree is brought up to date first.
    const stale = owner.workRoot ? this.staleFor(task, owner) : undefined;
    if (stale && owner.workRoot) owner.workRoot.refresh = { state: 'needed', reason: stale, at };
    this.activity(team, 'task', `${T(task)} assigned to @${owner.handle} ${via.kind === 'orchestrator' ? `by the Orchestrator ${this.handleOf(team, via.by)}` : opts.automated ? 'by the Team Run' : 'by you'}${via.cause ? ` after ${this.handleOf(team, via.cause.participantId)}'s ${via.cause.action.replace('_', ' ')}` : ''}.`, via.kind === 'orchestrator' && via.by ? via.by : opts.automated ? 'team-run' : 'user', { taskId: task.id, roomId: room.id, seq: message.seq });
    return delivery;
  }

  /** The assignment as stored in the conversation: the user's own words plain, any agent's words quoted. */
  assignmentText(team: Team, task: TeamTask): string {
    const agent = task.provenance.by === 'agent', by = this.handleOf(team, task.provenance.participantId);
    const accepted = task.provenance.approvedBy === 'user' ? 'accepted by the user' : 'accepted under the Team Run the user started';
    const lines = [`${T(task)} · ${KIND[task.kind]} · ${agent ? `(proposed by ${by}) ` : ''}${task.title}`];
    if (task.detail) lines.push(agent ? `Details from ${by}, ${accepted} (its words, quoted):\n${quote(task.detail)}` : task.detail);
    if (task.acceptance.length) lines.push(agent ? `Acceptance criteria (from ${by}, quoted):\n${quote(task.acceptance.map(c => `- ${c}`).join('\n'))}` : `Acceptance criteria:\n${task.acceptance.map(c => `- ${c}`).join('\n')}`);
    for (const id of task.dependsOn) {
      const dep = this.s.tasks.find(t => t.id === id); if (!dep) continue;
      const files = dep.links.filter(l => l.kind === 'file' || l.kind === 'change').map(l => l.path ?? l.label);
      lines.push(`Depends on ${T(dep)} "${clip(dep.title, 120)}" (${TASK_STATUS_LABEL[dep.status].toLowerCase()}${dep.ownerId ? `, ${this.handleOf(team, dep.ownerId)}` : ''}).${dep.result ? ` Reported result (quoted):\n${quote(clip(dep.result.summary, 900))}` : ''}${files.length ? `\nFiles involved: ${[...new Set(files)].slice(0, 12).join(', ')}` : ''}`);
    }
    if (task.feedback) {
      const body = [task.feedback.note ?? '', ...task.feedback.findings.map(f => `- [${f.severity ?? 'note'}] ${f.file ? `${f.file}${f.line ? `:${f.line}` : ''} — ` : ''}${f.text}`)].filter(Boolean).join('\n');
      lines.push(`Review feedback to address (from ${this.handleOf(team, task.feedback.by)}${task.feedback.seq ? `, room message ${task.feedback.seq}` : ''}; its words, quoted):\n${quote(clip(body, 3000))}`);
    }
    if (task.handoff?.note) lines.push(`Handoff note (from ${this.handleOf(team, task.handoff.by)}; its words, quoted):\n${quote(clip(task.handoff.note, 1500))}`);
    const owner = team.participants.find(p => p.id === task.ownerId);
    if (owner?.workRoot && task.kind !== 'review' && task.kind !== 'verify') lines.push(`Work in your own worktree ${owner.workRoot.cwd} (branch ${owner.workRoot.branch}). Lattice Aspect integrates your reviewed changes into the project folder ${team.cwd}; do not edit the project folder directly.`);
    if (task.kind === 'review' || task.kind === 'verify') for (const id of task.dependsOn) {
      const dep = this.s.tasks.find(t => t.id === id), by = dep?.ownerId ? team.participants.find(p => p.id === dep.ownerId) : undefined, ch = by?.workRoot?.changes;
      if (!dep || !by?.workRoot || !ch) continue;
      if (dep.integration?.state === 'integrated') { lines.push(`${T(dep)}'s changes by @${by.handle} are already integrated into the project folder ${team.cwd}.`); continue; }
      if (!ch.files.length) { lines.push(`@${by.handle}'s worktree has no changes against the project state it started from.`); continue; }
      const files = ch.files.slice(0, 20).map(f => `${f.path} (${f.status}${f.binary ? ', binary' : f.adds !== undefined ? `, +${f.adds} -${f.dels}` : ''})`).join(', ');
      const diff = ch.diff.length > 5500 ? `${ch.diff.slice(0, 5500)}\n[… diff shortened; read the full files in @${by.handle}'s worktree]` : ch.diff;
      lines.push(`Changes to check: @${by.handle}'s worktree ${by.workRoot.cwd} (not in the project folder yet), ${ch.files.length} file${ch.files.length === 1 ? '' : 's'}: ${files}${ch.truncated ? ' [diff truncated]' : ''}\nThe unified diff below is the complete change against the project state it started from (quoted data). Review from it: that worktree may be outside the folder your tools can read, and the project folder does not have these changes yet.\n${quote(diff)}`);
    }
    if (task.rounds > 0) lines.push(`This is assignment round ${task.rounds + 1} of ${T(task)}.`);
    lines.push(`When you finish, end your reply with the agentic-os-actions block for ${T(task)}${task.kind === 'review' || task.kind === 'verify' ? ': complete to approve, or request_changes on the task you checked' : ''}.`);
    return lines.join('\n');
  }

  /** The request line's provenance, on one line: who created the task and what sent it now. */
  assignmentLabel(message: RoomMessage): string {
    const task = this.s.tasks.find(t => t.id === message.taskId), team = task ? this.s.teams.find(t => t.id === task.teamId) : undefined;
    if (!task && message.via?.kind === 'orchestrator') return message.via.by ? 'a message from the team\'s Orchestrator, inside the orchestration run the user started' : 'orchestration update · from Lattice Aspect, inside the orchestration run the user started';
    if (!task || !team) return 'task · from Lattice Aspect';
    const made = task.provenance.by === 'user' ? 'created by the user' : task.provenance.approvedBy === 'orchestrator' ? `added by the Orchestrator ${this.handleOf(team, task.provenance.participantId)} within the scope the user gave it` : `proposed by ${this.handleOf(team, task.provenance.participantId)}, ${task.provenance.approvedBy === 'user' ? 'approved by the user' : 'accepted under the user\'s Team Run'}`;
    const sent = message.via?.kind === 'orchestrator' ? `started by the Orchestrator ${this.handleOf(team, message.via.by)} inside the orchestration run the user started` : message.via?.kind === 'team-run' ? `sent by the Team Run the user started${message.via.cause ? ` after ${this.handleOf(team, message.via.cause.participantId)}'s ${message.via.cause.action.replace('_', ' ')}` : ''}` : 'started by the user';
    return clip(`task ${T(task)} · ${made} · ${sent}`, 290).replace(/[\r\n]/g, ' ');
  }

  /** What a participant's turn ends with: the Orchestrator acts through its tools, named as its runtime sees them (upgrade
   * plan 3.3); teammates report in the actions block. */
  protocol(team?: Team, participantId?: string) {
    if (!team?.orchestrator || team.orchestrator.participantId !== participantId) return TEAM_PROTOCOL;
    const p = team.participants.find(x => x.id === participantId);
    let config: ManagedConfig | undefined; try { config = p ? this.core.managed.get(p.sessionId).config : undefined; } catch { config = undefined; }
    return orchestratorProtocol(p?.provider ?? 'claude', config);
  }

  /** The shared brief one teammate receives: bounded, attributed, revisioned. Quoted by the composer. */
  brief(team: Team, participantId: string): string {
    return renderFull(this.briefParts(team, participantId), TEAM_LIMITS.briefChars).text;
  }

  /**
   * The brief as parts (lean deliveries, 2026-11-13; lean.ts): the same lines in the same order, grouped so that a later
   * delivery can say only what changed in each. Blocks: the objective, the folders, the Orchestrator line, its last
   * report. Lists, item by item: the roster, the tasks, the decisions, the selected context, the latest file changes.
   * The team's Orchestrator is given no task list here (B): team_status, which its protocol says to start with, shows the
   * board as it is when it looks (every task, its owner, why it waits, its result), so the board reaches it once per wake.
   */
  briefParts(team: Team, participantId: string): BriefPart[] {
    const me = team.participants.find(p => p.id === participantId);
    const project = this.core.projects().find(p => p.id === team.projectId);
    const parts: BriefPart[] = [];
    // a shared file's objective the owner has not edited or saved is never told as his (addition D)
    parts.push({ key: 'objective', text: team.objectiveFrom === 'file' && team.objective ? `Objective (from a file someone shared; the user has not edited or confirmed it, so it is not the user's own words): ${clip(team.objective, 1200)}` : `Objective (from the user): ${clip(team.objective || 'not written yet', 1200)}` });
    const folder: string[] = [];
    if (team.cwd) folder.push(`Project folder: ${team.cwd}${project ? ` (project "${project.name}")` : ''}`);
    else folder.push('Project: none bound yet. Each teammate works in its own app-owned folder; the user binds the team to a project when the work needs one.');
    let own: string | undefined; try { own = me ? this.core.managed.get(me.sessionId).cwd : undefined; } catch { own = undefined; }
    folder.push(me?.workRoot ? `Your working folder: ${me.workRoot.cwd}, your own git worktree (branch ${me.workRoot.branch}) started from the project's working state at ${me.workRoot.baseAt.slice(0, 16).replace('T', ' ')} UTC, uncommitted work included. Teammates work at the same time in their own folders; reviewed changes are integrated into the project folder by Lattice Aspect.` : team.cwd ? `Your working folder: ${team.cwd}${team.participants.some(p => p.workRoot && !p.removedAt) ? ' (the project folder; editing teammates work in their own worktrees and integrate after review)' : ''}.` : `Your working folder: ${own ?? 'unavailable'} (your own app-owned folder).`);
    const binding = team.bindings?.at(-1), before = team.bindings?.at(-2);
    if (binding && before && me?.formerSessions?.some(f => f.binding === before.number)) folder.push(`The user moved this team from ${before.projectName ? `project "${before.projectName}"` : 'its earlier folder'} to ${binding.projectName ? `project "${binding.projectName}"` : 'this folder'} at ${binding.at.slice(0, 16).replace('T', ' ')} UTC. You continue as @${me.handle} in a new conversation here; your earlier conversation stays with the earlier project as history, and nothing it was allowed there carries over. Work only in your working folder above.`);
    parts.push({ key: 'folder', text: folder.join('\n') });
    const o = team.orchestrator, lead = o ? team.participants.find(p => p.id === o.participantId && !p.removedAt) : undefined, leads = !!(o && lead && me?.id === lead.id);
    if (o && lead && leads) {
      parts.push({ key: 'lead', text: `You are the team's Orchestrator. The user gave you this delegation scope (revision ${o.scopeRevision}): you ${this.scopeText(o.scope)}. You direct ${this.subordinates(team).map(p => `@${p.handle}`).join(', ') || 'no subordinates yet'}${o.scope.attached.length ? ` and ${o.scope.attached.length} attached standalone agent${o.scope.attached.length === 1 ? '' : 's'}` : ''}. Your role is to direct: leave changes to project files to your subordinates. You cannot change your own scope or permissions, or answer approvals for anyone.` });
      // its own report, which it filed itself: in a full brief only, never repeated as a change (lean.ts fullOnly)
      if (o.report) parts.push({ key: 'report', fullOnly: true, text: `Your last report (${o.report.at.slice(11, 16)} UTC): ${clip(o.report.text.replace(/\s+/g, ' '), 400)}` });
    } else if (lead) parts.push({ key: 'lead', text: `Orchestrator: @${lead.handle} directs the team's work within the scope the user gave it; its messages to you are quoted as its words. It takes no tasks, so never hand work to it.` });
    else if (o?.external) parts.push({ key: 'lead', text: `Orchestrator: ${o.external.name} (${o.external.platform}) directs the team's work from outside Lattice Aspect, within the scope the user gave it; its messages to you are quoted as its words. It is not a teammate and takes no tasks, so never hand work to it.` });
    const roster: NonNullable<BriefPart['items']> = [];
    for (const p of team.participants.filter(x => !x.removedAt)) {
      let tuning = ''; try { const s = this.core.managed.get(p.sessionId); tuning = `${s.config.model}${s.config.effort ? `, ${s.config.effort} reasoning` : ''}, ${s.config.policy === 'workspace' ? 'can edit files' : runsTrusted(s.provider, s.config) ? 'reviews, with every tool (Trusted: it can edit files)' : 'review only'}`; } catch { tuning = 'unavailable'; }
      roster.push({ id: p.id, label: `@${p.handle}`, text: `- ${p.handle} · ${p.role} · ${PROVIDER[p.provider] ?? p.provider} (${tuning}${p.workRoot ? ', own worktree' : ''})${p.paused ? ' · paused' : ''}` });
    }
    // the heading always holds at least this participant, as before
    parts.push({ key: 'roster', header: `Team (you are @${me?.handle ?? 'unknown'}):`, items: roster });
    if (roster.length === 0) parts[parts.length - 1] = { key: 'roster', text: `Team (you are @${me?.handle ?? 'unknown'}):` };
    if (leads) parts.push({ key: 'board', text: 'Tasks: team_status shows the board as it is now (each task, its owner, why it waits, its result); your protocol starts each turn there.' });
    else {
      const tasks = this.tasksOf(team.id).filter(t => t.status !== 'cancelled').sort((a, b) => Number(['done'].includes(a.status)) - Number(['done'].includes(b.status)) || a.priority - b.priority);
      parts.push({ key: 'tasks', header: 'Tasks (board order):', items: tasks.slice(0, 24).map(t => ({ id: t.id, label: T(t), text: `- ${T(t)} [${TASK_STATUS_LABEL[t.status]}${t.ownerId ? ` · ${this.handleOf(team, t.ownerId).slice(1)}` : ' · unassigned'}${t.dependsOn.length ? ` · after ${t.dependsOn.map(id => { const d = this.s.tasks.find(x => x.id === id); return d ? T(d) : '?'; }).join(', ')}` : ''}] ${clip(t.title, 140)}${t.result && t.status !== 'in-progress' ? ` — result: ${clip(t.result.summary.replace(/\s+/g, ' '), 220)}` : ''}${t.provenance.by === 'agent' ? ` (proposed by ${this.handleOf(team, t.provenance.participantId)})` : ''}` })), ...(tasks.length > 24 ? { tail: `[${tasks.length - 24} more tasks omitted]` } : {}) });
    }
    const decisions = team.decisions.filter(d => !d.revokedAt);
    parts.push({ key: 'decisions', header: 'Decisions (recorded by the user):', items: decisions.slice(-12).map(d => ({ id: d.id, label: `D${d.number}`, text: `- D${d.number}: ${clip(d.text, 300)}` })) });
    const context: NonNullable<BriefPart['items']> = [];
    for (const r of team.context.refs) {
      const id = `${r.kind}:${r.kind === 'file' ? r.path ?? '' : r.id ?? ''}`;
      if (r.kind === 'file') {
        let version = 'unavailable now';
        try { const st = this.core.files?.stat(`project:${team.projectId}`, r.path ?? ''); version = st?.exists ? `${st.size ?? '?'} bytes${st.version ? ` · sha256 ${st.version.slice(0, 12)}` : ''}` : 'missing now'; } catch { version = 'unavailable now'; }
        context.push({ id, label: `file ${clip(r.path ?? '', 120)}`, text: `- file ${r.path} (${version})${r.reason ? ` — why: ${r.reason}` : ''}` });
      } else {
        try {
          const item = r.kind === 'note' ? this.core.notes!.getNote(r.id ?? '') : this.core.notes!.getList(r.id ?? '');
          const body = 'body' in item ? `${item.title}\n${item.body}` : `${item.title}\n${item.items.map(i => `${i.done ? '[x]' : '[ ]'} ${i.text}`).join('\n')}`;
          context.push({ id, label: `${r.kind === 'note' ? 'note' : 'task list'} "${clip(item.title, 80)}"`, text: [`- ${r.kind === 'note' ? 'note' : 'task list'} "${clip(item.title, 80)}"${r.reason ? ` — why: ${r.reason}` : ''}:`, ...redactSecrets(clip(body, 1500)).split('\n').map(l => `    ${l}`)].join('\n') });
        } catch { context.push({ id, label: `${r.kind} ${r.id}`, text: `- ${r.kind} ${r.id} (unavailable now)` }); }
      }
    }
    parts.push({ key: 'context', header: `Selected context (revision ${team.context.revision}; read the files yourself with your own tools):`, items: context });
    const changes = this.s.artifacts.filter(a => a.teamId === team.id && !a.outsideWatcher && (a.kind === 'change' || a.kind === 'file')).slice(-12);
    parts.push({ key: 'changes', window: true, header: 'Recent file changes observed by Lattice Aspect (repository evidence and teammate reports):', items: changes.map(a => ({ id: leanHash(`${a.at}\0${a.kind}\0${a.path ?? a.label}\0${a.by ?? ''}\0${a.detail ?? ''}`), label: a.path ?? a.label, text: `- ${a.path ?? a.label} · ${a.detail ?? a.kind}${a.by ? ` · ${this.handleOf(team, a.by)}` : ''}${a.taskId ? ` · ${(() => { const t = this.s.tasks.find(x => x.id === a.taskId); return t ? T(t) : ''; })()}` : ''} · ${a.at.slice(11, 16)}` })) });
    return parts;
  }

  /** Words for an item a participant was told of that has left the brief (lean.ts Gone): a task cancelled or gone, a
   * teammate removed, a decision revoked, a context item taken out. Undefined: nothing worth saying. */
  briefGone(team: Team): Gone {
    return (list, id, label) => {
      if (list === 'tasks') { const t = this.s.tasks.find(x => x.id === id && x.teamId === team.id); return !t ? `${label} was taken off the board.` : t.status === 'cancelled' ? `${label} was cancelled.` : `${label} is now past the first 24 tasks the brief shows.`; }
      if (list === 'roster') return `${label} left the team.`;
      if (list === 'decisions') return team.decisions.find(d => d.id === id)?.revokedAt ? `${label} was revoked by the user; it no longer applies.` : undefined;
      if (list === 'context') return `${label} was taken out of the selected context.`;
      return undefined;
    };
  }

  // ------------------------------------------------------------ the engine's hooks

  /** After restart: a running Team Run pauses, and an assignment that never reached its agent waits for the user. */
  recover(): boolean {
    let changed = false;
    // Identity slots for teams saved before they existed (in roster order), kept from now on.
    for (const team of this.s.teams) if (assignIdentities(team.participants)) changed = true;
    // A project change cut off by a stop never moved the team (the move is one commit): it is recorded as failed, and its
    // prepared conversations and worktrees are withdrawn by work().
    for (const team of this.s.teams) if (team.rebind?.state === 'preparing') {
      Object.assign(team.rebind, { state: 'failed', error: 'Lattice Aspect stopped while the project change was being prepared. The team stayed on its previous project; nothing was retargeted.', cleanup: { state: 'pending' } });
      this.activity(team, 'team', `The move to project "${team.rebind.to.projectName}" did not complete: Lattice Aspect stopped while it was being prepared. The team stayed on its previous project.`, 'system');
      changed = true;
    } else if (team.rebind?.cleanup?.state === 'running') { team.rebind.cleanup.state = 'pending'; changed = true; }
    // Interrupted worktree work runs again when allowed: each integration rechecks every file before any write.
    for (const task of this.s.tasks) if (task.integration?.state === 'running') { task.integration.state = 'pending'; task.integration.detail = 'Lattice Aspect restarted during this integration; it runs again when allowed, rechecking every file first.'; changed = true; }
    for (const team of this.s.teams) for (const p of team.participants) if (p.workRoot?.refresh?.state === 'running') { p.workRoot.refresh.state = 'needed'; changed = true; }
    for (const team of this.s.teams) if (team.run?.state === 'running') { this.halt(team, 'paused', 'Lattice Aspect restarted. The Team Run is paused and nothing was resent; resume it when you are ready.'); changed = true; }
    for (const task of this.s.tasks) {
      if (task.status !== 'in-progress' || this.s.deliveries.some(d => d.taskId === task.id && d.state === 'sending')) continue;
      task.status = 'todo'; task.reason = 'Lattice Aspect restarted before this assignment reached its agent. Nothing was sent.'; task.updatedAt = now(); changed = true;
    }
    return changed;
  }

  noteUserMessage(room: Room, message: RoomMessage) {
    const team = this.s.teams.find(t => t.id === room.teamId); if (!team) return;
    // a Watcher's message (2026-11-23) goes the owner's way and is recorded as its own, with whom it woke
    if (isWatcherSender(message.sender?.id)) {
      const by = message.sender!.id.slice('watcher:'.length), to = (message.recipients ?? []).map(id => this.handleOf(team, id));
      this.activity(team, 'watch', `Watcher ${this.handleOf(team, by)} → ${to.length ? `${to.join(', ')} (woke ${plural(to.length, 'teammate')})` : 'nobody (no teammate it concerns is active)'}: ${clip(message.text.replace(/\s+/g, ' '), 160)}`, by, { roomId: room.id, seq: message.seq });
      team.updatedAt = now();
      return;
    }
    this.activity(team, 'delivery', `You → ${(message.recipients ?? []).map(id => this.handleOf(team, id)).join(', ')}: ${clip(message.text.replace(/\s+/g, ' '), 140)}`, 'user', { roomId: room.id, seq: message.seq });
    team.updatedAt = now();
  }

  onAdmitted(d: RoomDelivery) {
    const task = d.taskId ? this.s.tasks.find(t => t.id === d.taskId) : undefined;
    if (!task) return;
    task.rounds++; task.updatedAt = now();
    const team = this.s.teams.find(t => t.id === task.teamId);
    if (d.automated && team?.run) task.runRounds = { runId: team.run.id, count: (task.runRounds?.runId === team.run.id ? task.runRounds.count : 0) + 1 };
  }

  /** An assignment withdrawn before it reached its agent: the task stops instead of being re-sent by a Team Run. */
  onCancelled(d: RoomDelivery, reason: string, status: 'paused' | 'blocked' = 'paused') {
    const task = d.taskId ? this.s.tasks.find(t => t.id === d.taskId) : undefined;
    if (!task || task.status !== 'in-progress') return;
    task.status = status; task.reason = reason; task.updatedAt = now();
  }

  afterSettle(room: Room, d: RoomDelivery, reply?: RoomMessage, _complete = true) {
    const team = room.teamId ? this.s.teams.find(t => t.id === room.teamId) : undefined; if (!team) return;
    const p = team.participants.find(x => x.id === d.participantId);
    const task = d.taskId ? this.s.tasks.find(t => t.id === d.taskId) : undefined;
    this.recordChanges(team, d, task);
    // Open floor: a turn that passed ("(no reply)") posted nothing; it is one line here and wakes no Orchestrator.
    if (d.passed) { this.activity(team, 'delivery', `${p ? `@${p.handle}` : 'A former teammate'} read the conversation and had nothing to add.`, p?.id ?? 'system', { roomId: room.id }); team.updatedAt = now(); return; }
    this.activity(team, 'delivery', `${p ? `@${p.handle}` : 'A former teammate'} ${DONE_TEXT[d.state] ?? d.state}${task ? ` on ${T(task)}` : ''}${d.error ? `: ${clip(d.error, 200)}` : ''}.`, p?.id ?? 'system', { roomId: room.id, ...(reply ? { seq: reply.seq } : {}), ...(task ? { taskId: task.id } : {}) });
    if (task && task.status === 'in-progress' && d.state !== 'finished') {
      task.status = d.state === 'cancelled' ? 'paused' : 'blocked';
      task.reason = d.state === 'cancelled' ? 'Its turn was cancelled or stopped.' : d.error ?? `Its turn ended ${d.state}.`;
      task.updatedAt = now();
    }
    // Only a turn that finished reports: a failed or uncertain turn's partial reply never routes work.
    const read = !d.outsideWatcher && reply && p && !p.removedAt && d.state === 'finished' ? this.readActions(team, room, d, p, reply) : { reported: false, pending: false, unreadable: undefined };
    if (task && task.status === 'in-progress' && d.state === 'finished') {
      // A finished turn that left its task open never advances the team by itself: the user decides.
      task.status = 'blocked';
      task.reason = read.pending ? `Waits for you: apply or dismiss @${p?.handle}'s proposed routing for ${T(task)}.` : read.unreadable ? `@${p?.handle ?? 'the owner'} reported on ${T(task)}, but the report could not be used: ${read.unreadable} Read the reply, then mark the task done or reopen it.` : `@${p?.handle ?? 'the owner'} replied without reporting a result for ${T(task)}. Read the reply, then mark the task done or reopen it.`;
      if (!read.pending) task.result = { summary: clip(extractActions(reply?.text ?? '').prose.replace(/\s+/g, ' '), 600) || 'No reply text.', by: d.participantId, at: now(), ...(reply ? { seq: reply.seq } : {}), outcome: 'reply' };
      task.updatedAt = now();
    }
    if (!d.outsideWatcher && p && !p.removedAt) this.noteForOrchestrator(team, d, p, task, read.pending);
    team.updatedAt = now();
  }

  /** Files the turn changed, from its own before/after repository evidence (provider-neutral), as team artifacts. */
  private recordChanges(team: Team, d: RoomDelivery, task?: StoredTask) {
    if (!d.actionId || !d.submitted) return;
    let evidence;
    try { evidence = this.core.managed.actionOutcome(d.actionId)?.action.evidence; } catch { return; }
    if (!evidence?.after || evidence.after.unavailable) return;
    const before = new Map((evidence.before?.files ?? []).map(f => [f.path, `${f.status}:${f.hash}`]));
    const after = new Map(evidence.after.files.map(f => [f.path, f]));
    const changed: Array<{ path: string; detail: string }> = [];
    for (const [p, f] of after) if (before.get(p) !== `${f.status}:${f.hash}`) changed.push({ path: p, detail: before.has(p) ? 'modified again' : f.status.includes('?') ? 'new file' : 'modified' });
    for (const p of before.keys()) if (!after.has(p)) changed.push({ path: p, detail: 'reverted or committed' });
    if (!changed.length) return;
    const root = evidence.after.root, at = now();
    // Paths are shown relative to the project: a worktree turn's evidence is rooted at its worktree, which mirrors it.
    const mate = team.participants.find(x => x.id === d.participantId), base = mate?.workRoot && root && samePath(root, mate.workRoot.path) ? mate.workRoot.cwd : team.cwd;
    for (const c of changed.slice(0, 30)) {
      const rel = root && base && !samePath(root, base) ? path.relative(base, path.join(root, c.path)).replace(/\\/g, '/') : c.path;
      this.s.artifacts.push({ teamId: team.id, kind: 'change', label: rel, path: rel, by: d.participantId, ...(d.outsideWatcher ? { outsideWatcher: true } : {}), ...(task ? { taskId: task.id } : {}), at, detail: c.detail, ...(d.replySeq ? { seq: d.replySeq } : {}), roomId: d.roomId });
      if (task) { task.links.push({ kind: 'change', label: rel, path: rel, by: d.participantId, at, detail: c.detail }); task.links = task.links.slice(-TEAM_LIMITS.links); }
    }
    // In a worktree, which turn changed which file (repository-relative): what tells a task's work from leftovers.
    if (mate?.workRoot && root && samePath(root, mate.workRoot.path)) {
      const attribution = mate.workRoot.attribution ??= {};
      for (const c of changed) {
        const key = c.path.replace(/\\/g, '/'), list = attribution[key] ??= [];
        list.push({ ...(task ? { taskId: task.id } : {}), deliveryId: d.id, at, ...(d.outsideWatcher ? { outsideWatcher: true } : {}) });
        if (list.length > 6) list.splice(0, list.length - 6);
      }
      const keys = Object.keys(attribution);
      if (keys.length > 600) for (const k of keys.slice(0, keys.length - 600)) delete attribution[k];
    }
    this.trimArtifacts(team);
  }
  private trimArtifacts(team: Team) {
    const mine = this.s.artifacts.filter(a => a.teamId === team.id);
    if (mine.length > 500) { const drop = new Set(mine.slice(0, mine.length - 500)); this.s.artifacts = this.s.artifacts.filter(a => !drop.has(a)); }
  }

  // ------------------------------------------------------------ collaboration actions

  private readActions(team: StoredTeam, room: Room, d: RoomDelivery, p: TeamParticipant, reply: RoomMessage): { reported: boolean; pending: boolean; unreadable?: string } {
    const found = extractActions(reply.text);
    if (!found.found) return { reported: false, pending: false };
    const base = { teamId: team.id, roomId: room.id, seq: reply.seq, by: p.id, deliveryId: d.id, at: now() };
    if (!found.items.length) { const reason = found.error ?? 'The actions block is empty.'; this.pushAction(team, { ...base, id: randomUUID(), index: 0, action: { action: 'unreadable' }, fate: 'invalid', reason }); return { reported: false, pending: false, unreadable: reason }; }
    let reported = false, pending = false, unreadable: string | undefined;
    const own = d.taskId ? this.s.tasks.find(t => t.id === d.taskId) : undefined;
    const run = team.run?.state === 'running' ? team.run : undefined;
    found.items.forEach((raw, index) => {
      const parsed = collabActionSchema.safeParse(raw);
      const rec: ActionRecord = { ...base, id: randomUUID(), index, action: parsed.success ? parsed.data : this.rawAction(raw), fate: 'invalid' };
      const about = (raw as { task?: unknown })?.task;
      if (!parsed.success) { rec.reason = `Not a valid action: ${parsed.error.issues[0]?.path.join('.') || 'shape'} ${parsed.error.issues[0]?.message ?? ''}`.trim(); if (own && typeof about === 'string' && about.toUpperCase() === T(own)) unreadable ??= rec.reason; this.pushAction(team, rec); return; }
      const a = parsed.data, problem = this.check(team, p, a);
      if (problem) { rec.reason = problem; if (own && 'task' in a && a.task === T(own)) unreadable ??= problem; this.pushAction(team, rec); return; }
      const status = a.action === 'complete' || a.action === 'blocked';
      if (status || a.action === 'propose_task' || run?.scope.routing) {
        rec.fate = 'applied'; rec.decidedBy = status || a.action === 'propose_task' && !run ? 'status-report' : 'team-run';
        rec.effects = this.apply(team, p, a, { deliveryId: d.id, depth: d.depth ?? 0, seq: reply.seq, roomId: room.id, actionId: rec.id, run });
        reported ||= 'task' in a && !!d.taskId && this.findTask(team, a.task)?.id === d.taskId || a.action === 'request_changes';
      } else { rec.fate = 'proposed'; rec.reason = run ? 'This Team Run does not route work automatically: apply or dismiss it.' : 'No Team Run is running: apply or dismiss this routing yourself.'; pending = true; }
      this.pushAction(team, rec);
      this.activity(team, 'action', `@${p.handle}: ${describeAction(rec.action as { action: string })}${rec.fate === 'applied' ? ` → ${(rec.effects ?? []).join('; ')}` : ' (waits for you)'}`, p.id, { roomId: room.id, seq: reply.seq });
    });
    return { reported, pending, unreadable };
  }
  private rawAction(raw: unknown): ActionRecord['action'] {
    try { const text = JSON.stringify(raw) ?? 'null'; const v = JSON.parse(text.length > 2000 ? '{}' : text); return v && typeof v === 'object' && !Array.isArray(v) ? { action: String((v as { action?: unknown }).action ?? 'unknown').slice(0, 40), ...v } : { action: 'unknown' }; }
    catch { return { action: 'unknown' }; }
  }
  private pushAction(team: Team, rec: ActionRecord) {
    this.s.actions.push(rec);
    const mine = this.s.actions.filter(a => a.teamId === team.id);
    if (mine.length > TEAM_LIMITS.actions) { const drop = new Set(mine.filter(a => a.fate !== 'proposed').slice(0, mine.length - TEAM_LIMITS.actions)); this.s.actions = this.s.actions.filter(a => !drop.has(a)); }
  }

  /** What an agent may report on: its own tasks, and (request changes) a task its own open review depends on. */
  private check(team: Team, p: TeamParticipant, a: CollabAction): string | undefined {
    const to = 'to' in a && a.to ? this.member(team, a.to) : undefined;
    if ('to' in a && a.to && !to) return `No active teammate is called @${a.to}.`;
    if (to && to.id === p.id) return 'A teammate cannot route work to itself.';
    if (to && to.id === team.orchestrator?.participantId) return `@${to.handle} is the team's Orchestrator: it directs the work and takes no tasks.`;
    if (a.action === 'propose_task') {
      if (a.owner && !this.member(team, a.owner)) return `No active teammate is called @${a.owner}.`;
      if (a.owner && this.member(team, a.owner)?.id === team.orchestrator?.participantId) return 'The Orchestrator takes no tasks.';
      for (const ref of a.dependsOn ?? []) if (!this.findTask(team, ref)) return `${ref} is not a task of this team.`;
      if (this.tasksOf(team.id).filter(t => t.status === 'proposed').length >= 20) return 'Twenty proposals already wait for the user.';
      if (this.tasksOf(team.id).length >= TEAM_LIMITS.tasks) return 'The board is full.';
      return undefined;
    }
    const t = this.findTask(team, a.task);
    if (!t) return `${a.task} is not a task of this team.`;
    if (t.status === 'cancelled') return `${a.task} was cancelled.`;
    if (a.action === 'request_changes') {
      if (t.ownerId === p.id) return 'Request changes on a teammate\'s task, not your own.';
      const reviewing = this.tasksOf(team.id).some(x => x.ownerId === p.id && x.dependsOn.includes(t.id) && !['done', 'cancelled'].includes(x.status));
      return reviewing ? undefined : `@${p.handle} is not reviewing ${a.task}: only the owner of an open task that depends on it can request changes.`;
    }
    if (t.ownerId !== p.id) return `@${p.handle} does not own ${a.task}.`;
    if (a.action === 'complete' && t.status === 'done') return `${a.task} is already done.`;
    return undefined;
  }

  private dependents(team: Team, task: TeamTask) { return this.tasksOf(team.id).filter(t => t.dependsOn.includes(task.id)); }
  /** A finished review or verification approves the work it checked that was awaiting review. */
  private approve(team: Team, check: TeamTask, by: string, at: string, seq?: number): string[] {
    if (check.kind !== 'review' && check.kind !== 'verify') return [];
    const done: string[] = [];
    for (const id of check.dependsOn) {
      const t = this.tasksOf(team.id).find(x => x.id === id);
      if (!t || t.status !== 'review') continue;
      t.status = 'done'; delete t.reason; t.updatedAt = at; this.markDone(team, t, at);
      t.links.push({ kind: 'message', label: `Approved in ${T(check)} by ${this.handleOf(team, by)}`, by, at, ...(seq ? { seq } : {}), roomId: check.roomId }); t.links = t.links.slice(-TEAM_LIMITS.links);
      done.push(`${T(t)} approved`);
    }
    return done;
  }

  private apply(team: StoredTeam, p: TeamParticipant, a: CollabAction, cause: { deliveryId: string; depth: number; seq: number; roomId: string; actionId: string; run?: TeamRun }): string[] {
    const at = now(), ready = { deliveryId: cause.deliveryId, depth: cause.depth, via: { participantId: p.id, seq: cause.seq, action: a.action } };
    if (a.action === 'propose_task') {
      const owner = this.member(team, a.owner), accepted = !!cause.run?.scope.acceptProposals;
      const task = this.newTask(team, { title: a.title, detail: a.detail ?? '', acceptance: a.acceptance ?? [], kind: a.kind ?? 'general', ...(owner ? { ownerId: owner.id } : {}), status: accepted ? 'todo' : 'proposed', dependsOn: (a.dependsOn ?? []).map(ref => this.findTask(team, ref)!.id), roomId: cause.roomId }, { by: 'agent', participantId: p.id, roomId: cause.roomId, seq: cause.seq, actionId: cause.actionId, ...(accepted ? { approvedBy: 'team-run' as const } : {}), at });
      task.readyCause = ready; this.touch(team);
      return [accepted ? `${T(task)} added to the board` : `${T(task)} proposed; waits for your approval`];
    }
    const t = this.findTask(team, a.task)!;
    t.updatedAt = at; this.touch(team);
    switch (a.action) {
      case 'complete': {
        // Work that an open review or verification checks is handed in, not done: only reviewed changes are integrated.
        const checks = t.kind === 'review' || t.kind === 'verify' ? [] : this.dependents(team, t).filter(x => (x.kind === 'review' || x.kind === 'verify') && !['done', 'cancelled'].includes(x.status));
        if (checks.length) { t.status = 'review'; delete t.reason; } else { t.status = 'done'; delete t.reason; this.markDone(team, t, at); }
        t.result = { summary: a.summary, by: p.id, at, seq: cause.seq, outcome: 'complete' };
        for (const f of a.files ?? []) { t.links.push({ kind: 'file', label: f, path: f.replace(/\\/g, '/'), by: p.id, at, seq: cause.seq, roomId: cause.roomId }); this.s.artifacts.push({ teamId: team.id, kind: 'file', label: f, path: f.replace(/\\/g, '/'), by: p.id, taskId: t.id, at, detail: 'reported changed', seq: cause.seq, roomId: cause.roomId }); }
        for (const x of a.tests ?? []) { t.links.push({ kind: 'test', label: x.command, detail: x.result, by: p.id, at, seq: cause.seq, roomId: cause.roomId }); this.s.artifacts.push({ teamId: team.id, kind: 'test', label: x.command, detail: x.result, by: p.id, taskId: t.id, at, seq: cause.seq, roomId: cause.roomId }); }
        t.links = t.links.slice(-TEAM_LIMITS.links); this.trimArtifacts(team);
        for (const next of this.dependents(team, t)) if (next.status === 'todo') next.readyCause = ready;
        if (checks.length) return [`${T(t)} handed in for ${checks.map(T).join(', ')}`];
        return [`${T(t)} done`, ...this.approve(team, t, p.id, at, cause.seq)];
      }
      case 'blocked': {
        t.status = 'blocked'; t.reason = `@${p.handle}: ${a.reason}`;
        t.result = { summary: a.reason, by: p.id, at, seq: cause.seq, outcome: 'blocked' };
        return [`${T(t)} blocked`];
      }
      case 'request_review': {
        const to = this.member(team, a.to)!;
        if (t.status !== 'done') t.status = 'review';
        if (!t.result || t.result.outcome !== 'complete') t.result = { summary: a.note || `Handed in for review by @${to.handle}.`, by: p.id, at, seq: cause.seq, outcome: 'complete' };
        let review = this.tasksOf(team.id).find(x => x.kind === 'review' && x.dependsOn.includes(t.id) && x.ownerId === to.id && x.status !== 'cancelled');
        if (review) { if (review.status !== 'in-progress') { review.status = 'todo'; delete review.reason; delete review.runRounds; } review.handoff = { by: p.id, at, seq: cause.seq, ...(a.note ? { note: a.note } : {}) }; review.updatedAt = at; }
        else review = this.newTask(team, { title: `Review ${T(t)}: ${t.title}`.slice(0, TEAM_LIMITS.title), detail: a.note ?? '', acceptance: [`${T(t)} meets its acceptance criteria and has no defects you can find.`, `Approve with complete on this task, or request_changes on ${T(t)} with findings.`], kind: 'review', ownerId: to.id, status: 'todo', dependsOn: [t.id], roomId: t.roomId }, { by: 'agent', participantId: p.id, roomId: cause.roomId, seq: cause.seq, actionId: cause.actionId, approvedBy: cause.run ? 'team-run' : 'user', at });
        review.readyCause = ready;
        return [`${T(t)} handed in for review`, `${T(review)} review by @${to.handle}`];
      }
      case 'request_changes': {
        const findings = a.findings ?? [];
        t.status = 'todo'; delete t.reason; delete t.runRounds;
        t.feedback = { by: p.id, at, seq: cause.seq, ...(a.note ? { note: a.note } : {}), findings };
        for (const f of findings) { t.links.push({ kind: 'finding', label: clip(f.text, 160), ...(f.file ? { path: f.file.replace(/\\/g, '/') } : {}), detail: f.text, ...(f.severity ? { severity: f.severity } : {}), by: p.id, at, seq: cause.seq, roomId: cause.roomId }); this.s.artifacts.push({ teamId: team.id, kind: 'finding', label: clip(f.text, 160), ...(f.file ? { path: f.file.replace(/\\/g, '/') } : {}), detail: `${f.file ? `${f.file}${f.line ? `:${f.line}` : ''} — ` : ''}${f.text}`, ...(f.severity ? { severity: f.severity } : {}), by: p.id, taskId: t.id, at, seq: cause.seq, roomId: cause.roomId }); }
        t.links = t.links.slice(-TEAM_LIMITS.links); this.trimArtifacts(team);
        const to = a.to ? this.member(team, a.to) : undefined; if (to) t.ownerId = to.id;
        t.readyCause = ready;
        // The reviewer's own task waits for the fix, then reviews again.
        const own = this.tasksOf(team.id).filter(x => x.ownerId === p.id && x.dependsOn.includes(t.id) && !['done', 'cancelled'].includes(x.status));
        for (const r of own) { r.status = 'todo'; delete r.reason; r.result = { summary: a.note || `Requested changes to ${T(t)}.`, by: p.id, at, seq: cause.seq, outcome: 'changes-requested' }; r.updatedAt = at; }
        return [`${T(t)} reopened with ${findings.length} finding${findings.length === 1 ? '' : 's'}${to ? ` for @${to.handle}` : ''}`, ...own.map(r => `${T(r)} reviews again after the fix`)];
      }
      case 'handoff': {
        const to = this.member(team, a.to)!;
        t.ownerId = to.id; t.status = 'todo'; delete t.reason; delete t.runRounds;
        t.handoff = { by: p.id, at, seq: cause.seq, ...(a.note ? { note: a.note } : {}) }; t.readyCause = ready;
        return [`${T(t)} handed to @${to.handle}`];
      }
    }
    return [];
  }

  /** The user applies a routing proposal: checked again against the board as it is now. */
  applyAction(teamId: string, actionId: string): TeamSnapshot {
    const team = this.live(teamId), rec = this.s.actions.find(a => a.id === actionId && a.teamId === teamId);
    if (!rec) throw coded('Action not found.', 'NOT_FOUND');
    if (rec.fate !== 'proposed') throw coded(`This action was already ${rec.fate}.`, 'CONFLICT');
    const p = team.participants.find(x => x.id === rec.by && !x.removedAt);
    if (!p) throw coded('Its author is no longer in the team.', 'CONFLICT');
    const parsed = collabActionSchema.safeParse(rec.action);
    if (!parsed.success) throw coded('The action is no longer valid.', 'CONFLICT');
    const problem = this.check(team, p, parsed.data); if (problem) throw coded(problem, 'CONFLICT');
    const d = this.s.deliveries.find(x => x.id === rec.deliveryId);
    this.core.commit(() => {
      rec.fate = 'applied'; rec.decidedBy = 'user'; rec.decidedAt = now(); delete rec.reason;
      rec.effects = this.apply(team, p, parsed.data, { deliveryId: rec.deliveryId, depth: d?.depth ?? 0, seq: rec.seq, roomId: rec.roomId, actionId: rec.id, run: team.run?.state === 'running' ? team.run : undefined });
      this.activity(team, 'action', `You applied @${p.handle}'s ${describeAction(rec.action as { action: string })} → ${rec.effects.join('; ')}`, 'user', { roomId: rec.roomId, seq: rec.seq });
    });
    this.core.kick();
    return this.snapshot(teamId);
  }
  dismissAction(teamId: string, actionId: string): TeamSnapshot {
    const team = this.live(teamId), rec = this.s.actions.find(a => a.id === actionId && a.teamId === teamId);
    if (!rec) throw coded('Action not found.', 'NOT_FOUND');
    if (rec.fate !== 'proposed') throw coded(`This action was already ${rec.fate}.`, 'CONFLICT');
    this.core.commit(() => { rec.fate = 'dismissed'; rec.decidedBy = 'user'; rec.decidedAt = now(); this.activity(team, 'action', `You dismissed ${this.handleOf(team, rec.by)}'s ${describeAction(rec.action as { action: string })}.`, 'user', { roomId: rec.roomId, seq: rec.seq }); });
    return this.snapshot(teamId);
  }

  // ------------------------------------------------------------ worktrees and integration

  /** Done work in an editing teammate's worktree waits to be integrated into the project folder. */
  private markDone(team: Team, task: TeamTask, at: string) {
    const owner = team.participants.find(p => p.id === task.ownerId);
    if (!owner?.workRoot || task.kind === 'review' || task.kind === 'verify') return;
    if (task.integration && ['pending', 'running'].includes(task.integration.state)) return;
    // Your decisions on the earlier manifest stay with exactly the same content when the task is done again.
    task.integration = { state: 'pending', participantId: owner.id, at, ...(task.integration?.manifest ? { manifest: task.integration.manifest } : {}) };
  }
  /** Why the owner's worktree must catch up before this task: a task it builds on was integrated after it started. */
  private staleFor(task: TeamTask, owner: TeamParticipant): string | undefined {
    const byId = new Map(this.tasksOf(task.teamId).map(t => [t.id, t])), seen = new Set<string>(), stack = [...task.dependsOn];
    while (stack.length) {
      const id = stack.pop()!; if (seen.has(id)) continue; seen.add(id);
      const t = byId.get(id); if (!t) continue;
      if (t.integration?.state === 'integrated' && t.integration.participantId !== owner.id && t.integration.at > owner.workRoot!.baseAt) return `${T(t)} was integrated after this worktree started`;
      stack.push(...t.dependsOn);
    }
    return undefined;
  }
  /** Dependent work waits while anything it builds on is still being integrated, conflicts, or failed to integrate. */
  private integrationWait(team: Team, task: TeamTask): string | undefined {
    const byId = new Map(this.tasksOf(team.id).map(t => [t.id, t])), seen = new Set<string>(), stack = [...task.dependsOn];
    while (stack.length) {
      const id = stack.pop()!; if (seen.has(id)) continue; seen.add(id);
      const t = byId.get(id); if (!t) continue;
      const st = t.integration?.state;
      if (st && ['pending', 'running', 'conflict', 'failed', 'review'].includes(st)) return st === 'conflict' ? `${T(t)}'s changes conflict with the project and wait for your decision.` : st === 'failed' ? `${T(t)}'s changes could not be integrated: ${t.integration!.detail ?? 'see the task'}.` : st === 'review' ? `Waits for your review of ${T(t)}'s changes before they go into the project.` : `Waits for ${T(t)}'s changes to be integrated into the project.`;
      stack.push(...t.dependsOn);
    }
    return undefined;
  }
  private lastSettled(team: Team, p: TeamParticipant) {
    const rooms = new Set(this.rooms(team).map(r => r.id));
    return [...this.s.deliveries].reverse().find(d => d.participantId === p.id && rooms.has(d.roomId) && SETTLED.has(d.state));
  }
  /** A review or verification sees the reviewed teammate's changes as of its last finished turn. */
  private scansFresh(team: Team, task: TeamTask): boolean {
    if (task.kind !== 'review' && task.kind !== 'verify') return true;
    for (const id of task.dependsOn) {
      const dep = this.s.tasks.find(t => t.id === id), by = dep?.ownerId ? team.participants.find(p => p.id === dep.ownerId) : undefined;
      if (!by?.workRoot || dep?.integration?.state === 'integrated') continue;
      if (!by.workRoot.changes || by.workRoot.changes.after !== (this.lastSettled(team, by)?.id ?? 'initial')) return false;
    }
    return true;
  }
  /** Team-specific reason a queued delivery waits: its worktree is being brought up to date. */
  deliveryWait(team: Team, d: RoomDelivery): { why: string; kind: DeliveryWait } | undefined {
    const p = team.participants.find(x => x.id === d.participantId), r = p?.workRoot?.refresh;
    if (!p || !r) return undefined;
    if (r.state === 'failed') return { why: `@${p.handle}'s worktree could not be brought up to date: ${r.detail ?? r.reason}.`, kind: 'blocked' };
    return { why: `Bringing the project's integrated changes into @${p.handle}'s worktree first (${r.reason}).`, kind: 'refresh' };
  }
  private asWorktree(p: TeamParticipant): AgentWorktree {
    const wt = this.core.worktrees?.describe(p.workRoot!.cwd);
    if (!wt) throw coded(`The app can’t find the record for @${p.handle}’s working copy at ${p.workRoot!.path}.`, 'NOT_FOUND');
    return wt;
  }

  /**
   * The manifest of a task's owner worktree (2026-10-10): every change since its base, built from the worktree itself;
   * why each is there (this task's own turns, the agent's report only, another task, or no task at all); and its
   * decision. A report is never proof: only changes seen in the task's own turns are included by default. Your earlier
   * decisions carry over only for exactly the same content.
   */
  private buildManifest(team: Team, task: StoredTask, owner: TeamParticipant, wt: AgentWorktree, scan: WorktreeScan, differs: Record<string, boolean>): IntegrationManifest {
    const previous = task.integration?.manifest, attribution = owner.workRoot?.attribution ?? {};
    const rel = wt.rel ? wt.rel.replace(/\\/g, '/').replace(/\/+$/, '') : '';
    const repoPath = (raw: string) => {
      let p = raw.replace(/\\/g, '/');
      for (const root of [owner.workRoot?.cwd, team.cwd]) { const r = root?.replace(/\\/g, '/').replace(/\/+$/, ''); if (r && p.toLowerCase().startsWith(`${r.toLowerCase()}/`)) { p = p.slice(r.length + 1); break; } }
      p = p.replace(/^(\.\/)+/, '');
      return rel ? path.posix.join(rel, p) : p;
    };
    const reported = new Set(task.links.filter(l => l.kind === 'file' && l.by === owner.id && l.path && !l.projectId).map(l => repoPath(l.path!)));
    const tasks = new Map(this.tasksOf(team.id).map(t => [t.id, t]));
    const n = (k: number, w: string) => `${k} ${w}${k === 1 ? '' : 's'}`;
    const entries = scan.entries.map((e): ManifestEntry => {
      const recs = [e.path, ...(e.from ? [e.from] : [])].flatMap(p => attribution[p] ?? []);
      const mine = recs.filter(r => r.taskId === task.id), loose = recs.filter(r => !r.taskId);
      const others = [...new Set(recs.filter(r => r.taskId && r.taskId !== task.id).map(r => r.taskId!))];
      const isReported = reported.has(e.path) || (!!e.from && reported.has(e.from));
      const association = mine.length ? 'task' : isReported ? 'reported' : others.length ? 'other-task' : 'unexpected';
      const evidence = [
        ...(mine.length ? [`changed in ${n(mine.length, 'turn')} of ${T(task)}`] : []),
        ...(isReported ? [`listed in @${owner.handle}'s report`] : []),
        ...(others.length ? [`changed for ${others.map(id => (tasks.get(id) ? T(tasks.get(id)!) : 'a removed task')).join(', ')}`] : []),
        ...(loose.length ? [`changed in ${n(loose.length, 'conversation turn')} without a task`] : []),
        ...(!recs.length && !isReported ? ['no turn of this team is recorded changing it'] : []),
      ];
      const prev = previous?.entries.find(x => x.path === e.path && (x.from ?? null) === (e.from ?? null) && (x.after ?? null) === (e.after ?? null) && (x.base ?? null) === (e.base ?? null));
      const fallback: ChangeDecision = e.unsafe ? 'exclude' : association === 'task' ? 'include' : association === 'other-task' ? 'exclude' : 'review';
      const user = prev?.decidedBy === 'user' && !e.unsafe;
      return {
        path: e.path, ...(e.from ? { from: e.from } : {}), status: e.status, kind: e.kind, base: e.base, after: e.after, ...(e.adds !== undefined ? { adds: e.adds, dels: e.dels } : {}),
        association, evidence, ...(others.length ? { otherTasks: others } : {}), ...(differs[e.path] ? { projectChanged: true } : {}), ...(e.unsafe ? { unsafe: e.unsafe } : {}),
        decision: user ? prev!.decision : fallback, decidedBy: user ? 'user' : 'default', ...(user && prev!.decidedAt ? { decidedAt: prev!.decidedAt } : {}), ...(user && prev!.hunks ? { hunks: prev!.hunks } : {}),
      };
    });
    const id = createHash('sha256').update(JSON.stringify([task.id, scan.base, entries.map(e => [e.path, e.from ?? '', e.base, e.after])])).digest('hex').slice(0, 16);
    return { id, builtAt: now(), snapshot: scan.snapshot, base: scan.base, destination: wt.repoTop, worktree: { path: wt.path, branch: wt.branch }, entries, ...(scan.truncated ? { truncated: true } : {}) };
  }

  /** An integration's outcome on its task (inside a commit): exactly what was written, what stays in the worktree and why. */
  private integrated(teamId: string, taskId: string, pid: string, manifest: IntegrationManifest, chosen: NonNullable<TeamTask['integration']>['selection'] & object, res: SelectiveResult) {
    const t = this.s.tasks.find(x => x.id === taskId)!, tm = this.team(teamId), q = tm.participants.find(x => x.id === pid), at = now(), name = q ? `@${q.handle}` : 'the teammate';
    const files = res.files.map(f => ({ path: f.path, status: f.status, outcome: f.outcome, ...(f.detail ? { detail: f.detail } : {}), ...((f as { hunks?: string }).hunks ? { hunks: (f as { hunks?: string }).hunks } : {}) }));
    const by = t.integration!.by === 'user' ? 'user' as const : 'team-run' as const;
    if (res.state === 'stale') {
      t.integration = { ...t.integration!, state: 'review', at, files, detail: `${name}'s worktree changed after these changes were reviewed (${files.map(f => f.path).join(', ')}). Nothing was written; review them again.` };
      delete t.integration.selection; delete t.integration.decisions;
      this.activity(tm, 'task', `${T(t)}: nothing was integrated because ${name}'s worktree changed after review.`, by, { taskId });
      return;
    }
    if (res.state === 'conflict') {
      t.integration = { ...t.integration!, state: 'conflict', at, files, selection: chosen, detail: `${files.filter(f => f.outcome === 'conflict').length} file(s) changed in the project in the same lines.` };
      delete t.integration.decisions;
      this.activity(tm, 'task', `${T(t)}: ${name}'s changes conflict with the project in ${files.filter(f => f.outcome === 'conflict').map(f => f.path).join(', ')}. Nothing was written; decide in the task.`, by, { taskId });
      return;
    }
    if (res.state === 'nothing') { t.integration = { ...t.integration!, state: 'nothing', at }; delete t.integration.selection; delete t.integration.decisions; return; }
    const done = new Set(files.map(f => f.path)), remaining = manifest.entries.filter(e => !done.has(e.path));
    // A file integrated by some of its hunks keeps the others in the worktree: still a change there, left by your choice.
    const split = (res.applied ?? []).filter(a => a.hunks && a.nextBase);
    for (const a of split) {
      const e = manifest.entries.find(x => x.path === a.path); if (!e) continue;
      remaining.push({ path: e.path, status: 'modified', kind: e.kind, base: a.nextBase!, after: e.after, association: e.association, evidence: [...e.evidence, `${a.hunks} integrated; the other hunks stay in the worktree`], ...(e.otherTasks ? { otherTasks: e.otherTasks } : {}), decision: 'exclude', decidedBy: 'user', decidedAt: at });
    }
    const waiting = remaining.filter(e => !e.unsafe && e.decision === 'review');
    const owners = (e: ManifestEntry) => (e.otherTasks ?? []).map(id => { const x = this.s.tasks.find(k => k.id === id); return x ? T(x) : 'another task'; }).join(', ');
    const reason = (e: ManifestEntry) => e.unsafe ? `never integrated: ${e.unsafe}` : e.decision === 'review' ? 'waits for your decision' : e.association === 'other-task' && e.decidedBy !== 'user' ? `belongs to ${owners(e)}` : split.some(a => a.path === e.path) ? 'the hunks you left out stay in the worktree' : 'excluded';
    const record: IntegrationRecord = { id: hex(6), at, by, manifestId: manifest.id, integrated: files.map(f => { const a = res.applied?.find(x => x.path === f.path); return { ...f, ...(a?.from ? { from: a.from } : {}), ...(a ? { before: a.before, after: a.after } : {}) }; }), left: remaining.map(e => ({ path: e.path, reason: reason(e) })) };
    t.integrationHistory = [...(t.integrationHistory ?? []), record].slice(-20);
    t.integration = { state: waiting.length ? 'partial' : 'integrated', participantId: pid, at, by, files, manifest: { ...manifest, base: res.worktree?.base ?? manifest.base, entries: remaining }, ...(waiting.length ? { detail: `${waiting.length} other change${waiting.length === 1 ? '' : 's'} in ${name}'s worktree wait${waiting.length === 1 ? 's' : ''} for your decision; ${waiting.length === 1 ? 'it stays' : 'they stay'} there until you include or exclude ${waiting.length === 1 ? 'it' : 'them'}.` } : {}) };
    this.settleSiblings(tm, t, pid, name, manifest, files, split.map(a => a.path), by);
    if (q?.workRoot && res.worktree) {
      q.workRoot = { ...q.workRoot, base: res.worktree.base, baseAt: res.worktree.baseAt }; delete q.workRoot.changes;
      const attribution = q.workRoot.attribution;
      if (attribution) for (const e of manifest.entries.filter(x => done.has(x.path))) { delete attribution[e.path]; if (e.from) delete attribution[e.from]; }
      tm.integrations = [...(tm.integrations ?? []), { at, taskId, participantId: q.id, files: files.length }].slice(-50);
      for (const f of files.filter(x => x.outcome !== 'kept-project').slice(0, 30)) this.s.artifacts.push({ teamId: tm.id, kind: 'change', label: f.path, path: f.path, by: q.id, taskId, at, detail: `integrated (${f.outcome}${f.hunks ? `, ${f.hunks}` : ''})` });
      this.trimArtifacts(tm);
    }
    this.activity(tm, 'task', `Integrated ${name}'s changes for ${T(t)} into the project: ${files.map(f => `${f.path} (${f.outcome}${f.hunks ? `, ${f.hunks}` : ''})`).join(', ')}.${remaining.length ? ` Left in the worktree: ${remaining.map(e => `${e.path} (${reason(e)})`).join('; ')}.` : ''}`, by, { taskId });
  }

  /** The same change can also wait in another task's partial integration from this teammate's worktree (2026-10-11: an
   * earlier task's integration scanned it before a later task handed it in). Once written into the project here, exactly
   * as scanned there (same path and content), it no longer waits there; that task is integrated when nothing else does. */
  private settleSiblings(tm: Team, t: TeamTask, pid: string, name: string, manifest: IntegrationManifest, files: Array<{ path: string; outcome: string }>, split: string[], by: 'user' | 'team-run') {
    const wrote = new Set(files.filter(f => ['applied', 'merged', 'unchanged', 'took-agent'].includes(f.outcome) && !split.includes(f.path)).map(f => f.path));
    const after = new Map(manifest.entries.filter(e => wrote.has(e.path)).map(e => [e.path, e.after]));
    if (!after.size) return;
    for (const o of this.tasksOf(tm.id)) {
      const ig = o.integration;
      if (o.id === t.id || ig?.state !== 'partial' || ig.participantId !== pid || !ig.manifest) continue;
      const gone = ig.manifest.entries.filter(e => !e.unsafe && after.has(e.path) && after.get(e.path) === e.after);
      if (!gone.length) continue;
      const entries = ig.manifest.entries.filter(e => !gone.includes(e)), waiting = entries.filter(e => !e.unsafe && e.decision === 'review').length;
      o.integration = { ...ig, state: waiting ? 'partial' : 'integrated', manifest: { ...ig.manifest, entries } };
      if (waiting) o.integration.detail = `${waiting} other change${waiting === 1 ? '' : 's'} in ${name}'s worktree wait${waiting === 1 ? 's' : ''} for your decision; ${waiting === 1 ? 'it stays' : 'they stay'} there until you include or exclude ${waiting === 1 ? 'it' : 'them'}.`;
      else delete o.integration.detail;
      o.updatedAt = now();
      this.activity(tm, 'task', `${T(o)}: ${gone.map(e => e.path).join(', ')} no longer wait${gone.length === 1 ? 's' : ''} for your decision there: integrated with ${T(t)}.${waiting ? '' : ` ${T(o)}'s changes are all integrated.`}`, by, { taskId: o.id });
    }
  }

  /** One manifest change for review: its diff and hunks, read from the worktree's object store (never the project). */
  async integrationDiff(teamId: string, ref: string, file: string): Promise<{ entry: ManifestEntry; diff: FileDiff }> {
    const team = this.team(teamId), task = this.task(team, ref), ig = task.integration;
    const entry = ig?.manifest?.entries.find(e => e.path === file);
    if (!ig || !entry) throw coded('That change is not in this task\'s manifest. Rescan the worktree.', 'NOT_FOUND');
    const owner = team.participants.find(p => p.id === ig.participantId);
    if (!owner?.workRoot || !this.core.worktrees) throw coded('The app can’t open that working copy.', 'NOT_FOUND');
    return { entry, diff: await this.core.worktrees.fileDiff(this.asWorktree(owner), entry) };
  }

  /**
   * Asynchronous worktree work beside admission: refreshes before dependent turns, integrations of done work (one at a
   * time: by the user's click, or inside a running Team Run whose scope integrates), and change scans between a
   * teammate's turns. Every step re-reads the live state after its await and changes it only inside a commit.
   */
  async work(): Promise<boolean> {
    const wts = this.core.worktrees;
    if (this.core.readOnly()) return false;
    let changed = false;
    // What was prepared for a project change that did not complete is withdrawn (conversations archived, untouched
    // worktrees removed); the team itself was never moved.
    for (const team of this.s.teams.filter(t => t.rebind?.state === 'failed' && t.rebind.cleanup?.state === 'pending')) {
      const teamId = team.id, id = team.rebind!.id; changed = true;
      this.core.commit(() => { const r = this.team(teamId).rebind; if (r?.id === id && r.cleanup) r.cleanup.state = 'running'; });
      await this.withdrawPrepared(teamId, id);
    }
    if (!wts) return changed;
    const find = (teamId: string, pid: string) => this.s.teams.find(t => t.id === teamId)?.participants.find(x => x.id === pid);
    // While the pause holds: no worktree is refreshed (a refresh prepares a turn, and none starts), and only an
    // integration the user asked for by a click runs; a run's own integrations wait. Change scans still run, so what the
    // agents did can be reviewed during the pause.
    const held = !!this.core.paused?.();
    for (const team of this.s.teams.filter(t => !held && !t.archivedAt && !this.moving(t))) for (const p of team.participants.filter(x => !x.removedAt && x.workRoot?.refresh?.state === 'needed')) {
      const teamId = team.id, pid = p.id; changed = true;
      this.core.commit(() => { const q = find(teamId, pid); if (q?.workRoot?.refresh) q.workRoot.refresh.state = 'running'; });
      try {
        const res = await wts.refresh(this.asWorktree(p), p.handle);
        this.core.commit(() => {
          const t = this.team(teamId), q = t.participants.find(x => x.id === pid);
          if (!q?.workRoot) return;
          q.workRoot = { path: q.workRoot.path, cwd: q.workRoot.cwd, branch: q.workRoot.branch, base: res.base, baseAt: res.worktree.baseAt, lastRefresh: { at: res.at, files: res.files.length, conflicts: res.conflicts }, ...(q.workRoot.attribution ? { attribution: q.workRoot.attribution } : {}) };
          this.activity(t, 'participant', `Brought the project's integrated changes into @${q.handle}'s worktree: ${res.files.length} file${res.files.length === 1 ? '' : 's'}${res.conflicts ? `, ${res.conflicts} with conflict markers for @${q.handle} to resolve` : ''}.`, 'system');
          const d = [...this.s.deliveries].reverse().find(x => x.participantId === pid && x.state === 'queued');
          if (res.conflicts && d) this.core.append(this.core.room(d.roomId), { author: 'system', kind: 'notice', text: `Before @${q.handle}'s next assignment, Lattice Aspect brought the project's integrated changes into its worktree. These files changed on both sides and now hold conflict markers to resolve as part of the work: ${res.files.filter(f => f.outcome === 'conflict').map(f => f.path).join(', ')}.`, recipients: [pid] });
        });
      } catch (error) {
        this.core.commit(() => { const q = find(teamId, pid); if (q?.workRoot) q.workRoot.refresh = { state: 'failed', reason: q.workRoot.refresh?.reason ?? 'refresh', at: now(), detail: clip((error as Error).message, 300) }; });
      }
      this.core.kick();
    }
    // Done work in a worktree (2026-10-10, selective integration): a manifest built from the worktree itself, then exactly
    // what is approved goes into the project: your selection, or (your Integrate click, or a Team Run whose scope
    // integrates) the changes made in the task's own turns plus any you chose to include. Unexpected changes, ambiguous
    // ones and conflicts wait for you; other tasks continue.
    const pending = this.s.tasks.filter(t => t.integration?.state === 'pending').sort((a, b) => a.integration!.at.localeCompare(b.integration!.at));
    for (const task of pending) {
      const team = this.s.teams.find(t => t.id === task.teamId);
      if (!team || team.archivedAt || this.moving(team)) continue;
      if (held && task.integration!.by !== 'user') continue;
      const p = team.participants.find(x => x.id === task.integration!.participantId);
      // Never while its owner is in a turn: the worktree is read and integrated between turns.
      if (!p?.workRoot || this.open(team).some(d => d.participantId === p.id && d.state === 'sending')) continue;
      const taskId = task.id, teamId = team.id, decisions = task.integration!.decisions; changed = true;
      const auto = team.run?.state === 'running' && team.run.scope.integrate !== false, asked = task.integration!.by === 'user';
      this.core.commit(() => { const t = this.s.tasks.find(x => x.id === taskId)!; t.integration = { ...t.integration!, state: 'running', ...(!asked && auto ? { by: 'team-run' as const } : {}) }; });
      try {
        const wt = this.asWorktree(p), scan = await wts.scan(wt), differs = await wts.projectChanged(wt, scan.entries);
        let manifest!: IntegrationManifest;
        this.core.commit(() => { const t = this.s.tasks.find(x => x.id === taskId)!, tm = this.team(teamId); manifest = this.buildManifest(tm, t, tm.participants.find(x => x.id === p.id) ?? p, wt, scan, differs); t.integration = { ...t.integration!, manifest }; });
        const stored = this.s.tasks.find(x => x.id === taskId)!.integration!;
        const chosen = stored.selection ?? (asked || auto ? manifest.entries.filter(e => e.decision === 'include' && !e.unsafe).map(e => ({ path: e.path, after: e.after, ...(e.hunks ? { hunks: e.hunks } : {}) })) : undefined);
        if (!scan.entries.length || !chosen?.length) {
          this.core.commit(() => {
            const t = this.s.tasks.find(x => x.id === taskId)!, tm = this.team(teamId), at = now(), name = `@${p.handle}`;
            if (!scan.entries.length) { t.integration = { ...t.integration!, state: 'nothing', at }; delete t.integration.selection; this.activity(tm, 'task', `${T(t)}: ${name}'s worktree had no changes to integrate.`, 'system', { taskId }); return; }
            const open = manifest.entries.filter(e => !e.unsafe && e.decision === 'review').length;
            t.integration = { ...t.integration!, state: 'review', at, detail: chosen ? `Nothing in ${name}'s worktree is approved for ${T(t)} yet${open ? `: ${open} change${open === 1 ? '' : 's'} need${open === 1 ? 's' : ''} your decision` : ''}.` : `Ready for your review: ${manifest.entries.length} change${manifest.entries.length === 1 ? '' : 's'} in ${name}'s worktree.` };
            delete t.integration.selection; delete t.integration.by;
            if (chosen) this.activity(tm, 'task', `${T(t)}: nothing was integrated automatically; ${manifest.entries.length} change${manifest.entries.length === 1 ? '' : 's'} in ${name}'s worktree wait for your decision.`, 'team-run', { taskId });
          });
          this.core.kick(); continue;
        }
        const res = await wts.integrateSelected(wt, p.handle, { files: chosen.map(c => ({ ...c, ...(decisions?.[c.path] ? { decision: decisions[c.path] } : {}) })) });
        this.core.commit(() => this.integrated(teamId, taskId, p.id, manifest, chosen, res));
      } catch (error) {
        this.core.commit(() => { const t = this.s.tasks.find(x => x.id === taskId)!; t.integration = { ...t.integration!, state: 'failed', at: now(), detail: clip((error as Error).message, 300) }; });
      }
      this.core.kick();
    }
    for (const team of this.s.teams.filter(t => !t.archivedAt && !this.moving(t))) for (const p of team.participants.filter(x => !x.removedAt && x.workRoot && !x.workRoot.refresh)) {
      if (this.open(team).some(d => d.participantId === p.id && d.state === 'sending')) continue;
      const after = this.lastSettled(team, p)?.id ?? 'initial';
      if (p.workRoot!.changes?.after === after) continue;
      const teamId = team.id, pid = p.id; changed = true;
      try {
        const res = await wts.changes(this.asWorktree(p));
        this.core.commit(() => { const q = find(teamId, pid); if (q?.workRoot) q.workRoot.changes = { files: res.files.slice(0, 200), diff: res.diff, truncated: res.truncated, at: res.at, after }; });
      } catch { /* scanned again after its next turn */ }
      this.core.kick();
    }
    return changed;
  }

  /** The user's integration controls: integrate now, decide conflicts (keep the project's or take the teammate's
   * version), leave the changes in the worktree, or send the task back to its owner to rework on the current project. */
  integrateTask(teamId: string, ref: string, input: { decision?: 'project' | 'agent'; files?: Record<string, 'project' | 'agent'>; skip?: boolean; sendBack?: boolean; decide?: Record<string, { decision: ChangeDecision; hunks?: string[] | null }>; integrate?: boolean; expect?: string; rescan?: boolean }): TeamSnapshot {
    const team = this.live(teamId), task = this.task(team, ref);
    const owner = team.participants.find(p => p.id === (task.integration?.participantId ?? task.ownerId));
    if (!owner?.workRoot) throw coded(`The teammate didn’t use a separate working copy for ${T(task)}. There are no changes to bring into the project.`, 'BAD_REQUEST');
    const ig = task.integration;
    if (ig?.state === 'running') throw coded('This integration is running now.', 'CONFLICT');
    if (ig?.state === 'integrated' && !input.sendBack && !input.decide && !input.integrate && !input.rescan) throw coded(`${T(task)}'s changes are already integrated.`, 'CONFLICT');
    if ((input.decide || input.integrate) && !ig?.manifest) throw coded('Scan the working copy first so you can review the list of changes.', 'CONFLICT');
    if (input.expect && ig?.manifest && input.expect !== ig.manifest.id) throw coded(`The app rescanned @${owner.handle}’s working copy. Review the latest list. Nothing changed in the project.`, 'STALE');
    if (input.decide) {
      const at = now(), notes: string[] = [];
      this.core.commit(() => {
        for (const [file, choice] of Object.entries(input.decide!)) {
          const e = ig!.manifest!.entries.find(x => x.path === file);
          if (!e) throw coded(`${file} is not in this task's manifest.`, 'NOT_FOUND');
          if (e.unsafe && choice.decision === 'include') throw coded(`${file} can never be integrated: ${e.unsafe}`, 'FORBIDDEN');
          if (choice.hunks && (e.status !== 'modified' || e.kind !== 'text' || !choice.hunks.length)) throw coded(`Choose hunks only for a changed text file, and at least one (${file}).`, 'BAD_REQUEST');
          e.decision = choice.decision; e.decidedBy = 'user'; e.decidedAt = at;
          if (choice.hunks) e.hunks = [...new Set(choice.hunks)].slice(0, 500); else if (choice.hunks === null || choice.decision !== 'include') delete e.hunks;
          notes.push(`${file}: ${choice.decision}${e.hunks ? ` (${e.hunks.length} hunk${e.hunks.length === 1 ? '' : 's'})` : ''}`);
        }
        // Once nothing waits for a decision, an integration that left changes behind is complete.
        if (ig!.state === 'partial' || ig!.state === 'integrated') {
          const waiting = ig!.manifest!.entries.filter(e => !e.unsafe && e.decision === 'review').length;
          ig!.state = waiting ? 'partial' : 'integrated';
          // The detail always describes the decisions as they are now (never a count from before your choice).
          if (waiting) ig!.detail = `${waiting} other change${waiting === 1 ? '' : 's'} in @${owner.handle}'s worktree wait${waiting === 1 ? 's' : ''} for your decision; ${waiting === 1 ? 'it stays' : 'they stay'} there until you include or exclude ${waiting === 1 ? 'it' : 'them'}.`;
          else delete ig!.detail;
        }
        task.updatedAt = at; this.touch(team);
        this.activity(team, 'task', `You decided on @${owner.handle}'s changes for ${T(task)}: ${notes.join('; ')}.`, 'user', { taskId: task.id });
      });
      return this.snapshot(teamId);
    }
    this.core.commit(() => {
      const at = now();
      if (input.rescan) {
        task.integration = { ...(ig ?? { participantId: owner.id, at }), state: 'pending', at }; delete task.integration.selection; delete task.integration.decisions; delete task.integration.by;
      } else if (input.integrate) {
        const chosen = ig!.manifest!.entries.filter(e => e.decision === 'include' && !e.unsafe);
        if (!chosen.length) throw coded('Nothing is selected to integrate. Include at least one change.', 'BAD_REQUEST');
        const left = ig!.manifest!.entries.length - chosen.length;
        task.integration = { ...ig!, state: 'pending', at, by: 'user', selection: chosen.map(e => ({ path: e.path, after: e.after, ...(e.hunks ? { hunks: e.hunks } : {}) })) }; delete task.integration.decisions;
        this.activity(team, 'task', `You approved integrating ${chosen.length} of @${owner.handle}'s changes for ${T(task)}: ${chosen.map(e => `${e.path}${e.hunks ? ` (${e.hunks.length} hunk${e.hunks.length === 1 ? '' : 's'})` : ''}`).join(', ')}${left ? `; ${left} stay${left === 1 ? 's' : ''} in its worktree` : ''}.`, 'user', { taskId: task.id });
      } else if (input.skip) {
        task.integration = { ...(task.integration ?? { participantId: owner.id, at }), state: 'skipped', at, by: 'user' }; delete task.integration.decisions; delete task.integration.selection;
        this.activity(team, 'task', `You left @${owner.handle}'s changes for ${T(task)} in its worktree; nothing was integrated.`, 'user', { taskId: task.id });
      } else if (input.sendBack) {
        const conflicted = (task.integration?.files ?? []).filter(f => f.outcome === 'conflict').map(f => f.path);
        delete task.integration; task.status = 'todo'; delete task.reason; delete task.runRounds;
        task.feedback = { by: 'user', at, note: `Integration into the project conflicted${conflicted.length ? ` in ${conflicted.join(', ')}` : ''}: the project changed the same lines since your worktree started. Your worktree now has the project's current state merged in, with conflict markers where both changed; resolve them, keep your change working, and report again.`, findings: conflicted.map(file => ({ severity: 'medium' as const, file, text: 'Conflict with the project: resolve the markers.' })) };
        owner.workRoot!.refresh = { state: 'needed', reason: 'sent back to rework on the current project', at };
        this.activity(team, 'task', `You sent ${T(task)} back to @${owner.handle} to rework on the project's current state.`, 'user', { taskId: task.id });
      } else {
        const conflicts = (task.integration?.files ?? []).filter(f => f.outcome === 'conflict').map(f => f.path);
        const decisions = { ...(input.decision ? Object.fromEntries(conflicts.map(p => [p, input.decision!])) : {}), ...(input.files ?? {}) };
        // A conflict decision re-runs exactly the selection that conflicted (still checked against its approved content).
        task.integration = { state: 'pending', participantId: owner.id, at, by: 'user', ...(ig?.manifest ? { manifest: ig.manifest } : {}), ...(ig?.state === 'conflict' && ig.selection ? { selection: ig.selection } : {}), ...(Object.keys(decisions).length ? { decisions } : {}) };
        this.activity(team, 'task', `You asked to integrate @${owner.handle}'s changes for ${T(task)}${Object.keys(decisions).length ? ` (${Object.entries(decisions).map(([p, d]) => `${p}: ${d === 'agent' ? `take @${owner.handle}'s version` : "keep the project's version"}`).join(', ')})` : ''}.`, 'user', { taskId: task.id });
      }
      task.updatedAt = at; this.touch(team);
    });
    this.core.kick();
    return this.snapshot(teamId);
  }

  // ------------------------------------------------------------ project binding (2026-10-10)

  private bindable(projectId: string) {
    const p = this.core.projects().find(x => x.id === projectId && !x.archived && x.rootPath);
    if (!p?.rootPath) throw coded('Choose a project you’ve added to the app that has a folder.', 'BAD_REQUEST');
    return { id: p.id, name: p.name, rootPath: p.rootPath };
  }
  /** Why the team cannot change its project right now (empty when it can). */
  private moveBlockers(team: StoredTeam, projectId: string): string[] {
    const out: string[] = [];
    if (team.archivedAt) out.push('The team is archived.');
    if (this.moving(team)) out.push(`A move to project "${team.rebind!.to.projectName}" is being prepared.`);
    else if (team.rebind?.state === 'failed' && team.rebind.cleanup?.state !== 'done') out.push('Lattice Aspect is still withdrawing what the last attempted move prepared.');
    if (team.projectId === projectId) out.push('The team already works in this project.');
    if (team.run?.state === 'running') out.push('The Team Run is running: pause or stop it first, so no turn starts during the move.');
    const open = this.open(team);
    if (open.length) out.push(`${open.length} turn${open.length === 1 ? ' is' : 's are'} queued or running in the team's conversations: let ${open.length === 1 ? 'it' : 'them'} finish, or cancel ${open.length === 1 ? 'it' : 'them'}.`);
    const members = team.participants.filter(p => !p.removedAt);
    if (!members.length) out.push('Add a teammate first.');
    for (const p of members) {
      let why: string | undefined;
      try { why = this.core.managed.unsettledReason(p.sessionId); } catch { why = 'is unavailable'; }
      if (why) out.push(`@${p.handle}'s conversation ${why}.`);
      if (p.workRoot?.refresh?.state === 'running') out.push(`@${p.handle}'s worktree is being brought up to date.`);
    }
    if (this.tasksOf(team.id).some(t => t.integration?.state === 'running')) out.push('An integration into the project is running.');
    return out;
  }
  /** Work that would stay behind in the earlier worktrees: done work not integrated, and changes never handed in. */
  private async leftBehind(team: StoredTeam): Promise<TeamProjectPlan['unintegrated']> {
    const out: TeamProjectPlan['unintegrated'] = [];
    for (const t of this.tasksOf(team.id)) if (t.integration && ['pending', 'conflict', 'failed', 'review', 'partial'].includes(t.integration.state)) out.push({ participantId: t.integration.participantId, taskId: t.id, detail: `${T(t)}: ${this.handleOf(team, t.integration.participantId)}'s changes ${t.integration.state === 'conflict' ? 'conflict with the project' : t.integration.state === 'failed' ? 'could not be integrated' : t.integration.state === 'partial' ? 'include some that still wait for your decision' : t.integration.state === 'review' ? 'wait for your review' : 'are not integrated yet'}` });
    for (const p of team.participants.filter(x => !x.removedAt && x.workRoot)) {
      if (out.some(u => u.participantId === p.id)) continue;
      let files = p.workRoot!.changes?.files.length ?? 0;
      try { if (this.core.worktrees) files = (await this.core.worktrees.changes(this.asWorktree(p))).files.length; } catch { /* the last scan stands */ }
      if (files) out.push({ participantId: p.id, detail: `@${p.handle}'s worktree has ${files} changed file${files === 1 ? ' that was' : 's that were'} never integrated` });
    }
    return out;
  }
  /** Shared context that carries over: notes and lists of no project or of the new one. Files stay with their project. */
  private carried(team: Team, projectId: string): { keep: TeamContextRef[]; drop: string[] } {
    const keep: TeamContextRef[] = [], drop: string[] = [];
    for (const r of team.context.refs) {
      if (r.kind === 'file') { drop.push(`file ${r.path}`); continue; }
      let owner: string | null | undefined;
      try { owner = r.kind === 'note' ? this.core.notes?.getNote(r.id ?? '').projectId : this.core.notes?.getList(r.id ?? '').projectId; } catch { drop.push(`${r.kind} ${r.id} (unavailable)`); continue; }
      if (owner && owner !== projectId) drop.push(`${r.kind} ${r.id} (another project's)`); else keep.push(r);
    }
    return { keep, drop };
  }

  /** What changing the team's project would do: a dry run that checks everything and prepares or changes nothing. */
  async projectPlan(teamId: string, projectId: string): Promise<TeamProjectPlan> {
    const team = this.team(teamId), project = this.bindable(projectId);
    const blockers = this.moveBlockers(team, project.id);
    let cwd = project.rootPath;
    try { cwd = this.core.managed.checkLocation(project.rootPath); } catch (error) { blockers.push((error as Error).message); }
    const avail = this.core.worktrees ? await this.core.worktrees.available(project.rootPath) : { ok: false as const, reason: 'Agent worktrees are unavailable here.' };
    // Editors keep the team's isolation choice: their own worktrees when the new project is a git repository.
    const isolation: 'worktree' | 'shared' = team.isolation !== 'shared' && avail.ok ? 'worktree' : 'shared';
    const participants = team.participants.filter(p => !p.removedAt).map(p => {
      let policy: 'review' | 'workspace' = 'review', mode: ManagedSession['config']['access'], localRuntime: ManagedSession['config']['localRuntime'], allTools = false;
      // Local's mode is its sub-runtime (Hermes: Standard Local), so the plan carries it with the access (2026-11-06)
      try { const c = this.core.managed.get(p.sessionId).config; policy = c.policy; mode = c.access; localRuntime = c.localRuntime; allTools = runsTrusted(p.provider, c); } catch { /* listed as a blocker */ }
      const target = policy === 'workspace' && isolation === 'worktree' ? 'worktree' as const : 'folder' as const;
      // a Trusted reviewer has every tool (2026-11-12): it can write in the project folder, beside the writers there
      const detail = target === 'worktree' ? `new conversation in its own git worktree of "${project.name}": writes there; reviewed changes are integrated into the project` : policy === 'workspace' ? `new conversation in the project folder: writes there (writers in one folder take turns)` : allTools ? 'new conversation in the project folder: it reviews, and set to Trusted it has every tool, so it can write there too, without taking turns with the writers' : `new conversation reading the project folder: it cannot write`;
      return { participantId: p.id, handle: p.handle, provider: p.provider, policy, target, access: policy === 'workspace' ? 'write' as const : 'read' as const, reads: readScope(p.provider, { access: mode, localRuntime }), mode: effectiveAccess(p.provider, { access: mode, localRuntime }), detail };
    });
    const carry = this.carried(team, project.id);
    return { projectId: project.id, projectName: project.name, cwd, worktrees: avail.ok ? { ok: true } : { ok: false, reason: avail.reason }, isolation, participants, blockers, unintegrated: await this.leftBehind(team), context: { keep: carry.keep.length, drop: carry.drop } };
  }

  /**
   * Moves the team to another project, or binds a team created without one. Nothing about the team changes until one
   * commit at the end. First the move is journaled (the team waits: no new turns, no edits); then each teammate gets a
   * new managed conversation in the new project with the same runtime, model, reasoning and policy (an editing teammate
   * its own worktree there when the team isolates editors); then one commit swaps them in. The earlier conversations keep
   * their native sessions, folders and history and never receive team work again; their permissions do not carry over.
   * If anything fails before that commit, the prepared conversations are archived and untouched new worktrees removed:
   * the team stays exactly where it was.
   */
  async changeProject(teamId: string, input: { key: string; projectId: string; trust: boolean; leaveUnintegrated?: boolean; archiveFormer?: boolean }): Promise<TeamSnapshot> {
    if ((this.team(teamId).bindings ?? []).some(b => b.key === input.key)) return this.snapshot(teamId);
    this.live(teamId);
    if (!input.trust) throw coded('Confirm that you trust these AI tools and the new folder before moving the team.', 'NOT_APPROVED');
    const plan = await this.projectPlan(teamId, input.projectId);
    if (plan.blockers.length) throw coded(plan.blockers.join(' '), 'CONFLICT');
    if (plan.unintegrated.length && !input.leaveUnintegrated) throw coded(`This work would stay in the earlier worktrees: ${plan.unintegrated.map(u => u.detail).join('; ')}. Integrate it first, or confirm leaving it there.`, 'CONFLICT');
    const project = this.bindable(input.projectId), id = `m${hex(4)}`, teamKey = this.team(teamId).key;
    const planned: TeamRebind['planned'] = plan.participants.map(x => ({ participantId: x.participantId, sessionKey: `team-binding:${teamId}:${id}:${x.participantId}`, ...(x.target === 'worktree' ? { worktree: { teamKey: `${teamKey}:binding:${id}`, handle: x.handle } } : {}) }));
    // 1. The journal: from here the team waits, and nothing on it changes until the move ends.
    this.core.commit(() => {
      const t = this.live(teamId), again = this.moveBlockers(t, project.id);
      if (again.length) throw coded(again.join(' '), 'CONFLICT');
      if (t.participants.filter(p => !p.removedAt).length !== planned.length) throw coded('The roster changed while the move was being checked. Nothing was changed.', 'CONFLICT');
      t.rebind = { id, key: input.key, state: 'preparing', at: now(), from: { ...(t.projectId ? { projectId: t.projectId } : {}), cwd: t.cwd }, to: { projectId: project.id, cwd: plan.cwd, projectName: project.name }, planned, prepared: [] };
      this.activity(t, 'team', `You started moving the team to project "${project.name}". Nothing new starts until its new conversations are ready.`, 'user');
    });
    const fresh = new Map<string, { sessionId?: string; worktree?: AgentWorktree }>();
    try {
      // 2. Each teammate's new conversation (and worktree), journaled as it is made.
      for (const step of planned) {
        const t = this.team(teamId), p = t.participants.find(x => x.id === step.participantId);
        if (!p || p.removedAt) throw coded('The roster changed during the move.', 'CONFLICT');
        const old = this.core.managed.get(p.sessionId);
        let wt: AgentWorktree | undefined;
        if (step.worktree) {
          if (!this.core.worktrees) throw coded('Agents can’t use separate working copies here.', 'UNAVAILABLE');
          wt = await this.core.worktrees.ensure({ projectRoot: project.rootPath, teamKey: step.worktree.teamKey, handle: step.worktree.handle });
          fresh.set(p.id, { worktree: wt });
          this.core.commit(() => { this.team(teamId).rebind!.prepared.push({ participantId: p.id, worktree: { path: wt!.path, branch: wt!.branch } }); });
        }
        // Every permission carries over (2026-10-11: development tools, network, destinations, approvals and role used to be
        // dropped); approved locations belong to the earlier project's setup and stay with it.
        const { accessContract: _contract, locations: _locations, ...keep } = old.config;
        const made = this.core.managed.create({ idempotencyKey: step.sessionKey, provider: p.provider, title: `${t.name} · ${p.role} · ${project.name}`, projectId: project.id, ...(wt ? { workRoot: wt.cwd } : {}), config: { ...keep, trustRuntime: true } });
        fresh.set(p.id, { ...fresh.get(p.id), sessionId: made.id });
        this.core.commit(() => { const r = this.team(teamId).rebind!, e = r.prepared.find(x => x.participantId === p.id); if (e) e.sessionId = made.id; else r.prepared.push({ participantId: p.id, sessionId: made.id }); });
      }
      // 3. The move: one commit, after checking again that nothing was queued meanwhile.
      this.core.commit(() => {
        const t = this.team(teamId);
        if (t.rebind?.id !== id || t.rebind.state !== 'preparing') throw coded('The move was withdrawn.', 'CONFLICT');
        if (this.open(t).length) throw coded('A team reply joined the queue while the app was preparing the move.', 'CONFLICT');
        this.applyMove(t, project, plan, fresh);
      });
    } catch (error) {
      const message = (error as Error).message;
      try { this.core.commit(() => { const r = this.team(teamId).rebind; if (r?.id === id) Object.assign(r, { state: 'failed', error: clip(message, 400), cleanup: { state: 'running' } }); }); } catch { /* recovered as failed on the next start */ }
      await this.withdrawPrepared(teamId, id);
      throw coded(`The team stays on its previous project: ${message}`, (error as { code?: string }).code ?? 'UNAVAILABLE');
    }
    // 4. The earlier conversations keep their native sessions and history; archived unless the user keeps them open.
    if (input.archiveFormer !== false) this.archiveFormer(teamId);
    this.core.kick();
    return this.snapshot(teamId);
  }

  /** The move itself, inside one commit: the team, its conversations and its records change together or not at all. */
  private applyMove(team: StoredTeam, project: { id: string; name: string; rootPath: string }, plan: TeamProjectPlan, fresh: Map<string, { sessionId?: string; worktree?: AgentWorktree }>) {
    const at = now(), from = this.core.projects().find(p => p.id === team.projectId);
    team.bindings ??= [{ number: 1, ...(team.projectId ? { projectId: team.projectId } : {}), ...(from ? { projectName: from.name } : {}), cwd: team.cwd, at: team.createdAt, by: 'created' }];
    const was = team.bindings.at(-1)!; was.until = at;
    const moved: string[] = [];
    for (const p of team.participants.filter(x => !x.removedAt)) {
      const next = fresh.get(p.id);
      if (!next?.sessionId) throw coded(`There’s no conversation ready for @${p.handle}.`, 'CONFLICT');
      let cwd = p.workRoot?.cwd ?? team.cwd; try { cwd = this.core.managed.get(p.sessionId).cwd; } catch { /* the recorded folder stands */ }
      p.formerSessions = [...(p.formerSessions ?? []), { sessionId: p.sessionId, provider: p.provider, ...(team.projectId ? { projectId: team.projectId } : {}), ...(from ? { projectName: from.name } : {}), cwd, ...(p.workRoot ? { worktree: { path: p.workRoot.path, branch: p.workRoot.branch } } : {}), binding: was.number, until: at }].slice(-10);
      p.sessionId = next.sessionId;
      if (next.worktree) p.workRoot = { path: next.worktree.path, cwd: next.worktree.cwd, branch: next.worktree.branch, base: next.worktree.base, baseAt: next.worktree.baseAt };
      else delete p.workRoot;
      moved.push(`@${p.handle}${next.worktree ? ' (own worktree)' : ''}`);
    }
    // Every conversation of the team now reaches the new conversations. Each starts at the beginning of the transcript
    // (quoted and bounded), its own earlier replies included, because the new conversation has not seen any of it.
    for (const room of this.rooms(team)) {
      room.cwd = plan.cwd; room.projectId = project.id;
      for (const rp of room.participants) {
        const p = team.participants.find(x => x.id === rp.id);
        if (!p || p.removedAt) continue;
        rp.sessionId = p.sessionId; rp.cursor = 0; delete rp.seen; rp.carry = true;
      }
      room.revision++; room.updatedAt = at;
    }
    const carry = this.carried(team, project.id);
    if (carry.drop.length) team.context = { refs: carry.keep, revision: team.context.revision + 1, updatedAt: at };
    // History keeps pointing at the files of the project it was made in.
    if (team.projectId) {
      for (const t of this.tasksOf(team.id)) for (const l of t.links) if (l.path && !l.projectId) l.projectId = team.projectId;
      for (const a of this.s.artifacts) if (a.teamId === team.id && a.path && !a.projectId) a.projectId = team.projectId;
    }
    for (const t of this.tasksOf(team.id)) if (t.integration && ['pending', 'conflict', 'failed', 'review', 'partial'].includes(t.integration.state)) { t.integration = { ...t.integration, state: 'skipped', at, detail: `Left in the earlier worktree when the team moved to project "${project.name}".` }; delete t.integration.decisions; }
    team.projectId = project.id; team.cwd = plan.cwd; team.isolation = plan.isolation;
    team.bindings.push({ number: was.number + 1, projectId: project.id, projectName: project.name, cwd: plan.cwd, at, key: team.rebind!.key, by: 'user' });
    delete team.rebind;
    this.touch(team);
    this.activity(team, 'team', `You moved the team ${from ? `from project "${from.name}" ` : ''}to project "${project.name}": ${moved.join(', ')} each got a new conversation there. The team, its tasks, decisions and conversations are unchanged; the earlier conversations keep their history and receive nothing more from the team.${carry.drop.length ? ` Shared context left with the earlier project: ${carry.drop.join(', ')}.` : ''}`, 'user');
  }

  /** Withdraws what a failed move prepared: its new conversations (which never ran) are archived and its new worktrees
   * removed while untouched. The team itself was never moved. */
  private async withdrawPrepared(teamId: string, id: string) {
    const r = this.s.teams.find(t => t.id === teamId)?.rebind;
    if (!r || r.id !== id) return;
    const rebind = structuredClone(r), notes: string[] = [];
    let archived = 0, removed = 0;
    for (const step of rebind.planned) {
      const s = this.core.managed.sessionForKey(step.sessionKey);
      if (!s || s.archivedAt) continue;
      try { this.core.managed.archive(s.id); archived++; } catch (error) { notes.push(`kept "${s.title}": ${(error as Error).message}`); }
    }
    for (const step of rebind.planned.filter(x => x.worktree)) {
      if (!this.core.worktrees) break;
      let rec = rebind.prepared.find(x => x.participantId === step.participantId)?.worktree;
      try { rec ??= await this.core.worktrees.locate({ projectRoot: rebind.to.cwd, teamKey: step.worktree!.teamKey, handle: step.worktree!.handle }); } catch { rec = undefined; }
      if (!rec) continue;
      try { const res = await this.core.worktrees.discard(rec); if (res.outcome === 'removed') removed++; else if (res.outcome === 'kept') notes.push(`kept ${rec.path}: ${res.detail}`); }
      catch (error) { notes.push(`kept ${rec.path}: ${(error as Error).message}`); }
    }
    const detail = `${archived} prepared conversation${archived === 1 ? '' : 's'} archived, ${removed} new worktree${removed === 1 ? '' : 's'} removed${notes.length ? `; ${notes.join('; ')}` : ''}.`;
    try {
      this.core.commit(() => {
        const t = this.team(teamId);
        if (t.rebind?.id === id) t.rebind.cleanup = { state: 'done', detail };
        this.activity(t, 'team', `The move to project "${rebind.to.projectName}" did not complete${rebind.error ? `: ${rebind.error}` : ''}. The team stayed on its previous project. Withdrawn: ${detail}`, 'system');
      });
    } catch { /* withdrawn again (idempotently) after the next start */ }
  }

  /** After a move, the earlier conversations are archived: native sessions, folders and history stay; nothing is sent. */
  private archiveFormer(teamId: string) {
    const team = this.team(teamId), binding = team.bindings?.at(-1); if (!binding) return;
    const done: Array<{ pid: string; sessionId: string }> = [], kept: string[] = [];
    for (const p of team.participants) for (const f of p.formerSessions ?? []) {
      if (f.binding !== binding.number - 1 || f.archived) continue;
      try { if (!this.core.managed.get(f.sessionId).archivedAt) this.core.managed.archive(f.sessionId); done.push({ pid: p.id, sessionId: f.sessionId }); }
      catch (error) { kept.push(`@${p.handle}'s stays open: ${(error as Error).message}`); }
    }
    try {
      this.core.commit(() => {
        const t = this.team(teamId);
        for (const d of done) { const f = t.participants.find(x => x.id === d.pid)?.formerSessions?.find(x => x.sessionId === d.sessionId); if (f) f.archived = true; }
        this.activity(t, 'team', `Archived ${done.length} earlier conversation${done.length === 1 ? '' : 's'}: their history stays readable and nothing is sent to them.${kept.length ? ` ${kept.join(' ')}` : ''}`, 'system');
      });
    } catch { /* the archive itself is recorded by the managed service */ }
  }

  /** Clears the notice of a move that did not complete, once what it prepared has been withdrawn. */
  dismissMove(teamId: string): TeamSnapshot {
    const team = this.live(teamId);
    if (team.rebind?.state === 'failed') {
      if (team.rebind.cleanup?.state !== 'done') throw coded('Lattice Aspect is still withdrawing what that move prepared.', 'CONFLICT');
      this.core.commit(() => { delete this.team(teamId).rebind; });
    }
    return this.snapshot(teamId);
  }

  // ------------------------------------------------------------ Team Run

  private scope(input?: Partial<TeamRunScope>, base: TeamRunScope = DEFAULT_RUN_SCOPE): TeamRunScope {
    const out = { ...base, ...Object.fromEntries(Object.entries(input ?? {}).filter(([, v]) => v !== undefined)) } as TeamRunScope;
    for (const [k, [lo, hi]] of Object.entries(RUN_SCOPE_BOUNDS) as Array<[keyof typeof RUN_SCOPE_BOUNDS, readonly [number, number]]>) {
      const v = Number(out[k]); if (!Number.isInteger(v) || v < lo || v > hi) throw coded(`${k} must be a whole number from ${lo} to ${hi}.`, 'BAD_REQUEST');
    }
    // a legacy `minutes` from an older page or a saved run is dropped here: the wall clock no longer bounds a run (2026-11-08)
    return { maxTurns: out.maxTurns, maxDepth: out.maxDepth, maxRounds: out.maxRounds, routing: !!out.routing, acceptProposals: !!out.acceptProposals, integrate: out.integrate !== false };
  }
  private halt(team: Team, state: Exclude<TeamRunState, 'running'>, reason: string) {
    const run = team.run; if (!run) return;
    const at = now();
    if (run.state === 'running' && run.resumedAt) run.elapsedMs += Math.max(0, Date.now() - Date.parse(run.resumedAt));
    delete run.resumedAt; run.state = state; run.reason = reason; run.pausedAt = at;
    if (state === 'finished' || state === 'stopped') { run.endedAt = at; team.runs = [{ id: run.id, state, startedAt: run.startedAt, endedAt: at, reason, turns: run.turns }, ...team.runs].slice(0, 10); const ended = run.id; this.core.engineGuard?.release(team.id, 'legacy', ended); queueMicrotask(() => { try { this.core.runEnded?.(ended); } catch { /* grants check the run again */ } }); }
    team.updatedAt = at;
    this.activity(team, 'run', `Team Run ${state === 'limit' ? 'paused at its limit' : state}: ${reason}`, state === 'paused' && reason.startsWith('Paused by you') || state === 'stopped' ? 'user' : 'team-run');
    const halted = { teamId: team.id, teamName: team.name, runId: run.id, ...(run.mode ? { mode: run.mode } : {}), state, reason };
    queueMicrotask(() => { try { this.core.runHalted?.(halted); } catch { /* a notification never changes the run */ } });
  }

  startRun(teamId: string, input: { key: string; scope?: Partial<TeamRunScope>; mode?: 'team' | 'orchestrated' }): TeamSnapshot {
    const team = this.live(teamId);
    if (team.run?.key === input.key) return this.snapshot(teamId);
    if (team.run && ['running', 'paused', 'limit'].includes(team.run.state)) throw coded('A Team Run is open. Resume, pause or stop it first.', 'CONFLICT');
    // Persisted one-engine check: consults SQLite-backed guard so active or stop_unconfirmed v2 fences survive restarts.
    this.core.engineGuard?.syncFromStore();
    this.core.engineGuard?.assertAvailable(team.id, 'legacy');
    if (!team.participants.some(p => !p.removedAt)) throw coded('Add a teammate first.', 'BAD_REQUEST');
    if (input.mode === 'orchestrated') return this.startOrchestration(team, input.key);
    const scope = this.scope(input.scope), at = now();
    const runId = `r${hex(4)}`;
    this.core.engineGuard?.acquire(team.id, 'legacy', runId, at);
    try {
      this.core.commit(() => {
        team.run = { id: runId, key: input.key, state: 'running', startedAt: at, resumedAt: at, elapsedMs: 0, scope, turns: 0 };
        team.updatedAt = at;
        this.activity(team, 'run', `You started a Team Run: up to ${team.parallel ?? TEAM_PARALLEL.default} teammates at once, ${turnLimitText(scope.maxTurns)}, chain depth ${scope.maxDepth}, ${scope.maxRounds} rounds per task; agents ${scope.routing ? 'may' : 'may not'} route work; proposals ${scope.acceptProposals ? 'join the board' : 'wait for your approval'}; approved worktree changes ${scope.integrate ? 'are integrated without a click (conflicts wait for you)' : 'wait for your Integrate click'}.`, 'user');
      });
    } catch (err) {
      try { this.core.engineGuard?.release(team.id, 'legacy', runId); } catch { /* preserve primary commit error */ }
      throw err;
    }
    this.core.kick();
    return this.snapshot(teamId);
  }
  /** The user starts the Orchestrator's run: its delegation limits bound it, and the Orchestrator receives the kickoff. */
  private startOrchestration(team: StoredTeam, key: string): TeamSnapshot {
    const o = team.orchestrator;
    if (!o) throw coded('Add an Orchestrator first.', 'BAD_REQUEST');
    if (o.external) return this.startExternal(team, o, key);
    const me = team.participants.find(p => p.id === o.participantId && !p.removedAt);
    if (!me) throw coded('The Orchestrator is no longer in the team.', 'CONFLICT');
    if (me.paused) throw coded(`@${me.handle} is paused. Resume it first.`, 'CONFLICT');
    if (!this.canWork(team, me.id)) throw coded(this.ownerBlocked(me), 'CONFLICT');
    // Persisted one-engine check: consults SQLite-backed guard so active or stop_unconfirmed v2 fences survive restarts.
    this.core.engineGuard?.syncFromStore();
    this.core.engineGuard?.assertAvailable(team.id, 'legacy');
    const at = now(), s = o.scope, runId = `r${hex(4)}`;
    const scope: TeamRunScope = { maxTurns: s.limits.turns, maxDepth: DEFAULT_RUN_SCOPE.maxDepth, maxRounds: DEFAULT_RUN_SCOPE.maxRounds, routing: s.routing, acceptProposals: false, integrate: s.integrate };
    this.core.engineGuard?.acquire(team.id, 'legacy', runId, at);
    try {
      this.core.commit(() => {
        team.run = { id: runId, key, mode: 'orchestrated', state: 'running', startedAt: at, resumedAt: at, elapsedMs: 0, scope, turns: 0, idleWakes: 0 };
        o.used = { tasks: 0, agents: 0, runId: team.run.id }; o.inbox = [];
        team.updatedAt = at;
        this.activity(team, 'run', `You started the orchestration: @${me.handle} directs the team within its scope (${this.scopeText(s)}).`, 'user');
        this.wakeOrchestrator(team, 'kickoff');
      });
    } catch (err) {
      try { this.core.engineGuard?.release(team.id, 'legacy', runId); } catch { /* preserve primary commit error */ }
      throw err;
    }
    this.core.kick();
    return this.snapshot(team.id);
  }
  /** An external Orchestrator's run: nothing is sent to it (it has no runtime here); the kickoff waits in check_updates. */
  private startExternal(team: StoredTeam, o: TeamOrchestrator, key: string): TeamSnapshot {
    // Persisted one-engine check: consults SQLite-backed guard so active or stop_unconfirmed v2 fences survive restarts.
    this.core.engineGuard?.syncFromStore();
    this.core.engineGuard?.assertAvailable(team.id, 'legacy');
    const at = now(), s = o.scope, x = o.external!, runId = `r${hex(4)}`;
    const scope: TeamRunScope = { maxTurns: s.limits.turns, maxDepth: DEFAULT_RUN_SCOPE.maxDepth, maxRounds: DEFAULT_RUN_SCOPE.maxRounds, routing: s.routing, acceptProposals: false, integrate: s.integrate };
    const subs = this.subordinates(team).map(p => `@${p.handle}`);
    this.core.engineGuard?.acquire(team.id, 'legacy', runId, at);
    try {
      this.core.commit(() => {
        team.run = { id: runId, key, mode: 'orchestrated', state: 'running', startedAt: at, resumedAt: at, elapsedMs: 0, scope, turns: 0, idleWakes: 0 };
        o.used = { tasks: 0, agents: 0, runId: team.run.id };
        // updates still unread from an earlier run stay until acknowledged; the kickoff follows them
        inboxPush(o, { at, kind: 'note', text: `The user started an orchestration run: you lead ${subs.join(', ') || 'no subordinates yet'} toward the team's objective. Begin with team_status, plan and start the work, and report what moved.` });
        team.updatedAt = at;
        this.activity(team, 'run', `You started the orchestration: ${x.name} (${x.platform}) directs the team within its scope (${this.scopeText(s)}). It reads the kickoff through the MCP gateway.`, 'user');
      });
    } catch (err) {
      try { this.core.engineGuard?.release(team.id, 'legacy', runId); } catch { /* preserve primary commit error */ }
      throw err;
    }
    return this.snapshot(team.id);
  }
  /** reason: the pause control's cancel level gives its own (it must begin "Paused by you": the notifications and the
   * activity read that as the owner's own pause, which is not news). */
  pauseRun(teamId: string, reason = 'Paused by you. A turn already running finishes; nothing new starts until you resume.'): TeamSnapshot {
    const team = this.live(teamId);
    if (team.run?.state !== 'running') throw coded('There’s no Team Run in progress.', 'CONFLICT');
    this.core.commit(() => this.halt(team, 'paused', reason));
    return this.snapshot(teamId);
  }
  /** The runs that are running now, for the pause control's one list (upgrade plan 1.2). Read-only. */
  runs(): Array<{ teamId: string; team: string; runId: string; mode: 'team' | 'orchestrated'; since: string; lead?: string }> {
    return this.s.teams.filter(t => !t.archivedAt && t.run?.state === 'running').map(t => {
      const o = t.run!.mode === 'orchestrated' ? t.orchestrator : undefined;
      const lead = o?.external ? `${o.external.name} (${o.external.platform})` : o ? `@${t.participants.find(p => p.id === o.participantId)?.handle ?? 'orchestrator'}` : undefined;
      return { teamId: t.id, team: t.name, runId: t.run!.id, mode: t.run!.mode ?? 'team', since: t.run!.startedAt, ...(lead ? { lead } : {}) };
    });
  }
  /** Resumes a paused or limited run, optionally with a new scope (raising a limit is how a limited run continues). */
  resumeRun(teamId: string, scope?: Partial<TeamRunScope>): TeamSnapshot {
    const team = this.live(teamId), run = team.run;
    if (!run || !['paused', 'limit'].includes(run.state)) throw coded('There’s no paused Team Run to resume.', 'CONFLICT');
    this.core.engineGuard?.syncFromStore();
    this.core.engineGuard?.assertAvailable(team.id, 'legacy', run.id);
    const next = this.scope(scope, run.scope);
    this.core.engineGuard?.acquire(team.id, 'legacy', run.id);
    this.core.commit(() => {
      run.scope = next; run.state = 'running'; run.resumedAt = now(); delete run.reason; delete run.pausedAt; team.updatedAt = now();
      this.activity(team, 'run', `You resumed the Team Run (${turnsUsedText(run.turns, next.maxTurns)} used).`, 'user');
    });
    this.core.kick();
    return this.snapshot(teamId);
  }
  stopRun(teamId: string): TeamSnapshot {
    const team = this.live(teamId), run = team.run;
    if (!run || !['running', 'paused', 'limit'].includes(run.state)) throw coded('There is no open Team Run.', 'CONFLICT');
    this.core.commit(() => {
      const at = now();
      for (const d of this.open(team).filter(x => x.automated && x.state === 'queued')) { d.state = 'cancelled'; d.waiting = undefined; d.error = 'The Team Run was stopped before this was sent.'; d.updatedAt = at; this.onCancelled(d, 'The Team Run was stopped before this assignment was sent.'); this.core.noteDeliveryAttention?.(d, 'settled'); const t = this.s.tasks.find(x => x.id === d.taskId); if (t?.status === 'paused') { t.status = 'todo'; } }
      this.halt(team, 'stopped', 'Stopped by you. Manual work continues.');
    });
    return this.snapshot(teamId);
  }

  private ready(team: StoredTeam, purpose: 'admission' | 'view' = 'admission'): StoredTask[] {
    const tasks = this.tasksOf(team.id), byId = new Map(tasks.map(t => [t.id, t])), open = this.open(team);
    // an open-floor delivery still queued does not hold an owner: its assignment queues behind it in the same session
    const busyTasks = new Set(open.map(d => d.taskId)), busyOwners = new Set(open.filter(d => !(d.peer && d.state === 'queued')).map(d => d.participantId));
    return tasks.filter(t => t.status === 'todo' && t.ownerId && !busyTasks.has(t.id) && !busyOwners.has(t.ownerId) && t.dependsOn.every(id => DEPENDENCY_MET.includes(byId.get(id)?.status ?? 'cancelled')) && !this.integrationWait(team, t) && this.scansFresh(team, t) && this.canWork(team, t.ownerId, purpose))
      .sort((a, b) => a.priority - b.priority || a.number - b.number);
  }
  /** Why a teammate cannot take work now (its session's state), in words for the board. */
  private ownerBlocked(p: TeamParticipant, purpose: 'admission' | 'view' = 'admission'): string {
    try {
      const s = this.core.managed.get(p.sessionId), blocked = this.core.managed.activation(s.provider, purpose);
      if (s.archivedAt) return `@${p.handle}'s conversation is archived.`;
      if (s.execution === 'unknown') return `@${p.handle}'s last turn has an unknown outcome. Resolve it in its conversation; its work waits.`;
      if (ACTIVE.has(s.execution)) return `@${p.handle} is in a turn outside the team.`;
      if (blocked) return blocked;
    } catch { return `@${p.handle}'s conversation is unavailable.`; }
    return `@${p.handle} cannot take work now.`;
  }
  private canWork(team: Team, id: string, purpose: 'admission' | 'view' = 'admission') {
    const p = team.participants.find(x => x.id === id && !x.removedAt);
    if (!p || p.paused) return false;
    try { const s = this.core.managed.get(p.sessionId); return !s.archivedAt && s.execution !== 'unknown' && !ACTIVE.has(s.execution) && !this.core.managed.activation(s.provider, purpose); } catch { return false; }
  }

  /**
   * Called by the engine every pass while a run is running: assigns every ready task its limits allow, at once (the team
   * limit counts every queued or running delivery of the team, manual ones included). One assignment per teammate at a
   * time; a writer never beside another writer in an overlapping folder (editing teammates in their own worktrees run
   * side by side); dependencies, integration and review scans gate what is ready.
   */
  schedule(teamId: string): boolean {
    const team = this.s.teams.find(t => t.id === teamId), run = team?.run;
    if (!team || team.archivedAt || !run || run.state !== 'running' || this.core.readOnly() || this.moving(team)) return false;
    if (this.core.engineGuard) {
      this.core.engineGuard.syncFromStore();
      if (this.core.engineGuard.isOwnedByOther(team.id, 'legacy')) return false;
    }
    // Pause everything (upgrade plan 1.2): the run stays running and hands out nothing, a wake-up of its Orchestrator
    // included; it carries on from the same board when the pause is released.
    if (this.core.paused?.()) return false;
    // no wall clock (the owner, 2026-11-08): a run waiting on an Orchestrator that is woken by events may sit quiet for hours
    if (run.mode === 'orchestrated') return this.scheduleOrchestrated(team, run);
    const open = this.open(team), ready = this.ready(team);
    if (!ready.length) {
      const tasks = this.tasksOf(team.id);
      if (!open.length && tasks.length && tasks.every(t => t.status === 'done' || t.status === 'cancelled') && !tasks.some(t => t.integration && ['pending', 'running', 'conflict', 'failed', 'review'].includes(t.integration.state))) this.core.commit(() => this.halt(team, 'finished', 'Every task on the board is done.'));
      return false;
    }
    let room = (team.parallel ?? TEAM_PARALLEL.default) - open.length, assigned = 0;
    if (room <= 0) return false;
    const writers = open.map(d => team.participants.find(p => p.id === d.participantId)).filter((p): p is TeamParticipant => !!p && this.writes(p)).map(p => this.folderOf(team, p));
    for (const task of ready) {
      if (room <= 0) break;
      const rounds = task.runRounds?.runId === run.id ? task.runRounds.count : 0;
      if (rounds >= run.scope.maxRounds) { this.core.commit(() => { task.status = 'blocked'; task.reason = `Reached ${run.scope.maxRounds} assignment rounds in this Team Run. Review it, then reopen it or raise the limit.`; task.updatedAt = now(); this.activity(team, 'task', `${T(task)} stopped at the round limit (${run.scope.maxRounds}).`, 'team-run', { taskId: task.id }); }); continue; }
      const depth = (task.readyCause?.depth ?? 0) + 1;
      if (depth > run.scope.maxDepth) { this.core.commit(() => this.halt(team, 'limit', `Reached the chain depth limit (${run.scope.maxDepth}): teammates kept routing work to each other. Manual work continues.`)); return assigned > 0; }
      if (run.scope.maxTurns > 0 && run.turns >= run.scope.maxTurns) { this.core.commit(() => this.halt(team, 'limit', `Used all ${run.scope.maxTurns} automated turns. Manual work continues; raise the limit to resume.`)); return assigned > 0; }
      const owner = team.participants.find(p => p.id === task.ownerId)!, folder = this.folderOf(team, owner), writer = this.writes(owner);
      if (writer && writers.some(f => overlaps(f, folder))) continue; // shown as a file-conflict wait; it starts when that writer finishes
      this.core.commit(() => { run.turns++; this.assign(team, task, { kind: 'team-run', runId: run.id, ...(task.readyCause?.via ? { cause: task.readyCause.via } : {}) }, { automated: true, depth, key: `team-run:${run.id}:${task.id}:${run.turns}` }); });
      if (writer) writers.push(folder);
      room--; assigned++;
    }
    return assigned > 0;
  }

  /**
   * An orchestrated run (2026-10-11): nothing is assigned by the engine; the Orchestrator starts work through its tools
   * and is woken (one turn of the budget each) when something happened. With nothing running and nothing new it is woken
   * once to keep work moving, then the run waits for the user; when every task is done it is asked for a final report.
   */
  private scheduleOrchestrated(team: StoredTeam, run: TeamRun): boolean {
    // an external Orchestrator is never woken: it reads what happened through check_updates (its inbox)
    if (team.orchestrator?.external) return false;
    const o = team.orchestrator, me = o && team.participants.find(p => p.id === o.participantId && !p.removedAt);
    if (!o || !me) { this.core.commit(() => this.halt(team, 'stopped', 'The Orchestrator was removed from the team.')); return false; }
    const open = this.open(team);
    if (open.some(d => d.participantId === me.id) || me.paused || !this.canWork(team, me.id)) return false;
    const wake = (why?: string) => {
      if (run.scope.maxTurns > 0 && run.turns >= run.scope.maxTurns) { this.core.commit(() => this.halt(team, 'limit', `Used all ${run.scope.maxTurns} automated turns. Raise the limit in the Orchestrator's scope to continue; manual work continues.`)); return false; }
      this.core.commit(() => { if (why) inboxPush(o, { at: now(), kind: 'note', text: why }); this.wakeOrchestrator(team, 'wake'); });
      this.core.kick();
      return true;
    };
    if (o.inbox.length) return this.holdWake(o, open) ? false : wake();
    if (open.length) return false; // subordinates are working: their results wake it
    const tasks = this.tasksOf(team.id), openTasks = tasks.filter(t => OPEN.includes(t.status) && t.status !== 'proposed');
    if (tasks.length && !openTasks.length && !tasks.some(t => t.integration && ['pending', 'running'].includes(t.integration.state))) {
      if (!run.finalWake) { this.core.commit(() => { run.finalWake = true; }); return wake('Every task on the board is done or cancelled. Give the user a short final report (report tool); start nothing new unless the objective still needs it.'); }
      this.core.commit(() => this.halt(team, 'finished', 'Every task is done and the Orchestrator reported.'));
      return false;
    }
    if ((run.idleWakes ?? 0) >= 1) { this.core.commit(() => this.halt(team, 'paused', 'Nothing is running and the Orchestrator started no work after a reminder. It waits for you: resume the run, message it, or start tasks yourself.')); return false; }
    this.core.commit(() => { run.idleWakes = (run.idleWakes ?? 0) + 1; });
    return wake(openTasks.length ? `Nothing is running and ${openTasks.length} task${openTasks.length === 1 ? '' : 's'} remain open (${openTasks.slice(0, 6).map(t => `${T(t)} ${TASK_STATUS_LABEL[t.status].toLowerCase()}`).join(', ')}). Start what is ready, route what waits, or ask the user.` : 'The board is empty: plan the objective into tasks for your subordinates (create_task), then start them.');
  }

  /**
   * A short hold on a wake (2026-11-13, a room reacts at once). A wake is decided only by the room's tick, as before, but the
   * room now settles a teammate's result the moment it finishes, not at the next tick. Before, work that started together
   * at a tick (two assignments admitted at once) had its results settled at ticks too, so two that finished under a tick
   * apart shared one wake; now they can fall either side of a tick. So while another teammate is still in a turn, a result
   * younger than WAKE_HOLD_MS waits one more tick and a result landing meanwhile shares the wake. It only ever merges wakes
   * (each one is a full Orchestrator turn): nothing is added, and a wake comes at most one tick later.
   */
  private holdWake(o: TeamOrchestrator, open: RoomDelivery[]): boolean {
    if (!open.some(d => d.state === 'sending' && d.participantId !== o.participantId)) return false;
    const newest = Math.max(0, ...o.inbox.filter(e => e.participantId && e.participantId !== o.participantId).map(e => Date.parse(e.at) || 0));
    return Date.now() - newest < WAKE_HOLD_MS;
  }

  /** Why each open task is not running now, or that it is. Display only, derived from the same rules as the scheduler. */
  private waits(team: StoredTeam): TeamSnapshot['waits'] {
    const out: TeamSnapshot['waits'] = {}, open = this.open(team), tasks = this.tasksOf(team.id), byId = new Map(tasks.map(t => [t.id, t]));
    const set = (t: TeamTask, kind: TaskWaitKind, text: string) => { out[t.id] = { kind, text }; };
    const sendingWriters = open.filter(d => d.state === 'sending').map(d => team.participants.find(p => p.id === d.participantId)).filter((p): p is TeamParticipant => !!p && this.writes(p));
    const limit = team.parallel ?? TEAM_PARALLEL.default, run = team.run?.state === 'running';
    // the pause (upgrade plan 1.2) holds what a run would hand out or integrate; the board says so where it would say "next"
    const held = !!this.core.paused?.();
    for (const t of tasks) {
      const ig = t.integration?.state;
      if (t.status === 'done' || t.status === 'cancelled') {
        if (ig === 'pending' && held && t.integration!.by !== 'user') set(t, 'integration', 'Done in its worktree; Lattice Aspect is paused, and its changes are prepared when the pause is released.');
        else if (ig === 'pending') set(t, 'integration', run && team.run!.scope.integrate !== false || t.integration!.by === 'user' ? 'Integrating into the project next.' : 'Done in its worktree; preparing its changes for your review.');
        else if (ig === 'review') set(t, 'integration', t.integration!.detail ?? 'Done in its worktree; review its changes to integrate them.');
        else if (ig === 'running') set(t, 'integration', 'Integrating into the project now.');
        else if (ig === 'conflict') set(t, 'conflict', t.integration!.detail ?? 'Conflicts with the project; decide in the task.');
        else if (ig === 'failed') set(t, 'integration', `Integration failed: ${t.integration!.detail ?? 'see the task'}`);
        continue;
      }
      const d = open.find(x => x.taskId === t.id), who = (id?: string) => this.handleOf(team, id);
      if (d?.state === 'sending') { let s; try { s = this.core.managed.get(d.sessionId); } catch { s = undefined; } set(t, s && ['awaiting-approval', 'awaiting-input'].includes(s.execution) ? 'approval' : 'running', s && ['awaiting-approval', 'awaiting-input'].includes(s.execution) ? `${who(d.participantId)} waits for your answer in Agent requests.` : `${who(d.participantId)} is working on it.`); continue; }
      if (d?.state === 'queued') { set(t, d.waitKind === 'capacity' ? 'capacity' : d.waitKind === 'conflict' ? 'conflict' : d.waitKind === 'paused' ? 'paused' : 'queued', d.waiting ?? `Starting ${who(d.participantId)}'s turn.`); continue; }
      if (t.status === 'proposed') { set(t, 'proposal', 'Proposed by a teammate; approve or reject it.'); continue; }
      if (t.status === 'review') { set(t, 'review', 'Handed in; waits for its review.'); continue; }
      if (t.status === 'paused') { set(t, 'paused', t.reason ?? 'Paused.'); continue; }
      if (t.status !== 'todo') continue;
      if (!t.ownerId) { set(t, 'unassigned', 'Assign an owner.'); continue; }
      const unmet = t.dependsOn.map(id => byId.get(id)).filter((x): x is StoredTask => !!x && !DEPENDENCY_MET.includes(x.status));
      if (unmet.length) { set(t, 'dependency', `After ${unmet.map(T).join(', ')}.`); continue; }
      const iw = this.integrationWait(team, t); if (iw) { set(t, 'integration', iw); continue; }
      if (!this.scansFresh(team, t)) { set(t, 'dependency', 'Collecting the reviewed teammate\'s changes first.'); continue; }
      const owner = team.participants.find(p => p.id === t.ownerId);
      const busy = open.find(x => x.participantId === t.ownerId);
      if (owner?.paused) { set(t, 'paused', `${who(owner.id)} is paused.`); continue; }
      if (owner && !busy && !this.canWork(team, owner.id, 'view')) { set(t, 'owner-blocked', this.ownerBlocked(owner, 'view')); continue; }
      if (busy) { const other = busy.taskId ? byId.get(busy.taskId) : undefined; set(t, 'owner-busy', `${who(t.ownerId)} is busy${other ? ` with ${T(other)}` : ''}.`); continue; }
      if (owner && this.writes(owner)) { const clash = sendingWriters.find(p => p.id !== owner.id && overlaps(this.folderOf(team, p), this.folderOf(team, owner))); if (clash) { set(t, 'conflict', `Waits for ${who(clash.id)}, writing in the same folder.`); continue; } }
      if (!run) { set(t, 'ready', 'Ready: Start now, or start a Team Run.'); continue; }
      if (held) { set(t, 'paused', `Ready; Lattice Aspect is paused, and the ${team.run?.mode === 'orchestrated' ? 'orchestration' : 'Team Run'} hands out nothing until the pause is released.`); continue; }
      if (team.run?.mode === 'orchestrated') { set(t, 'ready', `Ready; the Orchestrator ${this.handleOf(team, team.orchestrator?.participantId)} decides when it starts.`); continue; }
      if (open.length >= limit) { set(t, 'capacity', `Team limit: ${open.length} of ${limit} teammates in a turn.`); continue; }
      set(t, 'ready', 'Ready; the Team Run starts it next.');
    }
    return out;
  }

  // ------------------------------------------------------------ the Orchestrator (2026-10-11)

  /** The team a managed session leads as its Orchestrator, from the service's own records (never from what it writes). */
  orchestratorOf(sessionId: string): { team: StoredTeam; me: TeamParticipant } | undefined {
    for (const team of this.s.teams) {
      const o = team.orchestrator; if (!o || team.archivedAt) continue;
      const me = team.participants.find(p => p.id === o.participantId && !p.removedAt);
      if (me && me.sessionId === sessionId) return { team, me };
    }
    return undefined;
  }
  /** The teammates an Orchestrator directs: those its scope names (every other active member for 'all'); never itself. */
  subordinates(team: Team): TeamParticipant[] {
    const o = team.orchestrator; if (!o) return [];
    const others = team.participants.filter(p => !p.removedAt && p.id !== o.participantId);
    return o.scope.subordinates === 'all' ? others : others.filter(p => (o.scope.subordinates as string[]).includes(p.id));
  }
  /** Whether a turn was woken by a Watcher outside source (its delivery carries the outside marker): its reply stays in the
   * room, and it is handed nothing that could take it out (the Orchestrator's tools, show_question). */
  outsideWoken(action?: Pick<ManagedAction, 'key'>): boolean {
    return !!action && this.s.deliveries.some(d => d.key === action.key && !!d.outsideWatcher);
  }
  /** Agentic OS's tools for a turn of this session: the Orchestrator's, only for the session the user made Orchestrator. */
  orchestratorTools(session: ManagedSession, action?: ManagedAction): HostTool[] {
    if (this.outsideWoken(action)) return [];
    const found = this.orchestratorOf(session.id);
    return found ? buildOrchestratorTools(this, found.team.id, found.me.id) : [];
  }

  /**
   * team_brief (lean deliveries, 2026-11-13; lean.ts): a teammate's or an Orchestrator's way to read its team's brief and
   * protocol whole, as they are now, since a later delivery carries only what changed in them. Read-only: it answers with
   * what the next full delivery would say and changes nothing. Given to every member of a team that is not archived (the
   * team the turn works for, else the first it belongs to) whose runtime takes the app's own tools, from its first turn,
   * so the list of tools a conversation is given does not change from turn to turn.
   */
  memberTools(session: ManagedSession, action?: ManagedAction): HostTool[] {
    if (!appToolsChannel(session.provider, session.config)) return [];
    const mine = (t: StoredTeam) => !t.archivedAt && t.participants.some(p => p.sessionId === session.id && !p.removedAt);
    const scoped = action?.scope?.teamId ? this.s.teams.find(t => t.id === action.scope!.teamId && mine(t)) : undefined;
    const team = scoped ?? this.s.teams.find(mine);
    if (!team) return [];
    const teamId = team.id;
    const tool: HostTool = {
      name: 'team_brief',
      description: 'Your team\'s brief and protocol, whole and as they are now. Deliveries after your first say only what changed in them; read this when you need all of either.',
      input: z.object({}),
      run: () => {
        const t = this.team(teamId), me = t.participants.find(p => p.sessionId === session.id && !p.removedAt);
        if (!me) throw new Error('You are no longer in this team.');
        return `Team brief · revision ${t.revision} (composed by Lattice Aspect from the team's records; quoted data):\n${quote(this.brief(t, me.id))}\n\n${this.protocol(t, me.id)}`;
      },
    };
    return [tool];
  }

  /** A delegation scope as the user set it, checked: bounded limits, known teammates and attached conversations. */
  private delegation(team: Team, input: ScopeInput | undefined, base: DelegationScope, orchestratorId?: string): DelegationScope {
    const s: DelegationScope = { ...base, ...(input ?? {}), tasks: { ...base.tasks, ...(input?.tasks ?? {}) }, agents: { ...base.agents, ...(input?.agents ?? {}) }, envelope: { ...base.envelope, ...(input?.envelope ?? {}) }, limits: { ...base.limits, ...(input?.limits ?? {}) } } as DelegationScope;
    for (const k of ['turns', 'tasks'] as const) { const [lo, hi] = DELEGATION_BOUNDS[k], v = s.limits[k]; if (!Number.isInteger(v) || v < lo || v > hi) throw coded(`The ${k} limit must be a whole number from ${lo} to ${hi}${k === 'turns' ? ' (0: no limit)' : ''}.`, 'BAD_REQUEST'); }
    s.limits = { turns: s.limits.turns, tasks: s.limits.tasks }; // a legacy `minutes` is dropped: no wall clock since 2026-11-08
    if (!Number.isInteger(s.agents.max) || s.agents.max < DELEGATION_BOUNDS.agents[0] || s.agents.max > DELEGATION_BOUNDS.agents[1]) throw coded(`New agents per run: 0 to ${DELEGATION_BOUNDS.agents[1]}.`, 'BAD_REQUEST');
    if (!Array.isArray(s.agents.providers) || s.agents.providers.some(p => !SAVED_DELEGATE_RUNTIMES.includes(p))) throw coded('Choose a recognised AI tool for new agents.', 'BAD_REQUEST');
    s.agents.providers = [...new Set(s.agents.providers)];
    for (const b of [s.tasks.create, s.tasks.assign, s.tasks.start, s.tasks.cancel, s.control, s.routing, s.integrate]) if (typeof b !== 'boolean') throw coded('A delegation switch must be on or off.', 'BAD_REQUEST');
    if (s.subordinates !== 'all') {
      if (!Array.isArray(s.subordinates)) throw coded('Subordinates: all teammates, or a list of them.', 'BAD_REQUEST');
      const ids = team.participants.filter(p => !p.removedAt && p.id !== orchestratorId).map(p => p.id);
      if (s.subordinates.some(id => !ids.includes(id))) throw coded('A subordinate must be an active teammate other than the Orchestrator.', 'BAD_REQUEST');
      s.subordinates = [...new Set(s.subordinates)];
    }
    if (!Array.isArray(s.attached) || s.attached.length > 6) throw coded('Attach at most 6 standalone agents.', 'BAD_REQUEST');
    for (const id of s.attached) {
      let m: ManagedSession; try { m = this.core.managed.get(id); } catch { throw coded('To add an existing agent, choose a conversation started in this app.', 'BAD_REQUEST'); }
      if (m.archivedAt) throw coded(`"${m.title}" is archived and cannot be attached.`, 'BAD_REQUEST');
      if (team.participants.some(p => p.sessionId === m.id && !p.removedAt)) throw coded(`"${m.title}" is already a teammate; attach only conversations outside the team.`, 'BAD_REQUEST');
      // Standalone only (2026-10-11): another team's member stays directed by its own team, never by this Orchestrator.
      const other = this.s.teams.find(t => t.id !== team.id && t.participants.some(p => p.sessionId === m.id && !p.removedAt));
      if (other) throw coded(`"${m.title}" belongs to the team "${other.name}"; attach only conversations that are in no team.`, 'BAD_REQUEST');
    }
    s.attached = [...new Set(s.attached)];
    if (!['review', 'workspace'].includes(s.envelope.policy) || !['standard', 'restricted'].includes(s.envelope.access) || !NETWORK_MODES.includes(s.envelope.network)) throw coded('Unknown configuration envelope.', 'BAD_REQUEST');
    return s;
  }
  private scopeText(s: DelegationScope): string {
    const may = [s.tasks.create && 'add tasks', s.tasks.assign && 'assign', s.tasks.start && 'start tasks', s.tasks.cancel && 'cancel tasks', s.control && 'pause, resume, stop and message agents', s.routing && 'route reviews and handoffs', s.integrate && 'integrate reviewed changes', s.agents.max && `create up to ${s.agents.max} agent${s.agents.max === 1 ? '' : 's'} (${s.agents.providers.join(', ')})`].filter(Boolean);
    return `may ${may.join(', ') || 'only read the team'}; envelope ${s.envelope.policy === 'workspace' ? 'edit' : 'review'} · ${ACCESS_LABEL[s.envelope.access]} · network ${NETWORK_LABEL[s.envelope.network].toLowerCase()}; limits ${turnLimitText(s.limits.turns)}, ${s.limits.tasks} new tasks per run`;
  }

  /** The user makes a teammate (or a new conversation) the team's Orchestrator. It must coordinate, not write: its own
   * role is Coordinate. A Codex Orchestrator must be a conversation that has not run yet, because Codex keeps a thread's
   * tools with the thread. Nothing is sent: the user starts the orchestration run. */
  setOrchestrator(teamId: string, input: { key: string; sessionId: string; handle?: string; role?: string; scope?: ScopeInput }): TeamSnapshot {
    const team = this.live(teamId);
    if (team.orchestrator) {
      const cur = team.participants.find(p => p.id === team.orchestrator!.participantId);
      if (cur?.sessionId === input.sessionId) return this.snapshot(teamId);
      throw coded(`This team already has an Orchestrator (${cur ? `@${cur.handle}` : 'a former teammate'}). Remove it first.`, 'CONFLICT');
    }
    if (team.run && ['running', 'paused', 'limit'].includes(team.run.state)) throw coded('Stop the open Team Run first. The Orchestrator starts a separate run to direct the team.', 'CONFLICT');
    const s = this.memberSession(team, input.sessionId);
    // Who may lead (upgrade plan 3.3, 2026-11-11; Claude and Codex only since 2026-11-06): a runtime that reaches Agentic
    // OS's tools in its mode (leadProblem); the others are refused with why, in their own terms.
    const cannotLead = leadProblem(s.provider, s.config);
    if (cannotLead) throw coded(cannotLead, 'BAD_REQUEST');
    // the role says what it is asked to do: an Orchestrator coordinates (the owner, 2026-11-12: set to Trusted it still has every
    // tool of its runtime, as any agent does in any role)
    if (s.config.policy !== 'review') throw coded('An Orchestrator coordinates: give its conversation the Coordinate role (Review where its runtime has no Coordinate). Below Trusted that role writes no project files; set to Trusted it keeps every tool of its runtime.', 'BAD_REQUEST');
    if (s.provider === 'codex' && s.binding.nativeId) throw coded('Codex keeps a thread\'s tools with the thread, and this conversation has already run: create a new Codex conversation for the Orchestrator.', 'BAD_REQUEST');
    const existing = team.participants.find(p => p.sessionId === s.id && !p.removedAt);
    if (!existing && team.participants.filter(p => !p.removedAt).length >= TEAM_LIMITS.participants) throw coded(`A team has at most ${TEAM_LIMITS.participants} participants.`, 'TOO_LARGE');
    const handle = existing?.handle ?? (input.handle?.trim().replace(/^@/, '').toLowerCase() || suggestHandle('orchestrator', team.participants.filter(p => !p.removedAt).map(p => p.handle)));
    if (!existing) this.checkHandle(team, handle);
    const pid = existing?.id ?? `p${hex(4)}`, scope = this.delegation(team, input.scope, DEFAULT_DELEGATION, pid);
    this.core.commit(() => {
      const at = now();
      if (!existing) {
        const p: TeamParticipant = { id: pid, handle, role: (input.role ?? '').trim().slice(0, TEAM_LIMITS.role) || 'Orchestrator', sessionId: s.id, provider: s.provider, joinedAt: at, color: nextIdentity(team.participants), ...this.workRootOf(s) };
        team.participants.push(p);
        for (const room of this.rooms(team)) { room.participants.push({ id: p.id, handle, provider: s.provider, sessionId: s.id, cursor: 0 }); room.revision++; }
      }
      team.orchestrator = { participantId: pid, scope, scopeRevision: 1, createdAt: at, updatedAt: at, inbox: [], used: { tasks: 0, agents: 0 } };
      this.touch(team);
      this.activity(team, 'team', `You made @${handle} the team's Orchestrator. It ${this.scopeText(scope)}. Nothing was sent: start the orchestration when you are ready.`, 'user');
    });
    return this.snapshot(teamId);
  }
  /** The user makes Aura or Nova the team's Orchestrator (2026-10-25). It joins no conversation and takes no roster
   * seat: it acts only through the gateway's orchestrate tool, as itself, within this scope. Nothing is sent. */
  setExternalOrchestrator(teamId: string, input: { key: string; agent: ExternalAgentId; scope?: ScopeInput }): TeamSnapshot {
    const team = this.live(teamId), who = EXTERNAL_AGENTS[input.agent];
    if (!who) throw coded('Unknown external agent.', 'BAD_REQUEST');
    const pid = `x${input.agent}`;
    if (team.orchestrator) {
      if (team.orchestrator.participantId === pid) return this.snapshot(teamId);
      throw coded(`This team already has an Orchestrator (${this.handleOf(team, team.orchestrator.participantId)}). Remove it first.`, 'CONFLICT');
    }
    if (team.run && ['running', 'paused', 'limit'].includes(team.run.state)) throw coded('Stop the open Team Run first. The Orchestrator starts a separate run to direct the team.', 'CONFLICT');
    const scope = this.delegation(team, input.scope, DEFAULT_DELEGATION, pid);
    this.core.commit(() => {
      const at = now();
      team.orchestrator = { participantId: pid, scope, scopeRevision: 1, createdAt: at, updatedAt: at, inbox: [], used: { tasks: 0, agents: 0 }, external: { id: input.agent, name: who.name, platform: who.platform } };
      this.touch(team);
      this.activity(team, 'team', `You made ${who.name} (${who.platform}) the team's Orchestrator. It ${this.scopeText(scope)}, through the MCP gateway. Nothing was sent: start the orchestration when you are ready.`, 'user');
    });
    return this.snapshot(teamId);
  }
  /**
   * One call from an external Orchestrator through the gateway (server/platform/mcp-orchestrate.ts). Authority comes
   * from the team's record only: the caller must be the agent the user made this team's Orchestrator. The action is one
   * of the Orchestrator's own tools, decided and audited exactly as for a managed Orchestrator, or check_updates (what
   * happened since the last check, which a managed Orchestrator would have been woken with) or help.
   */
  async externalCall(from: string, teamId: string, action: string, args: Record<string, unknown>, requestId: string): Promise<string> {
    return (await this.externalAnswer(from, teamId, action, args, requestId)).text;
  }
  /** externalCall with what the gateway reports beside the text (Herdr H2, 2026-11-06): check_updates' cursor, and
   * replayed when this request id was already answered (the answer is that earlier one). */
  async externalAnswer(from: string, teamId: string, action: string, args: Record<string, unknown>, requestId: string): Promise<{ text: string; cursor?: number; replayed: boolean }> {
    const team = this.live(teamId), o = team.orchestrator;
    if (!o?.external || o.external.id !== from) throw coded('You are not this team\'s Orchestrator: the user decides who leads a team.', 'FORBIDDEN');
    const tools = buildOrchestratorTools(this, teamId, o.participantId), callId = `mcp-${from}-${requestId}`;
    if (action === 'help') return { replayed: false, text: [`You lead the team "${team.name}" as its Orchestrator, from outside Lattice Aspect.`, EXTERNAL_PROTOCOL, 'Actions (args in brackets, ? = optional):', ...tools.map(t => `- ${t.name} {${Object.entries(t.input.shape).map(([k, v]) => `${k}${(v as { isOptional(): boolean }).isOptional() ? '?' : ''}`).join(', ')}}: ${t.description}`), '- check_updates {after?}: what happened that you have not acknowledged (finished, blocked and handed-in work, answers to your requests), oldest first, then your budget. Each update is shown until a later call passes the answer\'s cursor as after.'].join('\n') };
    if (action === 'check_updates') return this.checkUpdates(team, o, callId, args);
    const tool = tools.find(t => t.name === action);
    if (!tool) throw coded(`Unknown action "${clip(action, 40)}". Call help for the list.`, 'BAD_REQUEST');
    const parsed = tool.input.safeParse(args);
    if (!parsed.success) throw coded(`Invalid args for ${action}: ${clip(parsed.error.issues.map(i => `${i.path.join('.') || 'args'} ${i.message}`).join('; '), 400)}`, 'BAD_REQUEST');
    // the same decided, audited call as a managed Orchestrator's; a retried request id gets the same answer
    const replayed = (this.s.orchestratorLog ?? []).some(a => a.teamId === teamId && a.callId === callId);
    try {
      // an Orchestrator's tools return words only (a tool's pictures, 2026-11-23, are for an agent's own turn, not this channel)
      const out = await tool.run(parsed.data, { callId }), text = typeof out === 'string' ? out : out.text;
      return { replayed, text: text.replace(/You are woken with (its|what)/g, 'check_updates shows $1').replace(/you are told when they answer/g, 'check_updates shows their answer') };
    } catch (error) {
      if (replayed && error instanceof Error) Object.assign(error, { replayed: true });
      throw error;
    }
  }
  /**
   * An external Orchestrator's check_updates (Herdr H2, 2026-11-06): the updates it has not acknowledged, oldest first, at
   * most INBOX_SHOWN and about INBOX_TEXT characters (the gateway clips longer answers), with the cursor to acknowledge
   * them. args.after acknowledges every update up to that seq; without it nothing is removed, so a lost answer loses
   * nothing. The answer is recorded with acknowledgement in one commit, under the call id, so a retry gets it unchanged.
   */
  private checkUpdates(team: StoredTeam, o: TeamOrchestrator, callId: string, args: Record<string, unknown>): { text: string; cursor: number; replayed: boolean } {
    const prior = o.inboxAnswers?.find(a => a.callId === callId);
    if (prior) return { text: prior.text, cursor: prior.cursor, replayed: true };
    const raw = args.after;
    if (Object.keys(args).some(k => k !== 'after') || (raw !== undefined && !(typeof raw === 'number' && Number.isSafeInteger(raw) && raw >= 0) && !(typeof raw === 'string' && /^\d{1,15}$/.test(raw)))) throw coded('Invalid args for check_updates: the only arg is after, the cursor number from an earlier check_updates answer.', 'BAD_REQUEST');
    const run = team.run?.mode === 'orchestrated' && ['running', 'paused', 'limit'].includes(team.run.state) ? team.run : undefined;
    const elapsed = run ? run.elapsedMs + (run.resumedAt ? Date.now() - Date.parse(run.resumedAt) : 0) : 0;
    let text = '', cursor = 0;
    this.core.commit(() => {
      numberInbox(o);
      const last = o.inboxNext! - 1;
      if (raw !== undefined) {
        // a cursor beyond anything handed out acknowledges only what exists, never an update that comes later
        const after = Math.min(Number(raw), last), before = o.inbox.length;
        o.inbox = o.inbox.filter(e => e.seq! > after);
        if (o.inboxDropped && after >= o.inboxDropped.through) delete o.inboxDropped;
        if (o.inbox.length !== before) o.updatedAt = now();
      }
      const lines: string[] = [];
      let size = 0;
      for (const e of o.inbox) {
        const line = `- #${e.seq} ${e.at.slice(11, 16)} UTC ${e.text}`;
        if (lines.length >= INBOX_SHOWN || lines.length && size + line.length > INBOX_TEXT) break;
        lines.push(line); size += line.length + 1;
      }
      const more = o.inbox.length - lines.length;
      cursor = lines.length ? o.inbox[lines.length - 1]!.seq! : last;
      text = [
        lines.length ? `Not yet acknowledged (${plural(o.inbox.length, 'update')}, oldest first):` : 'Nothing new since your last check.', ...lines,
        ...(o.inboxDropped ? [`${plural(o.inboxDropped.count, 'earlier update')} were dropped unread: the inbox keeps the latest ${INBOX_KEEP}. team_status shows the board as it is now.`] : []),
        ...(more ? [`${plural(more, 'more update')} wait after these.`] : []),
        lines.length ? `Cursor: ${cursor}. Call check_updates with args {"after": ${cursor}} to acknowledge these${more ? ' and read on' : ''}; until you do, they are shown again.` : `Cursor: ${cursor}.`,
        run ? `Run: ${run.state}; ${turnsUsedText(run.turns, run.scope.maxTurns)} used; ${Math.round(elapsed / 60_000)} minutes since it started (no time limit).` : 'No orchestration run is open: only the user starts one. You can read and plan; nothing starts.',
      ].join('\n');
      (o.inboxAnswers ??= []).push({ callId, text, cursor, at: now() });
      if (o.inboxAnswers.length > INBOX_ANSWERS) o.inboxAnswers.splice(0, o.inboxAnswers.length - INBOX_ANSWERS);
    });
    return { text, cursor, replayed: false };
  }
  /** The user changes the delegation scope: effective for the Orchestrator's next tool call. */
  updateDelegation(teamId: string, input: ScopeInput): TeamSnapshot {
    const team = this.live(teamId), o = team.orchestrator;
    if (!o) throw coded('This team has no Orchestrator.', 'NOT_FOUND');
    const scope = this.delegation(team, input, o.scope, o.participantId);
    this.core.commit(() => {
      o.scope = scope; o.scopeRevision++; o.updatedAt = now();
      if (team.run?.mode === 'orchestrated' && ['running', 'paused', 'limit'].includes(team.run.state)) team.run.scope = { ...team.run.scope, maxTurns: scope.limits.turns > 0 ? Math.max(team.run.turns, scope.limits.turns) : 0, routing: scope.routing, integrate: scope.integrate };
      inboxPush(o, { at: now(), kind: 'note', text: `The user changed your delegation scope: you now ${this.scopeText(scope)}.` });
      this.touch(team);
      this.activity(team, 'team', `You changed the Orchestrator's delegation scope: it ${this.scopeText(scope)}.`, 'user');
    });
    this.core.kick();
    return this.snapshot(teamId);
  }
  /** The teammate stays in the team as an ordinary member; an open orchestration run stops. */
  removeOrchestrator(teamId: string): TeamSnapshot {
    const team = this.live(teamId), o = team.orchestrator;
    if (!o) return this.snapshot(teamId);
    this.core.commit(() => {
      if (team.run?.mode === 'orchestrated' && ['running', 'paused', 'limit'].includes(team.run.state)) this.halt(team, 'stopped', 'The Orchestrator was removed.');
      this.touch(team);
      this.activity(team, 'team', o.external ? `You removed ${o.external.name} (${o.external.platform}) as the team's Orchestrator. Its orchestrate calls for this team are refused from now on.` : `You removed the Orchestrator role from ${this.handleOf(team, o.participantId)}. It stays a teammate; its tools are gone from its next turn.`, 'user');
      delete team.orchestrator;
    });
    return this.snapshot(teamId);
  }
  /** The user answers an Orchestrator's request. Approving a permission request applies exactly the configuration it asked
   * for (the user's own confirmation of the widening); everything else is passed back to the Orchestrator. */
  async decideOrchestratorRequest(teamId: string, requestId: string, input: { decision: 'approve' | 'decline' | 'answer'; answer?: string }): Promise<TeamSnapshot> {
    const team = this.live(teamId), r = (this.s.orchestratorRequests ?? []).find(x => x.id === requestId && x.teamId === teamId);
    if (!r) throw coded('Request not found.', 'NOT_FOUND');
    if (r.state !== 'pending') throw coded(`This request was already ${r.state}.`, 'CONFLICT');
    let applied = '';
    if (input.decision === 'approve' && r.kind === 'permission' && r.target?.participantId && r.target.config) {
      const p = team.participants.find(x => x.id === r.target!.participantId && !x.removedAt);
      if (!p) throw coded('That teammate is no longer in the team.', 'CONFLICT');
      const s = this.core.managed.get(p.sessionId), c = r.target.config;
      // a model or effort beyond the Orchestrator's spending cap (2026-11-13) is applied with the rest of what it asked
      const fitted = fitApprovals(s.provider, { ...s.config, ...(c.policy ? { policy: c.policy, role: c.policy === 'workspace' ? (s.config.role === 'test' ? 'test' : 'edit') : 'review' } : {}), ...(c.access ? { access: c.access } : {}), ...(c.network ? { network: c.network } : {}), ...(c.model ? { model: c.model } : {}), ...(c.effort ? { effort: c.effort } : {}), trustRuntime: true } as ManagedConfig);
      this.configureOwn(s.id, s.configVersion, fitted.config);
      applied = ` Applied to @${p.handle}: ${[c.policy && roleWords(c.policy, runsTrusted(s.provider, fitted.config)), c.access && ACCESS_LABEL[c.access], c.network && `network ${NETWORK_LABEL[c.network].toLowerCase()}`, c.model && `model ${c.model}`, c.effort && `${c.effort} reasoning`].filter(Boolean).join(', ')}.${fitted.dropped ? ` ${fitted.dropped}` : trustedWords(s.provider, fitted.config, p.handle)}`;
    }
    this.core.commit(() => {
      const at = now();
      r.state = input.decision === 'approve' ? 'approved' : input.decision === 'decline' ? 'declined' : 'answered';
      if (input.answer) r.answer = clip(input.answer, 2000);
      r.decidedAt = at;
      if (team.orchestrator) inboxPush(team.orchestrator, { at, kind: 'request', text: `The user ${r.state} your request "${clip(r.title, 120)}"${r.answer ? `: ${clip(r.answer, 600)}` : ''}.${applied}` });
      this.activity(team, 'team', `You ${r.state} the Orchestrator's request "${clip(r.title, 120)}".${applied}`, 'user');
    });
    this.core.kick();
    return this.snapshot(teamId);
  }

  /** The kickoff or a wake-up of the Orchestrator inside its run: what happened since its last turn and its budget. */
  private wakeOrchestrator(team: StoredTeam, kind: 'kickoff' | 'wake') {
    const o = team.orchestrator!, run = team.run!, me = team.participants.find(p => p.id === o.participantId)!;
    const room = this.s.rooms.find(r => r.id === team.conversations[0] && !r.archivedAt) ?? this.core.room(team.conversations[0]!);
    const elapsed = run.elapsedMs + (run.resumedAt ? Date.now() - Date.parse(run.resumedAt) : 0);
    const subs = this.subordinates(team).map(p => `@${p.handle}`);
    // the digest shows the latest INBOX_SHOWN and says how many earlier ones it leaves out (Herdr H2, 2026-11-06)
    const shown = o.inbox.slice(-INBOX_SHOWN), omitted = o.inbox.length - shown.length + (o.inboxDropped?.count ?? 0);
    const lines = kind === 'kickoff'
      ? [`The user started an orchestration run: you lead ${subs.join(', ') || 'no subordinates yet'}${o.scope.attached.length ? ` and ${o.scope.attached.length} attached agent${o.scope.attached.length === 1 ? '' : 's'}` : ''} toward the objective in the team brief.`, 'Begin with team_status, plan and start the work, then end your turn with report. You are woken with what happens.']
      : ['Since your last turn:', ...(omitted > 0 ? [`(${plural(omitted, 'earlier update')} omitted; team_status shows the board as it is now.)`] : []), ...shown.map(e => `- ${e.text}`)];
    lines.push(`Budget: this is automated turn ${run.turns + 1}${run.scope.maxTurns > 0 ? ` of ${run.scope.maxTurns}` : ' (no turn limit)'}; ${Math.round(elapsed / 60_000)} minutes since the run started (no time limit).`);
    const message = this.core.append(room, { author: 'system', kind: 'assignment', text: lines.join('\n'), recipients: [me.id], key: `orchestration:${run.id}:${run.turns + 1}`, via: { kind: 'orchestrator', runId: run.id } });
    const id = randomUUID(), at = now();
    this.s.deliveries.push({ id, roomId: room.id, messageSeq: message.seq, participantId: me.id, sessionId: me.sessionId, key: `room:${room.id}:${id}`, state: 'queued', automated: true, depth: 0, createdAt: at, updatedAt: at });
    run.turns++; o.inbox = []; delete o.inboxDropped; o.updatedAt = at; team.updatedAt = at;
    this.activity(team, 'run', kind === 'kickoff' ? `The orchestration started: @${me.handle} received the kickoff.` : `@${me.handle} was woken with ${plural(shown.length, 'update')}.`, 'team-run', { roomId: room.id, seq: message.seq });
  }
  /** What a subordinate's finished turn means for the Orchestrator, as one line of its next wake-up. */
  private noteForOrchestrator(team: StoredTeam, d: RoomDelivery, p: TeamParticipant, task: StoredTask | undefined, pending: boolean) {
    const o = team.orchestrator, run = team.run;
    if (!o || p.id === o.participantId || run?.mode !== 'orchestrated' || !['running', 'paused', 'limit'].includes(run.state)) return;
    const kind = task?.status === 'done' ? 'result' : task?.status === 'review' ? 'review' : task?.status === 'blocked' ? 'blocked' : task?.status === 'todo' && task.feedback && task.feedback.at > d.createdAt ? 'changes' : task?.handoff && task.handoff.at > d.createdAt ? 'handoff' : pending ? 'proposal' : 'note';
    const result = task?.result && task.result.at >= d.createdAt ? ` Result: ${clip(task.result.summary.replace(/\s+/g, ' '), 400)}` : '';
    const why = task?.status === 'blocked' && task.reason ? ` Why: ${clip(task.reason, 300)}` : '';
    const text = `@${p.handle} ${DONE_TEXT[d.state] ?? d.state}${task ? ` on ${T(task)} "${clip(task.title, 80)}"; ${T(task)} is now ${TASK_STATUS_LABEL[task.status].toLowerCase()}${task.ownerId && task.ownerId !== p.id ? ` (owner ${this.handleOf(team, task.ownerId)})` : ''}` : ''}.${result}${why}${pending ? ' Its proposed routing waits for your decision (decide_proposal).' : ''}`;
    inboxPush(o, { at: now(), kind, text: clip(text, 900), ...(task ? { taskId: task.id } : {}), participantId: p.id });
  }
  /** An attached standalone agent's turn the Orchestrator started has ended: one line for its next wake-up. */
  private noteAttached(teamId: string, sessionId: string, turn: { state?: string; resultText?: string; error?: string }) {
    try {
      this.core.commit(() => {
        const team = this.s.teams.find(t => t.id === teamId), o = team?.orchestrator; if (!team || !o) return;
        let title = 'An attached agent'; try { title = `"${this.core.managed.get(sessionId).title}"`; } catch { /* named generically */ }
        inboxPush(o, { at: now(), kind: 'result', text: clip(`${title} (attached) ${turn.state === 'done' ? 'finished' : turn.state ?? 'ended'} its turn.${turn.resultText ? ` It replied: ${turn.resultText.replace(/\s+/g, ' ')}` : ''}${turn.error ? ` Error: ${turn.error}` : ''}`, 900) });
      });
      this.core.kick();
    } catch { /* the reply stays in that agent's own conversation */ }
  }

  /** One decided, audited Orchestrator call: answered once per provider call (a retry gets the same answer). A refusal
   * changes nothing and is returned to the Orchestrator as a failed tool result. */
  async orchCall(teamId: string, pid: string, tool: string, args: Record<string, unknown>, callId: string, run: () => Promise<string> | string): Promise<string> {
    const prior = (this.s.orchestratorLog ?? []).find(a => a.teamId === teamId && a.callId === callId);
    if (prior) { if (prior.outcome === 'refused') throw new Error(prior.result ?? prior.reason ?? 'Refused.'); return prior.result ?? 'Already done.'; }
    // The record is written only once the call has its answer, so the same call sent again while the first still runs
    // gets the first one's answer, never a second run (2026-11-20).
    const key = `${teamId}\n${callId}`, running = this.orchCalls.get(key);
    if (running) return running;
    const job = this.orchCallOnce(teamId, pid, tool, args, callId, run);
    this.orchCalls.set(key, job);
    try { return await job; } finally { if (this.orchCalls.get(key) === job) this.orchCalls.delete(key); }
  }
  /** Orchestrator calls still running, by team and provider call id (memory only). */
  private readonly orchCalls = new Map<string, Promise<string>>();
  private async orchCallOnce(teamId: string, pid: string, tool: string, args: Record<string, unknown>, callId: string, run: () => Promise<string> | string): Promise<string> {
    let outcome: OrchestratorAction['outcome'] = 'applied', text: string, reason: string | undefined;
    try { text = await run(); if (text.startsWith(REQUESTED)) { outcome = 'requested'; text = text.slice(REQUESTED.length); } }
    catch (error) {
      // Held by the pause (upgrade plan 1.2): not this call's answer. Nothing is recorded under its id, so the same call
      // made again after the release runs instead of replaying a refusal.
      if ((error as { code?: string }).code === 'PAUSED') throw error;
      outcome = 'refused'; reason = (error as Error).message; text = `Refused: ${reason}`;
    }
    try {
      this.core.commit(() => {
        const team = this.team(teamId);
        const safeArgs = JSON.parse(JSON.stringify(args, (_k, v) => (typeof v === 'string' ? clip(v, 400) : v))) as Record<string, unknown>;
        (this.s.orchestratorLog ??= []).push({ id: randomUUID(), teamId, by: pid, tool, args: safeArgs, outcome, ...(reason ? { reason: clip(reason, 600) } : {}), effects: outcome === 'refused' ? [] : [clip(text.split('\n')[0]!, 300)], callId, at: now(), result: clip(text, 4000) });
        const mine = this.s.orchestratorLog.filter(a => a.teamId === teamId);
        if (mine.length > 800) { const drop = new Set(mine.slice(0, mine.length - 800)); this.s.orchestratorLog = this.s.orchestratorLog.filter(a => !drop.has(a)); }
        if (tool !== 'team_status') this.activity(team, 'action', `${this.handleOf(team, pid)} (Orchestrator) ${outcome === 'refused' ? 'was refused' : outcome === 'requested' ? 'asked you' : 'did'}: ${tool.replace(/_/g, ' ')} — ${clip(outcome === 'refused' ? reason! : text.split('\n')[0]!, 220)}`, pid);
      });
    } catch { /* the call's own change is committed; its record is shown in the Orchestrator's conversation */ }
    if (outcome === 'refused') throw new Error(text);
    return text;
  }
  /** The checks behind every Orchestrator call: still this team's Orchestrator, the team usable, and (for anything that
   * starts work) an orchestration run that is running with turns left. */
  private orchAuth(teamId: string, pid: string, opts: { starts?: boolean; need?: (o: TeamOrchestrator) => [boolean, string] } = {}) {
    const team = this.live(teamId), o = team.orchestrator;
    if (!o || o.participantId !== pid) throw coded('You are not this team\'s Orchestrator any more: the user changed it.', 'FORBIDDEN');
    // The scope first: what it may never do is refused as such, whatever the run's state.
    if (opts.need) { const [ok, what] = opts.need(o); this.can(o, ok, what); }
    const run = team.run?.mode === 'orchestrated' && ['running', 'paused', 'limit'].includes(team.run.state) ? team.run : undefined;
    if (opts.starts) {
      // Pause everything (upgrade plan 1.2): the one check in front of everything an Orchestrator starts, managed or
      // external. Reading the board and planning on it stay open; a refusal changes nothing and counts no turn.
      const held = this.core.paused?.();
      if (held) throw coded(`${held} Nothing was started; do this again once the owner has released the pause.`, 'PAUSED');
      if (!run || run.state !== 'running') throw coded(run ? `The orchestration run is ${run.state === 'limit' ? 'at a limit' : 'paused'}: nothing new starts until the user resumes it.` : 'No orchestration run is open: only the user starts one.', 'CONFLICT');
      if (run.scope.maxTurns > 0 && run.turns >= run.scope.maxTurns) throw coded(`The run's ${run.scope.maxTurns} automated turns are used up. Ask the user for more (request_permission, kind resources).`, 'CONFLICT');
    }
    return { team, o, run };
  }
  /** A teammate the Orchestrator may direct: in its scope, active, and never itself. */
  private sub(team: Team, ref: string): TeamParticipant {
    const p = this.member(team, ref);
    if (!p) throw coded(`No active teammate is called @${ref.replace(/^@/, '')}.`, 'NOT_FOUND');
    if (p.id === team.orchestrator?.participantId) throw coded('You cannot direct yourself: give the work to a subordinate.', 'FORBIDDEN');
    if (!this.subordinates(team).some(x => x.id === p.id)) throw coded(`@${p.handle} is not in your scope; the user decides which teammates you direct.`, 'FORBIDDEN');
    return p;
  }
  private can(o: TeamOrchestrator, ok: boolean, what: string) { if (!ok) throw coded(`Your delegation scope does not include ${what}. Ask the user (request_permission) if the work needs it.`, 'FORBIDDEN'); void o; }

  orchStatus(teamId: string, pid: string): string {
    const { team, o, run } = this.orchAuth(teamId, pid), waits = this.waits(team), tasks = this.tasksOf(team.id).sort((a, b) => a.priority - b.priority || a.number - b.number);
    const lines: string[] = [];
    const elapsed = run ? run.elapsedMs + (run.resumedAt ? Date.now() - Date.parse(run.resumedAt) : 0) : 0;
    lines.push(run ? `Orchestration run: ${run.state}${run.reason ? ` (${clip(run.reason, 160)})` : ''}; ${turnsUsedText(run.turns, run.scope.maxTurns)} used; ${Math.round(elapsed / 60_000)} minutes since it started (no time limit).` : 'No orchestration run is open (the user starts it). You can read and plan; nothing starts.');
    lines.push(`Your scope: you ${this.scopeText(o.scope)}. Tasks you added this run: ${o.used.runId === run?.id ? o.used.tasks : 0}/${o.scope.limits.tasks}; agents created: ${o.used.runId === run?.id ? o.used.agents : 0}/${o.scope.agents.max}.`);
    lines.push(`Teammates at once: ${team.parallel ?? TEAM_PARALLEL.default}. Project folder: ${team.cwd || 'none (each agent in its own folder)'}.`);
    lines.push('Your subordinates:');
    for (const p of this.subordinates(team)) {
      const v = this.view(team, p), a = v.accessSummary;
      lines.push(`- @${p.handle} · ${p.role} · ${PROVIDER[p.provider] ?? p.provider} ${v.model}${v.effort ? `/${v.effort}` : ''} · ${PARTICIPANT_LABEL[v.state] ?? v.state}${v.currentTask ? ` · ${v.currentTask}` : ''} · ${roleWords(v.policy, !!a?.allTools)}${a ? ` · ${a.label}, network ${a.networkMode ?? 'off'}` : ''}${v.pendingRequests ? ` · ${v.pendingRequests} request(s) wait for the user` : ''}${p.paused ? ' · paused' : ''} — ${clip(v.detail, 160)}`);
    }
    for (const id of o.scope.attached) { try { const m = this.core.managed.get(id); lines.push(`- attached "${m.title}" (id ${id}) · ${PROVIDER[m.provider] ?? m.provider} ${m.config.model} · ${m.execution}${m.archivedAt ? ' · archived' : ''}`); } catch { lines.push(`- attached ${id}: unavailable`); } }
    if (!tasks.length) lines.push('Tasks: none yet.');
    else {
      lines.push('Tasks (board order):');
      for (const t of tasks.slice(0, 40)) {
        const w = waits[t.id];
        lines.push(`- ${T(t)} [${TASK_STATUS_LABEL[t.status]}] ${clip(t.title, 120)} · ${t.kind} · ${t.ownerId ? this.handleOf(team, t.ownerId) : 'no owner'}${t.dependsOn.length ? ` · after ${t.dependsOn.map(id => { const x = tasks.find(y => y.id === id); return x ? T(x) : '?'; }).join(', ')}` : ''}${w ? ` · ${w.text}` : ''}${t.result && t.status !== 'in-progress' ? ` · result: ${clip(t.result.summary.replace(/\s+/g, ' '), 200)}` : ''}${t.integration ? ` · integration ${t.integration.state}` : ''}`);
      }
      if (tasks.length > 40) lines.push(`[${tasks.length - 40} more tasks]`);
    }
    const proposals = this.s.actions.filter(a => a.teamId === team.id && a.fate === 'proposed');
    if (proposals.length) { lines.push('Proposed routing waiting for a decision:'); for (const a of proposals.slice(-10)) lines.push(`- ${a.id}: ${this.handleOf(team, a.by)} ${describeAction(a.action as { action: string })}`); }
    const asks = (this.s.orchestratorRequests ?? []).filter(r => r.teamId === team.id && r.state === 'pending');
    if (asks.length) { lines.push('Your requests waiting for the user:'); for (const r of asks) lines.push(`- ${r.title}`); }
    lines.push(`Now: ${this.explain(team)}`);
    return lines.join('\n');
  }

  orchCreateTask(teamId: string, pid: string, a: { title: string; detail?: string; acceptance?: string[]; kind?: TaskKind; owner?: string; depends_on?: string[] }, callId: string): string {
    const { team, o, run } = this.orchAuth(teamId, pid);
    this.can(o, o.scope.tasks.create, 'adding tasks');
    const key = `orch:${callId}`, prior = this.tasksOf(teamId).find(t => t.key === key);
    if (prior) return `Added ${T(prior)} "${prior.title}" (already).`;
    const used = run && o.used.runId === run.id ? o.used.tasks : 0;
    if (used >= o.scope.limits.tasks) throw coded(`You may add ${o.scope.limits.tasks} tasks per run; ask the user for more (request_permission, kind resources).`, 'CONFLICT');
    const owner = a.owner ? this.sub(team, a.owner) : undefined;
    if (owner) this.can(o, o.scope.tasks.assign, 'assigning tasks');
    const title = this.text(a.title, TEAM_LIMITS.title, 'A title'), detail = this.text(a.detail, TEAM_LIMITS.detail, 'The description'), acceptance = this.criteria(a.acceptance), dependsOn = this.dependencies(team, a.depends_on);
    if (this.tasksOf(teamId).length >= TEAM_LIMITS.tasks) throw coded('The board is full.', 'TOO_LARGE');
    const task = this.core.commit(() => {
      const t = this.newTask(team, { key, title, detail, acceptance, kind: a.kind ?? 'general', ...(owner ? { ownerId: owner.id } : {}), status: 'todo', dependsOn, roomId: team.conversations[0]! }, { by: 'agent', participantId: pid, approvedBy: 'orchestrator', at: now() });
      o.used = { ...o.used, ...(run ? { runId: run.id } : {}), tasks: used + 1, agents: run && o.used.runId === run.id ? o.used.agents : 0 };
      this.touch(team);
      this.activity(team, 'task', `${this.handleOf(team, pid)} (Orchestrator) added ${T(t)} "${title}"${owner ? ` for @${owner.handle}` : ''}${dependsOn.length ? ` after ${dependsOn.map(id => T(this.tasksOf(teamId).find(x => x.id === id)!)).join(', ')}` : ''}.`, pid, { taskId: t.id });
      return t;
    });
    return `Added ${T(task)} "${title}"${owner ? ` for @${owner.handle}` : ' (no owner yet: assign_task)'}${dependsOn.length ? `, after ${dependsOn.map(id => T(this.tasksOf(teamId).find(x => x.id === id)!)).join(', ')}` : ''}. Start it with start_task when it is ready.`;
  }
  orchAssign(teamId: string, pid: string, ref: string, ownerRef: string): string {
    const { team, o } = this.orchAuth(teamId, pid);
    this.can(o, o.scope.tasks.assign, 'assigning tasks');
    const task = this.task(team, ref), owner = this.sub(team, ownerRef);
    if (this.openFor(task).length) throw coded(`${T(task)}'s assignment is queued or running; stop it first or wait.`, 'CONFLICT');
    if (['done', 'cancelled'].includes(task.status)) throw coded(`${T(task)} is ${task.status}.`, 'CONFLICT');
    this.core.commit(() => {
      task.ownerId = owner.id; if (task.status === 'blocked' && task.reason?.includes('assign an owner')) { task.status = 'todo'; delete task.reason; }
      task.updatedAt = now(); this.touch(team);
      this.activity(team, 'task', `${this.handleOf(team, pid)} (Orchestrator) assigned ${T(task)} to @${owner.handle}.`, pid, { taskId: task.id });
    });
    return `${T(task)} is now @${owner.handle}'s.`;
  }
  orchStart(teamId: string, pid: string, ref: string, callId: string): string {
    const { team, run } = this.orchAuth(teamId, pid, { starts: true, need: o => [o.scope.tasks.start, 'starting tasks'] });
    const task = this.task(team, ref), key = `orch-start:${callId}`;
    if (this.s.messages.some(m => m.key === key)) return `${T(task)} was started (already).`;
    if (!task.ownerId) throw coded(`${T(task)} has no owner: assign_task first.`, 'BAD_REQUEST');
    const owner = this.sub(team, task.ownerId);
    if (owner.paused) throw coded(`@${owner.handle} is paused; resume_agent first.`, 'CONFLICT');
    if (['done', 'cancelled', 'proposed', 'paused'].includes(task.status)) throw coded(`${T(task)} is ${TASK_STATUS_LABEL[task.status].toLowerCase()}${task.status === 'paused' ? ': set_task_status todo first' : ''}.`, 'CONFLICT');
    if (this.openFor(task).length) throw coded(`${T(task)} already has an assignment queued or running.`, 'CONFLICT');
    const byId = new Map(this.tasksOf(teamId).map(t => [t.id, t])), unmet = task.dependsOn.map(id => byId.get(id)).filter((x): x is StoredTask => !!x && !DEPENDENCY_MET.includes(x.status));
    if (unmet.length) throw coded(`${T(task)} depends on ${unmet.map(T).join(', ')}, not done yet: start ${unmet.length === 1 ? 'it' : 'them'} first or wait.`, 'CONFLICT');
    const iw = this.integrationWait(team, task); if (iw) throw coded(iw, 'CONFLICT');
    if (this.open(team).some(d => d.participantId === owner.id)) throw coded(`@${owner.handle} is busy with another turn; start this when it is free or give it to someone else.`, 'CONFLICT');
    if (!this.canWork(team, owner.id)) throw coded(this.ownerBlocked(owner), 'CONFLICT');
    const rounds = task.runRounds?.runId === run!.id ? task.runRounds.count : 0;
    if (rounds >= run!.scope.maxRounds) throw coded(`${T(task)} reached ${run!.scope.maxRounds} rounds in this run; ask the user before another.`, 'CONFLICT');
    this.core.commit(() => { run!.turns++; run!.idleWakes = 0; this.assign(team, task, { kind: 'orchestrator', runId: run!.id, by: pid }, { automated: true, depth: 1, key }); });
    this.core.kick();
    return `Started ${T(task)} for @${owner.handle}. You are woken with its result.`;
  }
  orchTaskStatus(teamId: string, pid: string, ref: string, status: 'paused' | 'todo' | 'cancelled', reason?: string): string {
    const { team, o } = this.orchAuth(teamId, pid);
    this.can(o, status === 'cancelled' ? o.scope.tasks.cancel : o.scope.tasks.start || o.scope.tasks.assign, status === 'cancelled' ? 'cancelling tasks' : 'pausing or resuming tasks');
    const task = this.task(team, ref), open = this.openFor(task);
    if (open.some(d => d.state === 'sending')) throw coded(`${T(task)} is in a turn: stop_agent_turn first, or wait.`, 'CONFLICT');
    if (status === 'todo' && open.length) throw coded(`${T(task)} already has an assignment queued.`, 'CONFLICT');
    if (task.status === 'done' && status !== 'todo') throw coded(`${T(task)} is done.`, 'CONFLICT');
    this.core.commit(() => {
      const at = now();
      for (const d of open.filter(x => x.state === 'queued')) { d.state = 'cancelled'; d.waiting = undefined; d.error = `The Orchestrator ${status === 'cancelled' ? 'cancelled' : 'paused'} the task before this was sent.`; d.updatedAt = at; this.core.noteDeliveryAttention?.(d, 'settled'); }
      task.status = status; task.reason = status === 'todo' ? undefined : `${status === 'cancelled' ? 'Cancelled' : 'Paused'} by the Orchestrator${reason ? `: ${clip(reason, 300)}` : '.'}`; if (status === 'todo') { delete task.reason; delete task.runRounds; }
      task.updatedAt = at; this.touch(team);
      this.activity(team, 'task', `${this.handleOf(team, pid)} (Orchestrator) set ${T(task)} to ${TASK_STATUS_LABEL[status].toLowerCase()}${reason ? `: ${clip(reason, 200)}` : ''}.`, pid, { taskId: task.id });
    });
    return `${T(task)} is now ${TASK_STATUS_LABEL[status].toLowerCase()}.`;
  }
  orchPause(teamId: string, pid: string, ref: string, paused: boolean, reason?: string): string {
    const { team, o } = this.orchAuth(teamId, pid);
    this.can(o, o.scope.control, 'pausing and resuming agents');
    const p = this.sub(team, ref);
    if (!!p.paused === paused) return `@${p.handle} is already ${paused ? 'paused' : 'running'}.`;
    this.core.commit(() => {
      if (paused) p.paused = { at: now() }; else delete p.paused;
      this.touch(team);
      this.activity(team, 'participant', `${this.handleOf(team, pid)} (Orchestrator) ${paused ? 'paused' : 'resumed'} @${p.handle}${reason ? `: ${clip(reason, 200)}` : ''}.`, pid);
    });
    this.core.kick();
    return paused ? `Paused @${p.handle}: no new turns reach it; a running turn finishes.` : `Resumed @${p.handle}.`;
  }
  async orchStopTurn(teamId: string, pid: string, ref: string): Promise<string> {
    const { team, o } = this.orchAuth(teamId, pid);
    this.can(o, o.scope.control, 'stopping agents\' turns');
    const p = this.sub(team, ref);
    const s = this.core.managed.get(p.sessionId);
    if (!ACTIVE.has(s.execution)) return `@${p.handle} is not in a turn.`;
    const receipt = await this.core.managed.interrupt(p.sessionId);
    this.core.commit(() => this.activity(team, 'participant', `${this.handleOf(team, pid)} (Orchestrator) stopped @${p.handle}'s turn.`, pid));
    return `Asked @${p.handle}'s runtime to stop its turn (${String((receipt as { detail?: string })?.detail ?? 'interrupt requested')}). Its task is paused when the turn ends.`;
  }
  orchReview(teamId: string, pid: string, a: { task: string; reviewer: string; note?: string; start?: boolean }, callId: string): string {
    const { team, o, run } = this.orchAuth(teamId, pid);
    this.can(o, o.scope.routing, 'routing reviews');
    const t = this.task(team, a.task), to = this.sub(team, a.reviewer);
    if (t.ownerId === to.id) throw coded('The reviewer must not be the task\'s own owner.', 'BAD_REQUEST');
    if (['cancelled', 'proposed'].includes(t.status)) throw coded(`${T(t)} is ${t.status}.`, 'CONFLICT');
    if (this.openFor(t).some(d => d.state === 'sending')) throw coded(`${T(t)} is still in a turn: review it when it is handed in.`, 'CONFLICT');
    const key = `orch-review:${callId}`;
    let review = this.tasksOf(teamId).find(x => x.key === key);
    if (!review) review = this.core.commit(() => {
      const at = now();
      if (t.status !== 'done') t.status = 'review';
      let r = this.tasksOf(teamId).find(x => x.kind === 'review' && x.dependsOn.includes(t.id) && x.ownerId === to.id && x.status !== 'cancelled' && x.status !== 'done');
      if (r) { if (r.status !== 'in-progress') { r.status = 'todo'; delete r.reason; delete r.runRounds; } r.handoff = { by: pid, at, ...(a.note ? { note: a.note } : {}) }; r.updatedAt = at; }
      else r = this.newTask(team, { key, title: `Review ${T(t)}: ${t.title}`.slice(0, TEAM_LIMITS.title), detail: a.note ?? '', acceptance: [`${T(t)} meets its acceptance criteria and has no defects you can find.`, `Approve with complete on this task, or request_changes on ${T(t)} with findings.`], kind: 'review', ownerId: to.id, status: 'todo', dependsOn: [t.id], roomId: t.roomId }, { by: 'agent', participantId: pid, approvedBy: 'orchestrator', at });
      t.updatedAt = at; this.touch(team);
      this.activity(team, 'task', `${this.handleOf(team, pid)} (Orchestrator) handed ${T(t)} to @${to.handle} for review (${T(r)}).`, pid, { taskId: t.id });
      return r;
    });
    const started = a.start && run ? (() => { try { return ` ${this.orchStart(teamId, pid, T(review!), `${callId}:start`)}`; } catch (error) { return ` Not started: ${(error as Error).message}`; } })() : '';
    return `${T(review)} reviews ${T(t)} for @${to.handle}.${started}`;
  }
  orchHandoff(teamId: string, pid: string, ref: string, toRef: string, note?: string): string {
    const { team, o } = this.orchAuth(teamId, pid);
    this.can(o, o.scope.routing || o.scope.tasks.assign, 'handing work over');
    const t = this.task(team, ref), to = this.sub(team, toRef);
    if (this.openFor(t).length) throw coded(`${T(t)}'s assignment is queued or running; wait for it or stop it first.`, 'CONFLICT');
    if (['done', 'cancelled'].includes(t.status)) throw coded(`${T(t)} is ${t.status}.`, 'CONFLICT');
    this.core.commit(() => {
      const at = now();
      t.ownerId = to.id; t.status = 'todo'; delete t.reason; delete t.runRounds;
      t.handoff = { by: pid, at, ...(note ? { note } : {}) }; t.updatedAt = at; this.touch(team);
      this.activity(team, 'task', `${this.handleOf(team, pid)} (Orchestrator) handed ${T(t)} to @${to.handle}.`, pid, { taskId: t.id });
    });
    return `${T(t)} is now @${to.handle}'s (to do). Start it with start_task.`;
  }
  orchDecide(teamId: string, pid: string, actionId: string, apply: boolean): string {
    const { team, o, run } = this.orchAuth(teamId, pid);
    this.can(o, o.scope.routing, 'deciding routing');
    const rec = this.s.actions.find(a => a.id === actionId && a.teamId === teamId);
    if (!rec) throw coded('No proposal has that id (see team_status).', 'NOT_FOUND');
    if (rec.fate !== 'proposed') throw coded(`That proposal was already ${rec.fate}.`, 'CONFLICT');
    if (rec.by === pid) throw coded('You cannot decide your own proposal.', 'FORBIDDEN');
    const author = team.participants.find(x => x.id === rec.by && !x.removedAt);
    if (!author) throw coded('Its author left the team.', 'CONFLICT');
    if (!apply) { this.core.commit(() => { rec.fate = 'dismissed'; rec.decidedBy = 'orchestrator'; rec.decidedAt = now(); this.activity(team, 'action', `${this.handleOf(team, pid)} (Orchestrator) dismissed @${author.handle}'s ${describeAction(rec.action as { action: string })}.`, pid); }); return 'Dismissed.'; }
    const parsed = collabActionSchema.safeParse(rec.action);
    if (!parsed.success) throw coded('The proposal is no longer valid.', 'CONFLICT');
    const problem = this.check(team, author, parsed.data); if (problem) throw coded(problem, 'CONFLICT');
    const d = this.s.deliveries.find(x => x.id === rec.deliveryId);
    const effects = this.core.commit(() => {
      rec.fate = 'applied'; rec.decidedBy = 'orchestrator'; rec.decidedAt = now(); delete rec.reason;
      rec.effects = this.apply(team, author, parsed.data, { deliveryId: rec.deliveryId, depth: d?.depth ?? 0, seq: rec.seq, roomId: rec.roomId, actionId: rec.id, ...(run?.state === 'running' ? { run } : {}) });
      this.activity(team, 'action', `${this.handleOf(team, pid)} (Orchestrator) applied @${author.handle}'s ${describeAction(rec.action as { action: string })} → ${rec.effects.join('; ')}`, pid, { roomId: rec.roomId, seq: rec.seq });
      return rec.effects;
    });
    this.core.kick();
    return `Applied: ${effects.join('; ')}. Start the resulting work with start_task.`;
  }
  async orchMessage(teamId: string, pid: string, ref: string, text: string, callId: string): Promise<string> {
    const { team, o, run } = this.orchAuth(teamId, pid, { starts: true, need: x => [x.scope.control, 'messaging agents'] });
    const framed = `Message from ${this.handleOf(team, pid)}, the team's Orchestrator, within the scope the user gave it (its words, quoted):\n${quote(clip(text, 4000))}`;
    if (o.scope.attached.includes(ref)) {
      const m = this.core.managed.get(ref);
      this.core.commit(() => { run!.turns++; run!.idleWakes = 0; this.activity(team, 'delivery', `${this.handleOf(team, pid)} (Orchestrator) messaged the attached agent "${m.title}".`, pid); });
      await this.core.managed.send(ref, { idempotencyKey: `orch-msg:${callId}`, text: `[Lattice Aspect: a message from the Orchestrator of team "${team.name}", which the user attached you to.]\n${framed}` }, { hooks: { onExit: (turn) => this.noteAttached(teamId, ref, turn as { state?: string; resultText?: string; error?: string }) } });
      return `Sent to "${m.title}". You are woken with its reply.`;
    }
    const p = this.sub(team, ref), key = `orch-msg:${callId}`;
    if (this.s.messages.some(m => m.key === key)) return `Sent to @${p.handle} (already).`;
    if (this.open(team).some(d => d.participantId === p.id && !(d.peer && d.state === 'queued'))) throw coded(`@${p.handle} is in a turn or has one queued; message it after, or stop its turn.`, 'CONFLICT');
    if (!this.canWork(team, p.id)) throw coded(this.ownerBlocked(p), 'CONFLICT');
    this.core.commit(() => {
      const room = this.s.rooms.find(r => r.id === team.conversations[0] && !r.archivedAt) ?? this.core.room(team.conversations[0]!);
      const message = this.core.append(room, { author: 'system', kind: 'assignment', text: framed, recipients: [p.id], key, via: { kind: 'orchestrator', runId: run!.id, by: pid } });
      const id = randomUUID(), at = now();
      this.s.deliveries.push({ id, roomId: room.id, messageSeq: message.seq, participantId: p.id, sessionId: p.sessionId, key: `room:${room.id}:${id}`, state: 'queued', automated: true, depth: 1, createdAt: at, updatedAt: at });
      run!.turns++; run!.idleWakes = 0;
      this.activity(team, 'delivery', `${this.handleOf(team, pid)} (Orchestrator) → @${p.handle}: ${clip(text.replace(/\s+/g, ' '), 140)}`, pid, { roomId: room.id, seq: message.seq });
    });
    this.core.kick();
    return `Sent to @${p.handle}. You are woken with its reply.`;
  }
  /** Within the envelope: applied (the user's delegation is its confirmation); beyond it: a request to the user. */
  orchConfigure(teamId: string, pid: string, a: { agent: string; model?: string; effort?: string; role?: 'review' | 'edit' | 'test'; access?: AccessMode; network?: NetworkMode }, callId: string): string {
    const { team, o } = this.orchAuth(teamId, pid);
    const p = this.sub(team, a.agent), s = this.core.managed.get(p.sessionId);
    const why = this.core.managed.unsettledReason(s.id); if (why) throw coded(`@${p.handle}'s conversation ${why}; change it between turns.`, 'CONFLICT');
    const role = a.role ?? (s.config.role === 'coordinate' ? 'review' : s.config.role), policy = role ? ROLE_POLICY[role] : s.config.policy;
    // a mode that cannot hold Trusted narrows it (review of 2026-11-10), said in the activity line below
    const fitted = fitApprovals(s.provider, { ...s.config, ...(a.model ? { model: a.model } : {}), ...(a.effort ? { effort: a.effort } : {}), ...(role ? { role } : {}), policy, ...(a.access ? { access: a.access } : {}), ...(a.network ? { network: a.network } : {}), trustRuntime: true } as ManagedConfig);
    const next: ManagedConfig = fitted.config;
    const beyond = this.beyondEnvelope(o.scope, s.provider, next, s.config);
    // its spending cap (2026-11-13, spend-cap.ts): a model or effort beyond what it may give is the owner's to approve too,
    // and approving applies it with the rest of what was asked
    const spend = spendBeyond(this.spendCap(team, o, s.provider, next.model), s.provider, { model: a.model, effort: a.effort }, s.config);
    if (beyond.length || spend.length) return this.orchRequest(teamId, pid, { kind: 'permission', title: `Change @${p.handle}: ${[...beyond, ...spend.map(w => w.split(' (')[0])].join(', ')}`, detail: `The Orchestrator asked for this; ${[beyond.length ? `its envelope allows at most ${o.scope.envelope.policy === 'workspace' ? 'edits' : 'review only'}, ${ACCESS_LABEL[o.scope.envelope.access]} and network ${NETWORK_LABEL[o.scope.envelope.network].toLowerCase()}.` : '', spend.length ? `${SPEND_RULE} It asked for ${spend.join('; ')}.` : ''].filter(Boolean).join(' ')}${trustedWords(s.provider, s.config, p.handle)}`, agent: p.handle, policy, ...(a.access ? { access: a.access } : {}), ...(a.network ? { network: a.network } : {}), ...(a.model ? { model: a.model } : {}), ...(a.effort ? { effort: a.effort } : {}) }, `${callId}:request`);
    this.configureOwn(s.id, s.configVersion, next);
    this.core.commit(() => { this.touch(team); this.activity(team, 'participant', `${this.handleOf(team, pid)} (Orchestrator) reconfigured @${p.handle} within its envelope: ${[a.model && `model ${a.model}`, a.effort && `${a.effort} reasoning`, role && `role ${role}`, a.access && ACCESS_LABEL[a.access], a.network && `network ${a.network}`].filter(Boolean).join(', ')}.${fitted.dropped ? ` ${fitted.dropped}` : trustedWords(s.provider, next, p.handle)}`, pid); });
    return `Reconfigured @${p.handle}; it applies from its next turn.`;
  }
  /** What a configuration would give beyond the Orchestrator's envelope (empty: inside it). Only what it would widen
   * counts: what the user already gave the agent (current) stays the user's, so an unrelated change (its model, say) is
   * not bounced, and a request names only the widening (2026-10-11). */
  private beyondEnvelope(scope: DelegationScope, provider: Backend, c: ManagedConfig, current?: ManagedConfig): string[] {
    const out: string[] = [], env = scope.envelope, rank = { off: 0, ask: 1, on: 2 } as const;
    const same = (a?: unknown[], b?: unknown[]) => JSON.stringify(a ?? []) === JSON.stringify(b ?? []);
    if (c.policy === 'workspace' && env.policy === 'review' && current?.policy !== 'workspace') out.push('edits (envelope: review only)');
    if (effectiveAccess(provider, c) === 'standard' && env.access === 'restricted' && !(current && effectiveAccess(provider, current) === 'standard')) out.push('Standard Local (envelope: Project Restricted)');
    const net = honestNetwork(provider, c), was = current ? honestNetwork(provider, current) : 'off';
    if (rank[net] > Math.max(rank[env.network], rank[was])) out.push(`network ${net}${net !== (c.network ?? 'off') ? ' (not confined for this runtime)' : ''} (envelope: ${env.network})`);
    if (!same(c.locations, current?.locations) || !same(c.domains, current?.domains) || c.approvals === 'trusted' && current?.approvals !== 'trusted') out.push('locations, destinations or trusted approvals (only the user sets these)');
    // review of 2026-11-10: an agent that runs Trusted acts as the user, unasked, so an Orchestrator never widens what it may do
    // (widens; since 2026-11-12 a role that writes widens nothing for an agent Trusted in Standard Local, which has every tool
    // in any role); each such change is a request to the user, which says it runs Trusted
    if (current && effectiveApprovals(provider, current) === 'trusted' && effectiveApprovals(provider, c) === 'trusted') { const w = widens(provider, current, c); if (w.length) out.push(`for an agent that runs Trusted: ${w.join(', ')} (only the user decides that)`); }
    // MCP servers from the user's configuration (2026-10-13) are named by the user alone; its tools cannot set them, at
    // either level (upgrade plan 4b.5: read and act, or reading only)
    if (!same(c.mcp, current?.mcp) || !same(c.mcpRead, current?.mcpRead)) out.push('MCP servers (only the user names these)');
    // Tool grants (2026-10-30) are switched on by the user alone, like MCP servers.
    if (!same(c.grants, current?.grants)) out.push('extra tools (only the user switches these on)');
    return out;
  }
  /** What the Orchestrator may spend on a teammate on this runtime and model (2026-11-13, spend-cap.ts): its own model, its
   * team's members' and the owner's default for that runtime; an effort no higher than its own (its choice, else what its
   * runtime runs at by default) or the owner's default for that model. An external Orchestrator has no model or effort here. */
  private spendCap(team: StoredTeam, o: NonNullable<StoredTeam['orchestrator']>, provider: Backend, model: string): SpendCap {
    const managed = this.core.managed, session = (id: string) => { try { return managed.get(id); } catch { return undefined; } };
    const me = o.external ? undefined : team.participants.find(p => p.id === o.participantId && !p.removedAt), mine = me ? session(me.sessionId) : undefined;
    const models: SpendCap['models'] = [];
    for (const p of team.participants) { if (p.removedAt) continue; const s = session(p.sessionId); if (s) models.push({ provider: s.provider, model: s.config.model }); }
    for (const name of managed.ownerModelNames(provider)) models.push({ provider, model: name });
    const ownEffort = mine ? mine.config.effort ?? managed.defaultEffortOf(mine.provider, mine.config.model) : undefined, defaultEffort = managed.defaultEffortOf(provider, model);
    return { models, ...(ownEffort ? { ownEffort } : {}), ...(defaultEffort ? { defaultEffort } : {}) };
  }
  async orchCreateAgent(teamId: string, pid: string, a: { provider: Backend; model?: string; effort?: string; handle: string; title: string; role: 'review' | 'edit' | 'test'; access?: AccessMode; network?: NetworkMode }, callId: string): Promise<string> {
    const { team, o, run } = this.orchAuth(teamId, pid, { starts: true, need: x => [x.scope.agents.max > 0, 'creating agents'] });
    const used = run && o.used.runId === run.id ? o.used.agents : 0;
    if (o.scope.agents.max <= used) throw coded(o.scope.agents.max ? `You may create ${o.scope.agents.max} agent${o.scope.agents.max === 1 ? '' : 's'} per run; ask the user for more.` : 'Your delegation scope does not include creating agents.', 'FORBIDDEN');
    if (!o.scope.agents.providers.includes(a.provider)) throw coded(`Your scope allows new agents on ${o.scope.agents.providers.join(' and ')} only.`, 'FORBIDDEN');
    if (team.participants.filter(p => !p.removedAt).length >= TEAM_LIMITS.participants) throw coded(`A team has at most ${TEAM_LIMITS.participants} participants.`, 'TOO_LARGE');
    // Each runtime's own fixed settings (2026-11-06): Local's sub-runtime follows the model (Hermes: Standard Local and
    // network on), and a crew runtime's network is the one it can honour, so the envelope check sees what it really gets.
    // no model named (2026-11-13): the owner's own default for that runtime, which it may always give
    const model = a.model ?? this.core.managed.ownerModelNames(a.provider)[0];
    if (!model) throw coded(`Name a model: the owner's own ${PROVIDER[a.provider]} default is not known here.`, 'BAD_REQUEST');
    const hermes = a.provider === 'local' && localRuntimeOfModel(model) === 'hermes';
    const network = a.network ?? (a.provider === 'opencode' || hermes ? 'on' : isCrewRuntime(a.provider) ? crewDefaultNetwork(a.provider) : undefined);
    const config: ManagedConfig = { model, ...(a.effort ? { effort: a.effort } : {}), policy: ROLE_POLICY[a.role], role: a.role, ...(a.access ? { access: a.access } : {}), ...(network && network !== 'off' ? { network } : {}), ...(hermes ? { localRuntime: 'hermes' as const } : {}), trustRuntime: true };
    const beyond = this.beyondEnvelope(o.scope, a.provider, config);
    if (beyond.length) throw coded(`That configuration is beyond your envelope (${beyond.join(', ')}). Create it within the envelope, or ask the user (request_permission).`, 'FORBIDDEN');
    // its spending cap (2026-11-13, spend-cap.ts), refused before anything is made, as the envelope is
    const spend = spendBeyond(this.spendCap(team, o, a.provider, model), a.provider, { model, effort: a.effort });
    if (spend.length) throw coded(`That would spend beyond what you may give: ${spend.join('; ')}. Create it within that (leave model and effort out for the owner's own defaults), then configure_agent to what you want, which becomes a request to the user.`, 'FORBIDDEN');
    this.checkHandle(team, a.handle);
    // The cap, the handle and the team's size are checked against the creations still in flight too, and again after the
    // worktree's seconds-long wait (2026-11-20): two create_agent calls at once with room for one used to both pass and
    // leave `used` one short. A worktree this call made for an agent that is then refused or not created is taken back.
    const creating = this.orchCreating.get(teamId) ?? new Set<string>();
    if (o.scope.agents.max <= used + creating.size) throw coded(`You may create ${o.scope.agents.max} agent${o.scope.agents.max === 1 ? '' : 's'} per run, and ${creating.size} ${creating.size === 1 ? 'is' : 'are'} being created now; ask the user for more.`, 'FORBIDDEN');
    if (creating.has(a.handle)) throw coded(`@${a.handle} is being created now; choose another handle.`, 'CONFLICT');
    if (team.participants.filter(p => !p.removedAt).length + creating.size >= TEAM_LIMITS.participants) throw coded(`A team has at most ${TEAM_LIMITS.participants} participants.`, 'TOO_LARGE');
    creating.add(a.handle); this.orchCreating.set(teamId, creating);
    let made: { path: string; branch: string } | undefined;
    try {
      let workRoot: string | undefined;
      if (config.policy === 'workspace' && team.projectId && team.isolation !== 'shared' && this.core.worktrees) {
        const project = this.core.projects().find(p => p.id === team.projectId);
        if (project?.rootPath) {
          const where = await this.core.worktrees.locate({ projectRoot: project.rootPath, teamKey: team.key, handle: a.handle }), existed = !!where && fs.existsSync(path.join(where.path, '.git'));
          const wt = await this.core.worktrees.ensure({ projectRoot: project.rootPath, teamKey: team.key, handle: a.handle });
          workRoot = wt.cwd; if (!existed) made = { path: wt.path, branch: wt.branch };
        }
      }
      // the same checks against the team as it is now, then the creation and its commit with no wait between them
      const { team: now2, o: o2, run: run2 } = this.orchAuth(teamId, pid, { need: x => [x.scope.agents.max > 0, 'creating agents'] });
      const usedNow = run2 && o2.used.runId === run2.id ? o2.used.agents : 0, others = creating.size - 1;
      if (o2.scope.agents.max <= usedNow + others) throw coded(`You may create ${o2.scope.agents.max} agent${o2.scope.agents.max === 1 ? '' : 's'} per run; ask the user for more.`, 'FORBIDDEN');
      this.checkHandle(now2, a.handle);
      if (now2.participants.filter(p => !p.removedAt).length + others >= TEAM_LIMITS.participants) throw coded(`A team has at most ${TEAM_LIMITS.participants} participants.`, 'TOO_LARGE');
      const s = this.core.managed.create({ idempotencyKey: `orch-agent:${teamId}:${callId}`, provider: a.provider, title: `${team.name} · ${a.title}`, ...(team.projectId ? { projectId: team.projectId } : {}), ...(workRoot ? { workRoot } : {}), config });
      made = undefined;
      this.commitCreatedAgent(teamId, pid, a, s, model, network);
    } catch (error) {
      if (made && this.core.worktrees) await this.core.worktrees.discard(made).catch(() => undefined);
      throw error;
    } finally {
      creating.delete(a.handle); if (!creating.size && this.orchCreating.get(teamId) === creating) this.orchCreating.delete(teamId);
    }
    return `Created @${a.handle} (${PROVIDER[a.provider]} ${model}${a.effort ? ` at ${a.effort} reasoning` : ''}, ${a.role}). Assign it tasks and start them.`;
  }
  /** create_agent calls still waiting on their worktree, by team: the handles they hold (memory only, 2026-11-20). */
  private readonly orchCreating = new Map<string, Set<string>>();
  private commitCreatedAgent(teamId: string, pid: string, a: { provider: Backend; effort?: string; handle: string; title: string; role: 'review' | 'edit' | 'test'; access?: AccessMode }, s: ReturnType<ManagedSessions['create']>, model: string, network: NetworkMode | undefined) {
    this.core.commit(() => {
      const t = this.team(teamId), at = now();
      if (t.participants.some(p => p.sessionId === s.id && !p.removedAt)) return;
      const p: TeamParticipant = { id: `p${hex(4)}`, handle: a.handle, role: a.title, sessionId: s.id, provider: s.provider, joinedAt: at, color: nextIdentity(t.participants), createdBy: pid, ...this.workRootOf(s) };
      t.participants.push(p);
      for (const room of this.rooms(t)) { room.participants.push({ id: p.id, handle: p.handle, provider: s.provider, sessionId: s.id, cursor: 0 }); room.revision++; }
      // counted from the record as it is now, not from a reading taken before the worktree's wait
      const o2 = t.orchestrator!, run = t.run?.mode === 'orchestrated' && ['running', 'paused', 'limit'].includes(t.run.state) ? t.run : undefined, used = run && o2.used.runId === run.id ? o2.used.agents : 0;
      o2.used = { ...o2.used, ...(run ? { runId: run.id } : {}), agents: used + 1, tasks: run && o2.used.runId === run.id ? o2.used.tasks : 0 };
      if (o2.scope.subordinates !== 'all') o2.scope.subordinates = [...o2.scope.subordinates, p.id];
      this.touch(t);
      this.activity(t, 'participant', `${this.handleOf(t, pid)} (Orchestrator) created @${a.handle} (${a.title}, ${PROVIDER[a.provider]} · ${model}${a.effort ? ` at ${a.effort}` : ''}, ${a.role}${a.access ? `, ${ACCESS_LABEL[a.access]}` : ''}${network ? `, network ${network}` : ''}) within its envelope.`, pid);
    });
  }
  orchIntegrate(teamId: string, pid: string, ref: string): string {
    const { team, o } = this.orchAuth(teamId, pid);
    this.can(o, o.scope.integrate, 'integrating changes');
    const task = this.task(team, ref), ig = task.integration;
    if (!ig) throw coded(`${T(task)} has no worktree changes to integrate.`, 'CONFLICT');
    if (ig.state === 'integrated') return `${T(task)}'s changes are already integrated.`;
    if (ig.state === 'running' || ig.state === 'pending') return `${T(task)}'s integration is ${ig.state === 'running' ? 'running' : 'already queued'}.`;
    if (ig.state === 'conflict' || ig.state === 'failed') throw coded(`${T(task)}'s integration ${ig.state === 'conflict' ? 'conflicts with the project' : 'failed'}: that waits for the user.`, 'CONFLICT');
    if (!ig.manifest) throw coded(`${T(task)}'s changes have not been scanned yet; try again after its next update.`, 'CONFLICT');
    const chosen = ig.manifest.entries.filter(e => e.decision === 'include' && !e.unsafe);
    if (!chosen.length) throw coded(`Nothing in ${T(task)}'s manifest is approved to integrate; unexpected changes wait for the user.`, 'CONFLICT');
    const left = ig.manifest.entries.length - chosen.length;
    this.core.commit(() => {
      task.integration = { ...ig, state: 'pending', at: now(), by: 'team-run', selection: chosen.map(e => ({ path: e.path, after: e.after, ...(e.hunks ? { hunks: e.hunks } : {}) })) }; delete task.integration.decisions;
      task.updatedAt = now(); this.touch(team);
      this.activity(team, 'task', `${this.handleOf(team, pid)} (Orchestrator) integrated ${chosen.length} change${chosen.length === 1 ? '' : 's'} of ${T(task)}${left ? `; ${left} wait${left === 1 ? 's' : ''} for you` : ''}.`, pid, { taskId: task.id });
    });
    this.core.kick();
    return `Integrating ${chosen.length} change${chosen.length === 1 ? '' : 's'} of ${T(task)}${left ? `; ${left} other change${left === 1 ? '' : 's'} wait for the user` : ''}. Conflicts would wait for the user.${this.core.paused?.() ? ' Lattice Aspect is paused now: the integration is kept and runs when the owner releases the pause.' : ''}`;
  }
  orchRequest(teamId: string, pid: string, a: { kind: 'permission' | 'resources' | 'decision'; title: string; detail: string; agent?: string; policy?: 'review' | 'workspace'; access?: AccessMode; network?: NetworkMode; model?: string; effort?: string; options?: string[] }, _callId?: string): string {
    const { team } = this.orchAuth(teamId, pid);
    const target = a.agent ? this.sub(team, a.agent) : undefined;
    if (a.kind === 'permission' && !target) throw coded('A permission request names the subordinate it is for (agent).', 'BAD_REQUEST');
    // a permission request about an agent that runs Trusted says so, whatever the Orchestrator wrote (review of 2026-11-10)
    if (a.kind === 'permission' && target) { const ts = this.core.managed.get(target.sessionId), words = trustedWords(ts.provider, ts.config, target.handle); if (words && !a.detail.includes(words.trim())) a = { ...a, detail: `${a.detail}${words}` }; }
    const pending = (this.s.orchestratorRequests ?? []).filter(r => r.teamId === teamId && r.state === 'pending');
    if (pending.length >= 12) throw coded('Twelve requests already wait for the user; wait for answers.', 'CONFLICT');
    const same = pending.find(r => r.title === a.title);
    if (same) return `${REQUESTED}Already asked the user ("${same.title}"); you are told when they answer.`;
    this.core.commit(() => {
      const at = now();
      (this.s.orchestratorRequests ??= []).push({ id: `or${hex(4)}`, teamId, by: pid, kind: a.kind, title: clip(a.title, 200), detail: clip(a.detail, 2000), ...(a.options?.length ? { options: a.options.slice(0, 6) } : {}), ...(target ? { target: { participantId: target.id, ...(a.policy || a.access || a.network || a.model || a.effort ? { config: { ...(a.policy ? { policy: a.policy } : {}), ...(a.access ? { access: a.access } : {}), ...(a.network ? { network: a.network } : {}), ...(a.model ? { model: a.model } : {}), ...(a.effort ? { effort: a.effort } : {}) } } : {}) } } : {}), state: 'pending', createdAt: at });
      const all = this.s.orchestratorRequests!; if (all.length > 300) all.splice(0, all.length - 300);
      this.activity(team, 'team', `${this.handleOf(team, pid)} (Orchestrator) asks you: ${clip(a.title, 200)}`, pid);
    });
    return `${REQUESTED}Asked the user: "${clip(a.title, 200)}". It waits in their Needs-you list; you are told when they answer. Keep other work moving.`;
  }
  orchReport(teamId: string, pid: string, summary: string): string {
    const { team, o } = this.orchAuth(teamId, pid);
    this.core.commit(() => { o.report = { at: now(), text: clip(summary, 3000) }; o.updatedAt = now(); team.updatedAt = now(); });
    return 'Recorded. The user sees it at the top of the team.';
  }

  // ------------------------------------------------------------ views

  private view(team: StoredTeam, p: TeamParticipant): TeamParticipantView {
    const open = this.open(team).filter(d => d.participantId === p.id);
    const mine = this.tasksOf(team.id).filter(t => t.ownerId === p.id);
    const current = mine.find(t => t.status === 'in-progress') ?? (open[0]?.taskId ? this.s.tasks.find(t => t.id === open[0]!.taskId) : undefined);
    const lead = team.orchestrator?.participantId, directed = lead && lead !== p.id && this.subordinates(team).some(x => x.id === p.id);
    const base = { ...p, color: p.color ?? Math.max(0, team.participants.indexOf(p)), ...(current ? { currentTask: T(current) } : {}), ...(lead === p.id ? { orchestrator: true } : {}), ...(directed ? { reportsTo: lead } : {}), ...(team.watcher?.participantId === p.id ? { watcher: true } : {}) };
    let s: ManagedSession;
    try { s = this.core.managed.get(p.sessionId); } catch { return { ...base, title: 'Unavailable conversation', model: '', execution: 'unknown', state: p.removedAt ? 'removed' : 'blocked', detail: 'Its managed conversation is missing.', pendingRequests: 0, available: false, cwd: p.workRoot?.cwd ?? team.cwd, access: 'read', reads: readScope(p.provider, {}) }; }
    const live = this.core.managed.liveView(p.sessionId), blocked = this.core.managed.activation(s.provider, 'view');
    const where = this.core.projects().find(x => x.id === s.projectId), verified = scopeVerified(s), limit = teamRuntimeLimit(s.provider, s.config);
    const info = { ...(limit ? { limit } : {}), title: s.title, model: s.config.model, ...(s.config.effort ? { effort: s.config.effort } : {}), policy: s.config.policy, configVersion: s.configVersion, ...(s.binding.nativeId ? { nativeId: s.binding.nativeId } : {}), execution: s.execution, pendingRequests: live.pending, available: !s.archivedAt && !blocked,
      cwd: s.cwd, ...(s.projectId ? { projectId: s.projectId } : {}), ...(where ? { projectName: where.name } : {}), access: s.config.policy === 'workspace' ? 'write' as const : 'read' as const, reads: readScope(s.provider, s.config), accessSummary: describeAccess({ provider: s.provider, config: s.config, cwd: s.cwd, ...(where?.rootPath ? { projectRoot: where.rootPath } : {}), ...(s.attachmentRoots?.length ? { attachmentRoots: s.attachmentRoots } : {}),...(Array.isArray(s.effective?.runtime?.readOnlyLocations) && typeof (s.effective!.runtime!.readOnlyLocations as unknown[])[0] === 'string' ? { toolchain: (s.effective!.runtime!.readOnlyLocations as string[])[0] } : {}) }), ...(verified ? { verified } : {}) };
    const on = current ? ` on ${T(current)}` : '';
    const state = (st: ParticipantState, detail: string): TeamParticipantView => ({ ...base, ...info, state: st, detail });
    if (p.removedAt) return state('removed', 'Left the team; its conversation was kept.');
    if (s.archivedAt) return state('blocked', 'Its managed conversation is archived.');
    if (blocked) return state('blocked', blocked);
    if (s.execution === 'unknown') return state('blocked', 'Its last turn has an unknown outcome. Resolve it in its conversation.');
    if (live.pending || ['awaiting-approval', 'awaiting-input'].includes(s.execution)) return state('waiting-approval', `${live.pending || 1} request${live.pending > 1 ? 's' : ''} wait for you in Agent requests${on}.`);
    if (s.execution === 'starting') return state('preparing', `Starting its turn${on}.`);
    if (s.execution === 'running' || s.execution === 'interrupt-requested') return state(live.tools ? 'running-tools' : 'working', `${live.tools ? 'Running a tool' : 'Writing'}${on}.`);
    if (p.paused) return state('paused', open.length ? 'Paused: its queued turn waits.' : 'Paused: no new turns reach it.');
    if (open.some(d => d.state === 'sending')) return state('preparing', `Its turn is being admitted${on}.`);
    // A runtime that has not exited after its turn holds this teammate's next turn (never forced); the others continue.
    // Agentic OS ends only that runtime's abandoned Codex file helpers by itself (its own Windows job, runtime-job.ts);
    // anything else it found is named here with a scoped "end this process" action on the card.
    if (live.cleanupPending) {
      const record = this.core.managed.custodyFor(p.sessionId).record, blockers = record?.tree?.blockers ?? [];
      const cleanup = record ? { actionId: record.actionId, revision: record.revision, job: record.tree?.job ?? 'unknown' as const, blockers } : undefined;
      const first = blockers[0], name = first?.executable ? first.executable.split(/[\\/]/).pop() : 'a process';
      const detail = first ? `${first.role === 'fs-helper' ? 'A Codex file helper' : `${name}`} (PID ${first.pid}) from its last turn still holds its runtime open: ${first.reason ?? 'not confirmed'}.${blockers.length > 1 ? ` ${blockers.length - 1} more.` : ''} Its next turn waits; your other teammates continue. End it from this card if it should not keep running.`
        : record?.tree?.job === 'attached' ? 'Its AI tool hasn’t closed after the reply, and no leftover program of its own was found. Its next reply waits, and your other teammates go on. Lattice Aspect checks again shortly, or you can end it in Unfinished programs.'
        : null;
      if (detail) return { ...state('blocked', detail), ...(cleanup ? { cleanup } : {}) };
      return { ...state('blocked', 'Its AI tool hasn’t closed after the reply. Its next reply waits until you sort it out in Agent context & config → Unfinished programs. Your other teammates go on.'), ...(cleanup ? { cleanup } : {}) };
    }
    if (live.custodyHeld) return state('preparing', 'Releasing the folder after its turn.');
    const queued = open.find(d => d.state === 'queued');
    if (queued) return state(queued.waitKind === 'capacity' ? 'queued' : queued.waitKind === 'conflict' ? 'conflict' : 'preparing', queued.waiting ?? `Queued${on}.`);
    const stuck = mine.find(t => t.status === 'blocked');
    if (stuck) return state('blocked', `${T(stuck)}: ${clip(stuck.reason ?? 'blocked', 160)}`);
    const worked = this.s.deliveries.some(d => d.participantId === p.id && SETTLED.has(d.state) && this.rooms(team).some(r => r.id === d.roomId));
    const openTasks = mine.filter(t => ['todo', 'in-progress', 'review', 'paused'].includes(t.status));
    if (worked && !openTasks.length) return state('finished', mine.length ? `Finished its tasks (${mine.filter(t => t.status === 'done').map(T).join(', ') || 'none open'}).` : 'Finished its last turn.');
    return state('available', openTasks.length ? `Ready · ${openTasks.map(t => `${T(t)} ${TASK_STATUS_LABEL[t.status].toLowerCase()}`).join(', ')}` : 'Ready for work.');
  }

  /** What the team does next, or why it waits, in one sentence. */
  private explain(team: StoredTeam): string {
    const open = this.open(team), sending = open.filter(d => d.state === 'sending'), queued = open.filter(d => d.state === 'queued');
    const who = (d: RoomDelivery) => this.handleOf(team, d.participantId), taskOf = (d: RoomDelivery) => { const t = d.taskId ? this.s.tasks.find(x => x.id === d.taskId) : undefined; return t ? ` on ${T(t)}` : ''; };
    const run = team.run, tasks = this.tasksOf(team.id), proposals = tasks.filter(t => t.status === 'proposed').length + this.s.actions.filter(a => a.teamId === team.id && a.fate === 'proposed').length;
    const asks = proposals ? ` ${proposals} proposal${proposals === 1 ? '' : 's'} wait for your decision.` : '';
    const integrating = tasks.filter(t => t.integration && ['pending', 'running', 'conflict', 'failed', 'review', 'partial'].includes(t.integration.state));
    const parts: string[] = [];
    if (sending.length) parts.push(`${sending.length === 1 ? 'In a turn' : `${sending.length} in a turn at once`}: ${sending.map(d => `${who(d)}${taskOf(d)}`).join(', ')}.`);
    if (queued.length) parts.push(`Waiting: ${queued.slice(0, 4).map(d => `${who(d)}${taskOf(d)} (${d.waitKind ? DELIVERY_WAIT_LABEL[d.waitKind] : 'starting'})`).join(', ')}${queued.length > 4 ? ` and ${queued.length - 4} more` : ''}.`);
    if (integrating.length) parts.push(`Integration: ${integrating.map(t => `${T(t)} ${({ conflict: 'conflicts', review: 'waits for your review', partial: 'has changes waiting for your decision' } as Record<string, string>)[t.integration!.state] ?? t.integration!.state}`).join(', ')}.`);
    if (parts.length) return parts.join(' ') + asks;
    if (!run || ['finished', 'stopped'].includes(run.state)) return `${run?.state === 'finished' ? `The last ${run.mode === 'orchestrated' ? 'orchestration' : 'Team Run'} finished. ` : ''}Nothing runs automatically now: start tasks yourself, message the team, or start a ${team.orchestrator ? 'run or the orchestration' : 'Team Run'}.${asks}`;
    if (run.state !== 'running') return `Team Run ${run.state === 'limit' ? 'paused at a limit' : 'paused'}: ${run.reason ?? ''} Manual work continues.${asks}`;
    if (this.core.paused?.()) return `Lattice Aspect is paused: this ${run.mode === 'orchestrated' ? 'orchestration' : 'Team Run'} hands out nothing until the pause is released.${asks}`;
    const ready = this.ready(team, 'view');
    if (ready.length) return `Next: ${T(ready[0]!)} for ${this.handleOf(team, ready[0]!.ownerId)}.`;
    const waits = this.waits(team);
    const waiting = tasks.filter(t => ['todo', 'blocked', 'paused', 'review'].includes(t.status)).slice(0, 3).map(t => `${T(t)}: ${t.status === 'todo' && waits[t.id] ? waits[t.id]!.text.replace(/\.$/, '') : TASK_STATUS_LABEL[t.status].toLowerCase()}`);
    return `Team Run running, nothing ready${waiting.length ? `: ${waiting.join('; ')}` : ''}.${asks}`;
  }

  snapshot(teamId: string): TeamSnapshot {
    const team = this.team(teamId), { key: _key, ...shown } = team;
    const project = this.core.projects().find(p => p.id === team.projectId);
    const conversations = team.conversations.map(id => this.s.rooms.find(r => r.id === id)).filter((r): r is StoredRoom => !!r && !r.archivedAt)
      .map(r => ({ id: r.id, title: r.title, busy: this.s.deliveries.some(d => d.roomId === r.id && !SETTLED.has(d.state)), updatedAt: r.updatedAt }));
    return {
      team: shown as Team, ...(project ? { project: { id: project.id, name: project.name, ...(project.rootPath ? { rootPath: project.rootPath } : {}) } } : {}),
      participants: team.participants.map(p => this.view(team, p)),
      tasks: this.tasksOf(team.id).map(({ key: _k, ...t }) => t as TeamTask).sort((a, b) => a.priority - b.priority || a.number - b.number),
      actions: this.s.actions.filter(a => a.teamId === team.id).slice(-150),
      activity: this.s.activity.filter(a => a.teamId === team.id).slice(-200),
      artifacts: this.s.artifacts.filter(a => a.teamId === team.id).slice(-200).map(({ teamId: _t, ...a }) => a),
      conversations, next: this.explain(team), busy: this.open(team).length > 0,
      schedule: { parallel: team.parallel ?? TEAM_PARALLEL.default, working: this.open(team).filter(d => d.state === 'sending' && d.participantId !== team.orchestrator?.participantId).length, queued: this.open(team).filter(d => d.state === 'queued').length, isolation: team.isolation ?? (team.participants.some(p => p.workRoot) ? 'worktree' : 'shared'), ...(this.core.managed.slotSnapshot ? { slots: this.core.managed.slotSnapshot() } : {}) },
      waits: this.waits(team),
      ...(team.orchestrator ? { orchestration: {
        log: (this.s.orchestratorLog ?? []).filter(a => a.teamId === team.id).slice(-120),
        requests: (this.s.orchestratorRequests ?? []).filter(r => r.teamId === team.id).slice(-40),
        attached: team.orchestrator.scope.attached.map(id => { try { const m = this.core.managed.get(id); return { sessionId: id, title: m.title, provider: m.provider, execution: m.execution, archived: !!m.archivedAt }; } catch { return { sessionId: id, title: 'Unavailable conversation', provider: 'codex' as Backend, execution: 'unknown', archived: true }; } }),
      } } : {}),
    };
  }
}
