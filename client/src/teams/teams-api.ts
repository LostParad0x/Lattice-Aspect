import { useMemo } from 'react';
import { ApiError, approvalToken, request } from '../api';
import { sharedQuery, useShared, type SharedQuery } from '../queries/shared';
import { pushedInterval, pushedQuery, subscribeTeam } from '../queries/live';
import type { ChangeDecision, DelegationScope, DeletedTeam, IntegrationFileDiff, ManifestEntry, TaskKind, TeamContextRef, TeamDeletePlan, TeamProjectPlan, TeamRunScope, TeamSnapshot, TeamSummary, TeamTask } from '@shared/teams';
import type { OutsideWatchInput, WatcherInput, WatcherMcpChoice, WatcherStatus } from '@shared/watchers';
import type { RoomsStorageStatus } from '../rooms/rooms-api';
/** A delegation scope as edited: any part, merged over the current scope by the service. */
export type ScopeEdit = Partial<Omit<DelegationScope, 'tasks' | 'agents' | 'envelope' | 'limits'>> & { tasks?: Partial<DelegationScope['tasks']>; agents?: Partial<DelegationScope['agents']>; envelope?: Partial<DelegationScope['envelope']>; limits?: Partial<DelegationScope['limits']> };

/** Team Workspaces (docs/TEAM-WORKSPACE.md). Every change carries the per-boot approval token, like managed sends. */
let token: string | undefined;
async function change<T>(url: string, data: unknown = {}, method = 'POST'): Promise<T> {
  if (!token) token = await approvalToken();
  // A failed change is never replayed; a new token only applies to the next deliberate action.
  try { return await request<T>(method, url, data, { 'x-agentic-os-approval': token }); }
  catch (error) { token = undefined; throw error; }
}
const base = (id: string) => `/api/teams/${encodeURIComponent(id)}`;
type TaskResult = { task: TeamTask; team: TeamSnapshot };
export interface NewTask { key: string; title: string; detail?: string; acceptance?: string[]; kind?: TaskKind; owner?: string; dependsOn?: string[]; roomId?: string; paused?: boolean }
/** Selective integration (2026-10-10): decide per change (and per hunk), integrate exactly the reviewed manifest's
 * included changes (expect: its id), rescan, decide conflicts, leave everything in the worktree, or send back. */
export interface IntegrateInput { decision?: 'project' | 'agent'; files?: Record<string, 'project' | 'agent'>; skip?: true; sendBack?: true; decide?: Record<string, { decision: ChangeDecision; hunks?: string[] | null }>; integrate?: true; expect?: string; rescan?: true }
export type TaskPatch = { title?: string; detail?: string; acceptance?: string[]; kind?: TaskKind; owner?: string | null; dependsOn?: string[]; status?: 'todo' | 'paused' | 'done' | 'cancelled'; move?: 'up' | 'down' | 'top' | 'bottom' };

