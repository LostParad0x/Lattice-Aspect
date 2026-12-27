import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { randomBytes, randomUUID } from 'node:crypto';
import { Hono } from 'hono';
import { afterEach, describe, expect, it } from 'vitest';
import { Backend, STREAM_SILENCE_MS, StreamSilent, type StreamHeartbeat } from '../mcp-gateway/backend.js';
import { EventService } from '../mcp-gateway/event-service.js';
import { EventStore } from '../mcp-gateway/event-store.js';
import { Credentials, hashToken, type Registry } from '../mcp-gateway/security.js';
import type { MessageObservation } from '../mcp-gateway/event-definition.js';
import { HEARTBEAT_MS, registerMcpEvents } from '../platform/mcp-events.js';
import { deliveryKey } from '../platform/mcp-inbox.js';
import { RoomService } from '../orchestration/rooms.js';
import { answerVolumeCheck, testApp, tmpDir } from './helpers.js';
import { DELIVERY_PROOF_ROUTE, deliveryProof } from '../lib/delivery-proof.js';

answerVolumeCheck();

/**
 * Herdr H3 (2026-11-07): the heartbeat on the internal service-to-gateway stream. Stand-ins only: the service's routes in
 * process, a stand-in HTTP service on an ephemeral loopback port, and a stand-in callback. No real gateway (4875, 4878,
 * 4879), app (4871), key registry or subscription is reached. Every timer here is short and every server is closed.
 */

const roomId = 'a'.repeat(32), at = '2026-11-07T12:00:00.000Z';
const cleanup: Array<() => Promise<unknown> | unknown> = [];
afterEach(async () => { for (const close of cleanup.splice(0).reverse()) await close(); });
const decoder = new TextDecoder();
async function readLine(reader: ReadableStreamDefaultReader<Uint8Array>, ms: number): Promise<string | 'timeout'> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<'timeout'>(resolve => { timer = setTimeout(() => resolve('timeout'), ms); });
  const result = await Promise.race([reader.read().then(r => r.done ? 'done' : decoder.decode(r.value)), timeout]);
  clearTimeout(timer); return result;
}

function service(heartbeatMs: number) {
  const h = testApp(), root = tmpDir('aos-heartbeat-'), dir = path.join(root, 'rooms'); fs.mkdirSync(dir);
  const room = { id: roomId, key: 'fixture', version: 2, title: 'Fixture', cwd: root, participants: [], defaultRecipients: [], revision: 1, createdAt: at, updatedAt: at };
  fs.writeFileSync(path.join(dir, 'rooms.json'), JSON.stringify({ schemaVersion: 2, rooms: [room], messages: [], deliveries: [], nextSeq: {}, teams: [], tasks: [], actions: [], activity: [], artifacts: [] }));
  const rooms = new RoomService({ floor: 'addressed', dataDir: root, managed: h.ctx.agents.managed!, drafts: h.ctx.drafts });
  const app = new Hono(); registerMcpEvents(app, { ...h.ctx, rooms }, { heartbeatMs });
  const key = deliveryKey(h.config.dataDir);
  const get = (url: string, signal?: AbortSignal) => app.request(`http://127.0.0.1:4871${url}`, { headers: { 'X-Agentic-OS-MCP-Delivery': key }, signal });
  return { rooms, get };
}

