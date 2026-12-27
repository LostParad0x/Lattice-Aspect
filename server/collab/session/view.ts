import type { Role } from '../../../shared/collab/access.js';
import type { PersonId, ScopeId } from '../../../shared/collab/ids.js';
import type { MemberStatus, ResourceScope } from '../../../shared/collab/records.js';
import type { SyncSnapshot, WireItem } from '../../../shared/collab/sync.js';

/**
 * A replica's copy of the project (package 2C): the last permitted snapshot the host sent and the items after it,
 * applied in order. This mirrors, on the snapshot's fields only, what the core's command types do to the host's state
 * (server/collab/core/commands.ts `reduce`), so a replica that applied every item it was sent holds what a fresh
 * snapshot would give it. Events of types it does not know are kept in the copy and change nothing here.
 *
 * Two things it cannot mirror exactly, and why that is safe: a change in what the member may see changes their access
 * revision, and the host then sends a fresh snapshot instead of the event; and the core prunes closed records past
 * `closedKept` by the sequence they closed at, which the wire does not carry, so a replica may keep a few more closed
 * records than the host until its next snapshot.
 */

type Item = Extract<WireItem, { k: 'event' | 'withdrawn' }>;

const byId = <T extends { id: string }>(list: T[], id: string): T | undefined => list.find((x) => x.id === id);

function upsert<T>(list: T[], match: (x: T) => boolean, value: T): void {
  const at = list.findIndex(match);
  if (at >= 0) list[at] = value;
  else list.push(value);
}

/**
 * Applies one item to a copy in place. Returns false when the copy cannot follow the item exactly: a resource that
 * moved into a scope the member holds from one they do not arrives as an update of something they never had, without
 * its kind, so the replica asks for a fresh snapshot rather than guess.
 */
export function applyItem(view: SyncSnapshot, item: Item): boolean {
  if (item.k === 'withdrawn') {
    if (item.target.type === 'resource') view.resources = view.resources.filter((r) => r.id !== item.target.id);
    return true;
  }
  let exact = true;
  const e = item.event, p = e.payload as Record<string, any>;
  const member = (id: PersonId) => view.members.find((m) => m.personId === id);
  switch (e.type) {
    case 'project.create':
      view.name = p.name;
      upsert(view.members, (m) => m.personId === e.actor.personId, { personId: e.actor.personId, role: 'owner', label: p.creatorLabel, status: 'active', devices: member(e.actor.personId)?.devices ?? [] });
      if (!byId(view.scopes, 'project')) view.scopes.push({ id: 'project', label: 'Whole project', restricted: false, overrides: [] });
      break;
    case 'member.role.set': {
      const m = member(p.personId);
      if (m) m.role = p.role as Role;
      break;
    }
    case 'member.remove':
      endMembership(view, p.personId, 'removed');
      break;
    case 'member.leave':
      endMembership(view, p.personId, 'left');
      if (p.outcome) view.lifecycle = p.outcome === 'archive' ? 'archived' : 'deleted';
      break;
    case 'invite.create':
      for (const id of (p.expired ?? []) as string[]) {
        const old = byId(view.invitations, id);
        if (old && old.status === 'open') old.status = 'cancelled';
      }
      upsert(view.invitations, (i) => i.id === p.invitationId, { id: p.invitationId, role: p.role, inviter: { ...p.inviter }, expiresAt: p.expiresAt, invitee: p.invitee ?? null, note: p.note ?? '', status: 'open', redeemedBy: null });
      break;
    case 'invite.redeem': {
      const inv = byId(view.invitations, p.invitationId);
      if (inv) Object.assign(inv, { status: 'redeemed', redeemedBy: p.personId });
      upsert(view.members, (m) => m.personId === p.personId, { personId: p.personId, role: p.role, label: p.label, status: 'active', devices: member(p.personId)?.devices ?? [] });
      break;
    }
    case 'invite.cancel': {
      const inv = byId(view.invitations, p.invitationId);
      if (inv) inv.status = 'cancelled';
      break;
    }
    case 'ownership.offer':
      view.transfer = { from: p.from, to: p.to };
      break;
    case 'ownership.accept': {
      const to = member(p.to), from = member(p.from);
      if (to) to.role = 'owner';
      if (from) from.role = 'maintainer';
      view.transfer = null;
      break;
    }
    case 'ownership.cancel':
      view.transfer = null;
      break;
    case 'scope.set': {
      // who set each restriction is in the event (the core's second fix pass), and kept as the host keeps it
      const s: ResourceScope = {
        id: p.scopeId ?? p.id, label: p.label, restricted: p.restricted,
        overrides: (p.overrides as ResourceScope['overrides']).map((o) => ({ personId: o.personId, add: [...o.add], remove: [...o.remove], ...(o.ownerRemoved?.length ? { ownerRemoved: [...o.ownerRemoved] } : {}) })),
        ...(p.ownerRestricted ? { ownerRestricted: true } : {}),
      };
      upsert(view.scopes, (x) => x.id === s.id, s);
      break;
    }
    case 'resource.declare':
      upsert(view.resources, (r) => r.id === p.resourceId, { id: p.resourceId, kind: p.kind, name: p.name, scopeId: p.scopeId });
      break;
    case 'resource.update': {
      const r = byId(view.resources, p.resourceId);
      if (r) Object.assign(r, { name: p.name, scopeId: p.scopeId as ScopeId });
      else exact = false;
      break;
    }
    case 'agent.offer': {
      const ref = { personId: e.actor.personId, deviceId: e.actor.deviceId, localAgentId: p.localAgentId };
      upsert(view.agents, (a) => a.ref.deviceId === ref.deviceId && a.ref.localAgentId === ref.localAgentId, { ref, label: p.label, runtime: p.runtime, withdrawn: false });
      break;
    }
    case 'agent.withdraw': {
      const a = view.agents.find((x) => x.ref.deviceId === e.actor.deviceId && x.ref.localAgentId === p.localAgentId);
      if (a) a.withdrawn = true;
      break;
    }
    case 'grant.set':
      upsert(view.grants, (g) => g.id === p.grantId, {
        id: p.grantId, deviceId: p.deviceId, grantedBy: p.grantedBy, grantee: structuredClone(p.grantee), agents: structuredClone(p.agents), actions: [...p.actions],
        scopes: [...p.scopes], duration: structuredClone(p.duration), expiresAt: p.expiresAt ?? null, revoked: false,
      });
      break;
    case 'grant.revoke': {
      const g = byId(view.grants, p.grantId);
      if (g) g.revoked = true;
      break;
    }
    case 'session.end':
      // the grants the session's owner ended, as many of them as this member may see
      for (const { grantId } of (p.grants ?? []) as Array<{ grantId: string }>) {
        const g = byId(view.grants, grantId);
        if (g) g.revoked = true;
      }
      break;
    case 'hosting.transfer':
      // package 7A: hosting moved; the copy follows the authority as the host's state does
      view.authority = { incarnationId: p.incarnationId, epoch: p.nextEpoch, hostDeviceId: p.to };
      break;
    case 'hosting.recover':
      view.authority = { incarnationId: p.newIncarnationId, epoch: p.from.epoch + 1, hostDeviceId: e.actor.deviceId };
      break;
    default:
      // project.policy.set, member.grant.set and device.revoke change nothing a snapshot shows; unknown types are kept unapplied
      break;
  }
  // the first accepted command under a one-action grant uses it up, recorded by the command's event key
  const grantId = (e as { grantId?: unknown }).grantId;
  if (typeof grantId === 'string') {
    const g = byId(view.grants, grantId);
    if (g && g.duration.kind === 'once' && !g.usedBy) g.usedBy = e.commandKey;
  }
  // every event records the device that sent it, as the host's state does
  const actor = member(e.actor.personId);
  if (actor && !actor.devices.includes(e.actor.deviceId)) actor.devices = [...actor.devices, e.actor.deviceId].sort();
  return exact;
}

