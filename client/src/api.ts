import type { SwarmRecipe, SwarmRecipeInput, SwarmRuntime } from '@shared/swarm-recipes';
import type { SwarmConsentSnapshot, SwarmParticipantSpec, SwarmPermissionsPreview } from '@shared/swarm-permissions';
import type {
  AgentOptions,
  AgentPermission,
  AgentProvider,
  AgentSendMode,
  AgentSummary,
  AgentTranscriptPage,
  AgentTurn,
  EventRecord,
  MemoryProposal,
  Overview,
  CommunitySummary,
  GraphManifestEntry,
  GraphNodeDetail,
  Preferences,
  Project,
  ProjectPage,
  ProjectSummary,
  ProviderStatus,
  WorkspaceState,
} from '@shared/types';
import type { MemoryProposalCreateInput, PreferencesUpdateInput, ProjectCreateInput, ProjectUpdateInput } from '@shared/schemas';
import type { AttentionMark, AttentionReport, DispatchRoute, DispatchView, HandoffDraft, OrchestrationStatus, ProjectRole, SessionIdentity, UsageReport } from '@shared/orchestration';
import type { CanvasCandidate, CanvasExport, CanvasView, CollaborationLink, LinkKind, NodePlacement, ProjectAssociation, ScopeLayout } from '@shared/canvas';
import type { ActivityEvidence, ActivityFeed } from '@shared/activity';
import type { AgentPlan } from '@shared/plan';
import type { ModuleState } from '@shared/modules';
import type { ConversationResults } from '@shared/conversation-search';
import type { LoadedIdentity } from '@shared/build-identity';
import type { NativeTrackRow, NativeWorkspaceOverviewSnapshot, RuntimeHostSessionRouteEntry } from '@shared/native-architecture-contracts';
import type {
  CreateDiffAnnotationInput,
  DiffAnnotationMutationResponse,
  DiffAnnotationRecord,
  FinalizeReviewVerdictResponse,
  ListDiffAnnotationsFilters,
  ListDiffAnnotationsResponse,
  ReanchorDiffAnnotationInput,
  ReconcileDiffAnnotationsInput,
  ReconcileDiffAnnotationsResponse,
  RecordSwarmDecisionInput,
  RecordSwarmDecisionResponse,
  ReviewVerdict,
  RouteAnnotationToIssueInput,
  RouteAnnotationToIssueResponse,
  UpdateFindingStatusInput,
  UpdateFindingStatusResponse,
} from './panels/annotations/types';
export type {
  CreateDiffAnnotationInput,
  DiffAnnotationRecord,
  ListDiffAnnotationsResponse,
  ReanchorDiffAnnotationInput,
};
export type { LiveAnchorTarget } from './panels/annotations/diff-lines';

export class ApiError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly code?: string,
    readonly issues?: string[],
    readonly payload?: any,
  ) {
    super(message);
  }
}

/** This service start's approval token, handed only to the app's own page (the service refuses anything else). */
export const approvalToken = () => request<{ token: string }>('GET', '/api/page/approval').then((r) => r.token);

export async function request<T>(method: string, url: string, bodyData?: unknown, extraHeaders?: Record<string, string>, signal?: AbortSignal): Promise<T> {
  const res = await fetch(url, {
    method,
    headers: bodyData !== undefined || extraHeaders ? { ...(bodyData !== undefined ? { 'Content-Type': 'application/json' } : {}), ...(extraHeaders ?? {}) } : undefined,
    body: bodyData !== undefined ? JSON.stringify(bodyData) : undefined,
    credentials: 'same-origin',
    ...(signal ? { signal } : {}),
  });
  const text = await res.text();
  let data: any = null;
  try {
    data = text ? JSON.parse(text) : null;
  } catch {
    data = { raw: text };
  }
  // through the remote door, a device that was revoked (or whose pairing lapsed) goes back to the door's pairing page
  if (res.status === 401 && data?.code === 'REMOTE_UNPAIRED') window.location.assign('/');
  if (!res.ok) throw new ApiError(data?.error ?? `${res.status} ${res.statusText}`, res.status, data?.code, data?.issues, data);
  return data as T;
}

/** What a page saves for one canvas scope: positions, pins and removals, viewport, lock, snap and desk width. */
export interface CanvasLayoutInput {
  nodes: Record<string, NodePlacement>;
  viewport?: { x: number; y: number; zoom: number };
  locked?: boolean;
  snap?: boolean;
  deskWidth?: number;
}

/** The workspace plus the graphs the Command view's map can show. */
/** spawnStarterForcedOff: AGENTIC_OS_SPAWN_STARTER=off on the service's PC, which turns the starter off whatever the owner's
 * choice says (Settings › Advanced shows it). */
export type WorkspacePayload = WorkspaceState & { graphs: GraphManifestEntry[]; spawnStarterForcedOff?: true; installChannel?: 'v1' | 'v2' };

/** A sampled graph for the 3D map: nodes are [id, label, community, degree, fileType]; edges index into nodes. */
export interface GraphCloud {
  total: number;
  edgeTotal: number;
  nodes: Array<[string, string, number, number, string]>;
  edges: Array<[number, number]>;
  communities: CommunitySummary[];
  communityEdges: Array<{ a: number; b: number; count: number }>;
}

export interface HealthInfo {
  ok: boolean;
  version: string;
  time: string;
  dataDir: string;
  /** named: a vault was chosen (an older service leaves it out, read as chosen). */
  vault: { available: boolean; path: string | null; named?: boolean };
  /** This data folder reads as a new install, not an earlier one (an older service leaves it out). */
  newInstall?: boolean;
  /** Installed release, where developer rollout diagnostics are hidden. */
  releaseInstall?: boolean;
  owner?: string | null;
  /** Whether this install names the owner's crew (shared/identity.ts). */
  remoteAgents?: boolean;
  roots: string[];
  memory: { canonicalWritesEnabled: boolean; scratchVaultDir: string };
  platform: string;
  /** What the health check found wrong (2026-11-03), such as the Claude desktop app's index going missing. */
  warnings?: string[];
  /** The optional modules, each on or off (upgrade plan 1.10): the page hides what belongs to one that is off. */
  modules?: ModuleState[];
  /** data/config.json as the service read it: its version (0 for a file from before versions) and what was wrong, by key. */
  config?: { version: number; problems: string[] };
  /** The build the service loaded at its start, with its boot id and the data folder's instance (Issues and Releases A2). Absent from a service before it. */
  build?: LoadedIdentity;
}

