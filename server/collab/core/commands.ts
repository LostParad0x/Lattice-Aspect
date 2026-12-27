import { DEFAULT_POLICY, type ProjectPolicy, type Role } from '../../../shared/collab/access.js';
import {
  agentOfferPayload, agentWithdrawPayload, deviceRevokePayload, emptyPayload, grantRevokePayload, grantSetPayload, inviteCancelPayload, inviteCreatePayload,
  inviteRedeemPayload, memberGrantPayload, memberLeavePayload, memberRemovePayload, memberRolePayload, ownershipOfferPayload, projectCreatePayload,
  projectPolicyPayload, resourceDeclarePayload, resourceUpdatePayload, scopeSetPayload, sessionEndPayload,
} from '../../../shared/collab/commands.js';
import { COLLAB_LIMITS } from '../../../shared/collab/limits.js';
import { PROJECT_SCOPE, agentKey, targetKey, type PersonId, type ScopeId } from '../../../shared/collab/ids.js';
import { revocationBodySchema, type LogEvent, type RejectCode, type RevocationBody } from '../../../shared/collab/protocol.js';
import type { ExecutionGrant, Invitation, Membership, ProjectState, Resource, ResourceScope } from '../../../shared/collab/records.js';
import {
  TAKEN_DETAIL, activeMember, checkInviteRole, checkLeave, checkMemberGrant, checkRemove, checkRoleChange, checkScopeChange, checkTransferOffer, grantFits, holdsScope,
  isOwner, memberCapabilities, scopeCapabilities, type RuleResult,
} from './access.js';
import { mergeRevocation, openStatement } from './identity.js';
import { secretMatches } from './invitations.js';
import { own } from './maps.js';
import { CommandRegistry, defineCommand, type CommandSpec, type Decision, type DecidedEvent } from './registry.js';
import { DOCUMENT_COMMANDS } from './commands-documents.js';
import type { RecipientView } from './projection.js';
import { ROOM_COMMANDS } from './commands-room.js';
import { KNOWLEDGE_COMMANDS } from './commands-knowledge.js';
import { AGENT_COMMANDS } from './commands-agents.js';
import { SOURCE_COMMANDS } from './commands-source.js';
import { SHARE_COMMANDS } from './commands-share.js';
import { LIFECYCLE_COMMANDS } from './commands-lifecycle.js';
import { ARTIFACT_COMMANDS } from './commands-artifacts.js';
import { SHARED_ISSUE_COMMANDS } from './commands-issues.js';
import { CALL_COMMANDS } from './commands-call.js';
import { HOSTING_COMMANDS } from './commands-hosting.js';

/**
 * The core command types: the project's creation and policy, membership and roles, invitations, ownership transfer,
 * scopes, resources, agent offers, execution grants and device revocation. Every check is in `decide`; every state
 * change is in `reduce`, which is also what replays the log.
 */

const accept = (payload: unknown, more: Omit<DecidedEvent, 'payload'> = {}): Decision => ({ ok: true, event: { payload, ...more } });
const reject = (code: RejectCode, detail: string): Decision => ({ ok: false, code, detail });
const fromRule = (r: RuleResult): Decision | null => (r.ok ? null : reject(r.code, r.detail));

function newMember(previous: Membership | undefined, personId: PersonId, role: Role, label: string, seq: number): Membership {
  // a returning member keeps their access revision, so a cursor from their earlier membership can never pass as current
  return { personId, role, label, status: 'active', grants: [], joinedSeq: seq, accessRevision: previous?.accessRevision ?? 0, accessFingerprint: previous?.accessFingerprint ?? '' };
}

function setRole(state: ProjectState, personId: PersonId, role: Role): void {
  const m = own(state.members, personId);
  if (!m) return;
  m.role = role;
  m.grants = m.grants.filter((g) => grantFits(g, role));
}

/**
 * A member who leaves or is removed takes their access with them, so nothing of it returns if they are invited again
 * (fix pass, 2026-11-22): their member grants, any pending ownership transfer, the execution grants given to them or by
 * them, their offered agents, their listings in restricted scopes and what scopes added for them, and the invitations
 * they made that are still open (second fix pass). What scopes took away from them stays taken away.
 */
