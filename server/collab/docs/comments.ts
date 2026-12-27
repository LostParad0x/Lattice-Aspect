import * as Y from 'yjs';
import { ANCHOR_QUOTE_MAX, type CommentThread, type DocActor, type RelativePositionJson, type ResolvedAnchor, type Suggestion, type TextAnchor } from '../../../shared/collab/documents.js';
import type { RandomSource } from '../core/bytes.js';
import { applyTextEdits, diffText, type TextEdit } from './diff.js';
import type { DocumentSession, LocalResult } from './session.js';
import { isWellFormed, textHash } from './text.js';
import { TEXT_NAME } from './updates.js';

/**
 * Comments and suggestions on a shared document (BRIEF 7.1). An anchor is two Yjs relative positions plus the text it
 * quoted, so it follows the text through edits around it. The start sticks to the first quoted character and the end to
 * the last, so text typed just outside the range stays outside. When every quoted character is gone the anchor is
 * `orphaned` and keeps its quote, so the comment still says what it was about.
 *
 * Threads and suggestions are plain records; the engine keeps them in the project log. Accepting a suggestion is one
 * transaction by the person accepting it, against the text the suggestion quoted.
 */

const newId = (prefix: string, random: RandomSource): string => `${prefix}_${Buffer.from(random(16)).toString('hex')}`;

const isHigh = (c: number): boolean => c >= 0xd800 && c <= 0xdbff;
const isLow = (c: number): boolean => c >= 0xdc00 && c <= 0xdfff;
/** Whether index `i` of `text` falls between the two halves of a surrogate pair. */
const insidePair = (text: string, i: number): boolean => i > 0 && i < text.length && isHigh(text.charCodeAt(i - 1)) && isLow(text.charCodeAt(i));

export type AnchorRefusal = { code: 'empty-range' | 'outside-text' | 'ill-formed-text'; detail: string };

/**
 * An anchor over `[from, to)` of the session's current text, or why there cannot be one. A boundary between the two
 * halves of a surrogate pair is moved outward to include the whole character, so the quote is always well-formed text
 * with a faithful hash. Never throws.
 */
export function tryCreateAnchor(session: DocumentSession, from: number, to: number): { ok: true; anchor: TextAnchor } | ({ ok: false } & AnchorRefusal) {
  const t = session.yText, text = t.toString();
  if (!Number.isSafeInteger(from) || !Number.isSafeInteger(to) || from < 0 || to > text.length) return { ok: false, code: 'outside-text', detail: 'The range is not inside the text.' };
  if (to <= from) return { ok: false, code: 'empty-range', detail: 'An anchor covers at least one character.' };
  if (insidePair(text, from)) from--;
  if (insidePair(text, to)) to++;
  const quoted = text.slice(from, to);
  // The document never holds a lone surrogate (every way in refuses one), so this is a guard, not a path.
  if (!isWellFormed(quoted)) return { ok: false, code: 'ill-formed-text', detail: 'The quoted text holds a lone surrogate.' };
  return {
    ok: true,
    anchor: {
      epoch: session.epoch,
      start: Y.relativePositionToJSON(Y.createRelativePositionFromTypeIndex(t, from, 0)) as RelativePositionJson,
      end: Y.relativePositionToJSON(Y.createRelativePositionFromTypeIndex(t, to, -1)) as RelativePositionJson,
      quote: boundedQuote(quoted),
      quoteLength: quoted.length,
      quoteHash: textHash(quoted),
    },
  };
}

/** An anchor over `[from, to)`, snapped outward off surrogate pairs. Throws only for a range outside the text or empty. */
export function createAnchor(session: DocumentSession, from: number, to: number): TextAnchor {
  const made = tryCreateAnchor(session, from, to);
  if (!made.ok) throw new Error(made.detail);
  return made.anchor;
}

