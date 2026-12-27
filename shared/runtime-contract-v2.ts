import { z } from 'zod';

/**
 * Single schema authority for Lattice Aspect native runtime architecture v2 (`WP-1`).
 * Browser-safe pure TypeScript + Zod contracts: never import `node:*` modules here.
 */
export const RUNTIME_CONTRACT_V2_VERSION = 1 as const;

export const ALLOWED_BACKENDS = ['claude', 'codex', 'antigravity', 'grok', 'opencode', 'local'] as const;
export const AllowedBackendSchema = z.enum(ALLOWED_BACKENDS);
export type AllowedBackend = z.infer<typeof AllowedBackendSchema>;

/** Strictly reserved for read-only historical/legacy import metadata only; never valid for live execution. */
export const HISTORICAL_IMPORTED_BACKENDS = ['claude', 'codex', 'antigravity', 'grok', 'opencode', 'local', 'cursor_removed'] as const;
export const HistoricalImportedBackendSchema = z.enum(HISTORICAL_IMPORTED_BACKENDS);
export type HistoricalImportedBackend = z.infer<typeof HistoricalImportedBackendSchema>;

export function isAllowedBackend(value: unknown): value is AllowedBackend {
  return typeof value === 'string' && (ALLOWED_BACKENDS as readonly string[]).includes(value);
}

export function assertAllowedBackend(value: unknown, context = 'provider'): AllowedBackend {
  const parsed = AllowedBackendSchema.safeParse(value);
  if (!parsed.success) {
    throw new Error(`Unsupported or retired ${context}: ${String(value)}`);
  }
  return parsed.data;
}

const prefixedId = (prefix: string) => z.string().regex(new RegExp(`^${prefix}_[A-Za-z0-9][A-Za-z0-9._-]{0,127}$`), `Expected ${prefix}_<id> identifier`);

export const IsoTimestampSchema = z.string().datetime({ offset: true });
export const Sha256HexSchema = z.string().regex(/^[a-f0-9]{64}$/, 'Expected lowercase 64-char sha256 hex digest');
export const AgentHandleSchema = z.string().regex(/^[a-z][a-z0-9-]{0,23}$/, 'Expected lowercase teammate handle (1-24 chars)');
export const SupportStateSchema = z.enum(['documented', 'fixture-tested', 'live-verified', 'unsupported', 'unavailable']);
export type SupportStateV2 = z.infer<typeof SupportStateSchema>;

export const PersonIdSchema = z.string().trim().min(1).max(128);
export const PersistentAgentIdSchema = prefixedId('agent');
export const TeamIdSchema = prefixedId('team');
export const ProjectIdSchema = prefixedId('proj');
export const RepositoryIdSchema = prefixedId('repo');
export const ExecutionHostIdSchema = prefixedId('host');
export const ProviderAccountIdSchema = prefixedId('acct');
export const ConversationIdSchema = prefixedId('conv');
export const ConversationThreadIdSchema = prefixedId('thread');
export const ConversationMessageIdSchema = prefixedId('msg');
export const TurnReservationIdSchema = prefixedId('res');
export const TaskIdSchema = prefixedId('task');
export const OrchestrationRunIdSchema = prefixedId('run');
export const DispatchIdSchema = prefixedId('disp');
export const TemporaryWorkerIdSchema = prefixedId('worker');
export const ReviewIdSchema = prefixedId('rev');
export const ReviewFindingIdSchema = prefixedId('find');
export const DecisionIdSchema = prefixedId('dec');
export const ArtifactIdSchema = z.union([prefixedId('art'), z.string().regex(/^sha256:[a-f0-9]{64}$/)]);
export const EventIdSchema = prefixedId('evt');
export const PermissionIdSchema = prefixedId('perm');
export const ExecutionSessionIdSchema = prefixedId('exec');
export const WorkspaceIdSchema = prefixedId('ws');
export const WorktreeIdSchema = prefixedId('wt');
export const ComputeAllocationIdSchema = prefixedId('alloc');
export const MailboxMessageIdSchema = prefixedId('mail');
export const ProviderSessionIdSchema = z.string().trim().min(1).max(256);
export const OperationIdSchema = z.string().trim().min(1).max(128);

