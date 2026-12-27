import { describe, expect, it } from 'vitest';
import { z } from 'zod/v3';
import { PROJECT_SCOPE } from '../../../../shared/collab/ids.js';
import { COLLAB_PROTOCOL } from '../../../../shared/collab/protocol.js';
import { SYNC_LIMITS, eventsFromHostSchema } from '../../../../shared/collab/sync.js';
import { canonicalBytes, toB64url } from '../../core/bytes.js';
import { coreRegistry } from '../../core/commands.js';
import { encodeEnvelope, signCommand } from '../../core/envelope.js';
import { beginRestoredIdentity, createDelegation, createRevocation, reissueAboveFloor } from '../../core/identity.js';
import { dedupKeyOf, eventCommandKey } from '../../core/log.js';
import { coreOffer } from '../../core/negotiate.js';
import { projectSnapshot } from '../../core/projection.js';
import { defineCommand } from '../../core/registry.js';
import { seededRandom } from '../../core/__tests__/fixtures.js';
import { encodeInvitationText, invitationCode, parseInvitationText } from '../invitation.js';
import { buildCommand } from '../local.js';
import { ReplicaSession, MemoryReplicaStore, type FloorRequest } from '../replica.js';
import { normaliseView } from '../view.js';
import { toWireSnapshot } from '../wire.js';
import { RawPeer, World, copyMatchesHost, localOf, outboxSettled, randomId, seededFloat } from './sim.js';

// Package 2C, joining and identity over the wire: the invitation flow end to end (A08), remembered members, second
// devices and revoked devices (A09), and version negotiation before anything else (A43). Every test runs on the
// simulated network with real person and device keys; the host's log is the core's.

const json = (bytes: Uint8Array) => JSON.parse(Buffer.from(bytes).toString('utf8')) as Record<string, any>;

/** Items the host delivered to one peer since a moment, decoded from what crossed the wire. */
function deliveredItems(w: World, peer: string, since = 0) {
  return w.net.captured.filter((c) => c.to === peer && c.at >= since && c.channel === 'events').flatMap((c) => {
    const m = eventsFromHostSchema.safeParse(json(c.bytes));
    return m.success && m.data.t === 'deliver' ? m.data.items : [];
  });
}


describe('two installations hold one project', () => {
  it('joins by invitation and carries commands both ways', async () => {
    const w = new World('join-basic');
    const owner = w.person('Owner'), guest = w.person('Guest');
    w.createHost(owner);
    const inv = w.invite('contributor');
    const g = w.addReplica('guest', guest, { invitation: inv.text });
    await w.net.settle(() => g.session.state === 'connected');
    expect(g.session.history).toEqual(['connecting', 'verifying-invitation', 'joining', 'synchronising', 'connected']);

    // the guest's command reaches the host's log and comes back to it as an event
    const doc = randomId(w.random, 'res');
    const sent = g.session.submit('resource.declare', { resourceId: doc, kind: 'doc', name: 'Plan.md', scopeId: PROJECT_SCOPE });
    // saved here and already on its way: never shown as accepted before the host says so
    expect(sent.durability).toBe('sent');
    await w.net.settle(() => g.session.commands.find((c) => c.key === sent.commandKey)?.durability === 'accepted');
    expect(w.host.state.resources[doc]?.name).toBe('Plan.md');
    expect(g.session.copy?.resources.map((r) => r.id)).toContain(doc);

    // the host's command reaches the guest
    expect(w.host.submitLocal('resource.update', { resourceId: doc, name: 'Plan v2.md' }).kind).toBe('outcome');
    await w.net.settle(() => g.session.copy?.resources.find((r) => r.id === doc)?.name === 'Plan v2.md');

    // and the guest's copy is exactly what a fresh permitted snapshot would give it
    const fresh = toWireSnapshot(projectSnapshot(w.host.state, guest.key.personId)!);
    expect(normaliseView(g.session.copy!)).toEqual(normaliseView(fresh));
    expect(g.session.status().members.map((m) => m.label).sort()).toEqual(['Guest', 'Owner']);
    // the invitation's secret is gone from the guest's store once it joined
    expect(JSON.stringify(g.store.load())).not.toContain(inv.payload.secret);
  });
});

