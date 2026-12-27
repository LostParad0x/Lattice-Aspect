import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { call, NO_PAGE_KEY, pageCookieOf, testApp } from './helpers.js';
import { VAULT_WHO } from '../vault/types.js';
import { commitBlobs, gitEnv, GIT_LIMITS, runGit, vaultGitState, vaultRepo } from '../vault/vault-git.js';
import { VAULT_CHANGES_LIMITS } from '../../shared/vault-changes.js';
import { VaultChanges } from '../vault/changes.js';
import { VaultApprovals } from '../vault/approvals.js';
import { directChange, TURN_A, TURN_B } from './direct-change-fixture.js';

// Vault changes and git (owner, 2026-11-10: "It should also make a real git commit yes"; the security review of 84e728c).
// With the vault in a repository, Changes reads like GitHub Desktop (every note that differs from HEAD, from HEAD to the note
// now) and an approval commits exactly the bytes he approved. Every git call here is against folders this file makes in the
// temp folder: a repository in the test's own vault (or its parent), and bare repositories in other temp folders. No
// repository above them is ever seen (GIT_CEILING_DIRECTORIES), no global or system git configuration is read, and the
// repository-location variables (GIT_DIR and the like) never reach a call (gitEnv).
const isolation = fs.mkdtempSync(path.join(os.tmpdir(), 'aos-vcgit-'));
fs.writeFileSync(path.join(isolation, 'gitconfig'), '');
const GIT_ENV = { GIT_CONFIG_GLOBAL: path.join(isolation, 'gitconfig'), GIT_CONFIG_NOSYSTEM: '1', GIT_CEILING_DIRECTORIES: [os.tmpdir(), path.dirname(os.tmpdir()), os.homedir()].join(path.delimiter) };
const before = Object.fromEntries(Object.keys(GIT_ENV).map((k) => [k, process.env[k]]));
Object.assign(process.env, GIT_ENV);
// put the worker's environment back for whatever test file it runs next
afterAll(() => { for (const [k, v] of Object.entries(before)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; } fs.rmSync(isolation, { recursive: true, force: true }); });

const ORIGIN = 'http://127.0.0.1:4871';
const A = '03 - Projects/Project A.md', T = '05 - Timeline/2026-11.md', N = '03 - Projects/New idea.md';
const FILES: Record<string, string> = { [A]: '# Project A\n\n## Status\n\nGreen.\n', [T]: '# November\n\n- 1st: started.\n', 'Other.md': '# Other\n' };
const BY = { kind: 'agent' as const, id: 'ag_builder_0001', runtime: 'claude', title: 'Builder' };
const USER = { kind: 'user' as const };

function git(cwd: string, ...args: string[]): string {
  const r = spawnSync('git', args, { cwd, encoding: 'utf8', windowsHide: true, timeout: 20_000, env: gitEnv() });
  if (r.status !== 0) throw new Error(`git ${args.join(' ')} failed: ${r.stderr || r.error}`);
  return r.stdout.replace(/\r?\n$/, '');
}
const tryGit = (cwd: string, ...args: string[]) => spawnSync('git', args, { cwd, encoding: 'utf8', windowsHide: true, timeout: 20_000, env: gitEnv() });

// Pre-initialized template repos created once under `isolation` and cloned via fs.cpSync per test (Pass 1 speedup),
// avoiding ~200 redundant git.exe spawns while preserving full per-test isolation under GIT_ENV.
let repoTemplates: { empty: string; vault: string; bare: string } | undefined;
function ensureTemplates(): { empty: string; vault: string; bare: string } {
  if (repoTemplates) return repoTemplates;
  const tplRoot = path.join(isolation, 'templates');
  const empty = path.join(tplRoot, 'empty');
  const vault = path.join(tplRoot, 'vault');
  const bare = path.join(tplRoot, 'bare');
  fs.mkdirSync(empty, { recursive: true });
  git(empty, 'init', '-q', '--template=', '-b', 'main');
  for (const [k, v] of [['user.name', 'Vault Test'], ['user.email', 'vault@test.invalid'], ['commit.gpgsign', 'false'], ['core.autocrlf', 'false']]) {
    git(empty, 'config', '--local', k!, v!);
  }
  fs.mkdirSync(vault, { recursive: true });
  fs.cpSync(path.join(empty, '.git'), path.join(vault, '.git'), { recursive: true });
  for (const [rel, content] of Object.entries(FILES)) {
    const abs = path.join(vault, ...rel.split('/'));
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, content, 'utf8');
  }
  git(vault, 'add', '-A');
  git(vault, 'commit', '-q', '-m', 'Initial');

  fs.mkdirSync(bare, { recursive: true });
  git(bare, 'init', '-q', '--bare', '--template=', '-b', 'main');

  repoTemplates = { empty, vault, bare };
  return repoTemplates;
}
beforeAll(() => { ensureTemplates(); });

function makeRepo(dir: string, commitAll = true, preseededVault = false): void {
  const tpl = ensureTemplates();
  if (!commitAll) {
    fs.cpSync(path.join(tpl.empty, '.git'), path.join(dir, '.git'), { recursive: true });
    return;
  }
  if (preseededVault) {
    fs.cpSync(path.join(tpl.vault, '.git'), path.join(dir, '.git'), { recursive: true });
    return;
  }
  fs.cpSync(path.join(tpl.empty, '.git'), path.join(dir, '.git'), { recursive: true });
  git(dir, 'add', '-A');
  git(dir, 'commit', '-q', '-m', 'Initial');
}
function makeBareRepo(dir: string): void {
  fs.cpSync(ensureTemplates().bare, dir, { recursive: true });
}
const hook = (repo: string, body: string) => { const f = path.join(repo, '.git', 'hooks', 'pre-commit'); fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, `#!/bin/sh\n${body}\n`, { mode: 0o755 }); return () => fs.rmSync(f, { force: true }); };

