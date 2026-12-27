import { type ChildProcess } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import readline from 'node:readline';
import {
  checkCodexSchema,
  codexReportedVersion,
  codexTurnUses,
  requireCodexContract,
  type ContractGap,
} from '../../../agents/managed/codex-contract.js';
import { codexEnvironment, type CodexAuthRoute } from '../../../agents/managed/codex-policy.js';
import { subscriptionProfile } from '../../../agents/managed/codex-profile.js';
import { ownedProcess } from '../../../agents/managed/owned-process.js';
import { fixtureEnvironment, runtimeEnvironment } from '../../../agents/managed/runtime-environment.js';
import { runtimeJobs, type RuntimeJobs } from '../../../agents/managed/runtime-job.js';
import { spawnRuntime } from '../../../agents/managed/runtime-starter.js';
import { isProviderBrokerJobs, resolveProviderRuntimeJobs, type ProviderBrokerOptions } from './provider-broker.js';
import { assertProcessScopeOpen } from '../../../lib/process-scope.js';
import type { OwnedProcessIdentity } from '../../../../shared/unified.js';
import { spawnArgs, type ResolvedBinary } from '../../common.js';
import type { ConfinementMode } from '../contract.js';
import { missingBinary } from './missing-binary.js';

/**
 * Pool identity covers EVERY security and behavior dimension so conversations with differing
 * confinement, sandbox, policy, approval policy, network, roots, protected folders, read-only
 * subfolders, tools, tool bridge, MCP servers, model, service tier, env, launch args,
 * binary, or account metadata NEVER share a pooled `codex app-server` process.
 *
 * `accountIdentity` is a plain opaque metadata/pool-key field ONLY (Rule 3 / Requirement #6):
 * NEVER creates a second `CODEX_HOME`, NEVER switches accounts, NEVER reads/copies credentials.
 */
export interface CodexPoolKeyFields {
  readonly binaryId: string;
  readonly confinementMode: ConfinementMode;
  readonly sandbox: string;
  readonly approvalPolicy: string;
  readonly network: string;
  readonly cwd: string;
  readonly allowedRootsHash: string;
  readonly mcpConfigHash: string;
  readonly accountIdentity: string;
  readonly model: string;
  readonly serviceTier: string;
  readonly policy?: string;
  readonly toolsHash?: string;
  readonly protectedRootsHash?: string;
  readonly readOnlySubfoldersHash?: string;
  readonly vaultWriteRoot?: string;
  readonly toolBridgeHash?: string;
  readonly envHash?: string;
  readonly launchArgsHash?: string;
}

export function hashCanonicalList(values: readonly string[] | undefined): string {
  const normalized = [...new Set((values ?? []).map((v) => (process.platform === 'win32' ? v.trim().toLowerCase() : v.trim())))]
    .filter(Boolean)
    .sort();
  return createHash('sha256').update(JSON.stringify(normalized)).digest('hex').slice(0, 24);
}

export function hashCanonicalConfig(value: unknown): string {
  const stable = (v: unknown): unknown => {
    if (Array.isArray(v)) return v.map(stable);
    if (v && typeof v === 'object') {
      return Object.fromEntries(
        Object.keys(v as Record<string, unknown>)
          .sort()
          .map((k) => [k, stable((v as Record<string, unknown>)[k])]),
      );
    }
    return v;
  };
  return createHash('sha256').update(JSON.stringify(stable(value ?? null))).digest('hex').slice(0, 24);
}

/** Builds an explicit allowlisted Codex child environment via v1 `codexEnvironment` / `runtimeEnvironment` (never raw `process.env`). */
export function buildCodexPoolEnvironment(
  source: NodeJS.ProcessEnv | undefined,
  route?: CodexAuthRoute,
  binaryPath?: string,
): NodeJS.ProcessEnv {
  const raw = source ?? process.env;
  const base = route ? codexEnvironment(raw, route) : runtimeEnvironment(raw);
  const fixtures = fixtureEnvironment(source);
  return {
    ...base,
    ...fixtures,
    // Match subscription discovery and the confined catalog in this same process.
    // Only a configured directory crosses this boundary, never a sign-in value.
    ...(route?.account === 'chatgpt' && raw.CODEX_HOME?.trim() ? { CODEX_HOME: subscriptionProfile(raw).home } : {}),
    ...(process.versions.electron && binaryPath === process.execPath ? { ELECTRON_RUN_AS_NODE: '1' } : {}),
  };
}

export function computeCodexPoolKey(fields: CodexPoolKeyFields): string {
  const normCwd = process.platform === 'win32' ? fields.cwd.trim().toLowerCase() : fields.cwd.trim();
  const normVaultWriteRoot = fields.vaultWriteRoot
    ? (process.platform === 'win32' ? fields.vaultWriteRoot.trim().toLowerCase() : fields.vaultWriteRoot.trim())
    : '';
  const payload = {
    binaryId: fields.binaryId,
    confinementMode: fields.confinementMode,
    policy: fields.policy ?? '',
    sandbox: fields.sandbox,
    approvalPolicy: fields.approvalPolicy,
    network: fields.network,
    cwd: normCwd,
    allowedRootsHash: fields.allowedRootsHash,
    protectedRootsHash: fields.protectedRootsHash ?? '',
    readOnlySubfoldersHash: fields.readOnlySubfoldersHash ?? '',
    vaultWriteRoot: normVaultWriteRoot,
    toolsHash: fields.toolsHash ?? '',
    toolBridgeHash: fields.toolBridgeHash ?? '',
    mcpConfigHash: fields.mcpConfigHash,
    accountIdentity: fields.accountIdentity,
    model: fields.model,
    serviceTier: fields.serviceTier,
    envHash: fields.envHash ?? '',
    launchArgsHash: fields.launchArgsHash ?? '',
  };
  return createHash('sha256').update(JSON.stringify(payload)).digest('hex');
}

export class CodexRpcError extends Error {
  readonly code: number;
  readonly method: string;
  readonly reason?: 'no-saved-thread' | string;

  constructor(method: string, code: number, message: string) {
    super(`Codex RPC '${method}' failed (${code}): ${message}`);
    this.name = 'CodexRpcError';
    this.code = code;
    this.method = method;
    if (code === -32600 && /thread not loaded|no rollout found|not found/i.test(message)) {
      this.reason = 'no-saved-thread';
    }
  }
}

export const DEFAULT_UNCONFIRMED_LEASE_TIMEOUT_MS = 15_000;
export const DEFAULT_UNCONFIRMED_LEASE_RETRY_MS = 5_000;
export const DEFAULT_UNCONFIRMED_LEASE_MAX_RETRY_MS = 30_000;

