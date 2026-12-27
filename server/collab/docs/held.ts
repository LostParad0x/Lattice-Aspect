/**
 * Updates a document session holds while they wait for text they build on (session.ts). What is kept of each is its
 * bytes and a summary of what it waits for: per client, the clock the document's state must reach. The decoded form is
 * dropped as soon as the summary is made (it costs about 18 times the bytes) and the update is decoded again when it is
 * released.
 *
 * Budgets are per person, since one person's devices and agents are one principal, and are counted in what is kept:
 * the bytes plus a small allowance per summary entry. Each held update waits under the first client its summary says
 * is behind, so a change to the document looks only at the updates waiting on the clients it advanced, never at the
 * rest. An update is evicted by its age in its holder's own accepted changes (or in time, when the caller gives a
 * clock), never by other authors' activity: nobody can push someone else's waiting work out by typing.
 */

export interface HeldLimits {
  /** Updates held in all, and per person. */
  count: number;
  perPersonCount: number;
  /** What held updates keep (bytes plus summary), in all and per person. */
  cost: number;
  perPersonCost: number;
  /** A held update is evicted once its holder has had this many accepted changes since it was held. */
  maxOwnChanges: number;
  /** A held update is evicted this many milliseconds after it was held; only when the session is given a clock. */
  maxAgeMs: number | null;
}

export const HELD_LIMITS: HeldLimits = { count: 1024, perPersonCount: 256, cost: 32 * 1024 * 1024, perPersonCost: 8 * 1024 * 1024, maxOwnChanges: 1000, maxAgeMs: null };

/** What one summary entry and one held update cost beyond their bytes, so a budget counts what is really kept. */
const ENTRY_COST = 48, HELD_OVERHEAD = 256;

export interface Held<T> {
  id: number;
  item: T;
  person: string;
  cost: number;
  /** Per client, the clock the document's state must reach before the update can apply. */
  required: Map<number, number>;
  /** The holder's own accepted-change count when it was held. */
  ownAt: number;
  /** The caller's clock when it was held, when the session has one. */
  atMs: number | null;
  /** The client it is filed under while it waits, so taking it out finds it at once. */
  parkedOn: number | null;
  /** What makes two holds the same update (its author and bytes), when the caller gives one. */
  key: string | null;
}

interface Person { count: number; cost: number; own: number; ids: Set<number> }

export class HeldQueue<T> {
  private entries = new Map<number, Held<T>>();
  /** Held updates by their key, so a resend of one already waiting is not held twice. */
  private byKey = new Map<string, number>();
  /** Per client, the held updates waiting for it, sorted by the clock they wait for. */
  private waiting = new Map<number, Array<{ clock: number; id: number }>>();
  private persons = new Map<string, Person>();
  private totalCost = 0;
  private nextId = 1;
  /** How many held updates have had their summary looked at since the queue was made: a measure for tests. */
  checks = 0;

  private readonly limits: HeldLimits;
  constructor(limits: HeldLimits) { this.limits = limits; }

  get size(): number { return this.entries.size; }
  get cost(): number { return this.totalCost; }

  private person(key: string): Person {
    let p = this.persons.get(key);
    if (!p) { p = { count: 0, cost: 0, own: 0, ids: new Set() }; this.persons.set(key, p); }
    return p;
  }

  /**
   * Holds an update, or says which budget it would pass. With a `key` (its author and bytes), an update already waiting
   * under that key is not held again: resending a stuck update takes no further slot (third fix pass).
   */
  hold(item: T, bytes: number, person: string, required: Map<number, number>, sv: Map<number, number>, nowMs: number | null, key?: string): string | null {
    if (key !== undefined && this.byKey.has(key)) return null;
    const l = this.limits, p = this.person(person), cost = bytes + HELD_OVERHEAD + ENTRY_COST * required.size;
    const over = this.entries.size >= l.count ? `${l.count} updates are waiting in all`
      : p.count >= l.perPersonCount ? `${l.perPersonCount} of this person's updates are waiting`
        : this.totalCost + cost > l.cost ? `the waiting updates would pass ${l.cost} bytes`
          : p.cost + cost > l.perPersonCost ? `this person's waiting updates would pass ${l.perPersonCost} bytes` : null;
    if (over) return over;
    const h: Held<T> = { id: this.nextId++, item, person, cost, required, ownAt: p.own, atMs: nowMs, parkedOn: null, key: key ?? null };
    this.entries.set(h.id, h);
    if (h.key !== null) this.byKey.set(h.key, h.id);
    p.count++; p.cost += cost; p.ids.add(h.id);
    this.totalCost += cost;
    this.park(h, sv);
    return null;
  }

