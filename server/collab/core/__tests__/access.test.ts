import { describe, expect, it } from 'vitest';
import { z } from 'zod/v3';
import { CAPABILITIES, DEFAULT_POLICY, ROLES, rolePreset, type Capability, type Role } from '../../../../shared/collab/access.js';
import { PROJECT_SCOPE, agentKey } from '../../../../shared/collab/ids.js';
import { effectiveAccess, inspectAccess, memberCapabilities, scopeCapabilities, type AccessRequest } from '../access.js';
import { coreRegistry } from '../commands.js';
import { createRevocation } from '../identity.js';
import { defineCommand } from '../registry.js';
import { T0, brief, makePerson, opaque, team as makeTeam, type Who } from './fixtures.js';

// Roles, capabilities, overrides, grants and the one effective-access function (architecture record decision 8;
// BRIEF.md 4 and 4.1).

/** The 4.1 table, cell for cell. 'policy' cells depend on the project's policy; 'grant' cells on a member grant. */
type Cell = 'yes' | 'no' | 'policy' | 'grant' | 'suggest' | 'status';
const TABLE: Array<{ row: string; capability: Capability; cells: Record<Role, Cell> }> = [
  { row: 'Read granted project material', capability: 'read', cells: { owner: 'yes', maintainer: 'yes', contributor: 'yes', reviewer: 'yes', viewer: 'yes' } },
  { row: 'Discuss/comment/review', capability: 'discuss', cells: { owner: 'yes', maintainer: 'yes', contributor: 'yes', reviewer: 'yes', viewer: 'policy' } },
  { row: 'Edit shared docs; propose files/code', capability: 'edit', cells: { owner: 'yes', maintainer: 'yes', contributor: 'yes', reviewer: 'suggest', viewer: 'no' } },
  { row: 'Manage ordinary tasks/issues', capability: 'tasks.manage', cells: { owner: 'yes', maintainer: 'yes', contributor: 'policy', reviewer: 'status', viewer: 'no' } },
  { row: 'Integrate accepted source changes', capability: 'integrate', cells: { owner: 'yes', maintainer: 'yes', contributor: 'grant', reviewer: 'no', viewer: 'no' } },
  { row: 'Invite/manage ordinary membership', capability: 'members.manage', cells: { owner: 'yes', maintainer: 'grant', contributor: 'no', reviewer: 'no', viewer: 'no' } },
  { row: 'Change ownership/deletion policy', capability: 'ownership.manage', cells: { owner: 'yes', maintainer: 'no', contributor: 'no', reviewer: 'no', viewer: 'no' } },
  { row: 'Move hosting/recovery administration', capability: 'hosting.manage', cells: { owner: 'yes', maintainer: 'grant', contributor: 'no', reviewer: 'no', viewer: 'no' } },
];

/** A probe command type per capability: the host's effective-access check is all that stands between it and the log. */
function probes() {
  const registry = coreRegistry();
  for (const c of CAPABILITIES) {
    registry.register(defineCommand({
      type: `probe.${c}`, payload: z.object({}).strict(), target: () => ({ type: 'probe', id: c }), access: () => ({ capability: c }),
      decide: () => ({ ok: true, event: { payload: {} } }), reduce: () => {},
    }));
  }
  return registry;
}

