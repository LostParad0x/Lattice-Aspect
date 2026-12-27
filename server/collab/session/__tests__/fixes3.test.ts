import { describe, expect, it } from 'vitest';
import { PROJECT_SCOPE, type DeviceId } from '../../../../shared/collab/ids.js';
import { canonicalBytes, hmac, toB64url, utf8 } from '../../core/bytes.js';
import { CORE_COMMANDS } from '../../core/commands.js';
import { createDelegation, createDeviceKey, createPersonKey, signBytes, signStatement } from '../../core/identity.js';
import { invitationSecretHash } from '../../core/invitations.js';
import { coreOffer } from '../../core/negotiate.js';
import { seededRandom } from '../../core/__tests__/fixtures.js';
import { MemoryHostMetaStore, type HostMeta } from '../host.js';
import { invitationRedeemSecret, proveInvitation } from '../invitation.js';
import { MemoryReplicaStore, ReplicaSession, type OutboxEntry } from '../replica.js';
import { CORE_GATED_TYPES } from '../visible.js';
import { RawPeer, World, copyMatchesHost, localOf, outboxSettled, randomId } from './sim.js';

// Package 2C, third fix pass (2026-11-22): one `describe` per review item, each with a test that failed before its fix.
// The recurring defect (a member learning that hidden activity happened) is tested as a property in property.test.ts.

const json = (bytes: Uint8Array) => JSON.parse(Buffer.from(bytes).toString('utf8')) as Record<string, any>;
const declare = (w: World, name: string, scopeId: string = PROJECT_SCOPE) => ({ resourceId: randomId(w.random, 'res'), kind: 'doc', name, scopeId });
const STATEMENT_DOMAIN = 'lattice-collab/statement/v1\n';
const DOOR_PROOF_DOMAIN = 'lattice-collab/invitation-door-proof/v3\n';
const median = (xs: number[]) => [...xs].sort((a, b) => a - b)[Math.floor(xs.length / 2)]!;

/** The host's request handler, called directly: its answer even when it also ends the connection, and how long it took. */
const handler = (w: World) => w.host as unknown as { onControlRequest(peer: string, body: Uint8Array): Uint8Array };

/** A member driven by hand: joined through a replica, which is then closed, leaving its connection to the raw peer. */
async function memberRaw(w: World, name: string, role: 'viewer' | 'contributor' | 'maintainer') {
  const person = w.person(name);
  const h = await w.join(name, person, role);
  h.stopTicks();
  h.session.close();
  const raw = new RawPeer(w, h.node);
  const hello = await raw.request({ t: 'hello', projectId: w.host.state.projectId, offer: coreOffer('raw') });
  return { person, raw, hello, node: h.node, delegation: person.delegations.get(person.devices[0]!.deviceId)! };
}

/** A restricted scope only the owner holds, with one resource in it. */
function hiddenScope(w: World, seed: string): { scope: string; resource: string } {
  const r = seededRandom(seed);
  const scope = randomId(r, 'scope'), resource = randomId(r, 'res');
  w.host.submitLocal('scope.set', { scopeId: scope, label: 'Hidden', restricted: true, overrides: [] });
  w.host.submitLocal('resource.declare', { resourceId: resource, kind: 'doc', name: 'hidden', scopeId: scope });
  return { scope, resource };
}
const hiddenEvents = (w: World, hidden: { resource: string }, n: number) => { for (let i = 0; i < n; i++) w.host.submitLocal('resource.update', { resourceId: hidden.resource, name: `hidden ${i}` }); };

/** The snap-end cursors that reached a peer since a moment. */
function snapCursors(w: World, peer: string, since: number): string[] {
  return w.net.captured.filter((c) => c.to === peer && c.at >= since && c.channel === 'events').flatMap((c) => (json(c.bytes).items ?? []) as Array<Record<string, any>>).filter((i) => i.k === 'snap-end').map((i) => i.cursor as string);
}

/** Stops the stream to one peer (deliveries and stream notices), so an answer is tested before its event can settle it. */
const holdEvents = (w: World, peer: string) => { w.net.filter = (c) => !(c.to === peer && c.channel === 'events'); };

