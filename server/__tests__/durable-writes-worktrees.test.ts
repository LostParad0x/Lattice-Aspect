import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { writeFileDurable, writeFileDurableAsync } from '../lib/durable-write.js';
import { writeDurable } from '../orchestration/store.js';
import { Store, writeJsonAtomic } from '../store.js';
import { WorktreeService } from '../orchestration/worktrees.js';
import { git } from './activity-fixture.js';
import { call, testApp, tmpDir } from './helpers.js';

/**
 * Durable writes and worktrees (2026-11-20 cross-check): the one write helper (a refused rename tried again, nothing left
 * behind on failure, the target never half-written), workspace.json set aside and its backup loaded rather than the
 * service not starting or starting empty, a worktree whose creation failed taken back, and an integration that stops
 * partway saying which files reached the project. Every folder and repository here is a scratch one.
 */
afterEach(() => { vi.restoreAllMocks(); });
const refused = (code: string) => Object.assign(new Error(`${code}: operation not permitted, rename (fixture)`), { code });
const leftovers = (dir: string) => fs.readdirSync(dir).filter((n) => /\.tmp/.test(n));

describe('the durable write', () => {
  it('a rename Windows refuses for a moment is tried again, and the file lands whole with nothing beside it', async () => {
    const dir = tmpDir('aos-durable-'), file = path.join(dir, 'state.json');
    const rename = fs.renameSync.bind(fs);
    let refusals = 0;
    vi.spyOn(fs, 'renameSync').mockImplementation((from, to) => { if (refusals < 2) { refusals++; throw refused('EPERM'); } return rename(from, to); });
    writeFileDurable(file, '{"a":1}');
    expect(refusals).toBe(2);
    expect(fs.readFileSync(file, 'utf8')).toBe('{"a":1}');
    expect(leftovers(dir)).toEqual([]);
    vi.restoreAllMocks();
    // the async one the same way
    const renameAsync = fs.promises.rename.bind(fs.promises);
    let asyncRefusals = 0;
    vi.spyOn(fs.promises, 'rename').mockImplementation(async (from, to) => { if (asyncRefusals < 2) { asyncRefusals++; throw refused('EBUSY'); } return renameAsync(from, to); });
    await writeFileDurableAsync(file, '{"a":2}');
    expect(asyncRefusals).toBe(2);
    expect(fs.readFileSync(file, 'utf8')).toBe('{"a":2}');
    expect(leftovers(dir)).toEqual([]);
  });

  it('a failure leaves no temporary file and the old file exactly as it was', async () => {
    const dir = tmpDir('aos-durable-'), file = path.join(dir, 'config.json');
    writeJsonAtomic(file, { keep: true });
    const before = fs.readFileSync(file, 'utf8');
    // a rename that keeps being refused, past its retries
    vi.spyOn(fs, 'renameSync').mockImplementation(() => { throw refused('EACCES'); });
    expect(() => writeJsonAtomic(file, { keep: false })).toThrow(/EACCES/);
    vi.restoreAllMocks();
    // a full disk while the bytes are written, after part of them went in
    const write = fs.writeFileSync.bind(fs);
    vi.spyOn(fs, 'writeFileSync').mockImplementationOnce(((fd: number, text: string) => { write(fd, text.slice(0, 3)); throw Object.assign(new Error('ENOSPC: no space left on device'), { code: 'ENOSPC' }); }) as typeof fs.writeFileSync);
    expect(() => writeJsonAtomic(file, { keep: 'partly' })).toThrow(/ENOSPC/);
    vi.restoreAllMocks();
    vi.spyOn(fs.promises, 'rename').mockRejectedValue(refused('ENOSPC'));
    await expect(writeFileDurableAsync(file, 'never')).rejects.toThrow(/ENOSPC/);
    expect(fs.readFileSync(file, 'utf8')).toBe(before);
    expect(JSON.parse(before)).toEqual({ keep: true });
    expect(fs.readdirSync(dir)).toEqual(['config.json']);
  });

  it('writeJsonAtomic keeps its JSON and makes no .bak unless asked; writeDurable still keeps one on every write', () => {
    const dir = tmpDir('aos-durable-');
    writeJsonAtomic(path.join(dir, 'a.json'), { b: [1] });
    writeJsonAtomic(path.join(dir, 'a.json'), { b: [2] });
    expect(fs.readFileSync(path.join(dir, 'a.json'), 'utf8')).toBe(JSON.stringify({ b: [2] }, null, 2));
    writeJsonAtomic(path.join(dir, 'w.json'), 1, { backup: true });
    writeJsonAtomic(path.join(dir, 'w.json'), 2, { backup: true });
    writeDurable(path.join(dir, 'd.json'), 'one');
    writeDurable(path.join(dir, 'd.json'), 'two');
    expect(fs.readdirSync(dir).sort()).toEqual(['a.json', 'd.json', 'd.json.bak', 'w.json', 'w.json.bak']);
    expect([fs.readFileSync(path.join(dir, 'w.json.bak'), 'utf8'), fs.readFileSync(path.join(dir, 'd.json.bak'), 'utf8')]).toEqual(['1', 'one']);
  });
});

