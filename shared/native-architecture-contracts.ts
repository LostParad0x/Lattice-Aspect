import { z } from 'zod';
import {
  AllowedBackendSchema,
  ConversationIdSchema,
  DecisionIdSchema,
  IsoTimestampSchema,
  MailboxMessageIdSchema,
  OperationIdSchema,
  OrchestrationRunIdSchema,
  PersistentAgentIdSchema,
  ProjectIdSchema,
  ReviewFindingIdSchema,
  ReviewFindingSeveritySchema,
  ReviewIdSchema,
  Sha256HexSchema,
  TaskIdSchema,
  WakeCapabilityModeSchema,
  type AllowedBackend,
  type MailboxMessageRecord,
  type ReviewFindingRecord,
  type ReviewFindingSeverity,
  type WakeCapability,
  type WakeCapabilityMode,
} from './runtime-contract-v2.js';

/**
 * Centrally owned cross-package integration contracts for WP-3 (Tracks A1, A2, B), WP-4 (Track C), and WP-5 (Track D).
 * Browser-safe pure TypeScript + Zod: NEVER import `node:*` modules here.
 * All tracks integrate against these shared interfaces; temporary stand-in adapters implement them directly.
 */
export const NATIVE_ARCH_CONTRACTS_VERSION = 1 as const;

// --- Track A1 / A2: Sanitized Native Host Status Routing Contracts ---

export const TerminalHostRoutingModeSchema = z.enum([
  'live-pty-host',
  'standby-not-wired-to-pty',
  'fallback',
  'off',
]);
export type TerminalHostRoutingMode = z.infer<typeof TerminalHostRoutingModeSchema>;

export const RuntimeHostRoutingModeSchema = z.enum([
  'live-out-of-process-host',
  'ready-out-of-process-host',
  'partial-in-process-fallback',
  'standby-out-of-process-not-wired',
  'standby-in-process-not-wired',
  'fallback',
  'off',
]);
export type RuntimeHostRoutingMode = z.infer<typeof RuntimeHostRoutingModeSchema>;

export const RuntimeHostSessionRouteReasonSchema = z.enum([
  'runtime-host',
  'explicit-local-driver',
  'runtime-host-off',
  'routing-switch-off',
  'runtime-host-unavailable',
  'phase0-host-unavailable',
  'unsupported-host-capability',
  'forked-in-process',
]);
export type RuntimeHostSessionRouteReason = z.infer<typeof RuntimeHostSessionRouteReasonSchema>;

/**
 * Strictly sanitized per-session runtime-host routing entry safe for `GET /api/native-hosts/status`:
 * NEVER includes raw paths, PIDs, pipe names, tokens, credentials, or unredacted stderr.
 */
export interface RuntimeHostSessionRouteEntry {
  readonly sessionId: string;
  readonly provider: string;
  readonly route: 'runtime-host' | 'local-driver';
  readonly inProcessFallback: boolean;
  readonly reason: RuntimeHostSessionRouteReason;
  readonly detail?: string;
}

export const NativeAuthoritativeStoreSchema = z.enum([
  'legacy-json',
  'sqlite',
  'refused-rollback',
]);
export type NativeAuthoritativeStore = z.infer<typeof NativeAuthoritativeStoreSchema>;

/**
 * Sanitized runtime-host summary safe for `GET /api/native-hosts/status`:
 * NEVER includes raw PIDs, pipe names, unredacted stderr, or credentials.
 */
export interface SanitizedRuntimeHostSummary {
  readonly connected: boolean;
  readonly inProcess: boolean;
  readonly survivesServiceRestart: boolean;
  readonly activeTurnCount: number;
  readonly uncertainCount: number;
  readonly quarantinedScopeCount: number;
  readonly fallbackReason?: string;
}

// --- Track A2: Managed Provider Execution Host Bridge Contract ---

export const ManagedRuntimeTurnStateSchema = z.enum([
  'accepted',
  'running',
  'awaiting_approval',
  'awaiting_input',
  'completed',
  'failed',
  'stopped',
  'uncertain',
]);
export type ManagedRuntimeTurnState = z.infer<typeof ManagedRuntimeTurnStateSchema>;

