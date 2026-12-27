import { spawn as nodeSpawn, type ChildProcess } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import type net from 'node:net';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import type * as NodePty from 'node-pty';
import type { IPty } from 'node-pty';
import {
  createProcessHost,
  sanitizeSpawnEnv,
  type ProcessHost,
  type CreateProcessHostOptions,
} from '../process/host.js';
import {
  areHostBuildsCompatible,
  clampOrphanGraceMs,
  connectAndProvePipeClient,
  HOST_DESCRIPTOR_VERSION,
  inspectProcessIdentity,
  hostChildExited,
  isHostProcessAlive,
  waitForHostChildExit,
  readAndVerifyHostDescriptor,
  removeHostDescriptor,
  resolveCurrentHostBuildId,
  retireIncompatibleHost,
  terminalHostDescriptorPath,
  terminateVerifiedHostProcess,
  verifyWindowsPipeServer,
  waitForPidExit,
  writeHostDescriptor,
} from '../runtime-host/host-descriptor.js';
import {
  attachFramedSocket,
  connectLocalIpc,
  createLocalIpcEndpoint,
  type FramedSocketWriter,
} from '../runtime-host/transport.js';
import { closeConptySafely } from './terminal-host-process.js';
import {
  buildTerminalShellEnv,
  TERMINAL_HOST_PROTOCOL_VERSION,
  TERMINAL_HOST_SCROLLBACK_CHARS,
  type TerminalHostEventFrame,
  type TerminalHostResponse,
  type TerminalHostSessionInfo,
  type TerminalHostTelemetry,
} from './terminal-host-protocol.js';

export interface SupervisedTerminalHostOptions {
  readonly processHost?: ProcessHost;
  readonly processHostOptions?: CreateProcessHostOptions;
  readonly startupTimeoutMs?: number;
  readonly requestTimeoutMs?: number;
  readonly simulateHostStartFailure?: boolean;
  /** Test/packaging seam: explicit path to the terminal-host entry script (defaults to sibling terminal-host-process.{ts,js}). */
  readonly hostScriptPath?: string;
  /** Test/packaging seam: override how the Node host executable is resolved (defaults to resolveNodeHostExecutable()). */
  readonly nodeHostOptions?: ResolveNodeHostOptions;
  /** Test/diagnostic hook: lines written by the real child process to its own OS stderr fd after ready. */
  readonly diagnosticStderrLines?: readonly string[];
  /** Application data directory used to store the owner-only `terminal-host.key` attach descriptor. */
  readonly dataDir?: string;
  /**
   * Checkpoint C1: when true (with `dataDir` or `descriptorPath`), writes `terminal-host.key`,
   * arms a bounded orphan-grace timer on detach-restart, and reattaches across service restarts.
   * Defaults to `false` so standalone unit tests stay isolated unless opted in.
   */
  readonly persistAcrossRestart?: boolean;
  /** Bounded grace window (ms) before a detached terminal host self-terminates if no service restarts. */
  readonly orphanGraceMs?: number;
  /** Explicit override for the owner-only attach descriptor path (defaults to `<dataDir>/native-hosts/terminal-host.key`). */
  readonly descriptorPath?: string;
  /** Optional parent-PID poll interval (ms) inside the host process (primarily for fast deterministic tests). */
  readonly parentPollMs?: number;
  /** Expected build identity for restart-attach compatibility (defaults to this module's build manifest or `'source'`). */
  readonly buildId?: string;
  /** Test seam: spawn terminal-host with inner per-session job broker disabled to verify Fault #3 detach refusal. */
  readonly disableInnerBrokerForTest?: boolean;
}

export interface ResolveNodeHostOptions {
  readonly isElectron?: boolean;
  readonly execPath?: string;
}

export interface ResolvedNodeHostExecutable {
  readonly execPath: string;
  readonly envOverrides: Readonly<Record<string, string>>;
  readonly source: 'process-execPath' | 'electron-run-as-node';
}

function canonicalOwnExecPath(execPath: string): string {
  try {
    return fs.realpathSync(execPath);
  } catch {
    return execPath;
  }
}

/**
 * Resolves the Node executable used to spawn `terminal-host-process.{ts,js}`.
 * Always runs on the app's own Node runtime — never searches PATH for an external `node.exe`:
 * - Outside Electron: `process.execPath` is already Node.
 * - Inside Electron (`Boolean(process.versions.electron)`): spawns the app's own `process.execPath`
 *   with `ELECTRON_RUN_AS_NODE=1` (matching `server/collab/supervisor.ts` and ensuring exact ABI
 *   compatibility with the packaged `node-pty` binary and zero PATH hijacking).
 */
export function resolveNodeHostExecutable(options: ResolveNodeHostOptions = {}): ResolvedNodeHostExecutable {
  const isElectron = options.isElectron ?? Boolean(process.versions.electron);
  const execPath = canonicalOwnExecPath(options.execPath ?? process.execPath);
  if (!isElectron) {
    return { execPath, envOverrides: {}, source: 'process-execPath' };
  }
  return {
    execPath,
    envOverrides: { ELECTRON_RUN_AS_NODE: '1' },
    source: 'electron-run-as-node',
  };
}

export interface ResolvedTerminalHostEntry {
  readonly scriptPath: string;
  readonly exists: boolean;
  readonly isTypeScript: boolean;
  readonly nodeArgs: readonly string[];
}

/**
 * Resolves the terminal-host entry script and Node launch arguments.
 * When running from compiled `dist/` (`.js` module), resolves sibling `terminal-host-process.js`
 * and launches with plain `node` (zero `tsx` or `--experimental-strip-types` flags).
 */