function endMembership(state: ProjectState, personId: PersonId, status: 'removed' | 'left', seq: number): void {
  const m = own(state.members, personId);
  if (!m) return;
  m.status = status;
  m.grants = [];
  if (state.transfer && (state.transfer.from === personId || state.transfer.to === personId)) state.transfer = null;
  for (const g of Object.values(state.grants)) if (g.grantedBy === personId || (g.grantee.kind === 'person' && g.grantee.personId === personId)) g.revoked = true;
  for (const a of Object.values(state.agents)) if (a.ref.personId === personId) a.withdrawn = true;
  for (const i of Object.values(state.invitations)) if (i.inviter.personId === personId && i.status === 'open') Object.assign(i, { status: 'cancelled', closedSeq: seq });
  for (const scope of Object.values(state.scopes)) {
    scope.overrides = scope.overrides.flatMap((o) => {
      if (o.personId !== personId) return [o];
      if (scope.restricted || o.remove.length === 0) return [];
      return [{ personId, add: [], remove: [...o.remove], ...(o.ownerRemoved?.length ? { ownerRemoved: [...o.ownerRemoved] } : {}) }];
    });
  }
  pruneClosed(state);
}

/** Keeps the newest `closedKept` of one kind of closed record, deleting the rest and their revisions. */
function keepNewest<T>(state: ProjectState, map: Record<string, T>, type: string, closed: (v: T) => boolean, order: (v: T) => number): void {
  const done = Object.entries(map).filter(([, v]) => closed(v)).sort((a, b) => order(a[1]) - order(b[1]) || (a[0] < b[0] ? -1 : 1));
  for (const [key] of done.slice(0, Math.max(0, done.length - COLLAB_LIMITS.closedKept))) {
    delete map[key];
    delete state.revisions[targetKey({ type, id: key })];
  }
}

/**
 * Bounds what the state keeps of things that are over: revoked or used-up grants, withdrawn agents and closed
 * invitations, with their revisions, so the revision map is bounded too. Run in `reduce`, so it is the same on every
 * replica. A pruned thing never comes back: lookups find nothing. Its id may be used again, by whoever may create such a
 * thing anyway: ids are opaque and random, and a grant is always its maker's own (second fix pass, 2026-11-22).
 */
export function pruneClosed(state: ProjectState): void {
  keepNewest(state, state.grants, 'grant', (g) => g.revoked || !!g.usedBy, (g) => g.givenSeq);
  keepNewest(state, state.agents, 'agent', (a) => a.withdrawn, (a) => a.offeredSeq);
  keepNewest(state, state.invitations, 'invitation', (i) => i.status !== 'open', (i) => i.closedSeq ?? i.createdSeq);
}

/** A grant shows only the scopes the recipient holds; a grant of none of them is not shown at all. */
function redactGrantScopes(event: LogEvent, view: RecipientView, scopes: ScopeId[]): LogEvent | null {
  const held = scopes.filter((s) => view.held.has(s));
  if (held.length === 0) return null;
  if (held.length === scopes.length) return event;
  return { ...event, payload: { ...(event.payload as Record<string, unknown>), scopes: held } };
}

const openInvitations = (state: Readonly<ProjectState>, now: number) => Object.values(state.invitations).filter((i) => i.status === 'open' && i.expiresAt >= now).length;
const activeMembers = (state: Readonly<ProjectState>) => Object.values(state.members).filter((m) => m.status === 'active').length;

// ---------------------------------------------------------------- the project

const projectCreate = defineCommand({
  type: 'project.create', payload: projectCreatePayload, allowNonMember: 'genesis', personOnly: true, affectsAccess: true,
  target: (_p, command) => ({ type: 'project', id: command.projectId }),
  decide({ state, payload }) {
    if (state.head.seq !== 0 || Object.keys(state.members).length > 0) return reject('project-exists', 'This project already exists.');
    return accept({ name: payload.name, creatorLabel: payload.creatorLabel, policy: { ...DEFAULT_POLICY, ...(payload.policy ?? {}) } });
  },
  reduce(state, event) {
    const p = event.payload as { name: string; creatorLabel: string; policy: ProjectPolicy };
    state.name = p.name;
    state.policy = { ...p.policy };
    state.members[event.actor.personId] = newMember(undefined, event.actor.personId, 'owner', p.creatorLabel, event.seq);
    state.scopes[PROJECT_SCOPE] = { id: PROJECT_SCOPE, label: 'Whole project', restricted: false, overrides: [] };
  },
});

