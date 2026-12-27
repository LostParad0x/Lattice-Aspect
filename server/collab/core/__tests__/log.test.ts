import { describe, expect, it } from 'vitest';
import { z } from 'zod/v3';
import { PROJECT_SCOPE } from '../../../../shared/collab/ids.js';
import type { LogEvent } from '../../../../shared/collab/protocol.js';
import { BACKUP_COST, decodeIdentityBackup, encodeIdentityBackup } from '../backup.js';
import { coreRegistry } from '../commands.js';
import { beginRestoredIdentity, createDelegation, createDeviceKey, createRevocation } from '../identity.js';
import { checkInvitationPeer, comparisonCode, decodeInvitationToken, encodeInvitationToken, invitationSecretHash } from '../invitations.js';
import { ProjectLog, eventHash, type SubmitResult } from '../log.js';
import { projectEvents, projectSnapshot } from '../projection.js';
import { defineCommand } from '../registry.js';
import { MemoryLogStore } from '../store.js';
import { Harness, T0, addDevice, as, brief, invite, join, makePerson, opaque, redeem, seededRandom, type Who } from './fixtures.js';

// The project log's state machine (architecture record decisions 2 and 10; BRIEF.md 6.3): invitations (A08), remembered
// membership and devices (A09), duplicates, reordering and lost acknowledgments (A28), clock skew and old commands (A29).

function trio(seed = 'log') {
  const random = seededRandom(seed);
  const alice = makePerson(random, 'Alice'), bob = makePerson(random, 'Bob'), carol = makePerson(random, 'Carol');
  const a = as(alice), b = as(bob), c = as(carol);
  const h = new Harness(random, a);
  expect(brief(h.create())).toBe('accepted');
  return { h, random, alice, bob, carol, a, b, c };
}
const declare = (id: string, name = `Doc ${id}`, scopeId = PROJECT_SCOPE) => ({ resourceId: opaque(id), kind: 'doc', name, scopeId });
/** What a delivery answered: the outcome, or the refusal. */
const answer = (r: SubmitResult) => (r.kind === 'outcome' ? r.outcome : r.refusal);
const detail = (r: SubmitResult) => (r.kind === 'outcome' && r.outcome.status === 'rejected' ? r.outcome.detail : null);

