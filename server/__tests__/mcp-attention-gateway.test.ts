import fs from 'node:fs';
import path from 'node:path';
import net from 'node:net';
import { randomBytes, randomUUID } from 'node:crypto';
import { serve } from '@hono/node-server';
import { afterEach, describe, expect, it, vi } from 'vitest';
vi.mock('../agents/managed/windows-process.js', () => ({ inspectWindowsProcess: () => { throw Error('HOST PROCESS ACCESS FORBIDDEN IN ATTENTION FIXTURES'); } }));
vi.mock('../providers/common.js', async original => ({ ...await original<object>(), endOwnedChild: () => { throw Error('BARE PID TERMINATION FORBIDDEN'); } }));
import { EventService } from '../mcp-gateway/event-service.js';
import { EventStore } from '../mcp-gateway/event-store.js';
import { Backend } from '../mcp-gateway/backend.js';
import { Credentials, hashToken, type Registry } from '../mcp-gateway/security.js';
import type { MessageObservation } from '../mcp-gateway/event-definition.js';
import type { CallbackDependencies } from '../mcp-gateway/event-webhook.js';
import { ManagedSessions } from '../agents/managed/service.js';
import { RuntimeNotStarted, type RuntimeAdapter, type RuntimeHandle } from '../agents/managed/contract.js';
import type { ProcessInspector } from '../agents/managed/custody.js';
import { RoomService } from '../orchestration/rooms.js';
import { answerVolumeCheck, createApp, testApp, tmpDir } from './helpers.js';

answerVolumeCheck();

/**
 * Herdr H3 (2026-11-07): conversation.attention on the gateway side. A stand-in source and callback, and once the real
 * service routes on an ephemeral loopback port with a stand-in runtime that refuses every start. No real gateway (4875,
 * 4878, 4879), key registry, subscription or session is reached.
 */

const team = 'a'.repeat(32), room = 'b'.repeat(32), managedId = 'c'.repeat(32), epoch = randomUUID();
const secret = `whsec_${Buffer.alloc(32, 7).toString('base64')}`, url = 'https://callback.example/attention';
const created = { name: 'message.created', arguments: { team_id: team }, delivery: { mode: 'webhook', url, secret }, cursor: null };
const attention = { ...created, name: 'conversation.attention' };
const observation = (seq: number, changes: Partial<MessageObservation> = {}): MessageObservation => ({ conversationId: room, teamId: team, messageSeq: seq, sourceSeq: seq, at: '2026-11-07T00:00:00Z', mentionedAura: false, origin: 'other', ...changes });
const mark = (seq: number, kind: NonNullable<MessageObservation['attention']>['kind'], actionId: string, state = 'settled', changes: Partial<MessageObservation> = {}) => observation(seq, { origin: 'unknown', attention: { kind, actionId, state }, ...changes });

class Source {
  events: MessageObservation[] = []; denied = new Set<string>(); features?: string[]; streams: Array<{ attention?: boolean }> = []; histories: Array<{ attention?: boolean }> = []; private wake?: () => void;
  async eventHead() { return { epoch, head: this.events.at(-1)?.sourceSeq ?? 0, oldest: 1, gap: false, ...(this.features ? { features: this.features } : {}) }; }
  async eventMeta() { const { features: _f, ...head } = await this.eventHead(); return { ...head, allowed: true }; }
  async eventResource(id: string) { const { features: _f, ...head } = await this.eventHead(); return { ...head, allowed: !this.denied.has(id) }; }
  async eventHistory(_epoch: string, after: number, _signal?: AbortSignal, opts: { attention?: boolean } = {}) { this.histories.push(opts); const { features: _f, ...head } = await this.eventHead(); return { ...head, events: this.events.filter(e => e.sourceSeq > after) }; }
  async *eventStream(_epoch: string, after: number, signal: AbortSignal, opts: { attention?: boolean } = {}): AsyncGenerator<MessageObservation> {
    this.streams.push(opts);
    let offset = after;
    while (!signal.aborted) {
      const events = this.events.filter(e => e.sourceSeq > offset);
      if (events.length) { for (const e of events) { offset = e.sourceSeq; yield e; } continue; }
      await new Promise<void>(resolve => { const done = () => { this.wake = undefined; signal.removeEventListener('abort', done); resolve(); }; this.wake = done; signal.addEventListener('abort', done, { once: true }); if (signal.aborted) done(); });
    }
  }
  emit(event: MessageObservation) { this.events.push(event); this.wake?.(); }
}
async function waitFor(condition: () => boolean, ms = 4000) {
  const end = Date.now() + ms;
  while (!condition()) { if (Date.now() > end) throw new Error('fixture timed out'); await new Promise(resolve => setTimeout(resolve, 10)); }
}
const settle = () => new Promise(resolve => setTimeout(resolve, 150));
const cleanup: Array<() => Promise<unknown> | unknown> = [];
afterEach(async () => { for (const close of cleanup.splice(0).reverse()) await close(); });

