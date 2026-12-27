import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { assertProcessScopeOpen, trackProcess } from '../lib/process-scope.js';
import crypto from 'node:crypto';
import { childEnv, endOwnedChild, spawnArgs, type ResolvedBinary } from '../providers/common.js';

/**
 * A client of Codex's shared app-server daemon, the one the Codex desktop app talks to. Inspected and tested on this
 * machine on 2026-10-02 (daemon 0.160.0, CLI 0.159.1), with the owner’s OK:
 *  - `codex app-server proxy` joins its stdin and stdout to the daemon's control socket. Node cannot open that Unix
 *    socket itself on Windows, so the proxy carries the bytes.
 *  - The socket speaks WebSocket: an HTTP upgrade, then JSON-RPC messages in text frames. Client frames are masked.
 *  - Threads started this way are app threads (source "vscode"), so the Codex app lists them, and their turns run in
 *    the daemon, where the app shows them live.
 *  - Permissions are set when a thread starts. Per-turn overrides would stick to the thread ("this turn and subsequent
 *    turns"), so turns never carry them.
 * Anything the daemon asks of this client (approvals and the like) is declined: nobody is there to answer.
 */

const WS_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';

/** One client-to-server WebSocket frame: FIN set and masked, as RFC 6455 requires of clients. */
export function encodeFrame(payload: Buffer, opcode = 0x1, mask: Buffer = crypto.randomBytes(4)): Buffer {
  const len = payload.length;
  let head: Buffer;
  if (len < 126) head = Buffer.from([0x80 | opcode, 0x80 | len]);
  else if (len < 65536) {
    head = Buffer.alloc(4);
    head[0] = 0x80 | opcode;
    head[1] = 0x80 | 126;
    head.writeUInt16BE(len, 2);
  } else {
    head = Buffer.alloc(10);
    head[0] = 0x80 | opcode;
    head[1] = 0x80 | 127;
    head.writeBigUInt64BE(BigInt(len), 2);
  }
  const body = Buffer.alloc(len);
  for (let i = 0; i < len; i++) body[i] = payload[i]! ^ mask[i & 3]!;
  return Buffer.concat([head, mask, body]);
}

/** Splits incoming bytes into whole messages; continuation fragments are joined. Control frames come out on their own. */
export class FrameDecoder {
  private buf = Buffer.alloc(0);
  private parts: Buffer[] = [];
  private partsOpcode = 0x1;

  push(chunk: Buffer): Array<{ opcode: number; payload: Buffer }> {
    this.buf = Buffer.concat([this.buf, chunk]);
    const out: Array<{ opcode: number; payload: Buffer }> = [];
    for (;;) {
      if (this.buf.length < 2) break;
      const fin = (this.buf[0]! & 0x80) !== 0;
      const opcode = this.buf[0]! & 0x0f;
      const masked = (this.buf[1]! & 0x80) !== 0;
      let len = this.buf[1]! & 0x7f;
      let off = 2;
      if (len === 126) {
        if (this.buf.length < 4) break;
        len = this.buf.readUInt16BE(2);
        off = 4;
      } else if (len === 127) {
        if (this.buf.length < 10) break;
        len = Number(this.buf.readBigUInt64BE(2));
        off = 10;
      }
      const maskAt = off;
      if (masked) off += 4;
      if (this.buf.length < off + len) break;
      let payload = this.buf.subarray(off, off + len);
      if (masked) {
        const m = this.buf.subarray(maskAt, maskAt + 4);
        payload = Buffer.from(payload.map((b, i) => b ^ m[i & 3]!));
      }
      this.buf = this.buf.subarray(off + len);
      if (opcode >= 0x8) out.push({ opcode, payload: Buffer.from(payload) });
      else {
        if (opcode !== 0x0) this.partsOpcode = opcode;
        this.parts.push(Buffer.from(payload));
        if (fin) {
          out.push({ opcode: this.partsOpcode, payload: Buffer.concat(this.parts) });
          this.parts = [];
        }
      }
    }
    return out;
  }
}

export type DaemonNotification = { method: string; params: any };

/** One connection to the daemon through `codex app-server proxy`: JSON-RPC requests, notifications and nothing else. */
export class CodexDaemonClient {
  readonly pid?: number;
  private readonly child: ChildProcessWithoutNullStreams;
  private readonly key = crypto.randomBytes(16).toString('base64');
  private readonly decoder = new FrameDecoder();
  private readonly pending = new Map<number, { resolve: (v: any) => void; reject: (e: Error) => void; method: string; timer: NodeJS.Timeout }>();
  private readonly listeners = new Set<(n: DaemonNotification) => void>();
  private head = Buffer.alloc(0);
  private nextId = 1;
  private upgraded = false;
  private closed = false;
  private stderr = '';
  private onUpgrade?: (err?: Error) => void;

