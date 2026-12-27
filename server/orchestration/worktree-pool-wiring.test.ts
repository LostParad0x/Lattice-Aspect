import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { createContext, type AppContext } from '../app.js';
import { loadConfig } from '../config.js';
import { gitExecutable } from '../lib/git-safety.js';
import { pageCookieName, readPageKey } from '../lib/page-key.js';
import { startServer } from '../start.js';
import { readNativeHostFlags } from '../native-hosts/flags.js';
import {
  isWorktreePoolUseEnabled,
  NATIVE_WORKTREE_POOL_USE_SWITCH,
  type WorktreePoolRuntimeStatus,
} from './worktree-pool.js';
import { canonicalRepositoryKey } from './worktrees.js';

const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  while (cleanups.length) {
    const fn = cleanups.pop()!;
    try { await fn(); } catch { /* best-effort */ }
  }
});

async function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.once('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address();
      const port = typeof addr === 'object' && addr ? addr.port : 0;
      srv.close(() => resolve(port));
    });
  });
}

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

function initTempGitRepo(dir: string, files: Record<string, string>): void {
  fs.mkdirSync(dir, { recursive: true });
  runGit(dir, ['init', '-b', 'main']);
  runGit(dir, ['config', 'core.autocrlf', 'false']);
  for (const [rel, content] of Object.entries(files)) {
    const full = path.join(dir, rel);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, content, 'utf8');
  }
  runGit(dir, ['add', '.']);
  runGit(dir, ['commit', '-m', 'initial commit']);
}

function listWorktreeFolders(wtRoot: string): string[] {
  if (!fs.existsSync(wtRoot)) return [];
  const found: string[] = [];
  for (const repoEntry of fs.readdirSync(wtRoot, { withFileTypes: true })) {
    if (!repoEntry.isDirectory() || repoEntry.name.startsWith('.')) continue;
    const repoPath = path.join(wtRoot, repoEntry.name);
    for (const child of fs.readdirSync(repoPath, { withFileTypes: true })) {
      if (child.isDirectory() && fs.existsSync(path.join(repoPath, child.name, '.git'))) {
        found.push(path.join(repoPath, child.name));
      }
    }
  }
  return found;
}

function gitWorktreeCount(repoDir: string): number {
  const out = runGit(repoDir, ['worktree', 'list', '--porcelain']);
  return out.split(/\r?\n/).filter((line) => line.startsWith('worktree ')).length;
}

