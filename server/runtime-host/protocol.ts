import { z } from 'zod';
import { AllowedBackendSchema, type AllowedBackend } from '../../shared/runtime-contract-v2.js';
import { RUNTIME_DECISIONS, type OwnedProcessIdentity, type RuntimeDecision } from '../../shared/unified.js';
import { isAbsoluteExecutablePath } from '../process/contract.js';
import {
  CONFINEMENT_MODES,
  PROVIDER_LIFECYCLES,
  SESSION_VISIBILITIES,
  type ConfinementMode,
  type LocalSubBackend,
  type OpenCodeLaunchCheck,
  type ProviderCapabilities,
  type ProviderControlRequest,
  type ProviderLifecycle,
  type ProviderToolPicture,
  type SessionVisibility,
} from '../providers/v3/contract.js';
import {
  RuntimeHostPolicyEnvelopeSchema,
  type RuntimeHostPolicyEnvelope,
} from '../providers/v3/host-policy-transport.js';

/**
 * Wire protocol version for `lattice-runtime-host` IPC and `runtime-host.key` descriptors.
 * Bump whenever operations or request/response fields change so a new build never adopts an older build's host.
 */
export const RUNTIME_HOST_PROTOCOL_VERSION = 3 as const;
export const RUNTIME_HOST_MAX_FRAME_BYTES = 4 * 1024 * 1024;
export const RUNTIME_HOST_MAX_BACKPRESSURE_BYTES = 4 * 1024 * 1024;

const NonEmptyString = z.string().trim().min(1);
const PositiveId = z.number().int().min(1).max(2_147_483_647);
const ExecutablePath = z.string().min(1).max(32_768).refine(isAbsoluteExecutablePath, 'executablePath must be a local absolute path');
const LocalSubBackendSchema = z.enum(['strata', 'hermes']);
const SessionVisibilitySchema = z.enum(SESSION_VISIBILITIES);
const ConfinementModeSchema = z.enum(CONFINEMENT_MODES);
const RuntimeDecisionSchema = z.enum(RUNTIME_DECISIONS as [RuntimeDecision, ...RuntimeDecision[]]);

export const RuntimeEventTypeSchema = z.enum([
  'accepted',
  'started',
  'stdout',
  'stderr',
  'progress',
  'completed',
  'failed',
  'stopped',
]);
export type RuntimeEventType = z.infer<typeof RuntimeEventTypeSchema>;

export const RuntimeJournalEventSchema = z.object({
  operationId: NonEmptyString,
  seq: z.number().int().min(1),
  at: NonEmptyString,
  type: RuntimeEventTypeSchema,
  payload: z.unknown(),
}).strict();
export type RuntimeJournalEvent = z.infer<typeof RuntimeJournalEventSchema>;

export const RuntimeOperationStatusSchema = z.enum(['not_received', 'starting', 'running', 'completed', 'failed', 'stopped', 'unknown']);
export type RuntimeOperationStatus = z.infer<typeof RuntimeOperationStatusSchema>;

export const RuntimeResourceStateSchema = z.enum(['held', 'resources_released', 'release_pending', 'release_unconfirmed']);
export type RuntimeResourceState = z.infer<typeof RuntimeResourceStateSchema>;

export const SubscriptionAuthModeSchema = z.enum(['subscription', 'api_key_ref', 'local_endpoint']);
export type SubscriptionAuthMode = z.infer<typeof SubscriptionAuthModeSchema>;

export const RuntimeOperationMetaSchema = z.object({
  operationId: NonEmptyString,
  orderingScope: NonEmptyString,
  sessionId: NonEmptyString,
  backend: AllowedBackendSchema,
  fencingEpoch: z.number().int().min(0),
  requestFingerprint: z.string().regex(/^[0-9a-f]{64}$/).optional(),
  status: RuntimeOperationStatusSchema,
  executionEnded: z.boolean().optional(),
  resourceState: RuntimeResourceStateSchema.optional(),
  pid: z.number().int().min(1).optional(),
  exitCode: z.number().int().nullable().optional(),
  error: z.string().optional(),
  resultPayload: z.unknown().optional(),
  lastSeq: z.number().int().min(0),
  createdAt: NonEmptyString,
  updatedAt: NonEmptyString,
}).strict();
export type RuntimeOperationMeta = z.infer<typeof RuntimeOperationMetaSchema>;