export interface CodexPoolDiagnosticEvent {
  readonly kind: 'unconfirmed_lease_draining' | 'unconfirmed_lease_evicted' | 'unconfirmed_lease_force_failed';
  readonly poolKey: string;
  readonly pid: number;
  readonly leaseId: string;
  readonly reason: string;
  readonly exitConfirmed: boolean;
  readonly activeSiblingTurns?: number;
  readonly retryAttempt?: number;
  readonly retryDelayMs?: number;
}

export interface CodexRpcConnection {
  readonly pid: number;
  readonly poolKey: string;
  readonly jobKey?: string;
  request(method: string, params?: unknown, timeoutMs?: number, onWritten?: () => void): Promise<any>;
  notify(method: string, params?: unknown): Promise<void>;
  respond(id: string | number, result: unknown): Promise<void>;
  respondError(id: string | number, code: number, message: string): Promise<void>;
  onNotification(handler: (method: string, params: any) => void): () => void;
  onServerRequest(handler: (id: string | number, method: string, params: any) => void): () => void;
  onExit(handler: (info: { readonly code: number | null; readonly signal: string | null; readonly error?: string }) => void): () => void;
  isClosed(): boolean;
  hasConfirmedExit?(): boolean;
  /** Exact custody identity (`{ pid, createdAt, executable }`) of the live pooled server, or undefined if unverified/closed. */
  currentIdentity?(): OwnedProcessIdentity | undefined;
  /** Force-terminates the pooled server under custody (`runtimeJobs.force` + `ownedProcess.end`). */
  forceTerminate?(): Promise<void>;
  close(): Promise<void>;
}

type CheckedCodexConfig = { readonly binary?: ResolvedBinary; readonly route?: CodexAuthRoute };

export interface CodexTransportSpawnSpec {
  readonly poolKey: string;
  readonly fields: CodexPoolKeyFields;
  readonly launchArgs: readonly string[];
  readonly binary?: ResolvedBinary;
  readonly env?: NodeJS.ProcessEnv;
  readonly route?: CodexAuthRoute;
  readonly jobs?: RuntimeJobs;
  readonly providerBroker?: ProviderBrokerOptions;
}

export type CodexTransportFactory = (spec: CodexTransportSpawnSpec) => Promise<CodexRpcConnection> | CodexRpcConnection;

export type CodexSchemaValidator = (info: {
  readonly binaryId: string;
  readonly binary?: ResolvedBinary;
  readonly userAgent: unknown;
  readonly env?: NodeJS.ProcessEnv;
}) => Promise<{ readonly version: string; readonly gaps?: readonly ContractGap[] }>;

export interface CodexThreadRouteHandlers {
  readonly threadId: string;
  readonly getActiveTurnId: () => string | undefined;
  readonly onNotification: (method: string, params: any) => void;
  readonly onServerRequest: (id: string | number, method: string, params: any) => Promise<void> | void;
  readonly onTransportExit: (info: { readonly code: number | null; readonly signal: string | null; readonly error?: string }) => void;
}

/**
 * Default production stdio JSON-RPC connection over `codex ... app-server --listen stdio://`.
 * Runs under v1 `RuntimeJobs` / `ownedProcess` custody with an explicit allowlisted environment.
 * Never reads `~/.codex` credentials or invents a second `CODEX_HOME` (Rule 3).
 */
