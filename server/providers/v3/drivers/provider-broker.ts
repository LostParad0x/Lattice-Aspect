import type { OwnedProcessIdentity, RuntimeTree } from '../../../../shared/unified.js';
import type { ProcessObservation as LegacyProcessObservation } from '../../../agents/managed/windows-process.js';
import {
  runtimeJobs,
  sameExecutable,
  type EndResult,
  type JobMember,
  type JobSnapshot,
  type OpenCodeProbeMeasurement,
  type RuntimeJobs,
  type StartReply,
  type StartRequest,
  type StartWatch,
} from '../../../agents/managed/runtime-job.js';
import {
  isAbsoluteExecutablePath,
  type BrokerEndJobResult,
  type BrokerEndMemberResult,
  type BrokerJobMember,
  type BrokerJobSnapshot,
  type ProcessHost,
  type ProcessHostHealth,
  type ProcessObservation,
  type VerifiedProcessIdentity,
  type Win32BrokerResponseMapV1,
} from '../../../process/contract.js';
import {
  RustWin32BrokerClient,
  type StreamedRuntimeSpawnReply,
  type StreamedRuntimeSpawnRequest,
  type StreamedRuntimeSpawnWatch,
} from '../../../process/rust-broker-client.js';

import {
  NATIVE_PROVIDER_BROKER_SWITCH,
  isProviderBrokerEnabled,
} from '../../../native-hosts/flags.js';

/**
 * Opt-in feature switch for routing Provider V3 managed runtime processes (`acp-driver`,
 * `codex-pool`, `antigravity-perturn-driver`) behind the standalone Rust Win32 custody broker
 * (`Win32BrokerProtocolV1`), with `runtimeJobs` (PowerShell job helper) as automatic fallback.
 *
 * Defaults ON in `v2` only and OFF in `v1`/`main` (reversible via `--no-provider-broker`,
 * `-ProviderBrokerOff`, or `LATTICE_NATIVE_PROVIDER_BROKER=off`). When OFF, `resolveProviderRuntimeJobs()`
 * returns the singleton `runtimeJobs` reference directly — zero wrapper, zero behavioral change.
 */
export { NATIVE_PROVIDER_BROKER_SWITCH, isProviderBrokerEnabled };

const HELD_MS = 60_000;

/** Narrow `Win32BrokerProtocolV1` client surface required by `ProviderBrokerJobs` (implemented by `RustWin32BrokerClient` and stand-ins). */
export interface ProviderBrokerProtocolClient {
  health(): ProcessHostHealth;
  ensureStarted(): Promise<void>;
  startRuntimeStreamed(
    key: string,
    request: StreamedRuntimeSpawnRequest,
    onExit: (code: number) => void,
    watch?: StreamedRuntimeSpawnWatch,
    timeoutMs?: number,
  ): Promise<StreamedRuntimeSpawnReply>;
  ownRuntime(
    key: string,
    pid: number,
    executablePath: string,
    ownerPid?: number,
  ): Promise<Win32BrokerResponseMapV1['own']>;
  terminateRuntime(key: string): Promise<Win32BrokerResponseMapV1['terminate']>;
  exitOfRuntime(key: string): Promise<Win32BrokerResponseMapV1['exit-of']>;
  adopt(key: string): Promise<{ adopted: number; missed: number; capHit?: boolean } | undefined>;
  adoptMembers(key: string): Promise<{ adopted: number; missed: number; capHit?: boolean } | undefined>;
  members(key: string): Promise<BrokerJobSnapshot>;
  endMember(
    key: string | undefined,
    target: VerifiedProcessIdentity,
    requireHelper: boolean,
  ): Promise<BrokerEndMemberResult>;
  terminateTree(key: string, options?: { adopt?: boolean }): Promise<BrokerEndJobResult>;
  detach(key: string, options?: { omitServiceHandles?: boolean }): Promise<boolean>;
  inspectPid(pid: number, expected?: VerifiedProcessIdentity, end?: boolean): Promise<ProcessObservation>;
  isAttached(key: string): boolean;
  startedAs(key: string): VerifiedProcessIdentity | undefined;
  offExit(key: string, listener: (code: number) => void): void;
  onBrokerExit?(listener: (info: { readonly code: number | null; readonly signal: NodeJS.Signals | null; readonly reason: string }) => void): () => void;
}

export interface ProviderBrokerRouteEvent {
  readonly op: 'spawn' | 'own' | 'inspect';
  readonly key?: string;
  readonly pid?: number;
  readonly createdAt?: string;
}

export interface ProviderBrokerFallbackEvent {
  readonly op: 'spawn' | 'own' | 'inspect';
  readonly key?: string;
  readonly reason: string;
}

export interface ProviderBrokerCrashEvent {
  readonly reason: string;
  readonly affectedKeys: readonly string[];
}

export interface ProviderBrokerCrashCleanupEvent {
  readonly reason: string;
  readonly restarted: boolean;
  readonly restartError?: string;
  readonly unconfirmedKeys: readonly string[];
}

export interface ProviderBrokerJobReleasedEvent {
  readonly key: string;
  readonly owner: 'rust' | 'fallback';
}

