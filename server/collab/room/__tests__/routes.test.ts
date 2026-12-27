import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { call, ownerAct, testApp } from '../../../__tests__/helpers.js';
import { createRemoteApp } from '../../../app.js';
import { ModuleRegistry } from '../../../modules/registry.js';
import { moduleOffText } from '../../../../shared/modules.js';
import type { RoomTaskView } from '../../../../shared/collab/room.js';
import { collaborationModule } from '../../module.js';
import { fixture, snapshot, until } from '../../projects/__tests__/standin.js';
import { ROOM_DOOR_ALLOWED } from '../routes.js';

/**
 * The shared room's routes (package 3B) on disposable apps, the engine a stand-in through the supervisor's seam (package
 * 2E's, unchanged; the room's ops are answered by a wrapper on its child, below): the approval token on every change and
 * the door rule for every route, read from the module's own route list (a new room route without them fails here); the
 * module switched off; the bounds; how the host's refusal of a change is answered (a stale revision with the task as it
 * is now); and a notification for a mention, whose record names the project and the message for the page to open.
 *
 * Caps: no process (the stand-in engine is in memory), no network; temporary data folders only.
 */

const APPROVAL_TEXT = 'This action requires the current Lattice Aspect page. Reload after a service restart.';
const DOOR_TEXT = 'Starting conversations, the room\'s settings, notification preferences, tasks and decisions change only in Lattice Aspect on the PC.';
const HOST = 'pc.example.ts.net', LOGIN = 'owner@example.com', DOOR_ORIGIN = `https://${HOST}`;
const SP = `sp_${'0'.repeat(32)}`;
const DEVICE = '12D3KooWQYhTNQdmr3ArTeUHRYzFg94BKyTkoWBDWez9kSCVe2Xo';
const RECORD = `${DEVICE}:c${'1'.repeat(32)}`;

/** Every room route the module registers, with its ids made concrete (valid ones, so a request reaches its body). */
function roomRoutes(ctx: Parameters<ModuleRegistry['owned']>[1]) {
  return new ModuleRegistry({ collaboration: true }, [collaborationModule]).owned(collaborationModule, ctx)
    .filter((r) => r.path.startsWith('/collab/projects/:id/room'))
    .map((r) => ({ ...r, url: `/api${r.path.replace(':id', SP).replace(':conv', 'main').replace(/:(msg|task|dec)/, RECORD)}` }));
}

/** Answers the room's ops on the stand-in engine's child, recording each; everything else goes to 2E's stand-in as before. */
function answerRoomOps(f: Awaited<ReturnType<typeof fixture>>, answer: (op: string, body: Record<string, unknown>) => unknown) {
  const child = f.world.current!;
  const asked: Array<{ op: string; body: Record<string, unknown> }> = [];
  const send = child.send.bind(child);
  child.send = (message: unknown, callback?: (error: Error | null) => void) => {
    const m = message as { kind?: string; id?: string; op?: string; body?: Record<string, unknown> };
    if (m?.kind !== 'request' || !m.op?.startsWith('room.')) return send(message, callback);
    callback?.(null);
    asked.push({ op: m.op, body: JSON.parse(JSON.stringify(m.body ?? {})) });
    const result = answer(m.op, m.body ?? {});
    queueMicrotask(() => child.emit('message', JSON.parse(JSON.stringify({ kind: 'reply', id: m.id, ok: true, result }))));
    return true;
  };
  return asked;
}

