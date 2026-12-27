import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { call, ownerAct, testApp } from '../../../__tests__/helpers.js';
import { createRemoteApp } from '../../../app.js';
import { ModuleRegistry } from '../../../modules/registry.js';
import { moduleOffText } from '../../../../shared/modules.js';
import { IDLE_CAPTURE, type CallView } from '../../../../shared/collab/call.js';
import { collaborationModule } from '../../module.js';
import { fixture, snapshot, until } from '../../projects/__tests__/standin.js';
import { CALL_SECRET_FILE, callSideOptions } from '../side.js';

/**
 * The shared call's routes (package 6A) on disposable apps, the engine package 2E's stand-in through the supervisor's seam
 * (the call's ops answered by its `overrides`): the approval token on every change and the remote door's refusal, read
 * from the module's own route list (a new call route without them fails here); the module switched off; this device's
 * STUN and TURN settings, with the shared secret kept by the secret store and never answered or logged; the page that
 * joined holds the call's signals, and a second page takes it over; refusals mapped to their statuses.
 *
 * Caps: no process (the stand-in engine is in memory), no network; temporary data folders only.
 */

const APPROVAL_TEXT = 'This action requires the current Lattice Aspect page. Reload after a service restart.';
const DOOR_TEXT = 'A shared call runs in Lattice Aspect on the PC.';
const HOST = 'pc.example.ts.net', LOGIN = 'owner@example.com', DOOR_ORIGIN = `https://${HOST}`;
const SP = `sp_${'0'.repeat(32)}`;
const SELF = '12D3KooWQYhTNQdmr3ArTeUHRYzFg94BKyTkoWBDWez9kSCVe2Xo';
const PEER = `12D3KooW${'A'.repeat(43)}b`;
const PERSON = `pid1_${'p'.repeat(43)}`;
const SECRET = 'turn-shared-secret-for-the-test-0001';

function callRoutes(ctx: Parameters<ModuleRegistry['owned']>[1]) {
  return new ModuleRegistry({ collaboration: true }, [collaborationModule]).owned(collaborationModule, ctx)
    .filter((r) => r.path.startsWith('/collab/projects/:id/call') || r.path.startsWith('/collab/call'))
    .map((r) => ({ ...r, url: `/api${r.path.replace(':id', SP)}` }));
}

const view = (over: Partial<CallView> = {}): CallView => ({
  projectId: SP, role: 'replica', self: SELF, selfPerson: PERSON, wanted: false, joined: false, link: 'connected', refusal: null, participants: [],
  choices: { captions: false, transcript: false, recording: false, mediaToAgents: false }, choicesBy: { captions: null, transcript: null, recording: null, mediaToAgents: null },
  turn: 'none', stun: 0, limits: { participants: 8, screens: 1 }, ...over,
});

async function started() {
  const f = await fixture({ start: false });
  callSideOptions(f.service, { protector: f.protector, waitMs: 300 });
  collaborationModule.start!(f.ctx, { real: true });
  await until(() => f.service.status().state === 'ready', 5000, 'the stand-in engine ready');
  return f;
}

describe('the call\'s routes: who may change anything', () => {
  it('every change needs the approval token and the app\'s Origin before its body, and the remote door changes nothing', { timeout: 30_000 }, async () => {
    const f = await fixture({ start: false });
    callSideOptions(f.service, { protector: f.protector, waitMs: 100 });
    const routes = callRoutes(f.ctx);
    const changes = routes.filter((r) => r.method !== 'get'), reads = routes.filter((r) => r.method === 'get');
    expect(changes.map((r) => r.path).sort()).toEqual([
      '/collab/call/settings', '/collab/call/settings/secret', '/collab/projects/:id/call/capture', '/collab/projects/:id/call/choices', '/collab/projects/:id/call/ice',
      '/collab/projects/:id/call/join', '/collab/projects/:id/call/leave', '/collab/projects/:id/call/signal',
    ]);
    expect(reads.map((r) => r.path).sort()).toEqual(['/collab/call/settings', '/collab/projects/:id/call', '/collab/projects/:id/call/events']);
    const before = snapshot(f.config.dataDir);
    const origin = `http://127.0.0.1:${f.ctx.config.port}`, token = f.ctx.orchestration.approvalToken;
    for (const r of changes) {
      const noOrigin = await call(f.app, 'POST', r.url, {}, { 'x-agentic-os-approval': token });
      expect([r.path, noOrigin.status, noOrigin.json?.error]).toEqual([r.path, 403, APPROVAL_TEXT]);
      const noToken = await call(f.app, 'POST', r.url, {}, { origin });
      expect([r.path, noToken.status, noToken.json?.error]).toEqual([r.path, 403, APPROVAL_TEXT]);
      const owner = await f.act('POST', r.url, { unexpected: true });
      expect([r.path, owner.status, owner.json?.code]).toEqual([r.path, 400, 'BAD_REQUEST']);
    }
    expect(snapshot(f.config.dataDir)).toEqual(before);

    // through the door: every change 403 with the PC sentence, nothing written; reads are not refused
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
    const unchanged = () => Object.fromEntries(Object.entries(snapshot(f.config.dataDir)).filter(([k]) => !k.startsWith('remote.json')));
    const beforeDoor = unchanged();
    for (const r of changes) {
      const got = await viaServe('POST', r.url, { cookie, body: {}, headers: { 'x-agentic-os-approval': token } });
      expect([r.path, got.status, got.json?.error]).toEqual([r.path, 403, DOOR_TEXT]);
    }
    for (const r of reads) expect([r.path, (await viaServe('GET', r.url, { cookie })).status === 403]).toEqual([r.path, false]);
    expect(unchanged()).toEqual(beforeDoor);
  });

  it('with the module off, every call route answers 404 MODULE_OFF and nothing is made', { timeout: 30_000 }, async () => {
    const { app, ctx } = testApp({ modulesOff: ['collaboration'] });
    const routes = callRoutes(ctx);
    expect(routes.length).toBe(11);
    for (const r of routes) {
      const got = await call(app, r.method.toUpperCase(), r.url, r.method === 'get' ? undefined : {}, ownerAct(ctx));
      expect([r.path, got.status, got.json]).toEqual([r.path, 404, { error: moduleOffText('collaboration'), code: 'MODULE_OFF', module: 'collaboration' }]);
    }
    expect(fs.existsSync(path.join(ctx.config.dataDir, 'collab'))).toBe(false);
  });
});

