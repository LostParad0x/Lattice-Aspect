import { describe, expect, it } from 'vitest';
import { z } from 'zod/v3';
import { PROJECT_SCOPE } from '../../../../shared/collab/ids.js';
import { SYNC_LIMITS } from '../../../../shared/collab/sync.js';
import { canonicalBytes, toB64url } from '../../core/bytes.js';
import { coreRegistry } from '../../core/commands.js';
import { encodeEnvelope, signCommand } from '../../core/envelope.js';
import { createDeviceKey, createRevocation } from '../../core/identity.js';
import { coreOffer } from '../../core/negotiate.js';
import { defineCommand } from '../../core/registry.js';
import { seededRandom, team } from '../../core/__tests__/fixtures.js';
import { CursorSealer, SEALED_CURSOR_CHARS } from '../cursor.js';
import { INVITATION_GRACE_MS } from '../host.js';
import { draftInvitation, encodeInvitationText, invitationCode, parseInvitationText } from '../invitation.js';
import { buildCommand } from '../local.js';
import { MemoryReplicaStore, ReplicaSession } from '../replica.js';
import { RawPeer, World, copyMatchesHost, localOf, outboxSettled, randomId, type ReplicaHandle } from './sim.js';

// Package 2C fix pass (2026-11-22): one `describe` per review item, each with a test that failed before its fix. The
// complete-traffic test for item 11 (and the cursor length check of item 1 across it) is in scope.test.ts.

const json = (bytes: Uint8Array) => JSON.parse(Buffer.from(bytes).toString('utf8')) as Record<string, any>;

/** A member driven by hand: joined through a replica, which is then closed, leaving its connection to the raw peer. */
async function memberRaw(w: World, name: string, role: 'viewer' | 'contributor' | 'maintainer') {
  const person = w.person(name);
  const h = await w.join(name, person, role);
  h.stopTicks();
  h.session.close();
  const raw = new RawPeer(w, h.node);
  const hello = await raw.request({ t: 'hello', projectId: w.host.state.projectId, offer: coreOffer('raw') });
  return { person, raw, hello, device: person.devices[0]!, delegation: person.delegations.get(person.devices[0]!.deviceId)! };
}

function signed(w: World, who: Awaited<ReturnType<typeof memberRaw>> | { person: ReturnType<World['person']> }, hello: Record<string, any>, type: string, payload: unknown, basisSeq = hello.basis as number): string {
  const person = who.person, device = person.devices[0]!;
  const command = buildCommand(coreRegistry(), { local: localOf(person), projectId: w.host.state.projectId, authority: hello.authority, basisSeq, type, payload, now: w.net.clock.now, random: w.random });
  return toB64url(encodeEnvelope(signCommand(command, device, person.delegations.get(device.deviceId)!)));
}

describe('1. a sealed cursor\'s length says nothing about the log', () => {
  // since the third fix pass a cursor holds the member's place in their own lists, not a sequence; the length rule stands
  it('every sealed cursor has one length, whatever place and access revision are inside', () => {
    const { who, id, state } = team('fix1');
    const sealer = new CursorSealer(new Uint8Array(32).fill(3), seededRandom('fix1'));
    const body = (o: number, a: number) => ({ projectId: state().projectId, incarnationId: state().authority.incarnationId, personId: id(who.viewer), accessRevision: a, anchor: { k: 'A'.repeat(22), o, t: 'B'.repeat(22) } });
    const values = [0, 1, 9, 10, 99_999, 1_000_000_000, Number.MAX_SAFE_INTEGER];
    const lengths = new Set([...values.map((o) => sealer.seal(body(o, 0)).length), ...values.map((a) => sealer.seal(body(0, a)).length), sealer.seal({ ...body(0, 0), anchor: null }).length]);
    expect([...lengths]).toEqual([SEALED_CURSOR_CHARS]);
    // and it still opens to the place inside
    expect(sealer.unseal(sealer.seal(body(3, 1)))).toEqual({ ok: true, body: body(3, 1) });
  });
});

