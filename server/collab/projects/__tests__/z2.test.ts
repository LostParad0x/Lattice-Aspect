import { describe, expect, it } from 'vitest';
import type { CollabReachView } from '../../../../shared/collab/ipc.js';
import { compactCode, compactLink, packInvitation, packInviteCode, packReconnect } from '../compact.js';
import { fixture, invitationFor, rk, until } from './standin.js';

/**
 * Package Z2 at the service: sharing and joining with nothing set up. The stand-in engine (no process, no network) stands
 * for the binding, so what is checked is what the service tells it and answers the page: the automatic configuration
 * (this PC's own addresses, members listening for their host, the router asked unless switched off, never inside a test
 * run unless the test says so for the stand-in), the invitation as a link and a typed code, joining by either, a typo
 * and a reconnect link said as what they are, and how the engine's word on the router reaches Connection.
 */

const T = 30_000;
const reach = (over: Partial<CollabReachView>): CollabReachView => ({ state: 'mapped', protocol: 'pcp', external: '/ip4/203.0.113.7/tcp/41000', reason: null, routerAddress: null, ipv6: [], firewall: 'prompt', addresses: [], ...over });

async function shared(f: Awaited<ReturnType<typeof fixture>>) {
  await f.identity();
  const local = await f.local();
  const share = await f.act('POST', '/api/collab/projects', { localProjectId: local.id, requestKey: rk() });
  expect(share.status).toBe(200);
  return share.json.projectId as string;
}