const ToolBridgeSpecSchema = z.object({
  name: NonEmptyString,
  command: NonEmptyString,
  args: z.array(z.string()),
  env: z.record(z.string(), z.string()).optional(),
  folder: NonEmptyString.optional(),
}).strict();

const ContextServerSpecSchema = z.object({
  command: NonEmptyString,
  args: z.array(z.string()),
  env: z.record(z.string(), z.string()).optional(),
}).strict();

export const SessionCallbackKindSchema = z.enum([
  'background_shell_handoff',
  'mcp_refused',
  'vault_note_op',
  'filter_user_skills',
  'kept_room',
]);
export type SessionCallbackKind = z.infer<typeof SessionCallbackKindSchema>;

const ProviderToolPictureSchema = z.object({
  name: NonEmptyString,
  mimeType: z.enum(['image/png', 'image/jpeg', 'image/webp']),
  data: z.string().min(1),
  bytes: z.number().int().nonnegative(),
  width: z.number().int().positive().optional(),
  height: z.number().int().positive().optional(),
}).strict();

export const RuntimeHostRequestSchemas = {
  hello: z.object({
    protocolVersion: z.literal(RUNTIME_HOST_PROTOCOL_VERSION),
    id: PositiveId,
    op: z.literal('hello'),
    authToken: z.string().min(32),
    clientId: NonEmptyString,
    deferControllerClaim: z.boolean().optional(),
    controllerPid: z.number().int().min(1).optional(),
    controllerCreatedAt: NonEmptyString.optional(),
    controllerExecutable: NonEmptyString.optional(),
  }).strict(),
  claimChallenge: z.object({
    protocolVersion: z.literal(RUNTIME_HOST_PROTOCOL_VERSION),
    id: PositiveId,
    op: z.literal('claimChallenge'),
  }).strict(),
  claimController: z.object({
    protocolVersion: z.literal(RUNTIME_HOST_PROTOCOL_VERSION),
    id: PositiveId,
    op: z.literal('claimController'),
    controllerPid: z.number().int().min(1).optional(),
    controllerCreatedAt: NonEmptyString.optional(),
    controllerExecutable: NonEmptyString.optional(),
    challengeNonce: z.string().regex(/^[0-9a-f]{32,128}$/i).optional(),
  }).strict(),
  detachForRestart: z.object({
    protocolVersion: z.literal(RUNTIME_HOST_PROTOCOL_VERSION),
    id: PositiveId,
    op: z.literal('detachForRestart'),
    graceMs: z.number().int().min(200).max(600_000).optional(),
  }).strict(),
  claudeWriter: z.object({
    protocolVersion: z.literal(RUNTIME_HOST_PROTOCOL_VERSION),
    id: PositiveId,
    op: z.literal('claudeWriter'),
    sessionId: NonEmptyString,
    nativeId: NonEmptyString,
  }).strict(),
  listSessions: z.object({
    protocolVersion: z.literal(RUNTIME_HOST_PROTOCOL_VERSION),
    id: PositiveId,
    op: z.literal('listSessions'),
  }).strict(),
  ping: z.object({
    protocolVersion: z.literal(RUNTIME_HOST_PROTOCOL_VERSION),
    id: PositiveId,
    op: z.literal('ping'),
  }).strict(),
  getStatus: z.object({
    protocolVersion: z.literal(RUNTIME_HOST_PROTOCOL_VERSION),
    id: PositiveId,
    op: z.literal('getStatus'),
  }).strict(),
  submitTurn: z.object({
    protocolVersion: z.literal(RUNTIME_HOST_PROTOCOL_VERSION),
    id: PositiveId,
    op: z.literal('submitTurn'),
    operationId: NonEmptyString,
    orderingScope: NonEmptyString,
    sessionId: NonEmptyString,
    backend: AllowedBackendSchema,
    fencingEpoch: z.number().int().min(0),
    executablePath: ExecutablePath,
    args: z.array(z.string()),
    cwd: NonEmptyString,
    env: z.record(z.string(), z.string()).optional(),
    extraEnvAllowlist: z.array(z.string()).optional(),
    explicitEnvOverrides: z.record(z.string(), z.string()).optional(),
    stdinInput: z.string().optional(),
    keepStdinOpen: z.boolean().optional(),
    timeoutMs: z.number().int().min(100).max(3_600_000).optional(),
    turnToolsEnabled: z.boolean().optional(),
    subscriptionAuthMode: SubscriptionAuthModeSchema.optional(),
    contextMetadata: z.record(z.string(), z.unknown()).optional(),
  }).strict(),
  sendInput: z.object({
    protocolVersion: z.literal(RUNTIME_HOST_PROTOCOL_VERSION),
    id: PositiveId,
    op: z.literal('sendInput'),
    operationId: NonEmptyString,
    data: z.string().max(1_048_576),
    endStdin: z.boolean().optional(),
  }).strict(),
  queryOperation: z.object({
    protocolVersion: z.literal(RUNTIME_HOST_PROTOCOL_VERSION),
    id: PositiveId,
    op: z.literal('queryOperation'),
    operationId: NonEmptyString,
    includeEventsAfterSeq: z.number().int().min(0).optional(),
  }).strict(),
  subscribe: z.object({
    protocolVersion: z.literal(RUNTIME_HOST_PROTOCOL_VERSION),
    id: PositiveId,
    op: z.literal('subscribe'),
    operationId: NonEmptyString,
    afterSeq: z.number().int().min(0).optional(),
  }).strict(),
  stopTurn: z.object({
    protocolVersion: z.literal(RUNTIME_HOST_PROTOCOL_VERSION),
    id: PositiveId,
    op: z.literal('stopTurn'),
    operationId: NonEmptyString,
    reason: z.string().optional(),
  }).strict(),
  // --- Protocol-real v3 typed session RPCs ---
  acquireSession: z.object({
    protocolVersion: z.literal(RUNTIME_HOST_PROTOCOL_VERSION),
    id: PositiveId,
    op: z.literal('acquireSession'),
    sessionId: NonEmptyString,
    provider: AllowedBackendSchema,
    localBackend: LocalSubBackendSchema.optional(),
    cwd: NonEmptyString,
    visibility: SessionVisibilitySchema,
    confinement: ConfinementModeSchema,
    accountIdentity: z.string().trim().min(1).max(256).optional(),
    openIfMissing: z.boolean().optional(),
    nativeId: NonEmptyString.optional(),
    hostTools: z.array(NonEmptyString).optional(),
    title: z.string().max(240).optional(),
    allowedRoots: z.array(NonEmptyString).optional(),
    protectedRoots: z.array(NonEmptyString).optional(),
    attachmentRoots: z.array(NonEmptyString).optional(),
    policyEnvelope: RuntimeHostPolicyEnvelopeSchema.optional(),
  }).strict(),
  openSession: z.object({
    protocolVersion: z.literal(RUNTIME_HOST_PROTOCOL_VERSION),
    id: PositiveId,
    op: z.literal('openSession'),
    sessionId: NonEmptyString,
    provider: AllowedBackendSchema,
    localBackend: LocalSubBackendSchema.optional(),
    cwd: NonEmptyString,
    visibility: SessionVisibilitySchema,
    confinement: ConfinementModeSchema,
    accountIdentity: z.string().trim().min(1).max(256).optional(),
    nativeId: NonEmptyString.optional(),
    hostTools: z.array(NonEmptyString).optional(),
    title: z.string().max(240).optional(),
    allowedRoots: z.array(NonEmptyString).optional(),
    protectedRoots: z.array(NonEmptyString).optional(),
    attachmentRoots: z.array(NonEmptyString).optional(),
    vaultRead: z.object({ path: NonEmptyString }).strict().optional(),
    vaultWrite: z.object({ path: NonEmptyString, hasWriter: z.boolean().optional() }).strict().optional(),
    searchProtected: z.array(z.object({ path: NonEmptyString, what: NonEmptyString }).strict()).optional(),
    stagedSkills: z.array(NonEmptyString).optional(),
    userSkillsAllowed: z.array(z.string()).optional(),
    hasUserSkills: z.boolean().optional(),
    hasKeptRoomCallback: z.boolean().optional(),
    hasBackgroundShellHandoff: z.boolean().optional(),
    mcpServers: z.record(z.string(), z.unknown()).optional(),
    mcpReadTools: z.record(z.string(), z.array(NonEmptyString)).optional(),
    mcpMissing: z.record(z.string(), z.string()).optional(),
    mcpLeftOut: z.array(NonEmptyString).optional(),
    hasMcpRefused: z.boolean().optional(),
    toolBridge: ToolBridgeSpecSchema.optional(),
    emptyBridge: ToolBridgeSpecSchema.optional(),
    contextServer: ContextServerSpecSchema.optional(),
    defaultEffort: z.string().trim().min(1).max(64).optional(),
    openCodeCheck: z.object({
      fingerprint: z.string().regex(/^[a-f0-9]{64}$/),
      route: z.object({
        providerId: NonEmptyString, modelId: NonEmptyString, baseUrl: NonEmptyString,
        contextTokens: z.number().int().positive().max(4_194_304).optional(),
        contextSource: z.enum(['owner', 'served', 'launcher']).optional(),
      }).strict(),
    }).strict().optional(),
    transcriptRestore: z.object({
      copyPath: NonEmptyString,
      targetPath: NonEmptyString,
      onlyIfMissing: z.boolean().optional(),
    }).strict().optional(),
    config: z.record(z.string(), z.unknown()).optional(),
    policyEnvelope: RuntimeHostPolicyEnvelopeSchema.optional(),
  }).strict(),
  dispatchSessionTurn: z.object({
    protocolVersion: z.literal(RUNTIME_HOST_PROTOCOL_VERSION),
    id: PositiveId,
    op: z.literal('dispatchSessionTurn'),
    operationId: NonEmptyString,
    orderingScope: NonEmptyString,
    sessionId: NonEmptyString,
    fencingEpoch: z.number().int().min(0),
    text: z.string(),
    context: z.record(z.string(), z.unknown()).optional(),
    images: z.array(NonEmptyString).optional(),
    attachmentPaths: z.array(NonEmptyString).optional(),
    attachmentImages: z.array(z.object({
      path: NonEmptyString,
      mimeType: z.enum(['image/png', 'image/jpeg', 'image/webp']),
    }).strict()).optional(),
    attachmentImagesLeft: z.array(z.object({
      name: NonEmptyString,
      bytes: z.number().int().nonnegative(),
      reason: z.enum(['size', 'count']),
    }).strict()).optional(),
    defaultEffort: z.string().trim().min(1).max(64).optional(),
    vaultWrite: z.object({ path: NonEmptyString, hasWriter: z.boolean().optional() }).strict().optional(),
    stagedSkills: z.array(NonEmptyString).optional(),
    userSkillsAllowed: z.array(z.string()).optional(),
    hasUserSkills: z.boolean().optional(),
    hostToolNames: z.array(NonEmptyString).optional(),
    visibility: SessionVisibilitySchema.optional(),
    timeoutMs: z.number().int().min(100).max(3_600_000).optional(),
    metadata: z.record(z.string(), z.unknown()).optional(),
    policyEnvelope: RuntimeHostPolicyEnvelopeSchema.optional(),
  }).strict(),
  respondControl: z.object({
    protocolVersion: z.literal(RUNTIME_HOST_PROTOCOL_VERSION),
    id: PositiveId,
    op: z.literal('respondControl'),
    operationId: NonEmptyString,
    sessionId: NonEmptyString,
    requestId: NonEmptyString,
    decision: RuntimeDecisionSchema,
    answers: z.record(z.string(), z.array(z.string())).optional(),
    detail: z.string().max(4096).optional(),
  }).strict(),
  cancelSessionTurn: z.object({
    protocolVersion: z.literal(RUNTIME_HOST_PROTOCOL_VERSION),
    id: PositiveId,
    op: z.literal('cancelSessionTurn'),
    operationId: NonEmptyString,
    sessionId: NonEmptyString,
    cooperative: z.boolean().optional(),
    reason: z.string().max(512).optional(),
  }).strict(),
  renameSession: z.object({
    protocolVersion: z.literal(RUNTIME_HOST_PROTOCOL_VERSION),
    id: PositiveId,
    op: z.literal('renameSession'),
    sessionId: NonEmptyString,
    title: z.string().trim().min(1).max(240),
  }).strict(),
  closeSession: z.object({
    protocolVersion: z.literal(RUNTIME_HOST_PROTOCOL_VERSION),
    id: PositiveId,
    op: z.literal('closeSession'),
    sessionId: NonEmptyString,
    reason: z.string().max(512).optional(),
  }).strict(),
  respondHostTool: z.object({
    protocolVersion: z.literal(RUNTIME_HOST_PROTOCOL_VERSION),
    id: PositiveId,
    op: z.literal('respondHostTool'),
    callId: NonEmptyString,
    operationId: NonEmptyString,
    sessionId: NonEmptyString,
    success: z.boolean(),
    text: z.string(),
    pictures: z.array(ProviderToolPictureSchema).optional(),
  }).strict(),
  finalizeReattachedTools: z.object({
    protocolVersion: z.literal(RUNTIME_HOST_PROTOCOL_VERSION),
    id: PositiveId,
    op: z.literal('finalizeReattachedTools'),
    operationId: NonEmptyString,
  }).strict(),
  respondSessionCallback: z.object({
    protocolVersion: z.literal(RUNTIME_HOST_PROTOCOL_VERSION),
    id: PositiveId,
    op: z.literal('respondSessionCallback'),
    callbackId: NonEmptyString,
    sessionId: NonEmptyString,
    ok: z.boolean(),
    value: z.unknown().optional(),
    error: z.string().max(4096).optional(),
  }).strict(),
  clearQuarantinedScope: z.object({
    protocolVersion: z.literal(RUNTIME_HOST_PROTOCOL_VERSION),
    id: PositiveId,
    op: z.literal('clearQuarantinedScope'),
    orderingScope: NonEmptyString,
    reason: z.string().trim().min(1).max(512),
  }).strict(),
  shutdown: z.object({
    protocolVersion: z.literal(RUNTIME_HOST_PROTOCOL_VERSION),
    id: PositiveId,
    op: z.literal('shutdown'),
  }).strict(),
} as const;