export function createStdioCodexConnection(spec: CodexTransportSpawnSpec): CodexRpcConnection {
  assertProcessScopeOpen();
  // Fail closed (2026-12-10): no bare `codex` from PATH when no binary was resolved; spawnArgs refuses this one.
  const binary: ResolvedBinary = spec.binary ?? missingBinary('codex', 'Codex', 'codexBinary');
  const sp = spawnArgs(binary, [...spec.launchArgs, 'app-server', '--listen', 'stdio://']);
  const childEnv = buildCodexPoolEnvironment(spec.env, spec.route, sp.file);
  const jobKey = `codex-pool:${spec.poolKey.slice(0, 16)}:${randomUUID().slice(0, 8)}`;
  const executable = (() => { try { return fs.realpathSync.native(sp.file); } catch { return sp.file; } })();
  const jobs = spec.jobs ?? resolveProviderRuntimeJobs(spec.providerBroker);

  // LIVE-ASSUMPTION (LIVE-CHECK-1-CODEX): `codex app-server --listen stdio://` multiplexes multiple
  // concurrent threads over a single newline-delimited JSON-RPC 2.0 stdio transport and scopes
  // `turn/interrupt` strictly to `{ threadId, turnId }` without affecting sibling threads.
  const child: ChildProcess = spawnRuntime('codex', sp, { cwd: spec.fields.cwd, env: childEnv }, { key: jobKey, executable }, jobs);
  const owner = ownedProcess(
    child,
    undefined,
    undefined,
    !sp.shell && process.platform === 'win32' ? { jobs, key: jobKey, executable } : undefined,
  );
  void owner.own().then(() => owner.identify(() => undefined)).catch(() => undefined);

  let nextId = 1;
  let closed = false;
  let exitConfirmed = false;
  const pending = new Map<number, {
    readonly method: string;
    readonly resolve: (value: any) => void;
    readonly reject: (err: Error) => void;
    readonly timer?: NodeJS.Timeout;
  }>();
  const notifHandlers = new Set<(method: string, params: any) => void>();
  const reqHandlers = new Set<(id: string | number, method: string, params: any) => void>();
  const exitHandlers = new Set<(info: { readonly code: number | null; readonly signal: string | null; readonly error?: string }) => void>();
  let exitNotified = false;
  const emitTransportExit = (info: { readonly code: number | null; readonly signal: string | null; readonly error?: string }) => {
    if (exitNotified) return;
    exitNotified = true;
    closed = true;
    for (const [id, entry] of pending) {
      if (entry.timer) clearTimeout(entry.timer);
      entry.reject(
        info.error
          ? Object.assign(new Error(info.error), { code: 'BROKER_EXITED' })
          : new Error(`Codex app-server exited (code=${String(info.code)}, signal=${String(info.signal)}) while awaiting '${entry.method}'.`),
      );
      pending.delete(id);
    }
    for (const h of [...exitHandlers]) h(info);
  };
  const unsubBrokerCrash = isProviderBrokerJobs(jobs)
    ? jobs.subscribeBrokerCrash(jobKey, (reason) => {
        emitTransportExit({ code: null, signal: null, error: reason });
      })
    : undefined;

  const writeLine = (msg: Record<string, unknown>, onWritten?: () => void): Promise<void> => new Promise((resolve, reject) => {
    if (closed || !child.stdin || child.stdin.destroyed) {
      reject(new Error('Codex app-server stdio transport is closed.'));
      return;
    }
    onWritten?.();
    child.stdin.write(`${JSON.stringify(msg)}\n`, 'utf8', (err) => {
      if (err) reject(err);
      else resolve();
    });
  });

  if (child.stdout) {
    const rl = readline.createInterface({ input: child.stdout, crlfDelay: Infinity });
    rl.on('line', (line) => {
      const trimmed = line.trim();
      if (!trimmed) return;
      let msg: any;
      try { msg = JSON.parse(trimmed); } catch { return; }
      if (msg.id !== undefined && (msg.result !== undefined || msg.error !== undefined)) {
        const entry = pending.get(Number(msg.id));
        if (!entry) return;
        pending.delete(Number(msg.id));
        if (entry.timer) clearTimeout(entry.timer);
        if (msg.error) {
          entry.reject(new CodexRpcError(entry.method, Number(msg.error.code ?? -32000), String(msg.error.message ?? 'RPC error')));
        } else {
          entry.resolve(msg.result);
        }
      } else if (typeof msg.method === 'string' && msg.id !== undefined) {
        for (const h of [...reqHandlers]) h(msg.id, msg.method, msg.params ?? {});
      } else if (typeof msg.method === 'string') {
        for (const h of [...notifHandlers]) h(msg.method, msg.params ?? {});
      }
    });
  }

  child.stderr?.resume();

  child.on('exit', (code, signal) => {
    unsubBrokerCrash?.();
    exitConfirmed = true;
    emitTransportExit({ code, signal });
  });

  return {
    pid: child.pid ?? -1,
    poolKey: spec.poolKey,
    jobKey,
    async request(method: string, params?: unknown, timeoutMs = 30_000, onWritten?: () => void): Promise<any> {
      const id = nextId++;
      return new Promise((resolve, reject) => {
        const timer = timeoutMs > 0
          ? setTimeout(() => {
            if (pending.delete(id)) {
              reject(new Error(`Codex RPC '${method}' timed out after ${timeoutMs} ms.`));
            }
          }, timeoutMs)
          : undefined;
        pending.set(id, { method, resolve, reject, timer });
        void writeLine({ jsonrpc: '2.0', id, method, params: params ?? {} }, onWritten).catch((err) => {
          if (pending.delete(id)) {
            if (timer) clearTimeout(timer);
            reject(err instanceof Error ? err : new Error(String(err)));
          }
        });
      });
    },
    async notify(method: string, params?: unknown): Promise<void> {
      await writeLine({ jsonrpc: '2.0', method, params: params ?? {} });
    },
    async respond(id: string | number, result: unknown): Promise<void> {
      await writeLine({ jsonrpc: '2.0', id, result });
    },
    async respondError(id: string | number, code: number, message: string): Promise<void> {
      await writeLine({ jsonrpc: '2.0', id, error: { code, message } });
    },
    onNotification(handler) {
      notifHandlers.add(handler);
      return () => { notifHandlers.delete(handler); };
    },
    onServerRequest(handler) {
      reqHandlers.add(handler);
      return () => { reqHandlers.delete(handler); };
    },
    onExit(handler) {
      exitHandlers.add(handler);
      return () => { exitHandlers.delete(handler); };
    },
    isClosed: () => closed,
    hasConfirmedExit: () => exitConfirmed || owner.isClosed(),
    currentIdentity: () => (closed || exitConfirmed || owner.isClosed() ? undefined : owner.currentIdentity()),
    async forceTerminate(): Promise<void> {
      unsubBrokerCrash?.();
      if (closed && exitConfirmed) return;
      closed = true;
      try { child.stdin?.end(); } catch { /* closing */ }
      try { jobs.force(jobKey); } catch { /* no broker job attached */ }
      const brokerBacked = isProviderBrokerJobs(jobs) && jobs.isRustOwned(jobKey);
      try {
        await owner.end();
        const liveSurvivors = brokerBacked ? (owner.tree()?.atExit?.live ?? 0) : 0;
        exitConfirmed = owner.isClosed() && liveSurvivors === 0;
      } catch {
        if (brokerBacked) {
          exitConfirmed = false;
          return;
        }
        try {
          await owner.close();
          exitConfirmed = owner.isClosed();
        } catch {
          try { child.kill(); } catch { /* closing */ }
        }
      }
    },
    async close(): Promise<void> {
      unsubBrokerCrash?.();
      if (closed && exitConfirmed) return;
      closed = true;
      try { child.stdin?.end(); } catch { /* closing */ }
      const brokerBacked = isProviderBrokerJobs(jobs) && jobs.isRustOwned(jobKey);
      if (brokerBacked) {
        try {
          await owner.close();
          const liveSurvivors = owner.tree()?.atExit?.live ?? 0;
          if (owner.isClosed() && liveSurvivors === 0) {
            exitConfirmed = true;
            return;
          }
        } catch {
          /* escalate to broker job force-end below */
        }
        try { jobs.force(jobKey); } catch { /* no broker job attached */ }
        try {
          await owner.end();
          const liveSurvivors = owner.tree()?.atExit?.live ?? 0;
          exitConfirmed = owner.isClosed() && liveSurvivors === 0;
        } catch {
          exitConfirmed = false;
        }
        return;
      }
      try {
        await owner.close();
        exitConfirmed = owner.isClosed();
      } catch {
        try {
          await owner.end();
          exitConfirmed = owner.isClosed();
        } catch {
          try { child.kill(); } catch { /* closing */ }
        }
      }
    },
  };
}

export interface PooledCodexServer {
  readonly poolKey: string;
  readonly fields: CodexPoolKeyFields;
  readonly pid: number;
  readonly reportedVersion: string;
  readonly rpc: CodexRpcConnection;
  readonly createdAt: string;
  registerThreadRoute(route: CodexThreadRouteHandlers): () => void;
  /** Sends `turn/interrupt` scoped strictly to `{ threadId, turnId }` — NEVER closes or disturbs sibling chats. */
  interruptTurn(threadId: string, turnId: string): Promise<void>;
  isDraining(): boolean;
  hasUnconfirmedLeases(): boolean;
  isClosed(): boolean;
}

class CodexPoolEntryImpl implements PooledCodexServer {
  readonly poolKey: string;
  readonly fields: CodexPoolKeyFields;
  readonly rpc: CodexRpcConnection;
  readonly createdAt = new Date().toISOString();
  reportedVersion = 'unknown';

