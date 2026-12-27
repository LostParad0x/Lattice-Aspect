import { CAPABILITIES, DEFAULT_POLICY, type Capability } from '../../../shared/collab/access.js';
import { PROJECT_SCOPE, type DeviceId, type PersonId, type ScopeId } from '../../../shared/collab/ids.js';
import { DEFAULT_RETENTION, EMPTY_LIFECYCLE_EXT, type AccessView, type AdminView, type LifecycleExt, type RetentionPolicy } from '../../../shared/collab/lifecycle.js';
import type { LogEvent } from '../../../shared/collab/protocol.js';
import type { AccessState, ProjectLifecycle, ProjectState } from '../../../shared/collab/records.js';
import type { SyncSnapshot } from '../../../shared/collab/sync.js';
import { holdsScope, memberCapabilities, scopeCapabilities } from '../core/access.js';
import { lifecycleExt } from '../core/commands-lifecycle.js';
import { dict } from '../core/maps.js';
import { projectEvents, projectSnapshot } from '../core/projection.js';
import type { CommandRegistry } from '../core/registry.js';
import type { HostSession, ReplicaSession } from '../session/index.js';
import { toWireSnapshot } from '../session/wire.js';
import { readEventsOfTypes } from '../store/event-reads.js';
import type { ProjectStore } from '../store/project-store.js';

/**
 * What a device knows of a project for its administration view (Shared projects package 7B; BRIEF.md 14): read from the
 * host's state on the host, or from the replica's copy on a member's device, and always narrowed to what this device's
 * person may see (the host's state through the core's own projection, `projectSnapshot` and `projectEvents`; a copy is
 * already projected by its host). Reading only: nothing here changes a session, a store or the log.
 *
 * Two things a copy cannot say exactly, and how they are shown: a member's capabilities beyond their role (member grants
 * and the project's policy are not in a snapshot), shown from the role's preset with `capabilitiesFrom: 'role'`; and the
 * lifecycle record (`ext.lifecycle`), read from the events after the copy's last snapshot (the snapshot carries the
 * lifecycle itself, not who archived it or the retention policy, which is then the default and says so).
 */

export interface ProjectRead {
  role: 'host' | 'replica';
  me: PersonId;
  device: DeviceId;
  /** What this person may see, as a recipient receives it. */
  view: SyncSnapshot;
  /** What effective access is worked out from: the host's state, or one built from the copy. */
  access: AccessState;
  basis: 'host' | 'copy';
  lifecycle: ProjectLifecycle;
  ext: LifecycleExt;
  /** The policy came from the project (a recorded `project.retention.set`), or is the default. */
  retentionFrom: 'project' | 'defaults';
  headSeq: number | null;
  host: HostSession | null;
  replica: ReplicaSession | null;
}

export class ReadRefusal extends Error {
  readonly code: 'not-open' | 'not-allowed' | 'not-found';
  constructor(code: ReadRefusal['code'], message: string) { super(message); this.code = code; }
}

/** An access state built from a copy: roles and listings only (member grants and the policy are the host's). */
function accessFromCopy(view: SyncSnapshot): AccessState {
  const members = dict<AccessState['members'][string]>();
  for (const m of view.members) members[m.personId] = { personId: m.personId, role: m.role, label: m.label, status: m.status, grants: [], joinedSeq: 0, accessRevision: 0, accessFingerprint: '' };
  const scopes = dict<AccessState['scopes'][string]>();
  for (const s of view.scopes) scopes[s.id] = structuredClone(s);
  const grants = dict<AccessState['grants'][string]>();
  for (const g of view.grants) grants[g.id] = { ...structuredClone(g), givenSeq: 0 } as AccessState['grants'][string];
  const devices = dict<AccessState['devices'][string]>();
  for (const m of view.members) for (const d of m.devices) devices[d] = { deviceId: d, personId: m.personId, delegationSeq: 0, notAfter: null, label: null, firstSeq: 0, lastSeq: 0 };
  return { members, scopes, grants, agents: dict(), devices, revocations: dict(), policy: { ...DEFAULT_POLICY } };
}

/** The lifecycle record a copy's events show, from the snapshot's own lifecycle forward. */
function extFromItems(items: readonly LogEvent[], start: ProjectLifecycle): { lifecycle: ProjectLifecycle; ext: LifecycleExt; retentionKnown: boolean } {
  let lifecycle = start, retentionKnown = false;
  const ext: LifecycleExt = { ...EMPTY_LIFECYCLE_EXT };
  for (const e of items) {
    const p = (e.payload ?? {}) as Record<string, any>;
    if (e.type === 'project.archive') { lifecycle = 'archived'; ext.archived = { by: p.by, seq: 0, note: p.note ?? '' }; }
    else if (e.type === 'project.restore') { lifecycle = 'active'; ext.archived = null; }
    else if (e.type === 'project.delete') { lifecycle = 'deleted'; ext.deleted = { by: p.by, seq: 0, retainDays: p.retainDays, exportTaken: p.exportTaken, note: p.note ?? '' }; }
    else if (e.type === 'member.leave' && p.outcome) lifecycle = p.outcome === 'archive' ? 'archived' : 'deleted';
    else if (e.type === 'hosting.notice') ext.hosting = { state: p.state, seq: 0, note: p.note ?? '' };
    else if (e.type === 'project.retention.set') { ext.retention = p.policy as RetentionPolicy; retentionKnown = true; }
  }
  return { lifecycle, ext, retentionKnown };
}

