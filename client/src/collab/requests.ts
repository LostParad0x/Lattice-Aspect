/**
 * What a palette command, a notification or a join link asks the Shared projects panel to show (package 3A), the way the
 * issues dialogs are asked for (issues/dialogs.ts). A request is kept in page memory only, never in a layout or a saved
 * workspace, taken once by the first Shared projects panel that looks, and showing a dialog changes nothing: each acts
 * only when the person presses its own button.
 *
 * A join link's invitation text is a secret: it waits here at most two minutes (as the desktop shell holds it), is taken
 * once, and then lives only in the join dialog's state until that closes.
 */
export type CollabRequest =
  | { kind: 'share'; localProjectId?: string }
  | { kind: 'join'; text?: string; from?: 'link' }
  | { kind: 'link-refused'; code: string }
  /** `focus` (integration pass): what in the project a notification was about, pointed at in its detail (never kept in a layout). */
  | { kind: 'project'; projectId: string; focus?: { invitationId: string } | { personId: string } };

export const LINK_HOLD_MS = 2 * 60_000;
let pending: { req: CollabRequest; at: number } | undefined;
const listeners = new Set<() => void>();

export function requestCollab(req: CollabRequest, now = Date.now()): void {
  const mine = { req, at: now };
  pending = mine;
  // a link's text is let go after the hold even when no panel ever takes it
  if (req.kind === 'join' && req.text && typeof setTimeout !== 'undefined') {
    const timer: unknown = setTimeout(() => { if (pending === mine) pending = undefined; }, LINK_HOLD_MS);
    // under Node (the tests) the timer must not keep the process alive; a page's timer is a number and has no unref
    (timer as { unref?: () => void }).unref?.();
  }
  for (const l of listeners) l();
}
/** The waiting request, taken (so it is acted on once), or undefined; a link's text older than the hold is dropped. */
export function takeCollabRequest(now = Date.now()): CollabRequest | undefined {
  const p = pending;
  pending = undefined;
  if (!p) return undefined;
  if (p.req.kind === 'join' && p.req.text && now - p.at > LINK_HOLD_MS) return undefined;
  return p.req;
}
export function onCollabRequest(listener: () => void): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}
/** Whether anything waits (tests, and the check that nothing secret is left behind). */
export const collabRequestWaiting = (): boolean => pending !== undefined;
