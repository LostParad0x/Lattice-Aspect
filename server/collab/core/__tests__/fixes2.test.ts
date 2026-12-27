import { describe, expect, it } from 'vitest';
import { z } from 'zod/v3';
import { PROJECT_SCOPE } from '../../../../shared/collab/ids.js';
import { COLLAB_LIMITS } from '../../../../shared/collab/limits.js';
import type { Refusal } from '../../../../shared/collab/protocol.js';
import { deviceAuthorised, effectiveAccess } from '../access.js';
import { decodeIdentityBackup, encodeIdentityBackup } from '../backup.js';
import { coreRegistry } from '../commands.js';
import * as identity from '../identity.js';
import { projectEvents } from '../projection.js';
import { defineCommand } from '../registry.js';
import { answer, as, brief, invite, makePerson, opaque, redeem, team, type Who } from './fixtures.js';

// The second fix pass of 2026-11-22: one test per item the re-review proved still broken or newly broken. Each failed
// before its fix.

const { beginRestoredIdentity, createDelegation, createDeviceKey } = identity;
const declare = (id: string, scopeId = PROJECT_SCOPE) => ({ resourceId: id, kind: 'doc', name: `Doc ${id}`, scopeId });
const grant = (grantId: string, more: Record<string, unknown> = {}) => ({ grantId, grantee: { kind: 'members' }, agents: 'all', actions: ['agent.run'], scopes: [PROJECT_SCOPE], duration: { kind: 'membership' }, ...more });
const offer = (t: ReturnType<typeof team>, w: Who, localAgentId = 'orion') => {
  expect(brief(t.h.send(w, 'agent.offer', { localAgentId, label: 'Agent', runtime: 'claude' }))).toBe('accepted');
  return as(w.person, 0, { personId: t.id(w), deviceId: w.device.deviceId, localAgentId });
};

describe('A. an agent acts on the delegation its command carries', () => {
  it('accepts an agent command on a renewed delegation after the recorded one lapsed', () => {
    const t = team('renewed-delegation');
    const p = t.people.contributor, d = p.devices[0]!;
    p.delegations.set(d.deviceId, createDelegation(p.key, { deviceId: d.deviceId, seq: ++p.seq, notBefore: t.h.now - 1000, notAfter: t.h.now + 60_000 }));
    const orion = offer(t, t.who.contributor);
    t.h.now += 20 * 60_000;
    p.delegations.set(d.deviceId, createDelegation(p.key, { deviceId: d.deviceId, seq: ++p.seq, notBefore: t.h.now - 1000 }));
    const env = t.h.envelope(orion, t.h.command(orion, 'resource.declare', declare(opaque('renewed'))));
    expect(brief(t.h.submit(env, d.deviceId))).toBe('accepted');
    expect(deviceAuthorised(t.state(), p.key.personId, d.deviceId, t.h.now)).toBe(true);
  });
});

describe('B. a projection reads only what its event carries', () => {
  it('keeps a grant revocation visible to the people who may see the grant after the grant is pruned', () => {
    const t = team('revoke-projection');
    const G = opaque('grant-b');
    expect(brief(t.h.send(t.who.contributor, 'grant.set', grant(G)))).toBe('accepted');
    expect(brief(t.h.send(t.who.contributor, 'grant.revoke', { grantId: G }))).toBe('accepted');
    // the state as it is after pruning: the grant record is gone, its events are not
    const pruned = structuredClone(t.state());
    delete pruned.grants[G];
    for (const w of [t.who.owner, t.who.viewer]) {
      const types = projectEvents(pruned, t.id(w), t.h.log.events(0, 1000), t.h.log.registry).flatMap((p) => (p.kind === 'event' && p.event.target.id === G ? [p.event.type] : []));
      expect(types).toEqual(['grant.set', 'grant.revoke']);
    }
  });
});

