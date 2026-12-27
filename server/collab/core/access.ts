import {
  CAPABILITY_LABEL, EXECUTION_ACTION_LABEL, EXPLICIT_ACTIONS, MEMBER_GRANTS, ROLE_LABEL, ROLE_RANK, isContentCapability, rolePreset,
  type Capability, type ExecutionAction, type Role,
} from '../../../shared/collab/access.js';
import { COLLAB_LIMITS } from '../../../shared/collab/limits.js';
import { PROJECT_SCOPE, agentKey, isOpaqueId, type AgentRef, type DeviceId, type GrantId, type PersonId, type ScopeId } from '../../../shared/collab/ids.js';
import type { AccessState, ExecutionGrant, Membership, ResourceScope } from '../../../shared/collab/records.js';
import { canonicalBytes, sha256Hex } from './bytes.js';
import { isRevoked } from './identity.js';
import { dict, own } from './maps.js';

/** The one answer to "that id is taken", whether the thing is visible to the asker or not. */
export const TAKEN_DETAIL = 'That id is already in use; choose another.';

/**
 * Effective access (docs/collab/ARCHITECTURE.md, decision 8; BRIEF.md 4 and 4.1). One function, `effectiveAccess`,
 * intersects the requester's authority, the agent owner's membership, the resource's scope and the executing device's
 * grant. The host calls it on every command, the executor on every execution and both again after a reconnect. The
 * rules that guard roles and ownership (no self-promotion, never lose the last owner) are here too, so every path that
 * changes membership goes through the same checks.
 */

export type RuleResult = { ok: true } | { ok: false; code: 'not-allowed' | 'last-owner' | 'self-promotion' | 'no-change' | 'unknown-member' | 'scope-not-held' | 'invalid-payload' | 'limit' | 'exists'; detail: string };
const ok: RuleResult = { ok: true };
const no = (code: Exclude<RuleResult, { ok: true }>['code'], detail: string): RuleResult => ({ ok: false, code, detail });

export function activeMember(state: AccessState, personId: PersonId): Membership | null {
  const m = own(state.members, personId);
  return m && m.status === 'active' ? m : null;
}
export const activeOwners = (state: AccessState): PersonId[] => Object.values(state.members).filter((m) => m.status === 'active' && m.role === 'owner').map((m) => m.personId).sort();
export const isOwner = (state: AccessState, personId: PersonId): boolean => activeMember(state, personId)?.role === 'owner';
/** Whether a member grant still fits the member's role (a grant that stops fitting after a role change is dropped). */
export const grantFits = (capability: Capability, role: Role): boolean => MEMBER_GRANTS[capability]?.to.includes(role) ?? false;

/** What a member may do across the project: their role's preset and the grants they hold beyond it. */
export function memberCapabilities(state: AccessState, personId: PersonId): Set<Capability> {
  const m = activeMember(state, personId);
  if (!m) return new Set();
  const caps = new Set<Capability>(rolePreset(m.role, state.policy));
  for (const g of m.grants) if (grantFits(g, m.role)) caps.add(g);
  return caps;
}

/** Whether the person holds the scope: an owner holds every one; a restricted scope only those it lists; nobody one whose reading was taken away. */
export function holdsScope(state: AccessState, personId: PersonId, scopeId: ScopeId): boolean {
  const m = activeMember(state, personId), scope = own(state.scopes, scopeId);
  if (!m || !scope) return false;
  if (m.role === 'owner') return true;
  const ov = scope.overrides.find((o) => o.personId === personId);
  if (scope.restricted && !ov) return false;
  return !ov?.remove.includes('read');
}

/** The person's capabilities with the scope's override for them applied, whether or not they hold the scope. */
function capsWithOverride(state: AccessState, personId: PersonId, scope: ResourceScope | undefined): Set<Capability> {
  const caps = memberCapabilities(state, personId);
  if (!scope || activeMember(state, personId)?.role === 'owner') return caps;
  const ov = scope.overrides.find((o) => o.personId === personId);
  if (!ov) return caps;
  for (const c of ov.add) if (isContentCapability(c)) caps.add(c);
  for (const c of ov.remove) if (isContentCapability(c)) caps.delete(c);
  return caps;
}