function fixture(opts: { repo?: 'vault' | 'parent' | false } = { repo: 'vault' }) {
  const h = testApp({ vault: true, vaultFiles: FILES });
  const vault = h.config.vaultPath!;
  const repoDir = opts.repo === 'parent' ? path.dirname(vault) : vault;
  if (opts.repo) makeRepo(repoDir, true, opts.repo === 'vault');
  h.ctx.trust.setWriteback(USER, 'apply');
  const cookie = pageCookieOf(h.ctx);
  const page = { origin: ORIGIN, 'x-agentic-os-approval': h.ctx.orchestration.approvalToken };
  const abs = (rel: string) => path.join(vault, ...rel.split('/'));
  const note = (rel: string) => fs.readFileSync(abs(rel), 'utf8');
  const hashOf = (rel: string) => h.ctx.vault.readNote(VAULT_WHO.ownerCli(), rel).hash;
  const agent = (target: string, text: string, extra: { create?: boolean } = {}) => {
    const p = h.ctx.memory.create({ targetNotePath: target, section: null, proposedText: text, reason: 'Keep it current.', source: { origin: 'agent', name: 'builder' }, by: BY, ...(extra.create ? { create: true } : {}) });
    const r = h.ctx.memory.applyAtOnce(p.id);
    if (!r.applied) throw new Error(r.reason);
    return r.proposal;
  };
  const view = async () => (await call(h.app, 'GET', '/api/vault/changes', undefined, { cookie })).json;
  const group = async (p: string) => (await view()).notes.find((n: { path: string }) => n.path.toLowerCase() === p.toLowerCase());
  const diff = async (p: string) => (await call(h.app, 'GET', `/api/vault/changes/note?path=${encodeURIComponent(p)}`, undefined, { cookie })).json;
  /** Approve as the panel does: the hash and the change ids of the note as it was shown. */
  const approve = async (paths: string[], summary: string, description?: string) => {
    const v = await view();
    const notes = paths.map((p) => { const g = v.notes.find((n: { path: string }) => n.path.toLowerCase() === p.toLowerCase()); return { path: g?.path ?? p, hash: g ? g.current.hash : null, changes: g ? g.changes.map((c: { id: string }) => c.id) : [] }; });
    return call(h.app, 'POST', '/api/vault/changes/approve', { notes, summary, ...(description ? { description } : {}) }, page);
  };
  const state = async () => (await call(h.app, 'GET', '/api/vault/changes/git', undefined, { cookie })).json;
  const g = (...args: string[]) => git(repoDir, ...args);
  const headText = (p: string) => g('show', `HEAD:${opts.repo === 'parent' ? `vault/${p}` : p}`);
  return { ...h, vault, repoDir, cookie, page, abs, note, hashOf, agent, view, group, diff, approve, state, g, headText };
}