describe('1. a reused snapshot and a rebuilt one say nothing about hidden activity', () => {
  /** A viewer subscribes twice with no cursor; between the two, hidden events happen or not. */
  async function twice(hidden: boolean) {
    const w = new World('fix3-1');
    w.createHost(w.person('Owner'));
    const secret = hiddenScope(w, 'fix3-1-hidden');
    const m = await memberRaw(w, 'Viewer', 'viewer');
    const from = w.net.clock.now, before = w.host.workFor(m.person.key.personId);
    await m.raw.request({ t: 'subscribe', sub: 'first-sub-0001', delegation: m.delegation, cursor: null, window: 64 });
    await w.net.run(500);
    if (hidden) hiddenEvents(w, secret, 25);
    await w.net.run(2000);
    await m.raw.request({ t: 'subscribe', sub: 'second-sub-002', delegation: m.delegation, cursor: null, window: 64 });
    await w.net.run(500);
    const after = w.host.workFor(m.person.key.personId);
    return { cursors: snapCursors(w, m.node.localPeer, from), built: after.snapshotsBuilt - before.snapshotsBuilt, reused: after.snapshotsReused - before.snapshotsReused, read: after.eventsRead - before.eventsRead };
  }

  it('the reviewer\'s sequence: two cursorless subscriptions give the same cursor bytes and the same work, whatever happened out of sight', async () => {
    const quiet = await twice(false), busy = await twice(true);
    expect(quiet.cursors).toHaveLength(2);
    // before the fix: the same cursor when nothing hidden happened (reused), another when it did (rebuilt, a fresh nonce)
    expect(busy.cursors[1]).toBe(busy.cursors[0]);
    expect(quiet.cursors[1]).toBe(quiet.cursors[0]);
    expect(busy.cursors).toEqual(quiet.cursors);
    expect(busy).toEqual(quiet);
    // the join's own subscription built it; both of these reused it, whatever happened out of sight
    expect(busy.built + busy.reused).toBe(2);
  });
});

