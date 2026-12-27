import { RateLimiter } from './ratelimit.js';

/**
 * The gate both public fronts (src/ws-front.ts, src/tcp-front.ts) pass every new socket through before libp2p sees it.
 *
 * Why it exists (second fix pass, 2026-11-22). libp2p counts connections that have not finished their upgrade (Noise,
 * then the muxer) against `maxIncomingPendingConnections`, and it checks that count before the connection gater runs.
 * While the count is full every new connection is refused, a grant holder reconnecting included; each stalled upgrade
 * holds its place for libp2p's whole upgrade timeout. A few clients opening a few sockets a second, never finishing the
 * handshake, could therefore keep the relay closed to everyone. The gate stops that in front of libp2p:
 *   - each client (an IPv4 address, or an IPv6 /64: src/net-addr.ts `clientKey`) may have only `perClient` sockets
 *     that have not finished the upgrade, and open only `ratePerSecond` new sockets a second;
 *   - a socket that has not finished the upgrade within `deadlineMs` of being accepted is closed (an honest client on
 *     loopback needs a few milliseconds, see docs/collab/progress/2B.md);
 *   - all fronts together hold at most `max` such sockets, kept below libp2p's own pending limit, and the last
 *     `reserved` of those places are only for clients that presented a valid grant in the last `recentMs`, so while
 *     strangers fill the rest a member reconnecting still gets in.
 * The front tells the gate when libp2p reports the connection open (`upgraded`) and when the socket ends however it
 * ends (`end`); both are idempotent, and a ticket counts as pending only between admission and the first of them.
 *
 * Bytes from sockets without a grant (third fix pass, 2026-11-22). Until the relay binds a socket's peer to a valid grant
 * (`bound`), the front reports every byte the client sends (`meter`), from the first byte after acceptance through
 * Noise, the muxer, identify and the grant presentation. Those are the bytes libp2p and the `ws` library may still be
 * holding for a stranger: a WebSocket frame they have not finished reading, the Noise handshake's read buffer, a yamux
 * frame announced but not yet complete. Each socket may send `unboundBytesPerSocket` of them (an honest client sends a
 * few kilobytes before it presents its grant), and all sockets together `unboundBytesTotal`, counted until each is bound
 * or ends: past that total new sockets are refused, except, up to the whole total, for clients that presented a valid
 * grant recently (the share above `max - reserved` of `max`, as for pending places). A byte counted is never more than a
 * byte held, so the total is an upper bound on what strangers make the process hold through the fronts.
 */
export interface GateOptions {
  perClient: number;
  max: number;
  reserved: number;
  deadlineMs: number;
  ratePerSecond: number;
  recentMs: number;
  recentMax: number;
  /** Bytes one socket may send before it is bound to a grant (default: no limit, for the gate's own tests). */
  unboundBytesPerSocket?: number;
  /** Bytes all sockets not yet bound may have sent, together, before new sockets are refused (default: no limit). */
  unboundBytesTotal?: number;
  now?: () => number;
}

export interface Ticket {
  readonly key: string;
  /** The relay's connection gater admitted it: it now counts against the grantless share as well (src/relay.ts). */
  gated(): void;
  /** libp2p reported the connection open: it no longer counts as pending, and its deadline is off. */
  upgraded(): void;
  /** The socket ended (closed, failed, timed out): whatever it held is released. */
  end(): void;
  /** The client sent `n` more bytes; false when this socket is over its allowance before a grant (the front closes it). */
  meter(n: number): boolean;
  /** The socket's peer is bound to a valid grant: its bytes are no longer counted, and what it had counted is released. */
  bound(): void;
}

export type GateRefusal = 'rate' | 'pending-client' | 'pending-full' | 'handshake-timeout' | 'unbound-bytes-full';

export class FrontGate {
  private readonly pending = new Map<string, number>();
  private total = 0;
  /** Of those, the ones libp2p's gater has admitted: what the relay counts as grantless connections still upgrading. */
  private readonly gatedBy = new Map<string, number>();
  private gatedCount = 0;
  /** Client keys that presented a valid grant, and when, oldest first (bounded). */
  private readonly recent = new Map<string, number>();
  private readonly rate: RateLimiter;
  private readonly now: () => number;
  /** Bytes counted for sockets not yet bound to a grant, all fronts together. */
  private held = 0;