describe('Changes with git: every note that differs from HEAD, from HEAD to the note now', () => {
  it('lists the app\'s changes with their agents, and says plainly what changed outside Lattice Aspect', async () => {
    const f = fixture();
    f.agent(A, '- Weighted routing landed');
    fs.appendFileSync(f.abs(A), 'typed in Obsidian after the agent\n');
    fs.appendFileSync(f.abs(T), '- typed in Obsidian\n');
    const v = await f.view();
    expect(v.mode).toBe('git');
    const a = v.notes.find((n: { path: string }) => n.path === A), t = v.notes.find((n: { path: string }) => n.path === T);
    expect(a).toMatchObject({ source: 'git', mark: 'changed', outside: 'after', changes: [{ who: { kind: 'agent', title: 'Builder' } }], baseline: { existed: true } });
    expect(t).toMatchObject({ source: 'git', mark: 'changed', outside: 'all', changes: [] });
    const d = await f.diff(A);
    expect(d.before.text).toBe(FILES[A]);
    expect(d.after.text).toBe(f.note(A));
    expect(d.note).toMatch(/after the last change listed above/);
    expect((await f.diff(T)).note).toMatch(/Changed outside Lattice Aspect/);
    // an outside edit before the agent's change is said too
    fs.writeFileSync(f.abs('Other.md'), '# Other\n\nfirst, by hand\n');
    const p = f.ctx.memory.create({ targetNotePath: 'Other.md', section: null, proposedText: '- then the agent', reason: 'r', source: { origin: 'agent', name: 'b' }, by: BY });
    expect(f.ctx.memory.applyAtOnce(p.id).applied).toBe(true);
    expect(await f.group('Other.md')).toMatchObject({ outside: 'before' });
  });

  it('the commit holds exactly what he approved: the note as he saw it, his summary and description, nothing else of the repository', async () => {
    const f = fixture();
    f.agent(A, '- Weighted routing landed');
    fs.appendFileSync(f.abs(A), 'an edit in Obsidian, shown with it\n');
    f.agent(T, '- 10th: landed.');
    fs.appendFileSync(f.abs('Other.md'), 'typed in Obsidian\n');
    fs.writeFileSync(f.abs('Staged.md'), '# Staged\n');
    f.g('add', '--', 'Staged.md');
    const shown = f.note(A), headBefore = f.g('rev-parse', 'HEAD');
    const r = await f.approve([A], 'Update Project A', 'Routing landed; reviewed in Vault changes.');
    expect(r.status).toBe(200);
    expect(r.json.approval.commit).toMatchObject({ state: 'committed', hash: f.g('rev-parse', 'HEAD'), paths: [A] });
    expect(r.json.approval.notes[0]).toMatchObject({ repoPath: A, blob: expect.stringMatching(/^[0-9a-f]{40}$/), agents: ['Claude · Builder', 'outside Lattice Aspect'] });
    expect(f.g('rev-parse', 'HEAD~1')).toBe(headBefore);
    expect(f.headText(A)).toBe(shown.replace(/\n$/, ''));
    expect(f.g('log', '-1', '--format=%B').trim()).toBe('Update Project A\n\nRouting landed; reviewed in Vault changes.');
    expect(f.g('log', '-1', '--format=%an <%ae>')).toBe('Vault Test <vault@test.invalid>');
    expect(f.g('show', '--name-only', '--format=', 'HEAD').split('\n')).toEqual([A]);
    // the timeline's change, the unstaged edit and the staged file are where they were; the approved note matches HEAD
    expect(f.g('status', '--porcelain=v1').split('\n').sort()).toEqual([' M "05 - Timeline/2026-11.md"', ' M Other.md', 'A  Staged.md'].sort());
    expect(await f.group(A)).toBeUndefined();
    const entry = (await call(f.app, 'GET', '/api/vault/changes/history', undefined, { cookie: f.cookie })).json.entries[0];
    expect(entry).toMatchObject({ kind: 'approval', commit: { state: 'committed', hash: r.json.approval.commit.hash } });
    const asApproved = (await call(f.app, 'GET', `/api/vault/changes/history/${r.json.approval.id}?path=${encodeURIComponent(A)}`, undefined, { cookie: f.cookie })).json;
    expect(asApproved.before.text).toBe(FILES[A]);
    expect(asApproved.after.text).toBe(shown);
  });

  it('a write that lands between the approval and the commit never enters it, and a Discard after it never leaves discarded text in HEAD', async () => {
    const f = fixture();
    f.agent(A, '- H1: what he approved');
    const approved = f.note(A);
    // a hook that writes the note while git commits: the commit is built from the bytes kept at approval
    const off = hook(f.repoDir, `printf '%s\\n' '- written while the commit ran' >> "${A}"`);
    const r = await f.approve([A], 'H1');
    off();
    expect(r.json.approval.commit).toMatchObject({ state: 'committed' });
    expect(f.headText(A)).toBe(approved.replace(/\n$/, ''));
    expect(f.note(A)).toContain('- written while the commit ran');
    expect(await f.group(A)).toMatchObject({ outside: 'all' });
    // the commit refused, an agent's write lands, then the commit is made: it holds the approved bytes, not the new ones
    f.g('checkout', '-q', '--', A);
    f.agent(T, '- T1: approved');
    const t1 = f.note(T);
    const refuse = hook(f.repoDir, 'exit 1');
    const second = await f.approve([T], 'T1');
    expect(second.json.approval.commit).toMatchObject({ state: 'failed' });
    expect(await f.group(T)).toMatchObject({ pending: second.json.approval.id });
    expect((await f.approve([T], 'again'))).toMatchObject({ status: 409, json: { error: expect.stringContaining('waits to be committed') } });
    const later = f.agent(T, '- T2: came later');
    refuse();
    const again = await call(f.app, 'POST', `/api/vault/changes/approvals/${second.json.approval.id}/commit`, {}, f.page);
    expect(again.json.approval.commit).toMatchObject({ state: 'committed' });
    expect(f.headText(T)).toBe(t1.replace(/\n$/, ''));
    expect(f.headText(T)).not.toContain('T2');
    const g = await f.group(T);
    expect(g).toMatchObject({ changes: [{ id: later.id }] });
    expect(g.pending).toBeUndefined();
    // Discard of the later change: the note is back to what HEAD holds, and HEAD never held the discarded text
    const discard = await call(f.app, 'POST', '/api/vault/changes/discard', { path: T, hash: g.current.hash, changes: [later.id] }, f.page);
    expect(discard.status).toBe(200);
    expect(f.note(T)).toBe(t1);
    expect(await f.group(T)).toBeUndefined();
    expect(f.g('log', '-p', '--format=', '--', T)).not.toContain('T2');
  }, 60_000);

  it('a new note and a removed note: the removal is committed; the owner\'s own commit takes a note out of Changes', async () => {
    const f = fixture();
    f.agent(N, '# New idea\n\nFresh.\n', { create: true });
    expect(await f.group(N)).toMatchObject({ mark: 'new' });
    expect((await f.approve([N], 'Add New idea')).json.approval.commit).toMatchObject({ state: 'committed', paths: [N] });
    expect(f.g('show', '--name-status', '--format=', 'HEAD')).toBe(`A\t${N}`);
    fs.rmSync(f.abs(N));
    expect(await f.group(N)).toMatchObject({ mark: 'removed', outside: 'all', current: { exists: false, hash: null } });
    expect((await f.approve([N], 'Remove New idea')).json.approval.commit).toMatchObject({ state: 'committed', paths: [N] });
    expect(f.g('show', '--name-status', '--format=', 'HEAD')).toBe(`D\t${N}`);
    expect(f.g('status', '--porcelain=v1')).toBe('');
    f.agent(T, '- 10th: landed.');
    f.g('commit', '-q', '-am', 'The owner committed it himself');
    expect(await f.group(T)).toBeUndefined();
    expect((await f.approve([T], 'Timeline'))).toMatchObject({ status: 409 });
  }, 60_000);

  it('his own Apply, and an Undo in Memory review of a committed change, are listed and committed', async () => {
    const f = fixture();
    f.ctx.trust.setWriteback(USER, 'ask');
    f.ctx.files.setVaultWritable(['05 - Timeline']);
    const w = f.ctx.memory.create({ targetNotePath: T, section: null, proposedText: '- 11th: reviewed.', reason: 'r', source: { origin: 'agent', name: 'b' }, by: BY });
    expect((await call(f.app, 'POST', `/api/vault/changes/proposals/${w.id}/apply`, {}, f.page)).status).toBe(200);
    expect(await f.group(T)).toMatchObject({ changes: [{ id: w.id, state: 'applied-by-you' }] });
    expect((await f.approve([T], 'Applied by me')).json.approval.commit).toMatchObject({ state: 'committed' });
    expect(f.headText(T)).toContain('- 11th: reviewed.');
    f.ctx.memory.undo(w.id);
    const g = await f.group(T);
    expect(g).toMatchObject({ changes: [{ id: w.id, state: 'undone' }] });
    expect(g.outside).toBeUndefined();
    expect((await f.approve([T], 'Undid it')).json.approval.commit).toMatchObject({ state: 'committed' });
    expect(f.headText(T)).not.toContain('- 11th: reviewed.');
  }, 60_000);

  it('an approval saved but not committed (the app ended first) can be committed, and is shown apart from one kept in the app', async () => {
    const f = fixture();
    f.agent(T, '- 10th: landed.');
    const approvals = new VaultApprovals(f.config.dataDir), changes = new VaultChanges({ memory: f.ctx.memory, vault: f.ctx.vault, approvals });
    const g = (await changes.view()).notes.find((n) => n.path === T)!;
    const saved = await (changes as unknown as { approveGit: (by: unknown, input: unknown, where: unknown) => Promise<{ id: string; commit: unknown }> }).approveGit(USER, { notes: [{ path: T, hash: g.current.hash, changes: g.changes.map((c) => c.id) }], summary: 'Timeline' }, await vaultRepo(f.vault));
    expect(saved.commit).toMatchObject({ state: 'pending' });
    expect(changes.history()[0]).toMatchObject({ commit: { state: 'pending' } });
    expect((await changes.view()).notes.find((n) => n.path === T)).toMatchObject({ pending: saved.id });
    const done = await changes.commitApproval(USER, saved.id);
    expect(done.approval.commit).toMatchObject({ state: 'committed' });
    expect(f.headText(T)).toContain('- 10th: landed.');
    await expect(changes.commitApproval(USER, saved.id)).rejects.toThrow(/not waiting to be committed/);
  });
});

