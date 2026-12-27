import { spawn as nodeSpawn, type ChildProcess } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import type net from 'node:net';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import type { ManagedConfig } from '../../shared/unified.js';
import type { RuntimeSpec } from '../agents/managed/contract.js';
import type { ClaudeRuntimeProfile } from '../agents/managed/claude-preflight.js';
import type { AsyncVaultNoteWriter } from '../agents/managed/local-tools.js';
import type { LocalEndpointConfig } from '../local/endpoints.js';
import { redactSecrets } from '../agents/redact.js';
import { inspectWindowsProcess } from '../agents/managed/windows-process.js';
import {
  createProcessHost,
  prepareWindowsProcessHost,
  DEFAULT_WORKLOAD_POLICIES,
  RustWin32BrokerClient,
  sanitizeSpawnEnv,
  type BrokerEndJobResult,
  type CreateProcessHostOptions,
  type ProcessExitResult,
  type ProcessHandle,
  type ProcessHost,
  type VerifiedProcessIdentity,
} from '../process/host.js';
import {
  assertProviderId,
  driverKeyFor,
  type ProviderControlRequest,
  type ProviderControlResponse,
  type ProviderDriver,
  type ProviderHostToolCall,
  type ProviderHostToolResult,
  type ProviderSession,
  type ProviderTurnEvent,
  type ProviderTurnSink,
  type SessionNetworkGrant,
} from '../providers/v3/contract.js';
import { assertControlScope } from '../providers/v3/contract.js';
import {
  findForbiddenSecretKeyPath,
  managedNetworkChanged,
  verifyPolicyEnvelopeComplete,
  type RuntimeHostPolicyEnvelope,
} from '../providers/v3/host-policy-transport.js';
import { ProviderRegistry, type RegisterDriverOptions } from '../providers/v3/registry.js';
import type { DefaultV3DriversOptions } from '../providers/v3/index.js';
import {
  clampOrphanGraceMs,
  createClaimVerifyPipeName,
  DEFAULT_HOST_ORPHAN_GRACE_MS,
  filetimeTicksToUnixNs,
  protectOwnerOnlyWindowsDir,
  removeHostDescriptor,
  resolveCurrentHostBuildId,
  sameCanonicalExecutable,
  startWindowsPipeClientVerifier,
  type PipeClientVerifierHandle,
} from './host-descriptor.js';
import { RuntimeEventJournal } from './journal.js';
import {
  RUNTIME_HOST_PROTOCOL_VERSION,
  RuntimeHostRequestSchema,
  type CancelSessionTurnResponse,
  type ClearQuarantinedScopeResponse,
  type CloseSessionResponse,
  type DetachForRestartResponse,
  type FinalizeReattachedToolsResponse,
  type HostToolCallFrameData,
  type ListSessionsResponse,
  type QueryOperationResponse,
  type RenameSessionResponse,
  type RespondControlResponse,
  type RespondHostToolResponse,
  type RespondSessionCallbackResponse,
  type RuntimeEventType,
  type RuntimeHostEventFrame,
  type RuntimeHostRequest,
  type RuntimeHostResponse,
  type RuntimeHostSessionCallbackFrame,
  type RuntimeHostStatusSnapshot,
  type RuntimeHostToolCallFrame,
  type RuntimeJournalEvent,
  type RuntimeOperationMeta,
  type RuntimeResourceState,
  type SessionCallbackFrameData,
  type SessionCallbackKind,
  type SessionRpcSnapshot,
  type StopTurnResponse,
} from './protocol.js';
import {
  attachFramedSocket,
  createLocalIpcEndpoint,
  listenLocalIpcServer,
  timingSafeTokenEqual,
  type FramedSocketWriter,
} from './transport.js';
import { resolveRuntimeHostNodeExecutable } from './supervised-client.js';
import { HOST_BINARY_ENV } from './binary-env.js';

export interface RuntimeHostServerOptions {
  journalDir: string;
  endpoint?: string;
  authToken?: string;
  buildId?: string;
  processHost?: ProcessHost;
  processHostOptions?: CreateProcessHostOptions;
  /** Optional v3 provider drivers registered into the in-host ProviderRegistry on construction. */
  drivers?: readonly ProviderDriver[];
  /**
   * Option B (Sweep 2 Fault 7): when true, refuses live `openSession` / `dispatchSessionTurn`
   * on default-option drivers until the host child receives full route, profile, binary, policy,
   * toolBridge, vault, contextServer, and MCP parity over IPC. Capability probes (`acquireSession`
   * with `openIfMissing: false`) remain available.
   */
  defaultDriversFailClosed?: boolean;
  /** When true, unexpected disconnects during restart hold pending host-tool calls until reattach/orphan-grace. */
  persistRestart?: boolean;
  /** Optional bounded orphan-grace window (ms) when detached for service restart. */
  orphanGraceMs?: number;
  /** Lifecycle hook called whenever an authenticated client completes `hello` (used to adopt a new controller PID & cancel orphan timers). */
  onControllerHello?: (info: {
    readonly clientId: string;
    readonly verified?: boolean;
    readonly controllerPid?: number;
    readonly controllerCreatedAt?: string;
    readonly controllerCreatedAtNs?: string;
    readonly controllerExecutable?: string;
  }) => void;
  /** Lifecycle hook called on `detachForRestart` RPC; returns the effective grace window (ms). */
  onDetachForRestart?: (graceMs?: number) => number;
  /** Lifecycle hook called when an authenticated controller socket disconnects unexpectedly outside restart grace. */
  onControllerDisconnect?: () => void;
  /** Lifecycle hook called immediately before an explicit `shutdown` RPC closes the server. */
  onBeforeShutdown?: () => void;
}

interface PendingSessionCallback {
  readonly frame: SessionCallbackFrameData;
  readonly resolve: (res: { readonly ok: boolean; readonly value?: unknown; readonly error?: string }) => void;
  delivered: boolean;
}

interface HostedSessionEntry {
  readonly sessionId: string;
  readonly driver: ProviderDriver;
  readonly session: ProviderSession;
  readonly openedAt: string;
  ownerConn: ClientConnState;
  readonly pendingCallbacks: Map<string, PendingSessionCallback>;
  readonly cwd: string;
  readonly confinement: SessionRpcSnapshot['confinement'];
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
  readonly config?: Readonly<Record<string, unknown>>;
  readonly policyEnvelope?: RuntimeHostPolicyEnvelope;
  readonly policyEnvelopeDigest?: string;
  readonly allowedHostTools?: ReadonlySet<string>;
  readonly hasBackgroundShellHandoff?: boolean;
  readonly hasMcpRefused?: boolean;
  readonly hasVaultNoteWriter?: boolean;
  readonly hasUserSkills?: boolean;
  readonly hasKeptRoomCallback?: boolean;
  readonly runtimeSecrets: readonly string[];
  nativeId?: string;
}

type PendingControlResolver = (
  response: ProviderControlResponse,
) => Promise<{ readonly accepted: boolean; readonly state: 'sent' | 'resolved' }>;

interface PendingHostToolCall {
  readonly callId: string;
  readonly toolName: string;
  readonly resolve: (result: ProviderHostToolResult) => void;
  detachedFromPriorController?: boolean;
}

interface ActiveSessionTurn {
  readonly operationId: string;
  readonly orderingScope: string;
  readonly sessionId: string;
  readonly fencingEpoch: number;
  readonly session: ProviderSession;
  ownerConn: ClientConnState;
  readonly hostToolAllowlist?: ReadonlySet<string>;
  readonly pendingControls: Map<string, { readonly request: ProviderControlRequest; readonly resolve: PendingControlResolver; answering?: boolean }>;
  readonly pendingHostTools: Map<string, PendingHostToolCall>;
  readonly completedHostToolCallIds: Set<string>;
  cancelled: boolean;
}

interface ActiveOperation {
  readonly key: string;
  readonly orderingScope: string;
  readonly fencingEpoch: number;
  readonly handle: ProcessHandle;
  stopped: boolean;
  releaseConfirmed?: RuntimeResourceState;
}

interface PendingOperation {
  readonly operationId: string;
  readonly orderingScope: string;
  readonly sessionId: string;
  readonly backend: string;
  readonly fencingEpoch: number;
  readonly requestFingerprint: string;
  cancelled: boolean;
  cancelReason?: string;
  readonly settled: Promise<void>;
  readonly resolveSettled: () => void;
}

function sortedRecord(rec?: Readonly<Record<string, string>>): Array<[string, string]> | null {
  if (!rec) return null;
  return Object.entries(rec).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
}

function canonicalValue(val: unknown): unknown {
  if (Array.isArray(val)) return val.map(canonicalValue);
  if (val && typeof val === 'object') {
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(val as Record<string, unknown>).sort()) {
      out[key] = canonicalValue((val as Record<string, unknown>)[key]);
    }
    return out;
  }
  return val;
}

function computeRequestFingerprint(req: Extract<RuntimeHostRequest, { op: 'submitTurn' }>): string {
  const canonical = JSON.stringify({
    orderingScope: req.orderingScope,
    sessionId: req.sessionId,
    backend: req.backend,
    fencingEpoch: req.fencingEpoch,
    executablePath: req.executablePath,
    args: req.args,
    cwd: req.cwd,
    env: sortedRecord(req.env),
    extraEnvAllowlist: req.extraEnvAllowlist ? [...req.extraEnvAllowlist].sort() : null,
    explicitEnvOverrides: sortedRecord(req.explicitEnvOverrides),
    stdinInput: req.stdinInput ?? null,
    keepStdinOpen: req.keepStdinOpen ?? null,
    timeoutMs: req.timeoutMs ?? null,
    turnToolsEnabled: req.turnToolsEnabled ?? null,
    subscriptionAuthMode: req.subscriptionAuthMode ?? null,
    contextMetadata: req.contextMetadata ? canonicalValue(req.contextMetadata) : null,
  });
  return crypto.createHash('sha256').update(canonical).digest('hex');
}

function computeSessionTurnFingerprint(req: Extract<RuntimeHostRequest, { op: 'dispatchSessionTurn' }>): string {
  const canonical = JSON.stringify({
    orderingScope: req.orderingScope,
    sessionId: req.sessionId,
    fencingEpoch: req.fencingEpoch,
    text: req.text,
    attachmentPaths: req.attachmentPaths ?? null,
    attachmentImages: req.attachmentImages ?? null,
    hostToolNames: req.hostToolNames ? [...req.hostToolNames].sort() : null,
    visibility: req.visibility ?? null,
    timeoutMs: req.timeoutMs ?? null,
    metadata: req.metadata ? canonicalValue(req.metadata) : null,
    ...(req.context ? { context: canonicalValue(req.context) } : {}),
    ...(req.images ? { images: req.images } : {}),
    ...(req.attachmentImagesLeft ? { attachmentImagesLeft: req.attachmentImagesLeft } : {}),
    ...(req.defaultEffort ? { defaultEffort: req.defaultEffort } : {}),
    ...(req.vaultWrite ? { vaultWrite: req.vaultWrite } : {}),
    ...(req.policyEnvelope ? { policyEnvelopeDigest: req.policyEnvelope.envelopeDigest } : {}),
  });
  return crypto.createHash('sha256').update(canonical).digest('hex');
}

function sanitizeHostStderr(text: string, authToken?: string): string {
  let out = redactSecrets(text);
  if (authToken && authToken.length >= 16) {
    out = out.split(authToken).join('[REDACTED_AUTH_TOKEN]');
  }
  return out;
}

function collectRecordStringValues(rec: unknown, out: Set<string>, depth = 0): void {
  if (depth > 4 || !rec || typeof rec !== 'object') return;
  for (const [k, v] of Object.entries(rec as Record<string, unknown>)) {
    if (typeof v === 'string') {
      if (
        v.length >= 6
        && (/token|secret|key|pass|auth|bearer|header|cookie/i.test(k) || depth >= 1)
      ) {
        out.add(v);
      }
    } else if (v && typeof v === 'object') {
      if (k === 'env' || k === 'headers' || depth < 2) {
        collectRecordStringValues(v, out, depth + 1);
      }
    }
  }
}

function collectRuntimeSecretStrings(input: {
  readonly mcpServers?: Readonly<Record<string, unknown>>;
  readonly contextServer?: { readonly env?: Readonly<Record<string, string>> };
  readonly toolBridge?: { readonly env?: Readonly<Record<string, string>> };
  readonly emptyBridge?: { readonly env?: Readonly<Record<string, string>> };
}): readonly string[] {
  const out = new Set<string>();
  if (input.mcpServers) collectRecordStringValues(input.mcpServers, out, 0);
  if (input.contextServer?.env) collectRecordStringValues(input.contextServer.env, out, 1);
  if (input.toolBridge?.env) collectRecordStringValues(input.toolBridge.env, out, 1);
  if (input.emptyBridge?.env) collectRecordStringValues(input.emptyBridge.env, out, 1);
  return [...out].sort((a, b) => b.length - a.length);
}

function scrubRuntimeSecrets(text: string, secrets: readonly string[]): string {
  let out = redactSecrets(text);
  for (const s of secrets) {
    if (s.length >= 6 && out.includes(s)) {
      out = out.split(s).join('[redacted]');
    }
  }
  return out;
}

function scrubTurnEventSecrets(event: ProviderTurnEvent, secrets: readonly string[]): ProviderTurnEvent {
  if (secrets.length === 0) return event;
  if (event.kind === 'text') {
    return { ...event, text: scrubRuntimeSecrets(event.text, secrets) };
  }
  if (event.kind === 'diagnostic') {
    return { ...event, text: scrubRuntimeSecrets(event.text, secrets) };
  }
  if (event.kind === 'state' && event.detail !== undefined) {
    return { ...event, detail: scrubRuntimeSecrets(event.detail, secrets) };
  }
  if (event.kind === 'tool' && event.text !== undefined) {
    return { ...event, text: scrubRuntimeSecrets(event.text, secrets) };
  }
  if (event.kind === 'change') {
    return { ...event, summary: scrubRuntimeSecrets(event.summary, secrets) };
  }
  return event;
}

interface ClientConnState {
  authenticated: boolean;
  clientId?: string;
  pendingClaim?: {
    readonly nonce: string;
    readonly verifier: PipeClientVerifierHandle;
  };
  readonly writer: FramedSocketWriter;
  readonly subscribedOps: Set<string>;
}

const activeJournalLocks = new Set<string>();

interface SelfProcessIdentity {
  readonly createdAt?: string;
  readonly executable: string;
}

interface ParsedRuntimeHostLock {
  readonly pid: number;
  readonly createdAt?: string;
  readonly executable?: string;
  readonly acquiredAt?: string;
  readonly endpoint?: string;
}

let cachedSelfIdentityPromise: Promise<SelfProcessIdentity> | undefined;

function canonicalPathForCompare(targetPath: string): string {
  const resolved = path.resolve(targetPath);
  try {
    const real = fs.realpathSync.native ? fs.realpathSync.native(resolved) : fs.realpathSync(resolved);
    return process.platform === 'win32' ? real.toLowerCase() : real;
  } catch {
    return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
  }
}

function isPathWithinRoot(childPath: string, rootPath: string): boolean {
  const child = canonicalPathForCompare(childPath);
  const root = canonicalPathForCompare(rootPath);
  if (child === root) return true;
  const rel = path.relative(root, child);
  return rel !== '' && !rel.startsWith('..') && !path.isAbsolute(rel);
}

function getSelfProcessIdentity(): Promise<SelfProcessIdentity> {
  if (!cachedSelfIdentityPromise) {
    cachedSelfIdentityPromise = (async () => {
      if (process.platform === 'win32') {
        const obs = await inspectWindowsProcess(process.pid).catch(() => undefined);
        if (obs?.state === 'same' && obs.identity) {
          return {
            createdAt: obs.identity.createdAt,
            executable: obs.identity.executable,
          };
        }
      }
      return { executable: process.execPath };
    })();
  }
  return cachedSelfIdentityPromise;
}

function parseRuntimeHostLockFile(rawText: string): ParsedRuntimeHostLock | undefined {
  const trimmed = rawText.trim();
  if (!trimmed) return undefined;
  if (/^\d+$/.test(trimmed)) {
    const barePid = Number(trimmed);
    return Number.isInteger(barePid) && barePid > 0 ? { pid: barePid } : undefined;
  }
  try {
    const parsed: unknown = JSON.parse(trimmed);
    if (typeof parsed === 'number' && Number.isInteger(parsed) && parsed > 0) {
      return { pid: parsed };
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return undefined;
    const rec = parsed as Record<string, unknown>;
    if (typeof rec.pid !== 'number' || !Number.isInteger(rec.pid) || rec.pid <= 0) return undefined;
    return {
      pid: rec.pid,
      ...(typeof rec.createdAt === 'string' && rec.createdAt.trim() ? { createdAt: rec.createdAt.trim() } : {}),
      ...(typeof rec.executable === 'string' && rec.executable.trim() ? { executable: rec.executable.trim() } : {}),
      ...(typeof rec.acquiredAt === 'string' && rec.acquiredAt.trim() ? { acquiredAt: rec.acquiredAt.trim() } : {}),
      ...(typeof rec.endpoint === 'string' && rec.endpoint.trim() ? { endpoint: rec.endpoint.trim() } : {}),
    };
  } catch {
    return undefined;
  }
}

async function isExistingLockOwnerLive(existing: ParsedRuntimeHostLock): Promise<boolean> {
  if (!Number.isInteger(existing.pid) || existing.pid <= 0) return false;
  if (process.platform === 'win32') {
    const obs = await inspectWindowsProcess(existing.pid).catch(() => undefined);
    if (!obs) return isHostPidAlive(existing.pid);
    if (obs.state === 'gone' || obs.state === 'reused') return false;
    if (obs.state === 'same' && obs.identity) {
      if (existing.createdAt && obs.identity.createdAt !== existing.createdAt) {
        return false;
      }
      if (existing.executable && canonicalPathForCompare(obs.identity.executable) !== canonicalPathForCompare(existing.executable)) {
        return false;
      }
      return true;
    }
    // Inaccessible live process: fail conservative if OS reports PID alive.
    return isHostPidAlive(existing.pid);
  }
  return isHostPidAlive(existing.pid);
}

function policyIncompleteError(message: string): Error & { code: 'RUNTIME_HOST_POLICY_INCOMPLETE'; noRuntimeEffects: true } {
  return Object.assign(new Error(message), {
    code: 'RUNTIME_HOST_POLICY_INCOMPLETE' as const,
    noRuntimeEffects: true as const,
  });
}

function narrowRootsWithinEnvelope(requested: readonly string[] | undefined, envelopeRoots: readonly string[]): string[] {
  if (!requested || requested.length === 0) return [...envelopeRoots];
  if (envelopeRoots.length === 0) return [];
  return requested.filter((root) => envelopeRoots.some((bound) => isPathWithinRoot(root, bound)));
}

function mergeProtectedRoots(requested: readonly string[] | undefined, envelopeProtected: readonly string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const root of [...envelopeProtected, ...(requested ?? [])]) {
    const key = canonicalPathForCompare(root);
    if (!seen.has(key)) {
      seen.add(key);
      out.push(root);
    }
  }
  return out;
}

function narrowHostTools(requested: readonly string[] | undefined, envelopeTools: readonly string[]): string[] {
  const allowed = new Set(envelopeTools);
  if (!requested) return [...allowed];
  return requested.filter((tool) => allowed.has(tool));
}

function buildSessionNetworkGrant(envelope: RuntimeHostPolicyEnvelope): SessionNetworkGrant {
  if (envelope.networkGrant.mode === 'off') {
    return {
      granted: false,
      covered: () => false,
      scopes: [],
      grant: () => { /* policy envelope network grant is immutable in runtime host */ },
    };
  }
  if (envelope.networkGrant.mode === 'managed-turn') {
    // The host validates session, operation and grant again before dispatch. Provider-specific
    // restrictions (including Claude's configured domains) still apply inside that turn.
    const { operationId, grantId } = envelope.networkGrant;
    return { granted: true, operationId, grantId, covered: () => true, scopes: [], grant: () => undefined };
  }
  const allowedDestinations = new Set(envelope.networkGrant.destinations.map((d) => d.trim().toLowerCase()));
  return {
    granted: true,
    destinationOnly: true,
    covered: (request) => Boolean(request.host && allowedDestinations.has(request.host.trim().toLowerCase())),
    scopes: ['run'],
    grant: () => { /* policy envelope network grant is immutable in runtime host */ },
  };
}

function isHostPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'EPERM';
  }
}

/**
 * Out-of-process-capable Lattice Runtime Host (`lattice-runtime-host`).
 * Contains ZERO `electron` imports so provider turns survive UI/renderer disconnect and reconnect cleanly
 * over authenticated local IPC (Win32 Named Pipe / POSIX 0o600 UDS) with durable NDJSON event replay.
 */
export class RuntimeHostServer {
  readonly endpoint: string;
  readonly authToken: string;
  readonly buildId: string;
  readonly journal: RuntimeEventJournal;
  private readonly journalDir: string;
  private lockFilePath: string | undefined;
  private lockOwned = false;
  private readonly ownsProcessHost: boolean;
  private processHost: ProcessHost | undefined;
  private readonly processHostOptions: CreateProcessHostOptions | undefined;
  private server: net.Server | undefined;
  private readonly scopeEpochs: Map<string, number>;
  private readonly quarantinedScopes: Map<
    string,
    {
      readonly blockedEpoch: number;
      readonly reason: string;
      readonly unconfirmedDescendants?: boolean;
      readonly persistedAcrossRestart?: boolean;
    }
  >;
  private readonly quarantineStoreCorrupt: string | undefined;
  private readonly scopeEpochGates = new Map<string, Promise<void>>();
  private readonly activeOps = new Map<string, ActiveOperation>();
  private readonly pendingOps = new Map<string, PendingOperation>();
  private readonly sessionRegistry = new ProviderRegistry();
  private readonly defaultDriversFailClosed: boolean;
  private readonly serverOptions: RuntimeHostServerOptions;
  private readonly sessions = new Map<string, HostedSessionEntry>();
  private readonly activeSessionTurns = new Map<string, ActiveSessionTurn>();
  private readonly ownerConnWaiters = new Map<string, Set<() => void>>();
  private readonly subscribers = new Map<string, Set<FramedSocketWriter>>();
  private readonly clients = new Set<ClientConnState>();
  private restartGraceActive = false;
  private closed = false;

