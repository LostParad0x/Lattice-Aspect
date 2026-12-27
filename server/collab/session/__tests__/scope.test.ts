import { describe, expect, it } from 'vitest';
import { PROJECT_SCOPE } from '../../../../shared/collab/ids.js';
import { seededRandom } from '../../core/__tests__/fixtures.js';
import { SEALED_CURSOR_CHARS } from '../cursor.js';
import { World, copyMatchesHost, outboxSettled, randomId, type ReplicaHandle } from './sim.js';

// Package 2C, what each member receives (architecture decision 9; BRIEF.md 4): a member without a restricted scope
// gets no byte of it over the wire, by event, snapshot, cursor, outcome or presence, including after a reconnect and
// a fresh snapshot, and cannot even tell that anything happened there (A24); access taken away mid-stream stops
// delivery at once, and work queued under removed rights is rejected and kept as drafts (A25, the sync half).

const SECRET_LABEL = 'Acquisition room';
const SECRET_NAME = 'Merger terms draft.md';
const SECRET_NAME_2 = 'Merger terms final.md';

/**
 * The same public story twice; with `hidden`, a scope the outsider is not in sees a great deal of activity (fix pass,
 * 2026-11-22, item 11): about four hundred hidden events in all, through a live stretch, a quiet period long enough for
 * several scheduled generations, a catch-up of more than one batch while the outsider is offline, a reconnect from its
 * cursor and a fresh snapshot after a role change. Every public action is the outsider's or a maintainer replica's, each
 * with its own random source; the owner's device does only hidden work. Since the third fix pass nothing at all differs
 * in what reaches the outsider, cursors included.
 */
async function story(hidden: boolean) {
  const w = new World('a24');
  const owner = w.person('Owner'), insider = w.person('Insider'), outsider = w.person('Outsider');
  w.createHost(owner, { limits: { basisGenerationMs: 60_000 } });
  const I = await w.join('insider', insider, 'contributor');
  const M = await w.join('maintainer', w.person('Maintainer'), 'maintainer');
  // a maintainer manages membership only with the owner's delegated grant (BRIEF.md 4.1)
  w.host.submitLocal('member.grant.set', { personId: M.person.key.personId, capability: 'members.manage', granted: true });
  const X = await w.join('outsider', outsider, 'contributor');
  // hidden ids come from their own source, so the public ones are the same in both stories
  const hiddenRandom = seededRandom('a24-hidden');
  const secret = { scope: randomId(hiddenRandom, 'scope'), resource: randomId(hiddenRandom, 'res'), grant: randomId(hiddenRandom, 'grant') };
  const hiddenWork = (n: number) => {
    if (!hidden) return;
    for (let i = 0; i < n; i++) w.host.submitLocal('resource.declare', { resourceId: randomId(hiddenRandom, 'res'), kind: 'doc', name: `Hidden ${i}`, scopeId: secret.scope });
  };
  I.session.setPresence('active', null);
  await w.net.run(1000);
  X.session.submit('resource.declare', { resourceId: randomId(w.random, 'res'), kind: 'doc', name: 'Outsider notes.md', scopeId: PROJECT_SCOPE });
  await w.net.run(2000);
  // live: the insider works in the hidden scope while the outsider is connected
  if (hidden) {
    w.host.submitLocal('scope.set', { scopeId: secret.scope, label: SECRET_LABEL, restricted: true, overrides: [{ personId: insider.key.personId, add: [], remove: [] }] });
    I.session.submit('resource.declare', { resourceId: secret.resource, kind: 'doc', name: SECRET_NAME, scopeId: secret.scope });
    I.session.submit('resource.update', { resourceId: secret.resource, name: SECRET_NAME_2 });
    I.session.submit('grant.set', { grantId: secret.grant, grantee: { kind: 'members' }, agents: 'all', actions: ['agent.run'], scopes: [secret.scope], duration: { kind: 'membership' } });
  }
  await w.net.run(500);
  hiddenWork(60);
  await w.net.run(1500);
  if (hidden) I.session.setPresence('active', { scopeId: secret.scope, resourceId: secret.resource });
  M.session.submit('resource.declare', { resourceId: randomId(w.random, 'res'), kind: 'doc', name: 'Maintainer notes.md', scopeId: PROJECT_SCOPE });
  await w.net.run(2500);
  // a quiet period: five minutes, five scheduled generations, nothing public at all
  for (let minute = 0; minute < 5; minute++) {
    hiddenWork(10);
    await w.net.run(60_000);
  }
  // offline: forty public events by the maintainer, hidden ones between them, then a catch-up of more than one batch
  w.net.partition(X.node.localPeer, w.hostNode.localPeer);
  for (let i = 0; i < 40; i++) {
    M.session.submit('resource.declare', { resourceId: randomId(w.random, 'res'), kind: 'doc', name: `Public ${i}.md`, scopeId: PROJECT_SCOPE });
    hiddenWork(7);
    await w.net.run(100);
  }
  await w.net.run(2000);
  w.net.heal(X.node.localPeer, w.hostNode.localPeer);
  await w.net.run(10_000);
  // the outsider restarts and resumes from its cursor across whatever happened meanwhile
  w.restartReplica('outsider');
  hiddenWork(20);
  await w.net.run(5000);
  // its role changes, so its cursor dies and it gets a fresh permitted snapshot
  M.session.submit('member.role.set', { personId: outsider.key.personId, role: 'reviewer' });
  await w.net.run(3000);
  hiddenWork(20);
  M.session.submit('resource.declare', { resourceId: randomId(w.random, 'res'), kind: 'doc', name: 'After.md', scopeId: PROJECT_SCOPE });
  await w.net.run(3000);
  return { w, I, M, X: w.replicas.get('outsider')!, secret };
}