describe('invitations that cannot be used are refused accurately (A08)', () => {
  it('an expired invitation: refused before connecting by the guest, and by the host by its own clock', async () => {
    const w = new World('a08-expired');
    const owner = w.person('Owner');
    w.createHost(owner);
    const inv = w.invite('contributor', { lifetimeMs: 60_000 });
    await w.net.run(5 * 60_000 + 61_000); // past expiry and the skew allowance
    const late = w.addReplica('late', w.person('Late'), { invitation: inv.text });
    expect(late.session.state).toBe('invitation-expired');
    await w.net.run(2000);
    expect(w.net.captured.filter((c) => c.from === late.node.localPeer)).toEqual([]);

    // a guest whose clock is ten minutes behind thinks it is still good; the host's clock decides
    const inv2 = w.invite('contributor', { lifetimeMs: 60_000 });
    await w.net.run(2 * 60_000);
    const slow = w.addReplica('slow', w.person('Slow'), { invitation: inv2.text }, 0, -10 * 60_000);
    await w.net.settle(() => slow.session.state === 'invitation-expired');
    // since the third fix pass the door itself answers a valid proof of an expired invitation, so it never gets to joining
    expect(slow.session.history).toEqual(['connecting', 'verifying-invitation', 'invitation-expired']);
    expect(slow.session.status().lastError?.code).toBe('invitation-expired');
    expect(Object.values(w.host.state.members).map((m) => m.label)).toEqual(['Owner']);
  });

  it('a clock a little ahead of the host does not refuse an invitation the host still takes', async () => {
    const w = new World('a08-skew');
    w.createHost(w.person('Owner'));
    const inv = w.invite('viewer', { lifetimeMs: 15 * 60_000 });
    await w.net.run(14 * 60_000);
    // the guest's clock reads one minute past the expiry; within the skew allowance, so it asks, and the host says yes
    const g = w.addReplica('ahead', w.person('Ahead'), { invitation: inv.text }, 0, 2 * 60_000);
    await w.net.settle(() => g.session.state === 'connected');
  });

  it('a used invitation, and a cancelled one, each get their own state and grant nothing', async () => {
    const w = new World('a08-used');
    w.createHost(w.person('Owner'));
    const inv = w.invite('contributor');
    const first = w.addReplica('first', w.person('First'), { invitation: inv.text });
    await w.net.settle(() => first.session.state === 'connected');
    const second = w.addReplica('second', w.person('Second'), { invitation: inv.text });
    await w.net.settle(() => second.session.state === 'invitation-used');

    const cancelled = w.invite('contributor');
    expect(w.host.submitLocal('invite.cancel', { invitationId: cancelled.invitationId }).kind).toBe('outcome');
    const third = w.addReplica('third', w.person('Third'), { invitation: cancelled.text });
    await w.net.settle(() => third.session.state === 'invitation-cancelled');

    expect(Object.values(w.host.state.members).map((m) => m.label).sort()).toEqual(['First', 'Owner']);
    // the final states survive a restart: the guest does not try again by itself
    w.restartReplica('third');
    await w.net.run(5000);
    expect(w.replicas.get('third')!.session.state).toBe('invitation-cancelled');
    expect(second.session.status().lastError?.code).toBe('invitation-used');
  });

  it('a different device answering at the host\'s address is a wrong peer, and nothing is sent to it', async () => {
    const w = new World('a08-wrong-peer');
    w.createHost(w.person('Owner'));
    const impostor = w.person('Impostor');
    const impostorNode = w.net.node(impostor.devices[0]!.deviceId, '/sim/elsewhere');
    let heard = 0;
    impostorNode.onConnect(() => heard++);
    impostorNode.onRequest('control', () => { heard++; return new Uint8Array(); });
    const inv = w.host.invite({ role: 'contributor', addrs: ['/sim/elsewhere'] });
    const g = w.addReplica('guest', w.person('Guest'), { invitation: inv.text });
    await w.net.settle(() => g.session.state === 'wrong-peer');
    expect(heard).toBe(0);
    expect(w.net.captured.filter((c) => c.to === impostorNode.localPeer)).toEqual([]);
    expect(g.session.status().lastError?.code).toBe('wrong-peer');
    // the person can try again with the right address
    g.session.retry({ addrs: ['/sim/host'] });
    await w.net.settle(() => g.session.state === 'connected');
  });

  it('a pasted invitation is hostile input: fuzzed from a seed, it never throws and is always a coded refusal', () => {
    const w = new World('a08-fuzz');
    w.createHost(w.person('Owner'));
    const good = w.invite('contributor').text, now = w.net.clock.now;
    const original = parseInvitationText(good, now);
    expect(original.ok).toBe(true);
    const rnd = seededFloat('invitation-fuzz');
    const pick = (s: string) => s[Math.floor(rnd() * s.length)]!;
    const alphabet = 'ABCxyz019-_.=+/ \n\t\u0000é{}[]":,lsi3';
    const codes = new Map<string, number>();
    const cases: unknown[] = [undefined, null, 42, {}, [], 'lsi3.', 'lsi1.abc', 'lsi2.abc', 'lsi4.abc', 'x'.repeat(100_000), `lsi3.${'A'.repeat(SYNC_LIMITS.invitationChars)}`];
    for (let i = 0; i < 2000; i++) {
      let t = good;
      const kind = Math.floor(rnd() * 6);
      const at = Math.floor(rnd() * t.length);
      if (kind === 0) t = t.slice(0, at) + pick(alphabet) + t.slice(at + 1);
      else if (kind === 1) t = t.slice(0, at);
      else if (kind === 2) t = t.slice(0, at) + pick(alphabet) + t.slice(at);
      else if (kind === 3) t = Array.from({ length: Math.floor(rnd() * 200) }, () => pick(alphabet)).join('');
      else if (kind === 4) {
        // a well-formed encoding of a changed payload: an extra field, a prototype name, nesting, a wrong type
        const p = { ...(original as { ok: true; payload: Record<string, unknown> }).payload };
        const changes: Array<() => void> = [
          () => { p.extra = 1; }, () => { p.__proto__ = { role: 'owner' }; }, () => { p.host = { peerId: 'x', addrs: ['a b'], rendezvous: null }; },
          () => { p.role = 'emperor'; }, () => { p.expiresAt = -1; }, () => { p.secret = 'A'.repeat(43); }, () => { p.code = '0000 0000 0000'; },
          () => { p.host = { ...(p.host as object), addrs: ['/ok', '$(rm -rf /)'.replace(' ', '\u0001')] }; }, () => { p.v = 4; },
          () => { p.inviter = { personId: 'pid1_' + 'A'.repeat(43), deviceId: 'nope' }; }, () => { (p as Record<string, unknown>).nested = [[[[[[[[1]]]]]]]]; },
          () => { p.expiresAt = now + 400 * 24 * 3600_000; }, () => { p.host = { ...(p.host as object), addrs: ['/ip4/203.0.113.9/tcp/1'] }; },
        ];
        changes[Math.floor(rnd() * changes.length)]!();
        t = `lsi3.${toB64url(Buffer.from(JSON.stringify(p)))}`;
      } else t = ` \n${good}\t `;
      cases.push(t);
    }
    for (const c of cases) {
      const r = parseInvitationText(c, now);
      if (r.ok) {
        // only a harmless change reads as valid (surrounding whitespace): the code covers every field, addresses included
        expect(r.payload).toEqual((original as { ok: true; payload: unknown }).payload);
        codes.set('ok', (codes.get('ok') ?? 0) + 1);
      } else {
        expect(['malformed', 'unsupported', 'code-mismatch']).toContain(r.code);
        expect(r.detail).not.toContain(good.slice(5, 20));
        codes.set(r.code, (codes.get(r.code) ?? 0) + 1);
      }
    }
    expect(codes.get('malformed')).toBeGreaterThan(1000);
    expect(codes.get('code-mismatch')).toBeGreaterThan(0);
    // a session is never made from an invitation that does not read
    expect(() => new ReplicaSession({
      transport: w.hostNode, store: new MemoryReplicaStore(), clock: () => 0, random: seededRandom('x'), local: localOf(w.hostPerson), app: 't', invitation: 'lsi3.nonsense',
    })).toThrow('This is not a valid Lattice Aspect invitation.');
    // a version-1 text (a six-digit code anyone holding it could grind) and a version-2 text (its secret's hash in the log
    // made door proofs) are refused as made by an older version
    expect(parseInvitationText('lsi1.e30', now)).toMatchObject({ ok: false, code: 'unsupported' });
    expect(parseInvitationText('lsi2.e30', now)).toMatchObject({ ok: false, code: 'unsupported', detail: expect.stringContaining('older version') });
  });

  it('a well-formed invitation with a wrong secret is refused by the host, and the guest gets nothing', async () => {
    const w = new World('a08-secret');
    w.createHost(w.person('Owner'));
    const inv = w.invite('maintainer');
    const forged = encodeInvitationText({ ...inv.payload, secret: toB64url(new Uint8Array(32).fill(1)), code: '0000 0000 0000' });
    expect(parseInvitationText(forged, w.net.clock.now)).toMatchObject({ ok: false, code: 'code-mismatch' });
    // with the code recomputed, it reads, reaches the host and is refused there
    const secret = toB64url(new Uint8Array(32).fill(1));
    const wrong = encodeInvitationText({ ...inv.payload, secret, code: invitationCode({ ...inv.payload, secret }) });
    const g = w.addReplica('guess', w.person('Guesser'), { invitation: wrong });
    await w.net.settle(() => g.session.state === 'invitation-refused');
    expect(g.session.status().lastError?.code).toBe('invitation-invalid');
    expect(g.session.copy).toBeNull();
    expect(deliveredItems(w, g.node.localPeer)).toEqual([]);
    expect(Object.keys(w.host.state.members)).toHaveLength(1);
  });
});