  constructor(options: RuntimeHostServerOptions) {
    this.serverOptions = options;
    this.endpoint = options.endpoint ?? createLocalIpcEndpoint('lattice-runtime-host');
    this.authToken = options.authToken ?? crypto.randomBytes(32).toString('hex');
    this.buildId = options.buildId
      ?? (process.env.LATTICE_RUNTIME_HOST_BUILD_ID?.trim() || undefined)
      ?? resolveCurrentHostBuildId(path.dirname(fileURLToPath(import.meta.url)));
    this.journalDir = path.resolve(options.journalDir);
    this.journal = new RuntimeEventJournal(this.journalDir);
    this.ownsProcessHost = !options.processHost;
    this.processHost = options.processHost;
    this.processHostOptions = options.processHostOptions;
    this.defaultDriversFailClosed = options.defaultDriversFailClosed ?? false;
    if (options.drivers) {
      for (const driver of options.drivers) {
        this.sessionRegistry.register(driver);
      }
    }
    this.scopeEpochs = this.journal.loadScopeEpochs();
    const loadedQuarantine = this.journal.loadQuarantinedScopes();
    this.quarantinedScopes = loadedQuarantine.scopes;
    this.quarantineStoreCorrupt = loadedQuarantine.corrupt
      ? (loadedQuarantine.corruptReason ?? 'fenced-scopes.json is unreadable or corrupt')
      : undefined;
    // Recover highest fencing epoch AND reconcile orphaned 'starting'/'running' records from a previous dead host (R3).
    const nowIso = new Date().toISOString();
    for (const meta of this.journal.listAllMeta()) {
      const prev = this.scopeEpochs.get(meta.orderingScope) ?? -1;
      if (meta.fencingEpoch > prev) {
        this.scopeEpochs.set(meta.orderingScope, meta.fencingEpoch);
      }
      if (meta.status === 'starting' || meta.status === 'running') {
        this.journal.writeMeta({
          ...meta,
          status: 'unknown',
          executionEnded: false,
          resourceState: 'release_unconfirmed',
          error: 'Runtime host restarted while operation was in progress; outcome unknown.',
          updatedAt: nowIso,
        });
      }
    }
  }

  /** Registers a v3 provider driver inside the runtime host (runs startup capability validation). */
  registerSessionDriver(driver: ProviderDriver, options?: RegisterDriverOptions): void {
    this.sessionRegistry.register(driver, options);
  }

  /** Exposes the host's startup-validated v3 ProviderRegistry. */
  getSessionRegistry(): ProviderRegistry {
    return this.sessionRegistry;
  }

  /**
   * Returns sanitized host-side operational counters (strictly omitting raw PIDs, pipe names,
   * tokens, and unredacted stderr tails).
   */
  getHostStatus(): RuntimeHostStatusSnapshot {
    const health = this.journal.summarizeHealth();
    return {
      activeTurnCount: this.activeOps.size + this.activeSessionTurns.size,
      pendingTurnCount: this.pendingOps.size,
      uncertainCount: health.unknownCount,
      quarantinedScopeCount: this.quarantineStoreCorrupt
        ? Math.max(1, this.quarantinedScopes.size)
        : this.quarantinedScopes.size,
      quarantinedScopes: [...this.quarantinedScopes.keys()].sort(),
      quarantineStoreCorrupt: Boolean(this.quarantineStoreCorrupt),
      knownOperationCount: health.knownOperationCount,
      openSessionCount: this.sessions.size,
      ...(this.processHost ? { processBackend: this.processHost.health().backend } : {}),
    };
  }

