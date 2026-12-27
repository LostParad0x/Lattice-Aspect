import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { call, pageCookieOf } from '../../../__tests__/helpers.js';
import type { LiveMessage } from '../../../../shared/live.js';
import { createDeviceKey, cryptoRandom } from '../../core/identity.js';
import { CONNECTION_FILE, GRANT_FILE, SIDE_TABLE_FILE } from '../store.js';
import { fixture, invitationFor, rk, sleep, until } from './standin.js';

/**
 * Sharing, inviting, joining, leaving and forgetting through the routes of package 2E, against the stand-in engine (no
 * process; the supervisor's seam): what the engine is asked and in what order, the side table, the identity's coded
 * states (absent, locked), a request key that makes nothing twice after a deadline, the view recovering after the engine
 * restarts, the live stream (ids only), notifications, the relay grant (never returned or logged), the invitation text
 * (returned once, never again anywhere), and the stop that closes projects before the engine stops.
 *
 * Caps: no process (the stand-in engine is in memory), no network; temporary data folders only; every service stopped
 * after each test (standin.ts).
 */

afterEach(() => { vi.restoreAllMocks(); });

const lanRoute = { kind: 'lan', addresses: ['192.168.1.20'] } as const;

/** Every console line, kept to search for secrets. */
function captureConsole(): string[] {
  const out: string[] = [];
  for (const m of ['log', 'info', 'warn', 'error', 'debug'] as const) vi.spyOn(console, m).mockImplementation((...a: unknown[]) => { out.push(a.map((x) => (x instanceof Error ? `${x.message} ${x.stack ?? ''}` : typeof x === 'string' ? x : JSON.stringify(x))).join(' ')); });
  return out;
}

async function stream(f: Awaited<ReturnType<typeof fixture>>, url: string) {
  const controller = new AbortController();
  const res = await f.app.request(`http://127.0.0.1:4871${url}`, { headers: { cookie: pageCookieOf(f.ctx) }, signal: controller.signal });
  const messages: LiveMessage[] = [], raw: string[] = [];
  const reading = (async () => {
    if (!res.ok || !res.body) return;
    const reader = res.body.getReader(), decoder = new TextDecoder();
    let buffer = '';
    try {
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        const text = decoder.decode(value, { stream: true });
        raw.push(text);
        buffer += text;
        for (let at = buffer.indexOf('\n\n'); at >= 0; at = buffer.indexOf('\n\n')) {
          const block = buffer.slice(0, at); buffer = buffer.slice(at + 2);
          const type = /^event: (.+)$/m.exec(block)?.[1], data = /^data: (.+)$/m.exec(block)?.[1];
          if (type && data) messages.push({ type, ...JSON.parse(data) } as LiveMessage);
        }
      }
    } catch { /* aborted */ }
  })();
  return { res, messages, raw, close: async () => { controller.abort(); await reading; } };
}