describe('invitations (A08)', () => {
  it('refuses an expired invitation by the host clock', () => {
    const { h, a, b } = trio();
    const { inv } = invite(h, a, 'contributor', { lifetimeMs: 60_000 });
    h.now += 61_000;
    expect(brief(redeem(h, b, inv))).toBe('rejected:invitation-expired');
    expect(h.log.state!.members[b.person.key.personId]).toBeUndefined();
  });

  it('is redeemed once: a second person is refused, while the first one\'s retry gets its own outcome back', () => {
    const { h, a, b, c } = trio();
    const { inv } = invite(h, a, 'contributor');
    const env = h.envelope(b, h.command(b, 'invite.redeem', { invitationId: inv.invitationId, secret: inv.secret, label: 'Bob' }));
    const first = h.submit(env, b.device.deviceId);
    expect(brief(first)).toBe('accepted');
    expect(brief(redeem(h, c, inv))).toBe('rejected:invitation-used');
    const retry = h.submit(env, b.device.deviceId);
    expect(retry).toMatchObject({ kind: 'outcome', duplicate: true });
    expect(answer(retry)).toEqual(answer(first));
  });

  it('refuses a cancelled invitation, and one cancelled by someone who may not', () => {
    const { h, a, b, c } = trio();
    join(h, a, c, 'viewer');
    const { inv } = invite(h, a, 'contributor');
    expect(brief(h.send(c, 'invite.cancel', { invitationId: inv.invitationId }))).toBe('rejected:unknown-invitation');
    expect(brief(h.send(a, 'invite.cancel', { invitationId: inv.invitationId }))).toBe('accepted');
    expect(brief(redeem(h, b, inv))).toBe('rejected:invitation-cancelled');
  });

  it('gives a wrong secret and an unknown invitation the same answer', () => {
    const { h, a, b, random } = trio();
    const { inv } = invite(h, a, 'contributor');
    const wrong = redeem(h, b, inv, Buffer.from(random(32)).toString('base64url'));
    const unknown = h.send(b, 'invite.redeem', { invitationId: 'inv_nothing', secret: inv.secret, label: 'Bob' });
    expect(brief(wrong)).toBe('rejected:invitation-invalid');
    expect(brief(unknown)).toBe('rejected:invitation-invalid');
    expect(detail(wrong)).toBe(detail(unknown));
    // the comparison code is never accepted for the secret
    expect(brief(redeem(h, b, inv, inv.comparisonCode))).toBe('rejected:invalid-payload');
    expect(brief(redeem(h, b, inv))).toBe('accepted');
  });

  it('keeps an invitation for its invitee, and to the peer that redeems it', () => {
    const { h, a, b, c } = trio();
    const { inv } = invite(h, a, 'reviewer', { invitee: b.person.key.personId });
    expect(brief(redeem(h, c, inv))).toBe('rejected:invitation-wrong-person');
    // Bob's redeem arriving over Carol's connection is not Bob's
    const before = h.store.outcomeCount;
    const env = h.envelope(b, h.command(b, 'invite.redeem', { invitationId: inv.invitationId, secret: inv.secret, label: 'Bob' }));
    expect(brief(h.submit(env, c.device.deviceId))).toBe('refused:wrong-peer');
    expect(h.store.outcomeCount).toBe(before);
    expect(brief(h.submit(env, b.device.deviceId))).toBe('accepted');
    expect(h.log.state!.members[b.person.key.personId]).toMatchObject({ role: 'reviewer', status: 'active', label: 'Bob' });
  });

  it('refuses an invitation whose inviter lost the right to give it', () => {
    const { h, a, b, c } = trio();
    join(h, a, b, 'maintainer');
    h.send(a, 'member.grant.set', { personId: b.person.key.personId, capability: 'members.manage', granted: true });
    const { inv, result } = invite(h, b, 'contributor');
    expect(brief(result)).toBe('accepted');
    h.send(a, 'member.grant.set', { personId: b.person.key.personId, capability: 'members.manage', granted: false });
    expect(brief(redeem(h, c, inv))).toBe('rejected:invitation-inviter-lost');
  });

  it('refuses an invitation that would already be expired or would last too long', () => {
    const { h, a } = trio();
    const make = (expiresAt: number) => brief(h.send(a, 'invite.create', { invitationId: `i${expiresAt}`, role: 'viewer', secretHash: 'b'.repeat(64), expiresAt }));
    expect(make(h.now)).toBe('rejected:bad-expiry');
    expect(make(h.now + 31 * 24 * 3_600_000 + 10 * 60_000)).toBe('rejected:bad-expiry');
    expect(make(h.now + 60_000)).toBe('accepted');
  });

  it('never stores, logs or projects the secret', () => {
    const { h, a, b } = trio();
    const { inv } = invite(h, a, 'contributor');
    const redeemed = redeem(h, b, inv);
    const stored = redeemed.kind === 'outcome' ? h.store.readOutcome(redeemed.outcome.commandKey) : null;
    expect(stored?.commandKey).toContain(b.device.deviceId);
    const everything = JSON.stringify([h.log.events(0, 1000), h.log.state, redeemed, stored, projectSnapshot(h.log.state!, a.person.key.personId), projectEvents(h.log.state!, a.person.key.personId, h.log.events(0, 1000))]);
    expect(everything).not.toContain(inv.secret);
    expect(everything).not.toContain(inv.token);
  });

  it('checks on the joining device that the inviting device answered, and reads links strictly', () => {
    const { h, a, b } = trio();
    const { inv } = invite(h, a, 'contributor');
    const read = decodeInvitationToken(inv.token);
    expect(read.ok).toBe(true);
    if (!read.ok) return;
    expect(checkInvitationPeer(read.token, a.device.deviceId, h.now)).toEqual({ ok: true });
    expect(checkInvitationPeer(read.token, b.device.deviceId, h.now)).toMatchObject({ ok: false, code: 'wrong-peer' });
    expect(checkInvitationPeer(read.token, a.device.deviceId, read.token.expiresAt + 1)).toMatchObject({ ok: false, code: 'expired' });
    const body = JSON.parse(Buffer.from(inv.token.slice(4), 'base64url').toString('utf8'));
    for (const bad of ['', 'li1.', 'li1.!!!', inv.token.slice(0, -3), `li1.${Buffer.from(JSON.stringify({ ...body, admin: true })).toString('base64url')}`, `li1.${Buffer.from(JSON.stringify({ ...body, secret: 'short' })).toString('base64url')}`, 'https://example.com/?t=1', 'x'.repeat(5000)]) {
      const r = decodeInvitationToken(bad);
      expect(r.ok, bad.slice(0, 40)).toBe(false);
      if (!r.ok) expect(r.detail).not.toContain(inv.secret);
    }
    expect(decodeInvitationToken('li2.abc')).toMatchObject({ ok: false, code: 'unsupported' });
    expect(encodeInvitationToken(read.token)).toBe(inv.token);
  });

  it('derives a six-digit comparison code both sides compute alike, bound to the secret', () => {
    const { h, a } = trio();
    const { inv } = invite(h, a, 'contributor'), { inv: other } = invite(h, a, 'contributor');
    expect(inv.comparisonCode).toMatch(/^\d{3} \d{3}$/);
    expect(comparisonCode(h.projectId, a.device.deviceId, inv.secret)).toBe(inv.comparisonCode);
    expect(comparisonCode(h.projectId, a.device.deviceId, other.secret)).not.toBe(inv.comparisonCode);
  });

  it('takes nothing but a redeem from someone who is not a member, and stores nothing for them', () => {
    const { h, b } = trio();
    const before = h.store.outcomeCount;
    expect(brief(h.send(b, 'resource.declare', declare('r')))).toBe('refused:not-member');
    expect(brief(h.send(b, 'project.create', { name: 'Mine', creatorLabel: 'Bob' }))).toBe('refused:not-member');
    expect(h.store.outcomeCount).toBe(before);
  });
});

