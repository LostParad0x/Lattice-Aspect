import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { readLatticeSchemaMarker } from '../db/data-schema.js';
import { LatticeDb } from '../db/lattice-db.js';
import { gitExecutable } from '../lib/git-safety.js';
import { WorktreePrepPool } from './worktree-pool.js';
import { WorktreePoolCoordinator } from './worktree-pool-coordinator.js';
import { isFailClosedWorktreeError, unsafePath, WorktreeService } from './worktrees.js';

interface TestFixture {
  readonly baseDir: string;
  readonly dataDir: string;
  readonly db: LatticeDb;
  readonly worktrees: WorktreeService;
  readonly repoDir: string;
  readonly repoDir2: string;
}

const activeFixtures: TestFixture[] = [];

function runGit(cwd: string, args: string[]): string {
  const exe = gitExecutable();
  if (!exe) throw new Error('git executable not available for test fixture');
  const res = spawnSync(exe, args, {
    cwd,
    encoding: 'utf8',
    windowsHide: true,
    timeout: 15_000,
    env: {
      ...process.env,
      GIT_TERMINAL_PROMPT: '0',
      GIT_AUTHOR_NAME: 'Test Author',
      GIT_AUTHOR_EMAIL: 'test@example.com',
      GIT_COMMITTER_NAME: 'Test Author',
      GIT_COMMITTER_EMAIL: 'test@example.com',
    },
  });
  if (res.status !== 0) {
    throw new Error(`git ${args.join(' ')} failed (${res.status}): ${res.stderr || res.stdout}`);
  }
  return res.stdout.trim();
}

function initTempGitRepo(dir: string, initialFiles: Record<string, string>): void {
  fs.mkdirSync(dir, { recursive: true });
  runGit(dir, ['init', '-b', 'main']);
  runGit(dir, ['config', 'core.autocrlf', 'false']);
  for (const [rel, content] of Object.entries(initialFiles)) {
    const full = path.join(dir, rel);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, content, 'utf8');
  }
  runGit(dir, ['add', '.']);
  runGit(dir, ['commit', '-m', 'initial commit']);
}

function createFixture(opts: { sourceCheckout?: boolean } = {}): TestFixture {
  const baseDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lattice-wp5-pool-'));
  const dataDir = path.join(baseDir, 'data');
  const wtRoot = path.join(baseDir, 'worktrees');
  const repoDir = path.join(baseDir, 'repo-alpha');
  const repoDir2 = path.join(baseDir, 'repo-beta');
  fs.mkdirSync(dataDir, { recursive: true });

  initTempGitRepo(repoDir, {
    '.gitignore': 'node_modules/\n',
    'README.md': '# Alpha\n',
    'src/sample.ts': [
      'export const a = 1;',
      'export const b = 2;',
      'export const c = 3;',
      'export const d = 4;',
      'export const e = 5;',
      'export const f = 6;',
      'export const g = 7;',
      'export const h = 8;',
      '',
    ].join('\n'),
  });
  initTempGitRepo(repoDir2, { 'README.md': '# Beta\n' });

  const db = LatticeDb.open(dataDir);
  const worktrees = new WorktreeService({
    root: wtRoot,
    ...(opts.sourceCheckout ? { sourceCheckout: () => repoDir } : {}),
  });
  const fixture: TestFixture = { baseDir, dataDir, db, worktrees, repoDir, repoDir2 };
  activeFixtures.push(fixture);
  return fixture;
}

afterEach(() => {
  vi.restoreAllMocks();
  while (activeFixtures.length) {
    const f = activeFixtures.pop()!;
    try { f.db.close(); } catch {}
    // Unlink any test node_modules junctions before recursive cleanup so real targets are untouched.
    try { fs.rmSync(f.baseDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }); } catch {}
  }
});

