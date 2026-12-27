import { spawn } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import type { EventEmitter } from 'node:events';
import type { HeadlessHostTransport } from '../../shared/native-architecture-contracts.js';
import {
  captureTaskProcessIdentityAsync,
  terminateVerifiedTaskProcess,
  type TaskProcessInspector,
  type VerifiedTaskProcessIdentity,
} from './process-custody.js';
import {
  assertLoopbackBindHost,
  HeadlessHostTransportError,
  LoopbackHttpHostTransport,
  type HeadlessHostTransportClient,
  type LoopbackHttpHostTransportOptions,
  type RemoteIdentityChallengeRequest,
  type RemotePairActivateRequest,
  type RemotePairChallengeRequest,
  type RemoteRotateEpochRequest,
  type RemoteSubmitOperationPayload,
} from './transport.js';

export type SshLoopbackTunnelState = 'idle' | 'starting' | 'open' | 'closing' | 'closed' | 'failed';

export interface SshLoopbackTunnelConfig {
  /** Remote SSH server hostname or IP address (validated against option/shell injection). */
  readonly host: string;
  /** Optional SSH login user (validated against option/shell injection). */
  readonly user?: string;
  /** Remote SSH daemon port (default 22). */
  readonly sshPort?: number;
  /** Local bind address; strictly `127.0.0.1` ONLY (Rule 6 / R13). */
  readonly localBindHost?: string;
  /** Local loopback port to forward (`1..65535`, or `0` to allocate a free `127.0.0.1` port). */
  readonly localPort: number;
  /** Remote target bind address on the SSH peer; strictly `127.0.0.1` ONLY (Rule 6 / R13). */
  readonly remoteBindHost?: string;
  /** Remote loopback port where `lattice-host` is listening (`1..65535`). */
  readonly remotePort: number;
  /** Explicit absolute path to SSH `known_hosts` file (required; never `/dev/null` or `NUL`). */
  readonly knownHostsPath: string;
  /** Optional explicit absolute path to SSH private identity key file (used with `IdentitiesOnly=yes`). */
  readonly identityFile?: string;
  /** Optional explicit path to the `ssh` binary (overrides PATH resolution). */
  readonly sshBinaryPath?: string;
  readonly connectTimeoutSeconds?: number;
  readonly serverAliveIntervalSeconds?: number;
  readonly serverAliveCountMax?: number;
}

export interface SshChildProcessLike extends EventEmitter {
  readonly pid?: number;
  readonly exitCode: number | null;
  readonly killed: boolean;
  readonly stdout?: EventEmitter | null;
  readonly stderr?: EventEmitter | null;
  kill(signal?: NodeJS.Signals | number): boolean;
}

export interface SshSpawnOptions {
  readonly stdio: ['ignore', 'pipe', 'pipe'];
  readonly env: NodeJS.ProcessEnv;
  readonly windowsHide: true;
  readonly shell: false;
}

export type SshProcessSpawner = (
  binary: string,
  args: readonly string[],
  options: SshSpawnOptions,
) => SshChildProcessLike;

export type SshReadinessProbe = (localPort: number) => Promise<boolean>;

export interface SshLoopbackTunnelOptions {
  readonly spawner?: SshProcessSpawner;
  readonly readinessProbe?: SshReadinessProbe;
  readonly processInspector?: TaskProcessInspector;
  readonly readyTimeoutMs?: number;
  readonly pollIntervalMs?: number;
  readonly baseEnv?: NodeJS.ProcessEnv;
  readonly onUnexpectedExit?: (info: { readonly code: number | null; readonly signal: NodeJS.Signals | null; readonly stderr: string }) => void;
}

export interface SshTunnelStopResult {
  readonly stopped: boolean;
  readonly exitCode: number | null;
  readonly signal: NodeJS.Signals | null;
}

const VALID_SSH_HOST_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,252}$/;
const VALID_SSH_USER_RE = /^[A-Za-z0-9._-]{1,64}$/;
const FORBIDDEN_KNOWN_HOSTS_RE = /^(?:\/dev\/null|nul|null)$/i;
const DEFAULT_READY_TIMEOUT_MS = 10_000;
const DEFAULT_POLL_INTERVAL_MS = 50;
const DEFAULT_STOP_TIMEOUT_MS = 3_000;
const MAX_STDERR_BYTES = 8 * 1024;