async function fixture(source = new Source(), scopes = ['read_messages']) {
  const root = tmpDir('aos-attention-gateway-'), file = path.join(root, 'store.sqlite'), registryFile = path.join(root, 'clients.json');
  const token = `aos_mcp_${randomBytes(32).toString('base64url')}`, registry: Registry = { version: 1, clients: [{ id: 'aura', listener: 'aura', scopes, tokenHash: hashToken(token), expiresAt: new Date(Date.now() + 600_000).toISOString() }] };
  fs.writeFileSync(registryFile, JSON.stringify(registry));
  const bodies: Array<Record<string, unknown>> = [];
  const webhook: CallbackDependencies = { resolve: async () => [{ address: '8.8.8.8', family: 4 }], send: async (_url, _address, _headers, bytes) => {
    const body = JSON.parse(bytes.toString()) as Record<string, unknown>;
    if (body.type === 'verification') return { status: 200, body: Buffer.from(JSON.stringify({ challenge: body.challenge })) };
    bodies.push(body); return { status: 200, body: Buffer.alloc(0) };
  } };
  const key = Buffer.alloc(32, 33), store = await EventStore.open(file, key), auth = new Credentials(registryFile, Date.now, 'aura');
  const service = new EventService({ store, backend: source, auth, listener: 'aura', enabled: () => true, webhook }); service.start();
  let closed = false;
  cleanup.push(() => closed ? undefined : service.close());
  return { source, bodies, service, store, file, key, header: `Bearer ${token}`, close: async () => { closed = true; await service.close(); } };
}

