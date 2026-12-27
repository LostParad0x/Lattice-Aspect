import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { call, ownerAct, pageCookieOf, testApp } from '../../../__tests__/helpers.js';
import { createRemoteApp } from '../../../app.js';
import { createDeviceKey, cryptoRandom } from '../../core/identity.js';
import { buildDiagnosticsExport, code, DIAGNOSTICS_EXPORT_KIND, type DiagnosticsExportInput } from '../diagnostics-export.js';
import { fixture, rk, until } from './standin.js';

/**
 * The sanitized diagnostics export (package 8A): GET /api/collab/diagnostics/export. A project is built with a distinctive
 * secret in every field the export must never carry (the identity's names, the local project's name and folder, the
 * shared project's name, the invitation's text, code, secret and id, the relay grant, relay and rendezvous addresses, this
 * PC's LAN address, peer and person ids, the project's and this device's ids, an engine message, a session's error
 * detail, a command key), and the export is searched for each. The builder is also fed hostile values directly (a code
 * that is really a path, an engine reason holding a name) to prove free text never passes through it.
 *
 * Caps: no process (the stand-in engine is in memory, standin.ts), no network; temporary data folders only.
 */

const MARK = 'zqx7SECRET';

function absent(json: string, secrets: Record<string, string>): string[] {
  const lower = json.toLowerCase();
  return Object.entries(secrets).filter(([, v]) => v && lower.includes(v.toLowerCase())).map(([k]) => k);
}