export interface ProviderBrokerOptions {
  /** Explicit switch override; when omitted, reads `LATTICE_NATIVE_PROVIDER_BROKER` (default OFF in both v1 and v2). */
  readonly enabled?: boolean;
  /** Optional env map used when `enabled` is omitted (defaults to `process.env`). */
  readonly env?: NodeJS.ProcessEnv;
  /** Optional shared `RuntimeJobs` (`ProviderBrokerJobs`) instance owned by `NativeHostsManager` so all drivers share one exit watcher. */
  readonly instance?: RuntimeJobs;
  /** Optional `RustWin32BrokerClient` / `ProcessHost` (or lazy getter). When omitted and enabled, uses a shared lazy `RustWin32BrokerClient`. */
  readonly broker?: ProviderBrokerProtocolClient | ProcessHost | (() => ProviderBrokerProtocolClient | ProcessHost | undefined);
  /** Optional PowerShell fallback `RuntimeJobs` (defaults to singleton `runtimeJobs`). */
  readonly fallback?: RuntimeJobs;
  /** Optional reason reported when `broker` resolves to `undefined` (e.g. missing/unverified binary or unavailable processHost). */
  readonly unavailableReason?: () => string | undefined;
  /** Optional observer invoked when a provider operation routes through the Rust Win32 broker protocol. */
  readonly onBrokerRoute?: (event: ProviderBrokerRouteEvent) => void;
  /** Optional observer invoked when the broker is unavailable/fails and an operation falls back to the PowerShell job helper. */
  readonly onFallback?: (event: ProviderBrokerFallbackEvent) => void;
  /** Optional observer invoked when the live Rust Win32 broker exits unexpectedly while provider jobs are held. */
  readonly onBrokerCrash?: (event: ProviderBrokerCrashEvent) => void;
  /** Optional observer invoked after post-crash restart & orphan cleanup completes (reports restart failure or unconfirmed descendant cleanup). */
  readonly onBrokerCrashCleanup?: (event: ProviderBrokerCrashCleanupEvent) => void;
  /** Optional observer invoked when a provider job key is ended or detached. */
  readonly onJobReleased?: (event: ProviderBrokerJobReleasedEvent) => void;
}

export function isProviderBrokerProtocolClient(value: unknown): value is ProviderBrokerProtocolClient {
  if (!value || typeof value !== 'object') return false;
  const candidate = value as Partial<ProviderBrokerProtocolClient>;
  if (typeof candidate.health !== 'function') return false;
  if (candidate.health().backend !== 'rust-broker-5b') return false;
  return typeof candidate.ensureStarted === 'function'
    && typeof candidate.startRuntimeStreamed === 'function'
    && typeof candidate.ownRuntime === 'function'
    && typeof candidate.terminateRuntime === 'function'
    && typeof candidate.exitOfRuntime === 'function'
    && typeof candidate.adopt === 'function'
    && typeof candidate.adoptMembers === 'function'
    && typeof candidate.members === 'function'
    && typeof candidate.endMember === 'function'
    && typeof candidate.terminateTree === 'function'
    && typeof candidate.detach === 'function'
    && typeof candidate.inspectPid === 'function'
    && typeof candidate.isAttached === 'function'
    && typeof candidate.startedAs === 'function'
    && typeof candidate.offExit === 'function';
}

// 100-nanosecond intervals between 1601-01-01 (Windows FILETIME epoch) and 1970-01-01 (Unix epoch).
const WINDOWS_TO_UNIX_EPOCH_100NS = 116_444_736_000_000_000n;
const MIN_REAL_UNIX_NS = 1_000_000_000_000_000_000n;

/**
 * Losslessly converts the Rust broker's Unix nanoseconds (`createdAtNs`, 19+ digits since 1970)
 * back to canonical Windows FILETIME 100-ns ticks (`createdAt`, 18 digits since 1601) used across
 * `custody.json`, `runtimeJobs`, and `windows-process-inspect.ts`. Preserves `'0'` and small synthetic
 * test stamps verbatim.
 */
export function unixNsToFiletimeTicks(ns: string): string {
  if (!/^\d{19,20}$/.test(ns)) return ns;
  const val = BigInt(ns);
  if (val < MIN_REAL_UNIX_NS) return ns;
  return (val / 100n + WINDOWS_TO_UNIX_EPOCH_100NS).toString();
}

/**
 * Losslessly converts canonical Windows FILETIME 100-ns ticks (`createdAt`, 18 digits since 1601)
 * to the Rust broker's Unix nanoseconds (`createdAtNs`, 19 digits since 1970). Preserves `'0'`,
 * already-Unix-ns strings, and small synthetic test stamps verbatim.
 */
export function filetimeTicksToUnixNs(ft: string): string {
  if (!/^\d{18}$/.test(ft)) return ft;
  const val = BigInt(ft);
  if (val < WINDOWS_TO_UNIX_EPOCH_100NS || val >= MIN_REAL_UNIX_NS) return ft;
  return ((val - WINDOWS_TO_UNIX_EPOCH_100NS) * 100n).toString();
}

export function normalizeWin32Path(raw: string): string {
  // Strip extended-length prefix only for standard drive-rooted paths (`\\?\C:\...` -> `C:\...`).
  if (/^\\\\\?\\[A-Za-z]:\\/.test(raw)) return raw.slice(4);
  return raw;
}

