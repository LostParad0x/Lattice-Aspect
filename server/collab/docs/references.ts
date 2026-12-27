import * as Y from 'yjs';
import type { UpdateShape } from './updates.js';

/**
 * Where an update's new text would go, checked against the document before anything is applied (third fix pass).
 *
 * Yjs places a new item after its origin (the character that was to its left when it was typed) and before its right
 * origin (the character that was to its right). Both are ids a peer writes freely. Three things about them are checked
 * here, because each, if wrong, makes replicas hold different text for good:
 *
 * 1. A copy of text this replica already holds must say exactly what it held: same origin, right origin and characters
 *    (a character whose content was garbage-collected compares by length only). Yjs skips a held struct but still looks
 *    up its origin and splits existing text there, and a later replay of the log would not skip it the same way.
 * 2. The right origin must lie to the right of the origin. Yjs scans from the origin towards the right origin; if it is
 *    not there the scan runs to the end and where the item lands depends on what else arrived first, so a host and a
 *    replica built from its snapshot disagree. When both are already held, their order in the document decides. When
 *    either is new in the same update, the pair must be one an honest writer makes in one transaction: the right origin
 *    is a new character whose own origin is this origin, or the origin is a new character whose own right origin is this
 *    right origin. Nothing else can be established without running Yjs's conflict resolution, so nothing else is taken.
 * 3. (Updates not yet accepted only) No reference and no deletion boundary may cut a character: an origin on the high
 *    half of a surrogate pair, a right origin or a deletion start on the low half, a deletion end on the high half. Yjs
 *    would split the pair and write U+FFFD in both halves. Only content still held as text can be checked, so an update
 *    the host already accepted is not judged on it again (a replica may hold that text garbage-collected, or not).
 *
 * A struct's identity (client and clock) fixes all its fields: any disagreement is hostile or corrupt, never honest.
 */

type Store = Y.Doc['store'];
type Ref = Y.ID | null;

export type ReferenceProblem = { code: 'conflicting-copy' | 'bad-reference' | 'cuts-character'; detail: string };

/** One run of new characters an update would add: what Yjs integrates as one item (a partly held struct's new part). */
export interface NewRun { client: number; from: number; to: number; origin: Ref; right: Ref; str: string | null }

const sameId = (a: Ref, b: Ref): boolean => a === b || (a !== null && b !== null && a.client === b.client && a.clock === b.clock);
const isHigh = (c: number): boolean => c >= 0xd800 && c <= 0xdbff;
const isLow = (c: number): boolean => c >= 0xdc00 && c <= 0xdfff;
const show = (id: Ref): string => (id ? `${id.client}:${id.clock}` : 'none');

/** The held struct that holds a clock, or null. */
function heldAt(store: Store, client: number, clock: number): Y.Item | Y.GC | null {
  const structs = store.clients.get(client);
  if (!structs || !structs.length) return null;
  const last = structs[structs.length - 1]!;
  if (clock >= last.id.clock + last.length || clock < 0) return null;
  return structs[Y.findIndexSS(structs, clock)] as Y.Item | Y.GC;
}

/** The new runs of an update, given the replica's state: the parts of its items that are not held yet. */
export function newRuns(shape: UpdateShape, sv: Map<number, number>): NewRun[] {
  const runs: NewRun[] = [];
  for (const s of shape.structs) {
    if (!(s instanceof Y.Item)) continue;
    const { client, clock } = s.id, end = clock + s.length, have = sv.get(client) ?? 0;
    if (end <= have) continue;
    const from = Math.max(clock, have);
    const str = s.content instanceof Y.ContentString ? s.content.str.slice(from - clock) : null;
    // Yjs integrates the new part of a partly held struct after the writer's previous character.
    runs.push({ client, from, to: end, origin: from > clock ? Y.createID(client, from - 1) : s.origin, right: s.rightOrigin, str });
  }
  return runs;
}

