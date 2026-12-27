import { activeMark, type AttentionMark } from '@shared/orchestration';

/**
 * Seen, Snooze and Resolve for the Needs-you list (2026-10-13). A mark is stored on the server by key, in the same place
 * as the attention marks, so it survives reloads and restarts. Live attention items already carry their own key (it
 * changes with new evidence) and their mark; every other item gets a key from its kind and a fingerprint of its words,
 * so a changed item counts again. Marking only hides an item from the list: it never answers, grants or sends anything.
 */

export type MarkState = AttentionMark['state'];

/** The item as the list sees it, before its icon and click are attached. */
export interface Markable {
  key: string;
  markKey: string;
  mark?: AttentionMark;
}

/** FNV-1a, 32-bit, as hex: short and stable, enough to notice that an item's words changed. */
export function fingerprint(text: string): string {
  let h = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) {
    h ^= text.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h.toString(16).padStart(8, '0');
}

/** The stored key for an item that is not an attention item: within the server's key rule (`[\w:.@-]`, at most 300). */
export function needMarkKey(key: string, text: string): string {
  return `needs:${key.replace(/[^\w.@-]/g, '_').slice(0, 270)}:${fingerprint(text)}`;
}

/**
 * Open items first, then the handled ones (seen, snoozed until a later time, or resolved). `marks` is the server's
 * list; until it has been read, an attention item's own mark stands in.
 */
export function splitNeeds<T extends Markable>(items: T[], marks: Record<string, AttentionMark> | undefined, now: number): { open: T[]; handled: Array<T & { mark: AttentionMark }> } {
  const open: T[] = [];
  const handled: Array<T & { mark: AttentionMark }> = [];
  for (const it of items) {
    const mark = activeMark(marks ? marks[it.markKey] : it.mark, now);
    if (mark) handled.push({ ...it, mark });
    else open.push(it);
  }
  return { open, handled };
}

/** What a mark looks like at once, before the server answers: the same shape the server stores. */
export function optimisticMark(state: MarkState | 'open', now: number, snoozeMs: number): AttentionMark | undefined {
  if (state === 'open') return undefined;
  const at = new Date(now).toISOString();
  return state === 'snoozed' ? { state, at, until: new Date(now + snoozeMs).toISOString() } : { state, at };
}

export const MARK_LABEL: Record<MarkState, string> = { acknowledged: 'Seen', snoozed: 'Snoozed', resolved: 'Resolved' };
