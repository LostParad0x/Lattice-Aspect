import type { LogEvent, Refusal } from '../../../shared/collab/protocol.js';
import type { ProjectSnapshot } from '../../../shared/collab/records.js';
import { SNAPSHOT_FIELDS, SYNC_LIMITS, type SnapshotField, type SyncSnapshot, type UnplacedItem, type WireEvent, type WireItem, type WireOutcome } from '../../../shared/collab/sync.js';
import type { SubmitResult } from '../core/log.js';

/**
 * What leaves the host for one recipient, made from what the core's projection gives (server/collab/core/projection.ts).
 * Every byte sent to a member passes through one of these after the core has decided what that member may have; these
 * only take away what would tell the member how much else happened: the global sequence, the hash chain, the sequence a
 * record was made at and the log's head.
 */

/** An event without its sequence and its links to the events around it. */
export function toWireEvent(event: LogEvent): WireEvent {
  const { seq: _seq, prevHash: _prev, hash: _hash, ...rest } = event;
  return structuredClone(rest) as WireEvent;
}

/** A projected snapshot without the head sequence and without the sequence each record was made or closed at. */
export function toWireSnapshot(s: ProjectSnapshot): SyncSnapshot {
  return {
    projectId: s.projectId, name: s.name, lifecycle: s.lifecycle,
    authority: { incarnationId: s.authority.incarnationId, epoch: s.authority.epoch, hostDeviceId: s.authority.hostDeviceId },
    accessRevision: s.accessRevision,
    members: s.members.map((m) => ({ personId: m.personId, role: m.role, label: m.label, status: m.status, devices: [...m.devices] })),
    scopes: s.scopes.map((sc) => structuredClone(sc)),
    resources: s.resources.map((r) => ({ id: r.id, kind: r.kind, name: r.name, scopeId: r.scopeId })),
    invitations: s.invitations.map(({ createdSeq: _c, closedSeq: _d, ...rest }) => structuredClone(rest)),
    // a one-action grant's `usedSeq` is the sequence of the event that used it up; `usedBy` (that event's command key) is no sequence
    grants: s.grants.map(({ givenSeq: _g, usedSeq: _u, ...rest }) => structuredClone(rest)),
    agents: s.agents.map(({ offeredSeq: _o, ...rest }) => structuredClone(rest)),
    transfer: s.transfer ? { from: s.transfer.from, to: s.transfer.to } : null,
  };
}

/** A snapshot as stream items without positions: its beginning, its long fields in bounded parts, and its end with a cursor. */
export function snapshotItems(snapshot: SyncSnapshot, cursor: string): Array<UnplacedItem> {
  const items: Array<UnplacedItem> = [{
    k: 'snap-begin',
    base: { projectId: snapshot.projectId, name: snapshot.name, lifecycle: snapshot.lifecycle, authority: snapshot.authority, accessRevision: snapshot.accessRevision, transfer: snapshot.transfer },
  }];
  for (const field of SNAPSHOT_FIELDS) {
    const entries = snapshot[field] as unknown as Array<Record<string, unknown>>;
    for (let at = 0; at < entries.length; at += SYNC_LIMITS.snapshotPartEntries) {
      items.push({ k: 'snap-part', field, entries: entries.slice(at, at + SYNC_LIMITS.snapshotPartEntries) });
    }
  }
  items.push({ k: 'snap-end', cursor });
  return items;
}

/** Puts snapshot parts back together on the replica. */
export function assembleSnapshot(base: Extract<WireItem, { k: 'snap-begin' }>['base'], parts: Array<{ field: SnapshotField; entries: Array<Record<string, unknown>> }>): SyncSnapshot {
  const out: SyncSnapshot = { ...structuredClone(base), members: [], scopes: [], resources: [], invitations: [], grants: [], agents: [] };
  for (const p of parts) (out[p.field] as unknown as Array<Record<string, unknown>>).push(...structuredClone(p.entries));
  return out;
}

/**
 * A refusal as the wire carries it. `floor` (with `floor-too-low`) is the revocation floor the host knows for the
 * device's person: the holder of the person key needs it to re-issue a delegation above it.
 */
export const wireRefusal = (r: Refusal, extra: { retryAfterMs?: number } = {}): WireOutcome => ({
  status: 'refused', code: r.code, detail: r.detail, reconcile: r.reconcile, ...(r.floor !== undefined ? { floor: r.floor } : {}), ...extra,
});

/** The core's answer to a command as it crosses the wire: the outcome without the sequence the event was given. */
export function toWireOutcome(result: SubmitResult): WireOutcome {
  if (result.kind === 'refused') return wireRefusal(result.refusal);
  const o = result.outcome;
  if (o.status === 'accepted') return { status: 'accepted', commandKey: o.commandKey, target: { ...o.target }, revision: o.revision, duplicate: result.duplicate };
  return { status: 'rejected', commandKey: o.commandKey, code: o.code, detail: o.detail, duplicate: result.duplicate };
}