/** 1: every held character an update repeats must repeat it exactly. */
export function checkCopies(store: Store, shape: UpdateShape, sv: Map<number, number>): ReferenceProblem | null {
  for (const s of shape.structs) {
    if (!(s instanceof Y.Item)) continue;
    const { client, clock } = s.id, have = sv.get(client) ?? 0, end = Math.min(clock + s.length, have);
    if (end <= clock) continue;
    const structs = store.clients.get(client)!;
    for (let i = Y.findIndexSS(structs, clock), x = clock; x < end; i++) {
      const h = structs[i]!;
      const y = Math.min(end, h.id.clock + h.length);
      const bad = (what: string): ReferenceProblem => ({ code: 'conflicting-copy', detail: `The update repeats text this replica holds at ${client}:${x} with another ${what}.` });
      if (!(h instanceof Y.Item)) return bad('kind of struct');
      // The origin of the first character of a struct is its own; every later character's is the character before it.
      const inOrigin = x === clock ? s.origin : Y.createID(client, x - 1);
      const heldOrigin = x === h.id.clock ? h.origin : Y.createID(client, x - 1);
      if (!sameId(inOrigin, heldOrigin)) return bad('origin');
      if (!sameId(s.rightOrigin, h.rightOrigin)) return bad('right origin');
      if (s.content instanceof Y.ContentString && h.content instanceof Y.ContentString) {
        if (s.content.str.slice(x - clock, y - clock) !== h.content.str.slice(x - h.id.clock, y - h.id.clock)) return bad('text');
      }
      x = y;
    }
  }
  return null;
}

/**
 * The order of items in the document, built at most once per check and only when a short walk does not settle it:
 * honest references are neighbours or nearly, so most checks never build it.
 */
class Order {
  private index: Map<Y.Item, number> | null = null;
  private readonly text: Y.Text;
  // a plain field, not a parameter property: the engine run from source strips types and refuses those (package T2)
  constructor(text: Y.Text) { this.text = text; }
  /** Whether item `a` lies strictly before item `b`. */
  before(a: Y.Item, b: Y.Item): boolean {
    if (a === b) return false;
    let x = a.right;
    for (let steps = 0; x && steps < 64; steps++, x = x.right) if (x === b) return true;
    if (!x) return false;
    if (!this.index) {
      this.index = new Map();
      let n = 0;
      for (let item = this.text._start; item; item = item.right) this.index.set(item, n++);
    }
    const ia = this.index.get(a), ib = this.index.get(b);
    return ia !== undefined && ib !== undefined && ia < ib;
  }
}

/**
 * 2 and 3: the references of an update's new runs, and (with `cuts`) its deletion boundaries. Run after
 * `analyseDependencies` said the update is ready, so every reference is held or inside the update.
 */
