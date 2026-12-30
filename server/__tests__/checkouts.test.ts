import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { beforeAll, describe, expect, it } from 'vitest';
import type { AgentSummary, Project } from '../../shared/types.js';
import { removalBlockers, type Checkout, type CheckoutInventory } from '../../shared/checkouts.js';
import { CheckoutService, sessionWrites, type CheckoutDeps } from '../system/checkouts.js';
import { snapshotReporter } from '../system/snapshots.js';
import { NotificationCenter } from '../notifications/center.js';
import { WorktreeService } from '../orchestration/worktrees.js';
import { PAGE_ONLY } from '../app.js';
import { call, NO_PAGE_KEY, testApp, tmpDir } from './helpers.js';

/**
 * Housekeeping (upgrade plan 1.6, 2026-11-10): the checkout inventory, the two-writers warning and the removal of a
 * worktree that holds nothing. Everything here is a repository, a folder, a junction and a session record the test made
 * in its own TEMP: no real worktree, branch or backup is read or touched, and every git call has a time limit.
 */
const git = (cwd: string, ...args: string[]) => execFileSync('git', ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@localhost', '-c', 'commit.gpgsign=false', '-c', 'core.autocrlf=false', ...args], { cwd, encoding: 'utf8', windowsHide: true, timeout: 30_000, env: { ...process.env, GIT_TERMINAL_PROMPT: '0' } }).trim();
const write = (file: string, text: string) => { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, text); };
const key = (p: string) => path.resolve(p).toLowerCase();

interface Stage { root: string; repo: string; project: Project; dataDir: string; modules: string; teamRoot: string; worktrees: WorktreeService; paths: Record<string, string>; teamPath: string; teamKept: string }

/** A repository with one worktree of each kind the inventory has to tell apart. */
async function makeStage(): Promise<Stage> {
  const root = tmpDir('aos-checkouts-'), repo = path.join(root, 'project'), modules = path.join(root, 'shared-node_modules'), teamRoot = path.join(root, 'team-worktrees');
  fs.mkdirSync(repo, { recursive: true });
  git(repo, 'init', '-q', '-b', 'main');
  write(path.join(repo, '.gitignore'), 'node_modules/\ndist/\n.claude/\n');
  write(path.join(repo, 'a.txt'), 'one\n');
  git(repo, 'add', '.');
  git(repo, 'commit', '-q', '-m', 'first');
  // what a node_modules junction points at: it must still be whole after a removal
  write(path.join(modules, 'pkg', 'index.js'), 'module.exports = 1;\n');
  const at = (name: string) => path.join(repo, '.claude', 'worktrees', name);
  const add = (name: string, branch: string) => { git(repo, 'worktree', 'add', '-q', '-b', branch, at(name)); return at(name); };
  const paths: Record<string, string> = {};
  // clean, with a commit that main has since taken in, and a node_modules junction
  paths.merged = add('merged', 'feature/merged');
  write(path.join(paths.merged, 'b.txt'), 'two\n');
  git(paths.merged, 'add', '.'); git(paths.merged, 'commit', '-q', '-m', 'second');
  git(repo, 'merge', '-q', '--ff-only', 'feature/merged');
  fs.symlinkSync(modules, path.join(paths.merged, 'node_modules'), 'junction');
  // a changed tracked file
  paths.dirty = add('dirty', 'feature/dirty');
  write(path.join(paths.dirty, 'a.txt'), 'one, changed\n');
  // a commit no other branch has
  paths.unmerged = add('unmerged', 'feature/unmerged');
  write(path.join(paths.unmerged, 'c.txt'), 'three\n');
  git(paths.unmerged, 'add', '.'); git(paths.unmerged, 'commit', '-q', '-m', 'third, unmerged');
  // a commit main does not have, but another branch does
  paths.shared = add('shared', 'feature/shared');
  write(path.join(paths.shared, 'd.txt'), 'four\n');
  git(paths.shared, 'add', '.'); git(paths.shared, 'commit', '-q', '-m', 'fourth, on two branches');
  git(repo, 'branch', 'feature/also-has-it', 'feature/shared');
  // clean and merged, with a session in it
  paths.occupied = add('occupied', 'feature/occupied');
  // clean and merged, but holding a real folder git ignores
  paths.built = add('built', 'feature/built');
  write(path.join(paths.built, 'dist', 'out.js'), 'built\n');
  // a folder git does not list, in the folder worktrees are made in
  write(path.join(at('leftover'), 'notes.txt'), 'left behind\n');
  fs.symlinkSync(modules, path.join(at('leftover'), 'node_modules'), 'junction');
  // two team worktrees, as the app itself makes them: one whose team is gone, one whose team still lists it
  const worktrees = new WorktreeService({ root: teamRoot });
  const gone = await worktrees.ensure({ projectRoot: repo, teamKey: 'team-deleted', handle: 'builder' });
  const kept = await worktrees.ensure({ projectRoot: repo, teamKey: 'team-alive', handle: 'reviewer' });
  const now = new Date().toISOString();
  const project: Project = { id: 'proj_checkouts', name: 'Checkout fixture', kind: 'code', description: '', rootPath: repo, tags: [], archived: false, createdAt: now, updatedAt: now };
  return { root, repo, project, dataDir: path.join(root, 'data'), modules, teamRoot, worktrees, paths, teamPath: gone.path, teamKept: kept.path };
}

const session = (id: string, cwd: string, extra: Partial<AgentSummary> = {}): AgentSummary => ({ key: `claude:${id}`, provider: 'claude', sessionId: id, title: `Session ${id}`, cwd, origin: 'claude-cli', state: 'idle', stateSource: 'claude-cli', send: [], canOpenTerminal: false, permissionMode: 'acceptEdits', lastActivityAt: new Date().toISOString(), ...extra });