export const AgentTrustTierSchema = z.enum(['standard', 'restricted', 'trusted']);
export type AgentTrustTier = z.infer<typeof AgentTrustTierSchema>;

export const AgentStatusSchema = z.enum(['active', 'paused', 'archived', 'tombstoned']);
export type AgentStatus = z.infer<typeof AgentStatusSchema>;

export const AgentRoleKindSchema = z.enum(['review', 'edit', 'test', 'coordinate']);
export type AgentRoleKind = z.infer<typeof AgentRoleKindSchema>;

export const AgentRoleDefaultsSchema = z.object({
  role: AgentRoleKindSchema,
  policy: z.enum(['review', 'workspace']),
  access: z.enum(['standard', 'restricted']).optional(),
  network: z.enum(['off', 'ask', 'on']).default('off'),
  approvals: z.enum(['ask', 'scoped', 'trusted']).optional(),
  domains: z.array(z.string().min(1)).optional(),
  tools: z.array(z.enum(['node', 'git'])).optional(),
  grants: z.array(z.string().min(1)).optional(),
  mcp: z.array(z.string().min(1)).optional(),
  mcpRead: z.array(z.string().min(1)).optional(),
  model: z.string().min(1).optional(),
  effort: z.string().min(1).optional(),
}).strict();
export type AgentRoleDefaults = z.infer<typeof AgentRoleDefaultsSchema>;

export const EffectivePolicySchema = z.object({
  requested: z.enum(['review', 'workspace']),
  version: z.string().min(1),
  runtime: z.record(z.string(), z.unknown()),
  enforcement: z.array(z.string()),
  limitations: z.array(z.string()),
  observedAt: IsoTimestampSchema,
  verified: SupportStateSchema,
}).strict();
export type EffectivePolicyV2 = z.infer<typeof EffectivePolicySchema>;

// --- 1..7 Durable Identities ---

export const HumanUserSchema = z.object({
  id: PersonIdSchema,
  displayName: z.string().trim().min(1).max(120),
  kind: z.enum(['owner', 'collaborator']),
  publicKeyEd25519: z.string().min(1).optional(),
  createdAt: IsoTimestampSchema,
  updatedAt: IsoTimestampSchema,
}).strict();
export type HumanUserRecord = z.infer<typeof HumanUserSchema>;

export const PersistentAgentSchema = z.object({
  id: PersistentAgentIdSchema,
  handle: AgentHandleSchema,
  displayName: z.string().trim().min(1).max(80),
  hue: z.number().int().min(0).max(359),
  persona: z.string().max(32_000),
  roleDefaults: AgentRoleDefaultsSchema,
  trustTier: AgentTrustTierSchema,
  preferredProvider: AllowedBackendSchema,
  preferredAccountId: ProviderAccountIdSchema.optional(),
  preferredHostId: ExecutionHostIdSchema.optional(),
  status: AgentStatusSchema,
  configVersion: z.number().int().positive(),
  createdAt: IsoTimestampSchema,
  updatedAt: IsoTimestampSchema,
  archivedAt: IsoTimestampSchema.optional(),
  tombstonedAt: IsoTimestampSchema.optional(),
}).strict();
export type PersistentAgent = z.infer<typeof PersistentAgentSchema>;

export const TeamRecordSchema = z.object({
  id: TeamIdSchema,
  projectId: ProjectIdSchema.optional(),
  name: z.string().trim().min(1).max(120),
  memberAgentIds: z.array(PersistentAgentIdSchema),
  coordinatorAgentId: PersistentAgentIdSchema.optional(),
  createdAt: IsoTimestampSchema,
  updatedAt: IsoTimestampSchema,
}).strict();
export type TeamRecord = z.infer<typeof TeamRecordSchema>;

export const ProjectRecordSchema = z.object({
  id: ProjectIdSchema,
  name: z.string().trim().min(1).max(120),
  rootPath: z.string().min(1).optional(),
  vaultScopePath: z.string().min(1).optional(),
  sharedProjectId: z.string().min(1).optional(),
  status: z.enum(['active', 'archived']),
  createdAt: IsoTimestampSchema,
  updatedAt: IsoTimestampSchema,
}).strict();
export type ProjectRecord = z.infer<typeof ProjectRecordSchema>;

