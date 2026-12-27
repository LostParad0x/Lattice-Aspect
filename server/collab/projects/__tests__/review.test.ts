import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { call } from '../../../__tests__/helpers.js';
import { createDeviceKey, cryptoRandom } from '../../core/identity.js';
import { CONNECTION_FILE, SIDE_TABLE_FILE } from '../store.js';
import { COLLAB_DEV_LOOPBACK_ENV } from '../ports.js';
import { fixture, invitationFor, rk, sleep, until } from './standin.js';
import type * as InvitationModule from '../../session/invitation.js';
import type * as StoreModule from '../../../store.js';

/**
 * The first review of the service routes (package 2E), items A to H, against the stand-in engine (the supervisor's test
 * seam). Each case was written to fail against the code before its fix (docs/collab/progress/2E.md, "Follow-on").
 *
 * Two modules are wrapped, not replaced: package 2C's invitation reader, to count whether the service still calls the
 * synchronous parser (item D), and the app's whole-file writer, to make one write fail as Windows makes it fail (item G).
 *
 * Caps: no process (the stand-in engine is in memory), no network; temporary data folders only; every service stopped
 * after each test (standin.ts); each test has its own time limit.
 */

const counts = vi.hoisted(() => ({ parse: 0, failWrites: false }));
vi.mock('../../session/invitation.js', async (importOriginal) => {
  const real = await importOriginal<typeof InvitationModule>();
  return { ...real, parseInvitationText: (...a: Parameters<typeof real.parseInvitationText>) => { counts.parse += 1; return real.parseInvitationText(...a); } };
});
vi.mock('../../../store.js', async (importOriginal) => {
  const real = await importOriginal<typeof StoreModule>();
  return {
    ...real,
    writeJsonAtomic: (file: string, value: unknown) => {
      if (counts.failWrites && file.includes(path.join('collab', 'service'))) {
        throw Object.assign(new Error('EPERM: operation not permitted, rename \'C:\\Users\\someone\\secret-folder\\projects.json.tmp\''), { code: 'EPERM', errno: -4048, syscall: 'rename', path: 'C:\\Users\\someone\\secret-folder\\projects.json.tmp' });
      }
      return real.writeJsonAtomic(file, value as never);
    },
  };
});

afterEach(() => { counts.failWrites = false; vi.unstubAllEnvs(); vi.restoreAllMocks(); });

const T = 20_000;
const lan = (addresses: string[]) => ({ kind: 'lan', addresses }) as const;
const lastConfigure = (f: Awaited<ReturnType<typeof fixture>>) => f.world.opsOf('net.configure').at(-1)?.body as { lan: { listen: string[] } | null; relays: string[]; grant: string | null } | undefined;
const QUIET = { lan: null, relays: [], relayOnly: false, rendezvous: null, grant: null };
const listeningWanted = async (f: Awaited<ReturnType<typeof fixture>>) => (await call(f.app, 'GET', '/api/collab/diagnostics')).json.connection.listeningWanted;

async function shared(f: Awaited<ReturnType<typeof fixture>>) {
  await f.identity();
  const local = await f.local();
  const r = await f.act('POST', '/api/collab/projects', { localProjectId: local.id, requestKey: rk() });
  expect(r.status).toBe(200);
  return { local, projectId: r.json.projectId as string };
}