describe('the 4.1 role table, through the host', () => {
  for (const { row, capability, cells } of TABLE) {
    for (const role of ROLES) {
      const cell = cells[role];
      it(`${row}: ${role} is ${cell}`, () => {
        const t = makeTeam(`table-${capability}-${role}`, probes());
        const w = t.who[role], owner = t.who.owner;
        const can = (c: Capability) => brief(t.h.send(w, `probe.${c}`, {})) === 'accepted';
        const policy = (p: Record<string, boolean>) => t.h.send(owner, 'project.policy.set', p);
        const giveGrant = () => brief(t.h.send(owner, 'member.grant.set', { personId: t.id(w), capability, granted: true }));
        switch (cell) {
          case 'yes':
            expect(can(capability)).toBe(true);
            policy({ viewersDiscuss: false, contributorsManageTasks: false });
            expect(can(capability)).toBe(true);
            break;
          case 'no':
            expect(can(capability)).toBe(false);
            policy({ viewersDiscuss: true });
            expect(can(capability)).toBe(false);
            if (role !== 'owner') expect(giveGrant()).not.toBe('accepted');
            expect(can(capability)).toBe(false);
            break;
          case 'policy':
            if (role === 'viewer') { expect(can(capability)).toBe(false); policy({ viewersDiscuss: true }); expect(can(capability)).toBe(true); }
            else { expect(can(capability)).toBe(true); policy({ contributorsManageTasks: false }); expect(can(capability)).toBe(false); }
            break;
          case 'grant':
            expect(can(capability)).toBe(false);
            expect(giveGrant()).toBe('accepted');
            expect(can(capability)).toBe(true);
            break;
          case 'suggest':
            expect([can('edit'), can('suggest'), can('discuss')]).toEqual([false, true, true]);
            break;
          case 'status':
            expect([can('tasks.manage'), can('tasks.status')]).toEqual([false, true]);
            break;
        }
      });
    }
  }

  it('keeps the policy defaults the brief names: viewers do not discuss by default', () => {
    expect(DEFAULT_POLICY.viewersDiscuss).toBe(false);
    expect(rolePreset('viewer')).toEqual(['read']);
  });

  it('puts publishing, deploying and external credentials in no preset, not even the owner\'s', () => {
    for (const role of ROLES) for (const c of ['publish', 'deploy', 'credentials.external'] as const) expect(rolePreset(role, { viewersDiscuss: true, contributorsManageTasks: true })).not.toContain(c);
    const t = makeTeam('table-publish', probes());
    expect(brief(t.h.send(t.who.owner, 'probe.publish', {}))).not.toBe('accepted');
  });
});

const team = () => makeTeam('access-team');
const PAYROLL = opaque('payroll'), SHEET = opaque('sheet'), SHEET2 = opaque('sheet2');

