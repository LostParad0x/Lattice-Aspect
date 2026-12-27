import type { TurnSignal } from '../../../shared/limits.js';
import type { LocalRuntime } from '../../../shared/local-runtimes.js';
import { ALLOWED_BACKENDS, type AllowedBackend } from '../../../shared/runtime-contract-v2.js';
import type { RuntimeSpec } from '../../agents/managed/contract.js';
import type { AsyncVaultNoteWriter } from '../../agents/managed/local-tools.js';
import type { VaultNoteWriter } from '../../vault/direct-writes.js';
import type {
  ManagedConfig,
  OwnedProcessIdentity,
  RequestParts,
  RuntimeDecision,
  RuntimeQuestion,
  RuntimeTree,
} from '../../../shared/unified.js';

/**
 * Clean-slate v3 Provider Architecture Contract for Lattice Aspect.
 * Zero `electron` imports. Every capability is executable and startup-validated.
 */

export const PROVIDER_V3_CONTRACT_VERSION = 3 as const;

/** Active providers aligned with `shared/unified.ts` (`Backend` minus retired `'cursor'`) and `shared/runtime-contract-v2.ts`. */
export const PROVIDER_IDS: readonly AllowedBackend[] = ALLOWED_BACKENDS;
export type ProviderId = AllowedBackend;

/** Local provider sub-backends (`strata` | `hermes`), matching `shared/local-runtimes.ts`. */
export type LocalSubBackend = LocalRuntime;

/** Unique driver lookup key (`claude`, `codex`, ..., `local-strata`, `local-hermes`). */
export type RuntimeDriverKey = ProviderId | 'local-strata' | 'local-hermes';

export const PROVIDER_LIFECYCLES = ['persistent', 'pooled', 'per-turn'] as const;
/** Requirement #2: `per-turn` is a first-class driver lifecycle alongside `persistent` and `pooled`. */
export type ProviderLifecycle = (typeof PROVIDER_LIFECYCLES)[number];

export const SESSION_VISIBILITIES = ['durable', 'ephemeral-helper'] as const;
/**
 * Requirement #5 (visibility policy):
 * - `'durable'`: durable user conversations (NEVER ephemeral).
 * - `'ephemeral-helper'`: one-run helpers (probes, trials, shared-project single-turn runs) that explicitly opt in.
 */
export type SessionVisibility = (typeof SESSION_VISIBILITIES)[number];

export const CONFINEMENT_MODES = ['read-only', 'project-restricted', 'standard-local', 'trusted'] as const;
export type ConfinementMode = (typeof CONFINEMENT_MODES)[number];

const RETIRED_PROVIDERS = new Set(['cursor', 'cursor_removed']);

export function isRetiredProvider(value: unknown): boolean {
  return typeof value === 'string' && RETIRED_PROVIDERS.has(value.trim().toLowerCase());
}

export function isProviderId(value: unknown): value is ProviderId {
  return typeof value === 'string' && (PROVIDER_IDS as readonly string[]).includes(value);
}

/** Fail-closed provider validator: permanently refuses retired `'cursor'` with `RETIRED_BACKEND`. */
export function assertProviderId(value: unknown, context = 'provider'): ProviderId {
  if (isRetiredProvider(value)) {
    throw Object.assign(
      new Error(`Provider '${String(value)}' has been permanently removed and is refused fail-closed.`),
      { code: 'RETIRED_BACKEND' },
    );
  }
  if (!isProviderId(value)) {
    throw Object.assign(
      new Error(`Unsupported ${context}: '${String(value)}'.`),
      { code: 'UNSUPPORTED_BACKEND' },
    );
  }
  return value;
}

/** Enforces Requirement #5: durable user conversations must NEVER run as `'ephemeral-helper'`. */
export function assertSessionVisibility(
  visibility: SessionVisibility,
  purpose: 'user-conversation' | 'helper-run',
): void {
  if (purpose === 'user-conversation' && visibility !== 'durable') {
    throw Object.assign(
      new Error('Durable user conversations must never use ephemeral-helper visibility.'),
      { code: 'DURABLE_VISIBILITY_REQUIRED' },
    );
  }
  if (!(SESSION_VISIBILITIES as readonly string[]).includes(visibility)) {
    throw Object.assign(
      new Error(`Invalid session visibility '${String(visibility)}'.`),
      { code: 'INVALID_VISIBILITY' },
    );
  }
}

