import fs from 'node:fs';
import path from 'node:path';
import {
  limitRuntime,
  recognizeLimit,
  type ExhaustedReading,
  type LimitFinding,
  type TurnSignal,
} from '../../../shared/limits.js';
import type { RuntimeDecision } from '../../../shared/unified.js';
import { writeFileDurable } from '../../lib/durable-write.js';
import {
  agySignal,
  claudeSignal,
  codexSignal,
  modelServerSignal,
  rpcSignal,
  signalOf,
  withSignal,
} from '../../agents/managed/limit-signals.js';
import type {
  CancelTurnResult,
  ConfinementMode,
  LocalSubBackend,
  ProviderControlRequest,
  ProviderControlResponse,
  ProviderId,
  ProviderTurnResult,
  SessionVisibility,
  WarmSlotHandle,
} from './contract.js';
import { assertControlScope } from './contract.js';
import { SendLedger, type SendLedgerOptions } from './ledger.js';
import { ProviderRegistry } from './registry.js';

// --- 1. IdentityRules ---

export interface SessionIdentityState {
  readonly sessionId: string;
  readonly nativeId?: string;
  readonly nativeIdentityPending: boolean;
  readonly nativeIdentityReserved?: true;
  readonly parentThreadId?: string;
  readonly forkedFromId?: string;
  readonly hostTools?: readonly string[];
  readonly abandonedNativeIds: readonly string[];
  readonly hadAcknowledgedOrUnknownTurn: boolean;
  readonly everSubmitted: boolean;
  readonly lastNativeTurnId?: string;
}

export interface ReleaseEmptyGuards {
  readonly ledger?: SendLedger;
  readonly currentOperationId?: string;
  readonly closing?: boolean;
  readonly readOnly?: boolean;
  readonly actionCancelled?: boolean;
}

const MAX_ABANDONED_IDS = 10;

/**
 * Enforces monotonic native ID binding, the `releaseEmpty` guard (matching v1 `service.ts:2808-2822`:
 * only abandon a native thread when NO turn was ever submitted, acknowledged, or left unknown),
 * and `hostTools` binding preservation on resume.
 */
export class IdentityRules {
  private readonly states = new Map<string, SessionIdentityState>();

  seed(
    sessionId: string,
    initial: {
      readonly nativeId?: string;
      readonly hostTools?: readonly string[];
      readonly parentThreadId?: string;
      readonly forkedFromId?: string;
      readonly abandonedNativeIds?: readonly string[];
      readonly hadAcknowledgedOrUnknownTurn?: boolean;
      readonly everSubmitted?: boolean;
      readonly lastNativeTurnId?: string;
    },
  ): SessionIdentityState {
    const committed = Boolean(initial.hadAcknowledgedOrUnknownTurn ?? (initial.nativeId || initial.lastNativeTurnId));
    const state: SessionIdentityState = {
      sessionId,
      ...(initial.nativeId ? { nativeId: initial.nativeId } : {}),
      nativeIdentityPending: false,
      ...(initial.parentThreadId ? { parentThreadId: initial.parentThreadId } : {}),
      ...(initial.forkedFromId ? { forkedFromId: initial.forkedFromId } : {}),
      ...(initial.hostTools ? { hostTools: [...initial.hostTools] } : {}),
      abandonedNativeIds: initial.abandonedNativeIds ? [...initial.abandonedNativeIds].slice(-MAX_ABANDONED_IDS) : [],
      hadAcknowledgedOrUnknownTurn: committed,
      everSubmitted: Boolean(initial.everSubmitted ?? committed),
      ...(initial.lastNativeTurnId ? { lastNativeTurnId: initial.lastNativeTurnId } : {}),
    };
    this.states.set(sessionId, state);
    return state;
  }

  get(sessionId: string): SessionIdentityState {
    return (
      this.states.get(sessionId) ?? {
        sessionId,
        nativeIdentityPending: false,
        abandonedNativeIds: [],
        hadAcknowledgedOrUnknownTurn: false,
        everSubmitted: false,
      }
    );
  }

  markIdentityPending(sessionId: string): SessionIdentityState {
    const cur = this.get(sessionId);
    const next: SessionIdentityState = { ...cur, nativeIdentityPending: true };
    this.states.set(sessionId, next);
    return next;
  }

  markIdentityNotCreated(sessionId: string): SessionIdentityState {
    const cur = this.get(sessionId);
    const next: SessionIdentityState = { ...cur, nativeIdentityPending: false };
    this.states.set(sessionId, next);
    return next;
  }

