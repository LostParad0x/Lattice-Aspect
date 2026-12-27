import type { ConflictOrigin, ConflictProposal, DocumentId, TextFormat, VersionedOnlyReason } from '../../../shared/collab/documents.js';
import { conflictProposal } from './conflicts.js';
import { diffText, merge3, type TextEdit } from './diff.js';
import { decodeText, formatChanged, isWellFormed, textHash } from './text.js';

/**
 * The external-save reconciliation (BRIEF 7.2) as pure functions; the disk bridge package calls them. Given the text the
 * bridge last projected to disk (and its hash), the bytes an editor, formatter or tool saved, and the current
 * collaborative text:
 *
 * - the save repeats what is already known (the baseline, or the current text): nothing to do, which makes a
 *   save-by-rename that notifies twice idempotent;
 * - the baseline is current: the change becomes the smallest set of text edits, applied as one attributed transaction;
 * - the document advanced: a three-way merge applies changes that do not overlap, and anything else becomes a conflict
 *   proposal holding base, external and current in full;
 * - a missing baseline, a hash that does not match, or bytes that do not decode are explicit, recoverable states that
 *   keep everything.
 *
 * Modification times are not an input: only content decides.
 */

export interface ExternalSaveInput {
  docId: DocumentId;
  epoch: number;
  /** The text last projected to disk and its hash; null when the bridge has none (first sight, lost state). */
  baseline: { text: string; hash: string } | null;
  /** The bytes as read from disk after a stable, complete read. */
  external: Uint8Array;
  current: { text: string; hash: string };
  /** The format the document's file was in, to notice a save that changed it. */
  format: TextFormat | null;
  /** Who or what saved: the tool's name when known. */
  origin: ConflictOrigin;
  taskId?: string | null;
}

export type ExternalSaveResult =
  | { status: 'unchanged'; why: 'matches-baseline' | 'matches-current' }
  | { status: 'applied' | 'merged'; edits: TextEdit[]; text: string; hash: string; expectHash: string; format: TextFormat | null }
  | { status: 'conflict'; proposal: ConflictProposal; format: TextFormat | null }
  | { status: 'missing-baseline'; external: string; current: string; proposal: ConflictProposal | null }
  | { status: 'baseline-mismatch'; which: 'baseline' | 'current'; external: string | null }
  | { status: 'undecodable'; reason: VersionedOnlyReason; detail: string };

export function reconcileExternalSave(input: ExternalSaveInput): ExternalSaveResult {
  const decoded = decodeText(input.external);
  if (decoded.kind !== 'text') return { status: 'undecodable', reason: decoded.reason, detail: decoded.detail };
  const ext = decoded.text;
  const newFormat = input.format && formatChanged(input.format, decoded.format) ? decoded.format : null;
  if (!isWellFormed(input.current.text) || textHash(input.current.text) !== input.current.hash) return { status: 'baseline-mismatch', which: 'current', external: ext };
  if (!input.baseline) {
    if (ext === input.current.text) return { status: 'unchanged', why: 'matches-current' };
    // With no baseline there is no telling which side changed what. Both texts are kept, and the proposal offers the
    // choice with an empty base, so every line shows as the two sides' own.
    return { status: 'missing-baseline', external: ext, current: input.current.text, proposal: conflictProposal({ docId: input.docId, epoch: input.epoch, base: '', current: input.current.text, proposed: ext, origin: input.origin, taskId: input.taskId ?? null, reason: 'revision-moved' }) };
  }
  if (!isWellFormed(input.baseline.text) || textHash(input.baseline.text) !== input.baseline.hash) return { status: 'baseline-mismatch', which: 'baseline', external: ext };
  if (ext === input.baseline.text && !newFormat) return { status: 'unchanged', why: 'matches-baseline' };
  if (ext === input.current.text && !newFormat) return { status: 'unchanged', why: 'matches-current' };
  if (input.baseline.hash === input.current.hash) {
    return { status: 'applied', edits: diffText(input.current.text, ext), text: ext, hash: textHash(ext), expectHash: input.current.hash, format: newFormat };
  }
  const merged = merge3(input.baseline.text, input.current.text, ext, { current: 'shared text', proposed: input.origin.tool ?? 'external save' });
  if (!merged.clean) return { status: 'conflict', proposal: conflictProposal({ docId: input.docId, epoch: input.epoch, base: input.baseline.text, current: input.current.text, proposed: ext, origin: input.origin, taskId: input.taskId ?? null, merge: merged, reason: 'overlap' }), format: newFormat };
  return { status: 'merged', edits: diffText(input.current.text, merged.text), text: merged.text, hash: textHash(merged.text), expectHash: input.current.hash, format: newFormat };
}
