import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { GIT_LIMITS, GitError, diffTrees, git, gitLoad, lfsPaths, treeOf, workingTree } from '../git.js';
import { displayPatch } from '../engine.js';
import { g, plumbBranch, tempDir, twoCheckouts } from './harness.js';

/**
 * Package 4D's Git layer on real temporary checkouts, without an engine: what a tree diff refuses at the boundary (reserved
 * names, links, submodules, case collisions, too many files) and what it names (renames, modes); LFS attribution; the
 * working tree read without touching the person's index; the bounded runner refusing work past its queue; the display
 * patch naming binary changes.
 *
 * Caps: every git run is one child process through the bounded runner (GIT_LIMITS: at most 4 at once, 32 waiting) or the
 * harness's execFileSync with a 30 s limit; the busy test starts at most 36 short `git --version` runs, 4 at a time.
 */

describe('the Git layer', () => {
  it('a tree diff names renames and modes, and refuses reserved names, links, submodules, case collisions and too many files', { timeout: 60_000 }, async () => {
    const { a, first } = twoCheckouts('git-diff');
    const base = await treeOf(a, first);
    const at = async (branch: string) => treeOf(a, g(a, ['rev-parse', `refs/heads/${branch}`]));
    plumbBranch(a, 'reserved', first, [{ path: 'docs/LPT1.txt', mode: '100644', content: 'x' }]);
    plumbBranch(a, 'link', first, [{ path: 'escape', mode: '120000', content: '../..' }]);
    plumbBranch(a, 'sub', first, [{ path: 'vendor/lib', mode: '160000', oid: first }]);
    plumbBranch(a, 'case', first, [{ path: 'Docs/a.md', mode: '100644', content: 'a' }, { path: 'docs/b.md', mode: '100644', content: 'b' }]);
    plumbBranch(a, 'many', first, Array.from({ length: 5 }, (_, i) => ({ path: `many/${i}.txt`, mode: '100644', content: String(i) })));
    plumbBranch(a, 'exec', first, [{ path: 'src/tides.txt', mode: '100755', oid: g(a, ['rev-parse', `${first}:src/tides.txt`]) }]);
    expect((await diffTrees(a, base, await at('reserved'), 256)).refused?.code).toBe('bad-path');
    expect((await diffTrees(a, base, await at('link'), 256)).refused?.code).toBe('symlink');
    expect((await diffTrees(a, base, await at('sub'), 256)).refused?.code).toBe('submodule');
    expect((await diffTrees(a, base, await at('case'), 256)).refused?.code).toBe('case-collision');
    expect((await diffTrees(a, base, await at('many'), 4)).refused?.code).toBe('too-large');
    expect((await diffTrees(a, base, await at('exec'), 256)).files).toEqual([expect.objectContaining({ path: 'src/tides.txt', change: 'mode', mode: '100755', oldMode: '100644' })]);
  });

  it('LFS-attributed paths are found, and the working tree is read without touching the person\'s index or files', { timeout: 60_000 }, async () => {
    const { a, first } = twoCheckouts('git-work');
    fs.writeFileSync(path.join(a, '.gitattributes'), '*.psd filter=lfs diff=lfs merge=lfs -text\n');
    expect(await lfsPaths(a, ['art/cover.psd', 'README.md'])).toEqual(['art/cover.psd']);
    fs.writeFileSync(path.join(a, '.gitignore'), 'build/\n');
    fs.mkdirSync(path.join(a, 'build'));
    fs.writeFileSync(path.join(a, 'build', 'out.o'), 'object');
    fs.writeFileSync(path.join(a, 'src', 'tides.txt'), 'changed\n');
    fs.writeFileSync(path.join(a, 'new.txt'), 'untracked\n');
    const indexBefore = fs.readFileSync(path.join(a, '.git', 'index'));
    const statusBefore = g(a, ['status', '--porcelain']);
    const tree = await workingTree(a, tempDir('tmp'));
    const names = g(a, ['ls-tree', '-r', '--name-only', tree]).split('\n');
    expect(names).toEqual(expect.arrayContaining(['new.txt', 'src/tides.txt', '.gitignore', '.gitattributes']));
    expect(names).not.toContain('build/out.o');
    expect(g(a, ['show', `${tree}:src/tides.txt`])).toBe('changed');
    expect(fs.readFileSync(path.join(a, '.git', 'index')).equals(indexBefore)).toBe(true);
    expect(g(a, ['status', '--porcelain'])).toBe(statusBefore);
    expect(g(a, ['rev-parse', 'HEAD'])).toBe(first);
  });

  it('the runner refuses work past its queue instead of starting more, and every slot is given back', { timeout: 60_000 }, async () => {
    const dir = tempDir('git-busy');
    const total = GIT_LIMITS.running + GIT_LIMITS.waiting + 4;
    const results = await Promise.allSettled(Array.from({ length: total }, () => git(dir, ['--version'])));
    const busy = results.filter((r) => r.status === 'rejected' && r.reason instanceof GitError && r.reason.code === 'busy').length;
    expect(busy).toBeGreaterThanOrEqual(4);
    expect(results.filter((r) => r.status === 'fulfilled').length).toBe(total - busy);
    expect(gitLoad()).toEqual({ running: 0, waiting: 0 });
  });

  it('the display patch names a binary change and shows text changes', { timeout: 10_000 }, () => {
    const patch = Buffer.from([
      'diff --git a/x.txt b/x.txt', 'index 1..2 100644', '--- a/x.txt', '+++ b/x.txt', '@@ -1 +1 @@', '-old', '+new',
      'diff --git a/y.bin b/y.bin', 'new file mode 100644', 'index 0..3', 'GIT binary patch', 'literal 3', 'zcmZQzWMXFE', '', 'literal 0', 'HcmV?d00001', '',
      'diff --git a/z.txt b/z.txt', '--- a/z.txt', '+++ b/z.txt', '@@ -1 +1 @@', '-a', '+b', '',
    ].join('\n'));
    const shown = displayPatch(patch);
    expect(shown.binary).toBe(1);
    expect(shown.text).toContain('+new');
    expect(shown.text).toContain('Binary file changed (not shown).');
    expect(shown.text).not.toContain('zcmZQzWMXFE');
    expect(shown.text).toContain('+b');
  });
});
