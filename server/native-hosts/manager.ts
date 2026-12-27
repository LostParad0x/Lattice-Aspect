import type { AgentDefaults } from '../../shared/access.js';
import { createHash, timingSafeEqual } from 'node:crypto';
import path from 'node:path';
import { resolveInstallChannel, type InstallChannel } from '../../shared/install-channel.js';
import type {
  ComputeStatusSummary,
  ConversationShadowHook,
  ConversationShadowSnapshot,
  HeadlessHostStatusSummary,
  NativeAuthoritativeStore,
  NativeTrackRolloutState,
  NativeTrackRow,
  NativeWorkspaceOverviewSnapshot,
  RuntimeHostRoutingMode,
  RuntimeHostSessionRouteEntry,
  TerminalHostRoutingMode,
} from '../../shared/native-architecture-contracts.js';
import type { ManagedAction, ManagedSession, OwnedProcessIdentity } from '../../shared/unified.js';
import type { HostTool } from '../agents/managed/host-tools.js';
import { redactSecrets } from '../agents/redact.js';
import type { RuntimeJobs } from '../agents/managed/runtime-job.js';
import {
  ComputeAllocationManager,
  ComputeConsumerBridge,
  createAsyncDockerExecRunner,
  createEnvGcpAccessTokenProvider,
  createGcpHttpsTransport,
  createGcpLoopbackSshJobChannel,
  DockerComputeProvider,
  FixtureComputeProvider,
  GcpComputeProvider,
  type GcpScopedJobChannel,
} from '../compute/index.js';
import type { ComputeConfig } from '../config.js';
import type { SecretProtector } from '../lib/dpapi.js';
import type { SecretStore } from '../lib/secret-store.js';
import type { HostOperationProbeResult, ReconciliationReport } from '../db/outbox.js';
import { LatticePersistenceOwner } from '../db/persistence-owner.js';
import { FsWatchService, type FsWatchOptions, type FsWatchStatus } from '../fs-watch/service.js';
import { HeadlessExecutionHost, HeadlessHostCoordinator, HeadlessHostRegistry } from '../headless-host/index.js';
import {
  createIssueServiceBacklogAdapter,
  createManagedWakeDispatchAdapter,
  createProductionScopedWorkerProvisioner,
  deriveTrustedRepoAliases,
  type ExternalWakeNotification,
  type ExternalWakeNotificationHandler,
  type ExternalWakeNotificationResult,
  type IssueCreatorTarget,
  type ManagedWakeTarget,
  type ProjectSummaryLike,
} from '../orchestration/v2/live-bridges.js';
import {
  createSwarmLeadHostTools,
  getSwarmLeadKickoffRecord,
  KICKOFF_OPERATION_PREFIX,
  kickoffRunLead as executeKickoffRunLead,
  probeKickoffStartupOperation,
  reconcileInterruptedKickoffsOnStartup as runKickoffStartupReconciliation,
  type KickoffRunLeadOptions,
  type KickoffRunLeadResult,
  type KickoffStartupReconciliationReport,
  type SwarmLeadKickoffRecord,
} from '../orchestration/v2/lead-tools.js';
import { createSwarmReviewHostTools } from '../orchestration/v2/review-tools.js';
import type { TransactionalOutboxItem, WakeCapability } from '../../shared/runtime-contract-v2.js';
import { createAppHumanOwnerVerifier } from '../orchestration/v2/owner-verifier.js';
import { OrchestrationV2Facade } from '../orchestration/v2/service-facade.js';
import type { TeamEngineExclusionGuard } from '../orchestration/engine-guard.js';
import { RevisionReviewStore } from '../orchestration/revision-reviews.js';
import { WorktreePrepPool, type WorktreePrepPoolOptions } from '../orchestration/worktree-pool.js';
import type { WorktreeService } from '../orchestration/worktrees.js';
import {
  createProcessHost,
  RustWin32BrokerClient,
  type CreateProcessHostOptions,
  type ProcessHost,
} from '../process/host.js';
import {
  ProviderV3Facade,
  type ProviderV3FacadeOptions,
  type ProviderV3RoutingMode,
  type ProviderV3SanitizedStatus,
} from '../providers/v3/facade.js';
import { registerDefaultV3Drivers, type DefaultV3DriversOptions } from '../providers/v3/index.js';
import {
  isProviderBrokerProtocolClient,
  ProviderBrokerJobs,
  shutdownDefaultProviderBroker,
  type ProviderBrokerOptions,
  type ProviderBrokerProtocolClient,
} from '../providers/v3/drivers/provider-broker.js';
import {
  acknowledgeCorruptLedgerAlert,
  readCorruptLedgerAlert,
  type AcknowledgeCorruptLedgerResult,
  type SendLedgerCorruptAlert,
} from '../providers/v3/ledger.js';
import { ManagedRuntimeHostAdapter } from '../runtime-host/managed-adapter.js';
import { clampOrphanGraceMs } from '../runtime-host/host-descriptor.js';
import {
  SupervisedRuntimeHostClient,
  type SupervisedRuntimeHostOptions,
} from '../runtime-host/supervised-client.js';
import type { TerminalHostRoutingSummary, TerminalJobs } from '../terminal/manager.js';
import {
  SupervisedTerminalHostClient,
  type SupervisedTerminalHostOptions,
} from '../terminal/terminal-host-client.js';
import {
  anyNativeHostEnabled,
  DEFAULT_NATIVE_HOST_FLAGS,
  isRuntimeHostRoutingEnabled,
  NATIVE_AGENT_REGISTRY_READ_SWITCH,
  NATIVE_AGENTS_SQLITE_SWITCH,
  NATIVE_COMPUTE_SWITCH,
  NATIVE_HEADLESS_HOST_SWITCH,
  NATIVE_ORCHESTRATION_SWITCH,
  NATIVE_PROCESS_HOST_SWITCH,
  NATIVE_PROVIDER_BROKER_SWITCH,
  NATIVE_PROVIDER_V3_SWITCH,
  NATIVE_ROOMS_COMPARE_SWITCH,
  NATIVE_ROOMS_SQLITE_SWITCH,
  NATIVE_RUNTIME_HOST_SWITCH,
  NATIVE_SHADOW_DB_SWITCH,
  NATIVE_TERMINAL_HOST_SWITCH,
  NATIVE_WATCHER_SWITCH,
  NATIVE_WORKTREE_POOL_SWITCH,
  NATIVE_WORKTREE_POOL_USE_SWITCH,
  type NativeHostFlags,
} from './flags.js';