  private async acquireJournalLock(): Promise<void> {
    const normDir = process.platform === 'win32' ? this.journalDir.toLowerCase() : this.journalDir;
    if (activeJournalLocks.has(normDir)) {
      throw Object.assign(
        new Error('Another lattice-runtime-host instance already owns this journal directory.'),
        { code: 'HOST_LOCKED' },
      );
    }
    fs.mkdirSync(this.journalDir, { recursive: true, mode: 0o700 });
    if (process.platform === 'win32') {
      protectOwnerOnlyWindowsDir(this.journalDir);
    } else {
      try { fs.chmodSync(this.journalDir, 0o700); } catch { /* best effort */ }
    }
    const lockPath = path.join(this.journalDir, 'runtime-host.lock');
    const selfIdentity = await getSelfProcessIdentity();
    const lockPayload = JSON.stringify({
      pid: process.pid,
      ...(selfIdentity.createdAt ? { createdAt: selfIdentity.createdAt } : {}),
      executable: selfIdentity.executable,
      acquiredAt: new Date().toISOString(),
      endpoint: this.endpoint,
    });

    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        const fd = fs.openSync(lockPath, 'wx', 0o600);
        try {
          fs.writeFileSync(fd, lockPayload, 'utf8');
        } finally {
          fs.closeSync(fd);
        }
        activeJournalLocks.add(normDir);
        this.lockFilePath = lockPath;
        this.lockOwned = true;
        return;
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw err;
        let existingRaw: string;
        try {
          existingRaw = fs.readFileSync(lockPath, 'utf8');
        } catch (readErr) {
          if ((readErr as NodeJS.ErrnoException).code === 'ENOENT') {
            continue;
          }
          existingRaw = '';
        }
        const existing = parseRuntimeHostLockFile(existingRaw);
        if (existing && (await isExistingLockOwnerLive(existing))) {
          throw Object.assign(
            new Error(`Another lattice-runtime-host already owns this journal directory (pid=${existing.pid}).`),
            { code: 'HOST_LOCKED' },
          );
        }
        // Atomically reclaim the stale/PID-reused lock by verifying contents unchanged and renaming aside before unlink.
        try {
          const currentRaw = fs.readFileSync(lockPath, 'utf8');
          if (currentRaw === existingRaw) {
            const stalePath = `${lockPath}.stale.${process.pid}.${crypto.randomBytes(4).toString('hex')}`;
            fs.renameSync(lockPath, stalePath);
            try { fs.rmSync(stalePath, { force: true }); } catch { /* ignore cleanup error */ }
          }
        } catch {
          // Another contender reclaimed or released it; retry exclusive wx open.
        }
      }
    }
    throw Object.assign(
      new Error('Failed to acquire exclusive lock for lattice-runtime-host journal directory.'),
      { code: 'HOST_LOCKED' },
    );
  }

  private releaseJournalLock(): void {
    if (!this.lockOwned) return;
    this.lockOwned = false;
    const normDir = process.platform === 'win32' ? this.journalDir.toLowerCase() : this.journalDir;
    activeJournalLocks.delete(normDir);
    const lockPath = this.lockFilePath;
    this.lockFilePath = undefined;
    if (!lockPath) return;
    try {
      const parsed = parseRuntimeHostLockFile(fs.readFileSync(lockPath, 'utf8'));
      if (parsed && parsed.pid === process.pid && (!parsed.endpoint || parsed.endpoint === this.endpoint)) {
        fs.rmSync(lockPath, { force: true });
      }
    } catch {
      // Lock file already removed or replaced.
    }
  }

  getProcessHost(): ProcessHost | undefined {
    return this.processHost;
  }

  /** The standalone host can verify its own identity while loading the drivers.
   * The journal and the listener still open only in start(). */
  async prepareIdentity(): Promise<void> {
    if (process.platform === 'win32' && !this.processHost) {
      this.processHost = await prepareWindowsProcessHost(this.processHostOptions);
    }
    await getSelfProcessIdentity();
  }

  async start(): Promise<{ endpoint: string; pid: number }> {
    await this.acquireJournalLock();
    try {
      try { this.journal.pruneCompletedOperations(); } catch { /* best effort */ }
      if (!this.processHost) {
        this.processHost = await createProcessHost(this.processHostOptions);
      }
      this.server = await listenLocalIpcServer(this.endpoint, (socket) => this.handleConnection(socket));
      return { endpoint: this.endpoint, pid: process.pid };
    } catch (err) {
      this.releaseJournalLock();
      throw err;
    }
  }

  private handleConnection(socket: net.Socket): void {
    const state: ClientConnState = {
      authenticated: false,
      writer: null as unknown as FramedSocketWriter,
      subscribedOps: new Set<string>(),
    };

    const writer = attachFramedSocket(socket, {
      onFrame: (rawObj) => {
        void this.handleFrame(state, rawObj);
      },
      onClose: () => {
        state.pendingClaim?.verifier.cancel();
        state.pendingClaim = undefined;
        for (const opId of state.subscribedOps) {
          const set = this.subscribers.get(opId);
          set?.delete(writer);
          if (set && set.size === 0) this.subscribers.delete(opId);
        }
        state.subscribedOps.clear();
        // During restart grace (or crash restart on a persistent host), hold pending host-tool calls
        // instead of failing them immediately so a reattached controller can replay persisted completed
        // tool receipts before finalization.
        const preserveForRestart = (this.restartGraceActive || this.serverOptions.persistRestart === true) && !this.closed;
        for (const turn of this.activeSessionTurns.values()) {
          if (turn.ownerConn !== state) continue;
          if (preserveForRestart) {
            for (const pendingTool of turn.pendingHostTools.values()) {
              pendingTool.detachedFromPriorController = true;
            }
            continue;
          }
          for (const [callId, pendingTool] of [...turn.pendingHostTools]) {
            turn.pendingHostTools.delete(callId);
            pendingTool.resolve({
              callId,
              success: false,
              text: 'Host tool caller disconnected before responding.',
            });
          }
        }
        if (!preserveForRestart) {
          for (const hosted of this.sessions.values()) {
            if (hosted.ownerConn !== state) continue;
            for (const [cbId, pendingCb] of [...hosted.pendingCallbacks]) {
              hosted.pendingCallbacks.delete(cbId);
              pendingCb.resolve({ ok: false, error: 'Session callback controller disconnected.' });
            }
          }
        }
        this.clients.delete(state);
        if (state.authenticated && !this.restartGraceActive && !this.closed) {
          this.serverOptions.onControllerDisconnect?.();
        }
      },
    }, { protocolVersion: RUNTIME_HOST_PROTOCOL_VERSION });
    (state as { writer: FramedSocketWriter }).writer = writer;
    this.clients.add(state);
  }

  private sendResponse(writer: FramedSocketWriter, resp: RuntimeHostResponse): void {
    writer.writeFrame(resp);
  }

  private broadcastEvent(event: RuntimeJournalEvent): void {
    const subs = this.subscribers.get(event.operationId);
    if (!subs || subs.size === 0) return;
    const frame: RuntimeHostEventFrame = {
      protocolVersion: RUNTIME_HOST_PROTOCOL_VERSION,
      event: 'operation_event',
      data: event,
    };
    for (const writer of [...subs]) {
      if (!writer.writeFrame(frame)) {
        subs.delete(writer);
      }
    }
  }

  private appendAndBroadcast(operationId: string, type: RuntimeEventType, payload: unknown): RuntimeJournalEvent {
    const evt = this.journal.appendEvent(operationId, type, payload);
    this.broadcastEvent(evt);
    return evt;
  }

  private async handleFrame(conn: ClientConnState, rawObj: unknown): Promise<void> {
    const rawId = typeof (rawObj as Record<string, unknown>)?.id === 'number' ? ((rawObj as Record<string, unknown>).id as number) : 0;
    const parsed = RuntimeHostRequestSchema.safeParse(rawObj);
    if (!parsed.success) {
      const rawRecord = rawObj && typeof rawObj === 'object' && !Array.isArray(rawObj)
        ? (rawObj as Record<string, unknown>)
        : undefined;
      const isPolicyOp =
        rawRecord?.op === 'acquireSession'
        || rawRecord?.op === 'openSession'
        || rawRecord?.op === 'dispatchSessionTurn';
      const onlyPolicyEnvelopeIssues =
        isPolicyOp
        && parsed.error.issues.length > 0
        && parsed.error.issues.every((issue) => issue.path[0] === 'policyEnvelope');
      if (onlyPolicyEnvelopeIssues) {
        const check = verifyPolicyEnvelopeComplete(rawRecord?.policyEnvelope);
        this.sendResponse(conn.writer, {
          protocolVersion: RUNTIME_HOST_PROTOCOL_VERSION,
          id: rawId,
          ok: false,
          error: {
            code: 'RUNTIME_HOST_POLICY_INCOMPLETE',
            message: check.ok ? (parsed.error.issues[0]?.message ?? 'Invalid policyEnvelope.') : check.reason,
            noRuntimeEffects: true,
          },
        });
        return;
      }
      this.sendResponse(conn.writer, {
        protocolVersion: RUNTIME_HOST_PROTOCOL_VERSION,
        id: rawId,
        ok: false,
        error: {
          code: 'INVALID_REQUEST',
          message: parsed.error.issues[0]?.message ?? 'Invalid runtime-host request.',
        },
      });
      return;
    }

    const req: RuntimeHostRequest = parsed.data;
    if (req.op === 'hello') {
      if (!timingSafeTokenEqual(this.authToken, req.authToken)) {
        this.sendResponse(conn.writer, {
          protocolVersion: RUNTIME_HOST_PROTOCOL_VERSION,
          id: req.id,
          ok: false,
          error: { code: 'UNAUTHORIZED', message: 'Invalid runtime-host authentication token.' },
        });
        conn.writer.close();
        return;
      }
      conn.authenticated = true;
      conn.clientId = req.clientId;
      if (!req.deferControllerClaim && !this.restartGraceActive) {
        this.serverOptions.onControllerHello?.({
          clientId: req.clientId,
          verified: false,
          ...(req.controllerPid !== undefined ? { controllerPid: req.controllerPid } : {}),
          ...(req.controllerCreatedAt ? { controllerCreatedAt: req.controllerCreatedAt } : {}),
          ...(req.controllerExecutable ? { controllerExecutable: req.controllerExecutable } : {}),
        });
      }
      this.sendResponse(conn.writer, {
        protocolVersion: RUNTIME_HOST_PROTOCOL_VERSION,
        id: req.id,
        ok: true,
        value: { authenticated: true, hostPid: process.pid, protocolVersion: RUNTIME_HOST_PROTOCOL_VERSION, buildId: this.buildId },
      });
      return;
    }

    if (!conn.authenticated) {
      this.sendResponse(conn.writer, {
        protocolVersion: RUNTIME_HOST_PROTOCOL_VERSION,
        id: req.id,
        ok: false,
        error: { code: 'UNAUTHORIZED', message: 'Client must authenticate with hello before issuing commands.' },
      });
      conn.writer.close();
      return;
    }

    try {
      switch (req.op) {
        case 'claimChallenge': {
          conn.pendingClaim?.verifier.cancel();
          conn.pendingClaim = undefined;
          if (process.platform !== 'win32') {
            this.sendResponse(conn.writer, {
              protocolVersion: RUNTIME_HOST_PROTOCOL_VERSION,
              id: req.id,
              ok: true,
              value: { required: false },
            });
            return;
          }
          const challengeNonce = crypto.randomBytes(16).toString('hex');
          const verifyPipe = createClaimVerifyPipeName('lattice-claim-rh');
          const verifier = startWindowsPipeClientVerifier(verifyPipe, challengeNonce);
          try {
            await verifier.ready;
          } catch (err) {
            verifier.cancel();
            throw Object.assign(
              new Error(`Could not initialize controller claim verification pipe: ${err instanceof Error ? err.message : String(err)}`),
              { code: 'CONTROLLER_IDENTITY_UNVERIFIED' },
            );
          }
          conn.pendingClaim = { nonce: challengeNonce, verifier };
          this.sendResponse(conn.writer, {
            protocolVersion: RUNTIME_HOST_PROTOCOL_VERSION,
            id: req.id,
            ok: true,
            value: { required: true, verifyPipe, challengeNonce },
          });
          return;
        }
        case 'claimController': {
          if (process.platform === 'win32') {
            const pending = conn.pendingClaim;
            conn.pendingClaim = undefined;
            if (!pending || !req.challengeNonce || !timingSafeTokenEqual(pending.nonce, req.challengeNonce)) {
              pending?.verifier.cancel();
              throw Object.assign(
                new Error('Controller claim requires a valid kernel pipe challenge proof.'),
                { code: 'CONTROLLER_IDENTITY_UNVERIFIED' },
              );
            }
            const peer = await pending.verifier.result;
            if (!peer.ok) {
              throw Object.assign(
                new Error(`Controller pipe client verification failed (${peer.reason}).`),
                { code: 'CONTROLLER_IDENTITY_UNVERIFIED' },
              );
            }
            if (req.controllerPid !== undefined && req.controllerPid !== peer.pid) {
              throw Object.assign(
                new Error(`Claimed controllerPid ${req.controllerPid} does not match kernel pipe client PID ${peer.pid}.`),
                { code: 'CONTROLLER_IDENTITY_MISMATCH' },
              );
            }
            if (req.controllerCreatedAt && peer.createdAt && req.controllerCreatedAt !== peer.createdAt) {
              throw Object.assign(
                new Error('Claimed controllerCreatedAt does not match kernel pipe client identity.'),
                { code: 'CONTROLLER_IDENTITY_MISMATCH' },
              );
            }
            if (req.controllerExecutable && peer.executable && !sameCanonicalExecutable(req.controllerExecutable, peer.executable)) {
              throw Object.assign(
                new Error('Claimed controllerExecutable does not match kernel pipe client identity.'),
                { code: 'CONTROLLER_IDENTITY_MISMATCH' },
              );
            }
            this.restartGraceActive = false;
            this.serverOptions.onControllerHello?.({
              clientId: conn.clientId ?? 'controller',
              verified: true,
              controllerPid: peer.pid,
              ...(peer.createdAt ? { controllerCreatedAt: peer.createdAt } : {}),
              ...(peer.createdAtNs ? { controllerCreatedAtNs: peer.createdAtNs } : {}),
              ...(peer.executable ? { controllerExecutable: peer.executable } : {}),
            });
          } else {
            this.restartGraceActive = false;
            this.serverOptions.onControllerHello?.({
              clientId: conn.clientId ?? 'controller',
              verified: true,
              ...(req.controllerPid !== undefined ? { controllerPid: req.controllerPid } : {}),
              ...(req.controllerCreatedAt ? { controllerCreatedAt: req.controllerCreatedAt } : {}),
              ...(req.controllerExecutable ? { controllerExecutable: req.controllerExecutable } : {}),
            });
          }
          this.rebindSessionOwnerConn(conn);
          this.sendResponse(conn.writer, {
            protocolVersion: RUNTIME_HOST_PROTOCOL_VERSION,
            id: req.id,
            ok: true,
            value: { claimed: true, hostPid: process.pid },
          });
          return;
        }
        case 'detachForRestart': {
          this.restartGraceActive = true;
          const graceMs = this.serverOptions.onDetachForRestart
            ? this.serverOptions.onDetachForRestart(req.graceMs)
            : clampOrphanGraceMs(req.graceMs, this.serverOptions.orphanGraceMs ?? DEFAULT_HOST_ORPHAN_GRACE_MS);
          const value: DetachForRestartResponse = {
            detached: true,
            graceMs,
            activeOperations: this.activeOps.size + this.activeSessionTurns.size,
            openSessions: this.sessions.size,
          };
          this.sendResponse(conn.writer, {
            protocolVersion: RUNTIME_HOST_PROTOCOL_VERSION,
            id: req.id,
            ok: true,
            value,
          });
          return;
        }
        case 'claudeWriter': {
          // A completed turn may leave the SDK's persistent child open. Only its current controller
          // can ask for the live handle, and only for this exact conversation and native binding.
          const entry = this.sessions.get(req.sessionId);
          const owned = entry && entry.ownerConn === conn && entry.session.provider === 'claude'
            && entry.session.sessionId === req.sessionId && (entry.nativeId ?? entry.session.nativeId) === req.nativeId
            ? entry.session.ownedProcesses?.() ?? [] : [];
          this.sendResponse(conn.writer, {
            protocolVersion: RUNTIME_HOST_PROTOCOL_VERSION, id: req.id, ok: true,
            value: owned.map(({ pid, createdAt, executable }) => ({ pid, createdAt, executable })),
          });
          return;
        }
        case 'listSessions': {
          const activeOperations: RuntimeOperationMeta[] = [];
          const seenOps = new Set<string>();
          for (const opId of [...this.activeSessionTurns.keys(), ...this.activeOps.keys()]) {
            if (seenOps.has(opId)) continue;
            seenOps.add(opId);
            const meta = this.journal.readMeta(opId);
            if (meta) activeOperations.push(meta);
          }
          const value: ListSessionsResponse = {
            sessions: [...this.sessions.values()].map((entry) => this.sessionSnapshot(entry)),
            activeOperations,
          };
          this.sendResponse(conn.writer, {
            protocolVersion: RUNTIME_HOST_PROTOCOL_VERSION,
            id: req.id,
            ok: true,
            value,
          });
          return;
        }
        case 'ping': {
          this.sendResponse(conn.writer, {
            protocolVersion: RUNTIME_HOST_PROTOCOL_VERSION,
            id: req.id,
            ok: true,
            value: { pong: true, hostPid: process.pid, buildId: this.buildId, activeOperations: this.activeOps.size + this.activeSessionTurns.size },
          });
          return;
        }
        case 'getStatus': {
          this.sendResponse(conn.writer, {
            protocolVersion: RUNTIME_HOST_PROTOCOL_VERSION,
            id: req.id,
            ok: true,
            value: this.getHostStatus(),
          });
          return;
        }
        case 'submitTurn': {
          const meta = await this.handleSubmitTurn(req);
          this.sendResponse(conn.writer, {
            protocolVersion: RUNTIME_HOST_PROTOCOL_VERSION,
            id: req.id,
            ok: true,
            value: meta,
          });
          return;
        }
        case 'sendInput': {
          const written = this.handleSendInput(req.operationId, req.data, req.endStdin);
          this.sendResponse(conn.writer, {
            protocolVersion: RUNTIME_HOST_PROTOCOL_VERSION,
            id: req.id,
            ok: true,
            value: written,
          });
          return;
        }
        case 'queryOperation': {
          const res = this.handleQueryOperation(req.operationId, req.includeEventsAfterSeq);
          this.sendResponse(conn.writer, {
            protocolVersion: RUNTIME_HOST_PROTOCOL_VERSION,
            id: req.id,
            ok: true,
            value: res,
          });
          return;
        }
        case 'subscribe': {
          const afterSeq = req.afterSeq ?? 0;
          const replayed = this.journal.replayFrom(req.operationId, afterSeq);
          const meta = this.journal.readMeta(req.operationId);
          // R4: Register live subscribers for 'starting', in-flight pending ops, and active session turns.
          if (
            !meta
            || meta.status === 'starting'
            || meta.status === 'running'
            || this.pendingOps.has(req.operationId)
            || this.activeSessionTurns.has(req.operationId)
          ) {
            let set = this.subscribers.get(req.operationId);
            if (!set) {
              set = new Set<FramedSocketWriter>();
              this.subscribers.set(req.operationId, set);
            }
            set.add(conn.writer);
            conn.subscribedOps.add(req.operationId);
          }
          const activeTurn = this.activeSessionTurns.get(req.operationId);
          if (activeTurn && activeTurn.ownerConn.writer.destroyed) {
            activeTurn.ownerConn = conn;
            this.wakeOwnerConnWaiters(req.operationId);
          }
          this.rebindSessionOwnerConn(conn, { flushCallbacksForSessionId: activeTurn?.sessionId });
          const pendingControls = activeTurn ? [...activeTurn.pendingControls.values()].map((p) => p.request) : [];
          this.sendResponse(conn.writer, {
            protocolVersion: RUNTIME_HOST_PROTOCOL_VERSION,
            id: req.id,
            ok: true,
            value: {
              subscribed: true,
              replayedCount: replayed.length,
              status: meta?.status ?? 'not_received',
              ...(pendingControls.length > 0 ? { pendingControls } : {}),
            },
          });
          for (const evt of replayed) {
            const frame: RuntimeHostEventFrame = {
              protocolVersion: RUNTIME_HOST_PROTOCOL_VERSION,
              event: 'operation_event',
              data: evt,
            };
            if (!conn.writer.writeFrame(frame)) break;
          }
          return;
        }
        case 'stopTurn': {
          const stopped = await this.handleStopTurn(req.operationId, req.reason);
          this.sendResponse(conn.writer, {
            protocolVersion: RUNTIME_HOST_PROTOCOL_VERSION,
            id: req.id,
            ok: true,
            value: stopped,
          });
          return;
        }
        case 'acquireSession': {
          const snap = await this.handleAcquireSession(conn, req);
          this.sendResponse(conn.writer, {
            protocolVersion: RUNTIME_HOST_PROTOCOL_VERSION,
            id: req.id,
            ok: true,
            value: snap,
          });
          return;
        }
        case 'openSession': {
          const snap = await this.handleOpenSession(conn, req);
          this.sendResponse(conn.writer, {
            protocolVersion: RUNTIME_HOST_PROTOCOL_VERSION,
            id: req.id,
            ok: true,
            value: snap,
          });
          return;
        }
        case 'dispatchSessionTurn': {
          const meta = await this.handleDispatchSessionTurn(conn, req);
          this.sendResponse(conn.writer, {
            protocolVersion: RUNTIME_HOST_PROTOCOL_VERSION,
            id: req.id,
            ok: true,
            value: meta,
          });
          return;
        }
        case 'respondControl': {
          const res = await this.handleRespondControl(req, conn);
          this.sendResponse(conn.writer, {
            protocolVersion: RUNTIME_HOST_PROTOCOL_VERSION,
            id: req.id,
            ok: true,
            value: res,
          });
          return;
        }
        case 'cancelSessionTurn': {
          const res = await this.handleCancelSessionTurn(req);
          this.sendResponse(conn.writer, {
            protocolVersion: RUNTIME_HOST_PROTOCOL_VERSION,
            id: req.id,
            ok: true,
            value: res,
          });
          return;
        }
        case 'renameSession': {
          const res = await this.handleRenameSession(req);
          this.sendResponse(conn.writer, {
            protocolVersion: RUNTIME_HOST_PROTOCOL_VERSION,
            id: req.id,
            ok: true,
            value: res,
          });
          return;
        }
        case 'closeSession': {
          const res = await this.handleCloseSession(req);
          this.sendResponse(conn.writer, {
            protocolVersion: RUNTIME_HOST_PROTOCOL_VERSION,
            id: req.id,
            ok: true,
            value: res,
          });
          return;
        }
        case 'respondHostTool': {
          const res = this.handleRespondHostTool(conn, req);
          this.sendResponse(conn.writer, {
            protocolVersion: RUNTIME_HOST_PROTOCOL_VERSION,
            id: req.id,
            ok: true,
            value: res,
          });
          return;
        }
        case 'finalizeReattachedTools': {
          const res = this.handleFinalizeReattachedTools(conn, req);
          this.sendResponse(conn.writer, {
            protocolVersion: RUNTIME_HOST_PROTOCOL_VERSION,
            id: req.id,
            ok: true,
            value: res,
          });
          return;
        }
        case 'respondSessionCallback': {
          const res = this.handleRespondSessionCallback(req);
          this.sendResponse(conn.writer, {
            protocolVersion: RUNTIME_HOST_PROTOCOL_VERSION,
            id: req.id,
            ok: true,
            value: res,
          });
          return;
        }
        case 'clearQuarantinedScope': {
          const res = this.handleClearQuarantinedScope(req);
          this.sendResponse(conn.writer, {
            protocolVersion: RUNTIME_HOST_PROTOCOL_VERSION,
            id: req.id,
            ok: true,
            value: res,
          });
          return;
        }
        case 'shutdown': {
          this.serverOptions.onBeforeShutdown?.();
          this.sendResponse(conn.writer, {
            protocolVersion: RUNTIME_HOST_PROTOCOL_VERSION,
            id: req.id,
            ok: true,
            value: { shuttingDown: true },
          });
          setImmediate(() => {
            void this.close();
          });
          return;
        }
      }
    } catch (err) {
      const errorObj = err as Error & { code?: string; noRuntimeEffects?: boolean };
      this.sendResponse(conn.writer, {
        protocolVersion: RUNTIME_HOST_PROTOCOL_VERSION,
        id: req.id,
        ok: false,
        error: {
          code: errorObj.code ?? 'INTERNAL_ERROR',
          message: errorObj.message,
          ...(errorObj.noRuntimeEffects !== undefined ? { noRuntimeEffects: errorObj.noRuntimeEffects } : {}),
        },
      });
    }
  }

  /**
   * S4 + T3: Confirms a stop only when `terminateTree` reports `ended` with `remaining === 0` (or undefined
   * on non-Win32 hosts) AND `handle.exited` resolves cleanly within `exitTimeoutMs`, then explicitly confirms
   * resource release (`handle.release()`) so execution-ended and resources-released remain distinct facts.
   * A rejected `handle.exited` (e.g., Node child 'error' on failed kill) is NOT an observed exit.
   */
  private async confirmStop(
    active: ActiveOperation,
    reason: string,
    exitTimeoutMs = 5_000,
  ): Promise<StopTurnResponse> {
    const endRes = await active.handle.terminateTree(reason);
    const treeEnded =
      endRes.result === 'ended' && (endRes.remaining === undefined || endRes.remaining === 0);
    if (!treeEnded) {
      return {
        stopped: false,
        result: endRes.result === 'ended' ? 'remaining' : endRes.result,
        treeEndedZeroRemaining: false,
        executionEnded: false,
        resourcesReleased: false,
      };
    }
    let timer: ReturnType<typeof setTimeout> | undefined;
    const observedExit = await Promise.race([
      active.handle.exited.then(
        () => true,
        () => false,
      ),
      new Promise<boolean>((resolve) => {
        timer = setTimeout(() => resolve(false), exitTimeoutMs);
        timer.unref?.();
      }),
    ]);
    if (timer) clearTimeout(timer);
    if (!observedExit) {
      return {
        stopped: false,
        result: 'exit_not_observed',
        treeEndedZeroRemaining: true,
        executionEnded: false,
        resourcesReleased: false,
      };
    }
    const rel = await active.handle.release().catch(() => 'kept' as const);
    const resourcesReleased = rel === 'released';
    active.releaseConfirmed = resourcesReleased ? 'resources_released' : 'release_unconfirmed';
    return {
      stopped: true,
      result: 'ended',
      treeEndedZeroRemaining: true,
      executionEnded: true,
      resourcesReleased,
    };
  }

  private handleSendInput(operationId: string, data: string, endStdin?: boolean): { readonly written: boolean } {
    const active = this.activeOps.get(operationId);
    if (!active) {
      throw Object.assign(new Error(`Operation '${operationId}' is not active for stdin input.`), { code: 'OPERATION_NOT_ACTIVE' });
    }
    active.handle.writeStdin(data);
    if (endStdin) {
      active.handle.endStdin();
    }
    return { written: true };
  }

  /**
   * Spawns a turn process with live stdout/stderr streaming when running on a real Rust Win32 broker or POSIX host,
   * while keeping injected stub `ProcessHost` instances and PowerShell fallback on `this.processHost.spawn(...)`.
   */
  private async spawnOperationHandle(
    processKey: string,
    req: Extract<RuntimeHostRequest, { op: 'submitTurn' }>,
    liveCallbacks: {
      readonly onStdout: (chunk: string) => void;
      readonly onStderr: (chunk: string) => void;
    },
  ): Promise<{ readonly handle: ProcessHandle; readonly liveStreamed: boolean }> {
    const host = this.processHost!;
    const stdinMode: 'pipe' | 'ignore' = req.stdinInput !== undefined || req.keepStdinOpen ? 'pipe' : 'ignore';
    const useRustLiveStream = host instanceof RustWin32BrokerClient;
    const usePosixLiveStream = this.ownsProcessHost && process.platform !== 'win32' && host.health().backend === 'posix-pgid';

    if (!useRustLiveStream && !usePosixLiveStream) {
      const handle = await host.spawn({
        key: processKey,
        workload: 'turn_managed',
        executablePath: req.executablePath,
        args: req.args,
        cwd: req.cwd,
        env: req.env,
        extraEnvAllowlist: req.extraEnvAllowlist,
        explicitEnvOverrides: req.explicitEnvOverrides,
        stdinMode,
        timeoutMs: req.timeoutMs,
      });
      return { handle, liveStreamed: false };
    }

    const policy = DEFAULT_WORKLOAD_POLICIES.turn_managed;
    const env = sanitizeSpawnEnv(req.env ?? process.env, {
      extraAllowlist: req.extraEnvAllowlist,
      explicitOverrides: req.explicitEnvOverrides,
    });

    const child = nodeSpawn(req.executablePath, [...req.args], {
      cwd: req.cwd,
      env,
      stdio: [stdinMode, 'pipe', 'pipe'],
      detached: usePosixLiveStream,
      windowsHide: true,
    });

    await new Promise<void>((resolve, reject) => {
      const onSpawn = () => {
        child.off('error', onError);
        resolve();
      };
      const onError = (err: Error) => {
        child.off('spawn', onSpawn);
        reject(err);
      };
      child.once('spawn', onSpawn);
      child.once('error', onError);
    });

    const cap = Math.max(0, policy.maxOutputBytes);
    const stdoutChunks: Buffer[] = [];
    const stderrChunks: Buffer[] = [];
    let stdoutLen = 0;
    let stderrLen = 0;
    const pushBounded = (arr: Buffer[], cur: number, chunk: Buffer): number => {
      if (cap === 0 || cur >= cap) return cur;
      const take = Math.min(chunk.length, cap - cur);
      arr.push(Buffer.from(chunk.subarray(0, take)));
      return cur + take;
    };

    child.stdout?.on('data', (chunk: Buffer) => {
      stdoutLen = pushBounded(stdoutChunks, stdoutLen, chunk);
      liveCallbacks.onStdout(chunk.toString('utf8'));
    });
    child.stderr?.on('data', (chunk: Buffer) => {
      stderrLen = pushBounded(stderrChunks, stderrLen, chunk);
      liveCallbacks.onStderr(chunk.toString('utf8'));
    });

    let timedOut = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let attachedToRustBroker = false;
    let endedByRustBroker = false;
    let inFlightTerminate: Promise<BrokerEndJobResult> | undefined;
    const pid = child.pid ?? 0;

    const exited = new Promise<ProcessExitResult>((resolve, reject) => {
      child.once('error', (err) => {
        if (timer) clearTimeout(timer);
        reject(err);
      });
      child.once('close', (code, signal) => {
        if (timer) clearTimeout(timer);
        resolve({
          code,
          signal,
          timedOut,
          stdout: Buffer.concat(stdoutChunks).toString('utf8'),
          stderr: Buffer.concat(stderrChunks).toString('utf8'),
        });
      });
    });

    let identity: VerifiedProcessIdentity | undefined;
    if (useRustLiveStream && pid > 0) {
      await host.ensureStarted();
      const ownRes = await host.call('own', {
        key: processKey,
        pid,
        executablePath: req.executablePath,
        ownerPid: process.pid,
      });
      if (ownRes.result === 'attached') {
        attachedToRustBroker = true;
        identity = ownRes.identity;
      } else if (ownRes.result === 'gone') {
        // Fast process exited before Win32 job attach; verify exit occurred rather than running unowned.
        identity = {
          pid,
          createdAtNs: String(Date.now() * 1_000_000),
          executablePath: path.resolve(req.executablePath),
        };
      } else {
        try { child.kill('SIGKILL'); } catch { /* ignore */ }
        throw Object.assign(
          new Error(`Win32 custody broker failed to attach turn process '${processKey}' (${ownRes.result}).`),
          { code: 'CUSTODY_ATTACH_FAILED' },
        );
      }
    } else if (pid > 0) {
      identity = {
        pid,
        createdAtNs: String(Date.now() * 1_000_000),
        executablePath: path.resolve(req.executablePath),
        jobHandleId: `pgid:${pid}`,
      };
    }

    const terminateTree = async (): Promise<BrokerEndJobResult> => {
      if (useRustLiveStream && attachedToRustBroker) {
        if (!inFlightTerminate) {
          inFlightTerminate = host.terminateTree(processKey, { adopt: true }).then((res) => {
            if (res.result === 'ended' && (res.remaining === undefined || res.remaining === 0)) {
              attachedToRustBroker = false;
              endedByRustBroker = true;
            }
            return res;
          });
        }
        return inFlightTerminate;
      }
      if (child.exitCode !== null || child.signalCode !== null) {
        return { result: 'ended', remaining: 0 };
      }
      if (usePosixLiveStream && pid > 0) {
        try { process.kill(-pid, 'SIGTERM'); } catch { /* ignore */ }
        const graceful = await Promise.race([
          exited.then(() => true, () => false),
          new Promise<boolean>((r) => {
            const t = setTimeout(() => r(false), 500);
            t.unref?.();
          }),
        ]);
        if (!graceful) {
          try { process.kill(-pid, 'SIGKILL'); } catch { /* ignore */ }
        }
        return { result: 'ended', remaining: 0 };
      }
      try { child.kill('SIGKILL'); } catch { /* ignore */ }
      return { result: 'ended', remaining: 0 };
    };

    const release = async (): Promise<'released' | 'kept' | 'detached'> => {
      if (inFlightTerminate) {
        await inFlightTerminate.catch(() => undefined);
      }
      if (endedByRustBroker) {
        // The Rust Win32 broker already confirmed end-job with remaining === 0 and closed the job handle.
        await host.release(processKey).catch(() => undefined);
        return 'released';
      }
      if (useRustLiveStream && attachedToRustBroker) {
        attachedToRustBroker = false;
        return host.release(processKey);
      }
      // Without an attached kernel custody handle (e.g. process exited before Win32 job attach or POSIX PGID path),
      // resource release cannot be confirmed and must never be inferred as 'released'.
      return 'kept';
    };

    if (req.timeoutMs && req.timeoutMs > 0) {
      timer = setTimeout(() => {
        timedOut = true;
        void terminateTree();
      }, req.timeoutMs);
      timer.unref?.();
    }

    const handle: ProcessHandle = {
      key: processKey,
      policy,
      identity: Promise.resolve(identity),
      exited,
      writeStdin(chunk) {
        if (child.stdin && !child.stdin.destroyed) child.stdin.write(chunk);
      },
      endStdin() {
        if (child.stdin && !child.stdin.destroyed) child.stdin.end();
      },
      terminateTree,
      release,
    };
    return { handle, liveStreamed: true };
  }

  private maybeClearQuarantineOnObservedExit(orderingScope: string): void {
    const q = this.quarantinedScopes.get(orderingScope);
    // T4: Never clear quarantine on root exit alone when descendants remained unconfirmed (`remaining > 0`,
    // `refused`, `unknown`, or error) or across restarts, and never overwrite a corrupt quarantine file.
    if (!q || q.persistedAcrossRestart || q.unconfirmedDescendants || this.quarantineStoreCorrupt) return;
    for (const active of this.activeOps.values()) {
      if (active.orderingScope === orderingScope) return;
    }
    for (const turn of this.activeSessionTurns.values()) {
      if (turn.orderingScope === orderingScope) return;
    }
    for (const pending of this.pendingOps.values()) {
      if (pending.orderingScope === orderingScope) return;
    }
    this.quarantinedScopes.delete(orderingScope);
    this.journal.saveQuarantinedScopes(this.quarantinedScopes);
  }

  private async stopOlderEpochOperations(orderingScope: string, newEpoch: number): Promise<void> {
    const failures: string[] = [];
    let hasUnconfirmedDescendants = false;
    const tasks: Array<Promise<void>> = [];

    for (const [opId, pending] of [...this.pendingOps]) {
      if (pending.orderingScope === orderingScope && pending.fencingEpoch < newEpoch) {
        pending.cancelled = true;
        pending.cancelReason = `superseded_by_fencing_epoch_${newEpoch}`;
        tasks.push(
          pending.settled
            .then(async () => {
              if (this.activeOps.has(opId)) {
                const res = await this.handleStopTurn(opId, pending.cancelReason);
                if (!res.stopped && res.result !== 'completed' && res.result !== 'failed' && res.result !== 'stopped') {
                  if (res.result !== 'exit_not_observed' || !res.treeEndedZeroRemaining) {
                    hasUnconfirmedDescendants = true;
                  }
                  failures.push(`${opId}: stop returned ${res.result}`);
                }
                return;
              }
              const meta = this.journal.readMeta(opId);
              if (!meta || (meta.status !== 'stopped' && meta.status !== 'failed' && meta.status !== 'completed')) {
                hasUnconfirmedDescendants = true;
                failures.push(`${opId}: pending stop ended in status ${meta?.status ?? 'missing'}`);
              }
            })
            .catch((err) => {
              hasUnconfirmedDescendants = true;
              failures.push(`${opId}: ${err instanceof Error ? err.message : String(err)}`);
            }),
        );
      }
    }

    for (const [opId, active] of [...this.activeOps]) {
      if (active.orderingScope === orderingScope && active.fencingEpoch < newEpoch) {
        tasks.push(
          this.handleStopTurn(opId, `superseded_by_fencing_epoch_${newEpoch}`)
            .then((res) => {
              if (!res.stopped && res.result !== 'completed' && res.result !== 'failed' && res.result !== 'stopped') {
                if (res.result !== 'exit_not_observed' || !res.treeEndedZeroRemaining) {
                  hasUnconfirmedDescendants = true;
                }
                failures.push(`${opId}: terminateTree returned ${res.result}`);
              }
            })
            .catch((err) => {
              hasUnconfirmedDescendants = true;
              failures.push(`${opId}: ${err instanceof Error ? err.message : String(err)}`);
            }),
        );
      }
    }

    for (const [opId, turn] of [...this.activeSessionTurns]) {
      if (turn.orderingScope === orderingScope && turn.fencingEpoch < newEpoch) {
        tasks.push(
          this.handleCancelSessionTurn({
            protocolVersion: RUNTIME_HOST_PROTOCOL_VERSION,
            id: 0,
            op: 'cancelSessionTurn',
            operationId: opId,
            sessionId: turn.sessionId,
            cooperative: false,
            reason: `superseded_by_fencing_epoch_${newEpoch}`,
          })
            .then((res) => {
              if (!res.executionEnded) {
                hasUnconfirmedDescendants = true;
                failures.push(`${opId}: session cancel did not confirm executionEnded`);
              }
            })
            .catch((err) => {
              hasUnconfirmedDescendants = true;
              failures.push(`${opId}: ${err instanceof Error ? err.message : String(err)}`);
            }),
        );
      }
    }

    if (tasks.length > 0) {
      await Promise.all(tasks);
    }
    if (failures.length > 0) {
      // S4 + T4: Quarantine the scope (persisted across restarts) so neither old-epoch nor new-epoch turns
      // can execute while an older-generation stop remains unconfirmed. When descendants were unconfirmed
      // (`remaining > 0`, `refused`, `unknown`, error), root exit alone must NOT clear this quarantine.
      const reason = failures.join('; ');
      this.quarantinedScopes.set(orderingScope, {
        blockedEpoch: newEpoch,
        reason,
        unconfirmedDescendants: hasUnconfirmedDescendants,
      });
      if (!this.quarantineStoreCorrupt) {
        this.journal.saveQuarantinedScopes(this.quarantinedScopes);
      }
      throw Object.assign(
        new Error(`Failed to stop older-generation operations on scope '${orderingScope}' before advancing to epoch ${newEpoch}: ${reason}`),
        { code: 'EPOCH_FENCE_STOP_FAILED' },
      );
    }
  }

  private async handleSubmitTurn(req: Extract<RuntimeHostRequest, { op: 'submitTurn' }>): Promise<RuntimeOperationMeta> {
    // R2: Wait for any in-flight epoch-advance cleanup on this scope before evaluating epoch/spawn.
    while (this.scopeEpochGates.has(req.orderingScope)) {
      await this.scopeEpochGates.get(req.orderingScope)!.catch(() => undefined);
    }

    // T5: Fail closed if persisted quarantine file was unreadable or corrupt.
    if (this.quarantineStoreCorrupt) {
      throw Object.assign(
        new Error(
          `Quarantine store is unreadable or corrupt; refusing turn submission fail-closed: ${this.quarantineStoreCorrupt}`,
        ),
        { code: 'SCOPE_FENCE_QUARANTINED' },
      );
    }

    // S4: Refuse both old-epoch and new-epoch submissions while a scope is quarantined after an
    // unconfirmed older-generation stop.
    const quarantined = this.quarantinedScopes.get(req.orderingScope);
    if (quarantined) {
      throw Object.assign(
        new Error(
          `Scope '${req.orderingScope}' is quarantined after unconfirmed stop for epoch ${quarantined.blockedEpoch}: ${quarantined.reason}`,
        ),
        { code: 'SCOPE_FENCE_QUARANTINED' },
      );
    }

    const activeEpoch = this.scopeEpochs.get(req.orderingScope);
    if (activeEpoch !== undefined && req.fencingEpoch < activeEpoch) {
      throw Object.assign(
        new Error(`Rejected stale fencingEpoch ${req.fencingEpoch} for scope '${req.orderingScope}' (active epoch is ${activeEpoch}).`),
        { code: 'STALE_FENCING_EPOCH' },
      );
    }

    const fingerprint = computeRequestFingerprint(req);

    // Check in-flight pending starts first (same operationId with different intent or epoch is a hard conflict).
    const existingPending = this.pendingOps.get(req.operationId);
    if (existingPending) {
      if (
        existingPending.orderingScope !== req.orderingScope
        || existingPending.sessionId !== req.sessionId
        || existingPending.backend !== req.backend
        || existingPending.fencingEpoch !== req.fencingEpoch
        || existingPending.requestFingerprint !== fingerprint
      ) {
        throw Object.assign(
          new Error(`Operation '${req.operationId}' already exists with different scope, session, backend, epoch, or request intent.`),
          { code: 'OPERATION_CONFLICT' },
        );
      }
      await existingPending.settled;
      const settledMeta = this.journal.readMeta(req.operationId);
      if (settledMeta) return settledMeta;
    }

    // Check durable metadata strictly (corrupt/unreadable meta or orphan journal refuses silent re-run).
    const metaCheck = this.journal.readMetaStrict(req.operationId);
    if (metaCheck.state === 'corrupt') {
      throw Object.assign(
        new Error(`Operation '${req.operationId}' has unreadable/corrupt durable metadata (${metaCheck.detail}); refusing duplicate execution.`),
        { code: 'OPERATION_STATE_CORRUPT' },
      );
    }
    if (metaCheck.state === 'missing' && this.journal.hasEventJournal(req.operationId)) {
      throw Object.assign(
        new Error(`Operation '${req.operationId}' has an event journal without valid metadata; refusing duplicate execution.`),
        { code: 'OPERATION_STATE_CORRUPT' },
      );
    }
    if (metaCheck.state === 'ok') {
      const existing = metaCheck.meta;
      if (
        existing.orderingScope !== req.orderingScope
        || existing.sessionId !== req.sessionId
        || existing.backend !== req.backend
        || existing.fencingEpoch !== req.fencingEpoch
        || (existing.requestFingerprint !== undefined && existing.requestFingerprint !== fingerprint)
      ) {
        throw Object.assign(
          new Error(`Operation '${req.operationId}' already exists with different scope, session, backend, epoch, or request intent.`),
          { code: 'OPERATION_CONFLICT' },
        );
      }
      return existing;
    }

    let resolveSettled!: () => void;
    const settled = new Promise<void>((resolve) => { resolveSettled = resolve; });
    const pending: PendingOperation = {
      operationId: req.operationId,
      orderingScope: req.orderingScope,
      sessionId: req.sessionId,
      backend: req.backend,
      fencingEpoch: req.fencingEpoch,
      requestFingerprint: fingerprint,
      cancelled: false,
      settled,
      resolveSettled,
    };
    this.pendingOps.set(req.operationId, pending);

    const releasePending = () => {
      this.pendingOps.delete(req.operationId);
      resolveSettled();
    };

    try {
      // R2: Stop older-generation operations BEFORE persisting the raised epoch, serialized by scopeEpochGates
      // so a concurrent request at the same new epoch cannot bypass cleanup.
      if (activeEpoch !== undefined && req.fencingEpoch > activeEpoch) {
        let releaseGate!: () => void;
        const gate = new Promise<void>((resolve) => { releaseGate = resolve; });
        this.scopeEpochGates.set(req.orderingScope, gate);
        try {
          await this.stopOlderEpochOperations(req.orderingScope, req.fencingEpoch);
          this.scopeEpochs.set(req.orderingScope, req.fencingEpoch);
          this.journal.saveScopeEpochs(this.scopeEpochs);
        } finally {
          this.scopeEpochGates.delete(req.orderingScope);
          releaseGate();
        }
      } else if (activeEpoch === undefined) {
        this.scopeEpochs.set(req.orderingScope, req.fencingEpoch);
        this.journal.saveScopeEpochs(this.scopeEpochs);
      }

      const now = new Date().toISOString();
      const acceptedEvt = this.appendAndBroadcast(req.operationId, 'accepted', {
        orderingScope: req.orderingScope,
        sessionId: req.sessionId,
        backend: req.backend,
        fencingEpoch: req.fencingEpoch,
        ...(req.turnToolsEnabled !== undefined ? { turnToolsEnabled: req.turnToolsEnabled } : {}),
        ...(req.subscriptionAuthMode !== undefined ? { subscriptionAuthMode: req.subscriptionAuthMode } : {}),
        ...(req.contextMetadata !== undefined ? { contextMetadata: req.contextMetadata } : {}),
      });

      // Persist 'starting' (NOT 'running') until ProcessHost.spawn actually succeeds.
      let meta: RuntimeOperationMeta = {
        operationId: req.operationId,
        orderingScope: req.orderingScope,
        sessionId: req.sessionId,
        backend: req.backend,
        fencingEpoch: req.fencingEpoch,
        requestFingerprint: fingerprint,
        status: 'starting',
        executionEnded: false,
        resourceState: 'held',
        lastSeq: acceptedEvt.seq,
        createdAt: now,
        updatedAt: now,
      };
      this.journal.writeMeta(meta);

      if (pending.cancelled) {
        const stopEvt = this.appendAndBroadcast(req.operationId, 'stopped', {
          reason: pending.cancelReason ?? 'stopTurn_before_spawn',
        });
        meta = {
          ...meta,
          status: 'stopped',
          executionEnded: true,
          resourceState: 'resources_released',
          lastSeq: stopEvt.seq,
          updatedAt: new Date().toISOString(),
        };
        this.journal.writeMeta(meta);
        releasePending();
        return meta;
      }

      if (!this.processHost) {
        const errMsg = 'ProcessHost is not initialized.';
        const failEvt = this.appendAndBroadcast(req.operationId, 'failed', { error: errMsg });
        this.journal.writeMeta({
          ...meta,
          status: 'failed',
          executionEnded: true,
          resourceState: 'resources_released',
          error: errMsg,
          lastSeq: failEvt.seq,
          updatedAt: new Date().toISOString(),
        });
        releasePending();
        throw Object.assign(new Error(errMsg), { code: 'HOST_NOT_READY' });
      }

      // Live streaming state: chunks arriving before 'started' is journaled wait in preStartQueue so seq order
      // stays strictly accepted -> started -> stdout/stderr/progress -> terminal.
      let startedEmitted = false;
      let startReleased = false;
      let resolveStartReady!: () => void;
      const startReady = new Promise<void>((resolve) => { resolveStartReady = resolve; });
      const signalStartReady = () => {
        if (!startReleased) {
          startReleased = true;
          resolveStartReady();
        }
      };
      const preStartQueue: Array<{ readonly type: 'stdout' | 'stderr'; readonly payload: unknown }> = [];
      let emittedLiveStdout = false;
      let emittedLiveStderr = false;

      const emitOrQueue = (type: 'stdout' | 'stderr', payload: unknown) => {
        if (type === 'stdout') emittedLiveStdout = true;
        if (type === 'stderr') emittedLiveStderr = true;
        if (startedEmitted) {
          const evt = this.appendAndBroadcast(req.operationId, type, payload);
          meta = { ...meta, lastSeq: evt.seq };
        } else {
          preStartQueue.push({ type, payload });
        }
      };

      const processKey = `runtime-op:${req.operationId}`;
      let handle: ProcessHandle;
      let liveStreamed = false;
      try {
        const spawned = await this.spawnOperationHandle(processKey, req, {
          onStdout: (chunk) => {
            if (chunk.length > 0) emitOrQueue('stdout', { text: chunk });
          },
          onStderr: (chunk) => {
            if (chunk.length > 0) emitOrQueue('stderr', { text: chunk });
          },
        });
        handle = spawned.handle;
        liveStreamed = spawned.liveStreamed;
      } catch (spawnErr) {
        const msg = spawnErr instanceof Error ? spawnErr.message : String(spawnErr);
        const failEvt = this.appendAndBroadcast(req.operationId, 'failed', { error: msg });
        this.journal.writeMeta({
          ...meta,
          status: 'failed',
          executionEnded: true,
          resourceState: 'resources_released',
          error: msg,
          lastSeq: failEvt.seq,
          updatedAt: new Date().toISOString(),
        });
        signalStartReady();
        releasePending();
        throw spawnErr;
      }

      const active: ActiveOperation = {
        key: processKey,
        orderingScope: req.orderingScope,
        fencingEpoch: req.fencingEpoch,
        handle,
        stopped: false,
      };
      this.activeOps.set(req.operationId, active);

      // R2 + R8 + S6: Attach exit watcher immediately after spawn so process exits ALWAYS remove the
      // active operation (and clear any in-process scope quarantine) even when `exitRecorded` is already true.
      let exitRecorded = false;
      const attachExitWatcher = () => {
        void handle.exited
          .then(async (exit) => {
            this.activeOps.delete(req.operationId);
            this.maybeClearQuarantineOnObservedExit(req.orderingScope);
            await startReady;
            if (exitRecorded) return;
            exitRecorded = true;
            let lastSeq = meta.lastSeq;
            if (!liveStreamed) {
              if (exit.stdout.length > 0) {
                lastSeq = this.appendAndBroadcast(req.operationId, 'stdout', { text: exit.stdout }).seq;
              }
              if (exit.stderr.length > 0) {
                lastSeq = this.appendAndBroadcast(req.operationId, 'stderr', { text: exit.stderr }).seq;
              }
            } else {
              if (!emittedLiveStdout && exit.stdout.length > 0) {
                lastSeq = this.appendAndBroadcast(req.operationId, 'stdout', { text: exit.stdout }).seq;
              }
              if (!emittedLiveStderr && exit.stderr.length > 0) {
                lastSeq = this.appendAndBroadcast(req.operationId, 'stderr', { text: exit.stderr }).seq;
              }
            }

            // Confirm resource release explicitly so result recorded != execution ended != resources released.
            let resourceState: RuntimeResourceState = active.releaseConfirmed ?? 'release_pending';
            if (resourceState === 'release_pending') {
              const rel = await handle.release().catch(() => 'kept' as const);
              resourceState = rel === 'released' ? 'resources_released' : 'release_unconfirmed';
              active.releaseConfirmed = resourceState;
            }

            const finalStatus = active.stopped ? 'stopped' : exit.timedOut || exit.code !== 0 ? 'failed' : 'completed';
            const resultPayload = {
              exitCode: exit.code,
              timedOut: exit.timedOut,
              stdout: exit.stdout,
              stderr: exit.stderr,
              status: finalStatus,
              executionEnded: true,
              resourceState,
            };
            const endEvt = this.appendAndBroadcast(req.operationId, finalStatus, resultPayload);
            lastSeq = endEvt.seq;
            const finalMeta: RuntimeOperationMeta = {
              ...meta,
              status: finalStatus,
              executionEnded: true,
              resourceState,
              exitCode: exit.code,
              ...(finalStatus === 'failed' ? { error: exit.timedOut ? 'Operation timed out' : `Process exited with code ${String(exit.code)}` } : {}),
              ...(finalStatus === 'completed' ? { resultPayload } : {}),
              lastSeq,
              updatedAt: new Date().toISOString(),
            };
            this.journal.writeMeta(finalMeta);
          })
          .catch(async (err) => {
            // T3: A rejected exit observation (e.g. Node child 'error' on failed kill) does NOT prove the
            // process exited. Keep activeOps populated and do NOT clear scope quarantine; persist 'unknown'.
            await startReady;
            if (exitRecorded) return;
            exitRecorded = true;
            const msg = redactSecrets(err instanceof Error ? err.message : String(err));
            const errText = `Exit observation failed (process state unknown): ${msg}`;
            const failEvt = this.appendAndBroadcast(req.operationId, 'failed', { error: errText });
            const finalMeta: RuntimeOperationMeta = {
              ...meta,
              status: 'unknown',
              executionEnded: false,
              resourceState: 'release_unconfirmed',
              error: errText,
              lastSeq: failEvt.seq,
              updatedAt: new Date().toISOString(),
            };
            this.journal.writeMeta(finalMeta);
          });
      };
      attachExitWatcher();

      let identity;
      try {
        identity = await handle.identity;
      } catch (idErr) {
        // R8 + S6: Identity lookup failed — terminate child, persist 'failed'/'unknown', never leave stuck in 'starting'.
        // If termination is refused, keep activeOps populated until `handle.exited` fires (S6 removes it unconditionally).
        active.stopped = true;
        const msg = idErr instanceof Error ? idErr.message : String(idErr);
        const termRes = await handle.terminateTree('identity_check_failed').catch(() => ({ result: 'refused' as const }));
        const endedCleanly = termRes.result === 'ended' && (termRes.remaining === undefined || termRes.remaining === 0);
        let resourceState: RuntimeResourceState = 'release_unconfirmed';
        if (endedCleanly) {
          this.activeOps.delete(req.operationId);
          this.maybeClearQuarantineOnObservedExit(req.orderingScope);
          const rel = await handle.release().catch(() => 'kept' as const);
          resourceState = rel === 'released' ? 'resources_released' : 'release_unconfirmed';
        }
        exitRecorded = true;
        const failEvt = this.appendAndBroadcast(req.operationId, 'failed', { error: msg, terminateResult: termRes.result });
        this.journal.writeMeta({
          ...meta,
          status: endedCleanly ? 'failed' : 'unknown',
          executionEnded: endedCleanly,
          resourceState,
          error: msg,
          lastSeq: failEvt.seq,
          updatedAt: new Date().toISOString(),
        });
        signalStartReady();
        releasePending();
        throw idErr;
      }

      if (pending.cancelled) {
        active.stopped = true;
        let stopCheck: StopTurnResponse;
        try {
          stopCheck = await this.confirmStop(active, pending.cancelReason ?? 'stopTurn_during_start');
        } catch (termErr) {
          // R2 + S4: Never swallow termination errors or falsely report 'stopped' while process may still run.
          const msg = termErr instanceof Error ? termErr.message : String(termErr);
          const failEvt = this.appendAndBroadcast(req.operationId, 'failed', {
            pid: identity?.pid,
            error: `Pending-start cancel termination failed: ${msg}`,
          });
          meta = {
            ...meta,
            ...(identity?.pid ? { pid: identity.pid } : {}),
            status: 'unknown',
            executionEnded: false,
            resourceState: 'release_unconfirmed',
            error: `Pending-start cancel termination failed: ${msg}`,
            lastSeq: failEvt.seq,
            updatedAt: new Date().toISOString(),
          };
          this.journal.writeMeta(meta);
          signalStartReady();
          releasePending();
          throw Object.assign(new Error(meta.error!), { code: 'TERMINATE_FAILED' });
        }
        if (!stopCheck.stopped) {
          // R2 + S4: Do not mark 'stopped' or drop from activeOps when exit was not confirmed.
          const msg = `Pending-start cancel stop unconfirmed (${stopCheck.result}).`;
          meta = {
            ...meta,
            ...(identity?.pid ? { pid: identity.pid } : {}),
            status: 'unknown',
            executionEnded: false,
            resourceState: 'release_unconfirmed',
            error: msg,
            updatedAt: new Date().toISOString(),
          };
          this.journal.writeMeta(meta);
          signalStartReady();
          releasePending();
          throw Object.assign(new Error(msg), { code: 'TERMINATE_REFUSED' });
        }
        exitRecorded = true;
        this.activeOps.delete(req.operationId);
        this.maybeClearQuarantineOnObservedExit(req.orderingScope);
        const resourceState: RuntimeResourceState = stopCheck.resourcesReleased ? 'resources_released' : 'release_unconfirmed';
        const stopEvt = this.appendAndBroadcast(req.operationId, 'stopped', {
          pid: identity?.pid,
          reason: pending.cancelReason ?? 'stopTurn_during_start',
          executionEnded: true,
          resourceState,
        });
        meta = {
          ...meta,
          ...(identity?.pid ? { pid: identity.pid } : {}),
          status: 'stopped',
          executionEnded: true,
          resourceState,
          lastSeq: stopEvt.seq,
          updatedAt: new Date().toISOString(),
        };
        this.journal.writeMeta(meta);
        signalStartReady();
        releasePending();
        return meta;
      }

      const startedEvt = this.appendAndBroadcast(req.operationId, 'started', {
        pid: identity?.pid,
        executablePath: identity?.executablePath,
      });
      meta = {
        ...meta,
        ...(identity?.pid ? { pid: identity.pid } : {}),
        status: 'running',
        executionEnded: false,
        resourceState: 'held',
        lastSeq: startedEvt.seq,
        updatedAt: new Date().toISOString(),
      };
      startedEmitted = true;
      for (const queued of preStartQueue.splice(0)) {
        const evt = this.appendAndBroadcast(req.operationId, queued.type, queued.payload);
        meta = { ...meta, lastSeq: evt.seq };
      }
      this.journal.writeMeta(meta);
      signalStartReady();
      releasePending();

      if (req.stdinInput !== undefined) {
        handle.writeStdin(req.stdinInput);
        if (!req.keepStdinOpen) {
          handle.endStdin();
        }
      }

      return meta;
    } catch (err) {
      if (this.pendingOps.get(req.operationId) === pending) {
        releasePending();
      }
      throw err;
    }
  }

  private handleQueryOperation(operationId: string, includeEventsAfterSeq?: number): QueryOperationResponse {
    const events = includeEventsAfterSeq !== undefined ? this.journal.replayFrom(operationId, includeEventsAfterSeq) : undefined;
    if (this.pendingOps.has(operationId)) {
      const meta = this.journal.readMeta(operationId);
      return {
        status: 'starting',
        ...(meta ? { meta } : {}),
        ...(events !== undefined ? { events } : {}),
      };
    }

    const metaCheck = this.journal.readMetaStrict(operationId);
    if (metaCheck.state === 'corrupt') {
      // Conservative failure: unreadable/corrupt metadata MUST return 'unknown' (never 'not_received').
      const journalEvents = events ?? this.journal.replayFrom(operationId, 0);
      return {
        status: 'unknown',
        error: metaCheck.detail,
        events: journalEvents,
      };
    }
    if (metaCheck.state === 'missing') {
      if (this.journal.hasEventJournal(operationId)) {
        const journalEvents = events ?? this.journal.replayFrom(operationId, 0);
        return {
          status: 'unknown',
          error: 'Operation event journal exists without valid metadata; refusing not_received.',
          events: journalEvents,
        };
      }
      return { status: 'not_received' };
    }
    const activeTurn = this.activeSessionTurns.get(operationId);
    const pendingControls = activeTurn ? [...activeTurn.pendingControls.values()].map((p) => p.request) : [];
    return {
      status: metaCheck.meta.status,
      meta: metaCheck.meta,
      ...(events !== undefined ? { events } : {}),
      ...(pendingControls.length > 0 ? { pendingControls } : {}),
    };
  }

  private async handleStopTurn(operationId: string, reason?: string): Promise<StopTurnResponse> {
    const pending = this.pendingOps.get(operationId);
    if (pending) {
      pending.cancelled = true;
      pending.cancelReason = reason ?? 'stopTurn';
      await pending.settled;
      const activeAfter = this.activeOps.get(operationId);
      if (activeAfter) {
        activeAfter.stopped = true;
        return this.confirmStop(activeAfter, reason ?? 'stopTurn');
      }
      const metaAfter = this.journal.readMeta(operationId);
      const ended = metaAfter?.executionEnded ?? (metaAfter?.status === 'stopped' || metaAfter?.status === 'failed' || metaAfter?.status === 'completed');
      return {
        stopped: metaAfter?.status === 'stopped',
        result: metaAfter?.status ?? 'stopped_pending',
        executionEnded: Boolean(ended),
        resourcesReleased: metaAfter?.resourceState === 'resources_released',
      };
    }

    const activeSessionTurn = this.activeSessionTurns.get(operationId);
    if (activeSessionTurn) {
      const res = await this.handleCancelSessionTurn({
        protocolVersion: RUNTIME_HOST_PROTOCOL_VERSION,
        id: 0,
        op: 'cancelSessionTurn',
        operationId,
        sessionId: activeSessionTurn.sessionId,
        cooperative: false,
        reason: reason ?? 'stopTurn',
      });
      return {
        stopped: res.cancelled,
        result: res.cancelled ? 'ended' : 'refused',
        executionEnded: res.executionEnded,
        resourcesReleased: res.resourcesReleased,
      };
    }

    const active = this.activeOps.get(operationId);
    if (!active) {
      const metaCheck = this.journal.readMetaStrict(operationId);
      if (metaCheck.state === 'corrupt') {
        return { stopped: false, result: 'unknown', executionEnded: false, resourcesReleased: false };
      }
      if (metaCheck.state === 'ok') {
        const terminal = metaCheck.meta.status === 'completed' || metaCheck.meta.status === 'failed' || metaCheck.meta.status === 'stopped';
        return {
          stopped: false,
          result: metaCheck.meta.status,
          executionEnded: metaCheck.meta.executionEnded ?? terminal,
          resourcesReleased: metaCheck.meta.resourceState === 'resources_released',
        };
      }
      return { stopped: false, result: 'not_received', executionEnded: false, resourcesReleased: false };
    }
    active.stopped = true;
    return this.confirmStop(active, reason ?? 'stopTurn');
  }

  // --- Protocol-real v3 typed session RPC handlers ---

  private rebindSessionOwnerConn(
    conn: ClientConnState,
    options?: { readonly flushCallbacksForSessionId?: string },
  ): void {
    const flushTarget = options?.flushCallbacksForSessionId;
    for (const hosted of this.sessions.values()) {
      if (hosted.ownerConn.writer.destroyed) {
        hosted.ownerConn = conn;
      }
      if (!flushTarget || hosted.sessionId !== flushTarget) continue;
      hosted.ownerConn = conn;
      for (const [cbId, pending] of [...hosted.pendingCallbacks]) {
        if (pending.delivered) continue;
        const frame: RuntimeHostSessionCallbackFrame = {
          protocolVersion: RUNTIME_HOST_PROTOCOL_VERSION,
          event: 'session_callback',
          data: pending.frame,
        };
        if (conn.writer.writeFrame(frame)) {
          pending.delivered = true;
        } else {
          hosted.pendingCallbacks.delete(cbId);
          pending.resolve({ ok: false, error: 'Failed to deliver buffered session_callback frame.' });
        }
      }
    }
  }

  private invokeSessionCallback(
    entry: HostedSessionEntry,
    kind: SessionCallbackKind,
    payload: unknown,
    operationId?: string,
  ): Promise<{ readonly ok: boolean; readonly value?: unknown; readonly error?: string }> {
    if (this.closed) {
      return Promise.resolve({ ok: false, error: 'Runtime host is closing.' });
    }
    const callbackId = `cb-${Date.now()}-${crypto.randomBytes(6).toString('hex')}`;
    const data: SessionCallbackFrameData = {
      callbackId,
      sessionId: entry.sessionId,
      ...(operationId ? { operationId } : {}),
      kind,
      payload,
    };
    return new Promise((resolve) => {
      const pending: PendingSessionCallback = { frame: data, resolve, delivered: false };
      entry.pendingCallbacks.set(callbackId, pending);
      if (!entry.ownerConn.writer.destroyed) {
        const frame: RuntimeHostSessionCallbackFrame = {
          protocolVersion: RUNTIME_HOST_PROTOCOL_VERSION,
          event: 'session_callback',
          data,
        };
        if (entry.ownerConn.writer.writeFrame(frame)) {
          pending.delivered = true;
          return;
        }
      }
      if (!this.restartGraceActive) {
        entry.pendingCallbacks.delete(callbackId);
        resolve({ ok: false, error: 'Session callback controller is not connected.' });
      }
    });
  }

  private makeProxiedVaultNoteWriter(entry: HostedSessionEntry, vaultPath: string): AsyncVaultNoteWriter {
    return {
      root: vaultPath,
      check: async (rel: string) => {
        const res = await this.invokeSessionCallback(entry, 'vault_note_op', { op: 'check', rel });
        if (res.ok && res.value && typeof res.value === 'object') {
          return res.value as ReturnType<AsyncVaultNoteWriter['check']>;
        }
        return { ok: false, message: res.error ?? 'Vault note check unavailable across runtime-host IPC.' };
      },
      read: async (rel: string) => {
        const res = await this.invokeSessionCallback(entry, 'vault_note_op', { op: 'read', rel });
        if (res.ok && res.value && typeof res.value === 'object') {
          return res.value as ReturnType<AsyncVaultNoteWriter['read']>;
        }
        return undefined;
      },
      write: async (rel: string, text: string, beforeHash: string | null) => {
        const res = await this.invokeSessionCallback(entry, 'vault_note_op', { op: 'write', rel, text, beforeHash });
        if (res.ok && res.value && typeof res.value === 'object') {
          return res.value as ReturnType<AsyncVaultNoteWriter['write']>;
        }
        return { ok: false, message: res.error ?? 'Vault note write unavailable across runtime-host IPC.' };
      },
    };
  }

  private sessionSnapshot(entry: HostedSessionEntry): SessionRpcSnapshot {
    const nativeId = entry.nativeId ?? entry.session.nativeId;
    return {
      sessionId: entry.sessionId,
      provider: entry.session.provider,
      ...(entry.session.localBackend ? { localBackend: entry.session.localBackend } : {}),
      lifecycle: entry.session.lifecycle,
      visibility: entry.session.visibility,
      ...(entry.session.accountIdentity ? { accountIdentity: entry.session.accountIdentity } : {}),
      ...(nativeId ? { nativeId } : {}),
      capabilities: entry.session.capabilities,
      open: true,
      openedAt: entry.openedAt,
      ...(entry.policyEnvelopeDigest ? { policyEnvelopeDigest: entry.policyEnvelopeDigest } : {}),
      cwd: entry.cwd,
      ...(entry.confinement ? { confinement: entry.confinement } : {}),
      ...(entry.title ? { title: entry.title } : {}),
      ...(entry.allowedRoots ? { allowedRoots: entry.allowedRoots } : {}),
      ...(entry.protectedRoots ? { protectedRoots: entry.protectedRoots } : {}),
      ...(entry.attachmentRoots ? { attachmentRoots: entry.attachmentRoots } : {}),
      ...(entry.hostTools ? { hostTools: entry.hostTools } : {}),
      ...(entry.vaultReadRoots ? { vaultReadRoots: entry.vaultReadRoots } : {}),
      ...(entry.vaultWriteRoots ? { vaultWriteRoots: entry.vaultWriteRoots } : {}),
      ...(entry.searchProtected !== undefined ? { searchProtected: entry.searchProtected } : {}),
      ...(entry.approvalMode ? { approvalMode: entry.approvalMode } : {}),
      ...(entry.networkGrant ? { networkGrant: entry.networkGrant } : {}),
      ...(entry.policyEnvelope ? { policyEnvelope: entry.policyEnvelope } : {}),
      ...(entry.config ? { config: entry.config } : {}),
      ...(entry.hasBackgroundShellHandoff ? { hasBackgroundShellHandoff: true } : {}),
      ...(entry.hasMcpRefused ? { hasMcpRefused: true } : {}),
      ...(entry.hasVaultNoteWriter ? { hasVaultNoteWriter: true } : {}),
      ...(entry.hasUserSkills ? { hasUserSkills: true } : {}),
      ...(entry.hasKeptRoomCallback ? { hasKeptRoomCallback: true } : {}),
    };
  }

  private validatePolicyEnvelopeForSessionRequest(
    req: {
      readonly cwd: string;
      readonly confinement: string;
      readonly visibility: string;
      readonly accountIdentity?: string;
      readonly policyEnvelope?: RuntimeHostPolicyEnvelope;
    },
    provider: string,
    requireEnvelope: boolean,
  ): RuntimeHostPolicyEnvelope | undefined {
    if (req.policyEnvelope === undefined) {
      if (requireEnvelope) {
        throw policyIncompleteError(
          `Refusing live session operation for '${provider}' in lattice-runtime-host: a verified policyEnvelope is required.`,
        );
      }
      return undefined;
    }
    const check = verifyPolicyEnvelopeComplete(req.policyEnvelope);
    if (!check.ok) {
      throw policyIncompleteError(check.reason);
    }
    const env = check.envelope;
    if (env.provider !== provider) {
      throw policyIncompleteError(
        `Policy envelope provider '${env.provider}' disagrees with request provider '${provider}'.`,
      );
    }
    if (canonicalPathForCompare(env.cwd) !== canonicalPathForCompare(req.cwd)) {
      throw policyIncompleteError(
        `Policy envelope cwd '${env.cwd}' disagrees with request cwd '${req.cwd}'.`,
      );
    }
    if (env.confinement !== req.confinement) {
      throw policyIncompleteError(
        `Policy envelope confinement '${env.confinement}' disagrees with request confinement '${req.confinement}'.`,
      );
    }
    if (env.visibility !== req.visibility) {
      throw policyIncompleteError(
        `Policy envelope visibility '${env.visibility}' disagrees with request visibility '${req.visibility}'.`,
      );
    }
    if (req.accountIdentity !== undefined && env.accountIdentity !== req.accountIdentity) {
      throw policyIncompleteError('Policy envelope accountIdentity disagrees with request accountIdentity.');
    }
    if (env.protectedRoots.some((prot) => isPathWithinRoot(req.cwd, prot))) {
      throw policyIncompleteError('Refusing session cwd inside a protectedRoot declared by policyEnvelope.');
    }
    if (env.allowedRoots.length > 0 && !env.allowedRoots.some((root) => isPathWithinRoot(req.cwd, root))) {
      throw policyIncompleteError('Refusing session cwd outside allowedRoots declared by policyEnvelope.');
    }
    return env;
  }

  private async handleAcquireSession(
    conn: ClientConnState,
    req: Extract<RuntimeHostRequest, { op: 'acquireSession' }>,
  ): Promise<SessionRpcSnapshot> {
    const provider = assertProviderId(req.provider, 'session provider');
    if (req.policyEnvelope !== undefined) {
      this.validatePolicyEnvelopeForSessionRequest(req, provider, true);
    }
    const existing = this.sessions.get(req.sessionId);
    if (existing) {
      if (existing.session.provider !== provider) {
        throw Object.assign(
          new Error(`Session '${req.sessionId}' is already open on provider '${existing.session.provider}', not '${provider}'.`),
          { code: 'SESSION_PROVIDER_MISMATCH' },
        );
      }
      if (this.defaultDriversFailClosed && !req.policyEnvelope && !existing.policyEnvelope) {
        throw policyIncompleteError(
          `Refusing to acquire live session '${req.sessionId}' for '${provider}': missing verified policyEnvelope.`,
        );
      }
      return this.sessionSnapshot(existing);
    }
    if (req.openIfMissing) {
      return this.handleOpenSession(conn, {
        protocolVersion: RUNTIME_HOST_PROTOCOL_VERSION,
        id: req.id,
        op: 'openSession',
        sessionId: req.sessionId,
        provider,
        ...(req.localBackend ? { localBackend: req.localBackend } : {}),
        cwd: req.cwd,
        visibility: req.visibility,
        confinement: req.confinement,
        ...(req.accountIdentity ? { accountIdentity: req.accountIdentity } : {}),
        ...(req.nativeId ? { nativeId: req.nativeId } : {}),
        ...(req.hostTools ? { hostTools: req.hostTools } : {}),
        ...(req.title ? { title: req.title } : {}),
        ...(req.allowedRoots ? { allowedRoots: req.allowedRoots } : {}),
        ...(req.protectedRoots ? { protectedRoots: req.protectedRoots } : {}),
        ...(req.attachmentRoots ? { attachmentRoots: req.attachmentRoots } : {}),
        ...(req.policyEnvelope ? { policyEnvelope: req.policyEnvelope } : {}),
      });
    }
    const driver = this.sessionRegistry.require(provider, req.localBackend);
    if (req.visibility === 'ephemeral-helper' && !driver.capabilities.ephemeralHelperMode) {
      throw Object.assign(
        new Error(`Provider '${driverKeyFor(provider, req.localBackend)}' does not support ephemeral-helper visibility.`),
        { code: 'EPHEMERAL_HELPER_UNSUPPORTED' },
      );
    }
    if (!driver.capabilities.confinementModes.includes(req.confinement)) {
      throw Object.assign(
        new Error(`Provider '${driverKeyFor(provider, req.localBackend)}' does not support confinement mode '${req.confinement}'.`),
        { code: 'CONFINEMENT_UNSUPPORTED' },
      );
    }
    return {
      sessionId: req.sessionId,
      provider,
      ...(req.localBackend ? { localBackend: req.localBackend } : {}),
      lifecycle: driver.lifecycle,
      visibility: req.visibility,
      ...(req.accountIdentity ? { accountIdentity: req.accountIdentity } : {}),
      ...(req.nativeId ? { nativeId: req.nativeId } : {}),
      capabilities: driver.capabilities,
      open: false,
      ...(req.policyEnvelope ? { policyEnvelopeDigest: req.policyEnvelope.envelopeDigest } : {}),
    };
  }

  private async handleOpenSession(
    conn: ClientConnState,
    req: Extract<RuntimeHostRequest, { op: 'openSession' }>,
  ): Promise<SessionRpcSnapshot> {
    const provider = assertProviderId(req.provider, 'session provider');
    const verifiedEnvelope = this.validatePolicyEnvelopeForSessionRequest(req, provider, this.defaultDriversFailClosed);
    const network = verifiedEnvelope?.networkGrant;
    if (network?.mode === 'managed-turn' && (network.sessionId !== req.sessionId || req.config?.network !== 'ask')) {
      throw policyIncompleteError('The network grant must belong to this session and its network must be set to Ask.');
    }
    if (verifiedEnvelope && req.config) {
      const secretHit = findForbiddenSecretKeyPath(req.config);
      if (secretHit) {
        throw policyIncompleteError(`Refusing openSession config containing forbidden secret-bearing key '${secretHit}'.`);
      }
    }
    const existing = this.sessions.get(req.sessionId);
    if (existing) {
      if (existing.session.provider !== provider) {
        throw Object.assign(
          new Error(`Session '${req.sessionId}' is already open on provider '${existing.session.provider}', not '${provider}'.`),
          { code: 'SESSION_PROVIDER_MISMATCH' },
        );
      }
      const existingCfg = existing.config as Record<string, unknown> | undefined;
      const nextCfg = req.config as Record<string, unknown> | undefined;
      const strataRouteChanged =
        provider === 'local'
        && (existing.session.localBackend ?? 'strata') === 'strata'
        && nextCfg !== undefined
        && (existingCfg?.localEndpoint !== nextCfg.localEndpoint || existingCfg?.model !== nextCfg.model);
      const hasActiveTurn = [...this.activeSessionTurns.values()].some((t) => t.sessionId === req.sessionId);
      const grantChanged = managedNetworkChanged(existing.policyEnvelope?.networkGrant, network)
        || (existingCfg?.network ?? 'off') !== (nextCfg?.network ?? 'off');
      if (grantChanged && hasActiveTurn) throw policyIncompleteError('Cannot replace the active network grant during a turn.');
      if ((strataRouteChanged || grantChanged) && !hasActiveTurn) {
        await this.handleCloseSession({
          protocolVersion: RUNTIME_HOST_PROTOCOL_VERSION,
          id: req.id,
          op: 'closeSession',
          sessionId: req.sessionId,
          reason: grantChanged ? 'Network permissions changed' : 'Local · Strata route or model changed',
        });
      } else {
        if (existing.ownerConn.writer.destroyed) {
          existing.ownerConn = conn;
        }
        return this.sessionSnapshot(existing);
      }
    }
    const driver = this.sessionRegistry.require(provider, req.localBackend);
    const effectiveCwd = verifiedEnvelope ? verifiedEnvelope.cwd : req.cwd;
    const effectiveConfinement = verifiedEnvelope ? verifiedEnvelope.confinement : req.confinement;
    const effectiveTitle = verifiedEnvelope?.title ?? req.title;
    const effectiveAllowedRoots = verifiedEnvelope
      ? narrowRootsWithinEnvelope(req.allowedRoots, verifiedEnvelope.allowedRoots)
      : req.allowedRoots;
    const effectiveProtectedRoots = verifiedEnvelope
      ? mergeProtectedRoots(req.protectedRoots, verifiedEnvelope.protectedRoots)
      : req.protectedRoots;
    const effectiveAttachmentRoots = verifiedEnvelope
      ? narrowRootsWithinEnvelope(req.attachmentRoots, verifiedEnvelope.attachmentRoots)
      : req.attachmentRoots;
    const effectiveHostTools = verifiedEnvelope
      ? narrowHostTools(req.hostTools, verifiedEnvelope.hostTools)
      : req.hostTools;
    const effectiveVaultRead: { readonly path: string } | undefined =
      req.vaultRead ?? (verifiedEnvelope && verifiedEnvelope.vaultReadRoots.length > 0
        ? { path: verifiedEnvelope.vaultReadRoots[0]! }
        : undefined);
    if (verifiedEnvelope && req.vaultRead) {
      const withinVaultRead = verifiedEnvelope.vaultReadRoots.some((root) => isPathWithinRoot(req.vaultRead!.path, root));
      if (!withinVaultRead) {
        throw policyIncompleteError('Refusing openSession vaultRead outside vaultReadRoots declared by policyEnvelope.');
      }
    }
    const effectiveVaultWrite: { readonly path: string; readonly hasWriter?: boolean } | undefined = req.vaultWrite;
    if (verifiedEnvelope && effectiveVaultWrite) {
      const withinVaultWrite = verifiedEnvelope.vaultWriteRoots.some((root) => isPathWithinRoot(effectiveVaultWrite.path, root));
      if (!withinVaultWrite) {
        throw policyIncompleteError('Refusing openSession vaultWrite outside vaultWriteRoots declared by policyEnvelope.');
      }
    }

    const runtimeSecrets = collectRuntimeSecretStrings({
      mcpServers: req.mcpServers,
      contextServer: req.contextServer,
      toolBridge: req.toolBridge,
      emptyBridge: req.emptyBridge,
    });

    const entryHolder: { current?: HostedSessionEntry } = {};
    const effectiveUserSkills = req.userSkillsAllowed !== undefined
      ? ((names: string[]) => {
          const allowed = new Set(req.userSkillsAllowed);
          return names.filter((n) => allowed.has(n));
        })
      : undefined;

    const sessionVaultWrite = effectiveVaultWrite
      ? {
          path: effectiveVaultWrite.path,
          ...(effectiveVaultWrite.hasWriter
            ? {
                writer: {
                  root: effectiveVaultWrite.path,
                  check: async (rel: string) => entryHolder.current
                    ? this.makeProxiedVaultNoteWriter(entryHolder.current, effectiveVaultWrite.path).check(rel)
                    : { ok: false as const, message: 'Session not ready for vault check.' },
                  read: async (rel: string) => entryHolder.current
                    ? this.makeProxiedVaultNoteWriter(entryHolder.current, effectiveVaultWrite.path).read(rel)
                    : undefined,
                  write: async (rel: string, text: string, beforeHash: string | null) => entryHolder.current
                    ? this.makeProxiedVaultNoteWriter(entryHolder.current, effectiveVaultWrite.path).write(rel, text, beforeHash)
                    : { ok: false as const, message: 'Session not ready for vault write.' },
                } satisfies AsyncVaultNoteWriter,
              }
            : {}),
        }
      : undefined;

    let session: ProviderSession;
    try {
      session = await this.sessionRegistry.openSession({
        sessionId: req.sessionId,
        provider,
        ...(req.localBackend ? { localBackend: req.localBackend } : {}),
        cwd: effectiveCwd,
        visibility: verifiedEnvelope ? verifiedEnvelope.visibility : req.visibility,
        confinement: effectiveConfinement,
        ...(verifiedEnvelope?.accountIdentity ?? req.accountIdentity
          ? { accountIdentity: verifiedEnvelope?.accountIdentity ?? req.accountIdentity }
          : {}),
        ...(req.nativeId ? { nativeId: req.nativeId } : {}),
        ...(effectiveHostTools ? { hostTools: effectiveHostTools } : {}),
        ...(effectiveTitle ? { title: effectiveTitle } : {}),
        ...(effectiveAllowedRoots ? { allowedRoots: effectiveAllowedRoots } : {}),
        ...(effectiveProtectedRoots ? { protectedRoots: effectiveProtectedRoots } : {}),
        ...(effectiveAttachmentRoots ? { attachmentRoots: effectiveAttachmentRoots } : {}),
        ...(req.searchProtected ? { searchProtected: req.searchProtected } : {}),
        ...(req.stagedSkills ? { stagedSkills: req.stagedSkills } : {}),
        ...(effectiveUserSkills ? { userSkills: effectiveUserSkills } : {}),
        ...(req.hasKeptRoomCallback
          ? {
              keptRoom: async () => {
                const target = entryHolder.current;
                if (!target) return { conversation: 0, all: 0 };
                const res = await this.invokeSessionCallback(target, 'kept_room', { sessionId: req.sessionId });
                if (res.ok && res.value && typeof res.value === 'object') {
                  const val = res.value as { conversation?: unknown; all?: unknown };
                  if (typeof val.conversation === 'number' && typeof val.all === 'number') {
                    return { conversation: val.conversation, all: val.all };
                  }
                }
                // Fail closed when live service cannot confirm kept-process room.
                return { conversation: 0, all: 0 };
              },
            }
          : {}),
        ...(req.hasBackgroundShellHandoff
          ? {
              onBackgroundShellHandoff: async (handoff) => {
                const target = entryHolder.current;
                if (!target) return;
                const res = await this.invokeSessionCallback(
                  target,
                  'background_shell_handoff',
                  {
                    sessionId: handoff.sessionId,
                    operationId: handoff.operationId,
                    generation: handoff.generation,
                    cwd: handoff.cwd,
                    commands: [...handoff.commands],
                    ...(handoff.tree ? { tree: handoff.tree } : {}),
                  },
                  handoff.operationId,
                );
                if (res.ok && res.value && typeof res.value === 'object') {
                  const val = res.value as { endOwned?: boolean };
                  if (val.endOwned && handoff.endOwned) {
                    await handoff.endOwned();
                  }
                }
              },
            }
          : {}),
        ...(req.mcpServers ? { mcpServers: req.mcpServers } : {}),
        ...(req.mcpReadTools ? { mcpReadTools: req.mcpReadTools } : {}),
        ...(req.mcpMissing ? { mcpMissing: req.mcpMissing } : {}),
        ...(req.mcpLeftOut ? { mcpLeftOut: req.mcpLeftOut } : {}),
        ...(req.hasMcpRefused
          ? {
              mcpRefused: (refusal) => {
                const target = entryHolder.current;
                if (target) {
                  void this.invokeSessionCallback(target, 'mcp_refused', refusal);
                }
              },
            }
          : {}),
        ...(req.toolBridge ? { toolBridge: req.toolBridge } : {}),
        ...(req.emptyBridge ? { emptyBridge: req.emptyBridge } : {}),
        ...(req.contextServer ? { contextServer: req.contextServer } : {}),
        ...(req.defaultEffort ? { defaultEffort: req.defaultEffort } : {}),
        ...(req.transcriptRestore ? { transcriptRestore: req.transcriptRestore } : {}),
        ...(req.provider === 'opencode' && req.openCodeCheck ? { openCodeCheck: req.openCodeCheck } : {}),
        ...(effectiveVaultRead ? { vaultRead: effectiveVaultRead } : {}),
        ...(sessionVaultWrite ? { vaultWrite: sessionVaultWrite } : {}),
        ...(verifiedEnvelope ? { networkGrant: buildSessionNetworkGrant(verifiedEnvelope) } : {}),
        ...(req.config ? { config: req.config as unknown as ManagedConfig } : {}),
      });
    } catch (err) {
      const e = err as Error & { code?: string };
      throw Object.assign(new Error(scrubRuntimeSecrets(e.message ?? String(err), runtimeSecrets)), {
        ...(e.code ? { code: e.code } : {}),
      });
    }

    const entry: HostedSessionEntry = {
      sessionId: req.sessionId,
      driver,
      session,
      openedAt: new Date().toISOString(),
      ownerConn: conn,
      pendingCallbacks: new Map(),
      cwd: effectiveCwd,
      confinement: effectiveConfinement,
      ...(effectiveTitle ? { title: effectiveTitle } : {}),
      ...(effectiveAllowedRoots ? { allowedRoots: effectiveAllowedRoots } : {}),
      ...(effectiveProtectedRoots ? { protectedRoots: effectiveProtectedRoots } : {}),
      ...(effectiveAttachmentRoots ? { attachmentRoots: effectiveAttachmentRoots } : {}),
      ...(effectiveHostTools ? { hostTools: effectiveHostTools } : {}),
      ...(verifiedEnvelope ? { vaultReadRoots: [...verifiedEnvelope.vaultReadRoots] } : effectiveVaultRead ? { vaultReadRoots: [effectiveVaultRead.path] } : {}),
      ...(verifiedEnvelope ? { vaultWriteRoots: [...verifiedEnvelope.vaultWriteRoots] } : effectiveVaultWrite ? { vaultWriteRoots: [effectiveVaultWrite.path] } : {}),
      searchProtected: verifiedEnvelope ? verifiedEnvelope.searchProtected : Boolean(req.searchProtected?.length),
      ...(verifiedEnvelope?.approvalMode ? { approvalMode: verifiedEnvelope.approvalMode } : {}),
      ...(verifiedEnvelope ? { networkGrant: verifiedEnvelope.networkGrant } : {}),
      ...(req.config ? { config: req.config } : {}),
      ...(verifiedEnvelope
        ? {
            policyEnvelope: verifiedEnvelope,
            policyEnvelopeDigest: verifiedEnvelope.envelopeDigest,
            allowedHostTools: new Set(effectiveHostTools ?? []),
          }
        : {}),
      ...(req.hasBackgroundShellHandoff ? { hasBackgroundShellHandoff: true } : {}),
      ...(req.hasMcpRefused ? { hasMcpRefused: true } : {}),
      ...(effectiveVaultWrite?.hasWriter ? { hasVaultNoteWriter: true } : {}),
      ...(req.hasUserSkills || req.userSkillsAllowed !== undefined ? { hasUserSkills: true } : {}),
      ...(req.hasKeptRoomCallback ? { hasKeptRoomCallback: true } : {}),
      runtimeSecrets,
      ...(session.nativeId ?? req.nativeId ? { nativeId: session.nativeId ?? req.nativeId } : {}),
    };
    entryHolder.current = entry;
    this.sessions.set(req.sessionId, entry);
    return this.sessionSnapshot(entry);
  }

  private async handleDispatchSessionTurn(
    conn: ClientConnState,
    req: Extract<RuntimeHostRequest, { op: 'dispatchSessionTurn' }>,
  ): Promise<RuntimeOperationMeta> {
    let verifiedEnvelope: RuntimeHostPolicyEnvelope | undefined;
    if (this.defaultDriversFailClosed || req.policyEnvelope !== undefined) {
      const check = verifyPolicyEnvelopeComplete(req.policyEnvelope);
      if (!check.ok) {
        throw policyIncompleteError(
          `Refusing to dispatch live turn '${req.operationId}' in lattice-runtime-host: ${check.reason}`,
        );
      }
      verifiedEnvelope = check.envelope;
      if (req.metadata) {
        const secretHit = findForbiddenSecretKeyPath(req.metadata);
        if (secretHit) {
          throw policyIncompleteError(
            `Refusing dispatchSessionTurn '${req.operationId}' metadata containing forbidden secret-bearing key '${secretHit}'.`,
          );
        }
      }
      if (req.context) {
        const secretHit = findForbiddenSecretKeyPath(req.context);
        if (secretHit) {
          throw policyIncompleteError(
            `Refusing dispatchSessionTurn '${req.operationId}' context containing forbidden secret-bearing key '${secretHit}'.`,
          );
        }
      }
      if (req.vaultWrite) {
        const withinVaultWrite = verifiedEnvelope.vaultWriteRoots.some((root) => isPathWithinRoot(req.vaultWrite!.path, root));
        if (!withinVaultWrite) {
          throw policyIncompleteError(
            `Refusing dispatchSessionTurn '${req.operationId}' vaultWrite outside vaultWriteRoots declared by policyEnvelope.`,
          );
        }
      }
    }
    while (this.scopeEpochGates.has(req.orderingScope)) {
      await this.scopeEpochGates.get(req.orderingScope)!.catch(() => undefined);
    }

    if (this.quarantineStoreCorrupt) {
      throw Object.assign(
        new Error(
          `Quarantine store is unreadable or corrupt; refusing session turn fail-closed: ${this.quarantineStoreCorrupt}`,
        ),
        { code: 'SCOPE_FENCE_QUARANTINED' },
      );
    }

    const quarantined = this.quarantinedScopes.get(req.orderingScope);
    if (quarantined) {
      throw Object.assign(
        new Error(
          `Scope '${req.orderingScope}' is quarantined after unconfirmed stop for epoch ${quarantined.blockedEpoch}: ${quarantined.reason}`,
        ),
        { code: 'SCOPE_FENCE_QUARANTINED' },
      );
    }

    const activeEpoch = this.scopeEpochs.get(req.orderingScope);
    if (activeEpoch !== undefined && req.fencingEpoch < activeEpoch) {
      throw Object.assign(
        new Error(`Rejected stale fencingEpoch ${req.fencingEpoch} for scope '${req.orderingScope}' (active epoch is ${activeEpoch}).`),
        { code: 'STALE_FENCING_EPOCH' },
      );
    }

    const hosted = this.sessions.get(req.sessionId);
    if (!hosted) {
      throw Object.assign(
        new Error(`Session '${req.sessionId}' is not open in lattice-runtime-host.`),
        { code: 'SESSION_NOT_OPEN' },
      );
    }

    const openedNetwork = hosted.policyEnvelope?.networkGrant, turnNetwork = verifiedEnvelope?.networkGrant;
    if (openedNetwork?.mode === 'managed-turn' || turnNetwork?.mode === 'managed-turn') {
      if (openedNetwork?.mode !== 'managed-turn' || turnNetwork?.mode !== 'managed-turn'
        || openedNetwork.sessionId !== req.sessionId || turnNetwork.sessionId !== req.sessionId
        || openedNetwork.operationId !== req.operationId || turnNetwork.operationId !== req.operationId
        || openedNetwork.grantId !== turnNetwork.grantId) {
        throw policyIncompleteError('A network grant is valid only for its approved session and operation.');
      }
    }
    if (verifiedEnvelope) {
      if (verifiedEnvelope.provider !== hosted.session.provider) {
        throw policyIncompleteError(
          `Policy envelope provider '${verifiedEnvelope.provider}' disagrees with open session provider '${hosted.session.provider}'.`,
        );
      }
      if (hosted.policyEnvelope) {
        if (canonicalPathForCompare(verifiedEnvelope.cwd) !== canonicalPathForCompare(hosted.policyEnvelope.cwd)) {
          throw policyIncompleteError('Policy envelope cwd disagrees with open session cwd.');
        }
        if (verifiedEnvelope.confinement !== hosted.policyEnvelope.confinement) {
          throw policyIncompleteError('Policy envelope confinement disagrees with open session confinement.');
        }
      }
      if (req.visibility !== undefined && req.visibility !== verifiedEnvelope.visibility) {
        throw policyIncompleteError(
          `Policy envelope visibility '${verifiedEnvelope.visibility}' disagrees with turn visibility '${req.visibility}'.`,
        );
      }
    }

    const fingerprint = computeSessionTurnFingerprint(req);

    const existingPending = this.pendingOps.get(req.operationId);
    if (existingPending) {
      if (
        existingPending.orderingScope !== req.orderingScope
        || existingPending.sessionId !== req.sessionId
        || existingPending.backend !== hosted.session.provider
        || existingPending.fencingEpoch !== req.fencingEpoch
        || existingPending.requestFingerprint !== fingerprint
      ) {
        throw Object.assign(
          new Error(`Operation '${req.operationId}' already exists with different scope, session, provider, epoch, or intent.`),
          { code: 'OPERATION_CONFLICT' },
        );
      }
      await existingPending.settled;
      const settledMeta = this.journal.readMeta(req.operationId);
      if (settledMeta) return settledMeta;
    }

    const metaCheck = this.journal.readMetaStrict(req.operationId);
    if (metaCheck.state === 'corrupt') {
      throw Object.assign(
        new Error(`Operation '${req.operationId}' has unreadable/corrupt durable metadata (${metaCheck.detail}); refusing duplicate execution.`),
        { code: 'OPERATION_STATE_CORRUPT' },
      );
    }
    if (metaCheck.state === 'missing' && this.journal.hasEventJournal(req.operationId)) {
      throw Object.assign(
        new Error(`Operation '${req.operationId}' has an event journal without valid metadata; refusing duplicate execution.`),
        { code: 'OPERATION_STATE_CORRUPT' },
      );
    }
    if (metaCheck.state === 'ok') {
      const existing = metaCheck.meta;
      if (
        existing.orderingScope !== req.orderingScope
        || existing.sessionId !== req.sessionId
        || existing.backend !== hosted.session.provider
        || existing.fencingEpoch !== req.fencingEpoch
        || (existing.requestFingerprint !== undefined && existing.requestFingerprint !== fingerprint)
      ) {
        throw Object.assign(
          new Error(`Operation '${req.operationId}' already exists with different scope, session, provider, epoch, or intent.`),
          { code: 'OPERATION_CONFLICT' },
        );
      }
      return existing;
    }

    if (activeEpoch !== undefined && req.fencingEpoch > activeEpoch) {
      let releaseGate!: () => void;
      const gate = new Promise<void>((resolve) => { releaseGate = resolve; });
      this.scopeEpochGates.set(req.orderingScope, gate);
      try {
        await this.stopOlderEpochOperations(req.orderingScope, req.fencingEpoch);
        this.scopeEpochs.set(req.orderingScope, req.fencingEpoch);
        this.journal.saveScopeEpochs(this.scopeEpochs);
      } finally {
        this.scopeEpochGates.delete(req.orderingScope);
        releaseGate();
      }
    } else if (activeEpoch === undefined) {
      this.scopeEpochs.set(req.orderingScope, req.fencingEpoch);
      this.journal.saveScopeEpochs(this.scopeEpochs);
    }

    // Narrow turn host tools against verified policy envelope & session bounds (never widen!).
    let effectiveHostToolNames: readonly string[] | undefined = req.hostToolNames;
    if (verifiedEnvelope) {
      const baseTools = hosted.allowedHostTools
        ? verifiedEnvelope.hostTools.filter((t) => hosted.allowedHostTools!.has(t))
        : verifiedEnvelope.hostTools;
      effectiveHostToolNames = narrowHostTools(req.hostToolNames, baseTools);
    } else if (hosted.allowedHostTools) {
      effectiveHostToolNames = narrowHostTools(req.hostToolNames, [...hosted.allowedHostTools]);
    }
    const policyEnvelopeDigest = verifiedEnvelope?.envelopeDigest ?? hosted.policyEnvelopeDigest;

    const now = new Date().toISOString();
    const acceptedEvt = this.appendAndBroadcast(req.operationId, 'accepted', {
      orderingScope: req.orderingScope,
      sessionId: req.sessionId,
      backend: hosted.session.provider,
      fencingEpoch: req.fencingEpoch,
      protocol: 'session-rpc-v3',
      lifecycle: hosted.session.lifecycle,
      visibility: req.visibility ?? hosted.session.visibility,
      ...(policyEnvelopeDigest ? { policyEnvelopeDigest } : {}),
    });
    const startedEvt = this.appendAndBroadcast(req.operationId, 'started', {
      sessionId: req.sessionId,
      provider: hosted.session.provider,
      lifecycle: hosted.session.lifecycle,
      ...(hosted.nativeId ? { nativeId: hosted.nativeId } : {}),
      ...(policyEnvelopeDigest ? { policyEnvelopeDigest } : {}),
    });

    let meta: RuntimeOperationMeta = {
      operationId: req.operationId,
      orderingScope: req.orderingScope,
      sessionId: req.sessionId,
      backend: hosted.session.provider,
      fencingEpoch: req.fencingEpoch,
      requestFingerprint: fingerprint,
      status: 'running',
      executionEnded: false,
      resourceState: 'held',
      lastSeq: Math.max(acceptedEvt.seq, startedEvt.seq),
      createdAt: now,
      updatedAt: now,
    };
    this.journal.writeMeta(meta);

    const activeTurn: ActiveSessionTurn = {
      operationId: req.operationId,
      orderingScope: req.orderingScope,
      sessionId: req.sessionId,
      fencingEpoch: req.fencingEpoch,
      session: hosted.session,
      ownerConn: conn,
      ...(effectiveHostToolNames ? { hostToolAllowlist: new Set(effectiveHostToolNames) } : {}),
      pendingControls: new Map(),
      pendingHostTools: new Map(),
      completedHostToolCallIds: new Set(),
      cancelled: false,
    };
    hosted.ownerConn = conn;
    this.activeSessionTurns.set(req.operationId, activeTurn);

    const failPendingHostTools = (reason: string) => {
      for (const [callId, entry] of [...activeTurn.pendingHostTools]) {
        activeTurn.pendingHostTools.delete(callId);
        entry.resolve({ callId, success: false, text: reason });
      }
    };

    const sink: ProviderTurnSink = {
      emit: (event: ProviderTurnEvent) => {
        // The typed callback below registers the request before publishing it. Ignore the driver's event mirror.
        if (event.kind === 'control_request') return;
        const sanitizedEvent = scrubTurnEventSecrets(event, hosted.runtimeSecrets);
        const evt = this.appendAndBroadcast(req.operationId, 'progress', sanitizedEvent);
        meta = { ...meta, lastSeq: evt.seq };
      },
      acknowledged: (nativeTurnId: string) => {
        const evt = this.appendAndBroadcast(req.operationId, 'progress', {
          kind: 'acknowledged',
          nativeTurnId,
        });
        meta = { ...meta, lastSeq: evt.seq };
      },
      identified: (nativeId: string, provenance) => {
        hosted.nativeId = nativeId;
        const evt = this.appendAndBroadcast(req.operationId, 'progress', {
          kind: 'identified',
          nativeId,
          ...(provenance ? { provenance } : {}),
        });
        meta = { ...meta, lastSeq: evt.seq };
      },
      requestControl: (request: ProviderControlRequest, resolve: PendingControlResolver) => {
        if (this.activeSessionTurns.get(req.operationId) !== activeTurn || activeTurn.cancelled) return;
        try {
          assertControlScope(request, req.sessionId, req.operationId);
        } catch {
          sink.emit({ kind: 'diagnostic', level: 'error', text: 'Refused a request for a different conversation or turn.' });
          return;
        }
        if (activeTurn.pendingControls.has(request.requestId)) {
          sink.emit({ kind: 'diagnostic', level: 'error', text: 'A request with this ID is already pending. The second request was refused.' });
          return;
        }
        activeTurn.pendingControls.set(request.requestId, { request: { ...request, decisions: [...request.decisions] }, resolve });
        const event = scrubTurnEventSecrets({ kind: 'control_request', request }, hosted.runtimeSecrets);
        const evt = this.appendAndBroadcast(req.operationId, 'progress', event);
        meta = { ...meta, lastSeq: evt.seq };
      },
      invokeHostTool: async (call: Omit<ProviderHostToolCall, 'operationId' | 'sessionId'>): Promise<ProviderHostToolResult> => {
        if (!this.activeSessionTurns.has(req.operationId) || activeTurn.cancelled) {
          return { callId: call.callId, success: false, text: 'Turn is no longer active for host tool invocation.' };
        }
        if (activeTurn.hostToolAllowlist && !activeTurn.hostToolAllowlist.has(call.toolName)) {
          return {
            callId: call.callId,
            success: false,
            text: `Host tool '${call.toolName}' is not permitted for operation '${req.operationId}'.`,
          };
        }
        const frameData: HostToolCallFrameData = {
          callId: call.callId,
          operationId: req.operationId,
          sessionId: req.sessionId,
          toolName: call.toolName,
          input: call.input,
          ...(call.nativeTurnId ? { nativeTurnId: call.nativeTurnId } : {}),
        };
        const callEvt = this.appendAndBroadcast(req.operationId, 'progress', {
          kind: 'host_tool_call',
          call: frameData,
        });
        meta = { ...meta, lastSeq: callEvt.seq };

        if (activeTurn.ownerConn.writer.destroyed) {
          if (this.restartGraceActive && !this.closed && !activeTurn.cancelled) {
            const waitMs = Math.min(15_000, this.serverOptions.orphanGraceMs ?? DEFAULT_HOST_ORPHAN_GRACE_MS);
            await this.waitForOwnerConnRebind(req.operationId, waitMs);
          }
          if (activeTurn.cancelled || this.closed || activeTurn.ownerConn.writer.destroyed) {
            return { callId: call.callId, success: false, text: 'Host tool caller connection is closed.' };
          }
        }
        return new Promise<ProviderHostToolResult>((resolve) => {
          activeTurn.pendingHostTools.set(call.callId, {
            callId: call.callId,
            toolName: call.toolName,
            resolve,
          });
          const frame: RuntimeHostToolCallFrame = {
            protocolVersion: RUNTIME_HOST_PROTOCOL_VERSION,
            event: 'host_tool_call',
            data: frameData,
          };
          const ok = activeTurn.ownerConn.writer.writeFrame(frame);
          if (!ok) {
            activeTurn.pendingHostTools.delete(call.callId);
            resolve({ callId: call.callId, success: false, text: 'Failed to transmit host_tool_call frame.' });
          }
        });
      },
    };

    const sanitizedTurnMetadata: Record<string, unknown> | undefined =
      req.metadata || policyEnvelopeDigest || verifiedEnvelope?.approvalMode
        ? {
            ...(req.metadata ?? {}),
            ...(policyEnvelopeDigest ? { policyEnvelopeDigest } : {}),
            ...(verifiedEnvelope?.approvalMode ? { policyApprovalMode: verifiedEnvelope.approvalMode } : {}),
          }
        : undefined;

    const effectiveTurnVaultWrite = req.vaultWrite
      ? {
          path: req.vaultWrite.path,
          ...(req.vaultWrite.hasWriter
            ? { writer: this.makeProxiedVaultNoteWriter(hosted, req.vaultWrite.path) }
            : {}),
        }
      : undefined;
    const effectiveTurnUserSkills = req.userSkillsAllowed !== undefined
      ? ((names: string[]) => {
          const allowed = new Set(req.userSkillsAllowed);
          return names.filter((n) => allowed.has(n));
        })
      : undefined;
    const effectiveStagedSkills = req.stagedSkills ?? verifiedEnvelope?.perTurn?.stagedSkillNames;
    const effectiveDefaultEffort = req.defaultEffort ?? verifiedEnvelope?.perTurn?.defaultEffort;

    void hosted.session
      .dispatchTurn(
        {
          operationId: req.operationId,
          orderingScope: req.orderingScope,
          fencingEpoch: req.fencingEpoch,
          text: req.text,
          ...(req.context ? { context: req.context as unknown as RuntimeSpec['context'] } : {}),
          ...(req.images ? { images: [...req.images] } : {}),
          ...(req.attachmentPaths ? { attachmentPaths: req.attachmentPaths } : {}),
          ...(req.attachmentImages ? { attachmentImages: req.attachmentImages } : {}),
          ...(req.attachmentImagesLeft ? { attachmentImagesLeft: [...req.attachmentImagesLeft] } : {}),
          ...(effectiveDefaultEffort ? { defaultEffort: effectiveDefaultEffort } : {}),
          ...(effectiveTurnVaultWrite ? { vaultWrite: effectiveTurnVaultWrite } : {}),
          ...(effectiveTurnUserSkills ? { userSkills: effectiveTurnUserSkills } : {}),
          ...(effectiveHostToolNames ? { hostToolNames: effectiveHostToolNames } : {}),
          ...(effectiveStagedSkills !== undefined ? { stagedSkills: effectiveStagedSkills } : {}),
          ...(req.visibility ? { visibility: req.visibility } : {}),
          ...(req.timeoutMs ? { timeoutMs: req.timeoutMs } : {}),
          ...(sanitizedTurnMetadata ? { metadata: sanitizedTurnMetadata } : {}),
        },
        sink,
      )
      .then((result) => {
        activeTurn.pendingControls.clear();
        failPendingHostTools('Turn ended before host tool response arrived.');
        this.activeSessionTurns.delete(req.operationId);
        this.maybeClearQuarantineOnObservedExit(req.orderingScope);

        if (result.signal) {
          const sigEvt = this.appendAndBroadcast(req.operationId, 'progress', {
            kind: 'limit_signal',
            signal: result.signal,
          });
          meta = { ...meta, lastSeq: sigEvt.seq };
        }

        const eventType: RuntimeEventType =
          result.state === 'finished'
            ? 'completed'
            : result.state === 'interrupted'
              ? 'stopped'
              : 'failed';
        const finalStatus: RuntimeOperationMeta['status'] =
          result.state === 'finished'
            ? 'completed'
            : result.state === 'interrupted'
              ? 'stopped'
              : result.state === 'unknown'
                ? 'unknown'
                : 'failed';
        const scrubbedText = result.text !== undefined
          ? (hosted.runtimeSecrets.length > 0 ? scrubRuntimeSecrets(result.text, hosted.runtimeSecrets) : result.text)
          : undefined;
        const scrubbedError = result.error !== undefined
          ? (hosted.runtimeSecrets.length > 0 ? scrubRuntimeSecrets(result.error, hosted.runtimeSecrets) : result.error)
          : undefined;
        // A cooperative interrupt ends the turn without necessarily destroying the persistent session.
        // Report continued ownership separately from resource release. No process identity goes in the journal.
        let sessionRetained = false;
        if (result.operationId === req.operationId && result.executionEnded && result.resourceState === 'release_pending'
          && (result.state === 'interrupted' || result.state === 'finished') && this.sessions.get(req.sessionId) === hosted
          && hosted.session.sessionId === req.sessionId
          && (hosted.session.lifecycle === 'persistent' || hosted.session.lifecycle === 'pooled')) {
          try {
            sessionRetained = hosted.session.ownedProcesses?.().some(p =>
              Number.isSafeInteger(p.pid) && p.pid > 0 && !!p.createdAt && !!p.executable) ?? false;
          } catch { /* No proof of retention. Keep the original turn outcome. */ }
        }
        const resultPayload = {
          state: result.state,
          ...(sessionRetained ? { sessionRetained: true } : {}),
          ...(result.inputNotSubmitted === true && result.operationId === req.operationId && result.state === 'interrupted'
            && result.executionEnded && result.resourceState === 'resources_released' ? { inputNotSubmitted: true } : {}),
          ...(result.nativeTurnId ? { nativeTurnId: result.nativeTurnId } : {}),
          ...(scrubbedText !== undefined ? { text: scrubbedText } : {}),
          ...(scrubbedError !== undefined ? { error: scrubbedError } : {}),
          ...(result.signal ? { signal: result.signal } : {}),
          ...(result.leftRunning ? { leftRunning: result.leftRunning } : {}),
          executionEnded: result.executionEnded,
          resourceState: result.resourceState,
        };
        const endEvt = this.appendAndBroadcast(req.operationId, eventType, resultPayload);
        const finalMeta: RuntimeOperationMeta = {
          ...meta,
          status: finalStatus,
          executionEnded: result.executionEnded,
          resourceState: result.resourceState,
          ...(scrubbedError ? { error: scrubbedError } : {}),
          ...(finalStatus === 'completed' ? { resultPayload } : {}),
          lastSeq: endEvt.seq,
          updatedAt: new Date().toISOString(),
        };
        this.journal.writeMeta(finalMeta);
      })
      .catch((err) => {
        activeTurn.pendingControls.clear();
        failPendingHostTools('Turn threw before host tool response arrived.');
        this.activeSessionTurns.delete(req.operationId);
        this.maybeClearQuarantineOnObservedExit(req.orderingScope);
        const rawMsg = err instanceof Error ? err.message : String(err);
        const msg = scrubRuntimeSecrets(rawMsg, hosted.runtimeSecrets);
        const failEvt = this.appendAndBroadcast(req.operationId, 'failed', {
          error: msg,
          executionEnded: false,
          resourceState: 'release_unconfirmed',
        });
        const finalMeta: RuntimeOperationMeta = {
          ...meta,
          status: 'unknown',
          executionEnded: false,
          resourceState: 'release_unconfirmed',
          error: msg,
          lastSeq: failEvt.seq,
          updatedAt: new Date().toISOString(),
        };
        this.journal.writeMeta(finalMeta);
      });

    return meta;
  }

  private async handleRespondControl(
    req: Extract<RuntimeHostRequest, { op: 'respondControl' }>,
    conn: ClientConnState,
  ): Promise<RespondControlResponse> {
    // Only a callback registered on this exact live turn can receive an answer. A missing
    // callback must never fall through to an unrelated session or a later turn.
    const turn = this.activeSessionTurns.get(req.operationId);
    const pending = turn?.pendingControls.get(req.requestId);
    if (!turn || turn.cancelled || !pending) {
      throw Object.assign(new Error('This request is no longer pending on the specified turn.'), { code: 'CONTROL_NOT_FOUND' });
    }
    if (turn.ownerConn !== conn) {
      throw Object.assign(new Error('Only the service attached to this turn may answer.'), { code: 'FORBIDDEN_CONTROL_CALLER' });
    }
    assertControlScope(req, turn.sessionId, turn.operationId);
    assertControlScope(pending.request, req.sessionId, req.operationId, req.requestId);
    if (pending.answering) {
      throw Object.assign(new Error('An answer is already being sent.'), { code: 'CONTROL_ALREADY_SETTLED' });
    }
    if (pending.request.decisions.length && !pending.request.decisions.includes(req.decision)) {
      throw Object.assign(new Error('This decision is not available for this request.'), { code: 'INVALID_CONTROL_DECISION' });
    }
    pending.answering = true;
    try {
      const res = await pending.resolve({
        requestId: req.requestId, sessionId: req.sessionId, operationId: req.operationId,
        decision: req.decision,
        ...(req.answers ? { answers: req.answers } : {}),
        ...(req.detail ? { detail: req.detail } : {}),
      });
      turn.pendingControls.delete(req.requestId);
      if (res.accepted) {
        this.appendAndBroadcast(req.operationId, 'progress', {
          kind: 'control_resolved', requestId: req.requestId, decision: req.decision,
          receipt: `${res.state}:${req.decision}`,
        });
      }
      return res;
    } finally {
      pending.answering = false;
    }
  }

  private async handleCancelSessionTurn(
    req: Extract<RuntimeHostRequest, { op: 'cancelSessionTurn' }>,
  ): Promise<CancelSessionTurnResponse> {
    const hosted = this.sessions.get(req.sessionId);
    if (!hosted) {
      throw Object.assign(
        new Error(`Session '${req.sessionId}' is not open.`),
        { code: 'SESSION_NOT_OPEN' },
      );
    }
    const cooperative = Boolean(req.cooperative);
    if (cooperative && !hosted.session.capabilities.cooperativeStop) {
      return {
        cancelled: false,
        cooperative: true,
        executionEnded: false,
        resourcesReleased: false,
        detail: `Provider '${hosted.session.provider}' does not support cooperative stop.`,
      };
    }
    const activeTurn = this.activeSessionTurns.get(req.operationId);
    if (activeTurn) {
      activeTurn.cancelled = true;
      this.wakeOwnerConnWaiters(req.operationId);
      for (const [callId, entry] of [...activeTurn.pendingHostTools]) {
        activeTurn.pendingHostTools.delete(callId);
        entry.resolve({ callId, success: false, text: 'Turn cancelled.' });
      }
    }
    const res = await hosted.session.cancelTurn(req.operationId, {
      cooperative,
      ...(req.reason ? { reason: req.reason } : {}),
    });
    return {
      cancelled: res.cancelled,
      cooperative: res.cooperative,
      executionEnded: res.executionEnded,
      resourcesReleased: res.resourcesReleased,
      ...(res.detail ? { detail: res.detail } : {}),
    };
  }

  private async handleRenameSession(
    req: Extract<RuntimeHostRequest, { op: 'renameSession' }>,
  ): Promise<RenameSessionResponse> {
    const hosted = this.sessions.get(req.sessionId);
    if (!hosted) {
      throw Object.assign(
        new Error(`Session '${req.sessionId}' is not open.`),
        { code: 'SESSION_NOT_OPEN' },
      );
    }
    if (!hosted.session.capabilities.nativeTitleSync) {
      throw Object.assign(
        new Error(`Session '${req.sessionId}' (${hosted.session.provider}) does not support nativeTitleSync.`),
        { code: 'CAPABILITY_UNSUPPORTED' },
      );
    }
    const res = hosted.session.renameTitle
      ? await hosted.session.renameTitle(req.title)
      : hosted.driver.renameTitle
        ? await hosted.driver.renameTitle(req.sessionId, req.title)
        : undefined;
    if (!res) {
      throw Object.assign(
        new Error(`Session '${req.sessionId}' declared nativeTitleSync without implementation.`),
        { code: 'CAPABILITY_UNIMPLEMENTED' },
      );
    }
    return res;
  }

  private async handleCloseSession(
    req: Extract<RuntimeHostRequest, { op: 'closeSession' }>,
  ): Promise<CloseSessionResponse> {
    const hosted = this.sessions.get(req.sessionId);
    if (!hosted) {
      return { closed: true };
    }
    this.sessions.delete(req.sessionId);
    for (const [opId, turn] of [...this.activeSessionTurns]) {
      if (turn.sessionId === req.sessionId) {
        turn.cancelled = true;
        for (const [callId, entry] of [...turn.pendingHostTools]) {
          turn.pendingHostTools.delete(callId);
          entry.resolve({ callId, success: false, text: 'Session closed.' });
        }
        await hosted.session.cancelTurn(opId, { cooperative: false, reason: req.reason ?? 'session_closed' }).catch(() => undefined);
        this.activeSessionTurns.delete(opId);
      }
    }
    for (const [cbId, pendingCb] of [...hosted.pendingCallbacks]) {
      hosted.pendingCallbacks.delete(cbId);
      pendingCb.resolve({ ok: false, error: 'Session closed.' });
    }
    await hosted.session.close(req.reason);
    return { closed: true };
  }

  private handleRespondHostTool(
    conn: ClientConnState,
    req: Extract<RuntimeHostRequest, { op: 'respondHostTool' }>,
  ): RespondHostToolResponse {
    const activeTurn = this.activeSessionTurns.get(req.operationId);
    if (!activeTurn || activeTurn.sessionId !== req.sessionId) {
      throw Object.assign(
        new Error(`No active session turn '${req.operationId}' for host tool response '${req.callId}'.`),
        { code: 'OPERATION_NOT_ACTIVE' },
      );
    }
    if (activeTurn.ownerConn !== conn) {
      if (activeTurn.ownerConn.writer.destroyed) {
        activeTurn.ownerConn = conn;
        this.wakeOwnerConnWaiters(req.operationId);
      } else {
        throw Object.assign(
          new Error(`Connection is not the authorized turn-scoped caller for operation '${req.operationId}'.`),
          { code: 'FORBIDDEN_HOST_TOOL_CALLER' },
        );
      }
    }
    if (activeTurn.completedHostToolCallIds.has(req.callId)) {
      return { accepted: true };
    }
    const pending = activeTurn.pendingHostTools.get(req.callId);
    if (!pending) {
      throw Object.assign(
        new Error(`Unknown or already settled host tool call '${req.callId}' for operation '${req.operationId}'.`),
        { code: 'HOST_TOOL_CALL_NOT_FOUND' },
      );
    }
    activeTurn.pendingHostTools.delete(req.callId);
    activeTurn.completedHostToolCallIds.add(req.callId);
    const result: ProviderHostToolResult = {
      callId: req.callId,
      success: req.success,
      text: req.text,
      ...(req.pictures ? { pictures: req.pictures } : {}),
    };
    this.appendAndBroadcast(req.operationId, 'progress', {
      kind: 'host_tool_result',
      result,
    });
    pending.resolve(result);
    return { accepted: true };
  }

  private handleFinalizeReattachedTools(
    conn: ClientConnState,
    req: Extract<RuntimeHostRequest, { op: 'finalizeReattachedTools' }>,
  ): FinalizeReattachedToolsResponse {
    const activeTurn = this.activeSessionTurns.get(req.operationId);
    if (!activeTurn) {
      return { finalizedCount: 0 };
    }
    if (activeTurn.ownerConn.writer.destroyed) {
      activeTurn.ownerConn = conn;
      this.wakeOwnerConnWaiters(req.operationId);
    }
    let finalizedCount = 0;
    for (const [callId, entry] of [...activeTurn.pendingHostTools]) {
      if (!entry.detachedFromPriorController) continue;
      activeTurn.pendingHostTools.delete(callId);
      finalizedCount += 1;
      entry.resolve({
        callId,
        success: false,
        text: 'Host tool call detached for service restart before tool result was received; outcome unknown (not re-executed automatically).',
      });
    }
    return { finalizedCount };
  }

  private handleRespondSessionCallback(
    req: Extract<RuntimeHostRequest, { op: 'respondSessionCallback' }>,
  ): RespondSessionCallbackResponse {
    const hosted = this.sessions.get(req.sessionId);
    if (!hosted) {
      return { accepted: false };
    }
    const pending = hosted.pendingCallbacks.get(req.callbackId);
    if (!pending) {
      return { accepted: false };
    }
    hosted.pendingCallbacks.delete(req.callbackId);
    pending.resolve({
      ok: req.ok,
      ...(req.value !== undefined ? { value: req.value } : {}),
      ...(req.error ? { error: req.error } : {}),
    });
    return { accepted: true };
  }

  private handleClearQuarantinedScope(
    req: Extract<RuntimeHostRequest, { op: 'clearQuarantinedScope' }>,
  ): ClearQuarantinedScopeResponse {
    if (this.quarantineStoreCorrupt) {
      throw Object.assign(
        new Error('Quarantine store is unreadable or corrupt; refusing to overwrite fenced-scopes.json.'),
        { code: 'QUARANTINE_STORE_CORRUPT', noRuntimeEffects: true },
      );
    }
    if (!this.quarantinedScopes.has(req.orderingScope)) {
      return { cleared: false, orderingScope: req.orderingScope };
    }
    this.quarantinedScopes.delete(req.orderingScope);
    this.journal.saveQuarantinedScopes(this.quarantinedScopes);
    return { cleared: true, orderingScope: req.orderingScope };
  }

  private wakeOwnerConnWaiters(operationId: string): void {
    const set = this.ownerConnWaiters.get(operationId);
    if (!set) return;
    this.ownerConnWaiters.delete(operationId);
    for (const wake of set) {
      try { wake(); } catch { /* ignore */ }
    }
  }

  private waitForOwnerConnRebind(operationId: string, timeoutMs: number): Promise<void> {
    return new Promise<void>((resolve) => {
      let settled = false;
      const done = () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        const set = this.ownerConnWaiters.get(operationId);
        if (set) {
          set.delete(done);
          if (set.size === 0) this.ownerConnWaiters.delete(operationId);
        }
        resolve();
      };
      let set = this.ownerConnWaiters.get(operationId);
      if (!set) {
        set = new Set();
        this.ownerConnWaiters.set(operationId, set);
      }
      set.add(done);
      const timer = setTimeout(done, Math.max(50, timeoutMs));
      timer.unref?.();
    });
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    for (const opId of [...this.ownerConnWaiters.keys()]) {
      this.wakeOwnerConnWaiters(opId);
    }
    try {
      for (const [opId, active] of [...this.activeOps]) {
        active.stopped = true;
        await active.handle.terminateTree('host_shutdown').catch(() => undefined);
        this.activeOps.delete(opId);
      }
      for (const [opId, turn] of [...this.activeSessionTurns]) {
        turn.cancelled = true;
        for (const [callId, entry] of [...turn.pendingHostTools]) {
          turn.pendingHostTools.delete(callId);
          entry.resolve({ callId, success: false, text: 'Host shutting down.' });
        }
        await turn.session.cancelTurn(opId, { cooperative: false, reason: 'host_shutdown' }).catch(() => undefined);
        this.activeSessionTurns.delete(opId);
      }
      for (const [sessId, hosted] of [...this.sessions]) {
        for (const [cbId, pendingCb] of [...hosted.pendingCallbacks]) {
          hosted.pendingCallbacks.delete(cbId);
          pendingCb.resolve({ ok: false, error: 'Host shutting down.' });
        }
        await hosted.session.close('host_shutdown').catch(() => undefined);
        this.sessions.delete(sessId);
      }
      await this.sessionRegistry.disposeAll().catch(() => undefined);
      for (const client of [...this.clients]) {
        client.writer.close();
      }
      this.clients.clear();
      this.subscribers.clear();
      if (this.server) {
        await new Promise<void>((resolve) => {
          this.server!.close(() => resolve());
        });
        this.server = undefined;
      }
      if (process.platform !== 'win32') {
        try { fs.rmSync(this.endpoint, { force: true }); } catch { /* ignore */ }
      }
      if (this.ownsProcessHost && this.processHost) {
        await this.processHost.shutdown().catch(() => undefined);
        this.processHost = undefined;
      }
    } finally {
      this.releaseJournalLock();
    }
  }
}

