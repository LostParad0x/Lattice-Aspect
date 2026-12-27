import { afterEach, describe, expect, it } from 'vitest';
import { createDelegation, createDeviceKey, cryptoRandom, marshalDeviceKey } from '../../core/identity.js';
import { toB64url } from '../../core/bytes.js';
import { draftInvitation } from '../../session/index.js';
import { Caps, LOOPBACK_LAN, TestEngine, addressesHeard, copyMatchesHost, declare, eventsPerCommand, freePort, makeDevice, makePerson, refusesConnection, statesHeard, stopAll, testRoot, waitFor } from './harness.js';

/**
 * Two engines hold one shared project over loopback LAN (package 2D; the system-level shape of A03 on one PC), and the
 * refusals of A08 at system level. In process: each engine is the real engine host and binding service over an
 * in-memory IPC channel, with its own temporary data folder and its own peer node.
 *
 * Since the fix pass it also proves what listens (review items 2 and 11): an identity alone listens on nothing, tried with
 * a real connection to the very port the host is configured for; and after each state that ends an attempt (wrong peer,
 * used, cancelled, refused, expired by the host's clock, a delegation refused) the stranger's node listens on nothing,
 * tried with a real connection to every address it listened on, and an ended project is not reopened after a restart.
 *
 * Caps: at most 6 libp2p nodes in this file (Caps; it makes 4: three engines, and the stranger's second device), no engine
 * process, every engine stopped in afterEach even on failure, each test limited by its timeout, only 127.0.0.1 listened
 * on, nearby discovery a stand-in that sends nothing.
 */

const caps = new Caps(6);
afterEach(async () => { await stopAll(); }, 30_000);

/** The engine's node listens on nothing: off by its own word, and every address it ever listened on refuses a connection. */
async function listensOnNothing(e: TestEngine): Promise<void> {
  await waitFor(() => !e.internals.node || e.internals.node.mode === 'off', 10_000, `${e.name}'s node going off`);
  expect(await e.ok('net.status', {})).toMatchObject({ mode: 'off', listen: [] });
  // events are coalesced and flushed a moment later: wait until the spell of listening has been said
  await waitFor(() => addressesHeard(e).length > 0 && e.events.at(-1) !== undefined && [...e.events].reverse().find((x) => x.event === 'net-state')?.mode === 'off', 5_000, `${e.name}'s net-state events`);
  for (const address of addressesHeard(e)) expect([address, await refusesConnection(address)]).toEqual([address, true]);
}