function toLegacyIdentity(id: VerifiedProcessIdentity): OwnedProcessIdentity {
  return {
    pid: id.pid,
    createdAt: unixNsToFiletimeTicks(id.createdAtNs),
    executable: id.executablePath,
  };
}

function toVerifiedIdentity(id: OwnedProcessIdentity): VerifiedProcessIdentity {
  return {
    pid: id.pid,
    createdAtNs: filetimeTicksToUnixNs(id.createdAt),
    executablePath: normalizeWin32Path(id.executable),
  };
}

function toLegacyMember(m: BrokerJobMember): JobMember {
  return {
    pid: m.pid,
    createdAt: unixNsToFiletimeTicks(m.createdAtNs),
    ...(m.executablePath ? { executable: m.executablePath } : {}),
    ...(m.parentPid !== undefined ? { parent: m.parentPid } : {}),
    ...(m.parentAlive !== undefined ? { parentAlive: m.parentAlive } : {}),
    ...(m.cpuTicks !== undefined ? { cpu: m.cpuTicks } : {}),
    role: m.role,
    ...(m.appContainer !== undefined ? { appContainer: m.appContainer } : {}),
    state: m.state,
  };
}

function toLegacySnapshot(snap: BrokerJobSnapshot): JobSnapshot {
  return {
    attached: snap.attached,
    ...(snap.runtimeAlive !== undefined ? { runtimeAlive: snap.runtimeAlive } : {}),
    members: snap.members.map(toLegacyMember),
    ...(snap.error ? { error: snap.error } : {}),
  };
}

function toLegacyObservation(obs: ProcessObservation): LegacyProcessObservation {
  return {
    state: obs.state,
    ...(obs.identity ? { identity: toLegacyIdentity(obs.identity) } : {}),
    ...(obs.detail ? { detail: obs.detail } : {}),
  };
}

/**
 * `RuntimeJobs`-compatible bridge that routes provider runtime spawning and Win32 job custody
 * through the standalone Rust Win32 broker (`Win32BrokerProtocolV1`) with automatic fallback to
 * `runtimeJobs` (PowerShell job helper) when the Rust broker is unavailable or fails before
 * creating a process.
 *
 * S2 ownership invariant: once a key is owned by `'rust'`, cleanup/inspection/termination for that
 * key NEVER falls through to `'fallback'` (which never owned that job), and vice versa.
 */
export class ProviderBrokerJobs {
  private readonly getBroker: () => ProviderBrokerProtocolClient | undefined;
  private readonly fallback: RuntimeJobs;
  private readonly unavailableReason?: () => string | undefined;
  private readonly onBrokerRoute?: (event: ProviderBrokerRouteEvent) => void;
  private readonly onFallback?: (event: ProviderBrokerFallbackEvent) => void;
  private readonly onBrokerCrash?: (event: ProviderBrokerCrashEvent) => void;
  private readonly onBrokerCrashCleanup?: (event: ProviderBrokerCrashCleanupEvent) => void;
  private readonly onJobReleased?: (event: ProviderBrokerJobReleasedEvent) => void;
  private readonly keyOwners = new Map<string, 'rust' | 'fallback'>();
  private readonly lastIdentities = new Map<string, OwnedProcessIdentity>();
  private readonly crashListeners = new Map<string, Set<(reason: string) => void>>();
  private readonly recentCrashedKeys = new Map<string, string>();
  private watchedBroker?: ProviderBrokerProtocolClient;
  private watchedBrokerUnsub?: () => void;
  private readonly forced = new Set<string>();
  private readonly held = new Map<string, {
    readonly generation: string;
    readonly atExit: NonNullable<RuntimeTree['atExit']>;
    readonly command?: string;
    readonly release?: () => Promise<void> | void;
    readonly timer: NodeJS.Timeout;
  }>();

  constructor(opts: {
    readonly getBroker: () => ProviderBrokerProtocolClient | undefined;
    readonly fallback?: RuntimeJobs;
    readonly unavailableReason?: () => string | undefined;
    readonly onBrokerRoute?: (event: ProviderBrokerRouteEvent) => void;
    readonly onFallback?: (event: ProviderBrokerFallbackEvent) => void;
    readonly onBrokerCrash?: (event: ProviderBrokerCrashEvent) => void;
    readonly onBrokerCrashCleanup?: (event: ProviderBrokerCrashCleanupEvent) => void;
    readonly onJobReleased?: (event: ProviderBrokerJobReleasedEvent) => void;
  }) {
    this.getBroker = opts.getBroker;
    this.fallback = opts.fallback ?? runtimeJobs;
    this.unavailableReason = opts.unavailableReason;
    this.onBrokerRoute = opts.onBrokerRoute;
    this.onFallback = opts.onFallback;
    this.onBrokerCrash = opts.onBrokerCrash;
    this.onBrokerCrashCleanup = opts.onBrokerCrashCleanup;
    this.onJobReleased = opts.onJobReleased;
  }

  /** Releases all broker exit watchers, timers, and transient crash maps (called on `NativeHostsManager.stop()`). */
  dispose(): void {
    this.watchedBrokerUnsub?.();
    this.watchedBrokerUnsub = undefined;
    this.watchedBroker = undefined;
    for (const h of this.held.values()) clearTimeout(h.timer);
    this.held.clear();
    this.crashListeners.clear();
    this.recentCrashedKeys.clear();
    this.forced.clear();
  }