describe('remembered membership, a second device, a revoked device (A09)', () => {
  it('keeps a member across a restart, accepts their second device, and refuses the device they revoke', () => {
    const { h, random, a, bob, b } = trio();
    join(h, a, b, 'contributor');
    h.reopen();
    expect(brief(h.send(b, 'resource.declare', declare('after-restart')))).toBe('accepted');
    // a second device: same person, no new invitation
    addDevice(bob, random, h.now);
    const b2 = as(bob, 1);
    expect(brief(h.send(b2, 'resource.declare', declare('from-second')))).toBe('accepted');
    const me = projectSnapshot(h.log.state!, bob.key.personId)!.members.find((m) => m.personId === bob.key.personId)!;
    expect(me.devices).toEqual([b.device.deviceId, b2.device.deviceId].sort());
    // the old device revoked, from the new one
    const revocation = createRevocation(bob.key, { seq: ++bob.seq, devices: [b.device.deviceId] });
    expect(brief(h.send(b2, 'device.revoke', { revocation }))).toBe('accepted');
    expect(brief(h.send(b, 'resource.declare', declare('from-revoked')))).toBe('refused:device-revoked');
    expect(brief(h.send(b2, 'resource.declare', declare('still-fine')))).toBe('accepted');
    // and after a restart the revocation still holds
    h.reopen();
    expect(brief(h.send(b, 'resource.declare', declare('revoked-after-restart')))).toBe('refused:device-revoked');
    // nobody can revoke another person's devices, even with a good signature of their own
    const alicesStatement = createRevocation(a.person.key, { seq: 99, devices: [b2.device.deviceId] });
    expect(brief(h.send(b2, 'device.revoke', { revocation: alicesStatement }))).toBe('rejected:not-allowed');
  });

  it('authorises no old device after the person key is restored from an older backup', () => {
    const { h, random, a, bob, b } = trio();
    join(h, a, b, 'contributor');
    // the backup is made early; afterwards Bob delegates two more devices, which act in the project
    const file = encodeIdentityBackup({ person: bob.key, seq: bob.seq }, 'a long passphrase', random, { ...BACKUP_COST, logN: 14 });
    const later = [addDevice(bob, random, h.now), addDevice(bob, random, h.now)];
    expect(later.map((_, i) => brief(h.send(as(bob, i + 1), 'resource.declare', declare(`later-${i}`))))).toEqual(['accepted', 'accepted']);
    const restored = decodeIdentityBackup(file, 'a long passphrase');
    if (!restored.ok) throw new Error(restored.code);
    expect(restored.seq).toBeLessThan(bob.seq);
    // the restored key, on a new device
    const fresh = createDeviceKey(random);
    const start = beginRestoredIdentity(restored.person, { knownSeq: restored.seq, device: fresh.deviceId, now: h.now });
    bob.devices.push(fresh);
    bob.delegations.set(fresh.deviceId, start.delegation);
    const b3 = as(bob, bob.devices.length - 1);
    expect(brief(h.send(b3, 'device.revoke', { revocation: start.revocation }))).toBe('accepted');
    expect(brief(h.send(b, 'resource.declare', declare('old-device')))).toBe('refused:floor-too-low');
    for (let i = 0; i < later.length; i++) expect(brief(h.send(as(bob, i + 1), 'resource.declare', declare(`later-again-${i}`)))).toBe('refused:floor-too-low');
    expect(brief(h.send(b3, 'resource.declare', declare('new-device')))).toBe('accepted');
    // the old device comes back only by a new delegation, deliberately
    bob.delegations.set(b.device.deviceId, createDelegation(restored.person, { deviceId: b.device.deviceId, seq: start.nextSeq, notBefore: h.now }));
    expect(brief(h.send(b, 'resource.declare', declare('re-delegated')))).toBe('accepted');
  });
});

