import { createHash } from 'node:crypto';
import type { DispatchRecord, DispatchState, DispatchView, HandoffOutcome } from '../../shared/orchestration.js';
import type { ManagedAction, CustodyRecord } from '../../shared/unified.js';

/**
 * The outbox state machine, kept pure so every transition is testable on its own. What it guarantees:
 *  - The intended action is recorded, with its approval binding, before anything is sent (pending-approval, approved).
 *  - "dispatching" is written before the side effect starts. If the service stops after that, the record is reopened as
 *    delivery-unknown on the next start: it may or may not have arrived, and it is never sent again automatically.
 *  - Acknowledged means the provider took the message (Claude Code confirmed the relay, codex queue handed it to the
 *    daemon, or Agentic OS's own turn started). Whether the receiving agent did the work is tracked separately (work).
 *  - An approval binds to this action, payload, target identity and permission state, and to this service start. A
 *    held record needs a fresh confirmation; nothing reuses an old one.
 * Shaped after Orgtree's operation receipts and mail custody (engine/backend/orgtree/opreceipts.py, mailruntime.py,
 * docs/mail-delivery-boundaries.md; see THIRD_PARTY_NOTICES.md): a key and a payload fingerprint deduplicate retries,
 * a lost acknowledgement is looked up rather than re-sent, and exactly-once across a provider boundary is not promised.
 */

export const TRANSITIONS: Record<DispatchState, readonly DispatchState[]> = {
  'pending-approval': ['approved', 'held', 'cancelled'],
  approved: ['dispatching', 'held', 'cancelled'],
  dispatching: ['acknowledged', 'failed', 'delivery-unknown', 'held', 'cancelled'],
  // reconciled from the target's transcript, or the owner’s own verdict; never by sending again
  'delivery-unknown': ['acknowledged', 'failed', 'cancelled', 'held'],
  // reviewed again (with a fresh binding) or dropped
  held: ['pending-approval', 'cancelled'],
  acknowledged: [],
  failed: [],
  cancelled: [],
};

export const APPROVAL_TTL_MS = 15 * 60 * 1000;

/** Positive pre-input evidence, never absence of a provider receipt. */
export function managedNonDelivery(action?: ManagedAction, custody?: CustodyRecord): 'held' | 'failed' | 'cancelled' | undefined {
  if (!action || !['held', 'failed', 'cancelled'].includes(action.delivery)) return;
  if (!action.generation || custody?.actionId === action.id && custody.generation === action.generation && !custody.submitted) return action.delivery as 'held' | 'failed' | 'cancelled';
}

export class TransitionError extends Error {
  readonly code = 'CONFLICT';
}

export function canTransition(from: DispatchState, to: DispatchState): boolean {
  return TRANSITIONS[from].includes(to);
}

/** Apply one transition to a record in place: checks it is allowed, bumps the revision and stamps the time. */
export function transition(rec: DispatchRecord, to: DispatchState, patch: Partial<DispatchRecord> = {}, now = new Date().toISOString()): DispatchRecord {
  if (!canTransition(rec.state, to)) throw new TransitionError(`An outbox entry that is ${rec.state} cannot become ${to}.`);
  Object.assign(rec, patch, { state: to, rev: rec.rev + 1, updatedAt: now });
  if (to !== 'held' && to !== 'failed' && to !== 'delivery-unknown' && patch.stateReason === undefined) delete rec.stateReason;
  return rec;
}

/** Change fields that are not the state (work observed, a receipt, the queue note), still bumping the revision. */
export function touch(rec: DispatchRecord, patch: Partial<DispatchRecord>, now = new Date().toISOString()): DispatchRecord {
  Object.assign(rec, patch, { rev: rec.rev + 1, updatedAt: now });
  return rec;
}

export function sha256(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

/** Stable JSON: object keys sorted, so the same values always hash the same. */
export function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  if (value && typeof value === 'object') {
    return `{${Object.keys(value as Record<string, unknown>)
      .filter((k) => (value as Record<string, unknown>)[k] !== undefined)
      .sort()
      .map((k) => `${JSON.stringify(k)}:${canonical((value as Record<string, unknown>)[k])}`)
      .join(',')}}`;
  }
  return JSON.stringify(value ?? null);
}

/**
 * What an approval is bound to. Any change (a different payload, target identity, permission state or repository state,
 * or a restart of the service) produces a different hash, so an approval can never be replayed onto something else.
 */
export function bindingHash(rec: Pick<DispatchRecord, 'id' | 'kind' | 'route' | 'target' | 'targetFingerprint' | 'payloadHash' | 'permissions' | 'refs'>, bootId: string): string {
  return sha256(canonical({ id: rec.id, kind: rec.kind, route: rec.route, target: rec.target.key, fingerprint: rec.targetFingerprint, payload: rec.payloadHash, permissions: rec.permissions, tree: rec.refs?.tree, evidenceRoot: rec.refs?.root, evidenceScope: rec.refs?.scope, boot: bootId }));
}

/** The handoff as the owner tracks it: offered → dispatched / awaiting response → response ready → resolved or blocked. */
export function outcomeOf(rec: DispatchRecord): HandoffOutcome {
  if (rec.resolution) return rec.resolution.state;
  switch (rec.state) {
    case 'pending-approval':
    case 'approved':
    case 'held':
    case 'dispatching':
      return 'offered';
    case 'cancelled':
      return 'cancelled';
    case 'failed':
      return 'blocked';
    default:
      if (rec.work.state === 'replied') return 'response-ready';
      if (rec.work.state === 'not-observed' && rec.state === 'acknowledged') return 'dispatched';
      return 'awaiting-response';
  }
}

/** What the browser sees: the record and its derived outcome. Server-side observation state stays here. */
export function toView(rec: DispatchRecord & { cursor?: unknown }): DispatchView {
  const { cursor: _cursor, ...rest } = rec;
  return { ...rest, outcome: outcomeOf(rec), canApprove: rec.state === 'pending-approval', canCancel: rec.state === 'pending-approval' || rec.state === 'approved' || rec.state === 'held' };
}
