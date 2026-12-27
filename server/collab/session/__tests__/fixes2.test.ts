import { describe, expect, it } from 'vitest';
import { PROJECT_SCOPE } from '../../../../shared/collab/ids.js';
import { COLLAB_LIMITS } from '../../../../shared/collab/limits.js';
import { revocationBodySchema } from '../../../../shared/collab/protocol.js';
import { canonicalBytes, toB64url } from '../../core/bytes.js';
import { coreRegistry } from '../../core/commands.js';
import { encodeEnvelope, signCommand } from '../../core/envelope.js';
import { beginRestoredIdentity, openStatement } from '../../core/identity.js';
import { coreOffer } from '../../core/negotiate.js';
import { seededRandom, T0 } from '../../core/__tests__/fixtures.js';
import { MemoryHostMetaStore, type HostMetaStore } from '../host.js';
import { parseInvitationText, proveInvitation } from '../invitation.js';
import { buildCommand } from '../local.js';
import { MemoryReplicaStore, ReplicaSession } from '../replica.js';
import { TransportError } from '../transport.js';
import { buildView } from '../view.js';
import { RawPeer, World, copyMatchesHost, localOf, outboxSettled, randomId, type ReplicaHandle } from './sim.js';

// Package 2C, second fix pass (2026-11-22): one `describe` per review item, each with a test that failed before its fix.
// Items 3 and 4 also changed tests in fixes.test.ts (strangers holding the door, a member's second device), which state
// there what they replaced. Every test runs on the simulated network with real core identities.

const json = (bytes: Uint8Array) => JSON.parse(Buffer.from(bytes).toString('utf8')) as Record<string, any>;
const codeOf = (fn: () => unknown): string | null => { try { fn(); return null; } catch (error) { return (error as { code?: string }).code ?? 'no-code'; } };
const declare = (w: World, name: string, scopeId: string = PROJECT_SCOPE) => ({ resourceId: randomId(w.random, 'res'), kind: 'doc', name, scopeId });

/** A member driven by hand: joined through a replica, which is then closed, leaving its connection to the raw peer. */
async function memberRaw(w: World, name: string, role: 'viewer' | 'contributor' | 'maintainer') {
  const person = w.person(name);
  const h = await w.join(name, person, role);
  h.stopTicks();
  h.session.close();
  const raw = new RawPeer(w, h.node);
  const hello = await raw.request({ t: 'hello', projectId: w.host.state.projectId, offer: coreOffer('raw') });
  return { person, raw, hello, node: h.node };
}

function signed(w: World, person: ReturnType<World['person']>, hello: Record<string, any>, type: string, payload: unknown, random = w.random): string {
  const device = person.devices[0]!;
  const command = buildCommand(coreRegistry(), { local: localOf(person), projectId: w.host.state.projectId, authority: hello.authority, basisSeq: hello.basis, type, payload, now: w.net.clock.now, random });
  return toB64url(encodeEnvelope(signCommand(command, device, person.delegations.get(device.deviceId)!)));
}

/** A restricted scope nobody but the owner holds, with one resource in it, for hidden events that keep the state small. */
function hiddenScope(w: World, seed: string): { scope: string; resource: string } {
  const r = seededRandom(seed);
  const scope = randomId(r, 'scope'), resource = randomId(r, 'res');
  w.host.submitLocal('scope.set', { scopeId: scope, label: 'Hidden', restricted: true, overrides: [] });
  w.host.submitLocal('resource.declare', { resourceId: resource, kind: 'doc', name: 'hidden', scopeId: scope });
  return { scope, resource };
}

/** `n` events nobody but the owner may see: updates of the one hidden resource. */
function hiddenEvents(w: World, hidden: { resource: string }, n: number): void {
  for (let i = 0; i < n; i++) w.host.submitLocal('resource.update', { resourceId: hidden.resource, name: `hidden ${i}` });
}