/** The events of a replica's copy since its snapshot, in order. */
export const copyEvents = (replica: ReplicaSession): LogEvent[] =>
  replica.copyItems.flatMap((i) => (i.k === 'event' ? [i.event as unknown as LogEvent] : []));

/** One open project as this device's person may see it. */
export function readProject(p: { role: 'host' | 'replica'; personId: PersonId; deviceId: DeviceId; host: HostSession | null; replica: ReplicaSession | null }): ProjectRead {
  if (p.role === 'host' && p.host) {
    const state = p.host.state as ProjectState;
    const snap = projectSnapshot(state, p.personId);
    if (!snap) throw new ReadRefusal('not-allowed', 'You are no longer a member of this project; this device still hosts it for the others.');
    const ext = lifecycleExt(state);
    return {
      role: 'host', me: p.personId, device: p.deviceId, view: toWireSnapshot(snap), access: state, basis: 'host', lifecycle: state.lifecycle, ext: { ...ext },
      retentionFrom: ext.retention ? 'project' : 'defaults', headSeq: state.head.seq, host: p.host, replica: null,
    };
  }
  const copy = p.replica?.copy;
  if (!p.replica || !copy) throw new ReadRefusal('not-open', 'This device has no copy of the project yet.');
  const view = structuredClone(copy) as SyncSnapshot;
  const derived = extFromItems(copyEvents(p.replica), view.lifecycle);
  return {
    role: 'replica', me: p.personId, device: p.deviceId, view, access: accessFromCopy(view), basis: 'copy', lifecycle: derived.lifecycle, ext: derived.ext,
    retentionFrom: derived.retentionKnown ? 'project' : 'defaults', headSeq: null, host: null, replica: p.replica,
  };
}

export const retentionOf = (r: ProjectRead): RetentionPolicy => r.ext.retention ?? DEFAULT_RETENTION;

const capsList = (caps: Set<Capability>): Capability[] => CAPABILITIES.filter((c) => caps.has(c));

/** The administration view, without the parts the engine adds (connection, storage, backups). */
export function adminCore(r: ProjectRead, now: number): Omit<AdminView, 'connection' | 'storage' | 'backups'> {
  const connections = new Map<string, 'connected' | 'away' | 'disconnected'>();
  const status = r.host ? r.host.status() : r.replica!.status();
  for (const m of status.members) for (const d of m.devices) connections.set(d.deviceId, d.connection);
  const grants = r.view.grants.filter((g) => !g.revoked && !g.usedBy && (g.expiresAt === null || g.expiresAt > now));
  return {
    project: {
      projectId: r.view.projectId, name: r.view.name, lifecycle: r.lifecycle, role: r.role, hostDeviceId: r.view.authority.hostDeviceId, epoch: r.view.authority.epoch,
      headSeq: r.headSeq, hosting: r.ext.hosting?.state ?? 'available', hostingNote: r.ext.hosting?.note ?? '',
    },
    members: r.view.members.map((m) => ({
      personId: m.personId, label: m.label, role: m.role, status: m.status,
      capabilities: m.status === 'active' ? capsList(memberCapabilities(r.access, m.personId)) : [], capabilitiesFrom: r.basis === 'host' ? 'host' as const : 'role' as const,
      devices: m.devices.slice(0, 32).map((d) => ({ deviceId: d, connection: d === r.device ? 'connected' as const : connections.get(d) ?? 'disconnected' as const, thisDevice: d === r.device })),
    })),
    owners: r.view.members.filter((m) => m.status === 'active' && m.role === 'owner').map((m) => m.personId).sort(),
    transfer: r.view.transfer ? { from: r.view.transfer.from, to: r.view.transfer.to } : null,
    agents: r.view.agents.filter((a) => !a.withdrawn).slice(0, 1024).map((a) => ({ ref: { ...a.ref }, label: a.label, runtime: a.runtime })),
    grants: grants.slice(0, 256).map((g) => ({
      grantId: g.id, deviceId: g.deviceId, grantedBy: g.grantedBy, grantee: g.grantee.kind === 'person' ? { kind: 'person' as const, personId: g.grantee.personId } : { kind: 'members' as const },
      agents: g.agents === 'all' ? 'all' as const : [...g.agents], actions: [...g.actions], scopes: [...g.scopes], duration: g.duration.kind, expiresAt: g.expiresAt,
    })),
    grantsMore: grants.length > 256,
    retention: { policy: retentionOf(r), from: r.retentionFrom },
    activeRuns: { available: false, count: 0, note: 'Shared runs are listed in the project\'s Agents tab, each with the device it runs on.' },
    standby: { available: false, note: 'Standby replicas are set up in Move hosting, beside this view.' },
  };
}

