import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { Hono } from 'hono';
import { afterEach, describe, expect, it, vi } from 'vitest';
vi.mock('../agents/managed/windows-process.js', () => ({ inspectWindowsProcess: () => { throw Error('HOST PROCESS ACCESS FORBIDDEN IN ATTENTION FIXTURES'); } }));
vi.mock('../providers/common.js', async original => ({ ...await original<object>(), endOwnedChild: () => { throw Error('BARE PID TERMINATION FORBIDDEN'); } }));
import { z } from 'zod/v4';
import { testApp, waitFor, submitLikeARuntime } from './helpers.js';
import { ManagedSessions } from '../agents/managed/service.js';
import { RuntimeNotStarted, type RuntimeAdapter, type RuntimeHandle, type RuntimeSink, type RuntimeSpec } from '../agents/managed/contract.js';
import type { ProcessInspector } from '../agents/managed/custody.js';
import { OrchestrationStore } from '../orchestration/store.js';
import { RoomService } from '../orchestration/rooms.js';
import { registerMcpEvents } from '../platform/mcp-events.js';
import { deliveryKey } from '../platform/mcp-inbox.js';

/**
 * Herdr H3 (2026-11-07): conversation.attention records on the service side. Stand-ins only: a fixture runtime that never
 * starts a process, disposable data folders, and the internal event routes called in process. No real gateway, key,
 * subscription or session is reached.
 */

/** A fixture runtime: refuses a start when told to (nothing is sent), otherwise holds each turn until the test ends it. */
class Fixture implements RuntimeAdapter {
  id = 'h3-fixture';
  refuse = 0;
  calls: Array<{ spec: RuntimeSpec; sink: RuntimeSink; finish: (result: Awaited<RuntimeHandle['done']>) => void }> = [];
  models = async () => [{ id: 'fixture-model', label: 'Fixture model', efforts: ['high'], images: false }];
  start(spec: RuntimeSpec, sink: RuntimeSink): RuntimeHandle {
    if (this.refuse > 0) { this.refuse--; throw new RuntimeNotStarted('Refused before any input.', 'PROVIDER_REFUSED'); }
    let finish!: (result: Awaited<RuntimeHandle['done']>) => void;
    const done = new Promise<Awaited<RuntimeHandle['done']>>(r => { finish = r; });
    this.calls.push({ spec, sink, finish });
    queueMicrotask(() => { sink.binding(spec.nativeId ?? `native-${spec.osId}`, { requested: spec.config.policy, version: 'h3-test/1', runtime: {}, enforcement: ['fixture only'], limitations: ['not a real provider'], observedAt: new Date().toISOString(), verified: 'fixture-tested' }); void submitLikeARuntime(sink, (error) => finish({ state: 'failed', error }), () => sink.acknowledged(`work-${spec.actionId}`)); });
    return { generation: spec.generation ?? randomUUID(), done, cleanupCause: () => 'cooperative' as const, interrupt: async () => { finish({ state: 'interrupted' }); return 'fixture interrupt receipt'; }, close: async () => { finish({ state: 'unknown' }); } };
  }
  ask(at: number, kind: 'approval' | 'input' = 'approval', id = 'native-control') {
    const c = this.calls[at]!;
    c.sink.request({ id, nativeTurnId: `work-${c.spec.actionId}`, itemId: 'tool', kind, title: 'Write selected file?', scope: c.spec.cwd, args: { path: 'safe.txt' }, detail: 'safe.txt', questions: [], decisions: ['allow-once', 'deny', 'cancel'], respond: async () => 'sent' });
  }
}

const cleanups: Array<() => Promise<unknown> | unknown> = [];
afterEach(async () => { for (const close of cleanups.splice(0).reverse()) await close(); });

function setup(adapter = new Fixture()) {
  const h = testApp(); void h.ctx.rooms.stop();
  const dirs = Object.fromEntries(['claudeProjects', 'codexSessions', 'claudeApp', 'claudeSessions'].map(key => { const dir = path.join(h.root, 'providers', key); fs.mkdirSync(dir, { recursive: true }); return [key, dir]; }));
  Object.assign(h.ctx.agents, { dirs, claudeLiveFn: async () => [] });
  const deps = { config: h.config, store: h.ctx.store, providers: h.ctx.providers, operations: h.ctx.orchestration.store, files: h.ctx.files, notes: h.ctx.notes, checkWriter: async () => undefined, adapters: { claude: adapter, codex: adapter }, inspectProcess: (async () => ({ state: 'gone' })) as ProcessInspector };
  const managed = new ManagedSessions(deps); h.ctx.agents.managed = managed;
  const dataDir = path.join(h.root, 'rooms-data');
  const rooms = new RoomService({ floor: 'addressed', dataDir, managed, drafts: h.ctx.drafts }); rooms.start();
  cleanups.push(async () => { await rooms.stop(); await managed.shutdown(); });
  const cwd = path.join(h.root, 'work'); fs.mkdirSync(cwd); h.ctx.store.state.projects.push({ id: 'h3-project', name: 'H3', rootPath: cwd, archived: false } as never);
  const create = () => managed.create({ idempotencyKey: randomUUID(), provider: 'codex', projectId: 'h3-project', title: 'Steered agent', config: { model: 'fixture-model', policy: 'review', trustRuntime: true } });
  return { h, managed, rooms, adapter, deps, dataDir, create };
}
const attentionOf = (rooms: RoomService, epoch: string) => rooms.messageEventHistory(0, epoch, { attention: true }).events.filter(e => e.attention);