export const RepositoryRecordSchema = z.object({
  id: RepositoryIdSchema,
  projectId: ProjectIdSchema,
  hostId: ExecutionHostIdSchema,
  rootPath: z.string().min(1),
  defaultBranch: z.string().min(1),
  vcs: z.literal('git'),
  createdAt: IsoTimestampSchema,
  updatedAt: IsoTimestampSchema,
}).strict();
export type RepositoryRecord = z.infer<typeof RepositoryRecordSchema>;

export const ExecutionHostCapabilitiesSchema = z.object({
  protocolVersion: z.literal(1),
  platform: z.enum(['win32', 'darwin', 'linux']),
  providers: z.array(AllowedBackendSchema).min(1),
  supportsWorktrees: z.boolean(),
  supportsJobCustody: z.boolean(),
  allowedRoots: z.array(z.string().min(1)).min(1),
}).strict();
export type ExecutionHostCapabilities = z.infer<typeof ExecutionHostCapabilitiesSchema>;

export const ExecutionHostRecordSchema = z.object({
  id: ExecutionHostIdSchema,
  name: z.string().trim().min(1).max(120),
  transport: z.enum(['local_pipe', 'local_uds', 'ssh_tunnel', 'mtls_tcp']),
  endpoint: z.string().min(1),
  status: z.enum(['online', 'offline', 'degraded', 'revoked']),
  capabilities: ExecutionHostCapabilitiesSchema,
  lastSeenAt: IsoTimestampSchema.optional(),
  createdAt: IsoTimestampSchema,
  updatedAt: IsoTimestampSchema,
}).strict();
export type ExecutionHostRecord = z.infer<typeof ExecutionHostRecordSchema>;

export const ProviderAccountRecordSchema = z.object({
  id: ProviderAccountIdSchema,
  provider: AllowedBackendSchema,
  label: z.string().trim().min(1).max(120),
  accountKey: z.string().min(1),
  authOrigin: z.enum(['subscription', 'api_key_ref', 'local_endpoint']),
  status: z.enum(['ready', 'needs_reauth', 'disabled']),
  createdAt: IsoTimestampSchema,
  updatedAt: IsoTimestampSchema,
}).strict();
export type ProviderAccountRecord = z.infer<typeof ProviderAccountRecordSchema>;

// --- 8..19 Durable Historical Records ---

export const ConversationSchema = z.object({
  id: ConversationIdSchema,
  projectId: ProjectIdSchema.optional(),
  teamId: TeamIdSchema.optional(),
  kind: z.enum(['direct', 'room', 'shared_room']),
  title: z.string().trim().min(1).max(200),
  participantAgentIds: z.array(PersistentAgentIdSchema),
  openFloor: z.boolean(),
  revision: z.number().int().nonnegative(),
  stoppedThroughSeq: z.number().int().nonnegative(),
  lastSeq: z.number().int().nonnegative(),
  createdAt: IsoTimestampSchema,
  updatedAt: IsoTimestampSchema,
}).strict();
export type ConversationRecord = z.infer<typeof ConversationSchema>;

export const ConversationThreadSchema = z.object({
  id: ConversationThreadIdSchema,
  conversationId: ConversationIdSchema,
  parentMessageSeq: z.number().int().positive().optional(),
  title: z.string().trim().min(1).max(200).optional(),
  status: z.enum(['open', 'resolved', 'archived']),
  createdAt: IsoTimestampSchema,
  updatedAt: IsoTimestampSchema,
}).strict();
export type ConversationThreadRecord = z.infer<typeof ConversationThreadSchema>;

export const ConversationMessageSchema = z.object({
  id: ConversationMessageIdSchema,
  conversationId: ConversationIdSchema,
  threadId: ConversationThreadIdSchema.optional(),
  seq: z.number().int().positive(),
  authorKind: z.enum(['human', 'agent', 'system']),
  authorId: z.string().min(1),
  body: z.string(),
  mentionedAgentIds: z.array(PersistentAgentIdSchema),
  replyToSeq: z.number().int().positive().optional(),
  operationId: OperationIdSchema.optional(),
  createdAt: IsoTimestampSchema,
}).strict();
export type ConversationMessageRecord = z.infer<typeof ConversationMessageSchema>;

