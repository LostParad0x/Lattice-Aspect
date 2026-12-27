import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { readLatticeSchemaMarker } from '../db/data-schema.js';
import { LatticeDb } from '../db/lattice-db.js';
import {
  COLAB_FEASIBILITY_RECORD,
  ComputeAllocationError,
  ComputeAllocationManager,
  FixtureComputeProvider,
} from './index.js';

function sha256Of(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

async function provisionWithProposal(
  mgr: ComputeAllocationManager,
  req: Parameters<ComputeAllocationManager['provisionAllocation']>[0],
) {
  const { ownerApprovalId: _unused, approvalProposalToken: _tok, ...previewReq } = req;
  const preview = await mgr.previewLease(previewReq);
  return mgr.provisionAllocation({
    ...req,
    approvalProposalToken: preview.approvalProposalToken,
  });
}

describe('WP-7 Track F — Ephemeral Compute Allocation Foundations', () => {
  let tmpDir: string;
  let db: LatticeDb;
  let nowMs: number;
  let provider: FixtureComputeProvider;
  let manager: ComputeAllocationManager;

  beforeEach(async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lattice-wp7-compute-'));
    nowMs = Date.parse('2026-12-04T12:00:00.000Z');
    db = LatticeDb.open(tmpDir, { now: () => new Date(nowMs) });
    provider = new FixtureComputeProvider({
      driverId: 'fixture-local',
      usdPerHour: 1.2,
      maxTtlSeconds: 3600,
    });
    manager = new ComputeAllocationManager(db, {
      now: () => new Date(nowMs),
      verifyOwnerApproval: (approvalId) => approvalId === 'apr_owner_valid',
      maxArtifactBytes: 1024 * 1024,
      maxTotalArtifactsBytes: 2 * 1024 * 1024,
    });
    await manager.registerProvider(provider);
  });

  afterEach(() => {
    vi.restoreAllMocks();
    db.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('runs full provision -> submitJob -> pullArtifacts (SHA-256 verified) -> suspend -> destroy lifecycle with audit trail and conservative outbox', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch');

    const caps = await manager.listProviderCapabilities();
    expect(caps).toHaveLength(1);
    expect(caps[0]).toMatchObject({
      driverId: 'fixture-local',
      isStandIn: true,
      supportsSuspend: true,
      supportsDeterministicDestroy: true,
      supportsHeadlessColabAuth: false,
      maxTtlSeconds: 3600,
    });

    const allocated = await provisionWithProposal(manager, {
      projectId: 'proj_alpha',
      driverId: 'fixture-local',
      ownerApprovalId: 'apr_owner_valid',
      ttlSeconds: 1800,
      budgetCapUsd: 1.0,
    });

    expect(allocated.state).toBe('ready');
    expect(allocated.ambientCredentialsMounted).toBe(false);
    expect(allocated.externalInstanceRef).toMatch(/^fixture-inst-1-alloc_/);

    const jobResult = await manager.submitJob(allocated.id, {
      operationId: 'op_job_001',
      command: 'python',
      args: ['scripts/eval.py', '--seed', '42'],
      files: [
        {
          relativePath: 'scripts/eval.py',
          sha256: sha256Of('print("ok")\n'),
          sizeBytes: 12,
        },
      ],
      timeoutSeconds: 120,
    });
    expect(jobResult.exitCode).toBe(0);
    expect(jobResult.summary).toContain('op_job_001');
    expect(manager.getAllocation(allocated.id)?.state).toBe('ready');

    const pulled = await manager.pullArtifacts(allocated.id, 'op_job_001');
    expect(pulled).toHaveLength(1);
    const firstArtifact = pulled[0]!;
    expect(firstArtifact.record.relativePath).toBe('reports/op_job_001-result.json');
    expect(firstArtifact.record.kind).toBe('report');
    expect(firstArtifact.record.sha256).toBe(
      createHash('sha256').update(firstArtifact.bytes).digest('hex'),
    );

    const dbArtifactRow = db.rawDb
      .prepare('SELECT id, project_id, kind, sha256, size_bytes, media_type, relative_path FROM artifacts WHERE id = ?')
      .get(firstArtifact.record.id) as {
        id: string;
        project_id: string | null;
        kind: string;
        sha256: string;
        size_bytes: number;
        media_type: string;
        relative_path: string;
      } | undefined;
    expect(dbArtifactRow).toEqual({
      id: firstArtifact.record.id,
      project_id: 'proj_alpha',
      kind: 'report',
      sha256: firstArtifact.record.sha256,
      size_bytes: firstArtifact.bytes.byteLength,
      media_type: 'application/json',
      relative_path: 'reports/op_job_001-result.json',
    });

    const suspended = await manager.suspendAllocation(allocated.id, 'Pause between runs');
    expect(suspended.state).toBe('suspended');

    const destroyed = await manager.destroyAllocation(allocated.id, 'Work complete');
    expect(destroyed.state).toBe('cleaned');

    const events = manager.getEvents(allocated.id);
    expect(events.map((e) => e.toState)).toEqual([
      'requested',
      'awaiting_owner_auth',
      'provisioning',
      'ready',
      'running',
      'ready',
      'suspended',
      'cleaning',
      'cleaned',
    ]);

    const outboxRows = db.rawDb
      .prepare(
        `SELECT kind, state, requires_conservative_reconciliation, ordering_scope
         FROM outbox
         WHERE kind = 'compute_action'
         ORDER BY created_at ASC, rowid ASC`,
      )
      .all() as Array<{
        kind: string;
        state: string;
        requires_conservative_reconciliation: number;
        ordering_scope: string;
      }>;
    expect(outboxRows.length).toBe(4);
    for (const row of outboxRows) {
      expect(row.kind).toBe('compute_action');
      expect(row.requires_conservative_reconciliation).toBe(1);
      expect(row.state).toBe('completed');
    }

    const sanitizedList = manager.listAllocations(25);
    expect(sanitizedList).toHaveLength(1);
    expect(sanitizedList[0]).toEqual({
      id: allocated.id,
      projectId: 'proj_alpha',
      driverId: 'fixture-local',
      state: 'cleaned',
      ttlSeconds: 1800,
      budgetCapUsd: 1.0,
      ambientCredentialsMounted: 0,
      expiresAt: allocated.expiresAt,
      updatedAt: destroyed.updatedAt,
    });
    expect('ownerApprovalId' in sanitizedList[0]!).toBe(false);
    expect('externalInstanceRef' in sanitizedList[0]!).toBe(false);

    const status = manager.getStatusSummary();
    expect(status).toEqual({
      enabled: true,
      active: true,
      routing: 'fixture-foundation',
      registeredDrivers: ['fixture-local'],
      activeCount: 0,
      cleanupUncertainCount: 0,
      totalCount: 1,
      remoteInfraDeployed: false,
    });

    const overview = manager.getOverviewSnapshot();
    expect(overview.remoteInfraDeployed).toBe(false);
    expect(overview.cleanupUncertainCount).toBe(0);
    expect(overview.providers).toHaveLength(1);
    expect(overview.allocations).toHaveLength(1);

    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('fails closed on missing/unverified ownerApprovalId, budget/TTL violations, ambient credentials, and retired cursor driver', async () => {
    const expectCode = async (fn: () => Promise<unknown>, expectedCode: string): Promise<void> => {
      try {
        await fn();
        expect.unreachable(`Expected ComputeAllocationError(${expectedCode})`);
      } catch (error) {
        expect(error).toBeInstanceOf(ComputeAllocationError);
        expect((error as ComputeAllocationError).code).toBe(expectedCode);
      }
    };

    // Blank ownerApprovalId
    await expectCode(
      () => manager.provisionAllocation({
        driverId: 'fixture-local',
        ownerApprovalId: '   ',
        ttlSeconds: 600,
        budgetCapUsd: 1.0,
      }),
      'OWNER_APPROVAL_REQUIRED',
    );

    // Unverified ownerApprovalId (verifier returns false)
    await expectCode(
      () => manager.provisionAllocation({
        driverId: 'fixture-local',
        ownerApprovalId: 'apr_forged',
        ttlSeconds: 600,
        budgetCapUsd: 1.0,
      }),
      'OWNER_APPROVAL_DENIED',
    );

    // Unconfigured owner verifier fails closed
    const managerNoVerifier = new ComputeAllocationManager(db, { now: () => new Date(nowMs) });
    await managerNoVerifier.registerProvider(provider);
    await expectCode(
      () => managerNoVerifier.provisionAllocation({
        driverId: 'fixture-local',
        ownerApprovalId: 'apr_owner_valid',
        ttlSeconds: 600,
        budgetCapUsd: 1.0,
      }),
      'OWNER_APPROVAL_DENIED',
    );

    // TTL exceeded (> maxTtlSeconds = 3600) and non-positive TTL
    await expectCode(
      () => manager.provisionAllocation({
        driverId: 'fixture-local',
        ownerApprovalId: 'apr_owner_valid',
        ttlSeconds: 3601,
        budgetCapUsd: 10.0,
      }),
      'TTL_EXCEEDED',
    );
    await expectCode(
      () => manager.provisionAllocation({
        driverId: 'fixture-local',
        ownerApprovalId: 'apr_owner_valid',
        ttlSeconds: 0,
        budgetCapUsd: 10.0,
      }),
      'TTL_EXCEEDED',
    );

    // Budget exceeded (estimated for 3600s at $1.20/hr is $1.20; cap $0.50 fails) and zero/non-finite budget
    await expectCode(
      () => manager.provisionAllocation({
        driverId: 'fixture-local',
        ownerApprovalId: 'apr_owner_valid',
        ttlSeconds: 3600,
        budgetCapUsd: 0.5,
      }),
      'BUDGET_EXCEEDED',
    );
    await expectCode(
      () => manager.provisionAllocation({
        driverId: 'fixture-local',
        ownerApprovalId: 'apr_owner_valid',
        ttlSeconds: 600,
        budgetCapUsd: 0,
      }),
      'BUDGET_EXCEEDED',
    );

    // Ambient credential mounts forbidden (all 3 flags)
    await expectCode(
      () => manager.provisionAllocation({
        driverId: 'fixture-local',
        ownerApprovalId: 'apr_owner_valid',
        ttlSeconds: 600,
        budgetCapUsd: 1.0,
        mountAmbientVault: true,
      }),
      'AMBIENT_CREDENTIALS_FORBIDDEN',
    );
    await expectCode(
      () => manager.provisionAllocation({
        driverId: 'fixture-local',
        ownerApprovalId: 'apr_owner_valid',
        ttlSeconds: 600,
        budgetCapUsd: 1.0,
        mountAmbientSsh: true,
      }),
      'AMBIENT_CREDENTIALS_FORBIDDEN',
    );
    await expectCode(
      () => manager.provisionAllocation({
        driverId: 'fixture-local',
        ownerApprovalId: 'apr_owner_valid',
        ttlSeconds: 600,
        budgetCapUsd: 1.0,
        mountSecretStore: true,
      }),
      'AMBIENT_CREDENTIALS_FORBIDDEN',
    );

    // Retired cursor driver refused
    await expectCode(
      () => manager.provisionAllocation({
        driverId: 'cursor',
        ownerApprovalId: 'apr_owner_valid',
        ttlSeconds: 600,
        budgetCapUsd: 1.0,
      }),
      'CURSOR_RETIRED',
    );

    expect(manager.getStatusSummary().totalCount).toBe(0);
    expect(provider.listInstances()).toHaveLength(0);
  });

  it('rejects unsafe bundle paths, tampered artifact SHA-256 digests, and oversized artifacts', async () => {
    const allocated = await provisionWithProposal(manager, {
      driverId: 'fixture-local',
      ownerApprovalId: 'apr_owner_valid',
      ttlSeconds: 1800,
      budgetCapUsd: 1.0,
    });

    const unsafePaths = [
      '../secret.txt',
      'scripts/../../outside.txt',
      '.env',
      'config/.env.production',
      'page.key',
      'data/page.key',
      'hermes-key.json',
      'keys/service-key.json',
      '/etc/passwd',
      'C:\\Temp\\secret.txt',
    ];

    for (const unsafePath of unsafePaths) {
      await expect(
        manager.submitJob(allocated.id, {
          operationId: `op_bad_path_${unsafePaths.indexOf(unsafePath)}`,
          command: 'node',
          args: ['run.js'],
          files: [{ relativePath: unsafePath, sha256: sha256Of('x'), sizeBytes: 1 }],
          timeoutSeconds: 60,
        }),
      ).rejects.toMatchObject({ code: 'UNSAFE_PATH' });
    }

    // Valid job followed by tampered artifact SHA-256
    await manager.submitJob(allocated.id, {
      operationId: 'op_tamper_test',
      command: 'python',
      args: ['run.py'],
      files: [{ relativePath: 'run.py', sha256: sha256Of('pass'), sizeBytes: 4 }],
      timeoutSeconds: 60,
    });

    provider.setFaults({ corruptArtifactHash: true });
    await expect(manager.pullArtifacts(allocated.id, 'op_tamper_test')).rejects.toMatchObject({
      code: 'ARTIFACT_HASH_MISMATCH',
    });

    // Oversized artifact fails size cap
    provider.resetFaults();
    provider.setFaults({
      customArtifacts: () => [
        {
          relativePath: 'outputs/huge.bin',
          mediaType: 'application/octet-stream',
          content: Buffer.alloc(1024 * 1024 + 16, 0x41),
        },
      ],
    });
    await manager.submitJob(allocated.id, {
      operationId: 'op_oversize_test',
      command: 'python',
      args: ['big.py'],
      files: [],
      timeoutSeconds: 60,
    });
    await expect(manager.pullArtifacts(allocated.id, 'op_oversize_test')).rejects.toMatchObject({
      code: 'ARTIFACT_SIZE_EXCEEDED',
    });

    const artifactCount = (db.rawDb.prepare('SELECT COUNT(*) AS count FROM artifacts').get() as { count: number }).count;
    expect(artifactCount).toBe(0);
  });

  it('surfaces cleanup_uncertain on destroy failure/throw (never fakes cleaned) and increments cleanupUncertainCount', async () => {
    const alloc1 = await provisionWithProposal(manager, {
      driverId: 'fixture-local',
      ownerApprovalId: 'apr_owner_valid',
      ttlSeconds: 900,
      budgetCapUsd: 1.0,
    });
    const alloc2 = await provisionWithProposal(manager, {
      driverId: 'fixture-local',
      ownerApprovalId: 'apr_owner_valid',
      ttlSeconds: 900,
      budgetCapUsd: 1.0,
    });

    provider.setFaults({ failDestroyUncertain: 'outcome' });
    const res1 = await manager.destroyAllocation(alloc1.id, 'Teardown test outcome');
    expect(res1.state).toBe('cleanup_uncertain');

    provider.setFaults({ failDestroyUncertain: 'throw' });
    const res2 = await manager.destroyAllocation(alloc2.id, 'Teardown test throw');
    expect(res2.state).toBe('cleanup_uncertain');

    const status = manager.getStatusSummary();
    expect(status.cleanupUncertainCount).toBe(2);
    expect(status.activeCount).toBe(0);

    const events2 = manager.getEvents(alloc2.id);
    expect(events2[events2.length - 1]?.toState).toBe('cleanup_uncertain');
    expect(events2[events2.length - 1]?.metadata).toMatchObject({
      outcome: 'cleanup_uncertain',
      providerThrew: true,
    });

    const uncertainOutboxCount = (
      db.rawDb
        .prepare("SELECT COUNT(*) AS count FROM outbox WHERE kind = 'compute_action' AND state = 'uncertain'")
        .get() as { count: number }
    ).count;
    expect(uncertainOutboxCount).toBe(2);

    // Retry teardown once provider recovers transitions cleanup_uncertain -> cleaning -> cleaned
    provider.resetFaults();
    const retried = await manager.destroyAllocation(alloc1.id, 'Retry teardown after recovery');
    expect(retried.state).toBe('cleaned');
    expect(manager.getStatusSummary().cleanupUncertainCount).toBe(1);
  });

  it('reconcileOnStartup sweeps past-TTL leases and conservatively marks interrupted provisioning/cleaning as cleanup_uncertain', async () => {
    const expiredAlloc = await provisionWithProposal(manager, {
      driverId: 'fixture-local',
      ownerApprovalId: 'apr_owner_valid',
      ttlSeconds: 60,
      budgetCapUsd: 1.0,
    });
    const activeAlloc = await provisionWithProposal(manager, {
      driverId: 'fixture-local',
      ownerApprovalId: 'apr_owner_valid',
      ttlSeconds: 3600,
      budgetCapUsd: 2.0,
    });
    const interruptedCleaningAlloc = await provisionWithProposal(manager, {
      driverId: 'fixture-local',
      ownerApprovalId: 'apr_owner_valid',
      ttlSeconds: 1800,
      budgetCapUsd: 1.0,
    });
    const interruptedProvisioningAlloc = await provisionWithProposal(manager, {
      driverId: 'fixture-local',
      ownerApprovalId: 'apr_owner_valid',
      ttlSeconds: 1800,
      budgetCapUsd: 1.0,
    });

    // Simulate process crash while cleaning and while provisioning
    db.rawDb.prepare("UPDATE compute_allocations SET state = 'cleaning' WHERE id = ?").run(interruptedCleaningAlloc.id);
    db.rawDb.prepare("UPDATE compute_allocations SET state = 'provisioning', external_instance_ref = NULL WHERE id = ?").run(interruptedProvisioningAlloc.id);

    // Advance clock 120s so expiredAlloc (TTL 60s) is past expiry while activeAlloc (TTL 3600s) remains valid
    nowMs += 120_000;
    const report = await manager.reconcileOnStartup(new Date(nowMs));

    expect(report.expiredSweptCount).toBe(1);
    expect(report.expiredCleanedIds).toEqual([expiredAlloc.id]);
    expect(report.expiredUncertainIds).toEqual([]);
    expect(report.interruptedMarkedUncertainIds).toContain(interruptedCleaningAlloc.id);
    expect(report.interruptedMarkedUncertainIds).toContain(interruptedProvisioningAlloc.id);

    expect(manager.getAllocation(expiredAlloc.id)?.state).toBe('cleaned');
    expect(manager.getAllocation(activeAlloc.id)?.state).toBe('ready');
    expect(manager.getAllocation(interruptedCleaningAlloc.id)?.state).toBe('cleanup_uncertain');
    expect(manager.getAllocation(interruptedProvisioningAlloc.id)?.state).toBe('cleanup_uncertain');

    const cleaningEvents = manager.getEvents(interruptedCleaningAlloc.id);
    const recoveryEvent = cleaningEvents[cleaningEvents.length - 1]!;
    expect(recoveryEvent.fromState).toBe('cleaning');
    expect(recoveryEvent.toState).toBe('cleanup_uncertain');
    expect(recoveryEvent.metadata).toMatchObject({ recovery: true, interruptedState: 'cleaning' });

    expect(manager.getStatusSummary().cleanupUncertainCount).toBe(2);
  });

  it('publishes honest Colab feasibility record and preserves ignoredByOlder schema marker with zero network calls', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch');

    expect(COLAB_FEASIBILITY_RECORD.supportsHeadlessColabAuth).toBe(false);
    expect(COLAB_FEASIBILITY_RECORD.liveAutomationImplemented).toBe(false);
    expect(COLAB_FEASIBILITY_RECORD.remoteInfraDeployed).toBe(false);
    expect(COLAB_FEASIBILITY_RECORD.requiresExplicitProviderApiAndTosAuth).toBe(true);
    expect(COLAB_FEASIBILITY_RECORD.blocksGenericComputeProviderInterface).toBe(false);

    const alloc = await provisionWithProposal(manager, {
      driverId: 'fixture-local',
      ownerApprovalId: 'apr_owner_valid',
      ttlSeconds: 300,
      budgetCapUsd: 1.0,
    });
    await manager.destroyAllocation(alloc.id, 'Done');

    const marker = readLatticeSchemaMarker(tmpDir);
    expect(marker?.ignoredByOlder).toBe(false);
    expect(marker?.sqliteOnlyFeatures).toContain('compute_allocations');
    expect(manager.getStatusSummary().remoteInfraDeployed).toBe(false);
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('handles failProvision fault conservatively, propagates jobExitCode, and rejects submitJob after lease expiry', async () => {
    provider.setFaults({ failProvision: 'Simulated quota failure' });
    await expect(
      provisionWithProposal(manager, {
        driverId: 'fixture-local',
        ownerApprovalId: 'apr_owner_valid',
        ttlSeconds: 300,
        budgetCapUsd: 1.0,
      }),
    ).rejects.toMatchObject({ code: 'PROVISION_FAILED' });

    expect(manager.getStatusSummary().cleanupUncertainCount).toBe(1);

    provider.resetFaults();
    provider.setFaults({ jobExitCode: 2 });
    const alloc = await provisionWithProposal(manager, {
      driverId: 'fixture-local',
      ownerApprovalId: 'apr_owner_valid',
      ttlSeconds: 60,
      budgetCapUsd: 1.0,
    });
    const res = await manager.submitJob(alloc.id, {
      operationId: 'op_nonzero_exit',
      command: 'python',
      args: ['fail.py'],
      files: [],
      timeoutSeconds: 30,
    });
    expect(res.exitCode).toBe(2);

    // Advance clock past TTL without reconciling yet -> submitJob must refuse with ALLOCATION_EXPIRED
    nowMs += 61_000;
    await expect(
      manager.submitJob(alloc.id, {
        operationId: 'op_after_ttl',
        command: 'python',
        args: ['late.py'],
        files: [],
        timeoutSeconds: 30,
      }),
    ).rejects.toMatchObject({ code: 'ALLOCATION_EXPIRED' });
  });
});