const projectPolicySet = defineCommand({
  type: 'project.policy.set', payload: projectPolicyPayload, personOnly: true, affectsAccess: true,
  target: (_p, command) => ({ type: 'project', id: command.projectId }),
  decide({ state, payload, actor }) {
    if (!memberCapabilities(state, actor.personId).has('ownership.manage')) return reject('not-allowed', "Only an owner changes the project's policy.");
    const changes = Object.entries(payload).filter(([k, v]) => v !== undefined && state.policy[k as keyof ProjectPolicy] !== v);
    if (changes.length === 0) return reject('no-change', 'The policy is already set that way.');
    return accept(Object.fromEntries(changes));
  },
  reduce(state, event) {
    Object.assign(state.policy, event.payload as Partial<ProjectPolicy>);
  },
});

// ---------------------------------------------------------------- membership

const memberRoleSet = defineCommand({
  type: 'member.role.set', payload: memberRolePayload, personOnly: true, affectsAccess: true,
  target: (p) => ({ type: 'member', id: p.personId }),
  decide({ state, payload, actor }) {
    const refused = fromRule(checkRoleChange(state, actor.personId, payload.personId, payload.role));
    if (refused) return refused;
    return accept({ personId: payload.personId, role: payload.role, previous: own(state.members, payload.personId)!.role });
  },
  reduce(state, event) {
    const p = event.payload as { personId: PersonId; role: Role };
    setRole(state, p.personId, p.role);
  },
});

const memberRemove = defineCommand({
  type: 'member.remove', payload: memberRemovePayload, personOnly: true, affectsAccess: true,
  target: (p) => ({ type: 'member', id: p.personId }),
  decide({ state, payload, actor }) {
    return fromRule(checkRemove(state, actor.personId, payload.personId)) ?? accept({ personId: payload.personId });
  },
  reduce(state, event) {
    endMembership(state, (event.payload as { personId: PersonId }).personId, 'removed', event.seq);
  },
});

const memberLeave = defineCommand({
  type: 'member.leave', payload: memberLeavePayload, personOnly: true, affectsAccess: true,
  target: (_p, _c, actor) => ({ type: 'member', id: actor.personId }),
  decide({ state, payload, actor }) {
    return fromRule(checkLeave(state, actor.personId, payload.outcome)) ?? accept({ personId: actor.personId, ...(payload.outcome ? { outcome: payload.outcome } : {}) });
  },
  reduce(state, event) {
    const p = event.payload as { personId: PersonId; outcome?: 'archive' | 'delete' };
    endMembership(state, p.personId, 'left', event.seq);
    if (p.outcome) state.lifecycle = p.outcome === 'archive' ? 'archived' : 'deleted';
  },
});

const memberGrantSet = defineCommand({
  type: 'member.grant.set', payload: memberGrantPayload, personOnly: true, affectsAccess: true,
  target: (p) => ({ type: 'member', id: p.personId }),
  decide({ state, payload, actor }) {
    return fromRule(checkMemberGrant(state, actor.personId, payload.personId, payload.capability, payload.granted)) ?? accept(payload);
  },
  reduce(state, event) {
    const p = event.payload as { personId: PersonId; capability: Membership['grants'][number]; granted: boolean };
    const m = own(state.members, p.personId);
    if (!m) return;
    m.grants = p.granted ? [...new Set([...m.grants, p.capability])].sort() : m.grants.filter((g) => g !== p.capability);
  },
});

// ---------------------------------------------------------------- invitations