describe('Track 6 worktree pool, revision-shift reconciliation, and finding-to-issue wiring', () => {
  it('defaults LATTICE_NATIVE_WORKTREE_POOL_USE to OFF in v1 and v2, and turns it on only when asked', () => {
    expect(NATIVE_WORKTREE_POOL_USE_SWITCH).toBe('LATTICE_NATIVE_WORKTREE_POOL_USE');
    expect(isWorktreePoolUseEnabled({})).toBe(false);
    expect(isWorktreePoolUseEnabled({ LATTICE_INSTALL_CHANNEL: 'v1' })).toBe(false);
    expect(isWorktreePoolUseEnabled({ LATTICE_INSTALL_CHANNEL: 'v1', LATTICE_NATIVE_HOSTS: 'on' })).toBe(false);
    expect(isWorktreePoolUseEnabled({ LATTICE_INSTALL_CHANNEL: 'v2' })).toBe(false);
    expect(isWorktreePoolUseEnabled({ LATTICE_INSTALL_CHANNEL: 'v2', LATTICE_NATIVE_HOSTS: 'on' })).toBe(false);
    expect(isWorktreePoolUseEnabled({ LATTICE_INSTALL_CHANNEL: 'v2', LATTICE_NATIVE_WORKTREE_POOL_USE: 'on' })).toBe(true);
    expect(isWorktreePoolUseEnabled({ LATTICE_INSTALL_CHANNEL: 'v2', LATTICE_NATIVE_WORKTREE_POOL: 'off' })).toBe(false);
    expect(isWorktreePoolUseEnabled({ LATTICE_INSTALL_CHANNEL: 'v2', LATTICE_NATIVE_WORKTREE_POOL_USE: 'off' })).toBe(false);
    expect(isWorktreePoolUseEnabled({ LATTICE_NATIVE_WORKTREE_POOL_USE: 'off' })).toBe(false);
    expect(isWorktreePoolUseEnabled({ LATTICE_NATIVE_WORKTREE_POOL_USE: 'on' })).toBe(true);
    expect(isWorktreePoolUseEnabled({ LATTICE_NATIVE_WORKTREE_POOL_USE: 'true' })).toBe(true);
  });

  it('claims prepared worktrees via WorktreeService.ensure(), falls back on miss, maintains 1 prepared per bound repo, exposes System status, and leaves zero strays on clean quit', async () => {
    const baseDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lattice-t6-pool-live-'));
    cleanups.push(() => { fs.rmSync(baseDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }); });
    const dataDir = path.join(baseDir, 'data');
    const wtRoot = path.join(baseDir, 'worktrees');
    const repoDir = path.join(baseDir, 'repo-one');
    const repoFallbackDir = path.join(baseDir, 'repo-fallback');
    initTempGitRepo(repoDir, { 'README.md': '# Repo One\n', 'src/index.ts': 'export const v = 1;\n' });
    initTempGitRepo(repoFallbackDir, { 'README.md': '# Fallback Repo\n' });

    const port = await freePort();
    const config = loadConfig({
      port,
      dataDir,
      roots: [baseDir],
      teams: { worktreeRoot: wtRoot },
    });

    let ctx!: AppContext;
    const service = await startServer({
      config,
      seedReal: false,
      discoverVault: false,
      nativeHostFlags: { worktreePool: true },
      worktreePoolUse: true,
      contextFactory: (cfg, opts) => {
        ctx = createContext(cfg, opts);
        return ctx;
      },
    });
    let stopped = false;
    cleanups.push(async () => { if (!stopped) await service.stop(); });

    const key = readPageKey(dataDir)!;
    const headers = {
      cookie: `${pageCookieName(port)}=${key}`,
      origin: service.url,
      'content-type': 'application/json',
    };

    // Bind project via real POST /api/projects -> registers repo with pool and prepares 1 worktree.
    const createProjRes = await fetch(`${service.url}/api/projects`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ name: 'Repo One', kind: 'code', description: '', rootPath: repoDir, tags: [] }),
    });
    expect(createProjRes.status).toBe(201);
    await ctx.worktreePoolCoordinator!.waitForPendingWarms();

    // System status route reflects 1 registered repo and 1 prepared worktree.
    const statusRes = await fetch(`${service.url}/api/native-hosts/worktree-pool/status`, {
      headers: { cookie: `${pageCookieName(port)}=${key}` },
    });
    expect(statusRes.status).toBe(200);
    const statusBefore = (await statusRes.json()) as WorktreePoolRuntimeStatus;
    expect(statusBefore.useEnabled).toBe(true);
    expect(statusBefore.boundToWorktreeService).toBe(true);
    expect(statusBefore.startupReconciled).toBe(true);
    expect(statusBefore.registeredRepoCount).toBe(1);
    expect(statusBefore.preparedCount).toBe(1);
    expect(listWorktreeFolders(wtRoot)).toHaveLength(1);

    // Make an uncommitted change AFTER pool warming to prove byte-exact snapshot fidelity on claim.
    fs.writeFileSync(path.join(repoDir, 'uncommitted.txt'), 'fresh-local-edit\n', 'utf8');

    // WorktreeService.ensure() claims the prepared worktree from the pool and replenishes 1 in background.
    const claimedWt = await ctx.worktrees!.ensure({ projectRoot: repoDir, teamKey: 'team-alpha', handle: 'builder' });
    expect(fs.readFileSync(path.join(claimedWt.path, 'uncommitted.txt'), 'utf8')).toBe('fresh-local-edit\n');
    expect(ctx.worktrees!.isAgentWorktree(claimedWt.cwd, repoDir)).toBe(true);
    await ctx.worktreePoolCoordinator!.waitForPendingWarms();

    const statusAfterClaim = ctx.worktreePoolCoordinator!.getRuntimeStatus();
    expect(statusAfterClaim.poolClaims).toBe(1);
    expect(statusAfterClaim.preparedCount).toBe(1);

    // Pool miss on an unbound repository falls back cleanly to direct WorktreeService creation.
    const fallbackWt = await ctx.worktrees!.ensure({ projectRoot: repoFallbackDir, teamKey: 'team-beta', handle: 'editor' });
    expect(fs.existsSync(path.join(fallbackWt.path, 'README.md'))).toBe(true);
    expect(ctx.worktreePoolCoordinator!.getRuntimeStatus().directFallbacks).toBe(1);

    // Discard the two agent-claimed worktrees so only the idle prepared worktree remains before clean quit.
    expect((await ctx.worktrees!.discard({ path: claimedWt.path, branch: claimedWt.branch })).outcome).toBe('removed');
    expect((await ctx.worktrees!.discard({ path: fallbackWt.path, branch: fallbackWt.branch })).outcome).toBe('removed');
    expect(listWorktreeFolders(wtRoot)).toHaveLength(1);

    // Clean quit must drain unclaimed prepared worktrees, leaving ZERO stray worktrees on disk.
    await service.stop();
    stopped = true;
    expect(listWorktreeFolders(wtRoot)).toEqual([]);
    expect(gitWorktreeCount(repoDir)).toBe(1);
    expect(gitWorktreeCount(repoFallbackDir)).toBe(1);
  }, 60_000);

  it('reconciles at startup and removes unclaimed prepared worktrees and crash orphans after a simulated crash', async () => {
    const baseDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lattice-t6-crash-'));
    cleanups.push(() => { fs.rmSync(baseDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }); });
    const dataDir = path.join(baseDir, 'data');
    const wtRoot = path.join(baseDir, 'worktrees');
    const repoDir = path.join(baseDir, 'repo-crash');
    initTempGitRepo(repoDir, { 'README.md': '# Crash Recovery\n' });

    // Boot #1: warm 1 prepared worktree + create an untracked mid-prep orphan folder, then simulate an abrupt crash
    // by stopping nativeHosts WITHOUT running worktreePoolCoordinator.stop() (so prepared & orphan stay on disk).
    const port1 = await freePort();
    const config1 = loadConfig({
      port: port1,
      dataDir,
      roots: [baseDir],
      teams: { worktreeRoot: wtRoot },
    });
    let ctx1!: AppContext;
    const srv1 = await startServer({
      config: config1,
      seedReal: false,
      discoverVault: false,
      nativeHostFlags: { worktreePool: true },
      worktreePoolUse: true,
      contextFactory: (cfg, opts) => {
        ctx1 = createContext(cfg, opts);
        return ctx1;
      },
    });
    const key1 = readPageKey(dataDir)!;
    const projRes = await fetch(`${srv1.url}/api/projects`, {
      method: 'POST',
      headers: { cookie: `${pageCookieName(port1)}=${key1}`, origin: srv1.url, 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'Crash Repo', kind: 'code', description: '', rootPath: repoDir, tags: [] }),
    });
    expect(projRes.status).toBe(201);
    await ctx1.worktreePoolCoordinator!.waitForPendingWarms();

    // Also simulate a mid-warmPool crash: SQLite recorded exact target { worktree_path, branch } in `preparing`
    // state BEFORE WorktreeService.ensure() materialized the worktree on disk, then process crashed before UPDATE.
    const projList = ctx1.store.state.projects;
    const crashRepoKey = projList.find((p) => p.rootPath && path.resolve(p.rootPath).toLowerCase() === path.resolve(repoDir).toLowerCase())!.id;
    const crashHandle = 'p-deadbeefcafe';
    const plannedCrash = await ctx1.worktrees!.locate({ projectRoot: repoDir, teamKey: `pool:${crashRepoKey}`, handle: crashHandle });
    expect(plannedCrash).toBeDefined();
    const crashTs = new Date().toISOString();
    ctx1.nativeHosts!.worktreePool!.status(); // ensure pool open
    ctx1.nativeHosts!.persistence!.db.transaction((raw) => {
      raw.prepare(
        `INSERT INTO worktree_pool_entries (
          id, repository_key, worktree_path, branch, base_commit_sha, pool_state,
          owner_agent_id, owner_session_id, base_ref, refreshed_at, created_at, updated_at
        ) VALUES ('wt_midwarm_crash', ?, ?, ?, ?, 'preparing', NULL, NULL, 'HEAD', NULL, ?, ?)`,
      ).run(crashRepoKey, plannedCrash!.path, plannedCrash!.branch, '0'.repeat(40), crashTs, crashTs);
    });
    const orphanWt = await ctx1.worktrees!.ensure(
      { projectRoot: repoDir, teamKey: `pool:${crashRepoKey}`, handle: crashHandle },
      { bypassPool: true },
    );
    expect(fs.existsSync(orphanWt.path)).toBe(true);
    expect(listWorktreeFolders(wtRoot)).toHaveLength(2);

    // Simulate crash: neutralize coordinator.stop() so clean-quit drain does NOT run before process exit.
    ctx1.worktreePoolCoordinator!.stop = async () => undefined;
    await srv1.stop();
    // Both prepared worktree and crash orphan are still sitting on disk!
    expect(listWorktreeFolders(wtRoot)).toHaveLength(2);
    expect(gitWorktreeCount(repoDir)).toBe(3);

    // Boot #2: startup reconciliation runs with pool use OFF -> removes ALL unclaimed prepared + orphan worktrees!
    const port2 = await freePort();
    const config2 = loadConfig({
      port: port2,
      dataDir,
      roots: [baseDir],
      teams: { worktreeRoot: wtRoot },
    });
    let ctx2!: AppContext;
    const srv2 = await startServer({
      config: config2,
      seedReal: false,
      discoverVault: false,
      nativeHostFlags: { worktreePool: true },
      worktreePoolUse: false,
      contextFactory: (cfg, opts) => {
        ctx2 = createContext(cfg, opts);
        return ctx2;
      },
    });
    cleanups.push(() => srv2.stop());

    const status2 = ctx2.worktreePoolCoordinator!.getRuntimeStatus();
    expect(status2.startupReconciled).toBe(true);
    expect(status2.startupRemovedCount).toBeGreaterThanOrEqual(2);
    expect(status2.preparedCount).toBe(0);
    expect(listWorktreeFolders(wtRoot)).toEqual([]);
    expect(gitWorktreeCount(repoDir)).toBe(1);
  }, 60_000);

  it('calls reconcileRevisionShift from WorktreeService.refresh() when revision moves to re-anchor shifted annotations and mark modified ones outdated_moved', async () => {
    const baseDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lattice-t6-revshift-'));
    cleanups.push(() => { fs.rmSync(baseDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }); });
    const dataDir = path.join(baseDir, 'data');
    const wtRoot = path.join(baseDir, 'worktrees');
    const repoDir = path.join(baseDir, 'repo-shift');

    const initialLines = [
      'export const header1 = 1;',
      'export const header2 = 2;',
      'export const spacer = 3;',
      'export function target() {',
      '  return "old-value";',
      '}',
      'export const mid1 = 7;',
      'export const mid2 = 8;',
      'export const footer1 = 9;',
      'export const footer2 = 10;',
    ];
    initTempGitRepo(repoDir, { 'src/app.ts': `${initialLines.join('\n')}\n` });

    const port = await freePort();
    const config = loadConfig({ port, dataDir, roots: [baseDir], teams: { worktreeRoot: wtRoot } });
    let ctx!: AppContext;
    const service = await startServer({
      config,
      seedReal: false,
      discoverVault: false,
      nativeHostFlags: { worktreePool: true },
      worktreePoolUse: true,
      contextFactory: (cfg, opts) => {
        ctx = createContext(cfg, opts);
        return ctx;
      },
    });
    cleanups.push(() => service.stop());

    const wt = await ctx.worktrees!.ensure({ projectRoot: repoDir, teamKey: 'team-rev', handle: 'reviewer' });
    const prevBase = wt.base;
    const initialSnap = createHash('sha256').update(fs.readFileSync(path.join(wt.path, 'src/app.ts'))).digest('hex');
    const reviews = ctx.nativeHosts!.revisionReviews!;
    // Explicit owner opt-in to provenance storage (BB-5: automatic refresh never escalates to v7 without activation).
    reviews.activateProvenanceStorage();

    // Store 3 open annotations anchored at wt.base: unchanged top, modified middle, shifted bottom.
    const annUnchanged = reviews.createAnnotation({
      projectId: 'proj_shift',
      repositoryKey: repoDir,
      revisionRef: prevBase,
      snapshotSha: initialSnap,
      worktreeId: wt.id,
      filePath: 'src/app.ts',
      side: 'after',
      startLine: 1,
      endLine: 2,
      lineAnchorContent: initialLines.slice(0, 2),
      body: 'Top header comment stays at lines 1..2.',
      authorKind: 'human',
      authorId: 'owner',
    });
    const annModified = reviews.createAnnotation({
      projectId: 'proj_shift',
      repositoryKey: repoDir,
      revisionRef: prevBase,
      snapshotSha: initialSnap,
      worktreeId: wt.id,
      filePath: 'src/app.ts',
      side: 'after',
      startLine: 4,
      endLine: 6,
      lineAnchorContent: initialLines.slice(3, 6),
      body: 'Target function body gets rewritten.',
      authorKind: 'human',
      authorId: 'owner',
    });
    const annShifted = reviews.createAnnotation({
      projectId: 'proj_shift',
      repositoryKey: repoDir,
      revisionRef: prevBase,
      snapshotSha: initialSnap,
      worktreeId: wt.id,
      filePath: 'src/app.ts',
      side: 'after',
      startLine: 9,
      endLine: 10,
      lineAnchorContent: initialLines.slice(8, 10),
      body: 'Footer shifts down by +3 lines.',
      authorKind: 'human',
      authorId: 'owner',
    });
    // Legacy snapshotless after-side note must remain untouched on refresh (BB-7).
    const annLegacySnapshotless = reviews.createAnnotation({
      projectId: 'proj_shift',
      repositoryKey: repoDir,
      revisionRef: prevBase,
      filePath: 'src/app.ts',
      side: 'after',
      startLine: 9,
      endLine: 10,
      lineAnchorContent: initialLines.slice(8, 10),
      body: 'Legacy snapshotless note must not be mutated.',
      authorKind: 'human',
      authorId: 'owner',
    });

    // Update src/app.ts in project repo: replace lines 4..6 (3 lines) with 6 lines (+3 net shift for footer).
    const updatedLines = [
      'export const header1 = 1;',
      'export const header2 = 2;',
      'export const spacer = 3;',
      'export function target() {',
      '  const step1 = "a";',
      '  const step2 = "b";',
      '  const step3 = "c";',
      '  return step1 + step2 + step3;',
      '}',
      'export const mid1 = 7;',
      'export const mid2 = 8;',
      'export const footer1 = 9;',
      'export const footer2 = 10;',
    ];
    fs.writeFileSync(path.join(repoDir, 'src/app.ts'), `${updatedLines.join('\n')}\n`, 'utf8');

    // Trigger the real production WorktreeService.refresh() revision move.
    const refreshed = await ctx.worktrees!.refresh(wt, 'reviewer');
    expect(refreshed.base).not.toBe(prevBase);

    // 1. Unchanged annotation re-anchored to new revision at lines 1..2, still open.
    const afterUnchanged = reviews.getAnnotation(annUnchanged.id)!;
    expect(afterUnchanged.status).toBe('open');
    expect(afterUnchanged.revisionRef).toBe(refreshed.base);
    expect(afterUnchanged.startLine).toBe(1);
    expect(afterUnchanged.endLine).toBe(2);

    // 2. Shifted footer annotation re-anchored to new revision at lines 12..13 (+3 shift), still open.
    const afterShifted = reviews.getAnnotation(annShifted.id)!;
    expect(afterShifted.status).toBe('open');
    expect(afterShifted.revisionRef).toBe(refreshed.base);
    expect(afterShifted.startLine).toBe(12);
    expect(afterShifted.endLine).toBe(13);

    // 3. Modified middle annotation marked outdated_moved (never deleted).
    const afterModified = reviews.getAnnotation(annModified.id)!;
    expect(afterModified.status).toBe('outdated_moved');
    expect(afterModified.startLine).toBe(4);
    expect(afterModified.endLine).toBe(6);

    // 4. Legacy snapshotless annotation left completely untouched (BB-7).
    const afterLegacy = reviews.getAnnotation(annLegacySnapshotless.id)!;
    expect(afterLegacy.status).toBe('open');
    expect(afterLegacy.revisionRef).toBe(prevBase);
    expect(afterLegacy.startLine).toBe(9);
    expect(afterLegacy.provenance).toBeUndefined();

    await ctx.worktrees!.discard({ path: wt.path, branch: wt.branch });
  }, 60_000);

  it('files a review finding to the real Issues board while orchestration v2 and route-agent stay parked', async () => {
    const baseDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lattice-t6-finding-issue-'));
    cleanups.push(() => { fs.rmSync(baseDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }); });
    const dataDir = path.join(baseDir, 'data');
    const wtRoot = path.join(baseDir, 'worktrees');
    const repoDir = path.join(baseDir, 'repo-issues');
    initTempGitRepo(repoDir, { 'src/module.ts': 'export const ok = true;\n' });
    const repoHead = runGit(repoDir, ['rev-parse', 'HEAD']);

    const port = await freePort();
    const config = loadConfig({ port, dataDir, roots: [baseDir], teams: { worktreeRoot: wtRoot } });
    let ctx!: AppContext;
    const service = await startServer({
      config,
      seedReal: false,
      discoverVault: false,
      nativeHostFlags: { worktreePool: true, orchestrationV2: false },
      worktreePoolUse: false,
      contextFactory: (cfg, opts) => {
        ctx = createContext(cfg, opts);
        return ctx;
      },
    });
    cleanups.push(() => service.stop());

    const key = readPageKey(dataDir)!;
    const cookie = `${pageCookieName(port)}=${key}`;
    const approvedHeaders = {
      cookie,
      origin: service.url,
      'x-agentic-os-approval': ctx.orchestration.approvalToken,
      'content-type': 'application/json',
    };

    // Create a real project through POST /api/projects.
    const projRes = await fetch(`${service.url}/api/projects`, {
      method: 'POST',
      headers: approvedHeaders,
      body: JSON.stringify({ name: 'Review Target', kind: 'code', description: '', rootPath: repoDir, tags: [] }),
    });
    expect(projRes.status).toBe(201);
    const project = (await projRes.json()) as { id: string; name: string };

    // Create review, finding, and annotation while orchestrationV2 is parked OFF.
    const revRes = await fetch(`${service.url}/api/native-hosts/swarm/reviews`, {
      method: 'POST',
      headers: approvedHeaders,
      body: JSON.stringify({
        projectId: project.id,
        reviewerAgentId: 'agent_owner',
        targetRef: 'rev-abc123',
        acceptanceCriteriaSnapshot: ['AC-1: Avoid duplicate worktree entries'],
      }),
    });
    expect(revRes.status).toBe(200);
    const { review } = (await revRes.json()) as { review: { id: string } };

    const findRes = await fetch(`${service.url}/api/native-hosts/swarm/findings`, {
      method: 'POST',
      headers: approvedHeaders,
      body: JSON.stringify({
        reviewId: review.id,
        severity: 'follow_up_task',
        criterionRef: 'AC-1: Avoid duplicate worktree entries',
        summary: 'Deduplicate worktree pool lookup by realpath',
        evidence: 'Observed duplicate lookup when path casing differs on Windows.',
        fileRange: { path: 'src/module.ts', startLine: 1, endLine: 1 },
      }),
    });
    expect(findRes.status).toBe(200);
    const { finding } = (await findRes.json()) as { finding: { id: string; status: string } };

    const annRes = await fetch(`${service.url}/api/native-hosts/swarm/annotations`, {
      method: 'POST',
      headers: approvedHeaders,
      body: JSON.stringify({
        projectId: project.id,
        repositoryKey: project.id,
        revisionRef: repoHead,
        filePath: 'src/module.ts',
        side: 'after',
        startLine: 1,
        endLine: 1,
        body: 'File this follow-up to the Issues board.',
        reviewId: review.id,
        findingId: finding.id,
      }),
    });
    expect(annRes.status).toBe(200);
    const { annotation } = (await annRes.json()) as { annotation: { id: string } };

    // Routing a finding to an agent MUST stay parked (409 CONFLICT) while orchestration v2 is OFF.
    const routeAgentRes = await fetch(`${service.url}/api/native-hosts/swarm/findings/${finding.id}/route-agent`, {
      method: 'POST',
      headers: approvedHeaders,
      body: JSON.stringify({ recipientAgentId: 'agent_builder', annotationId: annotation.id }),
    });
    expect(routeAgentRes.status).toBe(409);

    // Filing the finding to the real Issues board succeeds!
    const routeIssueRes = await fetch(`${service.url}/api/native-hosts/swarm/findings/${finding.id}/route-issue`, {
      method: 'POST',
      headers: approvedHeaders,
      body: JSON.stringify({
        title: 'Deduplicate worktree pool lookup by realpath',
        annotationId: annotation.id,
      }),
    });
    expect(routeIssueRes.status).toBe(200);
    const routed = (await routeIssueRes.json()) as {
      routeResult: { routed: boolean; targetKind: string; targetRef: string; standIn: boolean };
      finding: { status: string };
      annotation?: { status: string; routedTarget?: string };
    };
    expect(routed.routeResult.routed).toBe(true);
    expect(routed.routeResult.targetKind).toBe('backlog_issue');
    expect(routed.routeResult.standIn).toBe(false);
    expect(routed.routeResult.targetRef).toMatch(/^[A-Z]+-\d+$/);
    expect(routed.finding.status).toBe('spawned_issue');
    expect(routed.annotation?.status).toBe('routed_issue');
    expect(routed.annotation?.routedTarget).toBe(routed.routeResult.targetRef);

    // Confirm the issue is actually persisted on the real Issues board via GET /api/issues + detail route.
    const issuesRes = await fetch(`${service.url}/api/issues`, { headers: { cookie } });
    expect(issuesRes.status).toBe(200);
    const issuesPayload = (await issuesRes.json()) as {
      items: Array<{ id: string; key: string; title: string; projectId: string; labels: string[] }>;
    };
    const filed = issuesPayload.items.find((i) => i.key === routed.routeResult.targetRef);
    expect(filed).toBeDefined();
    expect(filed!.projectId).toBe(project.id);
    expect(filed!.title).toBe('Deduplicate worktree pool lookup by realpath');
    expect(filed!.labels).toContain('swarm-review');
    expect(filed!.labels).toContain('follow_up_task');

    const detailRes = await fetch(`${service.url}/api/issues/${project.id}/${filed!.id}`, { headers: { cookie } });
    expect(detailRes.status).toBe(200);
    const detailPayload = (await detailRes.json()) as { issue: { description: string; createdKey: string } };
    expect(detailPayload.issue.createdKey).toBe(routed.routeResult.targetRef);
    expect(detailPayload.issue.description).toContain(finding.id);
  }, 60_000);

  it('Part B regression: claimed pooled worktree resolves canonically via locate(), survives teams.ts:2981-2996 failed retry & teams.ts:1997 lookup, and survives turning LATTICE_NATIVE_WORKTREE_POOL_USE OFF on restart', async () => {
    const baseDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lattice-partb-pool-canonical-'));
    cleanups.push(() => { fs.rmSync(baseDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }); });
    const dataDir = path.join(baseDir, 'data');
    const wtRoot = path.join(baseDir, 'worktrees');
    const repoDir = path.join(baseDir, 'repo-canonical');
    initTempGitRepo(repoDir, { 'README.md': '# Canonical Pool\n', 'src/index.ts': 'export const ok = 1;\n' });

    const port1 = await freePort();
    const config1 = loadConfig({ port: port1, dataDir, roots: [baseDir], teams: { worktreeRoot: wtRoot } });
    let ctx1!: AppContext;
    const srv1 = await startServer({
      config: config1,
      seedReal: false,
      discoverVault: false,
      nativeHostFlags: { shadowDb: true, worktreePool: true },
      worktreePoolUse: true,
      contextFactory: (cfg, opts) => {
        ctx1 = createContext(cfg, opts);
        return ctx1;
      },
    });
    let srv1Stopped = false;
    cleanups.push(async () => { if (!srv1Stopped) await srv1.stop(); });

    const key1 = readPageKey(dataDir)!;
    const headers1 = {
      cookie: `${pageCookieName(port1)}=${key1}`,
      origin: srv1.url,
      'content-type': 'application/json',
    };
    const projRes = await fetch(`${srv1.url}/api/projects`, {
      method: 'POST',
      headers: headers1,
      body: JSON.stringify({ name: 'Canonical Repo', kind: 'code', description: '', rootPath: repoDir, tags: [] }),
    });
    expect(projRes.status).toBe(201);
    await ctx1.worktreePoolCoordinator!.waitForPendingWarms();

    // 1. Teammate claims a prepared pooled worktree -> locate() MUST return the exact claimed { path, branch }.
    const claimedWt = await ctx1.worktrees!.ensure({ projectRoot: repoDir, teamKey: 'team-alpha', handle: 'builder' });
    expect(ctx1.worktreePoolCoordinator!.getRuntimeStatus().poolClaims).toBe(1);
    const located = await ctx1.worktrees!.locate({ projectRoot: repoDir, teamKey: 'team-alpha', handle: 'builder' });
    expect(located).toBeDefined();
    expect(path.resolve(located!.path).toLowerCase()).toBe(path.resolve(claimedWt.path).toLowerCase());
    expect(located!.branch).toBe(claimedWt.branch);

    // 2. Failed retry (exact teams.ts:2981-2996 pattern) MUST NEVER discard an existing teammate's pooled worktree
    //    (even while clean!) or dirty file edits.
    const whereClean = await ctx1.worktrees!.locate({ projectRoot: repoDir, teamKey: 'team-alpha', handle: 'builder' });
    const existedClean = !!whereClean && fs.existsSync(path.join(whereClean.path, '.git'));
    expect(existedClean).toBe(true);
    const retryWt = await ctx1.worktrees!.ensure({ projectRoot: repoDir, teamKey: 'team-alpha', handle: 'builder' });
    expect(path.resolve(retryWt.path).toLowerCase()).toBe(path.resolve(claimedWt.path).toLowerCase());
    const madeOnRetry = existedClean ? undefined : { path: retryWt.path, branch: retryWt.branch };
    if (madeOnRetry) await ctx1.worktrees!.discard(madeOnRetry);
    expect(fs.existsSync(path.join(claimedWt.path, '.git'))).toBe(true);

    // Write dirty teammate edits into the claimed pooled worktree and re-verify retry preservation.
    const dirtyFile = path.join(claimedWt.path, 'teammate-work.ts');
    fs.writeFileSync(dirtyFile, 'export const teammateEdit = true;\n', 'utf8');
    const whereDirty = await ctx1.worktrees!.locate({ projectRoot: repoDir, teamKey: 'team-alpha', handle: 'builder' });
    expect(!!whereDirty && fs.existsSync(path.join(whereDirty.path, '.git'))).toBe(true);
    expect(fs.readFileSync(dirtyFile, 'utf8')).toBe('export const teammateEdit = true;\n');

    // 3. teams.ts:1997 lookup finds a pooled worktree prepared for another teammate (e.g., team move withdrawPrepared).
    await ctx1.worktreePoolCoordinator!.waitForPendingWarms();
    const moveWt = await ctx1.worktrees!.ensure({ projectRoot: repoDir, teamKey: 'team-rebind', handle: 'mover' });
    expect(ctx1.worktreePoolCoordinator!.getRuntimeStatus().poolClaims).toBe(2);
    const moveLocated = await ctx1.worktrees!.locate({ projectRoot: repoDir, teamKey: 'team-rebind', handle: 'mover' });
    expect(moveLocated).toEqual({ path: moveWt.path, branch: moveWt.branch });
    expect((await ctx1.worktrees!.discard(moveLocated!)).outcome).toBe('removed');
    expect(fs.existsSync(moveWt.path)).toBe(false);

    // 3b. Re-claiming the SAME (teamKey, handle) after discard succeeds cleanly without UNIQUE(worktree_path) collisions.
    await ctx1.worktreePoolCoordinator!.waitForPendingWarms();
    const moveWt2 = await ctx1.worktrees!.ensure({ projectRoot: repoDir, teamKey: 'team-rebind', handle: 'mover' });
    expect(path.resolve(moveWt2.path).toLowerCase()).toBe(path.resolve(moveWt.path).toLowerCase());
    expect(moveWt2.branch).toBe(moveWt.branch);
    expect(ctx1.worktreePoolCoordinator!.getRuntimeStatus().poolClaims).toBe(3);
    expect((await ctx1.worktrees!.discard({ path: moveWt2.path, branch: moveWt2.branch })).outcome).toBe('removed');

    // Clean stop #1 drains idle prepared worktrees while keeping claimedWt intact.
    await srv1.stop();
    srv1Stopped = true;
    expect(fs.existsSync(path.join(claimedWt.path, '.git'))).toBe(true);
    expect(fs.readFileSync(dirtyFile, 'utf8')).toBe('export const teammateEdit = true;\n');

    // 4. Restart with LATTICE_NATIVE_WORKTREE_POOL_USE OFF (shadowDb: true) -> locate() & ensure() still find
    //    the exact claimed worktree and preserve dirty edits with zero orphaning or duplicate creation.
    const port2 = await freePort();
    const config2 = loadConfig({ port: port2, dataDir, roots: [baseDir], teams: { worktreeRoot: wtRoot } });
    let ctx2!: AppContext;
    const srv2 = await startServer({
      config: config2,
      seedReal: false,
      discoverVault: false,
      nativeHostFlags: { shadowDb: true, worktreePool: true },
      worktreePoolUse: false,
      contextFactory: (cfg, opts) => {
        ctx2 = createContext(cfg, opts);
        return ctx2;
      },
    });
    cleanups.push(() => srv2.stop());

    const locatedOff = await ctx2.worktrees!.locate({ projectRoot: repoDir, teamKey: 'team-alpha', handle: 'builder' });
    expect(locatedOff).toBeDefined();
    expect(path.resolve(locatedOff!.path).toLowerCase()).toBe(path.resolve(claimedWt.path).toLowerCase());
    expect(locatedOff!.branch).toBe(claimedWt.branch);

    const ensuredOff = await ctx2.worktrees!.ensure({ projectRoot: repoDir, teamKey: 'team-alpha', handle: 'builder' });
    expect(path.resolve(ensuredOff.path).toLowerCase()).toBe(path.resolve(claimedWt.path).toLowerCase());
    expect(ensuredOff.branch).toBe(claimedWt.branch);
    expect(fs.readFileSync(dirtyFile, 'utf8')).toBe('export const teammateEdit = true;\n');
    expect(listWorktreeFolders(wtRoot)).toHaveLength(1);
  }, 90_000);

  it('Part B regression: startup reconcile NEVER deletes a teammate worktree with handle p-<12hex> whether switch is OFF or ON', async () => {
    const baseDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lattice-partb-phex-safe-'));
    cleanups.push(() => { fs.rmSync(baseDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }); });
    const dataDir = path.join(baseDir, 'data');
    const wtRoot = path.join(baseDir, 'worktrees');
    const repoDir = path.join(baseDir, 'repo-phex');
    initTempGitRepo(repoDir, { 'README.md': '# Teammate Safety\n' });

    // Boot #1 (switch OFF): create a normal teammate worktree whose handle matches `p-<12hex>`.
    const port1 = await freePort();
    const config1 = loadConfig({ port: port1, dataDir, roots: [baseDir], teams: { worktreeRoot: wtRoot } });
    let ctx1!: AppContext;
    const srv1 = await startServer({
      config: config1,
      seedReal: false,
      discoverVault: false,
      nativeHostFlags: { shadowDb: true, worktreePool: true },
      worktreePoolUse: false,
      contextFactory: (cfg, opts) => {
        ctx1 = createContext(cfg, opts);
        return ctx1;
      },
    });
    const teammateWt = await ctx1.worktrees!.ensure({
      projectRoot: repoDir,
      teamKey: 'team-human',
      handle: 'p-0123456789ab',
    });
    expect(fs.existsSync(path.join(teammateWt.path, '.git'))).toBe(true);
    await srv1.stop();

    // Boot #2 (switch OFF): startup reconcile MUST NOT delete the teammate's `p-0123456789ab` worktree
    // and MUST NOT touch the filesystem when no unowned preparing/prepared pool rows exist.
    const port2 = await freePort();
    const config2 = loadConfig({ port: port2, dataDir, roots: [baseDir], teams: { worktreeRoot: wtRoot } });
    let ctx2!: AppContext;
    let discardCallsWhenOff = 0;
    let describeCallsWhenOff = 0;
    const srv2 = await startServer({
      config: config2,
      seedReal: false,
      discoverVault: false,
      nativeHostFlags: { shadowDb: true, worktreePool: true },
      worktreePoolUse: false,
      contextFactory: (cfg, opts) => {
        ctx2 = createContext(cfg, opts);
        const origDiscard = ctx2.worktrees!.discard.bind(ctx2.worktrees!);
        ctx2.worktrees!.discard = (async (...args) => { discardCallsWhenOff += 1; return origDiscard(...args); }) as typeof origDiscard;
        const origDescribe = ctx2.worktrees!.describe.bind(ctx2.worktrees!);
        ctx2.worktrees!.describe = ((...args) => { describeCallsWhenOff += 1; return origDescribe(...args); }) as typeof origDescribe;
        return ctx2;
      },
    });
    expect(fs.existsSync(path.join(teammateWt.path, '.git'))).toBe(true);
    expect(ctx2.worktreePoolCoordinator!.getRuntimeStatus().startupRemovedCount).toBe(0);
    expect(ctx2.worktreePoolCoordinator!.getLastReconcileReport()?.checked).toBe(0);
    expect(discardCallsWhenOff).toBe(0);
    expect(describeCallsWhenOff).toBe(0);
    await srv2.stop();

    // Boot #3 (switch ON): startup reconcile STILL MUST NOT delete the teammate's `p-0123456789ab` worktree!
    const port3 = await freePort();
    const config3 = loadConfig({ port: port3, dataDir, roots: [baseDir], teams: { worktreeRoot: wtRoot } });
    let ctx3!: AppContext;
    const srv3 = await startServer({
      config: config3,
      seedReal: false,
      discoverVault: false,
      nativeHostFlags: { shadowDb: true, worktreePool: true },
      worktreePoolUse: true,
      contextFactory: (cfg, opts) => {
        ctx3 = createContext(cfg, opts);
        return ctx3;
      },
    });
    cleanups.push(() => srv3.stop());
    expect(fs.existsSync(path.join(teammateWt.path, '.git'))).toBe(true);
    expect(ctx3.worktreePoolCoordinator!.getRuntimeStatus().startupRemovedCount).toBe(0);
  }, 60_000);

  it('Stage 2 regression: startServer pool claim recovers cleanly from adoptPrepared move + branch -m + move-back failure with zero orphan dirs/branches on clean quit', async () => {
    const baseDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lattice-s2-pool-recover-'));
    cleanups.push(() => { fs.rmSync(baseDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }); });
    const dataDir = path.join(baseDir, 'data');
    const wtRoot = path.join(baseDir, 'worktrees');
    const repoDir = path.join(baseDir, 'repo-recover');
    initTempGitRepo(repoDir, { 'README.md': '# Recover\n', 'src/index.ts': 'export const ok = 1;\n' });

    const port = await freePort();
    const config = loadConfig({
      port,
      dataDir,
      repoRoot: repoDir,
      roots: [baseDir],
      teams: { worktreeRoot: wtRoot },
    });
    let ctx!: AppContext;
    const service = await startServer({
      config,
      seedReal: false,
      discoverVault: false,
      nativeHostFlags: { shadowDb: true, worktreePool: true },
      worktreePoolUse: true,
      contextFactory: (cfg, opts) => {
        ctx = createContext(cfg, opts);
        return ctx;
      },
    });
    let stopped = false;
    cleanups.push(async () => { if (!stopped) await service.stop(); });

    const key = readPageKey(dataDir)!;
    const projRes = await fetch(`${service.url}/api/projects`, {
      method: 'POST',
      headers: { cookie: `${pageCookieName(port)}=${key}`, origin: service.url, 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'Recover Repo', kind: 'code', description: '', rootPath: repoDir, tags: [] }),
    });
    expect(projRes.status).toBe(201);
    await ctx.worktreePoolCoordinator!.waitForPendingWarms();

    const pool = ctx.nativeHosts!.worktreePool!;
    const prepared = pool.status().entries.find((e) => e.poolState === 'prepared')!;
    expect(prepared).toBeDefined();
    const target = (await ctx.worktrees!.locate({ projectRoot: repoDir, teamKey: 'team-s2', handle: 'builder' }))!;

    type WorktreeRunFn = (cwd: string, args: string[], opts?: unknown) => Promise<{ out: Buffer; code: number }>;
    const svc = ctx.worktrees as unknown as { run: WorktreeRunFn };
    const origRun = svc.run.bind(ctx.worktrees!);
    svc.run = async (cwd: string, args: string[], opts?: unknown) => {
      if (args[0] === 'branch' && args[1] === '-m' && args[2] === prepared.branch && args[3] === target.branch) {
        throw new Error('injected server branch -m failure');
      }
      if (args[0] === 'worktree' && args[1] === 'move' && args[2] && path.resolve(args[2]).toLowerCase() === path.resolve(target.path).toLowerCase()) {
        throw new Error('injected server move-back failure');
      }
      return origRun(cwd, args, opts);
    };

    const ensured = await ctx.worktrees!.ensure({ projectRoot: repoDir, teamKey: 'team-s2', handle: 'builder' });
    svc.run = origRun;

    expect(path.resolve(ensured.path).toLowerCase()).toBe(path.resolve(target.path).toLowerCase());
    expect(ensured.branch).toBe(target.branch);
    expect(ensured.branch).not.toBe(prepared.branch);
    expect(pool.getEntry(prepared.id)?.poolState).toBe('archived');
    expect(fs.existsSync(prepared.worktreePath)).toBe(false);
    expect(fs.existsSync(`${prepared.worktreePath}.json`)).toBe(false);
    expect(runGit(repoDir, ['branch', '--list', prepared.branch])).toBe('');

    expect((await ctx.worktrees!.discard({ path: ensured.path, branch: ensured.branch })).outcome).toBe('removed');
    await service.stop();
    stopped = true;
    expect(listWorktreeFolders(wtRoot)).toEqual([]);
    expect(gitWorktreeCount(repoDir)).toBe(1);
  }, 60_000);

  it('Stage 2 Must-Hold 2 + Amendment 8: crash recovery startup sweep removes unclaimed prepared worktrees while preserving claimed teammate worktrees and dirty edits intact', async () => {
    const baseDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lattice-s2-crash-claim-'));
    cleanups.push(() => { fs.rmSync(baseDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }); });
    const dataDir = path.join(baseDir, 'data');
    const wtRoot = path.join(baseDir, 'worktrees');
    const repoDir = path.join(baseDir, 'repo-crash-claim');
    initTempGitRepo(repoDir, { 'README.md': '# Crash Claim Safety\n', 'src/index.ts': 'export const ok = 1;\n' });

    // Boot #1: bind project, warm 1 prepared worktree, claim teammate worktree, write dirty edits,
    // wait for replacement prepared worktree, then simulate an abrupt crash (no coordinator.stop()).
    const port1 = await freePort();
    const config1 = loadConfig({
      port: port1,
      dataDir,
      repoRoot: repoDir,
      roots: [baseDir],
      teams: { worktreeRoot: wtRoot },
    });
    let ctx1!: AppContext;
    const srv1 = await startServer({
      config: config1,
      seedReal: false,
      discoverVault: false,
      nativeHostFlags: { shadowDb: true, worktreePool: true },
      worktreePoolUse: true,
      contextFactory: (cfg, opts) => {
        ctx1 = createContext(cfg, opts);
        return ctx1;
      },
    });
    let srv1Stopped = false;
    cleanups.push(async () => { if (!srv1Stopped) await srv1.stop(); });

    const key1 = readPageKey(dataDir)!;
    const projRes = await fetch(`${srv1.url}/api/projects`, {
      method: 'POST',
      headers: { cookie: `${pageCookieName(port1)}=${key1}`, origin: srv1.url, 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'Crash Claim Repo', kind: 'code', description: '', rootPath: repoDir, tags: [] }),
    });
    expect(projRes.status).toBe(201);
    await ctx1.worktreePoolCoordinator!.waitForPendingWarms();

    const claimedWt = await ctx1.worktrees!.ensure({ projectRoot: repoDir, teamKey: 'team-amend8', handle: 'builder' });
    expect(ctx1.worktreePoolCoordinator!.getRuntimeStatus().poolClaims).toBe(1);
    const dirtyFile = path.join(claimedWt.path, 'src', 'teammate-dirty.ts');
    fs.writeFileSync(dirtyFile, 'export const keptAcrossCrash = true;\n', 'utf8');
    await ctx1.worktreePoolCoordinator!.waitForPendingWarms();

    // Confirm both claimed teammate worktree + 1 replacement unclaimed prepared worktree exist before crash.
    expect(ctx1.worktreePoolCoordinator!.getRuntimeStatus().preparedCount).toBe(1);
    expect(listWorktreeFolders(wtRoot)).toHaveLength(2);
    expect(gitWorktreeCount(repoDir)).toBe(3);

    // Simulate crash: bypass clean-quit drainUnclaimedPrepared().
    ctx1.worktreePoolCoordinator!.stop = async () => undefined;
    await srv1.stop();
    srv1Stopped = true;
    expect(listWorktreeFolders(wtRoot)).toHaveLength(2);

    // Boot #2: startup sweep removes the unclaimed prepared worktree while leaving claimedWt + dirty edits intact.
    const port2 = await freePort();
    const config2 = loadConfig({
      port: port2,
      dataDir,
      repoRoot: repoDir,
      roots: [baseDir],
      teams: { worktreeRoot: wtRoot },
    });
    let ctx2!: AppContext;
    const srv2 = await startServer({
      config: config2,
      seedReal: false,
      discoverVault: false,
      nativeHostFlags: { shadowDb: true, worktreePool: true },
      worktreePoolUse: false,
      contextFactory: (cfg, opts) => {
        ctx2 = createContext(cfg, opts);
        return ctx2;
      },
    });
    cleanups.push(() => srv2.stop());

    const status2 = ctx2.worktreePoolCoordinator!.getRuntimeStatus();
    expect(status2.startupReconciled).toBe(true);
    expect(status2.startupRemovedCount).toBeGreaterThanOrEqual(1);
    expect(status2.preparedCount).toBe(0);
    expect(listWorktreeFolders(wtRoot)).toHaveLength(1);
    expect(gitWorktreeCount(repoDir)).toBe(2);
    expect(fs.existsSync(path.join(claimedWt.path, '.git'))).toBe(true);
    expect(fs.readFileSync(dirtyFile, 'utf8')).toBe('export const keptAcrossCrash = true;\n');

    const locatedAfterCrash = await ctx2.worktrees!.locate({ projectRoot: repoDir, teamKey: 'team-amend8', handle: 'builder' });
    expect(locatedAfterCrash).toBeDefined();
    expect(path.resolve(locatedAfterCrash!.path).toLowerCase()).toBe(path.resolve(claimedWt.path).toLowerCase());
    expect(locatedAfterCrash!.branch).toBe(claimedWt.branch);
  }, 60_000);

  it('Stage 2 Candidate 2: v2 with the pool turned on wires WorktreePrepPool with cap=1 prepared per bound repo and recovers cleanly under opt-out', async () => {
    const baseDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lattice-s2c2-v2-default-'));
    cleanups.push(() => { fs.rmSync(baseDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }); });
    const dataDir = path.join(baseDir, 'data');
    const wtRoot = path.join(baseDir, 'worktrees');
    const repoDir = path.join(baseDir, 'repo-v2-def');
    initTempGitRepo(repoDir, { 'README.md': '# V2 Default Pool\n' });

    const v2Flags = readNativeHostFlags({ LATTICE_INSTALL_CHANNEL: 'v2', LATTICE_NATIVE_WORKTREE_POOL_USE: 'on' });
    expect(v2Flags.worktreePool).toBe(true);
    expect(v2Flags.worktreePoolUse).toBe(true);

    // 1. Live v2 server with the pool on (only pool + shadowDb flags needed; cap=1 enforced automatically).
    const port1 = await freePort();
    let ctx1!: AppContext;
    const srv1 = await startServer({
      config: loadConfig({ port: port1, dataDir, repoRoot: repoDir, roots: [baseDir], teams: { worktreeRoot: wtRoot } }),
      seedReal: false,
      discoverVault: false,
      nativeHostFlags: { shadowDb: v2Flags.shadowDb, worktreePool: v2Flags.worktreePool, worktreePoolUse: v2Flags.worktreePoolUse, roomsCompare: v2Flags.roomsCompare },
      nativeHostsOptions: { installChannel: 'v2' },
      worktreePoolUse: v2Flags.worktreePoolUse,
      contextFactory: (cfg, opts) => {
        ctx1 = createContext(cfg, opts);
        return ctx1;
      },
    });
    let srv1Stopped = false;
    cleanups.push(async () => { if (!srv1Stopped) await srv1.stop(); });

    const key1 = readPageKey(dataDir)!;
    const projRes = await fetch(`${srv1.url}/api/projects`, {
      method: 'POST',
      headers: { cookie: `${pageCookieName(port1)}=${key1}`, origin: srv1.url, 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'V2 Default Repo', kind: 'code', description: '', rootPath: repoDir, tags: [] }),
    });
    expect(projRes.status).toBe(201);
    await ctx1.worktreePoolCoordinator!.waitForPendingWarms();

    expect(ctx1.nativeHosts!.worktreePool!.limits.maxPreparedPerRepo).toBe(1);
    expect(ctx1.worktreePoolCoordinator!.getRuntimeStatus().preparedCount).toBe(1);
    const stRes = await fetch(`${srv1.url}/api/native-hosts/status`, { headers: { cookie: `${pageCookieName(port1)}=${key1}` } });
    expect(stRes.status).toBe(200);
    const st1 = (await stRes.json()) as { tracks: Array<{ id: string; state: string; summary: string }> };
    const wtTrack = st1.tracks.find((t) => t.id === 'D-worktree-pool');
    expect(wtTrack?.state).toBe('live-in-v2');
    expect(wtTrack?.summary).toMatch(/^Live here:/);

    const wt = await ctx1.worktrees!.ensure({ projectRoot: repoDir, teamKey: 'team-v2-def', handle: 'alpha' });
    expect(ctx1.worktreePoolCoordinator!.getRuntimeStatus().poolClaims).toBe(1);
    const dirtyFile = path.join(wt.path, 'keep.ts');
    fs.writeFileSync(dirtyFile, 'export const v2Keep = true;\n', 'utf8');
    await ctx1.worktreePoolCoordinator!.waitForPendingWarms();
    expect(ctx1.worktreePoolCoordinator!.getRuntimeStatus().preparedCount).toBe(1);

    await srv1.stop();
    srv1Stopped = true;

    // 2. Opt-out recovery (LATTICE_NATIVE_WORKTREE_POOL=off): existing teammate worktree + dirty edits still resolve cleanly.
    const optOutFlags = readNativeHostFlags({ LATTICE_INSTALL_CHANNEL: 'v2', LATTICE_NATIVE_WORKTREE_POOL: 'off' });
    expect(optOutFlags.worktreePool).toBe(false);
    expect(optOutFlags.worktreePoolUse).toBe(false);

    const port2 = await freePort();
    let ctx2!: AppContext;
    const srv2 = await startServer({
      config: loadConfig({ port: port2, dataDir, repoRoot: repoDir, roots: [baseDir], teams: { worktreeRoot: wtRoot } }),
      seedReal: false,
      discoverVault: false,
      nativeHostFlags: { shadowDb: optOutFlags.shadowDb, worktreePool: optOutFlags.worktreePool, worktreePoolUse: optOutFlags.worktreePoolUse },
      nativeHostsOptions: { installChannel: 'v2' },
      worktreePoolUse: optOutFlags.worktreePoolUse,
      contextFactory: (cfg, opts) => {
        ctx2 = createContext(cfg, opts);
        return ctx2;
      },
    });
    cleanups.push(() => srv2.stop());

    expect(ctx2.nativeHosts!.worktreePool).toBeUndefined();
    const reused = await ctx2.worktrees!.ensure({ projectRoot: repoDir, teamKey: 'team-v2-def', handle: 'alpha' });
    expect(path.resolve(reused.path).toLowerCase()).toBe(path.resolve(wt.path).toLowerCase());
    expect(fs.readFileSync(dirtyFile, 'utf8')).toBe('export const v2Keep = true;\n');
  }, 60_000);

  it('Stage 5 G1-G10 HTTP end-to-end with orchestrationV2=off: read/filter, resolve/reopen/reanchor, anchors, FK checks, governance parity, standalone route-issue, reconcile, and diff metadata', async () => {
    const baseDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lattice-s5-http-'));
    cleanups.push(() => { fs.rmSync(baseDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }); });
    const dataDir = path.join(baseDir, 'data');
    const wtRoot = path.join(baseDir, 'worktrees');
    const repoDir = path.join(baseDir, 'repo-s5');
    initTempGitRepo(repoDir, { 'src/app.ts': 'export const a = 1;\nexport const b = 2;\nexport const c = 3;\n' });
    const headSha = runGit(repoDir, ['rev-parse', 'HEAD']);
    fs.writeFileSync(path.join(repoDir, 'src/app.ts'), 'export const a = 1;\nexport const b = 20;\nexport const c = 3;\n', 'utf8');

    const port = await freePort();
    const config = loadConfig({ port, dataDir, roots: [baseDir], teams: { worktreeRoot: wtRoot } });
    let ctx!: AppContext;
    const service = await startServer({
      config,
      seedReal: false,
      discoverVault: false,
      nativeHostFlags: { worktreePool: true, orchestrationV2: false },
      worktreePoolUse: false,
      contextFactory: (cfg, opts) => {
        ctx = createContext(cfg, opts);
        return ctx;
      },
    });
    cleanups.push(() => service.stop());

    const key = readPageKey(dataDir)!;
    const cookie = `${pageCookieName(port)}=${key}`;
    const readHeaders = { cookie };
    const approvedHeaders = {
      cookie,
      origin: service.url,
      'x-agentic-os-approval': ctx.orchestration.approvalToken,
      'content-type': 'application/json',
    };

    const projRes = await fetch(`${service.url}/api/projects`, {
      method: 'POST',
      headers: approvedHeaders,
      body: JSON.stringify({ name: 'Stage 5 Repo', kind: 'code', description: '', rootPath: repoDir, tags: [] }),
    });
    expect(projRes.status).toBe(201);
    const project = (await projRes.json()) as { id: string; name: string };

    // G10 + BB-7: GET /api/files/diff returns concrete 40-hex baseRef, canonical repositoryKey, and exact afterSnapshotSha (no headRef for unstaged working copy).
    const diffRes = await fetch(`${service.url}/api/files/diff?root=${encodeURIComponent(`project:${project.id}`)}`, { headers: readHeaders });
    expect(diffRes.status).toBe(200);
    const diffPayload = (await diffRes.json()) as {
      statusOk: boolean;
      headRef?: string;
      baseRef?: string;
      repositoryKey?: string;
      afterSnapshotSha?: string;
      fileSnapshotShas?: Record<string, string>;
    };
    expect(diffPayload.statusOk).toBe(true);
    expect(diffPayload.headRef).toBeUndefined();
    expect(diffPayload.baseRef).toBe(headSha);
    expect(diffPayload.repositoryKey).toBe(canonicalRepositoryKey(repoDir));

    // G10 + BB-7: WorktreeService.fileDiff exposes baseRef, canonical repositoryKey, worktreeId, afterBlobSha, and afterSnapshotSha (never labeling blob OID as headRef).
    const wt = await ctx.worktrees!.ensure({ projectRoot: repoDir, teamKey: 'team-s5', handle: 'dev' });
    fs.writeFileSync(path.join(wt.path, 'src/app.ts'), 'export const a = 1;\nexport const b = 99;\nexport const c = 3;\n', 'utf8');
    const wtScan = await ctx.worktrees!.scan(wt);
    const wtEntry = wtScan.entries.find((e) => e.path === 'src/app.ts')!;
    const wtDiff = await ctx.worktrees!.fileDiff(wt, wtEntry);
    expect(wtDiff.baseRef).toBe(wt.base);
    expect(wtDiff.repositoryKey).toBe(canonicalRepositoryKey(wt.repoTop));
    expect(wtDiff.headRef).toBeUndefined();
    expect(wtDiff.afterBlobSha).toBe(wtEntry.after);
    expect(wtDiff.afterSnapshotSha).toMatch(/^[a-f0-9]{64}$/);
    expect(wtDiff.worktreeId).toBe(wt.id);

    // Commit the b = 20 state so BC-5 verified git-object reconciliation matches the exact committed blob at annHeadSha.
    runGit(repoDir, ['add', 'src/app.ts']);
    runGit(repoDir, ['commit', '-m', 'commit b=20 for annotation anchor']);
    const annHeadSha = runGit(repoDir, ['rev-parse', 'HEAD']);

    // G1: GET /annotations before any provenance write keeps user_version=4 (zero writes).
    const emptyListRes = await fetch(`${service.url}/api/native-hosts/swarm/annotations?projectId=${encodeURIComponent(project.id)}`, { headers: readHeaders });
    expect(emptyListRes.status).toBe(200);
    expect(await emptyListRes.json()).toMatchObject({ annotations: [], total: 0, provenanceActive: false });
    expect(Number((ctx.nativeHosts!.persistence!.db.rawDb.prepare('PRAGMA user_version').get() as { user_version: number }).user_version)).toBe(4);

    // Invalid query params return 400 INVALID_INPUT.
    expect((await fetch(`${service.url}/api/native-hosts/swarm/annotations?side=bogus`, { headers: readHeaders })).status).toBe(400);
    expect((await fetch(`${service.url}/api/native-hosts/swarm/annotations?limit=201`, { headers: readHeaders })).status).toBe(400);
    expect((await fetch(`${service.url}/api/native-hosts/swarm/annotations?status=not_a_status`, { headers: readHeaders })).status).toBe(400);

    // G3 & G7: POST /annotations accepts snapshotSha + lineAnchorContent, redacts secrets, and validates FKs.
    const badFkRes = await fetch(`${service.url}/api/native-hosts/swarm/annotations`, {
      method: 'POST',
      headers: approvedHeaders,
      body: JSON.stringify({
        projectId: project.id,
        repositoryKey: project.id,
        revisionRef: annHeadSha,
        filePath: 'src/app.ts',
        side: 'after',
        startLine: 1,
        endLine: 1,
        body: 'Missing review',
        reviewId: 'rev_nonexistent',
      }),
    });
    expect(badFkRes.status).toBe(404);

    const snapshotSha = createHash('sha256')
      .update('export const a = 1;\nexport const b = 20;\nexport const c = 3;\n', 'utf8')
      .digest('hex');
    const createdAnnRes = await fetch(`${service.url}/api/native-hosts/swarm/annotations`, {
      method: 'POST',
      headers: approvedHeaders,
      body: JSON.stringify({
        projectId: project.id,
        repositoryKey: project.id,
        revisionRef: annHeadSha,
        snapshotSha,
        filePath: 'src/app.ts',
        side: 'after',
        startLine: 2,
        endLine: 2,
        lineAnchorContent: ['export const b = 20;'],
        body: 'Check token sk-ant-api03-abcdefghijklmnopqrstuvwxyz123456 on line 2.',
      }),
    });
    expect(createdAnnRes.status).toBe(200);
    const createdAnnBody = (await createdAnnRes.json()) as { annotation: { id: string; snapshotSha?: string; lineAnchorSha?: string; body: string; status: string } };
    expect(createdAnnBody.annotation.snapshotSha).toBe(snapshotSha);
    expect(createdAnnBody.annotation.lineAnchorSha).toMatch(/^[a-f0-9]{64}$/);
    expect(createdAnnBody.annotation.body).not.toContain('sk-ant-api03-');
    expect(createdAnnBody.annotation.body).toContain('[redacted api key]');

    // G1: GET /annotations returns full redacted record with filters.
    const listRes = await fetch(
      `${service.url}/api/native-hosts/swarm/annotations?projectId=${encodeURIComponent(project.id)}&repositoryKey=${encodeURIComponent(project.id)}&side=after&status=open,outdated_moved&limit=10`,
      { headers: readHeaders },
    );
    expect(listRes.status).toBe(200);
    const listPayload = (await listRes.json()) as { annotations: Array<{ id: string; lineAnchorSha?: string; body: string }>; total: number };
    expect(listPayload.total).toBe(1);
    expect(listPayload.annotations[0]?.id).toBe(createdAnnBody.annotation.id);
    expect(listPayload.annotations[0]?.lineAnchorSha).toBe(createdAnnBody.annotation.lineAnchorSha);
    expect(listPayload.annotations[0]?.body).not.toContain('sk-ant-api03-');

    // G2: resolve / reopen / reanchor enforce approval guard (403 without) and lifecycle transitions.
    const unapprovedResolve = await fetch(`${service.url}/api/native-hosts/swarm/annotations/${createdAnnBody.annotation.id}/resolve`, {
      method: 'PATCH',
      headers: { cookie, 'content-type': 'application/json' },
      body: '{}',
    });
    expect(unapprovedResolve.status).toBe(403);

    const resolveRes = await fetch(`${service.url}/api/native-hosts/swarm/annotations/${createdAnnBody.annotation.id}/resolve`, {
      method: 'PATCH',
      headers: approvedHeaders,
      body: '{}',
    });
    expect(resolveRes.status).toBe(200);
    expect(((await resolveRes.json()) as { annotation: { status: string } }).annotation.status).toBe('resolved');

    const reopenRes = await fetch(`${service.url}/api/native-hosts/swarm/annotations/${createdAnnBody.annotation.id}/reopen`, {
      method: 'PATCH',
      headers: approvedHeaders,
      body: '{}',
    });
    expect(reopenRes.status).toBe(200);
    expect(((await reopenRes.json()) as { annotation: { status: string } }).annotation.status).toBe('open');

    // Reopen from open -> 409 INVALID_TRANSITION.
    expect((await fetch(`${service.url}/api/native-hosts/swarm/annotations/${createdAnnBody.annotation.id}/reopen`, {
      method: 'PATCH',
      headers: approvedHeaders,
      body: '{}',
    })).status).toBe(409);

    // G6: POST /annotations/reconcile marks modified line outdated_moved without auto-reanchoring; then manual PATCH /reanchor populates provenance.
    const nextContent = 'export const a = 1;\nexport const b = 200;\nexport const c = 3;\n';
    fs.writeFileSync(path.join(repoDir, 'src/app.ts'), nextContent, 'utf8');
    runGit(repoDir, ['add', 'src/app.ts']);
    runGit(repoDir, ['commit', '-m', 'update b to 200']);
    const nextSha = runGit(repoDir, ['rev-parse', 'HEAD']);
    const reconcileRes = await fetch(`${service.url}/api/native-hosts/swarm/annotations/reconcile`, {
      method: 'POST',
      headers: approvedHeaders,
      body: JSON.stringify({
        projectId: project.id,
        repositoryKey: project.id,
        previousRevisionRef: annHeadSha,
        nextRevisionRef: nextSha,
        filePath: 'src/app.ts',
        side: 'after',
        previousSnapshotSha: snapshotSha,
        newContent: nextContent,
        reanchor: true,
      }),
    });
    expect(reconcileRes.status).toBe(200);
    const reconcileBody = (await reconcileRes.json()) as { result: { outdatedMovedCount: number } };
    expect(reconcileBody.result.outdatedMovedCount).toBe(1);

    // BB-5: PATCH /reanchor before explicit provenance activation refuses with 409 CONFLICT (no silent v7 escalation).
    const preActivateReanchorRes = await fetch(`${service.url}/api/native-hosts/swarm/annotations/${createdAnnBody.annotation.id}/reanchor`, {
      method: 'PATCH',
      headers: approvedHeaders,
      body: JSON.stringify({
        revisionRef: nextSha,
        startLine: 2,
        endLine: 2,
        lineAnchorContent: ['export const b = 200;'],
      }),
    });
    expect(preActivateReanchorRes.status).toBe(409);

    // Explicit owner provenance activation unlocks verified re-anchoring seamlessly.
    ctx.nativeHosts!.revisionReviews!.activateProvenanceStorage();

    const reanchorRes = await fetch(`${service.url}/api/native-hosts/swarm/annotations/${createdAnnBody.annotation.id}/reanchor`, {
      method: 'PATCH',
      headers: approvedHeaders,
      body: JSON.stringify({
        revisionRef: nextSha,
        startLine: 2,
        endLine: 2,
        lineAnchorContent: ['export const b = 200;'],
      }),
    });
    expect(reanchorRes.status).toBe(200);
    const reanchored = (await reanchorRes.json()) as { annotation: { status: string; revisionRef: string; provenance?: { originRevisionRef: string; originStartLine: number; reanchoredFromRef: string } } };
    expect(reanchored.annotation.status).toBe('open');
    expect(reanchored.annotation.revisionRef).toBe(nextSha);
    expect(reanchored.annotation.provenance).toMatchObject({
      originRevisionRef: annHeadSha,
      originStartLine: 2,
      reanchoredFromRef: annHeadSha,
    });

    // G8: POST /annotations/:id/route-issue promotes standalone annotation atomically and files on real Issues board.
    const promoteRes = await fetch(`${service.url}/api/native-hosts/swarm/annotations/${createdAnnBody.annotation.id}/route-issue`, {
      method: 'POST',
      headers: approvedHeaders,
      body: JSON.stringify({ title: 'Follow up standalone annotation', severity: 'advisory' }),
    });
    expect(promoteRes.status).toBe(200);
    const promoted = (await promoteRes.json()) as {
      routeResult: { routed: boolean; targetRef: string };
      finding: { id: string; severity: string; status: string };
      annotation: { status: string; routedTarget?: string };
    };
    expect(promoted.routeResult.routed).toBe(true);
    expect(promoted.finding.severity).toBe('advisory');
    expect(promoted.finding.status).toBe('spawned_issue');
    expect(promoted.annotation.status).toBe('routed_issue');
    expect(promoted.annotation.routedTarget).toBe(promoted.routeResult.targetRef);

    // G5: Reviews verdict, finding status, and owner-verified decisions/waivers ALL work with orchestrationV2=off!
    const revRes = await fetch(`${service.url}/api/native-hosts/swarm/reviews`, {
      method: 'POST',
      headers: approvedHeaders,
      body: JSON.stringify({ projectId: project.id, reviewerAgentId: 'agent_owner', targetRef: headSha }),
    });
    expect(revRes.status).toBe(200);
    const { review } = (await revRes.json()) as { review: { id: string } };

    const blockerRes = await fetch(`${service.url}/api/native-hosts/swarm/findings`, {
      method: 'POST',
      headers: approvedHeaders,
      body: JSON.stringify({
        reviewId: review.id,
        severity: 'blocking_defect',
        criterionRef: 'AC-G5',
        summary: 'Blocking issue under orchestrationV2=off',
        evidence: 'Missing check',
      }),
    });
    expect(blockerRes.status).toBe(200);
    const { finding: blocker } = (await blockerRes.json()) as { finding: { id: string } };

    // Approving while blocking_defect is open -> 409 BLOCKING_DEFECT_OPEN.
    expect((await fetch(`${service.url}/api/native-hosts/swarm/reviews/${review.id}/verdict`, {
      method: 'PATCH',
      headers: approvedHeaders,
      body: JSON.stringify({ verdict: 'approved' }),
    })).status).toBe(409);

    // Downgrading unwaived blocking_defect to spawned_issue -> 409 INVALID_TRANSITION.
    expect((await fetch(`${service.url}/api/native-hosts/swarm/findings/${blocker.id}/status`, {
      method: 'PATCH',
      headers: approvedHeaders,
      body: JSON.stringify({ status: 'spawned_issue' }),
    })).status).toBe(409);

    // Owner-verified waiver via POST /decisions succeeds with orchestrationV2=off!
    const waiveRes = await fetch(`${service.url}/api/native-hosts/swarm/decisions`, {
      method: 'POST',
      headers: approvedHeaders,
      body: JSON.stringify({
        projectId: project.id,
        scope: 'artifact',
        targetIds: [review.id],
        revisionRef: headSha,
        decisionText: 'Owner waives blocker with follow-up',
        waivedFindingIds: [blocker.id],
      }),
    });
    expect(waiveRes.status).toBe(200);
    const waivedDecision = (await waiveRes.json()) as { decision: { id: string }; updatedFindingIds: string[] };
    expect(waivedDecision.updatedFindingIds).toEqual([blocker.id]);

    // G1: GET /swarm/state includes recent decisions even when orchestrationV2=off!
    const stateRes = await fetch(`${service.url}/api/native-hosts/swarm/state`, { headers: readHeaders });
    expect(stateRes.status).toBe(200);
    const swarmState = (await stateRes.json()) as { orchestrationEnabled: boolean; decisions: Array<{ id: string }> };
    expect(swarmState.orchestrationEnabled).toBe(false);
    expect(swarmState.decisions.some((d) => d.id === waivedDecision.decision.id)).toBe(true);

    // Revoking waiver restores blocking state, then marking fixed allows approval!
    const revokeRes = await fetch(`${service.url}/api/native-hosts/swarm/decisions/${waivedDecision.decision.id}/revoke`, {
      method: 'POST',
      headers: approvedHeaders,
      body: JSON.stringify({ reason: 'Decided to fix directly instead of waiving.' }),
    });
    expect(revokeRes.status).toBe(200);

    const fixRes = await fetch(`${service.url}/api/native-hosts/swarm/findings/${blocker.id}/status`, {
      method: 'PATCH',
      headers: approvedHeaders,
      body: JSON.stringify({ status: 'fixed' }),
    });
    expect(fixRes.status).toBe(200);

    const approveRes = await fetch(`${service.url}/api/native-hosts/swarm/reviews/${review.id}/verdict`, {
      method: 'PATCH',
      headers: approvedHeaders,
      body: JSON.stringify({ verdict: 'approved' }),
    });
    expect(approveRes.status).toBe(200);
    expect(((await approveRes.json()) as { review: { verdict: string } }).review.verdict).toBe('approved');
  }, 60_000);

  it('Stage 5 G6 + Orion §30 P3: reconciles with worktreePoolUse=false, isolates by repositoryKey, splits base vs after sides, and counts marker refusals separately from directFallbacks', async () => {
    const baseDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lattice-s5-g6-p3-'));
    cleanups.push(() => { fs.rmSync(baseDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }); });
    const dataDir = path.join(baseDir, 'data');
    const wtRoot = path.join(baseDir, 'worktrees');
    const repoA = path.join(baseDir, 'repo-a');
    const repoB = path.join(baseDir, 'repo-b');
    const initial = ['const h = 1;', 'const target = 2;', 'const tail = 3;'];
    initTempGitRepo(repoA, { 'src/shared.ts': `${initial.join('\n')}\n` });
    initTempGitRepo(repoB, { 'src/shared.ts': `${initial.join('\n')}\n` });

    const port = await freePort();
    const config = loadConfig({ port, dataDir, roots: [baseDir], teams: { worktreeRoot: wtRoot } });
    let ctx!: AppContext;
    const service = await startServer({
      config,
      seedReal: false,
      discoverVault: false,
      nativeHostFlags: { worktreePool: true },
      worktreePoolUse: false,
      contextFactory: (cfg, opts) => {
        ctx = createContext(cfg, opts);
        return ctx;
      },
    });
    cleanups.push(() => service.stop());

    const key = readPageKey(dataDir)!;
    const headers = { cookie: `${pageCookieName(port)}=${key}`, origin: service.url, 'content-type': 'application/json' };
    const projA = (await (await fetch(`${service.url}/api/projects`, {
      method: 'POST', headers, body: JSON.stringify({ name: 'Repo A', kind: 'code', description: '', rootPath: repoA, tags: [] }),
    })).json()) as { id: string };
    const projB = (await (await fetch(`${service.url}/api/projects`, {
      method: 'POST', headers, body: JSON.stringify({ name: 'Repo B', kind: 'code', description: '', rootPath: repoB, tags: [] }),
    })).json()) as { id: string };

    const wtA = await ctx.worktrees!.ensure({ projectRoot: repoA, teamKey: 'team-a', handle: 'agent-a' });
    const reviews = ctx.nativeHosts!.revisionReviews!;

    // Seed: Repo A base annotation + Repo A after annotation (anchored to agent's local edit) + Repo B annotation on SAME prevBase ref!
    reviews.activateProvenanceStorage();
    const agentLocalLines = ['// agent local banner', 'const h = 1;', 'const target = 2;', 'const tail = 3;', '// agent local footer'];
    const agentLocalContent = `${agentLocalLines.join('\n')}\n`;
    fs.writeFileSync(path.join(wtA.path, 'src/shared.ts'), agentLocalContent, 'utf8');
    const agentLocalSnap = createHash('sha256').update(agentLocalContent, 'utf8').digest('hex');

    const annABase = reviews.createAnnotation({
      projectId: projA.id,
      repositoryKey: projA.id,
      revisionRef: wtA.base,
      filePath: 'src/shared.ts',
      side: 'base',
      startLine: 3,
      endLine: 3,
      lineAnchorContent: ['const tail = 3;'],
      body: 'Repo A base tail comment.',
      authorKind: 'human',
      authorId: 'owner',
    });
    const annAAfter = reviews.createAnnotation({
      projectId: projA.id,
      repositoryKey: projA.id,
      revisionRef: wtA.base,
      snapshotSha: agentLocalSnap,
      worktreeId: wtA.id,
      filePath: 'src/shared.ts',
      side: 'after',
      startLine: 5,
      endLine: 5,
      lineAnchorContent: ['// agent local footer'],
      body: 'Repo A after comment on agent local footer.',
      authorKind: 'human',
      authorId: 'owner',
    });
    const annB = reviews.createAnnotation({
      projectId: projB.id,
      repositoryKey: projB.id,
      revisionRef: wtA.base,
      filePath: 'src/shared.ts',
      side: 'base',
      startLine: 3,
      endLine: 3,
      lineAnchorContent: ['const tail = 3;'],
      body: 'Repo B annotation must stay untouched when Repo A moves.',
      authorKind: 'human',
      authorId: 'owner',
    });

    // Advance Repo A project file by inserting 2 lines at top (cleanly merges with agent's local footer edit on refresh).
    fs.writeFileSync(
      path.join(repoA, 'src/shared.ts'),
      ['// upstream 1', '// upstream 2', ...initial].join('\n') + '\n',
      'utf8',
    );
    const refreshed = await ctx.worktrees!.refresh(wtA, 'agent-a');
    expect(refreshed.base).not.toBe(wtA.base);

    // 1. Even with worktreePoolUse=false, Repo A base annotation re-anchored from line 3 -> line 5!
    const aBaseAfter = reviews.getAnnotation(annABase.id)!;
    expect(aBaseAfter.status).toBe('open');
    expect(aBaseAfter.revisionRef).toBe(refreshed.base);
    expect(aBaseAfter.startLine).toBe(5);
    expect(aBaseAfter.endLine).toBe(5);
    expect(aBaseAfter.provenance?.originStartLine).toBe(3);

    // 2. Repo A after annotation verified against post-refresh working file (kept open, NOT mis-shifted by base-only diff).
    const aAfterNow = reviews.getAnnotation(annAAfter.id)!;
    expect(aAfterNow.status).toBe('open');
    expect(aAfterNow.revisionRef).toBe(refreshed.base);

    // 3. Repo B annotation was NEVER touched by Repo A's revision move!
    const bAfter = reviews.getAnnotation(annB.id)!;
    expect(bAfter.status).toBe('open');
    expect(bAfter.revisionRef).toBe(wtA.base);
    expect(bAfter.startLine).toBe(3);
    expect(bAfter.provenance).toBeUndefined();

    // 4. Orion §30 P3: verify claimPreparedForService marker refusal increments failClosedRefusals and leaves directFallbacks === 0.
    const portP3 = await freePort();
    const p3DataDir = path.join(baseDir, 'data-p3');
    const p3WtRoot = path.join(baseDir, 'worktrees-p3');
    let ctxP3!: AppContext;
    const srvP3 = await startServer({
      config: loadConfig({ port: portP3, dataDir: p3DataDir, roots: [baseDir], teams: { worktreeRoot: p3WtRoot } }),
      seedReal: false,
      discoverVault: false,
      nativeHostFlags: { worktreePool: true },
      worktreePoolUse: true,
      contextFactory: (cfg, opts) => {
        ctxP3 = createContext(cfg, opts);
        return ctxP3;
      },
    });
    cleanups.push(() => srvP3.stop());
    const keyP3 = readPageKey(p3DataDir)!;
    const projP3Res = await fetch(`${srvP3.url}/api/projects`, {
      method: 'POST',
      headers: { cookie: `${pageCookieName(portP3)}=${keyP3}`, origin: srvP3.url, 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'Repo P3', kind: 'code', description: '', rootPath: repoB, tags: [] }),
    });
    expect(projP3Res.status).toBe(201);
    await ctxP3.worktreePoolCoordinator!.waitForPendingWarms();
    const preparedP3 = ctxP3.nativeHosts!.worktreePool!.status().entries.find((e) => e.poolState === 'prepared')!;
    expect(preparedP3).toBeDefined();
    fs.writeFileSync(`${preparedP3.worktreePath}.unresolved.json`, JSON.stringify({ at: new Date().toISOString(), path: preparedP3.worktreePath, reason: 'Synthetic Orion §30 P3 marker' }), 'utf8');
    await expect(ctxP3.worktrees!.ensure({ projectRoot: repoB, teamKey: 'team-p3', handle: 'blocked' })).rejects.toThrow(/unresolved/i);
    const statusP3 = ctxP3.worktreePoolCoordinator!.getRuntimeStatus();
    expect(statusP3.failClosedRefusals).toBe(1);
    expect(statusP3.directFallbacks).toBe(0);
  }, 60_000);
});
