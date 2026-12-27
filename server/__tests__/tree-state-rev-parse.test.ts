import { describe, it, expect, afterAll, vi } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import type * as ChildProcesses from 'node:child_process';

/**
 * The repository look (git.ts treeState) asks for the root and the git directory in one rev-parse (package G, item 6):
 * `rev-parse --show-toplevel --git-dir` prints what `--show-toplevel` and `--git-dir` print, a line each, and fails where
 * `--show-toplevel` fails. What the look reports from them (its root, a merge or rebase in progress, found in the git
 * directory, a linked worktree's included) is checked here against git's own separate answers, and each look's rev-parse
 * calls are counted.
 */
const calls = vi.hoisted(() => [] as string[][]);
vi.mock('node:child_process', async (original) => {
  const actual = await original<typeof ChildProcesses>();
  const spawnSync = ((file: string, args: string[], ...rest: unknown[]) => { if (Array.isArray(args)) calls.push(args.map(String)); return (actual.spawnSync as (...a: unknown[]) => unknown)(file, args, ...rest); }) as typeof actual.spawnSync;
  const mocked = { ...actual, spawnSync };
  return { ...mocked, default: mocked };
});

import { execFileSync } from 'node:child_process';
import { treeState } from '../lib/git.js';
import { tmpDir } from './helpers.js';

const root = tmpDir('aos-tree-rev-parse-');
afterAll(() => fs.rmSync(root, { recursive: true, force: true }));
const run = (cwd: string, ...args: string[]) => execFileSync('git', ['-c', 'user.name=fixture', '-c', 'user.email=fixture@example.invalid', '-c', 'commit.gpgsign=false', ...args], { cwd, encoding: 'utf8', windowsHide: true }).replace(/\r?\n$/, '');
/** git's own separate answers, as the look asked them before. */
const separately = (dir: string) => ({ top: path.resolve(run(dir, 'rev-parse', '--show-toplevel')), gitDir: path.resolve(dir, run(dir, 'rev-parse', '--git-dir')) });
/** The rev-parse calls one look makes. */
function look(dir: string | undefined) {
  calls.length = 0;
  const state = treeState(dir);
  return { state, revParse: calls.filter(a => a.includes('rev-parse')).map(a => a.slice(a.indexOf('rev-parse'))) };
}

const repo = path.join(root, 'repo'), unborn = path.join(root, 'unborn'), plain = path.join(root, 'plain'), worktree = path.join(root, 'wt'), bare = path.join(root, 'bare.git');
fs.mkdirSync(repo); run(repo, 'init', '-q'); fs.writeFileSync(path.join(repo, 'a.txt'), 'one'); run(repo, 'add', 'a.txt'); run(repo, 'commit', '-q', '-m', 'one');
fs.mkdirSync(path.join(repo, 'sub')); fs.writeFileSync(path.join(repo, 'a.txt'), 'changed');
fs.mkdirSync(unborn); run(unborn, 'init', '-q');
fs.mkdirSync(plain);
run(repo, 'worktree', 'add', '-q', worktree);
fs.mkdirSync(bare); run(bare, 'init', '-q', '--bare');

describe('the repository look\'s root and git directory, in one rev-parse', () => {
  it('a repository: the root git reports, its changes, and two rev-parse calls where there were three', () => {
    const { state, revParse } = look(repo);
    expect(state?.root).toBe(separately(repo).top);
    expect(state).toMatchObject({ dirty: 1, files: [{ path: 'a.txt', status: ' M' }] });
    expect(state?.inProgress).toBeUndefined();
    expect(revParse).toEqual([['rev-parse', '--show-toplevel', '--git-dir'], ['rev-parse', '--verify', '-q', 'HEAD']]);
    // the same repository looked at again gives the same fingerprint
    expect(look(repo).state?.tree).toBe(state?.tree);
  });

  it('a merge in progress is found in the git directory, a linked worktree\'s included', () => {
    for (const dir of [repo, worktree]) {
      const { gitDir } = separately(dir);
      fs.writeFileSync(path.join(gitDir, 'MERGE_HEAD'), run(repo, 'rev-parse', 'HEAD') + '\n');
      try {
        const { state } = look(dir);
        expect([state?.root, state?.inProgress]).toEqual([separately(dir).top, 'merge']);
      } finally { fs.rmSync(path.join(gitDir, 'MERGE_HEAD')); }
      expect(look(dir).state?.inProgress).toBeUndefined();
    }
    // the worktree's git directory is not under its own folder: it is the main repository's .git/worktrees/<name>
    expect(separately(worktree).gitDir.toLowerCase()).toContain(`${path.sep}worktrees${path.sep}`.toLowerCase());
  });

  it('an unborn repository is looked at as before; a subfolder, a plain folder and a bare repository are not', () => {
    const fresh = look(unborn);
    expect(fresh.state).toMatchObject({ root: separately(unborn).top, dirty: 0 });
    expect(fresh.state?.headFull).toBeUndefined();
    expect(look(path.join(repo, 'sub')).state).toBeUndefined();
    const outside = look(plain);
    expect(outside.state).toBeUndefined();
    expect(outside.revParse).toEqual([['rev-parse', '--show-toplevel', '--git-dir']]);
    expect(look(bare).state).toBeUndefined();
    expect(look(path.join(root, 'missing')).revParse).toEqual([]);
    expect(look(undefined).state).toBeUndefined();
  });
});