describe('duplicates, reordering, delay and lost acknowledgments (A28)', () => {
  it('returns the stored outcome to a retry and appends nothing', () => {
    const { h, a } = trio();
    const env = h.envelope(a, h.command(a, 'resource.declare', declare('r1')));
    const first = h.submit(env, a.device.deviceId);
    const events = h.store.eventCount;
    // the acknowledgment was lost; the device sends the same bytes again, twice
    const second = h.submit(env, a.device.deviceId), third = h.submit(env, a.device.deviceId);
    expect(second).toMatchObject({ kind: 'outcome', duplicate: true, event: null });
    expect(third).toEqual(second);
    expect(second.kind === 'outcome' && second.outcome).toEqual(first.kind === 'outcome' && first.outcome);
    expect(h.store.eventCount).toBe(events);
  });

  it('stores rejections too, so a retry of a refused command is refused the same way', () => {
    const { h, a, b } = trio();
    join(h, a, b, 'viewer');
    const env = h.envelope(b, h.command(b, 'resource.declare', declare('nope')));
    const first = h.submit(env, b.device.deviceId), outcomes = h.store.outcomeCount;
    expect(brief(first)).toBe('rejected:not-allowed');
    h.send(a, 'member.role.set', { personId: b.person.key.personId, role: 'contributor' });
    // even though Bob may now edit, the retry is the same command and gets the same answer
    expect(h.submit(env, b.device.deviceId)).toMatchObject({ kind: 'outcome', duplicate: true, outcome: { status: 'rejected', code: 'not-allowed' } });
    expect(h.store.outcomeCount).toBe(outcomes + 1);
  });

  it('refuses a command id reused for different content', () => {
    const { h, a } = trio();
    const c1 = h.command(a, 'resource.declare', declare('one'));
    h.submit(h.envelope(a, c1), a.device.deviceId);
    expect(brief(h.submit(h.envelope(a, { ...c1, payload: declare('two') , target: { type: 'resource', id: opaque('two') } }), a.device.deviceId))).toBe('refused:command-id-reused');
    expect(h.log.state!.resources[opaque('two')]).toBeUndefined();
  });

  it('decides reordered commands by arrival and expected revision, never by their clocks', () => {
    const { h, a } = trio();
    const create = h.command(a, 'resource.declare', declare('doc'), { issuedAt: T0 + 1000 });
    const rename = h.command(a, 'resource.update', { resourceId: opaque('doc'), name: 'Renamed' }, { issuedAt: T0 + 2000, target: { type: 'resource', id: opaque('doc'), expectedRevision: 1 } });
    // the rename arrives first: there is no such document yet, so it is refused, and stays refused
    expect(brief(h.submit(h.envelope(a, rename), a.device.deviceId))).toBe('rejected:unknown-resource');
    expect(brief(h.submit(h.envelope(a, create), a.device.deviceId))).toBe('accepted');
    expect(brief(h.submit(h.envelope(a, rename), a.device.deviceId))).toBe('rejected:unknown-resource');
    // a rename that expects an older revision than the document has is refused for the revision
    expect(brief(h.send(a, 'resource.update', { resourceId: opaque('doc'), name: 'Renamed' }, { target: { type: 'resource', id: opaque('doc'), expectedRevision: 0 } }))).toBe('rejected:revision-conflict');
    // a fresh command with the revision it now sees is accepted
    expect(brief(h.send(a, 'resource.update', { resourceId: opaque('doc'), name: 'Renamed' }, { target: { type: 'resource', id: opaque('doc'), expectedRevision: 1 } }))).toBe('accepted');
    expect(h.log.state!.resources[opaque('doc')]!.name).toBe('Renamed');
  });

  it('stores nothing when the write fails, so the same command goes through when sent again', () => {
    const { h, a } = trio();
    const env = h.envelope(a, h.command(a, 'resource.declare', declare('crash')));
    const events = h.store.eventCount, outcomes = h.store.outcomeCount, head = h.log.state!.head.seq;
    h.store.failNextCommit = true;
    expect(() => h.submit(env, a.device.deviceId)).toThrow();
    expect([h.store.eventCount, h.store.outcomeCount, h.log.state!.head.seq]).toEqual([events, outcomes, head]);
    expect(h.log.state!.resources[opaque('crash')]).toBeUndefined();
    expect(brief(h.submit(env, a.device.deviceId))).toBe('accepted');
  });

  it('chains every event to the one before, with a content hash and contiguous sequences', () => {
    const { h, a, b } = trio();
    join(h, a, b, 'contributor');
    for (let i = 0; i < 5; i++) h.send(i % 2 ? a : b, 'resource.declare', declare(`r${i}`));
    const events = h.log.events(0, 100);
    events.forEach((e, i) => {
      expect(e.seq).toBe(i + 1);
      expect(e.prevHash).toBe(i === 0 ? null : events[i - 1]!.hash);
      expect(eventHash(e)).toBe(e.hash);
    });
  });
});