export const TurnReservationSchema = z.object({
  id: TurnReservationIdSchema,
  conversationId: ConversationIdSchema,
  threadId: ConversationThreadIdSchema.optional(),
  agentId: PersistentAgentIdSchema,
  operationId: OperationIdSchema,
  conversationRevision: z.number().int().nonnegative(),
  triggerSeq: z.number().int().nonnegative(),
  hopDepth: z.number().int().nonnegative(),
  seenChain: z.array(PersistentAgentIdSchema),
  state: z.enum(['reserved', 'dispatched', 'settled', 'cancelled', 'superseded']),
  createdAt: IsoTimestampSchema,
  updatedAt: IsoTimestampSchema,
}).strict();
export type TurnReservationRecord = z.infer<typeof TurnReservationSchema>;

export const OrchestrationRunSchema = z.object({
  id: OrchestrationRunIdSchema,
  projectId: ProjectIdSchema.optional(),
  conversationId: ConversationIdSchema.optional(),
  coordinatorAgentId: PersistentAgentIdSchema.optional(),
  title: z.string().trim().min(1).max(200),
  status: z.enum(['pending', 'running', 'paused', 'completed', 'failed', 'cancelled']),
  createdAt: IsoTimestampSchema,
  updatedAt: IsoTimestampSchema,
  endedAt: IsoTimestampSchema.optional(),
}).strict();
export type OrchestrationRunRecord = z.infer<typeof OrchestrationRunSchema>;

export const TaskRecordSchema = z.object({
  id: TaskIdSchema,
  runId: OrchestrationRunIdSchema,
  projectId: ProjectIdSchema.optional(),
  assignedAgentId: PersistentAgentIdSchema.optional(),
  title: z.string().trim().min(1).max(240),
  description: z.string(),
  dependsOnTaskIds: z.array(TaskIdSchema),
  acceptanceCriteria: z.array(z.string().min(1)),
  status: z.enum(['pending', 'blocked', 'ready', 'in_progress', 'in_review', 'completed', 'failed', 'cancelled']),
  createdAt: IsoTimestampSchema,
  updatedAt: IsoTimestampSchema,
  completedAt: IsoTimestampSchema.optional(),
}).strict();
export type TaskRecord = z.infer<typeof TaskRecordSchema>;

export const DispatchRecordV2Schema = z.object({
  id: DispatchIdSchema,
  runId: OrchestrationRunIdSchema.optional(),
  taskId: TaskIdSchema.optional(),
  agentId: PersistentAgentIdSchema,
  executionSessionId: ExecutionSessionIdSchema,
  operationId: OperationIdSchema,
  attempt: z.number().int().positive(),
  resultState: z.enum(['pending', 'succeeded', 'failed', 'cancelled']),
  executionState: z.enum(['pending', 'running', 'execution_ended', 'uncertain']),
  resourceState: z.enum(['held', 'releasing', 'resources_released', 'release_pending', 'release_unconfirmed']),
  summary: z.string().optional(),
  error: z.string().optional(),
  createdAt: IsoTimestampSchema,
  updatedAt: IsoTimestampSchema,
}).strict();
export type DispatchRecordV2 = z.infer<typeof DispatchRecordV2Schema>;

export const TemporaryWorkerRecordSchema = z.object({
  id: TemporaryWorkerIdSchema,
  parentDispatchId: DispatchIdSchema.optional(),
  executionSessionId: ExecutionSessionIdSchema,
  hostId: ExecutionHostIdSchema,
  worktreeId: WorktreeIdSchema.optional(),
  purpose: z.string().trim().min(1).max(240),
  ttlSeconds: z.number().int().positive(),
  state: z.enum(['starting', 'running', 'completed', 'failed', 'terminated', 'release_unconfirmed']),
  createdAt: IsoTimestampSchema,
  expiresAt: IsoTimestampSchema,
  endedAt: IsoTimestampSchema.optional(),
}).strict();
export type TemporaryWorkerRecord = z.infer<typeof TemporaryWorkerRecordSchema>;

export const ReviewFindingSeveritySchema = z.enum(['blocking_defect', 'advisory', 'follow_up_task']);
export type ReviewFindingSeverity = z.infer<typeof ReviewFindingSeveritySchema>;