describe('2. an invitation is proved with its secret alone, and one secret holds one place', () => {
  it('nothing in the log or the host\'s state (the stored hash, the redeem key) makes a proof; the second pass\'s proof from the hash is refused', async () => {
    const w = new World('fix3-2-proof');
    w.createHost(w.person('Owner'));
    // a manager receives the invitation's event, hash and all
    const manager = await w.join('manager', w.person('Manager'), 'maintainer');
    w.host.submitLocal('member.grant.set', { personId: manager.person.key.personId, capability: 'members.manage', granted: true });
    await w.net.run(1000);
    const inv = w.invite('contributor');
    await w.net.run(1000);
    const stored = w.host.state.invitations[inv.invitationId]!.secretHash;
    expect(w.net.bytesTo(manager.node.localPeer)).toContain(stored);
    // the log keeps the hash of the redeem key, not of the secret in the text
    const projectId = w.host.state.projectId, host = w.hostNode.localPeer;
    expect(stored).toBe(invitationSecretHash(projectId, inv.invitationId as never, invitationRedeemSecret(inv.payload)));
    expect(stored).not.toBe(invitationSecretHash(projectId, inv.invitationId as never, inv.payload.secret));
    const transcript = (guest: string, nonce: string) => Buffer.concat([Buffer.from(`${projectId}\n${inv.invitationId}\n${host}\n${guest}\n`), Buffer.from(nonce, 'base64url')]);
    const attempts: Array<[string, (guest: string, nonce: string) => Record<string, unknown>]> = [
      // the second pass's construction, made from the stored hash alone (what it accepted): an HMAC keyed by a key derived from it
      ['the old proof from the hash', (guest, nonce) => {
        const key = hmac(new Uint8Array(Buffer.from(stored, 'hex')), utf8('lattice-collab/stranger-proof-key/v1\n'));
        return { t: 'prove', invitationId: inv.invitationId, proof: toB64url(hmac(key, utf8('lattice-collab/stranger-proof/v1\n'), utf8(`${projectId}\n${inv.invitationId}\n${host}\n${guest}\n`), Buffer.from(nonce, 'base64url'))) };
      }],
      // the hash's bytes presented as the key, signed by a key of one's own
      ['the hash as the key', (guest, nonce) => {
        const own = createPersonKey(seededRandom(`own-${guest}`));
        return { t: 'prove', invitationId: inv.invitationId, key: toB64url(Buffer.from(stored, 'hex')), proof: toB64url(signBytes(own.seed, DOOR_PROOF_DOMAIN, transcript(guest, nonce))) };
      }],
      // the redeem key itself (the host learns it from proofs and redeems), with a signature it cannot make
      ['the redeem key, signed by another key', (guest, nonce) => {
        const own = createPersonKey(seededRandom(`sig-${guest}`));
        return { t: 'prove', invitationId: inv.invitationId, key: invitationRedeemSecret(inv.payload), proof: toB64url(signBytes(own.seed, DOOR_PROOF_DOMAIN, transcript(guest, nonce))) };
      }],
    ];
    for (const [i, [name, make]] of attempts.entries()) {
      const p = w.person(`Attacker ${i}`), raw = new RawPeer(w, w.net.node(p.devices[0]!.deviceId, `/sim/attacker-${i}`));
      expect(await raw.connect()).toBe(true);
      const door = await raw.door();
      const reply = await raw.request(make(p.devices[0]!.deviceId, door.nonce)).catch(() => ({ t: 'lost' }));
      expect(reply.t, name).not.toBe('proven');
    }
    // the guest, with the secret, proves and joins
    const guest = w.addReplica('guest', w.person('Guest'), { invitation: inv.text });
    await w.net.settle(() => guest.session.state === 'connected');
    // and neither the secret nor the redeem key is anywhere in the host's state
    expect(JSON.stringify(w.host.state)).not.toContain(inv.payload.secret);
    expect(JSON.stringify(w.host.state)).not.toContain(invitationRedeemSecret(inv.payload));
  });

  it('the reviewer\'s sequence: fresh device keys proving one invitation all along hold one place, and a member\'s second device and another guest still get in', async () => {
    const w = new World('fix3-2-slots');
    w.createHost(w.person('Owner'));
    const host = w.hostNode.localPeer;
    const member = w.person('Member');
    await w.join('first', member, 'contributor');
    const held = w.invite('viewer'), other = w.invite('viewer');
    const project = { projectId: w.host.state.projectId, host: { peerId: host, addrs: ['/sim/host'] } };
    // whoever holds `held`'s secret proves it from a fresh device key every 250 ms, never greeting, never redeeming
    const attackers = new Set<string>();
    let made = 0, proven = 0, maxHeld = 0, refusedAtGate = 0;
    const stop = w.net.every(250, () => {
      const key = createDeviceKey(seededRandom(`fresh-${made++}`));
      attackers.add(key.deviceId);
      if (!w.host.admits(key.deviceId)) refusedAtGate++;
      const raw = new RawPeer(w, w.net.node(key.deviceId, `/sim/fresh-${made}`));
      void raw.node.connect(host, ['/sim/host']).then(async () => {
        const door = json(await raw.fire({ t: 'door' }));
        const reply = json(await raw.fire({ t: 'prove', invitationId: held.invitationId, ...proveInvitation(held.payload, { host, guest: key.deviceId, nonce: door.nonce }) }));
        if (reply.t === 'proven') proven++;
      }).catch(() => {});
      const holding = w.host.status().peers.filter((p) => attackers.has(p.peer) && p.phase !== 'presenting').length;
      maxHeld = Math.max(maxHeld, holding);
    });
    await w.net.run(60_000);
    // meanwhile a member's never-seen second device, and a guest with another invitation, come in
    const second = w.addReplica('second', member, { project }, w.addDevice(member));
    const guest = w.addReplica('guest', w.person('Guest'), { invitation: other.text });
    await w.net.settle(() => second.session.state === 'connected' && guest.session.state === 'connected', 60_000);
    await w.net.run(60_000);
    stop();
    expect(made).toBeGreaterThan(400);
    // before the fix: every non-member slot held by proven devices of this one invitation, and the gate closed to everyone
    expect(maxHeld).toBeLessThanOrEqual(1);
    expect(proven).toBeGreaterThan(0);
    expect(refusedAtGate).toBe(0);
    expect(copyMatchesHost(w, second) && copyMatchesHost(w, guest)).toBe(true);
  }, 60_000);
});