const CURSOR_RE = /s3\.[A-Za-z0-9_-]+/g;

/**
 * Everything that reached the outsider, in order, each message with its time, channel, kind, length and bytes. Nothing
 * is blanked (third fix pass): a sealed cursor is a deterministic function of the member's own place, so its bytes are
 * compared like everything else. The property test (`property.test.ts`) checks the same over seeded random workloads.
 */
function outsiderTraffic(w: World, X: ReplicaHandle): string[] {
  return w.net.captured.filter((c) => c.to === X.node.localPeer).map((c) => `${c.at} ${c.channel}:${c.kind} ${c.bytes.byteLength} ${Buffer.from(c.bytes).toString('utf8')}`);
}

describe('a restricted scope leaves no trace on the wire for those outside it (A24)', () => {
  it('sends the excluded member no byte of the restricted events, names or ids, across a reconnect and a snapshot', async () => {
    const { w, I, X, secret } = await story(true);
    const needles = [secret.scope, secret.resource, secret.grant, SECRET_LABEL, SECRET_NAME, SECRET_NAME_2];
    const toOutsider = w.net.bytesTo(X.node.localPeer);
    expect(needles.filter((n) => toOutsider.includes(n))).toEqual([]);
    // the insider got all of it, so the needles were really there to find
    const toInsider = w.net.bytesTo(I.node.localPeer);
    expect(needles.filter((n) => !toInsider.includes(n))).toEqual([]);
    expect(JSON.stringify(X.session.copy)).not.toContain(secret.scope);
    expect(JSON.stringify(X.store.load())).not.toContain(SECRET_NAME);
    expect(copyMatchesHost(w, X) && copyMatchesHost(w, I)).toBe(true);
    // what the outsider did receive across the reconnect and the snapshot (so the search covered both)
    expect(toOutsider).toContain('After.md');
    expect(toOutsider).toContain('"k":"snap-begin"');
  }, 60_000);

  it('the outsider\'s complete traffic (bytes, lengths, order, counts, times) is the same whether or not anything happened in the hidden scope', async () => {
    const withHidden = await story(true), without = await story(false);
    expect(withHidden.w.host.state.head.seq - without.w.host.state.head.seq).toBeGreaterThan(400);
    const a = outsiderTraffic(withHidden.w, withHidden.X), b = outsiderTraffic(without.w, without.X);
    expect(a.length).toBeGreaterThan(15);
    expect(a.length).toBe(b.length);
    for (let i = 0; i < a.length; i++) expect(a[i], `message ${i}`).toBe(b[i]);
    // it covered a catch-up of more than one batch, the reconnect and the snapshot
    expect(a.filter((m) => m.includes('"k":"snap-begin"')).length).toBeGreaterThanOrEqual(2);
    expect(a.some((m) => m.includes('Public 39.md'))).toBe(true);
    // no global sequence numbers, hash chain or head on the wire to count gaps with
    for (const m of a) expect(m).not.toMatch(/"(seq|prevHash|headSeq|createdSeq|closedSeq|givenSeq|offeredSeq|usedSeq)":/);
    // item 1: every cursor ever sent to the outsider, in both stories, has the one sealed length
    const lengths = new Set([withHidden, without].flatMap(({ w, X }) => w.net.captured.filter((c) => c.to === X.node.localPeer).flatMap((c) => (Buffer.from(c.bytes).toString('utf8').match(CURSOR_RE) ?? []).map((s) => s.length))));
    expect([...lengths]).toEqual([SEALED_CURSOR_CHARS]);
  }, 120_000);
});