describe('A: a failed invite, open, retry or join never leaves the engine listening', () => {
  it('a relay invitation the engine refuses: the configuration goes back to quiet before the answer', async () => {
    const f = await fixture();
    const { projectId } = await shared(f);
    const relayId = createDeviceKey(cryptoRandom).deviceId;
    expect((await f.act('POST', '/api/collab/connection', { lan: { enabled: false, addresses: [], port: 0 }, nearby: false, relayOnly: true, relays: [`/dns4/relay.example/tcp/443/wss/p2p/${relayId}`], rendezvous: 'https://relay.example' })).status).toBe(200);
    expect((await f.act('POST', '/api/collab/connection/grant', { grant: 'grant-value-for-tests' })).status).toBe(200);
    f.world.overrides.set('project.invite', () => ({ ok: false, code: 'rendezvous', message: 'The relay service refused the record.' }));
    const r = await f.act('POST', `/api/collab/projects/${projectId}/invitations`, { role: 'viewer', route: { kind: 'relay' }, requestKey: rk() });
    expect([r.status, r.json.code]).toEqual([409, 'RELAY_NOT_SET_UP']);
    // the engine was told to reach the relay with the grant for the attempt, then told nothing is needed: at once
    expect(f.world.opsOf('net.configure').some((o) => (o.body as { grant: string | null }).grant)).toBe(true);
    expect(lastConfigure(f)).toEqual(QUIET);
    expect(await listeningWanted(f)).toBe(false);
  }, T);

  it('share, leave, then an open that times out: quiet again before the 504', async () => {
    const f = await fixture({ deadlines: { 'project.open': 60 } });
    const { projectId } = await shared(f);
    expect((await f.act('POST', `/api/collab/projects/${projectId}/leave`, {})).status).toBe(200);
    f.world.delays.set('project.open', 250);
    const r = await f.act('POST', `/api/collab/projects/${projectId}/open`, {});
    expect([r.status, r.json.code]).toEqual([504, 'ENGINE_TIMEOUT']);
    // the open asked for the network (a loopback listener to dial), and the failure took it back
    expect(f.world.opsOf('net.configure').some((o) => (o.body as { lan: unknown }).lan !== null)).toBe(true);
    expect(lastConfigure(f)).toEqual(QUIET);
  }, T);

  it('a table of failure points: each leaves the last configuration matching what is needed (nothing)', async () => {
    const f = await fixture();
    const { projectId } = await shared(f);
    // a joined project waiting for its person (wrong peer): it neither listens nor dials
    const waiting = `sp_${'7'.repeat(32)}`;
    f.world.projects.set(waiting, { projectId: waiting, role: 'replica', label: 'Waiting', active: true, open: true, state: 'wrong-peer', members: 0, peers: [], pending: 0, ended: null });
    f.world.emit({ event: 'sync-state', projectId: waiting, role: 'replica', state: 'wrong-peer', joined: true, code: null } as never);
    await until(async () => (await call(f.app, 'GET', `/api/collab/projects/${waiting}`)).json.state === 'wrong-peer', 3000, 'the waiting project in the view');
    const cases: Array<[string, string, () => Promise<{ status: number }>]> = [
      ['invite (no route)', 'project.invite', () => f.act('POST', `/api/collab/projects/${projectId}/invitations`, { role: 'viewer', route: lan(['192.168.1.20']), requestKey: rk() })],
      ['open (refused)', 'project.open', () => f.act('POST', `/api/collab/projects/${projectId}/open`, {})],
      ['retry (refused)', 'project.retry', () => f.act('POST', `/api/collab/projects/${waiting}/retry`, {})],
      ['join (expired)', 'project.join', () => f.act('POST', '/api/collab/join', { text: invitationFor().text, destination: { kind: 'new', name: 'Other', folder: path.join(f.root, `other-${rk()}`) }, requestKey: rk() })],
    ];
    for (const [what, op, run] of cases) {
      f.world.overrides.set(op, () => ({ ok: false, code: op === 'project.invite' ? 'no-route' : op === 'project.join' ? 'invitation-expired' : 'failed', message: 'Refused for the test.' }));
      const before = f.world.opsOf('net.configure').length;
      const r = await run();
      f.world.overrides.delete(op);
      expect([what, r.status >= 400]).toEqual([what, true]);
      // the attempt asked for the network, and the configuration followed it back down before the answer
      expect([what, f.world.opsOf('net.configure').length > before]).toEqual([what, true]);
      expect([what, lastConfigure(f)]).toEqual([what, QUIET]);
      expect([what, await listeningWanted(f)]).toEqual([what, false]);
    }
    // a refused LAN invitation wrote nothing to the saved settings either (item E)
    expect(fs.existsSync(path.join(f.config.dataDir, CONNECTION_FILE))).toBe(false);
  }, T);

  it('reconciliation: a configuration left wrong by any path is put right after the next engine event, and by the timer', async () => {
    const f = await fixture({ reconcileMs: 60 });
    const { projectId } = await shared(f);
    // a path that raises the need, configures, and lowers it without configuring again (what the old routes did)
    const s = f.service as unknown as { inviting: Set<string>; pendingListen: Map<string, string[]>; serial: (fn: () => Promise<void>) => Promise<void>; configure: () => Promise<void> };
    const leaveWrong = async () => { s.inviting.add(projectId); s.pendingListen.set(projectId, ['192.168.1.20']); await s.serial(() => s.configure()); s.inviting.delete(projectId); s.pendingListen.delete(projectId); };
    await leaveWrong();
    expect(lastConfigure(f)?.lan).not.toBeNull();
    await until(() => JSON.stringify(lastConfigure(f)) === JSON.stringify(QUIET), 2000, 'the timer put it right');
    // and after an engine event, with the timer far away
    const g = await fixture({ reconcileMs: 600_000 });
    const second = await shared(g);
    const s2 = g.service as unknown as typeof s;
    s2.inviting.add(second.projectId); s2.pendingListen.set(second.projectId, ['192.168.1.20']);
    await s2.serial(() => s2.configure());
    s2.inviting.delete(second.projectId); s2.pendingListen.delete(second.projectId);
    expect(lastConfigure(g)?.lan).not.toBeNull();
    g.world.emit({ event: 'relay-state', address: '/dns4/relay.example/tcp/443', state: 'idle', code: null } as never);
    await until(() => JSON.stringify(lastConfigure(g)) === JSON.stringify(QUIET), 2000, 'the event put it right');
  }, T);
});

