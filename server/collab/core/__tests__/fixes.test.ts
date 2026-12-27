import { describe, expect, it } from 'vitest';
import { z } from 'zod/v3';
import { PROJECT_SCOPE, agentKey } from '../../../../shared/collab/ids.js';
import { COLLAB_LIMITS } from '../../../../shared/collab/limits.js';
import { deviceAuthorised, effectiveAccess, holdsScope, scopeCapabilities } from '../access.js';
import { decodeIdentityBackup, encodeIdentityBackup } from '../backup.js';
import { coreRegistry } from '../commands.js';
import { canonicalBytes } from '../bytes.js';
import { SIGNING_DOMAINS, authorisedDevices, beginRestoredIdentity, createDelegation, createDeviceKey, createRevocation, deviceKeyFromSeed, signBytes } from '../identity.js';
import { ProjectLog } from '../log.js';
import { makeCursor, openCursor } from '../projection.js';
import { defineCommand } from '../registry.js';
import { MemoryLogStore } from '../store.js';
import { addDevice, answer, as, brief, invite, makePerson, opaque, redeem, seededRandom, team, type Who } from './fixtures.js';

// The fix pass of 2026-11-22: one test per defect the review proved. Each failed before its fix.

const declare = (id: string, scopeId = PROJECT_SCOPE) => ({ resourceId: id, kind: 'doc', name: `Doc ${id}`, scopeId });
const grant = (grantId: string, more: Record<string, unknown> = {}) => ({ grantId, grantee: { kind: 'members' }, agents: 'all', actions: ['agent.run'], scopes: [PROJECT_SCOPE], duration: { kind: 'membership' }, ...more });