describe('access taken away while connected (A25, the sync half)', () => {
  it('a narrowed scope stops delivery before the next event and nothing queued for it is sent afterwards', async () => {
    const w = new World('a25-narrow');
    const owner = w.person('Owner'), member = w.person('Member');
    w.createHost(owner);
    const M = await w.join('member', member, 'contributor');
    const scope = randomId(w.random, 'scope');
    w.host.submitLocal('scope.set', { scopeId: scope, label: 'Board papers', restricted: true, overrides: [{ personId: member.key.personId, add: [], remove: [] }] });
    await w.net.settle(() => !!M.session.copy?.scopes.some((s) => s.id === scope));
    // the member stops acknowledging, so what the host makes for it beyond its window waits on the host
    w.net.filter = (c) => !(c.from === M.node.localPeer && c.channel === 'events');
    const names = Array.from({ length: 90 }, (_, i) => `Board paper ${String(i).padStart(3, '0')}.pdf`);
    for (const name of names) w.host.submitLocal('resource.declare', { resourceId: randomId(w.random, 'res'), kind: 'doc', name, scopeId: scope });
    await w.net.run(2000);
    const queuedBefore = w.host.status().peers.find((p) => p.peer === M.node.localPeer)!.queued;
    expect(queuedBefore).toBeGreaterThan(10);
    const sentSoFar = w.net.bytesTo(M.node.localPeer);
    const neverSent = names.filter((n) => !sentSoFar.includes(n));
    expect(neverSent.length).toBe(queuedBefore);
    // The owner takes the member out of the scope; then more happens in it
    const narrowedAt = w.net.clock.now;
    w.host.submitLocal('scope.set', { scopeId: scope, label: 'Board papers', restricted: true, overrides: [] });
    const queuedAfter = w.host.status().peers.find((p) => p.peer === M.node.localPeer)!.queued;
    expect(queuedAfter).toBeLessThan(queuedBefore); // the waiting items were thrown away for a snapshot's few parts
    w.host.submitLocal('resource.declare', { resourceId: randomId(w.random, 'res'), kind: 'doc', name: 'Board paper after.pdf', scopeId: scope });
    w.net.filter = null;
    await w.net.settle(() => copyMatchesHost(w, M));
    const after = w.net.bytesTo(M.node.localPeer, narrowedAt);
    expect(neverSent.filter((n) => after.includes(n))).toEqual([]);
    expect(after).not.toContain('Board paper after.pdf');
    expect(after).not.toContain(scope);
    expect(M.session.copy!.scopes.map((s) => s.id)).toEqual([PROJECT_SCOPE]);
    expect(M.session.copy!.resources).toEqual([]);
  }, 60_000);

  it('a member removed while connected is told at once, gets nothing more, and its later commands become drafts', async () => {
    const w = new World('a25-remove');
    const owner = w.person('Owner'), member = w.person('Member');
    w.createHost(owner);
    const M = await w.join('member', member, 'contributor');
    const stay = await w.join('stay', w.person('Stays'), 'contributor');
    const late = M.session.submit('resource.declare', { resourceId: randomId(w.random, 'res'), kind: 'doc', name: 'Too late.md', scopeId: PROJECT_SCOPE });
    // the removal reaches the host before the member's command does
    w.host.submitLocal('member.remove', { personId: member.key.personId });
    const removedAt = w.net.clock.now;
    w.host.submitLocal('resource.declare', { resourceId: randomId(w.random, 'res'), kind: 'doc', name: 'After removal.md', scopeId: PROJECT_SCOPE });
    await w.net.settle(() => M.session.state === 'access-removed' && outboxSettled(M));
    expect(M.session.status().lastError?.code).toBe('not-member');
    expect(M.session.commands.find((e) => e.key === late.commandKey)).toMatchObject({ durability: 'rejected', reason: { code: 'not-member' } });
    expect(w.net.bytesTo(M.node.localPeer, removedAt)).not.toContain('After removal.md');
    expect(() => M.session.submit('resource.declare', { resourceId: randomId(w.random, 'res'), kind: 'doc', name: 'x', scopeId: PROJECT_SCOPE })).toThrow('no longer has access');
    await w.net.run(5000);
    expect(w.net.link(M.node.localPeer, w.hostNode.localPeer)).toBeUndefined(); // the host closed the connection after telling it
    await w.net.settle(() => !!stay.session.copy?.resources.some((r) => r.name === 'After removal.md'));
    expect(w.host.status().members.find((m) => m.personId === member.key.personId)?.status).toBe('removed');
  }, 60_000);

  it('commands queued offline under a role that was narrowed meanwhile are rejected by the host and kept as drafts', async () => {
    const w = new World('a25-queued');
    w.createHost(w.person('Owner'));
    const n = await w.join('n', w.person('Noor'), 'contributor');
    w.net.partition(n.node.localPeer, w.hostNode.localPeer);
    const queued = [0, 1].map((i) => n.session.submit('resource.declare', { resourceId: randomId(w.random, 'res'), kind: 'doc', name: `queued-${i}.md`, scopeId: PROJECT_SCOPE }).commandKey);
    w.host.submitLocal('member.role.set', { personId: n.person.key.personId, role: 'viewer' });
    await w.net.run(2000);
    w.net.heal(n.node.localPeer, w.hostNode.localPeer);
    await w.net.settle(() => n.session.state === 'connected' && outboxSettled(n) && copyMatchesHost(w, n));
    for (const key of queued) expect(n.session.commands.find((e) => e.key === key)).toMatchObject({ durability: 'rejected', reason: { code: 'not-allowed' } });
    expect(n.session.status().drafts).toBe(2);
    expect(n.session.copy!.members.find((m) => m.personId === n.person.key.personId)?.role).toBe('viewer');
    expect(Object.values(w.host.state.resources)).toEqual([]);
  }, 60_000);
});

