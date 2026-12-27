import type { LogEvent } from '../../../shared/collab/protocol.js';
import { HOSTING_LIMITS, type WireStoredOutcome } from '../../../shared/collab/hosting.js';
import { canonicalBytes } from '../core/bytes.js';
import { dedupKeyOf, eventHash } from '../core/log.js';
import type { CollabLogStore, StoredOutcome } from '../core/store.js';

/**
 * Copying a project's log from one device to another (package 7A), for the standby feed and a planned move alike. What
 * crosses is the log itself: each event exactly as the host stored it (sequence, hash chain and all) with the outcome the
 * host stored for its command. The receiving side checks every link before it writes anything, and writes each event with
 * its outcome in one commit of its own `CollabLogStore`, so its copy is the host's log, never a projection of it.
 *
 * Only a device whose person may receive every event is ever sent this (the core's `standbyEligibility`, checked by the
 * host on every page): the global sequence and the chain hide nothing from someone who holds every scope.
 */

export interface Pair { event: LogEvent; outcome: WireStoredOutcome | null }
export interface Head { seq: number; hash: string | null }

/** The last event a store holds, without reading the whole log when the store can say. */
export function storeHead(store: CollabLogStore): Head {
  const s = store as CollabLogStore & { lastSeq?: () => number; eventCount?: number };
  let last = typeof s.lastSeq === 'function' ? s.lastSeq() : typeof s.eventCount === 'number' ? s.eventCount : -1;
  if (last < 0) {
    // a store that cannot say: read forward in pages (bounded by the log itself)
    last = 0;
    for (let page = store.readEvents(0, 500); page.length; page = store.readEvents(last, 500)) last = page[page.length - 1]!.seq;
  }
  if (last === 0) return { seq: 0, hash: null };
  const [e] = store.readEvents(last - 1, 1);
  return e ? { seq: e.seq, hash: e.hash } : { seq: 0, hash: null };
}

/** The event a store holds at `seq`, or null. */
export const eventAt = (store: CollabLogStore, seq: number): LogEvent | null => (seq >= 1 ? store.readEvents(seq - 1, 1)[0] ?? null : null);

/**
 * Events after `after` with their stored outcomes, at most `max` and about `bytes` of them. An event whose outcome the
 * host has compacted away (or that is not its key's newest) goes without one; the receiver keeps its own record of it.
 */
export function pairsAfter(store: CollabLogStore, after: number, max: number = HOSTING_LIMITS.pageEvents, bytes: number = HOSTING_LIMITS.pageBytes): { pairs: Pair[]; more: boolean } {
  const events = store.readEvents(after, max + 1);
  const pairs: Pair[] = [];
  let size = 0;
  for (const event of events.slice(0, max)) {
    const key = event.commandKey ? dedupKeyOf(event.commandKey) : null;
    const stored = key ? store.readOutcome(key) : null;
    const outcome = stored && stored.outcome.status === 'accepted' && stored.outcome.seq === event.seq ? stored : null;
    const pair: Pair = { event, outcome: outcome as WireStoredOutcome | null };
    size += canonicalBytes(pair).byteLength;
    if (pairs.length > 0 && size > bytes) return { pairs, more: true };
    pairs.push(pair);
  }
  return { pairs, more: events.length > pairs.length };
}

export type AppendResult = { ok: true; head: Head; appended: number } | { ok: false; code: 'gap' | 'broken' | 'other-project' | 'store-failed'; detail: string; head: Head };

/**
 * Appends pairs after `head`, each checked against the one before (sequence, previous hash, its own hash, the project),
 * each with its outcome in one commit. The first pair that does not follow stops it, with everything before it kept.
 * Pairs at or below the head that match what is held are skipped (a page sent twice), and one that differs is `broken`.
 */
export function appendPairs(store: CollabLogStore, head: Head, projectId: string | null, pairs: readonly Pair[]): AppendResult {
  let at = head, appended = 0;
  for (const { event, outcome } of pairs) {
    if (projectId !== null && event.projectId !== projectId) return { ok: false, code: 'other-project', detail: 'An event of another project was sent.', head: at };
    if (eventHash(event) !== event.hash) return { ok: false, code: 'broken', detail: `Event ${event.seq} does not match its own hash.`, head: at };
    if (event.seq <= at.seq) {
      if (eventAt(store, event.seq)?.hash !== event.hash) return { ok: false, code: 'broken', detail: `Event ${event.seq} differs from the one this device holds: the two histories are not the same.`, head: at };
      continue;
    }
    if (event.seq !== at.seq + 1) return { ok: false, code: 'gap', detail: `Expected event ${at.seq + 1}, got ${event.seq}.`, head: at };
    if (event.prevHash !== at.hash) return { ok: false, code: 'broken', detail: `Event ${event.seq} does not follow the event before it.`, head: at };
    try {
      store.commit({ outcome: outcomeFor(store, event, outcome), event });
    } catch (error) {
      return { ok: false, code: 'store-failed', detail: `This device could not store event ${event.seq} (${(error as Error).message}).`, head: at };
    }
    at = { seq: event.seq, hash: event.hash };
    appended++;
  }
  return { ok: true, head: at, appended };
}

/**
 * The outcome to store with a copied event: the host's own when it sent one that matches the event, otherwise one made
 * from the event (accepted, at its sequence). The key is the command's deduplication key unless that is already taken
 * here (an earlier event of a command id re-signed past the replay horizon), when the record is kept under a key no
 * lookup uses; its basis is 0, so the next compaction drops it as the host's would have.
 */
function outcomeFor(store: CollabLogStore, event: LogEvent, sent: WireStoredOutcome | null): StoredOutcome {
  const key = event.commandKey ? dedupKeyOf(event.commandKey) : `event@${event.seq}`;
  const matches = sent && sent.commandKey === key && sent.commandHash === event.commandHash && (sent.outcome as { status?: unknown; seq?: unknown }).status === 'accepted' && (sent.outcome as { seq?: unknown }).seq === event.seq;
  const free = !store.readOutcome(key);
  if (matches && free) return sent as unknown as StoredOutcome;
  return {
    commandKey: free ? key : `${key}@${event.seq}`, commandHash: event.commandHash ?? '0'.repeat(64), basisSeq: 0,
    outcome: { status: 'accepted', commandKey: key, seq: event.seq, eventHash: event.hash, target: { ...event.target }, revision: event.revision },
  };
}

/** Stores outcomes the receiver does not hold yet (rejections, mostly: accepted ones came with their events). */
export function takeOutcomes(store: CollabLogStore, outcomes: readonly WireStoredOutcome[]): number {
  let taken = 0;
  for (const o of outcomes) {
    if (store.readOutcome(o.commandKey)) continue;
    if ((o.outcome as { status?: unknown }).status !== 'rejected') continue;
    store.commit({ outcome: o as unknown as StoredOutcome, event: null });
    taken++;
  }
  return taken;
}
