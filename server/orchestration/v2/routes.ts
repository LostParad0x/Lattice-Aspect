import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { Context, Hono } from 'hono';
import { z } from 'zod';
import { workedTask } from './review-tools.js';
import { reviewedPermissions, type ReviewedPermissions } from './reviewed-permissions.js';
import { ACCESS_LABEL, APPROVALS_LABEL, MAX_DOMAINS, MAX_LOCATIONS, MAX_MCP, NETWORK_LABEL, ROLE_LABEL, effectiveAccess, effectiveApprovals, type AgentDefaults } from '../../../shared/access.js';
import { AGENT_TOOL_GRANTS, MAX_GRANTS, type AgentToolGrant } from '../../../shared/tools.js';
import {
  SWARM_ROLES,
  SWARM_RUNTIMES,
  type SwarmRuntime,
} from '../../../shared/swarm-recipes.js';
import {
  detectScopeBroadening,
  extraScopeWords,
  participantNetwork,
  resolveSwarmPermissionsPreview,
  type SwarmConsentSnapshot,
  type SwarmExistingSessionLike,
  type SwarmParticipantSpec,
  type SwarmPermissionsPreview,
} from '../../../shared/swarm-permissions.js';
import {
  DiffAnnotationSideSchema,
  DiffAnnotationStatusSchema,
  type DiffAnnotationRecord,
  type DiffAnnotationSide,
  type DiffAnnotationStatus,
  type ReviewFindingRouteResult,
  type ReviewFindingRoutingAdapter,
} from '../../../shared/native-architecture-contracts.js';
import {
  isAllowedBackend,
  Sha256HexSchema,
  type AllowedBackend,
  type MailboxMessageRecord,
  type OrchestrationRunRecord,
  type ProjectDecisionRecord,
  type ReviewFindingRecord,
  type ReviewRecord,
  type TaskRecord,
  type WakeCapabilityMode,
} from '../../../shared/runtime-contract-v2.js';
import { formatAmbiguousAgentIdError } from '../../agents/agent-id.js';
import { redactSecrets } from '../../agents/redact.js';
import { gitExecutable } from '../../lib/git-safety.js';
import { coded, type ErrWithCode } from '../../lib/http.js';
import { isInside } from '../../lib/paths.js';
import type { NativeHostsManager } from '../../native-hosts/manager.js';
import { parseHunks } from '../hunks.js';
import { findGh, openPullRequest, previewLanding, putIntoMain, type GhCommand, type SwarmLandingDeps } from './swarm-landing.js';
import {
  assertExactRevisionRef,
  computeLineAnchorSha,
  sanitizeDiffAnnotation,
  splitContentLines,
} from '../revision-reviews.js';
import {
  canonicalRepositoryKey,
  normalizeRepositoryKey,
  unsafePath,
  worktreeIdentity,
  type AgentWorktree,
  type WorktreeService,
} from '../worktrees.js';
import { DecisionLedgerError } from './decision-ledger.js';
import {
  createIssueServiceBacklogAdapter,
  createReviewFindingIssueOnlyRoutingAdapter,
  ensureOwnerReviewAgent,
  extractMailboxPayloadSummary,
  getLiveAgentDefaultsForSwarm,
  OWNER_REVIEW_AGENT_ID,
  resolvePersistentAgentId,
  syncManagedAgentsToRegistry,
  toContractProjectId,
  toLegacyPersistentAgentId,
  toPersistentAgentId,
  type IssueCreatorTarget,
  type ManagedWakeTarget,
  type ProjectSummaryLike,
} from './live-bridges.js';
import {
  DispatchCoordinatorError,
  type RunAgentBinding,
  type RunGrantScope,
  type SwarmLeadMode,
  type SwarmRunOrigin,
  type SwarmUncertainCard,
} from './dispatcher.js';
import { MailboxError, type MailboxWakeOutcome, type TruthfulWakeStatus } from './mailbox.js';
import { RunTaskStoreError, type DispatchRecoveryItem } from './run-task-store.js';
import { OrchestrationV2FacadeError, type OrchestrationV2Facade } from './service-facade.js';

export type SwarmNativeHostsLike = Pick<
  NativeHostsManager,
  'flags' | 'orchestrationV2' | 'revisionReviews' | 'worktreePool' | 'supervisedRuntimeHost'
> & Partial<Pick<NativeHostsManager, 'kickoffRunLead' | 'orchestrationV2Phase'>>;

export interface SwarmRoutesDeps {
  readonly getNativeHosts: () => SwarmNativeHostsLike | undefined;
  readonly getManaged: () => ManagedWakeTarget | undefined;
  readonly getGeminiRestrictedProblem?: () => string | undefined;
  readonly getProjects: () => readonly ProjectSummaryLike[];
  readonly getIssues: () => IssueCreatorTarget | undefined;
  readonly getPause: () => { holding(): string | undefined } | undefined;
  readonly getWorktrees?: () => WorktreeService | undefined;
  /** How `gh` starts (swarm-landing.ts findGh by default; a stand-in in tests). */
  readonly getGh?: () => GhCommand | undefined;
  /** Optional authoritative `agentDefaults` override (tests); falls back to live provisioner registration. */
  readonly getAgentDefaults?: () => AgentDefaults | undefined;
  readonly requireApproval: (c: Context) => void;
}

export interface SwarmProjectSummary {
  readonly id: string;
  readonly contractId: string;
  readonly name: string;
}

