import { useMemo, useSyncExternalStore } from 'react';
import { approvalToken, request } from '../api';
import { sharedQuery, useQueryVisibility, type SharedQuery } from '../queries/shared';
import { liveBoot, liveConnected, liveResubscribe, onLiveConnected, subscribeSession, type SessionFeed } from '../queries/live';
import { mergeSnapshot, Provisional, withStreamEvents, type LiveSnapshot } from './session-cache';
import { LIVE_EXPIRE_MS } from '@shared/live';
export type { LiveSnapshot } from './session-cache';
import type { AccountRouteState, Backend, ContextRef, ExecutionState, ManagedAction, ManagedConfig, ManagedSession, ManagedSnapshot, RuntimeAnswer, RuntimeCatalog, RuntimeSetupStep, RepositoryEvidence, ContextManifest, CustodyRecord, PendingRequest, KeptProcess, KeptProcessesView } from '@shared/unified';
import type { AccessAvailability, McpServerInfo, PermissionOptions } from '@shared/access';
import type { ToolBackendStatus } from '@shared/tools';
import type { NetworkGrant, NetworkRequest, SessionNetwork } from '@shared/network';
import type { LocalServerState } from '@shared/local-runtimes';
import type { StrataMcpServerInfo } from '@shared/strata-mcp';
import type { AttachmentInfo } from '@shared/attachments';
import type { CarryOnOffer } from '@shared/limits';
import type { RuntimeKey } from '@shared/runtimes';
import type { DispatchView } from '@shared/orchestration';
import type { ComponentView, QuestionAnswer } from '@shared/components';
import type { StudioAction, StudioVariations } from '@shared/components-studio';
import type { PlanReview } from '@shared/components-plan';
import type { ModelChosen } from '@shared/components-model';
import type { StudioRunEvidence } from '@shared/local-media-studio';

/** A conversation's components, newest first, 50 a page; next: the id to pass as `before` for the page after (docs/COMPONENTS.md). */
export interface ComponentPage { components: ComponentView[]; total: number; next?: string }
/** The person's reply to a component: the revision it answers, the press it is (one id per press, kept across a retry of
 * that press), the reply's name and its value (a question's answer, variations, plan review, or model pick). */
export type ComponentReplyInput =
  | { rev: number; interactionId: string; reply: 'answer'; value: QuestionAnswer }
  | { rev: number; interactionId: string; reply: 'variations'; value: StudioVariations }
  | { rev: number; interactionId: string; reply: 'review'; value: PlanReview }
  | { rev: number; interactionId: string; reply: 'chosen'; value: ModelChosen };
export type ModelCardAction = 'download-1' | 'download-2' | 'download-3' | 'setup-1' | 'setup-2' | 'setup-3';
/** A press of a component's action (Phase 2): the revision it acts on, the press (one id per press), the action, and for
 * model setup the optional validated context window from the record. */
export interface ComponentActInput { rev: number; interactionId: string; action: StudioAction | ModelCardAction | 'approve' | 'decline'; option?: number }
/** One kept snapshot of a component (Phase 2): a Creative Studio result's or a model card's pinned evidence. */
export interface ComponentEvidenceRead<T = StudioRunEvidence> { id: string; kind: string; at: string; value: T }

interface Status { sessions: ManagedSession[]; availability: Record<Backend, string | null>; setup?: Partial<Record<Backend, RuntimeSetupStep>> }
/** Active non-archived session belonging to a persistent agent (R5(b)). */
export interface ActiveAgentSession {
  id: string;
  key: string;
  title: string;
  cwd: string;
  provider: Backend;
  execution: ExecutionState;
  createdAt: string;
  updatedAt: string;
  parentSessionId?: string;
}
export interface AgentSessionsResponse {
  agentId: string;
  sessions: ActiveAgentSession[];
  activeCount: number;
}
export interface SecondSessionInput {
  idempotencyKey: string;
  trustRuntime: true;
  title?: string;
  config?: Partial<ManagedConfig>;
}
export interface SecondSessionResult {
  session: ManagedSession;
  agentId: string;
  worktreePath: string;
  activeSessions: ActiveAgentSession[];
  activeCount: number;
}
export interface ManagedDraft { text: string; version: string; handoffDispatchId?: string; /** its unsent attachments (2026-11-07), read only */ attachments?: AttachmentInfo[] }
let token: string | undefined;
async function change<T>(url: string, data: unknown = {}, method = 'POST'): Promise<T> {
  if (!token) token = await approvalToken();
  // A failed mutation is never replayed. A new token only applies to the next deliberate action.
  try { return await request<T>(method, url, data, { 'x-agentic-os-approval': token }); }
  catch (error) { token = undefined; throw error; }
}
/** Fetches this start's approval token ahead of the first change (package A): a conversation that opens asks for it, so
 * its first Send does not wait for that round trip. A failed mutation still drops it, as change() does. */