export interface ManagedRuntimeHostExecutionRequest {
  readonly operationId: string;
  readonly orderingScope: string;
  readonly sessionId: string;
  readonly backend: AllowedBackend;
  readonly fencingEpoch: number;
  readonly executablePath: string;
  readonly args: readonly string[];
  readonly cwd: string;
  readonly env?: Readonly<Record<string, string>>;
  readonly extraEnvAllowlist?: readonly string[];
  readonly explicitEnvOverrides?: Readonly<Record<string, string>>;
  readonly stdinInput?: string;
  readonly timeoutMs?: number;
  readonly turnToolsEnabled?: boolean;
  readonly subscriptionAuthMode?: 'subscription' | 'api_key_ref' | 'local_endpoint';
}

export interface ManagedRuntimeHostStreamEvent {
  readonly operationId: string;
  readonly seq: number;
  readonly at: string;
  readonly type: 'accepted' | 'started' | 'stdout' | 'stderr' | 'progress' | 'completed' | 'failed' | 'stopped';
  readonly payload: unknown;
}

export interface ManagedRuntimeHostExecutionResult {
  readonly operationId: string;
  readonly inputNotSubmitted?: true;
  readonly backend: AllowedBackend;
  readonly resultState: 'succeeded' | 'failed' | 'cancelled' | 'uncertain';
  readonly executionState: 'execution_ended' | 'uncertain';
  readonly resourceState: 'resources_released' | 'release_pending' | 'release_unconfirmed';
  readonly exitCode: number | null;
  readonly stdout: string;
  readonly stderr: string;
  readonly error?: string;
  readonly lastSeq: number;
}

export interface ManagedRuntimeHostExecutionHandle {
  readonly operationId: string;
  readonly backend: AllowedBackend;
  readonly result: Promise<ManagedRuntimeHostExecutionResult>;
  onEvent(listener: (event: ManagedRuntimeHostStreamEvent) => void): () => void;
  stop(reason?: string): Promise<{ readonly stopped: boolean; readonly executionEnded: boolean; readonly resourcesReleased: boolean }>;
}

// --- Track B: Strictly Additive Non-Authoritative Room Shadow Contract ---

export interface ConversationShadowSnapshot {
  readonly sourceSha256: string;
  readonly rooms: readonly unknown[];
  readonly messages: readonly unknown[];
  readonly deliveries: readonly unknown[];
  readonly nextSeq: Readonly<Record<string, number>>;
}

export interface ConversationShadowHook {
  /** Strictly additive mirror: errors are caught and logged; NEVER mutates legacy rooms.json authority. */
  mirrorState(snapshot: ConversationShadowSnapshot): Promise<{ readonly mirrored: boolean; readonly error?: string }> | { readonly mirrored: boolean; readonly error?: string };
}

// --- Track B <-> Track C: Event-Driven Wake & Mailbox Dispatch Adapters ---

export interface ConversationWakeNotice {
  readonly conversationId: string;
  readonly agentId: string;
  readonly runId?: string;
  readonly taskId?: string;
  readonly mailboxMessageId?: string;
  readonly reason: string;
  readonly createdAt: string;
}

export interface ConversationWakeBridge {
  notifyWake(notice: ConversationWakeNotice): Promise<{ readonly delivered: boolean; readonly detail?: string }>;
}

export interface WakeDispatchRequest {
  /** Recheck message identity, submission lease and run custody at the managed boundary. */
  readonly isSubmissionCurrent?: () => boolean;
  readonly message: MailboxMessageRecord;
  readonly capability: WakeCapability;
}

export interface WakeDispatchResult {
  readonly preSubmitRefusal?: boolean;
  readonly uncertain?: boolean;
  readonly outcome: 'delivered' | 'notified' | 'queued_for_pull' | 'failed';
  readonly mode: WakeCapabilityMode;
  readonly detail?: string;
}

export interface WakeDispatchAdapter {
  dispatch(request: WakeDispatchRequest): Promise<WakeDispatchResult>;
}

// --- Track C <-> Track D: Review Finding Routing & Worktree Claim Contracts ---

