import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { LatticeDb } from '../db/lattice-db.js';
import { gitExecutable } from '../lib/git-safety.js';
import { WorktreePrepPool } from './worktree-pool.js';
import { WorktreeService, type AgentWorktree } from './worktrees.js';

// Removing an agent's copy (docs/DECISIONS.md, 2026-12-22, after a review: an ignored file written just after the last check went with its folder).
let dir: string, repo: string, trees: WorktreeService;
const git = (cwd: string, ...args: string[]): string => {
  const r = spawnSync(gitExecutable()!, ['-c', 'user.name=T', '-c', 'user.email=t@example.com', '-c', 'core.autocrlf=false', ...args], { cwd, encoding: 'utf8', windowsHide: true, timeout: 15_000 });
  if (r.status !== 0) throw Error(`git ${args.join(' ')}: ${r.stderr}`);
  return r.stdout.trim();
};
const service = () => new WorktreeService({ root: path.join(dir, 'trees') });
const make = (handle = 'one') => trees.ensure({ projectRoot: repo, teamKey: 'team', handle });
const put = (at: string, file: string, text = 'keep this') => { const f = path.join(at, file); fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, text); return f; };
const asideOf = (wt: AgentWorktree) => `${wt.path}.removing`;
/** Something writes right after the first look found the copy unchanged. */
const afterTheCheck = (fn: (wt: AgentWorktree) => void) => { const look = trees.untouched.bind(trees); return vi.spyOn(trees, 'untouched').mockImplementationOnce(async (wt) => { const same = await look(wt); fn(wt); return same; }); };
const gone = (wt: AgentWorktree) => { expect([wt.path, asideOf(wt), `${wt.path}.json`].filter((p) => fs.existsSync(p))).toEqual([]); expect(git(repo, 'branch', '--list', wt.branch)).toBe(''); expect(git(repo, 'worktree', 'list', '--porcelain').match(/^worktree /gm)).toHaveLength(1); };
const whole = (wt: AgentWorktree) => { expect(fs.existsSync(asideOf(wt))).toBe(false); expect(fs.existsSync(`${wt.path}.json`)).toBe(true); expect(git(wt.path, 'rev-parse', '--abbrev-ref', 'HEAD')).toBe(wt.branch); expect(fs.readFileSync(path.join(wt.path, 'src', 'deep', 'a.ts'), 'utf8')).toBe('export const a = 1;\n'); };

beforeEach(() => {
  dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'aos-removal-'))); repo = path.join(dir, 'repo');
  for (const [f, text] of [['.gitignore', 'dist/\n*.log\n'], ['README.md', '# One\n'], ['src/deep/a.ts', 'export const a = 1;\n']] as const) put(repo, f, text);
  git(repo, 'init', '-b', 'main'); git(repo, 'add', '.'); git(repo, 'commit', '-m', 'first'); trees = service();
});
afterEach(() => { vi.restoreAllMocks(); fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }); });
/** A batch file that is CRLF on disk under an LF rule, which Git by itself calls modified. */
const crlf = () => { put(repo, '.gitattributes', '* text=auto eol=lf\n'); put(repo, 'run.bat', '@echo off\r\n'); git(repo, 'add', '.'); git(repo, 'commit', '-m', 'rules'); };

describe.each([['ordinary line endings', () => undefined], ['a CRLF file under an LF rule', crlf]])('removing a copy of a project with %s', (_, prepare) => {
  beforeEach(prepare);
  it('takes all of an unchanged one', async () => {
    const wt = await make(); fs.mkdirSync(path.join(wt.path, 'empty', 'folder'), { recursive: true });
    expect(await trees.discard(wt)).toEqual({ outcome: 'removed' }); gone(wt);
  });
  it.each([['ignored', 'dist/report.txt'], ['ignored, at the top', 'debug.log'], ['untracked', 'notes/late.md']])('keeps an %s file written just after the check, and the copy with it', async (_kind, file) => {
    const wt = await make(); let late = ''; afterTheCheck((w) => { late = put(w.path, file); });
    expect(await trees.discard(wt)).toMatchObject({ outcome: 'kept' });
    expect(fs.readFileSync(late, 'utf8')).toBe('keep this'); whole(wt);
    trees = service(); expect(await trees.discard(wt)).toMatchObject({ outcome: 'kept' }); expect(fs.readFileSync(late, 'utf8')).toBe('keep this'); // the next start tries again
    fs.rmSync(late); if (file.includes('/')) fs.rmdirSync(path.dirname(late)); expect(await trees.discard(wt)).toEqual({ outcome: 'removed' }); gone(wt);
  });
  it('keeps an edit made just after the check', async () => {
    const wt = await make(); afterTheCheck((w) => { put(w.path, 'README.md', '# Two\n'); });
    expect(await trees.discard(wt)).toMatchObject({ outcome: 'kept' }); expect(fs.readFileSync(path.join(wt.path, 'README.md'), 'utf8')).toBe('# Two\n'); whole(wt);
  });
});