describe('1. a stopped or closed session writes and sends nothing', () => {
  it('after stop, submit and retry refuse "stopped" and touch neither the store nor the network, nor does anything else', async () => {
    const w = new World('fix2-1-stop');
    w.createHost(w.person('Owner'));
    const g = await w.join('guest', w.person('Guest'), 'contributor');
    g.stopTicks();
    g.session.stop();
    const writes = g.store.writes, from = w.net.clock.now;
    expect(codeOf(() => g.session.submit('resource.declare', declare(w, 'After stop.md')))).toBe('stopped');
    expect(g.session.retry({ addrs: ['/sim/elsewhere'] })).toMatchObject({ ok: false, code: 'stopped' });
    expect(g.session.start()).toMatchObject({ ok: false, code: 'stopped' });
    expect(g.session.setPresence('active')).toMatchObject({ ok: false, code: 'stopped' });
    expect(codeOf(() => g.session.discardDraft('nothing'))).toBe('stopped');
    g.session.tick();
    g.session.stop();
    g.session.close();
    await w.net.run(5000);
    expect(g.store.writes).toBe(writes);
    expect(g.store.load().meta?.host.addrs).toEqual(['/sim/host']);
    expect(w.net.captured.filter((c) => c.from === g.node.localPeer && c.at >= from)).toEqual([]);
    expect(g.session.state).toBe('stopped');
  });

  it('after close alone (the connection still up), the same: no write and no message', async () => {
    const w = new World('fix2-1-close');
    w.createHost(w.person('Owner'));
    const g = await w.join('guest', w.person('Guest'), 'contributor');
    g.stopTicks();
    g.session.close();
    const writes = g.store.writes, from = w.net.clock.now;
    expect(codeOf(() => g.session.submit('resource.declare', declare(w, 'After close.md')))).toBe('stopped');
    expect(g.session.retry({ addrs: ['/sim/elsewhere'] })).toMatchObject({ ok: false, code: 'stopped' });
    expect(g.session.setPresence('active', null)).toMatchObject({ ok: false, code: 'stopped' });
    expect(g.session.start()).toMatchObject({ ok: false, code: 'stopped' });
    await w.net.run(3000);
    expect(g.store.writes).toBe(writes);
    expect(w.net.captured.filter((c) => c.from === g.node.localPeer && c.at >= from)).toEqual([]);
  });

  it('a closed host refuses its own commands and invitations with "stopped", records nothing and admits nobody', async () => {
    const w = new World('fix2-1-host');
    w.createHost(w.person('Owner'));
    const events = w.hostStore.eventCount;
    w.host.close();
    expect(w.host.submitLocal('resource.declare', declare(w, 'After close.md'))).toMatchObject({ kind: 'refused', refusal: { code: 'stopped' } });
    expect(w.host.invite({ role: 'viewer' }).result).toMatchObject({ kind: 'refused', refusal: { code: 'stopped' } });
    expect(w.host.admits(w.person('Anyone').devices[0]!.deviceId)).toBe(false);
    await w.net.run(2000);
    expect(w.hostStore.eventCount).toBe(events);
  });
});