  /** Test & diagnostic helper: returns which custody backend currently owns `key`. */
  ownerOf(key: string): 'rust' | 'fallback' | undefined {
    return this.keyOwners.get(key);
  }

  /** Returns true when `key` is currently owned by the Rust Win32 broker. */
  isRustOwned(key: string): boolean {
    return this.keyOwners.get(key) === 'rust';
  }

  /** Returns all job keys currently tracked as Rust-broker-owned. */
  activeRustKeys(): readonly string[] {
    const out: string[] = [];
    for (const [k, owner] of this.keyOwners) {
      if (owner === 'rust') out.push(k);
    }
    return out;
  }

  /** Subscribes a driver transport to unexpected mid-turn Rust broker exit for `key`. */
  subscribeBrokerCrash(key: string, listener: (reason: string) => void): () => void {
    let set = this.crashListeners.get(key);
    if (!set) {
      set = new Set();
      this.crashListeners.set(key, set);
    }
    set.add(listener);
    const broker = this.getBroker();
    if (broker) this.ensureBrokerExitWatch(broker);
    const recentReason = this.recentCrashedKeys.get(key);
    if (recentReason !== undefined) {
      queueMicrotask(() => {
        if (!this.crashListeners.get(key)?.has(listener)) return;
        try { listener(recentReason); } catch { /* isolate driver listener errors */ }
      });
    }
    return () => {
      const cur = this.crashListeners.get(key);
      if (!cur) return;
      cur.delete(listener);
      if (cur.size === 0) this.crashListeners.delete(key);
      this.maybeReleaseBrokerExitWatch();
    };
  }

  private recordRecentCrash(key: string, message: string): void {
    if (this.recentCrashedKeys.size >= 64) {
      const oldest = this.recentCrashedKeys.keys().next().value;
      if (oldest !== undefined) this.recentCrashedKeys.delete(oldest);
    }
    this.recentCrashedKeys.set(key, message);
  }

  private maybeReleaseBrokerExitWatch(): void {
    if (this.crashListeners.size > 0 || this.activeRustKeys().length > 0) return;
    this.watchedBrokerUnsub?.();
    this.watchedBrokerUnsub = undefined;
    this.watchedBroker = undefined;
  }

  private ensureBrokerExitWatch(broker: ProviderBrokerProtocolClient): void {
    if (this.watchedBroker === broker || typeof broker.onBrokerExit !== 'function') return;
    this.watchedBrokerUnsub?.();
    this.watchedBroker = broker;
    this.watchedBrokerUnsub = broker.onBrokerExit((info) => {
      this.handleUnexpectedBrokerExit(broker, info.reason);
    });
  }

  private handleUnexpectedBrokerExit(broker: ProviderBrokerProtocolClient, rawReason: string): void {
    const affected: Array<{ key: string; identity?: OwnedProcessIdentity }> = [];
    for (const [key, owner] of this.keyOwners) {
      if (owner === 'rust') {
        affected.push({ key, identity: this.lastIdentities.get(key) });
      }
    }
    if (affected.length === 0) return;
    const affectedKeys = affected.map((a) => a.key);
    const message = `Provider process broker exited unexpectedly during this turn (${rawReason}); turn stopped with unknown outcome and will not be resent automatically.`;
    for (const key of affectedKeys) this.recordRecentCrash(key, message);
    this.onBrokerCrash?.({ reason: rawReason, affectedKeys });

    for (const { key } of affected) {
      const listeners = this.crashListeners.get(key);
      if (listeners) {
        for (const listener of [...listeners]) {
          try { listener(message); } catch { /* isolate driver listener errors */ }
        }
      }
    }

    // Terminate every affected provider process so none survives as an orphan: try reclaimed broker end-job
    // first, and if broker restart fails or key is detached, fall back to verified-identity termination of the root.
    void (async () => {
      let restarted = false;
      let restartError: string | undefined;
      try {
        await broker.ensureStarted();
        restarted = true;
      } catch (err) {
        restarted = false;
        restartError = err instanceof Error ? err.message : String(err);
      }
      const unconfirmedKeys: string[] = [];
      for (const { key, identity } of affected) {
        let treeConfirmed = false;
        let rootGone = false;
        if (restarted && broker.isAttached(key)) {
          const res = await broker.terminateTree(key, { adopt: true }).catch(() => undefined);
          if (res?.result === 'ended' && (res.remaining === undefined || res.remaining === 0)) {
            treeConfirmed = true;
            rootGone = true;
          }
        }
        if (!treeConfirmed) {
          unconfirmedKeys.push(key);
          if (identity) {
            const obs = await this.fallback.inspect(identity.pid, identity, true).catch(() => undefined);
            if (obs?.state === 'gone' || obs?.state === 'reused') {
              rootGone = true;
            }
          }
        }
        if (treeConfirmed || rootGone || !identity) {
          this.keyOwners.delete(key);
          this.lastIdentities.delete(key);
          this.onJobReleased?.({ key, owner: 'rust' });
          this.maybeReleaseBrokerExitWatch();
        }
      }
      this.onBrokerCrashCleanup?.({
        reason: rawReason,
        restarted,
        ...(restartError ? { restartError } : {}),
        unconfirmedKeys,
      });
    })();
  }

