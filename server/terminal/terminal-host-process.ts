import { spawn as nodeSpawn, type ChildProcessByStdio } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import type net from 'node:net';
import path from 'node:path';
import type { Readable, Writable } from 'node:stream';
import { fileURLToPath } from 'node:url';
import type * as NodePty from 'node-pty';
import type { IPty } from 'node-pty';
import { inspectOnce } from '../agents/managed/windows-process-inspect.js';
import {
  clampOrphanGraceMs,
  createClaimVerifyPipeName,
  DEFAULT_HOST_ORPHAN_GRACE_MS,
  filetimeTicksToUnixNs,
  hostChildExited,
  isHostProcessAlive,
  waitForHostChildExit,
  removeHostDescriptor,
  resolveBrokerBinaryForHost,
  resolveCurrentHostBuildId,
  sameCanonicalExecutable,
  startWindowsPipeClientVerifier,
  type PipeClientVerifierHandle,
} from '../runtime-host/host-descriptor.js';
import {
  attachFramedSocket,
  createLocalIpcEndpoint,
  listenLocalIpcServer,
  timingSafeTokenEqual,
  type FramedSocketWriter,
} from '../runtime-host/transport.js';
import {
  buildTerminalShellEnv,
  TERMINAL_HOST_MAX_BACKPRESSURE_BYTES,
  TERMINAL_HOST_MAX_FRAME_BYTES,
  TERMINAL_HOST_PROTOCOL_VERSION,
  TERMINAL_HOST_SCROLLBACK_CHARS,
  TerminalHostRequestSchema,
  type TerminalHostEventFrame,
  type TerminalHostRequest,
  type TerminalHostResponse,
  type TerminalHostSessionInfo,
} from './terminal-host-protocol.js';

const NATIVE_EXIT_WAIT_MS = 3000;

/**
 * Strip-types-safe inner Win32 process-broker client owned by `terminal-host-process`.
 * Places each PTY session into its own nested `TERMINAL_JOB_FLAGS` job (`adoptDescendants: false`)
 * so session teardown and orphan-grace sweeps terminate ONLY processes owned by the host's sessions
 * while sparing any program that legitimately left the job (`CREATE_BREAKAWAY_FROM_JOB`), and gives
 * sub-millisecond warm parent-identity inspection without spawning PowerShell.
 */
class InnerBrokerClient {
  private child: ChildProcessByStdio<Writable, Readable, null> | undefined;
  private _ready = false;
  private nextId = 1;
  private lineBuf = '';
  private readonly pending = new Map<number, {
    resolve: (value: unknown) => void;
    reject: (err: Error) => void;
    timer: ReturnType<typeof setTimeout>;
  }>();

  get ready(): boolean {
    return this._ready && !!this.child && !hostChildExited(this.child) && !this.child.killed;
  }

  async start(): Promise<boolean> {
    if (process.platform !== 'win32') return false;
    if (this.ready) return true;
    const brokerPath = resolveBrokerBinaryForHost();
    if (!brokerPath) return false;

    const env: NodeJS.ProcessEnv = {};
    for (const key of ['SystemRoot', 'SYSTEMROOT', 'WINDIR', 'TEMP', 'TMP', 'USERPROFILE', 'LOCALAPPDATA']) {
      if (process.env[key]) env[key] = process.env[key];
    }

    let child: ChildProcessByStdio<Writable, Readable, null>;
    try {
      child = nodeSpawn(brokerPath, ['--owner-pid', String(process.pid)], {
        stdio: ['pipe', 'pipe', 'ignore'],
        windowsHide: true,
        env,
      });
    } catch {
      return false;
    }

    const verified = await new Promise<boolean>((resolve) => {
      let settled = false;
      let preBuf = '';
      const finish = (ok: boolean) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        child.stdout.off('data', onPreData);
        child.off('exit', onExit);
        child.off('error', onErr);
        resolve(ok);
      };
      const timer = setTimeout(() => finish(false), 8_000);
      timer.unref?.();
      const onExit = () => finish(false);
      const onErr = () => finish(false);
      const onPreData = (chunk: Buffer) => {
        preBuf += chunk.toString('utf8');
        const nl = preBuf.indexOf('\n');
        if (nl < 0) return;
        const firstLine = preBuf.slice(0, nl).trim();
        this.lineBuf = preBuf.slice(nl + 1);
        try {
          const frame = JSON.parse(firstLine) as { event?: string; serviceVerified?: boolean };
          finish(frame.event === 'ready' && frame.serviceVerified === true);
        } catch {
          finish(false);
        }
      };
      child.stdout.on('data', onPreData);
      child.once('exit', onExit);
      child.once('error', onErr);
    });

    if (!verified) {
      try { child.stdin.end(); } catch { /* ignore */ }
      try { child.kill('SIGKILL'); } catch { /* ignore */ }
      return false;
    }