/** The first ANCHOR_QUOTE_MAX characters of a quote, never ending inside a surrogate pair. */
function boundedQuote(text: string): string {
  if (text.length <= ANCHOR_QUOTE_MAX) return text;
  const cut = /[\uD800-\uDBFF]/.test(text[ANCHOR_QUOTE_MAX - 1]!) ? ANCHOR_QUOTE_MAX - 1 : ANCHOR_QUOTE_MAX;
  return text.slice(0, cut);
}

const isClock = (n: unknown): n is number => typeof n === 'number' && Number.isSafeInteger(n) && n >= 0;
const isIdJson = (id: unknown): id is { client: number; clock: number } => !!id && typeof id === 'object' && isClock((id as { client: unknown }).client) && isClock((id as { clock: unknown }).clock);

/**
 * A relative position from a peer, checked before Yjs reads it: ids with whole, non-negative numbers, the document's one
 * text type by name if any, and an integer association. Yjs would throw on a negative or fractional clock, on a position
 * naming nothing, and would create a root type for an unknown name.
 */
function relativePosition(json: unknown): Y.RelativePosition | null {
  if (!json || typeof json !== 'object') return null;
  const p = json as RelativePositionJson;
  const item = p.item ?? null, type = p.type ?? null, tname = p.tname ?? null, assoc = p.assoc ?? 0;
  if (item !== null && !isIdJson(item)) return null;
  if (type !== null && !isIdJson(type)) return null;
  if (tname !== null && tname !== TEXT_NAME) return null;
  if (item === null && type === null && tname === null) return null;
  if (!Number.isSafeInteger(assoc)) return null;
  try { return Y.createRelativePositionFromJSON({ item, type, tname, assoc }); } catch { return null; }
}

const quoteOf = (anchor: unknown): string => {
  const q = anchor && typeof anchor === 'object' ? (anchor as { quote?: unknown }).quote : undefined;
  return typeof q === 'string' && isWellFormed(q) ? q : '';
};

/**
 * Where an anchor points now, that its text is gone, or that it is not a valid anchor. The anchor may come from a peer
 * (threads and suggestions travel in the project log), so it is validated first and this never throws: a position that
 * is malformed, or that lands between the two halves of a surrogate pair (no honest anchor does), is `invalid` with a
 * code. An anchor of another epoch is carried with `carryAnchor` first.
 */
export function resolveAnchor(session: DocumentSession, anchor: TextAnchor): ResolvedAnchor {
  const quote = quoteOf(anchor);
  try {
    if (!anchor || typeof anchor !== 'object') return { status: 'invalid', code: 'malformed-anchor', quote };
    if (anchor.epoch !== session.epoch) return { status: 'orphaned', quote };
    const startPos = relativePosition(anchor.start), endPos = relativePosition(anchor.end);
    if (!startPos || !endPos) return { status: 'invalid', code: 'malformed-anchor', quote };
    const doc = session.yDoc;
    const start = Y.createAbsolutePositionFromRelativePosition(startPos, doc);
    const end = Y.createAbsolutePositionFromRelativePosition(endPos, doc);
    if (!start || !end || start.type !== session.yText || end.type !== session.yText || end.index <= start.index) return { status: 'orphaned', quote };
    const whole = session.text();
    if (insidePair(whole, start.index) || insidePair(whole, end.index)) return { status: 'invalid', code: 'inside-surrogate-pair', quote };
    const text = whole.slice(start.index, end.index);
    if (!isWellFormed(text)) return { status: 'invalid', code: 'inside-surrogate-pair', quote };
    const changed = text.length !== anchor.quoteLength || textHash(text) !== anchor.quoteHash;
    return { status: 'anchored', from: start.index, to: end.index, text, quoteChanged: changed };
  } catch {
    // Every input above was checked; a throw here would be a Yjs case nobody has seen. A peer's anchor still must not
    // stop the caller, so it is reported as malformed.
    return { status: 'invalid', code: 'malformed-anchor', quote };
  }
}

/** Maps a position in an old text through the edits that made the new one; null when the position's text was replaced. */
export function mapPosition(edits: readonly TextEdit[], pos: number, side: 'start' | 'end'): number | null {
  let delta = 0;
  for (const e of edits) {
    // Text inserted exactly at a range's start goes before the range; at its end, after it.
    if (e.to < pos || (e.to === pos && (e.from < pos || side === 'start'))) { delta += e.insert.length - (e.to - e.from); continue; }
    if (e.from >= pos) break;
    return null;
  }
  return pos + delta;
}