describe('3. the door does not tell a stranger who is or was a member', () => {
  it('every presented delegation costs exactly one verification, in about the same time, and the answers are the same bytes', async () => {
    const w = new World('fix3-3');
    w.createHost(w.person('Owner'));
    const member = await w.join('member', w.person('Member'), 'contributor');
    const memberId = member.person.key.personId;
    const stranger = createPersonKey(seededRandom('fix3-3-stranger'));
    const forged = (personId: string, device: DeviceId) => {
      const body = canonicalBytes({ v: 1, kind: 'device-delegation', personId, deviceId: device, seq: 1, notBefore: w.net.clock.now - 60_000, notAfter: null });
      return { body: toB64url(body), signature: toB64url(signBytes(stranger.seed, STATEMENT_DOMAIN, body)) };
    };
    const cases: Array<[string, (device: DeviceId, i: number) => Record<string, unknown>]> = [
      ['forged, naming a member', (d) => forged(memberId, d)],
      ['forged, naming nobody', (d, i) => forged(createPersonKey(seededRandom(`nobody-${i}`)).personId, d)],
      ['signed, by someone who never was a member', (d) => signStatement(stranger, { v: 1, kind: 'device-delegation', personId: stranger.personId, deviceId: d, seq: 1, notBefore: w.net.clock.now - 60_000, notAfter: null })],
      ['malformed', () => ({ body: toB64url(utf8('{"not":"a delegation"}')), signature: 'A'.repeat(86) })],
    ];
    const replies = new Set<string>(), times = new Map<string, number[]>();
    for (const [name, make] of cases) {
      for (let i = 0; i < 25; i++) {
        const key = createDeviceKey(seededRandom(`${name}-${i}`));
        const raw = new RawPeer(w, w.net.node(key.deviceId, `/sim/p-${name.length}-${i}`));
        expect(await raw.connect()).toBe(true);
        await raw.door();
        const before = w.host.status().counters;
        const body = canonicalBytes({ t: 'present', delegation: make(key.deviceId, i) });
        const started = performance.now();
        const reply = handler(w).onControlRequest(key.deviceId, body);
        times.set(name, [...(times.get(name) ?? []), performance.now() - started]);
        const after = w.host.status().counters;
        // before the fix: one verification for a delegation naming a member, none for one naming anyone else
        expect(after.delegationsVerified - before.delegationsVerified, name).toBe(1);
        expect(after.doorVerifications - before.doorVerifications, name).toBe(1);
        replies.add(Buffer.from(reply).toString('utf8'));
        await w.net.run(300); // the door's share refills
      }
    }
    expect(replies.size).toBe(1);
    expect(JSON.parse([...replies][0]!)).toMatchObject({ t: 'refused', code: 'not-proven' });
    // the reviewer measured 0.071 ms against 0.010 ms; each now does one signature verification
    const a = median(times.get('forged, naming a member')!), b = median(times.get('forged, naming nobody')!);
    expect(Math.max(a, b)).toBeLessThan(2.5 * Math.min(a, b) + 0.02);
  }, 60_000);
});

