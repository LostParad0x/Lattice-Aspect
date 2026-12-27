import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { afterEach, expect, it, vi } from 'vitest';
vi.mock('../agents/managed/windows-process.js', () => ({ inspectWindowsProcess: () => { throw Error('HOST PROCESS ACCESS FORBIDDEN IN TEAM FIXTURES'); } }));
vi.mock('../providers/common.js', async original => ({ ...await original<object>(), endOwnedChild: () => { throw Error('BARE PID TERMINATION FORBIDDEN'); } }));
import type { ProcessInspector } from '../agents/managed/custody.js';
import { ManagedSessions } from '../agents/managed/service.js';
import { RoomService } from '../orchestration/rooms.js';
import type { RuntimeAdapter, RuntimeHandle, RuntimeSpec } from '../agents/managed/contract.js';
import type { Backend } from '../../shared/unified.js';
import { call, createApp, NO_PAGE_KEY, testApp } from './helpers.js';

/**
 * Lifecycle hygiene (2026-11-03, daily-use audit): finished agents archive in one action and come back from the restore
 * list; a team archived or deleted with "also archive its agents" archives its teammates' conversations (never deletes
 * them), and restoring the team brings them back. Nothing here starts a runtime.
 */
class NoRuntime implements RuntimeAdapter {
  id = 'hygiene-none';
  constructor(readonly provider: Backend) {}
  start(_spec: RuntimeSpec): RuntimeHandle { throw Error('NO RUNTIME MAY START IN THIS FIXTURE'); }
}

const cleanup: Array<() => Promise<void> | void> = [];
afterEach(async () => { for (const close of cleanup.splice(0)) await close(); });
const DAY = 86_400_000;

function fixture() {
  const h = testApp(); void h.ctx.rooms.stop();
  h.config.appRoot = path.join(h.root, 'application'); fs.mkdirSync(h.config.appRoot);
  const cwd = path.join(h.root, 'work'); fs.mkdirSync(cwd); h.ctx.store.state.projects.push({ id: 'hy-project', name: 'Hygiene project', rootPath: cwd, archived: false } as any);
  const managed = new ManagedSessions({ config: h.config, store: h.ctx.store, providers: h.ctx.providers, operations: h.ctx.orchestration.store, files: h.ctx.files, notes: h.ctx.notes, adapters: { claude: new NoRuntime('claude'), codex: new NoRuntime('codex') }, checkWriter: async () => undefined, inspectProcess: (async () => ({ state: 'gone' })) as ProcessInspector });
  h.ctx.agents.managed = managed;
  const make = (title: string, ageDays = 30) => { const s = managed.create({ provider: 'codex', title, projectId: 'hy-project', idempotencyKey: randomUUID(), config: { model: 'gpt-fixture', policy: 'workspace', trustRuntime: true } }); s.updatedAt = new Date(Date.now() - ageDays * DAY).toISOString(); return s; };
  const rooms = new RoomService({ floor: 'addressed', dataDir: path.join(h.root, 'rooms-data'), managed, drafts: h.ctx.drafts, files: h.ctx.files, notes: h.ctx.notes, projects: () => h.ctx.store.state.projects, custodyWaitMs: 1500 });
  rooms.start();
  (h.ctx as { rooms: RoomService }).rooms = rooms;
  cleanup.push(async () => { await rooms.stop(); await managed.shutdown(); managed.detachForQuit(false); });
  return { h, managed, rooms, make };
}

it('archiving a team with "also archive its agents" archives its teammates, keeps a teammate of another active team, and restore brings them back', () => {
  const f = fixture();
  const a = f.make('Implementer'), b = f.make('Reviewer'), shared = f.make('Shared');
  const team = f.rooms.teams.create({ idempotencyKey: randomUUID(), name: 'Feature team', objective: 'Done.', participants: [{ sessionId: a.id }, { sessionId: b.id }, { sessionId: shared.id }] }).team.id;
  f.rooms.teams.create({ idempotencyKey: randomUUID(), name: 'Other team', objective: 'Live.', participants: [{ sessionId: shared.id }] });

  const out = f.rooms.teams.archiveWith(team, { archiveAgents: true });
  expect(out.teams.map(t => t.name)).toEqual(['Other team']);
  expect(out.agents.archived.sort()).toEqual([a.id, b.id].sort());
  expect(out.agents.kept).toEqual([expect.objectContaining({ reason: 'is a teammate in another active team' })]);
  // Archived, not deleted: out of the managed list, in the restore list, history kept.
  expect(f.managed.list().map(s => s.id)).not.toContain(a.id);
  expect(f.managed.archived().map(s => s.id).sort()).toEqual([a.id, b.id].sort());
  expect(f.managed.get(a.id).title).toBe('Implementer');

  f.rooms.teams.restore(team);
  expect(f.managed.get(a.id).archivedAt).toBeUndefined();
  expect(f.managed.get(b.id).archivedAt).toBeUndefined();
});