describe('H3 conversation.attention at the gateway', () => {
  it('a subscription that did not opt in receives nothing new', async () => {
    const f = await fixture();
    await f.service.subscribe(f.header, created);
    f.source.emit(mark(1, 'failed', randomUUID()));
    f.source.emit(observation(2));
    await waitFor(() => f.bodies.length === 1); await settle();
    expect(f.bodies).toHaveLength(1);
    expect(f.bodies[0]).toMatchObject({ name: 'message.created', data: { message_seq: 2 } });
  });

  it('an opted-in subscription is woken once per transition, with metadata only; a repeated state wakes no one', async () => {
    const f = await fixture(), action = randomUUID();
    const sub = await f.service.subscribe(f.header, attention);
    expect(sub.id).not.toBe((await (async () => { const g = await fixture(); return g.service.subscribe(g.header, created); })()).id);
    f.source.emit(observation(1)); // a message: not this subscription's event
    f.source.emit(mark(2, 'failed', action));
    f.source.emit(mark(3, 'failed', action)); // the same transition recorded again
    f.source.emit(mark(4, 'awaiting_approval', action, randomUUID(), { conversationId: managedId, teamId: null, conversationKind: 'managed' }));
    await waitFor(() => f.bodies.length === 1); await settle();
    // Team-filtered: the managed record has no team, so only the room's failure arrives.
    expect(f.bodies).toHaveLength(1);
    const body = f.bodies[0]!;
    expect(body).toMatchObject({ name: 'conversation.attention', data: { conversation_id: room, team_id: team, kind: 'failed', action_id: action } });
    expect(Object.keys(body.data as object).sort()).toEqual(['action_id', 'conversation_id', 'kind', 'team_id']);
    expect(JSON.stringify(body)).not.toContain('settled'); // the internal state never leaves the PC
    // The outbox rows reopen under the stored-state validation.
    await f.close();
    const reopened = await EventStore.open(f.file, f.key); reopened.close();
  });

  it('an all-conversations subscription receives managed attention with conversation_kind, and skips an archived conversation', async () => {
    const f = await fixture(new Source(), ['read_messages', 'read_managed_messages']), kept = randomUUID();
    await f.service.subscribe(f.header, { ...attention, arguments: { all_conversations: true } });
    f.source.denied.add(managedId); // the service reports the conversation as archived or gone
    f.source.emit(mark(1, 'cancelled', randomUUID(), 'restart', { conversationId: managedId, teamId: null, conversationKind: 'managed' }));
    f.source.emit(mark(2, 'unknown', kept, 'restart', { conversationId: 'd'.repeat(32), teamId: null, conversationKind: 'managed' }));
    await waitFor(() => f.bodies.length === 1); await settle();
    expect(f.bodies).toHaveLength(1);
    expect(f.bodies[0]).toMatchObject({ data: { conversation_id: 'd'.repeat(32), team_id: null, conversation_kind: 'managed', kind: 'unknown', action_id: kept } });
  });

  it('lists both events, refuses a mention filter on attention, and asks the service only for what it offers', async () => {
    const f = await fixture();
    expect(f.service.list(f.header).events.map(e => e.name)).toEqual(['message.created', 'conversation.attention']);
    await expect(f.service.subscribe(f.header, { ...attention, arguments: { team_id: team, aura_mentions_only: true } })).rejects.toMatchObject({ reason: 'invalid_arguments' });
    await waitFor(() => f.source.streams.length === 1);
    expect(f.source.streams[0]).toMatchObject({ attention: false, heartbeat: false }); // an older service: asked for nothing new
    const g = new Source(); g.features = ['attention'];
    const h = await fixture(g);
    await waitFor(() => g.streams.length === 1);
    expect(g.streams[0]).toMatchObject({ attention: true, heartbeat: false });
    await h.service.subscribe(h.header, attention);
    expect(g.histories.at(-1)).toEqual({ attention: true });
  });
});

/** A stand-in runtime that refuses every start: nothing is ever sent. */
class Refuses implements RuntimeAdapter {
  id = 'h3-refuses'; starts = 0;
  models = async () => [{ id: 'fixture-model', label: 'Fixture model', efforts: ['high'], images: false }];
  start(): RuntimeHandle { this.starts++; throw new RuntimeNotStarted('Refused before any input.', 'PROVIDER_REFUSED'); }
}
async function freePort() {
  const server = net.createServer(); await new Promise<void>(r => server.listen(0, '127.0.0.1', r));
  const port = (server.address() as net.AddressInfo).port; await new Promise<void>(r => server.close(() => r())); return port;
}