describe('two engines hold one project over loopback LAN', () => {
  it('a host shares, a guest joins by the invitation text, commands flow both ways and both sides agree; refusals of A08', { timeout: 120_000 }, async () => {
    const owner = makePerson('Owner'), guest = makePerson('Guest'), stranger = makePerson('Stranger');
    const ownerDev = await makeDevice(owner), guestDev = await makeDevice(guest), strangerDev = await makeDevice(stranger);
    const shift = { ms: 0 }, hostShift = { ms: 0 };
    const rootC = testRoot('c');
    const a = await TestEngine.start('host', testRoot('a'), caps, { now: () => Date.now() + hostShift.ms });
    const b = await TestEngine.start('guest', testRoot('b'), caps);
    let c = await TestEngine.start('stranger', rootC, caps, { now: () => Date.now() + shift.ms });

    // with no identity, every op that needs the network answers a coded refusal, and nothing listens
    expect(await a.request('project.create', { name: 'Plan' })).toMatchObject({ ok: false, code: 'no-identity' });
    expect(await a.request('project.join', { text: 'lsi3.x' })).toMatchObject({ ok: false, code: 'no-identity' });
    expect(await a.ok('net.status', {})).toMatchObject({ mode: 'off', identity: false, peerId: null, listen: [] });

    // the host is set to listen on one fixed port, so "nothing listens" can be tried there for real
    const port = await freePort(), fixed = `/ip4/127.0.0.1/tcp/${port}`;
    await a.ok('net.configure', { ...LOOPBACK_LAN, lan: { listen: [fixed], allowWildcard: false } });
    for (const e of [b, c]) await e.ok('net.configure', LOOPBACK_LAN);
    await a.provide(ownerDev);
    await b.provide(guestDev);
    await c.provide(strangerDev);
    // review item 11: an identity alone opens nothing: no project, no listener, and a connection to its port is refused
    expect(await a.ok('net.status', {})).toMatchObject({ mode: 'off', identity: true, peerId: ownerDev.device.deviceId, listen: [] });
    expect(await refusesConnection(fixed)).toBe(true);

    const { projectId } = await a.ok('project.create', { name: 'Plan' });
    const listening = await a.ok('net.status', {});
    expect(listening.mode).toBe('lan');
    expect(listening.listen.length).toBeGreaterThan(0);
    expect(listening.listen.every((l) => l.startsWith('/ip4/127.0.0.1/tcp/'))).toBe(true);
    // and with a project shared, that very port takes the connection: the refusal above was the identity's doing
    expect(await refusesConnection(fixed)).toBe(false);

    const inv = await a.ok('project.invite', { projectId, role: 'contributor', internet: false });
    expect(inv.code).toMatch(/^\d{4} \d{4} \d{4}$/);
    expect(inv.text.startsWith('lsi3.')).toBe(true);
    expect(inv.rendezvous).toBe(false);

    const joined = await b.ok('project.join', { text: inv.text });
    expect(joined.projectId).toBe(projectId);
    await waitFor(() => b.replica(projectId).state === 'connected', 20_000, 'the guest connected');

    // commands both ways, each accepted once, and the guest's copy is exactly the host's projection for the guest
    const fromGuest = await b.ok('project.submit', declare(projectId, 'From guest.md'));
    expect(fromGuest.durability === 'local' || fromGuest.durability === 'sent').toBe(true);
    await waitFor(() => b.replica(projectId).commands.find((x) => x.key === fromGuest.commandKey)?.durability === 'accepted', 15_000, "the guest's command accepted");
    const fromHost = await a.ok('project.submit', declare(projectId, 'From host.md'));
    expect(fromHost.durability).toBe('accepted');
    await waitFor(() => copyMatchesHost(a.host_(projectId), b.replica(projectId), guest.key.personId), 15_000, "the guest's copy equals the host's projection");
    const counts = eventsPerCommand(a.host_(projectId));
    expect(counts.get(fromGuest.commandKey)).toBe(1);
    expect(counts.get(fromHost.commandKey)).toBe(1);
    expect(a.host_(projectId).state.members[guest.key.personId]?.status).toBe('active');

    // what the service hears: the invitation used, the guest's command accepted, the guest connected directly, states
    await waitFor(() => a.events.some((e) => e.event === 'invitation-state' && e.invitationId === inv.invitationId && e.state === 'used'), 10_000, 'invitation used');
    await waitFor(() => b.events.some((e) => e.event === 'command-state' && e.commandKey === fromGuest.commandKey && e.durability === 'accepted'), 10_000, 'command-state accepted');
    await waitFor(() => a.events.some((e) => e.event === 'peer-state' && e.deviceId === guestDev.device.deviceId && e.connection === 'connected' && e.route === 'direct'), 10_000, 'peer-state connected direct');
    expect(b.events.some((e) => e.event === 'sync-state' && e.projectId === projectId && e.state === 'connected' && e.joined)).toBe(true);
    const status = await b.ok('project.status', { projectId });
    expect(status.status).toMatchObject({ role: 'replica', state: 'connected', pending: 0, drafts: 0 });
    expect(status.status.peers).toEqual([{ deviceId: ownerDev.device.deviceId, personId: null, route: 'direct' }]);
    // the guest's own commands, read as a record rather than from events (review item 4)
    const mine = await b.ok('project.commands', { projectId });
    expect(mine.commands.find((x) => x.commandKey === fromGuest.commandKey)).toMatchObject({ durability: 'accepted', type: 'resource.declare' });

    // A08, wrong host peer: an invitation naming the host's peer id at the guest's address. The stranger's node dials,
    // Noise answers with another identity, and the session stops at wrong-peer before anything is sent
    const guestAddr = (await b.ok('net.status', {})).listen.find((l) => l.startsWith('/ip4/127.0.0.1/tcp/'))!;
    const forged = draftInvitation({
      random: cryptoRandom, projectId, inviter: { personId: owner.key.personId, deviceId: ownerDev.device.deviceId },
      host: { peerId: ownerDev.device.deviceId, addrs: [guestAddr.includes('/p2p/') ? guestAddr : `${guestAddr}/p2p/${guestDev.device.deviceId}`] }, role: 'contributor', now: Date.now(),
    });
    const strikesBefore = (await b.ok('net.status', {})).counters.strikes;
    await c.ok('project.join', { text: forged.text });
    await waitFor(() => statesHeard(c, projectId).includes('wrong-peer'), 15_000, 'wrong-peer');
    expect((await b.ok('net.status', {})).counters).toMatchObject({ strikes: strikesBefore });
    expect(Object.keys(a.host_(projectId).state.members)).not.toContain(stranger.key.personId);
    // second fix pass, item 1: the attempt never completed a join, so wrong-peer ends it: recorded as ended, closed, and
    // listening on nothing (it is not left waiting, and not reopened as waiting after a restart)
    await waitFor(() => !c.internals.runtimes.has(projectId), 10_000, 'the wrong-peer attempt closed');
    expect((await c.ok('project.list', {})).projects).toEqual([expect.objectContaining({ projectId, open: false, active: false, ended: expect.objectContaining({ state: 'wrong-peer' }) })]);
    await listensOnNothing(c);

    // A08, reused: the used invitation again, from another device, is refused by the host and grants nothing; the attempt
    // can only end, so it is closed, recorded as ended, and the stranger listens on nothing
    await c.ok('project.join', { text: inv.text });
    await waitFor(() => statesHeard(c, projectId).includes('invitation-used'), 15_000, 'invitation-used');
    expect(a.host_(projectId).state.members[stranger.key.personId]).toBeUndefined();
    await waitFor(() => !c.internals.runtimes.has(projectId), 10_000, 'the ended attempt closed');
    expect((await c.ok('project.list', {})).projects).toEqual([expect.objectContaining({ projectId, open: false, active: false, ended: expect.objectContaining({ state: 'invitation-used' }) })]);
    await listensOnNothing(c);

    // A08, cancelled: an invitation the host cancels is refused as cancelled, and ends the same way
    const second = await a.ok('project.invite', { projectId, role: 'viewer', internet: false });
    expect(await a.ok('project.invite.cancel', { projectId, invitationId: second.invitationId })).toMatchObject({ cancelled: true });
    await waitFor(() => a.events.some((e) => e.event === 'invitation-state' && e.invitationId === second.invitationId && e.state === 'cancelled'), 5_000, 'invitation cancelled');
    await c.ok('project.join', { text: second.text });
    await waitFor(() => statesHeard(c, projectId).includes('invitation-cancelled'), 15_000, 'invitation-cancelled');
    await waitFor(() => !c.internals.runtimes.has(projectId), 10_000, 'the ended attempt closed');
    expect(a.host_(projectId).state.members[stranger.key.personId]).toBeUndefined();
    expect((await c.ok('project.list', {})).projects[0]!.ended).toMatchObject({ state: 'invitation-cancelled' });
    await listensOnNothing(c);

    // A08, refused: a well-formed invitation to this host and project that the host never made (a guessed secret)
    const hostAddr = listening.listen.find((l) => l.startsWith('/ip4/127.0.0.1/tcp/'))!;
    const guessed = draftInvitation({
      random: cryptoRandom, projectId, inviter: { personId: owner.key.personId, deviceId: ownerDev.device.deviceId },
      host: { peerId: ownerDev.device.deviceId, addrs: [hostAddr.includes('/p2p/') ? hostAddr : `${hostAddr}/p2p/${ownerDev.device.deviceId}`] }, role: 'viewer', now: Date.now(),
    });
    // an invitation is open meanwhile (the gate lets a device it does not know in only then)
    await a.ok('project.invite', { projectId, role: 'viewer', internet: false });
    await c.ok('project.join', { text: guessed.text });
    await waitFor(() => statesHeard(c, projectId).includes('invitation-refused'), 15_000, 'invitation-refused');
    await waitFor(() => !c.internals.runtimes.has(projectId), 10_000, 'the refused attempt closed');
    expect(a.host_(projectId).state.members[stranger.key.personId]).toBeUndefined();
    await listensOnNothing(c);

    // A08, expired: refused on the guest's own clock before anything is contacted
    const third = await a.ok('project.invite', { projectId, role: 'viewer', lifetimeMs: 60_000, internet: false });
    shift.ms = 7 * 60_000;
    expect(await c.request('project.join', { text: third.text })).toMatchObject({ ok: false, code: 'invitation-expired' });
    shift.ms = 0;
    // and by the host's clock: the guest's clock says the invitation is good, the host's that it lapsed; the host decides
    const fourth = await a.ok('project.invite', { projectId, role: 'viewer', lifetimeMs: 60_000, internet: false });
    hostShift.ms = 2 * 60_000;
    await c.ok('project.join', { text: fourth.text });
    await waitFor(() => statesHeard(c, projectId).filter((s) => s === 'invitation-expired').length > 0, 15_000, 'invitation-expired by the host');
    await waitFor(() => !c.internals.runtimes.has(projectId), 10_000, 'the expired attempt closed');
    hostShift.ms = 0;
    expect((await c.ok('project.list', {})).projects.find((p) => p.projectId === projectId)!.ended).toMatchObject({ state: 'invitation-expired' });
    await listensOnNothing(c);

    // malformed and changed texts are refused with their codes and never repeat what was pasted
    const garbage = await c.request('project.join', { text: 'lsi3.not-an-invitation' });
    expect(garbage).toMatchObject({ ok: false, code: 'invitation-malformed' });
    const changed = `${third.text.slice(0, -4)}${third.text.slice(-4) === 'AAAA' ? 'BBBB' : 'AAAA'}`;
    const refusedChange = await c.request('project.join', { text: changed }) as { ok: boolean; code: string; message: string };
    expect(refusedChange.ok).toBe(false);
    expect(['invitation-malformed', 'invitation-code-mismatch']).toContain(refusedChange.code);
    expect(refusedChange.message).not.toContain(changed.slice(5, 40));

    // ended attempts are not reopened: after a restart the stranger's engine asks for no identity and listens on nothing
    await c.stop();
    c = await TestEngine.start('stranger again', rootC, caps, { now: () => Date.now() + shift.ms });
    await c.ok('net.configure', LOOPBACK_LAN);
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(c.events.some((e) => e.event === 'identity-needed')).toBe(false);
    expect((await c.ok('project.list', {})).projects).toEqual([expect.objectContaining({ projectId, open: false, active: false, ended: expect.objectContaining({ state: 'invitation-expired' }) })]);
    expect(await c.ok('net.status', {})).toMatchObject({ mode: 'off', identity: false, listen: [] });

    // a delegation the host refuses (lapsed) on an attempt never accepted ends it (second fix pass, item 1): recorded,
    // closed, listening on nothing; with a renewed delegation, joining again with the same unused invitation joins
    const lapsedKey = createDeviceKey(cryptoRandom);
    // lapsed beyond the hosts' clock-skew allowance
    const lapsed = createDelegation(stranger.key, { deviceId: lapsedKey.deviceId, seq: stranger.nextSeq++, notBefore: Date.now() - 30 * 60_000, notAfter: Date.now() - 15 * 60_000 });
    await c.provide({ device: lapsedKey, deviceKey: '', provide: { personId: stranger.key.personId, deviceId: lapsedKey.deviceId, deviceKey: toB64url(await marshalDeviceKey(lapsedKey)), delegation: lapsed, label: 'Stranger', revocations: [] } });
    const fifth = await a.ok('project.invite', { projectId, role: 'viewer', internet: false });
    await c.ok('project.join', { text: fifth.text });
    await waitFor(() => statesHeard(c, projectId).includes('delegation-refused'), 15_000, 'delegation-refused');
    await waitFor(() => !c.internals.runtimes.has(projectId), 10_000, 'the refused attempt closed');
    expect((await c.ok('project.list', {})).projects.find((p) => p.projectId === projectId)!.ended).toMatchObject({ state: 'delegation-refused' });
    await listensOnNothing(c);
    const renewed = createDelegation(stranger.key, { deviceId: lapsedKey.deviceId, seq: stranger.nextSeq++, notBefore: Date.now() - 60_000 });
    expect(await c.ok('identity.delegation', { delegation: renewed, revocation: null })).toMatchObject({ retried: 0 });
    await c.ok('project.join', { text: fifth.text });
    await waitFor(() => c.internals.runtimes.get(projectId)?.replica?.state === 'connected', 20_000, 'joined with the renewed delegation');
    expect((await c.ok('net.status', {})).mode).toBe('lan');

    // through all of it, the guest stayed connected and its copy stayed the host's projection
    expect(b.replica(projectId).state).toBe('connected');
    await waitFor(() => copyMatchesHost(a.host_(projectId), b.replica(projectId), guest.key.personId), 10_000, 'copy still equal');
  });
});