describe('4. a "may have been accepted" entry can be resolved', () => {
  it('discarded, or sent again as a new command with a new id while the old one stays as it was', async () => {
    const w = new World('fix3-4');
    w.createHost(w.person('Owner'), { limits: { basisGenerationMs: 60_000 } });
    const g = await w.join('guest', w.person('Guest'), 'contributor');
    // a command the host checks and stores an answer for (a rejection, so no event will ever settle it), whose answer is
    // lost, then two generations: "may have been accepted" (the first pass's item 10)
    const outcomes = w.hostStore.outcomeCount;
    const a = g.session.submit('resource.update', { resourceId: randomId(w.random, 'res'), name: 'nothing there' });
    await w.net.settle(() => w.hostStore.outcomeCount > outcomes, 10_000, 1);
    w.net.partition(g.node.localPeer, w.hostNode.localPeer);
    await w.net.run(100);
    for (let i = 0; i < 2; i++) {
      w.host.submitLocal('resource.declare', declare(w, `gen-${i}.md`));
      await w.net.run(61_000);
    }
    w.net.heal(g.node.localPeer, w.hostNode.localPeer);
    await w.net.settle(() => g.session.state === 'connected' && outboxSettled(g));
    const entry = g.session.commands.find((e) => e.key === a.commandKey)!;
    expect(entry.durability).toBe('reconcile');
    const copyOf = structuredClone(entry);
    // sent again as new: a new key, its own answer (the resource still does not exist), and the old entry as it was
    const again = g.session.resend(a.commandKey);
    expect(again.commandKey).not.toBe(a.commandKey);
    await w.net.settle(() => outboxSettled(g));
    expect(g.session.commands.find((e) => e.key === again.commandKey)).toMatchObject({ durability: 'rejected', reason: { code: 'unknown-resource' } });
    expect(g.session.commands.find((e) => e.key === a.commandKey)).toEqual(copyOf);
    // before the fix: discardDraft took only rejected drafts, so a reconcile entry could never go
    expect(g.session.discardDraft(a.commandKey)).toBe(true);
    expect(g.session.commands.find((e) => e.key === a.commandKey)).toBeUndefined();
    expect(g.store.load().outbox.find((e) => e.key === a.commandKey)).toBeUndefined();
    expect(() => g.session.resend('no/such')).toThrow(expect.objectContaining({ code: 'not-a-draft' }));
  }, 60_000);

  it('a reconcile entry from the store is discarded, or resent once as new', async () => {
    const w = new World('fix3-4-store');
    w.createHost(w.person('Owner'));
    const g = await w.join('guest', w.person('Guest'), 'contributor');
    const c = g.session.submit('resource.declare', declare(w, 'Doubt.md'));
    await w.net.settle(() => outboxSettled(g));
    // the state a too-old answer after a lost one leaves (fix pass, item 10), put in the store and loaded by a restart
    const entry = g.store.load().outbox.find((e) => e.key === c.commandKey)!;
    const doubt: OutboxEntry = { ...entry, key: `${entry.key.split('/')[0]}/doubtful-command-1`, commandId: 'doubtful-command-1', seq: entry.seq + 1, durability: 'reconcile', reason: { code: 'too-old', detail: 'May have been accepted.' }, payload: declare(w, 'Doubt again.md'), command: null, signature: null };
    g.store.putCommand(doubt);
    const second: OutboxEntry = { ...doubt, key: `${entry.key.split('/')[0]}/doubtful-command-2`, commandId: 'doubtful-command-2', seq: entry.seq + 2 };
    g.store.putCommand(second);
    w.restartReplica('guest');
    const h = w.replicas.get('guest')!;
    await w.net.settle(() => h.session.state === 'connected');
    // before the fix: false, and the entry stayed for ever
    expect(h.session.discardDraft(doubt.key)).toBe(true);
    const again = h.session.resend(second.key);
    await w.net.settle(() => outboxSettled(h));
    expect(h.session.commands.find((e) => e.key === again.commandKey)).toMatchObject({ durability: 'accepted' });
    expect(h.session.commands.find((e) => e.key === second.key)).toMatchObject({ durability: 'reconcile' });
    expect(Object.values(w.host.state.resources).filter((r) => r.name === 'Doubt again.md')).toHaveLength(1);
  });
});

describe('5. introduced devices count toward their person, and only their own make room', () => {
  it('one member presenting device after device is refused at the limit, and nobody else\'s introduced device is pushed out', async () => {
    const w = new World('fix3-5');
    w.createHost(w.person('Owner'), { limits: { devicesPerPerson: 3 } });
    const alice = w.person('Alice'), bob = w.person('Bob');
    await w.join('alice', alice, 'contributor');
    await w.join('bob', bob, 'contributor');
    const project = { projectId: w.host.state.projectId, host: { peerId: w.hostNode.localPeer, addrs: ['/sim/host'] } };
    const aliceSecond = w.addReplica('alice-2', alice, { project }, w.addDevice(alice));
    await w.net.settle(() => aliceSecond.session.state === 'connected');
    const aliceDevice = alice.devices[1]!.deviceId;
    w.restartReplica('alice-2', true);
    // Bob presents one new device after another, each disconnecting after it was let in
    const answers: string[] = [];
    for (let i = 0; i < 5; i++) {
      const device = bob.devices[w.addDevice(bob)]!;
      const delegation = createDelegation(bob.key, { deviceId: device.deviceId, seq: ++bob.seq, notBefore: w.net.clock.now - 60_000 });
      const raw = new RawPeer(w, w.net.node(device.deviceId, `/sim/bob-${i}`));
      await raw.connect();
      answers.push((await raw.present(delegation)).t === 'proven' ? 'in' : 'refused');
      raw.node.disconnect(w.hostNode.localPeer);
      await w.net.run(100);
    }
    // before the fix: a disconnected introduced device did not count, so all five came in
    expect(answers).toEqual(['in', 'in', 'refused', 'refused', 'refused']);
    const introduced = (w.hostMeta.load() as HostMeta).introduced ?? {};
    expect(introduced[aliceDevice]?.personId).toBe(alice.key.personId);
    expect(Object.values(introduced).filter((e) => e.personId === bob.key.personId).length).toBeLessThanOrEqual(3);
    expect(w.host.admits(aliceDevice)).toBe(true);
  });
});