describe('what git must never be asked to do', () => {
  it('during a merge nothing is approved or staged: the conflicted note stays unresolved', async () => {
    const f = fixture();
    f.g('checkout', '-q', '-b', 'other');
    fs.writeFileSync(f.abs(T), '# November\n\n- from the other branch\n');
    f.g('commit', '-q', '-am', 'other');
    f.g('checkout', '-q', 'main');
    fs.writeFileSync(f.abs(T), '# November\n\n- from main\n');
    f.g('commit', '-q', '-am', 'main');
    expect(tryGit(f.repoDir, 'merge', 'other').status).not.toBe(0);
    expect(await f.state()).toMatchObject({ inProgress: 'a merge' });
    expect(await f.group(T)).toMatchObject({ conflicted: true });
    const r = await f.approve([T], 'Timeline');
    expect(r).toMatchObject({ status: 409, json: { error: expect.stringContaining('A merge is in progress') } });
    expect(f.g('diff', '--name-only', '--diff-filter=U')).toBe(T);
    expect((await f.view()).counts.approvals).toBe(0);
    f.g('merge', '--abort');
  });

  it.runIf(process.platform === 'win32')('after a case-only rename the commit goes to the spelling git tracks, never "no commit needed"', async () => {
    const f = fixture();
    const was = '03 - Projects/Idea.md', now = '03 - Projects/idea.md';
    fs.writeFileSync(f.abs(was), '# Idea\n');
    f.g('add', '--', was);
    f.g('commit', '-q', '-m', 'Idea');
    fs.renameSync(f.abs(was), `${f.abs(was)}.tmp`);
    fs.renameSync(`${f.abs(was)}.tmp`, f.abs(now));
    f.agent(now, '- spelled in lower case on disk now');
    const listed = await f.group(was);
    expect(listed).toMatchObject({ path: was, changes: [{ path: now }] });
    const r = await f.approve([was], 'Idea');
    expect(r.json.approval.commit).toMatchObject({ state: 'committed', paths: [was] });
    expect(f.headText(was)).toContain('- spelled in lower case on disk now');
  });

  it('runGit settles at the time limit, and when git exits while a process it started holds the pipes', async () => {
    const f = fixture();
    let t = Date.now();
    const stuck = await runGit(f.repoDir, ['-c', 'alias.wait=!sleep 6', 'wait'], { timeoutMs: 800 });
    expect(stuck).toMatchObject({ ok: false, timedOut: true });
    expect(Date.now() - t).toBeLessThan(4000);
    t = Date.now();
    const held = await runGit(f.repoDir, ['-c', 'alias.bg=!sleep 6 & echo started', 'bg'], { timeoutMs: 10_000 });
    expect(held.out).toContain('started');
    expect(held.timedOut).toBeUndefined();
    expect(Date.now() - t).toBeLessThan(4000);
  });

  it('GIT_DIR and the like in the environment never point a call at another repository', async () => {
    const f = fixture();
    const other = fs.mkdtempSync(path.join(os.tmpdir(), 'aos-vcgit-other-'));
    const saved = { GIT_DIR: process.env.GIT_DIR, GIT_WORK_TREE: process.env.GIT_WORK_TREE, GIT_INDEX_FILE: process.env.GIT_INDEX_FILE };
    try {
      makeRepo(other, false);
      Object.assign(process.env, { GIT_DIR: path.join(other, '.git'), GIT_WORK_TREE: other, GIT_INDEX_FILE: path.join(other, '.git', 'index') });
      expect(await vaultGitState(f.vault)).toMatchObject({ repo: true, top: path.resolve(f.vault), branch: 'main' });
      f.agent(T, '- 10th: landed.');
      expect((await f.approve([T], 'Timeline')).json.approval.commit).toMatchObject({ state: 'committed' });
    } finally {
      for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
      fs.rmSync(other, { recursive: true, force: true });
    }
    expect(f.headText(T)).toContain('- 10th: landed.');
  });

  it('a long listing with multi-byte names is read whole', async () => {
    const f = fixture();
    const names = Array.from({ length: 150 }, (_, i) => `Inbox/Résumé ${i} — 日本語のノート.md`);
    for (const n of names) { fs.mkdirSync(path.dirname(f.abs(n)), { recursive: true }); fs.writeFileSync(f.abs(n), `# ${n}\n`); }
    const v = await f.view();
    const listed = new Set(v.notes.map((n: { path: string }) => n.path));
    expect(names.filter((n) => !listed.has(n))).toEqual([]);
  });
});