it('archiving a team without the box keeps every member, as before', () => {
  const f = fixture();
  const a = f.make('Implementer');
  const team = f.rooms.teams.create({ idempotencyKey: randomUUID(), name: 'Feature team', objective: 'Done.', participants: [{ sessionId: a.id }] }).team.id;
  expect(f.rooms.teams.archiveWith(team).agents).toEqual({ archived: [], kept: [] });
  expect(f.managed.get(a.id).archivedAt).toBeUndefined();
});

it('deleting a team with "also archive its agents" archives (never deletes) its teammates', () => {
  const f = fixture();
  const a = f.make('Implementer'), b = f.make('Verifier');
  const team = f.rooms.teams.create({ idempotencyKey: randomUUID(), name: 'Feature team', objective: 'Done.', participants: [{ sessionId: a.id }, { sessionId: b.id }] }).team.id;
  const plan = f.rooms.teams.deletePlan(team);
  const out = f.rooms.teams.remove(team, { key: randomUUID(), name: 'Feature team', digest: plan.digest, archiveAgents: true });
  expect(out.agents?.archived.sort()).toEqual([a.id, b.id].sort());
  expect(f.managed.archived().map(s => s.id).sort()).toEqual([a.id, b.id].sort());
  expect(f.managed.unarchive(a.id).archivedAt).toBeUndefined();
});

it('lists finished agents (older than N days, settled, no live teammate), archives them in one action behind the page key, and restores one', async () => {
  const f = fixture();
  const old = Array.from({ length: 12 }, (_, i) => f.make(`Feature team · Agent ${i + 1}`));
  const recent = f.make('Used yesterday', 1), mate = f.make('Live teammate');
  f.rooms.teams.create({ idempotencyKey: randomUUID(), name: 'Live team', objective: 'Ongoing.', participants: [{ sessionId: mate.id }] });
  const app = createApp(f.h.ctx);

  const listed = await call(app, 'GET', '/api/managed/finished?days=7');
  expect(listed.status).toBe(200);
  expect(listed.json.days).toBe(7);
  expect(listed.json.sessions.map((s: { id: string }) => s.id).sort()).toEqual(old.map(s => s.id).sort());

  const ids = [...listed.json.sessions.map((s: { id: string }) => s.id), recent.id];
  expect((await call(app, 'POST', '/api/managed/finished/archive', { days: 7, ids }, NO_PAGE_KEY)).status).toBe(403);
  expect(f.managed.archived()).toEqual([]);
  const done = await call(app, 'POST', '/api/managed/finished/archive', { days: 7, ids }, { origin: 'http://127.0.0.1:4871', 'x-agentic-os-approval': f.h.ctx.orchestration.approvalToken });
  expect(done.status).toBe(200);
  expect(done.json.archived).toHaveLength(12);
  expect(done.json.skipped).toEqual([{ id: recent.id, title: 'Used yesterday', reason: 'was used recently' }]);
  expect(f.managed.list().map(s => s.id).sort()).toEqual([recent.id, mate.id].sort());

  const archived = await call(app, 'GET', '/api/managed/archived');
  expect(archived.json.sessions).toHaveLength(12);
  const back = await call(app, 'POST', `/api/managed/sessions/${old[0]!.id}/restore`, {}, { origin: 'http://127.0.0.1:4871', 'x-agentic-os-approval': f.h.ctx.orchestration.approvalToken });
  expect(back.status).toBe(200);
  expect(f.managed.get(old[0]!.id).archivedAt).toBeUndefined();
  // Restored just now, so the next sweep leaves it alone.
  expect(f.managed.finishedAgents(7, new Set()).map(s => s.id)).not.toContain(old[0]!.id);
});

