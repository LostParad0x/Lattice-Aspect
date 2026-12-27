import { describe, expect, it } from 'vitest';
import type { LibraryReport } from '@shared/local-models';
import type { ProfileView, ProfilesReport } from '@shared/local-profiles';
import { NO_SEARCH, backTo, openedFrom, searchAnswered, searchAsked, withCard, withOptions, type SearchBook } from '../hubSearchState';
import { defaultPlace, placeOf, type LocalPlace } from '../LocalModels';

/**
 * Local models' behaviour as sequences of steps (review of 2026-11-25): the default tab when the reports arrive late, Back to
 * results, out-of-order searches and a change of card. The repository's tests run without a DOM (no jsdom), so the panels'
 * bookkeeping is kept in plain functions the components call, and each case here drives them step by step as the panel
 * does. The same journeys are also driven in the stand-in app with a browser (qa/here-shot.mts, its "behaviour" report).
 */

const AT = '2026-11-25T10:00:00.000Z';
const lib = (n: number): LibraryReport => ({ at: AT, tookMs: 1, folders: [], models: Array.from({ length: n }, (_, i) => ({ id: `m${i}`, folder: 'C:\\M', path: `C:\\M\\m${i}.gguf`, relative: `m${i}.gguf`, fileName: `m${i}.gguf`, format: 'gguf', role: 'model', bytes: 1, parts: { found: 1, expected: null }, modifiedAt: AT, header: null, usedBy: [] })), download: null, notes: [], set: null }) as LibraryReport;
const linked: ProfileView = { profile: { id: 'lm1', name: 'LM Studio', backend: 'lm-studio', model: 'qwen3-8b', port: 1234, extraArgs: [], leaveRunning: false, startTimeoutSec: 60 }, backendLabel: 'LM Studio', startable: false, state: 'linked' };
const profiles = (...v: ProfileView[]): ProfilesReport => ({ profiles: v, backends: [] });

/** The panel's own decision, as LocalModelsSection makes it: the default is decided once and kept; the person's pick wins. */
function panel() {
  let decided: LocalPlace | undefined, picked: LocalPlace | undefined;
  return {
    reports(library: LibraryReport | null | undefined, profs: ProfilesReport | null | undefined) {
      const d = defaultPlace(library, profs);
      if (!decided && d) decided = d;
      return placeOf(picked, undefined, decided ?? d);
    },
    pick(p: LocalPlace) { picked = p; return placeOf(picked, undefined, decided); },
  };
}

describe('the default tab (L1)', () => {
  it('waits, quietly, until the library and the profiles have been read; then opens once on the tab the list calls for', () => {
    const p = panel();
    expect(p.reports(undefined, undefined)).toBe('reading');
    expect(p.reports(lib(0), undefined)).toBe('reading');
    // the profiles report arrives late, with a linked server: On this PC, which lists it (M1)
    expect(p.reports(lib(0), profiles(linked))).toBe('here');
    // the last profile is removed while the person is on it: the tab does not move
    expect(p.reports(lib(0), profiles())).toBe('here');
  });

  it('nothing on this PC: Recommended; a model downloaded later does not move the person off it; their own pick wins', () => {
    const p = panel();
    expect(p.reports(lib(0), profiles())).toBe('recommended');
    expect(p.reports(lib(2), profiles())).toBe('recommended');
    expect(p.pick('find')).toBe('find');
    expect(p.reports(lib(3), profiles(linked))).toBe('find');
  });

  it('a report that failed counts as read (nothing in it), so the panel never stays on "reading"', () => {
    expect(panel().reports(null, null)).toBe('recommended');
    // the walk asked for (Start here, the palette) lands on Recommended whatever was decided
    expect(placeOf(undefined, 'setup', 'here')).toBe('recommended');
  });
});

describe('searches that answer out of order (L4)', () => {
  it('only the latest search\'s answer is shown', () => {
    let book: SearchBook = NO_SEARCH;
    const a = searchAsked(book); book = a.book; // "Reads pictures too"
    const b = searchAsked(book); book = b.book; // then "Any language model"
    // b answers first: shown, a new list
    const rb = searchAnswered(book, b.ticket); expect(rb.show).toBe(true); book = rb.book;
    // a answers late: dropped, the list stays b's
    const ra = searchAnswered(book, a.ticket); expect(ra.show).toBe(false); book = ra.book;
    expect(book).toEqual({ asked: 2, list: 1 });
  });
});

describe('Back to results (L5)', () => {
  const shownList = (): SearchBook => { const a = searchAsked(NO_SEARCH); return searchAnswered(a.book, a.ticket).book; };
  it('a row opened from the list: back to that row, focused, at the scroll it was opened from', () => {
    const book = shownList();
    const place = openedFrom(book, 'someone/Model-9B-GGUF', 420);
    expect(backTo(book, place)).toEqual({ focus: { row: 'someone/Model-9B-GGUF' }, scroll: 420 });
  });

  it('a page opened from a pasted link: back to the search box (nothing else to focus)', () => {
    const book = shownList();
    expect(backTo(book, openedFrom(book, null, 0))).toEqual({ focus: 'search', scroll: 0 });
  });

  it('the list changed since (Find a GGUF version, a new search): the old row is not restored; the search box is focused', () => {
    let book = shownList();
    const place = openedFrom(book, 'someone/Model-9B-GGUF', 420);
    const again = searchAsked(book); book = searchAnswered(again.book, again.ticket).book;
    expect(backTo(book, place)).toEqual({ focus: 'search', scroll: 0 });
  });

  it('a failed open forgets the row (the panel clears it): Back later goes to the search box', () => {
    const book = shownList();
    expect(backTo(book, null)).toEqual({ focus: 'search', scroll: 0 });
  });
});

describe('a change of card (L3)', () => {
  it('drops the window chosen for the other card, so the new card\'s own pick is judged and handed to Download and set up', () => {
    const onR9700 = withOptions({}, { card: 'amd-7551' });
    const chosen = withOptions(onR9700, { window: 262144 });
    expect(chosen).toEqual({ card: 'amd-7551', window: 262144 });
    expect(withOptions(chosen, { card: 'nvidia-2702' })).toEqual({ card: 'nvidia-2702' });
    // other selectors stay through it; a window changed on the same card is kept
    expect(withOptions({ card: 'amd-7551', kv: 'q8_0', window: 131072 }, { card: 'nvidia-2702' })).toEqual({ card: 'nvidia-2702', kv: 'q8_0' });
    expect(withOptions(chosen, { window: 65536 })).toEqual({ card: 'amd-7551', window: 65536 });
    expect(withCard({ window: 32768 }, undefined)).toEqual({});
  });
});