/** What the person may do with resources in one scope. Content capabilities need the scope held; project-wide ones pass through. */
export function scopeCapabilities(state: AccessState, personId: PersonId, scopeId: ScopeId): Set<Capability> {
  const scope = own(state.scopes, scopeId);
  if (!scope || !activeMember(state, personId)) return new Set();
  const caps = capsWithOverride(state, personId, scope);
  if (!holdsScope(state, personId, scopeId)) for (const c of [...caps]) if (isContentCapability(c)) caps.delete(c);
  return caps;
}

/** Whether a device currently acts for the person: the project saw its delegation, it is not revoked and it has not expired. */
export function deviceAuthorised(state: AccessState, personId: PersonId, deviceId: DeviceId, now: number, skewMs = COLLAB_LIMITS.clockSkewMs): boolean {
  const rec = own(state.devices, deviceId);
  return !!rec && rec.personId === personId && !isRevoked(own(state.revocations, personId), deviceId, rec.delegationSeq) && (rec.notAfter === null || now - skewMs <= rec.notAfter);
}

// ---------------------------------------------------------------- the effective-access function

export interface AccessRequest {
  requester: PersonId;
  /** What the work needs in the project: 'edit' for an agent that proposes code, 'discuss' for one that answers a question. */
  capability: Capability;
  /** The scope of the resource the work touches (the whole project when left out). */
  scopeId?: ScopeId;
  /** Present when the work runs on a device: whose agent (or device), which action, under which session or action key. */
  execution?: {
    executor: AgentRef | { personId: PersonId; deviceId: DeviceId };
    action: ExecutionAction;
    sessionId?: string;
    actionKey?: string;
    grantId?: GrantId;
  };
}

export type AccessLayerName = 'requester' | 'resource' | 'agent-owner' | 'execution-grant';
export type AccessCode =
  | 'ok' | 'not-member' | 'lacks-capability' | 'unknown-scope' | 'scope-restricted' | 'scope-removed'
  | 'owner-not-member' | 'owner-lacks-capability' | 'owner-scope' | 'device-not-authorised' | 'agent-not-offered' | 'agent-mismatch'
  | 'own-device' | 'grant' | 'no-grant' | 'needs-project-grant' | 'needs-device-grant';
export interface AccessLayer {
  layer: AccessLayerName;
  allow: boolean;
  code: AccessCode;
  /** A sentence for the effective-access inspector: why this layer allowed or refused. */
  detail: string;
}
export interface AccessDecision {
  allow: boolean;
  layers: AccessLayer[];
  /** The execution grant that allowed it, when one did. */
  grantId: GrantId | null;
}

const layer = (name: AccessLayerName, allow: boolean, code: AccessCode, detail: string): AccessLayer => ({ layer: name, allow, code, detail });
const capText = (c: Capability) => CAPABILITY_LABEL[c].toLowerCase();

function scopeLayer(state: AccessState, personId: PersonId, scopeId: ScopeId, whose: 'requester' | 'owner'): AccessLayer {
  const scope = own(state.scopes, scopeId), who = whose === 'requester' ? 'The requester' : "The agent's owner";
  if (!scope) return layer('resource', false, 'unknown-scope', 'The resource is in a scope this project does not have.');
  const m = activeMember(state, personId);
  if (!m) return layer('resource', false, whose === 'requester' ? 'not-member' : 'owner-not-member', `${who} is not a member of this project.`);
  if (m.role === 'owner') return layer('resource', true, 'ok', `${who} is an owner, and owners hold every scope.`);
  const ov = scope.overrides.find((o) => o.personId === personId);
  if (scope.restricted && !ov) return layer('resource', false, whose === 'requester' ? 'scope-restricted' : 'owner-scope', `${who} is not listed in this restricted scope.`);
  if (ov?.remove.includes('read')) return layer('resource', false, whose === 'requester' ? 'scope-removed' : 'owner-scope', `Reading this scope was taken away for ${who.toLowerCase()}.`);
  return layer('resource', true, 'ok', `${who} holds this scope.`);
}