export function checkReferences(doc: Y.Doc, text: Y.Text, shape: UpdateShape, sv: Map<number, number>, runs: NewRun[], opts: { cuts: boolean; pairStarts?: Map<number, Set<number>> }): ReferenceProblem | null {
  const store = doc.store;
  const byClient = new Map<number, NewRun[]>();
  for (const r of runs) { const list = byClient.get(r.client) ?? []; list.push(r); byClient.set(r.client, list); }
  const runAt = (id: Y.ID): NewRun | null => {
    if (id.clock < (sv.get(id.client) ?? 0)) return null;
    for (const r of byClient.get(id.client) ?? []) if (id.clock >= r.from && id.clock < r.to) return r;
    return null;
  };
  /**
   * The character code at an id, where it is still known as text; for text Yjs has collected, only whether it was a
   * surrogate half (from the record the session takes before collection); -1 when not known.
   */
  const code = (id: Y.ID): number => {
    const r = runAt(id);
    if (r) return r.str === null ? -1 : r.str.charCodeAt(id.clock - r.from);
    const h = heldAt(store, id.client, id.clock);
    if (h instanceof Y.Item && h.content instanceof Y.ContentString) return h.content.str.charCodeAt(id.clock - h.id.clock);
    const starts = opts.pairStarts?.get(id.client);
    return starts?.has(id.clock) ? 0xd800 : starts?.has(id.clock - 1) ? 0xdc00 : -1;
  };
  const order = new Order(text);
  for (const n of runs) {
    const { origin: o, right: r } = n;
    if (opts.cuts) {
      if (o && isHigh(code(o))) return { code: 'cuts-character', detail: `An item's origin ${show(o)} is the first half of a surrogate pair; attaching after it would cut the character.` };
      if (r && isLow(code(r))) return { code: 'cuts-character', detail: `An item's right origin ${show(r)} is the second half of a surrogate pair; attaching before it would cut the character.` };
    }
    if (!o || !r) continue;
    if (sameId(o, r)) return { code: 'bad-reference', detail: `An item names ${show(o)} as both its origin and its right origin.` };
    const ro = runAt(o), rr = runAt(r);
    if (!ro && !rr) {
      const io = heldAt(store, o.client, o.clock), ir = heldAt(store, r.client, r.clock);
      if (!(io instanceof Y.Item) || !(ir instanceof Y.Item)) return { code: 'bad-reference', detail: 'An item refers to text that is not in the document.' };
      const ok = io === ir ? o.clock < r.clock : order.before(io, ir);
      if (!ok) return { code: 'bad-reference', detail: `An item's right origin ${show(r)} is not to the right of its origin ${show(o)}.` };
      continue;
    }
    // One of them is new in this update: only the pairs a writer makes in one transaction are taken.
    const rightAfterOrigin = rr !== null && sameId(r.clock === rr.from ? rr.origin : Y.createID(r.client, r.clock - 1), o);
    const originBeforeRight = ro !== null && sameId(ro.right, r);
    if (!rightAfterOrigin && !originBeforeRight) return { code: 'bad-reference', detail: `An item's origin ${show(o)} and right origin ${show(r)} are not neighbours any writer could have seen.` };
  }
  if (opts.cuts) {
    for (const [client, items] of shape.ds) {
      for (const { clock, len } of items) {
        if (!(len > 0)) continue;
        if (isLow(code(Y.createID(client, clock))) || isHigh(code(Y.createID(client, clock + len - 1)))) {
          return { code: 'cuts-character', detail: `A deletion at ${client}:${clock} starts or ends inside a surrogate pair; it would cut the character.` };
        }
      }
    }
  }
  return null;
}

/**
 * Per writer, the project sequence at which each run of its clocks was accepted (the host's view; epoch start and
 * snapshots count as their own sequence). A writer's clocks are accepted in order, so the sequence never falls as the
 * clock rises, and a lookup is a binary search.
 */
export class SeqIndex {
  private byClient = new Map<number, { froms: number[]; seqs: number[] }>();
  clear(): void { this.byClient.clear(); }
  record(client: number, from: number, seq: number): void {
    let e = this.byClient.get(client);
    if (!e) { e = { froms: [], seqs: [] }; this.byClient.set(client, e); }
    const last = e.froms.length - 1;
    if (last >= 0 && e.froms[last]! >= from) { if (e.froms[last] === from) e.seqs[last] = Math.min(e.seqs[last]!, seq); return; }
    if (last >= 0 && e.seqs[last] === seq) return;
    e.froms.push(from); e.seqs.push(seq);
  }
  /** The sequence a clock was accepted at; 0 (the oldest) when it is not recorded. */
  at(client: number, clock: number): number {
    const e = this.byClient.get(client);
    if (!e) return 0;
    let lo = 0, hi = e.froms.length - 1, found = -1;
    while (lo <= hi) { const mid = (lo + hi) >>> 1; if (e.froms[mid]! <= clock) { found = mid; lo = mid + 1; } else hi = mid - 1; }
    return found < 0 ? 0 : e.seqs[found]!;
  }
  /** The first clock of a writer accepted at or after a sequence (Infinity when none was). */
  firstClockAtLeast(client: number, seq: number): number {
    const e = this.byClient.get(client);
    if (!e) return 0;
    let lo = 0, hi = e.seqs.length - 1, found = -1;
    while (lo <= hi) { const mid = (lo + hi) >>> 1; if (e.seqs[mid]! >= seq) { found = mid; hi = mid - 1; } else lo = mid + 1; }
    return found < 0 ? Infinity : e.froms[found]!;
  }
}