  async startRuntime(
    key: string,
    request: StartRequest,
    onExit: (code: number) => void,
    watch: StartWatch = {},
    timeoutMs?: number,
  ): Promise<StartReply> {
    if (this.held.has(key)) this.releaseKey(key);
    this.recentCrashedKeys.delete(key);

    const broker = this.getBroker();
    if (!broker) {
      return this.fallbackStartRuntime(key, request, onExit, watch, timeoutMs, this.unavailableReason?.() ?? 'Rust Win32 broker is unavailable.');
    }
    this.ensureBrokerExitWatch(broker);

    const app = normalizeWin32Path(request.app);
    const expectedExecutable = normalizeWin32Path(request.expected);
    if (!isAbsoluteExecutablePath(app) || !isAbsoluteExecutablePath(expectedExecutable)) {
      return this.fallbackStartRuntime(key, request, onExit, watch, timeoutMs, 'Executable path is not a local absolute path supported by the Rust broker.');
    }

    let reply: StreamedRuntimeSpawnReply;
    try {
      reply = await broker.startRuntimeStreamed(
        key,
        {
          app,
          expectedExecutable,
          commandLine: request.cmd,
          envBlock: request.env,
          cwd: request.cwd,
          pipeName: request.pipe,
          nonce: request.nonce,
          hide: request.hide,
          ...(request.openCodeProbe ? { openCodeProbe: true as const } : {}),
        },
        onExit,
        {
          cancelled: watch.cancelled,
          asked: watch.asked,
          onBroker: watch.onBroker,
        },
        timeoutMs,
      );
    } catch (err) {
      const reason = err instanceof Error ? err.message : String(err);
      return this.fallbackStartRuntime(key, request, onExit, watch, timeoutMs, reason);
    }

    if (reply.result === 'started') {
      const legacyId = toLegacyIdentity(reply.identity);
      this.keyOwners.set(key, 'rust');
      this.lastIdentities.set(key, legacyId);
      this.onBrokerRoute?.({ op: 'spawn', key, pid: legacyId.pid, createdAt: legacyId.createdAt });
      return {
        result: 'started',
        identity: legacyId,
        ...(reply.cleared === false ? { cleared: false as const } : {}),
      };
    }

    if (reply.result === 'cancelled') {
      return { result: 'cancelled' };
    }

    // Only fall back to the PowerShell job helper when the Rust broker confirmed no process is left running (`retry === true`).
    if (reply.retry === true && !watch.cancelled?.()) {
      const reason = `Rust Win32 broker failed before launch (${reply.stage}, code ${reply.code}).`;
      return this.fallbackStartRuntime(key, request, onExit, watch, timeoutMs, reason);
    }

    return {
      result: 'failed',
      stage: reply.stage,
      code: reply.code,
      ...(reply.retry !== undefined ? { retry: reply.retry } : {}),
      ...(reply.kept === true ? { kept: true as const } : {}),
      ...(reply.made !== undefined ? { made: reply.made } : {}),
    };
  }

  private async fallbackStartRuntime(
    key: string,
    request: StartRequest,
    onExit: (code: number) => void,
    watch: StartWatch,
    timeoutMs: number | undefined,
    reason: string,
  ): Promise<StartReply> {
    this.onFallback?.({ op: 'spawn', key, reason });
    const fbReply = await this.fallback.startRuntime(key, request, onExit, watch, timeoutMs);
    if (fbReply.result === 'started') {
      this.keyOwners.set(key, 'fallback');
    }
    return fbReply;
  }

  async own(
    key: string,
    pid: number,
    executable: string,
    owner = process.pid,
  ): Promise<OwnedProcessIdentity | undefined> {
    if (this.held.has(key)) this.releaseKey(key);
    this.recentCrashedKeys.delete(key);

    const existingOwner = this.keyOwners.get(key);
    if (existingOwner === 'rust') {
      const broker = this.getBroker();
      const started = broker?.startedAs(key);
      if (started) {
        return started.pid === pid && sameExecutable(started.executablePath, executable)
          ? toLegacyIdentity(started)
          : undefined;
      }
      return undefined;
    }
    if (existingOwner === 'fallback') {
      return this.fallback.own(key, pid, executable, owner);
    }

    const broker = this.getBroker();
    const normExe = normalizeWin32Path(executable);
    if (broker && isAbsoluteExecutablePath(normExe)) {
      this.ensureBrokerExitWatch(broker);
      try {
        const res = await broker.ownRuntime(key, pid, normExe, owner);
        if (res.result === 'attached') {
          const legacyId = toLegacyIdentity(res.identity);
          this.keyOwners.set(key, 'rust');
          this.lastIdentities.set(key, legacyId);
          this.onBrokerRoute?.({ op: 'own', key, pid: legacyId.pid, createdAt: legacyId.createdAt });
          return legacyId;
        }
        // Genuine process-level refusal from a healthy broker (mismatch/gone/exists/inaccessible) is not a broker unavailability error.
        if (res.result !== 'failed') {
          return undefined;
        }
        this.onFallback?.({ op: 'own', key, reason: `Rust Win32 broker own failed (code ${res.code}).` });
      } catch (err) {
        const reason = err instanceof Error ? err.message : String(err);
        this.onFallback?.({ op: 'own', key, reason });
      }
    } else {
      this.onFallback?.({
        op: 'own',
        key,
        reason: broker ? 'Executable path is not supported by Rust broker own.' : (this.unavailableReason?.() ?? 'Rust Win32 broker is unavailable.'),
      });
    }

    const fbId = await this.fallback.own(key, pid, executable, owner);
    if (fbId) {
      this.keyOwners.set(key, 'fallback');
    } else {
      this.keyOwners.delete(key);
    }
    return fbId;
  }