  constructor(readonly opts: GateOptions) {
    this.now = opts.now ?? Date.now;
    this.rate = new RateLimiter({ now: this.now, maxKeys: 50_000 });
  }

  /**
   * Admits a new socket for `key`, or says why not. `onTimeout` runs if the socket has not finished its upgrade within
   * the deadline counted from `acceptedAt` (when the front accepted the TCP connection).
   */
  admit(key: string, onTimeout: () => void, acceptedAt = this.now()): Ticket | GateRefusal {
    const left = this.opts.deadlineMs - (this.now() - acceptedAt);
    if (left <= 0) return 'handshake-timeout';
    if (!this.rate.take(key, this.opts.ratePerSecond * 60, this.opts.ratePerSecond)) return 'rate';
    if ((this.pending.get(key) ?? 0) >= this.opts.perClient) return 'pending-client';
    const general = this.opts.max - this.opts.reserved;
    if (this.total >= this.opts.max || (this.total >= general && !this.isRecent(key))) return 'pending-full';
    const heldMax = this.opts.unboundBytesTotal ?? Infinity;
    if (this.held >= heldMax || (this.held >= (heldMax * general) / this.opts.max && !this.isRecent(key))) return 'unbound-bytes-full';
    this.pending.set(key, (this.pending.get(key) ?? 0) + 1);
    this.total++;
    let state: 'pending' | 'gated' | 'done' = 'pending';
    const release = () => {
      if (state === 'done') return;
      if (state === 'gated') { dec(this.gatedBy, key); this.gatedCount--; }
      state = 'done';
      clearTimeout(timer);
      dec(this.pending, key);
      this.total--;
    };
    const gated = () => {
      if (state !== 'pending') return;
      state = 'gated';
      this.gatedBy.set(key, (this.gatedBy.get(key) ?? 0) + 1);
      this.gatedCount++;
    };
    const timer = setTimeout(() => { if (state !== 'done') { release(); onTimeout(); } }, left);
    timer.unref();
    // bytes counted for this socket while it has no grant; metering stops for good once it is bound or ends
    const perSocket = this.opts.unboundBytesPerSocket ?? Infinity;
    let counted = 0, metering = true;
    const unmeter = () => { if (!metering) return; metering = false; this.held -= counted; counted = 0; };
    const meter = (n: number) => {
      if (!metering) return true;
      if (counted + n > perSocket) return false;
      counted += n;
      this.held += n;
      return true;
    };
    return { key, gated, upgraded: release, end: () => { release(); unmeter(); }, meter, bound: unmeter };
  }

  /** Remembers that a client presented a valid grant, so the reserved places are open to it for `recentMs`. */
  rememberGrant(key: string): void {
    this.recent.delete(key);
    this.recent.set(key, this.now());
    while (this.recent.size > this.opts.recentMax) this.recent.delete(this.recent.keys().next().value!);
  }

  isRecent(key: string): boolean {
    const at = this.recent.get(key);
    if (at === undefined) return false;
    if (this.now() - at < this.opts.recentMs) return true;
    this.recent.delete(key);
    return false;
  }

  /** The gate's clock, which the fronts use to date a socket's acceptance. */
  clock(): number { return this.now(); }

  pendingTotal(): number { return this.total; }
  pendingFor(key: string): number { return this.pending.get(key) ?? 0; }
  gatedTotal(): number { return this.gatedCount; }
  gatedFor(key: string): number { return this.gatedBy.get(key) ?? 0; }
  /** Bytes counted now for sockets not yet bound to a grant. */
  unboundBytes(): number { return this.held; }

  /** Drops what time has made useless: lapsed grant memories and full rate buckets. */
  sweep(): void {
    const t = this.now();
    for (const [k, at] of this.recent) { if (t - at < this.opts.recentMs) break; this.recent.delete(k); }
    this.rate.prune();
  }

  sizes(): Record<string, number> {
    return { gatePendingClients: this.pending.size, gatePendingTotal: this.total, gateGatedClients: this.gatedBy.size, gateGatedTotal: this.gatedCount, gateRecentClients: this.recent.size, gateRateBuckets: this.rate.size, gateUnboundBytes: this.held };
  }
}

const dec = (m: Map<string, number>, key: string) => { const n = (m.get(key) ?? 1) - 1; if (n > 0) m.set(key, n); else m.delete(key); };