/**
 * 4 (on the host, updates not yet accepted): nothing between an item's origin and right origin may be text its writer had
 * certainly seen. An honest writer typed between two neighbours, so whatever lies between them on the host arrived
 * without its writer knowing (concurrent work). What a writer had certainly seen is the causal past of what it refers
 * to: its origin, right origin and its own earlier characters, and everything those were written after (their own
 * references and their writers' earlier characters), which Yjs makes a state vector. An item with such text in between
 * fits no history any writer could have had, and Yjs places it differently depending on what else arrived first, so a
 * replica that integrated its own unsent work first would disagree with the host for good.
 *
 * Cheap in the common case: an honest keystroke has nothing in between; concurrent work in between is newer than every
 * reference and is skipped by its sequence; only text older than a reference is checked against the causal past, which
 * is walked from the references and only through text accepted at or after the oldest such sequence.
 */
export function checkGaps(doc: Y.Doc, text: Y.Text, runs: NewRun[], sv: Map<number, number>, index: SeqIndex): ReferenceProblem | null {
  const store = doc.store, held = (id: Y.ID): boolean => id.clock < (sv.get(id.client) ?? 0);
  const byClient = new Map<number, NewRun[]>();
  for (const r of runs) { const list = byClient.get(r.client) ?? []; list.push(r); byClient.set(r.client, list); }
  const runAt = (client: number, clock: number): NewRun | null => (byClient.get(client) ?? []).find((r) => clock >= r.from && clock < r.to) ?? null;
  /** The held ids an item's causal past starts from: its references, and its own previous character, followed into the update. */
  const roots = (n: NewRun): Y.ID[] => {
    const out: Y.ID[] = [], seen = new Set<NewRun>();
    const visit = (r: NewRun): void => {
      if (seen.has(r)) return;
      seen.add(r);
      for (const id of [r.origin, r.right, r.from > 0 ? Y.createID(r.client, r.from - 1) : null]) {
        if (!id) continue;
        if (held(id)) out.push(id);
        else { const m = runAt(id.client, id.clock); if (m) visit(m); }
      }
    };
    visit(n);
    return out;
  };
  for (const n of runs) {
    const { origin: o, right: r } = n;
    if (!o || !r || !held(o) || !held(r)) continue;
    const io = heldAt(store, o.client, o.clock), ir = heldAt(store, r.client, r.clock);
    if (!(io instanceof Y.Item) || !(ir instanceof Y.Item)) continue;
    // The text strictly between the two references, as runs of one writer's clocks.
    const gap: Array<{ client: number; from: number; to: number }> = [];
    if (io === ir) { if (r.clock > o.clock + 1) gap.push({ client: o.client, from: o.clock + 1, to: r.clock }); }
    else {
      if (o.clock + 1 < io.id.clock + io.length) gap.push({ client: io.id.client, from: o.clock + 1, to: io.id.clock + io.length });
      let x = io.right;
      for (; x && x !== ir; x = x.right) gap.push({ client: x.id.client, from: x.id.clock, to: x.id.clock + x.length });
      if (!x) return { code: 'bad-reference', detail: `An item's right origin ${show(r)} is not to the right of its origin ${show(o)}.` };
      if (r.clock > ir.id.clock) gap.push({ client: ir.id.client, from: ir.id.clock, to: r.clock });
    }
    if (!gap.length) continue;
    const starts = roots(n);
    const newest = Math.max(0, ...starts.map((id) => index.at(id.client, id.clock)));
    // Only text accepted no later than the newest reference can be in its causal past; the rest arrived concurrently.
    const suspects = gap.filter((g) => index.at(g.client, g.from) <= newest);
    if (!suspects.length) continue;
    const oldest = Math.min(...suspects.map((g) => index.at(g.client, g.from)));
    // The causal past as a state vector (inclusive clocks), walked through text accepted at or after `oldest` only: a
    // path to a suspect never passes through anything accepted before it.
    const past = new Map<number, number>(), done = new Map<number, number>(), dirty = new Set<number>();
    const add = (id: Y.ID | null): void => { if (id && (past.get(id.client) ?? -1) < id.clock) { past.set(id.client, id.clock); dirty.add(id.client); } };
    for (const id of starts) add(id);
    while (dirty.size) {
      const [client] = dirty;
      dirty.delete(client!);
      const structs = store.clients.get(client!);
      if (!structs) continue;
      const upTo = past.get(client!)!;
      const from = Math.max((done.get(client!) ?? -1) + 1, index.firstClockAtLeast(client!, oldest));
      done.set(client!, upTo);
      if (from > upTo) continue;
      for (let i = Y.findIndexSS(structs, from); i < structs.length && structs[i]!.id.clock <= upTo; i++) {
        const s = structs[i]!;
        if (s instanceof Y.Item) { add(s.origin); add(s.rightOrigin); }
      }
    }
    for (const g of suspects) {
      if ((past.get(g.client) ?? -1) >= g.from) return { code: 'bad-reference', detail: `Text its writer had already seen (${g.client}:${g.from}) lies between an item's origin ${show(o)} and right origin ${show(r)}.` };
    }
  }
  return null;
}

