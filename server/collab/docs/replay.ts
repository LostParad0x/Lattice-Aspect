import * as Y from 'yjs';
import type { DocActor, DocumentRecord } from '../../../shared/collab/documents.js';
import { actorKey, clientIdsInForce, clientIdsOf } from './record.js';
import { checkCopies, checkReferences, newRuns, wholeOrderHolds } from './references.js';
import { TEXT_NAME, analyseDependencies, checkContent, inspectUpdate, type UpdateShape } from './updates.js';

/**
 * Replaying a log into a document (third fix pass): how a session opens, how it rebuilds, and how it reads its history
 * (`textAt`, the accepted state). Before this, a replay was plain `Y.applyUpdate` of every entry, which resolves the
 * origins of structs the document already holds and so could throw, or split a surrogate pair, on a log the live
 * document had accepted without either. Now every entry is judged as an accepted update is (identity and integrity:
 * decodes, assigned client ids, plain text, references resolvable, acyclic and in order, copies identical) and applied
 * whole, trimmed of what the document already holds. It never throws:
 *
 * - An entry that fails a check is set aside with a coded report and the replay goes on without it.
 * - An entry whose dependencies are not there yet waits, and is applied as soon as an entry supplies them, so entries
 *   that share a sequence give the same document whatever order the store returns them in.
 * - An entry Yjs still fails on is set aside and the replay starts again without it, so a half-applied entry never stays.
 * - A snapshot that cannot be applied is set aside and the document starts empty.
 *
 * The result is deterministic for a given set of entries: what the live document holds after an operation and what a
 * fresh replay of the same log gives are the same.
 */

export type SetAsideCode = 'bad-snapshot' | 'malformed' | 'client-id' | 'conflicting-copy' | 'bad-reference' | 'missing-dependency' | 'apply-failed';

/** An entry a replay could not apply. `seq` null: one of this device's unsent updates; the snapshot has its own sequence. */
export interface SetAside { seq: number | null; id: string; author: DocActor | null; code: SetAsideCode; detail: string }

export interface ReplayEntry { seq: number | null; author: DocActor; update: Uint8Array; id: string }

export function svOf(doc: Y.Doc): Map<number, number> {
  const sv = new Map<number, number>();
  for (const [client, structs] of doc.store.clients) { const last = structs[structs.length - 1]; if (last) sv.set(client, last.id.clock + last.length); }
  return sv;
}

/**
 * Applies an update whose checks have passed, trimmed of the structs the document holds, and says whether all of it
 * went in. Never throws: a throw from Yjs is a problem string, and the caller rebuilds.
 */
export function applyTrimmed(doc: Y.Doc, update: Uint8Array, shape: UpdateShape, origin: unknown, apply: (bytes: Uint8Array, origin: unknown) => void = (b, o) => Y.applyUpdate(doc, b, o)): { bytes: Uint8Array; problem: string | null } {
  const sv = svOf(doc), store = doc.store;
  const trim = [...shape.ranges].some(([client, [from]]) => from < (sv.get(client) ?? 0));
  let bytes = update;
  try {
    if (trim) bytes = Y.diffUpdate(update, Y.encodeStateVector(doc));
    const clean = store.pendingStructs === null && store.pendingDs === null;
    apply(bytes, origin);
    for (const [client, [, to]] of shape.ranges) if (Y.getState(store, client) < to) return { bytes, problem: 'The update left part of itself waiting inside Yjs.' };
    if (clean && (store.pendingStructs !== null || store.pendingDs !== null)) return { bytes, problem: 'The update left part of itself waiting inside Yjs.' };
    return { bytes, problem: null };
  } catch (err) {
    return { bytes, problem: `Applying the update failed: ${err instanceof Error ? err.message : String(err)}.` };
  }
}

type Examined =
  | { status: 'bad'; code: SetAsideCode; detail: string }
  | { status: 'missing'; shape: UpdateShape }
  | { status: 'ready'; shape: UpdateShape };

/** An accepted entry's checks, as a replica applies an entry the host accepted: identity and integrity only. */
function examine(doc: Y.Doc, text: Y.Text, record: DocumentRecord, e: ReplayEntry, shape: UpdateShape | null): Examined {
  if (!shape) {
    const inspected = inspectUpdate(e.update);
    if (!inspected.ok) return { status: 'bad', code: 'malformed', detail: inspected.detail };
    shape = inspected.shape;
    let key: string;
    try { key = actorKey(e.author); } catch { return { status: 'bad', code: 'malformed', detail: 'The entry names no author.' }; }
    const owned = e.seq !== null ? clientIdsInForce(record, key, e.seq) : clientIdsOf(record, key);
    const content = checkContent(shape, record, owned, { lineEnds: false });
    if (!content.ok) return { status: 'bad', code: content.code === 'client-id' ? 'client-id' : 'malformed', detail: content.detail };
  }
  const sv = svOf(doc);
  const deps = analyseDependencies(shape, sv);
  if (deps.status === 'malformed') return { status: 'bad', code: 'malformed', detail: deps.detail };
  if (deps.status === 'missing') return { status: 'missing', shape };
  const copy = checkCopies(doc.store, shape, sv);
  if (copy) return { status: 'bad', code: 'conflicting-copy', detail: copy.detail };
  const refs = checkReferences(doc, text, shape, sv, newRuns(shape, sv), { cuts: false });
  if (refs) return { status: 'bad', code: refs.code === 'conflicting-copy' ? 'conflicting-copy' : 'bad-reference', detail: refs.detail };
  return { status: 'ready', shape };
}