describe('membership rules', () => {
  it('stops a maintainer making themselves owner, and anyone raising their own role', () => {
    const { h, who, id } = team();
    expect(brief(h.send(who.maintainer, 'member.role.set', { personId: id(who.maintainer), role: 'owner' }))).toBe('rejected:self-promotion');
    expect(brief(h.send(who.maintainer, 'member.role.set', { personId: id(who.contributor), role: 'owner' }))).toBe('rejected:not-allowed');
    expect(brief(h.send(who.contributor, 'member.role.set', { personId: id(who.contributor), role: 'maintainer' }))).toBe('rejected:self-promotion');
    // lowering one's own role is allowed
    expect(brief(h.send(who.contributor, 'member.role.set', { personId: id(who.contributor), role: 'reviewer' }))).toBe('accepted');
    // a maintainer cannot accept an ownership nobody offered
    expect(brief(h.send(who.maintainer, 'ownership.accept', {}))).toBe('rejected:no-transfer');
  });

  it('never loses the last owner: no leaving, demotion or removal without a transfer or an explicit outcome', () => {
    const { h, who, id, state } = team();
    expect(brief(h.send(who.owner, 'member.leave', {}))).toBe('rejected:last-owner');
    expect(brief(h.send(who.owner, 'member.role.set', { personId: id(who.owner), role: 'maintainer' }))).toBe('rejected:last-owner');
    expect(brief(h.send(who.maintainer, 'member.remove', { personId: id(who.owner) }))).toBe('rejected:not-allowed');
    // ownership transfer: offered by the owner, accepted by the recipient, separately from hosting
    expect(brief(h.send(who.owner, 'ownership.offer', { to: id(who.maintainer) }))).toBe('accepted');
    expect(brief(h.send(who.contributor, 'ownership.accept', {}))).toBe('rejected:no-transfer');
    expect(brief(h.send(who.maintainer, 'ownership.accept', {}))).toBe('accepted');
    expect(state().members[id(who.maintainer)]!.role).toBe('owner');
    expect(state().members[id(who.owner)]!.role).toBe('maintainer');
    expect(state().authority.hostDeviceId).toBe(who.owner.device.deviceId);
    // the new last owner leaves only with an outcome, and then the project is closed to everyone
    expect(brief(h.send(who.maintainer, 'member.leave', {}))).toBe('rejected:last-owner');
    expect(brief(h.send(who.contributor, 'member.leave', { outcome: 'delete' }))).toBe('rejected:not-allowed');
    expect(brief(h.send(who.maintainer, 'member.leave', { outcome: 'archive' }))).toBe('accepted');
    expect(state().lifecycle).toBe('archived');
    expect(brief(h.send(who.contributor, 'resource.declare', { resourceId: opaque('r1'), kind: 'doc', name: 'Notes', scopeId: PROJECT_SCOPE }))).toBe('rejected:project-closed');
  });

  it('gives member grants only as the table allows, and drops one that stops fitting a new role', () => {
    const { h, who, id, state } = team();
    expect(brief(h.send(who.maintainer, 'member.grant.set', { personId: id(who.contributor), capability: 'integrate', granted: true }))).toBe('accepted');
    expect(memberCapabilities(state(), id(who.contributor)).has('integrate')).toBe(true);
    expect(brief(h.send(who.maintainer, 'member.grant.set', { personId: id(who.reviewer), capability: 'integrate', granted: true }))).toBe('rejected:not-allowed');
    expect(brief(h.send(who.maintainer, 'member.grant.set', { personId: id(who.maintainer), capability: 'members.manage', granted: true }))).toBe('rejected:not-allowed');
    expect(brief(h.send(who.owner, 'member.grant.set', { personId: id(who.contributor), capability: 'ownership.manage', granted: true }))).toBe('rejected:not-allowed');
    // delegated membership: the maintainer may now invite ordinary members, never a maintainer or an owner
    expect(brief(h.send(who.owner, 'member.grant.set', { personId: id(who.maintainer), capability: 'members.manage', granted: true }))).toBe('accepted');
    const inv = (role: Role, actor: Who) => brief(h.send(actor, 'invite.create', { invitationId: `i-${role}-${actor.person.label}`, role, secretHash: 'a'.repeat(64), expiresAt: h.now + 60_000 }));
    expect(inv('contributor', who.maintainer)).toBe('accepted');
    expect(inv('maintainer', who.maintainer)).toBe('rejected:not-allowed');
    expect(inv('owner', who.owner)).toBe('rejected:not-allowed');
    expect(inv('viewer', who.contributor)).toBe('rejected:not-allowed');
    // a demoted contributor loses integrate with the role it fitted
    expect(brief(h.send(who.owner, 'member.role.set', { personId: id(who.contributor), role: 'viewer' }))).toBe('accepted');
    expect(state().members[id(who.contributor)]!.grants).toEqual([]);
  });
});