export function driverKeyFor(provider: ProviderId, localBackend?: LocalSubBackend): RuntimeDriverKey {
  if (provider === 'local' && localBackend) {
    return `local-${localBackend}`;
  }
  return provider;
}

export interface ProviderCapabilities {
  readonly streaming: boolean;
  readonly cooperativeStop: boolean;
  readonly interactiveApprovals: boolean;
  readonly interactiveQuestions: boolean;
  readonly hostTools: boolean;
  readonly mcpGating: boolean;
  readonly mcpReadOnly: boolean;
  readonly attachments: boolean;
  readonly directImages: boolean;
  readonly toolPictures: boolean;
  readonly nativeTitleSync: boolean;
  readonly ephemeralHelperMode: boolean;
  readonly backgroundTasks: boolean;
  readonly subagents: boolean;
  /** Optional capability (Requirement #7): only declared when implemented natively by the driver. */
  readonly fork: boolean;
  /** Optional capability (Requirement #7): only declared when implemented natively by the driver. */
  readonly rewind: boolean;
  /** Optional capability (Requirement #7): only declared when implemented natively by the driver. */
  readonly compact: boolean;
  readonly confinementModes: readonly ConfinementMode[];
}

export const BOOLEAN_CAPABILITY_KEYS = [
  'streaming',
  'cooperativeStop',
  'interactiveApprovals',
  'interactiveQuestions',
  'hostTools',
  'mcpGating',
  'mcpReadOnly',
  'attachments',
  'directImages',
  'toolPictures',
  'nativeTitleSync',
  'ephemeralHelperMode',
  'backgroundTasks',
  'subagents',
  'fork',
  'rewind',
  'compact',
] as const;

export type BooleanCapabilityKey = (typeof BOOLEAN_CAPABILITY_KEYS)[number];

/**
 * Allows a live session to narrow capabilities relative to its driver's base capabilities.
 * Widening any boolean capability from `false` to `true` or adding a confinement mode absent
 * from `base` throws fail-closed with `CAPABILITY_WIDENING_FORBIDDEN`.
 */
export function narrowCapabilities(
  base: ProviderCapabilities,
  overrides: Partial<ProviderCapabilities>,
): ProviderCapabilities {
  const next: Record<string, unknown> = { ...base };
  for (const key of BOOLEAN_CAPABILITY_KEYS) {
    const val = overrides[key];
    if (val === undefined) continue;
    if (val === true && !base[key]) {
      throw Object.assign(
        new Error(`Live session cannot widen capability '${key}' beyond driver declaration.`),
        { code: 'CAPABILITY_WIDENING_FORBIDDEN', capability: key },
      );
    }
    next[key] = base[key] && val;
  }
  if (overrides.confinementModes !== undefined) {
    const allowed = new Set<ConfinementMode>(base.confinementModes);
    const deduped: ConfinementMode[] = [];
    for (const mode of overrides.confinementModes) {
      if (!allowed.has(mode)) {
        throw Object.assign(
          new Error(`Live session cannot widen confinement mode '${mode}' beyond driver declaration.`),
          { code: 'CAPABILITY_WIDENING_FORBIDDEN', capability: 'confinementModes', mode },
        );
      }
      if (!deduped.includes(mode)) deduped.push(mode);
    }
    if (deduped.length === 0) {
      throw Object.assign(
        new Error('Narrowed session capabilities must retain at least one confinement mode.'),
        { code: 'INVALID_CAPABILITIES' },
      );
    }
    next.confinementModes = deduped;
  }
  return next as unknown as ProviderCapabilities;
}

/** Validates that `live` is a strict narrowing (or equal) of `base`. */
export function assertCapabilitiesNotWidened(
  base: ProviderCapabilities,
  live: ProviderCapabilities,
): void {
  narrowCapabilities(base, live);
}