describe('H3 heartbeat: the service writes it only for a gateway that asked', () => {
  it('nothing is written without heartbeat=1; with it, a line every interval when nothing is queued', async () => {
    expect(HEARTBEAT_MS).toBe(15_000);
    const f = service(40), head = await (await f.get('/platform/mcp/events/head?features=1')).json() as { epoch: string; features: string[] };
    expect(head.features).toEqual(['attention', 'heartbeat']);
    const quiet = new AbortController(), old = await f.get(`/platform/mcp/events/stream?epoch=${head.epoch}&after=0`, quiet.signal);
    const oldReader = old.body!.getReader();
    expect(await readLine(oldReader, 400)).toBe('timeout'); // ten intervals: not one line
    quiet.abort(); await oldReader.cancel().catch(() => undefined);
    const abort = new AbortController(), res = await f.get(`/platform/mcp/events/stream?epoch=${head.epoch}&after=0&heartbeat=1`, abort.signal);
    cleanup.push(() => abort.abort());
    const reader = res.body!.getReader();
    const first = await readLine(reader, 2000);
    expect(JSON.parse(first)).toEqual({ heartbeat: true, epoch: head.epoch, head: 0 });
    f.rooms.send(roomId, { idempotencyKey: randomUUID(), text: 'a message', quiet: true });
    let line = await readLine(reader, 2000);
    while (line !== 'timeout' && JSON.parse(line).heartbeat) line = await readLine(reader, 2000);
    expect(JSON.parse(line as string)).toMatchObject({ sourceSeq: 1, conversationId: roomId });
    const next = await readLine(reader, 2000);
    expect(JSON.parse(next)).toEqual({ heartbeat: true, epoch: head.epoch, head: 1 });
    await reader.cancel();
  });

  it('heartbeats never pile up for a gateway that is not reading, so they cannot count toward the 512-pending close', async () => {
    const f = service(10), { epoch } = f.rooms.messageEventHead();
    const abort = new AbortController(), res = await f.get(`/platform/mcp/events/stream?epoch=${epoch}&after=0&heartbeat=1`, abort.signal);
    cleanup.push(() => abort.abort());
    await new Promise(resolve => setTimeout(resolve, 300)); // about thirty intervals without reading
    f.rooms.send(roomId, { idempotencyKey: randomUUID(), text: 'after the pause', quiet: true });
    await new Promise(resolve => setTimeout(resolve, 20));
    const reader = res.body!.getReader(), lines: Array<Record<string, unknown>> = [];
    for (let i = 0; i < 4; i++) { const line = await readLine(reader, 1000); if (line === 'timeout') break; for (const part of line.trim().split('\n')) lines.push(JSON.parse(part)); if (lines.some(l => l.sourceSeq === 1)) break; }
    const before = lines.findIndex(l => l.sourceSeq === 1);
    expect(before).toBeGreaterThanOrEqual(0);
    expect(lines.slice(0, before).filter(l => l.heartbeat).length).toBeLessThanOrEqual(2); // the stream's own small queue, not thirty
    await reader.cancel();
  });
});

/** A stand-in service on an ephemeral port: head (with features), history, and a stream the test controls. */
async function standIn(onStream: (res: http.ServerResponse, n: number, url: URL) => void, events: () => MessageObservation[] = () => [], epoch = randomUUID()) {
  const streams: Array<{ at: number; url: string }> = [], histories: string[] = [];
  const server = http.createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    const head = { epoch, head: events().at(-1)?.sourceSeq ?? 0, oldest: 1, gap: false };
    // the service's proof, asked before the gateway sends its key (server/lib/delivery-proof.ts)
    if (url.pathname === DELIVERY_PROOF_ROUTE) { res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify({ proof: deliveryProof(fs.readFileSync(keyFile, 'utf8').trim(), port, url.searchParams.get('nonce') ?? '') })); return; }
    if (url.pathname.endsWith('/events/head')) { res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify(url.searchParams.get('features') === '1' ? { ...head, features: ['attention', 'heartbeat'] } : head)); return; }
    if (url.pathname.endsWith('/events/meta')) { res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify({ ...head, allowed: true })); return; }
    if (url.pathname.endsWith('/events/history')) { histories.push(url.search); const after = Number(url.searchParams.get('after')); res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify({ ...head, events: events().filter(e => e.sourceSeq > after) })); return; }
    if (url.pathname.endsWith('/events/stream')) { streams.push({ at: Date.now(), url: url.search }); res.writeHead(200, { 'content-type': 'application/x-ndjson' }); onStream(res, streams.length, url); return; }
    res.writeHead(404); res.end();
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  cleanup.push(() => new Promise<void>(resolve => { server.closeAllConnections(); server.close(() => resolve()); }));
  const port = (server.address() as AddressInfo).port, root = tmpDir('aos-heartbeat-gw-'), keyFile = path.join(root, 'delivery.key');
  fs.writeFileSync(keyFile, randomBytes(32).toString('base64url'));
  return { backend: new Backend(`http://127.0.0.1:${port}`, undefined, undefined, keyFile), streams, histories, epoch, root };
}
const observation = (seq: number): MessageObservation => ({ conversationId: roomId, teamId: null, messageSeq: seq, sourceSeq: seq, at, mentionedAura: false, origin: 'other' });

