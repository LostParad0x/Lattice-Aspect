import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { afterEach, describe, expect, it } from 'vitest';
import { call, createApp, NO_PAGE_KEY, pageCookieOf, submitLikeARuntime, testApp, waitFor } from './helpers.js';
import { createRemoteApp } from '../app.js';
import { closeAllLiveStreams } from '../live/routes.js';
import { ManagedSessions } from '../agents/managed/service.js';
import { RoomService } from '../orchestration/rooms.js';
import type { RuntimeAdapter, RuntimeHandle, RuntimeSink, RuntimeSpec } from '../agents/managed/contract.js';
import { actionReplyText, type LiveMessage } from '../../shared/live.js';

// The page's push channel (package A of the speed work, 2026-11-12; server/live/routes.ts, shared/live.ts): what it sends,
// how it resumes from a cursor, and that it sits behind exactly the guards of the polled GET beside it. Nothing here starts
// a real agent: the runtime is a test adapter that reports what each test tells it to.

class StandIn implements RuntimeAdapter {
  id = 'live-test';
  calls: Array<{ spec: RuntimeSpec; sink: RuntimeSink; finish: (result: Awaited<RuntimeHandle['done']>) => void }> = [];
  models = async () => [{ id: 'fixture-model', label: 'Fixture model', efforts: ['high'], images: false }];
  start(spec: RuntimeSpec, sink: RuntimeSink): RuntimeHandle {
    let finish!: (result: Awaited<RuntimeHandle['done']>) => void;
    const done = new Promise<Awaited<RuntimeHandle['done']>>((r) => { finish = r; });
    this.calls.push({ spec, sink, finish });
    void submitLikeARuntime(sink, (error) => finish({ state: 'failed', error }), () => { sink.binding(spec.nativeId ?? `native-${spec.osId}`, { requested: spec.config.policy, version: 'live-test/1', runtime: {}, enforcement: ['fixture only'], limitations: ['not a real provider'], observedAt: new Date().toISOString(), verified: 'fixture-tested' }); sink.acknowledged(`work-${spec.actionId}`); });
    return { generation: spec.generation ?? randomUUID(), done, cleanupCause: () => 'cooperative' as const, interrupt: async () => { finish({ state: 'interrupted' }); return 'interrupted'; }, close: async () => { finish({ state: 'unknown' }); } };
  }
}

const cleanups: Array<() => Promise<unknown>> = [];
afterEach(async () => { for (const close of cleanups.splice(0)) await close(); });

function setup(opts: { modulesOn?: Parameters<typeof testApp>[0]['modulesOn'] } = {}) {
  const h = testApp({ ...(opts.modulesOn ? { modulesOn: opts.modulesOn } : {}) });
  const dirs = Object.fromEntries(['claudeProjects', 'codexSessions', 'claudeApp', 'claudeSessions'].map((key) => { const dir = path.join(h.root, 'providers', key); fs.mkdirSync(dir, { recursive: true }); return [key, dir]; }));
  Object.assign(h.ctx.agents, { dirs, claudeLiveFn: async () => [] });
  const adapter = new StandIn();
  const managed = new ManagedSessions({ config: h.config, store: h.ctx.store, providers: h.ctx.providers, operations: h.ctx.orchestration.store, files: h.ctx.files, notes: h.ctx.notes, checkWriter: async () => undefined, adapters: { claude: adapter, codex: adapter } });
  h.ctx.agents.managed = managed;
  cleanups.push(() => managed.shutdown());
  const app = createApp(h.ctx), page = { cookie: pageCookieOf(h.ctx) };
  const work = path.join(h.root, 'work'); fs.mkdirSync(work, { recursive: true });
  h.ctx.store.state.projects.push({ id: 'live-project', name: 'Live', rootPath: work, archived: false } as never);
  const create = () => managed.create({ idempotencyKey: randomUUID(), provider: 'codex', title: 'Live', projectId: 'live-project', config: { model: 'fixture-model', policy: 'review', trustRuntime: true } });
  return { ...h, app, page, managed, adapter, create };
}