describe('B: a failed unlock leaves the identity locked', () => {
  it('the identity status failing answers an error and the gate still reads locked', async () => {
    const f = await fixture();
    await f.identity();
    await f.service.identity.lock();
    expect((await call(f.app, 'GET', '/api/collab/projects')).json.identity).toBe('locked');
    vi.spyOn(f.service.identity, 'status').mockRejectedValue(Object.assign(new Error('The identity file is busy.'), { code: 'BUSY' }));
    const r = await f.act('POST', '/api/collab/unlock', {});
    expect(r.status).not.toBe(200);
    expect((await call(f.app, 'GET', '/api/collab/projects')).json.identity).toBe('locked');
    vi.restoreAllMocks();
    expect((await f.act('POST', '/api/collab/unlock', {})).status).toBe(200);
    expect((await call(f.app, 'GET', '/api/collab/projects')).json.identity).toBe('ready');
  }, T);
});

describe('C: an invitation\'s text and code are answered once', () => {
  it('the same request again is ALREADY_SHOWN with the id and no text, at once or later; the service keeps only the id', async () => {
    const f = await fixture();
    const { projectId } = await shared(f);
    const body = { role: 'viewer', route: lan(['192.168.1.20']), requestKey: rk() };
    // two at once: one answer holds the text; the other waits for it and gets the marker
    f.world.delays.set('project.invite', 80);
    const [a, b] = await Promise.all([f.act('POST', `/api/collab/projects/${projectId}/invitations`, body), f.act('POST', `/api/collab/projects/${projectId}/invitations`, body)]);
    f.world.delays.delete('project.invite');
    const [first, second] = a.status === 200 ? [a, b] : [b, a];
    expect(first.status).toBe(200);
    const { text, code, invitationId } = first.json;
    expect([second.status, second.json.code, second.json.invitationId]).toEqual([409, 'ALREADY_SHOWN', invitationId]);
    const later = await f.act('POST', `/api/collab/projects/${projectId}/invitations`, body);
    expect([later.status, later.json.code, later.json.invitationId]).toEqual([409, 'ALREADY_SHOWN', invitationId]);
    for (const t of [JSON.stringify(second.json), JSON.stringify(later.json)]) { expect(t).not.toContain(text); expect(t).not.toContain(code); }
    // what the service holds for that key afterwards: the id only
    const kept = JSON.stringify([...(f.service as unknown as { keyed: Map<string, unknown> }).keyed.values()]);
    expect(kept).not.toContain(text);
    expect(kept).not.toContain(code);
    expect(kept).toContain(invitationId);
    expect(f.world.opsOf('project.invite')).toHaveLength(1);
  }, T);
});