  readonly leases = new Set<string>();
  readonly unconfirmedLeases = new Set<string>();
  readonly expiredUnconfirmedLeases = new Set<string>();
  drainingForEviction = false;
  private readonly activeTurns = new Map<string, Set<string>>();
  private readonly leaseReleaseMarks = new Map<string, () => void>();
  private readonly unconfirmedTimers = new Map<string, NodeJS.Timeout>();
  private readonly unconfirmedCallbacks = new Map<string, {
    readonly reason: string;
    readonly markReleased: () => void;
    readonly onEvicted?: (info: CodexPoolDiagnosticEvent) => void;
    readonly onForceFailed?: (info: CodexPoolDiagnosticEvent) => void;
  }>();
  private retryTimer?: NodeJS.Timeout;
  private retryAttempts = 0;
  private pendingEviction?: {
    readonly evictFromPool: () => void;
    readonly emitDiagnostic?: (event: CodexPoolDiagnosticEvent) => void;
    readonly retryMs: number;
    readonly maxRetryMs: number;
  };
  private forcingUnconfirmed = false;
  private disposed = false;
  private readonly routes = new Map<string, CodexThreadRouteHandlers>();
  private readonly subagentParents = new Map<string, string>();
  private unsubNotif?: () => void;
  private unsubReq?: () => void;
  private unsubExit?: () => void;
  private idleTimer?: NodeJS.Timeout;

  constructor(
    poolKey: string,
    fields: CodexPoolKeyFields,
    rpc: CodexRpcConnection,
    private readonly onExited: () => void,
    private readonly jobs: RuntimeJobs = runtimeJobs,
  ) {
    this.poolKey = poolKey;
    this.fields = fields;
    this.rpc = rpc;

    this.unsubNotif = rpc.onNotification((method, params) => this.dispatchNotification(method, params));
    this.unsubReq = rpc.onServerRequest((id, method, params) => void this.dispatchServerRequest(id, method, params));
    this.unsubExit = rpc.onExit((info) => {
      this.clearAllUnconfirmedTimers();
      for (const route of [...this.routes.values()]) {
        route.onTransportExit(info);
      }
      if (!this.forcingUnconfirmed) {
        for (const mark of this.leaseReleaseMarks.values()) mark();
        this.leaseReleaseMarks.clear();
        for (const cb of this.unconfirmedCallbacks.values()) cb.markReleased();
        this.unconfirmedCallbacks.clear();
      }
      this.leases.clear();
      this.unconfirmedLeases.clear();
      this.expiredUnconfirmedLeases.clear();
      this.activeTurns.clear();
      this.drainingForEviction = false;
      this.pendingEviction = undefined;
      this.retryAttempts = 0;
      this.onExited();
    });
  }

  get pid(): number {
    return this.rpc.pid;
  }

  isClosed(): boolean {
    return this.rpc.isClosed();
  }

  isDraining(): boolean {
    return this.drainingForEviction;
  }

  hasUnconfirmedLeases(): boolean {
    return this.unconfirmedLeases.size > 0;
  }

  registerLease(leaseId: string, markReleased: () => void): void {
    this.leaseReleaseMarks.set(leaseId, markReleased);
  }

  activeHealthyTurnCount(): number {
    let count = 0;
    for (const [leaseId, turns] of this.activeTurns) {
      if (this.unconfirmedLeases.has(leaseId)) continue;
      count += turns.size;
    }
    return count;
  }

  beginTurn(leaseId: string, turnToken: string): () => void {
    if (!this.leases.has(leaseId)) return () => undefined;
    let set = this.activeTurns.get(leaseId);
    if (!set) {
      set = new Set<string>();
      this.activeTurns.set(leaseId, set);
    }
    set.add(turnToken);
    let ended = false;
    return () => {
      if (ended) return;
      ended = true;
      this.endTurn(leaseId, turnToken);
    };
  }

  endTurn(leaseId: string, turnToken: string): void {
    const set = this.activeTurns.get(leaseId);
    if (!set) return;
    set.delete(turnToken);
    if (set.size === 0) {
      this.activeTurns.delete(leaseId);
    }
    this.maybeTriggerDeferredEviction();
  }

  releaseLease(leaseId: string): void {
    this.activeTurns.delete(leaseId);
    this.leaseReleaseMarks.delete(leaseId);
    this.leases.delete(leaseId);
    this.unconfirmedLeases.delete(leaseId);
    this.clearUnconfirmedTimer(leaseId);
    this.maybeTriggerDeferredEviction();
  }

  clearRetryTimer(): void {
    if (this.retryTimer) {
      clearTimeout(this.retryTimer);
      this.retryTimer = undefined;
    }
  }

  clearUnconfirmedTimer(leaseId: string): void {
    const timer = this.unconfirmedTimers.get(leaseId);
    if (timer) {
      clearTimeout(timer);
      this.unconfirmedTimers.delete(leaseId);
    }
    this.unconfirmedCallbacks.delete(leaseId);
    this.expiredUnconfirmedLeases.delete(leaseId);
    if (this.expiredUnconfirmedLeases.size === 0) {
      this.drainingForEviction = false;
      this.pendingEviction = undefined;
      this.retryAttempts = 0;
      this.clearRetryTimer();
    }
  }

  clearAllUnconfirmedTimers(): void {
    for (const timer of this.unconfirmedTimers.values()) {
      clearTimeout(timer);
    }
    this.unconfirmedTimers.clear();
    this.clearRetryTimer();
  }

  scheduleUnconfirmedEviction(
    leaseId: string,
    timeoutMs: number,
    meta: {
      readonly reason: string;
      readonly markReleased: () => void;
      readonly onEvicted?: (info: CodexPoolDiagnosticEvent) => void;
      readonly onForceFailed?: (info: CodexPoolDiagnosticEvent) => void;
    },
    onTimeout: (leaseId: string) => Promise<void>,
  ): void {
    this.clearUnconfirmedTimer(leaseId);
    this.unconfirmedCallbacks.set(leaseId, meta);
    if (!Number.isFinite(timeoutMs) || timeoutMs < 0) return;
    const timer = setTimeout(() => {
      this.unconfirmedTimers.delete(leaseId);
      void onTimeout(leaseId).catch(() => undefined);
    }, timeoutMs);
    timer.unref?.();
    this.unconfirmedTimers.set(leaseId, timer);
  }