describe('sharing and inviting', () => {
  it('shares a local project (nothing listens), makes an invitation whose text and code are answered once, and is told when it was used', async () => {
    const out = captureConsole();
    const f = await fixture();
    const live = await stream(f, '/api/live?sp=1');
    const local = await f.local('Garden plans');
    await f.identity();
    const answers: string[] = [];
    const keep = <T extends { status: number; json: unknown }>(r: T): T => { answers.push(JSON.stringify(r.json)); return r; };

    const key = rk();
    const shared = keep(await f.act('POST', '/api/collab/projects', { localProjectId: local.id, requestKey: key }));
    expect(shared.status).toBe(200);
    expect(shared.json).toMatchObject({ localProjectId: local.id, name: 'Garden plans', role: 'host', memberRole: 'owner', listening: false, content: { shared: false } });
    const projectId: string = shared.json.projectId;
    // the identity went to the engine when the create needed it, then the create again with the same key
    expect(f.world.ops.map((o) => o.op).filter((op) => !['project.list', 'project.status'].includes(op))).toEqual(['project.create', 'identity.provide', 'project.create']);
    expect(f.world.opsOf('project.create').map((o) => o.body.requestKey)).toEqual([key, key]);
    // nothing was configured to listen: no settings, nobody to reach this device
    expect(f.world.opsOf('net.configure')).toEqual([]);
    const table = JSON.parse(fs.readFileSync(path.join(f.config.dataDir, SIDE_TABLE_FILE), 'utf8'));
    expect(table.records).toEqual([expect.objectContaining({ sharedProjectId: projectId, localProjectId: local.id, role: 'host', memberRole: 'owner', requestKey: key, othersJoined: false, invitations: [] })]);
    // the project record and workspace.json keep their schema: no shared field on the local project
    expect(JSON.parse(fs.readFileSync(path.join(f.config.dataDir, 'workspace.json'), 'utf8')).projects.find((p: { id: string }) => p.id === local.id)).not.toHaveProperty('shared');
    // sharing the same local project again is refused, the same request again answers the first result
    expect(keep(await f.act('POST', '/api/collab/projects', { localProjectId: local.id, requestKey: rk() })).json.code).toBe('ALREADY_SHARED');
    expect(keep(await f.act('POST', '/api/collab/projects', { localProjectId: local.id, requestKey: key })).json.projectId).toBe(projectId);

    // an invitation on the local network at exactly the address chosen
    const invited = await f.act('POST', `/api/collab/projects/${projectId}/invitations`, { role: 'contributor', route: lanRoute, requestKey: rk() });
    expect(invited.status).toBe(200);
    const { text, code, invitationId } = invited.json;
    expect(text).toMatch(/^lsi3./);
    expect(code).toMatch(/^\d{4} \d{4} \d{4}$/);
    // the chosen addresses belong to the invitation: the saved settings are not changed (the first review, item E)
    expect(invited.json).toMatchObject({ role: 'contributor', route: 'lan', connectionChanged: false, rendezvous: false });
    // with no settings saved the invitation's port is the automatic one (the same on every start, 2026-11-23), never 0
    expect(invited.json.reachableAt).toEqual([expect.stringMatching(/^\/ip4\/192\.168\.1\.20\/tcp\/[2-5]\d{4}\/p2p\/12D3KooW/)]);
    const at = String(invited.json.reachableAt[0]).replace(/\/p2p\/[^/]+$/, '');
    // the engine was told to listen there only for the invitation, never before
    const configured = f.world.opsOf('net.configure');
    expect(configured[0]!.body).toMatchObject({ lan: { listen: [at], allowWildcard: false }, relays: [], grant: null });
    expect(f.world.ops.findIndex((o) => o.op === 'net.configure')).toBeLessThan(f.world.ops.findIndex((o) => o.op === 'project.invite'));
    expect(fs.existsSync(path.join(f.config.dataDir, CONNECTION_FILE))).toBe(false);
    // the invitation keeps where it listens (the engine's port), and the engine keeps listening there for it
    expect(JSON.parse(fs.readFileSync(path.join(f.config.dataDir, SIDE_TABLE_FILE), 'utf8')).records[0].invitations[0].listen).toEqual([at]);
    await until(() => (f.world.opsOf('net.configure').at(-1)!.body.lan as { listen: string[] } | null)?.listen[0] === at, 2000, 'listening where the invitation says');
    expect(keep(await call(f.app, 'GET', `/api/collab/projects/${projectId}/invitations`)).json.invitations).toEqual([expect.objectContaining({ invitationId, role: 'contributor', route: 'lan', state: 'open' })]);

    // the guest joins: the host's engine says the invitation was used and the device connected
    const guest = createDeviceKey(cryptoRandom).deviceId;
    f.world.projects.get(projectId)!.members = 2;
    f.world.projects.get(projectId)!.peers = [{ deviceId: guest, personId: `pid1_${'B'.repeat(43)}`, route: 'direct' }];
    f.world.emit({ event: 'invitation-state', projectId, invitationId, state: 'used' } as never);
    f.world.emit({ event: 'peer-state', projectId, deviceId: guest, personId: `pid1_${'B'.repeat(43)}`, connection: 'connected', route: 'direct' } as never);
    // the events are hints (the device shows at once); the project's status, read after them, is the record (members)
    await until(async () => { const p = (await call(f.app, 'GET', `/api/collab/projects/${projectId}`)).json; return p.connectedDevices === 1 && p.members === 2; }, 3000, 'the guest connected in the view');
    const detail = keep(await call(f.app, 'GET', `/api/collab/projects/${projectId}`));
    expect(detail.json).toMatchObject({ members: 2, connection: 'direct', invitations: [expect.objectContaining({ invitationId, state: 'used' })], content: { shared: false } });
    expect(detail.json.devices).toEqual(expect.arrayContaining([expect.objectContaining({ deviceId: guest, connection: 'connected', route: 'direct' })]));
    const notices = f.ctx.notifications!.pending().items;
    // the integration pass: the notice carries the record that opens the project, with the invitation it is about
    expect(notices).toEqual([expect.objectContaining({ kind: 'needs', title: 'Someone joined “Garden plans”', target: { kind: 'app', open: { kind: 'shared-project', projectId, invitationId } } })]);
    expect((await call(f.app, 'GET', '/api/collab/projects')).json.live).toEqual({ sessions: 1, unsent: 0 });

    // every read since, the live stream, the engine's events, the logs and the console: never the text, the secret or the code
    for (const url of ['/api/collab/projects', `/api/collab/projects/${projectId}`, `/api/collab/projects/${projectId}/invitations`, '/api/collab/diagnostics', '/api/collab/connection']) keep(await call(f.app, 'GET', url));
    await sleep(80);
    await live.close();
    const secret = f.world.invitations[0]!.secret;
    const everything = [...answers, ...live.raw, ...f.world.sent.filter((m) => !m.includes('"kind":"reply"')), ...out, ...f.logs, JSON.stringify(f.ctx.notifications!.pending()), fs.readFileSync(path.join(f.config.dataDir, SIDE_TABLE_FILE), 'utf8')];
    for (const t of everything) {
      expect(t).not.toContain(text);
      expect(t).not.toContain(secret);
      expect(t).not.toContain(code);
    }
    // the live stream said ids and kinds only
    const collab = live.messages.filter((m) => m.type === 'collab');
    expect(collab.length).toBeGreaterThan(0);
    for (const m of collab) expect(Object.keys(m).sort()).toEqual(['k', 'p', 'rev', 'type']);
    expect(collab.some((m) => m.type === 'collab' && m.k === 'project' && m.p === projectId)).toBe(true);
  });

  it('a request sent again with the same key after a deadline makes one project and one invitation', async () => {
    const f = await fixture({ deadlines: { 'project.create': 150, 'project.invite': 150 } });
    const local = await f.local();
    await f.identity();
    // the engine holds the identity already (it asked for it to start networking), so the first create does its work
    f.world.emit({ event: 'identity-needed', reason: 'network', revocationSeq: 0, projects: 0 } as never);
    await until(() => f.world.opsOf('identity.provide').length === 1, 2000, 'the identity handed over');
    const key = rk();
    // the engine's first answer comes too late (its work is done): the route says so, and the same request again gets the first result
    f.world.delays.set('project.create', 400);
    const first = await f.act('POST', '/api/collab/projects', { localProjectId: local.id, requestKey: key });
    expect([first.status, first.json.code]).toEqual([504, 'ENGINE_TIMEOUT']);
    expect(first.json.error).toMatch(/Send the same request again/);
    await sleep(450);
    f.world.delays.delete('project.create');
    const again = await f.act('POST', '/api/collab/projects', { localProjectId: local.id, requestKey: key });
    expect(again.status).toBe(200);
    // asked twice with one key, done once
    expect(f.world.opsOf('project.create').map((o) => o.body.requestKey)).toEqual([key, key]);
    expect(f.world.projects.size).toBe(1);
    expect(JSON.parse(fs.readFileSync(path.join(f.config.dataDir, SIDE_TABLE_FILE), 'utf8')).records).toHaveLength(1);

    const invKey = rk();
    f.world.delays.set('project.invite', 400);
    const late = await f.act('POST', `/api/collab/projects/${again.json.projectId}/invitations`, { role: 'viewer', route: lanRoute, requestKey: invKey });
    expect([late.status, late.json.code]).toEqual([504, 'ENGINE_TIMEOUT']);
    await sleep(450);
    f.world.delays.delete('project.invite');
    const made = await f.act('POST', `/api/collab/projects/${again.json.projectId}/invitations`, { role: 'viewer', route: lanRoute, requestKey: invKey });
    expect(made.status).toBe(200);
    expect(f.world.invitations).toHaveLength(1);
    expect(made.json.invitationId).toBeTruthy();
    expect((await call(f.app, 'GET', `/api/collab/projects/${again.json.projectId}/invitations`)).json.invitations).toHaveLength(1);
  });
});