  /** The first requirement the state does not meet, or null when it meets them all. */
  private unmet(h: Held<T>, sv: Map<number, number>): { client: number; clock: number } | null {
    this.checks++;
    for (const [client, clock] of h.required) if ((sv.get(client) ?? 0) < clock) return { client, clock };
    return null;
  }

  /** Files a held update under the first client it waits for. Returns false when it waits for nothing. */
  private park(h: Held<T>, sv: Map<number, number>): boolean {
    const u = this.unmet(h, sv);
    h.parkedOn = u ? u.client : null;
    if (!u) return false;
    let list = this.waiting.get(u.client);
    if (!list) { list = []; this.waiting.set(u.client, list); }
    let lo = 0, hi = list.length;
    while (lo < hi) { const mid = (lo + hi) >>> 1; if (list[mid]!.clock <= u.clock) lo = mid + 1; else hi = mid; }
    list.splice(lo, 0, { clock: u.clock, id: h.id });
    return true;
  }

  private remove(h: Held<T>): void {
    this.entries.delete(h.id);
    if (h.key !== null && this.byKey.get(h.key) === h.id) this.byKey.delete(h.key);
    const p = this.person(h.person);
    p.count--; p.cost -= h.cost; p.ids.delete(h.id);
    this.totalCost -= h.cost;
    const list = h.parkedOn === null ? undefined : this.waiting.get(h.parkedOn);
    if (list) {
      const at = list.findIndex((w) => w.id === h.id);
      if (at >= 0) list.splice(at, 1);
      if (!list.length) this.waiting.delete(h.parkedOn!);
    }
    h.parkedOn = null;
  }

  /**
   * Takes out, in the order they were held, the updates whose requirements the state now meets, looking only at those
   * waiting on the clients that advanced (`all` after a change that may have moved any client, such as a rebuild).
   */
  ready(sv: Map<number, number>, advanced: Iterable<number> | 'all'): Array<Held<T>> {
    const out: Array<Held<T>> = [];
    if (advanced === 'all') {
      this.waiting.clear();
      for (const h of this.entries.values()) if (!this.park(h, sv)) out.push(h);
    } else {
      for (const client of advanced) {
        const list = this.waiting.get(client);
        if (!list) continue;
        const have = sv.get(client) ?? 0;
        let n = 0;
        while (n < list.length && list[n]!.clock <= have) n++;
        if (!n) continue;
        const woken = list.splice(0, n);
        if (!list.length) this.waiting.delete(client);
        for (const w of woken) {
          const h = this.entries.get(w.id);
          if (!h) continue;
          h.parkedOn = null;
          if (!this.park(h, sv)) out.push(h);
        }
      }
    }
    out.sort((a, b) => a.id - b.id);
    for (const h of out) this.remove(h);
    return out;
  }

  /** Counts one accepted change of a person's and evicts their updates that have waited through too many of them. */
  noteOwnChange(person: string): Array<Held<T>> {
    const p = this.person(person);
    p.own++;
    if (!p.ids.size) return [];
    const out: Array<Held<T>> = [];
    for (const id of p.ids) { const h = this.entries.get(id)!; if (p.own - h.ownAt >= this.limits.maxOwnChanges) out.push(h); }
    for (const h of out) this.remove(h);
    return out;
  }

  /** Evicts the updates held longer than `maxAgeMs`, when there is a clock. */
  expire(nowMs: number): Array<Held<T>> {
    const max = this.limits.maxAgeMs;
    if (max === null) return [];
    const out: Array<Held<T>> = [];
    for (const h of this.entries.values()) {
      if (h.atMs === null || nowMs - h.atMs < max) break; // held in time order, so the rest are younger
      out.push(h);
    }
    for (const h of out) this.remove(h);
    return out;
  }

  /** Empties the queue (an epoch change), returning what was held in the order it was held. */
  takeAll(): Array<Held<T>> {
    const out = [...this.entries.values()];
    this.entries.clear(); this.waiting.clear(); this.byKey.clear(); this.totalCost = 0;
    for (const p of this.persons.values()) { p.count = 0; p.cost = 0; p.ids.clear(); }
    return out;
  }

  values(): IterableIterator<Held<T>> { return this.entries.values(); }
}
