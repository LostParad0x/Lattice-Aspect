import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { afterEach, expect, it, vi } from 'vitest';
vi.mock('../agents/managed/windows-process.js', () => ({ inspectWindowsProcess: () => { throw Error('HOST PROCESS ACCESS FORBIDDEN IN TEAM FIXTURES'); } }));
vi.mock('../providers/common.js', async original => ({ ...await original<object>(), endOwnedChild: () => { throw Error('BARE PID TERMINATION FORBIDDEN'); } }));
import type { ProcessInspector } from '../agents/managed/custody.js';
import { ManagedSessions } from '../agents/managed/service.js';
import { RoomService, type RoomState } from '../orchestration/rooms.js';
import { createRoomStorage } from '../orchestration/rooms-storage.js';
import { WorktreeService } from '../orchestration/worktrees.js';
import { coded } from '../lib/http.js';
import { identity, nextIdentity } from '../../shared/identity.js';
import type { RuntimeAdapter, RuntimeHandle, RuntimeSink, RuntimeSpec } from '../agents/managed/contract.js';
import type { Backend, OwnedProcessIdentity } from '../../shared/unified.js';
import { testApp, waitFor } from './helpers.js';

/**
 * Agent identity and project rebinding (2026-10-10): every teammate keeps one identity slot; a team can be created
 * without a project and bound later, or moved to another project, keeping its identity, roster, tasks, decisions and
 * conversations. Each teammate gets a new managed conversation in the new project (an editor its own worktree there);
 * the earlier conversations keep their native sessions and folders and receive nothing more; a move that fails (or is
 * cut off by a restart) leaves the team exactly where it was and withdraws what it prepared.
 */