const inviteCreate = defineCommand({
  type: 'invite.create', payload: inviteCreatePayload, personOnly: true,
  target: (p) => ({ type: 'invitation', id: p.invitationId }),
  decide({ state, payload, actor, now }) {
    const refused = fromRule(checkInviteRole(state, actor.personId, payload.role));
    if (refused) return refused;
    if (own(state.invitations, payload.invitationId)) return reject('exists', TAKEN_DETAIL);
    if (openInvitations(state, now) >= COLLAB_LIMITS.invitationsOpen) return reject('limit', `A project has at most ${COLLAB_LIMITS.invitationsOpen} open invitations.`);
    if (payload.expiresAt <= now) return reject('bad-expiry', 'The invitation would already have expired.');
    if (payload.expiresAt > now + COLLAB_LIMITS.invitationLifetimeMs + COLLAB_LIMITS.clockSkewMs) return reject('bad-expiry', 'An invitation lasts at most 30 days.');
    if (payload.invitee && activeMember(state, payload.invitee)) return reject('already-member', 'That person is already a member.');
    // invitations that expired by the host's clock are closed by this event, so the state never fills with them; the
    // list is in the event, so replay closes the same ones without reading a clock
    const expired = Object.values(state.invitations).filter((i) => i.status === 'open' && i.expiresAt < now).map((i) => i.id).sort();
    // the invitation's details (and the hash of its secret) go only to those who manage membership
    return accept({ ...payload, inviter: { personId: actor.personId, deviceId: actor.deviceId }, expired }, { audience: 'members.manage' });
  },
  reduce(state, event) {
    const p = event.payload as { invitationId: string; role: Role; secretHash: string; expiresAt: number; invitee: PersonId | null; note: string; inviter: Invitation['inviter']; expired?: string[] };
    for (const id of p.expired ?? []) {
      const old = own(state.invitations, id);
      if (old && old.status === 'open') Object.assign(old, { status: 'cancelled', closedSeq: event.seq });
    }
    state.invitations[p.invitationId] = { id: p.invitationId, role: p.role, inviter: p.inviter, secretHash: p.secretHash, expiresAt: p.expiresAt, invitee: p.invitee, note: p.note, status: 'open', redeemedBy: null, createdSeq: event.seq, closedSeq: null };
    pruneClosed(state);
  },
});

const inviteRedeem = defineCommand({
  type: 'invite.redeem', payload: inviteRedeemPayload, allowNonMember: 'always', personOnly: true, affectsAccess: true,
  target: (p) => ({ type: 'invitation', id: p.invitationId }),
  decide({ state, payload, actor, now }) {
    const inv = own(state.invitations, payload.invitationId);
    // an unknown invitation and a wrong secret get the same answer: someone without the secret learns nothing else
    if (!inv || !secretMatches(inv.secretHash, state.projectId, inv.id, payload.secret)) return reject('invitation-invalid', 'This invitation is not valid for this project.');
    if (inv.status === 'redeemed') return reject('invitation-used', 'This invitation has already been used.');
    // expiry before cancellation: an expired invitation the host closed on its own says it expired
    if (now > inv.expiresAt) return reject('invitation-expired', 'This invitation has expired; ask for a new one.');
    if (inv.status === 'cancelled') return reject('invitation-cancelled', 'The person who sent this invitation cancelled it.');
    if (inv.invitee && inv.invitee !== actor.personId) return reject('invitation-wrong-person', 'This invitation is for someone else.');
    if (activeMember(state, actor.personId)) return reject('already-member', 'You are already a member of this project.');
    if (!checkInviteRole(state, inv.inviter.personId, inv.role).ok) return reject('invitation-inviter-lost', 'The person who sent this invitation can no longer invite with this role.');
    if (activeMembers(state) >= COLLAB_LIMITS.members) return reject('limit', `A project has at most ${COLLAB_LIMITS.members} members.`);
    return accept({ invitationId: inv.id, personId: actor.personId, label: payload.label, role: inv.role });
  },
  reduce(state, event) {
    const p = event.payload as { invitationId: string; personId: PersonId; label: string; role: Role };
    const inv = own(state.invitations, p.invitationId);
    if (inv) Object.assign(inv, { status: 'redeemed', redeemedBy: p.personId, closedSeq: event.seq });
    state.members[p.personId] = newMember(own(state.members, p.personId), p.personId, p.role, p.label, event.seq);
    pruneClosed(state);
  },
});

const inviteCancel = defineCommand({
  type: 'invite.cancel', payload: inviteCancelPayload, personOnly: true,
  target: (p) => ({ type: 'invitation', id: p.invitationId }),
  decide({ state, payload, actor }) {
    const inv = own(state.invitations, payload.invitationId);
    const may = !!inv && (inv.inviter.personId === actor.personId || memberCapabilities(state, actor.personId).has('members.manage'));
    if (!inv || !may) return reject('unknown-invitation', 'There is no such invitation you can cancel.');
    if (inv.status === 'redeemed') return reject('invitation-used', 'This invitation has already been used.');
    if (inv.status === 'cancelled') return reject('no-change', 'This invitation is already cancelled.');
    return accept({ invitationId: inv.id }, { audience: 'members.manage' });
  },
  reduce(state, event) {
    const inv = own(state.invitations, (event.payload as { invitationId: string }).invitationId);
    if (inv) Object.assign(inv, { status: 'cancelled', closedSeq: event.seq });
    pruneClosed(state);
  },
});