export type ProviderV3RoutingMode = 'off' | 'standby-v3-facade' | 'ready-v3-facade' | 'live-v3-facade' | 'error';

export interface ProviderV3StatusInfo {
  readonly enabled: boolean;
  readonly active: boolean;
  readonly routing: ProviderV3RoutingMode;
  readonly registeredDrivers: readonly string[];
  readonly activeSessionCount: number;
  readonly unknownTurnCount: number;
  readonly error?: string;
  readonly fallbackReason?: string;
}

export interface NativeShadowAgentDriftInfo {
  readonly checked: boolean;
  readonly equivalent: boolean;
  readonly checkedAt?: string;
  readonly ageMs?: number;
  readonly shadowImported: boolean;
  readonly importCompleted: boolean;
  readonly importInProgress: boolean;
  readonly importProcessedSessions?: number;
  readonly importTotalSessions?: number;
  readonly lastImportStatus?: 'idle' | 'running' | 'deferred' | 'completed' | 'skipped' | 'error';
  readonly driftedCount: number;
}

export interface NativeShadowRoomsDriftInfo {
  readonly checked: boolean;
  readonly equivalent: boolean;
  readonly checkedAt?: string;
  readonly ageMs?: number;
  readonly driftCount: number;
}

export interface NativeHostsStatusInfo {
  readonly enabled: boolean;
  readonly started: boolean;
  readonly channel?: 'v1' | 'v2';
  readonly authoritativeStore: 'legacy-json' | 'sqlite' | 'refused-rollback';
  readonly runtimeHost?: {
    readonly enabled: boolean;
    readonly active: boolean;
    readonly routing?: string;
    readonly hostedTurnsStarted?: number;
    readonly sessions?: readonly RuntimeHostSessionRouteEntry[];
  };
  readonly providerV3?: ProviderV3StatusInfo;
  readonly shadowDb?: {
    readonly enabled: boolean;
    readonly active: boolean;
    readonly agentDrift?: NativeShadowAgentDriftInfo;
    readonly roomsDrift?: NativeShadowRoomsDriftInfo;
  };
  readonly tracks?: readonly NativeTrackRow[];
}

export interface SwarmWakeOutcome {
  readonly outcome: 'delivered' | 'notified' | 'queued_for_pull' | 'failed';
  readonly mode: 'native_managed' | 'external_auto' | 'notification_only' | 'disconnected' | 'polling_only';
  readonly strategy: 'push_wake' | 'notify_only' | 'retain_for_pull';
  readonly turnExecutionClaimed: boolean;
  readonly retainedPending: boolean;
  readonly detail?: string;
}

export interface SwarmSendMailResponse {
  readonly message: Record<string, unknown>;
  readonly wakeOutcome?: SwarmWakeOutcome;
}

export interface SwarmRouteFindingAgentResponse {
  readonly routeResult: Record<string, unknown>;
  readonly finding: Record<string, unknown>;
  readonly annotation?: Record<string, unknown>;
  readonly wakeOutcome?: SwarmWakeOutcome;
}

export type SwarmRunOrigin = 'user' | 'agent';
export type SwarmLeadMode = 'existing' | 'scoped';

export interface SwarmRunGrantSummary {
  readonly runId: string;
  readonly state: 'active' | 'expired' | 'revoked';
  readonly authorizedBy: string;
  readonly authorizedAt: string;
  readonly revokedAt?: string;
  readonly expiresAt?: string;
  readonly allowScopedWorkers: boolean;
  readonly autoWakeCoordinator: boolean;
  readonly allowedTools?: readonly string[];
  readonly allowedRepos?: readonly string[];
  readonly allowedAgentIds?: readonly string[];
  readonly attachAgentIds?: readonly string[];
  readonly maxAgents?: number;
  readonly maxParallel?: number;
  readonly maxDispatches?: number;
  readonly maxWakes?: number;
  readonly dispatchesUsed: number;
  readonly wakesUsed: number;
}

export interface SwarmRunAgentBinding {
  readonly runId: string;
  readonly agentId: string;
  readonly managedSessionId: string;
  readonly kind: 'scoped_worker' | 'attached_existing';
  readonly worktreePath: string;
  readonly branch?: string;
  readonly contextScopeHash: string;
  readonly attachedBy?: string;
  readonly attachedAt: string;
  readonly preservedIdentity?: {
    readonly title: string;
    readonly provider: string;
    readonly cwd?: string;
    readonly configVersion?: number;
  };
}

export interface SwarmDispatchSummary {
  readonly id: string;
  readonly taskId?: string;
  readonly agentId: string;
  readonly operationId: string;
  readonly attempt: number;
  readonly resultState: string;
  readonly executionState: string;
  readonly resourceState: string;
  readonly isRunning: boolean;
  readonly isUncertain: boolean;
  readonly updatedAt: string;
}

export interface SwarmDispatchRecoveryItem {
  readonly dispatch: {
    readonly id: string;
    readonly runId?: string;
    readonly taskId?: string;
    readonly agentId: string;
    readonly operationId: string;
    readonly resultState: string;
    readonly executionState: string;
    readonly resourceState: string;
    readonly error?: string;
    readonly updatedAt: string;
  };
  readonly resultRecorded: boolean;
  readonly executionUncertain: boolean;
  readonly executionNotEnded: boolean;
  readonly resourceReleaseUnconfirmed: boolean;
  readonly resourceNotReleased: boolean;
}

export interface SwarmUncertainItem {
  readonly kind: 'dispatch' | 'outbox';
  readonly state: 'uncertain';
  readonly operationId: string;
  readonly dispatchId?: string;
  readonly runId?: string;
  readonly taskId?: string;
  readonly agentId?: string;
  readonly orderingScope?: string;
  readonly reason: string;
  readonly updatedAt: string;
}

export interface SwarmGrantInput {
  readonly allowedAgentIds?: readonly string[];
  readonly attachAgentIds?: readonly string[];
  readonly attachWorktreePaths?: Readonly<Record<string, string>>;
  readonly allowScopedWorkers?: boolean;
  readonly allowedTaskIds?: readonly string[];
  readonly allowedTools?: readonly string[];
  readonly allowedRepos?: readonly string[];
  readonly maxDispatches?: number;
  readonly maxAgents?: number;
  readonly maxParallel?: number;
  readonly maxWakes?: number;
  readonly expiresAt?: string;
  readonly autoWakeCoordinator?: boolean;
}

