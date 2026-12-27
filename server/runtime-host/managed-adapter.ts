import fs from 'node:fs';
import path from 'node:path';
import type { TurnSignal } from '../../shared/limits.js';
import type {
  ManagedRuntimeHostExecutionHandle,
  ManagedRuntimeHostExecutionRequest,
  ManagedRuntimeHostExecutionResult,
  ManagedRuntimeHostStreamEvent,
  ManagedRuntimeTurnState,
  RuntimeHostRoutingMode,
  SanitizedRuntimeHostSummary,
} from '../../shared/native-architecture-contracts.js';
import {
  ALLOWED_BACKENDS,
  assertAllowedBackend,
  type AllowedBackend,
} from '../../shared/runtime-contract-v2.js';
import { RUNTIME_DECISIONS, type RuntimeDecision } from '../../shared/unified.js';
import { COMPONENT_KEY } from '../../shared/components.js';
import type { LatticeDbClient } from '../db/lattice-client.js';
import type { ReconciliationReport } from '../db/outbox.js';
import { isAbsoluteExecutablePath } from '../process/contract.js';
import type {
  ConfinementMode,
  LocalSubBackend,
  ProviderControlRequest,
  ProviderControlResponse,
  SessionVisibility,
} from '../providers/v3/contract.js';
import { assertControlScope } from '../providers/v3/contract.js';
import { SendLedger } from '../providers/v3/ledger.js';
import type { RuntimeHostNetworkGrant } from '../providers/v3/host-policy-transport.js';
import type { HostToolCallbackHandler, SessionCallbackHandler } from './client.js';
import type {
  AcquireSessionInput,
  CancelSessionTurnResponse,
  CloseSessionResponse,
  DispatchSessionTurnInput,
  ClaudeWriterResponse,
  ListSessionsResponse,
  OpenSessionInput,
  RenameSessionResponse,
  RespondControlResponse,
  RuntimeJournalEvent,
  RuntimeOperationMeta,
  SessionRpcSnapshot,
  SubscriptionAuthMode,
} from './protocol.js';
import type { SupervisedRuntimeHostClient } from './supervised-client.js';

export const ALLOWED_MANAGED_RUNTIME_BACKENDS: readonly AllowedBackend[] = ALLOWED_BACKENDS;

/**
 * Per-provider positive environment allowlists preserving subscription auth isolation while preventing
 * ambient credentials from leaking across providers or from retired providers.
 */
export const PROVIDER_SUBSCRIPTION_ENV_ALLOWLIST: Readonly<
  Record<AllowedBackend, Readonly<Record<SubscriptionAuthMode, readonly string[]>>>
> = {
  claude: {
    subscription: ['CLAUDE_CONFIG_DIR', 'ANTHROPIC_BASE_URL'],
    api_key_ref: ['ANTHROPIC_API_KEY', 'ANTHROPIC_BASE_URL', 'CLAUDE_CONFIG_DIR'],
    local_endpoint: ['ANTHROPIC_BASE_URL', 'CLAUDE_CONFIG_DIR'],
  },
  codex: {
    subscription: ['CODEX_HOME', 'OPENAI_BASE_URL'],
    api_key_ref: ['OPENAI_API_KEY', 'OPENAI_BASE_URL', 'CODEX_HOME'],
    local_endpoint: ['OPENAI_BASE_URL', 'CODEX_HOME'],
  },
  antigravity: {
    subscription: ['GEMINI_CLI_HOME', 'ANTIGRAVITY_HOME', 'GOOGLE_CLOUD_PROJECT', 'GOOGLE_CLOUD_LOCATION'],
    api_key_ref: ['GEMINI_API_KEY', 'GOOGLE_API_KEY', 'GEMINI_CLI_HOME', 'ANTIGRAVITY_HOME'],
    local_endpoint: ['GEMINI_CLI_HOME', 'ANTIGRAVITY_HOME'],
  },
  grok: {
    subscription: ['GROK_HOME', 'XAI_BASE_URL'],
    api_key_ref: ['XAI_API_KEY', 'GROK_API_KEY', 'XAI_BASE_URL', 'GROK_HOME'],
    local_endpoint: ['XAI_BASE_URL', 'GROK_HOME'],
  },
  opencode: {
    subscription: ['OPENCODE_CONFIG_DIR', 'OPENCODE_HOME', 'XDG_CONFIG_HOME', 'XDG_DATA_HOME'],
    api_key_ref: ['OPENCODE_API_KEY', 'OPENCODE_CONFIG_DIR', 'OPENCODE_HOME', 'XDG_CONFIG_HOME', 'XDG_DATA_HOME'],
    local_endpoint: ['OPENCODE_CONFIG_DIR', 'OPENCODE_HOME', 'OLLAMA_HOST', 'OPENAI_BASE_URL'],
  },
  local: {
    subscription: ['LATTICE_LOCAL_ENDPOINT', 'OLLAMA_HOST', 'LLAMA_SERVER_URL', 'OPENAI_BASE_URL'],
    api_key_ref: ['LATTICE_LOCAL_ENDPOINT', 'OLLAMA_HOST', 'LLAMA_SERVER_URL', 'OPENAI_BASE_URL', 'OPENAI_API_KEY'],
    local_endpoint: ['LATTICE_LOCAL_ENDPOINT', 'OLLAMA_HOST', 'LLAMA_SERVER_URL', 'OPENAI_BASE_URL'],
  },
};

export const TURN_TOOLS_ENV_ALLOWLIST: readonly string[] = [
  'AGENTIC_OS_TURN_TOOLS_URL',
  'AGENTIC_OS_TURN_TOOLS_TOKEN',
  'AGENTIC_OS_TURN_TOOLS_SESSION',
  'LATTICE_TURN_TOOLS_ENABLED',
];

export class RuntimeHostUnavailableError extends Error {
  readonly code = 'RUNTIME_HOST_UNAVAILABLE' as const;
  readonly fallbackRecommended = true as const;
  readonly phase = 'phase0' as const;
  readonly reason: string;

  constructor(reason: string) {
    super(`Managed runtime host is unavailable (Phase 0 deterministic fallback permitted): ${reason}`);
    this.name = 'RuntimeHostUnavailableError';
    this.reason = reason;
  }
}

export interface ManagedRuntimePermissions {
  readonly policyMode?: 'review' | 'workspace';
  readonly network?: 'off' | 'ask' | 'on';
  readonly networkDestinations?: readonly string[];
  readonly networkGrant?: RuntimeHostNetworkGrant;
  readonly approvals?: 'ask' | 'scoped' | 'trusted';
  readonly allowedRoots?: readonly string[];
  readonly protectedRoots?: readonly string[];
}

export interface ManagedRuntimeContextMetadata {
  readonly projectId?: string;
  readonly conversationId?: string;
  readonly threadId?: string;
  readonly agentId?: string;
  readonly worktreeId?: string;
  readonly contextScopeHash?: string;
  readonly attachmentRoots?: readonly string[];
  readonly turnTools?: readonly string[];
  readonly extra?: Readonly<Record<string, unknown>>;
}

export interface ManagedRuntimeTurnToolEvent {
  readonly kind: 'turn_tool';
  readonly phase: 'call' | 'result';
  readonly callId: string;
  readonly tool: string;
  readonly args?: unknown;
  readonly success?: boolean;
  readonly text?: string;
}

export interface ManagedRuntimeApprovalEvent {
  readonly kind: 'approval_request' | 'approval_resolved';
  readonly requestId: string;
  readonly title?: string;
  readonly detail?: string;
  readonly scope?: string;
  readonly decisions?: readonly string[];
  readonly decision?: RuntimeDecision;
  readonly receipt?: string;
  readonly request?: ProviderControlRequest;
}

export interface ManagedRuntimeInputEvent {
  readonly kind: 'input_request' | 'input_resolved';
  readonly requestId: string;
  readonly prompt?: string;
  readonly questions?: readonly unknown[];
  readonly decision?: RuntimeDecision;
  readonly receipt?: string;
  readonly request?: ProviderControlRequest;
}