describe('2. the comparison code cannot be ground by someone who holds the text', () => {
  it('twelve digits from scrypt over every field, too slow to grind, and no expiry beyond the longest lifetime', () => {
    const { h, who } = team('fix2');
    const draft = draftInvitation({
      random: seededRandom('fix2'), projectId: h.projectId, projectLabel: 'Project', inviter: { personId: who.owner.person.key.personId, deviceId: who.owner.device.deviceId },
      host: { peerId: who.owner.device.deviceId, addrs: ['/ip4/192.0.2.1/tcp/1'], rendezvous: 'r1' }, role: 'viewer', now: h.now,
    });
    expect(draft.payload.code).toMatch(/^\d{4} \d{4} \d{4}$/);
    expect(draft.text.startsWith('lsi3.')).toBe(true);
    // every field changes the code: there is no free field to grind
    const p = draft.payload;
    const variants = [
      { ...p, projectLabel: 'Projekt' }, { ...p, invitationId: 'inv_other' }, { ...p, inviter: { ...p.inviter, deviceId: who.viewer.device.deviceId } },
      { ...p, host: { ...p.host, peerId: who.viewer.device.deviceId } }, { ...p, host: { ...p.host, addrs: ['/ip4/192.0.2.2/tcp/1'] } },
      { ...p, host: { ...p.host, rendezvous: 'r2' } }, { ...p, role: 'maintainer' as const }, { ...p, protocol: { ...p.protocol, minor: 9 } },
      { ...p, expiresAt: p.expiresAt + 1 }, { ...p, secret: toB64url(new Uint8Array(32).fill(5)) },
    ];
    for (const v of variants) expect(invitationCode(v)).not.toBe(p.code);
    // each try costs a scrypt derivation (measured on fresh inputs; the HMAC of format 1 took microseconds)
    const started = performance.now();
    for (let i = 0; i < 3; i++) invitationCode({ ...p, expiresAt: p.expiresAt + 1000 + i });
    expect((performance.now() - started) / 3).toBeGreaterThan(10);
    // an expiry later than now plus the longest lifetime an inviter may set is refused before any derivation
    const far = { ...p, expiresAt: h.now + 31 * 24 * 3600_000 };
    expect(parseInvitationText(encodeInvitationText({ ...far, code: '0000 0000 0000' }), h.now)).toMatchObject({ ok: false, code: 'malformed' });
    expect(parseInvitationText(draft.text, h.now)).toEqual({ ok: true, payload: p });
  });
});