describe('this device\'s STUN and TURN settings', () => {
  it('saves checked addresses, keeps the secret with the secret store, answers it only as set, and hands it to this device\'s engine alone', { timeout: 30_000 }, async () => {
    const f = await started();
    f.world.overrides.set('call.configure', (b) => ({ ok: true, turn: !!b.turn }));
    expect((await f.act('GET', '/api/collab/call/settings')).json).toEqual({ stunUrls: [], turnUrls: [], ttlSeconds: 600, offerToMembers: false, secret: 'not set', note: null });
    const bad = await f.act('POST', '/api/collab/call/settings', { stunUrls: ['http://stun.example.org'], turnUrls: [], ttlSeconds: 600, offerToMembers: false });
    expect([bad.status, bad.json?.code]).toEqual([400, 'BAD_REQUEST']);
    const wrongKind = await f.act('POST', '/api/collab/call/settings', { stunUrls: ['turn:turn.example.org:3478'], turnUrls: [], ttlSeconds: 600, offerToMembers: false });
    expect(wrongKind.status).toBe(400);
    const saved = await f.act('POST', '/api/collab/call/settings', { stunUrls: ['stun:stun.example.org:3478'], turnUrls: ['turn:turn.example.org:3478?transport=udp', 'turns:turn.example.org:5349'], ttlSeconds: 300, offerToMembers: true });
    expect([saved.status, saved.json?.turnUrls, saved.json?.secret]).toEqual([200, ['turn:turn.example.org:3478?transport=udp', 'turns:turn.example.org:5349'], 'not set']);
    const set = await f.act('POST', '/api/collab/call/settings/secret', { secret: SECRET });
    expect([set.status, set.json?.secret]).toEqual([200, 'set']);
    expect(JSON.stringify(set.json)).not.toContain(SECRET);
    expect(JSON.stringify((await f.act('GET', '/api/collab/call/settings')).json)).not.toContain(SECRET);
    // the file holds only ciphertext; the engine (this device's own) got the secret to make credentials from
    expect(fs.readFileSync(path.join(f.config.dataDir, CALL_SECRET_FILE), 'utf8')).not.toContain(SECRET);
    const sentTurn = f.world.opsOf('call.configure').map((o) => o.body.turn as { secret?: string } | null);
    expect(sentTurn.at(-1)).toEqual({ urls: ['turn:turn.example.org:3478?transport=udp', 'turns:turn.example.org:5349'], secret: SECRET, ttlSeconds: 300 });
    expect(f.world.opsOf('call.configure').at(-1)!.body.offer).toBe(true);
    expect(f.logs.join('\n')).not.toContain(SECRET);
    // removed: the engine is told there is no TURN server any more
    const cleared = await f.act('POST', '/api/collab/call/settings/secret', { secret: null });
    expect(cleared.json?.secret).toBe('not set');
    expect(f.world.opsOf('call.configure').at(-1)!.body.turn).toBeNull();
    // too short a secret is refused, and nothing is kept
    expect((await f.act('POST', '/api/collab/call/settings/secret', { secret: 'short' })).status).toBe(400);
    expect(fs.existsSync(path.join(f.config.dataDir, CALL_SECRET_FILE))).toBe(false);
  });
});