/**
 * After applying, on the host: no new item has its writer's own earlier text of the same update between its origin and
 * right origin (the pre-check above sees only text that was already there). The last guard for updates with several
 * runs; a failure rebuilds the document and refuses the update.
 */
export function ownTextInGaps(doc: Y.Doc, runs: NewRun[]): string | null {
  const store = doc.store;
  for (const n of runs) {
    const { origin: o, right: r } = n;
    if (!o || !r || !runs.some((m) => m.client === n.client && m.from < n.from)) continue;
    const io = heldAt(store, o.client, o.clock), ir = heldAt(store, r.client, r.clock);
    if (!(io instanceof Y.Item) || !(ir instanceof Y.Item)) return 'An applied item\'s references are missing from the document.';
    const mine = (client: number, from: number, to: number): boolean => client === n.client && runs.some((m) => m.client === n.client && m.from < n.from && m.from < to && m.to > from);
    if (io === ir) { if (mine(o.client, o.clock + 1, r.clock)) return `The item at ${n.client}:${n.from} skips its writer's own earlier text.`; continue; }
    if (mine(io.id.client, o.clock + 1, io.id.clock + io.length)) return `The item at ${n.client}:${n.from} skips its writer's own earlier text.`;
    for (let x = io.right; x && x !== ir; x = x.right) if (mine(x.id.client, x.id.clock, x.id.clock + x.length)) return `The item at ${n.client}:${n.from} skips its writer's own earlier text.`;
    if (mine(ir.id.client, ir.id.clock, r.clock)) return `The item at ${n.client}:${n.from} skips its writer's own earlier text.`;
  }
  return null;
}

/**
 * After applying: every new run lies before its right origin. The checks above make this certain; it is the last guard,
 * and a failure means the document is rebuilt from the log (the update is refused and its sender struck).
 */
export function orderHolds(doc: Y.Doc, text: Y.Text, runs: NewRun[]): string | null {
  const store = doc.store, order = new Order(text);
  for (const n of runs) {
    if (!n.right) continue;
    const last = heldAt(store, n.client, n.to - 1), right = heldAt(store, n.right.client, n.right.clock);
    if (!(last instanceof Y.Item) || !(right instanceof Y.Item)) return 'An applied item is missing from the document.';
    if (!order.before(last, right)) return `The item at ${n.client}:${n.from} landed after its right origin ${show(n.right)}.`;
  }
  return null;
}

/** For a whole state (a snapshot, a join): every item lies after its origin and before its right origin. */
export function wholeOrderHolds(doc: Y.Doc, text: Y.Text): string | null {
  const index = new Map<Y.Item, number>();
  let n = 0;
  for (let item = text._start; item; item = item.right) index.set(item, n++);
  for (const [item, at] of index) {
    if (item.origin) {
      const o = heldAt(doc.store, item.origin.client, item.origin.clock);
      if (!(o instanceof Y.Item) || !((index.get(o) ?? Infinity) < at)) return `The item at ${show(item.id)} lies before its origin ${show(item.origin)}.`;
    }
    if (item.rightOrigin) {
      const r = heldAt(doc.store, item.rightOrigin.client, item.rightOrigin.clock);
      if (!(r instanceof Y.Item) || !((index.get(r) ?? -1) > at)) return `The item at ${show(item.id)} lies after its right origin ${show(item.rightOrigin)}.`;
    }
  }
  return null;
}