describe('the diagnostics export: nothing private leaves', () => {
  it('a hosted project with an invitation used, a member connected, errors and settings: codes, counts and versions only', async () => {
    const f = await fixture();
    // the identity, with names that must not come out
    const id = await f.act('POST', '/api/collab/identity/create', { displayName: `Person ${MARK} Name`, deviceLabel: `Device ${MARK} Label` });
    expect(id.status).toBe(200);
    const me = id.json as { personId: string; deviceId: string };
    // a local project in a folder whose path must not come out
    const folder = fs.mkdtempSync(path.join(f.root, `folder-${MARK}-`));
    const local = await f.act('POST', '/api/projects', { name: `Local ${MARK} Project`, rootPath: folder });
    expect(local.status).toBe(201);
    const shared = await f.act('POST', '/api/collab/projects', { localProjectId: local.json.id, name: `Shared ${MARK} Garden`, requestKey: rk() });
    expect(shared.status).toBe(200);
    const projectId: string = shared.json.projectId;

    // connection settings and a relay grant, every one a secret
    const relayPeer = createDeviceKey(cryptoRandom).deviceId;
    const relayAddress = `/dns4/relay-${MARK.toLowerCase()}.example.org/tcp/443/wss/p2p/${relayPeer}`;
    const rendezvous = `https://rendezvous-${MARK.toLowerCase()}.example.org`;
    const saved = await f.act('POST', '/api/collab/connection', { lan: { enabled: true, addresses: ['192.168.1.20'], port: 0 }, nearby: false, relayOnly: false, relays: [relayAddress], rendezvous });
    expect(saved.status).toBe(200);
    const grant = `lsg1.GRANT-${MARK}-0123456789abcdef`;
    expect((await f.act('POST', '/api/collab/connection/grant', { grant })).status).toBe(200);

    // an invitation (its text, code and id answered this once) that a guest uses
    const invited = await f.act('POST', `/api/collab/projects/${projectId}/invitations`, { role: 'contributor', route: { kind: 'lan', addresses: ['192.168.1.20'] }, requestKey: rk() });
    expect(invited.status).toBe(200);
    const { text, code: comparison, invitationId } = invited.json as { text: string; code: string; invitationId: string };
    const guest = createDeviceKey(cryptoRandom).deviceId, guestPerson = `pid1_${'Q'.repeat(43)}`;
    const p = f.world.projects.get(projectId)!;
    p.members = 2; p.pending = 3; p.peers = [{ deviceId: guest, personId: guestPerson, route: 'direct' }];
    const commandKey = `${me.deviceId}/cmd${'7'.repeat(20)}`;
    // the engine's view of the network names addresses and peers; a session's error carries words with a path
    f.world.overrides.set('net.status', () => ({
      ok: true, mode: 'lan', reason: 'lan', identity: true, peerId: me.deviceId, listen: ['/ip4/192.168.1.20/tcp/45556'],
      relays: [{ address: relayAddress, state: 'reserved', grant: 'accepted' }], peers: [{ peer: guest, state: 'connected', route: 'direct', projects: 1 }], nearby: false,
      counters: { strikes: 2, dropped: 0, bans: 1, eventsDropped: 0 }, configured: { lan: true, relayOnly: false, relays: 1, rendezvous: true, grant: true },
    }));
    f.world.overrides.set('project.status', (b) => (b.projectId !== projectId ? undefined : {
      ok: true, status: { projectId, role: 'host', state: 'hosting', label: `Shared ${MARK} Garden`, members: 2, peers: [{ deviceId: guest, personId: guestPerson, route: 'direct' }], pending: 3, drafts: 1, lastError: { code: 'stale-host', detail: `Detail ${MARK} C:\\Users\\someone\\${MARK}\\notes.md` } },
    }));
    f.world.emit({ event: 'invitation-state', projectId, invitationId, state: 'used' } as never);
    f.world.emit({ event: 'peer-state', projectId, deviceId: guest, personId: guestPerson, connection: 'connected', route: 'direct' } as never);
    f.world.emit({ event: 'command-state', projectId, commandKey, durability: 'queued', code: null } as never);
    f.world.emit({ event: 'collab-error', code: 'restart-failed', message: `Engine words ${MARK} at C:\\Users\\someone\\${MARK}`, projectId } as never);
    f.world.emit({ event: 'collab-error', code: 'brand-new-code', message: `Unknown ${MARK} words`, projectId: null } as never);
    await until(async () => (await call(f.app, 'GET', `/api/collab/projects/${projectId}`)).json?.members === 2, 3000, 'the project read again with its member');

    const got = await f.app.request('http://127.0.0.1:4871/api/collab/diagnostics/export', { headers: { cookie: pageCookieOf(f.ctx) } });
    expect(got.status).toBe(200);
    expect(got.headers.get('content-disposition')).toMatch(/^attachment; filename="lattice-aspect-shared-projects-diagnostics-[\d-]+\.json"$/);
    const body = await got.text();
    const doc = JSON.parse(body);

    expect(absent(body, {
      personName: `Person ${MARK} Name`, deviceLabel: `Device ${MARK} Label`, mark: MARK, localName: `Local ${MARK} Project`, folder, folderBase: path.basename(folder), dataDir: f.config.dataDir,
      sharedName: `Shared ${MARK} Garden`, invitationText: text, invitationCode: comparison, invitationCodeDigits: comparison.replace(/ /g, ''), invitationId,
      invitationSecret: f.world.invitations.at(-1)!.secret, grant, relayAddress, relayPeer, rendezvous, lanAddress: '192.168.1.20', port: '45556',
      guestDevice: guest, guestPerson, myPerson: me.personId, myDevice: me.deviceId, projectId, localProjectId: local.json.id, commandKey, users: 'C:\\\\Users',
    })).toEqual([]);

    // what it does say
    expect(doc).toMatchObject({
      kind: DIAGNOSTICS_EXPORT_KIND, format: 1,
      versions: { protocol: '1.0', ipcProtocol: 1, storeSchema: 5, dataSchema: 1, invitationFormat: 3, appBuild: expect.any(String) },
      engine: { state: 'ready', startsSinceAppStart: 1, restartsSinceAppStart: 0 },
      identity: 'ready',
      network: { mode: 'lan', reason: 'lan', listening: 1, relays: [{ state: 'reserved', grant: 'accepted' }], peers: { total: 1, direct: 1, relay: 0 }, counters: { strikes: 2, bans: 1 } },
      connection: { lan: true, lanAddresses: 1, relays: 1, rendezvous: true, grant: 'set' },
      connections: { direct: 1, relay: 0, off: 0 },
      replication: { projects: 1, open: 1, liveSessions: 1, unsentCommands: 3, drafts: 1 },
      projects: [{ ref: 'p1', role: 'host', memberRole: 'owner', state: 'hosting', members: 2, connection: 'direct', attachedToLocalProject: true, queue: { commands: 3, drafts: 1 }, durability: { queued: 1 }, invitations: { used: 1 } }],
    });
    const errors = doc.errors as Array<{ eventId: string; code: string; project: string | null; at: string }>;
    expect(errors.map((e) => [e.code, e.project])).toEqual(expect.arrayContaining([['restart-failed', 'p1'], ['brand-new-code', null], ['stale-host', 'p1']]));
    for (const e of errors) { expect(e.eventId).toMatch(/^err-\d{6}$/); expect(Number.isFinite(Date.parse(e.at))).toBe(true); }
  });

  it('the builder keeps no free text: a code that is a path, words in every message field, ids and labels all stay out', () => {
    const secret = `${MARK}-builder`;
    const device = createDeviceKey(cryptoRandom).deviceId;
    const input: DiagnosticsExportInput = {
      now: Date.parse('2026-11-22T12:00:00Z'),
      versions: { appBuild: `../${secret}/build`, collabProtocol: { major: 1, minor: 0 }, ipcProtocol: 1, storeSchema: 5, dataSchema: 1, invitationFormat: 3 },
      engine: {
        state: 'restarting', since: '2026-11-22T11:59:00.000Z', reason: `stderr: C:\\Users\\${secret}\\x`, restarts: 2, maxRestarts: 3, lastHeartbeatAt: `not a time ${secret}`,
        lastError: { code: 'NO_HEARTBEAT', message: `words ${secret}`, at: '2026-11-22T11:58:00.000Z' }, service: { protocol: 1, build: 'source' },
        engine: { protocol: 1, build: 'source', pid: 4242, node: `v26 ${secret}`, startedAt: '2026-11-22T11:00:00.000Z', services: [{ name: 'store', state: 'failed', detail: `could not open C:\\Users\\${secret}` }] },
      },
      engineStarts: 3, identity: 'ready',
      network: {
        ok: true, mode: 'lan', reason: `lan ${secret}`, identity: true, peerId: device, listen: [`/ip4/10.1.2.3/tcp/4001`], relays: [{ address: `/dns4/${secret}.example/tcp/443/wss`, state: 'reserved', grant: 'accepted' }],
        peers: [{ peer: device, state: 'connected', route: 'relay', projects: 1 }], nearby: true, counters: { strikes: 0, dropped: 0, bans: 0, eventsDropped: 0 }, configured: { lan: true, relayOnly: false, relays: 1, rendezvous: true, grant: true },
      },
      networkError: null,
      connection: { lan: { enabled: true, addresses: ['10.1.2.3'], port: 4001 }, nearby: true, relayOnly: false, relays: [`/dns4/${secret}.example/tcp/443/wss/p2p/${device}`], rendezvous: `https://${secret}.example` },
      grant: 'set', listeningWanted: true,
      projects: [{
        summary: {
          projectId: `sp_${'a'.repeat(32)}`, name: `name ${secret}`, localProjectId: `local-${secret}`, localName: `local name ${secret}`, role: 'replica', memberRole: 'contributor',
          hostDeviceId: device, thisDeviceHosts: false, state: 'connected', stateLabel: `label ${secret}`, joined: true, open: true, active: true, ended: null, endedReason: `reason ${secret}`, endedAction: null,
          members: 3, connectedDevices: 1, connection: 'relay', pending: { commands: 1, drafts: 0 }, openInvitations: 0, needsYou: null,
          lastError: { code: `C:\\Users\\${secret}`, message: `message ${secret}`, at: 1 }, updatedAt: 1,
        } as DiagnosticsExportInput['projects'][number]['summary'],
        durability: [{ durability: 'accepted' }, { durability: 'accepted' }, { durability: 'reconcile' }],
        invitations: [],
      }],
      errors: [{ eventId: 'err-000001', code: 'keys-unreadable', projectId: `sp_${'a'.repeat(32)}`, at: 5 }, { eventId: 'err-000002', code: `path ${secret}`, projectId: `sp_${'b'.repeat(32)}`, at: 6 }],
    };
    const doc = buildDiagnosticsExport(input);
    const json = JSON.stringify(doc);
    expect(json).not.toContain(secret);
    expect(json).not.toContain(device);
    expect(json).not.toContain('10.1.2.3');
    expect(json).not.toContain('sp_');
    expect(doc.versions.appBuild).toBe('other');
    expect(doc.versions.engine).toEqual({ protocol: 1, build: 'source', node: 'other' });
    expect(doc.engine).toMatchObject({ state: 'restarting', restarts: 2, startsSinceAppStart: 3, restartsSinceAppStart: 2, lastHeartbeatAt: null, lastError: { code: 'NO_HEARTBEAT' }, services: [{ name: 'store', state: 'failed' }] });
    expect(doc.network).toMatchObject({ reason: 'other', listening: 1, peers: { relay: 1 } });
    expect(doc.connection).toMatchObject({ fixedPort: true, lanAddresses: 1 });
    expect(doc.projects[0]).toMatchObject({ ref: 'p1', lastError: { code: 'other' }, durability: { accepted: 2, reconcile: 1 }, connection: 'relay' });
    expect(doc.connections).toEqual({ direct: 0, relay: 1, off: 0 });
    expect(doc.errors).toEqual([{ eventId: 'err-000001', code: 'keys-unreadable', project: 'p1', at: new Date(5).toISOString() }, { eventId: 'err-000002', code: 'other', project: 'gone', at: new Date(6).toISOString() }]);
    expect(code('a b')).toBe('other');
  });
});