export const ReviewRecordSchema = z.object({
  id: ReviewIdSchema,
  projectId: ProjectIdSchema,
  taskId: TaskIdSchema.optional(),
  reviewerAgentId: PersistentAgentIdSchema,
  targetRef: z.string().min(1),
  snapshotSha: Sha256HexSchema.optional(),
  artifactIds: z.array(ArtifactIdSchema),
  acceptanceCriteriaSnapshot: z.array(z.string().min(1)),
  verdict: z.enum(['pending', 'approved', 'changes_requested', 'blocked']),
  createdAt: IsoTimestampSchema,
  updatedAt: IsoTimestampSchema,
}).strict();
export type ReviewRecord = z.infer<typeof ReviewRecordSchema>;

export const ReviewFindingSchema = z.object({
  id: ReviewFindingIdSchema,
  reviewId: ReviewIdSchema,
  severity: ReviewFindingSeveritySchema,
  criterionRef: z.string().min(1),
  summary: z.string().trim().min(1).max(1000),
  evidence: z.string().min(1),
  fileRange: z.object({ path: z.string().min(1), startLine: z.number().int().positive(), endLine: z.number().int().positive() }).strict().optional(),
  status: z.enum(['open', 'fixed', 'waived', 'spawned_issue']),
  spawnedTaskId: TaskIdSchema.optional(),
  createdAt: IsoTimestampSchema,
  updatedAt: IsoTimestampSchema,
}).strict();
export type ReviewFindingRecord = z.infer<typeof ReviewFindingSchema>;

export const ProjectDecisionSchema = z.object({
  id: DecisionIdSchema,
  projectId: ProjectIdSchema,
  scope: z.enum(['project', 'workstream', 'task', 'artifact']),
  targetIds: z.array(z.string().min(1)).min(1),
  revisionRef: z.string().min(1),
  decisionText: z.string().trim().min(1),
  acceptedRisks: z.array(z.string()),
  waivedFindingIds: z.array(ReviewFindingIdSchema),
  reopenConditions: z.array(z.string()),
  authorId: z.string().min(1),
  authority: z.enum(['human_owner', 'delegated_authority']),
  supersedesId: DecisionIdSchema.optional(),
  signature: z.string().min(1).optional(),
  createdAt: IsoTimestampSchema,
}).strict();
export type ProjectDecisionRecord = z.infer<typeof ProjectDecisionSchema>;

export const ArtifactRecordSchema = z.object({
  id: ArtifactIdSchema,
  projectId: ProjectIdSchema.optional(),
  runId: OrchestrationRunIdSchema.optional(),
  taskId: TaskIdSchema.optional(),
  producerSessionId: ExecutionSessionIdSchema.optional(),
  kind: z.enum(['diff_snapshot', 'log_spool', 'report', 'bundle', 'media', 'binary']),
  sha256: Sha256HexSchema,
  sizeBytes: z.number().int().nonnegative(),
  mediaType: z.string().min(1),
  relativePath: z.string().min(1),
  createdAt: IsoTimestampSchema,
}).strict();
export type ArtifactRecord = z.infer<typeof ArtifactRecordSchema>;

export const DomainEventRecordSchema = z.object({
  id: EventIdSchema,
  streamKey: z.string().min(1),
  seq: z.number().int().positive(),
  eventType: z.string().min(1),
  actorKind: z.enum(['human', 'agent', 'host', 'system']),
  actorId: z.string().min(1),
  operationId: OperationIdSchema.optional(),
  payloadJson: z.string(),
  createdAt: IsoTimestampSchema,
}).strict();
export type DomainEventRecord = z.infer<typeof DomainEventRecordSchema>;

export const PermissionGrantSchema = z.object({
  id: PermissionIdSchema,
  agentId: PersistentAgentIdSchema,
  projectId: ProjectIdSchema.optional(),
  grantScope: z.enum(['vault_read', 'vault_write', 'worktree_write', 'mcp_tool', 'network_domain', 'compute_lease']),
  resourcePattern: z.string().min(1),
  authority: z.enum(['human_owner', 'delegated_authority']),
  fencingEpoch: z.number().int().nonnegative(),
  revokedAt: IsoTimestampSchema.optional(),
  expiresAt: IsoTimestampSchema.optional(),
  createdAt: IsoTimestampSchema,
}).strict();
export type PermissionGrantRecord = z.infer<typeof PermissionGrantSchema>;