function isAbsoluteAnyPlatform(p: string): boolean {
  return path.isAbsolute(p) || p.startsWith('/') || /^[A-Za-z]:[\\/]/.test(p);
}

function hasTraversalOrControlChars(raw: string): boolean {
  if (/[\0\r\n]/.test(raw)) return true;
  return raw.split(/[\\/]+/).includes('..');
}

function validatePort(port: number, label: string, allowZero = false): number {
  const min = allowZero ? 0 : 1;
  if (!Number.isInteger(port) || port < min || port > 65535) {
    throw new HeadlessHostTransportError('INVALID_ENDPOINT', `Enter a whole number from ${min} to 65535 for the ${label} port. You entered ${String(port)}.`);
  }
  return port;
}

function validateBoundedInt(value: number | undefined, fallback: number, min: number, max: number, name: string): number {
  const n = value ?? fallback;
  if (!Number.isInteger(n) || n < min || n > max) {
    throw new HeadlessHostTransportError('INVALID_ENDPOINT', `Enter a whole number from ${min} to ${max} for ${name}. You entered ${String(value)}.`);
  }
  return n;
}

function validateSshHost(raw: string): string {
  const host = typeof raw === 'string' ? raw.trim() : '';
  if (!host || host.startsWith('-') || !VALID_SSH_HOST_RE.test(host) || /\s/.test(host)) {
    throw new HeadlessHostTransportError('INVALID_ENDPOINT', `Check the computer name or address for the SSH tunnel. The app can’t use “${String(raw)}”.`);
  }
  return host;
}

function validateSshUser(raw: string | undefined): string | undefined {
  if (raw === undefined) return undefined;
  const user = typeof raw === 'string' ? raw.trim() : '';
  if (!user || user.startsWith('-') || !VALID_SSH_USER_RE.test(user)) {
    throw new HeadlessHostTransportError('INVALID_ENDPOINT', `Check the SSH username. The app can’t use “${String(raw)}”.`);
  }
  return user;
}

function validateKnownHostsPath(raw: string): string {
  const trimmed = typeof raw === 'string' ? raw.trim() : '';
  if (!trimmed || trimmed.startsWith('-') || hasTraversalOrControlChars(trimmed) || !isAbsoluteAnyPlatform(trimmed)) {
    throw new HeadlessHostTransportError('INVALID_ENDPOINT', 'Enter the full path to the SSH list of known computers (knownHostsPath). Leave out any .. folder steps.');
  }
  if (FORBIDDEN_KNOWN_HOSTS_RE.test(trimmed) || /(?:^|[\\/])(?:dev[\\/])?null$/i.test(trimmed)) {
    throw new HeadlessHostTransportError('INVALID_ENDPOINT', `The SSH list of known computers isn’t safe to use at ${trimmed}. Check knownHostsPath.`);
  }
  return trimmed;
}

function validateIdentityFile(raw: string | undefined): string | undefined {
  if (raw === undefined) return undefined;
  const trimmed = typeof raw === 'string' ? raw.trim() : '';
  if (!trimmed || trimmed.startsWith('-') || hasTraversalOrControlChars(trimmed) || !isAbsoluteAnyPlatform(trimmed)) {
    throw new HeadlessHostTransportError('INVALID_ENDPOINT', 'Enter the full path to the SSH key file (identityFile). Leave out any .. folder steps.');
  }
  return trimmed;
}

/**
 * Resolves the absolute `ssh` executable path without shell interpolation or sync subprocesses.
 */
