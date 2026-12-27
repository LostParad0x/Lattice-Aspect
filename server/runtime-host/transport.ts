import crypto from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import {
  RUNTIME_HOST_MAX_BACKPRESSURE_BYTES,
  RUNTIME_HOST_MAX_FRAME_BYTES,
} from './protocol.js';

/**
 * Generates an owner-local IPC endpoint:
 * - Windows: local Named Pipe (`\\.\pipe\<prefix>-<token>`) with per-instance 256-bit auth nonce
 *   (no TCP listener; Rule 6 compliant).
 * - POSIX: Unix Domain Socket placed inside a dedicated `0o700` directory with `0o600` socket permissions.
 */
export function createLocalIpcEndpoint(prefix = 'lattice-runtime-host', socketDir?: string): string {
  const token = `${process.pid}-${crypto.randomBytes(8).toString('hex')}`;
  if (process.platform === 'win32') {
    return `\\\\.\\pipe\\${prefix}-${token}`;
  }
  const parent = socketDir ?? os.tmpdir();
  const privateDir = path.join(parent, `${prefix}-${process.pid}-${crypto.randomBytes(4).toString('hex')}`);
  fs.mkdirSync(privateDir, { recursive: true, mode: 0o700 });
  fs.chmodSync(privateDir, 0o700);
  return path.join(privateDir, 'ipc.sock');
}