describe('H3 attention records: what a worker cannot report itself, once per transition', () => {
  it('a room delivery that fails before it is sent records exactly one attention event, and a repeat records none', async () => {
    const f = setup(), session = f.create();
    const { room } = f.rooms.create({ idempotencyKey: randomUUID(), title: 'Pair', participants: [{ sessionId: f.create().id, handle: 'peer' }, { sessionId: session.id, handle: 'codex' }] });
    const { epoch } = f.rooms.messageEventHistory();
    f.adapter.refuse = 1;
    f.rooms.send(room.id, { idempotencyKey: randomUUID(), text: '@codex check this' });
    await waitFor(() => f.rooms.snapshot(room.id).deliveries.every(d => !['queued', 'sending'].includes(d.state)) && f.rooms.snapshot(room.id).deliveries.length > 0, 'delivery settles', 10_000);
    const d = f.rooms.snapshot(room.id).deliveries[0]!;
    expect(d.state).toBe('failed');
    expect(f.adapter.calls).toHaveLength(0); // nothing reached a runtime
    const marks = attentionOf(f.rooms, epoch);
    expect(marks).toHaveLength(1);
    expect(marks[0]).toMatchObject({ conversationId: room.id, teamId: null, origin: 'unknown', mentionedAura: false, attention: { kind: 'failed', actionId: d.id } });
    expect(marks[0]!.conversationKind).toBeUndefined();
    // The same transition again (a re-settle, a managed note for it) records nothing.
    const internals = f.rooms as unknown as { commit: (fn: () => void) => void; noteDeliveryAttention: (r: unknown, x: unknown, s: string) => void; state: { rooms: unknown[]; deliveries: Array<{ id: string }> } };
    internals.commit(() => internals.noteDeliveryAttention(internals.state.rooms[0], internals.state.deliveries.find(x => x.id === d.id), 'settled'));
    expect(attentionOf(f.rooms, epoch)).toHaveLength(1);
    // A restarted room service keeps the record and still records nothing new for it.
    await f.rooms.stop();
    const again = new RoomService({ floor: 'addressed', dataDir: f.dataDir, managed: f.managed, drafts: f.h.ctx.drafts });
    expect(attentionOf(again, epoch)).toEqual(marks);
    await again.stop();
  });

  it('a restart that cancels Aura\'s queued send records exactly one cancelled event, and a second restart none', async () => {
    const f = setup(), session = f.create();
    const { epoch } = f.rooms.messageEventHistory();
    await f.managed.send(session.id, { idempotencyKey: 'h3-running', text: 'first' });
    await waitFor(() => f.adapter.calls.length === 1, 'first turn starts');
    const queued = await f.managed.send(session.id, { idempotencyKey: `mcp-aura:${session.id}:h3-queued-01`, text: 'Back to the task.' }, { messageOrigin: 'aura' });
    expect(queued.delivery).toBe('pending');
    await f.rooms.stop();
    const restarted = new ManagedSessions({ ...f.deps, operations: new OrchestrationStore(f.h.config.dataDir) });
    cleanups.push(() => restarted.shutdown());
    expect(restarted.snapshot(session.id).actions.find(a => a.id === queued.id)?.delivery).toBe('cancelled');
    const rooms = new RoomService({ floor: 'addressed', dataDir: f.dataDir, managed: restarted, drafts: f.h.ctx.drafts });
    cleanups.push(() => rooms.stop());
    const cancelled = attentionOf(rooms, epoch).filter(e => e.attention!.kind === 'cancelled');
    expect(cancelled).toHaveLength(1);
    expect(cancelled[0]).toMatchObject({ conversationId: session.id, teamId: null, conversationKind: 'managed', attention: { kind: 'cancelled', actionId: queued.id, state: 'restart' } });
    // The running turn's outcome became unknown at the same restart: its own record, once.
    expect(attentionOf(rooms, epoch).filter(e => e.attention!.kind === 'unknown')).toHaveLength(1);
    const before = attentionOf(rooms, epoch).length;
    await rooms.stop();
    const third = new ManagedSessions({ ...f.deps, operations: new OrchestrationStore(f.h.config.dataDir) });
    cleanups.push(() => third.shutdown());
    const roomsAgain = new RoomService({ floor: 'addressed', dataDir: f.dataDir, managed: third, drafts: f.h.ctx.drafts });
    cleanups.push(() => roomsAgain.stop());
    expect(attentionOf(roomsAgain, epoch)).toHaveLength(before);
    expect(f.adapter.calls).toHaveLength(1); // nothing was resent by either restart
  });

  it('a new approval or input request records one awaiting event each; the same request again records none', async () => {
    const f = setup(), session = f.create();
    const { epoch } = f.rooms.messageEventHistory();
    const sent = await f.managed.send(session.id, { idempotencyKey: 'h3-approval', text: 'Write the file.' });
    await waitFor(() => f.adapter.calls.length === 1, 'turn starts');
    f.adapter.ask(0);
    await waitFor(() => f.managed.get(session.id).execution === 'awaiting-approval', 'approval wait');
    f.adapter.ask(0); // the runtime repeats the same request identity
    f.adapter.ask(0, 'input', 'native-question');
    await waitFor(() => f.managed.get(session.id).execution === 'awaiting-input', 'input wait');
    const marks = attentionOf(f.rooms, epoch);
    expect(marks.map(e => e.attention!.kind)).toEqual(['awaiting_approval', 'awaiting_input']);
    expect(marks.every(e => e.attention!.actionId === sent.id && e.conversationKind === 'managed')).toBe(true);
    expect(new Set(marks.map(e => e.attention!.state)).size).toBe(2);
  });

  it('a turn that ends failed without a completed reply records failed; one with a completed reply records nothing', async () => {
    const f = setup(), session = f.create();
    const { epoch } = f.rooms.messageEventHistory();
    await f.managed.send(session.id, { idempotencyKey: 'h3-fails', text: 'one' });
    await waitFor(() => f.adapter.calls.length === 1, 'turn starts');
    f.adapter.calls[0]!.finish({ state: 'failed', error: 'synthetic failure' });
    await waitFor(() => f.managed.get(session.id).execution === 'failed', 'turn fails');
    const second = await f.managed.send(session.id, { idempotencyKey: 'h3-replies', text: 'two' });
    await waitFor(() => f.adapter.calls.length === 2, 'second turn starts');
    // its reply only after its submission (send speed: the checks that guard input are joined before it)
    await waitFor(() => second.delivery === 'acknowledged' || undefined);
    f.adapter.calls[1]!.sink.event({ kind: 'text', text: 'A full answer.', itemId: 'item-1' });
    f.adapter.calls[1]!.sink.messageCompleted?.('item-1');
    await new Promise(resolve => setTimeout(resolve, 250));
    f.adapter.calls[1]!.finish({ state: 'failed', error: 'after the reply' });
    await waitFor(() => f.managed.get(session.id).execution === 'failed' && !f.managed.get(session.id).activeAction, 'second turn ends');
    const marks = attentionOf(f.rooms, epoch);
    expect(marks.map(e => [e.attention!.kind, e.attention!.state])).toEqual([['failed', 'turn']]);
    expect(marks[0]!.attention!.actionId).toBe(f.managed.snapshot(session.id).actions[0]!.id);
  });

  it('a delivery the team service cancels itself records exactly one attention event, and a repeat records none', async () => {
    const f = setup(), builder = f.create(), verifier = f.create();
    const team = f.rooms.teams.create({ idempotencyKey: randomUUID(), name: 'H3 team', objective: 'Check attention.', isolation: 'shared', participants: [{ sessionId: builder.id, handle: 'builder' }, { sessionId: verifier.id, handle: 'verifier' }] });
    const teamId = team.team.id, roomId = team.team.conversations[0]!;
    const { epoch } = f.rooms.messageEventHistory();
    f.rooms.teams.updateParticipant(teamId, 'builder', { paused: true });
    f.rooms.send(roomId, { idempotencyKey: randomUUID(), text: '@builder start when you can' });
    const queued = f.rooms.snapshot(roomId).deliveries[0]!;
    expect(queued.state).toBe('queued');
    f.rooms.teams.removeParticipant(teamId, 'builder');
    expect(f.rooms.snapshot(roomId).deliveries[0]!.state).toBe('cancelled');
    const marks = attentionOf(f.rooms, epoch);
    expect(marks).toHaveLength(1);
    expect(marks[0]).toMatchObject({ conversationId: roomId, teamId, origin: 'unknown', attention: { kind: 'cancelled', actionId: queued.id, state: 'settled' } });
    const internals = f.rooms as unknown as { commit: (fn: () => void) => void; noteDeliveryAttention: (r: unknown, x: unknown, s: string) => void; state: { rooms: Array<{ id: string }>; deliveries: Array<{ id: string }> } };
    internals.commit(() => internals.noteDeliveryAttention(internals.state.rooms.find(r => r.id === roomId), internals.state.deliveries.find(x => x.id === queued.id), 'settled'));
    expect(attentionOf(f.rooms, epoch)).toHaveLength(1);
    expect(f.adapter.calls).toHaveLength(0); // nothing was ever sent
  });

  it('an archived conversation is skipped', async () => {
    const f = setup(), session = f.create(), other = f.create();
    const { epoch } = f.rooms.messageEventHistory();
    f.managed.archive(session.id);
    const note = (sessionId: string) => f.managed.attention!({ sessionId, actionId: randomUUID(), actionKey: `k-${randomUUID()}`, kind: 'failed', state: 'turn' });
    note(session.id); note(other.id);
    expect(attentionOf(f.rooms, epoch).map(e => e.conversationId)).toEqual([other.id]);
    const { room } = f.rooms.create({ idempotencyKey: randomUUID(), title: 'Archived room', participants: [{ sessionId: f.create().id, handle: 'peer' }, { sessionId: other.id, handle: 'codex' }] });
    f.rooms.archive(room.id);
    const internals = f.rooms as unknown as { commit: (fn: () => void) => void; noteAttention: (c: unknown, k: string, a: string, s: string) => void };
    internals.commit(() => internals.noteAttention({ id: room.id, teamId: null }, 'held', randomUUID(), 'restart'));
    expect(attentionOf(f.rooms, epoch)).toHaveLength(1);
  });
});