describe('2. a lost answer is never shown as "not accepted"', () => {
  it('accepted, stopped before the answer, more than the replay horizon later refused too old: "may have been accepted", with its resource in the copy', async () => {
    const w = new World('fix2-2');
    w.createHost(w.person('Owner'), { limits: { basisGenerationMs: 60_000, memberQueueItems: 50 } });
    const hidden = hiddenScope(w, 'fix2-2-hidden');
    const g = await w.join('guest', w.person('Guest'), 'contributor');
    // the host takes the command, but neither its answer nor its event reaches the guest
    w.net.filter = (c) => !(c.to === g.node.localPeer && (c.kind === 'res' || c.channel === 'events'));
    const payload = declare(w, 'Lost answer.md');
    const c = g.session.submit('resource.declare', payload);
    await w.net.settle(() => !!w.host.state.resources[payload.resourceId], 10_000, 1);
    // the guest stops before the answer arrives (the binding's order: stop, then close), and stays off the network
    g.session.stop();
    w.restartReplica('guest', true);
    w.net.filter = null;
    expect(g.store.load().outbox.find((e) => e.key === c.commandKey)).toMatchObject({ durability: 'sent', unanswered: true });
    // more than the replay horizon passes, more than a catch-up holds, and two generations compact the answer away
    hiddenEvents(w, hidden, COLLAB_LIMITS.replayHorizonEvents + 1);
    for (let i = 0; i < 60; i++) w.host.submitLocal('resource.declare', declare(w, `public-${i}.md`));
    for (let gen = 0; gen < 2; gen++) {
      w.host.submitLocal('resource.declare', declare(w, `gen-${gen}.md`));
      await w.net.run(61_000);
    }
    const back = w.bootReplica('guest');
    await w.net.settle(() => back.session.state === 'connected' && outboxSettled(back), 60_000);
    const entry = back.session.status().commands.find((e) => e.commandKey === c.commandKey)!;
    expect(entry).toMatchObject({ durability: 'reconcile', reason: { code: 'too-old' } });
    expect(back.session.copy?.resources.map((r) => r.id)).toContain(payload.resourceId);
    expect(copyMatchesHost(w, back)).toBe(true);
  }, 120_000);

  it('a first send refused too old, with no earlier send in doubt, is still a draft', async () => {
    const w = new World('fix2-2-first');
    w.createHost(w.person('Owner'), { limits: { basisGenerationMs: 60_000 } });
    const g = await w.join('guest', w.person('Guest'), 'contributor');
    w.net.partition(g.node.localPeer, w.hostNode.localPeer);
    await w.net.run(100);
    const c = g.session.submit('resource.declare', declare(w, 'Never sent.md'));
    for (let gen = 0; gen < 2; gen++) {
      w.host.submitLocal('resource.declare', declare(w, `gen-${gen}.md`));
      await w.net.run(61_000);
    }
    w.net.heal(g.node.localPeer, w.hostNode.localPeer);
    await w.net.settle(() => g.session.state === 'connected' && outboxSettled(g));
    expect(g.session.commands.find((e) => e.key === c.commandKey)).toMatchObject({ durability: 'rejected', reason: { code: 'too-old' } });
  }, 60_000);
});

describe('3. strangers cannot lock out the real guest', () => {
  it('wrong-secret redeems from many fresh devices use up nothing the real guest needs, and it joins', async () => {
    const w = new World('fix2-3-flood');
    w.createHost(w.person('Owner'));
    const inv = w.invite('contributor');
    const host = w.hostNode.localPeer;
    // the reviewer's sequence: six fresh devices, each greeting and sending five redeems with wrong secrets
    for (let i = 0; i < 6; i++) {
      const p = w.person(`Guesser ${i}`), raw = new RawPeer(w, w.net.node(p.devices[0]!.deviceId, `/sim/guess-${i}`));
      expect(await raw.connect()).toBe(true);
      raw.fire({ t: 'hello', projectId: w.host.state.projectId, offer: coreOffer('raw') }).catch(() => {});
      const hello = { authority: { ...w.host.state.authority }, basis: w.host.basis() };
      for (let k = 0; k < 5; k++) {
        raw.fire({ t: 'command', envelope: signed(w, p, hello, 'invite.redeem', { invitationId: inv.invitationId, secret: toB64url(seededRandom(`guess-${i}-${k}`)(32)), label: 'G' }) }).catch(() => {});
      }
      await w.net.run(50);
      expect(raw.connected).toBe(false);
    }
    // and six more going through the door with a proof made from a wrong secret
    for (let i = 0; i < 6; i++) {
      const p = w.person(`Prover ${i}`), raw = new RawPeer(w, w.net.node(p.devices[0]!.deviceId, `/sim/prove-${i}`));
      expect(await raw.connect()).toBe(true);
      const door = await raw.door();
      expect(door).toMatchObject({ t: 'door', step: 'present' });
      const wrong = { ...inv.payload, secret: toB64url(seededRandom(`wrong-${i}`)(32)) };
      expect(await raw.request({ t: 'prove', invitationId: inv.invitationId, ...proveInvitation(wrong, { host, guest: p.devices[0]!.deviceId, nonce: door.nonce }) })).toMatchObject({ t: 'refused', code: 'invitation-invalid' });
      raw.fire({ t: 'command', envelope: 'AAAA' }).catch(() => {});
      await w.net.run(50);
      expect(raw.connected).toBe(false);
    }
    expect(w.host.recordCounts()).toEqual({ strikes: 0, bans: 0, buckets: 0, redeemPerPeer: 0, redeemPerInvitation: 0 });
    expect(w.host.status().counters.signatureChecks).toBe(0);
    const guest = w.addReplica('guest', w.person('Guest'), { invitation: inv.text });
    await w.net.settle(() => guest.session.state === 'connected', 20_000);
    expect(copyMatchesHost(w, guest)).toBe(true);
  });

  it('devices still at the door never take the reserved slots, so holders who proved an invitation keep their places', async () => {
    const w = new World('fix2-3-reserve');
    w.createHost(w.person('Owner'), { limits: { nonMemberConnections: 4, nonMemberReserved: 2, memberDeviceReserved: 2 } });
    const holders: RawPeer[] = [];
    for (let i = 0; i < 2; i++) {
      // two invitations: since the third fix pass one invitation holds one proven connection at a time
      const inv = w.invite('viewer');
      const raw = new RawPeer(w, w.net.node(w.person(`Holder ${i}`).devices[0]!.deviceId, `/sim/holder-${i}`));
      expect(await raw.connect()).toBe(true);
      expect((await raw.prove(inv.payload)).t).toBe('proven');
      holders.push(raw);
    }
    for (let i = 0; i < 6; i++) {
      const raw = new RawPeer(w, w.net.node(w.person(`Idle ${i}`).devices[0]!.deviceId, `/sim/idle-${i}`));
      await raw.connect();
      raw.fire({ t: 'door' }).catch(() => {});
      await w.net.run(20);
      const presenting = w.host.status().peers.filter((p) => p.phase === 'presenting').length;
      expect(presenting).toBeLessThanOrEqual(2);
    }
    expect(holders.every((h) => h.connected)).toBe(true);
  });
});