function sanitizeStatusReason(raw: string): string {
  return redactSecrets(raw)
    .replace(/\b(authToken|pageKey|brokerPid|hostPid)\s*[:=]\s*[^\s,;}"']+/gi, '$1=[redacted]')
    .replace(/\b(brokerPid|hostPid)\s+\d+\b/gi, '$1=[redacted]')
    .replace(/\b(?:p?pid|parentPid)\s*[=:#]?\s*\d+\b/gi, 'pid [redacted]')
    .replace(/\\\\\.\\pipe\\[^\s"',;)]+/gi, '[pipe]')
    .replace(/\\\\[^\\.\s"',;)]+\\[^\s"',;)]+/g, '[path]')
    .replace(/file:\/\/\/[^\s"',;)]+/gi, '[path]')
    .replace(/(?<![A-Za-z0-9_])[A-Za-z]:(?:\\|\/(?!\/))[^\s"',;)]+/g, '[path]')
    .replace(/\/[^\s"',;)]+\.sock\b/gi, '[socket]')
    .replace(/(?:^|(?<=[\s("'=:]))\/(?:Users|home|tmp|var|private|etc|opt|mnt|root)\/[^\s"',;)]+/g, '[path]')
    .slice(0, 400);
}

function verifyTokenTimingSafe(candidate: string, expected: string | undefined): boolean {
  if (typeof expected !== 'string' || !expected.trim()) return false;
  if (typeof candidate !== 'string' || !candidate.trim()) return false;
  const a = createHash('sha256').update(candidate, 'utf8').digest();
  const b = createHash('sha256').update(expected, 'utf8').digest();
  return timingSafeEqual(a, b);
}

export type TerminalRoutingReaderSummary = Pick<TerminalHostRoutingSummary, 'active' | 'routing' | 'liveSessionCount'> &
  Partial<Pick<TerminalHostRoutingSummary, 'hostCrashCount' | 'existingSessionsFailedOnCrash' | 'newSessionsFallbackActive' | 'lastNativeExitObserved'>>;

/** Sanitized Track 4 agent-registry shadow drift summary surfaced on System (zero secrets/paths/personas). */
export interface AgentRegistryDriftSummary {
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
  readonly lastImportAt?: string;
  readonly importedAgents: number;
  readonly importedSessions: number;
  readonly candidateDuplicateCount: number;
  readonly jsonCount: number;
  readonly sqliteCount: number;
  readonly missingInSqlite: number;
  readonly extraInSqlite: number;
  readonly driftedCount: number;
  readonly driftedByField: {
    readonly name: number;
    readonly hue: number;
    readonly role: number;
    readonly defaults: number;
  };
  readonly registryReadEnabled: boolean;
  readonly authoritativeStore: 'legacy-json';
  readonly lastError?: string;
}

/** Sanitized Track 5 rooms shadow drift summary surfaced on System (zero message bodies/secrets). */
export interface RoomsShadowDriftSummary {
  readonly checked: boolean;
  readonly equivalent: boolean;
  readonly checkedAt?: string;
  readonly ageMs?: number;
  readonly checkCount: number;
  readonly driftCount: number;
  readonly missingRooms: number;
  readonly extraRooms: number;
  readonly missingMessages: number;
  readonly extraMessages: number;
  readonly mismatchedMessages: number;
  readonly lastError?: string;
}

function formatDriftAge(ageMs: number | undefined): string | undefined {
  if (ageMs === undefined || !Number.isFinite(ageMs) || ageMs < 0) return undefined;
  const sec = Math.floor(ageMs / 1000);
  if (sec < 60) return `${sec}s ago`;
  const min = Math.floor(sec / 60);
  if (min < 60) return `${min}m ago`;
  const hr = Math.floor(min / 60);
  if (hr < 24) return `${hr}h ago`;
  const days = Math.floor(hr / 24);
  return `${days}d ago`;
}

function formatIncompleteImport(agentDrift: AgentRegistryDriftSummary): string | undefined {
  if (agentDrift.importCompleted) return undefined;
  const status = agentDrift.lastImportStatus ?? (agentDrift.importInProgress ? 'running' : 'idle');
  const progress = agentDrift.importProcessedSessions !== undefined && agentDrift.importTotalSessions !== undefined
    ? ` (${agentDrift.importProcessedSessions}/${agentDrift.importTotalSessions} sessions)`
    : '';
  if (agentDrift.importInProgress || status === 'running') {
    return `Startup shadow import in progress${progress}`;
  }
  return `Startup shadow import incomplete (${status}${progress ? `, ${agentDrift.importProcessedSessions}/${agentDrift.importTotalSessions} sessions` : ''})`;
}

/** Track 4 agents/sessions storage authority summary provided by OrchestrationStore (`LATTICE_NATIVE_AGENTS_SQLITE`). */
export interface AgentsAuthoritySummary {
  readonly backend: 'json' | 'sqlite';
  readonly authoritativeStore: NativeAuthoritativeStore;
  readonly rollbackRefusedReason?: string;
  readonly cutoverSnapshotPath?: string;
  readonly lastExportAt?: string;
}

/** Track 5 rooms storage authority summary provided by RoomService / rooms-storage (`LATTICE_NATIVE_ROOMS_SQLITE`). */
export interface RoomsAuthoritySummary {
  readonly initializationFailure?: string;
  readonly backend: 'json' | 'sqlite';
  readonly authoritativeStore: NativeAuthoritativeStore;
  readonly rollbackRefusedReason?: string;
  readonly cutoverSnapshotPath?: string;
  readonly lastExportAt?: string;
}

/** Sanitized Track 5 observe-only compare diff metadata (zero message bodies). */
export interface RoomsCompareDiffMeta {
  readonly at: string;
  readonly kind: 'send' | 'fanOut' | 'admission' | 'reservation' | 'stop' | 'cancel';
  readonly roomId: string;
  readonly diffs: readonly string[];
  readonly legacyOk: boolean;
  readonly engineOk: boolean;
  readonly legacyRecipientCount: number;
  readonly engineRecipientCount: number;
  readonly legacyErrorCode?: string;
  readonly engineErrorCode?: string;
}

/** Sanitized Track 5 observe-only rooms compare summary (`LATTICE_NATIVE_ROOMS_COMPARE`). */
export interface RoomsCompareSummary {
  readonly enabled: boolean;
  readonly comparisonsRun: number;
  readonly diffsFound: number;
  readonly dropped: number;
  readonly lastDiffAt?: string;
  readonly recentDiffs: readonly RoomsCompareDiffMeta[];
}

/** Sanitized Track 6 WorktreeService <-> WorktreePrepPool live runtime status (zero raw paths). */
export interface WorktreePoolRuntimeStatus {
  readonly useEnabled: boolean;
  readonly boundToWorktreeService: boolean;
  readonly registeredRepoCount: number;
  readonly preparedCount: number;
  readonly activeCount: number;
  readonly poolClaims: number;
  readonly directFallbacks: number;
  readonly failClosedRefusals: number;
  readonly startupRemovedCount: number;
  readonly startupReconciled: boolean;
}

export interface LiveOrchestrationBridgeDeps {
  readonly getManaged?: () => ManagedWakeTarget | undefined;
  readonly getIssues?: () => IssueCreatorTarget | undefined;
  readonly getProjects?: () => readonly ProjectSummaryLike[];
  readonly getPause?: () => { holding(): string | undefined } | undefined;
  readonly engineGuard?: TeamEngineExclusionGuard;
  readonly resolveTeamIdForSession?: (sessionId: string) => string | undefined;
  readonly deliverExternalWakeNotification?: ExternalWakeNotificationHandler;
  readonly getTeamMemberSessionIds?: () => ReadonlySet<string>;
  /** The owner's starting point for a new agent's permissions, which a swarm's new agents take (2026-12-09). */
  readonly getAgentDefaults?: () => AgentDefaults | undefined;
}

export interface NativeHostsManagerOptions {
  readonly dataDir: string;
  /** Optional owner vault root path passed to WP-7 compute isolation guards (never mounted into compute). */
  readonly vaultPath?: string;
  readonly flags?: Partial<NativeHostFlags>;
  readonly live?: boolean;
  /** Test-only opt-in to allow real OS folder watching when `live === false`. */
  readonly allowNonLiveWatch?: boolean;
  readonly processHostOptions?: CreateProcessHostOptions;
  readonly terminalHostOptions?: Omit<SupervisedTerminalHostOptions, 'processHost'>;
  readonly runtimeHostOptions?: Omit<SupervisedRuntimeHostOptions, 'journalDir'>;
  readonly fsWatchOptions?: FsWatchOptions;
  readonly providerV3Options?: Omit<ProviderV3FacadeOptions, 'runtimeHostAdapter'>;
  readonly defaultV3DriversOptions?: Omit<DefaultV3DriversOptions, 'dataDir'>;
  /** Test-only opt-out to start ProviderV3Facade without registering default drivers. */
  readonly skipDefaultV3Drivers?: boolean;
  /** Service per-boot owner approval token getter (`orchestration.approvalToken`); fails closed when absent. */
  readonly ownerApprovalToken?: () => string | undefined;
  /** Optional `WorktreeService` attached for opt-in Track D (`worktreePool`). */
  readonly worktrees?: WorktreeService;
  /** Optional project root resolver for opt-in Track D (`worktreePool`). */
  readonly resolveRepositoryRoot?: (repositoryKey: string) => string | undefined;
  /** Optional `WorktreePrepPool` overrides (defaults `limits.maxPreparedPerRepo` to `1`). */
  readonly worktreePoolOptions?: Omit<WorktreePrepPoolOptions, 'resolveRepositoryRoot'>;
  /** Optional lazy dependencies for live orchestration wake & Issues backlog routing (Track D). */
  readonly liveOrchestrationDeps?: LiveOrchestrationBridgeDeps;
  /** Explicit install channel override; defaults to `resolveInstallChannel()`. */
  readonly installChannel?: 'v1' | 'v2';
  /** Service startup-captured build identity forwarded to hosts for update-compatibility checks (Fault #2). */
  readonly buildId?: string;
  /** Optional deterministic clock provider threaded through OrchestrationV2, Lead tools, and wake adapters. */
  readonly now?: () => Date;
  /** Optional Obsidian Vault paths denied on opt-in WP-6 headless execution hosts. */
  readonly vaultPaths?: readonly string[];
  /** Optional explicit owner compute driver configuration (from `config.compute`). */
  readonly computeConfig?: ComputeConfig;
  /** Optional headless host coordinator recovery overrides (e.g. `MemoryProtector` in tests). */
  readonly headlessHostOptions?: {
    readonly recoverySecretStore?: SecretStore;
    readonly recoverySecretProtector?: SecretProtector;
  };
}

export interface NativeHostsStatus {
  readonly enabled: boolean;
  readonly started: boolean;
  readonly channel: 'v1' | 'v2';
  readonly flags: NativeHostFlags;
  readonly authoritativeStore: NativeAuthoritativeStore;
  readonly processHost: {
    readonly enabled: boolean;
    readonly active: boolean;
    readonly routing: 'terminal-job-custody' | 'fallback' | 'off';
    readonly backend?: 'rust-broker-5b' | 'powershell-fallback' | 'posix-pgid';
    readonly ready?: boolean;
    readonly serviceVerified?: boolean;
    readonly fallbackReason?: string;
  };
  readonly fsWatch: {
    readonly enabled: boolean;
    readonly active: boolean;
    readonly routing: 'watcher-folder-watch' | 'off';
    readonly activeWatchCount?: number;
    readonly overflowCount?: number;
    readonly suppressedSecretCount?: number;
    readonly lastOverflowAt?: string;
  };
  readonly terminalHost: {
    readonly enabled: boolean;
    /** True only when live TerminalManager PTYs are bound and routing through the supervised terminal host (CP-3.1). */
    readonly active: boolean;
    readonly standbyReady: boolean;
    readonly routing: TerminalHostRoutingMode;
    readonly liveSessionCount?: number;
    readonly backend?: 'terminal-host' | 'in-process-fallback';
    readonly custodyMode?: 'win32-job' | 'posix-pgid' | 'in-process-fallback';
    readonly nativeStderrCount?: number;
    readonly attachConsoleErrorCount?: number;
    readonly hostCrashCount?: number;
    readonly existingSessionsFailedOnCrash?: number;
    readonly newSessionsFallbackActive?: boolean;
    readonly lastNativeExitObserved?: boolean;
    readonly survivesServiceRestart?: boolean;
    readonly reattached?: boolean;
    readonly fallbackReason?: string;
  };
  readonly runtimeHost: {
    readonly enabled: boolean;
    /** True only when at least one session/turn is actively routed through the out-of-process runtime host (live or partial). */
    readonly active: boolean;
    readonly standbyReady: boolean;
    readonly inProcess: boolean;
    readonly survivesServiceRestart: boolean;
    readonly routing: RuntimeHostRoutingMode;
    readonly policyEnvelopeSupported?: boolean;
    readonly activeTurnCount?: number;
    readonly hostedSessionCount?: number;
    readonly hostedTurnsStarted?: number;
    readonly inProcessSessionCount?: number;
    readonly inProcessFallbackSessions?: number;
    readonly uncertainCount?: number;
    readonly quarantinedScopeCount?: number;
    readonly reattached?: boolean;
    readonly hostedActiveOperations?: ReadonlyArray<{ readonly operationId: string; readonly sessionId: string }>;
    readonly sessions?: readonly RuntimeHostSessionRouteEntry[];
    readonly fallbackReason?: string;
  };
  readonly shadowDb: {
    readonly enabled: boolean;
    readonly active: boolean;
    readonly mirroring?: boolean;
    readonly routing: 'shadow-additive-only' | 'shared-owner-for-dependents' | 'off';
    readonly ownerMode?: 'unified-single-owner';
    readonly activeConsumers?: readonly string[];
    readonly requiredBy?: readonly string[];
    readonly agentDrift?: AgentRegistryDriftSummary;
    readonly roomsDrift?: RoomsShadowDriftSummary;
    readonly fallbackReason?: string;
  };
  readonly providerV3: ProviderV3SanitizedStatus;
  readonly providerBroker: {
    readonly enabled: boolean;
    readonly active: boolean;
    readonly routing: 'win32-broker' | 'ready' | 'standby-not-wired' | 'fallback' | 'error' | 'off';
    readonly placedCount?: number;
    readonly fallbackCount?: number;
    readonly activeJobCount?: number;
    readonly brokerCrashCount?: number;
    readonly restartedAfterCrash?: boolean;
    readonly fallbackReason?: string;
  };
  readonly agentRegistryRead: {
    readonly enabled: boolean;
    readonly active: boolean;
    readonly routing: 'sqlite-registry-read' | 'standby-not-wired' | 'fallback' | 'off';
    readonly authoritativeStore: 'legacy-json';
    readonly fallbackReason?: string;
  };
  readonly agentsSqlite: {
    readonly enabled: boolean;
    readonly active: boolean;
    readonly backend: 'json' | 'sqlite';
    readonly authoritativeStore: NativeAuthoritativeStore;
    readonly routing: 'sqlite-authoritative' | 'refused-rollback' | 'standby-not-wired' | 'fallback' | 'off';
    readonly hasCutoverSnapshot?: boolean;
    readonly lastExportAt?: string;
    readonly rollbackRefusedReason?: string;
  };
  readonly roomsSqlite: {
    readonly enabled: boolean;
    readonly active: boolean;
    readonly backend: 'json' | 'sqlite';
    readonly authoritativeStore: NativeAuthoritativeStore;
    readonly routing: 'sqlite-authoritative' | 'refused-rollback' | 'standby-not-wired' | 'fallback' | 'off' | 'initialization-failed';
    readonly hasCutoverSnapshot?: boolean;
    readonly lastExportAt?: string;
    readonly rollbackRefusedReason?: string;
  };
  readonly roomsCompare: {
    readonly enabled: boolean;
    readonly active: boolean;
    readonly routing: 'async-observe-compare' | 'standby-not-wired' | 'off';
    readonly comparisonsRun: number;
    readonly diffsFound: number;
    readonly dropped: number;
    readonly lastDiffAt?: string;
    readonly recentDiffs: readonly RoomsCompareDiffMeta[];
  };
  readonly orchestrationV2: {
    readonly enabled: boolean;
    readonly active: boolean;
    readonly routing: 'sqlite-shadow-orchestration' | 'off' | 'error';
    readonly runCount?: number;
    readonly activeTaskCount?: number;
    readonly pendingMailCount?: number;
    readonly uncertainDispatchCount?: number;
    readonly decisionCount?: number;
    readonly fallbackReason?: string;
  };
  readonly worktreePool: {
    readonly enabled: boolean;
    readonly active: boolean;
    readonly routing: 'sqlite-shadow-worktrees' | 'standby-not-wired' | 'off' | 'error';
    readonly prepared?: number;
    readonly claimed?: number;
    readonly dirty?: number;
    readonly archived?: number;
    readonly broken?: number;
    readonly openAnnotations?: number;
    readonly outdatedAnnotations?: number;
    readonly runtime?: WorktreePoolRuntimeStatus;
    readonly fallbackReason?: string;
  };
  readonly headlessHost: HeadlessHostStatusSummary;
  readonly compute: ComputeStatusSummary;
  readonly tracks: readonly NativeTrackRow[];
}

/**
 * Coordinates opt-in WP-2 native infrastructure behind feature flags (`LATTICE_NATIVE_HOSTS`, OFF by default).
 *
 * Guarantees:
 * - When all flags are OFF, `start()` and `stop()` are zero-side-effect no-ops (no processes, pipes, or SQLite files).
 * - Only terminal job custody (`TerminalManager.jobs`) and Watcher folder watching (`WatcherService.watchFolder`)
 *   route live app traffic when enabled; `RuntimeHostServer` (in-process) and `SupervisedTerminalHostClient`
 *   run as standby hosts only until WP-3+ live routing.
 * - Any native host startup failure degrades cleanly to today's runtime without blocking service boot.
 * - Legacy JSON remains the sole authoritative persistence store (`authoritativeStore: 'legacy-json'`).
 */
export class NativeHostsManager {
  readonly dataDir: string;
  readonly flags: NativeHostFlags;
  readonly channel: InstallChannel;
  private readonly options: NativeHostsManagerOptions;
  private started = false;
  private stopping = false;

  private _processHost: ProcessHost | undefined;
  private _fsWatch: FsWatchService | undefined;
  private _terminalHost: SupervisedTerminalHostClient | undefined;
  private _supervisedRuntimeHost: SupervisedRuntimeHostClient | undefined;
  private _managedRuntimeAdapter: ManagedRuntimeHostAdapter | undefined;
  private _persistence: LatticePersistenceOwner | undefined;
  private _providerV3: ProviderV3Facade | undefined;
  private _orchestrationV2: OrchestrationV2Facade | undefined;
  private _worktreePool: WorktreePrepPool | undefined;
  private _revisionReviews: RevisionReviewStore | undefined;
  private _headlessHostRegistry: HeadlessHostRegistry | undefined;
  private _headlessExecutionHost: HeadlessExecutionHost | undefined;
  private _headlessHostCoordinator: HeadlessHostCoordinator | undefined;
  private _computeManager: ComputeAllocationManager | undefined;
  private _computeConsumers: ComputeConsumerBridge | undefined;

  private processHostError: string | undefined;
  private terminalHostError: string | undefined;
  private runtimeHostError: string | undefined;
  private shadowDbError: string | undefined;
  private providerV3Error: string | undefined;
  private orchestrationV2Error: string | undefined;
  private worktreePoolError: string | undefined;
  private headlessHostError: string | undefined;
  private computeError: string | undefined;
  private terminalRoutingReader: (() => TerminalRoutingReaderSummary) | undefined;
  private providerV3RoutingReader: (() => { readonly bound: boolean; readonly active: boolean; readonly routing: ProviderV3RoutingMode; readonly error?: string }) | undefined;
  private agentDriftReader: (() => AgentRegistryDriftSummary | undefined) | undefined;
  private agentsAuthorityReader: (() => AgentsAuthoritySummary | undefined) | undefined;
  private roomsDriftReader: (() => RoomsShadowDriftSummary | undefined) | undefined;
  private roomsAuthorityReader: (() => RoomsAuthoritySummary | undefined) | undefined;
  private roomsCompareReader: (() => RoomsCompareSummary | undefined) | undefined;
  private worktreePoolStatusReader: (() => WorktreePoolRuntimeStatus) | undefined;
  private fsWatchAdapterBound = false;
  private liveOrchDeps: LiveOrchestrationBridgeDeps;
  private readonly externalWakeHandlers = new Map<string, ExternalWakeNotificationHandler>();
  private readonly externalWakeListeners = new Set<(notice: ExternalWakeNotification) => void>();
  private readonly externalWakeLog: ExternalWakeNotification[] = [];
  private _startupDispatchReconciliation: ReconciliationReport | undefined;
  private _startupKickoffReconciliation: KickoffStartupReconciliationReport | undefined;
  private readonly inFlightKickoffs = new Map<string, Promise<KickoffRunLeadResult>>();
  private dedicatedProviderBroker: RustWin32BrokerClient | undefined;
  private _providerBrokerJobs: ProviderBrokerJobs | undefined;
  private providerBrokerTracker = {
    placedCount: 0,
    fallbackCount: 0,
    activeKeys: new Set<string>(),
    rustOwnedPids: new Map<string, { readonly pid: number; readonly createdAt?: string }>(),
    lastRoute: 'none' as 'none' | 'win32-broker' | 'fallback',
    lastFallbackReason: undefined as string | undefined,
    brokerCrashCount: 0,
    lastBrokerCrashReason: undefined as string | undefined,
    restartedAfterCrash: false,
    lastRestartFailed: false,
  };

  constructor(options: NativeHostsManagerOptions) {
    this.dataDir = options.dataDir;
    this.options = options;
    this.channel = options.installChannel ?? resolveInstallChannel();
    this.liveOrchDeps = options.liveOrchestrationDeps ?? {};
    this.flags = {
      ...DEFAULT_NATIVE_HOST_FLAGS,
      ...(options.flags ?? {}),
    };
    if (this.flags.fsWatch && (options.live !== false || options.allowNonLiveWatch)) {
      this._fsWatch = new FsWatchService(options.fsWatchOptions);
    }
    if (this.flags.providerV3) {
      this.initProviderV3();
    }
  }

  private initProviderV3(): void {
    // Once Provider V3 failed to initialize (e.g. corrupt send-ledger.json was quarantined),
    // keep the latched error surfaced loudly and NEVER retry past it into a clean/v1 state.
    if (this._providerV3 || this.providerV3Error) return;
    try {
      const preferRuntimeHost = Boolean(
        this.flags.runtimeHost && this.options.live !== false && isRuntimeHostRoutingEnabled(),
      );
      const facade = new ProviderV3Facade({
        dataDir: this.dataDir,
        preferRuntimeHost,
        ...this.options.providerV3Options,
        runtimeHostAdapter: () => this._managedRuntimeAdapter,
      });
      if (!this.options.skipDefaultV3Drivers) {
        registerDefaultV3Drivers(facade, {
          dataDir: this.dataDir,
          providerBroker: this.flags.providerBroker ? this.buildProviderBrokerOptions() : { enabled: false },
          ...this.options.defaultV3DriversOptions,
        });
      }
      this._providerV3 = facade;
      this.providerV3Error = undefined;
    } catch (err) {
      this.providerV3Error = err instanceof Error ? err.message : String(err);
    }
  }

  private resolveProviderBrokerUnavailableReason(): string | undefined {
    if (process.platform !== 'win32') {
      return 'Win32 provider broker is Windows-only; using fallback runtimeJobs.';
    }
    if (this.flags.processHost) {
      if (this._processHost && !isProviderBrokerProtocolClient(this._processHost)) {
        return this._processHost.health().unavailableReason ?? this.processHostError ?? 'Win32 process broker unavailable; fell back to runtimeJobs.';
      }
      if (this.processHostError) return this.processHostError;
      if (this.started && !this._processHost) return 'Win32 process broker did not start; fell back to runtimeJobs.';
      return undefined;
    }
    return undefined;
  }

  /** Returns the active Rust Win32 broker client for provider custody (shared `_processHost` when `flags.processHost` is on). */
  getProviderBrokerClient(): ProviderBrokerProtocolClient | undefined {
    if (!this.flags.providerBroker || process.platform !== 'win32') return undefined;
    if (this.flags.processHost) {
      // Strictly share `_processHost`; never allocate a second `dedicatedProviderBroker` while `flags.processHost` is enabled.
      if (this._processHost && isProviderBrokerProtocolClient(this._processHost)) {
        return this._processHost;
      }
      return undefined;
    }
    if (!this.dedicatedProviderBroker) {
      this.dedicatedProviderBroker = new RustWin32BrokerClient({
        unrefChild: true,
        ...this.options.processHostOptions?.rustBroker,
      });
    }
    return this.dedicatedProviderBroker;
  }

  /** Single shared `ProviderBrokerJobs` instance owned by this manager (when `LATTICE_NATIVE_PROVIDER_BROKER` is on). */
  get providerBrokerJobs(): RuntimeJobs | undefined {
    return this._providerBrokerJobs as unknown as RuntimeJobs | undefined;
  }

  /** Returns true when `target` (verified PID + creation timestamp) is currently tracked as owned by the Rust Win32 provider broker. */
  isProviderBrokerPid(target: number | { readonly pid: number; readonly createdAt?: string }): boolean {
    if (!this.flags.providerBroker) return false;
    const pid = typeof target === 'number' ? target : target.pid;
    const createdAt = typeof target === 'number' ? undefined : target.createdAt;
    if (!Number.isInteger(pid) || pid <= 0) return false;
    for (const tracked of this.providerBrokerTracker.rustOwnedPids.values()) {
      if (tracked.pid !== pid) continue;
      if (createdAt && tracked.createdAt && tracked.createdAt !== createdAt) continue;
      return true;
    }
    return false;
  }

  private buildProviderBrokerOptions(): ProviderBrokerOptions {
    const callbacks = {
      getBroker: () => this.getProviderBrokerClient(),
      unavailableReason: () => this.resolveProviderBrokerUnavailableReason(),
      onBrokerRoute: (event: Parameters<NonNullable<ProviderBrokerOptions['onBrokerRoute']>>[0]) => {
        if (event.op === 'spawn' || event.op === 'own') {
          this.providerBrokerTracker.placedCount += 1;
          if (event.key) {
            this.providerBrokerTracker.activeKeys.add(event.key);
            if (event.pid && event.pid > 0) {
              this.providerBrokerTracker.rustOwnedPids.set(event.key, {
                pid: event.pid,
                ...(event.createdAt ? { createdAt: event.createdAt } : {}),
              });
            }
          }
          this.providerBrokerTracker.lastRoute = 'win32-broker';
          this.providerBrokerTracker.lastFallbackReason = undefined;
          this.providerBrokerTracker.lastRestartFailed = false;
          if (this.providerBrokerTracker.brokerCrashCount > 0) {
            this.providerBrokerTracker.restartedAfterCrash = true;
          }
        }
      },
      onJobReleased: (event: Parameters<NonNullable<ProviderBrokerOptions['onJobReleased']>>[0]) => {
        if (event.owner === 'rust') {
          this.providerBrokerTracker.activeKeys.delete(event.key);
          this.providerBrokerTracker.rustOwnedPids.delete(event.key);
        }
      },
      onFallback: (event: Parameters<NonNullable<ProviderBrokerOptions['onFallback']>>[0]) => {
        if (event.op === 'spawn' || event.op === 'own') {
          this.providerBrokerTracker.fallbackCount += 1;
          this.providerBrokerTracker.lastRoute = 'fallback';
          this.providerBrokerTracker.lastFallbackReason = sanitizeStatusReason(event.reason);
        }
      },
      onBrokerCrash: (event: Parameters<NonNullable<ProviderBrokerOptions['onBrokerCrash']>>[0]) => {
        this.providerBrokerTracker.brokerCrashCount += 1;
        this.providerBrokerTracker.lastBrokerCrashReason = sanitizeStatusReason(event.reason);
        for (const k of event.affectedKeys) {
          this.providerBrokerTracker.activeKeys.delete(k);
          this.providerBrokerTracker.rustOwnedPids.delete(k);
        }
        this.providerBrokerTracker.restartedAfterCrash = false;
      },
      onBrokerCrashCleanup: (event: Parameters<NonNullable<ProviderBrokerOptions['onBrokerCrashCleanup']>>[0]) => {
        if (!event.restarted) {
          this.providerBrokerTracker.lastRestartFailed = true;
          this.providerBrokerTracker.lastRoute = 'fallback';
          this.providerBrokerTracker.lastFallbackReason = sanitizeStatusReason(
            event.restartError ?? 'Provider process broker failed to restart after crash; next turn will fall back to runtimeJobs.',
          );
        }
        if (event.unconfirmedKeys.length > 0) {
          const note = `descendant exit unconfirmed for ${event.unconfirmedKeys.length} provider job(s)`;
          const base = this.providerBrokerTracker.lastBrokerCrashReason ?? sanitizeStatusReason(event.reason);
          this.providerBrokerTracker.lastBrokerCrashReason = sanitizeStatusReason(`${base}; ${note}`);
        }
      },
    };
    if (!this._providerBrokerJobs) {
      this._providerBrokerJobs = new ProviderBrokerJobs(callbacks);
    }
    return {
      enabled: true,
      instance: this._providerBrokerJobs as unknown as RuntimeJobs,
      broker: callbacks.getBroker,
      unavailableReason: callbacks.unavailableReason,
      onBrokerRoute: callbacks.onBrokerRoute,
      onJobReleased: callbacks.onJobReleased,
      onFallback: callbacks.onFallback,
      onBrokerCrash: callbacks.onBrokerCrash,
      onBrokerCrashCleanup: callbacks.onBrokerCrashCleanup,
    };
  }

  get processHost(): ProcessHost | undefined {
    return this._processHost;
  }

  get fsWatch(): FsWatchService | undefined {
    return this._fsWatch;
  }

  get terminalHost(): SupervisedTerminalHostClient | undefined {
    return this._terminalHost;
  }

  get supervisedRuntimeHost(): SupervisedRuntimeHostClient | undefined {
    return this._supervisedRuntimeHost;
  }

  get managedRuntimeAdapter(): ManagedRuntimeHostAdapter | undefined {
    return this._managedRuntimeAdapter;
  }

  get runtimeHostClient(): SupervisedRuntimeHostClient | undefined {
    return this._supervisedRuntimeHost;
  }

  get persistence(): LatticePersistenceOwner | undefined {
    return this._persistence;
  }

  get shadowDb(): LatticePersistenceOwner | undefined {
    return this.flags.shadowDb ? this._persistence : undefined;
  }

  get providerV3(): ProviderV3Facade | undefined {
    return this._providerV3;
  }

  get orchestrationV2(): OrchestrationV2Facade | undefined {
    return this._orchestrationV2;
  }

  /**
   * Where the swarm engine is (the Swarm redesign, 2026-12-09): off (its switch is off), starting (on, and the shared
   * store and engine are still opening after a start), ready, or failed with the sanitized reason. The Swarm screens
   * say "Swarm is starting…" in the startup window rather than that swarms are off.
   */
  get orchestrationV2Phase(): { readonly phase: 'off' | 'starting' | 'ready' | 'failed'; readonly reason?: string } {
    if (!this.flags.orchestrationV2) return { phase: 'off' };
    if (this._orchestrationV2) return { phase: 'ready' };
    if (this.orchestrationV2Error) return { phase: 'failed', reason: this.orchestrationV2Error };
    return { phase: 'starting' };
  }

  get worktreePool(): WorktreePrepPool | undefined {
    return this._worktreePool;
  }

  get revisionReviews(): RevisionReviewStore | undefined {
    return this._revisionReviews;
  }

  get headlessHostRegistry(): HeadlessHostRegistry | undefined {
    return this._headlessHostRegistry;
  }

  get headlessExecutionHost(): HeadlessExecutionHost | undefined {
    return this._headlessExecutionHost;
  }

  get headlessHostCoordinator(): HeadlessHostCoordinator | undefined {
    return this._headlessHostCoordinator;
  }

  get computeManager(): ComputeAllocationManager | undefined {
    return this._computeManager;
  }

  get computeConsumers(): ComputeConsumerBridge | undefined {
    return this._computeConsumers;
  }

  /** Sanitized initialization error when `LATTICE_NATIVE_PROVIDER_V3` is ON and facade/ledger init failed. */
  get providerV3InitError(): string | undefined {
    return this.providerV3Error ? redactSecrets(this.providerV3Error).slice(0, 400) : undefined;
  }

  /** Reads any durable corrupt `send-ledger.json` alert recorded under `dataDir/provider-v3`. */
  corruptLedgerAlert(): SendLedgerCorruptAlert | undefined {
    return readCorruptLedgerAlert(this.dataDir);
  }

  /**
   * Explicitly acknowledges a quarantined corrupt `send-ledger.json` alert (leaving the quarantined
   * `.corrupt-*.json` file intact for inspection) so subsequent starts — and re-initialization once
   * acknowledged — can proceed safely. Never reports success when the quarantine move failed or the
   * original corrupt `send-ledger.json` remains unquarantined on disk; names all affected conversations
   * and seeds unresolved `unknown` ledger entries for them upon re-initialization.
   */
  acknowledgeCorruptLedger(note?: string): AcknowledgeCorruptLedgerResult {
    const existing = readCorruptLedgerAlert(this.dataDir);
    if (!existing || existing.acknowledged) {
      return {
        ok: false,
        acknowledged: false,
        error: 'No unacknowledged corrupt Provider V3 ledger alert is present.',
        ...(existing ? { quarantinedFile: existing.quarantinedFile } : {}),
        affectedConversations: existing?.affectedConversations ?? [],
        unparseable: existing?.unparseable ?? false,
        ...(existing ? { alert: existing } : {}),
      };
    }
    let alert: SendLedgerCorruptAlert | undefined;
    try {
      alert = acknowledgeCorruptLedgerAlert(this.dataDir, note);
    } catch (err) {
      const msg = redactSecrets(err instanceof Error ? err.message : String(err)).slice(0, 400);
      return {
        ok: false,
        acknowledged: false,
        error: msg,
        quarantinedFile: existing.quarantinedFile,
        affectedConversations: existing.affectedConversations,
        unparseable: existing.unparseable,
        alert: existing,
      };
    }
    if (!alert) {
      return {
        ok: false,
        acknowledged: false,
        error: 'No unacknowledged corrupt Provider V3 ledger alert is present.',
        affectedConversations: [],
        unparseable: false,
      };
    }
    this.providerV3Error = undefined;
    if (this.flags.providerV3 && !this.stopping && !this._providerV3) {
      this.initProviderV3();
    } else if (this._providerV3) {
      alert = this._providerV3.core.ledger.seedAcknowledgedCorruptUnknowns(alert);
    }
    if (this.providerV3Error) {
      const sanitizedError = redactSecrets(this.providerV3Error).slice(0, 400);
      const latest = readCorruptLedgerAlert(this.dataDir) ?? alert;
      return {
        ok: false,
        acknowledged: false,
        error: sanitizedError,
        quarantinedFile: latest.quarantinedFile,
        affectedConversations: latest.affectedConversations,
        unparseable: latest.unparseable,
        alert: latest,
      };
    }
    const finalAlert = readCorruptLedgerAlert(this.dataDir) ?? alert;
    return {
      ok: true,
      acknowledged: true,
      quarantinedFile: finalAlert.quarantinedFile,
      affectedConversations: finalAlert.affectedConversations,
      unparseable: finalAlert.unparseable,
      alert: finalAlert,
    };
  }

  /** Binds TerminalManager's strictly sanitized live PTY routing summary (CP-3.1). */
  bindTerminalRoutingSummary(
    reader: () => TerminalRoutingReaderSummary,
  ): void {
    this.terminalRoutingReader = reader;
  }

  /** Binds ManagedSessions' live Provider V3 routing summary so status truthfully distinguishes standby vs ready vs live vs error routing. */
  bindProviderV3RoutingSummary(
    reader: () => { readonly bound: boolean; readonly active: boolean; readonly routing: ProviderV3RoutingMode; readonly error?: string },
  ): void {
    this.providerV3RoutingReader = reader;
  }

  /** Binds lazy live ManagedSessions, Issues, Projects, and Pause getters for Track D wake & backlog routing. */
  bindLiveOrchestrationDeps(deps: LiveOrchestrationBridgeDeps): void {
    this.liveOrchDeps = { ...this.liveOrchDeps, ...deps };
    if (this.liveOrchDeps.engineGuard) {
      this.liveOrchDeps.engineGuard.bindDb(() => (this._persistence?.isOpen ? this._persistence.db : undefined));
      this._orchestrationV2?.dispatcher.syncTeamEngineFences();
    }
  }

  private deriveTrustedRepoAliasesForRun(runId: string): string[] {
    const run = this._orchestrationV2?.runs.getRun(runId);
    if (!run?.projectId) return [];
    return deriveTrustedRepoAliases(
      run.projectId,
      this.liveOrchDeps.getProjects?.() ?? [],
      this.options.resolveRepositoryRoot,
    );
  }

  /**
   * Production Swarm Lead `HostTool` boundary for `server/app.ts` `turnTools(s, a)` (BB-1).
   * Returns `[]` whenever `orchestrationV2` is OFF or `session` is not the assigned active Lead
   * of a running, non-stopped v2 run — zero impact on legacy/v1 turns.
   */
  swarmLeadTools(session: ManagedSession, action?: ManagedAction): HostTool[] {
    if (!this.flags.orchestrationV2 || !this._orchestrationV2) {
      return [];
    }
    return createSwarmLeadHostTools({
      orch: this._orchestrationV2,
      session,
      ...(action ? { action } : {}),
      getManaged: () => this.liveOrchDeps.getManaged?.(),
      getPause: () => this.liveOrchDeps.getPause?.(),
      getTrustedRepoAliases: (runId) => this.deriveTrustedRepoAliasesForRun(runId),
      ...(this.options.now ? { now: this.options.now } : {}),
    });
  }

  /**
   * A swarm agent's review tools (2026-12-09): record a verdict, add, route and resolve findings, for the Coordinator and
   * every bound agent of a running run. [] when orchestrationV2 is off or the session is bound to no running run.
   */
  swarmReviewTools(session: ManagedSession, action?: ManagedAction): HostTool[] {
    if (!this.flags.orchestrationV2 || !this._orchestrationV2) return [];
    return createSwarmReviewHostTools({
      orch: this._orchestrationV2,
      session,
      ...(action ? { action } : {}),
      revisionReviews: () => this._revisionReviews,
      getManaged: () => this.liveOrchDeps.getManaged?.(),
      getPause: () => this.liveOrchDeps.getPause?.(),
      getIssues: () => this.liveOrchDeps.getIssues?.(),
      getProjects: () => this.liveOrchDeps.getProjects?.() ?? [],
      getTrustedRepoAliases: (runId) => this.deriveTrustedRepoAliasesForRun(runId),
      ...(this.options.now ? { now: this.options.now } : {}),
    });
  }

  /**
   * Durable, crash-safe, idempotent initial Lead kickoff for a running orchestration v2 run (BB-1).
   * Single-flight guarded per `runId` so concurrent callers cannot emit duplicate turns.
   */
  async kickoffRunLead(runId: string, options: KickoffRunLeadOptions = {}): Promise<KickoffRunLeadResult> {
    if (!this.flags.orchestrationV2 || !this._orchestrationV2) {
      return {
        ok: false,
        state: 'refused',
        runId,
        operationId: `${KICKOFF_OPERATION_PREFIX}${runId}`,
        turnExecutionClaimed: false,
        code: 'CONFLICT',
        error: 'Orchestration v2 switch is disabled in Lattice Aspect.',
      };
    }
    const existingFlight = this.inFlightKickoffs.get(runId);
    if (existingFlight) {
      const settled = await existingFlight;
      if (settled.ok && (settled.state === 'committed' || settled.state === 'notified_for_pull')) {
        return {
          ...settled,
          state: 'already_kicked_off',
          turnExecutionClaimed: false,
        };
      }
      return settled;
    }
    const orch = this._orchestrationV2;
    const flight = executeKickoffRunLead(
      {
        orch,
        getManaged: () => this.liveOrchDeps.getManaged?.(),
        getPause: () => this.liveOrchDeps.getPause?.(),
        getTrustedRepoAliases: (rid) => this.deriveTrustedRepoAliasesForRun(rid),
        ...(this.options.now ? { now: this.options.now } : {}),
      },
      runId,
      options,
    ).finally(() => {
      if (this.inFlightKickoffs.get(runId) === flight) {
        this.inFlightKickoffs.delete(runId);
      }
    });
    this.inFlightKickoffs.set(runId, flight);
    return flight;
  }

  /** Read-only reader for a run's durable kickoff metadata record. */
  getKickoffRecord(runId: string): SwarmLeadKickoffRecord | undefined {
    if (!this._orchestrationV2) return undefined;
    return getSwarmLeadKickoffRecord(this._orchestrationV2, runId);
  }

  /**
   * Reconciles interrupted `submitting` / `uncertain` Lead kickoff operations conservatively
   * without blind resend (called automatically on `start()` when `orchestrationV2` is ON).
   */
  reconcileInterruptedKickoffsOnStartup(nowMs?: number): KickoffStartupReconciliationReport | undefined {
    if (!this._orchestrationV2) return undefined;
    const report = runKickoffStartupReconciliation(
      {
        orch: this._orchestrationV2,
        getManaged: () => this.liveOrchDeps.getManaged?.(),
        ...(this.options.now ? { now: this.options.now } : {}),
      },
      nowMs,
    );
    this._startupKickoffReconciliation = report;
    return report;
  }

  /** Returns the latest startup kickoff reconciliation report when orchestrationV2 started. */
  getStartupKickoffReconciliation(): KickoffStartupReconciliationReport | undefined {
    return this._startupKickoffReconciliation;
  }

  /**
   * Registers a production notification-only wake delivery handler for an external MCP principal
   * (`wakeMode: 'notification_only'`). Returns an unsubscribe callback.
   */
  registerExternalWakeHandler(agentId: string, handler: ExternalWakeNotificationHandler): () => void {
    const key = agentId.trim();
    if (!key) return () => undefined;
    this.externalWakeHandlers.set(key, handler);
    return () => {
      if (this.externalWakeHandlers.get(key) === handler) {
        this.externalWakeHandlers.delete(key);
      }
    };
  }

  /** Subscribes a passive observer to metadata-only external wake notifications. */
  onExternalWakeNotification(listener: (notice: ExternalWakeNotification) => void): () => void {
    this.externalWakeListeners.add(listener);
    return () => {
      this.externalWakeListeners.delete(listener);
    };
  }

  /** Returns recent strictly metadata-only external wake notifications (bounded ring buffer). */
  listExternalWakeNotifications(agentId?: string, limit = 50): ExternalWakeNotification[] {
    const filtered = agentId ? this.externalWakeLog.filter((n) => n.agentId === agentId) : this.externalWakeLog;
    const bounded = Math.max(1, Math.min(200, Math.floor(limit)));
    return filtered.slice(-bounded);
  }

  /** Returns the latest startup dispatch reconciliation report when orchestrationV2 started. */
  getStartupDispatchReconciliation(): ReconciliationReport | undefined {
    return this._startupDispatchReconciliation;
  }

  private async deliverExternalWake(
    notice: ExternalWakeNotification,
    capability: WakeCapability,
  ): Promise<ExternalWakeNotificationResult> {
    const perAgent = this.externalWakeHandlers.get(notice.agentId);
    if (perAgent) {
      const res = await perAgent(notice, capability);
      if (res && res.delivered === false) {
        return res;
      }
    } else if (this.liveOrchDeps.deliverExternalWakeNotification) {
      const res = await this.liveOrchDeps.deliverExternalWakeNotification(notice, capability);
      if (res && res.delivered === false) {
        return res;
      }
    }
    this.externalWakeLog.push(notice);
    if (this.externalWakeLog.length > 200) {
      this.externalWakeLog.splice(0, this.externalWakeLog.length - 200);
    }
    for (const listener of [...this.externalWakeListeners]) {
      try {
        listener(notice);
      } catch {
        // Passive observer errors never break notification delivery.
      }
    }
    return { delivered: true, detail: 'Metadata-only notification delivered; message retained pending for pull.' };
  }

  private async probeStartupDispatchOperation(
    operationId: string,
    item: TransactionalOutboxItem,
  ): Promise<HostOperationProbeResult> {
    if (operationId.startsWith(KICKOFF_OPERATION_PREFIX) && this._orchestrationV2) {
      return probeKickoffStartupOperation(
        this._orchestrationV2,
        this.liveOrchDeps.getManaged?.(),
        operationId,
        item,
      );
    }
    const dispatch = this._orchestrationV2?.runs.getDispatchByOperationId(operationId);
    const managed = this.liveOrchDeps.getManaged?.();
    if (dispatch && managed) {
      const actionId = managed.sendActionId?.(`swarm-dispatch:${dispatch.id}`);
      if (actionId) {
        const outcome = managed.actionOutcome?.(actionId);
        if (outcome) {
          if (outcome.uncertain || outcome.action.delivery === 'unknown' || outcome.action.terminalResult?.state === 'unknown') {
            return {
              status: 'unknown',
              ...(outcome.action.error ? { error: outcome.action.error } : {}),
            };
          }
          if (!outcome.settled) {
            return { status: 'running' };
          }
          if (outcome.action.delivery === 'cancelled' || outcome.action.terminalResult?.state === 'cancelled') {
            return {
              status: 'cancelled',
              ...(outcome.action.error ? { error: outcome.action.error } : {}),
            };
          }
          if (outcome.action.terminalResult?.state === 'finished') {
            return { status: 'completed' };
          }
          if (outcome.action.delivery === 'failed' || outcome.action.terminalResult?.state === 'failed') {
            return {
              status: 'failed',
              ...(outcome.action.error ? { error: outcome.action.error } : {}),
            };
          }
        }
      }
    }
    return {
      status: 'unknown',
      error: 'No verified live host outcome after restart; conservative reconciliation required.',
    };
  }

  /** Binds Track 4's sanitized agent-registry shadow drift summary reader for System status. */
  bindAgentRegistryDriftSummary(reader: () => AgentRegistryDriftSummary | undefined): void {
    this.agentDriftReader = reader;
  }

  /** Binds Track 4's agents/sessions storage authority reader (`LATTICE_NATIVE_AGENTS_SQLITE`) for dynamic authoritativeStore & rollback-refusal reporting. */
  bindAgentsAuthorityReader(reader: (() => AgentsAuthoritySummary | undefined) | undefined): void {
    this.agentsAuthorityReader = reader;
  }

  /** Binds Track 5's sanitized rooms shadow drift summary reader for System status. */
  bindRoomsDriftSummary(reader: () => RoomsShadowDriftSummary | undefined): void {
    this.roomsDriftReader = reader;
  }

  /** Binds Track 5's rooms storage authority reader (`LATTICE_NATIVE_ROOMS_SQLITE`) for dynamic authoritativeStore & rollback-refusal reporting. */
  bindRoomsAuthorityReader(reader: (() => RoomsAuthoritySummary | undefined) | undefined): void {
    this.roomsAuthorityReader = reader;
  }

  /** Binds Track 5's async observe-only rooms compare summary reader (`LATTICE_NATIVE_ROOMS_COMPARE`) for System status. */
  bindRoomsCompareSummary(reader: (() => RoomsCompareSummary | undefined) | undefined): void {
    this.roomsCompareReader = reader;
  }

  /** Binds Track 6's sanitized WorktreeService <-> WorktreePrepPool runtime status reader for System status. */
  bindWorktreePoolStatusReader(reader: () => WorktreePoolRuntimeStatus): void {
    this.worktreePoolStatusReader = reader;
  }

  private async startTerminalHost(): Promise<void> {
    // Supervised Terminal Host (on Windows requires processHost for Win32 job custody; when --no-process-host
    //    is set, degrade cleanly to in-process node-pty fallback instead of silently spawning the Rust broker).
    if (this.flags.terminalHost) {
      if (process.platform === 'win32' && !this.flags.processHost) {
        this.terminalHostError = 'Process host is turned off (--no-process-host); hosted terminals fell back to in-process node-pty.';
      } else {
        try {
          const th = new SupervisedTerminalHostClient({
            dataDir: this.dataDir,
            persistAcrossRestart: this.options.live !== false,
            ...(this.options.buildId ? { buildId: this.options.buildId } : {}),
            ...this.options.terminalHostOptions,
            ...(this._processHost ? { processHost: this._processHost } : {}),
          });
          await th.start();
          this._terminalHost = th;
          const tel = th.getTelemetry();
          if (tel.backend !== 'terminal-host' && tel.fallbackReason) {
            this.terminalHostError = tel.fallbackReason;
          }
        } catch (err) {
          this.terminalHostError = err instanceof Error ? err.message : String(err);
        }
      }
    }
  }

  private async startRuntimeHost(): Promise<void> {
    // Supervised out-of-process Runtime Host child + ManagedRuntimeHostAdapter (CP-3.2; live ManagedSessions
    //    provider turns remain on runtime-starter.ts until live cutover is authorized).
    //    Item #8: On Windows, the runtime host never runs without verified Win32 job custody (processHost).
    if (this.flags.runtimeHost) {
      if (process.platform === 'win32' && !this.flags.processHost && !this.options.runtimeHostOptions?.attachExisting) {
        this.runtimeHostError = 'Process host is turned off (--no-process-host); runtime host requires Win32 job custody.';
      } else {
        let client: SupervisedRuntimeHostClient | undefined;
        try {
          const journalDir = path.join(this.dataDir, 'native-hosts', 'runtime-journal');
          const rawGraceEnv = this.options.live !== false ? process.env.LATTICE_RUNTIME_HOST_ORPHAN_GRACE_MS : undefined;
          const envOrphanGraceMs = rawGraceEnv !== undefined && rawGraceEnv.trim() !== '' && Number.isFinite(Number(rawGraceEnv))
            ? clampOrphanGraceMs(Number(rawGraceEnv))
            : undefined;
          client = new SupervisedRuntimeHostClient({
            journalDir,
            dataDir: this.dataDir,
            clientId: `service-${process.pid}`,
            persistAcrossRestart: this.options.live !== false,
            ...(envOrphanGraceMs !== undefined ? { orphanGraceMs: envOrphanGraceMs } : {}),
            ...(this.options.buildId ? { buildId: this.options.buildId } : {}),
            ...this.options.runtimeHostOptions,
            ...(this._processHost ? { processHost: this._processHost } : {}),
          });
          await client.start();
          this._supervisedRuntimeHost = client;
          if (client.connected) {
            this._managedRuntimeAdapter = new ManagedRuntimeHostAdapter({ host: client, dataDir: this.dataDir });
          } else {
            this.runtimeHostError = client.fallbackReason ?? 'Supervised runtime-host failed to start.';
          }
        } catch (err) {
          if (client) {
            await client.shutdown().catch(() => undefined);
          }
          this.runtimeHostError = err instanceof Error ? err.message : String(err);
        }
      }
    }
  }

  /**
   * Starts enabled native hosts in dependency order. Never throws: every host degrades cleanly
   * to today's runtime on failure while recording its fallback reason in `status()`.
   */
  async start(preparedProcessHost?: ProcessHost): Promise<void> {
    if (preparedProcessHost && (this.started || this.stopping || !this.flags.processHost) && this._processHost !== preparedProcessHost) {
      await preparedProcessHost.shutdown().catch(() => undefined);
    }
    if (this.started || this.stopping) return;
    if (!anyNativeHostEnabled(this.flags)) {
      this.started = true;
      return;
    }

    // 1. Unified ProcessHost (only when processHost itself is enabled; --no-process-host truly turns it off).
    if (this.flags.processHost) {
      try {
        this._processHost = preparedProcessHost ?? await createProcessHost(this.options.processHostOptions);
      } catch (err) {
        this.processHostError = err instanceof Error ? err.message : String(err);
      }
    }

    // 2. FsWatchService (live or explicitly allowed non-live test only).
    if (this.flags.fsWatch && !this._fsWatch && (this.options.live !== false || this.options.allowNonLiveWatch)) {
      this._fsWatch = new FsWatchService(this.options.fsWatchOptions);
    }

    // Each host uses its own endpoint, descriptor and job on the ready process host.
    // Both must finish startup or record their fallback before provider wiring and reattachment.
    await Promise.all([this.startTerminalHost(), this.startRuntimeHost()]);

    // 5. Option 3 Provider V3 facade (default ON in v2 only; OFF by default in v1/main).
    if (this.flags.providerV3) {
      this.initProviderV3();
    }

    // 6. Single-owner SQLite persistence (`LatticePersistenceOwner`, Track B): one OS + sync writer-locked
    //    `LatticeDb` handle shared cleanly across `shadowDb` and opt-in Tracks C, D, E, F (`legacy-json`
    //    remains sole authoritative store; `ignoredByOlder: true`). Never throws on lock contention.
    const needsSqlite = this.flags.shadowDb
      || this.flags.agentsSqlite
      || this.flags.orchestrationV2
      || this.flags.worktreePool
      || this.flags.headlessHost
      || this.flags.compute;
    if (needsSqlite) {
      let owner: LatticePersistenceOwner | undefined;
      try {
        owner = await LatticePersistenceOwner.open(this.dataDir);
        this._persistence = owner;
      } catch (err) {
        const msg = sanitizeStatusReason(
          `Shared LatticeDb writer lock unavailable: ${err instanceof Error ? err.message : String(err)}`,
        );
        if (this.flags.shadowDb) this.shadowDbError = msg;
        if (this.flags.orchestrationV2) this.orchestrationV2Error = msg;
        if (this.flags.worktreePool) this.worktreePoolError = msg;
        if (this.flags.headlessHost) this.headlessHostError = msg;
        if (this.flags.compute) this.computeError = msg;
      }

      if (owner) {
        if (this.flags.shadowDb) {
          owner.registerConsumer('shadowDb');
        }
        if (this.flags.agentsSqlite) {
          owner.registerConsumer('agents-sqlite');
        }

        const sharedDb = owner.db;
        // Seam 3 (BB-4): Bind persisted TeamEngineExclusionGuard to SQLite as soon as persistence opens
        // so active and `stop_unconfirmed` team fences restore deterministically across restarts.
        this.liveOrchDeps.engineGuard?.bindDb(() => (this._persistence?.isOpen ? this._persistence.db : undefined));
        const ownerVerifier = createAppHumanOwnerVerifier({
          expectedApprovalToken: () => this.options.ownerApprovalToken?.(),
        });

        if (this.flags.orchestrationV2) {
          try {
            const wakeAdapter = createManagedWakeDispatchAdapter({
              getManaged: () => this.liveOrchDeps.getManaged?.(),
              getWakeNegotiator: () => this._orchestrationV2?.wakeNegotiator,
              getPause: () => this.liveOrchDeps.getPause?.(),
              isRunBlocked: (runId) => Boolean(this._orchestrationV2?.isRunStoppedOrPaused(runId)),
              isAgentRemoved: (runId, agentId) => Boolean(this._orchestrationV2?.isAgentRemovedFromRun(runId, agentId)),
              validateRunGrant: (info) => this._orchestrationV2?.validateWakeGrant(info.runId, {
                ...info,
                includeCurrentMessageInCap: true,
                trustedRepoAliases: this.deriveTrustedRepoAliasesForRun(info.runId),
              }),
              ...(this.options.now ? { now: this.options.now } : {}),
              deliverNotification: (notice, capability) => this.deliverExternalWake(notice, capability),
              onWakeActionDispatched: (info) => {
                this._orchestrationV2?.recordWakeActionDispatched(info);
              },
            });
            const createBacklogIssue = createIssueServiceBacklogAdapter({
              getIssues: () => this.liveOrchDeps.getIssues?.(),
              getProjects: () => this.liveOrchDeps.getProjects?.() ?? [],
            });
            const provisionScopedWorker = createProductionScopedWorkerProvisioner({
              getManaged: () => this.liveOrchDeps.getManaged?.(),
              getWorktrees: () => this.options.worktrees,
              getProjects: () => this.liveOrchDeps.getProjects?.() ?? [],
              resolveRepositoryRoot: this.options.resolveRepositoryRoot,
              getDb: () => sharedDb,
              getWakeNegotiator: () => this._orchestrationV2?.wakeNegotiator,
              getTeamMemberSessionIds: () => this.liveOrchDeps.getTeamMemberSessionIds?.() ?? new Set<string>(),
              getAgentDefaults: () => this.liveOrchDeps.getAgentDefaults?.(),
              ...(this.options.now ? { now: this.options.now } : {}),
            });
            this._orchestrationV2 = new OrchestrationV2Facade({
              db: sharedDb,
              verifyHumanOwner: ownerVerifier,
              wakeAdapter,
              createBacklogIssue,
              provisionScopedWorker,
              getManaged: () => this.liveOrchDeps.getManaged?.(),
              getPause: () => this.liveOrchDeps.getPause?.(),
              getEngineGuard: () => this.liveOrchDeps.engineGuard,
              resolveTeamIdForSession: (sessionId) => this.liveOrchDeps.resolveTeamIdForSession?.(sessionId),
              getProjects: () => this.liveOrchDeps.getProjects?.() ?? [],
              isAgentWorktree: (wt, root) => Boolean(this.options.worktrees?.isAgentWorktree(wt, root)),
              ...(this.options.now ? { now: this.options.now } : {}),
            });
            // Startup reconciliation: conservatively reconcile interrupted Lead kickoffs first, then settle
            // interrupted submitting wakes to 'uncertain' without auto-replay, reconcile in-flight dispatches
            // conservatively without blind replay, and sync persisted team fences.
            this._startupKickoffReconciliation = this.reconcileInterruptedKickoffsOnStartup();
            this._orchestrationV2.mailbox.reconcileInterruptedWakesOnStartup();
            this._startupDispatchReconciliation = await this._orchestrationV2.reconcileDispatchesOnStartup(
              (operationId, item) => this.probeStartupDispatchOperation(operationId, item),
              { isPaused: () => Boolean(this.liveOrchDeps.getPause?.()?.holding()) },
            );
            this._orchestrationV2.dispatcher.syncTeamEngineFences();
            owner.registerConsumer('orchestrationV2');
          } catch (err) {
            this.orchestrationV2Error = sanitizeStatusReason(err instanceof Error ? err.message : String(err));
          }
        }

        if (this.flags.worktreePool) {
          if (!this.options.worktrees) {
            this.worktreePoolError = 'WorktreeService not attached.';
          } else {
            try {
              this._worktreePool = new WorktreePrepPool(sharedDb, this.options.worktrees, {
                ...this.options.worktreePoolOptions,
                limits: {
                  maxPreparedPerRepo: 1,
                  ...this.options.worktreePoolOptions?.limits,
                },
                ...(this.options.resolveRepositoryRoot ? { resolveRepositoryRoot: this.options.resolveRepositoryRoot } : {}),
              });
              this._revisionReviews = new RevisionReviewStore(sharedDb, {
                verifyHumanOwner: ownerVerifier,
                ...(this._orchestrationV2
                  ? {
                      reviewService: this._orchestrationV2.reviews,
                      routingAdapter: this._orchestrationV2.createReviewFindingRoutingAdapter(),
                    }
                  : {}),
              });
              owner.registerConsumer('worktreePool');
            } catch (err) {
              this._worktreePool = undefined;
              this._revisionReviews = undefined;
              this.worktreePoolError = sanitizeStatusReason(err instanceof Error ? err.message : String(err));
            }
          }
        }

        if (this.flags.headlessHost) {
          try {
            const allowlistOptions = this.options.vaultPaths?.length ? { vaultPaths: this.options.vaultPaths } : undefined;
            this._headlessHostRegistry = new HeadlessHostRegistry(sharedDb, allowlistOptions ? { allowlistOptions } : {});
            this._headlessExecutionHost = new HeadlessExecutionHost({
              registry: this._headlessHostRegistry,
              ...(allowlistOptions ? { allowlistOptions } : {}),
            });
            this._headlessHostCoordinator = new HeadlessHostCoordinator({
              registry: this._headlessHostRegistry,
              executionHost: this._headlessExecutionHost,
              dataDir: this.dataDir,
              ...(this.options.headlessHostOptions?.recoverySecretStore
                ? { recoverySecretStore: this.options.headlessHostOptions.recoverySecretStore }
                : {}),
              ...(this.options.headlessHostOptions?.recoverySecretProtector
                ? { recoverySecretProtector: this.options.headlessHostOptions.recoverySecretProtector }
                : {}),
            });
            owner.registerConsumer('headlessHost');
          } catch (err) {
            this._headlessHostCoordinator?.dispose();
            this._headlessHostCoordinator = undefined;
            this._headlessExecutionHost = undefined;
            this._headlessHostRegistry = undefined;
            this.headlessHostError = sanitizeStatusReason(err instanceof Error ? err.message : String(err));
          }
        }

        if (this.flags.compute) {
          try {
            const mgr = new ComputeAllocationManager(sharedDb, {
              enabled: true,
              dataDir: this.dataDir,
              ...(this.options.vaultPath ? { vaultPath: this.options.vaultPath } : {}),
              requireOwnerApprovalProposal: true,
              verifyOwnerApproval: (approvalId) => verifyTokenTimingSafe(approvalId, this.options.ownerApprovalToken?.()),
            });
            const computeGuardRoots = {
              dataDir: this.dataDir,
              ...(this.options.vaultPath ? { vaultPath: this.options.vaultPath } : {}),
            };
            await mgr.registerProvider(new FixtureComputeProvider());

            const dockerCfg = this.options.computeConfig?.docker;
            let dockerProvider: DockerComputeProvider;
            if (dockerCfg?.enabled === true) {
              const defaultImageDigest = dockerCfg.defaultImageDigest?.trim();
              if (!defaultImageDigest) {
                dockerProvider = new DockerComputeProvider({
                  driverId: 'docker-local',
                  displayName: 'Local Docker Engine',
                  checkDaemonAvailability: false,
                  guardRoots: computeGuardRoots,
                  disabledReason: 'Local Docker compute requires an explicit immutable defaultImageDigest (<repo>@sha256:<64-hex>) under config.compute.docker.',
                });
              } else {
                try {
                  const localDaemonEndpoint = dockerCfg.localDaemonEndpoint?.trim() || undefined;
                  const dockerContext = dockerCfg.dockerContext?.trim() || undefined;
                  const binaryPath = dockerCfg.binaryPath?.trim() || undefined;
                  dockerProvider = new DockerComputeProvider({
                    driverId: 'docker-local',
                    displayName: 'Local Docker Engine',
                    ...(binaryPath ? { dockerBinary: binaryPath } : {}),
                    ...(localDaemonEndpoint ? { localDaemonEndpoint } : {}),
                    ...(dockerContext ? { dockerContext } : {}),
                    defaultImage: defaultImageDigest,
                    ...(dockerCfg.cpuLimit !== undefined ? { cpuLimit: dockerCfg.cpuLimit } : {}),
                    ...(dockerCfg.memoryLimit !== undefined ? { memoryLimit: dockerCfg.memoryLimit } : {}),
                    ...(dockerCfg.allowedImages?.length ? { allowedImages: dockerCfg.allowedImages } : {}),
                    ...(dockerCfg.maxTtlSeconds !== undefined ? { maxTtlSeconds: dockerCfg.maxTtlSeconds } : {}),
                    checkDaemonAvailability: true,
                    guardRoots: computeGuardRoots,
                    runner: createAsyncDockerExecRunner({
                      ...(localDaemonEndpoint ? { localDaemonEndpoint } : {}),
                      ...(dockerContext ? { dockerContext } : {}),
                    }),
                  });
                } catch (err) {
                  const reason = sanitizeStatusReason(err instanceof Error ? err.message : String(err));
                  dockerProvider = new DockerComputeProvider({
                    driverId: 'docker-local',
                    displayName: 'Local Docker Engine',
                    checkDaemonAvailability: false,
                    guardRoots: computeGuardRoots,
                    disabledReason: `Local Docker compute configuration invalid: ${reason}`,
                  });
                }
              }
            } else {
              dockerProvider = new DockerComputeProvider({
                driverId: 'docker-local',
                displayName: 'Local Docker Engine',
                checkDaemonAvailability: false,
                guardRoots: computeGuardRoots,
                disabledReason: 'Local Docker compute is disabled until explicitly configured under config.compute.docker (set enabled: true and defaultImageDigest).',
              });
            }
            await mgr.registerProvider(dockerProvider);

            const gcpCfg = this.options.computeConfig?.gcp;
            let gcpProvider: GcpComputeProvider;
            if (gcpCfg?.enabled === true) {
              const projectId = gcpCfg.projectId?.trim();
              const zone = gcpCfg.zone?.trim();
              const accessTokenEnv = gcpCfg.accessTokenEnv?.trim();
              if (!projectId || !zone || !accessTokenEnv) {
                gcpProvider = new GcpComputeProvider({
                  driverId: 'gcp-compute',
                  displayName: 'Google Cloud Compute Engine',
                  projectId: 'lattice-unconfigured',
                  zone: 'us-central1-a',
                  guardRoots: computeGuardRoots,
                  disabledReason: 'Google Cloud Compute Engine requires explicit projectId, zone, and accessTokenEnv under config.compute.gcp.',
                });
              } else {
                try {
                  const tokenProvider = createEnvGcpAccessTokenProvider(accessTokenEnv);
                  const transport = createGcpHttpsTransport();
                  let scopedJobChannel: GcpScopedJobChannel | undefined;
                  const channelCfg = gcpCfg.workloadChannel;
                  if (channelCfg?.loopbackPort !== undefined || channelCfg?.bearerTokenEnv?.trim()) {
                    const loopbackPort = channelCfg?.loopbackPort;
                    const bearerTokenEnv = channelCfg?.bearerTokenEnv?.trim();
                    if (loopbackPort === undefined || !bearerTokenEnv) {
                      throw new Error('config.compute.gcp.workloadChannel requires both loopbackPort and bearerTokenEnv');
                    }
                    const channelTokenProvider = createEnvGcpAccessTokenProvider(bearerTokenEnv);
                    scopedJobChannel = createGcpLoopbackSshJobChannel({
                      enabled: true,
                      projectId,
                      zone,
                      loopbackPort,
                      getChannelToken: () => {
                        const res = channelTokenProvider.getAccessToken();
                        return 'then' in res ? '' : res.accessToken;
                      },
                      guardRoots: computeGuardRoots,
                    });
                  }
                  gcpProvider = new GcpComputeProvider({
                    driverId: 'gcp-compute',
                    displayName: 'Google Cloud Compute Engine',
                    projectId,
                    zone,
                    ...(gcpCfg.defaultMachineType?.trim() ? { defaultMachineType: gcpCfg.defaultMachineType.trim() } : {}),
                    ...(gcpCfg.allowedMachineTypes?.length ? { allowedMachineTypes: gcpCfg.allowedMachineTypes } : {}),
                    acknowledgeNoGcpHardDollarCap: gcpCfg.acknowledgeNoGcpHardDollarCap === true,
                    ...(gcpCfg.maxValidationBudgetUsd !== undefined ? { maxValidationBudgetUsd: gcpCfg.maxValidationBudgetUsd } : {}),
                    ...(gcpCfg.maxTtlSeconds !== undefined ? { maxTtlSeconds: gcpCfg.maxTtlSeconds } : {}),
                    tokenProvider,
                    transport,
                    ...(scopedJobChannel ? { scopedJobChannel } : {}),
                    guardRoots: computeGuardRoots,
                  });
                } catch (err) {
                  const reason = sanitizeStatusReason(err instanceof Error ? err.message : String(err));
                  gcpProvider = new GcpComputeProvider({
                    driverId: 'gcp-compute',
                    displayName: 'Google Cloud Compute Engine',
                    projectId: 'lattice-unconfigured',
                    zone: 'us-central1-a',
                    guardRoots: computeGuardRoots,
                    disabledReason: `Google Cloud Compute Engine configuration invalid: ${reason}`,
                  });
                }
              }
            } else {
              gcpProvider = new GcpComputeProvider({
                driverId: 'gcp-compute',
                displayName: 'Google Cloud Compute Engine',
                projectId: 'lattice-unconfigured',
                zone: 'us-central1-a',
                guardRoots: computeGuardRoots,
                disabledReason: 'Google Cloud Compute Engine is disabled until explicitly configured under config.compute.gcp (set enabled: true, projectId, zone, and accessTokenEnv).',
              });
            }
            await mgr.registerProvider(gcpProvider);
            await mgr.reconcileOnStartup();
            this._computeManager = mgr;
            this._computeConsumers = new ComputeConsumerBridge({
              enabled: () => this.flags.compute,
              getManager: () => this._computeManager,
            });
            owner.registerConsumer('compute');
          } catch (err) {
            this._computeManager = undefined;
            this._computeConsumers = undefined;
            this.computeError = sanitizeStatusReason(err instanceof Error ? err.message : String(err));
          }
        }
        if (owner.health().activeConsumers.length === 0) {
          await owner.close().catch(() => undefined);
          this._persistence = undefined;
        }
      }
    }

    this.started = true;
  }

  /**
   * Bridges `TerminalManager`'s `TerminalJobs` interface onto the native Rust Win32 broker when active.
   * S2 ownership guarantees:
   * - Ownership per key is retained until cleanup is confirmed (`ended` with `remaining === 0`, `released`, or `detached`).
   * - Cleanup for a Rust-owned key NEVER falls through to `fallback` (which never owned that job).
   * - Broker cleanup errors never leak unhandled rejections into `TerminalManager.letGo` (safe `'kept'` / `'refused'` returns).
   */
  createTerminalJobsBridge(fallback: TerminalJobs | RuntimeJobs): TerminalJobs {
    const keyOwners = new Map<string, 'rust' | 'fallback'>();

    const activeRustBroker = (): RustWin32BrokerClient | undefined => {
      const host = this._processHost;
      if (!host) return undefined;
      const h = host.health();
      if (h.backend !== 'rust-broker-5b' || !h.ready) return undefined;
      return host as RustWin32BrokerClient;
    };

    return {
      ownTerminal: async (key: string, pid: number, executable: string): Promise<OwnedProcessIdentity | undefined> => {
        const rust = activeRustBroker();
        if (rust) {
          try {
            const res = await rust.ownTerminal(key, pid, executable);
            if (res.result === 'attached') {
              keyOwners.set(key, 'rust');
              return {
                pid: res.identity.pid,
                createdAt: res.identity.createdAtNs,
                executable: res.identity.executablePath,
              };
            }
          } catch {
            // Attach did not succeed on Rust broker; fall through cleanly to today's runtimeJobs.
          }
        }
        const id = await fallback.ownTerminal(key, pid, executable);
        if (id) {
          keyOwners.set(key, 'fallback');
        } else {
          keyOwners.delete(key);
        }
        return id;
      },
      endJob: async (key: string, options?: { adopt?: boolean }) => {
        const owner = keyOwners.get(key);
        if (owner === 'rust') {
          const rust = activeRustBroker();
          if (!rust) {
            // S2: Do not misroute a Rust-owned terminal job to the legacy fallback (which never owned it).
            return { result: 'refused' as const };
          }
          try {
            const res = await rust.terminateTree(key, { adopt: options?.adopt });
            if (res.result === 'ended' && (res.remaining === undefined || res.remaining === 0)) {
              keyOwners.delete(key);
              return {
                result: 'ended' as const,
                remaining: 0,
                ...(res.adopted !== undefined ? { adopted: res.adopted } : {}),
                ...(res.measurement ? { measurement: res.measurement } : {}),
              };
            }
            if (res.result === 'detached') {
              keyOwners.delete(key);
              return { result: 'detached' as const };
            }
            // Processes remain, outcome unknown, or refused: keep ownership tracked.
            return {
              result: 'refused' as const,
              ...(res.remaining !== undefined ? { remaining: res.remaining } : {}),
            };
          } catch {
            return { result: 'refused' as const };
          }
        }
        if (owner === 'fallback') {
          const res = await fallback.endJob(key, options);
          if (res.result === 'ended' || res.result === 'detached') {
            keyOwners.delete(key);
          }
          return res;
        }
        return { result: 'detached' as const };
      },
      detach: (key: string) => {
        const owner = keyOwners.get(key);
        if (owner === 'rust') {
          const rust = activeRustBroker();
          if (!rust) return;
          void rust.detach(key).then(
            (ok) => {
              if (ok) keyOwners.delete(key);
            },
            () => undefined,
          );
          return;
        }
        if (owner === 'fallback') {
          keyOwners.delete(key);
          fallback.detach(key);
        }
      },
      release: async (key: string): Promise<'released' | 'kept' | 'detached'> => {
        const owner = keyOwners.get(key);
        if (owner === 'rust') {
          const rust = activeRustBroker();
          if (!rust) return 'kept';
          try {
            const res = await rust.release(key);
            if (res === 'released' || res === 'detached') {
              keyOwners.delete(key);
            }
            return res;
          } catch {
            // S2: Keep ownership tracked and never throw unhandled into TerminalManager.letGo.
            return 'kept';
          }
        }
        if (owner === 'fallback') {
          try {
            const res = await fallback.release(key);
            if (res === 'released' || res === 'detached') {
              keyOwners.delete(key);
            }
            return res;
          } catch {
            return 'kept';
          }
        }
        return 'detached';
      },
    };
  }

  /**
   * Drop-in `WatcherDeps.watchFolder` adapter backed by `FsWatchService`.
   * Respects `options.live === false` (unless `allowNonLiveWatch` is explicitly set for a test).
   * Note (S5): With this adapter active, secret-named files and build folders (`app-dist`, `app-stage`,
   * `app-stage-share`, `release`) do not wake agents, paths are sorted/deduplicated per debounce window,
   * and overflow bursts collapse to a single summary line instead of up to 500 rescanned filenames.
   */
  createSafeWatcherFolderAdapter(): (
    folder: string,
    changed: (rel: string) => void,
    failed: (error: Error) => void,
  ) => { close(): void } {
    this.fsWatchAdapterBound = true;
    return (folder, changed, failed) => {
      if (this.options.live === false && !this.options.allowNonLiveWatch) {
        return { close() {} };
      }
      if (!this._fsWatch) {
        this._fsWatch = new FsWatchService(this.options.fsWatchOptions);
      }
      const handle = this._fsWatch.watch(
        folder,
        (batch) => {
          if (batch.overflow) {
            changed(`multiple files changed (${batch.droppedCount} burst events collapsed)`);
            return;
          }
          for (const rel of batch.paths) {
            changed(rel);
          }
        },
        failed,
      );
      return { close: () => handle.close() };
    };
  }

  /**
   * Opt-in strictly additive room shadow hook (`CP-3.3` / Track B) backed by the unified single-owner
   * `LatticePersistenceOwner`. Never throws into `RoomService`, never modifies `rooms.json`, and keeps
   * `authoritativeStore: 'legacy-json'`.
   */
  createRoomShadowHook(): ConversationShadowHook {
    return {
      mirrorState: async (snapshot: ConversationShadowSnapshot) => {
        if (!this.flags.shadowDb) return { mirrored: false, error: 'shadowDb flag is off' };
        const owner = this._persistence;
        if (!owner) return { mirrored: false, error: 'shadowDb persistence owner not started' };
        try {
          return owner.mirrorRooms(snapshot);
        } catch (err) {
          const msg = redactSecrets(err instanceof Error ? err.message : String(err)).slice(0, 400);
          return { mirrored: false, error: msg };
        }
      },
    };
  }

  private resolvedChannel(): InstallChannel {
    return this.channel;
  }

  /**
   * Sanitized status snapshot safe for `GET /api/native-hosts/status`:
   * omits internal PIDs, raw pipe names, and raw stderr tails (S7.3), and honestly distinguishes
   * live-routed paths from standby/built-not-live hosts (S3 & Orion Condition 1).
   */
  status(): NativeHostsStatus {
    const channel = this.resolvedChannel();
    const processHealth = this._processHost?.health();
    const terminalTelemetry = this._terminalHost?.getTelemetry();
    const processActive = !!processHealth?.ready;
    const processRouting: NativeHostsStatus['processHost']['routing'] = !this.flags.processHost
      ? 'off'
      : processHealth?.backend === 'rust-broker-5b' && processActive
        ? 'terminal-job-custody'
        : 'fallback';
    const fsWatchActive = this.flags.fsWatch && !!this._fsWatch;
    const fsWatchStats: FsWatchStatus | undefined = fsWatchActive ? this._fsWatch!.status() : undefined;
    const terminalStandby = terminalTelemetry?.backend === 'terminal-host';
    const terminalSummary = this.flags.terminalHost ? this.terminalRoutingReader?.() : undefined;
    const terminalLiveActive = !!this.flags.terminalHost && terminalStandby && !!terminalSummary?.active;
    const terminalRouting: TerminalHostRoutingMode = !this.flags.terminalHost
      ? 'off'
      : terminalLiveActive
        ? 'live-pty-host'
        : terminalStandby
          ? 'standby-not-wired-to-pty'
          : 'fallback';
    const terminalFallbackReason = terminalTelemetry?.fallbackReason ?? this.terminalHostError;
    const providerV3: ProviderV3SanitizedStatus = (() => {
      if (!this.flags.providerV3 || this.stopping) {
        return {
          enabled: false,
          active: false,
          routing: 'off',
          registeredDrivers: [],
          activeSessionCount: 0,
          unknownTurnCount: 0,
        };
      }
      const summary = this.providerV3RoutingReader?.();
      if (this.providerV3Error || !this._providerV3 || summary?.routing === 'error') {
        const sanitizedError = sanitizeStatusReason(
          this.providerV3Error ?? summary?.error ?? 'Provider V3 failed to initialize; refusing silent fallback to v1.',
        );
        return {
          enabled: true,
          active: false,
          routing: 'error',
          registeredDrivers: [],
          activeSessionCount: 0,
          unknownTurnCount: 0,
          error: sanitizedError,
          fallbackReason: sanitizedError,
        };
      }
      const base = this._providerV3.getSanitizedStatus();
      const isBound = Boolean(summary?.bound ?? this._providerV3.isBoundToManagedSessions);
      const isReady = base.enabled && isBound && base.registeredDrivers.length > 0;
      const isLive = isReady && this._providerV3.getRoutingStats().turnsStarted > 0;
      return {
        ...base,
        active: isLive,
        routing: !base.enabled
          ? 'off'
          : isLive
            ? 'live-v3-facade'
            : isReady
              ? 'ready-v3-facade'
              : 'standby-v3-facade',
      };
    })();

    const runtimeSummary = this._supervisedRuntimeHost?.getSanitizedSummary();
    const runtimeAdapterAvailable = Boolean(this._managedRuntimeAdapter?.availability().available);
    const runtimeStandby = !!this.flags.runtimeHost && !!runtimeSummary?.connected && !runtimeSummary?.fallbackReason;
    const providerV3CanDispatch = providerV3.routing === 'ready-v3-facade' || providerV3.routing === 'live-v3-facade';
    const runtimeRoutingSnap = this._providerV3?.getRuntimeHostRoutingSnapshot();
    const hostedSessionCount = runtimeRoutingSnap?.hostedSessionCount ?? 0;
    const hostedTurnsStarted = runtimeRoutingSnap?.hostedTurnsStarted ?? 0;
    const inProcessSessionCount = runtimeRoutingSnap?.inProcessSessionCount ?? 0;
    const inProcessFallbackSessions = runtimeRoutingSnap?.inProcessFallbackSessions ?? 0;
    const runtimeSanitizedSessions: readonly RuntimeHostSessionRouteEntry[] = (runtimeRoutingSnap?.sessions ?? []).map((entry) => ({
      sessionId: entry.sessionId,
      provider: entry.provider,
      route: entry.route,
      inProcessFallback: entry.inProcessFallback,
      reason: entry.reason,
      ...(entry.detail ? { detail: sanitizeStatusReason(entry.detail) } : {}),
    }));
    const hostedActiveOps = this._providerV3 ? this._providerV3.listActiveHostedOperationRefs() : [];
    const runtimeActiveTurns = runtimeStandby
      ? Math.max(runtimeSummary?.activeTurnCount ?? 0, hostedActiveOps.length)
      : 0;
    const runtimeHostRoutingCandidate = Boolean(
      runtimeStandby
      && runtimeAdapterAvailable
      && !this.stopping
      && this._providerV3?.prefersRuntimeHost
      && providerV3CanDispatch,
    );
    const runtimeHasActiveHosted = runtimeStandby && !this.stopping && (hostedSessionCount > 0 || runtimeActiveTurns > 0);
    const runtimeHostPartialFallback = runtimeHasActiveHosted && inProcessFallbackSessions > 0;
    const runtimeHostAllFallback = runtimeStandby && !runtimeHasActiveHosted && inProcessFallbackSessions > 0;
    const runtimeHostRoutingLive = runtimeStandby
      && inProcessFallbackSessions === 0
      && runtimeHasActiveHosted;
    const runtimeHostRoutingReady = runtimeHostRoutingCandidate
      && !runtimeHasActiveHosted
      && inProcessFallbackSessions === 0;
    const runtimeHostActive = runtimeHostRoutingLive || runtimeHostPartialFallback;
    const runtimeRouting: RuntimeHostRoutingMode = !this.flags.runtimeHost
      ? 'off'
      : !runtimeStandby
        ? 'fallback'
        : runtimeHostPartialFallback
          ? 'partial-in-process-fallback'
          : runtimeHostAllFallback
            ? 'fallback'
            : runtimeHostRoutingLive
              ? 'live-out-of-process-host'
              : runtimeHostRoutingReady
                ? 'ready-out-of-process-host'
                : 'standby-out-of-process-not-wired';
    const runtimeFallbackReason = runtimeSummary?.fallbackReason ?? this.runtimeHostError;
    const persistenceHealth = this._persistence?.health();
    const persistenceOpen = Boolean(persistenceHealth?.ok && persistenceHealth.isOpen);
    const shadowActive = this.flags.shadowDb && persistenceOpen;
    const sqliteDependents = [
      ...new Set([
        ...(persistenceHealth?.activeConsumers ?? []).filter((c) => c !== 'shadowDb'),
        ...(this.flags.agentsSqlite ? ['agents-sqlite'] : []),
      ]),
    ];
    const sqliteSharedByDependents = !this.flags.shadowDb && persistenceOpen && sqliteDependents.length > 0;
    const agentDrift = (() => {
      try {
        return this.agentDriftReader?.();
      } catch {
        return undefined;
      }
    })();
    const agentsAuthority = (() => {
      try {
        return this.agentsAuthorityReader?.();
      } catch {
        return undefined;
      }
    })();
    const roomsDrift = (() => {
      try {
        return this.roomsDriftReader?.();
      } catch {
        return undefined;
      }
    })();
    const roomsAuthority = (() => {
      try {
        return this.roomsAuthorityReader?.();
      } catch {
        return undefined;
      }
    })();
    const roomsCompareRaw = (() => {
      try {
        return this.roomsCompareReader?.();
      } catch {
        return undefined;
      }
    })();
    const authoritativeStore: NativeAuthoritativeStore =
      roomsAuthority?.authoritativeStore === 'refused-rollback' || agentsAuthority?.authoritativeStore === 'refused-rollback'
        ? 'refused-rollback'
        : roomsAuthority?.authoritativeStore === 'sqlite' || agentsAuthority?.authoritativeStore === 'sqlite'
          ? 'sqlite'
          : 'legacy-json';

    const providerBroker: NativeHostsStatus['providerBroker'] = (() => {
      if (!this.flags.providerBroker) {
        return { enabled: false, active: false, routing: 'off' };
      }
      const tr = this.providerBrokerTracker;
      const counters = {
        placedCount: tr.placedCount,
        fallbackCount: tr.fallbackCount,
        activeJobCount: tr.activeKeys.size,
        ...(tr.brokerCrashCount > 0 ? { brokerCrashCount: tr.brokerCrashCount, restartedAfterCrash: tr.restartedAfterCrash } : {}),
      };
      if (providerV3.routing === 'error') {
        return {
          enabled: true,
          active: false,
          routing: 'error',
          ...counters,
          ...(providerV3.error ? { fallbackReason: providerV3.error } : {}),
        };
      }
      if (!this.flags.providerV3 || !this._providerV3 || providerV3.routing === 'off') {
        return {
          enabled: true,
          active: false,
          routing: 'standby-not-wired',
          ...counters,
          fallbackReason: 'Provider V3 is off; legacy adapters continue using runtimeJobs.',
        };
      }
      if (process.platform !== 'win32') {
        return {
          enabled: true,
          active: false,
          routing: 'fallback',
          ...counters,
          fallbackReason: 'Win32 provider broker is Windows-only; using fallback runtimeJobs.',
        };
      }
      if (!providerV3CanDispatch) {
        return {
          enabled: true,
          active: false,
          routing: 'standby-not-wired',
          ...counters,
        };
      }
      const startupUnavailable = this.resolveProviderBrokerUnavailableReason();
      if (startupUnavailable || tr.lastRoute === 'fallback' || tr.lastRestartFailed) {
        return {
          enabled: true,
          active: false,
          routing: 'fallback',
          ...counters,
          fallbackReason: sanitizeStatusReason(tr.lastFallbackReason ?? startupUnavailable ?? 'Rust Win32 broker unavailable; using fallback runtimeJobs.'),
        };
      }
      const activeClient = this.flags.processHost ? this._processHost : this.dedicatedProviderBroker;
      if (activeClient && isProviderBrokerProtocolClient(activeClient) && this.started && !activeClient.health().ready) {
        return {
          enabled: true,
          active: false,
          routing: 'fallback',
          ...counters,
          fallbackReason: sanitizeStatusReason(
            activeClient.health().unavailableReason
            ?? tr.lastBrokerCrashReason
            ?? 'Win32 process broker is not running; next turn will restart or fall back.',
          ),
        };
      }
      if (tr.placedCount === 0 || (tr.brokerCrashCount > 0 && !tr.restartedAfterCrash && tr.activeKeys.size === 0)) {
        return {
          enabled: true,
          active: false,
          routing: 'ready',
          ...counters,
          ...(tr.lastBrokerCrashReason ? { fallbackReason: tr.lastBrokerCrashReason } : {}),
        };
      }
      return {
        enabled: true,
        active: true,
        routing: 'win32-broker',
        ...counters,
      };
    })();

    const agentRegistryRead: NativeHostsStatus['agentRegistryRead'] = (() => {
      if (!this.flags.agentRegistryRead) {
        return { enabled: false, active: false, routing: 'off', authoritativeStore: 'legacy-json' };
      }
      if (agentDrift?.lastError) {
        return {
          enabled: true,
          active: false,
          routing: 'fallback',
          authoritativeStore: 'legacy-json',
          fallbackReason: sanitizeStatusReason(agentDrift.lastError),
        };
      }
      if (agentDrift?.registryReadEnabled) {
        return {
          enabled: true,
          active: true,
          routing: 'sqlite-registry-read',
          authoritativeStore: 'legacy-json',
        };
      }
      if (persistenceOpen) {
        return {
          enabled: true,
          active: false,
          routing: 'standby-not-wired',
          authoritativeStore: 'legacy-json',
        };
      }
      return {
        enabled: true,
        active: false,
        routing: 'fallback',
        authoritativeStore: 'legacy-json',
        fallbackReason: 'SQLite persistence unavailable; agent registry reads fell back to legacy JSON.',
      };
    })();

    const sanitizedAgentsRollbackRefusedReason = agentsAuthority?.rollbackRefusedReason
      ? sanitizeStatusReason(agentsAuthority.rollbackRefusedReason)
      : undefined;
    const agentsSqlite: NativeHostsStatus['agentsSqlite'] = (() => {
      if (agentsAuthority?.authoritativeStore === 'refused-rollback') {
        return {
          enabled: this.flags.agentsSqlite,
          active: false,
          backend: agentsAuthority.backend,
          authoritativeStore: 'refused-rollback',
          routing: 'refused-rollback',
          ...(agentsAuthority.cutoverSnapshotPath ? { hasCutoverSnapshot: true } : {}),
          ...(agentsAuthority.lastExportAt ? { lastExportAt: agentsAuthority.lastExportAt } : {}),
          ...(sanitizedAgentsRollbackRefusedReason ? { rollbackRefusedReason: sanitizedAgentsRollbackRefusedReason } : {}),
        };
      }
      if (!this.flags.agentsSqlite) {
        return {
          enabled: false,
          active: false,
          backend: agentsAuthority?.backend ?? 'json',
          authoritativeStore: agentsAuthority?.authoritativeStore ?? 'legacy-json',
          routing: 'off',
          ...(agentsAuthority?.lastExportAt ? { lastExportAt: agentsAuthority.lastExportAt } : {}),
        };
      }
      if (agentsAuthority?.authoritativeStore === 'sqlite' && agentsAuthority.backend === 'sqlite') {
        return {
          enabled: true,
          active: true,
          backend: 'sqlite',
          authoritativeStore: 'sqlite',
          routing: 'sqlite-authoritative',
          ...(agentsAuthority.cutoverSnapshotPath ? { hasCutoverSnapshot: true } : {}),
          ...(agentsAuthority.lastExportAt ? { lastExportAt: agentsAuthority.lastExportAt } : {}),
        };
      }
      if (agentsAuthority && agentsAuthority.backend === 'json') {
        return {
          enabled: true,
          active: false,
          backend: 'json',
          authoritativeStore: agentsAuthority.authoritativeStore,
          routing: 'fallback',
          ...(agentsAuthority.lastExportAt ? { lastExportAt: agentsAuthority.lastExportAt } : {}),
          ...(sanitizedAgentsRollbackRefusedReason ? { rollbackRefusedReason: sanitizedAgentsRollbackRefusedReason } : {}),
        };
      }
      return {
        enabled: true,
        active: false,
        backend: 'json',
        authoritativeStore: 'legacy-json',
        routing: 'standby-not-wired',
      };
    })();

    const sanitizedRollbackRefusedReason = roomsAuthority?.rollbackRefusedReason
      ? sanitizeStatusReason(roomsAuthority.rollbackRefusedReason)
      : undefined;
    const roomsSqlite: NativeHostsStatus['roomsSqlite'] = (() => {
      if (roomsAuthority?.authoritativeStore === 'refused-rollback') {
        return {
          enabled: this.flags.roomsSqlite,
          active: false,
          backend: roomsAuthority.backend,
          authoritativeStore: 'refused-rollback',
          routing: 'refused-rollback',
          ...(roomsAuthority.cutoverSnapshotPath ? { hasCutoverSnapshot: true } : {}),
          ...(roomsAuthority.lastExportAt ? { lastExportAt: roomsAuthority.lastExportAt } : {}),
          ...(sanitizedRollbackRefusedReason ? { rollbackRefusedReason: sanitizedRollbackRefusedReason } : {}),
        };
      }
      if (roomsAuthority?.initializationFailure) {
        return { enabled: this.flags.roomsSqlite, active: false, backend: roomsAuthority.backend, authoritativeStore: roomsAuthority.authoritativeStore, routing: 'initialization-failed' };
      }
      if (!this.flags.roomsSqlite) {
        return {
          enabled: false,
          active: false,
          backend: roomsAuthority?.backend ?? 'json',
          authoritativeStore: roomsAuthority?.authoritativeStore ?? 'legacy-json',
          routing: 'off',
          ...(roomsAuthority?.lastExportAt ? { lastExportAt: roomsAuthority.lastExportAt } : {}),
        };
      }
      if (roomsAuthority?.authoritativeStore === 'sqlite' && roomsAuthority.backend === 'sqlite') {
        return {
          enabled: true,
          active: true,
          backend: 'sqlite',
          authoritativeStore: 'sqlite',
          routing: 'sqlite-authoritative',
          ...(roomsAuthority.cutoverSnapshotPath ? { hasCutoverSnapshot: true } : {}),
          ...(roomsAuthority.lastExportAt ? { lastExportAt: roomsAuthority.lastExportAt } : {}),
        };
      }
      if (roomsAuthority && roomsAuthority.backend === 'json') {
        return {
          enabled: true,
          active: false,
          backend: 'json',
          authoritativeStore: roomsAuthority.authoritativeStore,
          routing: 'fallback',
          ...(roomsAuthority.lastExportAt ? { lastExportAt: roomsAuthority.lastExportAt } : {}),
        };
      }
      return {
        enabled: true,
        active: false,
        backend: 'json',
        authoritativeStore: 'legacy-json',
        routing: 'standby-not-wired',
      };
    })();

    const sanitizedRecentCompareDiffs: RoomsCompareDiffMeta[] = (roomsCompareRaw?.recentDiffs ?? [])
      .slice(-20)
      .map((entry) => ({
        at: entry.at,
        kind: entry.kind,
        roomId: entry.roomId,
        diffs: entry.diffs.map((d) => sanitizeStatusReason(d)),
        legacyOk: Boolean(entry.legacyOk),
        engineOk: Boolean(entry.engineOk),
        legacyRecipientCount: Number(entry.legacyRecipientCount) || 0,
        engineRecipientCount: Number(entry.engineRecipientCount) || 0,
        ...(entry.legacyErrorCode ? { legacyErrorCode: sanitizeStatusReason(entry.legacyErrorCode) } : {}),
        ...(entry.engineErrorCode ? { engineErrorCode: sanitizeStatusReason(entry.engineErrorCode) } : {}),
      }));
    const roomsCompare: NativeHostsStatus['roomsCompare'] = {
      enabled: Boolean(this.flags.roomsCompare || roomsCompareRaw?.enabled),
      active: Boolean(this.flags.roomsCompare && roomsCompareRaw?.enabled),
      routing: !this.flags.roomsCompare
        ? 'off'
        : roomsCompareRaw?.enabled
          ? 'async-observe-compare'
          : 'standby-not-wired',
      comparisonsRun: Number(roomsCompareRaw?.comparisonsRun ?? 0),
      diffsFound: Number(roomsCompareRaw?.diffsFound ?? 0),
      dropped: Number(roomsCompareRaw?.dropped ?? 0),
      ...(roomsCompareRaw?.lastDiffAt ? { lastDiffAt: roomsCompareRaw.lastDiffAt } : {}),
      recentDiffs: sanitizedRecentCompareDiffs,
    };

    const orchestrationV2: NativeHostsStatus['orchestrationV2'] = (() => {
      if (!this.flags.orchestrationV2) {
        return { enabled: false, active: false, routing: 'off' };
      }
      if (this.orchestrationV2Error || !this._orchestrationV2) {
        return {
          enabled: true,
          active: false,
          routing: 'error',
          ...(this.orchestrationV2Error ? { fallbackReason: this.orchestrationV2Error } : {}),
        };
      }
      try {
        const st = this._orchestrationV2.status();
        return {
          enabled: true,
          active: st.active,
          routing: st.routing,
          runCount: st.runCount,
          activeTaskCount: st.activeTaskCount,
          pendingMailCount: st.pendingMailCount,
          uncertainDispatchCount: st.uncertainDispatchCount,
          decisionCount: st.decisionCount,
        };
      } catch (err) {
        return {
          enabled: true,
          active: false,
          routing: 'error',
          fallbackReason: sanitizeStatusReason(err instanceof Error ? err.message : String(err)),
        };
      }
    })();

    const worktreePoolRuntime = (() => {
      try {
        return this.worktreePoolStatusReader?.();
      } catch {
        return undefined;
      }
    })();
    const worktreePoolLiveUse = Boolean(worktreePoolRuntime?.useEnabled && worktreePoolRuntime?.boundToWorktreeService);

    const worktreePool: NativeHostsStatus['worktreePool'] = (() => {
      if (!this.flags.worktreePool) {
        return {
          enabled: false,
          active: false,
          routing: 'off',
          ...(worktreePoolRuntime ? { runtime: worktreePoolRuntime } : {}),
        };
      }
      if (this.worktreePoolError || !this._worktreePool || !this._revisionReviews) {
        return {
          enabled: true,
          active: false,
          routing: 'error',
          ...(worktreePoolRuntime ? { runtime: worktreePoolRuntime } : {}),
          ...(this.worktreePoolError ? { fallbackReason: this.worktreePoolError } : {}),
        };
      }
      try {
        const entries = this._worktreePool.getOverviewEntries(0);
        const reviews = this._revisionReviews.getOverviewSummary(0);
        return {
          enabled: true,
          active: worktreePoolLiveUse,
          routing: worktreePoolLiveUse ? 'sqlite-shadow-worktrees' : 'standby-not-wired',
          prepared: worktreePoolRuntime?.preparedCount ?? entries.prepared,
          claimed: entries.claimed,
          dirty: entries.dirty,
          archived: entries.archived,
          broken: entries.broken,
          openAnnotations: reviews.openAnnotations,
          outdatedAnnotations: reviews.outdatedAnnotations,
          ...(worktreePoolRuntime ? { runtime: worktreePoolRuntime } : {}),
        };
      } catch (err) {
        return {
          enabled: true,
          active: false,
          routing: 'error',
          ...(worktreePoolRuntime ? { runtime: worktreePoolRuntime } : {}),
          fallbackReason: sanitizeStatusReason(err instanceof Error ? err.message : String(err)),
        };
      }
    })();

    const headlessHost: HeadlessHostStatusSummary = (() => {
      if (!this.flags.headlessHost) {
        return {
          enabled: false,
          active: false,
          routing: 'off',
          pairedCount: 0,
          revokedCount: 0,
          unreachableCount: 0,
          activeTokenCount: 0,
          remoteInfraDeployed: false,
        };
      }
      if (this.headlessHostError || !this._headlessHostRegistry) {
        return {
          enabled: true,
          active: false,
          routing: 'error',
          pairedCount: 0,
          revokedCount: 0,
          unreachableCount: 0,
          activeTokenCount: 0,
          remoteInfraDeployed: false,
          ...(this.headlessHostError ? { fallbackReason: this.headlessHostError } : {}),
        };
      }
      try {
        return this._headlessExecutionHost
          ? this._headlessExecutionHost.getStatusSummary({ enabled: true })
          : this._headlessHostRegistry.getStatusSummary({ enabled: true });
      } catch (err) {
        return {
          enabled: true,
          active: false,
          routing: 'error',
          pairedCount: 0,
          revokedCount: 0,
          unreachableCount: 0,
          activeTokenCount: 0,
          remoteInfraDeployed: false,
          fallbackReason: sanitizeStatusReason(err instanceof Error ? err.message : String(err)),
        };
      }
    })();

    const compute: ComputeStatusSummary = (() => {
      if (!this.flags.compute) {
        return {
          enabled: false,
          active: false,
          routing: 'off',
          registeredDrivers: [],
          activeCount: 0,
          cleanupUncertainCount: 0,
          totalCount: 0,
          remoteInfraDeployed: false,
        };
      }
      if (this.computeError || !this._computeManager) {
        return {
          enabled: true,
          active: false,
          routing: 'error',
          registeredDrivers: [],
          activeCount: 0,
          cleanupUncertainCount: 0,
          totalCount: 0,
          remoteInfraDeployed: false,
          ...(this.computeError ? { fallbackReason: this.computeError } : {}),
        };
      }
      try {
        return this._computeManager.getStatusSummary();
      } catch (err) {
        return {
          enabled: true,
          active: false,
          routing: 'error',
          registeredDrivers: [],
          activeCount: 0,
          cleanupUncertainCount: 0,
          totalCount: 0,
          remoteInfraDeployed: false,
          fallbackReason: sanitizeStatusReason(err instanceof Error ? err.message : String(err)),
        };
      }
    })();

    const liveState: NativeTrackRolloutState = channel === 'v2' ? 'live-in-v2' : 'live-behind-switch';
    const processTrackState: NativeTrackRolloutState = !this.flags.processHost
      ? 'off'
      : processRouting === 'terminal-job-custody'
        ? liveState
        : 'fallback';
    const terminalTrackState: NativeTrackRolloutState = !this.flags.terminalHost
      ? (channel === 'v2' ? 'off' : 'built-not-live')
      : terminalLiveActive
        ? liveState
        : !terminalStandby
          ? 'fallback'
          : 'built-not-live';
    const fsWatchTrackState: NativeTrackRolloutState = !this.flags.fsWatch
      ? 'off'
      : fsWatchActive
        ? (this.fsWatchAdapterBound ? liveState : 'built-not-live')
        : 'fallback';
    const providerV3TrackState: NativeTrackRolloutState = !this.flags.providerV3 || providerV3.routing === 'off'
      ? 'off'
      : providerV3.routing === 'error'
        ? 'error'
        : providerV3.routing === 'live-v3-facade' || providerV3.routing === 'ready-v3-facade'
          ? liveState
          : 'built-not-live';
    const runtimeHostTrackState: NativeTrackRolloutState = !this.flags.runtimeHost
      ? 'built-not-live'
      : !runtimeStandby || runtimeHostAllFallback
        ? 'fallback'
        : runtimeHostActive
          ? liveState
          : runtimeHostRoutingReady
            ? 'ready'
            : 'built-not-live';
    const providerBrokerTrackState: NativeTrackRolloutState = !this.flags.providerBroker
      ? 'off'
      : providerBroker.routing === 'error'
        ? 'error'
        : providerBroker.routing === 'win32-broker'
          ? liveState
          : providerBroker.routing === 'ready'
            ? 'ready'
            : providerBroker.routing === 'fallback'
              ? 'fallback'
              : 'built-not-live';
    const agentRegistryReadTrackState: NativeTrackRolloutState = !this.flags.agentRegistryRead
      ? 'off'
      : agentRegistryRead.active
        ? (channel === 'v2' ? 'live-in-v2' : 'live-behind-switch')
        : agentRegistryRead.routing === 'fallback'
          ? 'fallback'
          : 'built-not-live';
    const agentsSqliteTrackState: NativeTrackRolloutState = agentsSqlite.routing === 'refused-rollback'
      ? 'error'
      : !this.flags.agentsSqlite
        ? 'off'
        : agentsSqlite.routing === 'sqlite-authoritative'
          ? 'live-behind-switch'
          : agentsSqlite.routing === 'fallback'
            ? 'fallback'
            : 'built-not-live';
    const roomsSqliteTrackState: NativeTrackRolloutState = roomsSqlite.routing === 'refused-rollback' || roomsSqlite.routing === 'initialization-failed'
      ? 'error'
      : !this.flags.roomsSqlite
        ? 'off'
        : roomsSqlite.routing === 'sqlite-authoritative'
          ? 'live-behind-switch'
          : roomsSqlite.routing === 'fallback'
            ? 'fallback'
            : 'built-not-live';
    const roomsCompareTrackState: NativeTrackRolloutState = !this.flags.roomsCompare
      ? 'off'
      : roomsCompare.active
        ? liveState
        : 'built-not-live';
    const headlessTrackState: NativeTrackRolloutState = !this.flags.headlessHost
      ? 'off'
      : headlessHost.routing === 'error'
        ? 'error'
        : 'built-not-live';
    const computeTrackState: NativeTrackRolloutState = !this.flags.compute
      ? 'off'
      : compute.routing === 'error'
        ? 'error'
        : 'built-not-live';
    const shadowTrackState: NativeTrackRolloutState = shadowActive
      ? liveState
      : sqliteSharedByDependents
        ? 'live-behind-switch'
        : this.flags.shadowDb
          ? 'fallback'
          : 'off';
    const orchestrationTrackState: NativeTrackRolloutState = !this.flags.orchestrationV2
      ? 'built-not-live'
      : orchestrationV2.routing === 'error'
        ? 'error'
        : orchestrationV2.active
          ? 'live-behind-switch'
          : 'fallback';
    const worktreeTrackState: NativeTrackRolloutState = !this.flags.worktreePool
      ? 'built-not-live'
      : worktreePool.routing === 'error'
        ? 'error'
        : worktreePool.active
          ? liveState
          : 'built-not-live';

    const shadowDetailParts: string[] = [];
    if (this.shadowDbError) shadowDetailParts.push(sanitizeStatusReason(this.shadowDbError));
    else if (sqliteSharedByDependents) shadowDetailParts.push(`Shared SQLite still running; required by: ${sqliteDependents.join(', ')}`);
    const incompleteImportNote = agentDrift ? formatIncompleteImport(agentDrift) : undefined;
    if (incompleteImportNote) shadowDetailParts.push(incompleteImportNote);
    const roomsDriftAge = formatDriftAge(roomsDrift?.ageMs);
    if (roomsDrift?.checked) {
      if (!roomsDrift.equivalent) {
        shadowDetailParts.push(
          `Rooms shadow drift: ${roomsDrift.driftCount} (${roomsDrift.missingRooms} missing/${roomsDrift.extraRooms} extra rooms, ${roomsDrift.missingMessages} missing/${roomsDrift.extraMessages} extra/${roomsDrift.mismatchedMessages} mismatched messages)${roomsDriftAge ? ` (${roomsDriftAge})` : ''}`,
        );
      } else if (roomsDriftAge) {
        shadowDetailParts.push(`Rooms drift checked ${roomsDriftAge} (in sync)`);
      }
    }
    const agentDriftAge = formatDriftAge(agentDrift?.ageMs);
    if (agentDrift?.checked) {
      const agentParts: string[] = [];
      if (!agentDrift.equivalent || agentDrift.driftedCount > 0 || agentDrift.missingInSqlite > 0 || agentDrift.extraInSqlite > 0) {
        agentParts.push(`${agentDrift.driftedCount} drifted, ${agentDrift.missingInSqlite} missing, ${agentDrift.extraInSqlite} extra`);
      }
      if (agentDrift.candidateDuplicateCount > 0) {
        agentParts.push(`${agentDrift.candidateDuplicateCount} candidate duplicate${agentDrift.candidateDuplicateCount === 1 ? '' : 's'}`);
      }
      if (agentParts.length > 0) {
        shadowDetailParts.push(`Agent registry shadow: ${agentParts.join(', ')}${agentDriftAge ? ` (${agentDriftAge})` : ''}`);
      } else if (agentDriftAge) {
        shadowDetailParts.push(`Agent drift checked ${agentDriftAge} (in sync)`);
      }
    }

    const terminalDetailParts: string[] = [];
    if (terminalSummary?.liveSessionCount !== undefined) terminalDetailParts.push(`${terminalSummary.liveSessionCount} hosted`);
    if (terminalSummary?.hostCrashCount) {
      terminalDetailParts.push(
        `${terminalSummary.hostCrashCount} host crash(es); ${terminalSummary.existingSessionsFailedOnCrash ?? 0} existing ended; new fallback ${terminalSummary.newSessionsFallbackActive ? 'on' : 'off'}`,
      );
    }
    if (terminalFallbackReason) terminalDetailParts.push(sanitizeStatusReason(terminalFallbackReason));

    const tracks: NativeTrackRow[] = [
      {
        id: 'A1-process',
        label: 'Process custody (Win32 broker)',
        wp: 'WP-2/3',
        state: processTrackState,
        switchName: NATIVE_PROCESS_HOST_SWITCH,
        summary: processTrackState === 'live-in-v2' || processTrackState === 'live-behind-switch'
          ? 'Rust Win32 job broker active for terminal tree custody.'
          : processTrackState === 'fallback'
            ? 'Process host fell back to legacy runtime job custody.'
            : 'Off; legacy runtimeJobs active.',
        ...(this.processHostError ?? processHealth?.unavailableReason
          ? { detail: sanitizeStatusReason(this.processHostError ?? processHealth!.unavailableReason!) }
          : {}),
      },
      {
        id: 'A1-terminal',
        label: 'Hosted terminals (node-pty child)',
        wp: 'WP-2/3',
        state: terminalTrackState,
        switchName: NATIVE_TERMINAL_HOST_SWITCH,
        summary: terminalTrackState === 'live-in-v2' || terminalTrackState === 'live-behind-switch'
          ? 'Supervised node-pty child host active for live terminal sessions.'
          : terminalTrackState === 'fallback'
            ? 'Terminal host unavailable; new terminals use in-process node-pty fallback.'
            : this.flags.terminalHost && terminalStandby
              ? 'Standby node-pty child host ready (not yet bound to TerminalManager).'
              : 'Off; in-process node-pty active.',
        ...(terminalDetailParts.length ? { detail: terminalDetailParts.join(' · ') } : {}),
        survivalNote: this._terminalHost?.getTelemetry().survivesServiceRestart
          ? 'UI reload and detach-restart survive (bounded orphan grace); explicit Quit and End session end terminals cleanly; host crash ends existing terminals (failed) while new terminals fall back in-process.'
          : 'UI reload survives; host crash ends existing terminals (failed) while new terminals fall back in-process; service restart ends terminals (no persistence).',
      },
      {
        id: 'A1-fswatch',
        label: 'Isolated file watcher (FsWatch)',
        wp: 'WP-2/3',
        state: fsWatchTrackState,
        switchName: NATIVE_WATCHER_SWITCH,
        summary: fsWatchTrackState === 'live-in-v2' || fsWatchTrackState === 'live-behind-switch'
          ? `Native FsWatch active (${fsWatchStats?.activeWatchCount ?? 0} watches, ${fsWatchStats?.suppressedSecretCount ?? 0} secret events suppressed).`
          : fsWatchTrackState === 'built-not-live'
            ? 'Standby FsWatch initialized (not yet bound to WatcherService).'
            : fsWatchTrackState === 'fallback'
              ? 'FsWatch enabled but inactive; legacy watcher fallback.'
              : 'Separately switchable from hosted terminals; legacy folder watcher active.',
      },
      {
        id: 'A2-provider-v3',
        label: 'Provider V3 layer',
        wp: 'WP-3',
        state: providerV3TrackState,
        switchName: NATIVE_PROVIDER_V3_SWITCH,
        summary: providerV3.routing === 'error'
          ? 'Provider V3 initialization error (fail-closed; no silent fallback to v1).'
          : providerV3.enabled
            ? `Provider V3 ${providerV3.routing} (${providerV3.registeredDrivers.length} drivers, ${providerV3.activeSessionCount} active, ${providerV3.unknownTurnCount} unknown).`
            : 'Off; legacy v1 provider adapters active.',
        ...(providerV3.error ? { detail: sanitizeStatusReason(providerV3.error) } : {}),
      },
      {
        id: 'provider-broker',
        label: 'Provider process broker (Win32 custody)',
        wp: 'WP-3',
        state: providerBrokerTrackState,
        switchName: NATIVE_PROVIDER_BROKER_SWITCH,
        summary: providerBrokerTrackState === 'live-in-v2' || providerBrokerTrackState === 'live-behind-switch'
          ? `${providerBrokerTrackState === 'live-in-v2' ? 'Live here' : 'Live behind switch'}: ${providerBroker.placedCount ?? 1} provider process${(providerBroker.placedCount ?? 1) === 1 ? '' : 'es'} placed in Win32 broker job${providerBroker.restartedAfterCrash ? ' (restarted after broker exit)' : ''}.`
          : providerBrokerTrackState === 'ready'
            ? `${channel === 'v2' ? 'Ready' : 'Ready behind switch'}: awaiting first provider process in a broker job.`
            : providerBrokerTrackState === 'error'
              ? 'Provider broker inactive due to Provider V3 initialization error.'
              : providerBrokerTrackState === 'fallback'
                ? 'Provider broker fell back to legacy runtimeJobs.'
                : providerBrokerTrackState === 'built-not-live'
                  ? 'Switch on, standby (awaiting bound Provider V3 drivers).'
                  : 'Off by default; Provider V3 drivers use legacy runtimeJobs custody.',
        ...(providerBroker.fallbackReason
          ? { detail: sanitizeStatusReason(providerBroker.fallbackReason) }
          : (providerBrokerTrackState === 'live-in-v2' || providerBrokerTrackState === 'live-behind-switch') && providerBroker.restartedAfterCrash && providerBroker.brokerCrashCount
            ? { detail: `Restarted after broker exit (${providerBroker.brokerCrashCount} crash${providerBroker.brokerCrashCount === 1 ? '' : 'es'}).` }
            : {}),
      },
      {
        id: 'A2-runtime-host',
        label: 'Provider runtime host & C1 policy',
        wp: 'WP-3',
        state: runtimeHostTrackState,
        switchName: NATIVE_RUNTIME_HOST_SWITCH,
        summary: !this.flags.runtimeHost
          ? 'Built, opt-in behind LATTICE_NATIVE_RUNTIME_HOST (Checkpoint C1 remains open); live turns remain on Provider V3 facade.'
          : runtimeHostRoutingLive
            ? `Out-of-process runtime host routing live (${hostedSessionCount} hosted session${hostedSessionCount === 1 ? '' : 's'}, ${runtimeSummary?.quarantinedScopeCount ?? 0} quarantined).`
            : runtimeHostPartialFallback
              ? `Out-of-process runtime host partially live (${hostedSessionCount} hosted session${hostedSessionCount === 1 ? '' : 's'}, ${inProcessFallbackSessions} pinned in-process from fallback; partial routing, ${runtimeSummary?.quarantinedScopeCount ?? 0} quarantined).`
              : runtimeHostRoutingReady
                ? `Out-of-process runtime host ready (${channel === 'v2' ? 'wired in v2' : 'wired behind switch'}; awaiting ${hostedTurnsStarted > 0 ? 'next' : 'first'} hosted session or turn; ${runtimeSummary?.quarantinedScopeCount ?? 0} quarantined).`
                : runtimeHostAllFallback
                  ? `Runtime host connected, but all ${inProcessFallbackSessions} active session${inProcessFallbackSessions === 1 ? '' : 's'} ${inProcessFallbackSessions === 1 ? 'remains' : 'remain'} pinned in-process from fallback.`
                  : runtimeStandby
                    ? `Out-of-process runtime host standby ready with policy envelope & bidirectional controls (${runtimeSummary?.quarantinedScopeCount ?? 0} quarantined).`
                    : 'Runtime host fallback; live turns remain on Provider V3 facade.',
        ...(() => {
          if (!this.flags.runtimeHost) return {};
          const parts: string[] = [];
          if (runtimeStandby) {
            parts.push(`${runtimeActiveTurns} active turn${runtimeActiveTurns === 1 ? '' : 's'}`);
            if (hostedSessionCount > 0) {
              parts.push(`${hostedSessionCount} hosted session${hostedSessionCount === 1 ? '' : 's'}`);
            }
            if (hostedTurnsStarted > 0) {
              parts.push(`${hostedTurnsStarted} hosted turn${hostedTurnsStarted === 1 ? '' : 's'} started`);
            }
          }
          if (inProcessFallbackSessions > 0) parts.push(`${inProcessFallbackSessions} pinned in-process`);
          else if (inProcessSessionCount > 0) parts.push(`${inProcessSessionCount} in-process`);
          if (runtimeFallbackReason) parts.push(sanitizeStatusReason(runtimeFallbackReason));
          return parts.length ? { detail: parts.join(' · ') } : {};
        })(),
        survivalNote: runtimeSummary?.survivesServiceRestart
          ? 'Survives UI reload and detach-restart via authenticated journal replay (bounded orphan grace); explicit Quit stops host cleanly; release_unconfirmed scopes are quarantined.'
          : 'Does not survive service restart; release_unconfirmed scopes are quarantined.',
      },
      {
        id: 'B-rooms-shadow',
        label: 'Transactional rooms shadow mirror',
        wp: 'WP-3',
        state: shadowTrackState,
        switchName: NATIVE_SHADOW_DB_SWITCH,
        summary: (() => {
          const authoritySuffix = roomsSqlite.routing === 'initialization-failed' ? 'Rooms setup failed. Teams and rooms are read-only.'
            : roomsSqlite.authoritativeStore === 'sqlite'
            ? 'SQLite rooms storage is authoritative behind LATTICE_NATIVE_ROOMS_SQLITE.'
            : roomsSqlite.authoritativeStore === 'refused-rollback'
              ? 'Rollback to legacy rooms.json refused (explicit verified export required).'
              : 'rooms.json remains authoritative (legacy-json).';
          if (shadowActive) {
            return `Unified single-owner SQLite shadow mirror active (${persistenceHealth?.activeConsumers.length ?? 1} consumers); ${authoritySuffix}`;
          }
          if (sqliteSharedByDependents) {
            return `Rooms shadow mirroring is off (--no-shadow-db), but the shared SQLite owner is still running because ${sqliteDependents.join(', ')} require it; ${authoritySuffix}`;
          }
          if (shadowTrackState === 'fallback') {
            return `Shadow DB unavailable; ${authoritySuffix}`;
          }
          return `Off; ${authoritySuffix}`;
        })(),
        ...(shadowDetailParts.length ? { detail: shadowDetailParts.join(' · ') } : {}),
      },
      {
        id: 'agent-registry-read',
        label: 'Agent registry SQLite read path',
        wp: 'WP-3',
        state: agentRegistryReadTrackState,
        switchName: NATIVE_AGENT_REGISTRY_READ_SWITCH,
        summary: agentRegistryRead.active
          ? (channel === 'v2'
              ? 'Live here: persistent agent identity reads project from SQLite registry with stale-row fallback to legacy JSON (legacy-json remains authoritative).'
              : 'Live behind switch: persistent agent identity reads project from SQLite registry with stale-row fallback to legacy JSON (legacy-json remains authoritative).')
          : agentRegistryReadTrackState === 'fallback'
            ? 'Agent registry SQLite read fell back to legacy JSON.'
            : agentRegistryReadTrackState === 'built-not-live'
              ? 'Switch on, standby (awaiting agent registry shadow binding); legacy JSON remains active.'
              : 'Off by default; ManagedSessions reads directly from legacy JSON.',
        ...(() => {
          const parts: string[] = [];
          if (incompleteImportNote) parts.push(incompleteImportNote);
          if (agentDrift?.checked) {
            parts.push(`${agentDrift.jsonCount} JSON / ${agentDrift.sqliteCount} SQLite, ${agentDrift.driftedCount} drifted${agentDriftAge ? ` (${agentDriftAge})` : ''}`);
          }
          if (agentRegistryRead.fallbackReason) parts.push(agentRegistryRead.fallbackReason);
          return parts.length ? { detail: parts.join(' · ') } : {};
        })(),
      },
      {
        id: 'agents-sqlite',
        label: 'Agents SQLite authoritative store',
        wp: 'WP-3',
        state: agentsSqliteTrackState,
        switchName: NATIVE_AGENTS_SQLITE_SWITCH,
        summary: agentsSqlite.routing === 'refused-rollback'
          ? 'Rollback to legacy orchestration/state.json refused after authoritative SQLite agent cutover; run explicit verified export to switch off safely.'
          : agentsSqlite.routing === 'sqlite-authoritative'
            ? 'Live behind switch: SQLite is the authoritative persistent-agent and session store (legacy orchestration/state.json is fenced and not written).'
            : agentsSqlite.routing === 'fallback'
              ? 'Switch on, but agent persistence fell back to legacy JSON storage.'
              : agentsSqlite.routing === 'standby-not-wired'
                ? 'Switch on, standby (awaiting OrchestrationStore authority binding).'
                : 'Off by default; orchestration/state.json remains authoritative (legacy-json).',
        ...(() => {
          const parts: string[] = [];
          if (agentsSqlite.rollbackRefusedReason) parts.push(agentsSqlite.rollbackRefusedReason);
          if (agentsSqlite.hasCutoverSnapshot) parts.push('pre-cutover snapshot recorded');
          if (agentsSqlite.lastExportAt) parts.push(`last export ${agentsSqlite.lastExportAt}`);
          return parts.length ? { detail: parts.join(' · ') } : {};
        })(),
      },
      {
        id: 'rooms-sqlite',
        label: 'Rooms SQLite authoritative store',
        wp: 'WP-3',
        state: roomsSqliteTrackState,
        switchName: NATIVE_ROOMS_SQLITE_SWITCH,
        summary: roomsSqlite.routing === 'initialization-failed' ? 'Rooms setup failed. Check disk space and permissions, then quit and reopen Lattice Aspect.'
          : roomsSqlite.routing === 'refused-rollback'
          ? 'Rollback to legacy rooms.json refused after authoritative SQLite room writes; run explicit verified export to switch off safely.'
          : roomsSqlite.routing === 'sqlite-authoritative'
            ? 'Live behind switch: SQLite is the authoritative RoomService store (legacy rooms.json is not written).'
            : roomsSqlite.routing === 'fallback'
              ? 'Switch on, but RoomService fell back to legacy JSON storage.'
              : roomsSqlite.routing === 'standby-not-wired'
                ? 'Switch on, standby (awaiting RoomService storage authority binding).'
                : 'Off by default; rooms.json remains authoritative (legacy-json).',
        ...(() => {
          const parts: string[] = [];
          if (roomsSqlite.rollbackRefusedReason) parts.push(roomsSqlite.rollbackRefusedReason);
          if (roomsSqlite.hasCutoverSnapshot) parts.push('pre-cutover snapshot recorded');
          if (roomsSqlite.lastExportAt) parts.push(`last export ${roomsSqlite.lastExportAt}`);
          return parts.length ? { detail: parts.join(' · ') } : {};
        })(),
      },
      {
        id: 'rooms-compare',
        label: 'Rooms async delivery compare mode',
        wp: 'WP-3',
        state: roomsCompareTrackState,
        switchName: NATIVE_ROOMS_COMPARE_SWITCH,
        summary: roomsCompare.active
          ? (channel === 'v2'
              ? 'Live here: async observe-only rooms delivery comparison active (bounded queue, zero message bodies).'
              : 'Live behind switch: async observe-only rooms delivery comparison active (bounded queue, zero message bodies).')
          : roomsCompareTrackState === 'built-not-live'
            ? 'Switch on, standby (awaiting RoomService compare hook binding).'
            : 'Off by default; observe-only async rooms delivery comparison disabled.',
        ...(() => {
          if (!roomsCompare.active && roomsCompare.comparisonsRun === 0 && roomsCompare.diffsFound === 0 && roomsCompare.dropped === 0) {
            return {};
          }
          const parts = [
            `comparisonsRun=${roomsCompare.comparisonsRun}`,
            `diffsFound=${roomsCompare.diffsFound}`,
            `dropped=${roomsCompare.dropped}`,
          ];
          if (roomsCompare.lastDiffAt) parts.push(`lastDiffAt=${roomsCompare.lastDiffAt}`);
          return { detail: parts.join(' · ') };
        })(),
      },
      {
        id: 'C-orchestration',
        label: 'Orchestration v2, mailbox & C2 ledger',
        wp: 'WP-4',
        state: orchestrationTrackState,
        switchName: NATIVE_ORCHESTRATION_SWITCH,
        summary: orchestrationV2.active
          ? `Live: swarm orchestration and managed wake & Issues bridges, Voice-to-Swarm (swarm_*) ${this.flags.voiceSwarm ? 'on' : 'off (its own switch, LATTICE_NATIVE_VOICE_SWARM)'} (${orchestrationV2.runCount ?? 0} runs, ${orchestrationV2.pendingMailCount ?? 0} pending mail, ${orchestrationV2.decisionCount ?? 0} decisions; legacy-json authoritative).`
          : orchestrationV2.routing === 'error'
            ? 'Orchestration v2 degraded; legacy orchestration unchanged.'
            : 'Built, not live in this run: on by default in v2, off in v1 (LATTICE_NATIVE_ORCHESTRATION=on|off); Voice-to-Swarm (swarm_*) has its own switch, off by default.',
        ...(orchestrationV2.fallbackReason ? { detail: orchestrationV2.fallbackReason } : {}),
      },
      {
        id: 'D-worktree-pool',
        label: 'Worktree prep pool & revision reviews',
        wp: 'WP-5',
        state: worktreeTrackState,
        switchName: NATIVE_WORKTREE_POOL_SWITCH,
        summary: worktreePool.active
          ? `${channel === 'v2' ? 'Live here' : `Live behind ${NATIVE_WORKTREE_POOL_USE_SWITCH}`}: WorktreeService wired to WorktreePrepPool (${worktreePool.prepared ?? 0} prepared, ${worktreePool.claimed ?? 0} claimed, ${worktreePool.openAnnotations ?? 0} open annotations${this._orchestrationV2 ? ', wired to Track C finding router' : ''}).`
          : worktreePool.routing === 'error'
            ? 'Worktree prep pool degraded; legacy worktrees unchanged.'
            : worktreePool.routing === 'standby-not-wired'
              ? `Standby on unified SQLite owner (built, not live: WorktreeService pool routing is off behind ${NATIVE_WORKTREE_POOL_USE_SWITCH}).`
              : `Built, not live by default; opt-in pool & revision-bound review store (${NATIVE_WORKTREE_POOL_SWITCH} + ${NATIVE_WORKTREE_POOL_USE_SWITCH}).`,
        ...(() => {
          const parts: string[] = [];
          if (worktreePoolRuntime) {
            const refusalSuffix = worktreePoolRuntime.failClosedRefusals > 0
              ? `, ${worktreePoolRuntime.failClosedRefusals} fail-closed refusal${worktreePoolRuntime.failClosedRefusals === 1 ? '' : 's'}`
              : '';
            parts.push(`${worktreePoolRuntime.registeredRepoCount} repos, ${worktreePoolRuntime.preparedCount} prepared, ${worktreePoolRuntime.poolClaims} claims, ${worktreePoolRuntime.directFallbacks} direct fallbacks${refusalSuffix}`);
          }
          if (worktreePool.fallbackReason) parts.push(worktreePool.fallbackReason);
          return parts.length ? { detail: parts.join(' · ') } : {};
        })(),
      },
      {
        id: 'E-headless-host',
        label: 'Headless execution host foundation',
        wp: 'WP-6',
        state: headlessTrackState,
        switchName: NATIVE_HEADLESS_HOST_SWITCH,
        summary: headlessHost.enabled && headlessHost.routing !== 'error'
          ? `Built, not live (deferred foundation): local/loopback Ed25519 pairing only (${headlessHost.pairedCount} paired, ${headlessHost.revokedCount} revoked; no remote infra deployed).`
          : headlessHost.routing === 'error'
            ? 'Headless host registry degraded; no remote infra deployed.'
            : 'Off (deferred foundation); local/loopback Ed25519 pairing only, no remote infra deployed.',
        ...(headlessHost.fallbackReason ? { detail: headlessHost.fallbackReason } : {}),
      },
      {
        id: 'F-compute',
        label: 'Ephemeral compute allocation foundation',
        wp: 'WP-7',
        state: computeTrackState,
        switchName: NATIVE_COMPUTE_SWITCH,
        summary: compute.enabled && compute.routing !== 'error'
          ? `Built, not live (deferred foundation): stand-in fixture provider only (${compute.activeCount} active, ${compute.cleanupUncertainCount} cleanup_uncertain; no live Colab automation or remote infra).`
          : compute.routing === 'error'
            ? 'Compute allocation foundation degraded; no remote infra deployed.'
            : 'Off (deferred foundation); stand-in fixture provider only, no live Colab automation or remote infra.',
        ...(compute.fallbackReason ? { detail: compute.fallbackReason } : {}),
      },
      {
        id: 'G-workspace-ux',
        label: 'Swarm workspace & terminal cold-park',
        wp: 'WP-8',
        state: channel === 'v2' ? 'live-in-v2' : 'built-not-live',
        summary: orchestrationV2.active
          ? 'Interactive Swarm management workspace (top-level Swarm nav section) and switchable terminal renderer cold-park.'
          : 'Read-only native runtime overview and switchable terminal renderer cold-park; Swarm dispatch & Voice-to-Swarm are built, not live behind LATTICE_NATIVE_ORCHESTRATION.',
      },
    ];

    return {
      enabled: anyNativeHostEnabled(this.flags),
      started: this.started,
      channel,
      flags: { ...this.flags },
      authoritativeStore,
      processHost: {
        enabled: this.flags.processHost,
        active: processActive,
        routing: processRouting,
        ...(processHealth
          ? {
              backend: processHealth.backend,
              ready: processHealth.ready,
              ...(processHealth.serviceVerified !== undefined ? { serviceVerified: processHealth.serviceVerified } : {}),
            }
          : {}),
        ...(this.processHostError ?? processHealth?.unavailableReason
          ? { fallbackReason: sanitizeStatusReason(this.processHostError ?? processHealth!.unavailableReason!) }
          : {}),
      },
      fsWatch: {
        enabled: this.flags.fsWatch,
        active: fsWatchActive,
        routing: fsWatchActive ? 'watcher-folder-watch' : 'off',
        ...(fsWatchStats
          ? {
              activeWatchCount: fsWatchStats.activeWatchCount,
              overflowCount: fsWatchStats.overflowCount,
              suppressedSecretCount: fsWatchStats.suppressedSecretCount,
              ...(fsWatchStats.lastOverflowAt ? { lastOverflowAt: fsWatchStats.lastOverflowAt } : {}),
            }
          : {}),
      },
      terminalHost: {
        enabled: this.flags.terminalHost,
        active: terminalLiveActive,
        standbyReady: terminalStandby,
        routing: terminalRouting,
        ...(terminalSummary
          ? {
              liveSessionCount: terminalSummary.liveSessionCount,
              ...(terminalSummary.hostCrashCount !== undefined ? { hostCrashCount: terminalSummary.hostCrashCount } : {}),
              ...(terminalSummary.existingSessionsFailedOnCrash !== undefined
                ? { existingSessionsFailedOnCrash: terminalSummary.existingSessionsFailedOnCrash }
                : {}),
              ...(terminalSummary.newSessionsFallbackActive !== undefined
                ? { newSessionsFallbackActive: terminalSummary.newSessionsFallbackActive }
                : {}),
              ...(terminalSummary.lastNativeExitObserved !== undefined
                ? { lastNativeExitObserved: terminalSummary.lastNativeExitObserved }
                : {}),
            }
          : {}),
        ...(terminalTelemetry
          ? {
              backend: terminalTelemetry.backend,
              custodyMode: terminalTelemetry.custodyMode,
              nativeStderrCount: terminalTelemetry.nativeStderrCount,
              attachConsoleErrorCount: terminalTelemetry.attachConsoleErrorCount,
              ...(terminalTelemetry.survivesServiceRestart ? { survivesServiceRestart: true } : {}),
              ...(terminalTelemetry.reattached ? { reattached: true } : {}),
            }
          : {}),
        ...(terminalFallbackReason ? { fallbackReason: sanitizeStatusReason(terminalFallbackReason) } : {}),
      },
      runtimeHost: {
        enabled: this.flags.runtimeHost,
        active: runtimeHostActive,
        standbyReady: runtimeStandby,
        inProcess: runtimeSummary ? runtimeSummary.inProcess : false,
        survivesServiceRestart: runtimeSummary ? runtimeSummary.survivesServiceRestart : false,
        routing: runtimeRouting,
        ...(this.flags.runtimeHost
          ? {
              policyEnvelopeSupported: true,
              hostedSessionCount,
              hostedTurnsStarted,
              inProcessSessionCount,
              inProcessFallbackSessions,
              sessions: runtimeSanitizedSessions,
            }
          : {}),
        ...(runtimeSummary
          ? {
              activeTurnCount: runtimeActiveTurns,
              uncertainCount: runtimeSummary.uncertainCount,
              quarantinedScopeCount: runtimeSummary.quarantinedScopeCount,
              ...(this._supervisedRuntimeHost?.reattached ? { reattached: true } : {}),
            }
          : {}),
        ...(hostedActiveOps.length > 0 ? { hostedActiveOperations: hostedActiveOps } : {}),
        ...(runtimeFallbackReason ? { fallbackReason: sanitizeStatusReason(runtimeFallbackReason) } : {}),
      },
      shadowDb: {
        enabled: this.flags.shadowDb,
        active: shadowActive || sqliteSharedByDependents,
        mirroring: shadowActive,
        routing: shadowActive
          ? 'shadow-additive-only'
          : sqliteSharedByDependents
            ? 'shared-owner-for-dependents'
            : 'off',
        ...((shadowActive || sqliteSharedByDependents) && persistenceHealth
          ? {
              ownerMode: persistenceHealth.ownerMode,
              activeConsumers: persistenceHealth.activeConsumers,
            }
          : {}),
        ...(sqliteSharedByDependents ? { requiredBy: sqliteDependents } : {}),
        ...(agentDrift ? { agentDrift } : {}),
        ...(roomsDrift ? { roomsDrift } : {}),
        ...(this.shadowDbError ? { fallbackReason: sanitizeStatusReason(this.shadowDbError) } : {}),
      },
      providerV3,
      providerBroker,
      agentRegistryRead,
      agentsSqlite,
      roomsSqlite,
      roomsCompare,
      orchestrationV2,
      worktreePool,
      headlessHost,
      compute,
      tracks,
    };
  }

  /**
   * Builds the strictly sanitized read-only `GET /api/native-hosts/overview` payload for WP-8 Track G.
   * Omits raw PIDs, pipe names, raw tokens, credentials, absolute `cwd`s, and retired `'cursor'` entries.
   */
  buildOverviewSnapshot(input: {
    readonly teammates: NativeWorkspaceOverviewSnapshot['teammates'];
    readonly terminals: NativeWorkspaceOverviewSnapshot['terminals'];
  }): NativeWorkspaceOverviewSnapshot {
    const st = this.status();
    const channel = this.resolvedChannel();

    const sanitizedTeammates: NativeWorkspaceOverviewSnapshot['teammates'] = input.teammates
      .filter((t) => t.provider.toLowerCase() !== 'cursor')
      .map((t) => ({
        id: t.id,
        title: redactSecrets(t.title).slice(0, 200),
        provider: t.provider,
        ...(t.projectId ? { projectId: t.projectId } : {}),
        ...(t.projectName ? { projectName: redactSecrets(t.projectName).slice(0, 160) } : {}),
        execution: t.execution,
        ...(t.confinement ? { confinement: t.confinement } : {}),
        ...(t.hue !== undefined ? { hue: t.hue } : {}),
        ...(t.worktree ? { worktree: redactSecrets(t.worktree).slice(0, 160) } : {}),
        viaProviderV3: t.viaProviderV3,
      }));

    const sanitizedTerminals: NativeWorkspaceOverviewSnapshot['terminals'] = input.terminals.map((t) => ({
      id: t.id,
      cwdRel: redactSecrets(t.cwdRel).slice(0, 260),
      live: t.live,
      ...(t.endedReason ? { endedReason: t.endedReason } : {}),
      hosted: t.hosted,
    }));

    const orchestration: NativeWorkspaceOverviewSnapshot['orchestration'] = (() => {
      if (!this._orchestrationV2) {
        return {
          enabled: false,
          runs: 0,
          activeTasks: 0,
          blockedTasks: 0,
          pendingMail: 0,
          uncertainDispatches: 0,
          decisions: 0,
          openBlockingFindings: 0,
          items: [],
          recentDecisions: [],
        };
      }
      try {
        return this._orchestrationV2.getOverviewSnapshot();
      } catch {
        return {
          enabled: false,
          runs: 0,
          activeTasks: 0,
          blockedTasks: 0,
          pendingMail: 0,
          uncertainDispatches: 0,
          decisions: 0,
          openBlockingFindings: 0,
          items: [],
          recentDecisions: [],
        };
      }
    })();

    const worktrees: NativeWorkspaceOverviewSnapshot['worktrees'] = (() => {
      if (!this._worktreePool || !this._revisionReviews) {
        return {
          enabled: false,
          prepared: 0,
          claimed: 0,
          dirty: 0,
          archived: 0,
          broken: 0,
          openAnnotations: 0,
          outdatedAnnotations: 0,
          entries: [],
          annotations: [],
        };
      }
      try {
        const pool = this._worktreePool.getOverviewEntries(25);
        const rev = this._revisionReviews.getOverviewSummary(25);
        return {
          enabled: true,
          prepared: pool.prepared,
          claimed: pool.claimed,
          dirty: pool.dirty,
          archived: pool.archived,
          broken: pool.broken,
          openAnnotations: rev.openAnnotations,
          outdatedAnnotations: rev.outdatedAnnotations,
          entries: pool.entries,
          annotations: rev.annotations,
        };
      } catch {
        return {
          enabled: false,
          prepared: 0,
          claimed: 0,
          dirty: 0,
          archived: 0,
          broken: 0,
          openAnnotations: 0,
          outdatedAnnotations: 0,
          entries: [],
          annotations: [],
        };
      }
    })();

    const hosts: NativeWorkspaceOverviewSnapshot['hosts'] = (() => {
      if (!this._headlessHostRegistry) {
        return { enabled: false, items: [], remoteInfraDeployed: false };
      }
      try {
        return {
          enabled: true,
          items: this._headlessHostRegistry.listPairings().slice(0, 25),
          remoteInfraDeployed: false,
        };
      } catch {
        return { enabled: false, items: [], remoteInfraDeployed: false };
      }
    })();

    const compute: NativeWorkspaceOverviewSnapshot['compute'] = (() => {
      if (!this._computeManager) {
        return { enabled: false, providers: [], allocations: [], cleanupUncertainCount: 0, remoteInfraDeployed: false };
      }
      try {
        return this._computeManager.getOverviewSnapshot(25);
      } catch {
        return { enabled: false, providers: [], allocations: [], cleanupUncertainCount: 0, remoteInfraDeployed: false };
      }
    })();

    const shadowDrift = st.shadowDb.agentDrift || st.shadowDb.roomsDrift
      ? {
          ...(st.shadowDb.agentDrift
            ? {
                agentImportCompleted: st.shadowDb.agentDrift.importCompleted,
                agentImportInProgress: st.shadowDb.agentDrift.importInProgress,
                ...(st.shadowDb.agentDrift.importProcessedSessions !== undefined ? { agentImportProcessedSessions: st.shadowDb.agentDrift.importProcessedSessions } : {}),
                ...(st.shadowDb.agentDrift.importTotalSessions !== undefined ? { agentImportTotalSessions: st.shadowDb.agentDrift.importTotalSessions } : {}),
                ...(st.shadowDb.agentDrift.lastImportStatus ? { agentImportStatus: st.shadowDb.agentDrift.lastImportStatus } : {}),
                agentDriftChecked: st.shadowDb.agentDrift.checked,
                agentDriftEquivalent: st.shadowDb.agentDrift.equivalent,
                agentDriftCount: st.shadowDb.agentDrift.driftedCount,
                ...(st.shadowDb.agentDrift.ageMs !== undefined ? { agentDriftAgeMs: st.shadowDb.agentDrift.ageMs } : {}),
              }
            : {}),
          ...(st.shadowDb.roomsDrift
            ? {
                roomsDriftChecked: st.shadowDb.roomsDrift.checked,
                roomsDriftEquivalent: st.shadowDb.roomsDrift.equivalent,
                roomsDriftCount: st.shadowDb.roomsDrift.driftCount,
                ...(st.shadowDb.roomsDrift.ageMs !== undefined ? { roomsDriftAgeMs: st.shadowDb.roomsDrift.ageMs } : {}),
              }
            : {}),
        }
      : undefined;

    return {
      capturedAt: new Date().toISOString(),
      channel,
      authoritativeStore: st.authoritativeStore,
      tracks: st.tracks,
      ...(shadowDrift ? { shadowDrift } : {}),
      teammates: sanitizedTeammates,
      terminals: sanitizedTerminals,
      orchestration,
      worktrees,
      hosts,
      compute,
    };
  }

  async stop(options?: { readonly skipProviderV3SessionIds?: ReadonlySet<string>; readonly preserveHosts?: boolean }): Promise<void> {
    if (this.stopping) return;
    this.stopping = true;
    const preserveHosts = Boolean(options?.preserveHosts);

    if (this._computeManager) {
      const computeMgr = this._computeManager;
      this._computeManager = undefined;
      await computeMgr.shutdown({ timeoutMs: 5000, reason: 'Lattice Aspect shutting down' }).catch(() => {
        computeMgr.dispose();
      });
    }
    this._computeConsumers = undefined;
    if (this._headlessHostCoordinator) {
      const headlessCoord = this._headlessHostCoordinator;
      this._headlessHostCoordinator = undefined;
      await headlessCoord.shutdown({ timeoutMs: 5000 }).catch(() => {
        headlessCoord.dispose();
      });
    }
    this._headlessExecutionHost = undefined;
    this._headlessHostRegistry = undefined;
    this._revisionReviews = undefined;
    this._worktreePool = undefined;
    this._orchestrationV2?.close();
    this._orchestrationV2 = undefined;
    if (this._persistence) {
      await this._persistence.close().catch(() => undefined);
      this._persistence = undefined;
    }
    if (this._providerV3) {
      const disposeOpts = options?.skipProviderV3SessionIds?.size || preserveHosts
        ? {
            ...(options?.skipProviderV3SessionIds?.size ? { skipSessionIds: options.skipProviderV3SessionIds } : {}),
            ...(preserveHosts ? { skipRuntimeHostSessions: true } : {}),
          }
        : undefined;
      await this._providerV3.dispose(disposeOpts).catch(() => undefined);
      this._providerV3 = undefined;
    }
    if (this._providerBrokerJobs) {
      this._providerBrokerJobs.dispose();
      this._providerBrokerJobs = undefined;
    }
    if (this.dedicatedProviderBroker) {
      await this.dedicatedProviderBroker.shutdown().catch(() => undefined);
      this.dedicatedProviderBroker = undefined;
    }
    await shutdownDefaultProviderBroker().catch(() => undefined);
    this._managedRuntimeAdapter = undefined;
    // The two job trees have independent shutdown handshakes. Keep the shared
    // process host alive until both have observed exit or detached for restart.
    const shutdownOptions = preserveHosts ? { leaveHostRunning: true } : undefined;
    await Promise.all([
      this._supervisedRuntimeHost?.shutdown(shutdownOptions).catch(() => undefined),
      this._terminalHost?.shutdown(shutdownOptions).catch(() => undefined),
    ]);
    this._supervisedRuntimeHost = undefined;
    this._terminalHost = undefined;
    if (this._fsWatch) {
      try { this._fsWatch.closeAll(); } catch { /* ignore */ }
      this._fsWatch = undefined;
    }
    if (this._processHost) {
      await this._processHost.shutdown().catch(() => undefined);
      this._processHost = undefined;
    }
    this.started = false;
  }
}