describe('a copy that something still uses', () => {
  const inUse = async (wt: AgentWorktree) => { expect(await trees.discard(wt)).toMatchObject({ outcome: 'kept', detail: expect.stringContaining('program') as string }); whole(wt); };
  it.runIf(process.platform === 'win32')('stays while a file in it is open, or a program works in it', async () => {
    const wt = await make(), h = fs.openSync(path.join(wt.path, 'README.md'), 'a'); await inUse(wt); fs.closeSync(h);
    const child = spawn(process.execPath, ['-e', 'console.log(1);setTimeout(()=>{},20000)'], { cwd: path.join(wt.path, 'src'), windowsHide: true }); await new Promise((r) => child.stdout.once('data', r));
    await inUse(wt); const ended = new Promise((r) => child.once('close', r)); child.kill(); await ended;
    expect(await trees.discard(wt)).toEqual({ outcome: 'removed' }); gone(wt);
  });
  it('goes when its longest path only just fits', async () => {
    const wt = await make(), room = 256 - wt.path.length - 1; await trees.discard(wt); // what is left of Windows' 260 characters
    const rel = Array.from({ length: Math.ceil(room / 40) }, (_, i) => 'd'.repeat(39 - (i % 2))).join('/').slice(0, room - 6).replace(/\/$/, 'd') + '/f.txt'; put(repo, rel, 'x'); git(repo, '-c', 'core.longpaths=true', 'add', '.'); git(repo, 'commit', '-m', 'deep');
    const deep = await make(); expect(path.join(deep.path, rel).length).toBeGreaterThan(250); expect(await trees.discard(deep)).toEqual({ outcome: 'removed' }); gone(deep);
  });
  it('stays when its owner locked it in Git', async () => { const wt = await make(); git(repo, 'worktree', 'lock', wt.path); expect(await trees.discard(wt)).toMatchObject({ outcome: 'kept' }); whole(wt); });
  it('keeps what is written while its files are being deleted, at the copy’s place', async () => {
    const wt = await make(), unlink = fs.promises.unlink.bind(fs.promises); let once = true;
    vi.spyOn(fs.promises, 'unlink').mockImplementation(async (f) => { if (once) { once = false; put(asideOf(wt), 'dist/late.txt'); } return unlink(f); });
    expect(await trees.discard(wt)).toMatchObject({ outcome: 'kept' }); expect(fs.readFileSync(path.join(wt.path, 'dist', 'late.txt'), 'utf8')).toBe('keep this'); expect(git(repo, 'branch', '--list', wt.branch)).not.toBe('');
  });
  it('keeps what is written at its old place while it goes, with its record', async () => {
    const wt = await make(), unlink = fs.promises.unlink.bind(fs.promises); let once = true, late = '';
    vi.spyOn(fs.promises, 'unlink').mockImplementation(async (f) => { if (once) { once = false; late = put(wt.path, 'dist/late.txt'); } return unlink(f); });
    expect(await trees.discard(wt)).toMatchObject({ outcome: 'kept' }); expect(fs.readFileSync(late, 'utf8')).toBe('keep this'); expect(fs.existsSync(`${wt.path}.json`)).toBe(true); expect(git(repo, 'branch', '--list', wt.branch)).not.toBe('');
  });
});

