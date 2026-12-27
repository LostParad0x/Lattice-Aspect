import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { LatticeDb } from '../db/lattice-db.js';
import {
  assertZeroCredentialMountOrEnv,
  ComputeAllocationManager,
} from './manager.js';
import {
  createGcpLoopbackSshJobChannel,
  deriveGcpBindingId,
  deriveGcpInstanceName,
  GcpComputeProvider,
  sanitizeGcpLabelValue,
  type GcpHttpRequest,
  type GcpHttpTransport,
  type GcpScopedChannelRequest,
} from './providers/gcp-provider.js';

interface MockGceVm {
  id?: string;
  name: string;
  zone: string;
  selfLink: string;
  status: string;
  machineType: string;
  labels: Record<string, string>;
  metadata: { items: Array<{ key: string; value: string }> };
  creationTimestamp: string;
}

interface MockGceInsertOp {
  name: string;
  operationType: 'insert';
  clientOperationId?: string;
  status: 'PENDING' | 'RUNNING' | 'DONE';
  targetLink: string;
  targetId?: string;
  error?: { errors: Array<{ code: string; message: string }> };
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

describe('Batch C Candidate 1 r5 — C4R-2 Durable GCE Numeric Identity Custody & C4R-1 Manager/Provider Env Guard', () => {
  const projectId = 'lattice-val-01';
  const zone = 'us-central1-a';
  const gceSecret = 'ephemeral-gce-bearer-secret-never-persist';
  const channelSecret = 'ephemeral-channel-secret-never-persist';

  let tmpDir: string;
  let nowMs: number;
  const openDbs: LatticeDb[] = [];
  const openManagers: ComputeAllocationManager[] = [];

  function openManager(dbDir: string): { readonly db: LatticeDb; readonly manager: ComputeAllocationManager } {
    const db = LatticeDb.open(dbDir, { now: () => new Date(nowMs) });
    openDbs.push(db);
    const manager = new ComputeAllocationManager(db, {
      now: () => new Date(nowMs),
      verifyOwnerApproval: (approvalId) => approvalId === 'apr_owner_valid',
      vaultPath: path.join(tmpDir, 'owner-vault'),
      dataDir: path.join(tmpDir, 'app-data'),
      budgetMeterIntervalMs: 0,
      jobCancelTimeoutMs: 500,
      providerLookupTimeoutMs: 1_000,
    });
    openManagers.push(manager);
    return { db, manager };
  }

  function createGceBackend() {
    const requests: GcpHttpRequest[] = [];
    const vms = new Map<string, MockGceVm>();
    const insertOps: MockGceInsertOp[] = [];
    let nextNumericId = 810000000001;
    let dropNextInsertAfterAccept = false;
    let nextInsertStatus: 'RUNNING' | 'DONE' = 'DONE';
    let onInsertHook: (() => Promise<void>) | undefined;

    const transport: GcpHttpTransport = async (req) => {
      requests.push(req);
      const parsedUrl = new URL(req.url);
      const pathname = parsedUrl.pathname;

      if (req.method === 'POST' && pathname.endsWith('/instances')) {
        const body = JSON.parse(req.body ?? '{}') as {
          name: string;
          machineType: string;
          labels: Record<string, string>;
          metadata?: { items?: Array<{ key: string; value: string }> };
        };
        if (vms.has(body.name)) {
          return { status: 409, bodyText: JSON.stringify({ error: { code: 409, message: 'Already exists' } }) };
        }
        const id = String(nextNumericId);
        nextNumericId += 1;
        const selfLink = `https://www.googleapis.com/compute/v1/projects/${projectId}/zones/${zone}/instances/${body.name}`;
        const opName = `op-ins-${id}`;

        if (dropNextInsertAfterAccept) {
          dropNextInsertAfterAccept = false;
          insertOps.push({
            name: opName,
            operationType: 'insert', clientOperationId: parsedUrl.searchParams.get('requestId')!,
            status: 'RUNNING',
            targetLink: selfLink,
            targetId: id,
          });
          throw new Error('ECONNRESET: connection dropped after GCE accepted insert');
        }

        if (onInsertHook) {
          await onInsertHook();
        }

        vms.set(body.name, {
          id,
          name: body.name,
          zone: `https://www.googleapis.com/compute/v1/projects/${projectId}/zones/${zone}`,
          selfLink,
          status: 'RUNNING',
          machineType: body.machineType,
          labels: { ...body.labels },
          metadata: { items: [...(body.metadata?.items ?? [])] },
          creationTimestamp: new Date(nowMs).toISOString(),
        });
        insertOps.push({
          name: opName,
          operationType: 'insert', clientOperationId: parsedUrl.searchParams.get('requestId')!,
          status: nextInsertStatus,
          targetLink: selfLink,
          targetId: id,
        });
        return {
          status: 200,
          bodyText: JSON.stringify({
            name: opName,
            operationType: 'insert', clientOperationId: parsedUrl.searchParams.get('requestId')!,
            status: nextInsertStatus,
            targetLink: selfLink,
            targetId: id,
          }),
        };
      }

      if (req.method === 'GET' && pathname.includes('/operations/')) {
        const opName = pathname.split('/operations/')[1]!;
        const op = insertOps.find((o) => o.name === opName);
        if (!op) return { status: 404, bodyText: JSON.stringify({ error: { code: 404 } }) };
        return { status: 200, bodyText: JSON.stringify(op) };
      }

      if (req.method === 'GET' && pathname.endsWith('/operations')) {
        return { status: 200, bodyText: JSON.stringify({ items: insertOps }) };
      }

      if (req.method === 'GET' && pathname.endsWith('/instances')) {
        const filter = parsedUrl.searchParams.get('filter') ?? '';
        const targetLabel = filter.replace(/^labels\.lattice-allocation-id=/, '');
        const items = [...vms.values()].filter((vm) => vm.labels['lattice-allocation-id'] === targetLabel);
        return { status: 200, bodyText: JSON.stringify({ items }) };
      }

      if (req.method === 'GET' && pathname.includes('/instances/')) {
        const name = pathname.split('/instances/')[1]!;
        const vm = vms.get(name);
        if (!vm) return { status: 404, bodyText: JSON.stringify({ error: { code: 404 } }) };
        return { status: 200, bodyText: JSON.stringify(vm) };
      }

      if (req.method === 'POST' && pathname.endsWith('/stop')) {
        const name = pathname.split('/instances/')[1]!.replace(/\/stop$/, '');
        const vm = vms.get(name);
        if (!vm) return { status: 404, bodyText: JSON.stringify({ error: { code: 404 } }) };
        vm.status = 'TERMINATED';
        return { status: 200, bodyText: JSON.stringify({ name: 'op-stop-1', status: 'DONE' }) };
      }

      if (req.method === 'DELETE' && pathname.includes('/instances/')) {
        const name = pathname.split('/instances/')[1]!;
        if (!vms.has(name)) return { status: 404, bodyText: JSON.stringify({ error: { code: 404 } }) };
        vms.delete(name);
        return { status: 200, bodyText: JSON.stringify({ name: 'op-del-1', status: 'DONE' }) };
      }

      return { status: 404, bodyText: '{}' };
    };

    return {
      requests,
      vms,
      insertOps,
      transport,
      setDropNextInsertAfterAccept(flag: boolean) {
        dropNextInsertAfterAccept = flag;
      },
      setNextInsertStatus(status: 'RUNNING' | 'DONE') {
        nextInsertStatus = status;
      },
      setOnInsertHook(fn: (() => Promise<void>) | undefined) {
        onInsertHook = fn;
      },
    };
  }

  function createProvider(params: {
    readonly transport: GcpHttpTransport;
    readonly channelTransport?: (req: GcpScopedChannelRequest) => Promise<{ readonly status: number; readonly bodyText: string }>;
    readonly acknowledgeNoGcpHardDollarCap?: boolean;
  }): GcpComputeProvider {
    return new GcpComputeProvider({
      driverId: 'gcp-compute',
      projectId,
      zone,
      tokenProvider: { getAccessToken: () => ({ accessToken: gceSecret }) },
      transport: params.transport,
      acknowledgeNoGcpHardDollarCap: params.acknowledgeNoGcpHardDollarCap ?? true,
      operationPollIntervalMs: 0,
      now: () => new Date(nowMs),
      ...(params.channelTransport
        ? {
            scopedJobChannel: createGcpLoopbackSshJobChannel({
              enabled: true,
              projectId,
              zone,
              loopbackPort: 49321,
              channelToken: channelSecret,
              transport: params.channelTransport,
            }),
          }
        : {}),
    });
  }

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lattice-c4r2-gcp-'));
    nowMs = Date.parse('2026-12-09T18:00:00.000Z');
  });