/** The subscribe handler's time for a member catching up across 40 public events, with `hidden` hidden events among them. */
async function catchUpHandlerMs(hidden: number): Promise<{ ms: number; items: number }> {
  const w = new World(`fix2-5-${hidden}`);
  w.createHost(w.person('Owner'), { limits: { subscribesPerSecond: 1000, subscribeBurst: 1000, signatureChecksPerSecond: 1000, signatureChecksBurst: 1000 } });
  const secret = hiddenScope(w, 'fix2-5-hidden');
  const m = await w.join('viewer', w.person('Viewer'), 'viewer');
  const cursor = m.store.load().meta!.cursor!;
  const delegation = m.person.delegations.get(m.person.devices[0]!.deviceId)!;
  m.stopTicks();
  m.session.close();
  for (let i = 0; i < 40; i++) {
    w.host.submitLocal('resource.declare', declare(w, `public-${i}.md`));
    hiddenEvents(w, secret, hidden / 40);
  }
  await w.net.run(100);
  const host = w.host as unknown as { onControlRequest(peer: string, body: Uint8Array): Uint8Array };
  let best = Infinity, items = 0;
  for (let round = 0; round < 7; round++) {
    const body = canonicalBytes({ t: 'subscribe', sub: `measure-${String(round).padStart(4, '0')}`, delegation, cursor, window: 64 });
    const sentBefore = w.net.captured.length;
    const started = performance.now();
    const reply = json(host.onControlRequest(m.node.localPeer, body));
    best = Math.min(best, performance.now() - started);
    expect(reply).toMatchObject({ t: 'subscribed', from: 'cursor' });
    items = w.net.captured.slice(sentBefore).filter((c) => c.channel === 'events').flatMap((c) => json(c.bytes).items ?? []).length;
  }
  return { ms: best, items };
}

describe('5. a catch-up costs the same however much happened out of sight', () => {
  it('the subscribe handler reads only the member\'s own events: with 10,000 hidden events it stays within a small factor of none', async () => {
    const none = await catchUpHandlerMs(0), many = await catchUpHandlerMs(10_000);
    // the same 40 events reach the member either way (a window of them in the handler's own sends)
    expect(many.items).toBe(none.items);
    expect(many.items).toBeGreaterThan(0);
    // before this pass: 0.4 ms against 33.8 ms (the scan read every hidden event in the handler)
    expect(many.ms).toBeLessThan(Math.max(4 * none.ms, none.ms + 3));
  }, 120_000);
});