describe('the identity, as the routes need it', () => {
  it('absent: set it up first; locked: the engine drops it and every share, invitation and join says unlock; unlocked: it works again', async () => {
    const f = await fixture();
    const local = await f.local();
    const none = await f.act('POST', '/api/collab/projects', { localProjectId: local.id, requestKey: rk() });
    expect([none.status, none.json.code, none.json.error]).toEqual([409, 'IDENTITY_NEEDED', 'Set up your Shared projects identity first.']);
    expect((await f.act('POST', '/api/collab/join', { text: invitationFor().text, destination: { kind: 'attach', localProjectId: local.id }, requestKey: rk() })).json.code).toBe('IDENTITY_NEEDED');
    expect(f.world.opsOf('project.create')).toEqual([]);

    await f.identity();
    const shared = await f.act('POST', '/api/collab/projects', { localProjectId: local.id, requestKey: rk() });
    expect(shared.status).toBe(200);
    expect((await f.act('POST', '/api/collab/identity/lock', {})).status).toBe(200);
    await until(() => f.world.opsOf('identity.forget').length === 1, 2000, 'the engine told to drop the identity');
    expect((await call(f.app, 'GET', '/api/collab/projects')).json.identity).toBe('locked');
    for (const [url, body] of [
      ['/api/collab/projects', { localProjectId: (await f.local('Another')).id, requestKey: rk() }],
      [`/api/collab/projects/${shared.json.projectId}/invitations`, { role: 'viewer', route: lanRoute, requestKey: rk() }],
      ['/api/collab/join', { text: invitationFor().text, destination: { kind: 'new', name: 'Joined', folder: path.join(f.root, 'joined-here') }, requestKey: rk() }],
    ] as const) {
      const r = await f.act('POST', url, body);
      expect([url, r.status, r.json.code]).toEqual([url, 409, 'IDENTITY_LOCKED']);
    }
    // the engine asking for it while it is locked hands nothing over
    const provided = f.world.opsOf('identity.provide').length;
    f.world.emit({ event: 'identity-needed', reason: 'reopen', revocationSeq: 0, projects: 1 } as never);
    await sleep(80);
    expect(f.world.opsOf('identity.provide').length).toBe(provided);
    const unlocked = await f.act('POST', '/api/collab/unlock', {});
    expect(unlocked.json).toMatchObject({ unlocked: true, handedOver: true });
    expect(f.world.opsOf('identity.provide').length).toBe(provided + 1);
    expect((await f.act('POST', `/api/collab/projects/${shared.json.projectId}/invitations`, { role: 'viewer', route: lanRoute, requestKey: rk() })).status).toBe(200);
  });
});