export const teamsApi = {
  list: (archived = false) => request<{ teams: TeamSummary[]; readOnly: string | null; storage?: RoomsStorageStatus }>('GET', `/api/teams${archived ? '?archived=1' : ''}`),
  /** projectId: the team's project, or null for a team without one (each teammate in its own app-owned folder). */
  create: (input: { idempotencyKey: string; name: string; objective: string; participants: Array<{ sessionId: string; handle?: string; role?: string }>; conversationTitle?: string; parallel?: number; isolation?: 'worktree' | 'shared'; projectId?: string | null }) => change<TeamSnapshot>('/api/teams', input),
  snapshot: (id: string) => request<TeamSnapshot>('GET', base(id)),
  /** The conversations that belong to a team, active or archived. */
  members: () => request<{ members: Array<{ sessionId: string; teamId: string; team: string; archived: boolean }> }>('GET', '/api/teams/members'),
  update: (id: string, patch: { name?: string; objective?: string; parallel?: number }) => change<TeamSnapshot>(base(id), patch, 'PATCH'),
  archive: (id: string) => change<{ teams: TeamSummary[] }>(`${base(id)}/archive`),
  /** Lifecycle (2026-10-11): restore an archived team; what a delete would remove and keep (a dry run); the delete itself
   * (the team's exact name and the plan's digest); cancel the team's queued, never-sent work. */
  restore: (id: string) => change<TeamSnapshot>(`${base(id)}/restore`),
  deletePlan: (id: string) => request<TeamDeletePlan>('GET', `${base(id)}/delete-plan`),
  remove: (id: string, input: { key: string; name: string; digest: string }) => change<{ deleted: DeletedTeam; teams: TeamSummary[] }>(`${base(id)}/delete`, input),
  cancelQueued: (id: string) => change<{ cancelled: number; team: TeamSnapshot }>(`${base(id)}/cancel-queued`),
  addParticipant: (id: string, input: { sessionId: string; handle?: string; role?: string }) => change<TeamSnapshot>(`${base(id)}/participants`, input),
  updateParticipant: (id: string, participant: string, patch: { handle?: string; role?: string; paused?: boolean }) => change<TeamSnapshot>(`${base(id)}/participants/${encodeURIComponent(participant)}`, patch, 'PATCH'),
  removeParticipant: (id: string, participant: string) => change<TeamSnapshot>(`${base(id)}/participants/${encodeURIComponent(participant)}/remove`),
  addConversation: (id: string, input: { key: string; title: string }) => change<TeamSnapshot>(`${base(id)}/conversations`, input),
  createTask: (id: string, input: NewTask) => change<TaskResult>(`${base(id)}/tasks`, input),
  updateTask: (id: string, task: string, patch: TaskPatch) => change<TaskResult>(`${base(id)}/tasks/${encodeURIComponent(task)}`, patch, 'PATCH'),
  startTask: (id: string, task: string, key: string) => change<TaskResult>(`${base(id)}/tasks/${encodeURIComponent(task)}/start`, { key }),
  /** Integrate a done task's worktree changes: now, with a decision for conflicting files, left in the worktree, or sent back. */
  integrate: (id: string, task: string, input: IntegrateInput = {}) => change<TeamSnapshot>(`${base(id)}/tasks/${encodeURIComponent(task)}/integrate`, input),
  /** One change of a task's manifest for review: its diff and hunks (read from the worktree; nothing changes). */
  integrationDiff: (id: string, task: string, path: string) => request<{ entry: ManifestEntry; diff: IntegrationFileDiff }>('GET', `${base(id)}/tasks/${encodeURIComponent(task)}/integration/diff?path=${encodeURIComponent(path)}`),
  applyAction: (id: string, action: string) => change<TeamSnapshot>(`${base(id)}/actions/${encodeURIComponent(action)}/apply`),
  dismissAction: (id: string, action: string) => change<TeamSnapshot>(`${base(id)}/actions/${encodeURIComponent(action)}/dismiss`),
  addDecision: (id: string, input: { key: string; text: string }) => change<TeamSnapshot>(`${base(id)}/decisions`, input),
  revokeDecision: (id: string, decision: string) => change<TeamSnapshot>(`${base(id)}/decisions/${encodeURIComponent(decision)}/revoke`),
  setContext: (id: string, refs: TeamContextRef[]) => change<TeamSnapshot>(`${base(id)}/context`, { refs }, 'PUT'),
  startRun: (id: string, input: { key: string; scope?: Partial<TeamRunScope>; mode?: 'team' | 'orchestrated' }) => change<TeamSnapshot>(`${base(id)}/run`, input),
  /** The Orchestrator (2026-10-11): make a Coordinate conversation the team's Orchestrator with a delegation scope, change
   * the scope, remove the role, and answer its requests. */
  setOrchestrator: (id: string, input: { key: string; sessionId: string; handle?: string; role?: string; scope?: ScopeEdit }) => change<TeamSnapshot>(`${base(id)}/orchestrator`, input),
  /** Aura or Nova leads the team from outside Agentic OS, through the MCP gateway (2026-10-25). */
  setExternalOrchestrator: (id: string, input: { key: string; agent: 'aura' | 'nova'; scope?: ScopeEdit }) => change<TeamSnapshot>(`${base(id)}/orchestrator/external`, input),
  updateDelegation: (id: string, scope: ScopeEdit) => change<TeamSnapshot>(`${base(id)}/orchestrator`, { scope }, 'PATCH'),
  removeOrchestrator: (id: string) => change<TeamSnapshot>(`${base(id)}/orchestrator/remove`),
  decideOrchestratorRequest: (id: string, requestId: string, input: { decision: 'approve' | 'decline' | 'answer'; answer?: string }) => change<TeamSnapshot>(`${base(id)}/orchestrator/requests/${encodeURIComponent(requestId)}`, input),
  pauseRun: (id: string) => change<TeamSnapshot>(`${base(id)}/run/pause`),
  resumeRun: (id: string, scope?: Partial<TeamRunScope>) => change<TeamSnapshot>(`${base(id)}/run/resume`, scope ? { scope } : {}),
  stopRun: (id: string) => change<TeamSnapshot>(`${base(id)}/run/stop`),
  /** The team's project binding (2026-10-10): a dry run, the move itself, and clearing a failed move's notice. */
  projectPlan: (id: string, projectId: string) => request<TeamProjectPlan>('GET', `${base(id)}/project-plan?projectId=${encodeURIComponent(projectId)}`),
  changeProject: (id: string, input: { key: string; projectId: string; trust: boolean; leaveUnintegrated?: boolean; archiveFormer?: boolean }) => change<TeamSnapshot>(`${base(id)}/project`, input),
  dismissMove: (id: string) => change<TeamSnapshot>(`${base(id)}/project/dismiss`),
  /** The Watcher (2026-11-23, shared/watchers.ts): its status, Add a watcher (one press) or give a teammate the role, its
   * settings, pause or resume, a test notice, and removing it. Each answers with the team and the Watcher's status. */
  watcher: (id: string) => request<WatcherStatus>('GET', base(id) + '/watcher'),
  watcherConnections: (id: string) => request<WatcherMcpChoice[]>('GET', base(id) + '/watcher/connections'),
  outsideWatcher: (id: string, input: OutsideWatchInput) => change<WatcherChange & { secret?: string }>(base(id) + '/watcher/outside', input),
  addWatcher: (id: string, input: { key: string; participantId?: string }) => change<WatcherChange>(`${base(id)}/watcher`, input),
  updateWatcher: (id: string, input: Omit<WatcherInput, 'participantId'>) => change<WatcherChange>(`${base(id)}/watcher`, input, 'PATCH'),
  pauseWatcher: (id: string, paused: boolean) => change<WatcherChange>(`${base(id)}/watcher/pause`, { paused }),
  testWatcher: (id: string) => change<WatcherChange & { sent: boolean; to: string[] }>(`${base(id)}/watcher/test`),
  removeWatcher: (id: string) => change<WatcherChange>(`${base(id)}/watcher/remove`),
};
export type WatcherChange = { team: TeamSnapshot; status: WatcherStatus };