  /**
   * Monotonically binds a native thread ID.
   * - Refuses silent overwrite once a bound thread has had an acknowledged or unknown turn.
   * - Preserves previously recorded `hostTools` on resumed threads when omitted on resume.
   */
  bindNativeId(
    sessionId: string,
    nativeId: string,
    provenance?: {
      readonly hostTools?: readonly string[];
      readonly parentThreadId?: string;
      readonly forkedFromId?: string;
      readonly nativeIdentityReserved?: true;
      readonly allowRotation?: boolean;
    },
  ): SessionIdentityState {
    const trimmed = nativeId.trim();
    if (!trimmed) {
      throw Object.assign(new Error('nativeId must be a non-empty string.'), { code: 'INVALID_NATIVE_ID' });
    }
    const cur = this.get(sessionId);
    if (cur.nativeId && cur.nativeId !== trimmed && cur.hadAcknowledgedOrUnknownTurn && !provenance?.allowRotation) {
      throw Object.assign(
        new Error(`Refusing to overwrite bound nativeId '${cur.nativeId}' with '${trimmed}' on session '${sessionId}' after acknowledged/unknown turn.`),
        { code: 'NATIVE_ID_IMMUTABLE' },
      );
    }

    // Preserve hostTools binding on resumed threads when the same nativeId resumes without re-declaring hostTools.
    const sameThread = cur.nativeId === trimmed;
    const hostTools = provenance?.hostTools !== undefined
      ? [...provenance.hostTools]
      : sameThread && cur.hostTools
        ? [...cur.hostTools]
        : cur.hostTools
          ? [...cur.hostTools]
          : undefined;

    const next: SessionIdentityState = {
      sessionId,
      nativeId: trimmed,
      nativeIdentityPending: false,
      ...(provenance?.nativeIdentityReserved ? { nativeIdentityReserved: true as const } : {}),
      ...(provenance?.parentThreadId ?? cur.parentThreadId ? { parentThreadId: provenance?.parentThreadId ?? cur.parentThreadId } : {}),
      ...(provenance?.forkedFromId ?? cur.forkedFromId ? { forkedFromId: provenance?.forkedFromId ?? cur.forkedFromId } : {}),
      ...(hostTools ? { hostTools } : {}),
      abandonedNativeIds: cur.abandonedNativeIds,
      hadAcknowledgedOrUnknownTurn: sameThread ? cur.hadAcknowledgedOrUnknownTurn : false,
      everSubmitted: sameThread ? cur.everSubmitted : false,
      ...(sameThread && cur.lastNativeTurnId ? { lastNativeTurnId: cur.lastNativeTurnId } : {}),
    };
    this.states.set(sessionId, next);
    return next;
  }

  /** Records that Phase 1 submission began on this native binding (locks `releaseEmpty`, matching v1 `custody.submitted`). */
  markTurnSubmitted(sessionId: string): SessionIdentityState {
    const cur = this.get(sessionId);
    const next: SessionIdentityState = {
      ...cur,
      everSubmitted: true,
    };
    this.states.set(sessionId, next);
    return next;
  }

  /** Records that the current native binding received an acknowledged or unknown turn (locks `releaseEmpty`). */
  markTurnCommitted(
    sessionId: string,
    outcome: 'acknowledged' | 'unknown',
    nativeTurnId?: string,
  ): SessionIdentityState {
    const cur = this.get(sessionId);
    const next: SessionIdentityState = {
      ...cur,
      everSubmitted: true,
      hadAcknowledgedOrUnknownTurn: outcome === 'acknowledged' || outcome === 'unknown' ? true : cur.hadAcknowledgedOrUnknownTurn,
      ...(nativeTurnId ? { lastNativeTurnId: nativeTurnId } : cur.lastNativeTurnId ? { lastNativeTurnId: cur.lastNativeTurnId } : {}),
    };
    this.states.set(sessionId, next);
    return next;
  }

  /**
   * `releaseEmpty` guard (matching v1 `service.ts:2808-2822`):
   * Releases an exact non-blank `nativeId` ONLY when:
   * - service is not closing, not readOnly, and action is not cancelled;
   * - `nativeId` matches the current bound nativeId;
   * - NO turn was ever submitted, acknowledged, completed, or left unknown on this conversation
   *   (checked against `everSubmitted`, `hadAcknowledgedOrUnknownTurn`, durable `lastNativeTurnId`, and `SendLedger`).
   * Clears `nativeId`, `nativeIdentityReserved`, `parentThreadId`, `forkedFromId`, and `hostTools` on release.
   */
  releaseEmpty(sessionId: string, nativeId: string, guards: ReleaseEmptyGuards = {}): boolean {
    if (guards.closing || guards.readOnly || guards.actionCancelled) return false;
    const trimmed = nativeId.trim();
    if (!trimmed) return false;
    const cur = this.states.get(sessionId);
    if (!cur || cur.nativeId !== trimmed) return false;
    if (cur.hadAcknowledgedOrUnknownTurn || cur.everSubmitted || cur.lastNativeTurnId) return false;

    if (guards.ledger) {
      for (const entry of guards.ledger.listForSession(sessionId)) {
        if (guards.currentOperationId && entry.operationId === guards.currentOperationId) {
          if (entry.phase !== 'phase0_intent') return false;
          continue;
        }
        if (
          entry.phase === 'phase1_submitted'
          || entry.status === 'acknowledged'
          || entry.status === 'completed'
          || entry.status === 'unknown'
        ) {
          return false;
        }
      }
    }

    const abandoned = [...cur.abandonedNativeIds.filter((id) => id !== trimmed), trimmed].slice(-MAX_ABANDONED_IDS);
    const next: SessionIdentityState = {
      sessionId,
      nativeIdentityPending: false,
      abandonedNativeIds: abandoned,
      hadAcknowledgedOrUnknownTurn: false,
      everSubmitted: false,
    };
    this.states.set(sessionId, next);
    return true;
  }
}

