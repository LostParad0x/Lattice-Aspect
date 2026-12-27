import * as Y from 'yjs';
import type { DocumentRecord } from '../../../shared/collab/documents.js';
import { heldAsLf, isWellFormed } from './text.js';

/**
 * What an incoming Yjs update may contain, checked before it touches a document. A Yjs update carries client ids and
 * clocks, which are document mechanics a peer chooses freely; they are never taken as identity (BRIEF 7.1). What is
 * checked here is that they agree with the identity the authenticated envelope gave:
 *
 * - every struct an update creates is under a client id the record gave to the authenticated sender (or is the epoch's
 *   starting text, which every replica already holds), so one member cannot write as another;
 * - the content is plain text in the document's one text type, nothing else (no formatting, embeds, maps, nested types
 *   or sub-documents a text editor cannot show);
 * - everything the update builds on is already present, so it applies whole, in its own transaction, under its own
 *   author. Yjs would otherwise park it and integrate it later inside someone else's transaction, crediting that
 *   person with it (and letting their undo remove it).
 *
 * Deletions name other writers' text, as editing does; they are credited to the authenticated sender.
 */

export const TEXT_NAME = 'text';

/** The largest update accepted in one piece: the live-edit size bound with room for Yjs's own encoding. */
export const MAX_UPDATE_BYTES = 12 * 1024 * 1024;

export interface UpdateShape {
  /** Per client, the clock range of the structs this update carries: `[from, to)`. */
  ranges: Map<number, [number, number]>;
  /** Client ids whose structs are in the update. */
  clients: Set<number>;
  structs: Array<Y.Item | Y.GC | Y.Skip>;
  ds: Map<number, Array<{ clock: number; len: number }>>;
}

export type Inspection = { ok: true; shape: UpdateShape } | { ok: false; detail: string };

let inspections = 0;
/** How many updates have been decoded by `inspectUpdate` in this process: lets a test see that nothing is decoded twice. */
export const inspectCount = (): number => inspections;

/** Decodes an update's structure without applying it. A malformed update is refused, never half-read. */
export function inspectUpdate(update: Uint8Array): Inspection {
  inspections++;
  if (update.byteLength > MAX_UPDATE_BYTES) return { ok: false, detail: `The update is larger than ${MAX_UPDATE_BYTES} bytes.` };
  let decoded: ReturnType<typeof Y.decodeUpdate>;
  try { decoded = Y.decodeUpdate(update); } catch { return { ok: false, detail: 'The update could not be decoded.' }; }
  const ranges = new Map<number, [number, number]>();
  for (const s of decoded.structs) {
    const r = ranges.get(s.id.client);
    if (!r) ranges.set(s.id.client, [s.id.clock, s.id.clock + s.length]);
    else { r[0] = Math.min(r[0], s.id.clock); r[1] = Math.max(r[1], s.id.clock + s.length); }
  }
  return { ok: true, shape: { ranges, clients: new Set(ranges.keys()), structs: decoded.structs, ds: decoded.ds.clients } };
}

export type ContentCheck = { ok: true } | { ok: false; code: 'client-id' | 'unsupported-content' | 'malformed'; detail: string };

/**
 * The highest clock any struct or deletion may reach. Yjs clocks are counts of characters written by one writer; no
 * document gets near 2^32, and clocks near 2^53 break Yjs's own arithmetic (a probe made it throw mid-apply).
 */
export const MAX_CLOCK = 2 ** 32;

/**
 * Whether the structs belong to the sender and are plain text. `owned` is the set of client ids the record gave the
 * sender; `anyAssigned` allows every assigned id (for a host's snapshot, which holds everyone's text).
 *
 * Refused as malformed: a Skip struct (a gap inside the update, which Yjs would park unseen and release later inside
 * someone else's transaction), a garbage-collected struct, a struct or deletion past MAX_CLOCK, and one client's structs
 * that do not run on without a gap. Refused as unsupported content: anything but plain text in the one text type, a lone surrogate, and in a
 * document held as LF text, a CR.
 *
 * `lineEnds: false` leaves out the CR rule, the one rule here that depends on something the record can change later
 * (its format). An update the host already accepted is judged only on identity and integrity, never under a format
 * adopted after it was accepted, or a replica would refuse it forever and never catch up.
 */