export type RuntimeHostOp = keyof typeof RuntimeHostRequestSchemas;

export const RuntimeHostRequestSchema = z.discriminatedUnion('op', [
  RuntimeHostRequestSchemas.hello,
  RuntimeHostRequestSchemas.claimChallenge,
  RuntimeHostRequestSchemas.claimController,
  RuntimeHostRequestSchemas.detachForRestart,
  RuntimeHostRequestSchemas.claudeWriter,
  RuntimeHostRequestSchemas.listSessions,
  RuntimeHostRequestSchemas.ping,
  RuntimeHostRequestSchemas.getStatus,
  RuntimeHostRequestSchemas.submitTurn,
  RuntimeHostRequestSchemas.sendInput,
  RuntimeHostRequestSchemas.queryOperation,
  RuntimeHostRequestSchemas.subscribe,
  RuntimeHostRequestSchemas.stopTurn,
  RuntimeHostRequestSchemas.acquireSession,
  RuntimeHostRequestSchemas.openSession,
  RuntimeHostRequestSchemas.dispatchSessionTurn,
  RuntimeHostRequestSchemas.respondControl,
  RuntimeHostRequestSchemas.cancelSessionTurn,
  RuntimeHostRequestSchemas.renameSession,
  RuntimeHostRequestSchemas.closeSession,
  RuntimeHostRequestSchemas.respondHostTool,
  RuntimeHostRequestSchemas.finalizeReattachedTools,
  RuntimeHostRequestSchemas.respondSessionCallback,
  RuntimeHostRequestSchemas.clearQuarantinedScope,
  RuntimeHostRequestSchemas.shutdown,
]);
export type RuntimeHostRequest = z.infer<typeof RuntimeHostRequestSchema>;