// --- 2. WarmStartPool ---

export interface WarmPoolKey {
  readonly provider: ProviderId;
  readonly localBackend?: LocalSubBackend;
  readonly cwd: string;
  readonly confinement: ConfinementMode;
  /** Plain metadata/pool-key field ONLY (Requirement #6). */
  readonly accountIdentity?: string;
}

export const DEFAULT_WARM_POOL_MAX_ENTRIES = 16;

export interface WarmStartPoolOptions {
  /** Hard global upper bound on warm pool entries (default 16). */
  readonly maxEntries?: number;
  /** Alias for `maxEntries` (if both are passed, the smaller finite bound applies). */
  readonly maxSlots?: number;
  readonly maxPerProvider?: number;
  readonly ttlMs?: number;
}

interface StoredWarmSlot {
  readonly keyString: string;
  readonly slot: WarmSlotHandle;
  readonly insertedAtMs: number;
  lastAccessedAtMs: number;
  lastAccessSeq: number;
}

function warmKeyString(key: WarmPoolKey): string {
  const normCwd = process.platform === 'win32' ? key.cwd.toLowerCase() : key.cwd;
  return JSON.stringify([
    key.provider,
    key.localBackend ?? '',
    normCwd,
    key.confinement,
    key.accountIdentity ?? '',
  ]);
}

/**
 * Bounded LRU pre-warm slot pool with a hard upper limit (`maxEntries`, default 16).
 * Invariant: pre-warmed slots NEVER call `thread/start` before adoption (`slot.threadStarted === false`).
 */
export class WarmStartPool {
  readonly maxEntries: number;
  private readonly maxPerProvider: number;
  private readonly ttlMs: number;
  private readonly slots: StoredWarmSlot[] = [];
  private accessSeq = 0;

  constructor(options: WarmStartPoolOptions = {}) {
    const normBound = (value: number | undefined): number | undefined =>
      typeof value === 'number' && Number.isFinite(value) ? Math.max(1, Math.floor(value)) : undefined;
    const fromEntries = normBound(options.maxEntries);
    const fromSlots = normBound(options.maxSlots);
    this.maxEntries = fromEntries !== undefined && fromSlots !== undefined
      ? Math.min(fromEntries, fromSlots)
      : (fromEntries ?? fromSlots ?? DEFAULT_WARM_POOL_MAX_ENTRIES);
    const fromProvider = normBound(options.maxPerProvider);
    this.maxPerProvider = fromProvider !== undefined ? Math.min(fromProvider, this.maxEntries) : this.maxEntries;
    this.ttlMs = typeof options.ttlMs === 'number' && Number.isFinite(options.ttlMs)
      ? Math.max(1_000, Math.floor(options.ttlMs))
      : 5 * 60 * 1000;
  }

  get size(): number {
    return this.slots.length;
  }

  private findLruIndex(provider?: ProviderId): number {
    let bestIdx = -1;
    let bestAt = Infinity;
    let bestSeq = Infinity;
    for (let i = 0; i < this.slots.length; i += 1) {
      const entry = this.slots[i]!;
      if (provider !== undefined && entry.slot.provider !== provider) continue;
      if (entry.lastAccessedAtMs < bestAt || (entry.lastAccessedAtMs === bestAt && entry.lastAccessSeq < bestSeq)) {
        bestAt = entry.lastAccessedAtMs;
        bestSeq = entry.lastAccessSeq;
        bestIdx = i;
      }
    }
    return bestIdx;
  }

  /** Refreshes LRU timestamp and sequence, returning an existing idle warm slot for `key` if still fresh. */
  async touch(key: WarmPoolKey, nowMs = Date.now()): Promise<WarmSlotHandle | undefined> {
    await this.evictExpired(nowMs);
    const target = warmKeyString(key);
    const entry = this.slots.find((item) => item.keyString === target);
    if (!entry) return undefined;
    entry.lastAccessedAtMs = nowMs;
    entry.lastAccessSeq = ++this.accessSeq;
    return entry.slot;
  }

