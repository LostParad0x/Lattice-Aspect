/**
 * Who deleted which text, so one author's undo never restores text another author deleted (session.ts).
 *
 * A deletion is credited to the first update the host accepted that deleted it: the claim with the lowest project
 * sequence wins. A deletion of text already deleted changes nothing, so the host never logs it and it is nobody's: it
 * neither blocks the first deleter's undo nor lets the second one restore what the first deleted. On a replica, its own
 * unsent deletions are claims at the end of the order (they lose to anything the host accepted) until the host logs them
 * at a sequence, or says their effect was already there (`drop`).
 *
 * Claims come only from updates that were logged, never from resends or no-ops, so nothing a peer repeats makes this
 * grow. It is capped all the same, per author (third fix pass): past the cap the oldest half of that author's claims go,
 * so one member's flood of one-character deletions only ever drops that member's own claims. The text a dropped claim
 * decided (where it was the first deletion) becomes uncertain; where another author's earlier claim decides it, nothing
 * changes. A document-wide bound, a few times the cap, drops from whichever author holds the most claims.
 * Ranges whose deleter this replica cannot know (dropped by the cap, or learned from a host's snapshot rather than from
 * the updates themselves) are never restored by anyone's undo. That can only stop an undo, never recovery from the log's
 * history or a checkpoint.
 */

export type Ranges = Map<number, Array<{ clock: number; len: number }>>;

interface Claim { client: number; clock: number; len: number; key: string; seq: number; order: number; ref: string }

/** The most claims kept per author; past it the oldest half of that author's go. */
export const DELETION_CLAIMS_CAP = 200_000;
/** The document-wide bound, as a multiple of the per-author cap. */
const DOCUMENT_CAP_FACTOR = 4;

const refOf = (key: string, id: string): string => `${key}\0${id}`;

export class DeletionClaims {
  private byClient = new Map<number, { list: Claim[]; sorted: Claim[] | null; maxLen: number }>();
  private all: Claim[] = [];
  /** How many claims each author holds. */
  private perKey = new Map<string, number>();
  /** Claims of updates the host has not accepted yet, by author and update id. */
  private pending = new Map<string, Claim[]>();
  /** Per client, merged sorted [from, to) ranges whose deleter is not known here. */
  private uncertain = new Map<number, Array<[number, number]>>();
  private order = 0;

  private readonly cap: number;
  constructor(cap = DELETION_CLAIMS_CAP) { this.cap = cap; }

  get size(): number { return this.all.length; }
  get uncertainRanges(): number { let n = 0; for (const l of this.uncertain.values()) n += l.length; return n; }

  /** Records a logged update's deletions as claims by `key` at `seq` (null: this replica's own, not yet accepted). */
  record(ds: Ranges, key: string, seq: number | null, id: string): void {
    const ref = refOf(key, id), made: Claim[] = [];
    for (const [client, items] of ds) {
      for (const { clock, len } of items) {
        if (!(len > 0)) continue;
        const c: Claim = { client, clock, len, key, seq: seq ?? Number.POSITIVE_INFINITY, order: this.order++, ref };
        made.push(c);
        this.all.push(c);
        let slot = this.byClient.get(client);
        if (!slot) { slot = { list: [], sorted: null, maxLen: 0 }; this.byClient.set(client, slot); }
        slot.list.push(c); slot.sorted = null; slot.maxLen = Math.max(slot.maxLen, len);
      }
    }
    if (!made.length) return;
    this.perKey.set(key, (this.perKey.get(key) ?? 0) + made.length);
    if (seq === null) this.pending.set(ref, [...(this.pending.get(ref) ?? []), ...made]);
    if ((this.perKey.get(key) ?? 0) > this.cap) this.evict(key);
    while (this.all.length > this.cap * DOCUMENT_CAP_FACTOR) {
      let most = key, n = 0;
      for (const [k, count] of this.perKey) if (count > n) { most = k; n = count; }
      this.evict(most);
    }
  }