/** A device posing as a host, to send what no host following the protocol would. */
function fakeHost(w: World, guest: ReturnType<World['person']>, limits: Record<string, number>) {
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
  const send = (message: unknown) => void node.send(state.peer, 'events', canonicalBytes(message)).catch(() => {});
  const deliver = (items: Array<Record<string, unknown>>) => send({ t: 'deliver', sub: state.sub, items: items.map((i) => ({ ...i, pos: ++state.pos })) });
  const store = new MemoryReplicaStore();
  const guestDevice = guest.devices[0]!.deviceId;
  const replica = new ReplicaSession({
    transport: w.net.node(guestDevice, '/sim/fake-guest'), store, clock: () => w.net.clock.now, random: seededRandom('fake-guest'),
    local: localOf(guest), app: 't', limits, project: { projectId, host: { peerId: node.localPeer, addrs: ['/sim/fake'] } },
  });
  w.net.every(500, () => replica.tick());
  replica.start();
  const base = { projectId, name: 'Fake', lifecycle: 'active', authority, accessRevision: 0, transfer: null };
  const member = { personId: guest.key.personId, role: 'viewer', label: 'Guest', status: 'active', devices: [guestDevice] };
  const event = (i: number, name: string) => {
    const resourceId = `res_${i.toString(16).padStart(32, '0')}`;
    return {
      k: 'event', redacted: false, cursor: `fake.cursor.${i}`,
      event: {
        projectId, incarnationId: authority.incarnationId, epoch: 1, type: 'resource.declare', commandKey: null, commandHash: null, causationId: null,
        actor: { personId: guest.key.personId, deviceId: guestDevice, delegationSeq: 1, delegationNotAfter: null }, target: { type: 'resource', id: resourceId },
        revision: 1, scopeId: PROJECT_SCOPE, audience: null, withdrawFrom: null, issuedAt: T0, payload: { resourceId, kind: 'doc', name, scopeId: PROJECT_SCOPE },
      },
    };
  };
  /** Sends events in batches the replica takes in order, waiting a little between them. */
  const events = async (from: number, count: number, name: (i: number) => string) => {
    for (let at = from; at < from + count; at += 32) {
      deliver(Array.from({ length: Math.min(32, from + count - at) }, (_, k) => event(at + k, name(at + k))));
      await w.net.run(20);
    }
  };
  return { replica, store, deliver, send, base, member, events, state };
}

/** A copy's entries, all fields together, as the replica's bound counts them. */
const entries = (copy: { members: unknown[]; scopes: unknown[]; resources: unknown[]; invitations: unknown[]; grants: unknown[]; agents: unknown[] } | null) =>
  copy ? copy.members.length + copy.scopes.length + copy.resources.length + copy.invitations.length + copy.grants.length + copy.agents.length : 0;