export function checkContent(shape: UpdateShape, record: DocumentRecord, owned: Set<number> | 'any-assigned', opts: { lineEnds?: boolean } = {}): ContentCheck {
  const assigned = owned === 'any-assigned' ? new Set(record.clients.map((c) => c.clientId)) : owned;
  const noCR = opts.lineEnds !== false && heldAsLf(record.format);
  const next = new Map<number, number>();
  for (const [client, items] of shape.ds) for (const { clock, len } of items) if (clock + len > MAX_CLOCK) return { ok: false, code: 'malformed', detail: `The update deletes past clock 2^32 for client ${client}.` };
  for (const s of shape.structs) {
    const { client, clock } = s.id;
    if (s instanceof Y.Skip) return { ok: false, code: 'malformed', detail: 'The update has a gap inside it.' };
    // A garbage-collected struct takes clocks without a place in the text; a live document's root text is never
    // collected, so no honest update or snapshot holds one (third fix pass).
    if (s instanceof Y.GC) return { ok: false, code: 'malformed', detail: 'The update holds a garbage-collected struct, which no document here sends.' };
    if (clock + s.length > MAX_CLOCK) return { ok: false, code: 'malformed', detail: `The update writes past clock 2^32 for client ${client}.` };
    const expected = next.get(client);
    if (expected !== undefined && expected !== clock) return { ok: false, code: 'malformed', detail: `The update's structs for client ${client} do not run on without a gap.` };
    next.set(client, clock + s.length);
    if (client === record.genesis.clientId) {
      // The starting text is the same on every replica, so only a copy of it (already present, a no-op) is allowed.
      if (clock + s.length > record.genesis.length) return { ok: false, code: 'client-id', detail: 'The update writes under the epoch\'s starting-text id.' };
    } else if (!assigned.has(client)) {
      return { ok: false, code: 'client-id', detail: `The update creates text under client id ${client}, which was not given to its sender.` };
    }
    if (s instanceof Y.Item) {
      if (!(s.content instanceof Y.ContentString) && !(s.content instanceof Y.ContentDeleted)) return { ok: false, code: 'unsupported-content', detail: 'The update carries content other than plain text.' };
      if (s.parentSub !== null) return { ok: false, code: 'unsupported-content', detail: 'The update writes a map entry; a document holds only text.' };
      if (s.parent !== null && s.parent !== (TEXT_NAME as unknown)) return { ok: false, code: 'unsupported-content', detail: 'The update writes outside the document\'s text.' };
      if (s.content instanceof Y.ContentString) {
        if (!isWellFormed(s.content.str)) return { ok: false, code: 'unsupported-content', detail: 'The update holds a lone surrogate, which no file can store faithfully.' };
        if (noCR && s.content.str.includes('\r')) return { ok: false, code: 'unsupported-content', detail: 'The update holds a CR in a document held with LF line ends; normalise line ends to LF before sending.' };
      }
    }
  }
  return { ok: true };
}

/**
 * Whether an update can be applied whole now, must wait, or can never apply as sent:
 *
 * - `ready`: everything it refers to is here or inside it, in an order Yjs can integrate.
 * - `missing`: it refers to text this replica does not hold yet. `required` is the summary a held update keeps instead
 *   of its decoded form: per client, the clock the replica's state must reach before the update can apply.
 * - `malformed`: it can never apply as sent, and Yjs would throw or park part of it if asked to. An item whose origin or
 *   right origin is a clock of its own writer at or after its own (Yjs skips its dependency check for its own writer and
 *   then fails to find the struct), and items of different writers that refer to each other in a cycle inside the update
 *   (Yjs parks them). An honest Yjs client produces neither: an item refers only to text that existed when it was made.
 *
 * `sv` is the replica's state. Structs the replica already holds are not applied (the session trims them off first, so a
 * copy cannot split existing text at a place of its choosing); for a struct partly held, only the new part counts, and
 * Yjs gives that part its own writer's previous clock as origin. Deletions are applied after every struct, so a deletion
 * may name text inside the update itself.
 */
export type DependencyAnalysis =
  | { status: 'ready' }
  | { status: 'missing'; detail: string; required: Map<number, number> }
  | { status: 'malformed'; detail: string };