describe('D: the comparison code is derived off the service\'s thread, and its routes are rate limited', () => {
  it('a join preview and a join never call the synchronous parser; the fourth read in the window is 429', async () => {
    const f = await fixture({ rate: { max: 3, windowMs: 60_000 } });
    await f.identity();
    const before = counts.parse;
    const inv = invitationFor({ label: 'Async' });
    const preview = await f.act('POST', '/api/collab/join/preview', { text: inv.text });
    expect([preview.status, preview.json.code]).toEqual([200, inv.payload.code]);
    // the stand-in engine parses with package 2C's reader itself (it is the engine's side): only the service's count matters
    expect(counts.parse - before).toBe(0);
    expect((await f.act('POST', '/api/collab/join/preview', { text: invitationFor().text })).status).toBe(200);
    expect((await f.act('POST', '/api/collab/join/preview', { text: invitationFor().text })).status).toBe(200);
    const limited = await f.act('POST', '/api/collab/join/preview', { text: invitationFor().text });
    expect([limited.status, limited.json.code]).toEqual([429, 'LIMIT']);
    expect(counts.parse - before).toBe(0);
  }, T);
});

describe('E: an invitation\'s addresses belong to the invitation', () => {
  it('never rewrite the saved settings; a second invitation on another address keeps the first one\'s listener', async () => {
    const f = await fixture();
    const { projectId } = await shared(f);
    const one = await f.act('POST', `/api/collab/projects/${projectId}/invitations`, { role: 'viewer', route: lan(['192.168.1.20']), requestKey: rk() });
    expect(one.status).toBe(200);
    expect(fs.existsSync(path.join(f.config.dataDir, CONNECTION_FILE))).toBe(false);
    const two = await f.act('POST', `/api/collab/projects/${projectId}/invitations`, { role: 'viewer', route: lan(['127.0.0.1']), requestKey: rk() });
    expect(two.status).toBe(200);
    expect(fs.existsSync(path.join(f.config.dataDir, CONNECTION_FILE))).toBe(false);
    // both open: the engine listens where each one says (the first one's port kept), not only on the newer one's. With no
    // settings saved that port is the automatic one, the same on every start (2026-11-23), never one Windows picked
    const listen = lastConfigure(f)!.lan!.listen;
    const first = String(one.json.reachableAt[0]).replace(/\/p2p\/[^/]+$/, '');
    expect(first).toMatch(/^\/ip4\/192\.168\.1\.20\/tcp\/[2-5]\d{4}$/);
    expect(listen).toEqual(expect.arrayContaining([first]));
    expect(listen.some((a) => a.startsWith('/ip4/127.0.0.1/'))).toBe(true);
  }, T);
});