describe('clock skew and very old commands (A29)', () => {
  it('orders by arrival whatever the senders\' clocks say', () => {
    const { h, a, b } = trio();
    join(h, a, b, 'contributor');
    h.send(b, 'resource.declare', declare('late'), { issuedAt: T0 + 3 * 3_600_000 });
    h.send(a, 'resource.declare', declare('early'), { issuedAt: T0 - 3 * 3_600_000 });
    const [late, early] = h.log.events(0, 100).slice(-2) as [LogEvent, LogEvent];
    expect([late.target.id, early.target.id]).toEqual([opaque('late'), opaque('early')]);
    expect(late.seq).toBeLessThan(early.seq);
  });

  it('allows a delegation set on a slightly fast clock, within the skew allowance only', () => {
    const { h, random, a, b, bob } = trio();
    join(h, a, b, 'contributor');
    addDevice(bob, random, h.now + 60_000 + 2 * 60_000);
    expect(brief(h.send(as(bob, 1), 'resource.declare', declare('skewed')))).toBe('accepted');
    addDevice(bob, random, h.now + 60_000 + 10 * 60_000);
    expect(brief(h.send(as(bob, 2), 'resource.declare', declare('too-skewed')))).toBe('refused:delegation-not-yet-valid');
  });

  it('refuses a command older than the deduplication horizon for reconciliation, never running it as new', () => {
    const { h, a } = trio();
    const accepted = h.envelope(a, h.command(a, 'resource.declare', declare('kept')));
    expect(brief(h.submit(accepted, a.device.deviceId))).toBe('accepted');
    const delayed = h.envelope(a, h.command(a, 'resource.declare', declare('delayed')));
    for (let i = 0; i < 4; i++) h.send(a, 'resource.declare', declare(`n${i}`));
    const recent = h.envelope(a, h.command(a, 'resource.declare', declare('recent')));
    expect(brief(h.submit(recent, a.device.deviceId))).toBe('accepted');
    const events = h.store.eventCount;
    h.log.compact(h.log.state!.head.seq - 1);
    // never seen: refused, flagged for reconciliation, nothing appended
    const old = h.submit(delayed, a.device.deviceId);
    expect(old).toMatchObject({ kind: 'refused', refusal: { code: 'too-old', reconcile: true } });
    // seen, and its outcome compacted away: the same bytes get its outcome back from the log, and are not run again
    expect(h.submit(accepted, a.device.deviceId)).toMatchObject({ kind: 'outcome', duplicate: true, outcome: { status: 'accepted', target: { id: opaque('kept') } } });
    // within the horizon: still deduplicated
    expect(h.submit(recent, a.device.deviceId)).toMatchObject({ kind: 'outcome', duplicate: true });
    expect(h.store.eventCount).toBe(events);
    // the floor survives a restart
    h.reopen();
    expect(brief(h.submit(delayed, a.device.deviceId))).toBe('refused:too-old');
    expect(h.log.state!.resources[opaque('delayed')]).toBeUndefined();
  });

  it('refuses a command that claims to have seen events the host does not have', () => {
    const { h, a } = trio();
    expect(brief(h.send(a, 'resource.declare', declare('ahead'), { basisSeq: 50 }))).toBe('refused:basis-ahead');
  });
});