describe('the room\'s routes: who may change anything', () => {
  it('every change needs the approval token and the app\'s Origin, checked before its body; reads need only the page key', { timeout: 30_000 }, async () => {
    const f = await fixture({ start: false });
    const routes = roomRoutes(f.ctx);
    const changes = routes.filter((r) => r.method !== 'get'), reads = routes.filter((r) => r.method === 'get');
    expect(changes.map((r) => r.path.replace('/collab/projects/:id/room', '')).sort()).toEqual([
      '/conversations', '/conversations/:conv/messages', '/conversations/:conv/read', '/decisions', '/decisions/:dec/accept', '/decisions/:dec/supersede',
      '/messages/:msg/delete', '/messages/:msg/edit', '/messages/:msg/reactions', '/notifications', '/presence', '/settings', '/tasks',
      '/tasks/:task/assign', '/tasks/:task/claim', '/tasks/:task/release', '/tasks/:task/review', '/tasks/:task/update',
    ]);
    expect(reads.map((r) => r.path.replace('/collab/projects/:id/room', '')).sort()).toEqual([
      '', '/conversations/:conv/messages', '/decisions', '/mentions', '/messages/:msg', '/messages/:msg/thread', '/notices', '/notifications', '/presence', '/tasks', '/tasks/:task', '/unread',
    ]);
    const before = snapshot(f.config.dataDir);
    const origin = `http://127.0.0.1:${f.ctx.config.port}`, token = f.ctx.orchestration.approvalToken;
    for (const r of changes) {
      const noOrigin = await call(f.app, 'POST', r.url, {}, { 'x-agentic-os-approval': token });
      expect([r.path, noOrigin.status, noOrigin.json?.code, noOrigin.json?.error]).toEqual([r.path, 403, 'FORBIDDEN', APPROVAL_TEXT]);
      const noToken = await call(f.app, 'POST', r.url, {}, { origin });
      expect([r.path, noToken.status, noToken.json?.error]).toEqual([r.path, 403, APPROVAL_TEXT]);
      const wrongToken = await call(f.app, 'POST', r.url, {}, { origin, 'x-agentic-os-approval': 'not-the-token' });
      expect([r.path, wrongToken.status, wrongToken.json?.error]).toEqual([r.path, 403, APPROVAL_TEXT]);
      // with both, the request goes on to its strict schema
      const owner = await f.act('POST', r.url, { unexpected: true });
      expect([r.path, owner.status, owner.json?.code]).toEqual([r.path, 400, 'BAD_REQUEST']);
    }
    expect(snapshot(f.config.dataDir)).toEqual(before);
    for (const r of reads) {
      const got = await call(f.app, 'GET', r.url);
      // the engine is not running here: reads answer 503 (or 200 for this service's own record of notices), never 403
      expect([r.path, [200, 503].includes(got.status)]).toEqual([r.path, true]);
    }
  });

  it('with the module off, every room route answers 404 MODULE_OFF and nothing is made', { timeout: 30_000 }, async () => {
    const { app, ctx } = testApp({ modulesOff: ['collaboration'] });
    const routes = roomRoutes(ctx);
    expect(routes.length).toBe(30);
    for (const r of routes) {
      const got = await call(app, r.method.toUpperCase(), r.url, r.method === 'get' ? undefined : {}, ownerAct(ctx));
      expect([r.path, got.status, got.json]).toEqual([r.path, 404, { error: moduleOffText('collaboration'), code: 'MODULE_OFF', module: 'collaboration' }]);
    }
    expect(fs.existsSync(path.join(ctx.config.dataDir, 'collab'))).toBe(false);
  });

  it('reads nothing above 64 KiB, refuses bodies past their bounds and ids that are not ids, before asking the engine', { timeout: 30_000 }, async () => {
    const f = await fixture();
    const asked = answerRoomOps(f, () => ({ ok: false, code: 'not-open', message: 'That shared project is not open in this engine.' }));
    const post = `/api/collab/projects/${SP}/room/conversations/main/messages`;
    const big = await f.act('POST', post, { parentId: null, body: 'x'.repeat(70 * 1024), mentions: { people: [], agents: [] }, refs: [] });
    expect([big.status, big.json?.code]).toEqual([413, 'TOO_LARGE']);
    expect((await f.act('POST', post, { parentId: null, body: 'x'.repeat(8001), mentions: { people: [], agents: [] }, refs: [] })).status).toBe(400);
    expect((await f.act('POST', post, { parentId: null, body: 'bell\u0007', mentions: { people: [], agents: [] }, refs: [] })).status).toBe(400);
    expect((await f.act('POST', `/api/collab/projects/${SP}/room/conversations/not-a-conversation/messages`, { parentId: null, body: 'Hi', mentions: { people: [], agents: [] }, refs: [] })).status).toBe(400);
    expect((await f.act('GET', `/api/collab/projects/${SP}/room/messages/nope`)).status).toBe(400);
    expect((await f.act('GET', `/api/collab/projects/sp_bad/room`)).status).toBe(400);
    expect((await f.act('GET', `/api/collab/projects/${SP}/room/conversations/main/messages?before=12`)).status).toBe(400);
    expect((await f.act('GET', `/api/collab/projects/${SP}/room/tasks?limit=101`)).status).toBe(400);
    expect((await f.act('GET', `/api/collab/projects/${SP}/room/tasks?status=lost`)).status).toBe(400);
    expect(asked).toEqual([]);
    // a well-formed request reaches the engine, and its coded refusal is the route's answer
    const refused = await f.act('POST', post, { parentId: null, body: 'Hello.', mentions: { people: [], agents: [] }, refs: [], requestKey: 'post-key-0001' });
    expect([refused.status, refused.json?.code]).toEqual([409, 'NOT_OPEN']);
    expect(asked).toEqual([{ op: 'room.post', body: { projectId: SP, conversationId: 'main', parentId: null, body: 'Hello.', mentions: { people: [], agents: [] }, refs: [], requestKey: 'post-key-0001' } }]);
  });

  it('answers a stale revision with 409 CONFLICT and the task as it is now; an accepted change with its command', { timeout: 30_000 }, async () => {
    const f = await fixture();
    const current: RoomTaskView = {
      taskId: RECORD, scopeId: 'project', title: 'Check the tides', body: '', status: 'in-progress', priority: 'normal', review: 'none', owner: null, dependsOn: [], criteria: [], links: [],
      createdBy: { personId: `pid1_${'A'.repeat(43)}`, deviceId: DEVICE, agent: null }, at: 1, updatedAt: 2, revision: 3,
    };
    let next: 'rejected' | 'accepted' = 'rejected';
    answerRoomOps(f, () => ({ ok: true, commandKey: `${DEVICE}/c${'2'.repeat(32)}`, durability: next, code: next === 'rejected' ? 'revision-conflict' : null, current }));
    const url = `/api/collab/projects/${SP}/room/tasks/${RECORD}/update`;
    const stale = await f.act('POST', url, { expectedRevision: 2, set: { title: 'Mine' } });
    expect([stale.status, stale.json?.code, stale.json?.current]).toEqual([409, 'CONFLICT', current]);
    next = 'accepted';
    const fresh = await f.act('POST', url, { expectedRevision: 3, set: { title: 'Mine' } });
    expect([fresh.status, fresh.json?.durability, fresh.json?.current?.revision]).toEqual([200, 'accepted', 3]);
  });
});

