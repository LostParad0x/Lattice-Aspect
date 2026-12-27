import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { LatticeDb } from './lattice-db.js';
import { OutboxError, TransactionalOutbox } from './outbox.js';

const tempDirs: string[] = [];
const openDbs: LatticeDb[] = [];

function setupOutbox(): { dir: string; db: LatticeDb; outbox: TransactionalOutbox } {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lattice-outbox-test-'));
  tempDirs.push(dir);
  const db = LatticeDb.open(dir);
  openDbs.push(db);
  return { dir, db, outbox: new TransactionalOutbox(db) };
}

function expectOutboxCode(fn: () => unknown, code: string): void {
  let caught: unknown;
  try {
    fn();
  } catch (err) {
    caught = err;
  }
  expect(caught).toBeInstanceOf(OutboxError);
  expect((caught as OutboxError).code).toBe(code);
}

afterEach(() => {
  while (openDbs.length > 0) {
    try { openDbs.pop()!.close(); } catch {}
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
});

describe('TransactionalOutbox', () => {
  it('enforces deterministic operationId idempotency vs CONFLICT and atomic enqueueInTx', () => {
    const { db, outbox } = setupOutbox();
    const now = 1_764_684_000_000;

    const first = outbox.enqueue({
      operationId: 'op-idemp-1',
      orderingScope: 'conv:1',
      fencingEpoch: 2,
      kind: 'provider_submit',
      requiresConservativeReconciliation: true,
      payloadJson: '{"text":"hello"}',
      nowMs: now,
    });
    expect(first.inserted).toBe(true);
    expect(first.item.state).toBe('reserved');

    const replay = outbox.enqueue({
      operationId: 'op-idemp-1',
      orderingScope: 'conv:1',
      fencingEpoch: 2,
      kind: 'provider_submit',
      requiresConservativeReconciliation: true,
      payloadJson: '{"text":"hello"}',
      nowMs: now + 500,
    });
    expect(replay.inserted).toBe(false);
    expect(replay.item).toEqual(first.item);

    expectOutboxCode(
      () => outbox.enqueue({
        operationId: 'op-idemp-1',
        orderingScope: 'conv:1',
        fencingEpoch: 2,
        kind: 'provider_submit',
        requiresConservativeReconciliation: true,
        payloadJson: '{"text":"different"}',
      }),
      'CONFLICT',
    );

    // Different fencingEpoch on existing operationId also throws CONFLICT (A3-b)
    expectOutboxCode(
      () => outbox.enqueue({
        operationId: 'op-idemp-1',
        orderingScope: 'conv:1',
        fencingEpoch: 3,
        kind: 'provider_submit',
        requiresConservativeReconciliation: true,
        payloadJson: '{"text":"hello"}',
      }),
      'CONFLICT',
    );

    // Crash Sequence 1: crash before 'reserved' commit rolls back atomically with domain write
    const ts = new Date(now).toISOString();
    expect(() => {
      db.transaction((raw) => {
        raw.prepare(`INSERT INTO conversations(id, kind, title, participant_agent_ids_json, open_floor, revision, stopped_through_seq, last_seq, created_at, updated_at)
          VALUES ('conv_atomic', 'room', 'Atomic', '[]', 1, 0, 0, 0, ?, ?)`).run(ts, ts);
        outbox.enqueueInTx(raw, {
          operationId: 'op-rolled-back',
          orderingScope: 'conv:atomic',
          kind: 'conversation_delivery',
          requiresConservativeReconciliation: false,
          payloadJson: '{"seq":1}',
          nowMs: now,
        });
        throw new Error('Crash before COMMIT');
      });
    }).toThrow('Crash before COMMIT');

    expect(outbox.getByOperationId('op-rolled-back')).toBeUndefined();
    const convCount = (db.rawDb.prepare("SELECT COUNT(*) AS n FROM conversations WHERE id = 'conv_atomic'").get() as { n: number }).n;
    expect(convCount).toBe(0);
  });

  it('enforces strict FIFO ordering within a scope even after backoff/revert while allowing other scopes to proceed', () => {
    const { outbox } = setupOutbox();
    const t0 = 1_764_684_000_000;

    outbox.enqueue({
      operationId: 'op-a1',
      orderingScope: 'scope:A',
      kind: 'provider_submit',
      requiresConservativeReconciliation: true,
      payloadJson: '{"step":1}',
      nowMs: t0,
    });
    outbox.enqueue({
      operationId: 'op-a2',
      orderingScope: 'scope:A',
      kind: 'provider_submit',
      requiresConservativeReconciliation: true,
      payloadJson: '{"step":2}',
      nowMs: t0 + 10,
    });
    outbox.enqueue({
      operationId: 'op-b1',
      orderingScope: 'scope:B',
      kind: 'conversation_delivery',
      requiresConservativeReconciliation: false,
      payloadJson: '{"step":1}',
      nowMs: t0 + 20,
    });

    // Claim oldest in scope:A -> op-a1
    const c1 = outbox.claimNext({ leaseOwner: 'worker-1', leaseMs: 5000, nowMs: t0 + 100 });
    expect(c1?.operationId).toBe('op-a1');

    // Revert op-a1 with future backoff next_attempt_at = t0 + 10_000 (younger op-a2 has next_attempt_at = t0 + 10!)
    outbox.scheduleRetry('op-a1', t0 + 10_000, {
      leaseOwner: 'worker-1',
      expectedFencingEpoch: 0,
      nowMs: t0 + 150,
      reason: 'Temporary backoff',
    });

    // Strict scope FIFO: younger op-a2 MUST NOT overtake older op-a1! Only scope:B op-b1 is claimable.
    const c2 = outbox.claimNext({ leaseOwner: 'worker-2', leaseMs: 5000, nowMs: t0 + 200 });
    expect(c2?.operationId).toBe('op-b1');
    expect(outbox.claimNext({ leaseOwner: 'worker-1', leaseMs: 5000, orderingScope: 'scope:A', nowMs: t0 + 250 })).toBeUndefined();
    outbox.markCompleted('op-b1', { leaseOwner: 'worker-2', expectedFencingEpoch: 0, nowMs: t0 + 300 });

    // Once op-a1's backoff expires at t0 + 10_000, op-a1 is claimed first (then op-a2 after op-a1 finishes)
    const c3 = outbox.claimNext({ leaseOwner: 'worker-1', leaseMs: 5000, nowMs: t0 + 10_000 });
    expect(c3?.operationId).toBe('op-a1');
    expect(outbox.claimNext({ leaseOwner: 'worker-1', leaseMs: 5000, orderingScope: 'scope:A', nowMs: t0 + 10_010 })).toBeUndefined();
    outbox.markCompleted('op-a1', { leaseOwner: 'worker-1', expectedFencingEpoch: 0, nowMs: t0 + 10_020 });

    const c4 = outbox.claimNext({ leaseOwner: 'worker-1', leaseMs: 5000, nowMs: t0 + 10_030 });
    expect(c4?.operationId).toBe('op-a2');
  });

  it('reconciles all 5 crash sequences atomically (stop/pause checks, event replay, result commit, and conservative acknowledged preservation)', async () => {
    const { db, outbox } = setupOutbox();
    const t0 = 1_764_684_000_000;

    // Crash Sequence 2: committed 'reserved' rows -> stopped scope cancelled, active scope stays reserved
    outbox.enqueue({
      operationId: 'op-seq2-stopped',
      orderingScope: 'conv:stopped',
      kind: 'provider_submit',
      requiresConservativeReconciliation: true,
      payloadJson: '{"seq":2}',
      nowMs: t0,
    });
    outbox.enqueue({
      operationId: 'op-seq2-active',
      orderingScope: 'conv:active',
      kind: 'provider_submit',
      requiresConservativeReconciliation: true,
      payloadJson: '{"seq":2}',
      nowMs: t0,
    });

    // Crash Sequence 3: crash during 'submitting'
    outbox.enqueue({
      operationId: 'op-seq3-not-recv',
      orderingScope: 'scope:3a',
      kind: 'provider_submit',
      requiresConservativeReconciliation: true,
      payloadJson: '{}',
      nowMs: t0,
    });
    outbox.claimNext({ leaseOwner: 'dead', leaseMs: 5000, orderingScope: 'scope:3a', nowMs: t0 + 10 });

    outbox.enqueue({
      operationId: 'op-seq3-cons-unreach',
      orderingScope: 'scope:3b',
      kind: 'provider_submit',
      requiresConservativeReconciliation: true,
      payloadJson: '{}',
      nowMs: t0,
    });
    outbox.claimNext({ leaseOwner: 'dead', leaseMs: 5000, orderingScope: 'scope:3b', nowMs: t0 + 10 });

    // Crash Sequence 4: crash after provider acceptance ('submitted') with missed stream replayEvents
    outbox.enqueue({
      operationId: 'op-seq4-submitted',
      orderingScope: 'scope:4',
      kind: 'provider_submit',
      requiresConservativeReconciliation: true,
      payloadJson: '{}',
      nowMs: t0,
    });
    outbox.claimNext({ leaseOwner: 'dead', leaseMs: 5000, orderingScope: 'scope:4', nowMs: t0 + 10 });
    outbox.markSubmitted('op-seq4-submitted', { leaseOwner: 'dead', expectedFencingEpoch: 0, nowMs: t0 + 20 });

    // Crash Sequence 5: row in 'acknowledged' state when provider completed -> commits recovered result + completed atomically
    outbox.enqueue({
      operationId: 'op-seq5-ack-completed',
      orderingScope: 'scope:5',
      kind: 'provider_submit',
      requiresConservativeReconciliation: true,
      payloadJson: '{}',
      nowMs: t0,
    });
    outbox.claimNext({ leaseOwner: 'dead', leaseMs: 5000, orderingScope: 'scope:5', nowMs: t0 + 10 });
    outbox.markAcknowledged('op-seq5-ack-completed', { leaseOwner: 'dead', expectedFencingEpoch: 0, nowMs: t0 + 20 });

    // Conservative preservation of 'acknowledged' even when requiresConservativeReconciliation === false
    outbox.enqueue({
      operationId: 'op-ack-noncons-unreach',
      orderingScope: 'scope:ack-nc',
      kind: 'mailbox_wake',
      requiresConservativeReconciliation: false,
      payloadJson: '{}',
      nowMs: t0,
    });
    outbox.claimNext({ leaseOwner: 'dead', leaseMs: 5000, orderingScope: 'scope:ack-nc', nowMs: t0 + 10 });
    outbox.markAcknowledged('op-ack-noncons-unreach', { leaseOwner: 'dead', expectedFencingEpoch: 0, nowMs: t0 + 20 });

    // First reconciliation pass (after 5s leases expired, nowMs = t0 + 6000): inject failure in onCommitCompletedResult
    await expect(outbox.reconcileOnStartup(
      async (opId) => {
        if (opId === 'op-seq3-not-recv') return 'not_received';
        if (opId === 'op-seq3-cons-unreach') return 'unreachable';
        if (opId === 'op-seq4-submitted') return { status: 'running', replayEvents: [{ seq: 11, text: 'delta-1' }, { seq: 12, text: 'delta-2' }] };
        if (opId === 'op-seq5-ack-completed') return { status: 'completed', resultPayload: { answer: 'ok-42' } };
        if (opId === 'op-ack-noncons-unreach') return 'unknown';
        throw new Error(`Unexpected op ${opId}`);
      },
      {
        nowMs: t0 + 6000,
        isScopeStopped: (scope) => scope === 'conv:stopped',
        isPaused: () => true,
        onReplayEvents: (raw, item, events) => {
          raw.prepare('INSERT OR REPLACE INTO metadata(key, value) VALUES (?, ?)').run(`replay:${item.operationId}`, JSON.stringify(events));
        },
        onCommitCompletedResult: () => {
          throw new Error('Simulated crash during result commit');
        },
      },
    )).rejects.toThrow('Simulated crash during result commit');

    // Sequence 2 stopped scope cancelled, active scope stays reserved; Sequence 5 stayed 'acknowledged' on rollback
    expect(outbox.getByOperationId('op-seq2-stopped')?.state).toBe('cancelled');
    expect(outbox.getByOperationId('op-seq2-active')?.state).toBe('reserved');
    expect(outbox.getByOperationId('op-seq5-ack-completed')?.state).toBe('acknowledged');

    // Second reconciliation pass succeeds cleanly
    const report = await outbox.reconcileOnStartup(
      async (opId) => {
        if (opId === 'op-seq3-not-recv') return 'not_received';
        if (opId === 'op-seq3-cons-unreach') return 'unreachable';
        if (opId === 'op-seq4-submitted') return { status: 'running', replayEvents: [{ seq: 11, text: 'delta-1' }, { seq: 12, text: 'delta-2' }] };
        if (opId === 'op-seq5-ack-completed') return { status: 'completed', resultPayload: { answer: 'ok-42' } };
        if (opId === 'op-ack-noncons-unreach') return 'unknown';
        throw new Error(`Unexpected op ${opId}`);
      },
      {
        nowMs: t0 + 7000,
        isScopeStopped: (scope) => scope === 'conv:stopped',
        isPaused: () => true,
        onReplayEvents: (raw, item, events) => {
          raw.prepare('INSERT OR REPLACE INTO metadata(key, value) VALUES (?, ?)').run(`replay:${item.operationId}`, JSON.stringify(events));
        },
        onCommitCompletedResult: (raw, item, resultPayload) => {
          raw.prepare('INSERT OR REPLACE INTO metadata(key, value) VALUES (?, ?)').run(`result:${item.operationId}`, JSON.stringify(resultPayload));
        },
      },
    );

    expect(report.paused).toBe(true);
    expect(outbox.getByOperationId('op-seq3-not-recv')?.state).toBe('reserved');
    expect(outbox.getByOperationId('op-seq3-cons-unreach')?.state).toBe('uncertain');
    expect(outbox.getByOperationId('op-seq4-submitted')?.state).toBe('acknowledged');
    expect(outbox.getByOperationId('op-seq4-submitted')?.acknowledgedAt).toBeTruthy();
    expect(outbox.getByOperationId('op-seq5-ack-completed')?.state).toBe('completed');
    // Even non-conservative 'acknowledged' NEVER reverted to 'reserved' -> escalated to 'uncertain'
    expect(outbox.getByOperationId('op-ack-noncons-unreach')?.state).toBe('uncertain');
    expect(outbox.getByOperationId('op-ack-noncons-unreach')?.acknowledgedAt).toBeTruthy();

    const replayMeta = db.rawDb.prepare("SELECT value FROM metadata WHERE key = 'replay:op-seq4-submitted'").get() as { value: string };
    expect(JSON.parse(replayMeta.value)).toEqual([{ seq: 11, text: 'delta-1' }, { seq: 12, text: 'delta-2' }]);
    const resultMeta = db.rawDb.prepare("SELECT value FROM metadata WHERE key = 'result:op-seq5-ack-completed'").get() as { value: string };
    expect(JSON.parse(resultMeta.value)).toEqual({ answer: 'ok-42' });
  });

  it('enforces mandatory leaseOwner, lease_until expiry (LEASE_EXPIRED), fencingEpoch (STALE_EPOCH), secret redaction, and cancelScope', () => {
    const { outbox } = setupOutbox();
    const t0 = 1_764_684_000_000;

    outbox.enqueue({
      operationId: 'op-lease',
      orderingScope: 'scope:lease',
      fencingEpoch: 3,
      kind: 'provider_submit',
      requiresConservativeReconciliation: true,
      payloadJson: '{}',
      nowMs: t0,
    });
    outbox.claimNext({ leaseOwner: 'worker-A', leaseMs: 1000, orderingScope: 'scope:lease', nowMs: t0 });

    // Missing expectedFencingEpoch (without forceRecovery) throws INVALID_INPUT (A3-b)
    expectOutboxCode(
      () => outbox.markSubmitted('op-lease', { leaseOwner: 'worker-A', nowMs: t0 + 100 } as unknown as { expectedFencingEpoch: number }),
      'INVALID_INPUT',
    );

    // Missing or mismatched leaseOwner on leased row throws LEASE_MISMATCH
    expectOutboxCode(() => outbox.markSubmitted('op-lease', { expectedFencingEpoch: 3, nowMs: t0 + 100 }), 'LEASE_MISMATCH');
    expectOutboxCode(() => outbox.markSubmitted('op-lease', { leaseOwner: 'worker-B', expectedFencingEpoch: 3, nowMs: t0 + 100 }), 'LEASE_MISMATCH');

    // Stale fencingEpoch throws STALE_EPOCH
    expectOutboxCode(
      () => outbox.markSubmitted('op-lease', { leaseOwner: 'worker-A', expectedFencingEpoch: 2, nowMs: t0 + 100 }),
      'STALE_EPOCH',
    );

    // Expired lease throws LEASE_EXPIRED unless forceRecovery: true
    expectOutboxCode(
      () => outbox.markSubmitted('op-lease', { leaseOwner: 'worker-A', expectedFencingEpoch: 3, nowMs: t0 + 1500 }),
      'LEASE_EXPIRED',
    );

    // Before expiry with valid leaseOwner + epoch succeeds
    const sub = outbox.markSubmitted('op-lease', { leaseOwner: 'worker-A', expectedFencingEpoch: 3, nowMs: t0 + 500 });
    expect(sub.state).toBe('submitted');

    // Reclaim expired lease after expiry
    expect(outbox.reclaimExpiredLeases(t0 + 1500)).toEqual([]); // 'submitted' is not 'submitting'
    const failed = outbox.markFailed('op-lease', 'HTTP 401 Bearer secret-token-1234567890abcdef and sk-ant-abcdefghijklmnopqrstuvwx', {
      forceRecovery: true,
      nowMs: t0 + 1600,
    });
    expect(failed.state).toBe('failed');
    expect(failed.error).not.toContain('secret-token-1234567890abcdef');
    expect(failed.error).not.toContain('sk-ant-abcdefghijklmnopqrstuvwx');
    expect(failed.error).toContain('[redacted');

    expectOutboxCode(() => outbox.markCompleted('op-lease', { expectedFencingEpoch: 3 }), 'INVALID_TRANSITION');

    // Atomic cancelScope preserves completed & other scopes
    outbox.enqueue({
      operationId: 'op-cs-done',
      orderingScope: 'scope:cancel',
      kind: 'conversation_delivery',
      requiresConservativeReconciliation: false,
      payloadJson: '{"n":1}',
      nowMs: t0,
    });
    outbox.claimNext({ leaseOwner: 'w1', leaseMs: 1000, orderingScope: 'scope:cancel', nowMs: t0 });
    outbox.markCompleted('op-cs-done', { leaseOwner: 'w1', expectedFencingEpoch: 0, nowMs: t0 + 10 });

    outbox.enqueue({
      operationId: 'op-cs-r1',
      orderingScope: 'scope:cancel',
      kind: 'conversation_delivery',
      requiresConservativeReconciliation: false,
      payloadJson: '{"n":2}',
      nowMs: t0 + 20,
    });
    outbox.enqueue({
      operationId: 'op-other-r1',
      orderingScope: 'scope:other',
      kind: 'conversation_delivery',
      requiresConservativeReconciliation: false,
      payloadJson: '{"n":1}',
      nowMs: t0 + 30,
    });

    const cancelRes = outbox.cancelScope('scope:cancel', 'Stop with Bearer supersecrettokenvalue123456', t0 + 40);
    expect(cancelRes).toEqual({ cancelledCount: 1, cancelledOperationIds: ['op-cs-r1'] });
    expect(outbox.getByOperationId('op-cs-done')?.state).toBe('completed');
    expect(outbox.getByOperationId('op-cs-r1')?.state).toBe('cancelled');
    expect(outbox.getByOperationId('op-cs-r1')?.error).not.toContain('supersecrettokenvalue123456');
    expect(outbox.getByOperationId('op-other-r1')?.state).toBe('reserved');
  });

  it('enforces CAS reconciliation, skips unexpired leases, blocks completed without payload/committer, and preserves acknowledgment history (A3-a/c/d)', async () => {
    const { outbox } = setupOutbox();
    const t0 = 1_764_685_000_000;

    // 1. A3-a: Unexpired leased 'submitted' row is skipped; concurrent mutation during async probe causes CAS discard
    outbox.enqueue({
      operationId: 'op-cas-live',
      orderingScope: 'scope:cas',
      fencingEpoch: 1,
      kind: 'provider_submit',
      requiresConservativeReconciliation: true,
      payloadJson: '{}',
      nowMs: t0,
    });
    outbox.claimNext({ leaseOwner: 'live-worker', leaseMs: 10_000, orderingScope: 'scope:cas', nowMs: t0 });
    outbox.markSubmitted('op-cas-live', { leaseOwner: 'live-worker', expectedFencingEpoch: 1, nowMs: t0 + 100 });

    const skippedReport = await outbox.reconcileOnStartup(
      async () => {
        throw new Error('Must NOT probe an unexpired leased submitted row');
      },
      { nowMs: t0 + 2000 },
    );
    expect(skippedReport.reconciled).toEqual([]);
    expect(outbox.getByOperationId('op-cas-live')?.state).toBe('submitted');

    // Once lease expires, start reconcile, mutate the row mid-probe, and verify stale 'not_received' probe is discarded by CAS
    const casReport = await outbox.reconcileOnStartup(
      async () => {
        outbox.markAcknowledged('op-cas-live', { forceRecovery: true, nowMs: t0 + 12_500 });
        return 'not_received';
      },
      { nowMs: t0 + 12_000 },
    );
    expect(casReport.reconciled).toEqual([]);
    expect(outbox.getByOperationId('op-cas-live')?.state).toBe('acknowledged');

    // 2. A3-c: Completed without resultPayload OR without onCommitCompletedResult stays 'uncertain'
    outbox.enqueue({
      operationId: 'op-comp-nocommit',
      orderingScope: 'scope:comp1',
      fencingEpoch: 1,
      kind: 'provider_submit',
      requiresConservativeReconciliation: true,
      payloadJson: '{}',
      nowMs: t0,
    });
    outbox.claimNext({ leaseOwner: 'dead-1', leaseMs: 100, orderingScope: 'scope:comp1', nowMs: t0 });
    outbox.markSubmitted('op-comp-nocommit', { leaseOwner: 'dead-1', expectedFencingEpoch: 1, nowMs: t0 + 10 });

    outbox.enqueue({
      operationId: 'op-comp-nopayload',
      orderingScope: 'scope:comp2',
      fencingEpoch: 1,
      kind: 'provider_submit',
      requiresConservativeReconciliation: true,
      payloadJson: '{}',
      nowMs: t0,
    });
    outbox.claimNext({ leaseOwner: 'dead-2', leaseMs: 100, orderingScope: 'scope:comp2', nowMs: t0 });
    outbox.markAcknowledged('op-comp-nopayload', { leaseOwner: 'dead-2', expectedFencingEpoch: 1, nowMs: t0 + 10 });

    const rNoCommitter = await outbox.reconcileOnStartup(
      async (opId) => (opId === 'op-comp-nocommit' ? { status: 'completed', resultPayload: { ok: 1 } } : 'running'),
      { nowMs: t0 + 20_000 },
    );
    expect(rNoCommitter.adoptedCompleted).toBe(0);
    expect(outbox.getByOperationId('op-comp-nocommit')?.state).toBe('uncertain');
    expect(rNoCommitter.manualResolutionRequired.some((i) => i.operationId === 'op-comp-nocommit')).toBe(true);

    const rNoPayload = await outbox.reconcileOnStartup(
      async (opId) => (opId === 'op-comp-nopayload' ? { status: 'completed' } : 'unreachable'),
      {
        nowMs: t0 + 21_000,
        onCommitCompletedResult: () => {},
      },
    );
    expect(rNoPayload.adoptedCompleted).toBe(0);
    expect(outbox.getByOperationId('op-comp-nopayload')?.state).toBe('uncertain');
    expect(outbox.getByOperationId('op-comp-nopayload')?.acknowledgedAt).toBeTruthy();

    // 3. A3-d: Acknowledged history blocks uncertain -> reserved both via scheduleRetry (even with proof) AND via reconcileOnStartup('not_received')
    expectOutboxCode(
      () =>
        outbox.scheduleRetry('op-comp-nopayload', t0 + 30_000, {
          expectedFencingEpoch: 1,
          nowMs: t0 + 22_000,
          retryProof: {
            hostStatus: 'not_received',
            verifiedBy: 'verifier',
            verifiedAt: new Date(t0 + 22_000).toISOString(),
          },
        }),
      'INVALID_TRANSITION',
    );

    const stillUncertainReport = await outbox.reconcileOnStartup(
      async (opId) => (opId === 'op-comp-nopayload' ? 'not_received' : 'unreachable'),
      { nowMs: t0 + 23_000 },
    );
    expect(stillUncertainReport.revertedToReserved).toBe(0);
    expect(outbox.getByOperationId('op-comp-nopayload')?.state).toBe('uncertain');

    // Never-acknowledged uncertain row refuses scheduleRetry without retryProof, and accepts valid not_received proof
    outbox.enqueue({
      operationId: 'op-never-ack',
      orderingScope: 'scope:neverack',
      fencingEpoch: 2,
      kind: 'provider_submit',
      requiresConservativeReconciliation: true,
      payloadJson: '{}',
      nowMs: t0,
    });
    outbox.claimNext({ leaseOwner: 'dead-3', leaseMs: 100, orderingScope: 'scope:neverack', nowMs: t0 });
    outbox.markUncertain('op-never-ack', 'timeout before host ack', { leaseOwner: 'dead-3', expectedFencingEpoch: 2, nowMs: t0 + 50 });

    expectOutboxCode(
      () => outbox.scheduleRetry('op-never-ack', t0 + 25_000, { expectedFencingEpoch: 2, nowMs: t0 + 24_000 }),
      'INVALID_TRANSITION',
    );
    const retried = outbox.scheduleRetry('op-never-ack', t0 + 25_000, {
      expectedFencingEpoch: 2,
      nowMs: t0 + 24_000,
      retryProof: {
        hostStatus: 'not_received',
        verifiedBy: 'reconciler',
        verifiedAt: new Date(t0 + 24_000).toISOString(),
        evidence: 'checked host op registry',
      },
    });
    expect(retried.state).toBe('reserved');
    expect(retried.acknowledgedAt).toBeUndefined();
  });
});