describe('1. ids that are names of built-in object properties', () => {
  const NAMES = Object.getOwnPropertyNames(Object.prototype);

  it('refuses every one in every id field of every command type, never throws, and leaves a state that reloads the same', () => {
    const t = team('proto-names');
    const { h, who } = t;
    expect(brief(h.send(who.contributor, 'resource.declare', declare(opaque('doc'))))).toBe('accepted');
    expect(brief(h.send(who.contributor, 'agent.offer', { localAgentId: 'orion', label: 'Orion', runtime: 'claude' }))).toBe('accepted');
    const outsider = as(makePerson(t.random, 'Outsider'));
    const cases: Array<[Who, string, (n: string) => unknown]> = [
      [who.owner, 'invite.create', (n) => ({ invitationId: n, role: 'viewer', secretHash: 'a'.repeat(64), expiresAt: h.now + 60_000 })],
      [outsider, 'invite.redeem', (n) => ({ invitationId: n, secret: 'A'.repeat(43), label: 'Out' })],
      [who.owner, 'invite.cancel', (n) => ({ invitationId: n })],
      [who.owner, 'scope.set', (n) => ({ scopeId: n, label: 'X', restricted: false, overrides: [] })],
      [who.contributor, 'resource.declare', (n) => declare(n)],
      [who.contributor, 'resource.declare', (n) => ({ ...declare(opaque('fresh')), kind: n })],
      [who.contributor, 'resource.declare', (n) => declare(opaque('fresh'), n)],
      [who.contributor, 'resource.update', (n) => ({ resourceId: n, name: 'Y' })],
      [who.contributor, 'resource.update', (n) => ({ resourceId: opaque('doc'), scopeId: n })],
      [who.contributor, 'agent.offer', (n) => ({ localAgentId: n, label: 'A', runtime: 'claude' })],
      [who.contributor, 'agent.offer', (n) => ({ localAgentId: 'kepler', label: 'A', runtime: n })],
      [who.contributor, 'agent.withdraw', (n) => ({ localAgentId: n })],
      [who.contributor, 'grant.set', (n) => grant(n)],
      [who.contributor, 'grant.set', (n) => grant(opaque('g'), { agents: [n] })],
      [who.contributor, 'grant.set', (n) => grant(opaque('g'), { scopes: [n] })],
      [who.contributor, 'grant.set', (n) => grant(opaque('g'), { duration: { kind: 'once', actionKey: n } })],
      [who.contributor, 'grant.set', (n) => grant(opaque('g'), { duration: { kind: 'session', sessionId: n } })],
      [who.contributor, 'grant.revoke', (n) => ({ grantId: n })],
    ];
    const agent = { personId: t.id(who.contributor), deviceId: who.contributor.device.deviceId, localAgentId: 'orion' };
    const envelopeFields: Array<(n: string) => Record<string, unknown>> = [
      (n) => ({ commandId: n }), (n) => ({ causationId: n }), (n) => ({ target: { type: n, id: 'doc2' } }),
      (n) => ({ target: { type: 'resource', id: n } }), (n) => ({ grantId: n }), (n) => ({ sourceCheckpointId: n }),
      (n) => ({ actor: { personId: agent.personId, deviceId: agent.deviceId, agent: { ...agent, localAgentId: n } } }),
    ];
    for (const n of NAMES) {
      for (const [w, type, payload] of cases) {
        let result;
        expect(() => { result = h.send(w, type, payload(n)); }, `${type} ${n}`).not.toThrow();
        expect(brief(result!), `${type} ${n}`).not.toBe('accepted');
      }
      for (const over of envelopeFields) {
        // signed as raw bytes: the signing helper would refuse these names itself, and the host must too
        const bytes = canonicalBytes({ ...h.command(who.contributor, 'resource.declare', declare(opaque('doc2'))), ...over(n) });
        const envelope = { command: bytes, signature: signBytes(who.contributor.device.seed, SIGNING_DOMAINS.command, bytes), delegation: who.contributor.person.delegations.get(who.contributor.device.deviceId)! };
        let result;
        expect(() => { result = h.submit(envelope, who.contributor.device.deviceId); }, `envelope ${n}`).not.toThrow();
        expect(brief(result!), `envelope ${JSON.stringify(over(n))}`).not.toBe('accepted');
      }
    }
    expect(h.log.readOnlyReason).toBeNull();
    expect(Object.keys(t.state().scopes)).toEqual([PROJECT_SCOPE]);
    expect(JSON.stringify(h.reopen().state)).toBe(JSON.stringify(t.state()));
  });

  it('looks ids up as own properties only, even in a state read back from plain JSON', () => {
    const t = team('proto-lookup');
    const plain = JSON.parse(JSON.stringify(t.state()));
    const pid = t.id(t.who.contributor);
    for (const n of NAMES) {
      expect(scopeCapabilities(plain, pid, n).size, n).toBe(0);
      expect(holdsScope(plain, pid, n), n).toBe(false);
      expect(effectiveAccess(plain, { requester: pid, capability: 'read', scopeId: n }, t.h.now).allow, n).toBe(false);
      expect(effectiveAccess(plain, { requester: n, capability: 'read' }, t.h.now).allow, n).toBe(false);
      expect(deviceAuthorised(plain, pid, n, t.h.now), n).toBe(false);
    }
    // a snapshot that went through JSON is given back maps with no inherited keys
    const store = new MemoryLogStore();
    for (const e of t.h.log.events(0, 1000)) store.appendRaw(e);
    store.saveSnapshot(plain);
    const log = ProjectLog.open(store, { localDeviceId: t.who.owner.device.deviceId });
    expect(Object.getPrototypeOf(log.state!.scopes)).toBeNull();
    expect(Object.getPrototypeOf(log.state!.invitations)).toBeNull();
  });

  it('answers a command type whose check throws with a coded refusal, storing nothing', () => {
    const registry = coreRegistry().register(defineCommand({
      type: 'probe.crash', payload: z.object({}).strict(), target: () => ({ type: 'probe', id: 'crash' }),
      decide: () => { throw new Error('boom'); }, reduce: () => {},
    }));
    const t = team('crash', registry);
    const before = t.h.store.outcomeCount;
    let result;
    expect(() => { result = t.h.send(t.who.owner, 'probe.crash', {}); }).not.toThrow();
    expect(result).toMatchObject({ kind: 'refused', refusal: { code: 'host-error' } });
    expect(t.h.store.outcomeCount).toBe(before);
    expect(brief(t.h.send(t.who.owner, 'resource.declare', declare(opaque('after'))))).toBe('accepted');
  });
});