export interface RuntimeHostResponse {
  readonly protocolVersion: typeof RUNTIME_HOST_PROTOCOL_VERSION;
  readonly id: number;
  readonly ok: boolean;
  readonly value?: unknown;
  readonly error?: { readonly code: string; readonly message: string; readonly noRuntimeEffects?: boolean };
}

export interface RuntimeHostEventFrame {
  readonly protocolVersion: typeof RUNTIME_HOST_PROTOCOL_VERSION;
  readonly event: 'operation_event';
  readonly data: RuntimeJournalEvent;
}

export interface HostToolCallFrameData {
  readonly callId: string;
  readonly operationId: string;
  readonly sessionId: string;
  readonly toolName: string;
  readonly input: unknown;
  readonly nativeTurnId?: string;
}

export interface RuntimeHostToolCallFrame {
  readonly protocolVersion: typeof RUNTIME_HOST_PROTOCOL_VERSION;
  readonly event: 'host_tool_call';
  readonly data: HostToolCallFrameData;
}

export interface SessionCallbackFrameData {
  readonly callbackId: string;
  readonly sessionId: string;
  readonly operationId?: string;
  readonly kind: SessionCallbackKind;
  readonly payload: unknown;
}

export interface RuntimeHostSessionCallbackFrame {
  readonly protocolVersion: typeof RUNTIME_HOST_PROTOCOL_VERSION;
  readonly event: 'session_callback';
  readonly data: SessionCallbackFrameData;
}

