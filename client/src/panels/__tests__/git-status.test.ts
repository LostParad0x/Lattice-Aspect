import { describe, expect, it } from 'vitest';
import { gitStatusWords } from '../git-status';

describe('the Diff review says Git status in words', () => {
  it('names the branch and what happened to each file, staged or not', () => {
    const s = gitStatusWords(['## main...origin/main [ahead 1]', ' M a.ts', 'M  b.ts', 'MM c.ts', 'AM d.ts', ' D e.ts', 'R  old.ts -> new.ts', '?? f.ts', 'UU g.ts'].join('\n'));
    expect(s.branch).toBe('main');
    expect(s.rows).toEqual([
      { words: 'changed', path: 'a.ts' }, { words: 'changed, staged', path: 'b.ts' }, { words: 'changed, partly staged', path: 'c.ts' },
      { words: 'new (staged), then changed', path: 'd.ts' }, { words: 'deleted', path: 'e.ts' }, { words: 'renamed, staged', path: 'old.ts -> new.ts' },
      { words: 'new, not in Git yet', path: 'f.ts' }, { words: 'conflict', path: 'g.ts' },
    ]);
    expect(s.other).toEqual([]);
  });
  it('reads a clean folder and a first branch, and keeps a line it cannot read', () => {
    expect(gitStatusWords('(clean)')).toEqual({ rows: [], other: [] });
    expect(gitStatusWords('## No commits yet on main\n?? a')).toMatchObject({ branch: 'main', rows: [{ path: 'a' }] });
    expect(gitStatusWords('[output cut at 64 kB]').other).toEqual(['[output cut at 64 kB]']);
  });
});
