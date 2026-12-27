/**
 * The one place the disk bridge touches package 4A (server/collab/docs/), which is still being fixed. Only the functions
 * docs/collab/progress/4A.md names for external saves, text fidelity and conflict proposals are used, and only through
 * this file, so a change of signature there is mended here and nowhere else.
 */
import type { ConflictOrigin, ConflictProposal, DocumentId, TextFormat } from '../../../shared/collab/documents.js';
import { conflictProposal } from '../docs/conflicts.js';
import type { TextEdit as DocsTextEdit } from '../docs/diff.js';
import { reconcileExternalSave as reconcile, type ExternalSaveResult } from '../docs/reconcile.js';
import { bytesHash as hashBytes, decodeText as decode, encodeText as encode, textHash as hashText } from '../docs/text.js';

export type TextEdit = DocsTextEdit;
export type ReconcileResult = ExternalSaveResult;

/**
 * 4A's text hash, which since its fix pass throws on text with a lone surrogate (such text has no faithful UTF-8 form).
 * Text the bridge hashes comes from strict decoders or from the engine, which refuses lone surrogates, so null here
 * means "not the same as any document text" and never a crash in the middle of a save.
 */
export const textHash = (text: string): string | null => {
  try { return hashText(text); } catch { return null; }
};
export const bytesHash = (bytes: Uint8Array): string => hashBytes(bytes);

/** Bytes to the document's text, with the round trip proved; anything else is versioned-only with a reason. */
export function decodeFile(bytes: Uint8Array): { kind: 'text'; text: string; format: TextFormat } | { kind: 'versioned-only'; reason: string; detail: string } {
  const decoded = decode(bytes);
  return decoded.kind === 'text' ? { kind: 'text', text: decoded.text, format: decoded.format } : { kind: 'versioned-only', reason: decoded.reason, detail: decoded.detail };
}

/** The document's text back to bytes in the file's own encoding and newline style. */
export function encodeFile(text: string, format: TextFormat): Uint8Array {
  return encode(text, format);
}

export interface ReconcileInput {
  docId: DocumentId;
  epoch: number;
  baseline: { text: string; hash: string } | null;
  external: Uint8Array;
  current: { text: string; hash: string };
  format: TextFormat | null;
  origin: ConflictOrigin;
}

export function reconcileExternal(input: ReconcileInput): ReconcileResult {
  return reconcile({ docId: input.docId, epoch: input.epoch, baseline: input.baseline, external: input.external, current: input.current, format: input.format, origin: input.origin, taskId: null });
}

/** A proposal for local work met when attaching, when there is no shared baseline: the base is empty, as 4A's own missing-baseline case. */
export function localWorkProposal(input: { docId: DocumentId; epoch: number; current: string; mine: string; origin: ConflictOrigin }): ConflictProposal {
  return conflictProposal({ docId: input.docId, epoch: input.epoch, base: '', current: input.current, proposed: input.mine, origin: input.origin, taskId: null, reason: 'revision-moved' });
}