/** The c253f94 schemas, copied: what an older gateway accepts. Strict, so any new field would be rejected. */
const oldHead = z.object({ epoch: z.string().uuid(), head: z.number().int().nonnegative().safe(), oldest: z.number().int().positive().safe(), gap: z.boolean() }).strict();
const oldObservation = z.object({ conversationId: z.string().regex(/^[a-f0-9]{32}$/), teamId: z.string().regex(/^[a-f0-9]{32}$/).nullable(), messageSeq: z.number().int().positive().safe(), sourceSeq: z.number().int().positive().safe(), at: z.iso.datetime({ offset: true }), mentionedAura: z.boolean(), origin: z.enum(['aura', 'other', 'unknown']), conversationKind: z.literal('managed').optional() }).strict();
const oldHistory = z.object({ epoch: z.string().uuid(), head: z.number().int().nonnegative().safe(), oldest: z.number().int().positive().safe(), gap: z.boolean(), events: z.array(oldObservation) }).strict();

describe('H3 internal routes: an older gateway receives exactly what it did before', () => {
  it('rejects nothing it did not ask for, and a gateway that asks receives the meaning', async () => {
    const f = setup(), session = f.create(), app = new Hono();
    registerMcpEvents(app, { ...f.h.ctx, rooms: f.rooms });
    const key = deliveryKey(f.h.config.dataDir);
    const get = (url: string) => app.request(`http://127.0.0.1:4871${url}`, { headers: { 'X-Agentic-OS-MCP-Delivery': key } });
    const head = oldHead.parse(await (await get('/platform/mcp/events/head')).json());
    f.managed.attention!({ sessionId: session.id, actionId: randomUUID(), actionKey: 'h3-old', kind: 'unknown', state: 'restart' });
    const old = oldHistory.parse(await (await get(`/platform/mcp/events/history?epoch=${head.epoch}&after=0`)).json());
    expect(old.events).toHaveLength(1);
    expect(old.events[0]).toMatchObject({ origin: 'unknown', conversationKind: 'managed' });
    // The old stream: every line parses with the old schema.
    const stream = await get(`/platform/mcp/events/stream?epoch=${head.epoch}&after=0`);
    expect(stream.status).toBe(200);
    const reader = stream.body!.getReader(), first = await reader.read();
    expect(oldObservation.parse(JSON.parse(Buffer.from(first.value!).toString('utf8').trim()))).toMatchObject({ sourceSeq: 1 });
    await reader.cancel();
    // A gateway that asks.
    expect(await (await get('/platform/mcp/events/head?features=1')).json()).toMatchObject({ features: expect.arrayContaining(['attention']) });
    const asked = await (await get(`/platform/mcp/events/history?epoch=${head.epoch}&after=0&attention=1`)).json() as { events: Array<{ attention?: unknown }> };
    expect(asked.events[0]!.attention).toMatchObject({ kind: 'unknown', state: 'restart' });
    expect((await get(`/platform/mcp/events/history?epoch=${head.epoch}&after=0&attention=yes`)).status).toBe(400);
  });
});
