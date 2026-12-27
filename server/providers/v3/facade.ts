import crypto from 'node:crypto';
import fs from 'node:fs';
import type { CarryOnRecord, ExhaustedReading, LimitFinding, TurnSignal } from '../../../shared/limits.js';
import type {
  RuntimeHostSessionRouteEntry,
  RuntimeHostSessionRouteReason,
} from '../../../shared/native-architecture-contracts.js';
import { COMPONENT_KEY } from '../../../shared/components.js';
import type { ManagedConfig, ManagedSession, OwnedProcessIdentity } from '../../../shared/unified.js';
import type { AsyncVaultNoteWriter } from '../../agents/managed/local-tools.js';
import type { VaultNoteWriter } from '../../vault/direct-writes.js';
import { inspectWindowsProcess, type ProcessObservation } from '../../agents/managed/windows-process.js';
import { redactSecrets } from '../../agents/redact.js';
import type { HostToolCallbackHandler, SessionCallbackHandler } from '../../runtime-host/client.js';
import type { ListSessionsResponse } from '../../runtime-host/protocol.js';
import {
  RuntimeHostUnavailableError,
  type ManagedRuntimeHostAdapter,
  type ManagedRuntimePermissions,
  type ManagedRuntimeTurnHandle,
} from '../../runtime-host/managed-adapter.js';
import {
  PROVIDER_V3_CONTRACT_VERSION,
  assertProviderId,
  assertSessionVisibility,
  type CancelTurnResult,
  type ConfinementMode,
  type LocalSubBackend,
  type ProviderCapabilities,
  type ProviderControlRequest,
  type ProviderControlResponse,
  type ProviderDriver,
  type ProviderHostToolCall,
  type ProviderHostToolResult,
  type ProviderId,
  type ProviderLifecycle,
  type ProviderSession,
  type ProviderTurnEvent,
  type ProviderTurnInput,
  type ProviderTurnResult,
  type RuntimeDriverKey,
  type SessionBackgroundShellHandoff,
  type SessionDescriptor,
  type SessionOpenSpec,
  type SessionVisibility,
  type WarmSlotHandle,
} from './contract.js';
import { assertControlScope } from './contract.js';
import {
  ProviderCore,
  type CooperativeCancelSummary,
  type ForceStopSummary,
  type HeldTurnRecord,
  type ManagedCardEntry,
  type ManagedControlEntry,
  type PauseMode,
  type ReleaseEmptyGuards,
  type TurnSourceOrigin,
  type WarmStartPoolOptions,
} from './core.js';
import type { RuntimeSpec } from '../../agents/managed/contract.js';
import {
  acknowledgeCorruptLedgerAlert,
  readCorruptLedgerAlert,
  type HostProbeOutcome,
  type LedgerEntry,
  type ReconcileDecision,
  type SendLedgerCorruptAlert,
} from './ledger.js';
import {
  buildRuntimeHostPolicyEnvelope,
  managedNetworkChanged,
  verifyPolicyEnvelopeComplete,
  type RuntimeHostApprovalMode,
  type RuntimeHostNetworkGrant,
  type RuntimeHostPolicyEnvelope,
} from './host-policy-transport.js';
import {
  migrateLegacySession,
  migrateLegacySessions,
  type LegacyMigrationResult,
  type MigrateLegacySessionOptions,
  type MigratedSessionDescriptor,
} from './migration.js';
import type { ProviderRegistry, RegisterDriverOptions } from './registry.js';

const MAX_CARRY_ON_HISTORY = 10;
const MAX_DIAGNOSTIC_TEXT = 1_500;
const SYNTHETIC_UNTRUSTED_KEYS = new Set(['aosMessageComplete', 'aosMedia', 'aosPictures', COMPONENT_KEY]);
const PRE_EXECUTION_REJECTION_CODES = new Set([
  'SESSION_NOT_OPEN',
  'STALE_FENCING_EPOCH',
  'SCOPE_FENCE_QUARANTINED',
  'OPERATION_CONFLICT',
  'INVALID_CWD',
  'CWD_OUT_OF_SCOPE',
  'CWD_PROTECTED_ROOT',
  'RETIRED_BACKEND',
  'UNSUPPORTED_BACKEND',
  'RUNTIME_HOST_UNAVAILABLE',
  'RUNTIME_HOST_POLICY_INCOMPLETE',
]);

function appendRouteAuditLog(entry: {
  readonly ts: string;
  readonly provider: string;
  readonly op: 'sendTurn' | 'answerControl' | 'cancelTurn' | 'forceStop' | 'renameConversation';
  readonly sessionId: string;
  readonly handledBy: 'provider-v3';
}): void {
  const logPath = process.env.LATTICE_V3_ROUTE_AUDIT_LOG?.trim();
  if (!logPath) return;
  try {
    fs.appendFileSync(logPath, `${JSON.stringify(entry)}\n`, 'utf8');
  } catch {
    // Strictly opt-in diagnostic hook: never fail a turn if the audit file is unwritable.
  }
}

export type ProviderV3RoutingMode = 'off' | 'standby-v3-facade' | 'ready-v3-facade' | 'live-v3-facade' | 'error';

export interface ProviderV3ProviderRoutingStats {
  readonly turnsStarted: number;
  readonly turnsCompleted: number;
  readonly controlsAnswered: number;
  readonly cancels: number;
}

export interface ProviderV3RoutingStats {
  readonly turnsStarted: number;
  readonly turnsCompleted: number;
  readonly controlsAnswered: number;
  readonly cancels: number;
  readonly renames: number;
  readonly byProvider: Readonly<Record<string, ProviderV3ProviderRoutingStats>>;
}

/** Strictly sanitized status surface safe for `GET /api/native-hosts/status` (zero PIDs, pipes, tokens, or stderr). */
export interface ProviderV3SanitizedStatus {
  readonly enabled: boolean;
  readonly active: boolean;
  readonly routing: ProviderV3RoutingMode;
  readonly registeredDrivers: readonly RuntimeDriverKey[];
  readonly activeSessionCount: number;
  readonly unknownTurnCount: number;
  readonly error?: string;
  readonly fallbackReason?: string;
}

export interface ProviderV3FacadeOptions {
  /** Data directory for durable on-disk `SendLedger` and `PauseDrainController` persistence. */
  readonly dataDir?: string;
  /** Explicit unit-test-only opt-in to skip disk persistence. NEVER the production default. */
  readonly inMemory?: boolean;
  readonly core?: ProviderCore;
  readonly registry?: ProviderRegistry;
  readonly warmPoolOptions?: WarmStartPoolOptions;
  /** Optional in-host execution adapter over `lattice-runtime-host` (supports lazy getter). */
  readonly runtimeHostAdapter?: ManagedRuntimeHostAdapter | (() => ManagedRuntimeHostAdapter | undefined);
  /**
   * Whether to route turns through `runtimeHostAdapter` when available.
   * Option B (Sweep 2 Fault 7): defaults to `false` so live V3 turns ALWAYS execute in-process
   * with full v1 safeguards until `lattice-runtime-host` receives full policy/bridge IPC parity.
   */
  readonly preferRuntimeHost?: boolean;
  /** Permit Phase 0 fallback to a registered local driver when `runtimeHostAdapter` is unavailable pre-dispatch. */
  readonly allowPhase0LocalFallback?: boolean;
  /** Optional read-only provider usage reader for Carry On evaluation. */
  readonly usageReading?: (provider: ProviderId) => ExhaustedReading | undefined;
  /** Optional secret values to scrub in addition to `redactSecrets`. */
  readonly secretValues?: () => readonly string[];
  /**
   * When true (set automatically when bound to `ManagedSessions`), the external app owns held-turn
   * persistence & replay; V3 tracks pause mode only and NEVER saves or replays duplicate held turns.
   */
  readonly externalPauseAuthority?: boolean;
  /** Optional custody process inspector for verifying live `OwnedProcessIdentity` records (defaults to `inspectWindowsProcess` on win32). */
  readonly processInspector?: (pid: number, expected?: OwnedProcessIdentity) => Promise<ProcessObservation>;
}

export interface FacadeOpenSessionSpec extends SessionOpenSpec {
  /** Purpose guard enforcing Requirement #5: durable user conversations must never be ephemeral-helper. */
  readonly purpose?: 'user-conversation' | 'helper-run';
  readonly permissions?: ManagedRuntimePermissions;
  /** Structured network grant for runtime-host policy envelopes (never bare `networkGranted: true`). */
  readonly runtimeNetworkGrant?: RuntimeHostNetworkGrant;
  /** Optional pre-built signed policy envelope override (otherwise constructed automatically for runtime-host routes). */
  readonly policyEnvelope?: RuntimeHostPolicyEnvelope;
  /** Force local-driver open even when `runtimeHostAdapter` is connected. */
  readonly route?: 'auto' | 'runtime-host' | 'local-driver';
}

export interface FacadeSessionHandle {
  readonly sessionId: string;
  readonly provider: ProviderId;
  readonly localBackend?: LocalSubBackend;
  readonly lifecycle: ProviderLifecycle;
  readonly visibility: SessionVisibility;
  readonly confinement: ConfinementMode;
  /** Plain metadata/pool-key field ONLY (Requirement #6 — never a second home dir or credentials). */
  readonly accountIdentity?: string;
  readonly nativeId?: string;
  readonly capabilities: ProviderCapabilities;
  readonly route: 'runtime-host' | 'local-driver';
  readonly adoptedWarmSlotId?: string;
  readonly descriptor: SessionDescriptor;
}

export interface FacadeSendTurnRequest {
  readonly operationId: string;
  readonly orderingScope: string;
  readonly sessionId: string;
  readonly fencingEpoch: number;
  readonly text: string;
  readonly source?: TurnSourceOrigin;
  readonly context?: RuntimeSpec['context'];
  readonly images?: RuntimeSpec['images'];
  readonly defaultEffort?: RuntimeSpec['defaultEffort'];
  readonly userSkills?: RuntimeSpec['userSkills'];
  readonly stagedSkills?: readonly string[];
  readonly attachmentPaths?: readonly string[];
  readonly attachmentImages?: ReadonlyArray<{ readonly path: string; readonly mimeType: 'image/png' | 'image/jpeg' | 'image/webp' }>;
  readonly attachmentImagesLeft?: RuntimeSpec['attachmentImagesLeft'];
  readonly vaultWrite?: RuntimeSpec['vaultWrite'];
  readonly hostToolNames?: readonly string[];
  readonly hostToolHandler?: HostToolCallbackHandler;
  /** Alias for `hostToolHandler` for bidirectional turn-scoped host-tool callbacks. */
  readonly onHostToolCall?: HostToolCallbackHandler;
  readonly visibility?: SessionVisibility;
  readonly timeoutMs?: number;
  readonly metadata?: Readonly<Record<string, unknown>>;
  readonly permissions?: ManagedRuntimePermissions;
  /** Structured network grant for runtime-host policy envelopes (never bare `networkGranted: true`). */
  readonly runtimeNetworkGrant?: RuntimeHostNetworkGrant;
  /** Optional pre-built signed policy envelope override (otherwise constructed automatically for runtime-host routes). */
  readonly policyEnvelope?: RuntimeHostPolicyEnvelope;
  readonly onEvent?: (event: ProviderTurnEvent) => void;
  readonly onJournalSeq?: (seq: number) => void;
  readonly onControlRequest?: (request: ProviderControlRequest) => void;
  readonly onAcknowledged?: (nativeTurnId: string) => void;
  readonly onIdentified?: (
    nativeId: string,
    provenance?: { readonly hostTools?: readonly string[]; readonly parentThreadId?: string; readonly forkedFromId?: string },
  ) => void;
}

export interface FacadeTurnResult {
  readonly operationId: string;
  readonly sessionId: string;
  readonly route: 'runtime-host' | 'local-driver';
  readonly result: ProviderTurnResult;
  readonly ledgerEntry: LedgerEntry;
  readonly limitFinding?: LimitFinding;
  readonly events: readonly ProviderTurnEvent[];
  readonly excludedHostTools: readonly string[];
}

export interface FacadeControlAnswerResult {
  readonly accepted: boolean;
  readonly state: 'sent' | 'resolved';
  readonly entry?: ManagedControlEntry;
}

export interface FacadeStartupReconciliationReport {
  readonly decisions: readonly ReconcileDecision[];
  readonly unknownCount: number;
  readonly retryablePhase0Ids: readonly string[];
  readonly cancelledControlCount: number;
  readonly hostReconciled?: { readonly reattached: readonly string[]; readonly markedUncertain: readonly string[] };
}

export interface HostedSessionCallbacks {
  readonly keptRoom?: () =>
    | { readonly conversation: number; readonly all: number }
    | Promise<{ readonly conversation: number; readonly all: number }>;
  readonly onBackgroundShellHandoff?: (handoff: SessionBackgroundShellHandoff) => Promise<void> | void;
  readonly mcpRefused?: (refusal: { readonly server: string; readonly level: 'read' | 'act'; readonly tool: string; readonly reason: string }) => void;
  readonly vaultNoteWriter?: VaultNoteWriter | AsyncVaultNoteWriter;
  readonly userSkills?: (names: string[]) => string[];
}

export interface TrackedSessionPolicyContext {
  readonly allowedRoots: readonly string[];
  readonly protectedRoots: readonly string[];
  readonly attachmentRoots: readonly string[];
  readonly hostTools: readonly string[];
  readonly vaultReadRoots: readonly string[];
  readonly vaultWriteRoots: readonly string[];
  readonly searchProtected: boolean;
  readonly approvalMode?: RuntimeHostApprovalMode;
  readonly networkGrant: RuntimeHostNetworkGrant;
}

export interface RuntimeHostRoutingSnapshot {
  readonly hostedSessionCount: number;
  readonly hostedTurnsStarted: number;
  readonly inProcessSessionCount: number;
  readonly inProcessFallbackSessions: number;
  readonly sessions: readonly RuntimeHostSessionRouteEntry[];
}

interface TrackedSession {
  readonly route: 'runtime-host' | 'local-driver';
  /** True when this session opened on the in-process local driver as a fallback despite `preferRuntimeHost` being enabled. */
  readonly inProcessFallback?: boolean;
  /** Strictly sanitized reason explaining why this session is routed to the host or running in-process. */
  readonly routeReason: RuntimeHostSessionRouteReason;
  /** Optional sanitized cause detail (zero raw paths, PIDs, pipe names, or secrets). */
  readonly routeReasonDetail?: string;
  readonly provider: ProviderId;
  readonly localBackend?: LocalSubBackend;
  readonly lifecycle: ProviderLifecycle;
  readonly visibility: SessionVisibility;
  readonly confinement: ConfinementMode;
  readonly accountIdentity?: string;
  readonly capabilities: ProviderCapabilities;
  readonly localSession?: ProviderSession;
  // Ephemeral, session-scoped evidence for the Claude registry check only. Never persist as stop authority.
  claudeWriter?: { nativeId: string; adapter: ManagedRuntimeHostAdapter; processes: readonly OwnedProcessIdentity[]; checkedAt: number };
  writerCheck?: Promise<readonly OwnedProcessIdentity[]>;
  readonly policyContext?: TrackedSessionPolicyContext;
  readonly localNetworkGrant?: Extract<RuntimeHostNetworkGrant, { mode: 'managed-turn' }>;
  descriptor: SessionDescriptor;
}

interface ActiveTurnEntry {
  readonly operationId: string;
  readonly sessionId: string;
  readonly route: 'runtime-host' | 'local-driver';
  readonly cooperativeStop: boolean;
  readonly hostHandle?: ManagedRuntimeTurnHandle;
  readonly localSession?: ProviderSession;
  readonly headless?: boolean;
}