  async terminate(key: string): Promise<'ended' | 'gone' | 'cancelled' | 'detached' | 'refused'> {
    const owner = this.keyOwners.get(key);
    if (owner === 'rust') {
      const broker = this.getBroker();
      if (!broker) return 'refused';
      try {
        const res = await broker.terminateRuntime(key);
        if (res.result === 'ended' || res.result === 'gone' || res.result === 'cancelled' || res.result === 'detached') {
          return res.result;
        }
        return 'refused';
      } catch {
        return 'refused';
      }
    }
    if (owner === 'fallback') {
      return this.fallback.terminate(key);
    }
    return 'detached';
  }

  async exitOf(key: string): Promise<number | undefined> {
    const owner = this.keyOwners.get(key);
    if (owner === 'rust') {
      const broker = this.getBroker();
      if (!broker) return undefined;
      try {
        const res = await broker.exitOfRuntime(key);
        return res.result === 'exited' && Number.isSafeInteger(res.code) ? res.code : undefined;
      } catch {
        return undefined;
      }
    }
    if (owner === 'fallback') {
      return this.fallback.exitOf(key);
    }
    return undefined;
  }

  offExit(key: string, listener: (code: number) => void): void {
    const owner = this.keyOwners.get(key);
    if (owner === 'rust' || owner === undefined) {
      this.getBroker()?.offExit(key, listener);
    }
    if (owner === 'fallback' || owner === undefined) {
      this.fallback.offExit(key, listener);
    }
  }

  startedAs(key: string): OwnedProcessIdentity | undefined {
    const owner = this.keyOwners.get(key);
    if (owner === 'rust') {
      const id = this.getBroker()?.startedAs(key);
      return id ? toLegacyIdentity(id) : undefined;
    }
    if (owner === 'fallback') {
      return this.fallback.startedAs(key);
    }
    return undefined;
  }

  isAttached(key: string): boolean {
    const owner = this.keyOwners.get(key);
    if (owner === 'rust') {
      return this.getBroker()?.isAttached(key) ?? false;
    }
    if (owner === 'fallback') {
      return this.fallback.isAttached(key);
    }
    return false;
  }

  async adopt(key: string): Promise<{ adopted: number; missed: number } | undefined> {
    const owner = this.keyOwners.get(key);
    if (owner === 'rust') {
      const broker = this.getBroker();
      if (!broker || !broker.isAttached(key)) return undefined;
      try {
        const res = await broker.adopt(key);
        return res ? { adopted: res.adopted, missed: res.missed } : undefined;
      } catch {
        return undefined;
      }
    }
    if (owner === 'fallback') {
      return this.fallback.adopt(key);
    }
    return undefined;
  }

  async adoptMembers(key: string): Promise<{ adopted: number; missed: number } | undefined> {
    const owner = this.keyOwners.get(key);
    if (owner === 'rust') {
      const broker = this.getBroker();
      if (!broker || !broker.isAttached(key)) return undefined;
      try {
        const res = await broker.adoptMembers(key);
        return res ? { adopted: res.adopted, missed: res.missed } : undefined;
      } catch {
        return undefined;
      }
    }
    if (owner === 'fallback') {
      return this.fallback.adoptMembers(key);
    }
    return undefined;
  }

  async members(key: string): Promise<JobSnapshot> {
    const owner = this.keyOwners.get(key);
    if (owner === 'rust') {
      const broker = this.getBroker();
      if (!broker || !broker.isAttached(key)) return { attached: false, members: [] };
      try {
        return toLegacySnapshot(await broker.members(key));
      } catch (err) {
        return { attached: false, members: [], error: err instanceof Error ? err.message : String(err) };
      }
    }
    if (owner === 'fallback') {
      return this.fallback.members(key);
    }
    return { attached: false, members: [] };
  }

  async end(
    key: string | undefined,
    member: { pid: number; createdAt: string; executable: string },
    requireHelper: boolean,
  ): Promise<EndResult> {
    const owner = key ? this.keyOwners.get(key) : undefined;
    if (owner === 'rust') {
      const broker = this.getBroker();
      if (!broker) return 'refused';
      try {
        return await broker.endMember(broker.isAttached(key!) ? key : undefined, toVerifiedIdentity(member), requireHelper);
      } catch {
        return 'refused';
      }
    }
    if (owner === 'fallback') {
      return this.fallback.end(key, member, requireHelper);
    }
    if (!key) {
      const broker = this.getBroker();
      if (broker && isAbsoluteExecutablePath(normalizeWin32Path(member.executable))) {
        try {
          return await broker.endMember(undefined, toVerifiedIdentity(member), requireHelper);
        } catch {
          // Fall back to PowerShell helper when keyless Rust broker end fails.
        }
      }
      return this.fallback.end(undefined, member, requireHelper);
    }
    return 'detached';
  }

