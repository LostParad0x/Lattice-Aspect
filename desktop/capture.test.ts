import { describe, expect, it } from 'vitest';
import { CHOICE_MS, CaptureChoices, listSources } from './capture.js';

/** Screen and window sharing's pure parts (package 6A): the picker names the real sources, and only a fresh pick is granted, once. */

const thumb = (url: string) => ({ isEmpty: () => false, toDataURL: () => url });

describe('the share picker\'s sources', () => {
  it('names each window and screen as Windows does, with a small picture, and drops what is not a source', () => {
    const got = listSources([
      { id: 'screen:0:0', name: 'Entire screen', thumbnail: thumb('data:image/png;base64,AAAA') },
      { id: 'window:1234:0', name: 'Notes\u0007 — Lattice', thumbnail: { isEmpty: () => true, toDataURL: () => '' } },
      { id: 'window:99:0', name: 'Big', thumbnail: thumb(`data:image/png;base64,${'A'.repeat(300 * 1024)}`) },
      { id: 'web-contents-media-stream:1', name: 'not a desktop source' },
      { id: 'window:5:0', name: '' },
    ]);
    expect(got).toEqual([
      { id: 'screen:0:0', name: 'Entire screen', kind: 'screen', thumbnail: 'data:image/png;base64,AAAA' },
      { id: 'window:1234:0', name: 'Notes  — Lattice', kind: 'window', thumbnail: null },
      { id: 'window:99:0', name: 'Big', kind: 'window', thumbnail: null },
      { id: 'window:5:0', name: 'Window', kind: 'window', thumbnail: null },
    ]);
  });
});

describe('a pick', () => {
  it('is granted once, to the page that made it, only while fresh', () => {
    const c = new CaptureChoices();
    expect(c.choose(1, 'window:1234:0', 1_000)).toBe(true);
    expect(c.take(2, 1_000)).toBeNull();
    expect(c.take(1, 1_000)).toBe('window:1234:0');
    expect(c.take(1, 1_000)).toBeNull();
    expect(c.choose(1, 'screen:0:0', 1_000)).toBe(true);
    expect(c.take(1, 1_000 + CHOICE_MS + 1)).toBeNull();
    expect(c.choose(1, 'javascript:alert(1)', 1_000)).toBe(false);
    expect(c.choose(1, { id: 'screen:0:0' }, 1_000)).toBe(false);
  });
});