  afterEach(() => {
    while (openManagers.length > 0) {
      try {
        openManagers.pop()!.dispose();
      } catch {
        // Ignore already disposed
      }
    }
    while (openDbs.length > 0) {
      try {
        openDbs.pop()!.close();
      } catch {
        // Ignore already closed
      }
    }
    vi.restoreAllMocks();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('persists non-secret GCE numeric identity across real SQLite DB close/reopen, refuses replacement VM with identical name/labels/bindingId and different numeric id without overwriting identity, and cleans matching original', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch');
    const dbDir = path.join(tmpDir, 'db-restart-custody');
    const gce = createGceBackend();
    const allocId = 'alloc_c4r2_restart_1';
    const vmName = deriveGcpInstanceName(allocId);
    const expectedBinding = deriveGcpBindingId(projectId, zone, allocId);
    const channelReqs: GcpScopedChannelRequest[] = [];

    const makeChannelTransport = () => async (req: GcpScopedChannelRequest) => {
      channelReqs.push(req);
      const vm = gce.vms.get(vmName);
      if (req.url.endsWith('/v1/health')) {
        return {
          status: 200,
          bodyText: JSON.stringify({
            ok: true,
            receiverId: 'rcv-c4r2-1',
            bindingId: vm?.labels['aos-binding-id'] ?? expectedBinding,
            allocationId: allocId,
            projectId,
            zone,
            instanceName: vmName,
            instanceId: vm?.id ?? '0',
            capabilityScope: 'scoped_validation_receiver',
            version: '1.1.0',
          }),
        };
      }
      if (req.url.endsWith('/run')) {
        return { status: 200, bodyText: JSON.stringify({ jobBinding: req.headers['x-lattice-job-binding'], exitCode: 0, summary: 'validated ok' }) };
      }
      return { status: 404, bodyText: '{}' };
    };

    // 1. Provision in Process 1
    const proc1 = openManager(dbDir);
    const gcp1 = createProvider({ transport: gce.transport, channelTransport: makeChannelTransport() });
    await proc1.manager.registerProvider(gcp1);

    const alloc = await previewAndProvision(
      proc1.manager,
      {
        driverId: 'gcp-compute',
        ownerApprovalId: 'apr_owner_valid',
        ttlSeconds: 300,
        budgetCapUsd: 0.5,
      },
      { allocationId: allocId },
    );
    expect(alloc.state).toBe('ready');

    const originalVm = gce.vms.get(vmName)!;
    const originalNumericId = originalVm.id!;
    expect(originalNumericId).toBe('810000000001');

    // Verify non-secret resourceIdentity persisted in compute_allocation_events with ZERO secrets!
    const events1 = proc1.manager.getEvents(allocId);
    const provEvent = events1.find((e) => e.toState === 'provisioning')!;
    expect(provEvent.metadata.expectedResourceIdentity).toMatchObject({
      providerKind: 'gcp_ephemeral',
      externalInstanceRef: alloc.externalInstanceRef,
      allocationId: allocId,
      projectId,
      zone,
      instanceName: vmName,
      bindingId: expectedBinding,
    });
    const readyEvent = events1.find((e) => e.toState === 'ready')!;
    expect(readyEvent.metadata.resourceIdentity).toMatchObject({
      providerKind: 'gcp_ephemeral',
      externalInstanceRef: alloc.externalInstanceRef,
      allocationId: allocId,
      projectId,
      zone,
      instanceName: vmName,
      bindingId: expectedBinding,
      numericInstanceId: originalNumericId,
    });
    const serializedEvents = JSON.stringify(events1);
    expect(serializedEvents).not.toContain(gceSecret);
    expect(serializedEvents).not.toContain(channelSecret);

    // Close DB completely and dispose Process 1!
    proc1.manager.dispose();
    proc1.db.close();

    // 2. Reopen SQLite DB from disk in Process 2 with a brand-new manager + fresh GcpComputeProvider (empty in-memory maps!)
    const proc2 = openManager(dbDir);
    const gcp2 = createProvider({ transport: gce.transport, channelTransport: makeChannelTransport() });
    expect(gcp2.getRecordedInstanceIdentity(alloc.externalInstanceRef!)).toBeUndefined();
    await proc2.manager.registerProvider(gcp2);
    await proc2.manager.reconcileOnStartup(new Date(nowMs));

    // Original numeric identity MUST survive DB close/reopen and rehydration!
    expect(gcp2.getRecordedInstanceIdentity(alloc.externalInstanceRef!)).toMatchObject({
      externalInstanceRef: alloc.externalInstanceRef,
      projectId,
      zone,
      instanceName: vmName,
      allocationId: allocId,
      bindingId: expectedBinding,
      instanceId: originalNumericId,
    });

    // 3. Externally recreate a replacement VM with the EXACT SAME name, labels, AND identical aos-binding-id,
    //    but a DIFFERENT numeric GCE instance id!
    originalVm.id = '819999999999';

    const runCountBefore = channelReqs.filter((r) => r.url.endsWith('/run')).length;
    const stopCountBefore = gce.requests.filter((r) => r.method === 'POST' && r.url.includes('/stop')).length;
    const deleteCountBefore = gce.requests.filter((r) => r.method === 'DELETE').length;

    // 3a. submitJob -> ZERO /run calls, allocation stays ready (preSubmitRefused)!
    await expect(
      proc2.manager.submitJob(allocId, {
        operationId: 'op_c4r2_replaced_run',
        command: 'scoped-validation',
        args: [],
        files: [],
        timeoutSeconds: 10,
      }),
    ).rejects.toMatchObject({ code: 'JOB_FAILED' });
    expect(proc2.manager.getAllocation(allocId)?.state).toBe('ready');
    expect(channelReqs.filter((r) => r.url.endsWith('/run')).length).toBe(runCountBefore);

    // 3b. findAllocationById -> reports identityConflict: true and NEVER rewrites persisted or in-memory identity!
    const conflictLookup = await gcp2.findAllocationById(allocId);
    expect(conflictLookup).toMatchObject({
      found: false,
      conclusiveAbsent: false,
      pendingCreate: false,
      identityConflict: true,
    });
    expect(gcp2.getRecordedInstanceIdentity(alloc.externalInstanceRef!)?.instanceId).toBe(originalNumericId);
    expect(proc2.manager.getDurableResourceIdentity(allocId)?.numericInstanceId).toBe(originalNumericId);

    // 3c. cancelJob -> ZERO instances.stop calls!
    const stopRes = await gcp2.cancelJob(alloc.externalInstanceRef!, 'op_c4r2_replaced_stop');
    expect(stopRes.cancelled).toBe(false);
    expect(stopRes.allocationReusable).toBe(false);
    expect(gce.requests.filter((r) => r.method === 'POST' && r.url.includes('/stop')).length).toBe(stopCountBefore);

    // 3d. stopAllocation -> cleanup_uncertain with ZERO DELETE calls!
    const uncertain = await proc2.manager.stopAllocation(allocId, 'Attempt teardown against replaced VM');
    expect(uncertain.state).toBe('cleanup_uncertain');
    expect(gce.requests.filter((r) => r.method === 'DELETE').length).toBe(deleteCountBefore);
    expect(gce.vms.has(vmName)).toBe(true);

    // 4. Close DB again, reopen in Process 3, restore original numeric id -> fresh provider cleans up cleanly (1 DELETE)!
    proc2.manager.dispose();
    proc2.db.close();

    originalVm.id = originalNumericId;
    const proc3 = openManager(dbDir);
    const gcp3 = createProvider({ transport: gce.transport, channelTransport: makeChannelTransport() });
    await proc3.manager.registerProvider(gcp3);

    const cleaned = await proc3.manager.retryUncertainCleanup(allocId);
    expect(cleaned.state).toBe('cleaned');
    expect(gce.requests.filter((r) => r.method === 'DELETE').length).toBe(deleteCountBefore + 1);
    expect(gce.vms.size).toBe(0);
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('fails closed on known external_instance_ref with missing historical numericInstanceId, and read-only findAllocationById NEVER grants mutating custody', async () => {
    const dbDir = path.join(tmpDir, 'db-missing-history');
    const gce = createGceBackend();
    const allocId = 'alloc_c4r2_missing_hist';
    const vmName = deriveGcpInstanceName(allocId);
    const expectedBinding = deriveGcpBindingId(projectId, zone, allocId);
    const externalRef = `projects/${projectId}/zones/${zone}/instances/${vmName}`;
    const channelReqs: GcpScopedChannelRequest[] = [];

    // Seed a live VM on GCE and a legacy SQLite row with external_instance_ref set, but NO historical resourceIdentity events!
    gce.vms.set(vmName, {
      id: '820000000001',
      name: vmName,
      zone: `https://www.googleapis.com/compute/v1/projects/${projectId}/zones/${zone}`,
      selfLink: `https://www.googleapis.com/compute/v1/projects/${projectId}/zones/${zone}/instances/${vmName}`,
      status: 'RUNNING',
      machineType: `zones/${zone}/machineTypes/e2-micro`,
      labels: {
        'lattice-allocation-id': sanitizeGcpLabelValue(allocId),
        'lattice-managed-by': 'lattice-aspect',
        'aos-allocation-id': sanitizeGcpLabelValue(allocId),
        'aos-binding-id': expectedBinding,
        'aos-owner': 'lattice-aspect',
      },
      metadata: { items: [] },
      creationTimestamp: new Date(nowMs - 30_000).toISOString(),
    });

    const proc = openManager(dbDir);
    proc.db.rawDb
      .prepare(
        `INSERT INTO compute_allocations(
          id, project_id, requested_by_session_id, driver_id, owner_approval_id,
          ttl_seconds, budget_cap_usd, state, external_instance_ref, ambient_credentials_mounted,
          created_at, expires_at, updated_at
        ) VALUES (?, NULL, NULL, 'gcp-compute', 'apr_owner_valid', 300, 0.5, 'ready', ?, 0, ?, ?, ?)`,
      )
      .run(
        allocId,
        externalRef,
        new Date(nowMs - 30_000).toISOString(),
        new Date(nowMs + 270_000).toISOString(),
        new Date(nowMs - 30_000).toISOString(),
      );

    const gcp = createProvider({
      transport: gce.transport,
      channelTransport: async (req) => {
        channelReqs.push(req);
        return { status: 200, bodyText: JSON.stringify({ exitCode: 0, summary: 'must not run' }) };
      },
    });
    await proc.manager.registerProvider(gcp);
    await proc.manager.reconcileOnStartup(new Date(nowMs));

    // Read-only findAllocationById succeeds as inspection, but MUST NOT populate recordedIdentities or grant mutating custody!
    const inspected = await gcp.findAllocationById(allocId);
    expect(inspected).toMatchObject({
      found: true,
      externalInstanceRef: externalRef,
      allocation: { externalInstanceRef: externalRef, instanceId: '820000000001' },
    });
    expect(gcp.getRecordedInstanceIdentity(externalRef)).toBeUndefined();

    // submitJob fails closed (0 /run calls)
    await expect(
      proc.manager.submitJob(allocId, {
        operationId: 'op_missing_hist_run',
        command: 'scoped-validation',
        args: [],
        files: [],
        timeoutSeconds: 10,
      }),
    ).rejects.toMatchObject({ code: 'JOB_FAILED' });
    expect(channelReqs.filter((r) => r.url.endsWith('/run'))).toHaveLength(0);

    // cancelJob fails closed (0 /stop calls)
    const cancelRes = await gcp.cancelJob(externalRef, 'op_missing_hist_stop');
    expect(cancelRes.cancelled).toBe(false);
    expect(gce.requests.filter((r) => r.method === 'POST' && r.url.includes('/stop'))).toHaveLength(0);

    // stopAllocation / destroy fails closed -> cleanup_uncertain with 0 DELETE calls!
    const unc = await proc.manager.stopAllocation(allocId, 'Teardown without historical identity');
    expect(unc.state).toBe('cleanup_uncertain');
    expect(gce.requests.filter((r) => r.method === 'DELETE')).toHaveLength(0);
    expect(gce.vms.has(vmName)).toBe(true);
  });

  it('recovers legitimate lost-create across DB close/reopen ONLY with verified DONE insert op + targetId + expectedBindingId, and refuses foreign replacement VMs', async () => {
    const dbDir = path.join(tmpDir, 'db-lost-create');
    const gce = createGceBackend();
    const allocId = 'alloc_c4r2_lost_create';
    const vmName = deriveGcpInstanceName(allocId);
    const labelVal = sanitizeGcpLabelValue(allocId);
    const expectedBinding = deriveGcpBindingId(projectId, zone, allocId);
    const expectedRef = `projects/${projectId}/zones/${zone}/instances/${vmName}`;

    // Process 1: POST /instances accepted by GCE (queued RUNNING insert op with targetId 810000000001) then connection dropped!
    gce.setDropNextInsertAfterAccept(true);
    const proc1 = openManager(dbDir);
    const gcp1 = createProvider({ transport: gce.transport });
    await proc1.manager.registerProvider(gcp1);

    await expect(
      previewAndProvision(
        proc1.manager,
        {
          driverId: 'gcp-compute',
          ownerApprovalId: 'apr_owner_valid',
          ttlSeconds: 300,
          budgetCapUsd: 0.5,
        },
        { allocationId: allocId },
      ),
    ).rejects.toMatchObject({ code: 'PROVISION_FAILED' });

    expect(proc1.manager.getAllocation(allocId)?.state).toBe('cleanup_uncertain');
    expect(proc1.manager.getAllocation(allocId)?.externalInstanceRef).toBeUndefined();
    const durableExpected = proc1.manager.getDurableResourceIdentity(allocId);
    expect(durableExpected).toMatchObject({
      externalInstanceRef: expectedRef,
      allocationId: allocId,
      bindingId: expectedBinding,
    });
    expect(durableExpected?.numericInstanceId).toBeUndefined();

    proc1.manager.dispose();
    proc1.db.close();

    // Process 2 (fresh DB reopen + fresh provider):
    const proc2 = openManager(dbDir);
    const gcp2 = createProvider({ transport: gce.transport });
    await proc2.manager.registerProvider(gcp2);

    // 1) While insert op is STILL RUNNING, retryUncertainCleanup MUST keep cleanup_uncertain with 0 DELETE calls!
    const stillRunning = await proc2.manager.retryUncertainCleanup(allocId);
    expect(stillRunning.state).toBe('cleanup_uncertain');
    expect(stillRunning.externalInstanceRef).toBeUndefined();
    expect(gce.requests.filter((r) => r.method === 'DELETE')).toHaveLength(0);

    // Mark the insert op DONE (targetId = '810000000001')
    const op = gce.insertOps[0]!;
    op.status = 'DONE';
    const expectedNumericId = op.targetId!;
    expect(expectedNumericId).toBe('810000000001');

    // 2) Foreign replacement VM with mismatched numeric id (id !== op.targetId) -> refused (cleanup_uncertain, 0 DELETE)!
    gce.vms.set(vmName, {
      id: '899999999999',
      name: vmName,
      zone: `https://www.googleapis.com/compute/v1/projects/${projectId}/zones/${zone}`,
      selfLink: `https://www.googleapis.com/compute/v1/projects/${projectId}/zones/${zone}/instances/${vmName}`,
      status: 'RUNNING',
      machineType: `zones/${zone}/machineTypes/e2-micro`,
      labels: {
        'lattice-allocation-id': labelVal,
        'lattice-managed-by': 'lattice-aspect',
        'aos-allocation-id': labelVal,
        'aos-binding-id': expectedBinding,
        'aos-owner': 'lattice-aspect',
      },
      metadata: { items: [] },
      creationTimestamp: new Date(nowMs).toISOString(),
    });

    const wrongIdAttempt = await proc2.manager.retryUncertainCleanup(allocId);
    expect(wrongIdAttempt.state).toBe('cleanup_uncertain');
    expect(wrongIdAttempt.externalInstanceRef).toBeUndefined();
    expect(gce.requests.filter((r) => r.method === 'DELETE')).toHaveLength(0);

    // 3) Foreign replacement VM with matching numeric id but WRONG aos-binding-id -> refused (cleanup_uncertain, 0 DELETE)!
    gce.vms.get(vmName)!.id = expectedNumericId;
    gce.vms.get(vmName)!.labels['aos-binding-id'] = 'bnd-foreign-binding-000000';
    const wrongBindingAttempt = await proc2.manager.retryUncertainCleanup(allocId);
    expect(wrongBindingAttempt.state).toBe('cleanup_uncertain');
    expect(wrongBindingAttempt.externalInstanceRef).toBeUndefined();
    expect(gce.requests.filter((r) => r.method === 'DELETE')).toHaveLength(0);

    // 4) Legitimate VM materializes with exact expectedBinding AND id === op.targetId ->
    //    verified by create op, persisted atomically with resourceIdentity, rehydrated, and deleted cleanly!
    gce.vms.get(vmName)!.labels['aos-binding-id'] = expectedBinding;
    const original = { ...op };
    for (const mismatch of [
      { targetId: undefined }, { targetId: '0' }, { clientOperationId: undefined },
      { clientOperationId: '11111111-2222-4333-8444-555555555555' },
      { targetLink: original.targetLink.replace(projectId, 'unrelated-project') },
    ]) {
      Object.assign(op, original, mismatch);
      const uncertain = await proc2.manager.retryUncertainCleanup(allocId);
      expect(uncertain.state).toBe('cleanup_uncertain');
      expect(uncertain.externalInstanceRef).toBeUndefined();
      expect(gce.requests.filter((r) => r.method === 'DELETE')).toHaveLength(0);
    }
    Object.assign(op, original);
    const cleaned = await proc2.manager.retryUncertainCleanup(allocId);
    expect(cleaned.state).toBe('cleaned');
    expect(cleaned.externalInstanceRef).toBe(expectedRef);
    expect(gce.requests.filter((r) => r.method === 'DELETE')).toHaveLength(1);
    expect(gce.vms.size).toBe(0);
    expect(proc2.manager.getDurableResourceIdentity(allocId)).toMatchObject({
      externalInstanceRef: expectedRef,
      allocationId: allocId,
      bindingId: expectedBinding,
      numericInstanceId: expectedNumericId,
      createOperationName: op.name,
    });
  });

  it('fails closed on 409 conflicts with missing/wrong aos-binding-id or missing numeric id, and persists identity when provision is superseded before ready', async () => {
    const dbDir = path.join(tmpDir, 'db-409-and-superseded');
    const alloc409 = 'alloc_c4r2_409_strict';
    const vmName409 = deriveGcpInstanceName(alloc409);
    const label409 = sanitizeGcpLabelValue(alloc409);
    const expectedBinding409 = deriveGcpBindingId(projectId, zone, alloc409);

    let conflictBody: Record<string, unknown> = {
      id: '830000000001',
      name: vmName409,
      status: 'RUNNING',
      labels: {
        'lattice-allocation-id': label409,
        'lattice-managed-by': 'lattice-aspect',
        // Missing aos-binding-id!
      },
    };
    let postCount = 0;
    const conflictTransport: GcpHttpTransport = async (req) => {
      const url = new URL(req.url);
      if (req.method === 'POST' && url.pathname.endsWith('/instances')) {
        postCount += 1;
        return { status: 409, bodyText: JSON.stringify({ error: { code: 409, message: 'Already exists' } }) };
      }
      if (req.method === 'GET' && url.pathname.endsWith(`/instances/${vmName409}`)) {
        return { status: 200, bodyText: JSON.stringify(conflictBody) };
      }
      return { status: 404, bodyText: '{}' };
    };

    const gcp409 = createProvider({ transport: conflictTransport });

    // 1. 409 with missing aos-binding-id -> fails closed without adopting or resending!
    await expect(
      gcp409.provision(alloc409, {
        driverId: 'gcp-compute',
        ownerApprovalId: 'apr_owner_valid',
        ttlSeconds: 300,
        budgetCapUsd: 0.5,
      }),
    ).rejects.toThrow(/ownership|binding/i);
    expect(postCount).toBe(1);

    // 2. 409 with wrong aos-binding-id -> fails closed without adopting!
    conflictBody = {
      id: '830000000001',
      name: vmName409,
      status: 'RUNNING',
      labels: {
        'lattice-allocation-id': label409,
        'lattice-managed-by': 'lattice-aspect',
        'aos-binding-id': 'bnd-someone-elses-binding',
      },
    };
    await expect(
      gcp409.provision(alloc409, {
        driverId: 'gcp-compute',
        ownerApprovalId: 'apr_owner_valid',
        ttlSeconds: 300,
        budgetCapUsd: 0.5,
      }),
    ).rejects.toThrow(/ownership|binding/i);
    expect(postCount).toBe(2);

    // 3. 409 with exact aos-binding-id but MISSING numeric id -> fails closed!
    conflictBody = {
      name: vmName409,
      status: 'RUNNING',
      labels: {
        'lattice-allocation-id': label409,
        'lattice-managed-by': 'lattice-aspect',
        'aos-binding-id': expectedBinding409,
      },
    };
    await expect(
      gcp409.provision(alloc409, {
        driverId: 'gcp-compute',
        ownerApprovalId: 'apr_owner_valid',
        ttlSeconds: 300,
        budgetCapUsd: 0.5,
      }),
    ).rejects.toThrow(/numeric/i);
    expect(postCount).toBe(3);

    // 4. Superseded before ready (Stop races with provision()): manager persists resourceIdentity before teardown and destroys cleanly!
    const gce = createGceBackend();
    const proc = openManager(dbDir);
    const gcpRace = createProvider({ transport: gce.transport });
    await proc.manager.registerProvider(gcpRace);

    const allocSuperseded = 'alloc_c4r2_superseded';
    let releaseInsert!: () => void;
    const insertBlocked = new Promise<void>((resolve) => {
      releaseInsert = resolve;
    });
    let notifyInsertEntered!: () => void;
    const insertEntered = new Promise<void>((resolve) => {
      notifyInsertEntered = resolve;
    });

    gce.setOnInsertHook(async () => {
      notifyInsertEntered();
      await insertBlocked;
    });

    const provPromise = previewAndProvision(
      proc.manager,
      {
        driverId: 'gcp-compute',
        ownerApprovalId: 'apr_owner_valid',
        ttlSeconds: 300,
        budgetCapUsd: 0.5,
      },
      { allocationId: allocSuperseded },
    );

    await insertEntered;
    const stopDuringProv = await proc.manager.stopAllocation(allocSuperseded, 'Owner stopped mid-provision');
    expect(stopDuringProv.state).toBe('cleanup_uncertain');
    releaseInsert();

    await expect(provPromise).rejects.toMatchObject({ code: 'INVALID_STATE' });

    // Verified resourceIdentity was persisted before teardown AND the orphaned VM was cleanly destroyed!
    expect(proc.manager.getAllocation(allocSuperseded)?.state).toBe('cleaned');
    expect(gce.vms.size).toBe(0);
    expect(proc.manager.getDurableResourceIdentity(allocSuperseded)?.numericInstanceId).toBe('810000000001');
  });

  it('C4R-1 manager & provider env guard blocks runtime-control vars and non-allowlisted vars pre-submit, and always forwards verified instanceId on /v1/jobs/:id/run', async () => {
    const dbDir = path.join(tmpDir, 'db-c4r1-env');
    const gce = createGceBackend();
    const allocId = 'alloc_c4r1_env_guard';
    let receiverId = 'rcv-c4r1-1';
    const vmName = deriveGcpInstanceName(allocId);
    const expectedBinding = deriveGcpBindingId(projectId, zone, allocId);
    const channelReqs: GcpScopedChannelRequest[] = [];

    // 1. Manager guard blocks runtime/loader control env keys and non-string env values with INVALID_INPUT + preSubmitRefused
    for (const forbiddenKey of [
      'NODE_OPTIONS',
      'NODE_PATH',
      'NODE_EXTRA_CA_CERTS',
      'NODE_TLS_REJECT_UNAUTHORIZED',
      'LD_PRELOAD',
      'LD_LIBRARY_PATH',
      'DYLD_INSERT_LIBRARIES',
      'BASH_ENV',
      'PATH',
      'COMSPEC',
      'SHELL',
      'PYTHONPATH',
      'PYTHONSTARTUP',
      'ELECTRON_RUN_AS_NODE',
      'V8_FLAGS',
    ]) {
      expect(() =>
        assertZeroCredentialMountOrEnv({ env: { [forbiddenKey]: 'evil' } }),
      ).toThrow(`The setting ${forbiddenKey} controls how programs load or run. The app won’t share it with a temporary computer.`);
      try {
        assertZeroCredentialMountOrEnv({ env: { [forbiddenKey]: 'evil' } });
      } catch (err) {
        expect(err).toMatchObject({
          code: 'INVALID_INPUT',
          noRuntimeEffects: true,
          preSubmitRefused: true,
        });
      }
    }

    try {
      assertZeroCredentialMountOrEnv({
        env: { LATTICE_VALIDATION_LABEL: 123 as unknown as string },
      });
      expect.unreachable('non-string env value must throw');
    } catch (err) {
      expect(err).toMatchObject({
        code: 'INVALID_INPUT',
        noRuntimeEffects: true,
        preSubmitRefused: true,
      });
    }

    // 2. Provision allocation and verify submitJob rejects NODE_OPTIONS BEFORE any state transition or provider call
    const proc = openManager(dbDir);
    const gcp = createProvider({
      transport: gce.transport,
      channelTransport: async (req) => {
        channelReqs.push(req);
        const vm = gce.vms.get(vmName)!;
        if (req.url.endsWith('/v1/health')) {
          return {
            status: 200,
            bodyText: JSON.stringify({
              ok: true,
              receiverId,
              bindingId: expectedBinding,
              allocationId: allocId,
              projectId,
              zone,
              instanceName: vmName,
              instanceId: vm.id!,
              capabilityScope: 'scoped_validation_receiver',
              version: '1.1.0',
            }),
          };
        }
        if (req.url.endsWith('/run')) {
          return { status: 200, bodyText: JSON.stringify({ jobBinding: req.headers['x-lattice-job-binding'], exitCode: 0, summary: 'allowlisted env ok' }) };
        }
        return { status: 404, bodyText: '{}' };
      },
    });
    await proc.manager.registerProvider(gcp);

    const alloc = await previewAndProvision(
      proc.manager,
      {
        driverId: 'gcp-compute',
        ownerApprovalId: 'apr_owner_valid',
        ttlSeconds: 300,
        budgetCapUsd: 0.5,
      },
      { allocationId: allocId },
    );

    const eventsBefore = proc.manager.getEvents(allocId).length;
    await expect(
      proc.manager.submitJob(allocId, {
        operationId: 'op_c4r1_node_opts',
        command: 'scoped-validation',
        args: [],
        files: [],
        env: { NODE_OPTIONS: '--require /tmp/pwn.js' },
        timeoutSeconds: 10,
      }),
    ).rejects.toMatchObject({
      code: 'INVALID_INPUT',
      noRuntimeEffects: true,
      preSubmitRefused: true,
    });
    // Zero job state transitions and zero channel requests occurred!
    expect(proc.manager.getEvents(allocId).length).toBe(eventsBefore);
    expect(proc.manager.getAllocation(allocId)?.state).toBe('ready');
    expect(channelReqs).toHaveLength(0);

    // 3. Provider/channel enforce narrow allowlist (reject arbitrary non-allowlisted key pre-submit with 0 channel calls!)
    await expect(
      proc.manager.submitJob(allocId, {
        operationId: 'op_c4r1_unlisted_env',
        command: 'scoped-validation',
        args: [],
        files: [],
        env: { CUSTOM_UNLISTED_FLAG: '1' },
        timeoutSeconds: 10,
      }),
    ).rejects.toMatchObject({ code: 'JOB_FAILED' });
    expect(proc.manager.getAllocation(allocId)?.state).toBe('ready');
    expect(channelReqs).toHaveLength(0);

    // 4. Legitimate allowlisted env vars succeed AND /v1/jobs/:id/run always forwards verified numeric instanceId!
    const okRes = await proc.manager.submitJob(allocId, {
      operationId: 'op_c4r1_allowed_env',
      command: 'scoped-validation',
      args: [],
      files: [],
      env: {
        LATTICE_VALIDATION_DELAY_MS: '5',
        LATTICE_VALIDATION_LABEL: 'smoke-r5',
      },
      timeoutSeconds: 10,
    });
    expect(okRes.exitCode).toBe(0);
    const runReq = channelReqs.find((r) => r.url.endsWith('/v1/jobs/op_c4r1_allowed_env/run'))!;
    expect(runReq).toBeDefined();
    const ref = alloc.externalInstanceRef!;
    receiverId = 'different-receiver';
    await expect(gcp.collectArtifacts(ref, 'op_c4r1_allowed_env')).rejects.toThrow(/receiver identity/);
    expect(await gcp.cancelJob(ref, 'op_c4r1_allowed_env')).toMatchObject({ cancelled: false, allocationReusable: false });
    receiverId = 'rcv-c4r1-1';
    await expect(gcp.collectArtifacts(ref, 'op_not_admitted')).rejects.toThrow(/recipient/);
    expect(await gcp.cancelJob(ref, 'op_not_admitted')).toMatchObject({ cancelled: false, allocationReusable: false });
    expect(channelReqs.filter(r => /\/(cancel|artifacts)$/.test(r.url))).toHaveLength(0);
    expect(gce.requests.filter(r => r.url.includes('/stop'))).toHaveLength(0);
    const runPayload = JSON.parse(runReq.body ?? '{}') as Record<string, unknown>;
    expect(runPayload).toMatchObject({
      externalInstanceRef: alloc.externalInstanceRef,
      allocationId: allocId,
      bindingId: expectedBinding,
      instanceId: '810000000001',
      env: {
        LATTICE_VALIDATION_DELAY_MS: '5',
        LATTICE_VALIDATION_LABEL: 'smoke-r5',
      },
    });
  });
});