export interface ProviderToolPicture {
  readonly name: string;
  readonly mimeType: 'image/png' | 'image/jpeg' | 'image/webp';
  readonly data: string;
  readonly bytes: number;
  readonly width?: number;
  readonly height?: number;
}

export interface ProviderHostToolCall {
  readonly callId: string;
  readonly operationId: string;
  readonly sessionId: string;
  readonly toolName: string;
  readonly input: unknown;
  readonly nativeTurnId?: string;
}

export interface ProviderHostToolResult {
  readonly callId: string;
  readonly success: boolean;
  readonly text: string;
  readonly pictures?: readonly ProviderToolPicture[];
}

export interface ProviderControlRequest {
  readonly requestId: string;
  readonly sessionId: string;
  readonly operationId: string;
  readonly kind: 'approval' | 'question' | 'input';
  readonly title: string;
  readonly detail: string;
  readonly scope: string;
  readonly decisions: readonly RuntimeDecision[];
  readonly questions?: readonly RuntimeQuestion[];
  readonly parts?: RequestParts;
  readonly args?: unknown;
  readonly createdAt: string;
}

export function assertControlScope(
  control: Pick<ProviderControlRequest, 'requestId' | 'sessionId' | 'operationId'>,
  sessionId: string | undefined, operationId: string | undefined, requestId = control.requestId,
): void {
  if (!sessionId || !operationId || !requestId || control.sessionId !== sessionId
    || control.operationId !== operationId || control.requestId !== requestId) {
    throw Object.assign(new Error('This request does not belong to the active conversation and turn.'), { code: 'CONTROL_SCOPE_MISMATCH' });
  }
}

export interface ProviderControlResponse {
  readonly sessionId: string;
  readonly operationId: string;
  readonly requestId: string;
  readonly decision: RuntimeDecision;
  readonly answers?: Readonly<Record<string, readonly string[]>>;
  readonly detail?: string;
}

export type TurnResourceState = 'resources_released' | 'release_pending' | 'release_unconfirmed';

export type ProviderTurnEvent =
  | { readonly kind: 'text'; readonly text: string; readonly itemId?: string; readonly delta?: boolean }
  | { readonly kind: 'tool'; readonly phase: 'call' | 'result'; readonly callId: string; readonly tool: string; readonly args?: unknown; readonly success?: boolean; readonly text?: string }
  | { readonly kind: 'change'; readonly summary: string; readonly paths?: readonly string[] }
  | { readonly kind: 'control_request'; readonly request: ProviderControlRequest }
  | { readonly kind: 'control_resolved'; readonly requestId: string; readonly decision: RuntimeDecision; readonly receipt?: string }
  | { readonly kind: 'host_tool_call'; readonly call: ProviderHostToolCall }
  | { readonly kind: 'host_tool_result'; readonly result: ProviderHostToolResult }
  | { readonly kind: 'card'; readonly cardId: string; readonly cardType: string; readonly rev: number; readonly state: string; readonly title?: string; readonly body?: unknown }
  | { readonly kind: 'usage'; readonly inputTokens?: number; readonly outputTokens?: number; readonly totalTokens?: number; readonly cachedTokens?: number; readonly cacheWriteTokens?: number; readonly costUsd?: number }
  | { readonly kind: 'compacted'; readonly at: string; readonly summary?: string }
  | { readonly kind: 'title_synced'; readonly title: string }
  | { readonly kind: 'state'; readonly state: string; readonly detail?: string }
  | { readonly kind: 'diagnostic'; readonly text: string; readonly level?: 'info' | 'warn' | 'error' }
  | { readonly kind: 'limit_signal'; readonly signal: TurnSignal };