  async onUnconfirmedGraceExpired(
    triggerLeaseId: string,
    evictFromPool: () => void,
    emitDiagnostic: ((event: CodexPoolDiagnosticEvent) => void) | undefined,
    retryOpts: { readonly retryMs: number; readonly maxRetryMs: number },
  ): Promise<void> {
    if (this.disposed || !this.unconfirmedLeases.has(triggerLeaseId)) return;
    this.expiredUnconfirmedLeases.add(triggerLeaseId);
    this.pendingEviction = {
      evictFromPool,
      emitDiagnostic,
      retryMs: retryOpts.retryMs,
      maxRetryMs: retryOpts.maxRetryMs,
    };
    const wasDraining = this.drainingForEviction;
    this.drainingForEviction = true;

    // D2: Never force-end the pooled server while another healthy sibling conversation has an active turn running!
    const siblingTurns = this.activeHealthyTurnCount();
    if (siblingTurns > 0) {
      if (!wasDraining) {
        const triggerReason = this.unconfirmedCallbacks.get(triggerLeaseId)?.reason
          ?? 'Unconfirmed lease grace window expired without turn completion or server exit.';
        emitDiagnostic?.({
          kind: 'unconfirmed_lease_draining',
          poolKey: this.poolKey,
          pid: this.rpc.pid,
          leaseId: triggerLeaseId,
          reason: `${triggerReason} (deferring forced end until ${siblingTurns} active sibling turn(s) finish)`,
          exitConfirmed: false,
          activeSiblingTurns: siblingTurns,
        });
      }
      return;
    }

    await this.forceEvictUnconfirmed(triggerLeaseId, evictFromPool, emitDiagnostic, retryOpts);
  }

  maybeTriggerDeferredEviction(): void {
    if (this.disposed || !this.drainingForEviction || this.forcingUnconfirmed || !this.pendingEviction) return;
    if (this.expiredUnconfirmedLeases.size === 0 || this.unconfirmedLeases.size === 0) {
      this.drainingForEviction = false;
      this.pendingEviction = undefined;
      this.retryAttempts = 0;
      this.clearRetryTimer();
      return;
    }
    if (this.activeHealthyTurnCount() > 0) return;
    const triggerLeaseId = [...this.expiredUnconfirmedLeases].find((id) => this.unconfirmedLeases.has(id));
    if (!triggerLeaseId) {
      this.expiredUnconfirmedLeases.clear();
      this.drainingForEviction = false;
      this.pendingEviction = undefined;
      this.retryAttempts = 0;
      this.clearRetryTimer();
      return;
    }
    const { evictFromPool, emitDiagnostic, retryMs, maxRetryMs } = this.pendingEviction;
    this.clearRetryTimer();
    void this.forceEvictUnconfirmed(triggerLeaseId, evictFromPool, emitDiagnostic, { retryMs, maxRetryMs })
      .catch(() => undefined);
  }

  async forceEvictUnconfirmed(
    triggerLeaseId: string,
    evictFromPool: () => void,
    emitDiagnostic?: (event: CodexPoolDiagnosticEvent) => void,
    retryOpts?: { readonly retryMs: number; readonly maxRetryMs: number },
  ): Promise<boolean> {
    if (this.disposed || this.forcingUnconfirmed || !this.unconfirmedLeases.has(triggerLeaseId)) return false;
    // D2: Defense-in-depth — hold forced termination if any healthy sibling turn is still active.
    if (this.activeHealthyTurnCount() > 0) {
      this.expiredUnconfirmedLeases.add(triggerLeaseId);
      this.drainingForEviction = true;
      if (retryOpts) {
        this.pendingEviction = {
          evictFromPool,
          emitDiagnostic,
          retryMs: retryOpts.retryMs,
          maxRetryMs: retryOpts.maxRetryMs,
        };
      }
      return false;
    }
    this.clearRetryTimer();
    this.forcingUnconfirmed = true;
    const pid = this.rpc.pid;
    const snapshot = [...this.unconfirmedCallbacks.entries()];
    const triggerReason = this.unconfirmedCallbacks.get(triggerLeaseId)?.reason
      ?? 'Unconfirmed lease grace window expired without turn completion or server exit.';
    let exitConfirmed = this.rpc.hasConfirmedExit
      ? Boolean(this.rpc.hasConfirmedExit())
      : this.rpc.isClosed();
    try {
      if (!exitConfirmed) {
        if (this.rpc.jobKey) {
          try { this.jobs.force(this.rpc.jobKey); } catch { /* no broker job attached */ }
        }
        if (this.rpc.forceTerminate) {
          await this.rpc.forceTerminate();
        } else {
          await this.rpc.close();
        }
        exitConfirmed = this.rpc.hasConfirmedExit
          ? Boolean(this.rpc.hasConfirmedExit())
          : this.rpc.isClosed();
      }
    } catch {
      exitConfirmed = this.rpc.hasConfirmedExit
        ? Boolean(this.rpc.hasConfirmedExit())
        : this.rpc.isClosed();
    } finally {
      this.forcingUnconfirmed = false;
    }

    if (!exitConfirmed) {
      // NEVER silently clear the lease while the old server is still alive and unkilled!
      // D3: Schedule a bounded backoff retry instead of leaving the pool key stuck until app restart.
      this.expiredUnconfirmedLeases.add(triggerLeaseId);
      this.drainingForEviction = true;
      const canRetry = !this.disposed
        && retryOpts !== undefined
        && Number.isFinite(retryOpts.retryMs)
        && retryOpts.retryMs >= 0;
      let retryAttempt: number | undefined;
      let retryDelayMs: number | undefined;
      if (canRetry && retryOpts) {
        this.pendingEviction = {
          evictFromPool,
          emitDiagnostic,
          retryMs: retryOpts.retryMs,
          maxRetryMs: retryOpts.maxRetryMs,
        };
        this.retryAttempts += 1;
        retryAttempt = this.retryAttempts;
        const ceiling = Math.max(retryOpts.retryMs, retryOpts.maxRetryMs);
        retryDelayMs = Math.min(ceiling, retryOpts.retryMs * (2 ** Math.min(retryAttempt - 1, 10)));
      }
      const failEvent: CodexPoolDiagnosticEvent = {
        kind: 'unconfirmed_lease_force_failed',
        poolKey: this.poolKey,
        pid,
        leaseId: triggerLeaseId,
        reason: `${triggerReason} (custody termination did not confirm server exit; lease kept held${retryDelayMs !== undefined ? `, retrying in ${retryDelayMs} ms` : ''})`,
        exitConfirmed: false,
        ...(retryAttempt !== undefined ? { retryAttempt } : {}),
        ...(retryDelayMs !== undefined ? { retryDelayMs } : {}),
      };
      emitDiagnostic?.(failEvent);
      for (const [id, cb] of snapshot) {
        cb.onForceFailed?.({ ...failEvent, leaseId: id });
      }
      if (retryDelayMs !== undefined && !this.disposed && this.unconfirmedLeases.size > 0 && this.expiredUnconfirmedLeases.size > 0) {
        this.clearRetryTimer();
        this.retryTimer = setTimeout(() => {
          this.retryTimer = undefined;
          this.maybeTriggerDeferredEviction();
        }, retryDelayMs);
        this.retryTimer.unref?.();
      }
      return false;
    }

    // Termination/exit evidenced: release all leases & evict this retired pool entry.
    const allReleaseMarks = [...this.leaseReleaseMarks.values()];
    this.clearIdleTimer();
    this.clearAllUnconfirmedTimers();
    this.unsubNotif?.();
    this.unsubReq?.();
    this.unsubExit?.();
    this.routes.clear();
    this.leases.clear();
    this.unconfirmedLeases.clear();
    this.expiredUnconfirmedLeases.clear();
    this.activeTurns.clear();
    this.unconfirmedCallbacks.clear();
    this.leaseReleaseMarks.clear();
    this.drainingForEviction = false;
    this.pendingEviction = undefined;
    this.retryAttempts = 0;
    evictFromPool();

    const evictEvent: CodexPoolDiagnosticEvent = {
      kind: 'unconfirmed_lease_evicted',
      poolKey: this.poolKey,
      pid,
      leaseId: triggerLeaseId,
      reason: triggerReason,
      exitConfirmed: true,
    };
    emitDiagnostic?.(evictEvent);
    for (const mark of allReleaseMarks) mark();
    for (const [id, cb] of snapshot) {
      cb.markReleased();
      cb.onEvicted?.({ ...evictEvent, leaseId: id, reason: cb.reason });
    }
    return true;
  }

