import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ComputeAllocationProvider } from '../../shared/native-architecture-contracts.js';
import { LatticeDb } from '../db/lattice-db.js';
import {
  ComputeAllocationManager,
  FixtureComputeProvider,
} from './index.js';

function sha256Of(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

async function previewAndProvision(
  mgr: ComputeAllocationManager,
  req: Parameters<ComputeAllocationManager['provisionAllocation']>[0],
  options?: Parameters<ComputeAllocationManager['provisionAllocation']>[1],
) {
  const { ownerApprovalId: _a, approvalProposalToken: _t, ...previewReq } = req;
  const preview = await mgr.previewLease(previewReq);
  return mgr.provisionAllocation(
    {
      ...req,
      approvalProposalToken: preview.approvalProposalToken,
    },
    options,
  );
}

describe('Batch C Candidate 1 r2 — BC-3 (Provision/Stop Race & Handle Custody) & BC-4 (Cancel, Independent TTL, Durable Metering, Quit Custody)', () => {
  let tmpDir: string;
  let db: LatticeDb;
  let nowMs: number;
  let provider: FixtureComputeProvider;
  let manager: ComputeAllocationManager;

  beforeEach(async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lattice-bc34-'));
    nowMs = Date.parse('2026-12-09T06:00:00.000Z');
    db = LatticeDb.open(tmpDir, { now: () => new Date(nowMs) });
    provider = new FixtureComputeProvider({
      driverId: 'fixture-local',
      usdPerHour: 1.2,
      maxTtlSeconds: 3600,
      now: () => new Date(nowMs),
    });
    manager = new ComputeAllocationManager(db, {
      now: () => new Date(nowMs),
      verifyOwnerApproval: (approvalId) => approvalId === 'apr_owner_valid',
      vaultPath: path.join(tmpDir, 'owner-vault'),
      dataDir: path.join(tmpDir, 'app-data'),
      budgetMeterIntervalMs: 250,
      jobCancelTimeoutMs: 200,
      providerLookupTimeoutMs: 500,
    });
    await manager.registerProvider(provider);
  });

  afterEach(() => {
    manager?.dispose();
    vi.useRealTimers();
    vi.restoreAllMocks();
    if (db) {
      try { db.close(); } catch { /* already closed */ }
    }
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('BC-3a: late provision() + concurrent Stop unconditionally persists externalInstanceRef, never emits ready, and destroys instance cleanly (0 active leaks)', async () => {
    let releaseProvision!: () => void;
    let enteredProvision!: () => void;
    const enteredPromise = new Promise<void>((r) => { enteredProvision = r; });
    const provisionGate = new Promise<void>((r) => { releaseProvision = r; });

    provider.setFaults({
      onProvision: async () => {
        enteredProvision();
        await provisionGate;
      },
    });

    const allocId = 'alloc_bc3_stop_race';
    const preview = await manager.previewLease({
      driverId: 'fixture-local',
      ttlSeconds: 300,
      budgetCapUsd: 1.0,
    });

    const provisionPromise = manager.provisionAllocation(
      {
        driverId: 'fixture-local',
        ownerApprovalId: 'apr_owner_valid',
        ttlSeconds: 300,
        budgetCapUsd: 1.0,
        approvalProposalToken: preview.approvalProposalToken,
      },
      { allocationId: allocId },
    );
    const provisionSettled = provisionPromise.then(
      () => ({ ok: true as const }),
      (err: unknown) => ({ ok: false as const, err }),
    );

    await enteredPromise;
    expect(manager.getAllocation(allocId)?.state).toBe('provisioning');

    // Concurrent Stop fires BEFORE provider.provision() returns externalInstanceRef!
    const stopRes = await manager.stopAllocation(allocId, 'Owner clicked Stop mid-provision');
    // Must NEVER falsely report 'cleaned' while provision() is still in flight!
    expect(stopRes.state).toBe('cleanup_uncertain');

    // Repeated Stop while still uncertain & in-flight still never fakes 'cleaned'
    const repeatedStop = await manager.stopAllocation(allocId, 'Second Stop click');
    expect(repeatedStop.state).toBe('cleanup_uncertain');

    // Now provider.provision() finishes and returns a real externalInstanceRef!
    releaseProvision();
    const provOutcome = await provisionSettled;
    await manager.flushPendingTeardowns();

    expect(provOutcome.ok).toBe(false);
    expect((provOutcome as { ok: false; err: { code?: string } }).err.code).toBe('INVALID_STATE');

    const finalRecord = manager.getAllocation(allocId)!;
    // Handle was unconditionally persisted (never lost!) and immediately torn down cleanly!
    expect(finalRecord.externalInstanceRef).toMatch(/^fixture-inst-1-alloc_bc3_stop_race$/);
    expect(finalRecord.state).toBe('cleaned');
    expect(provider.getActiveInstanceCount()).toBe(0);
    expect(provider.listInstances()).toHaveLength(1);
    expect(provider.listInstances()[0]!.state).toBe('destroyed');

    // NEVER emitted 'ready' and outbox provision op was NOT marked completed as ready!
    const events = manager.getEvents(allocId);
    expect(events.some((e) => e.toState === 'ready')).toBe(false);
    const provOutbox = db.rawDb
      .prepare("SELECT state FROM outbox WHERE ordering_scope = ? AND payload_json LIKE '%\"action\":\"provision\"%'")
      .get(`compute:${allocId}`) as { state: string } | undefined;
    expect(provOutbox?.state).toBe('uncertain');
    expect(manager.getActiveTimerCount()).toBe(0);
  });

  it('BC-3b: late provision() + concurrent Stop + destroy fault retains cleanup_uncertain WITH recoverable externalInstanceRef until retryUncertainCleanup confirms destroy', async () => {
    let releaseProvision!: () => void;
    let enteredProvision!: () => void;
    const enteredPromise = new Promise<void>((r) => { enteredProvision = r; });
    const provisionGate = new Promise<void>((r) => { releaseProvision = r; });

    provider.setFaults({
      onProvision: async () => {
        enteredProvision();
        await provisionGate;
      },
      failDestroyUncertain: 'outcome',
    });

    const allocId = 'alloc_bc3_retry_recover';
    const preview = await manager.previewLease({
      driverId: 'fixture-local',
      ttlSeconds: 300,
      budgetCapUsd: 1.0,
    });

    const provSettled = manager
      .provisionAllocation(
        {
          driverId: 'fixture-local',
          ownerApprovalId: 'apr_owner_valid',
          ttlSeconds: 300,
          budgetCapUsd: 1.0,
          approvalProposalToken: preview.approvalProposalToken,
        },
        { allocationId: allocId },
      )
      .then(() => ({ ok: true as const }), (err: unknown) => ({ ok: false as const, err }));

    await enteredPromise;
    await manager.stopAllocation(allocId, 'Stop during provision');
    releaseProvision();
    await provSettled;
    await manager.flushPendingTeardowns();

    // Destroy failed -> stays cleanup_uncertain WITH recoverable externalInstanceRef!
    const stuck = manager.getAllocation(allocId)!;
    expect(stuck.state).toBe('cleanup_uncertain');
    expect(stuck.externalInstanceRef).toBe(`fixture-inst-1-${allocId}`);
    expect(provider.getActiveInstanceCount()).toBe(1);

    // Clear destroy fault -> retryUncertainCleanup destroys the persisted handle cleanly!
    provider.resetFaults();
    const cleaned = await manager.retryUncertainCleanup(allocId);
    expect(cleaned.state).toBe('cleaned');
    expect(provider.getActiveInstanceCount()).toBe(0);
    expect(provider.listInstances()).toHaveLength(1);
  });

  it('BC-3c: settlement failure and dispose() mid-provision still destroy created externalInstanceRef (0 active leaks)', async () => {
    // 1. Settlement failure AFTER provider.provision() returns externalInstanceRef
    const origTx = db.transaction.bind(db);
    let failNextTx = false;
    vi.spyOn(db, 'transaction').mockImplementation((fn) => {
      if (failNextTx) {
        failNextTx = false;
        throw new Error('Injected SQLite settlement failure');
      }
      return origTx(fn);
    });

    provider.setFaults({
      onProvision: () => {
        // Trigger fault on the DB settlement transaction right after provider.provision() returns
        failNextTx = true;
      },
    });

    const p1 = await manager.previewLease({ driverId: 'fixture-local', ttlSeconds: 300, budgetCapUsd: 1.0 });
    await expect(
      manager.provisionAllocation(
        {
          driverId: 'fixture-local',
          ownerApprovalId: 'apr_owner_valid',
          ttlSeconds: 300,
          budgetCapUsd: 1.0,
          approvalProposalToken: p1.approvalProposalToken,
        },
        { allocationId: 'alloc_bc3_settle_fail' },
      ),
    ).rejects.toMatchObject({ code: 'PROVISION_FAILED' });

    await manager.flushPendingTeardowns();
    expect(provider.getActiveInstanceCount()).toBe(0);
    expect(manager.getAllocation('alloc_bc3_settle_fail')?.externalInstanceRef).toMatch(/alloc_bc3_settle_fail/);
    vi.restoreAllMocks();

    // 2. dispose() + DB close mid-provision -> direct provider destroy still leaves 0 active leaks!
    let releaseProv2!: () => void;
    let enteredProv2!: () => void;
    const entered2 = new Promise<void>((r) => { enteredProv2 = r; });
    const gate2 = new Promise<void>((r) => { releaseProv2 = r; });
    provider.resetFaults();
    provider.setFaults({
      onProvision: async () => {
        enteredProv2();
        await gate2;
      },
    });

    const p2 = await manager.previewLease({ driverId: 'fixture-local', ttlSeconds: 300, budgetCapUsd: 1.0 });
    const prov2Settled = manager
      .provisionAllocation(
        {
          driverId: 'fixture-local',
          ownerApprovalId: 'apr_owner_valid',
          ttlSeconds: 300,
          budgetCapUsd: 1.0,
          approvalProposalToken: p2.approvalProposalToken,
        },
        { allocationId: 'alloc_bc3_dispose_race' },
      )
      .then(() => ({ ok: true as const }), (err: unknown) => ({ ok: false as const, err }));

    await entered2;
    manager.dispose();
    db.close();
    releaseProv2();
    const out2 = await prov2Settled;
    await manager.flushPendingTeardowns();

    expect(out2.ok).toBe(false);
    expect(provider.getActiveInstanceCount()).toBe(0);
  });

  it('BC-3d: expiry mid-provision destroys external instance immediately and findAllocationById recovers orphaned handles across restart without duplicates', async () => {
    vi.useFakeTimers();
    let releaseProv!: () => void;
    let enteredProv!: () => void;
    const entered = new Promise<void>((r) => { enteredProv = r; });
    const gate = new Promise<void>((r) => { releaseProv = r; });

    provider.setFaults({
      onProvision: async () => {
        enteredProv();
        await gate;
      },
    });

    const p1 = await manager.previewLease({ driverId: 'fixture-local', ttlSeconds: 5, budgetCapUsd: 1.0 });
    const provSettled = manager
      .provisionAllocation(
        {
          driverId: 'fixture-local',
          ownerApprovalId: 'apr_owner_valid',
          ttlSeconds: 5,
          budgetCapUsd: 1.0,
          approvalProposalToken: p1.approvalProposalToken,
        },
        { allocationId: 'alloc_bc3_exp_mid_prov' },
      )
      .then(() => ({ ok: true as const }), (err: unknown) => ({ ok: false as const, err }));

    await entered;
    // Advance clock & timers past 5s TTL while provider.provision() is still in flight
    nowMs += 6_000;
    await vi.advanceTimersByTimeAsync(6_000);
    await manager.flushPendingTeardowns();

    releaseProv();
    const res = await provSettled;
    await manager.flushPendingTeardowns();

    expect(res.ok).toBe(false);
    expect((res as { ok: false; err: { code?: string } }).err.code).toBe('ALLOCATION_EXPIRED');
    expect(provider.getActiveInstanceCount()).toBe(0);
    expect(manager.getAllocation('alloc_bc3_exp_mid_prov')?.state).toBe('cleaned');

    // Now test findAllocationById recovery after crash mid-provision (DB has state='provisioning', external_instance_ref=NULL,
    // while provider already created the instance) + idempotent provision (0 duplicates).
    vi.useRealTimers();
    provider.resetFaults();
    const alloc2 = await previewAndProvision(
      manager,
      { driverId: 'fixture-local', ownerApprovalId: 'apr_owner_valid', ttlSeconds: 300, budgetCapUsd: 1.0 },
      { allocationId: 'alloc_bc3_orphan_lookup' },
    );
    // Idempotent provider.provision with same allocationId returns same ref (0 duplicates!)
    const idemp = await provider.provision(alloc2.id, {
      driverId: 'fixture-local',
      ownerApprovalId: 'apr_owner_valid',
      ttlSeconds: 300,
      budgetCapUsd: 1.0,
    });
    expect(idemp.externalInstanceRef).toBe(alloc2.externalInstanceRef);
    expect(provider.listInstances().filter((i) => i.allocationId === alloc2.id)).toHaveLength(1);

    // Simulate crash losing external_instance_ref in SQLite
    db.rawDb
      .prepare("UPDATE compute_allocations SET state = 'provisioning', external_instance_ref = NULL WHERE id = ?")
      .run(alloc2.id);

    const report = await manager.reconcileOnStartup(new Date(nowMs), { retryInterruptedCleanup: true });
    expect(report.interruptedMarkedUncertainIds).toContain(alloc2.id);
    expect(report.interruptedCleanedIds).toContain(alloc2.id);
    expect(manager.getAllocation(alloc2.id)?.state).toBe('cleaned');
    expect(manager.getAllocation(alloc2.id)?.externalInstanceRef).toBe(alloc2.externalInstanceRef);
    expect(provider.getActiveInstanceCount()).toBe(0);
  });

  it('BC-4a: job timeout ACTUALLY invokes provider.cancelJob() and aborts underlying job; cancel failure escalates to destroyAllocation', async () => {
    vi.useFakeTimers();

    const alloc = await previewAndProvision(manager, {
      driverId: 'fixture-local',
      ownerApprovalId: 'apr_owner_valid',
      ttlSeconds: 300,
      budgetCapUsd: 2.0,
    });

    let signalAbortedObserved = false;
    provider.setFaults({
      onJobExecution: async (_ref, _bundle, signal) => {
        await new Promise<void>((resolve) => {
          signal.addEventListener('abort', () => {
            signalAbortedObserved = true;
            resolve();
          }, { once: true });
        });
      },
    });

    const cancelSpy = vi.spyOn(provider, 'cancelJob');
    const timedOutJob = manager
      .submitJob(alloc.id, {
        operationId: 'op_bc4_timeout_cancel',
        command: 'python',
        args: ['runaway.py'],
        files: [],
        timeoutSeconds: 2,
      })
      .then(() => ({ ok: true as const }), (err: unknown) => ({ ok: false as const, err }));

    await vi.advanceTimersByTimeAsync(2_100);
    const outcome = await timedOutJob;

    expect(outcome.ok).toBe(false);
    expect((outcome as { ok: false; err: { code?: string } }).err.code).toBe('JOB_FAILED');
    expect(cancelSpy).toHaveBeenCalledWith(alloc.externalInstanceRef, 'op_bc4_timeout_cancel', expect.stringMatching(/timed out/i));
    expect(signalAbortedObserved).toBe(true);
    expect(provider.getActiveJobCount()).toBe(0);
    expect(provider.wasOperationCancelled('op_bc4_timeout_cancel')).toBe(true);
    // Allocation returned cleanly to 'ready' (NOT wedged in 'running'!)
    expect(manager.getAllocation(alloc.id)?.state).toBe('ready');

    // Now inject cancelJob failure -> timeout MUST escalate to destroyAllocation (NEVER leave 'running'!)
    provider.setFaults({
      failCancelJob: 'return_false',
      onJobExecution: async () => new Promise<void>(() => {
        // Hanging job
      }),
    });

    const escalatedJob = manager
      .submitJob(alloc.id, {
        operationId: 'op_bc4_cancel_escalate',
        command: 'python',
        args: ['stuck.py'],
        files: [],
        timeoutSeconds: 2,
      })
      .then(() => ({ ok: true as const }), (err: unknown) => ({ ok: false as const, err }));

    await vi.advanceTimersByTimeAsync(2_100);
    const escOutcome = await escalatedJob;
    await manager.flushPendingTeardowns();

    expect(escOutcome.ok).toBe(false);
    expect(manager.getAllocation(alloc.id)?.state).toBe('cleaned');
    expect(provider.getActiveInstanceCount()).toBe(0);
  });

  it('BC-4b: late job completion after Stop/destroy cannot corrupt terminal state or mark outbox completed', async () => {
    // Custom provider whose submitJob ignores AbortSignal and resolves AFTER Stop already destroyed the allocation
    let finishLateJob!: () => void;
    let enteredJob!: () => void;
    const entered = new Promise<void>((r) => { enteredJob = r; });
    const lateGate = new Promise<void>((r) => { finishLateJob = r; });

    const lateProvider: ComputeAllocationProvider = {
      discoverCapabilities: () => ({
        driverId: 'fixture-late-job',
        displayName: 'Late Job Fixture',
        isStandIn: true,
        providerKind: 'fixture',
        billingBasis: 'standin_fixture',
        supportsSuspend: false,
        supportsDeterministicDestroy: true,
        supportsHeadlessColabAuth: false,
        maxTtlSeconds: 600,
      }),
      estimateCostAndAvailability: () => ({
        driverId: 'fixture-late-job',
        estimatedUsdPerHour: 0.5,
        estimatedTotalUsd: 0.05,
        available: true,
      }),
      provision: async (id) => ({ externalInstanceRef: `late-ref-${id}` }),
      submitJob: async () => {
        enteredJob();
        await lateGate;
        return { exitCode: 0, summary: 'late return after stop' };
      },
      cancelJob: async () => ({ cancelled: true }),
      collectArtifacts: async () => [],
      destroy: async () => ({ outcome: 'destroyed' }),
    };

    await manager.registerProvider(lateProvider);
    const alloc = await previewAndProvision(manager, {
      driverId: 'fixture-late-job',
      ownerApprovalId: 'apr_owner_valid',
      ttlSeconds: 300,
      budgetCapUsd: 1.0,
    });

    const jobSettled = manager
      .submitJob(alloc.id, {
        operationId: 'op_bc4_late_return',
        command: 'node',
        args: ['job.js'],
        files: [{ relativePath: 'job.js', sha256: sha256Of('1'), sizeBytes: 1 }],
        timeoutSeconds: 60,
      })
      .then(() => ({ ok: true as const }), (err: unknown) => ({ ok: false as const, err }));

    await entered;
    const stopped = await manager.stopAllocation(alloc.id, 'Stopped while job running');
    expect(stopped.state).toBe('cleaned');

    // Now the late job resolves!
    finishLateJob();
    const jobRes = await jobSettled;

    expect(jobRes.ok).toBe(false);
    expect(manager.getAllocation(alloc.id)?.state).toBe('cleaned');
    const outboxRow = db.rawDb
      .prepare('SELECT state FROM outbox WHERE operation_id = ?')
      .get('op_bc4_late_return') as { state: string } | undefined;
    expect(outboxRow?.state).toBe('uncertain');
  });

  it('BC-4c: independent TTL timer still fires despite metering/DB faults, and durable high-water metering survives restart (0 new DB DDL)', async () => {
    vi.useFakeTimers();

    const alloc = await previewAndProvision(manager, {
      driverId: 'fixture-local',
      ownerApprovalId: 'apr_owner_valid',
      ttlSeconds: 10,
      budgetCapUsd: 1.0,
    });

    expect(manager.getActiveExpiryTimerCount()).toBe(1);
    expect(manager.getActiveMeterTimerCount()).toBe(1);

    // Inject provider metering fault AND transient DB error during metering polls!
    provider.setFaults({ failMeterUsage: 'Simulated meter endpoint 503' });
    const meterSnap = await manager.meterAllocation(alloc.id);
    expect(meterSnap.meterUncertain).toBe(true);

    // Advance periodic meter ticks while meterUsage fails -> expiryTimer MUST remain armed!
    await vi.advanceTimersByTimeAsync(1_000);
    expect(manager.getActiveExpiryTimerCount()).toBe(1);

    // Also test a throwing meterAllocation inside checkLiveLimits -> expiryTimer STILL remains armed!
    const meterSpy = vi.spyOn(manager, 'meterAllocation').mockRejectedValueOnce(new Error('Transient SQLITE_BUSY'));
    await vi.advanceTimersByTimeAsync(300);
    expect(meterSpy).toHaveBeenCalled();
    expect(manager.getActiveExpiryTimerCount()).toBe(1);
    meterSpy.mockRestore();

    // Now advance past 10s TTL -> independent expiryTimer STILL fires and tears down cleanly!
    nowMs += 10_500;
    await vi.advanceTimersByTimeAsync(10_000);
    await manager.flushPendingTeardowns();

    expect(manager.getAllocation(alloc.id)?.state).toBe('cleaned');
    expect(provider.getActiveInstanceCount()).toBe(0);
    expect(manager.getActiveTimerCount()).toBe(0);

    // Durable high-water budget continuity across manager restart (persisted in compute_allocation_events.metadata_json)
    vi.useRealTimers();
    provider.resetFaults();
    const alloc2 = await previewAndProvision(manager, {
      driverId: 'fixture-local',
      ownerApprovalId: 'apr_owner_valid',
      ttlSeconds: 600,
      budgetCapUsd: 0.5,
    });

    // Meter $0.35 spend, then drop provider's reported spend to $0.05 and restart ComputeAllocationManager
    provider.setFaults({ overrideMeteredUsd: 0.35 });
    const beforeRestart = await manager.meterAllocation(alloc2.id);
    expect(beforeRestart.accruedUsd).toBe(0.35);
    expect(beforeRestart.highWaterUsd).toBe(0.35);

    manager.dispose();
    provider.setFaults({ overrideMeteredUsd: 0.05 });

    const restartedMgr = new ComputeAllocationManager(db, {
      now: () => new Date(nowMs),
      verifyOwnerApproval: (approvalId) => approvalId === 'apr_owner_valid',
      budgetMeterIntervalMs: 0,
    });
    await restartedMgr.registerProvider(provider);
    await restartedMgr.reconcileOnStartup(new Date(nowMs));

    const afterRestart = await restartedMgr.meterAllocation(alloc2.id);
    // High-water mark was durably rehydrated from compute_allocation_events (NEVER reset to 0.05!)
    expect(afterRestart.highWaterUsd).toBe(0.35);
    expect(afterRestart.accruedUsd).toBeGreaterThanOrEqual(0.35);
    restartedMgr.dispose();
  });

  it('BC-4d: shutdown({ timeoutMs }) blocks new admissions, cancels active jobs, destroys owned allocations, and marks unconfirmed teardowns cleanup_uncertain cleanly', async () => {
    // 1. Clean bounded shutdown with active allocation + running job
    const allocClean = await previewAndProvision(manager, {
      driverId: 'fixture-local',
      ownerApprovalId: 'apr_owner_valid',
      ttlSeconds: 300,
      budgetCapUsd: 1.0,
    });

    let jobStarted!: () => void;
    const jobStartedPromise = new Promise<void>((r) => { jobStarted = r; });
    provider.setFaults({
      onJobExecution: async (_ref, _bundle, signal) => {
        jobStarted();
        await new Promise<void>((resolve) => {
          signal.addEventListener('abort', () => resolve(), { once: true });
        });
      },
    });

    const jobSettled = manager
      .submitJob(allocClean.id, {
        operationId: 'op_bc4_shutdown_job',
        command: 'python',
        args: ['train.py'],
        files: [],
        timeoutSeconds: 120,
      })
      .then(() => ({ ok: true as const }), (err: unknown) => ({ ok: false as const, err }));

    await jobStartedPromise;

    const report = await manager.shutdown({ timeoutMs: 2_000, reason: 'App quitting cleanly' });
    await jobSettled;

    expect(report.timedOut).toBe(false);
    expect(report.cleanedIds).toContain(allocClean.id);
    expect(report.cancelledJobOperationIds).toContain('op_bc4_shutdown_job');
    expect(provider.getActiveInstanceCount()).toBe(0);
    expect(provider.getActiveJobCount()).toBe(0);
    expect(manager.getActiveTimerCount()).toBe(0);

    // New admissions are refused immediately once shutting down / disposed
    await expect(
      manager.provisionAllocation({
        driverId: 'fixture-local',
        ownerApprovalId: 'apr_owner_valid',
        ttlSeconds: 60,
        budgetCapUsd: 1.0,
      }),
    ).rejects.toMatchObject({ code: 'PROVIDER_UNAVAILABLE' });

    // 2. Shutdown with a hanging destroy() hits bounded timeout and persists 'cleanup_uncertain' (never fakes 'cleaned')
    const hangingProvider: ComputeAllocationProvider = {
      discoverCapabilities: () => ({
        driverId: 'fixture-hang-destroy',
        displayName: 'Hanging Destroy Provider',
        isStandIn: true,
        providerKind: 'fixture',
        billingBasis: 'standin_fixture',
        supportsProviderSideHardTtl: true,
        supportsSuspend: false,
        supportsDeterministicDestroy: true,
        supportsHeadlessColabAuth: false,
        maxTtlSeconds: 600,
      }),
      estimateCostAndAvailability: () => ({
        driverId: 'fixture-hang-destroy',
        estimatedUsdPerHour: 0.5,
        estimatedTotalUsd: 0.05,
        available: true,
      }),
      provision: async (id) => ({ externalInstanceRef: `hang-ref-${id}` }),
      submitJob: async () => ({ exitCode: 0, summary: 'ok' }),
      collectArtifacts: async () => [],
      destroy: async () => new Promise<never>(() => {
        // Intentionally never resolves to prove bounded shutdown persists cleanup_uncertain!
      }),
    };

    const mgr2 = new ComputeAllocationManager(db, {
      now: () => new Date(nowMs),
      verifyOwnerApproval: (approvalId) => approvalId === 'apr_owner_valid',
      budgetMeterIntervalMs: 0,
    });
    await mgr2.registerProvider(hangingProvider);

    const hungAlloc = await previewAndProvision(mgr2, {
      driverId: 'fixture-hang-destroy',
      ownerApprovalId: 'apr_owner_valid',
      ttlSeconds: 300,
      budgetCapUsd: 1.0,
    });

    const hungReport = await mgr2.shutdown({ timeoutMs: 80, reason: 'Bounded quit window' });
    expect(hungReport.timedOut).toBe(true);
    expect(hungReport.uncertainIds).toContain(hungAlloc.id);
    expect(hungReport.cleanedIds).not.toContain(hungAlloc.id);
    expect(mgr2.getAllocation(hungAlloc.id)?.state).toBe('cleanup_uncertain');
    expect(mgr2.getAllocation(hungAlloc.id)?.externalInstanceRef).toBe(`hang-ref-${hungAlloc.id}`);
    expect(mgr2.getActiveTimerCount()).toBe(0);
  });
});
