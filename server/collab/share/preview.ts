import http from 'node:http';
import net from 'node:net';
import type { Duplex, Readable } from 'node:stream';
import { SHARE_LIMITS } from '../../../shared/collab/share.js';
import { PATH_RE, PREVIEW_METHODS } from './wire.js';

/**
 * An offered preview's streams (package 6B; docs/collab/progress/6B.md, "Previews"). Two halves, each one HTTP request or
 * one WebSocket carried as frames on the project's `tunnel` lane:
 *
 * - The viewer's side (`createPreviewListener`, `startDownstream`): a listener on 127.0.0.1, on a port of its own, for one
 *   offered preview only. It takes origin-form requests whose Host is that loopback address and port (a page another site
 *   rebinds to 127.0.0.1 is refused), never CONNECT, and sends each one as an `open` frame naming the method, path and
 *   headers, never a destination.
 * - The side that runs it (`startUpstream`): it connects only to 127.0.0.1 at the port the owner registered, sets Host to
 *   that endpoint, and refuses a redirect whose Location leaves it (another port, another host, another scheme); one that
 *   stays on it is rewritten to its path, so the viewer stays on its own loopback port.
 *
 * Nothing is added to a request: no cookie, no credential, no header of the viewer's own beyond what the viewer's isolated
 * browser sent; the upstream app's own authentication (its cookies, its login) is passed through untouched. Hop-by-hop
 * and forwarding headers are dropped both ways.
 *
 * Bounded per stream and in total: each direction may have at most SHARE_LIMITS.windowBytes in flight before the far side
 * credits it back (a sender past it is reset), so a stream holds at most one window each way, and the caller caps how
 * many streams a tunnel and an offered preview hold at once. A stream with no bytes for a while is reset.
 */

export type PreviewOut =
  | { k: 'p.open'; m: (typeof PREVIEW_METHODS)[number]; p: string; h: Array<[string, string]>; u: boolean }
  | { k: 'p.head'; st: number; h: Array<[string, string]> }
  | { k: 'p.data' }
  | { k: 'p.end' }
  | { k: 'p.reset'; r: string }
  | { k: 'p.credit'; n: number };
export type PreviewIn = Exclude<PreviewOut, { k: 'p.open' }>;
export type SendFrame = (out: PreviewOut, body?: Uint8Array) => void;

const HOP = new Set(['connection', 'keep-alive', 'proxy-connection', 'proxy-authorization', 'proxy-authenticate', 'te', 'trailer', 'transfer-encoding', 'upgrade', 'host', 'forwarded', 'via', 'x-real-ip', 'http2-settings']);
const dropped = (name: string): boolean => HOP.has(name) || name.startsWith('x-forwarded-');