describe('2. a member cannot undo a restriction an owner put on them', () => {
  it('lets a non-owner change their own override only to narrow it', () => {
    const t = team('self-restrict');
    const m = t.id(t.who.maintainer);
    expect(brief(t.h.send(t.who.owner, 'member.grant.set', { personId: m, capability: 'members.manage', granted: true }))).toBe('accepted');
    expect(brief(t.h.send(t.who.owner, 'scope.set', { scopeId: opaque('design'), label: 'Design', restricted: false, overrides: [{ personId: m, add: [], remove: ['edit'] }] }))).toBe('accepted');
    expect(scopeCapabilities(t.state(), m, 'design').has('edit')).toBe(false);
    expect(brief(t.h.send(t.who.maintainer, 'scope.set', { scopeId: opaque('design'), label: 'Design', restricted: false, overrides: [] }))).toMatch(/^rejected:(self-promotion|not-allowed)$/);
    expect(brief(t.h.send(t.who.maintainer, 'scope.set', { scopeId: opaque('design'), label: 'Design', restricted: false, overrides: [{ personId: m, add: [], remove: [] }] }))).toMatch(/^rejected:(self-promotion|not-allowed)$/);
    expect(scopeCapabilities(t.state(), m, 'design').has('edit')).toBe(false);
    expect(brief(t.h.send(t.who.maintainer, 'scope.set', { scopeId: opaque('design'), label: 'Design 2', restricted: false, overrides: [{ personId: m, add: [], remove: ['edit', 'discuss'] }] }))).toBe('accepted');
    expect(scopeCapabilities(t.state(), m, 'design').has('discuss')).toBe(false);
  });
});

describe('3. a device acts for one person for the life of the project', () => {
  it('refuses a revoked device delegated again by another member who holds its key', () => {
    const t = team('stolen-device');
    const victim = t.people.contributor, thief = t.people.reviewer;
    const stolen = victim.devices[0]!;
    const spare = addDevice(victim, t.random, t.h.now);
    expect(brief(t.h.send(as(victim, 1), 'device.revoke', { revocation: createRevocation(victim.key, { seq: ++victim.seq, devices: [stolen.deviceId] }) }))).toBe('accepted');
    expect(deviceAuthorised(t.state(), victim.key.personId, stolen.deviceId, t.h.now)).toBe(false);
    // the thief, a member, has the stolen device's key and delegates it under their own person key
    const copy = deviceKeyFromSeed(stolen.seed);
    thief.devices.push(copy);
    thief.delegations.set(copy.deviceId, createDelegation(thief.key, { deviceId: copy.deviceId, seq: 1000, notBefore: t.h.now - 1000 }));
    expect(brief(t.h.send(as(thief, 1), 'resource.declare', declare(opaque('taken'))))).toBe('refused:bad-delegation');
    expect(deviceAuthorised(t.state(), victim.key.personId, stolen.deviceId, t.h.now)).toBe(false);
    expect(t.state().devices[stolen.deviceId]).toMatchObject({ personId: victim.key.personId });
    expect(spare.deviceId).not.toBe(stolen.deviceId);
  });
});

