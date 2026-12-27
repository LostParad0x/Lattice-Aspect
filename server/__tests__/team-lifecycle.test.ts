import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { afterEach, expect, it, vi } from 'vitest';
vi.mock('../agents/managed/windows-process.js', () => ({ inspectWindowsProcess: () => { throw Error('HOST PROCESS ACCESS FORBIDDEN IN TEAM FIXTURES'); } }));
vi.mock('../providers/common.js', async original => ({ ...await original<object>(), endOwnedChild: () => { throw Error('BARE PID TERMINATION FORBIDDEN'); } }));
import type { ProcessInspector } from '../agents/managed/custody.js';
import { ManagedSessions } from '../agents/managed/service.js';
import { RoomService } from '../orchestration/rooms.js';
import type { RuntimeAdapter, RuntimeHandle, RuntimeSink, RuntimeSpec } from '../agents/managed/contract.js';
import type { Backend, OwnedProcessIdentity } from '../../shared/unified.js';
import { submitLikeARuntime, testApp, waitFor } from './helpers.js';

/**
 * Team lifecycle (2026-10-11, the owner’s "Agent Operations" brief): archive keeps everything and restore brings it back as it
 * was; permanently deleting removes only the team record and its team-owned metadata, never managed conversations,
 * worktrees or files, and is refused while any of its work is active.
 */
const identity: OwnedProcessIdentity = { pid: 700301, createdAt: '133700000000000301', executable: 'C:\\synthetic\\runtime.exe' };
class ScriptedRuntime implements RuntimeAdapter {
  id = 'lifecycle-scripted'; received: RuntimeSpec[] = []; hold = false; private held: Array<() => void> = [];
  constructor(readonly provider: Backend) {}
  release() { for (const run of this.held.splice(0)) run(); }
  start(spec: RuntimeSpec, sink: RuntimeSink): RuntimeHandle {
    this.received.push(spec);
    let finish!: (r: Awaited<RuntimeHandle['done']>) => void, exit!: () => void;
    const done = new Promise<Awaited<RuntimeHandle['done']>>(r => { finish = r; }), exited = new Promise<void>(r => { exit = r; });
    sink.process?.(identity);
    // as every real adapter does: submitted after beforeSubmit (the checks that guard input are joined there); the reply
    // waits for that submission
    const submitted = submitLikeARuntime(sink, (error) => { finish({ state: 'failed', error }); exit(); }, () => { sink.identified?.(spec.nativeId ?? `native-${this.provider}-${spec.osId}`); sink.acknowledged(`turn-${spec.actionId}`); });
    const run = () => void submitted.then((ok) => { if (!ok) return; sink.event({ kind: 'text', text: `${this.provider} reply`, nativeTurnId: `turn-${spec.actionId}` }); finish({ state: 'finished' }); exit(); });
    if (this.hold) this.held.push(run); else setTimeout(run, 5);
    return { generation: spec.generation!, done, exited, cleanupCause: () => 'cooperative', close: async () => { finish({ state: 'unknown' }); exit(); }, interrupt: async () => { finish({ state: 'interrupted' }); exit(); return 'fixture'; } };
  }
}

const cleanup: Array<() => Promise<void> | void> = [];
afterEach(async () => { for (const close of cleanup.splice(0)) await close(); });

function fixture() {
  const h = testApp(); void h.ctx.rooms.stop();
  h.config.appRoot = path.join(h.root, 'application'); fs.mkdirSync(h.config.appRoot);
  const cwd = path.join(h.root, 'work'); fs.mkdirSync(cwd); h.ctx.store.state.projects.push({ id: 'life-project', name: 'Life project', rootPath: cwd, archived: false } as any);
  const claude = new ScriptedRuntime('claude'), codex = new ScriptedRuntime('codex');
  const managed = new ManagedSessions({ config: h.config, store: h.ctx.store, providers: h.ctx.providers, operations: h.ctx.orchestration.store, files: h.ctx.files, notes: h.ctx.notes, adapters: { claude, codex }, checkWriter: async () => undefined, inspectProcess: (async () => ({ state: 'gone' })) as ProcessInspector });
  h.ctx.agents.managed = managed;
  const make = (provider: Backend, title: string) => managed.create({ provider, title, projectId: 'life-project', idempotencyKey: randomUUID(), config: { model: provider === 'codex' ? 'gpt-fixture' : 'claude-fixture', policy: 'workspace', trustRuntime: true } });
  const a = make('codex', 'Builder'), b = make('claude', 'Reviewer'), c = make('codex', 'Other team agent');
  const rooms = new RoomService({ floor: 'addressed', dataDir: path.join(h.root, 'rooms-data'), managed, drafts: h.ctx.drafts, files: h.ctx.files, notes: h.ctx.notes, projects: () => h.ctx.store.state.projects, custodyWaitMs: 1500 });
  rooms.start();
  cleanup.push(async () => { await rooms.stop(); await managed.shutdown(); managed.detachForQuit(false); });
  const team = rooms.teams.create({ idempotencyKey: randomUUID(), name: 'Finished team', objective: 'Done work.', participants: [{ sessionId: a.id, handle: 'builder' }, { sessionId: b.id, handle: 'reviewer' }] });
  const other = rooms.teams.create({ idempotencyKey: randomUUID(), name: 'Other team', objective: 'Unrelated.', participants: [{ sessionId: c.id, handle: 'solo' }] });
  return { h, managed, claude, codex, rooms, a, b, c, teamId: team.team.id, otherId: other.team.id, room: team.team.conversations[0]! };
}