describe('5. one-action grants are used up; session grants end with their session', () => {
  it('lets a one-action grant carry one command, answers its retry, and refuses any other', () => {
    const t = team('once-grant');
    const orion = offer(t, t.who.contributor);
    const G = opaque('once');
    expect(brief(t.h.send(t.who.contributor, 'grant.set', grant(G, { grantee: { kind: 'person', personId: t.id(t.who.owner) }, agents: ['orion'], duration: { kind: 'once', actionKey: 'run-1' } })))).toBe('accepted');
    const first = t.h.envelope(orion, t.h.command(orion, 'resource.declare', declare(opaque('once-1')), { grantId: G, causationId: 'run-1' }));
    expect(brief(t.h.submit(first, t.who.contributor.device.deviceId))).toBe('accepted');
    expect(t.h.submit(first, t.who.contributor.device.deviceId)).toMatchObject({ kind: 'outcome', duplicate: true, outcome: { status: 'accepted' } });
    expect(brief(t.h.send(orion, 'resource.declare', declare(opaque('once-2')), { grantId: G, causationId: 'run-1' }))).toBe('rejected:not-allowed');
    expect(brief(t.h.send(orion, 'resource.declare', declare(opaque('once-3')), { grantId: G, causationId: 'run-1' }))).toBe('rejected:not-allowed');
  });

  it('keeps a session grant in force until its owner ends the session', () => {
    const t = team('session-grant');
    const orion = offer(t, t.who.contributor);
    const S = opaque('session');
    expect(brief(t.h.send(t.who.contributor, 'grant.set', grant(S, { duration: { kind: 'session', sessionId: 'pairing-1' } })))).toBe('accepted');
    const asMaintainer = { grantId: S, onBehalfOf: t.id(t.who.maintainer) };
    expect(brief(t.h.send(orion, 'resource.declare', declare(opaque('s-1')), asMaintainer))).toBe('accepted');
    expect(brief(t.h.send(orion, 'resource.declare', declare(opaque('s-2')), asMaintainer))).toBe('accepted');
    // someone else cannot end it
    expect(brief(t.h.send(t.who.maintainer, 'session.end', { sessionId: 'pairing-1' }))).toBe('rejected:no-change');
    expect(brief(t.h.send(t.who.contributor, 'session.end', { sessionId: 'pairing-1' }))).toBe('accepted');
    expect(brief(t.h.send(orion, 'resource.declare', declare(opaque('s-3')), asMaintainer))).toBe('rejected:not-allowed');
  });
});

describe('7. two restores with a clock running behind', () => {
  it('refuses the lower floor with the floor it knows, and lets the key holder re-issue above it', () => {
    const t = team('two-restores');
    const p = t.people.contributor, PASS = 'a long passphrase';
    const older = encodeIdentityBackup({ person: p.key, seq: p.seq }, PASS, t.random, { logN: 14, r: 8, p: 1 });
    const addKeyDevice = (delegation: (deviceId: string) => ReturnType<typeof createDelegation>) => {
      const d = createDeviceKey(t.random);
      p.devices.push(d);
      p.delegations.set(d.deviceId, delegation(d.deviceId));
      return as(p, p.devices.length - 1);
    };
    // restore 1, at the right time
    let first!: ReturnType<typeof beginRestoredIdentity>;
    const r1 = addKeyDevice((id) => (first = beginRestoredIdentity(p.key, { knownSeq: p.seq, device: id, now: t.h.now })).delegation);
    expect(brief(t.h.send(r1, 'device.revoke', { revocation: first.revocation }))).toBe('accepted');
    // a device delegated after it
    const b = addKeyDevice((id) => createDelegation(p.key, { deviceId: id, seq: first.nextSeq, notBefore: t.h.now - 1000 }));
    expect(brief(t.h.send(b, 'resource.declare', declare(opaque('from-b'))))).toBe('accepted');
    // restore 2, from the older backup, on a clock thirty days behind
    const restored = decodeIdentityBackup(older, PASS);
    if (!restored.ok) throw new Error(restored.code);
    let second!: ReturnType<typeof beginRestoredIdentity>;
    const r2 = addKeyDevice((id) => (second = beginRestoredIdentity(restored.person, { knownSeq: restored.seq, device: id, now: t.h.now - 30 * 24 * 3_600_000 })).delegation);
    const refused = t.h.send(r2, 'device.revoke', { revocation: second.revocation });
    expect(refused).toMatchObject({ kind: 'refused', refusal: { code: 'floor-too-low' } });
    const known = (refused as { refusal: Refusal & { floor?: number } }).refusal.floor!;
    expect(known).toBeGreaterThanOrEqual(first.nextSeq - 1);
    // the key holder re-issues its floor and delegation above it
    const again = identity.reissueAboveFloor(restored.person, { knownFloor: known, device: r2.device.deviceId, now: t.h.now });
    p.delegations.set(r2.device.deviceId, again.delegation);
    expect(brief(t.h.send(r2, 'device.revoke', { revocation: again.revocation }))).toBe('accepted');
    expect(brief(t.h.send(b, 'resource.declare', declare(opaque('b-after'))))).toMatch(/^refused:(floor-too-low|device-revoked)$/);
    expect(brief(t.h.send(r1, 'resource.declare', declare(opaque('r1-after'))))).toMatch(/^refused:(floor-too-low|device-revoked)$/);
    expect(brief(t.h.send(r2, 'resource.declare', declare(opaque('r2-after'))))).toBe('accepted');
  });
});