export function warmApproval(): void { if (!token) void approvalToken().then((t) => { token ??= t; }).catch(() => undefined); }
const base = (id: string) => `/api/managed/sessions/${encodeURIComponent(id)}`;
/** Counts each change of the account a runtime runs on, so forms read that runtime's catalog and modes again. */
let routeEpoch = 0;
const routeListeners = new Set<() => void>();
export const currentRouteEpoch = () => routeEpoch;
export function accountRouteChanged(): void { routeEpoch++; for (const l of routeListeners) l(); }
export function useAccountRouteEpoch(): number { return useSyncExternalStore((cb) => { routeListeners.add(cb); return () => { routeListeners.delete(cb); }; }, currentRouteEpoch, currentRouteEpoch); }

export const managedApi = {
  accountRoutes: () => request<Record<AccountRouteState['provider'], AccountRouteState>>('GET', '/api/managed/account-routes'),
  chooseAccountRoute: (provider: AccountRouteState['provider'], choice: string | null) => change<Record<AccountRouteState['provider'], AccountRouteState>>(`/api/managed/account-routes/${provider}`, { choice }, 'PUT'),
  status: () => request<Status>('GET', '/api/managed/status'),
  catalog: (provider: Backend, refresh = false) => refresh ? change<RuntimeCatalog>(`/api/managed/catalog/${provider}/refresh`) : request<RuntimeCatalog>('GET', `/api/managed/catalog/${provider}`),
  /** Filesystem access modes this runtime can enforce here (check: rerun Codex's marker-file self-test). Starts nothing. */
  toolBackends: (provider: Backend) => request<{ backends: ToolBackendStatus[] }>('GET', `/api/managed/tool-backends/${provider}`),
  access: (provider: Backend, check = false) => request<{ modes: AccessAvailability[]; options: Record<'restricted' | 'standard', PermissionOptions> }>('GET', `/api/managed/access/${provider}${check ? '?check=1' : ''}`),
  /** MCP servers the user's own Claude or Codex configuration defines (2026-10-13): names and non-secret facts. Starts nothing. */
  mcp: (provider: Backend) => request<{ servers: McpServerInfo[] }>('GET', `/api/managed/mcp/${provider}`),
  /** Local · Strata's MCP servers (2026-11-11): those of the Claude, Codex and Gemini configurations, each name the first's. */
  strataMcp: () => request<{ servers: StrataMcpServerInfo[] }>('GET', '/api/managed/mcp/local?localRuntime=strata'),
  /** Nebula's deny rules in the user's agy settings (2026-10-25): their state, and adding them (only when the user asks). */
  nebulaRules: () => request<{ ok: boolean; missing: string[]; problems: string[] }>('GET', '/api/managed/antigravity/rules'),
  addNebulaRules: () => change<{ ok: boolean; missing: string[]; problems: string[] }>('/api/managed/antigravity/rules'),
  /** Network grants (2026-10-11): an agent's grants, requests and audit; a grant for a scope; revoke; decide a request. */
  network: (id: string) => request<SessionNetwork>('GET', `${base(id)}/network`),
  grantNetwork: (id: string, input: { scope: 'task' | 'run' | 'agent'; teamId?: string; taskId?: string; runId?: string; reason?: string }) => change<SessionNetwork>(`${base(id)}/network/grant`, input),
  revokeGrant: (grant: NetworkGrant['id']) => change<SessionNetwork>(`/api/managed/network/grants/${encodeURIComponent(grant)}/revoke`),
  networkRequests: () => request<{ requests: NetworkRequest[] }>('GET', '/api/managed/network/requests'),
  decideNetwork: (requestId: string, allow: boolean, scope?: 'action' | 'task' | 'run' | 'agent') => change<{ request: NetworkRequest; network: SessionNetwork }>(`/api/managed/network/requests/${encodeURIComponent(requestId)}`, { allow, ...(scope ? { scope } : {}) }),
  /** isolate: the conversation works in its own git worktree of the project (one per team key and handle). */
  create: (input: { idempotencyKey: string; provider: Backend; title?: string; projectId?: string; config: ManagedConfig; isolate?: { team: string; handle: string } }) => change<ManagedSession>('/api/managed/sessions', input),
  /** Active non-archived sessions sharing a persistent agent identity (R5(b)). */
  agentSessions: (agentId: string) => request<AgentSessionsResponse>('GET', `/api/managed/agents/${encodeURIComponent(agentId)}/sessions`),
  /** Starts an explicit independent second session for a persistent agent in its own isolated git worktree (R5(b)). */
  startSecondSession: (sessionId: string, input: SecondSessionInput) => change<SecondSessionResult>(`${base(sessionId)}/second-session`, input),
  /** Whether the project's folder can give editing teammates their own worktrees (a git repository). */
  workLocations: () => request<{ blocked: Record<string, string> }>('GET', '/api/managed/work-locations'),
  worktrees: (projectId: string) => request<{ ok: true; root: string } | { ok: false; reason: string }>('GET', `/api/managed/worktrees?projectId=${encodeURIComponent(projectId)}`),
  snapshot: (id: string, cursor = 0) => request<ManagedSnapshot>('GET', `${base(id)}?cursor=${cursor}`),
  /** Carry on (upgrade plan addition A): the offer for a conversation that stopped at a limit. Reads and starts nothing. */
  carryOnOffer: (id: string, runtime?: RuntimeKey) => request<CarryOnOffer>('GET', `${base(id)}/carry-on${runtime ? `?runtime=${encodeURIComponent(runtime)}` : ''}`),
  /** Creates the agent set up in the dialog and prepares the handoff in the outbox; nothing is sent until it is confirmed there. */
  carryOn: (id: string, input: { idempotencyKey: string; runtime: RuntimeKey; title?: string; config: ManagedConfig; text: string; objective?: string; tree?: string }) => change<{ session: ManagedSession; dispatch: DispatchView }>(`${base(id)}/carry-on`, input),
  draft: (id: string) => request<ManagedDraft>('GET', `${base(id)}/draft`),
  evidence: (id: string) => request<RepositoryEvidence>('GET', `${base(id)}/evidence`),
  requestHistory: (id: string, before?: number) => request<{ requests: PendingRequest[]; before: number; hasEarlier: boolean }>('GET', `${base(id)}/request-history${before === undefined ? '' : `?before=${before}`}`),
  turnContext: (actionId: string) => request<{ manifest: ContextManifest; submittedOnThisTurn: boolean }>('GET', `/api/managed/actions/${actionId}/context`),
  restoreText: (actionId: string) => request<{ text: string; handoffDispatchId?: string }>('GET', `/api/managed/actions/${encodeURIComponent(actionId)}/restore`),
  putDraft: (id: string, value: ManagedDraft & { newUserIntent?: true }) => change<ManagedDraft>(`${base(id)}/draft`, value, 'PUT'),
  /** attachments (2026-11-07): ids of this conversation's unsent attachments; images stays for compatibility, unused here. */
  send: (id: string, input: { idempotencyKey: string; text: string; draftVersion: string; images?: Array<{ root: string; path: string }>; attachments?: string[] }) => change<ManagedAction & { draft: ManagedDraft }>(`${base(id)}/send`, input),
  /** Start agents before you send (package C): while the owner types, its runtime is started ahead of the send; the
   * service decides (off, or a conversation it cannot start early, starts nothing). Sends nothing. */
  /** Interactive components (2026-11-25, docs/COMPONENTS.md): a conversation's (newest first, 50 a page), one of them, and
   * the person's reply, guarded as Send is; the reply goes to the agent as the person's own message. Reading starts nothing. */
  components: (id: string, before?: string) => request<ComponentPage>('GET', `${base(id)}/components${before ? `?before=${encodeURIComponent(before)}` : ''}`),
  component: (id: string, componentId: string) => request<ComponentView>('GET', `${base(id)}/components/${encodeURIComponent(componentId)}`),
  replyComponent: (id: string, componentId: string, input: ComponentReplyInput) => change<ComponentView>(`${base(id)}/components/${encodeURIComponent(componentId)}/reply`, input),
  approveWebhook: (id: string, componentId: string, input: ComponentActInput) =>
    change<{ view: ComponentView; webhookSecret?: string }>(`${base(id)}/components/${encodeURIComponent(componentId)}/act?webhookReceipt=once`, input),
  actComponent: (id: string, componentId: string, input: ComponentActInput) => change<ComponentView>(`${base(id)}/components/${encodeURIComponent(componentId)}/act`, input),
  componentEvidence: <T = StudioRunEvidence>(id: string, componentId: string, n: number) => request<ComponentEvidenceRead<T>>('GET', `${base(id)}/components/${encodeURIComponent(componentId)}/evidence/${n}`),
  warm: (id: string) => change<{ state: 'starting' | 'ready' | 'off' | 'cold'; reason?: string }>(`${base(id)}/warm`),
  /** The composer was emptied and left, or the conversation closed: its runtime started ahead of a send ends. */
  cool: (id: string) => change<{ state: 'off' | 'cold' }>(`${base(id)}/warm/release`),
  verdict: (id: string, actionId: string, verdict: 'delivered' | 'not-delivered', note: string) => change(`${base(id)}/verdict`, { actionId, verdict, note }),
  inspectCustody: (id: string, actionId: string, revision: number) => change<CustodyRecord>(`${base(id)}/custody/inspect`, { actionId, revision }),
  retryCustodyPersistence: () => change('/api/managed/custody/retry-persistence'),
  legacyCustody: () => request<{ records: CustodyRecord[]; activeIds: string[]; recoveryAvailable: boolean; unavailable?: string }>('GET', '/api/managed/custody/legacy'),
  inspectLegacy: (actionId: string, revision: number) => change('/api/managed/custody/legacy/inspect', { actionId, revision }),
  attestLegacy: (actionId: string, revision: number, note: string) => change('/api/managed/custody/legacy/attest', { actionId, revision, note, acceptUncertainty: true }),
  endCustody: (id: string, actionId: string, revision: number, idempotencyKey: string) => change<CustodyRecord>(`${base(id)}/custody/end`, { actionId, revision, idempotencyKey }),
  attestCustody: (id: string, actionId: string, revision: number, note: string) => change<CustodyRecord>(`${base(id)}/custody/attest`, { actionId, revision, note, acceptUncertainty: true }),
  /** End one exact recorded process (pid + creation time) that still holds this runtime open (runtime-job.ts). */
  // Kept processes (2026-11-20, server/agents/managed/kept-processes.ts): what turns left running, each stoppable
  keptProcesses: () => request<KeptProcessesView>('GET', '/api/managed/kept'),
  stopKept: (keptId: string) => change<{ ended: boolean; text: string; record?: KeptProcess }>(`/api/managed/kept/${encodeURIComponent(keptId)}/stop`),
  attestKept: (keptId: string, note: string) => change<{ ended: boolean; text: string }>(`/api/managed/kept/${encodeURIComponent(keptId)}/attest`, { note }),
  setAsideKept: (note: string) => change<{ file: string }>('/api/managed/kept/set-aside', { note }),
  endCustodyProcess: (id: string, actionId: string, revision: number, pid: number, createdAt: string) => change<{ result: string; record?: CustodyRecord }>(`${base(id)}/custody/processes/end`, { actionId, revision, pid, createdAt }),
  answer: (id: string, binding: string, answer: RuntimeAnswer) => change(`/api/managed/requests/${id}/answer`, { ...answer, binding }),
  cancel: (id: string) => change(`/api/managed/actions/${id}/cancel`),
  /** Your own message held because its repository could not be looked at before the turn: back in the agent's queue. */
  retry: (id: string) => change(`/api/managed/actions/${id}/retry`),
  action: (id: string, action: 'interrupt' | 'archive' | 'reconcile') => change<{ detail?: string }>(`${base(id)}/${action}`),
  /** confirmWiden: the user confirmed a change that lets the agent read beyond its folder or write (shared/access.ts). */
  configure: (id: string, revision: number, config: ManagedConfig, confirmWiden = false) => change<ManagedSession>(`${base(id)}/config`, { revision, config, ...(confirmWiden ? { confirmWiden: true } : {}) }),
  /** Model and reasoning from the agent's own chat: at once when it is idle, otherwise before its next reply. */
  chooseModel: (id: string, choice: NonNullable<ManagedSession['nextModel']>) => change<ManagedSession>(`${base(id)}/model`, choice),
  context: (id: string, refs: ContextRef[], instructions: string) => change(`${base(id)}/context`, { refs, instructions }),
  review: (id: string, outcome: ManagedSession['outcome']) => change(`${base(id)}/review`, { outcome }),
  /** Local endpoints' servers (WP11c, 2026-11-04): their state; Start runs the configured launcher, Stop its clean stop. */
  localEndpoints: (fresh = false) => request<{ endpoints: LocalServerState[]; problems?: string[] }>('GET', fresh ? '/api/local/endpoints?fresh=1' : '/api/local/endpoints'),
  startLocalServer: (id: string) => change<LocalServerState>(`/api/local/endpoints/${encodeURIComponent(id)}/start`),
  stopLocalServer: (id: string) => change<LocalServerState>(`/api/local/endpoints/${encodeURIComponent(id)}/stop`),
};

