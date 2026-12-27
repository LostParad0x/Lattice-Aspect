import { describe, expect, it } from 'vitest';
import { defaultSummary, diffBlocks, diffLines, diffStats, sideBySide, splitLines, whoWords } from './vault-changes';

// The line diff Vault changes draws (2026-11-10): every line kept, removed or added with its numbers on both sides; only the
// changed parts with three lines around them; side by side pairs a run of removed and added lines.
const lines = (n: number, prefix = 'line') => Array.from({ length: n }, (_, i) => `${prefix} ${i + 1}`).join('\n');

describe('the line diff', () => {
  it('splits lines with either line ending, without an empty last line', () => {
    expect(splitLines('a\r\nb\n')).toEqual(['a', 'b']);
    expect(splitLines('')).toEqual([]);
    expect(splitLines('a\n\n')).toEqual(['a', '']);
  });

  it('marks kept, removed and added lines with their numbers before and after', () => {
    const rows = diffLines('# T\n\nGreen.\n\n- a\n', '# T\n\nAmber.\nStill.\n\n- a\n');
    expect(rows).toEqual([
      { t: 'ctx', s: '# T', a: 1, b: 1 },
      { t: 'ctx', s: '', a: 2, b: 2 },
      { t: 'del', s: 'Green.', a: 3 },
      { t: 'add', s: 'Amber.', b: 3 },
      { t: 'add', s: 'Still.', b: 4 },
      { t: 'ctx', s: '', a: 4, b: 5 },
      { t: 'ctx', s: '- a', a: 5, b: 6 },
    ]);
    expect(diffStats(rows)).toEqual({ added: 2, removed: 1 });
  });

  it('a new note is every line added, a removed note every line removed, the same note nothing', () => {
    expect(diffLines('', 'a\nb\n').map((r) => r.t)).toEqual(['add', 'add']);
    expect(diffLines('a\nb\n', '').map((r) => r.t)).toEqual(['del', 'del']);
    expect(diffLines('a\r\nb\r\n', 'a\nb\n').every((r) => r.t === 'ctx')).toBe(true);
  });

  it('finds the shortest edit in the middle, and past its limit replaces the middle whole', () => {
    const before = lines(40), after = before.replace('line 20', 'line twenty').replace('line 31\n', '');
    const rows = diffLines(before, after);
    expect(rows.filter((r) => r.t !== 'ctx').map((r) => `${r.t} ${r.s}`)).toEqual(['del line 20', 'add line twenty', 'del line 31']);
    const crude = diffLines('x\na\nb\nc\ny\n', 'x\nd\ne\nf\ny\n', 1);
    expect(crude.map((r) => r.t)).toEqual(['ctx', 'del', 'del', 'del', 'add', 'add', 'add', 'ctx']);
  });

  it('keeps three lines around each change and folds the unchanged runs between into gaps', () => {
    const before = lines(30), after = before.replace('line 5', 'line five').replace('line 25', 'line twenty-five');
    const blocks = diffBlocks(diffLines(before, after));
    // line 1 (one line before the context) is shown; lines 9 to 21 fold; the last two lines after the context are shown
    expect(blocks.map((b) => [b.t, b.rows.length])).toEqual([['rows', 9], ['gap', 13], ['rows', 10]]);
    // a gap of one or two lines is shown, not folded
    expect(diffBlocks(diffLines(lines(9), lines(9).replace('line 1\n', 'one\n').replace('line 9', 'nine'))).every((b) => b.t === 'rows')).toBe(true);
    // nothing changed: one gap, nothing to show
    expect(diffBlocks(diffLines(lines(10), lines(10)))).toEqual([{ t: 'gap', rows: expect.any(Array) }]);
  });

  it('side by side pairs a run of removed lines with the added lines after it', () => {
    const pairs = sideBySide(diffLines('a\nb\nc\nd\n', 'a\nB\nC\nX\nd\n'));
    expect(pairs.map((p) => [p.left?.s ?? null, p.right?.s ?? null])).toEqual([['a', 'a'], ['b', 'B'], ['c', 'C'], [null, 'X'], ['d', 'd']]);
  });
});

describe('words', () => {
  it('the summary GitHub Desktop would pre-fill, and who in words', () => {
    expect(defaultSummary([])).toBe('');
    expect(defaultSummary([{ title: 'Project A' }])).toBe('Update Project A');
    expect(defaultSummary([{ title: 'a' }, { title: 'b' }, { title: 'c' }])).toBe('Update 3 notes');
    expect(whoWords({ kind: 'owner' })).toBe('You');
    expect(whoWords({ kind: 'agent', id: 'x', runtime: 'claude', title: 'Builder' }, (r) => (r === 'claude' ? 'Claude' : r))).toBe('Claude · Builder');
    expect(whoWords({ kind: 'other', name: '' })).toBe('Someone');
  });
});