describe('3. subscriptions and signature checks are limited', () => {
  it('a member\'s burst of subscriptions gets a few, then rate-limited; identical ones reuse one snapshot', async () => {
    const w = new World('fix3-burst');
    w.createHost(w.person('Owner'));
    const m = await memberRaw(w, 'Viewer', 'viewer');
    const before = w.host.status().counters;
    const asks = Array.from({ length: 40 }, (_, i) => m.raw.fire({ t: 'subscribe', sub: `rawsub-${String(i).padStart(4, '0')}`, delegation: m.delegation, cursor: null, window: 64 }).then(json, (): Record<string, any> => ({ t: 'lost' })));
    await w.net.run(200);
    const replies = await Promise.all(asks);
    const subscribed = replies.filter((r) => r.t === 'subscribed').length;
    expect(subscribed).toBeLessThanOrEqual(SYNC_LIMITS.subscribeBurst + 1);
    expect(replies.filter((r) => r.code === 'rate-limited').length).toBe(40 - subscribed);
    const after = w.host.status().counters;
    expect(after.snapshotsBuilt - before.snapshotsBuilt).toBeLessThanOrEqual(1);
    expect(after.snapshotsReused - before.snapshotsReused).toBeGreaterThanOrEqual(subscribed - 1);
    expect('concurrentRequestsPerPeer' in SYNC_LIMITS).toBe(false); // a limit that could never be reached is gone
  });

  it('a stranger is let go at its first frame unless it proved something; one that proved an invitation and subscribes as a stranger is struck and cut off', async () => {
    const w = new World('fix3-stranger');
    w.createHost(w.person('Owner'));
    const inv = w.invite('viewer');
    const stranger = w.person('Stranger');
    const delegation = stranger.delegations.get(stranger.devices[0]!.deviceId)!;
    const raw = new RawPeer(w, w.net.node(stranger.devices[0]!.deviceId, '/sim/stranger'));
    // second fix pass: a device the project does not know speaks only to the door; a subscription first ends it at once,
    // with no signature checked and nothing kept by its peer id
    expect(await raw.connect()).toBe(true);
    const before = w.host.status().counters.signatureChecks;
    raw.fire({ t: 'subscribe', sub: 'strange-first', delegation, cursor: null, window: 64 }).catch(() => {});
    await w.net.run(100);
    expect(raw.connected).toBe(false);
    expect(w.host.status().counters.signatureChecks).toBe(before);
    expect(w.host.recordCounts()).toMatchObject({ strikes: 0, bans: 0, buckets: 0 });
    // with the invitation's secret it passes the door; subscribing as a non-member is then probing
    expect(await raw.connect()).toBe(true);
    expect((await raw.prove(inv.payload)).t).toBe('proven');
    await raw.request({ t: 'hello', projectId: w.host.state.projectId, offer: coreOffer('raw') });
    for (let i = 0; i < 8 && raw.connected; i++) {
      await raw.request({ t: 'subscribe', sub: `strange-${i}000`, delegation, cursor: null, window: 64 }).catch(() => ({}));
      await w.net.run(1100);
    }
    expect(raw.connected).toBe(false);
    // third fix pass, item 6: a proven guest's strike ends its connection and is kept nowhere, so nothing is banned by
    // its peer id (the earlier version asserted a ban: a record keyed by a peer id a stranger mints for free)
    expect(w.host.admits(stranger.devices[0]!.deviceId)).toBe(true);
    expect(w.host.recordCounts()).toMatchObject({ strikes: 0, bans: 0, buckets: 0 });
    // one subscription, one signature checked: a non-member's delegation is never remembered, and the first strike ends it
    expect(w.host.status().counters.signatureChecks - before).toBeLessThanOrEqual(1);
  });

  it('signature checks are counted and capped per peer before any is run', async () => {
    const w = new World('fix3-signatures');
    w.createHost(w.person('Owner'), { limits: { signatureChecksPerSecond: 2, signatureChecksBurst: 6, commandsPerSecond: 100, commandBurst: 100 } });
    const m = await memberRaw(w, 'Busy', 'contributor');
    const before = w.host.status().counters.signatureChecks;
    const asks = Array.from({ length: 10 }, () => m.raw.fire({ t: 'command', envelope: signed(w, m, m.hello, 'resource.declare', { resourceId: randomId(w.random, 'res'), kind: 'doc', name: 'x', scopeId: PROJECT_SCOPE }) }).then(json));
    await w.net.run(100);
    const replies = await Promise.all(asks);
    // joining already spent part of this peer's budget (its redeem and subscription); what is left lets a few through
    const accepted = replies.filter((r) => r.outcome?.status === 'accepted').length;
    expect(accepted).toBeGreaterThanOrEqual(1);
    expect(accepted).toBeLessThanOrEqual(3);
    expect(replies.filter((r) => r.outcome?.code === 'rate-limited').length).toBe(10 - accepted);
    // and only the commands that ran had their signatures checked
    expect(w.host.status().counters.signatureChecks - before).toBe(accepted * 2);
  });
});

/** A quiet project: the outsider's traffic over ten minutes, with or without a hidden event in the middle. */
async function quietPeriod(hidden: boolean) {
  const w = new World('fix4');
  const insider = w.person('Insider');
  w.createHost(w.person('Owner'), { limits: { basisGenerationMs: 60_000 } });
  await w.join('insider', insider, 'contributor');
  const X = await w.join('outsider', w.person('Outsider'), 'contributor');
  // long enough that the generation schedule has used up every event so far
  await w.net.run(10 * 60_000);
  const from = w.net.clock.now;
  await w.net.run(90_000);
  if (hidden) w.host.submitLocal('scope.set', { scopeId: randomId(seededRandom('fix4-hidden'), 'scope'), label: 'Hidden', restricted: true, overrides: [{ personId: insider.key.personId, add: [], remove: [] }] });
  await w.net.run(8 * 60_000);
  // nothing blanked since the third fix pass: cursors are a function of the member's own place
  return w.net.captured.filter((c) => c.to === X.node.localPeer && c.at >= from).map((c) => `${c.at - from} ${c.channel}:${c.kind} ${Buffer.from(c.bytes).toString('utf8')}`);
}