const queries = new Map<string, SharedQuery<LiveSnapshot>>();
const EMPTY: { data?: LiveSnapshot; error?: string; at?: number } = {};
const WORKING = ['running', 'starting', 'awaiting-input', 'awaiting-approval', 'interrupt-requested'];
/**
 * One managed conversation, however many panels show it: the polled snapshot, and since package A (2026-11-12) the page's
 * push stream (queries/live.ts) while anything reads it. The stream brings each event as its adapter reports it
 * (provisional, in `live`), then its journal copy with its seq, and says when the snapshot's other parts changed; the poll
 * stays as the fallback, slower while the stream is up. Both are merged by session-cache.ts.
 */
export function sessionQuery(id: string): SharedQuery<LiveSnapshot> {
  let query = queries.get(id);
  if (!query) {
    let cached: ManagedSnapshot | undefined, readers = 0, streamOff: (() => void) | undefined, resetPending = false, emitTimer = 0, refreshTimer = 0, expiryTimer = 0;
    const provisional = new Provisional(() => liveBoot);
    const view = (): LiveSnapshot | undefined => { if (!cached) return undefined; const live = provisional.events(); return live.length ? { ...cached, live } : cached; };
    // Quick while a turn runs, and while its runtime still holds custody, so the release shows as soon as it happens; with
    // the stream up, a slow fallback: the stream says when to read the snapshot again.
    const busy = (last: LiveSnapshot | undefined) => WORKING.includes(last?.session.execution ?? '') || !!last?.custody && !['released', 'attested'].includes(last.custody.state);
    const base = sharedQuery<LiveSnapshot>(async () => {
      const next = await managedApi.snapshot(id, cached?.cursor ?? 0);
      cached = mergeSnapshot(cached, next);
      if (resetPending && !cached.hasMore) { resetPending = false; liveResubscribe(); }
      ensureStream();
      return view()!;
    }, (last) => last?.hasMore ? 100 : streamOff && liveConnected() ? (busy(last) ? 4000 : 15_000) : busy(last) ? 800 : 3000);
    // everything one stream chunk brought is shown in one render
    const emit = () => { if (!emitTimer) emitTimer = window.setTimeout(() => { emitTimer = 0; const v = view(); if (v) base.update(v); }, 0); };
    const refreshSoon = () => { if (!refreshTimer) refreshTimer = window.setTimeout(() => { refreshTimer = 0; base.refresh(); }, 40); };
    const feed: SessionFeed = {
      cursor: () => cached?.cursor ?? 0,
      events: (events, cursor) => { if (!cached) return; cached = withStreamEvents(cached, events, cursor); emit(); },
      live: (n, event) => { provisional.add(n, event); emit(); if (!expiryTimer) expiryTimer = window.setTimeout(() => { expiryTimer = 0; emit(); }, LIVE_EXPIRE_MS + 250); },
      covered: (through) => { if (!provisional.size) return; provisional.cover(through); emit(); },
      dropLive: () => { if (!provisional.size) return; provisional.clear(); emit(); },
      refresh: (why) => { if (why === 'reset') resetPending = true; refreshSoon(); },
    };
    // the stream is asked for this conversation once its snapshot is here (its cursor is where the stream replays from)
    const ensureStream = () => { if (readers > 0 && cached && !streamOff) streamOff = subscribeSession(id, feed); };
    // the stream dropped: the poll's slow fallback timer is cut short (the query lives as long as the page)
    onLiveConnected(() => { if (readers > 0 && streamOff && !liveConnected()) base.refresh(); });
    query = {
      ...base,
      subscribe(listener) {
        const off = base.subscribe(listener);
        readers++; ensureStream();
        return () => { off(); if (--readers === 0) { streamOff?.(); streamOff = undefined; provisional.clear(); } };
      },
    };
    // The server caps retained sessions at 500; evicting an active entry would split the shared query.
    queries.set(id, query);
  }
  return query;
}
export function useManaged(id: string | undefined, visible = true) {
  visible = useQueryVisibility(visible);
  const q = useMemo(() => id ? sessionQuery(id) : undefined, [id]);
  const subscribe = useMemo(() => (listener: () => void) => q && visible ? q.subscribe(listener) : () => undefined, [q, visible]);
  return useSyncExternalStore(subscribe, q?.get ?? (() => EMPTY));
}

/** Reuse the existing durable draft store; CAS rejects another window's stale save. */
export const draftQuery = (id: string) => {
  let q = drafts.get(id); if (!q) { q = sharedQuery(() => managedApi.draft(id), () => 2000); drafts.set(id, q); }
  return q;
};
const drafts = new Map<string, SharedQuery<ManagedDraft>>();