/** What leaving or removal takes with it, as the core's `endMembership` does to the fields a snapshot shows. */
function endMembership(view: SyncSnapshot, personId: PersonId, status: Exclude<MemberStatus, 'active'>): void {
  const m = view.members.find((x) => x.personId === personId);
  if (!m) return;
  m.status = status;
  if (view.transfer && (view.transfer.from === personId || view.transfer.to === personId)) view.transfer = null;
  for (const g of view.grants) if (g.grantedBy === personId || (g.grantee.kind === 'person' && g.grantee.personId === personId)) g.revoked = true;
  for (const a of view.agents) if (a.ref.personId === personId) a.withdrawn = true;
  // their open invitations are cancelled with them (the core's second fix pass)
  for (const i of view.invitations) if (i.inviter.personId === personId && i.status === 'open') i.status = 'cancelled';
  for (const scope of view.scopes) {
    scope.overrides = scope.overrides.flatMap((o) => {
      if (o.personId !== personId) return [o];
      if (scope.restricted || o.remove.length === 0) return [];
      return [{ personId, add: [], remove: [...o.remove], ...(o.ownerRemoved?.length ? { ownerRemoved: [...o.ownerRemoved] } : {}) }];
    });
  }
}

/** A copy's view: the snapshot with every item after it applied. */
export function buildView(snapshot: SyncSnapshot, items: readonly Item[]): SyncSnapshot {
  const view = structuredClone(snapshot);
  for (const item of items) applyItem(view, item);
  return view;
}

/** A copy in a fixed order, so two copies that hold the same things compare equal however they came by them. */
export function normaliseView(view: SyncSnapshot): SyncSnapshot {
  const v = structuredClone(view);
  v.members.sort((a, b) => a.personId.localeCompare(b.personId));
  for (const m of v.members) m.devices.sort();
  v.scopes.sort((a, b) => a.id.localeCompare(b.id));
  for (const s of v.scopes) s.overrides.sort((a, b) => a.personId.localeCompare(b.personId));
  v.resources.sort((a, b) => a.id.localeCompare(b.id));
  v.invitations.sort((a, b) => a.id.localeCompare(b.id));
  v.grants.sort((a, b) => a.id.localeCompare(b.id));
  v.agents.sort((a, b) => `${a.ref.deviceId}:${a.ref.localAgentId}`.localeCompare(`${b.ref.deviceId}:${b.ref.localAgentId}`));
  return v;
}