// --- 20..22 Renewable Runtime Handles ---

export const ExecutionModeSchema = z.enum(['structured_turn', 'terminal_tui', 'view_attach', 'history_import', 'new_provider_session']);
export type ExecutionMode = z.infer<typeof ExecutionModeSchema>;

export const ExecutionCustodyStateSchema = z.enum(['idle', 'reserved', 'owned', 'cleanup_pending', 'released', 'uncertain']);
export type ExecutionCustodyState = z.infer<typeof ExecutionCustodyStateSchema>;

export const ExecutionSessionStateSchema = z.enum(['idle', 'starting', 'running', 'awaiting_input', 'awaiting_approval', 'stopping', 'stopped', 'failed']);
export type ExecutionSessionStateV2 = z.infer<typeof ExecutionSessionStateSchema>;

export const ExecutionSessionSchema = z.object({
  id: ExecutionSessionIdSchema,
  agentId: PersistentAgentIdSchema,
  projectId: ProjectIdSchema.optional(),
  hostId: ExecutionHostIdSchema,
  worktreeId: WorktreeIdSchema.optional(),
  cwd: z.string().min(1),
  provider: AllowedBackendSchema,
  providerSessionId: ProviderSessionIdSchema.optional(),
  mode: ExecutionModeSchema,
  access: z.enum(['read', 'write']),
  fencingEpoch: z.number().int().nonnegative(),
  custodyState: ExecutionCustodyStateSchema,
  state: ExecutionSessionStateSchema,
  budgetCapUsd: z.number().nonnegative().optional(),
  agentConfigVersion: z.number().int().positive(),
  conversationId: ConversationIdSchema.optional(),
  threadId: ConversationThreadIdSchema.optional(),
  contextScopeHash: Sha256HexSchema,
  createdAt: IsoTimestampSchema,
  updatedAt: IsoTimestampSchema,
  endedAt: IsoTimestampSchema.optional(),
}).strict();
export type ExecutionSessionRecord = z.infer<typeof ExecutionSessionSchema>;

export const WorkspaceRecordSchema = z.object({
  id: WorkspaceIdSchema,
  projectId: ProjectIdSchema.optional(),
  title: z.string().trim().min(1).max(120),
  arrangementKey: z.string().min(1),
  /** Spatial workspace arrangements organize UI panels only and never confer execution or trust permissions. */
  permissionAuthority: z.literal(false),
  createdAt: IsoTimestampSchema,
  updatedAt: IsoTimestampSchema,
}).strict();
export type WorkspaceRecord = z.infer<typeof WorkspaceRecordSchema>;

export const WorktreeRecordSchema = z.object({
  id: WorktreeIdSchema,
  repositoryId: RepositoryIdSchema,
  hostId: ExecutionHostIdSchema,
  path: z.string().min(1),
  branch: z.string().min(1),
  baseCommitSha: z.string().regex(/^[a-f0-9]{7,64}$/),
  poolState: z.enum(['prepared', 'claimed', 'dirty', 'integrating', 'archived']),
  writerSessionId: ExecutionSessionIdSchema.optional(),
  createdAt: IsoTimestampSchema,
  updatedAt: IsoTimestampSchema,
}).strict();
export type WorktreeRecord = z.infer<typeof WorktreeRecordSchema>;

// --- 23..24 External & Ephemeral ---

export const ProviderSessionRecordSchema = z.object({
  provider: AllowedBackendSchema,
  providerSessionId: ProviderSessionIdSchema,
  agentId: PersistentAgentIdSchema,
  executionSessionId: ExecutionSessionIdSchema,
  resumable: z.boolean(),
  rotationReason: z.enum(['initial', 'context_reset', 'poisoned_session', 'provider_migration']).optional(),
  createdAt: IsoTimestampSchema,
  lastTurnAt: IsoTimestampSchema.optional(),
}).strict();
export type ProviderSessionRecord = z.infer<typeof ProviderSessionRecordSchema>;