function service(stage: Stage, agents: () => AgentSummary[], records: unknown[] = [], poolEntries?: CheckoutDeps['poolEntries'], retireClaim?: CheckoutDeps['retireClaim']) {
  return new CheckoutService({
    projects: () => [stage.project],
    agents: async () => agents(), poolEntries, retireClaim,
    teams: () => [{ path: stage.teamKept, teamId: 't'.repeat(32), team: 'Alive team', handle: 'reviewer', archived: false }],
    teamFolders: (top, common) => stage.worktrees.repoFolders(top, common),
    dataDir: stage.dataDir,
    record: (event) => { records.push(event); },
  });
}
const find = (inv: CheckoutInventory, dir: string): Checkout => { const c = inv.projects[0]!.checkouts.find((x) => key(x.path) === key(dir)); if (!c) throw new Error(`no checkout at ${dir}`); return c; };
const listed = (stage: Stage) => git(stage.repo, 'worktree', 'list', '--porcelain').split('\n').filter((l) => l.startsWith('worktree ')).map((l) => key(l.slice(9)));
const refusal = async (p: Promise<unknown>) => p.then(() => { throw new Error('it was not refused'); }, (e: Error & { code?: string; issues?: string[] }) => e);
/**
 * A removal's answer once git was read. Each removal reads the repository again, and one reading has 5 s, each git call
 * of it 2.5 s (lib/evidence.ts, evidence-worker.ts). On a PC that stands still for about that long (a full check of
 * 2026-12-02: none of twelve test workers started or finished a test for 4.2 s, and a removal here answered
 * EVIDENCE_UNAVAILABLE) the service removes nothing and says the reading did not finish, as it should, and a person asks
 * again. So does this, four times at most; what these tests are about is the answer after a reading. The words are
 * evidence.ts's and git.ts's own: an unread worktree reaches a removal inside a reason ("Git could not be asked about it
 * (…)"), not as the code.
 */
const NOT_READ = /Repository (Git )?observation (deadline exceeded|timed out)/;
const answered = async <T>(ask: () => Promise<T>): Promise<T> => {
  for (let asked = 1; ; asked++) {
    try { return await ask(); }
    catch (error) { const e = error as Error & { code?: string; issues?: string[] }; if (asked >= 4 || !(e.code === 'EVIDENCE_UNAVAILABLE' || NOT_READ.test([e.message, ...(e.issues ?? [])].join(' ')))) throw error; }
  }
};