export function resolveTerminalHostEntry(
  moduleFilePath: string,
  explicitScriptPath?: string,
): ResolvedTerminalHostEntry {
  let scriptPath: string;
  if (explicitScriptPath) {
    scriptPath = path.resolve(explicitScriptPath);
  } else {
    const thisDir = path.dirname(moduleFilePath);
    const tsCandidate = path.join(thisDir, 'terminal-host-process.ts');
    const jsCandidate = path.join(thisDir, 'terminal-host-process.js');
    scriptPath = moduleFilePath.endsWith('.ts') && fs.existsSync(tsCandidate) ? tsCandidate : jsCandidate;
  }
  const exists = fs.existsSync(scriptPath);
  const isTypeScript = scriptPath.endsWith('.ts');
  const nodeArgs: readonly string[] = isTypeScript
    ? ['--experimental-strip-types', '--input-type=module', '-e', `
          import { registerHooks } from 'node:module';
          import fs from 'node:fs';
          import { fileURLToPath } from 'node:url';
          registerHooks({
            resolve(specifier, context, nextResolve) {
              if (specifier.endsWith('.js') && (specifier.startsWith('./') || specifier.startsWith('../')) && context.parentURL) {
                const candidate = new URL(specifier.slice(0, -3) + '.ts', context.parentURL);
                if (fs.existsSync(fileURLToPath(candidate))) {
                  return { url: candidate.href, shortCircuit: true };
                }
              }
              return nextResolve(specifier, context);
            },
          });
          const mod = await import(${JSON.stringify(pathToFileURL(scriptPath).href)});
          await mod.runTerminalHostMain();
        `]
    : [scriptPath];
  return { scriptPath, exists, isTypeScript, nodeArgs };
}

export interface TerminalEventCallbacks {
  readonly onData?: (chunk: string) => void;
  readonly onExit?: (exitCode: number) => void;
}