it('POST /teams/:id/archive honours archiveAgents true, false and absent, behind the page key', async () => {
  const f = fixture();
  const a = f.make('A'), b = f.make('B'), c = f.make('C');
  const team = (sessionId: string, name: string) => f.rooms.teams.create({ idempotencyKey: randomUUID(), name, objective: 'Done.', participants: [{ sessionId }] }).team.id;
  const yes = team(a.id, 'Yes'), no = team(b.id, 'No'), bare = team(c.id, 'Bare');
  const app = createApp(f.h.ctx), page = { origin: 'http://127.0.0.1:4871', 'x-agentic-os-approval': f.h.ctx.orchestration.approvalToken };

  expect((await call(app, 'POST', `/api/teams/${yes}/archive`, { archiveAgents: true }, NO_PAGE_KEY)).status).toBe(403);
  expect(f.managed.get(a.id).archivedAt).toBeUndefined();
  const archived = await call(app, 'POST', `/api/teams/${yes}/archive`, { archiveAgents: true }, page);
  expect(archived.status).toBe(200);
  expect(archived.json.agents).toEqual({ archived: [a.id], kept: [] });
  expect(f.managed.get(a.id).archivedAt).toEqual(expect.any(String));

  const kept = await call(app, 'POST', `/api/teams/${no}/archive`, { archiveAgents: false }, page);
  expect(kept.status).toBe(200);
  expect(kept.json.agents).toEqual({ archived: [], kept: [] });
  expect(f.managed.get(b.id).archivedAt).toBeUndefined();

  // an older page sends no body: the team is archived and its agent kept, as before
  expect((await call(app, 'POST', `/api/teams/${bare}/archive`, undefined, page)).status).toBe(200);
  expect(f.managed.get(c.id).archivedAt).toBeUndefined();
  expect((await call(app, 'POST', `/api/teams/${bare}/archive`, { archiveAgents: 'yes' }, page)).status).toBe(400);
});

it('POST /teams/:id/delete honours archiveAgents true and false (archived, never deleted), behind the page key', async () => {
  const f = fixture();
  const a = f.make('Implementer'), b = f.make('Reviewer'), c = f.make('Verifier');
  const one = f.rooms.teams.create({ idempotencyKey: randomUUID(), name: 'Team one', objective: 'Done.', participants: [{ sessionId: a.id }] }).team.id;
  const two = f.rooms.teams.create({ idempotencyKey: randomUUID(), name: 'Team two', objective: 'Done.', participants: [{ sessionId: b.id }, { sessionId: c.id }] }).team.id;
  const app = createApp(f.h.ctx), page = { origin: 'http://127.0.0.1:4871', 'x-agentic-os-approval': f.h.ctx.orchestration.approvalToken };

  const plainPlan = f.rooms.teams.deletePlan(one);
  const plain = await call(app, 'POST', `/api/teams/${one}/delete`, { key: randomUUID(), name: 'Team one', digest: plainPlan.digest, archiveAgents: false }, page);
  expect(plain.status).toBe(200);
  expect(plain.json.deleted).toMatchObject({ id: one, name: 'Team one' });
  expect(plain.json.agents).toBeUndefined();
  expect(f.managed.get(a.id).archivedAt).toBeUndefined();

  const plan = f.rooms.teams.deletePlan(two);
  expect((await call(app, 'POST', `/api/teams/${two}/delete`, { key: randomUUID(), name: 'Team two', digest: plan.digest, archiveAgents: true }, NO_PAGE_KEY)).status).toBe(403);
  const deleted = await call(app, 'POST', `/api/teams/${two}/delete`, { key: randomUUID(), name: 'Team two', digest: plan.digest, archiveAgents: true }, page);
  expect(deleted.status).toBe(200);
  expect(deleted.json.deleted).toMatchObject({ id: two, name: 'Team two' });
  expect(deleted.json.agents.archived.sort()).toEqual([b.id, c.id].sort());
  expect(f.managed.archived().map(s => s.id).sort()).toEqual([b.id, c.id].sort());
  expect(f.managed.get(b.id).title).toBe('Reviewer');
});