/** A whole state into an empty document: checked, applied, and every item's order verified. */
export function loadSnapshot(doc: Y.Doc, record: DocumentRecord, update: Uint8Array, origin: unknown): string | null {
  const inspected = inspectUpdate(update);
  if (!inspected.ok) return inspected.detail;
  const content = checkContent(inspected.shape, record, 'any-assigned', { lineEnds: false });
  if (!content.ok) return content.detail;
  const deps = analyseDependencies(inspected.shape, svOf(doc));
  if (deps.status !== 'ready') return deps.detail;
  const copy = checkCopies(doc.store, inspected.shape, svOf(doc));
  if (copy) return copy.detail;
  const applied = applyTrimmed(doc, update, inspected.shape, origin);
  if (applied.problem) return applied.problem;
  return wholeOrderHolds(doc, doc.getText(TEXT_NAME));
}

/**
 * Replays a snapshot and entries (in the order given) into documents `fresh` makes, starting again with a fresh one if
 * Yjs fails on an entry. Returns the document and what was set aside.
 */
export function replay(fresh: () => Y.Doc, record: DocumentRecord, snapshot: { seq: number; update: Uint8Array } | null, entries: ReplayEntry[], origin: unknown,
  onApplied?: (seq: number | null, ranges: Map<number, [number, number]>, before: Map<number, number>) => void): { doc: Y.Doc; setAside: SetAside[] } {
  const failedInYjs = new Map<number, string>();
  for (;;) {
    let doc = fresh();
    const setAside: SetAside[] = [];
    if (snapshot) {
      const problem = loadSnapshot(doc, record, snapshot.update, origin);
      if (problem) { setAside.push({ seq: snapshot.seq, id: 'snapshot', author: null, code: 'bad-snapshot', detail: problem }); doc = fresh(); }
      else if (onApplied) onApplied(snapshot.seq, new Map([...svOf(doc)].map(([c, to]) => [c, [0, to] as [number, number]])), new Map());
    }
    const text = doc.getText(TEXT_NAME);
    const waiting: Array<{ i: number; shape: UpdateShape }> = [];
    let failed = -1;
    const apply = (i: number, shape: UpdateShape): boolean => {
      const before = onApplied ? svOf(doc) : null;
      const { problem } = applyTrimmed(doc, entries[i]!.update, shape, origin);
      if (problem) { failedInYjs.set(i, problem); failed = i; return false; }
      if (onApplied) onApplied(entries[i]!.seq, shape.ranges, before!);
      return true;
    };
    /** Applies whatever waits and is now ready, until nothing moves. */
    const release = (): boolean => {
      for (let moved = true; moved && waiting.length;) {
        moved = false;
        for (let w = 0; w < waiting.length; w++) {
          const { i, shape } = waiting[w]!;
          const r = examine(doc, text, record, entries[i]!, shape);
          if (r.status === 'missing') continue;
          waiting.splice(w--, 1);
          if (r.status === 'bad') { setAside.push({ seq: entries[i]!.seq, id: entries[i]!.id, author: entries[i]!.author, code: r.code, detail: r.detail }); continue; }
          if (!apply(i, r.shape)) return false;
          moved = true;
        }
      }
      return true;
    };
    for (let i = 0; i < entries.length && failed < 0; i++) {
      const e = entries[i]!;
      const earlier = failedInYjs.get(i);
      if (earlier) { setAside.push({ seq: e.seq, id: e.id, author: e.author, code: 'apply-failed', detail: earlier }); continue; }
      const r = examine(doc, text, record, e, null);
      if (r.status === 'bad') { setAside.push({ seq: e.seq, id: e.id, author: e.author, code: r.code, detail: r.detail }); continue; }
      if (r.status === 'missing') { waiting.push({ i, shape: r.shape }); continue; }
      if (!apply(i, r.shape)) break;
      if (!release()) break;
    }
    if (failed >= 0) continue;
    for (const { i } of waiting) setAside.push({ seq: entries[i]!.seq, id: entries[i]!.id, author: entries[i]!.author, code: 'missing-dependency', detail: 'What the entry builds on is not in the log.' });
    return { doc, setAside };
  }
}

