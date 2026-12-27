import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { call, ownerAct, pageCookieOf, testApp } from '../../../__tests__/helpers.js';
import { createRemoteApp } from '../../../app.js';
import { ModuleRegistry } from '../../../modules/registry.js';
import { moduleOffText } from '../../../../shared/modules.js';
import { collaborationModule } from '../../module.js';
import { COLLAB_DOOR_ALLOWED } from '../../routes.js';
import { CollabService } from '../../service.js';
import { fixture, invitationFor, snapshot } from './standin.js';

/**
 * The Shared projects routes of package 2E on disposable apps, the engine a stand-in through the supervisor's seam (no
 * process, no socket): the approval token on every change and the door rule for every route, both read from the
 * module's own route list (so a new route without them fails here); the module switched off; A01 (the module on and
 * started with nothing set up writes nothing and hands over no identity); the previews change nothing; the connection
 * settings are checked against this PC's own addresses.
 *
 * Caps: no process (the stand-in engine is in memory), no network; temporary data folders only.
 */

const APPROVAL_TEXT = 'This action requires the current Lattice Aspect page. Reload after a service restart.';
const HOST = 'pc.example.ts.net', LOGIN = 'owner@example.com', DOOR_ORIGIN = `https://${HOST}`;
const SP = `sp_${'0'.repeat(32)}`;

/** Every route the module registers apart from the identity routes (package 1D tests those), with its ids made concrete. */
function collabRoutes(ctx: Parameters<ModuleRegistry['owned']>[1]) {
  return new ModuleRegistry({ collaboration: true }, [collaborationModule]).owned(collaborationModule, ctx)
    .filter((r) => !r.path.startsWith('/collab/identity') && !r.path.startsWith('/collab/projects/:id/room')) // the room's own (package 3B) are tested in room/__tests__/routes.test.ts
    .filter((r) => !r.path.startsWith('/collab/projects/:id/knowledge') && !r.path.startsWith('/collab/projects/:id/decisions')) // package 3D's, in knowledge/__tests__/routes.test.ts
    .filter((r) => !r.path.startsWith('/collab/projects/:id/agents') && !r.path.startsWith('/collab/projects/:id/runs')) // package 5A's, in agents/__tests__/routes.test.ts
    .filter((r) => !r.path.startsWith('/collab/projects/:id/source')) // source proposals' own (package 4D) are tested in source/__tests__/routes.test.ts
    .filter((r) => !r.path.startsWith('/collab/projects/:id/terminals') && !r.path.startsWith('/collab/projects/:id/previews')) // package 6B's: share/__tests__/routes.test.ts
    .filter((r) => !r.path.startsWith('/collab/identity') && !r.path.startsWith('/collab/projects/:id/room') && !r.path.startsWith('/collab/projects/:id/lifecycle')) // the room's own (package 3B) are tested in room/__tests__/routes.test.ts, the lifecycle's (7B) in lifecycle/__tests__/routes.test.ts
    .filter((r) => !r.path.startsWith('/collab/identity') && !r.path.startsWith('/collab/projects/:id/room') && !/^\/collab\/projects\/:id\/(artifacts|issues|evidence)/.test(r.path)) // the room's own (package 3B) are tested in room/__tests__/routes.test.ts, package 3C's in work/__tests__/routes.test.ts
    .filter((r) => !r.path.startsWith('/collab/projects/:id/call') && !r.path.startsWith('/collab/call')) // the call's own (package 6A): call/__tests__/routes.test.ts
    .filter((r) => !r.path.startsWith('/collab/projects/:id/docs')) // package 4E's, in doc-routes/__tests__/routes.test.ts
    .filter((r) => !r.path.startsWith('/collab/projects/:id/hosting') && !r.path.startsWith('/collab/projects/:id/recovery')) // package 7A's, in hosting/__tests__/routes.test.ts
    .filter((r) => !r.path.startsWith('/collab/projects/:id/wake')) // room wake-ups' (list 2), in wake/__tests__/routes.test.ts
    .map((r) => ({ ...r, url: `/api${r.path.replace(':id', SP).replace(':invitationId', 'inv_1')}` }));
}

