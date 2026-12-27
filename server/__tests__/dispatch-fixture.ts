import type { DispatchRecord, DispatchState } from '../../shared/orchestration.js';

/** A minimal outbox record in a given state, for store and state-machine tests. */
export function record(id: string, state: DispatchState = 'pending-approval', extra: Partial<DispatchRecord> = {}): DispatchRecord {
  const at = '2026-10-04T12:00:00.000Z';
  return {
    id,
    idempotencyKey: `key_${id}`,
    kind: 'handoff',
    correlationId: `cor_${id}`,
    origin: 'agent-assisted',
    source: { kind: 'session', label: 'Source', key: 'claude:aaaaaaaa-0000-4000-8000-000000000001', provider: 'claude' },
    target: { key: 'claude:bbbbbbbb-0000-4000-8000-000000000002', provider: 'claude', sessionId: 'bbbbbbbb-0000-4000-8000-000000000002', title: 'Target' },
    route: 'relay',
    text: 'Please review',
    payloadHash: 'p'.repeat(64),
    targetFingerprint: 'f'.repeat(32),
    permissions: "the conversation's own permission mode (bypass)",
    writeCapable: true,
    state,
    approval: { bindingHash: 'b'.repeat(64), requestedAt: at, expiresAt: '2026-10-04T12:15:00.000Z', bootId: 'boot_x' },
    attempts: [],
    receipts: [],
    work: { state: 'not-observed' },
    rev: 1,
    eventRev: 1,
    createdAt: at,
    updatedAt: at,
    ...extra,
  };
}