describe('12. nobody learns that a hidden thing exists', () => {
  it('asks for opaque ids for every new resource, scope and grant, whatever already exists', () => {
    const t = team('opaque-always');
    expect(brief(t.h.send(t.who.contributor, 'resource.declare', declare('readme')))).toBe('rejected:invalid-payload');
    expect(brief(t.h.send(t.who.owner, 'scope.set', { scopeId: 'design', label: 'Design', restricted: false, overrides: [] }))).toBe('rejected:invalid-payload');
    expect(brief(t.h.send(t.who.contributor, 'grant.set', grant('g1')))).toBe('rejected:invalid-payload');
    // the whole-project scope keeps its name
    expect(brief(t.h.send(t.who.owner, 'scope.set', { scopeId: PROJECT_SCOPE, label: 'Everything', restricted: false, overrides: [] }))).toBe('accepted');
  });

  it('answers every target a sender may not know exactly as one that does not exist', () => {
    const t = team('existence-table');
    const { h, who, id } = t;
    const V = opaque('vault'), U = opaque('open'), hiddenResource = opaque('memo'), openResource = opaque('open-doc'), ownerGrant = opaque('owner-grant');
    h.send(who.owner, 'scope.set', { scopeId: V, label: 'Vault', restricted: true, overrides: [] });
    h.send(who.owner, 'scope.set', { scopeId: U, label: 'Open', restricted: false, overrides: [{ personId: id(who.reviewer), add: [], remove: ['read'] }] });
    h.send(who.owner, 'resource.declare', declare(hiddenResource, V));
    h.send(who.owner, 'resource.declare', declare(openResource, U));
    h.send(who.owner, 'grant.set', grant(ownerGrant, { scopes: [V] }));
    const { inv } = invite(h, who.owner, 'viewer');
    const stranger = as(makePerson(t.random, 'Stranger'));
    h.send(who.owner, 'grant.set', grant(opaque('session-grant'), { duration: { kind: 'session', sessionId: 'owners-session' } }));
    const rows: Array<[string, Who, (target: 'hidden' | 'absent') => [string, unknown]]> = [
      ['resource.update, restricted scope', who.contributor, (k) => ['resource.update', { resourceId: k === 'hidden' ? hiddenResource : opaque('none-1'), name: 'X' }]],
      ['resource.update, reading removed', who.reviewer, (k) => ['resource.update', { resourceId: k === 'hidden' ? openResource : opaque('none-2'), name: 'X' }]],
      ['resource.declare into a scope', who.contributor, (k) => ['resource.declare', declare(opaque('new'), k === 'hidden' ? V : opaque('none-3'))]],
      ['grant.set naming a scope', who.contributor, (k) => ['grant.set', grant(opaque('g-new'), { scopes: [k === 'hidden' ? V : opaque('none-4')] })]],
      ['grant.revoke', who.contributor, (k) => ['grant.revoke', { grantId: k === 'hidden' ? ownerGrant : opaque('none-5') }]],
      ['invite.cancel', who.viewer, (k) => ['invite.cancel', { invitationId: k === 'hidden' ? inv.invitationId : 'inv_' + '0'.repeat(32) }]],
      ['invite.redeem, no secret', stranger, (k) => ['invite.redeem', { invitationId: k === 'hidden' ? inv.invitationId : 'inv_' + '0'.repeat(32), secret: 'C'.repeat(43), label: 'S' }]],
      ['session.end', who.contributor, (k) => ['session.end', { sessionId: k === 'hidden' ? 'owners-session' : 'nobodys-session' }]],
    ];
    for (const [name, sender, build] of rows) {
      const reply = (k: 'hidden' | 'absent') => { const [type, payload] = build(k); const a = answer(h.send(sender, type, payload)); return [a.status, 'code' in a ? a.code : null, 'detail' in a ? a.detail : null]; };
      const hidden = reply('hidden'), absent = reply('absent');
      expect(hidden, name).toEqual(absent);
      expect(hidden[0], name).not.toBe('accepted');
    }
  });
});