describe('H3 end to end: the service routes, the backend and the gateway together', () => {
  it('a room delivery failing before send produces exactly one attention event, and message.created is unchanged', async () => {
    const h = testApp(); void h.ctx.rooms.stop();
    const adapter = new Refuses();
    for (const key of ['claudeProjects', 'codexSessions', 'claudeApp', 'claudeSessions']) fs.mkdirSync(path.join(h.root, 'providers', key), { recursive: true });
    const managed = new ManagedSessions({ config: h.config, store: h.ctx.store, providers: h.ctx.providers, operations: h.ctx.orchestration.store, files: h.ctx.files, notes: h.ctx.notes, checkWriter: async () => undefined, adapters: { claude: adapter, codex: adapter }, inspectProcess: (async () => ({ state: 'gone' })) as ProcessInspector });
    h.ctx.agents.managed = managed;
    const cwd = path.join(h.root, 'work'); fs.mkdirSync(cwd); h.ctx.store.state.projects.push({ id: 'h3-e2e', name: 'H3', rootPath: cwd, archived: false } as never);
    const create = () => managed.create({ idempotencyKey: randomUUID(), provider: 'codex', projectId: 'h3-e2e', title: 'Agent', config: { model: 'fixture-model', policy: 'review', trustRuntime: true } });
    const rooms = new RoomService({ floor: 'addressed', dataDir: path.join(h.root, 'rooms-data'), managed, drafts: h.ctx.drafts }); rooms.start();
    cleanup.push(async () => { await rooms.stop(); await managed.shutdown(); });
    const { room: shared } = rooms.create({ idempotencyKey: randomUUID(), title: 'Pair', participants: [{ sessionId: create().id, handle: 'peer' }, { sessionId: create().id, handle: 'codex' }] });
    const port = await freePort(), app = createApp({ ...h.ctx, config: { ...h.config, port }, rooms });
    const server = serve({ fetch: app.fetch, hostname: '127.0.0.1', port });
    if (!server.listening) await new Promise<void>(resolve => server.once('listening', resolve));
    cleanup.push(() => new Promise<void>(resolve => { server.close(() => resolve()); server.closeAllConnections(); }));
    const root = tmpDir('aos-attention-e2e-'), registryFile = path.join(root, 'clients.json'), token = `aos_mcp_${randomBytes(32).toString('base64url')}`;
    fs.writeFileSync(registryFile, JSON.stringify({ version: 1, clients: [{ id: 'aura', tokenHash: hashToken(token), scopes: ['read_messages'], expiresAt: new Date(Date.now() + 600_000).toISOString() }] } satisfies Registry));
    const bodies: Array<Record<string, unknown>> = [];
    const backend = new Backend(`http://127.0.0.1:${port}`, undefined, undefined, path.join(h.config.dataDir, 'mcp', 'delivery.key'));
    const store = await EventStore.open(path.join(root, 'events.sqlite'), Buffer.alloc(32, 44));
    const events = new EventService({ store, backend, auth: new Credentials(registryFile), listener: 'local', enabled: () => true, webhook: { resolve: async () => [{ address: '8.8.8.8', family: 4 }], send: async (_url, _address, _headers, bytes) => {
      const body = JSON.parse(bytes.toString()) as Record<string, unknown>;
      if (body.type === 'verification') return { status: 200, body: Buffer.from(JSON.stringify({ challenge: body.challenge })) };
      bodies.push(body); return { status: 200, body: Buffer.alloc(0) };
    } } });
    events.start(); cleanup.push(() => events.close());
    const header = `Bearer ${token}`, delivery = { mode: 'webhook', url, secret };
    await events.subscribe(header, { name: 'conversation.attention', arguments: { conversation_id: shared.id }, delivery, cursor: null });
    await events.subscribe(header, { name: 'message.created', arguments: { conversation_id: shared.id }, delivery: { ...delivery, url: `${url}/messages` }, cursor: null });
    rooms.send(shared.id, { idempotencyKey: randomUUID(), text: '@codex check this' });
    await waitFor(() => bodies.filter(b => b.name === 'conversation.attention').length === 1 && bodies.some(b => b.name === 'message.created'), 15_000);
    await new Promise(resolve => setTimeout(resolve, 800)); // several room ticks: nothing more arrives
    const d = rooms.snapshot(shared.id).deliveries[0]!;
    expect(d.state).toBe('failed');
    expect(adapter.starts).toBe(1);
    expect(bodies.filter(b => b.name === 'conversation.attention')).toEqual([expect.objectContaining({ data: { conversation_id: shared.id, team_id: null, kind: 'failed', action_id: d.id } })]);
    expect(bodies.filter(b => b.name === 'message.created').map(b => b.data)).toEqual([{ conversation_id: shared.id, team_id: null, message_seq: 1 }]);
  }, 30_000);
});