interface PendingRpc {
  resolve: (value: unknown) => void;
  reject: (err: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

interface FallbackLiveSession {
  info: TerminalHostSessionInfo;
  readonly pty: IPty;
  scrollback: string;
  readonly listeners: Set<TerminalEventCallbacks>;
  closed: boolean;
}

/**
 * Supervised out-of-process terminal host client (`lattice-terminal-host`).
 * - Hosts `node-pty` in a supervised child Node process with verified Win32 `terminal_interactive` Job custody
 *   (or POSIX PGID isolation on non-Windows) established before readiness; on custody failure the supervised child
 *   is killed and the client drops to the in-process `node-pty` fallback (which carries no Win32 job custody).
 * - Captures **real native stderr** from the terminal host child process.
 * - Supports UI view detach/reattach with scrollback replay.
 * - Falls back deterministically on startup failure to a serialized in-process `node-pty` fallback
 *   (with `closeConptySafely`, separate from `server/terminal/manager.ts`).
 */
export class SupervisedTerminalHostClient {
  private readonly options: SupervisedTerminalHostOptions;
  private processHost: ProcessHost | undefined;
  private ownsProcessHost = false;
  private hostChild: ChildProcess | undefined;
  private hostJobKey: string | undefined;
  private endpoint: string | undefined;
  private authToken: string | undefined;
  private socket: net.Socket | undefined;
  private writer: FramedSocketWriter | undefined;
  private nextId = 1;
  private readonly pending = new Map<number, PendingRpc>();
  private readonly listeners = new Map<string, Set<TerminalEventCallbacks>>();
  private readonly hostLostListeners = new Set<(reason: string) => void>();
  private backend: 'terminal-host' | 'in-process-fallback' = 'in-process-fallback';
  private custodyMode: 'win32-job' | 'posix-pgid' | 'in-process-fallback' = 'in-process-fallback';
  private started = false;
  private shuttingDown = false;
  private reattached = false;
  private survivesServiceRestart = false;
  private innerJobCustody = false;
  private reattachedHostPid: number | undefined;
  private reattachedHostIdentity: { readonly pid: number; readonly createdAt?: string; readonly executable?: string } | undefined;
  private ownedHostIdentity: { readonly pid: number; readonly createdAt?: string; readonly executable?: string } | undefined;
  private activeDescriptorPath: string | undefined;
  private retiredIncompatibleHost: { readonly reason: string; readonly previousProtocolVersion: number; readonly retired: boolean } | undefined;
  private fallbackReason: string | undefined;
  private readonly nativeStderrTail: string[] = [];
  private nativeStderrCount = 0;
  private attachConsoleErrorCount = 0;

  // In-process fallback state (used only when backend === 'in-process-fallback').
  private fallbackPtyMod: typeof NodePty | undefined;
  private readonly fallbackSessions = new Map<string, FallbackLiveSession>();

  constructor(options: SupervisedTerminalHostOptions = {}) {
    this.options = options;
    this.processHost = options.processHost;
    this.ownsProcessHost = !options.processHost;
  }

  isHostAlive(): boolean {
    if (!this.started || this.shuttingDown || this.backend !== 'terminal-host') {
      return false;
    }
    if (this.hostChild) {
      return !hostChildExited(this.hostChild) && !this.hostChild.killed;
    }
    return this.reattached && !!this.socket && !this.socket.destroyed;
  }

  isReattached(): boolean {
    return this.reattached;
  }

  getRetiredIncompatibleHost(): { readonly reason: string; readonly previousProtocolVersion: number; readonly retired: boolean } | undefined {
    return this.retiredIncompatibleHost;
  }

  private resolvedBuildId(): string {
    return this.options.buildId ?? resolveCurrentHostBuildId(path.dirname(fileURLToPath(import.meta.url)));
  }

  isConnected(): boolean {
    return this.isHostAlive() && !!this.writer && !this.writer.destroyed;
  }

  private resolvedDescriptorPath(): string | undefined {
    if (this.options.descriptorPath) return this.options.descriptorPath;
    if (this.options.dataDir) return terminalHostDescriptorPath(this.options.dataDir);
    return undefined;
  }

  onHostLost(listener: (reason: string) => void): () => void {
    this.hostLostListeners.add(listener);
    return () => {
      this.hostLostListeners.delete(listener);
    };
  }

  removeSessionListener(sessionId: string, callbacks: TerminalEventCallbacks): void {
    const set = this.listeners.get(sessionId);
    if (!set) return;
    set.delete(callbacks);
    if (set.size === 0) this.listeners.delete(sessionId);
  }

  getTelemetry(): TerminalHostTelemetry {
    const pid = this.hostChild?.pid ?? this.reattachedHostPid;
    return {
      backend: this.backend,
      custodyMode: this.custodyMode,
      ...(pid ? { hostPid: pid } : {}),
      nativeStderrCount: this.nativeStderrCount,
      attachConsoleErrorCount: this.attachConsoleErrorCount,
      nativeStderrTail: [...this.nativeStderrTail],
      ...(this.fallbackReason ? { fallbackReason: this.fallbackReason } : {}),
      ...(this.survivesServiceRestart && this.backend === 'terminal-host' ? { survivesServiceRestart: true } : {}),
      ...(this.reattached && this.backend === 'terminal-host' ? { reattached: true } : {}),
    };
  }

  private recordStderrChunk(text: string): void {
    const lines = text.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
    for (const line of lines) {
      this.nativeStderrCount += 1;
      if (/AttachConsole failed/i.test(line)) {
        this.attachConsoleErrorCount += 1;
      }
      this.nativeStderrTail.push(line.slice(0, 500));
      if (this.nativeStderrTail.length > 50) this.nativeStderrTail.shift();
    }
  }

  async start(): Promise<void> {
    if (this.options.simulateHostStartFailure) {
      this.engageFallback('Simulated terminal-host startup failure.');
      this.started = true;
      return;
    }

    const entry = resolveTerminalHostEntry(fileURLToPath(import.meta.url), this.options.hostScriptPath);
    if (!entry.exists) {
      const scriptName = path.basename(entry.scriptPath) || 'terminal-host-process.js';
      this.engageFallback(`Terminal host entry script '${scriptName}' is missing; fell back to in-process node-pty.`);
      this.started = true;
      return;
    }

    try {
      if (!this.processHost) {
        this.processHost = await createProcessHost(this.options.processHostOptions);
      }

      const resolvedNode = resolveNodeHostExecutable(this.options.nodeHostOptions);
      const expectedBuildId = this.resolvedBuildId();
      this.retiredIncompatibleHost = undefined;
      const descPath = this.options.persistAcrossRestart ? this.resolvedDescriptorPath() : undefined;
      const expectedDataDir = this.options.dataDir ?? (descPath ? path.dirname(path.dirname(descPath)) : undefined);
      if (this.options.persistAcrossRestart && descPath && expectedDataDir) {
        const verified = await readAndVerifyHostDescriptor(descPath, {
          kind: 'terminal-host',
          protocolVersion: TERMINAL_HOST_PROTOCOL_VERSION,
          expectedBuildId,
          dataDir: expectedDataDir,
          expectedExecutable: resolvedNode.execPath,
        });
        if (verified.ok) {
          const pipeCheck = await verifyWindowsPipeServer(verified.descriptor.endpoint, {
            pid: verified.descriptor.hostPid,
            ...(verified.descriptor.hostCreatedAt ? { createdAt: verified.descriptor.hostCreatedAt } : {}),
            executable: verified.descriptor.hostExecutable ?? resolvedNode.execPath,
          });
          if (!pipeCheck.ok) {
            // Forged or mismatched pipe server: refuse without contacting or killing any process.
            removeHostDescriptor(descPath, verified.descriptor.endpoint);
          } else {
            this.endpoint = verified.descriptor.endpoint;
            this.authToken = verified.descriptor.authToken;
            let attachedJobKey: string | undefined;
            let authenticatedVerifiedHost = false;
            let pidMismatch = false;
            let buildMismatch = false;
            let innerCustody = false;
            try {
              const helloRes = await this.connectSocket({ deferControllerClaim: true });
              if (helloRes?.hostPid !== verified.descriptor.hostPid) {
                pidMismatch = true;
                throw new Error(`Terminal host hello hostPid mismatch (expected ${verified.descriptor.hostPid}, got ${String(helloRes?.hostPid)}).`);
              }
              authenticatedVerifiedHost = true;
              if (!areHostBuildsCompatible(helloRes?.buildId, expectedBuildId)) {
                buildMismatch = true;
                throw new Error(`Terminal host hello buildId mismatch (expected ${expectedBuildId}, got ${String(helloRes?.buildId)}).`);
              }
              const pingRes = await this.rpc<{ pong?: boolean; hostPid?: number; buildId?: string; innerJobCustody?: boolean }>('ping', {}, 4_000);
              if (pingRes?.hostPid !== verified.descriptor.hostPid) {
                pidMismatch = true;
                throw new Error(`Terminal host ping hostPid mismatch (expected ${verified.descriptor.hostPid}, got ${String(pingRes?.hostPid)}).`);
              }
              if (!areHostBuildsCompatible(pingRes?.buildId, expectedBuildId)) {
                buildMismatch = true;
                throw new Error(`Terminal host ping buildId mismatch (expected ${expectedBuildId}, got ${String(pingRes?.buildId)}).`);
              }
              innerCustody = Boolean(pingRes?.innerJobCustody);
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
                if (typeof hostWithReown?.reownTerminal !== 'function') {
                  throw new Error(`ProcessHost backend '${this.processHost?.health().backend ?? 'unknown'}' does not support Win32 reownTerminal custody.`);
                }
                if (!verified.descriptor.hostCreatedAtNs || !verified.descriptor.spawnedByPid) {
                  throw new Error('Terminal host descriptor missing hostCreatedAtNs or spawnedByPid required for verified Win32 re-custody.');
                }
                const jobKey = `terminal-host-${verified.descriptor.hostPid}-${Date.now()}`;
                const attached = await hostWithReown.reownTerminal(
                  jobKey,
                  verified.descriptor.hostPid,
                  verified.descriptor.hostExecutable ?? resolvedNode.execPath,
                  verified.descriptor.hostCreatedAtNs,
                  verified.descriptor.spawnedByPid,
                  process.pid,
                  { adoptDescendants: !innerCustody },
                );
                if (!attached || attached.result !== 'attached') {
                  throw new Error(`Win32 terminal-host reattach custody failed (${String(attached?.result ?? 'no_response')}).`);
                }
                attachedJobKey = jobKey;
                this.hostJobKey = jobKey;
                this.custodyMode = 'win32-job';
              } else {
                this.custodyMode = 'posix-pgid';
              }
              const challenge = await this.rpc<{ required?: boolean; verifyPipe?: string; challengeNonce?: string }>(
                'claimChallenge',
                {},
                4_000,
              );
              if (challenge?.required && challenge.verifyPipe && challenge.challengeNonce) {
                await connectAndProvePipeClient(challenge.verifyPipe, challenge.challengeNonce, 4_000);
              }
              const controllerId = await inspectProcessIdentity(process.pid);
              const claimRes = await this.rpc<{ claimed?: boolean; hostPid?: number }>(
                'claimController',
                {
                  controllerPid: process.pid,
                  ...(controllerId.createdAt ? { controllerCreatedAt: controllerId.createdAt } : {}),
                  ...(controllerId.executable ? { controllerExecutable: controllerId.executable } : {}),
                  ...(challenge?.challengeNonce ? { challengeNonce: challenge.challengeNonce } : {}),
                },
                4_000,
              );
              if (claimRes?.hostPid !== verified.descriptor.hostPid) {
                pidMismatch = true;
                throw new Error(`Terminal host claimController hostPid mismatch (expected ${verified.descriptor.hostPid}, got ${String(claimRes?.hostPid)}).`);
              }
              this.innerJobCustody = innerCustody;
              this.reattached = true;
              this.reattachedHostPid = verified.descriptor.hostPid;
              this.reattachedHostIdentity = {
                pid: verified.descriptor.hostPid,
                ...(verified.descriptor.hostCreatedAt ? { createdAt: verified.descriptor.hostCreatedAt } : {}),
                ...(verified.descriptor.hostExecutable ? { executable: verified.descriptor.hostExecutable } : {}),
              };
              this.activeDescriptorPath = descPath;
              this.survivesServiceRestart = true;
              this.backend = 'terminal-host';
              this.started = true;
              return;
            } catch {
              // Never force-terminate an un-owned descriptor PID on failed reattach.
              // Cooperative shutdown is sent only to a pipe-server-verified & authenticated host;
              // job termination runs only when we genuinely acquired Win32 job custody (`attachedJobKey`).
              if (authenticatedVerifiedHost && !pidMismatch) {
                if (this.writer && !this.writer.destroyed) {
                  await this.rpc('shutdown', {}, 2_000).catch(() => undefined);
                }
                this.disconnectViewSocket();
                if (attachedJobKey && this.processHost) {
                  await this.processHost.terminateTree(attachedJobKey, { adopt: !innerCustody }).catch(() => undefined);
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
                this.disconnectViewSocket();
                removeHostDescriptor(descPath, verified.descriptor.endpoint);
              }
              this.endpoint = undefined;
              this.authToken = undefined;
            }
          }
        } else if (verified.incompatible && verified.descriptor) {
          const oldDesc = verified.descriptor;
          const retired = await retireIncompatibleHost({
            descPath,
            descriptor: oldDesc,
            expectedExecutable: resolvedNode.execPath,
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
              const retireKey = `terminal-host-retire-${oldDesc.hostPid}-${Date.now()}`;
              const attached = await hostWithReown.reownTerminal(
                retireKey,
                oldDesc.hostPid,
                oldDesc.hostExecutable ?? resolvedNode.execPath,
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

      const endpoint = createLocalIpcEndpoint('lattice-terminal-host');
      const authToken = crypto.randomBytes(32).toString('hex');

      const diagLines = this.options.diagnosticStderrLines
        ?.slice(0, 4)
        .map((line) => line.replace(/[\r\n]+/g, ' ').slice(0, 200))
        .filter(Boolean);

      const persistRestart = Boolean(this.options.persistAcrossRestart && descPath);
      const graceMs = clampOrphanGraceMs(this.options.orphanGraceMs);
      const parentId = persistRestart ? await inspectProcessIdentity(process.pid) : {};
      const child = nodeSpawn(resolvedNode.execPath, [...entry.nodeArgs], {
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true,
        detached: persistRestart || process.platform !== 'win32',
        env: sanitizeSpawnEnv(process.env, {
          explicitOverrides: {
            ...resolvedNode.envOverrides,
            NODE_NO_WARNINGS: '1',
            LATTICE_TERMINAL_HOST_ENDPOINT: endpoint,
            LATTICE_TERMINAL_HOST_AUTH: authToken,
            ...(persistRestart
              ? {
                  LATTICE_TERMINAL_HOST_PERSIST_RESTART: '1',
                  LATTICE_TERMINAL_HOST_ORPHAN_GRACE_MS: String(graceMs),
                  LATTICE_TERMINAL_HOST_DESCRIPTOR_PATH: descPath!,
                  LATTICE_TERMINAL_HOST_PARENT_PID: String(process.pid),
                  ...(parentId.createdAt ? { LATTICE_TERMINAL_HOST_PARENT_CREATED_AT: parentId.createdAt } : {}),
                  ...(parentId.executable ? { LATTICE_TERMINAL_HOST_PARENT_EXE: parentId.executable } : {}),
                  ...(this.options.parentPollMs ? { LATTICE_TERMINAL_HOST_PARENT_POLL_MS: String(this.options.parentPollMs) } : {}),
                }
              : {}),
            ...(diagLines && diagLines.length > 0 ? { LATTICE_TERMINAL_HOST_DIAG_STDERR: diagLines.join('\n') } : {}),
            ...(this.options.buildId ? { LATTICE_TERMINAL_HOST_BUILD_ID: this.options.buildId } : {}),
            ...(this.options.disableInnerBrokerForTest ? { LATTICE_TERMINAL_HOST_DISABLE_INNER_BROKER: '1' } : {}),
            ...(process.env.CARGO_TARGET_DIR ? { CARGO_TARGET_DIR: process.env.CARGO_TARGET_DIR } : {}),
            ...(process.env.LATTICE_PROCESS_BROKER_PATH ? { LATTICE_PROCESS_BROKER_PATH: process.env.LATTICE_PROCESS_BROKER_PATH } : {}),
          },
        }),
      });
      this.hostChild = child;
      this.endpoint = endpoint;
      this.authToken = authToken;

      // Capture real native stderr from the supervised terminal-host child process.
      child.stderr?.on('data', (buf: Buffer) => {
        this.recordStderrChunk(buf.toString('utf8'));
      });

      // A4: Enforce verified custody BEFORE accepting readiness — never swallow custody errors or skip custody.
      let hostCreatedAtNs: string | undefined;
      if (process.platform === 'win32') {
        if (!child.pid) {
          throw new Error('lattice-terminal-host child did not expose a PID for Win32 job custody.');
        }
        const hostWithOwnTerminal = this.processHost as unknown as {
          ownTerminal?: (
            key: string,
            pid: number,
            exe: string,
            ownerPid?: number,
            options?: { readonly adoptDescendants?: boolean },
          ) => Promise<{ result?: string; identity?: { createdAtNs?: string; executablePath?: string } } | undefined>;
        };
        if (typeof hostWithOwnTerminal?.ownTerminal !== 'function') {
          throw new Error(`ProcessHost backend '${this.processHost?.health().backend ?? 'unknown'}' does not support Win32 ownTerminal custody.`);
        }
        const jobKey = `terminal-host-${child.pid}-${Date.now()}`;
        const attached = await hostWithOwnTerminal.ownTerminal(
          jobKey,
          child.pid,
          resolvedNode.execPath,
          process.pid,
          { adoptDescendants: false },
        );
        if (!attached || attached.result !== 'attached') {
          throw new Error(`Win32 terminal-host custody attach failed (${String(attached?.result ?? 'no_response')}).`);
        }
        hostCreatedAtNs = attached.identity?.createdAtNs;
        this.hostJobKey = jobKey;
        this.custodyMode = 'win32-job';
      } else {
        this.custodyMode = 'posix-pgid';
      }

      const timeoutMs = this.options.startupTimeoutMs ?? 12_000;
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
          finish(new Error(`lattice-terminal-host timed out after ${timeoutMs}ms.`));
        }, timeoutMs);
        timer.unref?.();
        const onOut = (chunk: Buffer) => {
          outBuf += chunk.toString('utf8');
          const nl = outBuf.indexOf('\n');
          if (nl < 0) return;
          try {
            const parsed = JSON.parse(outBuf.slice(0, nl).trim()) as { ready?: boolean };
            if (parsed.ready) finish();
          } catch { /* ignore */ }
        };
        const onExit = (code: number | null) => finish(new Error(`lattice-terminal-host exited before ready (code=${code}).`));
        const onErr = (err: Error) => finish(err);
        child.stdout?.on('data', onOut);
        child.once('exit', onExit);
        child.once('error', onErr);
      });

      await this.connectSocket();
      const pingInfo = await this.rpc<{ pong?: boolean; innerJobCustody?: boolean }>('ping', {}, 4_000).catch(() => undefined);
      this.innerJobCustody = Boolean(pingInfo?.innerJobCustody);
      this.backend = 'terminal-host';
      this.started = true;

      if (persistRestart && descPath && expectedDataDir && child.pid) {
        const hostId = await inspectProcessIdentity(child.pid, { host: this.processHost, createdAtNs: hostCreatedAtNs, executable: child.spawnfile });
        this.ownedHostIdentity = {
          pid: child.pid,
          ...(hostId.createdAt ? { createdAt: hostId.createdAt } : {}),
          ...(hostId.executable ? { executable: hostId.executable } : {}),
        };
        const identityValid = process.platform !== 'win32' || Boolean(hostId.createdAt && hostId.executable && hostCreatedAtNs);
        if (identityValid) {
          try {
            writeHostDescriptor(descPath, {
              version: HOST_DESCRIPTOR_VERSION,
              kind: 'terminal-host',
              protocolVersion: TERMINAL_HOST_PROTOCOL_VERSION,
              buildId: expectedBuildId,
              dataDir: expectedDataDir,
              endpoint,
              authToken,
              hostPid: child.pid,
              ...(hostId.createdAt ? { hostCreatedAt: hostId.createdAt } : {}),
              ...(hostCreatedAtNs ? { hostCreatedAtNs } : {}),
              ...(hostId.executable ? { hostExecutable: hostId.executable } : {}),
              spawnedByPid: process.pid,
              startedAt: new Date().toISOString(),
              orphanGraceMs: graceMs,
            });
            this.activeDescriptorPath = descPath;
            this.survivesServiceRestart = true;
          } catch {
            this.survivesServiceRestart = false;
          }
        }
      }

      // Monitor unexpected post-startup host exit so live sessions fail cleanly and future creates fall back.
      child.once('exit', (code, signal) => {
        this.handleUnexpectedHostExit(child, code, signal);
      });
      if (hostChildExited(child) || child.killed) {
        this.handleUnexpectedHostExit(child, child.exitCode, child.signalCode);
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      this.cleanupHostProcess();
      this.engageFallback(`Supervised terminal-host startup failed (${msg}); fell back to in-process node-pty.`);
      this.started = true;
    }
  }

  private handleUnexpectedHostExit(child: ChildProcess | undefined, code: number | null, signal: NodeJS.Signals | null): void {
    if (this.shuttingDown || (child && this.hostChild !== child)) return;
    this.hostChild = undefined;
    this.reattached = false;
    this.reattachedHostPid = undefined;
    this.survivesServiceRestart = false;
    this.disconnectViewSocket();
    if (this.hostJobKey && this.processHost) {
      const jobKey = this.hostJobKey;
      this.hostJobKey = undefined;
      void this.processHost.terminateTree(jobKey).catch(() => undefined);
    }
    removeHostDescriptor(this.activeDescriptorPath, this.endpoint);
    const reason = `Supervised terminal-host exited unexpectedly (code=${code ?? 'null'}, signal=${signal ?? 'null'}); fell back to in-process node-pty.`;
    this.engageFallback(reason);
    for (const listener of [...this.hostLostListeners]) {
      try { listener(reason); } catch { /* ignore */ }
    }
    for (const [sid, set] of [...this.listeners]) {
      this.listeners.delete(sid);
      for (const cb of [...set]) {
        try { cb.onExit?.(-1); } catch { /* ignore */ }
      }
    }
  }

  private engageFallback(reason: string): void {
    this.backend = 'in-process-fallback';
    this.custodyMode = 'in-process-fallback';
    this.fallbackReason = reason;
  }

  private async connectSocket(
    options?: { readonly deferControllerClaim?: boolean },
  ): Promise<{ readonly authenticated?: boolean; readonly hostPid?: number; readonly buildId?: string }> {
    if (!this.endpoint || !this.authToken) throw new Error('Terminal host endpoint not initialized.');
    const socket = await connectLocalIpc(this.endpoint, 5000);
    this.socket = socket;
    this.writer = attachFramedSocket(socket, {
      onFrame: (raw) => this.handleFrame(raw),
      onClose: () => this.onSocketClose(),
    }, { protocolVersion: TERMINAL_HOST_PROTOCOL_VERSION });
    const defer = Boolean(options?.deferControllerClaim);
    const controllerId = !defer && this.options.persistAcrossRestart ? await inspectProcessIdentity(process.pid) : {};
    return this.rpc<{ authenticated?: boolean; hostPid?: number; buildId?: string }>('hello', {
      authToken: this.authToken,
      clientId: `svc-${process.pid}`,
      ...(defer ? { deferControllerClaim: true } : {}),
      ...(!defer && this.options.persistAcrossRestart
        ? {
            controllerPid: process.pid,
            ...(controllerId.createdAt ? { controllerCreatedAt: controllerId.createdAt } : {}),
            ...(controllerId.executable ? { controllerExecutable: controllerId.executable } : {}),
          }
        : {}),
    });
  }

  disconnectViewSocket(): void {
    const s = this.socket;
    this.socket = undefined;
    this.writer = undefined;
    if (s && !s.destroyed) {
      try { s.destroy(); } catch { /* ignore */ }
    }
  }

  async reconnectViewSocket(): Promise<void> {
    if (this.backend !== 'terminal-host') return;
    this.disconnectViewSocket();
    await this.connectSocket();
  }

  private onSocketClose(): void {
    const err = Object.assign(new Error('Terminal host IPC disconnected.'), { code: 'DISCONNECTED' });
    for (const [id, entry] of this.pending) {
      this.pending.delete(id);
      clearTimeout(entry.timer);
      entry.reject(err);
    }
    this.socket = undefined;
    this.writer = undefined;
    if (this.reattached && !this.shuttingDown && this.backend === 'terminal-host') {
      this.handleUnexpectedHostExit(undefined, null, null);
    }
  }

  private handleFrame(raw: unknown): void {
    if (!raw || typeof raw !== 'object') return;
    const obj = raw as Record<string, unknown>;
    if (obj.event === 'pty_out' || obj.event === 'pty_exit') {
      const evt = raw as TerminalHostEventFrame;
      const set = this.listeners.get(evt.sessionId);
      if (set) {
        for (const cb of [...set]) {
          if (evt.event === 'pty_out' && typeof evt.data === 'string') cb.onData?.(evt.data);
          if (evt.event === 'pty_exit') cb.onExit?.(evt.exitCode ?? -1);
        }
      }
      return;
    }
    if (typeof obj.id === 'number' && typeof obj.ok === 'boolean') {
      const resp = raw as TerminalHostResponse;
      const entry = this.pending.get(resp.id);
      if (!entry) return;
      this.pending.delete(resp.id);
      clearTimeout(entry.timer);
      if (!resp.ok) {
        entry.reject(Object.assign(new Error(resp.error?.message ?? 'Terminal host error'), { code: resp.error?.code ?? 'HOST_ERROR' }));
      } else {
        entry.resolve(resp.value);
      }
    }
  }

  private rpc<T>(op: string, payload: Record<string, unknown> = {}, timeoutOverrideMs?: number): Promise<T> {
    if (!this.writer || this.writer.destroyed) {
      return Promise.reject(Object.assign(new Error('Terminal host socket not connected.'), { code: 'NOT_CONNECTED' }));
    }
    const id = this.nextId;
    this.nextId = id >= 2_147_483_647 ? 1 : id + 1;
    const timeoutMs = timeoutOverrideMs ?? this.options.requestTimeoutMs ?? 10_000;
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(Object.assign(new Error(`Terminal host '${op}' timed out.`), { code: 'TIMEOUT' }));
      }, timeoutMs);
      timer.unref?.();
      this.pending.set(id, { resolve: resolve as (v: unknown) => void, reject, timer });
      const ok = this.writer!.writeFrame({
        protocolVersion: TERMINAL_HOST_PROTOCOL_VERSION,
        id,
        op,
        ...payload,
      });
      if (!ok) {
        this.pending.delete(id);
        clearTimeout(timer);
        reject(Object.assign(new Error(`Failed to write terminal host '${op}'.`), { code: 'WRITE_FAILED' }));
      }
    });
  }