describe('2. a restriction an owner set is lifted only by an owner', () => {
  it('stops a maintainer lifting an owner-set removal or an owner-set restricted listing for someone else', () => {
    const t = team('owner-restrictions');
    const m = t.id(t.who.maintainer), c = t.id(t.who.contributor), r = t.id(t.who.reviewer);
    t.h.send(t.who.owner, 'member.grant.set', { personId: m, capability: 'members.manage', granted: true });
    const D = opaque('design'), V = opaque('vault');
    expect(brief(t.h.send(t.who.owner, 'scope.set', { scopeId: D, label: 'Design', restricted: false, overrides: [{ personId: c, add: [], remove: ['edit'] }] }))).toBe('accepted');
    expect(brief(t.h.send(t.who.maintainer, 'scope.set', { scopeId: D, label: 'Design', restricted: false, overrides: [] }))).toBe('rejected:not-allowed');
    // a maintainer may add a restriction of their own and lift that one
    expect(brief(t.h.send(t.who.maintainer, 'scope.set', { scopeId: D, label: 'Design', restricted: false, overrides: [{ personId: c, add: [], remove: ['edit', 'discuss'] }] }))).toBe('accepted');
    expect(brief(t.h.send(t.who.maintainer, 'scope.set', { scopeId: D, label: 'Design', restricted: false, overrides: [{ personId: c, add: [], remove: ['edit'] }] }))).toBe('accepted');
    // an owner-restricted scope: no unrestricting it and no listing someone new in it
    expect(brief(t.h.send(t.who.owner, 'scope.set', { scopeId: V, label: 'Vault', restricted: true, overrides: [{ personId: m, add: [], remove: [] }] }))).toBe('accepted');
    expect(brief(t.h.send(t.who.maintainer, 'scope.set', { scopeId: V, label: 'Vault', restricted: false, overrides: [{ personId: m, add: [], remove: [] }] }))).toBe('rejected:not-allowed');
    expect(brief(t.h.send(t.who.maintainer, 'scope.set', { scopeId: V, label: 'Vault', restricted: true, overrides: [{ personId: m, add: [], remove: [] }, { personId: r, add: [], remove: [] }] }))).toBe('rejected:not-allowed');
    // The owner can lift both
    expect(brief(t.h.send(t.who.owner, 'scope.set', { scopeId: D, label: 'Design', restricted: false, overrides: [] }))).toBe('accepted');
    expect(brief(t.h.send(t.who.owner, 'scope.set', { scopeId: V, label: 'Vault', restricted: false, overrides: [] }))).toBe('accepted');
  });
});

describe('1. a fault while checking tells the peer nothing', () => {
  it('answers with a fixed code and detail, whatever was thrown', () => {
    const throwing = (type: string, value: unknown) => defineCommand({ type, payload: z.object({}).strict(), target: () => ({ type: 'probe', id: type }), decide: () => { throw value; }, reduce: () => {} });
    const registry = coreRegistry().register(throwing('probe.error', new Error('secret path C:/private/thing'))).register(throwing('probe.null', null)).register(throwing('probe.string', 'raw text'));
    const t = team('host-error', registry);
    const replies = ['probe.error', 'probe.null', 'probe.string'].map((type) => {
      let result;
      expect(() => { result = t.h.send(t.who.owner, type, {}); }, type).not.toThrow();
      return result as unknown as { kind: string; refusal: Refusal };
    });
    for (const r of replies) expect(r).toMatchObject({ kind: 'refused', refusal: { code: 'host-error' } });
    expect(new Set(replies.map((r) => r.refusal.detail)).size).toBe(1);
    expect(JSON.stringify(replies)).not.toMatch(/secret|private|raw text/);
  });
});