describe('remembered members, second devices and revoked devices (A09)', () => {
  it('a member reconnects with its identity, never with the invitation, and resumes from its cursor', async () => {
    const w = new World('a09-remembered');
    w.createHost(w.person('Owner'));
    const g = await w.join('guest', w.person('Guest'), 'contributor');
    expect(g.store.load().meta?.invitation).toBeNull();
    g.options = {}; // the restarted session is given no invitation at all
    const restartAt = w.net.clock.now;
    w.restartReplica('guest');
    w.host.submitLocal('resource.declare', { resourceId: randomId(w.random, 'res'), kind: 'doc', name: 'After.md', scopeId: PROJECT_SCOPE });
    await w.net.settle(() => w.replicas.get('guest')!.session.state === 'connected');
    const after = deliveredItems(w, g.node.localPeer, restartAt);
    expect(after.map((i) => i.k)).toEqual(['event']); // only what it missed: no snapshot
    expect(Object.values(w.host.log.events(0, 1000)).filter((e) => e.type === 'invite.redeem')).toHaveLength(1);
    // the host restarting changes nothing about that: the cursor key is the host's, kept across restarts
    const hostRestartAt = w.net.clock.now;
    w.restartHost();
    await w.net.settle(() => w.replicas.get('guest')!.session.state === 'connected' && w.net.clock.now - hostRestartAt > 3000);
    expect(deliveredItems(w, g.node.localPeer, hostRestartAt).filter((i) => i.k === 'snap-begin')).toEqual([]);
  });

  it('a second device of the same person joins without redeeming an invitation; a revoked device is refused at the gate', async () => {
    const w = new World('a09-devices');
    w.createHost(w.person('Owner'));
    const person = w.person('Guest');
    const first = await w.join('laptop', person, 'contributor');
    // a device the log does not know reaches the door whether or not an invitation is open (second fix pass), and
    // presents its person's delegation there
    const second = w.addReplica('desktop', person, { project: { projectId: w.host.state.projectId, host: { peerId: w.hostNode.localPeer, addrs: ['/sim/host'] } } }, w.addDevice(person));
    await w.net.settle(() => second.session.state === 'connected');
    const doc = randomId(w.random, 'res');
    const c = second.session.submit('resource.declare', { resourceId: doc, kind: 'doc', name: 'From desktop.md', scopeId: PROJECT_SCOPE });
    await w.net.settle(() => second.session.commands.find((e) => e.key === c.commandKey)?.durability === 'accepted');
    expect(Object.values(w.host.state.devices).filter((d) => d.personId === person.key.personId)).toHaveLength(2);
    await w.net.settle(() => !!first.session.copy?.resources.some((r) => r.id === doc));

    // the person revokes the laptop from the desktop: the laptop's stream ends at once and it is told
    const revocation = createRevocation(person.key, { seq: ++person.seq, devices: [person.devices[0]!.deviceId] });
    const r = second.session.submit('device.revoke', { revocation });
    await w.net.settle(() => first.session.state === 'access-removed');
    expect(second.session.commands.find((e) => e.key === r.commandKey)?.durability).toBe('accepted');
    expect(first.session.status().lastError?.code).toBe('device-revoked');
    // it stays removed across a restart, and a fresh session for that device is refused at the gate, invitation open or not:
    // the log knows the device and that its person revoked it, so it never reaches a session
    w.restartReplica('laptop');
    await w.net.run(3000);
    expect(w.replicas.get('laptop')!.session.state).toBe('access-removed');
    expect(w.host.admits(person.devices[0]!.deviceId)).toBe(false);
    const fresh = new ReplicaSession({
      transport: first.node, store: new MemoryReplicaStore(), clock: () => w.net.clock.now, random: seededRandom('fresh'), local: localOf(person, 0), app: 't',
      project: { projectId: w.host.state.projectId, host: { peerId: w.hostNode.localPeer, addrs: ['/sim/host'] } },
    });
    w.replicas.get('laptop')!.session.close();
    const from = w.net.clock.now;
    fresh.start();
    const stop = w.net.every(500, () => fresh.tick());
    await w.net.run(10_000);
    stop();
    expect(['connecting', 'reconnecting', 'waiting-for-host']).toContain(fresh.state);
    expect(fresh.copy).toBeNull();
    expect(w.net.captured.filter((c) => c.to === first.node.localPeer && c.at >= from)).toEqual([]);
  });
});

