import type { AssessOptions } from '@shared/local-assessment-view';

/**
 * Find a model's own bookkeeping as plain functions (review of 2026-11-25, L3, L4 and L5), so its behaviour is tested as a
 * sequence of steps (the repository has no DOM in its tests; client/src/collab's flows are tested the same way):
 *  - searches: each one numbered; an answer is shown only when it is the latest one asked (L4);
 *  - lists: each answer shown is a new list; Back to results returns to the row opened only when it came from the list now
 *    shown, else to the search box, and a failed open or Find a GGUF version forgets the row (L5);
 *  - the card: changing it drops a window chosen for the other card, so the page and Download and set up take that card's own
 *    pick (L3).
 */

export interface SearchBook {
  /** The number of the latest search asked. */
  asked: number;
  /** The list shown: its number, so a saved place can tell it belongs to it. */
  list: number;
}

export const NO_SEARCH: SearchBook = { asked: 0, list: 0 };

/** A search asked: its number, to hold its answer against. */
export function searchAsked(b: SearchBook): { book: SearchBook; ticket: number } {
  const ticket = b.asked + 1;
  return { book: { ...b, asked: ticket }, ticket };
}

/** A search answered: shown only when it is the latest asked; then it is a new list. */
export function searchAnswered(b: SearchBook, ticket: number): { book: SearchBook; show: boolean } {
  if (ticket !== b.asked) return { book: b, show: false };
  return { book: { ...b, list: b.list + 1 }, show: true };
}

/** Where Back to results returns: the row opened (in the list it came from) and the list's scroll, or the search box. */
export interface ReturnPlace { repo: string | null; scroll: number; list: number }

/** An open from a row of the list shown, or from a pasted link (no row: the search box takes the focus back). */
export const openedFrom = (b: SearchBook, repo: string | null, scroll: number): ReturnPlace => ({ repo, scroll, list: b.list });

/** Back to results: the row and scroll when the place belongs to the list now shown; else the search box at the top. */
export function backTo(b: SearchBook, place: ReturnPlace | null): { focus: { row: string } | 'search'; scroll: number } {
  if (!place || place.list !== b.list) return { focus: 'search', scroll: 0 };
  return { focus: place.repo ? { row: place.repo } : 'search', scroll: place.scroll };
}

/** The card changed: the window chosen for the other card goes, so the new card's own pick is judged and handed over. */
export function withCard(options: AssessOptions, card: string | undefined): AssessOptions {
  const { window: _w, card: _c, ...rest } = options;
  void _w; void _c;
  return { ...rest, ...(card ? { card } : {}) };
}

/** The selectors changed: a change of card goes through withCard; anything else is merged as it is. */
export function withOptions(options: AssessOptions, next: AssessOptions): AssessOptions {
  if ('card' in next && next.card !== options.card) return { ...withCard(options, next.card), ...Object.fromEntries(Object.entries(next).filter(([k]) => k !== 'card' && k !== 'window')), ...(next.window !== undefined ? { window: next.window } : {}) };
  return { ...options, ...next };
}
