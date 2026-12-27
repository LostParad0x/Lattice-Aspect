import net from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import { addressKind } from '../../reach/addresses.js';
import { SYNC_LIMITS } from '../../../../shared/collab/sync.js';
import { compactCode, compactLink, packInvitation, readJoinInput } from '../../projects/compact.js';
import { encodeInvitationText, invitationCode, parseInvitationText } from '../../session/invitation.js';
import { StandInRouter } from '../../reach/__tests__/standin-router.js';
import { Caps, LOOPBACK_LAN, TestEngine, declare, freePort, makeDevice, makePerson, stopAll, testRoot, waitFor } from './harness.js';

/**
 * Package Z2: the person who shares is reachable by themselves. Two real engines (in process, the real binding over the
 * engine's IPC) and a stand-in router on loopback that speaks PCP and really forwards its "external" port.
 *
 * What it proves:
 * - sharing with the router setting on asks the router for a forwarding, learns the public address from its answer, and
 *   the invitation names it first; a guest that knows only the public address (the invitation's other addresses taken
 *   out, as if it were on another network) joins through the forwarded port by the compact link, and by the typed code;
 * - the forwarding is renewed while sharing lasts and removed when sharing stops;
 * - a router whose own address is provider-shared gives `unavailable`, `shared-address`, and no public address is named;
 * - after the host's address changes, the host dials its member where it was last reached and tells it, and the member
 *   follows it there with no person involved;
 * - a stranger gets nothing: refused at the gate without an open invitation, and raw bytes are cut off.
 *
 * Caps: at most 8 libp2p nodes in the file (Caps; it makes 8) and at most 3 at once (every engine is stopped after its
 * test), one stand-in router per test (closed in afterEach), at most 1 raw
 * sockets, every engine stopped in afterEach, only 127.0.0.1 used, nearby discovery a stand-in, no PowerShell (the firewall
 * check is given its output) and no request to this PC's real router or network (the mapper is given the stand-in).
 */

const caps = new Caps(8);
const routers: StandInRouter[] = [];
afterEach(async () => {
  await stopAll();
  for (const r of routers.splice(0)) await r.close();
}, 30_000);

/** The stand-in's forwarded port is on 127.0.0.1, so for this file 127.0.0.1 counts as a public address. */
const classifyAddress = (a: string) => (a === '127.0.0.1' ? 'public' as const : addressKind(a));
const firewall = async () => 'profile=Private\nenabled=True\n';

async function router(config: Parameters<typeof StandInRouter.start>[0]): Promise<StandInRouter> {
  const r = await StandInRouter.start(config);
  routers.push(r);
  return r;
}