describe('Shared projects routes: who may change anything', () => {
  it('every change needs the approval token and the app\'s Origin, checked before its body; reads need only the page key', async () => {
    const f = await fixture({ start: false });
    const routes = collabRoutes(f.ctx);
    const changes = routes.filter((r) => r.method !== 'get'), reads = routes.filter((r) => r.method === 'get');
    // the list this package adds (with GET /collab/status from package 1B)
    expect(changes.map((r) => `${r.method.toUpperCase()} ${r.path}`).sort()).toEqual([
      'DELETE /collab/projects/:id/invitations/:invitationId', 'POST /collab/connection', 'POST /collab/connection/grant', 'POST /collab/join', 'POST /collab/join/preview',
      'POST /collab/projects', 'POST /collab/projects/:id/attach', 'POST /collab/projects/:id/forget', 'POST /collab/projects/:id/invitations', 'POST /collab/projects/:id/leave', 'POST /collab/projects/:id/open',
      'POST /collab/projects/:id/retry', 'POST /collab/projects/preview', 'POST /collab/unlock',
      // package Z2: a host's reconnect link, used on a member's device
      'POST /collab/join/reconnect',
      // shared compute (2026-12-22): letting one person use your computers, and stopping what runs there for someone
      'POST /collab/projects/:id/compute/people', 'POST /collab/projects/:id/compute/work/:wid/stop',
    ].sort());
    expect(reads.map((r) => r.path).sort()).toEqual(['/collab/connection', '/collab/diagnostics', '/collab/diagnostics/export', '/collab/projects', '/collab/projects/:id', '/collab/projects/:id/commands', '/collab/projects/:id/invitations', '/collab/status',
      // package Z2: where this PC hosts a project now, as a reconnect link
      '/collab/projects/:id/reconnect-link',
      // shared compute (2026-12-22): whom you let use your computers, what runs for them, and what others share with you
      '/collab/projects/:id/compute'].sort());
    const before = snapshot(f.config.dataDir);
    const origin = `http://127.0.0.1:${f.ctx.config.port}`, token = f.ctx.orchestration.approvalToken;
    for (const r of changes) {
      const method = r.method.toUpperCase();
      const noOrigin = await call(f.app, method, r.url, {}, { 'x-agentic-os-approval': token });
      expect([r.path, noOrigin.status, noOrigin.json?.code, noOrigin.json?.error]).toEqual([r.path, 403, 'FORBIDDEN', APPROVAL_TEXT]);
      const noToken = await call(f.app, method, r.url, {}, { origin });
      expect([r.path, noToken.status, noToken.json?.error]).toEqual([r.path, 403, APPROVAL_TEXT]);
      const wrongToken = await call(f.app, method, r.url, {}, { origin, 'x-agentic-os-approval': 'not-the-token' });
      expect([r.path, wrongToken.status, wrongToken.json?.error]).toEqual([r.path, 403, APPROVAL_TEXT]);
      // a body that is not even JSON, without the token: still 403, not 400, so the token is checked before the body is
      // read (an empty object alone could not tell the two orders apart)
      const raw = await f.app.request(`http://127.0.0.1:4871${r.url}`, { method, headers: { cookie: pageCookieOf(f.ctx), origin, 'content-type': 'application/json' }, body: '{not json' });
      expect([r.path, raw.status]).toEqual([r.path, 403]);
      const rawOwner = await f.app.request(`http://127.0.0.1:4871${r.url}`, { method, headers: { cookie: pageCookieOf(f.ctx), ...ownerAct(f.ctx), 'content-type': 'application/json' }, body: '{not json' });
      if (method !== 'DELETE') expect([r.path, rawOwner.status]).toEqual([r.path, 400]);
      // with both, the request goes on: a body is checked against its strict schema; the one change with no body finds no such project
      const owner = await f.act(method, r.url, method === 'DELETE' ? undefined : { unexpected: true });
      expect([r.path, owner.status]).toEqual([r.path, method === 'DELETE' ? 404 : 400]);
    }
    expect(snapshot(f.config.dataDir)).toEqual(before);
    for (const r of reads) {
      const got = await call(f.app, 'GET', r.url);
      // an unknown project is 404; the engine's commands need the engine (off here: 503); everything else answers
      expect([r.path, [200, 404, 503].includes(got.status), got.status === 403]).toEqual([r.path, true, false]);
    }
  });

  it('no Shared projects request body above 32 KiB is read: 413 before anything else', async () => {
    const f = await fixture({ start: false });
    const got = await f.act('POST', '/api/collab/join/preview', { text: `lsi2.${'A'.repeat(40 * 1024)}` });
    expect([got.status, got.json?.code]).toEqual([413, 'TOO_LARGE']);
  });

  it('with the module off, every route answers 404 MODULE_OFF and nothing is made', async () => {
    const { app, ctx } = testApp({ modulesOff: ['collaboration'] });
    const routes = collabRoutes(ctx);
    expect(routes.length).toBe(27);
    for (const r of routes) {
      const got = await call(app, r.method.toUpperCase(), r.url, r.method === 'get' ? undefined : {}, ownerAct(ctx));
      expect([r.path, got.status, got.json]).toEqual([r.path, 404, { error: moduleOffText('collaboration'), code: 'MODULE_OFF', module: 'collaboration' }]);
    }
    expect(ctx.collab).toBeUndefined();
    expect(fs.existsSync(path.join(ctx.config.dataDir, 'collab'))).toBe(false);
  });
});