it('archives a finished team out of the active list with everything kept, and restores it exactly (no run resumes, nothing sent)', async () => {
  const f = fixture();
  f.rooms.teams.createTask(f.teamId, { key: randomUUID(), title: 'Done work', owner: 'builder' });
  f.rooms.teams.addDecision(f.teamId, { key: randomUUID(), text: 'Keep it small.' });
  const side = f.rooms.teams.addConversation(f.teamId, { key: 'side', title: 'Side talk' }).team.conversations[1]!;
  f.rooms.archive(side); // archived on its own before the team: it must stay archived after a restore
  f.rooms.teams.startRun(f.teamId, { key: randomUUID() });
  f.rooms.teams.pauseRun(f.teamId);

  const listed = f.rooms.teams.archive(f.teamId);
  expect(listed.map(t => t.name)).toEqual(['Other team']);
  expect(f.rooms.teams.list({ archived: true })).toEqual([expect.objectContaining({ id: f.teamId, name: 'Finished team', archivedAt: expect.any(String), tasks: { open: 1, done: 0, total: 1 }, conversations: 2 })]);
  const archived = f.rooms.teams.snapshot(f.teamId);
  expect(archived.team.run?.state).toBe('stopped');
  expect(archived.tasks).toHaveLength(1); expect(archived.team.decisions).toHaveLength(1);
  expect(() => f.rooms.teams.createTask(f.teamId, { key: randomUUID(), title: 'x' })).toThrow('This team is archived.');
  // Every managed conversation is kept and still usable on its own.
  expect(f.managed.get(f.a.id).archivedAt).toBeUndefined();

  const restored = f.rooms.teams.restore(f.teamId);
  expect(restored.team.archivedAt).toBeUndefined();
  expect(restored.team.run?.state).toBe('stopped');
  expect(restored.conversations.map(c => c.title)).toEqual(['Team conversation']);
  expect(f.rooms.list().some(r => r.id === side)).toBe(false);
  expect(f.rooms.teams.list().map(t => t.name).sort()).toEqual(['Finished team', 'Other team']);
  expect(restored.activity.at(-1)?.text).toContain('You restored the team');
  expect(() => f.rooms.teams.restore(f.teamId)).toThrow('not archived');
  await new Promise(r => setTimeout(r, 300));
  expect(f.codex.received.length + f.claude.received.length).toBe(0);
}, 30000);

it('shows what deleting would remove and keep, refuses while work is open (with the safe route), then deletes only the team', async () => {
  const f = fixture();
  f.rooms.teams.createTask(f.teamId, { key: randomUUID(), title: 'Build it', owner: 'builder' });
  f.codex.hold = true;
  f.rooms.teams.startTask(f.teamId, 'T1', randomUUID());
  await waitFor(() => f.codex.received.length === 1, 5000);
  f.rooms.send(f.room, { idempotencyKey: randomUUID(), text: '@builder and then this' });

  let plan = f.rooms.teams.deletePlan(f.teamId);
  expect(plan.removes.map(r => r.what)).toEqual(['Team record', 'Team conversations', 'Tasks', 'Activity records']);
  expect(plan.keeps.find(k => k.what === 'Managed conversations')?.items).toEqual([expect.stringContaining('@builder: "Builder"'), expect.stringContaining('@reviewer: "Reviewer"')]);
  expect(plan.blockers.map(b => b.route?.kind)).toEqual(expect.arrayContaining(['cancel-queued', 'wait', 'open-conversation']));
  expect(() => f.rooms.deleteTeam(f.teamId, { key: randomUUID(), name: 'Finished team', digest: plan.digest })).toThrow('cannot be deleted now');

  // The safe route: cancel the queued (never sent) work and let the running turn finish.
  expect(f.rooms.cancelQueued(f.teamId)).toBe(1);
  f.codex.release();
  await waitFor(() => !f.rooms.teams.snapshot(f.teamId).busy && !f.managed.unsettledReason(f.a.id), 10000);
  plan = f.rooms.teams.deletePlan(f.teamId);
  expect(plan.blockers).toEqual([]);

  expect(() => f.rooms.deleteTeam(f.teamId, { key: randomUUID(), name: 'finished team', digest: plan.digest })).toThrow('exact name');
  expect(() => f.rooms.deleteTeam(f.teamId, { key: randomUUID(), name: 'Finished team', digest: 'f'.repeat(24) })).toThrow('changed since you reviewed');

  const key = randomUUID();
  const deleted = f.rooms.deleteTeam(f.teamId, { key, name: 'Finished team', digest: plan.digest });
  expect(deleted).toMatchObject({ id: f.teamId, name: 'Finished team', by: 'user', kept: { conversations: 2, worktrees: 0 } });
  expect(() => f.rooms.teams.snapshot(f.teamId)).toThrow('Team not found');
  expect(f.rooms.list().some(r => r.id === f.room)).toBe(false);
  expect(f.rooms.teams.list().map(t => t.name)).toEqual(['Other team']);
  // Managed conversations, their history and the other team are untouched.
  expect(f.managed.get(f.a.id)).toMatchObject({ title: 'Builder' }); expect(f.managed.get(f.a.id).archivedAt).toBeUndefined();
  expect(f.managed.get(f.b.id)).toMatchObject({ title: 'Reviewer' });
  expect(f.rooms.teams.snapshot(f.otherId).team.name).toBe('Other team');
  // A retried request returns the same tombstone instead of failing.
  expect(f.rooms.deleteTeam(f.teamId, { key, name: 'Finished team', digest: plan.digest })).toEqual(deleted);
}, 30000);