export function resolveSshBinary(
  explicitPath?: string,
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
): string {
  if (explicitPath !== undefined) {
    const trimmed = explicitPath.trim();
    if (!trimmed || hasTraversalOrControlChars(trimmed) || !isAbsoluteAnyPlatform(trimmed)) {
      throw new HeadlessHostTransportError('INVALID_ENDPOINT', `Enter the full path to the SSH program in sshBinaryPath. The app can’t use “${String(explicitPath)}”.`);
    }
    return trimmed;
  }

  const exeNames = platform === 'win32' ? ['ssh.exe'] : ['ssh'];
  const candidates: string[] = [];

  if (platform === 'win32') {
    const sysRoot = env.SystemRoot ?? env.SYSTEMROOT ?? 'C:\\Windows';
    candidates.push(path.win32.join(sysRoot, 'System32', 'OpenSSH', 'ssh.exe'));
  } else {
    candidates.push('/usr/bin/ssh', '/usr/local/bin/ssh', '/opt/homebrew/bin/ssh');
  }

  const rawPath = env.PATH ?? env.Path ?? '';
  if (rawPath) {
    const sep = platform === 'win32' ? ';' : ':';
    for (const dir of rawPath.split(sep)) {
      const cleanDir = dir.trim().replace(/^"|"$/g, '');
      if (!cleanDir) continue;
      for (const exe of exeNames) {
        candidates.push(platform === 'win32' ? path.win32.join(cleanDir, exe) : path.posix.join(cleanDir, exe));
      }
    }
  }

  for (const candidate of candidates) {
    try {
      if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) {
        return candidate;
      }
    } catch {
      // Try next candidate.
    }
  }

  throw new HeadlessHostTransportError(
    'TRANSPORT_UNREACHABLE',
    'The app can’t find the OpenSSH program (ssh). Install OpenSSH or enter its full path in sshBinaryPath.',
  );
}

/**
 * Builds the hardened, zero-shell-interpolation argv array for R13 SSH loopback port forwarding:
 * `ssh -N -L 127.0.0.1:<localPort>:127.0.0.1:<remotePort>` with strict host key checking,
 * batch mode, identities-only, exit-on-forward-failure, explicit knownHostsPath, and zero LAN bind.
 */
export function buildSshLoopbackForwardArgs(
  config: SshLoopbackTunnelConfig,
  resolvedLocalPort: number = config.localPort,
): readonly string[] {
  const localBind = assertLoopbackBindHost(config.localBindHost ?? '127.0.0.1');
  const remoteBind = assertLoopbackBindHost(config.remoteBindHost ?? '127.0.0.1');
  const localPort = validatePort(resolvedLocalPort, 'local loopback', false);
  const remotePort = validatePort(config.remotePort, 'remote loopback', false);
  const sshPort = validatePort(config.sshPort ?? 22, 'SSH server', false);
  const host = validateSshHost(config.host);
  const user = validateSshUser(config.user);
  const knownHostsPath = validateKnownHostsPath(config.knownHostsPath);
  const identityFile = validateIdentityFile(config.identityFile);
  const connectTimeout = validateBoundedInt(config.connectTimeoutSeconds, 10, 1, 60, 'connectTimeoutSeconds');
  const keepAliveInterval = validateBoundedInt(config.serverAliveIntervalSeconds, 15, 5, 120, 'serverAliveIntervalSeconds');
  const keepAliveCount = validateBoundedInt(config.serverAliveCountMax, 3, 1, 10, 'serverAliveCountMax');

  const destination = user ? `${user}@${host}` : host;
  // ClearAllForwardings also cancels our own -L. Ignore client configuration
  // instead so inherited forwards cannot be added to the single loopback bind.
  const args: string[] = [
    '-F', 'none',
    '-N',
    '-T',
    '-p', String(sshPort),
    '-L', `${localBind}:${localPort}:${remoteBind}:${remotePort}`,
    '-o', 'ExitOnForwardFailure=yes',
    '-o', 'BatchMode=yes',
    '-o', 'IdentitiesOnly=yes',
    '-o', 'StrictHostKeyChecking=yes',
    '-o', `UserKnownHostsFile=${knownHostsPath}`,
    '-o', 'ForwardAgent=no',
    '-o', 'ForwardX11=no',
    '-o', 'GatewayPorts=no',
    '-o', `ConnectTimeout=${connectTimeout}`,
    '-o', `ServerAliveInterval=${keepAliveInterval}`,
    '-o', `ServerAliveCountMax=${keepAliveCount}`,
  ];
  if (identityFile) {
    args.push('-o', 'IdentityAgent=none', '-i', identityFile);
  }
  args.push('--', destination);
  return args;
}