/** What the swarm's new agents' copies would bring in, merged together (server/orchestration/v2/swarm-landing.ts). */
export interface SwarmLanding {
  readonly files: ReadonlyArray<{ readonly path: string; readonly who: string; readonly status: 'added' | 'modified' | 'deleted' | 'renamed'; readonly outcome: string; readonly adds?: number; readonly dels?: number }>;
  readonly conflicts: ReadonlyArray<{ readonly path: string; readonly who: string; readonly with: readonly string[]; readonly detail: string }>;
  readonly leftOut: ReadonlyArray<{ readonly path: string; readonly who: string; readonly why: string }>;
  readonly outside: ReadonlyArray<{ readonly who: string; readonly why: string }>;
  readonly folder?: { readonly top: string; readonly branch?: string };
  readonly baseBranch?: string;
  readonly putIn: { readonly ok: boolean; readonly why?: string };
  readonly pullRequest: { readonly ok: boolean; readonly why?: string; readonly remote?: string; readonly base?: string };
}
export interface SwarmPutIntoMainResult {
  readonly into: { readonly top: string; readonly branch: string };
  readonly agents: ReadonlyArray<{ readonly who: string; readonly state: string; readonly files: number }>;
}
export interface SwarmPullRequestResult { readonly url?: string; readonly branch: string; readonly base: string; readonly remote: string; readonly files: number; readonly message: string }

export interface SwarmPreviewPermissionsInput {
  readonly geminiStandard?: true;
  readonly coordinator: SwarmParticipantSpec;
  readonly teammates: readonly SwarmParticipantSpec[];
  readonly rules: {
    readonly edit: boolean;
    readonly helpers: boolean;
    readonly maxAgents: number;
    readonly newAgents?: 'mine' | 'copy';
  };
  readonly availableRuntimes?: readonly SwarmRuntime[];
  readonly restrictedUnavailable?: Partial<Record<SwarmRuntime, string>>;
}

export interface SwarmCreateRunInput {
  readonly title: string;
  readonly projectId?: string;
  readonly coordinatorAgentId?: string;
  readonly initialStatus?: 'pending' | 'running';
  readonly teamId?: string;
  readonly origin?: SwarmRunOrigin;
  readonly createdBy?: string;
  readonly objective?: string;
  readonly baseBranch?: string;
  readonly leadMode?: SwarmLeadMode;
  readonly leadSpec?: {
    readonly label?: string;
    readonly provider?: string;
    readonly worktreePath?: string;
  };
  readonly attachAgentIds?: readonly string[];
  readonly grant?: SwarmGrantInput;
  /** Where the run's new agents work: 'restricted' kept to their own copy; absent, as any new agent of the person's. */
  readonly newAgentAccess?: 'standard' | 'restricted';
  /** Start-time consent verification against what the person reviewed on Ground rules. */
  readonly expectedConsentFingerprint?: string;
  readonly expectedPreview?: SwarmConsentSnapshot;
  readonly plannedTeam?: SwarmPreviewPermissionsInput;
}

export interface SwarmAssignLeadInput {
  readonly reviewedReplacement?: string;
  readonly mode?: SwarmLeadMode;
  readonly coordinatorAgentId?: string;
  readonly agentId?: string;
  readonly label?: string;
  readonly provider?: string;
  readonly worktreePath?: string;
}

export interface SwarmAddWorkerInput {
  readonly attachAgentId?: string;
  readonly label?: string;
  readonly provider?: string;
  readonly role?: 'review' | 'edit' | 'test' | 'coordinate';
  readonly policy?: 'review' | 'workspace';
  readonly network?: 'off' | 'ask' | 'on';
  readonly worktreePath?: string;
  readonly branch?: string;
  readonly taskId?: string;
}

export interface SwarmStateResponse {
  readonly capturedAt: string;
  readonly authoritativeStore: 'legacy-json';
  readonly paused: boolean;
  readonly pauseReason?: string;
  readonly orchestrationEnabled: boolean;
  /** The engine: off, starting (the window after Lattice Aspect starts), ready or failed (with orchestrationProblem). */
  readonly orchestrationPhase?: 'off' | 'starting' | 'ready' | 'failed';
  readonly orchestrationProblem?: string;
  readonly worktreePoolEnabled: boolean;
  readonly runtimeHostEnabled: boolean;
  readonly issuesEnabled: boolean;
  readonly projects: readonly { readonly id: string; readonly contractId: string; readonly name: string }[];
  readonly agents: readonly {
    readonly agentId: string;
    readonly managedSessionId?: string;
    readonly currentPermissions?: string;
    readonly legacyAgentIds?: readonly string[];
    readonly title: string;
    readonly provider: string;
    readonly projectId?: string;
    readonly projectName?: string;
    readonly execution: string;
    readonly role?: string;
    readonly trustLevel?: string;
    readonly lifecycle?: string;
    readonly wakeMode: 'native_managed' | 'external_auto' | 'notification_only' | 'disconnected' | 'polling_only';
    readonly pendingMailCount: number;
    readonly activeRunIds?: readonly string[];
    readonly runningInRunIds?: readonly string[];
    readonly canStop?: boolean;
  }[];
  readonly runs: readonly {
    readonly id: string;
    readonly projectId?: string;
    readonly coordinatorAgentId?: string;
    readonly leadAgentId?: string;
    readonly leadMode?: SwarmLeadMode;
    readonly leadLabel?: string;
    readonly leadProvider?: string;
    readonly origin?: SwarmRunOrigin;
    readonly createdBy?: string;
    readonly objective?: string;
    readonly baseBranch?: string;
    readonly grant?: SwarmRunGrantSummary;
    readonly bindings?: readonly SwarmRunAgentBinding[];
    readonly hasUncertainCustody?: boolean;
    readonly canReassignLead?: boolean;
    readonly activeDispatches?: readonly SwarmDispatchSummary[];
    readonly activeAgentIds?: readonly string[];
    readonly runningAgentIds?: readonly string[];
    readonly removedAgentIds?: readonly string[];
    readonly canStop?: boolean;
    readonly uncertainDispatches?: readonly SwarmDispatchRecoveryItem[];
    readonly uncertainParticipants?: readonly { agentId: string; managedSessionId?: string }[];
    readonly needsCoordinatorReview?: boolean;
    readonly teamId?: string;
    readonly title: string;
    readonly status: string;
    readonly createdAt: string;
    readonly updatedAt: string;
    readonly tasks: readonly {
      readonly id: string;
      readonly runId: string;
      readonly assignedAgentId?: string;
      /** The agent that worked it: its assignment, or the agent its latest dispatch went to. */
      readonly workedByAgentId?: string;
      readonly title: string;
      readonly description: string;
      readonly dependsOnTaskIds: readonly string[];
      readonly acceptanceCriteria: readonly string[];
      readonly status: string;
      readonly updatedAt: string;
    }[];
  }[];
  readonly mailbox: readonly {
    readonly id: string;
    readonly recipientAgentId: string;
    readonly senderKind: string;
    readonly senderId: string;
    readonly runId?: string;
    readonly taskId?: string;
    readonly kind: string;
    readonly status: string;
    readonly summary: string;
    readonly createdAt: string;
    readonly deliveredAt?: string;
  }[];
  readonly reviews: readonly {
    readonly id: string;
    readonly projectId: string;
    readonly taskId?: string;
    readonly reviewerAgentId: string;
    readonly targetRef: string;
    readonly verdict: string;
    readonly updatedAt: string;
    readonly findings: readonly {
      readonly id: string;
      readonly reviewId: string;
      readonly severity: 'blocking_defect' | 'advisory' | 'follow_up_task';
      readonly criterionRef: string;
      readonly summary: string;
      readonly evidence: string;
      readonly fileRange?: { readonly path: string; readonly startLine: number; readonly endLine: number };
      readonly status: 'open' | 'fixed' | 'waived' | 'spawned_issue';
      readonly spawnedTaskId?: string;
      readonly updatedAt: string;
    }[];
  }[];
  readonly decisions: readonly {
    readonly id: string;
    readonly projectId: string;
    readonly scope: string;
    readonly revisionRef: string;
    readonly authority: string;
    readonly waivedFindingIds: readonly string[];
    readonly decisionText: string;
    readonly supersedesId?: string;
    readonly createdAt: string;
  }[];
  readonly quarantinedScopes: readonly string[];
  readonly uncertainItems?: readonly SwarmUncertainItem[];
}