describe('4. a new deduplication generation tells nobody of hidden activity', () => {
  it('over a quiet period, the outsider\'s traffic and its timing are the same with and without a hidden event', async () => {
    const a = await quietPeriod(true), b = await quietPeriod(false);
    expect(a).toEqual(b);
    expect(a.some((m) => m.includes('"basis"'))).toBe(false);
  }, 60_000);
});

describe('5. generations survive restarts, and a member cannot claim a later one', () => {
  it('a host restarted twice a day still starts a new generation daily', async () => {
    const w = new World('fix5-restart', undefined, 60_000);
    w.createHost(w.person('Owner'), { limits: { basisGenerationMs: 24 * 3600_000 } });
    const b0 = w.host.basis();
    for (let half = 0; half < 7; half++) {
      w.host.submitLocal('resource.declare', { resourceId: randomId(w.random, 'res'), kind: 'doc', name: `day-${half}.md`, scopeId: PROJECT_SCOPE });
      await w.net.run(12 * 3600_000);
      w.restartHost();
    }
    expect(w.host.basis()).toBeGreaterThanOrEqual(b0 + 2);
  }, 60_000);

  it('a command naming a later generation than the host\'s is refused, so its outcome cannot outlive every compaction', async () => {
    const w = new World('fix5-clamp');
    w.createHost(w.person('Owner'));
    const m = await memberRaw(w, 'Clever', 'contributor');
    expect(w.host.state.head.seq).toBeGreaterThan(w.host.basis());
    const reply = await m.raw.request({ t: 'command', envelope: signed(w, m, m.hello, 'resource.declare', { resourceId: randomId(w.random, 'res'), kind: 'doc', name: 'x', scopeId: PROJECT_SCOPE }, w.host.state.head.seq) });
    expect(reply.outcome).toMatchObject({ status: 'refused', code: 'basis-ahead' });
  });
});