/** One open stream: its messages as they arrive, read off the body until the test closes it. */
async function open(app: { request: (url: string, init?: RequestInit) => Response | Promise<Response> }, url: string, headers: Record<string, string>) {
  const controller = new AbortController();
  const res = await app.request(`http://127.0.0.1:4871${url}`, { headers, signal: controller.signal });
  const messages: Array<LiveMessage & { at: number }> = [];
  const comments: string[] = [];
  let buffer = '';
  const reading = (async () => {
    if (!res.body || !res.ok) return;
    const reader = res.body.getReader(), decoder = new TextDecoder();
    try {
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        for (let at = buffer.indexOf('\n\n'); at >= 0; at = buffer.indexOf('\n\n')) {
          const block = buffer.slice(0, at); buffer = buffer.slice(at + 2);
          if (block.startsWith(':')) { comments.push(block); continue; }
          const type = /^event: (.+)$/m.exec(block)?.[1], data = /^data: (.+)$/m.exec(block)?.[1];
          if (type && data) messages.push({ type, ...JSON.parse(data), at: performance.now() } as LiveMessage & { at: number });
        }
      }
    } catch { /* aborted */ }
  })();
  cleanups.push(async () => { controller.abort(); await reading; });
  return { res, messages, comments, reading, close: async () => { controller.abort(); await reading; }, of: <T extends LiveMessage['type']>(type: T) => messages.filter((m): m is Extract<LiveMessage, { type: T }> & { at: number } => m.type === type) };
}