describe('a removal that the end of the app cut short', () => {
  it('is finished at the next start', async () => { const wt = await make(); fs.renameSync(wt.path, asideOf(wt)); fs.rmSync(path.join(asideOf(wt), 'README.md')); trees = service(); expect(await trees.discard(wt)).toEqual({ outcome: 'removed' }); gone(wt); });
  it('puts the copy back when it holds something else', async () => {
    const wt = await make(); fs.renameSync(wt.path, asideOf(wt)); put(asideOf(wt), 'dist/late.txt'); trees = service();
    expect(await trees.discard(wt)).toMatchObject({ outcome: 'kept' }); expect(fs.readFileSync(path.join(wt.path, 'dist', 'late.txt'), 'utf8')).toBe('keep this'); whole(wt);
  });
  it('is finished for a spare too, and one that got a late file waits for a person', async () => {
    fs.mkdirSync(path.join(dir, 'data')); const db = LatticeDb.open(path.join(dir, 'data'));
    try {
      const pool = () => new WorktreePrepPool(db, trees, { repositories: { r: repo }, limits: { maxPreparedPerRepo: 3, maxTotalPrepared: 3 } }), start = () => pool().reconcilePoolOnStartup({ onlyUnownedPending: true, discardUnclaimedPrepared: true });
      const [a, b, c] = (await pool().warmPool({ repositoryKey: 'r', count: 3 })).prepared; vi.spyOn(console, 'warn').mockImplementation(() => undefined);
      for (const x of [a!, c!]) fs.renameSync(x.worktreePath, `${x.worktreePath}.removing`); put(`${c!.worktreePath}.removing`, 'dist/late.txt'); const look = trees.untouched.bind(trees);
      vi.spyOn(trees, 'untouched').mockImplementation(async (w) => { const same = await look(w); if (w.path === b!.worktreePath && !fs.existsSync(path.join(w.path, 'dist'))) put(w.path, 'dist/late.txt'); return same; });
      await start(); const state = (id: string) => pool().getEntry(id)?.poolState; expect([a!, b!, c!].map((x) => state(x.id))).toEqual(['archived', 'dirty', 'dirty']);
      trees = service(); await start(); for (const x of [b!, c!]) { expect(state(x.id)).toBe('dirty'); expect(fs.readFileSync(path.join(x.worktreePath, 'dist', 'late.txt'), 'utf8')).toBe('keep this'); fs.rmSync(path.join(x.worktreePath, 'dist'), { recursive: true }); }
      await start(); expect([b!, c!].map((x) => state(x.id))).toEqual(['archived', 'archived']);
      expect(fs.readdirSync(path.dirname(a!.worktreePath)).filter((n) => n.startsWith(path.basename(a!.worktreePath)))).toEqual([]);
    } finally { db.close(); }
  }, 30_000);
});

// The app's work folders moved out of AppData (docs/DECISIONS.md, 2026-12-30); agents made before that keep the folder they have.
describe('after the default folder moved', () => {
  const moved = () => new WorktreeService({ root: path.join(dir, 'new-trees'), earlierRoots: [path.join(dir, 'trees')] });
  it('an earlier teammate keeps its copy, a new one gets the new folder, and both can be removed', async () => {
    const before = await make('one'); trees = moved();
    expect((await make('one')).path).toBe(before.path);
    expect(await trees.locate({ projectRoot: repo, teamKey: 'team', handle: 'one' })).toEqual({ path: before.path, branch: before.branch });
    const after = await make('two'); expect(after.path.startsWith(path.join(dir, 'new-trees'))).toBe(true);
    const common = await trees.repoCommonDir(repo); expect(trees.repoFolders(repo, common!)).toEqual([path.dirname(after.path), path.dirname(before.path)]);
    expect(await trees.discard(after)).toEqual({ outcome: 'removed' });
    expect(await trees.discard(before)).toEqual({ outcome: 'removed' }); gone(before);
    // gone from the earlier folder, so the same teammate starts again in the new one
    expect((await make('one')).path.startsWith(path.join(dir, 'new-trees'))).toBe(true);
  });
  it('a folder under neither is still not its own', async () => {
    trees = moved(); expect(await trees.discard({ path: path.join(dir, 'elsewhere', 'x'), branch: 'agentic-os/x/y' })).toMatchObject({ outcome: 'kept' });
  });
});