describe('6. a member\'s other devices are admitted from the log\'s state', () => {
  // second fix pass, item 4: the earlier version of this test asserted that a second device was refused at the gate with
  // no invitation open, which is the defect. An unknown device now reaches the door, where it presents its delegation.
  it('a viewer\'s second device joins with no invitation open; a revoked device and a stranger\'s device do not', async () => {
    const w = new World('fix6');
    w.createHost(w.person('Owner'));
    const person = w.person('Viewer');
    await w.join('first', person, 'viewer');
    await w.net.run(INVITATION_GRACE_MS + 1000);
    expect(Object.values(w.host.state.invitations).some((i) => i.status === 'open')).toBe(false);
    const project = { projectId: w.host.state.projectId, host: { peerId: w.hostNode.localPeer, addrs: ['/sim/host'] } };
    const secondIndex = w.addDevice(person), secondDevice = person.devices[secondIndex]!.deviceId;
    const second = w.addReplica('second', person, { project }, secondIndex);
    await w.net.settle(() => second.session.state === 'connected');
    expect(copyMatchesHost(w, second)).toBe(true);
    // it presented a delegation the project accepts, so it is remembered: after a restart the door greets it as known
    w.restartHost();
    expect(w.host.admits(secondDevice)).toBe(true);
    await w.net.settle(() => second.session.state === 'connected' && w.host.status().peers.some((p) => p.peer === secondDevice && p.phase === 'live'));

    // a third device the person revoked by name before it ever connected: told so at the door, and never let in
    const thirdIndex = w.addDevice(person), thirdDevice = person.devices[thirdIndex]!.deviceId;
    const revoke = second.session.submit('device.revoke', { revocation: createRevocation(person.key, { seq: ++person.seq, devices: [thirdDevice] }) });
    await w.net.settle(() => outboxSettled(second));
    expect(second.session.commands.find((e) => e.key === revoke.commandKey)?.durability).toBe('accepted');
    const third = w.addReplica('third', person, { project }, thirdIndex);
    await w.net.settle(() => third.session.state === 'access-removed');
    expect(third.session.status().lastError?.code).toBe('device-revoked');
    expect(third.session.copy).toBeNull();

    // a stranger's device presenting its own person's delegation: let go at once, again and again, and nothing kept about it
    const stranger = w.person('Stranger');
    const outsider = w.addReplica('outsider', stranger, { project });
    await w.net.run(10_000);
    expect(['connecting', 'reconnecting', 'waiting-for-host']).toContain(outsider.session.state);
    expect(outsider.session.copy).toBeNull();
    expect(Object.keys(w.host.state.members)).toHaveLength(2);
    expect(w.host.recordCounts()).toMatchObject({ strikes: 0, bans: 0, redeemPerPeer: 0, redeemPerInvitation: 0 });
    expect(w.host.status().counters.doorRefused).toBeGreaterThanOrEqual(2);
  });

  it('the device limit counts devices that only presented a delegation', async () => {
    const w = new World('fix6-limit');
    w.createHost(w.person('Owner'), { limits: { devicesPerPerson: 2 } });
    const person = w.person('Many');
    await w.join('first', person, 'contributor');
    const project = { projectId: w.host.state.projectId, host: { peerId: w.hostNode.localPeer, addrs: ['/sim/host'] } };
    const second = w.addReplica('second', person, { project }, w.addDevice(person));
    await w.net.settle(() => second.session.state === 'connected');
    // the second device never acted, yet it counts: a third is one too many
    const third = w.addReplica('third', person, { project }, w.addDevice(person));
    await w.net.settle(() => third.session.state === 'access-removed');
    expect(third.session.status().lastError?.code).toBe('too-many-devices');
  });
});

describe('7. strangers cannot hold the door, and what the host remembers about peers is bounded', () => {
  // second fix pass, item 3: the earlier version let three idle strangers hold every slot until a 30-second deadline, and
  // strangers reconnecting after it held them for ten minutes; this is the reviewer's sequence against the door
  it('strangers who keep reconnecting to hold the door do not keep out a guest who holds the invitation', async () => {
    const w = new World('fix7-idle');
    w.createHost(w.person('Owner'), { limits: { nonMemberConnections: 3 } });
    const inv = w.invite('contributor');
    const strangers = Array.from({ length: 6 }, (_, i) => new RawPeer(w, w.net.node(w.person(`Idle ${i}`).devices[0]!.deviceId, `/sim/idle-${i}`)));
    // each comes back as soon as it is let go and asks the door, holding a place as long as it can without proving anything
    let connects = 0;
    const hold = w.net.every(250, () => {
      for (const s of strangers) {
        if (s.connected) continue;
        connects++;
        void s.node.connect(w.hostNode.localPeer, ['/sim/host']).then(() => { s.fire({ t: 'door' }).catch(() => {}); }, () => {});
      }
    });
    await w.net.run(3000);
    const guest = w.addReplica('guest', w.person('Guest'), { invitation: inv.text });
    await w.net.settle(() => guest.session.state === 'connected', 30_000);
    await w.net.run(5000);
    hold();
    expect(connects).toBeGreaterThan(30);
    expect(copyMatchesHost(w, guest)).toBe(true);
    // the strangers cost the host connections and nothing it keeps by their peer ids
    expect(w.host.recordCounts()).toMatchObject({ strikes: 0, bans: 0 });
    expect(w.host.recordCounts().redeemPerPeer).toBeLessThanOrEqual(1);
  }, 60_000);

  it('records about peers stay within their bound however many peer ids are used', async () => {
    const w = new World('fix7-records');
    w.createHost(w.person('Owner'), { limits: { peerRecordsKept: 20 } });
    for (let i = 0; i < 60; i++) {
      const s = new RawPeer(w, w.net.node(createDeviceKey(seededRandom(`peer-${i}`)).deviceId, `/sim/p-${i}`));
      if (!(await s.connect())) continue;
      // speaking before negotiating: a strike, and the connection ends
      void s.node.send(w.hostNode.localPeer, 'events', canonicalBytes({ t: 'ack', sub: 'abcdefgh', pos: 1 })).catch(() => {});
      await w.net.run(20);
    }
    const counts = w.host.recordCounts();
    expect(w.host.status().counters.strikes).toBeGreaterThanOrEqual(60);
    expect(counts.strikes).toBeLessThanOrEqual(20);
    expect(counts.buckets).toBeLessThanOrEqual(20);
  }, 60_000);

  it('one invitation takes a bounded number of redeem attempts, whatever peer ids try it', async () => {
    const w = new World('fix7-invitation');
    w.createHost(w.person('Owner'), { limits: { redeemPerInvitation: 3 } });
    const inv = w.invite('contributor');
    const answers: string[] = [];
    for (let i = 0; i < 4; i++) {
      const p = w.person(`Guesser ${i}`);
      const raw = new RawPeer(w, w.net.node(p.devices[0]!.deviceId, `/sim/guesser-${i}`));
      await raw.connect();
      // only a device that proved it holds the secret reaches a redeem at all (second fix pass); these then send wrong secrets
      expect((await raw.prove(inv.payload)).t).toBe('proven');
      const hello = await raw.request({ t: 'hello', projectId: w.host.state.projectId, offer: coreOffer('raw') });
      const reply = await raw.request({ t: 'command', envelope: signed(w, { person: p }, hello, 'invite.redeem', { invitationId: inv.invitationId, secret: toB64url(seededRandom(`g${i}`)(32)), label: 'G' }) });
      answers.push(reply.outcome.code);
    }
    expect(answers).toEqual(['invitation-invalid', 'invitation-invalid', 'invitation-invalid', 'rate-limited']);
  });
});