describe('Shared projects routes: the remote door', () => {
  it('a paired device reads everything and may stop syncing or cancel an invitation; every other change is the PC\'s only', async () => {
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

    // a new change is the PC's only unless it is named here on purpose
    expect([...COLLAB_DOOR_ALLOWED].sort()).toEqual(['DELETE /collab/projects/:id/invitations/:invitationId', 'POST /collab/projects/:id/leave']);
    // the door keeps its own record of each paired device's last request (remote.json): everything else must stay as it was
    const unchanged = () => Object.fromEntries(Object.entries(snapshot(f.config.dataDir)).filter(([k]) => !k.startsWith('remote.json')));
    const before = unchanged();
    for (const r of collabRoutes(f.ctx)) {
      const method = r.method.toUpperCase();
      if (method === 'GET') {
        const got = await viaServe('GET', r.url, { cookie });
        // every read is allowed but the diagnostics file (package 8A), which is saved on the PC only
        expect([r.path, got.status === 403]).toEqual([r.path, r.path === '/collab/diagnostics/export']);
        continue;
      }
      const got = await viaServe(method, r.url, { cookie, headers: token, ...(method === 'DELETE' ? {} : { body: {} }) });
      if (COLLAB_DOOR_ALLOWED.has(`${method} ${r.path}`)) expect([r.path, got.status === 403]).toEqual([r.path, false]);
      else {
        expect([r.path, got.status, got.json?.code]).toEqual([r.path, 403, 'FORBIDDEN']);
        expect(got.json.error).toMatch(/only in Lattice Aspect on the PC/);
      }
    }
    expect(unchanged()).toEqual(before);
    // and without the token the door refuses even what it allows
    expect((await viaServe('POST', `/api/collab/projects/${SP}/leave`, { cookie, body: {} })).status).toBe(403);
  });
});