describe('WorktreePrepPool (WP-5)', () => {
  it('keeps the branch and recovery record when a commit races folder removal', async () => {
    const f = createFixture();
    const pool = new WorktreePrepPool(f.db, f.worktrees, { repositories: { alpha: f.repoDir } });
    const [row] = (await pool.warmPool({ repositoryKey: 'alpha', count: 1 })).prepared;
    const inspect = f.worktrees.untouched.bind(f.worktrees);
    vi.spyOn(f.worktrees, 'untouched').mockImplementationOnce(async wt => {
      const clean = await inspect(wt);
      runGit(wt.path, ['commit', '--allow-empty', '-m', 'late commit']);
      return clean;
    });
    expect((await pool.drainUnclaimedPrepared()).keptDirty).toEqual([row!.id]);
    expect(fs.existsSync(path.join(row!.worktreePath, 'README.md'))).toBe(true); // seen by the second look, so the copy went back
    expect((await pool.reconcilePoolOnStartup({ onlyUnownedPending: true })).recoveredToArchived).toEqual([]);
    expect(pool.getEntry(row!.id)?.poolState).toBe('dirty');
    expect(runGit(f.repoDir, ['log', '-1', '--format=%s', row!.branch])).toBe('late commit');
    expect(fs.existsSync(row!.worktreePath + '.json')).toBe(true);
  }, 60_000);

  it('keeps the branch when it moves after its folder is gone', async () => {
    const f = createFixture();
    const pool = new WorktreePrepPool(f.db, f.worktrees, { repositories: { alpha: f.repoDir } });
    const [row] = (await pool.warmPool({ repositoryKey: 'alpha', count: 1 })).prepared;
    const svc = f.worktrees as unknown as { run: (cwd: string, args: string[], opts?: unknown) => Promise<unknown> }, run = svc.run.bind(f.worktrees);
    svc.run = async (cwd, args, opts) => {
      if (args[0] === 'worktree' && args[1] === 'remove') runGit(f.repoDir, ['update-ref', `refs/heads/${row!.branch}`, runGit(f.repoDir, ['commit-tree', '-m', 'late commit', '-p', row!.branch, `${row!.branch}^{tree}`])]);
      return run(cwd, args, opts);
    };
    expect((await pool.drainUnclaimedPrepared()).keptDirty).toEqual([row!.id]);
    svc.run = run;
    expect(fs.existsSync(row!.worktreePath)).toBe(false);
    expect((await pool.reconcilePoolOnStartup({ onlyUnownedPending: true })).recoveredToArchived).toEqual([]);
    expect(runGit(f.repoDir, ['log', '-1', '--format=%s', row!.branch])).toBe('late commit');
    expect(fs.existsSync(row!.worktreePath + '.json')).toBe(true);
  }, 60_000);

  it('retires only confirmed missing recovery entries, even with pooling off', async () => {
    const f = createFixture();
    const pool = new WorktreePrepPool(f.db, f.worktrees, { repositories: { alpha: f.repoDir } });
    const [gone, kept] = (await pool.warmPool({ repositoryKey: 'alpha', count: 2 })).prepared;
    f.db.rawDb.prepare("UPDATE worktree_pool_entries SET pool_state = 'broken'").run();
    const file = path.join(kept!.worktreePath, 'draft');
    fs.writeFileSync(file, 'keep this');
    runGit(f.repoDir, ['worktree', 'remove', gone!.worktreePath]);
    const marker = `${gone!.worktreePath}.unresolved.json`;
    fs.writeFileSync(marker, '{}');
    expect(pool.hasUnownedPendingEntries()).toBe(true);
    const recover = () => pool.reconcilePoolOnStartup({ onlyUnownedPending: true, discardUnclaimedPrepared: true });
    expect((await recover()).recoveredToArchived).toEqual([]);
    fs.unlinkSync(marker);
    expect((await recover()).recoveredToArchived).toEqual([gone!.id]);
    expect(pool.getEntry(kept!.id)?.poolState).toBe('broken');
    expect(runGit(f.repoDir, ['rev-parse', gone!.branch])).toBe(gone!.baseCommitSha);
    fs.unlinkSync(path.join(kept!.worktreePath, '.git'));
    f.db.rawDb.prepare("UPDATE worktree_pool_entries SET pool_state = 'dirty' WHERE id = ?").run(kept!.id);
    expect((await recover()).recoveredToArchived).toEqual([]);
    expect(fs.readFileSync(file, 'utf8')).toBe('keep this');
    expect(pool.getEntry(kept!.id)?.poolState).toBe('dirty');
  }, 60_000);

  it('clears an untouched copy whose bytes the project’s own Git attributes would rewrite, and keeps one changed at the last moment', async () => {
    const f = createFixture();
    // Harbor Echo keeps batch files as CRLF under an eol rule. Git LFS works through a clean filter like this one.
    runGit(f.repoDir, ['config', 'filter.fake.clean', 'tr a-z A-Z']);
    fs.writeFileSync(path.join(f.repoDir, '.gitattributes'), '* text=auto eol=lf\n*.bat text eol=crlf\n*.dat filter=fake\n');
    fs.writeFileSync(path.join(f.repoDir, 'Release app.bat'), '@echo off\r\necho hi\r\n');
    fs.writeFileSync(path.join(f.repoDir, 'model.dat'), 'abc\n');
    runGit(f.repoDir, ['add', '.']);
    runGit(f.repoDir, ['commit', '-m', 'attributes']);
    const pool = new WorktreePrepPool(f.db, f.worktrees, { repositories: { alpha: f.repoDir } });
    const [clean, late] = (await pool.warmPool({ repositoryKey: 'alpha', count: 2 })).prepared;
    expect(runGit(clean!.worktreePath, ['status', '--porcelain'])).toContain('Release app.bat');
    const inspect = f.worktrees.untouched.bind(f.worktrees);
    vi.spyOn(f.worktrees, 'untouched').mockImplementation(async wt => {
      const same = await inspect(wt);
      if (wt.path === late!.worktreePath) fs.writeFileSync(path.join(wt.path, 'late.txt'), 'keep this');
      return same;
    });
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    expect(await pool.drainUnclaimedPrepared()).toMatchObject({ removed: [clean!.id], keptDirty: [late!.id] });
    expect(fs.existsSync(clean!.worktreePath)).toBe(false);
    expect(runGit(f.repoDir, ['branch', '--list', clean!.branch])).toBe('');
    expect(fs.readFileSync(path.join(late!.worktreePath, 'late.txt'), 'utf8')).toBe('keep this');
  }, 60_000);

  it('goes on to the next copy when one can’t be removed, and tries that one again at the next start', async () => {
    const f = createFixture();
    const pool = new WorktreePrepPool(f.db, f.worktrees, { repositories: { alpha: f.repoDir, beta: f.repoDir2 } });
    const [stuck] = (await pool.warmPool({ repositoryKey: 'alpha', count: 1 })).prepared;
    const [other] = (await pool.warmPool({ repositoryKey: 'beta', count: 1 })).prepared;
    const discard = f.worktrees.discard.bind(f.worktrees);
    let inUse = true;
    vi.spyOn(f.worktrees, 'discard').mockImplementation(async rec => {
      if (inUse && rec.path === stuck!.worktreePath) throw new Error('git worktree failed: file in use');
      return discard(rec);
    });
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const start = () => pool.reconcilePoolOnStartup({ discardUnclaimedPrepared: true, onlyUnownedPending: true });
    expect(await start()).toMatchObject({ recoveredToDirty: [stuck!.id], removedUnclaimedPrepared: [other!.id] });
    expect(pool.getEntry(stuck!.id)?.poolState).toBe('dirty');
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('file in use'));
    expect((await start()).preservedActive).toEqual([stuck!.id]);
    inUse = false;
    expect((await start()).recoveredToArchived).toEqual([stuck!.id]);
    expect(fs.existsSync(stuck!.worktreePath)).toBe(false);
  }, 60_000);

  it('preserves changed, staged-only, untracked, ignored and independently committed spares, including an empty commit', async () => {
    const f = createFixture();
    const pool = new WorktreePrepPool(f.db, f.worktrees, {
      repositories: { alpha: f.repoDir }, limits: { maxPreparedPerRepo: 6 },
    });
    const rows = (await pool.warmPool({ repositoryKey: 'alpha', count: 6 })).prepared;
    const dirs = rows.map(r => r.worktreePath);
    fs.writeFileSync(path.join(dirs[0]!, 'README.md'), 'unstaged');
    fs.writeFileSync(path.join(dirs[1]!, 'README.md'), 'in the index');
    runGit(dirs[1]!, ['add', 'README.md']);
    fs.writeFileSync(path.join(dirs[1]!, 'README.md'), '# Alpha\n');
    fs.writeFileSync(path.join(dirs[2]!, 'notes'), 'untracked');
    fs.mkdirSync(path.join(dirs[3]!, 'node_modules'));
    fs.writeFileSync(path.join(dirs[3]!, 'node_modules', 'notes'), 'ignored');
    runGit(dirs[4]!, ['commit', '--allow-empty', '-m', 'independent']);
    fs.writeFileSync(path.join(dirs[5]!, 'README.md'), 'committed');
    runGit(dirs[5]!, ['commit', '-am', 'independent']);
    const heads = dirs.map(dir => runGit(dir, ['rev-parse', 'HEAD']));
    expect((await pool.drainUnclaimedPrepared()).keptDirty.sort()).toEqual(rows.map(r => r.id).sort());
    expect(dirs.map(dir => runGit(dir, ['rev-parse', 'HEAD']))).toEqual(heads);
    expect(runGit(dirs[1]!, ['show', ':README.md'])).toBe('in the index');
    expect(fs.readFileSync(path.join(dirs[3]!, 'node_modules', 'notes'), 'utf8')).toBe('ignored');
  }, 90_000);

  it('does not replace a branch retained after its checkout disappeared', async () => {
    const f = createFixture(), input = { projectRoot: f.repoDir, teamKey: 'kept', handle: 'builder' };
    const wt = await f.worktrees.ensure(input);
    runGit(wt.path, ['commit', '--allow-empty', '-m', 'keep']);
    const head = runGit(wt.path, ['rev-parse', 'HEAD']);
    runGit(f.repoDir, ['worktree', 'remove', wt.path]);
    await expect(f.worktrees.ensure(input)).rejects.toThrow();
    expect(runGit(f.repoDir, ['rev-parse', wt.branch])).toBe(head);
  }, 30_000);

  it('finishes active preparation, cancels queued slots and recovers a deferred drain with pooling off', async () => {
    const f = createFixture();
    const pool = new WorktreePrepPool(f.db, f.worktrees, {
      limits: { maxConcurrentPrep: 1 }, repositories: { alpha: f.repoDir },
    });
    const ensure = f.worktrees.ensure.bind(f.worktrees);
    const started = vi.spyOn(f.worktrees, 'ensure').mockImplementation(async (...args) => {
      const prepared = await ensure(...args);
      pool.stopPreparing();
      return prepared;
    });
    const result = await pool.warmPool({ repositoryKey: 'alpha', count: 2 });
    expect(started).toHaveBeenCalledTimes(1);
    expect(result.prepared).toHaveLength(1);
    const spare = result.prepared[0]!;
    expect(await pool.drainUnclaimedPrepared(() => true)).toMatchObject({ deferred: 1, removed: [] });
    expect(pool.getEntry(spare.id)?.poolState).toBe('prepared');
    expect(fs.existsSync(spare.worktreePath)).toBe(true);
    f.db.close();
    const db = LatticeDb.open(f.dataDir);
    try {
      const next = new WorktreePrepPool(db, f.worktrees, { repositories: { alpha: f.repoDir } });
      const report = await next.reconcilePoolOnStartup({ onlyUnownedPending: true, discardUnclaimedPrepared: true });
      expect(report.removedUnclaimedPrepared).toEqual([spare.id]);
      expect(fs.existsSync(spare.worktreePath)).toBe(false);
      expect(next.status().entries).toEqual([]);
    } finally { db.close(); }
  }, 60_000);

  it('joins both repository removals even if one fails first', async () => {
    const f = createFixture();
    const pool = new WorktreePrepPool(f.db, f.worktrees, { repositories: { alpha: f.repoDir, beta: f.repoDir2 } });
    const [first] = (await pool.warmPool({ repositoryKey: 'alpha', count: 1 })).prepared;
    const [second] = (await pool.warmPool({ repositoryKey: 'beta', count: 1 })).prepared;
    const discard = f.worktrees.discard.bind(f.worktrees);
    vi.spyOn(f.worktrees, 'discard').mockImplementation(async rec => {
      if (rec.path === first!.worktreePath) throw new Error('interrupted');
      return discard(rec);
    });
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    expect(await pool.drainUnclaimedPrepared()).toMatchObject({ removed: [second!.id], keptDirty: [first!.id] });
    expect(pool.getEntry(first!.id)?.poolState).toBe('dirty');
    expect(pool.getEntry(second!.id)?.poolState).toBe('archived');
    expect(fs.existsSync(second!.worktreePath)).toBe(false);
  }, 60_000);

  it('keeps a copy for review after a failed Git removal and rechecks edits on restart', async () => {
    const f = createFixture();
    const pool = new WorktreePrepPool(f.db, f.worktrees, { repositories: { alpha: f.repoDir } });
    const [spare] = (await pool.warmPool({ repositoryKey: 'alpha', count: 1 })).prepared;
    vi.spyOn(f.worktrees, 'discard').mockRejectedValueOnce(new Error('interrupted'));
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    expect(await pool.drainUnclaimedPrepared()).toMatchObject({ removed: [], keptDirty: [spare!.id] });
    expect(pool.getEntry(spare!.id)?.poolState).toBe('dirty');
    const file = path.join(spare!.worktreePath, 'preserve.txt');
    fs.writeFileSync(file, 'written after Quit');
    await pool.reconcilePoolOnStartup({ onlyUnownedPending: true, discardUnclaimedPrepared: true });
    expect(pool.getEntry(spare!.id)?.poolState).toBe('dirty');
    expect(fs.readFileSync(file, 'utf8')).toBe('written after Quit');
  }, 60_000);

  it('enforces maxPreparedPerRepo, maxTotalPrepared, maxConcurrentPrep, and maxAgeMs eviction', async () => {
    const f = createFixture();
    let nowMs = Date.parse('2026-12-03T10:00:00.000Z');
    const pool = new WorktreePrepPool(f.db, f.worktrees, {
      limits: {
        maxPreparedPerRepo: 2,
        maxTotalPrepared: 3,
        maxConcurrentPrep: 1,
        maxAgeMs: 60_000,
      },
      repositories: { 'repo-alpha': f.repoDir, 'repo-beta': f.repoDir2 },
      now: () => new Date(nowMs),
    });

    // Track peak concurrency against WorktreeService.ensure.
    let inFlight = 0;
    let peak = 0;
    const origEnsure = f.worktrees.ensure.bind(f.worktrees);
    f.worktrees.ensure = async (input) => {
      inFlight += 1;
      peak = Math.max(peak, inFlight);
      try {
        return await origEnsure(input);
      } finally {
        inFlight -= 1;
      }
    };

    // Request 4 for repo-alpha: clamped to maxPreparedPerRepo = 2.
    const warmA = await pool.warmPool({ repositoryKey: 'repo-alpha', count: 4 });
    expect(warmA.prepared).toHaveLength(2);
    expect(warmA.skippedDueToBounds).toBe(2);
    expect(peak).toBe(1);

    // Request 2 for repo-beta: clamped to remaining maxTotalPrepared = 1 (total 3).
    const warmB = await pool.warmPool({ repositoryKey: 'repo-beta', count: 2 });
    expect(warmB.prepared).toHaveLength(1);
    expect(warmB.skippedDueToBounds).toBe(1);

    const st = pool.status();
    expect(st.counts.prepared).toBe(3);
    expect(st.byRepository['repo-alpha']?.prepared).toBe(2);
    expect(st.byRepository['repo-beta']?.prepared).toBe(1);

    // Advance clock past maxAgeMs -> evictStalePrepared archives all idle entries cleanly.
    nowMs += 65_000;
    const evicted = await pool.evictStalePrepared();
    expect(evicted).toHaveLength(3);
    expect(pool.status().counts.prepared).toBe(0);
    expect(pool.status({ includeArchived: true }).counts.archived).toBe(3);
    for (const entry of [...warmA.prepared, ...warmB.prepared]) {
      expect(fs.existsSync(entry.worktreePath)).toBe(false);
    }
  }, 60_000);

  it('fences single-owner claims atomically so concurrent callers never double-claim the same worktree', async () => {
    const f = createFixture();
    const pool = new WorktreePrepPool(f.db, f.worktrees, {
      limits: { maxPreparedPerRepo: 1, maxTotalPrepared: 4, maxConcurrentPrep: 2, maxAgeMs: 600_000 },
      repositories: { 'repo-alpha': f.repoDir },
    });

    const warm = await pool.warmPool({ repositoryKey: 'repo-alpha', count: 1 });
    expect(warm.prepared).toHaveLength(1);
    const preparedId = warm.prepared[0]!.id;

    const [claimA, claimB] = await Promise.all([
      pool.claimWorktree({ repositoryKey: 'repo-alpha', ownerAgentId: 'agent_one', ownerSessionId: 'exec_one' }),
      pool.claimWorktree({ repositoryKey: 'repo-alpha', ownerAgentId: 'agent_two', ownerSessionId: 'exec_two' }),
    ]);

    // Exactly one caller gets the pre-warmed entry; the other gets a distinct on-demand worktree.
    expect(claimA.entryId).not.toBe(claimB.entryId);
    expect(claimA.worktreePath).not.toBe(claimB.worktreePath);
    expect(claimA.branch).not.toBe(claimB.branch);
    const fromPoolFlags = [claimA.fromPreparedPool, claimB.fromPreparedPool].sort();
    expect(fromPoolFlags).toEqual([false, true]);
    expect([claimA.entryId, claimB.entryId]).toContain(preparedId);

    const rowA = pool.getEntry(claimA.entryId)!;
    const rowB = pool.getEntry(claimB.entryId)!;
    expect(rowA.poolState).toBe('claimed');
    expect(rowA.ownerAgentId).toBe('agent_one');
    expect(rowA.ownerSessionId).toBe('exec_one');
    expect(rowB.poolState).toBe('claimed');
    expect(rowB.ownerAgentId).toBe('agent_two');
    expect(rowB.ownerSessionId).toBe('exec_two');

    // Clean release returns worktree back to prepared pool when within capacity.
    await pool.releaseWorktree(claimA.entryId);
    const releasedA = pool.getEntry(claimA.entryId)!;
    expect(releasedA.poolState).toBe('prepared');
    expect(releasedA.ownerAgentId).toBeUndefined();
    expect(releasedA.ownerSessionId).toBeUndefined();
  }, 60_000);

  it('refreshes only idle prepared worktrees asynchronously and never disturbs claimed, dirty, or integrating writers', async () => {
    const f = createFixture();
    let nowMs = Date.parse('2026-12-03T11:00:00.000Z');
    const pool = new WorktreePrepPool(f.db, f.worktrees, {
      limits: { maxPreparedPerRepo: 4, maxTotalPrepared: 8, maxConcurrentPrep: 2, maxAgeMs: 600_000 },
      repositories: { 'repo-alpha': f.repoDir },
      now: () => new Date(nowMs),
    });

    const warm = await pool.warmPool({ repositoryKey: 'repo-alpha', count: 4 });
    expect(warm.prepared).toHaveLength(4);

    // Claim 3 of the 4 worktrees into claimed, dirty, and integrating states; leave 1 idle prepared.
    const claimedRes = await pool.claimWorktree({ repositoryKey: 'repo-alpha', ownerAgentId: 'agent_c', ownerSessionId: 'exec_c' });
    const dirtyRes = await pool.claimWorktree({ repositoryKey: 'repo-alpha', ownerAgentId: 'agent_d', ownerSessionId: 'exec_d' });
    const integratingRes = await pool.claimWorktree({ repositoryKey: 'repo-alpha', ownerAgentId: 'agent_i', ownerSessionId: 'exec_i' });

    fs.writeFileSync(path.join(dirtyRes.worktreePath, 'README.md'), '# Agent D local edit\n', 'utf8');
    pool.markDirty(dirtyRes.entryId, 'exec_d');
    pool.markIntegrating(integratingRes.entryId, 'exec_i');

    const idleBefore = pool.status().entries.find((e) => e.poolState === 'prepared')!;
    expect(idleBefore).toBeDefined();
    expect(idleBefore.refreshedAt).toBeUndefined();

    // Advance the source repository with a new commit and updated file.
    fs.writeFileSync(path.join(f.repoDir, 'README.md'), '# Alpha v2\n', 'utf8');
    fs.writeFileSync(path.join(f.repoDir, 'new-file.txt'), 'fresh content\n', 'utf8');
    runGit(f.repoDir, ['add', '.']);
    runGit(f.repoDir, ['commit', '-m', 'advance base']);

    nowMs += 15_000;
    const refreshRes = await pool.refreshBaseRefAsync({ repositoryKey: 'repo-alpha' });
    expect(refreshRes.refreshed).toHaveLength(1);
    expect(refreshRes.refreshed[0]!.id).toBe(idleBefore.id);
    expect(refreshRes.refreshed[0]!.baseCommitSha).not.toBe(idleBefore.baseCommitSha);
    expect(refreshRes.refreshed[0]!.refreshedAt).toBe('2026-12-03T11:00:15.000Z');
    expect(refreshRes.skippedNonIdle).toBe(3);

    // Idle prepared worktree now holds the refreshed repository files.
    expect(fs.readFileSync(path.join(idleBefore.worktreePath, 'README.md'), 'utf8')).toBe('# Alpha v2\n');
    expect(fs.readFileSync(path.join(idleBefore.worktreePath, 'new-file.txt'), 'utf8')).toBe('fresh content\n');

    // Active writers are strictly untouched on disk and in SQLite.
    expect(fs.readFileSync(path.join(claimedRes.worktreePath, 'README.md'), 'utf8')).toBe('# Alpha\n');
    expect(fs.readFileSync(path.join(dirtyRes.worktreePath, 'README.md'), 'utf8')).toBe('# Agent D local edit\n');
    expect(fs.readFileSync(path.join(integratingRes.worktreePath, 'README.md'), 'utf8')).toBe('# Alpha\n');
    expect(pool.getEntry(claimedRes.entryId)!.baseCommitSha).toBe(claimedRes.baseCommitSha);
    expect(pool.getEntry(dirtyRes.entryId)!.poolState).toBe('dirty');
    expect(pool.getEntry(integratingRes.entryId)!.poolState).toBe('integrating');
  }, 60_000);

  it('preserves byte-exact dirty snapshot, selective 3-way hunk integration, unsafePath refusal, and own-source node_modules junction', async () => {
    const f = createFixture({ sourceCheckout: true });

    // Create source node_modules and uncommitted/untracked CRLF work in repo BEFORE warming pool.
    const srcNodeModules = path.join(f.repoDir, 'node_modules');
    fs.mkdirSync(path.join(srcNodeModules, 'demo-pkg'), { recursive: true });
    fs.writeFileSync(path.join(srcNodeModules, 'demo-pkg', 'index.js'), 'export const ok = true;\n', 'utf8');
    fs.writeFileSync(path.join(f.repoDir, 'untracked-crlf.txt'), 'line1\r\nline2\r\n', 'utf8');

    const pool = new WorktreePrepPool(f.db, f.worktrees, {
      limits: { maxPreparedPerRepo: 1, maxTotalPrepared: 2, maxConcurrentPrep: 1, maxAgeMs: 600_000 },
      repositories: { 'repo-alpha': f.repoDir },
    });

    const claim = await pool.claimWorktree({
      repositoryKey: 'repo-alpha',
      ownerAgentId: 'agent_builder',
      ownerSessionId: 'exec_builder',
    });

    // 1. Byte-exact dirty snapshot preserved untracked CRLF bytes verbatim.
    expect(fs.readFileSync(path.join(claim.worktreePath, 'untracked-crlf.txt')).toString('latin1')).toBe('line1\r\nline2\r\n');

    // 2. Own-source node_modules junction was linked by WorktreeService without copying.
    const wtNodeModules = path.join(claim.worktreePath, 'node_modules');
    expect(fs.lstatSync(wtNodeModules).isSymbolicLink()).toBe(true);

    // 3. Modify two separate hunks in src/sample.ts AND create an unsafe secret file (.env).
    const wtSample = path.join(claim.worktreePath, 'src', 'sample.ts');
    fs.writeFileSync(wtSample, [
      'export const a = 100;',
      'export const b = 2;',
      'export const c = 3;',
      'export const d = 4;',
      'export const e = 5;',
      'export const f = 6;',
      'export const g = 7;',
      'export const h = 800;',
      '',
    ].join('\n'), 'utf8');
    fs.writeFileSync(path.join(claim.worktreePath, '.env'), 'SECRET_TOKEN=never-integrate\n', 'utf8');
    pool.markDirty(claim.entryId, 'exec_builder');

    // Also make a non-overlapping edit in the project repo itself to prove 3-way merge preserves project work.
    const projSample = path.join(f.repoDir, 'src', 'sample.ts');
    fs.writeFileSync(projSample, [
      'export const a = 1;',
      'export const b = 2;',
      'export const c = 3;',
      'export const d = 44;',
      'export const e = 5;',
      'export const f = 6;',
      'export const g = 7;',
      'export const h = 8;',
      '',
    ].join('\n'), 'utf8');

    const scan = await pool.scanEntry(claim.entryId);
    const envEntry = scan.entries.find((e) => e.path === '.env')!;
    expect(envEntry).toBeDefined();
    expect(envEntry.unsafe).toMatch(/credentials/i);

    // Attempting to integrate .env is refused with FORBIDDEN and preserves dirty ownership.
    await expect(
      pool.integrateEntrySelected(
        claim.entryId,
        'builder',
        { files: [{ path: '.env', after: envEntry.after }] },
        { ownerSessionId: 'exec_builder' },
      ),
    ).rejects.toThrow(/credentials/i);
    expect(pool.getEntry(claim.entryId)!.poolState).toBe('dirty');
    expect(fs.existsSync(path.join(f.repoDir, '.env'))).toBe(false);

    // Select ONLY the first hunk of src/sample.ts (a = 100) via hunks.ts.
    const sampleEntry = scan.entries.find((e) => e.path === 'src/sample.ts')!;
    const diff = await pool.fileDiffEntry(claim.entryId, sampleEntry);
    expect(diff.selectable).toBe(true);
    expect(diff.hunks).toHaveLength(2);

    const integrated = await pool.integrateEntrySelected(
      claim.entryId,
      'builder',
      { files: [{ path: 'src/sample.ts', after: sampleEntry.after, hunks: [diff.hunks[0]!.id] }] },
      { ownerSessionId: 'exec_builder' },
    );
    expect(integrated.state).toBe('integrated');

    // Project file has 3-way merged hunk 1 (a = 100) + project edit (d = 44), while hunk 2 (h = 800) stayed out!
    const mergedProject = fs.readFileSync(projSample, 'utf8');
    expect(mergedProject).toContain('export const a = 100;');
    expect(mergedProject).toContain('export const d = 44;');
    expect(mergedProject).toContain('export const h = 8;');

    // Worktree remains dirty (unselected hunk 2 + .env) so archiveEntry and releaseWorktree(archive: true) refuse to delete uncommitted work!
    expect(pool.getEntry(claim.entryId)!.poolState).toBe('dirty');
    const keptArchive = await pool.archiveEntry(claim.entryId);
    expect(keptArchive.archived).toBe(false);
    expect(keptArchive.outcome).toBe('kept');
    expect(fs.existsSync(claim.worktreePath)).toBe(true);
    await expect(pool.releaseWorktree(claim.entryId, { archive: true })).rejects.toThrow(/differ from its starting snapshot|uncommitted/i);

    // Source node_modules remains intact even after archiving a clean worktree.
    const cleanWarm = await pool.warmPool({ repositoryKey: 'repo-alpha', count: 1 });
    const cleanEntry = cleanWarm.prepared[0]!;
    expect(fs.lstatSync(path.join(cleanEntry.worktreePath, 'node_modules')).isSymbolicLink()).toBe(true);
    const archivedClean = await pool.archiveEntry(cleanEntry.id);
    expect(archivedClean.archived).toBe(true);
    expect(archivedClean.outcome).toBe('removed');
    expect(fs.existsSync(path.join(srcNodeModules, 'demo-pkg', 'index.js'))).toBe(true);
  }, 60_000);

  it('reconciles interrupted preparing/refreshing/integrating entries, expired prepared entries, active writers, and missing worktrees on startup', async () => {
    const f = createFixture();
    let nowMs = Date.parse('2026-12-03T12:00:00.000Z');
    const pool = new WorktreePrepPool(f.db, f.worktrees, {
      limits: { maxPreparedPerRepo: 5, maxTotalPrepared: 10, maxConcurrentPrep: 2, maxAgeMs: 60_000 },
      repositories: { 'repo-alpha': f.repoDir },
      now: () => new Date(nowMs),
    });

    // Warm 4 real entries, then simulate diverse pre-crash durable states in SQLite.
    const warm = await pool.warmPool({ repositoryKey: 'repo-alpha', count: 4 });
    const [eActive, eIntegrating, eRefreshing, eMissing] = warm.prepared;

    // 1. Claim eActive -> remains preservedActive.
    const claimed = await pool.claimWorktree({ repositoryKey: 'repo-alpha', ownerAgentId: 'agent_a', ownerSessionId: 'exec_a' });
    // Note: claimWorktree picks newest; fetch exact remaining states explicitly.
    const others = warm.prepared.filter((e) => e.id !== claimed.entryId);
    const integratingEntry = others[0]!;
    const refreshingEntry = others[1]!;
    const missingEntry = others[2]!;
    expect([eActive, eIntegrating, eRefreshing, eMissing].length).toBe(4);

    // 2. Simulate interrupted integrating entry, interrupted refreshing entry, placeholder preparing row, and missing folder.
    f.db.transaction((raw) => {
      raw.prepare("UPDATE worktree_pool_entries SET pool_state = 'integrating', owner_agent_id = 'agent_b', owner_session_id = 'exec_b' WHERE id = ?").run(integratingEntry.id);
      raw.prepare("UPDATE worktree_pool_entries SET pool_state = 'refreshing' WHERE id = ?").run(refreshingEntry.id);
      raw.prepare(
        `INSERT INTO worktree_pool_entries (
          id, repository_key, worktree_path, branch, base_commit_sha, pool_state,
          owner_agent_id, owner_session_id, base_ref, refreshed_at, created_at, updated_at
        ) VALUES ('wt_crashprep000001', 'repo-alpha', '__preparing__:wt_crashprep000001', 'agentic-os/preparing/p-crash', '0000000000000000000000000000000000000000', 'preparing', NULL, NULL, 'HEAD', NULL, ?, ?)`,
      ).run(new Date(nowMs).toISOString(), new Date(nowMs).toISOString());
    });
    // Remove missingEntry folder on disk to simulate orphaned DB row.
    fs.rmSync(missingEntry.worktreePath, { recursive: true, force: true });

    // Also add one clean prepared entry that will expire before startup reconciliation.
    const extraWarm = await pool.warmPool({ repositoryKey: 'repo-alpha', count: 1 });
    const expiredEntry = extraWarm.prepared[0]!;

    nowMs += 90_000;
    const report = await pool.reconcilePoolOnStartup();

    expect(report.preservedActive).toEqual([claimed.entryId]);
    expect(report.recoveredToDirty).toEqual([integratingEntry.id]);
    expect(report.recoveredToArchived).toContain(refreshingEntry.id);
    expect(report.recoveredToArchived).toContain('wt_crashprep000001');
    expect(report.evictedExpired).toEqual([expiredEntry.id]);
    expect(report.markedBroken).toEqual([missingEntry.id]);

    expect(pool.getEntry(claimed.entryId)!.poolState).toBe('claimed');
    expect(pool.getEntry(integratingEntry.id)!.poolState).toBe('dirty');
    expect(pool.getEntry(refreshingEntry.id)!.poolState).toBe('archived');
    expect(pool.getEntry('wt_crashprep000001')!.poolState).toBe('archived');
    expect(pool.getEntry(expiredEntry.id)!.poolState).toBe('archived');
    expect(pool.getEntry(missingEntry.id)!.poolState).toBe('broken');
  }, 60_000);

  it('canArchiveEntry refuses live/dirty entries, allows clean idle entries, and preserves dirty files and SQLite records', async () => {
    const f = createFixture();
    const pool = new WorktreePrepPool(f.db, f.worktrees, {
      limits: { maxPreparedPerRepo: 5, maxTotalPrepared: 10, maxConcurrentPrep: 2, maxAgeMs: 600_000 },
      repositories: { 'repo-alpha': f.repoDir },
    });

    // Seed an agent record in SQLite to prove archive checks/ops never delete agent/conversation/task/decision records.
    const ts = '2026-12-04T09:00:00.000Z';
    f.db.transaction((raw) => {
      raw.prepare(
        `INSERT INTO agents (
          id, handle, display_name, hue, persona, role_defaults_json, trust_tier,
          preferred_provider, status, config_version, created_at, updated_at
        ) VALUES ('agent_guard1', 'guard1', 'Agent Guard', 190, 'Guard persona', '{}', 'standard', 'codex', 'active', 1, ?, ?)`,
      ).run(ts, ts);
    });

    const warm = await pool.warmPool({ repositoryKey: 'repo-alpha', count: 5 });
    expect(warm.prepared).toHaveLength(5);

    const claimLive = await pool.claimWorktree({ repositoryKey: 'repo-alpha', ownerAgentId: 'agent_guard1', ownerSessionId: 'exec_live' });
    const claimIntegrating = await pool.claimWorktree({ repositoryKey: 'repo-alpha', ownerAgentId: 'agent_guard1', ownerSessionId: 'exec_int' });
    const claimDirty = await pool.claimWorktree({ repositoryKey: 'repo-alpha', ownerAgentId: 'agent_guard1', ownerSessionId: 'exec_dirty' });

    pool.markIntegrating(claimIntegrating.entryId, 'exec_int');
    const dirtyFile = path.join(claimDirty.worktreePath, 'unintegrated.txt');
    fs.writeFileSync(dirtyFile, 'important unintegrated work\n', 'utf8');
    pool.markDirty(claimDirty.entryId, 'exec_dirty');

    const idleRemaining = warm.prepared.filter(
      (e) => e.id !== claimLive.entryId && e.id !== claimIntegrating.entryId && e.id !== claimDirty.entryId,
    );
    const cleanIdle = idleRemaining[0]!;
    const sneakDirtyIdle = idleRemaining[1]!;

    // Modify sneakDirtyIdle directly on disk while DB still says 'prepared' -> git dirty status check must refuse.
    const sneakFile = path.join(sneakDirtyIdle.worktreePath, 'unexpected-edit.txt');
    fs.writeFileSync(sneakFile, 'untracked edit on idle entry\n', 'utf8');

    // Insert simulated preparing and refreshing rows to verify live/in-flight state refusals.
    f.db.transaction((raw) => {
      raw.prepare(
        `INSERT INTO worktree_pool_entries (
          id, repository_key, worktree_path, branch, base_commit_sha, pool_state,
          owner_agent_id, owner_session_id, base_ref, refreshed_at, created_at, updated_at
        ) VALUES
          ('wt_guard_prep001', 'repo-alpha', '__preparing__:wt_guard_prep001', 'agentic-os/preparing/p-1', '0000000000000000000000000000000000000000', 'preparing', NULL, NULL, 'HEAD', NULL, ?, ?),
          ('wt_guard_refr001', 'repo-alpha', '__preparing__:wt_guard_refr001', 'agentic-os/preparing/p-2', '0000000000000000000000000000000000000000', 'refreshing', NULL, NULL, 'HEAD', NULL, ?, ?)`,
      ).run(ts, ts, ts, ts);
    });

    // Live / in-flight / dirty states are all refused cleanly.
    expect(await pool.canArchiveEntry(claimLive.entryId)).toMatchObject({ canArchive: false, reason: expect.stringMatching(/claimed/i) });
    expect(await pool.canArchiveEntry(claimIntegrating.entryId)).toMatchObject({ canArchive: false, reason: expect.stringMatching(/integrating/i) });
    expect(await pool.canArchiveEntry('wt_guard_prep001')).toMatchObject({ canArchive: false, reason: expect.stringMatching(/preparing/i) });
    expect(await pool.canArchiveEntry('wt_guard_refr001')).toMatchObject({ canArchive: false, reason: expect.stringMatching(/refreshing/i) });
    expect(await pool.canArchiveEntry(claimDirty.entryId)).toMatchObject({ canArchive: false, reason: expect.stringMatching(/owner|dirty/i) });
    expect(await pool.canArchiveEntry(sneakDirtyIdle.id)).toMatchObject({ canArchive: false, reason: expect.stringMatching(/uncommitted/i) });
    expect(await pool.canArchiveEntry('wt_missing_entry')).toMatchObject({ canArchive: false, reason: expect.stringMatching(/not found/i) });

    // Clean idle entry is allowed and archives cleanly.
    expect(await pool.canArchiveEntry(cleanIdle.id)).toEqual({ canArchive: true });
    const archived = await pool.archiveEntry(cleanIdle.id);
    expect(archived.archived).toBe(true);
    expect(await pool.canArchiveEntry(cleanIdle.id)).toMatchObject({ canArchive: false, reason: expect.stringMatching(/already archived/i) });

    // Dirty files and SQLite agent record remain completely intact.
    expect(fs.readFileSync(dirtyFile, 'utf8')).toBe('important unintegrated work\n');
    expect(fs.readFileSync(sneakFile, 'utf8')).toBe('untracked edit on idle entry\n');
    const agentRow = f.db.rawDb.prepare("SELECT id FROM agents WHERE id = 'agent_guard1'").get() as { id: string } | undefined;
    expect(agentRow?.id).toBe('agent_guard1');
  }, 60_000);

  it('refuses unsafePath targets (*-key.json, .env, .., absolute paths, Windows device names) and skips symlinks cleanly', async () => {
    const f = createFixture();
    const pool = new WorktreePrepPool(f.db, f.worktrees, {
      limits: { maxPreparedPerRepo: 2, maxTotalPrepared: 4, maxConcurrentPrep: 1, maxAgeMs: 600_000 },
      repositories: { 'repo-alpha': f.repoDir },
    });

    // Direct unsafePath verification across traversal, absolute paths, Windows device names, and secret paths.
    for (const badPath of ['../outside.ts', 'src/../escape.ts', '/etc/passwd', 'C:/Windows/win.ini', 'src\\backslash.ts', 'CON.txt', 'src/NUL', 'AUX.ts', '.env', 'gcp-sa-key.json']) {
      expect(unsafePath(badPath)).toBeTruthy();
    }

    const claim = await pool.claimWorktree({
      repositoryKey: 'repo-alpha',
      ownerAgentId: 'agent_sec',
      ownerSessionId: 'exec_sec',
    });

    // Create secret files (.env and custom *-key.json) plus a symlink/junction pointing outside the worktree.
    fs.writeFileSync(path.join(claim.worktreePath, '.env'), 'API_KEY=secret-never-integrate\n', 'utf8');
    fs.writeFileSync(path.join(claim.worktreePath, 'voice-key.json'), '{"key":"never-integrate"}\n', 'utf8');

    const outsideDir = path.join(f.baseDir, 'outside-secrets');
    fs.mkdirSync(outsideDir, { recursive: true });
    fs.writeFileSync(path.join(outsideDir, 'leaked.txt'), 'outside bytes\n', 'utf8');
    const linkInWt = path.join(claim.worktreePath, 'linked-outside');
    fs.symlinkSync(outsideDir, linkInWt, process.platform === 'win32' ? 'junction' : 'dir');

    const scan = await pool.scanEntry(claim.entryId);
    const envScan = scan.entries.find((e) => e.path === '.env');
    const keyScan = scan.entries.find((e) => e.path === 'voice-key.json');
    const linkScan = scan.entries.find((e) => e.path === 'linked-outside');

    expect(envScan?.unsafe).toMatch(/credentials/i);
    expect(keyScan?.unsafe).toMatch(/credentials/i);
    expect(linkScan?.kind).toBe('link');
    expect(linkScan?.unsafe).toMatch(/link/i);
    // Files inside the symlinked outside directory are never snapshotted or surfaced as regular files.
    expect(scan.entries.some((e) => e.path.includes('leaked.txt'))).toBe(false);

    // Integrating any of them is refused with FORBIDDEN and leaves the source repo untouched.
    await expect(
      pool.integrateEntrySelected(claim.entryId, 'sec', { files: [{ path: 'voice-key.json', after: keyScan!.after }] }, { ownerSessionId: 'exec_sec' }),
    ).rejects.toThrow(/credentials/i);
    await expect(
      pool.integrateEntrySelected(claim.entryId, 'sec', { files: [{ path: 'linked-outside', after: linkScan!.after }] }, { ownerSessionId: 'exec_sec' }),
    ).rejects.toThrow(/link/i);
    expect(fs.existsSync(path.join(f.repoDir, 'voice-key.json'))).toBe(false);
    expect(fs.existsSync(path.join(f.repoDir, 'linked-outside'))).toBe(false);

    // Clean up junction explicitly before fixture teardown.
    fs.unlinkSync(linkInWt);
  }, 60_000);

  it('exposes strictly sanitized getOverviewEntries matching NativeWorkspaceOverviewSnapshot and flips ignoredByOlder === false on pool writes', async () => {
    const f = createFixture();
    // Register using a raw OS absolute path as repositoryKey to confirm overview strips raw paths.
    const pool = new WorktreePrepPool(f.db, f.worktrees, {
      limits: { maxPreparedPerRepo: 3, maxTotalPrepared: 6, maxConcurrentPrep: 2, maxAgeMs: 600_000 },
      repositories: { [f.repoDir]: f.repoDir, 'repo-beta': f.repoDir2 },
    });

    await pool.warmPool({ repositoryKey: f.repoDir, count: 2 });
    const claim = await pool.claimWorktree({
      repositoryKey: f.repoDir,
      ownerAgentId: 'agent_overview1',
      ownerSessionId: 'exec_overview1',
    });
    const warmBeta = await pool.warmPool({ repositoryKey: 'repo-beta', count: 1 });
    await pool.archiveEntry(warmBeta.prepared[0]!.id);

    // Seed a broken entry whose repository_key and branch carry a synthetic token to verify secret redaction.
    const ts = '2026-12-04T09:10:00.000Z';
    f.db.transaction((raw) => {
      raw.prepare(
        `INSERT INTO worktree_pool_entries (
          id, repository_key, worktree_path, branch, base_commit_sha, pool_state,
          owner_agent_id, owner_session_id, base_ref, refreshed_at, created_at, updated_at
        ) VALUES (
          'wt_broken_sec001', 'C:\\Users\\you\\repo-gamma', 'C:\\Users\\you\\wt\\raw',
          'agentic-os/test/sk-ant-api03-abcdefghijklmnopqrstuvwxyz123456',
          '0000000000000000000000000000000000000000', 'broken', NULL, NULL, 'HEAD', NULL, ?, ?
        )`,
      ).run(ts, ts);
    });

    const overview = pool.getOverviewEntries(25);
    expect(overview.prepared).toBe(1);
    expect(overview.claimed).toBe(1);
    expect(overview.dirty).toBe(0);
    expect(overview.archived).toBe(1);
    expect(overview.broken).toBe(1);
    expect(overview.entries).toHaveLength(4);

    // Every entry must strictly match NativeWorkspaceOverviewSnapshot['worktrees']['entries'][number]: zero raw OS paths or secrets.
    for (const item of overview.entries) {
      expect(Object.keys(item).sort()).toEqual(
        item.ownerAgentId
          ? ['branch', 'id', 'ownerAgentId', 'poolState', 'repositoryKey', 'updatedAt']
          : ['branch', 'id', 'poolState', 'repositoryKey', 'updatedAt'],
      );
      expect(item.repositoryKey).not.toMatch(/^[a-zA-Z]:[\\/]|^\/|\\/);
      expect(JSON.stringify(item)).not.toContain(f.baseDir);
      expect(JSON.stringify(item)).not.toContain('sk-ant-');
      expect(JSON.stringify(item)).not.toContain('exec_overview1');
    }

    const claimedItem = overview.entries.find((e) => e.id === claim.entryId)!;
    expect(claimedItem.repositoryKey).toBe('repo-alpha');
    expect(claimedItem.ownerAgentId).toBe('agent_overview1');
    expect(claimedItem.poolState).toBe('claimed');

    const brokenItem = overview.entries.find((e) => e.id === 'wt_broken_sec001')!;
    expect(brokenItem.repositoryKey).toBe('repo-gamma');
    expect(brokenItem.branch).toContain('[redacted api key]');

    // Limit cap works without distorting aggregate counts.
    const limited = pool.getOverviewEntries(2);
    expect(limited.entries).toHaveLength(2);
    expect(limited.prepared).toBe(1);
    expect(limited.claimed).toBe(1);
    expect(limited.archived).toBe(1);
    expect(limited.broken).toBe(1);

    // A2 downgrade marker: SQLite-only worktree pool writes flip ignoredByOlder to false before commit.
    const marker = readLatticeSchemaMarker(f.dataDir);
    expect(marker?.ignoredByOlder).toBe(false);
    expect(marker?.sqliteOnlyFeatures).toContain('worktree_pool');
  }, 60_000);

  it('A2 downgrade marker: calls markSqliteOnlyFeature(worktree_pool) BEFORE INSERT into worktree_pool_entries in warmPool and claimWorktree', async () => {
    // 1. warmPool path (:455)
    const f1 = createFixture();
    expect(readLatticeSchemaMarker(f1.dataDir)?.ignoredByOlder).toBe(true);
    let warmMarkerIgnoredDuringInsert: boolean | undefined;
    let warmMarkerFeaturesDuringInsert: string[] | undefined;
    f1.db.rawDb.function('check_pool_marker_warm', () => {
      const m = readLatticeSchemaMarker(f1.dataDir);
      warmMarkerIgnoredDuringInsert = m?.ignoredByOlder;
      warmMarkerFeaturesDuringInsert = m?.sqliteOnlyFeatures ? [...m.sqliteOnlyFeatures] : undefined;
      return 1;
    });
    f1.db.rawDb.exec(
      `CREATE TRIGGER trg_check_pool_marker_warm
       BEFORE INSERT ON worktree_pool_entries
       BEGIN
         SELECT check_pool_marker_warm();
       END;`,
    );
    const pool1 = new WorktreePrepPool(f1.db, f1.worktrees, {
      limits: { maxPreparedPerRepo: 1, maxTotalPrepared: 2, maxConcurrentPrep: 1, maxAgeMs: 600_000 },
      repositories: { 'repo-alpha': f1.repoDir },
    });
    await pool1.warmPool({ repositoryKey: 'repo-alpha', count: 1 });
    expect(warmMarkerIgnoredDuringInsert).toBe(false);
    expect(warmMarkerFeaturesDuringInsert).toContain('worktree_pool');

    // 2. claimWorktree pool-miss path (:738)
    const f2 = createFixture();
    expect(readLatticeSchemaMarker(f2.dataDir)?.ignoredByOlder).toBe(true);
    let claimMarkerIgnoredDuringInsert: boolean | undefined;
    let claimMarkerFeaturesDuringInsert: string[] | undefined;
    f2.db.rawDb.function('check_pool_marker_claim', () => {
      const m = readLatticeSchemaMarker(f2.dataDir);
      claimMarkerIgnoredDuringInsert = m?.ignoredByOlder;
      claimMarkerFeaturesDuringInsert = m?.sqliteOnlyFeatures ? [...m.sqliteOnlyFeatures] : undefined;
      return 1;
    });
    f2.db.rawDb.exec(
      `CREATE TRIGGER trg_check_pool_marker_claim
       BEFORE INSERT ON worktree_pool_entries
       BEGIN
         SELECT check_pool_marker_claim();
       END;`,
    );
    const pool2 = new WorktreePrepPool(f2.db, f2.worktrees, {
      limits: { maxPreparedPerRepo: 1, maxTotalPrepared: 2, maxConcurrentPrep: 1, maxAgeMs: 600_000 },
      repositories: { 'repo-alpha': f2.repoDir },
    });
    await pool2.claimWorktree({
      repositoryKey: 'repo-alpha',
      ownerAgentId: 'agent_miss',
      ownerSessionId: 'exec_miss',
    });
    expect(claimMarkerIgnoredDuringInsert).toBe(false);
    expect(claimMarkerFeaturesDuringInsert).toContain('worktree_pool');
  }, 60_000);

  it('warmPool persists exact target worktree_path and branch in preparing state BEFORE calling WorktreeService.ensure()', async () => {
    const f = createFixture();
    const pool = new WorktreePrepPool(f.db, f.worktrees, {
      limits: { maxPreparedPerRepo: 1, maxTotalPrepared: 2, maxConcurrentPrep: 1, maxAgeMs: 600_000 },
      repositories: { 'repo-alpha': f.repoDir },
    });

    let observedRowBeforeEnsure: { worktree_path: string; branch: string; pool_state: string; owner_agent_id: string | null; owner_session_id: string | null } | undefined;
    const origEnsure = f.worktrees.ensure.bind(f.worktrees);
    f.worktrees.ensure = async (input, opts) => {
      observedRowBeforeEnsure = f.db.rawDb
        .prepare("SELECT worktree_path, branch, pool_state, owner_agent_id, owner_session_id FROM worktree_pool_entries WHERE pool_state = 'preparing' LIMIT 1")
        .get() as typeof observedRowBeforeEnsure;
      return origEnsure(input, opts);
    };

    const warm = await pool.warmPool({ repositoryKey: 'repo-alpha', count: 1 });
    expect(warm.prepared).toHaveLength(1);
    const created = warm.prepared[0]!;
    expect(observedRowBeforeEnsure).toBeDefined();
    expect(observedRowBeforeEnsure!.pool_state).toBe('preparing');
    expect(observedRowBeforeEnsure!.owner_agent_id).toBeNull();
    expect(observedRowBeforeEnsure!.owner_session_id).toBeNull();
    expect(observedRowBeforeEnsure!.worktree_path).not.toContain('__preparing__');
    expect(path.resolve(observedRowBeforeEnsure!.worktree_path).toLowerCase()).toBe(path.resolve(created.worktreePath).toLowerCase());
    expect(observedRowBeforeEnsure!.branch).toBe(created.branch);
  }, 60_000);

  it('ownership safety: reconcile refuses owned, dirty, or repo-mismatched preparing/prepared rows and failed adoption never discards teammate work', async () => {
    const f = createFixture();
    const pool = new WorktreePrepPool(f.db, f.worktrees, {
      limits: { maxPreparedPerRepo: 4, maxTotalPrepared: 8, maxConcurrentPrep: 2, maxAgeMs: 600_000 },
      repositories: { 'repo-alpha': f.repoDir, 'repo-beta': f.repoDir2 },
    });

    // 1. A teammate worktree at canonical target with dirty edits MUST NEVER be touched if adoptPrepared is attempted against it.
    const existingTeammate = await f.worktrees.ensure({ projectRoot: f.repoDir, teamKey: 'team-safe', handle: 'owner' }, { bypassPool: true });
    const teammateFile = path.join(existingTeammate.path, 'teammate.txt');
    fs.writeFileSync(teammateFile, 'precious teammate work\n', 'utf8');

    const warm = await pool.warmPool({ repositoryKey: 'repo-alpha', count: 1 });
    const preparedWt = f.worktrees.describe(warm.prepared[0]!.worktreePath)!;
    const avail = await f.worktrees.available(f.repoDir);
    expect(avail.ok).toBe(true);
    if (avail.ok) {
      await expect(
        f.worktrees.adoptPrepared(preparedWt, {
          avail,
          dir: existingTeammate.path,
          branch: existingTeammate.branch,
        }),
      ).rejects.toThrow(/already exists/i);
    }
    expect(fs.readFileSync(teammateFile, 'utf8')).toBe('precious teammate work\n');
    expect(fs.existsSync(path.join(preparedWt.path, '.git'))).toBe(true);

    // 2. Startup reconcile refuses to delete a `preparing` row with an owner, a dirty `preparing` row,
    //    or a `prepared` row whose worktree actually belongs to another repository (repo identity mismatch).
    const ownedPrepWt = await f.worktrees.ensure({ projectRoot: f.repoDir, teamKey: 'team-owned', handle: 'worker' }, { bypassPool: true });
    const dirtyPrepWt = await f.worktrees.ensure({ projectRoot: f.repoDir, teamKey: 'pool:repo-alpha', handle: 'p-111122223333' }, { bypassPool: true });
    const dirtyPrepFile = path.join(dirtyPrepWt.path, 'dirty-prep.txt');
    fs.writeFileSync(dirtyPrepFile, 'uncommitted edit\n', 'utf8');
    const wrongRepoWt = await f.worktrees.ensure({ projectRoot: f.repoDir2, teamKey: 'pool:repo-beta', handle: 'p-444455556666' }, { bypassPool: true });

    const ts = '2026-12-06T01:00:00.000Z';
    f.db.transaction((raw) => {
      raw.prepare(
        `INSERT INTO worktree_pool_entries (
          id, repository_key, worktree_path, branch, base_commit_sha, pool_state,
          owner_agent_id, owner_session_id, base_ref, refreshed_at, created_at, updated_at
        ) VALUES
          ('wt_owned_prep', 'repo-alpha', ?, ?, ?, 'preparing', 'worker', 'team-owned:worker', 'HEAD', NULL, ?, ?),
          ('wt_dirty_prep', 'repo-alpha', ?, ?, ?, 'preparing', NULL, NULL, 'HEAD', NULL, ?, ?),
          ('wt_wrong_repo', 'repo-alpha', ?, ?, ?, 'prepared', NULL, NULL, 'HEAD', NULL, ?, ?)`,
      ).run(
        ownedPrepWt.path, ownedPrepWt.branch, ownedPrepWt.base, ts, ts,
        dirtyPrepWt.path, dirtyPrepWt.branch, dirtyPrepWt.base, ts, ts,
        wrongRepoWt.path, wrongRepoWt.branch, wrongRepoWt.base, ts, ts,
      );
    });

    const report = await pool.reconcilePoolOnStartup({ discardUnclaimedPrepared: true });
    // Owned preparing row -> preserved as dirty (never discarded).
    expect(fs.existsSync(path.join(ownedPrepWt.path, '.git'))).toBe(true);
    expect(report.recoveredToDirty).toContain('wt_owned_prep');
    // Dirty preparing row -> preserved as dirty (never discarded).
    expect(fs.readFileSync(dirtyPrepFile, 'utf8')).toBe('uncommitted edit\n');
    expect(report.recoveredToDirty).toContain('wt_dirty_prep');
    // Wrong-repo prepared row -> marked broken (never discarded).
    expect(fs.existsSync(path.join(wrongRepoWt.path, '.git'))).toBe(true);
    expect(report.markedBroken).toContain('wt_wrong_repo');
    // Clean legitimate prepared entry WAS removed cleanly.
    expect(report.removedUnclaimedPrepared).toContain(warm.prepared[0]!.id);
    expect(fs.existsSync(preparedWt.path)).toBe(false);
    // Existing teammate worktree untouched.
    expect(fs.readFileSync(teammateFile, 'utf8')).toBe('precious teammate work\n');
  }, 60_000);

  it('adopts a prepared worktree with own-source node_modules junction cleanly and resolves pre-existing pointer metadata via locate() even with pool OFF', async () => {
    const f = createFixture({ sourceCheckout: true });
    const srcNodeModules = path.join(f.repoDir, 'node_modules');
    fs.mkdirSync(path.join(srcNodeModules, 'pkg-junction'), { recursive: true });
    fs.writeFileSync(path.join(srcNodeModules, 'pkg-junction', 'index.js'), 'export const j = 1;\n', 'utf8');

    const pool = new WorktreePrepPool(f.db, f.worktrees, {
      limits: { maxPreparedPerRepo: 2, maxTotalPrepared: 4, maxConcurrentPrep: 1, maxAgeMs: 600_000 },
      repositories: { 'repo-alpha': f.repoDir },
    });

    // 1. Adopt a prepared worktree that has an own-source node_modules junction -> unlinks before move, re-links after move.
    const warm = await pool.warmPool({ repositoryKey: 'repo-alpha', count: 1 });
    const prepared = warm.prepared[0]!;
    expect(fs.lstatSync(path.join(prepared.worktreePath, 'node_modules')).isSymbolicLink()).toBe(true);
    const preparedWt = f.worktrees.describe(prepared.worktreePath)!;
    const avail = await f.worktrees.available(f.repoDir);
    expect(avail.ok).toBe(true);
    const target = await f.worktrees.locate({ projectRoot: f.repoDir, teamKey: 'team-junc', handle: 'coder' });
    expect(target).toBeDefined();
    if (avail.ok && target) {
      const adopted = await f.worktrees.adoptPrepared(preparedWt, {
        avail,
        dir: target.path,
        branch: target.branch,
      });
      expect(path.resolve(adopted.path).toLowerCase()).toBe(path.resolve(target.path).toLowerCase());
      expect(adopted.branch).toBe(target.branch);
      expect(fs.lstatSync(path.join(adopted.path, 'node_modules')).isSymbolicLink()).toBe(true);
      expect(fs.existsSync(path.join(srcNodeModules, 'pkg-junction', 'index.js'))).toBe(true);
      expect(fs.existsSync(prepared.worktreePath)).toBe(false);
    }

    // 2. Pre-existing durable `${dir}.json` pointer to an un-moved pooled worktree resolves via locate() and ensure()
    //    even with no pool backend attached (LATTICE_NATIVE_WORKTREE_POOL_USE OFF).
    const legacyPooled = await f.worktrees.ensure(
      { projectRoot: f.repoDir, teamKey: 'pool:legacy', handle: 'p-abcdef012345' },
      { bypassPool: true },
    );
    const canonicalPlace = await f.worktrees.locate({ projectRoot: f.repoDir, teamKey: 'team-legacy', handle: 'scout' });
    expect(canonicalPlace).toBeDefined();
    f.worktrees.writeCanonicalPointer(canonicalPlace!.path, legacyPooled);

    const locatedPointer = await f.worktrees.locate({ projectRoot: f.repoDir, teamKey: 'team-legacy', handle: 'scout' });
    expect(locatedPointer).toEqual({ path: legacyPooled.path, branch: legacyPooled.branch });
    const ensuredPointer = await f.worktrees.ensure({ projectRoot: f.repoDir, teamKey: 'team-legacy', handle: 'scout' });
    expect(ensuredPointer.path).toBe(legacyPooled.path);
    expect(ensuredPointer.branch).toBe(legacyPooled.branch);
  }, 60_000);

  it('TDD (a): adoptPrepared move + branch -m failure + move-back failure discards moved targetDir cleanly and fallback ensureAt creates targetBranch (never pool branch)', async () => {
    const f = createFixture();
    const pool = new WorktreePrepPool(f.db, f.worktrees, {
      limits: { maxPreparedPerRepo: 1, maxTotalPrepared: 2, maxConcurrentPrep: 1, maxAgeMs: 600_000 },
      repositories: { 'repo-alpha': f.repoDir },
    });
    const coordinator = new WorktreePoolCoordinator({
      worktrees: f.worktrees,
      getPool: () => pool,
      getRevisionReviews: () => undefined,
      getProjects: () => [{ id: 'repo-alpha', rootPath: f.repoDir }],
      isUseEnabled: () => true,
    });
    coordinator.attach();

    const warm = await pool.warmPool({ repositoryKey: 'repo-alpha', count: 1 });
    expect(warm.prepared).toHaveLength(1);
    const prepared = warm.prepared[0]!;
    const poolPath = prepared.worktreePath;
    const poolBranch = prepared.branch;

    const target = await f.worktrees.locate({ projectRoot: f.repoDir, teamKey: 'team-fail', handle: 'coder' });
    expect(target).toBeDefined();
    const targetDir = target!.path;
    const targetBranch = target!.branch;

    type WorktreeRunFn = (cwd: string, args: string[], opts?: unknown) => Promise<{ out: Buffer; code: number }>;
    const svc = f.worktrees as unknown as { run: WorktreeRunFn };
    const origRun = svc.run.bind(f.worktrees);
    let moveForwardRan = false;
    let branchRenameFailed = false;
    let moveBackFailed = false;

    svc.run = async (cwd: string, args: string[], opts?: unknown) => {
      if (args[0] === 'worktree' && args[1] === 'move' && args[2] && path.resolve(args[2]).toLowerCase() === path.resolve(poolPath).toLowerCase()) {
        moveForwardRan = true;
        return origRun(cwd, args, opts);
      }
      if (args[0] === 'branch' && args[1] === '-m' && args[2] === poolBranch && args[3] === targetBranch) {
        branchRenameFailed = true;
        throw new Error('injected git branch -m failure');
      }
      if (args[0] === 'worktree' && args[1] === 'move' && args[2] && path.resolve(args[2]).toLowerCase() === path.resolve(targetDir).toLowerCase()) {
        moveBackFailed = true;
        throw new Error('injected git worktree move-back failure');
      }
      return origRun(cwd, args, opts);
    };

    const ensured = await f.worktrees.ensure({ projectRoot: f.repoDir, teamKey: 'team-fail', handle: 'coder' });
    svc.run = origRun;

    expect(moveForwardRan).toBe(true);
    expect(branchRenameFailed).toBe(true);
    expect(moveBackFailed).toBe(true);

    // Moved pool worktree at targetDir was cleanly discarded; fallback ensureAt created targetBranch (NEVER poolBranch).
    expect(path.resolve(ensured.path).toLowerCase()).toBe(path.resolve(targetDir).toLowerCase());
    expect(ensured.branch).toBe(targetBranch);
    expect(ensured.branch).not.toBe(poolBranch);
    expect(f.worktrees.describe(ensured.path)?.branch).toBe(targetBranch);
    expect(runGit(ensured.path, ['symbolic-ref', '-q', '--short', 'HEAD'])).toBe(targetBranch);

    // SQLite entry is archived, stale pool dir + .json are gone, pool branch is deleted, zero orphan worktrees.
    expect(pool.getEntry(prepared.id)?.poolState).toBe('archived');
    expect(fs.existsSync(poolPath)).toBe(false);
    expect(fs.existsSync(`${poolPath}.json`)).toBe(false);
    expect(runGit(f.repoDir, ['branch', '--list', poolBranch])).toBe('');
    const wtLines = runGit(f.repoDir, ['worktree', 'list', '--porcelain']).split(/\r?\n/).filter((l) => l.startsWith('worktree '));
    expect(wtLines).toHaveLength(2);
    expect(coordinator.getRuntimeStatus().directFallbacks).toBe(1);
    expect(coordinator.getRuntimeStatus().poolClaims).toBe(0);
  }, 60_000);

  it('TDD (b): adoptPrepared move + branch -m success + post-rename failure (write and linkSourceDependencies throw) reverts branch -m on move-back so safeDiscardFreshClaim removes it cleanly', async () => {
    // Sub-case 1: write() throws after git branch -m succeeded.
    const f1 = createFixture();
    const pool1 = new WorktreePrepPool(f1.db, f1.worktrees, {
      limits: { maxPreparedPerRepo: 1, maxTotalPrepared: 2, maxConcurrentPrep: 1, maxAgeMs: 600_000 },
      repositories: { 'repo-alpha': f1.repoDir },
    });
    const coord1 = new WorktreePoolCoordinator({
      worktrees: f1.worktrees,
      getPool: () => pool1,
      getRevisionReviews: () => undefined,
      getProjects: () => [{ id: 'repo-alpha', rootPath: f1.repoDir }],
      isUseEnabled: () => true,
    });
    coord1.attach();

    const warm1 = await pool1.warmPool({ repositoryKey: 'repo-alpha', count: 1 });
    const prep1 = warm1.prepared[0]!;
    const target1 = (await f1.worktrees.locate({ projectRoot: f1.repoDir, teamKey: 'team-post-write', handle: 'alpha' }))!;

    // First verify direct adoptPrepared rollback reverts HEAD back to prep1.branch on poolPath.
    type WriteFn = (file: string, rec: unknown) => void;
    const svc1 = f1.worktrees as unknown as { write: WriteFn };
    const origWrite1 = svc1.write.bind(f1.worktrees);
    let writeThrewOnce = false;
    svc1.write = (file: string, rec: unknown) => {
      if (!writeThrewOnce && path.resolve(file).toLowerCase() === path.resolve(`${target1.path}.json`).toLowerCase()) {
        writeThrewOnce = true;
        throw new Error('injected post-rename write failure');
      }
      origWrite1(file, rec);
    };

    const avail1 = await f1.worktrees.available(f1.repoDir);
    expect(avail1.ok).toBe(true);
    const prepWt1 = f1.worktrees.describe(prep1.worktreePath)!;
    await expect(
      f1.worktrees.adoptPrepared(prepWt1, { avail: avail1.ok ? avail1 : { top: '', rel: '', common: '' }, dir: target1.path, branch: target1.branch }),
    ).rejects.toThrow(/injected post-rename write failure/);
    expect(writeThrewOnce).toBe(true);
    expect(fs.existsSync(path.join(prep1.worktreePath, '.git'))).toBe(true);
    expect(runGit(prep1.worktreePath, ['symbolic-ref', '-q', '--short', 'HEAD'])).toBe(prep1.branch);
    expect(runGit(f1.repoDir, ['branch', '--list', target1.branch])).toBe('');

    // Now exercise full ensure() -> coordinator -> adoptPrepared -> write failure -> safeDiscardFreshClaim -> fallback ensureAt.
    writeThrewOnce = false;
    const ensured1 = await f1.worktrees.ensure({ projectRoot: f1.repoDir, teamKey: 'team-post-write', handle: 'alpha' });
    svc1.write = origWrite1;
    expect(writeThrewOnce).toBe(true);
    expect(pool1.getEntry(prep1.id)?.poolState).toBe('archived');
    expect(fs.existsSync(prep1.worktreePath)).toBe(false);
    expect(fs.existsSync(`${prep1.worktreePath}.json`)).toBe(false);
    expect(runGit(f1.repoDir, ['branch', '--list', prep1.branch])).toBe('');
    expect(ensured1.branch).toBe(target1.branch);
    expect(runGit(ensured1.path, ['symbolic-ref', '-q', '--short', 'HEAD'])).toBe(target1.branch);

    // Sub-case 2: linkSourceDependencies() throws after git branch -m succeeded.
    const f2 = createFixture({ sourceCheckout: true });
    const srcNm2 = path.join(f2.repoDir, 'node_modules');
    fs.mkdirSync(path.join(srcNm2, 'pkg-rb'), { recursive: true });
    fs.writeFileSync(path.join(srcNm2, 'pkg-rb', 'index.js'), 'export const rb = 1;\n', 'utf8');

    const pool2 = new WorktreePrepPool(f2.db, f2.worktrees, {
      limits: { maxPreparedPerRepo: 1, maxTotalPrepared: 2, maxConcurrentPrep: 1, maxAgeMs: 600_000 },
      repositories: { 'repo-alpha': f2.repoDir },
    });
    const coord2 = new WorktreePoolCoordinator({
      worktrees: f2.worktrees,
      getPool: () => pool2,
      getRevisionReviews: () => undefined,
      getProjects: () => [{ id: 'repo-alpha', rootPath: f2.repoDir }],
      isUseEnabled: () => true,
    });
    coord2.attach();

    const warm2 = await pool2.warmPool({ repositoryKey: 'repo-alpha', count: 1 });
    const prep2 = warm2.prepared[0]!;
    const target2 = (await f2.worktrees.locate({ projectRoot: f2.repoDir, teamKey: 'team-post-link', handle: 'beta' }))!;

    type LinkFn = (top: string, dir: string) => void;
    const svc2 = f2.worktrees as unknown as { linkSourceDependencies: LinkFn };
    const origLink2 = svc2.linkSourceDependencies.bind(f2.worktrees);
    let linkThrewOnce = false;
    svc2.linkSourceDependencies = (top: string, dir: string) => {
      if (!linkThrewOnce && path.resolve(dir).toLowerCase() === path.resolve(target2.path).toLowerCase()) {
        linkThrewOnce = true;
        throw new Error('injected post-rename linkSourceDependencies failure');
      }
      origLink2(top, dir);
    };

    const ensured2 = await f2.worktrees.ensure({ projectRoot: f2.repoDir, teamKey: 'team-post-link', handle: 'beta' });
    svc2.linkSourceDependencies = origLink2;
    expect(linkThrewOnce).toBe(true);
    expect(pool2.getEntry(prep2.id)?.poolState).toBe('archived');
    expect(fs.existsSync(prep2.worktreePath)).toBe(false);
    expect(fs.existsSync(`${prep2.worktreePath}.json`)).toBe(false);
    expect(runGit(f2.repoDir, ['branch', '--list', prep2.branch])).toBe('');
    expect(ensured2.branch).toBe(target2.branch);
    expect(fs.readFileSync(path.join(srcNm2, 'pkg-rb', 'index.js'), 'utf8')).toBe('export const rb = 1;\n');
  }, 60_000);

  it('TDD (c): end-to-end node_modules junction move via WorktreeService.ensure() -> WorktreePoolCoordinator -> adoptPrepared matches on-demand behavior and handles junction rollback on move-back success and failure', async () => {
    const f = createFixture({ sourceCheckout: true });
    const srcNm = path.join(f.repoDir, 'node_modules');
    const realDepFile = path.join(srcNm, 'pkg-real', 'index.js');
    fs.mkdirSync(path.dirname(realDepFile), { recursive: true });
    fs.writeFileSync(realDepFile, 'export const realDep = 42;\n', 'utf8');

    const pool = new WorktreePrepPool(f.db, f.worktrees, {
      limits: { maxPreparedPerRepo: 1, maxTotalPrepared: 2, maxConcurrentPrep: 1, maxAgeMs: 600_000 },
      repositories: { 'repo-alpha': f.repoDir },
    });
    const coordinator = new WorktreePoolCoordinator({
      worktrees: f.worktrees,
      getPool: () => pool,
      getRevisionReviews: () => undefined,
      getProjects: () => [{ id: 'repo-alpha', rootPath: f.repoDir }],
      isUseEnabled: () => true,
    });
    coordinator.attach();

    // 1. Happy path end-to-end: ensure() -> coordinator -> adoptPrepared with node_modules junction.
    const warm1 = await pool.warmPool({ repositoryKey: 'repo-alpha', count: 1 });
    const prep1 = warm1.prepared[0]!;
    expect(fs.lstatSync(path.join(prep1.worktreePath, 'node_modules')).isSymbolicLink()).toBe(true);

    type WorktreeRunFn = (cwd: string, args: string[], opts?: unknown) => Promise<{ out: Buffer; code: number }>;
    const svc = f.worktrees as unknown as { run: WorktreeRunFn; write: (file: string, rec: unknown) => void };
    const origRun = svc.run.bind(f.worktrees);
    let junctionUnlinkedBeforeMove = false;
    svc.run = async (cwd: string, args: string[], opts?: unknown) => {
      if (args[0] === 'worktree' && args[1] === 'move' && args[2] && path.resolve(args[2]).toLowerCase() === path.resolve(prep1.worktreePath).toLowerCase()) {
        junctionUnlinkedBeforeMove = !fs.lstatSync(path.join(prep1.worktreePath, 'node_modules'), { throwIfNoEntry: false });
      }
      return origRun(cwd, args, opts);
    };

    const pooledWt = await f.worktrees.ensure({ projectRoot: f.repoDir, teamKey: 'team-junc-e2e', handle: 'pooled' });
    svc.run = origRun;
    await coordinator.waitForPendingWarms();

    const directWt = await f.worktrees.ensure({ projectRoot: f.repoDir, teamKey: 'team-junc-e2e', handle: 'direct' }, { bypassPool: true });

    expect(coordinator.getRuntimeStatus().poolClaims).toBe(1);
    expect(junctionUnlinkedBeforeMove).toBe(true);
    expect(fs.existsSync(prep1.worktreePath)).toBe(false);
    expect(fs.lstatSync(path.join(pooledWt.path, 'node_modules')).isSymbolicLink()).toBe(true);
    expect(fs.realpathSync.native(path.join(pooledWt.path, 'node_modules')).toLowerCase())
      .toBe(fs.realpathSync.native(srcNm).toLowerCase());
    expect(fs.realpathSync.native(path.join(pooledWt.path, 'node_modules')).toLowerCase())
      .toBe(fs.realpathSync.native(path.join(directWt.path, 'node_modules')).toLowerCase());
    expect(fs.readFileSync(realDepFile, 'utf8')).toBe('export const realDep = 42;\n');

    // locate() and .json record match on-demand behavior.
    const locatedPooled = await f.worktrees.locate({ projectRoot: f.repoDir, teamKey: 'team-junc-e2e', handle: 'pooled' });
    expect(locatedPooled).toEqual({ path: pooledWt.path, branch: pooledWt.branch });
    const pooledRecord = JSON.parse(fs.readFileSync(`${pooledWt.path}.json`, 'utf8')) as Record<string, unknown>;
    const directRecord = JSON.parse(fs.readFileSync(`${directWt.path}.json`, 'utf8')) as Record<string, unknown>;
    expect(Object.keys(pooledRecord).sort()).toEqual(Object.keys(directRecord).sort());
    expect(pooledRecord.path).toBe(pooledWt.path);
    expect(pooledRecord.branch).toBe(pooledWt.branch);

    // snapshot() skips the node_modules junction (even if .gitignore does not ignore node_modules).
    fs.writeFileSync(path.join(pooledWt.path, '.gitignore'), '', 'utf8');
    fs.writeFileSync(path.join(directWt.path, '.gitignore'), '', 'utf8');
    const pooledSnap = await f.worktrees.snapshot(pooledWt.path, 'test pooled snap', { agent: true });
    const directSnap = await f.worktrees.snapshot(directWt.path, 'test direct snap', { agent: true });
    const pooledTreeFiles = runGit(pooledWt.path, ['ls-tree', '-r', '--name-only', pooledSnap.commit]).split(/\r?\n/).filter(Boolean);
    const directTreeFiles = runGit(directWt.path, ['ls-tree', '-r', '--name-only', directSnap.commit]).split(/\r?\n/).filter(Boolean);
    expect(pooledTreeFiles.some((p) => p.startsWith('node_modules'))).toBe(false);
    expect(pooledTreeFiles).toEqual(directTreeFiles);
    // Restore .gitignore in pooledWt before integrating a real code edit.
    fs.writeFileSync(path.join(pooledWt.path, '.gitignore'), 'node_modules/\n', 'utf8');
    fs.writeFileSync(path.join(pooledWt.path, 'src/sample.ts'), 'export const a = 99;\n', 'utf8');
    const scan = await f.worktrees.scan(pooledWt);
    const sampleEntry = scan.entries.find((e) => e.path === 'src/sample.ts');
    expect(sampleEntry).toBeDefined();
    const integrated = await f.worktrees.integrateSelected(pooledWt, 'pooled', {
      files: [{ path: 'src/sample.ts', after: sampleEntry!.after }],
    });
    expect(integrated.state).toBe('integrated');
    expect(fs.readFileSync(path.join(f.repoDir, 'src/sample.ts'), 'utf8')).toBe('export const a = 99;\n');
    expect(fs.readFileSync(realDepFile, 'utf8')).toBe('export const realDep = 42;\n');
    expect(fs.lstatSync(path.join(pooledWt.path, 'node_modules')).isSymbolicLink()).toBe(true);

    // 2. Junction rollback when move-back SUCCEEDS (write() throws AFTER linkSourceDependencies linked targetDir/node_modules).
    await coordinator.waitForPendingWarms();
    const prep2 = pool.status().entries.find((e) => e.poolState === 'prepared')!;
    expect(prep2).toBeDefined();
    const target2 = (await f.worktrees.locate({ projectRoot: f.repoDir, teamKey: 'team-junc-rb1', handle: 'rbok' }))!;
    const origWrite = svc.write.bind(f.worktrees);
    let writeThrew2 = false;
    let unlinkedBeforeMoveBack = false;
    svc.write = (file: string, rec: unknown) => {
      if (!writeThrew2 && path.resolve(file).toLowerCase() === path.resolve(`${target2.path}.json`).toLowerCase()) {
        writeThrew2 = true;
        // Confirm targetDir/node_modules junction WAS already created right before write().
        expect(fs.lstatSync(path.join(target2.path, 'node_modules')).isSymbolicLink()).toBe(true);
        throw new Error('injected write failure after junction re-link');
      }
      origWrite(file, rec);
    };
    svc.run = async (cwd: string, args: string[], opts?: unknown) => {
      if (args[0] === 'worktree' && args[1] === 'move' && args[2] && path.resolve(args[2]).toLowerCase() === path.resolve(target2.path).toLowerCase()) {
        unlinkedBeforeMoveBack = !fs.lstatSync(path.join(target2.path, 'node_modules'), { throwIfNoEntry: false });
      }
      return origRun(cwd, args, opts);
    };
    const wtRbOk = await f.worktrees.ensure({ projectRoot: f.repoDir, teamKey: 'team-junc-rb1', handle: 'rbok' });
    svc.write = origWrite;
    svc.run = origRun;

    expect(writeThrew2).toBe(true);
    expect(unlinkedBeforeMoveBack).toBe(true);
    expect(pool.getEntry(prep2.id)?.poolState).toBe('archived');
    expect(fs.existsSync(prep2.worktreePath)).toBe(false);
    expect(wtRbOk.branch).toBe(target2.branch);
    expect(fs.lstatSync(path.join(wtRbOk.path, 'node_modules')).isSymbolicLink()).toBe(true);
    expect(fs.readFileSync(realDepFile, 'utf8')).toBe('export const realDep = 42;\n');

    // 3. Junction rollback when move-back FAILS (branch -m fails + move-back fails; discard unlinks junction at targetDir cleanly).
    await pool.warmPool({ repositoryKey: 'repo-alpha', count: 1 });
    const prep3 = pool.status().entries.find((e) => e.poolState === 'prepared')!;
    expect(prep3).toBeDefined();
    expect(fs.lstatSync(path.join(prep3.worktreePath, 'node_modules')).isSymbolicLink()).toBe(true);
    const target3 = (await f.worktrees.locate({ projectRoot: f.repoDir, teamKey: 'team-junc-rb2', handle: 'rbfail' }))!;
    const removals: string[][] = [];
    let unlinkedBeforeDiscardRemove = false;
    svc.run = async (cwd: string, args: string[], opts?: unknown) => {
      if (args[0] === 'branch' && args[1] === '-m' && args[2] === prep3.branch && args[3] === target3.branch) {
        throw new Error('injected branch -m failure for junction rollback');
      }
      if (args[0] === 'worktree' && args[1] === 'move' && args[2] && path.resolve(args[2]).toLowerCase() === path.resolve(target3.path).toLowerCase()) {
        throw new Error('injected move-back failure for junction rollback');
      }
      if (args[0] === 'worktree' && args[1] === 'remove') {
        removals.push([...args]);
        unlinkedBeforeDiscardRemove = !fs.lstatSync(path.join(target3.path, 'node_modules'), { throwIfNoEntry: false });
      }
      return origRun(cwd, args, opts);
    };
    const wtRbFail = await f.worktrees.ensure({ projectRoot: f.repoDir, teamKey: 'team-junc-rb2', handle: 'rbfail' });
    svc.run = origRun;

    expect(removals).toEqual([['worktree', 'remove', path.resolve(target3.path)]]);
    expect(unlinkedBeforeDiscardRemove).toBe(true);
    expect(pool.getEntry(prep3.id)?.poolState).toBe('archived');
    expect(fs.existsSync(prep3.worktreePath)).toBe(false);
    expect(fs.existsSync(`${prep3.worktreePath}.json`)).toBe(false);
    expect(runGit(f.repoDir, ['branch', '--list', prep3.branch])).toBe('');
    expect(wtRbFail.branch).toBe(target3.branch);
    expect(fs.lstatSync(path.join(wtRbFail.path, 'node_modules')).isSymbolicLink()).toBe(true);
    expect(fs.readFileSync(realDepFile, 'utf8')).toBe('export const realDep = 42;\n');
  }, 90_000);

  it('TDD (d): updateEntryLocation and safeDiscardFreshClaim refuse teammate active rows, mismatched owner/branch/state, and dirty worktree files', async () => {
    const f = createFixture();
    const pool = new WorktreePrepPool(f.db, f.worktrees, {
      limits: { maxPreparedPerRepo: 2, maxTotalPrepared: 4, maxConcurrentPrep: 2, maxAgeMs: 600_000 },
      repositories: { 'repo-alpha': f.repoDir },
    });

    await pool.warmPool({ repositoryKey: 'repo-alpha', count: 2 });
    const claimA = await pool.claimPreparedWorktree({
      repositoryKey: 'repo-alpha',
      ownerAgentId: 'alice',
      ownerSessionId: 'team-guard:alice',
    });
    const claimB = await pool.claimPreparedWorktree({
      repositoryKey: 'repo-alpha',
      ownerAgentId: 'bob',
      ownerSessionId: 'team-guard:bob',
    });
    expect(claimA).toBeDefined();
    expect(claimB).toBeDefined();

    // 1. updateEntryLocation refuses to move claimA onto teammate claimB's active path.
    expect(() => pool.updateEntryLocation(claimA!.entryId, {
      worktreePath: claimB!.worktreePath,
      branch: claimA!.branch,
    })).toThrow(/already tracked by active pool entry/i);

    // 2. updateEntryLocation refuses mismatched owner when expectedOwnerSessionId is enforced.
    expect(() => pool.updateEntryLocation(claimA!.entryId, {
      worktreePath: claimA!.worktreePath,
      branch: claimA!.branch,
      expectedOwnerSessionId: 'team-guard:intruder',
    })).toThrow(/Owner session mismatch/i);

    // 3. safeDiscardFreshClaim refuses mismatched owner, path, or expectedBranch.
    await pool.safeDiscardFreshClaim(
      claimA!.entryId, 'team-guard:intruder', claimA!.worktreePath, claimA!.branch,
    );
    expect(pool.getEntry(claimA!.entryId)?.poolState).toBe('claimed');
    expect(fs.existsSync(path.join(claimA!.worktreePath, '.git'))).toBe(true);

    await pool.safeDiscardFreshClaim(
      claimA!.entryId, 'team-guard:alice', claimA!.worktreePath, 'agentic-os/wrong/branch',
    );
    expect(pool.getEntry(claimA!.entryId)?.poolState).toBe('claimed');
    expect(fs.existsSync(path.join(claimA!.worktreePath, '.git'))).toBe(true);

    // 4. safeDiscardFreshClaim refuses when another active row shares the same path (case-variant collision in SQLite).
    const ts = new Date().toISOString();
    const caseVariantPath = claimA!.worktreePath.toUpperCase();
    f.db.transaction((raw) => {
      raw.prepare(
        `INSERT INTO worktree_pool_entries (
          id, repository_key, worktree_path, branch, base_commit_sha, pool_state,
          owner_agent_id, owner_session_id, base_ref, refreshed_at, created_at, updated_at
        ) VALUES ('wt_teammate_collision', 'repo-alpha', ?, ?, ?, 'claimed', 'carol', 'team-guard:carol', 'HEAD', NULL, ?, ?)`,
      ).run(caseVariantPath, 'agentic-os/team/carol', claimA!.baseCommitSha, ts, ts);
    });
    await pool.safeDiscardFreshClaim(
      claimA!.entryId, 'team-guard:alice', claimA!.worktreePath, claimA!.branch,
    );
    expect(pool.getEntry(claimA!.entryId)?.poolState).toBe('claimed');
    expect(fs.existsSync(path.join(claimA!.worktreePath, '.git'))).toBe(true);

    // Clean up synthetic collision row.
    f.db.transaction((raw) => { raw.prepare("DELETE FROM worktree_pool_entries WHERE id = 'wt_teammate_collision'").run(); });

    // 5. safeDiscardFreshClaim refuses to delete dirty worktree files (preserves edits and marks entry dirty).
    const dirtyFile = path.join(claimB!.worktreePath, 'uncommitted-work.ts');
    fs.writeFileSync(dirtyFile, 'export const precious = true;\n', 'utf8');
    await pool.safeDiscardFreshClaim(
      claimB!.entryId, 'team-guard:bob', claimB!.worktreePath, claimB!.branch,
    );
    expect(fs.readFileSync(dirtyFile, 'utf8')).toBe('export const precious = true;\n');
    expect(pool.getEntry(claimB!.entryId)?.poolState).toBe('dirty');

    // 6. updateEntryLocation refuses non-claimed ('dirty') entry.
    expect(() => pool.updateEntryLocation(claimB!.entryId, {
      worktreePath: claimB!.worktreePath,
      branch: claimB!.branch,
    })).toThrow(/Cannot update worktree location/i);
  }, 60_000);

  it('TDD (e): move-back succeeds after post-rename failure, then fs.rmSync(targetDir.json) throws EBUSY -> does not enter move-failure branch, preserves poolPath with node_modules relinked, records verified restored branch and staleMetadataPaths, and preserves dirty work', async () => {
    const f = createFixture({ sourceCheckout: true });
    const srcNm = path.join(f.repoDir, 'node_modules');
    const realDepFile = path.join(srcNm, 'pkg-e', 'index.js');
    fs.mkdirSync(path.dirname(realDepFile), { recursive: true });
    fs.writeFileSync(realDepFile, 'export const e = 1;\n', 'utf8');

    const pool = new WorktreePrepPool(f.db, f.worktrees, {
      limits: { maxPreparedPerRepo: 1, maxTotalPrepared: 2, maxConcurrentPrep: 1, maxAgeMs: 600_000 },
      repositories: { 'repo-alpha': f.repoDir },
    });

    const warm = await pool.warmPool({ repositoryKey: 'repo-alpha', count: 1 });
    const prep = warm.prepared[0]!;
    const poolPath = prep.worktreePath;
    const poolBranch = prep.branch;
    const prepWt = f.worktrees.describe(poolPath)!;
    const avail = await f.worktrees.available(f.repoDir);
    expect(avail.ok).toBe(true);
    const target = (await f.worktrees.locate({ projectRoot: f.repoDir, teamKey: 'team-e-meta', handle: 'alpha' }))!;
    const targetDir = target.path;
    const targetBranch = target.branch;

    // Inject post-rename failure when cleaning up poolPath.json (after targetMetaWritten=true),
    // AND inject EBUSY when move-back tries to clean up targetDir.json.
    const origRmSync = fs.rmSync.bind(fs);
    const poolMetaNorm = path.resolve(`${poolPath}.json`).toLowerCase();
    const targetMetaNorm = path.resolve(`${targetDir}.json`).toLowerCase();
    let poolMetaThrew = false;
    let targetMetaThrew = false;
    vi.spyOn(fs, 'rmSync').mockImplementation((p, options) => {
      const norm = path.resolve(String(p)).toLowerCase();
      if (!poolMetaThrew && norm === poolMetaNorm) {
        poolMetaThrew = true;
        throw Object.assign(new Error('EPERM: pool metadata locked'), { code: 'EPERM' });
      }
      if (!targetMetaThrew && norm === targetMetaNorm) {
        targetMetaThrew = true;
        throw Object.assign(new Error('EBUSY: target metadata locked'), { code: 'EBUSY' });
      }
      return origRmSync(p, options);
    });

    let caughtErr: unknown;
    try {
      await f.worktrees.adoptPrepared(prepWt, {
        avail: avail.ok ? avail : { top: '', rel: '', common: '' },
        dir: targetDir,
        branch: targetBranch,
      });
    } catch (err) {
      caughtErr = err;
    }
    vi.restoreAllMocks();

    expect(poolMetaThrew).toBe(true);
    expect(targetMetaThrew).toBe(true);
    expect(caughtErr).toBeInstanceOf(Error);
    expect((caughtErr as Error).message).toMatch(/EPERM: pool metadata locked/);

    // Move-back succeeded: poolPath stays intact with node_modules re-linked and branch restored.
    expect(fs.existsSync(path.join(poolPath, '.git'))).toBe(true);
    expect(fs.existsSync(path.join(targetDir, '.git'))).toBe(false);
    expect(fs.lstatSync(path.join(poolPath, 'node_modules'), { throwIfNoEntry: false })?.isSymbolicLink()).toBe(true);
    expect(runGit(poolPath, ['symbolic-ref', '-q', '--short', 'HEAD'])).toBe(poolBranch);
    expect(fs.readFileSync(realDepFile, 'utf8')).toBe('export const e = 1;\n');

    // Verified restored branch and stale targetDir.json are recorded in adoptedFallback.
    const fb = (caughtErr as {
      adoptedFallback?: { path: string; branch: string; unresolved?: boolean; staleMetadataPaths?: string[] };
    }).adoptedFallback;
    expect(fb).toBeDefined();
    expect(fb?.unresolved).not.toBe(true);
    expect(path.resolve(fb!.path).toLowerCase()).toBe(path.resolve(poolPath).toLowerCase());
    expect(fb!.branch).toBe(poolBranch);
    expect(fb!.staleMetadataPaths?.map((p) => path.resolve(p).toLowerCase())).toContain(targetMetaNorm);

    // Dirty work at poolPath is never discarded if a subsequent safeDiscardFreshClaim runs.
    const claim = await pool.claimPreparedWorktree({
      repositoryKey: 'repo-alpha',
      ownerAgentId: 'alpha',
      ownerSessionId: 'team-e-meta:alpha',
    });
    expect(claim?.entryId).toBe(prep.id);
    const dirtyFile = path.join(poolPath, 'teammate-dirty.txt');
    fs.writeFileSync(dirtyFile, 'keep me safe\n', 'utf8');
    await pool.safeDiscardFreshClaim(prep.id, 'team-e-meta:alpha', fb!.path, fb!.branch);
    expect(fs.readFileSync(dirtyFile, 'utf8')).toBe('keep me safe\n');
    expect(pool.getEntry(prep.id)?.poolState).toBe('dirty');
  }, 60_000);

  it('TDD (f): move-back fails (double failure) AND fs.rmSync(poolPath.json) throws EPERM -> adoptPrepared still writes fallbackPath.json & attaches adoptedFallback with staleMetadataPaths, coordinator discards clean moved claim, and preserves dirty file or other-owner active row at fallbackPath', async () => {
    // Sub-case 1: Direct adoptPrepared double failure + EPERM on poolPath.json.
    const f1 = createFixture();
    const pool1 = new WorktreePrepPool(f1.db, f1.worktrees, {
      limits: { maxPreparedPerRepo: 1, maxTotalPrepared: 2, maxConcurrentPrep: 1, maxAgeMs: 600_000 },
      repositories: { 'repo-alpha': f1.repoDir },
    });
    const warm1 = await pool1.warmPool({ repositoryKey: 'repo-alpha', count: 1 });
    const prep1 = warm1.prepared[0]!;
    const target1 = (await f1.worktrees.locate({ projectRoot: f1.repoDir, teamKey: 'team-f-direct', handle: 'alpha' }))!;
    const avail1 = await f1.worktrees.available(f1.repoDir);
    expect(avail1.ok).toBe(true);
    const prepWt1 = f1.worktrees.describe(prep1.worktreePath)!;

    type WorktreeRunFn = (cwd: string, args: string[], opts?: unknown) => Promise<{ out: Buffer; code: number }>;
    const svc1 = f1.worktrees as unknown as { run: WorktreeRunFn };
    const origRun1 = svc1.run.bind(f1.worktrees);
    svc1.run = async (cwd: string, args: string[], opts?: unknown) => {
      if (args[0] === 'branch' && args[1] === '-m' && args[2] === prep1.branch && args[3] === target1.branch) {
        throw new Error('injected branch -m failure for (f1)');
      }
      if (args[0] === 'worktree' && args[1] === 'move' && args[2] && path.resolve(args[2]).toLowerCase() === path.resolve(target1.path).toLowerCase()) {
        throw new Error('injected move-back failure for (f1)');
      }
      return origRun1(cwd, args, opts);
    };
    const origRmSync = fs.rmSync.bind(fs);
    const pool1MetaNorm = path.resolve(`${prep1.worktreePath}.json`).toLowerCase();
    let rmPoolMetaThrew1 = false;
    vi.spyOn(fs, 'rmSync').mockImplementation((p, options) => {
      if (!rmPoolMetaThrew1 && path.resolve(String(p)).toLowerCase() === pool1MetaNorm) {
        rmPoolMetaThrew1 = true;
        throw Object.assign(new Error('EPERM: locked poolPath.json'), { code: 'EPERM' });
      }
      return origRmSync(p, options);
    });

    let caught1: unknown;
    try {
      await f1.worktrees.adoptPrepared(prepWt1, {
        avail: avail1.ok ? avail1 : { top: '', rel: '', common: '' },
        dir: target1.path,
        branch: target1.branch,
      });
    } catch (err) {
      caught1 = err;
    }
    svc1.run = origRun1;
    vi.restoreAllMocks();

    expect(rmPoolMetaThrew1).toBe(true);
    expect(caught1).toBeInstanceOf(Error);
    expect((caught1 as Error).message).toMatch(/injected branch -m failure for \(f1\)/);
    expect(fs.existsSync(`${target1.path}.json`)).toBe(true);
    expect(f1.worktrees.describe(target1.path)?.branch).toBe(prep1.branch);
    const fb1 = (caught1 as {
      adoptedFallback?: { path: string; branch: string; unresolved?: boolean; staleMetadataPaths?: string[] };
    }).adoptedFallback;
    expect(fb1).toBeDefined();
    expect(fb1?.unresolved).not.toBe(true);
    expect(path.resolve(fb1!.path).toLowerCase()).toBe(path.resolve(target1.path).toLowerCase());
    expect(fb1!.branch).toBe(prep1.branch);
    expect(fb1!.staleMetadataPaths?.map((p) => path.resolve(p).toLowerCase())).toContain(pool1MetaNorm);

    // Sub-case 2: Coordinator cleans up fresh moved claim cleanly when double failure + EPERM on poolPath.json occurs.
    const f2 = createFixture();
    const pool2 = new WorktreePrepPool(f2.db, f2.worktrees, {
      limits: { maxPreparedPerRepo: 1, maxTotalPrepared: 2, maxConcurrentPrep: 1, maxAgeMs: 600_000 },
      repositories: { 'repo-alpha': f2.repoDir },
    });
    const coord2 = new WorktreePoolCoordinator({
      worktrees: f2.worktrees,
      getPool: () => pool2,
      getRevisionReviews: () => undefined,
      getProjects: () => [{ id: 'repo-alpha', rootPath: f2.repoDir }],
      isUseEnabled: () => true,
    });
    coord2.attach();
    const warm2 = await pool2.warmPool({ repositoryKey: 'repo-alpha', count: 1 });
    const prep2 = warm2.prepared[0]!;
    const target2 = (await f2.worktrees.locate({ projectRoot: f2.repoDir, teamKey: 'team-f-coord', handle: 'beta' }))!;
    const svc2 = f2.worktrees as unknown as { run: WorktreeRunFn };
    const origRun2 = svc2.run.bind(f2.worktrees);
    svc2.run = async (cwd: string, args: string[], opts?: unknown) => {
      if (args[0] === 'branch' && args[1] === '-m' && args[2] === prep2.branch && args[3] === target2.branch) {
        throw new Error('injected branch -m failure for (f2)');
      }
      if (args[0] === 'worktree' && args[1] === 'move' && args[2] && path.resolve(args[2]).toLowerCase() === path.resolve(target2.path).toLowerCase()) {
        throw new Error('injected move-back failure for (f2)');
      }
      return origRun2(cwd, args, opts);
    };
    const pool2MetaNorm = path.resolve(`${prep2.worktreePath}.json`).toLowerCase();
    vi.spyOn(fs, 'rmSync').mockImplementation((p, options) => {
      if (path.resolve(String(p)).toLowerCase() === pool2MetaNorm) {
        throw Object.assign(new Error('EPERM: locked poolPath.json'), { code: 'EPERM' });
      }
      return origRmSync(p, options);
    });

    const ensured2 = await f2.worktrees.ensure({ projectRoot: f2.repoDir, teamKey: 'team-f-coord', handle: 'beta' });
    svc2.run = origRun2;
    vi.restoreAllMocks();

    expect(path.resolve(ensured2.path).toLowerCase()).toBe(path.resolve(target2.path).toLowerCase());
    expect(ensured2.branch).toBe(target2.branch);
    expect(runGit(ensured2.path, ['symbolic-ref', '-q', '--short', 'HEAD'])).toBe(target2.branch);
    expect(pool2.getEntry(prep2.id)?.poolState).toBe('archived');
    expect(runGit(f2.repoDir, ['branch', '--list', prep2.branch])).toBe('');

    // Sub-case 3: Dirty file at fallbackPath is PRESERVED (never discarded).
    const f3 = createFixture();
    const pool3 = new WorktreePrepPool(f3.db, f3.worktrees, {
      limits: { maxPreparedPerRepo: 1, maxTotalPrepared: 2, maxConcurrentPrep: 1, maxAgeMs: 600_000 },
      repositories: { 'repo-alpha': f3.repoDir },
    });
    const coord3 = new WorktreePoolCoordinator({
      worktrees: f3.worktrees,
      getPool: () => pool3,
      getRevisionReviews: () => undefined,
      getProjects: () => [{ id: 'repo-alpha', rootPath: f3.repoDir }],
      isUseEnabled: () => true,
    });
    coord3.attach();
    const warm3 = await pool3.warmPool({ repositoryKey: 'repo-alpha', count: 1 });
    const prep3 = warm3.prepared[0]!;
    const target3 = (await f3.worktrees.locate({ projectRoot: f3.repoDir, teamKey: 'team-f-dirty', handle: 'gamma' }))!;
    const dirtyAtFallback = path.join(target3.path, 'unsaved-teammate.ts');
    const svc3 = f3.worktrees as unknown as { run: WorktreeRunFn };
    const origRun3 = svc3.run.bind(f3.worktrees);
    svc3.run = async (cwd: string, args: string[], opts?: unknown) => {
      if (args[0] === 'branch' && args[1] === '-m' && args[2] === prep3.branch && args[3] === target3.branch) {
        fs.writeFileSync(dirtyAtFallback, 'export const keepDirty = true;\n', 'utf8');
        throw new Error('injected branch -m failure for (f3)');
      }
      if (args[0] === 'worktree' && args[1] === 'move' && args[2] && path.resolve(args[2]).toLowerCase() === path.resolve(target3.path).toLowerCase()) {
        throw new Error('injected move-back failure for (f3)');
      }
      return origRun3(cwd, args, opts);
    };
    const pool3MetaNorm = path.resolve(`${prep3.worktreePath}.json`).toLowerCase();
    vi.spyOn(fs, 'rmSync').mockImplementation((p, options) => {
      if (path.resolve(String(p)).toLowerCase() === pool3MetaNorm) {
        throw Object.assign(new Error('EPERM: locked poolPath.json'), { code: 'EPERM' });
      }
      return origRmSync(p, options);
    });

    let err3: unknown;
    try {
      await f3.worktrees.ensure({ projectRoot: f3.repoDir, teamKey: 'team-f-dirty', handle: 'gamma' });
    } catch (err) {
      err3 = err;
    }
    svc3.run = origRun3;
    vi.restoreAllMocks();

    expect(err3).toBeInstanceOf(Error);
    expect((err3 as { code?: string }).code).toBe('CONFLICT');
    expect(fs.existsSync(dirtyAtFallback)).toBe(true);
    expect(fs.readFileSync(dirtyAtFallback, 'utf8')).toBe('export const keepDirty = true;\n');
    expect(pool3.getEntry(prep3.id)?.poolState).toBe('dirty');

    // Retry on the dirty un-adopted targetDir also fails closed with CONFLICT while preserving dirty edits.
    await expect(
      f3.worktrees.ensure({ projectRoot: f3.repoDir, teamKey: 'team-f-dirty', handle: 'gamma' }),
    ).rejects.toMatchObject({ code: 'CONFLICT' });
    expect(fs.readFileSync(dirtyAtFallback, 'utf8')).toBe('export const keepDirty = true;\n');

    // Sub-case 4: Other-owner active row at fallbackPath is PRESERVED (never discarded) AND ensure + retries refuse fail-closed with CONFLICT.
    const f4 = createFixture();
    const pool4 = new WorktreePrepPool(f4.db, f4.worktrees, {
      limits: { maxPreparedPerRepo: 1, maxTotalPrepared: 2, maxConcurrentPrep: 1, maxAgeMs: 600_000 },
      repositories: { 'repo-alpha': f4.repoDir },
    });
    const coord4 = new WorktreePoolCoordinator({
      worktrees: f4.worktrees,
      getPool: () => pool4,
      getRevisionReviews: () => undefined,
      getProjects: () => [{ id: 'repo-alpha', rootPath: f4.repoDir }],
      isUseEnabled: () => true,
    });
    coord4.attach();
    const warm4 = await pool4.warmPool({ repositoryKey: 'repo-alpha', count: 1 });
    const prep4 = warm4.prepared[0]!;
    const target4 = (await f4.worktrees.locate({ projectRoot: f4.repoDir, teamKey: 'team-f-other', handle: 'delta' }))!;
    const svc4 = f4.worktrees as unknown as { run: WorktreeRunFn };
    const origRun4 = svc4.run.bind(f4.worktrees);
    svc4.run = async (cwd: string, args: string[], opts?: unknown) => {
      if (args[0] === 'branch' && args[1] === '-m' && args[2] === prep4.branch && args[3] === target4.branch) {
        const ts = new Date().toISOString();
        f4.db.transaction((raw) => {
          raw.prepare(
            `INSERT INTO worktree_pool_entries (
              id, repository_key, worktree_path, branch, base_commit_sha, pool_state,
              owner_agent_id, owner_session_id, base_ref, refreshed_at, created_at, updated_at
            ) VALUES ('wt_other_owner_f4', 'repo-alpha', ?, 'agentic-os/other/owner', ?, 'claimed', 'other', 'team-other:other', 'HEAD', NULL, ?, ?)`,
          ).run(target4.path, prep4.baseCommitSha, ts, ts);
        });
        throw new Error('injected branch -m failure for (f4)');
      }
      if (args[0] === 'worktree' && args[1] === 'move' && args[2] && path.resolve(args[2]).toLowerCase() === path.resolve(target4.path).toLowerCase()) {
        throw new Error('injected move-back failure for (f4)');
      }
      return origRun4(cwd, args, opts);
    };
    const pool4MetaNorm = path.resolve(`${prep4.worktreePath}.json`).toLowerCase();
    vi.spyOn(fs, 'rmSync').mockImplementation((p, options) => {
      if (path.resolve(String(p)).toLowerCase() === pool4MetaNorm) {
        throw Object.assign(new Error('EPERM: locked poolPath.json'), { code: 'EPERM' });
      }
      return origRmSync(p, options);
    });

    const discardSpy4 = vi.spyOn(f4.worktrees, 'discard');
    const refreshSpy4 = vi.spyOn(f4.worktrees, 'refresh');
    let err4: unknown;
    try {
      await f4.worktrees.ensure({ projectRoot: f4.repoDir, teamKey: 'team-f-other', handle: 'delta' });
    } catch (err) {
      err4 = err;
    }
    svc4.run = origRun4;
    vi.restoreAllMocks();

    expect(err4).toBeInstanceOf(Error);
    expect((err4 as { code?: string }).code).toBe('CONFLICT');
    expect(discardSpy4).not.toHaveBeenCalled();
    expect(fs.existsSync(path.join(target4.path, '.git'))).toBe(true);
    expect(fs.existsSync(`${target4.path}.json`)).toBe(true);
    expect(pool4.getEntry('wt_other_owner_f4')?.poolState).toBe('claimed');
    expect(pool4.getEntry('wt_other_owner_f4')?.ownerSessionId).toBe('team-other:other');
    expect(pool4.getEntry(prep4.id)?.poolState).not.toBe('archived');
    const refreshCallsBeforeRetry = refreshSpy4.mock.calls.length;

    // Second retry with .git + sidecar already present MUST still fail closed with CONFLICT and never mutate/refresh/discard.
    await expect(
      f4.worktrees.ensure({ projectRoot: f4.repoDir, teamKey: 'team-f-other', handle: 'delta' }),
    ).rejects.toMatchObject({ code: 'CONFLICT' });
    expect(fs.existsSync(path.join(target4.path, '.git'))).toBe(true);
    expect(pool4.getEntry('wt_other_owner_f4')?.poolState).toBe('claimed');
    expect(pool4.getEntry(prep4.id)?.poolState).not.toBe('archived');

    // bypassPool: true retry MUST ALSO fail closed with CONFLICT and keep target4.path and wt_other_owner_f4 intact.
    await expect(
      f4.worktrees.ensure({ projectRoot: f4.repoDir, teamKey: 'team-f-other', handle: 'delta' }, { bypassPool: true }),
    ).rejects.toMatchObject({ code: 'CONFLICT' });
    expect(fs.existsSync(path.join(target4.path, '.git'))).toBe(true);
    expect(pool4.getEntry('wt_other_owner_f4')?.poolState).toBe('claimed');
    expect(refreshSpy4.mock.calls.length).toBe(refreshCallsBeforeRetry);
  }, 90_000);

  it('TDD (f5): pre-adopt cross-owner conflict refuses fail-closed with CONFLICT and cleanly discards unused fresh pool claim, while legitimate same-owner dirty recovery still succeeds intact', async () => {
    // Part 1: Pre-existing active other-owner row at targetDir before ensure() runs -> immediate CONFLICT refusal, no takeover.
    const f1 = createFixture();
    const pool1 = new WorktreePrepPool(f1.db, f1.worktrees, {
      limits: { maxPreparedPerRepo: 1, maxTotalPrepared: 2, maxConcurrentPrep: 1, maxAgeMs: 600_000 },
      repositories: { 'repo-alpha': f1.repoDir },
    });
    const coord1 = new WorktreePoolCoordinator({
      worktrees: f1.worktrees,
      getPool: () => pool1,
      getRevisionReviews: () => undefined,
      getProjects: () => [{ id: 'repo-alpha', rootPath: f1.repoDir }],
      isUseEnabled: () => true,
    });
    coord1.attach();

    const target1 = (await f1.worktrees.locate({ projectRoot: f1.repoDir, teamKey: 'team-f5-req', handle: 'alpha' }))!;
    // Create an existing worktree at target1.path owned by team-other:other in SQLite.
    const seededWt = await f1.worktrees.ensure(
      { projectRoot: f1.repoDir, teamKey: 'team-f5-req', handle: 'alpha' },
      { bypassPool: true },
    );
    const otherMarker = path.join(seededWt.path, 'other-owner-file.txt');
    fs.writeFileSync(otherMarker, 'belongs to team-other:other\n', 'utf8');
    const ts1 = new Date().toISOString();
    f1.db.transaction((raw) => {
      raw.prepare(
        `INSERT INTO worktree_pool_entries (
          id, repository_key, worktree_path, branch, base_commit_sha, pool_state,
          owner_agent_id, owner_session_id, base_ref, refreshed_at, created_at, updated_at
        ) VALUES ('wt_preadopt_other', 'repo-alpha', ?, ?, ?, 'claimed', 'other', 'team-other:other', 'HEAD', NULL, ?, ?)`,
      ).run(target1.path, seededWt.branch, seededWt.base, ts1, ts1);
    });
    await pool1.warmPool({ repositoryKey: 'repo-alpha', count: 1 });

    await expect(
      f1.worktrees.ensure({ projectRoot: f1.repoDir, teamKey: 'team-f5-req', handle: 'alpha' }),
    ).rejects.toMatchObject({ code: 'CONFLICT' });
    expect(fs.readFileSync(otherMarker, 'utf8')).toBe('belongs to team-other:other\n');
    expect(pool1.getEntry('wt_preadopt_other')?.poolState).toBe('claimed');

    // Part 2: Race where team-other:other row appears right before pool.assertCanAdoptPath inside claimPrepared ->
    // rejects fail-closed with CONFLICT, preserves team-other:other, and cleanly discards the unused fresh pool claim on poolPath.
    const f2 = createFixture();
    const pool2 = new WorktreePrepPool(f2.db, f2.worktrees, {
      limits: { maxPreparedPerRepo: 1, maxTotalPrepared: 2, maxConcurrentPrep: 1, maxAgeMs: 600_000 },
      repositories: { 'repo-alpha': f2.repoDir },
    });
    const coord2 = new WorktreePoolCoordinator({
      worktrees: f2.worktrees,
      getPool: () => pool2,
      getRevisionReviews: () => undefined,
      getProjects: () => [{ id: 'repo-alpha', rootPath: f2.repoDir }],
      isUseEnabled: () => true,
    });
    coord2.attach();
    const warm2 = await pool2.warmPool({ repositoryKey: 'repo-alpha', count: 1 });
    const prep2 = warm2.prepared[0]!;
    const target2 = (await f2.worktrees.locate({ projectRoot: f2.repoDir, teamKey: 'team-f5-race', handle: 'beta' }))!;
    const origClaim = pool2.claimPreparedWorktree.bind(pool2);
    vi.spyOn(pool2, 'claimPreparedWorktree').mockImplementation(async (req) => {
      const res = await origClaim(req);
      if (res) {
        const ts2 = new Date().toISOString();
        f2.db.transaction((raw) => {
          raw.prepare(
            `INSERT INTO worktree_pool_entries (
              id, repository_key, worktree_path, branch, base_commit_sha, pool_state,
              owner_agent_id, owner_session_id, base_ref, refreshed_at, created_at, updated_at
            ) VALUES ('wt_race_other', 'repo-alpha', ?, 'agentic-os/other/race', ?, 'claimed', 'other', 'team-other:other', 'HEAD', NULL, ?, ?)`,
          ).run(target2.path, prep2.baseCommitSha, ts2, ts2);
        });
      }
      return res;
    });

    await expect(
      f2.worktrees.ensure({ projectRoot: f2.repoDir, teamKey: 'team-f5-race', handle: 'beta' }),
    ).rejects.toMatchObject({ code: 'CONFLICT' });
    vi.restoreAllMocks();

    // Unused fresh pool claim on poolPath was cleanly discarded; team-other:other row stays preserved; target2 was never created.
    expect(pool2.getEntry(prep2.id)?.poolState).toBe('archived');
    expect(fs.existsSync(prep2.worktreePath)).toBe(false);
    expect(fs.existsSync(path.join(target2.path, '.git'))).toBe(false);
    expect(pool2.getEntry('wt_race_other')?.poolState).toBe('claimed');

    // Part 3: Legitimate same-owner dirty recovery STILL succeeds cleanly on retry (and bypassPool retry).
    const f3 = createFixture();
    const pool3 = new WorktreePrepPool(f3.db, f3.worktrees, {
      limits: { maxPreparedPerRepo: 1, maxTotalPrepared: 2, maxConcurrentPrep: 1, maxAgeMs: 600_000 },
      repositories: { 'repo-alpha': f3.repoDir },
    });
    const coord3 = new WorktreePoolCoordinator({
      worktrees: f3.worktrees,
      getPool: () => pool3,
      getRevisionReviews: () => undefined,
      getProjects: () => [{ id: 'repo-alpha', rootPath: f3.repoDir }],
      isUseEnabled: () => true,
    });
    coord3.attach();
    await pool3.warmPool({ repositoryKey: 'repo-alpha', count: 1 });

    const ownedWt = await f3.worktrees.ensure({ projectRoot: f3.repoDir, teamKey: 'team-f5-same', handle: 'gamma' });
    const ownedEntry = pool3.findOwnedEntry('repo-alpha', 'team-f5-same:gamma')!;
    expect(ownedEntry).toBeDefined();
    expect(ownedEntry.branch).toBe(ownedWt.branch);

    // Dirty uncommitted edits in the same owner's adopted worktree + mark dirty in pool.
    const dirtyNote = path.join(ownedWt.path, 'same-owner-dirty.ts');
    fs.writeFileSync(dirtyNote, 'export const sameOwnerWork = "intact";\n', 'utf8');
    pool3.markDirty(ownedEntry.id, 'team-f5-same:gamma');

    const recovered1 = await f3.worktrees.ensure({ projectRoot: f3.repoDir, teamKey: 'team-f5-same', handle: 'gamma' });
    expect(path.resolve(recovered1.path).toLowerCase()).toBe(path.resolve(ownedWt.path).toLowerCase());
    expect(recovered1.branch).toBe(ownedWt.branch);
    expect(fs.readFileSync(dirtyNote, 'utf8')).toBe('export const sameOwnerWork = "intact";\n');

    const recovered2 = await f3.worktrees.ensure(
      { projectRoot: f3.repoDir, teamKey: 'team-f5-same', handle: 'gamma' },
      { bypassPool: true },
    );
    expect(path.resolve(recovered2.path).toLowerCase()).toBe(path.resolve(ownedWt.path).toLowerCase());
    expect(fs.readFileSync(dirtyNote, 'utf8')).toBe('export const sameOwnerWork = "intact";\n');
  }, 90_000);

  it('TDD (g): unresolved rollback identity (HEAD branch unverifiable on move-back failure) -> adoptPrepared marks unresolved: true and WorktreePoolCoordinator fails closed with CONFLICT preserving worktree and diagnostic evidence', async () => {
    const f = createFixture();
    const pool = new WorktreePrepPool(f.db, f.worktrees, {
      limits: { maxPreparedPerRepo: 1, maxTotalPrepared: 2, maxConcurrentPrep: 1, maxAgeMs: 600_000 },
      repositories: { 'repo-alpha': f.repoDir },
    });
    const coordinator = new WorktreePoolCoordinator({
      worktrees: f.worktrees,
      getPool: () => pool,
      getRevisionReviews: () => undefined,
      getProjects: () => [{ id: 'repo-alpha', rootPath: f.repoDir }],
      isUseEnabled: () => true,
    });
    coordinator.attach();

    const warm = await pool.warmPool({ repositoryKey: 'repo-alpha', count: 1 });
    const prep = warm.prepared[0]!;
    const target = (await f.worktrees.locate({ projectRoot: f.repoDir, teamKey: 'team-g-unres', handle: 'omega' }))!;

    type WorktreeRunFn = (cwd: string, args: string[], opts?: unknown) => Promise<{ out: Buffer; code: number }>;
    type GitSyncFn = (dir: string, args: string[]) => string | undefined;
    const svc = f.worktrees as unknown as { run: WorktreeRunFn; gitSync: GitSyncFn };
    const origRun = svc.run.bind(f.worktrees);
    const origGitSync = svc.gitSync.bind(f.worktrees);

    svc.run = async (cwd: string, args: string[], opts?: unknown) => {
      if (args[0] === 'branch' && args[1] === '-m' && args[2] === prep.branch && args[3] === target.branch) {
        throw new Error('injected branch -m failure for (g)');
      }
      if (args[0] === 'worktree' && args[1] === 'move' && args[2] && path.resolve(args[2]).toLowerCase() === path.resolve(target.path).toLowerCase()) {
        throw new Error('injected move-back failure for (g)');
      }
      return origRun(cwd, args, opts);
    };
    svc.gitSync = (dir: string, args: string[]) => {
      if (args[0] === 'symbolic-ref' && args.includes('HEAD') && path.resolve(dir).toLowerCase() === path.resolve(target.path).toLowerCase()) {
        return undefined;
      }
      return origGitSync(dir, args);
    };

    const safeDiscardSpy = vi.spyOn(pool, 'safeDiscardFreshClaim');
    const discardSpy = vi.spyOn(f.worktrees, 'discard');

    // Coordinator MUST fail closed with coded CONFLICT carrying adoptedFallback.unresolved === true (never swallowed by ensureAt).
    let errG: unknown;
    try {
      await f.worktrees.ensure({ projectRoot: f.repoDir, teamKey: 'team-g-unres', handle: 'omega' });
    } catch (err) {
      errG = err;
    }

    svc.run = origRun;
    svc.gitSync = origGitSync;

    expect(errG).toBeInstanceOf(Error);
    expect((errG as { code?: string }).code).toBe('CONFLICT');
    expect((errG as { adoptedFallback?: { unresolved?: boolean; path?: string } }).adoptedFallback?.unresolved).toBe(true);

    // Coordinator MUST NOT discard on unresolved rollback identity; worktree and DB entry remain preserved.
    expect(safeDiscardSpy).not.toHaveBeenCalled();
    expect(discardSpy).not.toHaveBeenCalled();
    expect(fs.existsSync(path.join(target.path, '.git'))).toBe(true);
    expect(pool.getEntry(prep.id)?.poolState).toBe('claimed');

    // Coordinator explicitly records the unresolved rollback while keeping getRuntimeStatus() shape 100% unchanged.
    const unresolved = (coordinator as unknown as {
      getUnresolvedRollbacks?: () => ReadonlyArray<{ entryId: string; path: string; reason: string }>;
    }).getUnresolvedRollbacks?.();
    expect(unresolved).toBeDefined();
    expect(unresolved).toHaveLength(1);
    expect(unresolved![0]!.entryId).toBe(prep.id);
    expect(path.resolve(unresolved![0]!.path).toLowerCase()).toBe(path.resolve(target.path).toLowerCase());
    expect(unresolved![0]!.reason).toMatch(/HEAD|branch|verify/i);

    const status = coordinator.getRuntimeStatus();
    expect(Object.keys(status).sort()).toEqual([
      'activeCount',
      'boundToWorktreeService',
      'directFallbacks',
      'failClosedRefusals',
      'poolClaims',
      'preparedCount',
      'registeredRepoCount',
      'startupReconciled',
      'startupRemovedCount',
      'useEnabled',
    ]);
    expect(status.directFallbacks).toBe(0);
    expect(status.failClosedRefusals).toBe(1);
  }, 60_000);

  it('TDD (g2): unresolved rollback target WITH an existing valid sidecar .json refuses fail-closed on initial ensure(), same-coordinator retry, and fresh-coordinator post-restart retry', async () => {
    const f = createFixture();
    const pool = new WorktreePrepPool(f.db, f.worktrees, {
      limits: { maxPreparedPerRepo: 1, maxTotalPrepared: 2, maxConcurrentPrep: 1, maxAgeMs: 600_000 },
      repositories: { 'repo-alpha': f.repoDir },
    });
    const coordinator = new WorktreePoolCoordinator({
      worktrees: f.worktrees,
      getPool: () => pool,
      getRevisionReviews: () => undefined,
      getProjects: () => [{ id: 'repo-alpha', rootPath: f.repoDir }],
      isUseEnabled: () => true,
    });
    coordinator.attach();

    const warm = await pool.warmPool({ repositoryKey: 'repo-alpha', count: 1 });
    const prep = warm.prepared[0]!;
    const avail = await f.worktrees.available(f.repoDir);
    expect(avail.ok).toBe(true);
    const target = (await f.worktrees.locate({ projectRoot: f.repoDir, teamKey: 'team-g2-sidecar', handle: 'sigma' }))!;

    // Seed an existing valid sidecar `${target.path}.json` matching avail.common and target.branch BEFORE ensure().
    const sidecarPath = `${target.path}.json`;
    fs.mkdirSync(path.dirname(sidecarPath), { recursive: true });
    const seededSidecar = {
      path: target.path,
      cwd: path.join(target.path, avail.ok ? avail.rel : ''),
      branch: target.branch,
      base: prep.baseCommitSha,
      baseAt: new Date().toISOString(),
      repoTop: avail.ok ? avail.top : f.repoDir,
      rel: avail.ok ? avail.rel : '',
    };
    const seededJson = JSON.stringify(seededSidecar, null, 1);
    fs.writeFileSync(sidecarPath, seededJson, 'utf8');

    type WorktreeRunFn = (cwd: string, args: string[], opts?: unknown) => Promise<{ out: Buffer; code: number }>;
    type GitSyncFn = (dir: string, args: string[]) => string | undefined;
    const svc = f.worktrees as unknown as { run: WorktreeRunFn; gitSync: GitSyncFn };
    const origRun = svc.run.bind(f.worktrees);
    const origGitSync = svc.gitSync.bind(f.worktrees);

    svc.run = async (cwd: string, args: string[], opts?: unknown) => {
      if (args[0] === 'branch' && args[1] === '-m' && args[2] === prep.branch && args[3] === target.branch) {
        throw new Error('injected branch -m failure for (g2)');
      }
      if (args[0] === 'worktree' && args[1] === 'move' && args[2] && path.resolve(args[2]).toLowerCase() === path.resolve(target.path).toLowerCase()) {
        throw new Error('injected move-back failure for (g2)');
      }
      return origRun(cwd, args, opts);
    };
    svc.gitSync = (dir: string, args: string[]) => {
      if (args[0] === 'symbolic-ref' && args.includes('HEAD') && path.resolve(dir).toLowerCase() === path.resolve(target.path).toLowerCase()) {
        return undefined;
      }
      return origGitSync(dir, args);
    };

    // 1. Initial ensure() MUST fail closed with coded CONFLICT and preserve diagnostic evidence, .git, and sidecar untouched.
    let err1: unknown;
    try {
      await f.worktrees.ensure({ projectRoot: f.repoDir, teamKey: 'team-g2-sidecar', handle: 'sigma' });
    } catch (err) {
      err1 = err;
    }
    expect(err1).toBeInstanceOf(Error);
    expect((err1 as { code?: string }).code).toBe('CONFLICT');
    expect((err1 as { adoptedFallback?: { unresolved?: boolean } }).adoptedFallback?.unresolved).toBe(true);
    expect(coordinator.getUnresolvedRollbacks()).toHaveLength(1);
    expect(fs.existsSync(path.join(target.path, '.git'))).toBe(true);
    expect(fs.readFileSync(sidecarPath, 'utf8')).toBe(seededJson);

    // 2. Same-coordinator retry MUST ALSO refuse fail-closed with coded CONFLICT and keep .git + sidecar untouched.
    let err2: unknown;
    try {
      await f.worktrees.ensure({ projectRoot: f.repoDir, teamKey: 'team-g2-sidecar', handle: 'sigma' });
    } catch (err) {
      err2 = err;
    }
    expect(err2).toBeInstanceOf(Error);
    expect((err2 as { code?: string }).code).toBe('CONFLICT');
    expect((err2 as { adoptedFallback?: { unresolved?: boolean } }).adoptedFallback?.unresolved).toBe(true);
    expect(fs.existsSync(path.join(target.path, '.git'))).toBe(true);
    expect(fs.readFileSync(sidecarPath, 'utf8')).toBe(seededJson);

    // 3. Fresh coordinator instance (simulating restart with real onStartup() reconcile and empty in-memory unresolvedRollbacks) MUST ALSO refuse with CONFLICT.
    f.worktrees.attachPool(undefined);
    const freshCoordinator = new WorktreePoolCoordinator({
      worktrees: f.worktrees,
      getPool: () => pool,
      getRevisionReviews: () => undefined,
      getProjects: () => [{ id: 'repo-alpha', rootPath: f.repoDir }],
      isUseEnabled: () => true,
    });
    freshCoordinator.attach();
    await freshCoordinator.onStartup();
    await freshCoordinator.waitForPendingWarms();
    expect(freshCoordinator.getUnresolvedRollbacks()).toHaveLength(0);
    expect(pool.getEntry(prep.id)?.poolState).toBe('broken');

    await expect(
      f.worktrees.ensure({ projectRoot: f.repoDir, teamKey: 'team-g2-sidecar', handle: 'sigma' }),
    ).rejects.toMatchObject({ code: 'CONFLICT' });
    expect(fs.existsSync(path.join(target.path, '.git'))).toBe(true);
    expect(fs.readFileSync(sidecarPath, 'utf8')).toBe(seededJson);

    // 4. Even with no pool attached (pure ensureAt fallback on restart with unverifiable HEAD + existing sidecar), MUST refuse with CONFLICT.
    f.worktrees.attachPool(undefined);
    await expect(
      f.worktrees.ensure({ projectRoot: f.repoDir, teamKey: 'team-g2-sidecar', handle: 'sigma' }),
    ).rejects.toMatchObject({ code: 'CONFLICT' });
    expect(fs.existsSync(path.join(target.path, '.git'))).toBe(true);
    expect(fs.readFileSync(sidecarPath, 'utf8')).toBe(seededJson);

    svc.run = origRun;
    svc.gitSync = origGitSync;
    await freshCoordinator.stop();
  }, 60_000);

  it('TDD (g3 / BREAK1): unresolved rollback at poolPath (move-back succeeded, HEAD unverifiable) refuses fail-closed on initial ensure(), immediate same-coordinator retry, and post-restart freshCoordinator.onStartup() retry without writing targetDir.json pointer', async () => {
    const f = createFixture();
    const pool = new WorktreePrepPool(f.db, f.worktrees, {
      limits: { maxPreparedPerRepo: 1, maxTotalPrepared: 2, maxConcurrentPrep: 1, maxAgeMs: 600_000 },
      repositories: { 'repo-alpha': f.repoDir, 'repo-beta': f.repoDir2 },
    });
    const coordinator = new WorktreePoolCoordinator({
      worktrees: f.worktrees,
      getPool: () => pool,
      getRevisionReviews: () => undefined,
      getProjects: () => [
        { id: 'repo-alpha', rootPath: f.repoDir },
        { id: 'repo-beta', rootPath: f.repoDir2 },
      ],
      isUseEnabled: () => true,
    });
    coordinator.attach();

    // Seed a healthy dirty worktree for the SAME (teamKey, handle) in Repo B before Repo A hits an unresolved rollback.
    const repoBWt = await f.worktrees.ensure(
      { projectRoot: f.repoDir2, teamKey: 'team-g3-pool', handle: 'tau' },
      { bypassPool: true },
    );
    const repoBDirtyFile = path.join(repoBWt.path, 'repo-b-dirty.ts');
    fs.writeFileSync(repoBDirtyFile, 'export const repoBHealthy = true;\n', 'utf8');

    const warm = await pool.warmPool({ repositoryKey: 'repo-alpha', count: 1 });
    const prep = warm.prepared[0]!;
    const poolPath = prep.worktreePath;
    const target = (await f.worktrees.locate({ projectRoot: f.repoDir, teamKey: 'team-g3-pool', handle: 'tau' }))!;

    type WorktreeRunFn = (cwd: string, args: string[], opts?: unknown) => Promise<{ out: Buffer; code: number }>;
    type GitSyncFn = (dir: string, args: string[]) => string | undefined;
    const svc = f.worktrees as unknown as { run: WorktreeRunFn; gitSync: GitSyncFn };
    const origRun = svc.run.bind(f.worktrees);
    const origGitSync = svc.gitSync.bind(f.worktrees);

    // Move poolPath -> target succeeds, branch -m fails, move-back target -> poolPath succeeds,
    // and readHeadBranch(poolPath) returns undefined AFTER rollback begins (unverifiable HEAD at poolPath).
    let branchRenameFailed = false;
    svc.run = async (cwd: string, args: string[], opts?: unknown) => {
      if (args[0] === 'branch' && args[1] === '-m' && args[2] === prep.branch && args[3] === target.branch) {
        branchRenameFailed = true;
        throw new Error('injected branch -m failure for (g3 / BREAK1)');
      }
      return origRun(cwd, args, opts);
    };
    svc.gitSync = (dir: string, args: string[]) => {
      if (branchRenameFailed && args[0] === 'symbolic-ref' && args.includes('HEAD') && path.resolve(dir).toLowerCase() === path.resolve(poolPath).toLowerCase()) {
        return undefined;
      }
      return origGitSync(dir, args);
    };

    // 1. Initial ensure() fails closed with coded CONFLICT and adoptedFallback.unresolved === true at poolPath.
    let err1: unknown;
    try {
      await f.worktrees.ensure({ projectRoot: f.repoDir, teamKey: 'team-g3-pool', handle: 'tau' });
    } catch (err) {
      err1 = err;
    }
    expect(err1).toBeInstanceOf(Error);
    expect((err1 as { code?: string }).code).toBe('CONFLICT');
    expect((err1 as { adoptedFallback?: { unresolved?: boolean; path?: string } }).adoptedFallback?.unresolved).toBe(true);
    expect(path.resolve((err1 as { adoptedFallback?: { path?: string } }).adoptedFallback!.path!).toLowerCase()).toBe(path.resolve(poolPath).toLowerCase());
    expect(coordinator.getUnresolvedRollbacks()).toHaveLength(1);
    expect(fs.existsSync(path.join(poolPath, '.git'))).toBe(true);
    expect(fs.existsSync(`${target.path}.json`)).toBe(false);

    // 1b. Cross-repo blast-radius check: the SAME (teamKey, handle) MUST still recover its healthy dirty worktree in Repo B!
    const recoveredRepoB = await f.worktrees.ensure({ projectRoot: f.repoDir2, teamKey: 'team-g3-pool', handle: 'tau' });
    expect(path.resolve(recoveredRepoB.path).toLowerCase()).toBe(path.resolve(repoBWt.path).toLowerCase());
    expect(recoveredRepoB.branch).toBe(repoBWt.branch);
    expect(fs.readFileSync(repoBDirtyFile, 'utf8')).toBe('export const repoBHealthy = true;\n');

    // 2. Immediate retry on same coordinator (and bypassPool: true retry) on Repo A MUST still refuse fail-closed and NEVER write targetDir.json pointer.
    let err2: unknown;
    try {
      await f.worktrees.ensure({ projectRoot: f.repoDir, teamKey: 'team-g3-pool', handle: 'tau' });
    } catch (err) {
      err2 = err;
    }
    expect(err2).toBeInstanceOf(Error);
    expect((err2 as { code?: string }).code).toBe('CONFLICT');
    expect((err2 as { adoptedFallback?: { unresolved?: boolean } }).adoptedFallback?.unresolved).toBe(true);
    expect(fs.existsSync(path.join(poolPath, '.git'))).toBe(true);
    expect(fs.existsSync(`${target.path}.json`)).toBe(false);

    await expect(
      f.worktrees.ensure({ projectRoot: f.repoDir, teamKey: 'team-g3-pool', handle: 'tau' }, { bypassPool: true }),
    ).rejects.toMatchObject({ code: 'CONFLICT' });
    expect(fs.existsSync(`${target.path}.json`)).toBe(false);

    // 3. Simulated restart: freshCoordinator.onStartup() (empty in-memory unresolvedRollbacks) + retry MUST STILL refuse fail-closed without writing targetDir.json pointer.
    svc.run = origRun;
    f.worktrees.attachPool(undefined);
    const freshCoordinator = new WorktreePoolCoordinator({
      worktrees: f.worktrees,
      getPool: () => pool,
      getRevisionReviews: () => undefined,
      getProjects: () => [{ id: 'repo-alpha', rootPath: f.repoDir }],
      isUseEnabled: () => true,
    });
    freshCoordinator.attach();
    await freshCoordinator.onStartup();
    await freshCoordinator.waitForPendingWarms();
    expect(freshCoordinator.getUnresolvedRollbacks()).toHaveLength(0);

    await expect(
      f.worktrees.ensure({ projectRoot: f.repoDir, teamKey: 'team-g3-pool', handle: 'tau' }),
    ).rejects.toMatchObject({ code: 'CONFLICT' });
    expect(fs.existsSync(path.join(poolPath, '.git'))).toBe(true);
    expect(fs.existsSync(`${target.path}.json`)).toBe(false);

    svc.gitSync = origGitSync;
    await freshCoordinator.stop();
  }, 60_000);

  it('TDD (g4 / BREAK2): post-write EPERM + branch-revert/move-back failure + transient HEAD lock -> freshCoordinator.onStartup() marks row broken, and post-restart ensure() STILL refuses fail-closed with CONFLICT even after transient HEAD lock clears', async () => {
    const f = createFixture();
    const pool = new WorktreePrepPool(f.db, f.worktrees, {
      limits: { maxPreparedPerRepo: 1, maxTotalPrepared: 2, maxConcurrentPrep: 1, maxAgeMs: 600_000 },
      repositories: { 'repo-alpha': f.repoDir },
    });
    const coordinator = new WorktreePoolCoordinator({
      worktrees: f.worktrees,
      getPool: () => pool,
      getRevisionReviews: () => undefined,
      getProjects: () => [{ id: 'repo-alpha', rootPath: f.repoDir }],
      isUseEnabled: () => true,
    });
    coordinator.attach();

    const warm = await pool.warmPool({ repositoryKey: 'repo-alpha', count: 1 });
    const prep = warm.prepared[0]!;
    const target = (await f.worktrees.locate({ projectRoot: f.repoDir, teamKey: 'team-g4-broken', handle: 'upsilon' }))!;

    type WorktreeRunFn = (cwd: string, args: string[], opts?: unknown) => Promise<{ out: Buffer; code: number }>;
    type GitSyncFn = (dir: string, args: string[]) => string | undefined;
    const svc = f.worktrees as unknown as { run: WorktreeRunFn; gitSync: GitSyncFn };
    const origRun = svc.run.bind(f.worktrees);
    const origGitSync = svc.gitSync.bind(f.worktrees);
    const origRmSync = fs.rmSync.bind(fs);

    // Post-write EPERM on rmSync(poolPath.json) AFTER branch -m + targetDir.json succeeded,
    // followed by branch-revert failure, move-back failure, and transient readHeadBranch(targetDir) failure.
    const poolMetaNorm = path.resolve(`${prep.worktreePath}.json`).toLowerCase();
    vi.spyOn(fs, 'rmSync').mockImplementation((p, options) => {
      if (path.resolve(String(p)).toLowerCase() === poolMetaNorm) {
        throw Object.assign(new Error('EPERM: locked poolPath.json for (g4 / BREAK2)'), { code: 'EPERM' });
      }
      return origRmSync(p, options);
    });
    svc.run = async (cwd: string, args: string[], opts?: unknown) => {
      if (args[0] === 'branch' && args[1] === '-m' && args[2] === target.branch && args[3] === prep.branch) {
        throw new Error('injected branch revert failure for (g4 / BREAK2)');
      }
      if (args[0] === 'worktree' && args[1] === 'move' && args[2] && path.resolve(args[2]).toLowerCase() === path.resolve(target.path).toLowerCase()) {
        throw new Error('injected move-back failure for (g4 / BREAK2)');
      }
      return origRun(cwd, args, opts);
    };
    svc.gitSync = (dir: string, args: string[]) => {
      if (args[0] === 'symbolic-ref' && args.includes('HEAD') && path.resolve(dir).toLowerCase() === path.resolve(target.path).toLowerCase()) {
        return undefined;
      }
      return origGitSync(dir, args);
    };

    // 1. Initial ensure() fails closed with CONFLICT + adoptedFallback.unresolved === true.
    let err1: unknown;
    try {
      await f.worktrees.ensure({ projectRoot: f.repoDir, teamKey: 'team-g4-broken', handle: 'upsilon' });
    } catch (err) {
      err1 = err;
    }
    svc.run = origRun;
    svc.gitSync = origGitSync; // Transient HEAD lock clears before restart!
    vi.restoreAllMocks();

    expect(err1).toBeInstanceOf(Error);
    expect((err1 as { code?: string }).code).toBe('CONFLICT');
    expect((err1 as { adoptedFallback?: { unresolved?: boolean } }).adoptedFallback?.unresolved).toBe(true);
    expect(fs.existsSync(path.join(target.path, '.git'))).toBe(true);
    expect(fs.existsSync(`${target.path}.json`)).toBe(true);
    const sidecarBefore = fs.readFileSync(`${target.path}.json`, 'utf8');

    // 2. Real restart: freshCoordinator.onStartup() runs reconcilePoolOnStartup() -> marks mismatched row 'broken' (owner cleared).
    f.worktrees.attachPool(undefined);
    const freshCoordinator = new WorktreePoolCoordinator({
      worktrees: f.worktrees,
      getPool: () => pool,
      getRevisionReviews: () => undefined,
      getProjects: () => [{ id: 'repo-alpha', rootPath: f.repoDir }],
      isUseEnabled: () => true,
    });
    freshCoordinator.attach();
    await freshCoordinator.onStartup();
    await freshCoordinator.waitForPendingWarms();

    expect(freshCoordinator.getUnresolvedRollbacks()).toHaveLength(0);
    expect(pool.getEntry(prep.id)?.poolState).toBe('broken');

    // 3. Even though transient HEAD lock has cleared and HEAD matches target.branch, ensure() and bypassPool retry MUST refuse with CONFLICT!
    await expect(
      f.worktrees.ensure({ projectRoot: f.repoDir, teamKey: 'team-g4-broken', handle: 'upsilon' }),
    ).rejects.toMatchObject({ code: 'CONFLICT' });
    await expect(
      f.worktrees.ensure({ projectRoot: f.repoDir, teamKey: 'team-g4-broken', handle: 'upsilon' }, { bypassPool: true }),
    ).rejects.toMatchObject({ code: 'CONFLICT' });

    expect(fs.existsSync(path.join(target.path, '.git'))).toBe(true);
    expect(fs.readFileSync(`${target.path}.json`, 'utf8')).toBe(sidecarBefore);
    expect(pool.getEntry(prep.id)?.poolState).toBe('broken');

    await freshCoordinator.stop();
  }, 60_000);
});