/** An outsider offline while 40 public events (and, with `hidden`, 6000 hidden ones) happen, then catching up. */
async function catchUp(hidden: boolean) {
  const w = new World('fix8');
  w.createHost(w.person('Owner'));
  const M = await w.join('maintainer', w.person('Maintainer'), 'maintainer');
  const X = await w.join('outsider', w.person('Outsider'), 'contributor');
  const scope = randomId(seededRandom('fix8-hidden'), 'scope'), hiddenRandom = seededRandom('fix8-hidden-ids');
  w.host.submitLocal('scope.set', { scopeId: scope, label: 'Hidden', restricted: true, overrides: [] });
  await w.net.run(1000);
  w.net.partition(X.node.localPeer, w.hostNode.localPeer);
  for (let i = 0; i < 40; i++) {
    M.session.submit('resource.declare', { resourceId: randomId(w.random, 'res'), kind: 'doc', name: `public-${i}.md`, scopeId: PROJECT_SCOPE });
    if (hidden) for (let j = 0; j < 150; j++) w.host.submitLocal('resource.declare', { resourceId: randomId(hiddenRandom, 'res'), kind: 'doc', name: `hidden-${i}-${j}`, scopeId: scope });
    await w.net.run(50);
  }
  await w.net.run(3000);
  const from = w.net.clock.now;
  w.net.heal(X.node.localPeer, w.hostNode.localPeer);
  await w.net.run(8000);
  expect(copyMatchesHost(w, X)).toBe(true);
  // nothing blanked since the third fix pass: cursors are a function of the member's own place
  return w.net.captured.filter((c) => c.to === X.node.localPeer && c.at >= from).map((c) => `${c.at - from} ${c.channel}:${c.kind} ${Buffer.from(c.bytes).toString('utf8')}`);
}

describe('8. catching up looks the same however much happened out of sight', () => {
  it('a catch-up larger than one batch has the same batches and timing with 6000 hidden events as with none', async () => {
    const a = await catchUp(true), b = await catchUp(false);
    expect(a.filter((m) => m.includes('"t":"deliver"')).length).toBeGreaterThanOrEqual(2);
    expect(a).toEqual(b);
  }, 120_000);
});