export type RuntimeHostWireFrame =
  | RuntimeHostRequest
  | RuntimeHostResponse
  | RuntimeHostEventFrame
  | RuntimeHostToolCallFrame
  | RuntimeHostSessionCallbackFrame;

export interface SubmitTurnInput {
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
  readonly keepStdinOpen?: boolean;
  readonly timeoutMs?: number;
  readonly turnToolsEnabled?: boolean;
  readonly subscriptionAuthMode?: SubscriptionAuthMode;
  readonly contextMetadata?: Readonly<Record<string, unknown>>;
}

export interface AcquireSessionInput {
  readonly sessionId: string;
  readonly provider: AllowedBackend;
  readonly localBackend?: LocalSubBackend;
  readonly cwd: string;
  readonly visibility: SessionVisibility;
  readonly confinement: ConfinementMode;
  readonly accountIdentity?: string;
  readonly openIfMissing?: boolean;
  readonly nativeId?: string;
  readonly hostTools?: readonly string[];
  readonly title?: string;
  readonly allowedRoots?: readonly string[];
  readonly protectedRoots?: readonly string[];
  readonly attachmentRoots?: readonly string[];
  readonly policyEnvelope?: RuntimeHostPolicyEnvelope;
}

export interface OpenSessionInput {
  readonly openCodeCheck?: OpenCodeLaunchCheck;
  readonly sessionId: string;
  readonly provider: AllowedBackend;
  readonly localBackend?: LocalSubBackend;
  readonly cwd: string;
  readonly visibility: SessionVisibility;
  readonly confinement: ConfinementMode;
  readonly accountIdentity?: string;
  readonly nativeId?: string;
  readonly hostTools?: readonly string[];
  readonly title?: string;
  readonly allowedRoots?: readonly string[];
  readonly protectedRoots?: readonly string[];
  readonly attachmentRoots?: readonly string[];
  readonly vaultRead?: { readonly path: string };
  readonly vaultWrite?: { readonly path: string; readonly hasWriter?: boolean };
  readonly searchProtected?: ReadonlyArray<{ readonly path: string; readonly what: string }>;
  readonly stagedSkills?: readonly string[];
  readonly userSkillsAllowed?: readonly string[];
  readonly hasUserSkills?: boolean;
  readonly hasKeptRoomCallback?: boolean;
  readonly hasBackgroundShellHandoff?: boolean;
  readonly mcpServers?: Readonly<Record<string, unknown>>;
  readonly mcpReadTools?: Readonly<Record<string, readonly string[]>>;
  readonly mcpMissing?: Readonly<Record<string, string>>;
  readonly mcpLeftOut?: readonly string[];
  readonly hasMcpRefused?: boolean;
  readonly toolBridge?: { readonly name: string; readonly command: string; readonly args: readonly string[]; readonly env?: Readonly<Record<string, string>>; readonly folder?: string };
  readonly emptyBridge?: { readonly name: string; readonly command: string; readonly args: readonly string[]; readonly env?: Readonly<Record<string, string>>; readonly folder?: string };
  readonly contextServer?: { readonly command: string; readonly args: readonly string[]; readonly env?: Readonly<Record<string, string>> };
  readonly defaultEffort?: string;
  readonly transcriptRestore?: { readonly copyPath: string; readonly targetPath: string; readonly onlyIfMissing?: boolean };
  readonly config?: Readonly<Record<string, unknown>>;
  readonly policyEnvelope?: RuntimeHostPolicyEnvelope;
}