export const ComputeAllocationStateSchema = z.enum(['requested', 'awaiting_owner_auth', 'provisioning', 'ready', 'running', 'suspended', 'cleaning', 'cleaned', 'cleanup_uncertain']);
export type ComputeAllocationState = z.infer<typeof ComputeAllocationStateSchema>;

export const ComputeAllocationRecordSchema = z.object({
  id: ComputeAllocationIdSchema,
  projectId: ProjectIdSchema.optional(),
  requestedBySessionId: ExecutionSessionIdSchema.optional(),
  driverId: z.string().min(1),
  ownerApprovalId: z.string().min(1),
  ttlSeconds: z.number().int().positive(),
  budgetCapUsd: z.number().nonnegative(),
  state: ComputeAllocationStateSchema,
  externalInstanceRef: z.string().min(1).optional(),
  ambientCredentialsMounted: z.literal(false),
  createdAt: IsoTimestampSchema,
  expiresAt: IsoTimestampSchema,
  updatedAt: IsoTimestampSchema,
}).strict();
export type ComputeAllocationRecord = z.infer<typeof ComputeAllocationRecordSchema>;

// --- Protocol, Messaging, Wake, Outbox & 5-Way Context Isolation Contracts ---

export const SubmitOperationRequestSchema = z.object({
  operationId: OperationIdSchema,
  fencingEpoch: z.number().int().nonnegative(),
  agentId: PersistentAgentIdSchema,
  executionSessionId: ExecutionSessionIdSchema,
  provider: AllowedBackendSchema,
  worktreePath: z.string().min(1),
  promptEnvelope: z.object({
    text: z.string(),
    deltaHash: Sha256HexSchema.optional(),
    attachmentIds: z.array(ArtifactIdSchema).optional(),
  }).strict(),
  policy: EffectivePolicySchema,
}).strict();
export type SubmitOperationRequest = z.infer<typeof SubmitOperationRequestSchema>;

export const WakeCapabilityModeSchema = z.enum(['native_managed', 'external_auto', 'notification_only', 'disconnected', 'polling_only']);
export type WakeCapabilityMode = z.infer<typeof WakeCapabilityModeSchema>;

export const WakeCapabilitySchema = z.object({
  mode: WakeCapabilityModeSchema,
  lastSeenAt: IsoTimestampSchema,
  maxBatchBytes: z.number().int().positive().max(16 * 1024 * 1024),
}).strict();
export type WakeCapability = z.infer<typeof WakeCapabilitySchema>;

export const MailboxMessageSchema = z.object({
  id: MailboxMessageIdSchema,
  recipientAgentId: PersistentAgentIdSchema,
  senderKind: z.enum(['human', 'agent', 'system', 'worker']),
  senderId: z.string().min(1),
  runId: OrchestrationRunIdSchema.optional(),
  taskId: TaskIdSchema.optional(),
  dispatchId: DispatchIdSchema.optional(),
  kind: z.enum(['worker_done', 'worker_failed', 'question', 'approval_needed', 'peer_note', 'wake_notice']),
  payloadJson: z.string(),
  status: z.enum(['pending', 'delivered', 'acknowledged', 'expired']),
  operationId: OperationIdSchema.optional(),
  createdAt: IsoTimestampSchema,
  deliveredAt: IsoTimestampSchema.optional(),
}).strict();
export type MailboxMessageRecord = z.infer<typeof MailboxMessageSchema>;

export const OutboxStateSchema = z.enum(['reserved', 'submitting', 'submitted', 'acknowledged', 'completed', 'failed', 'cancelled', 'uncertain']);
export type OutboxState = z.infer<typeof OutboxStateSchema>;

export const TransactionalOutboxItemSchema = z.object({
  operationId: OperationIdSchema,
  orderingScope: z.string().min(1),
  fencingEpoch: z.number().int().nonnegative(),
  kind: z.enum(['conversation_delivery', 'provider_submit', 'task_dispatch', 'mailbox_wake', 'decision_publish', 'compute_action']),
  state: OutboxStateSchema,
  requiresConservativeReconciliation: z.boolean(),
  leaseOwner: z.string().min(1).optional(),
  leaseUntil: IsoTimestampSchema.optional(),
  attempts: z.number().int().nonnegative(),
  nextAttemptAt: IsoTimestampSchema,
  payloadJson: z.string(),
  error: z.string().optional(),
  acknowledgedAt: IsoTimestampSchema.optional(),
  createdAt: IsoTimestampSchema,
  updatedAt: IsoTimestampSchema,
}).strict();
export type TransactionalOutboxItem = z.infer<typeof TransactionalOutboxItemSchema>;