    this.child = child;
    this._ready = true;
    child.stdout.on('data', (chunk: Buffer) => {
      if (this.child !== child) return;
      this.lineBuf += chunk.toString('utf8');
      this.drainLines();
    });
    child.once('exit', () => {
      if (this.child !== child) return;
      this._ready = false;
      this.child = undefined;
      for (const [id, p] of this.pending) {
        this.pending.delete(id);
        clearTimeout(p.timer);
        p.reject(new Error('Inner broker exited.'));
      }
    });
    if (this.lineBuf.length > 0) this.drainLines();
    return true;
  }

  private drainLines(): void {
    while (true) {
      const nl = this.lineBuf.indexOf('\n');
      if (nl < 0) break;
      const line = this.lineBuf.slice(0, nl).trim();
      this.lineBuf = this.lineBuf.slice(nl + 1);
      if (!line) continue;
      let parsed: { id?: number; ok?: boolean; value?: unknown; error?: { message?: string } };
      try {
        parsed = JSON.parse(line) as { id?: number; ok?: boolean; value?: unknown; error?: { message?: string } };
      } catch {
        continue;
      }
      if (typeof parsed.id === 'number' && typeof parsed.ok === 'boolean') {
        const entry = this.pending.get(parsed.id);
        if (!entry) continue;
        this.pending.delete(parsed.id);
        clearTimeout(entry.timer);
        if (parsed.ok) entry.resolve(parsed.value);
        else entry.reject(new Error(parsed.error?.message ?? 'Inner broker error'));
      }
    }
  }

  private call<T>(op: string, payload: Record<string, unknown>, timeoutMs = 6_000): Promise<T> {
    if (!this.ready || !this.child) {
      return Promise.reject(new Error('Inner broker not ready.'));
    }
    const id = this.nextId;
    this.nextId = id >= 2_147_483_647 ? 1 : id + 1;
    const wire = `${JSON.stringify({ protocolVersion: 1, id, op, ...payload })}\n`;
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`Inner broker '${op}' timed out.`));
      }, timeoutMs);
      timer.unref?.();
      this.pending.set(id, { resolve: resolve as (v: unknown) => void, reject, timer });
      this.child!.stdin.write(wire, (err) => {
        if (err) {
          this.pending.delete(id);
          clearTimeout(timer);
          reject(err);
        }
      });
    });
  }

  async describe(pid: number): Promise<{ readonly executablePath?: string } | null> {
    try {
      const res = await this.call<{ member: { executablePath?: string } | null }>('describe', { pid }, 3_000);
      return res?.member ?? null;
    } catch {
      return null;
    }
  }

  async ownSession(key: string, pid: number, executablePath: string): Promise<boolean> {
    try {
      const res = await this.call<{ result?: string }>('own-terminal', {
        key,
        pid,
        executablePath,
        ownerPid: process.pid,
        adoptDescendants: false,
      }, 4_000);
      return res?.result === 'attached';
    } catch {
      return false;
    }
  }

  async endSessionJob(key: string): Promise<void> {
    try {
      await this.call('end-job', { key, adopt: false }, 6_000);
    } catch {
      // Best-effort job teardown.
    }
  }

  async inspectParent(
    pid: number,
    createdAtNs: string,
    executablePath: string,
  ): Promise<'same' | 'gone' | 'reused' | 'inaccessible'> {
    try {
      const res = await this.call<{ state?: string }>('inspect', {
        pid,
        expected: { pid, createdAtNs, executablePath },
        end: false,
      }, 3_000);
      if (res?.state === 'same' || res?.state === 'gone' || res?.state === 'reused' || res?.state === 'inaccessible') {
        return res.state;
      }
      return 'inaccessible';
    } catch {
      return 'inaccessible';
    }
  }

  async shutdown(): Promise<void> {
    const child = this.child;
    this._ready = false;
    this.child = undefined;
    if (!child) return;
    try { child.stdin.end(); } catch { /* ignore */ }
    await waitForHostChildExit(child, 2_000);
    if (!hostChildExited(child)) {
      try { child.kill('SIGKILL'); } catch { /* ignore */ }
    }
  }
}

/**
 * Safe ConPTY console teardown matching `server/terminal/manager.ts`:
 * NEVER invokes `node-pty`'s bare-PID `kill()`, which spawns `conpty_console_list_agent.exe`
 * and can terminate an unrelated PID after `AttachConsole failed`.
 */
