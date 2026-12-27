import { PENDING_HANDSHAKES } from './constants.js';

/**
 * Inbound handshakes in progress, before the far side is known (Shared projects package 2A, fix pass 3, item 5,
 * 2026-11-22). libp2p lets 10 inbound upgrades run at once in all, at 5 new connections a second from one address, and
 * those places are shared: one stranger trickling Noise handshakes could hold all ten and shut out every honest inbound
 * connection, relayed ones included (each relayed connection arrives from its relay's address). Here each address that
 * nothing gave this node reason to expect gets at most `perHost` places, all such addresses together `strangers`, and
 * `expected` more places are kept for addresses the node does expect, at most `perExpectedHost` each.
 *
 * Places are keyed by host (the IP address, or the relay's address for a relayed connection); a port tells nothing,
 * since an attacker picks its own. A place is released when the handshake ends either way, when the connection closes,
 * or by the backstop timer, whichever comes first.
 */
export interface HandshakeLimits { perHost: number; strangers: number; expected: number; perExpectedHost: number }

export class PendingHandshakes {
  private readonly limits: HandshakeLimits;
  private readonly byKey = new Map<object, { host: string; expected: boolean; timer: ReturnType<typeof setTimeout> }>();
  private readonly perHost = new Map<string, number>();
  private strangerCount = 0;
  private expectedCount = 0;
  /** Inbound connections refused here, for the diagnostics. */
  refused = 0;

  constructor(limits: HandshakeLimits = PENDING_HANDSHAKES) {
    this.limits = limits;
  }

  get pending(): { strangers: number; expected: number } {
    return { strangers: this.strangerCount, expected: this.expectedCount };
  }

  /**
   * Takes a place for `key` (the connection) arriving from `host`, or refuses. `backstopMs` releases it if nothing else
   * does. Returns false when refused.
   */
  admit(key: object, host: string, expected: boolean, backstopMs: number): boolean {
    if (this.byKey.has(key)) return true;
    const onHost = this.perHost.get(host) ?? 0;
    const ok = expected
      ? onHost < this.limits.perExpectedHost && this.expectedCount < this.limits.expected
      : onHost < this.limits.perHost && this.strangerCount < this.limits.strangers;
    if (!ok) { this.refused++; return false; }
    const timer = setTimeout(() => this.release(key), backstopMs);
    timer.unref?.();
    this.byKey.set(key, { host, expected, timer });
    this.perHost.set(host, onHost + 1);
    if (expected) this.expectedCount++; else this.strangerCount++;
    return true;
  }

  release(key: object): void {
    const entry = this.byKey.get(key);
    if (!entry) return;
    this.byKey.delete(key);
    clearTimeout(entry.timer);
    const onHost = (this.perHost.get(entry.host) ?? 1) - 1;
    if (onHost <= 0) this.perHost.delete(entry.host); else this.perHost.set(entry.host, onHost);
    if (entry.expected) this.expectedCount--; else this.strangerCount--;
  }

  clear(): void {
    for (const entry of this.byKey.values()) clearTimeout(entry.timer);
    this.byKey.clear();
    this.perHost.clear();
    this.strangerCount = 0;
    this.expectedCount = 0;
  }
}