// ---------------------------------------------------------------- ownership

const OWNERSHIP_TARGET = { type: 'ownership', id: 'project' };

const ownershipOffer = defineCommand({
  type: 'ownership.offer', payload: ownershipOfferPayload, personOnly: true,
  target: () => OWNERSHIP_TARGET,
  decide({ state, payload, actor }) {
    return fromRule(checkTransferOffer(state, actor.personId, payload.to)) ?? accept({ from: actor.personId, to: payload.to });
  },
  reduce(state, event) {
    const p = event.payload as { from: PersonId; to: PersonId };
    state.transfer = { from: p.from, to: p.to, offeredSeq: event.seq };
  },
});

const ownershipAccept = defineCommand({
  type: 'ownership.accept', payload: emptyPayload, personOnly: true, affectsAccess: true,
  target: () => OWNERSHIP_TARGET,
  decide({ state, actor }) {
    const t = state.transfer;
    if (!t || t.to !== actor.personId) return reject('no-transfer', 'Nobody has offered you ownership of this project.');
    if (!isOwner(state, t.from)) return reject('no-transfer', 'The person who offered ownership is no longer an owner.');
    return accept({ from: t.from, to: t.to });
  },
  reduce(state, event) {
    const p = event.payload as { from: PersonId; to: PersonId };
    setRole(state, p.to, 'owner');
    setRole(state, p.from, 'maintainer');
    state.transfer = null;
  },
});

const ownershipCancel = defineCommand({
  type: 'ownership.cancel', payload: emptyPayload, personOnly: true,
  target: () => OWNERSHIP_TARGET,
  decide({ state, actor }) {
    const t = state.transfer;
    if (!t || (t.from !== actor.personId && t.to !== actor.personId)) return reject('no-transfer', 'There is no ownership transfer of yours to cancel.');
    return accept({ from: t.from, to: t.to });
  },
  reduce(state) {
    state.transfer = null;
  },
});

// ---------------------------------------------------------------- scopes and resources

const scopeSet = defineCommand({
  type: 'scope.set', payload: scopeSetPayload, personOnly: true, affectsAccess: true,
  target: (p) => ({ type: 'scope', id: p.scopeId }),
  decide({ state, payload, actor }) {
    const next: ResourceScope = { id: payload.scopeId, label: payload.label, restricted: payload.restricted, overrides: payload.overrides };
    const refused = fromRule(checkScopeChange(state, actor.personId, next));
    if (refused) return refused;
    // who set each restriction goes in the event, so replay records it the same: an owner's restrictions are lifted by
    // owners alone (second fix pass, 2026-11-22)
    const byOwner = isOwner(state, actor.personId), prev = own(state.scopes, next.id);
    const overrides = next.overrides.map((o) => {
      const before = prev?.overrides.find((p) => p.personId === o.personId);
      const ownerRemoved = byOwner ? [...o.remove] : (before?.ownerRemoved ?? []).filter((c) => o.remove.includes(c));
      return { personId: o.personId, add: [...o.add], remove: [...o.remove], ...(ownerRemoved.length ? { ownerRemoved } : {}) };
    });
    const ownerRestricted = next.restricted && (byOwner || !!prev?.ownerRestricted);
    // the event is in the scope it sets: only those who hold it afterwards learn its name and who is in it
    return accept({ id: next.id, label: next.label, restricted: next.restricted, overrides, ...(ownerRestricted ? { ownerRestricted: true } : {}) }, { scopeId: next.id });
  },
  reduce(state, event) {
    const s = event.payload as ResourceScope;
    state.scopes[s.id] = {
      id: s.id, label: s.label, restricted: s.restricted,
      overrides: s.overrides.map((o) => ({ personId: o.personId, add: [...o.add], remove: [...o.remove], ...(o.ownerRemoved?.length ? { ownerRemoved: [...o.ownerRemoved] } : {}) })),
      ...(s.ownerRestricted ? { ownerRestricted: true } : {}),
    };
  },
});