describe('a delegation that lapses', () => {
  it('ends the stream as delegation-refused, costs no strike on reconnecting, and a renewed one resumes it', async () => {
    const w = new World('lapse');
    w.createHost(w.person('Owner'));
    const person = w.person('Temp');
    const device = person.devices[0]!.deviceId;
    person.delegations.set(device, createDelegation(person.key, { deviceId: device, seq: ++person.seq, notBefore: w.net.clock.now - 60_000, notAfter: w.net.clock.now + 10 * 60_000 }));
    const g = await w.join('temp', person, 'contributor');
    await w.net.run(16 * 60_000); // past the end and the skew allowance
    expect(g.session.state).toBe('delegation-refused');
    expect(g.session.status().lastError?.code).toBe('delegation-expired');
    // a restart tries again with the lapsed delegation: refused at the door, but not struck
    w.restartReplica('temp');
    await w.net.run(10_000);
    const again = w.replicas.get('temp')!;
    expect(again.session.state).toBe('delegation-refused');
    expect(w.host.status().peers.find((p) => p.peer === device)?.strikes ?? 0).toBe(0);
    const renewed = createDelegation(person.key, { deviceId: device, seq: ++person.seq, notBefore: w.net.clock.now - 60_000 });
    again.session.retry({ delegation: renewed });
    await w.net.settle(() => again.session.state === 'connected');
    expect(copyMatchesHost(w, again)).toBe(true);
  });
});