  async add(slot: WarmSlotHandle, nowMs = Date.now()): Promise<void> {
    // Hard invariant: never accept a warm slot that already started a provider thread.
    if ((slot as { threadStarted?: boolean }).threadStarted !== false) {
      throw Object.assign(
        new Error(`WarmStartPool rejected slot '${slot.slotId}': warm slots must NEVER call thread/start before adoption.`),
        { code: 'WARM_SLOT_THREAD_START_FORBIDDEN' },
      );
    }

    await this.evictExpired(nowMs);

    const keyString = warmKeyString({
      provider: slot.provider,
      localBackend: slot.localBackend,
      cwd: slot.cwd,
      confinement: slot.confinement,
      accountIdentity: slot.accountIdentity,
    });

    const toDispose: WarmSlotHandle[] = [];

    // Deduplicate identical (provider, localBackend, cwd, confinement, accountIdentity) keys so repeated warmUp calls never pile up.
    for (let i = this.slots.length - 1; i >= 0; i -= 1) {
      if (this.slots[i]!.keyString === keyString) {
        toDispose.push(this.slots.splice(i, 1)[0]!.slot);
      }
    }

    // Enforce per-provider cap (LRU-evict oldest idle slot of same provider synchronously before async dispose).
    let perProviderCount = this.slots.filter((s) => s.slot.provider === slot.provider).length;
    while (perProviderCount >= this.maxPerProvider) {
      const idx = this.findLruIndex(slot.provider);
      if (idx < 0) break;
      toDispose.push(this.slots.splice(idx, 1)[0]!.slot);
      perProviderCount -= 1;
    }

    // Enforce global hard limit (LRU-evict oldest idle slot overall synchronously before async dispose).
    while (this.slots.length >= this.maxEntries) {
      const idx = this.findLruIndex();
      if (idx < 0) break;
      toDispose.push(this.slots.splice(idx, 1)[0]!.slot);
    }

    this.slots.push({
      keyString,
      slot,
      insertedAtMs: nowMs,
      lastAccessedAtMs: nowMs,
      lastAccessSeq: ++this.accessSeq,
    });

    for (const evicted of toDispose) {
      await evicted.dispose().catch(() => undefined);
    }
  }

  async acquire(key: WarmPoolKey, nowMs = Date.now()): Promise<WarmSlotHandle | undefined> {
    await this.evictExpired(nowMs);
    const target = warmKeyString(key);
    const idx = this.slots.findIndex((entry) => entry.keyString === target);
    if (idx < 0) return undefined;
    const [picked] = this.slots.splice(idx, 1);
    return picked!.slot;
  }

  async evictExpired(nowMs = Date.now()): Promise<number> {
    let evicted = 0;
    for (let i = this.slots.length - 1; i >= 0; i -= 1) {
      const entry = this.slots[i]!;
      if (nowMs - entry.insertedAtMs >= this.ttlMs) {
        this.slots.splice(i, 1);
        await entry.slot.dispose().catch(() => undefined);
        evicted += 1;
      }
    }
    return evicted;
  }

  async release(slotId: string): Promise<boolean> {
    const idx = this.slots.findIndex((entry) => entry.slot.slotId === slotId);
    if (idx < 0) return false;
    const [removed] = this.slots.splice(idx, 1);
    await removed!.slot.dispose().catch(() => undefined);
    return true;
  }

  async disposeAll(): Promise<void> {
    const all = this.slots.splice(0);
    for (const entry of all) {
      await entry.slot.dispose().catch(() => undefined);
    }
  }
}

// --- 3. CardAndApprovalManager ---

export type TurnSourceOrigin =
  | 'user'
  | 'handoff'
  | 'room'
  | 'aura'
  | 'swarm'
  | 'orchestrator'
  | 'watcher-outside'
  | 'watcher-webhook'
  | 'watcher-mcp'
  | 'watcher-folder';

const WATCHER_OUTSIDE_SOURCES = new Set<TurnSourceOrigin>([
  'watcher-outside',
  'watcher-webhook',
  'watcher-mcp',
  'watcher-folder',
]);

export interface ManagedControlEntry {
  readonly request: ProviderControlRequest;
  readonly state: 'pending' | 'resolved' | 'cancelled';
  readonly response?: ProviderControlResponse;
  readonly receipt?: string;
  readonly resolvedAt?: string;
}

export interface ManagedCardEntry {
  readonly cardId: string;
  readonly sessionId: string;
  readonly operationId?: string;
  readonly cardType: 'plan' | 'model' | 'question' | string;
  readonly rev: number;
  readonly state: 'open' | 'answered' | 'dismissed' | 'superseded' | string;
  readonly title?: string;
  readonly body?: unknown;
  readonly updatedAt: string;
}

/**
 * Manages pending approvals, interactive questions, and plan/model cards.
 * - **NO app-imposed timeout**: pending approvals/questions remain `'pending'` indefinitely until
 *   explicitly answered, cancelled, or their turn terminates.
 * - **Watcher outside-source exclusion**: `show_question` is excluded for turns triggered by
 *   Watcher outside sources (`watcher-outside`, `watcher-webhook`, `watcher-mcp`, `watcher-folder`).
 */
export class CardAndApprovalManager {
  private readonly controls = new Map<string, ManagedControlEntry>();
  private readonly answering = new Set<ManagedControlEntry>();
  private readonly resolvers = new Map<
    string,
    (response: ProviderControlResponse) => Promise<{ readonly accepted: boolean; readonly state: 'sent' | 'resolved' }>
  >();
  private readonly cards = new Map<string, ManagedCardEntry>();