describe('a damaged workspace.json', () => {
  const project = { id: 'p1', name: 'Kept project', rootPath: 'C:\\nowhere', archived: false };
  function saved(): string {
    const dataDir = path.join(tmpDir('aos-ws-'), 'data');
    const s = new Store(dataDir);
    s.mutate((w) => { w.projects.push(project as any); });
    s.mutate((w) => { w.preferences.selectedProjectId = 'p1'; });
    return dataDir;
  }

  it('is set aside and the backup from before the last change is loaded, and the health route says so', async () => {
    const dataDir = saved(), file = path.join(dataDir, 'workspace.json');
    expect(JSON.parse(fs.readFileSync(`${file}.bak`, 'utf8')).projects).toHaveLength(1);
    const whole = fs.readFileSync(file, 'utf8');
    fs.writeFileSync(file, whole.slice(0, Math.floor(whole.length / 2)));
    const s = new Store(dataDir);
    expect(s.state.projects.map((p) => p.name)).toEqual(['Kept project']);
    expect(s.recovery).toHaveLength(1);
    expect(s.recovery[0]).toMatch(/^workspace\.json could not be used \(.+\); it was kept as workspace\.json\.unreadable-.+, so the copy saved before the last change \(workspace\.json\.bak\) was loaded/);
    const aside = fs.readdirSync(dataDir).filter((n) => n.startsWith('workspace.json.unreadable-'));
    expect(aside).toHaveLength(1);
    expect(fs.readFileSync(path.join(dataDir, aside[0]!), 'utf8')).toBe(whole.slice(0, Math.floor(whole.length / 2)));
    // the restored workspace is written back, so the next start is an ordinary one
    expect(new Store(dataDir).recovery).toEqual([]);
    // an empty file (a crash before the durable write) is the same case, seen by the owner on the health route
    fs.writeFileSync(file, '');
    const h = testApp({ dataDir });
    expect(h.ctx.store.state.projects).toHaveLength(1);
    const r = await call(h.app, 'GET', '/api/health');
    expect(r.json.warnings).toEqual([expect.stringMatching(/^workspace\.json could not be used/)]);
  });

  it('with no usable backup the service does not start, says which file, where the copy is and what to do, and refuses again on the next start', () => {
    const dataDir = saved(), file = path.join(dataDir, 'workspace.json');
    fs.rmSync(`${file}.bak`);
    fs.writeFileSync(file, '{"schemaVersion":2,"projects":[{"id":"p1"');
    let message = '';
    try { new Store(dataDir); } catch (err) { message = (err as Error).message; }
    expect(message).toContain(`Lattice Aspect did not start because ${file} could not be used (`);
    expect(message).toMatch(/the damaged copy is kept as .+workspace\.json\.unreadable-/);
    expect(message).toContain('put a good copy of workspace.json back from a snapshot in the backups folder, or move the damaged copies (workspace.json.unreadable-* and workspace.json.bak) out of the data folder to start with no projects');
    expect(fs.existsSync(file)).toBe(false);
    // the next start finds no workspace.json, but the copy set aside: it refuses again, never starts empty in silence
    expect(() => new Store(dataDir)).toThrow(/did not start because .+workspace\.json is missing and there is no usable backup/);
    expect(fs.existsSync(file)).toBe(false);
    // a backup that does not parse either is no backup
    fs.writeFileSync(`${file}.bak`, 'not json');
    expect(() => new Store(dataDir)).toThrow(/is missing and there is no usable backup/);
    // The owner moves the damaged copies away, as the sentence says: an empty workspace, by his choice
    for (const n of fs.readdirSync(dataDir).filter((n) => n.startsWith('workspace.json.'))) fs.renameSync(path.join(dataDir, n), path.join(dataDir, '..', n));
    expect(new Store(dataDir).state.projects).toEqual([]);
  });

  it('a file from a newer build still refuses to start and is left exactly as it is', () => {
    const dataDir = saved(), file = path.join(dataDir, 'workspace.json');
    fs.writeFileSync(file, JSON.stringify({ schemaVersion: 99, projects: [] }));
    expect(() => new Store(dataDir)).toThrow(/newer than this app supports/);
    expect(JSON.parse(fs.readFileSync(file, 'utf8')).schemaVersion).toBe(99);
    expect(fs.readdirSync(dataDir).some((n) => n.includes('unreadable'))).toBe(false);
  });
});