describe('the live stream (package A)', () => {
  it('replays the journal after the cursor, then sends each event as reported, its journal copy and the coverage', async () => {
    const h = setup(), s = h.create();
    await h.managed.send(s.id, { idempotencyKey: randomUUID(), text: 'first message' });
    await waitFor(() => h.adapter.calls.length === 1);
    const sink = h.adapter.calls[0]!.sink;
    sink.event({ kind: 'text', text: 'Hello ', itemId: 'reply' });
    await waitFor(() => h.managed.snapshot(s.id).events.some((e) => e.kind === 'text'));
    const first = h.managed.snapshot(s.id);
    // from the start: every journal event of the conversation, the user's message first, and its cursor
    const fromZero = await open(h.app, `/api/live?s=${s.id}:0`, h.page);
    expect(fromZero.res.headers.get('content-type')).toMatch(/^text\/event-stream/);
    expect(fromZero.res.headers.get('content-encoding')).toBeNull();
    await waitFor(() => fromZero.of('events').length >= 1);
    expect(fromZero.messages[0]!.type).toBe('hello');
    const replay = fromZero.of('events')[0]!;
    expect(replay.events.map((e) => [e.kind, e.text])).toEqual(first.events.map((e) => [e.kind, e.text]));
    expect(replay.events[0]).toMatchObject({ kind: 'user', text: 'first message' });
    expect(replay.cursor).toBe(first.cursor);
    await fromZero.close();
    // from the snapshot's cursor: nothing replayed, then what happens next as it happens
    const stream = await open(h.app, `/api/live?s=${s.id}:${first.cursor}`, h.page);
    await waitFor(() => stream.of('hello').length === 1);
    const reported = performance.now();
    sink.event({ kind: 'text', text: 'world', itemId: 'reply' });
    await waitFor(() => stream.of('live').length === 1);
    const live = stream.of('live')[0]!;
    expect(live).toMatchObject({ s: s.id, e: { kind: 'text', text: 'world', itemId: 'reply', sessionId: s.id } });
    expect(live.e).not.toHaveProperty('seq');
    // the provisional copy goes out before the journal's 100 ms batch (measured, not assumed)
    expect(live.at - reported).toBeLessThan(50);
    await waitFor(() => stream.of('covered').length === 1);
    const durable = stream.of('events');
    expect(durable).toHaveLength(1);
    expect(durable[0]!.events).toEqual([expect.objectContaining({ kind: 'text', text: 'world', seq: expect.any(Number) })]);
    expect(stream.of('covered')[0]!.through).toBeGreaterThanOrEqual(live.l);
    // the journal copy and its coverage come in one chunk: the page never shows both
    expect(stream.messages.indexOf(stream.of('covered')[0]!)).toBe(stream.messages.indexOf(durable[0]!) + 1);
    expect(durable[0]!.cursor).toBe(h.managed.snapshot(s.id).cursor);
    // nothing was replayed twice and seq numbers are the journal's
    const seqs = [...replay.events, ...durable[0]!.events].map((e) => e.seq);
    expect(new Set(seqs).size).toBe(seqs.length);
    h.adapter.calls[0]!.finish({ state: 'finished' });
    await waitFor(() => stream.of('changed').length >= 1);
    expect(stream.of('changed')[0]).toMatchObject({ s: s.id });
  });

  it('resumes from any cursor it gave, and says reset for one outside the journal and gone for no such conversation', async () => {
    const h = setup(), s = h.create();
    await h.managed.send(s.id, { idempotencyKey: randomUUID(), text: 'one' });
    await waitFor(() => h.adapter.calls.length === 1);
    const sink = h.adapter.calls[0]!.sink;
    for (const word of ['a', 'b', 'c']) sink.event({ kind: 'text', text: word, itemId: 'reply' });
    await waitFor(() => h.managed.snapshot(s.id).events.filter((e) => e.kind === 'text').length === 3);
    const all = h.managed.snapshot(s.id).events;
    const middle = all.find((e) => e.text === 'a')!.seq;
    const resumed = await open(h.app, `/api/live?s=${s.id}:${middle}`, h.page);
    await waitFor(() => resumed.of('events').length === 1);
    expect(resumed.of('events')[0]!.events.map((e) => e.text)).toEqual(['b', 'c']);
    const beyond = await open(h.app, `/api/live?s=${s.id}:${all.at(-1)!.seq + 50}`, h.page);
    await waitFor(() => beyond.of('reset').length === 1);
    expect(beyond.of('reset')[0]).toEqual(expect.objectContaining({ s: s.id }));
    const nobody = await open(h.app, `/api/live?s=${'f'.repeat(32)}:0&r=${'e'.repeat(32)}`, h.page);
    await waitFor(() => nobody.of('gone').length === 2);
    expect(nobody.of('gone').map((g) => g.s ?? g.r)).toEqual(['f'.repeat(32), 'e'.repeat(32)]);
    h.adapter.calls[0]!.finish({ state: 'finished' });
  });

  it('refuses a malformed or oversized ask', async () => {
    const h = setup();
    for (const url of ['/api/live?s=nothex:0', `/api/live?s=${'a'.repeat(32)}`, `/api/live?s=${'a'.repeat(32)}:-1`, '/api/live?r=../../x', '/api/live?t=ABC']) expect((await call(h.app, 'GET', url)).status, url).toBe(400);
    const many = Array.from({ length: 49 }, (_, i) => `s=${i.toString(16).padStart(32, '0')}:0`).join('&');
    expect((await call(h.app, 'GET', `/api/live?${many}`)).status).toBe(413);
  });

  it('has the guards of the polled GET: the host, the page key, and through the door a paired device', async () => {
    const h = setup({ modulesOn: ['remote'] }), s = h.create();
    const polled = `/api/managed/sessions/${s.id}?cursor=0`, live = `/api/live?s=${s.id}:0`;
    for (const headers of [NO_PAGE_KEY, { cookie: 'aos-page-4871=made-up' }, { host: 'evil.example' }, { host: 'evil.example', origin: 'http://evil.example' }]) {
      const a = await call(h.app, 'GET', polled, undefined, headers), b = await call(h.app, 'GET', live, undefined, headers);
      expect(b.status, JSON.stringify(headers)).toBe(a.status);
      expect(b.status).toBe(403);
      expect(b.json).toEqual(a.json);
    }
    // with the page key, both answer
    expect((await call(h.app, 'GET', polled)).status).toBe(200);
    const ok = await open(h.app, live, h.page);
    expect(ok.res.status).toBe(200);
    // through the remote door: nothing for a device that is not paired
    const door = createRemoteApp(h.ctx);
    const HOST = 'pc.example.ts.net', serve = { host: HOST, 'x-forwarded-host': HOST, 'x-forwarded-for': '100.64.0.7', 'x-forwarded-proto': 'https', 'tailscale-user-login': 'owner@example.com' };
    const token = h.ctx.orchestration.approvalToken, local = (method: string, url: string, body?: unknown) => call(h.app, method, url, body, { origin: 'http://127.0.0.1:4871', 'x-agentic-os-approval': token });
    expect((await local('POST', '/api/remote/switch', { enabled: true })).status).toBe(200);
    const viaDoor = (url: string, headers: Record<string, string> = {}, method = 'GET', body?: unknown) => door.request(`https://${HOST}${url}`, { method, headers: { ...serve, ...(method === 'GET' ? {} : { origin: `https://${HOST}`, 'content-type': 'application/json' }), ...headers }, body: body === undefined ? undefined : JSON.stringify(body) });
    for (const url of [polled, live]) expect((await viaDoor(url)).status, url).toBe(401);
    // a paired device gets both, and the stream uncompressed whatever it accepts
    const pairing = await (await viaDoor('/api/remote/pair', {}, 'POST', { name: 'iPad' })).json() as { pairingId: string; claimSecret: string };
    expect((await local('POST', `/api/remote/pairings/${pairing.pairingId}/approve`)).status).toBe(200);
    const claim = await viaDoor(`/api/remote/claim/${pairing.pairingId}`, { 'x-agentic-os-claim': pairing.claimSecret });
    const cookie = claim.headers.get('set-cookie')!.split(';')[0]!;
    expect((await viaDoor(polled, { cookie })).status).toBe(200);
    const remote = await open({ request: (url, init) => door.request(url.replace('http://127.0.0.1:4871', `https://${HOST}`), init) }, live, { ...serve, cookie, 'accept-encoding': 'gzip, deflate, br' });
    expect(remote.res.status).toBe(200);
    expect(remote.res.headers.get('content-encoding')).toBeNull();
    expect(remote.res.headers.get('content-type')).toMatch(/^text\/event-stream/);
    await waitFor(() => remote.of('hello').length === 1);
  });

  it('joins a room reply being written exactly as the room posts it when the turn ends', async () => {
    const h = setup(), s = h.create();
    const sent = await h.managed.send(s.id, { idempotencyKey: randomUUID(), text: 'room turn' });
    await waitFor(() => h.adapter.calls.length === 1);
    const sink = h.adapter.calls[0]!.sink;
    for (const [text, itemId] of [['Looking', undefined], [' now', 'm1'], ['Found ', 'm2'], ['it.', 'm2']] as const) sink.event({ kind: 'text', text, ...(itemId ? { itemId } : {}) });
    sink.event({ kind: 'tool', text: 'Read', itemId: 't1', detail: { phase: 'proposed', name: 'Read' } });
    await waitFor(() => h.managed.snapshot(s.id).events.filter((e) => e.kind === 'text').length === 4);
    const posted = h.managed.actionText(sent.id).text;
    expect(posted).toBe('Looking now\n\nFound it.');
    expect(actionReplyText(h.managed.snapshot(s.id).events, sent.id)).toBe(posted);
    h.adapter.calls[0]!.finish({ state: 'finished' });
  });

  it('tells a room\'s and a team\'s readers when they changed', async () => {
    const h = setup(), s = h.create(), t = h.create();
    await h.ctx.rooms.stop();
    const rooms = new RoomService({ floor: 'addressed', dataDir: h.config.dataDir, managed: h.managed, drafts: h.ctx.drafts });
    Object.assign(h.ctx, { rooms });
    cleanups.push(() => rooms.stop());
    const roomId = rooms.create({ idempotencyKey: randomUUID(), title: 'Pair', participants: [{ sessionId: s.id, handle: 'one' }, { sessionId: t.id, handle: 'two' }] }).room.id;
    const stream = await open(h.app, `/api/live?r=${roomId}`, h.page);
    await waitFor(() => stream.of('hello').length === 1);
    expect(stream.of('room')).toHaveLength(0);
    rooms.setOrdering(roomId, 'sequential');
    await waitFor(() => stream.of('room').length === 1);
    expect(stream.of('room')[0]).toMatchObject({ r: roomId });
  });

  it('closeAllLiveStreams closes active local SSE streams immediately and is idempotent', async () => {
    const h = setup();
    const stream = await open(h.app, '/api/live?th=1', h.page);
    await waitFor(() => stream.of('hello').length === 1);
    closeAllLiveStreams(h.ctx);
    await stream.reading;
    expect(() => closeAllLiveStreams(h.ctx)).not.toThrow();
  });
});