describe('6. a hostile host cannot grow a replica past its bounds', () => {
  it('events past the entry bound: syncing stops in "too-large", and neither the copy nor the store passes the bound', async () => {
    const w = new World('fix2-6-entries');
    const guest = w.person('Guest');
    const f = fakeHost(w, guest, { snapshotEntriesMax: 1000 });
    await w.net.run(500);
    f.deliver([{ k: 'snap-begin', base: f.base }, { k: 'snap-part', field: 'members', entries: [f.member] }, { k: 'snap-end', cursor: 'fake.cursor' }]);
    f.send({ t: 'synced', sub: f.state.sub, pos: 3 });
    await w.net.run(200);
    expect(f.replica.state).toBe('connected');
    await f.events(1, 3000, (i) => `r${i}`);
    expect(f.replica.state).toBe('too-large');
    expect(f.replica.status().lastError?.code).toBe('copy-too-large');
    expect(f.replica.status().label).toBe('This project is larger than this device accepts');
    expect(entries(f.replica.copy)).toBeLessThanOrEqual(1000);
    const stored = f.store.load();
    expect(entries(buildView(stored.snapshot!, stored.items))).toBeLessThanOrEqual(1000);
  });

  it('snapshot parts past the byte bound: dropped as they arrive, nothing kept, syncing stops', async () => {
    const w = new World('fix2-6-snapshot-bytes');
    const f = fakeHost(w, w.person('Guest'), { snapshotEntriesMax: 1000, copyBytesMax: 64 * 1024 });
    await w.net.run(500);
    // few entries, many bytes: an entry count alone would let these through
    const fat = (p: number) => Array.from({ length: 4 }, (_, i) => ({ id: `res_${p}_${i}`, kind: 'doc', name: 'x'.repeat(20_000), scopeId: PROJECT_SCOPE }));
    f.deliver([{ k: 'snap-begin', base: f.base }, ...Array.from({ length: 10 }, (_, p) => ({ k: 'snap-part', field: 'resources', entries: fat(p) }))]);
    await w.net.run(500);
    expect(f.replica.state).toBe('too-large');
    expect(f.replica.status().lastError?.code).toBe('snapshot-too-large');
    expect(f.replica.diagnostics().snapshotEntries).toBe(0);
    expect(f.replica.copy).toBeNull();
    expect(f.store.load().snapshot).toBeNull();
  });

  it('events past the byte bound: the copy stops within a message of it, rather than growing', async () => {
    const w = new World('fix2-6-event-bytes');
    const guest = w.person('Guest');
    const f = fakeHost(w, guest, { snapshotEntriesMax: 1000, copyBytesMax: 64 * 1024 });
    await w.net.run(500);
    f.deliver([{ k: 'snap-begin', base: f.base }, { k: 'snap-part', field: 'members', entries: [f.member] }, { k: 'snap-end', cursor: 'fake.cursor' }]);
    f.send({ t: 'synced', sub: f.state.sub, pos: 3 });
    await w.net.run(200);
    await f.events(1, 200, (i) => `${i}-${'y'.repeat(2000)}`);
    expect(f.replica.state).toBe('too-large');
    expect(f.replica.status().lastError?.code).toBe('copy-too-large');
    // at most one message past the bound (32 items of about 2 KB here)
    expect(Buffer.byteLength(JSON.stringify(f.replica.copy))).toBeLessThan(64 * 1024 + 80 * 1024);
    expect(entries(f.replica.copy)).toBeLessThan(100);
  });
});

describe('7. a crash between compacting and saving the schedule', () => {
  it('saving first: a crash there costs a generation of slack after the restart, never a second compaction', async () => {
    const w = new World('fix2-7', undefined, 1000);
    const inner = new MemoryHostMetaStore();
    let crash = false;
    const meta: HostMetaStore = { load: () => inner.load(), save: (m) => { if (crash) { crash = false; throw new Error('the process stopped here'); } inner.save(m); } };
    w.createHost(w.person('Owner'), { meta, limits: { basisGenerationMs: 60_000 } });
    for (let i = 0; i < 3; i++) w.host.submitLocal('resource.declare', declare(w, `doc-${i}.md`));
    expect(w.host.log.dedupFloorSeq).toBe(0);
    await w.net.run(58_000);
    // the scheduled moment passes, and the process stops while saving the schedule there
    crash = true;
    await w.net.run(4_000);
    w.restartHost();
    await w.net.run(4_000);
    // one generation for one scheduled moment: the floor moved once
    expect(w.host.log.dedupFloorSeq).toBe(1);
  });
});

describe('8. re-checking members costs no signature work for events that cannot change them', () => {
  it('hundreds of hidden events and public ones verify no member\'s delegation again', async () => {
    const w = new World('fix2-8');
    w.createHost(w.person('Owner'));
    const secret = hiddenScope(w, 'fix2-8-hidden');
    const members: ReplicaHandle[] = [];
    for (const name of ['A', 'B', 'C']) members.push(await w.join(name, w.person(name), 'contributor'));
    const before = w.host.status().counters.delegationsVerified;
    hiddenEvents(w, secret, 300);
    for (let i = 0; i < 20; i++) w.host.submitLocal('resource.declare', declare(w, `public-${i}.md`));
    await w.net.run(5000);
    expect(w.host.status().counters.delegationsVerified - before).toBe(0);
    for (const m of members) expect(copyMatchesHost(w, m)).toBe(true);
  });
});