describe('joining, leaving and forgetting', () => {
  it('joins into a new folder (made for it) through createProject, shows it connected, leaves (the engine drops the key), and forgets only on confirm', async () => {
    const f = await fixture();
    await f.identity();
    const inv = invitationFor({ label: 'Field notes', role: 'reviewer' });
    const folder = path.join(f.root, 'field-notes');
    expect(fs.existsSync(folder)).toBe(false);
    const key = rk();
    const joined = await f.act('POST', '/api/collab/join', { text: inv.text, destination: { kind: 'new', name: 'Field notes', folder }, requestKey: key });
    expect(joined.status).toBe(200);
    expect(joined.json).toMatchObject({ projectId: inv.payload.projectId, state: 'connecting' });
    expect(fs.statSync(folder).isDirectory()).toBe(true);
    expect(fs.readdirSync(folder)).toEqual([]);
    const local = f.ctx.store.state.projects.find((p) => p.id === joined.json.localProjectId)!;
    expect(local).toMatchObject({ name: 'Field notes', rootPath: path.resolve(folder) });
    expect(f.world.opsOf('project.join').map((o) => o.body.requestKey)).toContain(key);
    // a guest with nothing set up still reaches its host. Package Z2: with nothing set up the app chooses by itself, so a
    // member listens on this PC's own addresses at its automatic port, for its host to tell it where the host moved (its
    // gate admits only its hosts); inside a test run the router is never asked
    const first = f.world.opsOf('net.configure')[0]!.body;
    expect(first).toMatchObject({ relays: [], members: true });
    expect(first.lan!.listen).toEqual([expect.stringMatching(/^\/ip4\/192\.168\.1\.20\/tcp\/[2-5]\d{4}$/)]);
    expect(first.map).toBeUndefined();
    await until(async () => { const p = (await call(f.app, 'GET', `/api/collab/projects/${inv.payload.projectId}`)).json; return p.state === 'connected' && p.members === 2; }, 3000, 'connected, as the status says');
    const view = (await call(f.app, 'GET', `/api/collab/projects/${inv.payload.projectId}`)).json;
    expect(view).toMatchObject({ role: 'replica', memberRole: 'reviewer', name: 'Field notes', localProjectId: local.id, hostDeviceId: inv.hostDeviceId, members: 2, connectedDevices: 1, connection: 'direct', stateLabel: 'Connected' });
    // the same request again answers the first result and makes no second local project
    const again = await f.act('POST', '/api/collab/join', { text: inv.text, destination: { kind: 'new', name: 'Field notes', folder }, requestKey: key });
    expect(again.json.localProjectId).toBe(local.id);
    expect(f.ctx.store.state.projects.filter((p) => p.name === 'Field notes')).toHaveLength(1);
    // another local project is not attached to a project already attached
    const other = await f.local('Other');
    expect((await f.act('POST', '/api/collab/join', { text: inv.text, destination: { kind: 'attach', localProjectId: other.id }, requestKey: rk() })).json.code).toBe('ALREADY_ATTACHED');

    const left = await f.act('POST', `/api/collab/projects/${inv.payload.projectId}/leave`, {});
    expect(left.json).toEqual({ projectId: inv.payload.projectId, left: true, otherMembers: 0, note: null });
    await until(() => f.world.opsOf('identity.forget').length === 1, 2000, 'the engine dropped the key with nothing open');
    expect((await call(f.app, 'GET', `/api/collab/projects/${inv.payload.projectId}`)).json).toMatchObject({ open: false, active: false, connectedDevices: 0 });

    expect((await f.act('POST', `/api/collab/projects/${inv.payload.projectId}/forget`, { confirm: `sp_${'f'.repeat(32)}` })).json.code).toBe('CONFIRM_REQUIRED');
    const forgotten = await f.act('POST', `/api/collab/projects/${inv.payload.projectId}/forget`, { confirm: inv.payload.projectId });
    expect(forgotten.json).toEqual({ projectId: inv.payload.projectId, forgotten: true, localProjectId: local.id, deferred: false, note: null });
    expect((await call(f.app, 'GET', `/api/collab/projects/${inv.payload.projectId}`)).status).toBe(404);
    // the local project and its folder stay
    expect(f.ctx.store.state.projects.some((p) => p.id === local.id)).toBe(true);
    expect(fs.existsSync(folder)).toBe(true);
  });

  it('refuses to join a project this PC hosts, and to forget a hosted project that has other members', async () => {
    const f = await fixture();
    await f.identity();
    const local = await f.local();
    const shared = (await f.act('POST', '/api/collab/projects', { localProjectId: local.id, requestKey: rk() })).json;
    const own = invitationFor({ projectId: shared.projectId });
    expect((await f.act('POST', '/api/collab/join', { text: own.text, destination: { kind: 'attach', localProjectId: local.id }, requestKey: rk() })).json.code).toBe('OWN_PROJECT');
    f.world.projects.get(shared.projectId)!.members = 2;
    const r = await f.act('POST', `/api/collab/projects/${shared.projectId}/forget`, { confirm: shared.projectId });
    expect([r.status, r.json.code]).toEqual([409, 'HAS_MEMBERS']);
    expect(f.world.projects.has(shared.projectId)).toBe(true);
  });
});

