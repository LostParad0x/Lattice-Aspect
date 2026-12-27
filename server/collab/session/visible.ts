import { createHash } from 'node:crypto';
import type { Capability } from '../../../shared/collab/access.js';
import type { LogEvent } from '../../../shared/collab/protocol.js';
import { canonicalBytes } from '../core/bytes.js';
import type { RecipientView } from '../core/projection.js';

/**
 * Which events a member may be sent, found without reading anyone else's (package 2C, second fix pass, 2026-11-22), and
 * where in their own stream each of those events sits (third fix pass).
 *
 * The core decides what a member may have from their scopes now: an event goes to someone who holds its scope (and, with
 * an audience, has that capability there), and a `withdrawn` note goes to someone who holds the scope a resource left.
 * A few command types also have a projection hook that drops the event for some of those holders: the core's grants and
 * session ends are shown only to someone who holds one of the scopes they name (`coreGate`). So the host keeps, for each
 * scope, the sequences of its events in lists: events with no audience, events with each audience, events that took a
 * resource out of it, and events a hook gates on another scope. A member's catch-up reads the lists their view selects,
 * merges them in order and reads only those events from the store; the core's projection still decides every one.
 *
 * Every list a member's view selects holds only events that member is sent, so the position of an event in one of their
 * lists (its ordinal) is a function of what that member was sent and nothing else: a cursor names a member's place by
 * a list and an ordinal (`Anchor`), never by the log's global sequence (third fix pass). The global sequence stays
 * inside the host, where the index turns an anchor back into a place in the log.
 *
 * Nothing needs rebuilding when access changes: a member's lists are chosen from their view at the moment. The index
 * costs a number or two per event in memory, is built once when the host opens and grows with each event appended.
 */

const NO_AUDIENCE = 'v', AUDIENCE = 'a', WITHDRAWN = 'w', GATED = 'g';

/** The scopes a command type's projection hook looks at: the event reaches a holder of its scope only if they hold one of these. */
export type GateOf = (event: LogEvent) => readonly string[] | null;

const stringList = (value: unknown): string[] => (Array.isArray(value) ? value.filter((s): s is string => typeof s === 'string') : []);

/**
 * The core's projection hooks (server/collab/core/commands.ts, `project` on `grant.set`, `grant.revoke` and
 * `session.end`), as the scopes each gates its event on: a recipient who holds none of them is sent nothing. A
 * `grant.revoke` without its scopes is never shown to anyone, so it gates on none. Any other type is not gated. A test
 * (`fixes3.test.ts`) fails when the core gains a hook this table does not know, so the index never lists an event a
 * member will not be sent without someone noticing.
 */
export function coreGate(event: LogEvent): string[] | null {
  const payload = (event.payload ?? {}) as Record<string, unknown>;
  switch (event.type) {
    case 'grant.set': return stringList(payload.scopes);
    case 'grant.revoke': return stringList(payload.scopes);
    case 'session.end': return [...new Set((Array.isArray(payload.grants) ? payload.grants : []).flatMap((g) => stringList((g as { scopes?: unknown } | null)?.scopes)))];
    default: return null;
  }
}

/** The command types `coreGate` knows, for the test that compares them with the core's hooks. */
export const CORE_GATED_TYPES: readonly string[] = ['grant.set', 'grant.revoke', 'session.end'];

/** Where a member's stream stands: an event of theirs, by the list it is in for them and its position there. */
export interface Anchor {
  key: string;
  ordinal: number;
  seq: number;
}