  async endJob(
    key: string,
    options: { adopt?: boolean; openCodeProbe?: { recover: boolean; beforeDeadline: () => boolean } } = {},
  ): Promise<{ result: 'ended' | 'detached' | 'refused'; remaining?: number; adopted?: number; measurement?: OpenCodeProbeMeasurement }> {
    const owner = this.keyOwners.get(key);
    if (owner === 'rust') {
      const broker = this.getBroker();
      if (!broker) {
        // S2: Never misroute a Rust-owned job to PowerShell fallback (which never owned it).
        return { result: 'refused' };
      }
      if (!broker.isAttached(key)) {
        // Key is still marked Rust-owned but broker no longer reports it attached (e.g., broker crashed/detached);
        // fail closed as 'refused' so owned-process.ts does not silently degrade to a root-only kill.
        return { result: 'refused' };
      }
      try {
        const res: BrokerEndJobResult = await broker.terminateTree(key, { adopt: options.adopt });
        if (res.result === 'ended' && (res.remaining === undefined || res.remaining === 0)) {
          this.keyOwners.delete(key);
          this.lastIdentities.delete(key);
          this.onJobReleased?.({ key, owner: 'rust' });
          this.maybeReleaseBrokerExitWatch();
          return {
            result: 'ended',
            remaining: 0,
            ...(res.adopted !== undefined && res.adopted > 0 ? { adopted: res.adopted } : {}),
            ...(res.measurement ? { measurement: res.measurement } : {}),
          };
        }
        if (res.result === 'detached') {
          this.keyOwners.delete(key);
          this.lastIdentities.delete(key);
          this.onJobReleased?.({ key, owner: 'rust' });
          this.maybeReleaseBrokerExitWatch();
          return { result: 'detached' };
        }
        return {
          result: 'refused',
          ...(res.remaining !== undefined ? { remaining: res.remaining } : {}),
          ...(res.adopted !== undefined && res.adopted > 0 ? { adopted: res.adopted } : {}),
          ...(res.measurement ? { measurement: res.measurement } : {}),
        };
      } catch {
        return { result: 'refused' };
      }
    }
    if (owner === 'fallback') {
      const res = await this.fallback.endJob(key, options);
      if (res.result === 'ended' || res.result === 'detached') {
        this.keyOwners.delete(key);
        this.onJobReleased?.({ key, owner: 'fallback' });
      }
      return res;
    }
    return { result: 'detached' };
  }

  force(generation: string): void {
    this.forced.add(generation);
    if (this.forced.size > 256) {
      this.forced.delete(this.forced.values().next().value!);
    }
    // Also mark on fallback so any fallback-owned key under this generation sees the forced flag.
    this.fallback.force(generation);
  }

  isForced(key: string): boolean {
    return this.forced.has(key) || this.forced.has(key.split(':')[0]!) || this.fallback.isForced(key);
  }

  holdAfterExit(
    key: string,
    generation: string,
    info: { atExit: NonNullable<RuntimeTree['atExit']>; command?: string; release?: () => Promise<void> | void },
  ): void {
    const owner = this.keyOwners.get(key);
    if (owner === 'fallback') {
      this.fallback.holdAfterExit(key, generation, info);
      return;
    }
    if (owner !== 'rust' || !this.isAttached(key)) {
      void info.release?.();
      return;
    }
    const prior = this.held.get(key);
    if (prior) clearTimeout(prior.timer);
    const timer = setTimeout(() => this.releaseKey(key), HELD_MS);
    timer.unref?.();
    this.held.set(key, {
      generation,
      atExit: info.atExit,
      ...(info.command ? { command: info.command } : {}),
      ...(info.release ? { release: info.release } : {}),
      timer,
    });
  }

  heldFor(generation: string): Array<{ key: string; atExit: NonNullable<RuntimeTree['atExit']>; command?: string }> {
    const rustHeld = [...this.held]
      .filter(([, h]) => h.generation === generation)
      .map(([key, h]) => ({ key, atExit: h.atExit, ...(h.command ? { command: h.command } : {}) }));
    const fbHeld = this.fallback.heldFor(generation);
    return [...rustHeld, ...fbHeld];
  }

  claimHeld(generation: string): string[] {
    const keys: string[] = [];
    for (const [key, h] of [...this.held]) {
      if (h.generation !== generation) continue;
      clearTimeout(h.timer);
      this.held.delete(key);
      keys.push(key);
    }
    return [...keys, ...this.fallback.claimHeld(generation)];
  }

  releaseHeld(generation: string): void {
    for (const [key, h] of [...this.held]) {
      if (h.generation === generation) this.releaseKey(key);
    }
    this.fallback.releaseHeld(generation);
  }

  private releaseKey(key: string): void {
    const h = this.held.get(key);
    if (!h) return;
    clearTimeout(h.timer);
    this.held.delete(key);
    if (h.release) {
      void Promise.resolve().then(h.release).catch(() => undefined);
      return;
    }
    this.detach(key);
  }