describe('version negotiation comes first (A43)', () => {
  it('an incompatible major is refused with reasons both sides can show', async () => {
    const w = new World('a43-major');
    w.createHost(w.person('Owner'));
    const inv = w.invite('contributor');
    const newer = { ...coreOffer('newer'), protocol: { major: COLLAB_PROTOCOL.major + 1, minor: 0 } };
    const g = w.addReplica('newer', w.person('Newer'), { invitation: inv.text, offer: newer });
    await w.net.settle(() => g.session.state === 'version-incompatible');
    expect(g.session.status().lastError?.detail).toContain('Update the other app');
    expect(Object.keys(w.host.state.members)).toHaveLength(1);
    // an invitation that requires a newer protocol is refused before connecting
    const base = w.invite('viewer').payload;
    const protocol = { major: COLLAB_PROTOCOL.major + 1, minor: 0, requires: [] };
    const ahead = encodeInvitationText({ ...base, protocol, code: invitationCode({ ...base, protocol }) });
    const h = w.addReplica('older', w.person('Older'), { invitation: ahead });
    expect(h.session.state).toBe('version-incompatible');
    await w.net.run(1000);
    expect(w.net.captured.filter((c) => c.from === h.node.localPeer)).toEqual([]);
  });

  it('an older schema reads but does not write, and the host refuses its commands too', async () => {
    const w = new World('a43-read-only');
    w.createHost(w.person('Owner'));
    const older = coreOffer('older', { schemas: { 'collab.state': { version: 1, minReader: 1, required: false } } });
    const g = await w.join('older', w.person('Older'), 'contributor', { offer: older });
    expect(g.session.status().mode).toBe('read-only');
    expect(g.session.status().notes.join(' ')).toContain('older');
    const c = g.session.submit('resource.declare', { resourceId: randomId(w.random, 'res'), kind: 'doc', name: 'x', scopeId: PROJECT_SCOPE });
    await w.net.run(3000);
    expect(g.session.commands.find((e) => e.key === c.commandKey)?.durability).toBe('local');
    // a peer that ignores its read-only mode is refused by the host
    const raw = new RawPeer(w, w.net.node(w.person('Liar').devices[0]!.deviceId, '/sim/liar'));
    await raw.connect();
    // past the door with an invitation's secret (second fix pass), as any device the project does not know must be
    expect((await raw.prove(w.invite('viewer').payload)).t).toBe('proven');
    const hello = await raw.request({ t: 'hello', projectId: w.host.state.projectId, offer: older });
    expect(hello.mode).toBe('read-only');
    const liar = w.replicas.get('older')!.person; // a member, so only the read-only mode stands in the way
    const command = buildCommand(coreRegistry(), {
      local: localOf(liar), projectId: w.host.state.projectId, authority: hello.authority, basisSeq: hello.basis, type: 'resource.declare',
      payload: { resourceId: randomId(w.random, 'res'), kind: 'doc', name: 'y', scopeId: PROJECT_SCOPE }, now: w.net.clock.now, random: w.random,
    });
    const envelope = encodeEnvelope(signCommand(command, liar.devices[0]!, liar.delegations.get(liar.devices[0]!.deviceId)!));
    const reply = await raw.request({ t: 'command', envelope: toB64url(envelope) });
    expect(reply.outcome).toMatchObject({ status: 'refused', code: 'read-only' });
  });

  it('a peer that sends anything before negotiating is disconnected; so is a host that streams first', async () => {
    const w = new World('a43-first');
    w.createHost(w.person('Owner'));
    for (const first of [{ t: 'subscribe' }, { t: 'command', envelope: 'AAAA' }]) {
      const raw = new RawPeer(w, w.net.node(w.person('Rude').devices[0]!.deviceId, `/sim/rude-${first.t}`));
      await raw.connect();
      expect(raw.connected).toBe(true);
      raw.fire(first).catch(() => {});
      await w.net.run(100);
      expect(raw.connected).toBe(false);
    }
    const raw = new RawPeer(w, w.net.node(w.person('Acker').devices[0]!.deviceId, '/sim/acker'));
    await raw.connect();
    await raw.node.send(w.hostNode.localPeer, 'events', canonicalBytes({ t: 'ack', sub: 'abcdefgh', pos: 1 }));
    await w.net.run(100);
    expect(raw.connected).toBe(false);

    // the other way round: a "host" that sends a stream before answering the greeting is cut off by the replica
    const fakeHost = w.person('Fake host');
    const fakeNode = w.net.node(fakeHost.devices[0]!.deviceId, '/sim/fake-host');
    fakeNode.onConnect((peer) => { void fakeNode.send(peer, 'events', canonicalBytes({ t: 'synced', sub: 'abcdefgh', pos: 1 })); });
    fakeNode.onRequest('control', () => new Promise<Uint8Array>(() => {}));
    const guestPerson = w.person('Guest');
    const s = new ReplicaSession({
      transport: w.net.node(guestPerson.devices[0]!.deviceId, '/sim/guest'), store: new MemoryReplicaStore(), clock: () => w.net.clock.now, random: seededRandom('g'),
      local: localOf(guestPerson), app: 't', project: { projectId: w.host.state.projectId, host: { peerId: fakeNode.localPeer, addrs: ['/sim/fake-host'] } },
    });
    s.start();
    await w.net.run(200);
    expect(s.status().lastError?.code).toBe('off-protocol');
    expect(w.net.link(fakeNode.localPeer, guestPerson.devices[0]!.deviceId)).toBeUndefined();
  });

  it('events of a type this build does not know are kept in the copy and noted, never dropped', async () => {
    const registry = coreRegistry().register(defineCommand({
      type: 'note.add', payload: z.object({ text: z.string().max(200) }).strict(),
      target: (_p, c) => ({ type: 'note', id: c.commandId }), decide: ({ payload }) => ({ ok: true, event: { payload } }), reduce: () => {},
    }));
    const w = new World('a43-unknown');
    w.createHost(w.person('Owner'), { registry });
    const g = await w.join('guest', w.person('Guest'), 'viewer');
    w.host.submitLocal('note.add', { text: 'a record from a newer build' });
    await w.net.settle(() => g.session.copyItems.some((i) => i.k === 'event' && i.event.type === 'note.add'));
    expect(g.session.state).toBe('connected');
    expect(g.session.status().notes.join(' ')).toContain('note.add');
    expect(JSON.stringify(g.store.load().items)).toContain('a record from a newer build');
  });
});