describe('agent worktrees', () => {
  function repo() {
    const root = tmpDir('aos-wt-'), project = path.join(root, 'project');
    fs.mkdirSync(project);
    fs.writeFileSync(path.join(project, 'a.txt'), 'alpha\n');
    fs.writeFileSync(path.join(project, 'b.txt'), 'beta\n');
    git(project, 'init', '-q', '-b', 'main'); git(project, 'add', '-A'); git(project, 'commit', '-q', '-m', 'baseline');
    fs.writeFileSync(path.join(project, 'untracked.txt'), 'the owner\'s own work\n');
    return { project, service: new WorktreeService({ root: path.join(root, 'worktrees') }) };
  }
  const input = (projectRoot: string) => ({ projectRoot, teamKey: 'team-fixture', handle: 'alpha' });

  it('keeps independent files left in a new working copy when the copy fails halfway through', async () => {
    const { project, service } = repo();
    const copy = fs.copyFileSync.bind(fs);
    let copies = 0;
    vi.spyOn(fs, 'copyFileSync').mockImplementation((from, to, mode) => {
      if (++copies === 2) {
        fs.writeFileSync(path.join(path.dirname(String(to)), 'independent.txt'), 'keep this');
        throw new Error('interrupted copy');
      }
      return copy(from, to, mode);
    });
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    await expect(service.ensure(input(project))).rejects.toThrow('interrupted copy');
    const where = (await service.locate(input(project)))!;
    expect(fs.readFileSync(path.join(where.path, 'independent.txt'), 'utf8')).toBe('keep this');
    expect(git(project, 'branch', '--list', where.branch)).toContain(where.branch);
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('Kept'));
    // the next try says what is in the way and what to do, and still deletes nothing
    vi.mocked(fs.copyFileSync).mockRestore();
    await expect(service.ensure(input(project))).rejects.toThrow('An earlier working copy for @alpha was never finished and may hold changes.');
    expect(fs.readFileSync(path.join(where.path, 'independent.txt'), 'utf8')).toBe('keep this');
  }, 60_000);

  it('a branch left without its folder is cleared when it holds only the snapshot, and kept with a plain message when it holds a commit', async () => {
    const { project, service } = repo();
    const first = await service.ensure(input(project));
    fs.rmSync(first.path, { recursive: true, force: true });
    const second = await service.ensure(input(project));
    expect(fs.readFileSync(path.join(second.cwd, 'a.txt'), 'utf8')).toBe('alpha\n');
    fs.writeFileSync(path.join(second.cwd, 'a.txt'), 'finished work\n');
    git(second.path, 'commit', '-q', '-am', 'work');
    const tip = git(project, 'rev-parse', second.branch);
    fs.rmSync(second.path, { recursive: true, force: true });
    await expect(service.ensure(input(project))).rejects.toThrow(`The branch ${second.branch} is left from an earlier working copy and may hold commits.`);
    expect(git(project, 'rev-parse', second.branch)).toBe(tip);
  }, 60_000);

  it.runIf(process.platform === 'win32')('a project holding two names that differ only in case still gets a working copy', async () => {
    const { project, service } = repo();
    git(project, 'update-index', '--add', '--cacheinfo', `100644,${git(project, 'rev-parse', 'HEAD:a.txt')},A.txt`);
    git(project, 'commit', '-q', '-m', 'two names');
    expect(git(project, 'ls-files').split('\n')).toEqual(['A.txt', 'a.txt', 'b.txt']);
    const wt = await service.ensure(input(project));
    expect(fs.readFileSync(path.join(wt.cwd, 'a.txt'), 'utf8')).toBe('alpha\n');
  }, 60_000);

  it('a copy that fails after git added the worktree leaves nothing behind, and the next ensure makes it', async () => {
    const { project, service } = repo();
    const copy = fs.copyFileSync.bind(fs);
    let copies = 0;
    vi.spyOn(fs, 'copyFileSync').mockImplementation((from, to, mode) => { if (++copies === 2) throw Object.assign(new Error('EBUSY: resource busy or locked, copyfile (fixture)'), { code: 'EBUSY' }); return copy(from, to, mode); });
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    await expect(service.ensure(input(project))).rejects.toThrow(/EBUSY: resource busy or locked, copyfile \(fixture\)/);
    vi.mocked(fs.copyFileSync).mockRestore();
    const where = (await service.locate(input(project)))!;
    expect(fs.existsSync(where.path)).toBe(false);
    expect(fs.existsSync(`${where.path}.json`)).toBe(false);
    expect(git(project, 'branch', '--list', where.branch)).toBe('');
    expect(git(project, 'worktree', 'list', '--porcelain').split('\n').filter((l) => l.startsWith('worktree ')).length).toBe(1);
    expect(warn).not.toHaveBeenCalled();
    // the owner's project is untouched
    expect(git(project, 'status', '--porcelain')).toBe('?? untracked.txt');
    const wt = await service.ensure(input(project));
    expect(fs.readFileSync(path.join(wt.cwd, 'untracked.txt'), 'utf8')).toBe('the owner\'s own work\n');
    expect(fs.existsSync(`${wt.path}.json`)).toBe(true);
  }, 60000);

  it('two ensures for the same teammate at once make one worktree and both get it', async () => {
    const { project, service } = repo();
    const [one, two] = await Promise.all([service.ensure(input(project)), service.ensure(input(project))]);
    expect(two).toEqual(one);
    expect(git(project, 'worktree', 'list', '--porcelain').split('\n').filter((l) => l.startsWith('worktree ')).length).toBe(2);
  }, 60000);

  it('an integration that stops partway says which files reached the project and which did not, leaves no temporary file, and finishes when asked again', async () => {
    const { project, service } = repo();
    const wt = await service.ensure(input(project));
    fs.writeFileSync(path.join(wt.cwd, 'a.txt'), 'alpha from the teammate\n');
    fs.writeFileSync(path.join(wt.cwd, 'b.txt'), 'beta from the teammate\n');
    const scan = await service.scan(wt);
    const selection = { files: scan.entries.map((e) => ({ path: e.path, after: e.after })) };
    expect(selection.files.map((f) => f.path)).toEqual(['a.txt', 'b.txt']);
    const rename = fs.renameSync.bind(fs);
    vi.spyOn(fs, 'renameSync').mockImplementation((from, to) => { if (path.basename(String(to)) === 'b.txt') throw refused('EPERM'); return rename(from, to); });
    await expect(service.integrateSelected(wt, 'alpha', selection)).rejects.toThrow('Stopped partway: 1 of 2 files were written into the project (a.txt); 1 was not (b.txt). Writing b.txt failed: EPERM');
    vi.restoreAllMocks();
    expect(fs.readFileSync(path.join(project, 'a.txt'), 'utf8')).toBe('alpha from the teammate\n');
    expect(fs.readFileSync(path.join(project, 'b.txt'), 'utf8')).toBe('beta\n');
    expect(fs.readdirSync(project).filter((n) => n.includes('agentic-os'))).toEqual([]);
    // the base did not move: asking again integrates the rest, and the file already written reads as unchanged
    const again = await service.integrateSelected(wt, 'alpha', selection);
    expect(again.state).toBe('integrated');
    expect(again.files.map((f) => [f.path, f.outcome])).toEqual([['a.txt', 'unchanged'], ['b.txt', 'applied']]);
    expect(fs.readFileSync(path.join(project, 'b.txt'), 'utf8')).toBe('beta from the teammate\n');
  }, 60000);
});