  canOfferInteractiveTool(toolName: string, source: TurnSourceOrigin): boolean {
    if (toolName === 'show_question' && WATCHER_OUTSIDE_SOURCES.has(source)) {
      return false;
    }
    return true;
  }

  assertInteractiveToolAllowed(toolName: string, source: TurnSourceOrigin): void {
    if (!this.canOfferInteractiveTool(toolName, source)) {
      throw Object.assign(
        new Error(`Interactive tool '${toolName}' is excluded for Watcher outside source '${source}'.`),
        { code: 'WATCHER_OUTSIDE_SOURCE_EXCLUDED', toolName, source },
      );
    }
  }

  /** Opens a pending approval or question with zero app-imposed timeout. */
  openControl(
    request: ProviderControlRequest,
    resolver?: (response: ProviderControlResponse) => Promise<{ readonly accepted: boolean; readonly state: 'sent' | 'resolved' }>,
  ): ManagedControlEntry {
    assertControlScope(request, request.sessionId, request.operationId);
    if (this.controls.get(request.requestId)?.state === 'pending') {
      throw Object.assign(new Error('A request with this ID is already pending. The second request was refused.'), { code: 'CONTROL_ALREADY_PENDING' });
    }
    const entry: ManagedControlEntry = {
      request: { ...request, decisions: [...request.decisions] },
      state: 'pending',
    };
    this.controls.set(request.requestId, entry);
    if (resolver) {
      this.resolvers.set(request.requestId, resolver);
    }
    return entry;
  }

  async respondControl(response: ProviderControlResponse): Promise<{ readonly accepted: boolean; readonly state: 'sent' | 'resolved'; readonly entry: ManagedControlEntry }> {
    const existing = this.controls.get(response.requestId);
    if (!existing) {
      throw Object.assign(
        new Error(`Control request '${response.requestId}' not found.`),
        { code: 'CONTROL_NOT_FOUND' },
      );
    }
    assertControlScope(response, existing.request.sessionId, existing.request.operationId, existing.request.requestId);
    if (existing.state !== 'pending' || this.answering.has(existing)) {
      throw Object.assign(
        new Error(`Control request '${response.requestId}' is already '${existing.state}'.`),
        { code: 'CONTROL_ALREADY_SETTLED' },
      );
    }
    if (existing.request.decisions.length > 0 && !existing.request.decisions.includes(response.decision)) {
      throw Object.assign(
        new Error(`Decision '${response.decision}' is not permitted for control request '${response.requestId}'.`),
        { code: 'INVALID_CONTROL_DECISION' },
      );
    }
    this.answering.add(existing);
    try {
      const resolver = this.resolvers.get(response.requestId);
      const res = resolver
        ? await resolver(response)
        : { accepted: true, state: 'resolved' as const };
      const updated: ManagedControlEntry = {
        ...existing,
        state: res.accepted ? 'resolved' : 'cancelled',
        response,
        receipt: res.accepted ? `${res.state}:${response.decision}` : 'not-accepted',
        resolvedAt: new Date().toISOString(),
      };
      // Cancellation can race an asynchronous provider callback and a later registration.
      if (this.controls.get(response.requestId) === existing) {
        this.resolvers.delete(response.requestId);
        this.controls.set(response.requestId, updated);
      }
      return { accepted: res.accepted, state: res.state, entry: updated };
    } finally {
      this.answering.delete(existing);
    }
  }

  cancelForTurn(operationId: string, reason = 'turn_ended', sessionId?: string): number {
    let count = 0;
    const now = new Date().toISOString();
    for (const [reqId, entry] of this.controls) {
      if (entry.request.operationId === operationId && (!sessionId || entry.request.sessionId === sessionId) && entry.state === 'pending') {
        this.controls.set(reqId, {
          ...entry,
          state: 'cancelled',
          receipt: `cancelled:${reason}`,
          resolvedAt: now,
        });
        this.resolvers.delete(reqId);
        count += 1;
      }
    }
    return count;
  }

  listPending(sessionId?: string): readonly ManagedControlEntry[] {
    return [...this.controls.values()].filter(
      (e) => e.state === 'pending' && (sessionId === undefined || e.request.sessionId === sessionId),
    );
  }

  getControl(requestId: string): ManagedControlEntry | undefined {
    return this.controls.get(requestId);
  }

  upsertCard(card: Omit<ManagedCardEntry, 'updatedAt'>): ManagedCardEntry {
    const next: ManagedCardEntry = {
      ...card,
      updatedAt: new Date().toISOString(),
    };
    this.cards.set(card.cardId, next);
    return next;
  }

  listCards(sessionId: string): readonly ManagedCardEntry[] {
    return [...this.cards.values()].filter((c) => c.sessionId === sessionId);
  }
}

// --- 4. PauseDrainController ---

export type PauseMode = 'running' | 'hold' | 'drain' | 'cancel' | 'force-stop';

export const PAUSE_STATE_VERSION = 1 as const;
export const PAUSE_STATE_RELATIVE_PATH = path.join('provider-v3', 'pause-state.json');

