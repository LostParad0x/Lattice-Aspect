import { spawn as nodeSpawn, type ChildProcess } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import type { SanitizedRuntimeHostSummary } from '../../shared/native-architecture-contracts.js';
import { redactSecrets } from '../agents/redact.js';
import { inspectWindowsProcess } from '../agents/managed/windows-process.js';
import type { LatticeDbClient } from '../db/lattice-client.js';
import type { ReconciliationReport } from '../db/outbox.js';
import { configuredLocalKeyEnvNames } from '../local/endpoints.js';
import {
  createProcessHost,
  sanitizeSpawnEnv,
  type CreateProcessHostOptions,
  type ProcessHost,
} from '../process/host.js';
import { hostRuntimeOverrides } from './binary-env.js';
import { RuntimeHostClient, type HostToolCallbackHandler, type SessionCallbackHandler } from './client.js';
import { pruneExpiredToolReceipts } from './tool-receipts.js';
import {
  areHostBuildsCompatible,
  clampOrphanGraceMs,
  HOST_DESCRIPTOR_VERSION,
  inspectProcessIdentity,
  hostChildExited,
  isHostProcessAlive,
  waitForHostChildExit,
  readAndVerifyHostDescriptor,
  removeHostDescriptor,
  resolveCurrentHostBuildId,
  retireIncompatibleHost,
  runtimeHostDescriptorPath,
  terminateVerifiedHostProcess,
  verifyWindowsPipeServer,
  waitForPidExit,
  writeHostDescriptor,
} from './host-descriptor.js';
import {
  RUNTIME_HOST_PROTOCOL_VERSION,
  type AcquireSessionInput,
  type CancelSessionTurnInput,
  type CancelSessionTurnResponse,
  type CloseSessionInput,
  type CloseSessionResponse,
  type DispatchSessionTurnInput,
  type FinalizeReattachedToolsResponse,
  type ClaudeWriterResponse,
  type ListSessionsResponse,
  type OpenSessionInput,
  type QueryOperationResponse,
  type RenameSessionInput,
  type RenameSessionResponse,
  type RespondControlInput,
  type RespondControlResponse,
  type RespondHostToolInput,
  type RespondHostToolResponse,
  type RuntimeHostStatusSnapshot,
  type RuntimeJournalEvent,
  type RuntimeOperationMeta,
  type SessionRpcSnapshot,
  type StopTurnResponse,
  type SubmitTurnInput,
  type SubscribeResponse,
} from './protocol.js';
import { createLocalIpcEndpoint } from './transport.js';

// ACP initializes and opens/loads a session before returning. The driver allows 60 seconds per step.
// Allow those two stages plus the ordinary IPC margin, with a finite ceiling even for a silent child.
// A caller's explicit timeout still governs all requests, including startup and reconnect.
export function supervisedRequestTimeouts(override?: number) {
  return { requestTimeoutMs: override ?? 15_000, acpSetupTimeoutMs: override ?? 135_000 };
}

export interface SupervisedRuntimeHostOptions {
  readonly journalDir: string;
  /** Real application dataDir propagated to the spawned `lattice-runtime-host` child (`LATTICE_RUNTIME_HOST_DATA_DIR`). */
  readonly dataDir?: string;
  readonly processHost?: ProcessHost;
  readonly processHostOptions?: CreateProcessHostOptions;
  readonly endpoint?: string;
  readonly authToken?: string;
  readonly clientId?: string;
  readonly backend?: 'auto' | 'rust-broker-5b' | 'powershell-fallback' | 'posix-pgid';
  readonly startupTimeoutMs?: number;
  readonly requestTimeoutMs?: number;
  readonly parentPollMs?: number;
  readonly simulateHostStartFailure?: boolean;
  /**
   * Checkpoint C1: when true, writes an owner-only `runtime-host.key` descriptor (excluded from
   * release snapshots & FsWatch), spawns `lattice-runtime-host` with a bounded orphan-grace watchdog,
   * and reattaches automatically across `shutdown({ leaveHostRunning: true })` service restarts.
   * Defaults to `false` so standalone unit tests stay isolated unless opted in.
   */
  readonly persistAcrossRestart?: boolean;
  /** Bounded grace window (ms) before a detached host self-terminates if no service restarts. */
  readonly orphanGraceMs?: number;
  /** Explicit override for the owner-only attach descriptor path (defaults to `<dataDir>/native-hosts/runtime-host.key`). */
  readonly descriptorPath?: string;
  /** Expected build identity for restart-attach compatibility (defaults to this module's build manifest or `'source'`). */
  readonly buildId?: string;
  /**
   * Optional attach mode: connects to an already-running out-of-process `lattice-runtime-host`
   * (for example after a service restart or client replacement) without spawning a new child process.
   */
  readonly attachExisting?: {
    readonly endpoint: string;
    readonly authToken: string;
  };
}

interface SubscriptionEntry {
  readonly operationId: string;
  readonly onEvent: (evt: RuntimeJournalEvent) => void;
  lastSeenSeq: number;
  activeUnsubscribe?: () => void;
}