  async openSession(params: {
    sessionId: string;
    cwd: string;
    shell?: string;
    args?: string[];
    env?: Record<string, string>;
    cols?: number;
    rows?: number;
    callbacks?: TerminalEventCallbacks;
  }): Promise<TerminalHostSessionInfo> {
    if (params.callbacks) {
      let set = this.listeners.get(params.sessionId);
      if (!set) { set = new Set(); this.listeners.set(params.sessionId, set); }
      set.add(params.callbacks);
    }

    if (this.backend === 'in-process-fallback') {
      return this.openFallbackSession(params);
    }

    try {
      return await this.rpc<TerminalHostSessionInfo>('open', {
        sessionId: params.sessionId,
        cwd: params.cwd,
        ...(params.shell ? { shell: params.shell } : {}),
        ...(params.args ? { args: params.args } : {}),
        ...(params.env ? { env: params.env } : {}),
        cols: params.cols ?? 100,
        rows: params.rows ?? 30,
      });
    } catch (err) {
      if (params.callbacks) {
        this.removeSessionListener(params.sessionId, params.callbacks);
      }
      throw err;
    }
  }

  private async openFallbackSession(params: {
    sessionId: string;
    cwd: string;
    shell?: string;
    args?: string[];
    env?: Record<string, string>;
    cols?: number;
    rows?: number;
    callbacks?: TerminalEventCallbacks;
  }): Promise<TerminalHostSessionInfo> {
    if (!this.fallbackPtyMod) {
      this.fallbackPtyMod = await import('node-pty');
    }
    const shell = params.shell ?? (process.platform === 'win32' ? (process.env.COMSPEC || 'C:\\Windows\\System32\\cmd.exe') : (process.env.SHELL || '/bin/sh'));
    const args = params.args ?? [];
    const pty = this.fallbackPtyMod.spawn(shell, args, {
      name: 'xterm-256color',
      cols: params.cols ?? 100,
      rows: params.rows ?? 30,
      cwd: params.cwd,
      env: buildTerminalShellEnv(params.env ?? process.env),
      ...(process.platform === 'win32' ? { useConpty: true } : {}),
    });
    const info: TerminalHostSessionInfo = {
      sessionId: params.sessionId,
      cwd: params.cwd,
      shell,
      pid: pty.pid,
      cols: params.cols ?? 100,
      rows: params.rows ?? 30,
      live: true,
      createdAt: new Date().toISOString(),
    };
    const entry: FallbackLiveSession = {
      info,
      pty,
      scrollback: '',
      listeners: new Set(params.callbacks ? [params.callbacks] : []),
      closed: false,
    };
    this.fallbackSessions.set(params.sessionId, entry);
    pty.onData((chunk) => {
      entry.scrollback += chunk;
      if (entry.scrollback.length > TERMINAL_HOST_SCROLLBACK_CHARS) {
        entry.scrollback = entry.scrollback.slice(-TERMINAL_HOST_SCROLLBACK_CHARS);
      }
      for (const cb of [...entry.listeners]) cb.onData?.(chunk);
    });
    pty.onExit(({ exitCode }) => {
      entry.info = { ...entry.info, live: false, exitCode, endedAt: new Date().toISOString() };
      for (const cb of [...entry.listeners]) cb.onExit?.(exitCode);
      if (!entry.closed) {
        entry.closed = true;
        closeConptySafely(entry.pty);
      }
    });
    return info;
  }