export interface HelloResponse {
  readonly authenticated: boolean;
  readonly hostPid: number;
  readonly protocolVersion: number;
  readonly buildId?: string;
}

export interface SubscribeResponse {
  readonly subscribed: boolean;
  readonly replayedCount: number;
  readonly status: string;
  readonly pendingControls?: readonly ProviderControlRequest[];
}

export interface ClaimChallengeResponse {
  readonly required: boolean;
  readonly verifyPipe?: string;
  readonly challengeNonce?: string;
}

export interface ClaimControllerResponse {
  readonly claimed: boolean;
  readonly hostPid: number;
}

export interface DetachForRestartResponse {
  readonly detached: boolean;
  readonly graceMs: number;
  readonly activeOperations: number;
  readonly openSessions: number;
}

/** Private live writer proof. Never include this in a journal, session snapshot or diagnostics. */
export type ClaudeWriterResponse = readonly OwnedProcessIdentity[];

export interface ListSessionsResponse {
  readonly sessions: readonly SessionRpcSnapshot[];
  readonly activeOperations: readonly RuntimeOperationMeta[];
}

export interface SessionRpcSnapshot {
  readonly sessionId: string;
  readonly provider: AllowedBackend;
  readonly localBackend?: LocalSubBackend;
  readonly lifecycle: ProviderLifecycle;
  readonly visibility: SessionVisibility;
  readonly accountIdentity?: string;
  readonly nativeId?: string;
  readonly capabilities: ProviderCapabilities;
  readonly open: boolean;
  readonly openedAt?: string;
  readonly policyEnvelopeDigest?: string;
  readonly cwd?: string;
  readonly confinement?: ConfinementMode;
  readonly title?: string;
  readonly allowedRoots?: readonly string[];
  readonly protectedRoots?: readonly string[];
  readonly attachmentRoots?: readonly string[];
  readonly hostTools?: readonly string[];
  readonly vaultReadRoots?: readonly string[];
  readonly vaultWriteRoots?: readonly string[];
  readonly searchProtected?: boolean;
  readonly approvalMode?: 'ask' | 'scoped' | 'trusted';
  readonly networkGrant?: RuntimeHostPolicyEnvelope['networkGrant'];
  readonly policyEnvelope?: RuntimeHostPolicyEnvelope;
  readonly config?: Readonly<Record<string, unknown>>;
  readonly hasBackgroundShellHandoff?: boolean;
  readonly hasMcpRefused?: boolean;
  readonly hasVaultNoteWriter?: boolean;
  readonly hasUserSkills?: boolean;
  readonly hasKeptRoomCallback?: boolean;
}