  /** The host logged one of this replica's updates at `seq`: its claims take that place in the order. */
  accept(id: string, key: string, seq: number): void {
    const ref = refOf(key, id), list = this.pending.get(ref);
    if (!list) return;
    for (const c of list) c.seq = seq;
    this.pending.delete(ref);
    for (const c of list) { const slot = this.byClient.get(c.client); if (slot) slot.sorted = null; }
  }

  /** One of this replica's updates left without being logged by the host (refused, or nothing new): its claims go. */
  drop(id: string, key: string): void {
    const ref = refOf(key, id), list = this.pending.get(ref);
    if (!list) return;
    this.pending.delete(ref);
    this.forget(new Set(list));
  }

  private forget(gone: Set<Claim>): void {
    this.all = this.all.filter((c) => !gone.has(c));
    for (const c of gone) { const n = (this.perKey.get(c.key) ?? 0) - 1; if (n > 0) this.perKey.set(c.key, n); else this.perKey.delete(c.key); }
    const clients = new Set([...gone].map((c) => c.client));
    for (const client of clients) {
      const slot = this.byClient.get(client)!;
      slot.list = slot.list.filter((c) => !gone.has(c));
      slot.sorted = null;
      slot.maxLen = slot.list.reduce((m, c) => Math.max(m, c.len), 0);
      if (!slot.list.length) this.byClient.delete(client);
    }
  }

  /**
   * Past an author's cap: the oldest half of that author's claims go. Only the text a dropped claim decided becomes
   * uncertain, so another author's earlier deletion of overlapping text keeps its owner and its undo.
   */
  private evict(key: string): void {
    const mine = this.all.filter((c) => c.key === key);
    const gone = mine.slice(0, Math.max(1, mine.length - Math.floor(this.cap / 2)));
    const decided: Array<[number, number, number]> = [];
    for (const c of gone) {
      const slot = this.byClient.get(c.client)!;
      const sorted = (slot.sorted ??= [...slot.list].sort((a, b) => a.clock - b.clock));
      for (const [f, t] of owned(sorted, slot.maxLen, c.clock, c.clock + c.len, (w) => w === c)) decided.push([c.client, f, t]);
    }
    for (const [client, f, t] of decided) this.addUncertain(client, f, t);
    for (const c of gone) if (!Number.isFinite(c.seq)) this.pending.delete(c.ref);
    this.forget(new Set(gone));
  }

  private addUncertain(client: number, from: number, to: number): void {
    const list = this.uncertain.get(client) ?? [];
    list.push([from, to]);
    list.sort((a, b) => a[0] - b[0]);
    const merged: Array<[number, number]> = [];
    for (const r of list) {
      const last = merged[merged.length - 1];
      if (last && r[0] <= last[1]) last[1] = Math.max(last[1], r[1]); else merged.push([r[0], r[1]]);
    }
    this.uncertain.set(client, merged);
  }

  /**
   * Deletions learned from a host's snapshot rather than from the updates that made them: their deleters are unknown
   * here, except where a claim this replica saw in sequence order (at or below `knownUpTo`) already decides it.
   */
  markLearned(ds: Ranges, knownUpTo: number): void {
    for (const [client, items] of ds) {
      const known = (this.byClient.get(client)?.list ?? []).filter((c) => c.seq <= knownUpTo).map((c): [number, number] => [c.clock, c.clock + c.len]);
      for (const { clock, len } of items) {
        if (!(len > 0)) continue;
        for (const [from, to] of subtract([[clock, clock + len]], known)) this.addUncertain(client, from, to);
      }
    }
  }

  /** The parts of `ds` that `key` deleted first, leaving out anything uncertain: what that author's undo may restore. */
  ownedBy(ds: Ranges, key: string): Ranges {
    const out: Ranges = new Map();
    for (const [client, items] of ds) {
      const slot = this.byClient.get(client);
      if (!slot) continue;
      const sorted = (slot.sorted ??= [...slot.list].sort((a, b) => a.clock - b.clock));
      const kept: Array<{ clock: number; len: number }> = [];
      for (const { clock, len } of items) {
        if (!(len > 0)) continue;
        for (const [a, b] of subtract([[clock, clock + len]], this.uncertain.get(client) ?? [])) {
          for (const [x, y] of owned(sorted, slot.maxLen, a, b, (c) => c.key === key)) {
            const last = kept[kept.length - 1];
            if (last && last.clock + last.len === x) last.len += y - x; else kept.push({ clock: x, len: y - x });
          }
        }
      }
      if (kept.length) out.set(client, kept);
    }
    return out;
  }