export function closeConptySafely(p: IPty): boolean {
  const agent = (p as unknown as {
    _agent?: {
      _ptyNative?: { kill(pty: number, useDll: boolean): void };
      _pty?: number;
      _useConpty?: boolean;
      _useConptyDll?: boolean;
      _inSocket?: { destroy(): void };
      _conoutSocketWorker?: { dispose(): void };
    };
  })._agent;
  if (!(agent?._useConpty && agent._ptyNative && typeof agent._pty === 'number' && agent._conoutSocketWorker)) {
    if (process.platform !== 'win32') {
      try { p.kill(); return true; } catch { return false; }
    }
    return false;
  }
  try { agent._inSocket?.destroy(); } catch { /* already closed */ }
  try { agent._ptyNative.kill(agent._pty, !!agent._useConptyDll); } catch { /* already closed */ }
  try { agent._conoutSocketWorker.dispose(); } catch { /* already disposed */ }
  return true;
}

function watchNativeExit(p: IPty, done: () => void): void {
  const agent = (p as unknown as { _agent?: { _$onProcessExit?: (code: number) => unknown } })._agent;
  const orig = agent?._$onProcessExit;
  if (!orig) return;
  let fired = false;
  agent._$onProcessExit = function (this: unknown, code: number) {
    try {
      return orig.call(this, code);
    } finally {
      if (!fired) {
        fired = true;
        done();
      }
    }
  };
}

interface LiveTerminal {
  info: TerminalHostSessionInfo;
  readonly pty: IPty;
  scrollback: string;
  readonly subscribers: Set<FramedSocketWriter>;
  nativeExitDone: Promise<void>;
  nativeExitObserved: boolean;
  jobKey?: string;
  endPromise?: Promise<TerminalHostSessionInfo>;
  closed: boolean;
  ending: boolean;
}

interface ConnState {
  authenticated: boolean;
  clientId?: string;
  pendingClaim?: {
    readonly nonce: string;
    readonly verifier: PipeClientVerifierHandle;
  };
  readonly writer: FramedSocketWriter;
  readonly attachedSessions: Set<string>;
}

/**
 * Out-of-process supervised PTY host (`lattice-terminal-host`).
 * Runs inside a `terminal_interactive` job so `node-pty` native crashes are isolated from the main service,
 * native `stderr` is captured by the supervisor, UI views detach/reattach cleanly, and teardown uses
 * `closeConptySafely` instead of bare-PID `kill()`.
 */
export interface TerminalHostServerOptions {
  readonly endpoint?: string;
  readonly authToken?: string;
  readonly buildId?: string;
  readonly orphanGraceMs?: number;
  readonly innerBroker?: InnerBrokerClient;
  readonly onControllerHello?: (info: {
    readonly clientId: string;
    readonly verified?: boolean;
    readonly controllerPid?: number;
    readonly controllerCreatedAt?: string;
    readonly controllerCreatedAtNs?: string;
    readonly controllerExecutable?: string;
  }) => void;
  readonly onDetachForRestart?: (graceMs?: number) => number;
  readonly onControllerDisconnect?: () => void;
  readonly onBeforeShutdown?: () => void;
}

export class TerminalHostServer {
  readonly endpoint: string;
  readonly authToken: string;
  readonly buildId: string;
  private readonly serverOptions: TerminalHostServerOptions;
  private server: net.Server | undefined;
  private ptyMod: typeof NodePty | undefined;
  private readonly sessions = new Map<string, LiveTerminal>();
  private readonly history = new Map<string, TerminalHostSessionInfo>();
  private readonly clients = new Set<ConnState>();
  private backendGate: Promise<void> = Promise.resolve();
  private restartGraceActive = false;
  private closed = false;

  constructor(options: TerminalHostServerOptions = {}) {
    this.serverOptions = options;
    this.endpoint = options.endpoint ?? createLocalIpcEndpoint('lattice-terminal-host');
    this.authToken = options.authToken ?? crypto.randomBytes(32).toString('hex');
    this.buildId = options.buildId
      ?? (process.env.LATTICE_TERMINAL_HOST_BUILD_ID?.trim() || undefined)
      ?? resolveCurrentHostBuildId(path.dirname(fileURLToPath(import.meta.url)));
  }

  private serial<T>(fn: () => Promise<T> | T): Promise<T> {
    const run = this.backendGate.then(fn, fn);
    this.backendGate = run.then(() => undefined, () => undefined);
    return run;
  }

  private async loadPty(): Promise<typeof NodePty> {
    if (!this.ptyMod) {
      this.ptyMod = await import('node-pty');
    }
    return this.ptyMod;
  }

  async start(): Promise<{ endpoint: string; pid: number }> {
    this.server = await listenLocalIpcServer(this.endpoint, (socket) => this.handleConnection(socket));
    return { endpoint: this.endpoint, pid: process.pid };
  }