describe('connecting with no setup', () => {
  it('an automatic invitation: this PC\'s own addresses, members listening, the router asked; a link and a typed code', async () => {
    const f = await fixture({ routerMapping: true });
    const projectId = await shared(f);
    const r = await f.act('POST', `/api/collab/projects/${projectId}/invitations`, { role: 'contributor', route: { kind: 'auto' }, requestKey: rk() });
    expect(r.status).toBe(200);
    const configured = f.world.opsOf('net.configure').map((o) => o.body).find((b) => b.lan);
    expect(configured).toMatchObject({ members: true, map: true, relays: [], rendezvous: null, grant: null });
    expect((configured!.lan as { listen: string[] }).listen).toEqual([expect.stringMatching(/^\/ip4\/192\.168\.1\.20\/tcp\/[2-5]\d{4}$/)]);
    expect(r.json.route).toBe('auto');
    expect(r.json.link).toMatch(/^lattice-aspect:\/\/join\/lsi4\.[A-Za-z0-9_-]+$/);
    // package Z3: the engine is asked for a short invite code, and it is answered as it is (seven groups of four)
    expect(f.world.opsOf('project.invite').at(-1)!.body.inviteCode).toBe(true);
    expect(r.json.inviteCode).toMatch(/^([0-9A-HJKMNP-TV-Z]{4}-){6}[0-9A-HJKMNP-TV-Z]{4}$/);
    expect(r.json.inviteCodeLocal).toBeNull();
    expect(r.json.reach).toMatchObject({ automatic: true, mapping: true });
    // the same port on every start for this device: a second invitation names it again
    const again = await f.act('POST', `/api/collab/projects/${projectId}/invitations`, { role: 'viewer', route: { kind: 'auto' }, requestKey: rk() });
    expect(again.json.reachableAt[0].split('/p2p/')[0]).toBe(r.json.reachableAt[0].split('/p2p/')[0]);
  }, T);

  it('package Z3: joins by the short code (the engine reads it from the host); an unknown code is one answer, never faster than 1.5 s', async () => {
    const f = await fixture();
    const projectId = await shared(f);
    const made = await f.act('POST', `/api/collab/projects/${projectId}/invitations`, { role: 'contributor', route: { kind: 'auto' }, requestKey: rk() });
    const code = made.json.inviteCode as string;
    const preview = await f.act('POST', '/api/collab/join/preview', { text: code.toLowerCase() });
    expect(preview.status).toBe(200);
    expect(preview.json).toMatchObject({ projectId, code: made.json.code });
    const fetches = f.world.opsOf('invitation.fetch').length;
    expect(fetches).toBe(1);
    // the join after the preview does not read the code again
    const joined = await f.act('POST', '/api/collab/join', { text: code, destination: { kind: 'new', name: 'Copy', folder: `${f.root}/copy` }, requestKey: rk() });
    expect(joined.status === 200 || joined.json?.code === 'OWN_PROJECT').toBe(true);
    expect(f.world.opsOf('invitation.fetch').length).toBe(fetches);
    // a code that leads nowhere: the engine's one refusal, the same words, and at least 1.5 s
    const unknown = packInviteCode([{ ip: '192.168.1.20', port: 45556 }], new Uint8Array(10).fill(5))!;
    const started = Date.now();
    const r = await f.act('POST', '/api/collab/join/preview', { text: unknown });
    expect([r.status, r.json.code]).toEqual([400, 'INVITATION_UNKNOWN']);
    expect(Date.now() - started).toBeGreaterThanOrEqual(1_450);
  }, T);

  it('inside a test run the router is never asked unless the test says so, and the person can switch it off', async () => {
    const f = await fixture();
    const projectId = await shared(f);
    await f.act('POST', `/api/collab/projects/${projectId}/invitations`, { role: 'contributor', route: { kind: 'auto' }, requestKey: rk() });
    expect(f.world.opsOf('net.configure').every((o) => o.body.map === undefined)).toBe(true);
    const g = await fixture({ routerMapping: true });
    const pid = await shared(g);
    const off = await g.act('POST', '/api/collab/connection', { lan: { enabled: false, addresses: [], port: 0 }, nearby: false, relayOnly: false, relays: [], rendezvous: null, routerMapping: false });
    expect(off.status).toBe(200);
    expect(off.json.reach).toMatchObject({ automatic: true, mapping: false });
    await g.act('POST', `/api/collab/projects/${pid}/invitations`, { role: 'contributor', route: { kind: 'auto' }, requestKey: rk() });
    const last = g.world.opsOf('net.configure').map((o) => o.body).filter((b) => b.lan).at(-1)!;
    expect(last.members).toBe(true);
    expect(last.map).toBeUndefined();
  }, T);

  it('joins by the link and by the typed code; a typo is a typo; a reconnect link is said as one', async () => {
    const f = await fixture();
    await f.identity();
    for (const form of ['link', 'code'] as const) {
      const inv = invitationFor({ label: 'Field notes', addrs: undefined });
      const packed = packInvitation(inv.payload)!;
      const text = form === 'link' ? compactLink(packed) : compactCode(packed).toLowerCase();
      const preview = await f.act('POST', '/api/collab/join/preview', { text });
      expect([form, preview.status]).toEqual([form, 200]);
      expect(preview.json).toMatchObject({ projectId: inv.payload.projectId, name: 'Field notes', code: inv.payload.code, hostDeviceId: inv.hostDeviceId });
      const folder = `${f.root}/joined-${form}`;
      const joined = await f.act('POST', '/api/collab/join', { text, destination: { kind: 'new', name: `Field notes ${form}`, folder }, requestKey: rk() });
      expect([form, joined.status]).toEqual([form, 200]);
      // the engine got the long text with the same comparison code the inviter reads out
      const sent = f.world.opsOf('project.join').at(-1)!.body.text as string;
      expect(sent.startsWith('lsi3.')).toBe(true);
      await until(async () => (await f.act('GET', `/api/collab/projects/${inv.payload.projectId}`)).json?.state === 'connected', 3000, `${form}: connected`);
    }
    const inv = invitationFor();
    const code = compactCode(packInvitation(inv.payload)!);
    const typo = await f.act('POST', '/api/collab/join/preview', { text: code.slice(0, 20) + (code[20] === 'A' ? 'B' : 'A') + code.slice(21) });
    expect([typo.status, typo.json.code]).toEqual([400, 'INVITATION_TYPO']);
    expect(typo.json.error).not.toContain(code.slice(0, 12));
    const back = compactLink(packReconnect(inv.payload.projectId, inv.hostDeviceId, ['/ip4/198.51.100.9/tcp/42000'])!);
    const asked = await f.act('POST', '/api/collab/join/preview', { text: back });
    expect([asked.status, asked.json.code, asked.json.projectId]).toEqual([409, 'RECONNECT_LINK', inv.payload.projectId]);
    // not a member of that project here: the reconnect is refused, and nothing is asked of the engine
    const before = f.world.opsOf('project.retry').length;
    const refused = await f.act('POST', '/api/collab/join/reconnect', { text: back });
    expect([refused.status, refused.json.code]).toEqual([404, 'NOT_FOUND']);
    expect(f.world.opsOf('project.retry').length).toBe(before);
  }, T);

  it('a member uses its host\'s reconnect link: the engine tries the host at the addresses it names', async () => {
    const f = await fixture();
    await f.identity();
    const inv = invitationFor({ label: 'Plan' });
    const joined = await f.act('POST', '/api/collab/join', { text: compactLink(packInvitation(inv.payload)!), destination: { kind: 'new', name: 'Plan', folder: `${f.root}/plan` }, requestKey: rk() });
    expect(joined.status).toBe(200);
    const link = compactLink(packReconnect(inv.payload.projectId, inv.hostDeviceId, ['/ip4/198.51.100.9/tcp/42000'])!);
    const r = await f.act('POST', '/api/collab/join/reconnect', { text: link });
    expect(r.status).toBe(200);
    expect(f.world.opsOf('project.retry').at(-1)!.body).toEqual({ projectId: inv.payload.projectId, addrs: [`/ip4/198.51.100.9/tcp/42000/p2p/${inv.hostDeviceId}`] });
  }, T);

  it('the engine\'s word on the router reaches Connection while a project needs the network; a host\'s reconnect link', async () => {
    const f = await fixture({ routerMapping: true });
    const projectId = await shared(f);
    await f.act('POST', `/api/collab/projects/${projectId}/invitations`, { role: 'contributor', route: { kind: 'auto' }, requestKey: rk() });
    f.world.emit({ event: 'reach-state', reach: reach({ state: 'unavailable', protocol: null, external: null, reason: 'shared-address', routerAddress: '100.64.0.9' }) });
    await until(async () => (await f.act('GET', '/api/collab/connection')).json.reach.reason === 'shared-address', 3000, 'the reach in Connection');
    const c = (await f.act('GET', '/api/collab/connection')).json;
    expect(c.reach).toMatchObject({ automatic: true, mapping: true, state: 'unavailable', reason: 'shared-address', routerAddress: '100.64.0.9', firewall: 'prompt', sameNetwork: 1 });
    // the reconnect link names where the engine says it is reached
    const peer = (await f.act('GET', '/api/collab/diagnostics')).json.network.peerId as string;
    f.world.overrides.set('net.status', () => ({ ok: true, mode: 'lan', reason: 'lan', identity: true, peerId: peer, listen: [], relays: [], peers: [], nearby: false, counters: { strikes: 0, dropped: 0, bans: 0, eventsDropped: 0 }, configured: { lan: true, relayOnly: false, relays: 0, rendezvous: false, grant: false }, reach: reach({ addresses: [`/ip4/203.0.113.7/tcp/41000/p2p/${peer}`, `/ip4/192.168.1.20/tcp/41000/p2p/${peer}`] }) }));
    const link = await f.act('GET', `/api/collab/projects/${projectId}/reconnect-link`);
    expect(link.status).toBe(200);
    expect(link.json.link).toMatch(/^lattice-aspect:\/\/join\/lsi4\./);
    expect(link.json.addresses).toBe(2);
  }, T);

  it('a listen that failed is tried again: the next port is sent (2026-11-23: a host listened on nothing for good after a restart)', async () => {
    const f = await fixture({ reconcileMs: 50 });
    const projectId = await shared(f);
    await f.act('POST', `/api/collab/projects/${projectId}/invitations`, { role: 'contributor', route: { kind: 'auto' }, requestKey: rk() });
    const listens = () => f.world.opsOf('net.configure').map((o) => o.body).filter((b) => b.lan).map((b) => (b.lan as { listen: string[] }).listen[0]!);
    const first = listens().at(-1)!;
    f.world.emit({ event: 'net-state', mode: 'off', reason: 'listen-failed', listen: [] });
    await until(() => listens().at(-1) !== first, 3000, 'the configuration sent again with the next port');
    const port = (a: string) => Number(a.split('/tcp/')[1]);
    expect(listens().at(-1)!.split('/tcp/')[0]).toBe(first.split('/tcp/')[0]);
    expect(port(listens().at(-1)!)).not.toBe(port(first));
  }, T);

  it('a host\'s reconnect link while nothing listens asks the engine to listen again before refusing', async () => {
    const f = await fixture();
    const projectId = await shared(f);
    await f.act('POST', `/api/collab/projects/${projectId}/invitations`, { role: 'contributor', route: { kind: 'auto' }, requestKey: rk() });
    const peer = (await f.act('GET', '/api/collab/diagnostics')).json.network.peerId as string;
    const before = f.world.opsOf('net.configure').length;
    // the engine reports nothing reachable until the configuration is sent to it again (its listen had failed)
    f.world.overrides.set('net.status', () => ({ ok: true, mode: 'lan', reason: 'lan', identity: true, peerId: peer, listen: [], relays: [], peers: [], nearby: false, counters: { strikes: 0, dropped: 0, bans: 0, eventsDropped: 0 }, configured: { lan: true, relayOnly: false, relays: 0, rendezvous: false, grant: false }, reach: reach({ addresses: f.world.opsOf('net.configure').length > before ? [`/ip4/192.168.1.20/tcp/41000/p2p/${peer}`] : [] }) }));
    const link = await f.act('GET', `/api/collab/projects/${projectId}/reconnect-link`);
    expect(link.status).toBe(200);
    expect(link.json.addresses).toBe(1);
    expect(f.world.opsOf('net.configure').length).toBeGreaterThan(before);
  }, T);
});