describe('9. the 30-day cap allows a stated clock tolerance', () => {
  it('a guest six minutes behind reads a 30-day invitation; past the tolerance it is told the invitation expires too far ahead', () => {
    const w = new World('fix2-9');
    w.createHost(w.person('Owner'));
    const inv = w.invite('viewer', { lifetimeMs: COLLAB_LIMITS.invitationLifetimeMs });
    const now = w.net.clock.now;
    expect(parseInvitationText(inv.text, now - 6 * 60_000)).toMatchObject({ ok: true });
    expect(parseInvitationText(inv.text, now - 9 * 60_000)).toMatchObject({ ok: true });
    const far = parseInvitationText(inv.text, now - 11 * 60_000);
    expect(far.ok).toBe(false);
    expect(far.ok ? '' : far.detail).toContain('expires too far ahead');
  });
});

describe('10. retrying below a floor records the revocation once', () => {
  it('two retries with the same revocation, each refused below the floor again, leave one device.revoke', async () => {
    const w = new World('fix2-10');
    w.createHost(w.person('Owner'));
    const person = w.person('Guest');
    const requests: number[] = [];
    const laptop = await w.join('laptop', person, 'contributor', { onFloorTooLow: (r) => requests.push(r.floor) });
    const restore = beginRestoredIdentity(person.key, { knownSeq: person.seq, device: w.person('Spare').devices[0]!.deviceId, now: w.net.clock.now });
    const opened = openStatement(restore.revocation, revocationBodySchema);
    if (!opened.ok) throw new Error('the revocation does not open');
    // every subscription is answered with a refusal below the floor, as the person's own statement says
    w.hostNode.replyFilter = (channel, reply) => {
      if (channel !== 'control' || json(reply).t !== 'subscribed') return reply;
      return canonicalBytes({ t: 'refused', code: 'floor-too-low', detail: 'Below a floor.', reconcile: false, floor: opened.body.floorSeq, floorStatement: restore.revocation });
    };
    w.net.sever(laptop.node.localPeer, w.hostNode.localPeer);
    await w.net.settle(() => laptop.session.state === 'floor-too-low');
    for (let i = 0; i < 2; i++) {
      laptop.session.retry({ revocation: restore.revocation });
      await w.net.settle(() => laptop.session.state === 'floor-too-low');
    }
    expect(requests.length).toBeGreaterThanOrEqual(3);
    expect(laptop.session.commands.filter((e) => e.type === 'device.revoke')).toHaveLength(1);
    w.hostNode.replyFilter = null;
  });
});

describe('11. a transport or store that throws at once leaves nothing stuck', () => {
  it('a request that throws synchronously: the command still goes, without waiting for the connection to drop', async () => {
    const w = new World('fix2-11-request');
    w.createHost(w.person('Owner'));
    const g = await w.join('guest', w.person('Guest'), 'contributor');
    const original = g.node.request.bind(g.node);
    let thrown = 0;
    g.node.request = (peer, channel, id, body, options) => {
      if (thrown === 0 && json(body).t === 'command') { thrown++; throw new TransportError('queue-full'); }
      return original(peer, channel, id, body, options);
    };
    const historyBefore = g.session.history.length;
    const c = g.session.submit('resource.declare', declare(w, 'Thrown once.md'));
    await w.net.settle(() => g.session.commands.find((e) => e.key === c.commandKey)?.durability === 'accepted', 10_000);
    expect(thrown).toBe(1);
    expect(g.session.history.slice(historyBefore)).toEqual([]);
  });

  it('a store write that throws synchronously while sending: nothing changes, and the next try goes', async () => {
    const w = new World('fix2-11-store');
    w.createHost(w.person('Owner'));
    const g = await w.join('guest', w.person('Guest'), 'contributor');
    const original = g.store.putCommand.bind(g.store);
    let thrown = 0;
    g.store.putCommand = (entry) => {
      if (thrown === 0 && entry.durability === 'sent') { thrown++; throw new Error('the disk is busy'); }
      original(entry);
    };
    const c = g.session.submit('resource.declare', declare(w, 'Store threw once.md'));
    expect(g.session.commands.find((e) => e.key === c.commandKey)?.durability).toBe('local');
    await w.net.settle(() => g.session.commands.find((e) => e.key === c.commandKey)?.durability === 'accepted', 10_000);
    expect(thrown).toBe(1);
  });

  it('a greeting whose request throws synchronously is asked again, and the guest joins', async () => {
    const w = new World('fix2-11-hello');
    w.createHost(w.person('Owner'));
    const inv = w.invite('contributor');
    const person = w.person('Guest');
    const node = w.net.node(person.devices[0]!.deviceId, '/sim/guest');
    const original = node.request.bind(node);
    let thrown = 0;
    node.request = (peer, channel, id, body, options) => {
      if (thrown === 0) { thrown++; throw new TransportError('queue-full'); }
      return original(peer, channel, id, body, options);
    };
    const g = w.addReplica('guest', person, { invitation: inv.text });
    // well inside the host's hello deadline, whose disconnect was what used to clear the stuck flag
    await w.net.settle(() => g.session.state === 'connected', 5_000);
    expect(thrown).toBe(1);
    expect(g.session.history).toEqual(['connecting', 'verifying-invitation', 'joining', 'synchronising', 'connected']);
  });
});