describe('push, the owner\'s own click', () => {
  it('shows how many commits are ahead of the upstream, pushes with his proof only, and moves the remote', async () => {
    const f = fixture();
    const bare = fs.mkdtempSync(path.join(os.tmpdir(), 'aos-vcgit-remote-'));
    try {
      makeBareRepo(bare);
      f.g('remote', 'add', 'origin', bare);
      f.g('push', '-q', '-u', 'origin', 'main');
      expect(await f.state()).toMatchObject({ repo: true, branch: 'main', upstream: 'origin/main', ahead: 0, behind: 0, topIsVault: true });
      f.agent(T, '- 10th: landed.');
      await f.approve([T], 'Timeline');
      const s = await f.state();
      expect(s).toMatchObject({ upstream: 'origin/main', ahead: 1 });
      expect(s.pushForeign).toBeUndefined();
      const remoteBefore = git(bare, 'rev-parse', 'main');
      for (const headers of [{ ...f.page, ...NO_PAGE_KEY }, { origin: ORIGIN }, { 'x-agentic-os-approval': f.ctx.orchestration.approvalToken }]) expect((await call(f.app, 'POST', '/api/vault/changes/push', {}, headers)).status).toBe(403);
      expect(git(bare, 'rev-parse', 'main')).toBe(remoteBefore);
      const pushed = await call(f.app, 'POST', '/api/vault/changes/push', {}, f.page);
      expect(pushed).toMatchObject({ status: 200, json: { ok: true } });
      expect(git(bare, 'rev-parse', 'main')).toBe(f.g('rev-parse', 'HEAD'));
      expect(await f.state()).toMatchObject({ ahead: 0 });
    } finally { fs.rmSync(bare, { recursive: true, force: true }); }
  });

  it('no upstream: nothing about pushing, and a push says so without running one', async () => {
    const f = fixture();
    const s = await f.state();
    expect(s).toMatchObject({ repo: true, branch: 'main' });
    expect(s.upstream).toBeUndefined();
    expect(s.ahead).toBeUndefined();
    expect((await call(f.app, 'POST', '/api/vault/changes/push', {}, f.page)).json).toMatchObject({ ok: false, message: expect.stringContaining('no upstream') });
  });
});

describe('where the vault lies', () => {
  it('not a repository: approvals stay in the app, kept, never committed and never a repository made', async () => {
    const f = fixture({ repo: false });
    expect(await f.state()).toEqual({ repo: false });
    f.agent(T, '- 10th: landed.');
    const v = await f.view();
    expect(v.mode).toBe('app');
    const r = await f.approve([T], 'Timeline');
    expect(r.status).toBe(200);
    expect(r.json.approval.commit).toMatchObject({ state: 'kept' });
    expect(fs.existsSync(path.join(f.vault, '.git'))).toBe(false);
    expect((await call(f.app, 'POST', `/api/vault/changes/approvals/${r.json.approval.id}/commit`, {}, f.page))).toMatchObject({ status: 409, json: { error: expect.stringContaining('kept in Lattice Aspect only') } });
  });

  it('inside a larger repository that tracks the vault: committed by the path git knows; Push says how many commits it sends and how many are not this panel\'s', async () => {
    const f = fixture({ repo: 'parent' });
    expect(await vaultRepo(f.vault)).toMatchObject({ top: path.resolve(f.repoDir), prefix: 'vault' });
    const bare = fs.mkdtempSync(path.join(os.tmpdir(), 'aos-vcgit-remote-'));
    try {
      makeBareRepo(bare);
      f.g('remote', 'add', 'origin', bare);
      f.g('push', '-q', '-u', 'origin', 'main');
      fs.writeFileSync(path.join(f.repoDir, 'not-the-vault.txt'), 'x\n');
      f.g('add', '--', 'not-the-vault.txt');
      f.g('commit', '-q', '-m', 'Something else in the repository');
      f.agent(T, '- 10th: landed.');
      const r = await f.approve([T], 'Timeline');
      expect(r.json.approval.commit).toMatchObject({ state: 'committed', paths: [`vault/${T}`] });
      expect(f.g('show', '--name-only', '--format=', 'HEAD')).toBe(`vault/${T}`);
      expect(await f.state()).toMatchObject({ topIsVault: false, ahead: 2, pushForeign: 1 });
    } finally { fs.rmSync(bare, { recursive: true, force: true }); }
  });

  it('never a larger repository with no commit yet, one that tracks nothing of the vault, or one whose top is the home folder', async () => {
    const f = fixture({ repo: false });
    const parent = path.dirname(f.vault);
    makeRepo(parent, false);
    expect(await vaultRepo(f.vault)).toMatchObject({ outside: path.resolve(parent), why: 'it has no commit yet' });
    fs.writeFileSync(path.join(parent, 'readme.txt'), 'x\n');
    git(parent, 'add', '--', 'readme.txt');
    git(parent, 'commit', '-q', '-m', 'Not the vault');
    expect(await vaultRepo(f.vault)).toMatchObject({ outside: path.resolve(parent), why: 'it tracks nothing in the vault folder' });
    expect(await f.state()).toMatchObject({ repo: false, outside: path.resolve(parent), outsideWhy: 'it tracks nothing in the vault folder' });
    f.agent(T, '- 10th: landed.');
    const head = git(parent, 'rev-parse', 'HEAD');
    expect((await f.approve([T], 'Timeline')).json.approval.commit).toMatchObject({ state: 'kept' });
    expect(git(parent, 'rev-parse', 'HEAD')).toBe(head);
    git(parent, 'add', '-A');
    git(parent, 'commit', '-q', '-m', 'Now the vault too');
    const spy = vi.spyOn(os, 'homedir').mockReturnValue(parent);
    try {
      expect(await vaultRepo(f.vault)).toMatchObject({ outside: path.resolve(parent), why: 'its top folder is your home folder' });
    } finally { spy.mockRestore(); }
  });

});

