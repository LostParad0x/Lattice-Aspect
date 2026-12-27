import { describe, expect, it } from 'vitest';
import { applyTextEdits, diffLines, diffText, merge3, splitLines } from '../diff.js';
import { prng } from './fixtures.js';

const lines = (...xs: string[]): string => xs.map((x) => `${x}\n`).join('');

describe('diffText', () => {
  it('turns one text into the other, on random texts (seeded property)', () => {
    const rnd = prng(42);
    const word = () => rnd.pick(['a', 'b', 'c', 'x', 'yy', '', '🚀', 'ü']);
    for (let i = 0; i < 300; i++) {
      const a = Array.from({ length: rnd.int(30) }, () => `${word()}${word()}${rnd.next() < 0.7 ? '\n' : ''}`).join('');
      let b = a;
      for (let k = rnd.int(6); k > 0; k--) {
        const at = rnd.int(b.length + 1);
        b = rnd.next() < 0.5 ? b.slice(0, at) + word() + (rnd.next() < 0.4 ? '\n' : '') + b.slice(at) : b.slice(0, at) + b.slice(at + rnd.int(5));
      }
      const edits = diffText(a, b);
      expect(applyTextEdits(a, edits)).toBe(b);
      for (let j = 1; j < edits.length; j++) expect(edits[j]!.from).toBeGreaterThanOrEqual(edits[j - 1]!.to);
    }
  });

  it('is minimal for a small change and never splits a surrogate pair', () => {
    expect(diffText(lines('one', 'two', 'three'), lines('one', 'tw0', 'three'))).toEqual([{ from: 6, to: 7, insert: '0' }]);
    expect(diffText('a🚀b', 'a🚁b')).toEqual([{ from: 1, to: 3, insert: '🚁' }]);
    expect(diffText('same', 'same')).toEqual([]);
    expect(diffText('', 'new\n')).toEqual([{ from: 0, to: 0, insert: 'new\n' }]);
  });

  it('keeps scattered changes apart in a long text', () => {
    const base = Array.from({ length: 1000 }, (_, i) => `line ${i}\n`).join('');
    const changed = base.replace('line 10\n', 'line ten\n').replace('line 900\n', 'line nine hundred\n');
    const edits = diffText(base, changed);
    expect(edits).toHaveLength(2);
    expect(applyTextEdits(base, edits)).toBe(changed);
  });

  it('falls back to one region past the search bound, still correct', () => {
    const a = Array.from({ length: 300 }, (_, i) => `a${i}\n`).join(''), b = Array.from({ length: 300 }, (_, i) => `b${i}\n`).join('');
    const edits = diffText(a, b, 10);
    expect(applyTextEdits(a, edits)).toBe(b);
    expect(diffLines(splitLines(a), splitLines(b), 10)).toHaveLength(1);
  });
});

describe('merge3', () => {
  const base = lines('a', 'b', 'c', 'd', 'e', 'f');

  it('applies changes on different lines from both sides', () => {
    const m = merge3(base, lines('A', 'b', 'c', 'd', 'e', 'f'), lines('a', 'b', 'c', 'd', 'E', 'f'));
    expect(m.clean).toBe(true);
    expect(m.text).toBe(lines('A', 'b', 'c', 'd', 'E', 'f'));
  });

  it('takes an identical change once', () => {
    const both = lines('a', 'B', 'c', 'd', 'e', 'f');
    expect(merge3(base, both, both)).toMatchObject({ clean: true, text: both });
  });

  it('reports overlapping and adjacent changes as conflicts, keeping both versions', () => {
    const m = merge3(base, lines('a', 'b', 'C1', 'd', 'e', 'f'), lines('a', 'b', 'C2', 'd', 'e', 'f'));
    expect(m.clean).toBe(false);
    expect(m.conflicts).toEqual([{ base: [2, 3], current: [2, 3], proposed: [2, 3] }]);
    expect(m.text).toBe(lines('a', 'b', 'C1', 'd', 'e', 'f'));
    expect(m.both).toBe(lines('a', 'b', '<<<<<<< current', 'C1', '=======', 'C2', '>>>>>>> proposed', 'd', 'e', 'f'));
    // Changes on neighbouring lines touch: which goes first is a guess, so they conflict.
    expect(merge3(base, lines('a', 'B', 'c', 'd', 'e', 'f'), lines('a', 'b', 'C', 'd', 'e', 'f')).clean).toBe(false);
    // Two different insertions at one point conflict too.
    expect(merge3(base, lines('a', 'x', 'b', 'c', 'd', 'e', 'f'), lines('a', 'y', 'b', 'c', 'd', 'e', 'f')).clean).toBe(false);
  });

  it('places conflict ranges in each side\'s own line numbers', () => {
    const m = merge3(base, lines('new', 'a', 'b', 'c', 'D1', 'e', 'f'), lines('a', 'b', 'c', 'D2', 'D2b', 'e', 'f'));
    expect(m.conflicts).toEqual([{ base: [3, 4], current: [4, 5], proposed: [3, 5] }]);
  });

  it('keeps a missing last newline faithful', () => {
    expect(merge3('a\nb', 'A\nb', 'a\nB')).toMatchObject({ clean: false });
    expect(merge3('a\nb\nc', 'A\nb\nc', 'a\nb\nC')).toMatchObject({ clean: true, text: 'A\nb\nC' });
  });
});