  private constructor(bin: ResolvedBinary) {
    assertProcessScopeOpen();
    const sp = spawnArgs(bin, ['app-server', 'proxy']);
    this.child = spawn(sp.file, sp.argv, { env: childEnv(), windowsHide: true, shell: sp.shell, stdio: ['pipe', 'pipe', 'pipe'] });
    trackProcess(this.child, () => endOwnedChild(this.child));
    this.child.stdin.on('error', () => undefined);
    this.pid = this.child.pid;
    this.child.stdout.on('data', (d: Buffer) => this.onData(d));
    this.child.stderr.on('data', (d: Buffer) => (this.stderr = (this.stderr + d.toString('utf8')).slice(-2000)));
    this.child.on('error', (e) => this.fail(e));
    this.child.on('close', () => this.fail(new Error(this.stderr.trim().slice(-300) || "Codex's app-server proxy exited.")));
  }

  /** Connects, upgrades to WebSocket and introduces this client. Rejects when the daemon cannot be reached. */
  static async connect(bin: ResolvedBinary, opts: { timeoutMs?: number; version?: string } = {}): Promise<CodexDaemonClient> {
    const c = new CodexDaemonClient(bin);
    try {
      await new Promise<void>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error("Codex's daemon did not answer the connection.")), opts.timeoutMs ?? 15_000);
        c.onUpgrade = (err) => (clearTimeout(timer), err ? reject(err) : resolve());
        c.child.stdin.write(`GET / HTTP/1.1\r\nHost: localhost\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: ${c.key}\r\nSec-WebSocket-Version: 13\r\n\r\n`);
      });
      await c.request('initialize', { clientInfo: { name: 'agentic_os', title: 'Lattice Aspect', version: opts.version ?? '0.1.0' }, capabilities: { experimentalApi: false } }, opts.timeoutMs ?? 15_000);
      c.notify('initialized');
      return c;
    } catch (e) {
      c.close();
      throw e;
    }
  }

  request(method: string, params: unknown, timeoutMs = 30_000): Promise<any> {
    if (this.closed) return Promise.reject(new Error('The connection to Codex is closed.'));
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`Codex did not answer ${method} in time.`));
      }, timeoutMs);
      this.pending.set(id, { resolve, reject, method, timer });
      this.send({ id, method, params });
    });
  }

  notify(method: string, params?: unknown): void {
    this.send({ method, ...(params !== undefined ? { params } : {}) });
  }

  onNotification(fn: (n: DaemonNotification) => void): () => void {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    try {
      if (this.upgraded) this.child.stdin.write(encodeFrame(Buffer.alloc(0), 0x8));
      this.child.stdin.end();
    } catch {
      // already gone
    }
    setTimeout(() => {
      if (this.child.exitCode === null) endOwnedChild(this.child);
    }, 2000).unref();
    this.fail(new Error('The connection to Codex was closed.'));
  }

  private send(msg: object): void {
    if (this.closed || !this.upgraded) return;
    this.child.stdin.write(encodeFrame(Buffer.from(JSON.stringify(msg), 'utf8')));
  }

  private fail(err: Error): void {
    this.onUpgrade?.(err);
    this.onUpgrade = undefined;
    for (const [id, p] of this.pending) {
      clearTimeout(p.timer);
      p.reject(new Error(`${p.method}: ${err.message}`));
      this.pending.delete(id);
    }
  }

  private onData(chunk: Buffer): void {
    if (!this.upgraded) {
      this.head = Buffer.concat([this.head, chunk]);
      const end = this.head.indexOf('\r\n\r\n');
      if (end < 0) return;
      const response = this.head.subarray(0, end).toString('latin1');
      const rest = this.head.subarray(end + 4);
      this.head = Buffer.alloc(0);
      const accept = crypto.createHash('sha1').update(this.key + WS_GUID).digest('base64');
      if (!/^HTTP\/1\.1 101/.test(response) || !response.toLowerCase().includes(accept.toLowerCase())) {
        this.onUpgrade?.(new Error("Codex's daemon refused the connection."));
        this.onUpgrade = undefined;
        return;
      }
      this.upgraded = true;
      this.onUpgrade?.();
      this.onUpgrade = undefined;
      if (rest.length) this.onData(rest);
      return;
    }
    for (const f of this.decoder.push(chunk)) {
      if (f.opcode === 0x9) this.child.stdin.write(encodeFrame(f.payload, 0xa));
      else if (f.opcode === 0x8) this.close();
      else if (f.opcode === 0x1) this.onMessage(f.payload.toString('utf8'));
    }
  }

  private onMessage(text: string): void {
    let m: any;
    try {
      m = JSON.parse(text);
    } catch {
      return;
    }
    if (m.id !== undefined && ('result' in m || 'error' in m) && this.pending.has(m.id)) {
      const p = this.pending.get(m.id)!;
      this.pending.delete(m.id);
      clearTimeout(p.timer);
      if (m.error) p.reject(new Error(`${p.method}: ${String(m.error.message ?? JSON.stringify(m.error)).slice(0, 300)}`));
      else p.resolve(m.result);
      return;
    }
    if (typeof m.method === 'string' && m.id !== undefined) {
      // a request from the daemon: approvals are declined, anything else is refused
      this.send(/requestApproval$/i.test(m.method) ? { id: m.id, result: { decision: 'decline' } } : { id: m.id, error: { code: -32601, message: 'Lattice Aspect does not handle this request.' } });
      return;
    }
    if (typeof m.method === 'string') for (const fn of this.listeners) fn({ method: m.method, params: m.params ?? {} });
  }
}