  clearIdleTimer(): void {
    if (this.idleTimer) {
      clearTimeout(this.idleTimer);
      this.idleTimer = undefined;
    }
  }

  scheduleIdleEviction(idleTtlMs: number, evict: () => void): void {
    this.clearIdleTimer();
    if (this.leases.size > 0 || this.routes.size > 0 || idleTtlMs <= 0) return;
    this.idleTimer = setTimeout(() => {
      if (this.leases.size === 0 && this.routes.size === 0) {
        evict();
      }
    }, idleTtlMs);
    this.idleTimer.unref?.();
  }

  registerThreadRoute(route: CodexThreadRouteHandlers): () => void {
    this.clearIdleTimer();
    this.routes.set(route.threadId, route);
    return () => {
      if (this.routes.get(route.threadId) === route) {
        this.routes.delete(route.threadId);
      }
    };
  }

  async interruptTurn(threadId: string, turnId: string): Promise<void> {
    if (this.rpc.isClosed()) {
      throw new Error(`Pooled Codex server (${this.poolKey.slice(0, 8)}) is already closed.`);
    }
    await this.rpc.request('turn/interrupt', { threadId, turnId });
  }

  private dispatchNotification(method: string, params: any): void {
    // Track subagent parent relationships (Fix X9) so subagent activity routes cleanly while refusing subagent requests.
    if (method === 'thread/started' && typeof params?.thread?.id === 'string' && typeof params?.thread?.parentThreadId === 'string') {
      if (this.subagentParents.size < 500) {
        this.subagentParents.set(params.thread.id, params.thread.parentThreadId);
      }
    }

    const threadId = typeof params?.threadId === 'string'
      ? params.threadId
      : typeof params?.thread?.id === 'string'
        ? params.thread.id
        : undefined;

    if (threadId) {
      const direct = this.routes.get(threadId);
      if (direct) {
        direct.onNotification(method, params);
        return;
      }
      const parent = this.subagentParents.get(threadId);
      if (parent && this.routes.has(parent)) {
        this.routes.get(parent)!.onNotification(method, params);
        return;
      }
    }

    // Match by turnId if threadId omitted on a turn-level notification (e.g. item/agentMessage/delta).
    const turnId = typeof params?.turnId === 'string'
      ? params.turnId
      : typeof params?.turn?.id === 'string'
        ? params.turn.id
        : undefined;
    if (turnId) {
      for (const route of this.routes.values()) {
        if (route.getActiveTurnId() === turnId) {
          route.onNotification(method, params);
          return;
        }
      }
    }

    // Broadcast pool-wide notifications (e.g. mcpServer/startupStatus/updated, warning, error) to active routes.
    if (
      method === 'mcpServer/startupStatus/updated'
      || method === 'warning'
      || method === 'configWarning'
      || method === 'account/rateLimits/updated'
      || method === 'model/rerouted'
      || method === 'error'
    ) {
      for (const route of this.routes.values()) {
        route.onNotification(method, params);
      }
    }
  }

  private async dispatchServerRequest(id: string | number, method: string, params: any): Promise<void> {
    const threadId = typeof params?.threadId === 'string' ? params.threadId : undefined;
    const turnId = typeof params?.turnId === 'string' ? params.turnId : undefined;

    // Fix X9: refuse any approval/request originating from a foreign or subagent thread not bound to an active turn!
    if (!threadId || !this.routes.has(threadId)) {
      await this.rpc.respondError(
        id,
        -32003,
        `Refused server request '${method}': thread '${String(threadId ?? 'none')}' is not bound to an active Lattice Aspect conversation.`,
      ).catch(() => undefined);
      return;
    }

    const route = this.routes.get(threadId)!;
    const activeTurnId = route.getActiveTurnId();
    // Elicitation requests may have nullable turnId; all other requests must match the active turnId when present.
    if (method !== 'mcpServer/elicitation/request' && activeTurnId && turnId && turnId !== activeTurnId) {
      await this.rpc.respondError(
        id,
        -32003,
        `Refused server request '${method}': turnId '${turnId}' does not match active turn '${activeTurnId}'.`,
      ).catch(() => undefined);
      return;
    }

    try {
      await route.onServerRequest(id, method, params);
    } catch (err) {
      await this.rpc.respondError(id, -32000, err instanceof Error ? err.message : String(err)).catch(() => undefined);
    }
  }

  async close(): Promise<void> {
    this.disposed = true;
    this.clearIdleTimer();
    this.clearAllUnconfirmedTimers();
    this.drainingForEviction = false;
    this.pendingEviction = undefined;
    this.retryAttempts = 0;
    this.expiredUnconfirmedLeases.clear();
    this.activeTurns.clear();
    this.leaseReleaseMarks.clear();
    this.unconfirmedCallbacks.clear();
    this.unsubNotif?.();
    this.unsubReq?.();
    this.unsubExit?.();
    this.routes.clear();
    await this.rpc.close();
  }
}