describe('4. the target revision tells nobody about what they may not see', () => {
  it('answers a stale revision on a hidden resource exactly as on one that does not exist', () => {
    const t = team('revision-leak');
    const S = opaque('vault'), R = opaque('memo');
    expect(brief(t.h.send(t.who.owner, 'scope.set', { scopeId: S, label: 'Vault', restricted: true, overrides: [] }))).toBe('accepted');
    expect(brief(t.h.send(t.who.owner, 'resource.declare', declare(R, S)))).toBe('accepted');
    const ask = (id: string) => answer(t.h.send(t.who.contributor, 'resource.update', { resourceId: id, name: 'Peek' }, { target: { type: 'resource', id, expectedRevision: 7 } }));
    const hidden = ask(R), absent = ask(opaque('nothing'));
    expect([hidden.status, 'code' in hidden ? hidden.code : null, 'detail' in hidden ? hidden.detail : null]).toEqual([absent.status, 'code' in absent ? absent.code : null, 'detail' in absent ? absent.detail : null]);
    // and a holder with a stale revision learns that it changed, not the current number
    const stale = answer(t.h.send(t.who.owner, 'resource.update', { resourceId: R, name: 'New' }, { target: { type: 'resource', id: R, expectedRevision: 5 } }));
    expect(stale).toMatchObject({ status: 'rejected', code: 'revision-conflict' });
    expect('detail' in stale ? stale.detail : '').not.toMatch(/\d/);
  });
});

describe("5. an agent's rights never exceed its owner's", () => {
  it("refuses a viewer's agent a project capability its owner lacks, whoever asks", () => {
    const t = team('agent-owner-cap');
    expect(brief(t.h.send(t.who.viewer, 'agent.offer', { localAgentId: 'helper', label: 'Helper', runtime: 'codex' }))).toBe('accepted');
    expect(brief(t.h.send(t.who.viewer, 'grant.set', grant(opaque('v'))))).toBe('accepted');
    const executor = { personId: t.id(t.who.viewer), deviceId: t.who.viewer.device.deviceId, localAgentId: 'helper' };
    const d = effectiveAccess(t.state(), { requester: t.id(t.who.owner), capability: 'integrate', execution: { executor, action: 'agent.run' } }, t.h.now);
    expect(d.allow).toBe(false);
    expect(d.layers.find((l) => l.layer === 'agent-owner')).toMatchObject({ allow: false, code: 'owner-lacks-capability' });
  });
});

describe('6. a removed member returns with nothing of their old access', () => {
  it('revokes their grants, withdraws their agents, drops their listings and additions, keeps what was taken away', () => {
    const t = team('rejoin');
    const r = t.id(t.who.reviewer);
    const V = opaque('vault');
    expect(brief(t.h.send(t.who.owner, 'scope.set', { scopeId: V, label: 'Vault', restricted: true, overrides: [{ personId: r, add: ['edit'], remove: [] }] }))).toBe('accepted');
    expect(brief(t.h.send(t.who.owner, 'scope.set', { scopeId: opaque('open'), label: 'Open', restricted: false, overrides: [{ personId: r, add: ['edit'], remove: ['discuss'] }] }))).toBe('accepted');
    expect(brief(t.h.send(t.who.contributor, 'agent.offer', { localAgentId: 'orion', label: 'Orion', runtime: 'claude' }))).toBe('accepted');
    expect(brief(t.h.send(t.who.contributor, 'grant.set', grant(opaque('to-reviewer'), { grantee: { kind: 'person', personId: r } })))).toBe('accepted');
    expect(brief(t.h.send(t.who.reviewer, 'agent.offer', { localAgentId: 'kepler', label: 'Kepler', runtime: 'codex' }))).toBe('accepted');
    expect(brief(t.h.send(t.who.reviewer, 'grant.set', grant(opaque('from-reviewer'))))).toBe('accepted');
    expect(brief(t.h.send(t.who.owner, 'member.remove', { personId: r }))).toBe('accepted');
    const s = t.state();
    expect(s.grants[opaque('to-reviewer')]!.revoked).toBe(true);
    expect(s.grants[opaque('from-reviewer')]!.revoked).toBe(true);
    expect(s.agents[agentKey({ deviceId: t.who.reviewer.device.deviceId, localAgentId: 'kepler' })]!.withdrawn).toBe(true);
    expect(s.scopes[V]!.overrides).toEqual([]);
    expect(s.scopes[opaque('open')]!.overrides).toEqual([{ personId: r, add: [], remove: ['discuss'], ownerRemoved: ['discuss'] }]);
    // an override that would give an inactive person access is refused; one that only takes away is kept
    expect(brief(t.h.send(t.who.owner, 'scope.set', { scopeId: V, label: 'Vault', restricted: true, overrides: [{ personId: r, add: [], remove: [] }] }))).toBe('rejected:unknown-member');
    expect(brief(t.h.send(t.who.owner, 'scope.set', { scopeId: opaque('open'), label: 'Open!', restricted: false, overrides: [{ personId: r, add: ['edit'], remove: ['discuss'] }] }))).toBe('rejected:unknown-member');
    expect(brief(t.h.send(t.who.owner, 'scope.set', { scopeId: opaque('open'), label: 'Open!', restricted: false, overrides: [{ personId: r, add: [], remove: ['discuss'] }] }))).toBe('accepted');
    // invited back as a viewer: none of it returns
    const { inv } = invite(t.h, t.who.owner, 'viewer');
    expect(brief(redeem(t.h, t.who.reviewer, inv))).toBe('accepted');
    expect(holdsScope(t.state(), r, V)).toBe(false);
    expect(scopeCapabilities(t.state(), r, 'open').has('edit')).toBe(false);
    const executor = { personId: t.id(t.who.contributor), deviceId: t.who.contributor.device.deviceId, localAgentId: 'orion' };
    expect(effectiveAccess(t.state(), { requester: r, capability: 'read', execution: { executor, action: 'agent.run' } }, t.h.now).allow).toBe(false);
  });
});