function sanitizeDiagnosticText(raw: string, extraSecrets?: readonly string[]): string {
  let out = redactSecrets(raw);
  if (extraSecrets && extraSecrets.length > 0) {
    for (const secret of extraSecrets) {
      if (secret && secret.length >= 4) {
        out = out.split(secret).join('[redacted]');
      }
    }
  }
  // Scrub raw Windows named pipe paths, internal PID tags, and bearer tokens defensively.
  out = out
    .replace(/\\\\\.\\pipe\\[^\s"',;)]+/gi, '[pipe-redacted]')
    .replace(/\b(authToken|pageKey|brokerPid|hostPid)\s*[:=]\s*[^\s,;}"']+/gi, '$1=[redacted]')
    .replace(/\b(brokerPid|hostPid)\s+\d+\b/gi, '$1=[redacted]');
  return out.length > MAX_DIAGNOSTIC_TEXT ? `${out.slice(0, MAX_DIAGNOSTIC_TEXT)}…` : out;
}

function sanitizeRouteDetail(raw: string, extraSecrets?: readonly string[]): string {
  return sanitizeDiagnosticText(raw, extraSecrets)
    .replace(/\b(?:p?pid|parentPid)\s*[=:#]?\s*\d+\b/gi, 'pid [redacted]')
    .replace(/\\\\\.\\pipe\\[^\s"',;)]+/gi, '[pipe]')
    .replace(/\\\\[^\\.\s"',;)]+\\[^\s"',;)]+/g, '[path]')
    .replace(/file:\/\/\/[^\s"',;)]+/gi, '[path]')
    .replace(/(?<![A-Za-z0-9_])[A-Za-z]:(?:\\|\/(?!\/))[^\s"',;)]+/g, '[path]')
    .replace(/\/[^\s"',;)]+\.sock\b/gi, '[socket]')
    .replace(/(?:^|(?<=[\s("'=:]))\/(?:Users|home|tmp|var|private|etc|opt|mnt|root)\/[^\s"',;)]+/g, '[path]')
    .slice(0, 240);
}

function stripUntrustedSyntheticKeys(value: unknown, depth = 0): unknown {
  if (depth > 6 || value === null || typeof value !== 'object') return value;
  if (Array.isArray(value)) return value.map((item) => stripUntrustedSyntheticKeys(item, depth + 1));
  const cleaned: Record<string, unknown> = {};
  for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
    if (SYNTHETIC_UNTRUSTED_KEYS.has(key)) continue;
    cleaned[key] = stripUntrustedSyntheticKeys(item, depth + 1);
  }
  return cleaned;
}

function mergeUniqueStrings(...lists: ReadonlyArray<readonly string[] | undefined>): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const list of lists) {
    if (!list) continue;
    for (const item of list) {
      const trimmed = item.trim();
      if (!trimmed || seen.has(trimmed)) continue;
      seen.add(trimmed);
      out.push(trimmed);
    }
  }
  return out;
}

function resolveNetworkGrantForPolicyEnvelope(opts: {
  readonly explicitGrant?: RuntimeHostNetworkGrant;
  readonly permissions?: ManagedRuntimePermissions;
  readonly sessionNetworkGrant?: SessionOpenSpec['networkGrant'];
  readonly managedSessionId?: string;
  readonly inheritedGrant?: RuntimeHostNetworkGrant;
  readonly rawLegacyFlag?: unknown;
}): { readonly networkGrant: RuntimeHostNetworkGrant; readonly bareLegacyNetworkGranted?: true } {
  const structured = opts.explicitGrant ?? opts.permissions?.networkGrant;
  if (structured) {
    return { networkGrant: structured };
  }
  const destinations = opts.permissions?.networkDestinations?.map((d) => d.trim()).filter(Boolean);
  if (destinations && destinations.length > 0) {
    return { networkGrant: { mode: 'allowlist', destinations } };
  }
  const grant = opts.sessionNetworkGrant;
  if (opts.managedSessionId && grant?.granted && grant.grantId && grant.operationId && !grant.destinationOnly
    && opts.rawLegacyFlag !== true && opts.permissions?.network !== 'on') {
    return { networkGrant: { mode: 'managed-turn', sessionId: opts.managedSessionId, operationId: grant.operationId, grantId: grant.grantId } };
  }
  if (
    opts.rawLegacyFlag === true
    || opts.permissions?.network === 'on'
    || opts.sessionNetworkGrant?.granted === true
  ) {
    return { networkGrant: { mode: 'off' }, bareLegacyNetworkGranted: true };
  }
  if (opts.inheritedGrant) {
    return { networkGrant: opts.inheritedGrant };
  }
  return { networkGrant: { mode: 'off' } };
}

function validateAccountIdentity(accountIdentity: string | undefined): string | undefined {
  if (accountIdentity === undefined) return undefined;
  const trimmed = accountIdentity.trim();
  if (!trimmed) return undefined;
  // Requirement #6: plain metadata/pool-key ONLY — refuse path separators or env-home injection strings.
  if (trimmed.length > 256 || /[\\/]/.test(trimmed) || /CODEX_HOME|CLAUDE_CONFIG_DIR/i.test(trimmed)) {
    throw Object.assign(
      new Error('accountIdentity must be a plain metadata/pool-key identifier, never a profile path or home override.'),
      { code: 'INVALID_ACCOUNT_IDENTITY' },
    );
  }
  return trimmed;
}

/**
 * Clean-slate Option 3 `ProviderV3Facade` bridging `ManagedSessions` duties over:
 * - `ProviderRegistry` (startup-validated executable drivers for `persistent`, `pooled`, and `per-turn` lifecycles)
 * - `ProviderCore` (`SendLedger`, `IdentityRules`, `WarmStartPool`, `CardAndApprovalManager`, `PauseDrainController`, `CarryOnHook`)
 * - `migrateLegacySession` (lossless read-only v1 `ManagedSession` migration without mutating v1 JSON)
 * - Optional `ManagedRuntimeHostAdapter` (in-host execution over `lattice-runtime-host` with strict Phase 0 / Phase 1 non-duplication)
 *
 * Zero `electron` imports. Never reads real credentials. Permanently refuses retired `'cursor'` fail-closed.
 */
function listUnsupportedRuntimeHostOpenFields(_spec: FacadeOpenSessionSpec): string[] {
  // All real managed session fields (keptRoom, onBackgroundShellHandoff, toolBridge, emptyBridge,
  // vaultRead, vaultWrite.writer, mcpServers, mcpMissing, mcpRefused, contextServer, userSkills)
  // are transported over runtime-host IPC with full parity (memory-only for secrets, bidirectional
  // session_callback for live hooks).
  return [];
}

function listUnsupportedRuntimeHostTurnFields(_request: FacadeSendTurnRequest): string[] {
  return [];
}

function runtimeHostUnsupportedCapabilityError(
  contextLabel: string,
  unsupportedFields: readonly string[],
): Error & { code: 'RUNTIME_HOST_UNSUPPORTED_CAPABILITY'; unsupportedFields: readonly string[]; noRuntimeEffects: true } {
  return Object.assign(
    new Error(
      `Refusing runtime-host route for ${contextLabel}: unsupported host-side fields [${unsupportedFields.join(', ')}] cannot cross runtime-host IPC without silent loss.`,
    ),
    {
      code: 'RUNTIME_HOST_UNSUPPORTED_CAPABILITY' as const,
      unsupportedFields: [...unsupportedFields],
      noRuntimeEffects: true as const,
    },
  );
}

export class ProviderV3Facade {
  readonly core: ProviderCore;
  private readonly runtimeHostAdapterGetter: () => ManagedRuntimeHostAdapter | undefined;
  private readonly preferRuntimeHost: boolean;
  private readonly allowPhase0LocalFallback: boolean;
  private readonly usageReading: ((provider: ProviderId) => ExhaustedReading | undefined) | undefined;
  private readonly secretValues: (() => readonly string[]) | undefined;
  private readonly processInspector: ((pid: number, expected?: OwnedProcessIdentity) => Promise<ProcessObservation>) | undefined;
  private readonly invalidatedOwnedKeys = new Set<string>();

  private readonly sessions = new Map<string, TrackedSession>();
  private readonly descriptors = new Map<string, SessionDescriptor | MigratedSessionDescriptor>();
  private readonly activeTurns = new Map<string, ActiveTurnEntry>();
  private readonly hostedSessionCallbacks = new Map<string, HostedSessionCallbacks>();
  private readonly sessionCallbackUnbinds = new Map<string, () => void>();
  private readonly knownOperationIds = new Set<string>();
  private readonly limitsBySession = new Map<string, LimitFinding>();
  private readonly carryOnRecords: Array<{ readonly actionId: string; readonly record: CarryOnRecord }> = [];
  private readonly heldWaiters = new Map<string, {
    readonly request: FacadeSendTurnRequest;
    readonly resolve: (result: FacadeTurnResult) => void;
    readonly reject: (err: unknown) => void;
  }>();
  private readonly replayingHeldIds = new Set<string>();
  private readonly dataDir: string | undefined;
  private _boundToManagedSessions = false;
  private _externalPauseAuthority = false;
  private _startupReconciled = false;
  private routingTurnsStarted = 0;
  private routingTurnsCompleted = 0;
  private routingControlsAnswered = 0;
  private routingCancels = 0;
  private routingRenames = 0;
  private hostedTurnsStarted = 0;
  private readonly observedHostedOperations = new Set<string>();
  private readonly routingByProvider = new Map<string, {
    turnsStarted: number;
    turnsCompleted: number;
    controlsAnswered: number;
    cancels: number;
  }>();
  private disposed = false;

  constructor(options: ProviderV3FacadeOptions = {}) {
    this.core = options.core ?? new ProviderCore({
      ...(options.dataDir !== undefined ? { dataDir: options.dataDir } : {}),
      ...(options.inMemory !== undefined ? { inMemory: options.inMemory } : {}),
      registry: options.registry,
      warmPoolOptions: options.warmPoolOptions,
    });
    const adapterOpt = options.runtimeHostAdapter;
    this.runtimeHostAdapterGetter = typeof adapterOpt === 'function' ? adapterOpt : () => adapterOpt;
    // Option B (Sweep 2 Fault 7): NEVER auto-prefer runtime-host child for live V3 turns.
    this.preferRuntimeHost = options.preferRuntimeHost ?? false;
    this.allowPhase0LocalFallback = options.allowPhase0LocalFallback ?? true;
    this.usageReading = options.usageReading;
    this.secretValues = options.secretValues;
    this.processInspector = options.processInspector;
    this.dataDir = options.dataDir?.trim() || undefined;
    this._externalPauseAuthority = options.externalPauseAuthority === true;
    if (this._externalPauseAuthority) {
      this.core.pause.clearHeld();
    }
  }

  static readCorruptLedgerAlert(dataDir: string): SendLedgerCorruptAlert | undefined {
    return readCorruptLedgerAlert(dataDir);
  }

  static acknowledgeCorruptLedger(dataDir: string, note?: string): SendLedgerCorruptAlert | undefined {
    return acknowledgeCorruptLedgerAlert(dataDir, note);
  }

  corruptLedgerAlert(): SendLedgerCorruptAlert | undefined {
    return this.dataDir ? readCorruptLedgerAlert(this.dataDir) : this.core.ledger.readCorruptAlert();
  }

  acknowledgeCorruptLedger(note?: string): SendLedgerCorruptAlert | undefined {
    const acked = this.dataDir ? acknowledgeCorruptLedgerAlert(this.dataDir, note) : this.core.ledger.acknowledgeCorruptLedger(note);
    return acked ? this.core.ledger.seedAcknowledgedCorruptUnknowns(acked) : undefined;
  }

  getSessionRoute(sessionId: string): 'runtime-host' | 'local-driver' | undefined {
    return this.sessions.get(sessionId)?.route;
  }

  // An opened session may use a per-turn fallback with fewer capabilities than its registered driver.
  supportsCooperativeStop(sessionId: string, operationId: string): boolean | undefined {
    const active = this.activeTurns.get(operationId);
    return active?.sessionId === sessionId ? active.cooperativeStop : undefined;
  }

  getTrackedSessionPolicy(sessionId: string): TrackedSessionPolicyContext | undefined {
    return this.sessions.get(sessionId)?.policyContext;
  }

  isHostedOperationActive(operationId: string): boolean {
    const active = this.activeTurns.get(operationId);
    if (active && active.route === 'runtime-host') return true;
    const handle = this.runtimeHostAdapter?.getHandle?.(operationId);
    if (!handle) return false;
    return handle.state !== 'completed' && handle.state !== 'failed' && handle.state !== 'stopped' && handle.state !== 'uncertain';
  }

  /** True when this facade is configured to route eligible turns through the out-of-process runtime host. */
  get prefersRuntimeHost(): boolean {
    return this.preferRuntimeHost;
  }

  /**
   * Count of currently open sessions pinned in-process via fallback despite `preferRuntimeHost` being enabled
   * (e.g. sessions opened during a runtime-host outage that stay pinned in-process until closed).
   */
  getInProcessFallbackSessionCount(): number {
    let count = 0;
    for (const tracked of this.sessions.values()) {
      if (tracked.route === 'local-driver' && tracked.inProcessFallback) {
        count += 1;
      }
    }
    return count;
  }

  /**
   * Strictly sanitized per-session runtime-host routing snapshot for `GET /api/native-hosts/status`.
   * Reports every open session as routed to `'runtime-host'` or running in-process with its sanitized reason.
   */
  getRuntimeHostRoutingSnapshot(): RuntimeHostRoutingSnapshot {
    let hostedSessionCount = 0;
    let inProcessSessionCount = 0;
    let inProcessFallbackSessions = 0;
    const hostAvailability = this.runtimeHostAdapter?.availability();
    const hostAvailable = Boolean(hostAvailability?.available);
    const hostUnavailableDetail = sanitizeRouteDetail(
      hostAvailability?.reason ?? 'Out-of-process runtime host is unavailable.',
      this.secretValues?.(),
    );
    const sessions: RuntimeHostSessionRouteEntry[] = [];
    for (const [sessionId, tracked] of this.sessions.entries()) {
      const providerLabel = tracked.localBackend ? `${tracked.provider}:${tracked.localBackend}` : tracked.provider;
      if (tracked.route === 'runtime-host') {
        if (hostAvailable) {
          hostedSessionCount += 1;
          sessions.push({
            sessionId,
            provider: providerLabel,
            route: 'runtime-host',
            inProcessFallback: false,
            reason: 'runtime-host',
          });
        } else {
          sessions.push({
            sessionId,
            provider: providerLabel,
            route: 'runtime-host',
            inProcessFallback: false,
            reason: 'runtime-host-unavailable',
            detail: hostUnavailableDetail,
          });
        }
      } else {
        inProcessSessionCount += 1;
        const isFallback = Boolean(tracked.inProcessFallback);
        if (isFallback) inProcessFallbackSessions += 1;
        sessions.push({
          sessionId,
          provider: providerLabel,
          route: 'local-driver',
          inProcessFallback: isFallback,
          reason: tracked.routeReason,
          ...(tracked.routeReasonDetail ? { detail: tracked.routeReasonDetail } : {}),
        });
      }
    }
    return {
      hostedSessionCount,
      hostedTurnsStarted: this.hostedTurnsStarted,
      inProcessSessionCount,
      inProcessFallbackSessions,
      sessions,
    };
  }

  /** Returns opaque `(operationId, sessionId)` refs for active turns currently running in `lattice-runtime-host`. */
  listActiveHostedOperationRefs(): ReadonlyArray<{ readonly operationId: string; readonly sessionId: string }> {
    const out: Array<{ readonly operationId: string; readonly sessionId: string }> = [];
    for (const active of this.activeTurns.values()) {
      if (active.route === 'runtime-host') {
        out.push({ operationId: active.operationId, sessionId: active.sessionId });
      }
    }
    return out;
  }

  async listHostedOperations(): Promise<ListSessionsResponse | undefined> {
    const adapter = this.runtimeHostAdapter;
    if (!adapter || !adapter.availability().available) return undefined;
    return adapter.listHostedSessions();
  }

  /**
   * Registers (or updates) live service-side callbacks for a runtime-host session so in-host drivers
   * can invoke `onBackgroundShellHandoff` (with `endOwned: true` round-trip), `mcpRefused`,
   * `vaultNoteWriter` (`check`/`read`/`write`), `userSkills`, and `keptRoom` over authenticated IPC.
   */
  registerHostedSessionCallbacks(sessionId: string, callbacks: HostedSessionCallbacks): () => void {
    const merged: HostedSessionCallbacks = {
      ...this.hostedSessionCallbacks.get(sessionId),
      ...callbacks,
    };
    this.hostedSessionCallbacks.set(sessionId, merged);
    const adapter = this.runtimeHostAdapter;
    this.sessionCallbackUnbinds.get(sessionId)?.();
    if (adapter && typeof adapter.registerSessionCallbackHandler === 'function') {
      const handler: SessionCallbackHandler = async (frame) => {
        const current = this.hostedSessionCallbacks.get(sessionId);
        if (!current) {
          return { ok: false, error: `No callbacks registered for session '${sessionId}'.` };
        }
        if (frame.kind === 'background_shell_handoff') {
          if (!current.onBackgroundShellHandoff) {
            return { ok: false, error: 'No background_shell_handoff handler registered.' };
          }
          const raw = (frame.payload && typeof frame.payload === 'object' ? frame.payload : {}) as {
            sessionId?: string;
            operationId?: string;
            generation?: string;
            cwd?: string;
            commands?: readonly string[];
            tree?: SessionBackgroundShellHandoff['tree'];
          };
          let endOwnedRequested = false;
          await current.onBackgroundShellHandoff({
            sessionId: raw.sessionId ?? sessionId,
            operationId: raw.operationId ?? frame.operationId ?? '',
            generation: raw.generation ?? '',
            cwd: raw.cwd ?? '',
            commands: Array.isArray(raw.commands) ? raw.commands : [],
            ...(raw.tree ? { tree: raw.tree } : {}),
            endOwned: () => {
              endOwnedRequested = true;
            },
          });
          return {
            ok: true,
            value: {
              endOwned: endOwnedRequested,
            },
          };
        }
        if (frame.kind === 'mcp_refused') {
          if (current.mcpRefused && frame.payload && typeof frame.payload === 'object') {
            current.mcpRefused(frame.payload as { server: string; level: 'read' | 'act'; tool: string; reason: string });
          }
          return { ok: true };
        }
        if (frame.kind === 'vault_note_op') {
          const writer = current.vaultNoteWriter;
          if (!writer) {
            return { ok: false, error: 'No vaultNoteWriter registered for session.' };
          }
          const req = (frame.payload && typeof frame.payload === 'object' ? frame.payload : {}) as {
            op?: 'check' | 'read' | 'write';
            rel?: string;
            text?: string;
            beforeHash?: string | null;
          };
          if (req.op === 'check' && typeof req.rel === 'string') {
            return { ok: true, value: await writer.check(req.rel) };
          }
          if (req.op === 'read' && typeof req.rel === 'string') {
            return { ok: true, value: await writer.read(req.rel) };
          }
          if (req.op === 'write' && typeof req.rel === 'string' && typeof req.text === 'string') {
            return { ok: true, value: await writer.write(req.rel, req.text, req.beforeHash ?? null) };
          }
          return { ok: false, error: `Invalid vault_note_op payload (${String(req.op)}).` };
        }
        if (frame.kind === 'filter_user_skills') {
          const raw = (frame.payload && typeof frame.payload === 'object' ? frame.payload : {}) as { names?: readonly string[] };
          const names = Array.isArray(raw.names) ? [...raw.names] : [];
          const allowed = current.userSkills ? current.userSkills(names) : names;
          return { ok: true, value: allowed };
        }
        if (frame.kind === 'kept_room') {
          if (!current.keptRoom) return { ok: false, error: 'No keptRoom callback registered.' };
          return { ok: true, value: await current.keptRoom() };
        }
        return { ok: false, error: `Unsupported session_callback kind '${String(frame.kind)}'.` };
      };
      const unbind = adapter.registerSessionCallbackHandler(sessionId, handler);
      this.sessionCallbackUnbinds.set(sessionId, unbind);
    }
    return () => {
      this.sessionCallbackUnbinds.get(sessionId)?.();
      this.sessionCallbackUnbinds.delete(sessionId);
      this.hostedSessionCallbacks.delete(sessionId);
    };
  }

  /** Marks whether `ManagedSessions` is actively bound to route turns through this facade (also activates external pause authority). */
  markBoundToManagedSessions(bound: boolean): void {
    this._boundToManagedSessions = bound;
    if (bound) {
      this._externalPauseAuthority = true;
      // Single record rule (Fault A): ManagedSessions owns held-message records; clear any stale V3 held queue without replaying.
      this.core.pause.clearHeld();
    }
  }

  setExternalPauseAuthority(external: boolean): void {
    this._externalPauseAuthority = external;
    if (external) {
      this.core.pause.clearHeld();
    }
  }

  get externalPauseAuthority(): boolean {
    return this._externalPauseAuthority;
  }

  get isBoundToManagedSessions(): boolean {
    return this._boundToManagedSessions;
  }

  hasActiveTurn(sessionId: string): boolean {
    for (const entry of this.activeTurns.values()) {
      if (entry.sessionId === sessionId) return true;
    }
    return false;
  }

  private assertNoActiveTurn(sessionId: string, operation: 'rename' | 'rewind' | 'compact' | 'change network permissions for'): void {
    for (const entry of this.activeTurns.values()) {
      if (entry.sessionId === sessionId) {
        throw Object.assign(
          new Error(`Cannot ${operation} session '${sessionId}' while turn '${entry.operationId}' is active.`),
          { code: 'TURN_ACTIVE', sessionId, operationId: entry.operationId },
        );
      }
    }
  }

  get startupReconciled(): boolean {
    return this._startupReconciled;
  }

  /** Highest persisted or issued fencing epoch for `orderingScope` in the durable `SendLedger`. */
  getHighestEpoch(orderingScope: string): number {
    return this.core.ledger.getHighestEpoch(orderingScope);
  }

  /** Allocates the next monotonic fencing epoch seeded from the durable `SendLedger`. */
  nextEpoch(orderingScope: string): number {
    return this.core.ledger.nextEpoch(orderingScope);
  }

  private providerStats(provider: string): { turnsStarted: number; turnsCompleted: number; controlsAnswered: number; cancels: number } {
    let entry = this.routingByProvider.get(provider);
    if (!entry) {
      entry = { turnsStarted: 0, turnsCompleted: 0, controlsAnswered: 0, cancels: 0 };
      this.routingByProvider.set(provider, entry);
    }
    return entry;
  }

  /** Live routing counters incremented ONLY when `ProviderV3Facade` + a V3 driver genuinely execute operations. */
  getRoutingStats(): ProviderV3RoutingStats {
    const byProvider: Record<string, ProviderV3ProviderRoutingStats> = {};
    for (const [key, val] of this.routingByProvider.entries()) {
      byProvider[key] = { ...val };
    }
    return {
      turnsStarted: this.routingTurnsStarted,
      turnsCompleted: this.routingTurnsCompleted,
      controlsAnswered: this.routingControlsAnswered,
      cancels: this.routingCancels,
      renames: this.routingRenames,
      byProvider,
    };
  }

  private get runtimeHostAdapter(): ManagedRuntimeHostAdapter | undefined {
    return this.runtimeHostAdapterGetter();
  }

  /** Lists currently quarantined ordering scopes forwarded from `ManagedRuntimeHostAdapter` / `SupervisedRuntimeHostClient`. */
  listQuarantinedScopes(): readonly string[] {
    return this.runtimeHostAdapter?.listQuarantinedScopes?.() ?? [];
  }

  /** Explicitly clears a quarantined ordering scope after operator review (requires a non-empty `reason`). */
  clearQuarantinedScope(scope: string, reason: string): boolean {
    if (typeof reason !== 'string' || !reason.trim()) {
      throw Object.assign(
        new Error('Clearing a quarantined ordering scope requires a non-empty operator reason.'),
        { code: 'INVALID_QUARANTINE_CLEAR_REASON', noRuntimeEffects: true },
      );
    }
    return this.runtimeHostAdapter?.clearQuarantinedScope?.(scope, reason) ?? false;
  }

  private sanitize(text: string): string {
    return sanitizeDiagnosticText(text, this.secretValues?.());
  }

  registerDriver(driver: ProviderDriver, options?: RegisterDriverOptions): RuntimeDriverKey {
    return this.core.registry.register(driver, options);
  }

  unregisterDriver(provider: ProviderId, localBackend?: LocalSubBackend): boolean {
    return this.core.registry.unregister(provider, localBackend);
  }

  listDrivers(): readonly ProviderDriver[] {
    return this.core.registry.list();
  }

  getDescriptor(sessionId: string): SessionDescriptor | undefined {
    return this.sessions.get(sessionId)?.descriptor ?? this.descriptors.get(sessionId);
  }

  /**
   * Losslessly migrates a v1 `ManagedSession` (with its existing turns, pending/held messages, and
   * pending requests) into a v3 `MigratedSessionDescriptor` without mutating the v1 object or any v1 JSON
   * file on disk, seeding `IdentityRules` with preserved `nativeId`, `nativeTurnId`, and `hostTools`.
   */
  migrateLegacy(
    session: Readonly<ManagedSession> & { readonly accountIdentity?: string },
    options: MigrateLegacySessionOptions = {},
  ): LegacyMigrationResult {
    const validatedAccount = validateAccountIdentity(options.accountIdentity ?? session.accountIdentity);
    const res = migrateLegacySession(session, {
      ...options,
      ...(validatedAccount ? { accountIdentity: validatedAccount } : {}),
    });
    if (res.ok) {
      this.seedMigratedDescriptor(res.descriptor);
    }
    return res;
  }

  migrateLegacyBatch(
    sessions: ReadonlyArray<Readonly<ManagedSession> & { readonly accountIdentity?: string }>,
    options: MigrateLegacySessionOptions = {},
  ): {
    readonly migrated: readonly MigratedSessionDescriptor[];
    readonly rejected: ReadonlyArray<Extract<LegacyMigrationResult, { ok: false }>>;
  } {
    const res = migrateLegacySessions(sessions, options);
    for (const descriptor of res.migrated) {
      this.seedMigratedDescriptor(descriptor);
    }
    return res;
  }

  private seedMigratedDescriptor(descriptor: MigratedSessionDescriptor): void {
    this.descriptors.set(descriptor.sessionId, descriptor);
    const hasCommittedTurn = Boolean(
      descriptor.binding.nativeId
      || descriptor.nativeTurnId
      || descriptor.turns.some((t) => t.delivery === 'acknowledged' || t.delivery === 'unknown' || t.delivery === 'transmitting'),
    );
    this.core.identity.seed(descriptor.sessionId, {
      nativeId: descriptor.binding.nativeId,
      hostTools: descriptor.binding.hostTools,
      parentThreadId: descriptor.binding.parentThreadId,
      forkedFromId: descriptor.binding.forkedFromId,
      abandonedNativeIds: descriptor.binding.abandonedNativeIds,
      hadAcknowledgedOrUnknownTurn: hasCommittedTurn,
      everSubmitted: hasCommittedTurn,
      ...(descriptor.nativeTurnId ? { lastNativeTurnId: descriptor.nativeTurnId } : {}),
    });
    // Preserve any unresolved v1 `unknown`/`transmitting` send turns in `SendLedger` as `unknown` so nothing auto-resends.
    let epoch = this.core.ledger.activeEpoch(descriptor.sessionId) ?? 0;
    for (const turn of descriptor.turns) {
      if (turn.kind !== 'send') continue;
      if (turn.delivery !== 'unknown' && turn.delivery !== 'transmitting') continue;
      if (this.core.ledger.get(turn.actionId)) continue;
      epoch += 1;
      try {
        this.core.ledger.recordIntent({
          operationId: turn.actionId,
          orderingScope: descriptor.sessionId,
          sessionId: descriptor.sessionId,
          provider: descriptor.provider,
          fencingEpoch: epoch,
          text: turn.text ?? '',
        });
        this.core.ledger.beginSubmission(turn.actionId, turn.generation ?? `migrated:${turn.actionId}`);
        this.core.ledger.settleTerminal(turn.actionId, {
          status: 'unknown',
          executionEnded: false,
          autoResend: false,
          resourceState: 'release_unconfirmed',
          error: turn.error ?? 'Migrated unresolved v1 turn; never auto-resent.',
        });
        this.knownOperationIds.add(turn.actionId);
      } catch {
        // An earlier unresolved unknown turn already fences this session.
      }
    }
  }

  /** Bounded pre-warm hook: warm slots NEVER call `thread/start` prior to adoption (`threadStarted: false`). */
  async prewarmSlot(spec: {
    readonly provider: ProviderId;
    readonly localBackend?: LocalSubBackend;
    readonly cwd: string;
    readonly confinement: ConfinementMode;
    readonly accountIdentity?: string;
  }): Promise<WarmSlotHandle | undefined> {
    const provider = assertProviderId(spec.provider, 'prewarm provider');
    const accountIdentity = validateAccountIdentity(spec.accountIdentity);
    const driver = this.core.registry.require(provider, spec.localBackend);
    if (!driver.prewarm) return undefined;
    const existing = await this.core.warmPool.touch({
      provider,
      localBackend: spec.localBackend,
      cwd: spec.cwd,
      confinement: spec.confinement,
      accountIdentity,
    });
    if (existing) return existing;
    const slot = await driver.prewarm({
      cwd: spec.cwd,
      confinement: spec.confinement,
      ...(accountIdentity ? { accountIdentity } : {}),
    });
    if (slot.state === 'cold' || slot.ready === false || slot.processStarted === false) {
      return slot;
    }
    await this.core.warmPool.add(slot);
    return slot;
  }

  /**
   * Opens a new provider session or resumes an existing durable session (locally or via `ManagedRuntimeHostAdapter`).
   * - Refuses retired `'cursor'` fail-closed (`RETIRED_BACKEND`).
   * - Enforces Requirement #5 visibility rules (`durable` user conversations never run `ephemeral-helper`).
   * - Preserves `accountIdentity` as plain metadata/pool-key ONLY (Requirement #6).
   * - Preserves `hostTools` binding from `IdentityRules` across resumed threads.
   */
  async openOrResume(spec: FacadeOpenSessionSpec): Promise<FacadeSessionHandle> {
    const provider = assertProviderId(spec.provider, 'session provider');
    const purpose = spec.purpose ?? (spec.visibility === 'durable' ? 'user-conversation' : 'helper-run');
    assertSessionVisibility(spec.visibility, purpose);
    const accountIdentity = validateAccountIdentity(spec.accountIdentity);

    const rawSpec = spec as unknown as Record<string, unknown>;
    const { networkGrant: openNetworkGrant, bareLegacyNetworkGranted } = resolveNetworkGrantForPolicyEnvelope({
      explicitGrant: spec.runtimeNetworkGrant,
      permissions: spec.permissions,
      sessionNetworkGrant: spec.networkGrant,
      managedSessionId: spec.config?.network === 'ask' ? spec.sessionId : undefined,
      rawLegacyFlag: rawSpec.networkGranted,
    });
    const existing = this.sessions.get(spec.sessionId);
    // A reattached runtime may outlive the service's in-memory fingerprint. Check the effective
    // approval before reusing it, including the first send after a service restart.
    const prior = existing?.policyContext?.networkGrant ?? existing?.localNetworkGrant;
    const next = spec.policyEnvelope?.networkGrant ?? openNetworkGrant;
    const grantChanged = managedNetworkChanged(prior, next);
    if (existing && (grantChanged || (existing.descriptor.config?.network ?? 'off') !== (spec.config?.network ?? 'off'))) {
      this.assertNoActiveTurn(spec.sessionId, 'change network permissions for');
      await this.closeSession(spec.sessionId, 'Network permissions changed');
    } else if (existing) {
      return {
        sessionId: existing.descriptor.sessionId,
        provider: existing.provider,
        ...(existing.localBackend ? { localBackend: existing.localBackend } : {}),
        lifecycle: existing.lifecycle,
        visibility: existing.visibility,
        confinement: existing.confinement,
        ...(existing.accountIdentity ? { accountIdentity: existing.accountIdentity } : {}),
        ...(this.core.identity.get(spec.sessionId).nativeId ? { nativeId: this.core.identity.get(spec.sessionId).nativeId } : {}),
        capabilities: existing.capabilities,
        route: existing.route,
        descriptor: existing.descriptor,
      };
    }

    const seededDescriptor = this.descriptors.get(spec.sessionId);
    const identityState = this.core.identity.get(spec.sessionId);
    const effectiveNativeId = spec.nativeId ?? identityState.nativeId ?? seededDescriptor?.binding.nativeId;
    const effectiveHostTools = spec.hostTools ?? identityState.hostTools ?? seededDescriptor?.binding.hostTools;

    if (effectiveNativeId && !identityState.nativeId) {
      this.core.identity.bindNativeId(spec.sessionId, effectiveNativeId, {
        ...(effectiveHostTools ? { hostTools: effectiveHostTools } : {}),
      });
    }

    // Attempt to adopt a matching warm slot (pre-warmed without `thread/start`).
    let adoptedWarmSlotId: string | undefined;
    if (!effectiveNativeId) {
      const warmSlot = await this.core.warmPool.acquire({
        provider,
        localBackend: spec.localBackend,
        cwd: spec.cwd,
        confinement: spec.confinement,
        accountIdentity,
      });
      if (warmSlot) {
        adoptedWarmSlotId = warmSlot.slotId;
        await warmSlot.dispose().catch(() => undefined);
      }
    }

    const wantedRuntimeHost = spec.route === 'runtime-host'
      || (spec.route !== 'local-driver' && this.preferRuntimeHost);
    const wantHost = spec.route === 'runtime-host'
      || (spec.route !== 'local-driver' && this.preferRuntimeHost && Boolean(this.runtimeHostAdapter));
    const adapter = wantHost ? this.runtimeHostAdapter : undefined;
    const unsupportedHostFields = wantHost ? listUnsupportedRuntimeHostOpenFields(spec) : [];
    const canRouteToHost = wantHost && unsupportedHostFields.length === 0;

    let localRouteReason: RuntimeHostSessionRouteReason = spec.route === 'local-driver'
      ? 'explicit-local-driver'
      : wantedRuntimeHost
        ? 'runtime-host-off'
        : this.runtimeHostAdapter
          ? 'routing-switch-off'
          : 'runtime-host-off';
    let localRouteReasonDetail: string | undefined;

    if (wantHost && unsupportedHostFields.length > 0) {
      if (spec.route === 'runtime-host' || !this.allowPhase0LocalFallback || !this.core.registry.has(provider, spec.localBackend)) {
        throw runtimeHostUnsupportedCapabilityError(`session '${spec.sessionId}'`, unsupportedHostFields);
      }
      // Route 'auto' with Phase 0 local fallback allowed: use the in-process local driver so MCP, contextServer,
      // toolBridge, and host callbacks are preserved with full parity rather than silently dropped across IPC.
      localRouteReason = 'unsupported-host-capability';
      localRouteReasonDetail = sanitizeRouteDetail(
        `Unsupported runtime-host fields: ${unsupportedHostFields.join(', ')}`,
        this.secretValues?.(),
      );
    }

    if (canRouteToHost && adapter) {
      const avail = adapter.availability();
      if (avail.available) {
        const openAllowedRoots = mergeUniqueStrings(spec.allowedRoots, spec.permissions?.allowedRoots);
        const effectiveAllowedRoots = openAllowedRoots.length > 0 ? openAllowedRoots : [spec.cwd];
        const openProtectedRoots = mergeUniqueStrings(spec.protectedRoots, spec.permissions?.protectedRoots);
        const openAttachmentRoots = mergeUniqueStrings(spec.attachmentRoots, seededDescriptor?.attachmentRoots);
        const openHostTools = mergeUniqueStrings(effectiveHostTools);
        const openVaultReadRoots = spec.vaultRead?.path ? [spec.vaultRead.path] : [];
        const openVaultWriteRoots = spec.vaultWrite?.path ? [spec.vaultWrite.path] : [];
        const openSearchProtected = Boolean(spec.searchProtected && spec.searchProtected.length > 0);
        const openApprovalMode = spec.permissions?.approvals;
        const openPolicyEnvelope = spec.policyEnvelope ?? buildRuntimeHostPolicyEnvelope({
          provider,
          confinement: spec.confinement,
          cwd: spec.cwd,
          allowedRoots: effectiveAllowedRoots,
          protectedRoots: openProtectedRoots,
          attachmentRoots: openAttachmentRoots,
          hostTools: openHostTools,
          vaultReadRoots: openVaultReadRoots,
          vaultWriteRoots: openVaultWriteRoots,
          searchProtected: openSearchProtected,
          visibility: spec.visibility,
          watcherOutsideSource: false,
          ...(accountIdentity ? { accountIdentity } : {}),
          ...(spec.title ?? seededDescriptor?.title ? { title: spec.title ?? seededDescriptor?.title } : {}),
          ...(openApprovalMode ? { approvalMode: openApprovalMode } : {}),
          networkGrant: openNetworkGrant,
          ...(bareLegacyNetworkGranted ? { networkGranted: true } : {}),
        });
        const hasSessionCallbacks = Boolean(
          spec.keptRoom
          || spec.onBackgroundShellHandoff
          || spec.mcpRefused
          || spec.vaultWrite?.writer
          || spec.userSkills,
        );
        if (hasSessionCallbacks) {
          this.registerHostedSessionCallbacks(spec.sessionId, {
            ...(spec.keptRoom ? { keptRoom: spec.keptRoom } : {}),
            ...(spec.onBackgroundShellHandoff ? { onBackgroundShellHandoff: spec.onBackgroundShellHandoff } : {}),
            ...(spec.mcpRefused ? { mcpRefused: spec.mcpRefused } : {}),
            ...(spec.vaultWrite?.writer ? { vaultNoteWriter: spec.vaultWrite.writer } : {}),
            ...(spec.userSkills ? { userSkills: spec.userSkills } : {}),
          });
        }
        const openUserSkillsAllowed = spec.stagedSkills !== undefined
          ? [...spec.stagedSkills]
          : spec.userSkills
            ? spec.userSkills([])
            : undefined;
        const snap = await adapter.openSession(
          {
            sessionId: spec.sessionId,
            provider,
            ...(spec.localBackend ? { localBackend: spec.localBackend } : {}),
            cwd: spec.cwd,
            visibility: spec.visibility,
            confinement: spec.confinement,
            ...(accountIdentity ? { accountIdentity } : {}),
            ...(effectiveNativeId ? { nativeId: effectiveNativeId } : {}),
            ...(openHostTools.length > 0 ? { hostTools: openHostTools } : {}),
            ...(spec.title ? { title: spec.title } : {}),
            allowedRoots: effectiveAllowedRoots,
            ...(openProtectedRoots.length > 0 ? { protectedRoots: openProtectedRoots } : {}),
            ...(openAttachmentRoots.length > 0 ? { attachmentRoots: openAttachmentRoots } : {}),
            ...(spec.vaultRead ? { vaultRead: { path: spec.vaultRead.path } } : {}),
            ...(spec.vaultWrite
              ? {
                  vaultWrite: {
                    path: spec.vaultWrite.path,
                    ...(spec.vaultWrite.writer ? { hasWriter: true } : {}),
                  },
                }
              : {}),
            ...(spec.searchProtected && spec.searchProtected.length > 0
              ? { searchProtected: spec.searchProtected.map((p) => ({ path: p.path, what: p.what })) }
              : {}),
            ...(spec.stagedSkills !== undefined ? { stagedSkills: [...spec.stagedSkills] } : {}),
            ...(openUserSkillsAllowed !== undefined ? { userSkillsAllowed: openUserSkillsAllowed } : {}),
            ...(spec.userSkills ? { hasUserSkills: true } : {}),
            ...(spec.keptRoom ? { hasKeptRoomCallback: true } : {}),
            ...(spec.onBackgroundShellHandoff ? { hasBackgroundShellHandoff: true } : {}),
            ...(spec.mcpServers && Object.keys(spec.mcpServers).length > 0 ? { mcpServers: spec.mcpServers } : {}),
            ...(spec.mcpReadTools
              ? { mcpReadTools: Object.fromEntries(Object.entries(spec.mcpReadTools).map(([k, v]) => [k, [...v]])) }
              : {}),
            ...(spec.mcpMissing && Object.keys(spec.mcpMissing).length > 0 ? { mcpMissing: { ...spec.mcpMissing } } : {}),
            ...(spec.mcpLeftOut && spec.mcpLeftOut.length > 0 ? { mcpLeftOut: [...spec.mcpLeftOut] } : {}),
            ...(spec.mcpRefused ? { hasMcpRefused: true } : {}),
            ...(spec.toolBridge
              ? {
                  toolBridge: {
                    name: spec.toolBridge.name,
                    command: spec.toolBridge.command,
                    args: [...spec.toolBridge.args],
                    ...(spec.toolBridge.env ? { env: { ...spec.toolBridge.env } } : {}),
                    ...(spec.toolBridge.folder ? { folder: spec.toolBridge.folder } : {}),
                  },
                }
              : {}),
            ...(spec.emptyBridge
              ? {
                  emptyBridge: {
                    name: spec.emptyBridge.name,
                    command: spec.emptyBridge.command,
                    args: [...spec.emptyBridge.args],
                    ...(spec.emptyBridge.env ? { env: { ...spec.emptyBridge.env } } : {}),
                    ...(spec.emptyBridge.folder ? { folder: spec.emptyBridge.folder } : {}),
                  },
                }
              : {}),
            ...(spec.contextServer
              ? {
                  contextServer: {
                    command: spec.contextServer.command,
                    args: [...spec.contextServer.args],
                    ...(spec.contextServer.env ? { env: { ...spec.contextServer.env } } : {}),
                  },
                }
              : {}),
            ...(spec.defaultEffort ? { defaultEffort: spec.defaultEffort } : {}),
            ...(spec.transcriptRestore ? { transcriptRestore: { ...spec.transcriptRestore } } : {}),
            ...(provider === 'opencode' && spec.openCodeCheck ? { openCodeCheck: spec.openCodeCheck } : {}),
            ...(spec.config ? { config: spec.config as unknown as Record<string, unknown> } : {}),
            policyEnvelope: openPolicyEnvelope,
          },
          spec.permissions,
        );
        if (snap.nativeId) {
          this.core.identity.bindNativeId(spec.sessionId, snap.nativeId, {
            ...(effectiveHostTools ? { hostTools: effectiveHostTools } : {}),
          });
        }
        const descriptor = this.buildDescriptor(spec, provider, accountIdentity, snap.nativeId ?? effectiveNativeId, effectiveHostTools, seededDescriptor);
        const policyContext: TrackedSessionPolicyContext = {
          allowedRoots: effectiveAllowedRoots,
          protectedRoots: openProtectedRoots,
          attachmentRoots: openAttachmentRoots,
          hostTools: openHostTools,
          vaultReadRoots: openVaultReadRoots,
          vaultWriteRoots: openVaultWriteRoots,
          searchProtected: openSearchProtected,
          ...(openApprovalMode ? { approvalMode: openApprovalMode } : {}),
          networkGrant: openNetworkGrant,
        };
        const tracked: TrackedSession = {
          route: 'runtime-host',
          routeReason: 'runtime-host',
          provider,
          ...(spec.localBackend ? { localBackend: spec.localBackend } : {}),
          lifecycle: snap.lifecycle,
          visibility: snap.visibility,
          confinement: spec.confinement,
          ...(accountIdentity ? { accountIdentity } : {}),
          capabilities: snap.capabilities,
          policyContext,
          descriptor,
        };
        this.sessions.set(spec.sessionId, tracked);
        this.descriptors.set(spec.sessionId, descriptor);
        return {
          sessionId: spec.sessionId,
          provider,
          ...(spec.localBackend ? { localBackend: spec.localBackend } : {}),
          lifecycle: snap.lifecycle,
          visibility: snap.visibility,
          confinement: spec.confinement,
          ...(accountIdentity ? { accountIdentity } : {}),
          ...(snap.nativeId ? { nativeId: snap.nativeId } : {}),
          capabilities: snap.capabilities,
          route: 'runtime-host',
          ...(adoptedWarmSlotId ? { adoptedWarmSlotId } : {}),
          descriptor,
        };
      }
      // Phase 0 unavailability: fail closed unless Phase 0 local fallback is permitted and a local driver is registered.
      if (spec.route === 'runtime-host' || !this.allowPhase0LocalFallback || !this.core.registry.has(provider, spec.localBackend)) {
        throw new RuntimeHostUnavailableError(avail.reason ?? 'Supervised runtime host is unavailable.');
      }
      localRouteReason = 'runtime-host-unavailable';
      localRouteReasonDetail = sanitizeRouteDetail(
        avail.reason ?? 'Supervised runtime host is unavailable.',
        this.secretValues?.(),
      );
    } else if (spec.route === 'runtime-host' && !adapter) {
      throw new RuntimeHostUnavailableError('No ManagedRuntimeHostAdapter is configured on ProviderV3Facade.');
    }

    // Open locally via startup-validated ProviderRegistry.
    const localSession = await this.core.registry.openSession({
      ...spec,
      provider,
      ...(accountIdentity ? { accountIdentity } : {}),
      ...(effectiveNativeId ? { nativeId: effectiveNativeId } : {}),
      ...(effectiveHostTools ? { hostTools: effectiveHostTools } : {}),
    });
    if (localSession.nativeId) {
      this.core.identity.bindNativeId(spec.sessionId, localSession.nativeId, {
        ...(effectiveHostTools ? { hostTools: effectiveHostTools } : {}),
      });
    }
    const descriptor = this.buildDescriptor(spec, provider, accountIdentity, localSession.nativeId ?? effectiveNativeId, effectiveHostTools, seededDescriptor);
    const tracked: TrackedSession = {
      route: 'local-driver',
      ...(wantedRuntimeHost ? { inProcessFallback: true } : {}),
      routeReason: localRouteReason,
      ...(localRouteReasonDetail ? { routeReasonDetail: localRouteReasonDetail } : {}),
      provider,
      ...(spec.localBackend ? { localBackend: spec.localBackend } : {}),
      lifecycle: localSession.lifecycle,
      visibility: localSession.visibility,
      confinement: spec.confinement,
      ...(accountIdentity ? { accountIdentity } : {}),
      capabilities: localSession.capabilities,
      ...(openNetworkGrant.mode === 'managed-turn' ? { localNetworkGrant: openNetworkGrant } : {}),
      localSession,
      descriptor,
    };
    this.sessions.set(spec.sessionId, tracked);
    this.descriptors.set(spec.sessionId, descriptor);

    return {
      sessionId: spec.sessionId,
      provider,
      ...(spec.localBackend ? { localBackend: spec.localBackend } : {}),
      lifecycle: localSession.lifecycle,
      visibility: localSession.visibility,
      confinement: spec.confinement,
      ...(accountIdentity ? { accountIdentity } : {}),
      ...(localSession.nativeId ? { nativeId: localSession.nativeId } : {}),
      capabilities: localSession.capabilities,
      route: 'local-driver',
      ...(adoptedWarmSlotId ? { adoptedWarmSlotId } : {}),
      descriptor,
    };
  }

  /**
   * Dispatches a turn through `SendLedger` with strict Phase 0 / Phase 1 non-duplication,
   * PauseDrain held-message queueing (v1 `PauseGate` semantics), Watcher outside-source `show_question`
   * exclusion, zero-timeout controls, diagnostic scrubbing, and Carry On `TurnSignal` evaluation.
   */
  async sendTurn(request: FacadeSendTurnRequest): Promise<FacadeTurnResult> {
    const tracked = this.sessions.get(request.sessionId);
    if (!tracked) {
      throw Object.assign(
        new Error(`Session '${request.sessionId}' is not open in ProviderV3Facade; call openOrResume() first.`),
        { code: 'SESSION_NOT_OPEN' },
      );
    }

    const network = tracked.policyContext?.networkGrant;
    const authorizedOperation = network?.mode === 'managed-turn' ? network.operationId : tracked.localNetworkGrant?.operationId;
    if (authorizedOperation && authorizedOperation !== request.operationId) {
      throw Object.assign(new Error('The previous network grant does not cover this message. Reopen with its current permissions.'),
        { code: 'RUNTIME_HOST_POLICY_INCOMPLETE', noRuntimeEffects: true });
    }
    const provider = assertProviderId(tracked.provider, 'turn provider');

    const dispatchCheck = this.core.pause.canDispatch();
    if (!dispatchCheck.allowed) {
      // Fault A: When bound to ManagedSessions (`externalPauseAuthority: true`), the app's own held-message
      // record is the sole source of truth — never persist or replay duplicate held turns inside V3.
      if (this._externalPauseAuthority) {
        throw Object.assign(
          new Error(dispatchCheck.reason ?? 'Dispatch blocked while paused; held by external pause authority.'),
          { code: 'PAUSED', noRuntimeEffects: true },
        );
      }
      // Standalone mode: enqueue message while paused (persisted on disk) and dispatch FIFO on resume.
      this.core.pause.enqueueHeld({
        operationId: request.operationId,
        orderingScope: request.orderingScope,
        sessionId: request.sessionId,
        fencingEpoch: request.fencingEpoch,
        text: request.text,
        ...(request.source ? { source: request.source } : {}),
        ...(request.attachmentPaths ? { attachmentPaths: [...request.attachmentPaths] } : {}),
        ...(request.attachmentImages ? { attachmentImages: [...request.attachmentImages] } : {}),
        ...(request.hostToolNames ? { hostToolNames: [...request.hostToolNames] } : {}),
        ...(request.visibility ? { visibility: request.visibility } : {}),
        ...(request.timeoutMs !== undefined ? { timeoutMs: request.timeoutMs } : {}),
        ...(request.metadata ? { metadata: request.metadata } : {}),
        ...(dispatchCheck.reason ? { reason: dispatchCheck.reason } : {}),
      });
      return new Promise<FacadeTurnResult>((resolve, reject) => {
        this.heldWaiters.set(request.operationId, { request, resolve, reject });
      });
    }

    const source: TurnSourceOrigin = request.source ?? 'user';

    // Watcher outside-source exclusion: strip `show_question` so outside wakes can never open interactive question cards.
    const rawHostTools = request.hostToolNames ?? tracked.descriptor.binding.hostTools ?? [];
    const allowedHostTools: string[] = [];
    const excludedHostTools: string[] = [];
    for (const toolName of rawHostTools) {
      if (this.core.cards.canOfferInteractiveTool(toolName, source)) {
        allowedHostTools.push(toolName);
      } else {
        excludedHostTools.push(toolName);
      }
    }

    // Clear prior limit finding once a newer send starts (service.ts limitOf invariant).
    this.limitsBySession.delete(request.sessionId);

    // Enforce stale fencingEpoch and quarantined ordering scopes BEFORE recording new Phase 0 intent.
    const activeEpoch = this.core.ledger.activeEpoch(request.orderingScope);
    if (activeEpoch !== undefined && request.fencingEpoch < activeEpoch) {
      throw Object.assign(
        new Error(`Rejected stale fencingEpoch ${request.fencingEpoch} for scope '${request.orderingScope}' (active epoch is ${activeEpoch}).`),
        { code: 'STALE_FENCING_EPOCH', noRuntimeEffects: true },
      );
    }
    if (tracked.route === 'runtime-host' && this.runtimeHostAdapter?.isScopeQuarantined?.(request.orderingScope)) {
      throw Object.assign(
        new Error(
          'The previous turn is still being checked. If the hold remains, review the runtime in System. Nothing was sent.',
        ),
        { code: 'SCOPE_FENCE_QUARANTINED', noRuntimeEffects: true },
      );
    }

    // Phase 0: record intent BEFORE any dispatch or submission (enforces idempotency, epoch fencing, and unresolved-unknown block).
    const intentEntry = this.core.ledger.recordIntent({
      operationId: request.operationId,
      orderingScope: request.orderingScope,
      sessionId: request.sessionId,
      provider,
      fencingEpoch: request.fencingEpoch,
      text: request.text,
    });
    this.knownOperationIds.add(request.operationId);
    if (intentEntry.phase === 'terminal' && intentEntry.status !== 'failed_before_submit') {
      throw Object.assign(
        new Error(`Operation '${request.operationId}' already settled in SendLedger (${intentEntry.status}).`),
        { code: 'OPERATION_TERMINAL' },
      );
    }

    const turn = tracked.route === 'runtime-host'
      ? await this.dispatchViaRuntimeHost(tracked, request, source, allowedHostTools, excludedHostTools)
      : await this.dispatchViaLocalDriver(tracked, request, source, allowedHostTools, excludedHostTools);
    // A settled OpenCode failure can have ended the private server. Retain the native binding, but
    // ensure the next explicit send reopens it instead of reusing a dead transport. Never replay here.
    if (tracked.provider === 'opencode' && tracked.confinement !== 'trusted' && this.sessions.get(request.sessionId) === tracked
        && turn.result.operationId === request.operationId && turn.result.state === 'failed'
        && turn.result.executionEnded && turn.result.resourceState === 'resources_released') {
      await this.closeSession(request.sessionId, 'OpenCode turn failed and released its resources');
    }
    return turn;
  }

  private registerControl(
    request: ProviderControlRequest, sessionId: string, operationId: string,
    resolve: (response: ProviderControlResponse) => Promise<{ readonly accepted: boolean; readonly state: 'sent' | 'resolved' }>,
    report: (event: ProviderTurnEvent) => void,
  ): boolean {
    try {
      assertControlScope(request, sessionId, operationId);
      this.core.cards.openControl(request, resolve);
      return true;
    } catch (error) {
      report({ kind: 'diagnostic', level: 'error', text: error instanceof Error ? this.sanitize(error.message) : 'Could not open this request.' });
      // A different turn has its own callback. Refuse only that new turn's request.
      // A duplicate on the same turn must never send a decision to the original.
      const original = this.core.cards.getControl(request.requestId)?.request;
      if (original && request.sessionId === sessionId && request.operationId === operationId
        && (original.sessionId !== sessionId || original.operationId !== operationId)) {
        const decision = request.decisions.find((d) => d === 'cancel' || d === 'deny');
        if (decision) void resolve({ sessionId, operationId, requestId: request.requestId, decision }).catch(() => undefined);
      }
      return false;
    }
  }

  private async dispatchViaRuntimeHost(
    tracked: TrackedSession,
    request: FacadeSendTurnRequest,
    source: TurnSourceOrigin,
    allowedHostTools: readonly string[],
    excludedHostTools: readonly string[],
  ): Promise<FacadeTurnResult> {
    const adapter = this.runtimeHostAdapter;
    if (!adapter || !adapter.availability().available) {
      const reason = adapter?.availability().reason ?? 'Supervised runtime host is unavailable.';
      // Phase 0 ONLY: before submission has begun, fallback is permitted if allowed & local driver exists.
      this.core.ledger.assertFallbackAllowed(request.operationId);
      if (this.allowPhase0LocalFallback && this.core.registry.has(tracked.provider, tracked.localBackend)) {
        const localSession = await this.core.registry.openSession({
          sessionId: request.sessionId,
          provider: tracked.provider,
          localBackend: tracked.localBackend,
          cwd: tracked.descriptor.cwd,
          visibility: tracked.visibility,
          confinement: tracked.confinement,
          accountIdentity: tracked.accountIdentity,
          nativeId: this.core.identity.get(request.sessionId).nativeId,
          hostTools: allowedHostTools,
          title: tracked.descriptor.title,
        });
        const localTracked: TrackedSession = {
          ...tracked,
          route: 'local-driver',
          inProcessFallback: true,
          routeReason: 'phase0-host-unavailable',
          routeReasonDetail: sanitizeRouteDetail(reason, this.secretValues?.()),
          localSession,
        };
        this.sessions.set(request.sessionId, localTracked);
        return this.dispatchViaLocalDriver(localTracked, request, source, allowedHostTools, excludedHostTools);
      }
      this.core.ledger.markPhase0Failed(request.operationId, this.sanitize(reason));
      throw new RuntimeHostUnavailableError(reason);
    }

    const unsupportedTurnFields = listUnsupportedRuntimeHostTurnFields(request);
    if (unsupportedTurnFields.length > 0) {
      const err = runtimeHostUnsupportedCapabilityError(`turn '${request.operationId}'`, unsupportedTurnFields);
      if (this.core.ledger.get(request.operationId)?.phase === 'phase0_intent') {
        this.core.ledger.markPhase0Failed(request.operationId, this.sanitize(err.message));
      }
      throw err;
    }

    const events: ProviderTurnEvent[] = [];
    const forwardResolution = (evt: { requestId: string; decision?: ProviderControlResponse['decision']; receipt?: string }) => {
      if (!evt.decision) return;
      const resolved: ProviderTurnEvent = {
        kind: 'control_resolved', requestId: evt.requestId, decision: evt.decision,
        ...(evt.receipt !== undefined ? { receipt: evt.receipt } : {}),
      };
      events.push(resolved);
      request.onEvent?.(resolved);
    };
    let latestSignal: TurnSignal | undefined;
    const sameLedger = adapter.ledger === this.core.ledger;

    // Construct the signed tamper-evident C1 policy envelope BEFORE entering Phase 1 so invalid/incomplete
    // policy inputs fail closed pre-execution with `noRuntimeEffects: true`.
    const watcherOutsideSource = !this.core.cards.canOfferInteractiveTool('show_question', source);
    let turnPolicyEnvelope: RuntimeHostPolicyEnvelope;
    try {
      const rawReq = request as unknown as Record<string, unknown>;
      const basePolicy = tracked.policyContext;
      const turnAllowedRoots = basePolicy && basePolicy.allowedRoots.length > 0 ? basePolicy.allowedRoots : [tracked.descriptor.cwd];
      const turnProtectedRoots = mergeUniqueStrings(basePolicy?.protectedRoots, request.permissions?.protectedRoots);
      const turnAttachmentRoots = mergeUniqueStrings(basePolicy?.attachmentRoots, tracked.descriptor.attachmentRoots);
      const turnVaultReadRoots = basePolicy?.vaultReadRoots ?? [];
      const turnVaultWriteRoots = request.vaultWrite?.path
        ? [request.vaultWrite.path]
        : (basePolicy?.vaultWriteRoots ?? []);
      const turnApprovalMode = request.permissions?.approvals ?? basePolicy?.approvalMode;
      const { networkGrant: turnNetworkGrant, bareLegacyNetworkGranted } = resolveNetworkGrantForPolicyEnvelope({
        explicitGrant: request.runtimeNetworkGrant,
        permissions: request.permissions,
        inheritedGrant: basePolicy?.networkGrant,
        rawLegacyFlag: rawReq.networkGranted,
      });
      turnPolicyEnvelope = request.policyEnvelope ?? buildRuntimeHostPolicyEnvelope({
        provider: tracked.provider,
        confinement: tracked.confinement,
        cwd: tracked.descriptor.cwd,
        allowedRoots: turnAllowedRoots,
        protectedRoots: turnProtectedRoots,
        attachmentRoots: turnAttachmentRoots,
        hostTools: [...allowedHostTools],
        vaultReadRoots: turnVaultReadRoots,
        vaultWriteRoots: turnVaultWriteRoots,
        searchProtected: basePolicy?.searchProtected ?? false,
        visibility: request.visibility ?? tracked.visibility,
        watcherOutsideSource,
        ...(tracked.accountIdentity ? { accountIdentity: tracked.accountIdentity } : {}),
        ...(tracked.descriptor.title ? { title: tracked.descriptor.title } : {}),
        ...(turnApprovalMode ? { approvalMode: turnApprovalMode } : {}),
        networkGrant: turnNetworkGrant,
        ...(bareLegacyNetworkGranted ? { networkGranted: true } : {}),
        perTurn: {
          hasContextPack: Boolean(request.context),
          imageCount: (request.images?.length ?? 0) + (request.attachmentImages?.length ?? 0),
          ...(request.defaultEffort ? { defaultEffort: request.defaultEffort } : {}),
          ...(request.stagedSkills && request.stagedSkills.length > 0 ? { stagedSkillNames: [...request.stagedSkills] } : {}),
        },
      });
    } catch (policyErr) {
      const errMsg = this.sanitize(policyErr instanceof Error ? policyErr.message : String(policyErr));
      if (this.core.ledger.get(request.operationId)?.phase !== 'terminal') {
        this.core.ledger.settleTerminal(request.operationId, {
          status: 'failed',
          executionEnded: true,
          resourceState: 'resources_released',
          autoResend: false,
          error: errMsg,
        });
      }
      throw policyErr;
    }

    // Synchronous Phase 0 -> Phase 1 gate BEFORE IPC dispatch (unless adapter shares our exact SendLedger).
    if (!sameLedger) {
      this.core.ledger.beginSubmission(request.operationId, `host:${request.sessionId}:e${request.fencingEpoch}`);
    }
    this.core.identity.markTurnSubmitted(request.sessionId);
    this.routingTurnsStarted += 1;
    if (!this.observedHostedOperations.has(request.operationId)) {
      this.observedHostedOperations.add(request.operationId);
      this.hostedTurnsStarted += 1;
    }
    this.providerStats(tracked.provider).turnsStarted += 1;
    appendRouteAuditLog({
      ts: new Date().toISOString(),
      provider: tracked.localBackend ? `${tracked.provider}:${tracked.localBackend}` : tracked.provider,
      op: 'sendTurn',
      sessionId: request.sessionId,
      handledBy: 'provider-v3',
    });

    const callerHostToolHandler = request.hostToolHandler ?? request.onHostToolCall;
    const wrappedHostToolHandler: HostToolCallbackHandler | undefined = callerHostToolHandler
      ? async (call) => {
          if (!this.core.cards.canOfferInteractiveTool(call.toolName, source)) {
            return {
              callId: call.callId,
              success: false,
              text: `Tool '${call.toolName}' is excluded for Watcher outside source '${source}'.`,
            };
          }
          return callerHostToolHandler(call);
        }
      : undefined;

    let handle: ManagedRuntimeTurnHandle | undefined;
    const report = (evt: ProviderTurnEvent) => {
      events.push(evt);
      request.onEvent?.(evt);
    };
    const registerHosted = (control: ProviderControlRequest) => {
      const opened = this.registerControl(control, request.sessionId, request.operationId, async (resp) => {
        const target = handle ?? adapter.getHandle?.(request.operationId);
        if (!target) throw Object.assign(new Error('Active runtime-host turn handle unavailable for control response.'), { code: 'TURN_NOT_ACTIVE' });
        return target.respondControl(resp);
      }, report);
      if (!opened) return;
      request.onControlRequest?.(control);
      report({ kind: 'control_request', request: control });
    };
    let unregisterPause: (() => void) | undefined;
    const bindActiveHandle = (nextHandle: ManagedRuntimeTurnHandle) => {
      if (handle) return;
      handle = nextHandle;
      const activeEntry: ActiveTurnEntry = {
        operationId: request.operationId,
        sessionId: request.sessionId,
        route: 'runtime-host',
        cooperativeStop: tracked.capabilities.cooperativeStop,
        hostHandle: nextHandle,
      };
      this.activeTurns.set(request.operationId, activeEntry);
      unregisterPause = this.core.pause.registerActive({
        operationId: request.operationId,
        sessionId: request.sessionId,
        cooperativeStop: tracked.capabilities.cooperativeStop,
        cancel: async (opts) => {
          if (nextHandle.cancel) {
            return nextHandle.cancel({ cooperative: opts.cooperative, reason: opts.reason });
          }
          const stopped = await nextHandle.stop(opts.reason);
          return {
            cancelled: stopped.stopped,
            cooperative: false,
            executionEnded: stopped.executionEnded,
            resourcesReleased: stopped.resourcesReleased,
          };
        },
      });
    };

    if (request.vaultWrite?.writer || request.userSkills) {
      this.registerHostedSessionCallbacks(request.sessionId, {
        ...(request.vaultWrite?.writer ? { vaultNoteWriter: request.vaultWrite.writer } : {}),
        ...(request.userSkills ? { userSkills: request.userSkills } : {}),
      });
    }
    const turnUserSkillsAllowed = request.stagedSkills !== undefined
      ? [...request.stagedSkills]
      : request.userSkills
        ? request.userSkills([])
        : undefined;

    try {
      const returnedHandle = await adapter.dispatchSessionTurn(
        {
          operationId: request.operationId,
          orderingScope: request.orderingScope,
          sessionId: request.sessionId,
          provider: tracked.provider,
          ...(tracked.localBackend ? { localBackend: tracked.localBackend } : {}),
          cwd: tracked.descriptor.cwd,
          fencingEpoch: request.fencingEpoch,
          text: request.text,
          ...(request.context ? { context: request.context as unknown as Record<string, unknown> } : {}),
          ...(request.images && request.images.length > 0 ? { images: [...request.images] } : {}),
          ...(request.attachmentPaths ? { attachmentPaths: request.attachmentPaths } : {}),
          ...(request.attachmentImages ? { attachmentImages: request.attachmentImages } : {}),
          ...(request.attachmentImagesLeft && request.attachmentImagesLeft.length > 0
            ? { attachmentImagesLeft: request.attachmentImagesLeft.map((i) => ({ name: i.name, bytes: i.bytes, reason: i.reason })) }
            : {}),
          ...(request.defaultEffort ? { defaultEffort: request.defaultEffort } : {}),
          ...(request.vaultWrite
            ? {
                vaultWrite: {
                  path: request.vaultWrite.path,
                  ...(request.vaultWrite.writer ? { hasWriter: true } : {}),
                },
              }
            : {}),
          ...(request.stagedSkills !== undefined ? { stagedSkills: [...request.stagedSkills] } : {}),
          ...(turnUserSkillsAllowed !== undefined ? { userSkillsAllowed: turnUserSkillsAllowed } : {}),
          ...(request.userSkills ? { hasUserSkills: true } : {}),
          ...(allowedHostTools.length > 0 ? { hostToolNames: allowedHostTools } : {}),
          ...(request.visibility ? { visibility: request.visibility } : {}),
          ...(request.timeoutMs ? { timeoutMs: request.timeoutMs } : {}),
          ...(request.metadata ? { metadata: request.metadata } : {}),
          policyEnvelope: turnPolicyEnvelope,
        },
        {
          permissions: request.permissions,
          ...(wrappedHostToolHandler ? { hostToolHandler: wrappedHostToolHandler } : {}),
          onHandle: bindActiveHandle,
          callbacks: {
            ...(request.onJournalSeq ? { onJournalSeq: request.onJournalSeq } : {}),
            onDiagnostic: (text, level) => report({ kind: 'diagnostic', text: this.sanitize(text), level }),
            onText: (text) => {
              const evt: ProviderTurnEvent = { kind: 'text', text };
              events.push(evt);
              request.onEvent?.(evt);
            },
            onAcknowledged: (nativeTurnId) => {
              const entry = this.core.ledger.get(request.operationId);
              if (entry && entry.phase === 'phase1_submitted') {
                this.core.ledger.markAcknowledged(request.operationId, nativeTurnId);
              }
              this.core.identity.markTurnCommitted(request.sessionId, 'acknowledged', nativeTurnId);
              request.onAcknowledged?.(nativeTurnId);
            },
            onIdentified: (nativeId, provenance) => {
              const nextIdentity = this.core.identity.bindNativeId(request.sessionId, nativeId, provenance);
              tracked.descriptor = {
                ...tracked.descriptor,
                binding: {
                  ...tracked.descriptor.binding,
                  nativeId: nextIdentity.nativeId,
                  ...(nextIdentity.hostTools ? { hostTools: [...nextIdentity.hostTools] } : {}),
                  ...(nextIdentity.parentThreadId ? { parentThreadId: nextIdentity.parentThreadId } : {}),
                  ...(nextIdentity.forkedFromId ? { forkedFromId: nextIdentity.forkedFromId } : {}),
                },
                updatedAt: new Date().toISOString(),
              };
              this.descriptors.set(request.sessionId, tracked.descriptor);
              request.onIdentified?.(nativeId, provenance);
            },
            onTurnTool: (toolEvt) => {
              const evt: ProviderTurnEvent = {
                kind: 'tool',
                phase: toolEvt.phase,
                callId: toolEvt.callId,
                tool: toolEvt.tool,
                ...(toolEvt.args !== undefined ? { args: toolEvt.args } : {}),
                ...(toolEvt.success !== undefined ? { success: toolEvt.success } : {}),
                ...(toolEvt.text !== undefined ? { text: toolEvt.text } : {}),
              };
              events.push(evt);
              request.onEvent?.(evt);
            },
            onLimitSignal: (signal) => {
              latestSignal = signal;
              const evt: ProviderTurnEvent = { kind: 'limit_signal', signal };
              events.push(evt);
              request.onEvent?.(evt);
            },
            onUsage: (usage) => {
              const evt: ProviderTurnEvent = { kind: 'usage', ...usage };
              events.push(evt);
              request.onEvent?.(evt);
            },
            onApproval: (evt) => {
              if (evt.kind === 'approval_request' && evt.request) {
                registerHosted(evt.request);
              } else if (evt.kind === 'approval_resolved') {
                forwardResolution(evt);
              }
            },
            onInput: (evt) => {
              if (evt.kind === 'input_request' && evt.request) {
                if (!this.core.cards.canOfferInteractiveTool('show_question', source)) {
                  const target = handle ?? adapter.getHandle?.(request.operationId);
                  void target?.respondControl({
                    sessionId: request.sessionId, operationId: request.operationId,
                    requestId: evt.request.requestId,
                    decision: 'cancel',
                    detail: `Excluded for Watcher outside source '${source}'.`,
                  }).catch(() => undefined);
                  return;
                }
                registerHosted(evt.request);
              } else if (evt.kind === 'input_resolved') {
                forwardResolution(evt);
              }
            },
            onNiiCard: (card) => {
              if (card.componentType === 'question' && !this.core.cards.canOfferInteractiveTool('show_question', source)) {
                return;
              }
              this.core.cards.upsertCard({
                cardId: card.componentId,
                sessionId: request.sessionId,
                operationId: request.operationId,
                cardType: card.componentType,
                rev: card.rev,
                state: card.state,
                title: card.title,
                body: stripUntrustedSyntheticKeys(card.body),
              });
              const turnEvt: ProviderTurnEvent = {
                kind: 'card',
                cardId: card.componentId,
                cardType: card.componentType,
                rev: card.rev,
                state: card.state,
                title: card.title,
                body: stripUntrustedSyntheticKeys(card.body),
              };
              events.push(turnEvt);
              request.onEvent?.(turnEvt);
            },
          },
        },
      );
      bindActiveHandle(returnedHandle);
    } catch (err) {
      unregisterPause?.();
      unregisterPause = undefined;
      this.activeTurns.delete(request.operationId);
      this.core.cards.cancelForTurn(request.operationId, 'dispatch_failed', request.sessionId);
      const errObj = err as Error & { code?: string; noRuntimeEffects?: boolean };
      const code = errObj.code;
      const errMsg = this.sanitize(err instanceof Error ? err.message : String(err));
      const confirmedPreWrite = errObj.noRuntimeEffects === true || (code !== undefined && PRE_EXECUTION_REJECTION_CODES.has(code));
      if (!sameLedger && this.core.ledger.get(request.operationId)?.phase !== 'terminal') {
        if (confirmedPreWrite) {
          this.core.ledger.settleTerminal(request.operationId, {
            status: 'failed',
            executionEnded: true,
            resourceState: 'resources_released',
            autoResend: false,
            error: errMsg,
          });
        } else {
          // Honest post-write outcome (B3): any failure after submission began MUST settle as `unknown` (`executionEnded: false`), NEVER `failed` and NEVER auto-resend.
          this.core.ledger.settleTerminal(request.operationId, {
            status: 'unknown',
            executionEnded: false,
            resourceState: 'release_unconfirmed',
            autoResend: false,
            error: errMsg,
          });
          this.core.identity.markTurnCommitted(request.sessionId, 'unknown');
        }
      }
      throw err;
    }

    try {
      const hostResult = await handle!.result;
      // Publish the result with the live writer already known to the synchronous composer and send gates.
      if (tracked.provider === 'claude') await this.refreshClaudeWriter(request.sessionId);
      const turnState: ProviderTurnResult['state'] =
        hostResult.resultState === 'succeeded'
          ? 'finished'
          : hostResult.resultState === 'cancelled'
            ? 'interrupted'
            : hostResult.resultState === 'uncertain'
              ? 'unknown'
              : 'failed';
      const sanitizedError = hostResult.error ? this.sanitize(hostResult.error) : undefined;
      const providerResult: ProviderTurnResult = {
        operationId: request.operationId,
        state: turnState,
        text: hostResult.stdout,
        ...(sanitizedError ? { error: sanitizedError } : {}),
        ...(latestSignal ? { signal: latestSignal } : {}),
        executionEnded: hostResult.executionState === 'execution_ended',
        resourceState: hostResult.resourceState,
        ...(hostResult.inputNotSubmitted === true && hostResult.operationId === request.operationId
          && turnState === 'interrupted' ? { inputNotSubmitted: true as const } : {}),
      };
      const ledgerStatus =
        turnState === 'finished'
          ? 'completed'
          : turnState === 'interrupted'
            ? 'cancelled'
            : turnState === 'unknown'
              ? 'unknown'
              : 'failed';
      if (this.core.ledger.get(request.operationId)?.phase !== 'terminal') {
        this.core.ledger.settleTerminal(request.operationId, {
          status: ledgerStatus,
          executionEnded: providerResult.executionEnded,
          resourceState: providerResult.resourceState,
          autoResend: false,
          ...(sanitizedError ? { error: sanitizedError } : {}),
          ...(latestSignal ? { signal: latestSignal } : {}),
        });
      }
      if (turnState === 'finished') {
        this.core.identity.markTurnCommitted(request.sessionId, 'acknowledged');
      } else if (turnState === 'unknown') {
        this.core.identity.markTurnCommitted(request.sessionId, 'unknown');
      }
      this.routingTurnsCompleted += 1;
      this.providerStats(tracked.provider).turnsCompleted += 1;
      const limitFinding = this.evaluateCarryOn(tracked, request.sessionId, providerResult);
      return {
        operationId: request.operationId,
        sessionId: request.sessionId,
        route: 'runtime-host',
        result: providerResult,
        ledgerEntry: this.core.ledger.get(request.operationId)!,
        ...(limitFinding ? { limitFinding } : {}),
        events,
        excludedHostTools,
      };
    } finally {
      unregisterPause?.();
      this.activeTurns.delete(request.operationId);
      this.core.cards.cancelForTurn(request.operationId, 'turn_ended', request.sessionId);
    }
  }

  private async dispatchViaLocalDriver(
    tracked: TrackedSession,
    request: FacadeSendTurnRequest,
    source: TurnSourceOrigin,
    allowedHostTools: readonly string[],
    excludedHostTools: readonly string[],
  ): Promise<FacadeTurnResult> {
    const localSession = tracked.localSession;
    if (!localSession) {
      this.core.ledger.markPhase0Failed(request.operationId, 'Local provider session handle is missing.');
      throw Object.assign(new Error(`Local provider session '${request.sessionId}' is unavailable.`), { code: 'SESSION_NOT_OPEN' });
    }

    const generation = `local:${request.sessionId}:e${request.fencingEpoch}:${crypto.randomUUID().slice(0, 8)}`;
    // Synchronous Phase 0 -> Phase 1 authority gate immediately before submission.
    this.core.ledger.beginSubmission(request.operationId, generation);
    this.core.identity.markTurnSubmitted(request.sessionId);
    this.routingTurnsStarted += 1;
    this.providerStats(tracked.provider).turnsStarted += 1;
    appendRouteAuditLog({
      ts: new Date().toISOString(),
      provider: tracked.localBackend ? `${tracked.provider}:${tracked.localBackend}` : tracked.provider,
      op: 'sendTurn',
      sessionId: request.sessionId,
      handledBy: 'provider-v3',
    });

    const events: ProviderTurnEvent[] = [];
    let latestSignal: TurnSignal | undefined;
    const allowedToolSet = new Set<string>(allowedHostTools);

    const activeEntry: ActiveTurnEntry = {
      operationId: request.operationId,
      sessionId: request.sessionId,
      route: 'local-driver',
      cooperativeStop: tracked.capabilities.cooperativeStop,
      localSession,
    };
    this.activeTurns.set(request.operationId, activeEntry);

    const unregisterPause = this.core.pause.registerActive({
      operationId: request.operationId,
      sessionId: request.sessionId,
      cooperativeStop: tracked.capabilities.cooperativeStop,
      cancel: async (opts) => localSession.cancelTurn(request.operationId, { cooperative: opts.cooperative, reason: opts.reason }),
    });

    const turnInput: ProviderTurnInput = {
      operationId: request.operationId,
      orderingScope: request.orderingScope,
      fencingEpoch: request.fencingEpoch,
      text: request.text,
      ...(request.context ? { context: request.context } : {}),
      ...(request.images ? { images: request.images } : {}),
      ...(request.defaultEffort !== undefined ? { defaultEffort: request.defaultEffort } : {}),
      ...(request.userSkills ? { userSkills: request.userSkills } : {}),
      ...(request.stagedSkills ? { stagedSkills: request.stagedSkills } : {}),
      ...(request.attachmentPaths ? { attachmentPaths: request.attachmentPaths } : {}),
      ...(request.attachmentImages ? { attachmentImages: request.attachmentImages } : {}),
      ...(request.attachmentImagesLeft ? { attachmentImagesLeft: request.attachmentImagesLeft } : {}),
      ...(request.vaultWrite ? { vaultWrite: request.vaultWrite } : {}),
      ...(allowedHostTools.length > 0 ? { hostToolNames: allowedHostTools } : {}),
      ...(request.visibility ? { visibility: request.visibility } : {}),
      ...(request.timeoutMs ? { timeoutMs: request.timeoutMs } : {}),
      ...(request.metadata ? { metadata: request.metadata } : {}),
    };

    try {
      const rawResult = await localSession.dispatchTurn(turnInput, {
        emit: (rawEvt) => {
          // requestControl registers the callback before showing the card.
          if (rawEvt.kind === 'control_request') return;
          if (rawEvt.kind === 'diagnostic') {
            const sanitizedEvt: ProviderTurnEvent = {
              ...rawEvt,
              text: this.sanitize(rawEvt.text),
            };
            events.push(sanitizedEvt);
            request.onEvent?.(sanitizedEvt);
            return;
          }
          if (rawEvt.kind === 'compacted') {
            tracked.descriptor = { ...tracked.descriptor, compactedAt: rawEvt.at, updatedAt: new Date().toISOString() };
            this.descriptors.set(request.sessionId, tracked.descriptor);
          } else if (rawEvt.kind === 'limit_signal') {
            latestSignal = rawEvt.signal;
          } else if (rawEvt.kind === 'card') {
            if (rawEvt.cardType === 'question' && !this.core.cards.canOfferInteractiveTool('show_question', source)) {
              return;
            }
            const cleanBody = stripUntrustedSyntheticKeys(rawEvt.body);
            this.core.cards.upsertCard({
              cardId: rawEvt.cardId,
              sessionId: request.sessionId,
              operationId: request.operationId,
              cardType: rawEvt.cardType,
              rev: rawEvt.rev,
              state: rawEvt.state,
              title: rawEvt.title,
              body: cleanBody,
            });
            const cleanedCardEvt: ProviderTurnEvent = { ...rawEvt, body: cleanBody };
            events.push(cleanedCardEvt);
            request.onEvent?.(cleanedCardEvt);
            return;
          }
          events.push(rawEvt);
          request.onEvent?.(rawEvt);
        },
        acknowledged: (nativeTurnId) => {
          const entry = this.core.ledger.get(request.operationId);
          if (entry && entry.phase === 'phase1_submitted') {
            this.core.ledger.markAcknowledged(request.operationId, nativeTurnId);
          }
          this.core.identity.markTurnCommitted(request.sessionId, 'acknowledged', nativeTurnId);
          request.onAcknowledged?.(nativeTurnId);
        },
        identified: (nativeId, provenance) => {
          const nextIdentity = this.core.identity.bindNativeId(request.sessionId, nativeId, provenance);
          tracked.descriptor = {
            ...tracked.descriptor,
            binding: {
              ...tracked.descriptor.binding,
              nativeId: nextIdentity.nativeId,
              ...(nextIdentity.hostTools ? { hostTools: [...nextIdentity.hostTools] } : {}),
              ...(nextIdentity.parentThreadId ? { parentThreadId: nextIdentity.parentThreadId } : {}),
              ...(nextIdentity.forkedFromId ? { forkedFromId: nextIdentity.forkedFromId } : {}),
            },
            updatedAt: new Date().toISOString(),
          };
          this.descriptors.set(request.sessionId, tracked.descriptor);
          request.onIdentified?.(nativeId, provenance);
        },
        requestControl: (controlReq, resolve) => {
          if (controlReq.kind === 'question' && !this.core.cards.canOfferInteractiveTool('show_question', source)) {
            void resolve({
              sessionId: request.sessionId, operationId: request.operationId,
              requestId: controlReq.requestId,
              decision: 'cancel',
              detail: `Interactive question excluded for Watcher outside source '${source}'.`,
            }).catch(() => undefined);
            return;
          }
          // Pending approvals and questions have ZERO app-imposed timeout.
          if (!this.registerControl(controlReq, request.sessionId, request.operationId, resolve, (event) => {
            events.push(event);
            request.onEvent?.(event);
          })) return;
          const ctrlEvt: ProviderTurnEvent = { kind: 'control_request', request: controlReq };
          events.push(ctrlEvt);
          request.onControlRequest?.(controlReq);
          request.onEvent?.(ctrlEvt);
        },
        invokeHostTool: async (call: Omit<ProviderHostToolCall, 'operationId' | 'sessionId'>): Promise<ProviderHostToolResult> => {
          if (!this.core.cards.canOfferInteractiveTool(call.toolName, source)) {
            return {
              callId: call.callId,
              success: false,
              text: `Tool '${call.toolName}' is excluded for Watcher outside source '${source}'.`,
            };
          }
          if (allowedToolSet.size > 0 && !allowedToolSet.has(call.toolName)) {
            return {
              callId: call.callId,
              success: false,
              text: `Host tool '${call.toolName}' is not allowlisted for this turn.`,
            };
          }
          if (!request.hostToolHandler) {
            return {
              callId: call.callId,
              success: false,
              text: `No hostToolHandler registered for '${call.toolName}'.`,
            };
          }
          const res = await request.hostToolHandler({
            ...call,
            operationId: request.operationId,
            sessionId: request.sessionId,
          });
          return {
            callId: call.callId,
            success: res.success,
            text: res.text,
            ...(res.pictures ? { pictures: res.pictures } : {}),
          };
        },
      });

      const effectiveSignal = rawResult.signal ?? latestSignal;
      const sanitizedError = rawResult.error ? this.sanitize(rawResult.error) : undefined;
      const result: ProviderTurnResult = {
        ...rawResult,
        ...(sanitizedError !== undefined ? { error: sanitizedError } : {}),
        ...(effectiveSignal ? { signal: effectiveSignal } : {}),
      };

      const ledgerStatus =
        result.state === 'finished'
          ? 'completed'
          : result.state === 'interrupted'
            ? 'cancelled'
            : result.state === 'unknown'
              ? 'unknown'
              : 'failed';

      if (this.core.ledger.get(request.operationId)?.phase !== 'terminal') {
        this.core.ledger.settleTerminal(request.operationId, {
          status: ledgerStatus,
          executionEnded: result.executionEnded,
          resourceState: result.resourceState,
          ...(result.nativeTurnId ? { nativeTurnId: result.nativeTurnId } : {}),
          ...(sanitizedError !== undefined ? { error: sanitizedError } : {}),
          ...(effectiveSignal ? { signal: effectiveSignal } : {}),
        });
      }

      if (result.state === 'finished') {
        this.core.identity.markTurnCommitted(request.sessionId, 'acknowledged', result.nativeTurnId);
      } else if (result.state === 'unknown') {
        this.core.identity.markTurnCommitted(request.sessionId, 'unknown');
      }

      this.routingTurnsCompleted += 1;
      this.providerStats(tracked.provider).turnsCompleted += 1;
      const limitFinding = this.evaluateCarryOn(tracked, request.sessionId, result);
      return {
        operationId: request.operationId,
        sessionId: request.sessionId,
        route: 'local-driver',
        result,
        ledgerEntry: this.core.ledger.get(request.operationId)!,
        ...(limitFinding ? { limitFinding } : {}),
        events,
        excludedHostTools,
      };
    } catch (err) {
      const errObj = err as Error & { noRuntimeEffects?: boolean; code?: string };
      const errMsg = this.sanitize(err instanceof Error ? err.message : String(err));
      const confirmedPreWrite = errObj.noRuntimeEffects === true;
      if (this.core.ledger.get(request.operationId)?.phase !== 'terminal') {
        if (confirmedPreWrite) {
          this.core.ledger.settleTerminal(request.operationId, {
            status: 'failed',
            executionEnded: true,
            resourceState: 'resources_released',
            autoResend: false,
            error: errMsg,
          });
        } else {
          // Honest post-write outcome (B3): any throw after Phase 1 began MUST settle as `unknown` (`executionEnded: false`), NEVER `failed` and NEVER auto-resend.
          this.core.ledger.settleTerminal(request.operationId, {
            status: 'unknown',
            executionEnded: false,
            resourceState: 'release_unconfirmed',
            autoResend: false,
            error: errMsg,
          });
        }
      }
      if (!confirmedPreWrite) {
        this.core.identity.markTurnCommitted(request.sessionId, 'unknown');
      }
      throw err;
    } finally {
      unregisterPause();
      this.activeTurns.delete(request.operationId);
      this.core.cards.cancelForTurn(request.operationId, 'turn_ended', request.sessionId);
    }
  }

  private evaluateCarryOn(
    tracked: TrackedSession,
    sessionId: string,
    result: ProviderTurnResult,
  ): LimitFinding | undefined {
    let reading: ExhaustedReading | undefined;
    try {
      reading = this.usageReading?.(tracked.provider);
    } catch {
      reading = undefined;
    }
    const finding = this.core.carryOn.evaluateTurn({
      sessionId,
      provider: tracked.provider,
      localBackend: tracked.localBackend,
      result,
      reading,
    });
    if (finding) {
      this.limitsBySession.set(sessionId, finding);
    }
    return finding;
  }

  /** Answers a pending approval or interactive question card (zero app-imposed timeout). */
  async answerControl(response: ProviderControlResponse): Promise<FacadeControlAnswerResult> {
    const res = await this.core.cards.respondControl(response);
    this.routingControlsAnswered += 1;
    const sess = this.sessions.get(res.entry.request.sessionId);
    if (sess) {
      this.providerStats(sess.provider).controlsAnswered += 1;
    }
    appendRouteAuditLog({
      ts: new Date().toISOString(),
      provider: sess
        ? (sess.localBackend ? `${sess.provider}:${sess.localBackend}` : sess.provider)
        : (this.descriptors.get(res.entry.request.sessionId)?.provider ?? 'unknown'),
      op: 'answerControl',
      sessionId: res.entry.request.sessionId,
      handledBy: 'provider-v3',
    });
    return {
      accepted: res.accepted,
      state: res.state,
      entry: res.entry,
    };
  }

  /** Cooperative cancel by default (`cooperative: true`); never kills sibling chats in a pooled server. */
  async cancelTurn(
    operationId: string,
    opts: { readonly cooperative?: boolean; readonly reason?: string } = {},
  ): Promise<CancelTurnResult> {
    const active = this.activeTurns.get(operationId);
    if (!active) {
      throw Object.assign(
        new Error(`No active turn '${operationId}' in ProviderV3Facade.`),
        { code: 'TURN_NOT_ACTIVE' },
      );
    }
    const cooperative = opts.cooperative ?? true;
    if (cooperative && !active.cooperativeStop) {
      throw Object.assign(
        new Error(`Turn '${operationId}' does not support cooperative cancellation; use forceStop() instead.`),
        { code: 'COOPERATIVE_STOP_UNSUPPORTED' },
      );
    }
    const sess = this.sessions.get(active.sessionId);
    let cancelResult: CancelTurnResult;
    if (active.route === 'runtime-host' && active.hostHandle) {
      if (active.hostHandle.cancel) {
        cancelResult = await active.hostHandle.cancel({ cooperative, reason: opts.reason });
      } else {
        const res = await active.hostHandle.stop(opts.reason);
        cancelResult = {
          cancelled: res.stopped,
          cooperative: false,
          executionEnded: res.executionEnded,
          resourcesReleased: res.resourcesReleased,
        };
      }
    } else if (!active.localSession) {
      cancelResult = { cancelled: false, cooperative, executionEnded: false, resourcesReleased: false, detail: 'Local session unavailable.' };
    } else {
      cancelResult = await active.localSession.cancelTurn(operationId, { cooperative, reason: opts.reason });
    }
    this.routingCancels += 1;
    if (sess) {
      this.providerStats(sess.provider).cancels += 1;
    }
    appendRouteAuditLog({
      ts: new Date().toISOString(),
      provider: sess ? (sess.localBackend ? `${sess.provider}:${sess.localBackend}` : sess.provider) : 'unknown',
      op: cooperative ? 'cancelTurn' : 'forceStop',
      sessionId: active.sessionId,
      handledBy: 'provider-v3',
    });
    return cancelResult;
  }

  /**
   * Confirmed forced stop for one active turn (`forceStop(operationId, reason)`)
   * or globally across all active turns (`forceStop({ reason })` / `forceStop()`).
   * Unconfirmed release is always reported truthfully (`resourcesReleased: false` / `allConfirmed: false`).
   */
  async forceStop(operationId: string, reason?: string): Promise<CancelTurnResult>;
  async forceStop(opts?: { readonly reason?: string }): Promise<ForceStopSummary>;
  async forceStop(
    target?: string | { readonly reason?: string },
    reason?: string,
  ): Promise<CancelTurnResult | ForceStopSummary> {
    if (typeof target === 'string') {
      return this.cancelTurn(target, { cooperative: false, reason: reason ?? 'Forced stop' });
    }
    return this.core.pause.confirmedForceStop(target?.reason ?? 'Paused (forced stop)');
  }

  async renameConversation(
    sessionId: string,
    title: string,
    hint?: { readonly provider?: ProviderId; readonly localBackend?: LocalSubBackend },
  ): Promise<{ readonly synced: boolean; readonly title: string }> {
    const trimmed = title.trim();
    if (!trimmed) {
      throw Object.assign(new Error('Conversation title must be non-empty.'), { code: 'INVALID_TITLE' });
    }
    this.assertNoActiveTurn(sessionId, 'rename');
    this.routingRenames += 1;
    const tracked = this.sessions.get(sessionId);
    const existingDesc = tracked?.descriptor ?? this.descriptors.get(sessionId);
    const provider = tracked?.provider ?? existingDesc?.provider ?? hint?.provider;
    const localBackend = tracked?.localBackend ?? existingDesc?.localBackend ?? hint?.localBackend;
    appendRouteAuditLog({
      ts: new Date().toISOString(),
      provider: provider ? (localBackend ? `${provider}:${localBackend}` : provider) : 'unknown',
      op: 'renameConversation',
      sessionId,
      handledBy: 'provider-v3',
    });
    if (existingDesc) {
      const updatedDesc: SessionDescriptor = {
        ...existingDesc,
        title: trimmed,
        updatedAt: new Date().toISOString(),
      };
      this.descriptors.set(sessionId, updatedDesc);
      if (tracked) tracked.descriptor = updatedDesc;
    }

    if (tracked) {
      if (!tracked.capabilities.nativeTitleSync) {
        return { synced: false, title: trimmed };
      }
      if (tracked.route === 'runtime-host') {
        const adapter = this.runtimeHostAdapter;
        if (!adapter || !adapter.availability().available) {
          return { synced: false, title: trimmed };
        }
        return adapter.renameSession(sessionId, trimmed);
      }
      if (tracked.localSession?.renameTitle) {
        return tracked.localSession.renameTitle(trimmed);
      }
    }

    if (provider) {
      const driver = this.core.registry.get(provider, localBackend);
      if (driver?.capabilities.nativeTitleSync && driver.renameTitle) {
        return driver.renameTitle(sessionId, trimmed);
      }
    }
    return { synced: false, title: trimmed };
  }

  /**
   * Forwards native conversation fork to the session/driver when `capabilities.fork` is true,
   * or fails cleanly with `UNSUPPORTED_CAPABILITY` when the driver does not implement native fork.
   */
  async forkConversation(
    sessionId: string,
    opts: { readonly newSessionId: string; readonly title?: string; readonly provider?: ProviderId; readonly localBackend?: LocalSubBackend },
  ): Promise<FacadeSessionHandle> {
    const tracked = this.sessions.get(sessionId);
    const desc = tracked?.descriptor ?? this.descriptors.get(sessionId);
    const provider = tracked?.provider ?? desc?.provider ?? opts.provider;
    const localBackend = tracked?.localBackend ?? desc?.localBackend ?? opts.localBackend;
    if (!provider) {
      throw Object.assign(new Error(`Session '${sessionId}' is not known to ProviderV3Facade.`), { code: 'SESSION_NOT_OPEN' });
    }
    const driver = this.core.registry.get(provider, localBackend);
    const caps = tracked?.capabilities ?? driver?.capabilities;
    if (!caps?.fork || (!tracked?.localSession?.fork && !driver?.forkSession)) {
      throw Object.assign(
        new Error(`Provider '${localBackend ? `${provider}:${localBackend}` : provider}' does not natively support conversation fork.`),
        { code: 'UNSUPPORTED_CAPABILITY', capability: 'fork', provider },
      );
    }
    const forkedSession = tracked?.localSession?.fork
      ? await tracked.localSession.fork({ newSessionId: opts.newSessionId, ...(opts.title ? { title: opts.title } : {}) })
      : await driver!.forkSession!(sessionId, { newSessionId: opts.newSessionId, ...(opts.title ? { title: opts.title } : {}) });
    const nowIso = new Date().toISOString();
    const forkedDesc: SessionDescriptor = {
      version: PROVIDER_V3_CONTRACT_VERSION,
      sessionId: forkedSession.sessionId,
      provider: forkedSession.provider,
      ...(forkedSession.localBackend ? { localBackend: forkedSession.localBackend } : {}),
      cwd: desc?.cwd ?? '',
      visibility: forkedSession.visibility,
      confinement: tracked?.confinement ?? desc?.confinement ?? 'project-restricted',
      ...(forkedSession.accountIdentity ? { accountIdentity: forkedSession.accountIdentity } : {}),
      title: opts.title ?? (desc?.title ? `${desc.title} (fork)` : `Session ${forkedSession.sessionId}`),
      ...(desc?.projectId ? { projectId: desc.projectId } : {}),
      binding: {
        ...(forkedSession.nativeId ? { nativeId: forkedSession.nativeId } : {}),
        ...(desc?.binding.nativeId ? { forkedFromId: desc.binding.nativeId } : {}),
        ...(desc?.binding.hostTools ? { hostTools: [...desc.binding.hostTools] } : {}),
      },
      ...(desc?.config ? { config: structuredClone(desc.config) } : {}),
      createdAt: nowIso,
      updatedAt: nowIso,
    };
    if (forkedSession.nativeId) {
      this.core.identity.bindNativeId(forkedSession.sessionId, forkedSession.nativeId, {
        ...(desc?.binding.nativeId ? { forkedFromId: desc.binding.nativeId } : {}),
        ...(desc?.binding.hostTools ? { hostTools: desc.binding.hostTools } : {}),
      });
    }
    const nextTracked: TrackedSession = {
      route: 'local-driver',
      ...(this.preferRuntimeHost || tracked?.inProcessFallback ? { inProcessFallback: true } : {}),
      routeReason: 'forked-in-process',
      provider: forkedSession.provider,
      ...(forkedSession.localBackend ? { localBackend: forkedSession.localBackend } : {}),
      lifecycle: forkedSession.lifecycle,
      visibility: forkedSession.visibility,
      confinement: forkedDesc.confinement,
      ...(forkedSession.accountIdentity ? { accountIdentity: forkedSession.accountIdentity } : {}),
      capabilities: forkedSession.capabilities,
      localSession: forkedSession,
      descriptor: forkedDesc,
    };
    this.sessions.set(forkedSession.sessionId, nextTracked);
    this.descriptors.set(forkedSession.sessionId, forkedDesc);
    return {
      sessionId: forkedSession.sessionId,
      provider: forkedSession.provider,
      ...(forkedSession.localBackend ? { localBackend: forkedSession.localBackend } : {}),
      lifecycle: forkedSession.lifecycle,
      visibility: forkedSession.visibility,
      confinement: forkedDesc.confinement,
      ...(forkedSession.accountIdentity ? { accountIdentity: forkedSession.accountIdentity } : {}),
      ...(forkedSession.nativeId ? { nativeId: forkedSession.nativeId } : {}),
      capabilities: forkedSession.capabilities,
      route: 'local-driver',
      descriptor: forkedDesc,
    };
  }

  /**
   * Forwards native conversation rewind to the session/driver when `capabilities.rewind` is true,
   * or fails cleanly with `UNSUPPORTED_CAPABILITY` when the driver does not implement native rewind.
   */
  async rewindConversation(
    sessionId: string,
    opts: { readonly toTurnId?: string; readonly steps?: number; readonly provider?: ProviderId; readonly localBackend?: LocalSubBackend } = {},
  ): Promise<{ readonly rewound: boolean; readonly nativeId?: string }> {
    this.assertNoActiveTurn(sessionId, 'rewind');
    const tracked = this.sessions.get(sessionId);
    const desc = tracked?.descriptor ?? this.descriptors.get(sessionId);
    const provider = tracked?.provider ?? desc?.provider ?? opts.provider;
    const localBackend = tracked?.localBackend ?? desc?.localBackend ?? opts.localBackend;
    if (!provider) {
      throw Object.assign(new Error(`Session '${sessionId}' is not known to ProviderV3Facade.`), { code: 'SESSION_NOT_OPEN' });
    }
    const driver = this.core.registry.get(provider, localBackend);
    const caps = tracked?.capabilities ?? driver?.capabilities;
    if (!caps?.rewind || (!tracked?.localSession?.rewind && !driver?.rewindSession)) {
      throw Object.assign(
        new Error(`Provider '${localBackend ? `${provider}:${localBackend}` : provider}' does not natively support conversation rewind.`),
        { code: 'UNSUPPORTED_CAPABILITY', capability: 'rewind', provider },
      );
    }
    return tracked?.localSession?.rewind
      ? tracked.localSession.rewind({ ...(opts.toTurnId ? { toTurnId: opts.toTurnId } : {}), ...(opts.steps !== undefined ? { steps: opts.steps } : {}) })
      : driver!.rewindSession!(sessionId, { ...(opts.toTurnId ? { toTurnId: opts.toTurnId } : {}), ...(opts.steps !== undefined ? { steps: opts.steps } : {}) });
  }

  /**
   * Forwards native conversation compaction to the session/driver when `capabilities.compact` is true,
   * or fails cleanly with `UNSUPPORTED_CAPABILITY` when the driver does not implement native compact.
   */
  async compactConversation(
    sessionId: string,
    opts: { readonly instructions?: string; readonly provider?: ProviderId; readonly localBackend?: LocalSubBackend } = {},
  ): Promise<{ readonly compacted: boolean; readonly summary?: string }> {
    this.assertNoActiveTurn(sessionId, 'compact');
    const tracked = this.sessions.get(sessionId);
    const desc = tracked?.descriptor ?? this.descriptors.get(sessionId);
    const provider = tracked?.provider ?? desc?.provider ?? opts.provider;
    const localBackend = tracked?.localBackend ?? desc?.localBackend ?? opts.localBackend;
    if (!provider) {
      throw Object.assign(new Error(`Session '${sessionId}' is not known to ProviderV3Facade.`), { code: 'SESSION_NOT_OPEN' });
    }
    const driver = this.core.registry.get(provider, localBackend);
    const caps = tracked?.capabilities ?? driver?.capabilities;
    if (!caps?.compact || (!tracked?.localSession?.compact && !driver?.compactSession)) {
      throw Object.assign(
        new Error(`Provider '${localBackend ? `${provider}:${localBackend}` : provider}' does not natively support conversation compaction.`),
        { code: 'UNSUPPORTED_CAPABILITY', capability: 'compact', provider },
      );
    }
    const res = tracked?.localSession?.compact
      ? await tracked.localSession.compact({ ...(opts.instructions ? { instructions: opts.instructions } : {}) })
      : await driver!.compactSession!(sessionId, { ...(opts.instructions ? { instructions: opts.instructions } : {}) });
    if (res.compacted && desc) {
      const updatedDesc: SessionDescriptor = { ...desc, compactedAt: new Date().toISOString(), updatedAt: new Date().toISOString() };
      this.descriptors.set(sessionId, updatedDesc);
      if (tracked) tracked.descriptor = updatedDesc;
    }
    return res;
  }

  /**
   * Synchronizes V3's `PauseDrainController` with `ManagedSessions` (the single pause authority).
   * Guarantees a persisted V3 hold can NEVER outlive the app's own pause (including after restart
   * or when `ManagedSessions.resumeHeld()` returns early on read-only/closing).
   */
  syncPauseWithAuthority(heldReason: string | undefined, opts: { readonly dispatchHeld?: boolean } = {}): void {
    const changed = this.core.pause.syncAuthority(heldReason);
    if (this._externalPauseAuthority) {
      // Single pause authority (Fault A): ManagedSessions holds and replays its own queue; never replay duplicates from V3.
      this.core.pause.clearHeld();
      return;
    }
    if (!heldReason && changed && opts.dispatchHeld !== false) {
      void this.resumeHeld().catch(() => undefined);
    }
  }

  pause(reason?: string): void {
    this.core.pause.hold(reason);
  }

  listHeldTurns(sessionId?: string): readonly HeldTurnRecord[] {
    return this.core.pause.listHeld(sessionId);
  }

  cancelHeldTurn(operationId: string, reason = 'Cancelled while held during pause.'): boolean {
    const removed = this.core.pause.removeHeld(operationId);
    const waiter = this.heldWaiters.get(operationId);
    if (waiter) {
      this.heldWaiters.delete(operationId);
      waiter.reject(Object.assign(new Error(reason), { code: 'CANCELLED' }));
    }
    return Boolean(removed || waiter);
  }

  /** Resumes from pause and automatically dispatches held messages in strict FIFO order (v1 `PauseGate` semantics). */
  resume(): Promise<readonly FacadeTurnResult[]> {
    this.core.pause.resume();
    return this.resumeHeld();
  }

  /**
   * Dispatches any held messages whose sessions are open in strict FIFO order (standalone mode only).
   * - When `externalPauseAuthority` is true (`ManagedSessions`), clears any stale V3 held queue and returns `[]`.
   * - Fault B: NEVER removes un-replayed items upfront — persists removal of each item ONLY after it settles,
   *   so a failed replay leaves all remaining queued items intact on disk and in memory in strict FIFO order.
   * - Deduplicates by `operationId` (both in-flight replays and already-submitted/terminal `SendLedger` entries).
   */
  async resumeHeld(sessionId?: string): Promise<readonly FacadeTurnResult[]> {
    if (this._externalPauseAuthority) {
      this.core.pause.clearHeld(sessionId);
      return [];
    }
    if (!this.core.pause.canDispatch().allowed) return [];
    const snapshot = this.core.pause.listHeld(sessionId);
    if (snapshot.length === 0) return [];
    const results: FacadeTurnResult[] = [];
    const seen = new Set<string>();
    for (const item of snapshot) {
      if (seen.has(item.operationId)) continue;
      seen.add(item.operationId);
      if (!this.core.pause.canDispatch().allowed) {
        break;
      }
      if (this.replayingHeldIds.has(item.operationId)) {
        continue;
      }
      if (!this.sessions.has(item.sessionId)) {
        continue;
      }
      // J5: Preserve held turns up front while this conversation has an unresolved `unknown` turn in SendLedger.
      if (this.core.ledger.listUnknownForSession(item.sessionId).length > 0) {
        continue;
      }
      // Never replay a turn that already entered Phase 1 or settled terminally in SendLedger.
      const existingLedger = this.core.ledger.get(item.operationId);
      if (existingLedger && existingLedger.phase !== 'phase0_intent' && existingLedger.status !== 'failed_before_submit') {
        this.core.pause.removeHeld(item.operationId);
        const staleWaiter = this.heldWaiters.get(item.operationId);
        if (staleWaiter) {
          this.heldWaiters.delete(item.operationId);
          staleWaiter.reject(
            Object.assign(
              new Error(`Operation '${item.operationId}' already recorded in SendLedger (${existingLedger.status}); skipped duplicate replay.`),
              { code: 'OPERATION_TERMINAL' },
            ),
          );
        }
        continue;
      }

      this.replayingHeldIds.add(item.operationId);
      const waiter = this.heldWaiters.get(item.operationId);
      if (waiter) this.heldWaiters.delete(item.operationId);
      const req: FacadeSendTurnRequest = waiter?.request ?? {
        operationId: item.operationId,
        orderingScope: item.orderingScope,
        sessionId: item.sessionId,
        fencingEpoch: item.fencingEpoch,
        text: item.text,
        ...(item.source ? { source: item.source } : {}),
        ...(item.attachmentPaths ? { attachmentPaths: item.attachmentPaths } : {}),
        ...(item.attachmentImages ? { attachmentImages: item.attachmentImages } : {}),
        ...(item.hostToolNames ? { hostToolNames: item.hostToolNames } : {}),
        ...(item.visibility ? { visibility: item.visibility } : {}),
        ...(item.timeoutMs !== undefined ? { timeoutMs: item.timeoutMs } : {}),
        ...(item.metadata ? { metadata: item.metadata } : {}),
      };
      try {
        const res = await this.sendTurn(req);
        this.core.pause.removeHeld(item.operationId);
        results.push(res);
        waiter?.resolve(res);
      } catch (err) {
        const code = (err as { code?: string } | undefined)?.code;
        if (code === 'PAUSED') {
          if (waiter) this.heldWaiters.set(item.operationId, waiter);
          break;
        }
        // Only remove the attempted failed item; every subsequent queued turn stays safely persisted in FIFO order!
        this.core.pause.removeHeld(item.operationId);
        if (waiter) {
          waiter.reject(err);
        } else {
          throw err;
        }
      } finally {
        this.replayingHeldIds.delete(item.operationId);
      }
    }
    return results;
  }

  async drain(reason?: string): Promise<void> {
    await this.core.pause.drain(reason);
  }

  async cooperativeCancelAll(reason?: string): Promise<CooperativeCancelSummary> {
    return this.core.pause.cooperativeCancel(reason);
  }

  get pauseMode(): PauseMode {
    return this.core.pause.mode;
  }

  /**
   * Conservative startup reconciliation:
   * - Reconciles every non-terminal operation in `SendLedger` (including entries loaded from disk) against host probes (defaulting to `unreachable`).
   * - Phase 1 ambiguous turns settle conservatively as `unknown` with `autoResendAllowed: false` (NEVER auto-resends!).
   * - Phase 0 `not_received` intents settle as `failed_before_submit` (`autoResendAllowed: true`).
   * - Cancels orphaned pending controls for reconciled operations.
   */
  async reconcileStartup(
    probeResolver?:
      | Readonly<Record<string, HostProbeOutcome>>
      | ((operationId: string) => HostProbeOutcome | Promise<HostProbeOutcome>),
  ): Promise<FacadeStartupReconciliationReport> {
    const decisions: ReconcileDecision[] = [];
    const retryablePhase0Ids: string[] = [];
    let cancelledControlCount = 0;

    // Collect every known operation across the durable ledger, tracked sessions, descriptors, and recorded sends.
    const seenOps = new Map<string, LedgerEntry>();
    for (const entry of this.core.ledger.listAll()) {
      seenOps.set(entry.operationId, entry);
    }
    for (const opId of this.knownOperationIds) {
      const entry = this.core.ledger.get(opId);
      if (entry) seenOps.set(opId, entry);
    }
    for (const sessionId of new Set([...this.sessions.keys(), ...this.descriptors.keys()])) {
      for (const entry of this.core.ledger.listForSession(sessionId)) {
        seenOps.set(entry.operationId, entry);
      }
    }
    if (probeResolver && typeof probeResolver === 'object') {
      for (const opId of Object.keys(probeResolver)) {
        const entry = this.core.ledger.get(opId);
        if (entry) seenOps.set(opId, entry);
      }
    }

    for (const entry of seenOps.values()) {
      if (entry.phase === 'terminal') {
        if (entry.status === 'unknown') {
          this.core.identity.markTurnCommitted(entry.sessionId, 'unknown');
        }
        continue;
      }
      let probe: HostProbeOutcome;
      if (typeof probeResolver === 'function') {
        probe = await probeResolver(entry.operationId);
      } else if (probeResolver && probeResolver[entry.operationId]) {
        probe = probeResolver[entry.operationId]!;
      } else {
        probe = { status: 'unreachable', error: 'Service restarted before terminal host confirmation.' };
      }
      const decision = this.core.ledger.reconcileWithHost(entry.operationId, probe);
      decisions.push(decision);
      if (decision.action === 'retry_phase0' && decision.autoResendAllowed) {
        retryablePhase0Ids.push(entry.operationId);
      }
      if (decision.entry.status === 'unknown') {
        this.core.identity.markTurnCommitted(entry.sessionId, 'unknown');
      }
      if (decision.entry.phase === 'terminal') {
        cancelledControlCount += this.core.cards.cancelForTurn(entry.operationId, 'startup_reconcile', entry.sessionId);
      }
    }

    this._startupReconciled = true;
    let hostReconciled: { readonly reattached: readonly string[]; readonly markedUncertain: readonly string[] } | undefined;
    const adapter = this.runtimeHostAdapter;
    if (adapter && this.preferRuntimeHost) {
      hostReconciled = await adapter.reconcileDisconnected();
    }

    return {
      decisions,
      unknownCount: this.core.ledger.listUnknown().length,
      retryablePhase0Ids,
      cancelledControlCount,
      ...(hostReconciled ? { hostReconciled } : {}),
    };
  }

  /** Lists unresolved `unknown` ledger entries (all sessions, or scoped to one `sessionId`). */
  listUnresolvedUnknown(sessionId?: string): readonly LedgerEntry[] {
    return sessionId === undefined
      ? this.core.ledger.listUnknown()
      : this.core.ledger.listUnknownForSession(sessionId);
  }

  /**
   * Resolves an unresolved `unknown` turn by exact `operationId`, or resolves all unresolved `unknown`
   * turns belonging to `conversationId` when no exact operation ID matches.
   */
  resolveUnknownTurn(
    operationIdOrConversationId: string,
    resolution: { readonly source: 'provider' | 'user'; readonly verdict: string; readonly finalStatus?: 'completed' | 'failed' | 'cancelled' },
  ): LedgerEntry {
    if (this.core.ledger.get(operationIdOrConversationId)) {
      if (this.isHostedOperationActive(operationIdOrConversationId)) {
        throw Object.assign(
          new Error(`Cannot resolve unknown verdict for operation '${operationIdOrConversationId}' while the runtime host is still actively running it.`),
          { code: 'CONFLICT' },
        );
      }
      return this.core.ledger.resolveUnknown(operationIdOrConversationId, resolution);
    }
    const forSession = this.core.ledger.listUnknownForSession(operationIdOrConversationId);
    if (forSession.length > 0) {
      for (const entry of forSession) {
        if (this.isHostedOperationActive(entry.operationId)) {
          throw Object.assign(
            new Error(`Cannot resolve unknown verdict for session '${operationIdOrConversationId}' while hosted operation '${entry.operationId}' is still active.`),
            { code: 'CONFLICT' },
          );
        }
      }
      let last!: LedgerEntry;
      for (const entry of forSession) {
        last = this.core.ledger.resolveUnknown(entry.operationId, resolution);
      }
      return last;
    }
    return this.core.ledger.resolveUnknown(operationIdOrConversationId, resolution);
  }

  releaseEmptyIdentity(sessionId: string, nativeId: string, guards: Omit<ReleaseEmptyGuards, 'ledger' | 'closing'> = {}): boolean {
    const released = this.core.identity.releaseEmpty(sessionId, nativeId, {
      ...guards,
      ledger: this.core.ledger,
      closing: this.disposed,
    });
    if (released) {
      const state = this.core.identity.get(sessionId);
      const existing = this.sessions.get(sessionId)?.descriptor ?? this.descriptors.get(sessionId);
      if (existing) {
        const nextDesc: SessionDescriptor = {
          ...existing,
          binding: {
            ...(existing.binding.ownerMcp ? { ownerMcp: true as const } : {}),
            abandonedNativeIds: [...state.abandonedNativeIds],
          },
          updatedAt: new Date().toISOString(),
        };
        this.descriptors.set(sessionId, nextDesc);
        const tracked = this.sessions.get(sessionId);
        if (tracked) tracked.descriptor = nextDesc;
      }
    }
    return released;
  }

  canOfferInteractiveTool(toolName: string, source: TurnSourceOrigin): boolean {
    return this.core.cards.canOfferInteractiveTool(toolName, source);
  }

  listPendingControls(sessionId?: string): readonly ManagedControlEntry[] {
    return this.core.cards.listPending(sessionId);
  }

  listCards(sessionId: string): readonly ManagedCardEntry[] {
    return this.core.cards.listCards(sessionId);
  }

  limitOf(sessionId: string): LimitFinding | undefined {
    return this.limitsBySession.get(sessionId);
  }

  recordCarryOn(actionId: string, record: CarryOnRecord): void {
    this.carryOnRecords.push({ actionId, record });
    while (this.carryOnRecords.length > MAX_CARRY_ON_HISTORY) {
      this.carryOnRecords.shift();
    }
  }

  carryOnHistory(): ReadonlyArray<{ readonly actionId: string; readonly record: CarryOnRecord }> {
    return [...this.carryOnRecords];
  }

  /** A transient inspection failure must not leave the composer disabled until another turn or restart.
   * Re-read live evidence on a held view, never submit input or change the operation's outcome. */
  retryClaudeWriter(sessionId: string, nativeId: string): void {
    const tracked = this.sessions.get(sessionId);
    if (!tracked || tracked.route !== 'runtime-host' || tracked.provider !== 'claude' || tracked.writerCheck
      || this.core.identity.get(sessionId).nativeId !== nativeId || tracked.claudeWriter?.processes.length
      || (tracked.claudeWriter && performance.now() - tracked.claudeWriter.checkedAt < 1000)) return;
    void this.refreshClaudeWriter(sessionId);
  }

  /** A hosted turn can finish while its SDK process waits for the next message. Ask the
   * current controller for that one binding. An old reply cannot authorize a re-opened session. */
  private refreshClaudeWriter(sessionId: string): Promise<readonly OwnedProcessIdentity[]> {
    const tracked = this.sessions.get(sessionId);
    if (this.disposed || !tracked || tracked.route !== 'runtime-host' || tracked.provider !== 'claude') return Promise.resolve([]);
    const adapter = this.runtimeHostAdapter, nativeId = this.core.identity.get(sessionId).nativeId;
    if (!nativeId || !adapter) { tracked.claudeWriter = undefined; return Promise.resolve([]); }
    const check = async (): Promise<readonly OwnedProcessIdentity[]> => {
      const inspector = this.processInspector ?? (process.platform === 'win32' ? inspectWindowsProcess : undefined);
      if (!inspector) return [];
      const identities = await adapter.claudeWriter(sessionId, nativeId);
      const verified: OwnedProcessIdentity[] = [];
      for (const entry of identities) {
        if (!entry || !Number.isSafeInteger(entry.pid) || entry.pid <= 0 || !entry.createdAt || !entry.executable) continue;
        if ((await inspector(entry.pid, entry)).state === 'same') verified.push(entry);
      }
      return verified;
    };
    const pending: Promise<readonly OwnedProcessIdentity[]> = check().catch(() => []).then(processes => {
      if (tracked.writerCheck !== pending || this.sessions.get(sessionId) !== tracked || this.disposed) return [];
      tracked.writerCheck = undefined;
      tracked.claudeWriter = { nativeId, adapter, processes, checkedAt: performance.now() };
      return this.getOwnedProcesses(sessionId, nativeId);
    });
    tracked.writerCheck = pending;
    return pending;
  }

  /**
   * Exact custody identities (`{ pid, createdAt, executable }`) of live runtime processes currently held
   * by this open V3 session (never matched by image name, never bare unverified PIDs).
   */
  getOwnedProcesses(sessionId: string, nativeId?: string): readonly OwnedProcessIdentity[] {
    if (this.disposed) return [];
    const tracked = this.sessions.get(sessionId);
    if (tracked?.route === 'runtime-host') {
      const proof = tracked.claudeWriter;
      // Only the registry check supplies a native id. Never hand another host's child to local job cleanup.
      return nativeId && proof?.nativeId === nativeId && this.core.identity.get(sessionId).nativeId === nativeId
        && proof.adapter === this.runtimeHostAdapter && proof.adapter.availability().available ? proof.processes : [];
    }
    if (!tracked?.localSession) return [];
    const raw = tracked.localSession.ownedProcesses?.() ?? [];
    const seen = new Set<string>();
    const out: OwnedProcessIdentity[] = [];
    for (const entry of raw) {
      if (!entry || !Number.isInteger(entry.pid) || entry.pid <= 0 || !entry.createdAt || !entry.executable) continue;
      const key = `${entry.pid}:${entry.createdAt}`;
      if (this.invalidatedOwnedKeys.has(key) || seen.has(key)) continue;
      seen.add(key);
      out.push(entry);
    }
    return out;
  }

  /**
   * Re-verifies cached `OwnedProcessIdentity` records against the OS (exact PID + creation time + executable),
   * evicting any process observed as `'gone'`, `'reused'`, or `'inaccessible'` so a recycled PID is never exempted.
   */
  async verifyOwnedProcesses(sessionId: string): Promise<readonly OwnedProcessIdentity[]> {
    if (this.sessions.get(sessionId)?.route === 'runtime-host') return this.refreshClaudeWriter(sessionId);
    const candidates = this.getOwnedProcesses(sessionId);
    if (candidates.length === 0) return [];
    const inspector = this.processInspector ?? (process.platform === 'win32' ? inspectWindowsProcess : undefined);
    if (!inspector) return candidates;
    const verified: OwnedProcessIdentity[] = [];
    for (const entry of candidates) {
      const key = `${entry.pid}:${entry.createdAt}`;
      try {
        const observed = await inspector(entry.pid, entry);
        if (observed.state === 'same') {
          verified.push(entry);
        } else {
          this.invalidatedOwnedKeys.add(key);
        }
      } catch {
        this.invalidatedOwnedKeys.add(key);
      }
    }
    return verified;
  }

  async closeSession(sessionId: string, reason?: string): Promise<boolean> {
    const tracked = this.sessions.get(sessionId);
    if (!tracked) return false;
    this.sessions.delete(sessionId);
    this.sessionCallbackUnbinds.get(sessionId)?.();
    this.sessionCallbackUnbinds.delete(sessionId);
    this.hostedSessionCallbacks.delete(sessionId);
    if (tracked.route === 'runtime-host') {
      const adapter = this.runtimeHostAdapter;
      if (adapter && adapter.availability().available) {
        await adapter.closeSession(sessionId, reason).catch(() => undefined);
      }
    } else if (tracked.localSession) {
      await tracked.localSession.close(reason).catch(() => undefined);
    }
    return true;
  }

  /**
   * Strictly sanitized status snapshot safe for `GET /api/native-hosts/status`:
   * zero raw PIDs, zero pipe paths, zero tokens, zero unredacted stderr.
   * - `'off'`: disposed / disabled
   * - `'standby-v3-facade'`: exists, but unbound to `ManagedSessions` or no drivers registered
   * - `'ready-v3-facade'`: bound to `ManagedSessions` with drivers registered, BEFORE any turn has routed
   * - `'live-v3-facade'`: ONLY AFTER at least one turn has actually routed through V3 (`turnsStarted > 0`)
   */
  getSanitizedStatus(): ProviderV3SanitizedStatus {
    const registeredDrivers = this.core.registry.keys();
    const activeSessionCount = this.sessions.size;
    const unknownTurnCount = this.core.ledger.listUnknown().length;
    const isReady = !this.disposed && this._boundToManagedSessions && registeredDrivers.length > 0;
    const isLive = isReady && this.routingTurnsStarted > 0;
    return {
      enabled: !this.disposed,
      active: isLive,
      routing: this.disposed
        ? 'off'
        : isLive
          ? 'live-v3-facade'
          : isReady
            ? 'ready-v3-facade'
            : 'standby-v3-facade',
      registeredDrivers,
      activeSessionCount,
      unknownTurnCount,
    };
  }

  /**
   * Checkpoint C1: reattaches surviving out-of-process runtime-host sessions and in-flight or
   * recently-completed operations after a service restart without ever duplicate-executing a turn.
   *
   * Note: operations discovered at boot run **headless** (output/controls are journaled on the host
   * and `SendLedger` settles when they finish, but no caller `onEvent`/`onControl`/`hostToolHandler`
   * is bound yet) until a caller invokes `reattachHostedTurn(opId, { onEvent, onControl, hostToolHandler })`.
   */
  async reattachHostedOperations(
    options: {
      readonly sessionsOnly?: boolean;
      readonly skipOperationIds?: ReadonlySet<string>;
    } = {},
  ): Promise<{
    readonly sessionsReattached: number;
    readonly operationsReattached: number;
    readonly operationsSettled: number;
    readonly headlessOperationIds: readonly string[];
    readonly refusedSessions: ReadonlyArray<{ readonly sessionId: string; readonly reason: string }>;
  }> {
    const adapter = this.runtimeHostAdapter;
    if (!adapter || !adapter.availability().available || !adapter.hostReattached) {
      return {
        sessionsReattached: 0,
        operationsReattached: 0,
        operationsSettled: 0,
        headlessOperationIds: [],
        refusedSessions: [],
      };
    }
    const listed = await adapter.listHostedSessions();
    let sessionsReattached = 0;
    const refusedSessions: Array<{ readonly sessionId: string; readonly reason: string }> = [];
    for (const snap of listed.sessions) {
      if (this.sessions.has(snap.sessionId)) continue;
      const seeded = this.descriptors.get(snap.sessionId);
      // Item #7: A policy restore with no verified envelope refuses instead of trusting unchecked snapshot fields.
      if (snap.policyEnvelope === undefined) {
        refusedSessions.push({ sessionId: snap.sessionId, reason: 'Missing verified policyEnvelope on hosted session snapshot.' });
        continue;
      }
      const envCheck = verifyPolicyEnvelopeComplete(snap.policyEnvelope);
      if (!envCheck.ok) {
        refusedSessions.push({ sessionId: snap.sessionId, reason: envCheck.reason });
        continue;
      }
      const verifiedEnv = envCheck.envelope;
      if (verifiedEnv.provider !== snap.provider) {
        refusedSessions.push({
          sessionId: snap.sessionId,
          reason: `Policy envelope provider '${verifiedEnv.provider}' disagrees with snapshot provider '${snap.provider}'.`,
        });
        continue;
      }
      const restoredCwd = verifiedEnv.cwd;
      const restoredConfinement = verifiedEnv.confinement;
      const restoredHostTools = [...verifiedEnv.hostTools];
      const restoredAllowedRoots = [...verifiedEnv.allowedRoots];
      const restoredProtectedRoots = [...verifiedEnv.protectedRoots];
      const restoredAttachmentRoots = [...verifiedEnv.attachmentRoots];
      const restoredVaultReadRoots = [...verifiedEnv.vaultReadRoots];
      const restoredVaultWriteRoots = [...verifiedEnv.vaultWriteRoots];
      const restoredSearchProtected = verifiedEnv.searchProtected;
      const restoredApprovalMode = verifiedEnv.approvalMode;
      const restoredNetworkGrant: RuntimeHostNetworkGrant = verifiedEnv.networkGrant;
      const restoredTitle = verifiedEnv.title ?? seeded?.title ?? `Session ${snap.sessionId}`;
      const restoredConfig = (snap.config as unknown as ManagedConfig | undefined) ?? seeded?.config;
      const now = new Date().toISOString();
      const descriptor: SessionDescriptor = {
        version: PROVIDER_V3_CONTRACT_VERSION,
        sessionId: snap.sessionId,
        provider: snap.provider,
        ...(snap.localBackend ? { localBackend: snap.localBackend } : {}),
        cwd: restoredCwd,
        visibility: verifiedEnv.visibility,
        confinement: restoredConfinement,
        ...(verifiedEnv.accountIdentity ?? seeded?.accountIdentity
          ? { accountIdentity: verifiedEnv.accountIdentity ?? seeded?.accountIdentity }
          : {}),
        title: restoredTitle,
        ...(seeded?.projectId ? { projectId: seeded.projectId } : {}),
        binding: {
          ...(seeded?.binding ?? {}),
          ...(snap.nativeId ? { nativeId: snap.nativeId } : {}),
          ...(restoredHostTools.length > 0 ? { hostTools: restoredHostTools } : {}),
        },
        ...(restoredConfig ? { config: structuredClone(restoredConfig) } : {}),
        ...(restoredAttachmentRoots.length > 0 ? { attachmentRoots: restoredAttachmentRoots } : {}),
        ...(seeded?.compactedAt ? { compactedAt: seeded.compactedAt } : {}),
        createdAt: seeded?.createdAt ?? snap.openedAt ?? now,
        updatedAt: now,
        ...(seeded?.archivedAt ? { archivedAt: seeded.archivedAt } : {}),
        ...(seeded?.legacyConversationFile ? { legacyConversationFile: seeded.legacyConversationFile } : {}),
      };
      if (snap.nativeId) {
        this.core.identity.bindNativeId(snap.sessionId, snap.nativeId, {
          ...(restoredHostTools.length > 0 ? { hostTools: restoredHostTools } : {}),
        });
      }
      const policyContext: TrackedSessionPolicyContext = {
        allowedRoots: restoredAllowedRoots,
        protectedRoots: restoredProtectedRoots,
        attachmentRoots: restoredAttachmentRoots,
        hostTools: restoredHostTools,
        vaultReadRoots: restoredVaultReadRoots,
        vaultWriteRoots: restoredVaultWriteRoots,
        searchProtected: restoredSearchProtected,
        ...(restoredApprovalMode ? { approvalMode: restoredApprovalMode } : {}),
        networkGrant: restoredNetworkGrant,
      };
      this.sessions.set(snap.sessionId, {
        route: 'runtime-host',
        routeReason: 'runtime-host',
        provider: snap.provider,
        ...(snap.localBackend ? { localBackend: snap.localBackend } : {}),
        lifecycle: snap.lifecycle,
        visibility: descriptor.visibility,
        confinement: descriptor.confinement,
        ...(descriptor.accountIdentity ? { accountIdentity: descriptor.accountIdentity } : {}),
        capabilities: snap.capabilities,
        policyContext,
        descriptor,
      });
      this.descriptors.set(snap.sessionId, descriptor);
      if (snap.provider === 'claude') await this.refreshClaudeWriter(snap.sessionId);
      sessionsReattached += 1;
    }

    if (options.sessionsOnly) {
      return { sessionsReattached, operationsReattached: 0, operationsSettled: 0, headlessOperationIds: [], refusedSessions };
    }

    const opIds = new Set<string>();
    for (const op of listed.activeOperations) opIds.add(op.operationId);
    for (const entry of this.core.ledger.listAll()) {
      if (entry.phase !== 'terminal' || entry.status === 'unknown') {
        opIds.add(entry.operationId);
      }
    }

    let operationsReattached = 0;
    let operationsSettled = 0;
    const headlessOperationIds: string[] = [];
    for (const operationId of opIds) {
      if (options.skipOperationIds?.has(operationId)) continue;
      const handle = await this.reattachHostedTurn(operationId).catch(() => undefined);
      if (!handle) continue;
      if (handle.state === 'completed' || handle.state === 'failed' || handle.state === 'stopped' || handle.state === 'uncertain') {
        operationsSettled += 1;
      } else {
        operationsReattached += 1;
        if (this.activeTurns.get(operationId)?.headless) {
          headlessOperationIds.push(operationId);
        }
      }
    }
    return { sessionsReattached, operationsReattached, operationsSettled, headlessOperationIds, refusedSessions };
  }

  /**
   * Returns active reattached runtime-host operation IDs that are currently running headless
   * (no `onEvent`, `onControl`, or `hostToolHandler` caller callback bound yet).
   */
  headlessReattachedOperationIds(): readonly string[] {
    const out: string[] = [];
    for (const entry of this.activeTurns.values()) {
      if (entry.headless) out.push(entry.operationId);
    }
    return out;
  }

  /**
   * Reattaches directly to a surviving runtime-host turn by `operationId`, replaying journal events,
   * rebinding `hostToolHandler` + `respondControl` + `cancelTurn`, and syncing `SendLedger`.
   */
  async reattachHostedTurn(
    operationId: string,
    options: {
      readonly afterSeq?: number;
      readonly onEvent?: (event: ProviderTurnEvent) => void;
      readonly onJournalSeq?: (seq: number) => void;
      readonly onControl?: (request: ProviderControlRequest) => void;
      readonly hostToolHandler?: HostToolCallbackHandler;
      readonly onHostToolCall?: HostToolCallbackHandler;
    } = {},
  ): Promise<ManagedRuntimeTurnHandle | undefined> {
    const adapter = this.runtimeHostAdapter;
    if (!adapter || !adapter.availability().available) return undefined;
    const handleHolder: { current?: ManagedRuntimeTurnHandle } = {};
    let resolvedSessionId: string | undefined = this.core.ledger.get(operationId)?.sessionId;
    const pendingIdentities: Array<{
      readonly nativeId: string;
      readonly provenance: { readonly hostTools?: readonly string[]; readonly parentThreadId?: string; readonly forkedFromId?: string } | undefined;
    }> = [];
    const registerControl = (req: ProviderControlRequest) => {
      // Replay can run before the handle is returned. The adapter has already checked
      // the request against the operation's host metadata.
      return this.registerControl(req, resolvedSessionId ?? req.sessionId, operationId, async (resp) => {
        const target = handleHolder.current ?? adapter.getHandle?.(operationId);
        if (!target) throw Object.assign(new Error('Active runtime-host turn handle unavailable for control response.'), { code: 'TURN_NOT_ACTIVE' });
        return target.respondControl(resp);
      }, (event) => options.onEvent?.(event));
    };
    const handle = await adapter.reattachSessionTurn(operationId, {
      ...(options.afterSeq !== undefined ? { afterSeq: options.afterSeq } : {}),
      ...(options.hostToolHandler ? { hostToolHandler: options.hostToolHandler } : {}),
      ...(options.onHostToolCall ? { onHostToolCall: options.onHostToolCall } : {}),
      callbacks: {
        ...(options.onJournalSeq ? { onJournalSeq: options.onJournalSeq } : {}),
        onDiagnostic: (text, level) => options.onEvent?.({ kind: 'diagnostic', text: this.sanitize(text), level }),
        onText: (text) => {
          options.onEvent?.({ kind: 'text', text });
        },
        onAcknowledged: (nativeTurnId) => {
          const entry = this.core.ledger.get(operationId);
          if (entry && entry.phase === 'phase1_submitted') {
            this.core.ledger.markAcknowledged(operationId, nativeTurnId);
          }
          if (resolvedSessionId) {
            this.core.identity.markTurnCommitted(resolvedSessionId, 'acknowledged', nativeTurnId);
          }
        },
        onLimitSignal: (signal) => {
          options.onEvent?.({ kind: 'limit_signal', signal });
        },
        onApproval: (ev) => {
          if (ev.kind === 'approval_request' && ev.request) {
            if (!registerControl(ev.request)) return;
            options.onEvent?.({ kind: 'control_request', request: ev.request });
            options.onControl?.(ev.request);
          } else if (ev.kind === 'approval_resolved' && ev.decision) {
            options.onEvent?.({
              kind: 'control_resolved',
              requestId: ev.requestId,
              decision: ev.decision,
              ...(ev.receipt !== undefined ? { receipt: ev.receipt } : {}),
            });
          }
        },
        onInput: (ev) => {
          if (ev.kind === 'input_request' && ev.request) {
            if (!registerControl(ev.request)) return;
            options.onEvent?.({ kind: 'control_request', request: ev.request });
            options.onControl?.(ev.request);
          } else if (ev.kind === 'input_resolved' && ev.decision) {
            options.onEvent?.({
              kind: 'control_resolved',
              requestId: ev.requestId,
              decision: ev.decision,
              ...(ev.receipt !== undefined ? { receipt: ev.receipt } : {}),
            });
          }
        },
        onTurnTool: (ev) => {
          options.onEvent?.({
            kind: 'tool',
            phase: ev.phase,
            callId: ev.callId,
            tool: ev.tool,
            ...(ev.args !== undefined ? { args: ev.args } : {}),
            ...(ev.success !== undefined ? { success: ev.success } : {}),
            ...(ev.text !== undefined ? { text: ev.text } : {}),
          });
        },
        onIdentified: (nativeId, provenance) => {
          if (resolvedSessionId) {
            this.core.identity.bindNativeId(resolvedSessionId, nativeId, provenance);
          } else {
            pendingIdentities.push({ nativeId, provenance });
          }
        },
      },
    });
    if (!handle) return undefined;
    if (!this.observedHostedOperations.has(operationId)) {
      this.observedHostedOperations.add(operationId);
      this.hostedTurnsStarted += 1;
    }
    handleHolder.current = handle;
    resolvedSessionId = handle.sessionId;
    for (const pending of pendingIdentities) {
      this.core.identity.bindNativeId(handle.sessionId, pending.nativeId, pending.provenance);
    }

    const tracked = this.sessions.get(handle.sessionId);
    const syncLedgerFromResult = (res: Awaited<ManagedRuntimeTurnHandle['result']>) => {
      this.activeTurns.delete(operationId);
      this.core.cards.cancelForTurn(operationId, 'turn_ended', handle.sessionId);
      const existing = this.core.ledger.get(operationId);
      if (!existing) return;
      const ledgerStatus =
        res.resultState === 'succeeded'
          ? 'completed'
          : res.resultState === 'cancelled'
            ? 'cancelled'
            : res.resultState === 'uncertain'
              ? 'unknown'
              : 'failed';
      if (existing.phase !== 'terminal' || (existing.status === 'unknown' && ledgerStatus !== 'unknown')) {
        this.core.ledger.settleTerminal(operationId, {
          status: ledgerStatus,
          executionEnded: res.executionState === 'execution_ended',
          resourceState: res.resourceState,
          ...(res.error ? { error: res.error } : {}),
        });
      }
    };

    const isDone = handle.state === 'completed' || handle.state === 'failed' || handle.state === 'stopped' || handle.state === 'uncertain';
    if (isDone) {
      const res = await handle.result;
      if (tracked?.provider === 'claude') await this.refreshClaudeWriter(handle.sessionId);
      syncLedgerFromResult(res);
    } else {
      const hasCallerCallbacks = Boolean(
        options.onEvent || options.onControl || options.hostToolHandler || options.onHostToolCall,
      );
      const prevEntry = this.activeTurns.get(operationId);
      const headless = hasCallerCallbacks ? false : (prevEntry ? Boolean(prevEntry.headless) : true);
      this.activeTurns.set(operationId, {
        operationId,
        sessionId: handle.sessionId,
        route: 'runtime-host',
        cooperativeStop: tracked?.capabilities.cooperativeStop ?? true,
        hostHandle: handle,
        headless,
      });
      void handle.result.then(res => {
        syncLedgerFromResult(res);
        if (tracked?.provider === 'claude') void this.refreshClaudeWriter(handle.sessionId);
      }, () => {
        this.activeTurns.delete(operationId);
      });
    }
    return handle;
  }

  async dispose(options?: { readonly skipSessionIds?: ReadonlySet<string>; readonly skipRuntimeHostSessions?: boolean }): Promise<void> {
    if (this.disposed) return;
    this.disposed = true;
    this._boundToManagedSessions = false;
    for (const [opId, waiter] of this.heldWaiters.entries()) {
      this.heldWaiters.delete(opId);
      waiter.reject(Object.assign(new Error('ProviderV3Facade disposed while turn was held.'), { code: 'CANCELLED' }));
    }
    const skip = options?.skipSessionIds;
    const skipRuntimeHost = Boolean(options?.skipRuntimeHostSessions);
    for (const sessionId of [...this.sessions.keys()]) {
      const tracked = this.sessions.get(sessionId);
      if (skip?.has(sessionId) || (skipRuntimeHost && tracked?.route === 'runtime-host')) {
        // Custody was recorded unresolved before Quit, or host is preserved across service restart; detach without closing.
        this.sessions.delete(sessionId);
        continue;
      }
      await this.closeSession(sessionId, 'ProviderV3Facade disposed').catch(() => undefined);
    }
    for (const unbind of this.sessionCallbackUnbinds.values()) {
      unbind();
    }
    this.sessionCallbackUnbinds.clear();
    this.hostedSessionCallbacks.clear();
    this.activeTurns.clear();
    await this.core.dispose();
  }

  private buildDescriptor(
    spec: FacadeOpenSessionSpec,
    provider: ProviderId,
    accountIdentity: string | undefined,
    nativeId: string | undefined,
    hostTools: readonly string[] | undefined,
    seeded: SessionDescriptor | undefined,
  ): SessionDescriptor {
    const now = new Date().toISOString();
    return {
      version: PROVIDER_V3_CONTRACT_VERSION,
      sessionId: spec.sessionId,
      provider,
      ...(spec.localBackend ? { localBackend: spec.localBackend } : {}),
      cwd: spec.cwd,
      visibility: spec.visibility,
      confinement: spec.confinement,
      ...(accountIdentity ? { accountIdentity } : {}),
      title: spec.title ?? seeded?.title ?? `Session ${spec.sessionId}`,
      ...(seeded?.projectId ? { projectId: seeded.projectId } : {}),
      binding: {
        ...(seeded?.binding ?? {}),
        ...(nativeId ? { nativeId } : {}),
        ...(hostTools ? { hostTools: [...hostTools] } : {}),
      },
      ...(spec.config ? { config: structuredClone(spec.config) } : seeded?.config ? { config: structuredClone(seeded.config) } : {}),
      ...(spec.attachmentRoots ? { attachmentRoots: [...spec.attachmentRoots] } : seeded?.attachmentRoots ? { attachmentRoots: [...seeded.attachmentRoots] } : {}),
      ...(seeded?.compactedAt ? { compactedAt: seeded.compactedAt } : {}),
      createdAt: seeded?.createdAt ?? now,
      updatedAt: now,
      ...(seeded?.archivedAt ? { archivedAt: seeded.archivedAt } : {}),
      ...(seeded?.legacyConversationFile ? { legacyConversationFile: seeded.legacyConversationFile } : {}),
    };
  }
}
