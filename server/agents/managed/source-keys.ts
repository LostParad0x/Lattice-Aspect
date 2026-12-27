import type { ManagedEvent } from '../../../shared/unified.js';

/** What makes two events from a runtime the same report: flush() records one of each while the first is retained. */
export const sourceKey = (e: Pick<ManagedEvent, 'sessionId' | 'actionId' | 'sourceId' | 'kind'>): string => JSON.stringify([e.sessionId, e.actionId, e.sourceId, e.kind]);

/**
 * The keys of the retained events that carry a source id, kept in step with the retained list (package G, 2026-11-13).
 * flush() used to build them again over every retained event at each flush, up to 3,000 with a JSON.stringify each, ten
 * times a second while a turn streams. The journal appends at its end and trims at its start (managed-history.ts
 * retain()), so here what was trimmed is let go and what was appended is added, each key made once. Whether the list is
 * the one last seen with some taken from its start and some added at its end is checked by its events' seq numbers (a
 * number compared per retained event, no string made); any other list (a reload, a restored copy) is read again whole.
 * A seq names one event of the journal, so the same seq is the same report. has() answers exactly what a set built from
 * scratch over the same list would answer.
 */
export class SourceKeyIndex {
  private readonly counts = new Map<string, number>();
  /** Each indexed event's key by its seq, in ascending seq order (the order they were added in). */
  private readonly bySeq = new Map<number, string>();
  /** The list last seen. */
  private prev: readonly ManagedEvent[] = [];

  /** Brings the index in step with the retained list; returns it for has(). */
  sync(events: readonly ManagedEvent[]): this {
    const prev = this.prev, overlap = continued(prev, events);
    this.prev = events;
    if (overlap === undefined) {
      this.counts.clear(); this.bySeq.clear();
      for (const e of events) this.add(e);
      return this;
    }
    const first = events[0]!.seq;
    for (const [seq, key] of this.bySeq) {
      if (seq >= first) break;
      this.bySeq.delete(seq);
      const n = (this.counts.get(key) ?? 1) - 1;
      if (n > 0) this.counts.set(key, n); else this.counts.delete(key);
    }
    for (let i = overlap; i < events.length; i++) this.add(events[i]!);
    return this;
  }
  has(key: string): boolean { return this.counts.has(key); }
  /** For tests: every key held. */
  keys(): string[] { return [...this.counts.keys()]; }
  private add(e: ManagedEvent) {
    if (!e.sourceId) return;
    const key = sourceKey(e);
    this.bySeq.set(e.seq, key);
    this.counts.set(key, (this.counts.get(key) ?? 0) + 1);
  }
}

/**
 * How many events at the start of `events` are the end of `prev`, when `events` is `prev` with some taken from its start
 * and some added at its end (every event of `prev` from the first of `events` on starts `events`, in order); undefined
 * when it is not, or when the two have nothing in common.
 */
function continued(prev: readonly ManagedEvent[], events: readonly ManagedEvent[]): number | undefined {
  if (!prev.length || !events.length) return undefined;
  const q = indexOfSeq(prev, events[0]!.seq);
  if (q < 0) return undefined;
  const overlap = prev.length - q;
  if (overlap > events.length) return undefined;
  for (let i = 0; i < overlap; i++) if (events[i]!.seq !== prev[q + i]!.seq) return undefined;
  return overlap;
}
/** Where the event of this seq is in a list ascending by seq (a binary search); -1 when it is not there. */
function indexOfSeq(events: readonly ManagedEvent[], seq: number): number {
  let lo = 0, hi = events.length - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1, at = events[mid]!.seq;
    if (at === seq) return mid;
    if (at < seq) lo = mid + 1; else hi = mid - 1;
  }
  return -1;
}