describe('7. restoring an older backup authorises no device delegated after it', () => {
  it('jumps the floor past every statement the person could have made since the backup', () => {
    const t = team('older-backup');
    const p = t.people.contributor;
    const file = encodeIdentityBackup({ person: p.key, seq: p.seq }, 'a long passphrase', t.random, { logN: 14, r: 8, p: 1 });
    // after the backup, three more devices, none of which ever acts in the project
    const later = [addDevice(p, t.random, t.h.now), addDevice(p, t.random, t.h.now), addDevice(p, t.random, t.h.now)];
    const restored = decodeIdentityBackup(file, 'a long passphrase');
    if (!restored.ok) throw new Error(restored.code);
    const fresh = createDeviceKey(t.random);
    const start = beginRestoredIdentity(restored.person, { knownSeq: restored.seq, device: fresh.deviceId, now: t.h.now });
    expect(authorisedDevices(p.key.personId, [...p.delegations.values(), start.delegation], [start.revocation], t.h.now)).toEqual([fresh.deviceId]);
    // and in the project: the revocation reaches the host from the new device, and no later device gets in
    p.devices.push(fresh);
    p.delegations.set(fresh.deviceId, start.delegation);
    expect(brief(t.h.send(as(p, p.devices.length - 1), 'device.revoke', { revocation: start.revocation }))).toBe('accepted');
    for (let i = 1; i <= later.length; i++) expect(brief(t.h.send(as(p, i), 'resource.declare', declare(opaque(`later-${i}`))))).toBe('refused:floor-too-low');
    expect(start.nextSeq).toBeLessThan(Number.MAX_SAFE_INTEGER);
  });
});