describe('refusals the replica must show rather than crash on', () => {
  it('an unknown code from a newer host is kept waiting and shown, then tried again with the same bytes', async () => {
    const w = new World('seam');
    w.createHost(w.person('Owner'));
    const person = w.person('Guest');
    const g = await w.join('guest', person, 'contributor');
    let next: Record<string, unknown> | null = null;
    w.hostNode.replyFilter = (channel, reply) => {
      const parsed = json(reply);
      if (channel !== 'control' || parsed.t !== 'outcome' || !next) return reply;
      const swapped = next;
      next = null;
      return canonicalBytes({ t: 'outcome', outcome: swapped });
    };
    // the command's own event would prove it accepted whatever the answer said: hold the stream back, so the answer is all it has
    const holdStream = () => { w.net.filter = (c) => !(c.to === g.node.localPeer && c.channel === 'events'); };
    holdStream();
    // a code this build has never heard of: kept waiting, shown with its code, tried again later
    next = { status: 'refused', code: 'quota-exceeded', detail: 'The project is over a limit this version does not know.', reconcile: false, retryAfterMs: 2000 };
    const a = g.session.submit('resource.declare', { resourceId: randomId(w.random, 'res'), kind: 'doc', name: 'a.md', scopeId: PROJECT_SCOPE });
    await w.net.run(200);
    expect(g.session.commands.find((e) => e.key === a.commandKey)).toMatchObject({ durability: 'queued', reason: { code: 'quota-exceeded' } });
    expect(g.session.status().lastError?.code).toBe('quota-exceeded');
    expect(g.session.state).toBe('connected');
    await w.net.settle(() => outboxSettledFor(g, a.commandKey));
    expect(g.session.commands.find((e) => e.key === a.commandKey)!.durability).toBe('accepted');
    w.net.filter = null;
    await w.net.settle(() => g.session.state === 'connected' && copyMatchesHost(w, g), 60_000);
    expect(w.host.log.events(0, 1000).filter((e) => e.commandKey && dedupKeyOf(e.commandKey) === a.commandKey)).toHaveLength(1);
  });

  it('floor-too-low: a restore elsewhere voids this device; re-issued above the floor, the same commands go through with a new delegation', async () => {
    const w = new World('floor');
    w.createHost(w.person('Owner'));
    const person = w.person('Guest');
    const requests: FloorRequest[] = [];
    const laptop = await w.join('laptop', person, 'contributor', { onFloorTooLow: (r) => requests.push(r) });
    const laptopDevice = person.devices[0]!.deviceId;
    // the laptop is offline and composes a command
    w.net.partition(laptop.node.localPeer, w.hostNode.localPeer);
    const queued = laptop.session.submit('resource.declare', { resourceId: randomId(w.random, 'res'), kind: 'doc', name: 'Written offline.md', scopeId: PROJECT_SCOPE });
    // meanwhile the person restores their key from a backup on a new device: a floor above every statement they signed
    const desktopIndex = w.addDevice(person), desktopDevice = person.devices[desktopIndex]!.deviceId;
    const restore = beginRestoredIdentity(person.key, { knownSeq: person.seq, device: desktopDevice, now: w.net.clock.now });
    person.delegations.set(desktopDevice, restore.delegation);
    person.seq = restore.nextSeq - 1;
    const desktop = w.addReplica('desktop', person, { project: { projectId: w.host.state.projectId, host: { peerId: w.hostNode.localPeer, addrs: ['/sim/host'] } } }, desktopIndex);
    await w.net.settle(() => desktop.session.state === 'connected');
    const revoke = desktop.session.submit('device.revoke', { revocation: restore.revocation });
    await w.net.settle(() => outboxSettledFor(desktop, revoke.commandKey));
    const floor = w.host.state.revocations[person.key.personId]!.floorSeq;
    // the laptop comes back: below the floor, it gets its own state with the number, and the identity service is asked
    w.net.heal(laptop.node.localPeer, w.hostNode.localPeer);
    await w.net.settle(() => laptop.session.state === 'floor-too-low');
    expect(laptop.session.status().lastError).toMatchObject({ code: 'floor-too-low', floor });
    expect(laptop.session.status().label).toContain('issue a new one');
    // with the person-signed statement that set the floor (package 2D's fix pass): the replica checked it before asking
    expect(requests).toEqual([{ projectId: w.host.state.projectId, personId: person.key.personId, deviceId: laptopDevice, floor, statement: restore.revocation }]);
    expect(['local', 'queued']).toContain(laptop.session.commands.find((e) => e.key === queued.commandKey)!.durability);
    // the holder of the person key re-issues above that floor (the core's reissueAboveFloor); the replica tries again
    const reissued = reissueAboveFloor(person.key, { knownFloor: requests[0]!.floor, device: laptopDevice, now: w.net.clock.now });
    laptop.session.retry({ delegation: reissued.delegation, revocation: reissued.revocation });
    await w.net.settle(() => laptop.session.state === 'connected' && outboxSettled(laptop));
    // the command written offline is accepted once, with the bytes it was signed with then (a new delegation, not a new command)
    const entry = laptop.session.commands.find((e) => e.key === queued.commandKey)!;
    expect(entry.durability).toBe('accepted');
    const events = w.host.log.events(0, 1000).filter((e) => e.commandKey && dedupKeyOf(e.commandKey) === queued.commandKey);
    expect(events.map((e) => e.commandKey)).toEqual([eventCommandKey(queued.commandKey, entry.hash!)]);
    expect(events[0]!.actor.delegationSeq).toBe(reissued.nextSeq - 1);
    // the re-issued floor voids every delegation under it, the restored desktop's included: it now needs the same
    await w.net.settle(() => desktop.session.state === 'floor-too-low');
    expect(desktop.session.status().lastError?.floor).toBe(w.host.state.revocations[person.key.personId]!.floorSeq);
  });
});