describe('6. a departing member\'s invitations go with them', () => {
  it('cancels the open invitations of a member who is removed, so they do not return with the right to invite', () => {
    const t = team('departing-inviter');
    const m = t.id(t.who.maintainer);
    t.h.send(t.who.owner, 'member.grant.set', { personId: m, capability: 'members.manage', granted: true });
    const { inv } = invite(t.h, t.who.maintainer, 'contributor');
    expect(brief(t.h.send(t.who.owner, 'member.remove', { personId: m }))).toBe('accepted');
    expect(t.state().invitations[inv.invitationId]!.status).toBe('cancelled');
    const { inv: back } = invite(t.h, t.who.owner, 'maintainer');
    expect(brief(redeem(t.h, t.who.maintainer, back))).toBe('accepted');
    t.h.send(t.who.owner, 'member.grant.set', { personId: m, capability: 'members.manage', granted: true });
    expect(brief(redeem(t.h, as(makePerson(t.random, 'Late')), inv))).toBe('rejected:invitation-cancelled');
  });
});

describe('9. what the state keeps of ids is bounded', () => {
  it('forgets pruned grants entirely, and lets only the device owner recreate one in its old form', () => {
    const t = team('bounded-ids');
    const { h, who } = t;
    const orion = offer(t, who.contributor);
    const G0 = opaque('grant-0');
    h.send(who.contributor, 'grant.set', grant(G0));
    h.send(who.contributor, 'grant.revoke', { grantId: G0 });
    for (let i = 1; i <= COLLAB_LIMITS.closedKept + 2; i++) {
      h.send(who.contributor, 'grant.set', grant(opaque(`grant-${i}`)));
      h.send(who.contributor, 'grant.revoke', { grantId: opaque(`grant-${i}`) });
    }
    const s = t.state();
    expect(s.grants[G0]).toBeUndefined();
    expect(Object.keys(s.revisions).filter((k) => k.startsWith('grant:')).length).toBeLessThanOrEqual(COLLAB_LIMITS.closedKept);
    // someone else recreating it gets a grant of their own device, which gives nothing on the old one's device
    expect(brief(h.send(who.maintainer, 'grant.set', grant(G0)))).toBe('accepted');
    const executor = { personId: t.id(who.contributor), deviceId: who.contributor.device.deviceId, localAgentId: 'orion' };
    expect(effectiveAccess(t.state(), { requester: t.id(who.owner), capability: 'read', execution: { executor, action: 'agent.run', grantId: G0 } }, h.now).allow).toBe(false);
    expect(brief(h.send(orion, 'resource.declare', declare(opaque('via-old')), { grantId: G0, onBehalfOf: t.id(who.owner) }))).toBe('rejected:not-allowed');
  });
});

describe('10. two events never share a command key', () => {
  it('keeps keys unique when the author re-signs an id beyond the replay horizon', () => {
    const t = team('horizon-keys');
    const { h, who } = t;
    const original = h.command(who.owner, 'resource.declare', declare(opaque('first')));
    const first = h.envelope(who.owner, original);
    expect(brief(h.submit(first, who.owner.device.deviceId))).toBe('accepted');
    for (let i = 0; i <= COLLAB_LIMITS.replayHorizonEvents; i++) h.send(who.owner, 'project.policy.set', { viewersDiscuss: i % 2 === 0 });
    h.log.compact(h.log.state!.head.seq);
    // beyond the horizon: identical bytes are too old, a re-signed command is a new command
    expect(brief(h.submit(first, who.owner.device.deviceId))).toBe('refused:too-old');
    const resigned = h.envelope(who.owner, { ...original, basisSeq: h.log.state!.head.seq, payload: declare(opaque('second')), target: { type: 'resource', id: opaque('second') } });
    expect(brief(h.submit(resigned, who.owner.device.deviceId))).toBe('accepted');
    const keys = h.log.events(0, 20_000).map((e) => e.commandKey).filter((k): k is string => k !== null);
    expect(new Set(keys).size).toBe(keys.length);
  }, 60_000);
});
