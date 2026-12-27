import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { afterEach, expect, it, vi } from 'vitest';
vi.mock('../agents/managed/windows-process.js', () => ({ inspectWindowsProcess: () => { throw Error('HOST PROCESS ACCESS FORBIDDEN IN TEAM FIXTURES'); } }));
vi.mock('../providers/common.js', async original => ({ ...await original<object>(), endOwnedChild: () => { throw Error('BARE PID TERMINATION FORBIDDEN'); } }));
import type { ProcessInspector } from '../agents/managed/custody.js';
import { ManagedSessions } from '../agents/managed/service.js';
import { RoomService } from '../orchestration/rooms.js';
import { NotificationCenter, connectNotifications } from '../notifications/center.js';
import type { RuntimeAdapter, RuntimeHandle, RuntimeSink, RuntimeSpec } from '../agents/managed/contract.js';
import type { OwnedProcessIdentity } from '../../shared/unified.js';
import { submitLikeARuntime, testApp, tmpDir, waitFor } from './helpers.js';

/**
 * Windows notifications in a Team Workspace (2026-10-27; docs/NOTIFICATIONS.md): a reply to the owner’s own message in a
 * team conversation is announced with the team's name and opens that conversation; the Team Run's own turns are not
 * announced, and the run's end is.
 */
const identity: OwnedProcessIdentity = { pid: 700301, createdAt: '133700000000000301', executable: 'C:\\synthetic\\runtime.exe' };
class ScriptedRuntime implements RuntimeAdapter {
  id = 'notify-team-scripted';
  reply = 'It is ready for review.';
  start(spec: RuntimeSpec, sink: RuntimeSink): RuntimeHandle {
    let finish!: (r: Awaited<RuntimeHandle['done']>) => void, exit!: () => void;
    const done = new Promise<Awaited<RuntimeHandle['done']>>(r => { finish = r; }), exited = new Promise<void>(r => { exit = r; });
    sink.process?.(identity);
    // as every real adapter does: submitted after beforeSubmit (the checks that guard input are joined there); the reply
    // waits for that submission
    const submitted = submitLikeARuntime(sink, (error) => { finish({ state: 'failed', error }); exit(); }, () => { sink.identified?.(spec.nativeId ?? `native-${spec.osId}`); sink.acknowledged(`turn-${spec.actionId}`); });
    setTimeout(() => void submitted.then((ok) => { if (!ok) return; sink.event({ kind: 'text', text: this.reply, nativeTurnId: `turn-${spec.actionId}` }); finish({ state: 'finished' }); exit(); }), 5);
    return { generation: spec.generation!, done, exited, cleanupCause: () => 'cooperative', close: async () => { finish({ state: 'unknown' }); exit(); }, interrupt: async () => { finish({ state: 'interrupted' }); exit(); return 'fixture'; } };
  }
}
const block = (...actions: unknown[]) => `\n\n\`\`\`agentic-os-actions\n${JSON.stringify(actions)}\n\`\`\``;

const cleanup: Array<() => Promise<void> | void> = [];
afterEach(async () => { for (const close of cleanup.splice(0)) await close(); });

it('announces a reply to Robin’s own message in a team conversation, not the Team Run’s turns, and the run’s end', async () => {
  const h = testApp(); void h.ctx.rooms.stop();
  h.config.appRoot = path.join(h.root, 'application'); fs.mkdirSync(h.config.appRoot);
  const cwd = path.join(h.root, 'work'); fs.mkdirSync(cwd); h.ctx.store.state.projects.push({ id: 'team-project', name: 'Team project', rootPath: cwd, archived: false } as any);
  const runtime = new ScriptedRuntime();
  const managed = new ManagedSessions({ config: h.config, store: h.ctx.store, providers: h.ctx.providers, operations: h.ctx.orchestration.store, files: h.ctx.files, notes: h.ctx.notes, adapters: { claude: runtime, codex: runtime }, checkWriter: async () => undefined, inspectProcess: (async () => ({ state: 'gone' })) as ProcessInspector });
  h.ctx.agents.managed = managed;
  const builder = managed.create({ provider: 'codex', title: 'Builder', projectId: 'team-project', idempotencyKey: randomUUID(), config: { model: 'gpt-fixture', policy: 'review', trustRuntime: true } });
  const rooms = new RoomService({ floor: 'addressed', dataDir: path.join(h.root, 'rooms-data'), managed, drafts: h.ctx.drafts, files: h.ctx.files, notes: h.ctx.notes, projects: () => h.ctx.store.state.projects, custodyWaitMs: 1500 });
  rooms.start();
  cleanup.push(async () => { await rooms.stop(); await managed.shutdown(); managed.detachForQuit(false); });
  const center = new NotificationCenter(tmpDir('aos-notify-'), {});
  connectNotifications(center, managed, rooms);
  const snap = rooms.teams.create({ idempotencyKey: randomUUID(), name: 'Arithmetic team', objective: 'Add multiply(a, b).', participants: [{ sessionId: builder.id, handle: 'builder', role: 'Implementer' }] });
  const teamId = snap.team.id, room = snap.team.conversations[0]!;

  rooms.send(room, { idempotencyKey: randomUUID(), text: '@builder Where does this stand?' });
  await waitFor(() => center.pending().items.length > 0 || undefined, 20000);
  expect(center.pending().items.map((n) => [n.kind, n.title, n.body, n.target])).toEqual([['reply', '@builder replied in Arithmetic team', 'It is ready for review.', { kind: 'room', roomId: room }]]);

  rooms.teams.createTask(teamId, { key: randomUUID(), title: 'Add multiply(a, b)', kind: 'implement', owner: 'builder' });
  runtime.reply = `Added multiply.${block({ action: 'complete', task: 'T1', summary: 'multiply added' })}`;
  rooms.teams.startRun(teamId, { key: randomUUID() });
  await waitFor(() => rooms.teams.snapshot(teamId).team.run?.state === 'finished' || undefined, 45000);
  await waitFor(() => center.pending().items.length > 1 || undefined, 5000);
  expect(center.pending().items.map((n) => [n.kind, n.title, n.target.kind])).toEqual([
    ['reply', '@builder replied in Arithmetic team', 'room'],
    ['run', 'Arithmetic team: Team Run finished', 'team'],
  ]);
});