describe('a floor is believed only from the person\'s own signature (package 2D\'s fix pass)', () => {
  it('a host naming a floor with no statement, another person\'s, or one for another number changes nothing and is shown as a refusal', async () => {
    const w = new World('floor-unverified');
    w.createHost(w.person('Owner'));
    const person = w.person('Guest');
    const requests: FloorRequest[] = [];
    const laptop = await w.join('laptop', person, 'contributor', { onFloorTooLow: (r) => requests.push(r) });
    const other = w.person('Other');
    const othersFloor = beginRestoredIdentity(other.key, { knownSeq: other.seq, device: other.devices[0]!.deviceId, now: w.net.clock.now }).revocation;
    const ownFloor = beginRestoredIdentity(person.key, { knownSeq: person.seq, device: w.person('Spare').devices[0]!.deviceId, now: w.net.clock.now }).revocation;
    const attempts: Array<{ floor: number; floorStatement?: unknown }> = [
      { floor: 2 ** 40 },
      { floor: 2 ** 40, floorStatement: othersFloor },
      // the person's own statement, but the host names a higher number than it says
      { floor: 2 ** 45, floorStatement: ownFloor },
    ];
    for (const attempt of attempts) {
      // the next subscription is answered with a refusal below a floor
      w.hostNode.replyFilter = (channel, reply) => {
        if (channel !== 'control' || json(reply).t !== 'subscribed') return reply;
        w.hostNode.replyFilter = null;
        return canonicalBytes({ t: 'refused', code: 'floor-too-low', detail: 'Below a floor.', reconcile: false, ...attempt });
      };
      w.net.partition(laptop.node.localPeer, w.hostNode.localPeer);
      await w.net.run(2000);
      w.net.heal(laptop.node.localPeer, w.hostNode.localPeer);
      await w.net.settle(() => laptop.session.state === 'delegation-refused' && laptop.session.status().lastError?.code === 'floor-unverified');
      expect(requests).toEqual([]);
      laptop.session.retry({});
      await w.net.settle(() => laptop.session.state === 'connected');
    }
  });
});