describe('presence', () => {
  it('is ephemeral, latest wins, never written to the log, and projected: no focus on what a recipient cannot see', async () => {
    const w = new World('presence');
    const owner = w.person('Owner'), insider = w.person('Insider'), peer = w.person('Peer'), outsider = w.person('Outsider');
    w.createHost(owner);
    const I = await w.join('insider', insider, 'contributor');
    const P = await w.join('peer', peer, 'contributor');
    const X = await w.join('outsider', outsider, 'contributor');
    const scope = randomId(w.random, 'scope'), doc = randomId(w.random, 'res');
    w.host.submitLocal('scope.set', { scopeId: scope, label: 'Inner circle', restricted: true, overrides: [insider, peer].map((p) => ({ personId: p.key.personId, add: [], remove: [] })) });
    w.host.submitLocal('resource.declare', { resourceId: doc, kind: 'doc', name: 'Inner plan.md', scopeId: scope });
    await w.net.run(2000);
    const events = w.hostStore.eventCount;
    const seen = (by: ReplicaHandle) => by.session.status().members.find((m) => m.personId === insider.key.personId)!.devices[0]!;
    I.session.setPresence('active', { scopeId: scope, resourceId: doc });
    await w.net.run(500);
    expect(seen(P)).toMatchObject({ connection: 'connected', focus: { scopeId: scope, resourceId: doc } });
    expect(seen(X)).toMatchObject({ connection: 'connected', focus: null });
    I.session.setPresence('active', { scopeId: PROJECT_SCOPE, resourceId: null });
    I.session.setPresence('away');
    await w.net.run(500);
    expect(seen(X)).toMatchObject({ connection: 'away', focus: null });
    expect(seen(P).connection).toBe('away');
    expect(w.hostStore.eventCount).toBe(events);
    expect(w.net.bytesTo(X.node.localPeer)).not.toContain(scope);
    // it expires when the device stops refreshing it, and says disconnected when the device goes
    I.session.setPresence('active');
    await w.net.run(500);
    I.stopTicks();
    await w.net.run(w.host.limits.presenceTtlMs + 2000);
    expect(seen(X).connection).toBe('away');
    w.net.sever(I.node.localPeer, w.hostNode.localPeer);
    await w.net.run(200);
    expect(seen(X).connection).toBe('disconnected');
    expect(w.host.status().members.find((m) => m.personId === insider.key.personId)!.devices[0]!.connection).toBe('disconnected');
  }, 60_000);
});