export function buildSanitizedSshEnv(baseEnv: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const allow = new Set(['PATH', 'SYSTEMROOT', 'WINDIR', 'PROGRAMDATA', 'COMSPEC', 'TEMP', 'TMP', 'HOME', 'USERPROFILE', 'LANG', 'LC_ALL', 'TZ']);
  const out: NodeJS.ProcessEnv = {};
  for (const [k, v] of Object.entries(baseEnv)) {
    if (typeof v !== 'string' || v.includes('\0')) continue;
    if (allow.has(k.toUpperCase())) {
      out[k] = v;
    }
  }
  // Windows OpenSSH exits 255 without ProgramData, even for -F none and -G.
  if (process.platform === 'win32' && !Object.keys(out).some(k => k.toUpperCase() === 'PROGRAMDATA')) {
    const systemRoot = out.SystemRoot ?? out.SYSTEMROOT ?? 'C:\\Windows';
    out.ProgramData = path.win32.join(path.win32.parse(systemRoot).root, 'ProgramData');
  }
  return out;
}

async function allocateEphemeralLoopbackPort(): Promise<number> {
  return await new Promise<number>((resolve, reject) => {
    const srv = net.createServer();
    srv.once('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address();
      if (!addr || typeof addr === 'string') {
        srv.close(() => reject(new Error('The app couldn’t find a free port on 127.0.0.1 for the SSH tunnel.')));
        return;
      }
      const { port } = addr;
      srv.close(() => resolve(port));
    });
  });
}

function probeLoopbackPortOnce(localPort: number): Promise<boolean> {
  return new Promise<boolean>((resolve) => {
    const socket = net.createConnection({ host: '127.0.0.1', port: localPort });
    let settled = false;
    const finish = (ok: boolean) => {
      if (settled) return;
      settled = true;
      socket.destroy();
      resolve(ok);
    };
    socket.setTimeout(250);
    socket.once('connect', () => finish(true));
    socket.once('timeout', () => finish(false));
    socket.once('error', () => finish(false));
  });
}