/** The first position in an ascending list holding a value above `after`. */
function above(list: readonly number[], after: number): number {
  let lo = 0, hi = list.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (list[mid]! <= after) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

/** A short, fixed-length name for a list, so a cursor can carry it whatever the scope ids' lengths. */
const listId = (key: string): string => createHash('sha256').update(key).digest().subarray(0, 16).toString('base64url');

/**
 * A check value for one event that is the same in every run of the same visible history: built from what the event
 * says (its command key, type, target, revision, scope and time), never from its sequence or the hash chain, which count
 * events the member never saw.
 */
export function eventTag(event: LogEvent): string {
  const body = canonicalBytes({ c: event.commandKey, y: event.type, t: event.target, r: event.revision, s: event.scopeId, i: event.issuedAt });
  return createHash('sha256').update(body).digest().subarray(0, 16).toString('base64url');
}

export class VisibleIndex {
  private readonly lists = new Map<string, number[]>();
  /** Each list's short name, for cursors. */
  private readonly ids = new Map<string, string>();
  /** The audiences events in each scope used, so a recipient reads only the audience lists it may. */
  private readonly audiences = new Map<string, Set<string>>();
  /** For each scope a hook gates on: the scope and audience of the events gated on it (`<scope>\n<audience>`). */
  private readonly gated = new Map<string, Set<string>>();
  private readonly gateOf: GateOf;
  /** Every event after `from` and up to `to` is in the index. */
  readonly from: number;
  private last: number;
  /** An event arrived out of order (never expected): catch-ups then fall back to a snapshot, which is always right. */
  private gap = false;

  constructor(from: number, gateOf: GateOf = coreGate) {
    this.from = from;
    this.last = from;
    this.gateOf = gateOf;
  }

  get to(): number { return this.last; }
  get broken(): boolean { return this.gap; }

  private push(key: string, seq: number): void {
    let list = this.lists.get(key);
    if (!list) { this.lists.set(key, (list = [])); this.ids.set(listId(key), key); }
    if (list[list.length - 1] !== seq) list.push(seq);
  }

  /** The lists an event goes in. */
  keysOf(event: LogEvent): string[] {
    const keys: string[] = [];
    const gate = this.gateOf(event);
    const aud = event.audience ?? '';
    if (gate) for (const scope of new Set(gate)) keys.push(`${GATED}\n${event.scopeId}\n${aud}\n${scope}`);
    else if (event.audience === null) keys.push(`${NO_AUDIENCE}\n${event.scopeId}`);
    else keys.push(`${AUDIENCE}\n${event.scopeId}\n${event.audience}`);
    if (event.withdrawFrom) keys.push(`${WITHDRAWN}\n${event.withdrawFrom}`);
    return keys;
  }

  /** Records an event appended to the log (in order); returns the lists it went in. */
  add(event: LogEvent): string[] {
    if (event.seq <= this.last) return [];
    if (event.seq !== this.last + 1) this.gap = true;
    this.last = event.seq;
    const keys = this.keysOf(event);
    for (const key of keys) this.push(key, event.seq);
    if (event.audience !== null) {
      let seen = this.audiences.get(event.scopeId);
      if (!seen) this.audiences.set(event.scopeId, (seen = new Set()));
      seen.add(event.audience);
    }
    const gate = this.gateOf(event);
    if (gate) {
      for (const scope of new Set(gate)) {
        let combos = this.gated.get(scope);
        if (!combos) this.gated.set(scope, (combos = new Set()));
        combos.add(`${event.scopeId}\n${event.audience ?? ''}`);
      }
    }
    return keys;
  }

  /** Whether one recipient's view selects a list: the same rule the core's projection applies to the events in it. */
  selects(view: RecipientView, key: string): boolean {
    if (!view.active) return false;
    const parts = key.split('\n');
    switch (parts[0]) {
      case NO_AUDIENCE: return view.held.has(parts[1]!);
      case WITHDRAWN: return view.held.has(parts[1]!);
      case AUDIENCE: return view.held.has(parts[1]!) && view.capsIn(parts[1]!).has(parts[2] as Capability);
      case GATED: return view.held.has(parts[1]!) && (parts[2] === '' || view.capsIn(parts[1]!).has(parts[2] as Capability)) && view.held.has(parts[3]!);
      default: return false;
    }
  }

  /** The lists one recipient's view reads, sorted: the scopes they hold now, the audiences they have there, the gates they pass. */
  keysFor(view: RecipientView): string[] {
    const keys: string[] = [];
    if (!view.active) return keys;
    for (const scope of view.held) {
      keys.push(`${NO_AUDIENCE}\n${scope}`, `${WITHDRAWN}\n${scope}`);
      for (const audience of this.audiences.get(scope) ?? []) if (view.capsIn(scope).has(audience as Capability)) keys.push(`${AUDIENCE}\n${scope}\n${audience}`);
      for (const combo of this.gated.get(scope) ?? []) {
        const key = `${GATED}\n${combo}\n${scope}`;
        if (this.selects(view, key)) keys.push(key);
      }
    }
    return keys.filter((k) => this.lists.has(k)).sort();
  }

  /** The list a recipient is sent this event through: the first (in sort order) of its lists their view selects. */
  primaryKey(view: RecipientView, keys: readonly string[]): string | null {
    let best: string | null = null;
    for (const key of keys) if ((best === null || key < best) && this.selects(view, key)) best = key;
    return best;
  }

  /** Where an event sits in a list (its ordinal), or -1. */
  ordinalOf(key: string, seq: number): number {
    const list = this.lists.get(key);
    if (!list) return -1;
    const at = above(list, seq - 1);
    return list[at] === seq ? at : -1;
  }

  /**
   * Up to `max` events after `after` from these lists, ascending and each once (an event can be in two lists: its scope
   * and the scope a resource left, or two scopes a grant names), each with its anchor in the first of its lists in sort
   * order. Each list gives at most `max`, so the work is bounded by what is asked for and by the number of lists the
   * recipient's own view selects, never by events in other scopes.
   */
  after(keys: readonly string[], after: number, max: number): Anchor[] {
    const picked: Anchor[] = [];
    for (const key of keys) {
      const list = this.lists.get(key);
      if (!list || list.length === 0 || list[list.length - 1]! <= after) continue;
      const at = above(list, after);
      for (let i = at; i < list.length && i < at + max; i++) picked.push({ key, ordinal: i, seq: list[i]! });
    }
    picked.sort((a, b) => a.seq - b.seq || (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
    const out: Anchor[] = [];
    for (const p of picked) {
      if (out.length >= max) break;
      if (out[out.length - 1]?.seq !== p.seq) out.push(p);
    }
    return out;
  }

  /** The newest event in these lists (the member's last event at the head), with its anchor; null when they hold none. */
  newest(keys: readonly string[]): Anchor | null {
    let best: Anchor | null = null;
    for (const key of keys) {
      const list = this.lists.get(key);
      if (!list || list.length === 0) continue;
      const seq = list[list.length - 1]!;
      if (!best || seq > best.seq || (seq === best.seq && key < best.key)) best = { key, ordinal: list.length - 1, seq };
    }
    return best;
  }

  /** A list's short name (what a cursor carries), and back. */
  idOf(key: string): string { return listId(key); }
  keyOf(id: string): string | null { return this.ids.get(id) ?? null; }

  /** The sequence at a list position, or null. */
  at(key: string, ordinal: number): number | null {
    const list = this.lists.get(key);
    return list && Number.isSafeInteger(ordinal) && ordinal >= 0 && ordinal < list.length ? list[ordinal]! : null;
  }
}