export interface ProviderTurnInput {
  readonly operationId: string;
  readonly orderingScope: string;
  readonly fencingEpoch: number;
  readonly text: string;
  readonly context?: RuntimeSpec['context'];
  readonly images?: RuntimeSpec['images'];
  readonly defaultEffort?: RuntimeSpec['defaultEffort'];
  readonly userSkills?: RuntimeSpec['userSkills'];
  readonly stagedSkills?: readonly string[];
  readonly attachmentPaths?: readonly string[];
  readonly attachmentImages?: ReadonlyArray<{ readonly path: string; readonly mimeType: 'image/png' | 'image/jpeg' | 'image/webp' }>;
  readonly attachmentImagesLeft?: RuntimeSpec['attachmentImagesLeft'];
  readonly vaultWrite?: { readonly path: string; readonly writer?: VaultNoteWriter | AsyncVaultNoteWriter };
  /** Allowlisted host tool names callable via turn-scoped hostTool callback RPC. */
  readonly hostToolNames?: readonly string[];
  readonly visibility?: SessionVisibility;
  readonly timeoutMs?: number;
  readonly metadata?: Readonly<Record<string, unknown>>;
}

/** Alias matching Track 2 driver parity references (`TurnRequest`). */
export type TurnRequest = ProviderTurnInput;

export interface SessionTranscriptRestoreSpec {
  readonly copyPath: string;
  readonly targetPath: string;
  readonly onlyIfMissing?: boolean;
}

export interface SessionBackgroundShellHandoff {
  readonly sessionId: string;
  readonly operationId: string;
  readonly generation: string;
  readonly cwd: string;
  readonly commands: readonly string[];
  readonly tree?: RuntimeTree;
  readonly endOwned?: () => Promise<void> | void;
}

export interface ProviderTurnSink {
  emit(event: ProviderTurnEvent): void;
  acknowledged?(nativeTurnId: string): void;
  identified?(nativeId: string, provenance?: { readonly hostTools?: readonly string[]; readonly parentThreadId?: string; readonly forkedFromId?: string }): void;
  /** Registers an in-host control resolver (approval/question) — never uses stdin JSON injection. */
  requestControl?(request: ProviderControlRequest, resolve: (response: ProviderControlResponse) => Promise<{ readonly accepted: boolean; readonly state: 'sent' | 'resolved' }>): void;
  /** Invokes a turn-scoped host tool in the main service over authenticated IPC. */
  invokeHostTool?(call: Omit<ProviderHostToolCall, 'operationId' | 'sessionId'>): Promise<ProviderHostToolResult>;
}

export interface ProviderTurnResult {
  readonly operationId: string;
  /** The driver stopped before queuing any user input. Absence conveys no delivery evidence. */
  readonly inputNotSubmitted?: true;
  readonly state: 'finished' | 'failed' | 'interrupted' | 'unknown';
  readonly nativeTurnId?: string;
  readonly text?: string;
  readonly error?: string;
  readonly signal?: TurnSignal;
  readonly executionEnded: boolean;
  readonly resourceState: TurnResourceState;
  readonly leftRunning?: readonly string[];
}

export interface SessionProtectedPlace {
  readonly path: string;
  readonly what: string;
}

export interface SessionToolBridgeSpec {
  readonly name: string;
  readonly command: string;
  readonly args: readonly string[];
  readonly env?: Readonly<Record<string, string>>;
  readonly folder?: string;
}

export interface SessionContextServerSpec {
  readonly command: string;
  readonly args: readonly string[];
  readonly env?: Readonly<Record<string, string>>;
}

export interface SessionNetworkGrant {
  /** Only a managed, whole-turn grant has an operation binding. A destination matcher alone cannot enable a process. */
  readonly operationId?: string;
  readonly destinationOnly?: boolean;
  readonly granted: boolean;
  readonly grantId?: string;
  readonly covered: (request: { readonly host?: string; readonly tool: string }) => boolean;
  readonly scopes: readonly ('action' | 'task' | 'run' | 'agent')[];
  readonly grant: (
    scope: 'action' | 'task' | 'run' | 'agent',
    detail: { readonly host?: string; readonly tool: string; readonly reason?: string },
  ) => void;
}

/** Internal session-open evidence from the managed send's isolated, supervised probe.
 * It never comes from user configuration or a saved conversation. */
export interface OpenCodeLaunchCheck {
  readonly fingerprint: string;
  readonly route: {
    readonly providerId: string;
    readonly modelId: string;
    readonly baseUrl: string;
    readonly contextTokens?: number;
    readonly contextSource?: 'owner' | 'served' | 'launcher';
  };
}