describe('changes made directly while a Trusted agent\'s turn ran, with git', () => {
  it('attach to the note git lists and say what their record says; what no record explains stays changed outside Lattice Aspect', async () => {
    const f = fixture();
    const byOne = directChange(f.ctx, f.vault, A, 'changed', `${FILES[A]}- by Claude\n`, { during: [TURN_A], by: [TURN_A] });
    fs.appendFileSync(f.abs(A), '- typed in Obsidian afterwards\n');
    const together = directChange(f.ctx, f.vault, T, 'changed', `${FILES[T]}- nobody named it\n`, { during: [TURN_A, TURN_B] });
    const created = directChange(f.ctx, f.vault, N, 'created', '# New idea\n', { during: [TURN_B], by: [TURN_B] });
    const gone = directChange(f.ctx, f.vault, 'Other.md', 'removed', null, { during: [TURN_A], unfinished: true });
    const v = await f.view();
    expect(v.mode).toBe('git');
    const group = (p: string) => v.notes.find((n: { path: string }) => n.path === p);
    expect(group(A)).toMatchObject({ source: 'git', mark: 'changed', outside: 'after', changes: [{ id: byOne.id, state: 'edited-directly', who: { kind: 'agent', id: TURN_A.id } }] });
    expect(group(T)).toMatchObject({ mark: 'changed', changes: [{ id: together.id, state: 'during-turn', who: { kind: 'other', name: 'Changed while Claude · Builder and Grok · Scout ran at once (who changed it cannot be told)' } }] });
    expect(group(T).outside).toBeUndefined();
    expect(group(N)).toMatchObject({ mark: 'new', changes: [{ id: created.id, kind: 'new-note', who: { kind: 'agent', id: TURN_B.id } }] });
    expect(group('Other.md')).toMatchObject({ mark: 'removed', changes: [{ id: gone.id, kind: 'removed', who: { kind: 'other', name: 'Changed since the turn of Claude · Builder that did not finish (who changed it cannot be told)' } }] });
    expect(group('Other.md').outside).toBeUndefined();
    const r = await f.approve([A, T, N, 'Other.md'], 'What the turns did');
    expect(r.json.approval.commit).toMatchObject({ state: 'committed' });
    const agents = (p: string) => r.json.approval.notes.find((n: { path: string }) => n.path === p).agents;
    expect(agents(A)).toEqual(['Claude · Builder', 'outside Lattice Aspect']);
    expect(agents(T)).toEqual(['Changed while Claude · Builder and Grok · Scout ran at once (who changed it cannot be told)']);
    expect(agents(N)).toEqual(['Grok · Scout']);
    expect(f.g('show', '--name-status', '--format=', 'HEAD').split('\n').sort()).toEqual([`A\t${N}`, `D\tOther.md`, `M\t${A}`, `M\t${T}`].sort());
    expect((await f.view()).notes).toEqual([]);
  });

  it('Discard here and an Undo in Memory review agree: back to what HEAD holds, or one row telling the undo of a committed change', async () => {
    const f = fixture();
    const one = directChange(f.ctx, f.vault, A, 'changed', `${FILES[A]}- by Claude\n`, { during: [TURN_A], by: [TURN_A] });
    const g = (await f.view()).notes.find((n: { path: string }) => n.path === A);
    expect((await call(f.app, 'POST', '/api/vault/changes/discard', { path: A, hash: g.current.hash, changes: [one.id] }, f.page)).status).toBe(200);
    expect(f.note(A)).toBe(FILES[A]);
    expect((await f.view()).notes).toEqual([]);
    expect(() => f.ctx.memory.undo(one.id)).toThrow(/undone already/);
    const two = directChange(f.ctx, f.vault, T, 'changed', `${FILES[T]}- during a turn\n`, { during: [TURN_B] });
    expect((await f.approve([T], 'Timeline')).json.approval.commit).toMatchObject({ state: 'committed' });
    f.ctx.memory.undo(two.id);
    const after = await f.view();
    expect(after.notes).toHaveLength(1);
    expect(after.notes[0]).toMatchObject({ path: T, changes: [{ id: two.id, state: 'undone' }] });
    expect(after.notes[0].outside).toBeUndefined();
    expect((await call(f.app, 'POST', '/api/vault/changes/discard', { path: T, hash: after.notes[0].current.hash, changes: [two.id] }, f.page))).toMatchObject({ status: 409, json: { error: expect.stringContaining('undo of a change you committed') } });
  });
});