describe('the checkout inventory', () => {
  let stage: Stage, agents: AgentSummary[] = [];
  beforeAll(async () => { stage = await makeStage(); }, 120_000);

  it('lists the main checkout and every worktree with its branch, changes, last commit and last write, how it stands against the default branch, and why it cannot be removed', async () => {
    agents = [session('occupant', stage.paths.occupied!)];
    const inv = await service(stage, () => agents).inventory();
    expect(inv.projects).toHaveLength(1);
    const p = inv.projects[0]!;
    expect(p).toMatchObject({ projectId: 'proj_checkouts', name: 'Checkout fixture', defaultBranch: 'main', checkedAt: expect.any(String) });
    expect(p.error).toBeUndefined();
    expect(p.checkouts).toHaveLength(9);

    const main = find(inv, stage.repo);
    expect(main).toMatchObject({ main: true, branch: 'main', dirty: 0, blockers: ['It is the project\'s main checkout.'], lastCommit: { subject: 'second', hash: expect.stringMatching(/^[0-9a-f]{7}$/) } });
    expect(main.ahead).toBeUndefined();

    // clean and merged, its node_modules a link: nothing stands against removing it
    const merged = find(inv, stage.paths.merged!);
    expect(merged).toMatchObject({ main: false, branch: 'feature/merged', dirty: 0, ahead: 0, own: 0, ignored: [{ path: 'node_modules', link: true }], sessions: [], writers: 0, blockers: [] });
    expect(merged.head).toMatch(/^[0-9a-f]{40}$/);
    expect(Date.now() - Date.parse(merged.lastWriteAt!)).toBeLessThan(10 * 60_000);
    expect(merged.team).toBeUndefined();

    const dirty = find(inv, stage.paths.dirty!);
    expect(dirty).toMatchObject({ dirty: 1, ahead: 0 });
    expect(dirty.blockers).toEqual(['1 file in it is changed or not committed.']);

    const unmerged = find(inv, stage.paths.unmerged!);
    expect(unmerged).toMatchObject({ dirty: 0, ahead: 1, own: 1, lastCommit: { subject: 'third, unmerged' } });
    expect(unmerged.blockers).toEqual(['Its branch has 1 commit that no other branch has.']);

    // not in main, but another branch holds the same commit: removing the folder loses nothing
    expect(find(inv, stage.paths.shared!)).toMatchObject({ dirty: 0, ahead: 1, own: 0, blockers: [] });

    const occupied = find(inv, stage.paths.occupied!);
    expect(occupied.sessions).toEqual([expect.objectContaining({ key: 'claude:occupant', title: 'Session occupant', runs: 'observed', state: 'idle', live: true, writes: 'yes' })]);
    expect(occupied).toMatchObject({ dirty: 0, ahead: 0, own: 0, writers: 1 });
    expect(occupied.blockers).toEqual(['Session occupant has it as its working folder.']);

    // a real folder git ignores would be deleted with the worktree, so it counts as content
    const built = find(inv, stage.paths.built!);
    expect(built.ignored).toEqual([{ path: 'dist', link: false }]);
    expect(built.blockers).toEqual(['It holds files git ignores (dist); git would delete them with it.']);
  }, 120_000);

  it('tells a team\'s worktree from the others, and whether its team still exists', async () => {
    const inv = await service(stage, () => []).inventory();
    const gone = find(inv, stage.teamPath), kept = find(inv, stage.teamKept);
    // its branch is the snapshot of the project it started from: one commit of its own, none of a teammate's
    expect(gone).toMatchObject({ branch: expect.stringMatching(/^agentic-os\/[0-9a-f]{8}\/builder$/), dirty: 0, own: 1, team: { exists: false, startingSnapshot: true }, blockers: [] });
    expect(kept).toMatchObject({ team: { exists: true, teamId: 't'.repeat(32), name: 'Alive team', handle: 'reviewer', archived: false, startingSnapshot: true } });
    expect(kept.blockers).toEqual(['It is @reviewer\'s worktree in the team "Alive team"; it stays while the team exists.']);
    // a teammate's commit in it is work: then the one commit of the snapshot is no longer all there is
    expect(removalBlockers({ ...gone, own: 2, team: { exists: false, startingSnapshot: false } })).toEqual([expect.stringMatching(/2 commits that no other branch has/)]);
  }, 60_000);

  it('recognizes the original snapshot after refresh but keeps an independent empty commit and a mismatched record', async () => {
    const wt = await stage.worktrees.ensure({ projectRoot: stage.repo, teamKey: 'pool:old', handle: 'p-0123456789ab' });
    const target = await stage.worktrees.locate({ projectRoot: stage.repo, teamKey: 'adopted', handle: 'builder' });
    const avail = await stage.worktrees.available(stage.repo);
    if (!target || !avail.ok) throw new Error('Fixture checkout missing');
    const adopted = await stage.worktrees.adoptPrepared(wt, { avail, dir: target.path, branch: target.branch });
    const next = await stage.worktrees.refresh(adopted, 'builder');
    expect(next.worktree.base).not.toBe(wt.base);
    const inspect = async () => find(await service(stage, () => []).inventory(), adopted.path);
    const original = await inspect();
    expect(original).toMatchObject({ head: wt.base, team: { exists: false, startingSnapshot: true }, blockers: [] });
    const file = `${adopted.path}.json`, record = fs.readFileSync(file, 'utf8');
    fs.writeFileSync(file, JSON.stringify({ ...JSON.parse(record), branch: 'agentic-os/different' }));
    expect((await inspect()).blockers).toContain('Its branch has 1 commit that no other branch has.');
    fs.writeFileSync(file, record);
    git(adopted.path, 'commit', '--allow-empty', '-m', 'independent');
    const changed = await inspect();
    expect(changed.team?.startingSnapshot).toBe(false);
    expect(changed.blockers.join(' ')).toContain('no other branch has');
    await expect(service(stage, () => []).remove({ projectId: stage.project.id, path: adopted.path, head: changed.head! })).rejects.toMatchObject({ code: 'CONFLICT' });
    expect(fs.existsSync(adopted.path)).toBe(true);
    // This suite shares its repository. Retire only this extra fixture and leave its independent commit on the branch.
    git(stage.repo, 'worktree', 'remove', adopted.path);
    expect(git(stage.repo, 'rev-parse', adopted.branch)).toBe(changed.head);
  }, 90_000);

  it('refuses removal if the reservation changes owners before Git runs', async () => {
    const branch = stage.worktrees.describe(stage.teamPath)!.branch;
    const head = git(stage.teamPath, 'rev-parse', 'HEAD');
    let reads = 0;
    const svc = service(stage, () => [], [], () => [
      { id: 'changing', worktreePath: stage.teamPath, poolState: 'claimed', branch, ownerSessionId: 'session-' + ++reads },
    ]);
    await expect(answered(() => svc.remove({ projectId: stage.project.id, path: stage.teamPath, head }))).rejects.toMatchObject({ code: 'CONFLICT' });
    expect(fs.existsSync(stage.teamPath)).toBe(true);
  }, 60_000);

  it('shows the recorded branch for recovery when Git no longer lists the folder', async () => {
    const missing = { worktreePath: stage.teamPath + '-gone', branch: 'agentic-os/saved' };
    const svc = service(stage, () => [], [], () => [{ ...missing, poolState: 'dirty' }]);
    expect((await svc.inventory()).recoveries).toEqual([{ path: missing.worktreePath, branch: missing.branch }]);
  }, 60_000);

  it('checks the pool by path even after listing and keeps claimed team and orphan rules', async () => {
    const worktreePath = stage.teamPath.toUpperCase();
    let poolState = 'archived';
    const svc = service(stage, () => [], [], () => [
      { worktreePath, poolState },
      { worktreePath: stage.teamKept, poolState: 'claimed', ownerSessionId: 'owner' },
    ]);
    const first = await svc.inventory();
    const orphan = find(first, stage.teamPath);
    expect(orphan.team?.exists).toBe(false);
    expect(orphan.blockers).toEqual([]);
    poolState = 'prepared';
    const inv = await svc.inventory(), spare = find(inv, stage.teamPath);
    expect(spare.pool).toBe('spare');
    expect(spare.team).toBeUndefined();
    expect(spare.blockers[0]).toContain('keeping this working copy');
    const claimed = find(inv, stage.teamKept);
    expect(claimed.pool).toBeUndefined();
    expect(claimed.team?.exists).toBe(true);
    expect(claimed.blockers[0]).toContain('Alive team');
    const remove = (c: Checkout) => refusal(answered(() => svc.remove({ projectId: 'proj_checkouts', path: c.path, head: c.head! })));
    expect((await remove(orphan)).message).toContain('keeping this working copy');
    expect((await remove(claimed)).message).toContain('Alive team');
    for (poolState of ['preparing', 'refreshing', 'broken', 'dirty', 'integrating', 'claimed']) {
      const reserved = find(await svc.inventory(), stage.teamPath);
      expect(reserved.pool).toBe('held');
      expect(Boolean(reserved.recovery)).toBe(['broken', 'dirty'].includes(poolState));
      expect(reserved.blockers).not.toHaveLength(0);
    }
    expect(fs.existsSync(stage.teamPath)).toBe(true);
  }, 90_000);

  it('lists the folders git no longer knows, in the folders worktrees are made in, without entering a link', async () => {
    const inv = await service(stage, () => []).inventory();
    const leftover = path.join(stage.repo, '.claude', 'worktrees', 'leftover');
    // it holds a file, so it is listed and nothing more
    expect(inv.projects[0]!.leftovers).toEqual([{ path: leftover, root: path.join(stage.repo, '.claude', 'worktrees'), entries: 2, links: ['node_modules'], removable: false, lastWriteAt: expect.any(String) }]);
    // a folder left in the app's own team-worktree folder of this repository is found as well; an empty one could go
    const teamFolder = path.dirname(stage.teamPath), stray = path.join(teamFolder, 'deadbeef-stray');
    fs.mkdirSync(stray);
    try {
      const again = await service(stage, () => []).inventory();
      expect(again.projects[0]!.leftovers.map((l) => [l.path, l.entries, l.removable]).sort()).toEqual([[leftover, 2, false], [stray, 0, true]].sort());
    } finally { fs.rmdirSync(stray); }
  }, 60_000);

  it('answers from the last reading and reads the sessions new each time; a session that ended, and the app\'s own summary run, are not in a checkout', async () => {
    let current: AgentSummary[] = [];
    const svc = service(stage, () => current);
    const first = await svc.inventory();
    expect(find(first, stage.paths.occupied!).sessions).toEqual([]);
    // dirtied behind the service's back: the kept reading still says clean, a fresh one says what is there now
    write(path.join(stage.paths.occupied!, 'new.txt'), 'x\n');
    current = [session('late', stage.paths.occupied!, { state: 'working' }), session('over', stage.paths.occupied!, { state: 'ended' }), session('summary', path.join(stage.dataDir, 'agents', 'summary'))];
    const second = await svc.inventory();
    expect(second.projects[0]!.checkedAt).toBe(first.projects[0]!.checkedAt);
    expect(find(second, stage.paths.occupied!)).toMatchObject({ dirty: 0, writers: 1, endedMore: 0 });
    expect(find(second, stage.paths.occupied!).sessions.map((s) => [s.key, s.state])).toEqual([['claude:late', 'working'], ['claude:over', 'ended']]);
    expect(find(second, stage.paths.occupied!).blockers).toEqual(['Session late has it as its working folder.']);
    const fresh = await svc.inventory({ fresh: true });
    expect(find(fresh, stage.paths.occupied!).dirty).toBe(1);
    fs.rmSync(path.join(stage.paths.occupied!, 'new.txt'));
  }, 60_000);

  it('a project that is no repository has no checkouts, and a folder that cannot be asked says why instead of guessing', async () => {
    const plain = tmpDir('aos-plain-'), now = new Date().toISOString();
    const svc = new CheckoutService({ projects: () => [{ id: 'proj_plain', name: 'Plain', kind: 'non-code', description: '', rootPath: plain, tags: [], archived: false, createdAt: now, updatedAt: now }], agents: async () => [] });
    expect((await svc.inventory()).projects).toEqual([]);
    // facts git did not give are never assumed: such a checkout is not offered for removal
    expect(removalBlockers({ main: false, unchecked: 'Repository Git observation timed out', sessions: [], head: 'a'.repeat(40) })).toEqual(['Git could not be asked about it (Repository Git observation timed out).']);
    expect(removalBlockers({ main: false, sessions: [], head: 'a'.repeat(40), dirty: 0, ignored: [] })).toEqual(['Whether its branch is merged is not known.']);
    expect(removalBlockers({ main: false, sessions: [], head: 'a'.repeat(40), dirty: 0, ignored: [], ahead: 0, own: 0, locked: 'in use by a build' })).toEqual(['Git has it locked (in use by a build).']);
    expect(removalBlockers({ main: false, sessions: [], head: 'a'.repeat(40), missing: true, ahead: 0, own: 0 })).toEqual(['Its folder is gone; git still lists it (git worktree prune clears the entry).']);
  }, 60_000);

  // ---------------------------------------------------------------- two writers

  it('says which sessions can write: an app-run conversation by its role, an observed one by what it last ran with', () => {
    expect(sessionWrites({ provider: 'claude', managedPolicy: { version: 1, policy: 'workspace' } })).toBe('yes');
    expect(sessionWrites({ provider: 'claude', managedPolicy: { version: 1, policy: 'review' } })).toBe('no');
    expect(sessionWrites({ provider: 'codex', sandbox: 'read-only' })).toBe('no');
    expect(sessionWrites({ provider: 'codex', sandbox: 'workspace-write' })).toBe('yes');
    expect(sessionWrites({ provider: 'claude', permissionMode: 'plan' })).toBe('no');
    expect(sessionWrites({ provider: 'claude', permissionMode: 'acceptEdits' })).toBe('yes');
    expect(sessionWrites({ provider: 'claude' })).toBe('unknown');
  });

  it('two live sessions that can write in one checkout are in the inventory; one that only reads, one that ended and an app-run conversation between turns do not make two', async () => {
    let current: AgentSummary[] = [];
    const svc = service(stage, () => current), dir = stage.paths.occupied!;
    const managed = (id: string, state: AgentSummary['state'], policy: 'review' | 'workspace') => session(id, dir, { key: `claude:${id}`, origin: 'agentic-os', managedId: id, managedPolicy: { version: 1, policy }, state, permissionMode: undefined });
    // one writer beside a reader, an ended session and two app-run conversations that wait for their turn
    current = [session('a', dir), session('reader', dir, { permissionMode: 'plan' }), session('gone', dir, { state: 'ended' }), managed('waiting-1', 'ended', 'workspace'), managed('waiting-2', 'ended', 'workspace')];
    let inv = await svc.inventory();
    expect(inv.shared).toEqual([]);
    expect(find(inv, dir).writers).toBe(1);
    // an app-run conversation that is not archived is open in it: it shows as waiting, and keeps the worktree
    expect(find(inv, dir).sessions.find((s) => s.key === 'claude:waiting-1')).toMatchObject({ runs: 'app-run', state: 'idle', writes: 'yes' });
    expect(find(inv, dir).blockers).toEqual([expect.stringMatching(/^Session [a-z0-9-]+, Session [a-z0-9-]+, Session [a-z0-9-]+ and 1 more have it as their working folder\.$/)]);
    // a second observed writer in a subfolder of the same checkout, and an app-run turn that writes
    fs.mkdirSync(path.join(dir, 'sub'), { recursive: true });
    current = [session('a', dir), session('b', path.join(dir, 'sub'), { state: 'working' }), managed('turn', 'working', 'workspace'), managed('reviewing', 'working', 'review')];
    inv = await svc.inventory();
    expect(inv.shared).toHaveLength(1);
    expect(inv.shared[0]).toMatchObject({ path: dir, projectId: 'proj_checkouts', projectName: 'Checkout fixture' });
    expect(inv.shared[0]!.sessions.map((s) => s.key).sort()).toEqual(['claude:a', 'claude:b', 'claude:turn']);
    expect(find(inv, dir).writers).toBe(3);
    // writers in different checkouts of one repository are not two in one
    current = [session('a', dir), session('b', stage.paths.dirty!)];
    expect((await svc.inventory()).shared).toEqual([]);
    fs.rmdirSync(path.join(dir, 'sub'));
  }, 60_000);

  it('the app raises it once: not again while the same sessions stay, once more when another joins, and not when one leaves or returns', async () => {
    let current: AgentSummary[] = [];
    const svc = service(stage, () => current), dir = stage.paths.occupied!;
    const center = new NotificationCenter(path.join(tmpDir('aos-notices-'), 'data'), { sharedCheckouts: () => svc.notices() });
    const titles = () => center.pending().items.map((n) => `${n.kind}: ${n.title}`);
    // the first check only learns what is listed, as for every Needs-you source
    await center.check(true);
    expect(titles()).toEqual([]);
    current = [session('a', dir), session('b', dir)];
    await center.check(true);
    expect(titles()).toEqual(['needs: Two agents can write in occupied']);
    const notice = center.pending().items[0]!;
    expect(notice.body).toMatch(/^Session a, Session b have .+occupied as their working folder and can change files there\. Nothing was stopped\. System, Checkouts shows who is where\.$/);
    expect(notice.target).toEqual({ kind: 'app' });
    for (let i = 0; i < 3; i++) await center.check(true);
    expect(titles()).toHaveLength(1);
    current = [session('a', dir), session('b', dir), session('c', dir)];
    await center.check(true);
    expect(titles()).toEqual(['needs: Two agents can write in occupied', 'needs: 3 agents can write in occupied']);
    // one leaves, the pair is alone again, the third returns: none of that is news
    current = [session('a', dir), session('b', dir)];
    await center.check(true);
    current = [session('a', dir)];
    await center.check(true);
    current = [session('a', dir), session('b', dir), session('c', dir)];
    await center.check(true);
    expect(titles()).toHaveLength(2);
    // turned off with the Needs-you switch like the rest
    center.update({ needs: false });
    current = [session('a', dir), session('d', dir)];
    await center.check(true);
    expect(titles()).toHaveLength(2);
  }, 60_000);

  // ---------------------------------------------------------------- removing

  it('refuses every worktree that is not safe to remove, saying why, and leaves each exactly as it was', async () => {
    const records: unknown[] = [];
    const svc = service(stage, () => [session('occupant', stage.paths.occupied!)], records);
    const inv = await svc.inventory({ fresh: true });
    const before = listed(stage);
    const ask = (dir: string, head = find(inv, dir).head!) => refusal(answered(() => svc.remove({ projectId: 'proj_checkouts', path: dir, head })));
    const cases: Array<[string, RegExp]> = [
      [stage.repo, /^Not removed\. It is the project's main checkout\.$/],
      [stage.paths.dirty!, /^Not removed\. 1 file in it is changed or not committed\.$/],
      [stage.paths.unmerged!, /^Not removed\. Its branch has 1 commit that no other branch has\.$/],
      [stage.paths.occupied!, /^Not removed\. Session occupant has it as its working folder\.$/],
      [stage.paths.built!, /^Not removed\. It holds files git ignores \(dist\); git would delete them with it\.$/],
      [stage.teamKept, /^Not removed\. It is @reviewer's worktree in the team "Alive team"; it stays while the team exists\.$/],
    ];
    for (const [dir, words] of cases) {
      const e = await ask(dir);
      expect(e.message).toMatch(words);
      expect(e.code).toBe('CONFLICT');
      expect(fs.existsSync(path.join(dir, 'a.txt'))).toBe(true);
    }
    // a folder git does not list as a worktree of the project: the leftover, a folder outside, and a path that climbs out
    const climbing = `${stage.paths.merged!}${path.sep}..${path.sep}..${path.sep}..`;
    for (const dir of [path.join(stage.repo, '.claude', 'worktrees', 'leftover'), stage.modules, stage.root, climbing]) {
      const e = await ask(dir, 'a'.repeat(40));
      expect([e.code, e.message]).toEqual(dir === climbing ? ['CONFLICT', 'Not removed. It is the project\'s main checkout.'] : ['NOT_FOUND', 'Git does not list that folder as a worktree of this project. Nothing was removed.']);
    }
    expect(fs.existsSync(path.join(stage.repo, '.claude', 'worktrees', 'leftover', 'notes.txt'))).toBe(true);
    // the commit the page showed is not the one it is at now
    const stale = await ask(stage.paths.merged!, 'b'.repeat(40));
    expect([stale.code, stale.message]).toEqual(['STALE', 'This worktree is at another commit than the one you were shown. Look at it again; nothing was removed.']);
    expect((await refusal(answered(() => svc.remove({ projectId: 'proj_other', path: stage.paths.merged!, head: find(inv, stage.paths.merged!).head! })))).code).toBe('NOT_FOUND');
    // nothing went: every worktree is still listed, the junction and what it points at are whole, nothing was recorded
    expect(listed(stage)).toEqual(before);
    expect(fs.lstatSync(path.join(stage.paths.merged!, 'node_modules')).isSymbolicLink()).toBe(true);
    expect(fs.readFileSync(path.join(stage.modules, 'pkg', 'index.js'), 'utf8')).toBe('module.exports = 1;\n');
    expect(fs.readFileSync(path.join(stage.paths.built!, 'dist', 'out.js'), 'utf8')).toBe('built\n');
    expect(records).toEqual([]);
  }, 120_000);

  it('a worktree that turned unsafe after the page looked is refused at the moment of removal', async () => {
    let current: AgentSummary[] = [];
    const svc = service(stage, () => current), dir = stage.paths.shared!;
    const head = find(await svc.inventory({ fresh: true }), dir).head!;
    // a session arrived
    current = [session('arrived', dir, { state: 'active' })];
    expect((await refusal(answered(() => svc.remove({ projectId: 'proj_checkouts', path: dir, head })))).message).toBe('Not removed. Session arrived has it as its working folder (not known to have ended).');
    current = [];
    // a file was written
    write(path.join(dir, 'late.txt'), 'x\n');
    expect((await refusal(answered(() => svc.remove({ projectId: 'proj_checkouts', path: dir, head })))).message).toBe('Not removed. 1 file in it is changed or not committed.');
    fs.rmSync(path.join(dir, 'late.txt'));
    expect(listed(stage)).toContain(key(dir));
  }, 60_000);

  it('a leftover folder goes only when it is empty or holds nothing but links, each link as a link; one with a file, one a session is in and any other folder are refused', async () => {
    const records: Array<{ removal: { removed: string; leftover?: boolean } }> = [];
    let current: AgentSummary[] = [];
    const svc = service(stage, () => current, records as unknown[]), folder = path.join(stage.repo, '.claude', 'worktrees');
    const withFile = path.join(folder, 'leftover'), empty = path.join(folder, 'left-empty'), linked = path.join(folder, 'left-linked'), occupied = path.join(folder, 'left-occupied');
    for (const dir of [empty, linked, occupied]) fs.mkdirSync(dir);
    fs.symlinkSync(stage.modules, path.join(linked, 'node_modules'), 'junction');
    const ask = (dir: string) => refusal(answered(() => svc.removeLeftover({ projectId: 'proj_checkouts', path: dir })));
    // a file in it: listed only
    const held = await ask(withFile);
    expect([held.code, held.message]).toEqual(['CONFLICT', 'Not removed. It holds 1 entry that is not a link (notes.txt): look inside and delete it yourself.']);
    expect(fs.readFileSync(path.join(withFile, 'notes.txt'), 'utf8')).toBe('left behind\n');
    expect(fs.lstatSync(path.join(withFile, 'node_modules')).isSymbolicLink()).toBe(true);
    // a session works in it
    current = [session('squatter', occupied)];
    expect((await ask(occupied)).message).toBe('Not removed. Session squatter has it as its working folder.');
    current = [];
    // not a leftover: a worktree git lists, the main checkout, the worktree folder itself, a folder elsewhere, and one that is not there
    for (const dir of [stage.paths.dirty!, stage.repo, folder, stage.modules, path.join(folder, 'never-was')]) expect([dir, (await ask(dir)).code]).toEqual([dir, 'NOT_FOUND']);
    expect(records).toEqual([]);

    expect(await answered(() => svc.removeLeftover({ projectId: 'proj_checkouts', path: empty }, 'Robin (a test)'))).toEqual({ removed: empty, links: [], leftover: true });
    expect(fs.existsSync(empty)).toBe(false);
    expect(await answered(() => svc.removeLeftover({ projectId: 'proj_checkouts', path: linked }))).toEqual({ removed: linked, links: ['node_modules'], leftover: true });
    expect(fs.existsSync(linked)).toBe(false);
    // what the junction pointed at is whole
    expect(fs.readFileSync(path.join(stage.modules, 'pkg', 'index.js'), 'utf8')).toBe('module.exports = 1;\n');
    expect(records.map((r) => [r.removal.removed, r.removal.leftover])).toEqual([[empty, true], [linked, true]]);
    // a file that arrives after the page looked stops it, and the link taken before it is put back
    fs.symlinkSync(stage.modules, path.join(occupied, 'node_modules'), 'junction');
    // (the folder is read twice: once to find it among the leftovers, once just before its links are taken; the file arrives after the second)
    const real = fs.readdirSync;
    let reads = 0;
    fs.readdirSync = ((...args: Parameters<typeof fs.readdirSync>) => { const out = (real as (...a: unknown[]) => unknown)(...args); if (String(args[0]) === occupied && ++reads === 2) fs.writeFileSync(path.join(occupied, 'arrived.txt'), 'late\n'); return out; }) as typeof fs.readdirSync;
    try {
      const late = await ask(occupied);
      expect([late.code, late.message]).toEqual(['CONFLICT', 'Not removed. It is no longer empty, or could not be removed (ENOTEMPTY). Look at it again; nothing in it was deleted.']);
    } finally { fs.readdirSync = real; }
    expect(reads).toBe(2);
    expect(fs.readFileSync(path.join(occupied, 'arrived.txt'), 'utf8')).toBe('late\n');
    expect(fs.lstatSync(path.join(occupied, 'node_modules')).isSymbolicLink()).toBe(true);
    expect(fs.readdirSync(stage.modules)).toEqual(['pkg']);
    fs.rmSync(path.join(occupied, 'arrived.txt'));
    fs.unlinkSync(path.join(occupied, 'node_modules'));
    fs.rmdirSync(occupied);
  }, 120_000);

  it('removes a clean, merged worktree: its node_modules junction goes as a link and what it points at survives, git removes the folder, the branch is kept', async () => {
    const records: Array<{ projectId: string; by: string; removal: { removed: string } }> = [];
    const svc = service(stage, () => [], records as unknown[]), dir = stage.paths.merged!;
    const inv = await svc.inventory({ fresh: true });
    expect(find(inv, dir).blockers).toEqual([]);
    const done = await answered(() => svc.remove({ projectId: 'proj_checkouts', path: dir, head: find(inv, dir).head! }, 'Robin (a test)'));
    expect(done).toEqual({ removed: dir, branch: 'feature/merged', links: ['node_modules'] });
    expect(fs.existsSync(dir)).toBe(false);
    expect(listed(stage)).not.toContain(key(dir));
    // the junction's target was never entered: every file in it is still there, byte for byte
    expect(fs.readdirSync(stage.modules)).toEqual(['pkg']);
    expect(fs.readFileSync(path.join(stage.modules, 'pkg', 'index.js'), 'utf8')).toBe('module.exports = 1;\n');
    expect(git(stage.repo, 'branch', '--list', 'feature/merged')).toContain('feature/merged');
    expect(records).toEqual([{ projectId: 'proj_checkouts', by: 'Robin (a test)', removal: done }]);
    // the inventory no longer has it, and the others are untouched
    const after = await svc.inventory();
    expect(after.projects[0]!.checkouts.map((c) => key(c.path))).not.toContain(key(dir));
    expect(after.projects[0]!.checkouts).toHaveLength(8);
  }, 60_000);

  it('removes a deleted team\'s untouched worktree with its record, and one whose commits another branch holds; a team worktree with work in it stays', async () => {
    const branch = stage.worktrees.describe(stage.teamPath)!.branch;
    const retired: unknown[] = [];
    const svc = service(stage, () => [], [], () => retired.length ? [] : [
      { id: 'old', branch, worktreePath: stage.teamPath, poolState: 'claimed', ownerSessionId: 'old-session' },
    ], claim => {
      expect(fs.existsSync(claim.path)).toBe(false);
      retired.push(claim);
    });
    let inv = await svc.inventory({ fresh: true });
    const done = await answered(() => svc.remove({ projectId: 'proj_checkouts', path: stage.teamPath, head: find(inv, stage.teamPath).head! }));
    expect(done).toMatchObject({ removed: stage.teamPath, branch: expect.stringMatching(/^agentic-os\//), links: [] });
    expect(retired).toEqual([{ id: 'old', branch, path: stage.teamPath, ownerSessionId: 'old-session' }]);
    expect(fs.existsSync(stage.teamPath)).toBe(false);
    expect(fs.existsSync(`${stage.teamPath}.json`)).toBe(false);
    expect(git(stage.repo, 'branch', '--list', done.branch!)).toContain(done.branch!);
    expect((await answered(() => svc.remove({ projectId: 'proj_checkouts', path: stage.paths.shared!, head: find(inv, stage.paths.shared!).head! }))).removed).toBe(stage.paths.shared);
    // a team worktree a teammate changed is work, whether or not its team exists: it is not offered
    const worked = await stage.worktrees.ensure({ projectRoot: stage.repo, teamKey: 'team-deleted-too', handle: 'editor' });
    write(path.join(worked.path, 'a.txt'), 'one, edited by a teammate\n');
    inv = await svc.inventory({ fresh: true });
    expect(find(inv, worked.path)).toMatchObject({ team: { exists: false }, dirty: 1 });
    expect((await refusal(answered(() => svc.remove({ projectId: 'proj_checkouts', path: worked.path, head: find(inv, worked.path).head! })))).message).toBe('Not removed. 1 file in it is changed or not committed.');
    expect(fs.readFileSync(path.join(worked.path, 'a.txt'), 'utf8')).toBe('one, edited by a teammate\n');
  }, 120_000);
});

describe('the routes', () => {
  const ORIGIN = 'http://127.0.0.1:4871';

  it('GET /api/checkouts is a read; removing a worktree or a leftover folder needs the page key, the app\'s own origin and this start\'s approval token, and is recorded in the project\'s history', async () => {
    const stage = await makeStage(), h = testApp({ ownerName: 'Robin' }), page = { origin: ORIGIN, 'x-agentic-os-approval': h.ctx.orchestration.approvalToken };
    const made = await call(h.app, 'POST', '/api/projects', { name: 'Routed', rootPath: stage.repo });
    expect(made.status).toBe(201);
    const read = await call(h.app, 'GET', '/api/checkouts');
    expect(read.status).toBe(200);
    const inv = read.json as CheckoutInventory;
    expect(inv.projects.map((p) => [p.name, p.checkouts.length])).toEqual([['Routed', 9]]);
    // without a team service that lists it, the app's own team list is asked: no team here, so both team worktrees read as a deleted team's
    expect(find(inv, stage.teamPath).team).toMatchObject({ exists: false });
    const merged = find(inv, stage.paths.merged!), input = { projectId: made.json.id as string, path: merged.path, head: merged.head! };

    // a program that holds no page key changes nothing, whatever else it claims
    const noKey = await call(h.app, 'POST', '/api/checkouts/remove', input, { ...page, ...NO_PAGE_KEY });
    expect(noKey.status).toBe(403);
    expect(noKey.json.error).toBe(PAGE_ONLY);
    // the page key alone is not enough: it is a real action, confirmed like every other
    expect((await call(h.app, 'POST', '/api/checkouts/remove', input)).status).toBe(403);
    expect((await call(h.app, 'POST', '/api/checkouts/remove', input, { origin: ORIGIN, 'x-agentic-os-approval': 'from-an-earlier-start' })).status).toBe(403);
    expect((await call(h.app, 'POST', '/api/checkouts/remove', input, { origin: 'http://evil.example', 'x-agentic-os-approval': page['x-agentic-os-approval'] })).status).toBe(403);
    expect(fs.existsSync(merged.path)).toBe(true);
    // what the request may not carry, and what it may not name
    expect((await call(h.app, 'POST', '/api/checkouts/remove', { ...input, force: true }, page)).status).toBe(400);
    expect((await call(h.app, 'POST', '/api/checkouts/remove', { ...input, head: 'HEAD' }, page)).status).toBe(400);
    const unsafe = await call(h.app, 'POST', '/api/checkouts/remove', { ...input, path: stage.paths.dirty, head: find(inv, stage.paths.dirty!).head }, page);
    expect(unsafe.status).toBe(409);
    expect(unsafe.json).toMatchObject({ code: 'CONFLICT', error: 'Not removed. 1 file in it is changed or not committed.', issues: ['1 file in it is changed or not committed.'] });
    expect(fs.existsSync(merged.path)).toBe(true);

    const removed = await call(h.app, 'POST', '/api/checkouts/remove', input, page);
    expect(removed.status).toBe(200);
    expect(removed.json).toEqual({ removed: merged.path, branch: 'feature/merged', links: ['node_modules'] });
    expect(fs.existsSync(merged.path)).toBe(false);
    expect(fs.readFileSync(path.join(stage.modules, 'pkg', 'index.js'), 'utf8')).toBe('module.exports = 1;\n');
    const events = h.ctx.store.readEvents({ projectId: input.projectId }).filter((e) => e.type === 'checkout.removed');
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ entityType: 'project', actor: { kind: 'user', name: 'Robin (in Lattice Aspect on this PC)' }, summary: `Worktree removed: ${merged.path} (its branch feature/merged is kept); node_modules removed as a link, its target untouched` });
    // a leftover folder: the same proof, the same refusal for one that holds a file, and an empty one goes
    const withFile = path.join(stage.repo, '.claude', 'worktrees', 'leftover'), empty = path.join(stage.repo, '.claude', 'worktrees', 'left-empty'), left = { projectId: input.projectId, path: empty };
    fs.mkdirSync(empty);
    expect((await call(h.app, 'POST', '/api/checkouts/leftovers/remove', left, { ...page, ...NO_PAGE_KEY })).json.error).toBe(PAGE_ONLY);
    expect((await call(h.app, 'POST', '/api/checkouts/leftovers/remove', left)).status).toBe(403);
    expect((await call(h.app, 'POST', '/api/checkouts/leftovers/remove', { ...left, recursive: true }, page)).status).toBe(400);
    expect(fs.existsSync(empty)).toBe(true);
    const held = await call(h.app, 'POST', '/api/checkouts/leftovers/remove', { ...left, path: withFile }, page);
    expect([held.status, held.json.code]).toEqual([409, 'CONFLICT']);
    expect(fs.existsSync(path.join(withFile, 'notes.txt'))).toBe(true);
    const went = await call(h.app, 'POST', '/api/checkouts/leftovers/remove', left, page);
    expect([went.status, went.json]).toEqual([200, { removed: empty, links: [], leftover: true }]);
    expect(fs.existsSync(empty)).toBe(false);
    expect(h.ctx.store.readEvents({ projectId: input.projectId }).filter((e) => e.type === 'checkout.removed').map((e) => e.summary)).toEqual([expect.stringMatching(/^Worktree removed: /), `Leftover folder removed: ${empty}`]);
    // no other verb exists on these routes, and nothing here prunes a snapshot
    for (const [method, url] of [['DELETE', '/api/checkouts'], ['POST', '/api/checkouts'], ['DELETE', '/api/checkouts/leftovers'], ['POST', '/api/system/snapshots'], ['DELETE', '/api/system/snapshots'], ['POST', '/api/system/snapshots/prune']] as const) expect((await call(h.app, method, url, {}, page)).status).toBe(404);
  }, 180_000);

  it('GET /api/system/snapshots reads the folder the environment names, which in a test is the file\'s own and empty', async () => {
    const h = testApp();
    expect(process.env.AGENTIC_OS_BACKUPS).toContain('aos-vt-');
    // the folder is read on a thread of its own: an ask that comes before its answer is told it is being measured
    let r = await call(h.app, 'GET', '/api/system/snapshots');
    for (const t0 = Date.now(); r.json.measuring && Date.now() - t0 < 30_000;) { await new Promise((resolve) => setTimeout(resolve, 100)); r = await call(h.app, 'GET', '/api/system/snapshots'); }
    expect(r.status).toBe(200);
    expect(r.json).toMatchObject({ available: false, folderMissing: true, reason: expect.stringMatching(/^The backups folder .*aos-vt-.*backups cannot be read \(ENOENT\)\.$/) });
    // a copy of the app without the module says so and reads nothing
    const none = await snapshotReporter({ module: path.join(tmpDir('aos-nomodule-'), 'release-prune.mjs'), repo: h.root })();
    expect(none).toMatchObject({ available: false, reason: expect.stringContaining('no scripts/release-prune.mjs') });
  }, 60_000);
});