export interface SessionOpenSpec {
  readonly openCodeCheck?: OpenCodeLaunchCheck;
  readonly sessionId: string;
  readonly provider: ProviderId;
  readonly localBackend?: LocalSubBackend;
  readonly cwd: string;
  readonly visibility: SessionVisibility;
  readonly confinement: ConfinementMode;
  /**
   * Requirement #6: plain opaque metadata/pool-key field ONLY.
   * Never creates a second CODEX_HOME/CLAUDE_CONFIG_DIR, never switches accounts, never copies/submits sign-ins.
   */
  readonly accountIdentity?: string;
  readonly nativeId?: string;
  readonly hostTools?: readonly string[];
  readonly config?: ManagedConfig;
  readonly title?: string;
  readonly allowedRoots?: readonly string[];
  readonly protectedRoots?: readonly string[];
  readonly searchProtected?: readonly SessionProtectedPlace[];
  readonly context?: RuntimeSpec['context'];
  readonly images?: RuntimeSpec['images'];
  readonly defaultEffort?: RuntimeSpec['defaultEffort'];
  readonly userSkills?: RuntimeSpec['userSkills'];
  readonly attachmentRoots?: readonly string[];
  readonly attachmentImagesLeft?: RuntimeSpec['attachmentImagesLeft'];
  readonly toolBridge?: SessionToolBridgeSpec;
  readonly emptyBridge?: SessionToolBridgeSpec;
  readonly vaultRead?: { readonly path: string };
  readonly vaultWrite?: { readonly path: string; readonly writer?: VaultNoteWriter | AsyncVaultNoteWriter };
  readonly mcpServers?: Readonly<Record<string, unknown>>;
  readonly mcpReadTools?: Readonly<Record<string, readonly string[]>>;
  readonly mcpMissing?: Readonly<Record<string, string>>;
  readonly mcpLeftOut?: readonly string[];
  readonly mcpRefused?: (refusal: { readonly server: string; readonly level: 'read' | 'act'; readonly tool: string; readonly reason: string }) => void;
  readonly contextServer?: SessionContextServerSpec;
  readonly networkGrant?: SessionNetworkGrant;
  readonly keptRoom?: () =>
    | { readonly conversation: number; readonly all: number }
    | Promise<{ readonly conversation: number; readonly all: number }>;
  readonly stagedSkills?: readonly string[];
  readonly transcriptRestore?: SessionTranscriptRestoreSpec;
  readonly onBackgroundShellHandoff?: (handoff: SessionBackgroundShellHandoff) => Promise<void> | void;
}

/** Serializable v3 session descriptor (also produced by `migrateLegacySession()`). */
export interface SessionDescriptor {
  readonly version: typeof PROVIDER_V3_CONTRACT_VERSION;
  readonly sessionId: string;
  readonly provider: ProviderId;
  readonly localBackend?: LocalSubBackend;
  readonly cwd: string;
  readonly visibility: SessionVisibility;
  readonly confinement: ConfinementMode;
  /** Plain metadata/pool-key field ONLY (Requirement #6). */
  readonly accountIdentity?: string;
  readonly title: string;
  readonly projectId?: string;
  readonly binding: {
    readonly nativeId?: string;
    readonly hostTools?: readonly string[];
    readonly parentThreadId?: string;
    readonly forkedFromId?: string;
    readonly abandonedNativeIds?: readonly string[];
    readonly ownerMcp?: true;
  };
  readonly config?: ManagedConfig;
  readonly attachmentRoots?: readonly string[];
  readonly compactedAt?: string;
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly archivedAt?: string;
  /** Reference to read-only v1 conversation file (`data/local-conversations/<id>.json`) when migrated. */
  readonly legacyConversationFile?: string;
}

export interface CancelTurnResult {
  readonly cancelled: boolean;
  readonly cooperative: boolean;
  readonly executionEnded: boolean;
  readonly resourcesReleased: boolean;
  readonly detail?: string;
}

