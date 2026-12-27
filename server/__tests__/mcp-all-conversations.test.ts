import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import type { ManagedEvent } from '../../shared/unified.js';
import { RoomService } from '../orchestration/rooms.js';
import { testApp, waitFor } from './helpers.js';

const at = '2026-10-28T12:00:00.000Z';

function fixture() {
  const h = testApp(), managed = h.ctx.agents.managed!, store = h.ctx.orchestration.store;
  const session = managed.create({ idempotencyKey: randomUUID(), provider: 'codex', title: 'Individual agent', config: { model: 'fixture', policy: 'review', trustRuntime: true } });
  const actionId = randomUUID(), long = `${'A'.repeat(7990)} Bearer aos_mcp_${'x'.repeat(43)} ${'B'.repeat(9000)}`;
  store.mutate(s => { s.managed.actions.push({ id: actionId, key: 'direct-test', digest: 'test', sessionId: session.id, kind: 'send', delivery: 'acknowledged', createdAt: at, updatedAt: at, text: long }); });
  const append = (values: Array<Pick<ManagedEvent, 'kind' | 'text'> & Partial<ManagedEvent>>) => {
    const start = store.managedHistory.nextSeq;
    store.appendManagedEvents(values.map((value, i) => ({ id: `fixture:${start + i}`, seq: start + i, sessionId: session.id, actionId, generation: 'fixture', observedAt: at, ...value })));
  };
  return { ...h, managed, store, session, actionId, long, append };
}