describe('the inviting device hosts by itself', () => {
  it('shares with a router forwarding, a guest elsewhere joins by link and by code, the forwarding is renewed and removed', { timeout: 120_000 }, async () => {
    const r = await router({ pcp: true, forward: true, external: '127.0.0.1', lifetimeCap: 4 });
    const owner = makePerson('Owner'), guest = makePerson('Guest'), guest2 = makePerson('Second');
    const a = await TestEngine.start('host', testRoot('za'), caps, { portMapper: r.deps({ leaseSeconds: 4 }), classifyAddress, firewall });
    const b = await TestEngine.start('guest', testRoot('zb'), caps, { portMapper: null });
    const c = await TestEngine.start('guest2', testRoot('zc'), caps, { portMapper: null });
    await a.ok('net.configure', { ...LOOPBACK_LAN, map: true, members: true });
    for (const e of [b, c]) await e.ok('net.configure', LOOPBACK_LAN);
    await a.provide(await makeDevice(owner));
    await b.provide(await makeDevice(guest));
    await c.provide(await makeDevice(guest2));

    const { projectId } = await a.ok('project.create', { name: 'Plan' });
    const inv = await a.ok('project.invite', { projectId, role: 'contributor', internet: false });
    const status = await a.ok('net.status', {});
    const internal = Number(/\/tcp\/(\d+)/.exec(status.listen[0]!)![1]);
    const ext = r.mapping(internal)!.externalPort;
    expect(status.reach).toMatchObject({ state: 'mapped', protocol: 'pcp', external: `/ip4/127.0.0.1/tcp/${ext}`, firewall: 'prompt' });
    const parsed = parseInvitationText(inv.text, Date.now());
    if (!parsed.ok) throw new Error('the invitation did not read');
    expect(parsed.payload.host.addrs[0]).toBe(`/ip4/127.0.0.1/tcp/${ext}/p2p/${parsed.payload.host.peerId}`);

    // the guest is elsewhere: it has only the public address. The comparison code changes with the addresses, which is
    // what the code protects (a changed invitation shows another code); the host checks the secret, not the addresses
    const elsewhere = (payload: typeof parsed.payload) => {
      const { code: _c, ...rest } = payload;
      const moved = { ...rest, host: { ...rest.host, addrs: [rest.host.addrs[0]!] } };
      return encodeInvitationText({ ...moved, code: invitationCode(moved) });
    };
    const link = compactLink(packInvitation(parsed.payload)!);
    const read = readJoinInput(link);
    if (!read.ok || read.kind !== 'invitation') throw new Error('the link did not read');
    expect(invitationCode(read.payload)).toBe(inv.code);
    await b.ok('project.join', { text: elsewhere({ ...read.payload, code: inv.code }) });
    await waitFor(() => b.replica(projectId).state === 'connected', 20_000, 'the guest connected through the forwarded port');
    expect(r.forwarded).toBeGreaterThan(0);

    // a second guest by the typed code of a second invitation
    const inv2 = await a.ok('project.invite', { projectId, role: 'viewer', internet: false });
    const p2 = parseInvitationText(inv2.text, Date.now());
    if (!p2.ok) throw new Error('the second invitation did not read');
    const typed = readJoinInput(compactCode(packInvitation(p2.payload)!).toLowerCase());
    if (!typed.ok || typed.kind !== 'invitation') throw new Error('the code did not read');
    expect(invitationCode(typed.payload)).toBe(inv2.code);
    const before = r.forwarded;
    await c.ok('project.join', { text: elsewhere({ ...typed.payload, code: inv2.code }) });
    await waitFor(() => c.replica(projectId).state === 'connected', 20_000, 'the second guest connected by the typed code');
    expect(r.forwarded).toBeGreaterThan(before);

    // a command through the forwarded port, accepted
    const cmd = await b.ok('project.submit', declare(projectId, 'Through the router.md'));
    await waitFor(() => b.replica(projectId).commands.find((x) => x.key === cmd.commandKey)?.durability === 'accepted', 15_000, 'accepted');

    // renewed while sharing lasts: the router keeps a mapping four seconds, and it is still there after six
    await new Promise((res) => setTimeout(res, 6_000));
    expect(r.mapping(internal)).not.toBeNull();
    expect(r.requests.filter((q) => q.protocol === 'pcp' && (q.lifetime ?? 0) > 0).length).toBeGreaterThanOrEqual(3);

    // sharing stops: the forwarding is removed with the listener
    await a.ok('project.leave', { projectId });
    await waitFor(() => r.mapping(internal) === null, 10_000, 'the forwarding removed');
    expect(r.requests.at(-1)).toMatchObject({ protocol: 'pcp', lifetime: 0 });
  });

  it('a router whose own address is provider-shared: hosting from this network cannot work, and no public address is named', { timeout: 60_000 }, async () => {
    const r = await router({ pcp: true, external: '100.64.0.9' });
    const a = await TestEngine.start('host', testRoot('zd'), caps, { portMapper: r.deps(), firewall });
    await a.ok('net.configure', { ...LOOPBACK_LAN, map: true });
    await a.provide(await makeDevice(makePerson('Owner')));
    const { projectId } = await a.ok('project.create', { name: 'Plan' });
    const inv = await a.ok('project.invite', { projectId, role: 'contributor', internet: false });
    const status = await a.ok('net.status', {});
    expect(status.reach).toMatchObject({ state: 'unavailable', reason: 'shared-address', routerAddress: '100.64.0.9', external: null });
    expect(r.mappingCount).toBe(0);
    const parsed = parseInvitationText(inv.text, Date.now());
    expect(parsed.ok && parsed.payload.host.addrs.every((x) => !x.includes('100.64.0.9'))).toBe(true);
    expect(a.events.some((e) => e.event === 'reach-state' && e.reach.reason === 'shared-address')).toBe(true);
  });

  it('after the host\'s address changes, it dials its member where it was last reached and the member follows', { timeout: 120_000 }, async () => {
    const owner = makePerson('Owner'), guest = makePerson('Guest');
    const a = await TestEngine.start('host', testRoot('ze'), caps, { portMapper: null });
    const b = await TestEngine.start('member', testRoot('zf'), caps, { portMapper: null });
    const first = await freePort();
    await a.ok('net.configure', { ...LOOPBACK_LAN, lan: { listen: [`/ip4/127.0.0.1/tcp/${first}`], allowWildcard: false }, members: true });
    await b.ok('net.configure', { ...LOOPBACK_LAN, members: true });
    await a.provide(await makeDevice(owner));
    await b.provide(await makeDevice(guest));
    const { projectId } = await a.ok('project.create', { name: 'Plan' });
    const inv = await a.ok('project.invite', { projectId, role: 'contributor', internet: false });
    await b.ok('project.join', { text: inv.text });
    await waitFor(() => b.replica(projectId).state === 'connected', 20_000, 'the member connected');
    // the member told its host where it is reached (it listens for its host)
    await waitFor(() => {
      const rt = a.internals.runtimes.get(projectId) as unknown as { store: { keyValue: { get(n: string): string | null } } } | undefined;
      const book = rt?.store.keyValue.get('binding.whereabouts');
      return !!book && book.includes(b.internals.node!.peerId);
    }, 10_000, 'the host kept where the member is');

    // the host's address changes (another port, as after its router gave it a new one): every connection closes
    const second = await freePort();
    await a.ok('net.configure', { ...LOOPBACK_LAN, lan: { listen: [`/ip4/127.0.0.1/tcp/${second}`], allowWildcard: false }, members: true });
    // the member's own redial goes to the old port, which nobody answers; the host's word brings it to the new one
    await waitFor(() => b.replica(projectId).hostAddrs.some((x) => x.includes(`/tcp/${second}/`)), 20_000, 'the member told the host\'s new address');
    await waitFor(() => b.replica(projectId).state === 'connected', 20_000, 'the member back with its host');
    const cmd = await b.ok('project.submit', declare(projectId, 'After the move.md'));
    await waitFor(() => b.replica(projectId).commands.find((x) => x.key === cmd.commandKey)?.durability === 'accepted', 15_000, 'accepted after the move');
  });

  it('a stranger at the listener gets nothing: raw bytes cut off; a device nobody let in reaches the door alone and is let go by its deadline', { timeout: 60_000 }, async () => {
    const a = await TestEngine.start('host', testRoot('zg'), caps, { portMapper: null });
    const port = await freePort();
    await a.ok('net.configure', { ...LOOPBACK_LAN, lan: { listen: [`/ip4/127.0.0.1/tcp/${port}`], allowWildcard: false }, members: true });
    await a.provide(await makeDevice(makePerson('Owner')));
    const { projectId } = await a.ok('project.create', { name: 'Plan' });
    const host = a.internals.node!.peerId;
    // raw bytes that are not a libp2p handshake: the socket is closed by the handshake guard, within its deadline (5 s)
    const started = Date.now();
    const got = await new Promise<{ closed: boolean; bytes: number }>((resolve) => {
      const s = net.connect(port, '127.0.0.1');
      let bytes = 0;
      const t = setTimeout(() => { s.destroy(); resolve({ closed: false, bytes }); }, 8_000);
      s.on('connect', () => s.write(Buffer.alloc(2048, 0x41)));
      s.on('data', (d) => { bytes += d.length; });
      s.on('close', () => { clearTimeout(t); resolve({ closed: true, bytes }); });
      s.on('error', () => undefined);
    });
    expect(got.closed).toBe(true);
    expect(Date.now() - started).toBeLessThan(7_000);
    expect(got.bytes).toBeLessThan(256);
    // a real libp2p peer that asks for the project as a member's other device would. A member's new device is known by
    // its key only once it presents its person's delegation, so the gate lets an unknown device reach the door (2C's
    // door): there it reaches the control channel alone (binding/mux.ts, MuxProject.passed), its present is refused and it
    // is let go, at the latest by the door's deadline. Its replica keeps trying on its backoff, so it may stand at the door
    // again and again: each time it must be at the door only (presenting, not past it), never one of the project's peers,
    // and never there longer than the deadline plus one tick of the host's session (100 ms here) and a sampling margin
    const deadline = SYNC_LIMITS.presentingDeadlineMs + 100 + 250;
    const stranger = await TestEngine.start('stranger', testRoot('zh'), caps, { portMapper: null });
    await stranger.ok('net.configure', LOOPBACK_LAN);
    await stranger.provide(await makeDevice(makePerson('Stranger')));
    const sp = stranger.internals.node!.peerId;
    await stranger.request('project.join', { projectId, host: { peerId: host, addrs: [`/ip4/127.0.0.1/tcp/${port}/p2p/${host}`] } });
    const session = () => a.internals.runtimes.get(projectId)!.host!;
    let since: number | null = null, longest = 0;
    const until = Date.now() + SYNC_LIMITS.presentingDeadlineMs + 2_000;
    while (Date.now() < until) {
      const at = session().status().peers.find((p) => p.peer === sp);
      if (at) {
        expect(at.phase).toBe('presenting');
        expect(session().passedDoor(sp as never)).toBe(false);
        since ??= Date.now();
        longest = Math.max(longest, Date.now() - since);
      } else since = null;
      expect((await a.ok('project.status', { projectId })).status.peers.map((p) => p.deviceId)).not.toContain(sp);
      await new Promise((res) => setTimeout(res, 25));
    }
    expect(longest).toBeLessThanOrEqual(deadline);
    expect(stranger.internals.runtimes.get(projectId)?.replica?.state).not.toBe('connected');
  });
});