export interface VaultNoteSummary {
  path: string;
  title: string;
  folder: string;
  type?: string;
  status?: string;
  updated?: string;
  mtime: string;
  size: number;
}

export interface VaultNote extends VaultNoteSummary {
  frontmatter: Record<string, unknown>;
  body: string;
  raw: string;
  sha256: string;
  headings: Array<{ level: number; text: string; line: number }>;
}

export interface SearchResults {
  projects: Project[];
  notes: Array<{ path: string; title: string; snippet: string; line: number }>;
  agents: Array<{ key: string; provider: AgentProvider; title: string; state: string; projectId?: string }>;
}

/** Sending into an observed session, or starting an agent, is the owner's own act (2026-11-20): this start's approval
 * token, fetched when needed and dropped on any refusal. A refused send is never sent again by itself. */
let sendApproval: string | undefined;
async function ownSend<T>(url: string, data: unknown): Promise<T> {
  if (!sendApproval) sendApproval = await approvalToken();
  try { return await request<T>('POST', url, data, { 'x-agentic-os-approval': sendApproval }); }
  catch (error) { sendApproval = undefined; throw error; }
}

type MemoryApplied ={ proposal: MemoryProposal; writtenPath?: string; historyPath?: string };

/** The approval token for applying a proposal to the vault, fetched when needed and dropped on any refusal (as client/src/trust/api.ts does). */
let vaultApproval: string | undefined;
async function applyToVault(id: string): Promise<MemoryApplied> {
  if (!vaultApproval) vaultApproval = await approvalToken();
  try { return await request<MemoryApplied>('POST', `/api/memory/${id}/apply`, { target: 'canonical' }, { 'x-agentic-os-approval': vaultApproval }); }
  catch (error) { vaultApproval = undefined; throw error; }
}
/** Undoing a change in the vault is the owner's own act too (2026-11-10): the same approval token, dropped on any refusal. */
async function undoInVault(id: string): Promise<{ proposal: MemoryProposal; action: 'restore' | 'remove' }> {
  if (!vaultApproval) vaultApproval = await approvalToken();
  try { return await request<{ proposal: MemoryProposal; action: 'restore' | 'remove' }>('POST', `/api/memory/${id}/undo`, {}, { 'x-agentic-os-approval': vaultApproval }); }
  catch (error) { vaultApproval = undefined; throw error; }
}

/** Swarm mutations carry this service start's approval token, fetched when needed and dropped on any refusal without retry. */
let swarmApproval: string | undefined;
async function swarmMutate<T>(method: 'POST' | 'PATCH' | 'DELETE', url: string, data: unknown, explicitToken?: string): Promise<T> {
  if (explicitToken) return request<T>(method, url, data, { 'x-agentic-os-approval': explicitToken });
  if (!swarmApproval) swarmApproval = await approvalToken();
  try { return await request<T>(method, url, data, { 'x-agentic-os-approval': swarmApproval }); }
  catch (error) { swarmApproval = undefined; throw error; }
}

/** Stage 5 (WP-5) revision-bound diff annotation & review governance HTTP client (Section 3.3). */
export function listDiffAnnotations(filters: ListDiffAnnotationsFilters = {}, signal?: AbortSignal): Promise<ListDiffAnnotationsResponse> {
  const params = new URLSearchParams();
  if (filters.projectId) params.set('projectId', filters.projectId);
  if (filters.repositoryKey) params.set('repositoryKey', filters.repositoryKey);
  if (filters.revisionRef) params.set('revisionRef', filters.revisionRef);
  if (filters.filePath) params.set('filePath', filters.filePath);
  if (filters.reviewId) params.set('reviewId', filters.reviewId);
  if (filters.findingId) params.set('findingId', filters.findingId);
  if (filters.side) params.set('side', filters.side);
  if (filters.status) params.set('status', typeof filters.status === 'string' ? filters.status : filters.status.join(','));
  if (filters.limit !== undefined) params.set('limit', String(filters.limit));
  const qs = params.toString();
  return request<ListDiffAnnotationsResponse>('GET', `/api/native-hosts/swarm/annotations${qs ? `?${qs}` : ''}`, undefined, undefined, signal);
}

export function createDiffAnnotation(body: CreateDiffAnnotationInput, token?: string): Promise<DiffAnnotationMutationResponse> {
  return swarmMutate<DiffAnnotationMutationResponse>('POST', '/api/native-hosts/swarm/annotations', body, token);
}