export interface CodexServerPoolOptions {
  readonly transportFactory?: CodexTransportFactory;
  readonly schemaValidator?: CodexSchemaValidator;
  readonly idleTtlMs?: number;
  /** Bounded grace window before force-ending and evicting a server held by an unconfirmed lease (default 15_000 ms). */
  readonly unconfirmedLeaseTimeoutMs?: number;
  /** Initial retry delay after a failed forced termination (`unconfirmed_lease_force_failed`, default 5_000 ms). */
  readonly unconfirmedLeaseRetryMs?: number;
  /** Upper bound for exponential backoff retries after failed forced termination (default 30_000 ms). */
  readonly unconfirmedLeaseMaxRetryMs?: number;
  /** Structured diagnostic callback emitted on unconfirmed lease draining, eviction, or force-termination failure. */
  readonly onDiagnostic?: (event: CodexPoolDiagnosticEvent) => void;
  readonly maxPools?: number;
  readonly binary?: ResolvedBinary;
  readonly env?: NodeJS.ProcessEnv;
  readonly route?: CodexAuthRoute;
  /** Optional dynamic config reader invoked whenever a pool entry is spawned so config.json changes apply without restarting. */
  readonly resolveConfig?: () => { readonly binary?: ResolvedBinary; readonly route?: CodexAuthRoute };
  /** Optional async config reader awaited before spawning a pool entry so cold binary caches warm off the service thread. */
  readonly resolveConfigAsync?: () => Promise<{ readonly binary?: ResolvedBinary; readonly route?: CodexAuthRoute }>;
  /** Opt-in Rust Win32 broker options (`LATTICE_NATIVE_PROVIDER_BROKER`, OFF by default in both v1 and v2). */
  readonly providerBroker?: ProviderBrokerOptions;
}

export interface MarkUnconfirmedOptions {
  readonly reason?: string;
  readonly timeoutMs?: number;
  readonly onEvicted?: (info: CodexPoolDiagnosticEvent) => void;
  readonly onForceFailed?: (info: CodexPoolDiagnosticEvent) => void;
}

export interface CodexPoolLease {
  readonly leaseId: string;
  readonly server: PooledCodexServer;
  /** Registers an active healthy turn on this lease so sibling forced eviction waits until the turn ends. Returns an idempotent end callback. */
  beginTurn(turnId?: string): () => void;
  /** Marks this lease as held for an unconfirmed closing turn: blocks reuse during grace window, then force-ends under custody & evicts on timeout once healthy siblings finish. */
  markUnconfirmed(opts?: MarkUnconfirmedOptions): void;
  isReleased(): boolean;
  release(): void;
}

export class CodexServerPool {
  private readonly entries = new Map<string, CodexPoolEntryImpl>();
  private readonly starting = new Map<string, Promise<CodexPoolEntryImpl>>();
  private readonly validatedSchemas = new Map<string, string>();
  private readonly idleTtlMs: number;
  private readonly unconfirmedLeaseTimeoutMs: number;
  private readonly unconfirmedLeaseRetryMs: number;
  private readonly unconfirmedLeaseMaxRetryMs: number;
  private readonly maxPools: number;

  constructor(private readonly options: CodexServerPoolOptions = {}) {
    this.idleTtlMs = options.idleTtlMs ?? 5 * 60_000;
    this.unconfirmedLeaseTimeoutMs = options.unconfirmedLeaseTimeoutMs ?? DEFAULT_UNCONFIRMED_LEASE_TIMEOUT_MS;
    this.unconfirmedLeaseRetryMs = options.unconfirmedLeaseRetryMs ?? DEFAULT_UNCONFIRMED_LEASE_RETRY_MS;
    this.unconfirmedLeaseMaxRetryMs = options.unconfirmedLeaseMaxRetryMs ?? DEFAULT_UNCONFIRMED_LEASE_MAX_RETRY_MS;
    this.maxPools = Math.max(1, options.maxPools ?? 16);
  }

  activePoolCount(): number {
    return this.entries.size;
  }

  inspectPools(): ReadonlyArray<{
    readonly poolKey: string;
    readonly pid: number;
    readonly confinementMode: ConfinementMode;
    readonly leases: number;
    readonly unconfirmedLeases: number;
    readonly drainingForEviction: boolean;
    readonly activeHealthyTurns: number;
  }> {
    return [...this.entries.values()].map((e) => ({
      poolKey: e.poolKey,
      pid: e.pid,
      confinementMode: e.fields.confinementMode,
      leases: e.leases.size,
      unconfirmedLeases: e.unconfirmedLeases.size,
      drainingForEviction: e.drainingForEviction,
      activeHealthyTurns: e.activeHealthyTurnCount(),
    }));
  }

  async acquire(fields: CodexPoolKeyFields, launchArgs: readonly string[], checked?: CheckedCodexConfig): Promise<CodexPoolLease> {
    const poolKey = computeCodexPoolKey(fields);
    const entry = await this.getOrCreateEntry(poolKey, fields, launchArgs, checked);
    const leaseId = randomUUID();
    let released = false;
    const markReleased = () => { released = true; };
    entry.clearIdleTimer();
    entry.leases.add(leaseId);
    entry.registerLease(leaseId, markReleased);
    return {
      leaseId,
      server: entry,
      beginTurn: (turnId?: string) => (released ? () => undefined : entry.beginTurn(leaseId, turnId ?? randomUUID())),
      markUnconfirmed: (opts?: MarkUnconfirmedOptions) => {
        if (released) return;
        entry.leases.add(leaseId);
        entry.unconfirmedLeases.add(leaseId);
        entry.clearIdleTimer();
        const graceMs = opts?.timeoutMs ?? this.unconfirmedLeaseTimeoutMs;
        entry.scheduleUnconfirmedEviction(
          leaseId,
          graceMs,
          {
            reason: opts?.reason ?? 'Unconfirmed lease grace window expired without turn completion or server exit.',
            markReleased,
            onEvicted: opts?.onEvicted,
            onForceFailed: opts?.onForceFailed,
          },
          async (triggerId) => {
            await entry.onUnconfirmedGraceExpired(
              triggerId,
              () => {
                if (this.entries.get(poolKey) === entry) {
                  this.entries.delete(poolKey);
                }
              },
              this.options.onDiagnostic,
              {
                retryMs: this.unconfirmedLeaseRetryMs,
                maxRetryMs: this.unconfirmedLeaseMaxRetryMs,
              },
            );
          },
        );
        // If another lease already expired its grace window and this was the last healthy sibling, evict now.
        entry.maybeTriggerDeferredEviction();
      },
      isReleased: () => released,
      release: () => {
        if (released) return;
        released = true;
        entry.releaseLease(leaseId);
        if (!entry.drainingForEviction) {
          entry.scheduleIdleEviction(this.idleTtlMs, () => {
            if (this.entries.get(poolKey) === entry && !entry.drainingForEviction) {
              this.entries.delete(poolKey);
              void entry.close().catch(() => undefined);
            }
          });
        }
      },
    };
  }