describe('the room\'s routes: the remote door', () => {
  it('a paired device reads everything and takes part in the room (post, edit, delete, react, read, presence); every other change is the PC\'s only', { timeout: 30_000 }, async () => {
    const f = await fixture({ start: false });
    const client = path.join(f.root, 'client-build');
    fs.mkdirSync(client, { recursive: true });
    fs.writeFileSync(path.join(client, 'index.html'), '<!doctype html><title>Lattice Aspect (stand-in build)</title>');
    const door = createRemoteApp(f.ctx, { clientDir: client });
    const served = { host: HOST, 'x-forwarded-host': HOST, 'x-forwarded-for': '100.64.0.7', 'x-forwarded-proto': 'https', 'tailscale-user-login': LOGIN };
    const viaServe = async (method: string, url: string, o: { body?: unknown; cookie?: string; headers?: Record<string, string> } = {}) => {
      const headers: Record<string, string> = { ...served, ...(o.cookie ? { cookie: o.cookie } : {}), ...(method === 'GET' ? {} : { origin: DOOR_ORIGIN }), ...(o.body !== undefined ? { 'content-type': 'application/json' } : {}), ...o.headers };
      const res = await door.request(`https://${HOST}${url}`, { method, headers, body: o.body !== undefined ? JSON.stringify(o.body) : undefined });
      const text = await res.text();
      let json: any = null;
      try { json = text ? JSON.parse(text) : null; } catch { json = { raw: text }; }
      return { status: res.status, json };
    };
    expect((await f.act('POST', '/api/remote/switch', { enabled: true })).status).toBe(200);
    const p = (await viaServe('POST', '/api/remote/pair', { body: { name: 'iPad' } })).json;
    expect((await f.act('POST', `/api/remote/pairings/${p.pairingId}/approve`)).status).toBe(200);
    const claim = await door.request(`https://${HOST}/api/remote/claim/${p.pairingId}`, { headers: { ...served, 'x-agentic-os-claim': p.claimSecret } });
    const cookie = claim.headers.get('set-cookie')!.split(';')[0]!;
    const token = { 'x-agentic-os-approval': f.ctx.orchestration.approvalToken };

    const base = '/collab/projects/:id/room';
    expect([...ROOM_DOOR_ALLOWED].sort()).toEqual([
      `POST ${base}/conversations/:conv/messages`, `POST ${base}/conversations/:conv/read`, `POST ${base}/messages/:msg/delete`,
      `POST ${base}/messages/:msg/edit`, `POST ${base}/messages/:msg/reactions`, `POST ${base}/presence`,
    ]);
    const unchanged = () => Object.fromEntries(Object.entries(snapshot(f.config.dataDir)).filter(([k]) => !k.startsWith('remote.json')));
    const before = unchanged();
    for (const r of roomRoutes(f.ctx)) {
      if (r.method === 'get') {
        const got = await viaServe('GET', r.url, { cookie });
        expect([r.path, got.status === 403]).toEqual([r.path, false]);
        continue;
      }
      const got = await viaServe('POST', r.url, { cookie, body: { unexpected: true }, headers: token });
      if (ROOM_DOOR_ALLOWED.has(`POST ${r.path}`)) expect([r.path, got.status, got.json?.code]).toEqual([r.path, 400, 'BAD_REQUEST']);
      else expect([r.path, got.status, got.json?.error]).toEqual([r.path, 403, DOOR_TEXT]);
      // the token is still needed through the door
      const noToken = await viaServe('POST', r.url, { cookie, body: { unexpected: true } });
      expect([r.path, noToken.status]).toEqual([r.path, 403]);
    }
    expect(unchanged()).toEqual(before);
  });
});

