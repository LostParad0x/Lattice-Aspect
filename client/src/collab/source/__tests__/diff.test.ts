import { describe, expect, it } from 'vitest';
import { anchorKey, anchorOf, completeLines, lineLabel, parseDiff, splitRows, suggestionOf, suggestionText } from '../diff';
import { DIFF } from './fixtures';

/** The source tab's reading of the engine's display patch (package P2): files, renames, modes, binaries, numbered lines. */
describe('the diff read into files and numbered lines', () => {
  const files = parseDiff(DIFF);

  it('one entry per file, with a rename\'s old path, a mode change and a binary file said', () => {
    expect(files.map((f) => f.path)).toEqual(['src/routes/table.ts', 'src/util/new-name.ts', 'scripts/build.sh', 'assets/logo.png']);
    expect(files[1]!.from).toBe('src/util/old-name.ts');
    expect(files[2]!.notes).toEqual(['old mode 100644', 'new mode 100755']);
    expect(files[2]!.hunks).toHaveLength(0);
    expect(files[3]!.binary).toBe(true);
    expect(files[3]!.hunks).toHaveLength(0);
  });

  it('numbers old and new lines from the hunk header, and counts what was added and removed', () => {
    const t = files[0]!;
    expect(t.adds).toBe(5);
    expect(t.dels).toBe(2);
    const lines = t.hunks[0]!.lines;
    expect(lines[0]).toEqual({ kind: 'ctx', text: '  private readonly routes = new Map<string, Route>();', old: 10, new: 10 });
    expect(lines[1]).toMatchObject({ kind: 'del', old: 11, new: null });
    expect(lines[2]).toMatchObject({ kind: 'del', old: 12, new: null });
    expect(lines[3]).toMatchObject({ kind: 'add', old: null, new: 11 });
    expect(lines[5]).toMatchObject({ kind: 'add', new: 13, text: '    const hit = this.cache.get(name);' });
    // the hunk holds exactly what its header counts: 6 old lines and 9 new ones, never the empty last line of the text
    expect(lines.filter((l) => l.old !== null)).toHaveLength(6);
    expect(lines.filter((l) => l.new !== null)).toHaveLength(9);
    expect(lines[lines.length - 1]).toMatchObject({ kind: 'ctx', old: 15, new: 18 });
  });

  it('a page boundary in the middle of a line holds that line back until the next page', () => {
    expect(completeLines('a\nb\nc', true)).toBe('a\nb');
    expect(completeLines('a\nb\nc', false)).toBe('a\nb\nc');
    expect(completeLines('abc', true)).toBe('');
  });

  it('side by side pairs a change\'s removed lines with its added ones, unchanged lines on both sides', () => {
    const rows = splitRows(files[0]!.hunks[0]!);
    expect(rows[0]!.left).toBe(rows[0]!.right);
    expect(rows[1]).toMatchObject({ left: { old: 11 }, right: { new: 11 } });
    expect(rows[2]).toMatchObject({ left: { old: 12 }, right: { new: 12 } });
    expect(rows[3]).toMatchObject({ left: null, right: { new: 13 } });
    expect(rows[5]).toMatchObject({ left: null, right: { new: 15 } });
    expect(rows).toHaveLength(9);
  });

  it('a comment anchors to the new side of added and unchanged lines, the old side of removed ones', () => {
    const [ctx, del, , add] = files[0]!.hunks[0]!.lines;
    expect(anchorOf('a.ts', ctx!)).toEqual({ path: 'a.ts', line: 10, side: 'new' });
    expect(anchorOf('a.ts', del!)).toEqual({ path: 'a.ts', line: 11, side: 'old' });
    expect(anchorOf('a.ts', add!)).toEqual({ path: 'a.ts', line: 11, side: 'new' });
    expect(anchorOf('a.ts', ctx!, 'old')).toEqual({ path: 'a.ts', line: 10, side: 'old' });
    expect(anchorKey({ path: 'a.ts', line: 3, side: 'old' })).not.toBe(anchorKey({ path: 'a.ts', line: 3, side: 'new' }));
  });

  it('each line is read out with its number, what happened to it and its text', () => {
    const [ctx, del, , add] = files[0]!.hunks[0]!.lines;
    expect(lineLabel(add!)).toBe('added, new line 11: ' + add!.text);
    expect(lineLabel(del!)).toMatch(/^removed, old line 11: /);
    expect(lineLabel(ctx!)).toMatch(/^unchanged, line 10: /);
    expect(lineLabel({ kind: 'ctx', text: '', old: 3, new: 4 })).toBe('unchanged, line 4: empty line');
  });

  it('a suggested edit in a comment is found and kept apart from the words around it', () => {
    expect(suggestionOf('plain words')).toBeNull();
    const s = suggestionOf('Try this:\n' + suggestionText('  return x;') + '\nthanks');
    expect(s).toEqual({ before: 'Try this:', suggestion: '  return x;', after: 'thanks' });
  });
});