export function resolveDiffAnnotation(id: string, token?: string): Promise<DiffAnnotationMutationResponse> {
  return swarmMutate<DiffAnnotationMutationResponse>('PATCH', `/api/native-hosts/swarm/annotations/${encodeURIComponent(id)}/resolve`, {}, token);
}

export function reopenDiffAnnotation(id: string, token?: string): Promise<DiffAnnotationMutationResponse> {
  return swarmMutate<DiffAnnotationMutationResponse>('PATCH', `/api/native-hosts/swarm/annotations/${encodeURIComponent(id)}/reopen`, {}, token);
}

export function reanchorDiffAnnotation(id: string, body: ReanchorDiffAnnotationInput, token?: string): Promise<DiffAnnotationMutationResponse> {
  return swarmMutate<DiffAnnotationMutationResponse>('PATCH', `/api/native-hosts/swarm/annotations/${encodeURIComponent(id)}/reanchor`, body, token);
}

export function reconcileDiffAnnotations(body: ReconcileDiffAnnotationsInput, token?: string): Promise<ReconcileDiffAnnotationsResponse> {
  return swarmMutate<ReconcileDiffAnnotationsResponse>('POST', '/api/native-hosts/swarm/annotations/reconcile', body, token);
}

export function activateAnnotationProvenance(token?: string): Promise<{ activated: boolean; alreadyActive: boolean; schemaVersion: number }> {
  return swarmMutate<{ activated: boolean; alreadyActive: boolean; schemaVersion: number }>('POST', '/api/native-hosts/swarm/annotations/activate-provenance', {}, token);
}

export function routeAnnotationToIssue(id: string, body: RouteAnnotationToIssueInput = {}, token?: string): Promise<RouteAnnotationToIssueResponse> {
  return swarmMutate<RouteAnnotationToIssueResponse>('POST', `/api/native-hosts/swarm/annotations/${encodeURIComponent(id)}/route-issue`, body, token);
}

export function finalizeReviewVerdict(id: string, verdict: ReviewVerdict, token?: string): Promise<FinalizeReviewVerdictResponse> {
  return swarmMutate<FinalizeReviewVerdictResponse>('PATCH', `/api/native-hosts/swarm/reviews/${encodeURIComponent(id)}/verdict`, { verdict }, token);
}

export function updateFindingStatus(id: string, body: UpdateFindingStatusInput, token?: string): Promise<UpdateFindingStatusResponse> {
  return swarmMutate<UpdateFindingStatusResponse>('PATCH', `/api/native-hosts/swarm/findings/${encodeURIComponent(id)}/status`, body, token);
}

export function recordSwarmDecision(body: RecordSwarmDecisionInput, token?: string): Promise<RecordSwarmDecisionResponse> {
  return swarmMutate<RecordSwarmDecisionResponse>('POST', '/api/native-hosts/swarm/decisions', body, token);
}

export function revokeSwarmDecision(id: string, reason: string, token?: string): Promise<Record<string, unknown>> {
  return swarmMutate<Record<string, unknown>>('POST', `/api/native-hosts/swarm/decisions/${encodeURIComponent(id)}/revoke`, { reason }, token);
}