function grantMatches(state: AccessState, g: ExecutionGrant, request: AccessRequest, owner: PersonId, deviceId: DeviceId, scopeId: ScopeId, now: number): boolean {
  const exec = request.execution!;
  if (g.revoked || g.deviceId !== deviceId || g.grantedBy !== owner) return false;
  if (g.expiresAt !== null && now > g.expiresAt) return false;
  // the grantor must still be a member and still own the device the grant is for
  if (!activeMember(state, g.grantedBy) || !deviceAuthorised(state, g.grantedBy, g.deviceId, now)) return false;
  if (!g.actions.includes(exec.action) || !g.scopes.includes(scopeId)) return false;
  if (g.grantee.kind === 'person' ? g.grantee.personId !== request.requester : !activeMember(state, request.requester)) return false;
  if ('localAgentId' in exec.executor) {
    if (g.agents !== 'all' && !g.agents.includes(exec.executor.localAgentId)) return false;
  } else if (exec.action === 'agent.run') return false;
  switch (g.duration.kind) {
    // a one-action grant is used up by the first accepted command under it (recorded with that event)
    case 'once': return !g.usedBy && exec.actionKey === g.duration.actionKey;
    case 'session': return exec.sessionId === g.duration.sessionId;
    case 'membership': return true;
  }
}

/**
 * Whether a request is allowed, layer by layer. Every layer is worked out (not only up to the first refusal), so the
 * inspector can show the whole picture; the request is allowed only when every layer allows it.
 */
export function effectiveAccess(state: AccessState, request: AccessRequest, now: number): AccessDecision {
  const scopeId = request.scopeId ?? PROJECT_SCOPE, cap = request.capability, layers: AccessLayer[] = [];
  const requester = activeMember(state, request.requester);
  if (!requester) layers.push(layer('requester', false, 'not-member', 'The requester is not a member of this project.'));
  else {
    const caps = isContentCapability(cap) ? capsWithOverride(state, request.requester, own(state.scopes, scopeId)) : memberCapabilities(state, request.requester);
    layers.push(caps.has(cap)
      ? layer('requester', true, 'ok', `As ${ROLE_LABEL[requester.role]}, the requester may ${capText(cap)}.`)
      : layer('requester', false, 'lacks-capability', `As ${ROLE_LABEL[requester.role]}, the requester may not ${capText(cap)}.`));
  }
  layers.push(scopeLayer(state, request.requester, scopeId, 'requester'));

  let grantId: GrantId | null = null;
  const exec = request.execution;
  if (exec) {
    const owner = exec.executor.personId, deviceId = exec.executor.deviceId;
    const ownerMember = activeMember(state, owner);
    const offer = 'localAgentId' in exec.executor ? own(state.agents, agentKey(exec.executor)) : undefined;
    let ownerLayer: AccessLayer;
    if (!ownerMember) ownerLayer = layer('agent-owner', false, 'owner-not-member', "The agent's owner is not a member of this project.");
    else if (!deviceAuthorised(state, owner, deviceId, now)) ownerLayer = layer('agent-owner', false, 'device-not-authorised', "The device is not currently authorised by the agent's owner.");
    else if ('localAgentId' in exec.executor && (!offer || offer.withdrawn)) ownerLayer = layer('agent-owner', false, 'agent-not-offered', 'The agent is not offered to this project by its owner.');
    else if (offer && offer.ref.personId !== owner) ownerLayer = layer('agent-owner', false, 'agent-mismatch', 'The agent belongs to someone else.');
    else if (!holdsScope(state, owner, scopeId)) ownerLayer = scopeLayer(state, owner, scopeId, 'owner');
    // every capability, project-wide ones too: an agent never has more than its owner (fix pass, 2026-11-22)
    else if (!scopeCapabilities(state, owner, scopeId).has(cap)) ownerLayer = layer('agent-owner', false, 'owner-lacks-capability', `The agent's owner may not ${capText(cap)} here, so their agent may not either.`);
    else ownerLayer = layer('agent-owner', true, 'ok', "The agent's owner is a member with this access, on an authorised device.");
    layers.push({ ...ownerLayer, layer: 'agent-owner' });

    const explicit = EXPLICIT_ACTIONS.includes(exec.action);
    if (explicit && !memberCapabilities(state, request.requester).has(exec.action as Capability)) {
      layers.push(layer('execution-grant', false, 'needs-project-grant', `${EXECUTION_ACTION_LABEL[exec.action]} needs an explicit project grant from an owner, and a grant from the device's owner.`));
    } else if (!explicit && request.requester === owner) {
      layers.push(layer('execution-grant', true, 'own-device', 'The requester owns the device.'));
    } else {
      const candidates = exec.grantId ? [own(state.grants, exec.grantId)].filter((g): g is ExecutionGrant => !!g) : Object.values(state.grants);
      const found = candidates.find((g) => grantMatches(state, g, request, owner, deviceId, scopeId, now));
      if (found) {
        grantId = found.id;
        layers.push(layer('execution-grant', true, 'grant', "The device's owner granted this."));
      } else {
        layers.push(layer('execution-grant', false, explicit ? 'needs-device-grant' : 'no-grant', explicit
          ? `${EXECUTION_ACTION_LABEL[exec.action]} needs a grant from the device's owner, even for their own requests.`
          : "Starting another person's agents or tools needs a grant from that device's owner, whatever the requester's role."));
      }
    }
  }
  return { allow: layers.every((l) => l.allow), layers, grantId };
}