describe('joining, the page that holds the call, and its events', () => {
  it('the joining page gets the signals; a second page takes the call over and the first is told; refusals keep their statuses', { timeout: 30_000 }, async () => {
    const f = await started();
    f.world.overrides.set('call.configure', () => ({ ok: true, turn: false }));
    let joined = false;
    f.world.overrides.set('call.join', () => { joined = true; return { ok: true, view: view({ wanted: true, joined: true }) }; });
    f.world.overrides.set('call.signal', () => ({ ok: true }));
    f.world.overrides.set('call.leave', () => ({ ok: true, view: view() }));
    f.world.overrides.set('call.view', () => ({ ok: true, view: view({ joined }) }));
    const base = `/api/collab/projects/${SP}/call`;
    const first = await f.act('POST', `${base}/join`, { capture: { ...IDLE_CAPTURE, audio: 'on' } });
    expect(first.status).toBe(200);
    const page1 = first.json!.page as string;
    expect(page1).toMatch(/^pg_[0-9a-f]{32}$/);
    // a signal for this device reaches the page that joined
    const pending = f.act('GET', `${base}/events?page=${page1}&after=0`);
    f.world.emit({ event: 'call-signal', projectId: SP, from: PEER, sid: 'peer-0001', type: 'offer', sdp: 'v=0', candidate: null });
    const got = await pending;
    expect(got.json?.events).toEqual([{ seq: 1, event: 'call-signal', from: PEER, sid: 'peer-0001', type: 'offer', sdp: 'v=0', candidate: null }]);
    // a page that is not in the call reads roster hints only, never the signals
    f.world.emit({ event: 'call-change', projectId: SP });
    await until(async () => ((await f.act('GET', `${base}/events?after=0`)).json?.events as unknown[]).length === 1, 3000, 'a change for a page outside the call');
    expect(((await f.act('GET', `${base}/events?after=0`)).json?.events as Array<{ event: string }>).map((e) => e.event)).toEqual(['call-change']);
    // a second page joins: it holds the call now; the first is told it was replaced and can no longer send
    const second = await f.act('POST', `${base}/join`, { capture: { ...IDLE_CAPTURE, audio: 'muted' } });
    const page2 = second.json!.page as string;
    expect((await f.act('GET', `${base}/events?page=${page1}&after=0`)).json).toMatchObject({ replaced: true, events: [{ event: 'call-change' }] });
    const stale = await f.act('POST', `${base}/signal`, { page: page1, to: PEER, sid: 'peer-0001', type: 'answer', sdp: 'v=0', candidate: null });
    expect([stale.status, stale.json?.code]).toEqual([409, 'NOT_OWNER']);
    expect((await f.act('POST', `${base}/signal`, { page: page2, to: PEER, sid: 'peer-0001', type: 'answer', sdp: 'v=0', candidate: null })).json).toEqual({ sent: true });
    expect(f.world.opsOf('call.signal').map((o) => o.body.type)).toEqual(['answer']);
    // a signal that is not well formed is refused before the engine (sdp past the bound)
    expect((await f.act('POST', `${base}/signal`, { page: page2, to: PEER, sid: 'peer-0001', type: 'offer', sdp: 'x'.repeat(70 * 1024), candidate: null })).status).toBe(400);
    // refusals map to their statuses
    f.world.overrides.set('call.capture', () => ({ ok: false, code: 'screen-busy', message: 'Someone else is sharing a screen.' }));
    const busy = await f.act('POST', `${base}/capture`, { page: page2, capture: { ...IDLE_CAPTURE, audio: 'on', screen: true } });
    expect([busy.status, busy.json?.code]).toEqual([409, 'SCREEN_BUSY']);
    f.world.overrides.set('call.join', () => ({ ok: false, code: 'not-allowed', message: 'This device may not take part in this project\'s call.' }));
    const refused = await f.act('POST', `${base}/join`, { capture: { ...IDLE_CAPTURE, audio: 'on' } });
    expect([refused.status, refused.json?.code]).toEqual([403, 'NOT_ALLOWED']);
    expect((await f.act('POST', `${base}/leave`, { page: page2 })).status).toBe(200);
  });

  it('the room\'s choices go to the engine as a signed command, and the host\'s refusal keeps its status', { timeout: 30_000 }, async () => {
    const f = await started();
    f.world.overrides.set('call.configure', () => ({ ok: true, turn: false }));
    f.world.overrides.set('project.submit', (b) => (b.type === 'call.choices.set' && (b.payload as { captions?: boolean }).captions
      ? { ok: true, commandKey: `${SELF}/c1`, durability: 'rejected', code: 'not-allowed' }
      : { ok: true, commandKey: `${SELF}/c2`, durability: 'accepted', code: null }));
    const base = `/api/collab/projects/${SP}/call`;
    expect((await f.act('POST', `${base}/choices`, { recording: true })).json).toEqual({ commandKey: `${SELF}/c2`, durability: 'accepted', code: null });
    expect(f.world.opsOf('project.submit').at(-1)!.body).toMatchObject({ projectId: SP, type: 'call.choices.set', payload: { recording: true } });
    const no = await f.act('POST', `${base}/choices`, { captions: true });
    expect([no.status, no.json?.code]).toEqual([403, 'NOT_ALLOWED']);
    expect((await f.act('POST', `${base}/choices`, {})).status).toBe(400);
  });
});