const resourceDeclare = defineCommand({
  type: 'resource.declare', payload: resourceDeclarePayload,
  target: (p) => ({ type: 'resource', id: p.resourceId }),
  access: (p) => ({ capability: 'edit', scopeId: p.scopeId }),
  decide({ state, payload, actor }) {
    // a scope that does not exist and one the actor does not hold get the same answer
    const scope = own(state.scopes, payload.scopeId);
    if (!scope || !holdsScope(state, actor.personId, payload.scopeId)) return reject('unknown-scope', 'There is no such scope you hold.');
    if (!scopeCapabilities(state, actor.personId, payload.scopeId).has('edit')) return reject('not-allowed', 'Adding to this scope needs the right to edit in it.');
    // the id is opaque and random (the payload schema checks its shape), so a taken one was never a guess
    if (own(state.resources, payload.resourceId)) return reject('exists', TAKEN_DETAIL);
    if (Object.keys(state.resources).length >= COLLAB_LIMITS.resources) return reject('limit', `A project has at most ${COLLAB_LIMITS.resources} resources.`);
    return accept(payload, { scopeId: payload.scopeId });
  },
  reduce(state, event) {
    const r = event.payload as Resource & { resourceId: string };
    state.resources[r.resourceId] = { id: r.resourceId, kind: r.kind, name: r.name, scopeId: r.scopeId };
  },
});

const resourceUpdate = defineCommand({
  type: 'resource.update', payload: resourceUpdatePayload,
  target: (p) => ({ type: 'resource', id: p.resourceId }),
  // a resource the sender cannot see is answered by decide, as one that does not exist
  access: (p, state, actor) => {
    const r = own(state.resources, p.resourceId);
    if (!r || !holdsScope(state, actor.personId, r.scopeId)) return null;
    return [{ capability: 'edit', scopeId: r.scopeId }, ...(p.scopeId && p.scopeId !== r.scopeId ? [{ capability: 'edit' as const, scopeId: p.scopeId }] : [])];
  },
  decide({ state, payload, actor }) {
    const r = own(state.resources, payload.resourceId);
    if (!r || !holdsScope(state, actor.personId, r.scopeId)) return reject('unknown-resource', 'There is no such resource you can see.');
    if (!scopeCapabilities(state, actor.personId, r.scopeId).has('edit')) return reject('not-allowed', 'Changing this resource needs the right to edit in its scope.');
    const scopeId = payload.scopeId ?? r.scopeId, name = payload.name ?? r.name;
    if (scopeId !== r.scopeId) {
      if (!own(state.scopes, scopeId) || !holdsScope(state, actor.personId, scopeId)) return reject('unknown-scope', 'There is no such scope you hold.');
      if (!scopeCapabilities(state, actor.personId, scopeId).has('edit')) return reject('not-allowed', 'Moving into that scope needs the right to edit in it.');
    }
    if (scopeId === r.scopeId && name === r.name) return reject('no-change', 'Nothing about the resource changes.');
    // the event lives in the new scope; the old scope's holders get only a note that it left
    return accept({ resourceId: r.id, name, scopeId }, { scopeId, withdrawFrom: scopeId !== r.scopeId ? r.scopeId : null });
  },
  reduce(state, event) {
    const p = event.payload as { resourceId: string; name: string; scopeId: ScopeId };
    const r = own(state.resources, p.resourceId);
    if (r) Object.assign(r, { name: p.name, scopeId: p.scopeId });
  },
});

// ---------------------------------------------------------------- agents, grants and devices

const agentOffer = defineCommand({
  type: 'agent.offer', payload: agentOfferPayload, personOnly: true,
  target: (p, _c, actor) => ({ type: 'agent', id: agentKey({ deviceId: actor.deviceId, localAgentId: p.localAgentId }) }),
  decide({ state, payload, actor }) {
    const key = agentKey({ deviceId: actor.deviceId, localAgentId: payload.localAgentId });
    const offered = Object.entries(state.agents).filter(([k, o]) => k !== key && o.ref.deviceId === actor.deviceId && !o.withdrawn).length;
    if (offered >= COLLAB_LIMITS.agentsPerDevice) return reject('limit', `A device offers at most ${COLLAB_LIMITS.agentsPerDevice} agents to a project.`);
    return accept(payload);
  },
  reduce(state, event) {
    const p = event.payload as { localAgentId: string; label: string; runtime: string };
    const ref = { personId: event.actor.personId, deviceId: event.actor.deviceId, localAgentId: p.localAgentId };
    state.agents[agentKey(ref)] = { ref, label: p.label, runtime: p.runtime, withdrawn: false, offeredSeq: event.seq };
  },
});

