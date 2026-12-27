import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { Hono } from 'hono';
import { RoomService } from '../orchestration/rooms.js';
import { registerMcpEvents } from '../platform/mcp-events.js';
import { registerMcpAccess } from '../platform/mcp-access.js';
import { testApp, tmpDir } from './helpers.js';

const roomId = 'a'.repeat(32), at = '2026-10-27T12:00:00.000Z';
function fixture() {
  const h = testApp(), root = tmpDir('aos-event-source-'), dir = path.join(root, 'rooms');
  fs.mkdirSync(dir);
  const file = path.join(dir, 'rooms.json');
  const room = { id: roomId, key: 'fixture', version: 2, title: 'Fixture', cwd: root, participants: [], defaultRecipients: [], revision: 1, createdAt: at, updatedAt: at };
  fs.writeFileSync(file, JSON.stringify({ schemaVersion: 2, rooms: [room], messages: [], deliveries: [], nextSeq: {}, teams: [], tasks: [], actions: [], activity: [], artifacts: [] }));
  const create = () => new RoomService({ floor: 'addressed', dataDir: root, managed: h.ctx.agents.managed!, drafts: h.ctx.drafts });
  return { h, root, file, create, rooms: create() };
}
afterEach(() => vi.restoreAllMocks());

describe('durable room event source', () => {
  it('pages long retained room messages after redacting across the page boundary', async () => {
    const f = fixture(), state = JSON.parse(fs.readFileSync(f.file, 'utf8'));
    state.messages = [{ roomId, seq: 1, at, author: 'user', text: `${'A'.repeat(7990)} Bearer aos_mcp_${'x'.repeat(43)} ${'B'.repeat(9000)}` }];
    state.nextSeq[roomId] = 2; fs.writeFileSync(f.file, JSON.stringify(state));
    const app = new Hono(); registerMcpAccess(app, { ...f.h.ctx, config: { ...f.h.config, dataDir: f.root }, rooms: f.create() });
    const key = fs.readFileSync(path.join(f.root, 'mcp', 'delivery.key'), 'utf8').trim();
    const get = (offset: number, headers: Record<string, string> = {}) => app.request(`http://127.0.0.1:4871/platform/mcp/conversations/${roomId}/messages/1?offset=${offset}`, { headers });
    expect((await get(0)).status).toBe(404);
    let offset: number | null = 0, text = '';
    while (offset !== null) { const res = await get(offset, { 'X-Agentic-OS-MCP-Delivery': key }); expect(res.status).toBe(200); const p = await res.json() as { message: { text: string }; nextTextOffset: number | null }; text += p.message.text; offset = p.nextTextOffset; }
    expect(text).toContain('B'.repeat(9000)); expect(text).not.toContain('aos_mcp_');
    expect((await get(999999, { 'X-Agentic-OS-MCP-Delivery': key })).status).toBe(400);
  });
  it('records only metadata with the room commit, and replays it after restart without duplicating an idempotent send', async () => {
    const f = fixture(), seen: unknown[] = [];
    const unlisten = f.rooms.onMessageEvent(event => seen.push(event));
    const initial = f.rooms.messageEventHistory();
    const key = randomUUID();
    f.rooms.send(roomId, { idempotencyKey: key, text: 'hello @Aura: secret words', quiet: true });
    f.rooms.send(roomId, { idempotencyKey: key, text: 'hello @Aura: secret words', quiet: true });
    await Promise.resolve();
    expect(seen).toHaveLength(1);
    const first = f.rooms.messageEventHistory(0, initial.epoch);
    expect(first).toMatchObject({ epoch: initial.epoch, head: 1, gap: false });
    expect(first.events[0]).toMatchObject({ conversationId: roomId, messageSeq: 1, sourceSeq: 1, mentionedAura: true, origin: 'other' });
    expect(JSON.stringify(first.events)).not.toContain('secret words');
    unlisten();
    const next = f.create();
    expect(next.messageEventHistory(0, initial.epoch).events).toEqual(first.events);
    next.send(roomId, { idempotencyKey: randomUUID(), text: '[Aura (ChatGPT), via MCP] a reply', quiet: true, sender: { id: 'aura', name: 'Aura', platform: 'ChatGPT' } });
    expect(next.messageEventHistory(1, initial.epoch).events[0]).toMatchObject({ messageSeq: 2, sourceSeq: 2, origin: 'aura' });
    next.send(roomId, { idempotencyKey: randomUUID(), text: '[Aura (ChatGPT), via MCP] legacy attribution', quiet: true });
    expect(next.messageEventHistory(2, initial.epoch).events[0]).toMatchObject({ messageSeq: 3, sourceSeq: 3, origin: 'unknown' });
  });
  it('does not notify or retain an event when the room write fails', async () => {
    const f = fixture(), seen: unknown[] = [];
    f.rooms.onMessageEvent(event => seen.push(event));
    const before = f.rooms.messageEventHistory();
    vi.spyOn(fs, 'renameSync').mockImplementation(() => { throw new Error('synthetic failed write'); });
    expect(() => f.rooms.send(roomId, { idempotencyKey: randomUUID(), text: 'not committed', quiet: true })).toThrow();
    await Promise.resolve();
    expect(seen).toEqual([]);
    expect(f.rooms.messageEventHistory(0, before.epoch).head).toBe(0);
  });
  it('posts a leading Aura mention without waking managed agents and retains the address for filtering', () => {
    const f = fixture(), initial = f.rooms.messageEventHistory();
    const snap = f.rooms.send(roomId, { idempotencyKey: randomUUID(), text: '@aura hello' });
    expect(snap.deliveries).toEqual([]);
    expect(snap.messages[0]).toMatchObject({ text: 'hello', recipients: [], externalMentions: ['aura'] });
    expect(f.rooms.messageEventHistory(0, initial.epoch).events[0]).toMatchObject({ mentionedAura: true, origin: 'other' });
  });
  it('does not treat an email-like token or a longer handle as an Aura mention', () => {
    const f = fixture(), initial = f.rooms.messageEventHistory();
    f.rooms.send(roomId, { idempotencyKey: randomUUID(), text: 'person@aura and @aural are not mentions', quiet: true });
    expect(f.rooms.messageEventHistory(0, initial.epoch).events[0]).toMatchObject({ mentionedAura: false });
  });
  it('preserves an unknown feed and reports a gap after an older writer adds a message without an event', () => {
    const f = fixture(), initial = f.rooms.messageEventHistory();
    const state = JSON.parse(fs.readFileSync(f.file, 'utf8'));
    state.nextSeq[roomId] = 2;
    fs.writeFileSync(f.file, JSON.stringify(state));
    const restarted = f.create();
    expect(restarted.messageEventHistory(0, initial.epoch)).toMatchObject({ gap: true, events: [] });
    const newer = JSON.parse(fs.readFileSync(f.file, 'utf8'));
    newer.messageEventFeed = { version: 999, evidence: 'preserve' };
    fs.writeFileSync(f.file, JSON.stringify(newer));
    const unknown = f.create();
    expect(() => unknown.messageEventHistory()).toThrow(/preserved/);
    expect(JSON.parse(fs.readFileSync(f.file, 'utf8')).messageEventFeed).toEqual({ version: 999, evidence: 'preserve' });
  });
  it('serves authorized metadata and a live internal stream, while refusing cross-resource access', async () => {
    const f = fixture(), app = new Hono();
    registerMcpEvents(app, { ...f.h.ctx, config: { ...f.h.config, dataDir: f.root }, rooms: f.rooms });
    const key = fs.readFileSync(path.join(f.root, 'mcp', 'delivery.key'), 'utf8').trim();
    const request = (url: string, credential?: string) => app.request(`http://127.0.0.1:4871${url}`, { headers: credential ? { 'X-Agentic-OS-MCP-Delivery': credential } : {} });
    const base = `/platform/mcp/events/meta?conversation_id=${roomId}`;
    expect((await request(base)).status).toBe(404);
    const meta = await (await request(base, key)).json() as { epoch: string; head: number; allowed: boolean };
    expect(meta).toMatchObject({ head: 0, allowed: true });
    expect(await (await request(`${base}&team_id=${'b'.repeat(32)}`, key)).json()).toMatchObject({ allowed: false });
    const stream = await request(`/platform/mcp/events/stream?epoch=${meta.epoch}&after=0`, key);
    expect(stream.status).toBe(200);
    const reader = stream.body!.getReader();
    f.rooms.send(roomId, { idempotencyKey: randomUUID(), text: '@aura private words' });
    const received = await Promise.race([reader.read(), new Promise<never>((_resolve, reject) => setTimeout(() => reject(new Error('stream timed out')), 2000))]);
    const raw = Buffer.from(received.value!).toString('utf8');
    expect(JSON.parse(raw)).toMatchObject({ conversationId: roomId, sourceSeq: 1, mentionedAura: true });
    expect(raw).not.toContain('private words');
    await reader.cancel();
    const history = await (await request(`/platform/mcp/events/history?epoch=${meta.epoch}&after=0`, key)).json() as { events: unknown[]; gap: boolean };
    expect(history).toMatchObject({ gap: false }); expect(history.events).toHaveLength(1);
  });
});