describe('Stage 2 Candidate 2: S2-1 legacy worktree compatibility & durable unresolved rollback marker', () => {
  it('S2-1 pool-off: WorktreeService.ensure() accepts existing canonical worktree on a custom branch (with pool detached and with coordinator attached isUseEnabled=false)', async () => {
    const f = createFixture();
    const wt = await f.worktrees.ensure({ projectRoot: f.repoDir, teamKey: 'team-s2-custom', handle: 'alpha' });
    const dirtyFile = path.join(wt.path, 'custom-branch-work.ts');
    fs.writeFileSync(dirtyFile, 'export const customBranch = 1;\n', 'utf8');
    runGit(wt.path, ['checkout', '-b', 'feature/custom']);

    // 1. Pure pool-off (attachPool(undefined)).
    const reusedDetached = await f.worktrees.ensure({ projectRoot: f.repoDir, teamKey: 'team-s2-custom', handle: 'alpha' });
    expect(path.resolve(reusedDetached.path).toLowerCase()).toBe(path.resolve(wt.path).toLowerCase());
    expect(reusedDetached.branch).toBe(wt.branch);
    expect(fs.readFileSync(dirtyFile, 'utf8')).toBe('export const customBranch = 1;\n');

    // 2. Pool coordinator attached with isUseEnabled: () => false.
    const pool = new WorktreePrepPool(f.db, f.worktrees, {
      limits: { maxPreparedPerRepo: 1, maxTotalPrepared: 2, maxConcurrentPrep: 1, maxAgeMs: 600_000 },
      repositories: { 'repo-alpha': f.repoDir },
    });
    const coord = new WorktreePoolCoordinator({
      worktrees: f.worktrees,
      getPool: () => pool,
      getRevisionReviews: () => undefined,
      getProjects: () => [{ id: 'repo-alpha', rootPath: f.repoDir }],
      isUseEnabled: () => false,
    });
    coord.attach();
    try {
      const reusedCoordOff = await f.worktrees.ensure({ projectRoot: f.repoDir, teamKey: 'team-s2-custom', handle: 'alpha' });
      expect(path.resolve(reusedCoordOff.path).toLowerCase()).toBe(path.resolve(wt.path).toLowerCase());
      expect(reusedCoordOff.branch).toBe(wt.branch);
      expect(fs.readFileSync(dirtyFile, 'utf8')).toBe('export const customBranch = 1;\n');
    } finally {
      await coord.stop();
    }
  }, 60_000);

  it('S2-1 pool-off: WorktreeService.ensure() accepts existing canonical worktree with detached HEAD (with pool detached and with coordinator attached isUseEnabled=false)', async () => {
    const f = createFixture();
    const wt = await f.worktrees.ensure({ projectRoot: f.repoDir, teamKey: 'team-s2-detach', handle: 'beta' });
    const dirtyFile = path.join(wt.path, 'detached-work.ts');
    fs.writeFileSync(dirtyFile, 'export const detached = true;\n', 'utf8');
    runGit(wt.path, ['checkout', '--detach']);

    const reusedDetached = await f.worktrees.ensure({ projectRoot: f.repoDir, teamKey: 'team-s2-detach', handle: 'beta' });
    expect(path.resolve(reusedDetached.path).toLowerCase()).toBe(path.resolve(wt.path).toLowerCase());
    expect(reusedDetached.branch).toBe(wt.branch);
    expect(fs.readFileSync(dirtyFile, 'utf8')).toBe('export const detached = true;\n');

    const pool = new WorktreePrepPool(f.db, f.worktrees, {
      limits: { maxPreparedPerRepo: 1, maxTotalPrepared: 2, maxConcurrentPrep: 1, maxAgeMs: 600_000 },
      repositories: { 'repo-alpha': f.repoDir },
    });
    const coord = new WorktreePoolCoordinator({
      worktrees: f.worktrees,
      getPool: () => pool,
      getRevisionReviews: () => undefined,
      getProjects: () => [{ id: 'repo-alpha', rootPath: f.repoDir }],
      isUseEnabled: () => false,
    });
    coord.attach();
    try {
      const reusedCoordOff = await f.worktrees.ensure({ projectRoot: f.repoDir, teamKey: 'team-s2-detach', handle: 'beta' });
      expect(path.resolve(reusedCoordOff.path).toLowerCase()).toBe(path.resolve(wt.path).toLowerCase());
      expect(reusedCoordOff.branch).toBe(wt.branch);
      expect(fs.readFileSync(dirtyFile, 'utf8')).toBe('export const detached = true;\n');
    } finally {
      await coord.stop();
    }
  }, 60_000);

  it('S2-1 pool-off: WorktreeService.ensure() accepts existing canonical worktree when git symbolic-ref HEAD fails / returns undefined', async () => {
    const f = createFixture();
    const wt = await f.worktrees.ensure({ projectRoot: f.repoDir, teamKey: 'team-s2-symref', handle: 'gamma' });
    const dirtyFile = path.join(wt.path, 'symref-fail-work.ts');
    fs.writeFileSync(dirtyFile, 'export const symrefFail = true;\n', 'utf8');

    type GitSyncFn = (dir: string, args: string[]) => string | undefined;
    const svc = f.worktrees as unknown as { gitSync: GitSyncFn };
    const origGitSync = svc.gitSync.bind(f.worktrees);
    svc.gitSync = (dir: string, args: string[]) => {
      if (args[0] === 'symbolic-ref' && args.includes('HEAD')) return undefined;
      return origGitSync(dir, args);
    };

    try {
      const reusedDetached = await f.worktrees.ensure({ projectRoot: f.repoDir, teamKey: 'team-s2-symref', handle: 'gamma' });
      expect(path.resolve(reusedDetached.path).toLowerCase()).toBe(path.resolve(wt.path).toLowerCase());
      expect(reusedDetached.branch).toBe(wt.branch);
      expect(fs.readFileSync(dirtyFile, 'utf8')).toBe('export const symrefFail = true;\n');

      const pool = new WorktreePrepPool(f.db, f.worktrees, {
        limits: { maxPreparedPerRepo: 1, maxTotalPrepared: 2, maxConcurrentPrep: 1, maxAgeMs: 600_000 },
        repositories: { 'repo-alpha': f.repoDir },
      });
      const coord = new WorktreePoolCoordinator({
        worktrees: f.worktrees,
        getPool: () => pool,
        getRevisionReviews: () => undefined,
        getProjects: () => [{ id: 'repo-alpha', rootPath: f.repoDir }],
        isUseEnabled: () => false,
      });
      coord.attach();
      try {
        const reusedCoordOff = await f.worktrees.ensure({ projectRoot: f.repoDir, teamKey: 'team-s2-symref', handle: 'gamma' });
        expect(path.resolve(reusedCoordOff.path).toLowerCase()).toBe(path.resolve(wt.path).toLowerCase());
        expect(reusedCoordOff.branch).toBe(wt.branch);
      } finally {
        await coord.stop();
      }
    } finally {
      svc.gitSync = origGitSync;
    }
  }, 60_000);

  it('S2-1 pool-on: existing teammate worktree on custom branch or detached HEAD is reused cleanly, while fresh prepared pool claims still reject live-branch drift', async () => {
    const f = createFixture();
    const pool = new WorktreePrepPool(f.db, f.worktrees, {
      limits: { maxPreparedPerRepo: 1, maxTotalPrepared: 2, maxConcurrentPrep: 1, maxAgeMs: 600_000 },
      repositories: { 'repo-alpha': f.repoDir },
    });
    const coord = new WorktreePoolCoordinator({
      worktrees: f.worktrees,
      getPool: () => pool,
      getRevisionReviews: () => undefined,
      getProjects: () => [{ id: 'repo-alpha', rootPath: f.repoDir }],
      isUseEnabled: () => true,
    });
    coord.attach();

    try {
      // 1. Existing teammate worktree on custom branch & detached HEAD reuses cleanly under pool-on.
      const wtCustom = await f.worktrees.ensure({ projectRoot: f.repoDir, teamKey: 'team-s2-poolon', handle: 'delta' });
      const customNote = path.join(wtCustom.path, 'poolon-custom.ts');
      fs.writeFileSync(customNote, 'export const kept = 1;\n', 'utf8');
      runGit(wtCustom.path, ['checkout', '-b', 'feature/teammate-branch']);
      const reusedCustom = await f.worktrees.ensure({ projectRoot: f.repoDir, teamKey: 'team-s2-poolon', handle: 'delta' });
      expect(path.resolve(reusedCustom.path).toLowerCase()).toBe(path.resolve(wtCustom.path).toLowerCase());
      expect(fs.readFileSync(customNote, 'utf8')).toBe('export const kept = 1;\n');

      runGit(wtCustom.path, ['checkout', '--detach']);
      const reusedDetached = await f.worktrees.ensure({ projectRoot: f.repoDir, teamKey: 'team-s2-poolon', handle: 'delta' });
      expect(path.resolve(reusedDetached.path).toLowerCase()).toBe(path.resolve(wtCustom.path).toLowerCase());
      expect(fs.readFileSync(customNote, 'utf8')).toBe('export const kept = 1;\n');

      // 2. Fresh prepared pool claim whose live HEAD drifted off its pool branch is NOT adopted (falls back to direct creation).
      const warm = await pool.warmPool({ repositoryKey: 'repo-alpha', count: 1 });
      const prep = warm.prepared[0]!;
      runGit(prep.worktreePath, ['checkout', '-b', 'feature/drifted-prepared']);
      const beforeFallbacks = coord.getRuntimeStatus().directFallbacks;
      const beforeClaims = coord.getRuntimeStatus().poolClaims;
      const fresh = await f.worktrees.ensure({ projectRoot: f.repoDir, teamKey: 'team-s2-poolon', handle: 'epsilon' });
      expect(coord.getRuntimeStatus().directFallbacks).toBeGreaterThan(beforeFallbacks);
      expect(coord.getRuntimeStatus().poolClaims).toBe(beforeClaims);
      expect(path.resolve(fresh.path).toLowerCase()).not.toBe(path.resolve(prep.worktreePath).toLowerCase());
      expect(runGit(fresh.path, ['symbolic-ref', '-q', '--short', 'HEAD'])).toBe(fresh.branch);
    } finally {
      await coord.stop();
    }
  }, 60_000);

  it('S2-1 pooled-pointer resolution: pre-existing canonical pointer JSON resolves in ensure() and locate() on custom branch, detached HEAD, and symbolic-ref failure', async () => {
    const f = createFixture();
    // Create a real worktree under the service root at a non-canonical pooled path.
    const pooled = await f.worktrees.ensure({ projectRoot: f.repoDir, teamKey: 'pool:legacy', handle: 'slot1' });
    const target = (await f.worktrees.locate({ projectRoot: f.repoDir, teamKey: 'team-s2-ptr', handle: 'zeta' }))!;
    expect(path.resolve(target.path).toLowerCase()).not.toBe(path.resolve(pooled.path).toLowerCase());
    f.worktrees.writeCanonicalPointer(target.path, pooled);

    // Custom branch on pooled worktree
    runGit(pooled.path, ['checkout', '-b', 'feature/pooled-custom']);
    const loc1 = await f.worktrees.locate({ projectRoot: f.repoDir, teamKey: 'team-s2-ptr', handle: 'zeta' });
    expect(path.resolve(loc1!.path).toLowerCase()).toBe(path.resolve(pooled.path).toLowerCase());
    const ens1 = await f.worktrees.ensure({ projectRoot: f.repoDir, teamKey: 'team-s2-ptr', handle: 'zeta' });
    expect(path.resolve(ens1.path).toLowerCase()).toBe(path.resolve(pooled.path).toLowerCase());

    // Detached HEAD on pooled worktree
    runGit(pooled.path, ['checkout', '--detach']);
    const loc2 = await f.worktrees.locate({ projectRoot: f.repoDir, teamKey: 'team-s2-ptr', handle: 'zeta' });
    expect(path.resolve(loc2!.path).toLowerCase()).toBe(path.resolve(pooled.path).toLowerCase());
    const ens2 = await f.worktrees.ensure({ projectRoot: f.repoDir, teamKey: 'team-s2-ptr', handle: 'zeta' });
    expect(path.resolve(ens2.path).toLowerCase()).toBe(path.resolve(pooled.path).toLowerCase());

    // symbolic-ref failure on pooled worktree
    type GitSyncFn = (dir: string, args: string[]) => string | undefined;
    const svc = f.worktrees as unknown as { gitSync: GitSyncFn };
    const origGitSync = svc.gitSync.bind(f.worktrees);
    svc.gitSync = (dir: string, args: string[]) => {
      if (args[0] === 'symbolic-ref' && args.includes('HEAD')) return undefined;
      return origGitSync(dir, args);
    };
    try {
      const loc3 = await f.worktrees.locate({ projectRoot: f.repoDir, teamKey: 'team-s2-ptr', handle: 'zeta' });
      expect(path.resolve(loc3!.path).toLowerCase()).toBe(path.resolve(pooled.path).toLowerCase());
      const ens3 = await f.worktrees.ensure({ projectRoot: f.repoDir, teamKey: 'team-s2-ptr', handle: 'zeta' });
      expect(path.resolve(ens3.path).toLowerCase()).toBe(path.resolve(pooled.path).toLowerCase());
    } finally {
      svc.gitSync = origGitSync;
    }
  }, 60_000);

  it('S2-1 recorded-branch mismatch gives honest CONFLICT error naming both branches', async () => {
    const f = createFixture();
    const wt = await f.worktrees.ensure({ projectRoot: f.repoDir, teamKey: 'team-s2-mismatch', handle: 'eta' });
    const metaPath = `${wt.path}.json`;
    const meta = JSON.parse(fs.readFileSync(metaPath, 'utf8')) as Record<string, unknown>;
    meta.branch = 'agentic-os/other-team/other-handle';
    fs.writeFileSync(metaPath, JSON.stringify(meta, null, 1), 'utf8');

    await expect(
      f.worktrees.ensure({ projectRoot: f.repoDir, teamKey: 'team-s2-mismatch', handle: 'eta' }),
    ).rejects.toThrow(new RegExp(`recorded for branch "agentic-os/other-team/other-handle" instead of "${wt.branch.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}"`));
  }, 60_000);

  it('durable .unresolved.json marker fails closed even with pool detached (and on malformed JSON), and discard() keeps the folder intact', async () => {
    const f = createFixture();
    const wt = await f.worktrees.ensure({ projectRoot: f.repoDir, teamKey: 'team-s2-marker', handle: 'theta' });
    const markerPath = `${wt.path}.unresolved.json`;
    fs.writeFileSync(markerPath, JSON.stringify({ at: new Date().toISOString(), path: wt.path, reason: 'injected unresolved rollback' }), 'utf8');

    // 1. ensure() fails closed with CONFLICT + isFailClosedWorktreeError + adoptedFallback.unresolved === true even with no pool attached.
    let err1: unknown;
    try {
      await f.worktrees.ensure({ projectRoot: f.repoDir, teamKey: 'team-s2-marker', handle: 'theta' });
    } catch (err) {
      err1 = err;
    }
    expect(err1).toBeInstanceOf(Error);
    expect((err1 as { code?: string }).code).toBe('CONFLICT');
    expect(isFailClosedWorktreeError(err1)).toBe(true);
    expect((err1 as { adoptedFallback?: { unresolved?: boolean; reason?: string } }).adoptedFallback?.unresolved).toBe(true);
    expect((err1 as Error).message).toMatch(/unresolved/i);

    // 2. Malformed .unresolved.json still fails closed.
    fs.writeFileSync(markerPath, '{not-valid-json', 'utf8');
    let err2: unknown;
    try {
      await f.worktrees.ensure({ projectRoot: f.repoDir, teamKey: 'team-s2-marker', handle: 'theta' });
    } catch (err) {
      err2 = err;
    }
    expect((err2 as { code?: string }).code).toBe('CONFLICT');
    expect(isFailClosedWorktreeError(err2)).toBe(true);

    // 3. discard() keeps the worktree intact when .unresolved.json is present.
    const disc = await f.worktrees.discard({ path: wt.path, branch: wt.branch });
    expect(disc.outcome).toBe('kept');
    expect(disc.detail).toMatch(/unresolved pool adoption rollback marker/i);
    expect(fs.existsSync(path.join(wt.path, '.git'))).toBe(true);

    // 4. Pooled pointer target with .unresolved.json also fails closed in ensure() instead of creating a duplicate worktree.
    const pooled = await f.worktrees.ensure({ projectRoot: f.repoDir, teamKey: 'pool:marker', handle: 'slot2' });
    const ptrTarget = (await f.worktrees.locate({ projectRoot: f.repoDir, teamKey: 'team-s2-ptrmarker', handle: 'iota' }))!;
    f.worktrees.writeCanonicalPointer(ptrTarget.path, pooled);
    fs.writeFileSync(`${pooled.path}.unresolved.json`, JSON.stringify({ at: new Date().toISOString(), path: pooled.path, reason: 'pooled rollback unresolved' }), 'utf8');
    let err3: unknown;
    try {
      await f.worktrees.ensure({ projectRoot: f.repoDir, teamKey: 'team-s2-ptrmarker', handle: 'iota' });
    } catch (err) {
      err3 = err;
    }
    expect((err3 as { code?: string }).code).toBe('CONFLICT');
    expect(isFailClosedWorktreeError(err3)).toBe(true);
    expect(fs.existsSync(path.join(ptrTarget.path, '.git'))).toBe(false);
  }, 60_000);

  it('Section 26 carried B1: non-ENOENT lstatSync inspection failure on .unresolved.json fails closed in ensure() and keeps folder in discard()', async () => {
    const f = createFixture();
    const wt = await f.worktrees.ensure({ projectRoot: f.repoDir, teamKey: 'team-s26-lstat', handle: 'kappa' });
    const markerLower = path.resolve(`${wt.path}.unresolved.json`).toLowerCase();
    const origLstat = fs.lstatSync.bind(fs);
    const spy = vi.spyOn(fs, 'lstatSync').mockImplementation(((p: fs.PathLike, options?: unknown) => {
      if (path.resolve(String(p)).toLowerCase() === markerLower) {
        const err = Object.assign(new Error(`EACCES: permission denied, lstat '${String(p)}'`), { code: 'EACCES' });
        throw err;
      }
      return origLstat(p, options as Parameters<typeof fs.lstatSync>[1]);
    }) as typeof fs.lstatSync);
    try {
      let ensureErr: unknown;
      try {
        await f.worktrees.ensure({ projectRoot: f.repoDir, teamKey: 'team-s26-lstat', handle: 'kappa' });
      } catch (err) {
        ensureErr = err;
      }
      expect(ensureErr).toBeInstanceOf(Error);
      expect((ensureErr as { code?: string }).code).toBe('CONFLICT');
      expect(isFailClosedWorktreeError(ensureErr)).toBe(true);
      expect((ensureErr as Error).message).toMatch(/EACCES|inspect/i);

      const disc = await f.worktrees.discard({ path: wt.path, branch: wt.branch });
      expect(disc.outcome).toBe('kept');
      expect(fs.existsSync(path.join(wt.path, '.git'))).toBe(true);
    } finally {
      spy.mockRestore();
    }
  }, 60_000);

  it('Section 26 carried B2: durable marker write failure (real directory collision) surfaces markerDurable=false and holds in-process fail-closed guard even with pool detached, while deleting a successfully written marker clears retry', async () => {
    const f = createFixture();
    const pool = new WorktreePrepPool(f.db, f.worktrees, {
      limits: { maxPreparedPerRepo: 1, maxTotalPrepared: 2, maxConcurrentPrep: 1, maxAgeMs: 600_000 },
      repositories: { 'repo-alpha': f.repoDir },
    });
    const coordinator = new WorktreePoolCoordinator({
      worktrees: f.worktrees,
      getPool: () => pool,
      getRevisionReviews: () => undefined,
      getProjects: () => [{ id: 'repo-alpha', rootPath: f.repoDir }],
      isUseEnabled: () => true,
    });
    coordinator.attach();

    const warm = await pool.warmPool({ repositoryKey: 'repo-alpha', count: 1 });
    const prep = warm.prepared[0]!;
    const target = (await f.worktrees.locate({ projectRoot: f.repoDir, teamKey: 'team-s26-durfail', handle: 'lambda' }))!;
    const targetMarkerPath = `${target.path}.unresolved.json`;

    type WorktreeRunFn = (cwd: string, args: string[], opts?: unknown) => Promise<{ out: Buffer; code: number }>;
    type GitSyncFn = (dir: string, args: string[]) => string | undefined;
    const svc = f.worktrees as unknown as { run: WorktreeRunFn; gitSync: GitSyncFn };
    const origRun = svc.run.bind(f.worktrees);
    const origGitSync = svc.gitSync.bind(f.worktrees);
    svc.run = async (cwd: string, args: string[], opts?: unknown) => {
      if (args[0] === 'branch' && args[1] === '-m' && args[2] === prep.branch && args[3] === target.branch) {
        throw new Error('injected branch -m failure for B2');
      }
      if (args[0] === 'worktree' && args[1] === 'move' && args[2] && path.resolve(args[2]).toLowerCase() === path.resolve(target.path).toLowerCase()) {
        // Create an existing directory at `${target.path}.unresolved.json` during rollback so writeFileDurable fails on the real filesystem.
        fs.mkdirSync(targetMarkerPath, { recursive: true });
        throw new Error('injected move-back failure for B2');
      }
      return origRun(cwd, args, opts);
    };
    svc.gitSync = (dir: string, args: string[]) => {
      if (args[0] === 'symbolic-ref' && args.includes('HEAD') && path.resolve(dir).toLowerCase() === path.resolve(target.path).toLowerCase()) {
        return undefined;
      }
      return origGitSync(dir, args);
    };

    let err1: unknown;
    try {
      await f.worktrees.ensure({ projectRoot: f.repoDir, teamKey: 'team-s26-durfail', handle: 'lambda' });
    } catch (err) {
      err1 = err;
    } finally {
      svc.run = origRun;
      svc.gitSync = origGitSync;
    }
    expect(err1).toBeInstanceOf(Error);
    expect((err1 as { code?: string }).code).toBe('CONFLICT');
    expect(isFailClosedWorktreeError(err1)).toBe(true);
    const fb1 = (err1 as { adoptedFallback?: { unresolved?: boolean; markerDurable?: boolean; markerWriteErrors?: string[]; reason?: string } }).adoptedFallback;
    expect(fb1?.unresolved).toBe(true);
    expect(fb1?.markerDurable).toBe(false);
    expect(fb1?.markerWriteErrors?.length ?? 0).toBeGreaterThanOrEqual(1);
    expect(fb1?.reason).toMatch(/durable marker write failed/i);
    const rollbacks = coordinator.getUnresolvedRollbacks();
    expect(rollbacks).toHaveLength(1);
    expect(rollbacks[0]!.markerDurable).toBe(false);
    expect(rollbacks[0]!.markerWriteErrors?.length ?? 0).toBeGreaterThanOrEqual(1);

    // Detach pool AND remove the colliding directory so nothing exists on disk at `.unresolved.json`.
    // In-process guard MUST still fail closed for ensure() and keep folder in discard().
    f.worktrees.attachPool(undefined);
    fs.rmSync(targetMarkerPath, { recursive: true, force: true });
    expect(fs.existsSync(targetMarkerPath)).toBe(false);

    let err2: unknown;
    try {
      await f.worktrees.ensure({ projectRoot: f.repoDir, teamKey: 'team-s26-durfail', handle: 'lambda' });
    } catch (err) {
      err2 = err;
    }
    expect(err2).toBeInstanceOf(Error);
    expect((err2 as { code?: string }).code).toBe('CONFLICT');
    expect(isFailClosedWorktreeError(err2)).toBe(true);
    expect((err2 as { adoptedFallback?: { markerDurable?: boolean } }).adoptedFallback?.markerDurable).toBe(false);
    expect((err2 as Error).message).toMatch(/in-process|durable.*failed/i);

    const disc = await f.worktrees.discard({ path: target.path, branch: prep.branch });
    expect(disc.outcome).toBe('kept');
    expect(disc.detail).toMatch(/in-process|durable marker write failed/i);
    expect(fs.existsSync(path.join(target.path, '.git'))).toBe(true);

    // Contrast: when durable write DOES succeed, removing `${dir}.unresolved.json` clears the block immediately without restarting.
    const cleanWt = await f.worktrees.ensure({ projectRoot: f.repoDir, teamKey: 'team-s26-clearable', handle: 'mu' });
    const cleanMarker = `${cleanWt.path}.unresolved.json`;
    fs.writeFileSync(cleanMarker, JSON.stringify({ at: new Date().toISOString(), path: cleanWt.path, reason: 'clearable test' }), 'utf8');
    await expect(f.worktrees.ensure({ projectRoot: f.repoDir, teamKey: 'team-s26-clearable', handle: 'mu' })).rejects.toMatchObject({ code: 'CONFLICT' });
    fs.rmSync(cleanMarker, { force: true });
    const retried = await f.worktrees.ensure({ projectRoot: f.repoDir, teamKey: 'team-s26-clearable', handle: 'mu' });
    expect(path.resolve(retried.path).toLowerCase()).toBe(path.resolve(cleanWt.path).toLowerCase());

    // Injected writeMarker ENOSPC failure on a separate WorktreeService instance also reports markerDurable=false and latches in-process guard.
    const failingSvc = new WorktreeService({
      root: path.join(f.baseDir, 'wt-enospc'),
      writeMarker: () => { throw Object.assign(new Error('ENOSPC: no space left on device'), { code: 'ENOSPC' }); },
    });
    const avail2 = await failingSvc.available(f.repoDir);
    if (!avail2.ok) throw new Error('expected git repo');
    const poolWt2 = await failingSvc.ensure({ projectRoot: f.repoDir, teamKey: 'pool:s26-enospc', handle: 'slot1' });
    const target2 = (await failingSvc.locate({ projectRoot: f.repoDir, teamKey: 'team-s26-enospc', handle: 'xi' }))!;
    const failingInternals = failingSvc as unknown as { run: WorktreeRunFn; gitSync: GitSyncFn };
    const origRun2 = failingInternals.run.bind(failingSvc);
    const origGitSync2 = failingInternals.gitSync.bind(failingSvc);
    failingInternals.run = async (cwd: string, args: string[], opts?: unknown) => {
      if (args[0] === 'branch' && args[1] === '-m' && args[2] === poolWt2.branch && args[3] === target2.branch) {
        throw new Error('injected branch -m failure for ENOSPC');
      }
      if (args[0] === 'worktree' && args[1] === 'move' && args[2] && path.resolve(args[2]).toLowerCase() === path.resolve(target2.path).toLowerCase()) {
        throw new Error('injected move-back failure for ENOSPC');
      }
      return origRun2(cwd, args, opts);
    };
    failingInternals.gitSync = (dir: string, args: string[]) => {
      if (args[0] === 'symbolic-ref' && args.includes('HEAD') && path.resolve(dir).toLowerCase() === path.resolve(target2.path).toLowerCase()) {
        return undefined;
      }
      return origGitSync2(dir, args);
    };
    let errEnospc: unknown;
    try {
      await failingSvc.adoptPrepared(poolWt2, { avail: avail2, dir: target2.path, branch: target2.branch });
    } catch (err) {
      errEnospc = err;
    } finally {
      failingInternals.run = origRun2;
      failingInternals.gitSync = origGitSync2;
    }
    const fbEnospc = (errEnospc as { adoptedFallback?: { unresolved?: boolean; markerDurable?: boolean; markerWriteErrors?: string[] } }).adoptedFallback;
    expect(fbEnospc?.unresolved).toBe(true);
    expect(fbEnospc?.markerDurable).toBe(false);
    expect(fbEnospc?.markerWriteErrors?.some((e) => e.includes('ENOSPC'))).toBe(true);
    expect(fs.existsSync(`${target2.path}.unresolved.json`)).toBe(false);
    await expect(failingSvc.ensure({ projectRoot: f.repoDir, teamKey: 'team-s26-enospc', handle: 'xi' })).rejects.toMatchObject({ code: 'CONFLICT' });
    expect((await failingSvc.discard({ path: target2.path, branch: poolWt2.branch })).outcome).toBe('kept');
  }, 60_000);

  it('Section 26 carried B3: ambiguous both-.git adoption rollback marks BOTH poolPath and targetDir, and fails closed on both even with pool detached', async () => {
    const f = createFixture();
    const avail = await f.worktrees.available(f.repoDir);
    if (!avail.ok) throw new Error('expected git repo');
    const poolWt = await f.worktrees.ensure({ projectRoot: f.repoDir, teamKey: 'pool:s26-both', handle: 'slot1' });
    const target = (await f.worktrees.locate({ projectRoot: f.repoDir, teamKey: 'team-s26-both', handle: 'nu' }))!;

    type WorktreeRunFn = (cwd: string, args: string[], opts?: unknown) => Promise<{ out: Buffer; code: number }>;
    const svc = f.worktrees as unknown as { run: WorktreeRunFn };
    const origRun = svc.run.bind(f.worktrees);
    svc.run = async (cwd: string, args: string[], opts?: unknown) => {
      if (args[0] === 'branch' && args[1] === '-m' && args[2] === poolWt.branch && args[3] === target.branch) {
        throw new Error('injected branch -m failure for both-.git');
      }
      if (args[0] === 'worktree' && args[1] === 'move' && args[2] && path.resolve(args[2]).toLowerCase() === path.resolve(target.path).toLowerCase()) {
        // Simulate corrupted state where BOTH poolPath and targetDir contain `.git` after rollback attempt.
        fs.mkdirSync(poolWt.path, { recursive: true });
        fs.writeFileSync(path.join(poolWt.path, '.git'), 'gitdir: ambiguous-duplicate\n', 'utf8');
        throw new Error('injected ambiguous move-back leaving both .git');
      }
      return origRun(cwd, args, opts);
    };

    let err: unknown;
    try {
      await f.worktrees.adoptPrepared(poolWt, { avail, dir: target.path, branch: target.branch });
    } catch (caught) {
      err = caught;
    } finally {
      svc.run = origRun;
    }
    expect(err).toBeInstanceOf(Error);
    const fb = (err as { adoptedFallback?: { unresolved?: boolean; markerDurable?: boolean; markerPaths?: string[]; reason?: string } }).adoptedFallback;
    expect(fb?.unresolved).toBe(true);
    expect(fb?.markerDurable).toBe(true);
    expect(fb?.reason).toMatch(/Both pool and target worktree directories contain \.git/);

    const poolMarker = `${poolWt.path}.unresolved.json`;
    const targetMarker = `${target.path}.unresolved.json`;
    expect(fs.existsSync(poolMarker)).toBe(true);
    expect(fs.existsSync(targetMarker)).toBe(true);
    const normMarkerPaths = (fb?.markerPaths ?? []).map((p) => path.resolve(p).toLowerCase());
    expect(normMarkerPaths).toContain(path.resolve(poolMarker).toLowerCase());
    expect(normMarkerPaths).toContain(path.resolve(targetMarker).toLowerCase());

    // With pool detached, ensure() and discard() MUST fail closed on BOTH poolPath and targetDir.
    await expect(f.worktrees.ensure({ projectRoot: f.repoDir, teamKey: 'team-s26-both', handle: 'nu' })).rejects.toMatchObject({ code: 'CONFLICT' });
    await expect(f.worktrees.ensure({ projectRoot: f.repoDir, teamKey: 'pool:s26-both', handle: 'slot1' })).rejects.toMatchObject({ code: 'CONFLICT' });
    expect((await f.worktrees.discard({ path: target.path, branch: poolWt.branch })).outcome).toBe('kept');
    expect((await f.worktrees.discard({ path: poolWt.path, branch: poolWt.branch })).outcome).toBe('kept');
  }, 60_000);

  it('Section 28 hold (g3 / BREAK1 post-restart cleared-HEAD variant): persisted poolPath .unresolved.json and non-ENOENT inspection errors refuse fail-closed on alreadyOwned recovery after restart while healthy same-owner recovery succeeds', async () => {
    const f = createFixture();
    const pool = new WorktreePrepPool(f.db, f.worktrees, {
      limits: { maxPreparedPerRepo: 1, maxTotalPrepared: 2, maxConcurrentPrep: 1, maxAgeMs: 600_000 },
      repositories: { 'repo-alpha': f.repoDir },
    });
    const coordinator = new WorktreePoolCoordinator({
      worktrees: f.worktrees,
      getPool: () => pool,
      getRevisionReviews: () => undefined,
      getProjects: () => [{ id: 'repo-alpha', rootPath: f.repoDir }],
      isUseEnabled: () => true,
    });
    coordinator.attach();

    const warm = await pool.warmPool({ repositoryKey: 'repo-alpha', count: 1 });
    const prep = warm.prepared[0]!;
    const poolPath = prep.worktreePath;
    const target = (await f.worktrees.locate({ projectRoot: f.repoDir, teamKey: 'team-s28-hold', handle: 'omega' }))!;

    type WorktreeRunFn = (cwd: string, args: string[], opts?: unknown) => Promise<{ out: Buffer; code: number }>;
    type GitSyncFn = (dir: string, args: string[]) => string | undefined;
    const svc = f.worktrees as unknown as { run: WorktreeRunFn; gitSync: GitSyncFn };
    const origRun = svc.run.bind(f.worktrees);
    const origGitSync = svc.gitSync.bind(f.worktrees);

    // 1. Trigger move-back success to poolPath + transient HEAD verification failure so durable `${poolPath}.unresolved.json`
    //    is written, claimed DB row matches original branch, and no canonical `${target.path}.json` pointer exists.
    let branchRenameFailed = false;
    svc.run = async (cwd: string, args: string[], opts?: unknown) => {
      if (args[0] === 'branch' && args[1] === '-m' && args[2] === prep.branch && args[3] === target.branch) {
        branchRenameFailed = true;
        throw new Error('injected branch -m failure for Section 28 hold');
      }
      return origRun(cwd, args, opts);
    };
    svc.gitSync = (dir: string, args: string[]) => {
      if (branchRenameFailed && args[0] === 'symbolic-ref' && args.includes('HEAD') && path.resolve(dir).toLowerCase() === path.resolve(poolPath).toLowerCase()) {
        return undefined;
      }
      return origGitSync(dir, args);
    };

    let err1: unknown;
    try {
      await f.worktrees.ensure({ projectRoot: f.repoDir, teamKey: 'team-s28-hold', handle: 'omega' });
    } catch (err) {
      err1 = err;
    } finally {
      // Clear BOTH injected faults BEFORE simulated restart so HEAD is readable again during onStartup() and retry!
      svc.run = origRun;
      svc.gitSync = origGitSync;
    }
    expect(err1).toBeInstanceOf(Error);
    expect((err1 as { code?: string }).code).toBe('CONFLICT');
    const fb1 = (err1 as { adoptedFallback?: { unresolved?: boolean; markerDurable?: boolean; path?: string } }).adoptedFallback;
    expect(fb1?.unresolved).toBe(true);
    expect(fb1?.markerDurable).toBe(true);
    const poolMarker = `${poolPath}.unresolved.json`;
    expect(fs.existsSync(poolMarker)).toBe(true);
    expect(fs.existsSync(path.join(poolPath, '.git'))).toBe(true);
    expect(fs.existsSync(`${target.path}.json`)).toBe(false);
    expect(f.worktrees.readHeadBranch(poolPath)).toBe(prep.branch);

    // 2. Simulated restart with cleared HEAD fault: volatile unresolved maps are empty and onStartup preserves the claimed row.
    f.worktrees.attachPool(undefined);
    const freshCoordinator = new WorktreePoolCoordinator({
      worktrees: f.worktrees,
      getPool: () => pool,
      getRevisionReviews: () => undefined,
      getProjects: () => [{ id: 'repo-alpha', rootPath: f.repoDir }],
      isUseEnabled: () => true,
    });
    freshCoordinator.attach();
    await freshCoordinator.onStartup();
    await freshCoordinator.waitForPendingWarms();
    expect(freshCoordinator.getUnresolvedRollbacks()).toHaveLength(0);
    expect(pool.getEntry(prep.id)?.poolState).toBe('claimed');
    expect(fs.existsSync(poolMarker)).toBe(true);

    // 3. Retry through actual ensure()/claimPreparedForService(): MUST refuse fail-closed on persisted poolPath marker,
    //    never take alreadyOwned return, never write canonical pointer, and keep folder/row/marker intact.
    let retryErr: unknown;
    try {
      await f.worktrees.ensure({ projectRoot: f.repoDir, teamKey: 'team-s28-hold', handle: 'omega' });
    } catch (err) {
      retryErr = err;
    }
    expect(retryErr).toBeInstanceOf(Error);
    expect((retryErr as { code?: string }).code).toBe('CONFLICT');
    expect(isFailClosedWorktreeError(retryErr)).toBe(true);
    expect((retryErr as { adoptedFallback?: { unresolved?: boolean } }).adoptedFallback?.unresolved).toBe(true);
    expect(fs.existsSync(path.join(poolPath, '.git'))).toBe(true);
    expect(fs.existsSync(poolMarker)).toBe(true);
    expect(pool.getEntry(prep.id)?.poolState).toBe('claimed');
    expect(fs.existsSync(`${target.path}.json`)).toBe(false);
    expect(fs.existsSync(path.join(target.path, '.git'))).toBe(false);

    // 3b. bypassPool: true retry after restart MUST ALSO fail closed without writing canonical pointer or duplicate worktree.
    await expect(
      f.worktrees.ensure({ projectRoot: f.repoDir, teamKey: 'team-s28-hold', handle: 'omega' }, { bypassPool: true }),
    ).rejects.toMatchObject({ code: 'CONFLICT' });
    expect(fs.existsSync(`${target.path}.json`)).toBe(false);
    expect(fs.existsSync(path.join(target.path, '.git'))).toBe(false);

    // 4. Non-ENOENT lstatSync inspection failure on a healthy already-owned poolPath MUST fail closed without fallback,
    //    discard, or canonical pointer write; restoring lstatSync allows ordinary healthy same-owner recovery to succeed.
    await pool.warmPool({ repositoryKey: 'repo-alpha', count: 1 });
    const healthyTarget = (await f.worktrees.locate({ projectRoot: f.repoDir, teamKey: 'team-s28-healthy', handle: 'psi' }))!;
    const healthyClaim = await pool.claimPreparedWorktree({
      repositoryKey: 'repo-alpha',
      ownerAgentId: 'psi',
      ownerSessionId: 'team-s28-healthy:psi',
    });
    expect(healthyClaim).toBeDefined();
    const healthyEntryId = healthyClaim!.entryId;
    const healthyPoolPath = healthyClaim!.worktreePath;
    expect(fs.existsSync(`${healthyTarget.path}.json`)).toBe(false);

    const healthyMarkerLower = path.resolve(`${healthyPoolPath}.unresolved.json`).toLowerCase();
    const origLstat = fs.lstatSync.bind(fs);
    const lstatSpy = vi.spyOn(fs, 'lstatSync').mockImplementation(((p: fs.PathLike, options?: unknown) => {
      if (path.resolve(String(p)).toLowerCase() === healthyMarkerLower) {
        throw Object.assign(new Error(`EACCES: permission denied, lstat '${String(p)}'`), { code: 'EACCES' });
      }
      return origLstat(p, options as Parameters<typeof fs.lstatSync>[1]);
    }) as typeof fs.lstatSync);
    try {
      let eaccesErr: unknown;
      try {
        await f.worktrees.ensure({ projectRoot: f.repoDir, teamKey: 'team-s28-healthy', handle: 'psi' });
      } catch (err) {
        eaccesErr = err;
      }
      expect(eaccesErr).toBeInstanceOf(Error);
      expect((eaccesErr as { code?: string }).code).toBe('CONFLICT');
      expect(isFailClosedWorktreeError(eaccesErr)).toBe(true);
      expect((eaccesErr as Error).message).toMatch(/EACCES|inspect/i);
      expect(fs.existsSync(path.join(healthyPoolPath, '.git'))).toBe(true);
      expect(pool.getEntry(healthyEntryId)?.poolState).toBe('claimed');
      expect(fs.existsSync(`${healthyTarget.path}.json`)).toBe(false);
    } finally {
      lstatSpy.mockRestore();
    }

    // 5. Healthy same-owner alreadyOwned recovery (no marker, readable lstat) succeeds cleanly and writes canonical pointer.
    const recovered = await f.worktrees.ensure({ projectRoot: f.repoDir, teamKey: 'team-s28-healthy', handle: 'psi' });
    expect(path.resolve(recovered.path).toLowerCase()).toBe(path.resolve(healthyPoolPath).toLowerCase());
    expect(recovered.branch).toBe(healthyClaim!.branch);
    expect(fs.existsSync(`${healthyTarget.path}.json`)).toBe(true);
  }, 60_000);

  it('Orion Section 30 P3: persisted .unresolved.json marker refusal throws fail-closed with directFallbacks === 0 and failClosedRefusals === 1 while genuine pool miss increments directFallbacks', async () => {
    const f = createFixture();
    const pool = new WorktreePrepPool(f.db, f.worktrees, {
      limits: { maxPreparedPerRepo: 1, maxTotalPrepared: 2, maxConcurrentPrep: 1, maxAgeMs: 600_000 },
      repositories: { 'repo-alpha': f.repoDir },
    });
    const coordinator = new WorktreePoolCoordinator({
      worktrees: f.worktrees,
      getPool: () => pool,
      getRevisionReviews: () => undefined,
      getProjects: () => [{ id: 'repo-alpha', rootPath: f.repoDir }],
      isUseEnabled: () => true,
    });
    coordinator.attach();

    try {
      const warm = await pool.warmPool({ repositoryKey: 'repo-alpha', count: 1 });
      const prep = warm.prepared[0]!;
      const poolPath = prep.worktreePath;

      // Persist a durable .unresolved.json marker beside the prepared pool path so claimPreparedForService()
      // claims it and refuses fail-closed on line 321 (without direct fallback).
      const markerPath = `${poolPath}.unresolved.json`;
      fs.writeFileSync(
        markerPath,
        JSON.stringify({
          at: new Date().toISOString(),
          path: poolPath,
          reason: 'simulated persisted unresolved adoption rollback marker',
          unresolved: true,
        }),
        'utf8',
      );

      let refusalErr: unknown;
      try {
        await f.worktrees.ensure({ projectRoot: f.repoDir, teamKey: 'team-s30-p3', handle: 'alpha' });
      } catch (err) {
        refusalErr = err;
      }
      expect(refusalErr).toBeInstanceOf(Error);
      expect((refusalErr as { code?: string }).code).toBe('CONFLICT');
      expect(isFailClosedWorktreeError(refusalErr)).toBe(true);

      // Fail-closed refusal MUST NOT inflate directFallbacks; it increments failClosedRefusals instead.
      const afterRefusal = coordinator.getRuntimeStatus();
      expect(afterRefusal.directFallbacks).toBe(0);
      expect(afterRefusal.failClosedRefusals).toBe(1);

      // Genuine pool miss (no prepared worktree available) falls back directly and increments directFallbacks only.
      const fallbackWt = await f.worktrees.ensure({ projectRoot: f.repoDir, teamKey: 'team-s30-p3', handle: 'beta' });
      expect(fs.existsSync(path.join(fallbackWt.path, '.git'))).toBe(true);
      const afterMiss = coordinator.getRuntimeStatus();
      expect(afterMiss.directFallbacks).toBe(1);
      expect(afterMiss.failClosedRefusals).toBe(1);
    } finally {
      await coordinator.stop();
    }
  }, 60_000);

  it('Carried P3 #1: assertCanUseWorktreePath increments failClosedRefusals at all 4 pre-claim refusal sites while leaving directFallbacks untouched', async () => {
    const f = createFixture();
    const pool = new WorktreePrepPool(f.db, f.worktrees, {
      limits: { maxPreparedPerRepo: 2, maxTotalPrepared: 4, maxConcurrentPrep: 1, maxAgeMs: 600_000 },
      repositories: { 'repo-alpha': f.repoDir },
    });
    const coordinator = new WorktreePoolCoordinator({
      worktrees: f.worktrees,
      getPool: () => pool,
      getRevisionReviews: () => undefined,
      getProjects: () => [{ id: 'repo-alpha', rootPath: f.repoDir }],
      isUseEnabled: () => true,
    });
    coordinator.attach();

    try {
      const target1 = (await f.worktrees.locate({ projectRoot: f.repoDir, teamKey: 'team-p3-guard', handle: 'one' }))!;
      const target2 = (await f.worktrees.locate({ projectRoot: f.repoDir, teamKey: 'team-p3-guard', handle: 'two' }))!;
      const target3 = (await f.worktrees.locate({ projectRoot: f.repoDir, teamKey: 'team-p3-guard', handle: 'three' }))!;
      const target4 = (await f.worktrees.locate({ projectRoot: f.repoDir, teamKey: 'team-p3-guard', handle: 'four' }))!;
      const ts = new Date().toISOString();

      // Site 1: unresolved adoption rollback recorded on target1
      (coordinator as unknown as {
        unresolvedRollbacks: Array<{ entryId: string; path: string; reason: string; at: string }>;
      }).unresolvedRollbacks.push({
        entryId: 'wt_p3_unresolved',
        path: target1.path,
        reason: 'simulated pre-claim unresolved rollback',
        at: ts,
      });

      // Seed active pool entries at target2 (broken), target3 (owned by another session), target4 (wrong branch)
      f.db.transaction((raw) => {
        raw.prepare(
          `INSERT INTO worktree_pool_entries (
            id, repository_key, worktree_path, branch, base_commit_sha, pool_state,
            owner_agent_id, owner_session_id, base_ref, refreshed_at, created_at, updated_at
          ) VALUES (?, 'repo-alpha', ?, ?, '0000000000000000000000000000000000000000', 'broken', 'two', 'team-p3-guard:two', 'HEAD', NULL, ?, ?)`,
        ).run('wt_p3_broken', target2.path, target2.branch, ts, ts);
        raw.prepare(
          `INSERT INTO worktree_pool_entries (
            id, repository_key, worktree_path, branch, base_commit_sha, pool_state,
            owner_agent_id, owner_session_id, base_ref, refreshed_at, created_at, updated_at
          ) VALUES (?, 'repo-alpha', ?, ?, '0000000000000000000000000000000000000000', 'claimed', 'other', 'other-team:other', 'HEAD', NULL, ?, ?)`,
        ).run('wt_p3_foreign', target3.path, target3.branch, ts, ts);
        raw.prepare(
          `INSERT INTO worktree_pool_entries (
            id, repository_key, worktree_path, branch, base_commit_sha, pool_state,
            owner_agent_id, owner_session_id, base_ref, refreshed_at, created_at, updated_at
          ) VALUES (?, 'repo-alpha', ?, 'agentic-os/unadopted/wrong-branch', '0000000000000000000000000000000000000000', 'claimed', 'four', 'team-p3-guard:four', 'HEAD', NULL, ?, ?)`,
        ).run('wt_p3_branch', target4.path, ts, ts);
      });

      for (const [idx, handle, pattern] of [
        [1, 'one', /unresolved adoption rollback/i],
        [2, 'two', /broken pool entry/i],
        [3, 'three', /owned by another active pool entry/i],
        [4, 'four', /holds un-adopted pool entry/i],
      ] as const) {
        let caught: unknown;
        try {
          await f.worktrees.ensure({ projectRoot: f.repoDir, teamKey: 'team-p3-guard', handle });
        } catch (err) {
          caught = err;
        }
        expect(caught).toBeInstanceOf(Error);
        expect((caught as Error).message).toMatch(pattern);
        expect(isFailClosedWorktreeError(caught)).toBe(true);
        const status = coordinator.getRuntimeStatus();
        expect(status.failClosedRefusals).toBe(idx);
        expect(status.directFallbacks).toBe(0);
      }
    } finally {
      await coordinator.stop();
    }
  }, 60_000);
});