describe('6. a proven guest\'s strikes belong to its connection', () => {
  it('proven devices that never greet are let go with nothing kept by their peer ids', async () => {
    const w = new World('fix3-6');
    w.createHost(w.person('Owner'), { limits: { helloDeadlineMs: 1000 } });
    const inv = w.invite('viewer');
    for (let i = 0; i < 20; i++) {
      const raw = new RawPeer(w, w.net.node(createDeviceKey(seededRandom(`silent-${i}`)).deviceId, `/sim/silent-${i}`));
      await raw.connect();
      expect((await raw.prove(inv.payload)).t).toBe('proven');
      await w.net.run(1600);
      expect(raw.connected).toBe(false);
    }
    // before the fix: a strike record for each of the 20 peer ids
    expect(w.host.recordCounts()).toMatchObject({ strikes: 0, bans: 0, buckets: 0 });
    expect(w.host.status().counters.strikes).toBeGreaterThanOrEqual(20);
  });
});

/** A replica store whose next `putCommand` matching `when` throws once. */
class FailingStore extends MemoryReplicaStore {
  when: ((entry: OutboxEntry) => boolean) | null = null;
  override putCommand(entry: OutboxEntry): void {
    if (this.when?.(entry)) { this.when = null; throw new Error('the disk is full'); }
    super.putCommand(entry);
  }
}

describe('7. an answer is written to the store before memory changes', () => {
  it('a store that refuses the write of an answer leaves the command as it was, in memory as on disk', async () => {
    const w = new World('fix3-7');
    w.createHost(w.person('Owner'));
    const inv = w.invite('contributor');
    const person = w.person('Guest'), store = new FailingStore();
    const node = w.net.node(person.devices[0]!.deviceId, '/sim/guest');
    const session = new ReplicaSession({ transport: node, store, clock: () => w.net.clock.now, random: seededRandom('fix3-7-guest'), local: localOf(person), app: 't', invitation: inv.text });
    w.net.every(500, () => session.tick());
    session.start();
    await w.net.settle(() => session.state === 'connected');
    const same = (key: string) => session.commands.find((e) => e.key === key)!.durability === store.load().outbox.find((e) => e.key === key)!.durability;
    // settle: the write of "accepted" fails once
    store.when = (e) => e.durability === 'accepted';
    const c = session.submit('resource.declare', declare(w, 'Stored first.md'));
    await w.net.run(200);
    // before the fix: memory said accepted while the store still said sent
    expect(same(c.commandKey)).toBe(true);
    // a passing refusal whose write fails (its event held back, so the refusal is what is answered first)
    holdEvents(w, node.localPeer);
    w.hostNode.replyFilter = (channel, reply) => (channel === 'control' && json(reply).t === 'outcome'
      ? canonicalBytes({ t: 'outcome', outcome: { status: 'refused', code: 'busy', detail: 'Later.', reconcile: false, retryAfterMs: 5000 } }) : reply);
    store.when = (e) => e.durability === 'queued';
    const d = session.submit('resource.declare', declare(w, 'Queued.md'));
    // the answer, before the next tick sends the same bytes again
    await w.net.run(20);
    w.hostNode.replyFilter = null;
    w.net.filter = null;
    expect(session.commands.find((e) => e.key === d.commandKey)!.durability).toBe('sent');
    expect(same(d.commandKey)).toBe(true);
    await w.net.settle(() => session.commands.every((e) => e.durability === 'accepted'), 60_000);
    expect(same(c.commandKey) && same(d.commandKey)).toBe(true);
  }, 60_000);
});