/** "Who can access this?" for a scope or a resource this person may see; one they may not is answered as absent. */
export function whoCanAccess(r: ProjectRead, target: { scopeId?: string; resourceId?: string }, now: number): AccessView {
  const resource = target.resourceId ? r.view.resources.find((x) => x.id === target.resourceId) ?? null : null;
  if (target.resourceId && !resource) throw new ReadRefusal('not-found', 'There is no such resource you can see.');
  const scopeId = (resource?.scopeId ?? target.scopeId ?? PROJECT_SCOPE) as ScopeId;
  const scope = r.view.scopes.find((s) => s.id === scopeId);
  if (!scope || !holdsScope(r.access, r.me, scopeId)) throw new ReadRefusal('not-found', 'There is no such scope you hold.');
  const people = r.view.members.filter((m) => m.status === 'active' && holdsScope(r.access, m.personId, scopeId)).map((m) => ({
    personId: m.personId, label: m.label, role: m.role,
    why: m.role === 'owner' ? 'owner' as const : scope.restricted ? 'listed' as const : 'member' as const,
    capabilities: capsList(scopeCapabilities(r.access, m.personId, scopeId)),
  }));
  const devices = r.view.grants
    .filter((g) => !g.revoked && !g.usedBy && (g.expiresAt === null || g.expiresAt > now) && g.scopes.includes(scopeId))
    .slice(0, 256)
    .map((g) => ({ deviceId: g.deviceId, grantedBy: g.grantedBy, actions: [...g.actions], forWhom: g.grantee.kind === 'person' ? g.grantee.personId : 'members' as const }));
  return {
    scope: { scopeId, label: scope.label, restricted: scope.restricted },
    resource: resource ? { resourceId: resource.id, kind: resource.kind, name: resource.name } : null,
    people, devices, basis: r.basis,
  };
}

/** The history this person may see, a page at a time: on the host by log sequence, on a member by place in its copy. */
export function auditPage(r: ProjectRead, registry: CommandRegistry, after: number, limit: number) {
  type Entry = { seq: number; type: string; actor: { personId: PersonId; deviceId: DeviceId; agent: string | null }; target: { type: string; id: string }; issuedAt: number; redacted: boolean };
  const entry = (seq: number, e: LogEvent, redacted: boolean): Entry => ({
    seq, type: e.type.slice(0, 80), actor: { personId: e.actor.personId, deviceId: e.actor.deviceId, agent: e.actor.agent ? `${e.actor.agent.deviceId}:${e.actor.agent.localAgentId}`.slice(0, 100) : null },
    target: { type: e.target.type.slice(0, 80), id: e.target.id.slice(0, 240) }, issuedAt: e.issuedAt, redacted,
  });
  const out: Entry[] = [];
  if (r.host) {
    let from = after;
    // projected a batch at a time until a page fills: events this person may not have leave a gap, never a hint
    while (out.length < limit) {
      const batch = r.host.log.events(from, 500);
      if (!batch.length) break;
      for (const p of projectEvents(r.host.state, r.me, batch, registry)) if (p.kind === 'event' && out.length < limit) out.push(entry(p.event.seq, p.event, p.redacted));
      from = batch.at(-1)!.seq;
      if (batch.length < 500) break;
    }
  } else {
    const items = r.replica!.copyItems;
    for (let i = after; i < items.length && out.length < limit; i++) {
      const item = items[i]!;
      if (item.k === 'event') out.push(entry(i + 1, item.event as unknown as LogEvent, item.redacted));
    }
  }
  return { entries: out, next: out.length === limit ? out.at(-1)!.seq : null };
}

const OWNERSHIP_TYPES = ['project.create', 'ownership.offer', 'ownership.accept', 'ownership.cancel'] as const;

/** Who owned the project and how it changed hands: separate from hosting (the authority) and from execution grants. */
export function ownershipHistory(r: ProjectRead, store: ProjectStore) {
  const events = r.host
    ? readEventsOfTypes(store.database, OWNERSHIP_TYPES, 0, 512)
    : copyEvents(r.replica!).filter((e) => (OWNERSHIP_TYPES as readonly string[]).includes(e.type)).slice(-512);
  const history = events.map((e) => {
    const p = (e.payload ?? {}) as { from?: PersonId; to?: PersonId };
    return {
      seq: (e as { seq?: number }).seq ?? 0, type: e.type as (typeof OWNERSHIP_TYPES)[number],
      from: e.type === 'project.create' ? null : p.from ?? null, to: e.type === 'project.create' ? e.actor.personId : p.to ?? null,
      by: e.actor.personId, issuedAt: e.issuedAt,
    };
  });
  return {
    owners: r.view.members.filter((m) => m.status === 'active' && m.role === 'owner').map((m) => m.personId).sort(),
    transfer: r.view.transfer ? { from: r.view.transfer.from, to: r.view.transfer.to } : null,
    hostDeviceId: r.view.authority.hostDeviceId, history, historyFrom: r.host ? 'log' as const : 'copy' as const,
  };
}