export const api = {
  health: () => request<HealthInfo>('GET', '/api/health'),
  nativeHostsStatus: () => request<NativeHostsStatusInfo>('GET', '/api/native-hosts/status'),
  nativeHostsOverview: (signal?: AbortSignal) => request<NativeWorkspaceOverviewSnapshot>('GET', '/api/native-hosts/overview', undefined, undefined, signal),
  swarmState: (signal?: AbortSignal) => request<SwarmStateResponse>('GET', '/api/native-hosts/swarm/state', undefined, undefined, signal),
  swarmPreviewPermissions: (input: SwarmPreviewPermissionsInput & { projectId?: string }, signal?: AbortSignal) => request<{ preview: SwarmPermissionsPreview; projectProblem?: string }>('POST', '/api/native-hosts/swarm/preview-permissions', input, undefined, signal),
  swarmCreateRun: (input: SwarmCreateRunInput) => swarmMutate<Record<string, unknown>>('POST', '/api/native-hosts/swarm/runs', input),
  swarmTransitionRun: (id: string, status: 'running' | 'paused' | 'completed' | 'failed' | 'cancelled') => swarmMutate<Record<string, unknown>>('PATCH', `/api/native-hosts/swarm/runs/${encodeURIComponent(id)}`, { status }),
  swarmStopRun: (id: string, reason?: string) => swarmMutate<Record<string, unknown>>('POST', `/api/native-hosts/swarm/runs/${encodeURIComponent(id)}/stop`, reason ? { reason } : {}),
  swarmPreviewLead: (id: string, agentId: string) => swarmMutate<{ scope: string; fingerprint: string }>('POST', `/api/native-hosts/swarm/runs/${encodeURIComponent(id)}/lead/preview`, { agentId }),
  swarmAssignLead: (id: string, input: SwarmAssignLeadInput) => swarmMutate<Record<string, unknown>>('PATCH', `/api/native-hosts/swarm/runs/${encodeURIComponent(id)}/lead`, input),
  swarmAuthorizeGrant: (id: string, input: SwarmGrantInput) => swarmMutate<Record<string, unknown>>('POST', `/api/native-hosts/swarm/runs/${encodeURIComponent(id)}/grant`, input),
  swarmRevokeGrant: (id: string, reason?: string) => swarmMutate<Record<string, unknown>>('POST', `/api/native-hosts/swarm/runs/${encodeURIComponent(id)}/grant/revoke`, reason ? { reason } : {}),
  swarmAddWorker: (id: string, input: SwarmAddWorkerInput) => swarmMutate<Record<string, unknown>>('POST', `/api/native-hosts/swarm/runs/${encodeURIComponent(id)}/workers`, input),
  swarmStopAgent: (runId: string, agentId: string, reason?: string) => swarmMutate<Record<string, unknown>>('POST', `/api/native-hosts/swarm/runs/${encodeURIComponent(runId)}/agents/${encodeURIComponent(agentId)}/stop`, reason ? { reason } : {}),
  swarmRemoveAgent: (runId: string, agentId: string, reason?: string) => swarmMutate<Record<string, unknown>>('POST', `/api/native-hosts/swarm/runs/${encodeURIComponent(runId)}/agents/${encodeURIComponent(agentId)}/remove`, reason ? { reason } : {}),
  swarmRevokeDecision: (id: string, reason: string) => swarmMutate<Record<string, unknown>>('POST', `/api/native-hosts/swarm/decisions/${encodeURIComponent(id)}/revoke`, { reason }),
  swarmCreateTask: (input: { runId: string; title: string; description: string; projectId?: string; assignedAgentId?: string; dependsOnTaskIds?: string[]; acceptanceCriteria?: string[] }) => swarmMutate<Record<string, unknown>>('POST', '/api/native-hosts/swarm/tasks', input),
  swarmTransitionTask: (id: string, status: 'pending' | 'blocked' | 'ready' | 'in_progress' | 'in_review' | 'completed' | 'failed' | 'cancelled') => swarmMutate<Record<string, unknown>>('PATCH', `/api/native-hosts/swarm/tasks/${encodeURIComponent(id)}`, { status }),
  swarmSendMail: (input: { recipientAgentId: string; kind: 'question' | 'peer_note' | 'wake_notice' | 'approval_needed' | 'worker_done' | 'worker_failed'; text: string; runId?: string; taskId?: string; wake?: boolean }) => swarmMutate<SwarmSendMailResponse>('POST', '/api/native-hosts/swarm/mailbox/send', input),
  swarmAckMail: (input: { recipientAgentId: string; messageIds: string[] }) => swarmMutate<Record<string, unknown>>('POST', '/api/native-hosts/swarm/mailbox/ack', input),
  swarmCreateReview: (input: { projectId: string; reviewerAgentId: string; targetRef: string; taskId?: string; acceptanceCriteriaSnapshot?: string[] }) => swarmMutate<Record<string, unknown>>('POST', '/api/native-hosts/swarm/reviews', input),
  swarmSetReviewVerdict: (id: string, verdict: ReviewVerdict, token?: string) => finalizeReviewVerdict(id, verdict, token),
  swarmCreateFinding: (input: { reviewId: string; severity: 'blocking_defect' | 'advisory' | 'follow_up_task'; criterionRef: string; summary: string; evidence: string; fileRange?: { path: string; startLine: number; endLine: number } }) => swarmMutate<Record<string, unknown>>('POST', '/api/native-hosts/swarm/findings', input),
  swarmRouteFindingToAgent: (id: string, input: { recipientAgentId: string; annotationId?: string; revisionRef?: string; wake?: boolean }) => swarmMutate<SwarmRouteFindingAgentResponse>('POST', `/api/native-hosts/swarm/findings/${encodeURIComponent(id)}/route-agent`, input),
  swarmRouteFindingToIssue: (id: string, input: { title?: string; annotationId?: string; revisionRef?: string }) => swarmMutate<Record<string, unknown>>('POST', `/api/native-hosts/swarm/findings/${encodeURIComponent(id)}/route-issue`, input),
  swarmUpdateFindingStatus: (id: string, input: UpdateFindingStatusInput, token?: string) => updateFindingStatus(id, input, token),
  swarmRecordDecision: (input: RecordSwarmDecisionInput, token?: string) => recordSwarmDecision(input, token),
  swarmCreateAnnotation: (input: CreateDiffAnnotationInput, token?: string) => createDiffAnnotation(input, token),
  listDiffAnnotations,
  createDiffAnnotation,
  resolveDiffAnnotation,
  reopenDiffAnnotation,
  reanchorDiffAnnotation,
  reconcileDiffAnnotations,
  activateAnnotationProvenance,
  routeAnnotationToIssue,
  finalizeReviewVerdict,
  updateFindingStatus,
  recordSwarmDecision,
  revokeSwarmDecision,
  // the swarm's work out of its agents' copies, only on the person's press (2026-12-09)
  swarmLanding: (runId: string, signal?: AbortSignal) => request<{ landing: SwarmLanding }>('GET', `/api/native-hosts/swarm/runs/${encodeURIComponent(runId)}/landing`, undefined, undefined, signal),
  swarmPutIntoMain: (runId: string) => swarmMutate<{ result: SwarmPutIntoMainResult }>('POST', `/api/native-hosts/swarm/runs/${encodeURIComponent(runId)}/put-into-main`, {}),
  swarmOpenPullRequest: (runId: string, input: { title?: string; body?: string }) => swarmMutate<{ result: SwarmPullRequestResult }>('POST', `/api/native-hosts/swarm/runs/${encodeURIComponent(runId)}/pull-request`, input),
  swarmClearQuarantine: (input: { scope: string; reason: string }) => swarmMutate<Record<string, unknown>>('POST', '/api/native-hosts/swarm/runtime-host/quarantine/clear', input),
  // Swarm recipes (2026-12-09): a saved team and its ground rules; data only, saving one starts or grants nothing
  swarmRecipes: (signal?: AbortSignal) => request<{ recipes: SwarmRecipe[] }>('GET', '/api/swarm/recipes', undefined, undefined, signal),
  swarmSaveRecipe: (input: SwarmRecipeInput) => request<{ recipe: SwarmRecipe; recipes: SwarmRecipe[] }>('POST', '/api/swarm/recipes', input),
  swarmDeleteRecipe: (id: string) => request<{ recipes: SwarmRecipe[] }>('POST', `/api/swarm/recipes/${encodeURIComponent(id)}/delete`, {}),
  workspace: () => request<WorkspacePayload>('GET', '/api/workspace'),

  createProject: (input: ProjectCreateInput) => request<Project>('POST', '/api/projects', input),
  updateProject: (id: string, input: ProjectUpdateInput) => request<Project>('PATCH', `/api/projects/${id}`, input),
  projectPage: (id: string) => request<ProjectPage>('GET', `/api/projects/${encodeURIComponent(id)}/page`),
  summarize: (id: string) => request<ProjectSummary>('POST', `/api/projects/${encodeURIComponent(id)}/summary`, {}),
  overview: () => request<Overview>('GET', '/api/overview'),

  graphs: () => request<GraphManifestEntry[]>('GET', '/api/graphs'),
  graphNode: (ns: string, id: string) => request<GraphNodeDetail>('GET', `/api/graphs/${encodeURIComponent(ns)}/node/${encodeURIComponent(id)}`),
  graphCloud: (ns: string, limit = 5000) => request<GraphCloud>('GET', `/api/graphs/${encodeURIComponent(ns)}/cloud?limit=${limit}`),
  buildProjectGraph: (projectId: string) => request<{ manifest: GraphManifestEntry; outDir: string; log: string[] }>('POST', `/api/projects/${encodeURIComponent(projectId)}/graphify`, {}),
  buildVaultMap: () => request<{ manifest: GraphManifestEntry; warnings: string[] }>('POST', '/api/graphs/markdown-links', {}),

  updatePreferences: (input: PreferencesUpdateInput) => request<Preferences>('PATCH', '/api/preferences', input),
  events: (q: { projectId?: string; limit?: number }) => request<EventRecord[]>('GET', `/api/events?${new URLSearchParams(Object.entries(q).filter(([, v]) => v !== undefined).map(([k, v]) => [k, String(v)]))}`),
  search: (q: string) => request<SearchResults>('GET', `/api/search?${new URLSearchParams({ q })}`),
  /** What was said inside conversations (upgrade plan 2.5): a bounded scan, newest first; a newer search cancels the older. */
  searchConversations: (q: string) => request<ConversationResults>('GET', `/api/search/conversations?${new URLSearchParams({ q })}`),
  exportUrl: () => '/api/export',
  /** An import replaces the workspace: the owner's own confirmation, so it carries this start's approval token. */
  importBundle: async (bundle: unknown) => request<{ ok: true; backupDir: string }>('POST', '/api/import', bundle, { 'x-agentic-os-approval': await approvalToken() }),

  vaultNotes: (folder?: string) => request<{ available: boolean; notes: VaultNoteSummary[] }>('GET', `/api/vault/notes${folder ? `?folder=${encodeURIComponent(folder)}` : ''}`),
  /** The notes in the folder this vault's layout names for projects (none, with why, when it names none or lacks it). */
  vaultProjectNotes: () => request<{ available: boolean; notes: VaultNoteSummary[]; message?: string }>('GET', '/api/vault/notes?layout=projects'),
  vaultNote: (path: string) => request<VaultNote>('GET', `/api/vault/note?path=${encodeURIComponent(path)}`),
  vaultSearch: (q: string) => request<Array<{ path: string; title: string; snippet: string; line: number }>>('GET', `/api/vault/search?q=${encodeURIComponent(q)}`),

  memory: () => request<MemoryProposal[]>('GET', '/api/memory'),
  createMemory: (input: MemoryProposalCreateInput) => request<MemoryProposal>('POST', '/api/memory', input),
  memoryPreview: (id: string) => request<{ current: string; next: string; targetPath: string; stale: boolean; currentHash: string }>('GET', `/api/memory/${id}/preview`),
  reviewMemory: (id: string, status: 'approved' | 'rejected' | 'proposed', note?: string) => request<MemoryProposal>('POST', `/api/memory/${id}/review`, { status, note }),
  /** Applying to the vault itself is the owner's own act: it carries this start's approval token (upgrade plan 2.4); the scratch copy needs none. */
  applyMemory: (id: string, target: 'scratch' | 'canonical') => (target === 'canonical' ? applyToVault(id) : request<MemoryApplied>('POST', `/api/memory/${id}/apply`, { target })),
  /** Restores the version a change applied to the vault replaced, only while the note is what it wrote (the service says so otherwise). */
  undoMemory: (id: string) => undoInVault(id),
  rebaseMemory: (id: string) => request<MemoryProposal>('POST', `/api/memory/${id}/rebase`, {}),
  memoryExportUrl: (id: string) => `/api/memory/${id}/export`,

  providers: (force = false) => request<ProviderStatus[]>('GET', `/api/providers${force ? '?force=1' : ''}`),

  // ---------- agents ----------
  // no argument: every session. `ended: 'recent'` is the short list (shared/agents-list.ts), keeping the sessions named in `keep`
  agents: (ask?: { ended: 'recent'; keep?: readonly string[] }) => request<AgentList>('GET', ask ? `/api/agents?${new URLSearchParams({ ended: ask.ended, ...(ask.keep?.length ? { keep: ask.keep.join(',') } : {}) })}` : '/api/agents'),
  agent: (p: AgentProvider, id: string) => request<{ agent: AgentSummary; turns: AgentTurn[] }>('GET', `/api/agents/${p}/${encodeURIComponent(id)}`),
  agentTranscript: (p: AgentProvider, id: string, q: { before?: number; after?: number; around?: number } = {}) =>
    request<AgentTranscriptPage>('GET', `/api/agents/${p}/${encodeURIComponent(id)}/transcript${q.after !== undefined ? `?after=${q.after}` : q.before !== undefined ? `?before=${q.before}` : q.around !== undefined ? `?around=${q.around}` : ''}`),
  agentPlans: (keys: string[]) => request<{ plans: Record<string, AgentPlan | null> }>('GET', `/api/agents/plans?keys=${encodeURIComponent(keys.join(','))}`),
  agentSend: (p: AgentProvider, id: string, body: { text: string; mode: AgentSendMode; permission: AgentPermission; model?: string; effort?: string; confirmed?: boolean; allowExternalWriters?: boolean }) => ownSend<AgentTurn>(`/api/agents/${p}/${encodeURIComponent(id)}/messages`, body),
  agentNew: (body: { provider: AgentProvider; projectId: string; text: string; permission: AgentPermission; model?: string; effort?: string; confirmed?: boolean; allowExternalWriters?: boolean }) => ownSend<AgentTurn>('/api/agents/new', body),
  agentOptions: () => request<AgentOptions>('GET', '/api/agents/options'),
  agentTurn: (turnId: string) => request<AgentTurn>('GET', `/api/agents/turns/${encodeURIComponent(turnId)}`),
  agentStop: (turnId: string) => request<AgentTurn>('POST', `/api/agents/turns/${encodeURIComponent(turnId)}/stop`, {}),
  agentTerminal: (p: AgentProvider, id: string) => request<{ command: string }>('POST', `/api/agents/${p}/${encodeURIComponent(id)}/terminal`, {}),

  // ---------- orchestration: handoffs, the outbox, attention, usage ----------
  orchStatus: () => request<OrchestrationStatus>('GET', '/api/orchestration/status'),
  orchTargets: (projectId?: string, exclude?: string) => request<SessionIdentity[]>('GET', `/api/orchestration/targets?${new URLSearchParams(Object.entries({ projectId, exclude }).filter((e): e is [string, string] => !!e[1]))}`),
  handoffDraft: (body: { kind: 'review' | 'handoff'; projectId?: string; source: SessionRef; target: SessionRef; objective?: string }) => request<HandoffDraft>('POST', '/api/orchestration/handoffs/draft', body),
  dispatches: (q: { projectId?: string; session?: string; archive?: boolean } = {}) => request<DispatchView[]>('GET', `/api/orchestration/dispatches?${new URLSearchParams(Object.entries({ projectId: q.projectId, session: q.session, archive: q.archive ? '1' : undefined }).filter((e): e is [string, string] => !!e[1]))}`),
  dispatchPrepare: (body: { idempotencyKey: string; kind: 'handoff' | 'nudge'; projectId?: string; target: SessionRef; route: DispatchRoute; text: string; objective?: string; source?: SessionRef; tree?: string; allowCrossProject?: boolean; restoredDraft?: { sessionId: string; version: string; dispatchId: string } }) => request<DispatchView>('POST', '/api/orchestration/dispatches', body),
  dispatch: (id: string) => request<DispatchView>('GET', `/api/orchestration/dispatches/${encodeURIComponent(id)}`),
  /** A confirmation: bound to this entry as the server computed it, and sent with the token this service start gave the page. */
  dispatchApprove: (id: string, binding: string, token: string) => request<DispatchView>('POST', `/api/orchestration/dispatches/${encodeURIComponent(id)}/approve`, { binding }, { 'x-agentic-os-approval': token }),
  dispatchCancel: (id: string) => request<DispatchView>('POST', `/api/orchestration/dispatches/${encodeURIComponent(id)}/cancel`, {}),
  dispatchRefresh: (id: string) => request<DispatchView>('POST', `/api/orchestration/dispatches/${encodeURIComponent(id)}/refresh`, {}),
  dispatchResolve: (id: string, state: 'resolved' | 'blocked', note?: string) => request<DispatchView>('POST', `/api/orchestration/dispatches/${encodeURIComponent(id)}/resolve`, { state, note }),
  dispatchVerdict: (id: string, arrived: boolean) => request<DispatchView>('POST', `/api/orchestration/dispatches/${encodeURIComponent(id)}/verdict`, { arrived }),
  dispatchReconcile: (id: string) => request<DispatchView>('POST', `/api/orchestration/dispatches/${encodeURIComponent(id)}/reconcile`, {}),
  attention: (projectId?: string) => request<AttentionReport>('GET', `/api/orchestration/attention${projectId ? `?projectId=${encodeURIComponent(projectId)}` : ''}`),
  attentionMarks: () => request<{ marks: Record<string, AttentionMark> }>('GET', '/api/orchestration/attention/marks'),
  attentionMark: (key: string, state: 'acknowledged' | 'snoozed' | 'resolved' | 'open', until?: string) => request<{ ok: true }>('POST', '/api/orchestration/attention/mark', { key, state, until }),
  usage: () => request<UsageReport>('GET', '/api/orchestration/usage'),
  roles: (projectId?: string) => request<ProjectRole[]>('GET', `/api/orchestration/roles${projectId ? `?projectId=${encodeURIComponent(projectId)}` : ''}`),
  setRole: (projectId: string, role: ProjectRole['role'], sessionKey: string | null) => request<ProjectRole[]>('POST', '/api/orchestration/roles', { projectId, role, sessionKey }),

  // ---------- Live Activity: what sessions observably did (read-only; nothing here sends or starts anything) ----------
  activityFeed: (q: { projectId?: string; session?: string; ns?: string; window?: number; kinds?: string[]; limit?: number }) =>
    request<ActivityFeed>('GET', `/api/activity/feed?${new URLSearchParams(Object.entries({ projectId: q.projectId, session: q.session, ns: q.ns, window: q.window !== undefined ? String(q.window) : undefined, kinds: q.kinds?.length ? q.kinds.join(',') : undefined, limit: q.limit !== undefined ? String(q.limit) : undefined }).filter((e): e is [string, string] => !!e[1]))}`),
  activityEvent: (id: string) => request<ActivityEvidence>('GET', `/api/activity/events/${encodeURIComponent(id)}`),

  // ---------- the Canvas: a read model, its layout, relationships (none of these send anything) ----------
  canvas: (scope: string, opts: { fresh?: boolean } = {}) => request<CanvasView>('GET', `/api/canvas?scope=${encodeURIComponent(scope)}${opts.fresh ? '&fresh=1' : ''}`),
  canvasCandidates: (q: string) => request<{ checkedAt: string; candidates: CanvasCandidate[] }>('GET', `/api/canvas/candidates?q=${encodeURIComponent(q)}`),
  canvasSaveLayout: (scope: string, baseRev: number, layout: CanvasLayoutInput) => request<ScopeLayout>('PUT', '/api/canvas/layout', { scope, baseRev, layout }),
  canvasResetLayout: (scope: string, baseRev: number) => request<ScopeLayout>('POST', '/api/canvas/layout/reset', { scope, baseRev }),
  canvasAssociate: (body: { projectId: string; sessionKey: string; role?: 'reviewer' | 'builder' | null; knownRev: number }) => request<{ association: ProjectAssociation; created: boolean; relationsRev: number }>('POST', '/api/canvas/associations', body),
  canvasUnassociate: (id: string, knownRev: number) => request<{ association: ProjectAssociation; relationsRev: number }>('POST', `/api/canvas/associations/${encodeURIComponent(id)}/remove`, { knownRev }),
  canvasLink: (body: { projectId: string; sourceKey: string; targetKey: string; kind: LinkKind; knownRev: number }) => request<{ link: CollaborationLink; created: boolean; relationsRev: number }>('POST', '/api/canvas/links', body),
  canvasUnlink: (id: string, knownRev: number) => request<{ link: CollaborationLink; relationsRev: number }>('POST', `/api/canvas/links/${encodeURIComponent(id)}/remove`, { knownRev }),
  canvasExport: () => request<CanvasExport>('GET', '/api/canvas/export'),
  canvasImport: (file: unknown) => request<{ scopes: number; associations: number; links: number; skipped: string[]; backups: string[] }>('POST', '/api/canvas/import', file),
};

export interface SessionRef {
  provider: AgentProvider;
  sessionId: string;
}

export interface AgentList {
  agents: AgentSummary[];
  checkedAt: string;
  /** absent: Claude Code is not installed, which is nothing to warn about (2026-11-26). */
  claudeLive: { ok: boolean; error?: string; absent?: boolean };
  /** The short list only: how many sessions the full list holds that this one leaves out, and the cut-off it used. */
  endedOmitted?: number;
  endedSince?: string;
}