  private handleConnection(socket: net.Socket): void {
    const conn: ConnState = {
      authenticated: false,
      writer: null as unknown as FramedSocketWriter,
      attachedSessions: new Set<string>(),
    };
    const writer = attachFramedSocket(
      socket,
      {
        onFrame: (raw) => {
          void this.handleFrame(conn, raw);
        },
        onClose: () => {
          conn.pendingClaim?.verifier.cancel();
          conn.pendingClaim = undefined;
          for (const sid of conn.attachedSessions) {
            this.sessions.get(sid)?.subscribers.delete(writer);
          }
          conn.attachedSessions.clear();
          this.clients.delete(conn);
          if (conn.authenticated && !this.restartGraceActive && !this.closed) {
            this.serverOptions.onControllerDisconnect?.();
          }
        },
      },
      {
        maxFrameBytes: TERMINAL_HOST_MAX_FRAME_BYTES,
        maxBackpressureBytes: TERMINAL_HOST_MAX_BACKPRESSURE_BYTES,
        protocolVersion: TERMINAL_HOST_PROTOCOL_VERSION,
      },
    );
    (conn as { writer: FramedSocketWriter }).writer = writer;
    this.clients.add(conn);
  }

  private sendResp(writer: FramedSocketWriter, resp: TerminalHostResponse): void {
    writer.writeFrame(resp);
  }

  private defaultShell(): { shell: string; args: string[] } {
    if (process.platform === 'win32') {
      const ps = path.join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
      return { shell: fs.existsSync(ps) ? ps : (process.env.COMSPEC || 'C:\\Windows\\System32\\cmd.exe'), args: ['-NoLogo'] };
    }
    return { shell: process.env.SHELL || '/bin/sh', args: [] };
  }

