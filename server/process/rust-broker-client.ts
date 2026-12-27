import { spawn as nodeSpawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  assertValidTerminationTarget,
  BROKER_RECOVERY_POLICY,
  BROKER_TIMEOUTS,
  DEFAULT_WORKLOAD_POLICIES,
  parseWin32BrokerFrameV1,
  parseWin32BrokerResponseForOpV1,
  sanitizeSpawnEnv,
  serializeWin32BrokerFrameV1,
  SPAWN_REFUSAL_SET,
  takeServiceHandlesOnce,
  WIN32_BROKER_MAX_BUFFER_BYTES,
  WIN32_BROKER_MAX_REQUEST_ID,
  WIN32_BROKER_PROTOCOL_VERSION,
  type BrokerEndJobResult,
  type BrokerEndMemberResult,
  type BrokerJobMember,
  type BrokerJobSnapshot,
  type ProcessExitResult,
  type ProcessHandle,
  type ProcessHost,
  type ProcessHostHealth,
  type ProcessObservation,
  type ProcessSpawnRequest,
  type ServiceHandleHolder,
  type VerifiedProcessIdentity,
  type Win32BrokerEventV1,
  type Win32BrokerRequestOpV1,
  type Win32BrokerRequestV1,
  type Win32BrokerResponseMapV1,
  type WorkloadLifetimePolicy,
} from './contract.js';

const MODULE_DIR = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(MODULE_DIR, '../..');
const COMPILED_REPO_ROOT = path.resolve(MODULE_DIR, '../../../..');

export interface RustBrokerClientOptions {
  binaryPath?: string;
  readyTimeoutMs?: number;
  requestTimeoutMs?: number;
  startTimeoutMs?: number;
  simulateUnverifiedService?: boolean;
  extraArgs?: readonly string[];
  unrefChild?: boolean;
  onFallbackReason?: (reason: string) => void;
}

export interface StreamedRuntimeSpawnRequest {
  readonly app: string;
  readonly expectedExecutable: string;
  readonly commandLine: string;
  readonly envBlock: readonly string[];
  readonly cwd: string;
  readonly pipeName: string;
  readonly nonce: string;
  readonly hide: boolean;
  readonly openCodeProbe?: true;
  readonly probeDeadlineTicks?: number;
  readonly activeProcessLimit?: number;
}

export interface StreamedRuntimeSpawnWatch {
  readonly cancelled?: () => boolean;
  readonly asked?: () => void;
  readonly onBroker?: (back: boolean, ended?: boolean) => void;
}

export type StreamedRuntimeSpawnReply =
  | { readonly result: 'started'; readonly identity: VerifiedProcessIdentity; readonly cleared?: false }
  | { readonly result: 'cancelled' }
  | { readonly result: 'failed'; readonly stage: string; readonly code: number; readonly retry?: boolean; readonly kept?: true; readonly made?: number };

export class BrokerUnavailableError extends Error {
  readonly code: string;
  constructor(code: string, message: string) {
    super(message);
    this.name = 'BrokerUnavailableError';
    this.code = code;
  }
}

export interface ResolveRustBrokerBinaryOptions {
  readonly resourcesPath?: string;
  readonly repoRoot?: string;
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly platform?: NodeJS.Platform;
}

export function resolveRustBrokerBinaryPath(
  explicitPath?: string,
  options?: ResolveRustBrokerBinaryOptions,
): string | undefined {
  if (explicitPath !== undefined) {
    try {
      return fs.statSync(explicitPath).isFile() ? explicitPath : undefined;
    } catch {
      return undefined;
    }
  }
  const platform = options?.platform ?? process.platform;
  const env = options?.env ?? process.env;
  const exeName = platform === 'win32' ? 'lattice-process-broker.exe' : 'lattice-process-broker';
  const resourcesPath = options?.resourcesPath ?? (process as NodeJS.Process & { resourcesPath?: string }).resourcesPath;
  const cargoTarget = env.CARGO_TARGET_DIR || (platform === 'win32' && !options?.env ? 'C:\\Temp\\aos-cargo-target' : '');
  const roots = options?.repoRoot
    ? [options.repoRoot]
    : [...new Set([REPO_ROOT, COMPILED_REPO_ROOT])];
  // R10: Default discovery resolves release binaries only (never debug builds that accept test switches).
  const candidates = [
    env.LATTICE_PROCESS_BROKER_PATH,
    resourcesPath ? path.join(resourcesPath, 'native-bin', exeName) : undefined,
    ...roots.flatMap((root) => [
      path.join(root, 'app-stage-v2', 'native-bin', exeName),
      path.join(root, 'app-stage', 'native-bin', exeName),
    ]),
    cargoTarget ? path.join(cargoTarget, 'release', exeName) : undefined,
    ...roots.map((root) => path.join(root, 'native', 'lattice-process-broker', 'target', 'release', exeName)),
  ].filter((p): p is string => typeof p === 'string' && p.length > 0);
  for (const candidate of candidates) {
    try {
      if (fs.statSync(candidate).isFile()) return candidate;
    } catch {
      // keep looking
    }
  }
  return undefined;
}