export interface DispatchSessionTurnInput {
  readonly operationId: string;
  readonly orderingScope: string;
  readonly sessionId: string;
  readonly fencingEpoch: number;
  readonly text: string;
  readonly context?: Readonly<Record<string, unknown>>;
  readonly images?: readonly string[];
  readonly attachmentPaths?: readonly string[];
  readonly attachmentImages?: ReadonlyArray<{ readonly path: string; readonly mimeType: 'image/png' | 'image/jpeg' | 'image/webp' }>;
  readonly attachmentImagesLeft?: ReadonlyArray<{ readonly name: string; readonly bytes: number; readonly reason: 'size' | 'count' }>;
  readonly defaultEffort?: string;
  readonly vaultWrite?: { readonly path: string; readonly hasWriter?: boolean };
  readonly stagedSkills?: readonly string[];
  readonly userSkillsAllowed?: readonly string[];
  readonly hasUserSkills?: boolean;
  readonly hostToolNames?: readonly string[];
  readonly visibility?: SessionVisibility;
  readonly timeoutMs?: number;
  readonly metadata?: Readonly<Record<string, unknown>>;
  readonly policyEnvelope?: RuntimeHostPolicyEnvelope;
}

export interface RespondControlInput {
  readonly operationId: string;
  readonly sessionId: string;
  readonly requestId: string;
  readonly decision: RuntimeDecision;
  readonly answers?: Readonly<Record<string, readonly string[]>>;
  readonly detail?: string;
}

