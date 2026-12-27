import fs from 'node:fs';
import path from 'node:path';
import net from 'node:net';
import { randomBytes, randomUUID } from 'node:crypto';
import { serve } from '@hono/node-server';
import { afterEach, describe, expect, it } from 'vitest';
import { createApp } from '../app.js';
import { RoomService } from '../orchestration/rooms.js';
import { Backend } from '../mcp-gateway/backend.js';
import { Credentials, hashToken, type AuditRecord, type Registry } from '../mcp-gateway/security.js';
import { EventStore } from '../mcp-gateway/event-store.js';
import { EventService } from '../mcp-gateway/event-service.js';
import { startGateway } from '../mcp-gateway/server.js';
import { answerVolumeCheck, testApp, tmpDir } from './helpers.js';

answerVolumeCheck();

const room = 'a'.repeat(32), at = '2026-10-27T12:00:00.000Z';
const secret = `whsec_${Buffer.alloc(32, 5).toString('base64')}`, url = 'https://callback.example/events';
const cleanup: Array<() => Promise<void>> = [];
afterEach(async () => { for (const close of cleanup.splice(0).reverse()) await close(); });
async function freePort() {
  const server = net.createServer(); await new Promise<void>(r => server.listen(0, '127.0.0.1', r));
  const port = (server.address() as net.AddressInfo).port; await new Promise<void>(r => server.close(() => r())); return port;
}
async function waitFor(condition: () => boolean) {
  const end = Date.now() + 5000;
  while (!condition()) { if (Date.now() > end) throw new Error('fixture timed out'); await new Promise(r => setTimeout(r, 10)); }
}
async function setup() {
  const h = testApp(), root = tmpDir('aos-event-integration-'), dir = path.join(root, 'rooms'); fs.mkdirSync(dir);
  fs.writeFileSync(path.join(dir, 'rooms.json'), JSON.stringify({ schemaVersion: 2, rooms: [{ id: room, key: 'fixture', version: 2, title: 'Fixture', cwd: root, participants: [], defaultRecipients: [], revision: 1, createdAt: at, updatedAt: at }], messages: [], deliveries: [], nextSeq: {}, teams: [], tasks: [], actions: [], activity: [], artifacts: [] }));
  const rooms = new RoomService({ floor: 'addressed', dataDir: root, managed: h.ctx.agents.managed!, drafts: h.ctx.drafts });
  const port = await freePort(), app = createApp({ ...h.ctx, config: { ...h.config, dataDir: root, port }, rooms });
  const server = serve({ fetch: app.fetch, hostname: '127.0.0.1', port });
  if (!server.listening) await new Promise<void>(resolve => server.once('listening', resolve));
  cleanup.push(() => new Promise<void>((resolve, reject) => { server.close(error => error ? reject(error) : resolve()); server.closeAllConnections(); }));
  const token = `aos_mcp_${randomBytes(32).toString('base64url')}`, limited = `aos_mcp_${randomBytes(32).toString('base64url')}`, file = path.join(root, 'clients.json');
  const registry: Registry = { version: 1, clients: [{ id: 'aura', tokenHash: hashToken(token), scopes: ['read_messages', 'list_conversations'], expiresAt: new Date(Date.now() + 600_000).toISOString() }, { id: 'limited', tokenHash: hashToken(limited), scopes: ['get_system_status'], expiresAt: new Date(Date.now() + 600_000).toISOString() }] };
  fs.writeFileSync(file, JSON.stringify(registry));
  const auth = new Credentials(file), backend = new Backend(`http://127.0.0.1:${port}`, undefined, undefined, path.join(root, 'mcp', 'delivery.key'));
  const store = await EventStore.open(path.join(root, 'events.sqlite'), Buffer.alloc(32, 12));
  const calls: Array<Record<string, unknown>> = [], audits: AuditRecord[] = [], behavior = { failChallenge: false };
  const events = new EventService({ store, backend, auth, listener: 'local', enabled: () => true, webhook: { resolve: async () => [{ address: '8.8.8.8', family: 4 }], send: async (_url, _address, _headers, bytes) => {
    const body = JSON.parse(bytes.toString()) as Record<string, unknown>;
    if (body.type === 'verification') return { status: 200, body: Buffer.from(JSON.stringify({ challenge: behavior.failChallenge ? 'wrong' : body.challenge })) };
    calls.push(body); return { status: 200, body: Buffer.alloc(0) };
  } } });
  const gateway = await startGateway({ port: 0, credentials: auth, backend, events, audit: e => audits.push(e) }); cleanup.push(gateway.close);
  const metadata = { 'io.modelcontextprotocol/protocolVersion': '2026-07-28', 'io.modelcontextprotocol/clientInfo': { name: 'fixture', version: '1' }, 'io.modelcontextprotocol/clientCapabilities': {} };
  const rpc = async (method: string, params: unknown = {}, credential = token, accept = 'application/json, text/event-stream', version: string | null = '2026-07-28') => {
    const modern = version === '2026-07-28';
    const input = params as Record<string, unknown>;
    const response = await fetch(gateway.url, { method: 'POST', headers: { authorization: `Bearer ${credential}`, 'content-type': 'application/json', accept, ...(version ? { 'mcp-protocol-version': version } : {}), ...(modern ? { 'mcp-method': method, ...(method === 'tools/call' ? { 'mcp-name': String(input.name) } : {}) } : {}) }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params: { ...input, ...(modern ? { _meta: metadata } : {}) } }) });
    return { status: response.status, body: await response.json() as any };
  };
  return { h, rooms, calls, audits, rpc, token, limited, registry, file, behavior, gateway, metadata };
}