describe('12. the smaller leaks', () => {
  it('the gate and the door answer a stranger the same whether or not an invitation is open', async () => {
    const w = new World('fix2-12-gate');
    w.createHost(w.person('Owner'));
    const answers: string[] = [];
    const ask = async (i: number) => {
      const p = w.person(`Stranger ${i}`), raw = new RawPeer(w, w.net.node(p.devices[0]!.deviceId, `/sim/stranger-${i}`));
      const admitted = w.host.admits(p.devices[0]!.deviceId);
      await raw.connect();
      const door = await raw.door();
      answers.push(JSON.stringify({ admitted, connected: raw.connected, t: door.t, step: door.step, nonce: typeof door.nonce === 'string' && door.nonce.length === 43 }));
      raw.node.disconnect(w.hostNode.localPeer);
    };
    await ask(0);
    const inv = w.invite('viewer');
    await ask(1);
    w.host.submitLocal('invite.cancel', { invitationId: inv.invitationId });
    await w.net.run(11 * 60_000);
    await ask(2);
    expect(new Set(answers).size).toBe(1);
    expect(JSON.parse(answers[0]!)).toEqual({ admitted: true, connected: true, t: 'door', step: 'present', nonce: true });
  }, 30_000);

  /**
   * CORE DEFECT (reported, not fixed here: the core is not this package's to edit). Whether a resent accepted command is
   * answered "accepted" or `too-old` depends on how many events the log holds since it, hidden ones included: the core
   * keeps an accepted command's id for `replayHorizonEvents` events counted by global sequence (log.ts, `recentCommands`
   * and the check at line 248). The same public story with 10,001 hidden events in the middle gives the member another
   * answer. A fix needs the horizon counted in something every member sees alike (time, or the deduplication generations
   * this package already gives replicas), with `recentCommands` kept to that horizon in the snapshot. This test passes
   * while the defect stands, and vitest reports it once the core changes.
   */
  async function resentAfterCompaction(hidden: boolean): Promise<string> {
    const w = new World('fix2-12-horizon');
    w.createHost(w.person('Owner'), { limits: { basisGenerationMs: 60_000 } });
    const secret = hiddenScope(w, 'fix2-12-hidden');
    const m = await memberRaw(w, 'Member', 'contributor');
    const envelope = signed(w, m.person, m.hello, 'resource.declare', declare(w, 'Resent.md'));
    const first = await m.raw.request({ t: 'command', envelope });
    expect(first.outcome).toMatchObject({ status: 'accepted' });
    if (hidden) hiddenEvents(w, secret, COLLAB_LIMITS.replayHorizonEvents + 1);
    for (let gen = 0; gen < 2; gen++) {
      w.host.submitLocal('resource.declare', declare(w, `gen-${gen}.md`));
      await w.net.run(61_000);
    }
    const again = await m.raw.request({ t: 'command', envelope });
    return again.outcome.status === 'accepted' ? 'accepted' : `${again.outcome.status}:${again.outcome.code}`;
  }

  it.fails('CORE DEFECT: the answer to a resent accepted command does not depend on hidden events', async () => {
    const without = await resentAfterCompaction(false), withHidden = await resentAfterCompaction(true);
    expect(withHidden).toBe(without);
  }, 120_000);
});