/** 5-way concurrency and context isolation boundary required before an ExecutionSession runs a turn. */
export const AgentContextIsolationEnvelopeSchema = z.object({
  agentIdentitySnapshot: z.object({
    agentId: PersistentAgentIdSchema,
    handle: AgentHandleSchema,
    displayName: z.string().trim().min(1).max(80),
    configVersion: z.number().int().positive(),
    personaHash: Sha256HexSchema,
    readOnlyDuringTurn: z.literal(true),
  }).strict(),
  vaultTrustScope: z.object({
    projectId: ProjectIdSchema.optional(),
    trustTier: AgentTrustTierSchema,
    readAllowed: z.boolean(),
    directWriteAllowed: z.boolean(),
    allowedNotesOrPaths: z.array(z.string().min(1)),
    auditSessionId: ExecutionSessionIdSchema,
  }).strict().refine((scope) => !scope.directWriteAllowed || scope.trustTier === 'trusted', {
    message: 'directWriteAllowed requires trustTier === "trusted"',
  }),
  conversationSlice: z.object({
    conversationId: ConversationIdSchema,
    threadId: ConversationThreadIdSchema.optional(),
    lastIncludedSeq: z.number().int().nonnegative(),
    stoppedThroughSeq: z.number().int().nonnegative(),
    unseenFromSeq: z.number().int().nonnegative(),
    projectedMessageCount: z.number().int().nonnegative(),
    scopeFilterHash: Sha256HexSchema,
  }).strict().refine((slice) => slice.unseenFromSeq >= slice.stoppedThroughSeq, {
    message: 'conversationSlice unseenFromSeq cannot precede stoppedThroughSeq',
  }),
  worktreeExecutionFence: z.object({
    worktreeId: WorktreeIdSchema.optional(),
    cwd: z.string().min(1),
    access: z.enum(['read', 'write']),
    custodyFenceKey: z.string().min(1),
    writerLocked: z.boolean(),
    hostId: ExecutionHostIdSchema,
    fencingEpoch: z.number().int().nonnegative(),
  }).strict().refine((fence) => fence.access === 'read' || fence.writerLocked, {
    message: 'write execution fence must hold writerLocked: true',
  }),
  providerSessionBinding: z.object({
    provider: AllowedBackendSchema,
    providerSessionId: ProviderSessionIdSchema.optional(),
    executionSessionId: ExecutionSessionIdSchema,
    turnQueueExclusive: z.literal(true),
  }).strict(),
}).strict();
export type AgentContextIsolationEnvelope = z.infer<typeof AgentContextIsolationEnvelopeSchema>;

export const RUNTIME_CONTRACT_V2_ENTITY_SCHEMAS = {
  HumanUser: HumanUserSchema,
  PersistentAgent: PersistentAgentSchema,
  Team: TeamRecordSchema,
  Project: ProjectRecordSchema,
  Repository: RepositoryRecordSchema,
  ExecutionHost: ExecutionHostRecordSchema,
  ProviderAccount: ProviderAccountRecordSchema,
  Conversation: ConversationSchema,
  ConversationThread: ConversationThreadSchema,
  Task: TaskRecordSchema,
  OrchestrationRun: OrchestrationRunSchema,
  Dispatch: DispatchRecordV2Schema,
  TemporaryWorker: TemporaryWorkerRecordSchema,
  Review: ReviewRecordSchema,
  ReviewFinding: ReviewFindingSchema,
  Decision: ProjectDecisionSchema,
  Artifact: ArtifactRecordSchema,
  Event: DomainEventRecordSchema,
  Permission: PermissionGrantSchema,
  ExecutionSession: ExecutionSessionSchema,
  Workspace: WorkspaceRecordSchema,
  Worktree: WorktreeRecordSchema,
  ProviderSession: ProviderSessionRecordSchema,
  ComputeAllocation: ComputeAllocationRecordSchema,
} as const;