export interface HeldTurnRecord {
  readonly operationId: string;
  readonly orderingScope: string;
  readonly sessionId: string;
  readonly fencingEpoch: number;
  readonly text: string;
  readonly source?: TurnSourceOrigin;
  readonly attachmentPaths?: readonly string[];
  readonly attachmentImages?: ReadonlyArray<{ readonly path: string; readonly mimeType: 'image/png' | 'image/jpeg' | 'image/webp' }>;
  readonly hostToolNames?: readonly string[];
  readonly visibility?: SessionVisibility;
  readonly timeoutMs?: number;
  readonly metadata?: Readonly<Record<string, unknown>>;
  readonly heldAt: string;
  readonly reason: string;
}

export interface PauseDrainControllerOptions {
  readonly dataDir?: string;
  readonly inMemory?: boolean;
}

interface PersistedPauseState {
  readonly version: typeof PAUSE_STATE_VERSION;
  readonly mode: PauseMode;
  readonly reason?: string;
  readonly heldQueue: readonly HeldTurnRecord[];
}

export interface ActiveTurnControl {
  readonly operationId: string;
  readonly sessionId: string;
  readonly cooperativeStop: boolean;
  cancel(opts: { readonly cooperative: boolean; readonly reason: string }): Promise<CancelTurnResult>;
}

export interface ForceStopSummary {
  readonly allConfirmed: boolean;
  readonly confirmed: readonly string[];
  readonly unconfirmed: ReadonlyArray<{ readonly operationId: string; readonly detail: string }>;
}

export interface CooperativeCancelSummary {
  readonly cancelled: readonly string[];
  readonly cooperativeUnsupported: readonly string[];
  readonly failed: ReadonlyArray<{ readonly operationId: string; readonly detail: string }>;
}

/**
 * Coordinates global hold / drain / cooperative cancel / confirmed forced stop across active provider turns,
 * preserving v1 `PauseGate` held-message queue semantics (enqueues while paused, persists across restarts,
 * and yields held messages in FIFO order on resume).
 */
export class PauseDrainController {
  private _mode: PauseMode = 'running';
  private _reason: string | undefined;
  private readonly active = new Map<string, ActiveTurnControl>();
  private readonly drainWaiters = new Set<() => void>();
  private readonly heldQueue: HeldTurnRecord[] = [];
  private readonly stateFilePath: string | undefined;

  constructor(options: PauseDrainControllerOptions = {}) {
    if (options.inMemory !== true && options.dataDir?.trim()) {
      this.stateFilePath = path.join(path.resolve(options.dataDir.trim()), PAUSE_STATE_RELATIVE_PATH);
      this.loadFromDisk();
    }
  }

  get filePath(): string | undefined {
    return this.stateFilePath;
  }

  get mode(): PauseMode {
    return this._mode;
  }

  get reason(): string | undefined {
    return this._reason;
  }

  get inFlightCount(): number {
    return this.active.size;
  }

  get heldCount(): number {
    return this.heldQueue.length;
  }

  private loadFromDisk(): void {
    if (!this.stateFilePath || !fs.existsSync(this.stateFilePath)) return;
    const raw = fs.readFileSync(this.stateFilePath, 'utf8');
    if (!raw.trim()) return;
    const parsed = JSON.parse(raw) as Partial<PersistedPauseState>;
    if (
      parsed.mode === 'running'
      || parsed.mode === 'hold'
      || parsed.mode === 'drain'
      || parsed.mode === 'cancel'
      || parsed.mode === 'force-stop'
    ) {
      this._mode = parsed.mode;
    }
    if (typeof parsed.reason === 'string' && parsed.reason) {
      this._reason = parsed.reason;
    }
    if (Array.isArray(parsed.heldQueue)) {
      const seen = new Set<string>();
      for (const item of parsed.heldQueue) {
        if (
          item
          && typeof item === 'object'
          && typeof item.operationId === 'string'
          && typeof item.sessionId === 'string'
          && !seen.has(item.operationId)
        ) {
          seen.add(item.operationId);
          this.heldQueue.push(item);
        }
      }
    }
  }

  private persist(): void {
    if (!this.stateFilePath) return;
    const snap: PersistedPauseState = {
      version: PAUSE_STATE_VERSION,
      mode: this._mode,
      ...(this._reason ? { reason: this._reason } : {}),
      heldQueue: this.heldQueue,
    };
    writeFileDurable(this.stateFilePath, JSON.stringify(snap, null, 2));
  }

  canDispatch(): { readonly allowed: boolean; readonly reason?: string } {
    if (this._mode === 'running') return { allowed: true };
    return {
      allowed: false,
      reason: this._reason ?? `Dispatch blocked while PauseDrainController is in '${this._mode}' mode.`,
    };
  }

  /** Enqueues a message while paused (idempotent on `operationId`) and persists held state atomically. */
  enqueueHeld(input: Omit<HeldTurnRecord, 'heldAt' | 'reason'> & { readonly reason?: string }): HeldTurnRecord {
    const existing = this.heldQueue.find((h) => h.operationId === input.operationId);
    if (existing) return existing;
    const record: HeldTurnRecord = {
      ...input,
      heldAt: new Date().toISOString(),
      reason: input.reason ?? this._reason ?? `Held while PauseDrainController is in '${this._mode}' mode.`,
    };
    this.heldQueue.push(record);
    this.persist();
    return record;
  }