const outboxSettledFor = (h: { session: ReplicaSession }, key: string) => ['accepted', 'rejected'].includes(h.session.commands.find((e) => e.key === key)?.durability ?? '');

describe('the host throttles what non-members may try', () => {
  // third fix pass, item 6: a proven guest is let go at its first strike and nothing is kept by its peer id, where the
  // earlier version of this test counted strikes per peer id up to a ban (a table a stranger fills with fresh keys)
  it('a wrong secret ends the proven connection (at once on anything more it sends), with nothing kept about it', async () => {
    const w = new World('abuse-redeem');
    w.createHost(w.person('Owner'), { limits: { redeemPerPeer: 1 } });
    const inv = w.invite('contributor');
    const attacker = w.person('Attacker');
    const raw = new RawPeer(w, w.net.node(attacker.devices[0]!.deviceId, '/sim/attacker'));
    const attempt = async (hello: Record<string, any>, i: number) => {
      const command = buildCommand(coreRegistry(), {
        local: localOf(attacker), projectId: w.host.state.projectId, authority: hello.authority, basisSeq: hello.basis, type: 'invite.redeem',
        payload: { invitationId: inv.invitationId, secret: toB64url(seededRandom(`guess${i}`)(32)), label: 'Attacker' }, now: w.net.clock.now, random: w.random,
      });
      const envelope = encodeEnvelope(signCommand(command, attacker.devices[0]!, attacker.delegations.get(attacker.devices[0]!.deviceId)!));
      const reply: Record<string, any> = await raw.request({ t: 'command', envelope: toB64url(envelope) }).catch(() => ({ outcome: { code: 'no-answer' } }));
      return reply.outcome?.code ?? reply.code;
    };
    const answers: string[] = [];
    for (let round = 0; round < 3; round++) {
      await raw.connect();
      // only a device that proved it holds the secret reaches a redeem; this one then sends a wrong one
      expect((await raw.prove(inv.payload)).t).toBe('proven');
      const hello = await raw.request({ t: 'hello', projectId: w.host.state.projectId, offer: coreOffer('raw') });
      answers.push(await attempt(hello, round));
      // anything more it sends ends the connection at once; otherwise the tick does
      if (round === 0) answers.push(await attempt(hello, 10));
      await w.net.run(1000);
      expect(raw.connected).toBe(false);
    }
    // the second attempt on the struck connection is not answered: the connection ends as it arrives
    expect(answers).toEqual(['invitation-invalid', 'no-answer', 'invitation-invalid', 'invitation-invalid']);
    // struck, let go, and still admitted: nothing is kept by its peer id
    expect(w.host.admits(attacker.devices[0]!.deviceId)).toBe(true);
    expect(w.host.recordCounts()).toMatchObject({ strikes: 0, bans: 0, buckets: 0, redeemPerPeer: 0 });
    expect(w.host.status().counters.strikes).toBeGreaterThanOrEqual(3);
    // nothing about the attempts was stored for them
    expect(w.hostStore.outcomeCount).toBe(w.hostStore.eventCount);
  });
});