describe('Shared projects routes: A01, an installation is unchanged until something is shared', () => {
  it('the module on and its engine started, with nothing set up: no file, no secret-store entry, no identity handed to the engine', async () => {
    const f = await fixture({ start: false });
    const before = snapshot(f.config.dataDir);
    collaborationModule.start!(f.ctx, { real: true });
    await new Promise<void>((resolve, reject) => { const t0 = Date.now(); const tick = () => (f.service.status().state === 'ready' ? resolve() : Date.now() - t0 > 5000 ? reject(new Error('not ready')) : setTimeout(tick, 15)); tick(); });
    // what the page reads on opening
    expect((await call(f.app, 'GET', '/api/collab/projects')).json).toMatchObject({ engine: { state: 'ready' }, identity: 'none', projects: [], live: { sessions: 0, unsent: 0 } });
    expect((await call(f.app, 'GET', '/api/collab/connection')).json).toMatchObject({ saved: false, grant: 'not set', settings: { lan: { enabled: false } } });
    expect((await call(f.app, 'GET', '/api/collab/diagnostics')).status).toBe(200);
    await new Promise((r) => setTimeout(r, 120));
    expect(snapshot(f.config.dataDir)).toEqual(before);
    expect(fs.existsSync(path.join(f.config.dataDir, 'collab'))).toBe(false);
    // nothing was handed to or configured in the engine; only reads were asked
    expect(f.world.ops.map((o) => o.op).filter((op) => !['project.list', 'net.status'].includes(op))).toEqual([]);
    expect(f.protector.calls).toEqual({ protect: 0, unprotect: 0 });
  });

  it('with the module off, starting the service makes no service and nothing on disk', async () => {
    const { ctx, config } = testApp({ modulesOff: ['collaboration'] });
    collaborationModule.start!(ctx, { real: true });
    expect(ctx.collab).toBeUndefined();
    expect(fs.existsSync(path.join(config.dataDir, 'collab'))).toBe(false);
    expect(new CollabService({ dataDir: config.dataDir }).table.list()).toEqual([]);
    expect(fs.existsSync(path.join(config.dataDir, 'collab'))).toBe(false);
  });
});

describe('Shared projects routes: previews change nothing', () => {
  it('the share preview says what would happen, and nothing is written or asked of the engine', async () => {
    const f = await fixture();
    const local = await f.local('Garden plans');
    const before = snapshot(f.config.dataDir), ops = f.world.ops.length;
    const got = await f.act('POST', '/api/collab/projects/preview', { localProjectId: local.id });
    expect(got.status).toBe(200);
    expect(got.json).toMatchObject({ localProjectId: local.id, name: 'Garden plans', memberRole: 'owner', alreadyShared: null, identity: 'none', listens: false, content: { shared: false } });
    expect(got.json.what.join(' ')).toMatch(/this PC then listens for the people you invite.*sends nothing to anyone else/);
    expect((await f.act('POST', '/api/collab/projects/preview', { localProjectId: 'proj_none' })).status).toBe(404);
    expect(snapshot(f.config.dataDir)).toEqual(before);
    expect(f.world.ops.length).toBe(ops);
  });

  it('the join preview reads the invitation strictly, shows what to compare, and connects to nothing; bad texts are refused without being repeated', async () => {
    const f = await fixture();
    const inv = invitationFor({ label: 'Field notes', role: 'reviewer' });
    const before = snapshot(f.config.dataDir), ops = f.world.ops.length;
    const got = await f.act('POST', '/api/collab/join/preview', { text: `  ${inv.text}\n` });
    // a refusal is shown with its code and words, so a failure says which check refused (one 400 on 2026-11-26 said only
    // "400"; a refusal's words never repeat the text)
    expect(got.status, got.status === 200 ? undefined : `refused: ${got.json?.code} ${got.json?.error}`).toBe(200);
    expect(got.json).toMatchObject({ projectId: inv.payload.projectId, name: 'Field notes', role: 'reviewer', hostDeviceId: inv.hostDeviceId, code: inv.payload.code, inviter: { personId: inv.inviterPersonId }, routes: { addresses: 1, relay: false }, alreadyHeld: null });
    expect(JSON.stringify(got.json)).not.toContain(inv.secret);
    const changed = `${inv.text.slice(0, -6)}${inv.text.slice(-6).split('').reverse().join('')}`;
    const expired = invitationFor({ lifetimeMs: 60_000, now: Date.now() - 20 * 60_000 }).text;
    for (const [text, code] of [['not an invitation', 'INVITATION_MALFORMED'], [changed, 'INVITATION_MALFORMED|INVITATION_CHANGED'], [expired, 'INVITATION_EXPIRED'], [`lsi9.${'A'.repeat(40)}`, 'INVITATION_UNSUPPORTED']] as const) {
      const r = await f.act('POST', '/api/collab/join/preview', { text });
      expect(r.status).toBe(400);
      expect(r.json.code).toMatch(new RegExp(`^(${code})$`));
      expect(r.json.error).not.toContain(text.slice(5, 40));
    }
    expect(snapshot(f.config.dataDir)).toEqual(before);
    expect(f.world.ops.length).toBe(ops);
  });
});