// ---------------------------------------------------------------- the inspector

export interface AccessInspection {
  personId: PersonId;
  member: boolean;
  role: Role | null;
  preset: Capability[];
  memberGrants: Capability[];
  scope: { id: ScopeId; known: boolean; restricted: boolean; holds: boolean; add: Capability[]; remove: Capability[] };
  rows: Array<{ capability: Capability; label: string; allowed: boolean; why: string }>;
}

/** The effective-access inspector's data: for one person and one scope, each capability, whether they have it, and why. */
export function inspectAccess(state: AccessState, personId: PersonId, scopeId: ScopeId = PROJECT_SCOPE): AccessInspection {
  const m = activeMember(state, personId), scope = own(state.scopes, scopeId);
  const ov = scope?.overrides.find((o) => o.personId === personId);
  const holds = holdsScope(state, personId, scopeId);
  const preset = m ? rolePreset(m.role, state.policy) : [];
  const memberGrants = m ? m.grants.filter((g) => grantFits(g, m.role)) : [];
  const effective = scopeCapabilities(state, personId, scopeId);
  const rows = (Object.keys(CAPABILITY_LABEL) as Capability[]).map((c) => {
    const label = CAPABILITY_LABEL[c], allowed = effective.has(c);
    let why: string;
    if (!m) why = 'Not a member of this project.';
    else if (isContentCapability(c) && !holds) why = !scope ? 'This scope does not exist.' : scope.restricted && !ov ? 'This scope is restricted and does not list them.' : 'Reading this scope was taken away for them.';
    else if (allowed) why = preset.includes(c) ? `Part of the ${ROLE_LABEL[m.role]} role.` : memberGrants.includes(c) ? 'Given to them beyond their role.' : 'Added for them in this scope.';
    else if (preset.includes(c) && ov?.remove.includes(c)) why = 'Taken away for them in this scope.';
    else if ((c === 'discuss' && m.role === 'viewer') || (c === 'tasks.manage' && m.role === 'contributor')) why = `The project's policy does not allow this for ${ROLE_LABEL[m.role]}s.`;
    else if (EXPLICIT_ACTIONS.includes(c as ExecutionAction)) why = 'Needs an explicit grant from an owner, and a grant from the executing device\'s owner.';
    else if (MEMBER_GRANTS[c]?.to.includes(m.role)) why = `Not part of the ${ROLE_LABEL[m.role]} role; ${MEMBER_GRANTS[c]!.by === 'owner' ? 'an owner' : 'an owner or a maintainer'} can grant it.`;
    else why = `Not part of the ${ROLE_LABEL[m.role]} role.`;
    return { capability: c, label, allowed, why };
  });
  return {
    personId, member: !!m, role: m?.role ?? null, preset, memberGrants,
    scope: { id: scopeId, known: !!scope, restricted: scope?.restricted ?? false, holds, add: ov?.add ?? [], remove: ov?.remove ?? [] },
    rows,
  };
}

/**
 * What decides which events and snapshot entries a person may receive: whether they are a member, their role and
 * project-wide capabilities, and which scopes they hold. When it changes, their sync cursor is no longer valid. It is
 * built from the scopes they hold, never from the ones hidden from them, so a restricted scope that leaves them out
 * does not end their cursor and tell them when it was made (fix pass, 2026-11-22).
 */
export function accessFingerprint(state: AccessState, personId: PersonId): string {
  const m = own(state.members, personId);
  if (!m || m.status !== 'active') return sha256Hex(canonicalBytes({ status: m?.status ?? 'none' }));
  const held = Object.keys(state.scopes).filter((s) => holdsScope(state, personId, s)).sort();
  return sha256Hex(canonicalBytes({ status: m.status, role: m.role, caps: [...memberCapabilities(state, personId)].sort(), held }));
}