describe('the engine restarting, stopping, and asking for the person', () => {
  it('a restart where the ask for the identity is lost: a held project that is not open still gets the identity, and hosts again', async () => {
    const f = await fixture();
    await f.identity();
    const local = await f.local();
    const shared = (await f.act('POST', '/api/collab/projects', { localProjectId: local.id, requestKey: rk() })).json;
    await until(async () => (await call(f.app, 'GET', `/api/collab/projects/${shared.projectId}`)).json.state === 'hosting', 2000, 'hosting');
    const firstRun = f.world.run;
    // before: nothing handed the identity over unless the engine's one ask arrived, so after an app restart a host
    // listened for nobody until the person did something (the installed app, 2026-11-23)
    f.world.silentStart = true;
    f.world.crash();
    await until(() => f.world.run === firstRun + 1 && f.service.status().state === 'ready', 5000, 'the engine started again');
    await until(() => f.world.ops.some((o) => o.op === 'identity.provide' && o.run === firstRun + 1), 3000, 'the identity handed to the new engine without being asked');
    await until(async () => { const p = (await call(f.app, 'GET', `/api/collab/projects/${shared.projectId}`)).json; return p.open === true && p.state === 'hosting'; }, 3000, 'the project hosts again');
  });

  it('the engine crashes mid-session: it is configured again, gets the identity when it asks, and the view recovers', async () => {
    const f = await fixture();
    await f.identity();
    const local = await f.local();
    const shared = (await f.act('POST', '/api/collab/projects', { localProjectId: local.id, requestKey: rk() })).json;
    const made = await f.act('POST', `/api/collab/projects/${shared.projectId}/invitations`, { role: 'viewer', route: lanRoute, requestKey: rk() });
    const at = String(made.json.reachableAt[0]).replace(/\/p2p\/[^/]+$/, '');
    await until(async () => (await call(f.app, 'GET', `/api/collab/projects/${shared.projectId}`)).json.state === 'hosting', 2000, 'hosting');
    const firstRun = f.world.run;
    f.world.crash();
    await until(() => f.world.run === firstRun + 1 && f.service.status().state === 'ready', 5000, 'the engine started again');
    await until(() => f.world.ops.some((o) => o.op === 'identity.provide' && o.run === firstRun + 1), 3000, 'the identity handed to the new engine');
    // the new engine was told how it may be reached again (an invitation is open), before or around the hand-over
    // (the invitation's own listen address, port included, so the guest holding its text still reaches this PC)
    expect(f.world.ops.some((o) => o.op === 'net.configure' && o.run === firstRun + 1 && (o.body.lan as { listen: string[] } | null)?.listen[0] === at)).toBe(true);
    await until(async () => { const p = (await call(f.app, 'GET', `/api/collab/projects/${shared.projectId}`)).json; return p.open === true && p.state === 'hosting'; }, 3000, 'the view recovered');
    expect(f.world.ops.some((o) => o.op === 'project.list' && o.run === firstRun + 1)).toBe(true);
    // the reopened project's status is read again from the new engine (the event that said it reopened is only a hint)
    await until(() => f.world.ops.some((o) => o.op === 'project.status' && o.run === firstRun + 1), 3000, 'the status read from the new engine');
  });

  it('the service\'s stop asks the engine to close each open project before the engine stops', async () => {
    const f = await fixture();
    await f.identity();
    const local = await f.local();
    const shared = (await f.act('POST', '/api/collab/projects', { localProjectId: local.id, requestKey: rk() })).json;
    await f.service.stop();
    const ops = f.world.ops.map((o) => o.op);
    const closed = ops.indexOf('project.close'), stopped = ops.indexOf('stop');
    expect(f.world.opsOf('project.close').map((o) => o.body.projectId)).toEqual([shared.projectId]);
    expect(closed).toBeGreaterThan(-1);
    expect(stopped).toBeGreaterThan(closed);
    expect(f.service.status().state).toBe('stopped');
  });

  it('a host\'s floor is shown as the project\'s state with the number; an unverified one notifies nobody; with notifications off nothing breaks', async () => {
    const f = await fixture();
    await f.identity();
    const local = await f.local('Archive');
    const shared = (await f.act('POST', '/api/collab/projects', { localProjectId: local.id, requestKey: rk() })).json;
    const statement = { body: 'AAAA', signature: 'A'.repeat(86) };
    f.world.emit({ event: 'floor-too-low', projectId: shared.projectId, personId: `pid1_${'A'.repeat(43)}`, deviceId: createDeviceKey(cryptoRandom).deviceId, floor: 42, statement } as never);
    await until(async () => (await call(f.app, 'GET', `/api/collab/projects/${shared.projectId}`)).json.floor !== null, 2000, 'the floor in the view');
    const p = (await call(f.app, 'GET', `/api/collab/projects/${shared.projectId}`)).json;
    // a statement that is not the person's own signature is shown unverified, with why; nothing was changed
    expect(p).toMatchObject({ needsYou: 'floor-too-low', floor: { floor: 42, verified: false, statement, confirm: null } });
    expect(typeof p.floor.problem).toBe('string');
    // the identity service's third fix pass: a floor that is not the person's own signature needs no raise from here, so
    // no notification says the person is needed (projects/__tests__/floor-notice.test.ts covers a verified one)
    expect(f.ctx.notifications!.pending().items.map((n) => n.title)).not.toContain('“Archive” needs you');
    f.ctx.notifications = undefined;
    f.world.emit({ event: 'sync-state', projectId: shared.projectId, role: 'host', state: 'access-removed', joined: true, code: 'removed' } as never);
    await sleep(60);
    expect((await call(f.app, 'GET', `/api/collab/projects/${shared.projectId}`)).status).toBe(200);
  });
});