const agentWithdraw = defineCommand({
  type: 'agent.withdraw', payload: agentWithdrawPayload, personOnly: true,
  target: (p, _c, actor) => ({ type: 'agent', id: agentKey({ deviceId: actor.deviceId, localAgentId: p.localAgentId }) }),
  decide({ state, payload, actor }) {
    const offer = own(state.agents, agentKey({ deviceId: actor.deviceId, localAgentId: payload.localAgentId }));
    if (!offer || offer.withdrawn) return reject('unknown-agent', 'This device does not offer that agent.');
    return accept(payload);
  },
  reduce(state, event) {
    const offer = own(state.agents, agentKey({ deviceId: event.actor.deviceId, localAgentId: (event.payload as { localAgentId: string }).localAgentId }));
    if (offer) offer.withdrawn = true;
    pruneClosed(state);
  },
});

const grantSet = defineCommand({
  type: 'grant.set', payload: grantSetPayload, personOnly: true,
  target: (p) => ({ type: 'grant', id: p.grantId }),
  decide({ state, payload, actor, now }) {
    if (own(state.grants, payload.grantId)) return reject('exists', TAKEN_DETAIL);
    if (Object.values(state.grants).filter((g) => !g.revoked).length >= COLLAB_LIMITS.grants) return reject('limit', `A project has at most ${COLLAB_LIMITS.grants} grants in force.`);
    if (payload.agents !== 'all') {
      for (const id of payload.agents) {
        const offer = own(state.agents, agentKey({ deviceId: actor.deviceId, localAgentId: id }));
        if (!offer || offer.withdrawn) return reject('unknown-agent', 'A grant can name only agents this device offers.');
      }
    }
    // the device's owner can give only what they hold themselves
    for (const s of payload.scopes) if (!own(state.scopes, s) || !holdsScope(state, actor.personId, s)) return reject('unknown-scope', 'A grant can name only scopes you hold.');
    if (payload.grantee.kind === 'person' && !activeMember(state, payload.grantee.personId)) return reject('unknown-member', 'The grant is for someone who is not an active member.');
    if (payload.expiresAt !== null && payload.expiresAt <= now) return reject('bad-expiry', 'The grant would already have expired.');
    return accept({ ...payload, scopes: [...new Set(payload.scopes)], deviceId: actor.deviceId, grantedBy: actor.personId });
  },
  reduce(state, event) {
    const p = event.payload as Omit<ExecutionGrant, 'id' | 'revoked' | 'givenSeq'> & { grantId: string };
    state.grants[p.grantId] = { id: p.grantId, deviceId: p.deviceId, grantedBy: p.grantedBy, grantee: p.grantee, agents: p.agents, actions: p.actions, scopes: p.scopes, duration: p.duration, expiresAt: p.expiresAt, revoked: false, givenSeq: event.seq };
  },
  project: (event, view) => redactGrantScopes(event, view, (event.payload as { scopes: ScopeId[] }).scopes),
});

const grantRevoke = defineCommand({
  type: 'grant.revoke', payload: grantRevokePayload, personOnly: true,
  target: (p) => ({ type: 'grant', id: p.grantId }),
  decide({ state, payload, actor }) {
    const g = own(state.grants, payload.grantId);
    if (!g || g.grantedBy !== actor.personId) return reject('unknown-grant', 'There is no such grant of yours.');
    if (g.revoked) return reject('no-change', 'That grant is already revoked.');
    // the grant's scopes go in the event: who may see it is decided from the event, never from a record pruning removes
    return accept({ grantId: g.id, scopes: [...g.scopes] });
  },
  reduce(state, event) {
    const g = own(state.grants, (event.payload as { grantId: string }).grantId);
    if (g) g.revoked = true;
    pruneClosed(state);
  },
  project: (event, view) => {
    const scopes = (event.payload as { scopes?: ScopeId[] }).scopes;
    return scopes ? redactGrantScopes(event, view, scopes) : null;
  },
});