export interface SpawnedRuntimeHostHandle {
  readonly child: ChildProcess;
  readonly pid: number;
  readonly endpoint: string;
  readonly authToken: string;
  kill(): void;
}

/**
 * Spawns `lattice-runtime-host` as a true standalone child Node process (no Electron dependency).
 * Auth token is passed strictly via environment variable, never on the command line.
 */
export async function spawnRuntimeHostProcess(options: {
  journalDir: string;
  dataDir?: string;
  endpoint?: string;
  authToken?: string;
  backend?: 'auto' | 'rust-broker-5b' | 'powershell-fallback' | 'posix-pgid';
  startupTimeoutMs?: number;
}): Promise<SpawnedRuntimeHostHandle> {
  const endpoint = options.endpoint ?? createLocalIpcEndpoint('lattice-runtime-host');
  const authToken = options.authToken ?? crypto.randomBytes(32).toString('hex');
  const thisFile = fileURLToPath(import.meta.url);
  const isTs = thisFile.endsWith('.ts');
  const nodeArgs = isTs
    ? ['--import', pathToFileURL(createRequire(import.meta.url).resolve('tsx')).href, thisFile]
    : [thisFile];

  const resolvedNode = resolveRuntimeHostNodeExecutable();
  const child = nodeSpawn(resolvedNode.executablePath, nodeArgs, {
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
    env: sanitizeSpawnEnv(process.env, {
      explicitOverrides: {
        NODE_NO_WARNINGS: '1',
        ...resolvedNode.envOverrides,
        LATTICE_RUNTIME_HOST_ENDPOINT: endpoint,
        LATTICE_RUNTIME_HOST_AUTH: authToken,
        LATTICE_RUNTIME_HOST_JOURNAL_DIR: path.resolve(options.journalDir),
        LATTICE_RUNTIME_HOST_DATA_DIR: path.resolve(options.dataDir ?? options.journalDir),
        LATTICE_RUNTIME_HOST_BACKEND: options.backend ?? 'auto',
        ...(process.env.CARGO_TARGET_DIR ? { CARGO_TARGET_DIR: process.env.CARGO_TARGET_DIR } : {}),
        ...(process.env.LATTICE_PROCESS_BROKER_PATH ? { LATTICE_PROCESS_BROKER_PATH: process.env.LATTICE_PROCESS_BROKER_PATH } : {}),
      },
    }),
  });

  const timeoutMs = options.startupTimeoutMs ?? 15_000;
  await new Promise<void>((resolve, reject) => {
    let settled = false;
    let outBuf = '';
    let errBuf = '';
    const done = (err?: Error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      child.stdout?.off('data', onOut);
      child.stderr?.off('data', onErr);
      child.off('exit', onExit);
      child.off('error', onError);
      if (err) reject(err);
      else resolve();
    };
    const timer = setTimeout(() => {
      try { child.kill('SIGKILL'); } catch { /* ignore */ }
      done(new Error(`lattice-runtime-host failed to start within ${timeoutMs}ms. stderr=${sanitizeHostStderr(errBuf.trim(), authToken)}`));
    }, timeoutMs);
    timer.unref?.();

    const onOut = (chunk: Buffer) => {
      outBuf += chunk.toString('utf8');
      const nl = outBuf.indexOf('\n');
      if (nl < 0) return;
      const line = outBuf.slice(0, nl).trim();
      try {
        const msg = JSON.parse(line) as { ready?: boolean };
        if (msg.ready) done();
      } catch {
        // ignore non-JSON prelude lines
      }
    };
    const onErr = (chunk: Buffer) => { errBuf += chunk.toString('utf8'); };
    const onExit = (code: number | null) => done(new Error(`lattice-runtime-host exited prematurely (code=${code}). stderr=${sanitizeHostStderr(errBuf.trim(), authToken)}`));
    const onError = (err: Error) => done(err);

    child.stdout?.on('data', onOut);
    child.stderr?.on('data', onErr);
    child.once('exit', onExit);
    child.once('error', onError);
  });

  return {
    child,
    pid: child.pid ?? 0,
    endpoint,
    authToken,
    kill() {
      try { child.kill('SIGKILL'); } catch { /* ignore */ }
    },
  };
}