  clear(): void {
    this.byClient.clear(); this.all = []; this.perKey.clear(); this.pending.clear(); this.uncertain.clear();
  }
}

/** `ranges` less every range in `cut` (both as [from, to)). */
function subtract(ranges: Array<[number, number]>, cut: Array<[number, number]>): Array<[number, number]> {
  let pieces = ranges;
  for (const [cf, ct] of cut) {
    pieces = pieces.flatMap(([f, t]): Array<[number, number]> => (ct <= f || cf >= t) ? [[f, t]] : ([[f, Math.max(f, cf)], [Math.min(t, ct), t]] as Array<[number, number]>).filter(([x, y]) => y > x));
    if (!pieces.length) break;
  }
  return pieces;
}

/**
 * The sub-ranges of [a, b) where the winning claim (lowest sequence, then earliest recorded) is one `mine` accepts (an
 * author's claims, or one claim). A sweep over the claims that overlap, with the winners kept in a heap, so many small
 * claims inside one long one stay cheap.
 */
function owned(sorted: Claim[], maxLen: number, a: number, b: number, mine: (c: Claim) => boolean): Array<[number, number]> {
  // The claims starting before b, scanning back only as far as the longest claim could reach.
  let hi = sorted.length;
  { let lo = 0; while (lo < hi) { const mid = (lo + hi) >>> 1; if (sorted[mid]!.clock < b) lo = mid + 1; else hi = mid; } }
  const over: Claim[] = [];
  for (let i = hi - 1; i >= 0; i--) {
    const c = sorted[i]!;
    if (c.clock + maxLen <= a) break;
    if (c.clock + c.len > a) over.push(c);
  }
  if (!over.length) return [];
  const events: Array<{ at: number; c: Claim; start: boolean }> = [];
  for (const c of over) { events.push({ at: Math.max(a, c.clock), c, start: true }); events.push({ at: Math.min(b, c.clock + c.len), c, start: false }); }
  events.sort((x, y) => x.at - y.at || (x.start === y.start ? 0 : x.start ? 1 : -1));
  const better = (x: Claim, y: Claim): boolean => x.seq < y.seq || (x.seq === y.seq && x.order < y.order);
  const heap: Claim[] = [], ended = new Set<Claim>();
  const push = (c: Claim): void => {
    heap.push(c);
    for (let i = heap.length - 1; i > 0;) { const p = (i - 1) >> 1; if (!better(heap[i]!, heap[p]!)) break; [heap[i], heap[p]] = [heap[p]!, heap[i]!]; i = p; }
  };
  const pop = (): void => {
    const last = heap.pop()!;
    if (!heap.length) return;
    heap[0] = last;
    for (let i = 0; ;) {
      const l = 2 * i + 1, r = l + 1;
      let m = i;
      if (l < heap.length && better(heap[l]!, heap[m]!)) m = l;
      if (r < heap.length && better(heap[r]!, heap[m]!)) m = r;
      if (m === i) break;
      [heap[i], heap[m]] = [heap[m]!, heap[i]!]; i = m;
    }
  };
  const result: Array<[number, number]> = [];
  let at = a;
  for (const e of events) {
    while (heap.length && ended.has(heap[0]!)) pop();
    if (e.at > at && heap.length && mine(heap[0]!)) {
      const last = result[result.length - 1];
      if (last && last[1] === at) last[1] = e.at; else result.push([at, e.at]);
    }
    at = Math.max(at, e.at);
    if (e.start) push(e.c); else ended.add(e.c);
  }
  return result;
}