export interface ProviderSession {
  readonly sessionId: string;
  readonly provider: ProviderId;
  readonly localBackend?: LocalSubBackend;
  readonly lifecycle: ProviderLifecycle;
  readonly visibility: SessionVisibility;
  /** Plain metadata/pool-key field ONLY (Requirement #6). */
  readonly accountIdentity?: string;
  readonly nativeId?: string;
  /** May narrow driver capabilities, never widen. */
  readonly capabilities: ProviderCapabilities;
  dispatchTurn(input: ProviderTurnInput, sink: ProviderTurnSink): Promise<ProviderTurnResult>;
  cancelTurn(operationId: string, opts?: { readonly cooperative?: boolean; readonly reason?: string }): Promise<CancelTurnResult>;
  close(reason?: string): Promise<void>;
  /** Exact custody identities (`{ pid, createdAt, executable }`) of live runtime child processes held by this open session. */
  ownedProcesses?(): readonly OwnedProcessIdentity[];
  /** Required when `capabilities.interactiveApprovals` or `capabilities.interactiveQuestions` is true. */
  respondControl?(response: ProviderControlResponse): Promise<{ readonly accepted: boolean; readonly state: 'sent' | 'resolved' }>;
  /** Required when `capabilities.nativeTitleSync` is true. */
  renameTitle?(title: string): Promise<{ readonly synced: boolean; readonly title: string }>;
  /** Required when `capabilities.fork` is true. */
  fork?(opts: { readonly newSessionId: string; readonly title?: string }): Promise<ProviderSession>;
  /** Required when `capabilities.rewind` is true. */
  rewind?(opts: { readonly toTurnId?: string; readonly steps?: number }): Promise<{ readonly rewound: boolean; readonly nativeId?: string }>;
  /** Required when `capabilities.compact` is true. */
  compact?(opts?: { readonly instructions?: string }): Promise<{ readonly compacted: boolean; readonly summary?: string }>;
}

export interface WarmSlotHandle {
  readonly slotId: string;
  readonly provider: ProviderId;
  readonly localBackend?: LocalSubBackend;
  readonly cwd: string;
  readonly confinement: ConfinementMode;
  readonly accountIdentity?: string;
  /** Invariant: warm slots NEVER call `thread/start` prior to adoption. */
  readonly threadStarted: false;
  /** Optional truthful readiness metadata (e.g. cold slots that do not launch a subprocess prior to a turn). */
  readonly state?: 'ready' | 'cold';
  readonly ready?: boolean;
  readonly processStarted?: boolean;
  readonly reason?: string;
  readonly note?: string;
  readonly createdAt: string;
  dispose(): Promise<void>;
}

export interface ProviderDriver {
  readonly id: ProviderId;
  readonly localBackend?: LocalSubBackend;
  readonly lifecycle: ProviderLifecycle;
  readonly capabilities: ProviderCapabilities;
  openSession(spec: SessionOpenSpec): Promise<ProviderSession>;
  /** Required when `capabilities.interactiveApprovals` or `capabilities.interactiveQuestions` is true. */
  respondControl?(sessionId: string, response: ProviderControlResponse): Promise<{ readonly accepted: boolean; readonly state: 'sent' | 'resolved' }>;
  /** Required when `capabilities.nativeTitleSync` is true. */
  renameTitle?(sessionId: string, title: string): Promise<{ readonly synced: boolean; readonly title: string }>;
  /** Required when `capabilities.fork` is true. */
  forkSession?(sessionId: string, opts: { readonly newSessionId: string; readonly title?: string }): Promise<ProviderSession>;
  /** Required when `capabilities.rewind` is true. */
  rewindSession?(sessionId: string, opts: { readonly toTurnId?: string; readonly steps?: number }): Promise<{ readonly rewound: boolean; readonly nativeId?: string }>;
  /** Required when `capabilities.compact` is true. */
  compactSession?(sessionId: string, opts?: { readonly instructions?: string }): Promise<{ readonly compacted: boolean; readonly summary?: string }>;
  /** Optional bounded pre-warm hook (must NEVER call `thread/start` before adoption). */
  prewarm?(spec: { readonly cwd: string; readonly confinement: ConfinementMode; readonly accountIdentity?: string }): Promise<WarmSlotHandle>;
  dispose?(): Promise<void>;
}