/**
 * Reads non-secret provider binary & route choices from `dataDir/config.json` (mirroring `server/app.ts`)
 * so out-of-process v3 drivers inside `lattice-runtime-host` receive the exact same Claude subscription/API-key
 * route, runtime profile, bundled binary fallback, and Codex ChatGPT/API-key route as the service.
 * Never reads credentials or OAuth token files (Rule 3).
 */
export async function resolveHostProviderDriverOptions(dataDir: string): Promise<DefaultV3DriversOptions> {
  const [
    { DEFAULT_STRATA_URL },
    { resolveBinary, resolveBinaryAsync },
    { isExplicitClaudeBinary, claudeRoute, claudeSubscriptionProfile, selectClaudeBinary, selectedClaudeChooserRoute, toClaudeBinarySpec },
    { codexRoute },
    { loopbackBase, parseEndpoints, readLiveLocalEndpointsFile, resolveEndpoints, withLiveEndpoints },
    { defaultGrokBinary },
    { defaultHermesBinary },
    { missingBinary },
  ] = await Promise.all([
    import('../config.js'),
    import('../providers/common.js'),
    import('../agents/managed/claude-preflight.js'),
    import('../agents/managed/codex-policy.js'),
    import('../local/endpoints.js'),
    import('../agents/managed/crew-binaries.js'),
    import('../agents/managed/hermes-binary.js'),
    import('../providers/v3/drivers/missing-binary.js'),
  ]);

  const readDataDirHostConfig = (): {
    readonly strataUrl: string;
    readonly explicitStrataUrl?: string;
    readonly configuredEndpoints?: readonly LocalEndpointConfig[];
    readonly keyEnv: string;
    readonly binaries: Readonly<Record<string, string | undefined>>;
    readonly rawProviders: Readonly<Record<string, unknown>>;
  } => {
    const envStrataUrl = typeof process.env.AGENTIC_OS_STRATA_URL === 'string' && process.env.AGENTIC_OS_STRATA_URL.trim()
      ? process.env.AGENTIC_OS_STRATA_URL.trim()
      : undefined;
    // The same precedence as the app's own configuration (server/config.ts): an AGENTIC_OS_*_BIN override the service was
    // started with wins over data/config.json, so the host runs the binary the app is configured with (the stand-in's, in
    // QA) rather than discovering another on its PATH (2026-12-10, fail closed). Read before data/config.json, so a missing
    // or unreadable file never drops them (Nebula's review, 2026-12-10, P1).
    const envBinaries: Record<string, string> = {};
    for (const [k, name] of Object.entries(HOST_BINARY_ENV)) {
      const override = process.env[name]?.trim();
      if (override) envBinaries[k] = override;
    }
    try {
      const cfgPath = path.join(dataDir, 'config.json');
      const parsed = JSON.parse(fs.readFileSync(cfgPath, 'utf8')) as {
        local?: { strataUrl?: unknown; keyEnv?: unknown; endpoints?: unknown };
        providers?: Record<string, unknown>;
      };
      const fileStrataUrl = typeof parsed.local?.strataUrl === 'string' && parsed.local.strataUrl.trim()
        ? parsed.local.strataUrl.trim()
        : undefined;
      const explicitStrataUrl = envStrataUrl ?? fileStrataUrl;
      const hasEndpointsField = parsed.local !== undefined
        && Object.prototype.hasOwnProperty.call(parsed.local, 'endpoints')
        && parsed.local.endpoints !== undefined;
      // Preserve explicit `endpoints: []` as `[]` (never invent DEFAULT_STRATA_URL!).
      const configuredEndpoints = hasEndpointsField
        ? parseEndpoints(parsed.local!.endpoints).endpoints
        : explicitStrataUrl
          ? resolveEndpoints(undefined, explicitStrataUrl).endpoints
          : [];
      const strataUrl = explicitStrataUrl
        ?? configuredEndpoints[0]?.baseUrl.replace(/\/v1$/, '')
        ?? DEFAULT_STRATA_URL;
      const keyEnv = typeof parsed.local?.keyEnv === 'string' && parsed.local.keyEnv.trim()
        ? parsed.local.keyEnv.trim()
        : 'STRATA_API_KEY';
      const rawProviders = parsed.providers && typeof parsed.providers === 'object' && !Array.isArray(parsed.providers)
        ? parsed.providers
        : {};
      const binaries: Record<string, string | undefined> = {};
      for (const k of Object.keys(HOST_BINARY_ENV)) {
        const val = rawProviders[k];
        if (typeof val === 'string' && val.trim()) binaries[k] = val.trim();
      }
      Object.assign(binaries, envBinaries);
      return {
        strataUrl,
        ...(explicitStrataUrl ? { explicitStrataUrl } : {}),
        configuredEndpoints,
        keyEnv,
        binaries,
        rawProviders,
      };
    } catch {
      const configuredEndpoints = envStrataUrl
        ? resolveEndpoints(undefined, envStrataUrl).endpoints
        : undefined;
      return {
        strataUrl: envStrataUrl ?? DEFAULT_STRATA_URL,
        ...(envStrataUrl ? { explicitStrataUrl: envStrataUrl } : {}),
        ...(configuredEndpoints !== undefined ? { configuredEndpoints } : {}),
        keyEnv: 'STRATA_API_KEY',
        binaries: envBinaries,
        rawProviders: {},
      };
    }
  };

  const resolveLiveLocalEndpoints = () => {
    const liveCfg = readDataDirHostConfig();
    const liveProfiles = readLiveLocalEndpointsFile(dataDir, isHostPidAlive);
    const fallbackUrl = liveCfg.explicitStrataUrl ?? '';
    const merged = withLiveEndpoints(liveCfg.configuredEndpoints, fallbackUrl, liveProfiles);
    return {
      endpoints: merged ?? (liveCfg.configuredEndpoints === undefined ? resolveEndpoints(undefined, liveCfg.strataUrl).endpoints : []),
      fallbackUrl,
      defaultKeyEnv: liveCfg.keyEnv,
    };
  };

  // Fail closed (2026-12-10): a configured binary that cannot be resolved is refused with its reason, never replaced by
  // a bare command name the operating system would look up on PATH. With nothing configured, the runtime's documented
  // default is looked for once (the same names the app's runtime detection uses) and refused plainly when absent.
  const crewDefaults: Record<string, { readonly name: () => string; readonly label: string }> = {
    antigravityBinary: { name: () => 'agy', label: 'Antigravity' },
    grokBinary: { name: () => defaultGrokBinary(), label: 'Grok' },
    opencodeBinary: { name: () => 'opencode', label: 'OpenCode' },
    hermesBinary: { name: () => defaultHermesBinary(process.env), label: 'Hermes' },
  };
  const resolveConfiguredBin = (key: string, cfg = readDataDirHostConfig(), lookup = resolveBinary) => {
    const raw = cfg.binaries[key];
    const fallbackName = crewDefaults[key]?.name() ?? key;
    const label = crewDefaults[key]?.label ?? key;
    if (raw) return lookup(raw) ?? missingBinary(fallbackName, label, key, raw);
    return lookup(fallbackName) ?? missingBinary(fallbackName, label, key);
  };

  const parseClaudeProfile = (raw: unknown): ClaudeRuntimeProfile | undefined => {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
    const o = raw as Record<string, unknown>;
    if (typeof o.home !== 'string' || typeof o.userHome !== 'string' || typeof o.tempDir !== 'string') return undefined;
    if (!o.home.trim() || !o.userHome.trim() || !o.tempDir.trim()) return undefined;
    return {
      home: o.home,
      userHome: o.userHome,
      tempDir: o.tempDir,
      ...(typeof o.executableSha256 === 'string' && o.executableSha256.trim() ? { executableSha256: o.executableSha256.trim() } : {}),
    };
  };

  const missingExplicitPath = (raw: string, tag: string) =>
    path.isAbsolute(raw) ? path.resolve(raw) : path.resolve(dataDir, `__unresolved_${tag}_binary__`, raw);

  const resolveLiveClaudeConfig = (liveCfg = readDataDirHostConfig(), lookup = resolveBinary) => {
    const p = liveCfg.rawProviders;
    const claudeExplicitProfile = parseClaudeProfile(p.claudeProfile);
    const claudeSelectedRoute = selectedClaudeChooserRoute(
      claudeRoute(p.claudeManagedAuth, p.claudeManagedRoute),
      p.claudeManagedRouteChoice,
    );
    const claudeProfile = claudeExplicitProfile
      ?? (claudeSelectedRoute?.credential === 'subscription-oauth' ? claudeSubscriptionProfile() : undefined);
    const selected = selectClaudeBinary({
      configuredBinary: liveCfg.binaries.claudeBinary,
      hasExplicitProfile: Boolean(claudeExplicitProfile),
      dataDir,
      resolveExplicit: (raw) => lookup(raw),
      resolveInstalled: () => lookup('claude'),
      // Fail closed (2026-12-10): the configured or discovered Claude Code, or a plain refusal; never the bundled build.
      substitute: false,
    });
    return {
      ...(selected.chosen ? { installedBinary: toClaudeBinarySpec(selected.chosen, selected.configured) } : {}),
      ...(claudeSelectedRoute ? { route: claudeSelectedRoute } : {}),
      ...(claudeProfile ? { profile: claudeProfile } : {}),
    };
  };

  const resolveLiveCodexConfig = (liveCfg = readDataDirHostConfig(), lookup = resolveBinary) => {
    const p = liveCfg.rawProviders;
    const rawCodexBin = liveCfg.binaries.codexBinary;
    const isExplicitCodex = Boolean(rawCodexBin && rawCodexBin.toLowerCase() !== 'codex');
    const explicitCodexBin = isExplicitCodex && rawCodexBin ? lookup(rawCodexBin) : undefined;
    const codexBin = isExplicitCodex && rawCodexBin
      ? (explicitCodexBin ?? { path: missingExplicitPath(rawCodexBin, 'codex'), needsShell: false, unavailableReason: `Configured codexBinary could not be resolved: ${rawCodexBin}` })
      : lookup('codex');
    const selectedCodexRoute = codexRoute(p.codexManagedRoute) ? p.codexManagedRoute : undefined;
    return {
      ...(codexBin ? { binary: codexBin } : {}),
      ...(selectedCodexRoute ? { route: selectedCodexRoute } : {}),
      ...(typeof p.gitBinary === 'string' && p.gitBinary.trim() ? { gitBinary: p.gitBinary.trim() } : {}),
    };
  };

  const initialCfg = readDataDirHostConfig();
  // Host readiness used to wait for six serial PATH searches. Resolve the initial
  // snapshot together, with the same inherited PATH and no registry scan. A live
  // turn still rereads configuration and resolves its binary independently.
  const { claudeBinary, codexBinary } = initialCfg.binaries;
  const names = new Set([
    claudeBinary && isExplicitClaudeBinary(claudeBinary) ? claudeBinary : 'claude',
    codexBinary && codexBinary.toLowerCase() !== 'codex' ? codexBinary : 'codex',
    ...Object.entries(crewDefaults).map(([key, defaults]) => initialCfg.binaries[key] ?? defaults.name()),
  ]);
  const binaries = new Map(await Promise.all([...names].map(async name =>
    [name, await resolveBinaryAsync(name, { warmUp: true })] as const)));
  const initialLookup = (name: string) => binaries.get(name);
  const initialClaude = resolveLiveClaudeConfig(initialCfg, initialLookup);
  const initialCodex = resolveLiveCodexConfig(initialCfg, initialLookup);
  const initialAgy = resolveConfiguredBin('antigravityBinary', initialCfg, initialLookup);
  const initialGrok = resolveConfiguredBin('grokBinary', initialCfg, initialLookup);
  const initialOpenCode = resolveConfiguredBin('opencodeBinary', initialCfg, initialLookup);
  const initialHermes = resolveConfiguredBin('hermesBinary', initialCfg, initialLookup);

  return {
    dataDir,
    claude: {
      ...initialClaude,
      resolveConfig: () => resolveLiveClaudeConfig(),
    },
    codex: {
      ...initialCodex,
      resolveConfig: () => resolveLiveCodexConfig(),
    },
    antigravity: {
      ...(initialAgy ? { bin: initialAgy } : {}),
      resolveBin: () => resolveConfiguredBin('antigravityBinary'),
    },
    grok: {
      ...(initialGrok ? { bin: initialGrok } : {}),
      resolveBin: () => resolveConfiguredBin('grokBinary'),
    },
    opencode: {
      ...(initialOpenCode ? { bin: initialOpenCode } : {}),
      resolveBin: () => resolveConfiguredBin('opencodeBinary'),
    },
    localStrata: {
      url: loopbackBase(initialCfg.strataUrl) ?? DEFAULT_STRATA_URL,
      keyEnv: initialCfg.keyEnv,
      resolveEndpoints: resolveLiveLocalEndpoints,
      resolveEndpoint: () => {
        const live = readDataDirHostConfig();
        return { url: loopbackBase(live.strataUrl) ?? DEFAULT_STRATA_URL, keyEnv: live.keyEnv };
      },
      dataDir,
    },
    localHermes: {
      ...(initialHermes ? { bin: initialHermes } : {}),
      resolveBin: () => resolveConfiguredBin('hermesBinary'),
    },
  };
}