export interface RespondControlResponse {
  readonly accepted: boolean;
  readonly state: 'sent' | 'resolved';
}

export interface CancelSessionTurnInput {
  readonly operationId: string;
  readonly sessionId: string;
  readonly cooperative?: boolean;
  readonly reason?: string;
}

export interface CancelSessionTurnResponse {
  readonly cancelled: boolean;
  readonly cooperative: boolean;
  readonly executionEnded: boolean;
  readonly resourcesReleased: boolean;
  readonly detail?: string;
}

export interface RenameSessionInput {
  readonly sessionId: string;
  readonly title: string;
}

export interface RenameSessionResponse {
  readonly synced: boolean;
  readonly title: string;
}

export interface CloseSessionInput {
  readonly sessionId: string;
  readonly reason?: string;
}

export interface CloseSessionResponse {
  readonly closed: boolean;
}

export interface RespondHostToolInput {
  readonly callId: string;
  readonly operationId: string;
  readonly sessionId: string;
  readonly success: boolean;
  readonly text: string;
  readonly pictures?: readonly ProviderToolPicture[];
}

export interface RespondHostToolResponse {
  readonly accepted: boolean;
}

export interface FinalizeReattachedToolsResponse {
  readonly finalizedCount: number;
}

export interface RespondSessionCallbackInput {
  readonly callbackId: string;
  readonly sessionId: string;
  readonly ok: boolean;
  readonly value?: unknown;
  readonly error?: string;
}

export interface RespondSessionCallbackResponse {
  readonly accepted: boolean;
}

export interface QueryOperationResponse {
  readonly status: RuntimeOperationStatus;
  readonly meta?: RuntimeOperationMeta;
  readonly events?: RuntimeJournalEvent[];
  readonly pendingControls?: readonly ProviderControlRequest[];
  readonly error?: string;
}

export interface StopTurnResponse {
  readonly stopped: boolean;
  readonly result: string;
  readonly treeEndedZeroRemaining?: boolean;
  readonly executionEnded: boolean;
  readonly resourcesReleased: boolean;
}

export interface ClearQuarantinedScopeInput {
  readonly orderingScope: string;
  readonly reason: string;
}

export interface ClearQuarantinedScopeResponse {
  readonly cleared: boolean;
  readonly orderingScope: string;
}

/** Sanitized host-side status counters (strictly omits PIDs, pipe names, tokens, and raw stderr). */
export interface RuntimeHostStatusSnapshot {
  readonly activeTurnCount: number;
  readonly pendingTurnCount: number;
  readonly uncertainCount: number;
  readonly quarantinedScopeCount: number;
  readonly quarantinedScopes?: readonly string[];
  readonly quarantineStoreCorrupt: boolean;
  readonly knownOperationCount: number;
  readonly openSessionCount?: number;
  readonly processBackend?: 'rust-broker-5b' | 'powershell-fallback' | 'posix-pgid';
}

export { PROVIDER_LIFECYCLES };
export type { RuntimeHostPolicyEnvelope };
