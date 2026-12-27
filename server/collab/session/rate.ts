/**
 * Rate limits for the host (package 2C): token buckets and sliding windows read from the injected clock, so the tests
 * move time and nothing here starts a timer.
 */

/** A token bucket: `burst` tokens, refilled at `perSecond`. */
export class TokenBucket {
  private tokens: number;
  private at: number;
  private readonly perSecond: number;
  private readonly burst: number;

  constructor(perSecond: number, burst: number, now: number) {
    this.perSecond = perSecond;
    this.burst = burst;
    this.tokens = burst;
    this.at = now;
  }

  /** Takes one token if there is one; otherwise says how long until there will be. */
  take(now: number): { ok: true } | { ok: false; retryAfterMs: number } {
    if (now > this.at) {
      this.tokens = Math.min(this.burst, this.tokens + ((now - this.at) / 1000) * this.perSecond);
      this.at = now;
    }
    if (this.tokens >= 1) {
      this.tokens -= 1;
      return { ok: true };
    }
    return { ok: false, retryAfterMs: Math.ceil(((1 - this.tokens) / this.perSecond) * 1000) };
  }
}

/**
 * Records about peers (strikes, bans, rate buckets, redeem counts), each with an expiry, and at most `max` of them: past
 * it the oldest-touched go first. Peer ids cost an attacker nothing, so nothing kept per peer may grow without bound.
 */
export class ExpiringMap<V> {
  private entries = new Map<string, { value: V; until: number }>();
  private readonly max: number;

  constructor(max: number) { this.max = max; }

  get(key: string, now: number): V | undefined {
    const e = this.entries.get(key);
    if (!e) return undefined;
    if (e.until <= now) { this.entries.delete(key); return undefined; }
    return e.value;
  }

  /** Sets a value until a time, making it the most recently touched. */
  set(key: string, value: V, until: number): void {
    this.entries.delete(key);
    this.entries.set(key, { value, until });
    while (this.entries.size > this.max) this.entries.delete(this.entries.keys().next().value!);
  }

  delete(key: string): void { this.entries.delete(key); }

  /** Drops what has expired. */
  prune(now: number): void {
    for (const [key, e] of this.entries) if (e.until <= now) this.entries.delete(key);
  }

  get size(): number { return this.entries.size; }
}

/** At most `max` events in any `windowMs`: the times are kept, oldest first, and at most `max` of them. */
export class SlidingWindow {
  private times: number[] = [];
  private readonly max: number;
  private readonly windowMs: number;

  constructor(max: number, windowMs: number) {
    this.max = max;
    this.windowMs = windowMs;
  }

  take(now: number): { ok: true } | { ok: false; retryAfterMs: number } {
    while (this.times.length && this.times[0]! <= now - this.windowMs) this.times.shift();
    if (this.times.length >= this.max) return { ok: false, retryAfterMs: this.times[0]! + this.windowMs - now };
    this.times.push(now);
    return { ok: true };
  }

  get count(): number { return this.times.length; }
}