export async function runRuntimeHostMain(): Promise<void> {
  // Ignore EPIPE when a detached parent service closes stdio pipes during service restart.
  process.stdout?.on('error', () => undefined);
  process.stderr?.on('error', () => undefined);

  const endpoint = process.env.LATTICE_RUNTIME_HOST_ENDPOINT;
  const authToken = process.env.LATTICE_RUNTIME_HOST_AUTH;
  const journalDir = process.env.LATTICE_RUNTIME_HOST_JOURNAL_DIR;
  const dataDir = process.env.LATTICE_RUNTIME_HOST_DATA_DIR?.trim() || journalDir;
  const backend = (process.env.LATTICE_RUNTIME_HOST_BACKEND ?? 'auto') as 'auto' | 'rust-broker-5b' | 'powershell-fallback' | 'posix-pgid';
  const persistRestart = process.env.LATTICE_RUNTIME_HOST_PERSIST_RESTART === '1';
  const descriptorPath = process.env.LATTICE_RUNTIME_HOST_DESCRIPTOR_PATH?.trim() || undefined;
  const configuredGraceMs = clampOrphanGraceMs(
    process.env.LATTICE_RUNTIME_HOST_ORPHAN_GRACE_MS !== undefined
      ? Number(process.env.LATTICE_RUNTIME_HOST_ORPHAN_GRACE_MS)
      : undefined,
  );
  const parentPidRaw = Number(process.env.LATTICE_RUNTIME_HOST_PARENT_PID ?? '');
  let parentPid = Number.isInteger(parentPidRaw) && parentPidRaw > 0 ? parentPidRaw : 0;
  let parentCreatedAt = process.env.LATTICE_RUNTIME_HOST_PARENT_CREATED_AT?.trim() || undefined;
  let parentCreatedAtNs = filetimeTicksToUnixNs(parentCreatedAt);
  let parentExe = process.env.LATTICE_RUNTIME_HOST_PARENT_EXE?.trim() || undefined;
  const parentPollRaw = Number(process.env.LATTICE_RUNTIME_HOST_PARENT_POLL_MS ?? '1000');
  const parentPollMs = Number.isFinite(parentPollRaw) ? Math.min(10_000, Math.max(50, Math.round(parentPollRaw))) : 1000;
  if (!endpoint || !authToken || !journalDir || !dataDir) {
    throw new Error('Missing LATTICE_RUNTIME_HOST_ENDPOINT / LATTICE_RUNTIME_HOST_AUTH / LATTICE_RUNTIME_HOST_JOURNAL_DIR.');
  }

  let parentWatch: ReturnType<typeof setInterval> | undefined;
  let orphanTimer: ReturnType<typeof setTimeout> | undefined;
  let shuttingDown = false;
  const serverHolder: { current?: RuntimeHostServer } = {};

  const clearOrphanTimer = () => {
    if (orphanTimer) {
      clearTimeout(orphanTimer);
      orphanTimer = undefined;
    }
  };

  const shutdown = () => {
    if (shuttingDown) return;
    shuttingDown = true;
    clearOrphanTimer();
    if (parentWatch) {
      clearInterval(parentWatch);
      parentWatch = undefined;
    }
    removeHostDescriptor(descriptorPath, endpoint);
    void (async () => {
      // Session-scoped teardown only: `server.close()` terminates active hosted operations and sessions
      // through their owned ProcessHost job handles and never sweeps unrelated/breakaway processes.
      await (serverHolder.current ? serverHolder.current.close() : Promise.resolve()).catch(() => undefined);
    })().finally(() => {
      removeHostDescriptor(descriptorPath, endpoint);
      process.exit(0);
    });
  };

  const armOrphanTimer = (graceMs?: number): number => {
    const effectiveMs = clampOrphanGraceMs(graceMs, configuredGraceMs);
    clearOrphanTimer();
    orphanTimer = setTimeout(() => {
      orphanTimer = undefined;
      shutdown();
    }, effectiveMs);
    return effectiveMs;
  };

  let watchGeneration = 0;
  let identityCheckInFlight = false;
  let pollTicks = 0;
  const onParentLost = () => {
    if (shuttingDown) return;
    if (persistRestart) {
      if (!orphanTimer) {
        armOrphanTimer(configuredGraceMs);
      }
      return;
    }
    shutdown();
  };

  const verifyParentIdentityOnce = (
    gen: number,
    pid: number,
    createdAt: string | undefined,
    createdAtNs: string | undefined,
    exe: string | undefined,
    allowFallback = false,
  ) => {
    if (shuttingDown || process.platform !== 'win32' || pid <= 0 || !exe || identityCheckInFlight) return;
    const warmHost = serverHolder.current?.getProcessHost();
    const warmHealth = warmHost?.health();
    if (warmHost && isWarmRustBrokerHealth(warmHealth) && createdAtNs) {
      identityCheckInFlight = true;
      void warmHost
        .inspect({ pid, createdAtNs, executablePath: exe })
        .then((obs) => {
          if (shuttingDown || gen !== watchGeneration || pid !== parentPid) return;
          if (obs.state === 'gone' || obs.state === 'reused') {
            onParentLost();
          }
        })
        .catch(() => undefined)
        .finally(() => {
          identityCheckInFlight = false;
        });
      return;
    }
    if (!allowFallback || !createdAt) return;
    identityCheckInFlight = true;
    void inspectWindowsProcess(pid, {
      pid,
      createdAt,
      executable: exe,
    })
      .then((obs) => {
        if (shuttingDown || gen !== watchGeneration || pid !== parentPid) return;
        if (obs.state === 'gone' || obs.state === 'reused') {
          onParentLost();
        }
      })
      .catch(() => undefined)
      .finally(() => {
        identityCheckInFlight = false;
      });
  };

  const server = new RuntimeHostServer({
    endpoint,
    authToken,
    journalDir,
    processHostOptions: { backend },
    // Option B + Track A2 C1: default-option drivers in the host child fail closed unless a verified
    // RuntimeHostPolicyEnvelope accompanies session/turn operations.
    defaultDriversFailClosed: true,
    persistRestart,
    orphanGraceMs: configuredGraceMs,
    onControllerHello: (info) => {
      if (info.verified) {
        clearOrphanTimer();
        if (info.controllerPid && info.controllerPid > 0) {
          watchGeneration += 1;
          parentPid = info.controllerPid;
          parentCreatedAt = info.controllerCreatedAt;
          parentCreatedAtNs = info.controllerCreatedAtNs ?? filetimeTicksToUnixNs(info.controllerCreatedAt);
          parentExe = info.controllerExecutable;
          verifyParentIdentityOnce(watchGeneration, parentPid, parentCreatedAt, parentCreatedAtNs, parentExe, true);
        }
        return;
      }
      // Unverified `hello` can never repoint ownership to a different PID or clear an active orphan grace timer.
      if (orphanTimer) return;
      if (info.controllerPid && info.controllerPid > 0 && (parentPid <= 0 || info.controllerPid === parentPid)) {
        parentPid = info.controllerPid;
        if (info.controllerCreatedAt && !parentCreatedAt) {
          parentCreatedAt = info.controllerCreatedAt;
          parentCreatedAtNs = filetimeTicksToUnixNs(info.controllerCreatedAt);
        }
        if (info.controllerExecutable && !parentExe) {
          parentExe = info.controllerExecutable;
        }
      }
    },
    onDetachForRestart: (graceMs) => armOrphanTimer(graceMs),
    onControllerDisconnect: () => {
      if (shuttingDown || parentPid <= 0) return;
      const gen = watchGeneration;
      const pid = parentPid;
      if (!isHostPidAlive(pid)) {
        if (gen === watchGeneration && pid === parentPid) onParentLost();
        return;
      }
      verifyParentIdentityOnce(gen, pid, parentCreatedAt, parentCreatedAtNs, parentExe, true);
    },
    onBeforeShutdown: () => {
      clearOrphanTimer();
      removeHostDescriptor(descriptorPath, endpoint);
    },
  });
  serverHolder.current = server;
  const identity = server.prepareIdentity();
  let started: Awaited<ReturnType<typeof server.start>>;
  try {
    const [, driverOptions, { registerDefaultV3Drivers }] = await Promise.all([
      identity, resolveHostProviderDriverOptions(dataDir), import('../providers/v3/index.js'),
    ]);
    registerDefaultV3Drivers(server.getSessionRegistry(), driverOptions);
    started = await server.start();
  } catch (err) {
    await identity.catch(() => undefined);
    await server.close().catch(() => undefined);
    throw err;
  }
  // Emit a single ready JSON line on stdout without ever leaking authToken.
  process.stdout.write(`${JSON.stringify({ ready: true, endpoint: started.endpoint })}\n`);

  if (parentPid > 0) {
    verifyParentIdentityOnce(watchGeneration, parentPid, parentCreatedAt, parentCreatedAtNs, parentExe, true);
  }
  if (parentPid > 0 || persistRestart) {
    parentWatch = setInterval(() => {
      if (shuttingDown || parentPid <= 0) return;
      pollTicks += 1;
      const gen = watchGeneration;
      const pid = parentPid;
      if (!isHostPidAlive(pid)) {
        if (gen === watchGeneration && pid === parentPid) {
          onParentLost();
        }
        return;
      }
      // Every 5 ticks (~5s), re-verify parent identity against PID reuse ONLY via the warm Rust broker (<1ms).
      // Item #8: Never spawn PowerShell on the periodic check in the fallback path.
      const warmHealth = serverHolder.current?.getProcessHost()?.health();
      if (pollTicks % 5 === 0 && isWarmRustBrokerHealth(warmHealth) && parentCreatedAtNs && parentExe) {
        verifyParentIdentityOnce(gen, pid, parentCreatedAt, parentCreatedAtNs, parentExe, false);
      }
    }, parentPollMs);
    parentWatch.unref?.();
  }
  process.on('SIGTERM', shutdown);
  process.on('SIGINT', shutdown);
}

/**
 * Returns true ONLY when the host's ProcessHost is the warm in-memory Rust Win32 broker (`rust-broker-5b`),
 * never `powershell-fallback`. Used to guarantee the 5-second periodic parent check never spawns PowerShell.
 */
export function isWarmRustBrokerHealth(
  health: { readonly backend?: string; readonly ready?: boolean } | undefined,
): boolean {
  return Boolean(health && health.backend === 'rust-broker-5b' && health.ready === true);
}

/**
 * Clean `isMain` guard so importing `RuntimeHostServer` in tests or services never auto-starts a host server.
 */
export function isRuntimeHostMain(
  argv1: string | undefined = process.argv[1],
  metaUrl: string = import.meta.url,
): boolean {
  if (!argv1) return false;
  try {
    return path.resolve(argv1) === path.resolve(fileURLToPath(metaUrl));
  } catch {
    return false;
  }
}

if (isRuntimeHostMain()) {
  runRuntimeHostMain().catch((err) => {
    const raw = err instanceof Error ? err.stack ?? err.message : String(err);
    process.stderr.write(`${sanitizeHostStderr(raw, process.env.LATTICE_RUNTIME_HOST_AUTH)}\n`);
    process.exit(1);
  });
}