const sessionEnd = defineCommand({
  type: 'session.end', payload: sessionEndPayload, personOnly: true,
  // one target per person, so the revision map does not grow with every session
  target: (_p, _c, actor) => ({ type: 'sessions', id: actor.personId }),
  decide({ state, payload, actor }) {
    const ended = Object.values(state.grants)
      .filter((g) => g.grantedBy === actor.personId && !g.revoked && g.duration.kind === 'session' && g.duration.sessionId === payload.sessionId)
      .map((g) => ({ grantId: g.id, scopes: [...g.scopes] }))
      .sort((a, b) => (a.grantId < b.grantId ? -1 : 1));
    // a session that is not the sender's gets the same answer as one that does not exist
    if (ended.length === 0) return reject('no-change', 'You have no session grants in force under that session.');
    return accept({ sessionId: payload.sessionId, grants: ended });
  },
  reduce(state, event) {
    for (const { grantId } of (event.payload as { grants: Array<{ grantId: string }> }).grants) {
      const g = own(state.grants, grantId);
      if (g) g.revoked = true;
    }
    pruneClosed(state);
  },
  // each recipient sees the grants whose scopes they hold, from the event itself
  project: (event, view) => {
    const p = event.payload as { sessionId: string; grants: Array<{ grantId: string; scopes: ScopeId[] }> };
    const grants = p.grants.flatMap((g) => { const held = g.scopes.filter((s) => view.held.has(s)); return held.length ? [{ grantId: g.grantId, scopes: held }] : []; });
    if (grants.length === 0) return null;
    return grants.length === p.grants.length && grants.every((g, i) => g.scopes.length === p.grants[i]!.scopes.length) ? event : { ...event, payload: { ...p, grants } };
  },
});

const deviceRevoke = defineCommand({
  type: 'device.revoke', payload: deviceRevokePayload, personOnly: true,
  target: (_p, _c, actor) => ({ type: 'devices', id: actor.personId }),
  decide({ payload, actor }) {
    const opened = openStatement(payload.revocation, revocationBodySchema);
    if (!opened.ok) return reject('bad-statement', opened.detail);
    if (opened.body.personId !== actor.personId) return reject('not-allowed', 'A person revokes only their own devices.');
    return accept({ revocation: payload.revocation, body: opened.body });
  },
  reduce(state, event) {
    const body = (event.payload as { body: RevocationBody }).body;
    state.revocations[body.personId] = mergeRevocation(own(state.revocations, body.personId), body);
  },
});

export const CORE_COMMANDS: readonly CommandSpec[] = [
  projectCreate, projectPolicySet, memberRoleSet, memberRemove, memberLeave, memberGrantSet, inviteCreate, inviteRedeem, inviteCancel,
  ownershipOffer, ownershipAccept, ownershipCancel, scopeSet, resourceDeclare, resourceUpdate, agentOffer, agentWithdraw, grantSet, grantRevoke, deviceRevoke,
  sessionEnd,
] as CommandSpec[];

/** A registry with the core command types; later packages register theirs on it. */
export function coreRegistry(): CommandRegistry {
  const registry = new CommandRegistry();
  for (const spec of CORE_COMMANDS) registry.register(spec);
  for (const spec of DOCUMENT_COMMANDS) registry.register(spec); // package 4C: shared documents (commands-documents.ts)
  for (const spec of ROOM_COMMANDS) registry.register(spec); // package 3B: the shared room (core/commands-room.ts)
  for (const spec of KNOWLEDGE_COMMANDS) registry.register(spec); // package 3D: knowledge, drafts, instructions, decision links (core/commands-knowledge.ts)
  for (const spec of AGENT_COMMANDS) registry.register(spec); // package 5A: offered agents and their runs (core/commands-agents.ts)
  for (const spec of SOURCE_COMMANDS) registry.register(spec); // package 4D: source proposals (core/commands-source.ts)
  for (const spec of SHARE_COMMANDS) registry.register(spec); // package 6B: offered terminals and previews (core/commands-share.ts)
  for (const spec of LIFECYCLE_COMMANDS) registry.register(spec); // package 7B: archive, restore, delete, hosting, retention (core/commands-lifecycle.ts)
  for (const spec of [...ARTIFACT_COMMANDS, ...SHARED_ISSUE_COMMANDS]) registry.register(spec); // package 3C: artifacts, shared issues, evidence
  for (const spec of CALL_COMMANDS) registry.register(spec); // package 6A: the call's choices (core/commands-call.ts)
  for (const spec of HOSTING_COMMANDS) registry.register(spec); // package 7A: standby, moving hosting, recovery (core/commands-hosting.ts)
  return registry;
}
