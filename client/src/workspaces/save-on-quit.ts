// The preload bridge must acknowledge Quit just once, after all mounted panels and lazy
// draft stores have had a chance to save. The desktop process owns the two-second deadline.
type Save = () => Promise<unknown> | void;
const saves = new Set<Save>();
const writes = new Map<string, Promise<void>>();

export function onQuitSave(save: Save): () => void {
  saves.add(save);
  return () => { saves.delete(save); };
}

/** Serialize writes to one draft so an earlier PUT can never arrive after the last edit or discard. */
export function draftWrite(key: string, write: Save): Promise<void> {
  const previous = writes.get(key);
  const task = (async () => {
    if (previous) await previous;
    try { await write(); } catch { /* existing draft stores keep unsaved text in memory */ }
  })().finally(() => { if (writes.get(key) === task) writes.delete(key); });
  writes.set(key, task);
  return task;
}

export async function saveBeforeQuit(...layout: Save[]): Promise<void> {
  // A rejection or a synchronous error in one panel must not acknowledge other writes early.
  await Promise.allSettled([...layout, ...saves].map(async save => save()));
  await Promise.allSettled([...writes.values()]);
}