  async write(sessionId: string, data: string): Promise<void> {
    if (this.backend === 'in-process-fallback') {
      const s = this.fallbackSessions.get(sessionId);
      if (!s || !s.info.live) throw Object.assign(new Error('Terminal session not live.'), { code: 'NOT_FOUND' });
      s.pty.write(data);
      return;
    }
    await this.rpc('write', { sessionId, data });
  }

  async resize(sessionId: string, cols: number, rows: number): Promise<void> {
    if (this.backend === 'in-process-fallback') {
      const s = this.fallbackSessions.get(sessionId);
      if (!s || !s.info.live) throw Object.assign(new Error('Terminal session not live.'), { code: 'NOT_FOUND' });
      s.pty.resize(cols, rows);
      s.info = { ...s.info, cols, rows };
      return;
    }
    await this.rpc('resize', { sessionId, cols, rows });
  }

  async attach(sessionId: string, callbacks?: TerminalEventCallbacks): Promise<{ info: TerminalHostSessionInfo; scrollback: string }> {
    if (this.backend === 'in-process-fallback') {
      const s = this.fallbackSessions.get(sessionId);
      if (!s) throw Object.assign(new Error('Terminal session not found.'), { code: 'NOT_FOUND' });
      if (callbacks) s.listeners.add(callbacks);
      return { info: s.info, scrollback: s.scrollback };
    }
    if (callbacks) {
      let set = this.listeners.get(sessionId);
      if (!set) { set = new Set(); this.listeners.set(sessionId, set); }
      set.add(callbacks);
    }
    return this.rpc<{ info: TerminalHostSessionInfo; scrollback: string }>('attach', { sessionId });
  }

