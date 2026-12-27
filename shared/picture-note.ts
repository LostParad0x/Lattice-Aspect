/**
 * What became of the pictures attached to a message (2026-11-23, docs/LOCAL-MODELS.md "27. A local agent sees a picture"):
 * which the model was sent as pictures, which reached it as a path only, and the line the conversation shows for it under
 * the message. Written by the service alone (ManagedSessions.notePictures, a `state` event's `aosPictures`, which no
 * runtime's event can carry), from what the runtime's adapter reported through its sink. Kept apart, with no imports, so
 * the conversation's page reads it.
 */
export interface PictureNote {
  /** The pictures' names the model was sent as pictures. */
  seen: string[];
  /** The pictures' names that reached it as a path only. */
  notSeen: string[];
  /** The line shown: what was seen, and why anything was not. */
  words: string;
}

/** The picture note an event carries, read field by field, or undefined. */
export function pictureNoteOf(detail: unknown): PictureNote | undefined {
  const v = detail && typeof detail === 'object' ? (detail as { aosPictures?: unknown }).aosPictures : undefined;
  if (!v || typeof v !== 'object') return undefined;
  const n = v as Record<string, unknown>;
  const names = (x: unknown) => (Array.isArray(x) ? x.filter((s): s is string => typeof s === 'string').map(s => s.slice(0, 200)).slice(0, 20) : []);
  if (typeof n.words !== 'string' || !n.words) return undefined;
  return { seen: names(n.seen), notSeen: names(n.notSeen), words: n.words.slice(0, 2000) };
}