/**
 * Carries an anchor into a new epoch (after a rotation): resolved in the old text, mapped through the change to the
 * checkpoint text, and anchored again in the new session. It is orphaned, with its quote, if its text did not survive.
 */
export function carryAnchor(resolved: ResolvedAnchor, oldText: string, session: DocumentSession, quote: string): TextAnchor | { orphaned: true; quote: string } {
  if (resolved.status !== 'anchored') return { orphaned: true, quote };
  const edits = diffText(oldText, session.text());
  const from = mapPosition(edits, resolved.from, 'start'), to = mapPosition(edits, resolved.to, 'end');
  if (from === null || to === null || to <= from) return { orphaned: true, quote };
  const made = tryCreateAnchor(session, from, to);
  return made.ok ? made.anchor : { orphaned: true, quote };
}

export function newThread(input: { session: DocumentSession; from: number; to: number; author: DocActor; body: string; seq: number; random: RandomSource }): CommentThread {
  return { id: newId('cm', input.random), docId: input.session.record.docId, anchor: createAnchor(input.session, input.from, input.to), author: input.author, body: input.body, seq: input.seq, replies: [], resolved: null };
}

export function replyTo(thread: CommentThread, input: { author: DocActor; body: string; seq: number; random: RandomSource }): CommentThread {
  return { ...thread, replies: [...thread.replies, { id: newId('cr', input.random), author: input.author, body: input.body, seq: input.seq }] };
}

export function resolveThread(thread: CommentThread, by: DocActor, seq: number): CommentThread {
  return thread.resolved ? thread : { ...thread, resolved: { by, seq } };
}

export function reopenThread(thread: CommentThread): CommentThread {
  return thread.resolved ? { ...thread, resolved: null } : thread;
}

export function newSuggestion(input: { session: DocumentSession; from: number; to: number; author: DocActor; replacement: string; note?: string; seq: number; random: RandomSource }): Suggestion {
  return { id: newId('sg', input.random), docId: input.session.record.docId, anchor: createAnchor(input.session, input.from, input.to), author: input.author, replacement: input.replacement, note: input.note ?? '', seq: input.seq, status: 'open', decidedBy: null };
}

export type SuggestionDecision = { suggestion: Suggestion; result: LocalResult | null };

/**
 * Accepts a suggestion as one transaction by `by` (who must be allowed to edit; the session's access hook decides). If
 * the quoted text is gone or changed since, nothing is applied and the suggestion is marked `conflict`: it was written
 * against text that is no longer there.
 */
export function acceptSuggestion(session: DocumentSession, suggestion: Suggestion, by: DocActor): SuggestionDecision {
  if (suggestion.status !== 'open') throw new Error(`the suggestion is already ${suggestion.status}`);
  const at = resolveAnchor(session, suggestion.anchor);
  if (at.status !== 'anchored' || at.quoteChanged) return { suggestion: { ...suggestion, status: 'conflict' }, result: null };
  const expected = applyTextEdits(session.text(), [{ from: at.from, to: at.to, insert: suggestion.replacement }]);
  const result = session.applyEdits(by, [{ from: at.from, to: at.to, insert: suggestion.replacement }], session.hash());
  if (result.status !== 'applied' || session.text() !== expected) return { suggestion, result };
  return { suggestion: { ...suggestion, status: 'accepted', decidedBy: by }, result };
}

export function declineSuggestion(suggestion: Suggestion, by: DocActor): Suggestion {
  return suggestion.status === 'open' ? { ...suggestion, status: 'declined', decidedBy: by } : suggestion;
}

export function withdrawSuggestion(suggestion: Suggestion, by: DocActor): Suggestion {
  return suggestion.status === 'open' ? { ...suggestion, status: 'withdrawn', decidedBy: by } : suggestion;
}