  private async handleFrame(conn: ConnState, raw: unknown): Promise<void> {
    const rawId = typeof (raw as Record<string, unknown>)?.id === 'number' ? ((raw as Record<string, unknown>).id as number) : 0;
    const parsed = TerminalHostRequestSchema.safeParse(raw);
    if (!parsed.success) {
      this.sendResp(conn.writer, {
        protocolVersion: TERMINAL_HOST_PROTOCOL_VERSION,
        id: rawId,
        ok: false,
        error: { code: 'INVALID_REQUEST', message: parsed.error.issues[0]?.message ?? 'Invalid request.' },
      });
      return;
    }

    const req: TerminalHostRequest = parsed.data;
    if (req.op === 'hello') {
      if (!timingSafeTokenEqual(this.authToken, req.authToken)) {
        this.sendResp(conn.writer, {
          protocolVersion: TERMINAL_HOST_PROTOCOL_VERSION,
          id: req.id,
          ok: false,
          error: { code: 'UNAUTHORIZED', message: 'Invalid terminal-host auth token.' },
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
      this.sendResp(conn.writer, {
        protocolVersion: TERMINAL_HOST_PROTOCOL_VERSION,
        id: req.id,
        ok: true,
        value: { authenticated: true, hostPid: process.pid, buildId: this.buildId },
      });
      return;
    }

    if (!conn.authenticated) {
      this.sendResp(conn.writer, {
        protocolVersion: TERMINAL_HOST_PROTOCOL_VERSION,
        id: req.id,
        ok: false,
        error: { code: 'UNAUTHORIZED', message: 'Client must authenticate first.' },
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
            this.sendResp(conn.writer, {
              protocolVersion: TERMINAL_HOST_PROTOCOL_VERSION,
              id: req.id,
              ok: true,
              value: { required: false },
            });
            return;
          }
          const challengeNonce = crypto.randomBytes(16).toString('hex');
          const verifyPipe = createClaimVerifyPipeName('lattice-claim-th');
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
          this.sendResp(conn.writer, {
            protocolVersion: TERMINAL_HOST_PROTOCOL_VERSION,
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
          this.sendResp(conn.writer, {
            protocolVersion: TERMINAL_HOST_PROTOCOL_VERSION,
            id: req.id,
            ok: true,
            value: { claimed: true, hostPid: process.pid },
          });
          return;
        }
        case 'detachForRestart': {
          // Fault #3: Refuse restart-detach unless every live terminal session has its own Win32 job.
          const liveSessions = [...this.sessions.values()].filter((s) => s.info.live && !s.closed);
          if (process.platform === 'win32' && liveSessions.length > 0) {
            const unprotected = !this.serverOptions.innerBroker?.ready
              ? liveSessions.length
              : liveSessions.filter((s) => !s.jobKey).length;
            if (unprotected > 0) {
              throw Object.assign(
                new Error(`Refusing detachForRestart: ${unprotected} live terminal session(s) lack per-session Win32 job custody.`),
                { code: 'SESSION_JOB_MISSING' },
              );
            }
          }
          this.restartGraceActive = true;
          const graceMs = this.serverOptions.onDetachForRestart
            ? this.serverOptions.onDetachForRestart(req.graceMs)
            : clampOrphanGraceMs(req.graceMs, this.serverOptions.orphanGraceMs ?? DEFAULT_HOST_ORPHAN_GRACE_MS);
          this.sendResp(conn.writer, {
            protocolVersion: TERMINAL_HOST_PROTOCOL_VERSION,
            id: req.id,
            ok: true,
            value: { detached: true, graceMs, liveSessions: this.sessions.size },
          });
          return;
        }
        case 'ping': {
          const allLiveSessionsOwned = process.platform !== 'win32'
            || [...this.sessions.values()].every((s) => !s.info.live || s.closed || (Boolean(this.serverOptions.innerBroker?.ready) && Boolean(s.jobKey)));
          this.sendResp(conn.writer, {
            protocolVersion: TERMINAL_HOST_PROTOCOL_VERSION,
            id: req.id,
            ok: true,
            value: {
              pong: true,
              hostPid: process.pid,
              buildId: this.buildId,
              liveSessions: this.sessions.size,
              innerJobCustody: Boolean(this.serverOptions.innerBroker?.ready),
              allLiveSessionsOwned,
            },
          });
          return;
        }
        case 'open': {
          const info = await this.openSession(req, conn);
          this.sendResp(conn.writer, { protocolVersion: TERMINAL_HOST_PROTOCOL_VERSION, id: req.id, ok: true, value: info });
          return;
        }
        case 'write': {
          const live = this.sessions.get(req.sessionId);
          if (!live || !live.info.live || live.closed) {
            throw Object.assign(new Error(`Terminal session '${req.sessionId}' is not live.`), { code: 'NOT_FOUND' });
          }
          try {
            live.pty.write(req.data);
          } catch {
            throw Object.assign(new Error(`Terminal session '${req.sessionId}' is exiting.`), { code: 'NOT_FOUND' });
          }
          this.sendResp(conn.writer, { protocolVersion: TERMINAL_HOST_PROTOCOL_VERSION, id: req.id, ok: true, value: { written: true } });
          return;
        }
        case 'resize': {
          const live = this.sessions.get(req.sessionId);
          if (!live || !live.info.live || live.closed) {
            throw Object.assign(new Error(`Terminal session '${req.sessionId}' is not live.`), { code: 'NOT_FOUND' });
          }
          await this.serial(() => {
            if (!live.closed && live.info.live) {
              try {
                live.pty.resize(req.cols, req.rows);
                live.info = { ...live.info, cols: req.cols, rows: req.rows };
              } catch {
                // process is exiting
              }
            }
          });
          this.sendResp(conn.writer, { protocolVersion: TERMINAL_HOST_PROTOCOL_VERSION, id: req.id, ok: true, value: live.info });
          return;
        }
        case 'attach': {
          const live = this.sessions.get(req.sessionId);
          if (live) {
            live.subscribers.add(conn.writer);
            conn.attachedSessions.add(req.sessionId);
            this.sendResp(conn.writer, {
              protocolVersion: TERMINAL_HOST_PROTOCOL_VERSION,
              id: req.id,
              ok: true,
              value: { info: live.info, scrollback: live.scrollback },
            });
            return;
          }
          const past = this.history.get(req.sessionId);
          if (!past) {
            throw Object.assign(new Error(`Terminal session '${req.sessionId}' not found.`), { code: 'NOT_FOUND' });
          }
          this.sendResp(conn.writer, {
            protocolVersion: TERMINAL_HOST_PROTOCOL_VERSION,
            id: req.id,
            ok: true,
            value: { info: past, scrollback: '' },
          });
          return;
        }
        case 'detach': {
          const live = this.sessions.get(req.sessionId);
          live?.subscribers.delete(conn.writer);
          conn.attachedSessions.delete(req.sessionId);
          this.sendResp(conn.writer, { protocolVersion: TERMINAL_HOST_PROTOCOL_VERSION, id: req.id, ok: true, value: { detached: true } });
          return;
        }
        case 'end': {
          const ended = await this.endSession(req.sessionId);
          this.sendResp(conn.writer, { protocolVersion: TERMINAL_HOST_PROTOCOL_VERSION, id: req.id, ok: true, value: ended });
          return;
        }
        case 'list': {
          const all: TerminalHostSessionInfo[] = [
            ...[...this.sessions.values()].map((s) => s.info),
            ...[...this.history.values()].filter((h) => !this.sessions.has(h.sessionId)),
          ];
          this.sendResp(conn.writer, { protocolVersion: TERMINAL_HOST_PROTOCOL_VERSION, id: req.id, ok: true, value: { sessions: all } });
          return;
        }
        case 'shutdown': {
          this.serverOptions.onBeforeShutdown?.();
          this.sendResp(conn.writer, { protocolVersion: TERMINAL_HOST_PROTOCOL_VERSION, id: req.id, ok: true, value: { shuttingDown: true } });
          setImmediate(() => { void this.close(); });
          return;
        }
      }
    } catch (err) {
      const e = err as Error & { code?: string };
      this.sendResp(conn.writer, {
        protocolVersion: TERMINAL_HOST_PROTOCOL_VERSION,
        id: req.id,
        ok: false,
        error: { code: e.code ?? 'INTERNAL_ERROR', message: e.message },
      });
    }
  }

  private async openSession(
    req: Extract<TerminalHostRequest, { op: 'open' }>,
    conn: ConnState,
  ): Promise<TerminalHostSessionInfo> {
    if (this.sessions.has(req.sessionId)) {
      throw Object.assign(new Error(`Terminal session '${req.sessionId}' already exists.`), { code: 'EXISTS' });
    }
    const ptyLib = await this.loadPty();
    const def = this.defaultShell();
    const shell = req.shell ?? def.shell;
    const args = req.args ?? def.args;
    const env = buildTerminalShellEnv(req.env ?? process.env);

    const live = await this.serial(() => {
      const pty = ptyLib.spawn(shell, args, {
        name: 'xterm-256color',
        cols: req.cols,
        rows: req.rows,
        cwd: req.cwd,
        env,
        ...(process.platform === 'win32' ? { useConpty: true } : {}),
      });
      let resolveNativeExit!: () => void;
      const nativeExitDone = new Promise<void>((r) => { resolveNativeExit = r; });

      const info: TerminalHostSessionInfo = {
        sessionId: req.sessionId,
        cwd: req.cwd,
        shell,
        pid: pty.pid,
        cols: req.cols,
        rows: req.rows,
        live: true,
        createdAt: new Date().toISOString(),
      };
      const entry: LiveTerminal = {
        info,
        pty,
        scrollback: '',
        subscribers: new Set<FramedSocketWriter>([conn.writer]),
        nativeExitDone,
        nativeExitObserved: false,
        closed: false,
        ending: false,
      };
      const markNativeExit = () => {
        entry.nativeExitObserved = true;
        resolveNativeExit();
      };
      watchNativeExit(pty, markNativeExit);
      conn.attachedSessions.add(req.sessionId);
      this.sessions.set(req.sessionId, entry);

      pty.onData((data) => {
        entry.scrollback += data;
        if (entry.scrollback.length > TERMINAL_HOST_SCROLLBACK_CHARS) {
          entry.scrollback = entry.scrollback.slice(-TERMINAL_HOST_SCROLLBACK_CHARS);
        }
        const frame: TerminalHostEventFrame = {
          protocolVersion: TERMINAL_HOST_PROTOCOL_VERSION,
          event: 'pty_out',
          sessionId: req.sessionId,
          data,
        };
        for (const sub of [...entry.subscribers]) {
          if (!sub.writeFrame(frame)) {
            entry.subscribers.delete(sub);
          }
        }
      });

      pty.onExit(({ exitCode }) => {
        markNativeExit();
        this.markExited(entry, exitCode);
      });

      return entry;
    });

    const innerBroker = this.serverOptions.innerBroker;
    if (process.platform === 'win32' && innerBroker?.ready && live.info.pid > 0 && !live.closed) {
      const described = await innerBroker.describe(live.info.pid);
      const exePath = described?.executablePath ?? (path.isAbsolute(shell) ? shell : undefined);
      if (exePath && !live.closed) {
        const jobKey = `th-sess-${req.sessionId}-${live.info.pid}-${Date.now()}`;
        const owned = await innerBroker.ownSession(jobKey, live.info.pid, exePath);
        if (owned) {
          live.jobKey = jobKey;
        }
      }
    }
    live.info = { ...live.info, hasJobCustody: process.platform !== 'win32' ? true : Boolean(live.jobKey) };

    return live.info;
  }

  private async releaseSessionJob(entry: LiveTerminal): Promise<void> {
    const jobKey = entry.jobKey;
    if (!jobKey) return;
    entry.jobKey = undefined;
    if (this.serverOptions.innerBroker?.ready) {
      await this.serverOptions.innerBroker.endSessionJob(jobKey);
    }
  }

  private markExited(entry: LiveTerminal, exitCode: number): void {
    if (!this.sessions.has(entry.info.sessionId)) return;
    this.sessions.delete(entry.info.sessionId);
    const endedInfo: TerminalHostSessionInfo = {
      ...entry.info,
      live: false,
      exitCode,
      nativeExitObserved: entry.nativeExitObserved,
      endedAt: new Date().toISOString(),
    };
    entry.info = endedInfo;
    this.history.set(endedInfo.sessionId, endedInfo);
    const frame: TerminalHostEventFrame = {
      protocolVersion: TERMINAL_HOST_PROTOCOL_VERSION,
      event: 'pty_exit',
      sessionId: endedInfo.sessionId,
      exitCode,
    };
    for (const sub of [...entry.subscribers]) {
      sub.writeFrame(frame);
    }
    entry.subscribers.clear();
    if (!entry.closed) {
      entry.closed = true;
      void this.serial(() => {
        closeConptySafely(entry.pty);
      });
    }
    if (entry.jobKey) {
      void this.releaseSessionJob(entry);
    }
  }

  private async endSession(sessionId: string): Promise<TerminalHostSessionInfo> {
    const entry = this.sessions.get(sessionId);
    if (!entry) {
      const past = this.history.get(sessionId);
      if (!past) throw Object.assign(new Error(`Terminal session '${sessionId}' not found.`), { code: 'NOT_FOUND' });
      return past;
    }
    if (entry.endPromise) {
      return entry.endPromise;
    }
    entry.ending = true;
    entry.endPromise = (async () => {
      await this.serial(async () => {
        if (!entry.closed) {
          entry.closed = true;
          closeConptySafely(entry.pty);
        }
        let timer: ReturnType<typeof setTimeout> | undefined;
        await Promise.race([
          entry.nativeExitDone,
          new Promise<void>((r) => { timer = setTimeout(r, NATIVE_EXIT_WAIT_MS); timer.unref?.(); }),
        ]);
        if (timer) clearTimeout(timer);
      });
      await this.releaseSessionJob(entry);
      this.markExited(entry, -1);
      return this.history.get(sessionId) ?? entry.info;
    })();
    return entry.endPromise;
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    for (const sid of [...this.sessions.keys()]) {
      await this.endSession(sid).catch(() => undefined);
    }
    let gateTimer: ReturnType<typeof setTimeout> | undefined;
    await Promise.race([
      this.backendGate,
      new Promise<void>((r) => { gateTimer = setTimeout(r, NATIVE_EXIT_WAIT_MS); gateTimer.unref?.(); }),
    ]);
    if (gateTimer) clearTimeout(gateTimer);
    for (const c of [...this.clients]) c.writer.close();
    this.clients.clear();
    if (this.server) {
      await new Promise<void>((r) => this.server!.close(() => r()));
      this.server = undefined;
    }
    if (this.serverOptions.innerBroker) {
      await this.serverOptions.innerBroker.shutdown().catch(() => undefined);
    }
    if (process.platform !== 'win32') {
      try { fs.rmSync(this.endpoint, { force: true }); } catch { /* ignore */ }
    }
  }
}

export async function runTerminalHostMain(): Promise<void> {
  // Ignore EPIPE when a detached parent service closes stdio pipes during service restart.
  process.stdout?.on('error', () => undefined);
  process.stderr?.on('error', () => undefined);

  const endpoint = process.env.LATTICE_TERMINAL_HOST_ENDPOINT;
  const authToken = process.env.LATTICE_TERMINAL_HOST_AUTH;
  if (!endpoint || !authToken) {
    throw new Error('Missing LATTICE_TERMINAL_HOST_ENDPOINT / LATTICE_TERMINAL_HOST_AUTH.');
  }
  const persistRestart = process.env.LATTICE_TERMINAL_HOST_PERSIST_RESTART === '1';
  const descriptorPath = process.env.LATTICE_TERMINAL_HOST_DESCRIPTOR_PATH?.trim() || undefined;
  const configuredGraceMs = clampOrphanGraceMs(
    process.env.LATTICE_TERMINAL_HOST_ORPHAN_GRACE_MS !== undefined
      ? Number(process.env.LATTICE_TERMINAL_HOST_ORPHAN_GRACE_MS)
      : undefined,
  );
  const parentPidRaw = Number(process.env.LATTICE_TERMINAL_HOST_PARENT_PID ?? '');
  let parentPid = Number.isInteger(parentPidRaw) && parentPidRaw > 0 ? parentPidRaw : 0;
  let parentCreatedAt = process.env.LATTICE_TERMINAL_HOST_PARENT_CREATED_AT?.trim() || undefined;
  let parentCreatedAtNs = filetimeTicksToUnixNs(parentCreatedAt);
  let parentExe = process.env.LATTICE_TERMINAL_HOST_PARENT_EXE?.trim() || undefined;
  const parentPollRaw = Number(process.env.LATTICE_TERMINAL_HOST_PARENT_POLL_MS ?? '1000');
  const parentPollMs = Number.isFinite(parentPollRaw) ? Math.min(10_000, Math.max(50, Math.round(parentPollRaw))) : 1000;

  const disableInnerBroker = process.env.LATTICE_TERMINAL_HOST_DISABLE_INNER_BROKER === '1';
  const innerBroker = process.platform === 'win32' && !disableInnerBroker ? new InnerBrokerClient() : undefined;
  if (innerBroker) {
    await innerBroker.start().catch(() => false);
  }

  let parentWatch: ReturnType<typeof setInterval> | undefined;
  let orphanTimer: ReturnType<typeof setTimeout> | undefined;
  let stopping = false;
  const serverHolder: { current?: TerminalHostServer } = {};

  const clearOrphanTimer = () => {
    if (orphanTimer) {
      clearTimeout(orphanTimer);
      orphanTimer = undefined;
    }
  };

  const stop = () => {
    if (stopping) return;
    stopping = true;
    clearOrphanTimer();
    if (parentWatch) {
      clearInterval(parentWatch);
      parentWatch = undefined;
    }
    removeHostDescriptor(descriptorPath, endpoint);
    void (async () => {
      // Session-scoped teardown: `server.close()` closes every live PTY session and ends its per-session
      // Win32 job with `adopt: false`, terminating in-job shells/grandchildren while sparing programs that
      // legitimately broke away from the job (`CREATE_BREAKAWAY_FROM_JOB`, e.g. editors/browsers).
      await (serverHolder.current ? serverHolder.current.close() : Promise.resolve()).catch(() => undefined);
      await innerBroker?.shutdown().catch(() => undefined);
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
      stop();
    }, effectiveMs);
    return effectiveMs;
  };

  let watchGeneration = 0;
  let identityCheckInFlight = false;
  let pollTicks = 0;
  const onParentLost = () => {
    if (stopping) return;
    if (persistRestart) {
      if (!orphanTimer) {
        armOrphanTimer(configuredGraceMs);
      }
      return;
    }
    stop();
  };

  const verifyParentIdentityOnce = (
    gen: number,
    pid: number,
    createdAt: string | undefined,
    createdAtNs: string | undefined,
    exe: string | undefined,
    allowFallback = false,
  ) => {
    if (stopping || process.platform !== 'win32' || pid <= 0 || !exe || identityCheckInFlight) return;
    if (innerBroker?.ready && createdAtNs) {
      identityCheckInFlight = true;
      void innerBroker
        .inspectParent(pid, createdAtNs, exe)
        .then((state) => {
          if (stopping || gen !== watchGeneration || pid !== parentPid) return;
          if (state === 'gone' || state === 'reused') {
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
    void inspectOnce(pid, {
      pid,
      createdAt,
      executable: exe,
    }, false)
      .then((obs) => {
        if (stopping || gen !== watchGeneration || pid !== parentPid) return;
        if (obs.state === 'gone' || obs.state === 'reused') {
          onParentLost();
        }
      })
      .catch(() => undefined)
      .finally(() => {
        identityCheckInFlight = false;
      });
  };

  const server = new TerminalHostServer({
    endpoint,
    authToken,
    orphanGraceMs: configuredGraceMs,
    ...(innerBroker ? { innerBroker } : {}),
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
      if (stopping || parentPid <= 0) return;
      const gen = watchGeneration;
      const pid = parentPid;
      if (!isHostProcessAlive(pid)) {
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
  const started = await server.start();
  process.stdout.write(`${JSON.stringify({ ready: true, endpoint: started.endpoint, pid: started.pid })}\n`);
  const diagStderr = process.env.LATTICE_TERMINAL_HOST_DIAG_STDERR;
  if (diagStderr) {
    const lines = diagStderr.split(/\r?\n/).slice(0, 4).map((l) => l.slice(0, 200)).filter(Boolean);
    for (const line of lines) {
      process.stderr.write(`${line}\n`);
    }
  }

  if (parentPid > 0) {
    verifyParentIdentityOnce(watchGeneration, parentPid, parentCreatedAt, parentCreatedAtNs, parentExe, true);
  }
  if (parentPid > 0 || persistRestart) {
    parentWatch = setInterval(() => {
      if (stopping || parentPid <= 0) return;
      pollTicks += 1;
      const gen = watchGeneration;
      const pid = parentPid;
      if (!isHostProcessAlive(pid)) {
        if (gen === watchGeneration && pid === parentPid) {
          onParentLost();
        }
        return;
      }
      // Every 5 ticks (~5s), verify parent identity against PID reuse using the warm Rust broker (<1ms, zero PowerShell).
      if (pollTicks % 5 === 0 && innerBroker?.ready && parentCreatedAtNs && parentExe) {
        verifyParentIdentityOnce(gen, pid, parentCreatedAt, parentCreatedAtNs, parentExe, false);
      }
    }, parentPollMs);
    parentWatch.unref?.();
  }
  process.on('SIGTERM', stop);
  process.on('SIGINT', stop);
}

const isDirectEntry = process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));
if (isDirectEntry) {
  runTerminalHostMain().catch((err) => {
    process.stderr.write(`${err instanceof Error ? err.stack ?? err.message : String(err)}\n`);
    process.exit(1);
  });
}