  listHeld(sessionId?: string): readonly HeldTurnRecord[] {
    return sessionId === undefined
      ? [...this.heldQueue]
      : this.heldQueue.filter((h) => h.sessionId === sessionId);
  }

  removeHeld(operationId: string): HeldTurnRecord | undefined {
    const idx = this.heldQueue.findIndex((h) => h.operationId === operationId);
    if (idx < 0) return undefined;
    const [removed] = this.heldQueue.splice(idx, 1);
    this.persist();
    return removed;
  }

  /** Drops any queued held turns without replaying them (used when an external authority owns held records). */
  clearHeld(sessionId?: string): number {
    if (sessionId === undefined) {
      const count = this.heldQueue.length;
      if (count > 0) {
        this.heldQueue.length = 0;
        this.persist();
      }
      return count;
    }
    let removed = 0;
    for (let i = this.heldQueue.length - 1; i >= 0; i -= 1) {
      if (this.heldQueue[i]!.sessionId === sessionId) {
        this.heldQueue.splice(i, 1);
        removed += 1;
      }
    }
    if (removed > 0) this.persist();
    return removed;
  }

  /** Takes held turns in FIFO order (optionally filtered to one session) and persists the updated queue. */
  takeHeld(sessionId?: string): HeldTurnRecord[] {
    if (sessionId === undefined) {
      const all = this.heldQueue.splice(0);
      if (all.length > 0) this.persist();
      return all;
    }
    const taken: HeldTurnRecord[] = [];
    for (let i = 0; i < this.heldQueue.length; ) {
      if (this.heldQueue[i]!.sessionId === sessionId) {
        taken.push(this.heldQueue.splice(i, 1)[0]!);
      } else {
        i += 1;
      }
    }
    if (taken.length > 0) this.persist();
    return taken;
  }

  /** Re-inserts undispatched held turns at the front of the FIFO queue (e.g. if re-paused mid-drain or session not open yet). */
  requeueHeldFront(records: readonly HeldTurnRecord[]): void {
    if (records.length === 0) return;
    const existingIds = new Set(this.heldQueue.map((h) => h.operationId));
    const toInsert = records.filter((r) => !existingIds.has(r.operationId));
    if (toInsert.length === 0) return;
    this.heldQueue.unshift(...toInsert);
    this.persist();
  }

  registerActive(turn: ActiveTurnControl): () => void {
    this.active.set(turn.operationId, turn);
    return () => {
      this.active.delete(turn.operationId);
      if (this.active.size === 0) {
        for (const resolve of [...this.drainWaiters]) {
          this.drainWaiters.delete(resolve);
          resolve();
        }
      }
    };
  }

  hold(reason = 'Paused (hold)'): void {
    this._mode = 'hold';
    this._reason = reason;
    this.persist();
  }

  async drain(reason = 'Paused (draining in-flight turns)'): Promise<void> {
    this._mode = 'drain';
    this._reason = reason;
    this.persist();
    if (this.active.size === 0) return;
    await new Promise<void>((resolve) => {
      this.drainWaiters.add(resolve);
    });
  }

  async cooperativeCancel(reason = 'Paused (cooperative cancel)'): Promise<CooperativeCancelSummary> {
    this._mode = 'cancel';
    this._reason = reason;
    this.persist();
    const cancelled: string[] = [];
    const cooperativeUnsupported: string[] = [];
    const failed: Array<{ readonly operationId: string; readonly detail: string }> = [];

    for (const turn of [...this.active.values()]) {
      if (!turn.cooperativeStop) {
        cooperativeUnsupported.push(turn.operationId);
        continue;
      }
      try {
        const res = await turn.cancel({ cooperative: true, reason });
        if (res.cancelled) cancelled.push(turn.operationId);
        else failed.push({ operationId: turn.operationId, detail: res.detail ?? 'Cooperative cancel refused.' });
      } catch (err) {
        failed.push({ operationId: turn.operationId, detail: err instanceof Error ? err.message : String(err) });
      }
    }
    return { cancelled, cooperativeUnsupported, failed };
  }

  async confirmedForceStop(reason = 'Paused (forced stop)'): Promise<ForceStopSummary> {
    this._mode = 'force-stop';
    this._reason = reason;
    this.persist();
    const confirmed: string[] = [];
    const unconfirmed: Array<{ readonly operationId: string; readonly detail: string }> = [];

    for (const turn of [...this.active.values()]) {
      try {
        const res = await turn.cancel({ cooperative: false, reason });
        if (res.executionEnded && res.resourcesReleased) {
          confirmed.push(turn.operationId);
        } else {
          unconfirmed.push({
            operationId: turn.operationId,
            detail: res.detail ?? `executionEnded=${String(res.executionEnded)} resourcesReleased=${String(res.resourcesReleased)}`,
          });
        }
      } catch (err) {
        unconfirmed.push({
          operationId: turn.operationId,
          detail: err instanceof Error ? err.message : String(err),
        });
      }
    }
    return {
      allConfirmed: unconfirmed.length === 0,
      confirmed,
      unconfirmed,
    };
  }