describe('the relay grant', () => {
  it('is kept as a secret: set and cleared by its route, shown only as set or not set, never returned, logged or written in the clear; the engine gets it only to present it', async () => {
    const out = captureConsole();
    const f = await fixture();
    await f.identity();
    const local = await f.local();
    const shared = (await f.act('POST', '/api/collab/projects', { localProjectId: local.id, requestKey: rk() })).json;
    const GRANT = 'grant.v1.this-is-the-relay-service-grant-0123456789';
    const relayId = createDeviceKey(cryptoRandom).deviceId;
    const answers: string[] = [];
    const keep = <T extends { status: number; json: unknown }>(r: T): T => { answers.push(JSON.stringify(r.json)); return r; };

    // a relay invitation needs the relay, the service and the grant
    expect(keep(await f.act('POST', `/api/collab/projects/${shared.projectId}/invitations`, { role: 'viewer', route: { kind: 'relay' }, requestKey: rk() })).json.code).toBe('RELAY_NOT_SET_UP');
    expect(keep(await f.act('POST', '/api/collab/connection', { lan: { enabled: false, addresses: [], port: 0 }, nearby: false, relayOnly: true, relays: [`/dns4/relay.example/tcp/443/wss/p2p/${relayId}`], rendezvous: 'https://relay.example' })).status).toBe(200);
    expect(keep(await f.act('POST', `/api/collab/projects/${shared.projectId}/invitations`, { role: 'viewer', route: { kind: 'relay' }, requestKey: rk() })).json.code).toBe('RELAY_NOT_SET_UP');
    expect(keep(await f.act('POST', '/api/collab/connection/grant', { grant: GRANT })).json).toEqual({ grant: 'set' });
    expect(keep(await call(f.app, 'GET', '/api/collab/connection')).json).toMatchObject({ grant: 'set', grantNote: null });
    const invited = keep(await f.act('POST', `/api/collab/projects/${shared.projectId}/invitations`, { role: 'viewer', route: { kind: 'relay' }, requestKey: rk() }));
    expect(invited.status).toBe(200);
    expect(invited.json).toMatchObject({ route: 'relay', rendezvous: true });
    // the engine is the one place it goes, and only once a project needs the relay
    const told = f.world.opsOf('net.configure').filter((o) => o.body.grant === GRANT);
    expect(told.length).toBeGreaterThan(0);
    expect(told[0]!.body).toMatchObject({ relayOnly: true, lan: null, rendezvous: 'https://relay.example/' });
    keep(await call(f.app, 'GET', '/api/collab/diagnostics'));
    keep(await call(f.app, 'GET', '/api/collab/projects'));
    const grantFile = fs.readFileSync(path.join(f.config.dataDir, GRANT_FILE), 'utf8');
    for (const t of [...answers, ...out, ...f.logs, grantFile, fs.readFileSync(path.join(f.config.dataDir, CONNECTION_FILE), 'utf8'), fs.readFileSync(path.join(f.config.dataDir, SIDE_TABLE_FILE), 'utf8')]) expect(t).not.toContain(GRANT);
    expect(keep(await f.act('POST', '/api/collab/connection/grant', { grant: null })).json).toEqual({ grant: 'not set' });
    expect(fs.existsSync(path.join(f.config.dataDir, GRANT_FILE))).toBe(false);
    expect((await call(f.app, 'GET', '/api/collab/connection')).json.grant).toBe('not set');
    expect((await f.act('POST', '/api/collab/connection/grant', { grant: 'has a space in it' })).status).toBe(400);
  });
});
