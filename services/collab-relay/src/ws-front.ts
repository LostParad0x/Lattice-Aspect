import http from 'node:http';
import net from 'node:net';
import type { FrontGate, Ticket } from './front-gate.js';
import type { Logger } from './log.js';
import type { Metrics } from './metrics.js';
import { clientKey, inAny, isPrivateAddress, unmapped, type Cidr } from './net-addr.js';
import { meteredPipe, type FrontRefusal } from './tcp-front.js';

/**
 * The relay's public WebSocket port. Behind the TLS proxy every WebSocket arrives from the proxy's address, so libp2p
 * alone would see one client for all of them and one per-address limit would let one client block every WebSocket join.
 * This front accepts the upgrade request, works out the real client, passes the socket through the gate
 * (src/front-gate.ts: per-client and global limits on sockets that have not finished libp2p's upgrade, and a deadline
 * for finishing it), then passes the connection byte for byte to libp2p's own WebSocket listener on a loopback port. It
 * records which loopback port carries which client, so the relay's admission check (src/relay.ts) limits each real
 * client by itself.
 *
 * The real client is the last X-Forwarded-For entry, believed only when RELAY_TRUST_PROXY is on and the socket comes
 * from one of RELAY_TRUSTED_PROXIES (second fix pass): a client that reaches this port directly, around the proxy,
 * cannot name an address of its choosing. Otherwise it is the socket's own address. IPv6 clients are keyed by their /64.
 *
 * It never reads or changes what flows after the upgrade request: that is the encrypted libp2p connection. Until the
 * socket's peer is bound to a grant it counts those bytes against the socket's allowance (src/front-gate.ts), so a frame
 * announced at tens of megabytes is cut off at the allowance instead of being held by libp2p's `ws` server.
 */
export interface WsFront {
  server: http.Server;
  port(): number;
  /** The gate ticket (and through it the client key) behind a loopback source port of the front's connections to libp2p. */
  ticketFor(localPort: number): Ticket | undefined;
  /** How many sockets and loopback ports the front is tracking now (for the leak test). */
  sizes(): Record<string, number>;
  close(): Promise<void>;
}

export interface WsFrontOptions {
  host: string;
  port: number;
  /** libp2p's WebSocket listener, on 127.0.0.1. */
  innerPort: number;
  trustProxy: boolean;
  trustedProxies: readonly Cidr[];
  /** Most connections passed through at once; past it a new upgrade is refused. */
  maxSockets: number;
  gate: FrontGate;
  log: Logger;
  onRefused?: (reason: FrontRefusal) => void;
  /** Told when a request's forwarded address cannot be believed or looks wrong (see `forwardedClient`). */
  watch?: ProxyWatch;
}

/**
 * What `forwardedClient` reports, so the operator hears of a deployment that is wrong (third fix pass):
 *   - `untrusted`: trust is on and a request carrying X-Forwarded-For came from an address not in RELAY_TRUSTED_PROXIES.
 *     The header is ignored, so every client behind that proxy shares the limits of one address. The usual cause is an
 *     existing deployment brought up without recreating its network, so Caddy is not at its fixed address;
 *   - `private`: the trusted proxy named a private, loopback or link-local client address. On Docker this means the
 *     proxy itself sees every client as the network's gateway (Docker's userland proxy, typically for IPv6 clients of
 *     the published port 443), so they all share the limits of one address.
 */
export type ProxyWatch = (event: 'untrusted' | 'private') => void;

/**
 * A ProxyWatch that counts every event (`relay_proxy_warnings_total{event,front}`) and logs one clear line per event
 * and front, the first time it happens, so a misdeployed proxy shows up from the first connections after a start.
 */
export function proxyWatch(metrics: Metrics, log: Logger, front: 'websocket' | 'api'): ProxyWatch {
  const count = metrics.counter('relay_proxy_warnings_total', 'Requests whose forwarded address was ignored (untrusted) or names a private client (private), by front');
  const told = new Set<string>();
  return (event) => {
    count({ event, front });
    if (told.has(event)) return;
    told.add(event);
    if (event === 'untrusted') log.warn('X-Forwarded-For arrived from an address not in RELAY_TRUSTED_PROXIES and was ignored, so every client behind that proxy shares the limits of one address; after an upgrade, recreate the Compose network (docker compose down, then docker compose up -d) so Caddy has its fixed address (OPERATE.md, "Upgrades and rollback")', { front });
    else log.warn('the trusted proxy named a private address as the client: it is not seeing real client addresses (on Docker, the userland proxy hides them, typically for IPv6 clients of port 443), so those clients share the limits of one address (OPERATE.md, "Behind the proxy")', { front });
  };
}

const lastForwarded = (req: Pick<http.IncomingMessage, 'headers'>) => {
  const xff = req.headers['x-forwarded-for'];
  return (Array.isArray(xff) ? xff.join(',') : xff ?? '').split(',').map((s) => s.trim()).filter(Boolean).pop();
};