describe('the diagnostics export: who may save it', () => {
  it('needs the page key, is refused through the remote door, and answers MODULE_OFF with the module off', async () => {
    const f = await fixture();
    // no page key: refused before the route
    const bare = await f.app.request('http://127.0.0.1:4871/api/collab/diagnostics/export');
    expect([401, 403]).toContain(bare.status);
    // the remote door: a paired device is refused with the PC sentence
    const HOST = 'pc.example.ts.net';
    const client = path.join(f.root, 'client-build');
    fs.mkdirSync(client, { recursive: true });
    fs.writeFileSync(path.join(client, 'index.html'), '<!doctype html><title>Lattice Aspect (stand-in build)</title>');
    const door = createRemoteApp(f.ctx, { clientDir: client });
    const served = { host: HOST, 'x-forwarded-host': HOST, 'x-forwarded-for': '100.64.0.7', 'x-forwarded-proto': 'https', 'tailscale-user-login': 'owner@example.com' };
    expect((await f.act('POST', '/api/remote/switch', { enabled: true })).status).toBe(200);
    const pair = await door.request(`https://${HOST}/api/remote/pair`, { method: 'POST', headers: { ...served, origin: `https://${HOST}`, 'content-type': 'application/json' }, body: JSON.stringify({ name: 'iPad' }) });
    const p = await pair.json() as { pairingId: string; claimSecret: string };
    expect((await f.act('POST', `/api/remote/pairings/${p.pairingId}/approve`)).status).toBe(200);
    const claim = await door.request(`https://${HOST}/api/remote/claim/${p.pairingId}`, { headers: { ...served, 'x-agentic-os-claim': p.claimSecret } });
    const cookie = claim.headers.get('set-cookie')!.split(';')[0]!;
    const viaDoor = await door.request(`https://${HOST}/api/collab/diagnostics/export`, { headers: { ...served, cookie } });
    expect(viaDoor.status).toBe(403);
    expect((await viaDoor.json()).error).toMatch(/only in Lattice Aspect on the PC/);
    // the ordinary diagnostics read stays allowed through the door
    expect((await door.request(`https://${HOST}/api/collab/diagnostics`, { headers: { ...served, cookie } })).status).toBe(200);

    const off = testApp({ modulesOff: ['collaboration'] });
    const got = await call(off.app, 'GET', '/api/collab/diagnostics/export', undefined, ownerAct(off.ctx));
    expect([got.status, got.json?.code]).toEqual([404, 'MODULE_OFF']);
  });
});