  detach(key: string): void {
    const waiting = this.held.get(key);
    if (waiting) {
      clearTimeout(waiting.timer);
      this.held.delete(key);
    }
    this.forced.delete(key);
    const owner = this.keyOwners.get(key);
    if (owner === 'rust') {
      const broker = this.getBroker();
      if (!broker) return;
      void broker.detach(key).then(
        (ok) => {
          if (ok || !broker.isAttached(key)) {
            this.keyOwners.delete(key);
            this.lastIdentities.delete(key);
            this.onJobReleased?.({ key, owner: 'rust' });
            this.maybeReleaseBrokerExitWatch();
          }
        },
        () => undefined,
      );
      return;
    }
    if (owner === 'fallback') {
      this.keyOwners.delete(key);
      this.onJobReleased?.({ key, owner: 'fallback' });
      this.fallback.detach(key);
    }
  }

  async inspect(
    pid: number,
    expected?: OwnedProcessIdentity,
    end = false,
  ): Promise<LegacyProcessObservation | undefined> {
    const broker = this.getBroker();
    if (broker) {
      try {
        const verifiedExpected = expected ? toVerifiedIdentity(expected) : undefined;
        const obs = await broker.inspectPid(pid, verifiedExpected, end);
        this.onBrokerRoute?.({ op: 'inspect' });
        return toLegacyObservation(obs);
      } catch (err) {
        const reason = err instanceof Error ? err.message : String(err);
        this.onFallback?.({ op: 'inspect', reason });
      }
    }
    return this.fallback.inspect(pid, expected, end);
  }
}

let defaultBrokerClient: RustWin32BrokerClient | undefined;
let defaultProviderBrokerJobs: ProviderBrokerJobs | undefined;

function getOrCreateDefaultBroker(): ProviderBrokerProtocolClient | undefined {
  if (process.platform !== 'win32') return undefined;
  if (!defaultBrokerClient) {
    defaultBrokerClient = new RustWin32BrokerClient({ unrefChild: true });
  }
  return defaultBrokerClient;
}

/** Cleanly shuts down the shared lazy default `RustWin32BrokerClient` (if ever started). */
export async function shutdownDefaultProviderBroker(): Promise<void> {
  const client = defaultBrokerClient;
  defaultBrokerClient = undefined;
  defaultProviderBrokerJobs = undefined;
  if (client) {
    await client.shutdown().catch(() => undefined);
  }
}

/**
 * Resolves the `RuntimeJobs` handle for Provider V3 drivers (`acp-driver`, `codex-pool`,
 * `antigravity-perturn-driver`).
 *
 * CRITICAL INVARIANT: When `LATTICE_NATIVE_PROVIDER_BROKER` is OFF (the default in v1, or opted out in v2),
 * returns `runtimeJobs` (or `options.fallback`) directly with zero wrapping and zero behavioral change.
 */
export function resolveProviderRuntimeJobs(options?: ProviderBrokerOptions): RuntimeJobs {
  const enabled = options?.enabled !== undefined
    ? options.enabled === true
    : isProviderBrokerEnabled(options?.env);
  if (!enabled) {
    return options?.fallback ?? runtimeJobs;
  }

  if (options?.instance) {
    return options.instance;
  }

  const hasCustomOptions = Boolean(
    options?.broker !== undefined
    || options?.fallback !== undefined
    || options?.unavailableReason !== undefined
    || options?.onBrokerRoute !== undefined
    || options?.onFallback !== undefined
    || options?.onBrokerCrash !== undefined
    || options?.onBrokerCrashCleanup !== undefined
    || options?.onJobReleased !== undefined,
  );
  if (!hasCustomOptions) {
    if (!defaultProviderBrokerJobs) {
      defaultProviderBrokerJobs = new ProviderBrokerJobs({
        getBroker: getOrCreateDefaultBroker,
        fallback: runtimeJobs,
      });
    }
    return defaultProviderBrokerJobs as unknown as RuntimeJobs;
  }

  const brokerOpt = options?.broker;
  const getBroker = (): ProviderBrokerProtocolClient | undefined => {
    if (brokerOpt === undefined) return getOrCreateDefaultBroker();
    const resolved = typeof brokerOpt === 'function' ? brokerOpt() : brokerOpt;
    return isProviderBrokerProtocolClient(resolved) ? resolved : undefined;
  };

  return new ProviderBrokerJobs({
    getBroker,
    fallback: options?.fallback ?? runtimeJobs,
    unavailableReason: options?.unavailableReason,
    onBrokerRoute: options?.onBrokerRoute,
    onFallback: options?.onFallback,
    onBrokerCrash: options?.onBrokerCrash,
    onBrokerCrashCleanup: options?.onBrokerCrashCleanup,
    onJobReleased: options?.onJobReleased,
  }) as unknown as RuntimeJobs;
}

/** Public control surface exposed on a `ProviderBrokerJobs` handle without colliding with `RuntimeJobs` private members. */
export interface ProviderBrokerJobsControl {
  ownerOf(key: string): 'rust' | 'fallback' | undefined;
  isRustOwned(key: string): boolean;
  activeRustKeys(): readonly string[];
  subscribeBrokerCrash(key: string, listener: (reason: string) => void): () => void;
}

/** Helper used by `acp-driver`, `codex-pool`, and `antigravity-perturn-driver` when an explicit `ProviderBrokerJobs` handle may be passed. */
export function isProviderBrokerJobs(jobs: unknown): jobs is ProviderBrokerJobsControl {
  return jobs instanceof ProviderBrokerJobs;
}