describe('F: a join the engine took is never lost, and one local project carries one shared project', () => {
  it('the join intent is in the side table before the engine is asked; a refusal removes it', async () => {
    const f = await fixture();
    await f.identity();
    const inv = invitationFor({ label: 'Intent' });
    let seen: unknown = null;
    f.world.overrides.set('project.join', () => {
      seen = JSON.parse(fs.readFileSync(path.join(f.config.dataDir, SIDE_TABLE_FILE), 'utf8')).records;
      return { ok: false, code: 'invitation-expired', message: 'Expired for the test.' };
    });
    const r = await f.act('POST', '/api/collab/join', { text: inv.text, destination: { kind: 'new', name: 'Intent', folder: path.join(f.root, 'intent') }, requestKey: rk() });
    expect(r.status).toBe(400);
    expect(seen).toEqual([expect.objectContaining({ sharedProjectId: inv.payload.projectId, intent: 'join', localProjectId: null })]);
    expect(JSON.parse(fs.readFileSync(path.join(f.config.dataDir, SIDE_TABLE_FILE), 'utf8')).records).toEqual([]);
  }, T);

  it('a project the engine holds and the table lacks is adopted at the next start, and attached through the attach route', async () => {
    const f = await fixture();
    await f.identity();
    const lost = `sp_${'5'.repeat(32)}`;
    f.world.projects.set(lost, { projectId: lost, role: 'replica', label: 'Lost and found', active: true, open: true, state: 'connected', members: 2, peers: [], pending: 0, ended: null });
    const run = f.world.run;
    f.world.crash();
    await until(() => f.world.run === run + 1 && f.service.status().state === 'ready', 5000, 'the engine started again');
    await until(async () => (await call(f.app, 'GET', '/api/collab/projects')).json.projects.some((p: { projectId: string }) => p.projectId === lost), 3000, 'the project adopted');
    const listed = (await call(f.app, 'GET', '/api/collab/projects')).json.projects.find((p: { projectId: string }) => p.projectId === lost);
    expect(listed).toMatchObject({ localProjectId: null, name: 'Lost and found', role: 'replica' });
    // attach it to a new local project in a folder (the route needs the approval token like every change)
    const folder = path.join(f.root, 'found');
    expect((await call(f.app, 'POST', `/api/collab/projects/${lost}/attach`, { destination: { kind: 'new', name: 'Found', folder } })).status).toBe(403);
    const attached = await f.act('POST', `/api/collab/projects/${lost}/attach`, { destination: { kind: 'new', name: 'Found', folder } });
    expect(attached.status).toBe(200);
    expect(attached.json).toMatchObject({ projectId: lost, localName: 'Found' });
    expect(fs.statSync(folder).isDirectory()).toBe(true);
    const again = await f.act('POST', `/api/collab/projects/${lost}/attach`, { destination: { kind: 'new', name: 'Twice', folder: path.join(f.root, 'twice') } });
    expect([again.status, again.json.code]).toEqual([409, 'ALREADY_ATTACHED']);
  }, T);

  it('a second join of a project the engine already holds finishes its local side instead of ALREADY_JOINED', async () => {
    const f = await fixture();
    await f.identity();
    const inv = invitationFor({ label: 'Second try' });
    f.world.projects.set(inv.payload.projectId, { projectId: inv.payload.projectId, role: 'replica', label: 'Second try', active: true, open: true, state: 'connected', members: 2, peers: [], pending: 0, ended: null });
    f.world.overrides.set('project.join', () => ({ ok: false, code: 'exists', message: 'This engine already holds that project.' }));
    const folder = path.join(f.root, 'second');
    const r = await f.act('POST', '/api/collab/join', { text: inv.text, destination: { kind: 'new', name: 'Second try', folder }, requestKey: rk() });
    expect(r.status).toBe(200);
    expect(r.json).toMatchObject({ projectId: inv.payload.projectId, recovered: true });
    expect(f.ctx.store.state.projects.find((p) => p.id === r.json.localProjectId)).toMatchObject({ name: 'Second try' });
  }, T);

  it('two shares of one local project with different keys at once: one shared project, the other ALREADY_SHARED', async () => {
    const f = await fixture();
    await f.identity();
    const local = await f.local();
    f.world.delays.set('project.create', 60);
    const [a, b] = await Promise.all([
      f.act('POST', '/api/collab/projects', { localProjectId: local.id, requestKey: rk() }),
      f.act('POST', '/api/collab/projects', { localProjectId: local.id, requestKey: rk() }),
    ]);
    expect([a.status, b.status].sort()).toEqual([200, 409]);
    expect([a.json.code, b.json.code]).toContain('ALREADY_SHARED');
    expect(JSON.parse(fs.readFileSync(path.join(f.config.dataDir, SIDE_TABLE_FILE), 'utf8')).records.filter((r: { localProjectId: string }) => r.localProjectId === local.id)).toHaveLength(1);
  }, T);
});