describe('authority', () => {
  it('takes commands only for this project, lineage and epoch, and only on its host', () => {
    const { h, a, random } = trio();
    expect(brief(h.send(a, 'resource.declare', declare('p'), { projectId: `sp_${'0'.repeat(32)}` }))).toBe('refused:wrong-project');
    expect(brief(h.send(a, 'resource.declare', declare('p'), { incarnationId: `inc_${'0'.repeat(32)}` }))).toBe('refused:stale-incarnation');
    expect(brief(h.send(a, 'resource.declare', declare('p'), { authorityEpoch: 2 }))).toBe('refused:epoch-ahead');
    expect(brief(h.send(a, 'chat.say', { text: 'hello' }, { target: { type: 'chat', id: 'main' } }))).toBe('refused:unsupported-command');
    const elsewhere = ProjectLog.open(h.store, { localDeviceId: createDeviceKey(random).deviceId });
    expect(brief(elsewhere.submit({ envelope: h.envelope(a, h.command(a, 'resource.declare', declare('p'))), transportPeer: a.device.deviceId, now: h.now }))).toBe('refused:not-host');
    const empty = new Harness(random, a);
    expect(brief(empty.send(a, 'resource.declare', declare('p')))).toBe('refused:unknown-project');
  });

  it('refuses a target other than the one the details are about', () => {
    const { h, a } = trio();
    expect(brief(h.send(a, 'resource.declare', declare('real'), { target: { type: 'resource', id: opaque('other') } }))).toBe('rejected:target-mismatch');
    expect(brief(h.send(a, 'resource.declare', { resourceId: opaque('bad id with spaces') }, { target: { type: 'resource', id: opaque('x') } }))).toBe('rejected:invalid-payload');
  });
});