export const DiffAnnotationSideSchema = z.enum(['base', 'after']);
export type DiffAnnotationSide = z.infer<typeof DiffAnnotationSideSchema>;

export const DiffAnnotationStatusSchema = z.enum([
  'open',
  'resolved',
  'outdated_moved',
  'routed_agent',
  'routed_issue',
]);
export type DiffAnnotationStatus = z.infer<typeof DiffAnnotationStatusSchema>;

export const DiffAnnotationProvenanceSchema = z.object({
  originRevisionRef: z.string().trim().min(1).max(200),
  originStartLine: z.number().int().positive(),
  originEndLine: z.number().int().positive(),
  reanchoredFromRef: z.string().trim().min(1).max(200),
  reanchoredAt: IsoTimestampSchema,
}).strict();
export type DiffAnnotationProvenance = z.infer<typeof DiffAnnotationProvenanceSchema>;

export const DiffAnnotationRecordSchema = z.object({
  id: z.string().regex(/^ann_[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/, 'Expected ann_<id> identifier'),
  reviewId: ReviewIdSchema.optional(),
  findingId: ReviewFindingIdSchema.optional(),
  projectId: ProjectIdSchema,
  repositoryKey: z.string().trim().min(1),
  revisionRef: z.string().trim().min(1),
  snapshotSha: Sha256HexSchema.optional(),
  worktreeId: z.string().trim().min(1).max(200).optional(),
  filePath: z.string().trim().min(1),
  side: DiffAnnotationSideSchema,
  startLine: z.number().int().positive(),
  endLine: z.number().int().positive(),
  lineAnchorSha: Sha256HexSchema.optional(),
  provenance: DiffAnnotationProvenanceSchema.optional(),
  body: z.string().trim().min(1).max(16_000),
  authorKind: z.enum(['human', 'agent', 'system']),
  authorId: z.string().trim().min(1),
  status: DiffAnnotationStatusSchema,
  routedTarget: z.string().trim().min(1).optional(),
  createdAt: IsoTimestampSchema,
  updatedAt: IsoTimestampSchema,
}).strict();
export type DiffAnnotationRecord = z.infer<typeof DiffAnnotationRecordSchema>;

export interface ReviewFindingRouteToAgentRequest {
  readonly projectId: string;
  readonly revisionRef: string;
  readonly recipientAgentId: string;
  readonly severity: ReviewFindingSeverity;
  readonly finding: ReviewFindingRecord;
  readonly annotation?: DiffAnnotationRecord;
}

export interface ReviewFindingRouteToIssueRequest {
  readonly projectId: string;
  readonly revisionRef: string;
  readonly title: string;
  readonly severity: ReviewFindingSeverity;
  readonly finding: ReviewFindingRecord;
  readonly annotation?: DiffAnnotationRecord;
}

export interface ReviewFindingRouteResult {
  readonly routed: boolean;
  readonly targetKind: 'agent_mailbox' | 'backlog_issue';
  readonly targetRef: string;
  readonly standIn?: boolean;
}

export interface ReviewFindingRoutingAdapter {
  routeToAgent(request: ReviewFindingRouteToAgentRequest): Promise<ReviewFindingRouteResult>;
  routeToIssue(request: ReviewFindingRouteToIssueRequest): Promise<ReviewFindingRouteResult>;
}

export const WorktreePoolStateSchema = z.enum([
  'preparing',
  'prepared',
  'claimed',
  'dirty',
  'integrating',
  'refreshing',
  'archived',
  'broken',
]);
export type WorktreePoolState = z.infer<typeof WorktreePoolStateSchema>;

export interface WorktreePoolClaimRequest {
  readonly repositoryKey: string;
  readonly ownerAgentId: string;
  readonly ownerSessionId: string;
  readonly baseRef?: string;
}

export interface WorktreePoolClaimResult {
  readonly entryId: string;
  readonly worktreePath: string;
  readonly branch: string;
  readonly baseCommitSha: string;
  readonly fromPreparedPool: boolean;
}

export interface WorktreePoolClaimAdapter {
  claimWorktree(request: WorktreePoolClaimRequest): Promise<WorktreePoolClaimResult>;
  releaseWorktree(entryId: string, options?: { readonly archive?: boolean }): Promise<void>;
}

// --- Track E (WP-6): Native Headless Execution Host Foundations ---

export const HeadlessHostTransportSchema = z.enum([
  'local_pipe',
  'local_uds',
  'ssh_tunnel',
  'mtls_tcp',
  'stdio_loopback',
]);
export type HeadlessHostTransport = z.infer<typeof HeadlessHostTransportSchema>;

export const HeadlessHostPairingStatusSchema = z.enum(['pending', 'paired', 'revoked']);
export type HeadlessHostPairingStatus = z.infer<typeof HeadlessHostPairingStatusSchema>;

/** Sanitized host pairing record safe for API and UI surfaces (NEVER includes private keys or raw tokens). */
export interface HeadlessHostPairingRecord {
  readonly hostId: string;
  readonly keyFingerprint: string;
  readonly label: string;
  readonly transport: HeadlessHostTransport;
  readonly allowedRoots: readonly string[];
  readonly fencingEpoch: number;
  readonly status: HeadlessHostPairingStatus;
  readonly pairedAt?: string;
  readonly revokedAt?: string;
  readonly revocationReason?: string;
  readonly lastHeartbeatAt?: string;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface HeadlessHostCapabilities {
  readonly protocolVersion: 1;
  readonly platform: 'win32' | 'darwin' | 'linux';
  readonly providers: readonly AllowedBackend[];
  readonly supportsWorktrees: boolean;
  readonly supportsJobCustody: boolean;
  readonly allowedRoots: readonly string[];
}

export interface HeadlessHostArtifactTransferSpec {
  readonly artifactId: string;
  readonly relativePath: string;
  readonly sha256: string;
  readonly sizeBytes: number;
  readonly mediaType: string;
}

export interface HeadlessHostStatusSummary {
  readonly enabled: boolean;
  readonly active: boolean;
  readonly routing: 'local-loopback-foundation' | 'off' | 'error';
  readonly pairedCount: number;
  readonly revokedCount: number;
  readonly unreachableCount: number;
  readonly activeTokenCount: number;
  readonly remoteInfraDeployed: false;
  readonly fallbackReason?: string;
}

// --- Track F (WP-7): Ephemeral Compute Allocation Foundations ---

export const ComputeAllocationStateSchema = z.enum([
  'requested',
  'awaiting_owner_auth',
  'provisioning',
  'ready',
  'running',
  'suspended',
  'cleaning',
  'cleaned',
  'cleanup_uncertain',
]);
export type ComputeAllocationState = z.infer<typeof ComputeAllocationStateSchema>;

export const ComputeDestroyOutcomeSchema = z.enum(['destroyed', 'cleanup_uncertain']);
export type ComputeDestroyOutcome = z.infer<typeof ComputeDestroyOutcomeSchema>;

export const ComputeProviderKindSchema = z.enum(['fixture', 'docker_local', 'gcp_cloud']);
export type ComputeProviderKind = z.infer<typeof ComputeProviderKindSchema>;

export const ComputeBillingBasisSchema = z.enum([
  'standin_fixture',
  'local_host_zero_spend',
  'estimated_rate_with_hard_duration_cap',
]);
export type ComputeBillingBasis = z.infer<typeof ComputeBillingBasisSchema>;

export interface ComputeProviderCapabilities {
  readonly driverId: string;
  readonly displayName: string;
  readonly isStandIn: boolean;
  readonly providerKind?: ComputeProviderKind;
  readonly billingBasis?: ComputeBillingBasis;
  readonly supportsProviderSideHardTtl?: boolean;
  readonly supportsHardBillingCap?: boolean;
  readonly supportsSuspend: boolean;
  readonly supportsDeterministicDestroy: boolean;
  readonly supportsHeadlessColabAuth: boolean;
  readonly maxTtlSeconds: number;
  readonly executionReady?: boolean;
  readonly executionReadyReason?: string;
  readonly defaultImage?: string;
  readonly allowedImages?: readonly string[];
  readonly defaultMachineType?: string;
  readonly allowedMachineTypes?: readonly string[];
  readonly budgetCapAcknowledged?: boolean;
  readonly maxValidationBudgetUsd?: number;
  readonly notes?: string;
}

export interface ComputeCostEstimate {
  readonly driverId: string;
  readonly estimatedUsdPerHour: number;
  readonly estimatedTotalUsd: number;
  readonly available: boolean;
  readonly reason?: string;
  readonly resolvedTier?: string;
  readonly includesNonCpuEstimate?: boolean;
  readonly costUncertaintyNote?: string;
  readonly executionReady?: boolean;
  readonly executionReadyReason?: string;
  readonly budgetCapAcknowledged?: boolean;
  readonly maxValidationBudgetUsd?: number;
}

export type ComputeApprovalGatingModel = 'owner_page_single_use_ui_approval';

export interface ComputeLeaseRequest {
  readonly projectId?: string;
  readonly requestedBySessionId?: string;
  readonly driverId: string;
  readonly ownerApprovalId: string;
  readonly ttlSeconds: number;
  readonly maxDurationMs?: number;
  readonly budgetCapUsd: number;
  readonly mountAmbientVault?: boolean;
  readonly mountAmbientSsh?: boolean;
  readonly mountSecretStore?: boolean;
  /** Single-use bound proposal token issued by `previewLease()` for owner-page single-use UI approval gating (not OS-level hardware click attestation). */
  readonly approvalProposalToken?: string;
  /** Explicit allowlist of local mount paths bound to the single-use approval proposal and checked against credential/symlink guards. */
  readonly mountAllowlist?: readonly string[];
  /** Legacy alias for `mountAllowlist`; merged and validated identically. */
  readonly mounts?: readonly string[];
  /** Optional workload/runtime spec bound into the single-use approval proposal. */
  readonly spec?: Readonly<Record<string, unknown>>;
  readonly env?: Readonly<Record<string, string>>;
}

export interface ComputeJobBundleSpec {
  readonly operationId: string;
  readonly command: string;
  readonly args: readonly string[];
  readonly files: readonly { readonly relativePath: string; readonly sha256: string; readonly sizeBytes: number }[];
  readonly timeoutSeconds: number;
  readonly mountAllowlist?: readonly string[];
  readonly mounts?: readonly string[];
  readonly env?: Readonly<Record<string, string>>;
}

export interface ComputeUsageSample {
  readonly accruedUsd: number;
  readonly elapsedSeconds: number;
  readonly usdPerHour: number;
  readonly meteredAt: string;
  readonly billingBasis?: ComputeBillingBasis;
  readonly meterUncertain?: boolean;
}

export interface ComputeUsageMeteringSnapshot {
  readonly allocationId: string;
  readonly state: ComputeAllocationState;
  readonly displayState: string;
  readonly budgetCapUsd: number;
  readonly accruedUsd: number;
  readonly remainingUsd: number;
  readonly utilizationRatio: number;
  readonly elapsedSeconds: number;
  readonly remainingTtlSeconds: number;
  readonly estimatedUsdPerHour: number;
  readonly budgetExceeded: boolean;
  readonly timeLimitExceeded: boolean;
  readonly meteredAt: string;
  readonly highWaterUsd?: number;
  readonly lastMeteredAt?: string;
  readonly meterUncertain?: boolean;
  readonly billingBasis?: ComputeBillingBasis;
}

export interface ComputeLeasePreview {
  readonly driverId: string;
  readonly displayName: string;
  readonly isStandIn: boolean;
  readonly providerKind?: ComputeProviderKind;
  readonly billingBasis?: ComputeBillingBasis;
  readonly supportsProviderSideHardTtl?: boolean;
  readonly supportsHardBillingCap?: boolean;
  readonly projectId?: string;
  readonly ttlSeconds: number;
  readonly maxDurationMs: number;
  readonly budgetCapUsd: number;
  readonly estimatedUsdPerHour: number;
  readonly estimatedTotalUsd: number;
  readonly resolvedTier?: string;
  readonly includesNonCpuEstimate?: boolean;
  readonly costUncertaintyNote?: string;
  readonly available: boolean;
  readonly reason?: string;
  readonly executionReady?: boolean;
  readonly executionReadyReason?: string;
  readonly defaultImage?: string;
  readonly allowedImages?: readonly string[];
  readonly defaultMachineType?: string;
  readonly allowedMachineTypes?: readonly string[];
  readonly budgetCapAcknowledged?: boolean;
  readonly maxValidationBudgetUsd?: number;
  readonly ambientCredentialsMounted: 0;
  readonly mountAllowlist: readonly string[];
  readonly spec?: Readonly<Record<string, unknown>>;
  /** Truthfully declares owner-page single-use UI approval gating (not OS-level hardware click attestation). */
  readonly approvalGatingModel: ComputeApprovalGatingModel;
  readonly ownerPageApprovalRequired: true;
  readonly approvalProposalToken?: string;
  readonly approvalProposalExpiresAt?: string;
}

export const ComputeConsumerKindSchema = z.enum(['creative-studio', 'local-ai-cockpit']);
export type ComputeConsumerKind = z.infer<typeof ComputeConsumerKindSchema>;

export interface ComputePickerOption {
  readonly targetId: string;
  readonly kind: 'local' | 'ephemeral-compute';
  readonly driverId?: string;
  readonly displayName: string;
  readonly isStandIn: boolean;
  readonly providerKind?: ComputeProviderKind;
  readonly billingBasis?: ComputeBillingBasis;
  readonly supportsProviderSideHardTtl?: boolean;
  readonly supportsHardBillingCap?: boolean;
  readonly available: boolean;
  readonly maxTtlSeconds?: number;
  readonly estimatedUsdPerHour?: number;
  readonly reason?: string;
  readonly executionReady?: boolean;
  readonly executionReadyReason?: string;
  readonly defaultImage?: string;
  readonly allowedImages?: readonly string[];
  readonly defaultMachineType?: string;
  readonly allowedMachineTypes?: readonly string[];
  readonly budgetCapAcknowledged?: boolean;
  readonly maxValidationBudgetUsd?: number;
}

export interface ComputeResourceIdentity {
  readonly providerKind?: string;
  readonly externalInstanceRef: string;
  readonly allocationId: string;
  readonly projectId?: string;
  readonly zone?: string;
  readonly instanceName?: string;
  readonly bindingId?: string;
  readonly numericInstanceId?: string;
  readonly createOperationName?: string;
  readonly createRequestId?: string;
  readonly verifiedAt?: string;
}

export interface ComputeAllocationLookupMatch {
  readonly externalInstanceRef: string;
  readonly state?: string;
  readonly instanceId?: string;
}

export type ComputeAllocationLookupResult =
  | {
      readonly found: boolean;
      readonly externalInstanceRef?: string;
      readonly state?: string;
      readonly allocation?: ComputeAllocationLookupMatch | null;
      readonly resourceIdentity?: ComputeResourceIdentity;
      readonly identityConflict?: boolean;
      readonly verifiedByCreateOperation?: boolean;
      readonly conclusiveAbsent?: boolean;
      readonly pendingCreate?: boolean;
      readonly error?: string;
    }
  | {
      readonly found?: undefined;
      readonly externalInstanceRef: string;
      readonly state?: string;
      readonly allocation?: ComputeAllocationLookupMatch | null;
      readonly resourceIdentity?: ComputeResourceIdentity;
      readonly identityConflict?: boolean;
      readonly verifiedByCreateOperation?: boolean;
      readonly conclusiveAbsent?: boolean;
      readonly pendingCreate?: boolean;
      readonly error?: string;
    };

export interface ComputeAllocationProvider {
  discoverCapabilities(): Promise<ComputeProviderCapabilities> | ComputeProviderCapabilities;
  estimateCostAndAvailability(
    spec: Pick<ComputeLeaseRequest, 'driverId' | 'ttlSeconds' | 'budgetCapUsd'> & {
      readonly spec?: Readonly<Record<string, unknown>>;
    },
  ): Promise<ComputeCostEstimate> | ComputeCostEstimate;
  provision(
    allocationId: string,
    spec: ComputeLeaseRequest,
  ): Promise<{ readonly externalInstanceRef: string; readonly resourceIdentity?: ComputeResourceIdentity }>;
  prepareProvisionIdentity?(allocationId: string, spec: ComputeLeaseRequest): ComputeResourceIdentity | undefined;
  getPendingResourceIdentity?(allocationId: string): ComputeResourceIdentity | undefined;
  rehydrateResourceIdentity?(identity: ComputeResourceIdentity): void;
  submitJob(
    externalInstanceRef: string,
    bundle: ComputeJobBundleSpec,
    options?: { readonly signal?: AbortSignal },
  ): Promise<{ readonly exitCode: number; readonly summary: string }>;
  cancelJob?(
    externalInstanceRef: string,
    operationId: string,
    reason?: string,
  ): Promise<{ readonly cancelled: boolean; readonly allocationReusable?: boolean; readonly detail?: string }>;
  findAllocationById?(
    allocationId: string,
    options?: {
      readonly expectedIdentity?: ComputeResourceIdentity;
      readonly allowLostCreateRecovery?: boolean;
    },
  ): Promise<ComputeAllocationLookupResult | undefined>
    | ComputeAllocationLookupResult
    | undefined;
  collectArtifacts(externalInstanceRef: string, operationId: string): Promise<readonly { readonly relativePath: string; readonly contentBase64: string; readonly sha256: string; readonly mediaType: string }[]>;
  meterUsage?(externalInstanceRef: string): Promise<ComputeUsageSample> | ComputeUsageSample;
  suspend?(externalInstanceRef: string): Promise<{ readonly suspended: boolean }>;
  destroy(externalInstanceRef: string): Promise<{ readonly outcome: ComputeDestroyOutcome; readonly detail?: string }>;
}

export interface ComputeAllocationSummaryItem {
  readonly id: string;
  readonly projectId?: string;
  readonly driverId: string;
  readonly state: ComputeAllocationState;
  readonly ttlSeconds: number;
  readonly budgetCapUsd: number;
  readonly ambientCredentialsMounted: 0;
  readonly expiresAt: string;
  readonly updatedAt: string;
}

export interface ComputeStatusSummary {
  readonly enabled: boolean;
  readonly active: boolean;
  readonly routing: 'fixture-foundation' | 'off' | 'error';
  readonly registeredDrivers: readonly string[];
  readonly activeCount: number;
  readonly cleanupUncertainCount: number;
  readonly totalCount: number;
  readonly remoteInfraDeployed: false;
  readonly fallbackReason?: string;
}

// --- Track G (WP-8): Native Workspace Overview & Orion Condition 1 Track Matrix ---

export const NativeArchitectureTrackIdSchema = z.enum([
  'A1-process',
  'A1-terminal',
  'A1-fswatch',
  'A2-provider-v3',
  'provider-broker',
  'A2-runtime-host',
  'B-rooms-shadow',
  'agent-registry-read',
  'agents-sqlite',
  'rooms-sqlite',
  'rooms-compare',
  'C-orchestration',
  'D-worktree-pool',
  'E-headless-host',
  'F-compute',
  'G-workspace-ux',
]);
export type NativeArchitectureTrackId = z.infer<typeof NativeArchitectureTrackIdSchema>;

export const NativeTrackRolloutStateSchema = z.enum([
  'live-in-v2',
  'live-behind-switch',
  'ready',
  'built-not-live',
  'fallback',
  'error',
  'off',
]);
export type NativeTrackRolloutState = z.infer<typeof NativeTrackRolloutStateSchema>;

export interface NativeTrackRow {
  readonly id: NativeArchitectureTrackId;
  readonly label: string;
  readonly wp: string;
  readonly state: NativeTrackRolloutState;
  readonly switchName?: string;
  readonly summary: string;
  readonly detail?: string;
  readonly survivalNote?: string;
}

export interface NativeShadowDriftOverview {
  readonly agentImportCompleted?: boolean;
  readonly agentImportInProgress?: boolean;
  readonly agentImportProcessedSessions?: number;
  readonly agentImportTotalSessions?: number;
  readonly agentImportStatus?: 'idle' | 'running' | 'deferred' | 'completed' | 'skipped' | 'error';
  readonly agentDriftChecked?: boolean;
  readonly agentDriftEquivalent?: boolean;
  readonly agentDriftCount?: number;
  readonly agentDriftAgeMs?: number;
  readonly roomsDriftChecked?: boolean;
  readonly roomsDriftEquivalent?: boolean;
  readonly roomsDriftCount?: number;
  readonly roomsDriftAgeMs?: number;
}

/** Strictly sanitized workspace overview payload (zero raw PIDs, pipes, tokens, credentials, or stderr). */
export interface NativeWorkspaceOverviewSnapshot {
  readonly capturedAt: string;
  readonly channel: 'v1' | 'v2';
  readonly authoritativeStore: NativeAuthoritativeStore;
  readonly tracks: readonly NativeTrackRow[];
  readonly shadowDrift?: NativeShadowDriftOverview;
  readonly teammates: readonly {
    readonly id: string;
    readonly agentId?: string;
    readonly managedSessionId?: string;
    readonly legacyAgentIds?: readonly string[];
    readonly title: string;
    readonly provider: string;
    readonly projectId?: string;
    readonly projectName?: string;
    readonly execution: string;
    readonly confinement?: string;
    readonly trustLevel?: string;
    readonly role?: string;
    readonly lifecycle?: string;
    readonly hue?: number;
    readonly worktree?: string;
    readonly viaProviderV3: boolean;
  }[];
  readonly terminals: readonly {
    readonly id: string;
    readonly cwdRel: string;
    readonly live: boolean;
    readonly endedReason?: string;
    readonly hosted: boolean;
  }[];
  readonly orchestration: {
    readonly enabled: boolean;
    readonly runs: number;
    readonly activeTasks: number;
    readonly blockedTasks: number;
    readonly pendingMail: number;
    readonly uncertainDispatches: number;
    readonly decisions: number;
    readonly openBlockingFindings: number;
    readonly items: readonly { readonly id: string; readonly title: string; readonly status: string; readonly updatedAt: string }[];
    readonly recentDecisions: readonly { readonly id: string; readonly scope: string; readonly revisionRef: string; readonly authority: string; readonly waivedCount: number; readonly decisionText: string; readonly createdAt: string }[];
  };
  readonly worktrees: {
    readonly enabled: boolean;
    readonly prepared: number;
    readonly claimed: number;
    readonly dirty: number;
    readonly archived: number;
    readonly broken: number;
    readonly openAnnotations: number;
    readonly outdatedAnnotations: number;
    readonly provenanceEnabled?: boolean;
    readonly entries: readonly { readonly id: string; readonly repositoryKey: string; readonly branch: string; readonly poolState: string; readonly ownerAgentId?: string; readonly updatedAt: string }[];
    readonly annotations: readonly { readonly id: string; readonly filePath: string; readonly startLine: number; readonly endLine: number; readonly revisionRef: string; readonly status: string; readonly bodyPreview: string; readonly routedTarget?: string }[];
  };
  readonly hosts: {
    readonly enabled: boolean;
    readonly items: readonly HeadlessHostPairingRecord[];
    readonly remoteInfraDeployed: false;
  };
  readonly compute: {
    readonly enabled: boolean;
    readonly providers: readonly ComputeProviderCapabilities[];
    readonly allocations: readonly ComputeAllocationSummaryItem[];
    readonly cleanupUncertainCount: number;
    readonly remoteInfraDeployed: false;
  };
}

// Re-export key schema validators used across tracks for convenience.
export {
  AllowedBackendSchema,
  ConversationIdSchema,
  DecisionIdSchema,
  IsoTimestampSchema,
  MailboxMessageIdSchema,
  OperationIdSchema,
  OrchestrationRunIdSchema,
  PersistentAgentIdSchema,
  ProjectIdSchema,
  ReviewFindingIdSchema,
  ReviewFindingSeveritySchema,
  ReviewIdSchema,
  Sha256HexSchema,
  TaskIdSchema,
  WakeCapabilityModeSchema,
};
