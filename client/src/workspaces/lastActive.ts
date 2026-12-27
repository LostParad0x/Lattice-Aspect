/**
 * The page tells the service it was focused or used (upgrade plan 2.5), at most once a minute, so Home's "Since you were
 * last here" knows when the owner was last here (server/home/last-active.ts keeps the record and writes it at most once a
 * minute too). Only a click, a key, the wheel or the window taking focus counts, and only while the window is visible and
 * focused. It changes nothing but that record.
 */
export const REPORT_EVERY_MS = 60_000;

/** Whether a report is due: the window is visible and focused, and the last one went out a minute or more ago. */
export function reportDue(lastSent: number | undefined, now: number, page: { focused: boolean; hidden: boolean }): boolean {
  return page.focused && !page.hidden && (lastSent === undefined || now - lastSent >= REPORT_EVERY_MS || now < lastSent);
}

/** Listens on a window for use and reports it with `send` (POST /api/home/active); answers the function that stops listening. */
export function attachLastActive(win: Window, send: () => Promise<unknown>): () => void {
  let lastSent: number | undefined;
  const used = () => {
    const now = Date.now();
    if (!reportDue(lastSent, now, { focused: win.document.hasFocus(), hidden: win.document.hidden })) return;
    lastSent = now;
    // a report that does not arrive is tried again with the next use a minute on; nothing depends on it now
    void send().catch(() => undefined);
  };
  const events = ['pointerdown', 'keydown', 'wheel', 'focus'] as const;
  for (const e of events) win.addEventListener(e, used, { passive: true });
  win.document.addEventListener('visibilitychange', used);
  used();
  return () => {
    for (const e of events) win.removeEventListener(e, used);
    win.document.removeEventListener('visibilitychange', used);
  };
}