// ---------------------------------------------------------------- rules for membership changes

export function checkRoleChange(state: AccessState, actor: PersonId, target: PersonId, role: Role): RuleResult {
  const a = activeMember(state, actor), t = activeMember(state, target);
  if (!a) return no('not-allowed', 'Only members can change roles.');
  if (!t) return no('unknown-member', 'That person is not an active member.');
  if (t.role === role) return no('no-change', `They are already ${ROLE_LABEL[role]}.`);
  const lastOwner = t.role === 'owner' && activeOwners(state).length === 1;
  if (actor === target) {
    if (ROLE_RANK[role] > ROLE_RANK[t.role]) return no('self-promotion', 'Nobody can raise their own role; an owner must do it.');
    if (lastOwner) return no('last-owner', 'You are the last owner: transfer ownership before taking a lower role.');
    return ok;
  }
  if ([role, t.role].some((r) => r === 'owner' || r === 'maintainer')) {
    if (a.role !== 'owner') return no('not-allowed', 'Only an owner can make or change owners and maintainers.');
    if (lastOwner) return no('last-owner', 'That is the last owner: transfer ownership first.');
    return ok;
  }
  return memberCapabilities(state, actor).has('members.manage') ? ok : no('not-allowed', 'Changing roles needs the right to manage membership.');
}

export function checkRemove(state: AccessState, actor: PersonId, target: PersonId): RuleResult {
  if (actor === target) return no('not-allowed', 'To leave the project, leave it; removing is for other members.');
  const a = activeMember(state, actor), t = activeMember(state, target);
  if (!a) return no('not-allowed', 'Only members can remove members.');
  if (!t) return no('unknown-member', 'That person is not an active member.');
  if (t.role === 'owner' || t.role === 'maintainer') {
    if (a.role !== 'owner') return no('not-allowed', 'Only an owner can remove an owner or a maintainer.');
    if (t.role === 'owner' && activeOwners(state).length === 1) return no('last-owner', 'That is the last owner.');
    return ok;
  }
  return memberCapabilities(state, actor).has('members.manage') ? ok : no('not-allowed', 'Removing members needs the right to manage membership.');
}

/** The last owner may leave only with an explicit outcome (archive or delete); anyone else leaves without one. */
export function checkLeave(state: AccessState, person: PersonId, outcome?: 'archive' | 'delete'): RuleResult {
  const m = activeMember(state, person);
  if (!m) return no('unknown-member', 'You are not an active member.');
  const last = m.role === 'owner' && activeOwners(state).length === 1;
  if (last && !outcome) return no('last-owner', 'You are the last owner: transfer ownership first, or archive or delete the project as you leave.');
  if (!last && outcome) return no('not-allowed', 'Only the last owner leaves with an outcome for the project.');
  return ok;
}

export function checkMemberGrant(state: AccessState, actor: PersonId, target: PersonId, capability: Capability, granted: boolean): RuleResult {
  const rule = MEMBER_GRANTS[capability];
  if (!rule) return no('not-allowed', `${CAPABILITY_LABEL[capability]} comes with a role and cannot be given on its own.`);
  const a = activeMember(state, actor), t = activeMember(state, target);
  if (!a) return no('not-allowed', 'Only members can give grants.');
  if (!t) return no('unknown-member', 'That person is not an active member.');
  if (rule.by === 'owner' ? a.role !== 'owner' : a.role !== 'owner' && a.role !== 'maintainer') return no('not-allowed', `Only ${rule.by === 'owner' ? 'an owner' : 'an owner or a maintainer'} can change this grant.`);
  if (granted && !rule.to.includes(t.role)) return no('not-allowed', `${CAPABILITY_LABEL[capability]} can be given to ${rule.to.map((r) => ROLE_LABEL[r]).join(', ')} only.`);
  if (granted && actor === target && a.role !== 'owner') return no('self-promotion', 'Nobody can give themselves a grant; an owner must.');
  if (granted === t.grants.includes(capability)) return no('no-change', granted ? 'They already have it.' : 'They do not have it.');
  return ok;
}

