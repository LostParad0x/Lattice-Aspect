import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { readLatticeSchemaMarker } from './data-schema.js';
import { LatticeDb } from './lattice-db.js';
import { LatticeClientError, LatticeDbClient } from './lattice-client.js';

const tempDirs: string[] = [];
const openClients: LatticeDbClient[] = [];

function makeTmpDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lattice-worker-test-'));
  tempDirs.push(dir);
  return dir;
}

function trackClient(client: LatticeDbClient): LatticeDbClient {
  openClients.push(client);
  return client;
}

afterEach(async () => {
  while (openClients.length > 0) {
    try { await openClients.pop()!.close(); } catch {}
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
});

describe('LatticeDbClient + lattice-worker (A1 off-event-loop single writer)', () => {
  it('keeps the main Node event loop unblocked (<100ms timer lag) during a simulated 600ms worker FlushFileBuffers stall', async () => {
    const dir = makeTmpDir();
    const client = trackClient(await LatticeDbClient.open(dir, { allowTestSlowOp: true }));

    const gapsMs: number[] = [];
    let lastTick = performance.now();
    const timer = setInterval(() => {
      const now = performance.now();
      gapsMs.push(now - lastTick);
      lastTick = now;
    }, 10);

    try {
      const slept = await client.debugSleepMs(600);
      expect(slept.sleptMs).toBe(600);
    } finally {
      clearInterval(timer);
    }

    const maxGapMs = Math.max(...gapsMs);
    expect(gapsMs.length).toBeGreaterThanOrEqual(30);
    expect(maxGapMs).toBeLessThan(100);

    await client.close();
  });

  it('rejects debugSleepMs unless allowTestSlowOp=true, enforces bounded maxQueueDepth (QUEUE_FULL), retains timed-out slots with outcomeUnknown, and records latencies', async () => {
    const dir = makeTmpDir();
    const lockedClient = trackClient(await LatticeDbClient.open(dir));
    await expect(lockedClient.debugSleepMs(50)).rejects.toMatchObject({ code: 'FORBIDDEN' });
    await lockedClient.close();

    const client = trackClient(await LatticeDbClient.open(dir, { maxQueueDepth: 2, allowTestSlowOp: true }));
    const slow1 = client.debugSleepMs(200);
    const queued2 = client.health();

    // Queue depth is now 2 === maxQueueDepth; 3rd concurrent request fails fast with QUEUE_FULL
    await expect(client.health()).rejects.toMatchObject({ code: 'QUEUE_FULL' });

    const [res1, res2] = await Promise.all([slow1, queued2]);
    expect(res1.sleptMs).toBe(200);
    expect(res2.ok).toBe(true);
    expect(res2.metrics.queueWaitMs.maxMs).toBeGreaterThan(50);
    expect(client.getMetrics().queueWaitMs.maxMs).toBeGreaterThan(50);

    // Per-command timeout check with maxQueueDepth=1: slot remains counted & outcomeUnknown=true until worker replies
    await client.close();
    const tightClient = trackClient(await LatticeDbClient.open(dir, { maxQueueDepth: 1, allowTestSlowOp: true }));
    const slowTimed = tightClient.debugSleepMs(260, { timeoutMs: 40 });
    let timedErr: unknown;
    try {
      await slowTimed;
    } catch (err) {
      timedErr = err;
    }
    expect(timedErr).toBeInstanceOf(LatticeClientError);
    expect((timedErr as LatticeClientError).code).toBe('TIMEOUT');
    expect((timedErr as LatticeClientError).outcomeUnknown).toBe(true);
    expect((timedErr as LatticeClientError).message).toMatch(/outcome is unknown/i);

    // Slot is retained in pending while the worker is still sleeping, so a new request gets QUEUE_FULL
    expect(tightClient.queueDepth).toBe(1);
    expect(tightClient.inFlightTimedOutCount).toBe(1);
    await expect(tightClient.health()).rejects.toMatchObject({ code: 'QUEUE_FULL' });

    // Wait deterministically for the worker sleep to finish and release the timed-out slot.
    await vi.waitFor(() => {
      expect(tightClient.queueDepth).toBe(0);
      expect(tightClient.inFlightTimedOutCount).toBe(0);
    }, { timeout: 2_000 });

    const postHealth = await tightClient.health();
    expect(postHealth.ok).toBe(true);
    const metrics = tightClient.getMetrics();
    expect(metrics.timedOutOps).toBe(1);
    expect(metrics.completedOps).toBeGreaterThanOrEqual(2);
    expect(metrics.queueWaitMs.count).toBeGreaterThanOrEqual(2);
    expect(metrics.opDurationMs.maxMs).toBeGreaterThanOrEqual(200);
    await tightClient.close();
  });

  it('enforces unified A1+A5 OS writer lock across concurrent clients and simultaneous mixed Worker vs LatticeDb.open races', async () => {
    const dir = makeTmpDir();
    const client1 = trackClient(await LatticeDbClient.open(dir));

    let secondErr: unknown;
    try {
      await LatticeDbClient.open(dir);
    } catch (err) {
      secondErr = err;
    }
    expect(secondErr).toBeInstanceOf(LatticeClientError);
    expect((secondErr as LatticeClientError).code).toBe('WRITER_LOCKED');

    await client1.close();

    // Deterministic mixed-acquisition interleavings (Aura A5 / A9):
    // 1. Direct LatticeDb.open acquires first -> Worker LatticeDbClient.open MUST fail with WRITER_LOCKED.
    const directFirstDir = path.join(dir, 'mixed-direct-first');
    const directHeld = LatticeDb.open(directFirstDir);
    try {
      await expect(LatticeDbClient.open(directFirstDir)).rejects.toMatchObject({ code: 'WRITER_LOCKED' });
    } finally {
      directHeld.close();
    }
    const workerAfterDirect = trackClient(await LatticeDbClient.open(directFirstDir));
    expect((await workerAfterDirect.health()).isOpen).toBe(true);
    await workerAfterDirect.close();

    // 2. Worker LatticeDbClient.open acquires first -> Direct LatticeDb.open MUST fail with WRITER_LOCKED.
    const workerFirstDir = path.join(dir, 'mixed-worker-first');
    const workerHeld = trackClient(await LatticeDbClient.open(workerFirstDir));
    try {
      let directErr: unknown;
      try {
        LatticeDb.open(workerFirstDir);
      } catch (err) {
        directErr = err;
      }
      expect(directErr).toMatchObject({ code: 'WRITER_LOCKED' });
    } finally {
      await workerHeld.close();
    }
    const directAfterWorker = LatticeDb.open(workerFirstDir);
    directAfterWorker.close();

    // 3. Simultaneous concurrent arrival: strictly one wins and the loser receives WRITER_LOCKED.
    const concurrentDir = path.join(dir, 'mixed-concurrent');
    const [workerOutcome, syncOutcome] = await Promise.allSettled([
      LatticeDbClient.open(concurrentDir),
      Promise.resolve().then(() => LatticeDb.open(concurrentDir)),
    ]);
    const winners = (workerOutcome.status === 'fulfilled' ? 1 : 0) + (syncOutcome.status === 'fulfilled' ? 1 : 0);
    expect(winners).toBe(1);
    if (workerOutcome.status === 'fulfilled') {
      expect(syncOutcome.status).toBe('rejected');
      expect((syncOutcome as PromiseRejectedResult).reason).toMatchObject({ code: 'WRITER_LOCKED' });
      await workerOutcome.value.close();
    } else {
      expect(syncOutcome.status).toBe('fulfilled');
      expect((workerOutcome as PromiseRejectedResult).reason).toMatchObject({ code: 'WRITER_LOCKED' });
      (syncOutcome as PromiseFulfilledResult<LatticeDb>).value.close();
    }

    const client3 = trackClient(await LatticeDbClient.open(dir));
    expect((await client3.health()).isOpen).toBe(true);
    await client3.close();
  });

  it('executes full async AgentRegistry, Outbox (including reconcileOnStartup callback), downgrade marker, and ShadowImport/DualRead round-trips', async () => {
    const dir = makeTmpDir();
    const ts = '2026-12-02T15:20:00.000Z';

    // Seed minimal legacy state.json for shadowImport + dualRead round-trip
    const orchDir = path.join(dir, 'orchestration');
    fs.mkdirSync(orchDir, { recursive: true });
    fs.writeFileSync(
      path.join(orchDir, 'state.json'),
      JSON.stringify({
        managed: {
          sessions: [
            {
              id: 'legacy-1',
              provider: 'codex',
              title: 'Legacy Session',
              cwd: 'C:\\work\\legacy-repo',
              execution: 'finished',
              config: { model: 'gpt-5', policy: 'workspace', trustRuntime: true },
              createdAt: ts,
              updatedAt: ts,
            },
          ],
        },
      }),
      'utf8',
    );

    const client = trackClient(await LatticeDbClient.open(dir));

    // 1. PersistentAgent + 2 concurrent isolated sessions + endSession -> releaseCustody
    const agent = await client.createAgent({
      handle: 'alpha',
      displayName: 'Alpha',
      hue: 210,
      persona: 'Worker specialist',
      roleDefaults: { role: 'edit', policy: 'workspace', network: 'off' },
      trustTier: 'standard',
      preferredProvider: 'claude',
    });
    expect(agent.id.startsWith('agent_')).toBe(true);

    const s1 = await client.createSession({
      agentId: agent.id,
      cwd: 'C:\\work\\wt-1',
      provider: 'claude',
      providerSessionId: 'prov-c-1',
      access: 'write',
      custodyState: 'owned',
      state: 'running',
    });
    const s2 = await client.createSession({
      agentId: agent.id,
      cwd: 'C:\\work\\wt-2',
      provider: 'codex',
      providerSessionId: 'prov-x-1',
      access: 'write',
      custodyState: 'owned',
      state: 'running',
    });
    expect(s1.id).not.toBe(s2.id);

    const ended = await client.endSession(s1.id, 'stopped');
    expect(ended.custodyState).toBe('cleanup_pending');

    const released = await client.releaseCustody(s1.id, {
      sessionId: s1.id,
      fencingEpoch: s1.fencingEpoch,
      source: 'verified_exit',
      verifiedBy: 'worker-test',
      confirmedAt: ts,
    });
    expect(released.custodyState).toBe('released');

    // 2. TransactionalOutbox enqueue / claim / submit / reconcileOnStartup (real replay + result persistence) + forceRecovery refusal
    const t0 = 1_764_688_000_000;
    const enq = await client.enqueueOutbox({
      operationId: 'op-worker-1',
      orderingScope: 'conv:worker',
      fencingEpoch: 1,
      kind: 'provider_submit',
      requiresConservativeReconciliation: true,
      payloadJson: '{"text":"run"}',
      nowMs: t0,
    });
    expect(enq.inserted).toBe(true);

    const claimed = await client.claimNextOutbox({ leaseOwner: 'worker-main', leaseMs: 5000, nowMs: t0 + 10 });
    expect(claimed?.state).toBe('submitting');
    await client.markOutboxSubmitted('op-worker-1', { leaseOwner: 'worker-main', expectedFencingEpoch: 1, nowMs: t0 + 20 });

    // WP-1 Acceptance carryover #1: forceRecovery is forbidden on the worker surface
    await expect(
      client.markOutboxFailed('op-worker-1', 'forced', { expectedFencingEpoch: 1, forceRecovery: true } as unknown as { expectedFencingEpoch: number }),
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });

    const reconcileReport = await client.reconcileOutboxOnStartup(
      async (opId) =>
        opId === 'op-worker-1'
          ? {
              status: 'running',
              replayEvents: [
                { seq: 1, type: 'delta', text: 'chunk-1 with Bearer tok_secretToken1234567890' },
                { seq: 2, type: 'delta', text: 'chunk-2' },
              ],
            }
          : 'not_received',
      { nowMs: t0 + 10_000 },
    );
    expect(reconcileReport.adoptedAcknowledged).toBe(1);
    const ackedItem = await client.getOutboxOperation('op-worker-1');
    expect(ackedItem?.state).toBe('acknowledged');
    expect(ackedItem?.acknowledgedAt).toBeTruthy();

    // Aura WP-2 integration: replayed events are durably persisted in SQLite `execution_events` with secret redaction
    const persistedEvents = await client.listExecutionEvents('op-worker-1');
    expect(persistedEvents).toHaveLength(2);
    expect(persistedEvents[0]?.seq).toBe(1);
    expect(persistedEvents[0]?.eventType).toBe('delta');
    expect(persistedEvents[0]?.payloadJson).not.toContain('tok_secretToken1234567890');
    expect(persistedEvents[1]?.seq).toBe(2);

    // Aura WP-2 integration: completed result payload is atomically committed into SQLite `outbox_results`
    const completeReport = await client.reconcileOutboxOnStartup(
      async (opId) => (opId === 'op-worker-1' ? { status: 'completed', resultPayload: { answer: 'done-42', secret: 'sk-ant-api03-secretPayloadToken123456' } } : 'not_received'),
      { nowMs: t0 + 11_000 },
    );
    expect(completeReport.adoptedCompleted).toBe(1);
    expect((await client.getOutboxOperation('op-worker-1'))?.state).toBe('completed');
    const committedResult = await client.getOutboxResult('op-worker-1');
    expect(committedResult).toBeDefined();
    expect(committedResult?.fencingEpoch).toBe(1);
    expect(committedResult?.resultJson).toContain('done-42');
    expect(committedResult?.resultJson).not.toContain('sk-ant-api03-secretPayloadToken123456');

    // 3. Downgrade marker flip & latency telemetry verification
    const marker = await client.markSqliteOnlyFeature('worker_v1');
    expect(marker.ignoredByOlder).toBe(false);
    expect(readLatticeSchemaMarker(dir)?.ignoredByOlder).toBe(false);

    const health = await client.health();
    expect(health.metrics.transactionMs.count).toBeGreaterThanOrEqual(5);
    expect(health.metrics.queueWaitMs.count).toBeGreaterThanOrEqual(5);
    expect(client.getMetrics().transactionMs.count).toBeGreaterThanOrEqual(5);

    // 4. ShadowImport + DualRead
    const imported = await client.shadowImport();
    expect(imported.status).toBe('completed');
    expect(imported.importedSessions).toBe(1);

    const dual = await client.dualRead();
    expect(dual.legacyAuthoritative).toBe(true);
    expect(dual.sessions.some((s) => s.legacySessionId === 'legacy-1' && s.authority === 'legacy_json')).toBe(true);
    expect(dual.sessions.some((s) => s.id === s2.id && s.authority === 'sqlite_only')).toBe(true);

    await client.close();

    // 5. WP-1 Acceptance carryover #4 (A9 deterministic barrier): unexpected worker exit while a command is
    //    confirmed in flight inside the worker reports WORKER_EXITED with outcomeUnknown: true (zero timing luck).
    const crashClient = trackClient(await LatticeDbClient.open(dir));
    await crashClient.enqueueOutbox({
      operationId: 'op-crash-in-flight',
      orderingScope: 'conv:crash-in-flight',
      fencingEpoch: 1,
      kind: 'provider_submit',
      requiresConservativeReconciliation: true,
      payloadJson: '{"text":"hold"}',
      nowMs: t0 + 20_000,
    });
    await crashClient.claimNextOutbox({ leaseOwner: 'worker-crash', leaseMs: 100, nowMs: t0 + 20_010 });
    await crashClient.markOutboxSubmitted('op-crash-in-flight', { leaseOwner: 'worker-crash', expectedFencingEpoch: 1, nowMs: t0 + 20_020 });

    let workerEnteredCommand!: () => void;
    const workerEnteredP = new Promise<void>((r) => { workerEnteredCommand = r; });
    const inFlight = crashClient.reconcileOutboxOnStartup(
      async () => {
        workerEnteredCommand();
        return await new Promise<'not_received'>(() => { /* hold callback open while terminating worker */ });
      },
      { nowMs: t0 + 30_000 },
    );
    await workerEnteredP;
    expect(crashClient.queueDepth).toBe(1);
    await (crashClient as unknown as { worker: { terminate: () => Promise<number> } }).worker.terminate();
    let exitErr: unknown;
    try {
      await inFlight;
    } catch (err) {
      exitErr = err;
    }
    expect(exitErr).toBeInstanceOf(LatticeClientError);
    expect((exitErr as LatticeClientError).code).toBe('WORKER_EXITED');
    expect((exitErr as LatticeClientError).outcomeUnknown).toBe(true);
  });
});