export interface SwarmAgentSummary {
  readonly agentId: string;
  readonly managedSessionId?: string;
  readonly currentPermissions?: string;
  readonly title: string;
  readonly provider: AllowedBackend;
  readonly projectId?: string;
  readonly projectName?: string;
  readonly execution: string;
  readonly wakeMode: WakeCapabilityMode;
  readonly pendingMailCount: number;
  readonly activeRunIds?: readonly string[];
  readonly runningInRunIds?: readonly string[];
  readonly canStop?: boolean;
  readonly legacyAgentIds?: readonly string[];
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

export interface SwarmRunWithTasks extends OrchestrationRunRecord {
  readonly origin: SwarmRunOrigin;
  readonly createdBy?: string;
  readonly objective?: string;
  readonly baseBranch?: string;
  readonly leadAgentId?: string;
  readonly leadMode?: SwarmLeadMode;
  readonly leadLabel?: string;
  readonly leadProvider?: AllowedBackend;
  readonly grant?: SwarmRunGrantSummary;
  readonly bindings: readonly RunAgentBinding[];
  readonly hasUncertainCustody: boolean;
  readonly canReassignLead: boolean;
  /** Each task with `workedByAgentId`: the agent its latest dispatch went to (display and routing only; see taskWorker). */
  readonly tasks: readonly (TaskRecord & { readonly workedByAgentId?: string })[];
  readonly activeDispatches: readonly SwarmDispatchSummary[];
  readonly activeAgentIds: readonly string[];
  readonly runningAgentIds: readonly string[];
  readonly removedAgentIds: readonly string[];
  readonly canStop: boolean;
  readonly uncertainDispatches: readonly DispatchRecoveryItem[];
  readonly uncertainParticipants?: readonly { agentId: string; managedSessionId?: string }[];
  readonly needsCoordinatorReview?: boolean;
  readonly teamId?: string;
}

export interface SwarmMailboxSummary {
  readonly id: string;
  readonly recipientAgentId: string;
  readonly senderKind: MailboxMessageRecord['senderKind'];
  readonly senderId: string;
  readonly runId?: string;
  readonly taskId?: string;
  readonly dispatchId?: string;
  readonly kind: MailboxMessageRecord['kind'];
  readonly status: MailboxMessageRecord['status'];
  readonly summary: string;
  readonly createdAt: string;
  readonly deliveredAt?: string;
}

export interface SwarmWakeOutcomeSummary {
  readonly outcome: MailboxWakeOutcome['outcome'];
  readonly mode: MailboxWakeOutcome['mode'];
  readonly strategy: MailboxWakeOutcome['strategy'];
  readonly turnExecutionClaimed: boolean;
  readonly retainedPending: boolean;
  readonly detail?: string;
}

export interface SwarmReviewWithFindings extends ReviewRecord {
  readonly findings: readonly ReviewFindingRecord[];
}

export type SanitizedProjectDecision = Omit<ProjectDecisionRecord, 'signature'>;

export interface SwarmStateResponse {
  readonly capturedAt: string;
  readonly authoritativeStore: 'legacy-json';
  readonly paused: boolean;
  readonly pauseReason?: string;
  readonly orchestrationEnabled: boolean;
  /** off, starting (the startup window after a start), ready or failed; with the reason when it failed. */
  readonly orchestrationPhase?: 'off' | 'starting' | 'ready' | 'failed';
  readonly orchestrationProblem?: string;
  readonly worktreePoolEnabled: boolean;
  readonly runtimeHostEnabled: boolean;
  readonly issuesEnabled: boolean;
  readonly projects: readonly SwarmProjectSummary[];
  readonly agents: readonly SwarmAgentSummary[];
  readonly runs: readonly SwarmRunWithTasks[];
  readonly mailbox: readonly SwarmMailboxSummary[];
  readonly reviews: readonly SwarmReviewWithFindings[];
  readonly decisions: readonly SanitizedProjectDecision[];
  readonly quarantinedScopes: readonly string[];
  readonly uncertainItems?: readonly SwarmUncertainCard[];
}

const MAX_RECENT_RUNS = 25;
const MAX_TASKS_PER_RUN = 50;
const MAX_RECENT_MAILBOX = 50;
const MAX_RECENT_REVIEWS = 25;
const MAX_RECENT_DECISIONS = 25;
const EXTRA_SECRET_KEY_JSON_RE = /(?:^|\/)[^/]+-key\.json$/i;

const runGrantBodySchema = z.object({
  allowedAgentIds: z.array(z.string().trim().min(1).max(160)).max(200).optional(),
  attachAgentIds: z.array(z.string().trim().min(1).max(160)).max(200).optional(),
  attachWorktreePaths: z.record(z.string().trim().min(1).max(160), z.string().trim().min(1).max(400)).optional(),
  allowScopedWorkers: z.boolean().optional(),
  allowedTaskIds: z.array(z.string().trim().min(1).max(160)).max(200).optional(),
  allowedTools: z.array(z.string().trim().min(1).max(80)).max(50).optional(),
  allowedRepos: z.array(z.string().trim().min(1).max(200)).max(50).optional(),
  maxDispatches: z.number().int().positive().max(10_000).optional(),
  maxAgents: z.number().int().positive().max(1000).optional(),
  maxParallel: z.number().int().positive().max(256).optional(),
  maxWakes: z.number().int().positive().max(10_000).optional(),
  expiresAt: z.string().trim().min(1).max(80),
  autoWakeCoordinator: z.boolean().optional(),
}).strict();

// The recipe store uses Zod 3. This HTTP boundary uses Zod 4.
const swarmModelSchema = z.string().trim().min(1).max(200).regex(/^[^\p{Cc}]+$/u);
const swarmParticipantSpecSchema = z.object({
  key: z.string().trim().min(1).max(80).optional(),
  role: z.enum(SWARM_ROLES),
  label: z.string().trim().min(1).max(120),
  source: z.union([
    z.object({ kind: z.literal('new'), provider: z.enum(SWARM_RUNTIMES), model: swarmModelSchema.optional() }).strict(),
    z.object({
      kind: z.literal('existing'),
      agentId: z.string().trim().min(1).max(160),
      title: z.string().trim().min(1).max(120),
      provider: z.enum(SWARM_RUNTIMES),
    }).strict(),
  ]),
}).strict();

const previewPermissionsBodySchema = z.object({
  geminiStandard: z.literal(true).optional(),
  coordinator: swarmParticipantSpecSchema,
  teammates: z.array(swarmParticipantSpecSchema).max(200),
  rules: z.object({
    edit: z.boolean(),
    helpers: z.boolean(),
    maxAgents: z.number().int().min(1).max(200),
    newAgents: z.enum(['mine', 'copy']).optional(),
  }).strict(),
  availableRuntimes: z.array(z.enum(SWARM_RUNTIMES)).max(SWARM_RUNTIMES.length).optional(),
  restrictedUnavailable: z.record(z.string().min(1).max(40), z.string().max(400)).optional(),
}).strict();

const scopeTag = z.string().regex(/^[0-9a-f]{32}$/);
const swarmConsentSnapshotSchema = z.object({
  consentFingerprint: z.string().trim().min(1).max(128),
  newAgentsChoice: z.enum(['mine', 'copy']),
  participants: z.array(z.object({
    label: z.string().trim().min(1).max(120),
    provider: z.enum(SWARM_RUNTIMES),
    kind: z.enum(['new', 'existing']),
    model: swarmModelSchema.optional(),
    agentId: z.string().trim().min(1).max(160).optional(),
    role: z.enum(['review', 'edit', 'test', 'coordinate']),
    access: z.enum(['standard', 'restricted']),
    network: z.enum(['off', 'ask', 'on']),
    approvals: z.enum(['ask', 'scoped', 'trusted']),
    trusted: z.boolean(),
    confined: z.boolean(),
    attachedScope: z.object({
      policy: z.enum(['review', 'workspace']),
      localRuntime: z.enum(['strata', 'hermes']).optional(),
      locations: z.array(z.object({ path: scopeTag, write: z.boolean() }).strict()).max(MAX_LOCATIONS).optional(),
      domains: z.array(scopeTag).max(MAX_DOMAINS).optional(),
      mcp: z.array(z.union([scopeTag, z.literal('*')])).max(MAX_MCP).optional(),
      mcpRead: z.array(scopeTag).max(MAX_MCP).optional(),
      tools: z.array(z.enum(['node', 'git'])).max(2).optional(),
      grants: z.array(z.enum(AGENT_TOOL_GRANTS as [AgentToolGrant, ...AgentToolGrant[]])).max(MAX_GRANTS).optional(),
    }).strict().optional(),
  }).strict()).max(205),
  helpers: z.object({
    enabled: z.boolean(),
    maxExtra: z.number().int().nonnegative().optional(),
    confined: z.boolean(),
    anyUnconfined: z.boolean(),
    anyTrusted: z.boolean(),
    anyNetworkOn: z.boolean(),
  }).strict(),
  aggregate: z.object({
    allNewConfined: z.boolean(),
    anyUnconfined: z.boolean(),
    anyTrusted: z.boolean(),
    anyNetworkOn: z.boolean(),
  }).strict(),
}).strict();

const createRunBodySchema = z.object({
  title: z.string().trim().min(1).max(200),
  projectId: z.string().trim().min(1).max(160).optional(),
  coordinatorAgentId: z.string().trim().min(1).max(160).optional(),
  initialStatus: z.enum(['pending', 'running']).optional(),
  teamId: z.string().trim().min(1).max(160).optional(),
  origin: z.enum(['user', 'agent']).optional(),
  createdBy: z.string().trim().min(1).max(120).optional(),
  objective: z.string().trim().max(1000).optional(),
  baseBranch: z.string().trim().min(1).max(200).optional(),
  leadMode: z.enum(['existing', 'scoped']).optional(),
  leadSpec: z.object({
    label: z.string().trim().min(1).max(120).optional(),
    provider: z.string().trim().min(1).max(40).optional(),
    worktreePath: z.string().trim().min(1).max(400).optional(),
  }).strict().optional(),
  attachAgentIds: z.array(z.string().trim().min(1).max(160)).max(200).optional(),
  grant: runGrantBodySchema.optional(),
  /** The filesystem mode for the run's new agents, as the person chose it on Ground rules; absent, the app's starting point. */
  newAgentAccess: z.enum(['standard', 'restricted']).optional(),
  /** Optional consent snapshot / fingerprint reviewed on Ground rules; start refuses with 409 SCOPE_BROADENED if scope widened. */
  expectedConsentFingerprint: z.string().trim().min(1).max(128).optional(),
  expectedPreview: swarmConsentSnapshotSchema.optional(),
  plannedTeam: previewPermissionsBodySchema.optional(),
}).strict();

const assignLeadBodySchema = z.object({
  reviewedReplacement: z.string().regex(/^[0-9a-f]{64}$/).optional(),
  mode: z.enum(['existing', 'scoped']).optional(),
  coordinatorAgentId: z.string().trim().min(1).max(160).optional(),
  agentId: z.string().trim().min(1).max(160).optional(),
  label: z.string().trim().min(1).max(120).optional(),
  provider: z.string().trim().min(1).max(40).optional(),
  worktreePath: z.string().trim().min(1).max(400).optional(),
}).strict();

const addWorkerBodySchema = z.object({
  attachAgentId: z.string().trim().min(1).max(160).optional(),
  label: z.string().trim().min(1).max(120).optional(),
  provider: z.string().trim().min(1).max(40).optional(),
  role: z.enum(['review', 'edit', 'test', 'coordinate']).optional(),
  policy: z.enum(['review', 'workspace']).optional(),
  network: z.enum(['off', 'ask', 'on']).optional(),
  worktreePath: z.string().trim().min(1).max(400).optional(),
  branch: z.string().trim().min(1).max(200).optional(),
  taskId: z.string().trim().min(1).max(160).optional(),
}).strict();

const pullRequestBodySchema = z.object({
  title: z.string().trim().min(1).max(200).optional(),
  body: z.string().max(60_000).optional(),
}).strict();

const stopReasonBodySchema = z.object({
  reason: z.string().trim().min(1).max(300).optional(),
}).strict();

const dispatchTaskBodySchema = z.object({
  taskId: z.string().trim().min(1).max(160),
  agentId: z.string().trim().min(1).max(160).optional(),
  prompt: z.string().trim().min(1).max(16_000).optional(),
  completeTaskOnSuccess: z.boolean().optional(),
}).strict();

const mailboxCheckUpdatesBodySchema = z.object({
  recipientAgentId: z.string().trim().min(1).max(160),
  maxBatchBytes: z.number().int().positive().max(16 * 1024 * 1024).optional(),
  includeDelivered: z.boolean().optional(),
  markDelivered: z.boolean().optional(),
}).strict();

const revokeDecisionBodySchema = z.object({
  reason: z.string().trim().min(1).max(400),
}).strict();

const transitionRunBodySchema = z.object({
  status: z.enum(['pending', 'running', 'paused', 'completed', 'failed', 'cancelled']),
}).strict();

const createTaskBodySchema = z.object({
  runId: z.string().trim().min(1).max(160),
  title: z.string().trim().min(1).max(240),
  description: z.string().max(16_000).default(''),
  projectId: z.string().trim().min(1).max(160).optional(),
  assignedAgentId: z.string().trim().min(1).max(160).optional(),
  dependsOnTaskIds: z.array(z.string().trim().min(1).max(160)).max(50).optional(),
  acceptanceCriteria: z.array(z.string().trim().min(1).max(500)).max(50).optional(),
}).strict();

const transitionTaskBodySchema = z.object({
  status: z.enum(['pending', 'blocked', 'ready', 'in_progress', 'in_review', 'completed', 'failed', 'cancelled']),
}).strict();

const mailboxSendBodySchema = z.object({
  recipientAgentId: z.string().trim().min(1).max(160),
  kind: z.enum(['worker_done', 'worker_failed', 'question', 'approval_needed', 'peer_note', 'wake_notice']),
  text: z.string().trim().min(1).max(16_000),
  runId: z.string().trim().min(1).max(160).optional(),
  taskId: z.string().trim().min(1).max(160).optional(),
  wake: z.boolean().optional().default(false),
}).strict();

const mailboxAckBodySchema = z.object({
  recipientAgentId: z.string().trim().min(1).max(160),
  messageIds: z.array(z.string().trim().min(1).max(160)).max(200),
}).strict();

const createReviewBodySchema = z.object({
  projectId: z.string().trim().min(1).max(160),
  reviewerAgentId: z.string().trim().min(1).max(160),
  targetRef: z.string().trim().min(1).max(200),
  taskId: z.string().trim().min(1).max(160).optional(),
  acceptanceCriteriaSnapshot: z.array(z.string().trim().min(1).max(500)).max(50).optional(),
}).strict();

const verdictBodySchema = z.object({
  verdict: z.enum(['approved', 'changes_requested', 'blocked']),
}).strict();

const createFindingBodySchema = z.object({
  reviewId: z.string().trim().min(1).max(160),
  severity: z.enum(['blocking_defect', 'advisory', 'follow_up_task']),
  criterionRef: z.string().trim().min(1).max(400),
  summary: z.string().trim().min(1).max(1000),
  evidence: z.string().trim().min(1).max(8000),
  fileRange: z.object({
    path: z.string().trim().min(1).max(400),
    startLine: z.number().int().positive(),
    endLine: z.number().int().positive(),
  }).strict().optional(),
}).strict();

const routeFindingAgentBodySchema = z.object({
  recipientAgentId: z.string().trim().min(1).max(160),
  annotationId: z.string().trim().min(1).max(160).optional(),
  revisionRef: z.string().trim().min(1).max(200).optional(),
  wake: z.boolean().optional().default(false),
}).strict();

const routeFindingIssueBodySchema = z.object({
  title: z.string().trim().min(1).max(200).optional(),
  annotationId: z.string().trim().min(1).max(160).optional(),
  revisionRef: z.string().trim().min(1).max(200).optional(),
}).strict();

const findingStatusBodySchema = z.object({
  status: z.enum(['fixed', 'spawned_issue']),
  spawnedTaskId: z.string().trim().min(1).max(160).optional(),
}).strict();

const createDecisionBodySchema = z.object({
  projectId: z.string().trim().min(1).max(160),
  scope: z.enum(['project', 'workstream', 'task', 'artifact']),
  targetIds: z.array(z.string().trim().min(1).max(160)).min(1).max(100),
  revisionRef: z.string().trim().min(1).max(200),
  decisionText: z.string().trim().min(1).max(8000),
  acceptedRisks: z.array(z.string().trim().min(1).max(1000)).max(50).optional(),
  waivedFindingIds: z.array(z.string().trim().min(1).max(160)).max(100).optional(),
  reopenConditions: z.array(z.string().trim().min(1).max(1000)).max(50).optional(),
}).strict();

const createAnnotationBodySchema = z.object({
  projectId: z.string().trim().min(1).max(160),
  repositoryKey: z.string().trim().min(1).max(200),
  revisionRef: z.string().trim().min(1).max(200),
  filePath: z.string().trim().min(1).max(400),
  worktreeId: z.string().trim().min(1).max(160).optional(),
  projectRel: z.string().max(500).optional(),
  side: z.enum(['base', 'after']),
  staged: z.boolean().optional(),
  startLine: z.number().int().positive(),
  endLine: z.number().int().positive(),
  body: z.string().trim().min(1).max(16_000),
  snapshotSha: Sha256HexSchema.optional(),
  lineAnchorSha: Sha256HexSchema.optional(),
  lineAnchorContent: z.union([
    z.string().max(32_768),
    z.array(z.string().max(4_096)).max(400),
  ]).optional(),
  reviewId: z.string().trim().min(1).max(160).optional(),
  findingId: z.string().trim().min(1).max(160).optional(),
}).strict();

const emptyStrictBodySchema = z.object({}).strict();

const reanchorAnnotationBodySchema = z.object({
  revisionRef: z.string().trim().min(1).max(200),
  startLine: z.number().int().positive(),
  endLine: z.number().int().positive(),
  worktreeId: z.string().trim().min(1).max(160).optional(),
  staged: z.boolean().optional(),
  snapshotSha: Sha256HexSchema.optional(),
  lineAnchorSha: Sha256HexSchema.optional(),
  lineAnchorContent: z.union([
    z.string().max(32_768),
    z.array(z.string().max(4_096)).max(400),
  ]).optional(),
}).strict();

const reconcileAnnotationsBodySchema = z.object({
  projectId: z.string().trim().min(1).max(160),
  repositoryKey: z.string().trim().min(1).max(200),
  previousRevisionRef: z.string().trim().min(1).max(200),
  nextRevisionRef: z.string().trim().min(1).max(200),
  filePath: z.string().trim().min(1).max(400),
  worktreeId: z.string().trim().min(1).max(160).optional(),
  projectRel: z.string().max(500).optional(),
  side: z.enum(['base', 'after', 'all']).optional(),
  unifiedDiff: z.string().max(512_000).optional(),
  previousContent: z.string().max(2_000_000).optional(),
  newContent: z.string().max(2_000_000).optional(),
  previousSnapshotSha: z.string().regex(/^[0-9a-f]{64}$/i).nullable().optional(),
  nextSnapshotSha: z.string().regex(/^[0-9a-f]{64}$/i).optional(),
  fileDeleted: z.boolean().optional(),
  reanchor: z.boolean().optional(),
}).strict();

const routeAnnotationIssueBodySchema = z.object({
  title: z.string().trim().min(1).max(200).optional(),
  revisionRef: z.string().trim().min(1).max(200).optional(),
  severity: z.enum(['advisory', 'follow_up_task']).optional(),
}).strict();

const clearQuarantineBodySchema = z.object({
  scope: z.string().trim().min(1).max(240),
  reason: z.string().trim().min(3).max(400),
}).strict();

function sanitizeSwarmError(raw: string, approvalHeader?: string): string {
  let text = redactSecrets(raw);
  if (approvalHeader && approvalHeader.trim().length >= 8) {
    text = text.split(approvalHeader.trim()).join('[redacted]');
  }
  text = text
    .replace(/\bpid\s*[=:#]?\s*\d+\b/gi, 'pid=[redacted]')
    .replace(/\\\\\.\\pipe\\[^\s"',;)}\]]+/gi, '[pipe]')
    .replace(/(?:\/[^\s"',;)}\]]+)+\.sock\b/gi, '[socket]')
    .replace(/\r?\n/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  return text.slice(0, 400) || 'Request failed.';
}

function mapSwarmErrorStatus(code?: string, refusal = false): 400 | 403 | 404 | 409 | 413 | 422 | 500 | 503 {
  switch (code) {
    // the engine's own refusals are the person's to act on, never a server fault (the Swarm redesign, 2026-12-09)
    case 'UNSUPPORTED':
    case 'UNSUPPORTED_CAPABILITY':
    case 'INCOMPATIBLE':
    case 'PROVIDER_REFUSED':
      return 422;
    case 'TOO_LARGE':
      return 413;
    case 'NOT_APPROVED':
      return 403;
    case 'PAUSED':
    case 'STALE':
    case 'TURNED_OFF':
    case 'MODULE_OFF':
    case 'CONFIRM_REQUIRED':
      return 409;
    case 'NOT_FOUND':
      return 404;
    case 'AUTHORITY_DENIED':
    case 'FORBIDDEN':
      return 403;
    case 'INVALID_INPUT':
    case 'BAD_REQUEST':
    case 'INVALID_QUARANTINE_CLEAR_REASON':
      return 400;
    case 'CONFLICT':
    case 'INVALID_TRANSITION':
    case 'CYCLE_DETECTED':
    case 'UNMET_DEPENDENCIES':
    case 'BLOCKING_DEFECT_OPEN':
    case 'WAIVER_BLOCKS_REOPEN':
    case 'REVISION_MISMATCH':
    case 'SCOPE_BROADENED':
      return 409;
    case 'UNAVAILABLE':
      // starting a swarm, its Coordinator or its workers: "no model set up", "that runtime can't run here" are refusals
      return refusal ? 409 : 503;
    default:
      return 500;
  }
}

function extractErrorCode(err: unknown): string | undefined {
  if (
    err instanceof RunTaskStoreError
    || err instanceof MailboxError
    || err instanceof DecisionLedgerError
    || err instanceof DispatchCoordinatorError
    || err instanceof OrchestrationV2FacadeError
  ) {
    return err.code;
  }
  if (err instanceof z.ZodError) {
    return 'INVALID_INPUT';
  }
  if (err && typeof err === 'object' && 'code' in err && typeof (err as ErrWithCode).code === 'string') {
    return (err as ErrWithCode).code;
  }
  return undefined;
}

/** `refusal`: a route that starts a swarm or adds an agent to one, where an unavailable runtime or model is a refusal the
 * person acts on (4xx), not a server fault. */
function swarmFail(c: Context, err: unknown, opts: { readonly refusal?: boolean } = {}): Response {
  const code = extractErrorCode(err);
  const status = mapSwarmErrorStatus(code, opts.refusal);
  const approvalHeader = c.req.header('x-agentic-os-approval');
  const rawMessage = err instanceof z.ZodError
    ? `Validation failed: ${err.issues.map((i) => `${i.path.join('.') || '<root>'}: ${i.message}`).join('; ')}`
    : err instanceof Error
      ? err.message
      : String(err);
  const error = sanitizeSwarmError(rawMessage, approvalHeader);
  return c.json({ error, ...(code ? { code } : {}) }, status);
}

async function parseJsonBody<S extends z.ZodType>(c: Context, schema: S): Promise<z.output<S>> {
  let raw: unknown;
  try {
    raw = await c.req.json();
  } catch {
    throw coded('Request body must be valid JSON.', 'INVALID_INPUT');
  }
  const parsed = schema.safeParse(raw);
  if (!parsed.success) {
    const detail = parsed.error.issues.map((i) => `${i.path.join('.') || '<root>'}: ${i.message}`).join('; ');
    throw coded(`Validation failed: ${detail}`, 'INVALID_INPUT');
  }
  return parsed.data;
}

async function parseOptionalJsonBody<S extends z.ZodType>(c: Context, schema: S): Promise<z.output<S> | undefined> {
  const text = (await c.req.text()).trim();
  if (!text) return undefined;
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    throw coded('Request body must be valid JSON.', 'INVALID_INPUT');
  }
  const parsed = schema.safeParse(raw);
  if (!parsed.success) {
    const detail = parsed.error.issues.map((i) => `${i.path.join('.') || '<root>'}: ${i.message}`).join('; ');
    throw coded(`Validation failed: ${detail}`, 'INVALID_INPUT');
  }
  return parsed.data;
}

function requireOrchestration(deps: SwarmRoutesDeps): OrchestrationV2Facade {
  const orch = deps.getNativeHosts()?.orchestrationV2;
  if (!orch) {
    throw coded('Orchestration v2 switch is disabled in Lattice Aspect.', 'CONFLICT');
  }
  orch.dispatcher.bindDefaultScopeResolvers({
    getProjects: deps.getProjects,
  });
  return orch;
}

function assertValidFutureGrantExpiry(expiresAt: string | undefined, nowMs: number = Date.now()): void {
  const trimmed = typeof expiresAt === 'string' ? expiresAt.trim() : '';
  if (!trimmed) {
    throw coded('grant.expiresAt is required and must be a valid future ISO timestamp.', 'INVALID_INPUT');
  }
  const parsed = Date.parse(trimmed);
  if (!Number.isFinite(parsed)) {
    throw coded('grant.expiresAt must be a valid ISO timestamp.', 'INVALID_INPUT');
  }
  if (parsed <= nowMs) {
    throw coded(`grant.expiresAt (${trimmed}) must be strictly in the future.`, 'INVALID_INPUT');
  }
}

function requireRevisionReviews(deps: SwarmRoutesDeps) {
  const store = deps.getNativeHosts()?.revisionReviews;
  if (!store) {
    throw coded('Revision reviews switch is disabled in Lattice Aspect.', 'CONFLICT');
  }
  return store;
}

function requireRuntimeHost(deps: SwarmRoutesDeps) {
  const host = deps.getNativeHosts()?.supervisedRuntimeHost;
  if (!host) {
    throw coded('Supervised runtime host switch is disabled in Lattice Aspect.', 'CONFLICT');
  }
  return host;
}

function assertNotRetiredCursorTarget(rawAgentId: string, deps: SwarmRoutesDeps): void {
  const sessions = deps.getManaged()?.list() ?? [];
  const resolved = resolvePersistentAgentId(rawAgentId, sessions);
  if (!resolved.ok && resolved.reason === 'ambiguous') {
    throw coded(formatAmbiguousAgentIdError(rawAgentId, resolved.candidates), 'CONFLICT');
  }
  if (resolved.ok && resolved.session.provider === 'cursor') {
    throw coded('Retired provider cursor is not permitted.', 'FORBIDDEN');
  }
}

function deriveTrustedRepoAliasesForRun(
  orch: OrchestrationV2Facade,
  runId: string,
  deps: SwarmRoutesDeps,
): string[] {
  const run = orch.runs.getRun(runId);
  if (!run?.projectId) return [];
  const aliases = new Set<string>([run.projectId]);
  const projects = deps.getProjects();
  const matched = projects.find((p) => p.id === run.projectId || toContractProjectId(p.id) === run.projectId);
  if (matched) {
    if (matched.id.trim()) aliases.add(matched.id.trim());
    if (matched.name.trim()) aliases.add(matched.name.trim());
    const maybeRootPath = (matched as { readonly rootPath?: unknown }).rootPath;
    if (typeof maybeRootPath === 'string' && maybeRootPath.trim()) {
      aliases.add(maybeRootPath.trim());
    }
  }
  return [...aliases];
}

// The owner can record a human review without impersonating an agent. A named
// managed reviewer on a task must still be eligible for that run at mutation time.
function validateTaskReviewer(orch: OrchestrationV2Facade, deps: SwarmRoutesDeps, reviewer: string, taskId?: string): string {
  if (!taskId || reviewer === OWNER_REVIEW_AGENT_ID) return toPersistentAgentId(reviewer);
  const task = orch.runs.getTask(taskId);
  if (!task) throw coded('Task not found.', 'NOT_FOUND');
  const target = resolvePersistentAgentId(reviewer, deps.getManaged()?.list() ?? [], orch.wakeNegotiator);
  if (!target.ok) throw coded('Choose a current reviewer.', 'CONFLICT');
  const { canonicalAgentId, session } = target;
  const run = orch.runs.getRun(task.runId);
  const lead = run?.coordinatorAgentId;
  if (!run || run.status !== 'running' || orch.isRunStopped(task.runId)
    || (!(lead && orch.dispatcher.participantAliases(lead).includes(session.id))
      && !orch.listRunAgents(task.runId).some(b => b.managedSessionId === session.id))) {
    throw coded('The reviewer is no longer assigned to this swarm.', 'CONFLICT');
  }
  if (workedTask(orch, task, canonicalAgentId)) throw coded('A different agent must review this work.', 'CONFLICT');
  orch.dispatcher.validateLiveBoundSessionForRun(task.runId, canonicalAgentId, session.id, {
    trustedRepoAliases: deriveTrustedRepoAliasesForRun(orch, task.runId, deps),
  });
  return canonicalAgentId;
}

function syncRegistryForMutation(orch: OrchestrationV2Facade, deps: SwarmRoutesDeps): void {
  ensureOwnerReviewAgent(orch.db, orch.wakeNegotiator);
  const sessions = deps.getManaged()?.list() ?? [];
  if (sessions.length > 0) {
    syncManagedAgentsToRegistry({
      db: orch.db,
      wakeNegotiator: orch.wakeNegotiator,
      sessions,
    });
  }
}

function sanitizeMailboxRecord(msg: MailboxMessageRecord): SwarmMailboxSummary {
  return {
    id: msg.id,
    recipientAgentId: msg.recipientAgentId,
    senderKind: msg.senderKind,
    senderId: redactSecrets(msg.senderId).slice(0, 120),
    ...(msg.runId !== undefined ? { runId: msg.runId } : {}),
    ...(msg.taskId !== undefined ? { taskId: msg.taskId } : {}),
    ...(msg.dispatchId !== undefined ? { dispatchId: msg.dispatchId } : {}),
    kind: msg.kind,
    status: msg.status,
    summary: extractMailboxPayloadSummary(msg.payloadJson, 300),
    createdAt: msg.createdAt,
    ...(msg.deliveredAt !== undefined ? { deliveredAt: msg.deliveredAt } : {}),
  };
}

function sanitizeWakeOutcome(outcome: MailboxWakeOutcome): SwarmWakeOutcomeSummary {
  return {
    outcome: outcome.outcome,
    mode: outcome.mode,
    strategy: outcome.strategy,
    turnExecutionClaimed: outcome.turnExecutionClaimed,
    retainedPending: outcome.retainedPending,
    ...(outcome.detail !== undefined ? { detail: sanitizeSwarmError(outcome.detail) } : {}),
  };
}

function sanitizeDecision(decision: ProjectDecisionRecord): SanitizedProjectDecision {
  const { signature: _omitted, ...rest } = decision;
  void _omitted;
  return {
    ...rest,
    decisionText: redactSecrets(rest.decisionText),
    acceptedRisks: rest.acceptedRisks.map((r) => redactSecrets(r)),
    reopenConditions: rest.reopenConditions.map((r) => redactSecrets(r)),
  };
}

function sanitizeFinding(finding: ReviewFindingRecord): ReviewFindingRecord {
  return {
    ...finding,
    criterionRef: redactSecrets(finding.criterionRef),
    summary: redactSecrets(finding.summary),
    evidence: redactSecrets(finding.evidence),
  };
}

function sanitizeTask(task: TaskRecord): TaskRecord {
  return {
    ...task,
    title: redactSecrets(task.title),
    description: redactSecrets(task.description),
    acceptanceCriteria: task.acceptanceCriteria.map((c) => redactSecrets(c)),
  };
}

function sanitizeRun(run: OrchestrationRunRecord): OrchestrationRunRecord {
  return {
    ...run,
    title: redactSecrets(run.title),
  };
}

function summarizeRunGrant(
  grant: RunGrantScope,
  usage: { readonly dispatchesUsed: number; readonly wakesUsed: number },
  nowMs: number = Date.now(),
): SwarmRunGrantSummary {
  const expiresAtMs = typeof grant.expiresAt === 'string' && grant.expiresAt.trim()
    ? Date.parse(grant.expiresAt)
    : Number.NaN;
  const expired = !Number.isFinite(expiresAtMs) || nowMs >= expiresAtMs;
  const state: SwarmRunGrantSummary['state'] = grant.revokedAt
    ? 'revoked'
    : expired
      ? 'expired'
      : 'active';
  return {
    runId: grant.runId,
    state,
    authorizedBy: redactSecrets(grant.authorizedBy).slice(0, 120),
    authorizedAt: grant.authorizedAt,
    ...(grant.revokedAt ? { revokedAt: grant.revokedAt } : {}),
    ...(grant.expiresAt ? { expiresAt: grant.expiresAt } : {}),
    allowScopedWorkers: grant.allowScopedWorkers !== false,
    autoWakeCoordinator: grant.autoWakeCoordinator !== false,
    ...(grant.allowedTools !== undefined ? { allowedTools: grant.allowedTools.map((t) => redactSecrets(t).slice(0, 80)) } : {}),
    ...(grant.allowedRepos !== undefined ? { allowedRepos: grant.allowedRepos.map((r) => redactSecrets(r).slice(0, 200)) } : {}),
    ...(grant.allowedAgentIds !== undefined ? { allowedAgentIds: grant.allowedAgentIds } : {}),
    ...(grant.attachAgentIds !== undefined ? { attachAgentIds: grant.attachAgentIds } : {}),
    ...(grant.maxAgents !== undefined ? { maxAgents: grant.maxAgents } : {}),
    ...(grant.maxParallel !== undefined ? { maxParallel: grant.maxParallel } : {}),
    ...(grant.maxDispatches !== undefined ? { maxDispatches: grant.maxDispatches } : {}),
    ...(grant.maxWakes !== undefined ? { maxWakes: grant.maxWakes } : {}),
    dispatchesUsed: usage.dispatchesUsed,
    wakesUsed: usage.wakesUsed,
  };
}

function parseOptionalBackendProvider(raw: string | undefined): AllowedBackend | undefined {
  if (raw === undefined) return undefined;
  const trimmed = raw.trim().toLowerCase();
  if (trimmed === 'cursor') {
    throw coded('Retired provider cursor is not permitted.', 'FORBIDDEN');
  }
  if (!isAllowedBackend(trimmed)) {
    throw coded(`Unsupported provider "${trimmed}".`, 'INVALID_INPUT');
  }
  return trimmed;
}

function assertSafeFindingFilePath(filePath: string): void {
  const issue = unsafePath(filePath, '');
  if (issue) {
    throw coded(`Unsafe file path "${filePath}": ${issue}`, 'FORBIDDEN');
  }
  if (EXTRA_SECRET_KEY_JSON_RE.test(filePath)) {
    throw coded(`Unsafe file path "${filePath}": This looks like a credentials file; Lattice Aspect never integrates or shows it.`, 'FORBIDDEN');
  }
}

function assertSafeProjectRel(projectRel: string | undefined): void {
  if (projectRel === undefined) return;
  if (projectRel.includes('\0') || projectRel.startsWith('/') || projectRel.startsWith('\\') || /^[a-zA-Z]:/.test(projectRel)) {
    throw coded('Invalid projectRel: must be a relative path without leading slash, drive prefix, or NUL byte.', 'INVALID_INPUT');
  }
  if (projectRel.split(/[/\\]+/).some((seg) => seg === '..')) {
    throw coded('Invalid projectRel: parent directory traversal ("..") is not permitted.', 'INVALID_INPUT');
  }
}

function realpathLenientForBoundary(targetPath: string): string {
  const abs = path.resolve(targetPath);
  try {
    return fs.realpathSync.native(abs);
  } catch {
    return abs;
  }
}

const MAX_ANNOTATION_VERIFY_BYTES = 10 * 1024 * 1024;

function gitReadOnlyEnv(): NodeJS.ProcessEnv {
  return { ...process.env, GIT_TERMINAL_PROMPT: '0', GIT_OPTIONAL_LOCKS: '0' };
}

async function resolveGitTopLevelAsync(cwd: string): Promise<string | undefined> {
  const git = gitExecutable();
  if (!git) return undefined;
  return new Promise((resolve) => {
    execFile(
      git,
      ['rev-parse', '--show-toplevel'],
      { cwd, encoding: 'utf8', timeout: 5_000, windowsHide: true, env: gitReadOnlyEnv() },
      (err, stdout) => {
        if (err) {
          resolve(undefined);
          return;
        }
        const trimmed = stdout.trim();
        resolve(trimmed || undefined);
      },
    );
  });
}

async function execGitTextInRepoAsync(repoTop: string, args: readonly string[], timeout = 5_000): Promise<string | undefined> {
  const git = gitExecutable();
  if (!git) {
    throw coded('Git executable is unavailable to verify annotation revision identity.', 'UNAVAILABLE');
  }
  return new Promise((resolve) => {
    execFile(
      git,
      ['-C', repoTop, ...args],
      { encoding: 'utf8', timeout, maxBuffer: 1024 * 1024, windowsHide: true, env: gitReadOnlyEnv() },
      (err, stdout) => {
        if (err) {
          resolve(undefined);
          return;
        }
        resolve(stdout.trim());
      },
    );
  });
}

async function execGitBufferInRepoAsync(
  repoTop: string,
  args: readonly string[],
  timeout = 10_000,
): Promise<Buffer | undefined> {
  const git = gitExecutable();
  if (!git) {
    throw coded('Git executable is unavailable to verify annotation file snapshot.', 'UNAVAILABLE');
  }
  return new Promise((resolve) => {
    execFile(
      git,
      ['-C', repoTop, ...args],
      { encoding: 'buffer', timeout, maxBuffer: MAX_ANNOTATION_VERIFY_BYTES, windowsHide: true, env: gitReadOnlyEnv() },
      (err, stdout) => {
        if (err) {
          resolve(undefined);
          return;
        }
        resolve(Buffer.isBuffer(stdout) ? stdout : Buffer.from(stdout));
      },
    );
  });
}

interface VerifiedAnnotationAnchor {
  readonly revisionRef: string;
  readonly snapshotSha?: string;
  readonly lineAnchorSha: string;
  readonly worktreeId?: string;
}

interface VerifyAnnotationAnchorInput {
  readonly filePath: string;
  readonly projectRel?: string;
  readonly side: DiffAnnotationSide;
  readonly revisionRef: string;
  readonly worktreeId?: string;
  readonly staged?: boolean;
  readonly startLine: number;
  readonly endLine: number;
  readonly snapshotSha?: string;
  readonly lineAnchorSha?: string;
  readonly lineAnchorContent?: string | readonly string[];
}

async function resolveRegisteredWorktreeForRepo(
  deps: SwarmRoutesDeps,
  repoTop: string,
  worktreeId: string,
): Promise<AgentWorktree> {
  const trimmedId = worktreeId.trim();
  const expectedRepoKey = canonicalRepositoryKey(repoTop);
  const wtSvc = deps.getWorktrees?.();

  let matched: AgentWorktree | undefined;

  // 1. Registered managed sessions (either explicit `.worktree` attachment or session cwd inside a Lattice worktree).
  const sessions = deps.getManaged?.()?.list() ?? [];
  for (const session of sessions) {
    const attached = (session as { readonly worktree?: AgentWorktree }).worktree;
    if (attached && attached.path && worktreeIdentity(attached) === trimmedId) {
      matched = attached;
      break;
    }
    if (session.cwd && wtSvc) {
      const described = await wtSvc.describeAsync(session.cwd);
      if (described && worktreeIdentity(described) === trimmedId) {
        matched = described;
        break;
      }
    }
  }

  // 2. Active/prepared worktree pool entries.
  if (!matched) {
    const pool = deps.getNativeHosts()?.worktreePool;
    if (pool) {
      const entries = pool.status().entries;
      for (const entry of entries) {
        if (entry.poolState === 'archived' || entry.poolState === 'broken') continue;
        const described = wtSvc ? await wtSvc.describeAsync(entry.worktreePath) : undefined;
        const derivedId = worktreeIdentity(described ?? { path: entry.worktreePath });
        if (derivedId === trimmedId || entry.id === trimmedId) {
          matched = described ?? {
            id: derivedId,
            path: entry.worktreePath,
            cwd: entry.worktreePath,
            branch: entry.branch,
            base: entry.baseCommitSha,
            baseAt: entry.updatedAt,
            repoTop: entry.repositoryKey,
            rel: '',
          };
          break;
        }
      }
    }
  }

  // 3. Live recorded agent worktrees managed by WorktreeService for this repository.
  if (!matched && wtSvc) {
    matched = await wtSvc.findRecordedWorktreeById(repoTop, trimmedId);
  }

  if (!matched) {
    throw coded(`Worktree "${trimmedId}" is not a registered worktree of this repository.`, 'FORBIDDEN');
  }
  if (canonicalRepositoryKey(matched.repoTop) !== expectedRepoKey) {
    throw coded(`Worktree "${trimmedId}" belongs to a different repository.`, 'FORBIDDEN');
  }
  if (wtSvc) {
    const isValidAgentWt = await wtSvc.isAgentWorktreeAsync(matched.path, repoTop);
    if (!isValidAgentWt) {
      throw coded(`Worktree "${trimmedId}" is not an active Lattice Aspect worktree of this repository.`, 'FORBIDDEN');
    }
  }
  if (!fs.existsSync(matched.path)) {
    throw coded(`Registered worktree "${trimmedId}" is not present on disk.`, 'CONFLICT');
  }
  return matched;
}

async function verifyAnnotationAnchorInRegisteredRepo(
  deps: SwarmRoutesDeps,
  repoTop: string,
  input: VerifyAnnotationAnchorInput,
): Promise<VerifiedAnnotationAnchor> {
  const exactRef = assertExactRevisionRef(input.revisionRef);
  if (!Number.isInteger(input.startLine) || !Number.isInteger(input.endLine) || input.startLine < 1 || input.endLine < input.startLine) {
    throw coded(`Invalid line range ${input.startLine}..${input.endLine}: expected positive integers with endLine >= startLine.`, 'INVALID_INPUT');
  }
  const pathIssue = unsafePath(input.filePath, input.projectRel ?? '');
  if (pathIssue) {
    throw coded(`Unsafe file path "${input.filePath}": ${pathIssue}`, 'FORBIDDEN');
  }
  if (EXTRA_SECRET_KEY_JSON_RE.test(input.filePath)) {
    throw coded(`Unsafe file path "${input.filePath}": This looks like a credentials file; Lattice Aspect never integrates or shows it.`, 'FORBIDDEN');
  }

  // Verify the revisionRef resolves to an actual immutable commit object in THIS registered repository.
  const resolvedCommit = await execGitTextInRepoAsync(repoTop, ['rev-parse', '--verify', '--end-of-options', `${exactRef}^{commit}`]);
  if (!resolvedCommit) {
    throw coded(`Revision "${exactRef}" does not resolve to an existing commit in the registered repository.`, 'CONFLICT');
  }
  const verifiedCommit = resolvedCommit.toLowerCase();
  if (verifiedCommit !== exactRef) {
    throw coded(`Revision "${exactRef}" did not resolve canonically to an exact commit OID.`, 'INVALID_INPUT');
  }

  const effectiveWorktreeId = input.worktreeId?.trim() || undefined;
  let fileBytes: Buffer;

  if (input.side === 'base') {
    if (effectiveWorktreeId) {
      const wt = await resolveRegisteredWorktreeForRepo(deps, repoTop, effectiveWorktreeId);
      if (wt.base.trim().toLowerCase() !== verifiedCommit) {
        throw coded(
          `Worktree "${effectiveWorktreeId}" base ${wt.base.slice(0, 12)} does not match claimed revision ${verifiedCommit.slice(0, 12)}.`,
          'CONFLICT',
        );
      }
    }
    const blobBytes = await execGitBufferInRepoAsync(repoTop, ['show', '--end-of-options', `${verifiedCommit}:${input.filePath}`]);
    if (blobBytes === undefined) {
      throw coded(`File "${input.filePath}" does not exist at commit ${verifiedCommit.slice(0, 12)}.`, 'CONFLICT');
    }
    fileBytes = blobBytes;
  } else if (!effectiveWorktreeId && input.staged === true) {
    const headCommit = await execGitTextInRepoAsync(repoTop, ['rev-parse', '--verify', '--end-of-options', 'HEAD^{commit}']);
    if (!headCommit || headCommit.toLowerCase() !== verifiedCommit) {
      throw coded(
        `Project working tree HEAD (${headCommit ? headCommit.slice(0, 12) : 'unknown'}) does not match claimed revision ${verifiedCommit.slice(0, 12)}.`,
        'CONFLICT',
      );
    }
    const stageEntry = await execGitTextInRepoAsync(repoTop, ['ls-files', '--stage', '-z', '--', input.filePath]);
    if (!stageEntry) {
      throw coded(`File "${input.filePath}" does not exist in the staged git index.`, 'CONFLICT');
    }
    const stageRecords = stageEntry.split('\0').filter(Boolean);
    const stageZero = stageRecords
      .map((rec) => /^(\d{6})\s+[0-9a-f]{40,64}\s+(\d)\t/.exec(rec))
      .find((m) => m?.[2] === '0');
    if (!stageZero) {
      throw coded(`File "${input.filePath}" does not have a staged index entry ready for annotation.`, 'CONFLICT');
    }
    if (stageZero[1] !== '100644' && stageZero[1] !== '100755') {
      throw coded(`File "${input.filePath}" is not a regular file in the staged git index.`, 'FORBIDDEN');
    }
    const blobBytes = await execGitBufferInRepoAsync(repoTop, ['show', '--end-of-options', `:${input.filePath}`]);
    if (blobBytes === undefined) {
      throw coded(`File "${input.filePath}" does not exist in the staged git index.`, 'CONFLICT');
    }
    if (blobBytes.length > MAX_ANNOTATION_VERIFY_BYTES) {
      throw coded(`File "${input.filePath}" exceeds the 10 MB annotation verification limit.`, 'CONFLICT');
    }
    fileBytes = blobBytes;
  } else {
    let targetRoot: string;
    if (effectiveWorktreeId) {
      const wt = await resolveRegisteredWorktreeForRepo(deps, repoTop, effectiveWorktreeId);
      if (wt.base.trim().toLowerCase() !== verifiedCommit) {
        throw coded(
          `Worktree "${effectiveWorktreeId}" base ${wt.base.slice(0, 12)} does not match claimed revision ${verifiedCommit.slice(0, 12)}.`,
          'CONFLICT',
        );
      }
      targetRoot = wt.path;
    } else {
      const headCommit = await execGitTextInRepoAsync(repoTop, ['rev-parse', '--verify', '--end-of-options', 'HEAD^{commit}']);
      if (!headCommit || headCommit.toLowerCase() !== verifiedCommit) {
        throw coded(
          `Project working tree HEAD (${headCommit ? headCommit.slice(0, 12) : 'unknown'}) does not match claimed revision ${verifiedCommit.slice(0, 12)}.`,
          'CONFLICT',
        );
      }
      targetRoot = repoTop;
    }

    let realRoot: string;
    try {
      realRoot = fs.realpathSync.native(path.resolve(targetRoot));
    } catch {
      throw coded('Target working tree root is not accessible on disk.', 'CONFLICT');
    }
    const candidatePath = path.resolve(realRoot, input.filePath);
    if (!isInside(realRoot, candidatePath)) {
      throw coded(`File "${input.filePath}" escapes the target working tree.`, 'FORBIDDEN');
    }
    let stat: fs.Stats;
    try {
      stat = fs.lstatSync(candidatePath);
    } catch {
      throw coded(`File "${input.filePath}" does not exist in the target working tree.`, 'CONFLICT');
    }
    if (stat.isSymbolicLink() || !stat.isFile()) {
      throw coded(`File "${input.filePath}" is not a regular file in the target working tree.`, 'FORBIDDEN');
    }
    let realFile: string;
    try {
      realFile = fs.realpathSync.native(candidatePath);
    } catch {
      throw coded(`File "${input.filePath}" could not be resolved in the target working tree.`, 'CONFLICT');
    }
    if (!isInside(realRoot, realFile)) {
      throw coded(`File "${input.filePath}" resolves outside the target working tree.`, 'FORBIDDEN');
    }
    const realRel = path.relative(realRoot, realFile).replace(/\\/g, '/');
    const resolvedIssue = unsafePath(realRel, input.projectRel ?? '');
    if (resolvedIssue || EXTRA_SECRET_KEY_JSON_RE.test(realRel)) {
      throw coded(`Unsafe file path "${input.filePath}": ${resolvedIssue ?? 'This looks like a credentials file; Lattice Aspect never integrates or shows it.'}`, 'FORBIDDEN');
    }
    if (stat.size > MAX_ANNOTATION_VERIFY_BYTES) {
      throw coded(`File "${input.filePath}" exceeds the 10 MB annotation verification limit.`, 'CONFLICT');
    }
    fileBytes = fs.readFileSync(realFile);
  }

  const actualSnapshotSha = createHash('sha256').update(fileBytes).digest('hex');
  const lines = splitContentLines(fileBytes.toString('utf8'));
  if (input.startLine < 1 || input.endLine < input.startLine || input.endLine > lines.length) {
    throw coded(
      `Line range ${input.startLine}..${input.endLine} is out of range for "${input.filePath}" (${lines.length} line(s)).`,
      'INVALID_INPUT',
    );
  }
  if (input.snapshotSha !== undefined && input.snapshotSha.toLowerCase() !== actualSnapshotSha) {
    throw coded('Claimed snapshotSha does not match the actual file bytes for this annotation anchor.', 'CONFLICT');
  }
  const actualLineAnchorSha = computeLineAnchorSha(lines, input.startLine, input.endLine);
  if (input.lineAnchorContent !== undefined && computeLineAnchorSha(input.lineAnchorContent) !== actualLineAnchorSha) {
    throw coded('Claimed lineAnchorContent does not match the actual lines at this annotation anchor.', 'CONFLICT');
  }
  if (input.lineAnchorSha !== undefined && input.lineAnchorSha.toLowerCase() !== actualLineAnchorSha) {
    throw coded('Claimed lineAnchorSha does not match the actual lines at this annotation anchor.', 'CONFLICT');
  }

  return {
    revisionRef: verifiedCommit,
    ...(input.side === 'after' || input.snapshotSha !== undefined ? { snapshotSha: actualSnapshotSha } : {}),
    lineAnchorSha: actualLineAnchorSha,
    ...(effectiveWorktreeId ? { worktreeId: effectiveWorktreeId } : {}),
  };
}

interface VerifiedGitTreeBlob {
  readonly exists: boolean;
  readonly content?: string;
  readonly snapshotSha?: string;
}

async function inspectGitBlobAtCommitAsync(
  repoTop: string,
  commitOid: string,
  filePath: string,
): Promise<VerifiedGitTreeBlob> {
  const treeBuf = await execGitBufferInRepoAsync(repoTop, ['ls-tree', '-z', commitOid, '--', filePath]);
  if (treeBuf === undefined) {
    throw coded(`Unable to inspect git tree for "${filePath}" at commit ${commitOid.slice(0, 12)}.`, 'CONFLICT');
  }
  const entries = treeBuf.toString('utf8').split('\0').filter(Boolean);
  if (entries.length === 0) {
    return { exists: false };
  }
  if (entries.length !== 1) {
    throw coded(`File "${filePath}" does not resolve to a single regular file at commit ${commitOid.slice(0, 12)}.`, 'FORBIDDEN');
  }
  const match = /^(100644|100755) blob [0-9a-f]{40,64}\t([\s\S]+)$/.exec(entries[0]!);
  if (!match || match[2] !== filePath) {
    throw coded(`File "${filePath}" is not a regular file blob at commit ${commitOid.slice(0, 12)}.`, 'FORBIDDEN');
  }
  const blobBytes = await execGitBufferInRepoAsync(repoTop, ['show', '--end-of-options', `${commitOid}:${filePath}`]);
  if (blobBytes === undefined) {
    throw coded(`Unable to read git object "${filePath}" at commit ${commitOid.slice(0, 12)}.`, 'CONFLICT');
  }
  if (blobBytes.length > MAX_ANNOTATION_VERIFY_BYTES) {
    throw coded(`File "${filePath}" exceeds the 10 MB annotation verification limit.`, 'CONFLICT');
  }
  return {
    exists: true,
    content: blobBytes.toString('utf8'),
    snapshotSha: createHash('sha256').update(blobBytes).digest('hex'),
  };
}

interface VerifiedReconcileRevisionPair {
  readonly previousRevisionRef: string;
  readonly nextRevisionRef: string;
  readonly worktreeId?: string;
  readonly previousContent?: string;
  readonly newContent?: string;
  readonly previousSnapshotSha?: string;
  readonly nextSnapshotSha?: string;
  readonly unifiedDiff?: string;
  readonly fileDeleted: boolean;
}

async function verifyReconcileRevisionPairInRegisteredRepo(
  deps: SwarmRoutesDeps,
  repoTop: string,
  input: {
    readonly previousRevisionRef: string;
    readonly nextRevisionRef: string;
    readonly filePath: string;
    readonly projectRel?: string;
    readonly worktreeId?: string;
    readonly unifiedDiff?: string;
    readonly previousContent?: string;
    readonly newContent?: string;
    readonly previousSnapshotSha?: string | null;
    readonly nextSnapshotSha?: string;
    readonly fileDeleted?: boolean;
  },
): Promise<VerifiedReconcileRevisionPair> {
  const pathIssue = unsafePath(input.filePath, input.projectRel ?? '');
  if (pathIssue) {
    throw coded(`Unsafe file path "${input.filePath}": ${pathIssue}`, 'FORBIDDEN');
  }
  if (EXTRA_SECRET_KEY_JSON_RE.test(input.filePath)) {
    throw coded(`Unsafe file path "${input.filePath}": This looks like a credentials file; Lattice Aspect never integrates or shows it.`, 'FORBIDDEN');
  }

  const exactPrevRef = assertExactRevisionRef(input.previousRevisionRef, 'previousRevisionRef');
  const exactNextRef = assertExactRevisionRef(input.nextRevisionRef, 'nextRevisionRef');

  const effectiveWorktreeId = input.worktreeId?.trim() || undefined;
  if (effectiveWorktreeId) {
    await resolveRegisteredWorktreeForRepo(deps, repoTop, effectiveWorktreeId);
  }

  const [resolvedPrev, resolvedNext] = await Promise.all([
    execGitTextInRepoAsync(repoTop, ['rev-parse', '--verify', '--end-of-options', `${exactPrevRef}^{commit}`]),
    execGitTextInRepoAsync(repoTop, ['rev-parse', '--verify', '--end-of-options', `${exactNextRef}^{commit}`]),
  ]);
  if (!resolvedPrev) {
    throw coded(`previousRevisionRef "${exactPrevRef}" does not resolve to an existing commit in the registered repository.`, 'CONFLICT');
  }
  if (!resolvedNext) {
    throw coded(`nextRevisionRef "${exactNextRef}" does not resolve to an existing commit in the registered repository.`, 'CONFLICT');
  }
  const verifiedPrevCommit = resolvedPrev.toLowerCase();
  const verifiedNextCommit = resolvedNext.toLowerCase();
  if (verifiedPrevCommit !== exactPrevRef) {
    throw coded(`previousRevisionRef "${exactPrevRef}" did not resolve canonically to an exact commit OID.`, 'INVALID_INPUT');
  }
  if (verifiedNextCommit !== exactNextRef) {
    throw coded(`nextRevisionRef "${exactNextRef}" did not resolve canonically to an exact commit OID.`, 'INVALID_INPUT');
  }

  const [prevBlob, nextBlob] = await Promise.all([
    inspectGitBlobAtCommitAsync(repoTop, verifiedPrevCommit, input.filePath),
    inspectGitBlobAtCommitAsync(repoTop, verifiedNextCommit, input.filePath),
  ]);

  if (!prevBlob.exists && !nextBlob.exists) {
    throw coded(
      `File "${input.filePath}" does not exist in either ${verifiedPrevCommit.slice(0, 12)} or ${verifiedNextCommit.slice(0, 12)}.`,
      'CONFLICT',
    );
  }

  const verifiedFileDeleted = !nextBlob.exists;
  let verifiedUnifiedDiff: string | undefined;
  if (prevBlob.exists && nextBlob.exists) {
    const diffBuf = await execGitBufferInRepoAsync(repoTop, [
      '-c',
      'core.hooksPath=',
      'diff',
      '--no-ext-diff',
      '--no-textconv',
      '--no-color',
      '-U0',
      verifiedPrevCommit,
      verifiedNextCommit,
      '--',
      input.filePath,
    ]);
    if (diffBuf === undefined) {
      throw coded('Unable to compute verified git diff between previousRevisionRef and nextRevisionRef.', 'CONFLICT');
    }
    verifiedUnifiedDiff = diffBuf.toString('utf8');
  }

  // Never trust caller-forged claims: fail closed (409 CONFLICT) on any mismatch against verified git truth.
  if (input.fileDeleted === true && !verifiedFileDeleted) {
    throw coded('Claimed fileDeleted=true conflicts with verified git state: file exists in nextRevisionRef.', 'CONFLICT');
  }
  if (input.fileDeleted === false && verifiedFileDeleted) {
    throw coded('Claimed fileDeleted=false conflicts with verified git state: file does not exist in nextRevisionRef.', 'CONFLICT');
  }
  if (input.previousSnapshotSha !== undefined) {
    if (input.previousSnapshotSha === null) {
      if (prevBlob.exists) {
        throw coded('Claimed previousSnapshotSha=null conflicts with verified git object at previousRevisionRef.', 'CONFLICT');
      }
    } else if (!prevBlob.exists || input.previousSnapshotSha.toLowerCase() !== prevBlob.snapshotSha) {
      throw coded('Claimed previousSnapshotSha does not match verified git object at previousRevisionRef.', 'CONFLICT');
    }
  }
  if (input.nextSnapshotSha !== undefined) {
    if (!nextBlob.exists || input.nextSnapshotSha.toLowerCase() !== nextBlob.snapshotSha) {
      throw coded('Claimed nextSnapshotSha does not match verified git object at nextRevisionRef.', 'CONFLICT');
    }
  }
  if (input.previousContent !== undefined) {
    if (!prevBlob.exists || input.previousContent !== prevBlob.content) {
      throw coded('Claimed previousContent does not match verified git object at previousRevisionRef.', 'CONFLICT');
    }
  }
  if (input.newContent !== undefined) {
    if (!nextBlob.exists || input.newContent !== nextBlob.content) {
      throw coded('Claimed newContent does not match verified git object at nextRevisionRef.', 'CONFLICT');
    }
  }
  if (input.unifiedDiff !== undefined && verifiedUnifiedDiff !== undefined) {
    const claimedHunks = parseHunks(input.unifiedDiff);
    const actualHunks = parseHunks(verifiedUnifiedDiff);
    const claimedDelta = claimedHunks.reduce((acc, h) => acc + (h.newLines - h.oldLines), 0);
    const actualDelta = actualHunks.reduce((acc, h) => acc + (h.newLines - h.oldLines), 0);
    if ((claimedHunks.length === 0) !== (actualHunks.length === 0) || claimedDelta !== actualDelta) {
      throw coded('Claimed unifiedDiff conflicts with verified git diff between revisions.', 'CONFLICT');
    }
  }

  return {
    previousRevisionRef: verifiedPrevCommit,
    nextRevisionRef: verifiedNextCommit,
    ...(effectiveWorktreeId ? { worktreeId: effectiveWorktreeId } : {}),
    ...(prevBlob.content !== undefined ? { previousContent: prevBlob.content } : {}),
    ...(nextBlob.content !== undefined ? { newContent: nextBlob.content } : {}),
    ...(prevBlob.snapshotSha !== undefined ? { previousSnapshotSha: prevBlob.snapshotSha } : {}),
    ...(nextBlob.snapshotSha !== undefined ? { nextSnapshotSha: nextBlob.snapshotSha } : {}),
    ...(verifiedUnifiedDiff !== undefined ? { unifiedDiff: verifiedUnifiedDiff } : {}),
    fileDeleted: verifiedFileDeleted,
  };
}

async function resolveRegisteredProjectAnnotationBoundary(
  deps: SwarmRoutesDeps,
  projectId: string,
  repositoryKey: string,
  callerProjectRel: string | undefined,
  options: { readonly requireVerifiedGitRepo?: boolean } = {},
): Promise<{ readonly projectRel?: string; readonly repoTop?: string }> {
  assertSafeProjectRel(callerProjectRel);
  const requireVerified = options.requireVerifiedGitRepo === true;
  const contractId = toContractProjectId(projectId);
  const matched = deps.getProjects().find((p) => p.id === projectId || toContractProjectId(p.id) === contractId);
  const projectRoot = matched?.rootPath?.trim();
  if (!matched || !projectRoot) {
    if (requireVerified) {
      throw coded('Annotation project is not registered or has no accessible repository root.', 'FORBIDDEN');
    }
    return callerProjectRel !== undefined ? { projectRel: callerProjectRel } : {};
  }

  const rootExists = fs.existsSync(projectRoot);
  if (requireVerified && !rootExists) {
    throw coded('Registered project repository root is unavailable on disk.', 'UNAVAILABLE');
  }

  const gitTop = rootExists ? await resolveGitTopLevelAsync(projectRoot) : undefined;
  if (requireVerified && (!gitTop || !fs.existsSync(gitTop))) {
    throw coded(
      'Registered project path is not inside an accessible git repository; refusing unverified annotation anchor.',
      'CONFLICT',
    );
  }
  const repoTop = gitTop ?? projectRoot;
  const canonicalRepoTop = canonicalRepositoryKey(repoTop);
  const canonicalProjectRoot = canonicalRepositoryKey(projectRoot);

  const realTop = realpathLenientForBoundary(repoTop);
  const realProj = realpathLenientForBoundary(projectRoot);
  const rawRel = path.relative(realTop, realProj).replace(/\\/g, '/').replace(/\/+$/, '');
  const resolvedProjectRel = !rawRel || rawRel === '.' || rawRel.startsWith('..') || path.isAbsolute(rawRel)
    ? ''
    : rawRel;

  const normalizedInputRepo = normalizeRepositoryKey(repositoryKey);
  const allowedRepoKeys = new Set<string>([
    canonicalRepoTop,
    canonicalProjectRoot,
    matched.id,
    toContractProjectId(matched.id),
    `repo:${matched.id}`,
  ]);
  if (!allowedRepoKeys.has(normalizedInputRepo)) {
    throw coded('Repository key does not belong to the registered project.', 'FORBIDDEN');
  }

  if (callerProjectRel !== undefined) {
    const normalizedCallerRel = callerProjectRel.trim().replace(/\\/g, '/').replace(/\/+$/, '');
    const matches = process.platform === 'win32'
      ? normalizedCallerRel.toLowerCase() === resolvedProjectRel.toLowerCase()
      : normalizedCallerRel === resolvedProjectRel;
    if (!matches) {
      throw coded('Provided projectRel conflicts with the registered project boundary.', 'FORBIDDEN');
    }
  }

  return {
    ...(resolvedProjectRel ? { projectRel: resolvedProjectRel } : {}),
    ...(gitTop && fs.existsSync(gitTop) ? { repoTop: gitTop } : {}),
  };
}

function buildPendingMailCountMap(orch: OrchestrationV2Facade): Map<string, number> {
  const rows = orch.db.rawDb
    .prepare("SELECT recipient_agent_id, COUNT(*) AS cnt FROM mailbox WHERE status = 'pending' GROUP BY recipient_agent_id")
    .all() as Array<{ recipient_agent_id: string; cnt: number }>;
  return new Map(rows.map((r) => [r.recipient_agent_id, Number(r.cnt)]));
}

interface RecentMailboxRow {
  id: string;
  recipient_agent_id: string;
  sender_kind: MailboxMessageRecord['senderKind'];
  sender_id: string;
  run_id: string | null;
  task_id: string | null;
  dispatch_id: string | null;
  kind: MailboxMessageRecord['kind'];
  payload_json: string;
  status: MailboxMessageRecord['status'];
  created_at: string;
  delivered_at: string | null;
}

function listRecentMailboxSummaries(orch: OrchestrationV2Facade): SwarmMailboxSummary[] {
  const rows = orch.db.rawDb
    .prepare(
      `SELECT id, recipient_agent_id, sender_kind, sender_id, run_id, task_id, dispatch_id,
              kind, payload_json, status, created_at, delivered_at
       FROM mailbox
       ORDER BY created_at DESC, rowid DESC
       LIMIT ?`,
    )
    .all(MAX_RECENT_MAILBOX) as unknown as RecentMailboxRow[];
  return rows.map((row) => ({
    id: row.id,
    recipientAgentId: row.recipient_agent_id,
    senderKind: row.sender_kind,
    senderId: redactSecrets(row.sender_id).slice(0, 120),
    ...(row.run_id !== null ? { runId: row.run_id } : {}),
    ...(row.task_id !== null ? { taskId: row.task_id } : {}),
    ...(row.dispatch_id !== null ? { dispatchId: row.dispatch_id } : {}),
    kind: row.kind,
    status: row.status,
    summary: extractMailboxPayloadSummary(row.payload_json, 300),
    createdAt: row.created_at,
    ...(row.delivered_at !== null ? { deliveredAt: row.delivered_at } : {}),
  }));
}

interface RecentReviewRow {
  id: string;
  project_id: string;
  task_id: string | null;
  reviewer_agent_id: string;
  target_ref: string;
  snapshot_sha: string | null;
  artifact_ids_json: string;
  acceptance_criteria_snapshot_json: string;
  verdict: ReviewRecord['verdict'];
  created_at: string;
  updated_at: string;
}

function listRecentReviewsWithFindings(orch: OrchestrationV2Facade): SwarmReviewWithFindings[] {
  const rows = orch.db.rawDb
    .prepare(
      `SELECT id, project_id, task_id, reviewer_agent_id, target_ref, snapshot_sha,
              artifact_ids_json, acceptance_criteria_snapshot_json, verdict, created_at, updated_at
       FROM reviews
       ORDER BY updated_at DESC, rowid DESC
       LIMIT ?`,
    )
    .all(MAX_RECENT_REVIEWS) as unknown as RecentReviewRow[];

  return rows.map((row) => ({
    id: row.id,
    projectId: row.project_id,
    ...(row.task_id !== null ? { taskId: row.task_id } : {}),
    reviewerAgentId: row.reviewer_agent_id,
    targetRef: redactSecrets(row.target_ref),
    ...(row.snapshot_sha !== null ? { snapshotSha: row.snapshot_sha } : {}),
    artifactIds: JSON.parse(row.artifact_ids_json) as string[],
    acceptanceCriteriaSnapshot: (JSON.parse(row.acceptance_criteria_snapshot_json) as string[]).map((c) => redactSecrets(c)),
    verdict: row.verdict,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    findings: orch.reviews.listFindings(row.id).map(sanitizeFinding),
  }));
}

/** The engine's phase for the Swarm screens: a host without the getter (a test's stand-in) reads from the facade alone. */
function orchestrationPhaseOf(hosts: SwarmNativeHostsLike | undefined, ready: boolean): Pick<SwarmStateResponse, 'orchestrationPhase' | 'orchestrationProblem'> {
  if (ready) return { orchestrationPhase: 'ready' };
  const phase = hosts?.orchestrationV2Phase;
  if (!phase) return { orchestrationPhase: 'off' };
  return { orchestrationPhase: phase.phase, ...(phase.reason ? { orchestrationProblem: redactSecrets(phase.reason).slice(0, 300) } : {}) };
}

function buildSwarmState(deps: SwarmRoutesDeps): SwarmStateResponse {
  const hosts = deps.getNativeHosts();
  const orch = hosts?.orchestrationV2;
  const pauseReasonRaw = deps.getPause?.()?.holding();
  const pauseReason = pauseReasonRaw ? redactSecrets(pauseReasonRaw).slice(0, 300) : undefined;
  const rawProjects = deps.getProjects();
  const projectsById = new Map(rawProjects.map((p) => [p.id, redactSecrets(p.name).slice(0, 120)] as const));
  const projects: SwarmProjectSummary[] = rawProjects.map((p) => ({
    id: p.id,
    contractId: toContractProjectId(p.id),
    name: redactSecrets(p.name).slice(0, 120),
  }));

  const rawSessions = deps.getManaged()?.list() ?? [];
  const pendingMailByAgent = orch ? buildPendingMailCountMap(orch) : new Map<string, number>();

  const runs: SwarmRunWithTasks[] = orch
    ? orch.runs.listRecentRuns(MAX_RECENT_RUNS).map((run) => {
        const dispatches = orch.runs.listDispatches({ runId: run.id });
        // who worked each task: its assignment, or else the agent its latest dispatch went to (2026-12-10). A dispatch
        // does not assign the task (a later dispatch with no agent named still gets a fresh worker, R11a), so the screen
        // and Send back to fix read it from the dispatches.
        const lastWorker = new Map<string, string>();
        for (const d of dispatches) if (d.taskId) lastWorker.set(d.taskId, d.agentId);
        const tasks = orch.runs.listTasks(run.id).slice(0, MAX_TASKS_PER_RUN).map((t) => {
          const workedBy = t.assignedAgentId ?? lastWorker.get(t.id);
          return { ...sanitizeTask(t), ...(workedBy ? { workedByAgentId: workedBy } : {}) };
        });
        const removedAgentIds = orch.listRemovedAgents(run.id);
        const removedSet = new Set(removedAgentIds);
        const runningAgentIds = orch.listRunningAgentIds(run.id);
        const activeAgents = new Set<string>(runningAgentIds);
        if (run.coordinatorAgentId && !removedSet.has(run.coordinatorAgentId)) {
          activeAgents.add(run.coordinatorAgentId);
        }
        for (const t of tasks) {
          if (t.assignedAgentId && !removedSet.has(t.assignedAgentId) && t.status !== 'completed' && t.status !== 'failed' && t.status !== 'cancelled') {
            activeAgents.add(t.assignedAgentId);
          }
        }
        const activeDispatches: SwarmDispatchSummary[] = dispatches
          .filter((d) => d.resultState === 'pending' || d.executionState === 'running' || d.executionState === 'uncertain')
          .map((d) => ({
            id: d.id,
            ...(d.taskId ? { taskId: d.taskId } : {}),
            agentId: d.agentId,
            operationId: d.operationId,
            attempt: d.attempt,
            resultState: d.resultState,
            executionState: d.executionState,
            resourceState: d.resourceState,
            isRunning: d.executionState === 'running' && d.resultState === 'pending',
            isUncertain: d.executionState === 'uncertain' || d.resourceState === 'release_unconfirmed',
            updatedAt: d.updatedAt,
          }));
        const uncertainDispatches = orch.runs.listDispatchesNeedingRecovery({ runId: run.id });
        const hasUncertainCustody = uncertainDispatches.some((u) => u.executionUncertain || u.resourceReleaseUnconfirmed)
          || orch.hasUncertainCustody(run.id);
        const canStop = (run.status === 'pending' || run.status === 'running' || run.status === 'paused')
          || runningAgentIds.length > 0
          || hasUncertainCustody;
        const canReassignLead = (run.status === 'pending' || run.status === 'paused' || run.status === 'cancelled')
          && runningAgentIds.length === 0
          && !hasUncertainCustody;
        const teamId = orch.getRunTeamId(run.id);
        const runMeta = orch.getRunMeta(run.id);
        const bindings = orch.listRunAgents(run.id).map((b) => ({
          ...b,
          worktreePath: redactSecrets(b.worktreePath).slice(0, 400),
          ...(b.branch ? { branch: redactSecrets(b.branch).slice(0, 200) } : {}),
          ...(b.preservedIdentity
            ? {
                preservedIdentity: {
                  ...b.preservedIdentity,
                  title: redactSecrets(b.preservedIdentity.title).slice(0, 120),
                  ...(b.preservedIdentity.cwd ? { cwd: redactSecrets(b.preservedIdentity.cwd).slice(0, 400) } : {}),
                },
              }
            : {}),
        }));
        const rawGrant = orch.getRunGrant(run.id);
        const grantSummary = rawGrant ? summarizeRunGrant(rawGrant, orch.getRunUsageCounts(run.id)) : undefined;
        const leadAgentId = run.coordinatorAgentId;
        const leadBinding = leadAgentId ? bindings.find((b) => b.agentId === leadAgentId) : undefined;
        const leadMode: SwarmLeadMode | undefined = runMeta?.leadMode
          ?? (leadAgentId ? (leadBinding?.kind === 'scoped_worker' ? 'scoped' : 'existing') : undefined);
        return {
          ...sanitizeRun(run),
          origin: runMeta?.origin ?? 'agent',
          ...(runMeta?.createdBy ? { createdBy: runMeta.createdBy } : {}),
          ...(runMeta?.objective ? { objective: runMeta.objective } : {}),
          ...(runMeta?.baseBranch ? { baseBranch: runMeta.baseBranch } : {}),
          ...(leadAgentId ? { leadAgentId } : {}),
          ...(leadMode ? { leadMode } : {}),
          ...(runMeta?.leadLabel ? { leadLabel: runMeta.leadLabel } : {}),
          ...(runMeta?.leadProvider ? { leadProvider: runMeta.leadProvider } : {}),
          ...(grantSummary ? { grant: grantSummary } : {}),
          bindings,
          hasUncertainCustody,
          canReassignLead,
          tasks,
          activeDispatches,
          activeAgentIds: [...activeAgents],
          runningAgentIds,
          removedAgentIds,
          canStop,
          uncertainDispatches,
          uncertainParticipants: orch.dispatcher.uncertainParticipants(run.id),
          needsCoordinatorReview: Boolean(!leadAgentId && runMeta?.reviewed?.roster[0]?.sessionId
            && orch.isAgentRemovedFromRun(run.id, runMeta.reviewed.roster[0].sessionId)),
          ...(teamId ? { teamId } : {}),
        };
      })
    : [];

  const agents: SwarmAgentSummary[] = [];
  const legacyIdCounts = new Map<string, number>();
  for (const session of rawSessions) {
    if (session.provider === 'cursor' || !isAllowedBackend(session.provider)) continue;
    const legacyId = toLegacyPersistentAgentId(session.id);
    legacyIdCounts.set(legacyId, (legacyIdCounts.get(legacyId) ?? 0) + 1);
  }
  // Strictly read-only: GET /native-hosts/swarm/state must never mutate SQLite.
  for (const session of rawSessions) {
    if (session.provider === 'cursor' || !isAllowedBackend(session.provider)) continue;
    const agentId = toPersistentAgentId(session.id);
    const legacyId = toLegacyPersistentAgentId(session.id);
    const legacyUnique = legacyId !== agentId && legacyIdCounts.get(legacyId) === 1;
    const idsForSession = legacyUnique ? [agentId, legacyId] : [agentId];
    const existingCap = orch
      ? (orch.wakeNegotiator.getCapability(agentId) ?? (legacyUnique ? orch.wakeNegotiator.getCapability(legacyId) : undefined))
      : undefined;
    const wakeMode: WakeCapabilityMode = session.archivedAt
      ? 'disconnected'
      : (existingCap?.mode ?? 'native_managed');
    let pendingMailCount = 0;
    for (const idCandidate of idsForSession) {
      pendingMailCount += pendingMailByAgent.get(idCandidate) ?? 0;
    }
    const activeRunIds = runs
      .filter((r) => r.activeAgentIds.some((id) => idsForSession.includes(id)))
      .map((r) => r.id);
    const runningInRunIds = runs
      .filter((r) => r.runningAgentIds.some((id) => idsForSession.includes(id)))
      .map((r) => r.id);
    const legacyRowsPresent = orch && legacyUnique
      ? Boolean(orch.db.rawDb.prepare('SELECT 1 AS ok FROM agents WHERE id = ? LIMIT 1').get(legacyId))
      : false;
    const cfg = session.config;
    const currentPermissions = session.archivedAt ? 'Archived' : cfg ? [
      ROLE_LABEL[cfg.role ?? (cfg.policy === 'workspace' ? 'edit' : 'review')],
      ACCESS_LABEL[effectiveAccess(session.provider, cfg)], APPROVALS_LABEL[effectiveApprovals(session.provider, cfg)],
      'Network ' + NETWORK_LABEL[participantNetwork(session.provider, cfg)], extraScopeWords(cfg),
    ].filter(Boolean).join(' · ') : undefined;
    agents.push({
      agentId,
      managedSessionId: session.id,
      ...(currentPermissions ? { currentPermissions } : {}),
      title: redactSecrets(session.title).trim().slice(0, 120) || 'Managed Agent',
      provider: session.provider,
      ...(session.projectId ? { projectId: session.projectId } : {}),
      ...(session.projectId && projectsById.has(session.projectId) ? { projectName: projectsById.get(session.projectId) } : {}),
      execution: session.execution ?? 'idle',
      wakeMode,
      pendingMailCount,
      ...(activeRunIds.length > 0 ? { activeRunIds } : {}),
      ...(runningInRunIds.length > 0 ? { runningInRunIds, canStop: true } : {}),
      ...(legacyRowsPresent ? { legacyAgentIds: [legacyId] } : {}),
    });
  }
  if (orch) {
    const ownerRow = orch.db.rawDb
      .prepare('SELECT id, display_name FROM agents WHERE id = ?')
      .get(OWNER_REVIEW_AGENT_ID) as { id: string; display_name: string } | undefined;
    if (ownerRow) {
      const ownerCap = orch.wakeNegotiator.resolveCapability(OWNER_REVIEW_AGENT_ID);
      agents.push({
        agentId: OWNER_REVIEW_AGENT_ID,
        title: redactSecrets(ownerRow.display_name).slice(0, 120) || 'Owner',
        provider: 'local',
        execution: 'idle',
        wakeMode: ownerCap.mode,
        pendingMailCount: pendingMailByAgent.get(OWNER_REVIEW_AGENT_ID) ?? 0,
      });
    }
  }

  const mailbox: SwarmMailboxSummary[] = orch ? listRecentMailboxSummaries(orch) : [];
  const reviews: SwarmReviewWithFindings[] = orch
    ? listRecentReviewsWithFindings(orch)
    : hosts?.revisionReviews
      ? hosts.revisionReviews.listReviews().slice(-MAX_RECENT_REVIEWS).reverse().map((rev) => ({
          ...rev,
          targetRef: redactSecrets(rev.targetRef),
          acceptanceCriteriaSnapshot: rev.acceptanceCriteriaSnapshot.map((c) => redactSecrets(c)),
          findings: hosts.revisionReviews!.listFindings({ reviewId: rev.id }).map(sanitizeFinding),
        }))
      : [];
  const decisions: SanitizedProjectDecision[] = orch
    ? orch.decisions.listRecentDecisions(MAX_RECENT_DECISIONS).map(sanitizeDecision)
    : hosts?.revisionReviews
      ? hosts.revisionReviews.listRecentDecisions(MAX_RECENT_DECISIONS).map(sanitizeDecision)
      : [];

  const quarantinedScopes = [...(hosts?.supervisedRuntimeHost?.listQuarantinedScopes() ?? [])];
  const uncertainItems = orch ? orch.listUncertainItems() : [];

  return {
    capturedAt: new Date().toISOString(),
    authoritativeStore: 'legacy-json',
    paused: Boolean(pauseReason),
    ...(pauseReason ? { pauseReason } : {}),
    orchestrationEnabled: Boolean(orch),
    ...orchestrationPhaseOf(hosts, Boolean(orch)),
    worktreePoolEnabled: Boolean(hosts?.worktreePool || hosts?.revisionReviews),
    runtimeHostEnabled: Boolean(hosts?.supervisedRuntimeHost),
    issuesEnabled: Boolean(deps.getIssues()),
    projects,
    agents,
    runs,
    mailbox,
    reviews,
    decisions,
    quarantinedScopes,
    uncertainItems,
  };
}

/**
 * Registers all 16 owner-guarded Lattice Aspect swarm orchestration, mailbox, review, decision,
 * annotation, and runtime-host quarantine HTTP routes under `/native-hosts/swarm/*`.
 */
export function registerSwarmRoutes(api: Hono, deps: SwarmRoutesDeps): void {
  const issueCreator = createIssueServiceBacklogAdapter({
    getIssues: deps.getIssues,
    getProjects: deps.getProjects,
  });

  // 1. GET /native-hosts/swarm/state
  api.get('/native-hosts/swarm/state', (c) => {
    try {
      return c.json(buildSwarmState(deps));
    } catch (err) {
      return swarmFail(c, err);
    }
  });

  const resolveServerAgentDefaults = (): AgentDefaults | undefined => {
    if (deps.getAgentDefaults) return deps.getAgentDefaults();
    return getLiveAgentDefaultsForSwarm({
      db: deps.getNativeHosts()?.orchestrationV2?.db,
      managed: deps.getManaged?.(),
    });
  };

  const buildExistingSessionMap = (orch?: OrchestrationV2Facade): Map<string, SwarmExistingSessionLike> => {
    const sessions = deps.getManaged()?.list() ?? [];
    const map = new Map<string, SwarmExistingSessionLike>();
    for (const s of sessions) {
      const entry: SwarmExistingSessionLike = {
        id: s.id,
        provider: s.provider,
        title: s.title,
        ...(s.config ? { config: s.config } : {}),
      };
      map.set(s.id, entry);
      map.set(toPersistentAgentId(s.id), entry);
      map.set(toLegacyPersistentAgentId(s.id), entry);
    }
    if (orch) {
      for (const s of sessions) {
        const resolved = resolvePersistentAgentId(s.id, sessions, orch.wakeNegotiator);
        if (resolved.ok) {
          const entry: SwarmExistingSessionLike = {
            id: s.id,
            provider: s.provider,
            title: s.title,
            ...(s.config ? { config: s.config } : {}),
          };
          map.set(resolved.canonicalAgentId, entry);
          map.set(resolved.id, entry);
        }
      }
    }
    return map;
  };

  // Re-read the same Gemini rules as the turn driver at both boundaries. A stale or missing browser
  // measurement cannot admit a restricted participant or helper after hooks or plugins appear.
  const restrictedProblems = (team: z.infer<typeof previewPermissionsBodySchema>) => {
    const out: Partial<Record<SwarmRuntime, string>> = {};
    for (const rt of SWARM_RUNTIMES) {
      const reason = team.restrictedUnavailable?.[rt];
      if (reason?.trim()) out[rt] = reason;
    }
    if (deps.getGeminiRestrictedProblem && ([team.coordinator, ...team.teammates].some(p => p.source.provider === 'antigravity')
      || (team.rules.helpers && (!team.availableRuntimes?.length || team.availableRuntimes.includes('antigravity'))))) {
      const reason = deps.getGeminiRestrictedProblem();
      if (reason) out.antigravity = reason;
      else delete out.antigravity;
    }
    return out;
  };

  // New participants need an isolated checkout. Unlike an ordinary team, Swarm cannot fall back to
  // sharing a non-Git folder. Only inspect registered projects and never initialize or change them here.
  const projectProblem = async (projectId: string | undefined, team: z.infer<typeof previewPermissionsBodySchema>) => {
    if (!projectId || !deps.getWorktrees || ![team.coordinator, ...team.teammates].some(t => t.source.kind === 'new')) return;
    const project = deps.getProjects().find(p => !p.archived && (p.id === projectId || toContractProjectId(p.id) === projectId));
    if (!project?.rootPath) return 'Select a project with a folder on this PC. New agents need separate Git copies.';
    const worktrees = deps.getWorktrees();
    if (!worktrees) return 'Separate Git copies are unavailable. Check the project and try again.';
    const result = await worktrees.available(project.rootPath);
    if (!result.ok) return result.reason.includes('not a git repository')
      ? 'New agents need a Git repository for their separate copies. Choose a Git project, or initialize Git in this project folder and check again. Nothing was changed.'
      : result.reason;
  };

  // 1b. POST /native-hosts/swarm/preview-permissions (read-only: starts, sends and grants nothing)
  api.post('/native-hosts/swarm/preview-permissions', async (c) => {
    try {
      const body = await parseJsonBody(c, previewPermissionsBodySchema.extend({ projectId: z.string().trim().min(1).max(160).optional() }));
      const projectIssue = await projectProblem(body.projectId, body);
      const orch = deps.getNativeHosts()?.orchestrationV2;
      const defaults = resolveServerAgentDefaults();
      const existingSessions = buildExistingSessionMap(orch);
      const restrictedUnavailable = restrictedProblems(body);
      const preview: SwarmPermissionsPreview = resolveSwarmPermissionsPreview({
        geminiStandard: body.geminiStandard,
        coordinator: body.coordinator,
        teammates: body.teammates,
        rules: body.rules,
        ...(defaults ? { defaults } : {}),
        existingSessions,
        ...(restrictedUnavailable ? { restrictedUnavailable } : {}),
        ...(body.availableRuntimes ? { availableRuntimes: body.availableRuntimes } : {}),
      });
      return c.json({ preview, ...(projectIssue ? { projectProblem: projectIssue } : {}) });
    } catch (err) {
      return swarmFail(c, err);
    }
  });

  // 2. POST /native-hosts/swarm/runs
  api.post('/native-hosts/swarm/runs', async (c) => {
    // the run this request made, so a refusal after it (its Coordinator could not be made) does not leave a Draft behind
    let madeRunId: string | undefined;
    let madeBy: OrchestrationV2Facade | undefined;
    try {
      deps.requireApproval(c);
      const orch = requireOrchestration(deps);
      const input = await parseJsonBody(c, createRunBodySchema);
      if (input.plannedTeam?.geminiStandard && (!input.expectedPreview || !input.expectedConsentFingerprint
        || input.newAgentAccess === 'restricted' || input.plannedTeam.rules.newAgents === 'copy'
        || ![input.plannedTeam.coordinator, ...input.plannedTeam.teammates].some(t => t.source.kind === 'new' && t.source.provider === 'antigravity'))) {
        throw coded('Review Gemini access in Ground rules before starting this team.', 'CONFLICT');
      }
      const origin: SwarmRunOrigin = input.origin ?? 'user';
      const leadProvider = parseOptionalBackendProvider(input.leadSpec?.provider);

      // The owner Q2 ruling (2026-12-08): validate finite future expiresAt BEFORE persisting any run when an inline grant is provided.
      if (input.grant) {
        assertValidFutureGrantExpiry(input.grant.expiresAt);
      }

      // P1-1 (Orion Q2) + BB-3: fail closed BEFORE persisting any run when initialStatus='running' lacks an active RunGrant or Lead Agent.
      if (input.initialStatus === 'running') {
        if (!input.grant) {
          throw coded(
            'Cannot create a running swarm without an authorized RunGrant; owner run-grant authorization is required before starting a run.',
            'AUTHORITY_DENIED',
          );
        }
        if (!input.coordinatorAgentId && input.leadMode !== 'scoped') {
          throw coded(
            'Cannot create a running swarm without an assigned Lead Agent; assign a Lead Agent before starting.',
            'CONFLICT',
          );
        }
      }

      if (input.plannedTeam) {
        const problem = await projectProblem(input.projectId, input.plannedTeam);
        if (problem) throw coded(problem, 'CONFLICT');
      }
      const grantAttachIds = input.grant?.attachAgentIds ?? [];
      const topAttachIds = input.attachAgentIds ?? [];
      const allAttachIds = [...new Set([...grantAttachIds, ...topAttachIds])];
      const hasAttachAgents = allAttachIds.length > 0;
      const hasAllowedAgents = Boolean(input.grant?.allowedAgentIds && input.grant.allowedAgentIds.length > 0);
      if (input.coordinatorAgentId) {
        assertNotRetiredCursorTarget(input.coordinatorAgentId, deps);
      }
      if (hasAttachAgents) {
        for (const attachId of allAttachIds) {
          assertNotRetiredCursorTarget(attachId, deps);
        }
      }
      if (hasAllowedAgents) {
        for (const allowedId of input.grant!.allowedAgentIds!) {
          assertNotRetiredCursorTarget(allowedId, deps);
        }
      }
      let reviewed: ReviewedPermissions | undefined;
      // Start-time consent verification (LA-10): recompute live effective scope using authoritative server
      // agentDefaults & live attached sessions BEFORE mutating the registry, creating any run, or provisioning any agent.
      if (input.expectedConsentFingerprint !== undefined || input.expectedPreview !== undefined) {
        const defaults = resolveServerAgentDefaults();
        const existingSessions = buildExistingSessionMap(orch);
        let livePreview: SwarmPermissionsPreview;
        const restrictedUnavailable = input.plannedTeam ? restrictedProblems(input.plannedTeam) : undefined;
        if (input.plannedTeam) {
          const effectiveNewAgents: 'mine' | 'copy' = input.newAgentAccess === 'restricted'
            ? 'copy'
            : (input.plannedTeam.rules.newAgents ?? 'mine');
          livePreview = resolveSwarmPermissionsPreview({
            geminiStandard: input.plannedTeam.geminiStandard,
            coordinator: input.plannedTeam.coordinator,
            teammates: input.plannedTeam.teammates,
            rules: { ...input.plannedTeam.rules, newAgents: effectiveNewAgents },
            ...(defaults ? { defaults } : {}),
            existingSessions,
            ...(restrictedUnavailable ? { restrictedUnavailable } : {}),
            ...(input.plannedTeam.availableRuntimes ? { availableRuntimes: input.plannedTeam.availableRuntimes } : {}),
          });
        } else {
          const coordSession = input.coordinatorAgentId ? existingSessions.get(input.coordinatorAgentId) : undefined;
          const coordProvider: SwarmRuntime = (coordSession && isAllowedBackend(coordSession.provider) ? coordSession.provider : undefined)
            ?? (leadProvider ?? 'claude');
          const coordinator: SwarmParticipantSpec = input.coordinatorAgentId
            ? {
                role: 'coordinator',
                label: 'Coordinator',
                source: { kind: 'existing', agentId: input.coordinatorAgentId, title: coordSession?.title ?? 'Coordinator', provider: coordProvider },
              }
            : {
                role: 'coordinator',
                label: input.leadSpec?.label ?? 'Coordinator',
                source: { kind: 'new', provider: leadProvider ?? 'claude' },
              };
          const teammates: SwarmParticipantSpec[] = allAttachIds.map((agentId) => {
            const s = existingSessions.get(agentId);
            const provider: SwarmRuntime = s && isAllowedBackend(s.provider) ? s.provider : 'claude';
            return {
              role: 'builder',
              label: s?.title ?? agentId,
              source: { kind: 'existing', agentId, title: s?.title ?? agentId, provider },
            };
          });
          livePreview = resolveSwarmPermissionsPreview({
            coordinator,
            teammates,
            rules: {
              edit: true,
              helpers: Boolean(input.grant?.allowScopedWorkers),
              maxAgents: input.grant?.maxAgents ?? Math.max(1, teammates.length + 1),
              newAgents: input.newAgentAccess === 'restricted' ? 'copy' : 'mine',
            },
            ...(defaults ? { defaults } : {}),
            existingSessions,
          });
        }
        const check = detectScopeBroadening(
          {
            ...(input.expectedConsentFingerprint !== undefined ? { expectedConsentFingerprint: input.expectedConsentFingerprint } : {}),
            ...(input.expectedPreview !== undefined ? { expectedPreview: input.expectedPreview as SwarmConsentSnapshot } : {}),
          },
          livePreview,
        );
        if (input.plannedTeam?.geminiStandard && input.expectedConsentFingerprint !== livePreview.aggregate.consentFingerprint) {
          throw coded('Gemini access or the team changed. Review Ground rules again.', 'CONFLICT');
        }
        if (check.broadened) {
          return c.json(
            {
              code: 'SCOPE_BROADENED',
              error: `Permissions broadened since you reviewed Ground rules: ${check.reasons.join(' ')} Review Ground rules again before starting.`,
              reasons: check.reasons,
              preview: livePreview,
            },
            409,
          );
        }
        if (input.plannedTeam) {
          reviewed = reviewedPermissions(livePreview, { ...input.plannedTeam, restrictedUnavailable }, existingSessions);
          // Confirm every selected model before creating any part of the run. Recheck at provisioning too.
          const managed = deps.getManaged();
          const selected = reviewed.roster.filter(member => member.model);
          await Promise.all([...new Set(selected.map(member => member.provider))].map(async provider => {
            const current = await managed?.catalog?.(provider, true).catch(() => undefined);
            if (!current || current.unavailable || selected.some(m => m.provider === provider && !current.models.some(row => row.id === m.model))) {
              throw coded(`A reviewed model for ${provider} is unavailable. Refresh models and review the team again.`, 'CONFLICT');
            }
          }));
          const [lead, ...team] = reviewed.roster;
          const attached = new Set(allAttachIds.map(id => existingSessions.get(id)?.id));
          const existing = team.filter(p => p.sessionId);
          const leadMatches = lead && (lead.sessionId
            ? !!input.coordinatorAgentId && existingSessions.get(input.coordinatorAgentId)?.id === lead.sessionId
            : !input.coordinatorAgentId && input.leadMode === 'scoped' && lead.provider === leadProvider);
          if (!leadMatches || attached.size !== existing.length || existing.some(p => !attached.has(p.sessionId))) {
            throw coded('The team differs from the reviewed Ground rules. Review the team again.', 'CONFLICT');
          }
        }
      }

      if (input.coordinatorAgentId || hasAttachAgents || hasAllowedAgents || input.leadMode === 'scoped') {
        syncRegistryForMutation(orch, deps);
      }
      const managedSessions = deps.getManaged()?.list() ?? [];
      const existingLeadResolved = input.coordinatorAgentId
        ? resolvePersistentAgentId(input.coordinatorAgentId, managedSessions, orch.wakeNegotiator)
        : undefined;
      if (existingLeadResolved && !existingLeadResolved.ok && existingLeadResolved.reason === 'ambiguous') {
        throw coded(formatAmbiguousAgentIdError(input.coordinatorAgentId!, existingLeadResolved.candidates), 'CONFLICT');
      }
      const assignExistingLeadThroughCoordinator = Boolean(existingLeadResolved?.ok);

      // Always create in 'pending' state first, apply meta/team/grant/attachments/lead, then call startRun if requested.
      const run = orch.runs.createRun({
        title: redactSecrets(input.title),
        ...(input.projectId ? { projectId: toContractProjectId(input.projectId) } : {}),
        ...(input.coordinatorAgentId && !assignExistingLeadThroughCoordinator
          ? { coordinatorAgentId: toPersistentAgentId(input.coordinatorAgentId) }
          : {}),
        initialStatus: 'pending',
      });
      madeRunId = run.id;
      madeBy = orch;
      orch.setRunMeta(run.id, {
        origin,
        ...(input.createdBy ? { createdBy: input.createdBy } : origin === 'user' ? { createdBy: 'Owner' } : {}),
        ...(input.objective !== undefined && input.objective.trim() ? { objective: input.objective.trim() } : {}),
        ...(input.baseBranch ? { baseBranch: input.baseBranch } : {}),
        ...(input.newAgentAccess ? { newAgentAccess: input.newAgentAccess } : {}),
        ...(reviewed ? { reviewed } : {}),
        ...(input.coordinatorAgentId && !assignExistingLeadThroughCoordinator ? { leadMode: input.leadMode ?? 'existing' } : {}),
      });
      if (input.teamId) {
        orch.bindRunToTeam(run.id, input.teamId);
      }
      let authorizedGrant: SwarmRunGrantSummary | undefined;
      if (input.grant) {
        const rawGrant = orch.authorizeRunGrant(run.id, {
          authorizedBy: 'owner',
          ...input.grant,
          ...(allAttachIds.length > 0 ? { attachAgentIds: allAttachIds } : {}),
        });
        authorizedGrant = summarizeRunGrant(rawGrant, orch.getRunUsageCounts(run.id));
      } else if (topAttachIds.length > 0) {
        // P2-1: Preserve explicitly checked opt-in existing-agent attachments even on Draft runs with Grant Pending.
        for (const attachId of topAttachIds) {
          orch.attachExistingAgent(run.id, {
            agentId: attachId,
            attachedBy: 'owner',
          });
        }
      }
      let currentRun = run;
      if (assignExistingLeadThroughCoordinator && input.coordinatorAgentId) {
        const assigned = await orch.assignRunLead(run.id, {
          mode: 'existing',
          agentId: input.coordinatorAgentId,
          trustedRepoAliases: deriveTrustedRepoAliasesForRun(orch, run.id, deps),
        });
        currentRun = assigned.run;
      } else if (!input.coordinatorAgentId && input.leadMode === 'scoped') {
        const assigned = await orch.assignRunLead(run.id, {
          mode: 'scoped',
          ...(input.leadSpec?.label ? { label: input.leadSpec.label } : {}),
          ...(leadProvider ? { provider: leadProvider } : {}),
          ...(input.leadSpec?.worktreePath ? { worktreePath: input.leadSpec.worktreePath } : {}),
          trustedRepoAliases: deriveTrustedRepoAliasesForRun(orch, run.id, deps),
        });
        currentRun = assigned.run;
      }
      const finalRun = input.initialStatus === 'running'
        ? orch.startRun(currentRun.id)
        : currentRun;
      const kickoff = finalRun.status === 'running'
        ? await deps.getNativeHosts()?.kickoffRunLead?.(finalRun.id)
        : undefined;
      return c.json({
        run: sanitizeRun(finalRun),
        origin,
        ...(finalRun.coordinatorAgentId ? { leadAgentId: finalRun.coordinatorAgentId } : {}),
        ...(authorizedGrant ? { grant: authorizedGrant } : {}),
        ...(kickoff ? { kickoff } : {}),
      });
    } catch (err) {
      if (madeRunId && madeBy && madeBy.runs.getRun(madeRunId)?.status === 'pending') {
        const why = err instanceof Error ? err.message : String(err);
        await madeBy.stopRun(madeRunId, { reason: `Start was refused: ${why}` }).catch(() => undefined);
      }
      return swarmFail(c, err, { refusal: true });
    }
  });

  // 2b. PATCH /native-hosts/swarm/runs/:id/lead
  api.post('/native-hosts/swarm/runs/:id/lead/preview', async (c) => {
    try {
      deps.requireApproval(c);
      const orch = requireOrchestration(deps), runId = c.req.param('id');
      const { agentId } = await parseJsonBody(c, z.object({ agentId: z.string().trim().min(1).max(160) }).strict());
      const { scope, fingerprint } = orch.dispatcher.previewLeadReplacement(runId, agentId, deriveTrustedRepoAliasesForRun(orch, runId, deps));
      return c.json({ scope, fingerprint });
    } catch (err) { return swarmFail(c, err); }
  });

  api.patch('/native-hosts/swarm/runs/:id/lead', async (c) => {
    try {
      deps.requireApproval(c);
      const orch = requireOrchestration(deps);
      const input = await parseJsonBody(c, assignLeadBodySchema);
      const runId = c.req.param('id');
      const targetAgentId = input.coordinatorAgentId ?? input.agentId;
      const mode: SwarmLeadMode = input.mode ?? (targetAgentId ? 'existing' : 'scoped');
      const provider = parseOptionalBackendProvider(input.provider);
      if (mode === 'existing') {
        if (!targetAgentId) {
          throw coded('coordinatorAgentId or agentId is required when assigning an existing Lead Agent.', 'INVALID_INPUT');
        }
        assertNotRetiredCursorTarget(targetAgentId, deps);
      }
      if (input.reviewedReplacement) {
        if (mode !== 'existing' || !targetAgentId) throw coded('Choose an existing coordinator.', 'INVALID_INPUT');
        const result = orch.dispatcher.replaceReviewedLead(runId, targetAgentId, input.reviewedReplacement, deriveTrustedRepoAliasesForRun(orch, runId, deps));
        return c.json({ run: sanitizeRun(result.run), leadAgentId: result.leadAgentId, leadMode: result.leadMode });
      }
      syncRegistryForMutation(orch, deps);
      const result = await orch.assignRunLead(runId, {
        mode,
        ...(targetAgentId ? { agentId: targetAgentId } : {}),
        ...(input.label ? { label: redactSecrets(input.label) } : {}),
        ...(provider ? { provider } : {}),
        ...(input.worktreePath ? { worktreePath: input.worktreePath } : {}),
        trustedRepoAliases: deriveTrustedRepoAliasesForRun(orch, runId, deps),
      });
      return c.json({
        run: sanitizeRun(result.run),
        leadAgentId: result.leadAgentId,
        leadMode: result.leadMode,
        ...(result.binding ? { binding: result.binding } : {}),
      });
    } catch (err) {
      return swarmFail(c, err, { refusal: true });
    }
  });

  // 2c. POST /native-hosts/swarm/runs/:id/grant
  api.post('/native-hosts/swarm/runs/:id/grant', async (c) => {
    try {
      deps.requireApproval(c);
      const orch = requireOrchestration(deps);
      const input = await parseJsonBody(c, runGrantBodySchema);
      assertValidFutureGrantExpiry(input.expiresAt);
      const runId = c.req.param('id');
      const hasAttachAgents = Boolean(input.attachAgentIds && input.attachAgentIds.length > 0);
      const hasAllowedAgents = Boolean(input.allowedAgentIds && input.allowedAgentIds.length > 0);
      if (hasAttachAgents) {
        for (const attachId of input.attachAgentIds!) {
          assertNotRetiredCursorTarget(attachId, deps);
        }
      }
      if (hasAllowedAgents) {
        for (const allowedId of input.allowedAgentIds!) {
          assertNotRetiredCursorTarget(allowedId, deps);
        }
      }
      if (hasAttachAgents || hasAllowedAgents) {
        syncRegistryForMutation(orch, deps);
      }
      const grant = orch.authorizeRunGrant(runId, {
        authorizedBy: 'owner',
        ...input,
      });
      return c.json({ grant: summarizeRunGrant(grant, orch.getRunUsageCounts(runId)) });
    } catch (err) {
      return swarmFail(c, err);
    }
  });

  // 2d. POST /native-hosts/swarm/runs/:id/grant/revoke
  api.post('/native-hosts/swarm/runs/:id/grant/revoke', async (c) => {
    try {
      deps.requireApproval(c);
      const orch = requireOrchestration(deps);
      await parseOptionalJsonBody(c, stopReasonBodySchema);
      const runId = c.req.param('id');
      const grant = orch.revokeRunGrant(runId);
      return c.json({ grant: summarizeRunGrant(grant, orch.getRunUsageCounts(runId)) });
    } catch (err) {
      return swarmFail(c, err);
    }
  });

  // 2e. POST /native-hosts/swarm/runs/:id/workers
  api.post('/native-hosts/swarm/runs/:id/workers', async (c) => {
    try {
      deps.requireApproval(c);
      const orch = requireOrchestration(deps);
      const input = (await parseOptionalJsonBody(c, addWorkerBodySchema)) ?? {};
      const runId = c.req.param('id');
      if (input.attachAgentId) {
        assertNotRetiredCursorTarget(input.attachAgentId, deps);
        syncRegistryForMutation(orch, deps);
        const binding = orch.attachExistingAgent(runId, {
          agentId: input.attachAgentId,
          attachedBy: 'owner',
          ...(input.worktreePath ? { worktreePath: input.worktreePath } : {}),
          ...(input.branch ? { branch: input.branch } : {}),
        });
        return c.json({ binding, lifecycleKind: binding.kind });
      }
      const provider = parseOptionalBackendProvider(input.provider);
      syncRegistryForMutation(orch, deps);
      const binding = await orch.provisionScopedWorker(runId, {
        ...(input.label ? { label: redactSecrets(input.label) } : {}),
        ...(provider ? { provider } : {}),
        ...(input.role ? { role: input.role } : {}),
        ...(input.policy ? { policy: input.policy } : {}),
        ...(input.network ? { network: input.network } : {}),
        ...(input.worktreePath ? { worktreePath: input.worktreePath } : {}),
        ...(input.taskId ? { taskId: input.taskId } : {}),
        trustedRepoAliases: deriveTrustedRepoAliasesForRun(orch, runId, deps),
      });
      return c.json({ binding, lifecycleKind: binding.kind });
    } catch (err) {
      return swarmFail(c, err, { refusal: true });
    }
  });

  // 3. PATCH /native-hosts/swarm/runs/:id
  api.patch('/native-hosts/swarm/runs/:id', async (c) => {
    try {
      deps.requireApproval(c);
      const orch = requireOrchestration(deps);
      const input = await parseJsonBody(c, transitionRunBodySchema);
      const runId = c.req.param('id');
      if (input.status === 'cancelled') {
        const stopRes = await orch.stopRun(runId);
        return c.json({ run: sanitizeRun(stopRes.run), stopResult: stopRes });
      }
      const run = orch.transitionRun(runId, input.status);
      const kickoff = input.status === 'running'
        ? await deps.getNativeHosts()?.kickoffRunLead?.(run.id)
        : undefined;
      return c.json({
        run: sanitizeRun(run),
        ...(kickoff ? { kickoff } : {}),
      });
    } catch (err) {
      return swarmFail(c, err, { refusal: true });
    }
  });

  // 3b. POST /native-hosts/swarm/runs/:id/stop
  api.post('/native-hosts/swarm/runs/:id/stop', async (c) => {
    try {
      deps.requireApproval(c);
      const orch = requireOrchestration(deps);
      const parsed = await parseOptionalJsonBody(c, stopReasonBodySchema);
      const result = await orch.stopRun(c.req.param('id'), { ...(parsed?.reason ? { reason: parsed.reason } : {}) });
      return c.json({ result: { ...result, run: sanitizeRun(result.run) } });
    } catch (err) {
      return swarmFail(c, err);
    }
  });

  // 3c. POST /native-hosts/swarm/runs/:id/dispatch
  api.post('/native-hosts/swarm/runs/:id/dispatch', async (c) => {
    try {
      deps.requireApproval(c);
      const orch = requireOrchestration(deps);
      const input = await parseJsonBody(c, dispatchTaskBodySchema);
      if (input.agentId) {
        assertNotRetiredCursorTarget(input.agentId, deps);
      }
      syncRegistryForMutation(orch, deps);
      const runId = c.req.param('id');
      const dispatched = await orch.dispatchTask({
        runId,
        taskId: input.taskId,
        toolName: 'dispatch_task',
        trustedRepoAliases: deriveTrustedRepoAliasesForRun(orch, runId, deps),
        ...(input.agentId ? { agentId: input.agentId } : {}),
        ...(input.prompt ? { prompt: input.prompt } : {}),
        ...(input.completeTaskOnSuccess !== undefined ? { completeTaskOnSuccess: input.completeTaskOnSuccess } : {}),
      });
      return c.json({
        dispatch: dispatched.dispatch,
        task: sanitizeTask(dispatched.task),
        agentId: dispatched.agentId,
        managedSessionId: dispatched.managedSessionId,
        ...(dispatched.actionId ? { actionId: dispatched.actionId } : {}),
      });
    } catch (err) {
      return swarmFail(c, err, { refusal: true });
    }
  });

  // 3d. POST /native-hosts/swarm/runs/:id/agents/:agentId/stop
  api.post('/native-hosts/swarm/runs/:id/agents/:agentId/stop', async (c) => {
    try {
      deps.requireApproval(c);
      const orch = requireOrchestration(deps);
      const parsed = await parseOptionalJsonBody(c, stopReasonBodySchema);
      const result = await orch.stopAgent(c.req.param('id'), c.req.param('agentId'), { ...(parsed?.reason ? { reason: parsed.reason } : {}) });
      return c.json({ result });
    } catch (err) {
      return swarmFail(c, err);
    }
  });

  // 3e. DELETE /native-hosts/swarm/runs/:id/agents/:agentId (+ POST .../remove alias)
  const handleRemoveAgent = async (c: Context): Promise<Response> => {
    try {
      deps.requireApproval(c);
      const orch = requireOrchestration(deps);
      const parsed = await parseOptionalJsonBody(c, stopReasonBodySchema);
      const runId = c.req.param('id') ?? '';
      const agentId = c.req.param('agentId') ?? '';
      const result = await orch.removeAgent(runId, agentId, { ...(parsed?.reason ? { reason: parsed.reason } : {}) });
      return c.json({ result });
    } catch (err) {
      return swarmFail(c, err);
    }
  };
  api.delete('/native-hosts/swarm/runs/:id/agents/:agentId', handleRemoveAgent);
  api.post('/native-hosts/swarm/runs/:id/agents/:agentId/remove', handleRemoveAgent);

  // 3f. The swarm's work out of its agents' copies (the Swarm redesign, 2026-12-09), only on the person's press:
  // GET .../landing (what would go in, and whether it can), POST .../put-into-main, POST .../pull-request.
  const landingOf = (c: Context): { deps: SwarmLandingDeps; runId: string; title: string } => {
    const orch = requireOrchestration(deps);
    const runId = c.req.param('id') ?? '';
    const run = orch.runs.getRun(runId);
    if (!run) throw coded('No swarm run with that id.', 'NOT_FOUND');
    const worktrees = deps.getWorktrees?.();
    if (!worktrees) throw coded('Agent copies of projects are not available in this Lattice Aspect, so nothing can be brought in.', 'UNAVAILABLE');
    return {
      runId, title: run.title,
      deps: { worktrees, listRunAgents: (id) => orch.listRunAgents(id), getRunMeta: (id) => orch.getRunMeta(id), sessions: () => deps.getManaged()?.list() ?? [], gh: deps.getGh ?? (() => findGh()) },
    };
  };
  api.get('/native-hosts/swarm/runs/:id/landing', async (c) => {
    try {
      const l = landingOf(c);
      return c.json({ landing: await previewLanding(l.deps, l.runId) });
    } catch (err) {
      return swarmFail(c, err, { refusal: true });
    }
  });
  api.post('/native-hosts/swarm/runs/:id/put-into-main', async (c) => {
    try {
      deps.requireApproval(c);
      const l = landingOf(c);
      return c.json({ result: await putIntoMain(l.deps, l.runId) });
    } catch (err) {
      return swarmFail(c, err, { refusal: true });
    }
  });
  api.post('/native-hosts/swarm/runs/:id/pull-request', async (c) => {
    try {
      deps.requireApproval(c);
      const parsed = await parseOptionalJsonBody(c, pullRequestBodySchema);
      const l = landingOf(c);
      return c.json({ result: await openPullRequest(l.deps, l.runId, { title: parsed?.title ?? l.title, ...(parsed?.body ? { body: parsed.body } : {}) }) });
    } catch (err) {
      return swarmFail(c, err, { refusal: true });
    }
  });

  // 4. POST /native-hosts/swarm/tasks
  api.post('/native-hosts/swarm/tasks', async (c) => {
    try {
      deps.requireApproval(c);
      const orch = requireOrchestration(deps);
      const input = await parseJsonBody(c, createTaskBodySchema);
      if (input.assignedAgentId) {
        assertNotRetiredCursorTarget(input.assignedAgentId, deps);
        syncRegistryForMutation(orch, deps);
      }
      const task = orch.runs.createTask({
        runId: input.runId,
        title: redactSecrets(input.title),
        description: redactSecrets(input.description),
        ...(input.projectId ? { projectId: toContractProjectId(input.projectId) } : {}),
        ...(input.assignedAgentId ? { assignedAgentId: toPersistentAgentId(input.assignedAgentId) } : {}),
        ...(input.dependsOnTaskIds ? { dependsOnTaskIds: input.dependsOnTaskIds } : {}),
        ...(input.acceptanceCriteria ? { acceptanceCriteria: input.acceptanceCriteria.map((item) => redactSecrets(item)) } : {}),
      });
      return c.json({ task: sanitizeTask(task) });
    } catch (err) {
      return swarmFail(c, err);
    }
  });

  // 5. PATCH /native-hosts/swarm/tasks/:id
  api.patch('/native-hosts/swarm/tasks/:id', async (c) => {
    try {
      deps.requireApproval(c);
      const orch = requireOrchestration(deps);
      const input = await parseJsonBody(c, transitionTaskBodySchema);
      const result = orch.runs.transitionTask(c.req.param('id'), input.status);
      return c.json({
        task: sanitizeTask(result.task),
        unblockedTaskIds: result.unblockedTaskIds,
      });
    } catch (err) {
      return swarmFail(c, err);
    }
  });

  // 6. POST /native-hosts/swarm/mailbox/send
  api.post('/native-hosts/swarm/mailbox/send', async (c) => {
    try {
      deps.requireApproval(c);
      const orch = requireOrchestration(deps);
      const input = await parseJsonBody(c, mailboxSendBodySchema);
      assertNotRetiredCursorTarget(input.recipientAgentId, deps);
      syncRegistryForMutation(orch, deps);

      const recipientAgentId = toPersistentAgentId(input.recipientAgentId);
      // BB-3: Never let a manual/retry mailbox wake silently reuse an old, expired, revoked, or stopped run's grant.
      if (input.runId && input.wake === true) {
        const wakeRefusal = orch.dispatcher.validateWakeGrant(input.runId, {
          recipientAgentId,
          ...(input.taskId ? { taskId: input.taskId } : {}),
          messageKind: input.kind,
          senderKind: 'human',
          trustedRepoAliases: deriveTrustedRepoAliasesForRun(orch, input.runId, deps),
          includeCurrentMessageInCap: false,
        });
        if (wakeRefusal) {
          const runRecord = orch.runs.getRun(input.runId);
          const code = !runRecord
            ? 'NOT_FOUND'
            : orch.isRunStopped(input.runId) || runRecord.status !== 'running'
              ? 'CONFLICT'
              : 'AUTHORITY_DENIED';
          throw coded(wakeRefusal, code);
        }
      }
      const safeText = redactSecrets(input.text);
      const enqueued = orch.mailbox.send({
        recipientAgentId,
        senderKind: 'human',
        senderId: 'owner',
        ...(input.runId ? { runId: input.runId } : {}),
        ...(input.taskId ? { taskId: input.taskId } : {}),
        kind: input.kind,
        payload: {
          text: safeText,
          summary: safeText.slice(0, 300),
        },
      });

      let wakeOutcome: MailboxWakeOutcome | undefined;
      let latestMessage = enqueued.message;
      if (input.wake === true) {
        wakeOutcome = await orch.mailbox.dispatchMessageWake(recipientAgentId, enqueued.message.id);
        latestMessage = orch.mailbox.getMessage(enqueued.message.id) ?? latestMessage;
      }

      return c.json({
        message: sanitizeMailboxRecord(latestMessage),
        ...(wakeOutcome ? { wakeOutcome: sanitizeWakeOutcome(wakeOutcome) } : {}),
      });
    } catch (err) {
      return swarmFail(c, err);
    }
  });

  // 7. POST /native-hosts/swarm/mailbox/ack
  api.post('/native-hosts/swarm/mailbox/ack', async (c) => {
    try {
      deps.requireApproval(c);
      const orch = requireOrchestration(deps);
      const input = await parseJsonBody(c, mailboxAckBodySchema);
      assertNotRetiredCursorTarget(input.recipientAgentId, deps);
      const recipientAgentId = toPersistentAgentId(input.recipientAgentId);
      const res = orch.mailbox.acknowledge(recipientAgentId, input.messageIds);
      return c.json(res);
    } catch (err) {
      return swarmFail(c, err);
    }
  });

  // 7b. POST /native-hosts/swarm/mailbox/check-updates
  api.post('/native-hosts/swarm/mailbox/check-updates', async (c) => {
    try {
      deps.requireApproval(c);
      const orch = requireOrchestration(deps);
      const input = await parseJsonBody(c, mailboxCheckUpdatesBodySchema);
      assertNotRetiredCursorTarget(input.recipientAgentId, deps);
      const recipientAgentId = toPersistentAgentId(input.recipientAgentId);
      const updates = orch.mailbox.checkUpdates(recipientAgentId, {
        ...(input.maxBatchBytes !== undefined ? { maxBatchBytes: input.maxBatchBytes } : {}),
        ...(input.includeDelivered !== undefined ? { includeDelivered: input.includeDelivered } : {}),
        ...(input.markDelivered !== undefined ? { markDelivered: input.markDelivered } : {}),
      });
      const payload: {
        messages: SwarmMailboxSummary[];
        hasMore: boolean;
        totalMatching: number;
        batchBytes: number;
        maxBatchBytes: number;
        wakeStatus: TruthfulWakeStatus;
      } = {
        messages: updates.messages.map(sanitizeMailboxRecord),
        hasMore: updates.hasMore,
        totalMatching: updates.totalMatching,
        batchBytes: updates.batchBytes,
        maxBatchBytes: updates.maxBatchBytes,
        wakeStatus: updates.wakeStatus,
      };
      return c.json(payload);
    } catch (err) {
      return swarmFail(c, err);
    }
  });

  // 8. POST /native-hosts/swarm/reviews
  api.post('/native-hosts/swarm/reviews', async (c) => {
    try {
      deps.requireApproval(c);
      const hosts = deps.getNativeHosts();
      const orch = hosts?.orchestrationV2;
      const revisionReviews = hosts?.revisionReviews;
      if (!orch && !revisionReviews) {
        throw coded('Revision reviews switch is disabled in Lattice Aspect.', 'CONFLICT');
      }
      const input = await parseJsonBody(c, createReviewBodySchema);
      assertNotRetiredCursorTarget(input.reviewerAgentId, deps);
      if (orch) {
        syncRegistryForMutation(orch, deps);
        const review = orch.reviews.createReview({
          projectId: toContractProjectId(input.projectId),
          reviewerAgentId: validateTaskReviewer(orch, deps, input.reviewerAgentId, input.taskId),
          targetRef: input.targetRef,
          ...(input.taskId ? { taskId: input.taskId } : {}),
          ...(input.acceptanceCriteriaSnapshot
            ? { acceptanceCriteriaSnapshot: input.acceptanceCriteriaSnapshot.map((item) => redactSecrets(item)) }
            : {}),
        });
        return c.json({ review });
      }
      ensureOwnerReviewAgent(revisionReviews!.database);
      const sessions = deps.getManaged()?.list() ?? [];
      if (sessions.length > 0) {
        syncManagedAgentsToRegistry({ db: revisionReviews!.database, sessions });
      }
      const review = revisionReviews!.createReview({
        projectId: toContractProjectId(input.projectId),
        reviewerAgentId: toPersistentAgentId(input.reviewerAgentId),
        targetRef: input.targetRef,
        ...(input.taskId ? { taskId: input.taskId } : {}),
        ...(input.acceptanceCriteriaSnapshot
          ? { acceptanceCriteriaSnapshot: input.acceptanceCriteriaSnapshot.map((item) => redactSecrets(item)) }
          : {}),
      });
      return c.json({ review });
    } catch (err) {
      return swarmFail(c, err);
    }
  });

  // 9. PATCH /native-hosts/swarm/reviews/:id/verdict
  api.patch('/native-hosts/swarm/reviews/:id/verdict', async (c) => {
    try {
      deps.requireApproval(c);
      const hosts = deps.getNativeHosts();
      const orch = hosts?.orchestrationV2;
      const revisionReviews = hosts?.revisionReviews;
      if (!orch && !revisionReviews) {
        throw coded('Revision reviews switch is disabled in Lattice Aspect.', 'CONFLICT');
      }
      const input = await parseJsonBody(c, verdictBodySchema);
      const existing = orch?.reviews.getReview(c.req.param('id'));
      if (orch && existing) validateTaskReviewer(orch, deps, existing.reviewerAgentId, existing.taskId);
      const review = orch
        ? orch.reviews.finalizeVerdict(c.req.param('id'), input.verdict)
        : revisionReviews!.updateReviewVerdict(c.req.param('id'), input.verdict);
      return c.json({ review });
    } catch (err) {
      return swarmFail(c, err);
    }
  });

  // 10. POST /native-hosts/swarm/findings
  api.post('/native-hosts/swarm/findings', async (c) => {
    try {
      deps.requireApproval(c);
      const hosts = deps.getNativeHosts();
      const orch = hosts?.orchestrationV2;
      const revisionReviews = hosts?.revisionReviews;
      if (!orch && !revisionReviews) {
        throw coded('Revision reviews switch is disabled in Lattice Aspect.', 'CONFLICT');
      }
      const input = await parseJsonBody(c, createFindingBodySchema);
      const existing = orch?.reviews.getReview(input.reviewId);
      if (orch && existing) validateTaskReviewer(orch, deps, existing.reviewerAgentId, existing.taskId);
      if (input.fileRange) {
        assertSafeFindingFilePath(input.fileRange.path);
        if (input.fileRange.endLine < input.fileRange.startLine) {
          throw coded('fileRange.endLine must be >= fileRange.startLine.', 'INVALID_INPUT');
        }
      }
      const finding = orch
        ? orch.reviews.fileFinding({
            reviewId: input.reviewId,
            severity: input.severity,
            criterionRef: redactSecrets(input.criterionRef),
            summary: redactSecrets(input.summary),
            evidence: redactSecrets(input.evidence),
            ...(input.fileRange ? { fileRange: input.fileRange } : {}),
          })
        : revisionReviews!.createFinding({
            reviewId: input.reviewId,
            severity: input.severity,
            criterionRef: redactSecrets(input.criterionRef),
            summary: redactSecrets(input.summary),
            evidence: redactSecrets(input.evidence),
            ...(input.fileRange ? { fileRange: input.fileRange } : {}),
          });
      return c.json({ finding: sanitizeFinding(finding) });
    } catch (err) {
      return swarmFail(c, err);
    }
  });

  // 11. POST /native-hosts/swarm/findings/:id/route-agent
  api.post('/native-hosts/swarm/findings/:id/route-agent', async (c) => {
    try {
      deps.requireApproval(c);
      const orch = requireOrchestration(deps);
      const revisionReviews = requireRevisionReviews(deps);
      const input = await parseJsonBody(c, routeFindingAgentBodySchema);
      assertNotRetiredCursorTarget(input.recipientAgentId, deps);
      syncRegistryForMutation(orch, deps);

      const recipientAgentId = toPersistentAgentId(input.recipientAgentId);
      const routed = await revisionReviews.routeFindingToAgent({
        findingId: c.req.param('id'),
        recipientAgentId,
        ...(input.annotationId ? { annotationId: input.annotationId } : {}),
        ...(input.revisionRef ? { revisionRef: input.revisionRef } : {}),
        routingAdapter: orch.createReviewFindingRoutingAdapter(),
      });

      let wakeOutcome: MailboxWakeOutcome | undefined;
      if (input.wake === true && routed.routeResult.routed && routed.routeResult.targetRef) {
        wakeOutcome = await orch.mailbox.dispatchMessageWake(recipientAgentId, routed.routeResult.targetRef);
      }

      const payload: {
        routeResult: ReviewFindingRouteResult;
        finding: ReviewFindingRecord;
        annotation?: DiffAnnotationRecord;
        wakeOutcome?: SwarmWakeOutcomeSummary;
      } = {
        routeResult: routed.routeResult,
        finding: sanitizeFinding(routed.finding),
        ...(routed.annotation ? { annotation: sanitizeDiffAnnotation(routed.annotation) } : {}),
        ...(wakeOutcome ? { wakeOutcome: sanitizeWakeOutcome(wakeOutcome) } : {}),
      };
      return c.json(payload);
    } catch (err) {
      return swarmFail(c, err);
    }
  });

  // 12. POST /native-hosts/swarm/findings/:id/route-issue
  // Filing a review finding to the real Issues board works whenever revisionReviews + Issues are enabled,
  // even while orchestration v2 (and route-agent) remain parked OFF.
  const buildLiveIssueAdapter = (orch: OrchestrationV2Facade | undefined): ReviewFindingRoutingAdapter => {
    const issueOnlyAdapter = createReviewFindingIssueOnlyRoutingAdapter({
      getIssues: deps.getIssues,
      getProjects: deps.getProjects,
    });
    return orch
      ? {
          routeToAgent: orch.createReviewFindingRoutingAdapter().routeToAgent,
          routeToIssue: async (req) => {
            const result = await issueCreator(req);
            if (typeof result === 'string') {
              return { routed: true, targetKind: 'backlog_issue', targetRef: result, standIn: false };
            }
            if ('routed' in result) {
              return result;
            }
            const ref = 'targetRef' in result ? result.targetRef : 'issueKey' in result ? result.issueKey : result.id;
            return { routed: true, targetKind: 'backlog_issue', targetRef: ref, standIn: result.standIn ?? false };
          },
        }
      : issueOnlyAdapter;
  };

  api.post('/native-hosts/swarm/findings/:id/route-issue', async (c) => {
    try {
      deps.requireApproval(c);
      const orch = deps.getNativeHosts()?.orchestrationV2;
      const revisionReviews = requireRevisionReviews(deps);
      const input = await parseJsonBody(c, routeFindingIssueBodySchema);

      const routed = await revisionReviews.routeFindingToIssue({
        findingId: c.req.param('id'),
        ...(input.title ? { title: redactSecrets(input.title) } : {}),
        ...(input.annotationId ? { annotationId: input.annotationId } : {}),
        ...(input.revisionRef ? { revisionRef: input.revisionRef } : {}),
        routingAdapter: buildLiveIssueAdapter(orch),
      });

      return c.json({
        routeResult: routed.routeResult,
        finding: sanitizeFinding(routed.finding),
        ...(routed.annotation ? { annotation: sanitizeDiffAnnotation(routed.annotation) } : {}),
      });
    } catch (err) {
      return swarmFail(c, err);
    }
  });

  // 13. PATCH /native-hosts/swarm/findings/:id/status
  api.patch('/native-hosts/swarm/findings/:id/status', async (c) => {
    try {
      deps.requireApproval(c);
      const hosts = deps.getNativeHosts();
      const orch = hosts?.orchestrationV2;
      const revisionReviews = hosts?.revisionReviews;
      if (!orch && !revisionReviews) {
        throw coded('Revision reviews switch is disabled in Lattice Aspect.', 'CONFLICT');
      }
      const input = await parseJsonBody(c, findingStatusBodySchema);
      const findingId = c.req.param('id');
      const finding = orch
        ? (input.status === 'fixed'
            ? orch.reviews.markFindingFixed(findingId)
            : orch.reviews.markFindingSpawnedTask(findingId, input.spawnedTaskId))
        : revisionReviews!.updateFindingStatus(findingId, input.status, {
            ...(input.spawnedTaskId ? { spawnedTaskId: input.spawnedTaskId } : {}),
          });
      return c.json({ finding: sanitizeFinding(finding) });
    } catch (err) {
      return swarmFail(c, err);
    }
  });

  // 14. POST /native-hosts/swarm/decisions
  api.post('/native-hosts/swarm/decisions', async (c) => {
    try {
      deps.requireApproval(c);
      const hosts = deps.getNativeHosts();
      const orch = hosts?.orchestrationV2;
      const revisionReviews = hosts?.revisionReviews;
      if (!orch && !revisionReviews) {
        throw coded('Revision reviews switch is disabled in Lattice Aspect.', 'CONFLICT');
      }
      const input = await parseJsonBody(c, createDecisionBodySchema);
      const decisionInput = {
        projectId: toContractProjectId(input.projectId),
        scope: input.scope,
        targetIds: input.targetIds,
        revisionRef: input.revisionRef,
        decisionText: redactSecrets(input.decisionText),
        ...(input.acceptedRisks ? { acceptedRisks: input.acceptedRisks.map((item) => redactSecrets(item)) } : {}),
        ...(input.waivedFindingIds ? { waivedFindingIds: input.waivedFindingIds } : {}),
        ...(input.reopenConditions ? { reopenConditions: input.reopenConditions.map((item) => redactSecrets(item)) } : {}),
        authority: 'human_owner' as const,
        caller: {
          kind: 'human_owner' as const,
          actorId: 'owner',
          ownerCredential: c.req.header('x-agentic-os-approval'),
        },
      };
      const result = orch
        ? orch.decisions.recordDecision(decisionInput)
        : revisionReviews!.recordDecision(decisionInput);
      return c.json({
        decision: sanitizeDecision(result.decision),
        updatedFindingIds: result.updatedFindingIds,
      });
    } catch (err) {
      return swarmFail(c, err);
    }
  });

  // 14b. POST /native-hosts/swarm/decisions/:id/revoke
  api.post('/native-hosts/swarm/decisions/:id/revoke', async (c) => {
    try {
      deps.requireApproval(c);
      const hosts = deps.getNativeHosts();
      const orch = hosts?.orchestrationV2;
      const revisionReviews = hosts?.revisionReviews;
      if (!orch && !revisionReviews) {
        throw coded('Revision reviews switch is disabled in Lattice Aspect.', 'CONFLICT');
      }
      const input = await parseJsonBody(c, revokeDecisionBodySchema);
      const revokeInput = {
        reason: redactSecrets(input.reason),
        authority: 'human_owner' as const,
        caller: {
          kind: 'human_owner' as const,
          actorId: 'owner',
          ownerCredential: c.req.header('x-agentic-os-approval'),
        },
      };
      const result = orch
        ? orch.decisions.revokeDecision(c.req.param('id'), revokeInput)
        : revisionReviews!.revokeDecision(c.req.param('id'), revokeInput);
      return c.json({
        decision: sanitizeDecision(result.decision),
        updatedFindingIds: result.updatedFindingIds,
      });
    } catch (err) {
      return swarmFail(c, err);
    }
  });

  // 15. GET /native-hosts/swarm/annotations (read-only; zero SQLite writes)
  api.get('/native-hosts/swarm/annotations', (c) => {
    try {
      const revisionReviews = requireRevisionReviews(deps);
      const rawProjectId = c.req.query('projectId')?.trim() || undefined;
      const rawRepoKey = c.req.query('repositoryKey')?.trim() || undefined;
      const rawRevRef = c.req.query('revisionRef')?.trim() || undefined;
      const rawFilePath = c.req.query('filePath')?.trim() || undefined;
      const rawReviewId = c.req.query('reviewId')?.trim() || undefined;
      const rawFindingId = c.req.query('findingId')?.trim() || undefined;
      const rawSide = c.req.query('side')?.trim() || undefined;
      const rawStatus = c.req.query('status')?.trim() || undefined;
      const rawLimit = c.req.query('limit')?.trim() || undefined;

      let side: DiffAnnotationSide | undefined;
      if (rawSide !== undefined) {
        const parsedSide = DiffAnnotationSideSchema.safeParse(rawSide);
        if (!parsedSide.success) {
          throw coded(`Invalid side query parameter "${rawSide}"; expected 'base' or 'after'.`, 'INVALID_INPUT');
        }
        side = parsedSide.data;
      }

      let statuses: DiffAnnotationStatus[] | undefined;
      if (rawStatus !== undefined) {
        const tokens = rawStatus.split(',').map((s) => s.trim()).filter(Boolean);
        if (tokens.length === 0) {
          throw coded('status query parameter must contain at least one valid annotation status.', 'INVALID_INPUT');
        }
        statuses = tokens.map((token) => {
          const parsed = DiffAnnotationStatusSchema.safeParse(token);
          if (!parsed.success) {
            throw coded(`Invalid status filter "${token}".`, 'INVALID_INPUT');
          }
          return parsed.data;
        });
      }

      let limit = 100;
      if (rawLimit !== undefined) {
        if (!/^\d+$/.test(rawLimit)) {
          throw coded('limit query parameter must be an integer between 1 and 200.', 'INVALID_INPUT');
        }
        const parsedLimit = Number(rawLimit);
        if (!Number.isInteger(parsedLimit) || parsedLimit < 1 || parsedLimit > 200) {
          throw coded('limit query parameter must be an integer between 1 and 200.', 'INVALID_INPUT');
        }
        limit = parsedLimit;
      }

      const matched = revisionReviews.listAnnotations({
        ...(rawProjectId ? { projectId: toContractProjectId(rawProjectId) } : {}),
        ...(rawRepoKey ? { repositoryKey: rawRepoKey } : {}),
        ...(rawRevRef ? { revisionRef: rawRevRef } : {}),
        ...(rawFilePath ? { filePath: rawFilePath } : {}),
        ...(rawReviewId ? { reviewId: rawReviewId } : {}),
        ...(rawFindingId ? { findingId: rawFindingId } : {}),
        ...(side ? { side } : {}),
        ...(statuses ? { status: statuses } : {}),
      });
      return c.json({
        annotations: matched.slice(0, limit).map(sanitizeDiffAnnotation),
        total: matched.length,
        provenanceActive: revisionReviews.hasProvenanceColumns(),
      });
    } catch (err) {
      return swarmFail(c, err);
    }
  });

  // 15b. POST /native-hosts/swarm/annotations
  api.post('/native-hosts/swarm/annotations', async (c) => {
    try {
      deps.requireApproval(c);
      const revisionReviews = requireRevisionReviews(deps);
      const input = await parseJsonBody(c, createAnnotationBodySchema);
      const boundary = await resolveRegisteredProjectAnnotationBoundary(
        deps,
        input.projectId,
        input.repositoryKey,
        input.projectRel,
        { requireVerifiedGitRepo: true },
      );
      if (!boundary.repoTop) {
        throw coded(
          'Registered project path is not inside an accessible git repository; refusing unverified annotation anchor.',
          'CONFLICT',
        );
      }
      const verified = await verifyAnnotationAnchorInRegisteredRepo(deps, boundary.repoTop, {
        filePath: input.filePath,
        projectRel: boundary.projectRel,
        side: input.side,
        revisionRef: input.revisionRef,
        worktreeId: input.worktreeId,
        staged: input.staged,
        startLine: input.startLine,
        endLine: input.endLine,
        snapshotSha: input.snapshotSha,
        lineAnchorSha: input.lineAnchorSha,
        lineAnchorContent: input.lineAnchorContent,
      });
      const annotation = revisionReviews.createAnnotation({
        projectId: toContractProjectId(input.projectId),
        repositoryKey: input.repositoryKey,
        revisionRef: verified.revisionRef,
        filePath: input.filePath,
        ...(verified.worktreeId ? { worktreeId: verified.worktreeId } : {}),
        ...(boundary.projectRel !== undefined ? { projectRel: boundary.projectRel } : {}),
        side: input.side,
        startLine: input.startLine,
        endLine: input.endLine,
        body: redactSecrets(input.body),
        authorKind: 'human',
        authorId: 'owner',
        ...(verified.snapshotSha ? { snapshotSha: verified.snapshotSha } : {}),
        lineAnchorSha: verified.lineAnchorSha,
        ...(input.reviewId ? { reviewId: input.reviewId } : {}),
        ...(input.findingId ? { findingId: input.findingId } : {}),
      });
      return c.json({ annotation: sanitizeDiffAnnotation(annotation) });
    } catch (err) {
      return swarmFail(c, err);
    }
  });

  // 15b2. POST /native-hosts/swarm/annotations/activate-provenance (BB-5 explicit owner opt-in to optional migration 007)
  api.post('/native-hosts/swarm/annotations/activate-provenance', async (c) => {
    try {
      deps.requireApproval(c);
      const revisionReviews = requireRevisionReviews(deps);
      await parseOptionalJsonBody(c, emptyStrictBodySchema);
      const result = revisionReviews.activateProvenanceStorage();
      return c.json(result);
    } catch (err) {
      return swarmFail(c, err);
    }
  });

  // 15c. POST /native-hosts/swarm/annotations/reconcile
  api.post('/native-hosts/swarm/annotations/reconcile', async (c) => {
    try {
      deps.requireApproval(c);
      const revisionReviews = requireRevisionReviews(deps);
      const input = await parseJsonBody(c, reconcileAnnotationsBodySchema);
      const boundary = await resolveRegisteredProjectAnnotationBoundary(
        deps,
        input.projectId,
        input.repositoryKey,
        input.projectRel,
        { requireVerifiedGitRepo: true },
      );
      if (!boundary.repoTop) {
        throw coded(
          'Registered project path is not inside an accessible git repository; refusing unverified annotation reconciliation.',
          'CONFLICT',
        );
      }
      const verified = await verifyReconcileRevisionPairInRegisteredRepo(deps, boundary.repoTop, {
        previousRevisionRef: input.previousRevisionRef,
        nextRevisionRef: input.nextRevisionRef,
        filePath: input.filePath,
        projectRel: boundary.projectRel,
        worktreeId: input.worktreeId,
        unifiedDiff: input.unifiedDiff,
        previousContent: input.previousContent,
        newContent: input.newContent,
        previousSnapshotSha: input.previousSnapshotSha,
        nextSnapshotSha: input.nextSnapshotSha,
        fileDeleted: input.fileDeleted,
      });
      const result = revisionReviews.reconcileRevisionShift({
        projectId: toContractProjectId(input.projectId),
        repositoryKey: input.repositoryKey,
        previousRevisionRef: verified.previousRevisionRef,
        nextRevisionRef: verified.nextRevisionRef,
        filePath: input.filePath,
        ...(verified.worktreeId ? { worktreeId: verified.worktreeId } : {}),
        ...(boundary.projectRel !== undefined ? { projectRel: boundary.projectRel } : {}),
        ...(input.side ? { side: input.side } : {}),
        ...(verified.unifiedDiff !== undefined ? { unifiedDiff: verified.unifiedDiff } : {}),
        ...(verified.previousContent !== undefined ? { previousContent: verified.previousContent } : {}),
        ...(verified.newContent !== undefined ? { newContent: verified.newContent } : {}),
        ...(verified.previousSnapshotSha !== undefined ? { previousSnapshotSha: verified.previousSnapshotSha } : {}),
        ...(verified.nextSnapshotSha !== undefined ? { nextSnapshotSha: verified.nextSnapshotSha } : {}),
        fileDeleted: verified.fileDeleted,
        ...(input.reanchor !== undefined ? { reanchor: input.reanchor } : {}),
        allowV7Migration: false,
      });
      return c.json({ result });
    } catch (err) {
      return swarmFail(c, err);
    }
  });

  // 15d. PATCH /native-hosts/swarm/annotations/:id/resolve
  api.patch('/native-hosts/swarm/annotations/:id/resolve', async (c) => {
    try {
      deps.requireApproval(c);
      const revisionReviews = requireRevisionReviews(deps);
      await parseOptionalJsonBody(c, emptyStrictBodySchema);
      const annotation = revisionReviews.resolveAnnotation(c.req.param('id'));
      return c.json({ annotation: sanitizeDiffAnnotation(annotation) });
    } catch (err) {
      return swarmFail(c, err);
    }
  });

  // 15e. PATCH /native-hosts/swarm/annotations/:id/reopen
  api.patch('/native-hosts/swarm/annotations/:id/reopen', async (c) => {
    try {
      deps.requireApproval(c);
      const revisionReviews = requireRevisionReviews(deps);
      await parseOptionalJsonBody(c, emptyStrictBodySchema);
      const annotation = revisionReviews.reopenAnnotation(c.req.param('id'));
      return c.json({ annotation: sanitizeDiffAnnotation(annotation) });
    } catch (err) {
      return swarmFail(c, err);
    }
  });

  // 15f. PATCH /native-hosts/swarm/annotations/:id/reanchor
  api.patch('/native-hosts/swarm/annotations/:id/reanchor', async (c) => {
    try {
      deps.requireApproval(c);
      const revisionReviews = requireRevisionReviews(deps);
      const input = await parseJsonBody(c, reanchorAnnotationBodySchema);
      const annotationId = c.req.param('id');
      const existing = revisionReviews.getAnnotation(annotationId);
      if (!existing) {
        throw coded(`Diff annotation "${annotationId}" not found.`, 'NOT_FOUND');
      }
      const boundary = await resolveRegisteredProjectAnnotationBoundary(
        deps,
        existing.projectId,
        existing.repositoryKey,
        undefined,
        { requireVerifiedGitRepo: true },
      );
      if (!boundary.repoTop) {
        throw coded(
          'Registered project path is not inside an accessible git repository; refusing unverified annotation anchor.',
          'CONFLICT',
        );
      }
      const effectiveWorktreeId = input.worktreeId ?? existing.worktreeId;
      const verified = await verifyAnnotationAnchorInRegisteredRepo(deps, boundary.repoTop, {
        filePath: existing.filePath,
        projectRel: boundary.projectRel,
        side: existing.side,
        revisionRef: input.revisionRef,
        worktreeId: effectiveWorktreeId,
        staged: input.staged,
        startLine: input.startLine,
        endLine: input.endLine,
        snapshotSha: input.snapshotSha,
        lineAnchorSha: input.lineAnchorSha,
        lineAnchorContent: input.lineAnchorContent,
      });
      const annotation = revisionReviews.reanchorAnnotation(annotationId, {
        revisionRef: verified.revisionRef,
        startLine: input.startLine,
        endLine: input.endLine,
        ...(verified.worktreeId ? { worktreeId: verified.worktreeId } : {}),
        ...(verified.snapshotSha ? { snapshotSha: verified.snapshotSha } : {}),
        lineAnchorSha: verified.lineAnchorSha,
        allowV7Migration: false,
      });
      return c.json({ annotation: sanitizeDiffAnnotation(annotation) });
    } catch (err) {
      return swarmFail(c, err);
    }
  });

  // 15g. POST /native-hosts/swarm/annotations/:id/route-issue
  api.post('/native-hosts/swarm/annotations/:id/route-issue', async (c) => {
    try {
      deps.requireApproval(c);
      const orch = deps.getNativeHosts()?.orchestrationV2;
      const revisionReviews = requireRevisionReviews(deps);
      if (!deps.getIssues()) {
        throw coded('Issues module is disabled.', 'UNAVAILABLE');
      }
      const input = (await parseOptionalJsonBody(c, routeAnnotationIssueBodySchema)) ?? {};
      if (orch) {
        syncRegistryForMutation(orch, deps);
      } else {
        ensureOwnerReviewAgent(revisionReviews.database);
      }
      const routed = await revisionReviews.routeAnnotationToIssue(c.req.param('id'), {
        ...(input.title ? { title: redactSecrets(input.title) } : {}),
        ...(input.revisionRef ? { revisionRef: input.revisionRef } : {}),
        ...(input.severity ? { severity: input.severity } : {}),
        reviewerAgentId: OWNER_REVIEW_AGENT_ID,
        routingAdapter: buildLiveIssueAdapter(orch),
      });
      return c.json({
        routeResult: routed.routeResult,
        finding: sanitizeFinding(routed.finding),
        ...(routed.annotation ? { annotation: sanitizeDiffAnnotation(routed.annotation) } : {}),
      });
    } catch (err) {
      return swarmFail(c, err);
    }
  });

  // 16. POST /native-hosts/swarm/runtime-host/quarantine/clear
  api.post('/native-hosts/swarm/runtime-host/quarantine/clear', async (c) => {
    try {
      deps.requireApproval(c);
      const runtimeHost = requireRuntimeHost(deps);
      const input = await parseJsonBody(c, clearQuarantineBodySchema);
      const cleared = runtimeHost.clearQuarantinedScope(input.scope, redactSecrets(input.reason));
      return c.json({
        cleared,
        scope: input.scope,
        remaining: [...runtimeHost.listQuarantinedScopes()],
      });
    } catch (err) {
      return swarmFail(c, err);
    }
  });
}