describe('8. the host runs the one effective-access function on every command', () => {
  it("refuses an agent's command for another member without that device owner's grant", () => {
    const t = team('on-behalf');
    const { h, who, id } = t;
    expect(brief(h.send(who.contributor, 'agent.offer', { localAgentId: 'orion', label: 'Orion', runtime: 'claude' }))).toBe('accepted');
    const orion = as(t.people.contributor, 0, { personId: id(who.contributor), deviceId: who.contributor.device.deviceId, localAgentId: 'orion' });
    // for its own owner, on its owner's rights
    expect(brief(h.send(orion, 'resource.declare', declare(opaque('own'))))).toBe('accepted');
    // for the owner of the project, with no grant: refused
    expect(brief(h.send(orion, 'resource.declare', declare(opaque('r1')), { onBehalfOf: id(who.owner) }))).toBe('rejected:not-allowed');
    expect(brief(h.send(who.contributor, 'grant.set', grant(opaque('g-owner'), { grantee: { kind: 'person', personId: id(who.owner) }, agents: ['orion'] })))).toBe('accepted');
    expect(brief(h.send(orion, 'resource.declare', declare(opaque('r2')), { onBehalfOf: id(who.owner), grantId: opaque('g-owner') }))).toBe('accepted');
    // a grant to one person names the requester itself
    expect(brief(h.send(orion, 'resource.declare', declare(opaque('r3')), { grantId: opaque('g-owner') }))).toBe('accepted');
    // a grant to every member needs the requester named, and the requester's own rights count
    expect(brief(h.send(who.contributor, 'grant.set', grant(opaque('g-all'))))).toBe('accepted');
    expect(brief(h.send(orion, 'resource.declare', declare(opaque('r4')), { grantId: opaque('g-all') }))).toBe('rejected:not-allowed');
    expect(brief(h.send(orion, 'resource.declare', declare(opaque('r5')), { grantId: opaque('g-all'), onBehalfOf: id(who.viewer) }))).toBe('rejected:not-allowed');
    expect(brief(h.send(orion, 'resource.declare', declare(opaque('r6')), { grantId: opaque('g-all'), onBehalfOf: id(who.maintainer) }))).toBe('accepted');
    // a revoked grant
    expect(brief(h.send(who.contributor, 'grant.revoke', { grantId: opaque('g-owner') }))).toBe('accepted');
    expect(brief(h.send(orion, 'resource.declare', declare(opaque('r7')), { grantId: opaque('g-owner') }))).toBe('rejected:not-allowed');
    // a person acting for themselves carries neither
    expect(brief(h.send(who.owner, 'resource.declare', declare(opaque('r8')), { grantId: opaque('g-all') }))).toBe('rejected:not-allowed');
    expect(brief(h.send(who.owner, 'resource.declare', declare(opaque('r9')), { onBehalfOf: id(who.maintainer) }))).toBe('rejected:not-allowed');
  });
});

describe('9. what the host keeps is bounded', () => {
  const KEPT = 512;

  it("answers a non-member's refused redeem without storing it", () => {
    const t = team('non-member-store');
    const { inv } = invite(t.h, t.who.owner, 'viewer');
    const stranger = as(makePerson(t.random, 'Stranger'));
    const before = t.h.store.outcomeCount;
    for (let i = 0; i < 5; i++) expect(brief(redeem(t.h, stranger, inv, 'B'.repeat(43)))).toBe('rejected:invitation-invalid');
    expect(t.h.store.outcomeCount).toBe(before);
    expect(brief(redeem(t.h, stranger, inv))).toBe('accepted');
  });

  it('keeps a bounded number of revoked grants, withdrawn agents and closed invitations, and a pruned one never comes back', () => {
    expect(COLLAB_LIMITS.closedKept).toBe(KEPT);
    const t = team('bounded-state');
    const { h, who } = t;
    const first = invite(h, who.owner, 'viewer').inv;
    h.send(who.owner, 'invite.cancel', { invitationId: first.invitationId });
    for (let i = 0; i < KEPT + 5; i++) {
      h.send(who.contributor, 'grant.set', grant(opaque(`g${i}`)));
      h.send(who.contributor, 'grant.revoke', { grantId: opaque(`g${i}`) });
      h.send(who.contributor, 'agent.offer', { localAgentId: `a${i}`, label: 'A', runtime: 'claude' });
      h.send(who.contributor, 'agent.withdraw', { localAgentId: `a${i}` });
      const { inv } = invite(h, who.owner, 'viewer');
      h.send(who.owner, 'invite.cancel', { invitationId: inv.invitationId });
    }
    const s = t.state();
    expect(Object.values(s.grants).filter((g) => g.revoked).length).toBeLessThanOrEqual(KEPT);
    expect(Object.values(s.agents).filter((a) => a.withdrawn).length).toBeLessThanOrEqual(KEPT);
    expect(Object.values(s.invitations).filter((i) => i.status !== 'open').length).toBeLessThanOrEqual(KEPT);
    expect(s.grants[opaque('g0')]).toBeUndefined();
    // the pruned invitation cannot be redeemed
    // since the second fix pass a pruned id may be given again, by its device's owner, who may give such a grant anyway
    expect(brief(h.send(who.contributor, 'grant.set', grant(opaque('g0'))))).toBe('accepted');
    expect(brief(redeem(h, as(makePerson(t.random, 'Late')), first))).toBe('rejected:invitation-invalid');
  });

  it('closes expired invitations when the next one is made', () => {
    const t = team('expired-invitations');
    const { inv } = invite(t.h, t.who.owner, 'viewer', { lifetimeMs: 60_000 });
    t.h.now += 120_000;
    invite(t.h, t.who.owner, 'viewer');
    expect(t.state().invitations[inv.invitationId]!.status).not.toBe('open');
    expect(brief(redeem(t.h, as(makePerson(t.random, 'Late')), inv))).toBe('rejected:invitation-expired');
  });
});