export interface ManagedRuntimeNiiCardEvent {
  readonly kind: 'nii_card';
  readonly componentId: string;
  readonly componentType: string;
  readonly rev: number;
  readonly state: string;
  readonly title?: string;
  readonly body?: unknown;
}

export interface ManagedRuntimeUsageEvent {
  readonly inputTokens?: number;
  readonly outputTokens?: number;
  readonly totalTokens?: number;
  readonly cachedTokens?: number;
  readonly cacheWriteTokens?: number;
  readonly costUsd?: number;
}

const USAGE_FIELDS = ['inputTokens', 'outputTokens', 'totalTokens', 'cachedTokens', 'cacheWriteTokens', 'costUsd'] as const;

/** The numeric fields of a journaled usage progress payload; undefined when it carries none. */
export function usageFromProgress(rec: Record<string, unknown>): ManagedRuntimeUsageEvent | undefined {
  const out: Record<string, number> = {};
  for (const k of USAGE_FIELDS) {
    const v = rec[k];
    if (typeof v === 'number' && Number.isFinite(v) && v >= 0) out[k] = v;
  }
  return Object.keys(out).length ? (out as ManagedRuntimeUsageEvent) : undefined;
}

export interface ManagedRuntimeTurnCallbacks {
  readonly onEvent?: (event: ManagedRuntimeHostStreamEvent) => void;
  readonly onJournalSeq?: (seq: number) => void;
  readonly onStateChange?: (state: ManagedRuntimeTurnState, event?: ManagedRuntimeHostStreamEvent) => void;
  readonly onTurnTool?: (event: ManagedRuntimeTurnToolEvent, raw: ManagedRuntimeHostStreamEvent) => void;
  readonly onApproval?: (event: ManagedRuntimeApprovalEvent, raw: ManagedRuntimeHostStreamEvent) => void;
  readonly onInput?: (event: ManagedRuntimeInputEvent, raw: ManagedRuntimeHostStreamEvent) => void;
  readonly onNiiCard?: (event: ManagedRuntimeNiiCardEvent, raw: ManagedRuntimeHostStreamEvent) => void;
  readonly onLimitSignal?: (signal: TurnSignal, raw: ManagedRuntimeHostStreamEvent) => void;
  /** A turn's token report as the driver emitted it (numbers only); the swarm's and the app's token counts read it. */
  readonly onUsage?: (usage: ManagedRuntimeUsageEvent, raw: ManagedRuntimeHostStreamEvent) => void;
  readonly onText?: (text: string, raw: ManagedRuntimeHostStreamEvent) => void;
  readonly onDiagnostic?: (text: string, level: 'info' | 'warn' | 'error') => void;
  readonly onAcknowledged?: (nativeTurnId: string, raw: ManagedRuntimeHostStreamEvent) => void;
  readonly onIdentified?: (
    nativeId: string,
    provenance: { readonly hostTools?: readonly string[]; readonly parentThreadId?: string; readonly forkedFromId?: string } | undefined,
    raw: ManagedRuntimeHostStreamEvent,
  ) => void;
}

export interface ManagedRuntimeTurnOptions {
  readonly permissions?: ManagedRuntimePermissions;
  readonly contextMetadata?: ManagedRuntimeContextMetadata;
  readonly keepStdinOpen?: boolean;
  readonly callbacks?: ManagedRuntimeTurnCallbacks;
}

export interface ManagedRuntimeSessionTurnRequest extends DispatchSessionTurnInput {
  readonly provider: AllowedBackend;
  readonly localBackend?: LocalSubBackend;
  readonly cwd: string;
}

export interface ManagedRuntimeSessionTurnOptions {
  readonly permissions?: ManagedRuntimePermissions;
  readonly hostToolHandler?: HostToolCallbackHandler;
  /** Alias for `hostToolHandler` for bidirectional turn-scoped host-tool callbacks. */
  readonly onHostToolCall?: HostToolCallbackHandler;
  readonly callbacks?: ManagedRuntimeTurnCallbacks;
  /** Invoked synchronously with the turn handle before IPC dispatch so callers can wire control/cancel hooks race-free. */
  readonly onHandle?: (handle: ManagedRuntimeTurnHandle) => void;
}

export interface ManagedRuntimeHostAdapterOptions {
  readonly host: SupervisedRuntimeHostClient;
  readonly dataDir?: string;
  readonly allowedRoots?: readonly string[];
  readonly protectedRoots?: readonly string[];
  readonly ledger?: SendLedger;
}

export interface ManagedRuntimeHostAvailability {
  readonly available: boolean;
  readonly mode: Extract<RuntimeHostRoutingMode, 'live-out-of-process-host' | 'fallback'>;
  readonly reason?: string;
  readonly summary: SanitizedRuntimeHostSummary;
}

export interface ManagedRuntimeTurnHandle extends ManagedRuntimeHostExecutionHandle {
  readonly sessionId: string;
  readonly state: ManagedRuntimeTurnState;
  readonly phase: 'phase0' | 'phase1';
  readonly canFallback: boolean;
  readonly lastSeq: number;
  sendInput?(data: string, endStdin?: boolean): Promise<{ readonly written: boolean }>;
  /** Protocol-real control resolution RPC (never writes fake JSON to child stdin). */
  respondControl(response: ProviderControlResponse): Promise<RespondControlResponse>;
  respondApproval(
    requestId: string,
    decision: RuntimeDecision | 'allow' | 'allow_once' | 'allow_scope',
    detail?: string,
  ): Promise<RespondControlResponse>;
  respondInput(
    requestId: string,
    answers: Readonly<Record<string, readonly string[]>>,
    detail?: string,
  ): Promise<RespondControlResponse>;
  cancel?(opts?: { readonly cooperative?: boolean; readonly reason?: string }): Promise<CancelSessionTurnResponse>;
  reattach(): Promise<void>;
  settleUncertain(reason?: string): void;
}

