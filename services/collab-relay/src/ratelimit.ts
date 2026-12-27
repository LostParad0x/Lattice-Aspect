/**
 * A token bucket per key (a grant id or a client address): `perMinute` requests a minute on average, with bursts up to
 * the same number. The map of buckets is bounded, so a flood of new addresses cannot grow memory without end: past the
 * cap the oldest buckets are dropped (they were the idlest, and a dropped bucket only starts full again).
 */
export class RateLimiter {
  private readonly buckets = new Map<string, { tokens: number; at: number; perMinute: number; burst: number }>();

  constructor(private readonly opts: { maxKeys?: number; now?: () => number } = {}) {}

  /** Takes one token for `key`; false when the bucket is empty. `burst` is the bucket's size (`perMinute` by default). */
  take(key: string, perMinute: number, burst = perMinute): boolean {
    const now = (this.opts.now ?? Date.now)();
    let b = this.buckets.get(key);
    if (b) {
      b.tokens = Math.min(burst, b.tokens + ((now - b.at) / 60_000) * perMinute);
      b.at = now; b.perMinute = perMinute; b.burst = burst;
      // a Map keeps insertion order: moving the key to the end keeps the eviction below least-recently-used
      this.buckets.delete(key);
    } else b = { tokens: burst, at: now, perMinute, burst };
    this.buckets.set(key, b);
    const max = this.opts.maxKeys ?? 50_000;
    if (this.buckets.size > max) for (const k of this.buckets.keys()) { this.buckets.delete(k); if (this.buckets.size <= max) break; }
    if (b.tokens < 1) return false;
    b.tokens -= 1;
    return true;
  }

  /**
   * Drops buckets that have refilled to their burst: such a bucket answers exactly as a missing one would, so dropping
   * it changes nothing but memory. Run from a periodic sweep so a flood of one-time keys does not sit at the size cap.
   */
  prune(): void {
    const now = (this.opts.now ?? Date.now)();
    for (const [k, b] of this.buckets) if (b.tokens + ((now - b.at) / 60_000) * b.perMinute >= b.burst) this.buckets.delete(k);
  }

  get size(): number { return this.buckets.size; }
}