  /**
   * Starts & initializes a pooled `codex app-server` WITHOUT calling `thread/start`.
   */
  async prewarm(fields: CodexPoolKeyFields, launchArgs: readonly string[], checked?: CheckedCodexConfig): Promise<{ readonly poolKey: string; readonly pid: number; dispose(): Promise<void> }> {
    const poolKey = computeCodexPoolKey(fields);
    const entry = await this.getOrCreateEntry(poolKey, fields, launchArgs, checked);
    return {
      poolKey,
      pid: entry.pid,
      dispose: async () => {
        if (entry.leases.size === 0 && this.entries.get(poolKey) === entry) {
          this.entries.delete(poolKey);
          await entry.close().catch(() => undefined);
        }
      },
    };
  }

  private async getOrCreateEntry(
    poolKey: string,
    fields: CodexPoolKeyFields,
    launchArgs: readonly string[],
    checked?: CheckedCodexConfig,
  ): Promise<CodexPoolEntryImpl> {
    const existing = this.entries.get(poolKey);
    if (existing) {
      if (existing.unconfirmedLeases.size > 0 || existing.drainingForEviction) {
        const confirmedExit = existing.rpc.hasConfirmedExit
          ? Boolean(existing.rpc.hasConfirmedExit())
          : existing.isClosed();
        if (!confirmedExit) {
          const detail = existing.drainingForEviction
            ? `draining for eviction (${existing.activeHealthyTurnCount()} active sibling turn(s))`
            : 'refusing reuse until turn completion, process exit, or bounded custody eviction is evidenced';
          throw Object.assign(
            new Error(`Codex pool '${poolKey.slice(0, 8)}' has ${existing.unconfirmedLeases.size} unconfirmed active lease(s); ${detail}.`),
            { code: 'POOL_LEASE_UNCONFIRMED', poolKey, draining: existing.drainingForEviction },
          );
        }
        this.entries.delete(poolKey);
      } else if (!existing.isClosed()) {
        return existing;
      } else {
        this.entries.delete(poolKey);
      }
    }

    const inflight = this.starting.get(poolKey);
    if (inflight) return inflight;

    // Enforce maxPools strictly (even when all leases are held, counting both active and in-flight starts).
    const idleToEvict: CodexPoolEntryImpl[] = [];
    while (this.entries.size + this.starting.size >= this.maxPools) {
      const idle = [...this.entries.values()].find((e) => e.leases.size === 0 && !e.drainingForEviction);
      if (!idle) {
        throw Object.assign(
          new Error(`Codex server pool cap (${this.maxPools}) reached with all pools actively leased; refusing to spawn beyond cap.`),
          { code: 'POOL_CAPACITY_EXCEEDED' },
        );
      }
      this.entries.delete(idle.poolKey);
      idleToEvict.push(idle);
    }

    const promise = (async () => {
      for (const idle of idleToEvict) {
        await idle.close().catch(() => undefined);
      }

      const entryJobs = resolveProviderRuntimeJobs(this.options.providerBroker);
      const factory = this.options.transportFactory ?? createStdioCodexConnection;
      // A setup change during verification must not launch another binary or switch accounts under the old key.
      const liveCfg = checked ?? (this.options.resolveConfigAsync
        ? await this.options.resolveConfigAsync()
        : this.options.resolveConfig
          ? this.options.resolveConfig()
          : { binary: this.options.binary, route: this.options.route });
      const rpc = await factory({
        poolKey,
        fields,
        launchArgs,
        binary: liveCfg.binary,
        env: this.options.env,
        route: liveCfg.route,
        ...(entryJobs !== runtimeJobs ? { jobs: entryJobs } : {}),
        ...(this.options.providerBroker ? { providerBroker: this.options.providerBroker } : {}),
      });

      const entry = new CodexPoolEntryImpl(poolKey, fields, rpc, () => {
        if (this.entries.get(poolKey) === entry) {
          this.entries.delete(poolKey);
        }
      }, entryJobs);

      try {
        const initialized = await rpc.request('initialize', {
          clientInfo: { name: 'agentic_os', title: 'Lattice Aspect', version: '0.3.0' },
          capabilities: { experimentalApi: true, requestAttestation: false },
        });

        // Fix X7: Dynamic JSON Schema capability check via codex-contract.ts (zero version pins!).
        entry.reportedVersion = await this.validateSchema(fields.binaryId, initialized?.userAgent, liveCfg);
        await rpc.notify('initialized', {});

        this.entries.set(poolKey, entry);
        return entry;
      } catch (err) {
        await entry.close().catch(() => undefined);
        throw err;
      }
    })().finally(() => {
      this.starting.delete(poolKey);
    });

    this.starting.set(poolKey, promise);
    return promise;
  }

  private async validateSchema(
    binaryId: string,
    userAgent: unknown,
    liveCfg: { readonly binary?: ResolvedBinary; readonly route?: CodexAuthRoute } = { binary: this.options.binary, route: this.options.route },
  ): Promise<string> {
    const reported = codexReportedVersion(userAgent);
    const cacheKey = `${binaryId}|${reported ?? String(userAgent ?? '')}`;
    const cached = this.validatedSchemas.get(cacheKey);
    if (cached) return cached;

    if (this.options.schemaValidator) {
      const res = await this.options.schemaValidator({
        binaryId,
        binary: liveCfg.binary,
        userAgent,
        env: this.options.env,
      });
      if (res.gaps && res.gaps.length > 0) {
        throw Object.assign(
          new Error(`Codex (${res.version}) schema is missing required capabilities: ${res.gaps.map((g) => g.what).join('; ')}`),
          { code: 'UNSUPPORTED' },
        );
      }
      this.validatedSchemas.set(cacheKey, res.version);
      return res.version;
    }

    if (liveCfg.binary) {
      const sanitizedEnv = buildCodexPoolEnvironment(this.options.env, liveCfg.route, liveCfg.binary.path);
      const version = await requireCodexContract(
        liveCfg.binary,
        userAgent,
        sanitizedEnv,
        codexTurnUses(false, false),
      );
      this.validatedSchemas.set(cacheKey, version);
      return version;
    }

    if (!reported) {
      throw Object.assign(
        new Error(`Codex did not report a version in initialize userAgent ('${String(userAgent ?? '').slice(0, 80)}').`),
        { code: 'UNSUPPORTED' },
      );
    }
    this.validatedSchemas.set(cacheKey, reported);
    return reported;
  }

  async disposeAll(): Promise<void> {
    const all = [...this.entries.values()];
    this.entries.clear();
    this.starting.clear();
    await Promise.all(all.map((e) => e.close().catch(() => undefined)));
  }
}

export { checkCodexSchema };