const WIN32_PIPE_RE = /\\\\\.\\pipe\\[^\s'",;)}\]]+/gi;
const POSIX_SOCK_RE = /(?:\/[^\s'",;)}\]]+)+\.sock\b/gi;
const PID_FRAGMENT_RE = /\bpid\s*[=:]\s*\d+\b/gi;
const LONG_HEX_TOKEN_RE = /\b[0-9a-f]{32,}\b/gi;

interface ParentProcessIdentityEnv {
  readonly createdAt?: string;
  readonly executable?: string;
}

let cachedParentIdentityPromise: Promise<ParentProcessIdentityEnv> | undefined;

function getParentProcessIdentityForEnv(): Promise<ParentProcessIdentityEnv> {
  if (!cachedParentIdentityPromise) {
    cachedParentIdentityPromise = (async () => {
      if (process.platform !== 'win32') return {};
      const obs = await inspectWindowsProcess(process.pid).catch(() => undefined);
      if (obs?.state === 'same' && obs.identity) {
        return {
          createdAt: obs.identity.createdAt,
          executable: obs.identity.executable,
        };
      }
      return {};
    })();
  }
  return cachedParentIdentityPromise;
}

export interface ResolveRuntimeHostNodeOptions {
  readonly isElectron?: boolean;
  readonly execPath?: string;
  readonly platform?: NodeJS.Platform;
  readonly pathEnv?: string;
  readonly fileExists?: (candidatePath: string) => boolean;
}

export interface ResolvedRuntimeHostNodeExecutable {
  readonly executablePath: string;
  readonly envOverrides: Readonly<Record<string, string>>;
  readonly mode: 'plain-node' | 'electron-run-as-node';
}

function canonicalOwnRuntimeExecPath(execPath: string): string {
  try {
    return fs.realpathSync(execPath);
  } catch {
    return execPath;
  }
}

/**
 * Resolves the Node executable used to spawn out-of-process `lattice-runtime-host` safely.
 *
 * Always runs on the app's own Node runtime — NEVER searches `PATH` for an external `node.exe`
 * (matching `terminal-host-client.ts` Fix 6 and preventing PATH hijacking or ABI mismatch):
 * - Outside Electron: `process.execPath` is already Node (`mode: 'plain-node'`).
 * - Inside packaged Electron (`Boolean(process.versions.electron)`): spawns the app's own
 *   canonical `process.execPath` with explicit `ELECTRON_RUN_AS_NODE=1` (`mode: 'electron-run-as-node'`).
 */
export function resolveRuntimeHostNodeExecutable(
  options: ResolveRuntimeHostNodeOptions = {},
): ResolvedRuntimeHostNodeExecutable {
  const isElectron = options.isElectron ?? Boolean(process.versions.electron);
  const execPath = canonicalOwnRuntimeExecPath(options.execPath ?? process.execPath);
  if (!isElectron) {
    return {
      executablePath: execPath,
      envOverrides: {},
      mode: 'plain-node',
    };
  }
  return {
    executablePath: execPath,
    envOverrides: { ELECTRON_RUN_AS_NODE: '1' },
    mode: 'electron-run-as-node',
  };
}

/**
 * Produces a strictly sanitized failure/fallback reason safe for `SanitizedRuntimeHostSummary`:
 * strips secrets, auth tokens, raw pipe/UDS paths, raw PIDs, and multiline stderr dumps.
 */
export function sanitizeRuntimeHostReason(raw: string, authToken?: string): string {
  let text = redactSecrets(raw);
  if (authToken && authToken.length >= 16) {
    text = text.split(authToken).join('[redacted-token]');
  }
  text = text
    .replace(WIN32_PIPE_RE, '[ipc-endpoint]')
    .replace(POSIX_SOCK_RE, '[ipc-endpoint]')
    .replace(PID_FRAGMENT_RE, 'pid=[redacted]')
    .replace(LONG_HEX_TOKEN_RE, '[redacted-token]')
    .replace(/\r?\n/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  return text.slice(0, 300) || 'Runtime host unavailable.';
}

/**
 * Supervised out-of-process client for `lattice-runtime-host` (`server/runtime-host/host-process.ts`).
 *
 * Guarantees:
 * - Zero `electron` imports.
 * - Spawns `host-process.ts` (via `--experimental-strip-types` + `.js`->`.ts` resolve hook) or compiled
 *   `host-process.js` in `dist/`, matching `SupervisedTerminalHostClient`.
 * - Auth token travels exclusively in child environment (`LATTICE_RUNTIME_HOST_AUTH`), never CLI args or stdout.
 * - Preserves A2-1/A2-2 single-host lock, parent-death watchdog, honest `survivesServiceRestart: false`,
 *   and strictly sanitized `getSanitizedSummary()` omitting raw PIDs, pipe names, stderr tails, and credentials.
 * - Exposes protocol-real typed session RPCs and turn-scoped `host_tool_call` callbacks.
 */
export class SupervisedRuntimeHostClient {
  private readonly options: SupervisedRuntimeHostOptions;
  private processHost: ProcessHost | undefined;
  private ownsProcessHost = false;
  private hostJobKey: string | undefined;
  private _custodyMode: 'win32-job' | 'posix-pgid' | 'none' = 'none';
  private hostChild: ChildProcess | undefined;
  private ownsHostChild = false;
  private endpoint: string | undefined;
  private authToken: string | undefined;
  private ipcClient: RuntimeHostClient | undefined;
  private _fallbackReason: string | undefined;
  private _survivesServiceRestart = false;
  private _reattached = false;
  private reattachedHostPid: number | undefined;
  private reattachedHostIdentity: { readonly pid: number; readonly createdAt?: string; readonly executable?: string } | undefined;
  private ownedHostIdentity: { readonly pid: number; readonly createdAt?: string; readonly executable?: string } | undefined;
  private activeDescriptorPath: string | undefined;
  private retiredIncompatibleHost: { readonly reason: string; readonly previousProtocolVersion: number; readonly retired: boolean } | undefined;

  // Sanitized operational counters kept in sync with host status & SQLite reconciliation.
  private activeTurnCount = 0;
  private hostUncertainCount = 0;
  private dbUncertainCount = 0;
  private quarantinedScopeCount = 0;
  private readonly observedQuarantinedScopes = new Set<string>();
  private readonly hostQuarantinedScopes = new Set<string>();
  private readonly localQuarantinedScopes = new Map<string, { readonly reason: string; readonly quarantinedAt: string }>();
  private readonly operationScopes = new Map<string, string>();
  // A cooperative Stop receipt can precede or follow the terminal event. Keep this separate
  // from operator quarantines so a late receipt cannot re-fence a reconciled operation.
  private readonly pendingInterrupts = new Map<string, string>();
  private readonly pendingScopeClears = new Map<string, Promise<void>>();
  private readonly clearedScopeLog: Array<{ readonly scope: string; readonly reason: string; readonly clearedAt: string }> = [];
  private readonly subscriptions = new Set<SubscriptionEntry>();
  private readonly disconnectListeners = new Set<(info?: { readonly intentional: boolean }) => void>();
  private readonly hostToolHandlers = new Map<string, { readonly handler: HostToolCallbackHandler; unbind?: () => void }>();
  private readonly sessionCallbackHandlers = new Map<string, { readonly handler: SessionCallbackHandler; unbind?: () => void }>();
  private readonly redactedStderrLines: string[] = [];
  private shuttingDown = false;

  constructor(options: SupervisedRuntimeHostOptions) {
    this.options = options;
    this.processHost = options.processHost;
    this.ownsProcessHost = !options.processHost;
  }

  get custodyMode(): 'win32-job' | 'posix-pgid' | 'none' {
    return this._custodyMode;
  }

  getRetiredIncompatibleHost(): { readonly reason: string; readonly previousProtocolVersion: number; readonly retired: boolean } | undefined {
    return this.retiredIncompatibleHost;
  }

  private resolvedBuildId(): string {
    return this.options.buildId ?? resolveCurrentHostBuildId(path.dirname(fileURLToPath(import.meta.url)));
  }

  get connected(): boolean {
    return Boolean(this.ipcClient?.connected);
  }

  get dataDir(): string {
    return this.options.dataDir ?? this.options.journalDir;
  }

  get ready(): boolean {
    return this.connected && !this._fallbackReason;
  }

  get fallbackReason(): string | undefined {
    return this._fallbackReason;
  }

  get reattached(): boolean {
    return this._reattached;
  }

  get survivesServiceRestart(): boolean {
    return this._survivesServiceRestart;
  }

  private resolvedDescriptorPath(): string {
    return this.options.descriptorPath ?? runtimeHostDescriptorPath(this.dataDir);
  }

  /**
   * Internal supervisor/test helper exposing the connection descriptor so a replacement client
   * can attach to the still-running out-of-process host across a simulated service restart.
   * Never exposed through `getSanitizedSummary()` or HTTP status endpoints.
   */
  getConnectionDescriptor(): { readonly endpoint: string; readonly authToken: string } | undefined {
    if (!this.endpoint || !this.authToken) return undefined;
    return { endpoint: this.endpoint, authToken: this.authToken };
  }

  onDisconnect(listener: (info?: { readonly intentional: boolean }) => void): () => void {
    this.disconnectListeners.add(listener);
    return () => {
      this.disconnectListeners.delete(listener);
    };
  }

  private resolvedToolReceiptDir(): string {
    return path.join(path.resolve(this.dataDir), 'native-hosts', 'tool-receipts');
  }

  registerHostToolHandler(operationId: string, handler: HostToolCallbackHandler): () => void {
    const prev = this.hostToolHandlers.get(operationId);
    prev?.unbind?.();
    const entry: { readonly handler: HostToolCallbackHandler; unbind?: () => void } = { handler };
    if (this.ipcClient) {
      entry.unbind = this.ipcClient.registerHostToolHandler(operationId, handler);
    }
    this.hostToolHandlers.set(operationId, entry);
    return () => {
      if (this.hostToolHandlers.get(operationId) === entry) {
        entry.unbind?.();
        this.hostToolHandlers.delete(operationId);
      }
    };
  }

  registerSessionCallbackHandler(sessionId: string, handler: SessionCallbackHandler): () => void {
    const prev = this.sessionCallbackHandlers.get(sessionId);
    prev?.unbind?.();
    const entry: { readonly handler: SessionCallbackHandler; unbind?: () => void } = { handler };
    if (this.ipcClient) {
      entry.unbind = this.ipcClient.registerSessionCallbackHandler(sessionId, handler);
    }
    this.sessionCallbackHandlers.set(sessionId, entry);
    return () => {
      if (this.sessionCallbackHandlers.get(sessionId) === entry) {
        entry.unbind?.();
        this.sessionCallbackHandlers.delete(sessionId);
      }
    };
  }

  private bindAllHostToolHandlers(): void {
    if (!this.ipcClient) return;
    for (const [opId, entry] of this.hostToolHandlers) {
      entry.unbind?.();
      entry.unbind = this.ipcClient.registerHostToolHandler(opId, entry.handler);
    }
    for (const [sessId, entry] of this.sessionCallbackHandlers) {
      entry.unbind?.();
      entry.unbind = this.ipcClient.registerSessionCallbackHandler(sessId, entry.handler);
    }
  }

  private recordRedactedStderr(text: string): void {
    const clean = sanitizeRuntimeHostReason(text, this.authToken);
    if (!clean) return;
    this.redactedStderrLines.push(clean);
    if (this.redactedStderrLines.length > 50) this.redactedStderrLines.shift();
  }

  async start(): Promise<void> {
    if (this.connected) return;
    this.shuttingDown = false;
    this._reattached = false;
    this.reattachedHostPid = undefined;
    if (this.options.simulateHostStartFailure) {
      this._fallbackReason = 'Simulated runtime-host startup failure.';
      this._survivesServiceRestart = false;
      return;
    }

    const parentIdentity = await getParentProcessIdentityForEnv();
    const controllerIdentity = {
      pid: process.pid,
      ...(parentIdentity.createdAt ? { createdAt: parentIdentity.createdAt } : {}),
      ...(parentIdentity.executable ? { executable: parentIdentity.executable } : {}),
    };
    const toolReceiptDir = this.resolvedToolReceiptDir();
    try { pruneExpiredToolReceipts(toolReceiptDir); } catch { /* best effort */ }
    const makeClient = (endpoint: string, authToken: string): RuntimeHostClient =>
      new RuntimeHostClient({
        endpoint,
        authToken,
        clientId: this.options.clientId ?? `supervised-svc-${process.pid}-${crypto.randomBytes(3).toString('hex')}`,
        ...supervisedRequestTimeouts(this.options.requestTimeoutMs),
        toolReceiptDir,
        controllerIdentity,
        onDisconnect: (info) => {
          const effectiveInfo = { intentional: Boolean(info?.intentional || this.shuttingDown) };
          for (const fn of [...this.disconnectListeners]) {
            try { fn(effectiveInfo); } catch { /* ignore */ }
          }
        },
      });

    try {
      if (this.options.attachExisting) {
        this.endpoint = this.options.attachExisting.endpoint;
        this.authToken = this.options.attachExisting.authToken;
        this.ownsHostChild = false;
        const client = makeClient(this.endpoint, this.authToken);
        await client.connect();
        this.ipcClient = client;
        this.bindAllHostToolHandlers();
        this._fallbackReason = undefined;
        this._survivesServiceRestart = false;
        await this.refreshStatus().catch(() => undefined);
        return;
      }

      if (process.platform === 'win32' && !this.processHost) {
        this.processHost = await createProcessHost(this.options.processHostOptions).catch(() => undefined);
        this.ownsProcessHost = Boolean(this.processHost);
      }

      const expectedBuildId = this.resolvedBuildId();
      this.retiredIncompatibleHost = undefined;
      if (this.options.persistAcrossRestart) {
        const descPath = this.resolvedDescriptorPath();
        const expectedRuntimeExe = resolveRuntimeHostNodeExecutable().executablePath;
        const verified = await readAndVerifyHostDescriptor(descPath, {
          kind: 'runtime-host',
          protocolVersion: RUNTIME_HOST_PROTOCOL_VERSION,
          expectedBuildId,
          dataDir: this.dataDir,
          expectedExecutable: expectedRuntimeExe,
        });
        if (verified.ok) {
          const pipeCheck = await verifyWindowsPipeServer(verified.descriptor.endpoint, {
            pid: verified.descriptor.hostPid,
            ...(verified.descriptor.hostCreatedAt ? { createdAt: verified.descriptor.hostCreatedAt } : {}),
            executable: verified.descriptor.hostExecutable ?? expectedRuntimeExe,
          });
          if (!pipeCheck.ok) {
            // Forged or mismatched pipe server: refuse cleanly without contacting or killing any process.
            removeHostDescriptor(descPath, verified.descriptor.endpoint);
          } else {
            const reattachClient = makeClient(verified.descriptor.endpoint, verified.descriptor.authToken);
            let authenticatedVerifiedHost = false;
            let pidMismatch = false;
            let buildMismatch = false;
            let attachedJobKey: string | undefined;
            try {
              const helloRes = await reattachClient.connect({ deferControllerClaim: true });
              if (helloRes?.hostPid !== verified.descriptor.hostPid) {
                pidMismatch = true;
                throw new Error(`Runtime host hello hostPid mismatch (expected ${verified.descriptor.hostPid}, got ${String(helloRes?.hostPid)}).`);
              }
              authenticatedVerifiedHost = true;
              if (!areHostBuildsCompatible(helloRes?.buildId, expectedBuildId)) {
                buildMismatch = true;
                throw new Error(`Runtime host hello buildId mismatch (expected ${expectedBuildId}, got ${String(helloRes?.buildId)}).`);
              }
              const pingRes = await reattachClient.ping();
              if (pingRes?.hostPid !== verified.descriptor.hostPid) {
                pidMismatch = true;
                throw new Error(`Runtime host ping hostPid mismatch (expected ${verified.descriptor.hostPid}, got ${String(pingRes?.hostPid)}).`);
              }
              if (!areHostBuildsCompatible(pingRes?.buildId, expectedBuildId)) {
                buildMismatch = true;
                throw new Error(`Runtime host ping buildId mismatch (expected ${expectedBuildId}, got ${String(pingRes?.buildId)}).`);
              }
              if (process.platform === 'win32') {
                const hostWithReown = this.processHost as unknown as {
                  reownTerminal?: (
                    key: string,
                    pid: number,
                    exe: string,
                    expectedCreatedAtNs: string,
                    previousOwnerPid: number,
                    ownerPid?: number,
                    options?: { readonly adoptDescendants?: boolean },
                  ) => Promise<{ result?: string; identity?: unknown } | undefined>;
                };
                if (!this.processHost || typeof hostWithReown?.reownTerminal !== 'function') {
                  throw new Error('Runtime host reattach requires Win32 job custody (reownTerminal unavailable).');
                }
                if (!verified.descriptor.hostCreatedAtNs || !verified.descriptor.spawnedByPid) {
                  throw new Error('Runtime host descriptor missing hostCreatedAtNs or spawnedByPid required for verified Win32 re-custody.');
                }
                const jobKey = `runtime-host-${verified.descriptor.hostPid}-${Date.now()}`;
                const attached = await hostWithReown.reownTerminal(
                  jobKey,
                  verified.descriptor.hostPid,
                  verified.descriptor.hostExecutable ?? expectedRuntimeExe,
                  verified.descriptor.hostCreatedAtNs,
                  verified.descriptor.spawnedByPid,
                  process.pid,
                  { adoptDescendants: false },
                );
                if (!attached || attached.result !== 'attached') {
                  throw new Error(`Win32 runtime-host reattach custody failed (${String(attached?.result ?? 'no_response')}).`);
                }
                attachedJobKey = jobKey;
                this.hostJobKey = jobKey;
                this._custodyMode = 'win32-job';
              } else {
                this._custodyMode = 'posix-pgid';
              }
              const claimRes = await reattachClient.claimController(controllerIdentity);
              if (claimRes?.hostPid !== verified.descriptor.hostPid) {
                pidMismatch = true;
                throw new Error(`Runtime host claimController hostPid mismatch (expected ${verified.descriptor.hostPid}, got ${String(claimRes?.hostPid)}).`);
              }
              this.endpoint = verified.descriptor.endpoint;
              this.authToken = verified.descriptor.authToken;
              this.ownsHostChild = false;
              this.ipcClient = reattachClient;
              this.activeDescriptorPath = descPath;
              this.reattachedHostPid = verified.descriptor.hostPid;
              this.reattachedHostIdentity = {
                pid: verified.descriptor.hostPid,
                ...(verified.descriptor.hostCreatedAt ? { createdAt: verified.descriptor.hostCreatedAt } : {}),
                ...(verified.descriptor.hostExecutable ? { executable: verified.descriptor.hostExecutable } : {}),
              };
              this._reattached = true;
              this._survivesServiceRestart = true;
              this._fallbackReason = undefined;
              this.bindAllHostToolHandlers();
              await this.refreshStatus().catch(() => undefined);
              return;
            } catch {
              // Never force-terminate an un-owned descriptor PID on failed reattach.
              if (authenticatedVerifiedHost && !pidMismatch) {
                await reattachClient.shutdownHost().catch(() => undefined);
                try { reattachClient.disconnect(); } catch { /* ignore */ }
                if (attachedJobKey && this.processHost) {
                  await this.processHost.terminateTree(attachedJobKey, { adopt: false }).catch(() => undefined);
                  this.hostJobKey = undefined;
                }
                const gone = await waitForPidExit(verified.descriptor.hostPid, 2_000);
                if (gone || !isHostProcessAlive(verified.descriptor.hostPid)) {
                  removeHostDescriptor(descPath, verified.descriptor.endpoint);
                  if (buildMismatch) {
                    this.retiredIncompatibleHost = {
                      reason: 'build-mismatch',
                      previousProtocolVersion: verified.descriptor.protocolVersion,
                      retired: true,
                    };
                  }
                }
              } else {
                try { reattachClient.disconnect(); } catch { /* ignore */ }
                removeHostDescriptor(descPath, verified.descriptor.endpoint);
              }
            }
          }
        } else if (verified.incompatible && verified.descriptor) {
          const oldDesc = verified.descriptor;
          const retired = await retireIncompatibleHost({
            descPath,
            descriptor: oldDesc,
            expectedExecutable: expectedRuntimeExe,
            reownAndTerminate: async () => {
              if (process.platform !== 'win32' || !oldDesc.hostCreatedAtNs || !oldDesc.spawnedByPid) return;
              const hostWithReown = this.processHost as unknown as {
                reownTerminal?: (
                  key: string,
                  pid: number,
                  exe: string,
                  expectedCreatedAtNs: string,
                  previousOwnerPid: number,
                  ownerPid?: number,
                  options?: { readonly adoptDescendants?: boolean },
                ) => Promise<{ result?: string } | undefined>;
              };
              if (typeof hostWithReown?.reownTerminal !== 'function' || !this.processHost) return;
              const retireKey = `runtime-host-retire-${oldDesc.hostPid}-${Date.now()}`;
              const attached = await hostWithReown.reownTerminal(
                retireKey,
                oldDesc.hostPid,
                oldDesc.hostExecutable ?? expectedRuntimeExe,
                oldDesc.hostCreatedAtNs,
                oldDesc.spawnedByPid,
                process.pid,
                { adoptDescendants: false },
              );
              if (attached?.result === 'attached') {
                await this.processHost.terminateTree(retireKey, { adopt: false }).catch(() => undefined);
              }
            },
          });
          this.retiredIncompatibleHost = {
            reason: verified.reason,
            previousProtocolVersion: oldDesc.protocolVersion,
            retired: retired.retired,
          };
        } else if (verified.stale) {
          removeHostDescriptor(descPath, verified.endpoint);
        }
      }

      const hostCreatedAtNs = await this.spawnOutOfProcessHost();

      const client = makeClient(this.endpoint!, this.authToken!);
      await client.connect();
      this.ipcClient = client;
      this.bindAllHostToolHandlers();
      this._fallbackReason = undefined;

      if (this.options.persistAcrossRestart && this.hostChild?.pid) {
        const descPath = this.resolvedDescriptorPath();
        const hostId = await inspectProcessIdentity(this.hostChild.pid, { host: this.processHost, createdAtNs: hostCreatedAtNs, executable: this.hostChild.spawnfile });
        this.ownedHostIdentity = {
          pid: this.hostChild.pid,
          ...(hostId.createdAt ? { createdAt: hostId.createdAt } : {}),
          ...(hostId.executable ? { executable: hostId.executable } : {}),
        };
        const identityValid = process.platform !== 'win32' || Boolean(hostId.createdAt && hostId.executable && (!this.hostJobKey || hostCreatedAtNs));
        if (identityValid) {
          try {
            writeHostDescriptor(descPath, {
              version: HOST_DESCRIPTOR_VERSION,
              kind: 'runtime-host',
              protocolVersion: RUNTIME_HOST_PROTOCOL_VERSION,
              buildId: expectedBuildId,
              dataDir: this.dataDir,
              endpoint: this.endpoint!,
              authToken: this.authToken!,
              hostPid: this.hostChild.pid,
              ...(hostId.createdAt ? { hostCreatedAt: hostId.createdAt } : {}),
              ...(hostCreatedAtNs ? { hostCreatedAtNs } : {}),
              ...(hostId.executable ? { hostExecutable: hostId.executable } : {}),
              spawnedByPid: process.pid,
              startedAt: new Date().toISOString(),
              orphanGraceMs: clampOrphanGraceMs(this.options.orphanGraceMs),
            });
            this.activeDescriptorPath = descPath;
            this._survivesServiceRestart = true;
          } catch {
            this._survivesServiceRestart = false;
          }
        } else {
          this._survivesServiceRestart = false;
        }
      } else {
        // Honest restart boundary when persistAcrossRestart is off: host exits if parent service dies.
        this._survivesServiceRestart = false;
      }
      await this.refreshStatus().catch(() => undefined);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      this.cleanupFailedStart();
      this._survivesServiceRestart = false;
      this._reattached = false;
      this.reattachedHostPid = undefined;
      this._fallbackReason = sanitizeRuntimeHostReason(`Supervised runtime-host startup failed (${msg}).`, this.authToken);
    }
  }

  private async spawnOutOfProcessHost(): Promise<string | undefined> {
    const endpoint = this.options.endpoint ?? createLocalIpcEndpoint('lattice-runtime-host');
    const authToken = this.options.authToken ?? crypto.randomBytes(32).toString('hex');
    const thisFile = fileURLToPath(import.meta.url);
    const thisDir = path.dirname(thisFile);
    const tsCandidate = path.join(thisDir, 'host-process.ts');
    const jsCandidate = path.join(thisDir, 'host-process.js');
    const resolvedHostFile = thisFile.endsWith('.ts') && fs.existsSync(tsCandidate) ? tsCandidate : jsCandidate;
    const isTs = resolvedHostFile.endsWith('.ts');
    const nodeArgs = isTs
      ? ['--import', pathToFileURL(createRequire(import.meta.url).resolve('tsx')).href, resolvedHostFile]
      : [resolvedHostFile];

    const parentIdentity = await getParentProcessIdentityForEnv();
    const resolvedNode = resolveRuntimeHostNodeExecutable();
    const persistRestart = Boolean(this.options.persistAcrossRestart);
    const graceMs = clampOrphanGraceMs(this.options.orphanGraceMs);
    const descPath = persistRestart ? this.resolvedDescriptorPath() : undefined;
    const resolvedDataDir = path.resolve(this.options.dataDir ?? this.options.journalDir);
    const localKeyEnvAllowlist = [
      ...configuredLocalKeyEnvNames(resolvedDataDir),
      ...(process.env.AGENTIC_OS_STRATA_URL ? ['AGENTIC_OS_STRATA_URL'] : []),
    ];
    const child = nodeSpawn(resolvedNode.executablePath, nodeArgs, {
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
      detached: persistRestart || process.platform !== 'win32',
      env: sanitizeSpawnEnv(process.env, {
        extraAllowlist: localKeyEnvAllowlist,
        explicitOverrides: {
          NODE_NO_WARNINGS: '1',
          ...resolvedNode.envOverrides,
          LATTICE_RUNTIME_HOST_ENDPOINT: endpoint,
          LATTICE_RUNTIME_HOST_AUTH: authToken,
          LATTICE_RUNTIME_HOST_JOURNAL_DIR: path.resolve(this.options.journalDir),
          LATTICE_RUNTIME_HOST_DATA_DIR: resolvedDataDir,
          LATTICE_RUNTIME_HOST_BACKEND: this.options.backend ?? 'auto',
          LATTICE_RUNTIME_HOST_PARENT_PID: String(process.pid),
          ...(parentIdentity.createdAt ? { LATTICE_RUNTIME_HOST_PARENT_CREATED_AT: parentIdentity.createdAt } : {}),
          ...(parentIdentity.executable ? { LATTICE_RUNTIME_HOST_PARENT_EXE: parentIdentity.executable } : {}),
          ...(this.options.parentPollMs ? { LATTICE_RUNTIME_HOST_PARENT_POLL_MS: String(this.options.parentPollMs) } : {}),
          ...(persistRestart ? { LATTICE_RUNTIME_HOST_PERSIST_RESTART: '1', LATTICE_RUNTIME_HOST_ORPHAN_GRACE_MS: String(graceMs) } : {}),
          ...(descPath ? { LATTICE_RUNTIME_HOST_DESCRIPTOR_PATH: descPath } : {}),
          ...(this.options.buildId ? { LATTICE_RUNTIME_HOST_BUILD_ID: this.options.buildId } : {}),
          ...(process.env.CARGO_TARGET_DIR ? { CARGO_TARGET_DIR: process.env.CARGO_TARGET_DIR } : {}),
          ...(process.env.LATTICE_PROCESS_BROKER_PATH ? { LATTICE_PROCESS_BROKER_PATH: process.env.LATTICE_PROCESS_BROKER_PATH } : {}),
          // The service's binary overrides (server/config.ts), so the host runs the same configured binaries (2026-12-10).
          ...hostRuntimeOverrides(process.env),
        },
      }),
    });

    this.hostChild = child;
    this.ownsHostChild = true;
    this.endpoint = endpoint;
    this.authToken = authToken;

    child.stderr?.on('data', (chunk: Buffer) => {
      this.recordRedactedStderr(chunk.toString('utf8'));
    });

    // Item #8: The runtime host never runs without verified Win32 job custody (or POSIX PGID).
    let hostCreatedAtNs: string | undefined;
    if (process.platform === 'win32') {
      const hostWithOwnTerminal = this.processHost as unknown as {
        ownTerminal?: (
          key: string,
          pid: number,
          exe: string,
          ownerPid?: number,
          options?: { readonly adoptDescendants?: boolean },
        ) => Promise<{ result?: string; identity?: { createdAtNs?: string; executablePath?: string } } | undefined>;
      };
      if (!child.pid || !this.processHost || typeof hostWithOwnTerminal?.ownTerminal !== 'function') {
        try { child.kill('SIGKILL'); } catch { /* ignore */ }
        this._custodyMode = 'none';
        throw new Error('Runtime host requires Win32 job custody (ownTerminal failed or unavailable).');
      }
      const jobKey = `runtime-host-${child.pid}-${Date.now()}`;
      const attached = await hostWithOwnTerminal.ownTerminal(
        jobKey,
        child.pid,
        resolvedNode.executablePath,
        process.pid,
        { adoptDescendants: false },
      );
      if (attached?.result !== 'attached' || !attached.identity?.createdAtNs) {
        try { child.kill('SIGKILL'); } catch { /* ignore */ }
        this._custodyMode = 'none';
        throw new Error(`Runtime host requires Win32 job custody (ownTerminal result=${String(attached?.result ?? 'no_response')}).`);
      }
      hostCreatedAtNs = attached.identity.createdAtNs;
      this.hostJobKey = jobKey;
      this._custodyMode = 'win32-job';
    } else {
      this._custodyMode = 'posix-pgid';
    }

    child.once('exit', () => {
      if (this.hostChild === child) {
        this.hostChild = undefined;
        if (!this.shuttingDown) {
          this._fallbackReason = 'Supervised runtime-host process exited unexpectedly.';
        }
      }
    });

    const timeoutMs = this.options.startupTimeoutMs ?? 15_000;
    await new Promise<void>((resolve, reject) => {
      let settled = false;
      let outBuf = '';
      const finish = (err?: Error) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        child.stdout?.off('data', onOut);
        child.off('exit', onExit);
        child.off('error', onErr);
        if (err) reject(err);
        else resolve();
      };
      const timer = setTimeout(() => {
        try { child.kill('SIGKILL'); } catch { /* ignore */ }
        finish(new Error(`lattice-runtime-host failed to emit ready within ${timeoutMs}ms.`));
      }, timeoutMs);
      timer.unref?.();

      const onOut = (chunk: Buffer) => {
        outBuf += chunk.toString('utf8');
        while (true) {
          const nl = outBuf.indexOf('\n');
          if (nl < 0) break;
          const line = outBuf.slice(0, nl).trim();
          outBuf = outBuf.slice(nl + 1);
          if (!line) continue;
          try {
            const parsed = JSON.parse(line) as { ready?: boolean; endpoint?: string };
            if (parsed.ready) {
              finish();
              return;
            }
          } catch {
            // Ignore non-JSON prelude lines.
          }
        }
      };
      const onExit = (code: number | null) => finish(new Error(`lattice-runtime-host exited before ready (code=${String(code)}).`));
      const onErr = (err: Error) => finish(err);

      child.stdout?.on('data', onOut);
      child.once('exit', onExit);
      child.once('error', onErr);
    });
    return hostCreatedAtNs;
  }

  private cleanupFailedStart(): void {
    if (this.ipcClient) {
      try { this.ipcClient.disconnect(); } catch { /* ignore */ }
      this.ipcClient = undefined;
    }
    if (this.hostJobKey && this.processHost) {
      const jobKey = this.hostJobKey;
      this.hostJobKey = undefined;
      void this.processHost.terminateTree(jobKey, { adopt: false }).catch(() => undefined);
    }
    if (this.ownsHostChild && this.hostChild) {
      try { this.hostChild.kill('SIGKILL'); } catch { /* ignore */ }
      this.hostChild = undefined;
    }
    this._custodyMode = 'none';
  }

  private requireClient(): RuntimeHostClient {
    if (!this.ipcClient || !this.ipcClient.connected) {
      throw Object.assign(
        new Error(this._fallbackReason ?? 'SupervisedRuntimeHostClient is not connected to lattice-runtime-host.'),
        { code: 'RUNTIME_HOST_UNAVAILABLE' },
      );
    }
    return this.ipcClient;
  }

  /**
   * Explicitly records a `release_unconfirmed` (or unconfirmed-stop) ordering-scope quarantine so
   * blind retries on that scope are refused fail-closed until an operator clears it with a reason.
   */
  quarantineScope(scope: string, reason: string, operationId?: string): void {
    const cleanScope = scope.trim();
    if (!cleanScope) return;
    // An uncertain disconnect or release replaces this operation's temporary wait with a
    // reviewable quarantine, never leaving an invisible pending interrupt after review.
    if (operationId && this.pendingInterrupts.get(operationId) === cleanScope) this.pendingInterrupts.delete(operationId);
    if (!this.localQuarantinedScopes.has(cleanScope)) {
      this.localQuarantinedScopes.set(cleanScope, {
        reason: sanitizeRuntimeHostReason(reason, this.authToken),
        quarantinedAt: new Date().toISOString(),
      });
    }
    this.quarantinedScopeCount = Math.max(this.quarantinedScopeCount, this.listQuarantinedScopes().length);
  }

  /** Returns true if `scope` is currently quarantined locally (`release_unconfirmed`) or on the runtime host. */
  isScopeQuarantined(scope: string): boolean {
    const cleanScope = scope.trim();
    if (!cleanScope) return false;
    return (
      this.localQuarantinedScopes.has(cleanScope)
      || this.interruptPending(cleanScope)
      || this.observedQuarantinedScopes.has(cleanScope)
      || this.hostQuarantinedScopes.has(cleanScope)
    );
  }

  /** Lists all currently quarantined ordering scopes (sorted, sanitized scope names only). */
  listQuarantinedScopes(): readonly string[] {
    const all = new Set<string>();
    for (const s of this.localQuarantinedScopes.keys()) all.add(s);
    for (const s of this.observedQuarantinedScopes) all.add(s);
    for (const s of this.hostQuarantinedScopes) all.add(s);
    return [...all].sort();
  }

  /**
   * Explicitly clears a quarantined ordering scope after operator review.
   * Requires a non-empty `reason`; returns `true` if the scope was quarantined and cleared, `false` otherwise.
   */
  clearQuarantinedScope(scope: string, reason: string): boolean {
    const cleanReason = reason.trim();
    if (!cleanReason) {
      throw Object.assign(
        new Error('Clearing a quarantined ordering scope requires a non-empty operator reason.'),
        { code: 'INVALID_QUARANTINE_CLEAR_REASON', noRuntimeEffects: true },
      );
    }
    const cleanScope = scope.trim();
    if (!cleanScope) return false;
    const wasLocal = this.localQuarantinedScopes.delete(cleanScope);
    const wasObserved = this.observedQuarantinedScopes.delete(cleanScope);
    const wasHost = this.hostQuarantinedScopes.delete(cleanScope);
    if (!wasLocal && !wasObserved && !wasHost) {
      return false;
    }
    this.clearedScopeLog.push({
      scope: cleanScope,
      reason: sanitizeRuntimeHostReason(cleanReason, this.authToken),
      clearedAt: new Date().toISOString(),
    });
    if (this.clearedScopeLog.length > 100) this.clearedScopeLog.shift();
    this.quarantinedScopeCount = this.listQuarantinedScopes().length;
    if ((wasHost || wasObserved) && this.ipcClient?.connected) {
      const clearPromise = this.ipcClient
        .clearQuarantinedScope({ orderingScope: cleanScope, reason: cleanReason })
        .then(() => undefined, () => undefined)
        .finally(() => {
          if (this.pendingScopeClears.get(cleanScope) === clearPromise) {
            this.pendingScopeClears.delete(cleanScope);
          }
        });
      this.pendingScopeClears.set(cleanScope, clearPromise);
    }
    return true;
  }

  private interruptPending(scope: string): boolean {
    for (const pending of this.pendingInterrupts.values()) if (pending === scope) return true;
    return false;
  }

  private observeTerminal(operationId: string, evt: RuntimeJournalEvent): void {
    if (evt.operationId !== operationId) return;
    const scope = this.operationScopes.get(operationId);
    if (!scope) return;
    const p = evt.payload && typeof evt.payload === 'object' ? evt.payload as Record<string, unknown> : undefined;
    const pending = this.pendingInterrupts.get(operationId) === scope;
    if (pending) this.pendingInterrupts.delete(operationId);
    // A retained session can accept its next turn. Its process was not released, and the
    // normal native identity and writer checks still apply. Never remove an independent fence.
    const retained = p?.sessionRetained === true && p.resourceState === 'release_pending'
      && (evt.type === 'stopped' && p.state === 'interrupted' || evt.type === 'completed' && p.state === 'finished');
    if (p?.resourceState === 'release_unconfirmed'
      || pending && (p?.executionEnded !== true || p.resourceState !== 'resources_released' && !retained)) {
      this.quarantineScope(scope, 'The runtime did not confirm that the previous operation was safe to continue.');
    }
  }

  private assertScopeNotQuarantined(scope: string): void {
    if (this.localQuarantinedScopes.has(scope) || this.interruptPending(scope)) {
      throw Object.assign(
        new Error(
          'The previous turn is still being checked. If the hold remains, review the runtime in System. Nothing was sent.',
        ),
        { code: 'SCOPE_FENCE_QUARANTINED', noRuntimeEffects: true },
      );
    }
  }

  private applyHostStatus(snap: RuntimeHostStatusSnapshot): void {
    this.activeTurnCount = snap.activeTurnCount + snap.pendingTurnCount;
    this.hostUncertainCount = snap.uncertainCount;
    if (Array.isArray(snap.quarantinedScopes)) {
      this.hostQuarantinedScopes.clear();
      for (const s of snap.quarantinedScopes) {
        if (!this.pendingScopeClears.has(s)) {
          this.hostQuarantinedScopes.add(s);
        }
      }
    }
    const trackedCount = this.listQuarantinedScopes().length;
    const hostCount = this.pendingScopeClears.size > 0 ? trackedCount : snap.quarantinedScopeCount;
    this.quarantinedScopeCount = Math.max(hostCount, trackedCount);
  }

  async refreshStatus(): Promise<SanitizedRuntimeHostSummary> {
    const client = this.requireClient();
    const snap = await client.getStatus();
    this.applyHostStatus(snap);
    return this.getSanitizedSummary();
  }

  async ping(): Promise<{ readonly pong: true; readonly activeOperations: number }> {
    const res = await this.requireClient().ping();
    return { pong: res.pong, activeOperations: res.activeOperations };
  }

  async submitTurn(input: SubmitTurnInput): Promise<RuntimeOperationMeta> {
    const pendingClear = this.pendingScopeClears.get(input.orderingScope);
    if (pendingClear) await pendingClear;
    this.assertScopeNotQuarantined(input.orderingScope);
    const client = this.requireClient();
    this.operationScopes.set(input.operationId, input.orderingScope);
    try {
      const meta = await client.submitTurn(input);
      if (meta.resourceState === 'release_unconfirmed') {
        this.quarantineScope(input.orderingScope, 'Operation reported release_unconfirmed.');
      }
      if (meta.status === 'starting' || meta.status === 'running') {
        this.activeTurnCount = Math.max(this.activeTurnCount, 1);
      }
      await this.refreshStatus().catch(() => undefined);
      return meta;
    } catch (err) {
      const code = (err as Error & { code?: string }).code;
      if (code === 'SCOPE_FENCE_QUARANTINED' || code === 'EPOCH_FENCE_STOP_FAILED') {
        this.observedQuarantinedScopes.add(input.orderingScope);
        this.quarantinedScopeCount = Math.max(this.quarantinedScopeCount, this.listQuarantinedScopes().length);
        await this.refreshStatus().catch(() => undefined);
      }
      throw err;
    }
  }

  sendInput(operationId: string, data: string, endStdin?: boolean): Promise<{ readonly written: boolean }> {
    return this.requireClient().sendInput(operationId, data, endStdin);
  }

  async queryOperation(operationId: string, includeEventsAfterSeq?: number): Promise<QueryOperationResponse> {
    const res = await this.requireClient().queryOperation(operationId, includeEventsAfterSeq);
    if (res.meta?.orderingScope) {
      this.operationScopes.set(operationId, res.meta.orderingScope);
      if (res.meta.resourceState === 'release_unconfirmed') {
        this.quarantineScope(res.meta.orderingScope, 'Operation ended with release_unconfirmed.', operationId);
      }
    }
    if (this.pendingInterrupts.has(operationId)) {
      for (const evt of res.events ?? []) {
        if (evt.type === 'completed' || evt.type === 'failed' || evt.type === 'stopped') this.observeTerminal(operationId, evt);
      }
    }
    if (res.status === 'unknown') {
      await this.refreshStatus().catch(() => undefined);
    }
    return res;
  }

  async subscribe(
    operationId: string,
    onEvent: (evt: RuntimeJournalEvent) => void,
    afterSeq = 0,
  ): Promise<SubscribeResponse & { unsubscribe: () => void }> {
    const client = this.requireClient();
    const entry: SubscriptionEntry = {
      operationId,
      onEvent,
      lastSeenSeq: afterSeq,
    };
    const wrapped = (evt: RuntimeJournalEvent) => {
      if (evt.seq <= entry.lastSeenSeq) return;
      entry.lastSeenSeq = evt.seq;
      if (evt.type === 'completed' || evt.type === 'failed' || evt.type === 'stopped') {
        this.observeTerminal(operationId, evt);
        if (this.activeTurnCount > 0) {
          this.activeTurnCount = Math.max(0, this.activeTurnCount - 1);
        }
        void this.refreshStatus().catch(() => undefined);
      }
      entry.onEvent(evt);
    };
    const sub = await client.subscribe(operationId, wrapped, afterSeq);
    entry.activeUnsubscribe = sub.unsubscribe;
    this.subscriptions.add(entry);
    return {
      subscribed: sub.subscribed,
      replayedCount: sub.replayedCount,
      status: sub.status,
      ...(sub.pendingControls ? { pendingControls: sub.pendingControls } : {}),
      unsubscribe: () => {
        entry.activeUnsubscribe?.();
        entry.activeUnsubscribe = undefined;
        this.subscriptions.delete(entry);
      },
    } satisfies SubscribeResponse & { unsubscribe: () => void };
  }

  async stopTurn(operationId: string, reason?: string): Promise<StopTurnResponse> {
    const res = await this.requireClient().stopTurn(operationId, reason);
    if (!res.resourcesReleased && (res.stopped || res.executionEnded)) {
      const scope = this.operationScopes.get(operationId);
      if (scope) {
        this.quarantineScope(scope, 'stopTurn completed with release_unconfirmed.');
      }
    }
    await this.refreshStatus().catch(() => undefined);
    return res;
  }

  // --- Protocol-real v3 typed session RPCs ---

  acquireSession(input: AcquireSessionInput): Promise<SessionRpcSnapshot> {
    return this.requireClient().acquireSession(input);
  }

  openSession(input: OpenSessionInput): Promise<SessionRpcSnapshot> {
    return this.requireClient().openSession(input);
  }

  async dispatchSessionTurn(input: DispatchSessionTurnInput): Promise<RuntimeOperationMeta> {
    const pendingClear = this.pendingScopeClears.get(input.orderingScope);
    if (pendingClear) await pendingClear;
    this.assertScopeNotQuarantined(input.orderingScope);
    const client = this.requireClient();
    this.operationScopes.set(input.operationId, input.orderingScope);
    try {
      const meta = await client.dispatchSessionTurn(input);
      if (meta.resourceState === 'release_unconfirmed') {
        this.quarantineScope(input.orderingScope, 'Session turn reported release_unconfirmed.');
      }
      if (meta.status === 'starting' || meta.status === 'running') {
        this.activeTurnCount = Math.max(this.activeTurnCount, 1);
      }
      await this.refreshStatus().catch(() => undefined);
      return meta;
    } catch (err) {
      const code = (err as Error & { code?: string }).code;
      if (code === 'SCOPE_FENCE_QUARANTINED' || code === 'EPOCH_FENCE_STOP_FAILED') {
        this.observedQuarantinedScopes.add(input.orderingScope);
        this.quarantinedScopeCount = Math.max(this.quarantinedScopeCount, this.listQuarantinedScopes().length);
        await this.refreshStatus().catch(() => undefined);
      }
      throw err;
    }
  }

  respondControl(input: RespondControlInput): Promise<RespondControlResponse> {
    return this.requireClient().respondControl(input);
  }

  async cancelSessionTurn(input: CancelSessionTurnInput): Promise<CancelSessionTurnResponse> {
    const client = this.requireClient();
    const id = input.operationId, scope = this.operationScopes.get(id);
    const first = !!scope && input.cooperative === true && !this.pendingInterrupts.has(id);
    if (first) this.pendingInterrupts.set(id, scope);
    let res: CancelSessionTurnResponse;
    try { res = await client.cancelSessionTurn(input); }
    catch (err) {
      if (scope && this.pendingInterrupts.get(id) === scope) this.quarantineScope(scope, 'The interrupt could not be confirmed.', id);
      throw err;
    }
    if (res.executionEnded && res.resourcesReleased) this.pendingInterrupts.delete(id);
    else if (!res.resourcesReleased && (res.cancelled || res.executionEnded)) {
      // A cooperative receipt alone says nothing about final release. Only the matching
      // terminal event (including reconnect replay) can settle the pending interrupt.
      if (scope && !(input.cooperative && res.cooperative)) {
        this.pendingInterrupts.delete(id);
        this.quarantineScope(scope, 'cancelSessionTurn completed with release_unconfirmed.');
      }
    } else if (first && !res.cancelled) this.pendingInterrupts.delete(id);
    await this.refreshStatus().catch(() => undefined);
    return res;
  }

  renameSession(input: RenameSessionInput): Promise<RenameSessionResponse> {
    return this.requireClient().renameSession(input);
  }

  closeSession(input: CloseSessionInput): Promise<CloseSessionResponse> {
    return this.requireClient().closeSession(input);
  }

  respondHostTool(input: RespondHostToolInput): Promise<RespondHostToolResponse> {
    return this.requireClient().respondHostTool(input);
  }

  replayToolReceipts(operationId?: string): Promise<number> {
    return this.requireClient().replayToolReceipts(operationId);
  }

  finalizeReattachedTools(operationId: string): Promise<FinalizeReattachedToolsResponse> {
    return this.requireClient().finalizeReattachedTools(operationId);
  }

  async getHostStatus(): Promise<RuntimeHostStatusSnapshot> {
    return this.requireClient().getStatus();
  }

  /**
   * Disconnects the IPC client socket without terminating the out-of-process `lattice-runtime-host`
   * child process so running turns survive across service disconnects and reconnects.
   */
  disconnect(): void {
    this.ipcClient?.disconnect();
  }

  /**
   * Reconnects the authenticated IPC channel to the running out-of-process host, refreshes host counters,
   * re-binds turn-scoped host-tool handlers, and transparently re-subscribes all active listeners from their last `seq`.
   */
  async reconnect(): Promise<void> {
    if (!this.endpoint || !this.authToken) {
      throw Object.assign(new Error('No runtime-host endpoint available for reconnect.'), { code: 'RUNTIME_HOST_UNAVAILABLE' });
    }
    this.shuttingDown = false;
    if (!this.ipcClient) {
      this.ipcClient = new RuntimeHostClient({
        endpoint: this.endpoint,
        authToken: this.authToken,
        clientId: this.options.clientId ?? `supervised-svc-${process.pid}-${crypto.randomBytes(3).toString('hex')}`,
        ...supervisedRequestTimeouts(this.options.requestTimeoutMs),
        toolReceiptDir: this.resolvedToolReceiptDir(),
        onDisconnect: (info) => {
          const effectiveInfo = { intentional: Boolean(info?.intentional || this.shuttingDown) };
          for (const fn of [...this.disconnectListeners]) {
            try { fn(effectiveInfo); } catch { /* ignore */ }
          }
        },
      });
    }
    await this.ipcClient.reconnect();
    this.bindAllHostToolHandlers();
    this._fallbackReason = undefined;
    await this.refreshStatus().catch(() => undefined);

    for (const entry of [...this.subscriptions]) {
      entry.activeUnsubscribe?.();
      const wrapped = (evt: RuntimeJournalEvent) => {
        if (evt.seq <= entry.lastSeenSeq) return;
        entry.lastSeenSeq = evt.seq;
        if (evt.type === 'completed' || evt.type === 'failed' || evt.type === 'stopped') {
          this.observeTerminal(entry.operationId, evt);
          void this.refreshStatus().catch(() => undefined);
        }
        entry.onEvent(evt);
      };
      const sub = await this.ipcClient.subscribe(entry.operationId, wrapped, entry.lastSeenSeq);
      entry.activeUnsubscribe = sub.unsubscribe;
    }
  }

  /**
   * Conservative startup reconciliation bridging the out-of-process host journal into SQLite `LatticeDbClient`,
   * updating sanitized `uncertainCount` and `quarantinedScopeCount` from both host and DB state.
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
    const client = this.requireClient();
    const report = await client.reconcileOutboxWithDb(db, options);
    const uncertainItems = await db.listUncertainOutbox().catch(() => report.manualResolutionRequired);
    this.dbUncertainCount = Math.max(report.remainedUncertain, uncertainItems.length);
    await this.refreshStatus().catch(() => undefined);
    return report;
  }

  async claudeWriter(sessionId: string, nativeId: string): Promise<ClaudeWriterResponse> {
    return this.requireClient().claudeWriter(sessionId, nativeId);
  }

  async listSessions(): Promise<ListSessionsResponse> {
    return this.requireClient().listSessions();
  }

  /**
   * Sanitized summary matching `SanitizedRuntimeHostSummary` in `shared/native-architecture-contracts.ts`.
   * Strictly OMITS raw PIDs, pipe/socket names, unredacted stderr tails, and credentials.
   */
  getSanitizedSummary(): SanitizedRuntimeHostSummary {
    const connected = this.connected;
    const uncertainCount = Math.max(this.hostUncertainCount, this.dbUncertainCount);
    const quarantinedScopeCount = Math.max(this.quarantinedScopeCount, this.listQuarantinedScopes().length);
    return {
      connected,
      inProcess: false,
      survivesServiceRestart: connected && !this._fallbackReason && this._survivesServiceRestart,
      activeTurnCount: this.activeTurnCount,
      uncertainCount,
      quarantinedScopeCount,
      ...(this._fallbackReason ? { fallbackReason: this._fallbackReason } : {}),
    };
  }

  /**
   * Cleanly shuts down the supervised out-of-process host (default) or detaches from it while leaving
   * the host running (`leaveHostRunning: true`, e.g., across a service restart).
   */
  async shutdown(options?: { readonly leaveHostRunning?: boolean }): Promise<void> {
    this.shuttingDown = true;
    for (const entry of [...this.subscriptions]) {
      entry.activeUnsubscribe?.();
      entry.activeUnsubscribe = undefined;
    }
    this.subscriptions.clear();

    if (options?.leaveHostRunning) {
      if (this.ipcClient?.connected) {
        // Drain any in-flight host-tool callbacks before detaching so tools finishing during planned
        // restart still deliver `respondHostTool` instead of failing as disconnected.
        await this.ipcClient.drainInFlightHostTools(5_000).catch(() => undefined);
      }
      let detachConfirmed = true;
      if (this.options.persistAcrossRestart) {
        const detachRes = this.ipcClient?.connected
          ? await this.ipcClient.detachForRestart(this.options.orphanGraceMs).catch(() => undefined)
          : undefined;
        detachConfirmed = Boolean(detachRes?.detached);
      }
      let jobReleased = detachConfirmed;
      if (jobReleased && process.platform === 'win32') {
        if (!this.hostJobKey || !this.processHost) {
          jobReleased = false;
        } else {
          const rel = await this.processHost.release(this.hostJobKey).catch(() => 'kept' as const);
          if (rel === 'released') {
            this.hostJobKey = undefined;
          } else {
            jobReleased = false;
          }
        }
      }
      if (jobReleased) {
        this.disconnect();
        this.ipcClient = undefined;
        for (const entry of this.hostToolHandlers.values()) {
          entry.unbind?.();
          entry.unbind = undefined;
        }
        this.hostToolHandlers.clear();
        for (const entry of this.sessionCallbackHandlers.values()) {
          entry.unbind?.();
          entry.unbind = undefined;
        }
        this.sessionCallbackHandlers.clear();
        if (this.hostChild) {
          try { this.hostChild.stdout?.destroy(); } catch { /* ignore */ }
          try { this.hostChild.stderr?.destroy(); } catch { /* ignore */ }
          try { this.hostChild.unref(); } catch { /* ignore */ }
        }
        if (this.ownsProcessHost && this.processHost) {
          await this.processHost.shutdown().catch(() => undefined);
          this.processHost = undefined;
        }
        this._custodyMode = 'none';
        return;
      }
    }

    for (const entry of this.hostToolHandlers.values()) {
      entry.unbind?.();
      entry.unbind = undefined;
    }
    this.hostToolHandlers.clear();
    for (const entry of this.sessionCallbackHandlers.values()) {
      entry.unbind?.();
      entry.unbind = undefined;
    }
    this.sessionCallbackHandlers.clear();

    const child = this.hostChild;
    const reattachedPid = this.reattachedHostPid;
    const ownedIdentity = this.ownedHostIdentity;
    const reattachedIdentity = this.reattachedHostIdentity;
    if (this.ipcClient) {
      await this.ipcClient.shutdownHost().catch(() => undefined);
      this.ipcClient.disconnect();
      this.ipcClient = undefined;
    }
    let targetPid: number | undefined;
    if (child) {
      targetPid = child.pid;
      await waitForHostChildExit(child, 2_500);
      if (this.hostJobKey && this.processHost) {
        await this.processHost.terminateTree(this.hostJobKey, { adopt: false }).catch(() => undefined);
        this.hostJobKey = undefined;
      }
      if (!hostChildExited(child)) {
        try { child.kill('SIGKILL'); } catch { /* ignore */ }
      }
      if (child.pid && isHostProcessAlive(child.pid)) {
        await terminateVerifiedHostProcess(ownedIdentity, 2_000);
      }
    } else if (reattachedPid && reattachedPid > 0) {
      targetPid = reattachedPid;
      const gone = await waitForPidExit(reattachedPid, 2_500);
      if (this.hostJobKey && this.processHost) {
        await this.processHost.terminateTree(this.hostJobKey, { adopt: false }).catch(() => undefined);
        this.hostJobKey = undefined;
      }
      if (!gone && isHostProcessAlive(reattachedPid)) {
        await terminateVerifiedHostProcess(reattachedIdentity, 2_000);
      }
    } else if (this.hostJobKey && this.processHost) {
      await this.processHost.terminateTree(this.hostJobKey, { adopt: false }).catch(() => undefined);
      this.hostJobKey = undefined;
    }
    if (!targetPid || !isHostProcessAlive(targetPid)) {
      removeHostDescriptor(this.activeDescriptorPath, this.endpoint);
    }
    if (this.ownsProcessHost && this.processHost) {
      await this.processHost.shutdown().catch(() => undefined);
      this.processHost = undefined;
    }
    this.hostChild = undefined;
    this.reattachedHostPid = undefined;
    this.reattachedHostIdentity = undefined;
    this.ownedHostIdentity = undefined;
    this.activeDescriptorPath = undefined;
    this._custodyMode = 'none';
    this._reattached = false;
    this._survivesServiceRestart = false;
    this.activeTurnCount = 0;
  }
}