describe('10. a command id stays taken after compaction', () => {
  it('refuses the same id re-signed with a newer basis, and answers identical bytes with the stored outcome', () => {
    const t = team('dedup-horizon');
    const { h, who } = t;
    const original = h.command(who.owner, 'resource.declare', declare(opaque('once')));
    const env = h.envelope(who.owner, original);
    const first = h.submit(env, who.owner.device.deviceId);
    expect(brief(first)).toBe('accepted');
    for (let i = 0; i < 3; i++) h.send(who.owner, 'resource.declare', declare(opaque(`n${i}`)));
    h.log.compact(h.log.state!.head.seq);
    const resigned = { ...original, basisSeq: h.log.state!.head.seq, payload: declare(opaque('once-again')), target: { type: 'resource', id: opaque('once-again') } };
    expect(brief(h.submit(h.envelope(who.owner, resigned), who.owner.device.deviceId))).toBe('refused:command-id-reused');
    const same = { ...original, basisSeq: h.log.state!.head.seq };
    expect(brief(h.submit(h.envelope(who.owner, same), who.owner.device.deviceId))).toBe('refused:command-id-reused');
    const retry = h.submit(env, who.owner.device.deviceId);
    expect(retry).toMatchObject({ kind: 'outcome', duplicate: true });
    expect(answer(retry)).toEqual(answer(first));
    expect(h.log.state!.resources[opaque('once-again')]).toBeUndefined();
    // and after a restart
    h.reopen();
    expect(brief(h.submit(h.envelope(who.owner, resigned), who.owner.device.deviceId))).toBe('refused:command-id-reused');
  });
});

describe('11. an older delegation does not outlive a newer one', () => {
  it('refuses a delegation below the one the project last saw from the device', () => {
    const t = team('older-delegation');
    const p = t.people.contributor, d = p.devices[0]!;
    const original = p.delegations.get(d.deviceId)!;
    p.delegations.set(d.deviceId, createDelegation(p.key, { deviceId: d.deviceId, seq: ++p.seq, notBefore: t.h.now - 1000, notAfter: t.h.now + 60_000 }));
    expect(brief(t.h.send(as(p), 'resource.declare', declare(opaque('short'))))).toBe('accepted');
    p.delegations.set(d.deviceId, original);
    expect(brief(t.h.send(as(p), 'resource.declare', declare(opaque('old'))))).toBe('refused:bad-delegation');
    t.h.now += 20 * 60_000;
    expect(deviceAuthorised(t.state(), p.key.personId, d.deviceId, t.h.now)).toBe(false);
  });
});