  async detach(sessionId: string, callbacks?: TerminalEventCallbacks): Promise<void> {
    if (this.backend === 'in-process-fallback') {
      const s = this.fallbackSessions.get(sessionId);
      if (s && callbacks) s.listeners.delete(callbacks);
      return;
    }
    if (callbacks) {
      this.listeners.get(sessionId)?.delete(callbacks);
    }
    await this.rpc('detach', { sessionId }).catch(() => undefined);
  }

  async listSessions(): Promise<TerminalHostSessionInfo[]> {
    if (this.backend === 'in-process-fallback') {
      return [...this.fallbackSessions.values()].map((s) => s.info);
    }
    const res = await this.rpc<{ sessions: TerminalHostSessionInfo[] }>('list', {});
    return Array.isArray(res?.sessions) ? res.sessions : [];
  }

  async endSession(sessionId: string): Promise<TerminalHostSessionInfo | undefined> {
    if (this.backend === 'in-process-fallback') {
      this.listeners.delete(sessionId);
      const s = this.fallbackSessions.get(sessionId);
      if (!s) return undefined;
      if (!s.closed) {
        s.closed = true;
        closeConptySafely(s.pty);
      }
      s.info = { ...s.info, live: false, endedAt: new Date().toISOString() };
      this.fallbackSessions.delete(sessionId);
      return s.info;
    }
    try {
      return await this.rpc<TerminalHostSessionInfo>('end', { sessionId });
    } finally {
      this.listeners.delete(sessionId);
    }
  }