// The second review (cd1f20a): git moving under an approval (his own commits, hooks, a held index, a detached HEAD), line
// endings, git reads that fail or are cut, notes git does not track, an unmerged note with no merge, and Push's tip.
// hooks on Windows start a shell each time, and the index retries take about two seconds: these run long under load
describe('git moving under an approval, and git reads that fail', { timeout: 60_000 }, () => {
  it('N1: Commit again refuses a note he committed himself since he approved it; its changes are back under Changes for a fresh approval', async () => {
    const f = fixture();
    f.agent(T, '- T1: approved');
    const refuse = hook(f.repoDir, 'exit 1');
    const first = await f.approve([T], 'T1');
    refuse();
    expect(first.json.approval.commit).toMatchObject({ state: 'failed' });
    // his own commit of the note (GitHub Desktop, say), with newer text, lands between the approval and Commit again
    fs.appendFileSync(f.abs(T), '- typed and committed by him\n');
    f.g('commit', '-q', '-am', 'His own commit');
    const head = f.g('rev-parse', 'HEAD');
    const again = await call(f.app, 'POST', `/api/vault/changes/approvals/${first.json.approval.id}/commit`, {}, f.page);
    expect(again.status).toBe(200);
    expect(again.json.approval.commit).toMatchObject({ state: 'stale', paths: [T], message: expect.stringContaining('was committed elsewhere since you approved it') });
    expect(again.json.approval.commit.message).toContain('Nothing was committed');
    expect(f.g('rev-parse', 'HEAD')).toBe(head);
    expect(f.headText(T)).toContain('- typed and committed by him');
    // it waits for nothing now: not committed again, not discarded from History
    expect((await call(f.app, 'POST', `/api/vault/changes/approvals/${first.json.approval.id}/commit`, {}, f.page)).status).toBe(409);
    expect(await call(f.app, 'POST', `/api/vault/changes/history/${first.json.approval.id}/discard`, { path: T }, f.page)).toMatchObject({ status: 409, json: { error: expect.stringContaining('back under Changes') } });
    // the note's next change is listed for a fresh approval, never as approved or waiting
    const later = f.agent(T, '- T2: after his commit');
    const g = await f.group(T);
    expect(g.pending).toBeUndefined();
    expect(g.changes.map((c: { id: string }) => c.id)).toContain(later.id);
    expect((await f.approve([T], 'T2')).json.approval.commit).toMatchObject({ state: 'committed' });
    expect(f.headText(T)).toContain('- typed and committed by him');
    expect(f.headText(T)).toContain('- T2: after his commit');
  });

  it('N1: commitBlobs commits nothing when HEAD no longer holds the version the approval was made over', async () => {
    const f = fixture();
    fs.appendFileSync(f.abs(T), '- typed\n');
    const blob = f.g('hash-object', '-w', '--', T), was = f.g('rev-parse', `HEAD:${T}`), head = f.g('rev-parse', 'HEAD');
    expect(await commitBlobs(f.vault, [{ repoPath: T, blob, beforeBlob: '0'.repeat(40) }], 'Stale', undefined)).toMatchObject({ state: 'stale', paths: [T] });
    expect(f.g('rev-parse', 'HEAD')).toBe(head);
    expect(await commitBlobs(f.vault, [{ repoPath: T, blob, beforeBlob: was }], 'Fresh', undefined)).toMatchObject({ state: 'committed', paths: [T] });
  });

  it('N2: a pre-commit hook that stages more: the approval says the commit holds more than he approved, and the index is set to what HEAD holds', async () => {
    const f = fixture();
    f.agent(T, '- approved');
    const off = hook(f.repoDir, `printf '%s\\n' '- added by the hook' >> "${T}" && git add -- "${T}"`);
    const r = await f.approve([T], 'With a hook');
    off();
    expect(r.json.approval.commit).toMatchObject({ state: 'committed', differs: [T], warning: expect.stringContaining('a pre-commit hook changed it while git committed') });
    expect(f.headText(T)).toContain('- added by the hook');
    expect(f.g('ls-files', '-s', '--', T).split(/\s+/)[1]).toBe(f.g('rev-parse', `HEAD:${T}`));
    expect(f.g('diff', '--cached', '--name-only')).toBe('');
    expect(f.g('status', '--porcelain=v1', '--', T)).toBe('');
  });

  it('N3: the real index held by another program: the commit is made, the approval keeps what is left, and Finish sets it once free', async () => {
    const f = fixture();
    f.agent(T, '- approved');
    const lock = path.join(f.repoDir, '.git', 'index.lock');
    fs.writeFileSync(lock, '');
    let r: Awaited<ReturnType<typeof f.approve>>;
    try { r = await f.approve([T], 'Locked'); } finally { fs.rmSync(lock, { force: true }); }
    const id = r.json.approval.id;
    expect(r.json.approval.commit).toMatchObject({ state: 'committed', indexPending: [T], warning: expect.stringContaining('Finish it from History') });
    expect(r.json.approval.commit.warning).toContain('a commit made in GitHub Desktop or a terminal would take that note back');
    // until it is finished the index holds the version before the commit: a staged revert
    expect(f.g('diff', '--cached', '--name-only')).toBe(T);
    expect((await call(f.app, 'POST', `/api/vault/changes/approvals/${id}/index`, {}, { origin: ORIGIN })).status).toBe(403);
    const done = await call(f.app, 'POST', `/api/vault/changes/approvals/${id}/index`, {}, f.page);
    expect(done.status).toBe(200);
    expect(done.json.left).toEqual([]);
    expect(done.json.approval.commit).toMatchObject({ state: 'committed', hash: r.json.approval.commit.hash });
    expect(done.json.approval.commit.indexPending).toBeUndefined();
    expect(done.json.approval.commit.warning).toBeUndefined();
    expect(f.g('diff', '--cached', '--name-only')).toBe('');
    expect(f.g('status', '--porcelain=v1')).toBe('');
    expect((await call(f.app, 'POST', `/api/vault/changes/approvals/${id}/index`, {}, f.page)).status).toBe(409);
  });

  it('N4: a detached HEAD and a bisect in progress are refused with the reason, Commit again included', async () => {
    const f = fixture();
    f.agent(T, '- approved');
    const refuse = hook(f.repoDir, 'exit 1');
    const first = await f.approve([T], 'T');
    refuse();
    expect(first.json.approval.commit).toMatchObject({ state: 'failed' });
    f.g('checkout', '-q', '--detach');
    expect(await vaultGitState(f.vault)).toMatchObject({ repo: true, detached: true });
    const head = f.g('rev-parse', 'HEAD');
    const again = await call(f.app, 'POST', `/api/vault/changes/approvals/${first.json.approval.id}/commit`, {}, f.page);
    expect(again.json.approval.commit).toMatchObject({ state: 'failed', message: expect.stringContaining('HEAD is detached') });
    f.agent(A, '- another');
    expect(await f.approve([A], 'A')).toMatchObject({ status: 409, json: { error: expect.stringContaining('HEAD is detached') } });
    expect(f.g('rev-parse', 'HEAD')).toBe(head);
    f.g('checkout', '-q', 'main');
    f.g('bisect', 'start');
    try {
      expect(await vaultGitState(f.vault)).toMatchObject({ inProgress: 'a bisect' });
      expect(await f.approve([A], 'A')).toMatchObject({ status: 409, json: { error: expect.stringContaining('A bisect is in progress') } });
      expect(f.g('rev-parse', 'HEAD')).toBe(head);
    } finally { f.g('bisect', 'reset'); }
  });

  it('N5: with git converting line endings, the app\'s own change is compared like with like and not labelled as made outside Lattice Aspect', async () => {
    const f = fixture();
    f.g('config', '--local', 'core.autocrlf', 'true');
    // the notes on disk as a checkout with autocrlf writes them: Windows line endings, while HEAD holds Unix ones
    for (const p of Object.keys(FILES)) fs.rmSync(f.abs(p));
    f.g('checkout', '--', '.');
    for (const [p, text] of Object.entries(FILES)) expect(f.note(p)).toBe(text.replace(/\n/g, '\r\n'));
    expect(f.g('status', '--porcelain=v1')).toBe('');
    f.agent(A, '- Weighted routing landed');
    const g = await f.group(A);
    expect(g).toMatchObject({ source: 'git', mark: 'changed', changes: [{ who: { kind: 'agent', title: 'Builder' } }] });
    expect(g.headUnknown).toBeUndefined();
    expect(g.outside).toBeUndefined();
    expect((await f.view()).gitProblem).toBeUndefined();
    expect((await f.diff(A)).before.text).toBe(FILES[A]!.replace(/\n/g, '\r\n'));
    // a note the app has no record of: HEAD's side is read for its diff, as a checkout writes it
    fs.appendFileSync(f.abs(T), '- typed in Obsidian\r\n');
    expect(await f.group(T)).toMatchObject({ outside: 'all', changes: [] });
    expect((await f.diff(T)).before.text).toBe(FILES[T]!.replace(/\n/g, '\r\n'));
  });

  it('N6/N8: a git read cut at its limit is never shown as a state; over the note limit the cut is said', async () => {
    const f = fixture();
    const big = 'Big.md';
    fs.writeFileSync(f.abs(big), `# Big\n\n${'x'.repeat(4000)}\n`);
    f.g('add', '--', big);
    f.g('commit', '-q', '-m', 'Big');
    f.agent(big, '- one more line');
    const limits = GIT_LIMITS as { outputBytes: number }, was = limits.outputBytes;
    limits.outputBytes = 1000;
    try {
      // output over the limit is never ok, even in one piece
      expect(await runGit(f.repoDir, ['cat-file', '-p', `HEAD:${big}`], { timeoutMs: 8000 })).toMatchObject({ ok: false, cut: true });
      const v = await f.view();
      expect(v.gitProblem).toMatch(/could not read the last commit's versions/);
      const g = v.notes.find((n: { path: string }) => n.path === big);
      expect(g).toMatchObject({ mark: 'changed', headUnknown: true });
      expect(g.outside).toBeUndefined();
      expect((await f.diff(big)).note).toMatch(/could not read the last commit's version of this note/);
      expect(await f.approve([big], 'Big')).toMatchObject({ status: 409, json: { error: expect.stringContaining('could not read the last commit') } });
    } finally { limits.outputBytes = was; }
    expect((await f.view()).gitProblem).toBeUndefined();
    expect(await f.group(big)).toMatchObject({ mark: 'changed', changes: [{ who: { kind: 'agent' } }] });
    const lim = VAULT_CHANGES_LIMITS as { notes: number }, n0 = lim.notes;
    lim.notes = 2;
    try {
      fs.appendFileSync(f.abs(A), 'typed\n');
      fs.appendFileSync(f.abs(T), 'typed\n');
      const v = await f.view();
      expect(v.notes).toHaveLength(2);
      expect(v.cut).toEqual({ shown: 2, total: 3 });
    } finally { lim.notes = n0; }
    expect((await f.view()).cut).toBeUndefined();
  });

  it('N7: the app\'s changes to notes git does not track are listed, kept in Lattice Aspect and never committed', async () => {
    const f = fixture();
    fs.writeFileSync(f.abs('.gitignore'), '03 - Projects/Private/\n');
    f.g('add', '--', '.gitignore');
    f.g('commit', '-q', '-m', 'Ignore a folder');
    const P = '03 - Projects/Private/Plan.md';
    f.agent(P, '# Plan\n\nKept out of git.\n', { create: true });
    f.agent(T, '- tracked');
    expect(await f.group(P)).toMatchObject({ untracked: true, changes: [{ path: P }] });
    expect((await f.diff(P)).note).toMatch(/Git does not track this note/);
    const r = await f.approve([P, T], 'Both');
    expect(r.json.approval.commit).toMatchObject({ state: 'committed', paths: [T] });
    expect(r.json.approval.notes.find((n: { path: string }) => n.path === P)).toMatchObject({ untracked: true });
    expect(f.g('show', '--name-only', '--format=', 'HEAD')).toBe(T);
    expect(await f.group(P)).toBeUndefined();
    f.agent(P, '- more');
    const head = f.g('rev-parse', 'HEAD');
    expect((await f.approve([P], 'Private')).json.approval.commit).toMatchObject({ state: 'kept' });
    expect(f.g('rev-parse', 'HEAD')).toBe(head);
    expect(await f.group(P)).toBeUndefined();
  });

  it('N9: a note left unmerged by a stash that did not apply cleanly is refused, with no merge recorded', async () => {
    const f = fixture();
    fs.appendFileSync(f.abs(T), '- stashed line\n');
    f.g('stash', '-q');
    fs.appendFileSync(f.abs(T), '- committed line\n');
    f.g('commit', '-q', '-am', 'Committed');
    expect(tryGit(f.repoDir, 'stash', 'pop').status).not.toBe(0);
    expect((await vaultGitState(f.vault)).inProgress).toBeUndefined();
    expect(await f.group(T)).toMatchObject({ conflicted: true });
    const head = f.g('rev-parse', 'HEAD');
    expect(await f.approve([T], 'T')).toMatchObject({ status: 409, json: { error: expect.stringContaining('conflicted (unmerged)') } });
    expect(f.g('diff', '--name-only', '--diff-filter=U')).toBe(T);
    expect(f.g('rev-parse', 'HEAD')).toBe(head);
  });

  it('N10: a push with the tip he was shown is refused when commits were made since, with the new count; no other field is taken', async () => {
    const f = fixture();
    const bare = fs.mkdtempSync(path.join(os.tmpdir(), 'aos-vcgit-remote-'));
    try {
      makeBareRepo(bare);
      f.g('remote', 'add', 'origin', bare);
      f.g('push', '-q', '-u', 'origin', 'main');
      f.agent(T, '- 10th: landed.');
      await f.approve([T], 'Timeline');
      const shown = await f.state();
      expect(shown).toMatchObject({ ahead: 1, head: expect.stringMatching(/^[0-9a-f]{12}$/) });
      // his own commit lands after he looked
      fs.appendFileSync(f.abs(A), '- his\n');
      f.g('commit', '-q', '-am', 'His own');
      const remote = git(bare, 'rev-parse', 'main');
      const refused = await call(f.app, 'POST', '/api/vault/changes/push', { tip: shown.head }, f.page);
      expect(refused).toMatchObject({ status: 200, json: { ok: false, moved: true, message: expect.stringContaining('Push would now send 2 commits to origin/main, 1 of them made outside this panel') } });
      expect(git(bare, 'rev-parse', 'main')).toBe(remote);
      for (const body of [{ tip: shown.head, remote: 'elsewhere' }, { tip: '--force' }, { tip: 'HEAD' }, { refspec: 'main:other' }]) expect((await call(f.app, 'POST', '/api/vault/changes/push', body, f.page)).status, JSON.stringify(body)).toBe(400);
      expect(git(bare, 'rev-parse', 'main')).toBe(remote);
      const now = f.g('rev-parse', 'HEAD');
      expect(await call(f.app, 'POST', '/api/vault/changes/push', { tip: now.slice(0, 12) }, f.page)).toMatchObject({ status: 200, json: { ok: true } });
      expect(git(bare, 'rev-parse', 'main')).toBe(now);
    } finally { fs.rmSync(bare, { recursive: true, force: true }); }
  });
});