export function analyseDependencies(shape: UpdateShape, sv: Map<number, number>): DependencyAnalysis {
  const required = new Map<number, number>();
  let missing: string | null = null;
  const need = (client: number, clock: number, detail: string): void => {
    if ((required.get(client) ?? 0) < clock) required.set(client, clock);
    missing ??= detail;
  };
  for (const [client, [from]] of shape.ranges) {
    const have = sv.get(client) ?? 0;
    if (from > have) need(client, from, `client ${client} from clock ${have}`);
  }
  // The new structs of each client, in clock order, so a reference inside the update finds the struct it names.
  const nodes: Array<Y.Item | Y.GC | Y.Skip> = [];
  const byClient = new Map<number, number[]>();
  for (const s of shape.structs) {
    if (s.id.clock + s.length <= (sv.get(s.id.client) ?? 0)) continue;
    const list = byClient.get(s.id.client) ?? [];
    list.push(nodes.length);
    byClient.set(s.id.client, list);
    nodes.push(s);
  }
  const deps: number[][] = nodes.map(() => []);
  let crossEdges = false;
  for (let i = 0; i < nodes.length; i++) {
    const s = nodes[i]!;
    if (!(s instanceof Y.Item)) continue;
    const { client, clock } = s.id;
    const partial = clock < (sv.get(client) ?? 0);
    for (const ref of partial ? [s.rightOrigin] : [s.origin, s.rightOrigin]) {
      if (!ref) continue;
      if (ref.client === client) {
        // An earlier clock of its own writer is either held already or earlier in this update (its structs run on
        // without a gap), so Yjs integrates it first. A later one never can be.
        if (ref.clock >= clock) return { status: 'malformed', detail: `An item of client ${client} refers to clock ${ref.clock} of its own writer, at or after its own.` };
        continue;
      }
      if (ref.clock < (sv.get(ref.client) ?? 0)) continue;
      const range = shape.ranges.get(ref.client);
      if (range && ref.clock >= range[0] && ref.clock < range[1]) {
        const target = structAt(nodes, byClient.get(ref.client), ref.clock);
        if (target !== null) { deps[i]!.push(target); crossEdges = true; }
        continue;
      }
      need(ref.client, ref.clock + 1, `client ${ref.client} clock ${ref.clock}`);
    }
  }
  for (const [client, items] of shape.ds) {
    const have = sv.get(client) ?? 0, range = shape.ranges.get(client);
    const reach = Math.max(have, range ? range[1] : 0);
    for (const { clock, len } of items) if (len > 0 && clock + len > reach) need(client, clock + len, `deletion at client ${client} clock ${clock}`);
  }
  if (crossEdges) {
    // Each struct also follows the previous new struct of its own writer, since Yjs integrates a writer in clock order.
    for (const list of byClient.values()) for (let k = 1; k < list.length; k++) deps[list[k]!]!.push(list[k - 1]!);
    if (hasCycle(deps)) return { status: 'malformed', detail: 'Items of different writers in the update refer to each other in a cycle.' };
  }
  return missing === null ? { status: 'ready' } : { status: 'missing', detail: missing, required };
}

/** The index (into `nodes`) of the struct among `indexes` whose clock range holds `clock`, by binary search. */
function structAt(nodes: Array<Y.Item | Y.GC | Y.Skip>, indexes: number[] | undefined, clock: number): number | null {
  if (!indexes) return null;
  let lo = 0, hi = indexes.length - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >>> 1, s = nodes[indexes[mid]!]!;
    if (clock < s.id.clock) hi = mid - 1;
    else if (clock >= s.id.clock + s.length) lo = mid + 1;
    else return indexes[mid]!;
  }
  return null;
}

/** Whether a dependency graph (node to the nodes it needs first) has a cycle: an iterative depth-first search. */
function hasCycle(deps: number[][]): boolean {
  const state = new Uint8Array(deps.length); // 0 unseen, 1 on the current path, 2 done
  for (let root = 0; root < deps.length; root++) {
    if (state[root]) continue;
    const stack: Array<[number, number]> = [[root, 0]];
    state[root] = 1;
    while (stack.length) {
      const top = stack[stack.length - 1]!;
      const [node, at] = top;
      const next = deps[node]![at];
      if (next === undefined) { state[node] = 2; stack.pop(); continue; }
      top[1]++;
      if (state[next] === 1) return true;
      if (state[next] === 0) { state[next] = 1; stack.push([next, 0]); }
    }
  }
  return false;
}

/** What the update builds on that this replica does not hold yet, or why it can never apply; null when it can apply. */
export function missingDependency(shape: UpdateShape, sv: Map<number, number>): string | null {
  const a = analyseDependencies(shape, sv);
  return a.status === 'ready' ? null : a.detail;
}

/** Whether an update carries nothing: no structs and no deletions. */
export function isEmptyUpdate(update: Uint8Array): boolean {
  const meta = Y.parseUpdateMeta(update);
  if (meta.to.size > 0) return false;
  const { ds } = Y.decodeUpdate(update);
  for (const items of ds.clients.values()) if (items.some((i) => i.len > 0)) return false;
  return true;
}