  private cleanupHostProcess(): void {
    this.disconnectViewSocket();
    if (this.hostJobKey && this.processHost) {
      const jobKey = this.hostJobKey;
      this.hostJobKey = undefined;
      void this.processHost.terminateTree(jobKey).catch(() => undefined);
    }
    if (this.hostChild) {
      try { this.hostChild.kill('SIGKILL'); } catch { /* ignore */ }
      this.hostChild = undefined;
    }
  }

  async shutdown(options?: { readonly leaveHostRunning?: boolean }): Promise<void> {
    this.shuttingDown = true;
    this.hostLostListeners.clear();
    this.listeners.clear();
    for (const s of [...this.fallbackSessions.values()]) {
      if (!s.closed) {
        s.closed = true;
        closeConptySafely(s.pty);
      }
    }
    this.fallbackSessions.clear();

    if (options?.leaveHostRunning && this.backend === 'terminal-host' && this.survivesServiceRestart) {
      // Fault #3: Ask the host to detach BEFORE releasing the outer job's KILL_ON_JOB_CLOSE.
      // If any live terminal lacks its own Win32 session job, the host refuses with SESSION_JOB_MISSING
      // and we keep the outer job intact and fall through to full teardown.
      const detachRes = this.writer && !this.writer.destroyed
        ? await this.rpc<{ detached?: boolean; graceMs?: number; liveSessions?: number }>(
            'detachForRestart',
            { graceMs: clampOrphanGraceMs(this.options.orphanGraceMs) },
            2_000,
          ).catch(() => undefined)
        : undefined;
      let jobReleased = Boolean(detachRes?.detached);
      if (jobReleased && process.platform === 'win32') {
        if (!this.hostJobKey || !this.processHost) {
          jobReleased = false;
        } else {
          const hostWithRelease = this.processHost as unknown as {
            release?: (key: string) => Promise<'released' | 'kept' | 'detached'>;
          };
          const rel = typeof hostWithRelease.release === 'function'
            ? await hostWithRelease.release(this.hostJobKey).catch(() => 'kept')
            : 'kept';
          if (rel === 'released') {
            this.hostJobKey = undefined;
          } else {
            jobReleased = false;
          }
        }
      }
      if (jobReleased) {
        this.disconnectViewSocket();
        const child = this.hostChild;
        this.hostChild = undefined;
        if (child) {
          try { child.stdout?.destroy(); } catch { /* ignore */ }
          try { child.stderr?.destroy(); } catch { /* ignore */ }
          try { child.unref(); } catch { /* ignore */ }
        }
        if (this.ownsProcessHost && this.processHost) {
          await this.processHost.shutdown().catch(() => undefined);
          this.processHost = undefined;
        }
        this.backend = 'in-process-fallback';
        this.custodyMode = 'in-process-fallback';
        return;
      }
    }

    if (this.writer && !this.writer.destroyed) {
      await this.rpc('shutdown', {}, 2_000).catch(() => undefined);
    }
    this.disconnectViewSocket();

    const child = this.hostChild;
    const reattachedPid = this.reattachedHostPid;
    const fallbackIdentity = this.reattachedHostIdentity ?? this.ownedHostIdentity;
    this.hostChild = undefined;
    let targetPid: number | undefined;
    if (child) {
      targetPid = child.pid;
      await waitForHostChildExit(child, 2_000);
      if (this.hostJobKey && this.processHost) {
        await this.processHost.terminateTree(this.hostJobKey, { adopt: !this.innerJobCustody }).catch(() => undefined);
        this.hostJobKey = undefined;
      }
      if (!hostChildExited(child)) {
        try { child.kill('SIGKILL'); } catch { /* ignore */ }
      }
      if (child.pid && isHostProcessAlive(child.pid)) {
        await terminateVerifiedHostProcess(fallbackIdentity, 2_000);
      }
    } else if (reattachedPid && reattachedPid > 0) {
      targetPid = reattachedPid;
      const gone = await waitForPidExit(reattachedPid, 2_000);
      if (this.hostJobKey && this.processHost) {
        await this.processHost.terminateTree(this.hostJobKey, { adopt: !this.innerJobCustody }).catch(() => undefined);
        this.hostJobKey = undefined;
      }
      if (!gone && isHostProcessAlive(reattachedPid)) {
        await terminateVerifiedHostProcess(fallbackIdentity, 2_000);
      }
    } else if (this.hostJobKey && this.processHost) {
      await this.processHost.terminateTree(this.hostJobKey, { adopt: !this.innerJobCustody }).catch(() => undefined);
      this.hostJobKey = undefined;
    }
    if (!targetPid || !isHostProcessAlive(targetPid)) {
      removeHostDescriptor(this.activeDescriptorPath, this.endpoint);
    }
    if (this.ownsProcessHost && this.processHost) {
      await this.processHost.shutdown().catch(() => undefined);
      this.processHost = undefined;
    }
    this.reattached = false;
    this.reattachedHostPid = undefined;
    this.reattachedHostIdentity = undefined;
    this.ownedHostIdentity = undefined;
    this.activeDescriptorPath = undefined;
    this.survivesServiceRestart = false;
    this.backend = 'in-process-fallback';
    this.custodyMode = 'in-process-fallback';
  }
}