/** A device posing as a host, to send what no host following the protocol would. */
function fakeHost(w: World, guest: ReturnType<World['person']>) {
  const fake = w.person('Fake host');
  const node = w.net.node(fake.devices[0]!.deviceId, '/sim/fake');
  const projectId = `sp_${'a'.repeat(32)}`, authority = { incarnationId: `inc_${'b'.repeat(32)}`, epoch: 1, hostDeviceId: node.localPeer };
  const state = { sub: '', peer: '', pos: 0 };
  node.onRequest('control', (peer, _id, body) => {
    const req = json(body);
    if (req.t === 'door') return canonicalBytes({ t: 'door', nonce: 'A'.repeat(43), step: 'hello' });
    if (req.t === 'hello') return canonicalBytes({ t: 'hello-ok', offer: coreOffer('fake'), authority, basis: 1, mode: 'full' });
    if (req.t === 'subscribe') { Object.assign(state, { sub: req.sub, peer, pos: 0 }); return canonicalBytes({ t: 'subscribed', sub: req.sub, from: 'snapshot', reason: 'no-cursor', basis: 1 }); }
    return canonicalBytes({ t: 'refused', code: 'busy', detail: 'No.', reconcile: false });
  });
  const send = (channel: 'events' | 'presence', message: unknown) => void node.send(state.peer, channel, canonicalBytes(message)).catch(() => {});
  const deliver = (items: Array<Record<string, unknown>>) => send('events', { t: 'deliver', sub: state.sub, items: items.map((i) => ({ ...i, pos: ++state.pos })) });
  const replica = new ReplicaSession({
    transport: w.net.node(guest.devices[0]!.deviceId, '/sim/fake-guest'), store: new MemoryReplicaStore(), clock: () => w.net.clock.now, random: seededRandom('fake-guest'),
    local: localOf(guest), app: 't', limits: { snapshotEntriesMax: 1000, presenceEntriesKept: 50 }, project: { projectId, host: { peerId: node.localPeer, addrs: ['/sim/fake'] } },
  });
  w.net.every(500, () => replica.tick());
  replica.start();
  const base = { projectId, name: 'Fake', lifecycle: 'active', authority, accessRevision: 0, transfer: null };
  return { replica, state, deliver, send, base, guestDevice: guest.devices[0]!.deviceId };
}

describe('9. a hostile host cannot grow a replica without bound', () => {
  it('presence is kept for members only and for a bounded number of devices; an oversized snapshot is dropped', async () => {
    const w = new World('fix9-host');
    const guest = w.person('Guest');
    w.createHost(w.person('Owner'));
    const f = fakeHost(w, guest);
    await w.net.run(500);
    f.deliver([{ k: 'snap-begin', base: f.base }, { k: 'snap-part', field: 'members', entries: [{ personId: guest.key.personId, role: 'viewer', label: 'Guest', status: 'active', devices: [f.guestDevice] }] }, { k: 'snap-end', cursor: 'fake.cursor' }]);
    f.send('events', { t: 'synced', sub: f.state.sub, pos: 3 });
    await w.net.run(500);
    expect(f.replica.state).toBe('connected');
    const random = seededRandom('fix9-devices');
    for (let batch = 0; batch < 5; batch++) {
      const entries = Array.from({ length: 1000 }, (_, i) => ({ personId: i % 10 === 0 ? w.person('Nobody').key.personId : guest.key.personId, deviceId: createDeviceKey(random).deviceId, n: 1, state: 'active', focus: null }));
      f.send('presence', { t: 'presence-list', entries });
    }
    await w.net.run(500);
    expect(f.replica.diagnostics().presence).toBeLessThanOrEqual(50);
    // a snapshot past every bound: dropped, the connection closed, the replica backs off
    f.deliver([{ k: 'snap-begin', base: f.base }, ...Array.from({ length: 6 }, (_, p) => ({ k: 'snap-part', field: 'scopes', entries: Array.from({ length: 256 }, (_, i) => ({ id: `s${p}-${i}` })) }))]);
    await w.net.run(500);
    expect(f.replica.status().lastError?.code).toBe('snapshot-too-large');
    // second fix pass, item 6: syncing stops in a state the page can show, rather than backing off and trying again
    expect(f.replica.state).toBe('too-large');
    expect(f.replica.diagnostics().snapshotEntries).toBe(0);
    expect(f.replica.copy?.members).toHaveLength(1); // the copy it had is untouched
  });

  it('events of an unknown type are carried and stepped over: the copy still folds and stays bounded', async () => {
    const registry = coreRegistry().register(defineCommand({
      type: 'note.add', payload: z.object({ text: z.string().max(200) }).strict(),
      target: (_p, c) => ({ type: 'note', id: c.commandId }), decide: ({ payload }) => ({ ok: true, event: { payload } }), reduce: () => {},
    }));
    const w = new World('fix9-unknown');
    w.createHost(w.person('Owner'), { registry });
    const g = await w.join('guest', w.person('Guest'), 'viewer', { limits: { replicaItemsKept: 50, carriedUnknownKept: 20 } });
    for (let i = 0; i < 200; i++) w.host.submitLocal('note.add', { text: `note ${i}` });
    w.host.submitLocal('resource.declare', { resourceId: randomId(w.random, 'res'), kind: 'doc', name: 'After the notes.md', scopeId: PROJECT_SCOPE });
    await w.net.settle(() => copyMatchesHost(w, g));
    const d = g.session.diagnostics();
    expect(d.items).toBeLessThanOrEqual(51);
    expect(d.carried).toBeLessThanOrEqual(20);
    expect(g.store.load().carried.length).toBe(d.carried);
    expect(g.session.status().notes.join(' ')).toContain('note.add');
  });
});