describe('effective access', () => {
  /** The contributor offers an agent; returns its reference. */
  function offered(t: ReturnType<typeof team>, w: Who, localAgentId = 'orion') {
    expect(brief(t.h.send(w, 'agent.offer', { localAgentId, label: 'Orion', runtime: 'claude' }))).toBe('accepted');
    return { personId: t.id(w), deviceId: w.device.deviceId, localAgentId };
  }
  type Execution = NonNullable<AccessRequest['execution']>;
  const run = (t: ReturnType<typeof team>, requester: Who, executor: Execution['executor'], more: Partial<AccessRequest> = {}, exec: Partial<Execution> = {}) =>
    effectiveAccess(t.state(), { requester: t.id(requester), capability: 'edit', execution: { executor, action: 'agent.run', ...exec }, ...more }, t.h.now);

  it("needs the device owner's grant to start their agent, whatever the requester's role", () => {
    const t = team();
    const agent = offered(t, t.who.contributor);
    const d = run(t, t.who.owner, agent);
    expect(d.allow).toBe(false);
    expect(d.layers.map((l) => [l.layer, l.code])).toEqual([['requester', 'ok'], ['resource', 'ok'], ['agent-owner', 'ok'], ['execution-grant', 'no-grant']]);
    // The owner of the agent starts it without a grant
    expect(run(t, t.who.contributor, agent).allow).toBe(true);
    // the device's owner grants it for the membership
    expect(brief(t.h.send(t.who.contributor, 'grant.set', { grantId: opaque('g1'), grantee: { kind: 'person', personId: t.id(t.who.owner) }, agents: ['orion'], actions: ['agent.run'], scopes: [PROJECT_SCOPE], duration: { kind: 'membership' } }))).toBe('accepted');
    expect(run(t, t.who.owner, agent)).toMatchObject({ allow: true, grantId: opaque('g1') });
    // the grant is the owner's, not the maintainer's
    expect(run(t, t.who.maintainer, agent).allow).toBe(false);
    // revoked: refused again
    expect(brief(t.h.send(t.who.contributor, 'grant.revoke', { grantId: opaque('g1') }))).toBe('accepted');
    expect(run(t, t.who.owner, agent).allow).toBe(false);
  });

  it('keeps a grant to its one action, its session, its agents and its scopes', () => {
    const t = team();
    const agent = offered(t, t.who.contributor), other = offered(t, t.who.contributor, 'kepler');
    const base = { grantee: { kind: 'members' }, actions: ['agent.run'], scopes: [PROJECT_SCOPE] };
    t.h.send(t.who.contributor, 'grant.set', { ...base, grantId: opaque('once'), agents: ['orion'], duration: { kind: 'once', actionKey: 'run-1' } });
    t.h.send(t.who.contributor, 'grant.set', { ...base, grantId: opaque('session'), agents: 'all', duration: { kind: 'session', sessionId: 's-1' } });
    expect(run(t, t.who.owner, agent, {}, { actionKey: 'run-1' })).toMatchObject({ allow: true, grantId: opaque('once') });
    expect(run(t, t.who.owner, agent, {}, { actionKey: 'run-2' }).allow).toBe(false);
    expect(run(t, t.who.owner, other, {}, { actionKey: 'run-1' }).allow).toBe(false);
    expect(run(t, t.who.owner, other, {}, { sessionId: 's-1' })).toMatchObject({ allow: true, grantId: opaque('session') });
    expect(run(t, t.who.owner, other, {}, { sessionId: 's-2' }).allow).toBe(false);
    // a scope the grant does not name
    t.h.send(t.who.owner, 'scope.set', { scopeId: opaque('design'), label: 'Design', restricted: false, overrides: [] });
    expect(run(t, t.who.owner, other, { scopeId: opaque('design') }, { sessionId: 's-1' }).allow).toBe(false);
  });

  it("intersects with the agent owner's own access: a viewer's agent may not edit, however it is asked", () => {
    const t = team();
    const agent = offered(t, t.who.viewer);
    t.h.send(t.who.viewer, 'grant.set', { grantId: opaque('v'), grantee: { kind: 'members' }, agents: 'all', actions: ['agent.run'], scopes: [PROJECT_SCOPE], duration: { kind: 'membership' } });
    const d = run(t, t.who.owner, agent);
    expect(d.allow).toBe(false);
    expect(d.layers.find((l) => l.layer === 'agent-owner')).toMatchObject({ allow: false, code: 'owner-lacks-capability' });
    expect(d.layers.find((l) => l.layer === 'execution-grant')).toMatchObject({ allow: true });
    // work that only reads is within the viewer's own access, so their agent may do it
    expect(effectiveAccess(t.state(), { requester: t.id(t.who.owner), capability: 'read', execution: { executor: agent, action: 'agent.run' } }, t.h.now).allow).toBe(true);
  });

  it('refuses an agent whose device was revoked, and a grant from that device with it', () => {
    const t = team();
    const agent = offered(t, t.who.contributor);
    t.h.send(t.who.contributor, 'grant.set', { grantId: opaque('g'), grantee: { kind: 'members' }, agents: 'all', actions: ['agent.run'], scopes: [PROJECT_SCOPE], duration: { kind: 'membership' } });
    expect(run(t, t.who.owner, agent).allow).toBe(true);
    const p = t.people.contributor;
    const revocation = createRevocation(p.key, { seq: ++p.seq, devices: [t.who.contributor.device.deviceId] });
    expect(brief(t.h.send(t.who.contributor, 'device.revoke', { revocation }))).toBe('accepted');
    const d = run(t, t.who.owner, agent);
    expect(d.allow).toBe(false);
    expect(d.layers.find((l) => l.layer === 'agent-owner')).toMatchObject({ code: 'device-not-authorised' });
  });

  it('needs both an explicit project grant and a device grant to publish, deploy or use external credentials, even on your own device', () => {
    const t = team();
    const own = { personId: t.id(t.who.owner), deviceId: t.who.owner.device.deviceId };
    const publish = (requester: Who, executor = own) => effectiveAccess(t.state(), { requester: t.id(requester), capability: 'publish', execution: { executor, action: 'publish' } }, t.h.now);
    expect(publish(t.who.owner).layers.at(-1)).toMatchObject({ allow: false, code: 'needs-project-grant' });
    expect(brief(t.h.send(t.who.owner, 'member.grant.set', { personId: t.id(t.who.owner), capability: 'publish', granted: true }))).toBe('accepted');
    expect(publish(t.who.owner).layers.at(-1)).toMatchObject({ allow: false, code: 'needs-device-grant' });
    t.h.send(t.who.owner, 'grant.set', { grantId: opaque('pub'), grantee: { kind: 'person', personId: t.id(t.who.owner) }, agents: 'all', actions: ['publish'], scopes: [PROJECT_SCOPE], duration: { kind: 'membership' } });
    expect(publish(t.who.owner)).toMatchObject({ allow: true, grantId: opaque('pub') });
    // a contributor with the project grant still needs the owner's device grant naming them
    t.h.send(t.who.owner, 'member.grant.set', { personId: t.id(t.who.contributor), capability: 'publish', granted: true });
    expect(publish(t.who.contributor).allow).toBe(false);
  });

  it('applies scope overrides: restricted scopes, a capability added for one person, reading taken away', () => {
    const t = team();
    expect(brief(t.h.send(t.who.owner, 'scope.set', { scopeId: PAYROLL, label: 'Payroll', restricted: true, overrides: [{ personId: t.id(t.who.viewer), add: ['edit'], remove: [] }] }))).toBe('accepted');
    const can = (w: Who, cap: Capability, scopeId = PAYROLL) => scopeCapabilities(t.state(), t.id(w), scopeId).has(cap);
    expect(can(t.who.viewer, 'edit')).toBe(true);
    expect(can(t.who.maintainer, 'read')).toBe(false);
    expect(can(t.who.owner, 'edit')).toBe(true);
    const denied = effectiveAccess(t.state(), { requester: t.id(t.who.maintainer), capability: 'read', scopeId: PAYROLL }, t.h.now);
    expect(denied.layers.find((l) => l.layer === 'resource')).toMatchObject({ allow: false, code: 'scope-restricted' });
    expect(brief(t.h.send(t.who.viewer, 'resource.declare', { resourceId: SHEET, kind: 'doc', name: 'Sheet', scopeId: PAYROLL }))).toBe('accepted');
    expect(brief(t.h.send(t.who.maintainer, 'resource.declare', { resourceId: SHEET2, kind: 'doc', name: 'Sheet', scopeId: PAYROLL }))).toBe('rejected:unknown-scope');
    expect(brief(t.h.send(t.who.owner, 'scope.set', { scopeId: PAYROLL, label: 'Payroll', restricted: false, overrides: [{ personId: t.id(t.who.reviewer), add: [], remove: ['read'] }] }))).toBe('accepted');
    expect(can(t.who.reviewer, 'read')).toBe(false);
    expect(can(t.who.maintainer, 'read')).toBe(true);
    // the whole-project scope cannot be restricted, nor its reading taken away; owners take no overrides
    expect(brief(t.h.send(t.who.owner, 'scope.set', { scopeId: PROJECT_SCOPE, label: 'All', restricted: true, overrides: [] }))).toBe('rejected:not-allowed');
    expect(brief(t.h.send(t.who.owner, 'scope.set', { scopeId: PROJECT_SCOPE, label: 'All', restricted: false, overrides: [{ personId: t.id(t.who.viewer), add: [], remove: ['read'] }] }))).toBe('rejected:not-allowed');
    expect(brief(t.h.send(t.who.owner, 'scope.set', { scopeId: opaque('x'), label: 'X', restricted: true, overrides: [{ personId: t.id(t.who.owner), add: [], remove: ['read'] }] }))).toBe('rejected:not-allowed');
  });

  it('explains each capability in the inspector', () => {
    const t = team();
    const row = (w: Who, c: Capability) => inspectAccess(t.state(), t.id(w)).rows.find((r) => r.capability === c)!;
    expect(row(t.who.viewer, 'discuss')).toMatchObject({ allowed: false, why: expect.stringContaining('policy') });
    expect(row(t.who.contributor, 'integrate')).toMatchObject({ allowed: false, why: expect.stringContaining('can grant it') });
    expect(row(t.who.contributor, 'edit')).toMatchObject({ allowed: true, why: 'Part of the Contributor role.' });
    expect(row(t.who.owner, 'publish')).toMatchObject({ allowed: false, why: expect.stringContaining('explicit grant') });
    t.h.send(t.who.owner, 'member.grant.set', { personId: t.id(t.who.contributor), capability: 'integrate', granted: true });
    expect(row(t.who.contributor, 'integrate')).toMatchObject({ allowed: true, why: 'Given to them beyond their role.' });
    t.h.send(t.who.owner, 'scope.set', { scopeId: opaque('private'), label: 'Private', restricted: true, overrides: [] });
    const hidden = inspectAccess(t.state(), t.id(t.who.contributor), opaque('private'));
    expect(hidden.scope).toMatchObject({ known: true, restricted: true, holds: false });
    expect(hidden.rows.find((r) => r.capability === 'read')).toMatchObject({ allowed: false, why: expect.stringContaining('restricted') });
    expect(inspectAccess(t.state(), 'pid1_' + 'x'.repeat(43)).rows.every((r) => !r.allowed && r.why === 'Not a member of this project.')).toBe(true);
  });

  it('refuses an agent that is withdrawn, or that its device does not offer', () => {
    const t = team();
    const agent = offered(t, t.who.contributor);
    expect(run(t, t.who.contributor, { ...agent, localAgentId: 'ghost' }).layers.find((l) => l.layer === 'agent-owner')).toMatchObject({ code: 'agent-not-offered' });
    t.h.send(t.who.contributor, 'agent.withdraw', { localAgentId: 'orion' });
    expect(t.state().agents[agentKey(agent)]!.withdrawn).toBe(true);
    expect(run(t, t.who.contributor, agent).allow).toBe(false);
  });

  it('starts from nothing for a stranger', () => {
    const t = team();
    const stranger = makePerson(t.random, 'Stranger', T0);
    expect(effectiveAccess(t.state(), { requester: stranger.key.personId, capability: 'read' }, t.h.now)).toMatchObject({ allow: false });
    expect(memberCapabilities(t.state(), stranger.key.personId).size).toBe(0);
  });
});