describe('MCP events over the existing gateway', () => {
  it('subscribes once to all rooms and managed messages, then reads a managed message through MCP', async () => {
    const f = await setup(), delivery = { mode: 'webhook', url, secret }, args = { all_conversations: true };
    f.registry.clients[0]!.scopes.push('read_managed_messages'); fs.writeFileSync(f.file, JSON.stringify(f.registry));
    expect((await f.rpc('events/subscribe', { name: 'message.created', arguments: args, delivery, cursor: null })).body.result.id).toMatch(/^sub_/);
    f.rooms.send(room, { idempotencyKey: randomUUID(), text: 'Synthetic room message', quiet: true });
    f.rooms.send(room, { idempotencyKey: randomUUID(), text: 'Synthetic Aura message', quiet: true, sender: { id: 'aura', name: 'Aura', platform: 'ChatGPT' } });
    const managed = f.h.ctx.agents.managed!, session = managed.create({ idempotencyKey: randomUUID(), provider: 'codex', title: 'Future agent', config: { model: 'fixture', policy: 'review', trustRuntime: true } });
    const store = f.h.ctx.orchestration.store, actionId = randomUUID(), longText = 'synthetic managed message '.repeat(500), now = new Date().toISOString();
    store.mutate(s => { s.managed.actions.push({ id: actionId, key: 'managed-integration', digest: 'fixture', sessionId: session.id, kind: 'send', delivery: 'acknowledged', createdAt: now, updatedAt: now, text: longText }); });
    const seq = store.managedHistory.nextSeq;
    store.appendManagedEvents([{ id: `fixture:${seq}`, seq, sessionId: session.id, actionId, generation: 'fixture', sourceId: actionId, kind: 'user', observedAt: now, text: 'synthetic projection', detail: { provenance: 'user' } }]);
    await waitFor(() => f.calls.length === 2);
    expect(f.calls.map(c => (c.data as { conversation_id: string }).conversation_id)).toEqual([room, session.id]);
    expect(f.calls[1]).toMatchObject({ data: { conversation_kind: 'managed', message_seq: seq } });
    expect(JSON.stringify(f.calls)).not.toContain('synthetic managed message');
    const read = await f.rpc('tools/call', { name: 'read_managed_messages', arguments: { conversation_id: session.id, message_seq: seq } });
    const page = read.body.result.structuredContent.data;
    expect(page).toMatchObject({ conversationId: session.id, messageSeq: seq, retainedComplete: true });
    expect(page.nextTextOffset).not.toBeNull();
    const next = await f.rpc('tools/call', { name: 'read_managed_messages', arguments: { conversation_id: session.id, message_seq: seq, text_offset: page.nextTextOffset } });
    expect(page.text + next.body.result.structuredContent.data.text).toBe(longText);
    await f.rooms.stop();
  }, 15_000);
  it('discovers, subscribes, delivers identifiers, reads the full message through the existing tool, and stops', async () => {
    const f = await setup();
    expect((await f.rpc('server/discover')).body.result).toMatchObject({ resultType: 'complete', supportedVersions: expect.arrayContaining(['2026-07-28', '2025-11-25']), capabilities: { tools: {}, events: {} }, ttlMs: 0, cacheScope: 'private' });
    expect((await f.rpc('server/discover', {}, f.token, 'application/json', null)).body.result.capabilities.events).toEqual({});
    const listed = (await f.rpc('tools/list', {}, f.token, 'application/json')).body.result;
    expect(listed).toMatchObject({ resultType: 'complete', ttlMs: 0, cacheScope: 'private' });
    expect(listed.tools.map((tool: { name: string }) => tool.name)).toContain('read_messages');
    expect((await f.rpc('tools/list', {}, f.token, 'application/json', null)).status).toBe(406);
    const event = (await f.rpc('events/list')).body.result.events[0];
    expect(event.name).toBe('message.created');
    expect(event.inputSchema).toMatchObject({ type: 'object', required: [], additionalProperties: false, properties: { all_conversations: { type: 'boolean' }, team_id: { type: 'string' }, conversation_id: { type: 'string' } } });
    expect(Object.keys(event.inputSchema).sort()).toEqual(['additionalProperties', 'properties', 'required', 'type']);
    const args = { conversation_id: room, aura_mentions_only: true }, delivery = { mode: 'webhook', url, secret };
    expect((await f.rpc('events/subscribe', { name: 'message.created', arguments: args, delivery, cursor: null })).body.result.id).toMatch(/^sub_/);
    f.rooms.send(room, { idempotencyKey: randomUUID(), text: '@aura hello from the synthetic fixture' });
    await waitFor(() => f.calls.length === 1);
    expect(f.calls[0]).toMatchObject({ name: 'message.created', data: { conversation_id: room, message_seq: 1 } });
    expect(JSON.stringify(f.calls[0])).not.toContain('synthetic fixture');
    const read = await f.rpc('tools/call', { name: 'read_messages', arguments: { conversation_id: room } });
    expect(read.body.result.resultType).toBe('complete');
    expect(read.body.result.structuredContent.data.messages[0].text).toBe('hello from the synthetic fixture');
    expect(read.body.result.structuredContent.data.messages[0].to).toContain('@aura');
    expect((await f.rpc('events/unsubscribe', { name: 'message.created', arguments: args, delivery: { mode: 'webhook', url } })).body.result).toMatchObject({ resultType: 'complete' });
    f.rooms.send(room, { idempotencyKey: randomUUID(), text: '@aura second' }); await new Promise(resolve => setTimeout(resolve, 100));
    expect(f.calls).toHaveLength(1);
    const log = JSON.stringify(f.audits); expect(log).not.toContain(secret); expect(log).not.toContain(f.token); expect(log).not.toContain('synthetic fixture');
  }, 15_000);
  it('checks modern request headers and metadata before dispatch', async () => {
    const f = await setup();
    expect((await f.rpc('ping')).body.result).toMatchObject({ resultType: 'complete' });
    const send = async (methodHeader: string, meta: Record<string, unknown>, nameHeader = 'read_messages') => {
      const response = await fetch(f.gateway.url, { method: 'POST', headers: { authorization: `Bearer ${f.token}`, 'content-type': 'application/json', accept: 'application/json, text/event-stream', 'mcp-protocol-version': '2026-07-28', 'mcp-method': methodHeader, 'mcp-name': nameHeader }, body: JSON.stringify({ jsonrpc: '2.0', id: 9, method: 'tools/call', params: { name: 'read_messages', arguments: { conversation_id: room }, _meta: meta } }) });
      return { status: response.status, body: await response.json() as any };
    };
    expect(await send('events/subscribe', f.metadata)).toMatchObject({ status: 400, body: { error: { code: -32020 } } });
    expect(await send('tools/call', f.metadata, 'send_message')).toMatchObject({ status: 400, body: { error: { code: -32020 } } });
    expect(await send('tools/call', { ...f.metadata, 'io.modelcontextprotocol/protocolVersion': '2025-11-25' })).toMatchObject({ status: 400, body: { error: { code: -32020 } } });
    expect(await send('tools/call', { 'io.modelcontextprotocol/protocolVersion': '2026-07-28' })).toMatchObject({ status: 400, body: { error: { code: -32602 } } });
    expect((await send('tools/call', f.metadata, '=?base64?cmVhZF9tZXNzYWdlcw==?=')).body.result.resultType).toBe('complete');
    expect(await f.rpc('unknown/method')).toMatchObject({ status: 404, body: { error: { code: -32601 } } });
    expect(await f.rpc('initialize')).toMatchObject({ status: 404, body: { error: { code: -32601 } } });
    const futureVersion = '2030-01-01';
    const future = await fetch(f.gateway.url, { method: 'POST', headers: { authorization: `Bearer ${f.token}`, 'content-type': 'application/json', accept: 'application/json, text/event-stream', 'mcp-protocol-version': futureVersion, 'mcp-method': 'server/discover' }, body: JSON.stringify({ jsonrpc: '2.0', id: 10, method: 'server/discover', params: { _meta: { ...f.metadata, 'io.modelcontextprotocol/protocolVersion': futureVersion } } }) });
    expect(future.status).toBe(400);
    expect(await future.json()).toMatchObject({ error: { code: -32022, data: { requested: futureVersion, supported: expect.arrayContaining(['2026-07-28', '2025-11-25']) } } });
  }, 15_000);
  it('does not advertise or grant event access to a principal without message-read scope', async () => {
    const f = await setup();
    expect((await f.rpc('server/discover', {}, f.limited)).body.result.capabilities.events).toBeUndefined();
    expect((await f.rpc('events/list', {}, f.limited)).body.error.data.reason).toBe('not_authorized');
    const result = await f.rpc('events/subscribe', { name: 'message.created', arguments: { conversation_id: room }, delivery: { mode: 'webhook', url, secret } }, f.limited);
    expect(result.body.error.data.reason).toBe('not_authorized'); expect(f.calls).toHaveLength(0);
  }, 15_000);
  it('an assistant the owner turned Off cannot subscribe and is sent nothing; its subscription is kept and goes on when it is on again (S9, 2026-11-20)', async () => {
    const f = await setup(), args = { conversation_id: room }, delivery = { mode: 'webhook', url, secret }, USER = { kind: 'user' as const };
    const seqs = () => f.calls.map(c => (c.data as { message_seq: number }).message_seq);
    // with no level set, as before
    expect((await f.rpc('events/subscribe', { name: 'message.created', arguments: args, delivery, cursor: null })).body.result.id).toMatch(/^sub_/);
    f.rooms.send(room, { idempotencyKey: randomUUID(), text: 'Synthetic one', quiet: true });
    await waitFor(() => f.calls.length === 1);
    // Off on the PC: the delivery that falls due is refused by the service for this assistant and dropped by the gateway
    f.h.ctx.trust.setAssistantLevel(USER, 'aura', 'off');
    f.rooms.send(room, { idempotencyKey: randomUUID(), text: 'Synthetic two', quiet: true });
    await waitFor(() => f.h.ctx.trust.connectionRecords().records.some(r => r.code === 'TURNED_OFF'));
    expect(f.h.ctx.trust.connectionRecords().records[0]).toMatchObject({ outcome: 'denied', code: 'TURNED_OFF', for: { kind: 'external', id: 'aura' }, via: { kind: 'gateway', tool: 'events' } });
    // and a new subscription is refused
    const refused = await f.rpc('events/subscribe', { name: 'message.created', arguments: args, delivery: { ...delivery, url: 'https://callback.example/other' }, cursor: null });
    expect(refused.body.error.data.reason).toBe('not_authorized');
    // on again: the next message wakes it on the same subscription; the one sent while it was Off does not come back
    f.h.ctx.trust.setAssistantLevel(USER, 'aura', 'act');
    f.rooms.send(room, { idempotencyKey: randomUUID(), text: 'Synthetic three', quiet: true });
    await waitFor(() => f.calls.length === 2);
    await new Promise(resolve => setTimeout(resolve, 100));
    expect(seqs()).toEqual([1, 3]);
    await f.rooms.stop();
  }, 15_000);
  it('returns the specified callback error and never activates a failed verification', async () => {
    const f = await setup(); f.behavior.failChallenge = true;
    const result = await f.rpc('events/subscribe', { name: 'message.created', arguments: { conversation_id: room }, delivery: { mode: 'webhook', url, secret } });
    expect(result.body.error).toMatchObject({ code: -32015, message: 'CallbackEndpointError', data: { reason: 'challenge_failed' } });
    f.rooms.send(room, { idempotencyKey: randomUUID(), text: '@aura failed verification' });
    await new Promise(resolve => setTimeout(resolve, 100)); expect(f.calls).toHaveLength(0);
  }, 15_000);
});