describe('all-conversation managed source and reads', () => {
  it('replays committed human and completed agent messages, not streamed fragments or room mirrors', async () => {
    const h = fixture(), rooms = h.ctx.rooms, initial = rooms.messageEventHead();
    h.append([{ kind: 'user', text: 'short projection', sourceId: h.actionId, detail: { provenance: 'user' } }]);
    h.append([{ kind: 'text', text: 'first ' }, { kind: 'text', text: 'second' }]);
    expect(rooms.messageEventHistory(0, initial.epoch).events).toHaveLength(1);
    h.append([{ kind: 'state', text: '', detail: { aosMessageComplete: true, provenance: 'agent' } }]);
    h.append([{ kind: 'user', text: 'room mirror', detail: { provenance: 'room' } }]);
    const history = rooms.messageEventHistory(0, initial.epoch);
    expect(history.events).toHaveLength(2);
    expect(history.events.map(e => e.conversationKind)).toEqual(['managed', 'managed']);
    expect(JSON.stringify(history.events)).not.toContain('short projection');
    expect(h.managed.retainedMessage(h.session.id, history.events[1]!.messageSeq)).toMatchObject({ from: 'agent', text: 'first second', complete: true });

    const deliveryKey = fs.readFileSync(path.join(h.config.dataDir, 'mcp', 'delivery.key'), 'utf8').trim();
    const route = `/api/platform/mcp/managed/${h.session.id}/messages/${history.events[0]!.messageSeq}`;
    // without the gateway's key the read is refused before the route, as every read without a key is (security review H2)
    expect((await h.app.request(`http://127.0.0.1:4871${route}?offset=0`)).status).toBe(403);
    const page = async (offset: number) => (await h.app.request(`http://127.0.0.1:4871${route}?offset=${offset}`, { headers: { 'X-Agentic-OS-MCP-Delivery': deliveryKey } })).json() as Promise<{ text: string; nextTextOffset: number | null; retainedComplete: boolean }>;
    const pages = [await page(0)];
    while (pages.at(-1)!.nextTextOffset !== null) pages.push(await page(pages.at(-1)!.nextTextOffset!));
    const text = pages.map(p => p.text).join('');
    expect(pages.every(p => p.retainedComplete)).toBe(true);
    expect(text).toContain('B'.repeat(9000));
    expect(text).not.toContain('aos_mcp_');
  });

  it('recovers a committed managed event after the room observer stops and preserves the same source cursor', async () => {
    const h = fixture(), initial = h.ctx.rooms.messageEventHead();
    await h.ctx.rooms.stop();
    h.append([{ kind: 'user', text: 'offline event', sourceId: h.actionId, detail: { provenance: 'user' } }]);
    const rooms = new RoomService({ floor: 'addressed', dataDir: h.config.dataDir, managed: h.managed, drafts: h.ctx.drafts });
    const history = rooms.messageEventHistory(0, initial.epoch);
    expect(history).toMatchObject({ epoch: initial.epoch, head: 1, gap: false });
    expect(history.events).toHaveLength(1);
    expect(rooms.messageEventHistory(0, initial.epoch).events).toEqual(history.events);
    await rooms.stop();
  });

  it('marks retained text as partial after restart when completion was not journaled', async () => {
    const h = fixture(), initial = h.ctx.rooms.messageEventHead();
    h.append([{ kind: 'user', text: 'input', sourceId: h.actionId, detail: { provenance: 'user' } }, { kind: 'text', text: 'partial reply', itemId: 'partial' }]);
    await h.ctx.rooms.stop();
    const rooms = new RoomService({ floor: 'addressed', dataDir: h.config.dataDir, managed: h.managed, drafts: h.ctx.drafts });
    rooms.messageEventHead();
    const history = await waitFor(() => { const current = rooms.messageEventHistory(0, initial.epoch); return current.events.length === 2 ? current : undefined; });
    expect(h.managed.retainedMessage(h.session.id, history.events[1]!.messageSeq)).toMatchObject({ text: 'partial reply', complete: false });
    await rooms.stop();
  });

  it('captures messages in a managed conversation created after the feed starts', () => {
    const h = fixture(), initial = h.ctx.rooms.messageEventHead();
    const future = h.managed.create({ idempotencyKey: randomUUID(), provider: 'codex', title: 'Later agent', config: { model: 'fixture', policy: 'review', trustRuntime: true } });
    const actionId = randomUUID();
    h.store.mutate(s => { s.managed.actions.push({ id: actionId, key: 'future-input', digest: 'test', sessionId: future.id, kind: 'send', delivery: 'acknowledged', createdAt: at, updatedAt: at, text: 'later message' }); });
    h.append([{ kind: 'user', text: 'later message', sessionId: future.id, actionId, sourceId: actionId, detail: { provenance: 'user' } }]);
    const events = h.ctx.rooms.messageEventHistory(0, initial.epoch).events;
    expect(events).toMatchObject([{ conversationId: future.id, conversationKind: 'managed', origin: 'other' }]);
  });

  it('does not authorize delivery or text reads for an archived managed conversation', async () => {
    const h = fixture(), initial = h.ctx.rooms.messageEventHead();
    h.append([{ kind: 'user', text: 'input', sourceId: h.actionId, detail: { provenance: 'user' } }]);
    const seq = h.ctx.rooms.messageEventHistory(0, initial.epoch).events[0]!.messageSeq;
    const key = fs.readFileSync(path.join(h.config.dataDir, 'mcp', 'delivery.key'), 'utf8').trim(), headers = { 'X-Agentic-OS-MCP-Delivery': key };
    h.managed.archive(h.session.id);
    const meta = await h.app.request(`http://127.0.0.1:4871/api/platform/mcp/events/meta?conversation_id=${h.session.id}&conversation_kind=managed`, { headers });
    expect(await meta.json()).toMatchObject({ allowed: false });
    const read = await h.app.request(`http://127.0.0.1:4871/api/platform/mcp/managed/${h.session.id}/messages/${seq}?offset=0`, { headers });
    expect(read.status).toBe(404);
  });

  it('reports a gap instead of skipping managed journal records lost to bounded retention', async () => {
    const h = fixture(), initial = h.ctx.rooms.messageEventHead();
    await h.ctx.rooms.stop();
    for (let i = 0; i < 31; i++) h.append(Array.from({ length: i === 30 ? 1 : 100 }, () => ({ kind: 'tool' as const, text: '' })));
    const rooms = new RoomService({ floor: 'addressed', dataDir: h.config.dataDir, managed: h.managed, drafts: h.ctx.drafts });
    expect(rooms.messageEventHistory(0, initial.epoch)).toMatchObject({ gap: true, events: [] });
    await rooms.stop();
  });
});