describe('H3 heartbeat: the gateway treats silence as a dead stream', () => {
  it('asks for heartbeats, ends a silent stream at its limit, and rejects a heartbeat it did not ask for', async () => {
    expect(STREAM_SILENCE_MS).toBe(45_000);
    const s = await standIn(res => { res.write(`${JSON.stringify({ heartbeat: true, epoch: s.epoch, head: 0 })}\n`); /* then silence */ });
    const stop = new AbortController(); cleanup.push(() => stop.abort());
    const seen: StreamHeartbeat[] = [], started = Date.now();
    await expect((async () => { for await (const item of s.backend.eventStream(s.epoch, 0, stop.signal, { heartbeat: true, silenceMs: 300 })) seen.push(item as StreamHeartbeat); })()).rejects.toBeInstanceOf(StreamSilent);
    expect(Date.now() - started).toBeLessThan(2000);
    expect(seen).toEqual([{ heartbeat: true, epoch: s.epoch, head: 0 }]);
    expect(s.streams[0]!.url).toContain('heartbeat=1');
    // Not asked: the same line is invalid, exactly as before, and nothing waits on silence.
    await expect((async () => { for await (const _item of s.backend.eventStream(s.epoch, 0, stop.signal)) { /* none */ } })()).rejects.toThrow();
    expect(s.streams[1]!.url).not.toContain('heartbeat');
  });

  it('a stalled stream reconnects at the silence limit with no added backoff, and resumes from its checkpoint', async () => {
    const events: MessageObservation[] = [];
    const s = await standIn((res, n) => {
      if (n === 1) { events.push(observation(1)); res.write(`${JSON.stringify(observation(1))}\n`); return; } // then it stalls
      res.write(`${JSON.stringify({ heartbeat: true, epoch: s.epoch, head: events.length })}\n`);
    }, () => events);
    const store = await EventStore.open(path.join(s.root, 'events.sqlite'), Buffer.alloc(32, 55));
    const registryFile = path.join(s.root, 'clients.json'); fs.writeFileSync(registryFile, JSON.stringify({ version: 1, clients: [] } satisfies Registry));
    const silence = 400, events$ = new EventService({ store, backend: s.backend, auth: new Credentials(registryFile), listener: 'local', enabled: () => true, streamSilenceMs: silence });
    events$.start(); cleanup.push(() => events$.close());
    const end = Date.now() + 5000;
    while (s.streams.length < 2 && Date.now() < end) await new Promise(resolve => setTimeout(resolve, 10));
    expect(s.streams).toHaveLength(2);
    const gap = s.streams[1]!.at - s.streams[0]!.at;
    expect(gap).toBeGreaterThanOrEqual(silence - 50);
    expect(gap).toBeLessThan(silence + 700); // the limit, then at once: the 1 s backoff is not added
    expect(s.streams[1]!.url).toContain('after=1'); // from the checkpoint
    expect(store.source()).toMatchObject({ seq: 1, blocked: 0 });
  });
});

describe('H3 heartbeat: drift replays from history', () => {
  it('a heartbeat ahead of the checkpoint with nothing in flight replays the missing records in order', async () => {
    const epoch = randomUUID(), events = [observation(1), observation(2)], streams: number[] = [], histories: number[] = [];
    const source = {
      async eventHead() { return { epoch, head: 0, oldest: 1, gap: false, features: ['attention', 'heartbeat'] }; },
      async eventMeta() { return { epoch, head: events.length, oldest: 1, gap: false, allowed: true }; },
      async eventHistory(_e: string, after: number) { histories.push(after); return { epoch, head: events.length, oldest: 1, gap: false, events: events.filter(e => e.sourceSeq > after) }; },
      async *eventStream(_e: string, after: number, signal: AbortSignal): AsyncGenerator<MessageObservation | StreamHeartbeat> {
        streams.push(after);
        yield { heartbeat: true, epoch, head: 2 }; // the service had nothing queued at 2, but this stream delivered nothing
        await new Promise<void>(resolve => signal.addEventListener('abort', () => resolve(), { once: true }));
      },
    };
    const root = tmpDir('aos-heartbeat-drift-'), registryFile = path.join(root, 'clients.json');
    const token = `aos_mcp_${randomBytes(32).toString('base64url')}`;
    fs.writeFileSync(registryFile, JSON.stringify({ version: 1, clients: [{ id: 'aura', listener: 'aura', scopes: ['read_messages'], tokenHash: hashToken(token), expiresAt: new Date(Date.now() + 600_000).toISOString() }] } satisfies Registry));
    const store = await EventStore.open(path.join(root, 'events.sqlite'), Buffer.alloc(32, 66));
    const service$ = new EventService({ store, backend: source, auth: new Credentials(registryFile, Date.now, 'aura'), listener: 'aura', enabled: () => true });
    service$.start(); cleanup.push(() => service$.close());
    const end = Date.now() + 4000;
    while ((store.source()?.seq ?? 0) < 2 && Date.now() < end) await new Promise(resolve => setTimeout(resolve, 10));
    expect(store.source()).toMatchObject({ epoch, seq: 2, blocked: 0 });
    expect(histories).toContain(0);
    expect(streams).toEqual([0]); // replayed without reconnecting
  });
});