describe('12. nobody learns that a hidden thing exists', () => {
  const KEY = new Uint8Array(32).fill(3);

  it("does not end a member's cursor when a restricted scope that leaves them out is made", () => {
    const t = team('cursor-hidden');
    const x = t.id(t.who.viewer);
    const cursor = makeCursor(KEY, t.state(), x);
    const revision = t.state().members[x]!.accessRevision;
    expect(brief(t.h.send(t.who.owner, 'scope.set', { scopeId: opaque('board'), label: 'Board', restricted: true, overrides: [{ personId: t.id(t.who.contributor), add: [], remove: [] }] }))).toBe('accepted');
    expect(t.state().members[x]!.accessRevision).toBe(revision);
    expect(openCursor(KEY, cursor, t.state(), x).ok).toBe(true);
  });

  it('asks for ids nobody can guess for a restricted scope and for resources declared straight into one', () => {
    const t = team('opaque-ids');
    expect(brief(t.h.send(t.who.owner, 'scope.set', { scopeId: 'payroll', label: 'Payroll', restricted: true, overrides: [] }))).toBe('rejected:invalid-payload');
    const S = opaque('payroll');
    expect(brief(t.h.send(t.who.owner, 'scope.set', { scopeId: S, label: 'Payroll', restricted: true, overrides: [] }))).toBe('accepted');
    expect(brief(t.h.send(t.who.owner, 'resource.declare', declare('salaries', S)))).toBe('rejected:invalid-payload');
    expect(brief(t.h.send(t.who.owner, 'resource.declare', declare(opaque('salaries'), S)))).toBe('accepted');
  });

  it('gives a member who does not hold a scope the same answer a taken id gets anywhere', () => {
    const t = team('taken-ids');
    const m = t.id(t.who.maintainer);
    t.h.send(t.who.owner, 'member.grant.set', { personId: m, capability: 'members.manage', granted: true });
    const S = opaque('board');
    t.h.send(t.who.owner, 'scope.set', { scopeId: S, label: 'Board', restricted: true, overrides: [] });
    const hidden = answer(t.h.send(t.who.maintainer, 'scope.set', { scopeId: S, label: 'Mine', restricted: false, overrides: [] }));
    t.h.send(t.who.contributor, 'resource.declare', declare(opaque('visible')));
    const taken = answer(t.h.send(t.who.maintainer, 'resource.declare', declare(opaque('visible'))));
    expect(hidden).toMatchObject({ status: 'rejected', code: 'exists' });
    expect('detail' in hidden && 'detail' in taken && hidden.detail).toBe('detail' in taken ? taken.detail : null);
  });
});

describe('13. backup files cannot ask for much more work than the defaults', () => {
  it('refuses more than twice the default memory or cost before deriving anything', () => {
    const person = makePerson(seededRandom('backup-bounds'), 'P');
    const file = encodeIdentityBackup({ person: person.key, seq: 1 }, 'passphrase', seededRandom('backup-bounds-2'), { logN: 14, r: 8, p: 1 });
    const patched = (logN: number, r: number, p: number) => { const f = new Uint8Array(file); f[18] = logN; f[19] = r; f[20] = p; return f; };
    for (const [logN, r, p] of [[17, 8, 4], [18, 9, 1], [18, 8, 2], [17, 16, 2]] as const) {
      const started = performance.now();
      expect(decodeIdentityBackup(patched(logN, r, p), 'passphrase'), `${logN} ${r} ${p}`).toMatchObject({ ok: false, code: 'malformed' });
      expect(performance.now() - started).toBeLessThan(200);
    }
    expect(() => encodeIdentityBackup({ person: person.key, seq: 1 }, 'passphrase', seededRandom('x'), { logN: 17, r: 8, p: 3 })).toThrow();
  });
});