describe('replay', () => {
  it('reaches the same state from the events alone and from snapshots', () => {
    const { h, a, b } = trio();
    h.reopen({ snapshotEvery: 3 });
    join(h, a, b, 'contributor');
    for (let i = 0; i < 7; i++) h.send(b, 'resource.declare', declare(`d${i}`));
    h.send(a, 'scope.set', { scopeId: opaque('inner'), label: 'Inner', restricted: true, overrides: [{ personId: b.person.key.personId, add: [], remove: [] }] });
    const live = JSON.stringify(h.log.state);
    expect(JSON.stringify(h.reopen().state)).toBe(live);
    const fresh = new MemoryLogStore();
    for (const e of h.log.events(0, 1000)) fresh.appendRaw(e);
    expect(JSON.stringify(ProjectLog.open(fresh, { localDeviceId: a.device.deviceId }).state)).toBe(live);
  });

  it('opens read-only on a changed stored event, and takes no commands', () => {
    const { h, a } = trio();
    h.send(a, 'resource.declare', declare('x'));
    const events = h.log.events(0, 100);
    const broken = new MemoryLogStore();
    events.forEach((e, i) => broken.appendRaw(i === 1 ? { ...e, payload: { ...(e.payload as object), name: 'Changed' } } : e));
    const log = ProjectLog.open(broken, { localDeviceId: a.device.deviceId });
    expect(log.readOnlyReason).toContain('broken at event 2');
    expect(brief(log.submit({ envelope: h.envelope(a, h.command(a, 'resource.declare', declare('y'))), transportPeer: a.device.deviceId, now: h.now }))).toBe('refused:read-only');
  });

  it('keeps events of a type this version does not know, and opens read-only instead of dropping them', () => {
    const random = seededRandom('newer-build');
    const alice = makePerson(random, 'Alice'), a: Who = as(alice);
    // a newer build knows one more command type
    const newer = coreRegistry().register(defineCommand({
      type: 'note.add', payload: z.object({ text: z.string().max(100) }).strict(), target: () => ({ type: 'note', id: 'board' }),
      decide: ({ payload }) => ({ ok: true, event: { payload } }), reduce: () => {},
    }));
    const h = new Harness(random, a);
    h.log = ProjectLog.open(h.store, { localDeviceId: a.device.deviceId, registry: newer });
    h.create();
    expect(brief(h.send(a, 'note.add', { text: 'from the future' }))).toBe('accepted');
    const older = ProjectLog.open(h.store, { localDeviceId: a.device.deviceId });
    expect(older.readOnlyReason).toContain('note.add');
    expect(older.state!.unknownTypes).toEqual(['note.add']);
    expect(older.events(0, 100).map((e) => e.type)).toEqual(['project.create', 'note.add']);
    expect(projectEvents(older.state!, alice.key.personId, older.events(0, 100)).map((p) => p.kind === 'event' && p.event.type)).toEqual(['project.create', 'note.add']);
  });
});