/** Windows CommandLineToArgvW-compatible argument quoting. */
export function quoteWindowsArg(arg: string): string {
  if (arg.length > 0 && !/[\s"]/.test(arg)) return arg;
  let out = '"';
  let backslashes = 0;
  for (let i = 0; i < arg.length; i += 1) {
    const ch = arg[i];
    if (ch === '\\') {
      backslashes += 1;
    } else if (ch === '"') {
      out += '\\'.repeat(backslashes * 2 + 1) + '"';
      backslashes = 0;
    } else {
      if (backslashes > 0) {
        out += '\\'.repeat(backslashes);
        backslashes = 0;
      }
      out += ch;
    }
  }
  if (backslashes > 0) out += '\\'.repeat(backslashes * 2);
  return out + '"';
}

export function buildWindowsCommandLine(executablePath: string, args: readonly string[]): string {
  return [executablePath, ...args].map(quoteWindowsArg).join(' ');
}

interface PendingRpc {
  op: Win32BrokerRequestOpV1;
  resolve: (value: unknown) => void;
  reject: (error: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

interface ReclaimableRun extends ServiceHandleHolder {
  key: string;
  nonce: string;
  identity?: VerifiedProcessIdentity;
  reclaimable: boolean;
  reclaimTries: number;
  exited: boolean;
  exitCode?: number;
  ownedByCaller?: boolean;
  onExit?: (code: number) => void;
  onBroker?: (back: boolean, ended?: boolean) => void;
}

class BoundedBuffer {
  private readonly chunks: Buffer[] = [];
  private total = 0;
  private readonly maxBytes: number;
  constructor(maxBytes: number) {
    this.maxBytes = Math.max(0, maxBytes);
  }
  push(chunk: Buffer): void {
    if (this.maxBytes === 0 || this.total >= this.maxBytes) return;
    const remaining = this.maxBytes - this.total;
    if (chunk.length <= remaining) {
      this.chunks.push(Buffer.from(chunk));
      this.total += chunk.length;
    } else {
      this.chunks.push(Buffer.from(chunk.subarray(0, remaining)));
      this.total += remaining;
    }
  }
  toString(): string {
    return Buffer.concat(this.chunks).toString('utf8');
  }
}

export interface StdioPipeBundle {
  pipeName: string;
  nonce: string;
  writeStdin(chunk: string | Buffer): void;
  endStdin(): void;
  stdoutText(): string;
  stderrText(): string;
  waitStreamsClosed(timeoutMs?: number): Promise<void>;
  close(): void;
}

export function createWin32StdioPipeBundle(nonce: string, maxOutputBytes: number): Promise<StdioPipeBundle> {
  const pipeName = `\\\\.\\pipe\\lattice-stdio-${process.pid}-${crypto.randomBytes(8).toString('hex')}`;
  const stdoutBuf = new BoundedBuffer(maxOutputBytes);
  const stderrBuf = new BoundedBuffer(maxOutputBytes);
  let stdinSocket: net.Socket | undefined;
  let stdoutSocket: net.Socket | undefined;
  let stderrSocket: net.Socket | undefined;
  const pendingStdin: Array<{ type: 'data'; chunk: Buffer } | { type: 'end' }> = [];
  let stdinClosedRequested = false;
  let stdoutEnded = false;
  let stderrEnded = false;
  let closed = false;
  let streamsClosedResolve: (() => void) | undefined;
  const streamsClosedPromise = new Promise<void>((resolve) => {
    streamsClosedResolve = resolve;
  });

  const checkDone = () => {
    if (closed || (stdoutEnded && stderrEnded)) {
      streamsClosedResolve?.();
    }
  };

  const server = net.createServer((socket) => {
    let header: Buffer = Buffer.alloc(0);
    let claimedSlot: number | undefined;
    const onData = (chunk: Buffer) => {
      if (claimedSlot !== undefined) {
        if (claimedSlot === 1) stdoutBuf.push(chunk);
        else if (claimedSlot === 2) stderrBuf.push(chunk);
        return;
      }
      header = header.length === 0 ? chunk : Buffer.concat([header, chunk]);
      if (header.length < 33) return;
      const tag = header.subarray(0, 33).toString('ascii');
      const rest = header.subarray(33);
      if (!tag.startsWith(nonce)) {
        socket.destroy();
        return;
      }
      const slot = Number(tag.slice(32));
      if (slot === 0 && !stdinSocket) {
        claimedSlot = 0;
        stdinSocket = socket;
        for (const item of pendingStdin) {
          if (item.type === 'data') stdinSocket.write(item.chunk);
          else stdinSocket.end();
        }
        pendingStdin.length = 0;
        if (stdinClosedRequested) stdinSocket.end();
      } else if (slot === 1 && !stdoutSocket) {
        claimedSlot = 1;
        stdoutSocket = socket;
        if (rest.length > 0) stdoutBuf.push(rest);
        socket.on('end', () => { stdoutEnded = true; checkDone(); });
        socket.on('close', () => { stdoutEnded = true; checkDone(); });
      } else if (slot === 2 && !stderrSocket) {
        claimedSlot = 2;
        stderrSocket = socket;
        if (rest.length > 0) stderrBuf.push(rest);
        socket.on('end', () => { stderrEnded = true; checkDone(); });
        socket.on('close', () => { stderrEnded = true; checkDone(); });
      } else {
        socket.destroy();
        return;
      }
      if (claimedSlot === 0 && rest.length > 0) {
        // Stdin is write-only from service to child; ignore unexpected bytes.
      }
    };
    socket.on('data', onData);
    socket.on('error', () => {
      if (claimedSlot === 1) stdoutEnded = true;
      if (claimedSlot === 2) stderrEnded = true;
      checkDone();
    });
  });

  return new Promise<StdioPipeBundle>((resolve, reject) => {
    server.once('error', reject);
    server.listen(pipeName, () => {
      server.removeListener('error', reject);
      resolve({
        pipeName,
        nonce,
        writeStdin(chunk: string | Buffer) {
          const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, 'utf8');
          if (stdinSocket && !stdinSocket.destroyed) stdinSocket.write(buf);
          else pendingStdin.push({ type: 'data', chunk: buf });
        },
        endStdin() {
          stdinClosedRequested = true;
          if (stdinSocket && !stdinSocket.destroyed) stdinSocket.end();
          else pendingStdin.push({ type: 'end' });
        },
        stdoutText: () => stdoutBuf.toString(),
        stderrText: () => stderrBuf.toString(),
        async waitStreamsClosed(timeoutMs = 1500) {
          if (stdoutEnded && stderrEnded) return;
          let timer: ReturnType<typeof setTimeout> | undefined;
          await Promise.race([
            streamsClosedPromise,
            new Promise<void>((r) => {
              timer = setTimeout(r, timeoutMs);
              timer.unref?.();
            }),
          ]);
          if (timer) clearTimeout(timer);
        },
        close() {
          if (closed) return;
          closed = true;
          stdoutEnded = true;
          stderrEnded = true;
          try { stdinSocket?.destroy(); } catch { /* ignore */ }
          try { stdoutSocket?.destroy(); } catch { /* ignore */ }
          try { stderrSocket?.destroy(); } catch { /* ignore */ }
          try { server.close(); } catch { /* ignore */ }
          checkDone();
        },
      });
    });
  });
}

export class RustWin32BrokerClient implements ProcessHost {
  private readonly options: RustBrokerClientOptions;
  private broker: ChildProcessWithoutNullStreams | undefined;
  private starting: Promise<void> | undefined;
  private readyInfo: Extract<Win32BrokerEventV1, { event: 'ready' }> | undefined;
  private nextId = 1;
  private pending = new Map<number, PendingRpc>();
  private runs = new Map<string, ReclaimableRun>();
  private pendingUnholdHandles: Array<[number, number]> = [];
  private earlyExits = new Map<string, number>();
  private attachedKeys = new Set<string>();
  private nonReplaceableKeys = new Set<string>();
  private lineBuffer = '';
  private unavailableReason: string | undefined;
  private wedgedSince: string | undefined;
  private shuttingDown = false;
  private brokerExitListeners = new Set<(info: { readonly code: number | null; readonly signal: NodeJS.Signals | null; readonly reason: string }) => void>();

  constructor(options: RustBrokerClientOptions = {}) {
    this.options = options;
  }

  /** Registers an observer invoked when the live Rust broker exits unexpectedly (not during explicit shutdown). */
  onBrokerExit(listener: (info: { readonly code: number | null; readonly signal: NodeJS.Signals | null; readonly reason: string }) => void): () => void {
    this.brokerExitListeners.add(listener);
    return () => { this.brokerExitListeners.delete(listener); };
  }

  get brokerPid(): number | undefined {
    return this.readyInfo?.brokerPid ?? this.broker?.pid;
  }

  health(): ProcessHostHealth {
    return {
      backend: 'rust-broker-5b',
      ready: !!this.broker && !!this.readyInfo && this.readyInfo.serviceVerified === true,
      ...(this.readyInfo ? { serviceVerified: this.readyInfo.serviceVerified, brokerPid: this.readyInfo.brokerPid } : {}),
      ...(this.wedgedSince ? { wedgedSince: this.wedgedSince } : {}),
      ...(this.unavailableReason ? { unavailableReason: this.unavailableReason } : {}),
    };
  }

  async warm(): Promise<boolean> {
    try {
      await this.ensureStarted();
      return true;
    } catch {
      return false;
    }
  }

  async ensureStarted(): Promise<void> {
    if (this.shuttingDown) {
      throw new BrokerUnavailableError('SHUTTING_DOWN', 'Rust Win32 broker client is shutting down.');
    }
    if (this.broker && this.readyInfo?.serviceVerified === true) return;
    if (this.starting) return this.starting;
    this.starting = this.startInternal().finally(() => {
      this.starting = undefined;
    });
    return this.starting;
  }

  private async startInternal(): Promise<void> {
    const binaryPath = resolveRustBrokerBinaryPath(this.options.binaryPath);
    if (!binaryPath) {
      const reason = 'Native lattice-process-broker binary not found; falling back to PowerShell adapter.';
      this.unavailableReason = reason;
      this.options.onFallbackReason?.(reason);
      throw new BrokerUnavailableError('ENOENT', reason);
    }

    const args = ['--owner-pid', String(process.pid)];
    if (this.options.simulateUnverifiedService) args.push('--simulate-unverified-service');
    if (this.options.extraArgs) args.push(...this.options.extraArgs);

    let child: ChildProcessWithoutNullStreams;
    try {
      child = nodeSpawn(binaryPath, args, {
        stdio: ['pipe', 'pipe', 'pipe'],
        windowsHide: true,
        env: sanitizeSpawnEnv(process.env),
      });
    } catch (error) {
      const err = error as NodeJS.ErrnoException;
      const reason = `Failed to launch lattice-process-broker (${err.code ?? err.message}); falling back to PowerShell adapter.`;
      this.unavailableReason = reason;
      this.options.onFallbackReason?.(reason);
      throw new BrokerUnavailableError(err.code ?? 'SPAWN_FAILED', reason);
    }

    this.lineBuffer = '';
    const readyTimeoutMs = this.options.readyTimeoutMs ?? BROKER_TIMEOUTS.readyTimeoutMs;

    const ready = await new Promise<Extract<Win32BrokerEventV1, { event: 'ready' }>>((resolve, reject) => {
      let settled = false;
      let preReadyBuf = '';
      const finish = (err?: Error, evt?: Extract<Win32BrokerEventV1, { event: 'ready' }>) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        child.stdout.off('data', onPreData);
        child.off('error', onPreError);
        child.off('exit', onPreExit);
        if (err) reject(err);
        else resolve(evt!);
      };

      const timer = setTimeout(() => {
        try { child.kill(); } catch { /* ignore */ }
        finish(new BrokerUnavailableError('READY_TIMEOUT', `Timed out waiting ${readyTimeoutMs}ms for lattice-process-broker ready event.`));
      }, readyTimeoutMs);
      timer.unref?.();

      const onPreError = (err: NodeJS.ErrnoException) => {
        finish(new BrokerUnavailableError(err.code ?? 'SPAWN_ERROR', `lattice-process-broker failed to start (${err.code ?? err.message}).`));
      };
      const onPreExit = (code: number | null, signal: NodeJS.Signals | null) => {
        finish(new BrokerUnavailableError('PREMATURE_EXIT', `lattice-process-broker exited before ready (code=${code}, signal=${signal}).`));
      };
      const onPreData = (chunk: Buffer) => {
        preReadyBuf += chunk.toString('utf8');
        if (Buffer.byteLength(preReadyBuf, 'utf8') > WIN32_BROKER_MAX_BUFFER_BYTES) {
          try { child.kill(); } catch { /* ignore */ }
          finish(new BrokerUnavailableError('BUFFER_OVERFLOW', 'Broker exceeded 4 MiB line buffer before ready.'));
          return;
        }
        const nl = preReadyBuf.indexOf('\n');
        if (nl < 0) return;
        const firstLine = preReadyBuf.slice(0, nl).trim();
        const rest = preReadyBuf.slice(nl + 1);
        try {
          const frame = parseWin32BrokerFrameV1(firstLine);
          if ('event' in frame && frame.event === 'ready') {
            this.lineBuffer = rest;
            finish(undefined, frame);
          } else {
            try { child.kill(); } catch { /* ignore */ }
            finish(new BrokerUnavailableError('INVALID_READY', 'First frame from lattice-process-broker was not ready.'));
          }
        } catch (err) {
          try { child.kill(); } catch { /* ignore */ }
          finish(new BrokerUnavailableError('INVALID_READY', `Malformed ready frame from lattice-process-broker: ${(err as Error).message}`));
        }
      };

      child.stdout.on('data', onPreData);
      child.once('error', onPreError);
      child.once('exit', onPreExit);
    });

    // The owner’s locked WP-2 decision (2026-12-02): if serviceVerified === false, fail closed and fall back cleanly.
    if (ready.serviceVerified !== true) {
      try { child.stdin.end(); } catch { /* ignore */ }
      try { child.kill(); } catch { /* ignore */ }
      const reason = 'lattice-process-broker reported serviceVerified === false; failing closed and falling back to PowerShell adapter.';
      this.unavailableReason = reason;
      this.options.onFallbackReason?.(reason);
      throw new BrokerUnavailableError('SERVICE_UNVERIFIED', reason);
    }

    this.broker = child;
    this.readyInfo = ready;
    this.unavailableReason = undefined;
    this.wedgedSince = undefined;

    child.stdout.on('data', (chunk: Buffer) => this.onStdoutData(child, chunk));
    child.stderr.on('data', () => {
      // Broker emits structured errors on stdout; drain stderr to avoid pipe stalls.
    });
    child.on('exit', (code, signal) => this.handleBrokerProcessExit(child, code, signal));
    child.on('error', () => this.handleBrokerProcessExit(child, null, null));
    if (this.options.unrefChild) {
      child.unref();
      (child.stdout as unknown as { unref?: () => void }).unref?.();
      (child.stderr as unknown as { unref?: () => void }).unref?.();
      (child.stdin as unknown as { unref?: () => void }).unref?.();
    }

    if (this.lineBuffer.length > 0) {
      this.drainLineBuffer(child);
    }

    // Reclaim every service-held runtime BEFORE any new caller requests are accepted.
    await this.reclaimHeldRuns(child);
  }

  private onStdoutData(child: ChildProcessWithoutNullStreams, chunk: Buffer): void {
    if (child !== this.broker) return;
    this.lineBuffer += chunk.toString('utf8');
    if (Buffer.byteLength(this.lineBuffer, 'utf8') > WIN32_BROKER_MAX_BUFFER_BYTES) {
      this.unavailableReason = 'Broker output buffer exceeded 4 MiB.';
      try { child.kill(); } catch { /* ignore */ }
      return;
    }
    this.drainLineBuffer(child);
  }

  private drainLineBuffer(child: ChildProcessWithoutNullStreams): void {
    while (true) {
      const nl = this.lineBuffer.indexOf('\n');
      if (nl < 0) break;
      const line = this.lineBuffer.slice(0, nl).trim();
      this.lineBuffer = this.lineBuffer.slice(nl + 1);
      if (!line) continue;
      let frame;
      try {
        frame = parseWin32BrokerFrameV1(line);
      } catch {
        continue;
      }
      if ('event' in frame) {
        this.handleEvent(frame);
      } else if ('ok' in frame) {
        const entry = this.pending.get(frame.id);
        if (!entry) continue;
        this.pending.delete(frame.id);
        clearTimeout(entry.timer);
        if (!frame.ok) {
          entry.reject(Object.assign(new Error(frame.error.message), { code: frame.error.code }));
        } else {
          try {
            const validated = parseWin32BrokerResponseForOpV1(entry.op, frame);
            if (!validated.ok) {
              entry.reject(Object.assign(new Error(validated.error.message), { code: validated.error.code }));
            } else {
              entry.resolve(validated.value);
            }
          } catch (err) {
            entry.reject(err as Error);
          }
        }
      }
      if (child !== this.broker) break;
    }
  }

  private handleEvent(evt: Win32BrokerEventV1): void {
    if (evt.event === 'made') {
      const run = this.runs.get(evt.key);
      if (run && run.nonce === evt.nonce) {
        run.identity = evt.identity;
        run.handles = [evt.serviceProcessHandle, run.handles?.[1] ?? 0];
      }
      return;
    }
    if (evt.event === 'job-held') {
      const run = this.runs.get(evt.key);
      if (run && run.nonce === evt.nonce) {
        run.handles = [run.handles?.[0] ?? 0, evt.serviceJobHandle];
      }
      return;
    }
    if (evt.event === 'exit') {
      const run = this.runs.get(evt.key);
      if (run && run.nonce === evt.nonce) {
        if (!run.exited) {
          run.exited = true;
          run.exitCode = evt.code;
          run.onExit?.(evt.code);
        }
      } else {
        this.earlyExits.set(`${evt.key}:${evt.nonce}`, evt.code);
      }
    }
  }

  private handleBrokerProcessExit(child: ChildProcessWithoutNullStreams, code: number | null, signal: NodeJS.Signals | null): void {
    if (child !== this.broker) return;
    this.broker = undefined;
    this.readyInfo = undefined;
    this.lineBuffer = '';
    const reason = `lattice-process-broker exited (code=${code}, signal=${signal}).`;
    const err = new BrokerUnavailableError('BROKER_EXITED', reason);
    for (const [id, entry] of this.pending) {
      this.pending.delete(id);
      clearTimeout(entry.timer);
      entry.reject(err);
    }
    if (!this.shuttingDown && this.brokerExitListeners.size > 0) {
      for (const listener of [...this.brokerExitListeners]) {
        try { listener({ code, signal, reason }); } catch { /* observer error must not block broker recovery */ }
      }
    }
    // Non-reclaimable keys are no longer attached once the broker is gone; reclaimable runs keep their service-held handles!
    let hasWatchedReclaimable = false;
    for (const key of this.attachedKeys) {
      if (!this.runs.has(key)) {
        this.attachedKeys.delete(key);
        this.nonReplaceableKeys.delete(key);
      }
    }
    for (const run of this.runs.values()) {
      if (run.reclaimable && run.identity && !run.exited && run.onBroker) {
        hasWatchedReclaimable = true;
      }
    }
    if (hasWatchedReclaimable && !this.shuttingDown) {
      void this.ensureStarted().catch(() => {
        for (const run of this.runs.values()) {
          if (run.reclaimable && run.identity && !run.exited) {
            try { run.onBroker?.(false); } catch { /* ignore */ }
          }
        }
      });
    }
  }

  private async reclaimHeldRuns(child: ChildProcessWithoutNullStreams): Promise<void> {
    if (this.pendingUnholdHandles.length > 0) {
      const queued = [...this.pendingUnholdHandles];
      this.pendingUnholdHandles = [];
      for (const [serviceProcessHandle, serviceJobHandle] of queued) {
        try {
          await this.callOnBroker(child, 'unhold', { serviceProcessHandle, serviceJobHandle });
        } catch {
          this.pendingUnholdHandles.push([serviceProcessHandle, serviceJobHandle]);
        }
      }
    }
    if (!BROKER_RECOVERY_POLICY.reclaimBeforeNewRequests) return;
    for (const [key, run] of this.runs) {
      if (!run.reclaimable || !run.identity || !run.handles || run.handles[0] <= 0) continue;
      if (run.reclaimTries >= BROKER_RECOVERY_POLICY.maxReclaimTries) continue;
      run.reclaimTries += 1;
      try {
        const res = await this.callOnBroker(child, 'reclaim', {
          key,
          nonce: run.nonce,
          identity: run.identity,
          serviceProcessHandle: run.handles[0],
          serviceJobHandle: run.handles[1],
        });
        if (res.result === 'reclaimed') {
          run.reclaimTries = 0;
          this.attachedKeys.add(key);
          if (res.ended && !run.exited) {
            const exitResp = await this.callOnBroker(child, 'exit-of', { key }).catch(() => ({ result: 'unknown' as const }));
            const exitCode = exitResp.result === 'exited' ? exitResp.code : 0;
            run.exited = true;
            run.exitCode = exitCode;
            run.onExit?.(exitCode);
          }
          try { run.onBroker?.(true, res.ended); } catch { /* ignore */ }
        } else {
          try { run.onBroker?.(false); } catch { /* ignore */ }
        }
      } catch {
        // Leave service-held handles untouched for a later replacement broker.
      }
    }
  }

  private nextRequestId(): number {
    const id = this.nextId;
    this.nextId = id >= WIN32_BROKER_MAX_REQUEST_ID ? 1 : id + 1;
    return id;
  }

  private callOnBroker<Op extends Win32BrokerRequestOpV1>(
    child: ChildProcessWithoutNullStreams,
    op: Op,
    payload: Record<string, unknown>,
    timeoutMs = this.options.requestTimeoutMs ?? BROKER_TIMEOUTS.requestTimeoutMs,
  ): Promise<Win32BrokerResponseMapV1[Op]> {
    const id = this.nextRequestId();
    const frame = { protocolVersion: WIN32_BROKER_PROTOCOL_VERSION, id, op, ...payload } as Win32BrokerRequestV1;
    const wire = `${serializeWin32BrokerFrameV1(frame)}\n`;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        const isCriticalStartOrReclaim = op === 'spawn' || op === 'spawn-probe' || op === 'reclaim';
        let endedStuckBroker = false;
        if (isCriticalStartOrReclaim) {
          if (this.nonReplaceableKeys.size === 0) {
            // Broker holds only reclaimable jobs: end the stuck broker so a fresh replacement can reclaim held handles.
            endedStuckBroker = true;
            try { child.kill(); } catch { /* ignore */ }
          } else {
            this.wedgedSince = new Date().toISOString();
          }
        }
        reject(Object.assign(new Error(`Broker op '${op}' timed out after ${timeoutMs}ms.`), {
          code: 'TIMEOUT',
          endedStuckBroker,
        }));
      }, timeoutMs);
      timer.unref?.();
      this.pending.set(id, {
        op,
        resolve: resolve as (v: unknown) => void,
        reject,
        timer,
      });
      child.stdin.write(wire, (writeErr) => {
        if (writeErr) {
          this.pending.delete(id);
          clearTimeout(timer);
          reject(writeErr);
        }
      });
    });
  }

  async call<Op extends Win32BrokerRequestOpV1>(
    op: Op,
    payload: Record<string, unknown> = {},
    timeoutMs?: number,
  ): Promise<Win32BrokerResponseMapV1[Op]> {
    await this.ensureStarted();
    if (!this.broker) {
      throw new BrokerUnavailableError('BROKER_NOT_RUNNING', 'lattice-process-broker is not running.');
    }
    return this.callOnBroker(this.broker, op, payload, timeoutMs);
  }

  private maybeEndWedgedBroker(): void {
    if (!this.wedgedSince || this.nonReplaceableKeys.size > 0 || !this.broker) return;
    this.wedgedSince = undefined;
    try { this.broker.kill(); } catch { /* ignore */ }
  }

  /** Kills the live broker child process directly (used by crash-survival / reclaim tests). */
  killBrokerForTesting(): number | undefined {
    const pid = this.broker?.pid;
    if (this.broker) {
      try { this.broker.kill('SIGKILL'); } catch { /* ignore */ }
    }
    return pid;
  }

  async ping(): Promise<boolean> {
    const res = await this.call('ping');
    return res.pong === true;
  }

  async limitHit(key: string): Promise<'detached' | 'hit' | 'no'> {
    const res = await this.call('limit-hit', { key });
    return res.result;
  }

  async describe(pid: number): Promise<BrokerJobMember | null> {
    const res = await this.call('describe', { pid });
    return res.member;
  }

  async ownCommand(
    key: string,
    pid: number,
    executablePath: string,
    activeProcessLimit: number,
    ownerPid = process.pid,
  ): Promise<Win32BrokerResponseMapV1['own-command']> {
    const res = await this.call('own-command', { key, pid, executablePath, ownerPid, activeProcessLimit });
    if (res.result === 'attached') {
      this.attachedKeys.add(key);
      this.nonReplaceableKeys.add(key);
    }
    return res;
  }

  async ownTerminal(
    key: string,
    pid: number,
    executablePath: string,
    ownerPid = process.pid,
    options?: { readonly adoptDescendants?: boolean },
  ): Promise<Win32BrokerResponseMapV1['own-terminal']> {
    const res = await this.call('own-terminal', {
      key,
      pid,
      executablePath,
      ownerPid,
      ...(options?.adoptDescendants !== undefined ? { adoptDescendants: options.adoptDescendants } : {}),
    });
    if (res.result === 'attached') {
      this.attachedKeys.add(key);
      this.nonReplaceableKeys.add(key);
    }
    return res;
  }

  /**
   * Re-attaches an orphaned terminal-host under fresh Win32 job custody after a real service restart
   * where the original parent service (`previousOwnerPid`) has exited. Verifies exact PID + createdAtNs +
   * canonical executable path + original parent relationship inside the Rust broker.
   */
  async reownTerminal(
    key: string,
    pid: number,
    executablePath: string,
    expectedCreatedAtNs: string,
    previousOwnerPid: number,
    ownerPid = process.pid,
    options?: { readonly adoptDescendants?: boolean },
  ): Promise<Win32BrokerResponseMapV1['own-terminal']> {
    if (!/^[1-9]\d{0,19}$/.test(expectedCreatedAtNs) || !Number.isInteger(previousOwnerPid) || previousOwnerPid <= 0) {
      throw Object.assign(
        new Error('reownTerminal requires positive decimal expectedCreatedAtNs and positive integer previousOwnerPid.'),
        { code: 'INVALID_REOWN_REQUEST' },
      );
    }
    const res = await this.call('own-terminal', {
      key,
      pid,
      executablePath,
      ownerPid,
      allowOrphaned: true,
      expectedCreatedAtNs,
      previousOwnerPid,
      ...(options?.adoptDescendants !== undefined ? { adoptDescendants: options.adoptDescendants } : {}),
    });
    if (res.result === 'attached') {
      this.attachedKeys.add(key);
      this.nonReplaceableKeys.add(key);
    }
    return res;
  }

  async ownRuntime(
    key: string,
    pid: number,
    executablePath: string,
    ownerPid = process.pid,
  ): Promise<Win32BrokerResponseMapV1['own']> {
    const res = await this.call('own', { key, pid, executablePath, ownerPid });
    if (res.result === 'attached') {
      this.attachedKeys.add(key);
      this.nonReplaceableKeys.add(key);
    }
    return res;
  }

  async adopt(key: string): Promise<{ adopted: number; missed: number; capHit?: boolean } | undefined> {
    const res = await this.call('adopt', { key });
    if (res.result === 'adopted') {
      return {
        adopted: res.adopted,
        missed: res.missed,
        ...(res.capHit !== undefined ? { capHit: res.capHit } : {}),
      };
    }
    return undefined;
  }

  async terminateRuntime(key: string): Promise<Win32BrokerResponseMapV1['terminate']> {
    return this.call('terminate', { key });
  }

  async exitOfRuntime(key: string): Promise<Win32BrokerResponseMapV1['exit-of']> {
    return this.call('exit-of', { key });
  }

  async inspectPid(
    pid: number,
    expected?: VerifiedProcessIdentity,
    end = false,
  ): Promise<ProcessObservation> {
    if (end) {
      assertValidTerminationTarget(expected);
    }
    return this.call('inspect', {
      pid,
      ...(expected ? { expected } : {}),
      end,
    });
  }

  isAttached(key: string): boolean {
    return this.attachedKeys.has(key);
  }

  startedAs(key: string): VerifiedProcessIdentity | undefined {
    return this.runs.get(key)?.identity;
  }

  offExit(key: string, listener: (code: number) => void): void {
    const run = this.runs.get(key);
    if (run && run.onExit === listener) {
      run.onExit = undefined;
    }
  }

  /**
   * Starts a managed provider runtime over a caller-owned named stdio pipe (`StartedChild`) using
   * `Win32BrokerProtocolV1` (`op: 'spawn'` / `'spawn-probe'`). Preserves service-held handles for
   * broker crash survival and reclaim, without buffering stdio into a one-shot string.
   */
  async startRuntimeStreamed(
    key: string,
    request: StreamedRuntimeSpawnRequest,
    onExit: (code: number) => void,
    watch: StreamedRuntimeSpawnWatch = {},
    timeoutMs = this.options.startTimeoutMs ?? BROKER_TIMEOUTS.startTimeoutMs,
  ): Promise<StreamedRuntimeSpawnReply> {
    if (watch.cancelled?.()) return { result: 'cancelled' };
    if (this.wedgedSince) {
      return { result: 'failed', stage: 'unavailable', code: -1, retry: true };
    }
    await this.ensureStarted();
    if (watch.cancelled?.()) return { result: 'cancelled' };

    const existing = this.runs.get(key);
    if (existing?.exited) {
      await this.detach(key);
    }
    const deadline = Date.now() + BROKER_TIMEOUTS.keyWaitMs;
    while ((this.attachedKeys.has(key) || this.runs.has(key)) && Date.now() < deadline) {
      if (watch.cancelled?.()) return { result: 'cancelled' };
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    if (this.attachedKeys.has(key) || this.runs.has(key)) {
      return { result: 'failed', stage: 'exists', code: -1, retry: true };
    }

    const run: ReclaimableRun = {
      key,
      nonce: request.nonce,
      reclaimable: true,
      reclaimTries: 0,
      exited: false,
      ownedByCaller: true,
      onExit,
      ...(watch.onBroker ? { onBroker: watch.onBroker } : {}),
    };
    this.runs.set(key, run);
    watch.asked?.();

    const op = request.openCodeProbe ? 'spawn-probe' : 'spawn';
    const cleanEnv = request.envBlock.filter((entry) => !entry.includes('\0') && entry.indexOf('=', 1) > 0);
    const payload: Record<string, unknown> = {
      key,
      app: request.app,
      expectedExecutable: request.expectedExecutable,
      commandLine: request.commandLine,
      envBlock: cleanEnv,
      cwd: request.cwd,
      pipeName: request.pipeName,
      nonce: request.nonce,
      hide: request.hide,
      ...(request.openCodeProbe
        ? {
            probeDeadlineTicks: request.probeDeadlineTicks ?? Math.floor(os.uptime() * 1000) + timeoutMs,
            activeProcessLimit: request.activeProcessLimit ?? 12,
          }
        : {}),
    };

    let resp;
    try {
      resp = await this.call(op, payload, timeoutMs);
    } catch (err) {
      const e = err as Error & { code?: string; endedStuckBroker?: boolean };
      const hasHeldHandles = !!(run.handles && (run.handles[0] > 0 || run.handles[1] > 0));
      const madeArrived = !!(run.identity || hasHeldHandles);
      if (madeArrived) {
        if (e.code === 'TIMEOUT' && !e.endedStuckBroker) {
          const termRes = await this.call('terminate', { key }).catch(() => ({ result: 'refused' as const }));
          const termConfirmed = termRes.result === 'ended' || termRes.result === 'cancelled' || termRes.result === 'gone' || termRes.result === 'detached';
          if (termConfirmed) {
            await this.detach(key, { omitServiceHandles: termRes.result === 'cancelled' }).catch(() => false);
          } else {
            this.attachedKeys.add(key);
            this.wedgedSince ??= new Date().toISOString();
          }
          return { result: 'failed', stage: 'stuck', code: -1, kept: true };
        }
        if (run.identity && (e.endedStuckBroker || e.code === 'BROKER_EXITED')) {
          return { result: 'started', identity: run.identity };
        }
        const taken = takeServiceHandlesOnce(run);
        if (taken) {
          this.pendingUnholdHandles.push([taken.serviceProcessHandle, taken.serviceJobHandle]);
        }
        this.runs.delete(key);
        this.attachedKeys.delete(key);
        return { result: 'failed', stage: e.code === 'TIMEOUT' ? 'timeout' : 'broker-lost', code: -1 };
      }

      this.runs.delete(key);
      if (err instanceof BrokerUnavailableError) {
        throw err;
      }
      if (e.code === 'TIMEOUT' && !e.endedStuckBroker) {
        const termRes = await this.call('terminate', { key }).catch(() => ({ result: 'refused' as const }));
        return termRes.result === 'cancelled'
          ? { result: 'failed', stage: 'stalled', code: -1 }
          : { result: 'failed', stage: 'stuck', code: -1, kept: true };
      }
      if (e.code === 'TIMEOUT') {
        return { result: 'failed', stage: 'timeout', code: -1 };
      }
      if (e.code === 'BROKER_EXITED') {
        return { result: 'failed', stage: 'broker-lost', code: -1 };
      }
      throw err;
    }

    if (resp.result === 'cancelled') {
      const taken = takeServiceHandlesOnce(run);
      this.runs.delete(key);
      if (taken && this.broker) {
        await this.call('unhold', { serviceProcessHandle: taken.serviceProcessHandle, serviceJobHandle: taken.serviceJobHandle }).catch(() => undefined);
      }
      return { result: 'cancelled' };
    }
    if (resp.result === 'exists') {
      this.runs.delete(key);
      return { result: 'failed', stage: 'exists', code: -1, retry: true };
    }
    if (resp.result !== 'started') {
      const taken = takeServiceHandlesOnce(run);
      this.runs.delete(key);
      if (taken && this.broker) {
        await this.call('unhold', { serviceProcessHandle: taken.serviceProcessHandle, serviceJobHandle: taken.serviceJobHandle }).catch(() => undefined);
      }
      const retry = resp.created === true ? resp.gone === true : !(resp.stage === 'create' && SPAWN_REFUSAL_SET.has(resp.code));
      return {
        result: 'failed',
        stage: resp.stage,
        code: resp.code,
        retry,
        ...(resp.created === true && resp.pid !== undefined ? { made: resp.pid } : {}),
      };
    }

    run.identity = resp.identity;
    run.handles = resp.serviceHandles;
    this.attachedKeys.add(key);
    const earlyKey = `${key}:${request.nonce}`;
    const earlyCode = this.earlyExits.get(earlyKey);
    if (earlyCode !== undefined) {
      this.earlyExits.delete(earlyKey);
      if (!run.exited) {
        run.exited = true;
        run.exitCode = earlyCode;
        run.onExit?.(earlyCode);
      }
    }
    return {
      result: 'started',
      identity: resp.identity,
      ...(resp.cleared === false ? { cleared: false as const } : {}),
    };
  }

  async endMember(
    key: string | undefined,
    target: VerifiedProcessIdentity,
    requireHelper: boolean,
  ): Promise<BrokerEndMemberResult> {
    assertValidTerminationTarget(target);
    const res = await this.call('end-member', { ...(key ? { key } : {}), target, requireHelper });
    return res.result;
  }

  async detach(key: string, options: { omitServiceHandles?: boolean } = {}): Promise<boolean> {
    const run = this.runs.get(key);
    const peekHandles =
      !options.omitServiceHandles && run?.handles && (run.handles[0] > 0 || run.handles[1] > 0)
        ? { serviceProcessHandle: run.handles[0], serviceJobHandle: run.handles[1] }
        : undefined;
    if (!this.broker) {
      if (peekHandles && run) {
        // Broker is gone; queue handles for unhold on replacement broker rather than leaking them.
        const taken = takeServiceHandlesOnce(run);
        if (taken) {
          this.pendingUnholdHandles.push([taken.serviceProcessHandle, taken.serviceJobHandle]);
        }
      }
      this.runs.delete(key);
      this.attachedKeys.delete(key);
      this.nonReplaceableKeys.delete(key);
      return !peekHandles;
    }
    try {
      const res = await this.call('detach', {
        key,
        ...(peekHandles ?? {}),
      });
      if (res.result !== 'detached') return false;
      if (run) takeServiceHandlesOnce(run);
      this.runs.delete(key);
      this.attachedKeys.delete(key);
      this.nonReplaceableKeys.delete(key);
      this.maybeEndWedgedBroker();
      return true;
    } catch {
      // S1: Do not drop run tracking, key sets, or service handles when broker detach fails.
      return false;
    }
  }

  async inspect(target: VerifiedProcessIdentity): Promise<ProcessObservation> {
    assertValidTerminationTarget(target);
    return this.call('inspect', { pid: target.pid, expected: target, end: false });
  }

  async terminate(target: VerifiedProcessIdentity): Promise<ProcessObservation> {
    assertValidTerminationTarget(target);
    return this.call('inspect', { pid: target.pid, expected: target, end: true });
  }

  async terminateTree(key: string, options: { adopt?: boolean } = {}): Promise<BrokerEndJobResult> {
    const res = await this.call('end-job', { key, ...(options.adopt ? { adopt: true } : {}) });
    if (res.result === 'ended' && res.remaining === 0) {
      this.attachedKeys.delete(key);
      this.nonReplaceableKeys.delete(key);
      const run = this.runs.get(key);
      if (run) {
        this.runs.delete(key);
        const taken = takeServiceHandlesOnce(run);
        if (taken && this.broker) {
          await this.call('unhold', {
            serviceProcessHandle: taken.serviceProcessHandle,
            serviceJobHandle: taken.serviceJobHandle,
          }).catch(() => {
            this.pendingUnholdHandles.push([taken.serviceProcessHandle, taken.serviceJobHandle]);
          });
        }
      }
      this.maybeEndWedgedBroker();
      return {
        result: 'ended',
        remaining: 0,
        ...(res.adopted !== undefined ? { adopted: res.adopted } : {}),
        ...(res.measurement ? { measurement: res.measurement } : {}),
      };
    }
    if (res.result === 'detached') {
      this.attachedKeys.delete(key);
      this.nonReplaceableKeys.delete(key);
      this.maybeEndWedgedBroker();
      return { result: 'detached' };
    }
    if (res.result === 'remaining' || res.result === 'unknown') {
      // S2 + S4: Keep keys tracked when processes remain or exit confirmation is unknown.
      return {
        result: res.result,
        ...(res.remaining !== undefined ? { remaining: res.remaining } : {}),
        ...(res.adopted !== undefined ? { adopted: res.adopted } : {}),
        ...(res.measurement ? { measurement: res.measurement } : {}),
      };
    }
    return { result: res.result };
  }

  async adoptMembers(key: string): Promise<{ adopted: number; missed: number; capHit?: boolean } | undefined> {
    const res = await this.call('adopt-members', { key });
    if (res.result === 'adopted') {
      return {
        adopted: res.adopted,
        missed: res.missed,
        ...(res.capHit !== undefined ? { capHit: res.capHit } : {}),
      };
    }
    return undefined;
  }

  async members(key: string): Promise<BrokerJobSnapshot> {
    return this.call('members', { key });
  }

  async release(key: string): Promise<'released' | 'kept' | 'detached'> {
    const res = await this.call('release', { key });
    if (res.result === 'released' || res.result === 'detached') {
      this.attachedKeys.delete(key);
      this.nonReplaceableKeys.delete(key);
      const run = this.runs.get(key);
      if (run) {
        this.runs.delete(key);
        const taken = takeServiceHandlesOnce(run);
        if (taken && this.broker) {
          await this.call('unhold', {
            serviceProcessHandle: taken.serviceProcessHandle,
            serviceJobHandle: taken.serviceJobHandle,
          }).catch(() => undefined);
        }
      }
    }
    return res.result;
  }

  async spawn(request: ProcessSpawnRequest): Promise<ProcessHandle> {
    const policy: WorkloadLifetimePolicy = { ...DEFAULT_WORKLOAD_POLICIES[request.workload], ...(request.policy ?? {}) };
    const envObj = sanitizeSpawnEnv(request.env ?? process.env, {
      extraAllowlist: request.extraEnvAllowlist,
      explicitOverrides: request.explicitEnvOverrides,
    });

    if (request.workload === 'turn_managed' || request.workload === 'probe_oneshot') {
      return this.spawnViaBrokerCreateProcess(request, policy, envObj);
    }
    return this.spawnViaNodeAttach(request, policy, envObj);
  }

  private async spawnViaBrokerCreateProcess(
    request: ProcessSpawnRequest,
    policy: WorkloadLifetimePolicy,
    envObj: Record<string, string>,
  ): Promise<ProcessHandle> {
    await this.ensureStarted();

    // R7: Never overwrite an active kept run (which would leak its service handles); clean up exited ones first.
    const existingRun = this.runs.get(request.key);
    if (existingRun) {
      if (existingRun.exited) {
        await this.detach(request.key);
      } else {
        throw Object.assign(
          new Error(`Run key '${request.key}' is already held by an active runtime.`),
          { code: 'EXISTS' },
        );
      }
    }

    const nonce = crypto.randomBytes(16).toString('hex');
    const pipeBundle = await createWin32StdioPipeBundle(nonce, policy.maxOutputBytes);
    const envBlock = Object.entries(envObj).map(([k, v]) => `${k}=${v}`);
    const commandLine = buildWindowsCommandLine(request.executablePath, request.args);

    let exitResolve!: (res: ProcessExitResult) => void;
    const exitedPromise = new Promise<ProcessExitResult>((resolve) => {
      exitResolve = resolve;
    });
    let exitSettled = false;
    let timedOut = false;
    let timeoutTimer: ReturnType<typeof setTimeout> | undefined;

    const run: ReclaimableRun = {
      key: request.key,
      nonce,
      reclaimable: true,
      reclaimTries: 0,
      exited: false,
      ownedByCaller: false,
      onExit: (code: number) => {
        if (exitSettled) return;
        exitSettled = true;
        if (timeoutTimer) clearTimeout(timeoutTimer);
        void pipeBundle.waitStreamsClosed(1500).finally(() => {
          pipeBundle.close();
          exitResolve({
            code,
            signal: null,
            timedOut,
            stdout: pipeBundle.stdoutText(),
            stderr: pipeBundle.stderrText(),
          });
          // R7: If no caller took ownership of a kept run, automatically clean up its service handles after exit.
          if (!run.ownedByCaller && this.runs.get(request.key) === run) {
            void this.detach(request.key).catch(() => undefined);
          }
        });
      },
    };
    this.runs.set(request.key, run);

    const buildOwnedHandle = (identity: VerifiedProcessIdentity): ProcessHandle => {
      run.ownedByCaller = true;
      this.attachedKeys.add(request.key);
      if (request.stdinMode === 'ignore') {
        pipeBundle.endStdin();
      }
      // Flush any exit event that arrived before the spawn ACK settled.
      const earlyKey = `${request.key}:${nonce}`;
      const earlyCode = this.earlyExits.get(earlyKey);
      if (earlyCode !== undefined) {
        this.earlyExits.delete(earlyKey);
        run.exited = true;
        run.exitCode = earlyCode;
        run.onExit?.(earlyCode);
      }
      if (request.timeoutMs && request.timeoutMs > 0 && !exitSettled) {
        timeoutTimer = setTimeout(() => {
          if (exitSettled) return;
          timedOut = true;
          void this.terminateTree(request.key, { adopt: policy.allowBreakaway });
        }, request.timeoutMs);
        timeoutTimer.unref?.();
      }
      return {
        key: request.key,
        policy,
        identity: Promise.resolve(identity),
        exited: exitedPromise,
        writeStdin: (chunk) => pipeBundle.writeStdin(chunk),
        endStdin: () => pipeBundle.endStdin(),
        terminateTree: async () => this.terminateTree(request.key, { adopt: policy.allowBreakaway }),
        release: async () => this.release(request.key),
      };
    };

    const op = request.workload === 'probe_oneshot' ? 'spawn-probe' : 'spawn';
    const basePayload: Record<string, unknown> = {
      key: request.key,
      app: request.executablePath,
      expectedExecutable: request.executablePath,
      commandLine,
      envBlock,
      cwd: request.cwd,
      pipeName: pipeBundle.pipeName,
      nonce,
      hide: request.windowsHide ?? true,
    };
    if (op === 'spawn-probe') {
      // Match runtime-job.ts and broker.rs GetTickCount64() monotonic boot-uptime clock (ms since boot), NOT epoch time.
      basePayload.probeDeadlineTicks = Math.floor(os.uptime() * 1000) + (request.timeoutMs ?? 60_000);
      basePayload.activeProcessLimit = policy.activeProcessLimit ?? 12;
    }

    let resp;
    try {
      resp = await this.call(op, basePayload, this.options.startTimeoutMs ?? BROKER_TIMEOUTS.startTimeoutMs);
    } catch (err) {
      const e = err as Error & { code?: string; endedStuckBroker?: boolean };
      const hasHeldHandles = !!(run.handles && (run.handles[0] > 0 || run.handles[1] > 0));
      const madeArrived = !!(run.identity || hasHeldHandles);
      if (madeArrived) {
        // R6 + S1:
        // 1) If the broker was KEPT (wedged, non-replaceable), end and detach the created process immediately
        //    and verify BOTH responses. Never swallow terminate/detach failures or claim cleanup succeeded when unconfirmed.
        if (e.code === 'TIMEOUT' && !e.endedStuckBroker) {
          const termRes = await this.call('terminate', { key: request.key }).catch((te) => ({
            result: 'error' as const,
            error: te instanceof Error ? te.message : String(te),
          }));
          const termConfirmed =
            termRes.result === 'ended' ||
            termRes.result === 'cancelled' ||
            termRes.result === 'gone' ||
            termRes.result === 'detached';
          // T2: When terminate returns 'cancelled', `run_spawn` owns closing the pre-resume service handles on its
          // cancel path; omit service handles in detach (and broker also deduplicates them under state.lock()).
          const detached = termConfirmed
            ? await this.detach(request.key, { omitServiceHandles: termRes.result === 'cancelled' }).catch(() => false)
            : false;
          pipeBundle.close();
          if (termConfirmed && detached) {
            throw Object.assign(
              new Error(`Broker kept after spawn timeout for key '${request.key}'; created process terminated and detached.`),
              { code: 'SPAWN_STUCK_ENDED', cause: err },
            );
          }
          // Cleanup was NOT confirmed: retain run/handles and mark broker wedged so ownership is never silently dropped.
          this.attachedKeys.add(request.key);
          this.wedgedSince ??= new Date().toISOString();
          throw Object.assign(
            new Error(
              `Broker kept after spawn timeout for key '${request.key}'; termination/detach was NOT confirmed (terminate=${termRes.result}, detached=${String(detached)}). Handles retained.`,
            ),
            { code: 'SPAWN_STUCK_UNCONFIRMED', cause: err, terminateResult: termRes.result, detached },
          );
        }
        // 2) If the broker went or was ended as stuck AFTER `made` gave us identity, return a live ProcessHandle
        //    so the caller owns the runtime (replacement broker will reclaim it on next call; no duplicate retry).
        if (run.identity && (e.endedStuckBroker || e.code === 'BROKER_EXITED')) {
          return buildOwnedHandle(run.identity);
        }
        // 3) S7.5: Handles arrived without identity on a gone/ended broker: queue handles for unhold on the next
        //    broker so they are not leaked AND clear the key so future spawns are not permanently blocked with EXISTS.
        const taken = takeServiceHandlesOnce(run);
        if (taken) {
          this.pendingUnholdHandles.push([taken.serviceProcessHandle, taken.serviceJobHandle]);
        }
        this.runs.delete(request.key);
        this.attachedKeys.delete(request.key);
        pipeBundle.close();
      } else {
        this.runs.delete(request.key);
        pipeBundle.close();
      }
      throw err;
    }

    if (resp.result !== 'started') {
      this.runs.delete(request.key);
      pipeBundle.close();
      const detail = resp.result === 'failed' ? `${resp.stage} (code ${resp.code})` : resp.result;
      throw Object.assign(new Error(`Broker ${op} failed for key '${request.key}': ${detail}`), {
        code: resp.result === 'exists' ? 'EXISTS' : 'SPAWN_FAILED',
        brokerResponse: resp,
      });
    }

    run.identity = resp.identity;
    run.handles = resp.serviceHandles;
    return buildOwnedHandle(resp.identity);
  }

  private async spawnViaNodeAttach(
    request: ProcessSpawnRequest,
    policy: WorkloadLifetimePolicy,
    envObj: Record<string, string>,
  ): Promise<ProcessHandle> {
    const isDetached = request.workload === 'detached_leave_running';
    const child = nodeSpawn(request.executablePath, [...request.args], {
      cwd: request.cwd,
      env: envObj,
      stdio: [request.stdinMode === 'ignore' ? 'ignore' : 'pipe', 'pipe', 'pipe'],
      detached: isDetached,
      windowsHide: request.windowsHide ?? true,
    });
    if (isDetached) child.unref();

    const stdoutBuf = new BoundedBuffer(policy.maxOutputBytes);
    const stderrBuf = new BoundedBuffer(policy.maxOutputBytes);
    child.stdout?.on('data', (d: Buffer) => stdoutBuf.push(d));
    child.stderr?.on('data', (d: Buffer) => stderrBuf.push(d));

    let identityPromise: Promise<VerifiedProcessIdentity | undefined> = Promise.resolve(undefined);
    if (!isDetached && child.pid) {
      await this.ensureStarted();
      const pid = child.pid;
      if (request.workload === 'command_bounded') {
        identityPromise = this.ownCommand(request.key, pid, request.executablePath, policy.activeProcessLimit ?? 16).then((r) =>
          r.result === 'attached' ? r.identity : undefined,
        );
      } else if (request.workload === 'terminal_interactive' || request.workload === 'local_mcp') {
        identityPromise = this.ownTerminal(request.key, pid, request.executablePath).then((r) =>
          r.result === 'attached' ? r.identity : undefined,
        );
      } else {
        identityPromise = this.call('own', {
          key: request.key,
          pid,
          executablePath: request.executablePath,
          ownerPid: process.pid,
        }).then((r) => {
          if (r.result === 'attached') {
            this.attachedKeys.add(request.key);
            this.nonReplaceableKeys.add(request.key);
            return r.identity;
          }
          return undefined;
        });
      }
      await identityPromise;
    }

    let timedOut = false;
    let timeoutTimer: ReturnType<typeof setTimeout> | undefined;
    const exited = new Promise<ProcessExitResult>((resolve, reject) => {
      child.once('error', (err) => {
        if (timeoutTimer) clearTimeout(timeoutTimer);
        reject(err);
      });
      child.once('close', (code, signal) => {
        if (timeoutTimer) clearTimeout(timeoutTimer);
        resolve({ code, signal, timedOut, stdout: stdoutBuf.toString(), stderr: stderrBuf.toString() });
      });
    });

    if (request.timeoutMs && request.timeoutMs > 0) {
      timeoutTimer = setTimeout(() => {
        timedOut = true;
        if (!isDetached) {
          void this.terminateTree(request.key, { adopt: policy.allowBreakaway });
        } else {
          try { child.kill('SIGKILL'); } catch { /* ignore */ }
        }
      }, request.timeoutMs);
      timeoutTimer.unref?.();
    }

    return {
      key: request.key,
      policy,
      identity: identityPromise,
      exited,
      writeStdin(chunk) {
        child.stdin?.write(chunk);
      },
      endStdin() {
        child.stdin?.end();
      },
      terminateTree: async () => {
        if (isDetached) {
          try { child.kill('SIGKILL'); } catch { /* ignore */ }
          return { result: 'ended', remaining: 0 };
        }
        return this.terminateTree(request.key, { adopt: request.workload !== 'terminal_interactive' && policy.allowBreakaway });
      },
      release: async () => (isDetached ? 'detached' : this.release(request.key)),
    };
  }

  async shutdown(): Promise<void> {
    this.shuttingDown = true;
    // Unhold any remaining service-held handles cleanly before closing broker stdin.
    if (this.broker) {
      const unholds: Array<Promise<unknown>> = [];
      for (const [key, run] of [...this.runs]) {
        this.runs.delete(key);
        const taken = takeServiceHandlesOnce(run);
        if (taken) {
          unholds.push(this.callOnBroker(this.broker, 'unhold', {
            serviceProcessHandle: taken.serviceProcessHandle,
            serviceJobHandle: taken.serviceJobHandle,
          }, 2000).catch(() => undefined));
        }
      }
      if (unholds.length) await Promise.allSettled(unholds);
      const child = this.broker;
      try { child.stdin.end(); } catch { /* ignore */ }
      await new Promise<void>((resolve) => {
        if (child.exitCode !== null || child.killed) { resolve(); return; }
        const timer = setTimeout(() => {
          try { child.kill('SIGKILL'); } catch { /* ignore */ }
          resolve();
        }, 2500);
        timer.unref?.();
        child.once('exit', () => { clearTimeout(timer); resolve(); });
      });
    }
    this.broker = undefined;
    this.readyInfo = undefined;
    this.attachedKeys.clear();
    this.nonReplaceableKeys.clear();
  }
}