/** Request headers as the tunnel carries them: hop-by-hop, Host and forwarding headers dropped; bounded. Null when too large. */
export function carriedRequestHeaders(raw: readonly string[]): Array<[string, string]> | null {
  const out: Array<[string, string]> = [];
  let bytes = 0;
  for (let i = 0; i + 1 < raw.length; i += 2) {
    const name = raw[i]!.toLowerCase(), value = raw[i + 1]!;
    if (dropped(name)) continue;
    if (!/^[!#$%&'*+.^_`|~0-9a-z-]{1,128}$/.test(name) || value.length > 8192 || /[\r\n\0]/.test(value)) return null;
    bytes += name.length + value.length + 4;
    out.push([name, value]);
  }
  return out.length > SHARE_LIMITS.headerCount || bytes > SHARE_LIMITS.headerBytes ? null : out;
}

/** Response headers as the tunnel carries them; a 101's upgrade headers are kept. Null when too large. */
export function carriedResponseHeaders(raw: readonly string[], upgrade: boolean): Array<[string, string]> | null {
  const out: Array<[string, string]> = [];
  let bytes = 0;
  for (let i = 0; i + 1 < raw.length; i += 2) {
    const name = raw[i]!.toLowerCase(), value = raw[i + 1]!;
    if (upgrade && (name === 'upgrade' || name === 'connection')) { out.push([name, value]); continue; }
    if (dropped(name)) continue;
    if (value.length > 8192 || /[\r\n\0]/.test(value)) return null;
    bytes += name.length + value.length + 4;
    out.push([name, value]);
  }
  return out.length > SHARE_LIMITS.headerCount || bytes > SHARE_LIMITS.headerBytes ? null : out;
}

/**
 * Whether a redirect's Location stays on the registered endpoint (http, 127.0.0.1 or localhost, that port). It does:
 * its path, query and fragment, to send the viewer to on its own loopback port. It does not: null, and the redirect is
 * refused.
 */
export function sameEndpoint(location: string, port: number): string | null {
  let url: URL;
  try { url = new URL(location, `http://127.0.0.1:${port}/`); } catch { return null; }
  if (url.protocol !== 'http:' || (url.hostname !== '127.0.0.1' && url.hostname !== 'localhost') || Number(url.port || 80) !== port) return null;
  if (url.username || url.password) return null;
  return `${url.pathname}${url.search}${url.hash}`;
}

// ---------------------------------------------------------------- flow control

/** What one stream sends: queued, sent only as far as the far side's credit allows, the source paused while it waits. */
class Outbound {
  private window: number = SHARE_LIMITS.windowBytes;
  private readonly queue: Buffer[] = [];
  private queued = 0;
  private ending = false;
  private endSent = false;
  private readonly send: SendFrame;
  private readonly pause: () => void;
  private readonly resume: () => void;
  private readonly done?: () => void;

  /** `done` is called once the end has been sent, after everything before it. */
  constructor(send: SendFrame, pause: () => void, resume: () => void, done?: () => void) {
    this.send = send;
    this.pause = pause;
    this.resume = resume;
    this.done = done;
  }

  push(chunk: Buffer): void {
    if (this.ending || chunk.byteLength === 0) return;
    this.queue.push(chunk);
    this.queued += chunk.byteLength;
    this.pump();
    if (this.queued > 0) this.pause();
  }

  end(): void {
    this.ending = true;
    this.pump();
  }

  /** Credit from the far side; false when it credits more than was ever sent (a peer breaking the protocol). */
  credit(n: number): boolean {
    this.window += n;
    if (this.window > SHARE_LIMITS.windowBytes) return false;
    this.pump();
    if (this.queued === 0) this.resume();
    return true;
  }

  private pump(): void {
    while (this.queue.length && this.window > 0) {
      const head = this.queue[0]!;
      const n = Math.min(head.byteLength, this.window, SHARE_LIMITS.dataFrameBytes);
      const piece = head.subarray(0, n);
      if (n === head.byteLength) this.queue.shift(); else this.queue[0] = head.subarray(n);
      this.queued -= n;
      this.window -= n;
      this.send({ k: 'p.data' }, piece);
    }
    if (this.ending && this.queue.length === 0 && !this.endSent) {
      this.endSent = true;
      this.send({ k: 'p.end' });
      this.done?.();
    }
  }
}

/** What one stream receives: at most one window outstanding, credited back as the local side takes it. */
class Inbound {
  private outstanding = 0;
  private pending = 0;
  private readonly send: SendFrame;

  constructor(send: SendFrame) {
    this.send = send;
  }

  /** False when the far side sent past its window. */
  receive(n: number): boolean {
    this.outstanding += n;
    return this.outstanding <= SHARE_LIMITS.windowBytes;
  }

  taken(n: number, idle: boolean): void {
    this.pending += n;
    if (this.pending >= 16 * 1024 || idle) {
      const credit = this.pending;
      this.pending = 0;
      this.outstanding -= credit;
      this.send({ k: 'p.credit', n: credit });
    }
  }
}

/** Resets the stream when nothing has moved for `ms`. */
function idleTimer(ms: number, onIdle: () => void): { touch(): void; stop(): void } {
  let timer: ReturnType<typeof setTimeout> | null = null;
  const touch = () => {
    if (timer) clearTimeout(timer);
    timer = setTimeout(onIdle, ms);
    timer.unref?.();
  };
  touch();
  return { touch, stop: () => { if (timer) clearTimeout(timer); timer = null; } };
}

export interface PreviewStream {
  /** A frame from the far side for this stream. */
  frame(f: PreviewIn, body: Uint8Array): void;
  /** Ends the stream here without telling the far side (it is gone, or the share ended and the caller told it). */
  destroy(): void;
}

// ---------------------------------------------------------------- the side that runs the preview

export interface UpstreamOptions {
  /** The port the owner registered: the only place this connects, always on 127.0.0.1. */
  port: number;
  open: Extract<PreviewOut, { k: 'p.open' }>;
  send: SendFrame;
  onClose(): void;
  idleMs?: number;
}

/** One request (or WebSocket) from a viewer, made to the registered endpoint and nowhere else. */
export function startUpstream(o: UpstreamOptions): PreviewStream {
  let closed = false, upgraded: Duplex | null = null, response: http.IncomingMessage | null = null;
  const close = () => {
    if (closed) return;
    closed = true;
    timer.stop();
    try { req.destroy(); } catch { /* gone */ }
    try { response?.destroy(); } catch { /* gone */ }
    try { upgraded?.destroy(); } catch { /* gone */ }
    o.onClose();
  };
  const reset = (r: string) => { if (closed) return; o.send({ k: 'p.reset', r }); close(); };
  const send: SendFrame = (out, body) => { if (!closed) { timer.touch(); o.send(out, body); } };
  const timer = idleTimer(o.open.u ? SHARE_LIMITS.wsIdleMs : o.idleMs ?? SHARE_LIMITS.idleMs, () => reset('idle'));

  const headers: Record<string, string | string[]> = {};
  for (const [name, value] of o.open.h) {
    if (dropped(name)) continue;
    const prior = headers[name];
    headers[name] = prior === undefined ? value : Array.isArray(prior) ? [...prior, value] : [prior, value];
  }
  headers.host = `127.0.0.1:${o.port}`;
  if (o.open.u) { headers.connection = 'Upgrade'; headers.upgrade = 'websocket'; }

  let source: Readable | null = null;
  // answered in full: the viewer's side closes at the end it is sent, so nothing more comes for this one. Kept open, it would
  // count against the viewer's requests until it was idle for long enough, and the next ones would be refused
  const outbound = new Outbound(send, () => source?.pause(), () => source?.resume(), () => close());
  const inbound = new Inbound(send);
  const req = http.request({ host: '127.0.0.1', port: o.port, method: o.open.m, path: o.open.p, headers, agent: false, setHost: false });
  req.on('error', () => reset('upstream-unreachable'));
  req.on('response', (res) => {
    response = res;
    const location = res.headers.location;
    let carried = carriedResponseHeaders(res.rawHeaders, false);
    if (!carried) return reset('headers-too-large');
    if (location !== undefined) {
      const kept = sameEndpoint(location, o.port);
      // a redirect that leaves the registered endpoint is refused, whatever the app meant by it
      if (kept === null) return reset('redirect-off-endpoint');
      carried = carried.map(([n, v]) => (n === 'location' ? [n, kept] : [n, v]));
    }
    send({ k: 'p.head', st: res.statusCode ?? 502, h: carried });
    source = res;
    res.on('data', (chunk: Buffer) => outbound.push(chunk));
    res.on('end', () => outbound.end());
    res.on('error', () => reset('upstream-failed'));
  });
  req.on('upgrade', (res, socket, head) => {
    upgraded = socket;
    const carried = carriedResponseHeaders(res.rawHeaders, true);
    if (!carried) return reset('headers-too-large');
    send({ k: 'p.head', st: 101, h: carried });
    source = socket;
    if (head.byteLength) outbound.push(Buffer.from(head));
    socket.on('data', (chunk: Buffer) => outbound.push(chunk));
    socket.on('end', () => outbound.end());
    socket.on('error', () => reset('upstream-failed'));
    socket.on('close', () => { if (!closed) { outbound.end(); } });
  });
  // a WebSocket's opening request has no body: it goes now, and later bytes are the socket's
  if (o.open.u) req.end();

  return {
    frame(f, body) {
      if (closed) return;
      timer.touch();
      switch (f.k) {
        case 'p.data': {
          if (!inbound.receive(body.byteLength)) return reset('window-exceeded');
          const sink: NodeJS.WritableStream | null = upgraded ?? (o.open.u ? null : req);
          if (!sink) return reset('protocol');
          const n = body.byteLength;
          sink.write(Buffer.from(body), () => inbound.taken(n, (sink as unknown as { writableLength?: number }).writableLength === 0));
          return;
        }
        case 'p.end':
          if (upgraded) upgraded.end(); else if (!o.open.u) req.end();
          return;
        case 'p.credit':
          if (!outbound.credit(f.n)) reset('window-exceeded');
          return;
        case 'p.reset':
          close();
          return;
        default:
          reset('protocol');
      }
    },
    destroy: close,
  };
}

// ---------------------------------------------------------------- the viewer's side

/** What the viewer's listener refuses, and why, in words a person reads in the preview. */
const REFUSED: Record<string, string> = {
  'redirect-off-endpoint': 'The preview tried to send you to another address. Lattice Aspect refused it: a preview reaches only the service its owner offered.',
  'upstream-unreachable': 'The offered service is not answering on its owner\'s computer.',
  'not-allowed': 'This preview is not offered to you, or no longer is.',
  'unreachable': 'The computer that runs this preview cannot be reached now.',
  'host-lost': 'The connection to the computer that runs this preview was lost.',
  'stopped': 'This preview is no longer offered.',
  'headers-too-large': 'The answer\'s headers were larger than a preview carries.',
  'too-many': 'Too many requests to this preview are open at once.',
};
export const refusalText = (r: string): string => REFUSED[r] ?? 'The preview could not be shown.';

export interface DownstreamOptions {
  send: SendFrame;
  onClose(): void;
  idleMs?: number;
  /** Headers that start so stay on this device. */
  strip?: string;
  /** The body of a refusal, when it is not for a person to read in a preview. */
  refusal?: (r: string) => string;
}

/** One request the viewer's browser made to the loopback listener, carried to the device that runs the preview. */
export function startDownstream(req: http.IncomingMessage, res: http.ServerResponse, o: DownstreamOptions): PreviewStream {
  let closed = false, finished = false;
  const close = () => {
    if (closed) return;
    closed = true;
    timer.stop();
    o.onClose();
  };
  const send: SendFrame = (out, body) => { if (!closed) { timer.touch(); o.send(out, body); } };
  const fail = (r: string, tell: boolean) => {
    if (closed) return;
    if (tell) o.send({ k: 'p.reset', r });
    if (!res.headersSent) { res.writeHead(502, { 'content-type': o.refusal ? 'application/json; charset=utf-8' : 'text/plain; charset=utf-8', 'cache-control': 'no-store' }); res.end((o.refusal ?? refusalText)(r)); } else res.destroy();
    close();
  };
  const timer = idleTimer(o.idleMs ?? SHARE_LIMITS.idleMs, () => fail('idle', true));
  const outbound = new Outbound(send, () => req.pause(), () => req.resume());
  const inbound = new Inbound(send);
  const h = carriedRequestHeaders(req.rawHeaders);
  if (!h) { fail('headers-too-large', false); return { frame: () => undefined, destroy: close }; }
  send({ k: 'p.open', m: req.method as (typeof PREVIEW_METHODS)[number], p: req.url ?? '/', h: o.strip ? h.filter(([name]) => !name.startsWith(o.strip!)) : h, u: false });
  req.on('data', (chunk: Buffer) => outbound.push(chunk));
  req.on('end', () => outbound.end());
  res.on('close', () => { if (!finished) fail('viewer-closed', true); });
  return {
    frame(f, body) {
      if (closed) return;
      timer.touch();
      switch (f.k) {
        case 'p.head':
          if (res.headersSent) return fail('protocol', true);
          res.writeHead(f.st, f.h.flat());
          return;
        case 'p.data': {
          if (!res.headersSent || !inbound.receive(body.byteLength)) return fail('window-exceeded', true);
          const n = body.byteLength;
          res.write(Buffer.from(body), () => inbound.taken(n, res.writableLength === 0));
          return;
        }
        case 'p.end':
          finished = true;
          if (!res.headersSent) res.writeHead(502);
          res.end();
          close();
          return;
        case 'p.credit':
          if (!outbound.credit(f.n)) fail('window-exceeded', true);
          return;
        case 'p.reset':
          fail(f.r, false);
          return;
      }
    },
    destroy: () => { if (!closed) { if (!res.headersSent) fail('stopped', false); else { res.destroy(); close(); } } },
  };
}

/** A WebSocket the viewer's browser opened to the loopback listener, carried the same way. */
export function startDownstreamUpgrade(req: http.IncomingMessage, socket: Duplex, head: Buffer, o: DownstreamOptions): PreviewStream {
  let closed = false, open = false;
  const close = () => {
    if (closed) return;
    closed = true;
    timer.stop();
    socket.destroy();
    o.onClose();
  };
  const send: SendFrame = (out, body) => { if (!closed) { timer.touch(); o.send(out, body); } };
  const fail = (r: string, tell: boolean) => {
    if (closed) return;
    if (tell) o.send({ k: 'p.reset', r });
    if (!open) socket.end(`HTTP/1.1 502 Bad Gateway\r\ncontent-type: text/plain; charset=utf-8\r\nconnection: close\r\n\r\n${refusalText(r)}`);
    close();
  };
  const timer = idleTimer(SHARE_LIMITS.wsIdleMs, () => fail('idle', true));
  const outbound = new Outbound(send, () => socket.pause(), () => socket.resume());
  const inbound = new Inbound(send);
  const h = carriedRequestHeaders(req.rawHeaders);
  if (!h) { fail('headers-too-large', false); return { frame: () => undefined, destroy: close }; }
  socket.pause();
  send({ k: 'p.open', m: 'GET', p: req.url ?? '/', h, u: true });
  socket.on('error', () => fail('viewer-closed', true));
  socket.on('close', () => { if (!closed) { o.send({ k: 'p.reset', r: 'viewer-closed' }); close(); } });
  return {
    frame(f, body) {
      if (closed) return;
      timer.touch();
      switch (f.k) {
        case 'p.head': {
          if (open) return fail('protocol', true);
          if (f.st !== 101) {
            socket.write(`HTTP/1.1 ${f.st} ${http.STATUS_CODES[f.st] ?? ''}\r\n${f.h.filter(([n]) => n !== 'connection').map(([n, v]) => `${n}: ${v}\r\n`).join('')}connection: close\r\n\r\n`);
            return;
          }
          open = true;
          socket.write(`HTTP/1.1 101 Switching Protocols\r\n${f.h.map(([n, v]) => `${n}: ${v}\r\n`).join('')}\r\n`);
          if (head.byteLength) outbound.push(head);
          socket.on('data', (chunk: Buffer) => outbound.push(chunk));
          socket.on('end', () => outbound.end());
          socket.resume();
          return;
        }
        case 'p.data': {
          if (!inbound.receive(body.byteLength)) return fail('window-exceeded', true);
          const n = body.byteLength;
          socket.write(Buffer.from(body), () => inbound.taken(n, socket.writableLength === 0));
          return;
        }
        case 'p.end':
          socket.end();
          close();
          return;
        case 'p.credit':
          if (!outbound.credit(f.n)) fail('window-exceeded', true);
          return;
        case 'p.reset':
          fail(f.r, false);
          return;
      }
    },
    destroy: () => fail('stopped', false),
  };
}

export interface PreviewListener {
  readonly port: number;
  close(): Promise<void>;
}

/**
 * The viewer's loopback listener for one offered preview: 127.0.0.1 on a port the system picks. A request is passed on
 * only when its Host is this listener's own address, its target an origin-form path and its method one a preview carries;
 * CONNECT and anything else is refused here and nothing is sent for it.
 */
export async function createPreviewListener(o: {
  onRequest(req: http.IncomingMessage, res: http.ServerResponse): void;
  onUpgrade(req: http.IncomingMessage, socket: Duplex, head: Buffer): void;
}): Promise<PreviewListener> {
  const server = http.createServer({ maxHeaderSize: SHARE_LIMITS.headerBytes });
  server.maxHeadersCount = SHARE_LIMITS.headerCount;
  server.headersTimeout = 15_000;
  server.requestTimeout = 0;
  const sockets = new Set<net.Socket>();
  server.on('connection', (s) => { sockets.add(s); s.on('close', () => sockets.delete(s)); });
  let port = 0;
  const allowed = (req: http.IncomingMessage): string | null => {
    const host = (req.headers.host ?? '').toLowerCase();
    if (host !== `127.0.0.1:${port}` && host !== `localhost:${port}`) return 'This address is for one preview, opened from Lattice Aspect on this computer.';
    const url = req.url ?? '';
    if (url.length > SHARE_LIMITS.pathChars || !PATH_RE.test(url)) return 'A preview takes only paths on its own address.';
    if (!(PREVIEW_METHODS as readonly string[]).includes(req.method ?? '')) return 'A preview does not carry that kind of request.';
    return null;
  };
  server.on('request', (req, res) => {
    const why = allowed(req);
    if (why) { res.writeHead(why.startsWith('This address') ? 421 : 400, { 'content-type': 'text/plain; charset=utf-8', connection: 'close' }); res.end(why); return; }
    o.onRequest(req, res);
  });
  server.on('upgrade', (req, socket: Duplex, head: Buffer) => {
    if (allowed(req) || req.method !== 'GET' || (req.headers.upgrade ?? '').toLowerCase() !== 'websocket') { socket.end('HTTP/1.1 400 Bad Request\r\nconnection: close\r\n\r\n'); return; }
    o.onUpgrade(req, socket, head);
  });
  server.on('connect', (_req, socket: Duplex) => { socket.end('HTTP/1.1 405 Method Not Allowed\r\nconnection: close\r\n\r\n'); });
  server.on('clientError', (_e, socket: Duplex) => { try { socket.end('HTTP/1.1 400 Bad Request\r\nconnection: close\r\n\r\n'); } catch { /* gone */ } });
  await new Promise<void>((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', () => { server.off('error', reject); resolve(); }); });
  port = (server.address() as net.AddressInfo).port;
  return {
    port,
    close: () => new Promise<void>((resolve) => {
      for (const s of sockets) s.destroy();
      server.close(() => resolve());
    }),
  };
}

/** Whether something answers on 127.0.0.1 at `port` (one connection, closed at once; at most `ms`). */
export function somethingListens(port: number, ms = 1_000): Promise<boolean> {
  return new Promise((resolve) => {
    const s = net.connect({ host: '127.0.0.1', port });
    const done = (ok: boolean) => { clearTimeout(t); s.destroy(); resolve(ok); };
    const t = setTimeout(() => done(false), ms);
    s.once('connect', () => done(true));
    s.once('error', () => done(false));
  });
}