export function checkInviteRole(state: AccessState, actor: PersonId, role: Role): RuleResult {
  const a = activeMember(state, actor);
  if (!a || !memberCapabilities(state, actor).has('members.manage')) return no('not-allowed', 'Inviting needs the right to manage membership.');
  if (role === 'owner') return no('not-allowed', 'Ownership is transferred, never given by invitation.');
  if (role === 'maintainer' && a.role !== 'owner') return no('not-allowed', 'Only an owner can invite a maintainer.');
  return ok;
}

export function checkScopeChange(state: AccessState, actor: PersonId, next: ResourceScope): RuleResult {
  if (!memberCapabilities(state, actor).has('members.manage')) return no('not-allowed', 'Changing who may see what needs the right to manage membership.');
  if (next.id === PROJECT_SCOPE && next.restricted) return no('not-allowed', 'The whole-project scope cannot be restricted.');
  const existing = own(state.scopes, next.id), actorIsOwner = isOwner(state, actor);
  // a scope the actor does not hold gets the answer any taken id gets, never one that confirms a hidden scope
  if (existing && !actorIsOwner && !holdsScope(state, actor, next.id)) return no('exists', TAKEN_DETAIL);
  // a new restricted scope needs an id nobody can guess, so nobody can find it by trying names
  if (!existing && next.restricted && !isOpaqueId(next.id)) return no('invalid-payload', 'A restricted scope needs an id nobody can guess: end it with 32 random lowercase hex characters.');
  if (!existing && Object.keys(state.scopes).length >= COLLAB_LIMITS.scopes) return no('limit', `A project has at most ${COLLAB_LIMITS.scopes} scopes.`);
  const seen = new Set<PersonId>();
  for (const ov of next.overrides) {
    if (seen.has(ov.personId)) return no('invalid-payload', 'A person is listed twice in the scope.');
    seen.add(ov.personId);
    const m = own(state.members, ov.personId);
    if (!m) return no('unknown-member', 'A person in the scope is not a member.');
    if (m.role === 'owner') return no('not-allowed', 'Owners hold every scope; overrides do not apply to them.');
    if ([...ov.add, ...ov.remove].some((c) => !isContentCapability(c))) return no('not-allowed', 'A scope adds or takes away content capabilities only.');
    if (next.id === PROJECT_SCOPE && ov.remove.includes('read')) return no('not-allowed', 'Reading the whole project cannot be taken away; remove the member instead.');
    // someone no longer a member may keep only what was taken away from them, never be listed or given more
    if (m.status !== 'active' && (ov.add.length > 0 || next.restricted)) return no('unknown-member', 'A person in the scope is not an active member.');
  }
  // a restriction an owner set is lifted only by an owner (second fix pass, 2026-11-22): the restricted flag and the
  // people listed under it, and every capability an owner took away from someone
  if (existing && !actorIsOwner) {
    if (existing.ownerRestricted) {
      if (!next.restricted) return no('not-allowed', 'An owner restricted this scope; only an owner can open it.');
      const listed = new Set(existing.overrides.map((o) => o.personId));
      if (next.overrides.some((o) => !listed.has(o.personId))) return no('not-allowed', 'An owner restricted this scope; only an owner can list someone new in it.');
    }
    for (const prev of existing.overrides) {
      const kept = next.overrides.find((o) => o.personId === prev.personId);
      if ((prev.ownerRemoved ?? []).some((c) => !kept?.remove.includes(c))) return no('not-allowed', 'An owner took this away; only an owner can give it back.');
    }
  }
  // a non-owner may change their own access in the scope only to narrow it, compared with what they have now
  if (!actorIsOwner) {
    const before = existing ? scopeCapabilities(state, actor, next.id) : memberCapabilities(state, actor);
    const after = scopeCapabilities({ ...state, scopes: Object.assign(dict(state.scopes), { [next.id]: next }) }, actor, next.id);
    if ([...after].some((c) => !before.has(c))) return no('self-promotion', 'Nobody can widen their own access to a scope; an owner must.');
  }
  return ok;
}

export function checkTransferOffer(state: AccessState, actor: PersonId, to: PersonId): RuleResult {
  if (!isOwner(state, actor)) return no('not-allowed', 'Only an owner can transfer ownership.');
  if (actor === to) return no('no-change', 'You cannot transfer ownership to yourself.');
  const t = activeMember(state, to);
  if (!t) return no('unknown-member', 'That person is not an active member.');
  if (t.role === 'owner') return no('no-change', 'They are already an owner.');
  return ok;
}