describe('Shared projects routes: connection settings', () => {
  it('are checked against this PC\'s own addresses, open nothing when saved, and never take a link-local address', async () => {
    const f = await fixture();
    const save = (body: Record<string, unknown>) => f.act('POST', '/api/collab/connection', { lan: { enabled: false, addresses: [], port: 0 }, nearby: false, relayOnly: false, relays: [], rendezvous: null, ...body });
    const offered = (await call(f.app, 'GET', '/api/collab/connection')).json.interfaces;
    expect(offered.map((i: { address: string; selectable: boolean; loopback: boolean; linkLocal: boolean }) => [i.address, i.selectable, i.loopback, i.linkLocal])).toEqual([['127.0.0.1', true, true, false], ['192.168.1.20', true, false, false], ['fe80::1', false, false, true]]);
    expect((await save({ lan: { enabled: true, addresses: ['fe80::1'], port: 0 } })).json.code).toBe('ADDRESS_NOT_AVAILABLE');
    expect((await save({ lan: { enabled: true, addresses: ['192.168.1.99'], port: 0 } })).json.code).toBe('ADDRESS_NOT_AVAILABLE');
    expect((await save({ lan: { enabled: true, addresses: [], port: 0 } })).status).toBe(400);
    expect((await save({ relayOnly: true })).status).toBe(400);
    expect((await save({ relays: ['/dns4/relay.example/tcp/443/wss'] })).status).toBe(400);
    expect((await save({ rendezvous: 'http://relay.example' })).status).toBe(400);
    expect((await save({ nearby: true })).status).toBe(400);
    expect(fs.existsSync(path.join(f.config.dataDir, 'collab'))).toBe(false);
    const ok = await save({ lan: { enabled: true, addresses: ['192.168.1.20'], port: 47100 }, rendezvous: 'https://relay.example/' });
    expect(ok.status).toBe(200);
    expect(ok.json).toMatchObject({ saved: true, settings: { lan: { enabled: true, addresses: ['192.168.1.20'], port: 47100 }, rendezvous: 'https://relay.example/' } });
    // saving opened nothing: whatever the engine was told carries no listen address while nothing is shared
    await new Promise((r) => setTimeout(r, 60));
    // at least one configuration was sent (a loop over none would prove nothing), and none of them listens
    expect(f.world.opsOf('net.configure').length).toBeGreaterThan(0);
    for (const o of f.world.opsOf('net.configure')) expect(o.body).toMatchObject({ lan: null, relays: [] });
    // the collab folder's marker came first, so an older build leaves the folder alone
    expect(JSON.parse(fs.readFileSync(path.join(f.config.dataDir, 'collab', 'schema.json'), 'utf8'))).toMatchObject({ store: 'collab', ignoredByOlder: true });
  });
});