/** The request line and headers exactly as they arrived, to hand to libp2p's listener. */
const rawRequest = (req: http.IncomingMessage) => {
  const lines = [`${req.method} ${req.url} HTTP/${req.httpVersion}`];
  for (let i = 0; i < req.rawHeaders.length; i += 2) lines.push(`${req.rawHeaders[i]}: ${req.rawHeaders[i + 1]}`);
  return `${lines.join('\r\n')}\r\n\r\n`;
};

/**
 * The client a request is from: the forwarded address only from a trusted proxy, else the socket's own address. When
 * trust is on it is the forwarded address that every limit uses, so `watch` hears when that address is missing or wrong.
 */
export function forwardedClient(req: Pick<http.IncomingMessage, 'socket' | 'headers'>, trustProxy: boolean, trustedProxies: readonly Cidr[], watch?: ProxyWatch): string {
  const peer = req.socket.remoteAddress ? unmapped(req.socket.remoteAddress) : undefined;
  if (!trustProxy) return peer ?? 'unknown';
  const f = lastForwarded(req);
  if (!inAny(trustedProxies, peer)) { if (f) watch?.('untrusted'); return peer ?? 'unknown'; }
  if (!f) return peer ?? 'unknown';
  if (isPrivateAddress(f)) watch?.('private');
  return f;
}

export async function startWsFront(opts: WsFrontOptions): Promise<WsFront> {
  const { gate } = opts;
  const clients = new Map<number, Ticket>();
  const live = new Set<net.Socket>();
  const acceptedAt = new WeakMap<net.Socket, number>();
  // connectionsCheckingInterval: Node checks the header and request timeouts only this often (30 s by default), which
  // would let a slow request outlive the handshake deadline many times over
  const server = http.createServer({ connectionsCheckingInterval: 250, maxHeaderSize: 8192 }, (_req, res) => { res.writeHead(426, { connection: 'close', 'content-length': '0' }); res.end(); });
  server.headersTimeout = gate.opts.deadlineMs;
  server.requestTimeout = gate.opts.deadlineMs + 1000;
  // upgraded sockets stay counted by the server: room for every passed-through connection plus the pending ones
  server.maxConnections = opts.maxSockets + gate.opts.max;
  server.on('connection', (socket: net.Socket) => acceptedAt.set(socket, gate.clock()));
  server.on('clientError', (_err, socket) => socket.destroy());
  server.on('upgrade', (req: http.IncomingMessage, socket: net.Socket, head: Buffer) => {
    socket.on('error', () => {});
    if (live.size >= opts.maxSockets) { opts.onRefused?.('front-full'); socket.destroy(); return; }
    const key = clientKey(forwardedClient(req, opts.trustProxy, opts.trustedProxies, opts.watch));
    // the deadline's callback runs long after `end` below exists
    const ticket = gate.admit(key, () => { opts.onRefused?.('handshake-timeout'); end(); }, acceptedAt.get(socket));
    if (typeof ticket === 'string') { opts.onRefused?.(ticket); socket.destroy(); return; }
    live.add(socket);
    const inner = net.connect(opts.innerPort, '127.0.0.1');
    let port: number | undefined;
    let ended = false;
    // every way the pair can end (either side closing or failing, the deadline) comes here once and releases everything
    const end = () => {
      if (ended) return;
      ended = true;
      live.delete(socket);
      if (port !== undefined) clients.delete(port);
      ticket.end();
      socket.destroy();
      inner.destroy();
    };
    socket.on('close', end);
    inner.on('error', end);
    inner.on('close', end);
    inner.on('connect', () => {
      if (ended) return;
      // recorded before a byte is written, so the admission check finds it when libp2p reports the connection
      port = inner.localPort;
      if (port !== undefined) clients.set(port, ticket);
      inner.write(rawRequest(req));
      // the request line and headers are bounded by the HTTP parser (8 KiB); what came after them counts like any byte
      if (head.length) {
        if (!ticket.meter(head.length)) { opts.onRefused?.('unbound-bytes'); end(); return; }
        inner.write(head);
      }
      meteredPipe(socket, inner, ticket, () => { opts.onRefused?.('unbound-bytes'); end(); });
      inner.pipe(socket);
    });
  });
  await new Promise<void>((resolve, reject) => { server.once('error', reject); server.listen(opts.port, opts.host, () => { server.off('error', reject); resolve(); }); });
  opts.log.debug('websocket front listening', { port: (server.address() as net.AddressInfo).port });
  return {
    server,
    port: () => (server.address() as net.AddressInfo).port,
    ticketFor: (localPort) => clients.get(localPort),
    sizes: () => ({ wsClients: clients.size, wsLive: live.size }),
    close: () => new Promise<void>((resolve) => {
      for (const s of live) s.destroy();
      server.closeAllConnections();
      server.close(() => resolve());
    }),
  };
}

/** A free loopback port for one of libp2p's inner listeners (closed again before libp2p binds it). */
export async function freeLoopbackPort(): Promise<number> {
  return await new Promise<number>((resolve, reject) => {
    const s = net.createServer();
    s.once('error', reject);
    s.listen(0, '127.0.0.1', () => { const p = (s.address() as net.AddressInfo).port; s.close(() => resolve(p)); });
  });
}