const identityOf: OwnedProcessIdentity = { pid: 700401, createdAt: '133700000000000401', executable: 'C:\\synthetic\\runtime.exe' };
class ScriptedRuntime implements RuntimeAdapter {
  id = 'binding-scripted'; received: RuntimeSpec[] = []; starts: Array<{ id: string; at: number }> = []; ends: Array<{ id: string; at: number }> = [];
  private replies = new Map<string, string[]>(); private effects = new Map<string, Array<(cwd: string) => void>>(); private held: Array<() => void> = [];
  hold = false;
  // a turn started before a release that is still before its input runs once it gets there (send speed, 2026-11-12: its
  // input waits for the checks joined in beforeSubmit); a turn started after it is held as before
  private released = new Set<string>();
  constructor(readonly provider: Backend) {}
  script(sessionId: string, ...replies: string[]) { this.replies.set(sessionId, [...(this.replies.get(sessionId) ?? []), ...replies]); }
  effect(sessionId: string, fn: (cwd: string) => void) { this.effects.set(sessionId, [...(this.effects.get(sessionId) ?? []), fn]); }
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
    sink.process?.(identityOf);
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

function repo(root: string, name: string, files: Record<string, string>) {
  const dir = path.join(root, name); fs.mkdirSync(dir);
  for (const [f, c] of Object.entries(files)) fs.writeFileSync(path.join(dir, f), c);
  git(dir, 'init', '-q', '-b', 'main'); git(dir, 'add', '-A'); git(dir, 'commit', '-q', '-m', 'baseline');
  return dir;
}

interface Member { handle: string; provider: Backend; policy: 'workspace' | 'review'; isolate?: boolean }
const FOUR: Member[] = [{ handle: 'alpha', provider: 'codex', policy: 'workspace', isolate: true }, { handle: 'beta', provider: 'claude', policy: 'workspace', isolate: true }, { handle: 'gamma', provider: 'claude', policy: 'review' }, { handle: 'delta', provider: 'codex', policy: 'review' }];

async function fixture(opts: { members?: Member[]; start: 'none' | 'a' }) {
  const members = opts.members ?? FOUR;
  const h = testApp(); void h.ctx.rooms.stop();
  h.config.appRoot = path.join(h.root, 'application'); fs.mkdirSync(h.config.appRoot);
  const a = repo(h.root, 'project-a', { 'calc.js': "'use strict';\nfunction add(a, b) { return a + b; }\nmodule.exports = { add };\n", 'README.md': '# A\n' });
  const b = repo(h.root, 'project-b', { 'strings.js': "'use strict';\nfunction upper(s) { return s.toUpperCase(); }\nmodule.exports = { upper };\n", 'README.md': '# B\n' });
  fs.appendFileSync(path.join(b, 'README.md'), 'Uncommitted note in B.\n');
  h.ctx.store.state.projects.push({ id: 'proj-a', name: 'Project A', rootPath: a, archived: false } as any, { id: 'proj-b', name: 'Project B', rootPath: b, archived: false } as any);
  const worktrees = new WorktreeService({ root: path.join(h.root, 'worktrees') });
  const claude = new ScriptedRuntime('claude'), codex = new ScriptedRuntime('codex'), rt = (p: Backend) => (p === 'claude' ? claude : codex);
  const managed = new ManagedSessions({ config: h.config, store: h.ctx.store, providers: h.ctx.providers, operations: h.ctx.orchestration.store, files: h.ctx.files, notes: h.ctx.notes, worktrees, adapters: { claude, codex }, checkWriter: async () => undefined, inspectProcess: (async () => ({ state: 'gone' })) as ProcessInspector });
  h.ctx.agents.managed = managed;
  const teamKey = `team-${randomUUID()}`, sessions: Record<string, ReturnType<ManagedSessions['create']>> = {};
  for (const m of members) {
    const workRoot = opts.start === 'a' && m.isolate ? (await worktrees.ensure({ projectRoot: a, teamKey, handle: m.handle })).cwd : undefined;
    sessions[m.handle] = managed.create({ provider: m.provider, title: m.handle, ...(opts.start === 'a' ? { projectId: 'proj-a' } : {}), idempotencyKey: randomUUID(), ...(workRoot ? { workRoot } : {}), config: { model: `${m.provider}-fixture`, effort: 'high', policy: m.policy, trustRuntime: true } });
  }
  const dataDir = path.join(h.root, 'rooms-data');
  const open = () => { const r = new RoomService({ floor: 'addressed', dataDir, managed, drafts: h.ctx.drafts, files: h.ctx.files, notes: h.ctx.notes, worktrees, projects: () => h.ctx.store.state.projects, custodyWaitMs: 1500 }); r.start(); return r; };
  let rooms = open();
  cleanup.push(async () => { claude.hold = false; codex.hold = false; claude.release(); codex.release(); await rooms.stop(); await managed.shutdown(); managed.detachForQuit(false); });
  const snap = rooms.teams.create({ idempotencyKey: teamKey, name: 'Binding team', objective: 'Work across projects.', isolation: 'worktree', ...(opts.start === 'none' ? { projectId: null } : {}), participants: members.map(m => ({ sessionId: sessions[m.handle]!.id, handle: m.handle, role: m.policy === 'workspace' ? 'Builder' : 'Reviewer' })) });
  const teamId = snap.team.id;
  return {
    h, managed, claude, codex, rt, worktrees, sessions, a, b, teamId, room: snap.team.conversations[0]!, dataDir,
    get rooms() { return rooms; },
    snap: () => rooms.teams.snapshot(teamId),
    member: (handle: string) => rooms.teams.snapshot(teamId).participants.find(p => p.handle === handle)!,
    move: (projectId: string, extra: Record<string, unknown> = {}) => rooms.teams.changeProject(teamId, { key: randomUUID(), projectId, trust: true, ...extra }),
    task: (title: string, owner: string, extra: Record<string, unknown> = {}) => rooms.teams.createTask(teamId, { key: randomUUID(), title, owner, ...extra }),
    send: (text: string) => rooms.send(snap.team.conversations[0]!, { idempotencyKey: randomUUID(), text }),
    restart: async () => { await rooms.stop(); rooms = open(); return rooms; },
    stored: () => createRoomStorage({ dataDir }).load().state,
    saveStored: (state: RoomState) => createRoomStorage({ dataDir }).save(state),
  };
}

it('identity slots: distinct and stable per teammate, a newcomer never takes a removed teammate\'s look, older data gets slots in roster order', async () => {
  const f = await fixture({ start: 'a' });
  expect(f.snap().participants.map(p => p.color)).toEqual([0, 1, 2, 3]);
  expect(new Set([0, 1, 2, 3].map(i => identity(i).color)).size).toBe(4);
  expect(new Set([0, 1, 2, 3].map(i => identity(i).shape)).size).toBe(4);
  // Removing one keeps its slot with its history; the newcomer takes the next never-used slot.
  f.rooms.teams.removeParticipant(f.teamId, 'gamma');
  const extra = f.managed.create({ provider: 'claude', title: 'epsilon', projectId: 'proj-a', idempotencyKey: randomUUID(), config: { model: 'claude-fixture', policy: 'review', trustRuntime: true } });
  f.rooms.teams.addParticipant(f.teamId, { sessionId: extra.id, handle: 'epsilon', role: 'Reviewer' });
  expect(f.snap().participants.map(p => [p.handle, p.color])).toEqual([['alpha', 0], ['beta', 1], ['gamma', 2], ['delta', 3], ['epsilon', 4]]);
  // The conversation shows the same slot for each teammate.
  expect(f.rooms.snapshot(f.room).participants.map(p => [p.handle, p.color])).toEqual([['alpha', 0], ['beta', 1], ['gamma', 2], ['delta', 3], ['epsilon', 4]]);
  // A team saved before slots existed: they are assigned in roster order on start and saved.
  const raw = f.stored(); for (const p of raw.teams[0]!.participants) delete p.color;
  await f.rooms.stop(); f.saveStored(raw);
  await f.restart();
  expect(f.snap().participants.map(p => p.color)).toEqual([0, 1, 2, 3, 4]);
  expect(f.stored().teams[0]!.participants.map((p) => p.color)).toEqual([0, 1, 2, 3, 4]);
  // All twelve slots in use: the lowest slot no active teammate holds.
  expect(nextIdentity(Array.from({ length: 12 }, (_, i) => ({ color: i, ...(i === 5 ? { removedAt: 'x' } : {}) })))).toBe(5);
}, 60000);

it('a team created without a project works in app-owned folders, then binds to a project: new conversations there, the earlier ones kept as history', async () => {
  const f = await fixture({ start: 'none' });
  let s = f.snap();
  expect(s.team.projectId).toBeUndefined(); expect(s.team.cwd).toBe('');
  expect(new Set(s.participants.map(p => p.cwd)).size).toBe(4);
  const before = Object.fromEntries(s.participants.map(p => [p.handle, { sessionId: p.sessionId, cwd: p.cwd }]));
  // The team talks before it has a project: the brief says so.
  f.codex.script(before.alpha!.sessionId, 'Ready when a project is bound.');
  f.send('@alpha are you ready?');
  await waitFor(() => f.codex.received.length === 1, 20000);
  expect(f.codex.received[0]!.text).toContain('Project: none bound yet');
  await waitFor(() => f.rooms.snapshot(f.room).messages.length === 2, 20000);
  // The dry run shows what each teammate gets.
  const plan = await f.rooms.teams.projectPlan(f.teamId, 'proj-a');
  expect(plan.blockers).toEqual([]);
  expect(plan.isolation).toBe('worktree');
  expect(plan.participants.map(p => [p.handle, p.target, p.access])).toEqual([['alpha', 'worktree', 'write'], ['beta', 'worktree', 'write'], ['gamma', 'folder', 'read'], ['delta', 'folder', 'read']]);
  await f.move('proj-a');
  s = f.snap();
  expect(s.team).toMatchObject({ projectId: 'proj-a', isolation: 'worktree', name: 'Binding team', objective: 'Work across projects.' });
  expect(fs.realpathSync.native(s.team.cwd)).toBe(fs.realpathSync.native(f.a));
  expect(s.team.bindings!.map(b => [b.number, b.projectId ?? null, b.by])).toEqual([[1, null, 'created'], [2, 'proj-a', 'user']]);
  for (const p of s.participants) {
    expect(p.sessionId).not.toBe(before[p.handle]!.sessionId);
    expect(p.projectId).toBe('proj-a');
    expect(p.formerSessions!.map(x => [x.sessionId, x.cwd, x.archived])).toEqual([[before[p.handle]!.sessionId, before[p.handle]!.cwd, true]]);
    // The earlier conversation is untouched: same folder, same native session, archived (history kept).
    const old = f.managed.get(before[p.handle]!.sessionId);
    expect(old.cwd).toBe(before[p.handle]!.cwd); expect(old.archivedAt).toBeTruthy();
  }
  expect(f.managed.get(before.alpha!.sessionId).binding.nativeId).toBe(`native-codex-${before.alpha!.sessionId}`);
  // Writers work in their own worktrees of A; reviewers in A's folder.
  expect(s.participants.filter(p => p.workRoot).map(p => p.handle)).toEqual(['alpha', 'beta']);
  expect(f.worktrees.isAgentWorktree(f.member('alpha').cwd, f.a)).toBe(true);
  expect(fs.realpathSync.native(f.member('gamma').cwd)).toBe(fs.realpathSync.native(f.a));
  expect(f.member('gamma').access).toBe('read');
  // Reads: Claude's tools stay in the folder; Codex's sandbox limits writes and network, not reads (shown as such).
  expect(s.participants.map(p => [p.handle, p.access, p.reads])).toEqual([['alpha', 'write', 'wide'], ['beta', 'write', 'folder'], ['gamma', 'read', 'folder'], ['delta', 'read', 'wide']]);
  expect(plan.participants.map(p => p.reads)).toEqual(['wide', 'folder', 'folder', 'wide']);
  // The room reaches the new conversations; its history is unchanged.
  const room = f.rooms.snapshot(f.room);
  expect(room.messages.map(m => m.author)).toEqual(['user', s.participants[0]!.id]);
  expect(room.participants.map(p => p.sessionId)).toEqual(s.participants.map(p => p.sessionId));
  // The next turn goes to the new conversation in A, with the earlier exchange (its own reply included) quoted.
  f.codex.script(f.member('alpha').sessionId, 'Now in A.');
  f.send('@alpha which folder are you in now?');
  await waitFor(() => f.codex.received.length === 2, 20000);
  const turn = f.codex.received[1]!;
  expect(turn.osId).toBe(f.member('alpha').sessionId);
  expect(turn.cwd).toBe(f.member('alpha').cwd);
  expect(turn.text).toContain('are you ready?');
  expect(turn.text).toContain('from you (@alpha) in your earlier conversation');
  expect(turn.text).toContain('The user moved this team');
}, 90000);

it('moving A to B keeps tasks, decisions and the transcript; refuses while work runs; after the move writers run side by side in B and integrate into B only', async () => {
  const f = await fixture({ start: 'a' });
  f.rooms.teams.addDecision(f.teamId, { key: randomUUID(), text: 'Plain Node, no dependencies.' });
  f.rooms.teams.setContext(f.teamId, [{ kind: 'file', path: 'calc.js', reason: 'the module' }]);
  const t1 = f.task('Add lower', 'alpha', { kind: 'implement', paused: true }), t2 = f.task('Document upper', 'beta', { kind: 'implement', paused: true });
  // A turn in progress blocks the move; nothing is prepared.
  f.codex.hold = true;
  f.send('@delta read calc.js please');
  await waitFor(() => f.codex.received.length === 1, 20000);
  await expect(f.move('proj-b')).rejects.toThrow(/queued or running/);
  expect(f.snap().team.projectId).toBe('proj-a');
  expect(f.snap().team.rebind).toBeUndefined();
  f.codex.hold = false; f.codex.release();
  await waitFor(() => f.rooms.snapshot(f.room).messages.length === 2, 20000);
  await waitFor(() => !f.managed.unsettledReason(f.member('delta').sessionId) ? true : undefined, 20000);
  // A running Team Run blocks it too.
  f.rooms.teams.startRun(f.teamId, { key: randomUUID() });
  await expect(f.rooms.teams.projectPlan(f.teamId, 'proj-b')).resolves.toMatchObject({ blockers: [expect.stringContaining('Team Run is running')] });
  f.rooms.teams.pauseRun(f.teamId);
  // Work left in A's worktrees must be acknowledged.
  fs.writeFileSync(path.join(f.member('alpha').cwd, 'scratch.txt'), 'left behind\n');
  const plan = await f.rooms.teams.projectPlan(f.teamId, 'proj-b');
  expect(plan.blockers).toEqual([]);
  expect(plan.unintegrated.map(u => u.detail)).toEqual(['@alpha\'s worktree has 1 changed file that was never integrated']);
  expect(plan.context.drop).toEqual(['file calc.js']);
  await expect(f.move('proj-b')).rejects.toThrow(/would stay in the earlier worktrees/);
  const before = f.snap(), transcript = f.rooms.snapshot(f.room).messages;
  await f.move('proj-b', { leaveUnintegrated: true });
  const s = f.snap();
  expect(s.team.projectId).toBe('proj-b');
  expect(s.tasks.map(t => [t.id, t.title, t.status, t.ownerId])).toEqual(before.tasks.map(t => [t.id, t.title, t.status, t.ownerId]));
  expect(s.team.decisions.map(d => d.text)).toEqual(['Plain Node, no dependencies.']);
  expect(s.team.context.refs).toEqual([]);
  expect(s.participants.map(p => [p.id, p.handle, p.role, p.color])).toEqual(before.participants.map(p => [p.id, p.handle, p.role, p.color]));
  expect(f.rooms.snapshot(f.room).messages).toEqual(transcript);
  // The earlier worktree with its unintegrated file is kept, untouched.
  const formerAlpha = s.participants[0]!.formerSessions![0]!;
  expect(fs.readFileSync(path.join(formerAlpha.cwd, 'scratch.txt'), 'utf8')).toBe('left behind\n');
  expect(formerAlpha.worktree?.branch).toMatch(/^agentic-os\//);
  // The new worktrees are B's, started from B's working state (uncommitted note included).
  expect(f.worktrees.isAgentWorktree(f.member('alpha').cwd, f.b)).toBe(true);
  expect(fs.readFileSync(path.join(f.member('beta').cwd, 'README.md'), 'utf8')).toContain('Uncommitted note in B.');
  // A Team Run after the move: both writers in a turn at once, each in its own B worktree; both integrate into B.
  f.codex.hold = true; f.claude.hold = true;
  const alpha = f.member('alpha').sessionId, beta = f.member('beta').sessionId;
  f.codex.effect(alpha, cwd => fs.appendFileSync(path.join(cwd, 'strings.js'), 'function lower(s) { return s.toLowerCase(); }\n'));
  f.codex.script(alpha, `Added lower.${block({ action: 'complete', task: `T${t1.number}`, summary: 'lower added', files: ['strings.js'] })}`);
  f.claude.effect(beta, cwd => fs.appendFileSync(path.join(cwd, 'README.md'), 'upper() makes text upper case.\n'));
  f.claude.script(beta, `Documented.${block({ action: 'complete', task: `T${t2.number}`, summary: 'documented', files: ['README.md'] })}`);
  f.rooms.teams.updateTask(f.teamId, t1.id, { status: 'todo' }); f.rooms.teams.updateTask(f.teamId, t2.id, { status: 'todo' });
  f.rooms.teams.resumeRun(f.teamId);
  await waitFor(() => f.codex.starts.some(x => x.id === alpha) && f.claude.starts.some(x => x.id === beta) ? true : undefined, 20000);
  expect(f.codex.ends.length + f.claude.ends.length).toBe(1); // only delta's earlier read had ended
  f.codex.release(); f.claude.release();
  await waitFor(() => f.snap().tasks.filter(t => t.integration?.state === 'integrated').length === 2 ? true : undefined, 30000);
  expect(fs.readFileSync(path.join(f.b, 'strings.js'), 'utf8')).toContain('function lower');
  expect(fs.readFileSync(path.join(f.b, 'README.md'), 'utf8')).toContain('Uncommitted note in B.\nupper() makes text upper case.');
  expect(fs.existsSync(path.join(f.a, 'strings.js'))).toBe(false);
  expect(git(f.a, 'status', '--porcelain')).toBe('');
}, 120000);

it('a move that fails partway leaves the team on its project and withdraws what it prepared; a retry then succeeds', async () => {
  const f = await fixture({ start: 'a' });
  const before = f.snap();
  const create = f.managed.create.bind(f.managed); let calls = 0;
  f.managed.create = ((input: Parameters<ManagedSessions['create']>[0]) => { if (input.idempotencyKey.startsWith('team-binding:') && ++calls === 3) throw coded('Synthetic failure while preparing.', 'UNAVAILABLE'); return create(input); }) as ManagedSessions['create'];
  await expect(f.move('proj-b')).rejects.toThrow(/The team stays on its previous project: Synthetic failure/);
  const s = f.snap();
  expect(s.team.projectId).toBe('proj-a');
  expect(s.participants.map(p => [p.sessionId, p.cwd])).toEqual(before.participants.map(p => [p.sessionId, p.cwd]));
  expect(f.rooms.snapshot(f.room).participants.map(p => p.sessionId)).toEqual(before.participants.map(p => p.sessionId));
  expect(s.team.rebind).toMatchObject({ state: 'failed', cleanup: { state: 'done' } });
  expect(s.team.rebind!.cleanup!.detail).toMatch(/^2 prepared conversations archived, 2 new worktrees removed\.$/);
  for (const step of s.team.rebind!.planned.slice(0, 2)) expect(f.managed.sessionForKey(step.sessionKey)!.archivedAt).toBeTruthy();
  for (const prepared of s.team.rebind!.prepared) if (prepared.worktree) expect(fs.existsSync(prepared.worktree.path)).toBe(false);
  expect(git(f.b, 'branch', '--list', 'agentic-os/*')).toBe('');
  // The earlier conversations stay active and unarchived.
  for (const p of before.participants) expect(f.managed.get(p.sessionId).archivedAt).toBeUndefined();
  // Dismiss the notice, then the move succeeds.
  f.managed.create = create;
  f.rooms.teams.dismissMove(f.teamId);
  expect(f.snap().team.rebind).toBeUndefined();
  await f.move('proj-b');
  expect(f.snap().team.projectId).toBe('proj-b');
}, 90000);

it('a move cut off by a stop is recorded as failed on restart and its prepared work withdrawn; nothing is sent meanwhile', async () => {
  const f = await fixture({ start: 'a' });
  const before = f.snap();
  const ensure = f.worktrees.ensure.bind(f.worktrees); let calls = 0;
  f.worktrees.ensure = ((input: Parameters<WorktreeService['ensure']>[0]) => (++calls === 2 ? new Promise(() => undefined) : ensure(input))) as WorktreeService['ensure'];
  void f.move('proj-b').catch(() => undefined);
  await waitFor(() => f.snap().team.rebind?.prepared.length === 1 ? true : undefined, 20000);
  // While the move is prepared, the team takes nothing new.
  expect(() => f.send('@alpha hello')).toThrow(/moving to project "Project B"/);
  expect(() => f.task('Another', 'alpha')).toThrow(/moving to project "Project B"/);
  const prepared = f.snap().team.rebind!.prepared[0]!.worktree!.path;
  expect(fs.existsSync(prepared)).toBe(true);
  f.worktrees.ensure = ensure;
  await f.restart();
  await waitFor(() => f.snap().team.rebind?.cleanup?.state === 'done' ? true : undefined, 20000);
  const s = f.snap();
  expect(s.team).toMatchObject({ projectId: 'proj-a', rebind: { state: 'failed' } });
  expect(s.team.rebind!.error).toContain('stopped while the project change was being prepared');
  expect(s.participants.map(p => p.sessionId)).toEqual(before.participants.map(p => p.sessionId));
  expect(fs.existsSync(prepared)).toBe(false);
  expect(f.codex.received.length + f.claude.received.length).toBe(0);
}, 90000);