describe('G: a file Windows holds is a coded 503 with no path', () => {
  it('a side-table write failing with EPERM answers BUSY and says nothing of the path or the OS message', async () => {
    const f = await fixture();
    await f.identity();
    const local = await f.local();
    counts.failWrites = true;
    const r = await f.act('POST', '/api/collab/projects', { localProjectId: local.id, requestKey: rk() });
    expect([r.status, r.json.code]).toEqual([503, 'BUSY']);
    expect(JSON.stringify(r.json)).not.toMatch(/secret-folder|EPERM|C:\\\\/);
    counts.failWrites = false;
    // and a join whose local folder cannot be made says so without the OS message
    const parent = path.join(f.root, 'not-a-folder');
    fs.writeFileSync(parent, 'a file where a folder was expected');
    const j = await f.act('POST', '/api/collab/join', { text: invitationFor().text, destination: { kind: 'attach', localProjectId: 'proj_none' }, requestKey: rk() });
    expect(JSON.stringify(j.json)).not.toMatch(/EPERM|ENOTDIR|secret-folder/);
  }, T);
});

describe('H: the relay service and an invitation\'s host are never Lattice Aspect\'s own ports', () => {
  it('refuses a loopback relay service outside development, and the app\'s own ports always', async () => {
    const f = await fixture();
    const save = (rendezvous: string) => f.act('POST', '/api/collab/connection', { lan: { enabled: false, addresses: [], port: 0 }, nearby: false, relayOnly: false, relays: [], rendezvous });
    for (const url of [`http://127.0.0.1:${f.ctx.config.port}`, 'http://127.0.0.1:9999', 'https://localhost/', 'http://[::1]:7000']) {
      const r = await save(url);
      expect([url, r.status]).toEqual([url, 400]);
    }
    vi.stubEnv(COLLAB_DEV_LOOPBACK_ENV, '1');
    expect((await save('http://127.0.0.1:9999')).status).toBe(200);
    for (const port of [f.ctx.config.port, f.ctx.config.remotePort]) {
      const r = await save(`http://127.0.0.1:${port}`);
      expect([port, r.status, r.json.error]).toEqual([port, 400, expect.stringMatching(/Lattice Aspect's own ports/)]);
    }
    expect((await save('https://relay.example/')).status).toBe(200);
  }, T);

  it('the join preview shows each host address marked, and refuses one aimed at this PC\'s own app port', async () => {
    const f = await fixture();
    const ok = await f.act('POST', '/api/collab/join/preview', { text: invitationFor({ addrs: ['/ip4/127.0.0.1/tcp/45555', '/ip4/192.168.1.40/tcp/45555', '/ip4/203.0.113.9/tcp/45555'] }).text });
    expect(ok.status).toBe(200);
    expect(ok.json.hostAddresses.map((a: { kind: string }) => a.kind)).toEqual(['loopback', 'private', 'public']);
    const unsafe = await f.act('POST', '/api/collab/join/preview', { text: invitationFor({ addrs: [`/ip4/127.0.0.1/tcp/${f.ctx.config.port}`] }).text });
    expect([unsafe.status, unsafe.json.code]).toEqual([400, 'INVITATION_UNSAFE']);
    const ownLan = await f.act('POST', '/api/collab/join/preview', { text: invitationFor({ addrs: [`/ip4/192.168.1.20/tcp/${f.ctx.config.remotePort}`] }).text });
    expect([ownLan.status, ownLan.json.code]).toEqual([400, 'INVITATION_UNSAFE']);
    await sleep(10);
  }, T);
});