describe('8. a known and an unknown invitation cost the same, and an ended one is told the truth after a restart', () => {
  it('one verification for a proof of a known invitation and of an unknown one', async () => {
    const w = new World('fix3-8-cost');
    w.createHost(w.person('Owner'));
    const inv = w.invite('viewer');
    const wrong = { ...inv.payload, secret: toB64url(seededRandom('wrong')(32)) };
    const unknown = { ...inv.payload, invitationId: `inv_${'0'.repeat(32)}` };
    const costs: number[] = [];
    for (const [i, payload] of [wrong, unknown].entries()) {
      const p = w.person(`P${i}`), raw = new RawPeer(w, w.net.node(p.devices[0]!.deviceId, `/sim/p${i}`));
      await raw.connect();
      const before = w.host.status().counters.doorVerifications;
      expect(await raw.prove(payload)).toMatchObject({ t: 'refused', code: 'invitation-invalid' });
      costs.push(w.host.status().counters.doorVerifications - before);
    }
    expect(costs).toEqual([1, 1]);
  });

  it('used, cancelled and expired invitations are refused as such across a host restart, never as "not valid"', async () => {
    const w = new World('fix3-8-restart');
    w.createHost(w.person('Owner'));
    const used = w.invite('viewer', { lifetimeMs: 3600_000 }), cancelled = w.invite('viewer', { lifetimeMs: 3600_000 }), expiring = w.invite('viewer', { lifetimeMs: 60_000 });
    const first = w.addReplica('first', w.person('First'), { invitation: used.text });
    await w.net.settle(() => first.session.state === 'connected');
    w.host.submitLocal('invite.cancel', { invitationId: cancelled.invitationId });
    // long past the second pass's ten-minute grace, then a restart: the host's memory of the ends is gone, the log's is not
    await w.net.run(20 * 60_000);
    w.restartHost();
    const ends: string[] = [];
    for (const [name, inv] of [['again', used], ['late', cancelled], ['slow', expiring]] as const) {
      // a guest whose clock is behind still tries an expired one, so the host's answer is what is tested
      const g = w.addReplica(name, w.person(name), { invitation: inv.text }, 0, name === 'slow' ? -19 * 60_000 : 0);
      await w.net.settle(() => ['invitation-used', 'invitation-cancelled', 'invitation-expired', 'invitation-refused'].includes(g.session.state));
      ends.push(g.session.state);
    }
    // before the fix: all three were invitation-refused ("not valid"), durably
    expect(ends).toEqual(['invitation-used', 'invitation-cancelled', 'invitation-expired']);
  }, 60_000);
});

describe('9. a host error after the event was appended leaves the command in doubt, not refused', () => {
  it('the replica keeps "unanswered" through a host-error reply, and the event settles it', async () => {
    const w = new World('fix3-9-replica');
    w.createHost(w.person('Owner'));
    const g = await w.join('guest', w.person('Guest'), 'contributor');
    let replaced = 0;
    holdEvents(w, g.node.localPeer);
    w.hostNode.replyFilter = (channel, reply) => {
      if (channel !== 'control' || json(reply).t !== 'outcome' || replaced > 0) return reply;
      replaced++;
      return canonicalBytes({ t: 'refused', code: 'host-error', detail: 'The host could not handle this request.', reconcile: false });
    };
    const c = g.session.submit('resource.declare', declare(w, 'Appended.md'));
    await w.net.run(30);
    w.hostNode.replyFilter = null;
    w.net.filter = null;
    expect(replaced).toBe(1);
    // before the fix: cleared, so a later too-old would have called an appended command "not accepted"
    expect(g.session.commands.find((e) => e.key === c.commandKey)).toMatchObject({ durability: 'queued', unanswered: true });
    await w.net.settle(() => outboxSettled(g));
    expect(g.session.commands.find((e) => e.key === c.commandKey)!.durability).toBe('accepted');
  });

  it('a host whose schedule cannot be saved after an append still answers the command accepted', async () => {
    const w = new World('fix3-9-host');
    let failing = false;
    w.hostMeta = new (class extends MemoryHostMetaStore { override save(meta: HostMeta): void { if (failing) throw new Error('the disk is full'); super.save(meta); } })();
    w.createHost(w.person('Owner'), { limits: { basisGenerationMs: 60_000 } });
    const g = await w.join('guest', w.person('Guest'), 'contributor');
    await w.net.run(2 * 61_000); // the schedule has used up every public event so far
    failing = true;
    const c = g.session.submit('resource.declare', declare(w, 'Public.md'));
    await w.net.settle(() => outboxSettled(g));
    failing = false;
    // before the fix: the answer was host-error (and the event reached the member only at the next tick)
    expect(g.session.commands.find((e) => e.key === c.commandKey)).toMatchObject({ durability: 'accepted', attempts: 1 });
    expect(w.net.bytesTo(g.node.localPeer)).not.toContain('"code":"host-error"');
  });
});