describe('duplicate deliveries converge (property)', () => {
  /** A fixed scenario of commands, all signed up front: the log must reach one result however duplicates interleave. */
  function scenario(seed: string) {
    const random = seededRandom(seed);
    const alice = makePerson(random, 'Alice'), bob = makePerson(random, 'Bob'), carol = makePerson(random, 'Carol');
    const a = as(alice), b = as(bob), c = as(carol);
    const h = new Harness(random, a);
    const out: Array<{ env: ReturnType<Harness['envelope']>; from: string }> = [];
    const add = (who: Who, type: string, payload: unknown, over = {}) => out.push({ env: h.envelope(who, h.command(who, type, payload, over)), from: who.device.deviceId });
    add(a, 'project.create', { name: 'P', creatorLabel: 'Alice' });
    const secretFor = () => ({ invitationId: `inv_${Buffer.from(random(8)).toString('hex')}`, secret: Buffer.from(random(32)).toString('base64url') });
    const ib = secretFor(), ic = secretFor();
    const hash = (id: string, secret: string) => invitationSecretHash(h.projectId, id, secret);
    add(a, 'invite.create', { invitationId: ib.invitationId, role: 'contributor', secretHash: hash(ib.invitationId, ib.secret), expiresAt: T0 + 3_600_000 });
    add(b, 'invite.redeem', { invitationId: ib.invitationId, secret: ib.secret, label: 'Bob' });
    add(a, 'invite.create', { invitationId: ic.invitationId, role: 'viewer', secretHash: hash(ic.invitationId, ic.secret), expiresAt: T0 + 3_600_000 });
    add(c, 'invite.redeem', { invitationId: ic.invitationId, secret: ic.secret, label: 'Carol' });
    for (let i = 0; i < 3; i++) add(b, 'resource.declare', declare(`r${i}`));
    add(c, 'resource.declare', declare('carols'));
    add(a, 'scope.set', { scopeId: opaque('inner'), label: 'Inner', restricted: true, overrides: [] });
    add(b, 'resource.update', { resourceId: opaque('r1'), name: 'Renamed' });
    add(a, 'member.role.set', { personId: carol.key.personId, role: 'contributor' });
    add(c, 'resource.declare', declare('carols'));
    add(c, 'resource.declare', declare('carols-2'));
    add(a, 'invite.redeem', { invitationId: ib.invitationId, secret: ib.secret, label: 'Again' });
    return { out, host: a.device.deviceId };
  }
  const run = (deliveries: Array<{ env: ReturnType<Harness['envelope']>; from: string }>, host: string) => {
    const log = ProjectLog.open(new MemoryLogStore(), { localDeviceId: host });
    const results: SubmitResult[] = deliveries.map((d) => log.submit({ envelope: d.env, transportPeer: d.from, now: T0 }));
    return { log, results };
  };

  it('reaches the same log, state and outcomes for every interleaving of duplicates', () => {
    for (let s = 0; s < 25; s++) {
      const { out, host } = scenario(`converge-${s}`);
      const reference = run(out, host);
      const pick = seededRandom(`interleave-${s}`);
      // each command's first delivery keeps its place in the order; duplicates of any already delivered land anywhere after it
      const deliveries: typeof out = [];
      let next = 0;
      while (next < out.length || deliveries.length < out.length * 3) {
        if (next < out.length && (pick(1)[0]! < 110 || next === 0)) deliveries.push(out[next++]!);
        else deliveries.push(out[pick(1)[0]! % next]!);
      }
      const shuffled = run(deliveries, host);
      expect(shuffled.log.events(0, 1000).map((e) => e.hash), `seed ${s}`).toEqual(reference.log.events(0, 1000).map((e) => e.hash));
      expect(JSON.stringify(shuffled.log.state)).toBe(JSON.stringify(reference.log.state));
      // every delivery of a command got the outcome its first delivery got
      deliveries.forEach((d, i) => expect(answer(shuffled.results[i]!), `seed ${s} delivery ${i}`).toEqual(answer(reference.results[out.indexOf(d)]!)));
      // and the scenario really exercised both answers
      expect(reference.results.map((r) => answer(r).status)).toEqual(expect.arrayContaining(['accepted', 'rejected']));
    }
  });
});