function sleepMs(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Manages a single R13 SSH loopback port-forwarding tunnel (`127.0.0.1:<localPort> -> 127.0.0.1:<remotePort>`).
 * Never opens LAN/public listeners, never invokes a shell, and supports injectable spawner & readiness probe
 * for deterministic unit/fault testing without launching real SSH connections.
 */
export class SshLoopbackTunnel {
  readonly config: SshLoopbackTunnelConfig;
  private readonly spawner: SshProcessSpawner;
  private readonly readinessProbe: SshReadinessProbe;
  private readonly processInspector: TaskProcessInspector | undefined;
  private readonly readyTimeoutMs: number;
  private readonly pollIntervalMs: number;
  private readonly baseEnv: NodeJS.ProcessEnv;
  private readonly onUnexpectedExit: SshLoopbackTunnelOptions['onUnexpectedExit'];

  private _state: SshLoopbackTunnelState = 'idle';
  private _localPort = 0;
  private _binary = '';
  private _args: readonly string[] = [];
  private child: SshChildProcessLike | undefined;
  private processIdentity: VerifiedTaskProcessIdentity | undefined;
  private stderrBuf = '';
  private exitCode: number | null = null;
  private exitSignal: NodeJS.Signals | null = null;
  private exitPromise: Promise<void> | undefined;

  constructor(config: SshLoopbackTunnelConfig, options: SshLoopbackTunnelOptions = {}) {
    // Validate static constraints upfront so invalid/non-loopback configs fail immediately.
    assertLoopbackBindHost(config.localBindHost ?? '127.0.0.1');
    assertLoopbackBindHost(config.remoteBindHost ?? '127.0.0.1');
    validatePort(config.localPort, 'local loopback', true);
    validatePort(config.remotePort, 'remote loopback', false);
    validatePort(config.sshPort ?? 22, 'SSH server', false);
    validateSshHost(config.host);
    validateSshUser(config.user);
    validateKnownHostsPath(config.knownHostsPath);
    validateIdentityFile(config.identityFile);

    this.config = config;
    this.spawner = options.spawner ?? ((bin, args, spawnOpts) => spawn(bin, [...args], spawnOpts));
    this.readinessProbe = options.readinessProbe ?? probeLoopbackPortOnce;
    this.processInspector = options.processInspector;
    this.readyTimeoutMs = options.readyTimeoutMs ?? DEFAULT_READY_TIMEOUT_MS;
    this.pollIntervalMs = Math.max(10, options.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS);
    this.baseEnv = options.baseEnv ?? process.env;
    this.onUnexpectedExit = options.onUnexpectedExit;
  }

  get state(): SshLoopbackTunnelState {
    return this._state;
  }

  private readState(): SshLoopbackTunnelState {
    return this._state;
  }

  get localPort(): number {
    return this._localPort;
  }

  get localEndpoint(): string {
    if (this._localPort <= 0) {
      throw new HeadlessHostTransportError('INVALID_ENDPOINT', 'The SSH tunnel on this PC hasn’t started yet.');
    }
    return `http://127.0.0.1:${this._localPort}`;
  }

  get binary(): string {
    return this._binary;
  }

  get args(): readonly string[] {
    return this._args;
  }

  getProcessIdentity(): VerifiedTaskProcessIdentity | undefined {
    return this.processIdentity ? { ...this.processIdentity } : undefined;
  }

  async start(): Promise<{ readonly localEndpoint: string; readonly localPort: number }> {
    if (this._state === 'open') {
      return { localEndpoint: this.localEndpoint, localPort: this._localPort };
    }
    if (this._state === 'starting') {
      throw new HeadlessHostTransportError('INVALID_ENDPOINT', 'The SSH tunnel on this PC is starting. Wait for it to finish.');
    }

    this._state = 'starting';
    this.stderrBuf = '';
    this.exitCode = null;
    this.exitSignal = null;

    const binary = resolveSshBinary(this.config.sshBinaryPath, this.baseEnv);
    const localPort = this.config.localPort === 0
      ? await allocateEphemeralLoopbackPort()
      : this.config.localPort;
    const args = buildSshLoopbackForwardArgs(this.config, localPort);
    this._binary = binary;
    this._localPort = localPort;
    this._args = args;

    const spawnOpts: SshSpawnOptions = {
      stdio: ['ignore', 'pipe', 'pipe'],
      env: buildSanitizedSshEnv(this.baseEnv),
      windowsHide: true,
      shell: false,
    };

    let child: SshChildProcessLike;
    try {
      child = this.spawner(binary, args, spawnOpts);
    } catch (err) {
      this._state = 'failed';
      throw new HeadlessHostTransportError(
        'TRANSPORT_UNREACHABLE',
        `Failed to spawn SSH loopback tunnel: ${err instanceof Error ? err.message : String(err)}`,
        { cause: err },
      );
    }
    this.child = child;

    let earlyFailure: Error | undefined;
    let resolveExit!: () => void;
    this.exitPromise = new Promise<void>((r) => {
      resolveExit = r;
    });

    child.stderr?.on('data', (chunk: Buffer | string) => {
      const text = typeof chunk === 'string' ? chunk : chunk.toString('utf8');
      if (this.stderrBuf.length < MAX_STDERR_BYTES) {
        this.stderrBuf += text.slice(0, MAX_STDERR_BYTES - this.stderrBuf.length);
      }
    });

    child.once('error', (err: Error) => {
      earlyFailure = err;
      if (this._state === 'open') {
        this._state = 'failed';
        this.onUnexpectedExit?.({ code: null, signal: null, stderr: err.message });
      } else if (this._state === 'starting') {
        this._state = 'failed';
      }
      resolveExit();
    });

    child.once('exit', (code: number | null, signal: NodeJS.Signals | null) => {
      this.exitCode = code;
      this.exitSignal = signal;
      const wasOpen = this._state === 'open';
      if (this._state === 'starting') {
        earlyFailure = new Error(`SSH tunnel exited before forwarding became ready (code=${String(code)}, signal=${String(signal)}): ${this.stderrBuf.trim() || 'no stderr'}`);
        this._state = 'failed';
      } else if (wasOpen) {
        this._state = 'failed';
        this.onUnexpectedExit?.({ code, signal, stderr: this.stderrBuf.trim() });
      } else if (this._state === 'closing') {
        this._state = 'closed';
      }
      resolveExit();
    });

    if (typeof child.pid === 'number' && child.pid > 0 && this.processInspector) {
      this.processIdentity = await captureTaskProcessIdentityAsync(child.pid, this.processInspector, binary);
    }

    const deadline = Date.now() + this.readyTimeoutMs;
    while (Date.now() < deadline) {
      const currentState = this.readState();
      if (earlyFailure || currentState === 'failed' || currentState === 'closed' || currentState === 'closing') {
        const msg = earlyFailure?.message ?? `SSH tunnel failed during startup: ${this.stderrBuf.trim() || 'unknown error'}`;
        await this.stop({ timeoutMs: 500 }).catch(() => undefined);
        throw new HeadlessHostTransportError('TRANSPORT_UNREACHABLE', msg, { cause: earlyFailure });
      }
      let ready = false;
      try {
        ready = await this.readinessProbe(localPort);
      } catch {
        ready = false;
      }
      if (ready && this.readState() === 'starting' && !earlyFailure) {
        this._state = 'open';
        return { localEndpoint: this.localEndpoint, localPort };
      }
      await sleepMs(this.pollIntervalMs);
    }

    this._state = 'failed';
    await this.stop({ timeoutMs: 500 }).catch(() => undefined);
    throw new HeadlessHostTransportError(
      'TRANSPORT_TIMEOUT',
      `The SSH tunnel to 127.0.0.1:${localPort} wasn’t ready after ${this.readyTimeoutMs} ms.`,
    );
  }

  async stop(options: { readonly timeoutMs?: number } = {}): Promise<SshTunnelStopResult> {
    const timeoutMs = Math.max(50, options.timeoutMs ?? DEFAULT_STOP_TIMEOUT_MS);
    const child = this.child;
    if (!child) {
      this._state = 'closed';
      return { stopped: true, exitCode: this.exitCode, signal: this.exitSignal };
    }
    if (child.exitCode !== null) {
      this._state = 'closed';
      this.child = undefined;
      return { stopped: true, exitCode: child.exitCode, signal: this.exitSignal };
    }

    this._state = 'closing';

    if (this.processIdentity?.verified && this.processInspector) {
      const outcome = await terminateVerifiedTaskProcess(this.processIdentity, {
        inspector: this.processInspector,
        graceMs: timeoutMs,
      });
      this._state = outcome.terminated ? 'closed' : 'failed';
      this.child = undefined;
      return { stopped: outcome.terminated, exitCode: this.exitCode, signal: this.exitSignal };
    }

    try {
      child.kill('SIGTERM');
    } catch {
      // Child may already have exited.
    }

    const exitedGracefully = await Promise.race([
      (this.exitPromise ?? Promise.resolve()).then(() => true),
      sleepMs(timeoutMs).then(() => false),
    ]);

    if (!exitedGracefully && child.exitCode === null) {
      try {
        child.kill('SIGKILL');
      } catch {
        // Ignore if already exited.
      }
      await Promise.race([
        (this.exitPromise ?? Promise.resolve()).then(() => true),
        sleepMs(Math.min(500, timeoutMs)).then(() => false),
      ]);
    }

    const finalState = this.readState();
    const stopped = child.exitCode !== null || child.killed || finalState === 'closed';
    this._state = stopped ? 'closed' : 'failed';
    this.child = undefined;
    return { stopped, exitCode: this.exitCode, signal: this.exitSignal };
  }
}

/**
 * Tracks active R13 SSH loopback port-forwarding tunnels by `hostId` and guarantees clean teardown on shutdown.
 */
export class SshLoopbackTunnelManager {
  private readonly tunnels = new Map<string, SshLoopbackTunnel>();
  private readonly defaultOptions: Omit<SshLoopbackTunnelOptions, 'onUnexpectedExit'>;

  constructor(defaultOptions: Omit<SshLoopbackTunnelOptions, 'onUnexpectedExit'> = {}) {
    this.defaultOptions = defaultOptions;
  }

  async openTunnel(
    hostId: string,
    config: SshLoopbackTunnelConfig,
    options: SshLoopbackTunnelOptions = {},
  ): Promise<SshLoopbackTunnel> {
    const existing = this.tunnels.get(hostId);
    if (existing) {
      await existing.stop().catch(() => undefined);
      this.tunnels.delete(hostId);
    }
    const tunnel = new SshLoopbackTunnel(config, {
      ...this.defaultOptions,
      ...options,
    });
    await tunnel.start();
    this.tunnels.set(hostId, tunnel);
    return tunnel;
  }

  getTunnel(hostId: string): SshLoopbackTunnel | undefined {
    return this.tunnels.get(hostId);
  }

  listHostIds(): string[] {
    return [...this.tunnels.keys()];
  }

  async closeTunnel(hostId: string, options?: { readonly timeoutMs?: number }): Promise<SshTunnelStopResult | undefined> {
    const tunnel = this.tunnels.get(hostId);
    if (!tunnel) return undefined;
    this.tunnels.delete(hostId);
    return await tunnel.stop(options);
  }

  async closeAll(options?: { readonly timeoutMs?: number }): Promise<{ readonly closedCount: number; readonly allStopped: boolean }> {
    const entries = [...this.tunnels.entries()];
    this.tunnels.clear();
    const results = await Promise.all(
      entries.map(([, tunnel]) => tunnel.stop(options).catch((): SshTunnelStopResult => ({ stopped: false, exitCode: null, signal: null }))),
    );
    return {
      closedCount: entries.length,
      allStopped: results.every((r) => r.stopped),
    };
  }
}

/**
 * `HeadlessHostTransportClient` implementation backed by an R13 SSH loopback port-forwarding tunnel.
 * Delegates all HTTP traffic strictly to `http://127.0.0.1:<localPort>` via `LoopbackHttpHostTransport`.
 */
export class SshLoopbackHttpHostTransport implements HeadlessHostTransportClient {
  readonly transportKind: HeadlessHostTransport = 'ssh_tunnel';
  private readonly inner: LoopbackHttpHostTransport;
  readonly tunnelManager: SshLoopbackTunnelManager;

  constructor(options: LoopbackHttpHostTransportOptions & { readonly tunnelManager?: SshLoopbackTunnelManager } = {}) {
    this.inner = new LoopbackHttpHostTransport(options);
    this.tunnelManager = options.tunnelManager ?? new SshLoopbackTunnelManager();
  }

  health(endpoint: string) {
    return this.inner.health(endpoint);
  }

  capabilities(endpoint: string) {
    return this.inner.capabilities(endpoint);
  }

  requestIdentityChallenge(endpoint: string, req: RemoteIdentityChallengeRequest) {
    return this.inner.requestIdentityChallenge(endpoint, req);
  }

  requestPairingChallenge(endpoint: string, req: RemotePairChallengeRequest) {
    return this.inner.requestPairingChallenge(endpoint, req);
  }

  activatePairing(endpoint: string, req: RemotePairActivateRequest) {
    return this.inner.activatePairing(endpoint, req);
  }

  rotateEpoch(endpoint: string, sessionToken: string, req: RemoteRotateEpochRequest) {
    return this.inner.rotateEpoch(endpoint, sessionToken, req);
  }

  submitOperation(endpoint: string, sessionToken: string, req: RemoteSubmitOperationPayload) {
    return this.inner.submitOperation(endpoint, sessionToken, req);
  }

  queryOperation(endpoint: string, sessionToken: string, operationId: string, afterSeq: number) {
    return this.inner.queryOperation(endpoint, sessionToken, operationId, afterSeq);
  }

  queryOperationWithRecovery(endpoint: string, recoveryToken: string, operationId: string, afterSeq: number) {
    return this.inner.queryOperationWithRecovery(endpoint, recoveryToken, operationId, afterSeq);
  }

  pullArtifact(endpoint: string, sessionToken: string, operationId: string, artifactId: string) {
    return this.inner.pullArtifact(endpoint, sessionToken, operationId, artifactId);
  }

  stopOperation(endpoint: string, sessionToken: string, operationId: string, reason?: string) {
    return this.inner.stopOperation(endpoint, sessionToken, operationId, reason);
  }

  stopOperationWithRecovery(endpoint: string, recoveryToken: string, operationId: string, reason?: string) {
    return this.inner.stopOperationWithRecovery(endpoint, recoveryToken, operationId, reason);
  }

  revokeHost(endpoint: string, sessionToken: string, reason: string) {
    return this.inner.revokeHost(endpoint, sessionToken, reason);
  }

  closeAllTunnels(options?: { readonly timeoutMs?: number }) {
    return this.tunnelManager.closeAll(options);
  }
}