describe('10. too old after a lost answer is not called "not accepted"', () => {
  it('a command whose earlier send got no answer, refused too old later, is "may have been accepted", not a draft to redo', async () => {
    const w = new World('fix10');
    w.createHost(w.person('Owner'), { limits: { basisGenerationMs: 60_000 } });
    const g = await w.join('guest', w.person('Guest'), 'contributor');
    const outcomes = w.hostStore.outcomeCount;
    // a command the host checks and stores an answer for (here a rejection), whose answer is then lost
    const c = g.session.submit('resource.update', { resourceId: randomId(w.random, 'res'), name: 'nothing there' });
    await w.net.settle(() => w.hostStore.outcomeCount > outcomes, 10_000, 1);
    w.net.partition(g.node.localPeer, w.hostNode.localPeer);
    await w.net.run(100);
    expect(g.session.commands.find((e) => e.key === c.commandKey)!.durability).toBe('sent');
    for (let i = 0; i < 2; i++) {
      w.host.submitLocal('resource.declare', { resourceId: randomId(w.random, 'res'), kind: 'doc', name: `gen-${i}.md`, scopeId: PROJECT_SCOPE });
      await w.net.run(61_000);
    }
    w.net.heal(g.node.localPeer, w.hostNode.localPeer);
    await w.net.settle(() => g.session.state === 'connected' && outboxSettled(g));
    const entry = g.session.status().commands.find((e) => e.commandKey === c.commandKey)!;
    expect(entry).toMatchObject({ durability: 'reconcile', reason: { code: 'too-old' } });
    expect(entry.label).toContain('May have been accepted');
  }, 60_000);
});

describe('the sessions under the fix pass\'s limits still do their ordinary work', () => {
  it('a guest joins, works and reconnects with the gate, the limits and the new invitation format in place', async () => {
    const w = new World('fix-ordinary');
    w.createHost(w.person('Owner'));
    const g: ReplicaHandle = await w.join('guest', w.person('Guest'), 'contributor');
    const c = g.session.submit('resource.declare', { resourceId: randomId(w.random, 'res'), kind: 'doc', name: 'Ordinary.md', scopeId: PROJECT_SCOPE });
    await w.net.settle(() => outboxSettled(g));
    expect(g.session.commands.find((e) => e.key === c.commandKey)!.durability).toBe('accepted');
    w.restartReplica('guest');
    await w.net.settle(() => w.replicas.get('guest')!.session.state === 'connected' && copyMatchesHost(w, w.replicas.get('guest')!));
  });
});