export function timingSafeTokenEqual(expected: string, actual: string): boolean {
  const a = Buffer.from(expected, 'utf8');
  const b = Buffer.from(actual, 'utf8');
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

export interface FramedSocketWriter {
  writeFrame(obj: unknown): boolean;
  close(): void;
  readonly destroyed: boolean;
}

/**
 * Wraps a local IPC socket with strict 4 MiB line framing and 4 MiB outbound backpressure protection.
 * Slow subscribers that exceed `maxBackpressureBytes` are cleanly closed so the host never stalls.
 */
export function attachFramedSocket(
  socket: net.Socket,
  handlers: {
    onFrame: (rawObj: unknown, writer: FramedSocketWriter) => void;
    onError?: (err: Error) => void;
    onClose?: () => void;
  },
  options: { maxFrameBytes?: number; maxBackpressureBytes?: number; protocolVersion?: number } = {},
): FramedSocketWriter {
  const maxFrameBytes = options.maxFrameBytes ?? RUNTIME_HOST_MAX_FRAME_BYTES;
  const maxBackpressureBytes = options.maxBackpressureBytes ?? RUNTIME_HOST_MAX_BACKPRESSURE_BYTES;
  const protocolVersion = options.protocolVersion ?? 1;
  let buf = '';

  const writer: FramedSocketWriter = {
    get destroyed() {
      return socket.destroyed;
    },
    writeFrame(obj: unknown): boolean {
      if (socket.destroyed) return false;
      const line = `${JSON.stringify(obj)}\n`;
      if (Buffer.byteLength(line, 'utf8') > maxFrameBytes) {
        return false;
      }
      if (socket.writableLength + Buffer.byteLength(line, 'utf8') > maxBackpressureBytes) {
        socket.destroy(Object.assign(new Error('Subscriber exceeded 4 MiB backpressure limit.'), { code: 'BACKPRESSURE_DISCONNECT' }));
        return false;
      }
      socket.write(line);
      return true;
    },
    close() {
      if (!socket.destroyed) {
        try { socket.end(); } catch { /* ignore */ }
      }
    },
  };

  socket.setEncoding('utf8');
  socket.on('data', (chunk: string) => {
    buf += chunk;
    if (Buffer.byteLength(buf, 'utf8') > maxFrameBytes) {
      socket.destroy(Object.assign(new Error('IPC frame exceeded 4 MiB limit.'), { code: 'FRAME_TOO_LARGE' }));
      return;
    }
    while (true) {
      const nl = buf.indexOf('\n');
      if (nl < 0) break;
      const line = buf.slice(0, nl).trim();
      buf = buf.slice(nl + 1);
      if (!line) continue;
      let parsed: unknown;
      try {
        parsed = JSON.parse(line);
      } catch {
        writer.writeFrame({
          protocolVersion,
          id: 0,
          ok: false,
          error: { code: 'MALFORMED_JSON', message: 'Invalid JSON frame.' },
        });
        continue;
      }
      handlers.onFrame(parsed, writer);
      if (socket.destroyed) break;
    }
  });
  socket.on('error', (err) => handlers.onError?.(err));
  socket.on('close', () => handlers.onClose?.());

  return writer;
}

/**
 * Listens on an owner-local IPC endpoint (POSIX Unix Domain Socket or Windows Named Pipe).
 *
 * Security equivalence note (A6 — Windows Named Pipe ACL vs challenge + kernel PID binding):
 * - POSIX (`process.platform !== 'win32'`): enforces owner-only filesystem ACLs directly (`0o700` parent
 *   directory + `0o600` socket permissions, failing closed with `IPC_PERMISSION_FAILED` if `chmodSync` fails).
 * - Windows (`process.platform === 'win32'`): Node's `net.createServer()` delegates to libuv's `CreateNamedPipeW`
 *   with default process `SECURITY_ATTRIBUTES` and does not expose custom owner-SID DACLs or
 *   `PIPE_REJECT_REMOTE_CLIENTS` to JavaScript. Rather than adding an unverified native pipe layer here,
 *   the runtime/terminal hosts enforce authentication and peer identity at the protocol + kernel boundary:
 *   1. High-entropy per-instance pipe name (`\\.\pipe\<prefix>-<pid>-<64-bit random>`) stored only in
 *      owner-only `icacls`-locked `.key` files (`server/runtime-host/host-descriptor.ts`).
 *   2. Mandatory 256-bit per-instance bearer `authToken` (`crypto.timingSafeEqual`) required on the first
 *      frame (`hello`/`ping`), passed via child environment or owner-only `.key` file (never argv).
 *   3. Bidirectional kernel pipe PID verification (`GetNamedPipeServerProcessId` before client auth;
 *      `GetNamedPipeClientProcessId` + single-handle OS identity check `pid + creationTime + executablePath`
 *      on `claimController` / challenge-response), rejecting forged descriptors and rogue pipes fail-closed.
 *   4. Strict 4 MiB max frame & 4 MiB backpressure disconnect (`attachFramedSocket`).
 * - Exact security equivalence:
 *   - Confidentiality & command integrity are equivalent to an owner-only pipe DACL: an unprivileged local user
 *     or remote SMB client cannot read the owner-only `.key` file, cannot forge the 256-bit `authToken`, and
 *     cannot pass kernel PID + executable identity verification, so no RPC can execute or read state.
 * - Residual threat-model gaps compared to native `CreateNamedPipeW(FILE_FLAG_FIRST_PIPE_INSTANCE |
 *   PIPE_REJECT_REMOTE_CLIENTS)` with explicit owner-SID DACL `D:(A;;GA;;;OW)(A;;GA;;;SY)`:
 *   1. Local same-machine non-owner / low-integrity processes can enumerate `\Device\NamedPipe\` and open a raw
 *      handle (`CreateFile`) before failing the first-frame auth check — a residual local connection-flood /
 *      pipe-existence disclosure surface on multi-user Windows hosts.
 *   2. Without `PIPE_REJECT_REMOTE_CLIENTS`, if Windows SMB (port 445) is enabled and a remote peer holds valid
 *      Windows SMB credentials, Windows allows `\PIPE\` open attempts over SMB (still blocked from authenticating
 *      or executing RPCs by the 256-bit token and local kernel PID check, but not rejected at `CreateNamedPipeW`).
 *   3. Without `FILE_FLAG_FIRST_PIPE_INSTANCE`, pre-bind pipe squatting is mitigated probabilistically by the
 *      64-bit random suffix and closed fail-closed by client-side `GetNamedPipeServerProcessId` + executable
 *      verification before sending `authToken`.
 * - Future hardening path: move Windows Named Pipe creation into the Rust Win32 broker (or a small native helper)
 *   calling `CreateNamedPipeW` with `FILE_FLAG_FIRST_PIPE_INSTANCE | PIPE_REJECT_REMOTE_CLIENTS` and an explicit
 *   owner-only SDDL DACL to eliminate the residual local-DoS and SMB-reachability gaps at the kernel boundary.
 */
export function listenLocalIpcServer(
  endpoint: string,
  onConnection: (socket: net.Socket) => void,
): Promise<net.Server> {
  if (process.platform !== 'win32') {
    const dir = path.dirname(endpoint);
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    fs.chmodSync(dir, 0o700);
    try { fs.rmSync(endpoint, { force: true }); } catch { /* ignore ENOENT */ }
  }
  const server = net.createServer(onConnection);
  return new Promise<net.Server>((resolve, reject) => {
    server.once('error', reject);
    server.listen(endpoint, () => {
      server.removeListener('error', reject);
      if (process.platform !== 'win32') {
        try {
          fs.chmodSync(endpoint, 0o600);
        } catch (err) {
          // A3: Fail closed if socket permissions cannot be restricted to 0o600.
          server.close(() => {
            try { fs.rmSync(endpoint, { force: true }); } catch { /* ignore */ }
            reject(Object.assign(new Error(`Failed to set 0o600 permissions on POSIX IPC socket '${endpoint}': ${(err as Error).message}`), { code: 'IPC_PERMISSION_FAILED' }));
          });
          return;
        }
      }
      resolve(server);
    });
  });
}

export function connectLocalIpc(endpoint: string, timeoutMs = 5000): Promise<net.Socket> {
  return new Promise<net.Socket>((resolve, reject) => {
    const socket = net.createConnection({ path: endpoint });
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      socket.destroy();
      reject(Object.assign(new Error(`Timed out connecting to local IPC endpoint ${endpoint}.`), { code: 'CONNECT_TIMEOUT' }));
    }, timeoutMs);
    timer.unref?.();

    socket.once('connect', () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(socket);
    });
    socket.once('error', (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(err);
    });
  });
}