const queries = new Map<string, SharedQuery<TeamSnapshot>>();
/** One poll per team however many panels show it: quick while a turn is queued or running, slower when idle. */
export function teamQuery(id: string) {
  let q = queries.get(id);
  // with the page's stream up (package A, 2026-11-12) it is read when the stream says the team changed; polled slowly besides
  if (!q) { q = pushedQuery(sharedQuery(() => teamsApi.snapshot(id), (last) => last?.busy || last?.team.run?.state === 'running' || last?.team.rebind?.state === 'preparing' ? pushedInterval(900, 5000) : pushedInterval(3000, 15_000), { gone: (e) => e instanceof ApiError && e.status === 404 }), (changed) => subscribeTeam(id, changed)); queries.set(id, q); }
  return q;
}
const idle = sharedQuery<TeamSnapshot>(() => new Promise<TeamSnapshot>(() => undefined), () => 3_600_000);
export function useTeam(id: string | undefined | null, visible = true) {
  const q = useMemo(() => id ? teamQuery(id) : idle, [id]);
  return useShared(q, visible && !!id);
}
export const teamsListQuery = sharedQuery(() => teamsApi.list(), () => 6000);
export function useTeams(visible = true) { return useShared(teamsListQuery, visible); }
export const archivedTeamsQuery = sharedQuery(() => teamsApi.list(true), () => 15000);
export function useArchivedTeams(visible = true) { return useShared(archivedTeamsQuery, visible); }
/** After a change: show its result at once in every panel reading this team. */
export function adopt(snapshot: TeamSnapshot) { teamQuery(snapshot.team.id).set(snapshot); }
