/**
 * Bringing a row of the managed conversation into view by scrolling the transcript alone (slice 2 review, 2026-12-01).
 * scrollIntoView scrolls every scroll container around the row, and the conversation's boxes up to the panel had been
 * scrolled with it; this moves only the transcript, so the panel's header and the floating composer stay where they are.
 *
 * restDelta: how far the transcript must scroll (in its own pixels) so a box rests inside its visible room: above the
 * floating dock (its height and a 16px gap off the bottom, as the transcript's scroll padding keeps) and below the top.
 * Rectangles are as the page measures them (getBoundingClientRect, so already multiplied by the transcript's zoom, the
 * reading scale); the result is divided by that scale, since the transcript's scrollTop is in its own pixels. 0 when the
 * box already rests there; a box taller than the room rests with its foot above the dock (the decisions of a request).
 */
export interface Edge { top: number; bottom: number }
export const REST_GAP = 16;
export function restDelta(box: Edge, room: Edge, dock: number, scale = 1): number {
  const s = Number.isFinite(scale) && scale > 0 ? scale : 1, floor = room.bottom - Math.max(0, dock) - REST_GAP, ceiling = room.top + REST_GAP;
  if (box.bottom > floor) return (box.bottom - floor) / s;
  if (box.top < ceiling) return (box.top - ceiling) / s;
  return 0;
}

/**
 * When a waiting request must be brought to rest again (pure; slice 4, first real turn: a request that arrived while the
 * work view had docked the thread at 400px was left under the composer). Every time a request starts waiting (by its id,
 * so the second request of a turn too), and again while one waits whenever the thread's width, the dock's height or the
 * request card's own height changes (the work view or the side panel opening or closing, the composer growing, the card
 * laying itself out after it was first measured). Nothing when no request waits.
 */
export interface RestState { request?: string; width: number; dock: number; card: number }
export function restNeeded(prev: RestState | undefined, now: RestState): boolean {
  if (!now.request) return false;
  return !prev || prev.request !== now.request || prev.width !== now.width || prev.dock !== now.dock || prev.card !== now.card;
}

/** Scrolls `scroller` (the transcript) by restDelta so `box` rests above the dock; returns the pixels it scrolled. */
export function restInView(scroller: HTMLElement, box: Element, dock: number): number {
  const zoom = Number.parseFloat(scroller.ownerDocument.defaultView?.getComputedStyle(scroller).zoom ?? '1');
  const delta = restDelta(box.getBoundingClientRect(), scroller.getBoundingClientRect(), dock, zoom);
  if (delta) scroller.scrollTop += delta;
  return delta;
}