describe('10. the door has its own budget of verifications', () => {
  it('one device cycling forged presentations gets no more verifications than the door\'s share allows', async () => {
    const w = new World('fix3-10');
    w.createHost(w.person('Owner'), { limits: { doorPresentsPerSecond: 10, doorPresentBurst: 20 } });
    const stranger = createPersonKey(seededRandom('cycler'));
    const key = createDeviceKey(seededRandom('cycler-device'));
    const raw = new RawPeer(w, w.net.node(key.deviceId, '/sim/cycler'));
    const before = w.host.status().counters.doorVerifications;
    const started = w.net.clock.now;
    let tries = 0;
    while (w.net.clock.now - started < 10_000) {
      tries++;
      if (!raw.connected) await raw.connect();
      raw.fire({ t: 'door' }).catch(() => {});
      await w.net.run(5);
      const body = canonicalBytes({ v: 1, kind: 'device-delegation', personId: stranger.personId, deviceId: key.deviceId, seq: tries, notBefore: 0, notAfter: null });
      raw.fire({ t: 'present', delegation: { body: toB64url(body), signature: toB64url(signBytes(seededRandom(`x${tries}`)(32), STATEMENT_DOMAIN, body)) } }).catch(() => {});
      await w.net.run(5);
    }
    const verified = w.host.status().counters.doorVerifications - before;
    // before the fix: every cycle cost a verification (the reviewer measured 125 a second)
    expect(tries).toBeGreaterThan(200);
    expect(verified).toBeLessThanOrEqual(20 + 10 * 10 + 1);
    // a member's device presenting its real delegation afterwards comes in
    const member = w.person('Member');
    await w.join('member', member, 'viewer');
    const second = w.addReplica('second', member, { project: { projectId: w.host.state.projectId, host: { peerId: w.hostNode.localPeer, addrs: ['/sim/host'] } } }, w.addDevice(member));
    await w.net.settle(() => second.session.state === 'connected', 30_000);
  }, 60_000);
});

describe('the index lists only what a member is sent', () => {
  it('every core command type with a projection hook is one the index gates', () => {
    const hooked = CORE_COMMANDS.filter((c) => typeof (c as { project?: unknown }).project === 'function').map((c) => c.type).sort();
    expect(hooked).toEqual([...CORE_GATED_TYPES].sort());
  });

  it('a hidden grant in the project scope is never read for a member who holds none of its scopes', async () => {
    const w = new World('fix3-gate');
    w.createHost(w.person('Owner'));
    const secret = hiddenScope(w, 'fix3-gate-hidden');
    const m = await w.join('viewer', w.person('Viewer'), 'viewer');
    const personId = m.person.key.personId;
    w.restartReplica('viewer', true);
    const before = w.host.workFor(personId);
    for (let i = 0; i < 5; i++) w.host.submitLocal('grant.set', { grantId: randomId(seededRandom(`g${i}`), 'grant'), grantee: { kind: 'members' }, agents: 'all', actions: ['agent.run'], scopes: [secret.scope], duration: { kind: 'membership' } });
    w.host.submitLocal('resource.declare', declare(w, 'Public.md'));
    const again = w.bootReplica('viewer');
    await w.net.settle(() => again.session.state === 'connected' && copyMatchesHost(w, again));
    // the catch-up read the cursor's own event and the one public event, never the five grants it is not sent
    const after = w.host.workFor(personId);
    expect(after.eventsRead - before.eventsRead).toBe(2);
    expect(w.net.bytesTo(again.node.localPeer)).not.toContain(secret.scope);
  });
});