const RETIRED_BACKEND_SET = new Set(['cursor', 'cursor_removed']);
const PRE_EXECUTION_HOST_REJECTIONS = new Set([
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

function normalizeForContainment(targetPath: string): string {
  const resolved = path.resolve(targetPath);
  try {
    const real = fs.realpathSync.native ? fs.realpathSync.native(resolved) : fs.realpathSync(resolved);
    return process.platform === 'win32' ? real.toLowerCase() : real;
  } catch {
    return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
  }
}

function isPathInside(childPath: string, rootPath: string): boolean {
  const child = normalizeForContainment(childPath);
  const root = normalizeForContainment(rootPath);
  if (child === root) return true;
  const rel = path.relative(root, child);
  return rel !== '' && !rel.startsWith('..') && !path.isAbsolute(rel);
}

function validateManagedBackend(backend: unknown): AllowedBackend {
  if (typeof backend === 'string' && RETIRED_BACKEND_SET.has(backend.trim().toLowerCase())) {
    throw Object.assign(
      new Error(`Provider backend '${backend}' has been permanently removed and is refused fail-closed.`),
      { code: 'RETIRED_BACKEND' },
    );
  }
  try {
    return assertAllowedBackend(backend, 'managed runtime backend');
  } catch (err) {
    throw Object.assign(
      new Error(err instanceof Error ? err.message : `Unsupported managed runtime backend: ${String(backend)}`),
      { code: 'UNSUPPORTED_BACKEND' },
    );
  }
}

function validateCwdScope(
  cwd: string,
  allowedRoots: readonly string[] | undefined,
  protectedRoots: readonly string[] | undefined,
): void {
  if (!isAbsoluteExecutablePath(cwd)) {
    throw Object.assign(
      new Error(`Refusing non-absolute or unsafe working directory '${cwd}'.`),
      { code: 'INVALID_CWD' },
    );
  }
  if (protectedRoots && protectedRoots.length > 0) {
    for (const prot of protectedRoots) {
      if (isPathInside(cwd, prot)) {
        throw Object.assign(
          new Error('Refusing working directory inside a protected root.'),
          { code: 'CWD_PROTECTED_ROOT' },
        );
      }
    }
  }
  if (allowedRoots && allowedRoots.length > 0) {
    const insideAllowed = allowedRoots.some((root) => isPathInside(cwd, root));
    if (!insideAllowed) {
      throw Object.assign(
        new Error('Refusing working directory outside configured allowed roots.'),
        { code: 'CWD_OUT_OF_SCOPE' },
      );
    }
  }
}

function isRetiredCursorEnvKey(key: string): boolean {
  return key.trim().toUpperCase().startsWith('CURSOR_');
}

function normalizeControlDecision(decision: RuntimeDecision | 'allow' | 'allow_once' | 'allow_scope'): RuntimeDecision {
  if (decision === 'allow' || decision === 'allow_once') return 'allow-once';
  if (decision === 'allow_scope') return 'allow-turn';
  return decision;
}

function buildProviderEnvPropagation(
  backend: AllowedBackend,
  request: ManagedRuntimeHostExecutionRequest,
  permissions?: ManagedRuntimePermissions,
): {
  readonly extraEnvAllowlist: string[];
  readonly explicitEnvOverrides: Record<string, string>;
} {
  const authMode: SubscriptionAuthMode = request.subscriptionAuthMode ?? (backend === 'local' ? 'local_endpoint' : 'subscription');
  const allowSet = new Set<string>(PROVIDER_SUBSCRIPTION_ENV_ALLOWLIST[backend][authMode]);
  if (request.turnToolsEnabled) {
    for (const k of TURN_TOOLS_ENV_ALLOWLIST) allowSet.add(k);
  }
  if (request.extraEnvAllowlist) {
    for (const k of request.extraEnvAllowlist) {
      const trimmed = k.trim();
      if (trimmed && !isRetiredCursorEnvKey(trimmed)) {
        allowSet.add(trimmed);
      }
    }
  }

  const explicitEnvOverrides: Record<string, string> = {
    LATTICE_PROVIDER_BACKEND: backend,
    LATTICE_SUBSCRIPTION_AUTH_MODE: authMode,
    LATTICE_ORDERING_SCOPE: request.orderingScope,
    ...(request.turnToolsEnabled ? { LATTICE_TURN_TOOLS_ENABLED: '1' } : {}),
    ...(permissions?.policyMode ? { LATTICE_POLICY_MODE: permissions.policyMode } : {}),
    ...(permissions?.network ? { LATTICE_NETWORK_MODE: permissions.network } : {}),
    ...(permissions?.approvals ? { LATTICE_APPROVAL_MODE: permissions.approvals } : {}),
  };

  if (request.explicitEnvOverrides) {
    for (const [k, v] of Object.entries(request.explicitEnvOverrides)) {
      if (isRetiredCursorEnvKey(k)) continue;
      explicitEnvOverrides[k] = v;
    }
  }

  return {
    extraEnvAllowlist: [...allowSet],
    explicitEnvOverrides,
  };
}

function mapResourceState(
  raw: unknown,
  fallback: ManagedRuntimeHostExecutionResult['resourceState'],
): ManagedRuntimeHostExecutionResult['resourceState'] {
  if (raw === 'resources_released' || raw === 'release_pending' || raw === 'release_unconfirmed') {
    return raw;
  }
  return fallback;
}

function parseNiiCard(payload: Record<string, unknown>): ManagedRuntimeNiiCardEvent | undefined {
  if (payload.kind === 'card' && typeof payload.cardId === 'string' && typeof payload.cardType === 'string') {
    return {
      kind: 'nii_card',
      componentId: payload.cardId,
      componentType: payload.cardType,
      rev: typeof payload.rev === 'number' ? payload.rev : 1,
      state: typeof payload.state === 'string' ? payload.state : 'open',
      ...(typeof payload.title === 'string' ? { title: payload.title } : {}),
      ...(payload.body !== undefined ? { body: payload.body } : {}),
    };
  }
  if (payload.kind === 'nii_card' && typeof payload.componentId === 'string' && typeof payload.componentType === 'string') {
    return {
      kind: 'nii_card',
      componentId: payload.componentId,
      componentType: payload.componentType,
      rev: typeof payload.rev === 'number' ? payload.rev : 1,
      state: typeof payload.state === 'string' ? payload.state : 'open',
      ...(typeof payload.title === 'string' ? { title: payload.title } : {}),
      ...(payload.body !== undefined ? { body: payload.body } : {}),
    };
  }
  const ptr = payload[COMPONENT_KEY];
  if (ptr && typeof ptr === 'object' && !Array.isArray(ptr)) {
    const rec = ptr as Record<string, unknown>;
    if (typeof rec.id === 'string' && typeof rec.type === 'string') {
      return {
        kind: 'nii_card',
        componentId: rec.id,
        componentType: rec.type,
        rev: typeof rec.rev === 'number' ? rec.rev : 1,
        state: typeof rec.state === 'string' ? rec.state : 'open',
        ...(payload.body !== undefined ? { body: payload.body } : {}),
      };
    }
  }
  return undefined;
}

/**
 * Protocol-real managed session & turn adapter over `SupervisedRuntimeHostClient`.
 *
 * - Zero stdout prefix scraping and zero stdin JSON control injection.
 * - Enforces strict Phase 0 / Phase 1 non-duplication boundary via `SendLedger`:
 *   - Phase 0 (pre-dispatch): deterministic fallback permitted (`RuntimeHostUnavailableError`).
 *   - Phase 1 (post-submission): fallback FORBIDDEN; disconnects must reconnect + `queryOperation`
 *     or settle conservatively as `uncertain` (`executionState: 'uncertain'`, `resourceState: 'release_unconfirmed'`).
 * - Supports all 6 allowed providers (`claude`, `codex`, `antigravity`, `grok`, `opencode`, `local`),
 *   refuses retired `cursor` fail-closed, validates cwd roots, preserves env allowlists,
 *   monotonic `seq` replay, and strict 3-state separation (`resultState` / `executionState` / `resourceState`).
 */
export class ManagedRuntimeHostAdapter {
  readonly ledger: SendLedger;
  private readonly host: SupervisedRuntimeHostClient;
  private readonly allowedRoots: readonly string[] | undefined;
  private readonly protectedRoots: readonly string[] | undefined;
  private readonly activeHandles = new Map<string, ManagedRuntimeTurnHandle>();
  private readonly activeCleanups = new Map<string, () => void>();
  private readonly unbindDisconnect: () => void;

  constructor(options: ManagedRuntimeHostAdapterOptions) {
    this.host = options.host;
    this.allowedRoots = options.allowedRoots;
    this.protectedRoots = options.protectedRoots;
    this.ledger = options.ledger ?? new SendLedger({ dataDir: options.dataDir ?? options.host.dataDir });
    this.unbindDisconnect = this.host.onDisconnect((info) => {
      // Intentional client disconnects allow reconnect + reattach; unexpected host crashes settle active turns conservatively as uncertain (`unknown` + `release_unconfirmed` quarantine).
      if (info?.intentional) return;
      for (const handle of [...this.activeHandles.values()]) {
        handle.settleUncertain('Runtime host crashed or disconnected unexpectedly mid-turn; outcome unknown.');
      }
    });
  }

  dispose(): void {
    this.unbindDisconnect();
  }

  getSanitizedSummary(): SanitizedRuntimeHostSummary {
    return this.host.getSanitizedSummary();
  }

  /** Returns true if `scope` is currently quarantined on this adapter's supervised runtime host. */
  isScopeQuarantined(scope: string): boolean {
    return this.host.isScopeQuarantined(scope);
  }

  /** Lists all currently quarantined ordering scopes (including `release_unconfirmed` scopes). */
  listQuarantinedScopes(): readonly string[] {
    return this.host.listQuarantinedScopes();
  }

  /** Explicitly clears a quarantined ordering scope after operator review with a non-empty `reason`. */
  clearQuarantinedScope(scope: string, reason: string): boolean {
    return this.host.clearQuarantinedScope(scope, reason);
  }

  availability(): ManagedRuntimeHostAvailability {
    const summary = this.host.getSanitizedSummary();
    if (summary.connected && !summary.fallbackReason) {
      return {
        available: true,
        mode: 'live-out-of-process-host',
        summary,
      };
    }
    return {
      available: false,
      mode: 'fallback',
      reason: summary.fallbackReason ?? 'Supervised runtime host is not connected.',
      summary,
    };
  }

  getHandle(operationId: string): ManagedRuntimeTurnHandle | undefined {
    return this.activeHandles.get(operationId);
  }

  get hostReattached(): boolean {
    return this.host.reattached;
  }

  async claudeWriter(sessionId: string, nativeId: string): Promise<ClaudeWriterResponse> {
    this.requireAvailablePhase0();
    return this.host.claudeWriter(sessionId, nativeId);
  }

  async listHostedSessions(): Promise<ListSessionsResponse> {
    this.requireAvailablePhase0();
    return this.host.listSessions();
  }

  registerSessionCallbackHandler(sessionId: string, handler: SessionCallbackHandler): () => void {
    return this.host.registerSessionCallbackHandler(sessionId, handler);
  }

  /**
   * Reattaches to an existing out-of-process session turn by `operationId` after a service restart
   * without ever re-executing the operation. Replays missed journal events, rebinds `ownerConn` for
   * post-restart `host_tool_call` callbacks, and settles `SendLedger` on terminal status.
   */
  async reattachSessionTurn(
    operationId: string,
    options: {
      readonly afterSeq?: number;
      readonly callbacks?: ManagedRuntimeTurnCallbacks;
      readonly hostToolHandler?: HostToolCallbackHandler;
      readonly onHostToolCall?: HostToolCallbackHandler;
    } = {},
  ): Promise<ManagedRuntimeTurnHandle | undefined> {
    const hasRebindOptions = Boolean(
      options.callbacks
      || options.hostToolHandler
      || options.onHostToolCall
      || options.afterSeq !== undefined,
    );
    const existing = this.activeHandles.get(operationId);
    if (existing && !hasRebindOptions) return existing;
    this.requireAvailablePhase0();
    const afterSeq = options.afterSeq ?? 0;
    const queried = await this.host.queryOperation(operationId, afterSeq);
    if (!queried.meta || queried.status === 'not_received') {
      return undefined;
    }
    if (existing) {
      this.activeCleanups.get(operationId)?.();
      this.activeCleanups.delete(operationId);
      this.activeHandles.delete(operationId);
    }
    const meta = queried.meta;
    const { handle, handleJournalEvent, dispatchTypedProgress, bindCleanup, settleFromMetaIfTerminal } = this.createTurnHandleScaffold({
      operationId,
      orderingScope: meta.orderingScope,
      sessionId: meta.sessionId,
      backend: meta.backend,
      isSessionTurn: true,
      callbacks: options.callbacks,
    });

    const isLive = queried.status === 'starting' || queried.status === 'running';
    if (!isLive) {
      if (queried.events) {
        for (const evt of queried.events) handleJournalEvent(evt);
      }
      await settleFromMetaIfTerminal(meta);
      return handle;
    }

    const effectiveHostToolHandler = options.hostToolHandler ?? options.onHostToolCall;
    const unbindHostTool = effectiveHostToolHandler
      ? this.host.registerHostToolHandler(operationId, effectiveHostToolHandler)
      : undefined;
    let subUnsub: (() => void) | undefined;
    let livePendingControls: readonly ProviderControlRequest[] = [];
    try {
      const sub = await this.host.subscribe(operationId, handleJournalEvent, afterSeq);
      subUnsub = sub.unsubscribe;
      livePendingControls = sub.pendingControls ?? queried.pendingControls ?? [];
    } catch (err) {
      unbindHostTool?.();
      throw err;
    }
    const cleanup = () => {
      subUnsub?.();
      subUnsub = undefined;
      unbindHostTool?.();
      if (this.activeCleanups.get(operationId) === cleanup) {
        this.activeCleanups.delete(operationId);
      }
    };
    bindCleanup(cleanup);
    this.activeCleanups.set(operationId, cleanup);
    this.activeHandles.set(operationId, handle);
    // Fault #1: Re-emit any pre-restart approval/input controls still live and waiting in the host
    // (even when `afterSeq` is already past their original journal seq) so ManagedSessions re-opens
    // them with a fresh boot binding. Never auto-answer them.
    for (const reqObj of livePendingControls) {
      const syntheticEvt: ManagedRuntimeHostStreamEvent = {
        operationId,
        seq: handle.lastSeq,
        at: new Date().toISOString(),
        type: 'progress',
        payload: { kind: 'control_request', request: reqObj },
      };
      dispatchTypedProgress(syntheticEvt.payload, syntheticEvt);
    }
    // Item #4: replay any persisted completed host-tool receipts BEFORE finalizing genuinely unfinished calls.
    await this.host.replayToolReceipts(operationId).catch(() => 0);
    await this.host.finalizeReattachedTools(operationId).catch(() => undefined);
    const latest = await this.host.queryOperation(operationId, handle.lastSeq).catch(() => undefined);
    if (latest?.meta) {
      await settleFromMetaIfTerminal(latest.meta);
    }
    if (handle.state === 'completed' || handle.state === 'failed' || handle.state === 'stopped' || handle.state === 'uncertain') {
      if (this.activeHandles.get(operationId) === handle) {
        this.activeHandles.delete(operationId);
      }
    }
    return handle;
  }

  // --- Protocol-real v3 Session Lifecycle RPCs ---

  async acquireSession(
    input: AcquireSessionInput,
    permissions?: ManagedRuntimePermissions,
  ): Promise<SessionRpcSnapshot> {
    const provider = validateManagedBackend(input.provider);
    this.validateRoots(input.cwd, permissions);
    this.requireAvailablePhase0();
    return this.host.acquireSession({ ...input, provider });
  }

  async openSession(
    input: OpenSessionInput,
    permissions?: ManagedRuntimePermissions,
  ): Promise<SessionRpcSnapshot> {
    const provider = validateManagedBackend(input.provider);
    this.validateRoots(input.cwd, permissions);
    this.requireAvailablePhase0();
    return this.host.openSession({ ...input, provider });
  }

  async renameSession(sessionId: string, title: string): Promise<RenameSessionResponse> {
    this.requireAvailablePhase0();
    return this.host.renameSession({ sessionId, title });
  }

  async closeSession(sessionId: string, reason?: string): Promise<CloseSessionResponse> {
    this.requireAvailablePhase0();
    return this.host.closeSession({ sessionId, ...(reason ? { reason } : {}) });
  }

  /**
   * Dispatches a typed v3 session turn over `lattice-runtime-host` with strict Phase 0 / Phase 1
   * non-duplication enforcement, protocol-real `respondControl` RPC, and turn-scoped `host_tool_call` callbacks.
   */
  async dispatchSessionTurn(
    request: ManagedRuntimeSessionTurnRequest,
    options: ManagedRuntimeSessionTurnOptions = {},
  ): Promise<ManagedRuntimeTurnHandle> {
    // Phase 0: Fail-closed validation BEFORE recording intent or touching IPC.
    const backend = validateManagedBackend(request.provider);
    this.validateRoots(request.cwd, options.permissions);
    if (this.host.isScopeQuarantined(request.orderingScope)) {
      throw Object.assign(
        new Error(
          'The previous turn is still being checked. If the hold remains, review the runtime in System. Nothing was sent.',
        ),
        { code: 'SCOPE_FENCE_QUARANTINED', noRuntimeEffects: true },
      );
    }

    // Record Phase 0 intent in SendLedger BEFORE submission.
    this.ledger.recordIntent({
      operationId: request.operationId,
      orderingScope: request.orderingScope,
      sessionId: request.sessionId,
      provider: backend,
      fencingEpoch: request.fencingEpoch,
      text: request.text,
    });

    const avail = this.availability();
    if (!avail.available) {
      this.ledger.markPhase0Failed(request.operationId, avail.reason ?? 'Supervised runtime host is not connected.');
      throw new RuntimeHostUnavailableError(avail.reason ?? 'Supervised runtime host is not connected.');
    }

    const { handle, handleJournalEvent, bindCleanup, settleFromMetaIfTerminal } = this.createTurnHandleScaffold({
      operationId: request.operationId,
      orderingScope: request.orderingScope,
      sessionId: request.sessionId,
      backend,
      isSessionTurn: true,
      callbacks: options.callbacks,
    });

    const effectiveHostToolHandler = options.hostToolHandler ?? options.onHostToolCall;
    const unbindHostTool = effectiveHostToolHandler
      ? this.host.registerHostToolHandler(request.operationId, effectiveHostToolHandler)
      : undefined;

    let subUnsub: (() => void) | undefined;
    try {
      const sub = await this.host.subscribe(request.operationId, handleJournalEvent, 0);
      subUnsub = sub.unsubscribe;
    } catch (err) {
      unbindHostTool?.();
      this.ledger.markPhase0Failed(request.operationId, err instanceof Error ? err.message : String(err));
      throw err;
    }

    bindCleanup(() => {
      subUnsub?.();
      subUnsub = undefined;
      unbindHostTool?.();
    });

    // Expose handle and register active turn BEFORE IPC submission so early control_request / cancel callbacks never race.
    this.activeHandles.set(request.operationId, handle);
    options.onHandle?.(handle);

    // Synchronous Phase 0 -> Phase 1 authority gate immediately before IPC submission.
    this.ledger.beginSubmission(request.operationId, `session:${request.sessionId}:e${request.fencingEpoch}`);

    let meta: RuntimeOperationMeta;
    try {
      meta = await this.host.dispatchSessionTurn({
        operationId: request.operationId,
        orderingScope: request.orderingScope,
        sessionId: request.sessionId,
        fencingEpoch: request.fencingEpoch,
        text: request.text,
        ...(request.context ? { context: request.context } : {}),
        ...(request.images ? { images: request.images } : {}),
        ...(request.attachmentPaths ? { attachmentPaths: request.attachmentPaths } : {}),
        ...(request.attachmentImages ? { attachmentImages: request.attachmentImages } : {}),
        ...(request.attachmentImagesLeft ? { attachmentImagesLeft: request.attachmentImagesLeft } : {}),
        ...(request.defaultEffort ? { defaultEffort: request.defaultEffort } : {}),
        ...(request.vaultWrite ? { vaultWrite: request.vaultWrite } : {}),
        ...(request.stagedSkills ? { stagedSkills: request.stagedSkills } : {}),
        ...(request.userSkillsAllowed !== undefined ? { userSkillsAllowed: request.userSkillsAllowed } : {}),
        ...(request.hasUserSkills ? { hasUserSkills: true } : {}),
        ...(request.hostToolNames ? { hostToolNames: request.hostToolNames } : {}),
        ...(request.visibility ? { visibility: request.visibility } : {}),
        ...(request.timeoutMs ? { timeoutMs: request.timeoutMs } : {}),
        ...(request.metadata ? { metadata: request.metadata } : {}),
        ...(request.policyEnvelope ? { policyEnvelope: request.policyEnvelope } : {}),
      });
    } catch (err) {
      const code = (err as Error & { code?: string }).code;
      // Only confirmed pre-execution host rejections settle `failed`; any ambiguous post-write error settles conservatively `uncertain` (`unknown`, `executionEnded: false`, `autoResend: false`).
      if (code !== undefined && PRE_EXECUTION_HOST_REJECTIONS.has(code)) {
        this.activeHandles.delete(request.operationId);
        subUnsub?.();
        unbindHostTool?.();
        this.ledger.settleTerminal(request.operationId, {
          status: 'failed',
          executionEnded: true,
          resourceState: 'resources_released',
          autoResend: false,
          error: err instanceof Error ? err.message : String(err),
        });
      } else {
        handle.settleUncertain(
          `Phase 1 failure (${code ?? 'UNKNOWN'}) during dispatchSessionTurn; fallback forbidden, outcome uncertain.`,
        );
      }
      throw err;
    }

    await settleFromMetaIfTerminal(meta);
    if (handle.state === 'completed' || handle.state === 'failed' || handle.state === 'stopped' || handle.state === 'uncertain') {
      this.activeHandles.delete(request.operationId);
    }
    return handle;
  }

  /**
   * Low-level managed-process turn execution over `submitTurn` (retaining backend/cursor fail-closed checks,
   * cwd scoping, provider env allowlists, monotonic `seq` replay, 3-state separation, and conservative reconciliation).
   */
  async execute(
    request: ManagedRuntimeHostExecutionRequest,
    options: ManagedRuntimeTurnOptions = {},
  ): Promise<ManagedRuntimeTurnHandle> {
    const backend = validateManagedBackend(request.backend);
    this.validateRoots(request.cwd, options.permissions);
    if (this.host.isScopeQuarantined(request.orderingScope)) {
      throw Object.assign(
        new Error(
          'The previous turn is still being checked. If the hold remains, review the runtime in System. Nothing was sent.',
        ),
        { code: 'SCOPE_FENCE_QUARANTINED', noRuntimeEffects: true },
      );
    }

    this.ledger.recordIntent({
      operationId: request.operationId,
      orderingScope: request.orderingScope,
      sessionId: request.sessionId,
      provider: backend,
      fencingEpoch: request.fencingEpoch,
      text: request.stdinInput ?? request.args.join(' '),
    });

    const avail = this.availability();
    if (!avail.available) {
      this.ledger.markPhase0Failed(request.operationId, avail.reason ?? 'Supervised runtime host is not connected.');
      throw new RuntimeHostUnavailableError(avail.reason ?? 'Supervised runtime host is not connected.');
    }

    const { extraEnvAllowlist, explicitEnvOverrides } = buildProviderEnvPropagation(
      backend,
      request,
      options.permissions,
    );
    const contextMetadata: Record<string, unknown> = {
      ...(options.contextMetadata ? { ...options.contextMetadata } : {}),
      ...(options.permissions?.policyMode ? { policyMode: options.permissions.policyMode } : {}),
      ...(options.permissions?.network ? { network: options.permissions.network } : {}),
      ...(options.permissions?.approvals ? { approvals: options.permissions.approvals } : {}),
    };

    const { handle, handleJournalEvent, bindCleanup, settleFromMetaIfTerminal } = this.createTurnHandleScaffold({
      operationId: request.operationId,
      orderingScope: request.orderingScope,
      sessionId: request.sessionId,
      backend,
      isSessionTurn: false,
      callbacks: options.callbacks,
    });

    let subUnsub: (() => void) | undefined;
    try {
      const sub = await this.host.subscribe(request.operationId, handleJournalEvent, 0);
      subUnsub = sub.unsubscribe;
    } catch (err) {
      this.ledger.markPhase0Failed(request.operationId, err instanceof Error ? err.message : String(err));
      throw err;
    }

    bindCleanup(() => {
      subUnsub?.();
      subUnsub = undefined;
    });

    this.ledger.beginSubmission(request.operationId, `proc:${request.sessionId}:e${request.fencingEpoch}`);

    let meta: RuntimeOperationMeta;
    try {
      meta = await this.host.submitTurn({
        operationId: request.operationId,
        orderingScope: request.orderingScope,
        sessionId: request.sessionId,
        backend,
        fencingEpoch: request.fencingEpoch,
        executablePath: request.executablePath,
        args: request.args,
        cwd: request.cwd,
        env: request.env,
        extraEnvAllowlist,
        explicitEnvOverrides,
        stdinInput: request.stdinInput,
        keepStdinOpen: options.keepStdinOpen,
        timeoutMs: request.timeoutMs,
        turnToolsEnabled: request.turnToolsEnabled,
        subscriptionAuthMode: request.subscriptionAuthMode,
        ...(Object.keys(contextMetadata).length > 0 ? { contextMetadata } : {}),
      });
    } catch (err) {
      const code = (err as Error & { code?: string }).code;
      if (code !== undefined && PRE_EXECUTION_HOST_REJECTIONS.has(code)) {
        subUnsub?.();
        this.ledger.settleTerminal(request.operationId, {
          status: 'failed',
          executionEnded: true,
          resourceState: 'resources_released',
          autoResend: false,
          error: err instanceof Error ? err.message : String(err),
        });
      } else {
        handle.settleUncertain(
          `Phase 1 failure (${code ?? 'UNKNOWN'}) during submitTurn; fallback forbidden, outcome uncertain.`,
        );
      }
      throw err;
    }

    await settleFromMetaIfTerminal(meta);
    if (handle.state !== 'completed' && handle.state !== 'failed' && handle.state !== 'stopped' && handle.state !== 'uncertain') {
      this.activeHandles.set(request.operationId, handle);
    }
    return handle;
  }

  private validateRoots(cwd: string, permissions?: ManagedRuntimePermissions): void {
    const mergedAllowedRoots = permissions?.allowedRoots ?? this.allowedRoots;
    const mergedProtectedRoots = [
      ...(this.protectedRoots ?? []),
      ...(permissions?.protectedRoots ?? []),
    ];
    validateCwdScope(cwd, mergedAllowedRoots, mergedProtectedRoots.length > 0 ? mergedProtectedRoots : undefined);
  }

  private requireAvailablePhase0(): void {
    const avail = this.availability();
    if (!avail.available) {
      throw new RuntimeHostUnavailableError(avail.reason ?? 'Supervised runtime host is not connected.');
    }
  }

  private createTurnHandleScaffold(params: {
    readonly operationId: string;
    readonly orderingScope: string;
    readonly sessionId: string;
    readonly backend: AllowedBackend;
    readonly isSessionTurn: boolean;
    readonly callbacks?: ManagedRuntimeTurnCallbacks;
  }): {
    readonly handle: ManagedRuntimeTurnHandle;
    readonly handleJournalEvent: (evt: RuntimeJournalEvent) => void;
    readonly bindCleanup: (fn: () => void) => void;
    readonly dispatchTypedProgress: (payload: unknown, event: ManagedRuntimeHostStreamEvent) => void;
    readonly settleFromMetaIfTerminal: (meta: RuntimeOperationMeta) => Promise<void>;
  } {
    const { operationId, orderingScope, sessionId, backend, isSessionTurn, callbacks } = params;
    const listeners = new Set<(event: ManagedRuntimeHostStreamEvent) => void>();
    if (callbacks?.onEvent) listeners.add(callbacks.onEvent);

    const observedEvents: ManagedRuntimeHostStreamEvent[] = [];
    const pendingApprovalIds = new Set<string>();
    const pendingInputIds = new Set<string>();
    // Drivers can stream the same control that the host journals when registering its resolver.
    // Keep the raw journal intact, but deliver one prompt and its first receipt per turn, including replay.
    const settledControlIds = new Set<string>();
    let currentState: ManagedRuntimeTurnState = 'accepted';
    let lastSeq = 0;
    let stdoutAcc = '';
    let stderrAcc = '';
    let settled: ManagedRuntimeHostExecutionResult | undefined;
    let cleanupFn: (() => void) | undefined;
    const handleHolder: { current?: ManagedRuntimeTurnHandle } = {};
    let resolveResult!: (res: ManagedRuntimeHostExecutionResult) => void;
    const resultPromise = new Promise<ManagedRuntimeHostExecutionResult>((resolve) => {
      resolveResult = resolve;
    });

    const transitionState = (next: ManagedRuntimeTurnState, evt?: ManagedRuntimeHostStreamEvent) => {
      if (currentState !== next) {
        currentState = next;
        callbacks?.onStateChange?.(next, evt);
      }
    };

    const settle = (res: ManagedRuntimeHostExecutionResult) => {
      if (settled) return;
      settled = res;
      cleanupFn?.();
      cleanupFn = undefined;
      if (!handleHolder.current || this.activeHandles.get(operationId) === handleHolder.current) {
        this.activeHandles.delete(operationId);
      }
      const ledgerStatus =
        res.resultState === 'succeeded'
          ? 'completed'
          : res.resultState === 'cancelled'
            ? 'cancelled'
            : res.resultState === 'uncertain'
              ? 'unknown'
              : 'failed';
      const existingLedger = this.ledger.get(operationId);
      if (
        existingLedger
        && (existingLedger.phase !== 'terminal' || (existingLedger.status === 'unknown' && ledgerStatus !== 'unknown'))
      ) {
        this.ledger.settleTerminal(operationId, {
          status: ledgerStatus,
          executionEnded: res.executionState === 'execution_ended',
          resourceState: res.resourceState,
          ...(res.error ? { error: res.error } : {}),
        });
      }
      if (res.resourceState === 'release_unconfirmed') {
        this.host.quarantineScope(
          orderingScope,
          res.error ?? 'Operation ended with release_unconfirmed; operator inspection required before retrying.',
          operationId,
        );
      }
      resolveResult(res);
    };

    const dispatchTypedProgress = (payload: unknown, streamEvt: ManagedRuntimeHostStreamEvent) => {
      if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return;
      const rec = payload as Record<string, unknown>;
      const kind = rec.kind;

      if (kind === 'diagnostic' && typeof rec.text === 'string') {
        callbacks?.onDiagnostic?.(rec.text, rec.level === 'error' || rec.level === 'warn' ? rec.level : 'info');
        return;
      }
      if (kind === 'text' && typeof rec.text === 'string') {
        stdoutAcc += rec.text;
        callbacks?.onText?.(rec.text, streamEvt);
        return;
      }

      if (kind === 'acknowledged' && typeof rec.nativeTurnId === 'string') {
        const entry = this.ledger.get(operationId);
        if (entry && entry.phase === 'phase1_submitted') {
          this.ledger.markAcknowledged(operationId, rec.nativeTurnId);
        }
        callbacks?.onAcknowledged?.(rec.nativeTurnId, streamEvt);
        return;
      }

      if (kind === 'identified' && typeof rec.nativeId === 'string') {
        const prov = rec.provenance && typeof rec.provenance === 'object'
          ? (rec.provenance as { readonly hostTools?: readonly string[]; readonly parentThreadId?: string; readonly forkedFromId?: string })
          : undefined;
        callbacks?.onIdentified?.(rec.nativeId, prov, streamEvt);
        return;
      }

      if (kind === 'limit_signal' && rec.signal && typeof rec.signal === 'object') {
        callbacks?.onLimitSignal?.(rec.signal as TurnSignal, streamEvt);
        return;
      }

      // the driver's token report (2026-12-10): journaled by the host but never relayed, so a hosted turn's usage
      // reached no count (Swarm's "Usage this swarm" read 0 tokens with every turn "reported no figure")
      if (kind === 'usage') {
        const usage = usageFromProgress(rec);
        if (usage) callbacks?.onUsage?.(usage, streamEvt);
        return;
      }

      if (kind === 'tool' && typeof rec.tool === 'string' && typeof rec.callId === 'string') {
        callbacks?.onTurnTool?.(
          {
            kind: 'turn_tool',
            phase: rec.phase === 'result' ? 'result' : 'call',
            callId: rec.callId,
            tool: rec.tool,
            ...(rec.args !== undefined ? { args: rec.args } : {}),
            ...(typeof rec.success === 'boolean' ? { success: rec.success } : {}),
            ...(typeof rec.text === 'string' ? { text: rec.text } : {}),
          },
          streamEvt,
        );
        return;
      }

      if (kind === 'host_tool_call' && rec.call && typeof rec.call === 'object') {
        const call = rec.call as Record<string, unknown>;
        if (typeof call.callId === 'string' && typeof call.toolName === 'string') {
          callbacks?.onTurnTool?.(
            {
              kind: 'turn_tool',
              phase: 'call',
              callId: call.callId,
              tool: call.toolName,
              ...(call.input !== undefined ? { args: call.input } : {}),
            },
            streamEvt,
          );
        }
        return;
      }

      if (kind === 'host_tool_result' && rec.result && typeof rec.result === 'object') {
        const res = rec.result as Record<string, unknown>;
        if (typeof res.callId === 'string') {
          callbacks?.onTurnTool?.(
            {
              kind: 'turn_tool',
              phase: 'result',
              callId: res.callId,
              tool: typeof res.toolName === 'string' ? res.toolName : 'host_tool',
              ...(typeof res.success === 'boolean' ? { success: res.success } : {}),
              ...(typeof res.text === 'string' ? { text: res.text } : {}),
            },
            streamEvt,
          );
        }
        return;
      }

      if (kind === 'control_request' && rec.request && typeof rec.request === 'object') {
        const reqObj = rec.request as ProviderControlRequest;
        try {
          assertControlScope(reqObj, sessionId, operationId);
        } catch {
          callbacks?.onDiagnostic?.('Refused a request for a different conversation or turn.', 'error');
          return;
        }
        if (pendingApprovalIds.has(reqObj.requestId) || pendingInputIds.has(reqObj.requestId) || settledControlIds.has(reqObj.requestId)) return;
        if (reqObj.kind === 'approval') {
          pendingApprovalIds.add(reqObj.requestId);
          transitionState('awaiting_approval', streamEvt);
          callbacks?.onApproval?.(
            {
              kind: 'approval_request',
              requestId: reqObj.requestId,
              title: reqObj.title,
              detail: reqObj.detail,
              scope: reqObj.scope,
              decisions: reqObj.decisions,
              request: reqObj,
            },
            streamEvt,
          );
        } else {
          pendingInputIds.add(reqObj.requestId);
          transitionState('awaiting_input', streamEvt);
          callbacks?.onInput?.(
            {
              kind: 'input_request',
              requestId: reqObj.requestId,
              prompt: reqObj.title,
              ...(reqObj.questions ? { questions: reqObj.questions } : {}),
              request: reqObj,
            },
            streamEvt,
          );
        }
        return;
      }

      if (kind === 'control_resolved' && typeof rec.requestId === 'string') {
        if (settledControlIds.has(rec.requestId)) return;
        const decision = RUNTIME_DECISIONS.find((value) => value === rec.decision);
        if (!decision) return;
        settledControlIds.add(rec.requestId);
        const resolution = {
          requestId: rec.requestId,
          decision,
          ...(typeof rec.receipt === 'string' ? { receipt: rec.receipt } : {}),
        };
        const wasInput = pendingInputIds.delete(rec.requestId);
        const wasApproval = pendingApprovalIds.delete(rec.requestId);
        const nextState: ManagedRuntimeTurnState =
          pendingApprovalIds.size > 0
            ? 'awaiting_approval'
            : pendingInputIds.size > 0
              ? 'awaiting_input'
              : 'running';
        transitionState(nextState, streamEvt);
        if (wasInput && !wasApproval) {
          callbacks?.onInput?.({ kind: 'input_resolved', ...resolution }, streamEvt);
        } else {
          callbacks?.onApproval?.({ kind: 'approval_resolved', ...resolution }, streamEvt);
        }
        return;
      }

      const nii = parseNiiCard(rec);
      if (nii) {
        callbacks?.onNiiCard?.(nii, streamEvt);
      }
    };

    const handleJournalEvent = (evt: RuntimeJournalEvent) => {
      if (evt.seq <= lastSeq) return;
      lastSeq = evt.seq;
      callbacks?.onJournalSeq?.(evt.seq);

      const streamEvt: ManagedRuntimeHostStreamEvent = {
        operationId: evt.operationId,
        seq: evt.seq,
        at: evt.at,
        type: evt.type,
        payload: evt.payload,
      };
      observedEvents.push(streamEvt);
      if (observedEvents.length > 2_000) observedEvents.shift();

      if (evt.type === 'started') {
        transitionState('running', streamEvt);
      } else if (evt.type === 'stdout') {
        const text = typeof (evt.payload as Record<string, unknown>)?.text === 'string'
          ? ((evt.payload as Record<string, unknown>).text as string)
          : '';
        stdoutAcc += text;
      } else if (evt.type === 'stderr') {
        const text = typeof (evt.payload as Record<string, unknown>)?.text === 'string'
          ? ((evt.payload as Record<string, unknown>).text as string)
          : '';
        stderrAcc += text;
      } else if (evt.type === 'progress') {
        dispatchTypedProgress(evt.payload, streamEvt);
      }

      for (const fn of [...listeners]) {
        if (!listeners.has(fn)) continue;
        try { fn(streamEvt); } catch { /* listener errors must not disrupt stream */ }
      }

      if (evt.type === 'completed' || evt.type === 'failed' || evt.type === 'stopped') {
        const p = (evt.payload && typeof evt.payload === 'object' ? evt.payload : {}) as Record<string, unknown>;
        const exitCode = typeof p.exitCode === 'number' ? p.exitCode : null;
        const finalStdout = typeof p.stdout === 'string'
          ? p.stdout
          : typeof p.text === 'string'
            ? (stdoutAcc || p.text)
            : stdoutAcc;
        const finalStderr = typeof p.stderr === 'string' ? p.stderr : stderrAcc;
        const executionEnded = p.executionEnded === false ? false : true;
        const resourceState = mapResourceState(
          p.resourceState,
          executionEnded ? 'resources_released' : 'release_unconfirmed',
        );

        if (evt.type === 'completed') {
          transitionState('completed', streamEvt);
          settle({
            operationId,
            backend,
            resultState: 'succeeded',
            executionState: executionEnded ? 'execution_ended' : 'uncertain',
            resourceState,
            exitCode: exitCode ?? 0,
            stdout: finalStdout,
            stderr: finalStderr,
            lastSeq,
          });
        } else if (evt.type === 'stopped') {
          transitionState('stopped', streamEvt);
          settle({
            ...(p.inputNotSubmitted === true && p.state === 'interrupted' && p.executionEnded === true
              && p.resourceState === 'resources_released' ? { inputNotSubmitted: true as const } : {}),
            operationId,
            backend,
            resultState: 'cancelled',
            executionState: executionEnded ? 'execution_ended' : 'uncertain',
            resourceState,
            exitCode,
            stdout: finalStdout,
            stderr: finalStderr,
            ...(typeof p.reason === 'string' ? { error: `Stopped: ${p.reason}` } : typeof p.error === 'string' ? { error: p.error } : {}),
            lastSeq,
          });
        } else {
          const errMsg = typeof p.error === 'string'
            ? p.error
            : p.timedOut
              ? 'Operation timed out'
              : `Operation failed (exitCode=${String(exitCode)})`;
          const isUnknown = p.state === 'unknown' || (typeof p.error === 'string' && p.error.includes('process state unknown'));
          transitionState(isUnknown ? 'uncertain' : 'failed', streamEvt);
          settle({
            operationId,
            backend,
            resultState: isUnknown ? 'uncertain' : 'failed',
            executionState: isUnknown || !executionEnded ? 'uncertain' : 'execution_ended',
            resourceState: isUnknown ? 'release_unconfirmed' : resourceState,
            exitCode,
            stdout: finalStdout,
            stderr: finalStderr,
            error: errMsg,
            lastSeq,
          });
        }
      }
    };

    const settleFromMetaIfTerminal = async (meta: RuntimeOperationMeta) => {
      if (settled) return;
      if (meta.status === 'completed' || meta.status === 'failed' || meta.status === 'stopped' || meta.status === 'unknown') {
        const queried = await this.host.queryOperation(operationId, lastSeq).catch(() => undefined);
        if (queried?.events) {
          for (const evt of queried.events) handleJournalEvent(evt);
        }
        if (!settled && meta.status === 'unknown') {
          transitionState('uncertain');
          settle({
            operationId,
            backend,
            resultState: 'uncertain',
            executionState: 'uncertain',
            resourceState: mapResourceState(meta.resourceState, 'release_unconfirmed'),
            exitCode: meta.exitCode ?? null,
            stdout: stdoutAcc,
            stderr: stderrAcc,
            error: meta.error ?? 'Operation outcome is unknown.',
            lastSeq: Math.max(lastSeq, meta.lastSeq),
          });
        }
      }
    };

    const handle: ManagedRuntimeTurnHandle = {
      operationId,
      sessionId,
      backend,
      result: resultPromise,
      get state() {
        return currentState;
      },
      get phase() {
        const entry = this.ledgerRef.get(operationId);
        return entry && entry.phase === 'phase0_intent' ? 'phase0' : 'phase1';
      },
      get canFallback() {
        return this.ledgerRef.canFallback(operationId);
      },
      get lastSeq() {
        return lastSeq;
      },
      onEvent(listener) {
        listeners.add(listener);
        for (const evt of [...observedEvents]) {
          if (!listeners.has(listener)) break;
          try { listener(evt); } catch { /* ignore */ }
        }
        return () => {
          listeners.delete(listener);
        };
      },
      ...(!isSessionTurn ? { sendInput: (data: string, endStdin?: boolean) => this.host.sendInput(operationId, data, endStdin) } : {}),
      respondControl: async (response) => {
        assertControlScope(response, sessionId, operationId);
        return this.host.respondControl({
          operationId, sessionId, requestId: response.requestId, decision: response.decision,
          ...(response.answers ? { answers: response.answers } : {}),
          ...(response.detail ? { detail: response.detail } : {}),
        });
      },
      respondApproval: (requestId, decision, detail) =>
        this.host.respondControl({
          operationId,
          sessionId,
          requestId,
          decision: normalizeControlDecision(decision),
          ...(detail ? { detail } : {}),
        }),
      respondInput: (requestId, answers, detail) =>
        this.host.respondControl({
          operationId,
          sessionId,
          requestId,
          decision: 'answer',
          answers,
          ...(detail ? { detail } : {}),
        }),
      ...(isSessionTurn
        ? {
            cancel: async (opts?: { readonly cooperative?: boolean; readonly reason?: string }) => {
              // A terminal event can arrive before Quit, or while the interrupt is
              // crossing the pipe. This handle owns the result for this operation only.
              // Preserve the distinction between execution ending and resources releasing.
              const ended = () => opts?.cooperative && settled?.executionState === 'execution_ended'
                ? { cancelled: false, cooperative: true, executionEnded: true, resourcesReleased: settled.resourceState === 'resources_released' }
                : undefined;
              const prior = ended();
              if (prior) return prior;
              const receipt = await this.host.cancelSessionTurn({
                operationId,
                sessionId,
                ...(opts?.cooperative !== undefined ? { cooperative: opts.cooperative } : {}),
                ...(opts?.reason ? { reason: opts.reason } : {}),
              });
              return receipt.cancelled ? receipt : ended() ?? receipt;
            },
          }
        : {}),
      reattach: async () => {
        if (settled) return;
        const queried = await this.host.queryOperation(operationId, lastSeq);
        if (queried.events) {
          for (const evt of queried.events) handleJournalEvent(evt);
        }
        if (settled) return;
        if (queried.status === 'unknown') {
          transitionState('uncertain');
          settle({
            operationId,
            backend,
            resultState: 'uncertain',
            executionState: 'uncertain',
            resourceState: mapResourceState(queried.meta?.resourceState, 'release_unconfirmed'),
            exitCode: queried.meta?.exitCode ?? null,
            stdout: stdoutAcc,
            stderr: stderrAcc,
            error: queried.error ?? queried.meta?.error ?? 'Host reported unknown operation state after reconnect.',
            lastSeq,
          });
          return;
        }
        cleanupFn?.();
        const resub = await this.host.subscribe(operationId, handleJournalEvent, lastSeq);
        cleanupFn = resub.unsubscribe;
      },
      settleUncertain: (reason?: string) => {
        if (settled) return;
        transitionState('uncertain');
        settle({
          operationId,
          backend,
          resultState: 'uncertain',
          executionState: 'uncertain',
          resourceState: 'release_unconfirmed',
          exitCode: null,
          stdout: stdoutAcc,
          stderr: stderrAcc,
          error: reason ?? 'Runtime host disconnected before terminal confirmation; outcome uncertain.',
          lastSeq,
        });
      },
      stop: async (reason?: string) => {
        if (isSessionTurn) {
          const res = await this.host.cancelSessionTurn({
            operationId,
            sessionId,
            cooperative: false,
            ...(reason ? { reason } : {}),
          });
          if (res.cancelled && res.executionEnded && !settled) {
            const queried = await this.host.queryOperation(operationId, lastSeq).catch(() => undefined);
            if (queried?.events) {
              for (const evt of queried.events) handleJournalEvent(evt);
            }
            if (!settled) {
              transitionState('stopped');
              settle({
                operationId,
                backend,
                resultState: 'cancelled',
                executionState: 'execution_ended',
                resourceState: res.resourcesReleased ? 'resources_released' : 'release_unconfirmed',
                exitCode: null,
                stdout: stdoutAcc,
                stderr: stderrAcc,
                error: reason ? `Stopped: ${reason}` : 'Stopped by caller.',
                lastSeq,
              });
            }
          }
          return {
            stopped: res.cancelled,
            executionEnded: res.executionEnded,
            resourcesReleased: res.resourcesReleased,
          };
        }

        const stopRes = await this.host.stopTurn(operationId, reason);
        if (stopRes.stopped && stopRes.executionEnded && !settled) {
          const queried = await this.host.queryOperation(operationId, lastSeq).catch(() => undefined);
          if (queried?.events) {
            for (const evt of queried.events) handleJournalEvent(evt);
          }
          if (!settled) {
            transitionState('stopped');
            settle({
              operationId,
              backend,
              resultState: 'cancelled',
              executionState: 'execution_ended',
              resourceState: stopRes.resourcesReleased ? 'resources_released' : 'release_unconfirmed',
              exitCode: queried?.meta?.exitCode ?? null,
              stdout: stdoutAcc,
              stderr: stderrAcc,
              error: reason ? `Stopped: ${reason}` : 'Stopped by caller.',
              lastSeq,
            });
          }
        }
        return {
          stopped: stopRes.stopped,
          executionEnded: stopRes.executionEnded,
          resourcesReleased: stopRes.resourcesReleased,
        };
      },
    } as ManagedRuntimeTurnHandle & { ledgerRef: SendLedger };
    (handle as unknown as { ledgerRef: SendLedger }).ledgerRef = this.ledger;
    handleHolder.current = handle;

    return {
      handle,
      handleJournalEvent,
      bindCleanup: (fn) => {
        cleanupFn = fn;
      },
      dispatchTypedProgress,
      settleFromMetaIfTerminal,
    };
  }

  /**
   * Reconciles active in-memory handles after a host/client disconnect:
   * - If the host is reachable, replays missed events via `queryOperation` and adopts terminal outcomes or resumes live streaming.
   * - If the host is unreachable or reports `unknown`, settles conservatively as `uncertain` with
   *   `executionState: 'uncertain'` and `resourceState: 'release_unconfirmed'` (never fabricating success or auto-falling back).
   */
  async reconcileDisconnected(operationId?: string): Promise<{
    readonly reattached: string[];
    readonly markedUncertain: string[];
  }> {
    const targets = operationId
      ? [this.activeHandles.get(operationId)].filter((h): h is ManagedRuntimeTurnHandle => Boolean(h))
      : [...this.activeHandles.values()];
    const reattached: string[] = [];
    const markedUncertain: string[] = [];

    for (const handle of targets) {
      if (!this.host.connected) {
        handle.settleUncertain('Runtime host disconnected before terminal confirmation; outcome uncertain.');
        markedUncertain.push(handle.operationId);
        continue;
      }
      try {
        await handle.reattach();
        if (handle.state === 'uncertain') {
          markedUncertain.push(handle.operationId);
        } else {
          reattached.push(handle.operationId);
        }
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        handle.settleUncertain(`Conservative reconciliation after host disconnect failed (${msg}); outcome uncertain.`);
        markedUncertain.push(handle.operationId);
      }
    }
    return { reattached, markedUncertain };
  }

  /**
   * Runs conservative startup reconciliation against `LatticeDbClient`, updating sanitized
   * `uncertainCount` and `quarantinedScopeCount` telemetry and reconciling any tracked handles.
   */
  async reconcileOnStartup(
    db: LatticeDbClient,
    options?: {
      readonly nowMs?: number;
      readonly maxAttempts?: number;
      readonly onlyExpiredSubmitting?: boolean;
      readonly stoppedScopes?: readonly string[];
      readonly paused?: boolean;
    },
  ): Promise<ReconciliationReport> {
    const report = await this.host.reconcileOnStartup(db, options);
    await this.reconcileDisconnected();
    return report;
  }
}

export type {
  ConfinementMode,
  LocalSubBackend,
  ManagedRuntimeHostExecutionHandle,
  ManagedRuntimeHostExecutionRequest,
  ManagedRuntimeHostExecutionResult,
  ManagedRuntimeHostStreamEvent,
  ManagedRuntimeTurnState,
  SessionVisibility,
};
