import net from 'node:net';
import type { FrontGate, GateRefusal, Ticket } from './front-gate.js';
import type { Logger } from './log.js';
import { clientKey, unmapped } from './net-addr.js';

/**
 * The relay's public TCP port (second fix pass, 2026-11-22). libp2p's own TCP listener sits on a loopback port behind
 * it, as its WebSocket listener sits behind src/ws-front.ts, so every new socket passes the same gate
 * (src/front-gate.ts) before libp2p counts it as a pending upgrade: per-client and global limits on sockets that have
 * not finished the upgrade, a rate per client, and a deadline for finishing it. The client is the socket's own address
 * (IPv6 keyed by its /64); there is no proxy in front of this port, so nothing a client sends is believed.
 *
 * Like the WebSocket front it never reads what flows through: the bytes are the encrypted libp2p connection, passed on
 * unchanged in both directions. It does count them (third fix pass): until the relay binds the socket's peer to a grant,
 * every byte the client sends is reported to the gate (`Ticket.meter`), and a socket over its allowance is closed before
 * the bytes reach libp2p, whose handshake buffers would otherwise hold up to 4 MiB a socket (src/front-gate.ts).
 */
export interface TcpFront {
  server: net.Server;
  port(): number;
  ticketFor(localPort: number): Ticket | undefined;
  sizes(): Record<string, number>;
  close(): Promise<void>;
}

export interface TcpFrontOptions {
  host: string;
  port: number;
  /** libp2p's TCP listener, on 127.0.0.1. */
  innerPort: number;
  maxSockets: number;
  gate: FrontGate;
  log: Logger;
  onRefused?: (reason: FrontRefusal) => void;
}

export type FrontRefusal = GateRefusal | 'front-full' | 'unbound-bytes';

/**
 * Passes the client's bytes to libp2p's inner socket with backpressure, reporting each chunk to the gate first: a socket
 * that sends more than its allowance before it has a grant is ended, and the chunk that would pass it is never written.
 * Used by both fronts in place of `socket.pipe(inner)`.
 */
export function meteredPipe(socket: net.Socket, inner: net.Socket, ticket: Ticket, over: () => void): void {
  socket.on('data', (chunk: Buffer) => {
    if (!ticket.meter(chunk.length)) { over(); return; }
    if (!inner.write(chunk)) socket.pause();
  });
  inner.on('drain', () => socket.resume());
  socket.on('end', () => inner.end());
}

export async function startTcpFront(opts: TcpFrontOptions): Promise<TcpFront> {
  const { gate } = opts;
  const clients = new Map<number, Ticket>();
  const live = new Set<net.Socket>();
  // a new socket starts paused: whatever the client sends before libp2p's listener answers stays buffered until piped
  const server = net.createServer((socket) => {
    socket.on('error', () => {});
    if (live.size >= opts.maxSockets) { opts.onRefused?.('front-full'); socket.destroy(); return; }
    const key = clientKey(socket.remoteAddress ? unmapped(socket.remoteAddress) : undefined);
    // the deadline's callback runs long after `end` below exists
    const ticket = gate.admit(key, () => { opts.onRefused?.('handshake-timeout'); end(); });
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
      // recorded before a byte is passed on, so the admission check finds it when libp2p reports the connection
      port = inner.localPort;
      if (port !== undefined) clients.set(port, ticket);
      meteredPipe(socket, inner, ticket, () => { opts.onRefused?.('unbound-bytes'); end(); });
      inner.pipe(socket);
    });
  });
  server.maxConnections = opts.maxSockets + gate.opts.max;
  await new Promise<void>((resolve, reject) => { server.once('error', reject); server.listen(opts.port, opts.host, () => { server.off('error', reject); resolve(); }); });
  opts.log.debug('tcp front listening', { port: (server.address() as net.AddressInfo).port });
  return {
    server,
    port: () => (server.address() as net.AddressInfo).port,
    ticketFor: (localPort) => clients.get(localPort),
    sizes: () => ({ tcpClients: clients.size, tcpLive: live.size }),
    close: () => new Promise<void>((resolve) => {
      for (const s of live) s.destroy();
      server.close(() => resolve());
    }),
  };
}