describe('a notification for a mention', () => {
  it('is a Shared projects notice in the app\'s center, said once, whose record names the project and the message', { timeout: 30_000 }, async () => {
    const f = await fixture();
    const center = f.ctx.notifications!;
    const messageId = RECORD;
    f.world.emit({ event: 'room-notice', projectId: SP, notice: 'mention', id: messageId, conversationId: 'main', revision: 1 });
    f.world.emit({ event: 'room-notice', projectId: SP, notice: 'mention', id: messageId, conversationId: 'main', revision: 1 });
    await until(() => center.pending().items.some((n) => n.title.startsWith('You were mentioned')), 5_000, 'the notice');
    const notices = center.pending().items.filter((n) => n.title.startsWith('You were mentioned'));
    expect(notices.length).toBe(1);
    expect(notices[0]).toMatchObject({ kind: 'needs', target: { kind: 'app' }, body: 'Open the project\'s conversation to read it.' });
    // the words carry no message text and no id; the record beside it says what to open
    expect(JSON.stringify(notices[0])).not.toContain(messageId);
    const got = await f.act('GET', `/api/collab/projects/${SP}/room/notices`);
    expect(got.json.notices[0]).toMatchObject({ noticeId: notices[0]!.id, kind: 'mention', projectId: SP, messageId, taskId: null, conversationId: 'main', key: `collab:${SP}:room:mention:${messageId}` });
    // and a task given to this person
    f.world.emit({ event: 'room-notice', projectId: SP, notice: 'assigned', id: messageId, conversationId: null, revision: 4 });
    await until(() => center.pending().items.some((n) => n.title.includes('is yours')), 5_000, 'the task notice');
    expect((await f.act('GET', `/api/collab/projects/${SP}/room/notices`)).json.notices[0]).toMatchObject({ kind: 'assigned', taskId: messageId, key: `collab:${SP}:room:task:${messageId}:assigned:4` });
  });

  it('says nothing, and breaks nothing, while the notifications module is off', { timeout: 30_000 }, async () => {
    const f = await fixture();
    (f.ctx as { notifications?: unknown }).notifications = undefined;
    f.world.emit({ event: 'room-notice', projectId: SP, notice: 'mention', id: RECORD, conversationId: 'main', revision: 1 });
    await until(async () => (await f.act('GET', `/api/collab/projects/${SP}/room/notices`)).json.notices.length === 1, 5_000, 'the record');
    expect((await f.act('GET', `/api/collab/projects/${SP}/room/notices`)).json.notices[0]).toMatchObject({ noticeId: null, messageId: RECORD });
  });
});