  resume(): void {
    this._mode = 'running';
    this._reason = undefined;
    this.persist();
  }

  /**
   * Synchronizes pause state with the single external authority (`ManagedSessions`):
   * when the app is not paused (`heldReason === undefined`), clears any persisted V3 hold so a
   * V3 hold can never outlive the app's own pause (including after restart or read-only/closing).
   */
  syncAuthority(heldReason: string | undefined): boolean {
    if (heldReason) {
      if (this._mode === 'running' || this._reason !== heldReason) {
        this.hold(heldReason);
        return true;
      }
      return false;
    }
    if (this._mode !== 'running' || this._reason !== undefined) {
      this._mode = 'running';
      this._reason = undefined;
      this.persist();
      return true;
    }
    return false;
  }
}

// --- 5. CarryOnHook ---

export interface CarryOnEvent {
  readonly sessionId: string;
  readonly operationId: string;
  readonly provider: ProviderId;
  readonly localBackend?: LocalSubBackend;
  readonly signal?: TurnSignal;
  readonly finding: LimitFinding;
}

/**
 * Evaluates terminal turn signals via `shared/limits.ts` (`recognizeLimit`) and notifies listeners
 * whenever a turn stops at a usage, rate, billing, or context limit.
 */
export class CarryOnHook {
  private readonly listeners = new Set<(event: CarryOnEvent) => void>();

  onLimit(listener: (event: CarryOnEvent) => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  evaluateTurn(input: {
    readonly sessionId: string;
    readonly provider: ProviderId;
    readonly localBackend?: LocalSubBackend;
    readonly result: Pick<ProviderTurnResult, 'operationId' | 'state' | 'error' | 'signal'>;
    readonly reading?: ExhaustedReading;
    readonly now?: number;
  }): LimitFinding | undefined {
    const runtime = limitRuntime(input.provider, input.localBackend);
    const finding = recognizeLimit({
      runtime,
      state: input.result.state,
      error: input.result.error,
      signal: input.result.signal,
      reading: input.reading,
      now: input.now,
    });
    if (!finding) return undefined;
    const event: CarryOnEvent = {
      sessionId: input.sessionId,
      operationId: input.result.operationId,
      provider: input.provider,
      localBackend: input.localBackend,
      signal: input.result.signal,
      finding,
    };
    for (const listener of [...this.listeners]) {
      try { listener(event); } catch { /* listener errors must not break turn completion */ }
    }
    return finding;
  }
}

// Re-export normalized TurnSignal extractors so Wave 2 drivers have one clean import surface.
export {
  agySignal,
  claudeSignal,
  codexSignal,
  modelServerSignal,
  rpcSignal,
  signalOf,
  withSignal,
};
export type { ExhaustedReading, LimitFinding, RuntimeDecision, TurnSignal };

export interface ProviderCoreOptions {
  /** Data directory for durable on-disk `SendLedger` and `PauseDrainController` state. */
  readonly dataDir?: string;
  /** Explicit unit-test-only opt-in for in-memory `SendLedger` and `PauseDrainController`. */
  readonly inMemory?: boolean;
  readonly ledger?: SendLedger;
  readonly registry?: ProviderRegistry;
  readonly warmPoolOptions?: WarmStartPoolOptions;
}

/**
 * Cohesive clean-slate `ProviderCore` container assembling all modular `service.ts` duties
 * so Wave 2's facade plugs straight in.
 */
export class ProviderCore {
  readonly registry: ProviderRegistry;
  readonly ledger: SendLedger;
  readonly identity: IdentityRules;
  readonly warmPool: WarmStartPool;
  readonly cards: CardAndApprovalManager;
  readonly pause: PauseDrainController;
  readonly carryOn: CarryOnHook;

  constructor(options: ProviderCoreOptions = {}) {
    const ledgerOpts: SendLedgerOptions = {
      ...(options.dataDir !== undefined ? { dataDir: options.dataDir } : {}),
      ...(options.inMemory !== undefined ? { inMemory: options.inMemory } : {}),
    };
    this.registry = options.registry ?? new ProviderRegistry();
    this.ledger = options.ledger ?? new SendLedger(ledgerOpts);
    this.identity = new IdentityRules();
    this.warmPool = new WarmStartPool(options.warmPoolOptions);
    this.cards = new CardAndApprovalManager();
    this.pause = new PauseDrainController({
      ...(options.dataDir !== undefined ? { dataDir: options.dataDir } : {}),
      ...(options.inMemory !== undefined ? { inMemory: options.inMemory } : {}),
    });
    this.carryOn = new CarryOnHook();
  }

  async dispose(): Promise<void> {
    await this.warmPool.disposeAll();
    await this.registry.disposeAll();
  }
}
