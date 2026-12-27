import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { afterEach, expect, it, vi } from 'vitest';
vi.mock('../agents/managed/windows-process.js', () => ({ inspectWindowsProcess: () => { throw Error('HOST PROCESS ACCESS FORBIDDEN IN TEAM FIXTURES'); } }));
vi.mock('../providers/common.js', async original => ({ ...await original<object>(), endOwnedChild: () => { throw Error('BARE PID TERMINATION FORBIDDEN'); } }));
import type { ProcessInspector } from '../agents/managed/custody.js';
import { ManagedSessions } from '../agents/managed/service.js';
import { RoomService } from '../orchestration/rooms.js';
import { WorktreeService } from '../orchestration/worktrees.js';
import type { RuntimeAdapter, RuntimeHandle, RuntimeSink, RuntimeSpec } from '../agents/managed/contract.js';
import type { Backend, OwnedProcessIdentity } from '../../shared/unified.js';
import { testApp, waitFor } from './helpers.js';

/**
 * Concurrent team execution (2026-10-10): independent assignments run at once, writers never share a folder (the custody
 * fence), editing teammates work side by side in their own git worktrees, and reviewed changes come back through a
 * three-way integration that never overwrites another teammate's work or the user's uncommitted changes.
 */
const identity: OwnedProcessIdentity = { pid: 700301, createdAt: '133700000000000301', executable: 'C:\\synthetic\\runtime.exe' };
class ScriptedRuntime implements RuntimeAdapter {
  id = 'concurrency-scripted'; received: RuntimeSpec[] = []; starts: Array<{ id: string; at: number }> = []; ends: Array<{ id: string; at: number }> = [];
  hold = false;
  // a turn started before a release that is still before its input runs once it gets there (send speed, 2026-11-12: its
  // input waits for the checks joined in beforeSubmit); a turn started after it is held as before
  private released = new Set<string>();
  private replies = new Map<string, string[]>(); private effects = new Map<string, Array<(cwd: string) => void>>(); private held: Array<() => void> = [];
  constructor(readonly provider: Backend) {}
  script(sessionId: string, ...replies: string[]) { this.replies.set(sessionId, [...(this.replies.get(sessionId) ?? []), ...replies]); }
  /** What the "agent" does to files in its own working folder during its next turn. */
  effect(sessionId: string, fn: (cwd: string) => void) { this.effects.set(sessionId, [...(this.effects.get(sessionId) ?? []), fn]); }
  texts(sessionId: string) { return this.received.filter(s => s.osId === sessionId).map(s => s.text); }
  release() { for (const spec of this.received) this.released.add(spec.actionId); for (const run of this.held.splice(0)) run(); }
  start(spec: RuntimeSpec, sink: RuntimeSink): RuntimeHandle {
    this.received.push(spec); this.starts.push({ id: spec.osId, at: Date.now() });
    let finish!: (r: Awaited<RuntimeHandle['done']>) => void, exit!: () => void;
    const done = new Promise<Awaited<RuntimeHandle['done']>>(r => { finish = r; }), exited = new Promise<void>(r => { exit = r; });
    const run = () => {
      this.effects.get(spec.osId)?.shift()?.(spec.cwd);
      const reply = this.replies.get(spec.osId)?.shift() ?? `${this.provider} reply`;
      this.ends.push({ id: spec.osId, at: Date.now() });
      sink.event({ kind: 'text', text: reply, nativeTurnId: `turn-${spec.actionId}` }); finish({ state: 'finished' }); exit();
    };
    // as every real adapter does, nothing is submitted (and so nothing changed) before beforeSubmit, which since 2026-11-12
    // (send speed) joins the checks begun beside the runtime's start, the "before" look among them
    sink.process?.(identity);
    void (async () => {
      try { await sink.beforeSubmit?.(); } catch (error) { finish({ state: 'failed', error: (error as Error).message }); exit(); return; }
      sink.stage?.('submission-begun'); sink.identified?.(spec.nativeId ?? `native-${this.provider}-${spec.osId}`); sink.acknowledged(`turn-${spec.actionId}`);
      if (this.hold && !this.released.has(spec.actionId)) this.held.push(run); else setTimeout(run, 5);
    })();
    return { generation: spec.generation!, done, exited, cleanupCause: () => 'cooperative', close: async () => { finish({ state: 'unknown' }); exit(); }, interrupt: async () => { finish({ state: 'interrupted' }); exit(); return 'fixture'; } };
  }
}
const block = (...actions: unknown[]) => `\n\n\`\`\`agentic-os-actions\n${JSON.stringify(actions)}\n\`\`\``;
const git = (cwd: string, ...args: string[]) => execFileSync('git', ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@localhost', ...args], { cwd, encoding: 'utf8', windowsHide: true, timeout: 30_000 }).trim();
const cleanup: Array<() => Promise<void> | void> = [];
afterEach(async () => { for (const close of cleanup.splice(0)) await close(); });

const CALC = "'use strict';\n// Arithmetic helpers.\nfunction add(a, b) { return a + b; }\nfunction subtract(a, b) { return a - b; }\n\nmodule.exports = { add, subtract };\n";

interface Member { handle: string; provider: Backend; policy: 'workspace' | 'review'; isolate?: boolean }
async function fixture(opts: { members: Member[]; parallel?: number; git?: boolean }) {
  const h = testApp(); void h.ctx.rooms.stop();
  h.config.appRoot = path.join(h.root, 'application'); fs.mkdirSync(h.config.appRoot);
  const cwd = path.join(h.root, 'work'); fs.mkdirSync(cwd);
  if (opts.git !== false) {
    fs.writeFileSync(path.join(cwd, 'calc.js'), CALC);
    fs.writeFileSync(path.join(cwd, 'strings.js'), "'use strict';\nfunction capitalize(s) { return s ? s[0].toUpperCase() + s.slice(1) : s; }\nmodule.exports = { capitalize };\n");
    fs.writeFileSync(path.join(cwd, 'README.md'), '# Fixture\n');
    fs.writeFileSync(path.join(cwd, '.gitignore'), 'secret.env\nnode_modules/\n');
    git(cwd, 'init', '-q', '-b', 'main'); git(cwd, 'add', '-A'); git(cwd, 'commit', '-q', '-m', 'baseline');
    // The user's own uncommitted and untracked work, and an ignored local secret.
    fs.appendFileSync(path.join(cwd, 'README.md'), 'Uncommitted user note.\n');
    fs.writeFileSync(path.join(cwd, 'notes.txt'), 'untracked user file\n');
    fs.writeFileSync(path.join(cwd, 'secret.env'), 'TOKEN=never-copied\n');
  }
  h.ctx.store.state.projects.push({ id: 'cc-project', name: 'Concurrency project', rootPath: cwd, archived: false } as any);
  const worktrees = new WorktreeService({ root: path.join(h.root, 'worktrees') });
  const claude = new ScriptedRuntime('claude'), codex = new ScriptedRuntime('codex'), rt = (p: Backend) => (p === 'claude' ? claude : codex);
  const managed = new ManagedSessions({ config: h.config, store: h.ctx.store, providers: h.ctx.providers, operations: h.ctx.orchestration.store, files: h.ctx.files, notes: h.ctx.notes, worktrees, adapters: { claude, codex }, checkWriter: async () => undefined, inspectProcess: (async () => ({ state: 'gone' })) as ProcessInspector });
  h.ctx.agents.managed = managed;
  const teamKey = `team-${randomUUID()}`, sessions: Record<string, ReturnType<ManagedSessions['create']>> = {};
  for (const m of opts.members) {
    const workRoot = m.isolate ? (await worktrees.ensure({ projectRoot: cwd, teamKey, handle: m.handle })).cwd : undefined;
    sessions[m.handle] = managed.create({ provider: m.provider, title: m.handle, projectId: 'cc-project', idempotencyKey: randomUUID(), ...(workRoot ? { workRoot } : {}), config: { model: `${m.provider}-fixture`, policy: m.policy, trustRuntime: true } });
  }
  const dataDir = path.join(h.root, 'rooms-data');
  const open = () => { const r = new RoomService({ floor: 'addressed', dataDir, managed, drafts: h.ctx.drafts, files: h.ctx.files, notes: h.ctx.notes, worktrees, projects: () => h.ctx.store.state.projects, custodyWaitMs: 1500 }); r.start(); return r; };
  let rooms = open();
  cleanup.push(async () => { claude.hold = false; codex.hold = false; claude.release(); codex.release(); await rooms.stop(); await managed.shutdown(); managed.detachForQuit(false); });
  const snap = rooms.teams.create({ idempotencyKey: teamKey, name: 'Concurrency team', objective: 'Grow calc.js and strings.js.', parallel: opts.parallel, participants: opts.members.map(m => ({ sessionId: sessions[m.handle]!.id, handle: m.handle, role: m.policy === 'workspace' ? 'Builder' : 'Reviewer' })) });
  const teamId = snap.team.id;
  return {
    h, managed, claude, codex, rt, worktrees, sessions, cwd, teamId, room: snap.team.conversations[0]!, teamKey,
    get rooms() { return rooms; },
    snap: () => rooms.teams.snapshot(teamId),
    task: (title: string, owner: string, extra: Record<string, unknown> = {}) => rooms.teams.createTask(teamId, { key: randomUUID(), title, owner, ...extra }),
    run: (scope: Record<string, unknown> = {}) => rooms.teams.startRun(teamId, { key: randomUUID(), scope }),
    restart: async () => { await rooms.stop(); rooms = open(); return rooms; },
  };
}

it('independent assignments overlap in time: two Codex writers in their own worktrees and a Claude reviewer run at once', async () => {
  const f = await fixture({ members: [{ handle: 'alpha', provider: 'codex', policy: 'workspace', isolate: true }, { handle: 'beta', provider: 'codex', policy: 'workspace', isolate: true }, { handle: 'gamma', provider: 'claude', policy: 'review' }] });
  f.codex.hold = true; f.claude.hold = true;
  f.task('Add multiply', 'alpha', { kind: 'implement' }); f.task('Add lower', 'beta', { kind: 'implement' }); f.task('Survey the module', 'gamma', { kind: 'general' });
  f.run();
  await waitFor(() => f.codex.received.length + f.claude.received.length === 3, 20000);
  // send speed (2026-11-12): each is working once its input went, after the checks begun beside its start were joined
  await waitFor(() => f.snap().participants.every(p => p.state === 'working') || undefined, 20000);
  // All three are inside their turns together: none has finished, and their custody is held at once.
  expect(f.codex.ends.length + f.claude.ends.length).toBe(0);
  const s = f.snap();
  expect(s.schedule).toMatchObject({ parallel: 3, working: 3, queued: 0, isolation: 'worktree' });
  expect(s.participants.map(p => p.state)).toEqual(['working', 'working', 'working']);
  expect(Object.values(s.waits).map(w => w.kind).sort()).toEqual(['running', 'running', 'running']);
  const held = f.managed.custody.unresolved();
  expect(held.map(r => r.access).sort()).toEqual(['read', 'write', 'write']);
  const alpha = f.codex.received.find(r => r.osId === f.sessions.alpha!.id)!, beta = f.codex.received.find(r => r.osId === f.sessions.beta!.id)!;
  expect(alpha.cwd).not.toBe(beta.cwd);
  expect(alpha.text).toContain('Your working folder: ' + alpha.cwd + ', your own git worktree');
  f.codex.release(); f.claude.release();
}, 60000);

it('two writers sharing one folder never overlap: the second waits as a file conflict and starts when the first finishes', async () => {
  const f = await fixture({ git: false, members: [{ handle: 'alpha', provider: 'codex', policy: 'workspace' }, { handle: 'beta', provider: 'claude', policy: 'workspace' }, { handle: 'gamma', provider: 'codex', policy: 'review' }] });
  f.codex.hold = true; f.claude.hold = true;
  f.task('First write', 'alpha'); f.task('Second write', 'beta'); f.task('Read along', 'gamma');
  f.codex.script(f.sessions.alpha!.id, `ok${block({ action: 'complete', task: 'T1', summary: 'written' })}`);
  f.run();
  // The writer and the reader run together; the second writer waits for the folder.
  await waitFor(() => f.codex.received.length === 2, 20000);
  await new Promise(r => setTimeout(r, 1200));
  expect(f.claude.received).toHaveLength(0);
  let s = f.snap();
  expect(s.waits[s.tasks[1]!.id]).toMatchObject({ kind: 'conflict' });
  expect(s.waits[s.tasks[1]!.id]!.text).toContain('writing in the same folder');
  f.codex.release();
  await waitFor(() => f.claude.received.length === 1, 20000);
  s = f.snap();
  expect(s.tasks[0]!.status).toBe('done');
  f.claude.release();
}, 60000);

it('the team limit queues the third assignment as capacity, and raising it starts that work at once', async () => {
  const f = await fixture({ git: false, parallel: 2, members: [{ handle: 'alpha', provider: 'codex', policy: 'review' }, { handle: 'beta', provider: 'codex', policy: 'review' }, { handle: 'gamma', provider: 'claude', policy: 'review' }] });
  f.codex.hold = true; f.claude.hold = true;
  f.task('One', 'alpha'); f.task('Two', 'beta'); f.task('Three', 'gamma');
  f.run();
  await waitFor(() => f.codex.received.length === 2, 20000);
  await new Promise(r => setTimeout(r, 1200));
  expect(f.claude.received).toHaveLength(0);
  let s = f.snap();
  expect(s.schedule).toMatchObject({ parallel: 2, working: 2 });
  expect(s.waits[s.tasks[2]!.id]).toMatchObject({ kind: 'capacity' });
  f.rooms.teams.update(f.teamId, { parallel: 3 });
  await waitFor(() => f.claude.received.length === 1, 20000);
  s = f.snap();
  expect(s.schedule).toMatchObject({ parallel: 3, working: 3 });
  f.codex.release(); f.claude.release();
}, 60000);

it('@all reaches every participant at once in a parallel conversation, and one at a time in a sequential one', async () => {
  const f = await fixture({ git: false, members: [{ handle: 'alpha', provider: 'codex', policy: 'review' }, { handle: 'beta', provider: 'claude', policy: 'review' }] });
  f.codex.hold = true; f.claude.hold = true;
  f.rooms.send(f.room, { idempotencyKey: randomUUID(), text: '@all what do you see?' });
  await waitFor(() => f.codex.received.length === 1 && f.claude.received.length === 1, 20000);
  f.codex.release(); f.claude.release();
  await waitFor(() => !f.snap().busy, 20000);
  f.rooms.setOrdering(f.room, 'sequential');
  f.rooms.send(f.room, { idempotencyKey: randomUUID(), text: '@alpha @beta in turn, please' });
  await waitFor(() => f.codex.received.length === 2, 20000);
  await new Promise(r => setTimeout(r, 1200));
  expect(f.claude.received).toHaveLength(1);
  expect(f.rooms.snapshot(f.room).deliveries.find(d => d.state === 'queued')).toMatchObject({ waitKind: 'sequence' });
  f.codex.release();
  await waitFor(() => f.claude.received.length === 2, 20000);
  // The second participant received the first one's finished reply as quoted context.
  expect(f.claude.texts(f.sessions.beta!.id)[1]).toContain('codex reply');
  f.claude.release();
}, 60000);

it('worktrees start from the exact working state, keep ignored files out, and never touch the user\'s index, HEAD or branch', async () => {
  const f = await fixture({ members: [{ handle: 'alpha', provider: 'codex', policy: 'workspace', isolate: true }] });
  const wt = f.worktrees.describe(f.sessions.alpha!.cwd)!;
  expect(fs.readFileSync(path.join(wt.cwd, 'README.md'), 'utf8')).toContain('Uncommitted user note.');
  expect(fs.readFileSync(path.join(wt.cwd, 'notes.txt'), 'utf8')).toBe('untracked user file\n');
  expect(fs.existsSync(path.join(wt.cwd, 'secret.env'))).toBe(false);
  expect(git(f.cwd, 'rev-parse', '--abbrev-ref', 'HEAD')).toBe('main');
  expect(git(f.cwd, 'status', '--porcelain').split('\n').map(l => l.trim()).sort()).toEqual(['?? notes.txt', 'M README.md']);
  expect(git(f.cwd, 'branch', '--list', 'agentic-os/*')).toContain('agentic-os/');
  const team = f.snap().team;
  expect(team.participants[0]!.workRoot).toMatchObject({ cwd: wt.cwd, branch: wt.branch, base: wt.base });
}, 60000);

it('two teammates change the same file in different places: both integrate by three-way merge, nothing is overwritten, the user\'s note stays', async () => {
  const f = await fixture({ members: [{ handle: 'alpha', provider: 'codex', policy: 'workspace', isolate: true }, { handle: 'beta', provider: 'codex', policy: 'workspace', isolate: true }] });
  f.task('Add multiply at the end', 'alpha', { kind: 'implement' }); f.task('Document the module', 'beta', { kind: 'implement' });
  f.codex.effect(f.sessions.alpha!.id, cwd => fs.writeFileSync(path.join(cwd, 'calc.js'), CALC.replace('\nmodule.exports = { add, subtract };', 'function multiply(a, b) { return a * b; }\n\nmodule.exports = { add, subtract, multiply };')));
  f.codex.effect(f.sessions.beta!.id, cwd => fs.writeFileSync(path.join(cwd, 'calc.js'), CALC.replace('// Arithmetic helpers.', '// Arithmetic helpers for the fixture project, documented by beta.')));
  f.codex.script(f.sessions.alpha!.id, `multiply added${block({ action: 'complete', task: 'T1', summary: 'multiply', files: ['calc.js'] })}`);
  f.codex.script(f.sessions.beta!.id, `documented${block({ action: 'complete', task: 'T2', summary: 'comment', files: ['calc.js'] })}`);
  f.run();
  await waitFor(() => f.snap().team.run?.state === 'finished', 45000);
  const s = f.snap(), calc = fs.readFileSync(path.join(f.cwd, 'calc.js'), 'utf8');
  expect(s.tasks.map(t => t.integration?.state)).toEqual(['integrated', 'integrated']);
  expect(calc).toContain('function multiply(a, b) { return a * b; }');
  expect(calc).toContain('documented by beta.');
  expect(calc).toContain('module.exports = { add, subtract, multiply };');
  expect(s.tasks.flatMap(t => t.integration!.files!.map(x => x.outcome)).sort()).toEqual(['applied', 'merged']);
  expect(fs.readFileSync(path.join(f.cwd, 'README.md'), 'utf8')).toContain('Uncommitted user note.');
  expect(s.team.integrations).toHaveLength(2);
}, 90000);

it('a same-line conflict writes nothing and waits for a visible decision; dependent work waits too', async () => {
  const f = await fixture({ members: [{ handle: 'alpha', provider: 'codex', policy: 'workspace', isolate: true }, { handle: 'beta', provider: 'codex', policy: 'workspace', isolate: true }, { handle: 'gamma', provider: 'claude', policy: 'review' }] });
  f.task('Rename add', 'alpha', { kind: 'implement' }); f.task('Rename add differently', 'beta', { kind: 'implement' });
  // A follow-on task (not a review of T2): it may start only after T2's changes are in the project.
  f.task('Build on the result', 'gamma', { kind: 'general', dependsOn: ['T2'] });
  f.codex.effect(f.sessions.alpha!.id, cwd => fs.writeFileSync(path.join(cwd, 'calc.js'), CALC.replace('function add(a, b) { return a + b; }', 'function add(a, b) { return Number(a) + Number(b); }')));
  f.codex.effect(f.sessions.beta!.id, cwd => fs.writeFileSync(path.join(cwd, 'calc.js'), CALC.replace('function add(a, b) { return a + b; }', 'function add(a, b) { return (a ?? 0) + (b ?? 0); }')));
  f.codex.script(f.sessions.alpha!.id, `done${block({ action: 'complete', task: 'T1', summary: 'Number()' })}`);
  f.codex.script(f.sessions.beta!.id, `done${block({ action: 'complete', task: 'T2', summary: '?? 0' })}`);
  f.run();
  await waitFor(() => f.snap().tasks.filter(t => t.integration && ['integrated', 'conflict'].includes(t.integration.state)).length === 2, 45000);
  let s = f.snap();
  const conflicted = s.tasks.find(t => t.integration?.state === 'conflict')!, winner = s.tasks.find(t => t.integration?.state === 'integrated')!;
  const before = fs.readFileSync(path.join(f.cwd, 'calc.js'), 'utf8');
  expect(before).toContain(winner.number === 1 ? 'Number(a)' : '(a ?? 0)');
  expect(conflicted.integration!.files![0]).toMatchObject({ path: 'calc.js', outcome: 'conflict' });
  expect(s.waits[conflicted.id]).toMatchObject({ kind: 'conflict' });
  if (conflicted.number === 2) expect(s.waits[s.tasks[2]!.id]).toMatchObject({ kind: 'integration' });
  // Keep the project's version: recorded as the user's decision, nothing of the conflicting side written.
  f.rooms.teams.integrateTask(f.teamId, `T${conflicted.number}`, { decision: 'project' });
  await waitFor(() => f.snap().tasks.find(t => t.id === conflicted.id)!.integration!.state === 'integrated', 30000);
  s = f.snap();
  expect(s.tasks.find(t => t.id === conflicted.id)!.integration!.files![0]).toMatchObject({ outcome: 'kept-project' });
  expect(fs.readFileSync(path.join(f.cwd, 'calc.js'), 'utf8')).toBe(before);
}, 90000);

it('dependent work starts from integrated changes: the owner\'s worktree is refreshed before its turn', async () => {
  const f = await fixture({ members: [{ handle: 'alpha', provider: 'codex', policy: 'workspace', isolate: true }, { handle: 'beta', provider: 'codex', policy: 'workspace', isolate: true }] });
  f.task('Add multiply', 'alpha', { kind: 'implement' });
  f.task('Use multiply in strings.js', 'beta', { kind: 'implement', dependsOn: ['T1'] });
  f.codex.effect(f.sessions.alpha!.id, cwd => fs.writeFileSync(path.join(cwd, 'calc.js'), CALC.replace('\nmodule.exports = { add, subtract };', 'function multiply(a, b) { return a * b; }\n\nmodule.exports = { add, subtract, multiply };')));
  let seenByBeta = '';
  f.codex.effect(f.sessions.beta!.id, cwd => { seenByBeta = fs.readFileSync(path.join(cwd, 'calc.js'), 'utf8'); });
  f.codex.script(f.sessions.alpha!.id, `done${block({ action: 'complete', task: 'T1', summary: 'multiply' })}`);
  f.codex.script(f.sessions.beta!.id, `done${block({ action: 'complete', task: 'T2', summary: 'used it' })}`);
  f.run();
  await waitFor(() => f.snap().team.run?.state === 'finished', 60000);
  expect(seenByBeta).toContain('function multiply');
  const beta = f.snap().team.participants.find(p => p.handle === 'beta')!;
  expect(beta.workRoot?.lastRefresh).toMatchObject({ conflicts: 0 });
  const starts = f.codex.starts.map(x => x.id), ends = f.codex.ends.map(x => x.id);
  // beta's turn began only after alpha's had ended (and its work was integrated).
  expect(f.codex.starts.find(x => x.id === f.sessions.beta!.id)!.at).toBeGreaterThanOrEqual(f.codex.ends.find(x => x.id === f.sessions.alpha!.id)!.at);
  expect(starts).toHaveLength(2); expect(ends).toHaveLength(2);
}, 90000);
